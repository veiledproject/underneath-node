/**
 * What the modules do alike with the options they take: the package's
 * session taken out of Node's options, the agent of a request, and the
 * options that would take a connection around the session.
 *
 * @packageDocumentation
 */

import { invalidArgType, invalidArgValue, refuseHandleOptions } from './errors.ts';
import { connect, type NetConnectOpts, Socket } from './net.ts';
import { defaultSession, Session } from './session.ts';

/**
 * Removes this package's `session` from `options`, so Node.js never sees
 * it. Where `tlsSession` allows one, a TLS session, a `Buffer` of the same
 * name, is left in place.
 *
 * Any other value throws: a session this package cannot use, such as one
 * of another installed copy of it, would otherwise be lost without a word,
 * and the call would go through the default session instead. So do the
 * options that only a socket of Node's own can honour.
 */
export function withoutSession<T extends object>(
  options: T | undefined,
  tlsSession = false,
): [Omit<T, 'session'> | undefined, Session | undefined] {
  if (options === undefined) {
    return [undefined, undefined];
  }
  refuseHandleOptions(options);
  const { session, ...rest } = options as T & { session?: unknown };
  if (session instanceof Session) {
    return [rest, session];
  }
  if (session === undefined || (tlsSession && session instanceof Uint8Array)) {
    return [options, undefined];
  }
  throw invalidArgType(
    'options.session',
    tlsSession ? 'an instance of Session or Buffer' : 'an instance of Session',
    session,
  );
}

/**
 * Throws for a proxy, which Node.js runs in the agent's place for
 * `proxyEnv`: it would send the request to the server in a proxy's form,
 * with the proxy's credentials, over the session's connection.
 *
 * @internal
 */
export function refuseProxy(options: object | undefined): void {
  const proxyEnv = (options as { proxyEnv?: unknown } | undefined)?.proxyEnv;
  if (proxyEnv !== undefined && proxyEnv !== null) {
    throw invalidArgValue(
      'options.proxyEnv',
      proxyEnv,
      "is not supported: the agent's connections go through its session",
    );
  }
}

/**
 * Throws for a caller's `createConnection`, which Node.js would call in
 * place of the session's.
 *
 * @internal
 */
export function refuseCreateConnection(options: object | undefined): void {
  const given = (options as { createConnection?: unknown } | undefined)?.createConnection;
  if (given !== undefined) {
    throw invalidArgValue(
      'options.createConnection',
      given,
      "is not supported: every connection is the session's",
    );
  }
}

/**
 * Opens the connection of a request that Node's own HTTP client gives an
 * agent. A `blockList` or `onread` among the request's options fails the
 * request, as a connection that fails does: a request may have waited for
 * its turn, where nothing would catch an exception.
 *
 * @internal
 */
export function connectForAgent(request: object, options: NetConnectOpts): Socket {
  try {
    refuseHandleOptions(request);
  } catch (error) {
    // A moment later, as a connection that fails does: Node's agent opens
    // another at once in place of one that is destroyed already, for the
    // requests that wait, with the same options, and never stops.
    const socket = new Socket();
    process.nextTick(() => socket.destroy(error as Error));
    return socket;
  }
  return connect(options);
}

/**
 * Returns the arguments of a request with this package's agent in place,
 * unless the caller named an agent of its own. `agent: false`, which asks
 * Node.js for a connection outside any pool, gets an agent of the session
 * that keeps none. A `createConnection` of the caller's throws.
 *
 * @internal
 */
export function withAgent(
  args: unknown[],
  agentOf: (session: Session, pooled: boolean) => unknown,
  tlsSession = false,
): unknown[] {
  const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined;
  const [first, second] = args;
  const urlFirst = typeof first === 'string' || first instanceof URL;
  const given = ((urlFirst ? second : first) ?? {}) as { agent?: unknown; session?: unknown };
  const [options, session] = withoutSession(given, tlsSession);
  refuseCreateConnection(options);
  const rest = { ...options } as Record<string, unknown>;
  const chosen = session ?? defaultSession;
  // Node.js takes a `null` agent as no agent, and would use its own global
  // one: here it is the session's, as an absent agent is.
  if (rest['agent'] === undefined || rest['agent'] === null) {
    rest['agent'] = agentOf(chosen, true);
  } else if (rest['agent'] === false) {
    rest['agent'] = agentOf(chosen, false);
  }
  const out: unknown[] = urlFirst ? [first, rest] : [rest];
  if (callback !== undefined) {
    out.push(callback);
  }
  return out;
}

/**
 * Whether a connection handed back to `agent` is handed back a second time.
 * Node's HTTP client hands a kept connection back when its response ends
 * and again when its request emits 'finish', if the one comes in the
 * moment before the other; over this package's connections, whose writes
 * complete a moment later than a socket of Node's own, that moment comes.
 * The second hand-back would destroy a connection already free, or take
 * one that a new request now uses. A connection is handed back once its
 * request is destroyed, or with no request when it replaces a closed one;
 * so one already free, one carrying a request still under way, or one
 * handed back before for the same request, is handed back twice.
 *
 * @internal
 */
export function handedBackTwice(
  agent: { freeSockets: NodeJS.ReadOnlyDict<unknown[]>; getName(options?: object): string },
  socket: unknown,
  options: object | undefined,
): boolean {
  const message = (socket as { _httpMessage?: { destroyed?: boolean } | null })._httpMessage;
  if (message?.destroyed === false) {
    return true;
  }
  if (agent.freeSockets[agent.getName(options)]?.includes(socket) === true) {
    return true;
  }
  // Handed back already for the same request: the agent gave it to a
  // request that waited, which takes it on the next tick, so it is neither
  // free nor carrying a request under way yet.
  if (typeof socket === 'object' && socket !== null && message !== undefined && message !== null) {
    if (handedFor.get(socket) === message) {
      return true;
    }
    handedFor.set(socket, message);
  }
  return false;
}

/** The request each connection was last handed back for. */
const handedFor = new WeakMap<object, object>();
