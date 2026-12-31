import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as nodeHttp2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import * as nodeTls from 'node:tls';
import type { TLSSocket } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import type { Session } from '../src/index.ts';
import { createServer as createHttpServer } from '../src/http.ts';
import { connect as connectHttp2 } from '../src/http2.ts';
import { createServer as createNetServer } from '../src/net.ts';
import { rawOf } from '../src/secure.ts';
import tls, { connect, createServer } from '../src/tls.ts';
import { authority, type Credentials, issue, selfSigned } from './certificate.ts';
import { readAll, resetsAllowed, testSession, until } from './support.ts';

describe('underneath/tls', () => {
  const credentials = selfSigned();
  let session: Session;
  let server: ReturnType<typeof createServer>;
  let port: number;

  before(async () => {
    session = testSession();
    server = createServer({ ...credentials, session, ALPNProtocols: ['echo'] }, (socket) => {
      // A client that has what it wants closes while the echo may still be
      // on its way back, and the echo then fails, as it would over Node's own
      // TLS: the server goes on, as a server should.
      socket.on('error', () => undefined);
      socket.pipe(socket);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    ({ port } = server.address() as AddressInfo);
  });

  after(async () => {
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    await session.close();
  });

  it('ignores its closing message failing after the connection ended, and no other error', async () => {
    const socket = connect({
      host: '127.0.0.1',
      port,
      session,
      ca: credentials.cert,
      servername: 'localhost',
    });
    await once(socket, 'secureConnect');
    const raw = (
      socket as unknown as {
        _handle: {
          _parentWrap: { stream: NodeJS.EventEmitter & { end(): void; writableEnded: boolean } };
        };
      }
    )._handle._parentWrap.stream;
    const seen: string[] = [];
    socket.on('error', (error: NodeJS.ErrnoException) => seen.push(error.code ?? ''));
    raw.end();
    const late = Object.assign(new Error('write after end'), {
      code: 'ERR_STREAM_WRITE_AFTER_END',
    });
    raw.emit('error', late);
    raw.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen, ['ECONNRESET']);
    socket.destroy();
  });

  it('closes the connection under it when destroyed, and passes on no error after', async () => {
    const socket = connect({
      host: '127.0.0.1',
      port,
      session,
      ca: credentials.cert,
      servername: 'localhost',
    });
    await once(socket, 'secureConnect');
    const raw = (
      socket as unknown as {
        _handle: { _parentWrap: { stream: NodeJS.EventEmitter & { destroyed: boolean } } };
      }
    )._handle._parentWrap.stream;
    const seen: unknown[] = [];
    socket.on('error', (error) => seen.push(error));
    socket.destroy();
    await once(socket, 'close');
    assert.equal(raw.destroyed, true);
    raw.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen, []);
  });

  it('closes without an error on a reset once only its closing message is left, and fails before', async () => {
    const answers = createServer({ ...credentials, session }, (socket) => {
      resetsAllowed(socket);
      socket.end('answer');
    });
    answers.listen(0, '127.0.0.1');
    await once(answers, 'listening');
    for (const unsent of [false, true]) {
      const socket = connect({
        host: 'localhost',
        port: (answers.address() as AddressInfo).port,
        session,
        ca: credentials.cert,
      });
      // The server's end too: until then, the client's part of the handshake
      // may still be on its way out, and the writes stop below.
      await Promise.all([once(socket, 'secureConnect'), once(answers, 'secureConnection')]);
      const raw = (socket as unknown as { _handle: { _parentWrap: { stream: Duplex } } })._handle
        ._parentWrap.stream;
      // Nothing written from here on is ever done, so the reset comes first.
      raw._write = () => undefined;
      const seen: string[] = [];
      socket.on('error', (error: NodeJS.ErrnoException) => seen.push(error.code ?? ''));
      const closed = new Promise((resolve) => socket.once('close', resolve));
      if (unsent) {
        socket.write('unsent');
      }
      // Not `readAll`, which destroys the socket once it has read everything.
      socket.resume();
      await once(socket, 'end');
      await until(() => socket.writableEnded);
      assert.equal(socket.destroyed, false);
      raw.destroy(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
      assert.equal(await closed, unsent);
      // Node's TLS adds an error of its own for the write that was cut off.
      assert.deepEqual(seen.slice(0, 1), unsent ? ['ECONNRESET'] : []);
    }
    await new Promise<void>((resolve) =>
      answers.close(() => {
        resolve();
      }),
    );
  });

  it('passes a reset on to an HTTP/2 session whose requests are open', async () => {
    // Also where the server's TLS chooses no protocol, and HTTP/2 runs all the same.
    for (const ALPNProtocols of [['h2'], undefined]) {
      let server: TLSSocket | undefined;
      const answers = createServer(
        { ...credentials, session, ...(ALPNProtocols === undefined ? {} : { ALPNProtocols }) },
        (socket) => {
          server = socket;
          const http = nodeHttp2.performServerHandshake(socket);
          http.on('error', () => undefined);
          http.on('stream', (stream) => {
            stream.on('error', () => undefined);
            stream.respond({ ':status': 200 });
            stream.write('partial');
          });
        },
      );
      answers.listen(0, '127.0.0.1');
      await once(answers, 'listening');
      const { port: at } = answers.address() as AddressInfo;
      const client = connectHttp2(`https://localhost:${String(at)}`, {
        session,
        ca: credentials.cert,
      });
      const [, socket] = (await once(client, 'connect')) as [unknown, TLSSocket];
      const seen: string[] = [];
      client.on('error', (error: NodeJS.ErrnoException) => seen.push(error.code ?? ''));
      const request = client.request({ ':path': '/' });
      request.on('error', () => undefined);
      await once(request, 'data');
      const raw = rawOf(socket);
      assert.ok(raw);
      // Nothing written from here on is ever done, so the reset comes first.
      raw._write = () => undefined;
      server?.end();
      await until(() => client.destroyed || raw.readableEnded);
      raw.destroy(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
      await until(() => client.destroyed);
      assert.deepEqual(seen.slice(0, 1), ['ECONNRESET']);
      await new Promise<void>((resolve) =>
        answers.close(() => {
          resolve();
        }),
      );
    }
  });

  it('runs Node’s TLS over a connection of the session, both ends', async () => {
    const socket = connect({
      host: 'localhost',
      port,
      session,
      ca: credentials.cert,
      ALPNProtocols: ['echo'],
    });
    await once(socket, 'secureConnect');
    assert.equal(socket.authorized, true);
    assert.equal(socket.alpnProtocol, 'echo');
    assert.equal(socket.getPeerCertificate().subject.CN, 'localhost');
    socket.end('through tls');
    assert.equal(await readAll(socket as never), 'through tls');
  });

  it('answers a client that has ended its side, however late the answer', async () => {
    // The client's end reaches the connection under the server's TLS before
    // the server answers; the answer and TLS's closing message still go out.
    const late = createServer({ ...credentials, session }, (socket) => {
      resetsAllowed(socket);
      setTimeout(() => socket.end('late answer'), 100);
    });
    late.listen(0, '127.0.0.1');
    await once(late, 'listening');
    const socket = connect({
      host: 'localhost',
      port: (late.address() as AddressInfo).port,
      session,
      ca: credentials.cert,
    });
    await once(socket, 'secureConnect');
    socket.end('question');
    assert.equal(await readAll(socket as never), 'late answer');
    await new Promise<void>((resolve) =>
      late.close(() => {
        resolve();
      }),
    );
  });

  it('fails with OpenSSL’s error on a server that answers in plain HTTP, as tls.connect does', async () => {
    const plain = createHttpServer({ session }, (_req, res) => res.end());
    plain.listen(0, '127.0.0.1');
    await once(plain, 'listening');
    const { port: plainPort } = plain.address() as AddressInfo;
    const socket = connect({ host: '127.0.0.1', port: plainPort, session });
    const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ERR_SSL_WRONG_VERSION_NUMBER');
    await new Promise<void>((resolve) =>
      plain.close(() => {
        resolve();
      }),
    );
  });

  it('refuses a certificate it cannot verify, as tls.connect does', async () => {
    const socket = connect({ host: '127.0.0.1', port, session });
    const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
    assert.match(error.code ?? '', /SELF_SIGNED|UNABLE_TO_VERIFY/);
  });

  it('checks a trusted certificate against the name, as tls.connect does', async () => {
    // The certificate is trusted and names localhost and 127.0.0.1, not this.
    const socket = connect({
      host: '127.0.0.1',
      port,
      session,
      ca: credentials.cert,
      servername: 'elsewhere.example',
    });
    const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ERR_TLS_CERT_ALTNAME_INVALID');
  });

  it('accepts the argument forms of tls.connect', async () => {
    const forms: (() => TLSSocket)[] = [
      () => connect(port, 'localhost', { session, ca: credentials.cert }),
      () => connect(port, { host: 'localhost', session, ca: credentials.cert }),
    ];
    for (const form of forms) {
      const socket = form();
      await once(socket, 'secureConnect');
      socket.destroy();
    }
  });

  it('fails the TLS socket when the connection under it fails', async () => {
    const closed = createServer({ ...credentials, session });
    closed.listen(0, '127.0.0.1');
    await once(closed, 'listening');
    const { port: closedPort } = closed.address() as AddressInfo;
    await new Promise<void>((resolve) =>
      closed.close(() => {
        resolve();
      }),
    );
    const socket = connect({ host: '127.0.0.1', port: closedPort, session });
    const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ECONNREFUSED');
  });

  it('reports where it listens and how many connections it has, through its listener', async () => {
    assert.equal(server.listening, true);
    const count = await new Promise<number>((resolve) => {
      server.getConnections((_error, n) => {
        resolve(n);
      });
    });
    assert.equal(typeof count, 'number');
    assert.equal(tls.createServer, createServer);
  });

  describe('the name the certificate is checked against', () => {
    const ca = authority();

    async function serving(credentials: Credentials): Promise<[number, () => Promise<void>]> {
      const named = createServer({ ...credentials, session }, (socket) => {
        socket.on('error', () => undefined).resume();
      });
      named.listen(0, '127.0.0.1');
      await once(named, 'listening');
      return [
        (named.address() as AddressInfo).port,
        () =>
          new Promise<void>((resolve) =>
            named.close(() => {
              resolve();
            }),
          ),
      ];
    }

    it('is the address for an address, never localhost', async () => {
      const [namedPort, close] = await serving(issue(ca, 'localhost'));
      try {
        const socket = connect({ host: '127.0.0.1', port: namedPort, session, ca: ca.cert });
        const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
        assert.equal(error.code, 'ERR_TLS_CERT_ALTNAME_INVALID');
        for (const servername of ['', undefined]) {
          const again = connect(namedPort, '127.0.0.1', {
            session,
            ca: ca.cert,
            ...(servername === undefined ? {} : { servername }),
          });
          const [failure] = (await once(again, 'error')) as [NodeJS.ErrnoException];
          assert.equal(failure.code, 'ERR_TLS_CERT_ALTNAME_INVALID');
        }
      } finally {
        await close();
      }
    });

    it('accepts a certificate for the address itself', async () => {
      const [ipPort, close] = await serving(issue(ca, '127.0.0.1'));
      try {
        const socket = connect({ host: '127.0.0.1', port: ipPort, session, ca: ca.cert });
        await once(socket, 'secureConnect');
        assert.equal(socket.authorized, true);
        socket.destroy();
      } finally {
        await close();
      }
    });

    it('is the server name where one is given', async () => {
      const [namedPort, close] = await serving(issue(ca, 'localhost'));
      try {
        const socket = connect({
          host: '127.0.0.1',
          port: namedPort,
          servername: 'localhost',
          session,
          ca: ca.cert,
        });
        await once(socket, 'secureConnect');
        assert.equal(socket.authorized, true);
        socket.destroy();
      } finally {
        await close();
      }
    });
  });

  it('has the values of node:tls that open no connection', () => {
    for (const name of [
      'getCACertificates',
      'rootCertificates',
      'CLIENT_RENEG_LIMIT',
      'CLIENT_RENEG_WINDOW',
      'DEFAULT_ECDH_CURVE',
      'DEFAULT_CIPHERS',
      'DEFAULT_MIN_VERSION',
      'DEFAULT_MAX_VERSION',
    ] as const) {
      assert.equal(tls[name], nodeTls[name], name);
    }
  });

  it('refuses a session it cannot use, rather than go through the default one', () => {
    assert.throws(() => connect({ host: 'localhost', port, session: {} as never }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
  });

  it('throws for options Node’s TLS cannot use, before it connects', async () => {
    const watched = testSession();
    const exposures: unknown[] = [];
    watched.on('exposure', (event) => exposures.push(event));
    assert.throws(
      () => connect({ host: '127.0.0.1', port, session: watched, ciphers: 'NO-SUCH-CIPHER' }),
      { code: 'ERR_SSL_NO_CIPHER_MATCH' },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(exposures, []);
    await watched.close();
  });

  it('emits timeout on the TLS socket, as tls.connect does', async () => {
    const accepted: import('../src/net.ts').Socket[] = [];
    const silent = createNetServer({ session }, (socket) => {
      accepted.push(resetsAllowed(socket));
    });
    silent.listen(0, '127.0.0.1');
    await once(silent, 'listening');
    const { port: silentPort } = silent.address() as AddressInfo;
    const socket = connect({ host: 'localhost', port: silentPort, session, timeout: 30 });
    await once(socket, 'timeout');
    assert.equal(socket.timeout, 30);
    socket.destroy();
    for (const each of accepted) {
      each.destroy();
    }
    await silent[Symbol.asyncDispose]();
  });

  it(
    'connects to a path, as tls.connect does',
    { skip: process.platform === 'win32' },
    async () => {
      const path = join(tmpdir(), `underneath-node-test-tls-${String(process.pid)}.sock`);
      const local = createServer({ ...credentials, session }, (socket) => {
        resetsAllowed(socket).end('over a path');
      });
      local.listen(path);
      await once(local, 'listening');
      for (const form of [
        () => connect(path, { session, ca: credentials.cert, servername: 'localhost' }),
        () => connect({ path, session, ca: credentials.cert, servername: 'localhost' }),
      ]) {
        const socket = form();
        assert.equal(await readAll(socket as never), 'over a path');
      }
      await new Promise<void>((resolve) =>
        local.close(() => {
          resolve();
        }),
      );
    },
  );

  it('reports the addresses of the connection under TLS, at both ends', async () => {
    let serverSide: { remoteAddress?: string | undefined; localPort?: number | undefined } = {};
    const addressed = createServer({ ...credentials, session }, (socket) => {
      resetsAllowed(socket);
      serverSide = { remoteAddress: socket.remoteAddress, localPort: socket.localPort };
      socket.end();
    });
    addressed.listen(0, '127.0.0.1');
    await once(addressed, 'listening');
    const { port: addressedPort } = addressed.address() as AddressInfo;
    const socket = connect({
      host: 'localhost',
      port: addressedPort,
      session,
      ca: credentials.cert,
    });
    await once(socket, 'secureConnect');
    assert.equal(socket.remoteAddress, '127.0.0.1');
    assert.equal(socket.remotePort, addressedPort);
    assert.equal(socket.remoteFamily, 'IPv4');
    assert.equal(typeof socket.localPort, 'number');
    await until(() => serverSide.remoteAddress !== undefined);
    assert.deepEqual(serverSide, { remoteAddress: '127.0.0.1', localPort: addressedPort });
    socket.destroy();
    await new Promise<void>((resolve) =>
      addressed.close(() => {
        resolve();
      }),
    );
  });

  it(
    'lets the process exit with an unreferenced TLS connection open',
    {
      // The emulated runs cannot start a child: its node is a foreign binary.
      skip:
        (process as { permission?: { has(scope: string): boolean } }).permission?.has('child') ===
          false || process.env['UNDERNEATH_TEST_NO_CHILDREN'] === '1',
    },
    () => {
      const certificate = new URL('certificate.ts', import.meta.url).href;
      const tlsModule = new URL('../src/tls.ts', import.meta.url).href;
      const support = new URL('support.ts', import.meta.url).href;
      const script = `
        import { once } from 'node:events';
        import { selfSigned } from ${JSON.stringify(certificate)};
        import { testSession } from ${JSON.stringify(support)};
        import { connect, createServer } from ${JSON.stringify(tlsModule)};
        const session = testSession();
        const credentials = selfSigned();
        const server = createServer({ ...credentials, session }, (accepted) => accepted.unref());
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const socket = connect({ host: 'localhost', port: server.address().port, session, ca: credentials.cert });
        await once(socket, 'secureConnect');
        server.unref();
        socket.unref();
        setTimeout(() => console.log('alive'), 300).unref();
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
      assert.equal(child.stdout.trim(), '');
    },
  );
});
