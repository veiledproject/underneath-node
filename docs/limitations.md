# Limitations

## What Tor protects

The package protects the network path: the servers a program reaches
don't learn where it runs, and no single point along the way sees both
ends. It does not decide what the program sends. A cookie, an account, a
fingerprint of the client, or a request sent in the clear can still tell
who is at the other end, and the exit relay can read and change what is
not encrypted, as anyone on the path to a server could without Tor. Use
TLS for anything that should stay private.

What goes through Tor is what goes through the package. Node's own
modules, other libraries that open sockets themselves, other native
addons and child processes go directly, unless
[the defaults switch or the lock](protection.md) covers them; that
chapter says exactly what each covers.

## What is left out

- **UDP beyond the local network.** Tor carries no datagrams, so
  `underneath/dgram` sends only to private addresses of this machine and
  its network, through the gate, never to the internet. It sends no
  broadcast and no multicast, joins no group, and binds one private
  address, never every interface.
- **Proof of work for onion services.** The algorithms it needs are
  available only under the LGPL, and the package's binaries contain
  only permissively licensed code. A server cannot ask its clients for
  proof of work, and a client cannot solve it: an onion service that
  asks for it while under attack serves the clients that solve it first,
  so a connection from this package may wait or fail until the attack
  ends.
- **A blocking interface.** Node.js does not block, so there is none.
- **Socket tuning**: binding to an interface, packet marks, VLAN
  priority, Multipath TCP and the like. A stream through Tor has no
  socket of its own on this machine to tune.
- **Members that need Node's own socket handle**, such as the `fd` and
  `onread` options of a socket, the `blockList` option of a server, and
  `cluster`'s sharing of a listening socket between workers. A server's
  `listen({ fd })` or `listen(handle)` throws `ERR_INVALID_ARG_VALUE`
  rather than listen somewhere else.
  `net.BlockList` and `net.SocketAddress` themselves are values that need
  no socket: take them from `node:net`, and check a socket's
  `remoteAddress` against a block list in the application.

Classes the package does not replace are Node's own, and come from Node's
modules: `http.IncomingMessage`, `http.ServerResponse`,
`http.ClientRequest`, `tls.TLSSocket`, and the like. The package's
servers and clients produce them unchanged.

## Where the modules differ from Node's own

Each is described in its chapter:

- `net.Socket` members that cannot mean what they mean in Node.js do as
  little as is true rather than throw: `setNoDelay`, `setKeepAlive`,
  `resetAndDestroy`, the addresses of a connection through Tor, and the
  rest in [the table](modules.md#how-a-socket-differs). A socket is a
  `stream.Duplex`, not a `net.Socket`.
- A server never listens on every interface: with no host, it listens on
  `localhost`.
- `dns` looks up addresses alone: other record types and
  `lookupService` fail with `ENOTIMP`, every `ttl` is `0`, and resolvers'
  servers cannot be set. See [Moving code over](modules.md).
- `dgram` binds the loopback address when no address is given, and
  refuses broadcast and multicast; the rest is in
  [the table](modules.md#how-a-datagram-socket-differs).
- A connection that would leave Tor's protection, to a private address, a
  Unix socket or a named pipe, passes the session's gate, which can
  refuse it with `ERR_UNDERNEATH_REFUSED`.
- A client of an onion service has no `remoteAddress` unless the server
  asks for circuit addresses. See
  [Clients' addresses](onion-services.md#clients-addresses).
- A server on an onion address emits `'listening'` once the address is
  published, which takes from seconds to several minutes, where a server
  of `node:net` emits it at once.
- Through Tor, `socket.end()` stops writing but tells the peer nothing,
  since Tor cannot close one direction of a stream: a protocol that waits
  for the peer's end before it answers does not work through Tor. See
  [Moving code over](modules.md#how-a-socket-differs).
- nock and other tools that intercept HTTP requests answer them before
  the session is reached, and see nothing of `underneath/net`; see
  [Testing](testing.md#with-other-tools).

## On the machine

- **A killed process leaves files behind.** A process ended by
  `SIGKILL`, or a crash in native code, runs no cleanup. Where the
  system offers no folder in memory, as on macOS and Windows, the Tor
  client's working files stay on disk, readable by the user, until the
  next run of the same application removes them. The package installs no
  signal handlers: handle `SIGTERM` and `SIGINT` as
  [Sessions](sessions.md#closing-and-exit) shows.
- **Unix sockets take their permissions from the umask.** The package
  sets none on a socket it listens on: with a umask of `022` only the
  user may connect, with `000` every user on the machine can. Put the
  socket in a folder only the user can enter.
- **On Windows**, the package sets no permissions of its own. A named
  pipe is created with Windows' default security, which lets every user
  on the machine read from it and take one of its instances by
  connecting, unless `listen({ path, admit })` names
  the accounts it admits, as
  [Moving code over](modules.md) describes; an admitted account can
  also make instances of the pipe, so admit only accounts trusted as the
  server is. A key file or
  service folder written there takes the permissions of the folder it is
  written in, and key files are not checked for being private when
  read.
- **A pluggable transport is a program the application trusts.** It
  makes its own connections, outside the gate, and runs as the user with
  the process's environment. It is not stopped when the session closes,
  only when it next writes or the process exits.

## The lock

Node's permission model refuses Node's own networking, but
`--allow-addons` admits every native addon, not only this package's, and
child processes and workers run with the flags they are given. See
[What the lock does not cover](protection.md#what-the-lock-does-not-cover).
It needs Node.js 25 or later.

## Platforms

The native addon is built for Linux (glibc 2.17 or later: x64, arm64,
ppc64le, s390x, and armv7 on Node.js 22; musl: x64, arm64), macOS (arm64, x64) and
Windows (x64, arm64). There is no WebAssembly build, which could not
reach the network, and no build from source at install time.

A bundler that packs a server program into one file must leave
`underneath` out, as an external package: at run time the package reads
its own `package.json` and finds its native addon in the platform
package beside it, which a bundle does not hold.
