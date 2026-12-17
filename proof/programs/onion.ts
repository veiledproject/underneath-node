// A server on an onion address, made in memory, which a second session
// reaches through Tor.

import { once } from 'node:events';

import { onion, Session } from 'underneath';
import net from 'underneath/net';

import { passed, reachedOnion, within } from './support.ts';

const serving = new Session({ name: 'proof', persist: false });
const key = onion.generateKey();
const server = net.createServer({ session: serving }, (socket) => {
  console.error('accepted a connection');
  // A stream through Tor cannot close one direction only, so the answer is
  // written and the client ends the stream; its end may arrive as a reset.
  socket.on('error', (error) => {
    console.error(`the client's stream: ${error.message}`);
  });
  socket.once('data', () => {
    socket.write('pong');
  });
});
server.listen({ port: 80, onion: { key } });
// 'listening' fires once the address is reachable, which can take minutes.
await within(300_000, 'the onion address published', once(server, 'listening'));

const client = new Session({ name: 'proof-client', persist: false });
const answer = await reachedOnion(client, key.address);
if (answer !== 'pong') {
  throw new Error(`the onion server said ${JSON.stringify(answer)}`);
}
server.close();
await client.close();
await serving.close();
passed('onion');
