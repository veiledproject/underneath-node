/**
 * `fetch` through a session, and the undici dispatcher under it.
 *
 * @packageDocumentation
 */

import type { Socket as NodeSocket } from 'node:net';
import { type ConnectionOptions, createSecureContext, type TLSSocket } from 'node:tls';

import type {
  Agent as UndiciAgent,
  buildConnector as BuildConnector,
  Dispatcher as UndiciDispatcher,
} from 'undici';

import { invalidArgType, invalidArgValue } from './errors.ts';
import { connect, type Socket } from './net.ts';
import { bridge } from './secure.ts';
import { closeWith, defaultSession, Session } from './session.ts';
import { Agent, buildConnector, Dispatcher1Wrapper, errors } from './undici.ts';

/** Options of the dispatcher's TLS connections: those of `tls.connect`, and undici's own. */
export interface TlsConnectOptions extends Omit<
  ConnectionOptions,
  'socket' | 'host' | 'port' | 'servername' | 'ALPNProtocols' | 'timeout'
> {
  /** Offers HTTP/2 before HTTP/1.1 in ALPN. Default: `false`. */
  preferH2?: boolean;
  /** How many TLS sessions to keep for resumption. Default: undici's, 100. */
  maxCachedSessions?: number | null;
  /** How long the TLS handshake may take, in milliseconds. Default: undici's, 10 s. */
  timeout?: number | null;
}

/** Options of `Dispatcher`: those of undici's `Agent`, and the session to connect through. */
export interface DispatcherOptions extends Omit<UndiciAgent.Options, 'connect' | 'factory'> {
  /** The session the dispatcher connects through. Default: `defaultSession`. */
  session?: Session;
  /**
   * Options of the TLS connections, such as `ca` or `rejectUnauthorized`,
   * as undici's `connect` option takes them. The connections themselves
   * are always the session's.
   */
  connect?: TlsConnectOptions;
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

/** The connection undici asks a connector for. */
interface Target {
  hostname: string;
  protocol: string;
  port: string;
  servername?: string;
  allowH2?: boolean;
  socketPath?: string;
}

/**
 * An undici `Agent` whose connections go through a session, with TLS run by
 * Node.js over each and HTTP/2 offered by ALPN. Pass it as the `dispatcher`
 * of undici's `request` and `fetch`, of any code that takes one, or of
 * Node's own `fetch`, whose undici may be an earlier release. The
 * declarations of Node's `fetch`, from `@types/node`, may name an older
 * undici than this package's, and then need the dispatcher cast; it works
 * at run time either way.
 *
 * `connectTimeout` bounds each connection, through the session and TLS
 * together, from the moment the session has joined the Tor network: the
 * first connection of a session waits for it to join, however long that
 * takes, and only then starts its deadline; an `AbortSignal` of the
 * request still ends the wait. `socketPath` connects to a Unix socket or named pipe, through
 * the session's gate. undici's `factory` is not taken: the pools it would
 * make would not connect through the session.
 *
 * @example
 * ```ts
 * import { request } from 'undici';
 * import { Dispatcher } from 'underneath';
 *
 * const dispatcher = new Dispatcher();
 * const { statusCode, body } = await request('https://example.com/', { dispatcher });
 * console.log(statusCode, await body.text());
 * ```
 */
export class Dispatcher extends Agent {
  /** The session the dispatcher connects through. */
  readonly session: Session;

  /**
   * Creates a dispatcher that connects through `options.session`.
   *
   * @throws `ERR_INVALID_ARG_VALUE` for `factory`, and Node's TLS errors for
   *   `connect` options it cannot use, such as ciphers it does not know.
   */
  constructor(options: DispatcherOptions = {}) {
    const { session, connect: tls, ...rest } = options;
    const factory = (rest as { factory?: unknown }).factory;
    if (factory !== undefined) {
      throw invalidArgValue(
        'options.factory',
        factory,
        "is not supported: the dispatcher's pools connect through its session",
      );
    }
    if (session !== undefined && !(session instanceof Session)) {
      throw invalidArgType('options.session', 'an instance of Session', session);
    }
    const chosen = session ?? defaultSession;
    const allowH2 = (rest as UndiciAgent.Options).allowH2 ?? true;
    // Node's TLS checks these options as each connection starts; checked
    // here, a mistake throws before any connection is made.
    if (tls?.secureContext === undefined) {
      createSecureContext(tls);
    }
    // undici takes `maxCachedSessions` at the top as well as in `connect`,
    // where it wins; with a connector of the package's own, undici passes
    // the top one on to none, so it is passed here.
    const { maxCachedSessions } = rest as UndiciAgent.Options;
    const cache = maxCachedSessions === undefined ? {} : { maxCachedSessions };
    const overTls = buildConnector({ ...cache, ...tls, allowH2 } as BuildConnector.BuildOptions);
    const overTlsH1 = buildConnector({
      ...cache,
      ...tls,
      allowH2: false,
    } as BuildConnector.BuildOptions);
    const deadline = (rest as UndiciAgent.Options).connectTimeout ?? 10_000;
    const useH2c = (rest as UndiciAgent.Options).h2Options?.useH2c ?? false;
    super({
      ...rest,
      allowH2,
      connect: (given, callback) => {
        const target = given as unknown as Target;
        let timer: NodeJS.Timeout | undefined;
        let called = false;
        const done: BuildConnector.Callback = (...result: BuildConnector.CallbackArgs) => {
          clearTimeout(timer);
          if (!called) {
            called = true;
            callback(...result);
          } else {
            // A connection that comes after the deadline is not wanted.
            result[1]?.destroy();
          }
        };
        const secure = target.protocol === 'https:';
        const port = target.port === '' ? (secure ? 443 : 80) : Number(target.port);
        const socket: Socket =
          target.socketPath === undefined
            ? connect({ host: target.hostname.replace(/^\[(.*)\]$/, '$1'), port, session: chosen })
            : connect({ path: target.socketPath, session: chosen });
        const startDeadline = (): void => {
          if (called || timer !== undefined) {
            return;
          }
          timer = setTimeout(() => {
            const error = new errors.ConnectTimeoutError(
              `Connect Timeout Error (attempted address: ${target.hostname}:${String(port)}, timeout: ${String(deadline)}ms)`,
            );
            socket.destroy(error);
            done(error, null);
          }, deadline);
          timer.unref();
        };
        if (deadline > 0) {
          // One deadline for the whole connection, through the session and
          // TLS, as undici's `connectTimeout` is for a connection of its own.
          // It starts once the session has joined the Tor network, which
          // may take far longer the first time; a connection that needs no
          // Tor starts it once it is open, for its TLS.
          if (chosen.started) {
            startDeadline();
          } else {
            void joined(chosen).then(startDeadline);
          }
        }
        socket.once('error', (error) => {
          done(error, null);
        });
        socket.once('connect', () => {
          if (deadline > 0) {
            startDeadline();
          }
          // undici's own connector runs TLS over the socket it is handed,
          // with the server name, ALPN and its session cache, as it would
          // over a socket of its own.
          const node = socket as unknown as NodeSocket;
          if (secure) {
            const over = target.allowH2 === false ? overTlsH1 : overTls;
            over({ ...given, httpSocket: node }, (...result: BuildConnector.CallbackArgs) => {
              // undici's connector calls back with the error alone.
              const made = result[1] as TLSSocket | null | undefined;
              if (made !== null && made !== undefined) {
                bridge(made, socket);
              }
              done(...result);
            });
            // undici's connector has made its TLS socket over `socket`; only
            // TLS ends `socket` from here on, as `bridge` sets out.
            socket.allowHalfOpen = true;
          } else {
            if (useH2c && target.allowH2 !== false) {
              (node as { alpnProtocol?: string }).alpnProtocol = 'h2';
            }
            done(null, node);
          }
        });
        // undici cancels a connection it no longer needs through the stream
        // returned here.
        return socket as unknown as NodeSocket;
      },
    });
    this.session = chosen;
    // Its pools carry no request once the session is closed.
    closeWith(chosen, this);
  }

  /**
   * Dispatches a request, as undici's `Agent` does. A handler of an
   * earlier release of undici, such as the one inside Node's own `fetch`
   * on Node.js 22 and 24, is adapted, and its requests use HTTP/1.1, which
   * such a handler expects.
   */
  override dispatch(
    options: UndiciDispatcher.DispatchOptions,
    handler: UndiciDispatcher.DispatchHandler,
  ): boolean {
    if (typeof (handler as { onRequestStart?: unknown } | null)?.onRequestStart === 'function') {
      return super.dispatch(options, handler);
    }
    const wrapper = Dispatcher1Wrapper as unknown as {
      wrapHandler: (given: unknown) => UndiciDispatcher.DispatchHandler;
    };
    return super.dispatch(
      { ...options, allowH2: false } as UndiciDispatcher.DispatchOptions,
      wrapper.wrapHandler(handler),
    );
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

/** Options of `fetch`: the standard `RequestInit`, and the session to fetch through. */
export interface FetchInit extends Omit<RequestInit, 'dispatcher'> {
  /** The session to fetch through, when no `dispatcher` is given. Default: `defaultSession`. */
  session?: Session;
  /**
   * The dispatcher to use, any of undici's, such as its `MockAgent` in a
   * test, or of the undici inside Node.js, which the standard
   * `RequestInit` names. Default: the session's.
   */
  dispatcher?: UndiciDispatcher | NonNullable<RequestInit['dispatcher']>;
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
  // The dispatcher is undici's, a release newer than the one inside Node.js
  // whose types `RequestInit` names; Node's `fetch` takes any dispatcher.
  const options: Record<string, unknown> = {
    ...rest,
    dispatcher: dispatcher ?? dispatcherFor(chosen),
  };
  return nodeFetch(input, options);
}
