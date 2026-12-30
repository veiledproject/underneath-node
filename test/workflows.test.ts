// The workflows refer only to what GitHub can run: an action pinned by its
// full commit, an action of this repository, or a workflow of it that other
// workflows may call. The last two are named in GitHub's self-repository form
// (`$/`), which resolves to the commit that runs rather than to files in the
// workspace. A reference GitHub cannot resolve fails only when the workflow
// runs, which for the release is when a version is tagged. The versions of the tools the workflows and
// images name agree with the one place each is set, since Dependabot
// updates some of those places and not the others.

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
    const action = /^\$\/(\.github\/actions\/[\w-]+)$/.exec(target)?.[1];
    if (action !== undefined) {
      return existsSync(join(folder, '..', '..', action, 'action.yml'))
        ? []
        : [`${where} names no action`];
    }
    const local = /^\$\/\.github\/workflows\/([\w.-]+\.ya?ml)$/.exec(target)?.[1];
    if (local === undefined) {
      return [`${where} is not an action or a workflow of this repository`];
    }
    const called = join(folder, local);
    if (!existsSync(called)) {
      return [`${where} names no workflow`];
    }
    return callable(readFileSync(called, 'utf8')) ? [] : [`${where} has no workflow_call trigger`];
  });
}

describe('the workflows', () => {
  it('use actions pinned by commit, and actions and callable workflows of this repository', () => {
    assert.ok(workflows.includes('release.yml'));
    for (const name of workflows) {
      assert.deepEqual(problems(name, readFileSync(join(folder, name), 'utf8')), []);
    }
  });

  it('would fail on a reference GitHub cannot resolve', () => {
    assert.equal(problems('x.yml', '    uses: ./.github/workflows/pipeline.yml\n').length, 1);
    assert.equal(problems('x.yml', '    uses: $/.github/workflows/none.yml\n').length, 1);
    assert.equal(problems('x.yml', '      - uses: $/.github/actions/none\n').length, 1);
    assert.equal(problems('x.yml', '      - uses: actions/checkout@v7\n').length, 1);
    assert.deepEqual(problems('x.yml', '    uses: $/.github/workflows/pipeline.yml\n'), []);
    assert.ok(!callable('on:\n  push:\n\njobs:\n  workflow_call:\n'));
  });
});

describe('the platforms the pipeline builds', () => {
  const root = join(import.meta.dirname, '..');
  const platforms = JSON.parse(readFileSync(join(root, 'ci/platforms.json'), 'utf8')) as {
    platform: string;
    change: boolean;
  }[];

  it('are those the package ships for', () => {
    assert.deepEqual(
      platforms.map(({ platform }) => platform).sort(),
      readdirSync(join(root, 'npm')).sort(),
    );
  });

  it('are one for each system in a pull request, x64 Linux among them', () => {
    const change = platforms.filter((entry) => entry.change).map(({ platform }) => platform);
    assert.deepEqual(change.map((platform) => platform.split('-')[0]).sort(), [
      'darwin',
      'linux',
      'win32',
    ]);
    // Its job alone runs the checks that are the same everywhere.
    assert.ok(change.includes('linux-x64-gnu'));
  });
});

describe('the versions the workflows and images name', () => {
  const root = join(import.meta.dirname, '..');
  const read = (path: string): string => readFileSync(join(root, path), 'utf8');
  const images = [
    'ci/musl/Dockerfile',
    'ci/emulated/Dockerfile',
    'ci/glibc/Dockerfile',
    'proof/Dockerfile',
  ];

  it('are the Rust of rust-toolchain.toml in every image that builds', () => {
    const channel = /^channel = "([^"]+)"/m.exec(read('rust-toolchain.toml'))?.[1];
    assert.ok(channel !== undefined);
    const named = images.flatMap((path) =>
      [...read(path).matchAll(/^FROM\s+(?:--platform=\S+\s+)?rust:([\w.]+?)(?:-[a-z]\w*)?@/gm)].map(
        (found) => `${path}: ${found[1] ?? ''}`,
      ),
    );
    assert.ok(named.length >= 3, named.join(', '));
    for (const entry of named) {
      assert.ok(entry.endsWith(`: ${channel}`), `${entry}, not ${channel}`);
    }
  });

  it('are the oldest Node.js the package supports, wherever a workflow or image names 22', () => {
    const { engines } = JSON.parse(read('package.json')) as { engines: { node: string } };
    const oldest = /^\^(22\.\d+\.\d+)/.exec(engines.node)?.[1];
    assert.ok(oldest !== undefined, engines.node);
    const named = [
      ...workflows.flatMap((name) =>
        [...readFileSync(join(folder, name), 'utf8').matchAll(/node-version:\s*'?(22[\d.]*)/g)].map(
          (found) => `${name}: ${found[1] ?? ''}`,
        ),
      ),
      ...[...read('ci/glibc/Dockerfile').matchAll(/^FROM\s+node:(22[\d.]*)/gm)].map(
        (found) => `ci/glibc/Dockerfile: ${found[1] ?? ''}`,
      ),
    ];
    assert.ok(named.length >= 2, named.join(', '));
    for (const entry of named) {
      assert.ok(entry.endsWith(`: ${oldest}`), `${entry}, not ${oldest}`);
    }
  });

  it('are the core of package.json in the proof’s list of relays', () => {
    const { underneath } = JSON.parse(read('package.json')) as { underneath: { core: string } };
    const required = /^underneath = \{ version = "=?([^"]+)"/m.exec(
      read('proof/relays/Cargo.toml'),
    )?.[1];
    assert.equal(required, underneath.core);
  });
});
