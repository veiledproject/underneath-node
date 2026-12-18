import assert from 'node:assert/strict';
import { once } from 'node:events';
import nodeHttp from 'node:http';
import nodeHttps from 'node:https';
import nodeNet, { type AddressInfo } from 'node:net';
import { after, afterEach, before, describe, it } from 'node:test';

import { getGlobalDispatcher } from 'undici';

import { Agent, createServer } from '../src/http.ts';
import {
  type ExposureEvent,
  isNetworkLocked,
  restoreDefaults,
  Session,
  useForDefaults,
  usingDefaults,
  watch,
} from '../src/index.ts';
import { openWith } from '../src/session.ts';
import { auditing } from '../src/lock.ts';
import { hostsFile, testSession } from './support.ts';

const locked = isNetworkLocked();

describe('the defaults switch', () => {
  let session: Session;
  let server: nodeHttp.Server;
  let port: number;

  before(async () => {
    session = testSession();
    server = createServer({ session }, (req, res) => {
      res.end(`default ${req.url ?? ''}`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    ({ port } = server.address() as AddressInfo);
  });

  afterEach(() => {
    restoreDefaults();
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    await session.close();
  });

  it('changes nothing until it is called', () => {
    assert.equal(usingDefaults(), false);
    assert.ok(!(nodeHttp.globalAgent instanceof Agent));
  });

  it('sends Node’s own http.get, with no agent, through the session', async () => {
    const before = nodeHttp.globalAgent;
    useForDefaults({ session });
    assert.equal(usingDefaults(), true);
    assert.ok(nodeHttp.globalAgent instanceof Agent);
    const exposures: ExposureEvent[] = [];
    const listener = (event: ExposureEvent): void => {
      exposures.push(event);
    };
    session.on('exposure', listener);
    const req = nodeHttp.get(`http://127.0.0.1:${String(port)}/plain`);
    const [response] = (await once(req, 'response')) as [nodeHttp.IncomingMessage];
    response.setEncoding('utf8');
    let text = '';
    for await (const chunk of response) {
      text += chunk as string;
    }
    session.off('exposure', listener);
    assert.equal(text, 'default /plain');
    assert.ok(exposures.some((event) => event.exposure === 'loopback'));
    restoreDefaults();
    assert.equal(nodeHttp.globalAgent, before);
    assert.equal(usingDefaults(), false);
  });

  it('sends Node’s own fetch, with no dispatcher, through the session', async () => {
    const before = getGlobalDispatcher();
    useForDefaults({ session });
    const response = await fetch(`http://127.0.0.1:${String(port)}/fetch`);
    assert.equal(await response.text(), 'default /fetch');
    restoreDefaults();
    assert.equal(getGlobalDispatcher(), before);
  });

  it('moves https.globalAgent too, and puts back the first defaults however often it is called', () => {
    const before = nodeHttps.globalAgent;
    useForDefaults({ session });
    const other = testSession();
    useForDefaults({ session: other });
    // The later call wins, for both of Node's agents.
    assert.equal((nodeHttps.globalAgent as unknown as { session?: unknown }).session, other);
    assert.equal((nodeHttp.globalAgent as unknown as { session?: unknown }).session, other);
    restoreDefaults();
    assert.equal(nodeHttps.globalAgent, before);
    restoreDefaults();
    assert.equal(nodeHttps.globalAgent, before);
  });

  it('puts back each global dispatcher exactly as it was', () => {
    const global = globalThis as unknown as Record<symbol, unknown>;
    const current = Symbol.for('undici.globalDispatcher.2');
    const legacy = Symbol.for('undici.globalDispatcher.1');
    const before = { current: global[current], legacy: global[legacy] };
    const mine = { dispatch: () => true };
    global[legacy] = mine;
    try {
      useForDefaults({ session });
      assert.notEqual(global[legacy], mine);
      restoreDefaults();
      assert.equal(global[legacy], mine);
      assert.equal(global[current], before.current);
    } finally {
      global[legacy] = before.legacy;
    }
  });

  it('changes nothing for a session that is not one, and says when other code replaced the defaults', () => {
    const before = nodeHttp.globalAgent;
    assert.throws(
      () => {
        useForDefaults({ session: 42 as never });
      },
      { code: 'ERR_INVALID_ARG_TYPE' },
    );
    assert.equal(nodeHttp.globalAgent, before);
    assert.equal(usingDefaults(), false);
    useForDefaults({ session });
    assert.equal(usingDefaults(), true);
    const other = new nodeHttp.Agent();
    nodeHttp.globalAgent = other;
    assert.equal(usingDefaults(), false);
    restoreDefaults();
    assert.equal(nodeHttp.globalAgent, before);
  });

  it('says when other code replaced either global dispatcher', () => {
    const global = globalThis as unknown as Record<symbol, unknown>;
    const before = nodeHttp.globalAgent;
    for (const slot of [
      Symbol.for('undici.globalDispatcher.1'),
      Symbol.for('undici.globalDispatcher.2'),
    ]) {
      useForDefaults({ session });
      assert.equal(usingDefaults(), true);
      const installed = global[slot];
      global[slot] = { dispatch: () => true };
      try {
        assert.equal(usingDefaults(), false);
      } finally {
        global[slot] = installed;
      }
      restoreDefaults();
    }
    assert.equal(nodeHttp.globalAgent, before);
  });

  it('leaves alone code that passes an agent of its own', async () => {
    useForDefaults({ session });
    const own = new Agent({ session });
    const req = nodeHttp.get(`http://127.0.0.1:${String(port)}/own`, { agent: own });
    const [response] = (await once(req, 'response')) as [nodeHttp.IncomingMessage];
    response.resume();
    assert.equal((req as unknown as { agent: unknown }).agent, own);
    own.destroy();
  });

  it('sends Node’s own http.get with agent: false through the same session', async () => {
    // Node.js makes the agent of such a request as `new globalAgent.constructor()`.
    useForDefaults({ session });
    const req = nodeHttp.get(`http://127.0.0.1:${String(port)}/unpooled`, { agent: false });
    const [response] = (await once(req, 'response')) as [nodeHttp.IncomingMessage];
    response.resume();
    await once(response, 'end');
    assert.equal((req as unknown as { agent: { session: unknown } }).agent.session, session);
    const tls = new (nodeHttps.globalAgent.constructor as new () => { session: unknown })();
    assert.equal(tls.session, session);
  });
});

describe('the lock', () => {
  it('is reported as Node’s permission model sets it', () => {
    const major = Number(process.versions.node.split('.')[0]);
    const permission = (process as { permission?: { has(scope: string): boolean } }).permission;
    assert.equal(
      locked,
      major >= 25 &&
        permission !== undefined &&
        !permission.has('net') &&
        !auditing(process.execArgv, process.env['NODE_OPTIONS']),
    );
  });

  it('is not there in audit mode, which refuses nothing', () => {
    assert.equal(auditing(['--permission', '--permission-audit'], undefined), true);
    assert.equal(auditing(['--permission'], '--max-old-space-size=64 --permission-audit'), true);
    assert.equal(auditing(['--permission-audit=true'], ''), true);
    assert.equal(auditing(['--permission', '--allow-addons'], '--permission'), false);
    assert.equal(auditing([], '--permission-auditing'), false);
  });

  it('fails a session that requires it, when it is not there', { skip: locked }, async () => {
    const session = new Session({
      name: `underneath-node-test-lock-${String(process.pid)}`,
      persist: false,
      hostsFile,
      requireLock: true,
    });
    // Were the check to go, the session would open, and start, here: it
    // fails instead of reaching the Tor network.
    openWith(session, () => {
      throw new Error('the session opened without the lock');
    });
    await assert.rejects(session.ready(), { code: 'ERR_UNDERNEATH_NOT_LOCKED' });
  });

  it('lets a session that requires it start, when it is there', { skip: !locked }, async () => {
    const session = testSession({ requireLock: true });
    const listening = createServer({ session });
    listening.listen(0, '127.0.0.1');
    await once(listening, 'listening');
    await listening[Symbol.asyncDispose]();
    await session.close();
  });

  it(
    'refuses Node’s own connections while this package’s go through',
    { skip: !locked },
    async () => {
      const session = testSession();
      const server = createServer({ session }, (_req, res) => {
        res.end('ok');
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const direct = nodeNet.connect(port, '127.0.0.1');
      const [refused] = (await once(direct, 'error')) as [NodeJS.ErrnoException];
      assert.equal(refused.code, 'ERR_ACCESS_DENIED');
      direct.destroy();
      useForDefaults({ session });
      const response = await fetch(`http://127.0.0.1:${String(port)}/`);
      assert.equal(await response.text(), 'ok');
      restoreDefaults();
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
      await session.close();
    },
  );

  it('refuses a requireLock that is not a boolean', () => {
    assert.throws(() => new Session({ requireLock: 'yes' as unknown as boolean }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
  });
});

describe('watch()', () => {
  it(
    'warns of a connection Node.js makes itself, and of none of this package’s',
    { skip: locked },
    async () => {
      const session = testSession();
      const server = createServer({ session }, (_req, res) => {
        res.end('watched');
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const warnings: (Error & { code?: string })[] = [];
      const onWarning = (warning: Error & { code?: string }): void => {
        if (warning.code === 'UNDERNEATH_DIRECT_CONNECTION') {
          warnings.push(warning);
        }
      };
      process.on('warning', onWarning);
      const stop = watch();
      // This package's own connection: no warning.
      const viaPackage = nodeHttp.get(`http://127.0.0.1:${String(port)}/`, {
        agent: new Agent({ session }),
      });
      const [packaged] = (await once(viaPackage, 'response')) as [nodeHttp.IncomingMessage];
      packaged.resume();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(warnings.length, 0, 'the package’s own connection was warned of');
      // Node's own connection: one warning, naming where it went.
      const direct = nodeNet.connect(port, '127.0.0.1');
      await once(direct, 'connect');
      direct.destroy();
      await new Promise((resolve) => setImmediate(resolve));
      stop();
      process.off('warning', onWarning);
      assert.equal(warnings.length, 1);
      assert.match(warnings.at(-1)?.message ?? '', new RegExp(`127\\.0\\.0\\.1:${String(port)}`));
      // A connection still being made when the report stops is not reported.
      process.on('warning', onWarning);
      const counted = warnings.length;
      const stopping = watch();
      const late = nodeNet.connect(port, '127.0.0.1');
      stopping();
      await once(late, 'connect');
      late.destroy();
      await new Promise((resolve) => setImmediate(resolve));
      process.off('warning', onWarning);
      assert.equal(warnings.length, counted);
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
      await session.close();
    },
  );
});
