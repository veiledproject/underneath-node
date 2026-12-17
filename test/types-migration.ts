// Code written for Node's own modules, with only its imports changed: it
// must compile against the package unchanged, with no cast. The file is
// typechecked with `types.ts` and never run.

import { fetch } from 'underneath';
import dgram from 'underneath/dgram';
import dns from 'underneath/dns';
import dnsPromises from 'underneath/dns/promises';
import http from 'underneath/http';
import http2 from 'underneath/http2';
import https from 'underneath/https';
import net from 'underneath/net';
import tls from 'underneath/tls';

export async function migrated(): Promise<void> {
  // Each default export is also a namespace of the module's types.
  const endSocket = (s: net.Socket) => s.end();
  const options: https.RequestOptions = { method: 'GET' };
  const resume = (x: http.IncomingMessage) => x.resume();
  const respond = (r: http.ServerResponse) => r.end();
  const request = (r: http.ClientRequest) => r.end();
  const endTls = (s: tls.TLSSocket) => s.end();
  const closeH2 = (s: http2.ClientHttp2Session) => {
    s.close();
  };
  const closeUdp = (s: dgram.Socket) => s.close();
  const lookupOptions: dns.LookupOptions = { family: 4 };
  const mx: dns.MxRecord[] = [];
  const address: net.AddressInfo | null = null;
  const server: net.Server | null = null;
  const tlsOptions: tls.ConnectionOptions = { servername: 'example.org' };
  const agentOptions: http.AgentOptions = { keepAlive: true };
  const bind: dgram.BindOptions = { port: 0 };
  const resolver: dnsPromises.Resolver | null = null;
  void [endSocket, options, resume, respond, request, endTls, closeH2, closeUdp];
  void [lookupOptions, mx, address, server, tlsOptions, agentOptions, bind, resolver];

  // net's tuning options are taken.
  net.connect({ port: 80, noDelay: true, keepAlive: true, keepAliveInitialDelay: 1000 });
  net.createServer({
    highWaterMark: 4096,
    noDelay: true,
    keepAlive: true,
    keepAliveInitialDelay: 1000,
    pauseOnConnect: false,
    allowHalfOpen: false,
  });

  // Callbacks get Node's errors, with their code, and Node's records.
  dns.lookup('example.org', (e, a, f) => {
    console.log(e?.code, a, f);
  });
  dns.resolve4('example.org', (e, a) => {
    console.log(e?.code, a);
  });
  dns.resolveMx('example.org', (e, a) => {
    console.log(e?.code, a[0]?.exchange);
  });
  dns.resolve('example.org', 'MX', (e, a: dns.MxRecord[]) => {
    console.log(e?.errno, a);
  });
  dns.resolveSoa('example.org', (e, a) => {
    console.log(e?.syscall, a.nsname);
  });
  dns.resolveTxt('example.org', (_e, a) => {
    console.log(a.flat());
  });
  dns.lookupService('127.0.0.1', 22, (e, h, s) => {
    console.log(e?.code, h, s);
  });
  dns.lookup('host', { hints: dns.ADDRCONFIG }, console.log);

  // fetch takes a standard RequestInit.
  const init: RequestInit = { signal: AbortSignal.timeout(1000) };
  await fetch('https://example.org', init);
  await fetch('https://example.org', { method: 'POST', body: 'x', headers: { a: 'b' } });

  // An HTTPS agent takes Node's TLS session to resume, a Buffer.
  new https.Agent({ session: Buffer.alloc(10) });
}
