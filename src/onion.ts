/**
 * Onion keys: the key of an onion address, which a server needs to listen
 * on it, and the keys of client authorization, with which an onion address
 * admits only the clients it names.
 *
 * @packageDocumentation
 */

import { inspect } from 'node:util';

import { binding, type NativeClientKey, type NativeOnionKey } from './binding.ts';
import { fromNative, invalidArgType, invalidArgValue } from './errors.ts';

// Each key's handle on the addon, out of reach of everything but
// `nativeOnionKey`.
const natives = new WeakMap<OnionKey, NativeOnionKey>();

// The classes' own constructors and fields, reached only from this module:
// each class sets them in a static block, so none is a member a user sees.
let makeOnionKey: (native: NativeOnionKey) => OnionKey;
let makeClientPublicKey: (bytes: Buffer) => ClientPublicKey;
let bytesOf: (key: ClientPublicKey) => Buffer;
let makeClientKey: (native: NativeClientKey) => ClientKey;

/**
 * The key of an onion address. Its secret stays inside the addon: it is
 * never a string, and never shows in a log, an error or `JSON.stringify`.
 * It leaves only with `export()`, or into a service folder with
 * `writeKey`.
 */
export class OnionKey {
  /** The onion address, ending in `.onion`. */
  readonly address: string;

  private constructor(native: NativeOnionKey) {
    this.address = native.address;
    natives.set(this, native);
  }

  static {
    makeOnionKey = (native) => new OnionKey(native);
  }

  /**
   * Returns the key's secret, the 64-byte expanded key in the form C Tor
   * keeps it, for the application's own store, such as a keychain. The
   * `Buffer` is a copy the key no longer looks after: clear it with
   * `buffer.fill(0)` once it is stored. `onion.importKey()` makes the key
   * again.
   */
  export(): Buffer {
    return nativeOnionKey(this).export();
  }

  /** Returns what may be shown of the key: its address. */
  toJSON(): {
    /** The onion address. */
    address: string;
  } {
    return { address: this.address };
  }
}

// `util.inspect` and `console.log` show a key by its address alone. It is set
// on the prototype, since a computed name in the class would need its type
// inferred, which isolated declarations forbid.
Object.defineProperty(OnionKey.prototype, inspect.custom, {
  value(this: OnionKey): string {
    return `OnionKey { address: '${this.address}' }`;
  },
});

/** Makes the key of a new onion address. */
export function generateKey(): OnionKey {
  try {
    return makeOnionKey(binding().NativeOnionKey.generate());
  } catch (failure) {
    throw fromNative(failure);
  }
}

/**
 * Makes the key from its secret: 32 bytes are an ed25519 seed, 64 the
 * expanded key that `key.export()` gives.
 *
 * The bytes passed are cleared as soon as they are taken, whether or not
 * a key is made; pass a copy, such as `Buffer.from(secret)`, to keep them
 * for a retry.
 *
 * @throws `ERR_INVALID_ARG_VALUE` for any other length, and
 *   `ERR_UNDERNEATH_INVALID_KEY` for bytes that are no key.
 */
export function importKey(secret: Uint8Array): OnionKey {
  if (!(secret instanceof Uint8Array)) {
    throw invalidArgType('secret', 'an instance of Uint8Array or Buffer', secret, true);
  }
  if (secret.length !== 32 && secret.length !== 64) {
    throw invalidArgValue('secret', secret.length, 'must be 32 or 64 bytes long');
  }
  const copy = Buffer.from(secret);
  secret.fill(0);
  try {
    return makeOnionKey(binding().NativeOnionKey.fromSecret(copy));
  } catch (failure) {
    throw fromNative(failure);
  } finally {
    copy.fill(0);
  }
}

/**
 * Reads the key from `dir`, a service folder as C Tor writes it for
 * `HiddenServiceDir`, with the clients its `authorized_clients` folder
 * admits, if it has one: a server listening on the key then admits those
 * clients alone, unless `listen()` names others with `clientAuth`.
 *
 * @throws `ENOENT` if the folder does not exist, another of the system's
 *   codes, such as `EACCES`, for a file or folder that cannot be read, and
 *   `ERR_UNDERNEATH_INVALID_KEY` if what it holds cannot be used: no key
 *   file, no key, or a file or folder that does not belong to the user
 *   alone.
 */
export function readKey(dir: string): OnionKey {
  if (typeof dir !== 'string') {
    throw invalidArgType('dir', 'of type string', dir);
  }
  try {
    return makeOnionKey(binding().NativeOnionKey.readServiceDir(dir));
  } catch (failure) {
    throw fromNative(failure, { path: dir });
  }
}

/**
 * Reads the key in the file at `file`: C Tor's `hs_ed25519_secret_key` on
 * its own, as a service folder holds it, for a key kept apart from its
 * folder. `readKey()` reads a whole service folder.
 *
 * @throws `ENOENT` if the file does not exist, a system code such as
 *   `EACCES` if it cannot be read, and `ERR_UNDERNEATH_INVALID_KEY` if it
 *   holds no key.
 */
export function readKeyFile(file: string): OnionKey {
  if (typeof file !== 'string') {
    throw invalidArgType('file', 'of type string', file);
  }
  try {
    return makeOnionKey(binding().NativeOnionKey.readFile(file));
  } catch (failure) {
    throw fromNative(failure, { path: file });
  }
}

/**
 * Writes `key` into `dir` as a service folder, which C Tor reads as a
 * `HiddenServiceDir`. The folder is made, and only the user may enter it;
 * on Windows it takes the permissions of the folder it is made in. A key
 * on disk is only as safe as the disk.
 *
 * @throws An error if `dir` already exists or cannot be written; whatever
 *   was written is then removed.
 */
export function writeKey(key: OnionKey, dir: string): void {
  if (typeof dir !== 'string') {
    throw invalidArgType('dir', 'of type string', dir);
  }
  try {
    nativeOnionKey(key).writeServiceDir(dir);
  } catch (failure) {
    throw fromNative(failure, { path: dir });
  }
}

/**
 * Returns the addon's handle of `key`.
 *
 * @internal
 */
export function nativeOnionKey(key: OnionKey): NativeOnionKey {
  const native = natives.get(key);
  if (native === undefined) {
    throw invalidArgType('key', 'an instance of OnionKey', key);
  }
  return native;
}

/** The most clients one onion address can admit. */
export const MAX_CLIENTS = 160;

// Each client key's handle on the addon.
const clientNatives = new WeakMap<ClientKey, NativeClientKey>();

/**
 * The public half of a client's key, which an onion address admits. It is
 * not a secret: its text, `descriptor:x25519:<key>`, is what C Tor keeps in
 * a service's `authorized_clients` folder, and what a client hands the
 * service's operator.
 *
 * The clients an address admits decide who can find it, since only they
 * can read its descriptor. They do not decide who may use it: a client
 * whose key is removed may still reach the address for a while from what
 * it read before. An application that must turn a client away checks who
 * is at the other end in its own protocol.
 */
export class ClientPublicKey {
  #bytes: Buffer;

  private constructor(bytes: Buffer) {
    this.#bytes = bytes;
  }

  static {
    makeClientPublicKey = (bytes) => new ClientPublicKey(bytes);
    bytesOf = (key) => key.#bytes;
  }

  /**
   * Makes the key from its text, `descriptor:x25519:<key>`, or from its 32
   * bytes.
   *
   * @throws `ERR_UNDERNEATH_INVALID_KEY` for text that is no such key, and
   *   `ERR_INVALID_ARG_VALUE` for bytes that are not 32.
   */
  static from(key: string | Uint8Array): ClientPublicKey {
    if (typeof key === 'string') {
      try {
        return new ClientPublicKey(binding().parseClientPublicKey(key));
      } catch (failure) {
        throw fromNative(failure);
      }
    }
    if (!(key instanceof Uint8Array)) {
      throw invalidArgType('key', 'of type string or an instance of Uint8Array', key);
    }
    if (key.length !== 32) {
      throw invalidArgValue('key', key.length, 'must be 32 bytes long');
    }
    return new ClientPublicKey(Buffer.from(key));
  }

  /** Returns the key's 32 bytes, a copy. */
  export(): Buffer {
    return Buffer.from(this.#bytes);
  }

  /** Returns whether `other` is the same key. */
  equals(other: ClientPublicKey): boolean {
    return other instanceof ClientPublicKey && this.#bytes.equals(other.#bytes);
  }

  /** Returns the key's text, `descriptor:x25519:<key>`. */
  toString(): string {
    return binding().formatClientPublicKey(this.#bytes);
  }

  /** Returns the key's text. */
  toJSON(): string {
    return this.toString();
  }
}

Object.defineProperty(ClientPublicKey.prototype, inspect.custom, {
  value(this: ClientPublicKey): string {
    return `ClientPublicKey { '${this.toString()}' }`;
  },
});

/**
 * The key of a client of one onion service that requires client
 * authorization. A session that holds it, through the `clientKeys` option
 * or `session.addClientKey()`, can reach that service.
 *
 * Its secret stays inside the addon: it is never a string, and never shows
 * in a log, an error or `JSON.stringify`. It leaves only with `export()`
 * or `writeClientKey()`.
 */
export class ClientKey {
  /** The address of the onion service the key is for, ending in `.onion`. */
  readonly address: string;
  /** The key's public half, which the service must admit. */
  readonly publicKey: ClientPublicKey;

  private constructor(native: NativeClientKey) {
    this.address = native.address;
    this.publicKey = makeClientPublicKey(Buffer.from(native.publicKey));
    clientNatives.set(this, native);
  }

  static {
    makeClientKey = (native) => new ClientKey(native);
  }

  /**
   * Returns the key's secret, its 32-byte x25519 private key, for the
   * application's own store. The `Buffer` is a copy the key no longer
   * looks after: clear it with `buffer.fill(0)` once it is stored.
   * `onion.importClientKey()` makes the key again.
   */
  export(): Buffer {
    return nativeClientKey(this).export();
  }

  /** Returns what may be shown of the key: its address and public key. */
  toJSON(): {
    /** The onion address. */
    address: string;
    /** The public key's text. */
    publicKey: string;
  } {
    return { address: this.address, publicKey: this.publicKey.toString() };
  }
}

Object.defineProperty(ClientKey.prototype, inspect.custom, {
  value(this: ClientKey): string {
    return `ClientKey { address: '${this.address}' }`;
  },
});

/**
 * Makes a new client key for the onion service at `address`, with or
 * without `.onion`. This is for a service that issues keys to its own
 * clients: it admits the key's `publicKey`, and hands the key to the
 * client.
 *
 * @throws `ERR_UNDERNEATH_INVALID_KEY` if `address` is not an onion
 *   address.
 */
export function generateClientKey(address: string): ClientKey {
  if (typeof address !== 'string') {
    throw invalidArgType('address', 'of type string', address);
  }
  try {
    return makeClientKey(binding().NativeClientKey.generate(address));
  } catch (failure) {
    throw fromNative(failure);
  }
}

/**
 * Makes the client key for `address` from its 32-byte secret, as
 * `key.export()` gives it.
 *
 * The bytes passed are cleared as soon as they are taken, whether or not
 * a key is made; pass a copy, such as `Buffer.from(secret)`, to keep them
 * for a retry.
 *
 * @throws `ERR_INVALID_ARG_VALUE` for a secret that is not 32 bytes, and
 *   `ERR_UNDERNEATH_INVALID_KEY` if `address` is not an onion address.
 */
export function importClientKey(address: string, secret: Uint8Array): ClientKey {
  if (typeof address !== 'string') {
    throw invalidArgType('address', 'of type string', address);
  }
  if (!(secret instanceof Uint8Array)) {
    throw invalidArgType('secret', 'an instance of Uint8Array or Buffer', secret, true);
  }
  if (secret.length !== 32) {
    throw invalidArgValue('secret', secret.length, 'must be 32 bytes long');
  }
  const copy = Buffer.from(secret);
  secret.fill(0);
  try {
    return makeClientKey(binding().NativeClientKey.fromSecret(address, copy));
  } catch (failure) {
    throw fromNative(failure);
  } finally {
    copy.fill(0);
  }
}

/**
 * Reads the client key in the file at `file`, as C Tor reads each file of
 * its `ClientOnionAuthDir`: `<address>:descriptor:x25519:<key>`. The file
 * must belong to the user alone, which is not checked on Windows.
 *
 * @throws `ENOENT` if the file does not exist, another of the system's
 *   codes, such as `EACCES`, if it cannot be read, and
 *   `ERR_UNDERNEATH_INVALID_KEY` if it holds no key or is not private.
 */
export function readClientKey(file: string): ClientKey {
  if (typeof file !== 'string') {
    throw invalidArgType('file', 'of type string', file);
  }
  try {
    return makeClientKey(binding().NativeClientKey.readFile(file));
  } catch (failure) {
    throw fromNative(failure, { path: file });
  }
}

/**
 * Reads the client keys in `dir`, as C Tor reads its `ClientOnionAuthDir`:
 * one from each file whose name ends in `.auth_private`, in order of their
 * names. Other files are ignored.
 *
 * @throws `ENOENT` if the folder does not exist, another of the system's
 *   codes, such as `EACCES`, if it cannot be read, and
 *   `ERR_UNDERNEATH_INVALID_KEY` for a file that holds no key, or a folder
 *   or file that is not private.
 */
export function readClientKeys(dir: string): ClientKey[] {
  if (typeof dir !== 'string') {
    throw invalidArgType('dir', 'of type string', dir);
  }
  try {
    return binding()
      .NativeClientKey.readDir(dir)
      .map((native) => makeClientKey(native));
  } catch (failure) {
    throw fromNative(failure, { path: dir });
  }
}

/**
 * Writes `key` to a new file at `file` that only the user may read, as C
 * Tor keeps one in a `ClientOnionAuthDir`. Name the file with the ending
 * `.auth_private`, which `readClientKeys()` and C Tor look for.
 *
 * This reveals the secret: whoever reads the file can reach the service as
 * this client. On Windows the file takes the permissions of its folder.
 *
 * @throws An error if the file already exists or cannot be written.
 */
export function writeClientKey(key: ClientKey, file: string): void {
  if (typeof file !== 'string') {
    throw invalidArgType('file', 'of type string', file);
  }
  try {
    nativeClientKey(key).writeFile(file);
  } catch (failure) {
    throw fromNative(failure, { path: file });
  }
}

/**
 * Reads the client public key in the file at `file`, as a service's
 * `authorized_clients` folder holds one.
 *
 * @throws `ENOENT` if the file does not exist, another of the system's
 *   codes, such as `EACCES`, if it cannot be read, and
 *   `ERR_UNDERNEATH_INVALID_KEY` if it holds no key.
 */
export function readClientPublicKey(file: string): ClientPublicKey {
  if (typeof file !== 'string') {
    throw invalidArgType('file', 'of type string', file);
  }
  try {
    return makeClientPublicKey(binding().readClientPublicKey(file));
  } catch (failure) {
    throw fromNative(failure, { path: file });
  }
}

/**
 * Reads the client public keys in `dir`, as C Tor reads a service's
 * `authorized_clients`: one from each file whose name ends in `.auth`, in
 * order of their names.
 *
 * @throws `ENOENT` if the folder does not exist, another of the system's
 *   codes, such as `EACCES`, if it cannot be read, and
 *   `ERR_UNDERNEATH_INVALID_KEY` for a file that holds no key.
 */
export function readClientPublicKeys(dir: string): ClientPublicKey[] {
  if (typeof dir !== 'string') {
    throw invalidArgType('dir', 'of type string', dir);
  }
  try {
    return binding()
      .readClientPublicKeys(dir)
      .map((bytes) => makeClientPublicKey(bytes));
  } catch (failure) {
    throw fromNative(failure, { path: dir });
  }
}

/**
 * Writes `key` to a new file at `file`, as a service's `authorized_clients`
 * folder holds one. Name the file with the ending `.auth`. Only the user
 * may read it, since it says who may find the address.
 *
 * @throws An error if the file already exists or cannot be written.
 */
export function writeClientPublicKey(key: ClientPublicKey, file: string): void {
  if (typeof file !== 'string') {
    throw invalidArgType('file', 'of type string', file);
  }
  try {
    binding().writeClientPublicKey(clientPublicKeyBytes(key, 'key'), file);
  } catch (failure) {
    throw fromNative(failure, { path: file });
  }
}

/**
 * Returns the addon's handle of `key`.
 *
 * @internal
 */
export function nativeClientKey(key: ClientKey): NativeClientKey {
  const native = clientNatives.get(key);
  if (native === undefined) {
    throw invalidArgType('key', 'an instance of ClientKey', key);
  }
  return native;
}

/**
 * Returns the bytes of `key`, a `ClientPublicKey`.
 *
 * @internal
 */
export function clientPublicKeyBytes(key: unknown, name: string): Buffer {
  if (!(key instanceof ClientPublicKey)) {
    throw invalidArgType(name, 'an instance of ClientPublicKey', key);
  }
  // A copy: the key's own bytes stay its own.
  return Buffer.from(bytesOf(key));
}

/**
 * Returns the key of the addon's handle `native`.
 *
 * @internal
 */
export function onionKeyOf(native: NativeOnionKey): OnionKey {
  return makeOnionKey(native);
}

/**
 * Returns whether `host` is a valid onion address, or a name under one, as
 * Tor reads it: the last two labels count, and the version and checksum
 * must be right. Letter case and one final dot are ignored. The check is
 * made offline.
 */
export function isOnionAddress(host: string): boolean {
  if (typeof host !== 'string') {
    throw invalidArgType('host', 'of type string', host);
  }
  return binding().isOnionAddress(host);
}

/**
 * Returns the onion address, with `.onion`, of an onion service's 32-byte
 * ed25519 public key.
 *
 * @throws `ERR_INVALID_ARG_VALUE` for a key that is not 32 bytes, and
 *   `ERR_UNDERNEATH_INVALID_KEY` for bytes that are not a public key an
 *   address can have.
 */
export function addressOf(publicKey: Uint8Array): string {
  if (!(publicKey instanceof Uint8Array)) {
    throw invalidArgType('publicKey', 'an instance of Uint8Array or Buffer', publicKey);
  }
  if (publicKey.length !== 32) {
    throw invalidArgValue('publicKey', publicKey.length, 'must be 32 bytes long');
  }
  try {
    return binding().addressOfPublicKey(Buffer.from(publicKey));
  } catch (failure) {
    throw fromNative(failure);
  }
}
