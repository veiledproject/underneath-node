// Fetches a web page from wherever it runs, a network that blocks Tor
// included, and prints each way to the Tor network that it tries.
//
// The bridges on the command line come first, if there are any, then Tor's
// public relays, then bridges the Tor Project gives for the country it runs
// in. The first that works is used, and the next run begins with it. Trying
// the relays, and asking for bridges, can be seen by whoever watches the
// network: for users who may be at risk, use `mode: 'bridges'` instead.
//
//     node examples/automatic.ts
//     node examples/automatic.ts https://example.com/ 'obfs4 192.0.2.3:443 …'

import { fetch, Session, type UnderneathError } from 'underneath';

const [url = 'https://example.com/', ...bridges] = process.argv.slice(2);

await using session = new Session({
  name: 'underneath-examples',
  reach: { mode: 'automatic', prefer: bridges },
});
session.on('trying', ({ way }) => {
  console.error(way === 'fetched' ? 'looking for a bridge' : `trying ${way}`);
});
session.on('notReached', ({ way, reason }) => {
  console.error(`${way} did not work: ${reason}`);
});

try {
  // Waits until one way works, or until none is left.
  await session.ready();
  console.error(`connected by ${String(session.way)}`);
  const response = await fetch(url, { session });
  console.log(await response.text());
} catch (error) {
  const { code, message } = error as UnderneathError;
  console.error(`${code}: ${message}`);
  process.exitCode = 1;
}
