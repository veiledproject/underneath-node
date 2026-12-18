// The circuits of a scope's connections, and connections beside another:
// `fresh` against `isolation`, and `net.connect({ beside })`, in a test
// session and, where no Tor network is needed, in a real one.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, it } from 'node:test';

import { onion, type Session } from '../src/index.ts';
import { connect, createServer, Socket } from '../src/net.ts';
import { TestSession } from '../src/testing.ts';
import { echoServer, readAll, testSession } from './support.ts';

/** Returns the code of the error `socket` fails with. */
async function codeOf(socket: Socket): Promise<string | undefined> {
  const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
  return error.code;
}

describe('a fresh scope', () => {
  it('gives each connection a circuit of its own, and replaces isolation and is replaced', async () => {
    const key = onion.generateKey();
    await using session = new TestSession();
    const server = createServer({ session }, (socket) => {
      socket.resume().end(socket.remoteAddress);
    });
    server.listen({ port: 80, onion: { key, clientAddresses: 'circuit' } });
    await once(server, 'listening');
    const circuitOf = (scope: Session): Promise<string> =>
      readAll(connect({ host: key.address, port: 80, session: scope }));

    const fresh = session.with({ fresh: true });
    assert.notEqual(await circuitOf(fresh), await circuitOf(fresh));
    const alice = session.with({ isolation: 'alice' });
    assert.equal(await circuitOf(alice), await circuitOf(alice));
    assert.equal(await circuitOf(fresh.with({ isolation: 'alice' })), await circuitOf(alice));
    const again = alice.with({ fresh: true });
    assert.notEqual(await circuitOf(again), await circuitOf(again));
    await server[Symbol.asyncDispose]();
  });

  it('shares no circuit with a scope of a key, whatever the key holds', async () => {
    const key = onion.generateKey();
    await using session = new TestSession();
    const server = createServer({ session }, (socket) => {
      socket.resume().end(socket.remoteAddress);
    });
    server.listen({ port: 80, onion: { key, clientAddresses: 'circuit' } });
    await once(server, 'listening');
    const circuitOf = (scope: Session): Promise<string> =>
      readAll(connect({ host: key.address, port: 80, session: scope }));

    const fresh = await circuitOf(session.with({ fresh: true }));
    assert.notEqual(await circuitOf(session.with({ isolation: '\u0000fresh 1' })), fresh);
    assert.notEqual(await circuitOf(session.with({ isolation: '["fresh","1",0]' })), fresh);
    // An empty key is a key, not the session's own circuits for the host.
    assert.notEqual(await circuitOf(session.with({ isolation: '' })), await circuitOf(session));
    await server[Symbol.asyncDispose]();
  });

  it('is a scope of a real session, which connects as any other', async () => {
    const session = testSession();
    try {
      const { server, port } = await echoServer(session);
      const fresh = session.with({ fresh: true });
      const socket = connect({ host: '127.0.0.1', port, session: fresh });
      socket.end('fresh');
      assert.equal(await readAll(socket), 'fresh');
      await fresh.close();
      server.close();
    } finally {
      await session.close();
    }
  });

  it('refuses isolation with it, and anything but a boolean', async () => {
    await using session = new TestSession();
    assert.throws(() => session.with({ fresh: true, isolation: 'a' }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => session.with({ fresh: 'yes' as never }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
    assert.throws(
      () => session.with({ exit: { ports: Array.from({ length: 65 }, (_, i) => i + 1) } }),
      {
        code: 'ERR_INVALID_ARG_VALUE',
      },
    );
  });
});

describe('a scope of one family', () => {
  it('reaches by name only the exit relay’s addresses of its family', async () => {
    await using session = new TestSession({
      lookups: {
        'dual.example.com': ['192.0.2.1', '2001:db8::1'],
        'four.example.com': ['192.0.2.1'],
      },
      routes: {
        '192.0.2.1:80': (socket: Socket) => socket.resume().end('four'),
        '[2001:db8::1]:80': (socket: Socket) => socket.resume().end('six'),
      },
    });
    const six = session.with({ family: 6 });
    assert.equal(
      await readAll(connect({ host: 'dual.example.com', port: 80, session: six })),
      'six',
    );
    const four = session.with({ family: 4 });
    assert.equal(
      await readAll(connect({ host: 'dual.example.com', port: 80, session: four })),
      'four',
    );
    assert.equal(
      await codeOf(connect({ host: 'four.example.com', port: 80, session: six })),
      'ENOTFOUND',
    );
  });
});

describe('a connection beside another', () => {
  it('goes to an address through the exit relay of a connection through Tor', async () => {
    await using session = new TestSession({
      routes: {
        'ftp.example.com:21': (socket: Socket) => {
          socket.resume().end('control');
        },
        '198.51.100.7:2121': (socket: Socket) => {
          socket.resume().end('data');
        },
      },
    });
    const control = connect({ host: 'ftp.example.com', port: 21, session });
    await once(control, 'connect');
    const data = connect({ host: '198.51.100.7', port: 2121, beside: control });
    assert.equal(await readAll(data), 'data');
    assert.equal(
      await codeOf(connect({ host: '127.0.0.1', port: 2121, beside: control })),
      'ERR_UNDERNEATH_INVALID_ADDRESS',
    );
    control.destroy();
    await once(control, 'close');
    assert.equal(
      await codeOf(connect({ host: '198.51.100.7', port: 2121, beside: control })),
      'EPIPE',
    );
  });

  it('reports the address it was given, in its own family', async () => {
    await using session = new TestSession({
      routes: {
        'ftp.example.com:21': (socket: Socket) => socket.resume(),
        '*:2121': (socket: Socket) => socket.resume().end('data'),
      },
    });
    const control = connect({ host: 'ftp.example.com', port: 21, session });
    await once(control, 'connect');
    const data = connect({ host: '::ffff:198.51.100.7', port: 2121, beside: control });
    await once(data, 'connect');
    assert.equal(data.remoteAddress, '::ffff:198.51.100.7');
    assert.equal(data.remoteFamily, 'IPv6');
    assert.equal(await readAll(data), 'data');
    control.destroy();
  });

  it('fails beside a direct connection, which leaves through no exit relay', async () => {
    for (const make of [() => testSession(), () => new TestSession()]) {
      const session = make();
      try {
        const { server, port } = await echoServer(session);
        const first = connect({ host: '127.0.0.1', port, session });
        await once(first, 'connect');
        assert.equal(
          await codeOf(connect({ host: '127.0.0.1', port, beside: first })),
          'ERR_UNDERNEATH_UNSUPPORTED',
        );
        first.destroy();
        server.close();
      } finally {
        await session.close();
      }
    }
  });

  it('fails beside a socket still connecting, and with a path', async () => {
    await using session = new TestSession({
      routes: { 'ftp.example.com:21': (socket: Socket) => socket.resume() },
      bootstrap: { delay: 50, fails: false },
    });
    const control = connect({ host: 'ftp.example.com', port: 21, session });
    assert.equal(
      await codeOf(connect({ host: '198.51.100.7', port: 2121, beside: control })),
      'ENOTCONN',
    );
    assert.throws(() => connect({ path: '/tmp/x.sock', beside: control } as never), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    control.destroy();
  });

  it('opens no session beside a socket accepted or never connected', async () => {
    // The tests' default session throws as it opens.
    await using session = new TestSession();
    const server = createServer({ session });
    const accepted = once(server, 'connection') as Promise<[Socket]>;
    server.listen({ port: 0, host: '127.0.0.1' });
    await once(server, 'listening');
    const { port } = server.address() as { port: number };
    const client = connect({ host: '127.0.0.1', port, session });
    const [far] = await accepted;
    assert.equal(
      await codeOf(connect({ host: '198.51.100.7', port: 80, beside: far })),
      'ERR_UNDERNEATH_UNSUPPORTED',
    );
    assert.equal(
      await codeOf(connect({ host: '198.51.100.7', port: 80, beside: new Socket() })),
      'ENOTCONN',
    );
    client.destroy();
    far.destroy();
    server.close();
  });

  it('leaves nothing on a socket whose call throws', async () => {
    await using session = new TestSession({
      routes: { 'example.com:80': (socket: Socket) => socket.resume().end('again') },
    });
    const first = connect({ host: 'example.com', port: 80, session });
    await once(first, 'connect');
    const socket = new Socket();
    const aborting = new AbortController();
    let called = false;
    assert.throws(
      () =>
        socket.connect(
          { host: 'example.com', port: 80, beside: first, signal: aborting.signal },
          () => {
            called = true;
          },
        ),
      { code: 'ERR_INVALID_ARG_VALUE' },
    );
    assert.equal(socket.listenerCount('connect'), 0);
    socket.connect({ host: 'example.com', port: 80, session });
    aborting.abort();
    assert.equal(await readAll(socket), 'again');
    assert.equal(called, false);
    first.destroy();
  });

  it('takes an IP address and a socket', async () => {
    await using session = new TestSession();
    const first = connect({ host: 'example.com', port: 80, session });
    first.on('error', () => undefined);
    assert.throws(() => connect({ host: 'example.com', port: 80, beside: first }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => connect({ host: '198.51.100.7', port: 80, beside: {} as never }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
    // An address with a zone, which the addon does not read as one.
    assert.throws(() => connect({ host: 'fe80::1%en0', port: 80, beside: first }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    first.destroy();
  });
});
