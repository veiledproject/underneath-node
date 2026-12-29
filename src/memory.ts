/**
 * The addon's interface in memory, for the test session of
 * `underneath/testing`: sessions, streams and listeners that behave as the
 * addon's do, the gate's rules included, but never open a socket, look up a
 * name or start Tor.
 *
 * Every module of the package reaches the Tor client only through the
 * interface in `binding.ts`. A session that opens this implementation in
 * place of the addon therefore runs `net`, `tls`, `http`, `fetch` and `dns`
 * unchanged, with the same events and errors.
 *
 * @packageDocumentation
 */

import { createHash, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';

import type {
  NativeAddress,
  NativeCallback,
  NativeDatagram,
  NativeBridgeRequest,
  NativeClientKey,
  NativeEvent,
  NativeListener,
  NativeListenerAddress,
  NativeMetrics,
  NativeOnionKey,
  NativeOnionOptions,
  NativeScope,
  NativeSession,
  NativeReach,
  NativeSessionOptions,
  NativeStream,
  NativeUdpSocket,
} from './binding.ts';
import { binding } from './binding.ts';
import { isIP } from './ip.ts';
import type { BridgeStage, NoBridgesReason, Way } from './reach.ts';
import type { Exposure, Metrics, OfflineReason } from './session.ts';

/** A failure a test session produces on demand, in place of what the Tor network or the destination would do. */
export type Fault =
  | {
      /** The destination, or the exit relay, refuses the connection: `ECONNREFUSED`. */
      kind: 'refused';
    }
  | {
      /** The exit relay cannot resolve the name: `ENOTFOUND`. */
      kind: 'notFound';
    }
  | {
      /** The connection or lookup times out: `ETIMEDOUT`. */
      kind: 'timeout';
      /** Milliseconds before it does. Default: `0`. */
      after?: number;
    }
  | {
      /** The connection opens, then is reset: `ECONNRESET` on the client's next read. */
      kind: 'reset';
      /**
       * Bytes the client reads before the reset, a whole number, which
       * comes at the end of the stream if it ends sooner. Default: `0`.
       */
      afterBytes?: number;
    }
  | {
      /** The Tor network cannot be reached: `ERR_UNDERNEATH_TOR_UNREACHABLE`. */
      kind: 'torUnreachable';
    }
  | {
      /**
       * The session changes its way to the Tor network meanwhile:
       * `ERR_UNDERNEATH_WAY_CHANGED`. The same call made again goes ahead.
       */
      kind: 'wayChanged';
    }
  | {
      /** The session's gate refuses: `ERR_UNDERNEATH_REFUSED`. */
      kind: 'gate';
      /** What the gate refuses, which the error names. */
      exposure: Exposure;
    }
  | {
      /** The connection or lookup goes ahead, late. */
      kind: 'latency';
      /** Milliseconds it waits. */
      ms: number;
    };

/** Where a route hands the server's end of each connection it gets. */
export type Deliver = (end: MemoryStream, onion: boolean) => void;

/** How the test session's connection to the Tor network goes. */
export interface Bootstrap {
  /** Milliseconds each way takes. */
  delay: number;
  /** Whether every way fails, so that the start does, with `ERR_UNDERNEATH_TOR_UNREACHABLE`. */
  fails: boolean;
  /** The ways that fail, with the reason each is left for. */
  notReached: Readonly<Partial<Record<Way, OfflineReason>>>;
}

/** What the test session answers of bridges. */
export interface Bridges {
  /** The lines the Tor Project gives, or why it gives none. */
  fetched: readonly string[] | NoBridgesReason;
  /** The lines that do not work, with the stage each fails at. */
  failing: Readonly<Record<string, BridgeStage>>;
}

// The addon carries a failure's code before this character in the message;
// `errors.ts` splits it off, and does the same with these.
const SEPARATOR = '\u001f';

/** The most one read returns, as in the addon. */
const MOST_READ = 64 * 1024;

/** The most one direction holds before a write waits for the reader. */
const MOST_QUEUED = 128 * 1024;

/** The kinds of event that concern the whole session, not one handle. */
const SESSION_WIDE = new Set([
  'starting',
  'trying',
  'notReached',
  'ready',
  'stateDiscarded',
  'stateNotKept',
  'online',
  'offline',
  'outdated',
  'obsolete',
]);

/** The onion keys test sessions keep, by session name and label, for the process. */
const KEPT = new Map<string, NativeOnionKey>();

/** The most clients one onion address can admit, as in the core. */
const MAX_CLIENTS = 160;

/** Returns an onion address in lower case, with `.onion`. */
function onionHost(address: string): string {
  const lower = address.toLowerCase();
  return lower.endsWith('.onion') ? lower : `${lower}.onion`;
}

/**
 * Returns the introduction defences `options` asks for, as one comparable
 * value: as in the addon, a rate counts only with its burst.
 */
function defencesOf(options: NativeOnionOptions): string {
  const { introductionRate: rate, introductionBurst: burst, introductionPoints: points } = options;
  return JSON.stringify([
    rate === undefined || burst === undefined ? null : [rate, burst],
    points ?? null,
    // The padding of the descriptor, which a further server must ask for too.
    options.clientPadding ?? null,
  ]);
}

/** The most onion addresses a session holds a key for at once, as in the core. */
const MOST_ONION_KEYS = 1024;

/** The most addresses the core's address book holds for one name. */
const MOST_ADDRESSES = 64;

/** The most names the core's address book holds. */
const MOST_NAMES = 4096;

/** The most client keys a session of the core holds, one for each service. */
const MOST_CLIENT_KEYS = 1024;

/** Returns the set of public keys, as hex, that `clients` holds. */
function admitted(clients: readonly Buffer[]): Set<string> {
  return new Set(clients.map((client) => client.toString('hex')));
}

/** Returns a failure in the addon's form: the code, then the message. */
function failure(code: string, message: string): Error {
  return new Error(`${code}${SEPARATOR}${message}`);
}

/** The descriptions the core gives exposures in its refusals. */
const DESCRIPTIONS: Readonly<Record<Exposure, string>> = {
  loopback: 'a direct connection to this machine',
  localNetwork: 'a direct connection to the local network',
  unixSocket: 'a Unix socket',
  namedPipe: 'a named pipe',
  pluggableTransport: 'a pluggable transport, a program that reaches the network itself',
};

function refusal(exposure: Exposure, to: string): Error {
  return failure(
    `ERR_UNDERNEATH_REFUSED:${exposure}`,
    `refused ${DESCRIPTIONS[exposure]}, to ${to}`,
  );
}

function closed(): Error {
  return failure('ERR_UNDERNEATH_CLOSED', 'the session is closed');
}

function wasReset(): Error {
  return failure('ECONNRESET', 'the connection through Tor was reset');
}

function torUnreachable(): Error {
  return failure('ERR_UNDERNEATH_TOR_UNREACHABLE', 'could not reach the Tor network');
}

function wayChanged(): Error {
  return failure('ERR_UNDERNEATH_WAY_CHANGED', 'the session changed its way to the Tor network');
}

/**
 * Whether `line` has the form of a bridge line, as the core reads it: a
 * transport's name, if any, an address and port, a fingerprint, and, for a
 * transport, its parameters.
 */
function isBridgeLine(line: string): boolean {
  if (Buffer.byteLength(line) > 4096 || /[\0\n\r]/.test(line)) {
    return false;
  }
  const words = line.split(/\s+/).filter((word) => word !== '');
  // As in a line of Tor's own configuration.
  if (words[0]?.toLowerCase() === 'bridge') {
    words.shift();
  }
  const transport = /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[0] ?? '');
  const [address, fingerprint, ...rest] = transport ? words.slice(1) : words;
  const at = /^(?:\[([^\]]+)\]|([^:]+)):(\d{1,5})$/.exec(address ?? '');
  return (
    at !== null &&
    (at[1] === undefined ? isIP(at[2] ?? '') === 4 : isIP(at[1]) === 6) &&
    Number(at[3]) <= 65535 &&
    /^\$?[0-9A-Fa-f]{40}$/.test(fingerprint ?? '') &&
    (transport ? rest.every((word) => word.includes('=')) : rest.length === 0)
  );
}

/** Throws the addon's failure for the first of `lines` that is no bridge line, called `what`. */
function checkBridgeLines(lines: readonly string[], what: string): void {
  lines.forEach((line, index) => {
    if (!isBridgeLine(line)) {
      throw failure('ERR_INVALID_ARG_VALUE', `${what} ${String(index)} cannot be used`);
    }
  });
}

/** Returns the transport `line`, a bridge line, names, if any. */
function transportOf(line: string): string | undefined {
  return /^\s*(?:bridge\s+)?([a-z_]\w*)\s/i.exec(line)?.[1];
}

/** Whether `reach` takes `line` from the Tor Project: without the relays, only one with a transport. */
function takes(reach: NativeReach, line: string): boolean {
  return (
    reach.mode !== 'automatic' || (reach.relays && reach.direct) || transportOf(line) !== undefined
  );
}

function invalidConfig(message: string): Error {
  return failure('ERR_UNDERNEATH_INVALID_CONFIG', message);
}

/** Throws the addon's failure for more bridges than a session takes. */
function checkCount(lines: readonly string[]): void {
  if (lines.length > 256) {
    throw invalidConfig('there are more than 256 bridges');
  }
}

/** Throws the addon's failure for the meek bridges `lines` that cannot be asked through. */
function checkThrough(lines: readonly string[]): void {
  checkBridgeLines(lines, 'the bridge to ask through');
  checkCount(lines);
  if (lines.some((line) => transportOf(line) !== 'meek_lite')) {
    throw invalidConfig('the bridge to ask for bridges through is no meek bridge');
  }
}

function notFound(): Error {
  return failure('ENOTFOUND', 'the name does not exist');
}

/** Returns the core's error for what Tor cannot do, naming it. */
function unsupported(what: string): Error {
  return failure('ERR_UNDERNEATH_UNSUPPORTED', `${what} cannot be done through Tor`);
}

function keyInUse(): Error {
  return failure(
    'ERR_UNDERNEATH_ONION_KEY_IN_USE',
    'another client key for the onion service is in use',
  );
}

function connectionRefused(): Error {
  return failure('ECONNREFUSED', 'the connection was refused');
}

/** Waits `ms` milliseconds, or one turn of the event loop for none. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (ms > 0) {
      setTimeout(resolve, ms);
    } else {
      setImmediate(resolve);
    }
  });
}

// What keeps the event loop alive while a referenced stream or listener is
// open, as the addon's thread-safe functions do: one timer for them all.
let holds = 0;
let keeper: NodeJS.Timeout | undefined;

/** Keeps the event loop alive while something it stands for is open and referenced. */
class Hold {
  #active = false;
  #referenced = true;
  #held = false;

  set active(active: boolean) {
    this.#active = active;
    this.#sync();
  }

  set referenced(referenced: boolean) {
    this.#referenced = referenced;
    this.#sync();
  }

  #sync(): void {
    const wanted = this.#active && this.#referenced;
    if (wanted && !this.#held) {
      this.#held = true;
      holds += 1;
      if (holds === 1) {
        keeper = setInterval(() => undefined, 2 ** 30);
      }
    } else if (!wanted && this.#held) {
      this.#held = false;
      holds -= 1;
      if (holds === 0) {
        clearInterval(keeper);
        keeper = undefined;
      }
    }
  }
}

/** One direction of a stream: what was written and not yet read. */
class Pipe {
  chunks: Buffer[] = [];
  queued = 0;
  /** The writer shut its side down. */
  ended = false;
  /** Writers waiting for the reader to make room. */
  waiting: (() => void)[] = [];

  take(most: number): Buffer {
    const first = this.chunks[0] ?? Buffer.alloc(0);
    let chunk: Buffer;
    if (first.length <= most) {
      this.chunks.shift();
      chunk = first;
    } else {
      chunk = first.subarray(0, most);
      this.chunks[0] = first.subarray(most);
    }
    this.queued -= chunk.length;
    return chunk;
  }

  clear(): void {
    this.chunks = [];
    this.queued = 0;
  }

  wake(all: boolean): void {
    if (all || this.queued <= MOST_QUEUED) {
      const waiting = this.waiting;
      this.waiting = [];
      for (const resume of waiting) {
        resume();
      }
    }
  }
}

/**
 * One end of a stream in memory, with the addon's `NativeStream` interface:
 * a chunk for each `want`, `null` at the end, writes that wait while the
 * other end has not read, and errors in the addon's form.
 */
export class MemoryStream implements NativeStream {
  readonly peer: NativeAddress | null;
  readonly local: NativeAddress | null;
  /** A test session's pipes report no client's account. */
  readonly account = null;
  /** Whether the stream runs through Tor, which ends it when the session ends. */
  viaTor = false;
  /**
   * Opens a connection on this stream's circuit, for a stream through an
   * exit relay; `undefined` for any other.
   */
  beside: ((address: string, port: number) => Promise<NativeStream>) | undefined;
  #in: Pipe;
  #out: Pipe;
  #other: MemoryStream | undefined;
  #sink: NativeCallback<Buffer | null> | undefined;
  #wanted = 0;
  #scheduled = false;
  #finished = false;
  #destroyed = false;
  #writeEnded = false;
  /**
   * Whether the stream stands for one through Tor, which cannot close one
   * direction: a shutdown then tells the other end nothing.
   */
  #tor = false;
  /** The other end is gone: what this end writes goes nowhere. */
  #severed = false;
  #resetAt: number | undefined;
  #read = 0;
  #writeFailure: (() => Error) | undefined;
  #hold = new Hold();
  #gone: (() => void) | undefined;

  private constructor(
    inbound: Pipe,
    outbound: Pipe,
    peer: NativeAddress | null,
    local: NativeAddress | null,
  ) {
    this.#in = inbound;
    this.#out = outbound;
    this.peer = peer;
    this.local = local;
  }

  /** Opens a connection beside this stream, as the addon's does. */
  async connectBeside(address: string, port: number): Promise<NativeStream> {
    await Promise.resolve();
    // As the addon reads an address: a zone is no part of one.
    if (isIP(address) === 0 || address.includes('%')) {
      throw failure('ERR_INVALID_ARG_VALUE', `${JSON.stringify(address)} is not an IP address`);
    }
    if (this.#destroyed) {
      throw failure('EPIPE', 'broken pipe');
    }
    if (this.beside === undefined) {
      throw failure(
        'ERR_UNDERNEATH_UNSUPPORTED',
        'a connection beside a stream that leaves through no exit relay cannot be made',
      );
    }
    return this.beside(address, port);
  }

  /** Returns at once: the stream was connected when it was made. */
  async connected(): Promise<void> {
    await Promise.resolve();
  }

  /** Returns the two ends of a new stream, each with its own addresses. */
  static pair(
    client: { peer: NativeAddress | null; local: NativeAddress | null },
    server: { peer: NativeAddress | null; local: NativeAddress | null },
    tor: { client: boolean; server: boolean },
    gone: (end: MemoryStream) => void,
  ): [MemoryStream, MemoryStream] {
    const up = new Pipe();
    const down = new Pipe();
    const near = new MemoryStream(down, up, client.peer, client.local);
    const far = new MemoryStream(up, down, server.peer, server.local);
    near.#other = far;
    far.#other = near;
    near.#tor = tor.client;
    far.#tor = tor.server;
    near.viaTor = tor.client;
    far.viaTor = tor.client;
    near.#gone = () => {
      gone(near);
    };
    far.#gone = () => {
      gone(far);
    };
    return [near, far];
  }

  /** Starts reading: from now on each `want` hands one chunk to `sink`. Called once. */
  start(sink: NativeCallback<Buffer | null>): void {
    if (this.#sink !== undefined || this.#destroyed) {
      return;
    }
    this.#sink = sink;
    this.#hold.active = true;
    this.#schedule();
  }

  /** Asks for one more chunk. */
  want(): void {
    if (this.#destroyed || this.#finished) {
      return;
    }
    this.#wanted += 1;
    this.#schedule();
  }

  /** Writes all of `data`, waiting while the other end has too much unread. */
  async write(data: Buffer): Promise<void> {
    await Promise.resolve();
    if (this.#destroyed || this.#writeEnded) {
      throw failure('EPIPE', 'broken pipe');
    }
    if (this.#writeFailure !== undefined) {
      throw this.#writeFailure();
    }
    const other = this.#other;
    if (data.length === 0 || other === undefined || this.#cut(other)) {
      return;
    }
    this.#out.chunks.push(Buffer.from(data));
    this.#out.queued += data.length;
    other.#schedule();
    while (this.#out.queued > MOST_QUEUED && this.#flowing(other)) {
      await new Promise<void>((resolve) => this.#out.waiting.push(resolve));
    }
  }

  /** Ends the writing side: the other end reads what was written, then the end. */
  async shutdown(): Promise<void> {
    await Promise.resolve();
    if (this.#destroyed || this.#writeEnded) {
      return;
    }
    this.#writeEnded = true;
    if (this.#tor) {
      // As through Tor: what was written is sent, and the other end learns
      // of the end only when this end is destroyed.
      return;
    }
    this.#out.ended = true;
    this.#wakeOther();
  }

  /** Ends this end at once: no more reads, writes or callbacks. */
  destroy(): void {
    if (this.#destroyed) {
      return;
    }
    this.#destroyed = true;
    this.#finished = true;
    this.#sink = undefined;
    this.#hold.active = false;
    // The other end reads what was sent, then the end, as after a close.
    this.#out.ended = true;
    this.#in.clear();
    this.#in.wake(true);
    this.#out.wake(true);
    this.#wakeOther();
    this.#gone?.();
  }

  /** Keeps the event loop alive while the stream is open. */
  ref(): void {
    this.#hold.referenced = true;
  }

  /** Lets the event loop end while the stream is open. */
  unref(): void {
    this.#hold.referenced = false;
  }

  /** Resets the stream once this end has read `bytes` more. */
  resetAfter(bytes: number): void {
    this.#resetAt = this.#read + bytes;
  }

  /** Ends the stream in both directions, as when the session closes. */
  sever(): void {
    if (this.#destroyed) {
      return;
    }
    this.#severed = true;
    // Nothing of a closed session keeps the process running, even an end
    // that is never read again.
    this.#hold.active = false;
    this.#in.ended = true;
    this.#out.ended = true;
    this.#out.wake(true);
    this.#schedule();
    this.#wakeOther();
  }

  /**
   * Cuts the stream at this end, as when the connection to a relay under it
   * is closed: an end on Tor fails, and a server out on the network sees
   * the exit relay end the connection.
   */
  cut(): void {
    if (this.#destroyed) {
      return;
    }
    if (!this.#tor) {
      this.#in.ended = true;
      this.#schedule();
      return;
    }
    this.#resetAt = this.#read;
    this.#writeFailure = wasReset;
    this.#severed = true;
    this.#out.wake(true);
    this.#schedule();
  }

  #wakeOther(): void {
    const other = this.#other;
    if (other !== undefined) {
      other.#schedule();
    }
  }

  #flowing(other: MemoryStream): boolean {
    return !this.#destroyed && !this.#cut(other);
  }

  #cut(other: MemoryStream): boolean {
    return other.#destroyed || other.#severed || this.#severed;
  }

  #schedule(): void {
    if (this.#scheduled || this.#destroyed) {
      return;
    }
    this.#scheduled = true;
    setImmediate(() => {
      this.#scheduled = false;
      this.#pump();
    });
  }

  #pump(): void {
    while (this.#wanted > 0 && !this.#finished && !this.#destroyed) {
      const sink = this.#sink;
      if (sink === undefined) {
        return;
      }
      const resetAt = this.#resetAt;
      if (resetAt !== undefined && this.#read >= resetAt) {
        this.#reset(sink);
      } else if (this.#in.queued > 0) {
        const most = resetAt === undefined ? MOST_READ : Math.min(MOST_READ, resetAt - this.#read);
        const chunk = this.#in.take(most);
        this.#read += chunk.length;
        this.#wanted -= 1;
        this.#in.wake(false);
        sink(null, chunk);
      } else if (this.#in.ended) {
        if (resetAt === undefined) {
          this.#finished = true;
          this.#wanted = 0;
          sink(null, null);
        } else {
          this.#reset(sink);
        }
      } else {
        return;
      }
    }
  }

  #reset(sink: NativeCallback<Buffer | null>): void {
    this.#finished = true;
    this.#wanted = 0;
    this.#writeFailure = wasReset;
    this.#severed = true;
    this.#out.ended = true;
    this.#out.wake(true);
    this.#wakeOther();
    sink(wasReset(), null);
  }
}

/**
 * A stream through an exit relay whose connection is not made yet: what is
 * written goes with the request to connect, and is lost if that fails.
 */
class EarlyStream implements NativeStream {
  readonly account = null;
  #making: Promise<NativeStream>;
  #made: NativeStream | undefined;
  #settled = false;
  #destroyed = false;
  #sent: Buffer[] = [];
  #queued = 0;

  constructor(making: Promise<NativeStream>) {
    this.#making = making.then(
      (made) => {
        this.#settled = true;
        if (this.#destroyed) {
          made.destroy();
          throw failure('EPIPE', 'broken pipe');
        }
        this.#made = made;
        for (const data of this.#sent.splice(0)) {
          made.write(data).catch(() => undefined);
        }
        return made;
      },
      (error: unknown) => {
        this.#settled = true;
        this.#sent = [];
        throw error;
      },
    );
    this.#making.catch(() => undefined);
  }

  get peer(): NativeAddress | null {
    return this.#made?.peer ?? null;
  }

  get local(): NativeAddress | null {
    return this.#made?.local ?? null;
  }

  async connected(): Promise<void> {
    await this.#making;
  }

  async write(data: Buffer): Promise<void> {
    if (!this.#settled && !this.#destroyed && this.#queued <= MOST_QUEUED) {
      this.#sent.push(Buffer.from(data));
      this.#queued += data.length;
      return;
    }
    const copy = Buffer.from(data);
    await (await this.#making).write(copy);
  }

  async shutdown(): Promise<void> {
    await (await this.#making).shutdown();
  }

  async connectBeside(address: string, port: number): Promise<NativeStream> {
    return (await this.#making).connectBeside(address, port);
  }

  destroy(): void {
    this.#destroyed = true;
    this.#sent = [];
    this.#made?.destroy();
  }

  // The socket reads and holds the stream only once it is connected.

  start(sink: NativeCallback<Buffer | null>): void {
    this.#made?.start(sink);
  }

  want(): void {
    this.#made?.want();
  }

  ref(): void {
    this.#made?.ref();
  }

  unref(): void {
    this.#made?.unref();
  }
}

/**
 * A listener in memory, with the addon's `NativeListener` interface: each
 * connection made to it in the same test session is handed to its sink.
 */
export class MemoryListener implements NativeListener {
  readonly address: NativeListenerAddress;
  /** Whether a client's socket gets its circuit's address. */
  readonly circuits: boolean;
  #sink: NativeCallback<NativeStream> | undefined;
  #pending: MemoryStream[] = [];
  #closed = false;
  #hold = new Hold();
  #published: () => Promise<void>;
  #gone: () => void;

  /** Creates a listener at `address`; `published` stands for publication, `gone` is called on close. */
  constructor(
    address: NativeListenerAddress,
    circuits: boolean,
    published: () => Promise<void>,
    gone: () => void,
  ) {
    this.address = address;
    this.circuits = circuits;
    this.#published = published;
    this.#gone = gone;
  }

  /** Starts accepting: each connection goes to `sink`. Called once. */
  start(sink: NativeCallback<NativeStream>): void {
    if (this.#sink !== undefined || this.#closed) {
      return;
    }
    this.#sink = sink;
    this.#hold.active = true;
    const pending = this.#pending;
    this.#pending = [];
    for (const end of pending) {
      this.#deliver(end);
    }
  }

  /** Hands `end` to the listener; returns `false` if it is closed. */
  offer(end: MemoryStream): boolean {
    if (this.#closed) {
      return false;
    }
    if (this.#sink === undefined) {
      this.#pending.push(end);
    } else {
      this.#deliver(end);
    }
    return true;
  }

  #deliver(end: MemoryStream): void {
    setImmediate(() => {
      const sink = this.#sink;
      if (sink === undefined) {
        end.destroy();
      } else {
        sink(null, end);
      }
    });
  }

  /** Tells `sink` once an onion address is published, and at once for any other. */
  reachable(sink: NativeCallback<undefined>): void {
    this.#published().then(
      () => {
        if (!this.#closed) {
          sink(null, undefined);
        }
      },
      (failure: unknown) => {
        if (!this.#closed) {
          sink(failure instanceof Error ? failure : new Error(String(failure)), undefined);
        }
      },
    );
  }

  /** Stops listening; connections not yet accepted are closed. */
  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#sink = undefined;
    this.#hold.active = false;
    for (const end of this.#pending) {
      end.destroy();
    }
    this.#pending = [];
    this.#gone();
    await Promise.resolve();
  }

  /** Keeps the event loop alive while the listener listens. */
  ref(): void {
    this.#hold.referenced = true;
  }

  /** Lets the event loop end while the listener listens. */
  unref(): void {
    this.#hold.referenced = false;
  }
}

/** Where a datagram goes once its address is settled, and what reaching it exposes. */
export interface DatagramDestination {
  address: string;
  port: number;
  exposure: 'loopback' | 'localNetwork';
}

/** What a datagram socket in memory asks of its session. */
interface DatagramWorld {
  /** Settles `host` and `port` as a destination of `family`, or throws as the core does. */
  destination(host: string, port: number, family: number): DatagramDestination;
  /** Returns the addresses of `family` that `host` names, to be tried in turn. */
  candidates(host: string, family: number): string[];
  /** Reports an exposure the gate admitted. */
  report(exposure: Exposure, to: string): void;
  /** Passes a socket bound again at `address` through the gate, or throws its refusal. */
  rebind(address: NativeAddress): void;
  /** Returns the socket bound at `at`, an address and port. */
  bound(at: string): MemoryUdpSocket | undefined;
  /** Called when the socket closes. */
  gone(): void;
}

/**
 * The most hosts a datagram socket remembers having sent to, as in the
 * core, which is also the most new hosts it reports at once; one more may
 * be reported each second.
 */
const DATAGRAM_HOSTS = 256;

/** The most datagrams a socket holds before it starts receiving; more are dropped, as a full system buffer drops them. */
const MOST_PENDING = 256;

/** The largest datagram UDP carries. */
const MOST_DATAGRAM = 65_507;

/**
 * A datagram socket in memory, with the addon's `NativeUdpSocket`
 * interface: datagrams go to the sockets of the same test session, and the
 * gate admits and reports each destination as the core's does.
 */
export class MemoryUdpSocket implements NativeUdpSocket {
  readonly address: NativeAddress;
  #family: number;
  #world: DatagramWorld;
  #peer: NativeAddress | null = null;
  #sink: NativeCallback<NativeDatagram> | undefined;
  #pending: NativeDatagram[] = [];
  #closed = false;
  #hold = new Hold();
  /** The hosts the gate admitted datagrams to, oldest first. */
  #admitted: string[] = [];
  /** How many new hosts may be reported now, and when that was last refilled. */
  #reports = DATAGRAM_HOSTS;
  #earned = Date.now();

  /** Creates a socket bound at `address`, of `family`, 4 or 6. */
  constructor(address: NativeAddress, family: number, world: DatagramWorld) {
    this.address = address;
    this.#family = family;
    this.#world = world;
  }

  /** The peer of a connected socket. */
  get peer(): NativeAddress | null {
    return this.#peer;
  }

  /** Starts receiving: each datagram goes to `sink`. Called once. */
  start(sink: NativeCallback<NativeDatagram>): void {
    if (this.#sink !== undefined || this.#closed) {
      return;
    }
    this.#sink = sink;
    this.#hold.active = true;
    const pending = this.#pending;
    this.#pending = [];
    for (const datagram of pending) {
      this.#deliver(datagram);
    }
  }

  /** Sends `data` to `host` and `port`, or to the peer of a connected socket. */
  async send(data: Buffer, host?: string, port?: number): Promise<number> {
    await Promise.resolve();
    this.#check();
    let to: { address: string; port: number };
    if (host === undefined || port === undefined) {
      const peer = this.#peer;
      if (peer === null) {
        throw failure('ENOTCONN', 'the socket is not connected');
      }
      to = peer;
    } else {
      const destination = this.#world.destination(host, port, this.#family);
      this.remember(destination, true);
      to = destination;
    }
    if (data.length > MOST_DATAGRAM) {
      throw failure('EMSGSIZE', 'the datagram is too long');
    }
    const target = this.#world.bound(endpoint(to.address, to.port));
    target?.receive(Buffer.from(data), this.address);
    return data.length;
  }

  /** Connects the socket to `host` and `port`. */
  async connect(host: string, port: number): Promise<NativeAddress> {
    await Promise.resolve();
    this.#check();
    // As in the core, each address of a name is tried until one is admitted.
    let last = failure('EINVAL', 'could not resolve to any address');
    for (const candidate of this.#world.candidates(host, this.#family)) {
      try {
        const to = this.#world.destination(candidate, port, this.#family);
        this.remember(to, true);
        this.#peer = { address: to.address, family: familyOf(to.address), port: to.port };
        return this.#peer;
      } catch (error) {
        last = error as Error;
      }
    }
    throw last;
  }

  /**
   * Disconnects the socket from its peer. The addon binds another socket to
   * the same address in its place, which the gate admits again and which
   * remembers no host, so this does the same.
   */
  async disconnect(): Promise<void> {
    await Promise.resolve();
    this.#check();
    this.#world.rebind(this.address);
    this.#peer = null;
    this.#admitted = [];
  }

  /** Accepts a TTL, which nothing in memory counts down. */
  setTtl(ttl: number): void {
    this.#check();
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > 255) {
      throw failure('EINVAL', 'invalid argument');
    }
  }

  /**
   * Remembers that the gate admitted `to`'s host, whatever the port, and
   * reports `to` the first time, as the core does.
   */
  remember(to: DatagramDestination, report: boolean): void {
    const host = endpoint(to.address, 0);
    const at = this.#admitted.indexOf(host);
    if (at >= 0) {
      this.#admitted.splice(at, 1);
    } else if (report && this.#spend()) {
      this.#world.report(to.exposure, endpoint(to.address, to.port));
    }
    this.#admitted.push(host);
    if (this.#admitted.length > DATAGRAM_HOSTS) {
      this.#admitted.shift();
    }
  }

  /** Takes one report of a new host from the budget, refilled at one a second; `false` once it is spent. */
  #spend(): boolean {
    const now = Date.now();
    const earned = Math.floor((now - this.#earned) / 1000);
    if (earned > 0) {
      this.#reports = Math.min(DATAGRAM_HOSTS, this.#reports + earned);
      this.#earned = now;
    }
    if (this.#reports === 0) {
      return false;
    }
    this.#reports -= 1;
    return true;
  }

  /** Takes a datagram from `from`, unless the socket is connected to another peer. */
  receive(data: Buffer, from: NativeAddress): void {
    const peer = this.#peer;
    if (
      this.#closed ||
      (peer !== null && (peer.address !== from.address || peer.port !== from.port))
    ) {
      return;
    }
    const datagram = { data, address: from.address, family: from.family, port: from.port };
    if (this.#sink === undefined) {
      if (this.#pending.length < MOST_PENDING) {
        this.#pending.push(datagram);
      }
    } else {
      this.#deliver(datagram);
    }
  }

  #deliver(datagram: NativeDatagram): void {
    setImmediate(() => {
      this.#sink?.(null, datagram);
    });
  }

  #check(): void {
    if (this.#closed) {
      throw failure('ERR_SOCKET_DGRAM_NOT_RUNNING', 'Not running');
    }
  }

  /** Closes the socket. */
  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#sink = undefined;
    this.#pending = [];
    this.#hold.active = false;
    this.#world.gone();
  }

  /** Keeps the event loop alive while the socket is open. */
  ref(): void {
    this.#hold.referenced = true;
  }

  /** Lets the event loop end while the socket is open. */
  unref(): void {
    this.#hold.referenced = false;
  }
}

/** A host as the session matches it: lower case, without brackets or a final dot. */
export function hostKey(host: string): string {
  let name = host.toLowerCase();
  if (name.startsWith('[') && name.endsWith(']')) {
    name = name.slice(1, -1);
  }
  if (isIP(name) === 6) {
    return canonicalV6(name);
  }
  return name.endsWith('.') ? name.slice(0, -1) : name;
}

/**
 * Returns a name as the core's address book keeps and matches it: without
 * one final dot, in lower case, and nothing else changed, brackets
 * included.
 */
function bookKey(name: string): string {
  return (name.endsWith('.') ? name.slice(0, -1) : name).toLowerCase();
}

/** Returns an IPv6 address in its shortest form, as the core writes it. */
function canonicalV6(address: string): string {
  const at = address.indexOf('%');
  const bare = at < 0 ? address : address.slice(0, at);
  return new URL(`http://[${bare}]/`).hostname.slice(1, -1);
}

/** Returns an address and port as the core writes them: `[::1]:80` for IPv6. */
export function endpoint(host: string, port: number): string {
  return isIP(host) === 6 ? `[${host}]:${String(port)}` : `${host}:${String(port)}`;
}

/**
 * Returns an address as the core writes it, in its own family: IPv6 in its
 * shortest form, and one that maps IPv4 as `::ffff:a.b.c.d`.
 */
function ipText(address: string): string {
  if (isIP(address) !== 6) {
    return address;
  }
  const v4 = canonical(address);
  return isIP(v4) === 4 ? `::ffff:${v4}` : canonicalV6(address);
}

/** Returns an IPv4 address that an IPv6 one maps (`::ffff:a.b.c.d`), or the address as it is. */
function canonical(address: string): string {
  if (isIP(address) !== 6) {
    return address;
  }
  const v6 = canonicalV6(address);
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
  if (mapped?.[1] !== undefined) {
    return mapped[1];
  }
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
  if (hex?.[1] !== undefined && hex[2] !== undefined) {
    const high = parseInt(hex[1], 16);
    const low = parseInt(hex[2], 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join('.');
  }
  return v6;
}

/**
 * Returns the exposure of a direct connection to `address`, or `undefined`
 * for one that goes through Tor, by the core's zones: loopback; RFC 1918,
 * link-local and IPv6 unique local addresses; everything else.
 */
export function zoneOf(address: string): 'loopback' | 'localNetwork' | undefined {
  const ip = canonical(address);
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ip.split('.').map(Number);
    if (a === 127) {
      return 'loopback';
    }
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
      return 'localNetwork';
    }
    if (a === 169 && b === 254) {
      return 'localNetwork';
    }
    return undefined;
  }
  if (ip === '::1') {
    return 'loopback';
  }
  const first = parseInt(ip.split(':')[0] ?? '', 16);
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80) {
    return 'localNetwork';
  }
  return undefined;
}

/** The suffixes the core never asks an exit relay to look up. */
const LOCAL_SUFFIXES = [
  'local',
  'home.arpa',
  'in-addr.arpa',
  'ip6.arpa',
  'resolver.arpa',
  'service.arpa',
  'ipv4only.arpa',
  'test',
  'invalid',
  'example',
  'alt',
  'internal',
  'home',
  'corp',
  'mail',
  'lan',
  'localdomain',
  'intranet',
  'private',
  'i2p',
  'exit',
];

/** Returns the eight 16-bit groups of an IPv6 address. */
function groupsOf(address: string): number[] {
  const v6 = canonicalV6(address);
  const [head = '', tail] = v6.split('::');
  const part = (text: string): number[] =>
    text === ''
      ? []
      : text.split(':').flatMap((group) => {
          const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(group);
          return v4 === null
            ? [parseInt(group, 16)]
            : [Number(v4[1]) * 256 + Number(v4[2]), Number(v4[3]) * 256 + Number(v4[4])];
        });
  const first = part(head);
  const last = tail === undefined ? [] : part(tail);
  return [...first, ...new Array<number>(8 - first.length - last.length).fill(0), ...last];
}

/** Returns the IPv4 address that two 16-bit groups hold. */
function joined(high: number, low: number): string {
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

function isDestinationV4(address: string): boolean {
  const [a = 0] = address.split('.').map(Number);
  return address !== '0.0.0.0' && address !== '255.255.255.255' && (a < 224 || a > 239);
}

/**
 * Whether anything can be sent to `address`, as in the core: not the
 * unspecified address, a multicast group or the IPv4 broadcast address,
 * nor an IPv6 address under NAT64's prefix for local use, nor a public
 * IPv6 address that embeds an IPv4 address that is private or no
 * destination, in any of the formats the core reads.
 */
export function isDestination(address: string): boolean {
  const ip = canonical(address);
  if (isIP(ip) === 4) {
    return isDestinationV4(ip);
  }
  const g = groupsOf(ip);
  if (g.every((group) => group === 0) || (g[0] ?? 0) >= 0xff00) {
    return false;
  }
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) {
    return false;
  }
  if (zoneOf(ip) !== undefined) {
    return true;
  }
  const last = joined(g[6] ?? 0, g[7] ?? 0);
  const embedded: string[] = [];
  if (g.slice(0, 6).every((group) => group === 0) && ((g[6] ?? 0) !== 0 || (g[7] ?? 0) > 1)) {
    embedded.push(last);
  } else if (g.slice(0, 4).every((group) => group === 0) && g[4] === 0xffff && g[5] === 0) {
    embedded.push(last);
  } else if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((group) => group === 0)) {
    embedded.push(last);
  } else if (g[0] === 0x2002) {
    embedded.push(joined(g[1] ?? 0, g[2] ?? 0));
  } else if (g[0] === 0x2001 && g[1] === 0) {
    const client = joined((g[6] ?? 0) ^ 0xffff, (g[7] ?? 0) ^ 0xffff);
    embedded.push(joined(g[2] ?? 0, g[3] ?? 0), client);
  } else if ([0, 0x100, 0x200, 0x300].includes(g[4] ?? -1) && g[5] === 0x5efe) {
    embedded.push(last);
  }
  return embedded.every((v4) => isDestinationV4(v4) && zoneOf(v4) === undefined);
}

/**
 * Whether `name` is a host name as the core reads one: labels of 1 to 63
 * ASCII letters, digits, `-` and `_`, 253 bytes at most, and a last label
 * that is no number, which would be an IPv4 address in a form not read.
 */
export function isHostName(name: string): boolean {
  const bare = name.endsWith('.') ? name.slice(0, -1) : name;
  const labels = bare.split('.');
  const last = labels.at(-1) ?? '';
  return (
    bare.length <= 253 &&
    labels.every((label) => /^[A-Za-z0-9_-]{1,63}$/.test(label)) &&
    !/^\d+$/.test(last) &&
    !/^0x[0-9a-f]*$/i.test(last)
  );
}

/**
 * Whether `name` can name a session, as the core requires of the
 * application's name, which names its folders: letters, digits, `-`, `_`
 * and `.`, 64 bytes at most, no dot first or last, and no name Windows
 * keeps for a device.
 */
function isPlainName(name: string): boolean {
  const stem = (name.split('.')[0] ?? '').toLowerCase();
  return (
    /^[A-Za-z0-9_.-]{1,64}$/.test(name) &&
    !name.startsWith('.') &&
    !name.endsWith('.') &&
    !['con', 'prn', 'aux', 'nul'].includes(stem) &&
    !/^(com|lpt)\d$/.test(stem)
  );
}

/** Whether the core refuses to look up the names of `address` through Tor, as a local one. */
function refusesReverse(address: string): boolean {
  const ip = canonical(address);
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ip.split('.').map(Number);
    return zoneOf(ip) !== undefined || !isDestinationV4(ip) || (a === 100 && (b & 0xc0) === 0x40);
  }
  return zoneOf(ip) !== undefined || !isDestination(ip);
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/**
 * Returns the onion service that `host` names, `xxx.onion` in lower case,
 * judged by its last two labels as Tor reads it: a version 3 address whose
 * checksum holds. Returns `undefined` for any other host.
 */
export function onionService(host: string): string | undefined {
  const name = host.toLowerCase().replace(/\.$/, '');
  const labels = name.split('.');
  if (labels.length < 2 || labels.at(-1) !== 'onion') {
    return undefined;
  }
  const id = labels.at(-2) ?? '';
  if (!/^[a-z2-7]{56}$/.test(id)) {
    return undefined;
  }
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of id) {
    value = (value << 5) | BASE32.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 255);
    }
  }
  const decoded = Buffer.from(bytes);
  const key = decoded.subarray(0, 32);
  const version = decoded.subarray(34, 35);
  const checksum = createHash('sha3-256')
    .update(Buffer.from('.onion checksum'))
    .update(key)
    .update(version)
    .digest()
    .subarray(0, 2);
  return version[0] === 3 && checksum.equals(decoded.subarray(32, 34)) ? `${id}.onion` : undefined;
}

/**
 * Returns the exposure of the path of a Unix socket or named pipe on
 * `platform`, or throws as the core does for one that cannot be used
 * there: on Windows, only a local pipe's name, `\\.\pipe\` and a name; on
 * other systems every path is a Unix socket's.
 */
export function pathExposure(path: string, platform: NodeJS.Platform): 'unixSocket' | 'namedPipe' {
  if (platform !== 'win32') {
    return 'unixSocket';
  }
  const remote = /^\\\\([^\\.?][^\\]*)\\/.exec(path);
  if (remote !== null) {
    throw unsupported(
      `a named pipe of ${remote[1] ?? ''}, which is reached over the network outside Tor: ${path},`,
    );
  }
  if (!/^\\\\\.\\pipe\\[^\\]/i.test(path) || path.includes('/')) {
    throw failure(
      'EINVAL',
      `${path}, which is not written as a local pipe's name, \\\\.\\pipe\\ and a name`,
    );
  }
  return 'namedPipe';
}

/** Returns the key a path is matched by: a pipe's name as it is, a Unix socket's path made absolute. */
export function pathKey(path: string): string {
  return path.startsWith('\\\\') ? path : resolve(path);
}

/** Whether the core treats `name` as local: one label, or under a local suffix. */
function isLocalName(name: string): boolean {
  return (
    !name.includes('.') ||
    LOCAL_SUFFIXES.some((suffix) => name === suffix || name.endsWith(`.${suffix}`))
  );
}

function isLocalhost(name: string): boolean {
  return name === 'localhost' || name.endsWith('.localhost');
}

function isOnion(name: string): boolean {
  return name.endsWith('.onion');
}

function familyOf(address: string): string {
  return isIP(address) === 6 ? 'IPv6' : 'IPv4';
}

/** Where a connection goes once its name is settled. */
interface Destination {
  /** The route or listener that takes it. */
  to: { route: Deliver; onion: boolean } | { listener: MemoryListener };
  /** The address of a direct connection, which both ends report. */
  direct?: { address: string; port: number };
  /** The address a connection through Tor was asked for, which the client reports as its peer. */
  peer?: { address: string; port: number };
  /** A Unix socket or named pipe, which is direct with no address. */
  path?: true;
}

/** The kinds of session-wide event that also go to the handle whose call started the client. */
const STARTUP = new Set([
  'starting',
  'trying',
  'notReached',
  'stateDiscarded',
  'stateNotKept',
  'ready',
]);

/** The ports a listener or datagram socket bound to port 0 is given, as a system's dynamic range. */
const FIRST_PORT = 49152;
const PORTS = 65536 - FIRST_PORT;

/** The connections through Tor of one kind: to servers beyond an exit relay, or to onion services. */
class Tally {
  opened = 0;
  failed = 0;
  // How long the last ones took to open, in milliseconds.
  times: number[] = [];

  /**
   * Counts the connection `opening` makes, which gives `undefined` where
   * nothing takes it. An `early` one counts as opened at once, as in the
   * core, and its time does not count.
   */
  async count<T>(early: boolean, opening: () => Promise<T | undefined>): Promise<T | undefined> {
    if (early) {
      this.opened += 1;
      return opening();
    }
    const began = performance.now();
    let opened: T | undefined;
    try {
      opened = await opening();
    } finally {
      if (opened === undefined) {
        this.failed += 1;
      } else {
        this.opened += 1;
        this.times = [...this.times.slice(-31), performance.now() - began];
      }
    }
    return opened;
  }

  /** The median of the last times. */
  get time(): number | undefined {
    return this.times.toSorted((a, b) => a - b)[Math.floor(this.times.length / 2)];
  }
}

/** What every handle on one test session shares: its routes, names, listeners, keys and client. */
class World {
  routes = new Map<string, Deliver>();
  // The test's `lookups`: the hosts file's entries, and the exit relay's answers.
  lookups = new Map<string, string[]>();
  // The address book: what `setHost` gives.
  book = new Map<string, string[]>();
  bootstrap: Bootstrap = { delay: 0, fails: false, notReached: {} };
  bridges: Bridges = { fetched: [], failing: {} };
  reach: NativeReach = { mode: 'direct', bridges: [], relays: true, direct: true, fetch: true };
  // The way the client goes by, while it is started.
  way: Way | undefined;
  // The lines the Tor Project gave a start, for the way `kept`.
  kept: readonly string[] = [];
  // The onion addresses a change of way made unreachable, to be announced
  // again once the session has started.
  unserved = new Set<string>();
  // How often `setReach` changed the ways, which a start under way follows.
  reached = 0;
  listeners = new Map<string, MemoryListener>();
  streams = new Set<MemoryStream>();
  // The datagram sockets, by the address and port they are bound to.
  datagrams = new Map<string, MemoryUdpSocket>();
  started = false;
  // Whether `trigger('offline')` took the Tor network away, and whether the
  // client is put to sleep.
  offline = false;
  suspended = false;
  exits = new Tally();
  services = new Tally();
  // The figures a test sets in place of the session's own.
  figures: Partial<Metrics> = {};
  starting: Promise<void> | undefined;
  // The last handle has closed: the client is stopped for good.
  closed = false;
  next: Fault[] = [];
  faults = new Map<string, Fault>();
  port = FIRST_PORT - 1;
  // The clients each onion address admits, as hex public keys; absent for any client.
  admits = new Map<string, Set<string>>();
  // The onion addresses the session holds a key for.
  onions = new Set<string>();
  // The onion addresses kept from being published.
  unpublished = new Set<string>();
  // The introduction defences each onion address runs with, as `defencesOf` gives them.
  defences = new Map<string, string>();
  // The onion addresses reported reachable since they were last published.
  announced = new Set<string>();
  // The client keys the session holds, by onion address, as hex public keys.
  clientKeys = new Map<string, string>();
  // The client keys handles hold for connections being made, by onion
  // address: the key's public key in hex, and how many connections hold it.
  leases = new Map<string, { key: string; count: number }>();
  // How many circuits of their own connections of `fresh` handles took.
  fresh = 0;
  name = 'test';
  // What the circuits' addresses are made from, and how often they were renewed.
  seed = randomBytes(16);
  generation = 0;
  // The handles open on the session; the last to close ends it.
  handles = 0;
  // The listeners of the session's first handle, which hear every event.
  readonly sessionSinks: ((event: NativeEvent) => void)[];

  /** Creates the world of a session whose first handle's listeners are `sinks`. */
  constructor(sinks: ((event: NativeEvent) => void)[]) {
    this.sessionSinks = sinks;
  }

  /** Returns the address a server sees for a circuit no other connection shares. */
  freshCircuit(): string {
    this.fresh += 1;
    return this.circuit('fresh', String(this.fresh));
  }

  /**
   * Returns the address a server sees for a client's circuit, which renewal
   * changes: of an isolation key the application gave (`key`), of the host
   * a handle with none connects to (`host`), or of one fresh connection.
   * As in the core, no key of one kind equals one of another, whatever the
   * application's key holds.
   */
  circuit(kind: 'fresh' | 'key' | 'host', value: string): string {
    const digest = createHash('sha256')
      .update(this.seed)
      .update(JSON.stringify([kind, value, this.generation]))
      .digest('hex');
    return `100::${(digest.slice(0, 16).match(/.{4}/g) ?? []).join(':')}`;
  }
}

/**
 * Whether a `lookups` entry stands for the hosts file: a name of local
 * form, or one with a private address, which no exit relay would answer.
 * Any other entry stands for the exit relay's answer.
 */
function fromFile(name: string, addresses: readonly string[]): boolean {
  return isLocalName(name) || addresses.some((address) => zoneOf(address) !== undefined);
}

/**
 * A session in memory, with the addon's `NativeSession` interface: routes
 * and listeners in place of the network, the `lookups` table in place of
 * the hosts file and of the exit relay's lookups, and the gate's rules
 * applied as the core applies them.
 */
export class MemorySession implements NativeSession {
  #strict = false;
  #refuse = new Set<string>();
  #sinks: ((event: NativeEvent) => void)[] = [];
  #closed = false;
  // The addresses this handle's lookups give: 4, 6, or either.
  #family: number | undefined;
  // The isolation key this handle's connections through Tor share; without
  // one, connections to each host share theirs.
  #isolation: string | undefined;
  // Whether each connection through Tor takes a circuit of its own.
  #fresh = false;
  // The client key this handle's connections to its service use: the
  // service's host and the key's public key in hex.
  #clientKey: { host: string; publicKey: string } | undefined;
  // Whether this handle reads no hosts file.
  #noHostsFile = false;
  // What every handle on the session shares.
  #world: World;

  /** Creates a test session's first handle; `derive` makes the others. */
  constructor() {
    this.#world = new World(this.#sinks);
    this.#world.handles = 1;
  }

  /**
   * Takes the gate's rules from the options the addon would get, gives the
   * session their names and `clientKeys` as the addon does, and returns
   * this session.
   */
  open(options: NativeSessionOptions, clientKeys: readonly NativeClientKey[] = []): this {
    if (!isPlainName(options.name)) {
      throw failure(
        'ERR_UNDERNEATH_INVALID_CONFIG',
        "the application's name is not a plain file name, which its folders are named by: " +
          'letters, digits, `-`, `_` and `.`, 64 bytes at most, with no dot first or last, ' +
          'and no name Windows reserves for a device',
      );
    }
    this.#strict = options.strict;
    this.#refuse = new Set(options.refuse);
    this.#noHostsFile = options.noHostsFile;
    if (options.reach !== undefined) {
      this.#checkReach(options.reach);
      this.#world.reach = options.reach;
    }
    // Folded as the core folds it, ASCII letters alone.
    this.#world.name = options.name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    for (const key of clientKeys) {
      this.addClientKey(key);
    }
    for (const { name, addresses } of options.hosts ?? []) {
      this.setHost(name, addresses);
    }
    return this;
  }

  /**
   * Returns the key kept under `label`. Test sessions keep keys in memory,
   * for the process, by the session's name, so a later test session of the
   * same name gets the same key, as a later run of a real one would. A new
   * key is made by the addon, which this call therefore loads.
   */
  async keepOnionKey(label: string): Promise<NativeOnionKey> {
    this.#check();
    const at = `${this.#world.name}\u0000${label}`;
    let key = KEPT.get(at);
    if (key === undefined) {
      if (
        [...KEPT.keys()].filter((kept) => kept.startsWith(`${this.#world.name}\u0000`)).length >= 64
      ) {
        throw failure('EDQUOT', 'the session keeps 64 onion keys already');
      }
      key = binding().NativeOnionKey.generate();
      KEPT.set(at, key);
    }
    await delay(0);
    return key;
  }

  /** Wipes the key kept under `label`. */
  async wipeOnionKey(label: string): Promise<void> {
    this.#check();
    const key = KEPT.get(`${this.#world.name}\u0000${label}`);
    KEPT.delete(`${this.#world.name}\u0000${label}`);
    if (key !== undefined) {
      this.#world.onions.delete(key.address);
    }
    await delay(0);
  }

  /** Gives later connections through Tor new circuits, which onion servers see at new addresses. */
  renewCircuits(): void {
    this.#check();
    this.#world.generation += 1;
  }

  /** Sends connections to `target` to `deliver`, or to nothing for `undefined`. */
  route(target: string, deliver: Deliver | undefined): void {
    if (deliver === undefined) {
      this.#world.routes.delete(target);
    } else {
      this.#world.routes.set(target, deliver);
    }
  }

  /** Gives `name` the addresses a lookup answers with. */
  lookupsOf(name: string, addresses: readonly string[]): void {
    this.#world.lookups.set(hostKey(name), addresses.map(hostKey));
  }

  /** Sets how the connection to the Tor network goes. */
  set bootstrap(bootstrap: Bootstrap) {
    this.#world.bootstrap = bootstrap;
  }

  /** Sets what the session answers of bridges. */
  set bridges(bridges: Bridges) {
    this.#world.bridges = bridges;
  }

  /** Makes the next connection or lookup fail with `fault`. */
  failNext(fault: Fault): void {
    this.#world.next.push(fault);
  }

  /** Makes every connection to `target`, a host, a host and port or a path, fail with `fault`. */
  failRoute(target: string, fault: Fault | undefined): void {
    if (fault === undefined) {
      this.#world.faults.delete(target);
    } else {
      this.#world.faults.set(target, fault);
    }
  }

  /** Sends `event` to the session's subscribers, as the core would. */
  inject(event: NativeEvent): void {
    if (event.kind === 'ready') {
      const way = (event.way as Way | undefined) ?? this.#ways()[0] ?? 'relays';
      this.#world.started = true;
      this.#world.offline = false;
      this.#world.way = way;
      this.#emit({ ...event, way });
      return;
    }
    if (event.kind === 'offline' || event.kind === 'online') {
      this.#world.offline = event.kind === 'offline';
    }
    this.#emit(event);
  }

  /** The way the session reaches the Tor network by, or `null` before it has started. */
  get way(): string | null {
    return this.started ? (this.#world.way ?? null) : null;
  }

  /** Sets figures `metrics` gives in place of the session's own. */
  set figures(figures: Partial<Metrics>) {
    this.#world.figures = figures;
  }

  /** The session's condition and its connections, with no relay or circuit, and the figures a test set. */
  metrics(): NativeMetrics {
    const { started } = this;
    const { starting, offline, suspended, exits, services, figures } = this.#world;
    const given = Object.entries(figures).map(([name, figure]) => [name, figure ?? undefined]);
    return {
      condition: started
        ? suspended
          ? 'suspended'
          : offline
            ? 'offline'
            : 'online'
        : starting === undefined
          ? 'notStarted'
          : 'starting',
      relayConnections: 0,
      circuitsReady: 0,
      circuitsBuilding: 0,
      circuitsBuilt: 0,
      circuitsFailed: 0,
      connectionsOpened: exits.opened,
      connectionsFailed: exits.failed,
      connectionsRetried: 0,
      ...(exits.time === undefined ? {} : { connectTime: exits.time }),
      onionConnectionsOpened: services.opened,
      onionConnectionsFailed: services.failed,
      onionConnectionsRetried: 0,
      ...(services.time === undefined ? {} : { onionConnectTime: services.time }),
      bytesReceived: 0,
      bytesSent: 0,
      ...(Object.fromEntries(given) as Partial<NativeMetrics>),
    };
  }

  /** Throws as the addon does for a `reach` that no session could use. */
  #checkReach(reach: NativeReach): void {
    checkBridgeLines(reach.bridges, 'bridge');
    checkCount(reach.bridges);
    checkThrough(reach.request?.through ?? []);
    if (this.#ways(reach).every((way) => way === 'kept')) {
      throw invalidConfig(
        'the session has no way to the Tor network: it needs bridges, or a way to ask for some',
      );
    }
  }

  /** Returns the ways `reach` allows, in the order they are tried. */
  #ways(reach: NativeReach = this.#world.reach): Way[] {
    if (reach.mode !== 'automatic') {
      return [reach.mode === 'bridges' ? 'bridges' : 'relays'];
    }
    const asks = reach.request;
    const openly = reach.direct && asks?.direct !== false;
    return [
      ...(reach.bridges.length > 0 ? (['bridges'] as const) : []),
      ...(reach.relays && reach.direct ? (['relays'] as const) : []),
      ...(reach.fetch && this.#world.kept.some((line) => takes(reach, line))
        ? (['kept'] as const)
        : []),
      ...(reach.fetch && (openly || (asks?.through.length ?? 0) > 0) ? (['fetched'] as const) : []),
    ];
  }

  /**
   * Changes the ways the session may go by. A session that has started by
   * one that is not allowed fails its streams through Tor, starts again, and
   * publishes its onion addresses anew, as in the core.
   */
  async setReach(reach: NativeReach): Promise<void> {
    this.#check();
    this.#checkReach(reach);
    const world = this.#world;
    const before = world.reach;
    world.reach = reach;
    const { way } = world;
    const stays =
      way === 'kept' || way === 'fetched'
        ? reach.mode === 'automatic' &&
          reach.fetch &&
          world.kept.filter((line) => takes(before, line)).every((line) => takes(reach, line))
        : way !== undefined &&
          this.#ways(reach).includes(way) &&
          (way !== 'bridges' ||
            (before.bridges.length === reach.bridges.length &&
              before.bridges.every((line, index) => line === reach.bridges[index])));
    world.reached += 1;
    if (!world.started || stays) {
      await delay(0);
      return;
    }
    world.started = false;
    world.way = undefined;
    for (const stream of [...world.streams]) {
      if (stream.viaTor) {
        stream.cut();
      }
    }
    for (const address of [...world.announced]) {
      world.announced.delete(address);
      world.unserved.add(address);
      this.#emit({ kind: 'unreachable', address });
    }
    // The events of this start are the session's: no call of a scope made it.
    await this.#tor(true);
  }

  // What ends each trial and request under way, by its number.
  #calls = new Map<number, () => void>();

  /** Waits one turn of the event loop, or fails once `endCall(id)` is called. */
  async #turn(id: number): Promise<void> {
    try {
      await new Promise<void>((resolve, reject) => {
        this.#calls.set(id, () => {
          reject(failure('ABORT_ERR', 'the call was aborted'));
        });
        setImmediate(resolve);
      });
    } finally {
      this.#calls.delete(id);
    }
  }

  /** Ends the call `id`, if it is under way. */
  endCall(id: number): void {
    this.#calls.get(id)?.();
  }

  /** Tries no bridge: one the test gave no stage for works. */
  async checkBridge(line: string, id: number): Promise<number> {
    this.#check();
    if (!isBridgeLine(line)) {
      throw failure('ERR_INVALID_ARG_VALUE', 'the bridge line cannot be used');
    }
    const began = performance.now();
    await this.#turn(id);
    this.#check();
    const { failing } = this.#world.bridges;
    const stage = Object.hasOwn(failing, line) ? failing[line] : undefined;
    if (stage !== undefined) {
      throw failure(`ERR_UNDERNEATH_BRIDGE_FAILED:${stage}`, 'the bridge does not work');
    }
    return performance.now() - began;
  }

  /** Asks nobody: returns the lines the test gave, or fails for its reason. */
  async fetchBridges(request: NativeBridgeRequest, id: number): Promise<string[]> {
    this.#check();
    checkThrough(request.through);
    this.#checkOpenly(request);
    await this.#turn(id);
    this.#check();
    this.#checkOpenly(request);
    const { fetched } = this.#world.bridges;
    if (typeof fetched === 'string') {
      throw failure(`ERR_UNDERNEATH_NO_BRIDGES:${fetched}`, 'the Tor Project gave no bridges');
    }
    const { reach } = this.#world;
    // One without a transport is not asked for where the request is hidden.
    const usable = fetched.filter(
      (line) => takes(reach, line) && (request.direct || transportOf(line) !== undefined),
    );
    if (usable.length === 0 && fetched.length > 0) {
      throw failure(
        'ERR_UNDERNEATH_NO_BRIDGES:noneForCountry',
        'the Tor Project gave no bridges the session could use',
      );
    }
    return usable;
  }

  /** Throws the addon's failure for a request that may not be made openly, and has no other way. */
  #checkOpenly(request: NativeBridgeRequest): void {
    const { reach } = this.#world;
    const openly = request.direct && (reach.mode !== 'automatic' || reach.direct);
    if (!openly && request.through.length === 0) {
      throw invalidConfig(
        'a request for bridges that is never made openly has no meek bridge to go through',
      );
    }
  }

  /** Whether the session has connected to the Tor network. */
  get started(): boolean {
    return this.#world.started && !this.#closed;
  }

  /** Calls `sink` with each event of the session. */
  subscribe(sink: (event: NativeEvent) => void): void {
    this.#check();
    this.#sinks.push(sink);
  }

  /** Connects the session to the Tor network, if it has not. */
  async start(): Promise<void> {
    this.#check();
    await this.#tor();
  }

  /** Connects to `host` and `port`, as the addon does: through Tor, or directly through the gate. */
  async connect(host: string, port: number): Promise<NativeStream> {
    return this.#dial(host, port, false);
  }

  /**
   * Connects to `host` and `port` as `connect` does, but returns a stream
   * through an exit relay before its connection is made, as the addon does.
   */
  async connectEarly(host: string, port: number): Promise<NativeStream> {
    const early = this.#throughExit(host);
    const made = this.#dial(host, port, false, early);
    if (!early) {
      return made;
    }
    // A failure is the stream's to report, or that of the start below.
    made.catch(() => undefined);
    await this.#tor();
    return new EarlyStream(made);
  }

  /** Whether a connection to `host` leaves through an exit relay. */
  #throughExit(host: string): boolean {
    const name = this.#hostOf(host);
    if (isIP(name) !== 0) {
      return isDestination(name) && zoneOf(name) === undefined;
    }
    try {
      return !isOnion(name) && this.#given(name) === undefined;
    } catch {
      // A name that is refused, as the connection is.
      return false;
    }
  }

  /**
   * Connects to `host` at `port`; `beside` for a connection beside another,
   * whose peer is the address as given, in its own family, as the core
   * records it.
   */
  async #dial(host: string, port: number, beside: boolean, early = false): Promise<NativeStream> {
    this.#check();
    const name = this.#hostOf(host);
    const target = endpoint(name, port);
    let fault = this.#fault([target, name], false);
    if (fault?.kind === 'latency') {
      await delay(fault.ms);
      fault = undefined;
    }
    const opened = await this.#connect(name, port, target, fault, early, beside ? host : undefined);
    if (fault?.kind === 'reset') {
      opened.resetAfter(fault.afterBytes ?? 0);
    }
    if (opened.viaTor && !isOnion(name)) {
      opened.beside = (address, to) => this.#beside(address, to);
    }
    return opened;
  }

  /**
   * Opens a connection to `address` beside a stream through an exit relay.
   * Every exit relay of a test session reaches every route, so this is a
   * connection to `address` through Tor, as the core makes one on the same
   * circuit.
   */
  async #beside(address: string, port: number): Promise<NativeStream> {
    this.#check();
    if (zoneOf(address) !== undefined) {
      throw failure(
        'ERR_UNDERNEATH_INVALID_ADDRESS',
        'no exit relay is asked for an address of this machine or its network',
      );
    }
    return this.#dial(address, port, true);
  }

  /** Connects to the Unix socket or named pipe at `path`. */
  async connectPath(path: string): Promise<NativeStream> {
    this.#check();
    const exposure = pathExposure(path, process.platform);
    const key = pathKey(path);
    const fault = this.#fault([key], false);
    if (fault?.kind === 'latency') {
      await delay(fault.ms);
    } else if (fault !== undefined) {
      await this.#before(fault, false, path);
    }
    this.#gate(exposure, path);
    this.#emit({ kind: 'exposure', exposure, to: path });
    const listener = this.#world.listeners.get(key);
    const route = this.#world.routes.get(key);
    const opened = await this.#open(
      listener === undefined
        ? route === undefined
          ? undefined
          : { to: { route, onion: false }, path: true }
        : { to: { listener }, path: true },
    );
    if (opened === undefined) {
      throw failure('ENOENT', 'no such file or directory');
    }
    if (fault?.kind === 'reset') {
      opened.resetAfter(fault.afterBytes ?? 0);
    }
    return opened;
  }

  /**
   * Listens on `host` and `port`: a private address, or a name the session
   * knows, whose addresses are tried in turn until one can be listened on.
   */
  async listen(host: string, port: number): Promise<NativeListener> {
    this.#check();
    const name = this.#hostOf(host);
    let addresses = [name];
    if (isIP(name) === 0) {
      if (isOnion(name)) {
        throw failure('EADDRNOTAVAIL', 'the session has no key for this onion address');
      }
      const known = this.#given(name);
      if (known === undefined) {
        throw unsupported(`listening on ${name}, a name, which is never looked up here,`);
      }
      addresses = known;
    }
    let last = failure('EINVAL', 'could not resolve to any address');
    for (const address of addresses) {
      try {
        return await this.#listenAt(address, port);
      } catch (error) {
        last = error as Error;
      }
    }
    throw last;
  }

  async #listenAt(address: string, port: number): Promise<NativeListener> {
    const at = endpoint(address, port);
    if (address === '0.0.0.0' || address === '::') {
      throw unsupported(`listening on ${at}, on every interface, public ones too, outside Tor,`);
    }
    const exposure = zoneOf(address);
    if (exposure === undefined) {
      throw unsupported(`listening on ${at}, a public address, outside Tor,`);
    }
    // As in the core, the gate admits the address, and reports it with the
    // port asked for, before anything is bound.
    this.#gate(exposure, at);
    this.#emit({ kind: 'exposure', exposure, to: at });
    const bound =
      port === 0
        ? this.#freePort((next) => this.#world.listeners.has(endpoint(address, next)))
        : port;
    const key = endpoint(address, bound);
    if (this.#world.listeners.has(key)) {
      throw failure('EADDRINUSE', 'address in use');
    }
    const listener = new MemoryListener(
      { address, family: familyOf(address), port: bound },
      false,
      () => Promise.resolve(),
      () => this.#world.listeners.delete(key),
    );
    this.#world.listeners.set(key, listener);
    await delay(0);
    return listener;
  }

  /** Listens on `key`'s onion address, at `port`. */
  async listenOnion(
    key: NativeOnionKey,
    port: number,
    options: NativeOnionOptions,
  ): Promise<NativeListener> {
    this.#check();
    await this.#tor();
    const address = key.address;
    const at = endpoint(address, port);
    const listened = (): boolean => this.#listened(address);
    // As in the addon, given clients replace those the key came with, such
    // as the clients of the service folder it was read from.
    const wanted = admitted(options.clients ?? key.clients);
    const defences = defencesOf(options);
    if (listened()) {
      // As in the addon, a further server on an address must ask for the
      // clients, the publication and the defences it runs with.
      const running = this.#world.admits.get(address) ?? new Set<string>();
      const same =
        wanted.size === running.size && [...wanted].every((client) => running.has(client));
      if (
        !same ||
        options.unpublished !== this.#world.unpublished.has(address) ||
        defences !== this.#world.defences.get(address)
      ) {
        throw failure(
          'ERR_INVALID_ARG_VALUE',
          'the onion address is listened on already with other clients, padding, publication ' +
            'or introduction settings: every server on one address must ask for the same',
        );
      }
    } else {
      // As in the core, a new address needs room among the session's keys.
      if (!this.#world.onions.has(address) && this.#world.onions.size >= MOST_ONION_KEYS) {
        throw failure(
          'ERR_UNDERNEATH_INVALID_CONFIG',
          `the session holds ${String(MOST_ONION_KEYS)} onion keys, the most it holds`,
        );
      }
      if (wanted.size === 0) {
        this.#world.admits.delete(address);
      } else {
        this.#world.admits.set(address, wanted);
      }
      if (options.unpublished) {
        this.#world.unpublished.add(address);
      } else {
        this.#world.unpublished.delete(address);
      }
      this.#world.defences.set(address, defences);
      this.#world.announced.delete(address);
    }
    // As in the addon, the settings of a running address are compared
    // before the port is bound.
    if (this.#world.listeners.has(at)) {
      throw failure('EADDRINUSE', 'address in use');
    }
    this.#world.onions.add(address);
    const listener = new MemoryListener(
      { address, family: 'onion', port },
      options.circuitAddresses,
      async () => {
        this.#announce(address);
        await delay(0);
      },
      () => {
        this.#world.listeners.delete(at);
        // As in the addon, the last server on an address takes its key
        // back from the session.
        if (!listened()) {
          this.#world.onions.delete(address);
          this.#world.admits.delete(address);
          this.#world.unpublished.delete(address);
          this.#world.defences.delete(address);
          this.#world.announced.delete(address);
        }
      },
    );
    this.#world.listeners.set(at, listener);
    return listener;
  }

  /** Whether any listener listens on the onion address `address`. */
  #listened(address: string): boolean {
    return [...this.#world.listeners.keys()].some((listening) =>
      listening.startsWith(`${address}:`),
    );
  }

  /** Reports the onion address `address` reachable, once for each time it is published. */
  #announce(address: string): void {
    if (!this.#world.unpublished.has(address) && !this.#world.announced.has(address)) {
      this.#world.announced.add(address);
      this.#emit({ kind: 'reachable', address });
    }
  }

  /** Replaces the clients the onion address `address` admits. */
  setOnionClients(address: string, clients: Buffer[]): void {
    this.#check();
    const host = onionHost(address);
    if (!this.#world.onions.has(host)) {
      throw failure('EADDRNOTAVAIL', 'the session has no key for this onion address');
    }
    const keys = admitted(clients);
    if (keys.size === 0 || keys.size > MAX_CLIENTS) {
      throw failure(
        'ERR_UNDERNEATH_INVALID_CLIENTS',
        'the onion address cannot admit these clients',
      );
    }
    this.#world.admits.set(host, keys);
  }

  /** Adds the key for an onion service that requires client authorization. */
  addClientKey(key: NativeClientKey): void {
    this.#check();
    if (
      !this.#world.clientKeys.has(key.address) &&
      this.#world.clientKeys.size >= MOST_CLIENT_KEYS
    ) {
      throw failure(
        'ERR_UNDERNEATH_INVALID_CONFIG',
        `a session holds at most ${String(MOST_CLIENT_KEYS)} client keys`,
      );
    }
    // As in the core, a key a handle holds for connections being made is
    // not replaced under them.
    const publicKey = key.publicKey.toString('hex');
    const lease = this.#world.leases.get(key.address);
    if (lease !== undefined && lease.key !== publicKey) {
      throw keyInUse();
    }
    this.#world.clientKeys.set(key.address, publicKey);
  }

  /** Removes the key of the onion service `address`. */
  removeClientKey(address: string): void {
    this.#check();
    this.#world.clientKeys.delete(onionHost(address));
  }

  /** Listens on the Unix socket or named pipe at `path`. */
  async listenPath(path: string, admit?: string[] | null): Promise<NativeListener> {
    this.#check();
    // As in the addon: only a named pipe admits accounts. A test session
    // admits every client of one.
    if (admit !== undefined && admit !== null && admit.length > 0 && process.platform !== 'win32') {
      throw failure(
        'ERR_UNDERNEATH_UNSUPPORTED',
        'admitting accounts is for named pipes, on Windows',
      );
    }
    const exposure = pathExposure(path, process.platform);
    // As in the core, the gate admits the path, and reports it, before
    // anything is bound.
    this.#gate(exposure, path);
    this.#emit({ kind: 'exposure', exposure, to: path });
    const key = pathKey(path);
    if (this.#world.listeners.has(key)) {
      throw failure('EADDRINUSE', 'address in use');
    }
    const listener = new MemoryListener(
      { address: path, family: 'path', port: 0 },
      false,
      () => Promise.resolve(),
      () => this.#world.listeners.delete(key),
    );
    this.#world.listeners.set(key, listener);
    await delay(0);
    return listener;
  }

  /**
   * Binds a datagram socket to `host` and `port`: a private address of
   * `family`, or a name the session knows, whose addresses of `family` are
   * tried in turn until one can be bound.
   */
  async bindUdp(host: string, port: number, family: number): Promise<NativeUdpSocket> {
    this.#check();
    const name = this.#hostOf(host);
    let addresses = [name];
    if (isIP(name) === 0) {
      const known = this.#datagramAddresses(name, family);
      if (known === undefined) {
        throw unsupported(`a datagram socket on ${name}, a name, which is never looked up here,`);
      }
      addresses = known;
    }
    let last = failure('EINVAL', 'could not resolve to any address');
    for (const address of addresses) {
      try {
        return await this.#bindUdpAt(address, port, family);
      } catch (error) {
        last = error as Error;
      }
    }
    throw last;
  }

  async #bindUdpAt(address: string, port: number, family: number): Promise<NativeUdpSocket> {
    const at = endpoint(address, port);
    if (address === '0.0.0.0' || address === '::') {
      throw unsupported(
        `a datagram socket on ${at}, on every interface, public ones too, outside Tor,`,
      );
    }
    const exposure = zoneOf(address);
    if (exposure === undefined) {
      throw unsupported(`a datagram socket on ${at}, a public address, outside Tor,`);
    }
    this.#gate(exposure, at);
    // The core reports the address and port asked for, before it binds.
    this.#emit({ kind: 'exposure', exposure, to: at });
    const socket = this.#datagramSocket(address, port, family);
    await delay(0);
    return socket;
  }

  /**
   * Binds a datagram socket for sending to `host` and `port`. In memory it
   * takes the loopback address of `family`, whatever the destination.
   */
  async bindUdpFor(host: string, port: number, family: number): Promise<NativeUdpSocket> {
    this.#check();
    const to = this.#datagramTo(host, port, family);
    // The core reports the destination, with its port, as it binds.
    this.#emit({ kind: 'exposure', exposure: to.exposure, to: endpoint(to.address, to.port) });
    const socket = this.#datagramSocket(family === 6 ? '::1' : '127.0.0.1', 0, family);
    socket.remember(to, false);
    await delay(0);
    return socket;
  }

  /** Makes a datagram socket at `address` and `port`, any free port for 0. */
  #datagramSocket(address: string, port: number, family: number): MemoryUdpSocket {
    const bound =
      port === 0
        ? this.#freePort((next) => this.#world.datagrams.has(endpoint(address, next)))
        : port;
    const key = endpoint(address, bound);
    if (this.#world.datagrams.has(key)) {
      throw failure('EADDRINUSE', 'address in use');
    }
    const world = this.#world;
    const socket = new MemoryUdpSocket(
      { address, family: familyOf(address), port: bound },
      family,
      {
        destination: (to, at, of) => this.#datagramTo(to, at, of),
        candidates: (to, of) => {
          const name = this.#hostOf(to);
          return isIP(name) === 0 ? (this.#datagramAddresses(name, of) ?? [name]) : [name];
        },
        report: (exposure, to) => {
          this.#emit({ kind: 'exposure', exposure, to });
        },
        rebind: (local) => {
          const exposure = zoneOf(local.address) ?? 'localNetwork';
          const at = endpoint(local.address, local.port);
          this.#gate(exposure, at);
          this.#emit({ kind: 'exposure', exposure, to: at });
        },
        bound: (at) => world.datagrams.get(at),
        gone: () => world.datagrams.delete(key),
      },
    );
    world.datagrams.set(key, socket);
    return socket;
  }

  /**
   * Returns the addresses of `family` the session knows for `name`, for a
   * datagram socket of that family, or `undefined` where only Tor could
   * answer. The socket's family decides, whatever the handle's.
   */
  #datagramAddresses(name: string, family: number): string[] | undefined {
    if (isLocalhost(name)) {
      return [family === 6 ? '::1' : '127.0.0.1'];
    }
    return this.#given(name, false)?.filter((listed) => isIP(listed) === family);
  }

  /**
   * Settles where a datagram to `host` and `port` goes, for a socket of
   * `family`, and fails as the core does for a name only Tor could look
   * up, an address no datagram goes to, a public address, or one the gate
   * refuses. A name's first address is taken, as the core's `send_to` does.
   */
  #datagramTo(host: string, port: number, family: number): DatagramDestination {
    this.#check();
    const name = this.#hostOf(host);
    let address = name;
    if (isIP(name) === 0) {
      if (isOnion(name)) {
        throw unsupported(`a datagram to ${name}:${String(port)}, as Tor carries none,`);
      }
      const found = this.#datagramAddresses(name, family);
      if (found === undefined) {
        throw unsupported(`a datagram to ${name}:${String(port)}, as Tor carries none,`);
      }
      address = found[0] ?? '';
      if (address === '') {
        throw failure('EINVAL', 'no addresses to send data to');
      }
    }
    const at = endpoint(address, port);
    if (!isDestination(address)) {
      throw failure('EINVAL', `${at} is no address to connect to`);
    }
    const exposure = zoneOf(address);
    if (exposure === undefined) {
      throw unsupported(`a datagram to ${at}, as Tor carries none,`);
    }
    if (isIP(address) !== family) {
      throw failure('EINVAL', 'invalid argument');
    }
    this.#gate(exposure, at);
    return { address, port, exposure };
  }

  /** Looks up `host`'s addresses. */
  async lookup(host: string): Promise<string[]> {
    this.#check();
    const name = this.#hostOf(host);
    await this.#lookupFault(name);
    if (isIP(name) !== 0) {
      return [name];
    }
    if (isOnion(name)) {
      throw failure(
        'EINVAL',
        'an onion address has no IP address: it is reached by its name, and never looked up',
      );
    }
    const known = this.#given(name);
    if (known !== undefined) {
      await delay(0);
      return known;
    }
    await this.#tor();
    const answered = this.#ofFamily(this.#exit(name) ?? []);
    if (answered.length === 0) {
      throw notFound();
    }
    return answered;
  }

  /** Looks up the names of `address`. */
  async lookupAddr(address: string): Promise<string[]> {
    this.#check();
    if (isIP(address) === 0) {
      throw failure('ERR_INVALID_ARG_VALUE', `"${address}" is not an IP address`);
    }
    const ip = canonical(address);
    await this.#lookupFault(ip);
    const lists = (
      entries: Iterable<[string, string[]]>,
      keep: (name: string, addresses: string[]) => boolean,
    ): string[] =>
      [...entries]
        .filter(
          ([name, addresses]) =>
            name !== '*' &&
            isHostName(name) &&
            keep(name, addresses) &&
            addresses.some((listed) => canonical(listed) === ip),
        )
        .map(([name]) => name);
    // A loopback address is `localhost`, as in the core; then the address
    // book's names, then the hosts file's.
    const own =
      zoneOf(ip) === 'loopback'
        ? ['localhost']
        : [
            ...lists(this.#world.book, () => true),
            ...(this.#noHostsFile ? [] : lists(this.#world.lookups, fromFile)),
          ];
    if (own.length > 0) {
      await delay(0);
      return [...new Set(own)];
    }
    // Only a public address is looked up through Tor; the core fails any
    // other at once, without starting the client.
    if (refusesReverse(ip)) {
      await delay(0);
      throw notFound();
    }
    await this.#tor();
    const answered = lists(this.#world.lookups, (name, addresses) => !fromFile(name, addresses));
    if (answered.length === 0) {
      throw notFound();
    }
    return answered;
  }

  /** Only marks the session as asleep, since there is no Tor client. */
  suspend(): void {
    this.#check();
    this.#world.suspended = this.#world.started;
  }

  /** Marks the session as awake. */
  resume(): void {
    this.#check();
    this.#world.suspended = false;
  }

  /** Marks the session as awake: there are no circuits to set aside. */
  networkChanged(): void {
    this.#check();
    this.#world.suspended = false;
  }

  /**
   * Fails every stream through Tor and gives later ones new circuits, as
   * when the client replaces its connections to relays. If the next fault
   * is `torUnreachable`, takes it and fails, and the streams go on.
   */
  async reconnect(): Promise<void> {
    this.#check();
    if (!this.#world.started) {
      return;
    }
    if (this.#world.next[0]?.kind === 'torUnreachable') {
      this.#world.next.shift();
      await delay(0);
      throw torUnreachable();
    }
    this.renewCircuits();
    for (const stream of [...this.#world.streams]) {
      if (stream.viaTor) {
        stream.cut();
      }
    }
    await delay(0);
  }

  /** Closes the session. */
  async close(): Promise<void> {
    this.closeSync();
    await Promise.resolve();
  }

  /**
   * Closes this handle at once. With the last handle on the session, the
   * client stops, as in the core: every stream through Tor ends and every
   * onion listener closes, while direct connections, listeners and
   * datagram sockets go on, since the objects that hold them own them.
   */
  closeSync(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    // Emptied in place, since the session's first handle shares its list
    // with every other: a closed handle hears nothing more.
    this.#sinks.length = 0;
    this.#world.handles -= 1;
    if (this.#world.handles > 0) {
      return;
    }
    this.#world.closed = true;
    for (const listener of [...this.#world.listeners.values()]) {
      if (listener.address.family === 'onion') {
        void listener.close();
      }
    }
    for (const stream of [...this.#world.streams]) {
      if (stream.viaTor) {
        stream.sever();
      }
    }
  }

  /** Opens another handle on the session, with `scope`'s rules added to this handle's. */
  derive(scope: NativeScope, clientKey?: NativeClientKey | null): NativeSession {
    this.#check();
    const handle = new MemorySession();
    handle.#world = this.#world;
    this.#world.handles += 1;
    handle.#strict = this.#strict || scope.strict;
    handle.#refuse = new Set([...this.#refuse, ...scope.refuse]);
    handle.#family = scope.family ?? this.#family;
    // `fresh` and `isolation` replace each other, as in the addon.
    handle.#fresh = scope.fresh || (scope.isolation === undefined && this.#fresh);
    handle.#isolation = scope.fresh ? undefined : (scope.isolation ?? this.#isolation);
    handle.#clientKey =
      clientKey === undefined || clientKey === null
        ? this.#clientKey
        : { host: onionHost(clientKey.address), publicKey: clientKey.publicKey.toString('hex') };
    handle.#noHostsFile = this.#noHostsFile || scope.noHostsFile;
    return handle;
  }

  /** Gives `addresses` for `name`, as the core's address book does, with its checks in its order and its words. */
  setHost(name: string, addresses: string[]): void {
    this.#check();
    for (const address of addresses) {
      if (isIP(address) === 0) {
        throw failure('ERR_INVALID_ARG_VALUE', `${JSON.stringify(address)} is not an IP address`);
      }
    }
    const refuse = (why: string): never => {
      throw failure('ERR_UNDERNEATH_INVALID_CONFIG', `the configuration cannot be used: ${why}`);
    };
    const key = bookKey(name);
    if (Buffer.byteLength(name) > 254) {
      refuse('the address book is given what is no host name');
    }
    // The core's limits: 64 addresses a name, and 4096 names.
    if (addresses.length > MOST_ADDRESSES) {
      refuse(
        `the address book is given more than ${String(MOST_ADDRESSES)} addresses for one name`,
      );
    }
    // An address with a zone, which Node.js takes, is no address to the core.
    if (isIP(name) !== 0 && !name.includes('%')) {
      refuse('the address book is given an address for a name, which is never looked up');
    }
    if (!isHostName(name)) {
      refuse('the address book is given what is no host name');
    }
    if (isOnion(key)) {
      refuse('the address book is given an onion address, which is reached by its name alone');
    }
    if (isLocalhost(key)) {
      refuse('the address book is given `localhost`, which is always loopback');
    }
    if (!this.#world.book.has(key) && this.#world.book.size >= MOST_NAMES) {
      refuse(`the address book holds ${String(MOST_NAMES)} names, the most it holds`);
    }
    this.#world.book.set(key, addresses.map(hostKey));
  }

  /** Forgets the addresses given for `name`, and says whether any were given; the hosts file's stay. */
  deleteHost(name: string): boolean {
    this.#check();
    return this.#world.book.delete(bookKey(name));
  }

  /** Publishes the onion address `address`, or stops publishing it. */
  setOnionPublished(address: string, published: boolean): void {
    this.#check();
    const host = onionHost(address);
    if (!this.#world.onions.has(host)) {
      throw failure('EADDRNOTAVAIL', 'the session has no key for this onion address');
    }
    if (published) {
      this.#world.unpublished.delete(host);
      if (this.#listened(host)) {
        this.#announce(host);
      }
    } else {
      this.#world.unpublished.add(host);
      this.#world.announced.delete(host);
    }
  }

  /**
   * Holds this handle's client key for a connection to the onion service
   * `host`, as the core does before it reaches the service, and returns
   * what ends the hold. The key the session holds for the service serves
   * if it is the same; another key, the session's or one another handle
   * holds, fails.
   */
  #lease(host: string): () => void {
    const own = this.#clientKey?.host === host ? this.#clientKey.publicKey : undefined;
    if (own === undefined) {
      return () => undefined;
    }
    const given = this.#world.clientKeys.get(host);
    if (given !== undefined) {
      if (given !== own) {
        throw keyInUse();
      }
      return () => undefined;
    }
    const leases = this.#world.leases;
    const lease = leases.get(host);
    if (lease === undefined) {
      if (leases.size >= MOST_CLIENT_KEYS) {
        throw failure(
          'ERR_UNDERNEATH_INVALID_CONFIG',
          `${String(MOST_CLIENT_KEYS)} client keys are held for connections being made, the most held`,
        );
      }
      leases.set(host, { key: own, count: 1 });
    } else if (lease.key === own) {
      lease.count += 1;
    } else {
      throw keyInUse();
    }
    return () => {
      const held = leases.get(host);
      if (held !== undefined) {
        held.count -= 1;
        if (held.count === 0) {
          leases.delete(host);
        }
      }
    };
  }

  /** Fails as the core does when `host` admits named clients and this session holds none of their keys. */
  #authorize(host: string): void {
    const admits = this.#world.admits.get(host);
    if (admits === undefined) {
      return;
    }
    const held = this.#world.clientKeys.get(host);
    const own = this.#clientKey?.host === host ? this.#clientKey.publicKey : undefined;
    if (own !== undefined && held !== undefined && own !== held) {
      throw keyInUse();
    }
    const key = own ?? held;
    if (key === undefined) {
      throw failure(
        'ERR_UNDERNEATH_ONION_NEEDS_KEY',
        'the onion service asks for client authorization, and no key was given for it',
      );
    }
    if (!admits.has(key)) {
      throw failure(
        'ERR_UNDERNEATH_ONION_WRONG_KEY',
        'the onion service asks for client authorization, and the key given for it is not one it accepts',
      );
    }
  }

  #check(): void {
    if (this.#closed) {
      throw closed();
    }
  }

  /** Returns `host` as the session matches it, or throws as the core does for what is no host. */
  #hostOf(host: string): string {
    const name = hostKey(host);
    if (isIP(name) === 0 && !isHostName(name)) {
      throw failure('EINVAL', 'invalid host name');
    }
    return name;
  }

  #emit(event: NativeEvent, alone = false): void {
    // Events of the whole session go to its first handle alone, except that
    // those of starting the client go to the handle whose call started it
    // too; those of what a handle did go to it, and to the first handle, as
    // the core's observed handles have them.
    const own = this.#sinks;
    const first = this.#world.sessionSinks;
    const sinks =
      alone || own === first || (SESSION_WIDE.has(event.kind) && !STARTUP.has(event.kind))
        ? [...first]
        : [...own, ...first];
    // The addon calls each listener on a later turn of the event loop.
    setImmediate(() => {
      for (const sink of sinks) {
        sink(event);
      }
    });
  }

  /** Returns a port of the dynamic range that `taken` says is free, or fails once every one is taken. */
  #freePort(taken: (port: number) => boolean): number {
    for (let tried = 0; tried < PORTS; tried += 1) {
      const next = this.#nextPort();
      if (!taken(next)) {
        return next;
      }
    }
    throw failure('EADDRINUSE', 'no free port is left to bind');
  }

  #nextPort(): number {
    this.#world.port = this.#world.port >= 65535 ? FIRST_PORT : this.#world.port + 1;
    return this.#world.port;
  }

  /**
   * Connects the session to the Tor network, once, by the first of its ways
   * that the bootstrap lets work. The events go to the session `alone` where
   * no call of this handle started it.
   */
  #tor(alone = false): Promise<void> {
    if (this.#world.closed) {
      return Promise.reject(closed());
    }
    // What needs Tor wakes a client that was put to sleep.
    this.#world.suspended = false;
    if (this.#world.started) {
      return Promise.resolve();
    }
    this.#world.starting ??= this.#start(alone).finally(() => {
      this.#world.starting = undefined;
    });
    return this.#world.starting;
  }

  async #start(alone: boolean): Promise<void> {
    const world = this.#world;
    const began = performance.now();
    this.#emit({ kind: 'starting' }, alone);
    let { reached } = world;
    let ways = this.#ways();
    let skewed = false;
    for (let way = ways.shift(); way !== undefined; way = ways.shift()) {
      this.#emit({ kind: 'trying', way }, alone);
      await delay(world.bootstrap.delay);
      // The start is the session's: only the end of the session ends it,
      // not the close of the handle that began it.
      if (world.closed) {
        throw closed();
      }
      // `setReach` took the start over to other ways.
      if (world.reached !== reached) {
        reached = world.reached;
        ways = this.#ways();
        skewed = false;
        continue;
      }
      const reason = this.#left(way);
      if (reason !== undefined) {
        this.#emit({ kind: 'notReached', way, reason }, alone);
        // As in the core: without a network no way works, and with a wrong
        // clock no bridge that is asked for would.
        if (reason === 'noNetwork') {
          break;
        }
        skewed ||= reason === 'clockSkewed';
        if (skewed && ways[0] === 'fetched') {
          break;
        }
        continue;
      }
      if (way === 'fetched') {
        world.kept = this.#offered();
      }
      world.started = true;
      world.offline = false;
      world.way = way;
      // A test session keeps nothing between runs.
      this.#emit(
        { kind: 'ready', way, fromKeptState: false, took: performance.now() - began },
        alone,
      );
      for (const address of [...world.unserved]) {
        world.unserved.delete(address);
        if (this.#listened(address)) {
          this.#announce(address);
        }
      }
      return;
    }
    throw torUnreachable();
  }

  /** Returns why the start leaves `way`, or `undefined` if it works. */
  #left(way: Way): OfflineReason | undefined {
    const { bootstrap } = this.#world;
    const reason = bootstrap.notReached[way];
    if (reason !== undefined) {
      return reason;
    }
    // With no bridge given there is none to go by.
    const none = way === 'fetched' && this.#offered().length === 0;
    return bootstrap.fails || none ? 'torUnreachable' : undefined;
  }

  /** Returns the lines the Tor Project gives that a start could go by. */
  #offered(): string[] {
    const { bridges, reach } = this.#world;
    return typeof bridges.fetched === 'string'
      ? []
      : bridges.fetched.filter((line) => takes(reach, line));
  }

  /** Takes the fault for the next operation, or for the first of `targets` that has one. */
  #fault(targets: readonly string[], lookup: boolean): Fault | undefined {
    const applies = (fault: Fault): boolean =>
      !lookup || (fault.kind !== 'refused' && fault.kind !== 'reset');
    const next = this.#world.next[0];
    if (next !== undefined && applies(next)) {
      this.#world.next.shift();
      return next;
    }
    for (const target of targets) {
      const fault = this.#world.faults.get(target);
      if (fault !== undefined && applies(fault)) {
        return fault;
      }
    }
    return undefined;
  }

  async #lookupFault(name: string): Promise<void> {
    const fault = this.#fault([name], true);
    if (fault?.kind === 'latency') {
      await delay(fault.ms);
    } else if (fault !== undefined) {
      await this.#before(fault, true, name);
    }
  }

  /**
   * Fails as `fault` makes an operation fail: before anything is reached
   * for the gate and Tor, after Tor is reached for the rest. A reset or a
   * latency is not a failure here.
   */
  async #before(fault: Fault, tor: boolean, to: string): Promise<void> {
    switch (fault.kind) {
      case 'gate':
        throw refusal(fault.exposure, to);
      case 'torUnreachable':
        throw torUnreachable();
      case 'refused':
        if (tor) {
          await this.#tor();
        }
        throw connectionRefused();
      case 'notFound':
        if (tor) {
          await this.#tor();
        }
        throw notFound();
      case 'timeout':
        if (tor) {
          await this.#tor();
        }
        await delay(fault.after ?? 0);
        throw failure('ETIMEDOUT', 'the connection through Tor timed out');
      case 'wayChanged':
        if (tor) {
          await this.#tor();
        }
        throw wayChanged();
      case 'reset':
      case 'latency':
        return;
    }
  }

  /** Throws the gate's refusal of `exposure` if the session refuses it. */
  #gate(exposure: Exposure, to: string): void {
    if (this.#strict || this.#refuse.has(exposure)) {
      throw refusal(exposure, to);
    }
  }

  /** Returns the route of `target`, a host and port: its own, or a wildcard's, `'*:port'` before `'*'`. */
  #routeFor(target: string): Deliver | undefined {
    const port = target.slice(target.lastIndexOf(':') + 1);
    return (
      this.#world.routes.get(target) ??
      this.#world.routes.get(`*:${port}`) ??
      this.#world.routes.get('*')
    );
  }

  /**
   * Returns the addresses the session itself knows for `name`, of this
   * handle's family unless `family` is false: `localhost`'s, the address
   * book's, then the hosts file's unless the handle reads none, keeping
   * those the gate admits; or `undefined` where only Tor could answer. A
   * name of local form that nothing gives fails, as in the core.
   */
  #given(name: string, family = true): string[] | undefined {
    const file = this.#noHostsFile ? undefined : this.#world.lookups.get(name);
    const found = isLocalhost(name)
      ? ['::1', '127.0.0.1']
      : (this.#world.book.get(name) ??
        (file !== undefined && fromFile(name, file) ? file : undefined));
    if (found === undefined) {
      if (isLocalName(name)) {
        throw failure(
          'ERR_UNDERNEATH_LOCAL_NAME',
          'the name is local, and is not looked up through Tor',
        );
      }
      return undefined;
    }
    const kept = this.#admitted(found, name);
    return family ? this.#ofFamily(kept) : kept;
  }

  /**
   * Returns what the exit relay answers for `name`, from the `lookups`
   * table: the name's own entry, or `'*'`'s, keeping only public addresses
   * that can be reached, as the core keeps of an exit relay's answer.
   */
  #exit(name: string): string[] | undefined {
    const own = this.#world.lookups.get(name);
    const answer =
      own !== undefined && !fromFile(name, own)
        ? own
        : isOnion(name)
          ? undefined
          : this.#world.lookups.get('*');
    return answer?.filter((address) => isDestination(address) && zoneOf(address) === undefined);
  }

  /** Returns the addresses of this handle's family, as a scope's lookups give them. */
  #ofFamily(addresses: string[]): string[] {
    const family = this.#family;
    return family === undefined
      ? addresses
      : addresses.filter((address) => isIP(address) === family);
  }

  /** Returns the addresses of `found` the gate admits, or throws the refusal if it admits none. */
  #admitted(found: string[], name: string): string[] {
    let refused: Exposure | undefined;
    const admitted = found.filter((address) => {
      const exposure = zoneOf(address);
      if (exposure !== undefined && (this.#strict || this.#refuse.has(exposure))) {
        refused ??= exposure;
        return false;
      }
      return true;
    });
    if (refused !== undefined && admitted.length === 0) {
      throw refusal(refused, name);
    }
    return admitted;
  }

  async #connect(
    name: string,
    port: number,
    target: string,
    fault: Fault | undefined,
    early: boolean,
    given?: string,
  ): Promise<MemoryStream> {
    if (fault?.kind === 'gate' || fault?.kind === 'torUnreachable') {
      await this.#before(fault, false, target);
    }
    if (isOnion(name)) {
      await this.#tor();
      const made = await this.#world.services.count(false, () =>
        this.#toService(name, port, target, fault),
      );
      if (made !== undefined) {
        return made;
      }
      throw failure('ERR_UNDERNEATH_ONION_NOT_FOUND', 'the onion service could not be found');
    }
    let addresses: string[];
    if (isIP(name) === 0) {
      const known = this.#given(name);
      if (known === undefined) {
        // Only the exit relay can resolve the name: it goes to Tor as a
        // name, and the client learns no address for it.
        await this.#tor();
        // A scope of one family asks the exit relay for that family alone,
        // and finds nothing where the relay has only the other.
        const exit = this.#exit(name) ?? [];
        const answered = this.#ofFamily(exit);
        const route =
          this.#routeFor(target) ??
          answered
            .map((address) => this.#world.routes.get(endpoint(address, port)))
            .find((found) => found !== undefined);
        const opened = await this.#world.exits.count(early, async () => {
          if (fault !== undefined) {
            await this.#before(fault, true, target);
          }
          return this.#open(route === undefined ? undefined : { to: { route, onion: false } });
        });
        if (opened !== undefined) {
          return opened;
        }
        throw answered.length > 0 || (this.#serves(name) && exit.length === 0)
          ? connectionRefused()
          : notFound();
      }
      addresses = known;
    } else {
      addresses = [name];
    }
    let last: Error = failure('EINVAL', 'could not resolve to any address');
    let faulted = fault;
    for (const address of addresses) {
      const at = endpoint(address, port);
      if (!isDestination(address)) {
        last = failure('EINVAL', `${at} is no address to connect to`);
        continue;
      }
      const exposure = zoneOf(address);
      const route =
        this.#world.routes.get(target) ?? this.#world.routes.get(at) ?? this.#routeFor(target);
      if (exposure === undefined) {
        await this.#tor();
        const pending = faulted;
        faulted = undefined;
        // The core records the address it sent to Tor, in one form, as the
        // client's peer; beside another connection, the address as given.
        const peer = given === undefined ? canonical(address) : ipText(given);
        const opened = await this.#world.exits.count(early, async () => {
          if (pending !== undefined) {
            await this.#before(pending, true, target);
          }
          return this.#open(
            route === undefined
              ? undefined
              : { to: { route, onion: false }, peer: { address: peer, port } },
          );
        });
        if (opened !== undefined) {
          return opened;
        }
        last = connectionRefused();
        continue;
      }
      this.#gate(exposure, at);
      this.#emit({ kind: 'exposure', exposure, to: at });
      if (faulted !== undefined) {
        const pending = faulted;
        faulted = undefined;
        await this.#before(pending, false, target);
      }
      const listener = this.#world.listeners.get(at);
      const opened = await this.#open(
        route !== undefined
          ? { to: { route, onion: false }, direct: { address, port } }
          : listener !== undefined
            ? { to: { listener }, direct: { address, port } }
            : undefined,
      );
      if (opened !== undefined) {
        return opened;
      }
      this.#emit({
        kind: 'connectFailed',
        to: at,
        // The core names the address a failed connection was from, where it
        // had one: on loopback, this machine's. Windows tells no local
        // address of a connection that was refused.
        ...(exposure === 'loopback' && process.platform !== 'win32'
          ? { from: endpoint(isIP(address) === 6 ? '::1' : '127.0.0.1', this.#nextPort()) }
          : {}),
      });
      last = connectionRefused();
    }
    throw last;
  }

  /**
   * Connects to the onion service `name` names, once the session is
   * connected to the Tor network; `undefined` if there is no such service.
   */
  async #toService(
    name: string,
    port: number,
    target: string,
    fault: Fault | undefined,
  ): Promise<MemoryStream | undefined> {
    if (fault !== undefined) {
      await this.#before(fault, true, target);
    }
    // Tor reads the service from the address's last two labels.
    const service = onionService(name);
    if (service === undefined) {
      throw failure('ERR_UNDERNEATH_INVALID_ONION', 'not a valid onion address');
    }
    // As in the core, the handle's key is held before the service is
    // reached, until the connection is made or fails.
    const release = this.#lease(service);
    try {
      if (this.#world.unpublished.has(service)) {
        throw failure('ERR_UNDERNEATH_ONION_NOT_FOUND', 'the onion service could not be found');
      }
      this.#authorize(service);
      const at = endpoint(service, port);
      const listener = this.#world.listeners.get(at);
      const route = this.#routeFor(at);
      const opened = await this.#open(
        listener === undefined
          ? route === undefined
            ? undefined
            : { to: { route, onion: true } }
          : { to: { listener } },
      );
      if (opened !== undefined) {
        return opened;
      }
      if (this.#serves(service)) {
        throw connectionRefused();
      }
      return undefined;
    } finally {
      release();
    }
  }

  /** Whether any route, listener or name of the session serves `host`, on any port. */
  #serves(host: string): boolean {
    const prefix = `${host}:`;
    return (
      [...this.#world.routes.keys(), ...this.#world.listeners.keys()].some((key) =>
        key.startsWith(prefix),
      ) ||
      this.#world.lookups.has(host) ||
      this.#world.book.has(host)
    );
  }

  /**
   * Opens a stream to `destination`, hands the server's end to its route
   * or listener, and returns the client's end; `undefined` if nothing
   * takes it. A stream through Tor fails once the session has ended.
   */
  async #open(destination: Destination | undefined): Promise<MemoryStream | undefined> {
    if (destination === undefined) {
      await delay(0);
      return undefined;
    }
    const direct = destination.direct;
    const viaTor = direct === undefined && destination.path !== true;
    if (viaTor && this.#world.closed) {
      throw closed();
    }
    let client: { peer: NativeAddress | null; local: NativeAddress | null } = {
      peer: null,
      local: null,
    };
    let server: { peer: NativeAddress | null; local: NativeAddress | null } = {
      peer: null,
      local: null,
    };
    if (direct !== undefined) {
      const family = familyOf(direct.address);
      const peer = { address: direct.address, family, port: direct.port };
      const local =
        zoneOf(direct.address) === 'loopback'
          ? { address: family === 'IPv6' ? '::1' : '127.0.0.1', family, port: this.#nextPort() }
          : null;
      client = { peer, local };
      server = { peer: local, local: peer };
    } else if (destination.peer !== undefined) {
      const { address, port } = destination.peer;
      client = { peer: { address, family: familyOf(address), port }, local: null };
    } else if ('listener' in destination.to && destination.to.listener.circuits) {
      server = {
        peer: {
          address: this.#fresh
            ? this.#world.freshCircuit()
            : this.#isolation === undefined
              ? this.#world.circuit('host', destination.to.listener.address.address)
              : this.#world.circuit('key', this.#isolation),
          family: 'IPv6',
          port: 0,
        },
        local: null,
      };
    }
    const [near, far] = MemoryStream.pair(
      client,
      server,
      {
        // Through Tor, the client's end of a stream tells the far end
        // nothing. A server out on the network that ends its connection
        // ends the stream at the exit relay, so the client sees that end; a
        // server of this package's, on an onion address, is on Tor's stream
        // itself, and its end tells the client nothing either.
        client: viaTor,
        server: viaTor && 'listener' in destination.to,
      },
      (end) => this.#world.streams.delete(end),
    );
    const to = destination.to;
    if ('listener' in to) {
      if (!to.listener.offer(far)) {
        await delay(0);
        return undefined;
      }
    } else {
      setImmediate(() => {
        to.route(far, to.onion);
      });
    }
    this.#world.streams.add(near);
    this.#world.streams.add(far);
    await delay(0);
    if (viaTor && this.#world.closed) {
      near.destroy();
      far.destroy();
      throw closed();
    }
    return near;
  }
}
