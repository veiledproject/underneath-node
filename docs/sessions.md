# Sessions

How to set up a session, hear from it, divide it and close it. A program that
only fetches needs none of this: [Getting started](getting-started.md) is
enough.

| To                                            | Read                                                                                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Set an option, or choose the name             | [Options](#options)                                                                                                                                                |
| Hear what the session does                    | [Events](#events), [Metrics](#metrics)                                                                                                                             |
| See or refuse what goes outside Tor           | [The gate](#the-gate)                                                                                                                                              |
| Keep users, sites or parts of the code apart  | [Scopes](#scopes)                                                                                                                                                  |
| Give a name an address                        | [Names given in code](#names-given-in-code)                                                                                                                        |
| Close it, and handle signals                  | [Closing and exit](#closing-and-exit), [One session per name](#one-session-per-name-in-a-process)                                                                  |
| Follow a changed network, or get new circuits | [Suspending, a changed network, and new circuits](#suspending-a-changed-network-and-new-circuits), [Slow relays and lost networks](#slow-relays-and-lost-networks) |
| Keep, move or delete what it stores           | [State between runs](#state-between-runs)                                                                                                                          |
| Connect where Tor is blocked                  | [Reaching the Tor network](reaching-tor.md)                                                                                                                        |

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
or a name in `hosts`, fails on first use. **An option the package does not
know is ignored**, by the constructor and by `with()`: TypeScript reports a
misspelled `strict`, and JavaScript does not.

| Option         | What it does                                                                                                                                                                             | Default                 |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| `name`         | The application's name, which keeps its state apart from other applications'.                                                                                                            | `'default'`             |
| `persist`      | What is kept between runs: `true`, `'freshGuards'` or `false`. See [State](#state-between-runs).                                                                                         | `true`                  |
| `strict`       | Refuses every exposure. See [The gate](#the-gate).                                                                                                                                       | `false`                 |
| `refuse`       | The exposures to refuse.                                                                                                                                                                 | none                    |
| `requireLock`  | Refuses to start unless Node's permission model locks Node's own networking.                                                                                                             | `false`                 |
| `hostsFile`    | The hosts file to read in place of the system's, or `false` to read none.                                                                                                                | the system's            |
| `reach`        | How the session may reach the Tor network: `'direct'`, `'automatic'` or an object. See [Reaching the Tor network](reaching-tor.md).                                                      | `'direct'`              |
| `bridges`      | Bridge lines, as Tor gives them out: short for `reach: { mode: 'bridges', bridges }`.                                                                                                    | none                    |
| `bridgeLookup` | Who looks up the servers a bridge's line names, outside Tor: `true` for the system, `false` for nobody, or a function. See [the lookup](reaching-tor.md#the-lookup-of-a-bridges-server). | `true`                  |
| `transports`   | The programs of transports that are not built in: `{ path, protocols, args }`.                                                                                                           | none                    |
| `stateDir`     | The folder the state and its onion keys are kept in, a full path.                                                                                                                        | the user's cache folder |
| `workDir`      | The folder, a full path that exists, that the session's working folder is made in.                                                                                                       | chosen by the session   |
| `identity`     | The identity the state and its onion keys are sealed for, 16 bytes to 1 KiB.                                                                                                             | detected                |
| `clientKeys`   | Keys for onion services that require client authorization. One a service: two different keys for one service throw `ERR_INVALID_ARG_VALUE`. See [Onion services](onion-services.md).     | none                    |
| `hosts`        | Addresses for names, as a hosts file gives them. See [Names given in code](#names-given-in-code).                                                                                        | none                    |

### The name

| Rule           | Which                                                                                               |
| -------------- | --------------------------------------------------------------------------------------------------- |
| Characters     | letters, digits, `-`, `_` and `.`, at most 64 bytes, with no dot at the start or end                |
| Refused        | names Windows reserves for a device, such as `con`, `nul` or `com1`, with any extension             |
| Upper case     | folded to lower case: `MyApp` and `myapp` are one application                                       |
| Any other name | fails on first use with `ERR_UNDERNEATH_INVALID_CONFIG`; an empty one is refused by the constructor |

Give each application a name of its own. The default session's,
`'default'`, may be shared by any other program on the machine that uses
the package.

## Events

A session is an `EventEmitter`. Its events are typed:
`session.on('exposure', ({ exposure, to }) => …)` checks the listener's
arguments.

| Event              | Arguments                      | When                                                                                                                                         |
| ------------------ | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `'starting'`       |                                | The session is connecting to the Tor network.                                                                                                |
| `'trying'`         | `{ way }`                      | It tries a way: `'relays'`, `'bridges'`, `'kept'` or `'fetched'`. See [How a start goes](reaching-tor.md#how-a-start-goes).                  |
| `'notReached'`     | `{ way, reason }`              | It could not get through by that way, and has left it.                                                                                       |
| `'ready'`          | `{ way, fromKeptState, took }` | Connections can be made: by which way, whether it started from what it kept from its last run, and how long the start took, in milliseconds. |
| `'offline'`        | `{ reason }`                   | The session has lost the Tor network.                                                                                                        |
| `'online'`         |                                | The session has the Tor network again.                                                                                                       |
| `'exposure'`       | `{ exposure, to }`             | The gate admitted something outside Tor.                                                                                                     |
| `'connectFailed'`  | `{ to, from? }`                | A direct connection the gate admitted failed.                                                                                                |
| `'dropped'`        | `{ from }`                     | Something from a public address reached a listener, and was dropped.                                                                         |
| `'reachable'`      | `{ address }`                  | An onion address the session listens on is published.                                                                                        |
| `'unreachable'`    | `{ address }`                  | An onion address the session listens on cannot be reached.                                                                                   |
| `'stateDiscarded'` |                                | What the session kept from its last run could not be used.                                                                                   |
| `'stateNotKept'`   |                                | The session was asked to keep its state, but cannot this run.                                                                                |
| `'outdated'`       | `{ lacking }`                  | The Tor network recommends a newer release of the package.                                                                                   |
| `'obsolete'`       | `{ lacking }`                  | The Tor network no longer accepts this release.                                                                                              |

`reason` is one of `'noNetwork'`, `'filtered'`, `'torUnreachable'`,
`'clockSkewed'`, `'noRelayList'`, `'serverNotFound'` and `'other'`: why the session cannot
reach the Tor network, as far as it can tell. `'offline'` comes only
after the session has been connected: a session that cannot connect at
all fails the call that started it, such as `ready()`, with
`ERR_UNDERNEATH_TOR_UNREACHABLE`.

Events are a report, not a full record. When they come faster than the
application takes them, the session drops some, and the `'exposure'`
events of UDP have limits of their own, which
[the guide to `underneath/dgram`](modules.md#how-a-datagram-socket-differs) gives.

`'offline'` comes within about 20 seconds of a network going silent, or 40
where the system or the program of a transport does not show it, and
`'online'` within about a second of the first connection that works again.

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

## Metrics

`session.metrics()` returns how the session's connections fare at that
moment, for an application that shows it. It starts nothing and sends
nothing, so it can be called every second. Before the session is used, it
gives `'notStarted'` and no figures.

```ts
import { Session } from 'underneath';

const session = new Session({ name: 'my-app' });
let before = session.metrics();

function show(): void {
  const now = session.metrics();
  const state = {
    notStarted: 'not connected',
    starting: 'connecting',
    online: 'connected',
    stalled: 'connection lost, trying again',
    offline: 'connection lost, trying again',
    suspended: 'asleep',
  }[now.condition];
  console.log(`${state}: ${String(now.bytesReceived - before.bytesReceived)} bytes received`);
  before = now;
}

setInterval(show, 1000).unref();
```

| `condition`    | What it means                                                                                                                                        |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'notStarted'` | the session has not started, or has closed, or a change of its way failed and nothing tries again until the next connection                          |
| `'starting'`   | it is connecting to the Tor network                                                                                                                  |
| `'online'`     | it carries traffic, as far as it knows                                                                                                               |
| `'stalled'`    | the first relay went silent, and the session is finding out whether the relay or the network is gone; new connections wait, for a few seconds mostly |
| `'offline'`    | it cannot carry traffic, and keeps trying                                                                                                            |
| `'suspended'`  | `suspend()` put it to sleep; the next connection wakes it                                                                                            |

Every time is in milliseconds, and `null` until there is something to go
by.

| Figure                                             | What it says                                                                                                                | Kind                  |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `relayConnections`                                 | connections to relays that are open; one or two are usual                                                                   | now                   |
| `relayRoundTrip`                                   | how long data takes to the first relay and back; `null` where the system does not say, and behind a program of `transports` | last known            |
| `circuitsReady`, `circuitsBuilding`                | circuits to exit relays built and not used yet, and being built                                                             | now                   |
| `circuitsBuilt`, `circuitsFailed`                  | circuits to exit relays that were built, and that could not be                                                              | total                 |
| `circuitBuildTime`                                 | how long such a circuit takes to build                                                                                      | median of the last 32 |
| `connectionsOpened`, `connectionsFailed`           | connections through an exit relay that opened, and that failed to, one for each address tried; not lookups                  | total                 |
| `connectionsRetried`                               | how often a connection or a lookup was tried on another circuit                                                             | total                 |
| `connectTime`                                      | how long a connection takes to open, with all its tries; not one made with `early`                                          | median of the last 32 |
| `onionConnectionsOpened`, `onionConnectionsFailed` | the same of connections to onion services                                                                                   | total                 |
| `onionConnectionsRetried`                          | how often an onion service that had not answered was asked again                                                            | total                 |
| `onionConnectTime`                                 | how long a connection to an onion service takes to open                                                                     | median of the last 32 |
| `bytesReceived`, `bytesSent`                       | what came from relays and went to them, with all that Tor itself sends                                                      | total                 |

- A total only grows while the session is open: for a rate, take the
  difference of two readings. After `close()`, the totals and times stay
  as they were.
- A scope gives the figures of its session, and sessions of one name in a
  process share theirs.
- Connections outside Tor are in none of the figures.
- `'stalled'` has no event: it mostly passes before a user would notice.
  For the other changes, use [the events](#events).

No figure names a server or a relay. Kept over time, they still show when
the application was used and how much it moved, so treat what you store or
send of them as you would a log.

## The gate

The application's connection to a name or a public address goes through
Tor. Until Tor is reached, it waits or fails, and never goes directly.
Anything of the application's that would step outside Tor's protection
must first pass the session's gate, which reports it as an `'exposure'`
event or refuses it. The kinds of exposure are:

| Exposure               | What it is                                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `'loopback'`           | A connection or listener on a loopback address. It stays on this machine.                                        |
| `'localNetwork'`       | One on a local network address, which the local network sees.                                                    |
| `'unixSocket'`         | A Unix socket, which leads wherever the process at the other end takes it.                                       |
| `'namedPipe'`          | A named pipe on this machine.                                                                                    |
| `'pluggableTransport'` | A program the Tor client starts for a bridge, which makes its own connections. The transports built in are none. |

To reach Tor, the Tor client itself connects directly to relays, or to
the [bridges](#bridges) it is given. These connections carry nothing
outside Tor's encryption, and they are no exposure: the gate does not
report them, and `strict` does not refuse them. The same goes for the lookup
that some bridges need and for a request for bridges. The network sees these
steps, as [Reaching the Tor network](reaching-tor.md#what-the-network-can-see)
lists. Two things about bridges do pass the gate: a program that makes
the connection to one, a pluggable transport, and a bridge at a private
address. A session that refuses such a step fails on first use with
`ERR_UNDERNEATH_INVALID_CONFIG`.

Where a connection goes depends on what the application names. No name of
the application's is looked up on this machine:

| Destination                                                | How it is reached                                                                    |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| A public address                                           | through Tor                                                                          |
| Any name not listed below                                  | through Tor, looked up by the exit relay                                             |
| An onion address                                           | through Tor, to the onion service                                                    |
| `localhost` and its subdomains                             | directly, through the gate, on loopback                                              |
| A private address                                          | directly, through the gate                                                           |
| A Unix socket or named pipe                                | directly, through the gate                                                           |
| A name that `hosts`, `setHost()` or the hosts file answers | by those addresses: private ones directly, through the gate, public ones through Tor |
| Another local name, such as `printer` or `nas.local`       | not at all: `ERR_UNDERNEATH_LOCAL_NAME`                                              |

Names are ASCII: give an international name in its `xn--` form.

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

| Option      | What it does                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `isolation` | Keeps its connections through Tor on circuits that no connection under another key shares.                                                  |
| `fresh`     | `true` gives each of its connections and lookups a circuit of its own, which nothing else shares.                                           |
| `clientKey` | A client key for one onion service, for this scope's connections alone. See [Client authorization](onion-services.md#client-authorization). |
| `family`    | `4` or `6`: its lookups give, and its connections by name use, addresses of that family alone.                                              |
| `refuse`    | Exposures it refuses, beyond the session's.                                                                                                 |
| `strict`    | Refuses every exposure.                                                                                                                     |
| `hostsFile` | `false` reads no hosts file; names given with `hosts` still answer.                                                                         |
| `exit`      | Chooses the exit relay: see [below](#choosing-the-exit-relay).                                                                              |

`isolation` and `fresh` in one call throw `ERR_INVALID_ARG_VALUE`; in a
scope of a scope, the later one replaces the earlier.

### Choosing the circuits

| To                                                            | Use                                                                         | Cost                                        |
| ------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------- |
| Keep one user, or one activity, apart from another            | `isolation: key`, one key for each                                          | one more circuit for each key               |
| Keep every connection apart, such as those to different peers | `fresh: true`                                                               | slower: each waits for a circuit of its own |
| Leave the circuits used so far, for the whole session         | [`session.renewCircuits()`](#suspending-a-changed-network-and-new-circuits) | new circuits for what follows               |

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

With `fresh: true`, only a connection opened
[`beside`](modules.md#the-same-address-as-another-connection-beside)
another shares a circuit, since it asks to:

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

### Choosing the exit relay

`exit` takes one rule of three:

| Rule                     | What it does                                                   | For connections        |
| ------------------------ | -------------------------------------------------------------- | ---------------------- |
| `{ keep: true }`         | keeps one exit relay for each host, so a site sees one address | by name and by address |
| `{ ports: [21, 50000] }` | picks an exit relay that also allows these ports, at most 64   | by address             |
| `{ share: true }`        | uses the exit relay that a `keep` or `ports` connection kept   | by address             |

`keep` suits a site that expects the requests of one login to come from
one address. A rule is a preference: where it cannot be met, the
connection takes the path it would otherwise take. A scope of a scope
keeps its parent's rule, and giving it another throws
`ERR_INVALID_ARG_VALUE`.

| When                                                | What becomes of a kept path                                     |
| --------------------------------------------------- | --------------------------------------------------------------- |
| Connections come at least once every thirty minutes | it lasts                                                        |
| It has closed                                       | the next connection keeps a new one, through another exit relay |
| Its exit relay refuses a port                       | a connection to that port takes another path                    |
| `session.renewCircuits()` is called                 | every kept path is let go of                                    |

So the address a site sees can change, and a site that ends a login when
it does needs the login again.

### What a scope may do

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

| Event                                                                                     | Goes to                                         |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------- |
| What a scope does itself, such as `'exposure'`, `'connectFailed'`, `'reachable'`          | the scope and the session                       |
| `'starting'`, `'trying'`, `'notReached'`, `'ready'`, `'stateDiscarded'`, `'stateNotKept'` | the session and the scope whose call started it |
| What concerns the whole session, such as `'offline'`, `'obsolete'`                        | the session alone                               |

| Closing                               | What closes                                                              |
| ------------------------------------- | ------------------------------------------------------------------------ |
| A scope                               | the scope alone, with the idle connections of its agents and dispatchers |
| A session                             | the same of the session: its scopes live on                              |
| The last session or scope of the name | the Tor client                                                           |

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

| What                                                               | With several `Session`s of one name                                                                                                                     |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Options, `hosts` and `clientKeys` among them                       | must be the same, or the later one fails on first use with `ERR_UNDERNEATH_SESSION_CONFLICT`; `requireLock` may differ, since each checks it for itself |
| `reach`, once `setReach()` changed it                              | must be [the one in force](reaching-tor.md#change-the-way-while-running)                                                                                |
| `hosts`, `clientKeys`                                              | are given by the one that opened the session; a later one only checks that it names the same                                                            |
| `setHost()`, `deleteHost()`, `addClientKey()`, `removeClientKey()` | change the session for all of them                                                                                                                      |
| `close()`                                                          | the session stays open until the last of them closes                                                                                                    |

## Closing and exit

`close()` closes a session: connections through Tor can no longer be
made, and what is worth keeping is sealed into the state. Calling it again
does nothing, and a closed session fails every call that needs it open with
`ERR_UNDERNEATH_CLOSED`; `metrics()` and `started` still answer. `await using` closes it at the end of a block.

| How the process ends                                                       | What becomes of an open session                              |
| -------------------------------------------------------------------------- | ------------------------------------------------------------ |
| By itself, `process.exit()`, an uncaught exception, an unhandled rejection | it closes, through one `'exit'` listener of the package      |
| `SIGTERM`, `SIGINT`                                                        | nothing closes it, unless the application handles the signal |
| `SIGKILL`, a crash in native code                                          | nothing closes it: the state is that of its last seal        |

`closeSync()` closes a session where nothing asynchronous runs, such as in
an `'exit'` listener of your own.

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

After a kill or a crash, the next run still starts warm, since the state is
sealed while the client runs. Where the system offers no folder in memory,
as on macOS and Windows, the client's working files stay on disk, readable
by the user, until the next run of the same application removes them.

## Suspending, a changed network, and new circuits

| Call               | When                                                                                            | What it does                                                                         | Open connections through Tor |
| ------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------- |
| `suspend()`        | the application cannot use the network, as with a laptop's lid closed or an Electron app hidden | puts the Tor client to sleep; onion addresses stay, and the next connection wakes it | stay                         |
| `resume()`         | it can again                                                                                    | wakes the client                                                                     | stay                         |
| `networkChanged()` | the machine's network changed                                                                   | wakes the client, and puts new connections on new circuits                           | stay                         |
| `reconnect()`      | traffic should move to the new network at once                                                  | connects anew to each relay, and closes the old connection where that succeeds       | fail with an error           |
| `renewCircuits()`  | one activity must not share circuits with the one before, as when a user signs out              | puts new connections on new circuits, and lets go of kept exit relays                | stay                         |

Nothing needs these calls: a session that is never told finds out as
connections fail. None does anything before the session has connected.

`reconnect()` is for a machine whose old network still works, such as a
laptop back on a cable while its Wi-Fi stays up: the Tor client would
otherwise stay on the old one. It also ends the connections that agents
and dispatchers keep alive, and servers on onion addresses are reached
again once the client has set them up anew. A connection by a snowflake bridge,
or by a dnstt bridge with `udp`, stays as it is. The session never does this by
itself, so call it when the application can bear the cut:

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

After `renewCircuits()`:

- a new circuit may still pass through the same relays, its exit relay
  among them, so a server may see the same address;
- connections that an agent or a dispatcher keeps alive stay on their
  circuits: close them, or use a new scope;
- a connection opened `beside` a socket still goes on that socket's
  circuit.

## Slow relays and lost networks

The session handles these by itself. An application needs no retries of
its own for a connection that is slow to open.

| What happens                                                 | What the session does                                                                                                                                     |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A connection is opened                                       | it mostly begins at once, on a circuit built ahead                                                                                                        |
| An exit relay fails, or does not answer within a few seconds | the connection or lookup is tried on another circuit, up to four times in all, or eight where the circuits themselves close; one made with `early` is not |
| The first relay goes silent                                  | new connections wait while it and others are tried                                                                                                        |
| The network is gone for a short time                         | open connections are kept for up to a minute                                                                                                              |
| The machine moves to another network                         | new connections go on within seconds; those open on an address the machine no longer has fail                                                             |

A server may see more than one connection for one call, of which all but
one close at once. An answer of the server's own, such as a refused
connection, ends the call at once.

## State between runs

A session keeps what it learned of the Tor network, so the next run of
the same application connects sooner. It is one sealed file in the user's
cache folder, under the session's name: `~/.cache/my-app` on Linux, or
`$XDG_CACHE_HOME/my-app` where that is set,
`~/Library/Caches/my-app` on macOS, `%LOCALAPPDATA%\my-app` on Windows.
The onion keys the session keeps with `keepOnionKey()` are sealed beside
it, in a second file; [Onion services](onion-services.md#keys) covers
them. The seal keeps the files from being read by accident, not from someone
who can read the user's files: [Limitations](limitations.md#on-the-machine)
says what to do about that.

| `persist`           | What is kept                                                                  |
| ------------------- | ----------------------------------------------------------------------------- |
| `true`, the default | the state                                                                     |
| `'freshGuards'`     | the state, but the relays it enters the Tor network through are chosen afresh |
| `false`             | nothing, and the session cannot keep onion keys                               |

| Event              | What happened                                            |
| ------------------ | -------------------------------------------------------- |
| `'stateDiscarded'` | the kept state could not be used, and was discarded      |
| `'stateNotKept'`   | the session cannot keep state this run, and runs without |

### Containers and serverless hosts

A host whose home folder cannot be written keeps no state unless the
application names a folder:

| Option     | What it names                                                                                                   | Example                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `stateDir` | the folder the state and the onion keys are kept in, in a folder named after the application                    | `/tmp` on AWS Lambda, where nothing else can be written: a warm instance starts from what the last call kept |
| `workDir`  | a folder that exists, for the working files, in place of memory or the system's temporary folder                | a volume of the container                                                                                    |
| `identity` | what the state is sealed for, in place of the user and the machine: the same identity and name open it anywhere | a container that moves between hosts with its volume                                                         |

For `identity`, use a secret, 32 random bytes kept in the platform's
secret store, rather than an identifier. If it is lost, what was sealed
for it cannot be opened again.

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

Where a network blocks Tor, a session reaches it through bridges, or finds a
way by itself:

| To                                    | Set                         |
| ------------------------------------- | --------------------------- |
| Go by bridges the user has            | `bridges: [line]`           |
| Connect wherever the user is          | `reach: 'automatic'`        |
| Change the way while the session runs | `session.setReach(reach)`   |
| Find out whether a bridge works       | `session.checkBridge(line)` |
| Ask the Tor Project for bridges       | `session.fetchBridges()`    |

obfs4, webtunnel, meek, dnstt and snowflake are built in, with no program to
install.
[Reaching the Tor network](reaching-tor.md) has every choice, transport,
event and limit.
