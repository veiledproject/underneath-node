// Checks api/coverage.json against the interface the core publishes: the
// interface.json of the core crate of exactly the version the addon is built
// on, found through Cargo's metadata.
//
// The file accounts for each group of the core that is not Rust's own, as
// offered, omitted or planned, and for each item of a group that is offered
// or planned, by its path, with a decision and the digest of the item that a
// person reviewed. The check fails on:
//
// - an interface format it does not know;
// - an item of the interface in a group it does not declare, or a path it
//   gives twice;
// - a group with no entry, or an entry for a group the core no longer has;
// - an item of an offered or planned group with no entry: the core added it;
// - an entry for an item the core no longer has: the core removed it;
// - an entry whose digest is not the item's: the core changed it;
// - an entry that is not exactly one decision with something said, or one
//   for an item whose group is omitted or Rust's own, which needs none.
//
// It reports planned entries without failing.
//
//     node scripts/coverage.ts [interface.json]
//     node scripts/coverage.ts [interface.json] --accept <item path>...
//
// The interface.json is the one in the core package Cargo downloaded; a core
// package without one fails the check. A path given checks against that file
// instead, such as one from the core's development.
//
// `--accept` writes the current digest into the entries of the items named,
// once a person has decided each one and written the decision in its entry.
// It refuses an item with no entry or an entry with no decision, and there
// is no way to accept every item at once: each digest stands for a review.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** An item of the core's interface.json, as far as this check reads it. */
export interface InterfaceItem {
  path: string;
  group: string;
  digest: string;
}

/** The core's interface.json, as far as this check reads it. */
export interface Interface {
  format: number;
  groups: { id: string; rust_only: boolean }[];
  items: InterfaceItem[];
}

/** How api/coverage.json accounts for one group of the core. */
export interface GroupEntry {
  /** What the package offers of the group. */
  offered?: string[];
  /** Why the package leaves the group out. */
  omitted?: string;
  /** What the package will offer of the group. */
  planned?: string;
}

/** How api/coverage.json accounts for one item of the core. */
export interface ItemEntry {
  /** The package's member that covers the item. */
  offered?: string;
  /** Why the package leaves the item out. */
  omitted?: string;
  /** What the package would need to cover the item. */
  planned?: string;
  /** The item's digest when its decision was last reviewed. */
  digest?: string;
}

/** api/coverage.json. */
export interface Coverage {
  format: number;
  core?: string;
  groups: Record<string, GroupEntry>;
  items?: Record<string, ItemEntry>;
}

const DECISIONS = ['offered', 'omitted', 'planned'] as const;

/** The form of an item's digest. */
const DIGEST = /^[0-9a-f]{16}$/;

/** Whether `text` is a string that says something. */
function said(text: unknown): boolean {
  return typeof text === 'string' && text.trim() !== '';
}

/** Returns what is wrong with the decision of an entry, or `undefined`. */
function decisionProblem(entry: GroupEntry | ItemEntry, group: boolean): string | undefined {
  const made = DECISIONS.filter((decision) => entry[decision] !== undefined);
  if (made.length !== 1) {
    return 'must be exactly one of offered, omitted or planned';
  }
  const value: unknown = entry[made[0] ?? 'offered'];
  const ok =
    group && made[0] === 'offered'
      ? Array.isArray(value) && value.length > 0 && value.every(said)
      : said(value);
  return ok ? undefined : 'says nothing';
}

/**
 * Returns the value of `record`'s own property `key`, or `undefined`: a
 * path such as `constructor` must not find what every object inherits.
 */
function own<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Returns the ids of the core's groups that are not Rust's own. */
function bindingGroups(published: Interface): Set<string> {
  return new Set(published.groups.filter((group) => !group.rust_only).map((group) => group.id));
}

/** Whether an item of `group` needs an entry: its group is offered or planned. */
function needsEntry(coverage: Coverage, groups: Set<string>, group: string): boolean {
  const entry = own(coverage.groups, group);
  return groups.has(group) && entry !== undefined && entry.omitted === undefined;
}

/** Returns what keeps `coverage` from accounting for `published`, the core's interface. */
export function coverageProblems(published: Interface, coverage: Coverage): string[] {
  if (published.format !== 1) {
    return [`the interface has format ${String(published.format)}, which this check does not know`];
  }
  const problems: string[] = [];
  const declared = new Set(published.groups.map((group) => group.id));
  const seen = new Set<string>();
  for (const item of published.items) {
    if (!declared.has(item.group)) {
      problems.push(
        `the interface puts ${item.path} in ${item.group}, a group it does not declare`,
      );
    }
    if (seen.has(item.path)) {
      problems.push(`the interface gives the item ${item.path} more than once`);
    }
    seen.add(item.path);
  }
  if (coverage.format !== 1) {
    problems.push(
      `api/coverage.json has format ${String(coverage.format)}, which this check does not know`,
    );
  }
  const groups = bindingGroups(published);
  for (const id of groups) {
    const entry = own(coverage.groups, id);
    if (entry === undefined) {
      problems.push(`the core's group ${id} has no entry in api/coverage.json`);
      continue;
    }
    const problem = decisionProblem(entry, true);
    if (problem !== undefined) {
      problems.push(`the entry for the group ${id} ${problem}`);
    }
  }
  for (const id of Object.keys(coverage.groups)) {
    if (!groups.has(id)) {
      problems.push(
        `api/coverage.json has an entry for the group ${id}, which the core no longer has`,
      );
    }
  }

  const entries = coverage.items ?? {};
  const items = new Map(published.items.map((item) => [item.path, item]));
  for (const item of published.items) {
    if (needsEntry(coverage, groups, item.group) && own(entries, item.path) === undefined) {
      problems.push(
        `the core added ${item.path}, in ${item.group}: it has no entry in api/coverage.json`,
      );
    }
  }
  for (const [path, entry] of Object.entries(entries)) {
    const item = items.get(path);
    if (item === undefined) {
      problems.push(`the core removed ${path}: api/coverage.json still has an entry for it`);
      continue;
    }
    if (groups.has(item.group) && own(coverage.groups, item.group) === undefined) {
      // The group's own entry is missing, which is reported above.
      continue;
    }
    if (!needsEntry(coverage, groups, item.group)) {
      problems.push(
        `${path} needs no entry in api/coverage.json, since its group ${item.group} is ${
          groups.has(item.group) ? 'omitted' : "Rust's own"
        }`,
      );
      continue;
    }
    const problem = decisionProblem(entry, false);
    if (problem !== undefined) {
      problems.push(`the entry for ${path} ${problem}`);
    }
    if (entry.digest === undefined) {
      problems.push(`the entry for ${path} has no reviewed digest; see --accept`);
    } else if (!DIGEST.test(entry.digest)) {
      problems.push(`the entry for ${path} has a digest that is not 16 hexadecimal digits`);
    } else if (entry.digest !== item.digest) {
      problems.push(
        `the core changed ${path}: its digest is ${item.digest}, and api/coverage.json reviewed ${entry.digest}`,
      );
    }
  }
  return problems;
}

/** Returns a line for each planned group and item, as the check reports them. */
export function plannedLines(coverage: Coverage): string[] {
  const lines: string[] = [];
  for (const [id, entry] of Object.entries(coverage.groups)) {
    if (entry.planned !== undefined) {
      lines.push(`planned: the group ${id}: ${entry.planned}`);
    }
  }
  for (const [path, entry] of Object.entries(coverage.items ?? {})) {
    if (entry.planned !== undefined) {
      lines.push(`planned: ${path}: ${entry.planned}`);
    }
  }
  return lines;
}

/**
 * Returns `coverage` with the current digest of each item in `paths`
 * written into its entry, or throws if any of them cannot be accepted: an
 * item the core does not have, one that needs no entry, one with no entry,
 * or an entry whose decision is missing or says nothing. Nothing is written
 * unless every item can be.
 */
export function accept(published: Interface, coverage: Coverage, paths: string[]): Coverage {
  if (published.format !== 1) {
    throw new Error(
      `the interface has format ${String(published.format)}, which this check does not know`,
    );
  }
  if (paths.length === 0) {
    throw new Error('--accept needs the path of at least one item');
  }
  const groups = bindingGroups(published);
  const items = new Map(published.items.map((item) => [item.path, item]));
  const entries = { ...coverage.items };
  const refused: string[] = [];
  for (const path of paths) {
    const item = items.get(path);
    const entry = own(entries, path);
    if (item === undefined) {
      refused.push(`the core has no item ${path}`);
    } else if (!needsEntry(coverage, groups, item.group)) {
      refused.push(
        `${path} needs no entry, since its group ${item.group} is not offered or planned`,
      );
    } else if (entry === undefined) {
      refused.push(
        `${path} has no entry: write its decision in api/coverage.json, offered, omitted or planned, then accept it`,
      );
    } else {
      const problem = decisionProblem(entry, false);
      if (problem !== undefined) {
        refused.push(`the entry for ${path} ${problem}: decide it before accepting it`);
      } else {
        entries[path] = { ...entry, digest: item.digest };
      }
    }
  }
  if (refused.length > 0) {
    throw new Error(`nothing was accepted:\n  ${refused.join('\n  ')}`);
  }
  return { ...coverage, items: entries };
}

/** Returns the interface.json of the core the addon is built on. */
function coreInterface(root: string): string {
  const core = (
    JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      underneath: { core: string };
    }
  ).underneath.core;
  const metadata = JSON.parse(
    execFileSync('cargo', ['metadata', '--format-version', '1', '--locked'], {
      cwd: join(root, 'native'),
      encoding: 'utf8',
      maxBuffer: 64 << 20,
    }),
  ) as { packages: { name: string; version: string; manifest_path: string }[] };
  const crate = metadata.packages.find(
    (found) => found.name === 'underneath' && found.version === core,
  );
  if (crate === undefined) {
    throw new Error(`Cargo's metadata has no underneath ${core}, the core package.json names`);
  }
  const path = join(dirname(crate.manifest_path), 'interface.json');
  if (!existsSync(path)) {
    throw new Error(`underneath ${core} has no interface.json at ${path}`);
  }
  return path;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(import.meta.dirname, '..');
  const file = join(root, 'api', 'coverage.json');
  const args = process.argv.slice(2);
  const at = args.indexOf('--accept');
  const given = at < 0 ? args : args.slice(0, at);
  const accepting = at < 0 ? undefined : args.slice(at + 1);
  if (given.length > 1) {
    console.error('usage: node scripts/coverage.ts [interface.json] [--accept <item path>...]');
    process.exit(2);
  }
  const path = given[0] ?? coreInterface(root);
  const published = JSON.parse(readFileSync(path, 'utf8')) as Interface;
  let coverage = JSON.parse(readFileSync(file, 'utf8')) as Coverage;
  if (accepting !== undefined) {
    try {
      coverage = accept(published, coverage, accepting);
    } catch (error) {
      console.error((error as Error).message);
      process.exit(1);
    }
    const prettier = await import('prettier');
    const options = await prettier.resolveConfig(file);
    writeFileSync(
      file,
      await prettier.format(JSON.stringify(coverage, null, 2), { ...options, filepath: file }),
    );
    console.log(`accepted the current digest of ${accepting.join(', ')}`);
  }
  for (const line of plannedLines(coverage)) {
    console.log(line);
  }
  const problems = coverageProblems(published, coverage);
  if (problems.length > 0) {
    console.error(
      `api/coverage.json does not account for the core's interface:\n  ${problems.join('\n  ')}`,
    );
    process.exit(1);
  }
  const items = Object.keys(coverage.items ?? {}).length;
  console.log(
    `api/coverage.json accounts for the ${String(bindingGroups(published).size)} groups of the ` +
      `core's interface, and for the ${String(items)} items of those it offers or plans.`,
  );
}
