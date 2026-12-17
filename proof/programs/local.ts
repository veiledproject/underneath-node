// A loopback server of the package and a connection to it, directly, beside
// a connection through Tor.

import { once } from 'node:events';

import { Session } from 'underneath';
import net from 'underneath/net';

import { connected, head, passed, retried, within } from './support.ts';

const session = new Session({ name: 'proof', persist: false });
const server = net.createServer({ session }, (socket) => {
  socket.end('pong');
});
server.listen({ host: '127.0.0.1', port: 47001 });
await within(60_000, 'listen', once(server, 'listening'));
const local = await within(
  60_000,
  'the loopback connection',
  connected(net.connect({ host: '127.0.0.1', port: 47001, session })),
);
let said = '';
for await (const chunk of local) {
  said += String(chunk);
}
if (said !== 'pong') {
  throw new Error(`the loopback server said ${JSON.stringify(said)}`);
}
server.close();
const answer = await retried(session, 'net.connect', async () =>
  head(await connected(net.connect({ host: 'example.com', port: 80, session })), 'example.com'),
);
if (!answer.startsWith('HTTP/')) {
  throw new Error(`not an HTTP answer: ${JSON.stringify(answer)}`);
}
await session.close();
passed('local');
