// Fetches a web page over HTTPS with the standard `fetch`.
//
// The program is written as it would be with Node's own `fetch`: only the
// import differs, and the request names the session it goes through. It
// fetches the host and path it is given, `example.com` by default, and
// prints the status and the page of the first response as it comes, a
// redirect included, so everything printed came over TLS. TLS runs end to
// end, so the exit relay sees only where the request goes, and the server
// does not learn where the program runs.
//
//     node examples/fetch-https.ts
//     node examples/fetch-https.ts example.com/index.html

import { fetch, Session } from 'underneath';

const url = (process.argv[2] ?? 'example.com').replace(/^https:\/\//, '');

await using session = new Session({ name: 'underneath-examples' });

// The first request waits a few seconds while the session joins the Tor
// network; later runs start faster, from the state the session keeps. At
// most 1 MiB of the page is read, whatever the server sends.
// `redirect: 'manual'` keeps a redirect from leading to a plain `http:`
// address: the response printed is the one this request received.
const response = await fetch(`https://${url}`, { session, redirect: 'manual' });
console.log(response.status);

const LIMIT = 1 << 20;
const chunks: Buffer[] = [];
let length = 0;
if (response.body !== null) {
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    const piece = Buffer.from(chunk.subarray(0, LIMIT - length));
    chunks.push(piece);
    length += piece.length;
    if (length === LIMIT) {
      // Leaving the loop cancels the body, and the rest is not read.
      break;
    }
  }
}
console.log(Buffer.concat(chunks).toString());
