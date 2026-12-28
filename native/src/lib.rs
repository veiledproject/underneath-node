//! The addon: the core's sessions, streams, listeners, datagram sockets
//! and lookups, as the TypeScript layer uses them. Nothing here is the
//! package's interface, and no name of it reaches a user.

// napi-rs registers each `#[napi]` function with Node.js through code it
// leaves out of test builds, so there nothing calls a function the
// TypeScript layer calls, and the compiler would call it dead.
#![cfg_attr(test, allow(dead_code))]

mod datagram;
mod error;
mod listener;
mod onion;
mod reach;
mod session;
mod stream;
