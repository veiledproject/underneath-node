// An onion address with client authorization: the client whose key it
// admits reaches it from its own session, and a session without the key
// does not.

import { once } from 'node:events';

import { onion, Session } from 'underneath';
import net from 'underneath/net';

import { passed, reachedOnion, within } from './support.ts';

const serving = new Session({ name: 'proof', persist: false });
const key = onion.generateKey();
const clientKey = onion.generateClientKey(key.address);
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
server.listen({ port: 80, onion: { key, clientAuth: [clientKey.publicKey] } });
await within(300_000, 'the onion address published', once(server, 'listening'));

const admitted = new Session({ name: 'proof-client', persist: false, clientKeys: [clientKey] });
const answer = await reachedOnion(admitted, key.address);
if (answer !== 'pong') {
  throw new Error(`the onion server said ${JSON.stringify(answer)}`);
}

const stranger = new Session({ name: 'proof-stranger', persist: false });
// The stranger joins the Tor network first, so that its refusal below is
// the service's, not a failure to start.
await within(300_000, 'the stranger joining the Tor network', stranger.ready());
const refused = await within(
  300_000,
  'a session without the client key',
  new Promise<Error | undefined>((resolve) => {
    const socket = net.connect({ host: key.address, port: 80, session: stranger });
    socket.once('connect', () => {
      socket.destroy();
      resolve(undefined);
    });
    socket.once('error', resolve);
  }),
);
if (refused === undefined) {
  throw new Error('a session without the client key reached the address');
}
if ((refused as NodeJS.ErrnoException).code !== 'ERR_UNDERNEATH_ONION_NEEDS_KEY') {
  throw new Error(`a session without the client key failed otherwise: ${refused.message}`);
}
console.error(`without a client key: ${refused.message}`);
server.close();
await stranger.close();
await admitted.close();
await serving.close();
passed('onion-auth');
