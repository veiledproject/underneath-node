/**
 * The `onion` namespace of the package's root: the public members of the
 * module of onion keys, without the handles the rest of the package uses.
 *
 * @packageDocumentation
 */

export {
  addressOf,
  ClientKey,
  ClientPublicKey,
  generateClientKey,
  generateKey,
  importClientKey,
  importKey,
  isOnionAddress,
  MAX_CLIENTS,
  OnionKey,
  readClientKey,
  readClientKeys,
  readClientPublicKey,
  readClientPublicKeys,
  readKey,
  readKeyFile,
  writeClientKey,
  writeClientPublicKey,
  writeKey,
} from './onion.ts';
