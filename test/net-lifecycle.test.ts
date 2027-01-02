// The lifecycle of a socket and a server of underneath/net where it differs
// from a straight run: a reconnect while an older attempt is still out, a
// close while a listener binds, and the arguments `node:net` refuses.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, it } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

import net, { createServer, type ListenOptions, Server, Socket } from '../src/net.ts';
import { TestSession } from '../src/testing.ts';
import { testSession } from './support.ts';

const routes = {
  '*': (socket: Socket) => {
    socket.resume();
  },
};

/** Closes `server` and waits for its callback. */
async function closed(server: Server): Promise<Error | undefined> {
  return new Promise((resolve) => {
    server.close(resolve);
  });
}

describe('a socket that connects again', () => {
  it('takes only the latest attempt when an older one succeeds late', async () => {
    await using slow = new TestSession({ routes, bootstrap: { delay: 70 } });
    await using fast = new TestSession({ routes });
    const socket = new Socket();
    const peers: (string | undefined)[] = [];
    socket.on('connect', () => peers.push(socket.remoteAddress));
    socket.connect({ session: slow, host: 'one.example.com', port: 80 });
    socket.destroy();
    await once(socket, 'close');
    socket.connect({ session: fast, host: 'two.example.com', port: 80 });
    await once(socket, 'connect');
    await wait(140);
    assert.deepEqual(peers, ['two.example.com']);
    assert.equal(socket.destroyed, false);
    assert.equal(socket.remoteAddress, 'two.example.com');
    socket.destroy();
  });

  it('is not destroyed by an older attempt that fails late', async () => {
    await using failing = new TestSession({ routes, bootstrap: { delay: 70, fails: true } });
    await using fast = new TestSession({ routes });
    const socket = new Socket();
    const errors: Error[] = [];
    socket.on('error', (error) => errors.push(error));
    socket.connect({ session: failing, host: 'one.example.com', port: 80 });
    socket.destroy();
    await once(socket, 'close');
    socket.connect({ session: fast, host: 'two.example.com', port: 80 });
    await once(socket, 'connect');
    await wait(140);
    assert.deepEqual(errors, []);
    assert.equal(socket.destroyed, false);
    assert.equal(socket.remoteAddress, 'two.example.com');
    socket.destroy();
  });
});

describe('a server of underneath/net, around its listener', () => {
  it('takes a connection listener alone in its constructor, as net.Server does', async () => {
    await using session = new TestSession();
    const server = new net.Server((socket) => {
      socket.end('ok');
    });
    assert.equal(server.listenerCount('connection'), 1);
    const withOptions = new Server({}, () => undefined);
    assert.equal(withOptions.listenerCount('connection'), 1);
    assert.throws(() => new Server(7 as never), { code: 'ERR_INVALID_ARG_TYPE' });
    const served = new Server({ session }, (socket) => {
      socket.end('ok');
    });
    served.listen(80, '127.0.0.1');
    await once(served, 'listening');
    const client = net.connect({ host: '127.0.0.1', port: 80, session });
    const chunks: Buffer[] = [];
    for await (const chunk of client) {
      chunks.push(chunk as Buffer);
    }
    assert.equal(Buffer.concat(chunks).toString(), 'ok');
    await closed(served);
  });

  it('waits for a listener still binding before it says it is closed, so the port is free', async () => {
    const session = testSession();
    try {
      const first = createServer({ session });
      first.listen(0, '127.0.0.1');
      await once(first, 'listening');
      const { port } = first.address() as { port: number };
      await closed(first);
      const binding = createServer({ session });
      binding.listen(port, '127.0.0.1');
      assert.equal(binding._hasWork(), true);
      assert.equal(await closed(binding), undefined);
      assert.equal(binding._hasWork(), false);
      const again = createServer({ session });
      again.listen(port, '127.0.0.1');
      await once(again, 'listening');
      assert.equal((again.address() as { port: number }).port, port);
      await closed(again);
    } finally {
      await session.close();
    }
  });

  it('emits no connection after close(), however many were accepted before it', async () => {
    const session = testSession();
    const clients: Socket[] = [];
    const accepted: Socket[] = [];
    try {
      let late = 0;
      const server = createServer({ session }, (socket) => {
        accepted.push(socket);
        if (accepted.length > 1) {
          late += 1;
          socket.destroy();
          return;
        }
        // Holds the event loop while the listener accepts the other
        // clients, which then wait to be handed to JavaScript.
        const until = Date.now() + 200;
        while (Date.now() < until) {
          // Busy on purpose.
        }
        server.close();
        socket.destroy();
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as { port: number };
      for (let made = 0; made < 20; made += 1) {
        const client = net.connect({ session, host: '127.0.0.1', port });
        client.on('error', () => undefined);
        clients.push(client);
      }
      await once(server, 'close');
      await wait(100);
      assert.equal(late, 0);
      assert.equal(accepted.length, 1);
    } finally {
      for (const socket of [...clients, ...accepted]) {
        socket.destroy();
      }
      await session.close();
    }
  });

  it('closes, and says so, with a signal that has already aborted', async () => {
    await using session = new TestSession();
    const server = createServer({ session });
    const closing = once(server, 'close');
    server.listen({ port: 0, host: '127.0.0.1', signal: AbortSignal.abort() });
    await closing;
    assert.equal(server.listening, false);
    assert.equal(server._hasWork(), false);
  });

  it('emits close when closed while not running, and calls back with the error', async () => {
    const server = new Server();
    const events: string[] = [];
    server.on('close', () => events.push('close'));
    const error = await closed(server);
    assert.equal((error as NodeJS.ErrnoException | undefined)?.code, 'ERR_SERVER_NOT_RUNNING');
    assert.deepEqual(events, ['close']);
  });

  it('refuses a descriptor, a handle and options with nowhere to listen', async () => {
    await using session = new TestSession();
    const server = createServer({ session });
    const forms: unknown[] = [
      { fd: 5 },
      { handle: {} },
      { _handle: {} },
      {},
      { host: '127.0.0.1' },
    ];
    for (const form of forms) {
      assert.throws(() => server.listen(form as ListenOptions), {
        code: 'ERR_INVALID_ARG_VALUE',
      });
    }
    assert.equal(server._hasWork(), false);
  });

  it('gives both ends of a dropped connection, as node:net does', async () => {
    await using session = new TestSession();
    const server = createServer({ session });
    server.maxConnections = 0;
    server.listen(80, '127.0.0.1');
    await once(server, 'listening');
    const client = net.connect({ host: '127.0.0.1', port: 80, session });
    client.resume();
    const [data] = (await once(server, 'drop')) as [Record<string, unknown>];
    assert.equal(data['localAddress'], '127.0.0.1');
    assert.equal(data['localPort'], 80);
    assert.equal(data['localFamily'], 'IPv4');
    assert.equal(data['remoteAddress'], '127.0.0.1');
    assert.equal(data['remoteFamily'], 'IPv4');
    assert.equal(typeof data['remotePort'], 'number');
    await once(client, 'close');
    await closed(server);
  });
});
