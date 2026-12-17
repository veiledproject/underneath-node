// Fetches a web page with `underneath/net`.
//
// The program is written as it would be for `node:net`: only the import
// differs, and the socket takes the session it connects through. It sends
// an HTTP/1.0 request for the host and path it is given, `example.com` by
// default, and prints the response. It speaks plain HTTP only. A connection
// to a host on the Internet is anonymous: the server does not learn where
// the program runs. A host the hosts file gives a local address is reached
// directly, as the session reports.
//
//     node examples/fetch.ts
//     node examples/fetch.ts example.com/index.html

import { Session } from 'underneath';
import { connect } from 'underneath/net';

const url = (process.argv[2] ?? 'example.com').replace(/^http:\/\//, '');
const slash = url.indexOf('/');
const host = slash < 0 ? url : url.slice(0, slash);
const path = slash < 0 ? '/' : url.slice(slash);

// The application's name keeps the state this program keeps between runs
// apart from that of other programs.
await using session = new Session({ name: 'underneath-examples' });

// The first connection waits a few seconds while the session joins the Tor
// network. What it learns there is kept, so later runs start faster. The
// name is never looked up on this machine.
const socket = connect({ host, port: 80, session }, () => {
  socket.end(`GET ${path} HTTP/1.0\r\nHost: ${host}\r\n\r\n`);
});

// The request is plain HTTP, which the exit relay can read: use TLS for
// anything that should stay private. At most 1 MiB of the answer is read,
// whatever the server sends.
const LIMIT = 1 << 20;
const chunks: Buffer[] = [];
let length = 0;
for await (const chunk of socket) {
  const piece = (chunk as Buffer).subarray(0, LIMIT - length);
  chunks.push(piece);
  length += piece.length;
  if (length === LIMIT) {
    // Leaving the loop destroys the socket, and the rest is not read.
    break;
  }
}
console.log(Buffer.concat(chunks).toString());
