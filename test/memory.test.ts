// The test session's handle, held to the core where the core's rules are
// read from its source: names and destinations, listeners and datagram
// sockets, lookups and their sources, events, the end of the session, and
// onion services. Each case is one where the handle in memory once did
// otherwise.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';

import { binding, type NativeEvent, type NativeSessionOptions } from '../src/binding.ts';
import { connect } from '../src/net.ts';
import {
  isDestination,
  isHostName,
  MemorySession,
  onionService,
  pathExposure,
} from '../src/memory.ts';
import { TestSession } from '../src/testing.ts';

const options: NativeSessionOptions = {
  name: 'memory-test',
  persist: 'nothing',
  strict: false,
  refuse: [],
  noHostsFile: false,
  reach: { mode: 'direct', bridges: [], relays: true, direct: true, fetch: true },
  bridgeLookup: 'system',
  transports: [],
};

/** Opens a handle in memory, with the events it hears. */
function opened(lookups: Record<string, string[]> = {}): {
  session: MemorySession;
  events: NativeEvent[];
} {
  const session = new MemorySession().open(options);
  for (const [name, addresses] of Object.entries(lookups)) {
    session.lookupsOf(name, addresses);
  }
  const events: NativeEvent[] = [];
  session.subscribe((event) => events.push(event));
  return { session, events };
}

/** Returns the code a promise rejects with. */
async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as Error).message.split('\u001f')[0] ?? '';
  }
  return 'resolved';
}

// Under the lock the tests may not write files, so those that do are skipped.
const permission = (process as { permission?: { has(scope: string): boolean } }).permission;
const writable = permission?.has('fs.write') ?? true;

const VALID_ONION = 'aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion';

describe('the test session’s handle', () => {
  it('takes a session name and host names by the core’s rules', async () => {
    assert.throws(
      () => new MemorySession().open({ ...options, name: 'bad/name' }),
      /INVALID_CONFIG/,
    );
    assert.throws(() => new MemorySession().open({ ...options, name: 'con' }), /INVALID_CONFIG/);
    const { session } = opened();
    assert.throws(() => {
      session.setHost('127.1', ['127.0.0.1']);
    }, /INVALID_CONFIG/);
    session.setHost('-ok.test', ['127.0.0.1']);
    assert.ok(isHostName('-ok.test') && isHostName('a_b.example') && !isHostName('bad..name'));
    assert.ok(!isHostName('192.168.1.300') && !isHostName('0x7f.1') && !isHostName('xn--é.com'));
    await session.close();
  });

  it('refuses what is no destination, as the core does before it routes', async () => {
    const { session } = opened();
    session.route('*', () => undefined);
    for (const host of [
      'bad..name',
      '0.0.0.0',
      '224.0.0.251',
      '255.255.255.255',
      '2002:a00:1::1',
    ]) {
      assert.equal(await codeOf(session.connect(host, 80)), 'EINVAL', host);
    }
    assert.ok(isDestination('2002:c000:201::1') && !isDestination('64:ff9b:1::1'));
    assert.ok(!isDestination('2001:0:c000:201::f5ff:fffe') && isDestination('fd00::5efe:a00:1'));
    assert.ok(!isDestination('2001:db8::5efe:a00:1') && !isDestination('::ffff:0:a00:1'));
    await session.close();
  });

  it('refuses to listen on every interface or a public address as unsupported, after the gate', async () => {
    const { session, events } = opened({ 'web.internal': ['192.0.2.1', '127.0.0.1'] });
    assert.equal(await codeOf(session.listen('0.0.0.0', 80)), 'ERR_UNDERNEATH_UNSUPPORTED');
    assert.equal(await codeOf(session.listen('192.0.2.1', 80)), 'ERR_UNDERNEATH_UNSUPPORTED');
    assert.equal(
      await codeOf(session.listen('unknown.example.com', 80)),
      'ERR_UNDERNEATH_UNSUPPORTED',
    );
    // A name's addresses are tried in turn.
    const listener = await session.listen('web.internal', 8080);
    assert.equal(listener.address.address, '127.0.0.1');
    // The gate reports the address before the bind finds it taken.
    await turn();
    events.length = 0;
    assert.equal(await codeOf(session.listen('127.0.0.1', 8080)), 'EADDRINUSE');
    await turn();
    assert.deepEqual(events, [{ kind: 'exposure', exposure: 'loopback', to: '127.0.0.1:8080' }]);
    await listener.close();
    await session.close();
  });

  it('binds a datagram socket to the first of a name’s addresses that can be bound', async () => {
    const { session } = opened({ 'printer.internal': ['192.0.2.1', '127.0.0.1'] });
    const socket = await session.bindUdp('printer.internal', 0, 4);
    assert.equal(socket.address.address, '127.0.0.1');
    socket.close();
    await session.close();
  });

  it('reports at most 256 new datagram hosts at once', async () => {
    const { session, events } = opened();
    const socket = await session.bindUdp('127.0.0.1', 0, 4);
    for (let host = 0; host < 300; host += 1) {
      await socket.send(Buffer.from('x'), `10.0.${String(host >> 8)}.${String(host & 255)}`, 9);
    }
    await turn();
    const reported = events.filter(
      (event) => event.kind === 'exposure' && event.to?.startsWith('10.') === true,
    );
    assert.equal(reported.length, 256);
    socket.close();
    await session.close();
  });

  it('gives no port, rather than searching for ever, once every one is taken', async () => {
    const { session } = opened();
    const taken = [];
    for (let port = 49152; port <= 65535; port += 1) {
      taken.push(await session.bindUdp('127.0.0.1', port, 4));
    }
    assert.equal(await codeOf(session.bindUdp('127.0.0.1', 0, 4)), 'EADDRINUSE');
    for (const socket of taken) {
      socket.close();
    }
    await session.close();
  });

  it('reports the address of a connection through Tor to an address, and none for a name', async () => {
    await using session = new TestSession({
      routes: {
        '192.0.2.5:80': (socket) => socket.end(),
        'api.example.com:80': (socket) => socket.end(),
      },
    });
    const byAddress = connect({ host: '192.0.2.5', port: 80, session });
    await once(byAddress, 'connect');
    assert.equal(byAddress.remoteAddress, '192.0.2.5');
    assert.equal(byAddress.remoteFamily, 'IPv4');
    byAddress.destroy();
    const byName = connect({ host: 'api.example.com', port: 80, session });
    await once(byName, 'connect');
    assert.equal(byName.remoteFamily, undefined);
    byName.destroy();
  });

  it('keeps the address book apart from the hosts file and the exit relay', async () => {
    const { session } = opened({ 'four.test': ['127.0.0.1'], 'api.example.com': ['192.0.2.1'] });
    session.setHost('four.test', ['127.0.0.2']);
    assert.deepEqual(await session.lookup('four.test'), ['127.0.0.2']);
    session.deleteHost('four.test');
    assert.deepEqual(await session.lookup('four.test'), ['127.0.0.1']);
    const scope = session.derive({
      fresh: false,
      refuse: [],
      strict: false,
      noHostsFile: true,
      shareExit: false,
      keepExit: false,
    });
    assert.equal(await codeOf(scope.lookup('four.test')), 'ERR_UNDERNEATH_LOCAL_NAME');
    assert.deepEqual(await scope.lookup('api.example.com'), ['192.0.2.1']);
    scope.closeSync();
    await session.close();
  });

  it('answers what only the exit relay knows once the client starts, and local addresses never through it', async () => {
    const { session } = opened({ 'api.example.com': ['192.0.2.1'], '*': ['192.0.2.7'] });
    session.bootstrap = { delay: 0, fails: true, notReached: {} };
    assert.equal(await codeOf(session.lookup('api.example.com')), 'ERR_UNDERNEATH_TOR_UNREACHABLE');
    assert.equal(await codeOf(session.lookupAddr('100.64.0.1')), 'ENOTFOUND');
    assert.equal(await codeOf(session.lookupAddr('10.1.2.3')), 'ENOTFOUND');
    session.bootstrap = { delay: 0, fails: false, notReached: {} };
    // The wildcard answers names; no address is named `*`.
    assert.equal(await codeOf(session.lookupAddr('192.0.2.7')), 'ENOTFOUND');
    assert.deepEqual(await session.lookupAddr('192.0.2.1'), ['api.example.com']);
    await session.close();
  });

  it('tells a scope that started the client of its start, and a closed handle nothing', async () => {
    await using session = new TestSession();
    const scope = session.with({ isolation: 'a' });
    const heard: string[] = [];
    scope.on('starting', () => heard.push('scope starting'));
    scope.on('ready', () => heard.push('scope ready'));
    session.on('ready', () => heard.push('session ready'));
    await scope.ready();
    await turn();
    assert.deepEqual(heard.sort(), ['scope ready', 'scope starting', 'session ready']);
    const exposures: string[] = [];
    session.on('exposure', ({ to }) => exposures.push(to));
    const child = session.with({});
    await child.ready();
    await session.close();
    const server = (await import('../src/net.ts')).createServer({ session: child });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await turn();
    assert.deepEqual(exposures, []);
    server.close();
    await child.close();
    await scope.close();
  });

  it('ends what runs through Tor with the session, and leaves direct connections running', async () => {
    const { session } = opened();
    session.route('192.0.2.5:80', () => undefined);
    session.route('127.0.0.1:80', () => undefined);
    const throughTor = await session.connect('192.0.2.5', 80);
    const direct = await session.connect('127.0.0.1', 80);
    const ended: (Buffer | null)[] = [];
    throughTor.start((_, chunk) => ended.push(chunk));
    throughTor.want();
    await session.close();
    await turn();
    await turn();
    assert.deepEqual(ended, [null]);
    await direct.write(Buffer.from('still open'));
    direct.destroy();
    throughTor.destroy();
  });

  it('ends a start in progress with the last handle, not with the handle that began it', async () => {
    const scope = {
      fresh: false,
      refuse: [],
      strict: false,
      noHostsFile: false,
      shareExit: false,
      keepExit: false,
    };
    const kept = opened().session;
    kept.bootstrap = { delay: 20, fails: false, notReached: {} };
    const other = kept.derive(scope);
    const starting = other.start();
    other.closeSync();
    await starting;
    await kept.close();
    const ending = opened().session;
    ending.bootstrap = { delay: 20, fails: false, notReached: {} };
    const last = ending.derive(scope);
    const waiting = last.start();
    ending.closeSync();
    last.closeSync();
    assert.equal(await codeOf(waiting), 'ERR_UNDERNEATH_CLOSED');
  });

  it('finds an onion service by its last two labels, and refuses an address that is none', async () => {
    assert.equal(onionService(`www.${VALID_ONION}`), VALID_ONION);
    assert.equal(onionService(`${'a'.repeat(56)}.onion`), undefined);
    assert.equal(onionService('demo.onion'), undefined);
    assert.throws(() => new TestSession({ routes: { 'demo.onion:80': () => undefined } }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    await using session = new TestSession({
      routes: { [`${VALID_ONION}:80`]: (socket) => socket.end('found') },
    });
    const socket = connect({ host: `www.${VALID_ONION}`, port: 80, session });
    await once(socket, 'connect');
    socket.destroy();
  });

  it('publishes an onion address again when it is listened on again, and reports it once', async () => {
    const { session, events } = opened();
    const key = binding().NativeOnionKey.generate();
    const hidden = await session.listenOnion(key, 80, {
      circuitAddresses: false,
      unpublished: true,
    });
    await hidden.close();
    const shown = await session.listenOnion(key, 80, {
      circuitAddresses: false,
      unpublished: false,
    });
    const reached = (): Promise<void> =>
      new Promise((resolve, reject) => {
        shown.reachable((failure) => {
          if (failure === null) {
            resolve();
          } else {
            reject(failure);
          }
        });
      });
    await reached();
    await reached();
    await turn();
    assert.equal(events.filter((event) => event.kind === 'reachable').length, 1);
    session.route('x', undefined);
    shown.start(() => undefined);
    const stream = await session.connect(key.address, 80);
    stream.destroy();
    await shown.close();
    await session.close();
  });

  it('gives each isolation its own circuit, and renewal new ones', async () => {
    const { session } = opened();
    const key = binding().NativeOnionKey.generate();
    const listener = await session.listenOnion(key, 80, {
      circuitAddresses: true,
      unpublished: false,
    });
    const peers: string[] = [];
    listener.start((_, end) => {
      peers.push(end.peer?.address ?? '');
      end.destroy();
    });
    const scope = session.derive({
      isolation: 'b',
      fresh: false,
      refuse: [],
      strict: false,
      noHostsFile: false,
      shareExit: false,
      keepExit: false,
    });
    for (const handle of [session, session, scope]) {
      (await handle.connect(key.address, 80)).destroy();
    }
    session.renewCircuits();
    (await session.connect(key.address, 80)).destroy();
    await turn();
    await turn();
    const [first, again, isolated, renewed] = peers;
    assert.equal(first, again);
    assert.notEqual(first, isolated);
    assert.notEqual(first, renewed);
    await listener.close();
    scope.closeSync();
    await session.close();
  });

  it('takes paths as the platform does', () => {
    assert.equal(pathExposure('/tmp/a.sock', 'linux'), 'unixSocket');
    assert.equal(pathExposure('\\\\.\\pipe\\a', 'darwin'), 'unixSocket');
    assert.equal(pathExposure('\\\\.\\pipe\\a', 'win32'), 'namedPipe');
    assert.throws(() => pathExposure('/tmp/a.sock', 'win32'), /EINVAL/);
    assert.throws(() => pathExposure('\\\\server\\pipe\\a', 'win32'), /UNSUPPORTED/);
  });

  // On Windows a path is a named pipe's, which is never relative.
  it(
    'takes a relative path as a route, matched as the file it names',
    { skip: process.platform === 'win32' },
    async () => {
      await using session = new TestSession({
        routes: { './echo.sock': (socket) => socket.resume().end('echo') },
      });
      const socket = connect({ path: 'echo.sock', session });
      await once(socket, 'connect');
      socket.destroy();
    },
  );

  it('takes only a whole number of bytes before a reset', () => {
    const session = new TestSession();
    assert.throws(() => session.failNext({ kind: 'reset', afterBytes: 0.5 }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    session.failNext({ kind: 'reset', afterBytes: 3 });
  });

  it('holds a writer back while its reader does not read, and lets it go on when it does', async () => {
    const big = Buffer.alloc(1024 * 1024, 'w');
    let flushed = 0;
    let finished = false;
    await using session = new TestSession({
      routes: {
        'bulk.example.com:9': (socket) => {
          for (let at = 0; at < big.length; at += 16 * 1024) {
            socket.write(big.subarray(at, at + 16 * 1024), () => {
              flushed += 16 * 1024;
            });
          }
          socket.end(() => {
            finished = true;
          });
        },
      },
    });
    const socket = connect({ host: 'bulk.example.com', port: 9, session });
    socket.pause();
    await once(socket, 'connect');
    await new Promise((resolve) => setTimeout(resolve, 50));
    // What a reader has not read stops the writer well short of the whole.
    assert.ok(flushed < big.length / 2, `${String(flushed)} bytes went out unread`);
    assert.equal(finished, false);
    let read = 0;
    for await (const chunk of socket) {
      read += (chunk as Buffer).length;
    }
    assert.equal(read, big.length);
    assert.equal(finished, true);
  });

  it('gives a connected datagram socket only its peer’s datagrams', async () => {
    const { createSocket } = await import('../src/dgram.ts');
    await using session = new TestSession();
    const bind = async (address: string): Promise<ReturnType<typeof createSocket>> => {
      const socket = createSocket({ type: 'udp4', session });
      socket.bind(0, address);
      await once(socket, 'listening');
      return socket;
    };
    const peer = await bind('127.0.0.1');
    const outsider = await bind('127.0.0.2');
    const client = await bind('127.0.0.1');
    const { port } = client.address();
    client.connect(peer.address().port, '127.0.0.1');
    await once(client, 'connect');
    const heard: string[] = [];
    client.on('message', (message) => heard.push(String(message)));
    outsider.send('from the outsider', port, '127.0.0.1');
    peer.send('from the peer', port, '127.0.0.1');
    await once(client, 'message');
    await turn();
    assert.deepEqual(heard, ['from the peer']);
    for (const socket of [peer, outsider, client]) {
      socket.close();
    }
  });

  it('listens apart from another session of the same name, which shares only kept keys', async () => {
    const key = binding().NativeOnionKey.generate();
    const one = opened().session;
    const other = opened().session;
    const shown = await one.listenOnion(key, 80, { circuitAddresses: false, unpublished: false });
    const hidden = await other.listenOnion(key, 80, {
      circuitAddresses: false,
      unpublished: true,
      introductionPoints: 5,
    });
    await hidden.close();
    await shown.close();
    await one.close();
    await other.close();
  });

  it('refuses a further server on an onion address that asks for other settings, as the addon does', async () => {
    const key = binding().NativeOnionKey.generate();
    const alice = binding().NativeClientKey.generate(key.address).publicKey;
    const bob = binding().NativeClientKey.generate(key.address).publicKey;
    const { session } = opened();
    const base = {
      circuitAddresses: false,
      unpublished: false,
      clients: [alice],
      introductionRate: 10,
      introductionBurst: 20,
      introductionPoints: 4,
    };
    const first = await session.listenOnion(key, 80, base);
    let port = 81;
    for (const other of [
      { clients: [bob] },
      { clients: [alice, bob] },
      { clients: [] },
      { unpublished: true },
      { introductionRate: 11 },
      { introductionBurst: 21 },
      { introductionPoints: 5 },
    ]) {
      assert.equal(
        await codeOf(session.listenOnion(key, port, { ...base, ...other })),
        'ERR_INVALID_ARG_VALUE',
        JSON.stringify(other),
      );
      port += 1;
    }
    // A rate counts only with its burst, as in the addon.
    const { introductionRate: _rate, introductionBurst: _burst, ...unlimited } = base;
    assert.equal(await codeOf(session.listenOnion(key, port, unlimited)), 'ERR_INVALID_ARG_VALUE');
    const same = await session.listenOnion(key, port + 1, base);
    await same.close();
    await first.close();
    await session.close();
  });

  it(
    'admits the clients a key read from a service folder carries, unless given others',
    { skip: !writable },
    async () => {
      const native = binding();
      const folder = mkdtempSync(join(tmpdir(), 'underneath-node-service-'));
      try {
        const service = join(folder, 'service');
        const made = native.NativeOnionKey.generate();
        made.writeServiceDir(service);
        const alice = native.NativeClientKey.generate(made.address);
        mkdirSync(join(service, 'authorized_clients'), { recursive: true, mode: 0o700 });
        native.writeClientPublicKey(
          alice.publicKey,
          join(service, 'authorized_clients', 'alice.auth'),
        );
        const key = native.NativeOnionKey.readServiceDir(service);
        assert.deepEqual(key.clients, [alice.publicKey]);

        const { session } = opened();
        const listener = await session.listenOnion(key, 80, {
          circuitAddresses: false,
          unpublished: false,
        });
        listener.start((_, end) => {
          end.destroy();
        });
        assert.equal(
          await codeOf(session.connect(key.address, 80)),
          'ERR_UNDERNEATH_ONION_NEEDS_KEY',
        );
        // Asking again for what the key carries is asking for the same.
        const again = await session.listenOnion(key, 81, {
          circuitAddresses: false,
          unpublished: false,
          clients: [alice.publicKey],
        });
        session.addClientKey(alice);
        (await session.connect(key.address, 80)).destroy();
        await again.close();
        await listener.close();

        // Given clients replace the folder's: none given admits any client.
        session.removeClientKey(key.address);
        const open = await session.listenOnion(key, 80, {
          circuitAddresses: false,
          unpublished: false,
          clients: [],
        });
        open.start((_, end) => {
          end.destroy();
        });
        (await session.connect(key.address, 80)).destroy();
        await open.close();
        await session.close();
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );
});
