/**
 * Puts a server of Node's own (`http.Server`, `https.Server`, `tls.Server`,
 * an HTTP/2 server) behind a listener of this package, so that it serves
 * the connections the listener accepts and never listens itself.
 *
 * @packageDocumentation
 */

import { Server as HttpServer, STATUS_CODES } from 'node:http';
import type { Http2Session } from 'node:http2';
import { Server as HttpsServer } from 'node:https';
import type { Server as NodeServer, Socket as NodeSocket } from 'node:net';
import type { Duplex } from 'node:stream';
import { Server as TlsServer, type TLSSocket } from 'node:tls';

import { invalidArgValue } from './errors.ts';
import { type ClientPublicKey } from './onion.ts';
import { createServer, type ListenOptions, type OnionControls, type Server } from './net.ts';
import { bridge, rawOf, runClear } from './secure.ts';
import type { Session } from './session.ts';

/**
 * The `listen` of a server that this package puts behind its own listener:
 * the forms of Node's `server.listen()`, but for the one that takes a
 * handle, with the options of this package's `net.Server`, an onion address
 * among them.
 */
export interface ServedListen {
  /** Listens on `port` of `hostname`, a private address of this machine. Default: `localhost`. */
  listen(port?: number, hostname?: string, backlog?: number, listeningListener?: () => void): this;
  /** Listens on `port` of `hostname`, a private address of this machine. Default: `localhost`. */
  listen(port?: number, hostname?: string, listeningListener?: () => void): this;
  /** Listens on `port` of `localhost`. */
  listen(port?: number, backlog?: number, listeningListener?: () => void): this;
  /** Listens on `port` of `localhost`. */
  listen(port?: number, listeningListener?: () => void): this;
  /** Listens on a Unix socket or a named pipe. */
  listen(path: string, backlog?: number, listeningListener?: () => void): this;
  /** Listens on a Unix socket or a named pipe. */
  listen(path: string, listeningListener?: () => void): this;
  /** Listens where `options` says, an onion address among the choices. */
  listen(options: ServedListenOptions, listeningListener?: () => void): this;
}

/**
 * The options of `listen()`: those of this package's `net.Server`, each of
 * which may also be `undefined`, as in Node's own `ListenOptions`, so the
 * server can be passed where Node's type is taken.
 */
export type ServedListenOptions = { [K in keyof ListenOptions]?: ListenOptions[K] | undefined };

/**
 * A server of Node's own that takes its connections from a listener of this
 * package: Node's type with this package's `listen` and the controls of an
 * onion address. It can be passed wherever Node's type is taken.
 */
export type Served<T> = Omit<T, 'listen'> & OnionControls & ServedListen;

// The keys of this package's `ListenOptions`, which the compiler holds to
// the type, and those of Node's own that it does not name. Any other is a
// mistake, such as a misspelt `onion`, which would otherwise listen on
// `localhost` without a word.
const OWN_KEYS = {
  port: true,
  host: true,
  path: true,
  admit: true,
  backlog: true,
  signal: true,
  onion: true,
} as const satisfies Record<keyof ListenOptions, true>;
const LISTEN_KEYS = new Set([
  ...Object.keys(OWN_KEYS),
  'exclusive',
  'readableAll',
  'writableAll',
  'ipv6Only',
  'reusePort',
]);

/** Throws for an options object of `listen()` with a key it does not take. */
function checkListenOptions(given: unknown): void {
  if (typeof given !== 'object' || given === null) {
    return;
  }
  // A handle, which this package's listener refuses itself.
  if ('fd' in given || '_handle' in given) {
    return;
  }
  const unknown = Object.keys(given).find((key) => !LISTEN_KEYS.has(key));
  if (unknown !== undefined) {
    throw invalidArgValue('options', given, `has an unknown option '${unknown}'`);
  }
}

/** The status of the answer Node's HTTP server gives a client error of each code. */
const CLIENT_ERROR_STATUS: Record<string, number> = {
  HPE_HEADER_OVERFLOW: 431,
  HPE_CHUNK_EXTENSIONS_OVERFLOW: 413,
  ERR_HTTP_REQUEST_TIMEOUT: 408,
};

/**
 * Answers a client error as Node's HTTP server does when nothing listens
 * for `'clientError'`, but sends the answer before closing the connection.
 * Node's own writes the answer and destroys the socket at once, which
 * works where the write leaves at once, as it does on Node's own socket;
 * a write to a connection of this package leaves a moment later, and the
 * destroy would drop it, so that a client, such as one that speaks TLS to
 * a plain server, never hears why.
 */
function answerClientError(error: Error & { code?: string }, socket: NodeSocket): void {
  const message = (socket as { _httpMessage?: { _headerSent?: boolean } | null })._httpMessage;
  if (!socket.writable || message?._headerSent === true) {
    socket.destroy(error);
    return;
  }
  const status = CLIENT_ERROR_STATUS[error.code ?? ''] ?? 400;
  socket.once('finish', () => socket.destroy(error));
  socket.end(
    `HTTP/1.1 ${String(status)} ${STATUS_CODES[status] ?? ''}\r\nConnection: close\r\n\r\n`,
    'ascii',
  );
}

/**
 * Makes `server` take its connections from a listener of this package:
 * `listen`, `close`, `address`, `listening`, `ref`, `unref`,
 * `getConnections`, `maxConnections`, `setPublished`, `setClientAuth` and
 * `Symbol.asyncDispose` act on that listener, and each connection it
 * accepts goes to `server` as Node's own listener would hand it over,
 * with the server's `highWaterMark`. An HTTP or HTTPS server with no
 * listener of `'clientError'` answers a client error as Node's own does,
 * and sends the answer before it closes the connection.
 *
 * Only this one instance changes; Node's classes and modules do not.
 */
export function serve<T extends NodeServer>(server: T, session: Session | undefined): Served<T> {
  // Node's servers set these from their options, and HTTP's own server
  // allows half-open connections, so that it can answer a client that has
  // ended its side. `highWaterMark` is that of each connection, and so of
  // each request and response of an HTTP server.
  const { allowHalfOpen, pauseOnConnect, highWaterMark } = server as {
    allowHalfOpen?: boolean;
    pauseOnConnect?: boolean;
    highWaterMark?: number;
  };
  const secure = server instanceof TlsServer;
  const listener: Server = createServer({
    ...(session === undefined ? {} : { session }),
    ...(allowHalfOpen === undefined ? {} : { allowHalfOpen }),
    ...(pauseOnConnect === undefined ? {} : { pauseOnConnect }),
    ...(highWaterMark === undefined ? {} : { highWaterMark }),
  });
  // The connection the server is handed, while it takes it.
  let taking: Duplex | undefined;
  listener.on('connection', (socket) => {
    taking = socket;
    server.emit('connection', socket);
    taking = undefined;
    if (secure) {
      // Node's TLS server has made its TLS socket over `socket`, with the
      // server's `allowHalfOpen`; from here on only TLS ends `socket`, as
      // `bridge` sets out, before the handshake has even finished.
      socket.allowHalfOpen = true;
    }
  });
  listener.on('listening', () => {
    server.emit('listening');
  });
  listener.on('error', (error) => {
    server.emit('error', error);
  });
  listener.on('drop', (data) => {
    server.emit('drop', data);
  });
  listener.on('close', () => {
    server.emit('close');
  });
  // A TLS socket of a secure server reports the addresses of the
  // connection under it, as it does over Node's own socket.
  server.prependListener('secureConnection', (tls: TLSSocket) => {
    const raw = rawOf(tls);
    if (raw !== undefined) {
      bridge(tls, raw);
    }
  });
  // A TLS socket whose handshake failed never reaches `'secureConnection'`;
  // Node's TLS destroys it, and the connection under it closes with it.
  server.on('tlsClientError', (_error: Error, tls: TLSSocket) => {
    rawOf(tls)?.destroy();
  });
  // An HTTP/2 server's sessions, which its own close() closes.
  const sessions = new Set<Http2Session>();
  server.on('session', (opened: Http2Session) => {
    // An HTTP/2 server in the clear makes its session as it takes the
    // connection.
    if (!secure && taking !== undefined) {
      runClear(opened, taking);
    }
    sessions.add(opened);
    opened.once('close', () => sessions.delete(opened));
  });
  const closeIdle = (server as { closeIdleConnections?: () => void }).closeIdleConnections;
  const close = (callback?: (error?: Error) => void): T => {
    // The callback is called on the server, as Node's own close() calls it.
    listener.close(
      callback === undefined
        ? undefined
        : (error?: Error) => {
            callback.call(server, error);
          },
    );
    // What `close()` of Node's own servers does besides closing their
    // listener: HTTP closes the connections that carry no request and
    // stops checking for slow requests, HTTP/2 closes its sessions, so
    // that `'close'` can come and nothing keeps the server alive.
    closeIdle?.call(server);
    const checking = Object.getOwnPropertySymbols(server).find(
      (symbol) => symbol.description === 'http.server.connectionsCheckingInterval',
    );
    if (checking !== undefined) {
      clearInterval((server as unknown as Record<symbol, NodeJS.Timeout | undefined>)[checking]);
    }
    for (const opened of sessions) {
      opened.close();
    }
    return server;
  };
  // Node's HTTP servers answer a client error themselves when nothing
  // listens for it; here the answer is sent before the connection closes.
  const emit = server.emit.bind(server);
  const answers = server instanceof HttpServer || server instanceof HttpsServer;
  Object.defineProperties(server, {
    emit: {
      configurable: true,
      writable: true,
      value: (event: string | symbol, ...args: unknown[]): boolean => {
        if (answers && event === 'clientError' && server.listenerCount('clientError') === 0) {
          answerClientError(args[0] as Error, args[1] as NodeSocket);
          return true;
        }
        return emit(event, ...args);
      },
    },
    listen: {
      configurable: true,
      value: (...args: unknown[]): T => {
        // The listening listener is called on the server, as Node's is.
        checkListenOptions(args[0]);
        if (typeof args.at(-1) === 'function') {
          const callback = args.pop() as () => void;
          server.once('listening', callback);
        }
        (listener.listen as (...given: unknown[]) => Server)(...args);
        return server;
      },
    },
    close: { configurable: true, value: close },
    [Symbol.asyncDispose]: {
      configurable: true,
      // Always closes: a server still binding has neither an address nor
      // `listening`, and would listen after its disposal. On a server that
      // never listened, close() calls back with `ERR_SERVER_NOT_RUNNING`,
      // which disposal has no use for.
      value: (): Promise<void> =>
        new Promise<void>((resolve) => {
          close(() => {
            resolve();
          });
        }),
    },
    setPublished: {
      configurable: true,
      value: (published: boolean): void => {
        listener.setPublished(published);
      },
    },
    setClientAuth: {
      configurable: true,
      value: (clients: readonly ClientPublicKey[]): void => {
        listener.setClientAuth(clients);
      },
    },
    address: {
      configurable: true,
      value: () => listener.address(),
    },
    listening: {
      configurable: true,
      get: () => listener.listening,
    },
    ref: {
      configurable: true,
      value: (): T => {
        listener.ref();
        return server;
      },
    },
    unref: {
      configurable: true,
      value: (): T => {
        listener.unref();
        return server;
      },
    },
    getConnections: {
      configurable: true,
      value: (callback: (error: Error | null, count: number) => void): T => {
        listener.getConnections(callback);
        return server;
      },
    },
    maxConnections: {
      configurable: true,
      get: () => listener.maxConnections,
      set: (value: number | undefined) => {
        listener.maxConnections = value;
      },
    },
  });
  return server as unknown as Served<T>;
}
