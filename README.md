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
> [limitations](https://github.com/veiledproject/underneath-node/blob/main/docs/limitations.md)
> say what the package does not protect against.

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

None is forced, and each says exactly what it covers.

1. **The library, by default.** Traffic goes through Tor where code uses
   the package's modules: `underneath/net`, `tls`, `http`, `https`,
   `http2`, `dns` and its `fetch`; `underneath/dgram` reaches this
   machine and its network alone, through the gate, since Tor carries no
   datagrams. Node's own modules are untouched. The session's gate
   reports each step outside Tor, such as to loopback or a Unix socket,
   and refuses those the application names, or all of them:

   ```ts
   import { Session } from 'underneath';

   const session = new Session({ name: 'my-app', strict: true });
   session.on('exposure', ({ exposure, to }) => console.warn(`outside Tor: ${exposure} to ${to}`));
   ```

2. **The defaults, with one call.** `useForDefaults()` sets Node's own
   defaults, `http.globalAgent`, `https.globalAgent` and the global
   dispatcher of `fetch()` and `WebSocket`, to go through Tor, at run
   time and without patching anything. Dependencies that use them follow,
   with no change of their own. Code that passes an agent or a dispatcher
   of its own keeps it, and `net`, `tls` and `dns` are not touched.
   `restoreDefaults()` undoes it.

   ```ts
   import { useForDefaults } from 'underneath';

   useForDefaults();
   const response = await fetch('https://example.com/'); // Node's own fetch, through Tor
   ```

3. **The lock, chosen at launch.** On Node.js 25 or later,
   `node --permission --allow-addons --allow-fs-read=. app.js` makes
   Node.js refuse every network call it would make itself, with
   `ERR_ACCESS_DENIED`, while the package's connections still work. A
   session with `requireLock: true` refuses to start without it.
   `--allow-addons` admits every native addon, not only this one, and the
   lock does not reach child processes or workers given their own flags.

`watch()` reports the connections Node.js still opens itself, as far as
Node.js announces them, while code moves over. [Hardening an application](https://github.com/veiledproject/underneath-node/blob/main/docs/hardening.md)
takes every step in order, and
[`examples/hardened.ts`](https://github.com/veiledproject/underneath-node/blob/main/examples/hardened.ts)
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
[CHANGELOG.md](https://github.com/veiledproject/underneath-node/blob/main/CHANGELOG.md),
in the title of its
[release](https://github.com/veiledproject/underneath-node/releases),
and at run time as `version.core`. Before installing,
`npm view underneath underneath.core` shows it.
[CONTRIBUTING.md](https://github.com/veiledproject/underneath-node/blob/main/CONTRIBUTING.md#versions)
gives the rules for each number.

## Examples

Small programs in
[`examples`](https://github.com/veiledproject/underneath-node/tree/main/examples).
The first five are each the counterpart of an example of Underneath for
Rust; `hardened.ts` is of Node.js alone:

| Example                                                                                                  | What it does                                                              |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [`fetch.ts`](https://github.com/veiledproject/underneath-node/blob/main/examples/fetch.ts)               | Fetches a web page over plain HTTP with `underneath/net`                  |
| [`fetch-https.ts`](https://github.com/veiledproject/underneath-node/blob/main/examples/fetch-https.ts)   | Fetches a web page over HTTPS with `fetch`                                |
| [`echo-server.ts`](https://github.com/veiledproject/underneath-node/blob/main/examples/echo-server.ts)   | An echo server on loopback, which the session reports                     |
| [`onion-server.ts`](https://github.com/veiledproject/underneath-node/blob/main/examples/onion-server.ts) | An echo server on an onion address that stays the same each run           |
| [`onion-client.ts`](https://github.com/veiledproject/underneath-node/blob/main/examples/onion-client.ts) | Connects to an onion address, such as `onion-server`'s                    |
| [`hardened.ts`](https://github.com/veiledproject/underneath-node/blob/main/examples/hardened.ts)         | Fetches a page with every level of protection, through Node's own `fetch` |

From a clone of the repository, build the package and its addon as
[CONTRIBUTING.md](https://github.com/veiledproject/underneath-node/blob/main/CONTRIBUTING.md#building)
says, then run one with `node examples/fetch.ts example.com`, on Node.js
24 or later, which runs TypeScript and `await using` as they are.

## Documentation

- The guide:
  [getting started](https://github.com/veiledproject/underneath-node/blob/main/docs/getting-started.md),
  [the three levels of protection](https://github.com/veiledproject/underneath-node/blob/main/docs/protection.md),
  [hardening an application](https://github.com/veiledproject/underneath-node/blob/main/docs/hardening.md),
  [sessions](https://github.com/veiledproject/underneath-node/blob/main/docs/sessions.md),
  [onion services](https://github.com/veiledproject/underneath-node/blob/main/docs/onion-services.md),
  [moving code over](https://github.com/veiledproject/underneath-node/blob/main/docs/modules.md)
  from Node's own modules,
  [errors](https://github.com/veiledproject/underneath-node/blob/main/docs/errors.md),
  [testing](https://github.com/veiledproject/underneath-node/blob/main/docs/testing.md),
  [web frameworks](https://github.com/veiledproject/underneath-node/blob/main/docs/frameworks.md)
  and the
  [limitations](https://github.com/veiledproject/underneath-node/blob/main/docs/limitations.md).
- [The API reference](https://underneath.dev/node/api/), generated from
  the package's declarations, which editors also show on hover; each
  [release](https://github.com/veiledproject/underneath-node/releases)
  carries it too.
- [CHANGELOG.md](https://github.com/veiledproject/underneath-node/blob/main/CHANGELOG.md)
  lists what each release changes.
- **Using a coding agent?** Point it to the
  [Underneath skill](https://github.com/veiledproject/underneath-node/blob/main/skills/underneath/SKILL.md):
  what to know to write correct, leak-free code with this package.
  [Getting started](https://github.com/veiledproject/underneath-node/blob/main/docs/getting-started.md#with-a-coding-agent)
  says how to make an agent read it.

## Contributing

See [CONTRIBUTING.md](https://github.com/veiledproject/underneath-node/blob/main/CONTRIBUTING.md).
Report a vulnerability privately, as
[SECURITY.md](https://github.com/veiledproject/underneath-node/blob/main/SECURITY.md)
says.

## Licence

MIT; see [LICENSE](https://github.com/veiledproject/underneath-node/blob/main/LICENSE).

Tor is a trademark of [The Tor Project](https://www.torproject.org); all
rights reserved. This project is not endorsed or sponsored by, or
affiliated with, the Tor Project. Node.js is
a trademark of the OpenJS Foundation.

Maintainers: see [MAINTAINERS.md](https://github.com/veiledproject/underneath-node/blob/main/MAINTAINERS.md).
