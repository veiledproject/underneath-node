// Libraries that take an agent, run through this package's agents against
// local servers of its own, and Fastify on a server of the package's, as
// the guide shows it.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';

import axios from 'axios';
import Fastify from 'fastify';
import got from 'got';
import nodeFetch from 'node-fetch';
import WebSocket, { WebSocketServer } from 'ws';

import { Agent, createServer } from '../src/http.ts';
import https, { Agent as HttpsAgent } from '../src/https.ts';
import type { Session } from '../src/index.ts';
import { selfSigned } from './certificate.ts';
import { testSession } from './support.ts';

describe('libraries that take an agent', () => {
  const credentials = selfSigned();
  let session: Session;
  let server: ReturnType<typeof createServer>;
  let secure: ReturnType<typeof https.createServer>;
  let base: string;
  let secureBase: string;
  let agent: Agent;
  let secureAgent: HttpsAgent;

  before(async () => {
    session = testSession();
    server = createServer({ session }, (req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ url: req.url }));
    });
    const sockets = new WebSocketServer({ server });
    sockets.on('connection', (socket) => {
      socket.on('message', (data) => {
        socket.send(`echo ${Buffer.from(data as Buffer).toString()}`);
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    secure = https.createServer({ ...credentials, session }, (req, res) => {
      res.end(`secure ${req.url ?? ''}`);
    });
    secure.listen(0, '127.0.0.1');
    await once(secure, 'listening');
    secureBase = `https://localhost:${String((secure.address() as AddressInfo).port)}`;
    agent = new Agent({ session, keepAlive: true });
    secureAgent = new HttpsAgent({ session, ca: credentials.cert, keepAlive: true });
  });

  after(async () => {
    agent.destroy();
    secureAgent.destroy();
    for (const each of [server, secure]) {
      each.closeAllConnections();
      await new Promise<void>((resolve) =>
        each.close(() => {
          resolve();
        }),
      );
    }
    await session.close();
  });

  it('got, with a deadline for each phase, through Tor', async () => {
    const { TestSession } = await import('../src/testing.ts');
    const nodeHttp = await import('node:http');
    const slow = nodeHttp.createServer((_req, res) => {
      setTimeout(() => res.end('slow'), 90);
    });
    const through = new TestSession({
      bootstrap: { delay: 20 },
      routes: { 'slow.example.com:80': slow },
    });
    const viaTor = new Agent({ session: through });
    try {
      const text = await got('http://slow.example.com/', {
        agent: { http: viaTor },
        timeout: { lookup: 55, connect: 200, response: 1000 },
        retry: { limit: 0 },
      }).text();
      assert.equal(text, 'slow');
    } finally {
      viaTor.destroy();
      await through.close();
    }
  });

  it('axios, over http and https', async () => {
    const plain = await axios.get<{ url: string }>(`${base}/axios`, {
      httpAgent: agent,
      proxy: false,
    });
    assert.deepEqual(plain.data, { url: '/axios' });
    const tls = await axios.get<string>(`${secureBase}/axios`, {
      httpsAgent: secureAgent,
      proxy: false,
    });
    assert.equal(tls.data, 'secure /axios');
  });

  it('got, over http and https', async () => {
    const plain = await got(`${base}/got`, { agent: { http: agent } }).json<{ url: string }>();
    assert.deepEqual(plain, { url: '/got' });
    const tls = await got(`${secureBase}/got`, { agent: { https: secureAgent } }).text();
    assert.equal(tls, 'secure /got');
  });

  it('node-fetch, over http and https', async () => {
    const plain = await nodeFetch(`${base}/node-fetch`, { agent });
    assert.deepEqual(await plain.json(), { url: '/node-fetch' });
    const tls = await nodeFetch(`${secureBase}/node-fetch`, { agent: secureAgent });
    assert.equal(await tls.text(), 'secure /node-fetch');
  });

  it('ws, a WebSocket through the agent', async () => {
    const socket = new WebSocket(`${base.replace('http', 'ws')}/ws`, { agent });
    await once(socket, 'open');
    socket.send('hello');
    const [message] = (await once(socket, 'message')) as [Buffer];
    assert.equal(String(message), 'echo hello');
    socket.close();
    await once(socket, 'close');
  });
});

describe("Fastify, with the guide's serverFactory", () => {
  it('app.close() closes the server listened on directly, through the onClose hook', async () => {
    const session = testSession();
    try {
      const app = Fastify({ serverFactory: (handler) => createServer({ session }, handler) });
      app.get('/', () => ({ hello: 'from Fastify' }));
      app.addHook('onClose', async () => {
        await app.server[Symbol.asyncDispose]();
      });
      await app.ready();
      app.server.listen(0, '127.0.0.1');
      await once(app.server, 'listening');
      const port = (app.server.address() as AddressInfo).port;
      const response = await got(`http://127.0.0.1:${String(port)}/`, {
        agent: { http: new Agent({ session }) },
      }).json();
      assert.deepEqual(response, { hello: 'from Fastify' });
      await app.close();
      assert.equal(app.server.listening, false);
    } finally {
      await session.close();
    }
  });
});
