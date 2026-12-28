// A session that keeps its state, in the proof's own cache folder: it
// seals the state when closed, and a session opened again starts from it.

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { fetch, Session } from 'underneath';

import { ONCE, passed, retried, taken } from './support.ts';

const page = async (session: Session): Promise<number | undefined> =>
  retried(session, 'fetch', async () => {
    const response = await fetch('https://example.com/', { headers: ONCE, session });
    await response.arrayBuffer();
    return taken(response.status);
  });

const first = new Session({ name: 'proof' });
const status = await page(first);
await first.close();
const state = join(process.env['XDG_CACHE_HOME'] ?? '', 'proof', 'tor-state');
if (status !== 200 || !existsSync(state)) {
  throw new Error(
    `answered ${String(status)}, and the state is ${existsSync(state) ? '' : 'not '}kept`,
  );
}

const again = new Session({ name: 'proof' });
again.on('stateDiscarded', () => {
  throw new Error('the kept state was discarded');
});
const second = await page(again);
await again.close();
if (second !== 200) {
  throw new Error(`answered ${String(second)}`);
}
passed('kept-state');
