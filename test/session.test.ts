import assert from 'node:assert/strict';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { binding, type NativeSessionOptions } from '../src/binding.ts';
import { defaultSession, onion, Session } from '../src/index.ts';
import { MemorySession } from '../src/memory.ts';
import { connect } from '../src/net.ts';
import { openWith } from '../src/session.ts';
import { TestSession } from '../src/testing.ts';
import { echoServer, hostsFile, testSession, until } from './support.ts';

describe('a session', () => {
  it('folds its name to lower case, as it keeps its state under it', async () => {
    await using session = testSession({ name: 'Underneath-Node-Test-Fold' });
    assert.equal(session.name, 'underneath-node-test-fold');
    await using test = new TestSession({ name: 'MyApp' });
    assert.equal(test.name, 'myapp');
  });

  it('starts nothing until it is used', async () => {
    const session = testSession();
    assert.equal(session.started, false);
    assert.equal(session.closed, false);
    await session.close();
    assert.equal(session.closed, true);
    // Closing again does nothing.
    await session.close();
    session.closeSync();
  });

  it('closes through await using', async () => {
    let kept: Session | undefined;
    {
      await using session = testSession();
      kept = session;
      await echoServer(session).then(({ server }) => server[Symbol.asyncDispose]());
    }
    assert.equal(kept.closed, true);
  });

  it('shares one session among the sessions of one name, and refuses other options for it', async () => {
    const first = testSession();
    const second = new Session({ name: first.name, persist: false, hostsFile });
    const { server, port } = await echoServer(first);
    // The second handle connects through the session the first opened.
    const socket = connect({ port, host: '127.0.0.1', session: second });
    await once(socket, 'connect');
    socket.destroy();
    const other = new Session({ name: first.name, persist: false, strict: true });
    const failing = connect({ port, host: '127.0.0.1', session: other });
    const [error] = (await once(failing, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ERR_UNDERNEATH_SESSION_CONFLICT');
    await server[Symbol.asyncDispose]();
    await first.close();
    // The session stays open while the second handle is: closing the first
    // did not close it for the second.
    const { server: again } = await echoServer(second);
    await again[Symbol.asyncDispose]();
    await second.close();
  });

  it('refuses options it cannot use, with Node’s codes', () => {
    assert.throws(() => new Session({ name: '' }), { code: 'ERR_INVALID_ARG_VALUE' });
    assert.throws(() => new Session({ persist: 'sometimes' as unknown as boolean }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => new Session({ refuse: ['everything' as 'loopback'] }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => new Session({ strict: 'yes' as unknown as boolean }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
    assert.throws(() => new Session({ bridges: [1 as unknown as string] }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
    assert.throws(() => new Session({ transports: [{ path: '/bin/x' } as never] }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
  });

  it('fails on first use with ERR_INVALID_ARG_VALUE for a bridge line that cannot be used', async () => {
    const session = testSession({ bridges: ['not a bridge'] });
    const socket = connect({ port: 1, host: '127.0.0.1', session });
    const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ERR_INVALID_ARG_VALUE');
    assert.match(error.message, /bridge/);
  });

  it('has a default session, named default, that the modules use', () => {
    assert.ok(defaultSession instanceof Session);
    assert.equal(defaultSession.name, 'default');
  });

  it('emits its events as an EventEmitter with Node’s names', async () => {
    await using session = testSession();
    const seen: string[] = [];
    session.on('exposure', ({ exposure }) => seen.push(exposure));
    const { server, port } = await echoServer(session);
    const socket = connect({ port, host: '127.0.0.1', session });
    await once(socket, 'connect');
    socket.destroy();
    await until(() => seen.includes('loopback'));
    assert.ok(seen.includes('loopback'), `saw ${JSON.stringify(seen)}`);
    await server[Symbol.asyncDispose]();
  });
});

describe('onion keys', () => {
  it('show their address and never their secret', () => {
    const key = onion.generateKey();
    assert.match(key.address, /^[a-z2-7]{56}\.onion$/);
    assert.deepEqual(JSON.parse(JSON.stringify(key)), { address: key.address });
    assert.equal(
      (key as unknown as Record<symbol, () => string>)[
        Symbol.for('nodejs.util.inspect.custom')
      ]?.(),
      `OnionKey { address: '${key.address}' }`,
    );
    assert.deepEqual(Object.keys(key), ['address']);
  });

  it('fail to read from a folder that does not exist', () => {
    assert.throws(() => onion.readKey('/nonexistent/underneath-node-test'), {
      code: 'ENOENT',
    });
    assert.throws(() => onion.readKey(7 as unknown as string), { code: 'ERR_INVALID_ARG_TYPE' });
  });
});

describe('the further options and calls of the core', () => {
  it('refuses folders that are not full paths and identities of the wrong size', () => {
    assert.throws(() => new Session({ stateDir: 'relative/state' }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => new Session({ workDir: 'relative/work' }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => new Session({ identity: new Uint8Array(15) }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => new Session({ identity: new Uint8Array(1025) }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => new Session({ identity: 'a secret' as unknown as Uint8Array }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
  });

  it('opens with a state folder and an identity of its own', async () => {
    await using session = testSession({
      stateDir: join(tmpdir(), `underneath-node-state-${String(process.pid)}`),
      identity: Buffer.alloc(32, 7),
    });
    const { server, port } = await echoServer(session);
    const socket = connect({ port, host: '127.0.0.1', session });
    await once(socket, 'connect');
    socket.destroy();
    await server[Symbol.asyncDispose]();
  });

  it('suspends, resumes and hears of a network change, doing nothing before it connects', async () => {
    const session = testSession();
    session.suspend();
    session.resume();
    session.networkChanged();
    await session.reconnect();
    // Opened, but not connected to the Tor network: still nothing to do.
    const { server } = await echoServer(session);
    await session.reconnect();
    assert.equal(session.started, false);
    await server[Symbol.asyncDispose]();
    await session.close();
    assert.throws(
      () => {
        session.suspend();
      },
      { code: 'ERR_UNDERNEATH_CLOSED' },
    );
    await assert.rejects(session.reconnect(), { code: 'ERR_UNDERNEATH_CLOSED' });
  });
});

describe('metrics()', () => {
  const none = {
    condition: 'notStarted',
    relayConnections: 0,
    relayRoundTrip: null,
    circuitsReady: 0,
    circuitsBuilding: 0,
    circuitsBuilt: 0,
    circuitsFailed: 0,
    circuitBuildTime: null,
    connectionsOpened: 0,
    connectionsFailed: 0,
    connectionsRetried: 0,
    connectTime: null,
    onionConnectionsOpened: 0,
    onionConnectionsFailed: 0,
    onionConnectionsRetried: 0,
    onionConnectTime: null,
    bytesReceived: 0,
    bytesSent: 0,
  };

  it('gives every figure before the session has opened, once it has, and after it closes', async () => {
    const session = testSession();
    assert.deepEqual(session.metrics(), none);
    // Opens the addon's session, and connects outside Tor, which counts nowhere.
    const { server, port } = await echoServer(session);
    const socket = connect({ port, host: '127.0.0.1', session });
    await once(socket, 'connect');
    socket.destroy();
    const scope = session.with({ strict: true });
    assert.deepEqual(session.metrics(), none);
    assert.deepEqual(scope.metrics(), none);
    assert.equal(session.started, false);
    await scope.close();
    await server[Symbol.asyncDispose]();
    await session.close();
    assert.deepEqual(session.metrics(), none);
  });
});

describe('an onion key’s secret', () => {
  it('exports as 64 bytes and imports to the same address, and the import clears what it was given', () => {
    const key = onion.generateKey();
    const secret = key.export();
    assert.equal(secret.length, 64);
    const given = Buffer.from(secret);
    const again = onion.importKey(given);
    assert.equal(again.address, key.address);
    assert.ok(given.every((byte) => byte === 0));
    secret.fill(0);
  });

  it('imports a 32-byte seed, and refuses any other length', () => {
    const seeded = onion.importKey(Buffer.alloc(32, 9));
    assert.match(seeded.address, /^[a-z2-7]{56}\.onion$/);
    assert.equal(onion.importKey(Buffer.alloc(32, 9)).address, seeded.address);
    assert.throws(() => onion.importKey(Buffer.alloc(31)), { code: 'ERR_INVALID_ARG_VALUE' });
  });
});

describe('what a session keeps of its options', () => {
  it('copies them, so later changes to what was passed do not reach it', async () => {
    const refuse: ('loopback' | 'unixSocket')[] = ['loopback'];
    const identity = new Uint8Array(32).fill(7);
    const session = testSession({ refuse, identity });
    refuse.length = 0;
    identity.fill(0);
    const socket = connect({ host: '127.0.0.1', port: 9, session });
    const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ERR_UNDERNEATH_REFUSED');
    await session.close();
  });

  it('never shows a secret given as text by mistake in an error', () => {
    const secret = 'a-secret-that-must-never-be-shown-in-a-log';
    for (const call of [
      () => onion.importKey(secret as never),
      () => onion.importClientKey('example.onion', secret as never),
      () => new Session({ identity: secret as never }),
    ]) {
      assert.throws(call, (error: Error) => {
        assert.equal((error as NodeJS.ErrnoException).code, 'ERR_INVALID_ARG_TYPE');
        assert.ok(!error.message.includes('secret-that'), error.message);
        assert.match(error.message, /type string \(42 characters\)/);
        return true;
      });
    }
    assert.throws(() => onion.importKey(Object.create(null) as never), {
      message: /an instance of Object/,
    });
  });

  it('waits for the same close when closed twice', async () => {
    const session = testSession();
    const { server } = await echoServer(session);
    await server[Symbol.asyncDispose]();
    const first = session.close();
    const second = session.close();
    assert.equal(first, second);
    await first;
  });
});

describe('a scope', () => {
  it('lives on when its session closes before the scope is used', async () => {
    const session = testSession();
    const scope = session.with({ isolation: 'later' });
    await session.close();
    assert.equal(scope.closed, false);
    const { server, port } = await echoServer(scope);
    const socket = connect({ host: '127.0.0.1', port, session: scope });
    await once(socket, 'connect');
    socket.destroy();
    await server[Symbol.asyncDispose]();
    await scope.close();
  });

  it('sends no request on its pooled connections once it is closed', async () => {
    const http = await import('../src/http.ts');
    const session = testSession();
    const scope = session.with({ isolation: 'pooled' });
    const server = http.createServer({ session }, (_req, res) => res.end('pooled'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as import('node:net').AddressInfo;
    const seen: string[] = [];
    server.on('request', (req: import('node:http').IncomingMessage) => seen.push(req.url ?? ''));
    const first = http.get({ host: '127.0.0.1', port, path: '/first', session: scope });
    const [response] = (await once(first, 'response')) as [import('node:http').IncomingMessage];
    response.resume();
    await once(response, 'end');
    await scope.close();
    const second = http.get({ host: '127.0.0.1', port, path: '/second', session: scope });
    const [error] = (await once(second, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ERR_UNDERNEATH_CLOSED');
    assert.deepEqual(seen, ['/first']);
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    await session.close();
  });

  it('takes one exit rule, and keeps the one it was made from', async () => {
    const session = testSession();
    assert.throws(() => session.with({ exit: { keep: true, share: true } }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => session.with({ exit: { keep: true, ports: [21] } }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    const keeping = session.with({ exit: { keep: true } });
    assert.throws(() => keeping.with({ exit: { share: true } }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    const nested = keeping.with({ isolation: 'nested', exit: { keep: true } });
    await nested.close();
    await keeping.close();
    await session.close();
  });
});

describe('sessions of one name', () => {
  it('open together only with the same names and client keys, which the first gives', async () => {
    const name = `underneath-node-test-given-${String(process.pid)}`;
    const base = { name, persist: false, hostsFile: false } as const;
    const first = new Session({ ...base, hosts: { 'nas.example.com': ['127.0.0.1'] } });
    // Opening needs no network: a call that changes the session opens it.
    first.setHost('first.example.com', ['127.0.0.1']);
    const same = new Session({ ...base, hosts: { 'NAS.example.com.': ['127.0.0.1'] } });
    same.setHost('other.example.com', ['127.0.0.2']);
    const other = new Session({ ...base, hosts: { 'nas.example.com': ['127.0.0.9'] } });
    assert.throws(
      () => {
        other.setHost('x.example.com', ['127.0.0.3']);
      },
      { code: 'ERR_UNDERNEATH_SESSION_CONFLICT' },
    );
    await same.close();
    await first.close();
  });

  it('differ when a name’s addresses come in another order', async () => {
    const name = `underneath-node-test-order-${String(process.pid)}`;
    const base = { name, persist: false, hostsFile: false } as const;
    const first = new Session({
      ...base,
      hosts: { 'nas.example.com': ['127.0.0.1', '127.0.0.2'] },
    });
    first.setHost('first.example.com', ['127.0.0.1']);
    const reversed = new Session({
      ...base,
      hosts: { 'nas.example.com': ['127.0.0.2', '127.0.0.1'] },
    });
    assert.throws(
      () => {
        reversed.setHost('x.example.com', ['127.0.0.3']);
      },
      { code: 'ERR_UNDERNEATH_SESSION_CONFLICT' },
    );
    await first.close();
  });

  it('get their names before any other handle can open the session', () => {
    // The addon gives a new session its names before it is in the
    // registry: one it cannot give leaves no session of the name behind.
    const name = `underneath-node-test-hosts-${String(process.pid)}`;
    const options: NativeSessionOptions = {
      name,
      persist: 'nothing',
      strict: false,
      refuse: [],
      noHostsFile: true,
      reach: { mode: 'direct', bridges: [], relays: true, direct: true, fetch: true },
      bridgeLookup: 'system',
      transports: [],
    };
    const { NativeSession } = binding();
    assert.throws(
      () =>
        NativeSession.open({
          ...options,
          hosts: [{ name: 'not a host name', addresses: ['127.0.0.1'] }],
          given: 'first',
        }),
      (error: Error) => error.message.startsWith('ERR_UNDERNEATH_INVALID_CONFIG'),
    );
    assert.throws(
      () =>
        NativeSession.open({
          ...options,
          hosts: [{ name: 'nas.example.com', addresses: ['not an address'] }],
          given: 'first',
        }),
      (error: Error) => error.message.startsWith('ERR_INVALID_ARG_VALUE'),
    );
    // Neither failure left a session: one with other names opens.
    const opened = NativeSession.open({
      ...options,
      hosts: [{ name: 'nas.example.com', addresses: ['127.0.0.1'] }],
      given: 'second',
    });
    opened.closeSync();
  });
});

describe('pluggable transports', () => {
  it('take the arguments their program is started with, and check them', () => {
    const transport = {
      path: '/usr/bin/obfs4proxy',
      protocols: ['obfs4'],
      args: ['-enableLogging'],
    };
    new Session({ name: 'transport-args', persist: false, transports: [transport] });
    assert.throws(
      () =>
        new Session({
          name: 'transport-args',
          transports: [{ ...transport, args: [7] as never }],
        }),
      { code: 'ERR_INVALID_ARG_VALUE' },
    );
  });

  it('keep their arguments, copied, until the session opens', () => {
    const args = ['-enableLogging'];
    const session = new Session({
      name: 'transport-args-kept',
      persist: false,
      transports: [{ path: '/usr/bin/obfs4proxy', protocols: ['obfs4'], args }],
    });
    let seen: NativeSessionOptions | undefined;
    openWith(session, (given, keys) => {
      seen = given;
      return new MemorySession().open(given, keys);
    });
    args[0] = '-changed';
    args.push('-more');
    session.setHost('nas.example.com', ['127.0.0.1']);
    assert.deepEqual(seen?.transports, [
      { path: '/usr/bin/obfs4proxy', protocols: ['obfs4'], args: ['-enableLogging'] },
    ]);
    session.closeSync();
  });
});
