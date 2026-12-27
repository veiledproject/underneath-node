# Sessions

A session is the Tor client that every connection made through it uses,
with the rules for what may go around it. The module functions that
connect, listen or look up take a `session` option, and a call that names
none uses `defaultSession`; a DNS `Resolver` takes it when it is made, and
uses it for every lookup.

```ts
import { Session } from 'underneath';
import { connect } from 'underneath/net';

const session = new Session({ name: 'my-app' });
const socket = connect({ host: 'example.com', port: 80, session });
socket.on('connect', () => socket.destroy());
```

Creating a session does nothing yet. It opens on first use, and connects
to the Tor network when a connection first needs it. `ready()` connects
ahead of time and resolves once connections through Tor can be made;
`started` tells whether the session has connected and not closed since.
It stays `true` while the session is offline, since the client keeps
trying on its own: `'offline'` and `'online'` tell how that goes.

```ts
import { Session } from 'underneath';

const session = new Session({ name: 'my-app' });
await session.ready();
console.log(session.started); // true
```

## Options

Every option has a default. An option of the wrong type or value throws
`ERR_INVALID_ARG_TYPE` or `ERR_INVALID_ARG_VALUE` from the constructor.
What only the Tor client can check, such as the syntax of a bridge line
or a name in `hosts`, fails on first use.

| Option        | What it does                                                                                                                                                                         | Default                 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------- |
| `name`        | The application's name, which keeps its state apart from other applications'.                                                                                                        | `'default'`             |
| `persist`     | What is kept between runs: `true`, `'freshGuards'` or `false`. See [State](#state-between-runs).                                                                                     | `true`                  |
| `strict`      | Refuses every exposure. See [The gate](#the-gate).                                                                                                                                   | `false`                 |
| `refuse`      | The exposures to refuse.                                                                                                                                                             | none                    |
| `requireLock` | Refuses to start unless Node's permission model locks Node's own networking.                                                                                                         | `false`                 |
| `hostsFile`   | The hosts file to read in place of the system's, or `false` to read none.                                                                                                            | the system's            |
| `bridges`     | Bridge lines, as Tor writes them, for a network that blocks Tor.                                                                                                                     | none                    |
| `transports`  | The pluggable transports the bridges need: `{ path, protocols, args }`.                                                                                                              | none                    |
| `stateDir`    | The folder the state and its onion keys are kept in, a full path.                                                                                                                    | the user's cache folder |
| `workDir`     | The folder, a full path that exists, that the session's working folder is made in.                                                                                                   | chosen by the session   |
| `identity`    | The identity the state and its onion keys are sealed for, 16 bytes to 1 KiB.                                                                                                         | detected                |
| `clientKeys`  | Keys for onion services that require client authorization. One a service: two different keys for one service throw `ERR_INVALID_ARG_VALUE`. See [Onion services](onion-services.md). | none                    |
| `hosts`       | Addresses for names, as a hosts file gives them. See [Names given in code](#names-given-in-code).                                                                                    | none                    |

The name is used as the name of the state's folder, so it must be a plain
file name on every system: letters, digits, `-`, `_` and `.`, at most 64
bytes, not starting or ending with a dot, and not a name that Windows
reserves for a device, such as `con`, `nul` or `com1`, with any
extension. A session with any other name fails on first use with
`ERR_UNDERNEATH_INVALID_CONFIG`. The name is folded to lower case, so
`MyApp` and `myapp` are one application. Give each application a
name of its own rather than use the default session's, `'default'`,
which any other program on the machine that uses the package may share.

## Events

A session is an `EventEmitter`. Its events are typed:
`session.on('exposure', ({ exposure, to }) => …)` checks the listener's
arguments.

| Event              | Arguments                 | When                                                                                                                                               |
| ------------------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'starting'`       |                           | The session is connecting to the Tor network.                                                                                                      |
| `'ready'`          | `{ fromKeptState, took }` | The session is connected to the Tor network: whether it started from what it kept from its last run, and how long the start took, in milliseconds. |
| `'offline'`        | `{ reason }`              | The session has lost the Tor network.                                                                                                              |
| `'online'`         |                           | The session has the Tor network again.                                                                                                             |
| `'exposure'`       | `{ exposure, to }`        | The gate admitted something outside Tor.                                                                                                           |
| `'connectFailed'`  | `{ to, from? }`           | A direct connection the gate admitted failed.                                                                                                      |
| `'dropped'`        | `{ from }`                | Something from a public address reached a listener, and was dropped.                                                                               |
| `'reachable'`      | `{ address }`             | An onion address the session listens on is published.                                                                                              |
| `'unreachable'`    | `{ address }`             | An onion address the session listens on cannot be reached.                                                                                         |
| `'stateDiscarded'` |                           | What the session kept from its last run could not be used.                                                                                         |
| `'stateNotKept'`   |                           | The session was asked to keep its state, but cannot this run.                                                                                      |
| `'outdated'`       | `{ lacking }`             | The Tor network recommends a newer release of the package.                                                                                         |
| `'obsolete'`       | `{ lacking }`             | The Tor network no longer accepts this release.                                                                                                    |

`reason` is one of `'noNetwork'`, `'filtered'`, `'torUnreachable'`,
`'clockSkewed'`, `'noRelayList'` and `'other'`: why the session cannot
reach the Tor network, as far as it can tell. `'offline'` comes only
after the session has been connected: a session that cannot connect at
all fails the call that started it, such as `ready()`, with
`ERR_UNDERNEATH_TOR_UNREACHABLE`.

Events are a report, not a full record. When they come faster than the
application takes them, the session drops some, and the `'exposure'`
events of UDP have limits of their own, which
[the guide to `underneath/dgram`](modules.md#how-a-datagram-socket-differs) gives.

```ts
import { once } from 'node:events';
import { Session } from 'underneath';

const session = new Session({ name: 'my-app' });
session.on('offline', ({ reason }) => console.warn('lost the Tor network:', reason));
session.on('online', () => console.log('back online'));
session.on('outdated', () => console.warn('a newer release of underneath is recommended'));

const ready = once(session, 'ready');
await session.ready();
await ready;
```

After `'obsolete'`, every connection through Tor fails with
`ERR_UNDERNEATH_OBSOLETE` until the application is updated; direct
connections keep working, and the process keeps running so the
application can say so in its own words.

## The gate

The application's connection to a name or a public address goes through
Tor. Until Tor is reached, it waits or fails, and never goes directly.
Anything of the application's that would step outside Tor's protection
must first pass the session's gate, which reports it as an `'exposure'`
event or refuses it. The kinds of exposure are:

| Exposure               | What it is                                                                     |
| ---------------------- | ------------------------------------------------------------------------------ |
| `'loopback'`           | A connection or listener on a loopback address. It stays on this machine.      |
| `'localNetwork'`       | One on a local network address, which the local network sees.                  |
| `'unixSocket'`         | A Unix socket, which leads wherever the process at the other end takes it.     |
| `'namedPipe'`          | A named pipe on this machine.                                                  |
| `'pluggableTransport'` | A program the Tor client starts for a bridge, which makes its own connections. |

To reach Tor, the Tor client itself connects directly to relays, or to
the [bridges](#bridges) it is given. These connections carry nothing
outside Tor's encryption, and they are no exposure: the gate does not
report them, and `strict` does not refuse them. The network sees that
this machine connects to them. Only a program that makes the connection
to a bridge, a pluggable transport, passes the gate.

The application's names are reached by these rules, and none is looked up
on this machine:

- `localhost` and its subdomains go to loopback.
- A name that the session's `hosts`, `setHost()` or the hosts file
  answers goes to those addresses: directly, through the gate, when they
  are private, and through Tor, by address, when they are public.
- Another local name, such as `printer` or `nas.local`, fails with
  `ERR_UNDERNEATH_LOCAL_NAME`.
- Any other name is looked up by the exit relay.
- An onion address goes to the onion service.

A private address that the application gives goes directly, through the
gate. Names are ASCII: give an international name in its `xn--` form.

`refuse` refuses the exposures it names, and `strict` refuses them all.
A refused call fails with `ERR_UNDERNEATH_REFUSED`, and the error's
`exposure` says what was refused:

```ts
import { Session } from 'underneath';
import { connect } from 'underneath/net';

const session = new Session({ name: 'my-app', refuse: ['localNetwork', 'unixSocket'] });
session.on('exposure', ({ exposure, to }) => console.warn(`direct: ${exposure} to ${to}`));

const socket = connect({ host: '192.168.1.20', port: 631, session });
socket.on('error', (error: NodeJS.ErrnoException & { exposure?: string }) => {
  if (error.code === 'ERR_UNDERNEATH_REFUSED') {
    console.error('refused:', error.exposure); // 'localNetwork'
  }
});
```

A server listens only on a private address of this machine, a Unix
socket, a named pipe or an onion address, each through the gate. It
never listens on every interface, which would take connections from the
public network around Tor.

## Scopes

`session.with(options)` returns a scope: a `Session` on the same Tor
client and state, whose own connections, servers and lookups follow
rules of their own as well as the session's. Pass it wherever a session
is taken. Its agents and its `fetch` dispatcher are its own, so HTTP
connections are never pooled across scopes.

| Option      | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `isolation` | Keeps the scope's connections through Tor on circuits of their own, which no connection under another key shares.                                                                                                                                                                                                                                                                                                                                 |
| `fresh`     | Gives each connection and lookup the scope opens through Tor a circuit of its own, which nothing else shares. It replaces `isolation`, and is replaced by it, in a scope of the scope; both in one call throw `ERR_INVALID_ARG_VALUE`.                                                                                                                                                                                                            |
| `clientKey` | A client key for one onion service that requires client authorization, which the scope's connections to that service use, and which the Tor client holds only while they are made.                                                                                                                                                                                                                                                                |
| `family`    | `4` or `6`: its lookups give only addresses of that family; a connection by a name the session knows uses only those, and one by name through Tor asks an exit relay that reaches that family for that family alone.                                                                                                                                                                                                                              |
| `refuse`    | Exposures it refuses, beyond the session's.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `strict`    | Refuses every exposure.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `hostsFile` | `false` reads no hosts file; names given with `hosts` still answer.                                                                                                                                                                                                                                                                                                                                                                               |
| `exit`      | The exit relay, one rule of three: `keep` keeps one for each host, `ports` picks one that also allows those ports, at most 64 different ones, and `share` uses the one a `keep` or `ports` connection kept. `ports` and `share` apply to connections by address; one by name takes its own path. Each is a preference: where it cannot be met, the connection takes the path it would otherwise take. A scope of a scope keeps its parent's rule. |

An application that acts for several users at once gives each a scope,
so the exit relays cannot link one user's traffic to another's through a
shared circuit:

```ts
import { fetch, Session } from 'underneath';

const session = new Session({ name: 'my-app' });
const alice = session.with({ isolation: 'alice' });
const bob = session.with({ isolation: 'bob' });

const forAlice = await fetch('https://example.com/', { session: alice });
await forAlice.body?.cancel();
const forBob = await fetch('https://example.com/', { session: bob });
await forBob.body?.cancel();
```

Two circuits may still pass through the same relays; isolation keeps
them apart, not their relays.

Where no two connections should share a circuit at all, such as
connections made on behalf of different peers, `fresh: true` gives each
connection and lookup a circuit of its own. It is slower: each waits for
a circuit to be built for it. A connection opened with
[`beside`](modules.md) is the one exception, by request: it
goes on the circuit of the socket it names, even one in a `fresh` scope.

```ts
import { Session } from 'underneath';
import { connect } from 'underneath/net';

const session = new Session({ name: 'my-app' });
const dials = session.with({ fresh: true });
const one = connect({ host: 'example.com', port: 443, session: dials });
const two = connect({ host: 'example.com', port: 443, session: dials });
one.on('error', () => one.destroy());
two.on('error', () => two.destroy());
```

A site that expects the requests of one login to come from one address
gets that with `exit: { keep: true }`: the first connection to a host
keeps its path, and the scope's later connections to the host leave
through its exit relay. A kept path lasts while connections come at
least once every thirty minutes. If it has closed, the next connection
keeps a new one, through another exit relay, and if its exit relay
refuses a port, a connection to that port takes another path: the
address the site sees can change, and a site that ends a login when it
does needs the login again. `session.renewCircuits()` lets go of every
kept path.

A scope may refuse more than its session, never less, and a scope of a
scope adds its rules to its parent's. What code does through a scope
cannot reach what the scope refuses; what it does with Node's own modules,
or with another session, goes around the scope:

```ts
import { Session } from 'underneath';
import { connect } from 'underneath/net';

const session = new Session({ name: 'my-app' });
// Plugins reach nothing on this machine or its network.
const plugins = session.with({ strict: true });
const socket = connect({ host: '192.168.1.20', port: 631, session: plugins });
socket.on('error', (error: NodeJS.ErrnoException) => console.error(error.code)); // ERR_UNDERNEATH_REFUSED
```

A scope emits the events of what it does itself, such as `'exposure'`,
`'connectFailed'` and `'reachable'`; the session emits them too. Events
of joining the Tor network, `'starting'`, `'ready'`, `'stateDiscarded'`
and `'stateNotKept'`, go to the session and to the scope whose call
started it; other events of the whole session, such as `'offline'` and
`'obsolete'`, go to the session alone. A scope lives until it is closed,
whether or not its session is, and closing a scope closes only the
scope: the client runs while any session or scope of its name is open.
Closing a session or a scope closes the idle connections of its agents
and dispatchers, so none carries a request after it is closed.

## Names given in code

The `hosts` option gives names addresses, as a hosts file does, so a
connection to one of them looks nothing up. `setHost()` and
`deleteHost()` change them while the session runs:

```ts
import { Session } from 'underneath';

const session = new Session({
  name: 'my-app',
  hosts: { 'printer.office.example.com': ['192.168.1.20'] },
});
session.setHost('nas.office.example.com', ['192.168.1.30', 'fd00::30']);
session.deleteHost('printer.office.example.com'); // true
```

`deleteHost()` returns whether addresses were given for the name, as
`Map.prototype.delete` does. Names match whatever their case and a final
dot. The session holds at most 64 addresses per name and 4096 names; more
fail with `ERR_UNDERNEATH_INVALID_CONFIG`.

A private address is reached directly, through the gate; a public one
through Tor, by address. A name that no connection would ever look up
here, such as an address, `localhost` or an onion address, fails with
`ERR_UNDERNEATH_INVALID_CONFIG`.

## One session per name in a process

A process has at most one session of a name open at a time. Every
`Session` created with the same name, in the main thread or in any
worker, shares it: the native addon keeps one registry of sessions for
every thread that loads it. Two sessions of one name would otherwise
contend for the same state folder. Two copies of the package installed
side by side, at different versions, load two copies of the addon, each
with a registry of its own, so give their sessions different names.

They must agree on their options, `hosts` and `clientKeys` among them. A
`Session` whose name is open with other options fails on first use with
`ERR_UNDERNEATH_SESSION_CONFLICT`. Only the `Session` that opened the
session gives it its `hosts` and `clientKeys`; a later one checks that it
names the same. `setHost()`, `deleteHost()`, `addClientKey()` and
`removeClientKey()`, called on any of them, change the session that all
of them share. The shared session stays open until the last `Session` of
its name closes.

## Closing and exit

`close()` closes a session: connections through Tor can no longer be
made, and what is worth keeping is sealed into the state. Calling it again
does nothing, and a closed session fails every call with
`ERR_UNDERNEATH_CLOSED`. `await using` closes it at the end of a block.

Every session still open closes when the process exits, through one
`'exit'` listener the package adds when the first session opens. It
covers a natural end, `process.exit()`, an uncaught exception and an
unhandled rejection. `closeSync()` is what it calls; use it in an `'exit'`
listener of your own, where nothing asynchronous runs.

The package installs no signal handlers: what a signal does is the
application's choice. Node's default for `SIGTERM` and `SIGINT` ends the
process without an `'exit'` event, so a server should handle them itself:

```ts
import { Session } from 'underneath';
import { createServer } from 'underneath/http';

const session = new Session({ name: 'my-service' });
const server = createServer({ session }, (req, res) => res.end('ok'));
server.listen(8080, '127.0.0.1');

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.close();
    session.close().finally(() => process.exit(0));
  });
}
```

A process that is killed with `SIGKILL`, or crashes in native code, runs
nothing. Its session keeps the state from its last seal, which happens
while the client runs, so the next run still starts warm. Where the
system offers no folder in memory, as on macOS and Windows, the client's
working files stay on disk, readable by the user, until the next run of
the same application removes them.

## Suspending, a changed network, and new circuits

- `suspend()` puts the Tor client to sleep while the application cannot
  use the network, such as an Electron app that is hidden or a laptop
  whose lid is closed. Its background work stops, though the onion
  addresses it listens on keep theirs, and the next connection wakes it,
  as `resume()` does.
- `networkChanged()` tells the session that the machine's network
  changed: new connections are not put on circuits used over the old
  network, and the client is woken.

Nothing needs them: a session that is never told finds out as connections
fail.

The Tor client keeps a connection to a relay for as long as it works, so
its traffic may stay on the old network after the machine has a better
one, such as a laptop back on a cable while its Wi-Fi stays up.
`reconnect()` moves it: the client tries a new connection to each relay it
is connected to and, where that succeeds, closes the old one. Every
connection through Tor on it fails with an error, those an HTTP agent or a
dispatcher keeps alive among them, and servers on onion addresses are
reached again once the client has set them up anew. The session does not
watch the machine's network and never does this by itself: call it when
the application can bear the cut.

```ts
import { Session } from 'underneath';

const session = new Session({ name: 'my-app' });

/** Called by the application when the machine's network has changed. */
async function moved(): Promise<void> {
  try {
    await session.reconnect();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_UNDERNEATH_TOR_UNREACHABLE') {
      throw error;
    }
    // A relay could not be reached over the new network: the connection to
    // it stays in use, and a later call tries again.
  }
}
```

`renewCircuits()` puts the next connections on new paths through the
Tor network: no circuit a connection has used is used again, except by
a connection opened `beside` a socket still on it, and the exit
relays kept with `exit: { keep: true }` are let go of. A new circuit may
still pass through the same relays, its exit relay among them, so it
does not promise a server another address. Connections already open stay
on their circuits, and so do those an HTTP agent or a dispatcher keeps
alive: close them, or use a new scope, where one activity must not reuse
the connections of the one before, such as when the user signs out.

Each of these does nothing before the session has connected.

## State between runs

A session keeps what it learned of the Tor network, so the next run of
the same application connects sooner. It is one sealed file in the user's
cache folder, under the session's name: `~/.cache/my-app` on Linux,
`~/Library/Caches/my-app` on macOS, `%LOCALAPPDATA%\my-app` on Windows.
The onion keys the session keeps with `keepOnionKey()` are sealed beside
it, in a second file; [Onion services](onion-services.md#keys) covers
them.

- `persist: true` keeps it.
- `persist: 'freshGuards'` keeps it, but chooses the relays it enters the
  Tor network through afresh.
- `persist: false` keeps nothing, and the session cannot keep onion
  keys.

If the kept state cannot be used, the session discards it and emits
`'stateDiscarded'`; if it cannot keep state this run, it emits
`'stateNotKept'` and runs without.

### Containers and serverless hosts

A host whose home folder cannot be written keeps no state unless the
application names a folder:

- `stateDir`: where the state and its onion keys are kept, in a folder
  named after the application inside it. On AWS Lambda, where only `/tmp`
  can be written, that is `/tmp`; a warm instance then starts its next
  invocation from what the last one kept.
- `workDir`: a folder that exists, in which the session makes its working
  folder, in place of memory or the system's temporary folder.
- `identity`: the identity the state is sealed for, in place of the one
  the session detects from the user and the machine. With it, the same
  identity and name open the kept state and onion keys on any machine,
  such as a container that moves between hosts with a volume of its own.
  Use a secret, 32 random bytes kept in the platform's secret store,
  rather than an identifier. If it is lost, what was sealed for it
  cannot be opened again.

```ts no-run
import { Session } from 'underneath';

// The identity is a secret of the deployment, such as one from a secret manager.
const identity = Buffer.from(process.env['UNDERNEATH_IDENTITY'] ?? '', 'base64');

const session = new Session({ name: 'my-function', stateDir: '/tmp', identity });
```

### Deleting what is kept

`purge(name)` deletes everything an application keeps between runs: the
state of the sessions of that name and the onion keys kept with it, whose
addresses are then lost for good. Files are overwritten before they are
removed where the system allows it; copies the system keeps elsewhere,
such as in snapshots, backups or a copy-on-write file system's old
blocks, are beyond its reach. It is for a user who asks that nothing of
the application be left on the disk:

```ts no-run
import { purge } from 'underneath';

await purge('my-app');
```

Give it the session's `stateDir`, if the session has one:
`purge('my-function', { stateDir: '/tmp' })`. It fails with
`ERR_UNDERNEATH_SESSION_OPEN` while a session of that name is open in the
process, and with `EACCES`, leaving the folder as it is, if the folder
does not belong to the user alone.

## Bridges

On a network that blocks Tor, the session can reach it through bridges,
with the pluggable transports they need: at most 256 bridges and 16
transports, each program with at most 64 arguments.

```ts
import { Session } from 'underneath';

const session = new Session({
  name: 'my-app',
  bridges: ['obfs4 192.0.2.3:443 0123456789ABCDEF0123456789ABCDEF01234567 cert=… iat-mode=0'],
  transports: [{ path: '/usr/bin/obfs4proxy', protocols: ['obfs4'] }],
});
```

A transport is a program the Tor client starts, and it makes its own
connections, outside the gate. It is admitted as the exposure
`'pluggableTransport'`, and `strict` refuses it. A bridge line that
cannot be used fails on first use with `ERR_INVALID_ARG_VALUE`.
