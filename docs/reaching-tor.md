# Reaching the Tor network

A session joins the Tor network when it is first used. By default it
connects to Tor's public relays, and nothing needs to be set. Where those are
blocked, or where using them would be noticed, `reach` says what else the
session may try.

## Choose how to connect

| What you want                                                    | `reach`                                      | You also need                                      |
| ---------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------- |
| The ordinary case: nothing blocks Tor                            | `'direct'`, the default                      |                                                    |
| Connect wherever the user is, with no settings                   | `'automatic'`                                |                                                    |
| The user's bridges first, then anything that works               | `{ mode: 'automatic', prefer: bridges }`     | bridges                                            |
| The user's bridges and nothing else                              | `{ mode: 'bridges', bridges }`               | bridges                                            |
| A bridge for a user who has none, and no public relay            | `{ mode: 'automatic', relays: false }`       |                                                    |
| Never be seen connecting to a public relay or asking for bridges | `{ mode: 'automatic', direct: false }`       | bridges to prefer, or a meek bridge to ask through |
| Automatic, but never ask the Tor Project                         | `{ mode: 'automatic', fetchBridges: false }` |                                                    |

```ts
import { Session } from 'underneath';

const session = new Session({ name: 'my-app', reach: 'automatic' });
session.on('trying', ({ way }) => console.log('trying', way));
await session.ready();
console.log('connected by', session.way);
```

**If your users may be at risk, ask them before the first start**, and use
`mode: 'bridges'` or `direct: false`. A failed try of the public relays, or an
open request for bridges, shows whoever watches the network that the user
reached for Tor. So does a connection to a bridge without a transport.

The option `bridges` of a session is short for `mode: 'bridges'`, and an empty
`bridges` changes nothing. Give one of `bridges` and `reach`, not both.

## What each choice tries, in order

| `reach`                                 | 1st     | 2nd     | 3rd     | 4th     |
| --------------------------------------- | ------- | ------- | ------- | ------- |
| `'direct'`                              | relays  |         |         |         |
| `mode: 'bridges'`                       | bridges |         |         |         |
| `'automatic'`                           | relays  | kept    | fetched |         |
| `'automatic'` with `prefer`             | bridges | relays  | kept    | fetched |
| with `relays: false` or `direct: false` | kept    | fetched |         |         |
| with either, and `prefer`               | bridges | kept    | fetched |         |

| Way     | `session.way` | What it is                               | What the network sees                          |
| ------- | ------------- | ---------------------------------------- | ---------------------------------------------- |
| Relays  | `'relays'`    | Tor's public relays                      | that this machine uses Tor                     |
| Bridges | `'bridges'`   | the bridges you gave                     | [depends on the transport](#supported-bridges) |
| Kept    | `'kept'`      | bridges the Tor Project gave earlier     | the same                                       |
| Fetched | `'fetched'`   | bridges the Tor Project is asked for now | also the request, unless it goes through meek  |

An automatic session that keeps its state begins with the way that worked
last, if it is given the same bridges in the same order as then.

| Option of `mode: 'automatic'` | Connects to public relays | Asks for bridges openly | Asks through the meek bridges of `through` |
| ----------------------------- | ------------------------- | ----------------------- | ------------------------------------------ |
| none                          | yes                       | yes                     | yes, first                                 |
| `relays: false`               | no                        | yes                     | yes, first                                 |
| `direct: false`               | no                        | no                      | yes                                        |
| `fetchBridges: false`         | yes                       | no                      | no                                         |

The last two columns are what the session does by itself. A call of
`session.fetchBridges()` goes by its own options, and of these by
`direct: false` and `relays: false` alone.
With `relays: false` or `direct: false`, kept and fetched bridges without a
transport are left out too, since a connection to one can be recognized as
Tor's. One you give in `prefer` is still used.

## Supported bridges

| Transport | A line begins with                              | Built in                                    | Works with `strict`      | Looks like                  | Use it where                       |
| --------- | ----------------------------------------------- | ------------------------------------------- | ------------------------ | --------------------------- | ---------------------------------- |
| None      | an address                                      | yes                                         | yes, at a public address | Tor                         | only the public relays are blocked |
| obfs4     | `obfs4`                                         | yes                                         | yes                      | random bytes                | unknown protocols get through      |
| webtunnel | `webtunnel`                                     | yes                                         | yes                      | a visit to a website        | only the web gets through          |
| meek      | `meek_lite`                                     | yes                                         | yes                      | a visit to a large website  | nothing else works: it is slow     |
| snowflake | `snowflake`                                     | no: give its program in `transports`        | no                       | a call between browsers     | bridges' addresses are blocked     |
| conjure   | `conjure`                                       | no: give its program in `transports`        | no                       |                             |                                    |
| dnstt     | an address: that of its program on this machine | no: the application runs the program itself | no                       | questions to a DNS resolver | nothing but DNS gets through       |
| Any other | its name                                        | no: give its program in `transports`        | no                       |                             |                                    |

The built-in transports are in the package on every platform. There is
nothing to install and no program to run.

```ts
import { Session } from 'underneath';

const session = new Session({
  name: 'my-app',
  strict: true,
  reach: {
    mode: 'bridges',
    bridges: ['obfs4 192.0.2.3:443 0123456789ABCDEF0123456789ABCDEF01234567 cert=… iat-mode=0'],
  },
});
```

A bridge line is a secret: keep it out of logs. No error of the package holds
one. A program is given like this, by its full path:

```ts
import { Session } from 'underneath';

const session = new Session({
  name: 'my-app',
  bridges: ['snowflake 192.0.2.3:80 0123456789ABCDEF0123456789ABCDEF01234567 url=https://…'],
  transports: [{ path: '/usr/bin/lyrebird', protocols: ['snowflake'] }],
});
```

| Limit                        | At most |
| ---------------------------- | ------- |
| Bridges, in each list        | 256     |
| Transports given as programs | 16      |
| Arguments of a program       | 64      |

What the line of a built-in transport holds:

|                                                                         | obfs4              | webtunnel                              | meek                                               |
| ----------------------------------------------------------------------- | ------------------ | -------------------------------------- | -------------------------------------------------- |
| It must have                                                            | `cert`, `iat-mode` | an `https` `url`                       | an `https` `url`                                   |
| It may have                                                             |                    | `servername`, `cert`                   | `front`, `cert`                                    |
| Its address                                                             | the bridge's own   | often a placeholder in `2001:db8::/32` | a placeholder in `192.0.2.0/24` or `2001:db8::/32` |
| The name the network sees                                               | none               | the `servername`, or that of the `url` | the `front`, or that of the `url`                  |
| The name [looked up](#the-lookup-of-a-bridges-server) for a placeholder | none               | that of the `url`                      | the `front`, or that of the `url`                  |

A line that is wrong fails on first use of the session, or from the call it is
given to:

| The line                                                                   | `error.code`                    |
| -------------------------------------------------------------------------- | ------------------------------- |
| is no bridge line                                                          | `ERR_INVALID_ARG_VALUE`         |
| lacks what its transport must have, or names one the session does not have | `ERR_UNDERNEATH_INVALID_CONFIG` |

What differs between a built-in transport and a program:

|                         | Built in                                    | A program                                                                                        |
| ----------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `transports`            | not needed; a program given is used instead | needed                                                                                           |
| The gate                | not an exposure                             | `'pluggableTransport'`                                                                           |
| `bridgeLookup`          | binds it                                    | does not                                                                                         |
| `session.checkBridge()` | tries it                                    | tries it, through the program                                                                    |
| When the session closes | ends with it                                | may run on                                                                                       |
| Who may change the file |                                             | only the user or the administrator, and every folder above it too, or the session does not start |

## How a start goes

| Event                            | When                                                                                 | Show the user                           |
| -------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------- |
| `'starting'`                     | the session begins to connect                                                        | "Connecting"                            |
| `'trying'` `{ way }`             | a way is begun                                                                       | for `'fetched'`, "Looking for a bridge" |
| `'notReached'` `{ way, reason }` | a way was left                                                                       | nothing yet: keep the `reason`          |
| `'ready'` `{ way, … }`           | connections can be made; only an automatic session has connected by then for certain | "Connected"                             |
| `'offline'` `{ reason }`         | a session that was connected lost Tor                                                | "Connection lost"                       |
| `'online'`                       | it has Tor again                                                                     | "Connected"                             |

A scope hears the events of a start that its own call began. If no way is left,
the call that started the session fails with
`ERR_UNDERNEATH_TOR_UNREACHABLE`. The last `reason` says what helps:

| `reason`           | What it means                                                       | What helps                                                    |
| ------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------- |
| `'noNetwork'`      | the machine has no network                                          | connect it to one                                             |
| `'filtered'`       | the network seems to block Tor                                      | bridges; check the clock too                                  |
| `'torUnreachable'` | no connection is made, or it is too slow                            | bridges, or another network                                   |
| `'clockSkewed'`    | the machine's clock is wrong                                        | set the clock                                                 |
| `'noRelayList'`    | the list of relays cannot be had                                    | try later                                                     |
| `'serverNotFound'` | no bridge's server could be looked up, and no address is remembered | give the address with `bridgeAt()`, or another `bridgeLookup` |

| Step                          | Takes at most                                                     |
| ----------------------------- | ----------------------------------------------------------------- |
| A way that makes no progress  | 30 seconds                                                        |
| A way in all                  | 5 minutes, and 5 more to find a kept or fetched bridge that works |
| A request for bridges         | 30 seconds for each bridge of `through`, and 30 openly            |
| `session.checkBridge()`       | 45 seconds                                                        |
| A lookup of a bridge's server | 8 seconds                                                         |

| When                                                          | What the session does                                                                                                                   |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| There is no network                                           | it ends the start, since no way works without one                                                                                       |
| The clock is wrong                                            | it tries its other ways, but asks for no bridges                                                                                        |
| The start failed                                              | nothing by itself: the next call tries again, from the first way                                                                        |
| The call that started it gave up, as with a timeout           | goes on with the same way at the next call. Give the first connection at least ten seconds: shorter ones never get beyond the first way |
| It was connected, and nothing comes through for three minutes | an automatic session goes another way; any other keeps the way it has                                                                   |

## Change the way while running

```ts
import { Session } from 'underneath';

const session = new Session({ name: 'my-app' });

// The user has entered a bridge.
async function useBridge(line: string): Promise<void> {
  await session.setReach({ mode: 'bridges', bridges: [line] });
  await session.ready();
}
```

It changes the session for every `Session` and scope of its name, and is how
`defaultSession` is told too. It holds from the call on, and of several calls
the last one holds.

| When you call `setReach()`                                               | What happens                                                                                                    |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Before the session has started                                           | it will start by the new way                                                                                    |
| While it starts                                                          | it goes over to the new way, and `setReach()` resolves at once                                                  |
| The way in use is still allowed, with the same bridges in the same order | nothing changes                                                                                                 |
| It is not                                                                | the Tor client starts again by a way that is, and `setReach()` resolves once it has, or fails as `ready()` does |
| `reach` leaves the session no way                                        | it fails with `ERR_UNDERNEATH_INVALID_CONFIG`, and nothing changes                                              |

| A further `Session` of the name, after a change                 | What happens                                           |
| --------------------------------------------------------------- | ------------------------------------------------------ |
| gives the `reach` in force                                      | it joins the session                                   |
| gives none, and the session was opened with none                | it joins the session, and goes by the `reach` in force |
| gives any other, or none though the session was opened with one | it fails with `ERR_UNDERNEATH_SESSION_CONFLICT`        |

| What was open                                      | After a change of way                                                                    |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Connections through Tor                            | end with an error, never with a clean `'end'`; so do those of an onion service's clients |
| Calls still waiting, such as a connect or a lookup | fail with `ERR_UNDERNEATH_WAY_CHANGED`: make them again                                  |
| Servers on onion addresses                         | go on listening, and are reachable again once published anew                             |
| Direct connections                                 | not affected                                                                             |

## Try a bridge

`checkBridge(line)` connects to a bridge apart from the session's own
connection, and resolves to the milliseconds it took:

```ts
import { Session } from 'underneath';

const session = new Session({ name: 'my-app' });

/** Returns the first of `lines` that works, and ends the other trials. */
async function firstThatWorks(lines: string[]): Promise<string> {
  const others = new AbortController();
  const trials = lines.map(async (line) => {
    const took = await session.checkBridge(line, { signal: others.signal });
    console.log(`a bridge answered in ${String(took)} ms`);
    return line;
  });
  try {
    return await Promise.any(trials);
  } finally {
    others.abort();
  }
}
```

If the bridge does not work, it fails with `ERR_UNDERNEATH_BRIDGE_FAILED`:

| `error.stage`  | What failed                  | The likely cause                                                                                    |
| -------------- | ---------------------------- | --------------------------------------------------------------------------------------------------- |
| `'connection'` | the connection to the bridge | it is gone or blocked, there is no network, or its server's name was not found, as the message says |
| `'transport'`  | the transport's handshake    | a wrong line, a wrong clock, or interference                                                        |
| `'handshake'`  | Tor's handshake              | what answered is no Tor relay, or the clock is far ahead                                            |
| `'identity'`   | the relay's identity         | the fingerprint is another relay's                                                                  |
| `'other'`      | something else               |                                                                                                     |

On a scope, `checkBridge()`, `fetchBridges()` and `setReach()` act on the session,
and follow its gate, not the scope's.

The network sees each bridge tried, so try only those the user means to use. A
session tries at most four at a time, and the rest wait.

## Get bridges from the Tor Project

An automatic session asks by itself once nothing else works. To ask
yourself:

```ts
import { Session } from 'underneath';

const session = new Session({ name: 'my-app' });
const bridges = await session.fetchBridges({ country: 'de' });
if (bridges.length > 0) {
  await session.setReach({ mode: 'bridges', bridges });
}
```

The same options say how an automatic session asks, in
`{ mode: 'automatic', fetchBridges: { … } }`:

| Option                       | What it does                                              | Use it                                             |
| ---------------------------- | --------------------------------------------------------- | -------------------------------------------------- |
| none                         | asks for what works in the country the request comes from | by default                                         |
| `country: 'de'`              | asks for another country                                  | when the user names one, or is behind a VPN        |
| `defaults: true`             | asks for the general list                                 | after `'noneForCountry'` or `'countryUnknown'`     |
| `through: [line]`            | asks through meek bridges                                 | where the service is blocked                       |
| `direct: false`              | never asks openly                                         | with `through`, where an open request is dangerous |
| `signal`                     | ends the request; of `fetchBridges()` alone               |                                                    |
| `address: { address, port }` | connects to the service there, with no lookup             | with `bridgeLookup: false`                         |

An empty array means that the country needs no bridge as far as the service
knows. Otherwise it fails with `ERR_UNDERNEATH_NO_BRIDGES`:

| `error.reason`     | What it means                                         | What helps                                |
| ------------------ | ----------------------------------------------------- | ----------------------------------------- |
| `'unreachable'`    | the service was not reached                           | `through`, or a bridge from the user      |
| `'refused'`        | it refused the request                                | try later                                 |
| `'noneForCountry'` | it has nothing the session could use                  | `defaults: true`                          |
| `'countryUnknown'` | it cannot tell the country                            | `country`, or `defaults: true`            |
| `'tooOften'`       | the process has had its 10 answers, and holds no list | wait: it gets one more every five minutes |
| `'other'`          | something else                                        | try later                                 |

The process has one list of bridges, good for an hour. Within it, a call asks
no one and returns that list, for another `country` too, unless the list has
nothing this session could use. Most
bridges are given to this network alone: don't log them or send them anywhere.
The package comes with no bridges, and no meek bridge to ask through.

## The lookup of a bridge's server

The line of a webtunnel or meek bridge often holds a server's name and a
placeholder for its address. That name has to be looked up outside Tor, since
there is no way through Tor yet. `bridgeLookup` says who does it:

| `bridgeLookup`      | Who looks it up                                                                                                                             | Use it                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `true`, the default | the system's resolver                                                                                                                       | nearly always                                                      |
| a function          | your function, and never the system                                                                                                         | with a name server of your own, or in a VPN                        |
| `false`             | nobody: such a bridge is refused, and the Tor Project is asked only at an `address` you give, or through a meek bridge that needs no lookup | when the name must not be seen; give the address with `bridgeAt()` |

With `true`, a session remembers, in memory alone, the addresses the system's
resolver last gave for each server. It uses them if a later lookup fails or has
no answer within two seconds. It remembers nothing your function returned.

**No name your application connects to ever comes here.** Those are looked
up by the exit relay.

```ts
import { bridgeAt, Session } from 'underneath';

// The application's own way to look a name up.
declare function askMyServer(name: string, signal: AbortSignal): Promise<string[]>;

const session = new Session({
  name: 'my-app',
  reach: 'automatic',
  bridgeLookup: async (name, { signal }) => askMyServer(name, signal), // ['198.51.100.7']
});

// Or with the server's address, and no lookup at all:
const placed = bridgeAt(
  'webtunnel [2001:db8::1]:443 0123456789ABCDEF0123456789ABCDEF01234567 url=https://example.com/path',
  { address: '198.51.100.7', port: 443 },
);
```

| Your function                                             | What to know                                                                  |
| --------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Has eight seconds                                         | then `signal` aborts, and that lookup fails alone                             |
| Returns the name's addresses                              | the first four public ones count, in your order. A private one leads nowhere  |
| Throws, rejects or returns anything else                  | that lookup fails alone, and the system's resolver is not asked instead       |
| Blocks the event loop                                     | the lookup fails after its eight seconds                                      |
| Is one of the session's options                           | another `Session` of the name must give the same function, in the same thread |
| Must not use Tor                                          | `underneath/dns` and the package's `fetch` would wait for themselves          |
| Under [the lock](protection.md#the-lock-chosen-at-launch) | cannot use `node:dns` or Node's own `fetch`                                   |

`bridgeLookup` does not bind the program of a transport, which looks up what it
needs itself.

## What the network can see

Tor has to be reached before it can protect anything. These steps come first,
and carry nothing of your application's: what it sends waits for Tor, or
fails, and never goes directly. None of them is an exposure, so the gate does
not report them and `strict` does not refuse them.

| Step                                     | Who can see it                                                                                          | How to avoid it                                          |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Connecting to a public relay             | the network sees that this machine uses Tor                                                             | `mode: 'bridges'`, or `direct: false`                    |
| Connecting to an obfs4 bridge            | the network sees bytes without a pattern, and the bridge's address                                      |                                                          |
| Connecting to a webtunnel or meek bridge | the network sees a visit to that server, and its name                                                   | a `servername` in a webtunnel line                       |
| Looking up a bridge's server             | the resolver sees the name of the `url`, or of a meek bridge's `front`; a `servername` does not hide it | `bridgeAt()`, or a function of your own                  |
| Asking for bridges openly                | the network sees a connection to the Tor Project's service, and the resolver its name                   | `fetchBridges: false`, or `through` with `direct: false` |

How a session that is connected goes on is in [Sessions](sessions.md).
