/**
 * Loads the native addon of the platform Node.js runs on.
 *
 * The addon comes from one of the package's platform packages, which npm
 * installs alongside it by its `os`, `cpu` and `libc`. Nothing else is
 * loaded: there is no WebAssembly fallback, which could not reach the
 * network, and no path taken from the environment. The platform package
 * is looked for only in the `node_modules` folders above this package, as
 * npm installs it, never in Node's global folders, which `NODE_PATH` adds
 * to, and it must be this package's own version. Under Yarn's Plug'n'Play,
 * which installs no `node_modules` folders, Yarn's own map of the project's
 * dependencies resolves it instead.
 *
 * @packageDocumentation
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The callback a native call reports through: an error, or `null` and a
 * value.
 */
export type NativeCallback<T> = (error: Error | null, value: T) => void;

/** An address and port, as the addon reports them. */
export interface NativeAddress {
  address: string;
  /** `IPv4` or `IPv6`. */
  family: string;
  port: number;
}

/** Where a native listener listens. */
export interface NativeListenerAddress {
  /** An address, an onion address, or a path. */
  address: string;
  /** `IPv4`, `IPv6`, `onion`, or `path`. */
  family: string;
  port: number;
}

/** An event of the core: `kind` says which, and which fields are set. */
export interface NativeEvent {
  kind: string;
  exposure?: string;
  to?: string;
  from?: string;
  address?: string;
  lacking?: string;
  reason?: string;
  /** For `trying`, `notReached` and `ready`: the way to the Tor network. */
  way?: string;
  fromKeptState?: boolean;
  took?: number;
}

/** How a session's connections fare: times in milliseconds, absent while unknown. */
export interface NativeMetrics {
  condition: string;
  relayConnections: number;
  relayRoundTrip?: number;
  circuitsReady: number;
  circuitsBuilding: number;
  circuitsBuilt: number;
  circuitsFailed: number;
  circuitBuildTime?: number;
  connectionsOpened: number;
  connectionsFailed: number;
  connectionsRetried: number;
  connectTime?: number;
  onionConnectionsOpened: number;
  onionConnectionsFailed: number;
  onionConnectionsRetried: number;
  onionConnectTime?: number;
  bytesReceived: number;
  bytesSent: number;
}

/** A request to the Tor Project for bridges, as the addon takes it. */
export interface NativeBridgeRequest {
  country?: string;
  defaults: boolean;
  /** The address and port of the service, as `address:port`. */
  address?: string;
  /** The lines of the meek bridges to ask through. */
  through: string[];
  direct: boolean;
}

/** How a session may reach the Tor network, as the addon takes it. */
export interface NativeReach {
  /** `direct`, `bridges` or `automatic`. */
  mode: string;
  /** The bridge lines to use, or for `automatic` to prefer. */
  bridges: string[];
  relays: boolean;
  direct: boolean;
  fetch: boolean;
  request?: NativeBridgeRequest;
}

/** A question for the application's lookup, or without a name the end of one. */
export interface NativeLookup {
  id: number;
  name?: string;
}

/** A pluggable transport, as the addon takes it. */
export interface NativeTransport {
  path: string;
  protocols: string[];
  args?: string[];
}

/** What a native session starts with. */
export interface NativeSessionOptions {
  name: string;
  /** `state`, `freshGuards` or `nothing`. */
  persist: string;
  strict: boolean;
  refuse: string[];
  hostsFile?: string;
  noHostsFile: boolean;
  /** By the relays if there is none, or as the session opened without one goes by now. */
  reach?: NativeReach;
  /** `system`, `application` or `refused`. */
  bridgeLookup: string;
  transports: NativeTransport[];
  stateDir?: string;
  workDir?: string;
  identity?: Buffer;
  /** The addresses the session gives names, as a hosts file would. */
  hosts?: NativeHost[];
  /** A digest of the names above, of the client keys and of which function `bridgeLookup` is. */
  given?: string;
}

/** The addresses a session gives one name. */
export interface NativeHost {
  name: string;
  addresses: string[];
}

/** How an onion address is listened on. */
export interface NativeOnionOptions {
  circuitAddresses: boolean;
  /** The clients' public keys, 32 bytes each; any client if absent. */
  clients?: Buffer[];
  introductionRate?: number;
  introductionBurst?: number;
  introductionPoints?: number;
  clientPadding?: number;
  unpublished: boolean;
}

/** The rules of a scope of a session. */
export interface NativeScope {
  isolation?: string;
  fresh: boolean;
  family?: number;
  refuse: string[];
  strict: boolean;
  noHostsFile: boolean;
  exitPorts?: number[];
  shareExit: boolean;
  keepExit: boolean;
}

/** A handle on a session of the core, as the addon gives it. */
export interface NativeSession {
  readonly started: boolean;
  subscribe(sink: (event: NativeEvent) => void): void;
  /** The way to the Tor network, once the session has started. */
  readonly way: string | null;
  metrics(): NativeMetrics;
  setReach(reach: NativeReach): Promise<void>;
  /** Resolves to the milliseconds it took; `endCall(id)` ends it. */
  checkBridge(line: string, id: number): Promise<number>;
  fetchBridges(request: NativeBridgeRequest, id: number): Promise<string[]>;
  endCall(id: number): void;
  start(): Promise<void>;
  connect(host: string, port: number): Promise<NativeStream>;
  connectEarly(host: string, port: number): Promise<NativeStream>;
  connectPath(path: string): Promise<NativeStream>;
  listen(host: string, port: number): Promise<NativeListener>;
  listenOnion(
    key: NativeOnionKey,
    port: number,
    options: NativeOnionOptions,
  ): Promise<NativeListener>;
  setOnionClients(address: string, clients: Buffer[]): void;
  setOnionPublished(address: string, published: boolean): void;
  derive(scope: NativeScope, clientKey?: NativeClientKey | null): NativeSession;
  setHost(name: string, addresses: string[]): void;
  deleteHost(name: string): boolean;
  addClientKey(key: NativeClientKey): void;
  removeClientKey(address: string): void;
  listenPath(path: string, admit?: string[] | null): Promise<NativeListener>;
  bindUdp(host: string, port: number, family: number): Promise<NativeUdpSocket>;
  bindUdpFor(host: string, port: number, family: number): Promise<NativeUdpSocket>;
  lookup(host: string): Promise<string[]>;
  lookupAddr(address: string): Promise<string[]>;
  keepOnionKey(label: string): Promise<NativeOnionKey>;
  wipeOnionKey(label: string): Promise<void>;
  renewCircuits(): void;
  suspend(): void;
  resume(): void;
  networkChanged(): void;
  reconnect(): Promise<void>;
  close(): Promise<void>;
  closeSync(): void;
}

/** A stream of the core, as the addon gives it. */
export interface NativeStream {
  readonly peer: NativeAddress | null;
  readonly local: NativeAddress | null;
  readonly account: string | null;
  start(sink: NativeCallback<Buffer | null>): void;
  want(): void;
  write(data: Buffer): Promise<void>;
  shutdown(): Promise<void>;
  destroy(): void;
  ref(): void;
  unref(): void;
  connectBeside(address: string, port: number): Promise<NativeStream>;
  connected(): Promise<void>;
}

/** A listener of the core, as the addon gives it. */
export interface NativeListener {
  readonly address: NativeListenerAddress;
  start(sink: NativeCallback<NativeStream>): void;
  reachable(sink: NativeCallback<undefined>): void;
  close(): Promise<void>;
  ref(): void;
  unref(): void;
}

/** A datagram received, with its sender. */
export interface NativeDatagram {
  data: Buffer;
  address: string;
  /** `IPv4` or `IPv6`. */
  family: string;
  port: number;
}

/** A datagram socket of the core, as the addon gives it. */
export interface NativeUdpSocket {
  readonly address: NativeAddress;
  readonly peer: NativeAddress | null;
  start(sink: NativeCallback<NativeDatagram>): void;
  send(data: Buffer, host?: string, port?: number): Promise<number>;
  connect(host: string, port: number): Promise<NativeAddress>;
  disconnect(): Promise<void>;
  setTtl(ttl: number): void;
  close(): void;
  ref(): void;
  unref(): void;
}

/** An onion key, as the addon gives it. Its secret stays in the addon. */
export interface NativeOnionKey {
  readonly address: string;
  /** The public keys of the clients the address admits, 32 bytes each; empty for any client. */
  readonly clients: Buffer[];
  writeServiceDir(path: string): void;
  export(): Buffer;
}

/** A client key, as the addon gives it. Its secret stays in the addon. */
export interface NativeClientKey {
  readonly address: string;
  readonly publicKey: Buffer;
  writeFile(path: string): void;
  export(): Buffer;
}

/** What the addon exports. */
export interface Binding {
  NativeSession: {
    open(
      options: NativeSessionOptions,
      clientKeys?: NativeClientKey[],
      lookup?: (question: NativeLookup) => void,
    ): NativeSession;
  };
  NativeOnionKey: {
    generate(): NativeOnionKey;
    readServiceDir(path: string): NativeOnionKey;
    readFile(path: string): NativeOnionKey;
    fromSecret(secret: Buffer): NativeOnionKey;
  };
  NativeClientKey: {
    generate(address: string): NativeClientKey;
    fromSecret(address: string, secret: Buffer): NativeClientKey;
    readFile(path: string): NativeClientKey;
    readDir(path: string): NativeClientKey[];
  };
  parseClientPublicKey(text: string): Buffer;
  formatClientPublicKey(key: Buffer): string;
  readClientPublicKey(path: string): Buffer;
  readClientPublicKeys(path: string): Buffer[];
  writeClientPublicKey(key: Buffer, path: string): void;
  purge(name: string, stateDir?: string | null): Promise<void>;
  bridgeAt(line: string, address: string): string;
  answerLookup(id: number, addresses: string[], failure?: string | null): void;
  isOnionAddress(host: string): boolean;
  addressOfPublicKey(key: Buffer): string;
}

/** The error a missing or unloadable addon fails with. */
export interface BindingError extends Error {
  code: 'ERR_UNDERNEATH_BINARY';
}

/** What the running Node.js reports of its platform. */
export interface Runtime {
  platform: NodeJS.Platform;
  arch: string;
  /** Whether the C library is glibc, where the platform is Linux. */
  glibc: boolean;
}

const PLATFORMS: Readonly<Record<string, string>> = {
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'linux-x64-glibc': 'linux-x64-gnu',
  'linux-arm64-glibc': 'linux-arm64-gnu',
  'linux-x64-musl': 'linux-x64-musl',
  'linux-arm64-musl': 'linux-arm64-musl',
  'linux-arm-glibc': 'linux-arm-gnueabihf',
  'linux-ppc64-glibc': 'linux-ppc64-gnu',
  'linux-s390x-glibc': 'linux-s390x-gnu',
  'win32-x64': 'win32-x64-msvc',
  'win32-arm64': 'win32-arm64-msvc',
};

/**
 * Returns the name of the platform package for `runtime`, or `undefined`
 * where the package ships no addon.
 */
export function packageFor(runtime: Runtime): string | undefined {
  const libc = runtime.platform === 'linux' ? (runtime.glibc ? '-glibc' : '-musl') : '';
  const suffix = PLATFORMS[`${runtime.platform}-${runtime.arch}${libc}`];
  return suffix === undefined ? undefined : `@veiledproject/underneath-${suffix}`;
}

/** Returns what the running Node.js reports of its platform. */
export function currentRuntime(): Runtime {
  return {
    platform: process.platform,
    arch: process.arch,
    glibc: process.platform === 'linux' && hasGlibc(process.report),
  };
}

/** What the loader uses of `process.report`. */
export interface Reporter {
  /** Whether a report leaves out the process's sockets; Node.js 22 has it. */
  excludeNetwork?: boolean | undefined;
  getReport(): object;
}

/**
 * Returns whether the C library is glibc. Node.js reports the glibc it
 * runs on, and nothing on musl.
 *
 * A report lists the process's sockets with the names of their ends, which
 * Node.js looks up through the system's resolver, outside the session's
 * gate: the report leaves them out while it is made.
 */
export function hasGlibc(reporter: Reporter): boolean {
  const before = reporter.excludeNetwork;
  reporter.excludeNetwork = true;
  try {
    const report = reporter.getReport() as { header?: { glibcVersionRuntime?: unknown } };
    return typeof report.header?.glibcVersionRuntime === 'string';
  } finally {
    reporter.excludeNetwork = before;
  }
}

function bindingError(message: string, cause?: unknown): BindingError {
  const error = new Error(message, cause === undefined ? undefined : { cause }) as BindingError;
  error.code = 'ERR_UNDERNEATH_BINARY';
  return error;
}

let loaded: Binding | undefined;

/**
 * Returns the addon, loading it the first time.
 *
 * @throws An error with the code `ERR_UNDERNEATH_BINARY` if the platform
 *   has no addon, or its package is not installed or cannot be loaded. The
 *   message says how to install it.
 */
export function binding(): Binding {
  if (loaded === undefined) {
    const require = createRequire(import.meta.url);
    // `dist/binding.js` and `src/binding.ts` are both one folder down.
    const { version } = require('../package.json') as { version: string };
    loaded = load(
      currentRuntime(),
      require,
      dirname(fileURLToPath(import.meta.url)),
      version,
      plugAndPlay(require),
    );
  }
  return loaded;
}

/**
 * Returns a resolver of this package's dependencies under Yarn's
 * Plug'n'Play, or `undefined` elsewhere.
 *
 * Plug'n'Play replaces Node's resolution with its own, which finds a
 * dependency of a package by the project's map of dependencies alone, and
 * never in `NODE_PATH` or Node's global folders. Anywhere else, `resolve`
 * would look there too, so it is never called.
 */
function plugAndPlay(require: NodeJS.Require): Resolver | undefined {
  if (process.versions['pnp'] === undefined) {
    return undefined;
  }
  return (request) => require.resolve(request);
}

/**
 * Resolves a request for a file of a package to its path, as Yarn's
 * Plug'n'Play does for this package, or throws if it cannot.
 */
export type Resolver = (request: string) => string;

/** Returns the path of the manifest of `name` that `resolve` gives, or `undefined`. */
function resolvePackage(name: string, resolve: Resolver): string | undefined {
  try {
    return resolve(`${name}/package.json`);
  } catch {
    return undefined;
  }
}

/**
 * Returns the manifest of the package `name` in the `node_modules` folder
 * nearest above `from`, as Node.js would find it without its global
 * folders, or `undefined` if there is none.
 */
function findPackage(name: string, from: string): string | undefined {
  for (let folder = from; ;) {
    if (basename(folder) !== 'node_modules') {
      const manifest = join(folder, 'node_modules', name, 'package.json');
      if (existsSync(manifest)) {
        return manifest;
      }
    }
    const parent = dirname(folder);
    if (parent === folder) {
      return undefined;
    }
    folder = parent;
  }
}

/**
 * Loads the addon for `runtime` with `require`, from the platform package
 * of `version` that `pnp` resolves under Yarn's Plug'n'Play, or otherwise
 * nearest above the folder `from`. Separate from {@link binding} so the
 * tests can give it any platform and any resolver.
 */
export function load(
  runtime: Runtime,
  require: NodeJS.Require,
  from: string,
  version: string,
  pnp?: Resolver,
): Binding {
  const name = packageFor(runtime);
  const where = `${runtime.platform} ${runtime.arch}${runtime.platform === 'linux' ? (runtime.glibc ? ' (glibc)' : ' (musl)') : ''}`;
  if (name === undefined) {
    throw bindingError(
      `Underneath for Node.js has no native addon for ${where}. ` +
        'See the README for the platforms it supports.',
    );
  }
  const libc = runtime.platform === 'linux' ? ` --libc=${runtime.glibc ? 'glibc' : 'musl'}` : '';
  const reinstall =
    'Reinstall without --omit=optional, or for another platform with ' +
    `npm install --os=${runtime.platform} --cpu=${runtime.arch}${libc}.`;
  const manifestPath =
    (pnp === undefined ? undefined : resolvePackage(name, pnp)) ?? findPackage(name, from);
  if (manifestPath === undefined) {
    throw bindingError(
      `Underneath for Node.js could not load its native addon for ${where}, ` +
        `the package ${name}. It is an optional dependency, which npm leaves out ` +
        'with --omit=optional or when the lockfile was made on another platform. ' +
        (pnp === undefined
          ? reinstall
          : "Yarn's Plug'n'Play did not resolve it either: Yarn installs it only " +
            'for the platforms that supportedArchitectures in .yarnrc.yml names, ' +
            'this one by default. Run yarn install on this platform.'),
      Object.assign(new Error(`Cannot find the package ${name} above ${from}`), {
        code: 'MODULE_NOT_FOUND',
      }),
    );
  }
  let manifest: { name?: unknown; version?: unknown; main?: unknown };
  try {
    manifest = require(manifestPath) as typeof manifest;
  } catch (cause) {
    throw bindingError(
      `Underneath for Node.js could not read ${manifestPath}. ${reinstall}`,
      cause,
    );
  }
  const { main } = manifest;
  if (manifest.name !== name || typeof main !== 'string' || basename(main) !== main) {
    throw bindingError(
      `Underneath for Node.js found no package ${name} at ${dirname(manifestPath)}. ${reinstall}`,
    );
  }
  if (manifest.version !== version) {
    throw bindingError(
      `Underneath for Node.js ${version} found its native addon at version ` +
        `${String(manifest.version)}, in ${dirname(manifestPath)}. Reinstall underneath, ` +
        'so npm installs the addon of its version.',
    );
  }
  try {
    return require(join(dirname(manifestPath), main)) as Binding;
  } catch (cause) {
    throw bindingError(
      `Underneath for Node.js could not load its native addon for ${where}, ` +
        `from the package ${name}. ${reinstall}`,
      cause,
    );
  }
}
