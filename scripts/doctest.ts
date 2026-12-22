// Doctests: every `@example` in the source, every TypeScript block in the
// README, the guide and the skill, and every program in examples/ is typechecked
// against the built package, then run against an in-memory world, so an example that no longer compiles or runs
// fails the check, as a broken doctest does in Rust.
//
// A block whose fence reads ```ts no-run is typechecked but not run: one that
// only shows a shape, or needs what the world lacks, such as a folder of
// keys. The output lists each one. An example runs until its top-level code
// has finished and half a second more, so a callback that comes later, or
// never, goes unchecked; an example that must see its result awaits it.
// A folder that cannot be read, an `@example` with no TypeScript block, or
// a source with no examples at all fails the run, rather than leaving
// examples out. Run it after `npm run build`:
//
//     node scripts/doctest.ts [filter]

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, relative, sep } from 'node:path';

const root = join(import.meta.dirname, '..');
const work = join(root, '.doctest');
const filter = process.argv[2];

/** One example: where it is, its code, and whether it runs. */
interface Example {
  source: string;
  line: number;
  code: string;
  runs: boolean;
  args?: readonly string[];
}

// The arguments an example of examples/ runs with, where it needs some. The
// world answers every valid onion address too.
const ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  'examples/onion-client.ts': [
    'aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion:7000',
  ],
};

/** Returns the files of `dir` whose names end in `ending`, searched to any depth; there must be some. */
function filesIn(dir: string, ending: string): string[] {
  const found = readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(ending))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  if (found.length === 0) {
    throw new Error(`${relative(root, dir)} has no ${ending} files`);
  }
  return found;
}

/** Returns the TypeScript blocks of a Markdown text. */
function markdownExamples(source: string, text: string): Example[] {
  const found: Example[] = [];
  const lines = text.split('\n');
  for (let at = 0; at < lines.length; at += 1) {
    const fence = /^```(?:ts|typescript)(.*)$/.exec(lines[at] ?? '');
    if (fence === null) {
      continue;
    }
    const start = at;
    const body: string[] = [];
    for (at += 1; at < lines.length && lines[at] !== '```'; at += 1) {
      body.push(lines[at] ?? '');
    }
    found.push({
      source,
      line: start + 1,
      code: body.join('\n'),
      runs: !(fence[1] ?? '').includes('no-run'),
    });
  }
  return found;
}

/** Returns the `@example` blocks of the doc comments of a source file. */
function commentExamples(source: string, text: string): Example[] {
  const found: Example[] = [];
  const lines = text.split('\n');
  for (let at = 0; at < lines.length; at += 1) {
    if (!/^\s*\* @example\s*$/.test(lines[at] ?? '')) {
      continue;
    }
    const fence = /^\s*\* ```(?:ts|typescript)(.*)$/.exec(lines[at + 1] ?? '');
    if (fence === null) {
      throw new Error(`${source}:${String(at + 1)}: an @example with no TypeScript block after it`);
    }
    at += 1;
    const start = at;
    const body: string[] = [];
    for (at += 1; at < lines.length && !/^\s*\* ```\s*$/.test(lines[at] ?? ''); at += 1) {
      body.push((lines[at] ?? '').replace(/^\s*\*( |$)/, ''));
    }
    found.push({
      source,
      line: start + 1,
      code: body.join('\n'),
      runs: !(fence[1] ?? '').includes('no-run'),
    });
  }
  return found;
}

const fromComments = filesIn(join(root, 'src'), '.ts').flatMap((file) =>
  commentExamples(sourceOf(file), readFileSync(file, 'utf8')),
);
const fromGuide = [
  join(root, 'README.md'),
  ...filesIn(join(root, 'docs'), '.md'),
  ...filesIn(join(root, 'skills'), '.md'),
].flatMap((file) => markdownExamples(sourceOf(file), readFileSync(file, 'utf8')));
if (fromComments.length === 0 || fromGuide.length === 0) {
  throw new Error('no examples were found in the source or the guide');
}
/** Returns where `file` is, relative to the package, with `/` on every system. */
function sourceOf(file: string): string {
  return relative(root, file).split(sep).join('/');
}

const examples: Example[] = [
  ...fromComments,
  ...fromGuide,
  ...filesIn(join(root, 'examples'), '.ts').map((file) => {
    const source = sourceOf(file);
    const args = ARGUMENTS[source];
    return {
      source,
      // The scratch file's first line names the source, so its second is
      // the file's first.
      line: 0,
      code: readFileSync(file, 'utf8'),
      runs: true,
      ...(args === undefined ? {} : { args }),
    };
  }),
].filter(
  (example) => filter === undefined || `${example.source}:${String(example.line)}`.includes(filter),
);

rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const named = examples.map((example, index) => {
  const name = `example-${String(index).padStart(3, '0')}`;
  // An example with no import or export is a script; one line makes it a
  // module, so that it may use top-level await.
  const module = /^\s*(import|export)\s/m.test(example.code) ? '' : '\nexport {};\n';
  writeFileSync(
    join(work, `${name}.ts`),
    `// ${example.source}:${String(example.line)}\n${example.code}\n${module}`,
  );
  // The runner imports the example, which finishes once its top-level code
  // has, then gives its callbacks a moment and ends the process, so that an
  // example that serves stays an example that runs.
  writeFileSync(
    join(work, `${name}.run.ts`),
    `import './${name}.ts';\nsetTimeout(() => {\n  process.exit();\n}, 500);\n`,
  );
  return { ...example, name };
});
// The examples are compiled as an application compiles: with `skipLibCheck`,
// so that the declarations of a library an example uses, such as a web
// framework's, which may name globals of a later Node.js than the oldest this
// package supports, are not checked. The package's own declarations are
// checked by its typecheck and by "Are the types wrong".
writeFileSync(
  join(work, 'tsconfig.json'),
  JSON.stringify({
    extends: '../tsconfig.json',
    compilerOptions: {
      isolatedDeclarations: false,
      declaration: false,
      rootDir: '.',
      skipLibCheck: true,
    },
    include: ['*.ts'],
  }),
);

const tsc = spawnSync(
  process.execPath,
  [join(root, 'node_modules/typescript/bin/tsc'), '-p', work],
  {
    encoding: 'utf8',
  },
);
if (tsc.status !== 0) {
  // Name each failing example by where it is written, not by its scratch file.
  const output = tsc.stdout.replace(
    /(?:\.doctest\/)?(example-\d{3})\.ts\((\d+),(\d+)\)/g,
    (_, name: string, line: string, column: string) => {
      const example = named.find((candidate) => candidate.name === name);
      return example === undefined
        ? `${name}(${line},${column})`
        : `${example.source}:${String(example.line + Number(line) - 1)}:${column}`;
    },
  );
  process.stderr.write(`The examples do not typecheck:\n${output}`);
  process.exit(1);
}

/** Runs one example, and resolves with its output if it fails. */
function run(example: (typeof named)[number]): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        join(root, 'scripts/doctest-world.ts'),
        join(work, `${example.name}.run.ts`),
        ...(example.args ?? []),
      ],
      { cwd: work, env: { ...process.env, NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const timer = setTimeout(() => {
      output += '\n(still running after 30 s)';
      child.kill();
    }, 30_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? undefined : output);
    });
  });
}

const runnable = named.filter((example) => example.runs);
const failures: string[] = [];
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(availableParallelism(), 8) }, async () => {
    while (next < runnable.length) {
      const example = runnable[next];
      next += 1;
      if (example === undefined) {
        break;
      }
      const failed = await run(example);
      if (failed !== undefined) {
        failures.push(`${example.source}:${String(example.line)}\n${failed.trim()}\n`);
      }
    }
  }),
);
rmSync(work, { recursive: true, force: true });
if (failures.length > 0) {
  process.stderr.write(`${String(failures.length)} examples failed:\n\n${failures.join('\n')}`);
  process.exit(1);
}
const typechecked = named.filter((example) => !example.runs);
process.stdout.write(
  `${String(named.length)} examples typecheck, and ${String(runnable.length)} run. ` +
    `Typechecked only (no-run):\n${typechecked
      .map((example) => `  ${example.source}:${String(example.line)}\n`)
      .join('')}`,
);
