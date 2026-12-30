/**
 * `fetch` through a session, and the dispatcher under it.
 *
 * @packageDocumentation
 */

import { EventEmitter } from 'node:events';
import type { Duplex, Readable, Writable } from 'node:stream';
import { type ConnectionOptions, createSecureContext } from 'node:tls';

import {
  BodyReadable,
  connect as connectCall,
  type DispatchConnectData,
  type DispatchConnectOptions,
  type DispatchPipelineHandlerData,
  type DispatchPipelineOptions,
  type DispatchRequestOptions,
  type DispatchResponseData,
  type DispatchStreamData,
  type DispatchStreamFactoryData,
  type DispatchUpgradeData,
  type DispatchUpgradeOptions,
  pipeline as pipelineCall,
  request as requestCall,
  stream as streamCall,
  upgrade as upgradeCall,
} from './dispatch-api.ts';
import {
  adapt,
  DispatchController,
  dispatchError,
  type DispatchHandler,
  type LegacyDispatchHandler,
  takesUpgrade,
} from './dispatch-handler.ts';
import { type DispatchOptions, type Prepared, prepare } from './dispatch-request.ts';
import { Engine, type OriginStats } from './dispatch.ts';
import { invalidArgType, invalidArgValue, refuseHandleOptions } from './errors.ts';
import { closeWith, defaultSession, Session } from './session.ts';

export { BodyReadable, DispatchController };
export type {
  DispatchConnectData,
  DispatchConnectOptions,
  DispatchHandler,
  DispatchOptions,
  DispatchPipelineHandlerData,
  DispatchPipelineOptions,
  DispatchRequestOptions,
  DispatchResponseData,
  DispatchStreamData,
  DispatchStreamFactoryData,
  DispatchUpgradeData,
  DispatchUpgradeOptions,
  LegacyDispatchHandler,
  OriginStats,
};
export type { DispatchBody, DispatchHeaders } from './dispatch-request.ts';
export type { DispatchError, HeaderRecord } from './dispatch-handler.ts';
export type { AbortSignalLike } from './dispatch-api.ts';

/** Options of the dispatcher's TLS connections: those of `tls.connect`, and three of its own. */
export interface TlsConnectOptions extends Omit<
  ConnectionOptions,
  'socket' | 'host' | 'port' | 'servername' | 'ALPNProtocols' | 'timeout' | 'session'
> {
  /** Offers HTTP/2 before HTTP/1.1 in ALPN. Default: `false`. */
  preferH2?: boolean;
  /** How many TLS sessions to keep for resumption. Default: 100. */
  maxCachedSessions?: number | null;
  /**
   * How long the connection and its TLS handshake may take, in
   * milliseconds; `connectTimeout` wins. Default: 10 s.
   */
  timeout?: number | null;
}

/** Options of HTTP/2 that `Dispatcher` takes apart from the others. */
export interface H2Options {
  /** Speaks HTTP/2 in the clear to `http:` origins, with prior knowledge. Default: `false`. */
  useH2c?: boolean;
  /** How many streams one HTTP/2 connection carries at most. Default: `maxConcurrentStreams`. */
  maxConcurrentStreams?: number;
  /** How often an HTTP/2 connection is pinged, in milliseconds; `0` never. Default: `pingInterval`. */
  pingInterval?: number;
  /** The initial window of each stream, in bytes. */
  initialWindowSize?: number;
  /** The window of each connection, in bytes. */
  connectionWindowSize?: number;
}

/**
 * Options of `Dispatcher`: the session to connect through, and the options
 * of undici's `Agent`, under the same names and with the same defaults.
 */
export interface DispatcherOptions {
  /** The session the dispatcher connects through. Default: `defaultSession`. */
  session?: Session;
  /**
   * Options of the TLS connections, such as `ca` or `rejectUnauthorized`.
   * The connections themselves are always the session's.
   */
  connect?: TlsConnectOptions;
  /** Speaks HTTP/2 where the server's TLS chooses it by ALPN. Default: `true`. */
  allowH2?: boolean;
  /** How many streams one HTTP/2 connection carries at most. Default: 100. */
  maxConcurrentStreams?: number;
  /** The initial window of each HTTP/2 stream, in bytes. Default: 262144, undici's. */
  initialWindowSize?: number;
  /** The window of each HTTP/2 connection, in bytes. Default: 524288, undici's. */
  connectionWindowSize?: number;
  /** How often an HTTP/2 connection is pinged, in milliseconds; `0` never. Default: 60 s. */
  pingInterval?: number;
  /** Further options of HTTP/2. */
  h2Options?: H2Options;
  /** How long to wait for a response's headers, in milliseconds; `0` forever. Default: 300 s. */
  headersTimeout?: number;
  /** How long to wait between chunks of a body, in milliseconds; `0` forever. Default: 300 s. */
  bodyTimeout?: number;
  /**
   * How long a connection, through the session and TLS together, may take,
   * in milliseconds, counted once the session has joined the Tor network.
   * Default: 10 s.
   */
  connectTimeout?: number;
  /** How long an idle connection is kept, in milliseconds. Default: 4 s. */
  keepAliveTimeout?: number;
  /** Taken for compatibility; the server's own hint is honoured as Node's agents honour it. */
  keepAliveMaxTimeout?: number;
  /** Taken for compatibility. */
  keepAliveTimeoutThreshold?: number;
  /** The largest response head, in bytes. Default: Node's, 16 KiB. */
  maxHeaderSize?: number;
  /** The largest response body, in bytes; `-1` for no limit. Default: `-1`. */
  maxResponseSize?: number;
  /** How many requests one connection carries before it closes, over HTTP/1.1 and HTTP/2. Default: no limit. */
  maxRequestsPerClient?: number;
  /** How many TLS sessions to keep for resumption; `connect.maxCachedSessions` wins. Default: 100. */
  maxCachedSessions?: number;
  /**
   * `0` closes each connection after its request, over HTTP/1.1 and
   * HTTP/2. Any other value keeps connections for further requests, one
   * request at a time on each HTTP/1.1 connection: there is no HTTP/1.1
   * pipelining. Default: 1.
   */
  pipelining?: number;
  /**
   * How many connections each origin may have at once, over HTTP/1.1 and
   * HTTP/2; a request that finds them all busy waits, and `dispatch()`
   * returns `false` for it. `null` for no limit. Default: `null`.
   */
  connections?: number | null;
  /** Connects every request to this Unix socket or named pipe, through the session's gate. */
  socketPath?: string;
  /** How many origins the dispatcher may serve. Default: no limit. */
  maxOrigins?: number;
  /**
   * Whether a request body must be as long as the `content-length` header
   * it is sent with. A body of known length that differs is refused before
   * anything is sent, and a stream fails once it is longer or ends shorter,
   * with `UND_ERR_REQ_CONTENT_LENGTH_MISMATCH`. Default: `true`.
   */
  strictContentLength?: boolean;
  /** Taken for compatibility and not used: every connection is the session's. */
  localAddress?: string;
  /** Taken for compatibility and not used: the session connects. */
  autoSelectFamily?: boolean;
  /** Taken for compatibility and not used: the session connects. */
  autoSelectFamilyAttemptTimeout?: number;
  /** Taken for compatibility and not used: connections close when idle, after `keepAliveTimeout`. */
  clientTtl?: number | null;
  /** Taken for compatibility: options of undici's own WebSocket client, which reads them from its dispatcher. */
  webSocket?: {
    /** The largest message undici's WebSocket client takes, in bytes. */
    maxPayloadSize?: number;
  };
  /** Taken for compatibility: options of undici's own EventSource client. */
  eventSource?: object;
  /** Taken for compatibility: undici's choice of HTTP parser. Node's own parses here. */
  useMilo?: boolean;
}

/** A dispatch function, as `compose()`'s interceptors take and return it. */
export type DispatchFunction = (
  options: DispatchOptions,
  handler: DispatchHandler | LegacyDispatchHandler,
) => boolean;

/** An interceptor for `compose()`: takes a dispatch function and returns one. */
export type DispatchInterceptor = (dispatch: DispatchFunction) => DispatchFunction;

function invalid(message: string): Error {
  return dispatchError('InvalidArgumentError', 'UND_ERR_INVALID_ARG', message);
}

/** A number option, checked to be a number not below `min`. */
function numberOption(
  options: Record<string, unknown>,
  name: string,
  fallback: number,
  min = 0,
): number {
  const value = options[name];
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== 'number' || Number.isNaN(value) || value < min) {
    throw invalid(`invalid ${name}`);
  }
  return value;
}

/** The largest window HTTP/2 allows, 2^31 - 1 bytes. */
const MAX_WINDOW = 2 ** 31 - 1;

/**
 * An HTTP/2 option, from `h2Options` or else from the dispatcher's own
 * options: an integer from `min` to `max`, checked as undici checks it, so
 * that a mistake throws here rather than when a connection starts.
 */
function h2Option(
  h2: Record<string, unknown>,
  given: Record<string, unknown>,
  name: string,
  fallback: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const nested = h2[name];
  const value = nested ?? given[name];
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw invalid(
      `${nested === undefined ? '' : 'h2Options.'}${name} must be an integer from ${String(min)} to ${String(max)}`,
    );
  }
  return value;
}

/**
 * A dispatcher whose connections go through a session, for Node's own
 * `fetch`, for undici's `request` and `fetch`, and for any code that takes
 * a dispatcher. It speaks HTTP/1.1 and HTTP/2, as the server's TLS chooses
 * by ALPN, with Node's own HTTP clients over connections through the
 * session. It takes the options and offers the calls of undici's `Agent`,
 * and takes the handlers of the `fetch` of every supported release of
 * Node.js.
 *
 * `connectTimeout` bounds each connection, through the session and TLS
 * together, from the moment the session has joined the Tor network: the
 * first connection of a session waits for it to join, however long that
 * takes, and only then starts its deadline; an `AbortSignal` of the
 * request still ends the wait. `socketPath` connects to a Unix socket or
 * named pipe, through the session's gate. undici's `factory` is not taken:
 * the pools it would make would not connect through the session.
 *
 * @example
 * ```ts
 * import { Dispatcher } from 'underneath';
 *
 * const dispatcher = new Dispatcher();
 * const { statusCode, body } = await dispatcher.request({
 *   origin: 'https://example.com',
 *   path: '/',
 *   method: 'GET',
 * });
 * console.log(statusCode, await body.text());
 * ```
 */
export class Dispatcher extends EventEmitter {
  /** The session the dispatcher connects through. */
  readonly session: Session;
  readonly #engine: Engine;

  /**
   * Creates a dispatcher that connects through `options.session`.
   *
   * @throws `ERR_INVALID_ARG_VALUE` for `factory`, for a function or a
   *   `socketPath` in `connect`, `ERR_INVALID_ARG_TYPE`
   *   for a session that is not one, an error with the code
   *   `UND_ERR_INVALID_ARG` for an option out of range, and Node's TLS
   *   errors for `connect` options it cannot use, such as ciphers it does
   *   not know.
   */
  constructor(options: DispatcherOptions = {}) {
    super();
    const raw: unknown = options;
    if (raw === null || typeof raw !== 'object') {
      throw invalid('options must be an object');
    }
    const given = options as Record<string, unknown>;
    const factory = given['factory'];
    if (factory !== undefined) {
      throw invalidArgValue(
        'options.factory',
        factory,
        "is not supported: the dispatcher's pools connect through its session",
      );
    }
    const { session } = options;
    if (session !== undefined && !(session instanceof Session)) {
      throw invalidArgType('options.session', 'an instance of Session', session);
    }
    const chosen = session ?? defaultSession;
    // undici also takes a function that connects, and a `socketPath` in
    // `connect`: dropped without a word, the request would go elsewhere.
    const connector: unknown = options.connect;
    if (typeof connector === 'function') {
      throw invalidArgValue(
        'options.connect',
        connector,
        'must be TLS options: the dispatcher connects through its session',
      );
    }
    const inner = connector as { socketPath?: unknown } | null | undefined;
    if (inner?.socketPath !== undefined && inner.socketPath !== null) {
      throw invalidArgValue(
        'options.connect.socketPath',
        inner.socketPath,
        'is not supported: give options.socketPath',
      );
    }
    refuseHandleOptions(inner);
    const {
      preferH2,
      maxCachedSessions: tlsCache,
      timeout: tlsTimeout,
      ...connectOptions
    } = options.connect ?? {};
    // A TLS session to resume is the TLS layer's, kept by the dispatcher
    // itself; under `session` it would stand in the agents' options where
    // this package's session goes.
    const { session: _tlsSession, ...tls } = connectOptions as typeof connectOptions & {
      session?: unknown;
    };
    // Node's TLS checks these options as each connection starts; checked
    // here, a mistake throws before any connection is made.
    if (tls.secureContext === undefined) {
      createSecureContext(tls);
    }
    const h2 = (options.h2Options ?? {}) as Record<string, unknown>;
    const pipelining = numberOption(given, 'pipelining', 1);
    const connections =
      given['connections'] === null ? null : numberOption(given, 'connections', 0);
    const maxRequests = given['maxRequestsPerClient'];
    const cache = tlsCache ?? options.maxCachedSessions;
    const { socketPath } = options;
    if (socketPath !== undefined && typeof socketPath !== 'string') {
      throw invalid('invalid socketPath');
    }
    const maxHeaderSize =
      given['maxHeaderSize'] === undefined ? undefined : numberOption(given, 'maxHeaderSize', 0, 1);
    this.session = chosen;
    this.#engine = new Engine({
      session: chosen,
      tls,
      maxCachedSessions: cache,
      connectTimeout: numberOption(given, 'connectTimeout', tlsTimeout ?? 10_000),
      headersTimeout: numberOption(given, 'headersTimeout', 300_000),
      bodyTimeout: numberOption(given, 'bodyTimeout', 300_000),
      keepAliveTimeout: numberOption(given, 'keepAliveTimeout', 4_000, 1),
      connections: connections === 0 ? null : connections,
      keepAlive: pipelining !== 0,
      maxHeaderSize,
      maxResponseSize: numberOption(given, 'maxResponseSize', -1, -1),
      maxRequestsPerClient:
        maxRequests === undefined || maxRequests === null
          ? undefined
          : numberOption(given, 'maxRequestsPerClient', 0),
      socketPath,
      strictContentLength: options.strictContentLength !== false,
      allowH2: options.allowH2 ?? true,
      preferH2: preferH2 === true,
      useH2c: h2['useH2c'] === true,
      maxConcurrentStreams: h2Option(h2, given, 'maxConcurrentStreams', 100, 1),
      // undici's windows, larger than Node's own.
      initialWindowSize: h2Option(h2, given, 'initialWindowSize', 262_144, 1, MAX_WINDOW),
      connectionWindowSize: h2Option(h2, given, 'connectionWindowSize', 524_288, 1, MAX_WINDOW),
      pingInterval: h2Option(h2, given, 'pingInterval', 60_000, 0),
      maxOrigins: numberOption(given, 'maxOrigins', Infinity, 1),
      emit: (event, origin, _targets, ...rest) => {
        this.emit(event, origin, [this], ...rest);
      },
    });
    // Its connections carry no request once the session is closed.
    closeWith(chosen, this);
  }

  /** Whether the dispatcher takes no more requests: `close()` or `destroy()` was called. */
  get closed(): boolean {
    return this.#engine.closed;
  }

  /** Whether `destroy()` was called. */
  get destroyed(): boolean {
    return this.#engine.destroyed;
  }

  /** What the dispatcher reports of each origin it has served. */
  get stats(): Record<string, OriginStats> {
    return this.#engine.stats;
  }

  /**
   * Sends a request and drives `handler`, of the form of undici 8 or the
   * earlier one, with its response. Returns `false` if the request was
   * refused, after failing the handler, or if it waits for room on a
   * connection of its origin, in which case the dispatcher emits
   * `'drain'` once its origin's requests have connections again; otherwise
   * `true`, as undici's dispatchers do.
   *
   * @throws An error with the code `UND_ERR_INVALID_ARG` for a handler that
   *   is not an object.
   */
  dispatch(options: DispatchOptions, handler: DispatchHandler | LegacyDispatchHandler): boolean {
    const given: unknown = handler;
    if (given === null || typeof given !== 'object') {
      throw invalid('handler must be an object');
    }
    let prepared: Prepared;
    try {
      prepared = prepare(options);
      if ((prepared.upgrade !== null || prepared.method === 'CONNECT') && !takesUpgrade(handler)) {
        throw invalid('invalid onUpgrade method');
      }
    } catch (failure) {
      adapt(handler, new DispatchController()).error(
        failure instanceof Error ? failure : new Error(String(failure)),
      );
      return false;
    }
    return this.#engine.run(prepared, handler);
  }

  /**
   * Sends a request and resolves with its response, whose body is a
   * `BodyReadable`, as undici's `request` does.
   */
  request<TOpaque = null>(
    options: DispatchRequestOptions<TOpaque>,
  ): Promise<DispatchResponseData<TOpaque>>;
  /** Sends a request and calls `callback` with its response. */
  request<TOpaque = null>(
    options: DispatchRequestOptions<TOpaque>,
    callback: (error: Error | null, data?: DispatchResponseData<TOpaque>) => void,
  ): void;
  request<TOpaque = null>(
    options: DispatchRequestOptions<TOpaque>,
    callback?: (error: Error | null, data?: DispatchResponseData<TOpaque>) => void,
  ): Promise<DispatchResponseData<TOpaque>> | undefined {
    return requestCall(this, options, callback);
  }

  /** Sends a request and writes its response's body into the writable `factory` returns. */
  stream<TOpaque = null>(
    options: DispatchRequestOptions<TOpaque>,
    factory: (data: DispatchStreamFactoryData<TOpaque>) => Writable,
  ): Promise<DispatchStreamData<TOpaque>>;
  /** Sends a request, writes its body into `factory`'s writable, and calls `callback`. */
  stream<TOpaque = null>(
    options: DispatchRequestOptions<TOpaque>,
    factory: (data: DispatchStreamFactoryData<TOpaque>) => Writable,
    callback: (error: Error | null, data?: DispatchStreamData<TOpaque>) => void,
  ): void;
  stream<TOpaque = null>(
    options: DispatchRequestOptions<TOpaque>,
    factory: (data: DispatchStreamFactoryData<TOpaque>) => Writable,
    callback?: (error: Error | null, data?: DispatchStreamData<TOpaque>) => void,
  ): Promise<DispatchStreamData<TOpaque>> | undefined {
    return streamCall(this, options, factory, callback);
  }

  /**
   * Returns a duplex whose writes are the request's body and whose reads
   * are what `handler` makes of the response.
   */
  pipeline<TOpaque = null>(
    options: DispatchPipelineOptions<TOpaque>,
    handler: (data: DispatchPipelineHandlerData<TOpaque>) => Readable,
  ): Duplex {
    return pipelineCall(this, options, handler);
  }

  /** Asks the server to upgrade the connection, and resolves with it once it has. */
  upgrade(options: DispatchUpgradeOptions): Promise<DispatchUpgradeData>;
  /** Asks the server to upgrade the connection, and calls `callback` with it. */
  upgrade(
    options: DispatchUpgradeOptions,
    callback: (error: Error | null, data?: DispatchUpgradeData) => void,
  ): void;
  upgrade(
    options: DispatchUpgradeOptions,
    callback?: (error: Error | null, data?: DispatchUpgradeData) => void,
  ): Promise<DispatchUpgradeData> | undefined {
    return upgradeCall(this, options, callback);
  }

  /** Sends a `CONNECT` request, and resolves with the tunnel once it is open. */
  connect<TOpaque = null>(
    options: DispatchConnectOptions<TOpaque>,
  ): Promise<DispatchConnectData<TOpaque>>;
  /** Sends a `CONNECT` request, and calls `callback` with the tunnel. */
  connect<TOpaque = null>(
    options: DispatchConnectOptions<TOpaque>,
    callback: (error: Error | null, data?: DispatchConnectData<TOpaque>) => void,
  ): void;
  connect<TOpaque = null>(
    options: DispatchConnectOptions<TOpaque>,
    callback?: (error: Error | null, data?: DispatchConnectData<TOpaque>) => void,
  ): Promise<DispatchConnectData<TOpaque>> | undefined {
    return connectCall(this, options, callback);
  }

  /**
   * Returns this dispatcher with `interceptors` around its `dispatch()`,
   * each wrapping the ones before it, as undici's `compose` does. Its other
   * members are this dispatcher's, and its calls go through the
   * interceptors.
   *
   * @throws `TypeError` for an interceptor that is not a function or does
   *   not return a dispatch function.
   */
  compose(
    ...interceptors: (DispatchInterceptor | DispatchInterceptor[] | null | undefined)[]
  ): this {
    let dispatch: DispatchFunction = this.dispatch.bind(this);
    for (const interceptor of interceptors.flat()) {
      if (interceptor === null || interceptor === undefined) {
        continue;
      }
      if (typeof interceptor !== 'function') {
        throw new TypeError(
          `invalid interceptor, expected function received ${typeof interceptor}`,
        );
      }
      dispatch = interceptor(dispatch);
      if (typeof dispatch !== 'function' || dispatch.length !== 2) {
        throw new TypeError('invalid interceptor');
      }
    }
    const calls = new Set<string | symbol>([
      'request',
      'stream',
      'pipeline',
      'upgrade',
      'connect',
      'compose',
    ]);
    return new Proxy(this, {
      get(target, key, receiver) {
        if (key === 'dispatch') {
          return dispatch;
        }
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== 'function') {
          return value;
        }
        // The calls run with the proxy as `this`, so through the
        // interceptors; everything else is the dispatcher's own.
        const method = value as (...args: unknown[]) => unknown;
        return method.bind(calls.has(key) ? receiver : target);
      },
    });
  }

  /**
   * Takes no more requests, waits for those on their way, and closes every
   * connection.
   */
  close(): Promise<void>;
  /** Closes the dispatcher as `close()` does, and calls `callback` once it is closed. */
  close(callback: () => void): void;
  close(callback?: () => void): Promise<void> | undefined {
    if (callback !== undefined && typeof callback !== 'function') {
      throw invalid('invalid callback');
    }
    const closing = this.#engine.close();
    if (callback === undefined) {
      return closing;
    }
    void closing.then(callback);
    return undefined;
  }

  /** Aborts every request on its way, with `error` if given, and closes every connection at once. */
  destroy(error?: Error | null): Promise<void>;
  /** Destroys the dispatcher as `destroy()` does, and calls `callback` once it is done. */
  destroy(callback: () => void): void;
  /** Destroys the dispatcher with `error`, and calls `callback` once it is done. */
  destroy(error: Error | null, callback: () => void): void;
  destroy(first?: Error | null | (() => void), second?: () => void): Promise<void> | undefined {
    const callback = typeof first === 'function' ? first : second;
    const error = typeof first === 'function' ? null : (first ?? null);
    const destroying = this.#engine.destroy(error);
    if (callback === undefined) {
      return destroying;
    }
    void destroying.then(callback);
    return undefined;
  }
}

const dispatchers = new WeakMap<Session, Dispatcher>();

/** Returns the dispatcher of `session` that `fetch` uses by default. */
export function dispatcherFor(session: Session): Dispatcher {
  let dispatcher = dispatchers.get(session);
  if (dispatcher === undefined) {
    dispatcher = new Dispatcher({ session });
    dispatchers.set(session, dispatcher);
  }
  return dispatcher;
}

/**
 * Any dispatcher: an object with undici's `dispatch` method, such as this
 * package's `Dispatcher`, undici's own `Agent` or its `MockAgent`.
 */
export interface DispatcherLike {
  /** Sends a request and drives its handler. */
  dispatch(options: never, handler: never): boolean;
}

/** Options of `fetch`: the standard `RequestInit`, and the session to fetch through. */
export interface FetchInit extends Omit<RequestInit, 'dispatcher'> {
  /** The session to fetch through, when no `dispatcher` is given. Default: `defaultSession`. */
  session?: Session;
  /**
   * The dispatcher to use: this package's, or any other, such as undici's
   * `MockAgent` in a test.
   * Default: the session's.
   */
  dispatcher?: Dispatcher | DispatcherLike;
}

// Node's own fetch as it was when the package loaded. Code that replaces
// `globalThis.fetch` later, such as a wrapper that drops the dispatcher,
// would otherwise receive the package's requests and could send them
// outside the session.
const nodeFetch: typeof globalThis.fetch = globalThis.fetch.bind(globalThis);

/**
 * The standard `fetch`, Node's own, through a session. It returns Node's
 * own `Response`. It is Node's `fetch` as it was when the package loaded,
 * so code that replaces `globalThis.fetch` afterwards never receives its
 * requests.
 *
 * @example
 * ```ts
 * import { fetch } from 'underneath';
 *
 * const response = await fetch('https://example.com/');
 * console.log(response.status, await response.text());
 * ```
 */
export async function fetch(
  input: string | URL | Request,
  init: FetchInit = {},
): Promise<Response> {
  const { session, dispatcher, ...rest } = init;
  if (session !== undefined && !(session instanceof Session)) {
    throw invalidArgType('init.session', 'an instance of Session', session);
  }
  const chosen = session ?? defaultSession;
  // Node's `fetch` takes any dispatcher; its types name the undici inside it.
  const options: Record<string, unknown> = {
    ...rest,
    dispatcher: dispatcher ?? dispatcherFor(chosen),
  };
  return nodeFetch(input, options);
}
