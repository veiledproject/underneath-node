/**
 * Errors in Node's form: an `Error` with a `code`, and `syscall`,
 * `hostname`, `address`, `port` or `path` where Node.js sets them.
 *
 * @packageDocumentation
 */

import { getSystemErrorMap, inspect } from 'node:util';

import type { BridgeStage, NoBridgesReason } from './reach.ts';

/** An error of this package, in the form Node.js gives its own. */
export interface UnderneathError extends Error {
  /** Node's own code where the failure is one Node.js knows, such as `ECONNREFUSED`; otherwise one of the package's, such as `ERR_UNDERNEATH_REFUSED`. */
  code: string;
  /**
   * For a system error, its number, as Node.js gives it: libuv's, which
   * differs between systems, such as `-61` for `ECONNREFUSED` on macOS, and
   * `EAI_NONAME`'s for `ENOTFOUND`.
   */
  errno?: number;
  /** The call that failed, as Node.js names it, such as `connect` or `getaddrinfo`. */
  syscall?: string;
  /** The name that was looked up. */
  hostname?: string;
  /** The address that was connected to or listened on, or the path of a Unix socket or named pipe, as Node.js gives it. */
  address?: string;
  /** The port that was connected to or listened on. */
  port?: number;
  /** The path of a file, where one is concerned. A Unix socket's or a named pipe's path is in `address`, as Node.js gives it. */
  path?: string;
  /** For `ERR_UNDERNEATH_REFUSED`: what the gate refused, such as `loopback`. */
  exposure?: string;
  /** For `ERR_UNDERNEATH_BRIDGE_FAILED`: the stage the bridge failed at. */
  stage?: BridgeStage;
  /** For `ERR_UNDERNEATH_NO_BRIDGES`: why there are none. */
  reason?: NoBridgesReason;
}

/** A system error's code, such as `ECONNREFUSED`, as against the package's `ERR_` codes. */
const SYSTEM = /^E(?!RR_)[A-Z0-9_]+$/;

/** The calls of Node's resolver, whose errors carry no `errno`. */
const RESOLVER = /^(?:query|getHostByAddr$)/;

// The number of each system error by its code, from Node's own table.
let numbers: Map<string, number> | undefined;

/**
 * Returns the number Node.js gives a system error of `code`, if it is one.
 *
 * @internal
 */
export function errnoOf(code: string): number | undefined {
  numbers ??= new Map([...getSystemErrorMap()].map(([errno, [name]]) => [name, errno]));
  // Node's lookups report getaddrinfo's EAI_NONAME as ENOTFOUND, with its number.
  return numbers.get(code === 'ENOTFOUND' ? 'EAI_NONAME' : code);
}

/** The field that holds the detail of each code that has one. */
const DETAILS: Readonly<Record<string, 'exposure' | 'stage' | 'reason'>> = {
  ERR_UNDERNEATH_REFUSED: 'exposure',
  ERR_UNDERNEATH_BRIDGE_FAILED: 'stage',
  ERR_UNDERNEATH_NO_BRIDGES: 'reason',
};

/** What a failed call concerned, which the error then carries. */
export interface ErrorContext {
  syscall?: string;
  hostname?: string;
  address?: string;
  port?: number;
  path?: string;
}

// The addon carries a failure's code before this character in the message,
// since napi-rs gives every error of an async call the same code.
const SEPARATOR = '\u001f';

/** The form of a code the addon puts at the head of a message, with a detail after a colon. */
const CODE = /^(?:E[A-Z0-9_]+|ERR_[A-Z0-9_]+)(?::[a-zA-Z]+)?$/;

/**
 * Returns an error of this package with `code` and `message`, and the
 * fields of `context`.
 */
export function codedError(
  code: string,
  message: string,
  context: ErrorContext = {},
): UnderneathError {
  const error = new Error(message) as UnderneathError;
  // A system error has the number Node.js gives its code, except one of
  // the resolver's, whose errors Node.js gives without one.
  const errno =
    SYSTEM.test(code) && !RESOLVER.test(context.syscall ?? '') ? errnoOf(code) : undefined;
  if (errno !== undefined) {
    error.errno = errno;
  }
  error.code = code;
  for (const [field, value] of Object.entries(context)) {
    if (value !== undefined) {
      Object.defineProperty(error, field, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return error;
}

/**
 * Returns the error for a failure of the addon, in Node's form.
 *
 * A system failure reads as Node's do, such as
 * `connect ECONNREFUSED 127.0.0.1:9`; one of the package's own keeps the
 * core's message, which says what happened in plain words.
 */
export function fromNative(failure: unknown, context: ErrorContext = {}): UnderneathError {
  if (!(failure instanceof Error)) {
    return codedError('ERR_UNDERNEATH_FAILED', String(failure), context);
  }
  const at = failure.message.indexOf(SEPARATOR);
  // Only the addon's framing, a code in its form before the separator, is
  // decoded; any other message is kept whole.
  if (at < 0 || !CODE.test(failure.message.slice(0, at))) {
    // An error that already says what it is, such as a missing addon's
    // `ERR_UNDERNEATH_BINARY` or an argument's `ERR_INVALID_ARG_TYPE`, is
    // passed on as it is.
    const { code } = failure as { code?: unknown };
    if (typeof code === 'string') {
      return failure as UnderneathError;
    }
    return codedError('ERR_UNDERNEATH_FAILED', failure.message, context);
  }
  let code = failure.message.slice(0, at);
  const said = failure.message.slice(at + 1);
  let detail: string | undefined;
  const colon = code.indexOf(':');
  if (colon >= 0) {
    detail = code.slice(colon + 1);
    code = code.slice(0, colon);
  }
  let message = said;
  // A system code, such as `ECONNREFUSED` or `EAI_AGAIN`, not one of the
  // package's own `ERR_` codes.
  if (/^E[A-Z_]+$/.test(code) && !code.startsWith('ERR_') && context.syscall !== undefined) {
    const target =
      context.hostname ??
      context.path ??
      (context.address === undefined
        ? undefined
        : context.port === undefined
          ? context.address
          : `${context.address}:${String(context.port)}`);
    message = [context.syscall, code, target].filter((part) => part !== undefined).join(' ');
  }
  const error = codedError(code, message, context);
  const field = DETAILS[code];
  if (detail !== undefined && field !== undefined) {
    Object.assign(error, { [field]: detail });
  }
  return error;
}

/**
 * Returns Node's error for an argument of the wrong type. For a `secret`
 * argument, such as a key passed as text by mistake, the error tells its
 * type and length and never its value.
 */
export function invalidArgType(
  name: string,
  expected: string,
  actual: unknown,
  secret = false,
): UnderneathError {
  const error = new TypeError(
    `The "${name}" argument must be ${expected}. Received ${describe(actual, secret)}`,
  ) as UnderneathError;
  error.code = 'ERR_INVALID_ARG_TYPE';
  return error;
}

/**
 * Returns Node's error for an argument of the right type but a wrong value.
 * For a `secret` one, the error tells its type and length and never its value.
 */
export function invalidArgValue(
  name: string,
  value: unknown,
  reason: string,
  secret = false,
): UnderneathError {
  const error = new TypeError(
    `The argument '${name}' ${reason}. Received ${describe(value, secret)}`,
  ) as UnderneathError;
  error.code = 'ERR_INVALID_ARG_VALUE';
  return error;
}

/** Returns Node's error for a value outside the range an argument allows. */
export function outOfRange(name: string, range: string, value: unknown): UnderneathError {
  const error = new RangeError(
    `The value of "${name}" is out of range. It must be ${range}. Received ${String(value)}`,
  ) as UnderneathError;
  error.code = 'ERR_OUT_OF_RANGE';
  return error;
}

/** Returns Node's error for an operation aborted through an `AbortSignal`. */
export function abortError(signal: AbortSignal): Error {
  const error = new Error('The operation was aborted', { cause: signal.reason }) as Error & {
    code: string;
  };
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function describe(value: unknown, secret = false): string {
  if (value === null || value === undefined) {
    return String(value);
  }
  if (typeof value === 'function') {
    return `function ${value.name === '' ? '<anonymous>' : value.name}`;
  }
  if (typeof value === 'object') {
    // An object made with no prototype has no constructor.
    const made = (Object.getPrototypeOf(value) as { constructor?: { name?: unknown } } | null)
      ?.constructor?.name;
    return `an instance of ${typeof made === 'string' && made !== '' ? made : 'Object'}`;
  }
  if (secret) {
    return typeof value === 'string'
      ? `type string (${String(value.length)} characters)`
      : `type ${typeof value}`;
  }
  const shown = inspect(value);
  return `type ${typeof value} (${shown.length > 28 ? `${shown.slice(0, 25)}...` : shown})`;
}

/**
 * Throws for `blockList` and `onread`, which Node.js applies in its own
 * socket handle. The package's sockets have none, and an access rule
 * dropped without a word would let in what it was given to keep out.
 *
 * @internal
 */
export function refuseHandleOptions(options: object | null | undefined): void {
  const { blockList, onread } = (options ?? {}) as { blockList?: unknown; onread?: unknown };
  if (blockList !== undefined && blockList !== null) {
    throw invalidArgValue(
      'options.blockList',
      blockList,
      "is not supported: check the socket's remoteAddress instead",
    );
  }
  if (onread !== undefined && onread !== null) {
    throw invalidArgValue(
      'options.onread',
      onread,
      "is not supported: read from the socket's 'data' event instead",
    );
  }
}
