// An echo server on an onion address of its own, with `underneath/net`.
//
// Run it first. It prints its address, waits until clients can reach it,
// and says so with the command that runs `onion-client` against it:
//
//     node examples/onion-server.ts
//     node examples/onion-client.ts <address>.onion:7000
//
// The address stays the same from run to run on this machine.

import { Session } from 'underneath';
import { createServer } from 'underneath/net';

// The port clients connect to on the onion address.
const PORT = 7000;

const session = new Session({ name: 'underneath-examples' });

// The key owns the onion address. Keeping it under a fixed label gives
// every run the same key, and so the same address.
const key = await session.keepOnionKey('onion-server');

// No port opens on this machine. Clients reach the address only through
// the Tor network, and neither side learns where the other runs.
const server = createServer({ session }, (socket) => {
  socket.pipe(socket);
  socket.on('error', (error) => {
    console.error(error.message);
  });
});
server.on('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});

// Making the address reachable takes from seconds to a minute or more,
// longer on the first run while the session joins the Tor network. An
// address that is unreachable before it was ever reachable has been given
// up; later, the session keeps trying.
let published = false;
session.on('unreachable', ({ address }) => {
  if (published) {
    console.error(`${address} cannot be reached for now; still trying`);
  } else {
    console.error(`${address} could not be published`);
    process.exitCode = 1;
    server.close(() => void session.close());
  }
});
session.on('reachable', () => {
  published = true;
  console.log(`reachable: node examples/onion-client.ts ${key.address}:${String(PORT)}`);
});

// The server listens first without publishing the address, so it says
// where it listens once it does, then publishes the address.
server.listen({ port: PORT, onion: { key, publish: false } }, () => {
  console.log(`listening on ${key.address}:${String(PORT)}`);
  server.setPublished(true);
});
