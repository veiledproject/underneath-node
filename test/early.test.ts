// Connections with `early`: what is written before `'connect'` leaves with
// the request to connect. In a test session, whose connections through an
// exit relay are confirmed late, and in a real one on this machine, where
// they are made before they are returned.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, it } from 'node:test';
import { createServer as createTlsServer } from 'node:tls';

import { connect, Socket } from '../src/net.ts';
import { TestSession } from '../src/testing.ts';
import * as tls from '../src/tls.ts';
import { selfSigned } from './certificate.ts';
import { echoServer, readAll, testSession } from './support.ts';

const HOST = 'example.com';

/** Records the order of `socket`'s events and of its writes' callbacks. */
function record(socket: Socket): string[] {
  const seen: string[] = [];
  for (const event of ['lookup', 'connect', 'ready', 'finish', 'error', 'close']) {
    socket.on(event, () => seen.push(event));
  }
  return seen;
}

describe('an early connection', () => {
  it('takes writes before it is confirmed, and emits connect once it is', async () => {
    let arrived = '';
    await using session = new TestSession({
      routes: {
        [`${HOST}:80`]: (socket: Socket) => {
          socket.on('data', (data: Buffer) => {
            arrived += data.toString();
            if (arrived === 'onetwo') {
              socket.end('answer');
            }
          });
        },
      },
    });
    session.failNext({ kind: 'latency', ms: 50 });
    const socket = connect({ host: HOST, port: 80, session, early: true });
    const seen = record(socket);
    socket.write('one', () => seen.push('one'));
    socket.write('two', () => seen.push('two'));
    assert.equal(socket.connecting, true);
    assert.equal(await readAll(socket), 'answer');
    assert.equal(arrived, 'onetwo');
    assert.deepEqual(seen.slice(0, 5), ['one', 'two', 'lookup', 'connect', 'ready']);
    assert.equal(socket.bytesWritten, 6);
  });

  it('leaves writes waiting for connect without the option', async () => {
    await using session = new TestSession({
      routes: { [`${HOST}:80`]: (socket: Socket) => socket.pipe(socket) },
    });
    session.failNext({ kind: 'latency', ms: 20 });
    const socket = connect({ host: HOST, port: 80, session });
    const seen = record(socket);
    socket.write('one', () => {
      seen.push('one');
      socket.destroy();
    });
    await once(socket, 'close');
    assert.deepEqual(seen, ['lookup', 'connect', 'ready', 'one', 'close']);
  });

  it('fails with the error of connecting after its writes were taken', async () => {
    await using session = new TestSession();
    session.failNext({ kind: 'timeout', after: 20 });
    const socket = connect({ host: HOST, port: 80, session, early: true });
    const seen = record(socket);
    // `finish` waits for the connection, so it never says that data went
    // to one that was not made.
    socket.end('lost');
    const closed = new Promise((resolve) => socket.once('close', resolve));
    const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ETIMEDOUT');
    assert.equal(error.syscall, 'connect');
    await closed;
    assert.deepEqual(seen, ['error', 'close']);
  });

  it('gives a write that waits the error of connecting', async () => {
    await using session = new TestSession();
    session.failNext({ kind: 'refused' });
    const socket = connect({ host: '198.51.100.7', port: 80, session, early: true });
    // More than the stream takes ahead, so the second write is waiting.
    socket.write(Buffer.alloc(200 * 1024));
    const written = new Promise<NodeJS.ErrnoException | null | undefined>((resolve) => {
      socket.write('more', resolve);
    });
    const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ECONNREFUSED');
    assert.equal(error.syscall, 'connect');
    assert.equal((await written)?.code, 'ECONNREFUSED');
  });

  it('fails before the exit relay is asked as any connection does', async () => {
    await using session = new TestSession({ bootstrap: { fails: true } });
    const socket = connect({ host: HOST, port: 80, session, early: true });
    socket.write('lost');
    const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ERR_UNDERNEATH_TOR_UNREACHABLE');
  });

  it('ends when destroyed before it is confirmed, and connects again', async () => {
    let served = 0;
    await using session = new TestSession({
      routes: {
        [`${HOST}:80`]: (socket: Socket) => {
          served += 1;
          socket.resume().end('again');
        },
      },
    });
    session.failNext({ kind: 'latency', ms: 30 });
    const socket = connect({ host: HOST, port: 80, session, early: true });
    const seen = record(socket);
    await new Promise<void>((resolve) => {
      socket.write('dropped', () => {
        resolve();
      });
    });
    socket.destroy();
    await once(socket, 'close');
    assert.deepEqual(seen, ['close']);
    socket.connect({ host: HOST, port: 80, session, early: true });
    assert.equal(await readAll(socket), 'again');
    assert.equal(seen.includes('error'), false);
    assert.ok(served >= 1);
  });

  it('connects directly as any connection, in a test session and a real one', async () => {
    for (const make of [() => testSession(), () => new TestSession()]) {
      const session = make();
      try {
        const { server, port } = await echoServer(session);
        const socket = connect({ host: '127.0.0.1', port, session, early: true });
        socket.end('direct');
        assert.equal(await readAll(socket), 'direct');
        server.close();
        await once(server, 'close');
        const refused = connect({ host: '127.0.0.1', port, session, early: true });
        refused.write('lost');
        const [error] = (await once(refused, 'error')) as [NodeJS.ErrnoException];
        assert.equal(error.code, 'ECONNREFUSED');
        assert.equal(error.syscall, 'connect');
      } finally {
        await session.close();
      }
    }
  });

  it('takes a boolean', () => {
    assert.throws(() => connect({ host: HOST, port: 80, early: 1 as never }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
  });

  it('carries a TLS handshake', async () => {
    const { key, cert } = selfSigned();
    const server = createTlsServer({ key, cert }, (socket) => {
      socket.end('secure');
    });
    await using session = new TestSession({ routes: { 'secure.example.com:443': server } });
    session.failNext({ kind: 'latency', ms: 30 });
    const socket = tls.connect({
      host: 'secure.example.com',
      port: 443,
      session,
      early: true,
      rejectUnauthorized: false,
    });
    assert.equal(await readAll(socket as unknown as Socket), 'secure');

    session.failNext({ kind: 'refused' });
    const failing = tls.connect({ host: 'secure.example.com', port: 443, session, early: true });
    const [error] = (await once(failing, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ECONNREFUSED');
  });
});
