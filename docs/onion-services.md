# Onion services

A server can listen on an onion address. Clients reach it through Tor,
and the server needs no public address, no open port and no port
forwarding. Neither side learns where the other runs.

## Keys

An onion address is the public half of a key, and whoever holds the key
owns the address. A service whose address must stay the same from run to
run lets its session keep the key:

```ts
import { Session } from 'underneath';

const session = new Session({ name: 'my-service' });
const key = await session.keepOnionKey('web');
console.log(key.address); // the same '….onion' on every run
```

`keepOnionKey(label)` makes a new key, and so a new address, the first
time it is called with a label, and returns the same key on every later
run. The key is sealed into the session's state, as the state is: for
this user on this machine, or for the session's `identity` wherever it
runs. A session keeps up to 64 keys, each under a label of its own;
another fails with `EDQUOT`. A session with `persist: false`, which keeps
nothing, fails with `ERR_UNDERNEATH_UNSUPPORTED`. Apart from the keys it
keeps, a session listens on at most 1024 onion addresses; another fails
with `ERR_UNDERNEATH_INVALID_CONFIG`.

- Only the secret is kept, not the clients the address admits or its
  defences: give those again on each `listen()`.
- `wipeOnionKey(label)` wipes the key, and its address is lost for good.
  It wipes the kept copy alone: servers already listening on the key go
  on until they are closed, and a key already returned, or a secret
  exported from it, still works.
  [`purge()`](sessions.md#deleting-what-is-kept) wipes every kept key
  with the state.
- A key lost with the state cannot be recovered. For an address that
  must outlast the machine, also keep a copy of the key somewhere safe,
  in one of the ways below.

`onion.generateKey()` makes a key that nothing keeps, for an address
that lasts as long as the process:

```ts
import { onion } from 'underneath';

const key = onion.generateKey();
console.log(key.address); // '….onion', 56 characters before the dot
console.log(key); // OnionKey { address: '….onion' }
```

A key's secret stays inside the native addon. It is never a string, and
never shows in a log, an error, `util.inspect` or `JSON.stringify`, which
show the address alone. It leaves the addon only when the application
asks, in one of two ways:

- **A service folder**, as C Tor keeps one for `HiddenServiceDir`.
  `onion.writeKey(key, dir)` makes the folder, which only the user may
  enter (on Windows, it takes the permissions of the folder it is made
  in), and `onion.readKey(dir)` reads it again. A folder written by C
  Tor works the same way, so a service can move between C Tor and this
  package with its address. `onion.readKeyFile(file)` reads the folder's
  `hs_ed25519_secret_key` on its own, for a key kept apart from its
  folder.
- **The application's own store**, such as the system's keychain.
  `key.export()` returns the 64-byte secret as a `Buffer`, and
  `onion.importKey(secret)` makes the key again from it, or from a
  32-byte ed25519 seed. It clears the bytes it is given as soon as it
  takes them, whether or not a key is made: pass a copy to keep them,
  such as to try again. The exported
  `Buffer` is a copy the key no longer looks after: clear it with
  `fill(0)` once it is stored.

```ts no-run
import { onion } from 'underneath';

// A service folder that C Tor wrote, or that `onion.writeKey()` made.
const key = onion.readKey('/var/lib/tor/my-service');
console.log(`serving on ${key.address}`);
```

`readKey` also reads the clients that the folder's `authorized_clients`
admits, if it has one, and a server on the key then admits them alone,
as [Client authorization](#client-authorization) describes. It fails
with `ENOENT` if the folder does not exist, with the system's code, such
as `EACCES`, if it cannot be read, and with `ERR_UNDERNEATH_INVALID_KEY`
if the folder holds no key it can use or is not private to the user.
`writeKey` fails if the folder exists already; what it wrote is removed.
A key on disk is only as safe as the disk.

The functions that read and write key files are synchronous, as
`fs.readFileSync` is: `readKey`, `readKeyFile` and `writeKey`, and for
[client authorization](#client-authorization) `readClientKey`,
`readClientKeys`, `writeClientKey`, `readClientPublicKey`,
`readClientPublicKeys` and `writeClientPublicKey`. They block the event
loop while the disk answers, so call them at start rather than while
serving.

## Listening

`listen()` takes the key in its `onion` option, with the port clients
connect to:

```ts
import { Session } from 'underneath';
import { createServer } from 'underneath/net';

const session = new Session({ name: 'my-service' });
const key = await session.keepOnionKey('web');
const server = createServer({ session }, (socket) => {
  socket.end('hello from an onion service\n');
});
server.on('error', (error) => console.error(error.message));

server.listen({ port: 80, onion: { key } }, () => {
  console.log(`reachable at ${key.address}`);
});
```

- `server.address()` returns the onion address, with the family
  `'onion'` and the port, as soon as the address is bound, before it is
  published.
- `'listening'` fires once the address is published on the Tor network,
  which takes from seconds to several minutes. Hand the address out
  then. The session emits `'reachable'` with the address at the same time.
- A failed upload is tried again while the server waits. If the Tor client
  gives the address up instead, the session emits `'unreachable'`, and
  the server emits `'error'` with `ERR_UNDERNEATH_NOT_PUBLISHED` and is
  closed. To try again, close every other server on the address, then call
  `listen()` again.
- After `'listening'`, the session emits `'unreachable'` when clients can
  probably no longer reach the address, and `'reachable'` when they can
  again. The server goes on listening, and the session usually keeps
  trying. If the address stays unreachable while the session is online,
  close every server on it and listen again.
- A server that listens with `publish: false` and publishes later with
  `setPublished(true)` learns the outcome from those two events alone. An
  `'unreachable'` before the first `'reachable'` means that the address
  was given up.
- Several servers can listen on one key, each on a port of its own. The
  clients, the defences and the publication belong to the address, not to
  a port: a server on another port of an address already running must
  ask for the same ones, or it fails with `ERR_INVALID_ARG_VALUE`, and
  `setClientAuth()` and `setPublished()` on any of them change them for
  all.

The servers of `underneath/http`, `https`, `http2` and `tls` listen the
same way, since they take their connections from a listener of this
package:

```ts
import { onion } from 'underneath';
import { createServer } from 'underneath/http';

const key = onion.generateKey();
const server = createServer((req, res) => {
  res.end('hello\n');
});
server.listen({ port: 80, onion: { key } });
server.on('listening', () => console.log(`http://${key.address}/`));
```

An address can also run without being published: its servers accept
connections, but no new client can find it. `onion: { key, publish: false }`
starts it so, and `'listening'` then fires once it is bound;
`server.setPublished(true)` publishes it later, and `false` stops
publishing it while it keeps running. A descriptor already published
cannot be withdrawn: a client that read it can still reach the address
until it expires, within three hours.

`onion.isOnionAddress(host)` says, offline, whether a host is a valid
onion address or a name under one, and `onion.addressOf(publicKey)` makes
the address of a 32-byte ed25519 public key.

An onion address authenticates the service by itself: whoever reaches
it reaches the holder of its key, and the connection is encrypted end to
end by Tor. Plain HTTP on an onion address is therefore common. HTTPS
there needs a certificate for the `.onion` name, which few certificate
authorities issue.

## Connecting to an onion address

A client connects by name, as to any other host. Here a program reaches
its own service, once it is published:

```ts
import { once } from 'node:events';
import { fetch, onion } from 'underneath';
import { createServer } from 'underneath/http';

const key = onion.generateKey();
const server = createServer((req, res) => res.end('hello\n'));
server.listen({ port: 80, onion: { key } });
await once(server, 'listening');

const response = await fetch(`http://${key.address}/`);
console.log(await response.text()); // 'hello'
```

An onion address is never looked up, since it has no IP address, and a
lookup of one fails. A connection fails with
`ERR_UNDERNEATH_ONION_NOT_FOUND` if the service is not published or not
running, and with `ERR_UNDERNEATH_ONION_NO_ANSWER` if it is published but
does not answer. If no answer comes within twenty seconds, the Tor client
asks the service again beside the first attempt, on circuits of its own,
up to three times in all, and uses the first connection made. The first
attempt can go on for many minutes, so set a time limit of your own, such
as `signal: AbortSignal.timeout(120_000)`.

## Clients' addresses

A client of an onion service is anonymous, and has no address. On an
accepted socket, `remoteAddress` is `undefined`, which is the true value.
Code that keys on the address breaks without one: a rate limiter
refuses or merges the requests, and logs and sessions lose their key.
The first time code reads `remoteAddress` on such a socket, the package
emits one process warning, `UNDERNEATH_NO_CLIENT_ADDRESS`, which names
the option below.

`clientAddresses: 'circuit'` gives each client's socket an address of
its circuit instead:

```ts
import { onion } from 'underneath';
import { createServer } from 'underneath/net';

const key = onion.generateKey();
const server = createServer((socket) => {
  console.log(socket.remoteAddress, socket.remoteFamily); // '100::…', 'IPv6'
  socket.end();
});
server.listen({ port: 80, onion: { key, clientAddresses: 'circuit' } });
```

What the address is:

- an identifier of the client's circuit through the Tor network, written
  as an IPv6 address in `100::/64`, the block reserved for discarding,
  never one that code trusts as local;
- the same for every connection on one circuit, and unrelated between
  circuits;
- derived with a key of the run, so it cannot be linked across restarts,
  and reveals nothing about the client.

What it is not:

- not the client's address, and not a way to reach the client;
- not a client's identity: one client can open many circuits, and so get
  many addresses, as a client of a web server can come from many
  addresses.

It lets rate limiters, logs and sessions work per circuit. A rate
limiter that groups IPv6 addresses by prefix must compare whole
addresses, since every circuit address shares its first 64 bits, as
[Onion services with web frameworks](frameworks.md#rate-limiting) shows.
It is off by default, since an access log would then record a pseudonym
that links one visitor's requests, which the operator should choose to
keep.

## Client authorization

An onion address can admit only the clients it names. Only they can read
its descriptor, so only they can find it; to anyone else it does not
exist.

The service makes a key for each client, admits the key's public half,
and hands the key to the client:

```ts
import { onion, Session } from 'underneath';
import { connect, createServer } from 'underneath/net';

const service = onion.generateKey();
const alice = onion.generateClientKey(service.address);

// Alice's session holds her key. To keep the example short, the same
// session serves the address; the service and its clients are usually
// separate programs.
const session = new Session({ name: 'alice', clientKeys: [alice] });

// The service admits Alice's public key.
const server = createServer({ session }, (socket) => socket.end('welcome\n'));
server.listen({ port: 80, onion: { key: service, clientAuth: [alice.publicKey] } });
server.on('listening', () => {
  connect({ host: service.address, port: 80, session }).pipe(process.stdout);
});
```

On the service's side:

- `clientAuth` takes 1 to `onion.MAX_CLIENTS` (160) `ClientPublicKey`s,
  and the address admits those alone. Without it, the address admits the
  clients the key came with: those of the service folder's
  `authorized_clients`, for a key that `onion.readKey()` read from one,
  and otherwise any client.
- `server.setClientAuth(clients)` replaces them while the server keeps
  listening: its connections continue, and a new descriptor, which only
  the new clients can read, is published within a minute. An address
  that admits any client can be limited to named ones this way, but not
  opened again to any: for that, close every server on the address and
  listen again without `clientAuth`, on a key that carries no clients,
  such as `onion.importKey(key.export())`. A key that `readKey()` read
  with an `authorized_clients` folder admits those clients again, and an
  empty `clientAuth` fails with `ERR_OUT_OF_RANGE`.
- The descriptor lists one entry for each client the address admits,
  which anyone who fetches it can count, though not read. By default the
  entries are padded with entries for keys nobody holds, which look the
  same as a real client's, to the next multiple of 16, so the descriptor
  shows only roughly how many clients there are. `clientPadding: n`, from
  0 to `onion.MAX_CLIENTS`, replaces that rounding: the descriptor lists
  `n` entries, or one for each client where there are more, so `0` lists
  the clients alone. Choose `n` at least as large as the clients may grow
  for their number to stay hidden. It stays while `setClientAuth()`
  replaces the clients, and every server on one address must ask for the
  same. An address that admits any client lists no entries.
- A `ClientPublicKey` is not a secret. Its text, `descriptor:x25519:…`,
  is what a client hands the operator: `ClientPublicKey.from(text)` reads
  it, and `String(key)` writes it. `onion.readClientPublicKeys(dir)` reads
  the `.auth` files of a C Tor service's `authorized_clients` folder, and
  `onion.writeClientPublicKey(key, file)` writes one.

On the client's side:

- The session's `clientKeys` option, or `session.addClientKey(key)`, gives
  it the key for one service; `session.removeClientKey(address)` takes it
  away. Keys are held in memory only.
- `session.with({ clientKey: key })` makes a scope whose connections to
  that service use the key, and no other connections. The Tor client
  holds the key only while such a connection is being made, and lets go
  of it once the last of them has been made, so there is nothing to
  remove later. The scope keeps its own copy of the key, for its later
  connections and its scopes, until it is closed and no longer
  referenced; and as after `removeClientKey()`, the client may keep the
  service's descriptor, which it read with the key, until the descriptor
  expires. The client holds one key per service: while the session or
  another scope uses another key for the same service, a connection
  fails with `ERR_UNDERNEATH_ONION_KEY_IN_USE`, and `addClientKey()`
  fails with it while a scope holds another key for the service.
- `key.export()` and `onion.importClientKey(address, secret)` move a
  `ClientKey` to and from the application's own store.
  `importClientKey` clears the bytes it is given as soon as it takes
  them, whether or not a key is made: pass a copy to keep them.
  `onion.readClientKeys(dir)` reads the `.auth_private` files of a C Tor
  `ClientOnionAuthDir`, `onion.readClientKey(file)` one of them, and
  `onion.writeClientKey(key, file)` writes one.
- A connection fails with `ERR_UNDERNEATH_ONION_NEEDS_KEY` if the service
  requires a key and the session has none for it, and with
  `ERR_UNDERNEATH_ONION_WRONG_KEY` if the service does not accept it.
  A session holds at most 1024 client keys, one per service; a key for
  another service after that fails with `ERR_UNDERNEATH_INVALID_CONFIG`.

The clients an address admits decide who can find it, not who may use
it: a client whose key is removed may still reach the address for a while
from what it read before. An application that must turn a client away
checks who is at the other end in its own protocol.

## Defences against floods

Each onion address has introduction points, relays where clients first
ask for it. Two options of `onion` limit what reaches the service:

- `introductionRate: { perSecond, burst }` asks the introduction points
  to pass on at most `perSecond` clients a second, in bursts of at most
  `burst`, and to drop the rest before they reach this machine. By
  default, the Tor network sets the rate.
- `introductionPoints`, from 3 to 20, is how many introduction points the
  address keeps. More spread a flood, but cost more circuits. The default
  is 3.

The package offers no proof of work, the third defence of onion
services: see [Limitations](limitations.md).

```ts
import { onion } from 'underneath';
import { createServer } from 'underneath/http';

const key = onion.generateKey();
const server = createServer((req, res) => res.end('ok'));
server.listen({
  port: 80,
  onion: { key, introductionRate: { perSecond: 25, burst: 200 }, introductionPoints: 6 },
});
```
