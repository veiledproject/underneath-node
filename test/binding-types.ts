// Holds src/binding.ts, the addon's interface as the package declares it,
// to native/target/napi.d.ts, which napi writes from the Rust code at each
// build of the addon: every type and member alike both ways, so a change
// in the Rust code that the package's declarations miss fails to compile.
// Typechecked only, after `npm run build:native`.

import type * as made from '../native/target/napi.d.ts';
import type * as own from '../src/binding.ts';

/** `true` when `A` and `B` have the same keys and each is assignable to the other. */
type Same<A, B> = [keyof A] extends [keyof B]
  ? [keyof B] extends [keyof A]
    ? [A] extends [B]
      ? [B] extends [A]
        ? true
        : false
      : false
    : false
  : false;

/** What the addon exports, as napi declares it: of a class, its statics. */
type Made = {
  [K in keyof typeof made]: (typeof made)[K] extends abstract new (...args: never) => unknown
    ? Omit<(typeof made)[K], 'prototype'>
    : (typeof made)[K];
};

function holds<T extends true>(): T | undefined {
  return undefined;
}

holds<Same<own.NativeAddress, made.NativeAddress>>();
holds<Same<own.NativeListenerAddress, made.NativeListenerAddress>>();
holds<Same<own.NativeEvent, made.NativeEvent>>();
holds<Same<own.NativeReach, made.NativeReach>>();
holds<Same<own.NativeBridgeRequest, made.NativeBridgeRequest>>();
holds<Same<own.NativeLookup, made.NativeLookup>>();
holds<Same<own.NativeTransport, made.NativeTransport>>();
holds<Same<own.NativeSessionOptions, made.NativeSessionOptions>>();
holds<Same<own.NativeHost, made.NativeHost>>();
holds<Same<own.NativeOnionOptions, made.NativeOnionOptions>>();
holds<Same<own.NativeScope, made.NativeScope>>();
holds<Same<own.NativeDatagram, made.NativeDatagram>>();
holds<Same<own.NativeSession, made.NativeSession>>();
holds<Same<own.NativeStream, made.NativeStream>>();
holds<Same<own.NativeListener, made.NativeListener>>();
holds<Same<own.NativeUdpSocket, made.NativeUdpSocket>>();
holds<Same<own.NativeOnionKey, made.NativeOnionKey>>();
holds<Same<own.NativeClientKey, made.NativeClientKey>>();
// The exports member by member: the package declares them as methods,
// napi as functions, which the whole-object comparison tells apart. The
// classes whose objects only the addon makes have no place in `Binding`.
type Exported = Exclude<keyof Made, 'NativeListener' | 'NativeStream' | 'NativeUdpSocket'>;
holds<
  [keyof own.Binding] extends [Exported]
    ? [Exported] extends [keyof own.Binding]
      ? true
      : false
    : false
>();
holds<{ [K in keyof own.Binding]: Same<own.Binding[K], Made[K]> }[keyof own.Binding]>();
