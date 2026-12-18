# The three levels of protection

Installing or importing the package changes nothing in Node.js. What goes
through Tor is what the application sends through the package, and the
application chooses how far that reaches, at three levels. Each says
exactly what it covers. [Hardening an application](hardening.md) takes
them step by step, with the session's gate, in one entry point.

| Level        | What goes through Tor                                           | How           |
| ------------ | --------------------------------------------------------------- | ------------- |
| The library  | what uses the package's modules, but what the gate lets out     | imports       |
| The defaults | also plain `fetch()`, `WebSocket`, and `http.get` with no agent | one call      |
| The lock     | the package's traffic; Node's own networking is refused         | a launch flag |

## The library, by default

Traffic goes through Tor where code uses the package: `underneath/net`,
`tls`, `http`, `https`, `http2`, `dns`, and the package's `fetch`.
`underneath/dgram` reaches this machine and its network alone, through
the gate, since Tor carries no datagrams. Node's
own modules are untouched, and a connection made with them goes
directly. Moving code over is mostly a change of import:

```diff
- import net from 'node:net';
+ import net from 'underneath/net';
```

The package itself opens no socket and looks up no name. It never uses
`node:net`, `node:dns` or `node:dgram` to reach anything.

A connection to a public address, or to a name that the exit relay looks
up, goes through Tor. A connection the application makes on purpose to
this machine or its network, such as to `127.0.0.1`, `localhost`, a
private address, a name that the session's `hosts` or the hosts file
gives a private address, a Unix socket or a named pipe, goes directly,
through the session's gate, and so do the datagrams of
`underneath/dgram`: the gate reports it with
an `'exposure'` event, or refuses it if the session says so.
[Sessions](sessions.md#the-gate) covers the gate and how each name is
reached.

## The defaults, with one call

`useForDefaults()` sets Node's own defaults to go through a session:

- `http.globalAgent` and `https.globalAgent`;
- the global dispatcher that Node's `fetch()` reads, under the keys that
  Node.js 22, 24 and 26 read it from, which undici's
  `setGlobalDispatcher` sets as well.

```ts
import { restoreDefaults, useForDefaults } from 'underneath';

useForDefaults();
try {
  const response = await fetch('https://example.com/'); // Node's own fetch, through Tor
  console.log(response.status);
  await response.body?.cancel();
} finally {
  restoreDefaults();
}
```

Code that uses the defaults then goes through Tor: the global `fetch()`,
and `http.get`, `https.get`, `http.request` and `https.request` called
without an agent of their own. So do libraries that build on them, such
as those that call the global `fetch`, and the undici package's own
`request` and `fetch`, which read the same global dispatcher. These are
settings that Node.js provides for this purpose, not patches, and each
covers its scope completely.

What the switch does not cover:

- code that passes an `agent` or a `dispatcher` of its own keeps it;
- `node:net`, `node:tls`, `node:dns` and `node:dgram`, which have no
  default to set;
- libraries that open their own sockets with `node:net` or `node:tls`,
  or bundle an HTTP client of their own;
- other native addons, and child processes.

`useForDefaults({ session })` sends the defaults through another session.
Calling it again moves them; `restoreDefaults()` puts back what was there
before the first call, each global dispatcher as it was, and
`usingDefaults()` tells whether the switch is in effect: it was called,
and no other code has replaced the defaults since. Nothing calls
`restoreDefaults()` for the application.

## The lock, chosen at launch

Node's permission model can refuse every network call Node.js makes
itself. The package's connections still work under it, because they never
use Node's sockets:

```sh
node --permission --allow-addons --allow-fs-read=. app.js
```

- It needs Node.js 25 or later, where the permission model covers the
  network. Node.js 22 and 24 have no network permission, and Node's own
  `net` connects under `--permission` there.
- A connection Node.js would make itself fails with `ERR_ACCESS_DENIED`
  rather than leave outside Tor: `node:net`, `node:http`, Node's own
  `fetch`, `node:dns` lookups, `node:dgram`, and Unix sockets. The
  package's `underneath/dgram` still reaches private addresses, through
  the gate.
- `--allow-addons` is needed to load the package's native addon, and
  `--allow-fs-read` for the application's files and its `node_modules`.
  The session's state is read and written by the addon itself, which the
  permission model does not limit, so it needs no `--allow-fs-write`.
- Don't pass `--allow-net`, which lifts the lock, or `--permission-audit`,
  in the command line or in `NODE_OPTIONS`, which only reports what the
  permission model would refuse.

`isNetworkLocked()` tells whether the lock holds in this process. A
session can require it with `requireLock: true`, and then fails every
call with `ERR_UNDERNEATH_NOT_LOCKED` without it:

```ts
import { isNetworkLocked, Session } from 'underneath';

console.log('locked:', isNetworkLocked());

const session = new Session({ name: 'my-app', requireLock: true });
try {
  await session.ready();
} catch (error) {
  if ((error as NodeJS.ErrnoException).code === 'ERR_UNDERNEATH_NOT_LOCKED') {
    console.error('start with: node --permission --allow-addons --allow-fs-read=. app.js');
  }
}
```

### What the lock does not cover

Node.js prints a warning for `--allow-addons`:

```text
SecurityWarning: The flag --allow-addons must be used with extreme caution.
It could invalidate the permission model.
```

The warning is accurate. The flag admits every native addon, not only
this package's, and Node.js cannot tell what an addon does. The lock
holds for Node's own networking; it does not cover:

- other native addons in the process, which can open sockets of their
  own;
- child processes, if `--allow-child-process` is given: a child runs
  with the flags it is started with;
- workers given their own `execArgv`.

Within those limits the lock is stricter than anything a library can
enforce from inside the process, because Node.js itself refuses the
connection.

## Finding direct connections with `watch()`

`watch()` reports each connection that Node.js opens itself, around the
package, with a process warning whose code is
`UNDERNEATH_DIRECT_CONNECTION`. It changes nothing and refuses nothing.
It is for finding the code that still uses Node's own networking while
moving it over:

```ts
import { once } from 'node:events';
import nodeNet from 'node:net';
import { watch } from 'underneath';

process.on('warning', (warning) => console.log(warning.name, warning.message));
const stop = watch();

// A connection through Node's own `net`, here to a server of its own on
// this machine, is reported once it connects.
const server = nodeNet.createServer((socket) => socket.end()).listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address() as nodeNet.AddressInfo;
await once(nodeNet.connect(port, '127.0.0.1').resume(), 'close');

stop();
server.close();
```

It sees the connections of `node:net`, `node:tls`, `node:http` and
Node's own `fetch`, through `diagnostics_channel`, as far as the release
of Node.js announces them there: early releases of Node.js 24, such as
24.0, announce only the sockets of `net.connect()`, and miss those of
`new net.Socket()` and `tls.connect()`. It does not see the connections
of other native addons or of child processes, nor what Node.js sends or
looks up without a connection, such as `node:dgram` datagrams and
`node:dns` lookups. It is a help in moving code over, not a guarantee;
the lock is the one that refuses. `watch()` returns a function that
stops the report, including for connections still being made. One
report runs at a time: calling `watch()` again while it runs returns the
same function, and calling it stops the report for every caller.
