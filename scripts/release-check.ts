// Fails unless the tag can be released: `v` and the package's version, an
// entry for it in CHANGELOG.md dated as released and opening with the
// version of Underneath the addon is built on (see `changelogProblems`),
// and every manifest as the release needs it (see `manifestProblems`). The release lists the platform
// packages as the root's optional dependencies (scripts/add-platforms.ts),
// then runs this again on the manifest it publishes.
//
//     node scripts/release-check.ts vX.Y.Z
//     node scripts/release-check.ts --final vX.Y.Z   # the manifest as published
//     node scripts/release-check.ts --packs vX.Y.Z <folder>   # the packs a release publishes

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { packageFor } from '../src/binding.ts';

export interface Manifest {
  name: string;
  version: string;
  main?: string;
  files?: string[];
  os?: string[];
  cpu?: string[];
  libc?: string[];
  engines?: { node?: string };
  repository?: { type?: string; url?: string; directory?: string };
  napi?: { targets?: string[] };
  optionalDependencies?: Record<string, string>;
  underneath?: { core?: string };
}

const read = (path: string): Manifest => JSON.parse(readFileSync(path, 'utf8')) as Manifest;

/** The npm/ folder of the platform package for a Rust target, as napi names it. */
export function folderOf(target: string): string | undefined {
  const arch: Readonly<Record<string, string>> = {
    aarch64: 'arm64',
    x86_64: 'x64',
    armv7: 'arm',
    powerpc64le: 'ppc64',
    s390x: 's390x',
  };
  const parts = /^([^-]+)-[^-]+-(darwin|linux|windows)(?:-(\w+))?$/.exec(target);
  const cpu = arch[parts?.[1] ?? ''];
  if (parts === null || cpu === undefined) {
    return undefined;
  }
  const system = parts[2] === 'windows' ? 'win32' : parts[2];
  return [system, cpu, parts[3]].filter((part) => part !== undefined).join('-');
}

/**
 * Returns what keeps the manifests in `root` from being released: each
 * platform package must be the one the loader asks for on its `os`, `cpu`
 * and `libc`, one for each of the addon's targets and no other, at the
 * root's version and Node.js range, shipping its addon, licence and
 * notices, and naming the root's repository, which npm's trusted
 * publishing requires; optional dependencies, once listed, name exactly
 * those packages at that version. With `final`, for the manifest that is
 * published, they must be listed.
 */
export function manifestProblems(root: string, final = false): string[] {
  const problems: string[] = [];
  const main = read(join(root, 'package.json'));
  const repository = main.repository?.url;
  if (
    repository === undefined ||
    !/^git\+https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/.test(repository)
  ) {
    problems.push('package.json names no GitHub repository, which trusted publishing needs');
  }
  const targets = main.napi?.targets ?? [];
  const wanted = new Set(targets.map((target) => folderOf(target) ?? `(unknown target ${target})`));
  if (wanted.size !== targets.length) {
    problems.push('napi.targets lists a platform twice');
  }
  const folders = readdirSync(join(root, 'npm')).sort();
  for (const folder of wanted) {
    if (!folders.includes(folder)) {
      problems.push(`npm/ has no package for ${folder}, a target of the addon`);
    }
  }
  const names = new Map<string, string>();
  for (const folder of folders) {
    const where = `npm/${folder}`;
    if (!wanted.has(folder)) {
      problems.push(`${where} is no target of the addon`);
    }
    const platform = read(join(root, where, 'package.json'));
    names.set(platform.name, platform.version);
    const runtime = {
      platform: (platform.os?.[0] ?? '') as NodeJS.Platform,
      arch: platform.cpu?.[0] ?? '',
      glibc: platform.libc?.[0] === 'glibc',
    };
    if (platform.os?.length !== 1 || platform.cpu?.length !== 1) {
      problems.push(`${where} names not exactly one os and one cpu`);
    }
    if (runtime.platform === 'linux' && platform.libc?.length !== 1) {
      problems.push(`${where} names no libc, so npm would install it with either C library`);
    }
    if (platform.name !== `@veiledproject/underneath-${folder}`) {
      problems.push(`${where} is named ${platform.name}`);
    }
    if (packageFor(runtime) !== platform.name) {
      problems.push(`the loader does not ask for ${platform.name} where npm installs it`);
    }
    const addon = `underneath.${folder}.node`;
    if (platform.main !== addon) {
      problems.push(`${where} has main ${String(platform.main)}, not ${addon}`);
    }
    for (const file of [addon, 'LICENSE', 'THIRD-PARTY-LICENCES.md']) {
      if (!(platform.files ?? []).includes(file)) {
        problems.push(`${where} does not ship ${file}`);
      }
    }
    if (platform.version !== main.version) {
      problems.push(`${platform.name} is at ${platform.version}, not ${main.version}`);
    }
    if (platform.engines?.node !== main.engines?.node) {
      problems.push(`${platform.name} needs Node.js ${String(platform.engines?.node)}`);
    }
    if (platform.repository?.url !== repository || platform.repository?.directory !== where) {
      problems.push(`${platform.name} does not name the repository and ${where} in it`);
    }
  }
  if (names.size !== folders.length) {
    problems.push('two platform packages have one name');
  }
  const optional = main.optionalDependencies;
  if (optional === undefined && final) {
    problems.push('the optional dependencies do not list the platform packages');
  }
  if (optional !== undefined) {
    const listed = Object.entries(optional).sort().join();
    if (listed !== [...names].sort().join()) {
      problems.push(
        'the optional dependencies are not exactly the platform packages at their version',
      );
    }
  }
  return problems;
}

/** Returns what keeps `tag` from being released from `root`. */
function tagProblems(root: string, tag: string): string[] {
  const { version, underneath } = read(join(root, 'package.json'));
  const problems: string[] = [];
  if (tag !== `v${version}`) {
    problems.push(`the tag ${tag} is not v${version}, the package's version`);
  }
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  return [...problems, ...changelogProblems(changelog, version, underneath?.core ?? '')];
}

/**
 * Returns what keeps the entry for `version` in `changelog` from being
 * released: there must be one entry, dated, whose first line is exactly
 * "Built on Underneath `core`.", so every release says which core it
 * ships, and no other line of it names another.
 */
export function changelogProblems(changelog: string, version: string, core: string): string[] {
  const problems: string[] = [];
  const heading = `## [${version}]`;
  const lines = changelog.split('\n');
  // A bare heading counts as an entry too, so the notes, which take the
  // first heading of the version, are always the entry checked here.
  const entries = lines.filter((line) => line === heading || line.startsWith(`${heading} `));
  const date = /^## \[[^\]]+\] - (\d{4})-(\d{2})-(\d{2})$/.exec(entries[0] ?? '');
  if (entries.length === 0) {
    return [`CHANGELOG.md has no entry for ${version}`];
  }
  if (entries.length > 1) {
    return [`CHANGELOG.md has ${String(entries.length)} entries for ${version}`];
  }
  if (date === null || !realDate(Number(date[1]), Number(date[2]), Number(date[3]))) {
    problems.push(`the CHANGELOG.md entry for ${version} is not dated: ${entries[0] ?? ''}`);
  }
  // The entry's text is the release's notes (scripts/release-notes.ts).
  const start = lines.indexOf(entries[0] ?? '');
  const end = lines.findIndex((line, at) => at > start && /^## |^\[[^\]]+\]: /.test(line));
  const text = lines
    .slice(start + 1, end < 0 ? undefined : end)
    .filter((line) => line.trim() !== '');
  const expected = `Built on Underneath ${core}.`;
  if (text.length === 0) {
    problems.push(`the CHANGELOG.md entry for ${version} is empty`);
  } else if (!/^\d+\.\d+\.\d+$/.test(core)) {
    problems.push(`package.json names no exact version of Underneath under underneath.core`);
  } else if (text[0] !== expected) {
    problems.push(`the CHANGELOG.md entry for ${version} does not open with "${expected}"`);
  } else if (text.slice(1).some((line) => line.includes('Built on Underneath'))) {
    problems.push(`the CHANGELOG.md entry for ${version} names the core twice`);
  }
  return problems;
}

/** A pack, by its file name, and the manifest inside it. */
export interface Pack {
  name: string;
  manifest: Manifest;
}

/**
 * Returns what keeps `packs` from being released as `tag`: each is of the
 * tag's version; one is the root package, which names platform packages
 * as its optional dependencies at exactly that version; and the others
 * are those platform packages, each once, and nothing else.
 */
export function packsProblems(tag: string, manifests: readonly Pack[]): string[] {
  const version = tag.replace(/^v/, '');
  const problems: string[] = [];
  for (const { name, manifest } of manifests) {
    if (manifest.version !== version) {
      problems.push(`${name} is version ${manifest.version}, not ${version}`);
    }
  }
  const roots = manifests.filter(({ manifest }) => manifest.name === 'underneath');
  if (roots.length !== 1) {
    problems.push(`${String(roots.length)} packs of underneath, where one is needed`);
    return problems;
  }
  const optional = roots[0]?.manifest.optionalDependencies ?? {};
  const platforms = manifests.filter(({ manifest }) => manifest.name !== 'underneath');
  const packed = new Set(platforms.map(({ manifest }) => manifest.name));
  for (const [name, wanted] of Object.entries(optional)) {
    if (wanted !== version) {
      problems.push(`underneath requires ${name}@${wanted}, not ${version}`);
    }
    if (!packed.has(name)) {
      problems.push(`no pack of ${name}`);
    }
  }
  if (Object.keys(optional).length === 0) {
    problems.push('underneath names no platform package');
  }
  for (const { name, manifest } of platforms) {
    if (!(manifest.name in optional)) {
      problems.push(`${name} is no platform package underneath names`);
    }
  }
  if (packed.size !== platforms.length) {
    problems.push('a platform package is packed twice');
  }
  return problems;
}

/** The packs in `folder`, each with the manifest inside it. */
function packsIn(folder: string): Pack[] {
  return readdirSync(folder)
    .filter((name) => name.endsWith('.tgz'))
    .map((name) => ({ name, manifest: packedManifest(join(folder, name)) }));
}

/** The manifest inside a pack. */
function packedManifest(pack: string): Manifest {
  return JSON.parse(
    execFileSync('tar', ['-xOzf', pack, 'package/package.json'], { encoding: 'utf8' }),
  ) as Manifest;
}

/** Whether a year, month and day name a day of the calendar. */
function realDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(import.meta.dirname, '..');
  const mode = process.argv[2];
  const final = mode === '--final';
  const packs = mode === '--packs';
  const tag = process.argv[final || packs ? 3 : 2] ?? '';
  const problems = packs
    ? [...tagProblems(root, tag), ...packsProblems(tag, packsIn(process.argv[4] ?? '.'))]
    : [...tagProblems(root, tag), ...manifestProblems(root, final)];
  if (problems.length > 0) {
    console.error(`The tag cannot be released:\n  ${problems.join('\n  ')}`);
    process.exitCode = 1;
  }
}
