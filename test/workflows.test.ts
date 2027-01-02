// The workflows refer only to what GitHub can run: an action of this
// repository, or a workflow of it that other workflows may call, each named in
// GitHub's self-repository form (`$/`), which resolves to the commit that runs
// rather than to files in the workspace. A reference GitHub cannot resolve
// fails only when the workflow runs, which for the release is when a version
// is tagged. The versions of the tools the workflows and images name agree
// with the one place each is set, since Dependabot updates some of those
// places and not the others. checks/source/pinned.py has the rest: actions of
// others by their full commit, images by digest, and the version of Rust.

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
      return [];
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
  it('use actions and callable workflows that this repository has', () => {
    assert.ok(workflows.includes('release.yml'));
    for (const name of workflows) {
      assert.deepEqual(problems(name, readFileSync(join(folder, name), 'utf8')), []);
    }
  });

  it('would fail on a reference GitHub cannot resolve', () => {
    assert.equal(problems('x.yml', '    uses: ./.github/workflows/pipeline.yml\n').length, 1);
    assert.equal(problems('x.yml', '    uses: $/.github/workflows/none.yml\n').length, 1);
    assert.equal(problems('x.yml', '      - uses: $/.github/actions/none\n').length, 1);
    assert.deepEqual(problems('x.yml', '    uses: $/.github/workflows/pipeline.yml\n'), []);
    assert.ok(!callable('on:\n  push:\n\njobs:\n  workflow_call:\n'));
  });
});

describe('the platforms the pipeline builds', () => {
  const root = join(import.meta.dirname, '..');
  const platforms = JSON.parse(readFileSync(join(root, 'ci/platforms.json'), 'utf8')) as {
    platform: string;
    target: string;
    runner: string;
    emulated: boolean;
    change: boolean;
  }[];

  it('are those the package ships for', () => {
    assert.deepEqual(
      platforms.map(({ platform }) => platform).sort(),
      readdirSync(join(root, 'npm')).sort(),
    );
    const { napi } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      napi: { targets: string[] };
    };
    assert.deepEqual(platforms.map(({ target }) => target).sort(), napi.targets.sort());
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

describe('the images of the Linux platforms', () => {
  const root = join(import.meta.dirname, '..');
  const read = (path: string): string => readFileSync(join(root, path), 'utf8');
  const listed = JSON.parse(read('ci/platforms.json')) as {
    platform: string;
    runner: string;
    emulated: boolean;
  }[];
  const platforms = listed.filter(({ platform }) => platform.startsWith('linux-'));
  // Docker's name for each processor that a package is for.
  const processors: Readonly<Record<string, string>> = {
    x64: 'linux/amd64',
    arm64: 'linux/arm64',
    arm: 'linux/arm/v7',
    ppc64: 'linux/ppc64le',
    s390x: 'linux/s390x',
  };
  // Every platform is tested on each of these, but for armv7, which has no
  // build of a later one.
  const lines = ['22', '24', '26'];

  /** Returns the images of a folder, one for each `FROM`. */
  const images = (
    folder: string,
  ): { runs: string; version: string; system: string; stage: string }[] =>
    [...read(`ci/${folder}/Dockerfile`).matchAll(/^FROM (.*)$/gm)].map(([from, rest = '']) => {
      const [, runs, version, system, stage] =
        /^--platform=(\S+) node:([\d.]+)-([\w-]+)@\S+ AS (node\d+)$/.exec(rest) ?? [];
      assert.ok(
        runs !== undefined && version !== undefined && system !== undefined && stage !== undefined,
        `ci/${folder}/Dockerfile: ${from}`,
      );
      return { runs, version, system, stage };
    });

  it('are in a folder for each package, beside the one they share', () => {
    const folders = readdirSync(join(root, 'ci'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    assert.deepEqual(folders.sort(), ['base', ...platforms.map(({ platform }) => platform)].sort());
  });

  it('have the same form, and nothing but Node’s official images', () => {
    for (const { platform, runner, emulated } of platforms) {
      const { cpu, libc } = JSON.parse(read(`npm/${platform}/package.json`)) as {
        cpu: [string];
        libc?: [string];
      };
      const found = images(platform);
      const wanted = cpu[0] === 'arm' ? lines.slice(0, 1) : lines;
      assert.deepEqual(
        found.map(({ stage }) => stage),
        wanted.map((line) => `node${line}`),
        platform,
      );
      for (const { runs, version, system, stage } of found) {
        assert.equal(runs, processors[cpu[0]], platform);
        assert.ok(version.startsWith(`${stage.slice('node'.length)}.`), `${platform}: ${version}`);
        assert.equal(system === 'alpine', libc?.[0] === 'musl', `${platform}: ${system}`);
      }
      const native = runner.endsWith('-arm') ? 'arm64' : 'x64';
      assert.equal(emulated, cpu[0] !== native, `${platform} on ${runner}`);
      const words = read(`ci/${platform}/Dockerfile`).split('\n');
      assert.ok(
        words.every((line) => line === '' || line.startsWith('#') || line.startsWith('FROM ')),
        `ci/${platform}/Dockerfile changes its images`,
      );
    }
  });

  it('have one release of each line, the same on every platform and in the shared image', () => {
    const releases = new Map<string, Set<string>>();
    for (const { platform } of platforms) {
      for (const { stage, version } of images(platform)) {
        releases.set(stage, (releases.get(stage) ?? new Set()).add(version));
      }
    }
    const shared = /^FROM node:([\d.]+)-\S+ AS node$/m.exec(read('ci/base/Dockerfile'))?.[1];
    assert.ok(shared !== undefined);
    releases.get('node26')?.add(shared);
    for (const [line, found] of releases) {
      assert.equal(found.size, 1, `${line}: ${[...found].join(', ')}`);
    }
  });
});

describe('the versions the workflows and images name', () => {
  const root = join(import.meta.dirname, '..');
  const read = (path: string): string => readFileSync(join(root, path), 'utf8');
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
      ...readdirSync(join(root, 'ci'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .flatMap(({ name }) =>
          [...read(`ci/${name}/Dockerfile`).matchAll(/^FROM\s.*\bnode:(22[\d.]*)/gm)].map(
            (found) => `ci/${name}/Dockerfile: ${found[1] ?? ''}`,
          ),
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
