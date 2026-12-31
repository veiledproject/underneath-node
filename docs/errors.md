# Errors

Errors are `Error`s with a `code`, as Node's own are, and code branches on
the `code`, never on the message. Where Node.js would set them, an error
also has `errno`, `syscall`, `hostname`, `address` or `port`; the
`address` of a Unix socket or a named pipe is its path, and a system
error's `errno` is the number Node.js gives it on that system, as
`util.getSystemErrorMap()` lists it; the errors of a `Resolver`'s
queries have none, as Node's do not:

```text
Error: connect ECONNREFUSED example.com:80
  errno: -61, code: 'ECONNREFUSED', syscall: 'connect', address: 'example.com', port: 80
```

Where the failure is one Node.js knows, the code is Node's own, so code
written for `node:net` handles it unchanged. Failures that only Tor or
the package can have use codes of the form `ERR_UNDERNEATH_*`.

## Handling errors

A socket emits its error as `'error'`; a promise rejects with it; a
callback gets it first:

```ts
import { TestSession } from 'underneath/testing';
import { connect } from 'underneath/net';

const session = new TestSession({ routes: { 'api.example.com:80': (socket) => socket.end() } });
session.failNext({ kind: 'timeout' });

const socket = connect({ host: 'api.example.com', port: 80, session });
socket.on('error', (error: NodeJS.ErrnoException) => {
  switch (error.code) {
    case 'ECONNREFUSED':
    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
    case 'ERR_UNDERNEATH_TOR_UNREACHABLE':
      console.warn(`${error.code}: try again later`);
      break;
    case 'ENOTFOUND':
      console.error(`no such host: ${error.message}`);
      break;
    default:
      throw error;
  }
});
```

`fetch` follows the standard: a request that fails before a response
rejects with a `TypeError` whose message is `fetch failed`, and the
package's error is its `cause`. A request whose `signal` is aborted
rejects with the signal's reason instead, an `AbortError` unless the
signal gave another:

```ts
import { fetch } from 'underneath';
import { TestSession } from 'underneath/testing';

const session = new TestSession();
session.failNext({ kind: 'notFound' });

try {
  await fetch('https://no-such-host.example.com/', { session });
} catch (error) {
  const cause = (error as Error).cause as NodeJS.ErrnoException | undefined;
  console.log(cause?.code); // 'ENOTFOUND'
}
```

A connection that takes longer than the dispatcher's `connectTimeout`,
10 seconds by default, fails `fetch` with a `cause` whose code is
`UND_ERR_CONNECT_TIMEOUT`, the code undici gives. The time counts once the session has
started, so joining the Tor network does not use it up; give a
[`Dispatcher`](modules.md) a longer `connectTimeout`
for slow destinations.

## The dispatcher's codes

`Dispatcher`, and so the package's `fetch`, fails with the codes undici
gives. A handler receives the error in `onResponseError` or `onError`;
`request()`, `stream()`, `upgrade()` and `connect()` reject with it, or
pass it to their callback; `pipeline()` destroys its stream with it; and
`fetch` rejects with a `TypeError` whose `cause` is the error.

| Code                                  | What happened                                                                                                                           |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `UND_ERR_INVALID_ARG`                 | A request or an option the dispatcher refuses, such as a header it manages itself or a `CONNECT` given to `request()`. Nothing is sent. |
| `UND_ERR_NOT_SUPPORTED`               | Something the dispatcher does not do, such as an `expect` header (use `expectContinue`) or `body.formData()`.                           |
| `UND_ERR_CONNECT_TIMEOUT`             | The connection took longer than `connectTimeout`.                                                                                       |
| `UND_ERR_HEADERS_TIMEOUT`             | The response's headers took longer than `headersTimeout`.                                                                               |
| `UND_ERR_BODY_TIMEOUT`                | The response's body paused for longer than `bodyTimeout`.                                                                               |
| `UND_ERR_HEADERS_OVERFLOW`            | The response's head is larger than `maxHeaderSize`.                                                                                     |
| `UND_ERR_RES_EXCEEDED_MAX_SIZE`       | The response's body is larger than `maxResponseSize`.                                                                                   |
| `UND_ERR_REQ_CONTENT_LENGTH_MISMATCH` | The request's body is longer or shorter than its `content-length`, with `strictContentLength` on, as it is by default.                  |
| `UND_ERR_MAX_ORIGINS_REACHED`         | The dispatcher serves `maxOrigins` origins already.                                                                                     |
| `UND_ERR_ABORTED`                     | The request was aborted without a reason of its own; a signal's reason is given as it is.                                               |
| `UND_ERR_SOCKET`                      | The connection closed, or the server cancelled an HTTP/2 stream, before the response ended.                                             |
| `ERR_HTTP2_STREAM_ERROR`              | The server ended an HTTP/2 stream with an error before the response ended.                                                              |
| `UND_ERR_CLOSED`                      | The dispatcher is closing.                                                                                                              |
| `UND_ERR_DESTROYED`                   | The dispatcher was destroyed, or has closed.                                                                                            |
| `ERR_STREAM_PREMATURE_CLOSE`          | The stream given to `stream()` closed before the body was written, with no error of its own.                                            |

## Node's codes

These are the codes of Node's own modules, used with the same meaning.

### Connections

| Code           | What happened                                                                                                                                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ECONNREFUSED` | The destination refused the connection, or the exit relay would not connect to that address or port.                                                                                                                     |
| `ETIMEDOUT`    | The connection through Tor took too long: the destination, or the relay that connects to it, did not answer in time.                                                                                                     |
| `ENOTFOUND`    | The name does not exist: the exit relay found no address for it. A lookup fails with it too when the name has no address of the family asked for.                                                                        |
| `EAI_AGAIN`    | The name could not be looked up through Tor, for another reason than its not existing. Trying again may succeed.                                                                                                         |
| `ECONNRESET`   | The connection was reset, by its destination or because its path through the Tor network closed.                                                                                                                         |
| `EHOSTUNREACH` | This client could not build a path through the Tor network. Or no exit relay allows the port, and then only another port helps. The destination was never asked; trying again later, or on another network, may succeed. |
| `ENOTCONN`     | The socket given as `beside` is not connected.                                                                                                                                                                           |
| `EINVAL`       | The destination is no address to connect to, such as `0.0.0.0`, a multicast or broadcast address, or a host that is not a valid name.                                                                                    |

A direct connection, to a private address, a Unix socket or a named pipe,
fails with the system's code, as in `node:net`: `ENOENT` for a Unix socket
that does not exist, `EACCES`, `EADDRINUSE`, `EADDRNOTAVAIL`, `EPIPE`,
`EMFILE`, `ENETUNREACH` and so on. So do the files of the session's state: `keepOnionKey()` fails
with `EDQUOT` when 64 keys are kept already, and with `EIO`, as
`wipeOnionKey()` does, when the kept keys cannot be opened, and `purge()` with `EACCES`
for a folder that does not belong to the user alone.

### Lookups

| Code         | What happened                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| `ENOTFOUND`  | The name has no address.                                                                               |
| `ENODATA`    | `resolve4` or `resolve6` found no address of that family.                                              |
| `ENOTIMP`    | A record type other than `A` and `AAAA`, or `lookupService`: Tor looks up addresses alone.             |
| `ECANCELLED` | `resolver.cancel()` was called.                                                                        |
| `EINVAL`     | `reverse` was given something that is not an IP address, or a lookup an onion address, which has none. |

### Arguments and state

| Code                             | What happened                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `ERR_INVALID_ARG_TYPE`           | An argument or option is of the wrong type.                                                             |
| `ERR_INVALID_ARG_VALUE`          | An argument or option has a value that cannot be used.                                                  |
| `ERR_OUT_OF_RANGE`               | A number or a list is outside the range allowed.                                                        |
| `ERR_MISSING_ARGS`               | `connect()` was called with neither a port nor a path, or a datagram call without an argument it needs. |
| `ERR_HTTP2_UNSUPPORTED_PROTOCOL` | `http2.connect` was given a URL that is neither `http:` nor `https:`.                                   |
| `ERR_SOCKET_BAD_PORT`            | A port is not a whole number from 0 to 65535.                                                           |
| `ERR_SOCKET_CONNECTING`          | `socket.connect()` was called on a socket that is connecting or connected.                              |
| `ERR_SOCKET_CLOSED`              | The socket is destroyed.                                                                                |
| `ERR_SERVER_ALREADY_LISTEN`      | `server.listen()` was called again without closing.                                                     |
| `ERR_SERVER_NOT_RUNNING`         | `server.close()` or `setClientAuth()` on a server that does not listen.                                 |
| `ABORT_ERR`                      | The `signal` given was aborted. The error's `name` is `'AbortError'`.                                   |

### Datagrams

`underneath/dgram` uses the codes of `node:dgram`:

| Code                             | What happened                                                                    |
| -------------------------------- | -------------------------------------------------------------------------------- |
| `ERR_SOCKET_BAD_TYPE`            | `createSocket()` was given a type other than `'udp4'` and `'udp6'`.              |
| `ERR_SOCKET_ALREADY_BOUND`       | `bind()` was called on a socket that is bound or binding.                        |
| `ERR_SOCKET_DGRAM_IS_CONNECTED`  | `connect()` on a connected socket, or `send()` with an address on one.           |
| `ERR_SOCKET_DGRAM_NOT_CONNECTED` | `disconnect()` or `remoteAddress()` on a socket that is not connected.           |
| `ERR_SOCKET_DGRAM_NOT_RUNNING`   | The socket is closed.                                                            |
| `ERR_SOCKET_BAD_BUFFER_SIZE`     | A buffer size is not a whole number.                                             |
| `ERR_SOCKET_BUFFER_SIZE`         | A buffer size was set or read before the socket is bound.                        |
| `ERR_BUFFER_OUT_OF_BOUNDS`       | The offset and length given to `send()` fall outside the buffer.                 |
| `EMSGSIZE`                       | A datagram is larger than UDP can carry.                                         |
| `EBADF`                          | A member that needs the bound socket, such as `address()`, was called before it. |

Argument errors are thrown at once, as Node.js throws them. A function that
returns a promise rejects with them, and those of `listen()`'s `onion` and `admit` options come as the server's `'error'`. The others come as the call's error.

Under [the lock](protection.md#the-lock-chosen-at-launch), Node.js itself
fails its own network calls with `ERR_ACCESS_DENIED`. The package's
connections never fail with it. Importing the package needs
`--allow-fs-read` for its folder, and fails with this code without it.

## The package's codes

| Code                              | What happened                                                                                                                                                                                                                                                                                                                       |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ERR_UNDERNEATH_REFUSED`          | The session's gate refused something that would have gone outside Tor. The error's `exposure` says what: `'loopback'`, `'localNetwork'` and so on.                                                                                                                                                                                  |
| `ERR_UNDERNEATH_TOR_UNREACHABLE`  | The session could not connect to the Tor network by any way its `reach` allows. The `'notReached'` events say why. A later call tries again. Once the session has been connected, its `'offline'` event says why it lost it. From `session.reconnect()`: a relay could not be reached again, and the connection to it stays in use. |
| `ERR_UNDERNEATH_WAY_CHANGED`      | The session went over to another way to the Tor network while the call waited. Make the call again. A connection that was open fails with `ECONNRESET`.                                                                                                                                                                             |
| `ERR_UNDERNEATH_BRIDGE_FAILED`    | The bridge given to `session.checkBridge()` does not work. The error's `stage` says [how far it came](reaching-tor.md#try-a-bridge).                                                                                                                                                                                                |
| `ERR_UNDERNEATH_NO_BRIDGES`       | The Tor Project gave `session.fetchBridges()` no bridges. The error's `reason` says [why](reaching-tor.md#get-bridges-from-the-tor-project).                                                                                                                                                                                        |
| `ERR_UNDERNEATH_CLOSED`           | The session is closed.                                                                                                                                                                                                                                                                                                              |
| `ERR_UNDERNEATH_NOT_LOCKED`       | The session has `requireLock`, and Node's permission model does not lock Node's networking.                                                                                                                                                                                                                                         |
| `ERR_UNDERNEATH_SESSION_OPEN`     | `purge()` was called for a name whose session is open in this process.                                                                                                                                                                                                                                                              |
| `ERR_UNDERNEATH_SESSION_CONFLICT` | A session of the same name is open in this process with other options.                                                                                                                                                                                                                                                              |
| `ERR_UNDERNEATH_OBSOLETE`         | The Tor network no longer accepts this release. Connections through Tor fail until the package is updated; direct connections continue.                                                                                                                                                                                             |
| `ERR_UNDERNEATH_LOCAL_NAME`       | The name belongs to this machine or its network, such as `printer` or `nas.local`, and neither the session's `hosts`, `setHost()` nor the hosts file gives it an address. It is never sent to a relay.                                                                                                                              |
| `ERR_UNDERNEATH_INVALID_ADDRESS`  | The Tor client refused the destination as one it cannot reach through Tor, such as an address of this machine or its network given with `beside`.                                                                                                                                                                                   |
| `ERR_UNDERNEATH_INVALID_CONFIG`   | The session's options cannot be used, such as a name that is not a plain file name, or a table of the session is full: 64 addresses a name, 4096 names, 1024 client keys, 1024 onion addresses. The message says what is wrong.                                                                                                     |
| `ERR_UNDERNEATH_WORKING_DIR`      | The session's working folder could not be made.                                                                                                                                                                                                                                                                                     |
| `ERR_UNDERNEATH_INVALID_ONION`    | The name ends in `.onion` but is not a valid onion address.                                                                                                                                                                                                                                                                         |
| `ERR_UNDERNEATH_ONION_NOT_FOUND`  | The onion service could not be found: it is not published, or not running.                                                                                                                                                                                                                                                          |
| `ERR_UNDERNEATH_ONION_NO_ANSWER`  | The onion service is published, but did not answer.                                                                                                                                                                                                                                                                                 |
| `ERR_UNDERNEATH_ONION_NEEDS_KEY`  | The onion service requires client authorization, and the session has no key for it.                                                                                                                                                                                                                                                 |
| `ERR_UNDERNEATH_ONION_WRONG_KEY`  | The onion service requires client authorization, and does not accept the session's key for it.                                                                                                                                                                                                                                      |
| `ERR_UNDERNEATH_ONION_KEY_IN_USE` | Another client key for the onion service is in use, given with `session.addClientKey()` or held by a scope of `clientKey` for a connection being made.                                                                                                                                                                              |
| `ERR_UNDERNEATH_NOT_PUBLISHED`    | The Tor client has given up publishing the onion address, so clients cannot reach it. To try again, close every server on the address, then listen again.                                                                                                                                                                           |
| `ERR_UNDERNEATH_INVALID_CLIENTS`  | The Tor client refused the clients given for an onion address.                                                                                                                                                                                                                                                                      |
| `ERR_UNDERNEATH_INVALID_KEY`      | A key could not be read or made: a service folder or key file that holds no key, or is not private to the user, or bytes or text that are no key.                                                                                                                                                                                   |
| `ERR_UNDERNEATH_UNSUPPORTED`      | Tor cannot do what the call asks, such as listening on `0.0.0.0` or a public address (a server with no host listens on `localhost`).                                                                                                                                                                                                |
| `ERR_UNDERNEATH_FAILED`           | The Tor client failed for another reason, such as a relay on the connection's path. Trying again may succeed.                                                                                                                                                                                                                       |
| `ERR_UNDERNEATH_BINARY`           | The native addon for this platform is missing or cannot be loaded. The message says how to install it, or that the package has no addon for the platform.                                                                                                                                                                           |

`ERR_UNDERNEATH_BINARY` comes on the first use of the addon. Call
`loadNative()` at start to fail at once instead:

```ts
import { loadNative } from 'underneath';

loadNative();
```

## Warnings

The package emits these process warnings, which `process.on('warning')`
receives with their `code`:

| Code                           | When                                                                                     |
| ------------------------------ | ---------------------------------------------------------------------------------------- |
| `UNDERNEATH_DIRECT_CONNECTION` | `watch()` is on, and Node.js opened a connection itself, outside the package: once each. |
| `UNDERNEATH_NO_CLIENT_ADDRESS` | Code read `remoteAddress` of an anonymous client of an onion service: once a process.    |
| `UNDERNEATH_TEST_SESSION`      | A `TestSession` was created while `NODE_ENV` is `production`: once a process.            |
