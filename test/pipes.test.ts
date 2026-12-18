// Who may open a named pipe: `listen({ path, admit })` and
// `socket.clientAccount`, on Windows in a real session, and the refusals
// everywhere else.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, it } from 'node:test';

import * as http from '../src/http.ts';
import * as http2 from '../src/http2.ts';
import * as https from '../src/https.ts';
import type { Session } from '../src/index.ts';
import { connect, createServer, type ListenOptions, type Socket } from '../src/net.ts';
import { TestSession } from '../src/testing.ts';
import * as tls from '../src/tls.ts';
import { testSession } from './support.ts';

const windows = process.platform === 'win32';

/** Returns the code of the error a server listening with `options` fails with. */
async function listenError(
  options: ListenOptions,
  session: Session = new TestSession(),
): Promise<string | undefined> {
  const server = createServer({ session });
  server.listen(options);
  const [error] = (await once(server, 'error')) as [NodeJS.ErrnoException];
  await session.close();
  return error.code;
}

describe('a named pipe that admits named accounts', () => {
  /**
   * Connects to `path`, sends a line and returns the first answer, or the
   * error, within ten seconds, so a pipe that never answers fails the test
   * with what happened rather than hang it.
   */
  async function ask(path: string, session: Session): Promise<string> {
    const socket = connect({ path, session });
    try {
      const answered = once(socket, 'data', { signal: AbortSignal.timeout(10_000) });
      socket.write('hello\n');
      const [chunk] = (await answered) as [Buffer];
      return chunk.toString();
    } finally {
      socket.destroy();
    }
  }

  /** Listens on `path` with `options`, answering each client with its account. */
  async function serve(
    session: Session,
    options: ListenOptions,
  ): Promise<ReturnType<typeof createServer>> {
    const server = createServer({ session }, (socket: Socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => {
        socket.write(`account ${socket.clientAccount ?? 'none'}`);
      });
    });
    const listening = once(server, 'listening', { signal: AbortSignal.timeout(10_000) });
    server.listen(options);
    await listening;
    return server;
  }

  it('serves a plain pipe of a real session', { skip: !windows, timeout: 30_000 }, async () => {
    const session = testSession();
    try {
      const path = `\\\\.\\pipe\\underneath-plain-${String(process.pid)}`;
      const server = await serve(session, { path });
      assert.match(await ask(path, session), /^account S-1-\d+(-\d+)+$/);
      server.close();
    } finally {
      await session.close();
    }
  });

  it(
    'takes clients that connect at once, each waiting while the pipe is busy',
    { skip: !windows, timeout: 60_000 },
    async () => {
      const session = testSession();
      try {
        const path = `\\\\.\\pipe\\underneath-busy-${String(process.pid)}`;
        const server = await serve(session, { path });
        // More clients than the server has instances waiting: some find
        // every instance busy, and must wait for the next.
        const answers = await Promise.all(
          Array.from({ length: 32 }, async () => ask(path, session)),
        );
        for (const answer of answers) {
          assert.match(answer, /^account S-1-\d+(-\d+)+$/);
        }
        server.close();
      } finally {
        await session.close();
      }
    },
  );

  it(
    'admits its owner, and gives each client’s account',
    { skip: !windows, timeout: 30_000 },
    async () => {
      const session = testSession();
      try {
        const path = `\\\\.\\pipe\\underneath-admit-${String(process.pid)}`;
        // The built-in Users group: the process's own account is admitted as
        // the pipe's owner whatever the list holds.
        const server = await serve(session, { path, admit: ['S-1-5-32-545'] });
        const first = await ask(path, session);
        assert.match(first, /^account S-1-\d+(-\d+)+$/);
        assert.equal(await ask(path, session), first);
        server.close();
      } finally {
        await session.close();
      }
    },
  );

  it('is for Windows alone', { skip: windows }, async () => {
    const admit = ['S-1-5-32-545'];
    assert.equal(
      await listenError({ path: '/tmp/underneath-admit.sock', admit }),
      'ERR_UNDERNEATH_UNSUPPORTED',
    );
    assert.equal(
      await listenError({ path: '/tmp/underneath-admit.sock', admit }, testSession()),
      'ERR_UNDERNEATH_UNSUPPORTED',
    );
  });

  it('refuses a list that cannot be one, and one without a path', async () => {
    const path = windows ? '\\\\.\\pipe\\underneath-refused' : '/tmp/underneath-refused.sock';
    assert.equal(await listenError({ path, admit: 'S-1-5-18' as never }), 'ERR_INVALID_ARG_TYPE');
    assert.equal(await listenError({ path, admit: [] }), 'ERR_OUT_OF_RANGE');
    assert.equal(await listenError({ path, admit: ['alice'] }), 'ERR_INVALID_ARG_VALUE');
    assert.equal(await listenError({ port: 0, admit: ['S-1-5-18'] }), 'ERR_INVALID_ARG_VALUE');
  });

  it('takes only SIDs in their canonical form, as Windows reads them', async () => {
    const path = windows ? '\\\\.\\pipe\\underneath-sids' : '/tmp/underneath-sids.sock';
    // Elsewhere a list that passes its checks fails as unsupported.
    const passes = windows ? undefined : 'ERR_UNDERNEATH_UNSUPPORTED';
    const subauthorities = (count: number): string => `S-1-5${'-1'.repeat(count)}`;
    for (const sid of [
      'S-1-05-18',
      'S-1-5-018',
      'S-1-5-4294967296',
      'S-1-281474976710656-1',
      'S-1-5',
      subauthorities(16),
      'S-1-5-18-',
      's-1-5-18',
    ]) {
      assert.equal(await listenError({ path, admit: [sid] }), 'ERR_INVALID_ARG_VALUE', sid);
    }
    for (const sid of [
      'S-1-0-0',
      'S-1-5-4294967295',
      'S-1-281474976710655-1',
      subauthorities(15),
    ]) {
      if (passes !== undefined) {
        assert.equal(await listenError({ path, admit: [sid] }), passes, sid);
      }
    }
  });

  it('is taken by every server of Node’s own that the package serves', async () => {
    const servers = {
      http: () => http.createServer({ session: new TestSession() }),
      https: () => https.createServer({ session: new TestSession() }),
      tls: () => tls.createServer({ session: new TestSession() }),
      http2: () => http2.createServer({ session: new TestSession() }),
      http2Secure: () => http2.createSecureServer({ session: new TestSession() }),
    };
    for (const [name, make] of Object.entries(servers)) {
      const server = make();
      const path = windows
        ? `\\\\.\\pipe\\underneath-served-${name}-${String(process.pid)}`
        : `/tmp/underneath-served-${name}.sock`;
      server.listen({ path, admit: ['S-1-5-32-545'] });
      if (windows) {
        await once(server, 'listening');
        server.close();
      } else {
        const [error] = (await once(server, 'error')) as [NodeJS.ErrnoException];
        assert.equal(error.code, 'ERR_UNDERNEATH_UNSUPPORTED', name);
      }
    }
  });

  it('gives no account for a socket that is not a pipe’s client', async () => {
    await using session = new TestSession({
      routes: { 'example.com:80': (socket: Socket) => socket.end() },
    });
    const socket = connect({ host: 'example.com', port: 80, session });
    await once(socket, 'connect');
    assert.equal(socket.clientAccount, undefined);
    socket.destroy();
  });
});
