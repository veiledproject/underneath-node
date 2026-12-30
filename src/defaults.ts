/**
 * The defaults switch, the lock's check and the report of Node's own
 * connections: the second and third levels of protection, each chosen by
 * the application, never by importing the package.
 *
 * @packageDocumentation
 */

import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import nodeHttp from 'node:http';
import nodeHttps from 'node:https';
import type { Socket as NodeSocket } from 'node:net';

import { invalidArgType } from './errors.ts';
import { dispatcherFor } from './fetch.ts';
import { agentFor as httpAgentFor } from './http.ts';
import { agentFor as httpsAgentFor } from './https.ts';
import { defaultSession, Session } from './session.ts';

export { isNetworkLocked } from './lock.ts';

/** Options of `useForDefaults`. */
export interface DefaultsOptions {
  /** The session Node's defaults then go through. Default: `defaultSession`. */
  session?: Session;
}

/** Node's defaults, as they were before the first `useForDefaults()` or as it set them. */
interface Defaults {
  http: nodeHttp.Agent;
  https: nodeHttps.Agent;
  /** The global dispatcher of Node's own fetch on Node.js 26, and of undici 8. */
  current: unknown;
  /** The global dispatcher of Node's own fetch on Node.js 22 and 24. */
  legacy: unknown;
}

const global = globalThis as unknown as Record<symbol, unknown>;

/** The global key of the dispatcher that the `fetch` of Node.js 26 reads, and undici 8's. */
const CURRENT = Symbol.for('undici.globalDispatcher.2');
/** The global key of the dispatcher that the `fetch` of Node.js 22 and 24 reads. */
const LEGACY = Symbol.for('undici.globalDispatcher.1');

let saved: Defaults | undefined;
let set: Defaults | undefined;

function install(defaults: Defaults): void {
  nodeHttp.globalAgent = defaults.http;
  nodeHttps.globalAgent = defaults.https;
  // Node.js defines both keys writable; each is written as it was read, so
  // that one an application set apart from the other is kept.
  global[CURRENT] = defaults.current;
  global[LEGACY] = defaults.legacy;
}

/**
 * Sets Node's own defaults to go through a session: `http.globalAgent`,
 * `https.globalAgent`, and the global dispatcher that `fetch()` reads.
 *
 * Code that uses the defaults then goes through Tor: plain `fetch()`, and
 * `http.get` and `https.get` with no agent of their own. Code that passes
 * an agent or dispatcher of its own keeps it, and Node's `net`, `tls`,
 * `http2` and `dns` are not touched. Each worker thread has defaults of its
 * own: call it there too. These are settings Node.js provides, not patches. Calling it again moves the defaults to another session;
 * `restoreDefaults()` undoes it.
 *
 * @example
 * ```ts
 * import { useForDefaults } from 'underneath';
 *
 * useForDefaults();
 * const response = await fetch('https://example.com/'); // through Tor
 * ```
 *
 * @throws `ERR_INVALID_ARG_TYPE` for a `session` that is not one, before
 *   anything changes.
 */
export function useForDefaults(options: DefaultsOptions = {}): void {
  const given: unknown = options.session;
  if (given !== undefined && !(given instanceof Session)) {
    throw invalidArgType('options.session', 'an instance of Session', given);
  }
  const session = options.session ?? defaultSession;
  const dispatcher = dispatcherFor(session);
  const next: Defaults = {
    http: httpAgentFor(session),
    https: httpsAgentFor(session),
    // The dispatcher takes the handlers of both forms, so it is the same
    // under both keys.
    current: dispatcher,
    legacy: dispatcher,
  };
  saved ??= {
    http: nodeHttp.globalAgent,
    https: nodeHttps.globalAgent,
    current: global[CURRENT],
    legacy: global[LEGACY],
  };
  install(next);
  set = next;
}

/**
 * Puts Node's defaults back as they were before `useForDefaults()`, each
 * global dispatcher as it was. Does nothing if it was not called.
 */
export function restoreDefaults(): void {
  if (saved === undefined) {
    return;
  }
  install(saved);
  saved = undefined;
  set = undefined;
}

/**
 * Whether `useForDefaults()` is in effect: it was called, and Node's
 * defaults are still the ones it set, none replaced since by other code.
 */
export function usingDefaults(): boolean {
  return (
    nodeHttp.globalAgent === set?.http &&
    nodeHttps.globalAgent === set.https &&
    global[CURRENT] === set.current &&
    global[LEGACY] === set.legacy
  );
}

const CHANNEL = 'net.client.socket';

let watching: ((message: unknown) => void) | undefined;

/**
 * Reports each connection Node.js opens itself, around this package, with
 * a process warning, `UNDERNEATH_DIRECT_CONNECTION`, once it connects. It
 * changes nothing and refuses nothing; it is for finding the code that
 * still uses Node's own networking while moving it over. Returns a
 * function that stops the report.
 *
 * It sees the connections of `net`, `tls`, `http` and Node's `fetch`,
 * through `diagnostics_channel`, as far as the release of Node.js
 * announces them there: early releases of Node.js 24 announce only those
 * of `net.connect()`. It sees none of other native addons or of child
 * processes, and no `node:dgram` datagram or `node:dns` lookup. One report
 * runs at a time: calling `watch()` again while it runs returns the same
 * function, which stops the report for every caller.
 */
export function watch(): () => void {
  if (watching === undefined) {
    const listener = (message: unknown): void => {
      const { socket } = message as { socket: NodeSocket };
      socket.once('connect', () => {
        // A connection made after the report stopped is not reported.
        if (watching !== listener) {
          return;
        }
        const to =
          socket.remoteAddress === undefined
            ? 'a local socket'
            : `${socket.remoteAddress}:${String(socket.remotePort)}`;
        process.emitWarning(`Node.js connected to ${to} by itself, outside Underneath.`, {
          code: 'UNDERNEATH_DIRECT_CONNECTION',
        });
      });
    };
    subscribe(CHANNEL, listener);
    watching = listener;
  }
  return unwatch;
}

/** Stops the report that `watch()` started. Does nothing if none runs. */
function unwatch(): void {
  if (watching !== undefined) {
    unsubscribe(CHANNEL, watching);
    watching = undefined;
  }
}
