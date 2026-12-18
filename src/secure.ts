/**
 * TLS, Node's own, over a connection of this package.
 *
 * @packageDocumentation
 */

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
  // done with the socket no longer listens for them. Over a socket of its
  // own, Node's TLS meets neither of two: an error after the TLS socket is
  // destroyed, since destroying it closes the socket under it, as `raw` is
  // closed here; and TLS's closing message failing as a write after end,
  // written in the moment after `raw` ended its own side because the other
  // end ended. Every other error passes on.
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
    if (tls.destroyed || (error.code === 'ERR_STREAM_WRITE_AFTER_END' && raw.writableEnded)) {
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
