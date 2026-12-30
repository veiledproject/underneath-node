/**
 * `underneath/dgram`: UDP sockets in the shape of `node:dgram`, for this
 * machine and the local network.
 *
 * Tor carries no datagrams, so a socket of this module never reaches the
 * internet. It sends only to private addresses (loopback, the private
 * ranges of the local network, link-local and unique local addresses),
 * and the session's gate admits or refuses each destination: an admitted
 * host is reported as an `'exposure'` event, and a refused one fails with
 * `ERR_UNDERNEATH_REFUSED`. A socket remembers the last 256 hosts it
 * reported and, after a first burst, reports at most one new host a
 * second, so the events are a warning, not a full record. A datagram that arrives from a public
 * address came from outside Tor; it is dropped, and the session emits
 * `'dropped'`.
 *
 * A socket is bound to one private address, never to every interface,
 * which would take datagrams from public ones too. Broadcast and
 * multicast reach every machine on a network or in a group, so a socket
 * never sends to a broadcast address or a multicast group, and never
 * joins a group.
 *
 * @packageDocumentation
 * @module underneath/dgram
 */

import { EventEmitter } from 'node:events';

import type { NativeAddress, NativeDatagram, NativeUdpSocket } from './binding.ts';
import {
  codedError,
  errnoOf,
  type ErrorContext,
  fromNative,
  invalidArgType,
  invalidArgValue,
  type UnderneathError,
} from './errors.ts';
import { isIP } from './ip.ts';
import type { AddressInfo } from './net.ts';
import { defaultSession, nativeSession, type Session } from './session.ts';
import type * as self from './dgram.ts';

export type { AddressInfo };

/** The kind of a socket: `'udp4'` for IPv4, `'udp6'` for IPv6. */
export type SocketType = 'udp4' | 'udp6';

/**
 * Looks up `hostname` for a socket's `lookup` option, in the shape of
 * `dns.lookup`, calling `callback` with one address.
 */
export type LookupFunction = (
  hostname: string,
  options: { family: number },
  callback: (error: Error | null, address: string, family: number) => void,
) => void;

/** Options of `createSocket`. */
export interface SocketOptions {
  /** The kind of socket. */
  type: SocketType;
  /**
   * Accepted for code written for `node:dgram`, and has no effect: the
   * socket binds its address alone, as with `false`.
   */
  reuseAddr?: boolean;
  /** Accepted, and has no effect, as `reuseAddr`. */
  reusePort?: boolean;
  /**
   * Accepted, and has no effect: a socket is bound to one address, never
   * to every interface, so a `udp6` socket takes IPv6 datagrams alone.
   */
  ipv6Only?: boolean;
  /** The size `getRecvBufferSize()` reports; it has no other effect. */
  recvBufferSize?: number;
  /** The size `getSendBufferSize()` reports; it has no other effect. */
  sendBufferSize?: number;
  /**
   * Looks up the names given to `bind`, `send` and `connect`. It is not
   * called for an address, which is used as it is, nor for `localhost`,
   * which is the loopback address of the socket's family. Default: none,
   * so that a name goes to the session, which knows `localhost` and the
   * application's own names, and never looks one up through Tor for a
   * datagram.
   */
  lookup?: LookupFunction;
  /** Closes the socket when aborted. */
  signal?: AbortSignal;
  /** The session the socket sends through. Default: `defaultSession`. */
  session?: Session;
}

/** Where `bind` binds the socket. */
export interface BindOptions {
  /** The port; `0` or absent for any free port. */
  port?: number;
  /**
   * The address: a private address of this machine, or `localhost`.
   * Default: the loopback address of the socket's family, `127.0.0.1` or
   * `::1`.
   */
  address?: string;
  /** Accepted for code written for `node:dgram`, and has no effect. */
  exclusive?: boolean;
}

/** Who sent a datagram, as the `'message'` event reports it. */
export interface RemoteInfo {
  /** The sender's address. */
  address: string;
  /** `'IPv4'` or `'IPv6'`. */
  family: 'IPv4' | 'IPv6';
  /** The sender's port. */
  port: number;
  /** The length of the datagram, in bytes. */
  size: number;
}

/** The events of a socket, with their arguments. */
export interface SocketEventMap {
  /** The socket has closed. */
  close: [];
  /** The socket has connected to its peer. */
  connect: [];
  /** Something failed: binding, a send without a callback, or a receive. */
  error: [error: Error];
  /** The socket is bound, and receives datagrams. */
  listening: [];
  /** A datagram arrived. */
  message: [msg: Buffer, rinfo: RemoteInfo];
}

/** A message `send` takes: bytes, a string, or a list of them sent as one datagram. */
export type Message =
  string | NodeJS.ArrayBufferView | readonly (string | NodeJS.ArrayBufferView)[];

/** The callback of `send`: an error, or `null` and the number of bytes sent. */
export type SendCallback = (error: Error | null, bytes: number) => void;

type BindState = 'unbound' | 'binding' | 'bound' | 'closed';
type ConnectState = 'disconnected' | 'connecting' | 'connected';

/** One attempt to bind a socket. */
interface Bind {
  /**
   * The socket once bound, or `undefined` if binding failed or the socket
   * was closed. Never rejects, or nothing queued after it would run.
   */
  ready: Promise<NativeUdpSocket | undefined>;
  /** Why it failed, for what waited on it. */
  failure: Error | undefined;
}

/** The most bytes UDP carries in one datagram. */
const MOST_DATAGRAM = 65_507;

/** Returns Node's error for a socket that has been closed. */
function notRunning(): UnderneathError {
  return codedError('ERR_SOCKET_DGRAM_NOT_RUNNING', 'Not running');
}

/** Returns Node's error for a system failure of `syscall`, such as `setTTL EBADF`. */
function systemError(code: string, syscall: string): UnderneathError {
  return codedError(code, `${syscall} ${code}`, { syscall });
}

/** Returns the error for what a socket of this package never does. */
function never(what: string): UnderneathError {
  return codedError('ERR_UNDERNEATH_UNSUPPORTED', `${what} cannot be done through Tor`);
}

/**
 * A UDP socket on a private address, with the members of `dgram.Socket`.
 *
 * It is not a subclass of `dgram.Socket`. Where a member cannot mean what
 * it means in Node.js, it does as little as is true rather than throw, so
 * the code that calls it keeps working; what would break the guarantee
 * fails instead:
 *
 * - `bind()` without an address binds the loopback address of the
 *   socket's family, not every interface, and a socket bound by its first
 *   `send` or `connect` takes the local address that reaches the
 *   destination: `address()` then reports that address, never `0.0.0.0`.
 * - `setBroadcast(true)`, `addMembership` and `addSourceSpecificMembership`
 *   fail with `ERR_UNDERNEATH_UNSUPPORTED`, and a datagram to a multicast
 *   group or the broadcast address fails. `setBroadcast(false)` does
 *   nothing, and `dropMembership` fails as in Node.js for a group the
 *   socket has not joined.
 * - `setMulticastTTL`, `setMulticastLoopback` and `setMulticastInterface`
 *   check their arguments and do nothing, since no datagram goes to a
 *   group.
 * - `setRecvBufferSize` and `setSendBufferSize` do nothing; the getters
 *   report the size last set, or `0` if none was. The options `reuseAddr`,
 *   `reusePort` and `ipv6Only` have no effect.
 * - `disconnect()` closes the socket and binds another to the same
 *   address and port, since the system offers no way back from a connect
 *   here. Datagrams that arrive in between are lost, and if the address
 *   cannot be bound again, the socket emits `'error'` and `'close'`.
 *
 * @example
 * ```ts
 * import { Socket } from 'underneath/dgram';
 *
 * const server = new Socket('udp6');
 * server.bind(0, '::1', () => {
 *   const client = new Socket('udp6');
 *   client.connect(server.address().port, '::1', () => {
 *     client.send('to my peer alone');
 *   });
 *   server.on('message', (msg, rinfo) => {
 *     console.log(msg.toString(), 'from', rinfo.address);
 *     client.close();
 *     server.close();
 *   });
 * });
 * ```
 */
export class Socket extends EventEmitter {
  /** The socket's kind. */
  readonly type: SocketType;
  #family: 4 | 6;
  #session: Session;
  #lookup: LookupFunction | undefined;
  #native: NativeUdpSocket | undefined;
  #bindState: BindState = 'unbound';
  #connectState: ConnectState = 'disconnected';
  #peer: NativeAddress | undefined;
  /** The bind under way or done, or `undefined` while the socket is unbound. */
  #bind: Bind | undefined;
  /** What was asked of the socket, done in order. */
  #queue: Promise<void> = Promise.resolve();
  #queuedCount = 0;
  #queuedSize = 0;
  #referenced = true;
  #recvBufferSize: number;
  #sendBufferSize: number;
  /** Removes the socket's listener from the abort signal. */
  #unlistenAbort: (() => void) | undefined;

  /**
   * Creates a socket; `bind()`, or the first `send()` or `connect()`, binds
   * it. Most code calls `dgram.createSocket()` instead.
   *
   * @throws `ERR_SOCKET_BAD_TYPE` for a type other than `'udp4'` and
   *   `'udp6'`, `ERR_INVALID_ARG_TYPE` for an option of the wrong type, and
   *   `ERR_INVALID_ARG_VALUE` for `sendBlockList` and `receiveBlockList`.
   */
  constructor(
    type: SocketType | SocketOptions,
    listener?: (msg: Buffer, rinfo: RemoteInfo) => void,
  ) {
    super();
    const options: SocketOptions = typeof type === 'string' ? { type } : type;
    if (typeof options !== 'object' || (options as unknown) === null) {
      throw invalidArgType('options', 'of type object', options);
    }
    const kind: unknown = options.type;
    if (kind !== 'udp4' && kind !== 'udp6') {
      throw codedError(
        'ERR_SOCKET_BAD_TYPE',
        'Bad socket type specified. Valid types are: udp4, udp6',
      );
    }
    this.type = options.type;
    this.#family = options.type === 'udp4' ? 4 : 6;
    this.#session = options.session ?? defaultSession;
    if (options.lookup !== undefined && typeof options.lookup !== 'function') {
      throw invalidArgType('options.lookup', 'of type function', options.lookup);
    }
    for (const name of ['sendBlockList', 'receiveBlockList'] as const) {
      const given = (options as Partial<Record<typeof name, unknown>>)[name];
      if (given !== undefined && given !== null) {
        throw invalidArgValue(
          `options.${name}`,
          given,
          'is not supported: check the addresses in the application',
        );
      }
    }
    this.#lookup = options.lookup;
    this.#recvBufferSize = sizeOf(options.recvBufferSize);
    this.#sendBufferSize = sizeOf(options.sendBufferSize);
    if (listener !== undefined) {
      this.on('message', listener);
    }
    const signal = options.signal;
    if (signal !== undefined) {
      if (signal.aborted) {
        process.nextTick(() => {
          this.#closeOnAbort();
        });
      } else {
        const onAbort = (): void => {
          this.#closeOnAbort();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        // A closed socket lets go of the signal, which may live far longer.
        this.#unlistenAbort = () => {
          signal.removeEventListener('abort', onAbort);
        };
      }
    }
  }

  // Each method that takes an event names it from the socket's events
  // alone, whatever the installed declarations of Node.js allow, so a
  // misspelt event fails to compile rather than never firing.

  /** Adds `listener` for the socket's event `event`. */
  override on<K extends keyof SocketEventMap>(
    event: K,
    listener: (...args: SocketEventMap[K]) => void,
  ): this {
    return super.on(event, listener as never);
  }

  /** Adds `listener` for the next time the socket emits `event`. */
  override once<K extends keyof SocketEventMap>(
    event: K,
    listener: (...args: SocketEventMap[K]) => void,
  ): this {
    return super.once(event, listener as never);
  }

  /** Removes `listener` for the socket's event `event`. */
  override off<K extends keyof SocketEventMap>(
    event: K,
    listener: (...args: SocketEventMap[K]) => void,
  ): this {
    return super.off(event, listener as never);
  }

  /** Adds `listener` for the socket's event `event`, as `on()` does. */
  override addListener<K extends keyof SocketEventMap>(
    event: K,
    listener: (...args: SocketEventMap[K]) => void,
  ): this {
    return super.addListener(event, listener as never);
  }

  /** Removes `listener` for the socket's event `event`, as `off()` does. */
  override removeListener<K extends keyof SocketEventMap>(
    event: K,
    listener: (...args: SocketEventMap[K]) => void,
  ): this {
    return super.removeListener(event, listener as never);
  }

  /** Adds `listener` for `event` before the others. */
  override prependListener<K extends keyof SocketEventMap>(
    event: K,
    listener: (...args: SocketEventMap[K]) => void,
  ): this {
    return super.prependListener(event, listener as never);
  }

  /** Adds `listener` for the next `event`, before the others. */
  override prependOnceListener<K extends keyof SocketEventMap>(
    event: K,
    listener: (...args: SocketEventMap[K]) => void,
  ): this {
    return super.prependOnceListener(event, listener as never);
  }

  /**
   * Binds the socket to a port and a private address of this machine, then
   * emits `'listening'`. Takes the same arguments as `socket.bind` in
   * `node:dgram`; a failure is emitted as `'error'`.
   *
   * @throws `ERR_SOCKET_ALREADY_BOUND` if the socket is bound or binding,
   *   and `ERR_SOCKET_DGRAM_NOT_RUNNING` once it is closed.
   */
  bind(port?: number, address?: string, callback?: () => void): this;
  bind(port?: number, callback?: () => void): this;
  bind(callback?: () => void): this;
  bind(options: BindOptions, callback?: () => void): this;
  bind(...args: unknown[]): this {
    this.#healthCheck();
    if (this.#bindState !== 'unbound') {
      throw codedError('ERR_SOCKET_ALREADY_BOUND', 'Socket is already bound');
    }
    const callback = typeof args.at(-1) === 'function' ? (args.pop() as () => void) : undefined;
    const [first, second] = args;
    let port: unknown;
    let address: unknown;
    if (typeof first === 'object' && first !== null) {
      const options = first as BindOptions & { fd?: unknown };
      if (options.fd !== undefined) {
        throw never('a socket bound to a file descriptor, which the gate never saw,');
      }
      port = options.port;
      address = options.address;
    } else {
      port = first;
      address = second;
    }
    if (
      address !== undefined &&
      address !== null &&
      address !== '' &&
      typeof address !== 'string'
    ) {
      throw invalidArgType('address', 'of type string', address);
    }
    const host = typeof address === 'string' && address !== '' ? address : this.#loopback();
    if (callback !== undefined) {
      const onError = (): void => {
        this.removeListener('listening', onListening);
      };
      const onListening = (): void => {
        (this as EventEmitter).removeListener(EventEmitter.errorMonitor, onError);
        callback.call(this);
      };
      this.once('listening', onListening);
      // As in `node:dgram`, watching for the error does not handle it.
      (this as EventEmitter).once(EventEmitter.errorMonitor, onError);
    }
    const number = bindPort(port);
    const context: ErrorContext = {
      syscall: 'bind',
      address: host,
      ...(number === undefined ? {} : { port: number }),
    };
    this.#startBind(
      context,
      async () => {
        if (number === undefined) {
          throw systemError('EINVAL', 'bind');
        }
        const resolved = await this.#resolve(host);
        context.address = resolved;
        return nativeSession(this.#session).bindUdp(resolved, number, this.#family);
      },
      (error) => this.emit('error', error),
    );
    return this;
  }

  /**
   * Sends one datagram. Takes the same arguments as `socket.send` in
   * `node:dgram`: the message, an optional offset and length, then the port
   * and address, which a connected socket leaves out, and a callback. The
   * address defaults to the loopback address of the socket's family.
   *
   * An unbound socket is bound first, to the local address that reaches the
   * destination. A failure goes to `callback`, or is emitted as `'error'`
   * without one: `ERR_UNDERNEATH_REFUSED` where the gate refuses the
   * destination, and `ERR_UNDERNEATH_UNSUPPORTED` for a public address, a
   * multicast group, the broadcast address, or a name the session does not
   * know, since Tor carries no datagrams.
   *
   * @throws `ERR_SOCKET_BAD_PORT`, `ERR_INVALID_ARG_TYPE` or
   *   `ERR_BUFFER_OUT_OF_BOUNDS` for an argument that cannot be used,
   *   `ERR_SOCKET_DGRAM_IS_CONNECTED` for an address given to a connected
   *   socket, and `ERR_SOCKET_DGRAM_NOT_RUNNING` once the socket is closed.
   */
  send(
    msg: Message,
    offset: number,
    length: number,
    port?: number,
    address?: string,
    callback?: SendCallback,
  ): void;
  send(msg: Message, offset: number, length: number, port?: number, callback?: SendCallback): void;
  send(msg: Message, offset: number, length: number, callback?: SendCallback): void;
  send(msg: Message, port?: number, address?: string, callback?: SendCallback): void;
  send(msg: Message, port?: number, callback?: SendCallback): void;
  send(msg: Message, callback?: SendCallback): void;
  send(...args: unknown[]): void {
    const [, offset, length] = args;
    let [buffer, , , port, address, callback] = args;
    const connected = this.#connectState === 'connected';
    if (!connected) {
      if (Boolean(address) || (Boolean(port) && typeof port !== 'function')) {
        buffer = slice(buffer, offset, length);
      } else {
        callback = port;
        port = offset;
        address = length;
      }
    } else {
      if (typeof length === 'number') {
        buffer = slice(buffer, offset, length);
        if (typeof port === 'function') {
          callback = port;
          port = undefined;
        }
      } else {
        callback = offset;
      }
      if (Boolean(port) || Boolean(address)) {
        throw codedError('ERR_SOCKET_DGRAM_IS_CONNECTED', 'Already connected');
      }
    }
    const data = concat(buffer);
    this.#healthCheck();
    let number: number | undefined;
    if (!connected) {
      number = destinationPort(port);
    }
    if (typeof address === 'function') {
      callback = address;
      address = undefined;
    } else if (address !== undefined && address !== null && typeof address !== 'string') {
      throw invalidArgType('address', 'of type string', address);
    }
    const done = typeof callback === 'function' ? (callback as SendCallback) : undefined;
    const host =
      typeof address === 'string' && address !== '' ? address : connected ? '' : this.#loopback();
    const context: ErrorContext = connected
      ? { syscall: 'send' }
      : { syscall: 'send', address: host, ...(number === undefined ? {} : { port: number }) };
    const fail = (error: Error): void => {
      if (done !== undefined) {
        done(error, 0);
      } else {
        this.emit('error', error);
      }
    };
    // The destination is resolved once, for the bind and the send both, as
    // `node:dgram` resolves it once.
    let resolving: Promise<string> | undefined;
    const resolve = (): Promise<string> => (resolving ??= this.#resolve(host));
    const initiated = !connected && this.#bindState === 'unbound';
    if (initiated) {
      this.#startBind(
        context,
        async () => {
          const resolved = await resolve();
          context.address = resolved;
          this.#checkDestination(context);
          return nativeSession(this.#session).bindUdpFor(resolved, number ?? 0, this.#family);
        },
        fail,
      );
    }
    this.#queuedCount += 1;
    this.#queuedSize += data.length;
    let counted = true;
    const sent = (): void => {
      if (counted) {
        counted = false;
        this.#queuedCount -= 1;
        this.#queuedSize -= data.length;
      }
    };
    this.#enqueue(
      async (native) => {
        let bytes: number;
        try {
          if (data.length > MOST_DATAGRAM) {
            throw systemError('EMSGSIZE', 'send');
          }
          if (connected) {
            bytes = await native.send(data);
          } else {
            const resolved = await resolve();
            context.address = resolved;
            this.#checkDestination(context);
            bytes = await native.send(data, resolved, number);
          }
        } catch (failure) {
          sent();
          if (this.#bindState !== 'closed') {
            apart(() => {
              fail(fromNative(failure, context));
            });
          } else if (done !== undefined) {
            // A closed socket emits no more errors; the callback still
            // learns what became of its datagram.
            process.nextTick(done, fromNative(failure, context), 0);
          }
          return;
        }
        sent();
        // Outside the transport's work, as Node.js calls it: an exception in
        // the callback is the application's, uncaught, and neither reported
        // as a failure to send nor in the way of the sends after it.
        if (done !== undefined) {
          process.nextTick(done, null, bytes);
        }
      },
      (failure) => {
        sent();
        if (done === undefined) {
          return;
        }
        if (failure === undefined) {
          // The socket closed before it was bound.
          done(notRunning(), 0);
        } else if (!initiated) {
          // A send that waited on a bind another call started, which
          // failed, fails with it; the call that started it has its error
          // already.
          done(failure, 0);
        }
      },
      true,
    );
  }

  /**
   * Connects the socket to `port` and `address`, a private address the gate
   * admits, then emits `'connect'`: the socket then sends to that peer
   * alone, and takes datagrams from it alone. The address defaults to the
   * loopback address of the socket's family. A failure goes to `callback`,
   * or is emitted as `'error'` without one.
   *
   * @throws `ERR_SOCKET_BAD_PORT` for a port that cannot be used,
   *   `ERR_SOCKET_DGRAM_IS_CONNECTED` if the socket is connected or
   *   connecting, and `ERR_SOCKET_DGRAM_NOT_RUNNING` once it is closed.
   */
  connect(port: number, address?: string, callback?: () => void): void;
  connect(port: number, callback: () => void): void;
  connect(port: unknown, address?: unknown, callback?: unknown): void {
    const number = destinationPort(port);
    if (typeof address === 'function') {
      callback = address;
      address = undefined;
    } else if (address !== undefined && address !== null && typeof address !== 'string') {
      throw invalidArgType('address', 'of type string', address);
    }
    this.#healthCheck();
    if (this.#connectState !== 'disconnected') {
      throw codedError('ERR_SOCKET_DGRAM_IS_CONNECTED', 'Already connected');
    }
    const done = typeof callback === 'function' ? (callback as (error?: Error) => void) : undefined;
    if (done !== undefined) {
      this.once('connect', done);
    }
    this.#connectState = 'connecting';
    const host = typeof address === 'string' && address !== '' ? address : this.#loopback();
    const context: ErrorContext = { syscall: 'connect', address: host, port: number };
    const fail = (error: Error): void => {
      this.#connectState = 'disconnected';
      if (done !== undefined) {
        this.removeListener('connect', done);
        done(error);
      } else {
        this.emit('error', error);
      }
    };
    let resolving: Promise<string> | undefined;
    const resolve = (): Promise<string> => (resolving ??= this.#resolve(host));
    const initiated = this.#bindState === 'unbound';
    if (initiated) {
      this.#startBind(
        context,
        async () => {
          const resolved = await resolve();
          context.address = resolved;
          this.#checkDestination(context);
          return nativeSession(this.#session).bindUdpFor(resolved, number, this.#family);
        },
        fail,
      );
    }
    this.#enqueue(
      async (native) => {
        try {
          const resolved = await resolve();
          context.address = resolved;
          this.#checkDestination(context);
          this.#peer = await native.connect(resolved, number);
        } catch (failure) {
          if (this.#bindState !== 'closed') {
            apart(() => {
              fail(fromNative(failure, context));
            });
          }
          return;
        }
        if (this.#bindState === 'closed') {
          return;
        }
        this.#connectState = 'connected';
        process.nextTick(() => this.emit('connect'));
      },
      (failure) => {
        if (initiated && failure !== undefined) {
          // `fail` has told the application, whose callback may have
          // connected the socket again: that connection is not this one's.
          return;
        }
        this.#connectState = 'disconnected';
        if (done !== undefined) {
          this.removeListener('connect', done);
          if (failure !== undefined) {
            done(failure);
          }
        }
      },
    );
  }

  /**
   * Disconnects the socket from its peer, so that it sends to any address
   * again. The socket is closed and another bound to the same address and
   * port. If that fails, the socket emits the failure as `'error'`, then
   * `'close'`, and is closed.
   *
   * @throws `ERR_SOCKET_DGRAM_NOT_CONNECTED` unless the socket is
   *   connected, and `ERR_SOCKET_DGRAM_NOT_RUNNING` once it is closed.
   */
  disconnect(): void {
    this.#healthCheck();
    if (this.#connectState !== 'connected') {
      throw codedError('ERR_SOCKET_DGRAM_NOT_CONNECTED', 'Not connected');
    }
    this.#connectState = 'disconnected';
    this.#peer = undefined;
    this.#enqueue(async (native) => {
      try {
        await native.disconnect();
      } catch (failure) {
        if (this.#bindState !== 'closed') {
          // The addon could not bind the socket again at its address, and
          // has closed it: the socket is closed, as after close().
          this.#bindState = 'closed';
          this.#native = undefined;
          this.#unlistenAbort?.();
          this.#unlistenAbort = undefined;
          apart(() => this.emit('error', fromNative(failure, { syscall: 'connect' })));
          apart(() => this.emit('close'));
        }
      }
    });
  }

  /**
   * Closes the socket, then emits `'close'`; `callback` is called then.
   * The socket takes no more calls at once. Datagrams `send()` was given
   * on a bound socket are sent first, as Node.js has sent them by then; a
   * send still waiting for the socket to be bound is dropped, and its
   * callback called with `ERR_SOCKET_DGRAM_NOT_RUNNING`.
   *
   * @throws `ERR_SOCKET_DGRAM_NOT_RUNNING` if the socket is already closed.
   */
  close(callback?: () => void): this {
    this.#healthCheck();
    if (typeof callback === 'function') {
      this.once('close', callback);
    }
    this.#bindState = 'closed';
    this.#connectState = 'disconnected';
    this.#unlistenAbort?.();
    this.#unlistenAbort = undefined;
    const native = this.#native;
    this.#native = undefined;
    // What was asked before runs first: the sends of a bound socket go out
    // before the socket under them closes.
    void this.#queue.then(() => {
      native?.close();
      process.nextTick(() => this.emit('close'));
    });
    return this;
  }

  /** Closes the socket and waits for `'close'`, for `await using`. */
  async [Symbol.asyncDispose](): Promise<void> {
    if (this.#bindState === 'closed') {
      return;
    }
    await new Promise<void>((resolve) => {
      this.close(resolve);
    });
  }

  /**
   * Returns the address, family and port the socket is bound to.
   *
   * @throws `EBADF` before the socket is bound, and
   *   `ERR_SOCKET_DGRAM_NOT_RUNNING` once it is closed.
   */
  address(): AddressInfo {
    this.#healthCheck();
    const native = this.#native;
    if (native === undefined) {
      throw systemError('EBADF', 'getsockname');
    }
    const { address, family, port } = native.address;
    return { address, family, port };
  }

  /**
   * Returns the address, family and port of the socket's peer.
   *
   * @throws `ERR_SOCKET_DGRAM_NOT_CONNECTED` unless the socket is
   *   connected, and `ERR_SOCKET_DGRAM_NOT_RUNNING` once it is closed.
   */
  remoteAddress(): AddressInfo {
    this.#healthCheck();
    const peer = this.#peer;
    if (this.#connectState !== 'connected' || peer === undefined) {
      throw codedError('ERR_SOCKET_DGRAM_NOT_CONNECTED', 'Not connected');
    }
    return { address: peer.address, family: peer.family, port: peer.port };
  }

  /** Keeps the event loop alive while the socket is bound, which is the default. */
  ref(): this {
    this.#referenced = true;
    this.#native?.ref();
    return this;
  }

  /** Lets the process exit while the socket is bound. */
  unref(): this {
    this.#referenced = false;
    this.#native?.unref();
    return this;
  }

  /**
   * Sets the TTL of the datagrams the socket sends, from 1 to 255, and
   * returns it.
   *
   * @throws `ERR_INVALID_ARG_TYPE` for a TTL that is not a number, `EINVAL`
   *   for one out of range, and `EBADF` before the socket is bound.
   */
  setTTL(ttl: number): number {
    if (typeof ttl !== 'number') {
      throw invalidArgType('ttl', 'of type number', ttl);
    }
    const native = this.#bound('setTTL');
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > 255) {
      throw systemError('EINVAL', 'setTTL');
    }
    try {
      native.setTtl(ttl);
    } catch (failure) {
      throw fromNative(failure, { syscall: 'setTTL' });
    }
    return ttl;
  }

  /**
   * Turns broadcast off, which it always is. Broadcast reaches every
   * machine on a network, so it is never turned on.
   *
   * @throws `ERR_UNDERNEATH_UNSUPPORTED` for `true`, and `EBADF` before the
   *   socket is bound.
   */
  setBroadcast(flag: boolean): void {
    this.#bound('setBroadcast');
    if (flag) {
      throw never('broadcast, which reaches every machine on a network,');
    }
  }

  /**
   * Refuses to join a multicast group, which reaches every machine in the
   * group.
   *
   * @throws `ERR_MISSING_ARGS` without a group, `ERR_UNDERNEATH_UNSUPPORTED`
   *   with one, and `ERR_SOCKET_DGRAM_NOT_RUNNING` once the socket is
   *   closed.
   */
  addMembership(multicastAddress: string, multicastInterface?: string): void {
    this.#healthCheck();
    if (!multicastAddress) {
      throw missingArgs('multicastAddress');
    }
    if (multicastInterface !== undefined) {
      checkString(multicastInterface, 'multicastInterface');
    }
    throw never(
      `joining the multicast group ${multicastAddress}, which reaches every machine in it,`,
    );
  }

  /**
   * Fails as in Node.js for a group the socket has not joined, which is
   * every group.
   *
   * @throws `ERR_MISSING_ARGS` without a group, and `EADDRNOTAVAIL` with
   *   one.
   */
  dropMembership(multicastAddress: string, multicastInterface?: string): void {
    this.#healthCheck();
    if (!multicastAddress) {
      throw missingArgs('multicastAddress');
    }
    if (multicastInterface !== undefined) {
      checkString(multicastInterface, 'multicastInterface');
    }
    throw systemError('EADDRNOTAVAIL', 'dropMembership');
  }

  /**
   * Refuses to join a source-specific multicast group, as `addMembership`
   * does.
   *
   * @throws `ERR_INVALID_ARG_TYPE` for an address that is not a string, and
   *   `ERR_UNDERNEATH_UNSUPPORTED` otherwise.
   */
  addSourceSpecificMembership(
    sourceAddress: string,
    groupAddress: string,
    multicastInterface?: string,
  ): void {
    this.#healthCheck();
    checkString(sourceAddress, 'sourceAddress');
    checkString(groupAddress, 'groupAddress');
    if (multicastInterface !== undefined) {
      checkString(multicastInterface, 'multicastInterface');
    }
    throw never(`joining the multicast group ${groupAddress}, which reaches every machine in it,`);
  }

  /**
   * Fails as in Node.js for a group the socket has not joined, as
   * `dropMembership` does.
   *
   * @throws `ERR_INVALID_ARG_TYPE` for an address that is not a string, and
   *   `EADDRNOTAVAIL` otherwise.
   */
  dropSourceSpecificMembership(
    sourceAddress: string,
    groupAddress: string,
    multicastInterface?: string,
  ): void {
    this.#healthCheck();
    checkString(sourceAddress, 'sourceAddress');
    checkString(groupAddress, 'groupAddress');
    if (multicastInterface !== undefined) {
      checkString(multicastInterface, 'multicastInterface');
    }
    throw systemError('EADDRNOTAVAIL', 'dropSourceSpecificMembership');
  }

  /**
   * Checks a multicast TTL, from 0 to 255, and returns it. It has no effect,
   * since no datagram goes to a group.
   *
   * @throws `ERR_INVALID_ARG_TYPE` for a TTL that is not a number, `EINVAL`
   *   for one out of range, and `EBADF` before the socket is bound.
   */
  setMulticastTTL(ttl: number): number {
    if (typeof ttl !== 'number') {
      throw invalidArgType('ttl', 'of type number', ttl);
    }
    this.#bound('setMulticastTTL');
    if (!Number.isInteger(ttl) || ttl < 0 || ttl > 255) {
      throw systemError('EINVAL', 'setMulticastTTL');
    }
    return ttl;
  }

  /**
   * Returns `flag`. It has no effect, since no datagram goes to a group.
   *
   * @throws `EBADF` before the socket is bound.
   */
  setMulticastLoopback(flag: boolean): boolean {
    this.#bound('setMulticastLoopback');
    return flag;
  }

  /**
   * Checks the interface's address. It has no effect, since no datagram
   * goes to a group.
   *
   * @throws `ERR_INVALID_ARG_TYPE` for an address that is not a string, and
   *   `ERR_SOCKET_DGRAM_NOT_RUNNING` once the socket is closed.
   */
  setMulticastInterface(interfaceAddress: string): void {
    this.#healthCheck();
    checkString(interfaceAddress, 'interfaceAddress');
  }

  /**
   * Remembers `size` for `getRecvBufferSize()`. It has no other effect.
   *
   * @throws `ERR_SOCKET_BAD_BUFFER_SIZE` for a size that is not a whole
   *   number, and `ERR_SOCKET_BUFFER_SIZE` before the socket is bound.
   */
  setRecvBufferSize(size: number): void {
    this.#bufferBound(size, 'uv_recv_buffer_size');
    this.#recvBufferSize = size;
  }

  /**
   * Remembers `size` for `getSendBufferSize()`. It has no other effect.
   *
   * @throws `ERR_SOCKET_BAD_BUFFER_SIZE` for a size that is not a whole
   *   number, and `ERR_SOCKET_BUFFER_SIZE` before the socket is bound.
   */
  setSendBufferSize(size: number): void {
    this.#bufferBound(size, 'uv_send_buffer_size');
    this.#sendBufferSize = size;
  }

  /**
   * Returns the size last given to `setRecvBufferSize()` or the
   * `recvBufferSize` option, or `0` if none was: the system's own is not
   * read.
   *
   * @throws `ERR_SOCKET_BUFFER_SIZE` before the socket is bound.
   */
  getRecvBufferSize(): number {
    this.#bufferBound(0, 'uv_recv_buffer_size');
    return this.#recvBufferSize;
  }

  /**
   * Returns the size last given to `setSendBufferSize()` or the
   * `sendBufferSize` option, or `0` if none was.
   *
   * @throws `ERR_SOCKET_BUFFER_SIZE` before the socket is bound.
   */
  getSendBufferSize(): number {
    this.#bufferBound(0, 'uv_send_buffer_size');
    return this.#sendBufferSize;
  }

  /** Returns the number of bytes waiting to be sent. */
  getSendQueueSize(): number {
    return this.#queuedSize;
  }

  /** Returns the number of datagrams waiting to be sent. */
  getSendQueueCount(): number {
    return this.#queuedCount;
  }

  /** Throws Node's error once the socket is closed. */
  #healthCheck(): void {
    if (this.#bindState === 'closed') {
      throw notRunning();
    }
  }

  /** Returns the bound socket, or throws as Node.js does from `syscall` before it is bound. */
  #bound(syscall: string): NativeUdpSocket {
    this.#healthCheck();
    const native = this.#native;
    if (native === undefined) {
      throw systemError('EBADF', syscall);
    }
    return native;
  }

  /** Checks a buffer size, and that the socket is bound, as Node.js does. */
  #bufferBound(size: unknown, syscall: string): void {
    if (typeof size !== 'number' || size >>> 0 !== size) {
      const error = new TypeError('Buffer size must be a positive integer') as UnderneathError;
      error.code = 'ERR_SOCKET_BAD_BUFFER_SIZE';
      throw error;
    }
    this.#healthCheck();
    if (this.#native === undefined) {
      // Node's own error, word for word: libuv on Windows says ENOTSOCK
      // for a socket that is not yet bound, and EBADF elsewhere.
      const [errorCode, said] =
        process.platform === 'win32'
          ? ['ENOTSOCK', 'socket operation on non-socket']
          : ['EBADF', 'bad file descriptor'];
      const error = codedError(
        'ERR_SOCKET_BUFFER_SIZE',
        `Could not get or set buffer size: ${syscall} returned ${errorCode} (${said})`,
        { syscall },
      );
      error.name = 'SystemError';
      // As Node's SystemError gives it: the number of the system's error.
      const errno = errnoOf(errorCode);
      if (errno !== undefined) {
        error.errno = errno;
      }
      throw error;
    }
  }

  /** The loopback address of the socket's family. */
  #loopback(): string {
    return this.#family === 4 ? '127.0.0.1' : '::1';
  }

  /**
   * Returns the address for `host`: an address as it is, `localhost` as the
   * loopback address of the socket's family, and any other name through
   * the `lookup` option, or as it is for the session to place.
   */
  async #resolve(host: string): Promise<string> {
    if (isIP(host) !== 0) {
      return host;
    }
    if (host.toLowerCase() === 'localhost') {
      return this.#loopback();
    }
    const lookup = this.#lookup;
    if (lookup === undefined) {
      return host;
    }
    return new Promise((resolve, reject) => {
      lookup(host, { family: this.#family }, (error, address) => {
        if (error === null) {
          resolve(address);
        } else {
          reject(error);
        }
      });
    });
  }

  /**
   * Throws, for an address no datagram of this socket goes to: `EINVAL`, as
   * the system does, for one of the other family, and
   * `ERR_UNDERNEATH_UNSUPPORTED` for a multicast group or the broadcast
   * address.
   */
  #checkDestination(context: ErrorContext): void {
    const address = context.address ?? '';
    const family = isIP(address);
    const at = `${address}:${String(context.port)}`;
    if (family !== 0 && family !== this.#family) {
      throw codedError('EINVAL', `${String(context.syscall)} EINVAL ${at}`, context);
    }
    if (isMulticast(address)) {
      throw never(`a datagram to ${at}, a multicast group, which reaches every machine in it,`);
    }
    if (address === '255.255.255.255') {
      throw never(
        `a datagram to ${at}, the broadcast address, which reaches every machine on a network,`,
      );
    }
  }

  /**
   * Binds the socket with `make`. Once bound, it starts receiving and emits
   * `'listening'`; a failure goes to `fail`, and the socket is unbound
   * again.
   */
  #startBind(
    context: ErrorContext,
    make: () => Promise<NativeUdpSocket>,
    fail: (error: Error) => void,
  ): void {
    this.#bindState = 'binding';
    const bind: Bind = { ready: Promise.resolve(undefined), failure: undefined };
    this.#bind = bind;
    bind.ready = (async () => {
      let native: NativeUdpSocket;
      try {
        native = await make();
      } catch (failure) {
        if (this.#bindState !== 'closed') {
          this.#bindState = 'unbound';
          this.#bind = undefined;
          const error = fromNative(failure, context);
          bind.failure = error;
          apart(() => {
            fail(error);
          });
        }
        return undefined;
      }
      if (this.#bindState === 'closed') {
        native.close();
        return undefined;
      }
      this.#native = native;
      native.start((failure, datagram) => {
        this.#receive(failure, datagram);
      });
      if (!this.#referenced) {
        native.unref();
      }
      this.#bindState = 'bound';
      apart(() => this.emit('listening'));
      return native;
    })();
  }

  #receive(failure: Error | null, datagram: NativeDatagram): void {
    if (this.#bindState === 'closed') {
      return;
    }
    if (failure !== null) {
      this.emit('error', fromNative(failure, { syscall: 'recvmsg' }));
      return;
    }
    const { data, address, family, port } = datagram;
    this.emit('message', data, {
      address,
      family: family === 'IPv6' ? 'IPv6' : 'IPv4',
      port,
      size: data.length,
    });
  }

  /**
   * Runs `work` with the bound socket once what was asked before it is
   * done. If the socket does not get bound, or closes first, `work` is
   * dropped and `dropped` called, with the bind's failure if it failed, as
   * Node.js drops what waits on a bind that fails or a socket that closes.
   */
  #enqueue(
    work: (native: NativeUdpSocket) => Promise<void>,
    dropped?: (failure: Error | undefined) => void,
    drained = false,
  ): void {
    // The bind the work was asked under, whatever a callback does to the
    // socket before the work's turn comes: it may bind it again or close it.
    const bind = this.#bind;
    this.#queue = this.#queue.then(async () => {
      const native = await bind?.ready;
      // A send asked for before close() still goes out on a socket that was
      // bound; close() closes it once the send is done.
      if (native === undefined || (this.#bindState === 'closed' && !drained)) {
        apart(() => dropped?.(bind?.failure));
        return;
      }
      await work(native);
    });
  }

  #closeOnAbort(): void {
    if (this.#bindState !== 'closed') {
      this.close();
    }
  }
}

/**
 * Runs the application's code, a callback or a listener, and lets what it
 * throws be uncaught, as Node.js does, rather than stop the socket's queue.
 */
function apart(run: () => unknown): void {
  try {
    run();
  } catch (error) {
    process.nextTick(() => {
      throw error;
    });
  }
}

/** Whether `address` is a multicast group: `224.0.0.0/4` or `ff00::/8`. */
function isMulticast(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const first = Number(address.split('.')[0]);
    return first >= 224 && first <= 239;
  }
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped?.[1] !== undefined) {
      return isMulticast(mapped[1]);
    }
    return /^ff[0-9a-f]{2}:/i.test(address);
  }
  return false;
}

/** Returns `size` if it is a whole number of bytes, or `0` if absent. */
function sizeOf(size: unknown): number {
  if (size === undefined) {
    return 0;
  }
  if (typeof size !== 'number' || size >>> 0 !== size) {
    const error = new TypeError('Buffer size must be a positive integer') as UnderneathError;
    error.code = 'ERR_SOCKET_BAD_BUFFER_SIZE';
    throw error;
  }
  return size;
}

/** Returns Node's error for a missing argument. */
function missingArgs(name: string): UnderneathError {
  const error = new TypeError(`The "${name}" argument must be specified`) as UnderneathError;
  error.code = 'ERR_MISSING_ARGS';
  return error;
}

function checkString(value: unknown, name: string): void {
  if (typeof value !== 'string') {
    throw invalidArgType(name, 'of type string', value);
  }
}

/** Returns Node's error for a port out of range: `> 0` for a destination, `>= 0` otherwise. */
function badPort(value: unknown, allowZero: boolean): UnderneathError {
  const received =
    value === undefined || value === null
      ? String(value)
      : typeof value === 'number'
        ? `type number (${String(value)})`
        : typeof value === 'string'
          ? `type string ('${value}')`
          : `type ${typeof value}`;
  const error = new RangeError(
    `Port should be ${allowZero ? '>=' : '>'} 0 and < 65536. Received ${received}.`,
  ) as UnderneathError;
  error.code = 'ERR_SOCKET_BAD_PORT';
  return error;
}

/** Returns a destination's port, from 1 to 65535, or throws Node's error. */
function destinationPort(port: unknown): number {
  const number =
    typeof port === 'number'
      ? port
      : typeof port === 'string' && /^\s*\d+\s*$/.test(port)
        ? Number(port)
        : NaN;
  if (!Number.isInteger(number) || number <= 0 || number > 65535) {
    throw badPort(port, false);
  }
  return number;
}

/**
 * Returns the port to bind, `0` for any, or `undefined` for one that
 * cannot be bound, which fails as the system fails it, with `EINVAL`.
 */
function bindPort(port: unknown): number | undefined {
  if (port === undefined || port === null || port === 0 || port === '') {
    return 0;
  }
  const number =
    typeof port === 'number'
      ? port
      : typeof port === 'string' && /^\d+$/.test(port)
        ? Number(port)
        : NaN;
  return Number.isInteger(number) && number >= 0 && number <= 65535 ? number : undefined;
}

function isBytes(value: unknown): value is NodeJS.ArrayBufferView {
  return ArrayBuffer.isView(value);
}

/** Returns the bytes of `buffer` from `offset`, `length` long, as `node:dgram` slices them. */
function slice(buffer: unknown, offset: unknown, length: unknown): Buffer {
  let bytes: NodeJS.ArrayBufferView;
  if (typeof buffer === 'string') {
    bytes = Buffer.from(buffer);
  } else if (isBytes(buffer)) {
    bytes = buffer;
  } else {
    throw invalidArgType(
      'buffer',
      'of type string or an instance of Buffer, TypedArray, or DataView',
      buffer,
    );
  }
  const from = Number(offset) >>> 0;
  const count = Number(length) >>> 0;
  if (from > bytes.byteLength) {
    throw outOfBounds('offset');
  }
  if (from + count > bytes.byteLength) {
    throw outOfBounds('length');
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset + from, count);
}

function outOfBounds(name: string): UnderneathError {
  const error = new RangeError(`"${name}" is outside of buffer bounds`) as UnderneathError;
  error.code = 'ERR_BUFFER_OUT_OF_BOUNDS';
  return error;
}

/** Returns a message as one buffer, or throws Node's error for one that is not a message. */
function concat(message: unknown): Buffer {
  const one = (part: unknown): Buffer | undefined =>
    typeof part === 'string'
      ? Buffer.from(part)
      : isBytes(part)
        ? Buffer.from(part.buffer, part.byteOffset, part.byteLength)
        : undefined;
  if (!Array.isArray(message)) {
    const bytes = one(message);
    if (bytes === undefined) {
      throw invalidArgType(
        'buffer',
        'of type string or an instance of Buffer, TypedArray, or DataView',
        message,
      );
    }
    return Buffer.from(bytes);
  }
  const parts = message.map(one);
  if (parts.some((part) => part === undefined)) {
    throw invalidArgType(
      'buffer list arguments',
      'of type string or an instance of Buffer, TypedArray, or DataView',
      message,
    );
  }
  return Buffer.concat(parts as Buffer[]);
}

/**
 * Creates a UDP socket. Takes the same arguments as `dgram.createSocket`:
 * a type or options, then a listener for `'message'`.
 *
 * @throws `ERR_SOCKET_BAD_TYPE` for a type other than `'udp4'` and
 *   `'udp6'`, and `ERR_INVALID_ARG_TYPE` for an option of the wrong type.
 *
 * @example
 * ```ts
 * import { createSocket } from 'underneath/dgram';
 *
 * const server = createSocket('udp4');
 * server.on('message', (msg, rinfo) => {
 *   server.send(msg, rinfo.port, rinfo.address);
 * });
 * server.bind(41234, '127.0.0.1', () => {
 *   const client = createSocket('udp4');
 *   client.on('message', (msg) => {
 *     console.log('echoed:', msg.toString());
 *     client.close();
 *     server.close();
 *   });
 *   client.send('hello', 41234, '127.0.0.1');
 * });
 * ```
 */
export function createSocket(
  type: SocketType | SocketOptions,
  callback?: (msg: Buffer, rinfo: RemoteInfo) => void,
): Socket {
  return new Socket(type, callback);
}

/** The module's members, as its default export, in the way `node:dgram` has one. */
export interface DgramModule {
  /** The same as {@link Socket}. */
  Socket: typeof Socket;
  /** The same as {@link createSocket}. */
  createSocket: typeof createSocket;
}

/** The module, as `import dgram from 'underneath/dgram'` gives it. */
const dgram: DgramModule = { Socket, createSocket };

// The default export is also a namespace of the module's types, as
// `node:dgram`'s is, so `dgram.AddressInfo` names a type after `import dgram from`.
// The types are reached through `self`, since a name inside the namespace
// hides the module's own.
/* eslint-disable @typescript-eslint/no-namespace */
/** The module's types, under its default export, in the way `node:dgram` has them. */
declare namespace dgram {
  /** The same as {@link self.AddressInfo}. */
  export type AddressInfo = self.AddressInfo;
  /** The same as {@link self.BindOptions}. */
  export type BindOptions = self.BindOptions;
  /** The same as {@link self.LookupFunction}. */
  export type LookupFunction = self.LookupFunction;
  /** The same as {@link self.Message}. */
  export type Message = self.Message;
  /** The same as {@link self.RemoteInfo}. */
  export type RemoteInfo = self.RemoteInfo;
  /** The same as {@link self.SendCallback}. */
  export type SendCallback = self.SendCallback;
  /** The same as {@link self.Socket}. */
  export type Socket = self.Socket;
  /** The same as {@link self.SocketEventMap}. */
  export type SocketEventMap = self.SocketEventMap;
  /** The same as {@link self.SocketOptions}. */
  export type SocketOptions = self.SocketOptions;
  /** The same as {@link self.SocketType}. */
  export type SocketType = self.SocketType;
}
/* eslint-enable @typescript-eslint/no-namespace */

export default dgram;
