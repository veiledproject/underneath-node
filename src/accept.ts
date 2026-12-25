/**
 * The socket of a connection a listener accepted, which `Socket` makes
 * with its own private state: for this package's listeners and the test
 * session's. It is apart from `underneath/net` so that no user reaches it.
 *
 * @packageDocumentation
 */

import type { NativeStream } from './binding.ts';
import type { Socket } from './net.ts';
import type { Session } from './session.ts';

type Make = (
  native: NativeStream,
  onion: boolean,
  allowHalfOpen: boolean,
  highWaterMark?: number,
  session?: Session,
) => Socket;

let make: Make | undefined;

/** Sets how an accepted socket is made: called once, by `Socket` itself. */
export function makeAcceptedWith(given: Make): void {
  make = given;
}

/**
 * Returns the socket of a connection that a listener on `onion` or not
 * accepted, with the server's `highWaterMark` where it has one, and its
 * session if the listener is on an onion address.
 */
export function accepted(
  native: NativeStream,
  onion: boolean,
  allowHalfOpen: boolean,
  highWaterMark?: number,
  session?: Session,
): Socket {
  if (make === undefined) {
    throw new Error('underneath/net is not loaded');
  }
  return make(native, onion, allowHalfOpen, highWaterMark, session);
}
