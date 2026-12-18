/**
 * A request given to the dispatcher, checked and put in one form, and the
 * writing of its body.
 *
 * @packageDocumentation
 */

import { Readable, type Writable } from 'node:stream';

import { dispatchError, type DispatchError } from './dispatch-handler.ts';

/** The headers of a request, in any form the dispatcher takes. */
export type DispatchHeaders =
  | Record<string, string | string[] | number | undefined>
  | readonly (string | string[] | Buffer)[]
  | Iterable<readonly [string, string | string[] | undefined]>
  | null;

/** The body of a request, in any form the dispatcher takes. */
export type DispatchBody =
  | string
  | Buffer
  | Uint8Array
  | Readable
  | FormData
  | Blob
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array | string>
  | Iterable<Uint8Array | string>
  | null;

/** What a request given to `dispatch()` says. */
export interface DispatchOptions {
  /** Where the request goes, such as `https://example.com`. */
  origin?: string | URL;
  /** The path and query, such as `/index.html?x=1`. */
  path: string;
  /** The method, such as `GET`. */
  method: string;
  /**
   * The body. Default: none. A `FormData` of another implementation, such
   * as undici's, is taken as Node's `Response` takes it.
   */
  body?: DispatchBody | object | undefined;
  /** The headers. */
  headers?: DispatchHeaders | undefined;
  /** Query parameters added to `path`. */
  query?: Record<string, unknown> | undefined;
  /** Whether the request may be sent again; taken for compatibility. */
  idempotent?: boolean | undefined;
  /** Whether later requests wait for this one; taken for compatibility. */
  blocking?: boolean | undefined;
  /** The type of service of the connection's packets; taken for compatibility. */
  typeOfService?: number | null | undefined;
  /** Asks to upgrade the connection: `true`, or the protocol, such as `websocket`. */
  upgrade?: boolean | string | null | undefined;
  /** How long to wait for the response's headers, in milliseconds; `0` waits forever. */
  headersTimeout?: number | null | undefined;
  /** How long to wait between chunks of the body, in milliseconds; `0` waits forever. */
  bodyTimeout?: number | null | undefined;
  /** Closes the connection after this request rather than keeping it. */
  reset?: boolean | undefined;
  /** Sends `Expect: 100-continue` and waits for the server before the body. */
  expectContinue?: boolean | undefined;
  /** The name TLS sends and checks the certificate against. Default: the origin's host. */
  servername?: string | undefined;
}

/** A request checked and put in one form. @internal */
export interface Prepared {
  origin: URL;
  path: string;
  method: string;
  /** The headers as a raw list, `[name, value, …]`. */
  headers: string[];
  /** The `host` header given, if one was. */
  host: string | undefined;
  body: DispatchBody;
  /** The protocol to upgrade to, or `null`. */
  upgrade: string | null;
  reset: boolean;
  expectContinue: boolean;
  headersTimeout: number | undefined;
  bodyTimeout: number | undefined;
  servername: string | undefined;
}

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// The characters a request target may hold, as undici checks them.
const PATH = /[^!-ÿ]/;
const VALUE = /[\r\n\0]/;

function invalid(message: string): DispatchError {
  return dispatchError('InvalidArgumentError', 'UND_ERR_INVALID_ARG', message);
}

function timeout(name: string, value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw invalid(`invalid ${name}`);
  }
  return value;
}

function invalidValue(key: string): never {
  throw invalid(`invalid ${key} header`);
}

/** Adds one header to `raw`, checked as undici checks it. */
function addHeader(raw: string[], name: unknown, value: unknown): void {
  if (value === undefined) {
    return;
  }
  const key = Buffer.isBuffer(name) ? name.toString('latin1') : name;
  if (typeof key !== 'string' || !TOKEN.test(key)) {
    throw invalid('invalid header key');
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      addHeader(raw, key, item);
    }
    return;
  }
  const text = Buffer.isBuffer(value)
    ? value.toString('latin1')
    : typeof value === 'string'
      ? value
      : // A number, such as a content length; anything else is refused.
        typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : invalidValue(key);
  if (VALUE.test(text)) {
    throw invalid(`invalid ${key} header`);
  }
  const lower = key.toLowerCase();
  // The connection is the dispatcher's to manage, as it is undici's.
  if (lower === 'transfer-encoding' || lower === 'keep-alive' || lower === 'upgrade') {
    throw invalid(`invalid ${lower} header`);
  }
  if (lower === 'connection') {
    const option = text.toLowerCase();
    if (option !== 'close' && option !== 'keep-alive') {
      throw invalid('invalid connection header');
    }
  }
  if (lower === 'expect') {
    throw dispatchError(
      'NotSupportedError',
      'UND_ERR_NOT_SUPPORTED',
      'expect header not supported',
    );
  }
  raw.push(key, text);
}

/** Returns the headers in any form the dispatcher takes as a raw list. */
function rawHeaders(headers: DispatchHeaders | undefined): string[] {
  const raw: string[] = [];
  if (headers === undefined || headers === null) {
    return raw;
  }
  if (Array.isArray(headers)) {
    if (headers.length % 2 !== 0) {
      throw invalid('headers array must be even');
    }
    for (let i = 0; i < headers.length; i += 2) {
      addHeader(raw, headers[i], headers[i + 1]);
    }
    return raw;
  }
  if (typeof headers !== 'object') {
    throw invalid('headers must be an object or an array');
  }
  if (Symbol.iterator in headers) {
    for (const pair of headers as Iterable<readonly [string, unknown]>) {
      const entry: unknown = pair;
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw invalid('headers must be in key-value pair format');
      }
      addHeader(raw, pair[0], pair[1]);
    }
    return raw;
  }
  for (const [name, value] of Object.entries(headers)) {
    addHeader(raw, name, value);
  }
  return raw;
}

/** Returns `path` with `query` appended, as undici serialises it. */
function withQuery(path: string, query: Record<string, unknown> | undefined): string {
  const given: unknown = query;
  if (given === undefined || given === null || query === undefined) {
    return path;
  }
  if (path.includes('?') || path.includes('#')) {
    throw invalid('Query params cannot be passed when url already contains "?" or "#".');
  }
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined || value === null) {
      continue;
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      params.append(name, String(item));
    }
  }
  const serialised = params.toString();
  return serialised === '' ? path : `${path}?${serialised}`;
}

function hasHeader(raw: readonly string[], name: string): boolean {
  for (let i = 0; i < raw.length; i += 2) {
    if ((raw[i] ?? '').toLowerCase() === name) {
      return true;
    }
  }
  return false;
}

function isIterable(value: object): boolean {
  return Symbol.asyncIterator in value || Symbol.iterator in value;
}

/**
 * Checks a request given to `dispatch()` and returns it in one form, with
 * `origin` taken from the dispatcher where the request names none.
 *
 * @throws An error with an `UND_ERR_*` code for a request undici's
 *   dispatchers refuse.
 *
 * @internal
 */
export function prepare(options: DispatchOptions): Prepared {
  const given: unknown = options;
  if (given === null || typeof given !== 'object') {
    throw invalid('opts must be an object.');
  }
  const { method, path } = options;
  if (typeof method !== 'string' || !TOKEN.test(method)) {
    throw invalid('invalid request method');
  }
  if (typeof path !== 'string') {
    throw invalid('path must be a string');
  }
  if (
    !path.startsWith('/') &&
    !(path.startsWith('http://') || path.startsWith('https://')) &&
    method !== 'CONNECT'
  ) {
    throw invalid('path must be an absolute URL or start with a slash');
  }
  if (PATH.test(path)) {
    throw invalid('invalid request path');
  }
  const { upgrade } = options;
  if (
    upgrade !== undefined &&
    upgrade !== null &&
    typeof upgrade !== 'string' &&
    typeof upgrade !== 'boolean'
  ) {
    throw invalid('upgrade must be a string');
  }
  const named: unknown = options.origin;
  if (named === undefined || named === null) {
    throw invalid('opts.origin must be a non-empty string or URL.');
  }
  let origin: URL;
  try {
    origin = new URL(String(options.origin));
  } catch {
    throw invalid('invalid url');
  }
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') {
    throw invalid('Invalid URL protocol: the URL must start with `http:` or `https:`.');
  }
  const headers = rawHeaders(options.headers);
  let body = (options.body ?? null) as DispatchBody;
  // A form or a blob is serialised as a `Response` would send it, with its
  // content type where the request gives none.
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    const serialised = new Response(body);
    if (!hasHeader(headers, 'content-type')) {
      headers.push('content-type', serialised.headers.get('content-type') ?? '');
    }
    body = serialised.body;
  } else if (typeof Blob !== 'undefined' && body instanceof Blob) {
    if (!hasHeader(headers, 'content-type') && body.type !== '') {
      headers.push('content-type', body.type);
    }
    if (!hasHeader(headers, 'content-length')) {
      headers.push('content-length', String(body.size));
    }
    body = body.stream();
  } else if (
    body !== null &&
    typeof body !== 'string' &&
    !(body instanceof Uint8Array) &&
    !(body instanceof Readable) &&
    !(typeof body === 'object' && isIterable(body))
  ) {
    throw invalid('body must be a string, a Buffer, a Readable stream or an iterable');
  }
  let host: string | undefined;
  for (let i = 0; i < headers.length; i += 2) {
    if ((headers[i] ?? '').toLowerCase() === 'host') {
      host = headers[i + 1];
    }
  }
  return {
    origin,
    path: withQuery(path, options.query),
    method,
    headers,
    host,
    body,
    upgrade:
      upgrade === undefined || upgrade === null || upgrade === false
        ? null
        : upgrade === true
          ? ''
          : upgrade,
    reset: options.reset === true,
    expectContinue: options.expectContinue === true,
    headersTimeout: timeout('headersTimeout', options.headersTimeout),
    bodyTimeout: timeout('bodyTimeout', options.bodyTimeout),
    servername: options.servername,
  };
}

/** The length of a body known before it is sent, if it is. @internal */
export function lengthOf(body: DispatchBody): number | undefined {
  if (body === null) {
    return 0;
  }
  if (typeof body === 'string') {
    return Buffer.byteLength(body);
  }
  if (body instanceof Uint8Array) {
    return body.byteLength;
  }
  return undefined;
}

/**
 * Resolves once `out` drains or closes, and rejects if it fails first. It
 * removes its listeners whichever comes, so a long body that waits many
 * times leaves none behind.
 */
function drained(out: Writable): Promise<void> {
  return new Promise((resolve, reject) => {
    const settle = (): void => {
      out.off('drain', settle);
      out.off('close', settle);
      out.off('error', failed);
      resolve();
    };
    const failed = (error: Error): void => {
      out.off('drain', settle);
      out.off('close', settle);
      out.off('error', failed);
      reject(error);
    };
    out.on('drain', settle);
    out.on('close', settle);
    out.on('error', failed);
  });
}

/**
 * Writes `body` to `out` and ends it, waiting for `out` to drain as it
 * asks. A body that fails destroys `out` with its error.
 *
 * @internal
 */
export async function writeBody(out: Writable, body: DispatchBody): Promise<void> {
  if (body === null) {
    out.end();
    return;
  }
  if (typeof body === 'string' || body instanceof Uint8Array) {
    out.end(body);
    return;
  }
  const source = body instanceof Readable ? body : (body as AsyncIterable<Uint8Array | string>);
  try {
    for await (const chunk of source) {
      if (out.destroyed) {
        break;
      }
      if (!out.write(chunk)) {
        await drained(out);
      }
    }
    if (!out.destroyed) {
      out.end();
    }
  } catch (failure) {
    out.destroy(failure instanceof Error ? failure : new Error(String(failure)));
  }
  if (body instanceof Readable && !body.destroyed && out.destroyed) {
    body.destroy();
  }
}
