# Reaching the Tor network

A session joins the Tor network when it is first used. By default it
connects to Tor's public relays, and nothing needs to be set. Where those are
blocked, or where using them would be noticed, `reach` says what else the
session may try.

| To                                    | Read                                                                                                        |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Pick a value for `reach`              | [Choose how to connect](#choose-how-to-connect), [What each choice tries](#what-each-choice-tries-in-order) |
| Write or understand a bridge line     | [Supported bridges](#supported-bridges)                                                                     |
| Show a user how the start goes        | [How a start goes](#how-a-start-goes)                                                                       |
| Go another way without a restart      | [Change the way while running](#change-the-way-while-running)                                               |
| Test a bridge, or get one             | [Try a bridge](#try-a-bridge), [Get bridges from the Tor Project](#get-bridges-from-the-tor-project)        |
| Decide who looks up a bridge's server | [The lookup of a bridge's server](#the-lookup-of-a-bridges-server)                                          |
| Know what this shows, and to whom     | [What the network can see](#what-the-network-can-see)                                                       |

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
| with `fetchBridges: false`              | relays  |         |         |         |
| with `fetchBridges: false` and `prefer` | bridges | relays  |         |         |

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
Tor's. One you give in `prefer` is still used. `relays: true` with `direct: false`
throws `ERR_INVALID_ARG_VALUE`. `session.way` is `null` before the session has
started, and while it changes its way.

`fetchBridges: false` also leaves out the bridges the Tor Project gave earlier.
With `relays: false` as well, `prefer` is then the only way left: without it the
session fails with `ERR_UNDERNEATH_INVALID_CONFIG`.

## Supported bridges

| Transport | A line begins with | Built in                             | Works with `strict`, at a public address | Looks like                 | Use it where                                         |
| --------- | ------------------ | ------------------------------------ | ---------------------------------------- | -------------------------- | ---------------------------------------------------- |
| None      | an address         | yes                                  | yes                                      | Tor                        | only the public relays are blocked                   |
| obfs4     | `obfs4`            | yes                                  | yes                                      | random bytes               | unknown protocols get through                        |
| webtunnel | `webtunnel`        | yes                                  | yes                                      | a visit to a website       | only the web gets through                            |
| meek      | `meek_lite`        | yes                                  | yes                                      | a visit to a large website | only large websites get through                      |
| dnstt     | `dnstt`            | yes                                  | yes                                      | names being looked up      | nothing but DNS gets through: it is slow             |
| snowflake | `snowflake`        | yes                                  | yes                                      | a call between browsers    | bridges' addresses are blocked, and UDP gets through |
| conjure   | `conjure`          | no: give its program in `transports` | no                                       |                            |                                                      |
| Any other | its name           | no: give its program in `transports` | no                                       |                            |                                                      |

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

A bridge line is a secret: keep it out of logs. No error of the package holds one,
though one that refuses a bridge at a private address names that address. A program is given like this, by its full path:

```ts
import { Session } from 'underneath';

const session = new Session({
  name: 'my-app',
  bridges: ['conjure 192.0.2.3:80 0123456789ABCDEF0123456789ABCDEF01234567 url=https://…'],
  transports: [{ path: '/usr/bin/conjure-client', protocols: ['conjure'] }],
});
```

| Limit                                               | At most   |
| --------------------------------------------------- | --------- |
| Bridges, in each list                               | 256       |
| Transports given as programs                        | 16        |
| Arguments of a program                              | 64        |
| Parameters of a built-in transport's line, together | 510 bytes |

What the line of a built-in transport holds:

| Transport | It must have                                                  | It may have                           | Its address                                        |
| --------- | ------------------------------------------------------------- | ------------------------------------- | -------------------------------------------------- |
| obfs4     | `cert`, `iat-mode`                                            |                                       | the bridge's own                                   |
| webtunnel | an `https` `url`                                              | `servername`, `cert`                  | often a placeholder in `2001:db8::/32`             |
| meek      | an `https` `url`                                              | `front`, `cert`                       | a placeholder in `192.0.2.0/24` or `2001:db8::/32` |
| dnstt     | `pubkey`, `domain`, and one or more of `doh`, `dot` and `udp` | `cert`                                | the same                                           |
| snowflake | an `https` `url`, or `sqsqueue` with `sqscreds`               | [more](#snowflake-and-its-volunteers) | the same                                           |

| Transport | The name the network sees                                              | The name [looked up](#the-lookup-of-a-bridges-server) for a placeholder |
| --------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| obfs4     | none                                                                   | none                                                                    |
| webtunnel | the `servername`, or that of the `url`                                 | that of the `url`                                                       |
| meek      | the `front`, or that of the `url`                                      | the `front`, or that of the `url`                                       |
| dnstt     | the resolver's; with `udp`, the `domain` too                           | that of each resolver, as it is asked                                   |
| snowflake | that of the website that leads to the broker, unless `utls-nosni=true` | that of the website, and those of the STUN servers                      |

A line that is wrong fails on first use of the session, or from the call it is
given to:

| The line                                                                                                             | `error.code`                    |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| is no bridge line                                                                                                    | `ERR_INVALID_ARG_VALUE`         |
| lacks what its transport must have, has parameters that are too long, or names a transport the session does not have | `ERR_UNDERNEATH_INVALID_CONFIG` |

What differs between a built-in transport and a program:

|                         | Built in                                    | A program                                                                                                                                                         |
| ----------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transports`            | not needed; a program given is used instead | needed                                                                                                                                                            |
| The gate                | not an exposure, at a public address        | `'pluggableTransport'`, and `'loopback'`, where the Tor client talks to it. A session that refuses either fails on first use with `ERR_UNDERNEATH_INVALID_CONFIG` |
| `bridgeLookup`          | binds it                                    | does not                                                                                                                                                          |
| `session.checkBridge()` | tries it                                    | tries it, through the program                                                                                                                                     |
| When the session closes | ends with it                                | may run on                                                                                                                                                        |
| Who may change the file |                                             | only the user or the administrator, and every folder above it too, or the session does not start. On Windows this is not checked                                  |

### dnstt and its resolvers

dnstt carries Tor in questions to a DNS resolver, which passes them on to the
bridge's server. Any resolver that answers for the whole Internet will do:

| In the line | The resolver is asked                        | Written as                                   |
| ----------- | -------------------------------------------- | -------------------------------------------- |
| `doh`       | over HTTPS                                   | its address: `https://dns.example/dns-query` |
| `dot`       | over TLS                                     | a host, with a port if it is not 853         |
| `udp`       | in datagrams that anyone on the way can read | a host, with a port if it is not 53          |

| To                                                                         | Do this                                                                                                                                                    |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| use another resolver, where the one in the line is blocked                 | write it in place of the old one, with `192.0.2.4:80` as the line's address. Keep `pubkey` and `domain`, which are the bridge's                            |
| give several, which stand in for each other                                | separate them with commas, up to eight in all, as far as the line's [510 bytes](#supported-bridges) allow. They are tried in the order `doh`, `dot`, `udp` |
| use a resolver of your own, with no certificate from the web's authorities | give the hash of its certificate as `cert`, which goes for every resolver of the line                                                                      |

### snowflake and its volunteers

snowflake carries Tor through the machines of volunteers, most of them people
with a web page or a browser's extension open. The session asks a broker for a
volunteer, and reaches it by UDP as browsers reach each other in a call. The
volunteer passes on what comes to the bridge, and cannot read it. One that goes
is replaced, and the connection through Tor goes on.

A line as Tor gives it out needs no change:

| In the line                  | What it does                                                                                                                  | Without it                                                |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `url`                        | the broker, over HTTPS                                                                                                        | needed, unless there is `sqsqueue` with `sqscreds`        |
| `fronts`, or `front` for one | up to 16 websites, any of which leads to the broker                                                                           | the broker is reached under its own name                  |
| `ampcache`                   | a cache of AMP pages through which the broker is asked; the `url` must then have port 443                                     | the broker is asked by itself                             |
| `sqsqueue`, `sqscreds`       | a queue of Amazon's SQS through which it is asked, and its credentials; the `fronts` are then not used                        |                                                           |
| `ice`                        | up to 32 STUN servers, which tell the machine how it is seen from outside. Of more than two, half are asked, picked at random | only volunteers that can be reached without them are used |
| `max`                        | how many volunteers are kept at a time, up to 8: one carries the connection, and the others stand by                          | 1                                                         |
| `fingerprint`                | the bridge the volunteer passes the connection on to                                                                          | the Tor Project's first                                   |
| `utls-nosni`                 | with `true`, no website's name is shown                                                                                       | it is shown                                               |
| `cert`                       | the hash of a certificate, for a website of your own                                                                          | an authority of the web vouches for it                    |

The network has to let UDP through to addresses and ports not known beforehand.
Where it does not, `checkBridge()` fails at the stage `'transport'`.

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

| `reason`           | What it means                                                                                                             | What helps                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `'noNetwork'`      | the machine has no network                                                                                                | connect it to one                                                                                  |
| `'filtered'`       | the network seems to block Tor                                                                                            | bridges; check the clock too                                                                       |
| `'torUnreachable'` | no connection is made, it is too slow, or none of the kept or fetched bridges works                                       | bridges, or another network                                                                        |
| `'clockSkewed'`    | the machine's clock is wrong                                                                                              | set the clock                                                                                      |
| `'noRelayList'`    | the list of relays cannot be had                                                                                          | try later                                                                                          |
| `'serverNotFound'` | the name of a bridge's server, or of the service that gives bridges, could not be looked up, and no address is remembered | give the address with `bridgeAt()`, or with `address` of `fetchBridges`; or another `bridgeLookup` |
| `'other'`          | something else                                                                                                            | try again, then another way                                                                        |

| Step                          | Takes at most                                                         |
| ----------------------------- | --------------------------------------------------------------------- |
| A way that makes no progress  | 30 seconds                                                            |
| A way in all                  | 5 minutes, and 5 more to find a kept or fetched bridge that works     |
| A request for bridges         | 30 seconds for each bridge of `through`, and 30 openly                |
| `session.checkBridge()`       | 45 seconds once the trial begins; four run at a time, and others wait |
| A lookup of a bridge's server | 8 seconds                                                             |

| When                                                          | What the session does                                                                                                                                                             |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| There is no network                                           | it ends the start, since no way works without one                                                                                                                                 |
| The clock is wrong                                            | it tries its other ways, but asks for no bridges                                                                                                                                  |
| The start failed                                              | nothing by itself: the next call tries again, from the first way                                                                                                                  |
| A change of way failed                                        | the next call tries again. A session that listens on an onion address, or was offline, also tries by itself: after 30 seconds, then less and less often, down to every 10 minutes |
| The call that started it gave up, as with a timeout           | goes on with the same way at the next call. Give the first connection at least ten seconds: shorter ones, made far apart, never get beyond the first way                          |
| It was connected, and nothing comes through for three minutes | an automatic session goes another way, if it has one and the machine has a network; any other keeps the way it has                                                                |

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

| When you call `setReach()`                                               | What happens                                                                                                                                                          |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before the session has started                                           | it will start by the new way                                                                                                                                          |
| While it starts                                                          | it goes over to the new way, and `setReach()` resolves at once                                                                                                        |
| The way in use is still allowed, with the same bridges in the same order | nothing changes                                                                                                                                                       |
| It is not                                                                | the Tor client starts again by a way that is, and `setReach()` resolves once it has, or fails as `ready()` does. After a failure the way before is not taken up again |
| `reach` leaves the session no way                                        | it fails with `ERR_UNDERNEATH_INVALID_CONFIG`, and nothing changes                                                                                                    |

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

| `error.stage`  | What failed                  | The likely cause                                                                                                                                                          |
| -------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'connection'` | the connection to the bridge | it is gone or blocked, there is no network, or its server's name was not found, as the message says                                                                       |
| `'transport'`  | the transport's handshake    | a wrong line, a wrong clock, or interference. With a program of `transports`, anything before Tor's handshake: also a program that does not run, or a bridge that is gone |
| `'handshake'`  | Tor's handshake              | what answered is no Tor relay, or the clock is far ahead                                                                                                                  |
| `'identity'`   | the relay's identity         | the fingerprint is another relay's                                                                                                                                        |
| `'other'`      | something else               |                                                                                                                                                                           |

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
knows. A request the session cannot make, such as `direct: false` without
`through`, or one that needs a lookup with `bridgeLookup: false`, fails with
`ERR_UNDERNEATH_INVALID_CONFIG`. Any other failure is
`ERR_UNDERNEATH_NO_BRIDGES`:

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

The line of every built-in transport but obfs4 often holds a server's name and a
placeholder for its address. That name has to be looked up outside Tor, since
there is no way through Tor yet:

| Transport       | Whose name                                                          | No lookup if                                                                                                                                              |
| --------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| webtunnel, meek | the server's                                                        | `bridgeAt()` gave the line its address                                                                                                                    |
| dnstt           | each resolver's                                                     | the line has the resolvers' addresses in place of their names. `bridgeAt()` gives that of the first                                                       |
| snowflake       | that of the website that leads to the broker, and the STUN servers' | `bridgeAt()` gave the website's address, `fronts` has no more than that one website, and the line has the STUN servers' addresses in place of their names |

`bridgeLookup` says who does it:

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
not report them and `strict` does not refuse them. The exceptions are a bridge
at a private address and a transport's program, which pass the gate.

| Step                                       | Who can see it                                                                                                                                                                             | How to avoid it                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Connecting to a public relay               | the network sees that this machine uses Tor                                                                                                                                                | `mode: 'bridges'`, or `direct: false`                                                    |
| Connecting to a bridge without a transport | the network can recognize Tor                                                                                                                                                              | a bridge with a transport                                                                |
| Connecting to an obfs4 bridge              | the network sees bytes without a pattern, and the bridge's address                                                                                                                         |                                                                                          |
| Connecting to a webtunnel or meek bridge   | the network sees a visit to that server, and its name. The website in front of a meek bridge sees this machine's address and each request                                                  | a `servername` in a webtunnel line, for the network                                      |
| Asking a dnstt bridge's resolver           | the resolver sees this machine's address and the bridge's `domain`, and that this is a tunnel. The network sees the resolver's address and name, and with `udp` all that the resolver sees | `doh` in the line, for the network; nothing, for the resolver                            |
| Asking for a snowflake volunteer           | the website that leads to the broker sees this machine's address, and the network a visit to that website. The broker learns the addresses the STUN servers saw                            |                                                                                          |
| Connecting to snowflake volunteers         | each STUN server asked and each volunteer sees this machine's address. The network sees something like a call between browsers, for hours and with one stranger after another              |                                                                                          |
| Looking up a bridge's server               | the resolver sees the name that is looked up; a `servername` does not hide it                                                                                                              | `bridgeAt()`, or a function of your own                                                  |
| Asking for bridges openly                  | the network sees a connection to the Tor Project's service, and the resolver its name. The service sees this machine's address, the country if given, and the transports asked for         | `fetchBridges: false` and no call of `fetchBridges()`, or `through` with `direct: false` |

How a session that is connected goes on is in [Sessions](sessions.md).
