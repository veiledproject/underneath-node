//! The addon: the core's sessions, streams, listeners, datagram sockets
//! and lookups, as the TypeScript layer uses them. Nothing here is the
//! package's interface, and no name of it reaches a user.

mod datagram;
mod error;
mod listener;
mod onion;
mod session;
mod stream;
