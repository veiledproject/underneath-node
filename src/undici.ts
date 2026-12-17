/**
 * undici, loaded so that loading it changes nothing of Node's own fetch.
 *
 * undici installs a default agent under the global keys its releases read
 * when it finds none under its own. Under the key that older releases read,
 * among them the undici inside Node.js 22 and 24, that replaces a
 * dispatcher an application or Node.js set, or makes Node's fetch use this
 * package's undici in place of its own. This module puts that key back as
 * it was. Every module of the package takes undici from here, never by an
 * import of its own, so that this runs first.
 *
 * @packageDocumentation
 */

import { createRequire } from 'node:module';

import type * as Undici from 'undici';

/** The global key of the dispatcher that undici 8 and Node's own fetch read. */
export const CURRENT: symbol = Symbol.for('undici.globalDispatcher.2');
/** The global key of the dispatcher that earlier releases of undici read. */
export const LEGACY: symbol = Symbol.for('undici.globalDispatcher.1');

const global = globalThis as unknown as Record<symbol, unknown>;
const legacy = global[LEGACY];
const undici = createRequire(import.meta.url)('undici') as typeof Undici;
if (global[LEGACY] !== legacy) {
  // undici defines the key writable, so its value can be put back.
  global[LEGACY] = legacy;
}

/** undici's `Agent`. */
export const Agent: typeof Undici.Agent = undici.Agent;
/** undici's `buildConnector`. */
export const buildConnector: typeof Undici.buildConnector = undici.buildConnector;
/** undici's adapter of a handler of its earlier releases. */
export const Dispatcher1Wrapper: typeof Undici.Dispatcher1Wrapper = undici.Dispatcher1Wrapper;
/** undici's errors. */
export const errors: typeof Undici.errors = undici.errors;
