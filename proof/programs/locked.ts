// Under the lock, node --permission --allow-addons with no network
// permission: Node's own networking is refused, and the package reaches
// the network through Tor alone.

import { once } from 'node:events';
import nodeNet from 'node:net';
import { promisify } from 'node:util';

import { fetch, isNetworkLocked, restoreDefaults, Session, useForDefaults } from 'underneath';
import dns, { type LookupAddress } from 'underneath/dns';
import net from 'underneath/net';

import { connected, head, ONCE, passed, retried, taken } from './support.ts';

if (!isNetworkLocked()) {
  throw new Error('the network is not locked');
}
// Node.js refuses its own connection before it makes a socket.
const direct = nodeNet.connect({ host: '192.0.2.1', port: 80 });
const [refusal] = (await once(direct, 'error').catch((error: unknown) => [error])) as [
  NodeJS.ErrnoException,
];
if (refusal.code !== 'ERR_ACCESS_DENIED') {
  throw new Error(`node:net was not refused: ${String(refusal)}`);
}

const session = new Session({ name: 'proof', persist: false, requireLock: true });
const status = await retried(session, 'fetch', async () => {
  const response = await fetch('https://example.com/', { headers: ONCE, session });
  await response.arrayBuffer();
  return taken(response.status);
});
const answer = await retried(session, 'net.connect', async () =>
  head(await connected(net.connect({ host: 'example.com', port: 80, session })), 'example.com'),
);
const found = await retried(session, 'dns.lookup', () =>
  promisify(
    (hostname: string, callback: (error: Error | null, addresses: LookupAddress[]) => void) => {
      dns.lookup(hostname, { all: true, session }, callback);
    },
  )('example.com'),
);
useForDefaults({ session });
const fetched = await retried(session, "Node's fetch", async () => {
  const response = await globalThis.fetch('https://example.com/', { headers: ONCE });
  await response.arrayBuffer();
  return taken(response.status);
});
restoreDefaults();
if (status !== 200 || !answer.startsWith('HTTP/') || found.length === 0 || fetched !== 200) {
  throw new Error(
    `answered ${String(status)}, ${answer}, ${String(found.length)}, ${String(fetched)}`,
  );
}
await session.close();
passed('locked');
