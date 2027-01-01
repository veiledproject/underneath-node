<img src="https://raw.githubusercontent.com/veiledproject/underneath-node/main/assets/underneath.svg" alt="" width="96" height="96">

# Underneath for Node.js

[![npm](https://img.shields.io/npm/v/underneath?style=flat-square)](https://www.npmjs.com/package/underneath)
[![CI](https://img.shields.io/github/actions/workflow/status/veiledproject/underneath-node/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/veiledproject/underneath-node/actions/workflows/ci.yml)

> **Where it stands.** Released, on the systems under [Platforms](#platforms).
> Until 1.0, the interface may change between minor releases.
>
> **If your users may be at risk for using Tor,** read
> [Choose how to connect][reaching tor choose how to connect]
> before the first start: by default the network can see that a program
> connects to Tor.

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

## A first connection

```sh
npm install underneath
```

`fetch`, Node's own, through Tor:

```ts
import { fetch } from 'underneath';

const response = await fetch('https://example.com/');
console.log(response.status, await response.text());
```

The server does not learn where the program runs, and its name is never
looked up on this machine. The first connection waits while the client
joins the Tor network, a few seconds or more; later runs start faster.

A connection in the shape of `node:net` changes only the import:

```ts
import { connect } from 'underneath/net';

const socket = connect({ host: 'example.com', port: 80 }, () => {
  socket.end('GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n');
});
socket.on('error', (error) => console.error(error.message));
socket.pipe(process.stdout);
```

This request is plain HTTP, so the relay that connects to the server can
read it, as anyone on the path to a server could without Tor. Use TLS for
anything that should stay private.

[Getting started][getting started]
goes on from here, and shows how to check that a connection went through Tor.

## Install

`npm install underneath`, `pnpm add underneath` and `yarn add underneath`
work the same way, and Yarn's Plug'n'Play needs no extra setting. The
latest LTS release of Node.js is recommended, and
[older ones are supported](#nodejs-versions) back to 22.19. The package is
ES modules with TypeScript declarations, and CommonJS loads it with
`require()`.

npm installs the prebuilt native addon for the platform it runs on, as an
optional dependency, with nothing to compile. If the addon is missing,
[When it does not work][trouble installing and loading]
says why, and
[Check what npm installed][getting started check what npm installed]
how to verify a download.

## Documentation

| Guide                                        | What it covers                                                    |
| -------------------------------------------- | ----------------------------------------------------------------- |
| [Getting started][getting started]           | installing, the first connection, a session                       |
| [The three levels of protection][protection] | what each level covers, and what it does not                      |
| [Hardening an application][hardening]        | every step in order, with one entry point                         |
| [Sessions][sessions]                         | options, events, metrics, the gate, scopes, state                 |
| [Reaching the Tor network][reaching tor]     | bridges, automatic connection, what the network can see           |
| [Onion services][onion services]             | keys, listening, client authorization, floods                     |
| [Moving code over][modules]                  | each module beside Node's own                                     |
| [Errors][errors]                             | every code                                                        |
| [Testing][testing]                           | `underneath/testing`                                              |
| [Web frameworks][frameworks]                 | Express, Fastify, Koa and Hono                                    |
| [Limitations][limitations]                   | what the package does not protect against, and what it leaves out |
| [When it does not work][trouble]             | what you see, what it means, what to do                           |

- [The API reference](https://underneath.dev/node/api/), generated from
  the package's declarations, which editors also show on hover.
- <a id="examples"></a>[Examples][examples]:
  small programs, most of them counterparts of an example of Underneath for
  Rust.
- [CHANGELOG.md][changelog]
  lists what each release changes.
- **Using a coding agent?** Point it to the
  [Underneath skill][skill]:
  what to know to write correct, leak-free code with this package.
  [Getting started][getting started with a coding agent]
  says how to make an agent read it.

On `main`, these documents may be ahead of the last release. Those of the
version you use are in its package, under `node_modules/underneath/docs`, and
in the repository at its tag.

## What it does

| Feature                         | What you get                                                                                                                       | Guide                                                    |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Connections in Node's own shape | `net`, `tls`, `http`, `https`, `http2`, mostly by changing an import                                                               | [Moving code over][modules]                              |
| `fetch`                         | Node's own `fetch`, through Tor, and a `Dispatcher` that takes undici's options                                                    | [`fetch`][modules fetch and dispatcher]                  |
| Lookups that stay private       | names are looked up by the exit relay, never on this machine                                                                       | [`dns`][modules underneathdns and underneathdnspromises] |
| Libraries that take an agent    | axios, got, node-fetch and ws                                                                                                      | [Agents][modules libraries that take an agent]           |
| Onion services                  | servers reached through Tor with no public address and no open port, for named clients alone if you want                           | [Onion services][onion services]                         |
| Web frameworks                  | Express, Fastify, Koa and Hono on an onion address                                                                                 | [Frameworks][frameworks]                                 |
| A gate                          | every step of the application's outside Tor is reported or refused                                                                 | [The gate][sessions the gate]                            |
| Scopes                          | circuits, exit relays and rules for one user or one part of the code                                                               | [Scopes][sessions scopes]                                |
| Metrics                         | how a session's connections fare, for an application that shows it                                                                 | [Metrics][sessions metrics]                              |
| Networks that block Tor         | obfs4, webtunnel, meek, dnstt and snowflake bridges built in, with no program to install, and a session that finds a way by itself | [Reaching the Tor network][reaching tor]                 |
| UDP on the local network        | `dgram`, through the gate                                                                                                          | [`dgram`][modules underneathdgram]                       |
| Tests with no network           | a session in memory, with faults on demand                                                                                         | [Testing][testing]                                       |

Where a connection goes:

| Destination                                                                                  | Goes                                    |
| -------------------------------------------------------------------------------------------- | --------------------------------------- |
| A name or a public address                                                                   | through Tor                             |
| Another local name, such as `printer` or `nas.local`                                         | nowhere: it fails, and no relay sees it |
| An onion address                                                                             | through Tor, to the onion service       |
| `localhost`, a private address, a name the hosts file gives one, a Unix socket, a named pipe | directly, if the gate allows it         |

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

[Reaching the Tor network][reaching tor]
has the options, events and limits, and what each way shows to the network.

## Three levels of protection

None is forced, and nothing changes in Node.js until the application asks:

| Level                       | How                                                                                            | What goes through Tor                                                                | What still goes directly                                                                                                                              |
| --------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **The library**, by default | import the package's modules                                                                   | what uses them                                                                       | Node's own modules, and what uses them                                                                                                                |
| **The defaults**            | call `useForDefaults()`                                                                        | also the global `fetch()` and `WebSocket`, and `http.get` and the like with no agent | `net`, `tls`, `http2`, `dns`, `dgram`, code with an agent of its own, worker threads that have not called it, other native addons and child processes |
| **The lock**                | start with `node --permission --allow-addons --allow-fs-read=. app.js`, on Node.js 25 or later | the package's connections                                                            | other native addons, child processes, and workers given flags of their own; Node.js refuses the rest itself                                           |

A session also reports every step of the application's outside Tor with its
`'exposure'` event, or refuses them all with `strict: true`.
[Hardening an application][hardening]
takes every step in order.

## A short tour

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

## Platforms

| System                     | Architectures                                       |
| -------------------------- | --------------------------------------------------- |
| Linux, glibc 2.17 or later | x64, arm64, ppc64le, s390x, and armv7 on Node.js 22 |
| Linux, musl                | x64, arm64                                          |
| macOS                      | arm64, x64                                          |
| Windows                    | x64, arm64                                          |

<a id="nodejs-versions"></a>

The package is developed on the latest LTS release of Node.js, which is the
one to choose. Newer releases are supported too, and older ones back to 22.19,
except the 23 line. The tests run on 22, 24 and 26. On armv7, use Node.js 22,
the last line published for it. The lock needs Node.js 25 or later, where
Node's permission model covers the network.

## Limits

- Tor hides who connects, not what is sent: a cookie, an account or plain
  HTTP can still tell who is there.
- Only what goes through the package goes through Tor. Node's own modules and
  other libraries connect directly, unless a level above covers them.
- Reaching Tor takes direct connections, which carry nothing of the
  application's but show the network that Tor is used, unless a bridge hides it.
- Tor carries no UDP, and is slower than a direct connection.

[Limitations][limitations]
has them all, and what each observer sees.

## Versions

The package follows Semantic Versioning for its own interface, by
[these rules][contributing versions].
Each release names the version of Underneath it is built on, in the changelog
and at run time as `version.core`.

## Contributing

- [CONTRIBUTING.md][contributing]
  explains how to build, test and change it.
- [SECURITY.md][security]
  says how to report a vulnerability privately.
- A question that is no fault can be asked in an
  [issue](https://github.com/veiledproject/underneath-node/issues). There may
  be no answer.

## Licence

MIT; see [LICENSE][license].

Tor is a trademark of [The Tor Project](https://www.torproject.org); all
rights reserved. This project is not endorsed or sponsored by, or
affiliated with, the Tor Project. Node.js is
a trademark of the OpenJS Foundation.

Maintainers: see [MAINTAINERS.md][maintainers].

[changelog]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/CHANGELOG.md
[contributing]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/CONTRIBUTING.md
[contributing versions]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/CONTRIBUTING.md#versions
[errors]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/errors.md
[examples]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/examples/README.md
[frameworks]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/frameworks.md
[getting started]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/getting-started.md
[getting started check what npm installed]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/getting-started.md#check-what-npm-installed
[getting started with a coding agent]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/getting-started.md#with-a-coding-agent
[hardening]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/hardening.md
[license]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/LICENSE
[limitations]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/limitations.md
[maintainers]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/MAINTAINERS.md
[modules]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/modules.md
[modules fetch and dispatcher]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/modules.md#fetch-and-dispatcher
[modules libraries that take an agent]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/modules.md#libraries-that-take-an-agent
[modules underneathdgram]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/modules.md#underneathdgram
[modules underneathdns and underneathdnspromises]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/modules.md#underneathdns-and-underneathdnspromises
[onion services]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/onion-services.md
[protection]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/protection.md
[reaching tor]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/reaching-tor.md
[reaching tor choose how to connect]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/reaching-tor.md#choose-how-to-connect
[security]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/SECURITY.md
[sessions]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/sessions.md
[sessions metrics]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/sessions.md#metrics
[sessions scopes]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/sessions.md#scopes
[sessions the gate]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/sessions.md#the-gate
[skill]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/skills/underneath/SKILL.md
[testing]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/testing.md
[trouble]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/trouble.md
[trouble installing and loading]: https://github.com/veiledproject/underneath-node/blob/v0.2.10/docs/trouble.md#installing-and-loading
