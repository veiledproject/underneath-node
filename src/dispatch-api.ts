/**
 * The calls of a dispatcher that run over its `dispatch()`: `request`,
 * `stream`, `pipeline`, `upgrade` and `connect`, as undici's dispatchers
 * offer them, and the body of a response that `request` returns.
 *
 * Each takes the dispatcher and reaches it only through its `dispatch`, so
 * that a dispatcher made by `compose()` runs them through its interceptors.
 *
 * @packageDocumentation
 */

import type { EventEmitter } from 'node:events';
import { Duplex, PassThrough, Readable, type Writable } from 'node:stream';

import { dispatchError, headersOf, type HeaderRecord } from './dispatch-handler.ts';
import type { DispatchBody, DispatchHeaders, DispatchOptions } from './dispatch-request.ts';

/** Something that dispatches, as the calls here need it. @internal */
export interface Dispatching {
  dispatch(options: DispatchOptions, handler: object): boolean;
}

/** A signal that aborts a call: an `AbortSignal`, or an emitter of `'abort'`. */
export type AbortSignalLike = AbortSignal | EventEmitter;

/** Options of `request()`: those of `dispatch()`, and what the call adds. */
export interface DispatchRequestOptions<TOpaque = null> extends DispatchOptions {
  /** A value given back with the response, as it is. */
  opaque?: TOpaque;
  /** Aborts the request. */
  signal?: AbortSignalLike | null;
  /** Called with each informational response, 1xx. */
  onInfo?: (info: { statusCode: number; headers: HeaderRecord }) => void;
  /** `'raw'` gives the headers as a list, `[name, value, …]`. */
  responseHeaders?: 'raw' | null;
  /** The `highWaterMark` of the response's body. */
  highWaterMark?: number;
}

/** What `request()` resolves with. */
export interface DispatchResponseData<TOpaque = null> {
  /** The response's status code. */
  statusCode: number;
  /** The response's status message, such as `OK`; empty over HTTP/2. */
  statusText: string;
  /** The response's headers by lower-case name, a repeated one as an array; with `responseHeaders: 'raw'`, a raw list. */
  headers: HeaderRecord;
  /** The response's body. */
  body: BodyReadable;
  /** The response's trailers by lower-case name, filled once the body has ended. */
  trailers: Record<string, string>;
  /** The `opaque` value of the options, as it was given. */
  opaque: TOpaque;
  /** An object for interceptors to share what they know of the request. */
  context: object;
}

/** What `stream()`'s factory receives. */
export interface DispatchStreamFactoryData<TOpaque = null> {
  /** The response's status code. */
  statusCode: number;
  /** The response's headers by lower-case name, a repeated one as an array; with `responseHeaders: 'raw'`, a raw list. */
  headers: HeaderRecord;
  /** The `opaque` value of the options, as it was given. */
  opaque: TOpaque;
  /** An object for interceptors to share what they know of the request. */
  context: object;
}

/** What `stream()` resolves with. */
export interface DispatchStreamData<TOpaque = null> {
  /** The `opaque` value of the options, as it was given. */
  opaque: TOpaque;
  /** The response's trailers by lower-case name, filled once the body has ended. */
  trailers: Record<string, string>;
}

/** Options of `pipeline()`: those of `request()`, with the body written to the duplex. */
export interface DispatchPipelineOptions<TOpaque = null> extends DispatchRequestOptions<TOpaque> {
  /** Whether the duplex is in object mode. */
  objectMode?: boolean;
}

/** What `pipeline()`'s handler receives. */
export interface DispatchPipelineHandlerData<TOpaque = null> {
  /** The response's status code. */
  statusCode: number;
  /** The response's headers by lower-case name, a repeated one as an array; with `responseHeaders: 'raw'`, a raw list. */
  headers: HeaderRecord;
  /** The `opaque` value of the options, as it was given. */
  opaque: TOpaque;
  /** The response's body, for the handler to read. */
  body: BodyReadable;
  /** An object for interceptors to share what they know of the request. */
  context: object;
}

/** Options of `upgrade()`. */
export interface DispatchUpgradeOptions {
  /** Where the request goes. */
  origin?: string | URL;
  /** The path, such as `/chat`. */
  path: string;
  /** Default: `GET`. */
  method?: string;
  /** The headers of the request. */
  headers?: DispatchHeaders;
  /** The protocol to upgrade to. Default: `Websocket`. */
  protocol?: string;
  /** Aborts the request. */
  signal?: AbortSignalLike | null;
  /** `'raw'` gives the headers as a list, `[name, value, …]`. */
  responseHeaders?: 'raw' | null;
  /** The `opaque` value of the options, as it was given. */
  opaque?: unknown;
}

/** What `upgrade()` resolves with. */
export interface DispatchUpgradeData {
  /** The headers of the server's answer. */
  headers: HeaderRecord;
  /** The connection, handed over: what is written goes to the server, and what the server sends is read. */
  socket: Duplex;
  /** The `opaque` value of the options, as it was given. */
  opaque: unknown;
}

/** Options of `connect()`, a `CONNECT` request. */
export interface DispatchConnectOptions<TOpaque = null> {
  /** Where the request goes, such as `http://proxy.example:8080`. */
  origin: string | URL;
  /** The authority to connect to, such as `example.com:443`. */
  path: string;
  /** The headers of the `CONNECT` request. */
  headers?: DispatchHeaders;
  /** Aborts the request. */
  signal?: AbortSignalLike | null;
  /** The `opaque` value of the options, as it was given. */
  opaque?: TOpaque;
  /** `'raw'` gives the headers as a list, `[name, value, …]`. */
  responseHeaders?: 'raw' | null;
}

/** What `connect()` resolves with. */
export interface DispatchConnectData<TOpaque = null> {
  /** The status code of the server's answer, 200. */
  statusCode: number;
  /** The headers of the server's answer. */
  headers: HeaderRecord;
  /** The tunnel: what is written goes to the authority the request named. */
  socket: Duplex;
  /** The `opaque` value of the options, as it was given. */
  opaque: TOpaque;
}

function requestAborted(): Error {
  return dispatchError('AbortError', 'UND_ERR_ABORTED', 'Request aborted');
}

function invalid(message: string): Error {
  return dispatchError('InvalidArgumentError', 'UND_ERR_INVALID_ARG', message);
}

/** The headers of a raw list of `Buffer`s, as an object or, for `'raw'`, as a list. */
function headersFrom(raw: Buffer[], form: 'raw' | null | undefined): HeaderRecord {
  const list = raw.map((item) => item.toString('latin1'));
  return form === 'raw' ? (list as unknown as HeaderRecord) : headersOf(list);
}

function trailersInto(target: Record<string, string>, raw: Buffer[] | null): void {
  const list = (raw ?? []).map((item) => item.toString('latin1'));
  for (let i = 0; i + 1 < list.length; i += 2) {
    target[(list[i] ?? '').toLowerCase()] = list[i + 1] ?? '';
  }
}

/**
 * Listens to `signal` and calls `abort` once it aborts. Returns the
 * function that stops listening.
 */
function onAbort(
  signal: AbortSignalLike | null | undefined,
  abort: (reason: Error) => void,
): () => void {
  if (signal === undefined || signal === null) {
    return () => undefined;
  }
  if (typeof (signal as AbortSignal).addEventListener === 'function' && 'aborted' in signal) {
    const web = signal;
    const listener = (): void => {
      abort(web.reason instanceof Error ? web.reason : requestAborted());
    };
    if (web.aborted) {
      queueMicrotask(listener);
      return () => undefined;
    }
    web.addEventListener('abort', listener, { once: true });
    return () => {
      web.removeEventListener('abort', listener);
    };
  }
  if (typeof (signal as EventEmitter).once === 'function') {
    const emitter = signal as EventEmitter;
    const listener = (): void => {
      abort(requestAborted());
    };
    emitter.once('abort', listener);
    return () => {
      emitter.removeListener('abort', listener);
    };
  }
  throw invalid('signal must be an EventEmitter or EventTarget');
}

/** Runs `run` and gives its result to `callback` if there is one, else returns it as a promise. */
function settle<T>(
  run: () => Promise<T>,
  callback: ((error: Error | null, data?: T) => void) | undefined,
): Promise<T> | undefined {
  if (callback === undefined) {
    return run();
  }
  run().then(
    (data) => {
      callback(null, data);
    },
    (error: unknown) => {
      callback(error instanceof Error ? error : new Error(String(error)));
    },
  );
  return undefined;
}

/**
 * The body of a response that `request()` returns: a `Readable` with the
 * methods of the Fetch standard's body that read it whole.
 */
export class BodyReadable extends Readable {
  readonly #resume: () => void;
  readonly #abort: (reason: Error) => void;
  readonly #contentType: string;
  #used = false;

  /** @internal */
  constructor(options: {
    resume: () => void;
    abort: (reason: Error) => void;
    contentType: string;
    highWaterMark?: number | undefined;
  }) {
    super({
      autoDestroy: true,
      ...(options.highWaterMark === undefined ? {} : { highWaterMark: options.highWaterMark }),
    });
    this.#resume = options.resume;
    this.#abort = options.abort;
    this.#contentType = options.contentType;
    // The body may fail before its reader comes, as when the response grows
    // past `maxResponseSize` while the caller is still awaiting `request()`.
    // The stream keeps the error, and `text()`, `json()`, iteration and
    // `pipeline()` reject with it; it is not also thrown as uncaught.
    this.on('error', () => undefined);
  }

  /** @internal */
  override _read(): void {
    this.#resume();
  }

  /** @internal */
  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (!this.readableEnded) {
      this.#abort(error ?? requestAborted());
    }
    callback(error);
  }

  /** Whether the body has been read, or reading it has started. */
  get bodyUsed(): boolean {
    return this.#used || this.readableDidRead;
  }

  /** The body as a web `ReadableStream`, which then holds it. */
  get body(): ReadableStream<Uint8Array> {
    this.#used = true;
    return Readable.toWeb(this) as ReadableStream<Uint8Array>;
  }

  /** Reads the whole body as text, in UTF-8. */
  async text(): Promise<string> {
    return (await this.#consume()).toString('utf8');
  }

  /** Reads the whole body and parses it as JSON. */
  async json(): Promise<unknown> {
    return JSON.parse(await this.text()) as unknown;
  }

  /** Reads the whole body as bytes. */
  async bytes(): Promise<Uint8Array> {
    return new Uint8Array(await this.#consume());
  }

  /** Reads the whole body into an `ArrayBuffer`. */
  async arrayBuffer(): Promise<ArrayBuffer> {
    const bytes = await this.bytes();
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }

  /** Reads the whole body into a `Blob` of the response's content type. */
  async blob(): Promise<Blob> {
    return new Blob([await this.bytes()], { type: this.#contentType });
  }

  /** Not supported, as in undici's body: parse a form with `Response` instead. */
  formData(): Promise<never> {
    return Promise.reject(dispatchError('NotSupportedError', 'UND_ERR_NOT_SUPPORTED', 'formData'));
  }

  /**
   * Reads and drops the body, at most `limit` bytes of it, default 128 KiB,
   * so that its connection can carry the next request; past the limit the
   * body is destroyed.
   */
  async dump(options: { limit?: number; signal?: AbortSignal } = {}): Promise<void> {
    const limit = options.limit ?? 128 * 1024;
    const { signal } = options;
    if (signal?.aborted === true) {
      this.destroy(requestAborted());
      throw signal.reason instanceof Error ? signal.reason : requestAborted();
    }
    if (this.readableEnded || this.destroyed) {
      return;
    }
    this.#used = true;
    await new Promise<void>((resolve, reject) => {
      let read = 0;
      const stop = (): void => {
        this.destroy();
      };
      signal?.addEventListener('abort', stop, { once: true });
      this.on('data', (chunk: Buffer) => {
        read += chunk.length;
        if (read > limit) {
          this.destroy();
        }
      });
      this.once('close', () => {
        signal?.removeEventListener('abort', stop);
        if (signal?.aborted === true) {
          reject(signal.reason instanceof Error ? signal.reason : requestAborted());
        } else {
          resolve();
        }
      });
      this.once('error', () => undefined);
    });
  }

  async #consume(): Promise<Buffer> {
    if (this.bodyUsed) {
      throw new TypeError('Body is unusable: Body has already been read');
    }
    this.#used = true;
    const chunks: Buffer[] = [];
    for await (const chunk of this) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
    }
    return Buffer.concat(chunks);
  }
}

/**
 * Sends a request and resolves with its response, whose body is a
 * `BodyReadable`, as undici's `Dispatcher.request` does.
 *
 * @internal
 */
export function request<TOpaque>(
  dispatcher: Dispatching,
  options: DispatchRequestOptions<TOpaque>,
  callback?: (error: Error | null, data?: DispatchResponseData<TOpaque>) => void,
): Promise<DispatchResponseData<TOpaque>> | undefined {
  return settle(
    () =>
      new Promise<DispatchResponseData<TOpaque>>((resolve, reject) => {
        const given: unknown = options;
        if (given === null || typeof given !== 'object') {
          throw invalid('invalid opts');
        }
        if (options.method === 'CONNECT') {
          throw invalid('invalid method');
        }
        if (options.onInfo !== undefined && typeof options.onInfo !== 'function') {
          throw invalid('invalid onInfo callback');
        }
        let body: BodyReadable | undefined;
        let abortRequest: ((reason?: Error) => void) | undefined;
        let reason: Error | undefined;
        const trailers: Record<string, string> = {};
        const stop = onAbort(options.signal, (error) => {
          reason = error;
          if (abortRequest !== undefined) {
            abortRequest(error);
          }
          body?.destroy(error);
        });
        const {
          signal: _signal,
          opaque,
          onInfo,
          responseHeaders,
          highWaterMark,
          ...dispatched
        } = options;
        dispatcher.dispatch(dispatched, {
          onConnect(abort: (reason?: Error) => void) {
            abortRequest = abort;
            if (reason !== undefined) {
              abort(reason);
            }
          },
          onHeaders(statusCode: number, raw: Buffer[], resume: () => void, statusText: string) {
            const headers = headersFrom(raw, responseHeaders);
            if (statusCode < 200) {
              onInfo?.({ statusCode, headers });
              return true;
            }
            const parsed = headersOf(raw.map((item) => item.toString('latin1')));
            const type = parsed['content-type'];
            body = new BodyReadable({
              resume,
              abort: (error) => abortRequest?.(error),
              contentType: Array.isArray(type) ? (type[0] ?? '') : (type ?? ''),
              highWaterMark,
            });
            resolve({
              statusCode,
              statusText,
              headers,
              trailers,
              opaque: opaque as TOpaque,
              body,
              context: {},
            });
            return true;
          },
          onData(chunk: Buffer) {
            return body?.push(chunk) ?? true;
          },
          onComplete(raw: Buffer[] | null) {
            stop();
            trailersInto(trailers, raw);
            body?.push(null);
          },
          onError(error: Error) {
            stop();
            if (body === undefined) {
              reject(error);
            } else {
              body.destroy(error);
            }
          },
        });
      }),
    callback,
  );
}

/**
 * Sends a request and writes its response's body into the writable that
 * `factory` returns, as undici's `Dispatcher.stream` does.
 *
 * @internal
 */
export function stream<TOpaque>(
  dispatcher: Dispatching,
  options: DispatchRequestOptions<TOpaque>,
  factory: (data: DispatchStreamFactoryData<TOpaque>) => Writable,
  callback?: (error: Error | null, data?: DispatchStreamData<TOpaque>) => void,
): Promise<DispatchStreamData<TOpaque>> | undefined {
  return settle(
    () =>
      new Promise<DispatchStreamData<TOpaque>>((resolve, reject) => {
        if (typeof factory !== 'function') {
          throw invalid('invalid factory');
        }
        let out: Writable | undefined;
        let abortRequest: ((reason?: Error) => void) | undefined;
        let failed = false;
        const trailers: Record<string, string> = {};
        const fail = (error: Error): void => {
          if (!failed) {
            failed = true;
            stop();
            out?.destroy(error);
            reject(error);
          }
        };
        const stop = onAbort(options.signal, (error) => {
          abortRequest?.(error);
          fail(error);
        });
        const {
          signal: _signal,
          opaque,
          onInfo,
          responseHeaders,
          highWaterMark: _hwm,
          ...dispatched
        } = options;
        dispatcher.dispatch(dispatched, {
          onConnect(abort: (reason?: Error) => void) {
            abortRequest = abort;
          },
          onHeaders(statusCode: number, raw: Buffer[], resume: () => void) {
            const headers = headersFrom(raw, responseHeaders);
            if (statusCode < 200) {
              onInfo?.({ statusCode, headers });
              return true;
            }
            try {
              out = factory({ statusCode, headers, opaque: opaque as TOpaque, context: {} });
            } catch (thrown) {
              const error = thrown instanceof Error ? thrown : new Error(String(thrown));
              abortRequest?.(error);
              fail(error);
              return false;
            }
            const made: unknown = out;
            if (
              made === null ||
              typeof made !== 'object' ||
              typeof (made as Writable).write !== 'function' ||
              typeof (made as Writable).end !== 'function'
            ) {
              const error = invalid('expected a Writable from the factory');
              abortRequest?.(error);
              fail(error);
              return false;
            }
            out.on('drain', resume);
            out.once('error', (error: Error) => {
              abortRequest?.(error);
              fail(error);
            });
            out.once('finish', () => {
              if (!failed) {
                stop();
                resolve({ opaque: opaque as TOpaque, trailers });
              }
            });
            return true;
          },
          onData(chunk: Buffer) {
            return out?.write(chunk) ?? true;
          },
          onComplete(raw: Buffer[] | null) {
            trailersInto(trailers, raw);
            out?.end();
          },
          onError(error: Error) {
            fail(error);
          },
        });
      }),
    callback,
  );
}

/**
 * Sends a request whose body is written to the returned duplex, and gives
 * the response to `handler`, whose returned readable becomes the duplex's
 * readable side, as undici's `Dispatcher.pipeline` does.
 *
 * @internal
 */
export function pipeline<TOpaque>(
  dispatcher: Dispatching,
  options: DispatchPipelineOptions<TOpaque>,
  handler: (data: DispatchPipelineHandlerData<TOpaque>) => Readable,
): Duplex {
  if (typeof handler !== 'function') {
    throw invalid('invalid handler');
  }
  const requestBody = new PassThrough({ objectMode: options.objectMode === true });
  let output: Readable | undefined;
  let abortRequest: ((reason?: Error) => void) | undefined;
  let response: BodyReadable | undefined;
  const duplex: Duplex = new Duplex({
    objectMode: options.objectMode === true,
    autoDestroy: true,
    read() {
      output?.resume();
    },
    write(chunk: unknown, encoding: BufferEncoding, done: (error?: Error | null) => void) {
      if (requestBody.write(chunk, encoding)) {
        done();
      } else {
        requestBody.once('drain', () => {
          done();
        });
      }
    },
    final(done: (error?: Error | null) => void) {
      requestBody.end();
      done();
    },
    destroy(error: Error | null, done: (error?: Error | null) => void) {
      requestBody.destroy();
      response?.destroy();
      output?.destroy();
      if (!duplex.readableEnded) {
        abortRequest?.(error ?? requestAborted());
      }
      done(error);
    },
  });
  const stop = onAbort(options.signal, (error) => {
    duplex.destroy(error);
  });
  duplex.once('close', stop);
  const {
    signal: _signal,
    opaque,
    onInfo,
    responseHeaders,
    highWaterMark,
    objectMode: _mode,
    ...dispatched
  } = options;
  const body: DispatchBody =
    options.method === 'GET' || options.method === 'HEAD' ? null : requestBody;
  dispatcher.dispatch(
    { ...dispatched, body },
    {
      onConnect(abort: (reason?: Error) => void) {
        abortRequest = abort;
      },
      onHeaders(statusCode: number, raw: Buffer[], resume: () => void) {
        const headers = headersFrom(raw, responseHeaders);
        if (statusCode < 200) {
          onInfo?.({ statusCode, headers });
          return true;
        }
        response = new BodyReadable({
          resume,
          abort: (error) => abortRequest?.(error),
          contentType: '',
          highWaterMark,
        });
        try {
          output = handler({
            statusCode,
            headers,
            opaque: opaque as TOpaque,
            body: response,
            context: {},
          });
        } catch (thrown) {
          duplex.destroy(thrown instanceof Error ? thrown : new Error(String(thrown)));
          return false;
        }
        const made: unknown = output;
        if (
          made === null ||
          typeof made !== 'object' ||
          typeof (made as Readable).on !== 'function'
        ) {
          duplex.destroy(invalid('expected a Readable from the handler'));
          return false;
        }
        output.on('data', (chunk: unknown) => {
          if (!duplex.push(chunk)) {
            output?.pause();
          }
        });
        output.once('end', () => {
          duplex.push(null);
        });
        output.once('error', (error: Error) => {
          duplex.destroy(error);
        });
        return true;
      },
      onData(chunk: Buffer) {
        return response?.push(chunk) ?? true;
      },
      onComplete() {
        response?.push(null);
      },
      onError(error: Error) {
        duplex.destroy(error);
      },
    },
  );
  return duplex;
}

/**
 * Asks the server to upgrade the connection, and resolves with the
 * connection once it has, as undici's `Dispatcher.upgrade` does.
 *
 * @internal
 */
export function upgrade(
  dispatcher: Dispatching,
  options: DispatchUpgradeOptions,
  callback?: (error: Error | null, data?: DispatchUpgradeData) => void,
): Promise<DispatchUpgradeData> | undefined {
  return settle(
    () =>
      new Promise<DispatchUpgradeData>((resolve, reject) => {
        let abortRequest: ((reason?: Error) => void) | undefined;
        const stop = onAbort(options.signal, (error) => {
          abortRequest?.(error);
          reject(error);
        });
        const {
          signal: _signal,
          protocol,
          responseHeaders,
          opaque,
          method,
          ...dispatched
        } = options;
        dispatcher.dispatch(
          { ...dispatched, method: method ?? 'GET', upgrade: protocol ?? 'Websocket' },
          {
            onConnect(abort: (reason?: Error) => void) {
              abortRequest = abort;
            },
            onHeaders() {
              const error = dispatchError('SocketError', 'UND_ERR_SOCKET', 'bad upgrade');
              abortRequest?.(error);
              return false;
            },
            onUpgrade(_statusCode: number, raw: Buffer[], socket: Duplex) {
              stop();
              resolve({ headers: headersFrom(raw, responseHeaders), socket, opaque });
            },
            onData() {
              return true;
            },
            onComplete() {
              stop();
              reject(dispatchError('SocketError', 'UND_ERR_SOCKET', 'bad upgrade'));
            },
            onError(error: Error) {
              stop();
              reject(error);
            },
          },
        );
      }),
    callback,
  );
}

/**
 * Sends a `CONNECT` request and resolves with the tunnel once the server
 * has opened it, as undici's `Dispatcher.connect` does.
 *
 * @internal
 */
export function connect<TOpaque>(
  dispatcher: Dispatching,
  options: DispatchConnectOptions<TOpaque>,
  callback?: (error: Error | null, data?: DispatchConnectData<TOpaque>) => void,
): Promise<DispatchConnectData<TOpaque>> | undefined {
  return settle(
    () =>
      new Promise<DispatchConnectData<TOpaque>>((resolve, reject) => {
        let abortRequest: ((reason?: Error) => void) | undefined;
        const stop = onAbort(options.signal, (error) => {
          abortRequest?.(error);
          reject(error);
        });
        const { signal: _signal, responseHeaders, opaque, ...dispatched } = options;
        dispatcher.dispatch(
          { ...dispatched, method: 'CONNECT' },
          {
            onConnect(abort: (reason?: Error) => void) {
              abortRequest = abort;
            },
            onHeaders() {
              const error = dispatchError('SocketError', 'UND_ERR_SOCKET', 'bad connect');
              abortRequest?.(error);
              return false;
            },
            onUpgrade(statusCode: number, raw: Buffer[], socket: Duplex) {
              stop();
              if (statusCode !== 200) {
                socket.destroy();
                reject(dispatchError('SocketError', 'UND_ERR_SOCKET', 'bad connect'));
                return;
              }
              resolve({
                statusCode,
                headers: headersFrom(raw, responseHeaders),
                socket,
                opaque: opaque as TOpaque,
              });
            },
            onData() {
              return true;
            },
            onComplete() {
              stop();
              reject(dispatchError('SocketError', 'UND_ERR_SOCKET', 'bad connect'));
            },
            onError(error: Error) {
              stop();
              reject(error);
            },
          },
        );
      }),
    callback,
  );
}
