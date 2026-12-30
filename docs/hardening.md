# Hardening an application

The package protects what goes through it from the first import, with
nothing to set up. An application that wants more can close the other
ways out, one step at a time. Each step below stands on its own; take
those the application needs, in this order. The last section puts those
of the whole process in one entry point.

| Step                                                        | What it closes                                                             | Where it is set       |
| ----------------------------------------------------------- | -------------------------------------------------------------------------- | --------------------- |
| [Watch the gate](#watch-the-gate)                           | Nothing: it shows every way out the package itself takes                   | a listener            |
| [Close the gate](#close-the-gate)                           | The package's own connections outside Tor                                  | the session           |
| [Fence off parts of the code](#fence-off-parts-of-the-code) | The same, for what code does through a scope                               | `session.with()`      |
| [Keep nothing](#keep-nothing-between-runs)                  | What the session would keep on disk between runs                           | the session           |
| [Route Node's defaults](#route-nodes-own-defaults)          | Node's own `fetch`, HTTP, HTTPS and `WebSocket` with no agent of their own | one call at start     |
| [Find what is left](#find-what-is-left)                     | Nothing: it reports what still goes around the package                     | one call, for a while |
| [Lock Node's networking](#lock-nodes-networking)            | Every network call Node.js makes itself                                    | the command line      |

## Watch the gate

A connection to a public address, or to a name that the exit relay looks
up, goes through Tor. The package steps outside Tor only where the
application asks it to reach this machine or its network: a loopback or
private address, `localhost`, a name that the session's `hosts` or the
hosts file gives a private address, a Unix socket, a named pipe, or a
bridge's pluggable transport or its private address. Each such step passes the session's gate,
which emits an `'exposure'` event for it. The connections that the
Tor client makes itself are how it reaches Tor, and emit none: those to
relays, to bridges at public addresses, to a dnstt bridge's resolver, and to a snowflake
bridge's broker, STUN servers and volunteers. Nor do the lookup of a
bridge's server and a request for bridges. The session's `reach` and `bridgeLookup` decide those, as
[Reaching the Tor network](reaching-tor.md#what-the-network-can-see) shows:

```ts
import { Session } from 'underneath';

const session = new Session({ name: 'my-app' });
session.on('exposure', ({ exposure, to }) => {
  console.warn(`outside Tor: ${exposure} to ${to}`);
});
```

Start here: run the application with the listener for a while, and the
events say which of its connections leave Tor, and why.
[Sessions](sessions.md#the-gate) lists the kinds of exposure and how each
name is reached.

## Close the gate

Once the events say what the application needs, refuse the rest. `refuse`
names the exposures the session refuses, and `strict` refuses them all:

```ts
import { Session } from 'underneath';

// A client that reaches only the Tor network: nothing on this machine or
// its network, no Unix socket, no named pipe.
const strict = new Session({ name: 'my-app', strict: true });

// A service that talks to a database on loopback. It may reach anything
// on loopback, and nothing else outside Tor.
const service = new Session({
  name: 'my-service',
  refuse: ['localNetwork', 'unixSocket', 'namedPipe', 'pluggableTransport'],
});
```

A refused call fails with `ERR_UNDERNEATH_REFUSED`, before anything is
sent, and the error's `exposure` says what was refused:

```ts
import { Session } from 'underneath';
import { connect } from 'underneath/net';

const session = new Session({ name: 'my-app', strict: true });
const socket = connect({ host: '192.168.1.20', port: 631, session });
socket.on('error', (error: NodeJS.ErrnoException & { exposure?: string }) => {
  console.error(error.code, error.exposure); // ERR_UNDERNEATH_REFUSED localNetwork
});
```

## Fence off parts of the code

`session.with()` returns a scope: the same Tor client and state, with
rules of its own added to the session's. A scope may refuse more than its
session, never less, so what code does through a scope cannot reach what
the scope refuses:

```ts
import { fetch, Session } from 'underneath';

const session = new Session({ name: 'my-app', refuse: ['localNetwork'] });

// Plugins, or the code that fetches what users ask for, reach nothing
// on this machine, which a crafted URL such as http://127.0.0.1:8080/
// would otherwise reach.
const untrusted = session.with({ strict: true });
const response = await fetch('https://example.com/', { session: untrusted });
await response.body?.cancel();
```

The scope binds only what goes through it. Code that uses Node's own
modules, or an agent or a dispatcher of another session, goes around it,
as it goes around the package; the steps below cover Node's own
networking. A scope also keeps its connections on circuits of their own
with `isolation`, so the exit relays cannot link the traffic of one user
to another's through a shared circuit. [Scopes](sessions.md#scopes) gives
every option.

## Keep nothing between runs

A session keeps what it learned of the Tor network in a sealed file, so
the next run connects sooner. `persist: false` keeps nothing for the next
run: the session saves no state, and joins the Tor network afresh each
run. The Tor client still needs working files while it runs. They are in
memory where the system offers a folder there, as Linux does; on macOS
and Windows, and in a `workDir` the application names, they are on disk
until the session closes, or until the next run if the process is
killed.

```ts
import { Session } from 'underneath';

const session = new Session({ name: 'my-app', persist: false });
```

`persist: 'freshGuards'` keeps the rest but chooses the relays it enters
the Tor network through afresh. A session that keeps nothing cannot keep
onion keys either. [State between runs](sessions.md#state-between-runs)
covers what is kept and where, and containers and serverless hosts.

## Route Node's own defaults

The steps above cover what goes through the package. Code that uses
Node's own networking does not go through it: a dependency that calls the
global `fetch`, or `https.get` with no agent. `useForDefaults()`, called
once at start, sets Node's own defaults to go through a session, at run
time and without patching anything:

```ts
import { restoreDefaults, Session, useForDefaults } from 'underneath';

const session = new Session({ name: 'my-app', strict: true });
useForDefaults({ session });
try {
  // Node's own fetch, with nothing of the package in the call.
  const response = await fetch('https://example.com/');
  console.log(response.status);
  await response.body?.cancel();
} finally {
  restoreDefaults();
}
```

From then on, these go through the session:

- the global `fetch()` and Node's own `WebSocket`, which read the global
  dispatcher;
- `http.get`, `https.get`, `http.request` and `https.request` with no
  agent of their own, which use `http.globalAgent` and `https.globalAgent`;
- libraries built on them that leave the defaults alone, such as axios,
  got and node-fetch, and the undici package's own `request` and `fetch`.

Code that passes an agent or a dispatcher of its own keeps it, and
`node:net`, `node:tls`, `node:http2`, `node:dns` and `node:dgram` are not
touched. Each worker thread has defaults of its own: call
`useForDefaults()` there too.
`usingDefaults()` says whether the defaults are still the ones it set,
none replaced since by other code. [The three levels of
protection](protection.md#the-defaults-with-one-call) gives exactly what
the switch covers.

## Find what is left

`watch()` reports the connections that Node.js still opens itself,
around the package, as far as Node.js announces them, with a process
warning whose code is `UNDERNEATH_DIRECT_CONNECTION`. It refuses nothing;
run it while moving code over, and each warning points at code that
still needs it.
[The three levels of protection](protection.md)
says which releases of Node.js announce which connections, and what
`watch()` cannot see.

```ts
import { watch } from 'underneath';

process.on('warning', (warning) => {
  if ((warning as NodeJS.ErrnoException).code === 'UNDERNEATH_DIRECT_CONNECTION') {
    console.warn(warning.message, warning.stack);
  }
});
const stop = watch();
// … the application runs …
stop();
```

## Lock Node's networking

The last step closes what the others leave open: Node's permission model
makes Node.js refuse every network call it would make itself, with
`ERR_ACCESS_DENIED`, while the package's connections still work. It is
chosen when the process starts, on Node.js 25 or later:

```sh
node --permission --allow-addons --allow-fs-read=. app.js
```

A session with `requireLock: true` refuses to start without it, so a
deployment that forgets the flags fails rather than runs unlocked. The
session checks when it first opens: call `session.ready()` at start for
the deployment to fail there.

```ts
import { isNetworkLocked, Session } from 'underneath';

console.log('locked:', isNetworkLocked());
const session = new Session({ name: 'my-app', requireLock: true });
session.on('starting', () => console.log('joining the Tor network'));
```

`--allow-addons` admits every native addon, and the lock does not reach
child processes or workers started with flags of their own; [The lock,
chosen at launch](protection.md#the-lock-chosen-at-launch) sets out what
it does not cover.

## All of it, in one entry point

An application's entry point that takes the steps of the whole process.
Scopes are left out: they belong where the application hands a session
to a part of its code.

```ts
import { isNetworkLocked, restoreDefaults, Session, useForDefaults, watch } from 'underneath';

// In production, every call fails at once unless the process was started
// with the lock, on Node.js 25 or later:
// node --permission --allow-addons --allow-fs-read=. app.js
const session = new Session({
  name: 'my-app',
  strict: true,
  persist: false,
  requireLock: process.env['NODE_ENV'] === 'production',
});
console.log('locked:', isNetworkLocked());
// `strict` admits nothing outside Tor, so no 'exposure' event comes: a call
// that is refused fails with ERR_UNDERNEATH_REFUSED.

// Node's own fetch, HTTP, HTTPS and WebSocket go through the session.
useForDefaults({ session });
// While moving code over: what still goes around the package.
const stop = watch();

try {
  const response = await fetch('https://example.com/');
  console.log(response.status);
  await response.body?.cancel();
} finally {
  stop();
  restoreDefaults();
  await session.close();
}
```

[`examples/hardened.ts`](../examples/hardened.ts) is a program of the
same steps, ready to run. It asks for the lock with `--require-lock`
rather than by environment, and keeps a redirect from leading to a plain
`http:` address.
