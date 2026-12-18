// The workflows refer only to what GitHub can run: an action pinned by its
// full commit, or a workflow of this repository that other workflows may
// call, named in GitHub's self-repository form (`$/`), which resolves to the
// commit that runs rather than to files in the workspace. A reference GitHub
// cannot resolve fails only when the workflow runs, which for the release is
// when a version is tagged.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const folder = join(import.meta.dirname, '..', '.github', 'workflows');
const workflows = readdirSync(folder)
  .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
  .sort();

/** Returns each `uses:` of a workflow, with its line number. */
function uses(text: string): { line: number; target: string }[] {
  return text.split('\n').flatMap((line, at) => {
    const found = /^\s*(?:-\s+)?uses:\s*(\S+)/.exec(line);
    return found?.[1] === undefined ? [] : [{ line: at + 1, target: found[1] }];
  });
}

/** Whether a workflow's triggers include `workflow_call`, so another workflow may call it. */
function callable(text: string): boolean {
  const on = /^on:\s*\n((?:[ \t]+.*\n|\s*\n)*)/m.exec(text);
  return on?.[1] !== undefined && /^[ \t]+workflow_call:/m.test(on[1]);
}

/** Returns what GitHub could not run among the `uses:` of a workflow. */
function problems(name: string, text: string): string[] {
  return uses(text).flatMap(({ line, target }) => {
    const where = `${name}:${String(line)}: ${target}`;
    if (target.startsWith('./')) {
      return [`${where} names this repository by a path; use $/`];
    }
    if (!target.startsWith('$/')) {
      return /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40}$/.test(target)
        ? []
        : [`${where} is not an action pinned by its full commit`];
    }
    const local = /^\$\/\.github\/workflows\/([\w.-]+\.ya?ml)$/.exec(target)?.[1];
    if (local === undefined) {
      return [`${where} is not a workflow of this repository`];
    }
    const called = join(folder, local);
    if (!existsSync(called)) {
      return [`${where} names no workflow`];
    }
    return callable(readFileSync(called, 'utf8')) ? [] : [`${where} has no workflow_call trigger`];
  });
}

describe('the workflows', () => {
  it('use actions pinned by commit, and workflows of this repository that may be called', () => {
    assert.ok(workflows.includes('release.yml'));
    for (const name of workflows) {
      assert.deepEqual(problems(name, readFileSync(join(folder, name), 'utf8')), []);
    }
  });

  it('would fail on a reference GitHub cannot resolve', () => {
    assert.equal(problems('x.yml', '    uses: ./.github/workflows/pipeline.yml\n').length, 1);
    assert.equal(problems('x.yml', '    uses: $/.github/workflows/none.yml\n').length, 1);
    assert.equal(problems('x.yml', '      - uses: actions/checkout@v7\n').length, 1);
    assert.deepEqual(problems('x.yml', '    uses: $/.github/workflows/pipeline.yml\n'), []);
    assert.ok(!callable('on:\n  push:\n\njobs:\n  workflow_call:\n'));
  });
});
