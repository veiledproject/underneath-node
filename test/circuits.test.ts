// The circuits of a scope's connections, and connections beside another:
// `fresh` against `isolation`, and `net.connect({ beside })`, in a test
// session and, where no Tor network is needed, in a real one.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, it } from 'node:test';

import { onion, type Session } from '../src/index.ts';
import { connect, createServer, type Socket } from '../src/net.ts';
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
    first.destroy();
  });
});
