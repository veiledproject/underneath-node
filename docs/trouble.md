# When it does not work

For whoever has a program that uses the package and does not do what it
should. Find what you see in one of the tables. [Errors](errors.md) has every
code with its exact meaning.

| What you have                                        | Read                                                              |
| ---------------------------------------------------- | ----------------------------------------------------------------- |
| The package does not install or load                 | [Installing and loading](#installing-and-loading)                 |
| No connection works, or the first one takes long     | [The Tor network is not reached](#the-tor-network-is-not-reached) |
| One destination fails, and others work               | [One connection fails](#one-connection-fails)                     |
| Something connects without Tor                       | [Traffic goes around Tor](#traffic-goes-around-tor)               |
| An onion address cannot be reached                   | [Onion services](#onion-services)                                 |
| Every run starts slowly, or the process does not end | [State and exit](#state-and-exit)                                 |
| None of these helped                                 | [Ask for help](#ask-for-help)                                     |

## Installing and loading

| What you see                                                                  | What it means                                                                  | What to do                                                                                                                         |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ERR_UNDERNEATH_BINARY`                                                       | The native addon for this platform is missing or cannot be loaded              | Do what the message says. npm leaves the addon out with `--omit=optional`, and a lockfile made on another platform may not name it |
| The same, and the message says that the package has no addon for the platform | The platform is none of [those supported](limitations.md#platforms)            | Use a supported one. There is no build from source at install time                                                                 |
| The same, in a program packed into one file by a bundler                      | The bundle holds no native addon                                               | Leave `underneath` out of the bundle, as an external package                                                                       |
| npm warns with `EBADENGINE`                                                   | This Node.js is older than the package supports                                | Use the latest LTS release. Older ones work back to 22.19, except the 23 line                                                      |
| `await using` does not close a session, on Node.js 24.0 to 24.4               | A fault of those releases, where a function inside the block uses the variable | Use Node.js 24.5 or later, or call `close()` in a `finally` block                                                                  |

## The Tor network is not reached

The first connection waits while the session joins the Tor network. That
takes seconds, and may take a minute on a slow network: it is no fault.
`await session.ready()` does it ahead of time.

When it fails, the call ends with `ERR_UNDERNEATH_TOR_UNREACHABLE`, and the
session's `'notReached'` events say why. Listen for them before the first call:

```ts
import { Session } from 'underneath';

const session = new Session({ name: 'my-app' });
session.on('trying', ({ way }) => console.log('trying', way));
session.on('notReached', ({ way, reason }) => console.error('not reached by', way, reason));
await session.ready();
```

| Sign                                             | What suggests it                                                                | What else may cause it                                 | What to try                                                                                                                               |
| ------------------------------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `reason` is `'filtered'`                         | The network blocks Tor                                                          | A wrong clock, a firewall, a login page of the network | Set the clock and sign in to the network. Then use [`reach: 'automatic'` or a bridge](reaching-tor.md#choose-how-to-connect)              |
| `'torUnreachable'`, while other programs connect | The network blocks the relays' addresses, or no kept or fetched bridge works    | A firewall on the machine, a slow network              | The same, or a bridge of your own                                                                                                         |
| `'serverNotFound'`                               | The name of a bridge's server, or of the service that gives bridges, is blocked | A resolver that does not work                          | Give the address [with `bridgeAt()`](reaching-tor.md#the-lookup-of-a-bridges-server), or for the service with `address` of `fetchBridges` |
| `'noNetwork'`, `'clockSkewed'`, `'noRelayList'`  | Not a block                                                                     |                                                        | Connect the machine, set its clock, or try later                                                                                          |

**If the use of Tor puts your user at risk, don't try the ways in turn.** A
failed try shows the network that this machine reached for Tor.
[What the network can see](reaching-tor.md#what-the-network-can-see) says what
each way shows.

| What you see                                         | What it means                                                                            | What to do                                                                        |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `ERR_UNDERNEATH_BRIDGE_FAILED`                       | The bridge given to `checkBridge()` does not work                                        | The error's `stage` says [how far it came](reaching-tor.md#try-a-bridge)          |
| `ERR_UNDERNEATH_NO_BRIDGES`                          | The Tor Project gave no bridges                                                          | The error's `reason` says [why](reaching-tor.md#get-bridges-from-the-tor-project) |
| `ERR_UNDERNEATH_INVALID_CONFIG` on first use         | An option cannot be used, such as a bridge line that lacks a part. Nothing was connected | Read the message, which says what is wrong                                        |
| `ERR_UNDERNEATH_OBSOLETE`, or the event `'obsolete'` | The Tor network requires what this release lacks                                         | Update the package                                                                |

## One connection fails

| What you see                                               | What it means                                                                                          | What to do                                                                                                                                                                                      |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ECONNREFUSED`                                             | The server refused, or no exit relay that was tried allows this address or port                        | Try another port of the server, if it has one. Many relays refuse port 25                                                                                                                       |
| `ENOTFOUND`                                                | The name does not exist                                                                                | Check the name                                                                                                                                                                                  |
| `EAI_AGAIN`                                                | The name could not be looked up this time                                                              | Try again                                                                                                                                                                                       |
| `ETIMEDOUT`, `ECONNRESET`                                  | The server, or a relay on the way, did not answer or went away                                         | Connect again                                                                                                                                                                                   |
| `EHOSTUNREACH`                                             | No path was found through the Tor network, or no exit relay allows this port. The server was not asked | Try again, or later. For an unusual port, or port 25, try another port                                                                                                                          |
| `UND_ERR_CONNECT_TIMEOUT` from `fetch`                     | The connection took longer than ten seconds                                                            | Give a [`Dispatcher`](modules.md#fetch-and-dispatcher) a longer `connectTimeout`                                                                                                                |
| `fetch failed`, and no more                                | `fetch` hides the reason in the error's `cause`                                                        | Read `error.cause.code`                                                                                                                                                                         |
| `ERR_UNDERNEATH_LOCAL_NAME`                                | The name belongs to this machine's network, and is never sent to a relay                               | Give it an address with `hosts`, `setHost()` or the hosts file                                                                                                                                  |
| `ERR_UNDERNEATH_REFUSED`                                   | The session's gate refuses this step outside Tor                                                       | Admit it, [if the application means to go there directly](sessions.md#the-gate)                                                                                                                 |
| `ERR_UNDERNEATH_WAY_CHANGED`                               | The session went over to another way to the Tor network                                                | Make the call again                                                                                                                                                                             |
| A website answers 403, or asks to prove that you are human | The server treats the exit relay's address differently from others                                     | Try again in a scope with [another `isolation`](sessions.md#choosing-the-circuits). A connection kept alive keeps its relay, also after `renewCircuits()`. Some servers refuse every exit relay |
| A protocol hangs once your side has called `end()`         | Through Tor, `end()` tells the peer nothing                                                            | See [Ending a connection](modules.md#ending-a-connection)                                                                                                                                       |

## Traffic goes around Tor

| What you see                                        | What it means                                                                      | What to do                                                                                          |
| --------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `watch()` warns with `UNDERNEATH_DIRECT_CONNECTION` | Code uses Node's own networking                                                    | Change its import, or give the library [an agent](modules.md#libraries-that-take-an-agent)          |
| A server sees your own address                      | The same, or another native addon or a child process that connects                 | [Hardening an application](hardening.md) closes these ways in order                                 |
| `ERR_ACCESS_DENIED`                                 | Node's permission model refused a connection of its own, a file or a child process | Read `error.permission`. For the network, the lock works: move that code to the package             |
| `ERR_UNDERNEATH_NOT_LOCKED`                         | The session has `requireLock`, and Node's networking is not locked                 | Start with [the flags of the lock](protection.md#the-lock-chosen-at-launch), on Node.js 25 or later |

## Onion services

| What you see                                                       | What it means                                 | What to do                                                                         |
| ------------------------------------------------------------------ | --------------------------------------------- | ---------------------------------------------------------------------------------- |
| `'listening'` takes minutes                                        | The address is being published                | Wait                                                                               |
| `ERR_UNDERNEATH_NOT_PUBLISHED`                                     | The Tor client gave up publishing the address | Close every server on it, then listen again                                        |
| `ERR_UNDERNEATH_ONION_NOT_FOUND`                                   | The service is not published, or not running  | Check the address, and that the service runs. A new one takes some minutes         |
| `ERR_UNDERNEATH_ONION_NO_ANSWER`                                   | It is published, and did not answer           | Try again. The service, or a relay on the way to it, failed                        |
| `ERR_UNDERNEATH_ONION_NEEDS_KEY`, `ERR_UNDERNEATH_ONION_WRONG_KEY` | The service admits named clients only         | Give the session [a key the service knows](onion-services.md#client-authorization) |
| The address differs on each run                                    | The key is not kept                           | Use [`session.keepOnionKey()`](onion-services.md#keys)                             |

## State and exit

| What you see                                                        | What it means                                                            | What to do                                                                                                                      |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Every run starts as slowly as the first, and `'stateNotKept'` comes | The session cannot write its state, or its folder is open to other users | Make the folder the user's own, with mode `700`, or name another with [`stateDir`](sessions.md#containers-and-serverless-hosts) |
| `ERR_UNDERNEATH_SESSION_CONFLICT`                                   | A session of this name is open in the process with other options         | Use that session, or give this one another name                                                                                 |
| The process does not end                                            | A socket or a server is still open                                       | Close it. An idle session keeps no process alive                                                                                |
| Files are left after a kill                                         | The session was not closed                                               | Handle the signals [as shown](sessions.md#closing-and-exit). The next run removes the files                                     |

## Ask for help

If nothing here helps, open an
[issue](https://github.com/veiledproject/underneath-node/issues) with:

- the output of
  `node -p "process.version + ' ' + JSON.stringify(require('underneath').version)"`,
  run in the application's folder;
- the system, its version and architecture and, on Linux, whether it uses
  glibc or musl;
- the error's `code` and message, and the events the session emitted;
- the shortest program that shows it. One that uses
  [`TestSession`](testing.md) needs no network.

**Remove first** the names, addresses, onion addresses, keys, credentials and
bridge lines that the problem does not need. A bridge line is a secret, and
the name of a server you reach can identify you.

Traffic that goes around Tor though it went through the package is a
vulnerability: report it privately, as
[SECURITY.md](https://github.com/veiledproject/underneath-node/blob/v0.2.10/SECURITY.md)
says.
