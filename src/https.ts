/**
 * `underneath/https`: HTTPS in the shape of `node:https`, over this
 * package's connections.
 *
 * HTTP and TLS are Node's own: certificates, ALPN and TLS session reuse
 * behave as in Node.js. `Agent` is an `https.Agent` whose connections go
 * through a session.
 *
 * @packageDocumentation
 * @module underneath/https
 */

import type * as nodeHttp from 'node:http';
import * as nodeHttps from 'node:https';
import type { Duplex } from 'node:stream';

import type { Socket } from './net.ts';
import {
  connectForAgent,
  handedBackTwice,
  refuseProxy,
  withAgent,
  withoutSession,
} from './options.ts';
import { type Served, serve } from './serve.ts';
import { closeWith, defaultSession, Session } from './session.ts';
import { upgrade } from './secure.ts';
import type * as self from './https.ts';

/** The cache of TLS sessions that every `https.Agent` keeps, by request key. */
interface SessionCache {
  _getSession(key: string): Buffer | undefined;
  _cacheSession(key: string, session: Buffer): void;
  _evictSession(key: string): void;
}

/** Options of `Agent`: those of `https.Agent`, and the session to connect through. */
export interface AgentOptions extends Omit<nodeHttps.AgentOptions, 'session'> {
  /**
   * The session the agent connects through, or, as in `https.Agent`, a TLS
   * session to resume, a `Buffer`, with the agent connecting through
   * `defaultSession`. Default: `defaultSession`.
   */
  session?: Session | Buffer;
}

/**
 * An `https.Agent` whose connections go through a session, with TLS run by
 * Node.js over each. Pass it as the `agent` of `https.request`, or of any
 * library that takes one.
 */
export class Agent extends nodeHttps.Agent {
  /** The session the agent connects through. */
  readonly session: Session;

  /**
   * Creates an agent that connects through `options.session`.
   *
   * @throws `ERR_INVALID_ARG_VALUE` for `proxyEnv`: the agent's connections
   *   are the session's, and a proxy's credentials would reach the server.
   */
  constructor(options: AgentOptions = {}) {
    // A `Buffer` is a TLS session, which stays in the options Node.js gives
    // each connection.
    const [rest, session] = withoutSession(options, true);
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
   * Opens a connection through the agent's session and runs TLS over it.
   * `https.Agent` calls it for each new socket, with the TLS options of the
   * request, the session to resume among them.
   */
  override createConnection(
    options: nodeHttps.RequestOptions,
    callback?: (error: Error | null, socket: Duplex) => void,
  ): Duplex {
    const host = options.hostname ?? options.host ?? 'localhost';
    const { socketPath } = options;
    const open = (): Socket =>
      connectForAgent(options, {
        ...(socketPath === undefined ? { host, port: options.port ?? 443 } : { path: socketPath }),
        session: this.session,
      });
    // The request's `session` here is a TLS session to resume; this
    // package's session is the agent's own.
    const tlsOptions = { ...options, host } as Record<string, unknown>;
    // `path` here is the request's, and `socketPath` was taken above.
    delete tlsOptions['path'];
    delete tlsOptions['socketPath'];
    if (tlsOptions['session'] instanceof Session) {
      delete tlsOptions['session'];
    }
    // TLS sessions are kept and offered as `https.Agent.createConnection`
    // does, which this method replaces: by the agent's key of the request,
    // in the agent's own cache.
    const cache = this as unknown as SessionCache;
    const key = tlsOptions['_agentKey'];
    if (typeof key === 'string' && tlsOptions['session'] === undefined) {
      const kept = cache._getSession(key);
      if (kept !== undefined) {
        tlsOptions['session'] = kept;
      }
    }
    const tlsSocket = upgrade(open, tlsOptions);
    if (typeof key === 'string') {
      tlsSocket.on('session', (session: Buffer) => {
        cache._cacheSession(key, session);
      });
      tlsSocket.once('close', (failed: boolean) => {
        if (failed) {
          cache._evictSession(key);
        }
      });
    }
    if (callback !== undefined) {
      const connected = (): void => {
        tlsSocket.off('error', failed);
        callback(null, tlsSocket);
      };
      const failed = (error: Error): void => {
        tlsSocket.off('secureConnect', connected);
        callback(error, tlsSocket);
      };
      tlsSocket.once('secureConnect', connected);
      tlsSocket.once('error', failed);
    }
    return tlsSocket;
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

function agentOf(session: Session, pooled: boolean): Agent {
  return pooled ? agentFor(session) : new Agent({ session, keepAlive: false });
}

/**
 * Options of `request` and `get`: those of `https.request`, and the session to
 * connect through. `createConnection` is not taken: every connection is
 * the session's, and `lookup`, `localAddress` and `family` are ignored.
 */
export interface RequestOptions extends Omit<
  nodeHttps.RequestOptions,
  'session' | 'createConnection'
> {
  /**
   * Ignored: the session looks up every name, through Tor or in its hosts.
   */
  lookup?: nodeHttps.RequestOptions['lookup'];
  /** Ignored: a connection through the session leaves from no address of this machine's choosing. */
  localAddress?: nodeHttps.RequestOptions['localAddress'];
  /** Ignored: the session chooses the address family. */
  family?: nodeHttps.RequestOptions['family'];

  /**
   * The session the request goes through, when no `agent` is given, or a
   * TLS session to resume. Default: `defaultSession`.
   */
  session?: Session | Buffer;
}

/**
 * Makes a request, as `https.request` does, through this package's agent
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
  return (nodeHttps.request as (...given: unknown[]) => nodeHttp.ClientRequest)(
    ...withAgent(args, agentOf, true),
  );
}

/** Makes a `GET` request and ends it, as `https.get` does, through this package's agent. */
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
  return (nodeHttps.get as (...given: unknown[]) => nodeHttp.ClientRequest)(
    ...withAgent(args, agentOf, true),
  );
}

/** Options of `createServer`: those of `https.createServer`, and the session to listen through. */
export interface ServerOptions extends nodeHttps.ServerOptions {
  /** The session the server listens through. Default: `defaultSession`. */
  session?: Session;
}

/**
 * Creates Node's own `https.Server`, fed the connections of a listener of
 * this package: `listen()` takes what this package's `net.Server` takes,
 * an onion address among them, and never listens on every interface.
 */
export function createServer(
  options?: ServerOptions,
  requestListener?: nodeHttp.RequestListener,
): Served<nodeHttps.Server>;
export function createServer(requestListener?: nodeHttp.RequestListener): Served<nodeHttps.Server>;
export function createServer(
  first?: ServerOptions | nodeHttp.RequestListener,
  second?: nodeHttp.RequestListener,
): Served<nodeHttps.Server> {
  const given = typeof first === 'function' ? {} : first;
  const listener = typeof first === 'function' ? first : second;
  const [options, session] = withoutSession(given);
  return serve(nodeHttps.createServer(options ?? {}, listener), session);
}

/** Node's own `https.Server`. */
export type Server = nodeHttps.Server;

/** The module's members, as its default export, in the way `node:https` has one. */
export interface HttpsModule {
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
}

/** The module, as `import https from 'underneath/https'` gives it. */
const https: HttpsModule = { Agent, globalAgent, agentFor, request, get, createServer };

// The default export is also a namespace of the module's types, as
// `node:https`'s is, so `https.Agent` names a type after `import https from`.
// The types are reached through `self`, since a name inside the namespace
// hides the module's own.
/* eslint-disable @typescript-eslint/no-namespace */
/** The module's types, under its default export, in the way `node:https` has them. */
declare namespace https {
  /** The same as {@link self.Agent}. */
  export type Agent = self.Agent;
  /** The same as {@link self.AgentOptions}. */
  export type AgentOptions = self.AgentOptions;
  /** The same as {@link self.RequestOptions}. */
  export type RequestOptions = self.RequestOptions;
  /** The same as {@link self.Server}. */
  export type Server = self.Server;
  /** The same as {@link self.ServerOptions}. */
  export type ServerOptions = self.ServerOptions;
}
/* eslint-enable @typescript-eslint/no-namespace */

export default https;
