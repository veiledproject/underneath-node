// Fetches a web page with every level of protection the package offers.
//
// The session refuses everything outside Tor and keeps nothing for the
// next run. `useForDefaults()` routes Node's own `fetch`, HTTP, HTTPS and
// `WebSocket` through it, so the request below is Node's own global
// `fetch`, with nothing of the package in the call: the way a dependency
// that knows nothing of the package makes its requests. `watch()` reports
// any connection Node.js still makes by itself. With `--require-lock`, the
// session refuses to start unless Node's permission model locks Node's own
// networking, which needs Node.js 25 or later and the flags below. The lock
// does not cover other native addons, which `--allow-addons` admits too, or
// child processes and workers started with flags of their own.
//
//     node examples/hardened.ts
//     node examples/hardened.ts example.com/index.html
//     node --permission --allow-addons --allow-fs-read=. examples/hardened.ts example.com --require-lock

import { isNetworkLocked, restoreDefaults, Session, useForDefaults, watch } from 'underneath';

const args = process.argv.slice(2);
const requireLock = args.includes('--require-lock');
const url = (args.find((arg) => !arg.startsWith('--')) ?? 'example.com').replace(/^https:\/\//, '');

await using session = new Session({
  name: 'underneath-examples',
  // Refuses loopback, the local network, Unix sockets and named pipes.
  strict: true,
  // Keeps nothing for the next run: the session joins the Tor network
  // afresh. The Tor client's working files last while it runs.
  persist: false,
  requireLock,
});
session.on('exposure', ({ exposure, to }) => {
  console.warn(`outside Tor: ${exposure} to ${to}`);
});
console.log(`Node's networking locked: ${String(isNetworkLocked())}`);
// The session checks the lock as it opens: here, before anything is sent.
await session.ready();

process.on('warning', (warning) => {
  if ((warning as NodeJS.ErrnoException).code === 'UNDERNEATH_DIRECT_CONNECTION') {
    console.warn(warning.message);
  }
});
const stop = watch();
useForDefaults({ session });
try {
  // Node's own fetch, through the session. `redirect: 'manual'` keeps a
  // redirect from leading to a plain `http:` address.
  const response = await fetch(`https://${url}`, { redirect: 'manual' });
  console.log(response.status, response.headers.get('content-type'));
  await response.body?.cancel();
} finally {
  restoreDefaults();
  stop();
}
