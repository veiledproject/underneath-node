/**
 * `underneath/tls`: TLS in the shape of `node:tls`, over this package's
 * connections.
 *
 * TLS itself is Node's own: certificates, ALPN, session reuse and every
 * option of `tls.connect` behave as in Node.js. Only the connection under
 * it is this package's, so it is anonymous by default.
 *
 * @packageDocumentation
 * @module underneath/tls
 */

import * as nodeTls from 'node:tls';

import { connect as connectSocket } from './net.ts';
import { withoutSession } from './options.ts';
import { upgrade } from './secure.ts';
import { type Served, serve } from './serve.ts';
import type { Session } from './session.ts';
import type * as self from './tls.ts';

/**
 * Options of `connect`: those of `tls.connect`, and the session to connect
 * through. `socket` and `lookup` are not taken: the connection is the
 * session's, and the session looks up every name.
 */
export interface ConnectionOptions extends Omit<
  nodeTls.ConnectionOptions,
  'socket' | 'session' | 'lookup'
> {
  /**
   * The session to connect through, or a TLS session to resume, as
   * `tls.connect` takes one. Default: `defaultSession`, no resumption.
   */
  session?: Session | Buffer;
  /** Destroys the socket when aborted. */
  signal?: AbortSignal;
  /**
   * Sends the first message of the handshake with the request to connect,
   * as `early` of `net.connect` in `underneath/net` does, which saves about
   * one round trip through Tor. It is safe for any server: nothing the
   * application writes is sent before the server has answered. Default:
   * `false`.
   */
  early?: boolean;
}

/**
 * Opens a connection through the session and runs TLS over it, as
 * `tls.connect` does, and returns the `TLSSocket` at once; it emits
 * `'secureConnect'` once the handshake is done.
 *
 * The server name for SNI and the certificate check is the host, unless
 * it is an address or `servername` says otherwise. `path`, or a path in
 * place of the port, connects to a Unix socket or named pipe instead.
 *
 * @example
 * ```ts
 * import { connect } from 'underneath/tls';
 *
 * const socket = connect({ host: 'example.com', port: 443 }, () => {
 *   console.log(socket.getPeerCertificate().subject);
 *   socket.end();
 * });
 * ```
 */
export function connect(
  options: ConnectionOptions,
  secureConnectListener?: () => void,
): nodeTls.TLSSocket;
export function connect(
  port: number,
  host?: string,
  options?: ConnectionOptions,
  secureConnectListener?: () => void,
): nodeTls.TLSSocket;
export function connect(
  port: number,
  options?: ConnectionOptions,
  secureConnectListener?: () => void,
): nodeTls.TLSSocket;
export function connect(
  path: string,
  options?: ConnectionOptions,
  secureConnectListener?: () => void,
): nodeTls.TLSSocket;
export function connect(...args: unknown[]): nodeTls.TLSSocket {
  const listener = typeof args.at(-1) === 'function' ? (args.pop() as () => void) : undefined;
  let given: ConnectionOptions;
  if (typeof args[0] === 'string' && !/^\d+$/.test(args[0])) {
    const [path, more] = args as [string, ConnectionOptions | undefined];
    given = { ...more, path };
  } else if (typeof args[0] === 'number' || typeof args[0] === 'string') {
    const [port, second, third] = args as [number | string, unknown, unknown];
    const host = typeof second === 'string' ? second : undefined;
    const more = (typeof second === 'object' ? second : third) as ConnectionOptions | undefined;
    given = { ...more, port: Number(port), ...(host === undefined ? {} : { host }) };
  } else {
    given = args[0] ?? {};
  }
  const [options, session] = withoutSession(given, true);
  const { early, ...rest } = options ?? {};
  const host = rest.host ?? 'localhost';
  const { path } = rest;
  return upgrade(
    () =>
      connectSocket({
        ...(path === undefined
          ? { host, port: rest.port ?? 443, ...(early === undefined ? {} : { early }) }
          : { path }),
        ...(session === undefined ? {} : { session }),
        ...(rest.signal === undefined ? {} : { signal: rest.signal }),
      }),
    { ...rest, host },
    listener,
  );
}

/** Options of `createServer`: those of `tls.createServer`, and the session to listen through. */
export interface TlsOptions extends nodeTls.TlsOptions {
  /** The session the server listens through. Default: `defaultSession`. */
  session?: Session;
}

/**
 * Creates a TLS server, Node's own `tls.Server`, that takes its connections
 * from a listener of this package: `listen()` takes what this package's
 * `net.Server` takes, an onion address among them, and never listens on
 * every interface.
 */
export function createServer(
  options?: TlsOptions,
  secureConnectionListener?: (socket: nodeTls.TLSSocket) => void,
): Served<nodeTls.Server>;
export function createServer(
  secureConnectionListener?: (socket: nodeTls.TLSSocket) => void,
): Served<nodeTls.Server>;
export function createServer(
  first?: TlsOptions | ((socket: nodeTls.TLSSocket) => void),
  second?: (socket: nodeTls.TLSSocket) => void,
): Served<nodeTls.Server> {
  const given = typeof first === 'function' ? {} : first;
  const listener = typeof first === 'function' ? first : second;
  const [options, session] = withoutSession(given);
  return serve(nodeTls.createServer(options ?? {}, listener), session);
}

export {
  checkServerIdentity,
  CLIENT_RENEG_LIMIT,
  CLIENT_RENEG_WINDOW,
  createSecureContext,
  DEFAULT_CIPHERS,
  DEFAULT_ECDH_CURVE,
  DEFAULT_MAX_VERSION,
  DEFAULT_MIN_VERSION,
  getCACertificates,
  getCiphers,
  rootCertificates,
} from 'node:tls';

/** Node's own `tls.Certificate`. */
export type Certificate = nodeTls.Certificate;
/** Node's own `tls.CipherNameAndProtocol`. */
export type CipherNameAndProtocol = nodeTls.CipherNameAndProtocol;
/** Node's own `tls.CommonConnectionOptions`. */
export type CommonConnectionOptions = nodeTls.CommonConnectionOptions;
/** Node's own `tls.DetailedPeerCertificate`. */
export type DetailedPeerCertificate = nodeTls.DetailedPeerCertificate;
/** Node's own `tls.EphemeralKeyInfo`. */
export type EphemeralKeyInfo = nodeTls.EphemeralKeyInfo;
/** Node's own `tls.KeyObject`. */
export type KeyObject = nodeTls.KeyObject;
/** Node's own `tls.PeerCertificate`. */
export type PeerCertificate = nodeTls.PeerCertificate;
/** Node's own `tls.PxfObject`. */
export type PxfObject = nodeTls.PxfObject;
/** Node's own `tls.SecureContext`. */
export type SecureContext = nodeTls.SecureContext;
/** Node's own `tls.SecureContextOptions`. */
export type SecureContextOptions = nodeTls.SecureContextOptions;
/** Node's own `tls.SecureVersion`. */
export type SecureVersion = nodeTls.SecureVersion;
/** Node's own `tls.Server`. */
export type Server = nodeTls.Server;
/** Node's own `tls.TLSSocket`. */
export type TLSSocket = nodeTls.TLSSocket;
/** Node's own `tls.TLSSocketOptions`. */
export type TLSSocketOptions = nodeTls.TLSSocketOptions;

/** The module's members, as its default export, in the way `node:tls` has one. */
export interface TlsModule {
  /** The same as {@link connect}. */
  connect: typeof connect;
  /** The same as {@link createServer}. */
  createServer: typeof createServer;
  /** Node's own `tls.checkServerIdentity`. */
  checkServerIdentity: typeof nodeTls.checkServerIdentity;
  /** Node's own `tls.createSecureContext`. */
  createSecureContext: typeof nodeTls.createSecureContext;
  /** Node's own `tls.getCiphers`. */
  getCiphers: typeof nodeTls.getCiphers;
  /** Node's own `tls.getCACertificates`. */
  getCACertificates: typeof nodeTls.getCACertificates;
  /** Node's own `tls.CLIENT_RENEG_LIMIT`. */
  CLIENT_RENEG_LIMIT: typeof nodeTls.CLIENT_RENEG_LIMIT;
  /** Node's own `tls.CLIENT_RENEG_WINDOW`. */
  CLIENT_RENEG_WINDOW: typeof nodeTls.CLIENT_RENEG_WINDOW;
  /** Node's own `tls.DEFAULT_ECDH_CURVE`. */
  DEFAULT_ECDH_CURVE: typeof nodeTls.DEFAULT_ECDH_CURVE;
  /** Node's own `tls.rootCertificates`. */
  rootCertificates: typeof nodeTls.rootCertificates;
  /** Node's own `tls.DEFAULT_CIPHERS`. */
  DEFAULT_CIPHERS: typeof nodeTls.DEFAULT_CIPHERS;
  /** Node's own `tls.DEFAULT_MAX_VERSION`. */
  DEFAULT_MAX_VERSION: typeof nodeTls.DEFAULT_MAX_VERSION;
  /** Node's own `tls.DEFAULT_MIN_VERSION`. */
  DEFAULT_MIN_VERSION: typeof nodeTls.DEFAULT_MIN_VERSION;
}

/** The module, as `import tls from 'underneath/tls'` gives it. */
const tls: TlsModule = {
  connect,
  createServer,
  checkServerIdentity: nodeTls.checkServerIdentity,
  createSecureContext: nodeTls.createSecureContext,
  getCiphers: nodeTls.getCiphers,
  getCACertificates: nodeTls.getCACertificates,
  CLIENT_RENEG_LIMIT: nodeTls.CLIENT_RENEG_LIMIT,
  CLIENT_RENEG_WINDOW: nodeTls.CLIENT_RENEG_WINDOW,
  DEFAULT_ECDH_CURVE: nodeTls.DEFAULT_ECDH_CURVE,
  rootCertificates: nodeTls.rootCertificates,
  DEFAULT_CIPHERS: nodeTls.DEFAULT_CIPHERS,
  DEFAULT_MAX_VERSION: nodeTls.DEFAULT_MAX_VERSION,
  DEFAULT_MIN_VERSION: nodeTls.DEFAULT_MIN_VERSION,
};

// The default export is also a namespace of the module's types, as
// `node:tls`'s is, so `tls.Certificate` names a type after `import tls from`.
// The types are reached through `self`, since a name inside the namespace
// hides the module's own.
/* eslint-disable @typescript-eslint/no-namespace */
/** The module's types, under its default export, in the way `node:tls` has them. */
declare namespace tls {
  /** The same as {@link self.Certificate}. */
  export type Certificate = self.Certificate;
  /** The same as {@link self.CipherNameAndProtocol}. */
  export type CipherNameAndProtocol = self.CipherNameAndProtocol;
  /** The same as {@link self.CommonConnectionOptions}. */
  export type CommonConnectionOptions = self.CommonConnectionOptions;
  /** The same as {@link self.ConnectionOptions}. */
  export type ConnectionOptions = self.ConnectionOptions;
  /** The same as {@link self.DetailedPeerCertificate}. */
  export type DetailedPeerCertificate = self.DetailedPeerCertificate;
  /** The same as {@link self.EphemeralKeyInfo}. */
  export type EphemeralKeyInfo = self.EphemeralKeyInfo;
  /** The same as {@link self.KeyObject}. */
  export type KeyObject = self.KeyObject;
  /** The same as {@link self.PeerCertificate}. */
  export type PeerCertificate = self.PeerCertificate;
  /** The same as {@link self.PxfObject}. */
  export type PxfObject = self.PxfObject;
  /** The same as {@link self.SecureContext}. */
  export type SecureContext = self.SecureContext;
  /** The same as {@link self.SecureContextOptions}. */
  export type SecureContextOptions = self.SecureContextOptions;
  /** The same as {@link self.SecureVersion}. */
  export type SecureVersion = self.SecureVersion;
  /** The same as {@link self.Server}. */
  export type Server = self.Server;
  /** The same as {@link self.TlsOptions}. */
  export type TlsOptions = self.TlsOptions;
  /** The same as {@link self.TLSSocket}. */
  export type TLSSocket = self.TLSSocket;
  /** The same as {@link self.TLSSocketOptions}. */
  export type TLSSocketOptions = self.TLSSocketOptions;
}
/* eslint-enable @typescript-eslint/no-namespace */

export default tls;
