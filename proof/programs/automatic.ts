// An automatic session where nothing blocks Tor: it goes by the relays, so
// it looks nothing up outside Tor and asks nobody for bridges. The lookup
// refuses, so it asks nobody even where the relays fail.

import { fetch, Session } from 'underneath';

import { ONCE, passed, retried, taken } from './support.ts';

const asked: string[] = [];
const session = new Session({
  name: 'proof',
  persist: false,
  strict: true,
  reach: 'automatic',
  bridgeLookup: (name) => {
    asked.push(name);
    throw new Error('the proof looks nothing up');
  },
});
session.on('notReached', ({ way, reason }) => {
  console.error(`${way}: ${reason}`);
});
const status = await retried(session, 'fetch', async () => {
  const response = await fetch('https://example.com/', { headers: ONCE, session });
  await response.arrayBuffer();
  return taken(response.status);
});
const { way } = session;
await session.close();
if (status !== 200 || way !== 'relays' || asked.length > 0) {
  throw new Error(`answered ${String(status)} by ${String(way)}, and looked up ${asked.join()}`);
}
passed('automatic');
