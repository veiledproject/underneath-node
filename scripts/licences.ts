// Writes the licences of every crate the addon is built from, for one target,
// as the release puts them in that target's platform package. It follows the
// addon's normal dependencies only, and leaves out procedural macros and what
// they depend on: neither's code is in the binary. Each crate's own licence
// and notice files are copied, the file its manifest names and those in a
// licence folder among them, and a text that several crates share is
// written once, with the list of those crates. A crate that ships no text
// is listed under the licence it states, and the script fails unless that
// licence's text is among those written, so the file never claims a text
// it lacks. Such a crate whose licence asks for its copyright notice, which
// only Apache-2.0 among the licences here does not, needs its notice in
// native/notices/, which is written with it.
//
//     node scripts/licences.ts <platform> <file>
//
// <platform> is a folder of npm/, such as linux-x64-gnu.

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

interface Package {
  id: string;
  name: string;
  version: string;
  license: string | null;
  license_file: string | null;
  repository: string | null;
  manifest_path: string;
  targets: { kind: string[] }[];
}

interface Node {
  id: string;
  deps: { pkg: string; dep_kinds: { kind: string | null; target: string | null }[] }[];
}

interface Metadata {
  packages: Package[];
  resolve: { root: string; nodes: Node[] };
}

// The Rust target each platform package's addon is built for.
const TARGETS: Readonly<Record<string, string>> = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-x64-gnu': 'x86_64-unknown-linux-gnu',
  'linux-arm64-gnu': 'aarch64-unknown-linux-gnu',
  'linux-x64-musl': 'x86_64-unknown-linux-musl',
  'linux-arm64-musl': 'aarch64-unknown-linux-musl',
  'linux-arm-gnueabihf': 'armv7-unknown-linux-gnueabihf',
  'linux-ppc64-gnu': 'powerpc64le-unknown-linux-gnu',
  'linux-s390x-gnu': 's390x-unknown-linux-gnu',
  'win32-x64-msvc': 'x86_64-pc-windows-msvc',
  'win32-arm64-msvc': 'aarch64-pc-windows-msvc',
};

const [platform, output] = process.argv.slice(2);
const target = platform === undefined ? undefined : TARGETS[platform];
if (target === undefined || output === undefined) {
  console.error('usage: node scripts/licences.ts <platform> <file>, for a platform of npm/');
  process.exit(2);
}

const metadata = JSON.parse(
  execFileSync(
    'cargo',
    ['metadata', '--format-version', '1', '--locked', '--filter-platform', target],
    { cwd: join(import.meta.dirname, '..', 'native'), encoding: 'utf8', maxBuffer: 64 << 20 },
  ),
) as Metadata;

const packages = new Map(metadata.packages.map((found) => [found.id, found]));
const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));

// Every crate reached from the addon through normal dependencies.
const reached = new Set<string>();
const pending = [metadata.resolve.root];
while (pending.length > 0) {
  const id = pending.pop();
  if (id === undefined || reached.has(id)) {
    continue;
  }
  if (packages.get(id)?.targets.some((made) => made.kind.includes('proc-macro')) === true) {
    continue;
  }
  reached.add(id);
  for (const dep of nodes.get(id)?.deps ?? []) {
    if (dep.dep_kinds.some((kind) => kind.kind === null)) {
      pending.push(dep.pkg);
    }
  }
}
reached.delete(metadata.resolve.root);

/**
 * Returns the licence and notice files a crate ships, by name: the file its
 * manifest names, and each file whose name says it is one, or that is in a
 * folder whose name does.
 */
function licenceFiles(found: Package): [string, string][] {
  const folder = dirname(found.manifest_path);
  const named = /^(licen[cs]e|copying|notice|copyright)/i;
  const files = new Set<string>();
  if (found.license_file !== null) {
    files.add(found.license_file);
  }
  for (const name of readdirSync(folder).filter((entry) => named.test(entry))) {
    if (statSync(join(folder, name)).isDirectory()) {
      for (const inner of readdirSync(join(folder, name))) {
        files.add(join(name, inner));
      }
    } else {
      files.add(name);
    }
  }
  return [...files]
    .filter((name) => statSync(join(folder, name)).isFile())
    .sort()
    .map((name) => [name, readFileSync(join(folder, name), 'utf8').trim()]);
}

/** What the text of each licence a crate may state without a file of its own begins or says. */
const FINGERPRINTS: Readonly<Record<string, RegExp>> = {
  MIT: /Permission is hereby granted, free of charge/,
  'Apache-2.0': /Apache License\s+Version 2\.0/,
  Zlib: /This software is provided 'as-is', without any express or implied/,
  'BSD-3-Clause': /Redistribution and use in source and binary forms/,
  ISC: /Permission to use, copy, modify, and\/or distribute this software/,
  'Unicode-3.0': /UNICODE LICENSE V3/,
};

/** Whether the text of a licence `expression` allows is among `texts`: one alternative's every licence. */
function covered(expression: string, texts: readonly string[]): boolean {
  return expression
    .replace(/[()]/g, ' ')
    .split(/\s+OR\s+/)
    .some((alternative) =>
      alternative
        .split(/\s+(?:AND|WITH)\s+/)
        .map((id) => id.trim())
        .every((id) => {
          const fingerprint = FINGERPRINTS[id];
          return fingerprint !== undefined && texts.some((text) => fingerprint.test(text));
        }),
    );
}

const crates = [...reached]
  .map((id) => packages.get(id))
  .filter((found): found is Package => found !== undefined)
  .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

// Each distinct text, with the crates that ship it.
const texts = new Map<string, string[]>();
const bare: Package[] = [];
const named = (found: Package): string =>
  `${found.name} ${found.version} (${found.license ?? 'licence not stated'})`;
for (const found of crates) {
  const files = licenceFiles(found);
  if (files.length === 0) {
    bare.push(found);
  }
  for (const [, text] of files) {
    texts.set(text, [...(texts.get(text) ?? []), named(found)]);
  }
}
// A crate's own notice, kept in native/notices/ for crates that ship none.
const notices = join(import.meta.dirname, '..', 'native', 'notices');
const notice = (found: Package): string | undefined => {
  try {
    return readFileSync(join(notices, `${found.name}.txt`), 'utf8').trimEnd();
  } catch {
    return undefined;
  }
};
// Whether the crate may be taken under Apache-2.0 alone, which asks for no
// copyright line of the crate's own.
const apacheAlone = (expression: string): boolean =>
  expression
    .replace(/[()]/g, ' ')
    .split(/\s+OR\s+/)
    .some((alternative) => alternative.trim() === 'Apache-2.0');
const noticed = bare.filter((found) => notice(found) !== undefined);
const unnoticed = bare.filter(
  (found) => notice(found) === undefined && !apacheAlone(found.license ?? ''),
);
if (unnoticed.length > 0) {
  console.error(
    `These crates ship no licence file, and their licence asks for a copyright notice that native/notices/ does not hold:\n${unnoticed
      .map((found) => `  ${named(found)}`)
      .join('\n')}`,
  );
  process.exit(1);
}
const uncovered = bare.filter(
  (found) => notice(found) === undefined && !covered(found.license ?? '', [...texts.keys()]),
);
if (uncovered.length > 0) {
  console.error(
    `These crates ship no licence text, and the text of the licence they state is not among those of the other crates:\n${uncovered
      .map((found) => `  ${named(found)}`)
      .join('\n')}`,
  );
  process.exit(1);
}
const sections = [...texts].map(
  ([text, holders]) =>
    `## ${holders.length === 1 ? (holders[0] ?? '') : `${String(holders.length)} crates`}\n\n${
      holders.length === 1 ? '' : `${holders.map((holder) => `- ${holder}`).join('\n')}\n\n`
    }\`\`\`text\n${text}\n\`\`\`\n`,
);
for (const found of noticed) {
  sections.push(`## ${named(found)}\n\n\`\`\`text\n${notice(found) ?? ''}\n\`\`\`\n`);
}
const listed = bare.filter((found) => !noticed.includes(found));
if (listed.length > 0) {
  sections.push(
    `## Crates with no licence file\n\nThese crates ship no licence file of their own; each is under the licence it names, whose text is among those above.\n\n${listed.map((found) => `- ${named(found)}`).join('\n')}\n`,
  );
}

writeFileSync(
  output,
  `# Licences of the addon's crates\n\nThe native addon in this package, for ${target}, is built from these ${String(crates.length)} crates, each under its own licence, as each states it.\n\n${sections.join('\n')}`,
);
console.log(`${output}: ${String(crates.length)} crates`);
