# Moving code over

Each module of the package has the shape of the Node.js module it is
named after: the same functions, arguments, events and errors, except
where this chapter says otherwise.
[What the modules leave out](#what-the-modules-leave-out) lists the
exports of Node's modules that the package does not offer. Code moves
over by changing its imports, and passes a `session` where it wants one
other than `defaultSession`.

```diff
- import net from 'node:net';
- import http from 'node:http';
+ import net from 'underneath/net';
+ import http from 'underneath/http';
```

TypeScript code moves over the same way. Each default export is also a
namespace of the module's types, as Node's are, so `net.Socket`,
`http.IncomingMessage` and `dns.LookupOptions` name types after
`import net from 'underneath/net'`, and the same names are exported by
name for `import type`. Callbacks get the arguments Node's declarations
give them, such as a `NodeJS.ErrnoException` with its `code` in
`underneath/dns`.

TLS, HTTP and HTTP/2 are Node's own, run over the package's connections,
so certificates, ALPN, keep-alive and session reuse behave as Node.js
users expect. Where a member of `net.Socket` cannot mean what it means in
Node.js, it does as little as is true rather than throw, so code that
calls it keeps working; [the table below](#how-a-socket-differs) lists
each.

## `underneath/net`

`connect` and `createConnection` take the arguments of `net.connect`:
options, a port and host, or a path, then a listener for `'connect'`. They
return a `Socket` at once, which emits `'connect'` and `'ready'`, or
`'error'`.

```ts
import net from 'underneath/net';

const socket = net.connect(7, 'echo.example.com');
socket.setEncoding('utf8');
socket.on('connect', () => socket.write('ping\n'));
let reply = '';
socket.on('data', (data: string) => {
  reply += data;
  if (reply.includes('\n')) {
    console.log(reply.trim()); // 'ping'
    socket.destroy();
  }
});
socket.on('error', (error) => console.error(error.message));
```

The client frames its message with a newline and closes the socket once
the reply is in, since through Tor `end()` does not tell the peer that
this side has finished, as [below](#how-a-socket-differs) explains.

The options are those of `net.connect`: `host`, `port`, `path` for a Unix
socket (an abstract name on Linux, as in `node:net`, starts
with `'\0'`) or a Windows named pipe, `timeout`, `allowHalfOpen`, `signal` to
abort, and the package's `session`. `noDelay`, `keepAlive` and
`keepAliveInitialDelay` are taken and ignored, as `setNoDelay` and
`setKeepAlive` are. `localAddress`, `localPort`, `family`, `lookup` and
the like have no meaning through Tor and are not taken.

`beside`, the package's own, opens the connection on the circuit of a
connected socket through Tor, so it leaves through the same exit relay
and the server sees it come from the same address. It is for a protocol
that opens a second connection to a port the server names, and accepts
it only from the address the first came from, such as FTP's passive
data connections. `host` must then be an IP address of the public
internet, and the connection goes through `beside`'s session, whatever
`session` the call names. Nothing is chosen anew: the connection goes on
that socket's circuit even where the session's rules would give it
another, as in a `fresh` scope, and if the circuit cannot carry the
connection, it fails, with `ECONNREFUSED` where the exit relay refuses
the port, `ECONNRESET` once the circuit has closed,
`ERR_UNDERNEATH_UNSUPPORTED` beside a direct connection or one to an
onion service, `ERR_UNDERNEATH_INVALID_ADDRESS` for an address of this
machine or its network, `ENOTCONN` if `beside` has not connected, and
`EPIPE` if `beside` is destroyed while the connection is being made. `beside`
with a `host` that is not an IP address, an address with a zone such as
`fe80::1%eth0`, or with `path`, throws `ERR_INVALID_ARG_VALUE`.

```ts
import { connect } from 'underneath/net';

const control = connect({ host: 'ftp.example.com', port: 21 });
control.once('connect', () => {
  // The port and address the server named for its data connection.
  const data = connect({ host: '198.51.100.7', port: 50123, beside: control });
  data.on('error', () => data.destroy());
});
control.on('error', () => control.destroy());
```

A scope with `exit: { ports }` prefers, for its connections by address,
an exit relay that also allows the ports the protocol will need, at most
64 different ones. A connection by name takes its own path, and one by
address takes another where no such exit relay is available: connect the
first connection by address for the preference to apply.

`early: true`, the package's own too, sends what is written before
`'connect'` with the request to connect, which saves about one round trip
through Tor where the client speaks first. Without it, those writes wait
until the connection is made, as in Node.js:

```ts
import { connect } from 'underneath/net';

const socket = connect({ host: 'example.com', port: 80, early: true });
socket.write('HEAD / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n');
socket.on('connect', () => console.log('connected'));
socket.pipe(process.stdout);
socket.on('error', (error) => console.error(error.message));
```

The events are the same: `'connect'` comes once the connection is made,
and `'error'` if it fails. What was written to a connection that fails is
lost, though the write's callback may have run, and nothing tells how
much of it arrived. Before `'connect'`, write only what is safe to send
again. Once an exit relay was asked, the client tries no other address
and no other path, so `early` suits a host that answered a moment ago.
It has no effect on a direct connection, one to an onion service, one
`beside` another or one in a scope with `exit: { ports }`, nor on the
connection that sets up the path a scope with `exit: { keep: true }`
keeps.

`createServer` returns a `Server` with the members of `net.Server`. It
listens on a private address of this machine, a Unix socket, a named pipe
or [an onion address](onion-services.md):

```ts
import { createServer } from 'underneath/net';

const server = createServer((socket) => socket.pipe(socket));
server.listen(0, '127.0.0.1', () => console.log(server.address()));
```

On Windows, `listen({ path, admit })` limits who may open a named pipe:
`admit` names accounts by their security identifiers (SIDs), 1 to 64,
such as `'S-1-5-21-3623811015-3361044348-30300820-1013'`, which
`whoami /user` prints. Only they, the pipe's owner (the account the
process runs as) and the system may then open the pipe, and no one
logged on over the network; a client of another account is disconnected
before `'connection'`, and the server goes on accepting. Any other failure
to accept a client comes as the server's `'error'`, and the server goes
on accepting too. An admitted account may read and write, and Windows
grants writing to a pipe with the right to make instances of it: an
admitted account can make an instance of the pipe, and a client may
connect to it in place of the server. Admit only accounts trusted as the
server is. Accounts are named by SID
alone, never by name: finding a domain account by its name can ask a
domain controller over the network, outside Tor. A socket the server
accepts on a pipe gives its client's SID as `socket.clientAccount`, or
`undefined` where Windows does not give the account, as for a client
that runs with more rights than the server. An `admit` list that is
empty, longer than 64 or not of SIDs, or `admit` without `path`, comes as
the server's `'error'`. Elsewhere `admit` fails with
`ERR_UNDERNEATH_UNSUPPORTED`.

The options of `createServer` are those of `net.createServer`:
`allowHalfOpen`, `pauseOnConnect` and `highWaterMark`, which each accepted
socket takes, as in `node:net`, with the package's `session`. `noDelay`,
`keepAlive` and `keepAliveInitialDelay` are taken and ignored.

A server never listens on every interface. With no host, it listens on
`localhost`, where `node:net` listens on every interface, since that
would take connections from the public network around Tor.

`Socket` is a `stream.Duplex`, so `pipe`, `pipeline`, async iteration and
`setEncoding` work as with any stream. It is not a subclass of
`net.Socket`: `socket instanceof net.Socket` is `false` for Node's
`net`.

### How a socket differs

| Member                                     | In `node:net`                                                   | Here                                                                                                                                                                                                         |
| ------------------------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `end()` through Tor                        | half-closes: the peer reads to its end, and may go on writing   | sends what was written and stops writing, but tells the peer nothing, since Tor cannot close one direction of a stream; the peer sees the end when the socket is destroyed. Replies are still read           |
| `setNoDelay()`                             | turns off Nagle's algorithm                                     | does nothing, on any connection: a stream through Tor has no Nagle's algorithm                                                                                                                               |
| `setKeepAlive()`                           | turns on TCP keep-alive                                         | does nothing, on any connection: a stream through Tor has no TCP keep-alive                                                                                                                                  |
| `resetAndDestroy()`                        | sends a TCP reset                                               | destroys the socket without a reset, which Tor's streams cannot send                                                                                                                                         |
| `remoteAddress`                            | the peer's address                                              | through Tor, the address the session gave the name, or else the host as given, an address or a name; on an onion service, `undefined`, or the circuit's address with `clientAddresses`                       |
| `remoteFamily`                             | `'IPv4'` or `'IPv6'`                                            | through Tor, the family of an address, or of the address the session gives a name; `undefined` for a name the exit relay looks up; `'IPv6'` for a circuit's address                                          |
| `remotePort`                               | the peer's port                                                 | through Tor, the port as given                                                                                                                                                                               |
| `localAddress`, `localPort`, `localFamily` | this end's address                                              | `undefined` through Tor: only the exit relay has a socket                                                                                                                                                    |
| `address()`                                | this end's address                                              | `{}` through Tor                                                                                                                                                                                             |
| `unref()` while connecting                 | lets the process exit                                           | the connection attempt keeps the event loop alive until it settles                                                                                                                                           |
| `'lookup'`                                 | emitted after this machine looks the name up, before connecting | emitted immediately before `'connect'` for a name: with the address the session gave the name, and with no address where the exit relay looked it up                                                         |
| `'lookup'` with an error                   | emitted when the name cannot be looked up                       | not emitted: a name that cannot be reached fails the connection with `'error'`                                                                                                                               |
| `'connectionAttempt'` and the like         | emitted for each address tried in turn                          | not emitted: through Tor there is no address to try, and a direct connection tries the one address it is given                                                                                               |
| `server.unref()` before `'listening'`      | lets the process exit                                           | lets the process exit while the server waits for its onion address to be published; binding itself keeps the event loop alive until it settles, as it may first wait for the session to join the Tor network |
| `server.listen()` with no host             | every interface                                                 | `localhost`                                                                                                                                                                                                  |
| `listen({ backlog })`                      | the queue's length                                              | accepted and ignored: the queue is the system's                                                                                                                                                              |
| `listen({ fd })`, `listen(handle)`         | listens on an open socket or handle                             | throws `ERR_INVALID_ARG_VALUE`: the gate never saw it                                                                                                                                                        |
| `server.address()` on an onion address     |                                                                 | `{ address: '….onion', family: 'onion', port }`                                                                                                                                                              |

Through Tor, `end()` cannot tell the peer that this side has finished:
Tor has no way to close one direction of a stream. A protocol in which
one side waits for the other's end before it answers, such as
`socket.end('ping')` answered by `socket.end('pong')` when the request
ends, therefore waits for ever. Frame each message instead, by a length
or a delimiter, as HTTP does, and close the socket with `destroy()` or
`destroySoon()` once the exchange is over; the peer then sees its end.
A socket that a server accepted on an onion address closes once its
`end()` has finished, unless the server allows half-open connections, so
its client sees the end; the server then reads nothing more from that
client. A server out on the internet that ends its connection ends the
whole stream, at the exit relay, and the client sees that end too.
Direct connections, Unix sockets and named pipes half-close as in
Node.js.

`destroy()` drops what was written and has not yet left, as Node.js
allows: `socket.write(data)` followed at once by `socket.destroy()` may
send nothing, where Node's own socket often gets the data out first. To
be sure the data leaves, call `destroySoon()`, or `end()` and then
`destroy()` on `'finish'`.

For a direct connection, through the gate, to a private address, every
other member means what it means in `node:net`.

## `underneath/tls`

`connect` opens a connection through the session and runs Node's own TLS
over it, with every option of `tls.connect` but `socket` and `lookup`,
since the connection is always the session's. The server name for SNI and
the certificate check is the host, unless it is an address or
`servername` says otherwise:

```ts
import { connect } from 'underneath/tls';

const socket = connect({ host: 'example.com', port: 443 }, () => {
  console.log(socket.getPeerCertificate().subject.CN, socket.getProtocol());
  socket.end();
});
socket.on('error', (error) => console.error(error.message));
```

It returns Node's own `TLSSocket`. In the options, `session` is either
the package's session or a TLS session to resume, a `Buffer`, as in
`node:tls`. `early: true` sends the first message of the handshake with the
request to connect, as [`net.connect`](#underneathnet) does, and is safe
with any server: what the application writes leaves only after the server
has answered. `createServer` returns Node's own `tls.Server`, fed the
connections of a listener of this package.

## `underneath/http` and `underneath/https`

`request` and `get` are Node's own, with the session's agent in place of
`http.globalAgent`. An `agent` given in the options is used as given:

```ts
import https from 'underneath/https';

https
  .get('https://example.com/', (response) => {
    console.log(response.statusCode, response.headers['content-type']);
    response.resume();
  })
  .on('error', (error) => console.error(error.message));
```

`Agent` is an `http.Agent` (`https.Agent` in `underneath/https`) whose
connections go through a session, so keep-alive pooling works as in
Node.js. `agent: false` gets a connection outside any pool, through the
session, and `agent: null`, which Node.js takes for no agent, the
session's agent. As in `node:https`, an `https.Agent` takes a TLS session
to resume, a `Buffer`, as its `session`, and then connects through
`defaultSession`. An agent refuses `proxyEnv`: a proxy would get the
request in its own form, credentials included, at the end of the
session's connection, where the server is.

A `createConnection` in the options is refused with
`ERR_INVALID_ARG_VALUE`, and `lookup`, `localAddress` and `family` are
not used, since the agent opens every connection through the session.
Give names their addresses with the session's `hosts` or `setHost()`
instead.

```ts
import { Agent } from 'underneath/http';
import { Session } from 'underneath';

const session = new Session({ name: 'my-app' });
const agent = new Agent({ session, keepAlive: true, maxSockets: 4 });
```

`createServer` returns Node's own `http.Server` (`https.Server`), whose
`listen()` takes what this package's `net.Server` takes, an onion address
among them. [Onion services with web frameworks](frameworks.md) builds on
it.

### Libraries that take an agent

Libraries that take an `http.Agent` go through Tor with one of the
package's. axios, got, node-fetch and ws are tested this way:

```ts
import axios from 'axios';
import { Agent as HttpAgent } from 'underneath/http';
import { Agent as HttpsAgent } from 'underneath/https';

const client = axios.create({
  httpAgent: new HttpAgent({ keepAlive: true }),
  httpsAgent: new HttpsAgent({ keepAlive: true }),
  proxy: false,
});
const { data } = await client.get('https://example.com/');
console.log(data);
```

`proxy: false` matters: axios otherwise honours `HTTP_PROXY` and
`HTTPS_PROXY` from the environment and sends the request to that proxy.
With got, pass `agent: { http: httpAgent, https: httpsAgent }`; with
`http2: true`, got still speaks HTTP/1.1 through a custom `agent.https`,
since its own HTTP/2 pool takes no agent. With node-fetch, pass
`agent: (url) => url.protocol === 'https:' ? httpsAgent : httpAgent`, so
that a redirect from `http:` to `https:` keeps going through the session.
With ws, pass `agent`:

```ts no-run
import WebSocket from 'ws';
import { Agent } from 'underneath/https';

const socket = new WebSocket('wss://example.com/live', { agent: new Agent() });
socket.on('error', (error) => console.error(error.message));
socket.on('message', (data) => console.log(String(data)));
```

## `underneath/http2`

`connect` opens an HTTP/2 session over a connection through the session,
with TLS and ALPN for `https:` and in the clear for `http:`. It returns
Node's own `ClientHttp2Session`. A `createConnection` in the options is
refused with `ERR_INVALID_ARG_VALUE`, as in `underneath/http`:

```ts
import { connect } from 'underneath/http2';

const client = connect('https://example.com');
const stream = client.request({ ':path': '/' });
stream.on('response', (headers) => console.log(headers[':status']));
stream.setEncoding('utf8');
let body = '';
for await (const chunk of stream) {
  body += chunk;
}
console.log(body);
client.close();
```

The session's own `'connect'` event comes as soon as `connect` returns,
before the connection through Tor exists, as Node's HTTP/2 does over any
socket that is not its own: the requests made before then wait for it.
The `listener` given to `connect`, and the promise of
`util.promisify(connect)`, wait for the connection itself.

`createServer` and `createSecureServer` return Node's own HTTP/2 servers,
fed the connections of a listener of this package.

## `fetch` and `Dispatcher`

The package's `fetch` is Node's own, with a dispatcher whose connections
go through the session. It takes every option of the global `fetch`, a
standard `RequestInit` among them, and `session`. A `dispatcher` given in the options is used in place of the
session's, as an `agent` is in `underneath/http`, and its connections go
wherever that dispatcher sends them:

```ts
import { fetch, Session } from 'underneath';

const session = new Session({ name: 'my-app' });
const response = await fetch('https://example.com/', {
  session,
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ hello: 'world' }),
  signal: AbortSignal.timeout(60_000),
});
console.log(response.status, await response.text());
```

`Dispatcher` is the dispatcher under `fetch`, of the package's own. Its
connections go through a session, and it speaks HTTP/1.1 and HTTP/2, as
the server's TLS chooses by ALPN, with Node's own HTTP clients over each
connection. It serves any code that takes a dispatcher: Node's own
`fetch` and `WebSocket`, and undici's `request`, `stream` and `fetch`. It
also offers the calls of undici's `Agent` itself, so most code written for
one works with it unchanged; the differences are listed below:

```ts
import { Dispatcher } from 'underneath';

const dispatcher = new Dispatcher({ connections: 8 });
const { statusCode, headers, body } = await dispatcher.request({
  origin: 'https://example.com',
  path: '/',
  method: 'GET',
});
console.log(statusCode, headers['content-type'], await body.text());
await dispatcher.close();
```

Beside `request`, it has `stream`, `pipeline`, `upgrade`, `connect`,
`compose` for interceptors, `close`, `destroy`, the events `connect`,
`disconnect`, `connectionError` and `drain`, and `stats`. A request's body
may be a string, bytes, a stream, an iterable, a `FormData`, undici's
included, or a `Blob`. Errors carry the codes undici gives, such as
`UND_ERR_HEADERS_TIMEOUT`, so code that checks them keeps working; the
[errors page](errors.md#the-dispatchers-codes) lists them.

Its options are those of undici's `Agent`, under the same names and with
the same defaults, with `session`, and `connect` for the TLS options, such
as `ca` or `rejectUnauthorized`. `connections`, `maxRequestsPerClient`,
`pipelining: 0` and a request's `reset` hold for HTTP/2 connections as for
HTTP/1.1 ones. `allowH2`, on by default, lets the
server's TLS choose HTTP/2, and `h2Options: { useH2c: true }` speaks HTTP/2
in the clear to `http:` origins. The connections themselves are always the
session's: `connectTimeout`, 10 seconds by default, bounds each one
through Tor and TLS together, counted once the session has started, so a
first request does not time out while the client joins the Tor network.
`socketPath` reaches a Unix socket or named pipe through the session's
gate. undici's `factory`, whose pools would connect around the session,
is refused, and `localAddress` and `autoSelectFamily`, which concern
connections the session makes, are taken and not used.

Where it differs from undici's `Agent`:

- Each HTTP/1.1 connection carries one request at a time: a `pipelining`
  above 1 is taken as 1.
- An upgrade and a `CONNECT` take a connection of their own, over
  HTTP/1.1. `h2Options.useH2c` speaks HTTP/2 in the clear only while
  `allowH2` is on, as it is by default.
- `clientTtl`, `keepAliveMaxTimeout`, `keepAliveTimeoutThreshold`,
  `webSocket`, `eventSource` and `useMilo` are taken and not used, and
  `h2Options.settings` is not taken. A server's keep-alive hint is
  honoured as Node's own agents honour it.
- A TLS session in `connect.session` is dropped: the dispatcher keeps the
  sessions it resumes itself, `maxCachedSessions` of them.
- A handler's `onRequestSent` and `onBodySent` are not called.
- With `responseHeaders: 'raw'`, a call gives the headers as a list,
  `[name, value, …]`, while the declarations name the object form, as
  undici's own do.
- The calls' callbacks are declared as `(error, data?)`: `data` is absent
  when `error` is set, so TypeScript asks for a check of it.
- TLS sends the request's `servername` if it gives one, else the name of
  its `host` header without the port, else the origin's host; it sends no
  name for an IP address.

The declarations of Node's global `fetch` and of undici, from
`@types/node` and the undici package, name undici's own class, so
TypeScript can refuse a `Dispatcher` there; cast it, and it works at run
time. The package's own `fetch` takes it as it is.

## `underneath/dns` and `underneath/dns/promises`

`lookup` looks a name up through Tor: the exit relay looks it up, never
this machine. `localhost` and a name that the session's `hosts`,
`setHost()` or the hosts file answers are answered on this machine, and
another local name fails with `ERR_UNDERNEATH_LOCAL_NAME`.

```ts
import { lookup } from 'underneath/dns/promises';

const addresses = await lookup('example.com', { all: true });
console.log(addresses); // [{ address: '…', family: 4 }, …]
```

```ts
import dns from 'underneath/dns';

dns.lookup('example.com', (error, address, family) => {
  if (error) throw error;
  console.log(address, family);
});
```

**Connect by name rather than look up and connect to the address.** A
connection by name lets the exit relay look the name up itself, and no
address chosen on this machine is used. Looking up first also costs a
round trip through the Tor network.

Tor looks up addresses alone, so the module offers less than `node:dns`:

- `lookup`, `resolve4`, `resolve6`, `resolve` with `A` or `AAAA`, and
  `reverse` go through Tor. `reverse` sends an address of this machine's
  network to no relay, and answers it from the hosts file alone.
- Every other record type, `resolveMx`, `resolveTxt`, `resolveSrv` and
  the rest, fails with `ENOTIMP`, the code Node.js uses for a query a
  server does not implement. So does `lookupService`.
- `resolve4` and `resolve6` with `ttl: true` give every address a `ttl`
  of `0`, since Tor does not pass the record's time to live on: cache
  nothing.
- `getServers()` returns `[]`, and `setServers()` and `setLocalAddress()`
  do nothing: no server of the application's choice is asked.
- `lookup` ignores `hints`, and `Resolver` ignores `timeout` and `tries`.
- `setDefaultResultOrder()` sets the order for this package alone.
- A callback that gets an error gets the error alone, as in `node:dns`.
  The callbacks have the types of `node:dns`, so code written for a
  record type the package does not look up still compiles, and fails at
  run time with `ENOTIMP`.
- `Resolver.cancel()` fails the resolver's pending queries with
  `ECANCELLED` at once. It stops the wait, not the lookup: a query
  already sent through Tor runs to its end, and its answer is dropped.

The module-level functions use `defaultSession`. `lookup` takes a
`session` option, and `new Resolver({ session })` makes a resolver of
another session.

## `underneath/dgram`

`underneath/dgram` has the shape of `node:dgram`, for UDP on this machine
and the local network. Tor carries no datagrams, so a socket never
reaches the internet: it sends only to private addresses, and the
session's gate admits or refuses each one, as it does a direct
connection. Use it where an application talks UDP to machines on its own
network, such as a printer, a game server on the LAN or a service on
loopback. Under [the lock](protection.md#the-lock-chosen-at-launch),
where `node:dgram` is refused, it still works, through the gate.

```ts
import dgram from 'underneath/dgram';

const server = dgram.createSocket('udp4');
server.on('message', (msg, rinfo) => {
  server.send(msg, rinfo.port, rinfo.address);
});
server.bind(41234, '127.0.0.1', () => {
  const client = dgram.createSocket('udp4');
  client.on('message', (msg) => {
    console.log(msg.toString()); // 'ping'
    client.close();
    server.close();
  });
  client.send('ping', 41234, '127.0.0.1');
});
```

`createSocket` takes a type or options, with the package's `session`,
and a listener for `'message'`. `bind`, `send`, `connect`, `disconnect`,
`close`, `address`, `remoteAddress`, `ref` and `unref` take the arguments
of `node:dgram` and emit its events: `'listening'`, `'message'` with the
sender's `address`, `family`, `port` and `size`, `'connect'`, `'close'`
and `'error'`, with Node's error codes.

The hosts a socket sends to are reported as `'exposure'` events of the
session, and so is the address it binds. A socket remembers the last 256
hosts it reported, and after a first burst reports at most one new host
a second, so a host can be reported again, and one among many may go
unreported: the events are a warning, not a full record. The gate checks
every datagram all the same. A destination the gate
refuses fails with `ERR_UNDERNEATH_REFUSED`. A datagram from a public address came from
outside Tor, through a router's forwarded port for example: it is
dropped, and the session emits `'dropped'`.

A name given to `bind`, `send` or `connect` goes to the session, which
knows `localhost` and the application's own names, from its hosts file
or the `hosts` option; it is never looked up through Tor, since no
datagram could go to what Tor would answer. The `lookup` option looks
names up instead, as in `node:dgram`, but for `localhost` and addresses,
which never reach it. The `sendBlockList` and `receiveBlockList` options
of `node:dgram` are not offered: the session's gate decides what a
socket may send to.

### How a datagram socket differs

| Member                                                                   | In `node:dgram`          | Here                                                                                                                                                                                |
| ------------------------------------------------------------------------ | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bind()` with no address                                                 | every interface          | the loopback address of the socket's family, `127.0.0.1` or `::1`                                                                                                                   |
| the first `send()` or `connect()` of an unbound socket                   | binds every interface    | binds the local address that reaches the destination, which `address()` reports                                                                                                     |
| `send()` to a public address or an unknown name                          | sends it                 | fails with `ERR_UNDERNEATH_UNSUPPORTED`: Tor carries no datagrams                                                                                                                   |
| `send()` to a multicast group or `255.255.255.255`                       | sends it                 | fails with `ERR_UNDERNEATH_UNSUPPORTED`: it reaches every machine on a network or in a group                                                                                        |
| `setBroadcast(true)`                                                     | turns broadcast on       | fails with `ERR_UNDERNEATH_UNSUPPORTED`; `setBroadcast(false)` does nothing                                                                                                         |
| `addMembership()`, `addSourceSpecificMembership()`                       | joins a group            | fails with `ERR_UNDERNEATH_UNSUPPORTED`                                                                                                                                             |
| `dropMembership()`, `dropSourceSpecificMembership()`                     | leaves a group           | fails with `EADDRNOTAVAIL`, as for any group the socket has not joined                                                                                                              |
| `setMulticastTTL()`, `setMulticastLoopback()`, `setMulticastInterface()` | set multicast options    | check their arguments and do nothing                                                                                                                                                |
| `setRecvBufferSize()`, `setSendBufferSize()`                             | set the system's buffers | do nothing; the getters report the size last set, or `0`                                                                                                                            |
| `reuseAddr`, `reusePort`, `ipv6Only`                                     | options of the socket    | accepted, with no effect                                                                                                                                                            |
| `bind({ fd })`                                                           | takes an open socket     | fails with `ERR_UNDERNEATH_UNSUPPORTED`: the gate never saw it                                                                                                                      |
| `disconnect()`                                                           | undoes the connect       | closes the socket and binds another to the same address and port; datagrams in between are lost, and if the address cannot be bound again, the socket emits `'error'` and `'close'` |
| `close()`                                                                | stops the socket         | sends first what a bound socket was already given, then closes; a send still waiting for the socket to bind fails with `ERR_SOCKET_DGRAM_NOT_RUNNING`                               |

`setTTL`, `getSendQueueSize` and `getSendQueueCount` mean what they mean
in `node:dgram`. `Socket` is not a subclass of `dgram.Socket`.

## What the modules leave out

Constants and helpers that open nothing, such as the `dns` error codes,
`tls.DEFAULT_MIN_VERSION`, `tls.getCACertificates` and
`http.validateHeaderName`, are Node's own, exported unchanged. On
Node.js 26, these exports of Node's modules are not offered, each for the
reason given:

| Module  | Not offered                                                                                                              | Why, and what to use                                                                                                                                           |
| ------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `net`   | `BlockList`, `SocketAddress`                                                                                             | Values that reach nothing: take them from `node:net`.                                                                                                          |
| `net`   | `Stream`                                                                                                                 | An old name of `net.Socket`: use `Socket`.                                                                                                                     |
| `net`   | `BoundSocket`                                                                                                            | Binds a socket handle of Node's own, which the gate never sees.                                                                                                |
| `net`   | `getDefaultAutoSelectFamily`, `setDefaultAutoSelectFamily` and their `AttemptTimeout` pair                               | Node's process-wide settings for trying addresses in turn; through Tor there is no address to try.                                                             |
| `tls`   | `TLSSocket`, `Server`, `SecureContext`                                                                                   | Node's own classes, which `connect`, `createServer` and `createSecureContext` return unchanged: take them from `node:tls`.                                     |
| `tls`   | `setDefaultCACertificates`                                                                                               | Changes Node's own TLS for the whole process, which the package never does: call it on `node:tls`, which the package's TLS then uses as well.                  |
| `tls`   | `convertALPNProtocols`, `getCertificateCompressionAlgorithms`                                                            | Helpers of Node's own TLS, not part of connecting: take them from `node:tls`.                                                                                  |
| `http`  | `ClientRequest`, `IncomingMessage`, `OutgoingMessage`, `Server`, `ServerResponse`                                        | Node's own classes, which `request`, `get` and `createServer` return unchanged: take them from `node:http`.                                                    |
| `https` | `Server`                                                                                                                 | The same: take it from `node:https`.                                                                                                                           |
| `http`  | `setMaxIdleHTTPParsers`, `setGlobalProxyFromEnv`                                                                         | Change Node's own HTTP for the whole process, which the package never does; a proxy would also see every request.                                              |
| `http`  | `WebSocket`, `CloseEvent`, `MessageEvent`, `websocketMask`, `websocketUnmask`, `isValidHeaderName`, `isValidHeaderValue` | Node's own WebSocket client and helpers of its own HTTP: take them from `node:http`. A WebSocket through the session goes through ws with the package's agent. |
| `http2` | `Http2ServerRequest`, `Http2ServerResponse`                                                                              | Node's own classes, which the package's servers produce unchanged: take them from `node:http2`.                                                                |
| `http2` | `performServerHandshake`                                                                                                 | Serves a socket that came from elsewhere, around the gate: listen with `createServer` instead.                                                                 |

The classes in the table are offered as types: code that names
`http.IncomingMessage` or `tls.TLSSocket` in its types compiles
unchanged.

`dns`, `dns/promises` and `dgram` offer every export of Node's modules.
On Node.js 22, `tls.createSecurePair`, which Node.js deprecates, is not
offered either.
