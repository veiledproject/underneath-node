// Compiled with the browser's types beside Node's, as TypeScript has them by
// default: there `RequestInit` and its like are the browser's. Every entry
// point is imported, so that each of the package's declarations is checked.

import * as underneath from 'underneath';
import * as dgram from 'underneath/dgram';
import * as dns from 'underneath/dns';
import * as promises from 'underneath/dns/promises';
import * as http from 'underneath/http';
import * as http2 from 'underneath/http2';
import * as https from 'underneath/https';
import * as net from 'underneath/net';
import * as testing from 'underneath/testing';
import * as tls from 'underneath/tls';

export const modules = [
  underneath,
  dgram,
  dns,
  promises,
  http,
  http2,
  https,
  net,
  testing,
  tls,
] as const;

export async function get(session: underneath.Session): Promise<unknown> {
  const dispatcher = new underneath.Dispatcher({ session });
  await underneath.fetch('https://example.com/', { dispatcher });
  // @ts-expect-error -- it has no dispatch method
  await underneath.fetch('https://example.com/', { dispatcher: {} });
  const response = await underneath.fetch('https://example.com/', { method: 'POST', body: 'x' });
  return response.json();
}
