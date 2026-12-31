# The three levels of protection

Installing or importing the package changes nothing in Node.js. What goes
through Tor is what the application sends through the package, and the
application chooses how far that reaches, at three levels. Each says
exactly what it covers. [Hardening an application](hardening.md) takes
them step by step, with the session's gate, in one entry point.

| Level                                       | How                                         | Node.js        |
| ------------------------------------------- | ------------------------------------------- | -------------- |
| [The library](#the-library-by-default)      | imports of the package's modules            | 22.19 or later |
| [The defaults](#the-defaults-with-one-call) | one call, `useForDefaults()`                | 22.19 or later |
| [The lock](#the-lock-chosen-at-launch)      | launch flags, `--permission --allow-addons` | 25 or later    |

What becomes of a connection at each level:

| Made with                                                                                          | The library | The defaults | The lock                                 |
| -------------------------------------------------------------------------------------------------- | ----------- | ------------ | ---------------------------------------- |
| The package's modules, its `fetch`, its agents and `Dispatcher`                                    | through Tor | through Tor  | through Tor                              |
| The global `fetch()` and `WebSocket`                                                               | **direct**  | through Tor  | refused, unless the defaults are set too |
| `http.get`, `https.request` and the like with no agent                                             | **direct**  | through Tor  | refused, unless the defaults are set too |
| A library that uses these                                                                          | **direct**  | through Tor  | refused, unless the defaults are set too |
| An agent or a dispatcher of Node's or undici's, passed by the code                                 | **direct**  | **direct**   | refused                                  |
| `node:net`, `node:tls`, `node:http2`, `node:dns`, `node:dgram`                                     | **direct**  | **direct**   | refused                                  |
| The global `fetch()` and the like in a worker thread that has not called `useForDefaults()` itself | **direct**  | **direct**   | refused                                  |
| Another native addon, a child process, or a worker given flags of its own                          | **direct**  | **direct**   | **direct**                               |

"Through Tor" is about the internet: what the application sends on purpose
to this machine or its network goes directly, through the session's
[gate](sessions.md#the-gate).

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

A connection the application makes on purpose to this machine or its
network goes directly, through the session's gate, and so do the datagrams
of `underneath/dgram`: the gate reports it with an `'exposure'` event, or
refuses it if the session says so. [The gate](sessions.md#the-gate) has the
table of how each destination is reached.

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
- `node:net`, `node:tls`, `node:http2`, `node:dns` and `node:dgram`, which
  have no default to set;
- **worker threads**: each has defaults of its own, so call
  `useForDefaults()` in each worker too;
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

| Flag                 |                                                                                     |
| -------------------- | ----------------------------------------------------------------------------------- |
| `--permission`       | refuses what Node.js would do itself: network calls fail with `ERR_ACCESS_DENIED`   |
| `--allow-addons`     | needed, to load the package's native addon                                          |
| `--allow-fs-read`    | needed, for the application's files and its `node_modules`                          |
| `--allow-fs-write`   | not needed for the session's state, which the addon writes itself                   |
| `--allow-worker`     | needed only for worker threads, which stay locked unless given their own `execArgv` |
| `--allow-net`        | **don't pass it**: it lifts the lock                                                |
| `--permission-audit` | **don't pass it**, here or in `NODE_OPTIONS`: it only reports what would be refused |

Refused are `node:net`, `node:http`, Node's own `fetch`, the lookups of
`node:dns`, `node:dgram` and Unix sockets. The package's
`underneath/dgram` still reaches private addresses, through the gate.
Node.js 22 and 24 have no network permission, so under `--permission`
Node's own `net` still connects there.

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
- workers given their own `execArgv`, even an empty list, if
  `--allow-worker` is given. Without that flag no worker starts.

Within those limits the lock is stricter than anything a library can
enforce from inside the process, because Node.js itself refuses the
connection.

## Finding direct connections with watch()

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

| It reports                          | It misses                                                                                            |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `node:net`, `node:tls`, `node:http` | other native addons, and child processes                                                             |
| Node's own `fetch`                  | `node:dgram` datagrams and `node:dns` lookups                                                        |
|                                     | connections made in a worker thread: call `watch()` in each                                          |
|                                     | an attempt that fails: a connection is reported once it is made                                      |
|                                     | on early releases of Node.js 24, such as 24.0, the sockets of `new net.Socket()` and `tls.connect()` |

It is a help in moving code over, not a guarantee; the lock is the one
that refuses. `watch()` returns a function that
stops the report, including for connections still being made. One
report runs at a time: calling `watch()` again while it runs returns the
same function, and calling it stops the report for every caller.
