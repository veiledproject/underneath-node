// `npm run proof [name]`: the traced proof through the live Tor network,
// in its Linux container. Builds the image, then runs every scenario, or
// those whose names contain `name`, with the checkout mounted read-only.
// Needs Docker and the network.
//
// The container's downloads and builds are kept in Docker volumes of the
// proof's own, so a second run builds only what changed. Tracing another
// process needs the `SYS_PTRACE` capability. With `--init`, the command is
// not the container's first process, which would ignore the signal a
// stopped `docker run` forwards and leave the container running.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const IMAGE = 'underneath-node-proof';

/** Runs `docker` with `args`, and returns whether it succeeded. */
function docker(args: string[]): boolean {
  const { status, error } = spawnSync('docker', args, { stdio: 'inherit' });
  if (error !== undefined) {
    throw error;
  }
  return status === 0;
}

const only = process.argv[2];
// An empty value, as the workflow passes when it has no packs, is none.
const given = process.env['UNDERNEATH_PROOF_PACKS'];
const packs = given === undefined || given === '' ? undefined : given;
// A name that matches no scenario fails before anything starts.
const { scenarios } = JSON.parse(
  readFileSync(new URL('scenarios.json', import.meta.url), 'utf8'),
) as { scenarios: { name: string; caught?: boolean }[] };
// A control runs with every choice, and is none by itself.
const names = scenarios.filter((one) => one.caught !== true).map((one) => one.name);
if (only !== undefined && !names.some((name) => name.includes(only))) {
  throw new Error(`no scenario's name contains '${only}': ${names.join(', ')}`);
}
const proved =
  docker(['build', '--target', 'proof', '--tag', IMAGE, 'ci/base']) &&
  docker([
    'run',
    '--rm',
    '--init',
    '--cap-add',
    'SYS_PTRACE',
    '--volume',
    `${process.cwd()}:/src:ro`,
    '--volume',
    'underneath-node-proof-registry:/usr/local/cargo/registry',
    '--volume',
    'underneath-node-proof-target:/target',
    '--volume',
    'underneath-node-proof-npm:/root/.npm',
    '--env',
    'CARGO_TARGET_DIR=/target',
    // The packs of a release, installed as published rather than built.
    ...(packs === undefined ? [] : ['--volume', `${packs}:/packs:ro`]),
    IMAGE,
    '/src/proof/container.sh',
    ...(only === undefined ? [] : [only]),
  ]);
process.exitCode = proved ? 0 : 1;
