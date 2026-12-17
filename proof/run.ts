// Runs the proof's scenarios inside its container: each program under
// `strace`, in the scratch project where npm installed the package, then
// reads the record and fails on every sign that something left the machine
// outside Tor.
//
//     node proof/run.ts <project> <bootstrap relays> [name]
//
// `<project>` holds the package as npm installed it and the programs in
// `programs/`; `<bootstrap relays>` is a file of the relays the client may
// reach before it has a directory, one address a line, which Underneath
// gives. `proof/container.sh` prepares both. The list of relays is fetched
// here, outside every trace.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chosen, type Scenario } from './scenarios.ts';
import {
  BAIT,
  calls,
  type Call,
  leaks,
  leftBehind,
  NSCD,
  parseSocketAddress,
  relayAddresses,
  SHARED_MEMORY,
  TRACED,
  withoutItsStart,
  withoutNodesResolverSetup,
  withoutTorsUserLookup,
} from './trace.ts';

/**
 * The Onionoo query that lists every relay seen in the last week, with the
 * addresses of its onion router ports.
 */
const RELAYS = 'https://onionoo.torproject.org/details?type=relay&fields=or_addresses';

/** The most of Onionoo's answer that is read. */
const LONGEST_ANSWER = 256 * 1024 * 1024;

/**
 * How long a traced scenario may run before it is stopped and fails: longer
 * than any scenario's own patience, so a scenario that hangs ends with a
 * report of its own rather than with the job's time limit.
 */
const LONGEST_RUN = 20 * 60 * 1000;

/** The most of a scenario's output that is kept. */
const LONGEST_OUTPUT = 4 * 1024 * 1024;

/** One traced run of a scenario. */
interface Run {
  /** The exit code, or `null` if a signal ended it. */
  code: number | null;
  /** What it wrote to standard output and standard error. */
  said: string;
  calls: Call[];
  /**
   * What it left: paths under its home, relative to it, and the full paths
   * of new entries in the in-memory folder.
   */
  left: string[];
}

/** Returns the addresses of the Tor relays. */
async function relays(bootstrap: string): Promise<Set<string>> {
  const response = await fetch(RELAYS, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) {
    throw new Error(`fetching the list of Tor relays failed: ${String(response.status)}`);
  }
  const length = Number(response.headers.get('content-length') ?? 0);
  if (length > LONGEST_ANSWER) {
    throw new Error(`the list of Tor relays is too long: ${String(length)} bytes`);
  }
  const text = await response.text();
  if (text.length > LONGEST_ANSWER) {
    throw new Error(`the list of Tor relays is too long: ${String(text.length)} bytes`);
  }
  const found = relayAddresses(text);
  if (found.size <= 1000) {
    throw new Error(`only ${String(found.size)} relays listed`);
  }
  let fallbacks = 0;
  for (const line of readFileSync(bootstrap, 'utf8').split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    const address = parseSocketAddress(line.trim());
    if (address === undefined) {
      throw new Error(`not an address in the bootstrap relays: ${line}`);
    }
    found.add(address);
    fallbacks += 1;
  }
  if (fallbacks === 0) {
    throw new Error('no bootstrap relays listed');
  }
  return found;
}

/**
 * Collects every file and folder under `dir`, relative to it, folders ending
 * in `/`. A folder it cannot read fails the run, since what is in it cannot
 * be known to be nothing.
 */
function allUnder(dir: string, from: string, found: string[]): void {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const name = `${from}${entry.name}`;
    // Links are listed as they are, not followed.
    if (entry.isDirectory()) {
      found.push(`${name}/`);
      allUnder(join(dir, entry.name), `${name}/`, found);
    } else {
      found.push(name);
    }
  }
}

/** Returns the names in the in-memory folder, none if the system has no such folder. */
function inSharedMemory(): Set<string> {
  try {
    return new Set(readdirSync(SHARED_MEMORY));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return new Set();
    }
    throw error;
  }
}

/**
 * Runs `scenario`'s program under `strace`, with its own home, cache and
 * temporary folders, and proxy settings that point nowhere, which nothing
 * may follow. Stops it once {@link LONGEST_RUN} has passed.
 */
async function traced(project: string, scenario: Scenario): Promise<Run> {
  const nscd = NSCD.find((socket) => existsSync(socket));
  if (nscd !== undefined) {
    throw new Error(`nscd runs here (${nscd}), and a lookup through it would not show`);
  }
  const dir = mkdtempSync(join(tmpdir(), `underneath-proof-${scenario.name}-`));
  const records = mkdtempSync(join(tmpdir(), 'underneath-proof-record-'));
  mkdirSync(join(dir, 'cache'));
  mkdirSync(join(dir, 'tmp'));
  const log = join(records, 'strace.log');
  const before = inSharedMemory();
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['SSH_AUTH_SOCK'];
  delete env['NODE_OPTIONS'];
  Object.assign(env, {
    HOME: dir,
    XDG_CACHE_HOME: join(dir, 'cache'),
    TMPDIR: join(dir, 'tmp'),
    NO_PROXY: '',
    no_proxy: '',
  });
  // Every spelling a library might read, each pointing nowhere.
  for (const [setting, scheme] of [
    ['http', 'http'],
    ['https', 'http'],
    ['all', 'socks5'],
  ] as const) {
    env[`${setting}_proxy`] = `${scheme}://${BAIT}`;
    env[`${setting}_proxy`.toUpperCase()] = `${scheme}://${BAIT}`;
  }
  const program = join(project, 'programs', `${scenario.name}.ts`);
  const child = spawn(
    'strace',
    ['-f', '-qq', '-e', TRACED, '-o', log, process.execPath, ...(scenario.options ?? []), program],
    // Its own process group, so that a run that is stopped is stopped
    // whole, the traced program with `strace`.
    { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  let said = '';
  const hear = (chunk: Buffer): void => {
    if (said.length < LONGEST_OUTPUT) {
      said += chunk.toString();
    }
  };
  child.stdout.on('data', hear);
  child.stderr.on('data', hear);
  const ended = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      resolve(code);
    });
  });
  // Set by the timer, which the compiler cannot follow into.
  const stopped = { yes: false };
  const timer = setTimeout(() => {
    stopped.yes = true;
    if (child.pid !== undefined) {
      process.kill(-child.pid, 'SIGKILL');
    }
  }, LONGEST_RUN);
  const code = await ended.finally(() => {
    clearTimeout(timer);
  });
  if (stopped.yes) {
    rmSync(dir, { recursive: true, force: true });
    rmSync(records, { recursive: true, force: true });
    throw new Error(
      `the scenario was still running after ${String(LONGEST_RUN / 60_000)} minutes, and was ` +
        `stopped; it said:\n${said}`,
    );
  }
  const record = readFileSync(log, 'utf8');
  rmSync(records, { recursive: true, force: true });
  const left: string[] = [];
  allUnder(dir, '', left);
  // The folders the run was given are not traces of it.
  const kept = left.filter((path) => path !== 'cache/' && path !== 'tmp/');
  const now = inSharedMemory();
  kept.push(
    ...[...now]
      .filter((name) => !before.has(name))
      .sort()
      .map((name) => `${SHARED_MEMORY}/${name}`),
  );
  rmSync(dir, { recursive: true, force: true });
  return { code, said, calls: calls(record), left: kept };
}

/**
 * Returns what is wrong with the traced run of `scenario`: that it failed,
 * did not reach a relay in `relays`, leaked beyond what it allows, or left
 * behind what it should not.
 */
function checked(scenario: Scenario, run: Run, relays: ReadonlySet<string>): string[] {
  if (run.code !== 0) {
    return [`the scenario failed with ${String(run.code)}`];
  }
  if (!run.said.includes(`proof: ${scenario.name} passed`)) {
    return ['the scenario did not run'];
  }
  for (const destination of scenario.allowed.throughTor ?? []) {
    if (relays.has(destination)) {
      return [
        `${destination}, which the scenario reaches through Tor, is a relay's address: a direct ` +
          "connection to it would pass for one of Tor's own",
      ];
    }
  }
  const after = withoutItsStart(run.calls, process.execPath);
  if (after === undefined) {
    return [
      `the record does not begin with the start of ${process.execPath}, so it is not read as ` +
        `it is written: ${JSON.stringify(run.calls[0])}`,
    ];
  }
  const wrong = leaks(
    withoutTorsUserLookup(withoutNodesResolverSetup(after)),
    relays,
    scenario.allowed,
  );
  wrong.push(...leftBehind(run.left, scenario.allowed));
  // A connection the system refused at once reached nothing.
  const reached = run.calls.some(
    (call) => call.kind === 'connect' && call.failed !== true && relays.has(call.to),
  );
  if (scenario.reaches !== false && !reached) {
    wrong.push('never reached a Tor relay');
  }
  if (scenario.reaches === false && reached) {
    wrong.push('reached a Tor relay, which it was not asked to');
  }
  return wrong;
}

const [project, bootstrap, only] = process.argv.slice(2);
if (project === undefined || bootstrap === undefined) {
  throw new Error('usage: node proof/run.ts <project> <bootstrap relays> [name]');
}
const scenarios = chosen(only);
const listed = await relays(bootstrap);
console.log(`==> ${String(listed.size)} relay addresses`);
let failed = 0;
for (const scenario of scenarios) {
  console.log(`==> ${scenario.name}: ${scenario.what}`);
  const started = Date.now();
  let wrong: string[];
  let said = '';
  try {
    const run = await traced(project, scenario);
    said = run.said;
    wrong = checked(scenario, run, listed);
  } catch (error) {
    wrong = [error instanceof Error ? error.message : String(error)];
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  const took = `${String(Math.floor(seconds / 60))}m${String(seconds % 60).padStart(2, '0')}s`;
  if (wrong.length === 0) {
    console.log(`    passed in ${took}`);
  } else {
    failed += 1;
    console.log(`    FAILED in ${took}:\n${wrong.join('\n')}\n--- it said:\n${said}`);
  }
}
if (failed > 0) {
  console.log(`==> ${String(failed)} of ${String(scenarios.length)} scenarios failed`);
  process.exitCode = 1;
} else {
  console.log(`==> every scenario passed: ${String(scenarios.length)}`);
}
