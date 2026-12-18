// The dispatcher's edge cases: cancellation, limits, the pool's bookkeeping
// and the forms of body and handler that undici's own calls give, each
// against loopback servers of the package's own.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Http2ServerRequest, Http2ServerResponse, ServerHttp2Session } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { type Duplex, PassThrough, Writable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { FormData as UndiciFormData, interceptors } from 'undici';

import { createServer as createHttpServer } from '../src/http.ts';
import http2 from '../src/http2.ts';
import {
  Dispatcher,
  type DispatcherOptions,
  type DispatchFunction,
  type DispatchHandler,
  type DispatchInterceptor,
  type Session,
} from '../src/index.ts';
import { testSession } from './support.ts';

type Request = IncomingMessage | Http2ServerRequest;
type Response = ServerResponse | Http2ServerResponse;

/** What `/echo` answers with. */
interface Echo {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** Waits `ms` milliseconds. */
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Dispatcher, edge cases', () => {
  let session: Session;
  let plainPort: number;
  let sixPort: number;
  let h2cPort: number;
  let h2cSessions = 0;
  /** The paths the servers received, in order. */
  const received: string[] = [];
  /** The open answers of `/hold`, ended by the tests. */
  const held: Response[] = [];
  /** The requests that wait for 100 Continue, never answered. */
  const unanswered: ServerResponse[] = [];
  const timers = new Set<NodeJS.Timeout>();
  const closers: (() => Promise<void>)[] = [];

  function answer(req: Request, res: Response): void {
    const url = new URL(req.url ?? '/', 'http://test');
    received.push(url.pathname);
    const reply = res as ServerResponse;
    switch (url.pathname) {
      case '/echo': {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          reply.setHeader('content-type', 'application/json');
          reply.end(
            JSON.stringify({
              method: req.method,
              headers: req.headers,
              body: Buffer.concat(chunks).toString(),
            }),
          );
        });
        return;
      }
      case '/hold':
        held.push(res);
        return;
      case '/slow': {
        const timer = setTimeout(() => {
          timers.delete(timer);
          reply.end('slow');
        }, 100);
        timers.add(timer);
        return;
      }
      case '/head':
        reply.setHeader('content-length', '200');
        reply.end();
        return;
      case '/big-head':
        reply.setHeader('x-big', 'a'.repeat(4096));
        reply.end();
        return;
      case '/drain':
        // Reads nothing of the request's body, and answers late.
        return;
      default:
        reply.end('ok');
    }
  }

  async function listening(
    server: {
      listen(port: number, host: string): unknown;
      address(): unknown;
      once(event: string, listener: () => void): unknown;
      close(callback: () => void): unknown;
    },
    host = '127.0.0.1',
  ): Promise<number> {
    server.listen(0, host);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    closers.push(async () => {
      (server as { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    });
    return (server.address() as AddressInfo).port;
  }

  before(async () => {
    session = testSession();
    const plain = createHttpServer({ session }, answer);
    plain.on('checkContinue', (req: IncomingMessage, res: ServerResponse) => {
      received.push(`continue ${req.url ?? ''}`);
      if (req.url === '/refuse') {
        res.statusCode = 417;
        res.end();
      }
      // Any other path is left waiting, with neither 100 nor an answer.
      else {
        unanswered.push(res);
      }
    });
    plain.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
      received.push(req.url ?? '');
      socket.on('error', () => undefined);
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: echo\r\n\r\n',
      );
      socket.pipe(socket);
    });
    plainPort = await listening(plain);
    sixPort = await listening(createHttpServer({ session }, answer), '::1');
    const h2c = http2.createServer({ session }, answer);
    h2c.on('session', (s: ServerHttp2Session) => {
      h2cSessions += 1;
      s.on('error', () => undefined);
    });
    h2cPort = await listening(h2c);
  });

  after(async () => {
    for (const timer of timers) {
      clearTimeout(timer);
    }
    for (const res of unanswered) {
      res.socket?.destroy();
    }
    for (const res of held) {
      (res as ServerResponse).socket?.destroy();
    }
    for (const close of closers) {
      await close();
    }
    await session.close();
  });

  const make = (options: DispatcherOptions = {}): Dispatcher =>
    new Dispatcher({ session, ...options });
  const plain = (): string => `http://127.0.0.1:${String(plainPort)}`;
  const h2c = (): string => `http://127.0.0.1:${String(h2cPort)}`;

  /** Ends every held answer. */
  function release(): void {
    for (const res of held.splice(0)) {
      (res as ServerResponse).end('released');
    }
  }

  it('reaches an IPv6 address', { timeout: 20_000 }, async () => {
    const dispatcher = make();
    const { statusCode, body } = await dispatcher.request({
      origin: `http://[::1]:${String(sixPort)}`,
      path: '/',
      method: 'GET',
    });
    assert.equal(statusCode, 200);
    assert.equal(await body.text(), 'ok');
    await dispatcher.close();
  });

  it('refuses HTTP/2 settings out of range when it is made', () => {
    for (const h2Options of [
      { initialWindowSize: -1 },
      { initialWindowSize: 2 ** 31 },
      { connectionWindowSize: -1 },
      { maxConcurrentStreams: 0 },
      { pingInterval: -1 },
    ]) {
      assert.throws(
        () => make({ h2Options: { useH2c: true, ...h2Options } }),
        { code: 'UND_ERR_INVALID_ARG' },
        JSON.stringify(h2Options),
      );
    }
    assert.throws(() => make({ initialWindowSize: 1.5 }), { code: 'UND_ERR_INVALID_ARG' });
  });

  describe('cancellation', () => {
    for (const call of ['request', 'stream'] as const) {
      it(`${call}() with an aborted signal sends nothing`, { timeout: 20_000 }, async () => {
        const dispatcher = make({ h2Options: { useH2c: true } });
        const reason = new Error('stop');
        const options = {
          origin: h2c(),
          path: `/aborted-${call}`,
          method: 'GET',
          signal: AbortSignal.abort(reason),
        };
        let made = 0;
        const sent =
          call === 'request'
            ? dispatcher.request(options)
            : dispatcher.stream(options, () => {
                made += 1;
                return new PassThrough();
              });
        await assert.rejects(sent, (error) => error === reason);
        await sleep(100);
        assert.equal(made, 0);
        assert.ok(!received.includes(`/aborted-${call}`));
        await dispatcher.close();
      });

      it(
        `${call}() aborted while its connection opens sends nothing`,
        { timeout: 20_000 },
        async () => {
          const dispatcher = make({ h2Options: { useH2c: true } });
          const controller = new AbortController();
          const reason = new Error('stop');
          const options = {
            origin: h2c(),
            path: `/aborting-${call}`,
            method: 'GET',
            signal: controller.signal,
          };
          let made = 0;
          const sent =
            call === 'request'
              ? dispatcher.request(options)
              : dispatcher.stream(options, () => {
                  made += 1;
                  return new PassThrough();
                });
          controller.abort(reason);
          await assert.rejects(sent, (error) => error === reason);
          await sleep(100);
          assert.equal(made, 0);
          assert.ok(!received.includes(`/aborting-${call}`));
          await dispatcher.close();
        },
      );
    }

    it('a cancelled upload destroys its source', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      const source = new PassThrough();
      source.write('first');
      const controller = new AbortController();
      const sent = dispatcher.request({
        origin: plain(),
        path: '/drain',
        method: 'POST',
        body: source,
        signal: controller.signal,
      });
      while (!received.includes('/drain')) {
        await sleep(5);
      }
      controller.abort(new Error('stop'));
      await assert.rejects(sent, { message: 'stop' });
      await sleep(20);
      assert.equal(source.destroyed, true);
      await dispatcher.destroy();
    });

    it('destroy() cancels a connection still opening', { timeout: 20_000 }, async () => {
      const dispatcher = make({ h2Options: { useH2c: true } });
      const events: string[] = [];
      dispatcher.on('connect', () => events.push('connect'));
      const sent = dispatcher.request({ origin: h2c(), path: '/', method: 'GET' });
      sent.catch(() => undefined);
      await dispatcher.destroy();
      await assert.rejects(sent, { code: 'UND_ERR_DESTROYED' });
      await sleep(100);
      assert.deepEqual(events, []);
      assert.deepEqual(dispatcher.stats, {});
    });

    it('is destroyed once close() has finished', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      await dispatcher.close();
      assert.equal(dispatcher.destroyed, true);
    });
  });

  describe('the calls', () => {
    it('takes a handler of the earlier form that also has onRequestUpgrade, as fetch gives on Node.js 22 and 24', async () => {
      const dispatcher = make();
      const chunks: Buffer[] = [];
      const done = new Promise<number>((resolve, reject) => {
        let status = 0;
        dispatcher.dispatch(
          { origin: plain(), path: '/', method: 'GET' },
          {
            onConnect: () => undefined,
            onHeaders: (statusCode: number) => {
              status = statusCode;
              return true;
            },
            onData: (chunk: Buffer) => {
              chunks.push(chunk);
              return true;
            },
            onComplete: () => {
              resolve(status);
            },
            onError: reject,
            onUpgrade: () => undefined,
            onRequestUpgrade: () => undefined,
          },
        );
      });
      assert.equal(await done, 200);
      assert.equal(Buffer.concat(chunks).toString(), 'ok');
      await dispatcher.close();
    });

    it('request() runs through undici’s own interceptors', { timeout: 20_000 }, async () => {
      // undici's types name its own options; the interceptor takes these.
      const dispatcher = make().compose(
        interceptors.responseError() as unknown as DispatchInterceptor,
      );
      const { statusCode, body } = await dispatcher.request({
        origin: plain(),
        path: '/',
        method: 'GET',
      });
      assert.equal(statusCode, 200);
      assert.equal(await body.text(), 'ok');
      await dispatcher.close();
    });

    it('gives the calls the context their interceptors share', { timeout: 20_000 }, async () => {
      const sharing =
        (dispatch: DispatchFunction): DispatchFunction =>
        (options, handler) => {
          const inner = handler as DispatchHandler;
          return dispatch(options, {
            ...Object.fromEntries(
              Object.entries(Object.getOwnPropertyDescriptors(Object.getPrototypeOf(inner))).map(
                ([key]) => [key, (inner as Record<string, unknown>)[key]],
              ),
            ),
            onRequestStart(controller, context) {
              (context as { value?: number }).value = 42;
              inner.onRequestStart?.(controller, context);
            },
            onResponseStart: inner.onResponseStart?.bind(inner),
            onResponseData: inner.onResponseData?.bind(inner),
            onResponseEnd: inner.onResponseEnd?.bind(inner),
            onResponseError: inner.onResponseError?.bind(inner),
          } as DispatchHandler);
        };
      const dispatcher = make().compose(sharing);
      const { context, body } = await dispatcher.request({
        origin: plain(),
        path: '/',
        method: 'GET',
      });
      await body.text();
      assert.equal((context as { value?: number }).value, 42);
      await dispatcher.close();
    });

    it('request() gives opaque as null when none is given', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      const { opaque, body } = await dispatcher.request({
        origin: plain(),
        path: '/',
        method: 'GET',
      });
      await body.text();
      assert.equal(opaque, null);
      await dispatcher.close();
    });

    it('stream() fails when its writable closes early', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      await assert.rejects(
        dispatcher.stream({ origin: plain(), path: '/', method: 'GET' }, () => {
          const out: Writable = new Writable({
            write(_chunk, _encoding, done) {
              out.destroy();
              done();
            },
          });
          return out;
        }),
        { code: 'ERR_STREAM_PREMATURE_CLOSE' },
      );
      await dispatcher.close();
    });

    it('stream() and pipeline() refuse CONNECT, sending nothing', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      await assert.rejects(
        dispatcher.stream(
          { origin: plain(), path: 'stream.example:443', method: 'CONNECT' },
          () => new PassThrough(),
        ),
        { code: 'UND_ERR_INVALID_ARG' },
      );
      const duplex = dispatcher.pipeline(
        { origin: plain(), path: 'pipeline.example:443', method: 'CONNECT' },
        ({ body }) => body,
      );
      const [error] = (await once(duplex, 'error')) as [Error & { code?: string }];
      assert.equal(error.code, 'UND_ERR_INVALID_ARG');
      assert.equal(dispatcher.stats[plain()], undefined);
      await dispatcher.close();
    });

    it(
      'refuses an upgrade to a handler that cannot take the connection',
      { timeout: 20_000 },
      async () => {
        const dispatcher = make();
        const error = await new Promise<Error & { code?: string }>((resolve) => {
          dispatcher.dispatch(
            { origin: plain(), path: '/up', method: 'GET', upgrade: 'echo' },
            {
              onResponseError: (_controller, failure) => {
                resolve(failure);
              },
            },
          );
        });
        assert.equal(error.code, 'UND_ERR_INVALID_ARG');
        assert.ok(!received.includes('/up'));
        await dispatcher.close();
      },
    );

    it('takes headers as a list of pairs', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      const { body } = await dispatcher.request({
        origin: plain(),
        path: '/echo',
        method: 'GET',
        headers: [['x-hello', 'pairs']] as const,
      });
      assert.equal(((await body.json()) as Echo).headers['x-hello'], 'pairs');
      await dispatcher.close();
    });

    it('sends a form of undici’s own', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      const form = new UndiciFormData();
      form.append('field', 'value');
      const { body } = await dispatcher.request({
        origin: plain(),
        path: '/echo',
        method: 'POST',
        body: form,
      });
      const echo = (await body.json()) as Echo;
      assert.match(String(echo.headers['content-type']), /^multipart\/form-data; boundary=/);
      assert.match(echo.body, /name="field"\r\n\r\nvalue\r\n/);
      await dispatcher.close();
    });

    it('gives the body’s web stream without using the body', { timeout: 20_000 }, async () => {
      const dispatcher = make();
      const { body } = await dispatcher.request({ origin: plain(), path: '/', method: 'GET' });
      const web = body.body;
      assert.equal(body.body, web);
      assert.equal(body.bodyUsed, false);
      assert.equal(await body.text(), 'ok');
      await dispatcher.close();
    });
  });

  describe('limits', () => {
    it('lets an empty HEAD response declare a length over maxResponseSize', async () => {
      const dispatcher = make({ maxResponseSize: 10 });
      const { statusCode, body } = await dispatcher.request({
        origin: plain(),
        path: '/head',
        method: 'HEAD',
      });
      assert.equal(statusCode, 200);
      assert.equal(await body.text(), '');
      await dispatcher.close();
    });

    it('reports a response head over maxHeaderSize as undici does', async () => {
      const dispatcher = make({ maxHeaderSize: 1024 });
      await assert.rejects(
        dispatcher.request({ origin: plain(), path: '/big-head', method: 'GET' }),
        { code: 'UND_ERR_HEADERS_OVERFLOW' },
      );
      await dispatcher.close();
    });

    for (const [protocol, origin, options] of [
      ['HTTP/1.1', () => plain(), {}],
      ['HTTP/2', () => h2c(), { h2Options: { useH2c: true } }],
    ] as const) {
      it(`refuses a body whose length differs from content-length over ${protocol}`, async () => {
        const dispatcher = make(options);
        await assert.rejects(
          dispatcher.request({
            origin: origin(),
            path: '/echo',
            method: 'POST',
            headers: { 'content-length': '4' },
            body: 'abc',
          }),
          { code: 'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH' },
        );
        await assert.rejects(
          dispatcher.request({
            origin: origin(),
            path: '/echo',
            method: 'POST',
            headers: { 'content-length': '4' },
            body: PassThrough.from(['ab', 'c']),
          }),
          { code: 'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH' },
        );
        await dispatcher.close();
      });
    }

    it('sends such a body as it is with strictContentLength false', async () => {
      const dispatcher = make({ strictContentLength: false, headersTimeout: 200 });
      await assert.rejects(
        dispatcher.request({
          origin: plain(),
          path: '/echo',
          method: 'POST',
          headers: { 'content-length': '4' },
          body: 'abc',
        }),
        { code: 'UND_ERR_HEADERS_TIMEOUT' },
      );
      await dispatcher.destroy();
    });
  });

  describe('expectContinue', () => {
    it('bounds the wait for 100 Continue by headersTimeout', { timeout: 20_000 }, async () => {
      const dispatcher = make({ headersTimeout: 100 });
      await assert.rejects(
        dispatcher.request({
          origin: plain(),
          path: '/wait',
          method: 'POST',
          body: 'abc',
          expectContinue: true,
        }),
        { code: 'UND_ERR_HEADERS_TIMEOUT' },
      );
      await dispatcher.destroy();
    });

    it('takes a final answer that comes instead of 100 Continue', async () => {
      const dispatcher = make();
      const { statusCode, body } = await dispatcher.request({
        origin: plain(),
        path: '/refuse',
        method: 'POST',
        body: 'abc',
        expectContinue: true,
      });
      assert.equal(statusCode, 417);
      await body.text();
      await dispatcher.destroy();
    });

    it('sends Expect over HTTP/2 and waits for the server', { timeout: 20_000 }, async () => {
      const dispatcher = make({ h2Options: { useH2c: true } });
      const { body } = await dispatcher.request({
        origin: h2c(),
        path: '/echo',
        method: 'POST',
        body: 'abc',
        expectContinue: true,
      });
      const echo = (await body.json()) as Echo;
      assert.equal(echo.headers['expect'], '100-continue');
      assert.equal(echo.body, 'abc');
      await dispatcher.close();
    });
  });

  describe('the pool', () => {
    it('keeps HTTP/2 within connections', { timeout: 20_000 }, async () => {
      const dispatcher = make({
        connections: 1,
        h2Options: { useH2c: true, maxConcurrentStreams: 1 },
      });
      const before = h2cSessions;
      const answers = await Promise.all(
        [1, 2, 3].map(async () => {
          const { body } = await dispatcher.request({
            origin: h2c(),
            path: '/slow',
            method: 'GET',
          });
          return body.text();
        }),
      );
      assert.deepEqual(answers, ['slow', 'slow', 'slow']);
      assert.equal(h2cSessions - before, 1);
      await dispatcher.close();
    });

    for (const [name, options, request] of [
      ['maxRequestsPerClient', { maxRequestsPerClient: 1 }, {}],
      ['pipelining 0', { pipelining: 0 }, {}],
      ['reset', {}, { reset: true }],
    ] as const) {
      it(`retires an HTTP/2 connection by ${name}`, { timeout: 20_000 }, async () => {
        const dispatcher = make({ ...options, h2Options: { useH2c: true } });
        const before = h2cSessions;
        for (let i = 0; i < 2; i += 1) {
          const { body } = await dispatcher.request({
            origin: h2c(),
            path: '/',
            method: 'GET',
            ...request,
          });
          await body.text();
        }
        assert.equal(h2cSessions - before, 2);
        await dispatcher.close();
      });
    }

    it('lets an origin go once it has nothing open', { timeout: 20_000 }, async () => {
      const dispatcher = make({ maxOrigins: 1, pipelining: 0 });
      const gone = once(dispatcher, 'disconnect');
      const first = await dispatcher.request({ origin: plain(), path: '/', method: 'GET' });
      await first.body.text();
      await gone;
      const second = await dispatcher.request({
        origin: `http://[::1]:${String(sixPort)}`,
        path: '/',
        method: 'GET',
      });
      assert.equal(await second.body.text(), 'ok');
      await dispatcher.close();
    });

    it(
      'counts a request waiting for a connection as pending, and says when it drains',
      { timeout: 20_000 },
      async () => {
        const dispatcher = make({ connections: 1 });
        const drained: string[] = [];
        dispatcher.on('drain', (origin: URL) => drained.push(origin.origin));
        const handler = (): DispatchHandler => ({
          onResponseData: () => undefined,
          onResponseEnd: () => undefined,
          onResponseError: () => undefined,
        });
        const options = { origin: plain(), path: '/hold', method: 'GET' };
        const first = dispatcher.dispatch(options, handler());
        while (held.length === 0) {
          await sleep(5);
        }
        const second = dispatcher.dispatch(options, handler());
        assert.equal(first, true);
        assert.equal(second, false);
        const stats = dispatcher.stats[plain()];
        assert.ok(stats !== undefined);
        assert.equal(stats.running, 1);
        assert.equal(stats.pending, 1);
        assert.equal(stats.size, 2);
        release();
        while (held.length === 0) {
          await sleep(5);
        }
        assert.deepEqual(drained, [plain()]);
        release();
        await dispatcher.close();
      },
    );

    it(
      'lets a connection waiting for the session to join be collected once closed',
      { timeout: 20_000 },
      async () => {
        setFlagsFromString('--expose-gc');
        const gc = runInNewContext('gc') as () => void;
        const dispatcher = make();
        // Each in a function of its own, so that no frame of the test
        // holds the socket.
        const upgraded = async (): Promise<WeakRef<object>> => {
          const { socket } = await dispatcher.upgrade({
            origin: plain(),
            path: '/upgrade',
            protocol: 'echo',
          });
          socket.destroy();
          await once(socket, 'close');
          return new WeakRef(socket);
        };
        const refs: WeakRef<object>[] = [];
        for (let i = 0; i < 3; i += 1) {
          refs.push(await upgraded());
        }
        await dispatcher.close();
        // A closed socket is released once its handle's last callbacks have
        // run, which a slow machine, or one under QEMU, takes a while to do.
        for (let i = 0; i < 150 && refs.some((ref) => ref.deref() !== undefined); i += 1) {
          await sleep(20);
          gc();
        }
        assert.equal(refs.filter((ref) => ref.deref() !== undefined).length, 0);
      },
    );
  });
});
