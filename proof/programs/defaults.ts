// useForDefaults(), then Node's own fetch, http.get and https.get, which
// the defaults switch sends through the session.

import { once } from 'node:events';
import nodeHttp, { type IncomingMessage } from 'node:http';
import nodeHttps from 'node:https';

import { restoreDefaults, Session, useForDefaults } from 'underneath';

import { ONCE, passed, retried, taken } from './support.ts';

const session = new Session({ name: 'proof', persist: false });
useForDefaults({ session });

const fetched = await retried(session, 'fetch', async () => {
  const response = await globalThis.fetch('https://example.com/', { headers: ONCE });
  await response.arrayBuffer();
  return taken(response.status);
});
const status = async (get: typeof nodeHttp.get, url: string): Promise<number | undefined> => {
  const request = get(url, { headers: ONCE });
  const [response] = (await once(request, 'response')) as [IncomingMessage];
  response.resume();
  await once(response, 'end');
  return taken(response.statusCode);
};
const plain = await retried(session, 'http.get', () => status(nodeHttp.get, 'http://example.com/'));
const secure = await retried(session, 'https.get', () =>
  status(nodeHttps.get, 'https://example.com/'),
);
if (fetched !== 200 || plain !== 200 || secure !== 200) {
  throw new Error(`answered ${String(fetched)}, ${String(plain)} and ${String(secure)}`);
}
restoreDefaults();
nodeHttp.globalAgent.destroy();
nodeHttps.globalAgent.destroy();
await session.close();
passed('defaults');
