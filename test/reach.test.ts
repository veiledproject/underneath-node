// How a session reaches the Tor network: its ways, bridges, and the lookups
// this takes. The real sessions here connect to nothing but loopback: a
// bridge that needs a lookup is given an address the core refuses.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { Worker } from 'node:worker_threads';

import type { UnderneathError } from '../src/errors.ts';
import {
  bridgeAt,
  type BridgeLookup,
  isNetworkLocked,
  type Reach,
  Session,
  type SessionOptions,
} from '../src/index.ts';
import { connect, createServer, type Socket } from '../src/net.ts';
import { TestSession } from '../src/testing.ts';
import { testSession, until } from './support.ts';

const PRINT = '4352E58420E68F5E40BF7C74FADDCCD9D1349413';
const WEBTUNNEL = `webtunnel [2001:db8::1]:443 ${PRINT} url=https://bridge.example.com/path`;
const MEEK = `meek_lite 192.0.2.3:80 ${PRINT} url=https://meek.example.com/ front=front.example.com`;
const OBFS4 =
  `obfs4 192.0.2.7:443 ${PRINT} iat-mode=0 ` +
  'cert=AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMkJSYnKCkqKywtLi8wMTIzNA';
const DNSTT =
  `dnstt 192.0.2.4:80 ${PRINT} doh=https://dns.example.com/dns-query ` +
  `pubkey=${'0a'.repeat(32)} domain=t.example.com`;
const SNOWFLAKE = `snowflake 192.0.2.3:80 ${PRINT} url=https://broker.example.com/ front=www.example.com`;
const PLAIN = `192.0.2.8:9001 ${PRINT}`;
const automatic = { mode: 'automatic' } as const;

/** Returns the error a promise rejects with. */
async function failureOf(promise: Promise<unknown>): Promise<UnderneathError> {
  try {
    await promise;
  } catch (error) {
    return error as UnderneathError;
  }
  throw new assert.AssertionError({ message: 'the promise did not reject' });
}

/** Opens a real session, by a call that connects to nothing. */
function open(session: Session): void {
  session.deleteHost('nothing.example.com');
}

describe('reach', () => {
  it('takes every form, with each transport that is built in', async () => {
    const forms: Reach[] = [
      'direct',
      'automatic',
      { mode: 'bridges', bridges: [OBFS4, WEBTUNNEL, MEEK, DNSTT, SNOWFLAKE, PLAIN] },
      automatic,
      { ...automatic, prefer: [OBFS4] },
      { ...automatic, relays: false },
      { ...automatic, prefer: [OBFS4], direct: false },
      { ...automatic, direct: false, fetchBridges: { through: [MEEK] } },
      { ...automatic, fetchBridges: false },
      {
        ...automatic,
        fetchBridges: {
          country: 'de',
          defaults: true,
          address: { address: '2001:4860::1', port: 443 },
          direct: false,
          through: [MEEK],
        },
      },
    ];
    for (const reach of forms) {
      await using session = testSession({ reach });
      open(session);
      assert.equal(session.way, null);
      await using later = testSession();
      // Before the session has started, this decides how it will.
      await later.setReach(reach);
      assert.equal(later.started, false);
      await using test = new TestSession({ reach });
      open(test);
    }
  });

  it('refuses what it cannot use, before anything is opened', async () => {
    const wrong: [unknown, string][] = [
      ['auto', 'ERR_INVALID_ARG_VALUE'],
      [null, 'ERR_INVALID_ARG_VALUE'],
      [{}, 'ERR_INVALID_ARG_VALUE'],
      [{ mode: 'direct' }, 'ERR_INVALID_ARG_VALUE'],
      [{ mode: 'constructor' }, 'ERR_INVALID_ARG_VALUE'],
      [{ mode: 'bridges' }, 'ERR_INVALID_ARG_TYPE'],
      [{ mode: 'bridges', bridges: [] }, 'ERR_INVALID_ARG_VALUE'],
      [{ mode: 'bridges', bridges: OBFS4 }, 'ERR_INVALID_ARG_TYPE'],
      [{ mode: 'bridges', bridges: new Array(1) }, 'ERR_INVALID_ARG_TYPE'],
      [{ mode: 'bridges', bridges: [OBFS4], relays: false }, 'ERR_INVALID_ARG_VALUE'],
      [{ mode: 'automatic', bridges: [OBFS4] }, 'ERR_INVALID_ARG_VALUE'],
      // A misspelt option must not pass for the one that was meant.
      [{ mode: 'automatic', relay: false }, 'ERR_INVALID_ARG_VALUE'],
      [{ mode: 'automatic', relays: 0 }, 'ERR_INVALID_ARG_TYPE'],
      [{ mode: 'automatic', direct: 'no' }, 'ERR_INVALID_ARG_TYPE'],
      [{ mode: 'automatic', relays: true, direct: false }, 'ERR_INVALID_ARG_VALUE'],
      [{ mode: 'automatic', fetchBridges: 'no' }, 'ERR_INVALID_ARG_TYPE'],
      [{ mode: 'automatic', fetchBridges: null }, 'ERR_INVALID_ARG_TYPE'],
      [{ mode: 'automatic', fetchBridges: { country: 'Germany' } }, 'ERR_INVALID_ARG_VALUE'],
      [{ mode: 'automatic', fetchBridges: { openly: false } }, 'ERR_INVALID_ARG_VALUE'],
      [
        { mode: 'automatic', fetchBridges: { address: { address: 'a.example', port: 443 } } },
        'ERR_INVALID_ARG_VALUE',
      ],
      [
        { mode: 'automatic', fetchBridges: { address: { address: '192.0.2.1', port: 0 } } },
        'ERR_INVALID_ARG_VALUE',
      ],
    ];
    await using session = testSession();
    for (const [reach, code] of wrong) {
      assert.throws(() => new Session({ reach: reach as Reach }), { code }, inspect(reach));
      assert.equal((await failureOf(session.setReach(reach as Reach))).code, code, inspect(reach));
    }
    assert.throws(() => new Session({ reach: 'automatic', bridges: [] }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
  });

  it('fails on first use for a session without a way, in memory too', async () => {
    const reach = { ...automatic, relays: false, fetchBridges: false };
    for (const session of [testSession({ reach }), new TestSession({ reach })]) {
      assert.throws(
        () => {
          open(session);
        },
        { code: 'ERR_UNDERNEATH_INVALID_CONFIG' },
      );
    }
    for (const session of [testSession(), new TestSession()]) {
      const error = await failureOf(session.setReach(reach));
      assert.equal(error.code, 'ERR_UNDERNEATH_INVALID_CONFIG');
      await session.close();
    }
  });

  it('is one of the options that sessions of a name agree on', async () => {
    await using first = testSession({ bridges: [OBFS4] });
    open(first);
    const again = { name: first.name };
    // `bridges` is short for the mode `bridges`.
    await using same = testSession({ ...again, reach: { mode: 'bridges', bridges: [OBFS4] } });
    open(same);
    for (const other of [{}, { reach: 'automatic' as const }, { bridges: [PLAIN] }]) {
      const session = testSession({ ...again, ...other });
      assert.throws(
        () => {
          open(session);
        },
        { code: 'ERR_UNDERNEATH_SESSION_CONFLICT' },
      );
    }
  });

  it('keeps bridge lines out of every error', async () => {
    const secret = 'obfs4 a-secret';
    const errors: unknown[] = [];
    const seen = (make: () => unknown): void => {
      try {
        make();
      } catch (error) {
        errors.push(error);
      }
    };
    seen(() => new Session({ reach: secret as 'direct' }));
    seen(() => new Session({ bridges: secret as unknown as string[] }));
    seen(() => new Session({ reach: { mode: 'bridges', bridges: secret as unknown as string[] } }));
    seen(() => bridgeAt(secret, { address: '192.0.2.1', port: 443 }));
    seen(() => new TestSession({ fetchedBridges: secret as 'refused' }));
    await using session = testSession();
    await using test = new TestSession();
    for (const either of [session, test]) {
      errors.push(await failureOf(either.setReach({ mode: 'bridges', bridges: [secret] })));
      errors.push(await failureOf(either.checkBridge(secret)));
      errors.push(await failureOf(either.fetchBridges({ through: [secret], direct: false })));
    }
    assert.equal(errors.length, 11);
    for (const error of errors) {
      assert.doesNotMatch(inspect(error).replace(/\n\s+at .*/g, ''), /secret/);
      assert.match((error as UnderneathError).code, /^ERR_INVALID_ARG_/);
    }
  });
});

describe('the reach in force', () => {
  /** A session that may never be seen to reach for Tor, and the names it has looked up. */
  function hidden(options: SessionOptions = {}): { session: Session; asked: string[] } {
    const asked: string[] = [];
    const bridgeLookup: BridgeLookup = (name) => {
      asked.push(name);
      return [];
    };
    return { session: testSession({ bridgeLookup, ...options }), asked };
  }

  it('holds what an object inherits, in reach and in the options alike', async () => {
    class Quiet {
      readonly mode = 'automatic';
      readonly prefer = [OBFS4];
      get direct(): boolean {
        return this.prefer.length === 0;
      }
    }
    const inherits = Object.assign(Object.create({ direct: false }) as object, {
      mode: 'automatic',
      prefer: [OBFS4],
    }) as Reach;
    for (const reach of [inherits, new Quiet()]) {
      const { session, asked } = hidden({ reach });
      const error = await failureOf(session.fetchBridges());
      assert.equal(error.code, 'ERR_UNDERNEATH_INVALID_CONFIG');
      assert.deepEqual(asked, []);
      await session.close();
    }
    const misspelt = Object.assign(Object.create({ relay: false }) as object, automatic);
    assert.throws(() => new Session({ reach: misspelt }), { code: 'ERR_INVALID_ARG_VALUE' });
    const name = testSession().name;
    const strict = Object.assign(Object.create({ strict: true }) as object, {
      name,
      persist: false,
    });
    await using session = new Session(strict);
    const refused = connect({ port: 9, host: '127.0.0.1', session });
    const [error] = (await once(refused, 'error')) as [UnderneathError];
    assert.equal(error.code, 'ERR_UNDERNEATH_REFUSED');
  });

  it('is that of the last call, as soon as the call is made', async () => {
    const quiet = { ...automatic, prefer: [OBFS4], direct: false };
    for (let round = 0; round < 50; round += 1) {
      const { session, asked } = hidden();
      const calls = [session.setReach('automatic'), session.setReach(quiet)];
      const error = await failureOf(session.fetchBridges());
      assert.equal(error.code, 'ERR_UNDERNEATH_INVALID_CONFIG');
      await Promise.all(calls);
      assert.deepEqual(asked, []);
      await session.close();
    }
  });

  it('is what another session of the name has to ask for', async () => {
    const reach = { ...automatic, prefer: [OBFS4], direct: false };
    const joins = (first: Session, options: SessionOptions): void => {
      const session = testSession({ name: first.name, ...options });
      open(session);
      session.closeSync();
    };
    const conflict = { code: 'ERR_UNDERNEATH_SESSION_CONFLICT' };
    await using first = testSession({ reach });
    joins(first, { reach });
    await first.setReach('direct');
    assert.throws(() => {
      joins(first, { reach });
    }, conflict);
    joins(first, { reach: 'direct' });
    // One the session cannot use changes nothing.
    await failureOf(first.setReach({ ...automatic, relays: false, fetchBridges: false }));
    joins(first, { reach: 'direct' });
    // It was opened with a way of its own, so one without has to say so.
    assert.throws(() => {
      joins(first, {});
    }, conflict);
    await using plain = testSession();
    open(plain);
    await plain.setReach(reach);
    joins(plain, {});
    joins(plain, { reach });
    assert.throws(() => {
      joins(plain, { reach: 'direct' });
    }, conflict);
  });
});

describe('bridgeLookup', () => {
  /** Has a session's lookup asked for a bridge's server, and returns how the trial failed. */
  async function tried(bridgeLookup: BridgeLookup, line = WEBTUNNEL): Promise<UnderneathError> {
    await using session = testSession({ bridgeLookup, strict: true });
    return await failureOf(session.checkBridge(line));
  }

  it('is asked for the names of bridges’ servers, and its private answers lead nowhere', async () => {
    const asked: string[] = [];
    for (const line of [WEBTUNNEL, MEEK, DNSTT, SNOWFLAKE]) {
      const error = await tried((name, { signal }) => {
        assert.ok(signal instanceof AbortSignal && !signal.aborted);
        asked.push(name);
        return ['127.0.0.1', '10.0.0.1', '::1'];
      }, line);
      assert.equal(error.code, 'ERR_UNDERNEATH_BRIDGE_FAILED');
      assert.equal(error.stage, 'connection');
    }
    assert.deepEqual(
      [...new Set(asked)],
      ['bridge.example.com', 'front.example.com', 'dns.example.com', 'www.example.com'],
    );
  });

  it('fails that lookup alone when it fails, with its message in the error', async () => {
    const failing: [BridgeLookup, RegExp][] = [
      [
        () => {
          throw new Error('my server is down');
        },
        /my server is down/,
      ],
      [() => Promise.reject(new Error('my server refused')), /my server refused/],
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      [() => Promise.reject('text'), /bridgeLookup failed/],
      [() => 'bridge' as unknown as string[], /no array of IP addresses/],
      [() => ['bridge.example.com'], /no array of IP addresses/],
      [() => ['fe80::1%1'], /no IP address/],
      // A hole, and a message that is no text, must not end the process.
      [() => new Array<string>(1), /no array of IP addresses/],
      [
        () => {
          throw Object.assign(new Error(), { message: { no: 'text' } });
        },
        /bridgeLookup failed/,
      ],
    ];
    for (const [lookup, message] of failing) {
      const error = await tried(lookup);
      assert.equal(error.code, 'ERR_UNDERNEATH_BRIDGE_FAILED');
      assert.equal(error.stage, 'connection');
      assert.match(error.message, message);
    }
  });

  it('is never asked for a name the application looks up or connects to', async () => {
    const asked: string[] = [];
    await using session = testSession({
      hosts: { 'printer.lan': ['127.0.0.1'] },
      bridgeLookup: (name) => {
        asked.push(name);
        return [];
      },
    });
    const socket = connect({ port: 9, host: 'printer.lan', session });
    await once(socket, 'error');
    const local = connect({ port: 9, host: 'unknown.local', session });
    await once(local, 'error');
    assert.deepEqual(asked, []);
  });

  it('is told through its signal when the answer is not needed', async () => {
    const abort = new AbortController();
    let ended = false;
    await using session = testSession({
      bridgeLookup: (_name, { signal }) => {
        signal.addEventListener('abort', () => (ended = true));
        abort.abort(new Error('enough'));
        return new Promise(() => undefined);
      },
    });
    const error = await failureOf(session.checkBridge(WEBTUNNEL, { signal: abort.signal }));
    assert.equal(error.name, 'AbortError');
    assert.equal((error.cause as Error).message, 'enough');
    await until(() => ended);
    assert.equal(ended, true);
  });

  it('refuses a bridge that needs a lookup where nobody may be asked', async () => {
    const session = testSession({ bridges: [WEBTUNNEL], bridgeLookup: false });
    const says = (error: unknown, remedy: RegExp): void => {
      assert.equal((error as UnderneathError).code, 'ERR_UNDERNEATH_INVALID_CONFIG');
      // In the package's own terms, not those of the core.
      assert.match((error as UnderneathError).message, remedy);
    };
    assert.throws(
      () => {
        open(session);
      },
      (error) => {
        says(error, /with bridgeAt\(\)$/);
        return true;
      },
    );
    await using none = testSession({ bridgeLookup: false });
    says(await failureOf(none.checkBridge(WEBTUNNEL)), /with bridgeAt\(\)$/);
    says(await failureOf(none.fetchBridges()), /as the request's address$/);
    // One that needs none is taken.
    await none.setReach({ mode: 'bridges', bridges: [OBFS4] });
  });

  it('is shared by sessions of a name only as the same function', async () => {
    const mine: BridgeLookup = () => [];
    await using first = testSession({ bridgeLookup: mine });
    open(first);
    await using second = testSession({ name: first.name, bridgeLookup: mine });
    open(second);
    for (const bridgeLookup of [() => [], true, false]) {
      const other = testSession({ name: first.name, bridgeLookup });
      assert.throws(
        () => {
          open(other);
        },
        { code: 'ERR_UNDERNEATH_SESSION_CONFLICT' },
      );
    }
    assert.throws(() => new Session({ bridgeLookup: 'system' as unknown as boolean }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
  });

  // Each ends while its lookup is still asked, and must not wait for it, or
  // bring the process down.
  const program = `
    import { Session } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
    const session = new Session({
      name: 'underneath-node-test-lookup-' + process.pid,
      persist: false,
      hostsFile: false,
      bridgeLookup: () => {
        console.log('asked');
        setImmediate(() => process.exit(0));
        return new Promise(() => undefined);
      },
    });
    session.checkBridge(${JSON.stringify(WEBTUNNEL)}).catch(() => undefined);
  `;

  const locked = isNetworkLocked() ? 'the lock refuses child processes and workers' : false;

  // The emulated runs cannot start a child: its node is a foreign binary.
  const childless =
    locked || (process.env['UNDERNEATH_TEST_NO_CHILDREN'] === '1' && 'no child processes');

  it('does not keep a process that exits', { skip: childless }, () => {
    const said = execFileSync(process.execPath, ['--input-type=module', '-e', program], {
      timeout: 30_000,
      cwd: fileURLToPath(new URL('..', import.meta.url)),
    });
    assert.equal(said.toString().trim(), 'asked');
  });

  it('does not keep a worker that ends', { skip: locked }, async () => {
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(program)}`), {
      execArgv: [],
    });
    const [code] = (await once(worker, 'exit')) as [number];
    assert.equal(code, 0);
  });
});

describe('checkBridge', () => {
  it('says how far a bridge that answers wrongly came', async () => {
    await using session = testSession();
    const server = createServer({ session }, (socket: Socket) => {
      socket.on('error', () => undefined);
      socket.resume();
      socket.end('this is no Tor relay\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as { port: number };
    const wrong = await failureOf(session.checkBridge(`127.0.0.1:${String(port)} ${PRINT}`));
    assert.equal(wrong.code, 'ERR_UNDERNEATH_BRIDGE_FAILED');
    assert.equal(wrong.stage, 'handshake');
    server.close();
    await once(server, 'close');
    const gone = await failureOf(session.checkBridge(`127.0.0.1:${String(port)} ${PRINT}`));
    assert.equal(gone.stage, 'connection');
    assert.equal(session.started, false);
  });

  it('follows the gate, and refuses a transport it does not have', async () => {
    await using session = testSession({ strict: true });
    for (const line of [`127.0.0.1:9 ${PRINT}`, `conjure 192.0.2.3:80 ${PRINT}`]) {
      const error = await failureOf(session.checkBridge(line));
      assert.equal(error.code, 'ERR_UNDERNEATH_INVALID_CONFIG');
    }
  });

  it('takes a signal, and Node’s codes for what it cannot use', async () => {
    for (const session of [testSession(), new TestSession()]) {
      const gone = await failureOf(
        session.checkBridge(OBFS4, { signal: AbortSignal.abort(new Error('no')) }),
      );
      assert.equal(gone.name, 'AbortError');
      const never = (): Promise<unknown> => session.checkBridge(1 as unknown as string);
      assert.equal((await failureOf(never())).code, 'ERR_INVALID_ARG_TYPE');
      const signal = {} as AbortSignal;
      assert.equal(
        (await failureOf(session.checkBridge(OBFS4, { signal }))).code,
        'ERR_INVALID_ARG_TYPE',
      );
      await session.close();
      assert.equal((await failureOf(session.checkBridge(OBFS4))).code, 'ERR_UNDERNEATH_CLOSED');
      assert.equal((await failureOf(session.fetchBridges())).code, 'ERR_UNDERNEATH_CLOSED');
      assert.equal((await failureOf(session.setReach('direct'))).code, 'ERR_UNDERNEATH_CLOSED');
    }
  });
});

describe('fetchBridges', () => {
  it('asks through the bridges given alone, and says why it has none', async () => {
    const asked: string[] = [];
    await using session = testSession({
      bridgeLookup: (name) => {
        asked.push(name);
        return ['127.0.0.1'];
      },
    });
    const error = await failureOf(session.fetchBridges({ through: [MEEK], direct: false }));
    assert.equal(error.code, 'ERR_UNDERNEATH_NO_BRIDGES');
    assert.equal(error.reason, 'unreachable');
    // Never the service itself, since it may not be asked openly.
    assert.deepEqual([...new Set(asked)], ['front.example.com']);
  });

  it('refuses a request nobody could make', async () => {
    await using session = testSession();
    const none = await failureOf(session.fetchBridges({ direct: false }));
    assert.equal(none.code, 'ERR_UNDERNEATH_INVALID_CONFIG');
    const wrong = await failureOf(session.fetchBridges({ contry: 'de' } as object));
    assert.equal(wrong.code, 'ERR_INVALID_ARG_VALUE');
  });
});

describe('bridgeAt', () => {
  it('puts an address in place of the line’s own', () => {
    const placed = bridgeAt(WEBTUNNEL, { address: '198.51.100.7', port: 443 });
    assert.match(placed, /^webtunnel 198\.51\.100\.7:443 /);
    assert.match(placed, /url=https:\/\/bridge\.example\.com\/path$/);
    assert.match(bridgeAt(PLAIN, { address: '2001:db8::7', port: 9001 }), /^\[2001:db8::7\]:9001 /);
    assert.throws(() => bridgeAt(WEBTUNNEL, { address: 'example.com', port: 443 }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => bridgeAt(WEBTUNNEL, { address: '192.0.2.1', port: 70000 }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
  });
});

describe('a test session', () => {
  /** Returns what a session emits of its starts, as text. */
  function heard(session: Session): string[] {
    const seen: string[] = [];
    session.on('starting', () => seen.push('starting'));
    session.on('trying', ({ way }) => seen.push(`trying ${way}`));
    session.on('notReached', ({ way, reason }) => seen.push(`${way}: ${reason}`));
    session.on('ready', ({ way }) => seen.push(`ready ${way}`));
    session.on('unreachable', () => seen.push('unreachable'));
    session.on('reachable', () => seen.push('reachable'));
    return seen;
  }

  it('goes through its ways in order, and keeps what it fetched', async () => {
    await using session = new TestSession({
      reach: { ...automatic, prefer: [OBFS4] },
      bootstrap: { notReached: { bridges: 'torUnreachable', relays: 'filtered' } },
      fetchedBridges: [WEBTUNNEL],
    });
    const seen = heard(session);
    assert.equal(session.way, null);
    await session.ready();
    assert.equal(session.way, 'fetched');
    await until(() => seen.length === 7);
    assert.deepEqual(seen, [
      'starting',
      'trying bridges',
      'bridges: torUnreachable',
      'trying relays',
      'relays: filtered',
      'trying fetched',
      'ready fetched',
    ]);
    await session.setReach({ mode: 'bridges', bridges: [WEBTUNNEL] }).catch(() => undefined);
    assert.equal(session.way, null);
    await session.setReach({ ...automatic, relays: false });
    await session.ready();
    assert.equal(session.way, 'kept');
  });

  it('fails a start with no way left, and tries again at the next call', async () => {
    await using session = new TestSession({
      reach: 'automatic',
      bootstrap: { notReached: { relays: 'filtered' } },
      fetchedBridges: 'unreachable',
    });
    const seen = heard(session);
    assert.equal((await failureOf(session.ready())).code, 'ERR_UNDERNEATH_TOR_UNREACHABLE');
    await until(() => seen.length === 5);
    assert.deepEqual(seen.slice(-2), ['trying fetched', 'fetched: torUnreachable']);
    await session.setReach({ mode: 'bridges', bridges: [OBFS4] });
    await session.ready();
    assert.equal(session.way, 'bridges');
  });

  it('ends its connections when its way changes, and serves its onion addresses again', async () => {
    await using session = new TestSession({
      routes: { 'example.com:80': (socket) => socket.resume() },
    });
    const { onion } = await import('../src/index.ts');
    const key = onion.generateKey();
    const server = createServer({ session }, (socket) => {
      socket.on('error', () => undefined);
      socket.end('hello');
    });
    server.listen({ port: 80, onion: { key } });
    await once(server, 'listening');
    const socket = connect({ port: 80, host: 'example.com', session });
    let ended = false;
    socket.on('end', () => (ended = true));
    await once(socket, 'connect');
    const seen = heard(session);
    // The way in use is still allowed: nothing changes.
    await session.setReach('automatic');
    assert.equal(session.way, 'relays');
    const failed = once(socket, 'error') as Promise<[UnderneathError]>;
    await session.setReach({ mode: 'bridges', bridges: [OBFS4] });
    assert.equal((await failed)[0].code, 'ECONNRESET');
    assert.equal(ended, false);
    assert.equal(session.way, 'bridges');
    await until(() => seen.length === 5);
    assert.deepEqual(seen, [
      'unreachable',
      'starting',
      'trying bridges',
      'ready bridges',
      'reachable',
    ]);
    const again = connect({ port: 80, host: key.address, session });
    await once(again, 'data');
    // Other bridges are another way, which ends this connection too.
    again.on('error', () => undefined);
    await session.setReach({ mode: 'bridges', bridges: [PLAIN] });
    await until(() => seen.filter((event) => event === 'ready bridges').length === 2);
    server.close();
  });

  it('takes a start under way over to other ways', async () => {
    await using session = new TestSession({ bootstrap: { delay: 20 } });
    const seen = heard(session);
    const ready = session.ready();
    await session.setReach({ mode: 'bridges', bridges: [OBFS4] });
    await ready;
    assert.equal(session.way, 'bridges');
    await until(() => seen.length === 4);
    assert.deepEqual(seen, ['starting', 'trying relays', 'trying bridges', 'ready bridges']);
  });

  it('answers for bridges as the test says, and asks nobody', async () => {
    await using session = new TestSession({
      fetchedBridges: [OBFS4, WEBTUNNEL],
      failingBridges: { [OBFS4]: 'transport' },
      bridgeLookup: undefined,
    } as object);
    assert.deepEqual(await session.fetchBridges(), [OBFS4, WEBTUNNEL]);
    assert.equal(typeof (await session.checkBridge(WEBTUNNEL)), 'number');
    const failed = await failureOf(session.checkBridge(OBFS4));
    assert.deepEqual([failed.code, failed.stage], ['ERR_UNDERNEATH_BRIDGE_FAILED', 'transport']);
    const abort = new AbortController();
    const ending = failureOf(session.checkBridge(WEBTUNNEL, { signal: abort.signal }));
    abort.abort();
    assert.equal((await ending).name, 'AbortError');
    await using none = new TestSession({ fetchedBridges: 'tooOften' });
    const given = await failureOf(none.fetchBridges());
    assert.deepEqual([given.code, given.reason], ['ERR_UNDERNEATH_NO_BRIDGES', 'tooOften']);
    assert.throws(() => new TestSession({ failingBridges: { [OBFS4]: 'gone' as 'other' } }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
  });

  it('takes bridges, short for reach, and lines as a torrc has them', async () => {
    await using session = new TestSession({ bridges: [`Bridge ${OBFS4}`] });
    await session.ready();
    assert.equal(session.way, 'bridges');
    await using real = testSession({ bridges: [`Bridge ${OBFS4}`] });
    open(real);
  });

  it('refuses the requests and bridges that a real session refuses', async () => {
    const fetchedBridges = [PLAIN, OBFS4];
    const quiet = { ...automatic, prefer: [OBFS4], direct: false };
    const many = Array.from({ length: 257 }, () => PLAIN);
    const sessions = (reach: Reach): Session[] => [
      testSession({ reach }),
      new TestSession({ reach, fetchedBridges }),
    ];
    const wrong: [Reach, (session: Session) => Promise<unknown>][] = [
      ['direct', (session) => session.fetchBridges({ direct: false })],
      ['direct', (session) => session.fetchBridges({ direct: false, through: [OBFS4] })],
      [quiet, (session) => session.fetchBridges()],
      ['direct', (session) => session.setReach({ mode: 'bridges', bridges: many })],
      [
        'direct',
        (session) => session.setReach({ ...automatic, fetchBridges: { through: [OBFS4] } }),
      ],
    ];
    for (const [reach, call] of wrong) {
      for (const session of sessions(reach)) {
        assert.equal((await failureOf(call(session))).code, 'ERR_UNDERNEATH_INVALID_CONFIG');
        await session.close();
      }
    }
  });

  it('leaves out bridges without a transport where the relays are ruled out', async () => {
    const reach = { ...automatic, relays: false };
    await using some = new TestSession({ reach, fetchedBridges: [PLAIN, OBFS4] });
    assert.deepEqual(await some.fetchBridges(), [OBFS4]);
    await using none = new TestSession({ reach, fetchedBridges: [PLAIN] });
    assert.equal((await failureOf(none.fetchBridges())).reason, 'noneForCountry');
    assert.equal((await failureOf(none.ready())).code, 'ERR_UNDERNEATH_TOR_UNREACHABLE');
  });

  it('keeps only what a start fetched', async () => {
    await using session = new TestSession({
      reach: { ...automatic, relays: false },
      fetchedBridges: [OBFS4],
    });
    await session.fetchBridges();
    await session.ready();
    assert.equal(session.way, 'fetched');
  });

  it('ends a start without a network, and asks for no bridge with a wrong clock', async () => {
    for (const reason of ['noNetwork', 'clockSkewed'] as const) {
      await using session = new TestSession({
        reach: 'automatic',
        bootstrap: { notReached: { relays: reason } },
        fetchedBridges: [OBFS4],
      });
      const seen = heard(session);
      assert.equal((await failureOf(session.ready())).code, 'ERR_UNDERNEATH_TOR_UNREACHABLE');
      await until(() => seen.length === 3);
      assert.deepEqual(seen, ['starting', 'trying relays', `relays: ${reason}`]);
    }
  });

  it('serves its onion addresses again after a change that failed', async () => {
    await using session = new TestSession({
      bootstrap: { notReached: { bridges: 'filtered' } },
    });
    const { onion } = await import('../src/index.ts');
    const server = createServer({ session });
    server.listen({ port: 80, onion: { key: onion.generateKey() } });
    await once(server, 'listening');
    const seen = heard(session);
    await failureOf(session.setReach({ mode: 'bridges', bridges: [OBFS4] }));
    await session.setReach('direct');
    await session.ready();
    await until(() => seen.includes('reachable'));
    assert.deepEqual(seen.slice(-2), ['ready relays', 'reachable']);
    server.close();
  });

  it('fails one call for a changed way, and takes the same call again', async () => {
    await using session = new TestSession({
      routes: { 'example.com:80': (socket) => socket.end() },
    });
    session.failNext({ kind: 'wayChanged' });
    const [error] = (await once(connect({ port: 80, host: 'example.com', session }), 'error')) as [
      UnderneathError,
    ];
    assert.equal(error.code, 'ERR_UNDERNEATH_WAY_CHANGED');
    await once(connect({ port: 80, host: 'example.com', session }), 'connect');
  });

  it('tells a scope of a start its call made, and the session alone of a change', async () => {
    await using session = new TestSession();
    await using scope = session.with({ isolation: 'one' });
    const [whole, own] = [heard(session), heard(scope)];
    await scope.ready();
    await until(() => own.length === 3);
    assert.deepEqual(own, ['starting', 'trying relays', 'ready relays']);
    await scope.setReach({ mode: 'bridges', bridges: [OBFS4] });
    await until(() => whole.length === 6);
    assert.deepEqual(whole.slice(3), ['starting', 'trying bridges', 'ready bridges']);
    assert.equal(own.length, 3);
    assert.equal(scope.way, 'bridges');
  });
});
