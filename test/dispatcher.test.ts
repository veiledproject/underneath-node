import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2';
import type { AddressInfo, Socket as NodeSocket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Transform, Writable } from 'node:stream';
import { after, before, describe, it } from 'node:test';

import { request as undiciRequest, stream as undiciStream } from 'undici';
import { WebSocketServer } from 'ws';

import { restoreDefaults, useForDefaults, watch } from '../src/defaults.ts';
import { Agent as HttpAgent, createServer as createHttpServer } from '../src/http.ts';
import http2 from '../src/http2.ts';
import https, { Agent as HttpsAgent } from '../src/https.ts';
import {
  BodyReadable,
  Dispatcher,
  type DispatcherOptions,
  type DispatchController,
  type DispatchHandler,
  type LegacyDispatchHandler,
  fetch,
  type Session,
} from '../src/index.ts';
import { createServer as createNetServer } from '../src/net.ts';
import { selfSigned } from './certificate.ts';
import { testSession, until } from './support.ts';

type Request = IncomingMessage | Http2ServerRequest;
type Response = ServerResponse | Http2ServerResponse;

/** What `/echo` answers with. */
interface Echo {
  method: string;
  url: string;
  httpVersion: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

const timers = new Set<NodeJS.Timeout>();
/** How many requests for /slow-headers the servers have received. */
let slowHeaders = 0;

/** The one handler of every test server, over HTTP/1.1 and HTTP/2 alike. */
function answer(req: Request, res: Response): void {
  const url = new URL(req.url ?? '/', 'http://test');
  const reply = res as ServerResponse;
  switch (url.pathname) {
    case '/echo': {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        reply.setHeader('content-type', 'application/json');
        reply.setHeader('x-repeated', ['one', 'two']);
        reply.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            httpVersion: req.httpVersion,
            headers: req.headers,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      });
      return;
    }
    case '/trailers':
      reply.setHeader('trailer', 'x-check');
      reply.write('with trailers');
      reply.addTrailers({ 'x-check': 'done' });
      reply.end();
      return;
    case '/big':
      reply.end(Buffer.alloc(64 * 1024, 97));
      return;
    case '/chunked-big':
      for (let i = 0; i < 4; i += 1) {
        reply.write(Buffer.alloc(16 * 1024, 98));
      }
      reply.end();
      return;
    case '/slow-headers': {
      slowHeaders += 1;
      const timer = setTimeout(() => {
        timers.delete(timer);
        reply.end('late');
      }, 400);
      timers.add(timer);
      return;
    }
    case '/stall':
      reply.write('part');
      return;
    case '/early':
      reply.writeEarlyHints({ link: '</style.css>; rel=preload' });
      reply.end('after hints');
      return;
    case '/status':
      reply.statusCode = Number(url.searchParams.get('code') ?? '200');
      reply.end();
      return;
    default:
      reply.statusCode = 404;
      reply.end();
  }
}

/** Listens on a loopback port and returns it. */
async function listening(server: {
  listen(port: number, host: string): unknown;
  address(): unknown;
  once(event: string, listener: () => void): unknown;
}): Promise<number> {
  server.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  return (server.address() as AddressInfo).port;
}

// Each test has a timeout of its own, so that one which hangs fails under
// its name rather than the whole file under the file's.
describe('Dispatcher', () => {
  const credentials = selfSigned();
  let session: Session;
  let plainPort: number;
  let tlsPort: number;
  let h2Port: number;
  let h2cPort: number;
  let tlsConnections = 0;
  let h2Sessions = 0;
  let plainConnections = 0;
  const closers: (() => Promise<void>)[] = [];

  before(async () => {
    session = testSession();
    const plain = createHttpServer({ session }, answer);
    plain.on('connection', () => {
      plainConnections += 1;
    });
    plain.on('upgrade', (req: IncomingMessage, socket: NodeSocket) => {
      if (req.url === '/ws') {
        return;
      }
      // The client closes when it has its answer.
      socket.on('error', () => undefined);
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: echo\r\n\r\n',
      );
      socket.pipe(socket);
    });
    plain.on('connect', (req: IncomingMessage, socket: NodeSocket) => {
      socket.on('error', () => undefined);
      if (req.url === 'refused.example:443') {
        socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
        return;
      }
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.pipe(socket);
    });
    const sockets = new WebSocketServer({ noServer: true });
    plain.on('upgrade', (req: IncomingMessage, socket: NodeSocket, head: Buffer) => {
      if (req.url !== '/ws') {
        return;
      }
      sockets.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data) => {
          ws.send(`echo ${(data as Buffer).toString()}`);
        });
      });
    });
    plainPort = await listening(plain);
    const tls = https.createServer({ ...credentials, session }, answer);
    tls.on('secureConnection', () => {
      tlsConnections += 1;
    });
    tlsPort = await listening(tls);
    const h2 = http2.createSecureServer({ ...credentials, session, allowHTTP1: true }, answer);
    h2.on('session', () => {
      h2Sessions += 1;
    });
    h2Port = await listening(h2);
    const h2c = http2.createServer({ session }, answer);
    h2cPort = await listening(h2c);
    for (const server of [plain, tls]) {
      closers.push(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
      });
    }
    for (const server of [h2, h2c]) {
      closers.push(async () => {
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
      });
    }
    closers.push(async () => {
      sockets.close();
      await Promise.resolve();
    });
  });

  after(async () => {
    for (const timer of timers) {
      clearTimeout(timer);
    }
    for (const close of closers) {
      await close();
    }
    await session.close();
  });

  const make = (options: DispatcherOptions = {}): Dispatcher =>
    new Dispatcher({ session, connect: { ca: credentials.cert }, ...options });

  const plain = (): string => `http://127.0.0.1:${String(plainPort)}`;
  const tls = (): string => `https://localhost:${String(tlsPort)}`;
  const h2 = (): string => `https://localhost:${String(h2Port)}`;
  const h2c = (): string => `http://127.0.0.1:${String(h2cPort)}`;

  async function echo(dispatcher: Dispatcher, origin: string): Promise<Echo> {
    const { body } = await dispatcher.request({ origin, path: '/echo', method: 'GET' });
    return (await body.json()) as Echo;
  }

  /**
   * Asks as `echo` does, and waits until the connection is back in its
   * agent's pool. Node's HTTP client hands a kept connection back only once
   * the response has ended and the request's own write has completed, in
   * either order, and a request sent sooner opens another connection.
   */
  async function echoAndKeep(dispatcher: Dispatcher, origin: string): Promise<Echo> {
    const agents = (origin.startsWith('https:') ? HttpsAgent : HttpAgent).prototype;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the agent as `this` below
    const emit = agents.emit;
    const kept = new Promise<void>((resolve) => {
      agents.emit = function (this: HttpAgent, event, ...args) {
        const heard = emit.call(this, event, ...args);
        if (event === 'free') {
          resolve();
        }
        return heard;
      };
    });
    try {
      const answer = await echo(dispatcher, origin);
      await kept;
      return answer;
    } finally {
      agents.emit = emit;
    }
  }

  describe('the protocol', () => {
    it(
      'speaks HTTP/2 where the server’s TLS chooses it, many requests over one connection',
      { timeout: 20_000 },
      async () => {
        const dispatcher = make();
        const before = h2Sessions;
        const answers = await Promise.all(
          Array.from({ length: 5 }, async () => echo(dispatcher, h2())),
        );
        assert.deepEqual(
          answers.map((answer) => answer.httpVersion),
          ['2.0', '2.0', '2.0', '2.0', '2.0'],
        );
        assert.equal(h2Sessions - before, 1);
        await dispatcher.close();
      },
    );

    it(
      'speaks HTTP/1.1 where the server’s TLS chooses it, and keeps the connection',
      { timeout: 20_000 },
      async () => {
        const dispatcher = make();
        const before = tlsConnections;
        // What the dispatcher opened, beside what the server accepted, so
        // that a failure says which side counted another connection.
        const opened: string[] = [];
        dispatcher.on('connect', (origin: URL) => opened.push(origin.origin));
        assert.equal((await echoAndKeep(dispatcher, tls())).httpVersion, '1.1');
        const afterFirst = opened.length;
        assert.equal((await echo(dispatcher, tls())).httpVersion, '1.1');
        assert.equal(
          tlsConnections - before,
          1,
          `the server accepted ${String(tlsConnections - before)}; the dispatcher opened ${String(afterFirst)} for the first request and ${String(opened.length - afterFirst)} for the second`,
        );
        await dispatcher.close();
      },
    );

    it('speaks HTTP/1.1 alone with allowH2 false', { timeout: 20_000 }, async () => {
      const dispatcher = make({ allowH2: false });
      assert.equal((await echo(dispatcher, h2())).httpVersion, '1.1');
      await dispatcher.close();
    });

    it(
      'takes no response over HTTP/2 that was cut off for a whole one',
      { timeout: 20_000 },
      async () => {
        const server = http2.createServer({ session });
        server.on('stream', (stream, headers) => {
          stream.on('error', () => undefined);
          const [, how = '', length] = (headers[':path'] ?? '').split('/');
          if (how === 'whole') {
            // Answered in full, the rest of the request is not wanted.
            stream.respond({ ':status': 200, 'content-length': '7' });
            stream.end('partial', () => {
              stream.close(http2.constants.NGHTTP2_CANCEL);
            });
            return;
          }
          stream.respond({
            ':status': 200,
            ...(length === undefined ? {} : { 'content-length': length }),
          });
          stream.write('partial', () => setTimeout(() => stream.session?.destroy(), 20));
        });
        const origin = `http://127.0.0.1:${String(await listening(server))}`;
        const dispatcher = make({ h2Options: { useH2c: true } });
        const read = async (path: string, body?: Readable): Promise<string> => {
          const response = await dispatcher.request({
            origin,
            path,
            method: body === undefined ? 'GET' : 'POST',
            ...(body === undefined ? {} : { body }),
          });
          return response.body.text();
        };
        try {
          for (const path of ['/cut', '/cut/1000']) {
            await assert.rejects(read(path), { code: 'UND_ERR_SOCKET' }, path);
          }
          const body = new PassThrough();
          body.write('some');
          assert.equal(await read('/whole', body), 'partial');
          body.destroy();
        } finally {
          await dispatcher.destroy();
          await new Promise<void>((resolve) => {
            server.close(() => {
              resolve();
            });
          });
        }
      },
    );

    it(
      'tells a whole response over HTTP/2 from one cut off in the same packet',
      { timeout: 20_000 },
      async () => {
        const [DATA, HEADERS, RESET, SETTINGS] = [0, 1, 3, 4];
        const [END_STREAM, END_HEADERS] = [1, 4];
        const frame = (type: number, flags: number, stream: number, payload: Buffer): Buffer => {
          const head = Buffer.alloc(9);
          head.writeUIntBE(payload.length, 0, 3);
          head.writeUInt8(type, 3);
          head.writeUInt8(flags, 4);
          head.writeUInt32BE(stream, 5);
          return Buffer.concat([head, payload]);
        };
        // The one byte is `:status: 200` in the compression of headers.
        const ok = (id: number): Buffer => frame(HEADERS, END_HEADERS, id, Buffer.from([0x88]));
        const data = (id: number, flags: number): Buffer =>
          frame(DATA, flags, id, Buffer.from('some'));
        const reset = (id: number, code: number): Buffer =>
          frame(RESET, 0, id, Buffer.from([0, 0, 0, code]));
        const { NGHTTP2_NO_ERROR, NGHTTP2_CANCEL } = http2.constants;
        let answers: (id: number) => Buffer[] = () => [];
        const server = createNetServer({ session }, (socket) => {
          socket.on('error', () => undefined);
          socket.write(frame(SETTINGS, 0, 0, Buffer.alloc(0)));
          const preface = 24;
          let held = Buffer.alloc(0);
          let at = preface;
          socket.on('data', (chunk) => {
            held = Buffer.concat([held, chunk]);
            while (held.length >= at + 9) {
              const type = held.readUInt8(at + 3);
              const id = held.readUInt32BE(at + 5);
              at += 9 + held.readUIntBE(at, 3);
              if (type === HEADERS) {
                socket.write(Buffer.concat(answers(id)));
              }
            }
          });
        });
        const origin = `http://127.0.0.1:${String(await listening(server))}`;
        const cases: [string, (id: number) => Buffer[], boolean][] = [
          [
            'whole, then reset',
            (id) => [ok(id), data(id, END_STREAM), reset(id, NGHTTP2_CANCEL)],
            true,
          ],
          ['cut off', (id) => [ok(id), data(id, 0), reset(id, NGHTTP2_CANCEL)], false],
          ['cut off, no error', (id) => [ok(id), data(id, 0), reset(id, NGHTTP2_NO_ERROR)], false],
          ['no response', (id) => [reset(id, NGHTTP2_NO_ERROR)], false],
        ];
        try {
          // A handler that pauses and resumes within a callback hears of the
          // next chunk only once that callback has returned.
          answers = (id) => [ok(id), data(id, 0), data(id, 0), data(id, END_STREAM)];
          const paced = make({ h2Options: { useH2c: true } });
          const heard: string[] = [];
          const callback = (name: string, controller: DispatchController): void => {
            heard.push(`${name} {`);
            controller.pause();
            controller.resume();
            heard.push('}');
          };
          await new Promise<void>((resolve, reject) => {
            paced.dispatch(
              { origin, path: '/', method: 'GET' },
              {
                onRequestStart: () => undefined,
                onResponseStart: (controller) => {
                  callback('start', controller);
                },
                onResponseData: (controller) => {
                  callback('data', controller);
                },
                onResponseEnd: () => {
                  resolve();
                },
                onResponseError: (_controller, error) => {
                  reject(error);
                },
              },
            );
          });
          const each = ['data {', '}'];
          assert.deepEqual(heard, ['start {', '}', ...each, ...each, ...each]);
          await paced.destroy();
          for (const [name, frames, whole] of cases) {
            answers = frames;
            for (const how of ['fetch', 'request', 'request with an open body']) {
              const dispatcher = make({ h2Options: { useH2c: true } });
              const body = new PassThrough();
              body.write('open');
              const read = async (): Promise<string> => {
                if (how === 'fetch') {
                  return (await fetch(origin, { dispatcher })).text();
                }
                const open = how !== 'request';
                const response = await dispatcher.request({
                  origin,
                  path: '/',
                  method: open ? 'POST' : 'GET',
                  ...(open ? { body } : {}),
                });
                return response.body.text();
              };
              if (whole) {
                assert.equal(await read(), 'some', `${name}, ${how}`);
              } else {
                await assert.rejects(
                  read(),
                  (error: NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException }) =>
                    (error.cause ?? error).code === 'UND_ERR_SOCKET',
                  `${name}, ${how}`,
                );
              }
              body.destroy();
              await dispatcher.destroy();
            }
          }
        } finally {
          await new Promise<void>((resolve) => {
            server.close(() => {
              resolve();
            });
          });
        }
      },
    );

    it('speaks HTTP/2 in the clear with useH2c', { timeout: 20_000 }, async () => {
      const dispatcher = make({ h2Options: { useH2c: true } });
      assert.equal((await echo(dispatcher, h2c())).httpVersion, '2.0');
      await dispatcher.close();
    });

    it(
      'gives Node’s own fetch HTTP/2, with whatever handler its release gives',
      { timeout: 20_000 },
      async () => {
        const dispatcher = make();
        const response = await fetch(`${h2()}/echo`, { dispatcher });
        assert.equal(((await response.json()) as Echo).httpVersion, '2.0');
        assert.equal(response.headers.get('x-repeated'), 'one, two');
        assert.equal(response.headers.get('content-type'), 'application/json');
        await dispatcher.close();
      },
    );

    it('drives a handler of the earlier form over HTTP/2', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      const chunks: Buffer[] = [];
      let headers: string[] = [];
      const status = await new Promise<number>((resolve, reject) => {
        let code = 0;
        const legacy: LegacyDispatchHandler = {
          onConnect: () => undefined,
          onHeaders: (statusCode: number, raw: Buffer[]) => {
            code = statusCode;
            headers = raw.map(String);
            return true;
          },
          onData: (chunk: Buffer) => {
            chunks.push(chunk);
            return true;
          },
          onComplete: () => {
            resolve(code);
          },
          onError: reject,
        };
        dispatcher.dispatch({ origin: h2(), path: '/echo', method: 'GET' }, legacy);
      });
      assert.equal(status, 200);
      assert.ok(headers.includes('content-type'));
      assert.equal((JSON.parse(Buffer.concat(chunks).toString()) as Echo).httpVersion, '2.0');
      await dispatcher.close();
    });

    it('drives a handler of the later form, with its controller', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      const events: string[] = [];
      await new Promise<void>((resolve, reject) => {
        const handler: DispatchHandler = {
          onRequestStart: () => events.push('start'),
          onResponseStart: (_controller, statusCode, headers) => {
            events.push(`response ${String(statusCode)} ${String(headers['content-type'])}`);
          },
          onResponseData: () => {
            if (!events.includes('data')) {
              events.push('data');
            }
          },
          onResponseEnd: () => {
            events.push('end');
            resolve();
          },
          onResponseError: (_controller, error) => {
            reject(error);
          },
        };
        dispatcher.dispatch({ origin: plain(), path: '/echo', method: 'GET' }, handler);
      });
      assert.deepEqual(events, ['start', 'response 200 application/json', 'data', 'end']);
      await dispatcher.close();
    });
  });

  describe('bodies and headers', () => {
    const bodies = (): [string, unknown, string][] => {
      const form = new FormData();
      form.append('field', 'value');
      return [
        ['a string', 'text', 'text'],
        ['a Buffer', Buffer.from('bytes'), 'bytes'],
        ['a Uint8Array', new TextEncoder().encode('array'), 'array'],
        ['a Readable', Readable.from(['re', 'adable']), 'readable'],
        [
          'an async iterable',
          (async function* () {
            yield 'as';
            await Promise.resolve();
            yield Buffer.from('ync');
          })(),
          'async',
        ],
        ['an iterable', [Buffer.from('it'), Buffer.from('erable')], 'iterable'],
        ['a Blob', new Blob(['blob'], { type: 'text/x-blob' }), 'blob'],
        ['a web stream', new Blob(['web']).stream(), 'web'],
        ['a FormData', form, 'name="field"'],
      ];
    };

    for (const [protocol, origin, options] of [
      ['HTTP/1.1', plain, {}],
      ['HTTP/2', h2, {}],
    ] as const) {
      it(`sends every form of body over ${protocol}`, { timeout: 20_000 }, async () => {
        const dispatcher = make(options);
        for (const [name, body, expected] of bodies()) {
          const { body: response } = await dispatcher.request({
            origin: origin(),
            path: '/echo',
            method: 'POST',
            body: body as never,
          });
          const echoed = (await response.json()) as Echo;
          assert.ok(echoed.body.includes(expected), `${name}: ${echoed.body}`);
          if (name === 'a Blob') {
            assert.equal(echoed.headers['content-type'], 'text/x-blob');
          }
          if (name === 'a FormData') {
            assert.match(String(echoed.headers['content-type']), /^multipart\/form-data/);
          }
        }
        await dispatcher.close();
      });

      it(`waits for a streamed body to drain over ${protocol} without piling up listeners`, async () => {
        const dispatcher = make(options);
        const warnings: Error[] = [];
        const warned = (warning: Error): void => {
          warnings.push(warning);
        };
        process.on('warning', warned);
        try {
          const chunk = Buffer.alloc(64 * 1024, 'd');
          const { body: response } = await dispatcher.request({
            origin: origin(),
            path: '/echo',
            method: 'POST',
            body: (async function* () {
              for (let i = 0; i < 40; i += 1) {
                await Promise.resolve();
                yield chunk;
              }
            })(),
          });
          const echoed = (await response.json()) as Echo;
          assert.equal(echoed.body.length, 40 * chunk.length);
          await new Promise((resolve) => setImmediate(resolve));
          assert.deepEqual(
            warnings.filter((warning) => warning.name === 'MaxListenersExceededWarning'),
            [],
          );
        } finally {
          process.off('warning', warned);
          await dispatcher.close();
        }
      });
    }

    it(
      'takes headers as an object, a flat list, a Map and Headers, as undici does',
      { timeout: 20_000 },
      async () => {
        const dispatcher = make();
        for (const headers of [
          { 'x-one': '1', 'x-many': ['a', 'b'] },
          ['x-one', '1', 'x-many', 'a', 'x-many', 'b'],
          new Map<string, string | string[]>([
            ['x-one', '1'],
            ['x-many', ['a', 'b']],
          ]),
          new Headers([
            ['x-one', '1'],
            ['x-many', 'a'],
            ['x-many', 'b'],
          ]),
        ]) {
          const { body } = await dispatcher.request({
            origin: plain(),
            path: '/echo',
            method: 'GET',
            headers: headers as never,
          });
          const echoed = (await body.json()) as Echo;
          assert.equal(echoed.headers['x-one'], '1');
          assert.equal(echoed.headers['x-many'], 'a, b');
        }
        await dispatcher.close();
      },
    );

    it('refuses what undici refuses, before anything is sent', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      for (const [options, code] of [
        [{ origin: plain(), path: 'no-slash', method: 'GET' }, 'UND_ERR_INVALID_ARG'],
        [{ origin: plain(), path: '/', method: 'BAD METHOD' }, 'UND_ERR_INVALID_ARG'],
        [{ origin: 'ftp://example.com', path: '/', method: 'GET' }, 'UND_ERR_INVALID_ARG'],
        [
          { origin: plain(), path: '/', method: 'GET', headers: { 'transfer-encoding': 'x' } },
          'UND_ERR_INVALID_ARG',
        ],
        [
          { origin: plain(), path: '/', method: 'GET', headers: { expect: '100-continue' } },
          'UND_ERR_NOT_SUPPORTED',
        ],
        [{ origin: plain(), path: '/', method: 'GET', headersTimeout: -1 }, 'UND_ERR_INVALID_ARG'],
      ] as const) {
        await assert.rejects(dispatcher.request(options as never), { code });
      }
      await dispatcher.close();
    });

    it('adds query parameters to the path', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      const { body } = await dispatcher.request({
        origin: plain(),
        path: '/echo',
        method: 'GET',
        query: { a: 1, b: ['x', 'y'] },
      });
      assert.equal(((await body.json()) as Echo).url, '/echo?a=1&b=x&b=y');
      await dispatcher.close();
    });
  });

  describe('request()', () => {
    it(
      'reads the body every way, with the headers, raw headers and the opaque value',
      { timeout: 20_000 },
      async () => {
        const dispatcher = make();
        const read = async (
          how: 'text' | 'json' | 'bytes' | 'arrayBuffer' | 'blob',
        ): Promise<unknown> => {
          const { body } = await dispatcher.request({
            origin: plain(),
            path: '/echo',
            method: 'GET',
          });
          return body[how]();
        };
        assert.match((await read('text')) as string, /"method":"GET"/);
        assert.equal(((await read('json')) as Echo).method, 'GET');
        assert.ok((await read('bytes')) instanceof Uint8Array);
        assert.ok((await read('arrayBuffer')) instanceof ArrayBuffer);
        assert.equal(((await read('blob')) as Blob).type, 'application/json');
        const data = await dispatcher.request({
          origin: plain(),
          path: '/echo',
          method: 'GET',
          opaque: { mine: true },
        });
        assert.equal(data.statusCode, 200);
        assert.equal(data.statusText, 'OK');
        assert.deepEqual(data.headers['x-repeated'], ['one', 'two']);
        assert.deepEqual(data.opaque, { mine: true });
        await assert.rejects(data.body.formData(), { code: 'UND_ERR_NOT_SUPPORTED' });
        await data.body.text();
        await assert.rejects(data.body.text(), TypeError);
        const raw = await dispatcher.request({
          origin: plain(),
          path: '/echo',
          method: 'GET',
          responseHeaders: 'raw',
        });
        assert.ok(Array.isArray(raw.headers));
        await raw.body.dump();
        await dispatcher.close();
      },
    );

    for (const [protocol, origin] of [
      ['HTTP/1.1', plain],
      ['HTTP/2', h2],
    ] as const) {
      it(`gives the trailers over ${protocol}`, { timeout: 20_000 }, async () => {
        const dispatcher = make();
        const { body, trailers } = await dispatcher.request({
          origin: origin(),
          path: '/trailers',
          method: 'GET',
        });
        assert.equal(await body.text(), 'with trailers');
        assert.equal(trailers['x-check'], 'done');
        await dispatcher.close();
      });
    }

    it(
      'gives informational responses to onInfo, and waits for 100 Continue',
      { timeout: 20_000 },
      async () => {
        const dispatcher = make();
        const infos: number[] = [];
        const { body } = await dispatcher.request({
          origin: plain(),
          path: '/early',
          method: 'GET',
          onInfo: ({ statusCode }) => infos.push(statusCode),
        });
        assert.equal(await body.text(), 'after hints');
        assert.deepEqual(infos, [103]);
        const continued = await dispatcher.request({
          origin: plain(),
          path: '/echo',
          method: 'POST',
          body: 'after continue',
          expectContinue: true,
          onInfo: ({ statusCode }) => infos.push(statusCode),
        });
        const echoed = (await continued.body.json()) as Echo;
        assert.equal(echoed.body, 'after continue');
        assert.equal(echoed.headers['expect'], '100-continue');
        await dispatcher.close();
      },
    );

    it('aborts with its signal, with the signal’s reason', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      const controller = new AbortController();
      const pending = dispatcher.request({
        origin: plain(),
        path: '/slow-headers',
        method: 'GET',
        signal: controller.signal,
      });
      setTimeout(() => {
        controller.abort(new Error('changed my mind'));
      }, 20);
      await assert.rejects(pending, { message: 'changed my mind' });
      await dispatcher.destroy();
    });

    it(
      'fails with undici’s codes for timeouts and a response too large',
      { timeout: 20_000 },
      async () => {
        // The headers of /slow-headers come after 400 ms, past a timeout of
        // 50 ms however fast the machine.
        const impatient = make({ headersTimeout: 50 });
        await assert.rejects(
          impatient.request({ origin: plain(), path: '/slow-headers', method: 'GET' }),
          { code: 'UND_ERR_HEADERS_TIMEOUT' },
        );
        await impatient.destroy();
        // The body of /stall stops after its first chunk. The headers may take
        // a while on a slow machine, so only the body is timed tightly.
        const waiting = make({ bodyTimeout: 200 });
        const stalled = await waiting.request({ origin: plain(), path: '/stall', method: 'GET' });
        await assert.rejects(stalled.body.text(), { code: 'UND_ERR_BODY_TIMEOUT' });
        await waiting.destroy();
        const limited = make({ maxResponseSize: 1024 });
        await assert.rejects(limited.request({ origin: plain(), path: '/big', method: 'GET' }), {
          code: 'UND_ERR_RES_EXCEEDED_MAX_SIZE',
        });
        const chunked = await limited.request({
          origin: plain(),
          path: '/chunked-big',
          method: 'GET',
        });
        await assert.rejects(chunked.body.text(), { code: 'UND_ERR_RES_EXCEEDED_MAX_SIZE' });
        await limited.destroy();
      },
    );

    it(
      'works with undici’s own request() and stream() functions',
      { timeout: 20_000 },
      async () => {
        const dispatcher = make();
        const { statusCode, body } = await undiciRequest(`${plain()}/echo`, {
          dispatcher: dispatcher as never,
        });
        assert.equal(statusCode, 200);
        assert.equal(((await body.json()) as Echo).url, '/echo');
        const chunks: Buffer[] = [];
        await undiciStream(
          `${h2()}/echo`,
          { dispatcher: dispatcher as never, method: 'GET', opaque: null },
          () =>
            new Writable({
              write(chunk: Buffer, _encoding, done) {
                chunks.push(chunk);
                done();
              },
            }),
        );
        assert.equal((JSON.parse(Buffer.concat(chunks).toString()) as Echo).httpVersion, '2.0');
        await dispatcher.close();
      },
    );
  });

  describe('the other calls', () => {
    it('stream() writes the body into the factory’s writable', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      const chunks: Buffer[] = [];
      const { opaque, trailers } = await dispatcher.stream(
        { origin: plain(), path: '/trailers', method: 'GET', opaque: 'mine' },
        ({ statusCode }) => {
          assert.equal(statusCode, 200);
          return new Writable({
            write(chunk: Buffer, _encoding, done) {
              chunks.push(chunk);
              done();
            },
          });
        },
      );
      assert.equal(Buffer.concat(chunks).toString(), 'with trailers');
      assert.equal(opaque, 'mine');
      assert.equal(trailers['x-check'], 'done');
      await dispatcher.close();
    });

    it(
      'pipeline() sends what is written and reads what the handler makes',
      { timeout: 20_000 },
      async () => {
        const dispatcher = make();
        const duplex = dispatcher.pipeline(
          { origin: plain(), path: '/echo', method: 'POST' },
          ({ body }) =>
            body.pipe(
              new Transform({
                transform(chunk: Buffer, _encoding, done) {
                  done(null, chunk.toString().toUpperCase());
                },
              }),
            ),
        );
        const chunks: Buffer[] = [];
        duplex.on('data', (chunk: Buffer) => chunks.push(chunk));
        duplex.end('piped');
        await once(duplex, 'end');
        assert.match(Buffer.concat(chunks).toString(), /"BODY":"PIPED"/);
        await dispatcher.close();
      },
    );

    it('upgrade() hands over the connection', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      const { socket, headers } = await dispatcher.upgrade({
        origin: plain(),
        path: '/',
        protocol: 'echo',
      });
      assert.equal(headers['upgrade'], 'echo');
      socket.write('over the upgrade');
      const [chunk] = (await once(socket, 'data')) as [Buffer];
      assert.equal(chunk.toString(), 'over the upgrade');
      socket.destroy();
      await dispatcher.close();
    });

    it(
      'connect() opens a tunnel, and fails one the server refuses',
      { timeout: 20_000 },
      async () => {
        const dispatcher = make();
        const { socket, statusCode } = await dispatcher.connect({
          origin: plain(),
          path: 'example.com:443',
        });
        assert.equal(statusCode, 200);
        socket.write('through the tunnel');
        const [chunk] = (await once(socket, 'data')) as [Buffer];
        assert.equal(chunk.toString(), 'through the tunnel');
        socket.destroy();
        await assert.rejects(dispatcher.connect({ origin: plain(), path: 'refused.example:443' }), {
          code: 'UND_ERR_SOCKET',
        });
        await dispatcher.close();
      },
    );

    it(
      'compose() runs requests through interceptors, and rejects what is not one',
      { timeout: 20_000 },
      async () => {
        const dispatcher = make();
        const composed = dispatcher.compose(
          (dispatch) => (options, handler) =>
            dispatch(
              { ...options, headers: { ...(options.headers as object), 'x-intercepted': 'yes' } },
              handler,
            ),
        );
        const { body } = await composed.request({ origin: plain(), path: '/echo', method: 'GET' });
        assert.equal(((await body.json()) as Echo).headers['x-intercepted'], 'yes');
        assert.equal(composed.session, session);
        assert.throws(() => dispatcher.compose('no' as never), TypeError);
        await composed.close();
        assert.equal(dispatcher.closed, true);
      },
    );

    it(
      'carries a WebSocket of Node’s own',
      { timeout: 20_000, skip: typeof WebSocket === 'undefined' },
      async () => {
        const dispatcher = make();
        const socket = new WebSocket(`ws://127.0.0.1:${String(plainPort)}/ws`, {
          dispatcher,
        } as never);
        await once(socket as never, 'open');
        socket.send('hello');
        const [message] = (await once(socket as never, 'message')) as [{ data: string }];
        assert.equal(message.data, 'echo hello');
        socket.close();
        await once(socket as never, 'close');
        await dispatcher.close();
      },
    );
    it(
      'carries Node’s own WebSocket with no dispatcher, once useForDefaults routes it',
      { timeout: 20_000, skip: typeof WebSocket === 'undefined' },
      async () => {
        const refusing = testSession({ refuse: ['loopback'] });
        useForDefaults({ session: refusing });
        try {
          // The session refuses loopback, so the socket fails: it went
          // through the session, not around it.
          const socket = new WebSocket(`ws://127.0.0.1:${String(plainPort)}/ws`);
          const [event] = (await Promise.race([
            once(socket as never, 'error'),
            once(socket as never, 'open'),
          ])) as [Event];
          assert.equal(event.type, 'error');
        } finally {
          restoreDefaults();
          await refusing.close();
        }
        useForDefaults({ session });
        try {
          const socket = new WebSocket(`ws://127.0.0.1:${String(plainPort)}/ws`);
          await once(socket as never, 'open');
          socket.send('defaults');
          const [message] = (await once(socket as never, 'message')) as [{ data: string }];
          assert.equal(message.data, 'echo defaults');
          socket.close();
          await once(socket as never, 'close');
        } finally {
          restoreDefaults();
        }
      },
    );
  });

  describe('its connections', () => {
    it(
      'closes each connection after its request with pipelining 0',
      { timeout: 20_000 },
      async () => {
        const dispatcher = make({ pipelining: 0 });
        const before = plainConnections;
        await echo(dispatcher, plain());
        await echo(dispatcher, plain());
        assert.equal(plainConnections - before, 2);
        await dispatcher.close();
      },
    );

    it(
      'opens a new connection after maxRequestsPerClient requests',
      { timeout: 20_000 },
      async () => {
        const dispatcher = make({ maxRequestsPerClient: 2 });
        const before = plainConnections;
        await echoAndKeep(dispatcher, plain());
        await echo(dispatcher, plain());
        await echo(dispatcher, plain());
        assert.equal(plainConnections - before, 2);
        await dispatcher.close();
      },
    );

    it('reports its connections as events and stats', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      const connected: string[] = [];
      dispatcher.on('connect', (origin: URL, targets: unknown[]) => {
        connected.push(origin.origin);
        assert.deepEqual(targets, [dispatcher]);
      });
      await echo(dispatcher, plain());
      assert.deepEqual(connected, [plain()]);
      assert.equal(dispatcher.stats[plain()]?.connected, 1);
      assert.equal(dispatcher.stats[plain()]?.running, 0);
      await dispatcher.close();
    });

    it(
      'close() waits for requests on their way, then refuses new ones',
      { timeout: 20_000 },
      async () => {
        const dispatcher = make();
        const pending = dispatcher.request({
          origin: plain(),
          path: '/slow-headers',
          method: 'GET',
        });
        const closing = dispatcher.close();
        assert.equal(dispatcher.closed, true);
        await assert.rejects(
          dispatcher.request({ origin: plain(), path: '/echo', method: 'GET' }),
          {
            code: 'UND_ERR_CLOSED',
          },
        );
        assert.equal(await (await pending).body.text(), 'late');
        await closing;
      },
    );

    it('destroy() aborts every request on its way', { timeout: 20_000 }, async () => {
      // Each request is under way, the server holding it, when destroy() comes.
      const underWay = async (before: number): Promise<void> => {
        await until(() => slowHeaders > before, 10_000);
        assert.ok(slowHeaders > before, 'the request never reached the server');
      };
      const dispatcher = make();
      let before = slowHeaders;
      const pending = dispatcher.request({ origin: plain(), path: '/slow-headers', method: 'GET' });
      await underWay(before);
      await dispatcher.destroy();
      await assert.rejects(pending, { code: 'UND_ERR_DESTROYED' });
      assert.equal(dispatcher.destroyed, true);
      const other = make();
      before = slowHeaders;
      const second = other.request({ origin: plain(), path: '/slow-headers', method: 'GET' });
      await underWay(before);
      await other.destroy(new Error('gone'));
      await assert.rejects(second, { message: 'gone' });
    });

    it(
      'sends every request to socketPath, HTTP/2 over TLS included',
      { timeout: 20_000, skip: process.platform === 'win32' },
      async () => {
        const path = join(tmpdir(), `underneath-node-test-dispatcher-${String(process.pid)}.sock`);
        const local = http2.createSecureServer(
          { ...credentials, session, allowHTTP1: true },
          answer,
        );
        local.listen(path);
        await once(local, 'listening');
        const dispatcher = make({ socketPath: path });
        assert.equal((await echo(dispatcher, 'https://localhost')).httpVersion, '2.0');
        await dispatcher.close();
        await new Promise<void>((resolve) => {
          local.close(() => {
            resolve();
          });
        });
      },
    );
  });

  describe('anonymity', () => {
    it(
      'opens every connection through its session, for every protocol and call',
      { timeout: 20_000 },
      async () => {
        const refusing = testSession({ refuse: ['loopback', 'localNetwork'] });
        const dispatcher = new Dispatcher({
          session: refusing,
          connect: { ca: credentials.cert },
          h2Options: { useH2c: true },
        });
        const plainOnly = new Dispatcher({ session: refusing });
        const refused = { code: 'ERR_UNDERNEATH_REFUSED' };
        await assert.rejects(
          dispatcher.request({ origin: h2(), path: '/', method: 'GET' }),
          refused,
        );
        await assert.rejects(
          dispatcher.request({ origin: tls(), path: '/', method: 'GET' }),
          refused,
        );
        await assert.rejects(
          dispatcher.request({ origin: h2c(), path: '/', method: 'GET' }),
          refused,
        );
        await assert.rejects(
          plainOnly.request({ origin: plain(), path: '/', method: 'GET' }),
          refused,
        );
        await assert.rejects(plainOnly.upgrade({ origin: plain(), path: '/' }), refused);
        await assert.rejects(
          plainOnly.connect({ origin: plain(), path: 'example.com:443' }),
          refused,
        );
        await assert.rejects(fetch(`${h2()}/`, { dispatcher }), (error: Error) => {
          assert.equal((error.cause as { code?: string } | undefined)?.code, refused.code);
          return true;
        });
        await dispatcher.destroy();
        await plainOnly.destroy();
        await refusing.close();
      },
    );

    it(
      'keeps its session when its TLS options carry a TLS session to resume',
      { timeout: 20_000 },
      async () => {
        const refusing = testSession({ refuse: ['loopback'] });
        const dispatcher = new Dispatcher({
          session: refusing,
          connect: { ca: credentials.cert, session: Buffer.alloc(16) } as never,
        });
        // Through the default session, the request would fail otherwise: in
        // the tests, the default session refuses to open at all.
        await assert.rejects(dispatcher.request({ origin: tls(), path: '/', method: 'GET' }), {
          code: 'ERR_UNDERNEATH_REFUSED',
        });
        await dispatcher.destroy();
        await refusing.close();
      },
    );

    it(
      'lets Node.js open no connection of its own, over any protocol',
      { timeout: 20_000 },
      async () => {
        const warnings: string[] = [];
        const onWarning = (warning: Error & { code?: string }): void => {
          if (warning.code === 'UNDERNEATH_DIRECT_CONNECTION') {
            warnings.push(warning.message);
          }
        };
        process.on('warning', onWarning);
        const stop = watch();
        try {
          const dispatcher = make();
          // HTTP/2 in the clear goes to every `http:` origin of a dispatcher
          // that asks for it, so it has a dispatcher of its own.
          const clear = make({ h2Options: { useH2c: true } });
          await echo(dispatcher, plain());
          await echo(dispatcher, tls());
          await echo(dispatcher, h2());
          await echo(clear, h2c());
          await clear.close();
          const { socket } = await dispatcher.upgrade({
            origin: plain(),
            path: '/',
            protocol: 'echo',
          });
          socket.destroy();
          const response = await fetch(`${h2()}/echo`, { dispatcher });
          await response.text();
          await dispatcher.close();
          await new Promise((resolve) => setImmediate(resolve));
        } finally {
          stop();
          process.off('warning', onWarning);
        }
        assert.deepEqual(warnings, []);
      },
    );
  });
});

it('takes a PassThrough as a body, as a stream of the caller', { timeout: 20_000 }, async () => {
  const session = testSession();
  const server = createHttpServer({ session }, answer);
  const port = await listening(server);
  const dispatcher = new Dispatcher({ session });
  const body = new PassThrough();
  const pending = dispatcher.request({
    origin: `http://127.0.0.1:${String(port)}`,
    path: '/echo',
    method: 'PUT',
    body,
  });
  body.write('written ');
  body.end('later');
  assert.equal(((await (await pending).body.json()) as Echo).body, 'written later');
  await dispatcher.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  await session.close();
});

it(
  'keeps the error of a body that fails before it is read, for its reader',
  { timeout: 20_000 },
  async () => {
    // As when a response grows past maxResponseSize while the caller still
    // awaits request(): the error reaches the reader, and no one else.
    const body = new BodyReadable({
      resume: () => undefined,
      abort: () => undefined,
      contentType: '',
    });
    body.destroy(Object.assign(new Error('too large'), { code: 'UND_ERR_RES_EXCEEDED_MAX_SIZE' }));
    await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(body.text(), { code: 'UND_ERR_RES_EXCEEDED_MAX_SIZE' });
  },
);
