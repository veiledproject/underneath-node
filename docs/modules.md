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

## At a glance

| Module                                                 | Goes through Tor                  | Goes directly, through the gate                                       | What differs most from Node's own                        |
| ------------------------------------------------------ | --------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------- |
| [`net`](#underneathnet)                                | names and public addresses        | private addresses, Unix sockets, named pipes                          | through Tor, `end()` tells the peer nothing              |
| [`tls`](#underneathtls)                                | as `net`                          | as `net`                                                              | takes no `socket` and no `lookup`                        |
| [`http`, `https`](#underneathhttp-and-underneathhttps) | as `net`                          | as `net`                                                              | the session's agent stands in for `globalAgent`          |
| [`http2`](#underneathhttp2)                            | as `net`                          | as `net`                                                              | takes no `createConnection`                              |
| [`fetch`, `Dispatcher`](#fetch-and-dispatcher)         | as `net`                          | as `net`                                                              | a dispatcher of the package's own, with undici's options |
| [`dns`](#underneathdns-and-underneathdnspromises)      | every other name                  | `localhost` and the names the session knows, answered on this machine | addresses only: other record types fail with `ENOTIMP`   |
| [`dgram`](#underneathdgram)                            | nothing: Tor carries no datagrams | private addresses                                                     | no broadcast, no multicast, nothing to the internet      |

Servers of every module listen on a private address, a Unix socket, a
named pipe or [an onion address](onion-services.md), and never on every
interface.

## underneath/net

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

| Option of `connect`                             | Here                                                                                                                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `host`, `port`                                  | as in `node:net`                                                                                                                                                   |
| `path`                                          | a Unix socket or a Windows named pipe; an abstract name on Linux starts with `'\0'`                                                                                |
| `timeout`, `allowHalfOpen`, `signal`            | as in `node:net`, as is `highWaterMark`                                                                                                                            |
| `session`                                       | the package's own: the session to connect through, `defaultSession` if not given                                                                                   |
| `beside`                                        | the package's own: [the same exit relay as another socket](#the-same-address-as-another-connection-beside)                                                         |
| `early`                                         | the package's own: [write before the connection is made](#writing-before-the-connection-is-made-early)                                                             |
| `noDelay`, `keepAlive`, `keepAliveInitialDelay` | taken and ignored, as `setNoDelay` and `setKeepAlive` are                                                                                                          |
| `localAddress`, `localPort`, `family`, `lookup` | ignored, on any connection: they mean nothing through Tor                                                                                                          |
| `blockList`, `onread`                           | refused with `ERR_INVALID_ARG_VALUE`, here and in every module: Node.js applies them in a socket handle of its own. Check `remoteAddress` instead of a `blockList` |

### The same address as another connection: beside

`beside` opens a connection on the circuit of a connected socket, so both
leave through the same exit relay and the server sees one address. It is
for a protocol that opens a second connection to a port the server names,
and accepts it only from the address of the first, such as FTP's passive
data connections:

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

| With `beside` | What holds                                                                                         |
| ------------- | -------------------------------------------------------------------------------------------------- |
| `host`        | an IP address of the public internet                                                               |
| The session   | that of the socket named, whatever `session` the call gives                                        |
| The circuit   | that of the socket named, even where the session's rules would give another, as in a `fresh` scope |

If the circuit cannot carry the connection, it fails. No other path is
tried:

| Code                             | Why                                                                               |
| -------------------------------- | --------------------------------------------------------------------------------- |
| `ECONNREFUSED`                   | the exit relay refuses the port                                                   |
| `ECONNRESET`                     | the circuit has closed                                                            |
| `ENOTCONN`                       | the socket named has not connected                                                |
| `EPIPE`                          | the socket named was destroyed while the connection was being made                |
| `ERR_UNDERNEATH_UNSUPPORTED`     | the socket named is a direct connection, or one to an onion service               |
| `ERR_UNDERNEATH_INVALID_ADDRESS` | the address is of this machine or its network                                     |
| `ERR_INVALID_ARG_VALUE`, thrown  | `host` is no IP address or has a zone, such as `fe80::1%eth0`, or `path` is given |

If you know the ports the protocol will need, open the first connection in
a scope with [`exit: { ports }`](sessions.md#choosing-the-exit-relay),
which prefers an exit relay that allows them all. Give that first
connection an IP address as well: one by name takes its own path.

### Writing before the connection is made: early

`early: true` sends what is written before `'connect'` with the request to
connect, which saves about one round trip through Tor where the client
speaks first:

```ts
import { connect } from 'underneath/net';

const socket = connect({ host: 'example.com', port: 80, early: true });
socket.write('HEAD / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n');
socket.on('connect', () => console.log('connected'));
socket.pipe(process.stdout);
socket.on('error', (error) => console.error(error.message));
```

|                                  | Without `early`, as in Node.js      | With `early: true`                                                                           |
| -------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------- |
| Writes before `'connect'`        | wait for the connection             | leave at once                                                                                |
| `'connect'` and `'error'`        | tell whether the connection is made | the same                                                                                     |
| If the connection fails          | nothing was sent                    | the writes are lost, though their callbacks may have run, and nothing tells how much arrived |
| Another address or path is tried | yes                                 | not once an exit relay was asked                                                             |

Before `'connect'`, write only what is safe to send again, and use `early`
for a host that answered a moment ago. It has no effect on:

- a direct connection, or one to an onion service;
- a connection `beside` another, or in a scope with `exit: { ports }`;
- the connection that sets up the path a scope with `exit: { keep: true }`
  keeps.

### Listening

`createServer` returns a `Server` with the members of `net.Server`. It
listens on a private address of this machine, a Unix socket, a named pipe
or [an onion address](onion-services.md):

```ts
import { createServer } from 'underneath/net';

const server = createServer((socket) => socket.pipe(socket));
server.listen(0, '127.0.0.1', () => console.log(server.address()));
```

| Option of `createServer`                           | Here                                              |
| -------------------------------------------------- | ------------------------------------------------- |
| `allowHalfOpen`, `pauseOnConnect`, `highWaterMark` | as in `node:net`: each accepted socket takes them |
| `session`                                          | the package's own: the session to listen through  |
| `noDelay`, `keepAlive`, `keepAliveInitialDelay`    | taken and ignored                                 |

A server never listens on every interface, since that would take
connections from the public network around Tor. With no host, it listens
on `localhost`, which is `::1` where the machine has it: name `127.0.0.1`
for clients that use IPv4.

### Who may open a named pipe: admit

On Windows, `listen({ path, admit })` limits who may open a named pipe:

| Question                         | Answer                                                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| What does `admit` take?          | 1 to 64 security identifiers (SIDs), such as `'S-1-5-21-3623811015-3361044348-30300820-1013'`, which `whoami /user` prints         |
| Who may open the pipe?           | those accounts, the account the process runs as, and the system                                                                    |
| Who may not?                     | everyone else, and anyone logged on over the network: such a client is disconnected before `'connection'`, and the server goes on  |
| What may an admitted account do? | read, write, and make an instance of the pipe that a client may connect to in place of the server                                  |
| Which client is it?              | `socket.clientAccount` is its SID, or `undefined` where Windows does not give it, as for a client with more rights than the server |

Admit only accounts trusted as the server is. An account is never given by
name, since finding a domain account by its name can ask a domain
controller over the network, outside Tor.

| Mistake                                                        | The code of the server's `'error'` |
| -------------------------------------------------------------- | ---------------------------------- |
| `admit` is empty, or longer than 64                            | `ERR_OUT_OF_RANGE`                 |
| `admit` is no array, or holds something that is no string      | `ERR_INVALID_ARG_TYPE`             |
| `admit` holds a string that is no SID, or comes without `path` | `ERR_INVALID_ARG_VALUE`            |
| `admit` on another system                                      | `ERR_UNDERNEATH_UNSUPPORTED`       |

A failure to accept one client also comes as `'error'`, and the server
goes on accepting.

### A socket is a stream

`Socket` is a `stream.Duplex`, so `pipe`, `pipeline`, async iteration and
`setEncoding` work as with any stream. It is not a subclass of
`net.Socket`: `socket instanceof net.Socket` is `false` for Node's
`net`.

### How a socket differs

| Member                                                                         | In `node:net`                                                                   | Here                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `end()` through Tor                                                            | half-closes: the peer reads to its end, and may go on writing                   | sends what was written and stops writing, but tells the peer nothing, since Tor cannot close one direction of a stream; the peer sees the end when the socket is destroyed. Replies are still read                                               |
| `setNoDelay()`                                                                 | turns off Nagle's algorithm                                                     | does nothing, on any connection: a stream through Tor has no Nagle's algorithm                                                                                                                                                                   |
| `setKeepAlive()`                                                               | turns on TCP keep-alive                                                         | does nothing, on any connection: a stream through Tor has no TCP keep-alive                                                                                                                                                                      |
| `resetAndDestroy()`                                                            | sends a TCP reset                                                               | destroys the socket without a reset, which Tor's streams cannot send                                                                                                                                                                             |
| `remoteAddress`                                                                | the peer's address                                                              | through Tor, the address the session gave the name, or else the host as given, an address or a name, also before `'connect'`, where Node.js gives `undefined`; on an onion service, `undefined`, or the circuit's address with `clientAddresses` |
| `remoteFamily`                                                                 | `'IPv4'` or `'IPv6'`                                                            | through Tor, the family of an address, or of the address the session gives a name; `undefined` for a name the exit relay looks up; `'IPv6'` for a circuit's address                                                                              |
| `remotePort`                                                                   | the peer's port                                                                 | through Tor, the port as given                                                                                                                                                                                                                   |
| `localAddress`, `localPort`, `localFamily`                                     | this end's address                                                              | `undefined` through Tor: only the exit relay has a socket                                                                                                                                                                                        |
| `address()`                                                                    | this end's address                                                              | `{}` through Tor                                                                                                                                                                                                                                 |
| `unref()` while connecting                                                     | lets the process exit                                                           | the connection attempt keeps the event loop alive until it settles                                                                                                                                                                               |
| `'lookup'`                                                                     | emitted after this machine looks the name up, before connecting                 | emitted immediately before `'connect'` for a name: with the address the session gave the name, and with no address where the exit relay looked it up                                                                                             |
| `'lookup'` with an error                                                       | emitted when the name cannot be looked up                                       | not emitted: a name that cannot be reached fails the connection with `'error'`                                                                                                                                                                   |
| `'connectionAttempt'` and the like                                             | emitted for each address tried in turn                                          | not emitted: through Tor there is no address to try. A direct connection by a name with several addresses, such as `localhost`, tries each in turn, with an `'exposure'` event for each                                                          |
| `server.unref()` before `'listening'`                                          | lets the process exit                                                           | lets the process exit while the server waits for its onion address to be published; binding itself keeps the event loop alive until it settles, as it may first wait for the session to join the Tor network                                     |
| `server.listen()` with no host                                                 | every interface                                                                 | `localhost`, which is `::1` where the machine has it: name `127.0.0.1` for clients that use IPv4                                                                                                                                                 |
| `listen({ backlog })`                                                          | the queue's length                                                              | accepted and ignored: the queue is the system's                                                                                                                                                                                                  |
| `listen({ fd })`, `listen(handle)`                                             | listens on an open socket or handle                                             | throws `ERR_INVALID_ARG_VALUE`: the gate never saw it                                                                                                                                                                                            |
| `listen({ exclusive })`, `readableAll`, `writableAll`, `ipv6Only`, `reusePort` | options of the listening socket                                                 | accepted, with no effect                                                                                                                                                                                                                         |
| `setTimeout()` with no valid number                                            | `ERR_OUT_OF_RANGE` or `ERR_INVALID_ARG_TYPE`                                    | `ERR_INVALID_ARG_VALUE`                                                                                                                                                                                                                          |
| `setTypeOfService()`, `getTypeOfService()`                                     | set and read the IP type of service, on recent releases of Node.js 24 and later | not offered                                                                                                                                                                                                                                      |
| `server.address()` on an onion address                                         |                                                                                 | `{ address: '….onion', family: 'onion', port }`                                                                                                                                                                                                  |

### Ending a connection

Tor cannot close one direction of a stream, so through Tor `end()` does
not tell the peer that this side has finished. A protocol in which one
side waits for the other's end before it answers, such as
`socket.end('ping')` answered by `socket.end('pong')`, waits for ever.
Frame each message instead, by a length or a delimiter, as HTTP does.

| To                                   | Call                                                              |
| ------------------------------------ | ----------------------------------------------------------------- |
| Close once the exchange is over      | `destroy()` or `destroySoon()`: the peer then sees the end        |
| Be sure that what was written leaves | `destroySoon()`, or `end()` and then `destroy()` on `'finish'`    |
| Close at once                        | `destroy()`, which drops what has not yet left, as Node.js allows |

| Connection                               | What an end does                                                                                                |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Accepted on an onion address             | closes once `end()` has finished, unless the server allows half-open connections; the server reads nothing more |
| To a server on the internet that ends it | ends whole, at the exit relay, and the client sees the end                                                      |
| Direct, a Unix socket or a named pipe    | half-closes, as in Node.js                                                                                      |

For a direct connection, through the gate, to a private address, every
other member means what it means in `node:net`.

## underneath/tls

`connect` opens a connection through the session and runs Node's own TLS
over it, with every option of `tls.connect` but `socket` and `lookup`,
since the connection is always the session's, and `allowHalfOpen`, which
has no effect. The options of the connection that `net.connect` ignores or
refuses are ignored or refused here too, and `beside` is not taken. With no
port, it connects to 443. The server name for SNI and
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
`node:tls`. **With a `Buffer`, the connection goes through
`defaultSession`**, whatever session made the first one. `early: true` sends the first message of the handshake with the
request to connect, as [`net.connect`](#underneathnet) does, and is safe
with any server: what the application writes leaves only after the server
has answered. `createServer` returns Node's own `tls.Server`, fed the
connections of a listener of this package.

## underneath/http and underneath/https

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
Node.js:

| Option                             | Of        | Here                                                                                                                                |
| ---------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `agent: false`                     | a request | a connection outside any pool, through the session                                                                                  |
| `agent: null`                      | a request | the session's agent                                                                                                                 |
| `createConnection`                 | a request | refused with `ERR_INVALID_ARG_VALUE`                                                                                                |
| `lookup`, `localAddress`, `family` | a request | not used: give a name its address with the session's `hosts` or `setHost()`                                                         |
| `session`                          | a request | the session to go through; ignored if an `agent` is given, whose session is used                                                    |
| `session`                          | an agent  | the package's session; for an `https.Agent` also a TLS session to resume, a `Buffer`, and then it connects through `defaultSession` |
| `proxyEnv`                         | an agent  | refused: a proxy would get the request, credentials included, at the server's end of the connection                                 |

```ts
import { Agent } from 'underneath/http';
import { Session } from 'underneath';

const session = new Session({ name: 'my-app' });
const agent = new Agent({ session, keepAlive: true, maxSockets: 4 });
```

`agentFor(session)`, in each of the two modules, returns the pooled agent
that `request` uses for that session.

`createServer` returns Node's own `http.Server` (`https.Server`), whose
`listen()` takes what this package's `net.Server` takes, an onion address
among them, and refuses an option it does not know with
`ERR_INVALID_ARG_VALUE`. [Onion services with web frameworks](frameworks.md) builds on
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

| Library    | Pass                                                                 | Why, and what to know                                                             |
| ---------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| axios      | `httpAgent`, `httpsAgent` and `proxy: false`                         | it otherwise sends the request to the proxy of `HTTP_PROXY` and `HTTPS_PROXY`     |
| got        | `agent: { http: httpAgent, https: httpsAgent }`                      | with `http2: true` it still speaks HTTP/1.1, since its HTTP/2 pool takes no agent |
| node-fetch | `agent: (url) => url.protocol === 'https:' ? httpsAgent : httpAgent` | a redirect from `http:` to `https:` then stays in the session                     |
| ws         | `agent: new Agent()` of `underneath/https`                           |                                                                                   |

```ts no-run
import WebSocket from 'ws';
import { Agent } from 'underneath/https';

const socket = new WebSocket('wss://example.com/live', { agent: new Agent() });
socket.on('error', (error) => console.error(error.message));
socket.on('message', (data) => console.log(String(data)));
```

## underneath/http2

`connect` opens an HTTP/2 session over a connection through the session,
with TLS and ALPN for `https:` and in the clear for `http:`. It returns
Node's own `ClientHttp2Session`. A `createConnection` in the options is
refused with `ERR_INVALID_ARG_VALUE`, as in `underneath/http`, and a
`lookup` is not taken. `session` is the package's session, or a TLS session
to resume, a `Buffer`, and then the connection goes through
`defaultSession`:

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

## fetch and Dispatcher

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

| It has              | Which                                                                                                             |
| ------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Calls               | `request`, `stream`, `pipeline`, `upgrade`, `connect`, `compose` for interceptors, `dispatch`, `close`, `destroy` |
| Events              | `connect`, `disconnect`, `connectionError`, `drain`                                                               |
| Figures             | `stats`, `closed`, `destroyed`                                                                                    |
| Bodies of a request | a string, bytes, a stream, an iterable, a `FormData`, undici's included, or a `Blob`                              |
| Errors              | undici's codes, such as `UND_ERR_HEADERS_TIMEOUT`: see [their table](errors.md#the-dispatchers-codes)             |

Its options are those of undici's `Agent`, with the same names and
defaults, except for these:

| Option                                                                                                                                                                       | Here                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session`                                                                                                                                                                    | the package's own: the session its connections go through                                                                                                                                                                                                      |
| `connect`                                                                                                                                                                    | the TLS options, such as `ca` or `rejectUnauthorized`; a TLS session in it is dropped, since the dispatcher keeps those it resumes, `maxCachedSessions` of them. A function that connects, and a `socketPath` in it, are refused: give the option `socketPath` |
| `connectTimeout`                                                                                                                                                             | 10 seconds by default, through Tor and TLS together; it counts once the session has started, so joining the Tor network does not use it up. A direct connection made before then counts from when it is open                                                   |
| `allowH2`                                                                                                                                                                    | on by default: the server's TLS chooses HTTP/2                                                                                                                                                                                                                 |
| `h2Options: { useH2c: true }`                                                                                                                                                | HTTP/2 in the clear to `http:` origins, while `allowH2` is on; ignored outside `h2Options`                                                                                                                                                                     |
| `connections`, `maxRequestsPerClient`, `pipelining: 0`                                                                                                                       | hold for HTTP/2 connections too, as does a request's `reset`                                                                                                                                                                                                   |
| `pipelining` above 1                                                                                                                                                         | taken as 1: an HTTP/1.1 connection carries one request at a time                                                                                                                                                                                               |
| `socketPath`                                                                                                                                                                 | a Unix socket or named pipe, through the session's gate                                                                                                                                                                                                        |
| `factory`                                                                                                                                                                    | refused: its pools would connect around the session                                                                                                                                                                                                            |
| `h2Options.settings`                                                                                                                                                         | not taken                                                                                                                                                                                                                                                      |
| `localAddress`, `autoSelectFamily`, `autoSelectFamilyAttemptTimeout`, `clientTtl`, `keepAliveMaxTimeout`, `keepAliveTimeoutThreshold`, `webSocket`, `eventSource`, `useMilo` | taken and not used; a server's keep-alive hint is honoured as Node's own agents honour it                                                                                                                                                                      |

Its behaviour differs from undici's `Agent` in this:

| What                                                   | Here                                                                                                           |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| An upgrade, a `CONNECT`                                | takes a connection of its own, over HTTP/1.1                                                                   |
| `onRequestSent`, `onBodySent`                          | are not called on a handler                                                                                    |
| `responseHeaders: 'raw'`                               | gives the headers as a list, `[name, value, …]`, while the declarations name the object form, as undici's do   |
| `idempotent`, `blocking`, `typeOfService` of a request | are taken and not used                                                                                         |
| A callback's type                                      | is `(error, data?)`: `data` is absent when `error` is set, so TypeScript asks for a check                      |
| The server name TLS sends                              | the request's `servername`, else the name in its `host` header, else the origin's host; none for an IP address |

The declarations of Node's global `fetch` and of undici, from
`@types/node` and the undici package, name undici's own class, so
TypeScript can refuse a `Dispatcher` there; cast it, and it works at run
time. The package's own `fetch` takes it as it is.

## underneath/dns and underneath/dns/promises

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

| Member                                                                            | Here                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lookup`, `resolve4`, `resolve6`, `resolve` with `A` or `AAAA`                    | answer as described above: `localhost` and the names the session knows on this machine, every other name through Tor. Node's own `resolve` functions don't read the hosts file                                |
| `reverse`                                                                         | a loopback address is `localhost`, and an address that `hosts`, `setHost()` or the hosts file names is answered on this machine; another private address fails with `ENOTFOUND`; every other goes through Tor |
| Any of these for an onion address                                                 | fails with `EINVAL`: it has no IP address, so connect to it by name                                                                                                                                           |
| `resolveMx`, `resolveTxt`, `resolveSrv`, every other record type, `lookupService` | fail with `ENOTIMP`                                                                                                                                                                                           |
| `ttl: true`                                                                       | gives a `ttl` of `0`, since Tor does not pass it on: cache nothing                                                                                                                                            |
| `getServers()`                                                                    | returns `[]`                                                                                                                                                                                                  |
| `setServers()`, `setLocalAddress()`                                               | do nothing: no server of the application's choice is asked                                                                                                                                                    |
| `hints` of `lookup`; `timeout`, `tries` and `maxTimeout` of `Resolver`            | ignored                                                                                                                                                                                                       |
| `setDefaultResultOrder()`                                                         | sets the order for this package alone, which is `verbatim` until then, whatever `--dns-result-order` says                                                                                                     |
| `Resolver.cancel()`                                                               | fails the pending queries with `ECANCELLED` at once; one already sent runs to its end, and its answer is dropped                                                                                              |

A callback that gets an error gets the error alone. The callbacks have the
types of `node:dns`, so code for another record type still compiles, and
fails at run time.

The module-level functions use `defaultSession`. `lookup` alone takes a
`session` option. For the others, `new Resolver({ session })` makes a
resolver of another session: `resolve4` and `resolve6` refuse a `session` with
`ERR_INVALID_ARG_VALUE`, and `reverse` takes no options, as in Node.js.

## underneath/dgram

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

What the gate and the session do with each datagram:

| Datagram, or name                                           | What happens                                                               |
| ----------------------------------------------------------- | -------------------------------------------------------------------------- |
| To a private address                                        | goes, if the gate admits it; else `ERR_UNDERNEATH_REFUSED`                 |
| To a public address                                         | fails with `ERR_UNDERNEATH_UNSUPPORTED`                                    |
| From a public address, as through a router's forwarded port | is dropped, and the session emits `'dropped'`                              |
| To `localhost`, or a name of `hosts` or the hosts file      | goes to the address the session knows                                      |
| To any other name                                           | fails with `ERR_UNDERNEATH_UNSUPPORTED`: it is never looked up through Tor |
| With the option `lookup`                                    | the function given looks names up, but for `localhost` and addresses       |

The session reports the address a socket binds and the hosts it sends to
as `'exposure'` events. They are a warning, not a full record: a socket
remembers the last 256 hosts it reported and, after a first burst, reports
at most one new host a second. The gate checks every datagram all the
same. `sendBlockList` and `receiveBlockList` are refused with
`ERR_INVALID_ARG_VALUE`: check the addresses in the application.

### How a datagram socket differs

| Member                                                                   | In `node:dgram`                                                     | Here                                                                                                                                                                                |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bind()` with no address                                                 | every interface                                                     | the loopback address of the socket's family, `127.0.0.1` or `::1`                                                                                                                   |
| the first `send()` or `connect()` of an unbound socket                   | binds every interface                                               | binds the local address that reaches the destination, which `address()` reports                                                                                                     |
| `send()` to a public address or an unknown name                          | sends it                                                            | fails with `ERR_UNDERNEATH_UNSUPPORTED`: Tor carries no datagrams                                                                                                                   |
| `send()` to a multicast group or `255.255.255.255`                       | sends it                                                            | fails with `ERR_UNDERNEATH_UNSUPPORTED`: it reaches every machine on a network or in a group                                                                                        |
| `setBroadcast(true)`                                                     | turns broadcast on                                                  | fails with `ERR_UNDERNEATH_UNSUPPORTED`; `setBroadcast(false)` does nothing                                                                                                         |
| `addMembership()`, `addSourceSpecificMembership()`                       | joins a group                                                       | fails with `ERR_UNDERNEATH_UNSUPPORTED`                                                                                                                                             |
| `dropMembership()`, `dropSourceSpecificMembership()`                     | leaves a group                                                      | fails with `EADDRNOTAVAIL`, as for any group the socket has not joined                                                                                                              |
| `setMulticastTTL()`, `setMulticastLoopback()`, `setMulticastInterface()` | set multicast options                                               | check their arguments and do nothing                                                                                                                                                |
| `setRecvBufferSize()`, `setSendBufferSize()`                             | set the system's buffers                                            | do nothing; the getters report the size last set, or `0`                                                                                                                            |
| `reuseAddr`, `reusePort`, `ipv6Only`; `exclusive` of `bind()`            | options of the socket                                               | accepted, with no effect                                                                                                                                                            |
| `bindSync()`, `connectSync()`                                            | bind or connect at once, on recent releases of Node.js 24 and later | not offered                                                                                                                                                                         |
| `bind({ fd })`                                                           | takes an open socket                                                | fails with `ERR_UNDERNEATH_UNSUPPORTED`: the gate never saw it                                                                                                                      |
| `disconnect()`                                                           | undoes the connect                                                  | closes the socket and binds another to the same address and port; datagrams in between are lost, and if the address cannot be bound again, the socket emits `'error'` and `'close'` |
| `close()`                                                                | stops the socket                                                    | sends first what a bound socket was already given, then closes; a send still waiting for the socket to bind fails with `ERR_SOCKET_DGRAM_NOT_RUNNING`                               |

`setTTL`, `getSendQueueSize` and `getSendQueueCount` mean what they mean
in `node:dgram`. `Socket` is not a subclass of `dgram.Socket`.

## What the modules leave out

Constants and helpers that open nothing, such as the `dns` error codes,
`tls.DEFAULT_MIN_VERSION`, `tls.getCACertificates` and
`http.validateHeaderName`, are Node's own, exported unchanged.

To change a default of TLS, such as `DEFAULT_MIN_VERSION`, assign it on
`node:tls`, which the package's TLS then uses as well. **An assignment on
`underneath/tls` has no effect.** `http.setMaxIdleHTTPParsers` is Node's
own too, and acts on the whole process.

On Node.js 26, these exports of Node's modules are not offered, each for the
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
| `http`  | `setGlobalProxyFromEnv`                                                                                                  | Changes Node's own HTTP for the whole process, which the package never does; a proxy would also see every request.                                             |
| `http`  | `WebSocket`, `CloseEvent`, `MessageEvent`, `websocketMask`, `websocketUnmask`, `isValidHeaderName`, `isValidHeaderValue` | Node's own WebSocket client and helpers of its own HTTP: take them from `node:http`. A WebSocket through the session goes through ws with the package's agent. |
| `http2` | `Http2ServerRequest`, `Http2ServerResponse`                                                                              | Node's own classes, which the package's servers produce unchanged: take them from `node:http2`.                                                                |
| `http2` | `performServerHandshake`                                                                                                 | Serves a socket that came from elsewhere, around the gate: listen with `createServer` instead.                                                                 |

The classes in the table are offered as types: code that names
`http.IncomingMessage` or `tls.TLSSocket` in its types compiles
unchanged.

`dns`, `dns/promises` and `dgram` offer every export of Node's modules.
On Node.js 22, `tls.createSecurePair`, which Node.js deprecates, is not
offered either.
