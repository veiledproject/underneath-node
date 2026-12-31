import assert from 'node:assert/strict';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { getSystemErrorMap } from 'node:util';

import type { ExposureEvent, Session } from '../src/index.ts';
import net, { connect, createConnection, createServer, Server, Socket } from '../src/net.ts';
import { TestSession } from '../src/testing.ts';
import { echoServer, readAll, resetsAllowed, testSession, until } from './support.ts';

describe('underneath/net', () => {
  let session: Session;
  let server: Server;
  let port: number;

  before(async () => {
    session = testSession();
    ({ server, port } = await echoServer(session));
  });

  after(async () => {
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    await session.close();
  });

  it('connects, writes and reads back through a server of its own', async () => {
    const socket = connect({ port, host: '127.0.0.1', session });
    assert.equal(socket.connecting, true);
    assert.equal(socket.pending, true);
    assert.equal(socket.readyState, 'opening');
    await once(socket, 'connect');
    assert.equal(socket.connecting, false);
    assert.equal(socket.pending, false);
    assert.equal(socket.readyState, 'open');
    socket.end('hello, underneath');
    assert.equal(await readAll(socket), 'hello, underneath');
    assert.equal(socket.bytesWritten, 17);
    assert.equal(socket.bytesRead, 17);
  });

  it('completes an empty write at once, as Node’s HTTP client needs of its last write', async () => {
    // Node's HTTP client finishes a request with an empty write; were it to
    // complete later than the socket counts it written, the client could
    // hand a kept connection back twice.
    const socket = connect({ port, host: '127.0.0.1', session });
    await once(socket, 'connect');
    let written = false;
    socket.write(Buffer.alloc(0), () => {
      written = true;
    });
    assert.equal(socket.writableLength, 0);
    await new Promise((resolve) => {
      process.nextTick(resolve);
    });
    assert.equal(written, true);
    socket.end('after');
    assert.equal(await readAll(socket), 'after');
  });

  it('accepts the argument forms of net.connect', async () => {
    const forms: (() => Socket)[] = [
      () => new Socket({ session }).connect(port, '127.0.0.1'),
      () => new Socket({ session }).connect(String(port), '127.0.0.1'),
      () => new Socket({ session }).connect({ port, host: '127.0.0.1' }),
      () => createConnection({ port, host: '127.0.0.1', session }),
    ];
    for (const form of forms) {
      const socket = form();
      await once(socket, 'connect');
      socket.destroy();
    }
    assert.equal(net.connect, connect);
    assert.equal(net.Socket, Socket);
    assert.equal(net.isIP('::1'), 6);
  });

  it('calls the connect listener, and emits ready after connect', async () => {
    const events: string[] = [];
    const socket = connect({ port, host: '127.0.0.1', session }, () => events.push('listener'));
    socket.once('connect', () => events.push('connect'));
    socket.once('ready', () => events.push('ready'));
    await once(socket, 'ready');
    socket.destroy();
    assert.deepEqual(events.slice(0, 3), ['listener', 'connect', 'ready']);
  });

  it('reports a direct connection as an exposure, with the addresses of both ends', async () => {
    const exposures: ExposureEvent[] = [];
    const listener = (event: ExposureEvent): void => {
      exposures.push(event);
    };
    session.on('exposure', listener);
    const socket = connect({ port, host: '127.0.0.1', session });
    await once(socket, 'connect');
    assert.equal(socket.remoteAddress, '127.0.0.1');
    assert.equal(socket.remoteFamily, 'IPv4');
    assert.equal(socket.remotePort, port);
    assert.equal(socket.localAddress, '127.0.0.1');
    assert.equal(typeof socket.localPort, 'number');
    assert.deepEqual(socket.address(), {
      address: '127.0.0.1',
      family: 'IPv4',
      port: socket.localPort,
    });
    socket.destroy();
    // The event comes through the addon's own thread.
    await until(() => exposures.some((event) => event.to === `127.0.0.1:${String(port)}`));
    session.off('exposure', listener);
    assert.ok(
      exposures.some(
        (event) => event.exposure === 'loopback' && event.to === `127.0.0.1:${String(port)}`,
      ),
      `no loopback exposure in ${JSON.stringify(exposures)}`,
    );
  });

  it('connects by a name from the hosts file without asking Tor', async () => {
    const socket = connect({ port, host: 'echo.test', session });
    await once(socket, 'connect');
    assert.match(socket.remoteAddress ?? '', /^(127\.0\.0\.1|::1)$/);
    socket.destroy();
  });

  it('emits lookup for a name, with the address reached directly, and none for an address', async () => {
    const byName = connect({ port, host: 'echo.test', session });
    const [error, address, family, host] = (await once(byName, 'lookup')) as unknown[];
    assert.equal(error, null);
    assert.match(String(address), /^(127\.0\.0\.1|::1)$/);
    assert.ok(family === 4 || family === 6);
    assert.equal(host, 'echo.test');
    byName.destroy();
    const byAddress = connect({ port, host: '127.0.0.1', session });
    let looked = false;
    byAddress.on('lookup', () => {
      looked = true;
    });
    await once(byAddress, 'connect');
    assert.equal(looked, false);
    byAddress.destroy();
  });

  it('closes as net.Socket does: with whether an error closed it, and connects again after', async () => {
    const socket = connect({ port, host: '127.0.0.1', session });
    await once(socket, 'connect');
    socket.destroy();
    assert.deepEqual(await once(socket, 'close'), [false]);
    assert.equal(socket.pending, true);
    socket.connect(port, '127.0.0.1');
    await once(socket, 'connect');
    socket.end('again');
    assert.equal(await readAll(socket), 'again');
    const failing = connect({ port, host: '127.0.0.1', session });
    failing.on('error', () => undefined);
    const closed = new Promise<unknown[]>((resolve) => {
      failing.once('close', (...args: unknown[]) => {
        resolve(args);
      });
    });
    failing.destroy(new Error('gone'));
    assert.deepEqual(await closed, [true]);
  });

  it('ends a socket that never connected, and counts queued bytes as written', async () => {
    const idle = new Socket({ session });
    idle.end();
    await once(idle, 'finish');
    const socket = connect({ port, host: '127.0.0.1', session });
    socket.write('abc');
    assert.equal(socket.bytesWritten, 3);
    await once(socket, 'connect');
    socket.destroy();
  });

  it('fails with ECONNREFUSED in Node’s form where nothing listens', async () => {
    const closed = createServer({ session });
    closed.listen(0, '127.0.0.1');
    await once(closed, 'listening');
    const address = closed.address() as { port: number };
    await new Promise<void>((resolve) =>
      closed.close(() => {
        resolve();
      }),
    );
    const socket = connect({ port: address.port, host: '127.0.0.1', session });
    const [error] = (await once(socket, 'error')) as [
      NodeJS.ErrnoException & { address: string; port: number },
    ];
    assert.equal(error.code, 'ECONNREFUSED');
    assert.equal(error.syscall, 'connect');
    assert.equal(error.address, '127.0.0.1');
    assert.equal(error.port, address.port);
    assert.equal(error.message, `connect ECONNREFUSED 127.0.0.1:${String(address.port)}`);
    assert.equal(socket.destroyed, true);
  });

  it('fails a name that cannot be looked up as node:net does, from getaddrinfo', async () => {
    await using memory = new TestSession();
    memory.failNext({ kind: 'notFound' });
    const socket = connect({ host: 'missing.example.com', port: 80, session: memory });
    const [error] = (await once(socket, 'error')) as [
      NodeJS.ErrnoException & { hostname?: string; address?: string; port?: number },
    ];
    assert.equal(error.code, 'ENOTFOUND');
    // As Node's lookups give it: getaddrinfo's EAI_NONAME.
    assert.equal(
      error.errno,
      [...getSystemErrorMap()].find(([, [name]]) => name === 'EAI_NONAME')?.[0],
    );
    assert.equal(error.syscall, 'getaddrinfo');
    assert.equal(error.hostname, 'missing.example.com');
    assert.equal(error.message, 'getaddrinfo ENOTFOUND missing.example.com');
    assert.equal(error.address, undefined);
    assert.equal(error.port, undefined);
  });

  it('fails with ERR_UNDERNEATH_REFUSED, naming the exposure, where the session refuses it', async () => {
    const refusing = testSession({ refuse: ['loopback'] });
    try {
      const socket = connect({ port, host: '127.0.0.1', session: refusing });
      const [error] = (await once(socket, 'error')) as [
        NodeJS.ErrnoException & { exposure: string },
      ];
      assert.equal(error.code, 'ERR_UNDERNEATH_REFUSED');
      assert.equal(error.exposure, 'loopback');
    } finally {
      await refusing.close();
    }
  });

  it('fails with ERR_UNDERNEATH_CLOSED once the session is closed', async () => {
    const closing = testSession();
    await closing.close();
    const socket = connect({ port, host: '127.0.0.1', session: closing });
    const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ERR_UNDERNEATH_CLOSED');
  });

  it('rejects a port that is not one, as net.connect does', () => {
    assert.throws(() => connect({ port: 70000, session }), { code: 'ERR_SOCKET_BAD_PORT' });
    assert.throws(() => connect({ port: -1, session }), { code: 'ERR_SOCKET_BAD_PORT' });
    assert.throws(() => (connect as (...args: unknown[]) => Socket)(), {
      code: 'ERR_MISSING_ARGS',
    });
  });

  it('buffers what is written before the connection opens', async () => {
    const socket = connect({ port, host: '127.0.0.1', session });
    socket.write('early ');
    socket.end('bird');
    assert.equal(await readAll(socket), 'early bird');
  });

  it('ends its own side when the far end ends, unless half open', async () => {
    const halfServer = createServer({ session, allowHalfOpen: true }, (accepted) => {
      accepted.resume();
      accepted.once('end', () => {
        accepted.end('after your end');
      });
    });
    halfServer.listen(0, '127.0.0.1');
    await once(halfServer, 'listening');
    const { port: halfPort } = halfServer.address() as { port: number };
    const socket = connect({ port: halfPort, host: '127.0.0.1', session, allowHalfOpen: true });
    await once(socket, 'connect');
    socket.end();
    assert.equal(await readAll(socket), 'after your end');
    await new Promise<void>((resolve) =>
      halfServer.close(() => {
        resolve();
      }),
    );
  });

  it('emits timeout after the idle time, and keeps the socket open', async () => {
    const socket = connect({ port, host: '127.0.0.1', session, timeout: 20 });
    assert.equal(socket.timeout, 20);
    await once(socket, 'timeout');
    assert.equal(socket.destroyed, false);
    socket.setTimeout(0);
    assert.equal(socket.timeout, undefined);
    socket.destroy();
  });

  it('is destroyed with an AbortError when its signal aborts', async () => {
    const controller = new AbortController();
    const socket = connect({ port, host: '127.0.0.1', session, signal: controller.signal });
    await once(socket, 'connect');
    controller.abort();
    const [error] = (await once(socket, 'error')) as [Error & { code: string }];
    assert.equal(error.name, 'AbortError');
    assert.equal(error.code, 'ABORT_ERR');
    assert.equal(socket.destroyed, true);
  });

  it('never connects with a signal that has already aborted', async () => {
    const socket = connect({ port, host: '127.0.0.1', session, signal: AbortSignal.abort() });
    const [error] = (await once(socket, 'error')) as [Error];
    assert.equal(error.name, 'AbortError');
    assert.equal(socket.connecting, false);
  });

  it('loosens what a stream through Tor cannot do instead of throwing', async () => {
    const socket = connect({ port, host: '127.0.0.1', session });
    assert.equal(socket.setNoDelay(true), socket);
    assert.equal(socket.setKeepAlive(true, 1000), socket);
    assert.equal(socket.unref(), socket);
    assert.equal(socket.ref(), socket);
    await once(socket, 'connect');
    assert.equal(socket.resetAndDestroy(), socket);
    await once(socket, 'close');
    assert.equal(socket.readyState, 'closed');
  });

  it('takes the tuning options of net.connect and ignores them', async () => {
    const socket = connect({
      port,
      host: '127.0.0.1',
      session,
      noDelay: true,
      keepAlive: true,
      keepAliveInitialDelay: 1000,
    });
    await once(socket, 'connect');
    socket.destroy();
    await once(socket, 'close');
  });

  it('gives each accepted socket the server’s highWaterMark', async () => {
    const tuned = createServer({ session, highWaterMark: 4096, noDelay: true, keepAlive: true });
    tuned.listen(0, '127.0.0.1');
    await once(tuned, 'listening');
    const { port: tunedPort } = tuned.address() as { port: number };
    const socket = connect({ port: tunedPort, host: '127.0.0.1', session });
    const [accepted] = (await once(tuned, 'connection')) as [Socket];
    assert.equal(accepted.readableHighWaterMark, 4096);
    assert.equal(accepted.writableHighWaterMark, 4096);
    socket.destroy();
    accepted.destroy();
    await new Promise<void>((resolve) =>
      tuned.close(() => {
        resolve();
      }),
    );
    assert.throws(() => createServer({ highWaterMark: -1 }), { code: 'ERR_OUT_OF_RANGE' });
    assert.throws(() => createServer({ highWaterMark: '1' as never }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
  });

  it('gives a client the highWaterMark of its options', async () => {
    const options = { port, host: '127.0.0.1', session, highWaterMark: 4096 };
    const socket = connect(options);
    assert.equal(socket.readableHighWaterMark, 4096);
    assert.equal(socket.writableHighWaterMark, 4096);
    await once(socket, 'connect');
    socket.destroy();
    await once(socket, 'close');
  });

  it('connects to the port where the path is given but not set', async () => {
    for (const path of [undefined, null]) {
      const options = { port, host: '127.0.0.1', session, path };
      const socket = connect(options as never);
      await once(socket, 'connect');
      assert.equal(socket.remotePort, port);
      socket.destroy();
      await once(socket, 'close');
    }
  });

  it('carries more than one read’s worth, with backpressure', async () => {
    const big = Buffer.alloc(1024 * 1024, 'u');
    const socket = connect({ port, host: '127.0.0.1', session });
    socket.end(big);
    const echoed = await readAll(socket);
    assert.equal(echoed.length, big.length);
    assert.equal(echoed, big.toString());
  });
});

describe('a server of underneath/net', () => {
  let session: Session;

  before(() => {
    session = testSession();
  });

  after(async () => {
    await session.close();
  });

  it('listens on loopback by default, never on every interface', async () => {
    const server = createServer({ session });
    server.listen();
    await once(server, 'listening');
    const address = server.address() as { address: string; family: string; port: number };
    assert.match(address.address, /^(127\.0\.0\.1|::1)$/);
    assert.ok(address.port > 0);
    assert.equal(server.listening, true);
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    assert.equal(server.listening, false);
    assert.equal(server.address(), null);
  });

  it('counts its connections, and closes once the last one ends', async () => {
    const accepted: Socket[] = [];
    const server = createServer({ session }, (socket) => accepted.push(resetsAllowed(socket)));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as { port: number };
    const client = connect({ port, host: '127.0.0.1', session });
    await once(server, 'connection');
    const count = await new Promise<number>((resolve) => {
      server.getConnections((_error, n) => {
        resolve(n);
      });
    });
    assert.equal(count, 1);
    let closed = false;
    server.close(() => {
      closed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closed, false, 'closed with a connection still open');
    client.destroy();
    accepted[0]?.destroy();
    await once(server, 'close');
    assert.equal(closed, true);
  });

  it('closes a connection nobody reads once its client ends, as node:net does', async () => {
    const server = createServer({ session }, () => undefined);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as { port: number };
    const client = connect({ port, host: '127.0.0.1', session });
    const [accepted] = (await once(server, 'connection')) as [Socket];
    // Either end may see the other's close as a reset, as with node:net.
    client.on('error', () => undefined);
    accepted.on('error', () => undefined);
    // Every wait is set up before anything is done, since the three may
    // close in any order.
    const closed = Promise.all([
      once(server, 'close'),
      once(accepted, 'close'),
      once(client, 'close'),
    ]);
    server.close();
    client.end();
    await closed;
  });

  it('drops connections beyond maxConnections', async () => {
    const server = createServer({ session });
    server.maxConnections = 0;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as { port: number };
    const client = connect({ port, host: '127.0.0.1', session });
    // A dropped connection may reach the client as a reset, as it may
    // with node:net.
    client.on('error', () => undefined);
    client.resume();
    await once(server, 'drop');
    await once(client, 'close');
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  });

  it('fails to close a server that is not listening, as node:net does', async () => {
    const server = new Server({ session });
    const error = await new Promise<Error | undefined>((resolve) => server.close(resolve));
    assert.equal((error as NodeJS.ErrnoException | undefined)?.code, 'ERR_SERVER_NOT_RUNNING');
  });

  it('throws at once for a port or host that cannot be one, as node:net does', () => {
    const server = createServer({ session });
    assert.throws(() => server.listen(-1), { code: 'ERR_SOCKET_BAD_PORT' });
    assert.throws(() => server.listen({ port: 0, host: 7 as never }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
    assert.throws(() => connect({ port: 80, host: {} as never, session }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
    assert.equal(server.listening, false);
  });

  it('closes a listener that is still binding, and never announces it', async () => {
    const controller = new AbortController();
    const aborted = createServer({ session });
    let announced = false;
    aborted.on('listening', () => {
      announced = true;
    });
    aborted.listen({ port: 0, host: '127.0.0.1', signal: controller.signal });
    controller.abort();
    await aborted[Symbol.asyncDispose]();
    const closing = createServer({ session });
    closing.on('listening', () => {
      announced = true;
    });
    closing.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      closing.close((error) => {
        if (error === undefined) {
          resolve();
        } else {
          reject(error);
        }
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(announced, false);
    assert.equal(aborted.listening, false);
    assert.equal(closing.listening, false);
    assert.equal(closing.address(), null);
  });

  it('lets go of its signal when closed, so a later abort closes nothing', async () => {
    const controller = new AbortController();
    const server = createServer({ session });
    server.listen({ port: 0, host: '127.0.0.1', signal: controller.signal });
    await once(server, 'listening');
    await server[Symbol.asyncDispose]();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(server.listening, true);
    await server[Symbol.asyncDispose]();
  });

  it('refuses a second listen', async () => {
    const server = createServer({ session });
    server.listen(0, '127.0.0.1');
    assert.throws(() => server.listen(0, '127.0.0.1'), { code: 'ERR_SERVER_ALREADY_LISTEN' });
    await once(server, 'listening');
    await server[Symbol.asyncDispose]();
  });

  it('emits error for an address the gate refuses', async () => {
    const refusing = testSession({ refuse: ['loopback'] });
    const server = createServer({ session: refusing });
    server.listen(0, '127.0.0.1');
    const [error] = (await once(server, 'error')) as [NodeJS.ErrnoException & { exposure: string }];
    assert.equal(error.code, 'ERR_UNDERNEATH_REFUSED');
    assert.equal(error.exposure, 'loopback');
    await refusing.close();
  });

  it('emits error with EADDRINUSE for a port in use', async () => {
    const first = createServer({ session });
    first.listen(0, '127.0.0.1');
    await once(first, 'listening');
    const { port } = first.address() as { port: number };
    const second = createServer({ session });
    second.listen(port, '127.0.0.1');
    const [error] = (await once(second, 'error')) as [
      NodeJS.ErrnoException & { address?: string; port?: number },
    ];
    assert.equal(error.code, 'EADDRINUSE');
    assert.equal(error.syscall, 'listen');
    assert.equal(error.address, '127.0.0.1');
    assert.equal(error.port, port);
    // In Node's words, which describe the system's error.
    assert.equal(
      error.message,
      `listen EADDRINUSE: address already in use 127.0.0.1:${String(port)}`,
    );
    await first[Symbol.asyncDispose]();
  });

  it(
    'serves an abstract Unix socket name, as node:net takes one, on Linux',
    { skip: process.platform !== 'linux' },
    async () => {
      const path = `\0underneath-node-test-${String(process.pid)}`;
      const exposures: ExposureEvent[] = [];
      session.on('exposure', (event) => exposures.push(event));
      const server = createServer({ session }, (socket) => {
        resetsAllowed(socket).end('abstract');
      });
      server.listen(path);
      await once(server, 'listening');
      assert.equal(await readAll(connect({ path, session })), 'abstract');
      await server[Symbol.asyncDispose]();
      assert.ok(exposures.some((event) => event.exposure === 'unixSocket'));
    },
  );

  it(
    'serves a Unix socket, and removes its file when closed',
    { skip: process.platform === 'win32' },
    async () => {
      const path = join(tmpdir(), `underneath-node-test-${String(process.pid)}.sock`);
      const server = createServer({ session }, (socket) => resetsAllowed(socket).pipe(socket));
      server.listen(path);
      await once(server, 'listening');
      assert.equal(server.address(), path);
      // A second server on the path fails as node:net fails it, the path
      // as its address.
      const taken = createServer({ session });
      taken.listen(path);
      const [inUse] = (await once(taken, 'error')) as [
        NodeJS.ErrnoException & { address?: string; port?: number },
      ];
      assert.equal(inUse.code, 'EADDRINUSE');
      assert.equal(inUse.address, path);
      assert.equal(inUse.port, -1);
      assert.equal(inUse.message, `listen EADDRINUSE: address already in use ${path}`);
      const socket = connect({ path, session });
      await once(socket, 'connect');
      assert.equal(socket.path, path);
      assert.equal(socket.remoteAddress, undefined);
      socket.end('through a unix socket');
      assert.equal(await readAll(socket), 'through a unix socket');
      await server[Symbol.asyncDispose]();
      const again = connect({ path, session });
      const [error] = (await once(again, 'error')) as [
        NodeJS.ErrnoException & { address?: string },
      ];
      assert.equal(error.code, 'ENOENT');
      assert.equal(error.syscall, 'connect');
      assert.equal(error.address, path);
      assert.equal(error.message, `connect ENOENT ${path}`);
    },
  );
});
