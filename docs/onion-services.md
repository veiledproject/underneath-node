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
run. The key is sealed into the session's state: for this user on this
machine, or for the session's `identity` wherever it runs. Without a secret
`identity`, whoever can read the user's files can open it and take the
address over, as [Limitations](limitations.md#on-the-machine) says.

| To                                  | Use                                              | The address lasts      |
| ----------------------------------- | ------------------------------------------------ | ---------------------- |
| Keep one address from run to run    | `session.keepOnionKey(label)`                    | as long as the state   |
| Use an address once                 | `onion.generateKey()`                            | as long as the process |
| Share a service folder with C Tor   | `onion.writeKey(key, dir)`, `onion.readKey(dir)` | as long as the folder  |
| Keep the key in a store of your own | `key.export()`, `onion.importKey(secret)`        | as long as the store   |

A key lost with the state cannot be recovered. For an address that must
outlast the machine, also keep a copy in a folder or a store.

| About a kept key                                                                     | What holds                                                                                                                       |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| What is kept                                                                         | the secret alone: give the clients and defences again on each `listen()`                                                         |
| Kept keys that cannot be opened, as after a new user name or with another `identity` | `keepOnionKey()` and `wipeOnionKey()` fail with `EIO`, and the file stays as it is; `purge()` deletes it                         |
| `wipeOnionKey(label)`                                                                | wipes the kept copy, and the address is lost for good; running servers go on, and a key already returned or exported still works |
| [`purge()`](sessions.md#deleting-what-is-kept)                                       | wipes every kept key with the state                                                                                              |

| Limit                                 | At most   | Beyond it                       |
| ------------------------------------- | --------- | ------------------------------- |
| Keys a session keeps                  | 64        | `EDQUOT`                        |
| Length of a label, which is not empty | 255 bytes | `ERR_INVALID_ARG_VALUE`         |
| Other onion addresses it listens on   | 1024      | `ERR_UNDERNEATH_INVALID_CONFIG` |
| Keys kept with `persist: false`       | none      | `ERR_UNDERNEATH_UNSUPPORTED`    |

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

| Way                                                         | Function                   | What it does                                                                                                                                    |
| ----------------------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| A service folder, as C Tor keeps one for `HiddenServiceDir` | `onion.writeKey(key, dir)` | makes the folder, which only the user may enter; on Windows it takes the permissions of the folder it is made in                                |
|                                                             | `onion.readKey(dir)`       | reads it, or one that C Tor wrote, with the clients of its `authorized_clients`                                                                 |
|                                                             | `onion.readKeyFile(file)`  | reads an `hs_ed25519_secret_key` file on its own                                                                                                |
| The application's own store, such as the system's keychain  | `key.export()`             | returns the 64-byte secret as a `Buffer`: clear it with `fill(0)` once it is stored                                                             |
|                                                             | `onion.importKey(secret)`  | makes the key from it, or from a 32-byte ed25519 seed, and clears the bytes it is given, whether or not a key is made: pass a copy to keep them |

```ts no-run
import { onion } from 'underneath';

// A service folder that C Tor wrote, or that `onion.writeKey()` made.
const key = onion.readKey('/var/lib/tor/my-service');
console.log(`serving on ${key.address}`);
```

If the folder has an `authorized_clients`, a server on the key admits
those clients alone, as [Client authorization](#client-authorization)
describes.

| `readKey` fails with                | When                                                      |
| ----------------------------------- | --------------------------------------------------------- |
| `ENOENT`                            | the folder does not exist                                 |
| The system's code, such as `EACCES` | it cannot be read                                         |
| `ERR_UNDERNEATH_INVALID_KEY`        | it holds no key it can use, or is not private to the user |

`writeKey` fails if the folder exists already, and removes what it wrote. A key on disk is only as
safe as the disk.

The functions that read and write key files are synchronous, as
`fs.readFileSync` is, those of
[client authorization](#client-authorization) included. Call them at start
rather than while serving.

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

How a server's address comes and goes:

| When                                                               | The server                                                      | The session                               |
| ------------------------------------------------------------------ | --------------------------------------------------------------- | ----------------------------------------- |
| The address is bound                                               | `address()` returns it, with the family `'onion'` and the port  |                                           |
| It is published, after seconds to several minutes: hand it out now | `'listening'`                                                   | `'reachable'`                             |
| Clients can probably no longer reach it                            | goes on listening                                               | `'unreachable'`, and usually keeps trying |
| They can again                                                     | goes on listening                                               | `'reachable'`                             |
| The Tor client gives it up before it was published                 | `'error'` with `ERR_UNDERNEATH_NOT_PUBLISHED`, and it is closed | `'unreachable'`                           |

A failed upload is tried again while the server waits. If an address was
given up, or stays unreachable while the session is online, close every
server on it and listen again.

Several servers can listen on one key, each on a port of its own. The
clients, the defences and the publication belong to the address, not to a
port: a server on another port must ask for the same ones, or it fails
with `ERR_INVALID_ARG_VALUE`, and `setClientAuth()` and `setPublished()`
on any of them change them for all.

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
connections, but no new client can find it.

| To                | Call                                         | What happens                                                                                                 |
| ----------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Start unpublished | `listen({ onion: { key, publish: false } })` | `'listening'` fires once the address is bound                                                                |
| Publish later     | `server.setPublished(true)`                  | the session's `'reachable'` tells of success, and an `'unreachable'` before it that the address was given up |
| Stop publishing   | `server.setPublished(false)`                 | the servers run on; a client that read the descriptor can reach them until it expires, within three hours    |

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

| Code                             | What happened                                             |
| -------------------------------- | --------------------------------------------------------- |
| `ERR_UNDERNEATH_ONION_NOT_FOUND` | the service is not published, or not running              |
| `ERR_UNDERNEATH_ONION_NO_ANSWER` | it is published, but does not answer                      |
| `ERR_UNDERNEATH_ONION_NEEDS_KEY` | it requires a client key, and the session has none for it |
| `ERR_UNDERNEATH_ONION_WRONG_KEY` | it does not accept the session's key                      |

If no answer comes within twenty seconds, the Tor client asks the service
again beside the first attempt, on circuits of its own, up to three times
in all, and uses the first connection made. An attempt can go on for many
minutes, so set a time limit of your own, such as
`signal: AbortSignal.timeout(120_000)`. An onion address has no IP
address, so a lookup of one fails.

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

| The address is                                                                                                                                                                                                              | It is not                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| an identifier of the client's circuit, in `100::/64`, the block reserved for discarding, neither loopback nor a local network. Some checks count it as private all the same: **grant no trust by address on such a server** | the client's address, or a way to reach the client                                |
| the same for every connection on one circuit, and unrelated between circuits                                                                                                                                                | a client's identity: one client can open many circuits, and so get many addresses |
| random, made when the client arrives, so nothing links it to another circuit or run                                                                                                                                         | a hint about the client                                                           |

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

| To                                   | Use                                                                                                                          |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Admit clients                        | `clientAuth`, with 1 to `onion.MAX_CLIENTS` (160) `ClientPublicKey`s                                                         |
| Admit those of a C Tor folder        | a key read with `onion.readKey()`, and no `clientAuth`                                                                       |
| Admit anyone                         | no `clientAuth`, and a key that carries no clients                                                                           |
| Replace the clients                  | `server.setClientAuth(clients)`: connections continue, and a new descriptor is published within a minute                     |
| Hide how many there are              | `clientPadding`, [below](#how-many-clients-an-address-shows)                                                                 |
| Read and write a public key as text  | `ClientPublicKey.from(text)` and `String(key)`: `descriptor:x25519:…`, which is no secret                                    |
| Read and write C Tor's `.auth` files | `onion.readClientPublicKeys(dir)`, or `onion.readClientPublicKey(file)` for one, and `onion.writeClientPublicKey(key, file)` |

An address that admits anyone can be limited with `setClientAuth()`, but
not opened again: an empty list fails with `ERR_OUT_OF_RANGE`. To open it,
close every server on the address and listen again without `clientAuth`, on
a key that carries no clients, such as `onion.importKey(key.export())`.

On the client's side:

| To                                           | Use                                                                                          | How long it holds                                            |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Give the session a key                       | the option `clientKeys`, or `session.addClientKey(key)`                                      | until `session.removeClientKey(address)`; in memory only     |
| Use a key for some connections alone         | `session.with({ clientKey: key })`                                                           | the Tor client holds it only while such a connection is made |
| Keep a key in a store of your own            | `key.export()`, `onion.importClientKey(address, secret)`, which clears the bytes it is given |                                                              |
| Read and write C Tor's `.auth_private` files | `onion.readClientKeys(dir)`, `onion.readClientKey(file)`, `onion.writeClientKey(key, file)`  |                                                              |

| Code                              | What happened                                                                                 |
| --------------------------------- | --------------------------------------------------------------------------------------------- |
| `ERR_UNDERNEATH_ONION_NEEDS_KEY`  | the service requires a key, and the session has none for it                                   |
| `ERR_UNDERNEATH_ONION_WRONG_KEY`  | the service does not accept the key                                                           |
| `ERR_UNDERNEATH_ONION_KEY_IN_USE` | the session or a scope is using another key for the service: the client holds one per service |
| `ERR_UNDERNEATH_INVALID_CONFIG`   | the session holds 1024 client keys, the most it can                                           |

After a key is removed, or a scope's connection is made, the Tor client
may keep the service's descriptor, which it read with the key, until the
descriptor expires. A scope keeps its own copy of the key until it is
closed and no longer referenced.

### How many clients an address shows

The descriptor lists one entry for each client the address admits. Anyone
who fetches it can count the entries, though not read them, so it is
padded with entries that look the same and that nobody holds a key for:

| `clientPadding`                    | The descriptor lists                                     |
| ---------------------------------- | -------------------------------------------------------- |
| Not given                          | the clients, padded to the next multiple of 16           |
| `n`, from 0 to `onion.MAX_CLIENTS` | `n` entries, or one for each client where there are more |
| `0`                                | the clients alone                                        |

Choose an `n` at least as large as the clients may grow. It stays while
`setClientAuth()` replaces the clients, and every server on one address
must ask for the same. An address that admits anyone lists no entries.

The clients an address admits decide who can find it, not who may use
it: a client whose key is removed may still reach the address for a while
from what it read before. An application that must turn a client away
checks who is at the other end in its own protocol.

## Defences against floods

Each onion address has introduction points, relays where clients first
ask for it. Two options of `onion` limit what reaches the service:

| Option                                   | What it does                                                                                                          | Default                    |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `introductionRate: { perSecond, burst }` | the introduction points pass on at most `perSecond` clients a second, in bursts of at most `burst`, and drop the rest | the Tor network's own rate |
| `introductionPoints`                     | how many the address keeps, from 3 to 20: more spread a flood, and cost more circuits                                 | 3                          |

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
