// What the package took from the core's interface to match it: scopes of a
// session (the core's handles), names given in code, publishing an onion
// address or not, and the onion address helpers. Each scenario that both
// can run runs through a real session on loopback and through a test
// session, which must agree.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, describe, it } from 'node:test';

import { promises as dns } from '../src/dns.ts';
import { type ExposureEvent, onion, type Session } from '../src/index.ts';
import { connect, createServer, type Server } from '../src/net.ts';
import { TestSession } from '../src/testing.ts';
import { readAll, resetsAllowed, testSession, until } from './support.ts';

const kinds: [string, () => Session][] = [
  ['a real session', () => testSession()],
  ['a test session', () => new TestSession()],
];

for (const [kind, make] of kinds) {
  describe(`scopes of ${kind}`, () => {
    let session: Session;
    let server: Server;
    let port: number;

    before(async () => {
      session = make();
      server = createServer({ session }, (socket) => {
        resetsAllowed(socket).resume().end('scoped');
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      ({ port } = server.address() as { port: number });
    });

    after(async () => {
      server.close();
      await session.close();
    });

    it('refuse what the session admits, and hear only their own events', async () => {
      const scoped = session.with({ refuse: ['loopback'] });
      const strict = session.with({ strict: true });
      const open = session.with({ isolation: 'alice', exit: { keep: true } });
      const heard: ExposureEvent[] = [];
      const sessionHeard: ExposureEvent[] = [];
      open.on('exposure', (event) => heard.push(event));
      session.on('exposure', (event) => sessionHeard.push(event));
      for (const refusing of [scoped, strict]) {
        const socket = connect({ host: '127.0.0.1', port, session: refusing });
        const [error] = (await once(socket, 'error')) as [
          NodeJS.ErrnoException & { exposure?: string },
        ];
        assert.equal(error.code, 'ERR_UNDERNEATH_REFUSED');
        assert.equal(error.exposure, 'loopback');
      }
      assert.equal(await readAll(connect({ host: '127.0.0.1', port, session: open })), 'scoped');
      await until(() => heard.length > 0);
      assert.deepEqual(
        heard.map((event) => event.exposure),
        ['loopback'],
      );
      assert.ok(sessionHeard.some((event) => event.to.endsWith(`:${String(port)}`)));
      // A scope of a scope keeps its parent's refusals.
      const deeper = scoped.with({ isolation: 'bob' });
      const socket = connect({ host: '127.0.0.1', port, session: deeper });
      const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
      assert.equal(error.code, 'ERR_UNDERNEATH_REFUSED');
      for (const scope of [scoped, strict, open, deeper]) {
        await scope.close();
      }
      // Closing the scopes leaves the session open.
      assert.equal(await readAll(connect({ host: '127.0.0.1', port, session })), 'scoped');
    });

    it('give the session names in code, and a scope only the family it asks for', async () => {
      const named = session.with({});
      session.setHost('printer.lan.example.com', ['127.0.0.1', '::1']);
      assert.deepEqual(
        (await dns.lookup('printer.lan.example.com', { session, all: true }))
          .map((found) => found.family)
          .sort(),
        [4, 6],
      );
      const four = session.with({ family: 4 });
      assert.deepEqual(await dns.lookup('printer.lan.example.com', { session: four, all: true }), [
        { address: '127.0.0.1', family: 4 },
      ]);
      assert.equal(
        await readAll(connect({ host: 'printer.lan.example.com', port, session: four })),
        'scoped',
      );
      // The book matches a name whatever its case and one final dot, and
      // nothing else: brackets are no part of a host name.
      assert.equal(session.deleteHost('[printer.lan.example.com]'), false);
      assert.throws(
        () => {
          session.setHost('[book.example.com]', ['127.0.0.1']);
        },
        { code: 'ERR_UNDERNEATH_INVALID_CONFIG' },
      );
      assert.equal(session.deleteHost('Printer.lan.example.com.'), true);
      assert.equal(session.deleteHost('printer.lan.example.com'), false);
      assert.throws(
        () => {
          session.setHost('localhost', ['127.0.0.1']);
        },
        {
          code: 'ERR_UNDERNEATH_INVALID_CONFIG',
        },
      );
      assert.throws(
        () => {
          session.setHost('printer.example.com', ['nowhere']);
        },
        {
          code: 'ERR_INVALID_ARG_VALUE',
        },
      );
      await four.close();
      await named.close();
    });

    it('refuse options that cannot be used', () => {
      assert.throws(() => session.with({ family: 5 as never }), { code: 'ERR_INVALID_ARG_VALUE' });
      assert.throws(() => session.with({ refuse: ['everything' as never] }), {
        code: 'ERR_INVALID_ARG_VALUE',
      });
      assert.throws(() => session.with({ exit: { ports: [0] } }), {
        code: 'ERR_INVALID_ARG_VALUE',
      });
      assert.throws(() => session.with({ isolation: 7 as never }), {
        code: 'ERR_INVALID_ARG_TYPE',
      });
      assert.throws(() => session.with({ hostsFile: true as never }), {
        code: 'ERR_INVALID_ARG_VALUE',
      });
    });
  });
}

describe('names given with the hosts option', () => {
  it('are known from the start, and checked', async () => {
    const session = testSession({ hosts: { 'nas.example.com': ['127.0.0.1'] } });
    assert.deepEqual(await dns.lookup('nas.example.com', { session }), {
      address: '127.0.0.1',
      family: 4,
    });
    await session.close();
    assert.throws(() => testSession({ hosts: { 'nas.example.com': 'x' as never } }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
  });
});

describe('publishing an onion address', () => {
  it('can be held back, and done later', async () => {
    const key = onion.generateKey();
    await using session = new TestSession();
    const server = createServer({ session }, (socket) => socket.resume().end('found'));
    server.listen({ port: 80, onion: { key, publish: false } });
    await once(server, 'listening');
    const hidden = connect({ host: key.address, port: 80, session });
    const [error] = (await once(hidden, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ERR_UNDERNEATH_ONION_NOT_FOUND');
    server.setPublished(true);
    assert.equal(await readAll(connect({ host: key.address, port: 80, session })), 'found');
    assert.throws(
      () => {
        server.setPublished('yes' as never);
      },
      { code: 'ERR_INVALID_ARG_TYPE' },
    );
    await server[Symbol.asyncDispose]();
    assert.throws(
      () => {
        server.setPublished(true);
      },
      { code: 'ERR_SERVER_NOT_RUNNING' },
    );
  });
});

describe('onion addresses', () => {
  it('are recognised offline, and made from a public key', () => {
    const key = onion.generateKey();
    assert.equal(onion.isOnionAddress(key.address), true);
    assert.equal(onion.isOnionAddress(`www.${key.address.toUpperCase()}.`), true);
    assert.equal(onion.isOnionAddress(`${'a'.repeat(56)}.onion`), false);
    assert.equal(onion.isOnionAddress('example.com'), false);
    // The address holds the public key, in base32, in its first 32 bytes.
    const decoded = base32(key.address.slice(0, 56)).subarray(0, 32);
    assert.equal(onion.addressOf(decoded), key.address);
    assert.throws(() => onion.addressOf(new Uint8Array(31)), { code: 'ERR_INVALID_ARG_VALUE' });
  });
});

/** Decodes RFC 4648 base32 in lower case, as onion addresses write it. */
function base32(text: string): Buffer {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of text) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}
