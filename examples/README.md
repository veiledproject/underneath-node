# Examples

Small programs that use the package as an application does. Those in
the first table are each the counterpart of an example of Underneath for
Rust, with the same name in kebab case, doing the same thing in Node's
own way, so the two can be read side by side. All of them use one
application name, `underneath-examples`, shared with the Rust examples,
and those that keep state keep it under that name: `onion-server` in
either language serves the same onion address on one machine.

| Example                              | What it does                                                                                                             | Rust counterpart |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| [`fetch.ts`](fetch.ts)               | Fetches a web page over plain HTTP with `underneath/net`, written as for `node:net`.                                     | `fetch`          |
| [`fetch-https.ts`](fetch-https.ts)   | Fetches a web page over HTTPS with the standard `fetch`, and prints the first response as it comes, a redirect included. | `fetch_https`    |
| [`echo-server.ts`](echo-server.ts)   | An echo server on loopback, which the session reports as an exposure.                                                    | `echo_server`    |
| [`onion-server.ts`](onion-server.ts) | An echo server on an onion address of its own, the same on every run.                                                    | `onion_server`   |
| [`onion-client.ts`](onion-client.ts) | Connects to an onion address, sends a line and prints the echo.                                                          | `onion_client`   |

Rust's `blocking_fetch` and `blocking_echo_server` have no counterpart:
Node.js does not block. Two examples have no counterpart in Rust:

| Example                        | What it does                                                                                                                                                                                         |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`hardened.ts`](hardened.ts)   | Fetches a web page with every level of protection: a strict session that keeps nothing between runs, Node's own `fetch` routed through it with `useForDefaults()`, `watch()`, and the lock if asked. |
| [`automatic.ts`](automatic.ts) | Fetches a web page from wherever it runs: by the bridges it is given, Tor's relays or bridges from the Tor Project, whichever works first, and prints each way it tries.                             |

Build the package and its native addon first, as
[CONTRIBUTING.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/CONTRIBUTING.md#building) says, then run an example
with Node.js 24.5 or later, which runs TypeScript and `await using` as
they are:

```sh
npm ci
npm run build:native
npm run link:native
npm run build
node examples/fetch.ts example.com
```

Every example reaches the live Tor network, except `echo-server`, which
stays on this machine. `npm run doctest` typechecks them all and runs
them in memory, where nothing reaches any network.
