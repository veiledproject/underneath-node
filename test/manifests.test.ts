// The manifests npm publishes are checked on every change, not only when a
// version is tagged: each platform package is the one the loader asks for,
// one per target of the addon, and names the repository, as npm's trusted
// publishing requires.

import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  changelogProblems,
  folderOf,
  type Manifest,
  manifestProblems,
  packsProblems,
} from '../scripts/release-check.ts';

const root = join(import.meta.dirname, '..');

// Under the lock the tests may not write files, so the one that does is skipped.
const permission = (process as { permission?: { has(scope: string): boolean } }).permission;
const writable = permission?.has('fs.write') ?? true;

/** Runs `change` on a copy of the manifests, and returns what the check finds there. */
function problemsAfter(change: (copy: string) => void): string[] {
  const copy = mkdtempSync(join(tmpdir(), 'underneath-manifests-'));
  try {
    cpSync(join(root, 'package.json'), join(copy, 'package.json'));
    cpSync(join(root, 'npm'), join(copy, 'npm'), {
      recursive: true,
      filter: (path) => !path.endsWith('.node'),
    });
    change(copy);
    return manifestProblems(copy);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

function edit(path: string, change: (manifest: Record<string, unknown>) => void): void {
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  change(manifest);
  writeFileSync(path, JSON.stringify(manifest));
}

describe('the manifests', () => {
  it('can be released', () => {
    assert.deepEqual(manifestProblems(root), []);
  });

  it('as published, must list the platform packages', () => {
    assert.match(manifestProblems(root, true).join(), /do not list the platform packages/);
  });

  it('name napi’s folder for each target', () => {
    assert.equal(folderOf('aarch64-apple-darwin'), 'darwin-arm64');
    assert.equal(folderOf('armv7-unknown-linux-gnueabihf'), 'linux-arm-gnueabihf');
    assert.equal(folderOf('powerpc64le-unknown-linux-gnu'), 'linux-ppc64-gnu');
    assert.equal(folderOf('x86_64-pc-windows-msvc'), 'win32-x64-msvc');
    assert.equal(folderOf('riscv64gc-unknown-linux-gnu'), undefined);
  });

  it('fail without the repository, a platform, or a libc', { skip: !writable }, () => {
    assert.ok(
      problemsAfter((copy) => {
        edit(join(copy, 'package.json'), (manifest) => delete manifest['repository']);
      }).some((problem) => problem.includes('repository')),
    );
    assert.ok(
      problemsAfter((copy) => {
        rmSync(join(copy, 'npm', 'linux-s390x-gnu'), { recursive: true });
      }).some((problem) => problem.includes('linux-s390x-gnu')),
    );
    assert.ok(
      problemsAfter((copy) => {
        edit(join(copy, 'npm', 'linux-arm-gnueabihf', 'package.json'), (manifest) => {
          delete manifest['libc'];
        });
      }).some((problem) => problem.includes('libc')),
    );
    assert.ok(
      problemsAfter((copy) => {
        edit(join(copy, 'package.json'), (manifest) => {
          manifest['optionalDependencies'] = { '@veiledproject/underneath-darwin-arm64': '0.0.1' };
        });
      }).some((problem) => problem.includes('optional dependencies')),
    );
  });
});

describe('the changelog entry of a release', () => {
  const entry = (...lines: string[]): string =>
    [
      '# Changelog',
      '',
      ...lines,
      '',
      '## [0.0.9] - 2026-01-02',
      '',
      'Built on Underneath 0.0.1.',
    ].join('\n');

  it('passes when dated and opening with the core the package names', () => {
    const changelog = entry(
      '## [0.2.0] - 2027-03-01',
      '',
      'Built on Underneath 0.4.1.',
      '',
      '- A fix.',
    );
    assert.deepEqual(changelogProblems(changelog, '0.2.0', '0.4.1'), []);
  });

  it('fails when it names another core, none, or two', () => {
    const other = entry('## [0.2.0] - 2027-03-01', '', 'Built on Underneath 0.4.0.');
    assert.match(
      changelogProblems(other, '0.2.0', '0.4.1').join(),
      /does not open with "Built on Underneath 0\.4\.1\."/,
    );
    const none = entry('## [0.2.0] - 2027-03-01', '', '- A fix.');
    assert.match(changelogProblems(none, '0.2.0', '0.4.1').join(), /does not open with/);
    const twice = entry(
      '## [0.2.0] - 2027-03-01',
      '',
      'Built on Underneath 0.4.1.',
      'Built on Underneath 0.4.0.',
    );
    assert.match(changelogProblems(twice, '0.2.0', '0.4.1').join(), /names the core twice/);
  });

  it('counts a bare heading as an entry, as the notes would take it', () => {
    const changelog = entry(
      '## [0.2.0]',
      '',
      'Other notes.',
      '',
      '## [0.2.0] - 2027-03-01',
      '',
      'Built on Underneath 0.4.1.',
    );
    assert.match(changelogProblems(changelog, '0.2.0', '0.4.1').join(), /has 2 entries/);
  });

  it('fails without an exact core in the manifest, a date, or text', () => {
    const changelog = entry('## [0.2.0] - 2027-03-01', '', 'Built on Underneath 0.4.1.');
    assert.match(changelogProblems(changelog, '0.2.0', '^0.4').join(), /no exact version/);
    const undated = entry('## [0.2.0] - Unreleased', '', 'Built on Underneath 0.4.1.');
    assert.match(changelogProblems(undated, '0.2.0', '0.4.1').join(), /not dated/);
    const empty = entry('## [0.2.0] - 2027-03-01');
    assert.match(changelogProblems(empty, '0.2.0', '0.4.1').join(), /is empty/);
    assert.match(changelogProblems(entry(), '0.2.0', '0.4.1').join(), /no entry for 0\.2\.0/);
  });

  it('holds the entry of the version in development to the core it is built on', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      version: string;
      underneath: { core: string };
    };
    const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8').replace(
      `## [${manifest.version}] - Unreleased`,
      `## [${manifest.version}] - 2026-12-31`,
    );
    assert.deepEqual(changelogProblems(changelog, manifest.version, manifest.underneath.core), []);
  });
});

describe('the packs a release publishes', () => {
  /** A folder of empty packs, and the manifest each stands for. */
  function packs(
    manifests: Record<string, Partial<Manifest>>,
  ): [string, (pack: string) => Manifest] {
    const folder = mkdtempSync(join(tmpdir(), 'underneath-node-packs-'));
    for (const name of Object.keys(manifests)) {
      writeFileSync(join(folder, name), '');
    }
    return [folder, (pack: string) => manifests[pack.slice(folder.length + 1)] as Manifest];
  }
  const root = (optional: Record<string, string>): Partial<Manifest> => ({
    name: 'underneath',
    version: '0.2.0',
    optionalDependencies: optional,
  });

  it('takes the root and every platform package it names, at the tag’s version', () => {
    const [folder, manifestOf] = packs({
      'underneath-0.2.0.tgz': root({
        '@veiledproject/underneath-a': '0.2.0',
        '@veiledproject/underneath-b': '0.2.0',
      }),
      'veiledproject-underneath-a-0.2.0.tgz': {
        name: '@veiledproject/underneath-a',
        version: '0.2.0',
      },
      'veiledproject-underneath-b-0.2.0.tgz': {
        name: '@veiledproject/underneath-b',
        version: '0.2.0',
      },
    });
    assert.deepEqual(packsProblems('v0.2.0', folder, manifestOf), []);
    rmSync(folder, { recursive: true });
  });

  it('refuses another version, a missing or stray platform package, and no root', () => {
    const [folder, manifestOf] = packs({
      'underneath-0.2.0.tgz': root({
        '@veiledproject/underneath-a': '0.2.0',
        '@veiledproject/underneath-b': '0.2.0',
      }),
      'veiledproject-underneath-a-0.1.0.tgz': {
        name: '@veiledproject/underneath-a',
        version: '0.1.0',
      },
      'veiledproject-underneath-c-0.2.0.tgz': {
        name: '@veiledproject/underneath-c',
        version: '0.2.0',
      },
    });
    const problems = packsProblems('v0.2.0', folder, manifestOf);
    assert.ok(
      problems.some((problem) => problem.includes('version 0.1.0')),
      problems.join('; '),
    );
    assert.ok(problems.includes('no pack of @veiledproject/underneath-b'), problems.join('; '));
    assert.ok(
      problems.some((problem) => problem.includes('underneath-c-0.2.0.tgz')),
      problems.join('; '),
    );
    rmSync(folder, { recursive: true });
    const [empty, none] = packs({});
    assert.deepEqual(packsProblems('v0.2.0', empty, none), [
      '0 packs of underneath, where one is needed',
    ]);
    rmSync(empty, { recursive: true });
  });
});
