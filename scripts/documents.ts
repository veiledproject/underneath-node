// Checks the documents, with those in the package held to what npm packs:
// npm packs the skill for coding agents, the guide and the examples, and a
// document in the package links by a path only to what is in it too.
// checks/source/documents.py has the rest: links, headings, code blocks and
// the skill's form. The doctests run the code of the skill and the guide.
//
//     npm run documents

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

// npm names itself in the environment of the scripts it runs.
const npm = process.env['npm_execpath'];
if (npm === undefined) {
  throw new Error('run this with npm run documents');
}
const packed = spawnSync(
  process.execPath,
  [npm, 'pack', '--dry-run', '--json', '--ignore-scripts'],
  { cwd: root, encoding: 'utf8', timeout: 60_000 },
);
if (packed.status !== 0) {
  throw new Error(`npm pack failed:\n${packed.stderr}`);
}
const listing = JSON.parse(packed.stdout) as unknown;
// npm 12 gives an object by package name where earlier releases give a list.
const [pack] = Object.values(listing as Record<string, { files: { path: string }[] }>);
const files = (pack?.files ?? []).map((file) => file.path);
const missing = [
  'skills/underneath/SKILL.md',
  'README.md',
  'docs/README.md',
  'examples/fetch.ts',
].filter((file) => !files.includes(file));
for (const file of missing) {
  console.error(`npm does not pack ${file}`);
}
const checked = spawnSync('python3', ['checks/source/documents.py', '--packed', '-'], {
  cwd: root,
  input: files.join('\n'),
  stdio: ['pipe', 'inherit', 'inherit'],
});
if (checked.error !== undefined) {
  throw checked.error;
}
process.exitCode = missing.length > 0 ? 1 : (checked.status ?? 1);
