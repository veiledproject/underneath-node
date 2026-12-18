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
import { lengthOf, type Prepared, writeBody } from './dispatch-request.ts';
import { Agent as HttpAgent } from './http.ts';
import { Agent as HttpsAgent } from './https.ts';
import { isIP } from './ip.ts';
import { connect, type Socket } from './net.ts';
import { rawOf } from './secure.ts';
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
  socketPath: string | undefined;
  allowH2: boolean;
  preferH2: boolean;
  useH2c: boolean;
  maxConcurrentStreams: number;
  initialWindowSize: number | undefined;
  connectionWindowSize: number | undefined;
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
  /** Requests on their way. */
  running: number;
  /** Requests waiting for a connection. */
  queued: number;
  /** Requests sent and not answered yet; the same as `running` here. */
  pending: number;
  /** All the requests of the origin: `running` and `queued`. */
  size: number;
}

/** An HTTP/2 session of an origin, and how many streams it carries. */
interface H2Entry {
  session: nodeHttp2.ClientHttp2Session;
  streams: number;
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

// One wait for each session that has not joined the Tor network yet, which
// every connection of its dispatchers shares, rather than a listener each.
const joining = new WeakMap<Session, Promise<void>>();

/** Resolves once `session` has joined the Tor network. */
function joined(session: Session): Promise<void> {
  let waiting = joining.get(session);
  if (waiting === undefined) {
    waiting = new Promise<void>((resolve) => {
      session.once('ready', () => {
        joining.delete(session);
        resolve();
      });
    });
    joining.set(session, waiting);
  }
  return waiting;
}

/** The host of `url` without the brackets of an IPv6 address. */
function hostOf(url: URL): string {
  return url.hostname.replace(/^\[(.*)\]$/, '$1');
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

  /** The request is sent: the response's headers are due within `headersTimeout`. */
  sent(): void {
    if (this.#headersTimeout > 0 && this.#headers === undefined) {
      this.#headers = setTimeout(() => {
        this.#controller.abort(
          dispatchError('HeadersTimeoutError', 'UND_ERR_HEADERS_TIMEOUT', 'Headers Timeout Error'),
        );
      }, this.#headersTimeout);
      this.#headers.unref();
    }
  }

  /** The response's headers came; returns an error if its length is over the limit. */
  headers(raw: readonly string[]): Error | undefined {
    clearTimeout(this.#headers);
    this.#headers = undefined;
    if (this.#maxResponseSize >= 0) {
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
    const socket = super.createConnection(options, callback);
    const origin = new URL(`http://${options.host ?? 'localhost'}:${String(options.port ?? 80)}`);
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
    const socket = super.createConnection(options, callback);
    const origin = new URL(`https://${options.host ?? 'localhost'}:${String(options.port ?? 443)}`);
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
  queued: boolean;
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
  readonly #flights = new Set<Flight>();
  readonly #origins = new Set<string>();
  readonly #connected = new Map<string, number>();
  readonly #served = new WeakMap<Duplex, number>();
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
        pending: running,
        size: running + queued,
      };
    }
    return stats;
  }

  /**
   * Starts `p` with `handler`. Fails the handler at once, asynchronously,
   * if the engine is closed or the request is over a limit.
   */
  run(p: Prepared, handler: object): void {
    const controller = new DispatchController();
    const inner = adapt(handler, controller);
    const flight: Flight = { controller, origin: p.origin.origin, queued: true };
    const sink = this.#tracked(inner, flight);
    if (this.#destroyed) {
      sink.error(
        dispatchError('ClientDestroyedError', 'UND_ERR_DESTROYED', 'The client is destroyed'),
      );
      return;
    }
    if (this.#closing !== undefined) {
      sink.error(dispatchError('ClientClosedError', 'UND_ERR_CLOSED', 'The client is closed'));
      return;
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
        return;
      }
      this.#origins.add(flight.origin);
    }
    this.#flights.add(flight);
    controller.onAbort = (reason) => {
      sink.error(reason);
    };
    this.#route(p, sink, controller, flight);
  }

  /** Removes `flight` once its handler has ended. */
  #tracked(inner: Sink, flight: Flight): Sink {
    const settle = (): void => {
      this.#flights.delete(flight);
      if (this.#flights.size === 0) {
        this.#settled?.();
      }
    };
    return {
      get done() {
        return inner.done;
      },
      start: () => {
        flight.queued = false;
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
      this.#h1(p, sink, controller);
      return;
    }
    if (p.origin.protocol === 'http:') {
      if (options.useH2c && options.allowH2) {
        this.#h2Route(p, sink, controller, flight, false);
      } else {
        this.#h1(p, sink, controller);
      }
      return;
    }
    if (!options.allowH2) {
      this.#h1(p, sink, controller);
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
      this.#h1(p, sink, controller);
      return;
    }
    const entry = this.#usable(key);
    if (entry !== undefined) {
      this.#h2Request(entry, p, sink, controller);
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
      if (!secure) {
        const socket = this.#socketTo(host, port);
        this.watch(socket, p.origin, 'connect');
        socket.once('connect', () => {
          this.#session(key, p.origin, socket);
          resolve();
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
      tls.once('secureConnect', () => {
        tls.off('error', reject);
        if (tls.alpnProtocol === 'h2') {
          this.#known.set(key, 'h2');
          this.#session(key, p.origin, tls);
        } else {
          this.#known.set(key, 'h1');
          this.#secure.spare(spareKey(host, port, servername), tls);
        }
        resolve();
      });
      tls.once('error', reject);
    }).finally(() => {
      this.#probing.delete(key);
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

  /** Starts an HTTP/2 session of `key` over `socket`, already connected. */
  #session(key: string, origin: URL, socket: Duplex): void {
    const options = this.#options;
    const session = nodeHttp2.connect(origin.origin, {
      // The connection is the one opened through the session: Node's HTTP/2
      // connects nowhere itself.
      createConnection: () => socket,
      settings: {
        enablePush: false,
        ...(options.initialWindowSize === undefined
          ? {}
          : { initialWindowSize: options.initialWindowSize }),
        ...(options.maxHeaderSize === undefined
          ? {}
          : { maxHeaderListSize: options.maxHeaderSize }),
      },
    });
    const entry: H2Entry = { session, streams: 0, goaway: false, idle: undefined, ping: undefined };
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
    };
    session.on('error', remove);
    session.on('goaway', () => {
      entry.goaway = true;
    });
    session.once('close', remove);
    session.once('connect', () => {
      if (options.connectionWindowSize !== undefined) {
        session.setLocalWindowSize(options.connectionWindowSize);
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

  #h2Request(entry: H2Entry, p: Prepared, sink: Sink, controller: DispatchController): void {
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
    entry.streams += 1;
    clearTimeout(entry.idle);
    entry.session.ref();
    let released = false;
    const release = (): void => {
      if (!released) {
        released = true;
        entry.streams -= 1;
        if (entry.streams === 0) {
          this.#idle(entry);
        }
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
    let trailers: string[] = [];
    const fail = (error: Error): void => {
      limits.clear();
      release();
      if (!stream.destroyed) {
        stream.close(nodeHttp2.constants.NGHTTP2_CANCEL);
      }
      sink.error(error);
    };
    controller.onAbort = fail;
    controller.onPause = () => {
      limits.pause();
      stream.pause();
    };
    controller.onResume = () => {
      limits.resume();
      stream.resume();
    };
    sink.start();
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
        const tooLarge = limits.headers(list);
        if (tooLarge !== undefined) {
          fail(tooLarge);
          return;
        }
        sink.response(Number(response[':status']), list, '');
        // The stream's data is read only from here: Node's HTTP/2 may have
        // the first of it before it emits `'response'`, and keeps it until
        // a listener asks.
        stream.on('data', (chunk: Buffer) => {
          const over = limits.data(chunk.length);
          if (over !== undefined) {
            fail(over);
            return;
          }
          sink.data(chunk);
        });
        if (controller.paused) {
          stream.pause();
        }
      },
    );
    stream.on(
      'trailers',
      (received: nodeHttp2.IncomingHttpHeaders, _flags: number, raw: unknown) => {
        trailers = rawOfEvent(received, raw);
      },
    );
    stream.once('end', () => {
      limits.clear();
      release();
      sink.end(trailers);
    });
    // Every error, not the first alone: a stream destroyed with one may
    // emit another, which would otherwise be uncaught.
    stream.on('error', (error: Error) => {
      fail(error);
    });
    stream.once('close', () => {
      limits.clear();
      release();
      if (!sink.done) {
        sink.error(
          dispatchError(
            'SocketError',
            'UND_ERR_SOCKET',
            `HTTP/2 stream closed before the response ended (code ${String(stream.rstCode)})`,
          ),
        );
      }
    });
    if (endStream) {
      limits.sent();
    } else {
      stream.once('finish', () => {
        limits.sent();
      });
      void writeBody(stream, p.body);
    }
  }

  #h1(p: Prepared, sink: Sink, controller: DispatchController): void {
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
    req.on('socket', (socket: Duplex) => {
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
    req.on('error', (error: Error) => {
      fail(error);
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
      const tooLarge = limits.headers(response.rawHeaders);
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
    sink.start();
    req.once('finish', () => {
      limits.sent();
    });
    if (p.expectContinue && p.body !== null) {
      req.once('continue', () => {
        void writeBody(req, p.body);
      });
      req.flushHeaders();
    } else {
      void writeBody(req, p.body);
    }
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
        void joined(options.session).then(start);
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
  }
}
