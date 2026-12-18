/**
 * `underneath/http`: HTTP in the shape of `node:http`, over this package's
 * connections.
 *
 * HTTP itself is Node's own; only the connections are this package's.
 * `Agent` is an `http.Agent` whose connections go through a session, so
 * keep-alive pooling works as in Node.js, and every library that takes an
 * agent can use it.
 *
 * @packageDocumentation
 * @module underneath/http
 */

import * as nodeHttp from 'node:http';
import type { Duplex } from 'node:stream';

import { connect, type Socket } from './net.ts';
import { handedBackTwice, refuseProxy, withAgent, withoutSession } from './options.ts';
import { type Served, serve } from './serve.ts';

export type { Served, ServedListen, ServedListenOptions } from './serve.ts';
import { closeWith, defaultSession, type Session } from './session.ts';
import type * as self from './http.ts';

/** Options of `Agent`: those of `http.Agent`, and the session to connect through. */
export interface AgentOptions extends nodeHttp.AgentOptions {
  /** The session the agent connects through. Default: `defaultSession`. */
  session?: Session;
}

/**
 * An `http.Agent` whose connections go through a session. Pass it as the
 * `agent` of `http.request`, or of any library that takes one.
 *
 * @example
 * ```ts
 * import http from 'node:http';
 * import { Agent } from 'underneath/http';
 *
 * const agent = new Agent({ keepAlive: true });
 * http.get('http://example.com/', { agent }, (response) => response.resume());
 * ```
 */
export class Agent extends nodeHttp.Agent {
  /** The session the agent connects through. */
  readonly session: Session;

  /**
   * Creates an agent that connects through `options.session`.
   *
   * @throws `ERR_INVALID_ARG_VALUE` for `proxyEnv`: the agent's connections
   *   are the session's, and a proxy's credentials would reach the server.
   */
  constructor(options: AgentOptions = {}) {
    const [rest, session] = withoutSession(options);
    refuseProxy(rest);
    super(rest);
    this.session = session ?? defaultSession;
    // Its idle connections carry no request once the session is closed.
    closeWith(this.session, this);
  }

  /**
   * Emits an event of the agent, as `http.Agent` does, but drops a
   * `'free'` event for a connection already handed back, which Node's HTTP
   * client can emit twice over this package's connections.
   */
  // See `handedBackTwice` for the race.
  override emit(event: string | symbol, ...args: unknown[]): boolean {
    if (event === 'free' && handedBackTwice(this, args[0], args[1] as object | undefined)) {
      return false;
    }
    return super.emit(event, ...args);
  }

  /**
   * Opens a connection through the agent's session. `http.Agent` calls it
   * for each new socket.
   */
  override createConnection(
    options: nodeHttp.ClientRequestArgs,
    callback?: (error: Error | null, socket: Duplex) => void,
  ): Duplex {
    // Node's agent gives a Unix socket's or a pipe's path as `socketPath`;
    // `path` is the request's.
    const { socketPath } = options;
    const socket: Socket = connect({
      ...(socketPath === undefined
        ? { host: options.hostname ?? options.host ?? 'localhost', port: options.port ?? 80 }
        : { path: socketPath }),
      session: this.session,
    });
    // `http.Agent` sets its own timeout on a socket only where it differs
    // from the one the socket was made with, as `net.createConnection` does.
    if (options.timeout !== undefined) {
      socket.setTimeout(options.timeout);
    }
    if (callback !== undefined) {
      const connected = (): void => {
        socket.off('error', failed);
        callback(null, socket);
      };
      const failed = (error: Error): void => {
        socket.off('connect', connected);
        callback(error, socket);
      };
      socket.once('connect', connected);
      socket.once('error', failed);
    }
    return socket;
  }
}

const agents = new WeakMap<Session, Agent>();

/**
 * Returns the class of the agents of `session`: Node's `request` makes one
 * with `new globalAgent.constructor()` for a request with `agent: false`,
 * which, once `useForDefaults()` has set the global agent, has to connect
 * through the same session, not the default one.
 */
function agentClassOf(session: Session): typeof Agent {
  return class SessionAgent extends Agent {
    constructor(options: AgentOptions = {}) {
      super(options.session === undefined ? { ...options, session } : options);
    }
  };
}

/** Returns the agent of `session` that `request` and `get` use by default. */
export function agentFor(session: Session): Agent {
  let agent = agents.get(session);
  if (agent === undefined) {
    // As Node's own global agent: idle sockets are closed after 5 s.
    const SessionAgent = agentClassOf(session);
    agent = new SessionAgent({ keepAlive: true, timeout: 5000 });
    agents.set(session, agent);
  }
  return agent;
}

/** The agent `request` and `get` use when a call names no agent and no session. */
export const globalAgent: Agent = agentFor(defaultSession);

/**
 * Options of `request` and `get`: those of `http.request`, and the session to
 * connect through. `createConnection` is not taken: every connection is
 * the session's, and `lookup`, `localAddress` and `family` are ignored.
 */
export interface RequestOptions extends Omit<nodeHttp.RequestOptions, 'createConnection'> {
  /**
   * Ignored: the session looks up every name, through Tor or in its hosts.
   */
  lookup?: nodeHttp.RequestOptions['lookup'];
  /** Ignored: a connection through the session leaves from no address of this machine's choosing. */
  localAddress?: nodeHttp.RequestOptions['localAddress'];
  /** Ignored: the session chooses the address family. */
  family?: nodeHttp.RequestOptions['family'];

  /** The session the request goes through, when no `agent` is given. Default: `defaultSession`. */
  session?: Session;
}

function agentOf(session: Session, pooled: boolean): Agent {
  return pooled ? agentFor(session) : new Agent({ session, keepAlive: false });
}

/**
 * Makes a request, as `http.request` does, through this package's agent
 * unless `options.agent` names another.
 *
 * @throws `ERR_INVALID_ARG_VALUE` for `createConnection`: every connection
 *   is the session's.
 */
export function request(
  url: string | URL,
  options?: RequestOptions,
  callback?: (response: nodeHttp.IncomingMessage) => void,
): nodeHttp.ClientRequest;
export function request(
  options: RequestOptions | string | URL,
  callback?: (response: nodeHttp.IncomingMessage) => void,
): nodeHttp.ClientRequest;
export function request(...args: unknown[]): nodeHttp.ClientRequest {
  return (nodeHttp.request as (...given: unknown[]) => nodeHttp.ClientRequest)(
    ...withAgent(args, agentOf),
  );
}

/** Makes a `GET` request and ends it, as `http.get` does, through this package's agent. */
export function get(
  url: string | URL,
  options?: RequestOptions,
  callback?: (response: nodeHttp.IncomingMessage) => void,
): nodeHttp.ClientRequest;
export function get(
  options: RequestOptions | string | URL,
  callback?: (response: nodeHttp.IncomingMessage) => void,
): nodeHttp.ClientRequest;
export function get(...args: unknown[]): nodeHttp.ClientRequest {
  return (nodeHttp.get as (...given: unknown[]) => nodeHttp.ClientRequest)(
    ...withAgent(args, agentOf),
  );
}

/** Options of `createServer`: those of `http.createServer`, and the session to listen through. */
export interface ServerOptions extends nodeHttp.ServerOptions {
  /** The session the server listens through. Default: `defaultSession`. */
  session?: Session;
}

/**
 * Creates Node's own `http.Server`, fed the connections of a listener of
 * this package: `listen()` takes what this package's `net.Server` takes,
 * an onion address among them, and never listens on every interface.
 */
export function createServer(
  options?: ServerOptions,
  requestListener?: nodeHttp.RequestListener,
): Served<nodeHttp.Server>;
export function createServer(requestListener?: nodeHttp.RequestListener): Served<nodeHttp.Server>;
export function createServer(
  first?: ServerOptions | nodeHttp.RequestListener,
  second?: nodeHttp.RequestListener,
): Served<nodeHttp.Server> {
  const given = typeof first === 'function' ? {} : first;
  const listener = typeof first === 'function' ? first : second;
  const [options, session] = withoutSession(given);
  return serve(nodeHttp.createServer(options ?? {}, listener), session);
}

export {
  maxHeaderSize,
  METHODS,
  setMaxIdleHTTPParsers,
  STATUS_CODES,
  validateHeaderName,
  validateHeaderValue,
} from 'node:http';

/** Node's own `http.ClientRequest`. */
export type ClientRequest = nodeHttp.ClientRequest;
/** Node's own `http.IncomingHttpHeaders`. */
export type IncomingHttpHeaders = nodeHttp.IncomingHttpHeaders;
/** Node's own `http.IncomingMessage`. */
export type IncomingMessage = nodeHttp.IncomingMessage;
/** Node's own `http.OutgoingHttpHeader`. */
export type OutgoingHttpHeader = nodeHttp.OutgoingHttpHeader;
/** Node's own `http.OutgoingHttpHeaders`. */
export type OutgoingHttpHeaders = nodeHttp.OutgoingHttpHeaders;
/** Node's own `http.OutgoingMessage`. */
export type OutgoingMessage = nodeHttp.OutgoingMessage;
/** Node's own `http.RequestListener`. */
export type RequestListener = nodeHttp.RequestListener;
/** Node's own `http.Server`. */
export type Server = nodeHttp.Server;
/** Node's own `http.ServerResponse`. */
export type ServerResponse = nodeHttp.ServerResponse;

/** The module's members, as its default export, in the way `node:http` has one. */
export interface HttpModule {
  /** The same as {@link Agent}. */
  Agent: typeof Agent;
  /** The same as {@link globalAgent}. */
  globalAgent: typeof globalAgent;
  /** The same as {@link agentFor}. */
  agentFor: typeof agentFor;
  /** The same as {@link request}. */
  request: typeof request;
  /** The same as {@link get}. */
  get: typeof get;
  /** The same as {@link createServer}. */
  createServer: typeof createServer;
  /** Node's own `http.METHODS`. */
  METHODS: typeof nodeHttp.METHODS;
  /** Node's own `http.STATUS_CODES`. */
  STATUS_CODES: typeof nodeHttp.STATUS_CODES;
  /** Node's own `http.validateHeaderName`. */
  validateHeaderName: typeof nodeHttp.validateHeaderName;
  /** Node's own `http.validateHeaderValue`. */
  validateHeaderValue: typeof nodeHttp.validateHeaderValue;
  /** Node's own `http.maxHeaderSize`. */
  maxHeaderSize: typeof nodeHttp.maxHeaderSize;
  /** Node's own `http.setMaxIdleHTTPParsers`. */
  setMaxIdleHTTPParsers: typeof nodeHttp.setMaxIdleHTTPParsers;
}

/** The module, as `import http from 'underneath/http'` gives it. */
const http: HttpModule = {
  Agent,
  globalAgent,
  agentFor,
  request,
  get,
  createServer,
  METHODS: nodeHttp.METHODS,
  STATUS_CODES: nodeHttp.STATUS_CODES,
  validateHeaderName: nodeHttp.validateHeaderName,
  validateHeaderValue: nodeHttp.validateHeaderValue,
  maxHeaderSize: nodeHttp.maxHeaderSize,
  setMaxIdleHTTPParsers: nodeHttp.setMaxIdleHTTPParsers,
};

// The default export is also a namespace of the module's types, as
// `node:http`'s is, so `http.Agent` names a type after `import http from`.
// The types are reached through `self`, since a name inside the namespace
// hides the module's own.
/* eslint-disable @typescript-eslint/no-namespace */
/** The module's types, under its default export, in the way `node:http` has them. */
declare namespace http {
  /** The same as {@link self.Agent}. */
  export type Agent = self.Agent;
  /** The same as {@link self.AgentOptions}. */
  export type AgentOptions = self.AgentOptions;
  /** The same as {@link self.ClientRequest}. */
  export type ClientRequest = self.ClientRequest;
  /** The same as {@link self.IncomingHttpHeaders}. */
  export type IncomingHttpHeaders = self.IncomingHttpHeaders;
  /** The same as {@link self.IncomingMessage}. */
  export type IncomingMessage = self.IncomingMessage;
  /** The same as {@link self.OutgoingHttpHeader}. */
  export type OutgoingHttpHeader = self.OutgoingHttpHeader;
  /** The same as {@link self.OutgoingHttpHeaders}. */
  export type OutgoingHttpHeaders = self.OutgoingHttpHeaders;
  /** The same as {@link self.OutgoingMessage}. */
  export type OutgoingMessage = self.OutgoingMessage;
  /** The same as {@link self.RequestListener}. */
  export type RequestListener = self.RequestListener;
  /** The same as {@link self.RequestOptions}. */
  export type RequestOptions = self.RequestOptions;
  /** The same as {@link self.Served}. */
  export type Served<T> = self.Served<T>;
  /** The same as {@link self.ServedListen}. */
  export type ServedListen = self.ServedListen;
  /** The same as {@link self.ServedListenOptions}. */
  export type ServedListenOptions = self.ServedListenOptions;
  /** The same as {@link self.Server}. */
  export type Server = self.Server;
  /** The same as {@link self.ServerOptions}. */
  export type ServerOptions = self.ServerOptions;
  /** The same as {@link self.ServerResponse}. */
  export type ServerResponse = self.ServerResponse;
}
/* eslint-enable @typescript-eslint/no-namespace */

export default http;
