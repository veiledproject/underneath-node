// The check that an addon names only the system's own libraries, on the
// addon this machine built or installed, and on the names it must refuse:
// those that the 0.1.0 addons for macOS, x64 Linux with glibc and Windows
// needed, which only the runners that built them had.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { foreign, linked } from '../scripts/linked.ts';

const root = join(import.meta.dirname, '..');

/**
 * The addons here: those `npm run build:native` wrote, and that of each
 * platform package installed where npm installs it, which is where CI puts
 * the pack it tests after removing its build.
 */
function addons(): string[] {
  const found: string[] = [];
  const built = join(root, 'dist', 'native');
  if (existsSync(built)) {
    found.push(
      ...readdirSync(built)
        .filter((name) => name.endsWith('.node'))
        .map((name) => join(built, name)),
    );
  }
  const scope = join(root, 'node_modules', '@veiledproject');
  if (existsSync(scope)) {
    for (const folder of readdirSync(scope).filter((name) => name.startsWith('underneath-'))) {
      const manifest = join(scope, folder, 'package.json');
      if (!existsSync(manifest)) {
        continue;
      }
      const { main } = JSON.parse(readFileSync(manifest, 'utf8')) as { main?: string };
      if (main !== undefined && existsSync(join(scope, folder, main))) {
        found.push(join(scope, folder, main));
      }
    }
  }
  return found;
}

const found = addons();

describe('the libraries an addon needs', () => {
  it(
    'are the system’s own, for the addon built or installed here',
    { skip: found.length === 0 },
    () => {
      for (const path of found) {
        const named = linked(readFileSync(path));
        assert.ok(named.libraries.length > 0, path);
        assert.deepEqual(foreign(named), [], path);
      }
    },
  );

  it('refuse a library that only the machine that built it had', () => {
    assert.deepEqual(
      foreign({
        format: 'mach-o',
        libraries: ['/opt/homebrew/opt/xz/lib/liblzma.5.dylib', '/usr/lib/libSystem.B.dylib'],
      }),
      ['/opt/homebrew/opt/xz/lib/liblzma.5.dylib'],
    );
    assert.deepEqual(foreign({ format: 'elf', libraries: ['liblzma.so.5', 'libc.so.6'] }), [
      'liblzma.so.5',
    ]);
    assert.deepEqual(
      foreign({
        format: 'pe',
        libraries: ['VCRUNTIME140.dll', 'KERNEL32.dll', 'api-ms-win-crt-math-l1-1-0.dll'],
      }),
      ['VCRUNTIME140.dll'],
    );
  });

  it('take the system’s own on every platform', () => {
    for (const [format, libraries] of [
      [
        'elf',
        [
          'libc.so.6',
          'libgcc_s.so.1',
          'ld-linux-armhf.so.3',
          'ld64.so.1',
          'libc.musl-aarch64.so.1',
        ],
      ],
      [
        'mach-o',
        [
          '/usr/lib/libiconv.2.dylib',
          '/System/Library/Frameworks/IOKit.framework/Versions/A/IOKit',
        ],
      ],
      ['pe', ['ws2_32.dll', 'api-ms-win-core-synch-l1-2-0.dll', 'bcryptprimitives.dll']],
    ] as const) {
      assert.deepEqual(foreign({ format, libraries: [...libraries] }), [], format);
    }
  });

  it('refuses a file of no format it reads', () => {
    assert.throws(() => linked(Buffer.from('not a binary at all')), /not an ELF/);
  });
});
