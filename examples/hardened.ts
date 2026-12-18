// Fetches a web page with every level of protection the package offers.
//
// The session refuses everything outside Tor and keeps nothing on disk.
// `useForDefaults()` routes Node's own `fetch`, HTTP, HTTPS and
// `WebSocket` through it, so the request below is Node's own global
// `fetch`, with nothing of the package in the call: the way a dependency
// that knows nothing of the package makes its requests. `watch()` reports
// any connection Node.js still makes by itself. With `--require-lock`, the
// session refuses to start unless Node's permission model locks Node's own
// networking, which needs Node.js 25 or later and the flags below.
//
//     node examples/hardened.ts
//     node examples/hardened.ts example.com/index.html
//     node --permission --allow-addons --allow-fs-read=. examples/hardened.ts example.com --require-lock

import { isNetworkLocked, restoreDefaults, Session, useForDefaults, watch } from 'underneath';

const url = (process.argv[2] ?? 'example.com').replace(/^https:\/\//, '');
const requireLock = process.argv.includes('--require-lock');

await using session = new Session({
  name: 'underneath-examples',
  // Refuses loopback, the local network, Unix sockets and named pipes.
  strict: true,
  // Writes nothing to disk: the session joins the Tor network afresh.
  persist: false,
  requireLock,
});
session.on('exposure', ({ exposure, to }) => {
  console.warn(`outside Tor: ${exposure} to ${to}`);
});
console.log(`Node's networking locked: ${String(isNetworkLocked())}`);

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
