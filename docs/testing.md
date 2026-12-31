# Testing

Tor is the dependency an application's tests cannot have: CI usually has
no network, joining the Tor network takes seconds, circuits are slow and
vary, and the failures an application must handle cannot be produced on
demand. `underneath/testing` provides a session that runs every
connection in memory instead. It comes with the package, and is loaded
only when a test imports it.

| To                                               | Read                                                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------- |
| Run code against a server in the test            | [TestSession](#testsession), [Routes](#routes)                            |
| Answer a lookup                                  | [Lookups](#lookups)                                                       |
| Make a connection fail, stall or break           | [Faults](#faults)                                                         |
| Send the session's events and metrics            | [Events](#events), [Metrics](#metrics)                                    |
| Test onion services or datagrams                 | [Onion services](#onion-services), [Datagrams](#datagrams)                |
| Test code that uses Node's own `fetch`           | [Plain fetch and http.get](#plain-fetch-and-httpget)                      |
| Know what a passing test does not show           | [What a test session does not model](#what-a-test-session-does-not-model) |
| Combine it with nock, `MockAgent` or fake timers | [With other tools](#with-other-tools)                                     |

## TestSession

A `TestSession` is a `Session`, with the same interface, so code under
test takes it wherever it takes a session: the `session` option of `net`,
`dgram`, `tls`, `http`, `https`, `http2`, `dns` and `fetch`, a `Dispatcher`, an
`Agent`, or `useForDefaults()`. Those modules then run unchanged against
handlers in the test, with the same `Socket`, the same events in the same
order, and the same errors as through Tor.

It never loads the native addon for its connections, never starts Tor and
never opens a socket. It reaches only the handlers given to it, so it
cannot send anything anywhere, through Tor or around it.

```ts
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fetch, type Session } from 'underneath';
import { TestSession } from 'underneath/testing';

// The code under test takes a session, as it would take an agent.
async function latestVersion(session: Session): Promise<string> {
  const response = await fetch('http://api.example.com/version', { session });
  const { version } = (await response.json()) as { version: string };
  return version;
}

test('reads the latest version', async () => {
  const api = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ version: '1.2.3' }));
  });
  await using session = new TestSession({ routes: { 'api.example.com:80': api } });
  assert.equal(await latestVersion(session), '1.2.3');
});
```

## Routes

`routes` maps where a connection goes to what handles it:

| Key                                                                      | Takes                                                                                     |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `'api.example.com:80'`                                                   | a host at a port                                                                          |
| `'[::1]:80'`                                                             | an IPv6 address at a port                                                                 |
| `'….onion:80'`                                                           | a valid onion address at a port, and its subdomains                                       |
| `'/run/app.sock'`, `'./app.sock'`, `'../app.sock'`, `'\\\\.\\pipe\\app'` | a Unix socket or named pipe, matched as the file it names; on Windows, a local pipe alone |
| `'*:443'`                                                                | every host at port 443 that has no route of its own                                       |
| `'*'`                                                                    | every host at any port that has no route of its own                                       |

A route with `*` also takes an address that a server of the session listens
on.

A handler is either:

- a function, given the server's end of each connection as a `Socket`; or
- a server whose `'connection'` event gets it: `net.Server`,
  `http.Server`, `https.Server`, `tls.Server`, an HTTP/2 server, or a
  server of this package. A server of Node's own never listens for this:
  it only gets the connections, so it needs no port and no `listen()`.

The handler gets the connection as the client opens it. A route for a
client that speaks TLS, such as `fetch` of an `https:` URL, needs a
handler that speaks TLS too, such as an `https.Server` with a test
certificate that the client trusts.

```ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fetch } from 'underneath';
import { connect } from 'underneath/net';
import { TestSession } from 'underneath/testing';

const session = new TestSession({
  routes: {
    'api.example.com:80': createServer((req, res) => res.end(`api ${req.url}`)),
    'echo.example.com:7': (socket) => socket.pipe(socket),
    '*:80': createServer((req, res) => res.end('any other web server')),
  },
});

const response = await fetch('http://api.example.com/users', { session });
assert.equal(await response.text(), 'api /users');

const socket = connect({ host: 'echo.example.com', port: 7, session });
socket.write('hello');
const [echoed] = await once(socket, 'data');
assert.equal(String(echoed), 'hello');
socket.destroy();
await session.close();
```

The test session ends streams as Tor does. A client's `end()` through
Tor tells the far end nothing, so the echo above is read and the socket
destroyed, rather than ended and read to its end, which would wait for
ever, in a test as in production. A route's server that ends its
connection ends the stream for the client, as a server out on the
internet does at the exit relay.

`session.route(target, handler)` adds or replaces a route while the test
runs, and `session.route(target, null)` removes it.

A connection with no route fails as a real one would:

| To                                                                                               | Fails with                                                                     |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| An address, or a name the session knows, with no route there                                     | `ECONNREFUSED`                                                                 |
| A name nothing in the session knows                                                              | `ENOTFOUND`                                                                    |
| A name of local form, such as `db.internal` or `myhost`, with no address in `lookups` or `hosts` | `ERR_UNDERNEATH_LOCAL_NAME`, as in a real session, even where a route names it |
| A Unix socket or named pipe that nothing serves                                                  | `ENOENT`                                                                       |
| An onion address that nothing serves                                                             | `ERR_UNDERNEATH_ONION_NOT_FOUND`                                               |

## Lookups

`lookups` gives the addresses each name has. What an entry stands for
depends on its name and addresses:

| Entry                                                                      | Stands for                                                                                                   | A connection by the name goes                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| A name of local form, such as `db.internal`, or one with a private address | the hosts file                                                                                               | to its addresses, a private one directly, through the gate               |
| Any other name, and `'*'`, for every other name but an onion address       | the exit relay's answer, given once the session has joined the Tor network and without its private addresses | through Tor by name, to the route of the name or of one of its addresses |

`localhost` needs no entry. The option `hosts` and `session.setHost()` come
first, as in a real session, and `deleteHost()` leaves the entries of
`lookups`. A scope with `hostsFile: false` does not read those that stand
for the hosts file.

```ts
import assert from 'node:assert/strict';
import { lookup } from 'underneath/dns/promises';
import { TestSession } from 'underneath/testing';

const session = new TestSession({
  lookups: { 'api.example.com': ['192.0.2.10', '2001:db8::10'] },
});
assert.deepEqual(await lookup('api.example.com', { session, all: true }), [
  { address: '192.0.2.10', family: 4 },
  { address: '2001:db8::10', family: 6 },
]);
```

The gate's rules apply as in a real session: a connection to a private
address emits `'exposure'`, and `strict` or `refuse` refuse it with
`ERR_UNDERNEATH_REFUSED`.

## Faults

The failures an application must handle can be produced on demand.
`failNext(fault)` fails the next connection or lookup; `failRoute(target,
fault)` fails every connection to a target until it is called again with
`null`. A target there may also be a host alone, which covers every port
of the host and its lookups. The wildcards `'*'` and `'*:80'` are refused:
name each host.

| Fault                            | What the client sees                                                   |
| -------------------------------- | ---------------------------------------------------------------------- |
| `{ kind: 'refused' }`            | `ECONNREFUSED`                                                         |
| `{ kind: 'notFound' }`           | `ENOTFOUND`                                                            |
| `{ kind: 'timeout', after? }`    | `ETIMEDOUT`, after `after` milliseconds                                |
| `{ kind: 'reset', afterBytes? }` | `ECONNRESET` on a read, after `afterBytes` bytes                       |
| `{ kind: 'torUnreachable' }`     | `ERR_UNDERNEATH_TOR_UNREACHABLE`                                       |
| `{ kind: 'wayChanged' }`         | `ERR_UNDERNEATH_WAY_CHANGED`; the same call made again goes ahead      |
| `{ kind: 'gate', exposure }`     | `ERR_UNDERNEATH_REFUSED`, with `exposure`                              |
| `{ kind: 'latency', ms }`        | no failure: the connection or lookup goes ahead `ms` milliseconds late |

A lookup ignores `refused` and `reset`, which wait for the next
connection.

`session.reconnect()` fails every connection through Tor with
`ECONNRESET`, as a real session's fail when the Tor client replaces its
connections to relays. After `failNext({ kind: 'torUnreachable' })` the
call itself fails, and the connections go on.

```ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'underneath/net';
import { TestSession } from 'underneath/testing';

const session = new TestSession({ routes: { 'api.example.com:80': (socket) => socket.end() } });

session.failNext({ kind: 'refused' });
const refused = connect({ host: 'api.example.com', port: 80, session });
const [error] = (await once(refused, 'error')) as [NodeJS.ErrnoException];
assert.equal(error.code, 'ECONNREFUSED');

session.failRoute('api.example.com', { kind: 'reset' });
const reset = connect({ host: 'api.example.com', port: 80, session });
const [failure] = (await once(reset, 'error')) as [NodeJS.ErrnoException];
assert.equal(failure.code, 'ECONNRESET');
session.failRoute('api.example.com', null);
await session.close();
```

`bootstrap` sets how joining the Tor network goes:

| `bootstrap`                              | What happens                                                                                                                                                     |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ delay: 500 }`                         | each way the session tries takes 500 milliseconds                                                                                                                |
| `{ fails: true }`                        | `ready()` and every connection through Tor fail with `ERR_UNDERNEATH_TOR_UNREACHABLE`                                                                            |
| `{ notReached: { relays: 'filtered' } }` | the ways named do not work, each for its reason, and the session tries the next; `noNetwork` ends the start at once, and `clockSkewed` skips the fetched bridges |

A test session takes `reach`, `setReach()` and `bridges` as a real one does,
and goes through its ways in the same order. It connects to no bridge and
asks nobody for any: the test says what the answers are. It checks the form of
a bridge line, not what a transport needs: a line without its `cert`, or of a
transport that takes a program, passes here and fails in a real session.

| Option           | What it sets                                                                              | Default        |
| ---------------- | ----------------------------------------------------------------------------------------- | -------------- |
| `fetchedBridges` | the lines `fetchBridges()` returns and an automatic session finds, or a `reason` for none | an empty array |
| `failingBridges` | the lines `checkBridge()` fails for, each with its `stage`; any other works               | none           |

```ts
import assert from 'node:assert/strict';
import { TestSession } from 'underneath/testing';

const line = 'obfs4 192.0.2.3:443 0123456789ABCDEF0123456789ABCDEF01234567 cert=… iat-mode=0';
const session = new TestSession({
  reach: 'automatic',
  bootstrap: { notReached: { relays: 'filtered' } },
  fetchedBridges: [line],
});
await session.ready();
assert.equal(session.way, 'fetched');
await session.close();
```

## Events

A test session emits `'starting'`, `'trying'` and `'ready'` when something first
needs Tor, as a real one does, and so does the scope whose call started
it. `trigger(event, ...args)` makes it emit any event of a session, with
the arguments a session gives it, such as
`trigger('ready', { fromKeptState: false, took: 0 })`, on a later turn of
the event loop:

```ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { TestSession } from 'underneath/testing';

const session = new TestSession();
const offline = once(session, 'offline');
session.trigger('offline', { reason: 'noNetwork' });
assert.deepEqual(await offline, [{ reason: 'noNetwork' }]);
```

## Metrics

`metrics()` of a test session gives its condition, which follows
`trigger()` and `suspend()`, and counts its connections through Tor.
`setMetrics()` sets any figure, such as those of relays, circuits and
bytes, which a test session does not have:

```ts
import assert from 'node:assert/strict';
import { TestSession } from 'underneath/testing';

const session = new TestSession();
session.setMetrics({ condition: 'stalled', bytesReceived: 4096 });
assert.equal(session.metrics().condition, 'stalled');
session.setMetrics({}); // its own figures again
assert.equal(session.metrics().condition, 'notStarted');
```

## Onion services

`listen({ onion: { key } })` on a test session listens on the key's
address, and other code in the same test session connects to it. A test
session keeps onion keys in memory for the process, by its name, so
`keepOnionKey()` gives a later test session of the same name the same
key, as a later run of a real session would.
`'listening'` fires as it would once the address is published, and the
session emits `'reachable'`. `clientAddresses: 'circuit'` gives each
client a circuit address in `100::/64`, and client authorization admits
and refuses clients as it does through Tor: the session's `clientKeys`
option, `addClientKey()` and a scope's `clientKey` give the keys.

```ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fetch, onion } from 'underneath';
import { createServer } from 'underneath/http';
import { TestSession } from 'underneath/testing';

const key = onion.generateKey();
await using session = new TestSession();
const server = createServer({ session }, (req, res) => res.end('hidden'));
server.listen({ port: 80, onion: { key } });
await once(server, 'listening');

const response = await fetch(`http://${key.address}/`, { session });
assert.equal(await response.text(), 'hidden');
server.close();
```

## Datagrams

`underneath/dgram` runs in memory too. A datagram goes to the socket of
the same test session that is bound at its destination, and is dropped,
as UDP drops it, if none is. A socket may bind any private address, so a
test stands up a machine of the local network by binding a socket at its
address; routes are for connections, not datagrams. The gate admits and
refuses each destination, and reports hosts as a real session does: a
socket remembers the last 256 hosts it reported, and after a first burst
reports at most one new host a second. A socket bound by its first
`send` or `connect` takes the loopback address of its family, whatever
the destination, where a real session takes the address that reaches
it.

```ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createSocket } from 'underneath/dgram';
import { TestSession } from 'underneath/testing';

await using session = new TestSession();
const printer = createSocket({ type: 'udp4', session });
printer.bind(9100, '192.168.1.20');
await once(printer, 'listening');

createSocket({ type: 'udp4', session }).send('page', 9100, '192.168.1.20');
const [msg] = await once(printer, 'message');
assert.equal(String(msg), 'page');
printer.close();
```

## Plain fetch and http.get

Code that uses Node's own defaults, the global `fetch` or `http.get`
without an agent, is tested through `useForDefaults({ session })`:

```ts
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, test } from 'node:test';
import { restoreDefaults, useForDefaults } from 'underneath';
import { TestSession } from 'underneath/testing';

const session = new TestSession({
  routes: { 'api.example.com:80': createServer((req, res) => res.end('ok')) },
});
useForDefaults({ session });
after(() => {
  restoreDefaults();
});

test('the global fetch', async () => {
  const response = await fetch('http://api.example.com/');
  assert.equal(await response.text(), 'ok');
});
```

## What a test session does not model

- **The addon for keys.** Connections, listeners, lookups and events need
  no native addon, but making an onion key does: `keepOnionKey()` for a
  label not yet kept, and the keys of the `onion` module, load the addon
  of the platform, as in a real session.
- **Sessions of one name.** Two test sessions of one name share only the
  onion keys kept by `keepOnionKey()`. Each has its own routes, lookups,
  listeners and client, where real sessions of one name in one process
  share one client, and options that conflict fail.
- **Onion services on the network.** A service is found the moment it
  listens, and a change to the clients it admits applies to the next
  connection: there is no descriptor to publish, cache or fetch, and no
  introduction defence.
- **Circuits.** Each isolation has its own circuit, each connection of a
  `fresh` scope one of its own, and `renewCircuits()` gives later
  connections new ones, which an onion server sees at a new address;
  nothing models relays, so no test can show which exit a connection
  used. A connection `beside` another through Tor goes to the route of
  its address, as every exit relay of a test session reaches every
  route, and none is refused.
- **The machine's own addresses.** A listener or a datagram socket binds
  any private address, as if the machine had it, where a real session
  fails with `EADDRNOTAVAIL`, so a test can stand up a machine of the
  local network. A direct connection to a private address where nothing
  listens fails with `ECONNREFUSED`, whatever the network would answer.
- **The other options of a session.** `TestSession` takes the options that
  this page and its declarations name. In JavaScript, any other option of a
  real session, such as `requireLock`, is ignored without an error, so a test
  cannot show what it does.
- **Named pipes.** `admit` is taken on Windows and admits every client,
  and `socket.clientAccount` is `undefined`.

## In production by mistake

A test session reaches only the handlers given to it, so used in
production by mistake it makes no connection at all. Created while
`NODE_ENV` is `production`, it emits one process warning with the code
`UNDERNEATH_TEST_SESSION`.

## With other tools

**undici's `MockAgent`** replaces the dispatcher, so a request never
reaches a session at all. It suits code whose interest is the HTTP
exchange, not the connection:

```ts
import { MockAgent } from 'undici';
import { fetch } from 'underneath';

const agent = new MockAgent();
agent.disableNetConnect();
agent.get('https://api.example.com').intercept({ path: '/status' }).reply(200, { ok: true });

const response = await fetch('https://api.example.com/status', { dispatcher: agent });
console.log(await response.json()); // { ok: true }
```

A `TestSession` instead tests what goes on underneath the HTTP exchange:
TLS, timeouts, resets, refusals by the gate, and onion services.

**`node:test`'s mocks and fake timers** work with the package's sockets,
whose idle timeout uses `setTimeout`:

```ts
import { once } from 'node:events';
import { mock, test } from 'node:test';
import { connect } from 'underneath/net';
import { TestSession } from 'underneath/testing';

test('gives up on a silent server', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  await using session = new TestSession({ routes: { 'quiet.example.com:7000': () => {} } });
  const socket = connect({ host: 'quiet.example.com', port: 7000, session, timeout: 30_000 });
  await once(socket, 'connect');
  const timedOut = once(socket, 'timeout');
  mock.timers.tick(30_000);
  await timedOut;
  socket.destroy();
  mock.timers.reset();
});
```

**nock, and other tools that intercept requests,** answer a request
before any connection is made. nock hooks Node's own HTTP client, which
the package's `http` and `https` use over their own connections, so a
request nock matches gets nock's reply without reaching the session at
all, and a passing test shows nothing of what goes on underneath. The
package's `fetch` uses Node's own `fetch` as it was when the package
loaded: a tool that replaces `globalThis.fetch` before the package is
imported answers it too, and one that replaces it later does not. Neither sees a connection of `underneath/net`
or `underneath/tls`, which never use Node's sockets. A route with an
`http.Server` tests the same exchange through the session, with the
events and errors the code meets through Tor; route handlers that count
what they receive show that a request reached them.
