/**
 * `underneath/testing`: a session for tests, which runs every connection in
 * memory and never starts Tor.
 *
 * Code under test takes a `TestSession` wherever it takes a session: the
 * `session` option of `net`, `dgram`, `tls`, `http`, `https`, `http2`,
 * `dns` and `fetch`, a `Dispatcher`, or `useForDefaults()`. Those modules then run
 * unchanged against in-process handlers, with the same `Socket`, the same
 * events in the same order and the same errors as through Tor.
 *
 * The package loads this module only when a test imports it.
 *
 * @packageDocumentation
 * @module underneath/testing
 */

import type { Server as NodeServer } from 'node:net';

import { invalidArgType, invalidArgValue } from './errors.ts';
import { isIP } from './ip.ts';
import { accepted } from './accept.ts';
import {
  type Bootstrap,
  type Bridges,
  type Deliver,
  type Fault,
  hostKey,
  MemorySession,
  type MemoryStream,
  onionService,
  pathKey,
} from './memory.ts';
import type { Server, Socket } from './net.ts';
import type { ClientKey } from './onion.ts';
import {
  type BridgeStage,
  isStrings,
  type NoBridgesReason,
  type Reach,
  type Way,
} from './reach.ts';
import {
  type Condition,
  type Exposure,
  type Metrics,
  nativeSession,
  type OfflineReason,
  openWith,
  type ReadyEvent,
  Session,
  type SessionEventMap,
  type SessionInterface,
} from './session.ts';

export type { Fault };

/**
 * What a route sends its connections to: a function given the server's end
 * of each connection as a `Socket`, or a server whose `'connection'` event
 * gets it: `net.Server`, `http.Server`, `https.Server`, `tls.Server`, an
 * HTTP/2 server, or a server of this package. A server of Node's own never
 * listens for this: it only gets the connections.
 */
export type RouteHandler = ((socket: Socket) => void) | NodeServer | Server;

/** How a test session's connection to the Tor network goes. */
export interface BootstrapOptions {
  /** Milliseconds each way it tries takes. Default: `0`. */
  delay?: number;
  /**
   * Whether it fails, so that connections through Tor and `ready()` fail
   * with `ERR_UNDERNEATH_TOR_UNREACHABLE`. Default: `false`.
   */
  fails?: boolean;
  /**
   * The ways that do not work, each with the reason its `'notReached'`
   * gives: `{ relays: 'filtered' }`. The start fails if none is left.
   * Default: every way works, but `'fetched'` without `fetchedBridges`.
   */
  notReached?: Readonly<Partial<Record<Way, OfflineReason>>>;
}

/** What a test session starts with. Every option has a default. */
export interface TestSessionOptions {
  /** The session's name. Default: `'test'`. */
  name?: string;
  /** Refuses every exposure, as a session's `strict` does. Default: `false`. */
  strict?: boolean;
  /** The exposures to refuse, as a session's `refuse` does. Default: none. */
  refuse?: readonly Exposure[];
  /**
   * Where connections go, by `'host:port'` (`'[::1]:80'` for an IPv6
   * address, `'….onion:80'` for a valid onion address, which also takes
   * its subdomains) or by the path of a Unix socket or named pipe, which
   * starts with `/`, `\\`, `./` or `../`. `'*:443'` takes every host at a
   * port that has no route of its own, and `'*'` every host at any port. A
   * connection with no route, and no listener of the session, fails as one
   * the destination refuses (`ECONNREFUSED`), or with `ENOTFOUND` for a
   * name nothing in the session knows.
   */
  routes?: Readonly<Record<string, RouteHandler>>;
  /**
   * The addresses each name has. An entry for a name of local form, such
   * as `db.internal`, or with a private address, stands for the hosts file:
   * a scope with `hostsFile: false` does not read it, and a connection by
   * the name goes to its addresses, directly through the gate for a
   * private one. Any other entry, and `'*'`, which answers for every other
   * name but an onion address, stands for the exit relay's answer: it
   * needs the client started, keeps only public addresses, and a
   * connection by the name goes through Tor by name, to the route of the
   * name or of one of its addresses. `session.setHost()` comes before
   * both, as the address book does. `localhost` needs no entry.
   */
  lookups?: Readonly<Record<string, readonly string[]>>;
  /** How the connection to the Tor network goes. Default: at once, and it succeeds. */
  bootstrap?: BootstrapOptions;
  /** How the session may reach the Tor network, as a session's `reach` says. Default: `'direct'`. */
  reach?: Reach;
  /** Bridge lines, short for `reach: { mode: 'bridges', bridges }`, as a session's. Default: none. */
  bridges?: readonly string[];
  /**
   * The bridge lines `fetchBridges()` returns, and an automatic session finds
   * when it asks, or the reason there are none. Nobody is asked. Default:
   * an empty array.
   */
  fetchedBridges?: readonly string[] | NoBridgesReason;
  /**
   * The bridge lines `checkBridge()` fails for, with the stage each fails at.
   * Any other works, and none is connected to. Default: none.
   */
  failingBridges?: Readonly<Record<string, BridgeStage>>;
  /**
   * Addresses for names, as a session's `hosts` gives them: the address
   * book, which comes before `lookups`, as `setHost()` does. Default: none.
   */
  hosts?: Readonly<Record<string, readonly string[]>>;
  /**
   * Keys for onion services that require client authorization, as a
   * session's `clientKeys` gives them, one for each service. Default: none.
   */
  clientKeys?: readonly ClientKey[];
}

let warned = false;

const FAULTS = [
  'refused',
  'notFound',
  'timeout',
  'reset',
  'torUnreachable',
  'wayChanged',
  'gate',
  'latency',
];

const WAYS: readonly string[] = ['relays', 'bridges', 'kept', 'fetched'] satisfies Way[];

const REASONS: readonly string[] = [
  'noNetwork',
  'filtered',
  'torUnreachable',
  'clockSkewed',
  'noRelayList',
  'serverNotFound',
  'other',
] satisfies OfflineReason[];

const STAGES: readonly string[] = [
  'connection',
  'transport',
  'handshake',
  'identity',
  'other',
] satisfies BridgeStage[];

const NO_BRIDGES: readonly string[] = [
  'unreachable',
  'refused',
  'noneForCountry',
  'countryUnknown',
  'tooOften',
  'other',
] satisfies NoBridgesReason[];

/**
 * The events a test makes a session emit, with their arguments: those of a
 * session, where a `'ready'` may leave out its `way`, which is then the first
 * the session tries.
 */
export type TriggerEventMap = Omit<SessionEventMap, 'ready'> & {
  /** The session is connected to the Tor network. */
  ready: [event: Omit<ReadyEvent, 'way'> & Partial<Pick<ReadyEvent, 'way'>>];
};

/**
 * A session for tests: it has the interface of `Session`, and is one, but
 * every connection, listener and lookup runs in memory.
 *
 * It never starts Tor and never opens a socket. Connections go to the
 * session's routes and to servers listening on it; datagrams go to the
 * sockets bound in it at their destination; lookups are answered from its
 * `lookups` table. The gate's rules apply as in a real session: a direct
 * connection to a private address is reported as an `'exposure'` event or
 * refused. `'starting'` and `'ready'` come when something first needs Tor,
 * as they do in a real session.
 *
 * Connections, listeners, lookups and events need no native addon. Making
 * an onion key does: `keepOnionKey()` for a label not yet kept, and the
 * keys of `underneath`'s `onion` module, which a test passes to an onion
 * listener, load the addon of the platform, as in a real session.
 *
 * It keeps onion keys in memory for the process, by its name, so
 * `keepOnionKey()` gives a later test session of the same name the same key,
 * as a later run of a real session would. That is all two test sessions of
 * one name share: each has its own routes, lookups, listeners and client,
 * where real sessions of one name in one process share one client.
 *
 * An onion service in memory is found the moment it listens, and a change
 * to the clients it admits applies to the next connection: there is no
 * descriptor to publish, cache or fetch, and no introduction defence.
 *
 * Even used in production by mistake, it cannot send anything anywhere.
 * Created while `NODE_ENV` is `production`, it warns once, with the code
 * `UNDERNEATH_TEST_SESSION`.
 *
 * @example
 * ```ts
 * import { createServer } from 'node:http';
 * import { fetch } from 'underneath';
 * import { TestSession } from 'underneath/testing';
 *
 * const api = createServer((req, res) => res.end('{"ok":true}'));
 * await using session = new TestSession({ routes: { 'api.example.com:80': api } });
 * const response = await fetch('http://api.example.com/', { session });
 * console.log(await response.json());
 * ```
 */
export class TestSession extends Session implements SessionInterface {
  #memory: MemorySession;

  /**
   * Creates a test session. Nothing runs until it is used.
   *
   * @throws `ERR_INVALID_ARG_TYPE` or `ERR_INVALID_ARG_VALUE` for an option
   *   that cannot be used.
   */
  constructor(options: TestSessionOptions = {}) {
    if (typeof options !== 'object' || (options as unknown) === null) {
      throw invalidArgType('options', 'of type object', options);
    }
    const {
      name,
      strict,
      refuse,
      routes,
      lookups,
      bootstrap,
      reach,
      bridges,
      fetchedBridges,
      failingBridges,
      hosts,
      clientKeys,
    } = options;
    // The session checks these as it checks its own, and gives them to the
    // memory as it gives them to the addon.
    super({
      name: name ?? 'test',
      persist: false,
      ...(strict === undefined ? {} : { strict }),
      ...(refuse === undefined ? {} : { refuse }),
      ...(reach === undefined ? {} : { reach }),
      ...(bridges === undefined ? {} : { bridges }),
      ...(hosts === undefined ? {} : { hosts }),
      ...(clientKeys === undefined ? {} : { clientKeys }),
    });
    const memory = new MemorySession();
    this.#memory = memory;
    openWith(this, (given, keys) => memory.open(given, keys));
    if (bootstrap !== undefined) {
      memory.bootstrap = bootstrapOf(bootstrap);
    }
    memory.bridges = bridgesOf(fetchedBridges, failingBridges);
    for (const [target, handler] of entriesOf(routes, 'options.routes')) {
      this.route(target, handler as RouteHandler);
    }
    for (const [host, addresses] of entriesOf(lookups, 'options.lookups')) {
      if (
        !Array.isArray(addresses) ||
        !addresses.every((address) => typeof address === 'string' && isIP(address) !== 0)
      ) {
        throw invalidArgValue(
          `options.lookups['${host}']`,
          addresses,
          'must be an array of addresses',
        );
      }
      memory.lookupsOf(host, addresses as string[]);
    }
    if (process.env['NODE_ENV'] === 'production' && !warned) {
      warned = true;
      process.emitWarning(
        'A TestSession is in use while NODE_ENV is production. It reaches only the handlers ' +
          'given to it, in memory, so connections made through it go nowhere.',
        { code: 'UNDERNEATH_TEST_SESSION' },
      );
    }
  }

  /**
   * Sends connections to `target`, a `'host:port'` or a path, to `handler`;
   * `null` removes the route.
   *
   * @throws `ERR_INVALID_ARG_VALUE` for a target or handler that cannot be used.
   */
  route(target: string, handler: RouteHandler | null): this {
    const key = targetOf(target, true, 'target');
    if (handler === null) {
      this.#memory.route(key, undefined);
      return this;
    }
    this.#memory.route(key, deliverTo(handler));
    return this;
  }

  /**
   * Makes the next connection or lookup fail with `fault`, or go ahead
   * late for a `latency`. A lookup ignores `refused` and `reset`, which
   * wait for the next connection.
   *
   * @throws `ERR_INVALID_ARG_VALUE` for a fault that is not one.
   */
  failNext(fault: Fault): this {
    this.#memory.failNext(faultOf(fault));
    return this;
  }

  /**
   * Makes every connection to `target` fail with `fault`, until it is
   * called again with `null`. `target` is a `'host:port'`, a path, or a
   * host alone, which covers every port of the host and its lookups. It
   * takes no wildcard: name each host.
   *
   * @throws `ERR_INVALID_ARG_VALUE` for a target or fault that cannot be used.
   */
  failRoute(target: string, fault: Fault | null): this {
    const key = targetOf(target, false, 'target');
    // Faults go by exact target: one for every host would never apply.
    if (key === '*' || key.startsWith('*:')) {
      throw invalidArgValue(
        'target',
        target,
        'must name a host or a path: a fault takes no wildcard',
      );
    }
    this.#memory.failRoute(key, fault === null ? undefined : faultOf(fault));
    return this;
  }

  /**
   * Makes `metrics()` give the figures of `metrics` in place of the
   * session's own, until it is called again: the figures an earlier call
   * gave are dropped, so `{}` leaves none. By itself, a test session knows
   * its condition and its connections, and has no relay, circuit or byte to
   * count.
   *
   * @example
   * ```ts
   * import { TestSession } from 'underneath/testing';
   *
   * const session = new TestSession();
   * session.setMetrics({ condition: 'stalled', relayRoundTrip: 80 });
   * console.log(session.metrics().condition); // stalled
   * ```
   *
   * @throws `ERR_INVALID_ARG_TYPE` or `ERR_INVALID_ARG_VALUE` for a figure
   *   that `metrics()` could not give.
   */
  setMetrics(metrics: Partial<Metrics>): this {
    const figures = figuresOf(metrics);
    // A session gives figures once it is opened.
    nativeSession(this);
    this.#memory.figures = figures;
    return this;
  }

  /**
   * Makes the session emit `event` with `args`, on a later turn of the
   * event loop, as a real session emits what the core reports. A
   * `'ready'` also marks the session as connected to the Tor network.
   *
   * @example
   * ```ts
   * import { TestSession } from 'underneath/testing';
   *
   * const session = new TestSession();
   * session.on('offline', ({ reason }) => console.log('offline:', reason));
   * session.trigger('offline', { reason: 'noNetwork' });
   * ```
   */
  trigger<K extends keyof SessionEventMap>(event: K, ...args: TriggerEventMap[K]): void {
    // Opening the session subscribes it to its events, as a real one does.
    nativeSession(this);
    const [fields] = args as unknown[];
    this.#memory.inject({ kind: event, ...(fields as Record<string, string> | undefined) });
  }
}

function entriesOf(record: unknown, name: string): [string, unknown][] {
  if (record === undefined) {
    return [];
  }
  if (typeof record !== 'object' || record === null) {
    throw invalidArgType(name, 'of type object', record);
  }
  return Object.entries(record);
}

/** Returns the key a target is matched by, or throws for one that is not a target. */
function targetOf(target: unknown, needsPort: boolean, name: string): string {
  if (typeof target !== 'string' || target === '') {
    throw invalidArgValue(name, target, 'must be a non-empty string');
  }
  if (target === '*') {
    return target;
  }
  // A path, absolute or relative, matched as the file it names.
  if (/^(\/|\\|\.\.?[/\\])/.test(target)) {
    return pathKey(target);
  }
  const port = /^(.*):(\d{1,5})$/.exec(target);
  if (port?.[1] !== undefined && port[2] !== undefined && !/^[^[]*:.*:/.test(port[1])) {
    const number = Number(port[2]);
    const host = port[1];
    if (number > 65535 || host === '') {
      throw invalidArgValue(name, target, "must be 'host:port' or a path");
    }
    const key = onionKey(hostKey(host), target, name);
    return isIP(key) === 6 ? `[${key}]:${String(number)}` : `${key}:${String(number)}`;
  }
  if (needsPort) {
    throw invalidArgValue(name, target, "must be 'host:port' or a path");
  }
  return onionKey(hostKey(target), target, name);
}

/** Returns the onion service an onion host names, which connections to it are matched by; any other host as it is. */
function onionKey(host: string, target: string, name: string): string {
  if (host !== '*' && host.endsWith('.onion')) {
    const service = onionService(host);
    if (service === undefined) {
      throw invalidArgValue(name, target, 'names no valid onion address');
    }
    return service;
  }
  return host;
}

/** Returns what hands each connection of a route to `handler`. */
function deliverTo(handler: unknown): Deliver {
  if (typeof handler === 'function') {
    const call = handler as (socket: Socket) => void;
    return (end: MemoryStream, onion: boolean) => {
      call(accepted(end, onion, false));
    };
  }
  const server = handler as { emit?: unknown; allowHalfOpen?: unknown } | null;
  if (typeof server !== 'object' || server === null || typeof server.emit !== 'function') {
    throw invalidArgValue('handler', handler, 'must be a function or a server');
  }
  const emitter = server as { emit(event: 'connection', socket: Socket): boolean };
  return (end: MemoryStream, onion: boolean) => {
    // Node's own servers may keep a connection half open, as `http.Server`
    // does; the socket follows the server's choice.
    emitter.emit('connection', accepted(end, onion, server.allowHalfOpen === true));
  };
}

function nonNegative(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

/** Whether `value` is absent or a count: a whole number, zero or more. */
function count(value: unknown): boolean {
  return value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);
}

/** Returns `fault` checked, or throws Node's error for one that is not a fault. */
function faultOf(fault: unknown): Fault {
  const given = (typeof fault === 'object' && fault !== null ? fault : {}) as Record<
    string,
    unknown
  >;
  const kind = given['kind'];
  const valid =
    typeof kind === 'string' &&
    FAULTS.includes(kind) &&
    nonNegative(given['after']) &&
    count(given['afterBytes']) &&
    (kind !== 'latency' || (given['ms'] !== undefined && nonNegative(given['ms']))) &&
    (kind !== 'gate' ||
      ['loopback', 'localNetwork', 'unixSocket', 'namedPipe', 'pluggableTransport'].includes(
        given['exposure'] as string,
      ));
  if (!valid) {
    throw invalidArgValue('fault', fault, 'is not a fault');
  }
  return { ...given } as Fault;
}

/** The figures `metrics()` gives, and whether each can be `null`. */
const FIGURES: Readonly<Record<Exclude<keyof Metrics, 'condition'>, boolean>> = {
  relayConnections: false,
  relayRoundTrip: true,
  circuitsReady: false,
  circuitsBuilding: false,
  circuitsBuilt: false,
  circuitsFailed: false,
  circuitBuildTime: true,
  connectionsOpened: false,
  connectionsFailed: false,
  connectionsRetried: false,
  connectTime: true,
  onionConnectionsOpened: false,
  onionConnectionsFailed: false,
  onionConnectionsRetried: false,
  onionConnectTime: true,
  bytesReceived: false,
  bytesSent: false,
};

const CONDITIONS: readonly Condition[] = [
  'notStarted',
  'starting',
  'online',
  'stalled',
  'offline',
  'suspended',
];

/** Returns the figures a test gives, checked, without those that are `undefined`. */
function figuresOf(metrics: unknown): Partial<Metrics> {
  if (typeof metrics !== 'object' || metrics === null) {
    throw invalidArgType('metrics', 'of type object', metrics);
  }
  const given = Object.entries(metrics).filter(([, figure]) => figure !== undefined);
  for (const [name, figure] of given) {
    const valid =
      name === 'condition'
        ? CONDITIONS.includes(figure as Condition)
        : Object.hasOwn(FIGURES, name) &&
          (FIGURES[name as keyof typeof FIGURES]
            ? figure === null || nonNegative(figure)
            : count(figure));
    if (!valid) {
      throw invalidArgValue(`metrics.${name}`, figure, 'is not a figure of metrics()');
    }
  }
  return Object.fromEntries(given);
}

/** Whether `value` is absent or an object whose keys and values are among those given. */
function maps(value: unknown, values: readonly string[], keys?: readonly string[]): boolean {
  return (
    value === undefined ||
    (typeof value === 'object' &&
      value !== null &&
      Object.entries(value).every(
        ([key, given]) =>
          values.includes(given as string) && (keys === undefined || keys.includes(key)),
      ))
  );
}

/** Returns what a test says of bridges checked. An error shows no line, since real ones are secrets. */
function bridgesOf(fetched: unknown, failing: unknown): Bridges {
  if (fetched !== undefined && !NO_BRIDGES.includes(fetched as string) && !isStrings(fetched)) {
    throw invalidArgValue(
      'options.fetchedBridges',
      fetched,
      `must be an array of strings or one of ${NO_BRIDGES.join(', ')}`,
      true,
    );
  }
  if (!maps(failing, STAGES)) {
    throw invalidArgValue(
      'options.failingBridges',
      failing,
      `must give each line one of ${STAGES.join(', ')}`,
      true,
    );
  }
  return {
    fetched: Array.isArray(fetched)
      ? [...(fetched as string[])]
      : ((fetched as NoBridgesReason | undefined) ?? []),
    failing: { ...(failing as Record<string, BridgeStage> | undefined) },
  };
}

function bootstrapOf(bootstrap: unknown): Bootstrap {
  const given = (typeof bootstrap === 'object' && bootstrap !== null ? bootstrap : null) as Record<
    string,
    unknown
  > | null;
  if (
    given === null ||
    !nonNegative(given['delay']) ||
    (given['fails'] !== undefined && typeof given['fails'] !== 'boolean') ||
    !maps(given['notReached'], REASONS, WAYS)
  ) {
    throw invalidArgValue(
      'options.bootstrap',
      bootstrap,
      'must be { delay?, fails?, notReached? }',
    );
  }
  return {
    delay: (given['delay'] as number | undefined) ?? 0,
    fails: given['fails'] === true,
    notReached: { ...(given['notReached'] as Bootstrap['notReached'] | undefined) },
  };
}

/** The module's members, as its default export, in the way Node's modules have one. */
export interface TestingModule {
  /** The same as {@link TestSession}. */
  TestSession: typeof TestSession;
}

/** The module, as `import testing from 'underneath/testing'` gives it. */
const testing: TestingModule = { TestSession };

export default testing;
