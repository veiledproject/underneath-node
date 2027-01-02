# Changelog

All notable changes to Underneath for Node.js are recorded in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
The version is this package's own, set by what each release changes in
its interface, as
[CONTRIBUTING.md](CONTRIBUTING.md#versions) sets out. Each entry opens
with the version of Underneath the release is built on.

## [0.2.10] - Unreleased

Built on Underneath 0.2.10.

### Added

- dnstt bridges are built in, for a network that lets nothing but DNS out. They
  carry Tor in questions to a DNS resolver, asked over HTTPS, TLS or UDP, and
  their lines begin with `dnstt`.
- snowflake bridges are built in. They carry Tor through the machines of
  volunteers, so there is no address to block, and take the lines that Tor gives
  out. A program given for `snowflake` in `transports` is still used in its
  place.
- Both work with `strict`, on every platform and with no program to install, and
  an automatic session uses them where the Tor Project gives them. The guide
  describes their lines, and what each shows to the network. A `bridgeLookup`
  function is asked for the names in their lines too, and `bridgeAt()` sets the
  address of either.
- The guide has a page for when something does not work, which goes from what you
  see to its cause and what to do.

### Changed

- meek bridges download and upload several times as fast, and answers come back
  sooner.
- webtunnel and meek bridges use less processor time.
- Uploads through an obfs4 bridge with `iat-mode` 1 or 2 are about a quarter
  faster.

### Fixed

- `net.connect` with a `path` that is present but `undefined` connects to the
  port, as in Node.js. It failed with `ERR_UNDERNEATH_FAILED`.
- `net.connect` takes the `highWaterMark` of its options, which it ignored.
- `resolve4` and `resolve6` refuse a `session` among their options with
  `ERR_INVALID_ARG_VALUE`. They ignored it, and looked the name up through the
  session of the resolver.
- An HTTPS request whose connection is not kept no longer fails now and then with
  `ECONNRESET` after its whole response. The same holds for any TLS connection
  that the other end has closed, once everything is read and sent, except under
  HTTP/2, whose session reports the reset.
- `fetch` and `Dispatcher` fail, mostly with `UND_ERR_SOCKET`, when an HTTP/2
  connection or stream closes before the response has ended. They took what had
  come for the whole response, or waited without an end. Over HTTP/1.1 they failed
  already. A whole response is taken where the server resets the stream or closes
  the connection right after it, though one that is read slowly may still fail.
- `blockList` and `onread` are refused with `ERR_INVALID_ARG_VALUE` in every
  module, and fail a request of `node:http` or `node:https` where the package's
  agent is given them for a new connection. `dgram` refuses `sendBlockList` and `receiveBlockList`.
  They were ignored, so a server let in an address that its `blockList` named.
  Check a socket's `remoteAddress` instead.
- `Dispatcher` refuses a function, and a `socketPath`, in its option `connect`.
  They were ignored, and the request went to the URL's host through the session.
- `failRoute()` of a test session refuses the wildcards `'*'` and `'*:80'`, which
  never made anything fail.
- The callback of a `dgram` send that failed to bind the socket is called once,
  also where it sends again or closes the socket. One of `connect()` that
  connects again is called for the second connection too. An exception in a
  callback or a listener no longer stops the socket.
- The guide says that `useForDefaults()` covers neither `node:http2` nor worker
  threads, which need a call of their own, and corrects many smaller details.

## [0.2.9] - 2026-12-29

Built on Underneath 0.2.9.

### Fixed

- On Windows, open connections outlast a short outage as on the other systems,
  for up to a minute. The system ended them after about 20 seconds. One could
  also be given up a moment before the system would have sent on it again.
- After an outage of ten seconds or more early in a session, connections no
  longer keep failing for up to a minute.
- Lookups, and connections to onion services, no longer fail with
  `EHOSTUNREACH` where no exit relay allows both ports 80 and 443, as on a
  private Tor network.
- On Linux on 32-bit ARM, a ramfs is used as memory for the working folder.

## [0.2.8] - 2026-12-29

Built on Underneath 0.2.8.

### Added

- `session.metrics()` says how a session's connections fare, for an
  application that shows it: its `condition`, the circuits ready and built,
  how long circuits and connections take, those to onion services apart from
  the others, how far away the first relay is, and the bytes moved. Nothing
  is sent to measure, and no figure names a server or a relay.
- `TestSession` gives its condition and counts its connections in
  `metrics()`, and `setMetrics()` sets any figure.

### Changed

- A connection mostly begins at once, on a circuit built ahead.
- A connection or lookup whose exit relay fails or does not answer is tried
  on another circuit, up to four times in all. A server may see more than one
  connection for one call.
- Connections go on within seconds of an outage or a change of network, and
  open ones outlast a short outage: up to a minute, on Windows mostly some 20
  seconds.
- `'offline'` comes within about 20 seconds of a network going silent, and
  `'online'` within about a second of the first connection that works again.

### Fixed

- A session that closes no longer leaves its working folder behind in rare
  cases.

## [0.2.7] - 2026-12-28

Built on Underneath 0.2.7.

### Added

- obfs4, webtunnel and meek bridges work with no program to install, on
  every platform, and in `strict` sessions too. A program given for one of
  them in `transports` is used in its place. The addon grows by about
  1 MB.
- The session option `reach` says how the Tor network is reached:
  `'direct'`, by the public relays, which stays the default; `'automatic'`,
  by whatever works, bridges the Tor Project gives for the user's country
  included; or an object that names the bridges, or sets what an automatic
  session may do. `bridges` stays, as a short form.
- `session.setReach()` changes the way while the session runs, and
  `session.way` says which it is. Calls that wait meanwhile fail with
  `ERR_UNDERNEATH_WAY_CHANGED`.
- `session.checkBridge()` tries a bridge, and fails with
  `ERR_UNDERNEATH_BRIDGE_FAILED` and the `stage` it came to.
- `session.fetchBridges()` returns the bridges the Tor Project gives, and
  fails with `ERR_UNDERNEATH_NO_BRIDGES` and the `reason`.
- The session option `bridgeLookup` says who looks up the server of a
  webtunnel or meek bridge: the system, a function of the application's, or
  nobody. `bridgeAt()` puts an address into a bridge line, so that no lookup
  is needed. A session remembers, in memory alone, the addresses the system's
  resolver last gave, for when a later lookup fails.
- The events `'trying'` and `'notReached'`, the field `way` of `'ready'`, and
  the reason `'serverNotFound'`.
- `TestSession` takes `reach`, `bridges`, `fetchedBridges`, `failingBridges`,
  `bootstrap.notReached` and the fault `'wayChanged'`.
- A page of the guide, "Reaching the Tor network", and the example
  `automatic.ts`.

### Changed

- Every start of a session ends. One that gets nowhere for 30 seconds, or has
  not reached the Tor network after five minutes, leaves that way, and fails
  with `ERR_UNDERNEATH_TOR_UNREACHABLE` if there is no other. It went on for
  as long as the call waited. The next call tries again.

### Fixed

- The types compile in a TypeScript project whose `lib` holds the DOM, as it
  does by default, with no need for `skipLibCheck`.
- An option that the object given to `new Session()` inherits, such as
  `strict: true` from a class or a prototype, applies. It was ignored.
- A bridge given at another address, or by another transport, than in an
  earlier run that kept its state is reached.
- `'offline'` is emitted for an outage that begins after the session has been
  connected.

## [0.2.6] - 2026-12-26

Built on Underneath 0.2.5.

### Added

- `net.connect({ host, port, early: true })`, and `early` in
  `tls.connect`: what is written before `'connect'`, or the first message
  of the TLS handshake, leaves with the request to connect, which saves
  about one round trip through Tor. What is written to a connection that
  then fails is lost. In a test session, too, a connection through an exit
  relay takes such writes before it is made.

### Fixed

- A connection to an onion service that has no answer after twenty seconds
  is tried again beside the first attempt, up to three attempts in all.
  One lost answer, most likely just after `session.reconnect()`, could
  hold the connection, and later ones to the same service, for more than
  eight minutes.

## [0.2.5] - 2026-12-26

Built on Underneath 0.2.4.

### Changed

- The addon's crates are at their latest compatible releases, the
  decompression of the Tor network's directory among them. The package's
  interface is that of 0.2.4.

## [0.2.4] - 2026-12-25

Built on Underneath 0.2.3.

### Fixed

- A connection whose path through the Tor network is lost fails with
  `ECONNRESET`, as the guide says. It ended with `'end'`, as if the other
  side had closed it, so data cut short could pass for complete. The
  connections `session.reconnect()` replaces fail in the same way. Closing
  a session still ends its own connections without an error.

## [0.2.3] - 2026-12-25

Built on Underneath 0.2.3.

### Added

- `session.reconnect()`: the Tor client connects to its relays anew, so
  its traffic follows a change of the machine's network while the old
  connections still work. Connections open through Tor fail. A relay that
  cannot be reached again keeps its connection, and the call fails with
  `ERR_UNDERNEATH_TOR_UNREACHABLE`. In a test session the call fails the
  connections through Tor in memory, or fails itself after
  `failNext({ kind: 'torUnreachable' })`.

## [0.2.2] - 2026-12-22

Built on Underneath 0.2.2.

### Fixed

- A server on an onion address that the Tor client gives up emits
  `'error'` with `ERR_UNDERNEATH_NOT_PUBLISHED` and is closed. It waited
  forever, with neither `'listening'` nor `'error'`. The guide says how to
  try again, and what `'unreachable'` means before and after the address
  is first published.

## [0.2.1] - 2026-12-22

Built on Underneath 0.2.1.

Documentation comes with the package. Its code and interface are those of
0.2.0.

### Added

- A skill for coding agents, `skills/underneath/SKILL.md`, in the format
  of agentskills.io and in the package: how to write and move code so
  that every connection goes through the package.
- The guide, `docs/`, and the example programs, `examples/`, are in the
  package, so the documentation at hand matches the installed version.

## [0.2.0] - 2026-12-18

Built on Underneath 0.2.1.

The package has no dependencies of its own: `Dispatcher` and `fetch` no
longer use undici. It takes what Underneath 0.2.0 and 0.2.1 add.

### Added

- `session.with({ fresh: true })`: a scope whose every connection and
  lookup through Tor takes a circuit of its own.
- An error with a system code, such as `ECONNREFUSED`, has the `errno`
  Node.js gives it on that system; `ENOTFOUND` has getaddrinfo's
  `EAI_NONAME`, as Node's lookups give it. The resolver's errors have
  none, as Node's do not.
- `TestSession` takes `hosts` and `clientKeys`, as a session does.
- `session.with({ clientKey })`: a scope whose connections to one onion
  service use a client key that the Tor client holds only while they are
  made, and the error code `ERR_UNDERNEATH_ONION_KEY_IN_USE` for another
  key of the service in use meanwhile.
- `net.connect({ host, port, beside })`: a connection on the circuit of
  another connection through Tor, which leaves through the same exit
  relay, for protocols such as FTP's passive mode.
- `listen({ onion: { clientPadding } })`: the least number of entries
  an address's descriptor lists, in place of the rounding to a multiple
  of 16.
- On Windows, `listen({ path, admit })`: a named pipe that only the
  accounts named by their SIDs, its owner and the system may open, and
  `socket.clientAccount`, the SID of a pipe's client. An admitted account
  can also make instances of the pipe, as Windows grants it with writing:
  admit only accounts trusted as the server is.
- The types of the dispatcher's calls and handlers, `BodyReadable`,
  `DispatchController` and `DispatcherLike`, from the package's root.
- `fetch` takes any dispatcher, undici's `MockAgent` among them, in its
  types as at run time.
- The guide's page on hardening an application, and
  `examples/hardened.ts`.

### Changed

- `session.deleteHost()` returns whether addresses were given for the
  name, where it returned `true` for any name.
- `session.name` is folded to lower case, as the session keeps its state
  under it: `new Session({ name: 'MyApp' }).name` is `'myapp'`.
- The session's `'ready'` event gives `{ fromKeptState, took }`: whether
  the session started from what it kept from its last run, and how long
  the start took, in milliseconds. A listener that takes no arguments is
  unaffected. `TestSession.trigger('ready')` takes the event too:
  `trigger('ready', { fromKeptState: false, took: 0 })`.
- An onion address that admits named clients pads the entries of its
  descriptor to the next multiple of 16, so the descriptor shows only
  roughly how many clients it admits.
- A connection through a scope of `family`, by a name that the exit relay
  looks up, goes to an exit relay that reaches that family, and asks it
  for that family alone.
- The session holds at most 64 addresses a name and 4096 names, 1024
  client keys and 1024 onion keys; more fail with
  `ERR_UNDERNEATH_INVALID_CONFIG`. A scope's `exit.ports` takes at most
  64 ports. A session takes at most 256 bridges and 16 transports, each
  program with at most 64 arguments.
- Two different keys for one onion service in the session's `clientKeys`
  throw `ERR_INVALID_ARG_VALUE`, where the last of them was taken.
- The test session holds client keys, onion addresses and the address
  book as a real session does: a scope's key against the session's, with
  `ERR_UNDERNEATH_ONION_KEY_IN_USE`, the limits above, and names matched
  by their case and a final dot alone.
- `Dispatcher` is a dispatcher of the package's own, no longer an
  instance of undici's `Agent`, nor declared as one. It takes undici's
  options under the same names and defaults, offers the same calls
  (`dispatch`, `request`, `stream`, `pipeline`, `upgrade`, `connect`,
  `compose`, `close`, `destroy`), the same events and `stats`, and fails
  with the same error codes. Code that checks `instanceof Agent` against
  undici, or types the dispatcher as undici's `Agent`, needs a change.
  Its declarations are its own, and refuse some code typed for undici's:
  `connect.session`, `h2Options.settings`, `webSocket` options other than
  `maxPayloadSize`, a handler's `onRequestSent` and `onBodySent`, and a
  callback that reads `data` without checking `error` first. The guide's
  section on `Dispatcher` lists where it behaves differently from
  undici's `Agent`, such as one HTTP/1.1 request at a time on each
  connection.
- Node's own `fetch` on Node.js 22 and 24 gets HTTP/2 through the
  dispatcher, where the server's TLS chooses it, as on Node.js 26.

### Fixed

- An unref'd server listening on an onion address kept the process
  running while its address was not yet published, for as long as
  publishing failed. The wait follows the server's `ref()` and `unref()`.
- The addons for macOS, for x64 Linux with glibc, and for Windows loaded
  only where the machine had a library that the machine that built them
  had: Homebrew's liblzma on macOS, liblzma 5.4 or later on Linux, and
  the Visual C++ runtime on Windows. Each addon now carries liblzma
  itself, the Windows addons link Microsoft's C runtime statically, and
  each needs only the system's own libraries.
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
- HTTP/2 in the clear could end the process with an assertion inside
  Node.js: a server of `underneath/http2`, or a client of
  `http2.connect()` or of the dispatcher with `h2Options.useH2c`, whose
  peer sent a frame that needs an answer, such as a `PING`, and ended its
  side at once.
- Once `useForDefaults({ session })` had set Node's global agents, a
  request of Node's own with `agent: false` went through the default
  session, not `session`.
- The servers of `underneath/http` and `underneath/https` closed the
  connection of a client error before Node's answer to it had left, so a
  client, such as one that speaks TLS to a plain server, saw the
  connection reset rather than the answer. The servers also took no
  `highWaterMark` for their connections.
- A kept HTTP/1.1 connection handed back twice for one request on
  Node.js 22 could be given to two waiting requests.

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

[0.2.10]: https://github.com/veiledproject/underneath-node/releases/tag/v0.2.10
[0.2.9]: https://github.com/veiledproject/underneath-node/releases/tag/v0.2.9
[0.2.8]: https://github.com/veiledproject/underneath-node/releases/tag/v0.2.8
[0.2.7]: https://github.com/veiledproject/underneath-node/releases/tag/v0.2.7
[0.2.6]: https://github.com/veiledproject/underneath-node/releases/tag/v0.2.6
[0.2.5]: https://github.com/veiledproject/underneath-node/releases/tag/v0.2.5
[0.2.4]: https://github.com/veiledproject/underneath-node/releases/tag/v0.2.4
[0.2.3]: https://github.com/veiledproject/underneath-node/releases/tag/v0.2.3
[0.2.2]: https://github.com/veiledproject/underneath-node/releases/tag/v0.2.2
[0.2.1]: https://github.com/veiledproject/underneath-node/releases/tag/v0.2.1
[0.2.0]: https://github.com/veiledproject/underneath-node/releases/tag/v0.2.0
[0.1.0]: https://github.com/veiledproject/underneath-node/releases/tag/v0.1.0
