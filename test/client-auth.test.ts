// Client authorization: the keys, which the addon makes and reads, and an
// onion address that admits only named clients, run in a test session.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { after, describe, it } from 'node:test';

import { onion, Session } from '../src/index.ts';
import { connect, createServer, type ListenOptions } from '../src/net.ts';
import { TestSession } from '../src/testing.ts';
import { readAll } from './support.ts';

// Under the lock the tests may not write files, so those that do are skipped.
const permission = (process as { permission?: { has(scope: string): boolean } }).permission;
const writable = permission?.has('fs.write') ?? true;
const folder = writable ? mkdtempSync(join(tmpdir(), 'underneath-node-auth-')) : '';
after(() => {
  if (writable) {
    rmSync(folder, { recursive: true, force: true });
  }
});

describe('client keys', () => {
  it('show their address and public key, never their secret', () => {
    const service = onion.generateKey();
    const key = onion.generateClientKey(service.address);
    assert.equal(key.address, service.address);
    assert.match(key.publicKey.toString(), /^descriptor:x25519:[A-Z2-7]{52}$/);
    assert.deepEqual(JSON.parse(JSON.stringify(key)), {
      address: key.address,
      publicKey: key.publicKey.toString(),
    });
    assert.equal(inspect(key), `ClientKey { address: '${key.address}' }`);
    assert.deepEqual(Object.keys(key).sort(), ['address', 'publicKey']);
  });

  it('export their secret and are made again from it, which clears the bytes given', () => {
    const service = onion.generateKey();
    const key = onion.generateClientKey(service.address.replace(/\.onion$/, ''));
    const secret = key.export();
    assert.equal(secret.length, 32);
    const given = Buffer.from(secret);
    const again = onion.importClientKey(service.address, given);
    assert.ok(given.every((byte) => byte === 0));
    assert.ok(again.publicKey.equals(key.publicKey));
    assert.throws(() => onion.importClientKey(service.address, Buffer.alloc(31)), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => onion.importClientKey('nowhere.example', Buffer.alloc(32, 1)), {
      code: 'ERR_UNDERNEATH_INVALID_KEY',
    });
    assert.throws(() => onion.generateClientKey('nowhere'), { code: 'ERR_UNDERNEATH_INVALID_KEY' });
  });

  it('are written and read as C Tor keeps them', { skip: !writable }, () => {
    const service = onion.generateKey();
    const key = onion.generateClientKey(service.address);
    const dir = join(folder, 'client-auth');
    mkdirSync(dir, { mode: 0o700 });
    const file = join(dir, 'service.auth_private');
    onion.writeClientKey(key, file);
    if (process.platform !== 'win32') {
      assert.equal(statSync(file).mode & 0o077, 0);
    }
    const text = readFileSync(file, 'utf8');
    assert.ok(text.startsWith(`${service.address.replace(/\.onion$/, '')}:descriptor:x25519:`));
    assert.ok(onion.readClientKey(file).publicKey.equals(key.publicKey));
    const read = onion.readClientKeys(dir);
    assert.equal(read.length, 1);
    assert.ok(read[0]?.publicKey.equals(key.publicKey));
    assert.throws(
      () => {
        onion.writeClientKey(key, file);
      },
      (error: NodeJS.ErrnoException) => {
        assert.equal(error.code, 'EEXIST');
        return true;
      },
    );
    assert.throws(() => onion.readClientKey(join(dir, 'missing.auth_private')), {
      code: 'ENOENT',
    });
  });
});

describe('client public keys', () => {
  it('are made from their text or bytes, and compare by value', () => {
    const key = onion.generateClientKey(onion.generateKey().address);
    const text = key.publicKey.toString();
    const parsed = onion.ClientPublicKey.from(`  ${text}\n`);
    assert.ok(parsed.equals(key.publicKey));
    assert.ok(onion.ClientPublicKey.from(key.publicKey.export()).equals(parsed));
    assert.equal(JSON.stringify(parsed), JSON.stringify(text));
    assert.equal(inspect(parsed), `ClientPublicKey { '${text}' }`);
    assert.throws(() => onion.ClientPublicKey.from('descriptor:ed25519:AAAA'), {
      code: 'ERR_UNDERNEATH_INVALID_KEY',
    });
    assert.throws(() => onion.ClientPublicKey.from(new Uint8Array(31)), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => onion.ClientPublicKey.from(7 as unknown as string), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
  });

  it(
    'are written and read as a service’s authorized_clients folder holds them',
    { skip: !writable },
    () => {
      const dir = join(folder, 'authorized_clients');
      mkdirSync(dir);
      const service = onion.generateKey();
      const first = onion.generateClientKey(service.address);
      const second = onion.generateClientKey(service.address);
      const keys = [first, second];
      keys.forEach((key, index) => {
        onion.writeClientPublicKey(key.publicKey, join(dir, `client-${String(index)}.auth`));
      });
      const read = onion.readClientPublicKeys(dir);
      assert.equal(read.length, 2);
      assert.ok(read[0]?.equals(first.publicKey));
      assert.ok(read[1]?.equals(second.publicKey));
      assert.ok(onion.readClientPublicKey(join(dir, 'client-1.auth')).equals(second.publicKey));
      assert.throws(() => onion.readClientPublicKeys(join(folder, 'missing')), { code: 'ENOENT' });
    },
  );
});

describe('a session’s client keys', () => {
  it('checks the option and the calls', async () => {
    assert.throws(() => new Session({ clientKeys: 'key' as never }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
    assert.throws(() => new Session({ clientKeys: [{}] as never }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
    // One key a service, which may be given twice, but not with another.
    const service = onion.generateKey().address;
    const first = onion.generateClientKey(service);
    const second = onion.generateClientKey(service);
    assert.throws(() => new Session({ clientKeys: [first, second] }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    assert.throws(() => new Session({ clientKeys: [second, first] }), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
    await new Session({
      name: 'underneath-node-twice',
      persist: false,
      clientKeys: [first, first],
    }).close();
    const session = new TestSession();
    assert.throws(
      () => {
        session.addClientKey({} as never);
      },
      { code: 'ERR_INVALID_ARG_TYPE' },
    );
    assert.throws(
      () => {
        session.removeClientKey(7 as never);
      },
      { code: 'ERR_INVALID_ARG_TYPE' },
    );
    await session.close();
    const key = onion.generateClientKey(onion.generateKey().address);
    assert.throws(
      () => {
        session.addClientKey(key);
      },
      { code: 'ERR_UNDERNEATH_CLOSED' },
    );
  });
});

describe('an onion address that admits named clients', () => {
  it('is reached only with an admitted key, and its clients change while it listens', async () => {
    const service = onion.generateKey();
    const admitted = onion.generateClientKey(service.address);
    const other = onion.generateClientKey(service.address);
    await using session = new TestSession();
    const server = createServer({ session }, (socket) => {
      socket.resume().end('admitted');
    });
    server.listen({
      port: 80,
      onion: {
        key: service,
        clientAuth: [admitted.publicKey],
        introductionRate: { perSecond: 25, burst: 200 },
        introductionPoints: 5,
      },
    });
    await once(server, 'listening');

    const refused = async (code: string): Promise<void> => {
      const socket = connect({ host: service.address, port: 80, session });
      const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
      assert.equal(error.code, code);
    };
    await refused('ERR_UNDERNEATH_ONION_NEEDS_KEY');
    session.addClientKey(other);
    await refused('ERR_UNDERNEATH_ONION_WRONG_KEY');
    session.addClientKey(admitted);
    assert.equal(await readAll(connect({ host: service.address, port: 80, session })), 'admitted');

    server.setClientAuth([other.publicKey]);
    await refused('ERR_UNDERNEATH_ONION_WRONG_KEY');
    session.addClientKey(other);
    assert.equal(await readAll(connect({ host: service.address, port: 80, session })), 'admitted');

    session.removeClientKey(service.address.toUpperCase());
    await refused('ERR_UNDERNEATH_ONION_NEEDS_KEY');
    assert.throws(
      () => {
        server.setClientAuth([]);
      },
      { code: 'ERR_OUT_OF_RANGE' },
    );
    assert.throws(
      () => {
        server.setClientAuth(['key'] as never);
      },
      { code: 'ERR_INVALID_ARG_TYPE' },
    );
    await server[Symbol.asyncDispose]();
    assert.throws(
      () => {
        server.setClientAuth([other.publicKey]);
      },
      {
        code: 'ERR_SERVER_NOT_RUNNING',
      },
    );
  });

  it('refuses a second port that asks for other clients than the address runs with', async () => {
    const service = onion.generateKey();
    const admitted = onion.generateClientKey(service.address);
    const other = onion.generateClientKey(service.address);
    await using session = new TestSession();
    const first = createServer({ session });
    first.listen({ port: 80, onion: { key: service, clientAuth: [admitted.publicKey] } });
    await once(first, 'listening');
    const open = createServer({ session });
    open.listen({ port: 81, onion: { key: service } });
    const [error] = (await once(open, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ERR_INVALID_ARG_VALUE');
    const same = createServer({ session });
    same.listen({ port: 82, onion: { key: service, clientAuth: [admitted.publicKey] } });
    await once(same, 'listening');
    first.setClientAuth([other.publicKey]);
    const stale = createServer({ session });
    stale.listen({ port: 83, onion: { key: service, clientAuth: [admitted.publicKey] } });
    assert.equal(
      ((await once(stale, 'error')) as [NodeJS.ErrnoException])[0].code,
      'ERR_INVALID_ARG_VALUE',
    );
    await same[Symbol.asyncDispose]();
    await first[Symbol.asyncDispose]();
    const later = createServer({ session });
    later.listen({ port: 81, onion: { key: service } });
    await once(later, 'listening');
    await later[Symbol.asyncDispose]();
  });

  it('gives the keys a session holds to every scope of it', async () => {
    const service = onion.generateKey();
    const admitted = onion.generateClientKey(service.address);
    await using session = new TestSession();
    const server = createServer({ session }, (socket) => {
      socket.resume().end('admitted');
    });
    server.listen({ port: 80, onion: { key: service, clientAuth: [admitted.publicKey] } });
    await once(server, 'listening');
    session.addClientKey(admitted);
    // A scope is a second handle on the session, and holds its keys, as a
    // real one does.
    const scope = session.with({ isolation: 'second' });
    assert.equal(
      await readAll(connect({ host: service.address, port: 80, session: scope })),
      'admitted',
    );
    await scope.close();
    await server[Symbol.asyncDispose]();
  });

  it('meets the session’s key, and another scope’s, before the service', async () => {
    const service = onion.generateKey();
    const first = onion.generateClientKey(service.address);
    const second = onion.generateClientKey(service.address);
    await using session = new TestSession();
    // A service that admits any client: the client holds one key a service
    // whatever the service asks.
    const server = createServer({ session }, (socket) => {
      socket.resume().end('reached');
    });
    server.listen({ port: 80, onion: { key: service } });
    await once(server, 'listening');
    const codeOf = async (scope: Session, host = service.address): Promise<string | undefined> => {
      const socket = connect({ host, port: 80, session: scope });
      const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
      return error.code;
    };
    // Two connections being made at once with different keys.
    const holding = readAll(
      connect({ host: service.address, port: 80, session: session.with({ clientKey: first }) }),
    );
    assert.equal(
      await codeOf(session.with({ clientKey: second })),
      'ERR_UNDERNEATH_ONION_KEY_IN_USE',
    );
    assert.equal(await holding, 'reached');
    // Once it is made, the other key can be held.
    assert.equal(
      await readAll(
        connect({ host: service.address, port: 80, session: session.with({ clientKey: second }) }),
      ),
      'reached',
    );
    // The session's own key, before the service is even looked for.
    session.addClientKey(first);
    assert.equal(
      await codeOf(session.with({ clientKey: second })),
      'ERR_UNDERNEATH_ONION_KEY_IN_USE',
    );
    // Even for a service that does not exist.
    const unknown = onion.generateKey().address;
    session.addClientKey(onion.generateClientKey(unknown));
    assert.equal(
      await codeOf(session.with({ clientKey: onion.generateClientKey(unknown) }), unknown),
      'ERR_UNDERNEATH_ONION_KEY_IN_USE',
    );
    await server[Symbol.asyncDispose]();
  });

  it('is reached through a scope that holds a key only for its connections', async () => {
    const service = onion.generateKey();
    const admitted = onion.generateClientKey(service.address);
    const other = onion.generateClientKey(service.address);
    await using session = new TestSession();
    const server = createServer({ session }, (socket) => {
      socket.resume().end('admitted');
    });
    server.listen({ port: 80, onion: { key: service, clientAuth: [admitted.publicKey] } });
    await once(server, 'listening');
    const codeOf = async (scope: Session): Promise<string | undefined> => {
      const socket = connect({ host: service.address, port: 80, session: scope });
      const [error] = (await once(socket, 'error')) as [NodeJS.ErrnoException];
      return error.code;
    };
    const scope = session.with({ clientKey: admitted });
    assert.equal(
      await readAll(connect({ host: service.address, port: 80, session: scope })),
      'admitted',
    );
    // The session itself holds no key, and a scope of the scope keeps it.
    assert.equal(await codeOf(session), 'ERR_UNDERNEATH_ONION_NEEDS_KEY');
    assert.equal(
      await readAll(
        connect({ host: service.address, port: 80, session: scope.with({ isolation: 'b' }) }),
      ),
      'admitted',
    );
    // The client holds one key a service: another the session holds is in
    // the way, and the same one is shared.
    session.addClientKey(other);
    assert.equal(await codeOf(scope), 'ERR_UNDERNEATH_ONION_KEY_IN_USE');
    session.addClientKey(admitted);
    assert.equal(
      await readAll(connect({ host: service.address, port: 80, session: scope })),
      'admitted',
    );
    assert.throws(() => session.with({ clientKey: admitted.publicKey as never }), {
      code: 'ERR_INVALID_ARG_TYPE',
    });
    await server[Symbol.asyncDispose]();
  });

  it('pads its descriptor, which every port of the address must ask for alike', async () => {
    const service = onion.generateKey();
    const admitted = onion.generateClientKey(service.address);
    await using session = new TestSession();
    const first = createServer({ session });
    first.listen({
      port: 80,
      onion: { key: service, clientAuth: [admitted.publicKey], clientPadding: 32 },
    });
    await once(first, 'listening');
    const other = createServer({ session });
    other.listen({ port: 81, onion: { key: service, clientAuth: [admitted.publicKey] } });
    const [error] = (await once(other, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ERR_INVALID_ARG_VALUE');
    const same = createServer({ session });
    same.listen({
      port: 82,
      onion: { key: service, clientAuth: [admitted.publicKey], clientPadding: 32 },
    });
    await once(same, 'listening');
    await same[Symbol.asyncDispose]();
    await first[Symbol.asyncDispose]();
  });

  it('refuses another padding on a port already listened on, before the port', async () => {
    const service = onion.generateKey();
    const admitted = onion.generateClientKey(service.address);
    await using session = new TestSession();
    const first = createServer({ session });
    first.listen({ port: 80, onion: { key: service, clientAuth: [admitted.publicKey] } });
    await once(first, 'listening');
    const listenError = async (options: ListenOptions): Promise<string | undefined> => {
      const server = createServer({ session });
      server.listen(options);
      const [error] = (await once(server, 'error')) as [NodeJS.ErrnoException];
      return error.code;
    };
    assert.equal(
      await listenError({
        port: 80,
        onion: { key: service, clientAuth: [admitted.publicKey], clientPadding: 16 },
      }),
      'ERR_INVALID_ARG_VALUE',
    );
    assert.equal(
      await listenError({ port: 80, onion: { key: service, clientAuth: [admitted.publicKey] } }),
      'EADDRINUSE',
    );
    await first[Symbol.asyncDispose]();
  });

  it('holds at most 1024 addresses at once, and ports of one share a key', async () => {
    await using session = new TestSession();
    const listen = async (options: ListenOptions): Promise<ReturnType<typeof createServer>> => {
      const server = createServer({ session });
      server.listen(options);
      await once(server, 'listening');
      return server;
    };
    const keys = Array.from({ length: 1024 }, () => onion.generateKey());
    const servers = [];
    for (const key of keys) {
      servers.push(await listen({ port: 80, onion: { key, publish: false } }));
    }
    const last = onion.generateKey();
    const refused = createServer({ session });
    refused.listen({ port: 80, onion: { key: last, publish: false } });
    const [error] = (await once(refused, 'error')) as [NodeJS.ErrnoException];
    assert.equal(error.code, 'ERR_UNDERNEATH_INVALID_CONFIG');
    // Another port of an address held takes no more room, and a closed
    // address makes room.
    const [held] = keys;
    assert.ok(held !== undefined);
    servers.push(await listen({ port: 81, onion: { key: held, publish: false } }));
    await servers[1]?.[Symbol.asyncDispose]();
    servers.push(await listen({ port: 80, onion: { key: last, publish: false } }));
    for (const server of servers) {
      await server[Symbol.asyncDispose]();
    }
  });

  it('refuses options that cannot be used', async () => {
    const key = onion.generateKey();
    await using session = new TestSession();
    const errorOf = async (options: ListenOptions): Promise<string | undefined> => {
      const server = createServer({ session });
      server.listen(options);
      const [error] = (await once(server, 'error')) as [NodeJS.ErrnoException];
      return error.code;
    };
    assert.equal(await errorOf({ port: 80, onion: { key, clientAuth: [] } }), 'ERR_OUT_OF_RANGE');
    assert.equal(
      await errorOf({ port: 80, onion: { key, clientAuth: 'key' as never } }),
      'ERR_INVALID_ARG_TYPE',
    );
    assert.equal(
      await errorOf({ port: 80, onion: { key, introductionPoints: 2 } }),
      'ERR_OUT_OF_RANGE',
    );
    assert.equal(
      await errorOf({ port: 80, onion: { key, clientPadding: onion.MAX_CLIENTS + 1 } }),
      'ERR_OUT_OF_RANGE',
    );
    assert.equal(
      await errorOf({ port: 80, onion: { key, clientPadding: -1 } }),
      'ERR_OUT_OF_RANGE',
    );
    assert.equal(
      await errorOf({ port: 80, onion: { key, introductionRate: { perSecond: 0, burst: 1 } } }),
      'ERR_OUT_OF_RANGE',
    );
    assert.equal(
      await errorOf({ port: 80, onion: { key, introductionRate: 5 as never } }),
      'ERR_INVALID_ARG_TYPE',
    );
  });
});
