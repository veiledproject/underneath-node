// The scenarios of the traced proof, offline: that each has its program,
// and that the idle one loads the whole package.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** Files in `proof/programs/` that are no scenario's program. */
const SHARED = ['support.ts'];

describe('the scenarios of the proof', () => {
  const { scenarios } = JSON.parse(read('proof/scenarios.json')) as {
    scenarios: { name: string; caught?: boolean }[];
  };
  const programs = scenarios.filter((one) => one.caught !== true).map((one) => `${one.name}.ts`);

  it('each have a program of their name, and every program a scenario', () => {
    const files = readdirSync(new URL('../proof/programs/', import.meta.url)).filter(
      (file) => file.endsWith('.ts') && !SHARED.includes(file),
    );
    assert.deepEqual(programs.toSorted(), files.toSorted());
  });

  it('have a control, which goes around Tor and has to be caught', () => {
    assert.ok(scenarios.some((one) => one.caught === true));
  });

  it('import every entry point package.json exports, in the idle one', () => {
    const manifest = JSON.parse(read('package.json')) as { exports: Record<string, unknown> };
    const idle = read('proof/programs/idle.ts');
    const imported = new Set(
      [...idle.matchAll(/from '(underneath(?:\/[\w/]+)?)'/g)].map(([, name]) => name),
    );
    const wanted = Object.keys(manifest.exports)
      .filter((subpath) => subpath !== './package.json')
      .map((subpath) => (subpath === '.' ? 'underneath' : `underneath${subpath.slice(1)}`));
    assert.deepEqual(
      wanted.filter((name) => !imported.has(name)),
      [],
    );
  });
});
