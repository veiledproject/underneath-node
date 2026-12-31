/**
 * Underneath for Node.js: networking in which every connection is anonymous
 * by default.
 *
 * **Using a coding agent?** Point it to the
 * [Underneath skill](https://github.com/veiledproject/underneath-node/blob/v0.2.10/skills/underneath/SKILL.md),
 * in this package at `skills/underneath/SKILL.md`: what to know to write
 * correct, leak-free code with this package.
 *
 * @packageDocumentation
 * @module underneath
 */

import { createRequire } from 'node:module';

import { binding } from './binding.ts';
import {
  isNetworkLocked,
  restoreDefaults,
  useForDefaults,
  usingDefaults,
  watch,
} from './defaults.ts';
import { BodyReadable, DispatchController, Dispatcher, fetch } from './fetch.ts';
import * as onionKeys from './onion-namespace.ts';
import { bridgeAt } from './reach.ts';
import { defaultSession, purge, Session } from './session.ts';

export { defaultSession, purge, Session } from './session.ts';
export { bridgeAt } from './reach.ts';
export type {
  AutomaticReach,
  BridgeAddress,
  BridgeLookup,
  BridgeRequest,
  BridgesReach,
  BridgeStage,
  NoBridgesReason,
  Reach,
  Way,
} from './reach.ts';
export type {
  CheckBridgeOptions,
  Condition,
  Exposure,
  ExposureEvent,
  FetchBridgesOptions,
  Metrics,
  OfflineReason,
  PurgeOptions,
  ReadyEvent,
  ScopeOptions,
  SessionEventMap,
  SessionInterface,
  SessionOptions,
  Transport,
} from './session.ts';
export type { UnderneathError } from './errors.ts';
export * as onion from './onion-namespace.ts';
export { BodyReadable, DispatchController, Dispatcher, fetch } from './fetch.ts';
export type {
  AbortSignalLike,
  DispatchBody,
  DispatchConnectData,
  DispatchConnectOptions,
  DispatcherLike,
  DispatcherOptions,
  DispatchError,
  DispatchFunction,
  DispatchHandler,
  DispatchHeaders,
  DispatchInterceptor,
  DispatchOptions,
  DispatchPipelineHandlerData,
  DispatchPipelineOptions,
  DispatchRequestOptions,
  DispatchResponseData,
  DispatchStreamData,
  DispatchStreamFactoryData,
  DispatchUpgradeData,
  DispatchUpgradeOptions,
  FetchInit,
  H2Options,
  HeaderRecord,
  LegacyDispatchHandler,
  OriginStats,
  TlsConnectOptions,
} from './fetch.ts';
export {
  isNetworkLocked,
  restoreDefaults,
  useForDefaults,
  usingDefaults,
  watch,
} from './defaults.ts';
export type { DefaultsOptions } from './defaults.ts';

/** The versions of the package and of the Underneath core it is built on. */
export interface Versions {
  /** This package's version. */
  readonly package: string;
  /** The version of Underneath, the Rust library, that the addon is built on. */
  readonly core: string;
}

// The manifest names both versions once; this reads them from there.
const manifest = createRequire(import.meta.url)('../package.json') as {
  version: string;
  underneath: { core: string };
};

/** The versions of this package and of the core it is built on. */
export const version: Versions = Object.freeze({
  package: manifest.version,
  core: manifest.underneath.core,
});

/**
 * Loads the native addon now rather than at the first connection, and
 * throws at once if it is missing.
 *
 * @throws An error with the code `ERR_UNDERNEATH_BINARY` if the platform's
 *   addon is not installed or cannot be loaded.
 */
export function loadNative(): void {
  binding();
}

/** The package's members, as its default export, in the way Node's modules have one. */
export interface UnderneathModule {
  /** The same as {@link Session}. */
  Session: typeof Session;
  /** The same as {@link defaultSession}. */
  defaultSession: typeof defaultSession;
  /** The same as {@link purge}. */
  purge: typeof purge;
  /** The same as {@link bridgeAt}. */
  bridgeAt: typeof bridgeAt;
  /** The same as {@link onion}. */
  onion: typeof onionKeys;
  /** The same as {@link fetch}. */
  fetch: typeof fetch;
  /** The same as {@link Dispatcher}. */
  Dispatcher: typeof Dispatcher;
  /** The same as {@link DispatchController}. */
  DispatchController: typeof DispatchController;
  /** The same as {@link BodyReadable}. */
  BodyReadable: typeof BodyReadable;
  /** The same as {@link useForDefaults}. */
  useForDefaults: typeof useForDefaults;
  /** The same as {@link restoreDefaults}. */
  restoreDefaults: typeof restoreDefaults;
  /** The same as {@link usingDefaults}. */
  usingDefaults: typeof usingDefaults;
  /** The same as {@link isNetworkLocked}. */
  isNetworkLocked: typeof isNetworkLocked;
  /** The same as {@link watch}. */
  watch: typeof watch;
  /** The same as {@link version}. */
  version: typeof version;
  /** The same as {@link loadNative}. */
  loadNative: typeof loadNative;
}

/** The package, as `import underneath from 'underneath'` gives it. */
const underneath: UnderneathModule = {
  Session,
  defaultSession,
  purge,
  bridgeAt,
  onion: onionKeys,
  fetch,
  Dispatcher,
  DispatchController,
  BodyReadable,
  useForDefaults,
  restoreDefaults,
  usingDefaults,
  isNetworkLocked,
  watch,
  version,
  loadNative,
};

export default underneath;
