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

| Left out                                                                                   | Why, and what that means                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UDP beyond the local network                                                               | Tor carries no datagrams. `underneath/dgram` reaches private addresses alone, with no broadcast and no multicast.                                                                                   |
| Proof of work for onion services                                                           | The package is built without it. A server cannot ask for it, and a client cannot solve it, so a connection to a service that asks for it while under attack may wait or fail until the attack ends. |
| A blocking interface                                                                       | Node.js does not block.                                                                                                                                                                             |
| Socket tuning, such as binding to an interface, packet marks, VLAN priority, Multipath TCP | A stream through Tor has no socket of its own on this machine.                                                                                                                                      |
| The options `onread` and `blockList`, `listen({ fd })` and `listen(handle)`                | They need Node's own socket handle, and fail with `ERR_INVALID_ARG_VALUE`. `fd` and `handle` of `new net.Socket()` are ignored: the socket starts unconnected.                                      |
| `cluster`'s shared listening sockets                                                       | They need Node's own socket handle.                                                                                                                                                                 |

Check a socket's `remoteAddress` against a `net.BlockList` of `node:net` in
the application, in place of the option.

Classes the package does not replace are Node's own, and come from Node's
modules: `http.IncomingMessage`, `http.ServerResponse`,
`http.ClientRequest`, `tls.TLSSocket`, and the like. The package's
servers and clients produce them unchanged.

## Where the modules differ from Node's own

| What                                                           | Here                                                                                                | See                                                                       |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `net.Socket` members that mean nothing through Tor             | do as little as is true rather than throw                                                           | [How a socket differs](modules.md#how-a-socket-differs)                   |
| The class of a socket                                          | a `stream.Duplex`, not a `net.Socket`                                                               | [`underneath/net`](modules.md#a-socket-is-a-stream)                       |
| `end()` through Tor                                            | stops writing but tells the peer nothing, so a protocol that waits for the peer's end does not work | [Ending a connection](modules.md#ending-a-connection)                     |
| A server with no host                                          | listens on `localhost`, never on every interface                                                    | [Listening](modules.md#listening)                                         |
| `dns`                                                          | addresses alone; other record types and `lookupService` fail with `ENOTIMP`                         | [`underneath/dns`](modules.md#underneathdns-and-underneathdnspromises)    |
| `dgram` with no address                                        | binds loopback                                                                                      | [How a datagram socket differs](modules.md#how-a-datagram-socket-differs) |
| A connection to a private address, a Unix socket, a named pipe | passes the gate, which can refuse it with `ERR_UNDERNEATH_REFUSED`                                  | [The gate](sessions.md#the-gate)                                          |
| `remoteAddress` of an onion service's client                   | `undefined`, unless the server asks for circuit addresses                                           | [Clients' addresses](onion-services.md#clients-addresses)                 |
| `'listening'` on an onion address                              | comes once it is published, after seconds to several minutes                                        | [Listening](onion-services.md#listening)                                  |
| nock and other tools that intercept requests                   | answer before the session is reached                                                                | [With other tools](testing.md#with-other-tools)                           |

## On the machine

- **The user is looked up once in each process.** The Tor client asks the
  system for the user and a group. Where the machine's user database is on
  a server of the network, such as LDAP or NIS, that lookup reaches the
  server outside Tor, and tells it that the user started a program
  that uses Tor.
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
- **A transport given in `transports` is a program the application trusts.**
  It makes its own connections, outside the gate, and runs as the user with
  the process's environment. It is not stopped when the session closes,
  only when it next writes or the process exits.

## The lock

Node's permission model refuses Node's own networking, but
`--allow-addons` admits every native addon, not only this package's, and
child processes and workers run with the flags they are given. See
[What the lock does not cover](protection.md#what-the-lock-does-not-cover).
It needs Node.js 25 or later.

## Platforms

| System                     | Architectures                                       |
| -------------------------- | --------------------------------------------------- |
| Linux, glibc 2.17 or later | x64, arm64, ppc64le, s390x, and armv7 on Node.js 22 |
| Linux, musl                | x64, arm64                                          |
| macOS                      | arm64, x64                                          |
| Windows                    | x64, arm64                                          |

There is no WebAssembly build, which could not reach the network, and no
build from source at install time.

A bundler that packs a server program into one file must leave
`underneath` out, as an external package: at run time the package reads
its own `package.json` and finds its native addon in the platform
package beside it, which a bundle does not hold.
