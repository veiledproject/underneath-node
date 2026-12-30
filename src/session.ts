/**
 * Sessions: the Tor client every connection of this package goes through,
 * with the rules for what may go around it.
 *
 * @packageDocumentation
 */

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { isAbsolute } from 'node:path';

import {
  binding,
  type NativeClientKey,
  type NativeEvent,
  type NativeLookup,
  type NativeMetrics,
  type NativeReach,
  type NativeScope,
  type NativeSession,
  type NativeSessionOptions,
} from './binding.ts';
import { abortError, codedError, fromNative, invalidArgType, invalidArgValue } from './errors.ts';
import { isIP } from './ip.ts';
import { isNetworkLocked } from './lock.ts';
import { ClientKey, nativeClientKey, type OnionKey, onionKeyOf } from './onion.ts';
import {
  type BridgeLookup,
  type BridgeRequest,
  checkLines,
  checkLookup,
  isStrings,
  lookupName,
  lookupSink,
  type Reach,
  reachOf,
  requestOf,
  type Way,
} from './reach.ts';

/**
 * Something that leaves Tor's protection, which the gate admits and
 * reports unless the session refuses it.
 *
 * - `loopback`: a connection or listener on a loopback address. It stays
 *   on this machine.
 * - `localNetwork`: one on a local network address. The local network
 *   sees it, and a VPN or a gateway can carry it further.
 * - `unixSocket`: a Unix socket, which leads wherever the process at the
 *   other end takes it.
 * - `namedPipe`: a named pipe on this machine.
 * - `pluggableTransport`: a program the Tor client starts, which makes
 *   its own connections.
 */
export type Exposure =
  'loopback' | 'localNetwork' | 'unixSocket' | 'namedPipe' | 'pluggableTransport';

const EXPOSURES: readonly Exposure[] = [
  'loopback',
  'localNetwork',
  'unixSocket',
  'namedPipe',
  'pluggableTransport',
];

/**
 * A pluggable transport's program, which the Tor client starts to reach
 * bridges. obfs4, webtunnel, meek, dnstt and snowflake are built in and need
 * none; a program given for one of them is used in its place.
 */
export interface Transport {
  /** The program's full path. */
  path: string;
  /** The transport names it provides, such as `conjure`. */
  protocols: readonly string[];
  /** The arguments the program is started with, after its path. Default: none. */
  args?: readonly string[];
}

/** What a session starts with. Every option has a default. */
export interface SessionOptions {
  /**
   * The application's name, which keeps its state apart from other
   * applications'. It is folded to lower case, and must be a plain file
   * name on every system: letters, digits, `-`, `_` and `.`, at most 64
   * bytes, not starting or ending with a dot, and not a name Windows
   * reserves for a device, such as `con`. One session of a name is open in
   * a process at a time; every `Session` of that name, in any worker,
   * shares it, and must be given the same options. Default: `'default'`.
   */
  name?: string;
  /**
   * What is kept between runs so the next one connects faster: `true` keeps
   * what the session learned of the Tor network; `'freshGuards'` keeps it
   * but chooses the relays it enters the network through afresh; `false`
   * keeps nothing. Default: `true`.
   */
  persist?: boolean | 'freshGuards';
  /** Refuses every exposure. Default: `false`. */
  strict?: boolean;
  /** The exposures to refuse. Default: none. */
  refuse?: readonly Exposure[];
  /**
   * The hosts file to read in place of the system's, or `false` to read
   * none. Default: the system's.
   */
  hostsFile?: string | false;
  /**
   * How the session may reach the Tor network: `'direct'`, by the relays the
   * network lists; `'automatic'`, by whatever works; or an object that names
   * bridges or sets what an automatic session may do. `setReach()` changes
   * it later, and a further `Session` of the name then has to give the one in
   * force, or none if the session was opened with none. Default: `'direct'`.
   */
  reach?: Reach;
  /**
   * Bridge lines, as Tor gives them out, for a network that blocks Tor: short
   * for `reach: { mode: 'bridges', bridges }`. An empty array changes
   * nothing. It cannot be set together with `reach`. Default: none.
   */
  bridges?: readonly string[];
  /**
   * Who looks up the names that reaching Tor takes, which is done outside
   * Tor: those of the servers a bridge's line names, and of the service that
   * gives bridges. `true` asks the system's resolver, whose last answers
   * the session remembers in memory for when a lookup fails; a function is
   * asked in its place, and `false` has nobody asked: a bridge that needs a
   * lookup is then refused, on first use. No name the application connects to
   * or looks up is ever among them. Another `Session` of the name must give
   * the same function. Default: `true`.
   */
  bridgeLookup?: boolean | BridgeLookup;
  /** The programs of the bridges' transports that are not built in. */
  transports?: readonly Transport[];
  /**
   * Refuses to start unless Node's permission model locks Node's own
   * networking (`node --permission --allow-addons`, Node.js 25 or later),
   * so that nothing in the process can connect around Tor through Node.js.
   * Default: `false`.
   */
  requireLock?: boolean;
  /**
   * The folder the state and its onion keys are kept in, a full path, in
   * place of the user's cache folder: for a host whose home folder cannot
   * be written, such as AWS Lambda, where only `/tmp` can. Default: the
   * user's cache folder.
   */
  stateDir?: string;
  /**
   * The folder, a full path that exists, that the session's working folder
   * is made in, in place of memory or the system's temporary folder.
   * Default: chosen by the session.
   */
  workDir?: string;
  /**
   * The identity the state and onion keys are sealed for, 16 bytes to
   * 1 KiB, in place of the one the session detects from the user and the
   * machine. With it, the same identity and name open the kept onion keys
   * on any machine. A secret is better than an identifier: 32 random bytes
   * kept in the platform's key store. Default: the detected identity.
   */
  identity?: Uint8Array;
  /**
   * The keys for onion services that require client authorization, from
   * `onion.generateClientKey()`, `onion.importClientKey()` or
   * `onion.readClientKeys()`, one for each service. They are held in memory
   * only. The `Session` that opens the session gives them, and every other
   * `Session` of the name must name the same ones. Default: none.
   */
  clientKeys?: readonly ClientKey[];
  /**
   * Addresses for names, as a hosts file gives them, so a connection to one
   * of these names looks nothing up: `{ 'printer.lan': ['192.168.1.20'] }`.
   * A private address is reached directly, through the gate; a public one
   * through Tor, by address. `setHost()` and `deleteHost()` change them
   * later. The `Session` that opens the session gives them, and every
   * other `Session` of the name must name the same ones. Default: none.
   */
  hosts?: Readonly<Record<string, readonly string[]>>;
}

/**
 * The rules of a scope of a session, from `session.with()`. Each is added
 * to the session's: a scope may refuse more than its session, never less.
 */
export interface ScopeOptions {
  /**
   * Keeps the scope's connections through Tor on circuits of their own, kept
   * for this key, which no connection under another key shares: the exit
   * relay cannot tell from the circuit that the two keys' traffic comes
   * from one client. For an application that acts for several users or
   * accounts at once. Default: each host's own circuit. It replaces the
   * `fresh` of the scope it is made from.
   */
  isolation?: string;
  /**
   * Gives each of the scope's connections and lookups through Tor a circuit
   * of its own, which no other connection or lookup shares, so no two of
   * them can be linked by their circuit, such as connections on behalf of
   * different peers. It is slower: each connection waits for a circuit to be
   * built for it. Two circuits may still pass through the same relays. It
   * replaces the `isolation` of the scope it is made from, and
   * cannot be set together with `isolation`. A connection opened with
   * `beside` goes on the circuit of the socket it names, as it asks.
   * Default: `false`.
   */
  fresh?: boolean;
  /**
   * A client key for one onion service that requires client authorization,
   * which the scope's connections to that service use, and no other
   * connections. The Tor client holds it only while such a connection is
   * being made, and lets go of it once the last of them has been made,
   * whether or not it worked, so there is nothing to remove later. The
   * scope keeps its own copy of the key, for its later connections and its
   * scopes, until it is closed and no longer referenced, and the client may
   * keep the service's descriptor, read with the key, until it expires. It
   * replaces the `clientKey` of the
   * scope it is made from. The client holds one key for a service at a
   * time: while another key for the same service is in use, given with
   * `session.addClientKey()` or by another scope, a connection fails with
   * `ERR_UNDERNEATH_ONION_KEY_IN_USE`. Scopes that hold the same key do
   * not conflict.
   */
  clientKey?: ClientKey;
  /**
   * Makes the scope's lookups give only IPv4 (`4`) or IPv6 (`6`) addresses,
   * as `dns.lookup`'s `family` does, and makes its connections by name
   * through Tor go to an exit relay that reaches that family and ask it for
   * that family alone.
   */
  family?: 4 | 6;
  /** Exposures the scope refuses, beyond those the session refuses. */
  refuse?: readonly Exposure[];
  /** Refuses every exposure in the scope. */
  strict?: boolean;
  /** `false` reads no hosts file in the scope; the session's `hosts` still answer. */
  hostsFile?: false;
  /**
   * The exit relay, the relay that connects to the destination, of the
   * scope's connections through Tor. Set one of `keep`, `share` and
   * `ports`; a scope of a scope keeps its parent's. Each rule is a
   * preference: where it cannot be met, such as when a kept path has
   * closed or its exit relay refuses the port, the connection takes the
   * path it would otherwise take.
   */
  exit?: {
    /**
     * Keeps one exit relay for each host, so a server sees the scope's
     * connections come from one address, as a site may expect of one
     * login. A kept path lasts while connections come at least once every
     * thirty minutes; if it closes, the next connection keeps another.
     * `session.renewCircuits()` lets go of the kept ones.
     */
    keep?: boolean;
    /**
     * Uses the exit relay that a `keep` or `ports` connection to the same
     * address kept, where it can. It applies to connections by address.
     */
    share?: boolean;
    /**
     * Picks an exit relay that also allows these ports, kept for `share`,
     * for a protocol that opens more connections to a server on ports it
     * learns later, such as FTP's. It applies to connections by address; a
     * connection by name takes its own path. At most 64 different ports, or
     * `ERR_INVALID_ARG_VALUE`.
     */
    ports?: readonly number[];
  };
}

/** An exposure the gate admitted. */
export interface ExposureEvent {
  /** What left Tor's protection. */
  exposure: Exposure;
  /** Where it went: an address and port, a path, or a program. */
  to: string;
}

/** How the session connected to the Tor network, given with `'ready'`. */
export interface ReadyEvent {
  /** The way the session reaches the Tor network by. */
  way: Way;
  /**
   * Whether the session started from what it kept from its last run:
   * `false` for a first start, and for one whose kept state was discarded
   * or could not be kept.
   */
  fromKeptState: boolean;
  /**
   * How long the call that started the session took, in milliseconds, from
   * `'starting'`. A start that an earlier call began and left unfinished
   * counts from this call.
   */
  took: number;
}

/** Why the session cannot reach the Tor network, as far as it can tell. */
export type OfflineReason =
  | 'noNetwork'
  | 'filtered'
  | 'torUnreachable'
  | 'clockSkewed'
  | 'noRelayList'
  | 'serverNotFound'
  | 'other';

/** The events of a session, with their arguments. */
export interface SessionEventMap {
  /** The session is connecting to the Tor network. */
  starting: [];
  /** The session tries to reach the Tor network by a way. */
  trying: [
    event: {
      /** The way being tried. */
      way: Way;
    },
  ];
  /**
   * The session could not reach the Tor network by a way, and has left it.
   * Another `'trying'` follows if there is another way to try. There is none
   * without a network, and no bridge is asked for with a wrong clock. The
   * start then fails.
   */
  notReached: [
    event: {
      /** The way that was left. */
      way: Way;
      /** Why, as far as the session can tell. */
      reason: OfflineReason;
    },
  ];
  /** Connections can be made. Only an automatic session has connected to the Tor network by then for certain. */
  ready: [event: ReadyEvent];
  /** What the session kept from its last run could not be used, and was discarded. */
  stateDiscarded: [];
  /** The session was asked to keep its state, but cannot this run. */
  stateNotKept: [];
  /** The gate admitted something outside Tor. */
  exposure: [event: ExposureEvent];
  /** The Tor network recommends a newer release of the package. */
  outdated: [
    event: {
      /** What this build lacks, in Tor's notation of its subprotocols, such as `Link=6`. */
      lacking: string;
    },
  ];
  /** The Tor network no longer accepts this release, and the session has disconnected. */
  obsolete: [
    event: {
      /** What this build lacks, in Tor's notation of its subprotocols. */
      lacking: string;
    },
  ];
  /** An onion address the session listens on is published. */
  reachable: [
    event: {
      /** The onion address. */
      address: string;
    },
  ];
  /**
   * An onion address the session listens on cannot be reached. Before its
   * first `'reachable'`, the session has given it up, until it is listened
   * on anew; after it, the session usually keeps trying.
   */
  unreachable: [
    event: {
      /** The onion address. */
      address: string;
    },
  ];
  /** The session has lost the Tor network. */
  offline: [
    event: {
      /** Why, as far as the session can tell. */
      reason: OfflineReason;
    },
  ];
  /** The session has the Tor network again. */
  online: [];
  /** A direct connection the gate admitted failed. */
  connectFailed: [
    event: {
      /** The address and port it was to. */
      to: string;
      /** The address and port it was from, where one was bound. */
      from?: string;
    },
  ];
  /** Something from a public address reached a listener, and was dropped. */
  dropped: [
    event: {
      /** The public address and port it came from. */
      from: string;
    },
  ];
}

/**
 * What a session's way into the Tor network is like, in `Metrics`.
 *
 * - `notStarted`: the session has not started, or has closed, or a change
 *   of its way failed and nothing tries again until the next connection.
 * - `starting`: it is connecting to the Tor network.
 * - `online`: it carries traffic, as far as it knows.
 * - `stalled`: the relay it enters by has gone silent, and the session is
 *   finding out whether the relay or the network is gone. New connections
 *   wait, for a few seconds mostly.
 * - `offline`: it cannot carry traffic, and keeps trying.
 * - `suspended`: `suspend()` put it to sleep, and the next connection wakes
 *   it.
 */
export type Condition = 'notStarted' | 'starting' | 'online' | 'stalled' | 'offline' | 'suspended';

/**
 * How a session's connections fare at one moment, from `session.metrics()`.
 *
 * The totals begin with the session and only grow, so the difference of two
 * readings is what happened between them. Times are in milliseconds, and
 * `null` until there is something to go by. Connections outside Tor are in
 * none of the figures.
 */
export interface Metrics {
  /** What the session's way into the Tor network is like. */
  condition: Condition;
  /** How many connections to relays are open now. One or two are usual. */
  relayConnections: number;
  /**
   * How long data takes to the first relay and back, as the system last
   * measured it. `null` where the system does not say, while no relay is
   * connected, and where a program of `transports` carries the connection.
   */
  relayRoundTrip: number | null;
  /** How many circuits to exit relays are built and not used yet. */
  circuitsReady: number;
  /** How many circuits to exit relays are being built. */
  circuitsBuilding: number;
  /** How many circuits to exit relays were built, in total. */
  circuitsBuilt: number;
  /** How many circuits to exit relays could not be built, in total. */
  circuitsFailed: number;
  /** How long a circuit to an exit relay takes to build: the median of the last ones. */
  circuitBuildTime: number | null;
  /**
   * How many connections through an exit relay were opened, in total. One
   * made with `early` counts at once, whatever becomes of it. Lookups are
   * not counted.
   */
  connectionsOpened: number;
  /**
   * How many connections through an exit relay failed to open, in total.
   * Each address that is tried counts for itself.
   */
  connectionsFailed: number;
  /** How often a connection or a lookup was tried on another circuit, in total. */
  connectionsRetried: number;
  /**
   * How long a connection through an exit relay takes to open, with all its
   * tries: the median of the last ones, without those made with `early`.
   */
  connectTime: number | null;
  /** How many connections to onion services were opened, in total. */
  onionConnectionsOpened: number;
  /** How many connections to onion services failed to open, in total. */
  onionConnectionsFailed: number;
  /** How often an onion service that had not answered was asked again, in total. */
  onionConnectionsRetried: number;
  /** How long a connection to an onion service takes to open: the median of the last ones. */
  onionConnectTime: number | null;
  /** How many bytes came from relays, in total, with all that Tor itself sends. */
  bytesReceived: number;
  /** How many bytes went to relays, in total, counted as those received are. */
  bytesSent: number;
}

/** The options of `session.checkBridge()`. */
export interface CheckBridgeOptions {
  /** Ends the trial, which then fails with an `AbortError`. */
  signal?: AbortSignal;
}

/** What `session.fetchBridges()` asks the Tor Project for, and how. */
export interface FetchBridgesOptions extends BridgeRequest {
  /** Ends the request, which then fails with an `AbortError`. */
  signal?: AbortSignal;
}

/**
 * The members of a session, which `Session` and the test session of
 * `underneath/testing` both have, so that code written for one works with
 * the other.
 */
export interface SessionInterface extends EventEmitter {
  /** The application's name the session keeps its state under, folded to lower case. */
  readonly name: string;
  /** Whether the session has connected to the Tor network and not closed since. */
  readonly started: boolean;
  /** The way the session reaches the Tor network by, or `null` before it has started. */
  readonly way: Way | null;
  /** Returns how the session's connections fare now. */
  metrics(): Metrics;
  /** Whether `close()` has been called. */
  readonly closed: boolean;
  /** Connects to the Tor network, if the session has not, and resolves once it can make connections through Tor. */
  ready(): Promise<void>;
  /** Closes the session. Calling it again waits for the same close. */
  close(): Promise<void>;
  /** Closes the session at once, for an `'exit'` listener. */
  closeSync(): void;
  /** Returns the onion key the session keeps under `label`, made the first time. */
  keepOnionKey(label: string): Promise<OnionKey>;
  /** Wipes the onion key kept under `label`; its address is lost for good. */
  wipeOnionKey(label: string): Promise<void>;
  /** Puts the next connections on circuits apart from those before. */
  renewCircuits(): void;
  /** Puts the Tor client to sleep while the application cannot use the network. */
  suspend(): void;
  /** Wakes the Tor client that `suspend()` put to sleep. */
  resume(): void;
  /** Tells the session the machine's network changed. */
  networkChanged(): void;
  /** Has the Tor client connect to its relays anew, ending the connections it replaces. */
  reconnect(): Promise<void>;
  /** Changes how the session reaches the Tor network. */
  setReach(reach: Reach): Promise<void>;
  /** Tries a bridge apart from the session's own connection, and resolves to the milliseconds it took. */
  checkBridge(line: string, options?: CheckBridgeOptions): Promise<number>;
  /** Returns the lines of the bridges the Tor Project gives, in the order to try them. */
  fetchBridges(request?: FetchBridgesOptions): Promise<string[]>;
  /** Returns a scope of the session: the same client, with rules of its own. */
  with(options: ScopeOptions): Session;
  /** Gives `addresses` for `name`, as a hosts file would. */
  setHost(name: string, addresses: readonly string[]): void;
  /** Forgets the addresses given for `name`, and returns whether any were given. */
  deleteHost(name: string): boolean;
  /** Adds the key for an onion service that requires client authorization. */
  addClientKey(key: ClientKey): void;
  /** Removes the key of the onion service at `address`. */
  removeClientKey(address: string): void;
  /** Closes the session, for `await using`. */
  [Symbol.asyncDispose](): Promise<void>;
  /** Adds `listener` for the session's event `event`. */
  on<K extends keyof SessionEventMap>(
    event: K,
    listener: (...args: SessionEventMap[K]) => void,
  ): this;
  /** Adds `listener` for the next time the session emits `event`. */
  once<K extends keyof SessionEventMap>(
    event: K,
    listener: (...args: SessionEventMap[K]) => void,
  ): this;
  /** Removes `listener` for the session's event `event`. */
  off<K extends keyof SessionEventMap>(
    event: K,
    listener: (...args: SessionEventMap[K]) => void,
  ): this;
  /** Adds `listener` for the session's event `event`, as `on()` does. */
  addListener<K extends keyof SessionEventMap>(
    event: K,
    listener: (...args: SessionEventMap[K]) => void,
  ): this;
  /** Removes `listener` for the session's event `event`, as `off()` does. */
  removeListener<K extends keyof SessionEventMap>(
    event: K,
    listener: (...args: SessionEventMap[K]) => void,
  ): this;
  /** Adds `listener` for `event` before the others. */
  prependListener<K extends keyof SessionEventMap>(
    event: K,
    listener: (...args: SessionEventMap[K]) => void,
  ): this;
  /** Adds `listener` for the next `event`, before the others. */
  prependOnceListener<K extends keyof SessionEventMap>(
    event: K,
    listener: (...args: SessionEventMap[K]) => void,
  ): this;
}

// Each session's handle on the addon, kept here so no other module, and no
// user, reaches it except through `nativeSession`.
const natives = new WeakMap<Session, () => NativeSession>();

// What opens a session's handle in place of the addon, for the test session
// of `underneath/testing`, which runs every connection in memory.
const openers = new WeakMap<Session, Opener>();

/**
 * Opens a session's handle with `options`, and gives a session it starts
 * `clientKeys`, as the addon's `NativeSession.open` does.
 */
type Opener = (
  options: NativeSessionOptions,
  clientKeys: NativeClientKey[],
  lookup?: (question: NativeLookup) => void,
) => NativeSession;

/**
 * Makes `session` open its handle with `opener` in place of the addon. Called
 * by the test session's constructor, before anything can open it.
 *
 * @internal
 */
export function openWith(session: Session, opener: Opener): void {
  openers.set(session, opener);
}

// What opens the handle of every session that has no opener of its own, in
// place of the addon: set only by the package's own checks, which must reach
// no network.
let everyOpener: ((options: NativeSessionOptions) => NativeSession) | undefined;

/**
 * Makes every session without an opener of its own open its handle with
 * `opener`, or with the addon again for `undefined`. Each handle `opener`
 * returns is a new session's, which the session then gives its names and
 * client keys. For the package's own
 * checks: the doctests, which run every example in memory, and the tests,
 * which make the default session refuse to open. The doctests' world loads
 * it from the built package, where Knip does not look.
 *
 * @internal
 * @doctest
 */
export function openEveryWith(
  opener: ((options: NativeSessionOptions) => NativeSession) | undefined,
): void {
  everyOpener = opener;
}

// The sessions open in this process, closed when it exits.
const open = new Set<Session>();
let closingAtExit = false;

/**
 * Closes every open session as the process exits, sealing its state. A
 * session that fails to close does not keep the others open; the first
 * failure is thrown once every session has been tried.
 */
function closeAtExit(): void {
  let first: unknown;
  let failed = false;
  for (const session of open) {
    try {
      session.closeSync();
    } catch (failure) {
      if (!failed) {
        failed = true;
        first = failure;
      }
    }
  }
  if (failed) {
    throw first;
  }
}

// What holds connections of a session that outlive a request, such as the
// pools of its agents and dispatchers, to be let go of when it closes.
const holders = new WeakMap<Session, Set<WeakRef<{ destroy(): unknown }>>>();

/**
 * Makes `holder` be destroyed when `session` closes, so that no connection
 * it keeps carries a request after the session is closed. It is held
 * weakly.
 *
 * @internal
 */
export function closeWith(session: Session, holder: { destroy(): unknown }): void {
  let held = holders.get(session);
  if (held === undefined) {
    held = new Set();
    holders.set(session, held);
  }
  for (const ref of held) {
    if (ref.deref() === undefined) {
      held.delete(ref);
    }
  }
  held.add(new WeakRef(holder));
}

/** Destroys what holds connections of `session`. */
function letGo(session: Session): void {
  const held = holders.get(session);
  holders.delete(session);
  for (const ref of held ?? []) {
    try {
      const destroyed = ref.deref()?.destroy();
      if (destroyed instanceof Promise) {
        destroyed.catch(() => undefined);
      }
    } catch {
      // A pool that cannot be destroyed is already gone.
    }
  }
}

/**
 * A session: the Tor client every connection made through it uses, and the
 * rules for what may go around it.
 *
 * Creating one does nothing yet: it opens the client on first use, and
 * connects to the Tor network when a connection first needs it. Close it
 * with `close()`, or with `await using`. Every session still open is closed
 * when the process exits.
 *
 * @example
 * ```ts
 * import { fetch, Session } from 'underneath';
 *
 * await using session = new Session({ name: 'my-app', refuse: ['localNetwork'] });
 * session.on('exposure', ({ exposure, to }) => console.warn(`${exposure} to ${to}`));
 * const response = await fetch('https://example.com/', { session });
 * console.log(response.status);
 * ```
 */
export class Session extends EventEmitter implements SessionInterface {
  /**
   * The application's name the session keeps its state under, folded to
   * lower case as the session folds it: `new Session({ name: 'MyApp' })`
   * is the session `'myapp'`.
   */
  readonly name: string;
  #options: SessionOptions;
  // How it may reach the Tor network, as it was checked, for the addon.
  #reach: NativeReach | undefined;
  #native: NativeSession | undefined;
  #closed = false;
  #closing: Promise<void> | undefined;
  // The last figures, once the session has closed.
  #final: Metrics | undefined;
  // The exit rule this session or scope sets, which its scopes keep.
  #exit: ExitMode | undefined;
  // The number of the last call that a signal can end.
  #calls = 0;

  /**
   * Creates a session. Nothing starts until it is used.
   *
   * @throws `ERR_INVALID_ARG_TYPE` or `ERR_INVALID_ARG_VALUE` for an option
   *   that cannot be used.
   */
  constructor(options: SessionOptions = {}) {
    super();
    const given = read(options);
    checkOptions(given);
    // Folded as the core folds it, ASCII letters alone, so two sessions of
    // one application have one name.
    this.name = (given.name ?? 'default').replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    this.#options = snapshot(given);
    this.#reach = nativeReach(given);
    natives.set(this, () => this.#open());
  }

  /**
   * Whether the session has connected to the Tor network and not closed
   * since. It stays `true` while the session is offline, since the client
   * keeps trying on its own; `'offline'` and `'online'` tell how that goes.
   */
  get started(): boolean {
    return this.#native?.started ?? false;
  }

  /**
   * The way the session reaches the Tor network by, or `null` before it has
   * started and while it changes from one way to another.
   */
  get way(): Way | null {
    return (this.#native?.way ?? null) as Way | null;
  }

  /**
   * Returns how the session's connections fare now, for an application that
   * shows it. It reads what the session knows, starts nothing and sends
   * nothing, so it can be called every second. A scope gives the figures of
   * its session, not of its own connections. After `close()`, the totals and
   * times stay as they were when it was called.
   *
   * No figure names a server or a relay. Kept over time, they still show
   * when the application was in use and how much it moved, so treat what you
   * store of them as you would a log.
   *
   * @example
   * ```ts
   * import { Session } from 'underneath';
   *
   * const session = new Session({ name: 'my-app' });
   * const { condition, circuitsReady, connectTime } = session.metrics();
   * console.log(`${condition}, ${String(circuitsReady)} circuits ready`);
   * if (connectTime !== null) {
   *   console.log(`a connection takes ${connectTime.toFixed()} ms to open`);
   * }
   * ```
   */
  metrics(): Metrics {
    return this.#final === undefined ? metricsOf(this.#native?.metrics()) : { ...this.#final };
  }

  // Keeps the figures of a session that is about to close.
  #finish(): void {
    this.#final = {
      ...this.metrics(),
      condition: 'notStarted',
      relayConnections: 0,
      relayRoundTrip: null,
      circuitsReady: 0,
      circuitsBuilding: 0,
    };
  }

  /** Whether `close()` has been called. */
  get closed(): boolean {
    return this.#closed;
  }

  // Each method that takes an event names it from the session's events
  // alone, whatever the installed declarations of Node.js allow, so a
  // misspelt event fails to compile rather than never firing.

  /** Adds `listener` for the session's event `event`. */
  override on<K extends keyof SessionEventMap>(
    event: K,
    listener: (...args: SessionEventMap[K]) => void,
  ): this {
    return super.on(event, listener as never);
  }

  /** Adds `listener` for the next time the session emits `event`. */
  override once<K extends keyof SessionEventMap>(
    event: K,
    listener: (...args: SessionEventMap[K]) => void,
  ): this {
    return super.once(event, listener as never);
  }

  /** Removes `listener` for the session's event `event`. */
  override off<K extends keyof SessionEventMap>(
    event: K,
    listener: (...args: SessionEventMap[K]) => void,
  ): this {
    return super.off(event, listener as never);
  }

  /** Adds `listener` for the session's event `event`, as `on()` does. */
  override addListener<K extends keyof SessionEventMap>(
    event: K,
    listener: (...args: SessionEventMap[K]) => void,
  ): this {
    return super.addListener(event, listener as never);
  }

  /** Removes `listener` for the session's event `event`, as `off()` does. */
  override removeListener<K extends keyof SessionEventMap>(
    event: K,
    listener: (...args: SessionEventMap[K]) => void,
  ): this {
    return super.removeListener(event, listener as never);
  }

  /** Adds `listener` for `event` before the others. */
  override prependListener<K extends keyof SessionEventMap>(
    event: K,
    listener: (...args: SessionEventMap[K]) => void,
  ): this {
    return super.prependListener(event, listener as never);
  }

  /** Adds `listener` for the next `event`, before the others. */
  override prependOnceListener<K extends keyof SessionEventMap>(
    event: K,
    listener: (...args: SessionEventMap[K]) => void,
  ): this {
    return super.prependOnceListener(event, listener as never);
  }

  /**
   * Connects to the Tor network, if the session has not, and resolves once
   * it can make connections through Tor. Connections do this themselves;
   * this lets an application connect ahead of time.
   *
   * It tries each way that `reach` allows. One that gets nowhere for 30
   * seconds, or has not reached the Tor network after five minutes, is left
   * for the next. The next call after a failure tries again.
   *
   * @throws `ERR_UNDERNEATH_TOR_UNREACHABLE` if no way reaches the Tor
   *   network, and `ERR_UNDERNEATH_CLOSED` once the session is closed.
   */
  async ready(): Promise<void> {
    const native = this.#open();
    try {
      await native.start();
    } catch (failure) {
      throw fromNative(failure);
    }
  }

  /**
   * Closes the session: connections through Tor can no longer be made, the
   * idle connections of its agents and dispatchers are closed, and what is
   * worth keeping is sealed into the state. Calling it again returns the
   * same promise, which settles once the state is sealed.
   */
  close(): Promise<void> {
    if (this.#closing !== undefined) {
      return this.#closing;
    }
    if (this.#closed) {
      return Promise.resolve();
    }
    this.#finish();
    this.#closed = true;
    open.delete(this);
    letGo(this);
    const native = this.#native;
    // A second call returns the same close, which ends once the state is
    // sealed.
    this.#closing =
      native === undefined
        ? Promise.resolve()
        : native.close().catch((failure: unknown) => {
            throw fromNative(failure);
          });
    return this.#closing;
  }

  /**
   * Closes the session at once, blocking while the state is sealed. For an
   * `'exit'` listener, where nothing asynchronous runs; elsewhere, use
   * `close()`.
   */
  closeSync(): void {
    if (this.#closed) {
      return;
    }
    this.#finish();
    this.#closed = true;
    open.delete(this);
    letGo(this);
    try {
      this.#native?.closeSync();
    } catch (failure) {
      throw fromNative(failure);
    }
  }

  /**
   * Returns the onion key the session keeps under `label`, making a new key,
   * and so a new onion address, the first time, and the same key on every
   * later run. The key is sealed into the session's state, as its state is:
   * for this user on this machine, or for the session's `identity` wherever
   * it runs. `purge()` wipes it with the state.
   *
   * Only the secret is kept, not the clients the address admits or its
   * defences: give those again on each `listen()`. The state is in the
   * user's cache folder unless `stateDir` names another, and a key lost with
   * it cannot be recovered: for an address that must last, also keep its
   * `export()` or a service folder from `onion.writeKey()` somewhere safe.
   *
   * @example
   * ```ts
   * import { Session } from 'underneath';
   * import { createServer } from 'underneath/net';
   *
   * const session = new Session({ name: 'my-app' });
   * const key = await session.keepOnionKey('web');
   * const server = createServer({ session }, (socket) => socket.end('hello\n'));
   * server.listen({ port: 80, onion: { key } }, () => {
   *   console.log(`reachable at ${key.address}`);
   * });
   * ```
   *
   * @throws `ERR_INVALID_ARG_VALUE` for a label that is empty or longer than
   *   255 bytes; `ERR_UNDERNEATH_UNSUPPORTED` if the session keeps nothing
   *   (`persist: false`) or no folder is known; `EDQUOT` for a new label when
   *   64 keys are kept already; another of the system's codes if the kept
   *   keys cannot be read or opened, as when they were sealed for another
   *   identity.
   */
  async keepOnionKey(label: string): Promise<OnionKey> {
    checkLabel(label);
    const native = this.#open();
    try {
      return onionKeyOf(await native.keepOnionKey(label));
    } catch (failure) {
      throw fromNative(failure);
    }
  }

  /**
   * Wipes the onion key kept under `label`, if there is one, and takes it
   * back from the session: the address it owned is lost for good. Servers
   * already listening on it go on until closed.
   *
   * @throws As `keepOnionKey()` does, except that no key is too many to wipe.
   */
  async wipeOnionKey(label: string): Promise<void> {
    checkLabel(label);
    const native = this.#open();
    try {
      await native.wipeOnionKey(label);
    } catch (failure) {
      throw fromNative(failure);
    }
  }

  /**
   * Puts the next connections on new paths through the Tor network
   * (circuits): no circuit a connection has used is used again, and the
   * exit relays kept with `exit: { keep: true }` are let go of. A new
   * circuit may still pass through the same relays, the exit relay among
   * them, so a server may see the same address. Connections already open,
   * those kept alive in an HTTP agent's or a dispatcher's pool among them,
   * stay on their circuits. Does nothing before the session has connected.
   */
  renewCircuits(): void {
    this.#started()?.renewCircuits();
  }

  /**
   * Puts the Tor client to sleep while the application cannot use the
   * network, such as an Electron app hidden or a laptop's lid closed: its
   * background work stops, though the onion addresses it listens on keep
   * theirs, and the next connection wakes it. Does nothing before the
   * session has connected.
   */
  suspend(): void {
    this.#started()?.suspend();
  }

  /** Wakes the Tor client that `suspend()` put to sleep. */
  resume(): void {
    this.#started()?.resume();
  }

  /**
   * Tells the session the machine's network changed: circuits a stream has
   * used are not used again, and the client is woken. The Tor client keeps
   * its connections to relays for as long as they work; `reconnect()`
   * replaces them.
   */
  networkChanged(): void {
    this.#started()?.networkChanged();
  }

  /**
   * Has the Tor client connect to its relays anew, for an application that
   * wants its traffic to follow a change of the machine's network while the
   * old connections still work, such as a laptop back on a cable while its
   * Wi-Fi stays up. The session never does this by itself, and does not
   * watch the network.
   *
   * The client tries a new connection to each relay it is connected to and,
   * where that succeeds, closes the old one: every connection through Tor
   * on it fails with an error, those kept alive in an HTTP agent's or a
   * dispatcher's pool among them. Call this when the application can bear
   * that. Servers on onion addresses go on listening, and are reached again
   * once the client has set them up over the new connections. New
   * connections take new circuits, as after `renewCircuits()`, and the
   * client is woken. Does nothing before the session has connected.
   *
   * @throws `ERR_UNDERNEATH_TOR_UNREACHABLE` if any relay could not be
   *   reached again: the connections to such relays stay in use, and the
   *   others are replaced. `ERR_UNDERNEATH_CLOSED` if the session is closed.
   */
  async reconnect(): Promise<void> {
    const native = this.#started();
    try {
      await native?.reconnect();
    } catch (failure) {
      throw fromNative(failure);
    }
  }

  /**
   * Changes how the session reaches the Tor network, for every `Session` and
   * scope of its name, as when the user enters a bridge.
   *
   * Before the session has started, it decides how it will. While it starts,
   * the start goes over to `reach`. A session that has started stays as it
   * is if `reach` allows the way it uses; otherwise its Tor client ends and
   * another starts by a way that is allowed. The promise resolves once the
   * session goes by an allowed way, and at once where nothing has to change
   * or the session is not connected yet, so `await session.ready()` after it
   * is right in every case. The change holds from the call on, whether or
   * not it is waited for, and of several calls the last one holds.
   *
   * A change ends every connection through Tor with an error, those in the
   * pools of agents and dispatchers among them. Calls that wait for one fail
   * with `ERR_UNDERNEATH_WAY_CHANGED`: make them again. Servers on onion
   * addresses go on listening, and are reached again once their addresses are
   * published anew. Direct connections are not affected.
   *
   * @example
   * ```ts no-run
   * import { Session } from 'underneath';
   *
   * const session = new Session({ name: 'my-app' });
   * await session.setReach('automatic');
   * await session.ready();
   * console.log('connected by', session.way);
   * ```
   *
   * @throws `ERR_INVALID_ARG_VALUE` or `ERR_INVALID_ARG_TYPE` for a `reach`
   *   that is none; `ERR_UNDERNEATH_INVALID_CONFIG` for one the session
   *   cannot use, which changes nothing; `ERR_UNDERNEATH_TOR_UNREACHABLE` if
   *   a session that had started reaches the Tor network by no way of
   *   `reach`: the next connection tries again; and `ERR_UNDERNEATH_CLOSED`
   *   once the session is closed.
   */
  async setReach(reach: Reach): Promise<void> {
    const given = reachOf(reach, 'reach');
    const native = this.#open();
    try {
      await native.setReach(given);
    } catch (failure) {
      throw fromNative(failure);
    }
  }

  /**
   * Tries the bridge of `line` as the session would reach it, apart from the
   * session's own connection to Tor, and resolves to the milliseconds it
   * took. The session need not be connected, or be given the bridge. A trial
   * ends after 45 seconds at most, and a session makes four at a time. It
   * follows the session's gate, on a scope too.
   *
   * Whoever watches the network sees each bridge tried, so try only those the
   * user means to use.
   *
   * @throws `ERR_UNDERNEATH_BRIDGE_FAILED` if the bridge does not work, with
   *   the `stage` it failed at;
   *   `ERR_INVALID_ARG_VALUE` for a line that is no bridge line;
   *   `ERR_UNDERNEATH_INVALID_CONFIG` for a bridge the session cannot use,
   *   such as one whose transport is neither built in nor given; an
   *   `AbortError` once `signal` aborts; and `ERR_UNDERNEATH_CLOSED` once the
   *   session is closed.
   */
  async checkBridge(line: string, options: CheckBridgeOptions = {}): Promise<number> {
    if (typeof line !== 'string') {
      throw invalidArgType('line', 'of type string', line, true);
    }
    return this.#abortable(options, (native, id) => native.checkBridge(line, id));
  }

  /**
   * Returns the lines of bridges the Tor Project gives, in the order to try
   * them: all those this session could use. An empty array says that the
   * country needs no bridge as far as the service knows.
   *
   * An automatic session does this by itself once nothing else works. The
   * process has one list, good for an hour: within it, a request asks nobody
   * and gets that list, for another `country` too, unless the list has nothing
   * this session could use. The request goes outside Tor, and carries
   * nothing of the application's; whoever watches the network sees the
   * connection to the service. Most of the bridges are given to this network
   * alone, so keep them out of logs.
   *
   * @example
   * ```ts no-run
   * import { Session } from 'underneath';
   *
   * const session = new Session({ name: 'my-app' });
   * const bridges = await session.fetchBridges({ country: 'de' });
   * if (bridges.length > 0) {
   *   await session.setReach({ mode: 'bridges', bridges });
   * }
   * ```
   *
   * @throws `ERR_UNDERNEATH_NO_BRIDGES` if the service gave none, with the
   *   `reason`; `ERR_INVALID_ARG_VALUE` or `ERR_INVALID_ARG_TYPE` for an
   *   option that cannot be used; `ERR_UNDERNEATH_INVALID_CONFIG` for a
   *   request the session cannot make, such as one that needs a lookup with
   *   `bridgeLookup: false`; an `AbortError` once `signal` aborts; and
   *   `ERR_UNDERNEATH_CLOSED` once the session is closed.
   */
  async fetchBridges(request: FetchBridgesOptions = {}): Promise<string[]> {
    const given = requestOf(request, 'request', ['signal']);
    return this.#abortable(request, (native, id) => native.fetchBridges(given, id));
  }

  /** Makes a call of the addon that `signal` ends. */
  async #abortable<T>(
    options: { signal?: AbortSignal },
    call: (native: NativeSession, id: number) => Promise<T>,
  ): Promise<T> {
    if (typeof options !== 'object' || (options as unknown) === null) {
      throw invalidArgType('options', 'of type object', options);
    }
    const { signal } = options;
    if (signal !== undefined && !((signal as unknown) instanceof AbortSignal)) {
      throw invalidArgType('options.signal', 'an instance of AbortSignal', signal);
    }
    if (signal !== undefined && isAborted(signal)) {
      throw abortError(signal);
    }
    const native = this.#open();
    this.#calls += 1;
    const id = this.#calls;
    const end = (): void => {
      native.endCall(id);
    };
    try {
      const calling = call(native, id);
      signal?.addEventListener('abort', end, { once: true });
      return await calling;
    } catch (failure) {
      if (signal !== undefined && isAborted(signal)) {
        throw abortError(signal);
      }
      throw fromNative(failure);
    } finally {
      signal?.removeEventListener('abort', end);
    }
  }

  /**
   * Returns a scope of the session: a `Session` on the same Tor client and
   * state, whose own connections, servers and lookups follow `options` as
   * well as the session's rules. Pass it wherever a session is taken; its
   * agents and dispatcher are its own, so HTTP connections are never
   * pooled across scopes. It emits the events of what it does itself, such
   * as `'exposure'` and `'connectFailed'`, which the session emits too, and
   * `'starting'` and `'ready'` when its own use starts the Tor client; the
   * session's own events, such as `'offline'`, go to the session alone. A
   * scope of a scope adds its rules to its parent's, and keeps its exit
   * rule. A scope lives until it is closed, whether or not its session
   * is: closing either closes only it, and the client runs while any
   * session or scope of its name is open.
   *
   * @example
   * ```ts
   * import { fetch, Session } from 'underneath';
   *
   * const session = new Session({ name: 'my-app' });
   * // Each account's requests leave through circuits of their own, and
   * // through one exit relay, as a site may expect of a login.
   * const alice = session.with({ isolation: 'alice', exit: { keep: true } });
   * const bob = session.with({ isolation: 'bob', exit: { keep: true } });
   * await fetch('https://example.com/', { session: alice });
   * await fetch('https://example.com/', { session: bob });
   * ```
   *
   * @throws `ERR_INVALID_ARG_TYPE` or `ERR_INVALID_ARG_VALUE` for an option
   *   that cannot be used, such as more than one exit rule, or one that
   *   differs from the session's, and `ERR_UNDERNEATH_CLOSED` once the
   *   session is closed.
   */
  with(options: ScopeOptions): Session {
    const scope = scopeOf(options);
    const exit = exitOf(scope);
    if (exit !== undefined && this.#exit !== undefined && exit !== this.#exit) {
      throw invalidArgValue(
        'options.exit',
        options.exit,
        `cannot change the exit rule of the session or scope it is made from, '${this.#exit}'`,
      );
    }
    const parent = this.#open();
    const child = new Session({
      name: this.name,
      ...(this.#options.requireLock === undefined
        ? {}
        : { requireLock: this.#options.requireLock }),
    });
    child.#exit = exit ?? this.#exit;
    // The scope's handle is made now, so that it lives as long as the scope
    // does, whatever becomes of its parent before the scope is first used.
    let handle: NativeSession;
    try {
      handle =
        options.clientKey === undefined
          ? parent.derive(scope)
          : parent.derive(scope, nativeClientKey(options.clientKey));
    } catch (failure) {
      throw fromNative(failure);
    }
    openers.set(child, () => handle);
    try {
      child.#open();
    } catch (failure) {
      handle.closeSync();
      throw failure;
    }
    return child;
  }

  /**
   * Gives `addresses` for `name` for the rest of the session, replacing any
   * given before, as the `hosts` option does. Every `Session` of the name
   * shares the change.
   *
   * @throws `ERR_INVALID_ARG_VALUE` for an address that is not one, and
   *   `ERR_UNDERNEATH_INVALID_CONFIG` for a name no connection would look up
   *   here: not a host name, an address, `localhost`, or an onion address;
   *   for more than 64 addresses; and for a new name once the session holds
   *   4096.
   */
  setHost(name: string, addresses: readonly string[]): void {
    if (typeof name !== 'string') {
      throw invalidArgType('name', 'of type string', name);
    }
    checkAddresses(addresses, 'addresses');
    const native = this.#open();
    try {
      native.setHost(name, [...addresses]);
    } catch (failure) {
      throw fromNative(failure);
    }
  }

  /**
   * Forgets the addresses given for `name`: a connection to it then goes to
   * the hosts file, if one is read, or through Tor. Returns whether
   * addresses were given for `name`, as `Map.prototype.delete` says whether
   * it removed anything. Names match whatever their case and a final dot,
   * so `Printer.lan.` forgets `printer.lan`.
   */
  deleteHost(name: string): boolean {
    if (typeof name !== 'string') {
      throw invalidArgType('name', 'of type string', name);
    }
    const native = this.#open();
    try {
      return native.deleteHost(name);
    } catch (failure) {
      throw fromNative(failure);
    }
  }

  /**
   * Adds the key for an onion service that requires client authorization,
   * replacing any for its service, for the rest of the session, which
   * every `Session` of the name shares. It takes effect at once, for the
   * next connection to the service. Adding the same key again does
   * nothing.
   *
   * @throws `ERR_INVALID_ARG_TYPE` for anything but a `ClientKey`;
   *   `ERR_UNDERNEATH_ONION_KEY_IN_USE` while a scope of `clientKey` holds
   *   another key for the service; `ERR_UNDERNEATH_INVALID_CONFIG` for a new
   *   service once the session holds 1024 keys; and `ERR_UNDERNEATH_CLOSED`
   *   once the session is closed.
   */
  addClientKey(key: ClientKey): void {
    const handle = nativeClientKey(key);
    const native = this.#open();
    try {
      native.addClientKey(handle);
    } catch (failure) {
      throw fromNative(failure);
    }
  }

  /**
   * Removes the key of the onion service at `address`, with or without
   * `.onion`: new connections to it are made without it. A descriptor read
   * with the key, and the circuits built to the service, may remain until
   * they expire.
   *
   * @throws `ERR_UNDERNEATH_CLOSED` once the session is closed.
   */
  removeClientKey(address: string): void {
    if (typeof address !== 'string') {
      throw invalidArgType('address', 'of type string', address);
    }
    const native = this.#open();
    try {
      native.removeClientKey(address);
    } catch (failure) {
      throw fromNative(failure);
    }
  }

  #started(): NativeSession | undefined {
    if (this.#closed) {
      throw codedError('ERR_UNDERNEATH_CLOSED', 'the session is closed');
    }
    return this.#native;
  }

  /** Closes the session, for `await using`. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  #open(): NativeSession {
    if (this.#closed) {
      throw codedError('ERR_UNDERNEATH_CLOSED', 'the session is closed');
    }
    if (this.#native !== undefined) {
      return this.#native;
    }
    const options = this.#options;
    if (options.requireLock === true && !isNetworkLocked()) {
      throw codedError(
        'ERR_UNDERNEATH_NOT_LOCKED',
        'the session requires the network lock: start Node.js 25 or later with ' +
          '--permission --allow-addons, and without --allow-net',
      );
    }
    const { bridgeLookup } = options;
    let native: NativeSession;
    try {
      const opener: Opener =
        openers.get(this) ??
        (everyOpener === undefined
          ? (given, keys, lookup) => binding().NativeSession.open(given, keys, lookup)
          : given(everyOpener));
      // A session that this handle starts gets its names and client keys
      // before any other handle of the name can open it; another handle
      // opens only with the same ones, as the addon compares them.
      const hosts = Object.entries(options.hosts ?? {}).map(([name, addresses]) => ({
        name,
        addresses: [...addresses],
      }));
      native = opener(
        {
          name: this.name,
          persist:
            options.persist === false
              ? 'nothing'
              : options.persist === 'freshGuards'
                ? 'freshGuards'
                : 'state',
          strict: options.strict ?? false,
          refuse: [...(options.refuse ?? [])],
          ...(typeof options.hostsFile === 'string' ? { hostsFile: options.hostsFile } : {}),
          noHostsFile: options.hostsFile === false,
          ...(this.#reach === undefined ? {} : { reach: this.#reach }),
          bridgeLookup:
            typeof bridgeLookup === 'function'
              ? 'application'
              : bridgeLookup === false
                ? 'refused'
                : 'system',
          transports: (options.transports ?? []).map((transport) => ({
            path: transport.path,
            protocols: [...transport.protocols],
            ...(transport.args === undefined ? {} : { args: [...transport.args] }),
          })),
          ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
          ...(options.workDir === undefined ? {} : { workDir: options.workDir }),
          ...(options.identity === undefined ? {} : { identity: Buffer.from(options.identity) }),
          ...(hosts.length === 0 ? {} : { hosts }),
          ...givenOf(options),
        },
        (options.clientKeys ?? []).map((key) => nativeClientKey(key)),
        typeof bridgeLookup === 'function' ? lookupSink(bridgeLookup) : undefined,
      );
    } catch (failure) {
      if ((failure as { code?: unknown }).code === 'ERR_UNDERNEATH_BINARY') {
        throw failure;
      }
      throw fromNative(failure);
    }
    native.subscribe((event) => {
      this.#dispatch(event);
    });
    this.#native = native;
    // The session's own copy of the identity is needed no more.
    options.identity?.fill(0);
    delete options.identity;
    open.add(this);
    if (!closingAtExit) {
      closingAtExit = true;
      process.once('exit', closeAtExit);
    }
    return native;
  }

  #dispatch(event: NativeEvent): void {
    switch (event.kind) {
      case 'ready':
        this.emit('ready', {
          way: (event.way ?? 'relays') as Way,
          fromKeptState: event.fromKeptState ?? false,
          took: event.took ?? 0,
        });
        break;
      case 'trying':
        this.emit('trying', { way: (event.way ?? 'relays') as Way });
        break;
      case 'notReached':
        this.emit('notReached', {
          way: (event.way ?? 'relays') as Way,
          reason: (event.reason ?? 'other') as OfflineReason,
        });
        break;
      case 'starting':
      case 'stateDiscarded':
      case 'stateNotKept':
      case 'online':
        this.emit(event.kind);
        break;
      case 'exposure':
        this.emit('exposure', {
          exposure: (event.exposure ?? 'other') as Exposure,
          to: event.to ?? '',
        });
        break;
      case 'outdated':
      case 'obsolete':
        this.emit(event.kind, { lacking: event.lacking ?? '' });
        break;
      case 'reachable':
      case 'unreachable':
        this.emit(event.kind, { address: event.address ?? '' });
        break;
      case 'offline':
        this.emit('offline', { reason: (event.reason ?? 'other') as OfflineReason });
        break;
      case 'connectFailed':
        this.emit('connectFailed', {
          to: event.to ?? '',
          ...(event.from === undefined ? {} : { from: event.from }),
        });
        break;
      case 'dropped':
        this.emit('dropped', { from: event.from ?? '' });
        break;
      default:
        break;
    }
  }
}

/**
 * Returns an opener that opens a handle with `opener`, a new session's, and
 * then gives it the names and client keys, as the addon gives a session it
 * starts.
 */
function given(opener: (options: NativeSessionOptions) => NativeSession): Opener {
  return (options, clientKeys) => {
    const native = opener(options);
    try {
      for (const key of clientKeys) {
        native.addClientKey(key);
      }
      for (const { name, addresses } of options.hosts ?? []) {
        native.setHost(name, addresses);
      }
    } catch (failure) {
      native.closeSync();
      throw failure;
    }
    return native;
  };
}

/** Whether `signal` has aborted, which it may do while a call waits. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** How a scope chooses the exit relays of its connections through Tor. */
type ExitMode = 'keep' | 'share' | 'ports';

/** Returns the exit rule a scope sets, if any. */
function exitOf(scope: NativeScope): ExitMode | undefined {
  if (scope.keepExit) {
    return 'keep';
  }
  if (scope.shareExit) {
    return 'share';
  }
  return scope.exitPorts === undefined ? undefined : 'ports';
}

/**
 * Returns the options of a session, each read once. One that is inherited
 * counts as Node.js counts it, and never passes the checks only to be lost.
 */
function read(options: unknown): SessionOptions {
  if (typeof options !== 'object' || options === null) {
    throw invalidArgType('options', 'of type object', options);
  }
  const {
    name,
    persist,
    strict,
    refuse,
    hostsFile,
    reach,
    bridges,
    bridgeLookup,
    transports,
    requireLock,
    stateDir,
    workDir,
    identity,
    clientKeys,
    hosts,
  } = options as SessionOptions;
  const given = {
    name,
    persist,
    strict,
    refuse,
    hostsFile,
    reach,
    bridges,
    bridgeLookup,
    transports,
    requireLock,
    stateDir,
    workDir,
    identity,
    clientKeys,
    hosts,
  } satisfies Record<keyof SessionOptions, unknown>;
  return Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined));
}

/** Returns the addon's form of `reach` or `bridges`, or `undefined` for neither. */
function nativeReach({ reach, bridges }: SessionOptions): NativeReach | undefined {
  if (reach !== undefined) {
    return reachOf(reach, 'options.reach');
  }
  return bridges === undefined || bridges.length === 0
    ? undefined
    : reachOf({ mode: 'bridges', bridges }, 'options.reach');
}

/**
 * Returns a copy of `options` that later changes to what the caller passed
 * do not reach, such as clearing an identity or emptying a list.
 */
function snapshot(options: SessionOptions): SessionOptions {
  const { refuse, transports, identity, clientKeys, hosts, ...rest } = options;
  // These two are in `#reach`, in one form.
  delete rest.reach;
  delete rest.bridges;
  return {
    ...rest,
    ...(refuse === undefined ? {} : { refuse: [...refuse] }),
    ...(transports === undefined
      ? {}
      : {
          transports: transports.map(({ path, protocols, args }) => ({
            path,
            protocols: [...protocols],
            ...(args === undefined ? {} : { args: [...args] }),
          })),
        }),
    ...(identity === undefined ? {} : { identity: Uint8Array.from(identity) }),
    ...(clientKeys === undefined ? {} : { clientKeys: [...clientKeys] }),
    ...(hosts === undefined
      ? {}
      : {
          hosts: Object.fromEntries(
            Object.entries(hosts).map(([name, addresses]) => [name, [...addresses]]),
          ),
        }),
  };
}

/**
 * Returns a digest of what a session is given beside its options, its names,
 * its client keys and which function its `bridgeLookup` is, for the addon to compare with another opening of the
 * same name. It holds no secret: a client key is named by its address and
 * public key.
 */
function givenOf(options: SessionOptions): { given?: string } {
  const hosts = Object.entries(options.hosts ?? {})
    .map(
      ([name, addresses]) =>
        // The order of a name's addresses is kept: the first is tried
        // first, so two lists in another order are not the same.
        [name.toLowerCase().replace(/\.$/, ''), [...addresses]] as const,
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const keys = (options.clientKeys ?? [])
    .map((key) => `${key.address} ${key.publicKey.toString()}`)
    .sort();
  const lookup =
    typeof options.bridgeLookup === 'function' ? lookupName(options.bridgeLookup) : null;
  if (hosts.length === 0 && keys.length === 0 && lookup === null) {
    return {};
  }
  return {
    given: createHash('sha256')
      .update(JSON.stringify([hosts, keys, lookup]))
      .digest('hex'),
  };
}

/** Throws Node's error unless `refuse` is absent or a list of exposures. */
function checkRefuse(refuse: unknown, name: string): void {
  if (refuse === undefined) {
    return;
  }
  if (!Array.isArray(refuse)) {
    throw invalidArgType(name, 'an instance of Array', refuse);
  }
  for (const exposure of refuse as unknown[]) {
    if (!EXPOSURES.includes(exposure as Exposure)) {
      throw invalidArgValue(
        name,
        exposure,
        `must hold only ${EXPOSURES.map((kind) => `'${kind}'`).join(', ')}`,
      );
    }
  }
}

/** Throws Node's error unless `addresses` is an array of IP addresses. */
function checkAddresses(addresses: unknown, name: string): void {
  if (!Array.isArray(addresses)) {
    throw invalidArgType(name, 'an instance of Array', addresses);
  }
  for (const address of addresses as unknown[]) {
    if (typeof address !== 'string' || isIP(address) === 0) {
      throw invalidArgValue(name, addresses, 'must be an array of IP addresses');
    }
  }
}

/** Returns the addon's form of a scope's options, or throws Node's error for one that cannot be used. */
function scopeOf(options: unknown): NativeScope {
  if (typeof options !== 'object' || options === null) {
    throw invalidArgType('options', 'of type object', options);
  }
  const { isolation, fresh, clientKey, family, refuse, strict, hostsFile, exit } =
    options as Record<string, unknown>;
  if (isolation !== undefined && typeof isolation !== 'string') {
    throw invalidArgType('options.isolation', 'of type string', isolation);
  }
  if (fresh !== undefined && typeof fresh !== 'boolean') {
    throw invalidArgType('options.fresh', 'of type boolean', fresh);
  }
  if (fresh === true && isolation !== undefined) {
    throw invalidArgValue('options.fresh', fresh, 'cannot be set together with options.isolation');
  }
  if (clientKey !== undefined && !(clientKey instanceof ClientKey)) {
    throw invalidArgType('options.clientKey', 'an instance of ClientKey', clientKey);
  }
  if (family !== undefined && family !== 4 && family !== 6) {
    throw invalidArgValue('options.family', family, 'must be 4 or 6');
  }
  checkRefuse(refuse, 'options.refuse');
  if (strict !== undefined && typeof strict !== 'boolean') {
    throw invalidArgType('options.strict', 'of type boolean', strict);
  }
  if (hostsFile !== undefined && hostsFile !== false) {
    throw invalidArgValue('options.hostsFile', hostsFile, 'must be false');
  }
  const exits = (exit ?? {}) as Record<string, unknown>;
  if (typeof exits !== 'object') {
    throw invalidArgType('options.exit', 'of type object', exit);
  }
  for (const field of ['keep', 'share'] as const) {
    if (exits[field] !== undefined && typeof exits[field] !== 'boolean') {
      throw invalidArgType(`options.exit.${field}`, 'of type boolean', exits[field]);
    }
  }
  const ports = exits['ports'];
  const rules = [exits['keep'] === true, exits['share'] === true, ports !== undefined];
  if (rules.filter(Boolean).length > 1) {
    throw invalidArgValue('options.exit', exit, 'must set one of keep, share and ports');
  }
  if (
    ports !== undefined &&
    (!Array.isArray(ports) ||
      !(ports as unknown[]).every(
        (port) => Number.isInteger(port) && (port as number) > 0 && (port as number) < 65536,
      ))
  ) {
    throw invalidArgValue('options.exit.ports', ports, 'must be an array of ports');
  }
  // The core counts each port once, and takes at most 64.
  if (ports !== undefined && new Set(ports as number[]).size > 64) {
    throw invalidArgValue('options.exit.ports', ports, 'must hold at most 64 ports');
  }
  return {
    ...(isolation === undefined ? {} : { isolation }),
    fresh: fresh === true,
    ...(family === undefined ? {} : { family }),
    refuse: [...((refuse as Exposure[] | undefined) ?? [])],
    strict: strict === true,
    noHostsFile: hostsFile === false,
    ...(ports === undefined ? {} : { exitPorts: [...(ports as number[])] }),
    shareExit: exits['share'] === true,
    keepExit: exits['keep'] === true,
  };
}

/** Throws Node's error for a label of a kept onion key that cannot be one. */
function checkLabel(label: unknown): void {
  if (typeof label !== 'string') {
    throw invalidArgType('label', 'of type string', label);
  }
  if (label === '' || Buffer.byteLength(label) > 255) {
    throw invalidArgValue('label', label, 'must be 1 to 255 bytes long');
  }
}

/** Returns the addon's figures as `metrics()` gives them; those of a session not opened for `undefined`. */
function metricsOf(native: NativeMetrics | undefined): Metrics {
  return {
    condition: (native?.condition ?? 'notStarted') as Condition,
    relayConnections: native?.relayConnections ?? 0,
    relayRoundTrip: native?.relayRoundTrip ?? null,
    circuitsReady: native?.circuitsReady ?? 0,
    circuitsBuilding: native?.circuitsBuilding ?? 0,
    circuitsBuilt: native?.circuitsBuilt ?? 0,
    circuitsFailed: native?.circuitsFailed ?? 0,
    circuitBuildTime: native?.circuitBuildTime ?? null,
    connectionsOpened: native?.connectionsOpened ?? 0,
    connectionsFailed: native?.connectionsFailed ?? 0,
    connectionsRetried: native?.connectionsRetried ?? 0,
    connectTime: native?.connectTime ?? null,
    onionConnectionsOpened: native?.onionConnectionsOpened ?? 0,
    onionConnectionsFailed: native?.onionConnectionsFailed ?? 0,
    onionConnectionsRetried: native?.onionConnectionsRetried ?? 0,
    onionConnectTime: native?.onionConnectTime ?? null,
    bytesReceived: native?.bytesReceived ?? 0,
    bytesSent: native?.bytesSent ?? 0,
  };
}

/** Where `purge()` looks for the state. */
export interface PurgeOptions {
  /** The folder the state is kept in, as the session's `stateDir` named it. Default: the user's cache folder. */
  stateDir?: string;
}

/**
 * Deletes everything an application keeps between runs: the state of the
 * sessions named `name`, folded to lower case as a session's name is, and
 * the onion keys kept with it, whose addresses are lost for good. Files are
 * overwritten before they are removed where the system allows it, though
 * not copies the system keeps elsewhere, such as in snapshots. For a user
 * who asks that nothing of the application be left on the disk.
 *
 * @example
 * ```ts no-run
 * import { purge } from 'underneath';
 *
 * await purge('my-app');
 * ```
 *
 * @throws `ERR_UNDERNEATH_SESSION_OPEN` while a session of that name is open
 *   in this process; `ERR_INVALID_ARG_VALUE` for a name or `stateDir` that
 *   cannot be used; `EACCES` if the folder does not belong to the user
 *   alone, in which case it is left as it is; and the system's errors while
 *   the files are overwritten or removed.
 */
export async function purge(name: string, options: PurgeOptions = {}): Promise<void> {
  if (typeof name !== 'string' || name === '') {
    throw invalidArgValue('name', name, 'must be a non-empty string');
  }
  if (typeof options !== 'object' || (options as unknown) === null) {
    throw invalidArgType('options', 'of type object', options);
  }
  const { stateDir } = options;
  if (stateDir !== undefined && (typeof stateDir !== 'string' || !isAbsolute(stateDir))) {
    throw invalidArgValue('options.stateDir', stateDir, 'must be a full path');
  }
  try {
    await binding().purge(name, stateDir);
  } catch (failure) {
    throw fromNative(failure);
  }
}

function checkOptions(options: unknown): asserts options is SessionOptions {
  if (typeof options !== 'object' || options === null) {
    throw invalidArgType('options', 'of type object', options);
  }
  const given = options as Record<string, unknown>;
  const {
    name,
    persist,
    strict,
    refuse,
    hostsFile,
    reach,
    bridges,
    bridgeLookup,
    transports,
    requireLock,
    stateDir,
    workDir,
    identity,
    clientKeys,
    hosts,
  } = given;
  if (clientKeys !== undefined) {
    if (!Array.isArray(clientKeys)) {
      throw invalidArgType('options.clientKeys', 'an instance of Array', clientKeys);
    }
    // One key a service: with two, the session would end with the last,
    // while another `Session` of the name that gave them in the other order
    // would count as naming the same ones.
    const services = new Map<string, string>();
    clientKeys.forEach((key: unknown, index) => {
      if (!(key instanceof ClientKey)) {
        throw invalidArgType(
          `options.clientKeys[${String(index)}]`,
          'an instance of ClientKey',
          key,
        );
      }
      const publicKey = key.publicKey.toString();
      const given = services.get(key.address);
      if (given !== undefined && given !== publicKey) {
        throw invalidArgValue(
          `options.clientKeys[${String(index)}]`,
          key,
          'is a second key for an onion service: give one for each',
        );
      }
      services.set(key.address, publicKey);
    });
  }
  for (const [field, folder] of [
    ['options.stateDir', stateDir],
    ['options.workDir', workDir],
  ] as const) {
    if (folder !== undefined && (typeof folder !== 'string' || !isAbsolute(folder))) {
      throw invalidArgValue(field, folder, 'must be a full path');
    }
  }
  if (identity !== undefined) {
    if (!(identity instanceof Uint8Array)) {
      throw invalidArgType(
        'options.identity',
        'an instance of Uint8Array or Buffer',
        identity,
        true,
      );
    }
    if (identity.length < 16 || identity.length > 1024) {
      throw invalidArgValue('options.identity', identity, 'must be 16 bytes to 1 KiB');
    }
  }
  if (requireLock !== undefined && typeof requireLock !== 'boolean') {
    throw invalidArgType('options.requireLock', 'of type boolean', requireLock);
  }
  if (name !== undefined && (typeof name !== 'string' || name === '')) {
    throw invalidArgValue('options.name', name, 'must be a non-empty string');
  }
  if (persist !== undefined && typeof persist !== 'boolean' && persist !== 'freshGuards') {
    throw invalidArgValue('options.persist', persist, "must be true, false or 'freshGuards'");
  }
  if (strict !== undefined && typeof strict !== 'boolean') {
    throw invalidArgType('options.strict', 'of type boolean', strict);
  }
  checkRefuse(refuse, 'options.refuse');
  if (hosts !== undefined) {
    if (typeof hosts !== 'object' || hosts === null) {
      throw invalidArgType('options.hosts', 'of type object', hosts);
    }
    for (const [host, addresses] of Object.entries(hosts)) {
      checkAddresses(addresses, `options.hosts['${host}']`);
    }
  }
  if (hostsFile !== undefined && hostsFile !== false && typeof hostsFile !== 'string') {
    throw invalidArgValue('options.hostsFile', hostsFile, 'must be a path or false');
  }
  if (reach !== undefined) {
    reachOf(reach, 'options.reach');
  }
  if (bridges !== undefined) {
    checkLines(bridges, 'options.bridges');
    if (reach !== undefined) {
      throw invalidArgValue(
        'options.bridges',
        bridges,
        'cannot be set together with options.reach: name the bridges there',
      );
    }
  }
  checkLookup(bridgeLookup, 'options.bridgeLookup');
  if (transports !== undefined) {
    if (!Array.isArray(transports)) {
      throw invalidArgType('options.transports', 'an instance of Array', transports);
    }
    for (const transport of transports as unknown[]) {
      const { path, protocols, args } = (transport ?? {}) as Record<string, unknown>;
      if (
        typeof path !== 'string' ||
        !isStrings(protocols) ||
        (args !== undefined && !isStrings(args))
      ) {
        throw invalidArgValue(
          'options.transports',
          transport,
          'must hold objects with a path, an array of protocols, and an array of args if any',
        );
      }
    }
  }
}

/**
 * The session the package's modules use when a call names none, as
 * `http.globalAgent` is for `node:http`. It is named `'default'`, with
 * every other option at its default, and starts on first use, like any
 * session.
 */
export const defaultSession: Session = new Session();

/**
 * Returns the addon's handle of `session`, opening it if it is not.
 *
 * @internal
 */
export function nativeSession(session: Session): NativeSession {
  const open = natives.get(session);
  if (open === undefined) {
    throw invalidArgType('options.session', 'an instance of Session', session);
  }
  return open();
}
