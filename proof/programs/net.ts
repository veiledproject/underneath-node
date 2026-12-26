// underneath/net, connecting by name through Tor, and with `early`, writing
// before the connection is made.

import { Session } from 'underneath';
import net from 'underneath/net';

import { connected, head, passed, retried } from './support.ts';

const session = new Session({ name: 'proof', persist: false });
const answer = await retried(session, 'net.connect', async () =>
  head(await connected(net.connect({ host: 'example.com', port: 80, session })), 'example.com'),
);
if (!answer.startsWith('HTTP/')) {
  throw new Error(`not an HTTP answer: ${JSON.stringify(answer)}`);
}
const early = await retried(session, 'net.connect early', async () => {
  const socket = net.connect({ host: 'example.com', port: 80, session, early: true });
  let connects = 0;
  socket.on('connect', () => {
    connects += 1;
  });
  const text = await head(socket, 'example.com');
  if (connects !== 1) {
    throw new Error(`'connect' came ${String(connects)} times before the answer`);
  }
  return text;
});
if (!early.startsWith('HTTP/')) {
  throw new Error(`not an HTTP answer to an early write: ${JSON.stringify(early)}`);
}
await session.close();
passed('net');
