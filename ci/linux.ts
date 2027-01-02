// Builds the addon for a Linux platform and tests its package, in the images of
// this folder, the same way for each platform and on any machine with Docker:
//
//     npm run linux                            the platforms, with the Node.js each is tested on
//     npm run linux build <platform>           the addon, into dist/native
//     npm run linux test <platform> [line...]  the package in packs/, on each line of Node.js or those named
//     npm run linux image <platform> <line>    the image of one line, whose name is the last line printed
//     npm run linux emulators                  QEMU for the processors this machine does not have
//
// A platform is a folder here, named as its package is, and a line is a stage of
// the folder's Dockerfile, such as node26. `npm run pack:platform <platform>`
// makes the package from the addon, between `build` and `test`.
//
// The checkout is mounted read-only, with the node_modules of `npm ci`. A build
// keeps its output and Cargo's downloads in Docker volumes, or, where
// CARGO_TARGET_DIR names a folder, in that and in Cargo's own.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const checkout = `${root}:/src:ro`;

interface Platform {
  platform: string;
  target: string;
}

/** A line of Node.js that a platform is tested on: a stage of its Dockerfile. */
interface Line {
  stage: string;
  /** The system and processor that Docker runs it as, such as `linux/arm64`. */
  runs: string;
  image: string;
}

const platforms = (
  JSON.parse(readFileSync(join(import.meta.dirname, 'platforms.json'), 'utf8')) as Platform[]
).filter(({ platform }) => platform.startsWith('linux-'));

/** Returns the lines of Node.js that a platform's Dockerfile has, in its order. */
function linesOf(platform: string): Line[] {
  const text = readFileSync(join(import.meta.dirname, platform, 'Dockerfile'), 'utf8');
  return [...text.matchAll(/^FROM --platform=(\S+) (node:[^@\s]+)@\S+ AS (node\d+)$/gm)].map(
    ([, runs = '', image = '', stage = '']) => ({ stage, runs, image }),
  );
}

/** Runs `docker` with `args`, and fails where it does. */
function docker(...args: string[]): void {
  const { status, error } = spawnSync('docker', args, { stdio: 'inherit' });
  if (error !== undefined) {
    throw error;
  }
  if (status !== 0) {
    throw new Error(`docker ${args[0] ?? ''} failed`);
  }
}

/**
 * Builds a stage of a folder's Dockerfile, for the processor of this machine
 * unless `runs` names another, and returns the image's name.
 */
function image(folder: string, stage: string, runs?: string): string {
  const name = `underneath-node-${folder === 'base' ? stage : `${folder}-${stage}`}`;
  docker(
    ...['build', '--quiet', '--target', stage, '--tag', name],
    ...(runs === undefined ? [] : ['--platform', runs]),
    join(import.meta.dirname, folder),
  );
  return name;
}

/** Builds the addon of a platform into dist/native, as the release publishes it. */
function build({ platform, target }: Platform): void {
  const own = process.env['CARGO_TARGET_DIR'];
  const registry = join(process.env['CARGO_HOME'] ?? join(homedir(), '.cargo'), 'registry');
  const output = join(root, 'dist', 'native');
  mkdirSync(output, { recursive: true });
  if (own !== undefined) {
    mkdirSync(own, { recursive: true });
    mkdirSync(registry, { recursive: true });
  }
  // The package promises glibc 2.17, to which checks/release/linked.py holds
  // each addon. For ppc64le Zig's oldest is 2.19, which has one function more
  // that the addon names: Rust's standard library uses it where it is there, and
  // has its own way where it is not. Under another name it is never there, and
  // the addon needs no more than 2.17. musl has no versions.
  const ppc64 = platform === 'linux-ppc64-gnu';
  const exact = platform.endsWith('-musl') ? target : `${target}.${ppc64 ? '2.19' : '2.17'}`;
  const without =
    'CARGO_TARGET_POWERPC64LE_UNKNOWN_LINUX_GNU_RUSTFLAGS=' +
    '-Clink-arg=-Wl,--wrap=__cxa_thread_atexit_impl';
  // As whoever runs this, so that nothing of root's stays in the folders that
  // are mounted, where it could be neither changed nor removed.
  const user = process.getuid?.();
  docker(
    ...['run', '--rm', '--init', '--volume', `${root}:/work/src:ro`],
    ...['--volume', `${output}:/work/out`],
    ...(user === undefined ? [] : ['--user', `${String(user)}:${String(process.getgid?.())}`]),
    ...['--env', 'HOME=/tmp'],
    ...['--volume', `${own ?? 'underneath-node-build-target'}:/work/target`],
    ...[
      '--volume',
      `${own === undefined ? 'underneath-node-build-registry' : registry}:/usr/local/cargo/registry`,
    ],
    ...['--env', 'CARGO_TARGET_DIR=/work/target', ...(ppc64 ? ['--env', without] : [])],
    ...['--workdir', '/work/src', image('base', 'build')],
    ...['node_modules/.bin/napi', 'build', '--manifest-path', 'native/Cargo.toml', '--platform'],
    ...['--release', '--target', exact, '--cross-compile', '--output-dir', '/work/out', '--no-js'],
    // napi takes this path from the output folder.
    ...['--dts', '../target/napi.d.ts', '--', '--locked'],
  );
}

/** Returns the one package of a platform in packs/. */
function packOf(platform: string): string {
  const folder = join(root, 'packs');
  const packs = (existsSync(folder) ? readdirSync(folder) : []).filter((name) =>
    name.startsWith(`veiledproject-underneath-${platform}-`),
  );
  const [pack] = packs;
  if (pack === undefined || packs.length > 1) {
    throw new Error(
      `packs/ has ${String(packs.length)} packages for ${platform}, not one: ` +
        `run npm run linux build ${platform} and npm run pack:platform ${platform}`,
    );
  }
  return join(folder, pack);
}

/** Returns whether this machine's Docker emulates the processor of `runs`. */
function isEmulated(runs: string): boolean {
  const format = '{{.Server.Os}}/{{.Server.Arch}}';
  return (
    execFileSync('docker', ['version', '--format', format], { encoding: 'utf8' }).trim() !== runs
  );
}

/** Runs the package's tests with a platform's package, as npm installs it, on one line of Node.js. */
function test(platform: string, line: Line): void {
  const name = image(platform, line.stage, line.runs);
  console.log(`\n${platform} on ${line.image}`);
  const runs = ['run', '--rm', '--init', '--network', 'none', '--platform', line.runs];
  try {
    docker(...runs, name, 'node', '--version');
  } catch (cause) {
    throw new Error(
      `Docker did not start ${line.runs}. If its message says "exec format error", ` +
        'npm run linux emulators adds what this machine lacks',
      { cause },
    );
  }
  // Where npm installs the package: a folder of the container's own, over the
  // checkout's, which holds the addon of this machine.
  const installed = 'node_modules/@veiledproject';
  mkdirSync(join(root, installed), { recursive: true });
  docker(
    ...[...runs, '--volume', checkout, '--tmpfs', `/src/${installed}:exec`],
    ...['--volume', `${packOf(platform)}:/pack.tgz:ro`, '--workdir', '/src'],
    ...['--env', `UNDERNEATH_TEST_EMULATED=${isEmulated(line.runs) ? '1' : '0'}`],
    ...[name, 'sh', 'ci/test.sh', platform],
  );
}

const [command, name, ...stages] = process.argv.slice(2);
const platform = platforms.find((one) => one.platform === name);

/** Returns the platform named, or fails with those there are. */
function named(): Platform {
  if (platform === undefined) {
    throw new Error(
      `no Linux platform ${name ?? ''}: ${platforms.map((one) => one.platform).join(', ')}`,
    );
  }
  return platform;
}

/** Returns the lines of Node.js named, or all of the platform's. */
function chosen(): Line[] {
  const all = linesOf(named().platform);
  for (const stage of stages) {
    if (!all.some((line) => line.stage === stage)) {
      throw new Error(`no ${stage} in ${all.map((line) => line.stage).join(', ')}`);
    }
  }
  return stages.length === 0 ? all : all.filter((line) => stages.includes(line.stage));
}

switch (command) {
  case undefined:
    for (const one of platforms) {
      const lines = linesOf(one.platform).map((line) => line.image.replace('node:', ''));
      console.log(`${one.platform.padEnd(20)} ${lines.join(', ')}`);
    }
    break;
  case 'build':
    build(named());
    break;
  case 'test':
    for (const line of chosen()) {
      test(named().platform, line);
    }
    break;
  case 'image': {
    const [line, ...more] = chosen();
    if (line === undefined || more.length > 0) {
      throw new Error('name one line, such as node26');
    }
    console.log(image(named().platform, line.stage, line.runs));
    break;
  }
  case 'emulators':
    // The kernel keeps them until the machine restarts, for every container.
    docker('run', '--rm', '--privileged', image('base', 'emulators'), '--install', 'all');
    break;
  default:
    throw new Error(`no command ${command}: build, test, image or emulators`);
}
