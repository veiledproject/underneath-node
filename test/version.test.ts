import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { it } from 'node:test';

import { version } from '../src/index.ts';

it('reports its version and the core it is built on, as the manifest names them', () => {
  const manifest = createRequire(import.meta.url)('../package.json') as {
    version: string;
    underneath: { core: string };
  };
  assert.deepEqual({ ...version }, { package: manifest.version, core: manifest.underneath.core });
  assert.ok(Object.isFrozen(version));
});

it('loads the native addon on request, and again at no cost', async () => {
  const { loadNative } = await import('../src/index.ts');
  loadNative();
  loadNative();
});

it('passes on an error that already has a code, a missing addon’s among them', async () => {
  const { fromNative } = await import('../src/errors.ts');
  const missing = Object.assign(new Error('no addon'), { code: 'ERR_UNDERNEATH_BINARY' });
  assert.equal(fromNative(missing, { syscall: 'getaddrinfo' }), missing);
  assert.equal(fromNative(new Error('plain')).code, 'ERR_UNDERNEATH_FAILED');
});

it('names the core the addon is built on, as native/Cargo.toml requires and Cargo.lock holds it', async () => {
  const { readFileSync } = await import('node:fs');
  const manifest = createRequire(import.meta.url)('../package.json') as {
    underneath: { core: string };
  };
  const lock = readFileSync(new URL('../native/Cargo.lock', import.meta.url), 'utf8');
  const locked = /\[\[package\]\]\nname = "underneath"\nversion = "([^"]+)"/.exec(lock)?.[1];
  assert.equal(manifest.underneath.core, locked);
  // Cargo.toml requires exactly that version, so no update moves it.
  const toml = readFileSync(new URL('../native/Cargo.toml', import.meta.url), 'utf8');
  const required = /^underneath = \{ version = "([^"]+)"/m.exec(toml)?.[1];
  assert.equal(required, `=${manifest.underneath.core}`);
});

it('decodes only the addon’s framing, and keeps any other message whole', async () => {
  const { fromNative } = await import('../src/errors.ts');
  const plain = fromNative(new Error('not a code\u001fbut a separator'));
  assert.equal(plain.code, 'ERR_UNDERNEATH_FAILED');
  assert.equal(plain.message, 'not a code\u001fbut a separator');
  const coded = fromNative(new Error('ERR_UNDERNEATH_REFUSED:loopback\u001frefused'));
  assert.equal(coded.code, 'ERR_UNDERNEATH_REFUSED');
  assert.equal(coded.exposure, 'loopback');
});
