// Each entry point that package.json exports has a default export, as Node's
// modules have, holding exactly the values of its named exports, so
// `import x from` and `import { y } from` give the same thing. And no entry
// point offers what the package keeps to itself: the addon's handles, or
// the helpers its modules share.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const root = join(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  exports: Record<string, string | { types: string; default: string }>;
};

/** Each entry point, by its subpath, with the source module it is built from. */
const entries = Object.entries(manifest.exports).flatMap(([subpath, target]) =>
  typeof target === 'string'
    ? []
    : [{ subpath, source: target.default.replace(/^\.\/dist\/(.*)\.js$/, '../src/$1.ts') }],
);

/**
 * Differences known when this test was written, each `subpath name`. The
 * list may only shrink: the test fails for one that is no longer a
 * difference, so that the entry is removed with the fix.
 */
const KNOWN_DIFFERENCES = new Set<string>([]);

/** Internal names offered when this test was written; the list may only shrink. */
const KNOWN_INTERNAL = new Set<string>([]);

/**
 * Names of what the package keeps to itself: the addon's handles, and helpers
 * its modules share. `agentFor`, the session's agent, is public.
 */
const INTERNAL = /^(native|Native)|^(withAgent|upgrade|accepted|openWith|openEveryWith)$/;

/** Returns what a module offers by name: its exports, the members of a plain object or namespace it exports, and the static members of a class it exports. */
function offered(subpath: string, module: Record<string, unknown>): string[] {
  const prefix = subpath === '.' ? './' : subpath;
  return Object.entries(module).flatMap(([name, value]) => {
    if (name === 'default') {
      return [];
    }
    const members =
      typeof value === 'function'
        ? Object.getOwnPropertyNames(value).filter(
            (member) => !['length', 'name', 'prototype'].includes(member),
          )
        : typeof value === 'object' &&
            value !== null &&
            [Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null)
          ? Object.keys(value)
          : [];
    return [name, ...members.map((member) => `${name}.${member}`)].map(
      (path) => `${prefix} ${path}`,
    );
  });
}

describe('the entry points', () => {
  it('are every subpath package.json exports', () => {
    assert.ok(entries.length >= 10);
    assert.ok(entries.some(({ subpath }) => subpath === '.'));
  });

  it('each have a default export of exactly their named exports', async () => {
    const found = new Set<string>();
    for (const { subpath, source } of entries) {
      const module = (await import(source)) as Record<string, unknown>;
      const exported: unknown = module['default'];
      assert.ok(
        typeof exported === 'object' && exported !== null,
        `${subpath} has no default export`,
      );
      const fields = exported as Record<string, unknown>;
      const named = Object.keys(module).filter((name) => name !== 'default');
      for (const name of new Set([...named, ...Object.keys(fields)])) {
        if (!(name in module) || !(name in fields) || module[name] !== fields[name]) {
          found.add(`${subpath} ${name}`);
        }
      }
    }
    assert.deepEqual(
      [...found].filter((difference) => !KNOWN_DIFFERENCES.has(difference)),
      [],
      'named and default exports differ',
    );
    assert.deepEqual(
      [...KNOWN_DIFFERENCES].filter((difference) => !found.has(difference)),
      [],
      'no longer differ: remove them from KNOWN_DIFFERENCES',
    );
  });

  it('offer nothing the package keeps to itself', async () => {
    const found = new Set<string>();
    for (const { subpath, source } of entries) {
      const module = (await import(source)) as Record<string, unknown>;
      for (const path of offered(subpath, module)) {
        const name =
          path
            .slice(path.lastIndexOf(' ') + 1)
            .split('.')
            .at(-1) ?? '';
        if (INTERNAL.test(name)) {
          found.add(path);
        }
      }
    }
    assert.deepEqual(
      [...found].filter((path) => !KNOWN_INTERNAL.has(path)),
      [],
      'internal names are offered',
    );
    assert.deepEqual(
      [...KNOWN_INTERNAL].filter((path) => !found.has(path)),
      [],
      'no longer offered: remove them from KNOWN_INTERNAL',
    );
  });
});
