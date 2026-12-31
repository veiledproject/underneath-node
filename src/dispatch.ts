/**
 * The engine under `Dispatcher`: it sends each request over HTTP/1.1, with
 * Node's own HTTP client over this package's agents, or over HTTP/2, with
 * Node's own HTTP/2 over this package's TLS, as ALPN decides, and drives
 * the request's handler.
 *
 * Every connection it makes is the session's: through this package's
 * agents, whose `createConnection` connects through the session, or
 * through `connect` of `./net.ts`. It never lets Node.js connect by
 * itself: every request names one of its agents, and every HTTP/2 session
 * is made over a connection it opened.
 *
 * @packageDocumentation
 */

import * as nodeHttp from 'node:http';
import * as nodeHttp2 from 'node:http2';
import type { Duplex } from 'node:stream';
import type { ConnectionOptions, TLSSocket } from 'node:tls';

import { adapt, DispatchController, dispatchError, type Sink } from './dispatch-handler.ts';
import { lengthMismatch, lengthOf, type Prepared, writeBody } from './dispatch-request.ts';
import { Agent as HttpAgent } from './http.ts';
import { Agent as HttpsAgent } from './https.ts';
import { isIP } from './ip.ts';
import { connect, type Socket } from './net.ts';
import { rawOf, runClear } from './secure.ts';
import type { Session } from './session.ts';

/** How the engine connects and how long it waits. @internal */
export interface EngineOptions {
  session: Session;
  /** The options of every TLS connection, such as `ca`. */
  tls: Omit<
    ConnectionOptions,
    'socket' | 'host' | 'port' | 'servername' | 'ALPNProtocols' | 'session'
  >;
  maxCachedSessions: number | undefined;
  connectTimeout: number;
  headersTimeout: number;
  bodyTimeout: number;
  keepAliveTimeout: number;
  connections: number | null;
  keepAlive: boolean;
  maxHeaderSize: number | undefined;
  maxResponseSize: number;
  maxRequestsPerClient: number | undefined;
  /** Whether a body must be as long as the `content-length` it is sent with. */
  strictContentLength: boolean;
  socketPath: string | undefined;
  allowH2: boolean;
  preferH2: boolean;
  useH2c: boolean;
  maxConcurrentStreams: number;
  initialWindowSize: number;
  connectionWindowSize: number;
  pingInterval: number;
  maxOrigins: number;
  /** Emits an event of the dispatcher. */
  emit: (event: string, ...args: unknown[]) => void;
}

/** What the dispatcher reports of one origin. */
export interface OriginStats {
  /** Open connections. */
  connected: number;
  /** Open connections that carry no request. */
  free: number;
  /** Requests on a connection: sent, or being sent, and not answered in full yet. */
  running: number;
  /** Requests waiting for a connection. */
  queued: number;
  /** Requests not sent yet; the same as `queued` here. */
  pending: number;
  /** All the requests of the origin: `running` and `queued`. */
  size: number;
}

/** An HTTP/2 session of an origin, and how many streams it carries. */
interface H2Entry {
  /** The origin and TLS name it serves. */
  key: string;
  session: nodeHttp2.ClientHttp2Session;
  streams: number;
  /** How many requests it has carried. */
  served: number;
  /** Whether it takes no more requests: `goaway`, or retired by the dispatcher's options. */
  goaway: boolean;
  idle: NodeJS.Timeout | undefined;
  ping: NodeJS.Timeout | undefined;
}

/** A connection whose TLS chose HTTP/1.1, waiting for the request it was opened for. */
interface Spare {
  socket: TLSSocket;
  timer: NodeJS.Timeout;
  /** Closes the spare connection on an error, while nothing else listens. */
  failed: (error: Error) => void;
}

/** The headers HTTP/2 does not carry, since they concern one connection. */
const CONNECTION_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'host',
  'http2-settings',
]);

/** Methods whose request carries a body, so an empty one is sent as `content-length: 0`. */
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'QUERY']);

function connectTimeoutError(host: string, port: number, ms: number): Error {
  return dispatchError(
    'ConnectTimeoutError',
    'UND_ERR_CONNECT_TIMEOUT',
    `Connect Timeout Error (attempted address: ${host}:${String(port)}, timeout: ${String(ms)}ms)`,
  );
}

// The connections waiting for each session to join the Tor network, which
// share one listener of the session rather than one each. A connection
// leaves the set once it opens or closes, so the set never holds a
// connection that is gone.
const joining = new WeakMap<Session, { waiters: Set<() => void>; ready: () => void }>();

/** Calls `start` once `session` has joined the Tor network; returns what stops the wait. */
function onJoined(session: Session, start: () => void): () => void {
  let wait = joining.get(session);
  if (wait === undefined) {
    const waiters = new Set<() => void>();
    const ready = (): void => {
      joining.delete(session);
      for (const waiter of waiters) {
        waiter();
      }
    };
    session.once('ready', ready);
    wait = { waiters, ready };
    joining.set(session, wait);
  }
  const held = wait;
  held.waiters.add(start);
  return () => {
    held.waiters.delete(start);
    // The listener goes with the last connection that waited.
    if (held.waiters.size === 0 && joining.get(session) === held) {
      joining.delete(session);
      session.off('ready', held.ready);
    }
  };
}

/** The host of `url` without the brackets of an IPv6 address. */
function hostOf(url: URL): string {
  return url.hostname.replace(/^\[(.*)\]$/, '$1');
}

/** The authority of `host` and `port` in a URL, an IPv6 address in brackets. */
function authorityOf(host: string, port: number): string {
  return `${isIP(host) === 6 ? `[${host}]` : host}:${String(port)}`;
}

function portOf(url: URL): number {
  return url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
}

/** The name TLS sends for a request: the one given, the `host` header's name, or the origin's. */
function servernameOf(p: Prepared): string {
  if (p.servername !== undefined) {
    return p.servername;
  }
  const host =
    p.host === undefined
      ? hostOf(p.origin)
      : p.host.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
  // TLS sends no name for an address.
  return isIP(host) === 0 ? host : '';
}

/** The `content-length` a request gives, if it gives one. */
function declaredLength(headers: readonly string[]): number | undefined {
  for (let i = 0; i + 1 < headers.length; i += 2) {
    if ((headers[i] ?? '').toLowerCase() === 'content-length') {
      return Number(headers[i + 1]);
    }
  }
  return undefined;
}

/** A raw list of headers from the object Node's HTTP/2 gives, without pseudo-headers. */
function rawOfObject(headers: nodeHttp2.IncomingHttpHeaders): string[] {
  const raw: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (name.startsWith(':') || value === undefined) {
      continue;
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      raw.push(name, item);
    }
  }
  return raw;
}

/** The raw list Node's HTTP/2 gives with an event, if it does, without pseudo-headers. */
function rawOfEvent(headers: nodeHttp2.IncomingHttpHeaders, raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return rawOfObject(headers);
  }
  const out: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = String(raw[i] as unknown);
    if (!name.startsWith(':')) {
      out.push(name, String(raw[i + 1]));
    }
  }
  return out;
}

/**
 * Watches a request's timeouts and the size of its response, and aborts it
 * through its controller when one is passed.
 */
class Limits {
  #headers: NodeJS.Timeout | undefined;
  #body: NodeJS.Timeout | undefined;
  #answered = false;
  #received = 0;
  readonly #controller: DispatchController;
  readonly #headersTimeout: number;
  readonly #bodyTimeout: number;
  readonly #maxResponseSize: number;

  constructor(controller: DispatchController, p: Prepared, options: EngineOptions) {
    this.#controller = controller;
    this.#headersTimeout = p.headersTimeout ?? options.headersTimeout;
    this.#bodyTimeout = p.bodyTimeout ?? options.bodyTimeout;
    this.#maxResponseSize = options.maxResponseSize;
  }

  /**
   * The request is sent, or its headers are, waiting for 100 Continue: the
   * response's headers are due within `headersTimeout`. Once they came,
   * nothing is due.
   */
  sent(): void {
    if (this.#headersTimeout > 0 && this.#headers === undefined && !this.#answered) {
      this.#headers = setTimeout(() => {
        this.#controller.abort(
          dispatchError('HeadersTimeoutError', 'UND_ERR_HEADERS_TIMEOUT', 'Headers Timeout Error'),
        );
      }, this.#headersTimeout);
      this.#headers.unref();
    }
  }

  /** 100 Continue came: the body is sent, and the wait starts again once it is. */
  continued(): void {
    clearTimeout(this.#headers);
    this.#headers = undefined;
  }

  /**
   * The response's headers came; returns an error if the length they
   * declare is over the limit. A response with no body, to `HEAD` or with
   * status 204 or 304, may declare the length of what it would have sent.
   */
  headers(raw: readonly string[], method: string, status: number): Error | undefined {
    clearTimeout(this.#headers);
    this.#headers = undefined;
    this.#answered = true;
    if (this.#maxResponseSize >= 0 && method !== 'HEAD' && status !== 204 && status !== 304) {
      for (let i = 0; i + 1 < raw.length; i += 2) {
        if (
          (raw[i] ?? '').toLowerCase() === 'content-length' &&
          Number(raw[i + 1]) > this.#maxResponseSize
        ) {
          return this.#tooLarge();
        }
      }
    }
    this.#arm();
    return undefined;
  }

  /** A chunk of the body came; returns an error if the body is over the limit. */
  data(length: number): Error | undefined {
    this.#received += length;
    if (this.#maxResponseSize >= 0 && this.#received > this.#maxResponseSize) {
      return this.#tooLarge();
    }
    this.#arm();
    return undefined;
  }

  /** The body is paused: its timeout waits until it flows again. */
  pause(): void {
    clearTimeout(this.#body);
  }

  /** The body flows again. */
  resume(): void {
    this.#arm();
  }

  clear(): void {
    clearTimeout(this.#headers);
    clearTimeout(this.#body);
    this.#headers = undefined;
    this.#body = undefined;
  }

  #arm(): void {
    clearTimeout(this.#body);
    if (this.#bodyTimeout > 0) {
      this.#body = setTimeout(() => {
        this.#controller.abort(
          dispatchError('BodyTimeoutError', 'UND_ERR_BODY_TIMEOUT', 'Body Timeout Error'),
        );
      }, this.#bodyTimeout);
      this.#body.unref();
    }
  }

  #tooLarge(): Error {
    return dispatchError(
      'ResponseExceededMaxSizeError',
      'UND_ERR_RES_EXCEEDED_MAX_SIZE',
      'Response content exceeded max size',
    );
  }
}

/** The hooks the engine's agents call for each connection they open. */
interface Watcher {
  watch(socket: Duplex, origin: URL, connected: 'connect' | 'secureConnect'): void;
}

/** The engine's agent for `http:`: this package's, with each connection watched. */
class PlainAgent extends HttpAgent {
  readonly #watcher: Watcher;

  constructor(options: ConstructorParameters<typeof HttpAgent>[0], watcher: Watcher) {
    super(options);
    this.#watcher = watcher;
  }

  override createConnection(
    options: nodeHttp.ClientRequestArgs,
    callback?: (error: Error | null, socket: Duplex) => void,
  ): Duplex {
    // The origin first: nothing may throw once the connection is opening.
    const origin = new URL(
      `http://${authorityOf(options.host ?? 'localhost', Number(options.port ?? 80))}`,
    );
    const socket = super.createConnection(options, callback);
    this.#watcher.watch(socket, origin, 'connect');
    return socket;
  }
}

/**
 * The engine's agent for `https:`: this package's, with each connection
 * watched, and a connection whose TLS chose HTTP/1.1 taken first.
 */
class SecureAgent extends HttpsAgent {
  readonly #watcher: Watcher;
  readonly #spares = new Map<string, Spare[]>();
  readonly #idle: number;

  constructor(
    options: ConstructorParameters<typeof HttpsAgent>[0],
    watcher: Watcher,
    idle: number,
  ) {
    super(options);
    this.#watcher = watcher;
    this.#idle = idle;
  }

  /** Keeps `socket` for the next request to `key`, for as long as an idle connection is kept. */
  spare(key: string, socket: TLSSocket): void {
    const list = this.#spares.get(key) ?? [];
    const timer = setTimeout(() => {
      this.#drop(key, socket);
      socket.destroy();
    }, this.#idle);
    timer.unref();
    // While it waits, no request listens to it: an error, such as the
    // server resetting the connection, closes it, and the request it was
    // opened for opens another.
    const failed = (): void => {
      this.#drop(key, socket);
      socket.destroy();
    };
    socket.on('error', failed);
    list.push({ socket, timer, failed });
    this.#spares.set(key, list);
    socket.once('close', () => {
      this.#drop(key, socket);
    });
  }

  #drop(key: string, socket: TLSSocket): void {
    const list = this.#spares.get(key);
    if (list === undefined) {
      return;
    }
    const at = list.findIndex((spare) => spare.socket === socket);
    const spare = list[at];
    if (spare !== undefined) {
      clearTimeout(spare.timer);
      spare.socket.off('error', spare.failed);
      list.splice(at, 1);
    }
    if (list.length === 0) {
      this.#spares.delete(key);
    }
  }

  /** Opens a connection for a request, or hands over a spare one. */
  override createConnection(
    options: nodeHttp.ClientRequestArgs & { servername?: string },
    callback?: (error: Error | null, socket: Duplex) => void,
  ): Duplex {
    const key = spareKey(
      options.host ?? 'localhost',
      Number(options.port ?? 443),
      options.servername ?? '',
    );
    const spare = this.#spares.get(key)?.find((held) => !held.socket.destroyed);
    if (spare !== undefined) {
      this.#drop(key, spare.socket);
      if (callback !== undefined) {
        process.nextTick(callback, null, spare.socket);
      }
      return spare.socket;
    }
    const origin = new URL(
      `https://${authorityOf(options.host ?? 'localhost', Number(options.port ?? 443))}`,
    );
    const socket = super.createConnection(options, callback);
    this.#watcher.watch(socket, origin, 'secureConnect');
    return socket;
  }

  /** Destroys the agent's connections, the spare ones with them. */
  override destroy(): void {
    for (const list of this.#spares.values()) {
      for (const spare of list) {
        clearTimeout(spare.timer);
        spare.socket.destroy();
      }
    }
    this.#spares.clear();
    super.destroy();
  }
}

function spareKey(host: string, port: number, servername: string): string {
  return `${host.replace(/^\[(.*)\]$/, '$1')}:${String(port)}:${servername}`;
}

/** One request on its way, as the engine tracks it. */
interface Flight {
  controller: DispatchController;
  origin: string;
  /** Whether it has no connection yet. */
  queued: boolean;
  /** Whether it waits for room on a connection, under `connections`. */
  waiting: boolean;
}

/**
 * Sends requests through a session, over HTTP/1.1 or HTTP/2, and drives
 * their handlers.
 *
 * @internal
 */
export class Engine implements Watcher {
  readonly #options: EngineOptions;
  readonly #plain: PlainAgent;
  readonly #secure: SecureAgent;
  /** What each `https:` origin's TLS chose, once known. */
  readonly #known = new Map<string, 'h1' | 'h2'>();
  readonly #probing = new Map<string, Promise<void>>();
  readonly #h2 = new Map<string, H2Entry[]>();
  /** The requests of each HTTP/2 origin that wait for room under `connections`. */
  readonly #waiting = new Map<string, (() => void)[]>();
  readonly #flights = new Set<Flight>();
  readonly #origins = new Set<string>();
  /** The origins whose requests waited for room, which get `'drain'` once none does. */
  readonly #needDrain = new Set<string>();
  readonly #connected = new Map<string, number>();
  readonly #served = new WeakMap<Duplex, number>();
  /** The connections `#open` is opening, which `destroy()` cancels. */
  readonly #opening = new Set<Duplex>();
  #closing: Promise<void> | undefined;
  #destroyed = false;
  #settled: (() => void) | undefined;

  /** Creates an engine with its two agents, which open no connection yet. */
  constructor(options: EngineOptions) {
    this.#options = options;
    const pool = {
      session: options.session,
      keepAlive: options.keepAlive,
      // Idle connections are closed after `keepAliveTimeout`, as undici's are.
      timeout: options.keepAliveTimeout,
      ...(options.connections === null ? {} : { maxSockets: options.connections }),
    };
    this.#plain = new PlainAgent(pool, this);
    this.#secure = new SecureAgent(
      {
        ...options.tls,
        ...(options.maxCachedSessions === undefined
          ? {}
          : { maxCachedSessions: options.maxCachedSessions }),
        ALPNProtocols: ['http/1.1'],
        // Last, so that nothing among the TLS options takes the place of
        // the session the connections go through.
        ...pool,
      },
      this,
      options.keepAliveTimeout,
    );
  }

  /** Whether the engine takes no more requests. */
  get closed(): boolean {
    return this.#closing !== undefined || this.#destroyed;
  }

  /** Whether the engine was destroyed. */
  get destroyed(): boolean {
    return this.#destroyed;
  }

  /** What the engine reports of each origin it has served. */
  get stats(): Record<string, OriginStats> {
    const stats: Record<string, OriginStats> = {};
    for (const origin of this.#origins) {
      let running = 0;
      let queued = 0;
      for (const flight of this.#flights) {
        if (flight.origin === origin) {
          if (flight.queued) {
            queued += 1;
          } else {
            running += 1;
          }
        }
      }
      const connected = this.#connected.get(origin) ?? 0;
      stats[origin] = {
        connected,
        free: Math.max(0, connected - running),
        running,
        queued,
        pending: queued,
        size: running + queued,
      };
    }
    return stats;
  }

  /**
   * Starts `p` with `handler`. Fails the handler at once if the engine is
   * closed or the request is over a limit, and then returns `false`. Also
   * returns `false` when the request waits for room on a connection of its
   * origin: the engine then emits `'drain'` for the origin once its
   * requests have connections again.
   */
  run(p: Prepared, handler: object): boolean {
    const controller = new DispatchController();
    const inner = adapt(handler, controller);
    const flight: Flight = { controller, origin: p.origin.origin, queued: true, waiting: false };
    const sink = this.#tracked(inner, flight);
    if (this.#destroyed) {
      sink.error(
        dispatchError('ClientDestroyedError', 'UND_ERR_DESTROYED', 'The client is destroyed'),
      );
      return false;
    }
    if (this.#closing !== undefined) {
      sink.error(dispatchError('ClientClosedError', 'UND_ERR_CLOSED', 'The client is closed'));
      return false;
    }
    if (!this.#origins.has(flight.origin)) {
      if (this.#origins.size >= this.#options.maxOrigins) {
        sink.error(
          dispatchError(
            'MaxOriginsReachedError',
            'UND_ERR_MAX_ORIGINS_REACHED',
            'Maximum allowed origins reached',
          ),
        );
        return false;
      }
      this.#origins.add(flight.origin);
    }
    // A body whose length is known is checked before anything is sent; a
    // stream is counted as it is written.
    const declared = declaredLength(p.headers);
    const length = lengthOf(p.body);
    if (
      this.#options.strictContentLength &&
      p.body !== null &&
      declared !== undefined &&
      length !== undefined &&
      declared !== length
    ) {
      sink.error(lengthMismatch());
      this.#forget(flight.origin);
      return false;
    }
    this.#flights.add(flight);
    controller.onAbort = (reason) => {
      sink.error(reason);
    };
    // The handler gets its controller before anything is sent, so that an
    // abort while the request waits for a connection ends it there.
    sink.start();
    this.#route(p, sink, controller, flight);
    if (flight.waiting && !sink.done) {
      this.#needDrain.add(flight.origin);
      return false;
    }
    return true;
  }

  /** `flight` has a connection now; emits `'drain'` for its origin once none of its requests waits. */
  #dequeued(flight: Flight): void {
    flight.queued = false;
    flight.waiting = false;
    if (!this.#needDrain.has(flight.origin)) {
      return;
    }
    for (const other of this.#flights) {
      if (other.origin === flight.origin && other.waiting) {
        return;
      }
    }
    this.#needDrain.delete(flight.origin);
    this.#options.emit('drain', new URL(flight.origin), []);
  }

  /** Forgets `origin` once nothing of it is left: no request, connection or opening. */
  #forget(origin: string): void {
    if ((this.#connected.get(origin) ?? 0) > 0) {
      return;
    }
    for (const flight of this.#flights) {
      if (flight.origin === origin) {
        return;
      }
    }
    const prefix = `${origin}|`;
    for (const key of [...this.#h2.keys(), ...this.#probing.keys(), ...this.#waiting.keys()]) {
      if (key.startsWith(prefix)) {
        return;
      }
    }
    this.#origins.delete(origin);
    this.#connected.delete(origin);
    this.#needDrain.delete(origin);
    for (const key of [...this.#known.keys()]) {
      if (key.startsWith(prefix)) {
        this.#known.delete(key);
      }
    }
  }

  /** Removes `flight` once its handler has ended. */
  #tracked(inner: Sink, flight: Flight): Sink {
    const settle = (): void => {
      this.#flights.delete(flight);
      this.#forget(flight.origin);
      if (this.#flights.size === 0) {
        this.#settled?.();
      }
    };
    return {
      get done() {
        return inner.done;
      },
      start: () => {
        inner.start();
      },
      info: (status, raw) => {
        inner.info(status, raw);
      },
      response: (status, raw, message) => {
        inner.response(status, raw, message);
      },
      data: (chunk) => {
        inner.data(chunk);
      },
      end: (trailers) => {
        if (!inner.done) {
          inner.end(trailers);
          settle();
        }
      },
      error: (error) => {
        if (!inner.done) {
          inner.error(error);
          settle();
        }
      },
      upgrade: (status, raw, socket) => {
        if (!inner.done) {
          inner.upgrade(status, raw, socket);
          settle();
        }
      },
    };
  }

  #route(p: Prepared, sink: Sink, controller: DispatchController, flight: Flight): void {
    if (sink.done) {
      return;
    }
    const options = this.#options;
    // An upgrade or a tunnel takes a connection of its own, over HTTP/1.1.
    if (p.upgrade !== null || p.method === 'CONNECT') {
      this.#h1(p, sink, controller, flight);
      return;
    }
    if (p.origin.protocol === 'http:') {
      if (options.useH2c && options.allowH2) {
        this.#h2Route(p, sink, controller, flight, false);
      } else {
        this.#h1(p, sink, controller, flight);
      }
      return;
    }
    if (!options.allowH2) {
      this.#h1(p, sink, controller, flight);
      return;
    }
    this.#h2Route(p, sink, controller, flight, true);
  }

  #h2Route(
    p: Prepared,
    sink: Sink,
    controller: DispatchController,
    flight: Flight,
    secure: boolean,
  ): void {
    const key = `${p.origin.origin}|${servernameOf(p)}`;
    if (secure && this.#known.get(key) === 'h1') {
      this.#h1(p, sink, controller, flight);
      return;
    }
    const entry = this.#usable(key);
    if (entry !== undefined) {
      this.#h2Request(entry, p, sink, controller, flight);
      return;
    }
    const cap = this.#options.connections;
    if (cap !== null && !this.#probing.has(key) && (this.#h2.get(key)?.length ?? 0) >= cap) {
      // Every connection the origin may have is open and full: the request
      // waits for a stream to end or a connection to close.
      flight.waiting = true;
      const list = this.#waiting.get(key) ?? [];
      list.push(() => {
        this.#route(p, sink, controller, flight);
      });
      this.#waiting.set(key, list);
      return;
    }
    this.#open(key, p, secure).then(
      () => {
        this.#route(p, sink, controller, flight);
      },
      (error: unknown) => {
        sink.error(error instanceof Error ? error : new Error(String(error)));
      },
    );
  }

  /** Routes again the requests waiting for room on the HTTP/2 connections of `key`. */
  #wake(key: string): void {
    const list = this.#waiting.get(key);
    if (list !== undefined) {
      this.#waiting.delete(key);
      for (const route of list) {
        route();
      }
    }
  }

  /** An HTTP/2 session of `key` with room for another stream, if there is one. */
  #usable(key: string): H2Entry | undefined {
    const limit = this.#options.maxConcurrentStreams;
    for (const entry of this.#h2.get(key) ?? []) {
      const { session } = entry;
      const remote = session.remoteSettings.maxConcurrentStreams ?? Infinity;
      if (
        !entry.goaway &&
        !session.closed &&
        !session.destroyed &&
        entry.streams < Math.min(limit, remote)
      ) {
        return entry;
      }
    }
    return undefined;
  }

  /**
   * Opens a connection to the origin of `key`: over TLS with ALPN, which
   * then serves HTTP/2 or is kept for HTTP/1.1, or in the clear for HTTP/2
   * with prior knowledge. One opening runs at a time for each origin, and
   * the requests that wait share it.
   */
  #open(key: string, p: Prepared, secure: boolean): Promise<void> {
    let opening = this.#probing.get(key);
    if (opening !== undefined) {
      return opening;
    }
    opening = new Promise<void>((resolve, reject) => {
      const host = hostOf(p.origin);
      const port = portOf(p.origin);
      const servername = servernameOf(p);
      // A connection closed before it is open, as `destroy()` closes it,
      // fails the requests that wait for it.
      const track = (socket: Duplex): void => {
        this.#opening.add(socket);
        socket.once('close', () => {
          this.#opening.delete(socket);
          reject(dispatchError('SocketError', 'UND_ERR_SOCKET', 'closed'));
        });
      };
      if (!secure) {
        const socket = this.#socketTo(host, port);
        track(socket);
        this.watch(socket, p.origin, 'connect');
        socket.once('connect', () => {
          this.#opening.delete(socket);
          this.#start(key, p.origin, socket, resolve, reject);
        });
        socket.once('error', reject);
        return;
      }
      const agentOptions = (this.#secure as unknown as { options: Record<string, unknown> })
        .options;
      const options = {
        ...agentOptions,
        host,
        port,
        servername,
        ALPNProtocols: this.#options.preferH2 ? ['h2', 'http/1.1'] : ['http/1.1', 'h2'],
        ...(this.#options.socketPath === undefined ? {} : { socketPath: this.#options.socketPath }),
      };
      const tls = this.#secure.createConnection({
        ...options,
        _agentKey: this.#secure.getName(options),
      } as nodeHttp.ClientRequestArgs) as unknown as TLSSocket;
      track(tls);
      tls.once('secureConnect', () => {
        this.#opening.delete(tls);
        tls.off('error', reject);
        if (tls.alpnProtocol === 'h2') {
          this.#known.set(key, 'h2');
          this.#start(key, p.origin, tls, resolve, reject);
        } else {
          this.#known.set(key, 'h1');
          this.#secure.spare(spareKey(host, port, servername), tls);
          resolve();
        }
      });
      tls.once('error', reject);
    }).finally(() => {
      this.#probing.delete(key);
      this.#forget(p.origin.origin);
    });
    this.#probing.set(key, opening);
    return opening;
  }

  /** A connection through the session, to the dispatcher's socket path if it has one. */
  #socketTo(host: string, port: number): Socket {
    const { session, socketPath } = this.#options;
    return socketPath === undefined
      ? connect({ host, port, session })
      : connect({ path: socketPath, session });
  }

  /**
   * Starts an HTTP/2 session over `socket` and settles the opening: an
   * error of Node's HTTP/2 as it starts fails the requests that wait,
   * rather than being thrown where nothing catches it.
   */
  #start(
    key: string,
    origin: URL,
    socket: Duplex,
    resolve: () => void,
    reject: (error: Error) => void,
  ): void {
    try {
      this.#session(key, origin, socket);
    } catch (failure) {
      socket.destroy();
      reject(failure instanceof Error ? failure : new Error(String(failure)));
      return;
    }
    resolve();
  }

  /** Starts an HTTP/2 session of `key` over `socket`, already connected. */
  #session(key: string, origin: URL, socket: Duplex): void {
    const options = this.#options;
    const session = nodeHttp2.connect(origin.origin, {
      // The connection is the one opened through the session: Node's HTTP/2
      // connects nowhere itself.
      createConnection: () => socket,
      settings: {
        enablePush: false,
        initialWindowSize: options.initialWindowSize,
        ...(options.maxHeaderSize === undefined
          ? {}
          : { maxHeaderListSize: options.maxHeaderSize }),
      },
    });
    if (origin.protocol === 'http:') {
      runClear(session, socket);
    }
    const entry: H2Entry = {
      key,
      session,
      streams: 0,
      served: 0,
      goaway: false,
      idle: undefined,
      ping: undefined,
    };
    const list = this.#h2.get(key) ?? [];
    list.push(entry);
    this.#h2.set(key, list);
    const remove = (): void => {
      clearTimeout(entry.idle);
      clearInterval(entry.ping);
      const held = this.#h2.get(key);
      if (held !== undefined) {
        const at = held.indexOf(entry);
        if (at >= 0) {
          held.splice(at, 1);
        }
        if (held.length === 0) {
          this.#h2.delete(key);
          // The next request learns again what the origin's TLS chooses.
          this.#known.delete(key);
        }
      }
      this.#wake(key);
      this.#forget(origin.origin);
    };
    session.on('error', remove);
    session.on('goaway', () => {
      entry.goaway = true;
    });
    session.once('close', remove);
    session.once('connect', () => {
      try {
        session.setLocalWindowSize(options.connectionWindowSize);
      } catch (failure) {
        session.destroy(failure instanceof Error ? failure : new Error(String(failure)));
      }
    });
    if (options.pingInterval > 0) {
      entry.ping = setInterval(() => {
        if (!session.closed && !session.destroyed) {
          session.ping(() => undefined);
        }
      }, options.pingInterval);
      entry.ping.unref();
    }
    this.#idle(entry);
  }

  /** Lets an HTTP/2 session with no stream go, after `keepAliveTimeout`. */
  #idle(entry: H2Entry): void {
    entry.session.unref();
    clearTimeout(entry.idle);
    const after = this.#options.keepAliveTimeout;
    if (after > 0) {
      entry.idle = setTimeout(() => {
        if (entry.streams === 0) {
          entry.session.close();
        }
      }, after);
      entry.idle.unref();
    }
  }

  #h2Request(
    entry: H2Entry,
    p: Prepared,
    sink: Sink,
    controller: DispatchController,
    flight: Flight,
  ): void {
    const limits = new Limits(controller, p, this.#options);
    const headers: nodeHttp2.OutgoingHttpHeaders = {
      ':method': p.method,
      ':scheme': p.origin.protocol.slice(0, -1),
      ':authority': p.host ?? p.origin.host,
      ':path': p.path,
    };
    const cookies: string[] = [];
    for (let i = 0; i + 1 < p.headers.length; i += 2) {
      const name = (p.headers[i] ?? '').toLowerCase();
      const value = p.headers[i + 1] ?? '';
      if (CONNECTION_HEADERS.has(name) || (name === 'te' && value.toLowerCase() !== 'trailers')) {
        continue;
      }
      if (name === 'cookie') {
        cookies.push(value);
        continue;
      }
      const held = headers[name];
      headers[name] =
        held === undefined ? value : Array.isArray(held) ? [...held, value] : [String(held), value];
    }
    if (cookies.length > 0) {
      headers.cookie = cookies.join('; ');
    }
    const length = lengthOf(p.body);
    if (
      length !== undefined &&
      headers['content-length'] === undefined &&
      (length > 0 || BODY_METHODS.has(p.method))
    ) {
      headers['content-length'] = String(length);
    }
    const endStream = p.body === null || length === 0;
    const expecting = p.expectContinue && !endStream;
    if (expecting) {
      headers.expect = '100-continue';
    }
    entry.streams += 1;
    clearTimeout(entry.idle);
    entry.session.ref();
    let released = false;
    const release = (): void => {
      if (!released) {
        released = true;
        entry.streams -= 1;
        if (entry.streams === 0) {
          if (entry.goaway) {
            entry.session.close();
          } else {
            this.#idle(entry);
          }
        }
        this.#wake(entry.key);
      }
    };
    let stream: nodeHttp2.ClientHttp2Stream;
    try {
      stream = entry.session.request(headers, { endStream });
    } catch (failure) {
      release();
      sink.error(failure instanceof Error ? failure : new Error(String(failure)));
      return;
    }
    this.#dequeued(flight);
    entry.served += 1;
    const { maxRequestsPerClient, keepAlive } = this.#options;
    if (
      !keepAlive ||
      p.reset ||
      (maxRequestsPerClient !== undefined &&
        maxRequestsPerClient > 0 &&
        entry.served >= maxRequestsPerClient)
    ) {
      // Retired, as an HTTP/1.1 connection would close: it takes no more
      // requests, and closes once the streams it carries have ended.
      entry.goaway = true;
    }
    let trailers: string[] = [];
    // Node's HTTP/2 ends what is read of a stream that was cut off, by a
    // reset or with its connection, as it ends a whole one, and a server may
    // reset a stream that it has answered in full. What tells them apart is
    // that the end the server sent comes while the stream is still open.
    let whole = false;
    const push = stream.push.bind(stream);
    stream.push = (chunk: unknown, encoding?: BufferEncoding): boolean => {
      if (chunk === null && !stream.closed) {
        whole = true;
      }
      return push(chunk, encoding);
    };
    let responded = false;
    let ended = false;
    let failed = false;
    /** Whether the handler has heard of the response in this turn. */
    let fresh = false;
    /** Whether a callback of the handler that `flush` must not run within is running. */
    let calling = false;
    /** Data that came before the handler could take it. */
    const early: Buffer[] = [];
    const fail = (error: Error): void => {
      if (failed) {
        return;
      }
      failed = true;
      limits.clear();
      release();
      if (!stream.destroyed) {
        stream.close(nodeHttp2.constants.NGHTTP2_CANCEL);
      }
      if (fresh && !controller.aborted) {
        // Node's `fetch` makes the body of its response in the turns after
        // it hears of it, and one that failed before would never end.
        setImmediate(() => {
          sink.error(error);
        });
      } else {
        sink.error(error);
      }
    };
    const cutOff = (): Error =>
      dispatchError(
        'SocketError',
        'UND_ERR_SOCKET',
        `HTTP/2 stream closed before the response ended (code ${String(stream.rstCode)})`,
      );
    const give = (chunk: Buffer): void => {
      const over = limits.data(chunk.length);
      if (over !== undefined) {
        fail(over);
        return;
      }
      sink.data(chunk);
    };
    /** Hands on what came early, and the end once nothing is left before it. */
    const flush = (): void => {
      if (calling) {
        // The handler resumed from within a callback: the next one waits
        // until that has returned.
        return;
      }
      calling = true;
      while (responded && !failed && !controller.paused) {
        const chunk = early.shift();
        if (chunk === undefined) {
          break;
        }
        give(chunk);
      }
      calling = false;
      if (ended && !failed && !sink.done && early.length === 0) {
        limits.clear();
        release();
        sink.end(trailers);
        if (expecting && !continued && !stream.destroyed) {
          // The server answered without 100 Continue: the body is not sent.
          stream.close();
        }
      }
    };
    controller.onAbort = fail;
    controller.onPause = () => {
      limits.pause();
      stream.pause();
    };
    controller.onResume = () => {
      limits.resume();
      flush();
      if (!controller.paused) {
        stream.resume();
      }
    };
    stream.on(
      'headers',
      (informational: nodeHttp2.IncomingHttpHeaders, _flags: number, raw: unknown) => {
        const status = Number(informational[':status']);
        if (status >= 100 && status < 200) {
          sink.info(status, rawOfEvent(informational, raw));
        }
      },
    );
    stream.on(
      'response',
      (response: nodeHttp2.IncomingHttpHeaders, _flags: number, raw: unknown) => {
        const list = rawOfEvent(response, raw);
        const tooLarge = limits.headers(list, p.method, Number(response[':status']));
        if (tooLarge !== undefined) {
          fail(tooLarge);
          return;
        }
        responded = true;
        fresh = true;
        setImmediate(() => {
          fresh = false;
        });
        calling = true;
        sink.response(Number(response[':status']), list, '');
        calling = false;
        flush();
        if (controller.paused) {
          stream.pause();
        }
      },
    );
    // Read from the start: data that nobody reads is lost when the stream is
    // reset right after it.
    stream.on('data', (chunk: Buffer) => {
      if (failed) {
        return;
      }
      if (!responded || controller.paused || early.length > 0) {
        early.push(chunk);
      } else {
        give(chunk);
      }
    });
    stream.on(
      'trailers',
      (received: nodeHttp2.IncomingHttpHeaders, _flags: number, raw: unknown) => {
        trailers = rawOfEvent(received, raw);
      },
    );
    let continued = false;
    stream.once('end', () => {
      if (!whole || !responded) {
        fail(cutOff());
        return;
      }
      ended = true;
      flush();
    });
    // Every error, not the first alone: a stream destroyed with one may
    // emit another, which would otherwise be uncaught.
    let broken: Error | undefined;
    stream.on('error', (error: Error) => {
      if (whole) {
        // The response came first, and may still be read to its end.
        broken ??= error;
      } else {
        fail(error);
      }
    });
    stream.once('close', () => {
      if (!ended && !sink.done) {
        fail(broken ?? cutOff());
      }
      release();
    });
    const upload = (): void => {
      stream.once('finish', () => {
        limits.sent();
      });
      void writeBody(stream, p.body, this.#expected(p));
    };
    if (endStream) {
      limits.sent();
    } else if (expecting) {
      // The wait for 100 Continue is bounded as the wait for headers is.
      limits.sent();
      stream.once('continue', () => {
        continued = true;
        limits.continued();
        upload();
      });
    } else {
      upload();
    }
  }

  #h1(p: Prepared, sink: Sink, controller: DispatchController, flight: Flight): void {
    const options = this.#options;
    const secure = p.origin.protocol === 'https:';
    const limits = new Limits(controller, p, options);
    const headers: string[] = [];
    if (p.host === undefined) {
      headers.push('host', p.origin.host);
    }
    headers.push(...p.headers);
    const has = (name: string): boolean => {
      for (let i = 0; i < headers.length; i += 2) {
        if ((headers[i] ?? '').toLowerCase() === name) {
          return true;
        }
      }
      return false;
    };
    if (p.upgrade !== null) {
      headers.push('connection', 'upgrade');
      if (p.upgrade !== '') {
        headers.push('upgrade', p.upgrade);
      }
    } else if (p.reset && !has('connection')) {
      headers.push('connection', 'close');
    }
    if (p.expectContinue) {
      headers.push('expect', '100-continue');
    }
    const length = lengthOf(p.body);
    if (
      length !== undefined &&
      !has('content-length') &&
      (length > 0 || BODY_METHODS.has(p.method))
    ) {
      headers.push('content-length', String(length));
    }
    const agent = secure ? this.#secure : this.#plain;
    const request: nodeHttp.RequestOptions & { servername?: string } = {
      protocol: p.origin.protocol,
      host: hostOf(p.origin),
      port: portOf(p.origin),
      path: p.path,
      method: p.method,
      headers,
      // Always one of the engine's agents, whose connections are the
      // session's: never `false` or none, with which Node.js would connect
      // by itself.
      agent,
      ...(options.maxHeaderSize === undefined ? {} : { maxHeaderSize: options.maxHeaderSize }),
      ...(options.socketPath === undefined ? {} : { socketPath: options.socketPath }),
      ...(secure ? { servername: servernameOf(p) } : {}),
    };
    let req: nodeHttp.ClientRequest;
    try {
      req = nodeHttp.request(request);
    } catch (failure) {
      sink.error(failure instanceof Error ? failure : new Error(String(failure)));
      return;
    }
    let res: nodeHttp.IncomingMessage | undefined;
    const fail = (error: Error): void => {
      limits.clear();
      if (!req.destroyed) {
        req.destroy(error);
      }
      res?.destroy();
      sink.error(error);
    };
    controller.onAbort = fail;
    controller.onPause = () => {
      limits.pause();
      res?.pause();
    };
    controller.onResume = () => {
      limits.resume();
      res?.resume();
    };
    // Node's agent queues a request that finds every connection it may
    // open busy; it waits for room, as one in undici's queue does.
    flight.waiting = Object.values(agent.requests).some((queue) => queue?.includes(req) === true);
    req.on('socket', (socket: Duplex) => {
      this.#dequeued(flight);
      const served = (this.#served.get(socket) ?? 0) + 1;
      this.#served.set(socket, served);
      if (
        options.maxRequestsPerClient !== undefined &&
        options.maxRequestsPerClient > 0 &&
        served >= options.maxRequestsPerClient
      ) {
        // The connection closes once this response has ended.
        req.shouldKeepAlive = false;
      }
    });
    // Every error, not the first alone: a request destroyed with one, such
    // as a response over `maxResponseSize`, may emit another as its
    // connection closes, which would otherwise be uncaught.
    req.on('error', (error: Error & { code?: string }) => {
      fail(
        error.code === 'HPE_HEADER_OVERFLOW'
          ? dispatchError(
              'HeadersOverflowError',
              'UND_ERR_HEADERS_OVERFLOW',
              'Headers Overflow Error',
            )
          : error,
      );
    });
    req.on('information', (info: nodeHttp.InformationEvent) => {
      if (info.statusCode !== 101) {
        sink.info(info.statusCode, info.rawHeaders);
      }
    });
    const handOver = (response: nodeHttp.IncomingMessage, socket: Duplex, head: Buffer): void => {
      limits.clear();
      if (head.length > 0) {
        socket.unshift(head);
      }
      sink.upgrade(response.statusCode ?? 0, response.rawHeaders, socket);
    };
    req.once('upgrade', handOver);
    req.once('connect', handOver);
    req.once('response', (response: nodeHttp.IncomingMessage) => {
      res = response;
      const tooLarge = limits.headers(response.rawHeaders, p.method, response.statusCode ?? 0);
      if (tooLarge !== undefined) {
        fail(tooLarge);
        return;
      }
      sink.response(response.statusCode ?? 0, response.rawHeaders, response.statusMessage ?? '');
      if (controller.paused) {
        response.pause();
      }
      response.on('data', (chunk: Buffer) => {
        const over = limits.data(chunk.length);
        if (over !== undefined) {
          fail(over);
          return;
        }
        sink.data(chunk);
      });
      response.once('end', () => {
        limits.clear();
        sink.end(response.rawTrailers);
      });
      response.on('error', (error: Error) => {
        fail(error);
      });
      response.once('close', () => {
        if (!response.complete && !sink.done) {
          fail(dispatchError('SocketError', 'UND_ERR_SOCKET', 'other side closed'));
        }
      });
    });
    req.once('finish', () => {
      limits.sent();
    });
    if (p.expectContinue && p.body !== null) {
      let continued = false;
      req.once('continue', () => {
        continued = true;
        limits.continued();
        void writeBody(req, p.body, this.#expected(p));
      });
      // A final answer that comes instead of 100 Continue ends the request
      // without its body, and its connection with it.
      req.once('response', (response: nodeHttp.IncomingMessage) => {
        if (!continued) {
          response.once('end', () => {
            req.destroy();
          });
        }
      });
      req.flushHeaders();
      // The wait for 100 Continue is bounded as the wait for headers is.
      limits.sent();
    } else {
      void writeBody(req, p.body, this.#expected(p));
    }
  }

  /** The length a streamed body must have, if `strictContentLength` holds it to one. */
  #expected(p: Prepared): number | undefined {
    return this.#options.strictContentLength ? declaredLength(p.headers) : undefined;
  }

  /** Watches a connection the engine opened: its deadline and the dispatcher's events. */
  watch(socket: Duplex, origin: URL, connected: 'connect' | 'secureConnect'): void {
    const options = this.#options;
    const key = origin.origin;
    let timer: NodeJS.Timeout | undefined;
    let open = false;
    const deadline = options.connectTimeout;
    const start = (): void => {
      if (open || timer !== undefined || socket.destroyed) {
        return;
      }
      timer = setTimeout(() => {
        socket.destroy(connectTimeoutError(origin.hostname, portOf(origin), deadline));
      }, deadline);
      timer.unref();
    };
    if (deadline > 0) {
      // One deadline for the whole connection, through the session and TLS.
      // It starts once the session has joined the Tor network, which may
      // take far longer the first time; a connection that needs no Tor
      // starts it once it is open, for its TLS.
      if (options.session.started) {
        start();
      } else {
        const forget = onJoined(options.session, start);
        socket.once('close', forget);
        socket.once(connected, forget);
        // Under TLS, the connection under it says when it is open.
        const under =
          connected === 'secureConnect'
            ? (rawOf(socket as unknown as TLSSocket) ?? socket)
            : socket;
        under.once('connect', start);
      }
    }
    socket.once(connected, () => {
      clearTimeout(timer);
      if (this.#destroyed) {
        // Opened after `destroy()`: nothing may use it.
        socket.destroy();
        return;
      }
      open = true;
      this.#connected.set(key, (this.#connected.get(key) ?? 0) + 1);
      options.emit('connect', origin, []);
    });
    socket.once('error', (error: Error) => {
      if (!open) {
        clearTimeout(timer);
        options.emit('connectionError', origin, [], error);
      }
    });
    socket.once('close', () => {
      clearTimeout(timer);
      if (open) {
        this.#connected.set(key, Math.max(0, (this.#connected.get(key) ?? 1) - 1));
        options.emit(
          'disconnect',
          origin,
          [],
          dispatchError('SocketError', 'UND_ERR_SOCKET', 'closed'),
        );
        this.#forget(key);
      }
    });
  }

  /**
   * Takes no more requests, waits for those on their way, then closes
   * every connection.
   */
  close(): Promise<void> {
    this.#closing ??= (async () => {
      if (this.#flights.size > 0) {
        await new Promise<void>((resolve) => {
          this.#settled = resolve;
        });
      }
      this.#teardown(false);
      // As undici's: a dispatcher that has closed is destroyed too.
      this.#destroyed = true;
    })();
    return this.#closing;
  }

  /** Aborts every request with `error`, and closes every connection at once. */
  destroy(error: Error | null): Promise<void> {
    if (!this.#destroyed) {
      this.#destroyed = true;
      const reason =
        error ??
        dispatchError('ClientDestroyedError', 'UND_ERR_DESTROYED', 'The client is destroyed');
      for (const flight of [...this.#flights]) {
        flight.controller.abort(reason);
      }
      this.#teardown(true);
      this.#settled?.();
    }
    return Promise.resolve();
  }

  #teardown(hard: boolean): void {
    for (const socket of this.#opening) {
      socket.destroy();
    }
    this.#opening.clear();
    this.#plain.destroy();
    this.#secure.destroy();
    for (const list of this.#h2.values()) {
      for (const entry of [...list]) {
        clearTimeout(entry.idle);
        clearInterval(entry.ping);
        if (hard) {
          entry.session.destroy();
        } else {
          entry.session.close();
        }
      }
    }
    this.#h2.clear();
    this.#known.clear();
    this.#waiting.clear();
  }
}
