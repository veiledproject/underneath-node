// An echo server on loopback with `underneath/net`.
//
// It listens on 127.0.0.1:7000, or on the port it is given. Connect to it
// from another terminal, for example with `nc`:
//
//     node examples/echo-server.ts 7000
//     nc 127.0.0.1 7000

import { Session } from 'underneath';
import { createServer } from 'underneath/net';

const port = Number(process.argv[2] ?? 7000);

// A loopback address is reached directly, not anonymously, so the session
// reports the server as an exposure. `refuse: ['loopback']` in the session's
// options would make `listen` fail instead.
const session = new Session({ name: 'underneath-examples' });
session.on('exposure', ({ exposure, to }) => {
  console.error(`exposure: ${exposure}, at ${to}`);
});

const server = createServer({ session }, (socket) => {
  socket.pipe(socket);
  socket.on('error', (error) => {
    console.error(
      `${socket.remoteAddress ?? ''}:${String(socket.remotePort ?? '')}: ${error.message}`,
    );
  });
});
server.listen(port, '127.0.0.1', () => {
  const address = server.address() as { address: string; port: number };
  console.log(`echoing on ${address.address}:${String(address.port)}`);
});
server.on('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
