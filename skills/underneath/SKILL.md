---
name: underneath
description: Read before adding or changing anything that uses the network in a Node.js project that depends on the `underneath` npm package, including an HTTP request, an API call, a download, a WebSocket, a server or a new dependency that connects. Every connection there must go through `underneath`, which uses Tor, so common choices such as the global `fetch`, `node:https` or axios with its defaults reveal the user's address. Also use when moving code from Node's `net`, `tls`, `http`, `dns` or `fetch` to `underneath`, serving an onion address, or handling its errors.
license: MIT
---

# Using Underneath for Node.js

The npm package `underneath` has the modules of Node.js under names of
its own: `underneath/net`, `tls`, `http`, `https`, `http2` and `dns`, and
`fetch` from `underneath`. Every connection they make to the internet
goes through Tor, with the Tor client built in. The user of the program
relies on that for their anonymity, so code that runs and gets an answer
can still be wrong: one request by the global `fetch`, or one name looked
up on the machine, gives the user away.

Installing or importing the package changes nothing in Node.js. Node's
own `fetch`, `WebSocket`, `net`, `tls`, `http`, `https` and `dns` still
connect directly.

## Rules

1. **Import what connects from `underneath`.** In code that reaches the
   internet, don't use the global `fetch` or `WebSocket`, or `node:net`,
   `tls`, `http`, `https`, `http2`, `dns` or `dgram`. The global `fetch`
   needs no import, so it is easy to miss: write
   `import { fetch } from 'underneath'` in each file that uses it.
2. **Check how a dependency connects before adding it.** Use one that
   takes an `agent`, a `dispatcher` or a `fetch` function, and pass it the
   package's. Don't use one that opens its own sockets with no such option,
   as many database, telemetry and crash-report clients do, or a native
   addon that connects. Don't start a program that connects, such as
   `curl` or a browser.
3. **Never work around a failure by connecting directly.** A refusal is
   the protection working. Report the error, or change the design.
4. **Give names as names.** Pass `'example.com'` as the host. Don't look it
   up first. If you need an address, use `underneath/dns`.
5. **Create one `Session` for the program**, with the application's name,
   and pass it as the `session` option. A call without one uses
   `defaultSession`. Don't create a session for each request.
6. **Use `https:` or TLS for anything private.** Tor hides who is
   connecting, not what is sent: the exit relay reads plain HTTP. Onion
   addresses are encrypted end to end without it.
7. **Send nothing that identifies the user** unless they asked for it, such
   as a host name, a user name, a local path or a telling `User-Agent`.
   The package does not inspect what the program sends.

## Make a request

```sh
npm install underneath
```

No Tor daemon, proxy or compiler is needed. The package is ES modules with
its own types, and `require('underneath')` works too.

```ts
import { fetch, Session } from 'underneath';

// The application's name: letters, digits, `-`, `_` and `.`.
export const session = new Session({ name: 'my-app' });

const response = await fetch('https://example.com/status.json', {
  session,
  signal: AbortSignal.timeout(120_000),
});
if (!response.ok) {
  throw new Error(`the server answered ${response.status}`);
}
console.log(await response.json());
```

- `fetch` takes and returns what the global one does.
- The first connection joins the Tor network, which takes from a few
  seconds to a minute. Paths through Tor are slower too, so allow tens of
  seconds. `await session.ready()` waits for the start on its own.
- An idle session does not keep the process running, and it closes when
  the process exits, but not when a signal such as Ctrl-C ends it unhandled.
  `await session.close()` closes it earlier.
- Where the user's network may block Tor, pass `reach: 'automatic'`, which
  finds a way by itself, or `bridges` with the lines the user gives. obfs4,
  webtunnel, meek, dnstt and snowflake are built in. For users at risk, ask
  before the first start: a try of the public relays can be seen.
- If the program needs nothing on this machine or its local network, pass
  `strict: true` to `Session`, which refuses every direct connection made
  through the package. By default those are allowed and reported by the
  session's `'exposure'` event.

## Use a library that connects

Give it an agent or a dispatcher of the package:

```ts
import axios from 'axios';
import { Session } from 'underneath';
import { Agent as HttpAgent } from 'underneath/http';
import { Agent as HttpsAgent } from 'underneath/https';

const session = new Session({ name: 'my-app' });
export const client = axios.create({
  httpAgent: new HttpAgent({ session, keepAlive: true }),
  httpsAgent: new HttpsAgent({ session, keepAlive: true }),
  // Without this, axios sends requests to the proxy of `HTTPS_PROXY`.
  proxy: false,
});
```

| Library                      | Pass                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------ |
| got                          | `agent: { http: httpAgent, https: httpsAgent }`                                      |
| node-fetch                   | `agent: (url) => (url.protocol === 'https:' ? httpsAgent : httpAgent)`               |
| ws                           | `agent: httpsAgent` for `wss:`                                                       |
| undici                       | `dispatcher: new Dispatcher({ session })`, from `underneath`                         |
| an SDK with a `fetch` option | `fetch: (url, init) => fetch(url, { ...init, session })`, with the package's `fetch` |

Node's own `WebSocket` takes a dispatcher as well. Its types name another
class, so TypeScript needs a cast:

```ts
import { Dispatcher, Session } from 'underneath';

const session = new Session({ name: 'my-app' });
const socket = new WebSocket('wss://live.example.com/', {
  dispatcher: new Dispatcher({ session }) as never,
});
socket.addEventListener('message', ({ data }) => console.log(data));
socket.addEventListener('error', () => console.error('the connection failed'));
```

Where a dependency offers no option but uses Node's defaults, an
application, not a library, can set those defaults once at its start:

```ts
import { Session, useForDefaults } from 'underneath';

useForDefaults({ session: new Session({ name: 'my-app' }) });
// Node's own `fetch`, `WebSocket`, `http.get` and `https.get` now go
// through the session.
```

That covers only code that names no agent or dispatcher of its own, in the
thread that calls it: call it in each worker too. It never covers `node:net`,
`node:tls`, `node:http2`, `node:dns`,
`node:dgram`, a client with sockets of its own, native addons or child
processes. A dependency that uses those cannot be used.

## Move code from Node's modules

1. Change the imports: `node:net` to `underneath/net`, and the same for
   `tls`, `http`, `https`, `http2`, `dns` and `dns/promises`. Import
   `fetch` from `underneath`.
2. Search the project for what remains: `fetch(` in files that don't
   import it, `new WebSocket`, `EventSource`, `node:` and bare imports of
   those modules, and the dependencies that connect.
3. While testing by hand, call `watch()` from `underneath`: Node.js then
   warns of connections made around the package. It misses DNS lookups,
   datagrams, native addons and child processes.
4. On Node.js 25 or later,
   `node --permission --allow-addons --allow-fs-read=. app.js` makes
   Node.js refuse its own networking, while the package still works.

What behaves differently through Tor:

| Code                                                          | With the package                                                                                                |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| UDP to the internet, so QUIC, HTTP/3, WebRTC and DNS over UDP | Fails. `underneath/dgram` reaches only this machine and its network. Use a protocol over TCP.                   |
| `server.listen(port)` with no host                            | Listens on `localhost`. `0.0.0.0` and public addresses fail. Use an onion address to be reached from elsewhere. |
| `socket.end()` to signal the end of a request                 | The far end is not told. Use a length or a delimiter, then `destroy()`.                                         |
| `resolveMx`, `resolveTxt` and other records                   | Fail with `ENOTIMP`. Only addresses can be looked up.                                                           |
| `createConnection`, `lookup`, `localAddress` in options       | Refused or ignored. The session makes every connection.                                                         |
| `socket.localAddress`                                         | `undefined`.                                                                                                    |
| Bundling a server program into one file                       | Mark `underneath` as external: it loads a native addon.                                                         |

## Serve on an onion address

Clients reach it through Tor, with no open port or public address. Pass an
Express, Koa or other request handler to `createServer`; don't call the
framework's own `listen`:

```ts
import { Session } from 'underneath';
import { createServer } from 'underneath/http';

const session = new Session({ name: 'my-app' });
// The same label gives the same address on every run.
const key = await session.keepOnionKey('web');
const server = createServer({ session }, (request, response) => {
  response.end('hello\n');
});
server.on('error', (error) => console.error(error.message));
// Called once the address is published, which takes up to several minutes.
server.listen({ port: 80, onion: { key } }, () => {
  console.log(`http://${key.address}/`);
});
```

`request.socket.remoteAddress` is `undefined`: don't use it for access
control, rate limits or logs.

## Handle errors

Errors have a `code`, Node's own where one fits. `fetch` rejects with a
`TypeError` whose `cause` has the code:

```ts
export function explain(error: unknown): string {
  const { cause = error } = error as { cause?: unknown };
  switch ((cause as NodeJS.ErrnoException).code) {
    case 'ERR_UNDERNEATH_TOR_UNREACHABLE':
      return 'the Tor network cannot be reached';
    case 'ERR_UNDERNEATH_REFUSED':
      return "the session's options refuse this connection";
    case 'ERR_UNDERNEATH_LOCAL_NAME':
      return 'a local name, which is never sent to Tor';
    case 'ENOTFOUND':
      return 'no such host';
    case 'ECONNREFUSED':
      return 'the server or the exit relay refuses this address or port';
    default:
      return 'the connection failed';
  }
}
```

`ETIMEDOUT`, `UND_ERR_CONNECT_TIMEOUT`, `EHOSTUNREACH` and `ECONNRESET`
happen now and then through Tor. The session already tries other paths
before a connection fails; a few retries with a delay are reasonable
after that. `fetch` allows 10 seconds to connect once the session has
started; for slow servers, pass
`dispatcher: new Dispatcher({ session, connectTimeout: 60_000 })`.

To show the user how the connections fare, read `session.metrics()`, every
second if need be: `condition`, the bytes moved, how long connections take
to open, and more. The totals only grow, so a rate is the difference of two
readings. Don't open connections to measure with.

## Keep users apart

Connections may share a path through Tor. Where the program acts for
several users or identities, give each a scope of the session, passed as
`session`: `session.with({ isolation: 'alice' })`. Use
`session.with({ exit: { keep: true } })` for a site that expects one client
address during a login. Give code that must reach nothing but Tor, such as
one that fetches addresses users enter, `session.with({ strict: true })`.

## Test

Let the code under test take a `session`, and give it a `TestSession`,
which answers in memory with no network and no Tor:

```ts
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fetch } from 'underneath';
import { TestSession } from 'underneath/testing';

const api = createServer((request, response) => response.end('ok'));
const session = new TestSession({ routes: { 'api.example.com:80': api } });
const response = await fetch('http://api.example.com/', { session });
assert.equal(await response.text(), 'ok');
await session.close();
```

Don't let the test suite depend on the live Tor network.

## Find out more

Don't guess a name or an option. The installed package holds documentation
that matches its version:

- `node_modules/underneath/dist/*.d.ts` declares every item, with comments.
- `node_modules/underneath/docs/` is the guide, and
  `node_modules/underneath/examples/` holds complete programs.

The same documents online describe the latest development version:

| Question                                            | Read                                                                                                      |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| How does each module differ from Node's?            | [modules.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/modules.md)               |
| What do the defaults, `watch()` and the lock cover? | [protection.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/protection.md)         |
| How is a session configured?                        | [sessions.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/sessions.md#options)     |
| How does it connect where Tor is blocked?           | [reaching-tor.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/reaching-tor.md)     |
| What does an error code mean?                       | [errors.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/errors.md)                 |
| How do onion addresses and client keys work?        | [onion-services.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/onion-services.md) |
| How do Express, Fastify, Koa and Hono serve one?    | [frameworks.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/frameworks.md)         |
| How are faults and lookups tested?                  | [testing.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/testing.md)               |
| What does it not protect against?                   | [limitations.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/limitations.md)       |
