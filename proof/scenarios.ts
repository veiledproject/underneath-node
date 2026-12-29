// The scenarios of the traced proof: each is a program in `programs/`,
// run under `strace` against the package as npm installs it, with what it
// allows besides Tor.

import type { Allowed } from './trace.ts';

/** A scenario of the proof. */
export interface Scenario {
  /** Its name, which `npm run proof <name>` matches, and its program's. */
  name: string;
  /** What it does, shown as it runs. */
  what: string;
  /** What it allows besides Tor. */
  allowed: Allowed;
  /** Node.js's own options it runs with, before the program. */
  options?: readonly string[];
  /** Whether it must reach a Tor relay. Only `idle` reaches nothing. */
  reaches?: false;
}

/** Node's permission model with no network permission: the lock. */
const LOCK = ['--permission', '--allow-addons', '--allow-fs-read=*'];

export const SCENARIOS: readonly Scenario[] = [
  {
    // What Node.js does with the package loaded and nothing asked of it, on
    // which every allowance for Node.js's own calls rests.
    name: 'idle',
    what: 'every module imported and the addon loaded, with no connection',
    allowed: {},
    reaches: false,
  },
  {
    name: 'fetch',
    what: "fetch of an https page on the default session, which keeps its state as 'default'",
    allowed: { kept: ['default'] },
  },
  {
    name: 'net',
    what: 'underneath/net connecting by name, and writing before the connection is made, and session.metrics()',
    allowed: {},
  },
  {
    name: 'http',
    what: 'underneath/http get',
    allowed: {},
  },
  {
    name: 'dns',
    what: 'dns.lookup, a name that does not exist, and dns.reverse',
    allowed: {},
  },
  {
    name: 'defaults',
    what: "useForDefaults(), then Node's own fetch, http.get and https.get",
    allowed: {},
  },
  {
    name: 'local',
    what: 'a loopback server and a connection to it, directly, beside Tor',
    allowed: { connections: ['127.0.0.1:47001'] },
  },
  {
    name: 'reconnect',
    what: 'session.reconnect() and session.close(), each with a connection open',
    allowed: {},
  },
  {
    name: 'automatic',
    what: 'an automatic session where nothing blocks Tor, which looks nothing up and asks no one',
    allowed: {},
  },
  {
    name: 'onion',
    what: 'a server on an onion address, reached from a second session',
    allowed: {},
  },
  {
    name: 'onion-auth',
    what: 'an onion address with client authorization: its client reaches it, a stranger not',
    allowed: {},
  },
  {
    name: 'kept-state',
    what: 'a session that keeps its state, closed and opened again',
    allowed: { kept: ['proof'] },
  },
  {
    name: 'locked',
    what: 'fetch, net, dns and the defaults under --permission --allow-addons',
    allowed: {},
    options: LOCK,
  },
];

/**
 * Returns the scenarios whose names contain `only`, or every one. Fails if
 * `only` matches none, before anything starts.
 */
export function chosen(only: string | undefined): readonly Scenario[] {
  const found = SCENARIOS.filter((scenario) => only === undefined || scenario.name.includes(only));
  if (found.length === 0) {
    throw new Error(
      `no scenario's name contains ${JSON.stringify(only)}: ${SCENARIOS.map((s) => s.name).join(', ')}`,
    );
  }
  return found;
}
