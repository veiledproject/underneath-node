import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import nodeHttp from 'node:http';
import { type AddressInfo, BlockList } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { fetch as undiciFetch } from 'undici';

import { createServer } from '../src/http.ts';
import { createServer as createNetServer, type Socket as NetSocket } from '../src/net.ts';
import https from '../src/https.ts';
import { Dispatcher, fetch, type Session } from '../src/index.ts';
import { TestSession } from '../src/testing.ts';
import { selfSigned } from './certificate.ts';
import { resetsAllowed, testSession } from './support.ts';

describe('fetch', () => {
  const credentials = selfSigned();
  let session: Session;
  let plainPort: number;
  let securePort: number;
  const servers: { close: (callback: () => void) => unknown; closeAllConnections: () => void }[] =
    [];

  before(async () => {
    session = testSession();
    const plain = createServer({ session }, (req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ method: req.method, url: req.url }));
    });
    plain.listen(0, '127.0.0.1');
    await once(plain, 'listening');
    plainPort = (plain.address() as AddressInfo).port;
    const secure = https.createServer({ ...credentials, session }, (_req, res) => {
      res.end('secure');
    });
    secure.listen(0, '127.0.0.1');
    await once(secure, 'listening');
    securePort = (secure.address() as AddressInfo).port;
    servers.push(plain, secure);
  });

  after(async () => {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    }
    await session.close();
  });

  it('fetches through the session and returns Node’s own Response', async () => {
    const response = await fetch(`http://127.0.0.1:${String(plainPort)}/json`, {
      session,
      method: 'POST',
    });
    assert.ok(response instanceof Response);
    assert.deepEqual(await response.json(), { method: 'POST', url: '/json' });
  });

  it('fetches over TLS with the options of its dispatcher', async () => {
    const dispatcher = new Dispatcher({ session, connect: { ca: credentials.cert } });
    const response = await fetch(`https://localhost:${String(securePort)}/`, { dispatcher });
    assert.equal(await response.text(), 'secure');
    await dispatcher.close();
  });

  it('refuses a certificate it cannot verify', async () => {
    await assert.rejects(
      fetch(`https://localhost:${String(securePort)}/`, { session }),
      (error: Error) => {
        const cause = error.cause as NodeJS.ErrnoException | undefined;
        assert.match(cause?.code ?? '', /SELF_SIGNED|UNABLE_TO_VERIFY/);
        return true;
      },
    );
  });

  it('is a dispatcher for Node’s own fetch and for undici’s', async () => {
    const dispatcher = new Dispatcher({ session });
    const viaNode = await globalThis.fetch(`http://127.0.0.1:${String(plainPort)}/node`, {
      dispatcher,
    } as unknown as RequestInit);
    assert.deepEqual(await viaNode.json(), { method: 'GET', url: '/node' });
    // undici's declarations name its own class; the dispatcher is any object
    // that dispatches, so it is cast, as with Node's own `fetch`.
    const viaUndici = await undiciFetch(`http://127.0.0.1:${String(plainPort)}/undici`, {
      dispatcher: dispatcher as never,
    });
    assert.deepEqual(await viaUndici.json(), { method: 'GET', url: '/undici' });
    assert.equal(dispatcher.session, session);
    await dispatcher.close();
  });

  it('fails with the session’s error, as the cause', async () => {
    const refusing = testSession({ refuse: ['loopback'] });
    await assert.rejects(
      fetch(`http://127.0.0.1:${String(plainPort)}/`, { session: refusing }),
      (error: Error) => {
        assert.equal(
          (error.cause as NodeJS.ErrnoException | undefined)?.code,
          'ERR_UNDERNEATH_REFUSED',
        );
        return true;
      },
    );
    await refusing.close();
  });

  it('refuses a session it cannot use, rather than go through the default one', async () => {
    await assert.rejects(
      fetch(`http://127.0.0.1:${String(plainPort)}/`, { session: {} as never }),
      { code: 'ERR_INVALID_ARG_TYPE' },
    );
    assert.throws(() => new Dispatcher({ session: {} as never }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
  });

  it('refuses what undici takes in connect and the session cannot honour', () => {
    for (const connect of [
      () => undefined,
      { socketPath: '/tmp/app.sock' },
      { blockList: new BlockList() },
    ]) {
      assert.throws(() => new Dispatcher({ session, connect } as never), {
        code: 'ERR_INVALID_ARG_VALUE',
      });
    }
  });

  it('refuses a factory, whose pools would not connect through the session', () => {
    assert.throws(() => new Dispatcher({ session, factory: () => undefined } as never), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
  });

  it('throws for TLS options Node.js cannot use, before it connects', () => {
    assert.throws(() => new Dispatcher({ session, connect: { ciphers: 'NO-SUCH-CIPHER' } }), {
      code: 'ERR_SSL_NO_CIPHER_MATCH',
    });
  });

  it('takes the handler of an earlier undici, as Node’s own fetch on Node.js 22 and 24 gives', async () => {
    const dispatcher = new Dispatcher({ session });
    const chunks: Buffer[] = [];
    const status = await new Promise<number>((resolve, reject) => {
      let code = 0;
      dispatcher.dispatch(
        { origin: `http://127.0.0.1:${String(plainPort)}`, path: '/legacy', method: 'GET' },
        {
          onConnect: () => undefined,
          onHeaders: (statusCode: number) => {
            code = statusCode;
            return true;
          },
          onData: (chunk: Buffer) => {
            chunks.push(chunk);
            return true;
          },
          onComplete: () => {
            resolve(code);
          },
          onError: reject,
        },
      );
    });
    assert.equal(status, 200);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), {
      method: 'GET',
      url: '/legacy',
    });
    await dispatcher.close();
  });

  it('bounds the connection, TLS with it, by connectTimeout', async () => {
    const accepted: NetSocket[] = [];
    const silent = createNetServer({ session }, (socket) => {
      accepted.push(resetsAllowed(socket));
    });
    silent.listen(0, '127.0.0.1');
    await once(silent, 'listening');
    const { port } = silent.address() as AddressInfo;
    const dispatcher = new Dispatcher({ session, connectTimeout: 50 });
    const started = Date.now();
    await assert.rejects(
      fetch(`https://localhost:${String(port)}/`, { dispatcher }),
      (error: Error) => {
        assert.equal(
          (error.cause as { code?: string } | undefined)?.code,
          'UND_ERR_CONNECT_TIMEOUT',
        );
        return true;
      },
    );
    assert.ok(Date.now() - started < 5000);
    await dispatcher.destroy();
    for (const socket of accepted) {
      socket.destroy();
    }
    await silent[Symbol.asyncDispose]();
  });

  it('starts connectTimeout once the session has joined the Tor network', async () => {
    const site = nodeHttp.createServer((_req, res) => {
      res.end('joined');
    });
    const joining = new TestSession({
      bootstrap: { delay: 300 },
      lookups: { 'example.com': ['93.184.215.14'] },
      routes: { 'example.com:80': site },
    });
    const dispatcher = new Dispatcher({ session: joining, connectTimeout: 50 });
    const response = await fetch('http://example.com/', { dispatcher });
    assert.equal(await response.text(), 'joined');
    await dispatcher.close();
    await joining.close();
  });

  it('keeps no TLS session when maxCachedSessions is 0 at the top', async () => {
    const reused: boolean[] = [];
    const tls12 = https.createServer(
      { ...credentials, session, maxVersion: 'TLSv1.2' },
      (req, res) => {
        reused.push((req.socket as unknown as { isSessionReused(): boolean }).isSessionReused());
        res.setHeader('connection', 'close');
        res.end('ok');
      },
    );
    tls12.listen(0, '127.0.0.1');
    await once(tls12, 'listening');
    const { port } = tls12.address() as AddressInfo;
    const dispatcher = new Dispatcher({
      session,
      allowH2: false,
      maxCachedSessions: 0,
      connect: { ca: credentials.cert },
    });
    for (let i = 0; i < 2; i += 1) {
      const response = await fetch(`https://localhost:${String(port)}/`, { dispatcher });
      await response.text();
    }
    assert.deepEqual(reused, [false, false]);
    await dispatcher.close();
    tls12.closeAllConnections();
    await new Promise<void>((resolve) =>
      tls12.close(() => {
        resolve();
      }),
    );
  });

  it(
    'connects to socketPath through the session',
    { skip: process.platform === 'win32' },
    async () => {
      const path = join(tmpdir(), `underneath-node-test-fetch-${String(process.pid)}.sock`);
      const local = createServer({ session }, (req, res) => {
        res.end(`unix ${req.url ?? ''}`);
      });
      local.listen(path);
      await once(local, 'listening');
      const dispatcher = new Dispatcher({ session, socketPath: path });
      const response = await fetch('http://localhost/over-unix', { dispatcher });
      assert.equal(await response.text(), 'unix /over-unix');
      await dispatcher.close();
      local.closeAllConnections();
      await new Promise<void>((resolve) =>
        local.close(() => {
          resolve();
        }),
      );
    },
  );
});

describe('importing the package', () => {
  const children = (process as { permission?: { has(scope: string): boolean } }).permission;

  it(
    'leaves the global dispatcher of earlier undici releases as it was',
    {
      // The emulated runs cannot start a child: its node is a foreign binary.
      skip:
        (children !== undefined && !children.has('child')) ||
        process.env['UNDERNEATH_TEST_NO_CHILDREN'] === '1',
    },
    () => {
      // Node's own fetch is set up first, as an application's use of it
      // would; on Node.js 22 and 24 its undici keeps its dispatcher under
      // the key of earlier releases only.
      const script = `
        new Request('http://example.com/');
        const legacy = Symbol.for('undici.globalDispatcher.1');
        const before = globalThis[legacy];
        await import(${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)});
        console.log(before !== undefined && globalThis[legacy] === before);
      `;
      const child = spawnSync(
        process.execPath,
        [
          ...process.execArgv.filter((flag) => !flag.startsWith('--test')),
          '--input-type=module',
          '-e',
          script,
        ],
        { encoding: 'utf8', timeout: 20_000 },
      );
      assert.equal(child.status, 0, child.stderr);
      assert.equal(child.stdout.trim(), 'true');
    },
  );
});

it('keeps Node’s fetch as it was when the package loaded', async () => {
  const replaced = globalThis.fetch;
  let called = false;
  globalThis.fetch = () => {
    called = true;
    return Promise.reject(new Error('the replaced fetch'));
  };
  try {
    const session = new TestSession({
      routes: { 'kept.example.com:80': nodeHttp.createServer((_req, res) => res.end('kept')) },
    });
    const response = await fetch('http://kept.example.com/', { session });
    assert.equal(await response.text(), 'kept');
    assert.equal(called, false);
    await session.close();
  } finally {
    globalThis.fetch = replaced;
  }
});
