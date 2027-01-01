# Getting started

You need Node.js, best in its latest LTS release, on one of the
[platforms supported](limitations.md#platforms), and a project with a
`package.json`. Older releases of Node.js are supported back to 22.19, except
the 23 line. At the end, a program of yours has fetched a page through Tor.

**If the use of Tor may put your users at risk,** read
[Choose how to connect](reaching-tor.md#choose-how-to-connect) first. By
default the first connection goes to Tor's public relays, and whoever watches
the network can see that. Installing the package connects to npm alone, and
importing it connects to nothing.

## Install

```sh
npm install underneath
```

pnpm (`pnpm add underneath`) and Yarn (`yarn add underneath`) work the
same way, and Yarn's Plug'n'Play needs no extra setting. npm installs the
prebuilt native addon for the platform it runs on, as an optional
dependency. Nothing is compiled, and no script runs at install time.

The package is written in TypeScript and ships its declarations. It is
made of ES modules, which CommonJS code loads with `require()` as well,
through Node's `require(esm)`:

```ts
import { fetch } from 'underneath';
import net from 'underneath/net';
```

```ts no-run
const { fetch } = require('underneath');
const net = require('underneath/net');
```

Each module has a default export and named exports, as Node's own
modules have.

| Module                    | Has the shape of                   |
| ------------------------- | ---------------------------------- |
| `underneath`              | sessions, `fetch`, onion keys      |
| `underneath/net`          | `node:net`                         |
| `underneath/tls`          | `node:tls`                         |
| `underneath/http`         | `node:http`                        |
| `underneath/https`        | `node:https`                       |
| `underneath/http2`        | `node:http2`                       |
| `underneath/dgram`        | `node:dgram`, on the local network |
| `underneath/dns`          | `node:dns`                         |
| `underneath/dns/promises` | `node:dns/promises`                |
| `underneath/testing`      | a session for tests, in memory     |

### Check what npm installed

npm records for each package which workflow of which repository built it. In
your project's folder, this compares the signatures and that record for
everything installed:

```sh
npm audit signatures
```

It shows that the files are those npm got from the project's release
workflow. It does not show that the code is free of faults.

## The first connection

`underneath/net` connects as `node:net` does:

```ts
import { connect } from 'underneath/net';

const socket = connect({ host: 'example.com', port: 80 }, () => {
  socket.end('GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n');
});
socket.setEncoding('utf8');
socket.on('data', (chunk: string) => process.stdout.write(chunk));
socket.on('error', (error) => console.error(error.message));
```

This is ordinary networking code, and the connection is anonymous: the
name is never looked up on this machine, and the server does not learn
where the program runs. The connection travels through Tor, the Tor
client built into the package. There is no daemon to run and no proxy to
configure.

The first connection of a process takes longer than the rest, since the
client first joins the Tor network: a few seconds, or up to a minute on a
slow network. It is faster on the next run, from what the session kept of this
one. If nothing comes, see [When it does not work](trouble.md).

The request above is plain HTTP, so the relay that connects to the
server on the program's behalf, the exit relay, can read it, as anyone
on the path to a server could without Tor. Use TLS for anything that
should stay private.

## fetch

The package's `fetch` is Node's own `fetch`, with its connections made
through Tor:

```ts
import { fetch } from 'underneath';

const response = await fetch('https://example.com/');
console.log(response.status, response.headers.get('content-type'));
console.log(await response.text());
```

It takes the same arguments as the global `fetch` and returns the same
`Response`. TLS, HTTP/1.1 and HTTP/2 are Node's own; only the connection
underneath is this package's.

### Check that it went through Tor

The Tor Project has a page that says whether a request came from an exit
relay:

```ts
import { fetch } from 'underneath';

const response = await fetch('https://check.torproject.org/api/ip');
console.log(await response.text());
```

It prints a line such as `{"IsTor":true,"IP":"192.0.2.7"}`, with the address of
the exit relay. Your own address there would mean that the request did not go
through the package. The page may not know a new relay yet: `false` beside an
address that is not yours is no leak.

## A session

Every connection goes through a session: the Tor client, with the rules
for what may go around it. The modules use `defaultSession` unless a call
names another, as `node:http` uses `http.globalAgent`. An application
that keeps state between runs gives its own name:

```ts
import { fetch, Session } from 'underneath';

const session = new Session({ name: 'my-app' });
session.on('ready', () => console.log('ready to connect'));

const response = await fetch('https://example.com/', { session });
console.log(response.status);
await response.body?.cancel();
```

The functions that connect or listen, and `dns.lookup`, take a `session`
option, as Node's take an `agent`. For the other lookups, such as `resolve4`
and `reverse`, make a DNS `Resolver` with the session: the functions of the
module use the default session. A session does nothing until it is first used. Its name keeps
its state apart from other applications' state, so the next run of the
same application connects faster. [Sessions](sessions.md) covers the
options.

## Closing

A session closes when the process exits, with no call needed. A signal such
as Ctrl-C ends the process without closing it, unless the application
handles the signal, as [Sessions](sessions.md#closing-and-exit) shows.
Close one earlier with `close()`, or with `await using`, which closes it at the end
of the block:

```ts
import { fetch, Session } from 'underneath';

await using session = new Session({ name: 'my-app' });
const response = await fetch('https://example.com/', { session });
console.log(response.status);
await response.body?.cancel();
```

`await using` needs Node.js 24.5 or later, or a compiler that lowers it
to plain JavaScript, as TypeScript does for an older `target`. Node.js 24.0 to
24.4 may leave the session open where a function inside the block uses it. On
those and on Node.js 22, call `close()` in a `finally` block instead.

Closing seals what the session keeps for the next run. A script ends on
its own once its sockets have closed: an idle session does not keep the
event loop alive.

## Undo it

`npm uninstall underneath` removes the package. What sessions kept for the
next run stays in the user's cache folder: before you uninstall, delete it with
[`purge()`](sessions.md#deleting-what-is-kept), which also deletes the onion
keys kept under that name, and their addresses with them. The name is
`'default'` for calls that named no session.

## Examples

The repository's
[`examples`](https://github.com/veiledproject/underneath-node/tree/v0.2.10/examples)
folder holds small programs that use the package as an application does:
fetching a page with `underneath/net` and with `fetch`, an echo server,
and an echo server on an onion address with a client for it, each the
counterpart of an example of Underneath for Rust; `hardened.ts`,
which fetches a page with every level of protection; and `automatic.ts`,
which finds a way to Tor from wherever it runs.

## With a coding agent

The package holds a skill for coding agents, in the format of
[agentskills.io](https://agentskills.io): what to know to write correct,
leak-free code with it. An agent does not find it in `node_modules` by
itself, and reaches for the global `fetch`, which connects directly. Link
or copy `node_modules/underneath/skills/underneath` to where your agent
reads skills, or add this line to the instructions it reads in your
project:

```text
Before writing code that uses the network, read node_modules/underneath/skills/underneath/SKILL.md.
```

## Next

- [When it does not work](trouble.md): what you see, and what to do.
- [The three levels of protection](protection.md): what goes through Tor,
  and how to make sure nothing else leaves.
- [Moving code over](modules.md) from `node:net`, `http` and `fetch`.
- [Onion services](onion-services.md): a server on an onion address.
- [Testing](testing.md) code that uses the package, with no network.
