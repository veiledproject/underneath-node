// Onion keys a session keeps in its state, and purge(), which deletes the
// state. Keeping a key reads and writes files only; no session here starts
// its Tor client.

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { purge, Session } from '../src/index.ts';
import { TestSession } from '../src/testing.ts';

// Under the lock the tests may not write files, so those that do are skipped.
const permission = (process as { permission?: { has(scope: string): boolean } }).permission;
const writable = permission?.has('fs.write') ?? true;
const folder = writable ? mkdtempSync(join(tmpdir(), 'underneath-node-kept-')) : '';
after(() => {
  if (writable) {
    rmSync(folder, { recursive: true, force: true });
  }
});

const identity = Buffer.alloc(32, 7);

describe('kept onion keys', () => {
  it(
    'give the same address to every session of the name, until wiped',
    { skip: !writable },
    async () => {
      const options = { name: 'Kept-Keys', stateDir: folder, identity, hostsFile: false } as const;
      const first = new Session(options);
      const key = await first.keepOnionKey('web');
      assert.match(key.address, /^[a-z2-7]{56}\.onion$/);
      assert.equal((await first.keepOnionKey('web')).address, key.address);
      assert.notEqual((await first.keepOnionKey('mail')).address, key.address);
      await first.close();

      // The name is folded to lower case, as the core folds it.
      const second = new Session({ ...options, name: 'kept-keys' });
      assert.equal((await second.keepOnionKey('web')).address, key.address);
      await second.wipeOnionKey('web');
      assert.notEqual((await second.keepOnionKey('web')).address, key.address);
      await assert.rejects(purge('KEPT-KEYS', { stateDir: folder }), {
        code: 'ERR_UNDERNEATH_SESSION_OPEN',
      });
      await second.close();

      await purge('kept-keys', { stateDir: folder });
      assert.deepEqual(readdirSync(folder), []);
      await purge('kept-keys', { stateDir: folder });
    },
  );

  it('are not kept by a session that keeps nothing', async () => {
    const session = new Session({ name: 'kept-nothing', persist: false, hostsFile: false });
    await assert.rejects(session.keepOnionKey('web'), { code: 'ERR_UNDERNEATH_UNSUPPORTED' });
    await session.close();
  });

  it('refuse labels and names that cannot be used', async () => {
    const session = new TestSession();
    await assert.rejects(session.keepOnionKey(''), { code: 'ERR_INVALID_ARG_VALUE' });
    await assert.rejects(session.keepOnionKey('x'.repeat(256)), { code: 'ERR_INVALID_ARG_VALUE' });
    await assert.rejects(session.wipeOnionKey(7 as never), { code: 'ERR_INVALID_ARG_TYPE' });
    await session.close();
    await assert.rejects(session.keepOnionKey('web'), { code: 'ERR_UNDERNEATH_CLOSED' });
    await assert.rejects(purge(''), { code: 'ERR_INVALID_ARG_VALUE' });
    await assert.rejects(purge('app', { stateDir: 'relative' }), { code: 'ERR_INVALID_ARG_VALUE' });
  });

  it('are kept in memory by test sessions, by name, for the process', async () => {
    const first = new TestSession({ name: 'memory-keys' });
    const key = await first.keepOnionKey('web');
    await first.close();
    const second = new TestSession({ name: 'memory-keys' });
    assert.equal((await second.keepOnionKey('web')).address, key.address);
    await second.wipeOnionKey('web');
    assert.notEqual((await second.keepOnionKey('web')).address, key.address);
    second.renewCircuits();
    await second.close();
  });
});

describe('an onion key’s file on its own', () => {
  it('is read as C Tor keeps it in a service folder', { skip: !writable }, async () => {
    const { onion } = await import('../src/index.ts');
    const key = onion.generateKey();
    const dir = join(folder, 'service');
    onion.writeKey(key, dir);
    assert.equal(onion.readKeyFile(join(dir, 'hs_ed25519_secret_key')).address, key.address);
    assert.throws(() => onion.readKeyFile(join(dir, 'missing')), { code: 'ENOENT' });
    assert.throws(() => onion.readKeyFile(join(dir, 'hostname')), {
      code: 'ERR_UNDERNEATH_INVALID_KEY',
    });
  });
});
