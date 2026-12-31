/**
 * TLS, Node's own, over a connection of this package, and what Node's
 * HTTP/2 needs to run in the clear over one.
 *
 * @packageDocumentation
 */

import type { Http2Session } from 'node:http2';
import type { Duplex } from 'node:stream';
import * as nodeTls from 'node:tls';

import { isIP } from './ip.ts';
import { Socket } from './net.ts';

/**
 * Runs TLS over a connection of this package that `open` opens, with the
 * options of `tls.connect`. Options Node's TLS cannot use throw before the
 * connection is opened. Errors of the connection end the TLS socket with
 * them. `timeout` is set on the TLS socket.
 *
 * @internal
 */
export function upgrade(
  open: () => Socket,
  options: Omit<nodeTls.ConnectionOptions, 'socket'>,
  secureConnectListener?: () => void,
): nodeTls.TLSSocket {
  const host = options.host ?? 'localhost';
  const servername = options.servername ?? (isIP(host) === 0 ? host : undefined);
  const {
    port: _port,
    path: _path,
    timeout,
    ...tlsOptions
  } = options as typeof options & {
    signal?: AbortSignal;
  };
  delete (tlsOptions as { signal?: unknown }).signal;
  // Node's TLS makes this context from the same options as the connection
  // starts; made here, a mistake in them throws before anything connects.
  const secureContext = tlsOptions.secureContext ?? nodeTls.createSecureContext(tlsOptions);
  const socket = open();
  try {
    // A connection that fails before TLS starts fails the TLS socket too:
    // Node's TLS passes on the error of the stream it runs over.
    const tls = nodeTls.connect(
      {
        ...tlsOptions,
        secureContext,
        // Node's TLS takes any Duplex as the stream it runs over; the types
        // name its own socket only.
        socket: socket,
        // With a socket given, Node's TLS connects nowhere itself, and checks
        // the certificate against `servername`, else `host`: an address with
        // no server name is checked as that address, never as `localhost`.
        host,
        ...(servername === undefined ? {} : { servername }),
      },
      secureConnectListener,
    );
    bridge(tls, socket);
    // Node's TLS sets the idle timeout only on a socket it connects itself.
    if (timeout !== undefined) {
      tls.setTimeout(timeout);
    }
    return tls;
  } catch (failure) {
    socket.destroy();
    throw failure;
  }
}

/**
 * Makes `tls`, Node's TLS socket over `raw`, a socket of this package,
 * report `raw`'s addresses and keep the event loop alive only while `raw`
 * does. Node's TLS runs over a stream that is not its own socket through a
 * wrapper whose handle has no addresses and no reference of its own.
 */
export function bridge(tls: nodeTls.TLSSocket, raw: Socket): void {
  const peer = (): { address?: string; port?: number | undefined; family?: string | undefined } =>
    raw.remoteAddress === undefined
      ? {}
      : { address: raw.remoteAddress, port: raw.remotePort, family: raw.remoteFamily };
  // Node's TLS hears of `raw`'s errors through the wrapper it runs over,
  // and passes them on as its own even once destroyed, where an HTTP client
  // done with the socket no longer listens for them. Three are dropped,
  // and every other error passes on:
  // - an error after the TLS socket is destroyed, since destroying it closes
  //   the socket under it, as `raw` is closed here;
  // - TLS's closing message failing as a write after end, written in the
  //   moment after `raw` ended its own side because the other end ended;
  // - a reset once only TLS's closing message is left, as `onlyClosing`
  //   says. A server that closes right after its last answer meets that
  //   message with a reset. Node's own socket is mostly closed before the
  //   reset arrives; `raw` hears later that its write is done.
  //
  // `raw` allows half-open connections from here on, whatever it was made
  // with. Otherwise it would end its own side as soon as the other end
  // ended, before TLS had written what it still had to send, such as the
  // answer to the last request and its closing message, and those would be
  // lost. Node's TLS ends `raw` itself when it is done, as it shuts down its
  // own socket. It is set only once `tls` exists: a TLS socket takes its
  // own `allowHalfOpen` from the stream it is made over.
  raw.allowHalfOpen = true;
  tls.once('close', () => raw.destroy());
  const passOn = raw.listeners('error') as ((error: Error) => void)[];
  raw.removeAllListeners('error');
  raw.on('error', (error: Error & { code?: string }) => {
    if (
      tls.destroyed ||
      (error.code === 'ERR_STREAM_WRITE_AFTER_END' && raw.writableEnded) ||
      ((error.code === 'ECONNRESET' || error.code === 'EPIPE') && onlyClosing(tls))
    ) {
      return;
    }
    for (const listener of passOn) {
      listener.call(raw, error);
    }
  });
  const ref = tls.ref.bind(tls);
  const unref = tls.unref.bind(tls);
  Object.defineProperties(tls, {
    // `net.Socket`'s address members read these.
    _getpeername: { configurable: true, value: peer },
    _getsockname: { configurable: true, value: () => raw.address() },
    ref: {
      configurable: true,
      value: (): nodeTls.TLSSocket => {
        raw.ref();
        return ref();
      },
    },
    unref: {
      configurable: true,
      value: (): nodeTls.TLSSocket => {
        raw.unref();
        return unref();
      },
    },
  });
}

/** The TLS sockets that HTTP/2 runs over, whatever protocol TLS has chosen. */
const underHttp2 = new WeakSet<Duplex>();

/** Says that HTTP/2 runs over `socket`, a TLS socket. @internal */
export function runsHttp2(socket: Duplex): void {
  underHttp2.add(socket);
}

/**
 * Whether nothing but TLS's closing message is left of `tls`: the other end
 * has ended, the application has read everything up to there, and all that
 * it wrote has been handed to the connection.
 *
 * Never so under HTTP/2, which reads and writes through the handle of `tls`:
 * the state of `tls` then says nothing of the requests that are still open.
 */
function onlyClosing(tls: nodeTls.TLSSocket): boolean {
  return (
    tls.alpnProtocol !== 'h2' &&
    !underHttp2.has(tls) &&
    tls.readableEnded &&
    tls.writableEnded &&
    tls.writableLength === 0
  );
}

/**
 * Returns the socket of this package that a TLS socket a server of Node's
 * made runs over, if it is one: Node.js keeps it on the wrapper of the TLS
 * handle.
 */
export function rawOf(tls: nodeTls.TLSSocket): Socket | undefined {
  const handle = (tls as unknown as { _handle?: { _parentWrap?: { stream?: unknown } } | null })
    ._handle;
  const stream = handle?._parentWrap?.stream;
  return stream instanceof Socket ? stream : undefined;
}

/**
 * Lets Node's HTTP/2 run in the clear over `raw`, a connection of this
 * package, without ending the process when the other end ends its side.
 *
 * Node's HTTP/2 runs over a stream that is not its own socket through a
 * wrapper, which by default ends its side as soon as the other end has
 * ended. A frame that HTTP/2 writes before that ending completes, such as
 * the answer to a `PING` that came just before the end, fails an assertion
 * inside Node.js. The wrapper is kept from ending itself here; `raw` still
 * ends its own side when the other end ends, and its close closes the
 * wrapper and the session with it. A frame written in the moment after
 * `raw` ended fails as a write after end, which the wrapper would pass on
 * as an error where the session may no longer listen; that one error is
 * dropped, as Node's own socket drops a write to a connection already
 * shut. Over TLS, Node's TLS stands between the two, and `bridge` does the
 * same for it.
 *
 * @internal
 */
export function runClear(session: Http2Session, raw: Duplex): void {
  // `session.socket` hands a property it does not guard to the wrapper.
  (session.socket as { allowHalfOpen: boolean }).allowHalfOpen = true;
  const passOn = raw.listeners('error') as ((error: Error) => void)[];
  raw.removeAllListeners('error');
  raw.on('error', (error: Error & { code?: string }) => {
    if (error.code === 'ERR_STREAM_WRITE_AFTER_END' && raw.writableEnded) {
      return;
    }
    for (const listener of passOn) {
      listener.call(raw, error);
    }
  });
}
