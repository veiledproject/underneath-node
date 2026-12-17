import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, parse } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  binding,
  currentRuntime,
  hasGlibc,
  load,
  packageFor,
  type Reporter,
  type Runtime,
} from '../src/binding.ts';

const linux = (arch: string, glibc: boolean): Runtime => ({ platform: 'linux', arch, glibc });
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const read = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
const { version } = read(join(root, 'package.json')) as { version: string };

describe('the loader', () => {
  it('names the platform package for every platform it ships for', () => {
    const expected: [Runtime, string][] = [
      [{ platform: 'darwin', arch: 'arm64', glibc: false }, 'darwin-arm64'],
      [{ platform: 'darwin', arch: 'x64', glibc: false }, 'darwin-x64'],
      [linux('x64', true), 'linux-x64-gnu'],
      [linux('arm64', true), 'linux-arm64-gnu'],
      [linux('x64', false), 'linux-x64-musl'],
      [linux('arm64', false), 'linux-arm64-musl'],
      [linux('arm', true), 'linux-arm-gnueabihf'],
      [linux('ppc64', true), 'linux-ppc64-gnu'],
      [linux('s390x', true), 'linux-s390x-gnu'],
      [{ platform: 'win32', arch: 'x64', glibc: false }, 'win32-x64-msvc'],
      [{ platform: 'win32', arch: 'arm64', glibc: false }, 'win32-arm64-msvc'],
    ];
    for (const [runtime, suffix] of expected) {
      assert.equal(packageFor(runtime), `@veiledproject/underneath-${suffix}`);
    }
  });

  it('names no package where none is shipped', () => {
    assert.equal(packageFor(linux('arm', false)), undefined);
    assert.equal(packageFor(linux('riscv64', true)), undefined);
    assert.equal(packageFor({ platform: 'freebsd', arch: 'x64', glibc: false }), undefined);
  });

  it('fails with ERR_UNDERNEATH_BINARY and the fix when the package is missing', () => {
    const missing = ((): never => {
      throw Object.assign(new Error('Cannot find module'), { code: 'MODULE_NOT_FOUND' });
    }) as unknown as NodeJS.Require;
    assert.throws(
      () => load(linux('arm64', false), missing, here, version),
      (error: NodeJS.ErrnoException) => {
        assert.equal(error.code, 'ERR_UNDERNEATH_BINARY');
        assert.match(error.message, /@veiledproject\/underneath-linux-arm64-musl/);
        assert.match(error.message, /--os=linux --cpu=arm64 --libc=musl/);
        assert.ok(error.cause instanceof Error);
        return true;
      },
    );
  });

  it('fails with ERR_UNDERNEATH_BINARY on a platform it does not ship for', () => {
    assert.throws(
      () =>
        load(
          { platform: 'freebsd', arch: 'x64', glibc: false },
          createRequire(import.meta.url),
          here,
          version,
        ),
      { code: 'ERR_UNDERNEATH_BINARY', message: /no native addon for freebsd x64/ },
    );
  });

  it('looks in no folder but the node_modules above it, whatever require would find', () => {
    // A require that finds any name, as one would through NODE_PATH.
    const anything = (() => ({ NativeSession: {} })) as unknown as NodeJS.Require;
    assert.throws(() => load(currentRuntime(), anything, parse(here).root, version), {
      code: 'ERR_UNDERNEATH_BINARY',
      message: /could not load its native addon/,
    });
  });

  describe("under Yarn's Plug'n'Play", () => {
    const runtime = linux('arm64', false);
    const name = '@veiledproject/underneath-linux-arm64-musl';
    const folder = join(
      parse(here).root,
      'project',
      '.yarn',
      'unplugged',
      'addon',
      'node_modules',
      name,
    );
    const manifestPath = join(folder, 'package.json');
    const addon = { NativeSession: {} };
    /** A require that gives `manifest` and the addon at their paths in `folder`, and nothing else. */
    const requiring = (manifest: object): NodeJS.Require =>
      ((path: string) => {
        if (path === manifestPath) {
          return manifest;
        }
        if (path === join(folder, 'underneath.linux-arm64-musl.node')) {
          return addon;
        }
        throw Object.assign(new Error(`Cannot find module ${path}`), { code: 'MODULE_NOT_FOUND' });
      }) as unknown as NodeJS.Require;
    const manifest = { name, version, main: 'underneath.linux-arm64-musl.node' };
    const asked: string[] = [];
    const pnp = (request: string): string => {
      asked.push(request);
      if (request !== `${name}/package.json`) {
        throw Object.assign(new Error(`Cannot resolve ${request}`), { code: 'MODULE_NOT_FOUND' });
      }
      return manifestPath;
    };

    it('loads the platform package that Yarn resolves for it', () => {
      asked.length = 0;
      assert.equal(load(runtime, requiring(manifest), parse(here).root, version, pnp), addon);
      assert.deepEqual(asked, [`${name}/package.json`]);
    });

    it('checks what Yarn resolves as it checks any platform package', () => {
      assert.throws(
        () => load(runtime, requiring({ ...manifest, version: '0.0.0-other' }), here, version, pnp),
        { code: 'ERR_UNDERNEATH_BINARY', message: /found its native addon at version/ },
      );
      assert.throws(
        () =>
          load(runtime, requiring({ ...manifest, main: '../elsewhere.node' }), here, version, pnp),
        { code: 'ERR_UNDERNEATH_BINARY', message: /found no package/ },
      );
      assert.throws(
        () => load(runtime, requiring({ ...manifest, name: 'other' }), here, version, pnp),
        { code: 'ERR_UNDERNEATH_BINARY', message: /found no package/ },
      );
    });

    it("says so when Yarn's Plug'n'Play resolves no platform package either", () => {
      const nothing = (request: string): string => {
        throw Object.assign(new Error(`Cannot resolve ${request}`), { code: 'MODULE_NOT_FOUND' });
      };
      assert.throws(() => load(runtime, requiring(manifest), parse(here).root, version, nothing), {
        code: 'ERR_UNDERNEATH_BINARY',
        message: /Plug'n'Play did not resolve it/,
      });
    });
  });

  it('refuses a platform package of another version', () => {
    assert.throws(
      () => load(currentRuntime(), createRequire(import.meta.url), here, '0.0.0-other'),
      {
        code: 'ERR_UNDERNEATH_BINARY',
        message: /found its native addon at version/,
      },
    );
  });

  it('asks for a report without the network, and restores the setting', () => {
    const seen: (boolean | undefined)[] = [];
    const reporter = (header: object): Reporter => {
      const made: Reporter = {
        excludeNetwork: false,
        getReport: () => {
          seen.push(made.excludeNetwork);
          return { header };
        },
      };
      return made;
    };
    const glibc = reporter({ glibcVersionRuntime: '2.39' });
    assert.equal(hasGlibc(glibc), true);
    assert.equal(glibc.excludeNetwork, false);
    assert.equal(hasGlibc(reporter({})), false);
    assert.deepEqual(seen, [true, true]);
    const failing: Reporter = {
      excludeNetwork: false,
      getReport: () => {
        throw new Error('no report');
      },
    };
    assert.throws(() => hasGlibc(failing), /no report/);
    assert.equal(failing.excludeNetwork, false);
  });

  it('has a platform package for each platform, which npm installs only there', () => {
    const folders = readdirSync(join(root, 'npm'));
    assert.equal(folders.length, 11);
    for (const folder of folders) {
      const manifest = read(join(root, 'npm', folder, 'package.json'));
      const [platform] = manifest['os'] as [NodeJS.Platform];
      const [arch] = manifest['cpu'] as [string];
      const libc = manifest['libc'] as string[] | undefined;
      if (platform === 'linux') {
        assert.equal(libc?.length, 1, `${folder} names its C library`);
      } else {
        assert.equal(libc, undefined);
      }
      const runtime = { platform, arch, glibc: libc?.[0] === 'glibc' };
      assert.equal(packageFor(runtime), manifest['name'], folder);
      assert.equal(manifest['name'], `@veiledproject/underneath-${folder}`);
      assert.equal(manifest['main'], `underneath.${folder}.node`);
      assert.equal(manifest['version'], version);
    }
  });

  it('loads the addon of the platform it runs on', () => {
    const native = binding();
    assert.equal(typeof native.NativeSession, 'function');
    // Loaded once: the same module every time.
    assert.equal(binding(), native);
  });
});
