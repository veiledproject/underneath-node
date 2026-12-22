---
title: Guide
children:
  Getting started: getting-started.md
  The three levels of protection: protection.md
  Hardening an application: hardening.md
  Sessions: sessions.md
  Onion services: onion-services.md
  Moving code over: modules.md
  Errors: errors.md
  Testing: testing.md
  Onion services with web frameworks: frameworks.md
  Limitations: limitations.md
---

# Underneath for Node.js: the guide

This guide covers using the npm package `underneath`, in which every
connection is anonymous by default: the servers a program reaches don't
learn where it runs, and no single point along the way sees both ends.
It is built on [Underneath](https://github.com/veiledproject/underneath),
the networking library for Rust. The API reference, generated from the
package's declarations, is at
[underneath.dev/node/api](https://underneath.dev/node/api/).

1. [Getting started](getting-started.md): installing, the first
   connection, `fetch`, a session, and closing it.
2. [The three levels of protection](protection.md): the library by
   default, the defaults switch, and the lock of Node's permission model,
   with exactly what each covers; and `watch()`.
3. [Hardening an application](hardening.md), step by step: watching and
   closing the gate, scopes, keeping nothing between runs, routing Node's
   own `fetch` and HTTP with `useForDefaults()`, `watch()`, and the lock,
   with one entry point that takes the steps of the whole process.
4. [Sessions](sessions.md): options, events, the gate, scopes, names
   given in code, one session per name, closing and exit, state between
   runs, and serverless hosts.
5. [Onion services](onion-services.md): keys, listening, clients'
   addresses, client authorization, and defences against floods.
6. [Moving code over](modules.md) from `node:net`, `tls`, `http`,
   `https`, `http2`, `dns`, `dgram` and `fetch`, how a socket differs, and
   where `Dispatcher` differs from undici's `Agent`.
7. [Errors](errors.md): every code the package uses, and how to branch on
   them.
8. [Testing](testing.md) with `underneath/testing`: routes, lookups,
   faults and events in memory, and how it sits with other tools.
9. [Onion services with web frameworks](frameworks.md): Express,
   Fastify, Koa and Hono, and rate limiting.
10. [Limitations](limitations.md): what is left out, and where the package
    differs from Node's own modules.

**Using a coding agent?** Point it to the
[Underneath skill](https://github.com/veiledproject/underneath-node/blob/main/skills/underneath/SKILL.md):
what to know to write correct, leak-free code with this package.
[Getting started](getting-started.md#with-a-coding-agent) says how to make an
agent read it.

Every example in the guide is typechecked as part of the package's
checks, and run against an in-memory session, with no network, unless
it needs what memory lacks, such as a folder of keys, the disk or a
WebSocket server; the check lists those it only typechecks. A run shows
that an example runs without failing, against servers that answer every
request, not that it prints what its comments show.
