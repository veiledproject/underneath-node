// fetch of an https page, on the default session, as most programs use it.

import { defaultSession, fetch } from 'underneath';

import { passed, retried } from './support.ts';

const status = await retried(defaultSession, 'fetch', async () => {
  const response = await fetch('https://example.com/');
  await response.arrayBuffer();
  return response.status;
});
if (status !== 200) {
  throw new Error(`fetch answered ${String(status)}`);
}
await defaultSession.close();
passed('fetch');
