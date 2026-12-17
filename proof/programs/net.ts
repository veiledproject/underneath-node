// underneath/net, connecting by name through Tor.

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
await session.close();
passed('net');
