// Who may open a named pipe: `listen({ path, admit })` and
// `socket.clientAccount`, on Windows in a real session, and the refusals
// everywhere else.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { describe, it } from 'node:test';

import type { Session } from '../src/index.ts';
import { connect, createServer, type ListenOptions, type Socket } from '../src/net.ts';
import { TestSession } from '../src/testing.ts';
import { readAll, testSession } from './support.ts';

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
  it('admits its owner, and gives each client’s account', { skip: !windows }, async () => {
    const session = testSession();
    try {
      const path = `\\\\.\\pipe\\underneath-admit-${String(process.pid)}`;
      const accounts: (string | undefined)[] = [];
      const server = createServer({ session }, (socket: Socket) => {
        accounts.push(socket.clientAccount);
        socket.resume().end('admitted');
      });
      // The built-in Users group: the process's own account is admitted as
      // the pipe's owner whatever the list holds.
      server.listen({ path, admit: ['S-1-5-32-545'] });
      await once(server, 'listening');
      assert.equal(await readAll(connect({ path, session })), 'admitted');
      assert.equal(await readAll(connect({ path, session })), 'admitted');
      assert.equal(accounts.length, 2);
      for (const account of accounts) {
        assert.match(account ?? '', /^S-1-\d+(-\d+)+$/);
      }
      server.close();
    } finally {
      await session.close();
    }
  });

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
