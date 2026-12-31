---
title: Guide
children:
  Getting started: getting-started.md
  The three levels of protection: protection.md
  Hardening an application: hardening.md
  Sessions: sessions.md
  Reaching the Tor network: reaching-tor.md
  Onion services: onion-services.md
  Moving code over: modules.md
  Errors: errors.md
  When it does not work: trouble.md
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

| To                                                                                       | Read                                                |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Install the package and make a first connection                                          | [Getting started](getting-started.md)               |
| Know what goes through Tor and what does not                                             | [The three levels of protection](protection.md)     |
| Close every way out, step by step                                                        | [Hardening an application](hardening.md)            |
| Set options, hear events, separate users, keep state                                     | [Sessions](sessions.md)                             |
| Connect where Tor is blocked, use bridges, show how a start goes                         | [Reaching the Tor network](reaching-tor.md)         |
| Run or reach a server on an onion address                                                | [Onion services](onion-services.md)                 |
| Serve Express, Fastify, Koa or Hono on one                                               | [Onion services with web frameworks](frameworks.md) |
| Move from `node:net`, `tls`, `http`, `https`, `http2`, `dns`, `dgram`, `fetch` or undici | [Moving code over](modules.md)                      |
| Find out why something does not work                                                     | [When it does not work](trouble.md)                 |
| Handle a failure in code                                                                 | [Errors](errors.md)                                 |
| Test with no network                                                                     | [Testing](testing.md)                               |
| Know what is protected, what is not, and what each observer sees                         | [Limitations](limitations.md)                       |

**Using a coding agent?** Point it to the
[Underneath skill](https://github.com/veiledproject/underneath-node/blob/v0.2.10/skills/underneath/SKILL.md):
what to know to write correct, leak-free code with this package.
[Getting started](getting-started.md#with-a-coding-agent) says how to make an
agent read it.

Every example in the guide is typechecked as part of the package's
checks, and run against an in-memory session, with no network, unless
it needs what memory lacks, such as a folder of keys, the disk or a
WebSocket server; the check lists those it only typechecks. A run shows
that an example runs without failing, against servers that answer every
request, not that it prints what its comments show.
