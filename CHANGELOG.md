# Changelog

All notable changes to Underneath for Node.js are recorded in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
The version is this package's own, set by what each release changes in
its interface, as
[CONTRIBUTING.md](CONTRIBUTING.md#versions) sets out. Each entry opens
with the version of Underneath the release is built on.

## [0.2.0] - Unreleased

Built on Underneath 0.1.2.

The package has no dependencies of its own: `Dispatcher` and `fetch` no
longer use undici.

### Changed

- `Dispatcher` is a dispatcher of the package's own, no longer an
  instance of undici's `Agent`, nor declared as one. It takes the same
  options under the same names and defaults, offers the same calls
  (`dispatch`, `request`, `stream`, `pipeline`, `upgrade`, `connect`,
  `compose`, `close`, `destroy`), the same events and `stats`, and fails
  with the same error codes. Code that checks `instanceof Agent` against
  undici, or types the dispatcher as undici's `Agent`, needs a change.
- Node's own `fetch` on Node.js 22 and 24 gets HTTP/2 through the
  dispatcher, where the server's TLS chooses it, as on Node.js 26.

### Added

- The types of the dispatcher's calls and handlers, `BodyReadable`,
  `DispatchController` and `DispatcherLike`, from the package's root.
- `fetch` takes any dispatcher, undici's `MockAgent` among them, in its
  types as at run time.
- The guide's page on hardening an application, and
  `examples/hardened.ts`.

### Fixed

- The addons for macOS, for x64 Linux with glibc, and for Windows loaded
  only where the machine had a library that the machine that built them
  had: Homebrew's liblzma on macOS, liblzma 5.4 or later on Linux, and
  the Visual C++ runtime on Windows. Each addon now carries liblzma and
  the C runtime itself, and needs only the system's own libraries.
- A request over a kept HTTP/1.1 connection, through `underneath/http`,
  `underneath/https` or `fetch`, could wait forever for its response.
  The socket completed the empty write with which Node's HTTP client ends
  a request later than it counted it written, and a response that ended
  between the two made the client hand the connection back twice. Over
  TLS the same race remained: the agents of `underneath/http` and
  `underneath/https` now drop a second hand-back of a connection, which
  had destroyed a kept connection, or taken one a new request used.
- A TLS connection could lose the end of what it was sending when the
  other end had already ended its side: a server's last answer, or a
  client's, arrived empty. The connection under TLS now waits for TLS to
  end it.
- A server's TLS connection whose handshake failed kept the connection
  under it open.

## [0.1.0] - 2026-12-17

Built on Underneath 0.1.2.

The first release.

### Added

- Sessions: `Session` and `defaultSession`, with options for the
  application's name, the state kept between runs, the exposure gate
  (`strict`, `refuse`), the hosts file, bridges and pluggable transports,
  the state's folder and identity for containers and serverless hosts,
  and keys for client authorization. Typed events, `ready()`, `close()`,
  `await using`, `suspend()`, `resume()`, `networkChanged()` and
  `renewCircuits()`. Scopes of a session (`session.with()`), with an
  isolation key, an address family, more refusals and the exit relay's
  options, for applications that act for several users at once. Names
  given in code (`hosts`, `setHost()`, `deleteHost()`). One session per name in a process, shared by its
  workers, and every open session closed and sealed when the process
  exits.
- `underneath/net`: `connect`, `createConnection`, `createServer`,
  `Socket` and `Server` in the shape of `node:net`, for connections
  through Tor, Unix sockets, named pipes and private addresses.
- `purge()`, which deletes everything an application keeps between runs.
- Onion services: `listen({ onion })`, with `'listening'` once the
  address is published; onion keys kept in the session's sealed state
  under a label, the same on every run (`keepOnionKey()`,
  `wipeOnionKey()`); onion keys that never show their secret, read
  from and written to a C Tor service folder or exported to the
  application's own store; circuit addresses for clients
  (`clientAddresses: 'circuit'`); client authorization, with clients
  replaced while the address listens; addresses run unpublished and
  published later (`publish: false`, `setPublished()`); introduction
  defences; and `onion.isOnionAddress()` and `onion.addressOf()`.
- `underneath/tls`, `underneath/http`, `underneath/https` and
  `underneath/http2`: Node's own TLS, HTTP and HTTP/2 over the package's
  connections, with agents for libraries that take one, and servers that
  listen on onion addresses.
- `underneath/dgram`: UDP sockets in the shape of `node:dgram`, for
  private addresses of this machine and its network, each admitted by
  the session's gate, with no broadcast or multicast; they work under
  the lock, where `node:dgram` is refused. The test session runs them in
  memory.
- `fetch` and `Dispatcher`: Node's own `fetch`, and an undici `Agent`,
  through a session.
- `underneath/dns` and `underneath/dns/promises`: lookups through Tor in
  the shape of `node:dns`.
- `useForDefaults()` and `restoreDefaults()`, which set Node's own
  defaults for `http`, `https` and `fetch` to go through a session;
  `isNetworkLocked()` and the session option `requireLock` for Node's
  permission model; and `watch()`, which reports connections Node.js
  opens itself.
- `underneath/testing`: `TestSession`, which runs every connection in
  memory, with routes, lookups, faults, events and onion services.
- Errors in Node's form, with Node's own codes where they fit.
- A default export for every module, the package's root included, as
  Node's own modules have, which is also a namespace of the module's
  types, so code typed for Node's modules compiles with only its imports
  changed. The values of Node's modules that open no connection, such as
  `tls.getCACertificates()` and the `dns` constants, are there too.
- Examples: fetching a page over plain HTTP with `underneath/net`, an
  echo server, and an onion service with its client, which match
  Underneath's own, and fetching a page over HTTPS with `fetch`.
- Prebuilt addons for Linux (glibc 2.17 or later: x64, arm64, ppc64le, s390x, and
  armv7 on Node.js 22; musl: x64, arm64), macOS (arm64, x64) and
  Windows (x64, arm64), installed by npm, pnpm or Yarn, Plug'n'Play
  included, with nothing to compile.
- Node.js 22.19 or later on the 22 line, or 24 or later; the lock needs Node.js 25 or later.

[0.2.0]: https://github.com/veiledproject/underneath-node/releases/tag/v0.2.0
[0.1.0]: https://github.com/veiledproject/underneath-node/releases/tag/v0.1.0
