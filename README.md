<img src="https://raw.githubusercontent.com/veiledproject/underneath-node/main/assets/underneath.svg" alt="" width="96" height="96">

# Underneath for Node.js

[![npm](https://img.shields.io/npm/v/underneath?style=flat-square)](https://www.npmjs.com/package/underneath)
[![CI](https://img.shields.io/github/actions/workflow/status/veiledproject/underneath-node/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/veiledproject/underneath-node/actions/workflows/ci.yml)

**Website: [underneath.dev/node](https://underneath.dev/node)**

Underneath for Node.js gives Node.js programs networking in which every
connection is anonymous by default: the servers a program reaches don't
learn where it runs, and no single point along the way sees both ends.
Code keeps Node's own interfaces, `net`, `tls`, `http`, `dns` and
`fetch`, mostly by changing an import, and `npm install underneath` is all
it takes, with no compiler, no daemon and no proxy to configure.

Every connection to the internet travels through Tor™, with the Tor
client built in; one the application makes on purpose to its own machine
or network goes directly, through a gate that reports or refuses it. The
package never changes Node's own networking unless the application asks,
either with one call for Node's defaults or by locking out every other
connection with Node's permission model.

It is built on [Underneath](https://github.com/veiledproject/underneath),
the networking library for Rust.

> Until 1.0, the interface may change between minor releases. The
> [limitations](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/limitations.md)
> say what the package does not protect against.

## What it does

| Feature                         | What you get                                                                                                                       | Guide                                                                                                                          |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Connections in Node's own shape | `net`, `tls`, `http`, `https`, `http2`, mostly by changing an import                                                               | [Moving code over](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/modules.md)                              |
| `fetch`                         | Node's own `fetch`, through Tor, and a `Dispatcher` that takes undici's options                                                    | [`fetch`](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/modules.md#fetch-and-dispatcher)                  |
| Lookups that stay private       | names are looked up by the exit relay, never on this machine                                                                       | [`dns`](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/modules.md#underneathdns-and-underneathdnspromises) |
| Libraries that take an agent    | axios, got, node-fetch and ws                                                                                                      | [Agents](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/modules.md#libraries-that-take-an-agent)           |
| Onion services                  | servers reached through Tor with no public address and no open port, for named clients alone if you want                           | [Onion services](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/onion-services.md)                         |
| Web frameworks                  | Express, Fastify, Koa and Hono on an onion address                                                                                 | [Frameworks](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/frameworks.md)                                 |
| A gate                          | every step of the application's outside Tor is reported or refused                                                                 | [The gate](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/sessions.md#the-gate)                            |
| Scopes                          | circuits, exit relays and rules for one user or one part of the code                                                               | [Scopes](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/sessions.md#scopes)                                |
| Metrics                         | how a session's connections fare, for an application that shows it                                                                 | [Metrics](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/sessions.md#metrics)                              |
| Networks that block Tor         | obfs4, webtunnel, meek, dnstt and snowflake bridges built in, with no program to install, and a session that finds a way by itself | [Reaching the Tor network](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/reaching-tor.md)                 |
| UDP on the local network        | `dgram`, through the gate                                                                                                          | [`dgram`](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/modules.md#underneathdgram)                       |
| Tests with no network           | a session in memory, with faults on demand                                                                                         | [Testing](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/testing.md)                                       |

Where a connection goes:

| Destination                                                                                  | Goes                              |
| -------------------------------------------------------------------------------------------- | --------------------------------- |
| A name or a public address                                                                   | through Tor                       |
| An onion address                                                                             | through Tor, to the onion service |
| `localhost`, a private address, a name the hosts file gives one, a Unix socket, a named pipe | directly, if the gate allows it   |

How a session reaches Tor, set with its option `reach`:

| `reach`                        | Connects by                                                                                | Use it                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `'direct'`, the default        | Tor's public relays                                                                        | where nothing blocks Tor                                                 |
| `'automatic'`                  | the relays, then bridges the Tor Project gives for the user's country, until one way works | wherever the user may be                                                 |
| `{ mode: 'bridges', bridges }` | the bridges given, and nothing else                                                        | where the use of Tor is to be hidden, with a bridge that has a transport |

The bridges it supports:

| Transport            | Built in                            | Looks to the network like  |
| -------------------- | ----------------------------------- | -------------------------- |
| obfs4                | yes                                 | random bytes               |
| webtunnel            | yes                                 | a visit to a website       |
| meek                 | yes                                 | a visit to a large website |
| dnstt                | yes                                 | names being looked up      |
| snowflake            | yes                                 | a call between browsers    |
| none, a plain bridge | yes                                 | Tor                        |
| conjure, others      | no: the application gives a program | depends on the transport   |

[Reaching the Tor network](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/reaching-tor.md)
has the options, events and limits, and what each way shows to the network.

## Install

```sh
npm install underneath
```

It needs Node.js 22.19 or later on the 22 line, or 24 or later, on the
platforms listed under [Platforms](#platforms).

npm installs the prebuilt native addon for the platform it runs on.
`pnpm add underneath` and `yarn add underneath` work the same way, and
Yarn's Plug'n'Play needs no extra setting. The package is ES modules with
TypeScript declarations, and CommonJS loads it with `require()`.

## A short tour

A connection, in the shape of `node:net`:

```ts
import { connect } from 'underneath/net';

const socket = connect({ host: 'example.com', port: 80 }, () => {
  socket.end('GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n');
});
socket.on('error', (error) => console.error(error.message));
socket.pipe(process.stdout);
```

The name is never looked up on this machine, and the server does not
learn where the program runs. The request is plain HTTP, so the relay
that connects to the server can read it, as anyone on the path to a
server could without Tor; use TLS for anything that should stay private.

`fetch`, Node's own, through Tor:

```ts
import { fetch } from 'underneath';

const response = await fetch('https://example.com/');
console.log(response.status, await response.text());
```

The first connection waits while the client joins the Tor network, a few
seconds or more; later runs start faster.

A server on an onion address, reachable through Tor with no public
address and no open port. `'listening'` fires once the address is
published, which takes from seconds to minutes:

```ts
import { Session } from 'underneath';
import { createServer } from 'underneath/http';

const session = new Session({ name: 'my-site' });
const key = await session.keepOnionKey('web'); // the same address on every run
const server = createServer({ session }, (req, res) => {
  res.end('hello from an onion service\n');
});
server.on('error', (error) => console.error(error.message));
server.listen({ port: 80, onion: { key } }, () => {
  console.log(`listening on http://${key.address}/`);
});
```

Express, Fastify, Koa and Hono serve on an onion address the same way,
through `createServer`, as the guide shows.

Tests run in memory, with no network and no Tor:

```ts
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fetch } from 'underneath';
import { TestSession } from 'underneath/testing';

const api = createServer((req, res) => res.end('ok'));
const session = new TestSession({ routes: { 'api.example.com:80': api } });

const response = await fetch('http://api.example.com/', { session });
assert.equal(await response.text(), 'ok');
await session.close();
```

## Three levels of protection

None is forced, and nothing changes in Node.js until the application asks:

| Level                       | How                                                                                            | What goes through Tor                                                                | What still goes directly                                                                                    |
| --------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| **The library**, by default | import the package's modules                                                                   | what uses them                                                                       | Node's own modules, and what uses them                                                                      |
| **The defaults**            | call `useForDefaults()`                                                                        | also the global `fetch()` and `WebSocket`, and `http.get` and the like with no agent | `net`, `tls`, `http2`, `dns`, code with an agent of its own, and worker threads that have not called it     |
| **The lock**                | start with `node --permission --allow-addons --allow-fs-read=. app.js`, on Node.js 25 or later | the package's connections                                                            | other native addons, child processes, and workers given flags of their own; Node.js refuses the rest itself |

The library, with a session that reports every step outside Tor, and one that
refuses them all with `ERR_UNDERNEATH_REFUSED`:

```ts
import { Session } from 'underneath';

const session = new Session({ name: 'my-app' });
session.on('exposure', ({ exposure, to }) => console.warn(`outside Tor: ${exposure} to ${to}`));

const strict = new Session({ name: 'my-strict-app', strict: true });
```

The defaults, which patch nothing, and which `restoreDefaults()` puts back:

```ts
import { useForDefaults } from 'underneath';

useForDefaults();
const response = await fetch('https://example.com/'); // Node's own fetch, through Tor
```

A session with `requireLock: true` refuses to start without the lock, and
`watch()` reports the connections Node.js still opens itself while code
moves over. [The three levels of protection](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/protection.md)
says exactly what each covers,
[Hardening an application](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/hardening.md)
takes every step in order, and
[`examples/hardened.ts`](https://github.com/veiledproject/underneath-node/blob/v0.2.10/examples/hardened.ts)
puts them in one program.

## Platforms

npm installs the native addon for the platform it runs on, as an optional
dependency, with nothing to compile:

| System                     | Architectures                                       |
| -------------------------- | --------------------------------------------------- |
| Linux, glibc 2.17 or later | x64, arm64, ppc64le, s390x, and armv7 on Node.js 22 |
| Linux, musl                | x64, arm64                                          |
| macOS                      | arm64, x64                                          |
| Windows                    | x64, arm64                                          |

If npm left the addon out, as with `--omit=optional`, or when a lockfile
was made on another platform, the first call that needs the addon fails
with `ERR_UNDERNEATH_BINARY` and a message that says how to install it;
`loadNative()` makes that check at start.

## Node.js versions

The package needs Node.js 22.19 or later on the 22 line, or 24 or later,
and is tested on Node.js 22, 24 and 26. The lock needs Node.js 25 or later, where Node's permission model
covers the network.

## Versions

The package has its own version, under Semantic Versioning for its own
interface; it does not follow the version of Underneath. Each release
names the version of Underneath it is built on: in
[CHANGELOG.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/CHANGELOG.md),
in the title of its
[release](https://github.com/veiledproject/underneath-node/releases),
and at run time as `version.core`. Before installing,
`npm view underneath underneath.core` shows it.
[CONTRIBUTING.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/CONTRIBUTING.md#versions)
gives the rules for each number.

## Examples

Small programs in
[`examples`](https://github.com/veiledproject/underneath-node/tree/v0.2.10/examples).
The first five are each the counterpart of an example of Underneath for
Rust; the last two are of Node.js alone:

| Example                                                                                                     | What it does                                                              |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [`fetch.ts`](https://github.com/veiledproject/underneath-node/blob/v0.2.10/examples/fetch.ts)               | Fetches a web page over plain HTTP with `underneath/net`                  |
| [`fetch-https.ts`](https://github.com/veiledproject/underneath-node/blob/v0.2.10/examples/fetch-https.ts)   | Fetches a web page over HTTPS with `fetch`                                |
| [`echo-server.ts`](https://github.com/veiledproject/underneath-node/blob/v0.2.10/examples/echo-server.ts)   | An echo server on loopback, which the session reports                     |
| [`onion-server.ts`](https://github.com/veiledproject/underneath-node/blob/v0.2.10/examples/onion-server.ts) | An echo server on an onion address that stays the same each run           |
| [`onion-client.ts`](https://github.com/veiledproject/underneath-node/blob/v0.2.10/examples/onion-client.ts) | Connects to an onion address, such as `onion-server`'s                    |
| [`hardened.ts`](https://github.com/veiledproject/underneath-node/blob/v0.2.10/examples/hardened.ts)         | Fetches a page with every level of protection, through Node's own `fetch` |
| [`automatic.ts`](https://github.com/veiledproject/underneath-node/blob/v0.2.10/examples/automatic.ts)       | Fetches a page from wherever it runs, and shows the ways to Tor it tries  |

From a clone of the repository, build the package and its addon as
[CONTRIBUTING.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/CONTRIBUTING.md#building)
says, then run one with `node examples/fetch.ts example.com`, on Node.js
24 or later, which runs TypeScript and `await using` as they are.

## Documentation

| Guide                                                                                                              | What it covers                                                    |
| ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| [Getting started](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/getting-started.md)           | installing, the first connection, a session                       |
| [The three levels of protection](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/protection.md) | what each level covers, and what it does not                      |
| [Hardening an application](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/hardening.md)        | every step in order, with one entry point                         |
| [Sessions](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/sessions.md)                         | options, events, metrics, the gate, scopes, state                 |
| [Reaching the Tor network](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/reaching-tor.md)     | bridges, automatic connection, what the network can see           |
| [Onion services](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/onion-services.md)             | keys, listening, client authorization, floods                     |
| [Moving code over](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/modules.md)                  | each module beside Node's own                                     |
| [Errors](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/errors.md)                             | every code                                                        |
| [Testing](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/testing.md)                           | `underneath/testing`                                              |
| [Web frameworks](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/frameworks.md)                 | Express, Fastify, Koa and Hono                                    |
| [Limitations](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/limitations.md)                   | what the package does not protect against, and what it leaves out |

- [The API reference](https://underneath.dev/node/api/), generated from
  the package's declarations, which editors also show on hover; each
  [release](https://github.com/veiledproject/underneath-node/releases)
  carries it too.
- [CHANGELOG.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/CHANGELOG.md)
  lists what each release changes.
- **Using a coding agent?** Point it to the
  [Underneath skill](https://github.com/veiledproject/underneath-node/blob/v0.2.10/skills/underneath/SKILL.md):
  what to know to write correct, leak-free code with this package.
  [Getting started](https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/getting-started.md#with-a-coding-agent)
  says how to make an agent read it.

## Contributing

See [CONTRIBUTING.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/CONTRIBUTING.md).
Report a vulnerability privately, as
[SECURITY.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/SECURITY.md)
says.

## Licence

MIT; see [LICENSE](https://github.com/veiledproject/underneath-node/blob/v0.2.10/LICENSE).

Tor is a trademark of [The Tor Project](https://www.torproject.org); all
rights reserved. This project is not endorsed or sponsored by, or
affiliated with, the Tor Project. Node.js is
a trademark of the OpenJS Foundation.

Maintainers: see [MAINTAINERS.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/MAINTAINERS.md).
