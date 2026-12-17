// Prints the CHANGELOG.md entry of a version, without its heading, as the
// notes of its GitHub release; with --title, the release's title, which
// names the version of Underneath the addon is built on.
//
//     node scripts/release-notes.ts vX.Y.Z
//     node scripts/release-notes.ts --title vX.Y.Z

import { readFileSync } from 'node:fs';

const title = process.argv[2] === '--title';
const version = (process.argv[title ? 3 : 2] ?? '').replace(/^v/, '');
if (title) {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as {
    version: string;
    underneath: { core: string };
  };
  if (version !== manifest.version) {
    console.error(`${version || 'that version'} is not the package's version, ${manifest.version}`);
    process.exit(1);
  }
  console.log(`v${version}, built on Underneath ${manifest.underneath.core}`);
  process.exit(0);
}
const lines = readFileSync('CHANGELOG.md', 'utf8').split('\n');
const start = lines.findIndex(
  (line) => line === `## [${version}]` || line.startsWith(`## [${version}] `),
);
if (version === '' || start < 0) {
  console.error(`CHANGELOG.md has no entry for ${version || 'that version'}`);
  process.exit(1);
}
const end = lines.findIndex((line, at) => at > start && /^## |^\[[^\]]+\]: /.test(line));
console.log(
  lines
    .slice(start + 1, end < 0 ? undefined : end)
    .join('\n')
    .trim(),
);
