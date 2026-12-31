/**
 * `underneath/http2`: HTTP/2 in the shape of `node:http2`, over this
 * package's connections.
 *
 * HTTP/2 and TLS are Node's own; only the connections are this package's.
 *
 * @packageDocumentation
 * @module underneath/http2
 */

import * as nodeHttp2 from 'node:http2';
import type { Duplex } from 'node:stream';
import { promisify } from 'node:util';

import { codedError } from './errors.ts';
import { connect as connectSocket, type Socket } from './net.ts';
import { refuseCreateConnection, withoutSession } from './options.ts';
import { type Served, serve } from './serve.ts';
import type { Session } from './session.ts';
import { runClear, runsHttp2, upgrade } from './secure.ts';
import type * as self from './http2.ts';

/**
 * Options of `connect`: those of `http2.connect`, and the session to
 * connect through. `createConnection` and `lookup` are not taken: every
 * connection is the session's, and the session looks up every name.
 */
export interface ClientSessionOptions extends Omit<
  nodeHttp2.SecureClientSessionOptions,
  'session' | 'createConnection' | 'lookup'
> {
  /**
   * The session to connect through, or a TLS session to resume. Default:
   * `defaultSession`.
   */
  session?: Session | Buffer;
}

/**
 * Opens an HTTP/2 session to `authority`, as `http2.connect` does, over a
 * connection through the session: with TLS and ALPN for `https:`, in the
 * clear for `http:`. `util.promisify(connect)` resolves with the session
 * once it is connected, as it does for `http2.connect`.
 *
 * @throws `ERR_INVALID_ARG_VALUE` for `createConnection`: every connection
 *   is the session's.
 */
export function connect(
  authority: string | URL,
  options?: ClientSessionOptions,
  listener?: (session: nodeHttp2.ClientHttp2Session, socket: Duplex) => void,
): nodeHttp2.ClientHttp2Session;
export function connect(
  authority: string | URL,
  listener?: (session: nodeHttp2.ClientHttp2Session, socket: Duplex) => void,
): nodeHttp2.ClientHttp2Session;
export function connect(
  authority: string | URL,
  second?: ClientSessionOptions | ((session: nodeHttp2.ClientHttp2Session, socket: Duplex) => void),
  third?: (session: nodeHttp2.ClientHttp2Session, socket: Duplex) => void,
): nodeHttp2.ClientHttp2Session {
  const given = typeof second === 'function' ? {} : second;
  const listener = typeof second === 'function' ? second : third;
  const [options, session] = withoutSession(given, true);
  refuseCreateConnection(options);
  const url = new URL(authority);
  // Node's own check, which it skips when given `createConnection`.
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw codedError(
      'ERR_HTTP2_UNSUPPORTED_PROTOCOL',
      `protocol "${url.protocol}" is unsupported.`,
    );
  }
  const secure = url.protocol === 'https:';
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  const port = url.port === '' ? (secure ? 443 : 80) : Number(url.port);
  const open = (): Socket =>
    connectSocket({ host, port, ...(session === undefined ? {} : { session }) });
  let transport: Duplex | undefined;
  const createConnection = (): Duplex => {
    transport = secure ? upgrade(open, { ...options, host, ALPNProtocols: ['h2'] }) : open();
    return transport;
  };
  const client = nodeHttp2.connect(authority, { ...options, createConnection });
  if (transport !== undefined) {
    if (secure) {
      runsHttp2(transport);
    } else {
      runClear(client, transport);
    }
    transports.set(client, { stream: transport, event: secure ? 'secureConnect' : 'connect' });
    if (listener !== undefined) {
      // Node's HTTP/2 runs over a stream that is not its own socket through
      // a wrapper that reports it connected at once, and emits `'connect'`
      // before the connection is made; the listener waits for it.
      const stream = transport;
      const event = secure ? 'secureConnect' : 'connect';
      const connected = (): void => {
        stream.off('close', closed);
        listener(client, stream);
      };
      const closed = (): void => {
        stream.off(event, connected);
      };
      stream.once(event, connected);
      stream.once('close', closed);
    }
  }
  return client;
}

/** The connection under each HTTP/2 session `connect` opened, and its event once made. */
const transports = new WeakMap<
  nodeHttp2.ClientHttp2Session,
  { stream: Duplex; event: 'connect' | 'secureConnect' }
>();

// `util.promisify(connect)` resolves once the connection is made, as Node's
// `http2.connect` has it, rather than taking the session for an error.
Object.defineProperty(connect, promisify.custom, {
  enumerable: false,
  value: (authority: string | URL, options?: ClientSessionOptions) =>
    new Promise<nodeHttp2.ClientHttp2Session>((resolve, reject) => {
      const client = connect(authority, options);
      const transport = transports.get(client);
      if (transport === undefined) {
        resolve(client);
        return;
      }
      const connected = (): void => {
        client.off('error', failed);
        resolve(client);
      };
      const failed = (error: Error): void => {
        transport.stream.off(transport.event, connected);
        reject(error);
      };
      transport.stream.once(transport.event, connected);
      client.once('error', failed);
    }),
});

/** Options of `createServer`: those of `http2.createServer`, and the session to listen through. */
export interface ServerOptions extends nodeHttp2.ServerOptions {
  /** The session the server listens through. Default: `defaultSession`. */
  session?: Session;
}

/** Options of `createSecureServer`: those of `http2.createSecureServer`, and the session to listen through. */
export interface SecureServerOptions extends nodeHttp2.SecureServerOptions {
  /** The session the server listens through. Default: `defaultSession`. */
  session?: Session;
}

/**
 * Creates Node's own HTTP/2 server in the clear, fed the connections of a
 * listener of this package.
 */
export function createServer(
  options?: ServerOptions,
  onRequest?: (
    request: nodeHttp2.Http2ServerRequest,
    response: nodeHttp2.Http2ServerResponse,
  ) => void,
): Served<nodeHttp2.Http2Server>;
export function createServer(
  onRequest?: (
    request: nodeHttp2.Http2ServerRequest,
    response: nodeHttp2.Http2ServerResponse,
  ) => void,
): Served<nodeHttp2.Http2Server>;
export function createServer(
  first?: ServerOptions | ((...args: never[]) => void),
  second?: (request: nodeHttp2.Http2ServerRequest, response: nodeHttp2.Http2ServerResponse) => void,
): Served<nodeHttp2.Http2Server> {
  const options = typeof first === 'function' ? undefined : first;
  const onRequest = (typeof first === 'function' ? first : second) as typeof second;
  const [rest, session] = withoutSession(options);
  return serve(
    onRequest === undefined
      ? nodeHttp2.createServer(rest ?? {})
      : nodeHttp2.createServer(rest ?? {}, onRequest),
    session,
  );
}

/**
 * Creates Node's own HTTP/2 server with TLS, fed the connections of a
 * listener of this package: `listen()` takes what this package's
 * `net.Server` takes, an onion address among them.
 */
export function createSecureServer(
  options?: SecureServerOptions,
  onRequest?: (
    request: nodeHttp2.Http2ServerRequest,
    response: nodeHttp2.Http2ServerResponse,
  ) => void,
): Served<nodeHttp2.Http2SecureServer>;
export function createSecureServer(
  onRequest?: (
    request: nodeHttp2.Http2ServerRequest,
    response: nodeHttp2.Http2ServerResponse,
  ) => void,
): Served<nodeHttp2.Http2SecureServer>;
export function createSecureServer(
  first?: SecureServerOptions | ((...args: never[]) => void),
  second?: (request: nodeHttp2.Http2ServerRequest, response: nodeHttp2.Http2ServerResponse) => void,
): Served<nodeHttp2.Http2SecureServer> {
  const options = typeof first === 'function' ? undefined : first;
  const onRequest = (typeof first === 'function' ? first : second) as typeof second;
  const [rest, session] = withoutSession(options);
  return serve(
    onRequest === undefined
      ? nodeHttp2.createSecureServer(rest ?? {})
      : nodeHttp2.createSecureServer(rest ?? {}, onRequest),
    session,
  );
}

/** Node's `http2.constants`, unchanged. */
export const constants: typeof nodeHttp2.constants = nodeHttp2.constants;

export {
  getDefaultSettings,
  getPackedSettings,
  getUnpackedSettings,
  sensitiveHeaders,
} from 'node:http2';

/** Node's own `http2.ClientHttp2Session`. */
export type ClientHttp2Session = nodeHttp2.ClientHttp2Session;
/** Node's own `http2.ClientHttp2Stream`. */
export type ClientHttp2Stream = nodeHttp2.ClientHttp2Stream;
/** Node's own `http2.ClientSessionRequestOptions`. */
export type ClientSessionRequestOptions = nodeHttp2.ClientSessionRequestOptions;
/** Node's own `http2.Http2SecureServer`. */
export type Http2SecureServer = nodeHttp2.Http2SecureServer;
/** Node's own `http2.Http2Server`. */
export type Http2Server = nodeHttp2.Http2Server;
/** Node's own `http2.Http2ServerRequest`. */
export type Http2ServerRequest = nodeHttp2.Http2ServerRequest;
/** Node's own `http2.Http2ServerResponse`. */
export type Http2ServerResponse = nodeHttp2.Http2ServerResponse;
/** Node's own `http2.Http2Session`. */
export type Http2Session = nodeHttp2.Http2Session;
/** Node's own `http2.Http2Stream`. */
export type Http2Stream = nodeHttp2.Http2Stream;
/** Node's own `http2.IncomingHttpHeaders`. */
export type IncomingHttpHeaders = nodeHttp2.IncomingHttpHeaders;
/** Node's own `http2.IncomingHttpStatusHeader`. */
export type IncomingHttpStatusHeader = nodeHttp2.IncomingHttpStatusHeader;
/** Node's own `http2.OutgoingHttpHeaders`. */
export type OutgoingHttpHeaders = nodeHttp2.OutgoingHttpHeaders;
/** Node's own `http2.ServerHttp2Session`. */
export type ServerHttp2Session = nodeHttp2.ServerHttp2Session;
/** Node's own `http2.ServerHttp2Stream`. */
export type ServerHttp2Stream = nodeHttp2.ServerHttp2Stream;
/** Node's own `http2.ServerStreamResponseOptions`. */
export type ServerStreamResponseOptions = nodeHttp2.ServerStreamResponseOptions;
/** Node's own `http2.Settings`. */
export type Settings = nodeHttp2.Settings;

/** The module's members, as its default export, in the way `node:http2` has one. */
export interface Http2Module {
  /** The same as {@link connect}. */
  connect: typeof connect;
  /** The same as {@link createServer}. */
  createServer: typeof createServer;
  /** The same as {@link createSecureServer}. */
  createSecureServer: typeof createSecureServer;
  /** Node's own `http2.constants`. */
  constants: typeof nodeHttp2.constants;
  /** Node's own `http2.getDefaultSettings`. */
  getDefaultSettings: typeof nodeHttp2.getDefaultSettings;
  /** Node's own `http2.getPackedSettings`. */
  getPackedSettings: typeof nodeHttp2.getPackedSettings;
  /** Node's own `http2.getUnpackedSettings`. */
  getUnpackedSettings: typeof nodeHttp2.getUnpackedSettings;
  /** Node's own `http2.sensitiveHeaders`. */
  sensitiveHeaders: typeof nodeHttp2.sensitiveHeaders;
}

/** The module, as `import http2 from 'underneath/http2'` gives it. */
const http2: Http2Module = {
  connect,
  createServer,
  createSecureServer,
  constants: nodeHttp2.constants,
  getDefaultSettings: nodeHttp2.getDefaultSettings,
  getPackedSettings: nodeHttp2.getPackedSettings,
  getUnpackedSettings: nodeHttp2.getUnpackedSettings,
  sensitiveHeaders: nodeHttp2.sensitiveHeaders,
};

// The default export is also a namespace of the module's types, as
// `node:http2`'s is, so `http2.ClientHttp2Session` names a type after `import http2 from`.
// The types are reached through `self`, since a name inside the namespace
// hides the module's own.
/* eslint-disable @typescript-eslint/no-namespace */
/** The module's types, under its default export, in the way `node:http2` has them. */
declare namespace http2 {
  /** The same as {@link self.ClientHttp2Session}. */
  export type ClientHttp2Session = self.ClientHttp2Session;
  /** The same as {@link self.ClientHttp2Stream}. */
  export type ClientHttp2Stream = self.ClientHttp2Stream;
  /** The same as {@link self.ClientSessionOptions}. */
  export type ClientSessionOptions = self.ClientSessionOptions;
  /** The same as {@link self.ClientSessionRequestOptions}. */
  export type ClientSessionRequestOptions = self.ClientSessionRequestOptions;
  /** The same as {@link self.Http2SecureServer}. */
  export type Http2SecureServer = self.Http2SecureServer;
  /** The same as {@link self.Http2Server}. */
  export type Http2Server = self.Http2Server;
  /** The same as {@link self.Http2ServerRequest}. */
  export type Http2ServerRequest = self.Http2ServerRequest;
  /** The same as {@link self.Http2ServerResponse}. */
  export type Http2ServerResponse = self.Http2ServerResponse;
  /** The same as {@link self.Http2Session}. */
  export type Http2Session = self.Http2Session;
  /** The same as {@link self.Http2Stream}. */
  export type Http2Stream = self.Http2Stream;
  /** The same as {@link self.IncomingHttpHeaders}. */
  export type IncomingHttpHeaders = self.IncomingHttpHeaders;
  /** The same as {@link self.IncomingHttpStatusHeader}. */
  export type IncomingHttpStatusHeader = self.IncomingHttpStatusHeader;
  /** The same as {@link self.OutgoingHttpHeaders}. */
  export type OutgoingHttpHeaders = self.OutgoingHttpHeaders;
  /** The same as {@link self.SecureServerOptions}. */
  export type SecureServerOptions = self.SecureServerOptions;
  /** The same as {@link self.ServerHttp2Session}. */
  export type ServerHttp2Session = self.ServerHttp2Session;
  /** The same as {@link self.ServerHttp2Stream}. */
  export type ServerHttp2Stream = self.ServerHttp2Stream;
  /** The same as {@link self.ServerOptions}. */
  export type ServerOptions = self.ServerOptions;
  /** The same as {@link self.ServerStreamResponseOptions}. */
  export type ServerStreamResponseOptions = self.ServerStreamResponseOptions;
  /** The same as {@link self.Settings}. */
  export type Settings = self.Settings;
}
/* eslint-enable @typescript-eslint/no-namespace */

export default http2;
