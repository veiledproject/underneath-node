import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { ClientHttp2Session } from 'node:http2';
import nodeHttp from 'node:http';
import nodeHttps from 'node:https';
import { type AddressInfo, BlockList } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

import http, { Agent, createServer, get, request } from '../src/http.ts';
import http2 from '../src/http2.ts';
import https from '../src/https.ts';
import tls from '../src/tls.ts';
import { defaultSession, Dispatcher, type Session } from '../src/index.ts';
import { connect as connectSocket, createServer as createNetServer, Socket } from '../src/net.ts';
import { TestSession } from '../src/testing.ts';
import { selfSigned } from './certificate.ts';
import { resetsAllowed, testSession, until } from './support.ts';

async function body(response: nodeHttp.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString();
}

async function listening(server: nodeHttp.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function closed(server: { close: (callback: () => void) => unknown }): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

describe('underneath/http', () => {
  let session: Session;
  let server: nodeHttp.Server;
  let port: number;

  before(async () => {
    session = testSession();
    server = createServer({ session }, (req, res) => {
      res.setHeader('x-socket', req.socket.constructor.name);
      res.end(`${req.method ?? ''} ${req.url ?? ''}`);
    });
    port = await listening(server);
  });

  after(async () => {
    server.closeAllConnections();
    await closed(server);
    await session.close();
  });

  it('serves Node’s own http.Server from a listener of the session', () => {
    assert.ok(server instanceof nodeHttp.Server);
    assert.equal(server.listening, true);
    assert.equal((server.address() as AddressInfo).address, '127.0.0.1');
  });

  it('requests through the session’s agent by default', async () => {
    const req = get(`http://127.0.0.1:${String(port)}/hello`, { session });
    const [response] = (await once(req, 'response')) as [nodeHttp.IncomingMessage];
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['x-socket'], 'Socket');
    assert.equal(await body(response), 'GET /hello');
    assert.ok(req.socket === null || req.socket.constructor.name === 'Socket');
  });

  it('keeps a connection alive in the agent’s pool, as http.Agent does', async () => {
    const agent = new Agent({ session, keepAlive: true, maxSockets: 1 });
    const sockets = new Set<unknown>();
    for (const path of ['/one', '/two']) {
      const req = request({ host: '127.0.0.1', port, path, agent });
      req.end();
      const [response] = (await once(req, 'response')) as [nodeHttp.IncomingMessage];
      sockets.add(req.socket);
      assert.equal(await body(response), `GET ${path}`);
    }
    assert.equal(sockets.size, 1, 'the second request opened a new connection');
    agent.destroy();
  });

  it('works as the agent of Node’s own http.request', async () => {
    const agent = new Agent({ session });
    const req = nodeHttp.request({ host: '127.0.0.1', port, path: '/node', agent });
    req.end();
    const [response] = (await once(req, 'response')) as [nodeHttp.IncomingMessage];
    assert.equal(await body(response), 'GET /node');
    agent.destroy();
  });

  it('gives agent: false an agent of the session that keeps no connection', async () => {
    const req = get({ host: '127.0.0.1', port, path: '/once', agent: false, session });
    const [response] = (await once(req, 'response')) as [nodeHttp.IncomingMessage];
    assert.equal(await body(response), 'GET /once');
  });

  it('takes agent: null as no agent, as Node.js does, and uses the session’s', async () => {
    for (const form of [
      () => get({ host: '127.0.0.1', port, path: '/null', agent: null as never, session }),
      () => get(`http://127.0.0.1:${String(port)}/null`, { agent: null as never, session }),
    ]) {
      const req = form();
      const [response] = (await once(req, 'response')) as [nodeHttp.IncomingMessage];
      assert.equal(await body(response), 'GET /null');
      const { agent } = req as unknown as { agent: unknown };
      assert.ok(agent instanceof Agent);
      assert.equal(agent.session, session);
    }
  });

  it('refuses a session it cannot use, rather than go through the default one', () => {
    const foreign = { session: { name: 'another copy' } as never };
    assert.throws(() => get({ host: '127.0.0.1', port, ...foreign }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
    assert.throws(() => new Agent(foreign), { code: 'ERR_INVALID_ARG_TYPE' });
    assert.throws(() => createServer(foreign), { code: 'ERR_INVALID_ARG_TYPE' });
    assert.throws(() => https.get({ host: 'localhost', port, ...foreign }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
  });

  it('refuses a proxy, whose credentials would reach the server', () => {
    const proxyEnv = { HTTP_PROXY: 'http://user:secret@proxy.invalid:3128' };
    for (const AgentClass of [Agent, https.Agent]) {
      assert.throws(() => new AgentClass({ session, proxyEnv } as never), {
        code: 'ERR_INVALID_ARG_VALUE',
      });
    }
  });

  it('reports a refused connection as the request’s error', async () => {
    const refusing = testSession({ refuse: ['loopback'] });
    const req = get(`http://127.0.0.1:${String(port)}/`, { session: refusing });
    const [error] = (await once(req, 'error')) as [NodeJS.ErrnoException & { exposure: string }];
    assert.equal(error.code, 'ERR_UNDERNEATH_REFUSED');
    assert.equal(error.exposure, 'loopback');
    await refusing.close();
  });

  it('has the default export node:http has', () => {
    assert.equal(http.Agent, Agent);
    assert.equal(http.get, get);
    assert.equal(http.STATUS_CODES[404], 'Not Found');
    assert.ok(http.globalAgent instanceof nodeHttp.Agent);
    assert.equal(http.maxHeaderSize, nodeHttp.maxHeaderSize);
    assert.equal(http.setMaxIdleHTTPParsers, nodeHttp.setMaxIdleHTTPParsers);
  });

  it('gives a new socket the agent’s timeout, as Node’s agent expects', async () => {
    const stalled = createServer({ session }, () => undefined);
    const stalledPort = await listening(stalled);
    const agent = new Agent({ session, timeout: 30 });
    const req = get({ host: '127.0.0.1', port: stalledPort, agent });
    req.on('error', () => undefined);
    await once(req, 'timeout');
    assert.equal(req.socket?.timeout, 30);
    req.destroy();
    agent.destroy();
    stalled.closeAllConnections();
    await closed(stalled);
  });

  it('takes a request’s own timeout over the agent’s, on a new and a reused socket', async () => {
    const agent = new Agent({ session, keepAlive: true, maxSockets: 1, timeout: 10_000 });
    const sockets: unknown[] = [];
    for (const path of ['/one', '/two']) {
      const req = get({ host: '127.0.0.1', port, path, agent, timeout: 5000 });
      const [response] = (await once(req, 'response')) as [nodeHttp.IncomingMessage];
      assert.equal(req.socket?.timeout, 5000);
      sockets.push(req.socket);
      await body(response);
    }
    assert.equal(sockets[0], sockets[1]);
    agent.destroy();
  });

  it('gives the session’s pooled agents the timeout of Node’s global agent', () => {
    for (const agent of [http.agentFor(session), https.agentFor(session)]) {
      assert.equal((agent as unknown as { options: { timeout?: number } }).options.timeout, 5000);
    }
  });

  it('calls back from createConnection once, even if the socket fails later', async () => {
    const agent = new Agent({ session });
    const calls: unknown[] = [];
    const socket = agent.createConnection({ host: '127.0.0.1', port }, (error) => {
      calls.push(error);
    });
    await once(socket, 'connect');
    socket.on('error', () => undefined);
    const closing = new Promise((resolve) => socket.once('close', resolve));
    socket.destroy(new Error('later'));
    await closing;
    assert.deepEqual(calls, [null]);
  });

  it('refuses a createConnection of the caller’s, which would go around the session', () => {
    const createConnection = (): never => {
      throw new Error('not called');
    };
    const makes = [http.request, http.get, https.request, https.get] as ((
      options: object,
    ) => unknown)[];
    for (const make of makes) {
      assert.throws(() => make({ host: '127.0.0.1', port, session, createConnection }), {
        code: 'ERR_INVALID_ARG_VALUE',
      });
    }
  });
});

describe('underneath/https', () => {
  const credentials = selfSigned();
  let session: Session;
  let server: ReturnType<typeof https.createServer>;
  let port: number;

  before(async () => {
    session = testSession();
    server = https.createServer({ ...credentials, session }, (req, res) => {
      res.end(`secure ${req.url ?? ''}`);
    });
    port = await listening(server);
  });

  after(async () => {
    server.closeAllConnections();
    await closed(server);
    await session.close();
  });

  it('gives a new TLS socket the agent’s timeout', async () => {
    const stalled = https.createServer({ ...credentials, session }, () => undefined);
    const stalledPort = await listening(stalled);
    const agent = new https.Agent({ session, timeout: 30, ca: credentials.cert });
    const req = https.get({ host: 'localhost', port: stalledPort, agent });
    req.on('error', () => undefined);
    await once(req, 'timeout');
    assert.equal(req.socket?.timeout, 30);
    req.destroy();
    agent.destroy();
    stalled.closeAllConnections();
    await closed(stalled);
  });

  it('requests over TLS through the session, checking the certificate', async () => {
    const req = https.get(`https://localhost:${String(port)}/page`, {
      session,
      ca: credentials.cert,
    });
    const [response] = (await once(req, 'response')) as [nodeHttp.IncomingMessage];
    assert.equal(await body(response), 'secure /page');
  });

  it('refuses a certificate it cannot verify', async () => {
    const req = https.get(`https://localhost:${String(port)}/`, { session });
    const [error] = (await once(req, 'error')) as [NodeJS.ErrnoException];
    assert.match(error.code ?? '', /SELF_SIGNED|UNABLE_TO_VERIFY/);
  });

  it('resumes the TLS session on a second connection, as https.Agent does', async () => {
    const agent = new https.Agent({
      session,
      ca: credentials.cert,
      keepAlive: false,
      maxCachedSessions: 10,
    });
    const reused: boolean[] = [];
    for (const path of ['/a', '/b']) {
      const req = https.get({ host: 'localhost', port, path, agent });
      const [response] = (await once(req, 'response')) as [nodeHttp.IncomingMessage];
      reused.push((req.socket as import('node:tls').TLSSocket).isSessionReused());
      await body(response);
    }
    assert.deepEqual(reused, [false, true]);
    agent.destroy();
  });

  it('takes a TLS session to resume as the agent’s session, as https.Agent does', () => {
    const tlsSession = Buffer.alloc(16);
    const agent = new https.Agent({ session: tlsSession });
    assert.equal(agent.session, defaultSession);
    assert.equal((agent.options as { session?: unknown }).session, tlsSession);
    agent.destroy();
    assert.throws(() => new https.Agent({ session: 'app' as never }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
  });
});

describe('connections to a Unix socket', { skip: process.platform === 'win32' }, () => {
  const credentials = selfSigned();
  let session: Session;

  before(() => {
    session = testSession();
  });

  after(async () => {
    await session.close();
  });

  it('sends a request with socketPath to the socket, through the session', async () => {
    const path = join(tmpdir(), `underneath-node-test-http-${String(process.pid)}.sock`);
    const local = createServer({ session }, (req, res) => {
      res.end(`unix ${req.url ?? ''}`);
    });
    local.listen(path);
    await once(local, 'listening');
    for (const agent of [undefined, false as const]) {
      const req = get({ socketPath: path, path: '/socket', session, agent });
      const [response] = (await once(req, 'response')) as [nodeHttp.IncomingMessage];
      assert.equal(await body(response), 'unix /socket');
    }
    local.closeAllConnections();
    await closed(local);
  });

  it('sends an HTTPS request with socketPath to the socket', async () => {
    const path = join(tmpdir(), `underneath-node-test-https-${String(process.pid)}.sock`);
    const local = https.createServer({ ...credentials, session }, (req, res) => {
      res.end(`secure unix ${req.url ?? ''}`);
    });
    local.listen(path);
    await once(local, 'listening');
    const req = https.get({
      socketPath: path,
      host: 'localhost',
      path: '/socket',
      session,
      ca: credentials.cert,
    });
    const [response] = (await once(req, 'response')) as [nodeHttp.IncomingMessage];
    assert.equal(await body(response), 'secure unix /socket');
    local.closeAllConnections();
    await closed(local);
  });
});

// HTTP/2 frames, for peers that send a few and end their side at once.
const H2_PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');
const H2_SETTINGS = Buffer.from([0, 0, 0, 4, 0, 0, 0, 0, 0]);
const H2_PING = Buffer.from([0, 0, 8, 6, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]);

describe('underneath/http2', () => {
  const credentials = selfSigned();
  let session: Session;

  before(() => {
    session = testSession();
  });

  after(async () => {
    await session.close();
  });

  it('speaks HTTP/2 over TLS with ALPN, both ends over the session', async () => {
    const server = http2.createSecureServer({ ...credentials, session }, (req, res) => {
      res.end(`h2 ${req.url}`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const client = http2.connect(`https://localhost:${String(port)}`, {
      session,
      ca: credentials.cert,
    });
    const stream = client.request({ ':path': '/stream' });
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(chunk as Buffer);
    }
    assert.equal(Buffer.concat(chunks).toString(), 'h2 /stream');
    assert.equal(client.alpnProtocol, 'h2');
    client.close();
    await closed(server);
  });

  it('resolves util.promisify(connect) with the connected session', async () => {
    const server = http2.createServer({ session }, (_req, res) => res.end('connected'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const connect = promisify(http2.connect) as unknown as (
      authority: string,
      options: { session: Session },
    ) => Promise<ClientHttp2Session>;
    const client = await connect(`http://127.0.0.1:${String(port)}`, { session });
    assert.equal(client.connecting, false);
    assert.equal(client.listenerCount('error'), 0);
    const stream = client.request({ ':path': '/' });
    stream.resume();
    await once(stream, 'end');
    client.close();
    await closed(server);
    await assert.rejects(connect(`http://127.0.0.1:${String(port)}`, { session }), {
      code: 'ECONNREFUSED',
    });
  });

  it('refuses a createConnection of the caller’s', () => {
    assert.throws(
      () =>
        http2.connect('http://127.0.0.1:1', {
          session,
          createConnection: () => {
            throw new Error('not called');
          },
        } as unknown as Parameters<typeof http2.connect>[1]),
      { code: 'ERR_INVALID_ARG_VALUE' },
    );
  });

  it('refuses an authority that is neither http nor https, before it connects', () => {
    assert.throws(() => http2.connect('ftp://localhost:21', { session }), {
      code: 'ERR_HTTP2_UNSUPPORTED_PROTOCOL',
    });
  });

  it('takes a request listener alone, as node:http2 does', () => {
    const listener = (): void => undefined;
    for (const server of [http2.createServer(listener), http2.createSecureServer(listener)]) {
      assert.deepEqual(server.listeners('request'), [listener]);
    }
  });

  it('speaks HTTP/2 in the clear', async () => {
    const server = http2.createServer({ session }, (req, res) => {
      res.end(`h2c ${req.url}`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const client = http2.connect(`http://127.0.0.1:${String(port)}`, { session });
    const stream = client.request({ ':path': '/clear' });
    stream.setEncoding('utf8');
    let text = '';
    for await (const chunk of stream) {
      text += chunk as string;
    }
    assert.equal(text, 'h2c /clear');
    client.close();
    await closed(server);
  });

  // Node's HTTP/2 runs in the clear over a wrapper of the package's
  // connection; were the wrapper to end its own side when the peer ends,
  // the answer to the peer's PING would fail an assertion inside Node.js
  // and end the process.
  it('lives through clients that send a PING and end at once, in the clear', async () => {
    const server = http2.createServer({ session }, (_req, res) => res.end());
    const sessions = new Set<unknown>();
    server.on('session', (opened) => {
      sessions.add(opened);
      opened.on('error', () => undefined);
      opened.once('close', () => sessions.delete(opened));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    for (let i = 0; i < 20; i += 1) {
      const socket = connectSocket({ port, host: '127.0.0.1', session });
      socket.on('error', () => undefined);
      socket.resume();
      socket.end(Buffer.concat([H2_PREFACE, H2_SETTINGS, H2_PING]));
      await once(socket, 'close');
    }
    // Each session closes with its connection.
    await until(() => sessions.size === 0);
    assert.equal(sessions.size, 0);
    await closed(server);
  });

  it('lives through servers that send a PING and end at once, in the clear', async () => {
    const server = createNetServer({ session }, (socket) => {
      socket.on('error', () => undefined);
      socket.resume();
      socket.end(Buffer.concat([H2_SETTINGS, H2_PING]));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${String(port)}`;
    for (let i = 0; i < 10; i += 1) {
      const client = http2.connect(origin, { session });
      client.on('error', () => undefined);
      await once(client, 'close');
    }
    const dispatcher = new Dispatcher({ session, h2Options: { useH2c: true } });
    for (let i = 0; i < 10; i += 1) {
      await assert.rejects(dispatcher.request({ origin, path: '/', method: 'GET' }));
    }
    await dispatcher.close();
    await closed(server);
  });
});

describe('options that only a socket of Node’s own can honour', () => {
  it('are refused by every module, rather than dropped without a word', () => {
    const session = new TestSession();
    const where = { host: 'example.com', port: 443, session };
    for (const option of [
      { blockList: new BlockList() },
      { onread: { buffer: new Uint8Array(8), callback: () => true } },
    ]) {
      const calls: (() => unknown)[] = [
        () => new Socket(option as never),
        () => connectSocket({ ...where, ...option }),
        () => createNetServer({ session, ...option } as never),
        () => tls.connect({ ...where, ...option } as never),
        () => tls.createServer({ session, ...option } as never),
        () => new Agent({ session, ...option }),
        () => new https.Agent({ session, ...option }),
        () => request({ ...where, ...option } as never),
        () => https.request({ ...where, ...option } as never),
        () => createServer({ session, ...option } as never),
        () => https.createServer({ session, ...option } as never),
        () => http2.connect('https://example.com', { session, ...option } as never),
        () => http2.createServer({ session, ...option } as never),
      ];
      for (const call of calls) {
        assert.throws(call, { code: 'ERR_INVALID_ARG_VALUE' }, String(call));
      }
    }
  });

  it('fail a request of Node’s own client that goes through the package’s agent', async () => {
    const session = new TestSession();
    for (const option of [{ blockList: new BlockList() }, { onread: {} }]) {
      for (const [client, agent] of [
        [nodeHttp, new Agent({ session })],
        [nodeHttps, new https.Agent({ session })],
      ] as const) {
        const made = client.get({ host: 'example.com', agent, ...option } as never);
        const closed = new Promise<void>((resolve) => made.on('close', resolve));
        const [error] = (await once(made, 'error')) as [NodeJS.ErrnoException];
        assert.equal(error.code, 'ERR_INVALID_ARG_VALUE');
        await closed;
        assert.equal(made.destroyed, true);
      }
    }
  });

  it('fail such a request once while others wait for its connection', async () => {
    const session = new TestSession();
    for (const [client, agent] of [
      [nodeHttp, new Agent({ session, maxSockets: 1 })],
      [nodeHttps, new https.Agent({ session, maxSockets: 1 })],
    ] as const) {
      let opened = 0;
      const open = agent.createConnection.bind(agent);
      agent.createConnection = (...args: Parameters<typeof open>) => {
        opened += 1;
        // Ends the test where the agent would go on without end.
        assert.ok(opened < 10, 'the agent opens one connection after another');
        return open(...(args as [never, never]));
      };
      const ended = [{ blockList: new BlockList() }, {}, {}].map((option) => {
        const made = client.get({ host: 'example.com', agent, ...option } as never);
        return new Promise<void>((resolve) => {
          made.on('error', () => undefined);
          made.on('close', resolve);
        });
      });
      await Promise.all(ended);
      assert.ok(opened <= 3, String(opened));
    }
  });
});

describe('Node’s own servers behind a listener of the session', () => {
  const credentials = selfSigned();
  let session: Session;

  before(() => {
    session = testSession();
  });

  after(async () => {
    await session.close();
  });

  it('give each connection the server’s highWaterMark, as Node’s own do', async () => {
    let seen = 0;
    const server = createServer({ session, highWaterMark: 1234 }, (req, res) => {
      seen = req.readableHighWaterMark;
      res.end();
    });
    const port = await listening(server);
    const agent = new Agent({ session });
    const req = get(`http://127.0.0.1:${String(port)}/`, { agent });
    const [response] = (await once(req, 'response')) as [nodeHttp.IncomingMessage];
    await body(response);
    assert.equal(seen, 1234);
    agent.destroy();
    await closed(server);
  });

  it('send the answer to a client error before they close the connection', async () => {
    const server = createServer({ session }, (_req, res) => res.end());
    const port = await listening(server);
    // Either end may see the other's close as a reset, as with Node's own
    // sockets.
    const socket = resetsAllowed(connectSocket({ port, host: '127.0.0.1', session }));
    socket.end('not HTTP\r\n\r\n');
    let text = '';
    socket.setEncoding('utf8');
    for await (const chunk of socket) {
      text += chunk as string;
    }
    assert.equal(text, 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    // A listener of the application's answers instead, as in Node.js.
    server.on('clientError', (_error, raw) => {
      resetsAllowed(raw).end('HTTP/1.1 418 I’m a Teapot\r\n\r\n');
    });
    const again = resetsAllowed(connectSocket({ port, host: '127.0.0.1', session }));
    again.end('not HTTP\r\n\r\n');
    let other = '';
    again.setEncoding('utf8');
    for await (const chunk of again) {
      other += chunk as string;
    }
    assert.match(other, /^HTTP\/1\.1 418 /);
    await closed(server);
  });

  it('have the onion controls of the package’s server', () => {
    const server = createServer({ session });
    assert.throws(
      () => {
        server.setPublished(true);
      },
      { code: 'ERR_SERVER_NOT_RUNNING' },
    );
    assert.throws(
      () => {
        server.setClientAuth([]);
      },
      { code: 'ERR_SERVER_NOT_RUNNING' },
    );
  });

  it('call the listening listener on the server, as Node’s do', async () => {
    const server = createServer({ session });
    const self = await new Promise<unknown>((resolve) => {
      server.listen(0, '127.0.0.1', function (this: unknown) {
        resolve(this);
      });
    });
    assert.equal(self, server);
    await closed(server);
  });

  it('stop listening with await using, every kind of them', async () => {
    const servers = [
      createServer({ session }),
      https.createServer({ ...credentials, session }),
      tls.createServer({ ...credentials, session }),
      http2.createServer({ session }),
      http2.createSecureServer({ ...credentials, session }),
    ];
    for (const server of servers) {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      await (server as unknown as AsyncDisposable)[Symbol.asyncDispose]();
      assert.equal(server.listening, false);
    }
  });

  it('stop listening when disposed while they still bind, every kind of them', async () => {
    const servers = [
      createServer({ session }),
      https.createServer({ ...credentials, session }),
      tls.createServer({ ...credentials, session }),
      http2.createServer({ session }),
      http2.createSecureServer({ ...credentials, session }),
    ];
    for (const server of servers) {
      server.listen(0, '127.0.0.1');
      await (server as unknown as AsyncDisposable)[Symbol.asyncDispose]();
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(server.listening, false);
      assert.equal(server.address(), null);
    }
  });

  it('are disposed of when they never listened', async () => {
    for (const server of [createServer({ session }), tls.createServer({ session })]) {
      await (server as unknown as AsyncDisposable)[Symbol.asyncDispose]();
      assert.equal(server.listening, false);
    }
  });

  it('call the close callback on the server, as Node’s do', async () => {
    const server = createServer({ session });
    await listening(server);
    const self = await new Promise<unknown>((resolve) => {
      server.close(function (this: unknown) {
        resolve(this);
      });
    });
    assert.equal(self, server);
  });

  it('refuse listen options they do not know, such as a misspelt onion', () => {
    const server = createServer({ session });
    assert.throws(
      () => server.listen({ port: 0, host: '127.0.0.1', onoin: {} } as { port: number }),
      { code: 'ERR_INVALID_ARG_VALUE' },
    );
    assert.equal(server.listening, false);
  });

  it('close an idle HTTP/2 session as Node’s close does, so close comes', async () => {
    const server = http2.createServer({ session }, (_req, res) => res.end('idle'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const client = http2.connect(`http://127.0.0.1:${String(port)}`, { session });
    const stream = client.request({ ':path': '/' });
    stream.resume();
    await once(stream, 'end');
    await closed(server);
    client.close();
  });
});

it('drops a second hand-back of a kept connection, which Node’s client can make', async () => {
  // Node's HTTP client hands a kept connection back when its response ends
  // and again when its request emits 'finish', if the one comes just before
  // the other. The second would destroy a connection already free, or take
  // one a new request uses; both agents drop it.
  const session = testSession();
  for (const agent of [
    new Agent({ session, keepAlive: true }),
    new https.Agent({ session, keepAlive: true }),
  ]) {
    let destroyed = false;
    const free = {
      _httpMessage: null,
      destroy: () => {
        destroyed = true;
      },
    };
    const options = { host: 'example.com', port: 443 };
    (agent.freeSockets as Record<string, unknown[]>)[agent.getName(options)] = [free];
    assert.equal(agent.emit('free', free, options), false);
    assert.equal(destroyed, false);
    // A connection whose request is still under way.
    assert.equal(agent.emit('free', { _httpMessage: { destroyed: false } }, options), false);
    // A connection handed back for a request, which the agent gives to a
    // request that waits, and then handed back again for the same request.
    const taken: unknown[] = [];
    const waiting = (): object => ({
      onSocket: (socket: unknown) => {
        taken.push(socket);
      },
    });
    (agent.requests as Record<string, unknown[]>)[agent.getName(options)] = [waiting(), waiting()];
    const handed = { _httpMessage: { destroyed: true }, writable: true, destroy: () => undefined };
    assert.equal(agent.emit('free', handed, options), true);
    assert.equal(agent.emit('free', handed, options), false);
    assert.deepEqual(taken, [handed]);
    Reflect.deleteProperty(agent.requests, agent.getName(options));
    (agent.freeSockets as Record<string, unknown[]>)[agent.getName(options)] = [];
    agent.destroy();
  }
  await session.close();
});
