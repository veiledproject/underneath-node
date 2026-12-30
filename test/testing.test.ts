import assert from 'node:assert/strict';
import { once } from 'node:events';
import nodeHttp from 'node:http';
import nodeHttp2 from 'node:http2';
import nodeHttps from 'node:https';
import type { AddressInfo } from 'node:net';
import nodeTls from 'node:tls';
import { describe, it } from 'node:test';

import { promises as dns } from '../src/dns.ts';
import { get } from '../src/http.ts';
import http2 from '../src/http2.ts';
import {
  type ExposureEvent,
  fetch,
  onion,
  restoreDefaults,
  Session,
  type SessionEventMap,
  type SessionInterface,
  useForDefaults,
} from '../src/index.ts';
import { connect, createServer, type Server, type Socket } from '../src/net.ts';
import { MemorySession } from '../src/memory.ts';
import { nativeSession, openWith } from '../src/session.ts';
import testing, { TestSession } from '../src/testing.ts';
import type { NativeEvent, NativeSession, NativeStream } from '../src/binding.ts';
import { selfSigned } from './certificate.ts';
import { readAll } from './support.ts';

/** Whether a path names a named pipe here, as it does on Windows. */
const windows = process.platform === 'win32';

// Both classes implement the one interface, and the test session has every
// member of the session: a member missing on either, or of another type,
// fails to compile here.
type Implemented = [Session, TestSession] extends [SessionInterface, SessionInterface]
  ? true
  : false;
type Missing = Exclude<keyof Session, keyof TestSession>;
const implemented: Implemented = true;
const nothingMissing: [Missing] extends [never] ? true : false = true;

/** Every event of a session, with arguments of the kind the core sends. */
const EVENTS: { [K in keyof SessionEventMap]: SessionEventMap[K] } = {
  starting: [],
  trying: [{ way: 'relays' }],
  notReached: [{ way: 'relays', reason: 'filtered' }],
  ready: [{ way: 'bridges', fromKeptState: true, took: 1200 }],
  stateDiscarded: [],
  stateNotKept: [],
  exposure: [{ exposure: 'loopback', to: '127.0.0.1:80' }],
  outdated: [{ lacking: 'Link=6' }],
  obsolete: [{ lacking: 'Link=6' }],
  reachable: [{ address: 'example.onion' }],
  unreachable: [{ address: 'example.onion' }],
  offline: [{ reason: 'noNetwork' }],
  online: [],
  connectFailed: [{ to: '127.0.0.1:9', from: '127.0.0.1:50000' }],
  dropped: [{ from: '192.0.2.1:443' }],
};

/** Returns the names of an object's members, up to `EventEmitter`'s. */
function members(object: object): Map<string, string> {
  const found = new Map<string, string>();
  for (
    let prototype = Object.getPrototypeOf(object) as object | null;
    prototype !== null &&
    prototype !== Object.prototype &&
    prototype.constructor.name !== 'EventEmitter';
    prototype = Object.getPrototypeOf(prototype) as object | null
  ) {
    for (const key of Reflect.ownKeys(prototype)) {
      const name = String(key);
      if (name === 'constructor' || found.has(name)) {
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
      found.set(name, descriptor?.get === undefined ? typeof descriptor?.value : 'getter');
    }
  }
  for (const key of Object.keys(object)) {
    found.set(key, typeof (object as Record<string, unknown>)[key]);
  }
  return found;
}

/** Records every event `session` emits, in order. */
function recorder(session: Session): [string, unknown[]][] {
  const seen: [string, unknown[]][] = [];
  for (const name of Object.keys(EVENTS)) {
    session.on(name as 'ready', (...args: unknown[]) => seen.push([name, args]));
  }
  return seen;
}

function turn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('a test session, against a real one', () => {
  it('has every public member of Session, of the same kind, and only the testing ones besides', async () => {
    assert.ok(implemented);
    assert.ok(nothingMissing);
    const session = new Session({ name: 'underneath-node-test-members' });
    const test = new TestSession();
    const ours = members(session);
    const theirs = members(test);
    for (const [name, kind] of ours) {
      assert.equal(theirs.get(name), kind, `${name} differs`);
    }
    const extra = [...theirs.keys()].filter((name) => !ours.has(name)).sort();
    assert.deepEqual(extra, ['failNext', 'failRoute', 'route', 'setMetrics', 'trigger']);
    assert.ok(test instanceof Session);
    assert.equal(testing.TestSession, TestSession);
    await test.close();
    await session.close();
  });

  it('emits every event of a session with the arguments a real session gives them', async () => {
    // A real session, given the events as the addon would send them.
    const session = new Session({ name: 'underneath-node-test-events' });
    const sinks: ((event: NativeEvent) => void)[] = [];
    const native: Partial<NativeSession> = {
      subscribe: (sink) => {
        sinks.push(sink);
      },
      start: () => Promise.resolve(),
      metrics: () => new MemorySession().metrics(),
      close: () => Promise.resolve(),
      closeSync: () => undefined,
    };
    openWith(session, () => native as NativeSession);
    const fromReal = recorder(session);
    // Opening the session subscribes it.
    await session.ready();
    const test = new TestSession();
    const fromTest = recorder(test);
    for (const [name, args] of Object.entries(EVENTS)) {
      const fields = (args as object[])[0] ?? {};
      for (const sink of sinks) {
        sink({ kind: name, ...fields });
      }
      (test.trigger as (event: string, ...given: unknown[]) => void)(name, ...args);
    }
    await turn();
    await turn();
    assert.deepEqual(fromTest, fromReal);
    assert.deepEqual(
      fromTest.map(([name]) => name),
      Object.keys(EVENTS),
    );
    await test.close();
    await session.close();
  });
});

describe('a test session', () => {
  it('starts nothing until used, then emits starting and ready when Tor is first needed', async () => {
    await using session = new TestSession({
      routes: { 'example.com:80': (socket) => socket.end() },
    });
    const seen = recorder(session);
    assert.equal(session.started, false);
    const socket = connect({ host: 'example.com', port: 80, session });
    await once(socket, 'connect');
    socket.resume();
    await once(socket, 'close');
    assert.equal(session.started, true);
    assert.deepEqual(
      seen.map(([name]) => name),
      ['starting', 'trying', 'ready'],
    );
    const [ready] = seen[2]?.[1] as [{ fromKeptState: boolean; took: number }];
    assert.equal(ready.fromKeptState, false);
    assert.ok(ready.took >= 0);
    // Through Tor, the far end is the host as given, and this end has none.
    assert.equal(socket.remoteAddress, 'example.com');
    assert.equal(socket.remoteFamily, undefined);
    assert.equal(socket.localAddress, undefined);
  });

  it('sends a route to a function given the server’s socket, both ways, with backpressure', async () => {
    const big = Buffer.alloc(1024 * 1024 + 7, 'u');
    await using session = new TestSession({
      routes: {
        'bulk.example.com:9': (socket: Socket) => {
          socket.end(big);
        },
      },
    });
    const socket = connect({ host: 'bulk.example.com', port: 9, session });
    const chunks: Buffer[] = [];
    for await (const chunk of socket) {
      chunks.push(chunk as Buffer);
      assert.ok((chunk as Buffer).length <= 64 * 1024);
    }
    assert.equal(Buffer.concat(chunks).length, big.length);
    assert.equal(socket.bytesRead, big.length);
  });

  it('serves a route from node’s own net, http, https, tls and HTTP/2 servers', async () => {
    const credentials = selfSigned();
    const echo = (await import('node:net')).createServer((socket) => socket.pipe(socket));
    const plain = nodeHttp.createServer((req, res) => res.end(`http ${req.url ?? ''}`));
    const secure = nodeHttps.createServer(credentials, (req, res) =>
      res.end(`https ${req.url ?? ''}`),
    );
    const tls = nodeTls.createServer(credentials, (socket) => socket.end('tls'));
    const h2 = nodeHttp2.createSecureServer(credentials, (req, res) => res.end(`h2 ${req.url}`));
    await using session = new TestSession({
      routes: {
        'echo.example.com:7': echo,
        'web.example.com:80': plain,
        'localhost:443': secure,
        'localhost:853': tls,
        'localhost:8443': h2,
      },
    });
    // Through Tor, the client's end tells the far end nothing, so the
    // client reads the echo it expects and then closes.
    const socket = connect({ host: 'echo.example.com', port: 7, session });
    socket.write('net');
    const [echoed] = (await once(socket, 'data')) as [Buffer];
    assert.equal(echoed.toString(), 'net');
    socket.destroy();
    const response = await fetch('http://web.example.com/a', { session });
    assert.equal(await response.text(), 'http /a');
    const text = await new Promise<string>((resolve, reject) => {
      get({ host: 'web.example.com', path: '/b', session }, (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => (body += chunk.toString()));
        res.on('end', () => {
          resolve(body);
        });
      }).on('error', reject);
    });
    assert.equal(text, 'http /b');
    const https = await import('../src/https.ts');
    const secured = await new Promise<string>((resolve, reject) => {
      https
        .get({ host: 'localhost', path: '/c', session, ca: credentials.cert }, (res) => {
          let body = '';
          res.on('data', (chunk: Buffer) => (body += chunk.toString()));
          res.on('end', () => {
            resolve(body);
          });
        })
        .on('error', reject);
    });
    assert.equal(secured, 'https /c');
    const tlsModule = await import('../src/tls.ts');
    const tlsSocket = tlsModule.connect({
      host: 'localhost',
      port: 853,
      session,
      ca: credentials.cert,
    });
    await once(tlsSocket, 'secureConnect');
    assert.equal(tlsSocket.authorized, true);
    assert.equal(await readAll(tlsSocket as never), 'tls');
    const client = http2.connect('https://localhost:8443', { session, ca: credentials.cert });
    const stream = client.request({ ':path': '/d' });
    const parts: Buffer[] = [];
    for await (const part of stream) {
      parts.push(part as Buffer);
    }
    assert.equal(Buffer.concat(parts).toString(), 'h2 /d');
    client.close();
    plain.closeAllConnections();
    secure.closeAllConnections();
  });

  it('reaches servers of this package that listen on it, by address and by name', async () => {
    await using session = new TestSession({ lookups: { 'db.internal': ['10.1.2.3'] } });
    const server = createServer({ session }, (socket) => socket.pipe(socket));
    server.listen(5432, '10.1.2.3');
    await once(server, 'listening');
    assert.deepEqual(server.address(), { address: '10.1.2.3', family: 'IPv4', port: 5432 });
    const exposures: ExposureEvent[] = [];
    session.on('exposure', (event) => exposures.push(event));
    const socket = connect({ host: 'db.internal', port: 5432, session });
    socket.end('by name');
    assert.equal(await readAll(socket), 'by name');
    assert.equal(socket.remoteAddress, '10.1.2.3');
    assert.deepEqual(exposures, [{ exposure: 'localNetwork', to: '10.1.2.3:5432' }]);
    await server[Symbol.asyncDispose]();
  });

  it('answers lookups from its table, with localhost known, and fails others as a real session does', async () => {
    await using session = new TestSession({
      lookups: { 'api.example.com': ['192.0.2.1', '2001:db8::1'] },
    });
    assert.deepEqual(await dns.lookup('api.example.com', { session, all: true }), [
      { address: '192.0.2.1', family: 4 },
      { address: '2001:db8::1', family: 6 },
    ]);
    assert.deepEqual(await dns.lookup('localhost', { session, family: 4 }), {
      address: '127.0.0.1',
      family: 4,
    });
    await assert.rejects(dns.lookup('missing.example.com', { session }), {
      code: 'ENOTFOUND',
      message: 'getaddrinfo ENOTFOUND missing.example.com',
    });
    await assert.rejects(dns.lookup('printer', { session }), { code: 'ERR_UNDERNEATH_LOCAL_NAME' });
    const resolver = new dns.Resolver({ session });
    assert.deepEqual(await resolver.reverse('192.0.2.1'), ['api.example.com']);
    assert.deepEqual(await resolver.reverse('127.0.0.1'), ['localhost']);
  });

  it('applies the gate’s rules to connections, listeners and lookups', async () => {
    await using strict = new TestSession({ strict: true, lookups: { 'nas.lan': ['192.168.1.2'] } });
    const failing = connect({ host: '127.0.0.1', port: 80, session: strict });
    const [error] = (await once(failing, 'error')) as [
      NodeJS.ErrnoException & { exposure: string },
    ];
    assert.equal(error.code, 'ERR_UNDERNEATH_REFUSED');
    assert.equal(error.exposure, 'loopback');
    await assert.rejects(dns.lookup('nas.lan', { session: strict }), {
      code: 'ERR_UNDERNEATH_REFUSED',
      exposure: 'localNetwork',
    });
    const server = createServer({ session: strict });
    server.listen(windows ? '\\\\.\\pipe\\underneath-test' : '/tmp/underneath-test.sock');
    const [refused] = (await once(server, 'error')) as [
      NodeJS.ErrnoException & { exposure: string },
    ];
    assert.equal(refused.exposure, windows ? 'namedPipe' : 'unixSocket');
    await using refusing = new TestSession({ refuse: ['localNetwork'] });
    const local = connect({ host: '10.0.0.1', port: 80, session: refusing });
    const [other] = (await once(local, 'error')) as [NodeJS.ErrnoException & { exposure: string }];
    assert.equal(other.exposure, 'localNetwork');
  });

  it('connects to a Unix socket in memory, and fails with ENOENT where nothing listens', async () => {
    // On Windows a path is a named pipe's, as the core takes it there.
    const [path, nothing] = windows
      ? ['\\\\.\\pipe\\underneath-memory', '\\\\.\\pipe\\underneath-nothing']
      : ['/tmp/underneath-memory.sock', '/tmp/underneath-nothing.sock'];
    await using session = new TestSession();
    const server = createServer({ session }, (socket) => socket.resume().end('unix'));
    server.listen(path);
    await once(server, 'listening');
    assert.equal(server.address(), path);
    const socket = connect({ path, session });
    assert.equal(await readAll(socket), 'unix');
    const missing = connect({ path: nothing, session });
    const [error] = (await once(missing, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ENOENT');
    assert.equal(error.message, `connect ENOENT ${nothing}`);
    await server[Symbol.asyncDispose]();
  });

  it('fails a connection with no route as an exit relay would', async () => {
    await using session = new TestSession({ routes: { 'api.example.com:443': () => undefined } });
    const errors: [string, string][] = [];
    for (const [host, port] of [
      ['api.example.com', 80],
      ['unknown.example.com', 80],
      ['192.0.2.9', 80],
      ['aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion', 80],
      ['abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuvwx.onion', 80],
    ] as const) {
      const socket = connect({ host, port, session });
      const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
      errors.push([host, error.code ?? '']);
    }
    assert.deepEqual(errors, [
      ['api.example.com', 'ECONNREFUSED'],
      ['unknown.example.com', 'ENOTFOUND'],
      ['192.0.2.9', 'ECONNREFUSED'],
      [
        'aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion',
        'ERR_UNDERNEATH_ONION_NOT_FOUND',
      ],
      // Its checksum does not hold.
      [
        'abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuvwx.onion',
        'ERR_UNDERNEATH_INVALID_ONION',
      ],
    ]);
  });

  it('fails the next connection, or every one to a route, with the fault asked for', async () => {
    const reply = (socket: Socket): void => {
      socket.end('ok');
    };
    await using session = new TestSession({ routes: { 'a.example.com:80': reply } });
    const codeOf = async (host = 'a.example.com', port = 80): Promise<string> => {
      const socket = connect({ host, port, session });
      const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
      return error.code ?? '';
    };
    session.failNext({ kind: 'refused' });
    assert.equal(await codeOf(), 'ECONNREFUSED');
    session.failNext({ kind: 'notFound' });
    assert.equal(await codeOf(), 'ENOTFOUND');
    session.failNext({ kind: 'timeout', after: 5 });
    assert.equal(await codeOf(), 'ETIMEDOUT');
    session.failNext({ kind: 'torUnreachable' });
    assert.equal(await codeOf(), 'ERR_UNDERNEATH_TOR_UNREACHABLE');
    session.failNext({ kind: 'gate', exposure: 'localNetwork' });
    const refused = connect({ host: 'a.example.com', port: 80, session });
    const [gate] = (await once(refused, 'error')) as [NodeJS.ErrnoException & { exposure: string }];
    assert.equal(gate.code, 'ERR_UNDERNEATH_REFUSED');
    assert.equal(gate.exposure, 'localNetwork');
    // The fault was for one connection: the next one goes through.
    assert.equal(await readAll(connect({ host: 'a.example.com', port: 80, session })), 'ok');
    session.failRoute('a.example.com', { kind: 'refused' });
    assert.equal(await codeOf(), 'ECONNREFUSED');
    assert.equal(await codeOf(), 'ECONNREFUSED');
    session.failRoute('a.example.com', null);
    assert.equal(await readAll(connect({ host: 'a.example.com', port: 80, session })), 'ok');
    session.failNext({ kind: 'notFound' });
    await assert.rejects(dns.lookup('a.example.com', { session }), { code: 'ENOTFOUND' });
    assert.throws(() => session.failNext({ kind: 'sometimes' } as never), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    // A wildcard would match no connection, and the test would pass untested.
    for (const target of ['*', '*:80']) {
      assert.throws(() => session.failRoute(target, { kind: 'refused' }), {
        code: 'ERR_INVALID_ARG_VALUE',
      });
    }
  });

  it('resets a connection mid-stream, and adds latency', async () => {
    await using session = new TestSession({
      routes: {
        'stream.example.com:80': (socket: Socket) => {
          socket.write(Buffer.alloc(100, 1));
          setTimeout(() => socket.end(Buffer.alloc(100, 2)), 20);
        },
      },
    });
    session.failNext({ kind: 'reset', afterBytes: 100 });
    const socket = connect({ host: 'stream.example.com', port: 80, session });
    let read = 0;
    socket.on('data', (chunk: Buffer) => (read += chunk.length));
    const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ECONNRESET');
    assert.equal(error.syscall, 'read');
    assert.equal(read, 100);
    session.failNext({ kind: 'latency', ms: 30 });
    const started = performance.now();
    const late = connect({ host: 'stream.example.com', port: 80, session });
    await once(late, 'connect');
    assert.ok(performance.now() - started >= 25);
    late.destroy();
  });

  it('takes a slow or failed bootstrap', async () => {
    await using slow = new TestSession({ bootstrap: { delay: 30 } });
    const started = performance.now();
    await slow.ready();
    assert.ok(performance.now() - started >= 25);
    assert.equal(slow.started, true);
    await using failing = new TestSession({ bootstrap: { fails: true } });
    await assert.rejects(failing.ready(), { code: 'ERR_UNDERNEATH_TOR_UNREACHABLE' });
    const socket = connect({ host: 'example.com', port: 80, session: failing });
    const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ERR_UNDERNEATH_TOR_UNREACHABLE');
  });

  it('fails connections through Tor when it reconnects, and keeps them when a relay is out of reach', async () => {
    await using session = new TestSession({
      routes: { 'echo.example.com:7': (socket) => socket.pipe(socket) },
    });
    const direct = createServer({ session }, (socket) => socket.pipe(socket));
    direct.listen(0, '127.0.0.1');
    await once(direct, 'listening');
    const { port } = direct.address() as AddressInfo;
    const local = connect({ host: '127.0.0.1', port, session });
    await once(local, 'connect');
    // Nothing to replace before the session has connected.
    await session.reconnect();
    assert.equal(session.started, false);

    const socket = connect({ host: 'echo.example.com', port: 7, session });
    await once(socket, 'connect');
    const answers = async (over: typeof socket): Promise<void> => {
      over.write('still here');
      const [data] = (await once(over, 'data')) as [Buffer];
      assert.equal(data.toString(), 'still here');
    };
    await answers(socket);
    session.failNext({ kind: 'torUnreachable' });
    await assert.rejects(session.reconnect(), { code: 'ERR_UNDERNEATH_TOR_UNREACHABLE' });
    await answers(socket);

    const failed = once(socket, 'error');
    const closed = new Promise((resolve) => socket.once('close', resolve));
    await session.reconnect();
    const [error] = (await failed) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ECONNRESET');
    await closed;
    // A direct connection is on no relay, and new ones go through.
    await answers(local);
    const next = connect({ host: 'echo.example.com', port: 7, session });
    await once(next, 'connect');
    await answers(next);
    next.destroy();
    local.destroy();
    direct.close();
  });

  it('fails both ends of a connection to an onion server of its own when it reconnects', async () => {
    await using session = new TestSession();
    const key = onion.generateKey();
    const server = createServer({ session });
    server.listen({ port: 80, onion: { key } });
    await once(server, 'listening');
    const accepted = once(server, 'connection');
    const client = connect({ host: key.address, port: 80, session });
    await once(client, 'connect');
    const [served] = (await accepted) as [Socket];
    client.resume();
    served.resume();
    const failures = Promise.all([once(client, 'error'), once(served, 'error')]);
    await session.reconnect();
    for (const [error] of await failures) {
      assert.equal((error as NodeJS.ErrnoException).code, 'ECONNRESET');
    }
    // The server goes on listening, and is reached again.
    assert.equal(server.listening, true);
    const again = connect({ host: key.address, port: 80, session });
    await once(again, 'connect');
    again.destroy();
    server.close();
  });

  it('listens on an onion address with its key, which other code in the session reaches', async () => {
    const key = onion.generateKey();
    await using session = new TestSession();
    const reachable: string[] = [];
    session.on('reachable', ({ address }) => reachable.push(address));
    const server: Server = createServer({ session }, (socket) => {
      assert.equal(socket.remoteAddress, undefined);
      socket.resume().end('hidden');
    });
    server.listen({ port: 80, onion: { key } });
    await once(server, 'listening');
    assert.deepEqual(reachable, [key.address]);
    assert.deepEqual(server.address(), { address: key.address, family: 'onion', port: 80 });
    assert.equal(await readAll(connect({ host: key.address, port: 80, session })), 'hidden');
    const wrongPort = connect({ host: key.address, port: 81, session });
    const [error] = (await once(wrongPort, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ECONNREFUSED');
    await server[Symbol.asyncDispose]();
    const circuits = createServer({ session }, (socket) => {
      socket.resume().end(socket.remoteAddress);
    });
    circuits.listen({ port: 81, onion: { key, clientAddresses: 'circuit' } });
    await once(circuits, 'listening');
    const address = await readAll(connect({ host: key.address, port: 81, session }));
    assert.match(address, /^100::/);
    await circuits[Symbol.asyncDispose]();
  });

  it('takes every host on a wildcard route, and every name from a wildcard lookup', async () => {
    const api = nodeHttp.createServer((req, res) => res.end(`api ${req.headers.host ?? ''}`));
    await using session = new TestSession({
      routes: {
        'pinned.example.com:80': (socket) => socket.resume().end('pinned'),
        '*:80': api,
        '*': (socket) => socket.resume().end('any'),
      },
      lookups: { '*': ['192.0.2.7'] },
    });
    const response = await fetch('http://anywhere.example.com/', { session });
    assert.equal(await response.text(), 'api anywhere.example.com');
    assert.equal(
      await readAll(connect({ host: 'pinned.example.com', port: 80, session })),
      'pinned',
    );
    assert.equal(await readAll(connect({ host: 'other.example.org', port: 7000, session })), 'any');
    assert.deepEqual(await dns.lookup('whatever.example.net', { session, all: true }), [
      { address: '192.0.2.7', family: 4 },
    ]);
    api.closeAllConnections();
  });

  it('ends streams as Tor does: a client’s end reaches no one, an onion server’s closes', async () => {
    let serverSawEnd = false;
    await using session = new TestSession({
      routes: {
        'far.example.com:7': (socket) => {
          socket.on('data', () => undefined);
          socket.on('end', () => {
            serverSawEnd = true;
          });
        },
      },
    });
    const client = connect({ host: 'far.example.com', port: 7, session });
    client.resume();
    client.end('bye');
    await once(client, 'finish');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(serverSawEnd, false, 'a client’s end reached the server through Tor');
    client.destroy();

    const key = onion.generateKey();
    const server = createServer({ session }, (socket) => {
      socket.end('reply');
    });
    server.listen({ port: 80, onion: { key } });
    await once(server, 'listening');
    assert.equal(await readAll(connect({ host: key.address, port: 80, session })), 'reply');
    await server[Symbol.asyncDispose]();
  });

  it('runs plain fetch and http.get through useForDefaults', async () => {
    const api = nodeHttp.createServer((_req, res) => res.end('defaults'));
    // A loopback address and a port where nothing listens: were the switch
    // to fail, Node's own fetch and http.get would be refused there rather
    // than reach any network.
    const at = 'http://127.0.0.1:3/';
    await using session = new TestSession({ routes: { '127.0.0.1:3': api } });
    useForDefaults({ session });
    try {
      const response = await globalThis.fetch(at);
      assert.equal(await response.text(), 'defaults');
      const body = await new Promise<string>((resolve, reject) => {
        nodeHttp
          .get(at, (res) => {
            let text = '';
            res.on('data', (chunk: Buffer) => (text += chunk.toString()));
            res.on('end', () => {
              resolve(text);
            });
          })
          .on('error', reject);
      });
      assert.equal(body, 'defaults');
    } finally {
      restoreDefaults();
      api.closeAllConnections();
    }
  });

  it('ends every connection and listener when it closes, and refuses calls after', async () => {
    const session = new TestSession({ routes: { 'held.example.com:80': () => undefined } });
    const socket = connect({ host: 'held.example.com', port: 80, session });
    await once(socket, 'connect');
    socket.resume();
    const ended = once(socket, 'close');
    await session.close();
    await ended;
    const late = connect({ host: 'held.example.com', port: 80, session });
    const [error] = (await once(late, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ERR_UNDERNEATH_CLOSED');
  });

  it('fails a connection whose circuit is lost, and ends it when its own session closed', async () => {
    for (const closes of [false, true]) {
      const session = new TestSession({ routes: { 'held.example.com:80': () => undefined } });
      const native = nativeSession(session);
      const connectNative = native.connect.bind(native);
      let read: Parameters<NativeStream['start']>[0] | undefined;
      native.connect = async (...args) => {
        const stream = await connectNative(...args);
        stream.start = (sink) => {
          read = sink;
        };
        return stream;
      };
      const socket = connect({ host: 'held.example.com', port: 80, session });
      await once(socket, 'connect');
      socket.resume();
      const seen: string[] = [];
      socket.on('end', () => seen.push('end'));
      socket.on('error', (error: NodeJS.ErrnoException) => seen.push(String(error.code)));
      const closed = new Promise((resolve) => socket.once('close', resolve));
      if (closes) {
        await session.close();
      }
      // As the addon reports a read of a stream whose circuit is gone, with
      // no data at all.
      read?.(
        new Error('ECONNRESET\u001fthe connection through Tor was closed'),
        undefined as never,
      );
      await closed;
      assert.deepEqual(seen, [closes ? 'end' : 'ECONNRESET']);
      await session.close();
    }
  });

  it('still fails a direct connection that is reset after its session closed', async () => {
    const session = new TestSession();
    const server = createServer({ session }, () => undefined);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const native = nativeSession(session);
    const connectNative = native.connect.bind(native);
    let read: Parameters<NativeStream['start']>[0] | undefined;
    native.connect = async (...args) => {
      const stream = await connectNative(...args);
      stream.start = (sink) => {
        read = sink;
      };
      return stream;
    };
    const { port } = server.address() as AddressInfo;
    const socket = connect({ host: '127.0.0.1', port, session });
    await once(socket, 'connect');
    await session.close();
    const failed = once(socket, 'error');
    read?.(new Error('ECONNRESET\u001freset by its peer'), undefined as never);
    const [error] = (await failed) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ECONNRESET');
    server.close();
  });

  it('fails a server whose onion address is given up, which can then listen again', async () => {
    const key = onion.generateKey();
    await using session = new TestSession();
    // The core reports an address given up from `reachable`, and goes on
    // doing so until nothing listens on it: here, the first listener's.
    const native = nativeSession(session);
    const listenOnion = native.listenOnion.bind(native);
    let listeners = 0;
    let closed = false;
    native.listenOnion = async (...args) => {
      const listener = await listenOnion(...args);
      listeners += 1;
      if (listeners === 1) {
        const close = listener.close.bind(listener);
        listener.reachable = (sink) => {
          const error = new Error('ERR_UNDERNEATH_NOT_PUBLISHED\u001fgiven up');
          setImmediate(() => {
            sink(error, undefined);
          });
        };
        listener.close = async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          await close();
          closed = true;
        };
      }
      return listener;
    };
    const server = createServer({ session }, (socket) => socket.resume().end('again'));
    server.on('listening', () => {
      assert.equal(listeners, 2);
    });
    server.listen({ port: 80, onion: { key } });
    const [error] = (await once(server, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ERR_UNDERNEATH_NOT_PUBLISHED');
    assert.equal(closed, true);
    assert.equal(server.listening, false);
    server.listen({ port: 80, onion: { key } });
    await once(server, 'listening');
    assert.equal(await readAll(connect({ host: key.address, port: 80, session })), 'again');
    server.close();
    await once(server, 'close');
  });

  it('gives its condition and counts its connections through Tor in metrics()', async () => {
    const session = new TestSession({
      routes: { 'api.example.com:80': (socket: Socket) => socket.resume().end('ok') },
    });
    assert.equal(session.metrics().condition, 'notStarted');
    const ready = session.ready();
    assert.equal(session.metrics().condition, 'starting');
    await ready;
    assert.equal(session.metrics().condition, 'online');

    await readAll(connect({ host: 'api.example.com', port: 80, session }));
    session.failNext({ kind: 'refused' });
    await once(connect({ host: 'api.example.com', port: 80, session }), 'error');
    await once(connect({ host: '192.0.2.9', port: 80, session }), 'error');
    await once(connect({ host: `${'a'.repeat(56)}.onion`, port: 80, session }), 'error');
    // Outside Tor, which counts nowhere.
    await once(connect({ host: '127.0.0.1', port: 9, session }), 'error');
    const early = connect({ host: 'api.example.com', port: 80, session, early: true });
    await readAll(early);
    const metrics = session.metrics();
    assert.equal(metrics.connectionsOpened, 2);
    assert.equal(metrics.connectionsFailed, 2);
    assert.equal(metrics.onionConnectionsOpened, 0);
    assert.equal(metrics.onionConnectionsFailed, 1);
    assert.equal(metrics.onionConnectTime, null);
    assert.ok(metrics.connectTime !== null && metrics.connectTime >= 0);

    session.suspend();
    assert.equal(session.metrics().condition, 'suspended');
    await readAll(connect({ host: 'api.example.com', port: 80, session }));
    assert.equal(session.metrics().condition, 'online');
    session.trigger('offline', { reason: 'noNetwork' });
    assert.equal(session.metrics().condition, 'offline');
    session.trigger('online');
    assert.equal(session.metrics().condition, 'online');

    await session.close();
    assert.equal(session.metrics().condition, 'notStarted');
    assert.equal(session.metrics().connectionsOpened, 3);
  });

  it('gives the figures a test sets in metrics(), and refuses what is none', async () => {
    const session = new TestSession();
    session.setMetrics({ condition: 'stalled', relayRoundTrip: 80.5, bytesSent: 1024 });
    const { condition, relayRoundTrip, bytesSent, bytesReceived } = session.metrics();
    assert.deepEqual(
      [condition, relayRoundTrip, bytesSent, bytesReceived],
      ['stalled', 80.5, 1024, 0],
    );
    session.setMetrics({ relayRoundTrip: null });
    assert.equal(session.metrics().relayRoundTrip, null);
    assert.equal(session.metrics().condition, 'notStarted');
    for (const wrong of [
      { condition: 'lost' },
      { bytesSent: null },
      { bytesSent: 0.5 },
      { relayRoundTrip: -1 },
      { toString: 1 },
    ]) {
      assert.throws(() => session.setMetrics(wrong as never), { code: 'ERR_INVALID_ARG_VALUE' });
    }
    assert.throws(() => session.setMetrics(null as never), { code: 'ERR_INVALID_ARG_TYPE' });
    await session.close();
  });

  it('takes hosts and clientKeys as a session does', async () => {
    const service = onion.generateKey();
    const admitted = onion.generateClientKey(service.address);
    await using session = new TestSession({
      routes: { '192.0.2.7:80': (socket: Socket) => socket.resume().end('by hosts') },
      hosts: { 'printer.example.com': ['192.0.2.7'] },
      clientKeys: [admitted],
    });
    assert.equal(
      await readAll(connect({ host: 'printer.example.com', port: 80, session })),
      'by hosts',
    );
    assert.deepEqual(await dns.lookup('printer.example.com', { session, all: true }), [
      { address: '192.0.2.7', family: 4 },
    ]);
    const server = createServer({ session }, (socket) => {
      socket.resume().end('admitted');
    });
    server.listen({ port: 80, onion: { key: service, clientAuth: [admitted.publicKey] } });
    await once(server, 'listening');
    assert.equal(await readAll(connect({ host: service.address, port: 80, session })), 'admitted');
    await server[Symbol.asyncDispose]();
    assert.throws(() => new TestSession({ hosts: { 'a.example.com': ['nowhere'] } }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
  });

  it('refuses options and routes it cannot use, with Node’s codes', () => {
    assert.throws(() => new TestSession({ routes: { nowhere: () => undefined } }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => new TestSession({ routes: { 'a.example.com:80': 7 as never } }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => new TestSession({ lookups: { 'a.example.com': ['not an address'] } }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => new TestSession({ refuse: ['everything' as 'loopback'] }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => new TestSession({ bootstrap: { delay: -1 } }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
  });
});
