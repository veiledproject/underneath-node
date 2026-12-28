// Type tests of the public declarations: what users write must compile, and
// each misuse below must fail to, as `@ts-expect-error` asserts. The file is
// typechecked after the build, by `npm run typecheck:types`, and never run.
// It imports the package by its name, as users do, so it checks the built
// declarations, not the source.

import type { Agent, MockAgent } from 'undici';
import type { Server as NodeHttpServer } from 'node:http';
import type { Http2SecureServer as NodeHttp2SecureServer } from 'node:http2';
import type { Server as NodeHttpsServer } from 'node:https';
import type { Duplex } from 'node:stream';
import type { Server as NodeTlsServer } from 'node:tls';

import fastify from 'fastify';
import { WebSocketServer } from 'ws';

import underneath, {
  defaultSession,
  Dispatcher,
  fetch,
  onion,
  Session,
  type Exposure,
  type SessionInterface,
  useForDefaults,
} from 'underneath';
import dgram, { createSocket, type RemoteInfo } from 'underneath/dgram';
import dns, { promises as dnsPromises } from 'underneath/dns';
import { lookup } from 'underneath/dns/promises';
import http from 'underneath/http';
import http2 from 'underneath/http2';
import https from 'underneath/https';
import net, { connect, createServer, type Socket } from 'underneath/net';
import { TestSession } from 'underneath/testing';
import tls from 'underneath/tls';

/** True when `A` and `B` are the same type. */
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function expectType<T extends true>(): T | undefined {
  return undefined;
}

export async function checks(): Promise<void> {
  // Sessions take plain options, and refuse what is not one.
  const session = new Session({ name: 'app', persist: 'freshGuards', refuse: ['loopback'] });
  // @ts-expect-error: persist is a boolean or 'freshGuards'
  new Session({ persist: 'always' });
  // @ts-expect-error: an exposure is one of the named kinds
  new Session({ refuse: ['everything'] });
  // @ts-expect-error: the identity is bytes, not text
  new Session({ identity: 'me' });
  // @ts-expect-error: client keys are ClientKey objects, not their text
  new Session({ clientKeys: ['descriptor:x25519:AAAA'] });
  session.on('exposure', ({ exposure, to }) => {
    expectType<Equal<typeof to, string>>();
    expectType<Equal<typeof exposure, Exposure>>();
  });
  // @ts-expect-error: no such event
  session.on('connected', () => undefined);
  // A scope is a session, wherever one is taken.
  const alice: Session = session.with({ isolation: 'alice', family: 4, exit: { keep: true } });
  await fetch('https://example.com/', { session: alice });
  // @ts-expect-error: a scope's family is 4 or 6
  session.with({ family: 5 });
  // @ts-expect-error: a scope cannot read another hosts file, only none
  session.with({ hostsFile: '/etc/hosts' });
  new Session({ hosts: { 'printer.lan': ['192.168.1.20'] } });
  // @ts-expect-error: a host's addresses are a list
  new Session({ hosts: { 'printer.lan': '192.168.1.20' } });
  const sessions: SessionInterface[] = [session, defaultSession, new TestSession()];
  void sessions;

  // net reads as node:net, and its Socket is a Duplex.
  const socket: Socket = connect({ host: 'example.com', port: 80, session });
  const duplex: Duplex = socket;
  void duplex;
  connect(80, 'example.com');
  // @ts-expect-error: a port is a number or a numeric string, not an object
  connect({ host: 'example.com', port: { value: 80 } });
  const server = createServer({ session }, (accepted) => accepted.end());
  server.listen({ port: 80, onion: { key: onion.generateKey(), clientAddresses: 'circuit' } });
  // @ts-expect-error: clientAddresses takes only 'circuit'
  server.listen({ port: 80, onion: { key: onion.generateKey(), clientAddresses: 'ip' } });
  // @ts-expect-error: an onion listener needs its key
  server.listen({ port: 80, onion: {} });
  server.listen({ port: 80, onion: { key: onion.generateKey(), publish: false } });
  server.setPublished(true);
  // @ts-expect-error: clientAuth takes public keys, not client keys
  server.listen({
    port: 80,
    onion: { key: onion.generateKey(), clientAuth: [onion.generateClientKey('x')] },
  });
  expectType<Equal<typeof net.connect, typeof connect>>();

  // dgram reads as node:dgram, with the session as an option.
  const udp = createSocket({ type: 'udp4', session }, (msg, rinfo) => {
    expectType<Equal<typeof msg, Buffer>>();
    expectType<Equal<typeof rinfo, RemoteInfo>>();
  });
  udp.bind(0, '127.0.0.1', () => undefined);
  udp.bind({ port: 0, address: '192.168.1.2' });
  udp.send('ping', 41234, '127.0.0.1', (error, bytes) => {
    expectType<Equal<typeof error, Error | null>>();
    expectType<Equal<typeof bytes, number>>();
  });
  udp.send(Buffer.from('ping'), 0, 4, 41234, '127.0.0.1');
  udp.send(['a', new Uint8Array([1])], 41234);
  udp.on('message', (msg, rinfo) => {
    expectType<Equal<typeof rinfo.family, 'IPv4' | 'IPv6'>>();
    void msg;
  });
  // @ts-expect-error: a socket is udp4 or udp6
  createSocket('udp5');
  // @ts-expect-error: a message is bytes or a string, not a number
  udp.send(42, 41234, '127.0.0.1');
  // @ts-expect-error: no such event
  udp.on('data', () => undefined);
  expectType<Equal<typeof dgram.createSocket, typeof createSocket>>();
  expectType<Equal<ReturnType<typeof udp.setTTL>, number>>();

  // Keys are objects, never strings.
  const key = onion.generateKey();
  expectType<Equal<ReturnType<typeof key.export>, Buffer>>();
  // @ts-expect-error: a key is not a string
  const text: string = key;
  void text;
  const client: onion.ClientKey = onion.generateClientKey(key.address);
  expectType<Equal<typeof client.publicKey, onion.ClientPublicKey>>();
  // @ts-expect-error: the public key's constructor is private
  new onion.ClientPublicKey();

  // fetch is the standard one, with a session.
  const response = await fetch('https://example.com/', { session });
  expectType<Equal<typeof response, Response>>();
  // @ts-expect-error: a session is a Session, not its name
  await fetch('https://example.com/', { session: 'app' });
  new Dispatcher({ session });
  useForDefaults({ session });
  // @ts-expect-error: the defaults switch takes options, not a session alone
  useForDefaults(session);

  // dns reads as node:dns.
  dns.lookup('example.com', (error, address, family) => {
    expectType<Equal<typeof error, NodeJS.ErrnoException | null>>();
    expectType<Equal<typeof address, string>>();
    expectType<Equal<typeof family, number>>();
  });
  const found = await lookup('example.com', { all: true });
  expectType<Equal<typeof found, { address: string; family: number }[]>>();
  const names = await dnsPromises.reverse('192.0.2.1');
  expectType<Equal<typeof names, string[]>>();

  // The modules have default exports, as Node's have.
  void [underneath, http.get, https.get, http2.connect, tls.connect];
  http.get({ host: 'example.com', session });
  // An agent given with a session is the one used, as in Node's own options.
  http.get({ host: 'example.com', session, agent: new http.Agent({ session }) });
  // @ts-expect-error: an agent is an Agent, false or undefined
  http.get({ host: 'example.com', agent: 'none' });

  // Node's own servers behind a listener take the package's listen options,
  // and nothing Node's `listen(handle: any)` would let through.
  const credentials = { key: 'key', cert: 'cert' };
  const webServers = [
    http.createServer(),
    https.createServer(credentials),
    tls.createServer(credentials),
    http2.createServer(),
    http2.createSecureServer(credentials),
  ] as const;
  for (const web of webServers) {
    web.listen({ port: 80, onion: { key: onion.generateKey() } }).setPublished(false);
    web.listen(0, '127.0.0.1', () => undefined);
    web.listen('/tmp/app.sock');
  }
  const [webHttp, webHttps, webTls, webH2c, webH2] = webServers;
  // @ts-expect-error: a misspelt onion is no option
  webHttp.listen({ port: 80, onoin: { key: onion.generateKey() } });
  // @ts-expect-error: an onion listener's key is an OnionKey
  webHttp.listen({ port: 80, onion: { key: 42 } });
  // @ts-expect-error: an onion listener needs its key
  webHttps.listen({ port: 443, onion: {} });
  // @ts-expect-error: clientAddresses takes only 'circuit'
  webTls.listen({ port: 443, onion: { key: onion.generateKey(), clientAddresses: 'ip' } });
  // @ts-expect-error: a misspelt onion is no option
  webH2c.listen({ port: 80, onoin: {} });
  // @ts-expect-error: an onion listener's key is an OnionKey
  webH2.listen({ port: 443, onion: { key: 'key' } });
  // They are Node's own servers wherever one is taken.
  const nodeServer: NodeHttpServer = webHttp;
  const nodeSecureServer: NodeHttpsServer = webHttps;
  const nodeTlsServer: NodeTlsServer = webTls;
  const nodeH2: NodeHttp2SecureServer = webH2;
  void [nodeServer, nodeSecureServer, nodeTlsServer, nodeH2];
  new WebSocketServer({ server: webHttp });
  new WebSocketServer({ server: webHttps });
  fastify({ serverFactory: (handler) => http.createServer(handler) });

  // Hooks that would make a connection around the session are not taken.
  // @ts-expect-error: every connection is the session's
  http.get({ host: 'example.com', createConnection: () => connect(80, 'example.com') });
  // @ts-expect-error: the session looks up every name
  tls.connect({ host: 'example.com', port: 443, lookup: () => undefined });
  // @ts-expect-error: every connection is the session's
  http2.connect('https://example.com', { createConnection: () => connect(443, 'example.com') });

  // The test session is a Session.
  const test = new TestSession({ routes: { '*:443': () => undefined } });
  const asSession: Session = test;
  void asSession;
  // @ts-expect-error: a route's handler is a function or a server
  new TestSession({ routes: { 'example.com:80': 'nowhere' } });
}

// `fetch` takes undici's own dispatchers, and options typed as Node's.
export async function fetchWith(agent: Agent, mock: MockAgent, init: RequestInit): Promise<void> {
  await fetch('https://example.com/', { dispatcher: agent });
  await fetch('https://example.com/', { dispatcher: mock });
  await fetch('https://example.com/', init);
}
