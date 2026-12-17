// Connects to an onion address, sends a line and prints the echo, with
// `underneath/net`.
//
// Start `onion-server` first, and give this program the address and port it
// prints:
//
//     node examples/onion-server.ts
//     node examples/onion-client.ts <address>.onion:7000

import { once } from 'node:events';

import { Session } from 'underneath';
import { connect } from 'underneath/net';

const target = /^([a-z2-7]{56}\.onion):(\d{1,5})$/.exec(process.argv[2] ?? '');
if (target === null) {
  console.error('usage: onion-client.ts <address>.onion:<port>');
  process.exit(2);
}
const [, host = '', port = ''] = target;

await using session = new Session({ name: 'underneath-examples' });

// An onion address leads to the service itself: it is never looked up as a
// name, and neither side learns where the other runs. The first connection
// waits while the session joins the Tor network; later runs start faster,
// from the state the session keeps.
const socket = connect({ host, port: Number(port), session });
await once(socket, 'connect');
socket.write('hello\n');

// A stream through Tor cannot close one direction only, so the client
// reads the six bytes it expects back rather than waiting for the end.
// Leaving the loop destroys the socket.
const echo = Buffer.alloc(6);
let read = 0;
for await (const chunk of socket) {
  read += (chunk as Buffer).copy(echo, read);
  if (read === echo.length) {
    break;
  }
}
if (read < echo.length) {
  console.error('the connection closed before the echo came back');
  process.exitCode = 1;
} else {
  process.stdout.write(echo);
}
