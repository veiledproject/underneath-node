/**
 * The two forms of a dispatch handler, and the controller of a request.
 *
 * Node's own `fetch` hands its dispatcher a handler of one of two forms:
 * the earlier one (`onConnect`, `onHeaders`, `onData`, `onComplete`,
 * `onError`, `onUpgrade`), which the `fetch` of Node.js 22 and 24 gives,
 * and the later one (`onRequestStart`, `onResponseStart`,
 * `onResponseData`, `onResponseEnd`, `onResponseError`,
 * `onRequestUpgrade`), which the `fetch` of Node.js 26 gives. `adapt`
 * turns either into one `Sink`, which the transports drive.
 *
 * @packageDocumentation
 */

import type { Duplex } from 'node:stream';

/** An error of the dispatcher, with the name and code its callers know it by. */
export interface DispatchError extends Error {
  /** The code, such as `UND_ERR_HEADERS_TIMEOUT`. */
  code: string;
}

/**
 * Returns an error of the dispatcher, with the name and code that code
 * written for undici's dispatchers checks.
 *
 * @internal
 */
export function dispatchError(name: string, code: string, message: string): DispatchError {
  const error = new Error(message) as DispatchError;
  error.name = name;
  error.code = code;
  return error;
}

/** The error of a request that was aborted without a reason. @internal */
export function abortedError(): DispatchError {
  return dispatchError('AbortError', 'UND_ERR_ABORTED', 'Request aborted');
}

/**
 * The controller of one request, which its handler receives: it aborts,
 * pauses and resumes the response.
 */
export class DispatchController {
  #aborted = false;
  #paused = false;
  #reason: Error | null = null;
  /**
   * The headers of the response, or of the upgrade, as a raw list of
   * `Buffer`s, `[name, value, …]`, as they came: the form undici's `fetch`
   * reads them in, keeping every repeated header.
   */
  rawHeaders: Buffer[] | undefined;
  /** The trailers of the response, as a raw list of `Buffer`s, once it has ended. */
  rawTrailers: Buffer[] | undefined;
  /** @internal */
  onAbort: ((reason: Error) => void) | undefined;
  /** @internal */
  onPause: (() => void) | undefined;
  /** @internal */
  onResume: (() => void) | undefined;

  /** Whether the request was aborted. */
  get aborted(): boolean {
    return this.#aborted;
  }

  /** Whether the response is paused. */
  get paused(): boolean {
    return this.#paused;
  }

  /** Why the request was aborted, or `null`. */
  get reason(): Error | null {
    return this.#reason;
  }

  /** Aborts the request; its handler then hears of `reason` as its error. */
  abort(reason?: Error): void {
    if (this.#aborted) {
      return;
    }
    this.#aborted = true;
    this.#reason = reason ?? abortedError();
    this.onAbort?.(this.#reason);
  }

  /** Stops the response's data until `resume()`. */
  pause(): void {
    if (!this.#paused) {
      this.#paused = true;
      this.onPause?.();
    }
  }

  /** Lets the response's data flow again. */
  resume(): void {
    if (this.#paused) {
      this.#paused = false;
      this.onResume?.();
    }
  }
}

/** Header values by lower-case name, a repeated header as an array. */
export type HeaderRecord = Record<string, string | string[]>;

/**
 * Returns the headers of a raw list, `[name, value, name, value, …]`, by
 * lower-case name, a repeated header as an array of its values in order.
 *
 * @internal
 */
export function headersOf(raw: readonly string[]): HeaderRecord {
  const headers: HeaderRecord = {};
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = (raw[i] ?? '').toLowerCase();
    const value = raw[i + 1] ?? '';
    const held = headers[name];
    if (held === undefined) {
      headers[name] = value;
    } else if (Array.isArray(held)) {
      held.push(value);
    } else {
      headers[name] = [held, value];
    }
  }
  return headers;
}

/** Returns a raw list of headers as `Buffer`s, as the earlier form of handler takes it. */
function buffersOf(raw: readonly string[]): Buffer[] {
  return raw.map((item) => Buffer.from(item, 'latin1'));
}

/**
 * What a transport tells the handler of one request. Exactly one of `end`,
 * `error` and `upgrade` ends it; anything after is dropped.
 *
 * @internal
 */
export interface Sink {
  /** The request is on its way. */
  start(): void;
  /** An informational response, 1xx other than 101. */
  info(status: number, raw: readonly string[]): void;
  /** The final response's status and headers. */
  response(status: number, raw: readonly string[], message: string): void;
  /** A chunk of the response's body. */
  data(chunk: Buffer): void;
  /** The end of the response, with its trailers. */
  end(rawTrailers: readonly string[]): void;
  /** The request failed. */
  error(error: Error): void;
  /** The connection was handed over, by an upgrade or a `CONNECT`. */
  upgrade(status: number, raw: readonly string[], socket: Duplex): void;
  /** Whether the request has ended, one way or another. */
  readonly done: boolean;
}

/**
 * A handler of a request, in the form the `fetch` of Node.js 26 and
 * undici 8 give.
 */
export interface DispatchHandler {
  /** The request is on its way; `controller` aborts it, and pauses and resumes the response. */
  onRequestStart?(controller: DispatchController, context: object): void;
  /** The server handed over the connection, by an upgrade or a `CONNECT`. */
  onRequestUpgrade?(
    controller: DispatchController,
    statusCode: number,
    headers: HeaderRecord,
    socket: Duplex,
  ): void;
  /** A response came, an informational one included, with its status and headers. */
  onResponseStart?(
    controller: DispatchController,
    statusCode: number,
    headers: HeaderRecord,
    statusMessage?: string,
  ): void;
  /** A chunk of the response's body came. */
  onResponseData?(controller: DispatchController, chunk: Buffer): void;
  /** The response ended, with its trailers. */
  onResponseEnd?(controller: DispatchController, trailers: HeaderRecord): void;
  /** The request failed, or was aborted. */
  onResponseError?(controller: DispatchController, error: Error): void;
  /** The first byte of the response came. */
  onResponseStarted?(): void;
}

/**
 * A handler of a request, in the earlier form, which the `fetch` of
 * Node.js 22 and 24 gives.
 */
export interface LegacyDispatchHandler {
  /** The request is on its way; `abort` aborts it. */
  onConnect?(abort: (reason?: Error) => void, context?: object): void;
  /** A response came, an informational one included; returning `false` pauses its body until `resume` is called. */
  onHeaders?(
    statusCode: number,
    headers: Buffer[],
    resume: () => void,
    statusText: string,
  ): boolean | undefined;
  /** A chunk of the response's body came; returning `false` pauses the body until `resume` is called. */
  onData?(chunk: Buffer): boolean | undefined;
  /** The response ended, with its trailers as a raw list. */
  onComplete?(trailers: Buffer[] | null): void;
  /** The request failed, or was aborted. */
  onError?(error: Error): void;
  /** The server handed over the connection, by an upgrade or a `CONNECT`. */
  onUpgrade?(statusCode: number, headers: Buffer[], socket: Duplex): void;
  /** The first byte of the response came. */
  onResponseStarted?(): void;
}

/** Whether `handler` is of the later form. @internal */
export function isLater(handler: object): boolean {
  const later = handler as DispatchHandler;
  const earlier = handler as LegacyDispatchHandler;
  if (
    typeof later.onRequestStart === 'function' ||
    typeof later.onResponseStart === 'function' ||
    typeof later.onResponseData === 'function' ||
    typeof later.onResponseEnd === 'function' ||
    typeof later.onResponseError === 'function'
  ) {
    return true;
  }
  // `onRequestUpgrade` alone marks the later form only for a handler with
  // none of the earlier hooks: the handler of Node's own fetch on Node.js
  // 22 and 24 has it beside the earlier ones, and is of the earlier form.
  return (
    typeof later.onRequestUpgrade === 'function' &&
    typeof earlier.onConnect !== 'function' &&
    typeof earlier.onHeaders !== 'function' &&
    typeof earlier.onData !== 'function' &&
    typeof earlier.onComplete !== 'function' &&
    typeof earlier.onError !== 'function' &&
    typeof earlier.onUpgrade !== 'function'
  );
}

/** Whether `handler`, of either form, takes a connection handed over. @internal */
export function takesUpgrade(handler: object): boolean {
  return (
    typeof (handler as DispatchHandler).onRequestUpgrade === 'function' ||
    typeof (handler as LegacyDispatchHandler).onUpgrade === 'function'
  );
}

/**
 * Returns the sink that drives `handler`, of either form, with
 * `controller` as its request's controller. An exception a handler throws
 * while the request runs aborts the request with it, as undici's
 * dispatchers do.
 *
 * @internal
 */
export function adapt(handler: object, controller: DispatchController): Sink {
  let done = false;
  const guard = (call: () => void): void => {
    if (done) {
      return;
    }
    try {
      call();
    } catch (thrown) {
      controller.abort(thrown instanceof Error ? thrown : new Error(String(thrown)));
    }
  };
  const finish = (call: () => void): void => {
    if (done) {
      return;
    }
    done = true;
    try {
      call();
    } catch (thrown) {
      // The request is over and nothing is left to abort: the exception
      // stays uncaught, as it would be from an event listener, rather than
      // breaking the transport that called.
      process.nextTick(() => {
        throw thrown;
      });
    }
  };
  const context = {};
  // A connection handed over to a handler with nowhere to take it is
  // closed, and the handler fails, rather than the connection staying open
  // with no owner.
  const unclaimed = (socket: Duplex, fail: (error: Error) => void): boolean => {
    if (takesUpgrade(handler)) {
      return false;
    }
    socket.destroy();
    fail(dispatchError('InvalidArgumentError', 'UND_ERR_INVALID_ARG', 'invalid onUpgrade method'));
    return true;
  };
  if (isLater(handler)) {
    const later = handler as DispatchHandler;
    return {
      get done() {
        return done;
      },
      start() {
        guard(() => later.onRequestStart?.(controller, context));
      },
      info(status, raw) {
        guard(() => {
          controller.rawHeaders = buffersOf(raw);
          later.onResponseStart?.(controller, status, headersOf(raw));
        });
      },
      response(status, raw, message) {
        guard(() => {
          controller.rawHeaders = buffersOf(raw);
          later.onResponseStarted?.();
          later.onResponseStart?.(controller, status, headersOf(raw), message);
        });
      },
      data(chunk) {
        guard(() => later.onResponseData?.(controller, chunk));
      },
      end(rawTrailers) {
        finish(() => {
          controller.rawTrailers = buffersOf(rawTrailers);
          later.onResponseEnd?.(controller, headersOf(rawTrailers));
        });
      },
      error(error) {
        finish(() => later.onResponseError?.(controller, error));
      },
      upgrade(status, raw, socket) {
        if (
          unclaimed(socket, (error) => {
            this.error(error);
          })
        ) {
          return;
        }
        finish(() => {
          controller.rawHeaders = buffersOf(raw);
          later.onRequestUpgrade?.(controller, status, headersOf(raw), socket);
        });
      },
    };
  }
  const earlier = handler as LegacyDispatchHandler;
  const resume = (): void => {
    controller.resume();
  };
  return {
    get done() {
      return done;
    },
    start() {
      guard(() =>
        earlier.onConnect?.((reason?: Error) => {
          controller.abort(reason);
        }, context),
      );
    },
    info(status, raw) {
      guard(() => earlier.onHeaders?.(status, buffersOf(raw), resume, ''));
    },
    response(status, raw, message) {
      guard(() => {
        earlier.onResponseStarted?.();
        if (earlier.onHeaders?.(status, buffersOf(raw), resume, message) === false) {
          controller.pause();
        }
      });
    },
    data(chunk) {
      guard(() => {
        if (earlier.onData?.(chunk) === false) {
          controller.pause();
        }
      });
    },
    end(rawTrailers) {
      finish(() => earlier.onComplete?.(rawTrailers.length === 0 ? [] : buffersOf(rawTrailers)));
    },
    error(error) {
      finish(() => earlier.onError?.(error));
    },
    upgrade(status, raw, socket) {
      if (
        unclaimed(socket, (error) => {
          this.error(error);
        })
      ) {
        return;
      }
      finish(() => earlier.onUpgrade?.(status, buffersOf(raw), socket));
    },
  };
}
