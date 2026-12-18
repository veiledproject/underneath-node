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

import {
  type DispatchController,
  dispatchError,
  type DispatchHandler,
  headersOf,
  type HeaderRecord,
} from './dispatch-handler.ts';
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
  #web: ReadableStream<Uint8Array> | undefined;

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

  /**
   * The body as a web `ReadableStream`, the same one each time. It reads
   * nothing until it is read itself, and the body is used once it is.
   */
  get body(): ReadableStream<Uint8Array> {
    this.#web ??= ReadableStream.from(this) as ReadableStream<Uint8Array>;
    return this.#web;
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
    if (this.bodyUsed || this.#web?.locked === true) {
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
 * Calls `done` once `out` has finished, or with its error once it fails or
 * closes before it has finished, as undici's `stream()` watches its
 * writable: a writable destroyed without an error fails the call with
 * `ERR_STREAM_PREMATURE_CLOSE`.
 */
function whenWritten(out: Writable, done: (error?: Error) => void): void {
  let called = false;
  const call = (error?: Error): void => {
    if (!called) {
      called = true;
      out.off('close', closed);
      out.off('error', call);
      out.off('finish', finish);
      done(error);
    }
  };
  const finish = (): void => {
    call();
  };
  const closed = (): void => {
    if (out.errored !== null) {
      call(out.errored);
    } else if (out.writableFinished) {
      call();
    } else {
      const error = new Error('Premature close') as Error & { code: string };
      error.code = 'ERR_STREAM_PREMATURE_CLOSE';
      call(error);
    }
  };
  out.on('close', closed);
  out.on('error', call);
  out.on('finish', finish);
  if (out.closed) {
    process.nextTick(closed);
  } else if (out.writableFinished) {
    process.nextTick(finish);
  }
}

/**
 * The value `opaque` gives back: `null` where none was given, as in undici's
 * calls, and any value given as it is.
 */
function opaqueOf<TOpaque>(opaque: TOpaque | undefined): TOpaque {
  return (opaque ?? null) as TOpaque;
}

/**
 * Checks what every call checks before it dispatches anything, as undici's
 * calls do: the options, the method, and the signal, whose reason is thrown
 * if it has aborted already, so that nothing is sent.
 */
function checkCall(options: unknown, connectRefused: boolean): void {
  if (options === null || typeof options !== 'object') {
    throw invalid('invalid opts');
  }
  const { method, onInfo, signal } = options as DispatchRequestOptions<unknown>;
  if (connectRefused && method === 'CONNECT') {
    throw invalid('invalid method');
  }
  const info: unknown = onInfo;
  if (info !== undefined && info !== null && typeof info !== 'function') {
    throw invalid('invalid onInfo callback');
  }
  if (signal !== undefined && signal !== null) {
    if (
      typeof (signal as EventEmitter).on !== 'function' &&
      typeof (signal as AbortSignal).addEventListener !== 'function'
    ) {
      throw invalid('signal must be an EventEmitter or EventTarget');
    }
    const web = signal as Partial<AbortSignal>;
    if (web.aborted === true) {
      throw web.reason instanceof Error ? web.reason : requestAborted();
    }
  }
}

/** The headers of a response as a call gives them: by name, or for `'raw'` as a list. */
function headersFor(
  controller: DispatchController,
  headers: HeaderRecord,
  form: 'raw' | null | undefined,
): HeaderRecord {
  if (form !== 'raw') {
    return headers;
  }
  const raw =
    controller.rawHeaders ??
    Object.entries(headers).flatMap(([name, value]) =>
      (Array.isArray(value) ? value : [value]).flatMap((item) => [
        Buffer.from(name),
        Buffer.from(item),
      ]),
    );
  return headersFrom(raw, 'raw');
}

/**
 * The start of a call's request: it keeps the controller and the context
 * the handler is given, and aborts at once a request whose signal aborted
 * before it started.
 */
class Started {
  controller: DispatchController | undefined;
  context: object = {};
  reason: Error | undefined;

  /** The request started; returns `false` if it was aborted before. */
  start(controller: DispatchController, context: object | undefined): boolean {
    this.context = context ?? {};
    if (this.reason !== undefined) {
      controller.abort(this.reason);
      return false;
    }
    this.controller = controller;
    return true;
  }

  /** Aborts the request now, or as soon as it starts. */
  abort(reason: Error): void {
    this.reason ??= reason;
    this.controller?.abort(reason);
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
        checkCall(options, true);
        let body: BodyReadable | undefined;
        const started = new Started();
        const trailers: Record<string, string> = {};
        const stop = onAbort(options.signal, (error) => {
          if (body === undefined) {
            started.abort(error);
            reject(error);
          } else {
            body.destroy(error);
          }
        });
        const {
          signal: _signal,
          opaque,
          onInfo,
          responseHeaders,
          highWaterMark,
          ...dispatched
        } = options;
        const handler: DispatchHandler = {
          onRequestStart(controller, context) {
            started.start(controller, context);
          },
          onResponseStart(controller, statusCode, headers, statusText) {
            const given = headersFor(controller, headers, responseHeaders);
            if (statusCode < 200) {
              onInfo?.({ statusCode, headers: given });
              return;
            }
            const type = headers['content-type'];
            body = new BodyReadable({
              resume: () => {
                controller.resume();
              },
              abort: (error) => {
                controller.abort(error);
              },
              contentType: Array.isArray(type) ? (type[0] ?? '') : (type ?? ''),
              highWaterMark,
            });
            body.once('close', stop);
            resolve({
              statusCode,
              statusText: statusText ?? '',
              headers: given,
              trailers,
              opaque: opaqueOf(opaque),
              body,
              context: started.context,
            });
          },
          onResponseData(controller, chunk) {
            if (body?.push(chunk) === false) {
              controller.pause();
            }
          },
          onResponseEnd(controller) {
            trailersInto(trailers, controller.rawTrailers ?? null);
            body?.push(null);
          },
          onResponseError(_controller, error) {
            stop();
            if (body === undefined) {
              reject(error);
            } else {
              body.destroy(error);
            }
          },
        };
        dispatcher.dispatch(dispatched, handler);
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
        checkCall(options, true);
        let out: Writable | undefined;
        let failed = false;
        const started = new Started();
        const trailers: Record<string, string> = {};
        const fail = (error: Error): void => {
          if (!failed) {
            failed = true;
            stop();
            started.abort(error);
            if (out !== undefined && !out.destroyed) {
              out.destroy(error);
            }
            reject(error);
          }
        };
        const stop = onAbort(options.signal, fail);
        const {
          signal: _signal,
          opaque,
          onInfo,
          responseHeaders,
          highWaterMark: _hwm,
          ...dispatched
        } = options;
        const handler: DispatchHandler = {
          onRequestStart(controller, context) {
            started.start(controller, context);
          },
          onResponseStart(controller, statusCode, headers) {
            if (failed) {
              return;
            }
            const given = headersFor(controller, headers, responseHeaders);
            if (statusCode < 200) {
              onInfo?.({ statusCode, headers: given });
              return;
            }
            let made: unknown;
            try {
              made = factory({
                statusCode,
                headers: given,
                opaque: opaqueOf(opaque),
                context: started.context,
              });
            } catch (thrown) {
              fail(thrown instanceof Error ? thrown : new Error(String(thrown)));
              return;
            }
            if (
              made === null ||
              typeof made !== 'object' ||
              typeof (made as Writable).write !== 'function' ||
              typeof (made as Writable).end !== 'function' ||
              typeof (made as Writable).on !== 'function'
            ) {
              fail(invalid('expected a Writable from the factory'));
              return;
            }
            const writable = made as Writable;
            out = writable;
            writable.on('drain', () => {
              controller.resume();
            });
            whenWritten(writable, (error) => {
              if (error === undefined) {
                if (!failed) {
                  stop();
                  resolve({ opaque: opaqueOf(opaque), trailers });
                }
              } else {
                fail(error);
              }
            });
          },
          onResponseData(controller, chunk) {
            if (!failed && out?.write(chunk) === false) {
              controller.pause();
            }
          },
          onResponseEnd(controller) {
            trailersInto(trailers, controller.rawTrailers ?? null);
            if (!failed) {
              out?.end();
            }
          },
          onResponseError(_controller, error) {
            fail(error);
          },
        };
        dispatcher.dispatch(dispatched, handler);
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
  try {
    checkCall(options, true);
  } catch (failure) {
    // As undici's: the call returns a duplex that fails at once.
    return new PassThrough().destroy(
      failure instanceof Error ? failure : new Error(String(failure)),
    );
  }
  const requestBody = new PassThrough({ objectMode: options.objectMode === true });
  let output: Readable | undefined;
  const started = new Started();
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
        started.abort(error ?? requestAborted());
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
  const piped: DispatchHandler = {
    onRequestStart(controller, context) {
      started.start(controller, context);
    },
    onResponseStart(controller, statusCode, headers) {
      if (duplex.destroyed) {
        return;
      }
      const given = headersFor(controller, headers, responseHeaders);
      if (statusCode < 200) {
        onInfo?.({ statusCode, headers: given });
        return;
      }
      response = new BodyReadable({
        resume: () => {
          controller.resume();
        },
        abort: (error) => {
          controller.abort(error);
        },
        contentType: '',
        highWaterMark,
      });
      try {
        output = handler({
          statusCode,
          headers: given,
          opaque: opaqueOf(opaque),
          body: response,
          context: started.context,
        });
      } catch (thrown) {
        duplex.destroy(thrown instanceof Error ? thrown : new Error(String(thrown)));
        return;
      }
      const made: unknown = output;
      if (
        made === null ||
        typeof made !== 'object' ||
        typeof (made as Readable).on !== 'function'
      ) {
        duplex.destroy(invalid('expected a Readable from the handler'));
        return;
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
    },
    onResponseData(controller, chunk) {
      if (response?.push(chunk) === false) {
        controller.pause();
      }
    },
    onResponseEnd() {
      response?.push(null);
    },
    onResponseError(_controller, error) {
      duplex.destroy(error);
    },
  };
  dispatcher.dispatch({ ...dispatched, body }, piped);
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
        checkCall(options, false);
        const started = new Started();
        const stop = onAbort(options.signal, (error) => {
          started.abort(error);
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
        const handler: DispatchHandler = {
          onRequestStart(controller, context) {
            started.start(controller, context);
          },
          onResponseStart(controller) {
            controller.abort(dispatchError('SocketError', 'UND_ERR_SOCKET', 'bad upgrade'));
          },
          onRequestUpgrade(controller, _statusCode, headers, socket) {
            stop();
            resolve({
              headers: headersFor(controller, headers, responseHeaders),
              socket,
              opaque: opaqueOf(opaque),
            });
          },
          onResponseEnd() {
            stop();
            reject(dispatchError('SocketError', 'UND_ERR_SOCKET', 'bad upgrade'));
          },
          onResponseError(_controller, error) {
            stop();
            reject(error);
          },
        };
        dispatcher.dispatch(
          { ...dispatched, method: method ?? 'GET', upgrade: protocol ?? 'Websocket' },
          handler,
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
        checkCall(options, false);
        const started = new Started();
        const stop = onAbort(options.signal, (error) => {
          started.abort(error);
          reject(error);
        });
        const { signal: _signal, responseHeaders, opaque, ...dispatched } = options;
        const handler: DispatchHandler = {
          onRequestStart(controller, context) {
            started.start(controller, context);
          },
          onResponseStart(controller) {
            controller.abort(dispatchError('SocketError', 'UND_ERR_SOCKET', 'bad connect'));
          },
          onRequestUpgrade(controller, statusCode, headers, socket) {
            stop();
            if (statusCode !== 200) {
              socket.destroy();
              reject(dispatchError('SocketError', 'UND_ERR_SOCKET', 'bad connect'));
              return;
            }
            resolve({
              statusCode,
              headers: headersFor(controller, headers, responseHeaders),
              socket,
              opaque: opaqueOf(opaque),
            });
          },
          onResponseEnd() {
            stop();
            reject(dispatchError('SocketError', 'UND_ERR_SOCKET', 'bad connect'));
          },
          onResponseError(_controller, error) {
            stop();
            reject(error);
          },
        };
        dispatcher.dispatch({ ...dispatched, method: 'CONNECT' }, handler);
      }),
    callback,
  );
}
