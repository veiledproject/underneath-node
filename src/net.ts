/**
 * `underneath/net`: TCP connections and servers in the shape of
 * `node:net`, every connection anonymous by default.
 *
 * A connection to a name or a public address goes through Tor. One to a
 * private address of this machine or its network, a Unix socket or a
 * named pipe goes directly, through the session's gate, which reports it
 * as an `'exposure'` event or refuses it.
 *
 * @packageDocumentation
 * @module underneath/net
 */

import { EventEmitter } from 'node:events';
import { Duplex } from 'node:stream';
import { getSystemErrorMap } from 'node:util';

import { accepted, makeAcceptedWith } from './accept.ts';
import type * as self from './net.ts';
import type { NativeAddress, NativeListener, NativeOnionOptions, NativeStream } from './binding.ts';
import {
  abortError,
  codedError,
  type ErrorContext,
  fromNative,
  invalidArgType,
  invalidArgValue,
  outOfRange,
  refuseHandleOptions,
  type UnderneathError,
} from './errors.ts';
import { isIP, isIPv4, isIPv6 } from './ip.ts';
import {
  type ClientPublicKey,
  clientPublicKeyBytes,
  MAX_CLIENTS,
  nativeOnionKey,
  type OnionKey,
} from './onion.ts';
import { defaultSession, nativeSession, type Session } from './session.ts';

export { isIP, isIPv4, isIPv6 };

/** Options of a `Socket` that are not about where it connects. */
export interface SocketConstructorOpts {
  /**
   * Keeps the writing side open after the far end ends, as in `node:net`.
   * Default: `false`, which ends this side too.
   */
  allowHalfOpen?: boolean;
  /** The session the socket connects through. Default: `defaultSession`. */
  session?: Session;
  /** Destroys the socket when aborted. */
  signal?: AbortSignal;
}

/** Options shared by every kind of connection. */
interface CommonConnectOpts {
  /** Sets the socket's idle timeout, as `socket.setTimeout` does. */
  timeout?: number;
  /** The session the socket connects through. Default: the socket's, or `defaultSession`. */
  session?: Session;
  /** Destroys the socket when aborted, during or after connecting. */
  signal?: AbortSignal;
}

/** Where a TCP connection goes. */
export interface TcpConnectOpts extends CommonConnectOpts {
  /** The port. */
  port: number | string;
  /**
   * The host: a name, which the Tor exit relay looks up, an address, or an
   * onion address. Default: `'localhost'`.
   */
  host?: string;
  /**
   * Accepted and ignored, as `setNoDelay` is: a stream through Tor has no
   * Nagle's algorithm to turn off.
   */
  noDelay?: boolean;
  /** Accepted and ignored, as `setKeepAlive` is: a stream through Tor has no TCP keep-alive. */
  keepAlive?: boolean;
  /** Accepted and ignored, with `keepAlive`. */
  keepAliveInitialDelay?: number;
  /**
   * A connected socket through Tor whose circuit the connection is opened
   * on, so it leaves through the same exit relay and the server sees it
   * come from the same address. This is for a protocol that opens a second
   * connection to a port the server names, and accepts it only from the
   * address the first came from, such as FTP's passive data connections.
   * `host` must be an IP address of the public internet, and the
   * connection goes through `beside`'s session. Nothing is chosen anew:
   * if the circuit cannot carry the connection, it fails with
   * `ECONNREFUSED` where the exit relay refuses the port or the address,
   * `ECONNRESET` once the circuit has closed, which it does when no
   * connection uses it, `ERR_UNDERNEATH_UNSUPPORTED` beside a direct
   * connection or one to an onion service, which leave through no exit
   * relay, `ERR_UNDERNEATH_INVALID_ADDRESS` for an address of this machine
   * or its network, `ENOTCONN` if `beside` has not
   * connected, and `EPIPE` once it is destroyed. `session.with({ exit: { ports } })` picks a circuit whose exit
   * relay allows the ports a protocol will need.
   */
  beside?: Socket;
  /**
   * Sends what is written before `'connect'` with the request to connect,
   * rather than once the connection is made, which saves about one round
   * trip through Tor where the client speaks first. `'connect'` still
   * comes once the connection is made, and a connection that fails still
   * emits `'error'`. What was written to one that fails is lost, though its
   * callback may have run, and nothing tells how much of it arrived: before
   * `'connect'`, write only what is safe to send again. Once the exit relay
   * was asked, the client tries no other address or path, so this suits a
   * host that answered a moment ago. It has no effect on a connection that
   * is direct, to an onion service, `beside` another, or of a scope of
   * `exit: { ports }`, nor on the first one of a scope of
   * `exit: { keep: true }`. Default: `false`.
   */
  early?: boolean;
}

/** Where a connection to a Unix socket or a Windows named pipe goes. */
export interface IpcConnectOpts extends CommonConnectOpts {
  /** The socket's path, or the pipe's name, such as `\\.\pipe\name`. */
  path: string;
}

/** Where a connection goes. */
export type SocketConnectOpts = TcpConnectOpts | IpcConnectOpts;

/** Options of `connect` and `createConnection`. */
export type NetConnectOpts = SocketConnectOpts & SocketConstructorOpts;

/** An address and port, as `socket.address()` and `server.address()` return them. */
export interface AddressInfo {
  /** The address, or the onion address of a server on one. */
  address: string;
  /** `'IPv4'`, `'IPv6'`, or `'onion'` for a server on an onion address. */
  family: string;
  /** The port. */
  port: number;
}

/** The state `socket.readyState` reports. */
export type SocketReadyState = 'opening' | 'open' | 'readOnly' | 'writeOnly' | 'closed';

let warnedOfClientAddress = false;

/**
 * A TCP connection, a Unix socket or a named pipe: a `stream.Duplex` with
 * the members of `net.Socket`.
 *
 * It is not a subclass of `net.Socket`. Where a member cannot mean what it
 * means in Node.js, it does as little as is true rather than throw, so the
 * code that calls it keeps working:
 *
 * - `setNoDelay` and `setKeepAlive` do nothing, on any connection: a
 *   stream through Tor has neither.
 * - `'lookup'` comes immediately before `'connect'` for a name, with the address
 *   the session gave the name, and with no address where the exit relay
 *   looked it up.
 * - `'connectionAttempt'`, `'connectionAttemptFailed'` and
 *   `'connectionAttemptTimeout'` are never emitted, and a name that cannot
 *   be looked up fails with `'error'` alone, with no `'lookup'` before it:
 *   through Tor, the exit relay looks the name up and tries its addresses,
 *   so there is no address to report.
 * - Through Tor, `remoteAddress` is the address the session gave the name,
 *   or else the host as given, which may be a name; `remoteFamily` is
 *   `undefined` for a name the exit relay looks up; and `localAddress` and
 *   `localPort` are `undefined`: only the exit relay has a socket of its
 *   own.
 * - On a server on an onion address, `remoteAddress` is `undefined`: the
 *   client is anonymous. With `clientAddresses: 'circuit'`, it is the
 *   address of the client's circuit, and `remoteFamily` is `'IPv6'`.
 * - `resetAndDestroy` destroys the socket without a reset, which Tor's
 *   streams cannot send.
 * - Through Tor, `end()` sends what was written and stops writing, but
 *   tells the peer nothing: Tor cannot close one direction of a stream.
 *   The peer sees the end when the socket is destroyed, and replies are
 *   still read. Frame messages by length or delimiter rather than by the
 *   end of the stream. A socket a server accepted on an onion address,
 *   unless the server allows half-open connections, closes once its
 *   `end()` has finished, so its client sees the end.
 */
export class Socket extends Duplex {
  /** Whether the socket is connecting. */
  connecting = false;
  #session: Session | undefined;
  #native: NativeStream | undefined;
  #nativeReady: Promise<NativeStream>;
  // With `early`, the stream before its connection is confirmed: a promise
  // of it for the writes, and the stream itself for a destroy.
  #early: Promise<NativeStream> | undefined;
  #unconfirmed: NativeStream | undefined;
  #resolveNative!: (native: NativeStream) => void;
  #rejectNative!: (failure: Error) => void;
  #wantsData = false;
  #referenced = true;
  #bytesRead = 0;
  #bytesWritten = 0;
  #timeout = 0;
  #timer: NodeJS.Timeout | undefined;
  #host: string | undefined;
  #port: number | undefined;
  #path: string | undefined;
  #peer: NativeAddress | null = null;
  #account: string | undefined;
  #local: NativeAddress | null = null;
  #onOnion = false;
  #signal: AbortSignal | undefined;
  #onAbort: (() => void) | undefined;
  // Each connection attempt is a generation of its own: a destroy, or a
  // reset for connecting again, makes what an earlier attempt finds out
  // late count for nothing.
  #generation = 0;

  /**
   * Creates a socket that is not yet connected; `connect()` connects it.
   * Most code calls `net.connect()` instead.
   */
  constructor(options: SocketConstructorOpts = {}) {
    // `'close'` is emitted by `_destroy`, with whether an error closed the
    // socket, as `net.Socket` emits it.
    // As `net.Socket` passes its options to `stream.Duplex`, a
    // `highWaterMark` given is the stream's: a server's reaches each socket
    // it accepts this way.
    const { highWaterMark } = options as SocketConstructorOpts & { highWaterMark?: number };
    refuseHandleOptions(options);
    super({
      allowHalfOpen: options.allowHalfOpen ?? false,
      emitClose: false,
      ...(highWaterMark === undefined ? {} : { highWaterMark }),
    });
    this.#session = options.session;
    this.#nativeReady = new Promise((resolve, reject) => {
      this.#resolveNative = resolve;
      this.#rejectNative = reject;
    });
    // A write waiting for a connection that never comes fails with the
    // socket's error; this keeps the promise from being reported unhandled.
    this.#nativeReady.catch(() => undefined);
    if (options.signal !== undefined) {
      this.#watch(options.signal);
    }
  }

  static {
    makeAcceptedWith((native, onion, allowHalfOpen, highWaterMark, session) => {
      const socket = new Socket({
        allowHalfOpen,
        ...(highWaterMark === undefined ? {} : { highWaterMark }),
      });
      socket.#onOnion = onion;
      socket.#opened(native, session);
      if (onion && !allowHalfOpen) {
        // Tor cannot close one direction of a stream, so the client would
        // never learn of this end, and a server that does not allow
        // half-open connections would wait for the client's end, which
        // cannot come. Such a server closes once it has ended and its data
        // has gone, as it would once the client ended.
        socket.once('finish', () => {
          socket.destroy();
        });
      }
      return socket;
    });
  }

  /**
   * Connects the socket. Takes the same arguments as `net.connect`: options,
   * a port and host, or a path, then a listener for `'connect'`.
   */
  connect(options: SocketConnectOpts, connectListener?: () => void): this;
  connect(port: number | string, host?: string, connectListener?: () => void): this;
  connect(port: number | string, connectListener?: () => void): this;
  connect(path: string, connectListener?: () => void): this;
  connect(...args: unknown[]): this {
    const [options, listener] = connectArgs(args);
    if (this.destroyed && this.closed) {
      // As `net.Socket` does, a socket that has closed connects again.
      this.#reset();
    }
    if (this.connecting || this.#native !== undefined) {
      throw codedError('ERR_SOCKET_CONNECTING', 'Socket is already connecting');
    }
    if (this.destroyed) {
      throw codedError('ERR_SOCKET_CLOSED', 'Socket is closed');
    }
    // Everything that can throw is checked before the socket takes the
    // call's listener, signal, timeout or session, so a call that throws
    // leaves nothing behind on a socket that connects again.
    refuseHandleOptions(options);
    // A port that is not one throws at once, as it does in `node:net`.
    const port = 'path' in options ? undefined : portOf(options.port, 'options.port');
    const host: unknown = 'path' in options ? undefined : options.host;
    if (host !== undefined && typeof host !== 'string') {
      throw invalidArgType('options.host', 'of type string', host);
    }
    const beside: unknown = (options as { beside?: unknown }).beside;
    if (beside !== undefined && 'path' in options) {
      throw invalidArgValue('options.beside', beside, 'cannot be used with options.path');
    }
    if (beside !== undefined) {
      if (!(beside instanceof Socket)) {
        throw invalidArgType('options.beside', 'an instance of Socket', beside);
      }
      // An address as the addon reads one: with no zone, which a
      // connection through Tor cannot have.
      if (typeof host !== 'string' || isIP(host) === 0 || host.includes('%')) {
        throw invalidArgValue('options.host', host, 'must be an IP address with options.beside');
      }
    }
    const early: unknown = (options as { early?: unknown }).early;
    if (early !== undefined && typeof early !== 'boolean') {
      throw invalidArgType('options.early', 'of type boolean', early);
    }
    if (options.timeout !== undefined) {
      this.setTimeout(options.timeout);
    }
    if (listener !== undefined) {
      this.once('connect', listener);
    }
    // A connection beside another socket is made on that socket's circuit,
    // so of its session, whatever the options name.
    const session = beside instanceof Socket ? beside.#session : options.session;
    if (session !== undefined) {
      this.#session = session;
    }
    if (options.signal !== undefined) {
      this.#watch(options.signal);
      if (options.signal.aborted) {
        return this;
      }
    }
    this.connecting = true;
    let context: ErrorContext;
    let connecting: Promise<NativeStream>;
    try {
      if ('path' in options) {
        const native = nativeSession(this.#session ?? defaultSession);
        this.#path = options.path;
        // As `node:net` names it: the path is the error's `address`.
        context = { syscall: 'connect', address: options.path };
        connecting = native.connectPath(options.path);
      } else {
        const host = options.host ?? 'localhost';
        const to = port ?? 0;
        this.#host = host;
        this.#port = to;
        context = { syscall: 'connect', address: host, port: to };
        if (beside instanceof Socket) {
          // The other socket's stream makes the connection, so no session
          // is opened for it: one it was accepted from has none.
          const first = beside.#native;
          if (first === undefined) {
            throw codedError('ENOTCONN', 'the socket beside which to connect is not connected');
          }
          if (beside.#session !== undefined) {
            // Fails for a session that has closed.
            nativeSession(beside.#session);
          }
          connecting = first.connectBeside(host, to);
        } else {
          const native = nativeSession(this.#session ?? defaultSession);
          connecting =
            early === true
              ? this.#confirmed(native.connectEarly(host, to))
              : native.connect(host, to);
        }
      }
    } catch (failure) {
      this.connecting = false;
      const error = failure instanceof Error ? failure : fromNative(failure);
      process.nextTick(() => this.destroy(error));
      return this;
    }
    const generation = this.#generation;
    connecting.then(
      (native) => {
        if (generation !== this.#generation || this.destroyed) {
          native.destroy();
          return;
        }
        this.connecting = false;
        this.#opened(
          native,
          this.#path === undefined
            ? ((beside instanceof Socket ? beside.#session : this.#session) ?? defaultSession)
            : undefined,
        );
        if (this.#host !== undefined && isIP(this.#host) === 0) {
          // A name was looked up: here, where the connection is direct,
          // with the address reached; through Tor, by the exit relay, so
          // with no address. `node:net` emits it before connecting, and
          // libraries such as got time their phases by it.
          const family = this.#peer?.family;
          this.emit(
            'lookup',
            null,
            this.#peer?.address,
            family === 'IPv4' ? 4 : family === 'IPv6' ? 6 : undefined,
            this.#host,
          );
        }
        this.emit('connect');
        this.emit('ready');
        // As `node:net` does, start reading unless paused, so that a socket
        // nobody reads still learns that the far end ended.
        if (!this.isPaused()) {
          this.read(0);
        }
      },
      (failure: unknown) => {
        if (generation !== this.#generation) {
          return;
        }
        this.connecting = false;
        const error = fromNative(failure, context);
        const host = this.#host;
        // A name that could not be looked up fails as `node:net` fails it,
        // from the lookup: `getaddrinfo ENOTFOUND example.com`, with
        // `hostname`, whether this machine or the exit relay looked it up.
        if (
          (error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN') &&
          host !== undefined &&
          isIP(host) === 0
        ) {
          this.destroy(fromNative(failure, { syscall: 'getaddrinfo', hostname: host }));
          return;
        }
        this.destroy(error);
      },
    );
    return this;
  }

  /**
   * Lets writes go to the stream of `asked` before its connection is
   * confirmed, and returns the stream once it is.
   */
  async #confirmed(asked: Promise<NativeStream>): Promise<NativeStream> {
    const generation = this.#generation;
    this.#early = asked;
    const native = await asked;
    if (generation === this.#generation) {
      this.#unconfirmed = native;
      await native.connected();
    }
    // Otherwise the socket was destroyed meanwhile, and the caller destroys
    // the stream.
    return native;
  }

  /** Makes a closed socket new, for `connect()` again. */
  #reset(): void {
    (this as unknown as { _undestroy(): void })._undestroy();
    this.#generation += 1;
    this.#native = undefined;
    this.#nativeReady = new Promise((resolve, reject) => {
      this.#resolveNative = resolve;
      this.#rejectNative = reject;
    });
    this.#nativeReady.catch(() => undefined);
    this.#early = undefined;
    this.#unconfirmed = undefined;
    this.#wantsData = false;
    this.#bytesRead = 0;
    this.#bytesWritten = 0;
    this.#host = undefined;
    this.#port = undefined;
    this.#path = undefined;
    this.#peer = null;
    this.#local = null;
    this.#account = undefined;
  }

  /** Ends what is read. */
  #ended(): void {
    this.push(null);
    // As `node:net` does: a socket that nobody reads still emits `'end'`,
    // and so closes.
    this.read(0);
  }

  /** Takes the connection `native`, of `session` where it may be through Tor. */
  #opened(native: NativeStream, session: Session | undefined): void {
    this.#native = native;
    this.#peer = native.peer;
    this.#account = native.account ?? undefined;
    this.#local = native.local;
    const generation = this.#generation;
    // A direct connection, which outlives its session, knows its own end's
    // address; one through Tor does not.
    const throughTor = native.local === null;
    native.start((failure, chunk) => {
      if (generation !== this.#generation) {
        // A stream this socket had before it closed and connected again.
        return;
      }
      if (failure !== null) {
        // Closing the session takes the circuits of its connections away:
        // the application's own doing, which ends them, where a circuit
        // lost otherwise fails its connections.
        if (throughTor && session?.closed === true) {
          this.#ended();
        } else {
          this.destroy(fromNative(failure, { syscall: 'read' }));
        }
      } else if (chunk === null) {
        this.#ended();
      } else {
        this.#bytesRead += chunk.length;
        this.#touch();
        this.push(chunk);
      }
    });
    if (!this.#referenced) {
      native.unref();
    }
    if (this.#wantsData) {
      this.#wantsData = false;
      native.want();
    }
    this.#resolveNative(native);
  }

  #watch(signal: AbortSignal): void {
    if (signal.aborted) {
      this.destroy(abortError(signal));
      return;
    }
    this.#signal?.removeEventListener('abort', this.#onAbort ?? (() => undefined));
    this.#onAbort = () => this.destroy(abortError(signal));
    this.#signal = signal;
    signal.addEventListener('abort', this.#onAbort, { once: true });
  }

  /** @internal */
  override _read(): void {
    if (this.#native === undefined) {
      this.#wantsData = true;
    } else {
      this.#native.want();
    }
  }

  /** @internal */
  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    // An empty write has nothing to send, and completes at once. Node's
    // HTTP client ends a request with one that carries its 'finish': sent
    // to the addon, it would complete later, while the socket already
    // counts nothing to write, and a response that ended between the two
    // would see the request finished before its 'finish'. The client then
    // hands its kept connection back twice, and the request that has it
    // by then never hears its response.
    if (chunk.length === 0 && this.#native !== undefined) {
      callback();
      return;
    }
    const ready = this.#nativeReady;
    const written =
      this.#early === undefined || this.#native !== undefined
        ? ready.then((native) => native.write(chunk))
        : this.#early
            .then((native) => native.write(chunk))
            // A write that fails because the connection could not be made
            // may fail first. The failure to connect is the socket's error,
            // so the write waits for the outcome, and fails with it.
            .catch(async (failure: unknown) => {
              await ready;
              throw failure;
            });
    written.then(
      () => {
        this.#bytesWritten += chunk.length;
        this.#touch();
        callback();
      },
      (failure: unknown) => {
        callback(fromNative(failure, { syscall: 'write' }));
      },
    );
  }

  /** @internal */
  override _final(callback: (error?: Error | null) => void): void {
    if (this.#native === undefined && !this.connecting) {
      // Never connected: nothing to send, as `node:net` ends such a socket.
      callback();
      return;
    }
    this.#nativeReady
      .then((native) => native.shutdown())
      .then(
        () => {
          callback();
        },
        (failure: unknown) => {
          callback(fromNative(failure, { syscall: 'shutdown' }));
        },
      );
  }

  /** @internal */
  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.#generation += 1;
    this.connecting = false;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#signal !== undefined && this.#onAbort !== undefined) {
      this.#signal.removeEventListener('abort', this.#onAbort);
    }
    this.#unconfirmed?.destroy();
    this.#native?.destroy();
    this.#rejectNative(error ?? codedError('ERR_SOCKET_CLOSED', 'Socket is closed'));
    callback(error);
    // After the stream's own `'error'`, which `callback` queues first.
    process.nextTick(() => this.emit('close', error !== null));
  }

  /**
   * Sets the idle timeout: after `timeout` milliseconds with nothing read or
   * written, the socket emits `'timeout'`. It is not closed; the listener
   * decides. `0` turns the timeout off.
   */
  setTimeout(timeout: number, callback?: () => void): this {
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0) {
      throw invalidArgValue('msecs', timeout, 'must be a non-negative finite number');
    }
    this.#timeout = timeout;
    if (callback !== undefined) {
      if (timeout === 0) {
        this.removeListener('timeout', callback);
      } else {
        this.once('timeout', callback);
      }
    }
    this.#touch();
    return this;
  }

  /** The idle timeout in milliseconds, or `undefined` if none is set. */
  get timeout(): number | undefined {
    return this.#timeout === 0 ? undefined : this.#timeout;
  }

  #touch(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#timeout > 0 && !this.destroyed) {
      this.#timer = setTimeout(() => this.emit('timeout'), this.#timeout);
      // The socket itself keeps the event loop alive while it is referenced;
      // its idle timer never does.
      this.#timer.unref();
    }
  }

  /** Does nothing: a stream through Tor has no Nagle's algorithm to turn off. */
  setNoDelay(_noDelay?: boolean): this {
    return this;
  }

  /** Does nothing: a stream through Tor has no TCP keep-alive. */
  setKeepAlive(_enable?: boolean, _initialDelay?: number): this {
    return this;
  }

  /** Keeps the event loop alive while the socket is open, which is the default. */
  ref(): this {
    this.#referenced = true;
    this.#native?.ref();
    return this;
  }

  /**
   * Lets the process exit while the socket is open. While the socket is
   * still connecting, the connection attempt keeps the event loop alive
   * until it settles.
   */
  unref(): this {
    this.#referenced = false;
    this.#native?.unref();
    return this;
  }

  /** Ends the writing side, and destroys the socket once what was written has gone. */
  destroySoon(): void {
    if (this.writable) {
      this.end();
    }
    if (this.writableFinished) {
      this.destroy();
    } else {
      this.once('finish', () => this.destroy());
    }
  }

  /** Destroys the socket. Tor's streams cannot send a reset, so none is sent. */
  resetAndDestroy(): this {
    return this.destroy();
  }

  /** The bytes read so far. */
  get bytesRead(): number {
    return this.#bytesRead;
  }

  /** The bytes written so far, those still queued among them, as `net.Socket` counts them. */
  get bytesWritten(): number {
    return this.#bytesWritten + this.writableLength;
  }

  /**
   * The bytes queued to be written, as `net.Socket`'s deprecated
   * `bufferSize` gives them; `writableLength` is the same.
   */
  get bufferSize(): number {
    return this.writableLength;
  }

  /** Whether the socket has not connected yet, or is closed, as `net.Socket` reports it. */
  get pending(): boolean {
    return this.#native === undefined || this.destroyed;
  }

  /** The socket's state, as `net.Socket` reports it. */
  get readyState(): SocketReadyState {
    if (this.connecting) {
      return 'opening';
    }
    if (this.readable && this.writable) {
      return 'open';
    }
    if (this.readable) {
      return 'readOnly';
    }
    if (this.writable) {
      return 'writeOnly';
    }
    return 'closed';
  }

  /**
   * On Windows, the security identifier (SID) of the account of a client of
   * a server on a named pipe, such as
   * `'S-1-5-21-3623811015-3361044348-30300820-1013'`; `undefined` for any
   * other socket, and where Windows does not say, as for a client that runs
   * with more rights than the server. With `listen({ path, admit })` it is
   * one of the accounts admitted, the server's own, or the system's.
   */
  get clientAccount(): string | undefined {
    return this.#account;
  }

  /**
   * The far end's address: through Tor, the address the session gave the
   * name, or else the host as given, which may be a name; the address for a direct connection; `undefined` for a Unix
   * socket, and for a client of a server on an onion address, which is
   * anonymous, unless the server listens with `clientAddresses: 'circuit'`,
   * which gives the address of the client's circuit.
   */
  get remoteAddress(): string | undefined {
    if (this.#peer !== null) {
      return this.#peer.address;
    }
    if (this.#onOnion && !warnedOfClientAddress) {
      warnedOfClientAddress = true;
      process.emitWarning(
        'A client of an onion service is anonymous: socket.remoteAddress is undefined. ' +
          'Code that keys on the address, such as a rate limiter, gets no key for it; ' +
          "listen with onion: { key, clientAddresses: 'circuit' } for an address per circuit.",
        { code: 'UNDERNEATH_NO_CLIENT_ADDRESS' },
      );
    }
    return this.#host;
  }

  /**
   * The family of the address reached, directly or through Tor; `undefined`
   * for a name the exit relay looks up, or an onion address.
   */
  get remoteFamily(): string | undefined {
    return this.#peer?.family;
  }

  /** The far end's port. */
  get remotePort(): number | undefined {
    return this.#peer?.port ?? this.#port;
  }

  /** This end's address, for a direct connection; `undefined` through Tor. */
  get localAddress(): string | undefined {
    return this.#local?.address;
  }

  /** This end's port, for a direct connection; `undefined` through Tor. */
  get localPort(): number | undefined {
    return this.#local?.port;
  }

  /** This end's family, for a direct connection; `undefined` through Tor. */
  get localFamily(): string | undefined {
    return this.#local?.family;
  }

  /**
   * This end's address, family and port for a direct connection; an empty
   * object through Tor, a Unix socket or a pipe.
   */
  address(): AddressInfo | Record<string, never> {
    return this.#local === null ? {} : { ...this.#local };
  }

  /** The path of a Unix socket or the name of a pipe, as connected to. */
  get path(): string | undefined {
    return this.#path;
  }
}

/** Splits `connect`'s arguments as `node:net` does. */
function connectArgs(args: unknown[]): [SocketConnectOpts, (() => void) | undefined] {
  const listener = typeof args.at(-1) === 'function' ? (args.pop() as () => void) : undefined;
  const [first, second] = args;
  if (typeof first === 'object' && first !== null) {
    const options = first as Partial<TcpConnectOpts & IpcConnectOpts>;
    if (typeof options.path === 'string') {
      return [options as IpcConnectOpts, listener];
    }
    if (options.port === undefined) {
      throw codedError(
        'ERR_MISSING_ARGS',
        'The "options" or "port" or "path" argument must be specified',
      );
    }
    if ('path' in options) {
      // A path that is present but not set names no socket: `node:net`
      // connects to the port, and so does the rest of `connect`.
      const { path: _path, ...rest } = options;
      return [rest as TcpConnectOpts, listener];
    }
    return [options as TcpConnectOpts, listener];
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) {
    return [{ path: first }, listener];
  }
  if (typeof first === 'number' || typeof first === 'string') {
    if (second !== undefined && typeof second !== 'string') {
      throw invalidArgType('host', 'of type string', second);
    }
    return [{ port: first, ...(second === undefined ? {} : { host: second }) }, listener];
  }
  throw codedError(
    'ERR_MISSING_ARGS',
    'The "options" or "port" or "path" argument must be specified',
  );
}

/** Returns `port` as a number, or throws Node's error for a port that is not one. */
function portOf(port: unknown, name: string): number {
  const value = typeof port === 'string' && /^\d+$/.test(port) ? Number(port) : port;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 65535) {
    const error = new RangeError(
      `${name} should be >= 0 and < 65536. Received ${typeof port === 'string' ? `'${port}'` : String(port)}.`,
    ) as RangeError & { code: string };
    error.code = 'ERR_SOCKET_BAD_PORT';
    throw error;
  }
  return value;
}

/**
 * Opens a connection and returns its socket at once; it emits `'connect'`
 * once connected, or `'error'`.
 *
 * Takes the same arguments as `net.connect`: options, a port and host, or a
 * path, then a listener for `'connect'`.
 *
 * @example
 * ```ts
 * import { connect } from 'underneath/net';
 *
 * const socket = connect({ host: 'example.com', port: 80 }, () => {
 *   socket.end('GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n');
 * });
 * socket.pipe(process.stdout);
 * ```
 */
export function connect(options: NetConnectOpts, connectListener?: () => void): Socket;
export function connect(port: number | string, host?: string, connectListener?: () => void): Socket;
export function connect(port: number | string, connectListener?: () => void): Socket;
export function connect(path: string, connectListener?: () => void): Socket;
export function connect(...args: unknown[]): Socket {
  const first = args[0];
  const options: SocketConstructorOpts & { highWaterMark?: number } =
    typeof first === 'object' && first !== null ? first : {};
  const socket = new Socket({
    ...(options.highWaterMark === undefined ? {} : { highWaterMark: options.highWaterMark }),
    ...(options.allowHalfOpen === undefined ? {} : { allowHalfOpen: options.allowHalfOpen }),
    ...(options.session === undefined ? {} : { session: options.session }),
  });
  return (socket.connect as (...given: unknown[]) => Socket)(...args);
}

/** The same as `connect`, under the other name `node:net` gives it. */
export const createConnection: typeof connect = (...args: unknown[]) =>
  (connect as (...given: unknown[]) => Socket)(...args);

/** Options of `createServer`. */
export interface ServerOpts {
  /** Keeps the writing side of each connection open after the client ends. Default: `false`. */
  allowHalfOpen?: boolean;
  /** Pauses each accepted socket, for code that hands it on. Default: `false`. */
  pauseOnConnect?: boolean;
  /**
   * The `readableHighWaterMark` and `writableHighWaterMark` of each
   * accepted socket, in bytes. Default: the stream's own.
   */
  highWaterMark?: number;
  /**
   * Accepted and ignored, as `setNoDelay` is: a stream through Tor, or
   * one the package accepts, has no Nagle's algorithm to turn off.
   */
  noDelay?: boolean;
  /** Accepted and ignored, as `setKeepAlive` is: no accepted stream has TCP keep-alive. */
  keepAlive?: boolean;
  /** Accepted and ignored, with `keepAlive`. */
  keepAliveInitialDelay?: number;
  /** The session the server listens through. Default: `defaultSession`. */
  session?: Session;
}

/** Where a server listens. */
export interface ListenOptions {
  /**
   * The port, `0` for a free one; an onion address needs one given. The
   * options need a `port`, a `path` or an `onion`, as `node:net` needs a
   * port or a path.
   */
  port?: number | string;
  /**
   * The address: a private address of this machine or `localhost`.
   * Default: `'localhost'`. A server never listens on every interface,
   * which would take connections from the public network around Tor.
   */
  host?: string;
  /** A Unix socket's path, or a Windows pipe's name. */
  path?: string;
  /**
   * On Windows, the accounts that may open the named pipe at `path`, by
   * their security identifiers (SIDs), such as
   * `'S-1-5-21-3623811015-3361044348-30300820-1013'`, 1 to 64. Once any is
   * named, only they, the pipe's owner (the account the process runs as)
   * and the system may open it, and no one logged on over the network; a
   * client of another account that connects is disconnected before
   * `'connection'`. An admitted account may read and write, and on a pipe
   * the right to write includes the right to make instances of it, so an
   * admitted account may also make instances: a client may then connect
   * to its instance in place of the server's. Admit only accounts trusted
   * as the server is.
   * Accounts are named by SID alone, never by name: finding a domain
   * account by its name can ask a domain controller over the network,
   * outside Tor. `whoami /user` prints a user's SID. Default: the
   * system's rules for a new pipe. Elsewhere it fails with
   * `ERR_UNDERNEATH_UNSUPPORTED`.
   */
  admit?: readonly string[];
  /** Accepted and ignored: the queue of connections is the system's. */
  backlog?: number;
  /** Closes the server when aborted. */
  signal?: AbortSignal;
  /**
   * Listens on an onion address, with its key. `'listening'` fires once the
   * address is published on the Tor network, which takes from seconds to
   * several minutes. If the Tor client gives the address up, the server
   * emits `'error'` with `ERR_UNDERNEATH_NOT_PUBLISHED` and is closed.
   */
  onion?: {
    /** The key of the onion address, from `onion.generateKey()` or `onion.readKey()`. */
    key: OnionKey;
    /**
     * `'circuit'` gives each client's socket a `remoteAddress`: its circuit's
     * identifier, as an IPv6 address in `100::/64`, the same for every
     * connection on one circuit and unrelated between circuits, so rate
     * limiters, logs and sessions work per circuit. One client can open
     * many circuits. Default: none, and `remoteAddress` is `undefined`, as
     * an anonymous client has no address.
     */
    clientAddresses?: 'circuit';
    /**
     * Admits only these clients, by their public keys, 1 to
     * `onion.MAX_CLIENTS`: only they can find the address, and each needs
     * its `ClientKey` in its session. The list replaces the clients the key
     * came with. Default: the key's own clients, which are any client
     * unless the key was read from a service folder with
     * `authorized_clients`.
     */
    clientAuth?: readonly ClientPublicKey[];
    /**
     * Lists this many entries, 0 to `onion.MAX_CLIENTS`, in the address's
     * descriptor while it admits named clients, or one for each client where
     * there are more, in place of the rounding to the next multiple of 16;
     * `0` lists the clients alone. Choose it at least as large as the
     * clients may grow, so the descriptor does not show how many it admits.
     * Anyone who fetches a descriptor can
     * count its entries, though not read them; the entries past the real
     * clients are made for keys nobody holds, and look the same as a real
     * client's. It stays while `server.setClientAuth()` replaces the
     * clients, and an address that admits any client lists none. Default:
     * the clients padded to the next multiple of 16.
     */
    clientPadding?: number;
    /**
     * Asks the address's introduction points to pass on at most `perSecond`
     * clients a second, in bursts of at most `burst`, and to drop the rest
     * before they reach this machine: a defence against a flood. Default:
     * the rate the Tor network sets.
     */
    introductionRate?: {
      /** Clients a second. */
      perSecond: number;
      /** The most clients at once. */
      burst: number;
    };
    /**
     * How many introduction points the address keeps, where clients first
     * ask for it, 3 to 20. More spread a flood but cost more circuits.
     * Default: 3.
     */
    introductionPoints?: number;
    /**
     * `false` runs the address without publishing it: its listeners accept
     * connections, but no new client can find it, and `'listening'` fires
     * once it is bound. `server.setPublished(true)` publishes it later.
     * Default: `true`, and `'listening'` fires once it is published.
     */
    publish?: boolean;
  };
}

/** The events of a server, with their arguments. */
export interface ServerEventMap {
  /** The server listens. */
  listening: [];
  /** A client connected. */
  connection: [socket: Socket];
  /** The server stopped listening and its last connection ended. */
  close: [];
  /** Listening, or accepting a connection, failed. */
  error: [error: Error];
  /**
   * A connection was dropped because `maxConnections` was reached, with
   * the addresses of both ends where they are known: for a direct
   * connection, and the client's for a server on an onion address that
   * gives circuit addresses.
   */
  drop: [
    data: {
      /** This end's address. */
      localAddress?: string;
      /** This end's port. */
      localPort?: number;
      /** This end's family, `'IPv4'` or `'IPv6'`. */
      localFamily?: string;
      /** The client's address. */
      remoteAddress?: string;
      /** The client's port. */
      remotePort?: number;
      /** The client's family, `'IPv4'` or `'IPv6'`. */
      remoteFamily?: string;
    },
  ];
}

/**
 * The controls of a server on an onion address, which this package's
 * servers have, Node's own HTTP, HTTPS, TLS and HTTP/2 servers among them.
 */
export interface OnionControls {
  /**
   * Publishes the server's onion address, or stops publishing it, while it
   * keeps running.
   *
   * @throws `ERR_SERVER_NOT_RUNNING` unless the server listens on an onion
   *   address.
   */
  setPublished(published: boolean): void;
  /**
   * Replaces the clients the server's onion address admits, while it keeps
   * listening.
   *
   * @throws `ERR_SERVER_NOT_RUNNING` unless the server listens on an onion
   *   address, `ERR_OUT_OF_RANGE` for fewer than 1 or more than
   *   `onion.MAX_CLIENTS` clients, and `ERR_UNDERNEATH_INVALID_CLIENTS` if
   *   the Tor client refuses them.
   */
  setClientAuth(clients: readonly ClientPublicKey[]): void;
}

/**
 * A server that accepts connections: on a private address of this machine,
 * a Unix socket, a named pipe, or an onion address.
 */
export class Server extends EventEmitter<ServerEventMap> implements OnionControls {
  /** Drops connections beyond this number, if set. */
  maxConnections: number | undefined;
  #session: Session | undefined;
  #allowHalfOpen: boolean;
  #pauseOnConnect: boolean;
  #highWaterMark: number | undefined;
  #native: NativeListener | undefined;
  #binding = false;
  #listening = false;
  #referenced = true;
  #connections = new Set<Socket>();
  // Listeners closing, whose ports are not yet free.
  #unbinding = 0;
  // Each listen() is an attempt of its own: a close, or a later listen,
  // makes what an earlier attempt finds out late count for nothing.
  #attempt = 0;
  #stopWatching: (() => void) | undefined;
  // What the latest listen() binds, for a close while it binds.
  #bound: Promise<NativeListener> | undefined;

  /**
   * Creates a server; `listen()` starts it. Takes the same arguments as
   * `net.createServer()`, which most code calls instead.
   */
  constructor(connectionListener?: (socket: Socket) => void);
  constructor(options?: ServerOpts, connectionListener?: (socket: Socket) => void);
  constructor(
    first?: ServerOpts | ((socket: Socket) => void) | null,
    second?: (socket: Socket) => void,
  ) {
    super();
    let options: ServerOpts;
    let connectionListener: ((socket: Socket) => void) | undefined;
    if (typeof first === 'function') {
      options = {};
      connectionListener = first;
    } else if (first === undefined || first === null) {
      options = {};
      connectionListener = second;
    } else if (typeof first === 'object') {
      options = first;
      connectionListener = second;
    } else {
      throw invalidArgType('options', 'of type object', first);
    }
    refuseHandleOptions(options);
    this.#session = options.session;
    this.#allowHalfOpen = options.allowHalfOpen ?? false;
    this.#pauseOnConnect = options.pauseOnConnect ?? false;
    const highWaterMark: unknown = options.highWaterMark;
    if (highWaterMark !== undefined) {
      if (typeof highWaterMark !== 'number') {
        throw invalidArgType('options.highWaterMark', 'of type number', highWaterMark);
      }
      if (!(highWaterMark >= 0)) {
        throw outOfRange('options.highWaterMark', '>= 0', highWaterMark);
      }
      this.#highWaterMark = highWaterMark;
    }
    if (connectionListener !== undefined) {
      this.on('connection', connectionListener);
    }
  }

  /** Whether the server is listening. */
  get listening(): boolean {
    return this.#listening;
  }

  /**
   * Starts listening. Takes the same arguments as `server.listen` in
   * `node:net`: options, a port and host, or a path, with an optional
   * backlog, then a listener for `'listening'`.
   *
   * @throws `ERR_INVALID_ARG_VALUE` for options with no `port`, `path` or
   *   `onion`, and for a handle or a file descriptor, `fd`, `handle` or
   *   `_handle`, on which a server of this package cannot listen.
   */
  listen(options: ListenOptions, listeningListener?: () => void): this;
  listen(
    port?: number | string,
    host?: string,
    backlog?: number,
    listeningListener?: () => void,
  ): this;
  listen(port?: number | string, host?: string, listeningListener?: () => void): this;
  listen(port?: number | string, backlog?: number, listeningListener?: () => void): this;
  listen(port?: number | string, listeningListener?: () => void): this;
  listen(path: string, backlog?: number, listeningListener?: () => void): this;
  listen(path: string, listeningListener?: () => void): this;
  listen(...args: unknown[]): this {
    const listener = typeof args.at(-1) === 'function' ? (args.pop() as () => void) : undefined;
    const options = listenArgs(args);
    if (this.#listening || this.#binding) {
      throw codedError(
        'ERR_SERVER_ALREADY_LISTEN',
        'Listen method has been called more than once without closing.',
      );
    }
    // As in `node:net`, a port or host that cannot be one throws at once;
    // the `onion` option's errors come as the server's `'error'`.
    if (options.path === undefined && options.onion === undefined) {
      if (options.host !== undefined && typeof options.host !== 'string') {
        throw invalidArgType('options.host', 'of type string', options.host);
      }
      portOf(options.port ?? 0, 'options.port');
    }
    if (listener !== undefined) {
      this.once('listening', listener);
    }
    if (options.signal !== undefined) {
      const signal = options.signal;
      if (signal.aborted) {
        // As `node:net` does: the server closes, and says so, at once.
        process.nextTick(() => this.close());
        return this;
      }
      const onAbort = (): void => {
        this.close();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.#stopWatching = () => {
        signal.removeEventListener('abort', onAbort);
      };
    }
    this.#binding = true;
    this.#attempt += 1;
    const attempt = this.#attempt;
    let context: ErrorContext;
    let binding: Promise<NativeListener>;
    try {
      const native = nativeSession(this.#session ?? defaultSession);
      if (options.path !== undefined) {
        context = { syscall: 'listen', address: options.path, port: -1 };
        binding =
          options.admit === undefined
            ? native.listenPath(options.path)
            : native.listenPath(options.path, accountsOf(options.admit));
      } else if (options.admit !== undefined) {
        throw invalidArgValue(
          'options.admit',
          options.admit,
          'is for a named pipe, with options.path',
        );
      } else if (options.onion !== undefined) {
        const key = nativeOnionKey(options.onion.key);
        const port = portOf(options.port, 'options.port');
        context = { syscall: 'listen', address: key.address, port };
        // The session decides whether the clients, defences and
        // publication asked for agree with those the address already runs
        // with, since they belong to the whole address.
        binding = native.listenOnion(key, port, onionOptions(options.onion));
      } else {
        const port = portOf(options.port ?? 0, 'options.port');
        const host = options.host ?? 'localhost';
        context = { syscall: 'listen', address: host, port };
        binding = native.listen(host, port);
      }
    } catch (failure) {
      this.#binding = false;
      this.#stopWatching?.();
      this.#stopWatching = undefined;
      const error = failure instanceof Error ? failure : fromNative(failure);
      process.nextTick(() => this.emit('error', error));
      return this;
    }
    const current = (): boolean => this.#attempt === attempt;
    const failed = (failure: unknown): void => {
      if (!current()) {
        return;
      }
      const report = (): void => {
        // Closed meanwhile: `close()` has said all there is to say.
        if (!current()) {
          return;
        }
        this.#binding = false;
        this.#native = undefined;
        this.#stopWatching?.();
        this.#stopWatching = undefined;
        this.emit('error', listenFailure(failure, context));
      };
      if (this.#native === undefined) {
        report();
      } else {
        // An onion address that was given up stays so while anything
        // listens on it: what listened is closed before the error is told,
        // so that a handler that listens again starts the address anew.
        this.#native.close().then(report, report);
      }
    };
    this.#bound = binding;
    binding.then((native) => {
      if (!current()) {
        // Closed while this bound: `close()` closes it.
        return;
      }
      this.#native = native;
      native.start((failure, stream) => {
        if (!current()) {
          // Accepted before close() and delivered after it: as in
          // `node:net`, a closed server emits no more connections, and the
          // client is let go, as one left in the backlog is.
          if (failure === null) {
            stream.destroy();
          }
          return;
        }
        if (failure !== null) {
          this.emit('error', fromNative(failure, { syscall: 'accept' }));
        } else {
          this.#accept(stream);
        }
      });
      const listening = (): void => {
        if (!current()) {
          return;
        }
        this.#binding = false;
        this.#listening = true;
        // As `node:net` does, on the next tick: an exception in a
        // `'listening'` listener is the application's, not a failure to
        // listen. A close in between keeps it from being emitted, as
        // `node:net` checks its handle.
        process.nextTick(() => {
          if (current()) {
            this.emit('listening');
          }
        });
      };
      // The listener waits until the address is published, it is given up,
      // which fails the server, or the listener closes. The wait follows
      // the server's `ref()` and `unref()`, set just after it starts.
      if (options.onion?.publish !== false) {
        native.reachable((failure) => {
          if (failure === null) {
            listening();
          } else {
            failed(failure);
          }
        });
      } else {
        listening();
      }
      if (!this.#referenced) {
        native.unref();
      }
    }, failed);
    return this;
  }

  #accept(native: NativeStream): void {
    if (this.maxConnections !== undefined && this.#connections.size >= this.maxConnections) {
      const { local, peer } = native;
      native.destroy();
      this.emit('drop', {
        ...(local === null
          ? {}
          : { localAddress: local.address, localPort: local.port, localFamily: local.family }),
        ...(peer === null
          ? {}
          : { remoteAddress: peer.address, remotePort: peer.port, remoteFamily: peer.family }),
      });
      return;
    }
    const onion = this.#native?.address.family === 'onion';
    const socket = accepted(
      native,
      onion,
      this.#allowHalfOpen,
      this.#highWaterMark,
      onion ? (this.#session ?? defaultSession) : undefined,
    );
    this.#connections.add(socket);
    socket.once('close', () => {
      this.#connections.delete(socket);
      this.#closeWhenDone();
    });
    if (this.#pauseOnConnect) {
      socket.pause();
    } else {
      // As `node:net` does, start reading at once, so that a socket nobody
      // reads still learns that its client ended and closes.
      socket.read(0);
    }
    this.emit('connection', socket);
  }

  /**
   * Where the server listens: an address, family and port; an onion
   * address with the family `'onion'`, as soon as it is bound; or the path
   * of a Unix socket or pipe. `null` before then.
   */
  address(): AddressInfo | string | null {
    const native = this.#native;
    if (native === undefined) {
      return null;
    }
    const { address, family, port } = native.address;
    return family === 'path' ? address : { address, family, port };
  }

  /**
   * Replaces the clients the server's onion address admits, while it keeps
   * listening: its connections continue, and a new descriptor, which only
   * the new clients can read, is published within a minute. A client whose
   * key is removed may still reach the address for a while from what it
   * read before, so an application that must turn a client away checks who
   * is at the other end in its own protocol.
   *
   * An address that admits any client can be limited to named ones this
   * way, but not opened again to any: for that, close every server on the
   * address and listen again without `onion.clientAuth`.
   *
   * @throws `ERR_SERVER_NOT_RUNNING` unless the server listens on an onion
   *   address, `ERR_OUT_OF_RANGE` for fewer than 1 or more than
   *   `onion.MAX_CLIENTS` clients, and `ERR_UNDERNEATH_INVALID_CLIENTS` if
   *   the Tor client refuses them.
   */
  setClientAuth(clients: readonly ClientPublicKey[]): void {
    const native = this.#native;
    if (native?.address.family !== 'onion') {
      throw codedError('ERR_SERVER_NOT_RUNNING', 'Server is not running on an onion address.');
    }
    const keys = clientsOf(clients, 'clients');
    try {
      nativeSession(this.#session ?? defaultSession).setOnionClients(native.address.address, keys);
    } catch (failure) {
      throw fromNative(failure);
    }
  }

  /**
   * Publishes the server's onion address, or stops publishing it, while it
   * keeps running. Unpublished, its listeners keep accepting and the
   * connections made go on; only new clients can no longer find it. A
   * descriptor already published cannot be withdrawn: a client that read it
   * can still reach the address until it expires, within three hours.
   *
   * @throws `ERR_SERVER_NOT_RUNNING` unless the server listens on an onion
   *   address.
   */
  setPublished(published: boolean): void {
    const native = this.#native;
    if (native?.address.family !== 'onion') {
      throw codedError('ERR_SERVER_NOT_RUNNING', 'Server is not running on an onion address.');
    }
    if (typeof published !== 'boolean') {
      throw invalidArgType('published', 'of type boolean', published);
    }
    try {
      nativeSession(this.#session ?? defaultSession).setOnionPublished(
        native.address.address,
        published,
      );
    } catch (failure) {
      throw fromNative(failure);
    }
  }

  /**
   * Stops accepting connections. `'close'` is emitted once the last open
   * connection has ended; `callback` is called then, or with an error if
   * the server was not listening.
   */
  close(callback?: (error?: Error) => void): this {
    const native = this.#native;
    if (native === undefined && !this.#binding) {
      // As `node:net` does, the server still emits `'close'` once it has
      // no connections, and the callback is called then, with the error.
      if (callback !== undefined) {
        this.once('close', () => {
          callback(codedError('ERR_SERVER_NOT_RUNNING', 'Server is not running.'));
        });
      }
      this.#closeWhenDone();
      return this;
    }
    if (callback !== undefined) {
      this.once('close', callback);
    }
    // A listener waiting for its onion address to be published is closed
    // here, and one still binding as it comes: the attempt counts for
    // nothing once it is closed.
    this.#attempt += 1;
    this.#stopWatching?.();
    this.#stopWatching = undefined;
    // 'close' waits until what listened is closed, so that its port is
    // free once the server says it is closed, as in `node:net`.
    const closing =
      native !== undefined
        ? native.close()
        : this.#bound?.then(
            (late) => late.close(),
            () => undefined,
          );
    if (closing !== undefined) {
      this.#unbinding += 1;
      void closing.finally(() => {
        this.#unbinding -= 1;
        this.#closeWhenDone();
      });
    }
    this.#bound = undefined;
    this.#native = undefined;
    this.#binding = false;
    this.#listening = false;
    this.#closeWhenDone();
    return this;
  }

  #closeWhenDone(): void {
    if (
      this.#native === undefined &&
      !this.#binding &&
      this.#unbinding === 0 &&
      this.#connections.size === 0
    ) {
      process.nextTick(() => this.emit('close'));
    }
  }

  /** Calls `callback` with the number of open connections. */
  getConnections(callback: (error: Error | null, count: number) => void): this {
    process.nextTick(callback, null, this.#connections.size);
    return this;
  }

  /** Keeps the event loop alive while the server listens, which is the default. */
  ref(): this {
    this.#referenced = true;
    this.#native?.ref();
    return this;
  }

  /**
   * Lets the process exit while the server listens, or waits for its onion
   * address to be published. Binding itself keeps the event loop alive
   * until it settles, as it may first wait for the session to join the Tor
   * network, which ends or fails.
   */
  unref(): this {
    this.#referenced = false;
    this.#native?.unref();
    return this;
  }

  /**
   * Whether the server has anything that `close()` would stop: a listener
   * binding, listening, or still closing.
   *
   * @internal
   */
  _hasWork(): boolean {
    return this.#binding || this.#native !== undefined || this.#unbinding > 0;
  }

  /** Closes the server and waits for `'close'`, for `await using`. */
  async [Symbol.asyncDispose](): Promise<void> {
    if (!this._hasWork()) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.close(() => {
        resolve();
      });
    });
  }
}

let described: Map<string, string> | undefined;

/**
 * Returns a failure to listen in Node's form, which also describes a
 * system error: `listen EADDRINUSE: address already in use 127.0.0.1:80`,
 * and for a path, `port` -1 and the path alone.
 */
function listenFailure(failure: unknown, context: ErrorContext): UnderneathError {
  const error = fromNative(failure, context);
  if (/^E[A-Z0-9_]+$/.test(error.code)) {
    described ??= new Map([...getSystemErrorMap().values()]);
    const description = described.get(error.code);
    const target =
      context.port === -1 ? context.address : `${String(context.address)}:${String(context.port)}`;
    error.message = `listen ${error.code}${description === undefined ? '' : `: ${description}`} ${String(target)}`;
  }
  return error;
}

/** Splits `listen`'s arguments, the listener taken off, as `node:net` does. */
function listenArgs(args: unknown[]): ListenOptions {
  const [first, second] = args;
  if (typeof first === 'object' && first !== null) {
    const options = first as ListenOptions & Record<string, unknown>;
    // A handle or a descriptor is one this process already has open, and a
    // listener of this package is always its own, behind the session's gate.
    if (
      options['fd'] !== undefined ||
      options['handle'] !== undefined ||
      options['_handle'] !== undefined
    ) {
      throw invalidArgValue(
        'options',
        first,
        'is not supported: a server of underneath/net cannot listen on a handle or a file descriptor',
      );
    }
    if (options.port === undefined && options.path === undefined && options.onion === undefined) {
      throw invalidArgValue('options', first, 'must have the property "port", "path" or "onion"');
    }
    return options;
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) {
    return { path: first };
  }
  if (
    first !== undefined &&
    first !== null &&
    typeof first !== 'number' &&
    typeof first !== 'string'
  ) {
    throw invalidArgValue('options', first, 'is invalid');
  }
  return {
    ...(first === undefined || first === null ? {} : { port: first }),
    ...(typeof second === 'string' ? { host: second } : {}),
  };
}

/**
 * Creates a server; `listen()` starts it.
 *
 * @example
 * ```ts
 * import { createServer } from 'underneath/net';
 *
 * const server = createServer((socket) => socket.pipe(socket));
 * server.listen(0, '127.0.0.1', () => console.log(server.address()));
 * ```
 */
export function createServer(connectionListener?: (socket: Socket) => void): Server;
export function createServer(
  options?: ServerOpts,
  connectionListener?: (socket: Socket) => void,
): Server;
export function createServer(
  first?: ServerOpts | ((socket: Socket) => void),
  second?: (socket: Socket) => void,
): Server {
  return typeof first === 'function' ? new Server(first) : new Server(first, second);
}

/** The module's members, as its default export, in the way `node:net` has one. */
export interface NetModule {
  /** The same as {@link Socket}. */
  Socket: typeof Socket;
  /** The same as {@link Server}. */
  Server: typeof Server;
  /** The same as {@link connect}. */
  connect: typeof connect;
  /** The same as {@link connect}. */
  createConnection: typeof connect;
  /** The same as {@link createServer}. */
  createServer: typeof createServer;
  /** The same as {@link isIP}. */
  isIP: typeof isIP;
  /** The same as {@link isIPv4}. */
  isIPv4: typeof isIPv4;
  /** The same as {@link isIPv6}. */
  isIPv6: typeof isIPv6;
}

/** The module, as `import net from 'underneath/net'` gives it. */
const net: NetModule = {
  Socket,
  Server,
  connect,
  createConnection,
  createServer,
  isIP,
  isIPv4,
  isIPv6,
};

// The default export is also a namespace of the module's types, as
// `node:net`'s is, so `net.Socket` names a type after `import net from`.
// The types are reached through `self`, since a name inside the namespace
// hides the module's own.
/* eslint-disable @typescript-eslint/no-namespace */
/** The module's types, under its default export, in the way `node:net` has them. */
declare namespace net {
  /** The same as {@link self.Socket}. */
  export type Socket = self.Socket;
  /** The same as {@link self.Server}. */
  export type Server = self.Server;
  /** The same as {@link self.AddressInfo}. */
  export type AddressInfo = self.AddressInfo;
  /** The same as {@link self.SocketConstructorOpts}. */
  export type SocketConstructorOpts = self.SocketConstructorOpts;
  /** The same as {@link self.TcpConnectOpts}. */
  export type TcpConnectOpts = self.TcpConnectOpts;
  /** The same as {@link self.IpcConnectOpts}. */
  export type IpcConnectOpts = self.IpcConnectOpts;
  /** The same as {@link self.SocketConnectOpts}. */
  export type SocketConnectOpts = self.SocketConnectOpts;
  /** The same as {@link self.NetConnectOpts}. */
  export type NetConnectOpts = self.NetConnectOpts;
  /** The same as {@link self.SocketReadyState}. */
  export type SocketReadyState = self.SocketReadyState;
  /** The same as {@link self.ServerOpts}. */
  export type ServerOpts = self.ServerOpts;
  /** The same as {@link self.ListenOptions}. */
  export type ListenOptions = self.ListenOptions;
  /** The same as {@link self.ServerEventMap}. */
  export type ServerEventMap = self.ServerEventMap;
  /** The same as {@link self.OnionControls}. */
  export type OnionControls = self.OnionControls;
}
/* eslint-enable @typescript-eslint/no-namespace */

export default net;

/** Returns the addon's options for an onion listener, or throws for one that cannot be used. */
function onionOptions(onion: NonNullable<ListenOptions['onion']>): NativeOnionOptions {
  const circuits: unknown = onion.clientAddresses;
  if (circuits !== undefined && circuits !== 'circuit') {
    throw invalidArgValue('options.onion.clientAddresses', circuits, "must be 'circuit'");
  }
  const publish: unknown = onion.publish;
  if (publish !== undefined && typeof publish !== 'boolean') {
    throw invalidArgType('options.onion.publish', 'of type boolean', publish);
  }
  const made: NativeOnionOptions = {
    circuitAddresses: circuits === 'circuit',
    unpublished: publish === false,
  };
  if (onion.clientAuth !== undefined) {
    made.clients = clientsOf(onion.clientAuth, 'options.onion.clientAuth');
  }
  if (onion.clientPadding !== undefined) {
    made.clientPadding = countOf(
      onion.clientPadding,
      'options.onion.clientPadding',
      0,
      MAX_CLIENTS,
    );
  }
  const rate: unknown = onion.introductionRate;
  if (rate !== undefined) {
    if (typeof rate !== 'object' || rate === null) {
      throw invalidArgType('options.onion.introductionRate', 'of type object', rate);
    }
    const { perSecond, burst } = rate as Record<string, unknown>;
    made.introductionRate = countOf(
      perSecond,
      'options.onion.introductionRate.perSecond',
      1,
      2 ** 31 - 1,
    );
    made.introductionBurst = countOf(burst, 'options.onion.introductionRate.burst', 1, 2 ** 31 - 1);
  }
  if (onion.introductionPoints !== undefined) {
    made.introductionPoints = countOf(
      onion.introductionPoints,
      'options.onion.introductionPoints',
      3,
      20,
    );
  }
  return made;
}

/** Returns the SIDs of the accounts a named pipe admits, or throws for a list that cannot be. */
function accountsOf(admit: unknown): string[] {
  if (!Array.isArray(admit)) {
    throw invalidArgType('options.admit', 'an instance of Array', admit);
  }
  if (admit.length === 0 || admit.length > 64) {
    throw outOfRange('options.admit.length', '>= 1 && <= 64', admit.length);
  }
  return admit.map((sid: unknown, index) => {
    if (typeof sid !== 'string') {
      throw invalidArgType(`options.admit[${String(index)}]`, 'of type string', sid);
    }
    if (!isSid(sid)) {
      throw invalidArgValue(
        `options.admit[${String(index)}]`,
        sid,
        'must be a SID, such as S-1-5-21-…',
      );
    }
    return sid;
  });
}

/**
 * Whether `text` is a SID in its canonical form, as Windows and the addon
 * read one: `S-1-`, an identifier authority of at most 48 bits, and one to
 * fifteen subauthorities of at most 32 bits each, every number in decimal
 * without leading zeros, 187 characters at most.
 */
function isSid(text: string): boolean {
  if (text.length > 187) {
    return false;
  }
  const [s, revision, authority, ...subauthorities] = text.split('-');
  // Fifteen digits at most, as the addon reads them, which a number holds exactly.
  const number = (part: string | undefined, most: number): boolean =>
    part !== undefined && /^(0|[1-9]\d{0,14})$/.test(part) && Number(part) <= most;
  return (
    s === 'S' &&
    revision === '1' &&
    number(authority, 2 ** 48 - 1) &&
    subauthorities.length >= 1 &&
    subauthorities.length <= 15 &&
    subauthorities.every((part) => number(part, 2 ** 32 - 1))
  );
}

/** Returns the bytes of each client public key, or throws for a list that cannot be admitted. */
function clientsOf(clients: unknown, name: string): Buffer[] {
  if (!Array.isArray(clients)) {
    throw invalidArgType(name, 'an instance of Array', clients);
  }
  if (clients.length === 0 || clients.length > MAX_CLIENTS) {
    throw outOfRange(`${name}.length`, `>= 1 && <= ${String(MAX_CLIENTS)}`, clients.length);
  }
  return clients.map((client: unknown, index) =>
    clientPublicKeyBytes(client, `${name}[${String(index)}]`),
  );
}

/** Returns `value` if it is a whole number from `least` to `most`. */
function countOf(value: unknown, name: string, least: number, most: number): number {
  if (typeof value !== 'number') {
    throw invalidArgType(name, 'of type number', value);
  }
  if (!Number.isInteger(value) || value < least || value > most) {
    throw outOfRange(name, `an integer >= ${String(least)} && <= ${String(most)}`, value);
  }
  return value;
}
