// Checks the skill the package ships for coding agents, and the documents
// it sends them to: the skill's form, as https://agentskills.io/specification
// gives it; its links into this repository, which are whole addresses on
// GitHub, since installers copy the skill out of the package; the error codes
// it names; and that npm packs the skill, the guide and the examples, with
// every file that they link to. The doctests run its code.
//
//     npm run skill

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

const root = join(import.meta.dirname, '..');
const name = 'underneath';
const path = `skills/${name}/SKILL.md`;
const github = 'https://github.com/veiledproject/underneath-node/blob/main/';

const read = (file: string): string =>
  readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n');
const withoutCode = (markdown: string): string => markdown.replaceAll(/^```[\s\S]*?^```$/gm, '');

/** Returns the anchors GitHub gives the headings of a Markdown text. */
function anchors(markdown: string): Set<string> {
  return new Set(
    [...withoutCode(markdown).matchAll(/^#+ +(.+)$/gm)].map((heading) =>
      (heading[1] ?? '')
        .trim()
        .toLowerCase()
        .replaceAll(/[^\p{L}\p{N} _-]/gu, '')
        .replaceAll(' ', '-'),
    ),
  );
}

/** Returns the targets of the links of a Markdown text. */
function links(markdown: string): string[] {
  return [...withoutCode(markdown).matchAll(/\]\(([^)\s]+)\)/g)].map((link) => link[1] ?? '');
}

const problems: string[] = [];
const skill = read(path);

const parts = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(skill);
const front = parts?.[1] ?? '';
const field = (key: string): string =>
  new RegExp(`^${key}: (.+)$`, 'm').exec(front)?.[1]?.trim() ?? '';
const description = field('description');
if (field('name') !== name) {
  problems.push(`${path}: the name must be its folder's, ${name}`);
}
if (description === '' || description.length > 1024) {
  problems.push(`${path}: the description must have 1 to 1024 characters`);
}
// Unquoted YAML ends a value at " #" and refuses ": " in it.
if (description.includes(': ') || description.includes(' #')) {
  problems.push(`${path}: the description holds ": " or " #", which YAML reads as its own`);
}
if ((parts?.[2] ?? '').split('\n').length >= 500) {
  problems.push(`${path}: the body must have fewer than 500 lines`);
}

let local = 0;
for (const link of links(skill)) {
  if (!link.startsWith('https://')) {
    problems.push(`${path}: ${link} is not a whole address`);
  } else if (link.startsWith(github)) {
    local += 1;
    const [file = '', anchor] = link.slice(github.length).split('#');
    if (!existsSync(join(root, file))) {
      problems.push(`${path}: ${link} leads to no file`);
    } else if (anchor !== undefined && !anchors(read(file)).has(anchor)) {
      problems.push(`${path}: ${link} leads to no heading`);
    }
  }
}
if (local === 0) {
  problems.push(`${path}: no link leads into the repository`);
}

const errors = read('docs/errors.md');
for (const [code] of skill.matchAll(/\b(?:ERR|UND_ERR)_[A-Z_]+\b/g)) {
  if (!errors.includes(`\`${code}\``)) {
    problems.push(`${path}: docs/errors.md does not know ${code}`);
  }
}

// npm names itself in the environment of the scripts it runs.
const npm = process.env['npm_execpath'];
if (npm === undefined) {
  throw new Error('run this with npm run skill');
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
const files = new Set((pack?.files ?? []).map((file) => file.path));
for (const file of [path, 'README.md', 'docs/README.md', 'examples/fetch.ts']) {
  if (!files.has(file)) {
    problems.push(`npm does not pack ${file}`);
  }
}
for (const file of files) {
  if (!/^(?:docs\/|examples\/README\.md$)/.test(file)) continue;
  for (const link of links(read(file))) {
    if (/^(?:https?:|#)/.test(link)) continue;
    const target = posix.join(posix.dirname(file), link.split('#')[0] ?? '');
    if (!files.has(target)) {
      problems.push(`${file}: ${link} is not in the package`);
    }
  }
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`${path} has its form, its links lead somewhere, and npm packs it`);
