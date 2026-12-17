// The world the doctests run in, loaded before each example: every session
// the example opens, the default session included, is a test session of
// `underneath/testing`, so nothing reaches any network. Every name has an
// address, and every host answers: on port 80 with HTTP, on 443 with HTTPS
// and HTTP/2 under a certificate the example trusts, and on any other port
// by echoing what it is sent.

import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { createSecureServer, type Http2ServerRequest, type Http2ServerResponse } from 'node:http2';
import {
  createSecureContext,
  getCACertificates,
  type SecureContext,
  setDefaultCACertificates,
} from 'node:tls';

import type * as SessionModule from '../src/session.ts';
import type * as TestingModule from '../src/testing.ts';
import { authority, issue } from '../test/certificate.ts';

// The built package, the same modules the examples load through
// `underneath`, so that the opener set here is the one they use.
const session = (await import(
  new URL('../dist/session.js', import.meta.url).href
)) as typeof SessionModule;
const testing = (await import(
  new URL('../dist/testing.js', import.meta.url).href
)) as typeof TestingModule;

/** Answers every request with what it asked for, as JSON. */
function answer(
  request: IncomingMessage | Http2ServerRequest,
  response: ServerResponse | Http2ServerResponse,
): void {
  request.resume();
  request.on('end', () => {
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({
        ok: true,
        method: request.method,
        host: request.headers.host ?? request.headers[':authority'],
        path: request.url,
      }),
    );
  });
}

const ca = authority();
setDefaultCACertificates([...getCACertificates('default'), ca.cert]);
const contexts = new Map<string, SecureContext>();

const web = createHttpServer(answer);
const secure = createSecureServer(
  {
    allowHTTP1: true,
    SNICallback(name, callback) {
      let context = contexts.get(name);
      if (context === undefined) {
        context = createSecureContext(issue(ca, name));
        contexts.set(name, context);
      }
      callback(null, context);
    },
  },
  answer,
);

session.openEveryWith((given) =>
  session.nativeSession(
    new testing.TestSession({
      name: given.name,
      strict: given.strict,
      refuse: given.refuse as SessionModule.Exposure[],
      routes: {
        '*:80': web,
        '*:443': secure,
        '*': (socket) => socket.pipe(socket),
      },
      lookups: { '*': ['192.0.2.1'] },
    }),
  ),
);
