# Onion services with web frameworks

Pass the framework's request handler to `createServer` of
`underneath/http`, and listen with the `onion` option. `createServer`
returns Node's own `http.Server`, fed the connections of a listener of
this package. Express and Koa give a request handler, Fastify lets the
application make its server, and Hono gives a handler through its
Node.js adapter.

Each example needs its framework installed beside the package, such as
`npm install express`; Hono's needs `hono` and `@hono/node-server`.

Don't call the framework's own `listen()`, such as `app.listen()` of
Express or Koa, or `serve()` of Hono's Node.js adapter: each creates a
server with Node's own `http`, which listens directly on this machine's
network, outside the package.

In the examples, the session keeps the key of the address, so the site
keeps its address from run to run; [Onion services](onion-services.md#keys)
covers keys.

## Express

An Express application is a request handler:

```ts
import express from 'express';
import { Session } from 'underneath';
import { createServer } from 'underneath/http';

const app = express();
app.get('/', (req, res) => {
  res.send('hello from Express');
});

const session = new Session({ name: 'my-site' });
const key = await session.keepOnionKey('web');
const server = createServer({ session }, app);
server.on('error', (error) => console.error(error.message));
server.listen({ port: 80, onion: { key } }, () => {
  console.log(`listening on http://${key.address}/`);
});
```

## Fastify

Fastify creates its server through `serverFactory`. Wait for `ready()`,
then listen on the server it made:

```ts
import Fastify from 'fastify';
import { Session } from 'underneath';
import { createServer } from 'underneath/http';

const session = new Session({ name: 'my-site' });
const key = await session.keepOnionKey('web');

const app = Fastify({ serverFactory: (handler) => createServer({ session }, handler) });
app.get('/', async () => ({ hello: 'from Fastify' }));
app.addHook('onClose', async () => {
  await app.server[Symbol.asyncDispose]();
});
await app.ready();

app.server.on('error', (error) => console.error(error.message));
app.server.listen({ port: 80, onion: { key } }, () => {
  console.log(`listening on http://${key.address}/`);
});
```

Fastify's `app.close()` closes the server only when Fastify's own
`listen()` started it. The `onClose` hook closes the server that the
application started, so `app.close()` stops it too.

## Koa

`app.callback()` is Koa's request handler:

```ts
import Koa from 'koa';
import { Session } from 'underneath';
import { createServer } from 'underneath/http';

const app = new Koa();
app.use((ctx) => {
  ctx.body = 'hello from Koa';
});

const session = new Session({ name: 'my-site' });
const key = await session.keepOnionKey('web');
const server = createServer({ session }, app.callback());
server.on('error', (error) => console.error(error.message));
server.listen({ port: 80, onion: { key } }, () => {
  console.log(`listening on http://${key.address}/`);
});
```

## Hono

Hono's Node.js adapter, `@hono/node-server`, turns the application's
`fetch` into a request handler with `getRequestListener`:

```ts
import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { Session } from 'underneath';
import { createServer } from 'underneath/http';

const app = new Hono();
app.get('/', (c) => c.text('hello from Hono'));

const session = new Session({ name: 'my-site' });
const key = await session.keepOnionKey('web');
const server = createServer({ session }, getRequestListener(app.fetch));
server.on('error', (error) => console.error(error.message));
server.listen({ port: 80, onion: { key } }, () => {
  console.log(`listening on http://${key.address}/`);
});
```

The adapter's declarations name `CloseEvent`, a global that `@types/node`
declares from Node.js 23 on. With the types of Node.js 22, TypeScript
reports it unless `skipLibCheck` is set, as it is in most projects.

## Rate limiting

A client of an onion service is anonymous: its socket's `remoteAddress`
is `undefined`, and so is Express's `req.ip`. A rate limiter keyed on the
address then has no key: express-rate-limit logs
`ERR_ERL_UNDEFINED_IP_ADDRESS` and counts every client under one key, so
one client uses up the limit of all.
`clientAddresses: 'circuit'` gives each client's socket the address of
its circuit, the same for every request on one circuit, and rate limiters
work per circuit unchanged.

[Onion services](onion-services.md#clients-addresses) says what the
address is and is not: one client can open many circuits, so a limit per
circuit slows a flood, but does not hold one determined client to a
quota.

The circuit addresses all fall in `100::/64`, and differ only in their
last 64 bits. express-rate-limit groups IPv6 addresses by a prefix,
`/56` by default, which would put every client in one group: set
`ipv6Subnet: false` so it compares whole addresses.

```ts
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { Session } from 'underneath';
import { createServer } from 'underneath/http';

const app = express();
app.use(
  rateLimit({
    windowMs: 60_000,
    limit: 100,
    // Circuit addresses share their first 64 bits: compare whole addresses.
    ipv6Subnet: false,
  }),
);
app.get('/', (req, res) => {
  res.send('hello');
});

const session = new Session({ name: 'my-site' });
const key = await session.keepOnionKey('web');
const server = createServer({ session }, app);
server.on('error', (error) => console.error(error.message));
server.listen({ port: 80, onion: { key, clientAddresses: 'circuit' } }, () => {
  console.log(`listening on http://${key.address}/`);
});
```

The same holds for any limiter that keys on `remoteAddress` or `req.ip`,
such as `@fastify/rate-limit` or a limiter of Koa's or Hono's: turn on
circuit addresses, and make the limiter compare whole IPv6 addresses.

Introduction defences stop a flood earlier, at the Tor network, before
it reaches the service: see
[Defences against floods](onion-services.md#defences-against-floods).
