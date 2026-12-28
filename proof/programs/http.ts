// underneath/http, a GET through Tor.

import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';

import { Session } from 'underneath';
import http from 'underneath/http';

import { ONCE, passed, retried, taken } from './support.ts';

const session = new Session({ name: 'proof', persist: false });
const status = await retried(session, 'http.get', async () => {
  const request = http.get('http://example.com/', { headers: ONCE, session });
  const [response] = (await once(request, 'response')) as [IncomingMessage];
  response.resume();
  await once(response, 'end');
  return taken(response.statusCode);
});
if (status !== 200) {
  throw new Error(`http.get answered ${String(status)}`);
}
await session.close();
passed('http');
