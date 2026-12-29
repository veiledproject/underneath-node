// The loader declares the addon's interface by hand, since napi-rs's
// generated declarations are not used. These tests hold the two together:
// each list below must name every member of its interface, which the type
// checker enforces, and the addon must have exactly those members, which the
// test checks at run time.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { it } from 'node:test';

import { onion } from '../src/index.ts';
import { createServer } from '../src/net.ts';
import { TestSession } from '../src/testing.ts';

import {
  type Binding,
  binding,
  type NativeClientKey,
  type NativeSessionOptions,
  type NativeListener,
  type NativeOnionKey,
  type NativeSession,
  type NativeStream,
  type NativeUdpSocket,
} from '../src/binding.ts';

/** True when `List` names every key of `T`, and nothing else. */
type Covers<T, List extends readonly PropertyKey[]> =
  Exclude<keyof T, List[number]> extends never
    ? Exclude<List[number], keyof T> extends never
      ? true
      : false
    : false;

const session = [
  'started',
  'way',
  'metrics',
  'setReach',
  'checkBridge',
  'fetchBridges',
  'endCall',
  'subscribe',
  'start',
  'connect',
  'connectEarly',
  'connectPath',
  'listen',
  'listenOnion',
  'setOnionClients',
  'setOnionPublished',
  'derive',
  'setHost',
  'deleteHost',
  'addClientKey',
  'removeClientKey',
  'listenPath',
  'bindUdp',
  'bindUdpFor',
  'lookup',
  'lookupAddr',
  'keepOnionKey',
  'wipeOnionKey',
  'renewCircuits',
  'suspend',
  'resume',
  'networkChanged',
  'reconnect',
  'close',
  'closeSync',
] as const;
const stream = [
  'peer',
  'local',
  'account',
  'start',
  'want',
  'write',
  'shutdown',
  'destroy',
  'ref',
  'unref',
  'connectBeside',
  'connected',
] as const;
const listener = ['address', 'start', 'reachable', 'close', 'ref', 'unref'] as const;
const udpSocket = [
  'address',
  'peer',
  'start',
  'send',
  'connect',
  'disconnect',
  'setTtl',
  'close',
  'ref',
  'unref',
] as const;
const onionKey = ['address', 'clients', 'writeServiceDir', 'export'] as const;
const clientKey = ['address', 'publicKey', 'writeFile', 'export'] as const;

const exported = [
  'NativeSession',
  'NativeStream',
  'NativeListener',
  'NativeUdpSocket',
  'NativeOnionKey',
  'NativeClientKey',
  'parseClientPublicKey',
  'formatClientPublicKey',
  'readClientPublicKey',
  'readClientPublicKeys',
  'writeClientPublicKey',
  'purge',
  'bridgeAt',
  'answerLookup',
  'isOnionAddress',
  'addressOfPublicKey',
] as const;
// The classes the loader names no member of, which it only receives.
type Received = 'NativeStream' | 'NativeListener' | 'NativeUdpSocket';
const statics: Record<string, readonly string[]> = {
  NativeSession: ['open'],
  NativeOnionKey: ['generate', 'readServiceDir', 'readFile', 'fromSecret'],
  NativeClientKey: ['generate', 'fromSecret', 'readFile', 'readDir'],
  NativeStream: [],
  NativeListener: [],
  NativeUdpSocket: [],
};

const covered: [
  Covers<NativeSession, typeof session>,
  Covers<NativeStream, typeof stream>,
  Covers<NativeListener, typeof listener>,
  Covers<NativeUdpSocket, typeof udpSocket>,
  Covers<NativeOnionKey, typeof onionKey>,
  Covers<NativeClientKey, typeof clientKey>,
  Covers<Binding & Record<Received, unknown>, typeof exported>,
] = [true, true, true, true, true, true, true];

/** Returns the members a class of the addon defines on its prototype. */
function members(prototype: object): string[] {
  return Object.getOwnPropertyNames(prototype)
    .filter((name) => name !== 'constructor')
    .sort();
}

it('exports what the loader declares, and nothing else', () => {
  assert.deepEqual(covered, [true, true, true, true, true, true, true]);
  const native = binding() as unknown as Record<string, object>;
  assert.deepEqual(Object.keys(native).sort(), [...exported].sort());
  for (const [name, declared] of Object.entries(statics)) {
    const own = Object.getOwnPropertyNames(native[name]).filter(
      // A function's own properties; Node.js 22 also gives a native
      // constructor the legacy `arguments` and `caller`.
      (member) => !['length', 'name', 'prototype', 'arguments', 'caller'].includes(member),
    );
    assert.deepEqual(own.sort(), [...declared].sort(), name);
  }
});

it('has the members the loader declares, and no others', () => {
  const native = binding() as unknown as Record<string, { prototype: object }>;
  const classes: [string, readonly string[]][] = [
    ['NativeSession', session],
    ['NativeStream', stream],
    ['NativeListener', listener],
    ['NativeUdpSocket', udpSocket],
    ['NativeOnionKey', onionKey],
    ['NativeClientKey', clientKey],
  ];
  for (const [name, declared] of classes) {
    const made = native[name];
    assert.ok(made !== undefined, `the addon has no ${name}`);
    assert.deepEqual(members(made.prototype), [...declared].sort(), name);
  }
});

/** Returns options for a session of the addon that keeps nothing. */
function options(name: string, more: Partial<NativeSessionOptions> = {}): NativeSessionOptions {
  return {
    name,
    persist: 'nothing',
    strict: false,
    refuse: [],
    noHostsFile: true,
    reach: { mode: 'direct', bridges: [], relays: true, direct: true, fetch: true },
    bridgeLookup: 'system',
    transports: [],
    ...more,
  };
}

/** Returns the code at the head of an error of the addon. */
function codeOf(error: unknown): string {
  assert.ok(error instanceof Error);
  return error.message.split('\u001f')[0] ?? '';
}

it('names a bridge line it cannot use by its place, not its text', () => {
  const secret = 'not-a-bridge-but-a-secret';
  assert.throws(
    () =>
      binding().NativeSession.open(
        options('addon-bridge', {
          reach: { mode: 'bridges', bridges: [secret], relays: true, direct: true, fetch: true },
        }),
      ),
    (error: Error) => {
      assert.equal(codeOf(error), 'ERR_INVALID_ARG_VALUE');
      assert.match(error.message, /bridge 0/);
      assert.doesNotMatch(error.message, new RegExp(secret));
      return true;
    },
  );
});

it('refuses to purge a name no application can have as an invalid argument', async () => {
  await assert.rejects(binding().purge('bad/name'), (error) => {
    assert.equal(codeOf(error), 'ERR_INVALID_ARG_VALUE');
    return true;
  });
});

it('refuses a second server on an onion address that asks for other clients', async () => {
  // The core joins a further listener to the address as it runs, whatever
  // it asks for; the addon, and the test session with it, refuse instead.
  const service = onion.generateKey();
  const alice = onion.generateClientKey(service.address);
  const bob = onion.generateClientKey(service.address);
  await using session = new TestSession();
  const first = createServer({ session });
  first.listen({ port: 80, onion: { key: service, clientAuth: [alice.publicKey] } });
  await once(first, 'listening');
  const second = createServer({ session });
  second.listen({ port: 81, onion: { key: service, clientAuth: [bob.publicKey] } });
  const [error] = (await once(second, 'error')) as [NodeJS.ErrnoException];
  assert.equal(error.code, 'ERR_INVALID_ARG_VALUE');
  const third = createServer({ session });
  third.listen({ port: 82, onion: { key: service, clientAuth: [alice.publicKey] } });
  await once(third, 'listening');
  third.close();
  first.close();
});
