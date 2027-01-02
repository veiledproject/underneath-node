// Packs the addon in dist/native into its platform package, as the release
// publishes it, into packs/: the addon, the licence, and the licences of every
// crate the addon is built from, beside its manifest and its README.
//
//     npm run pack:platform <platform>
//
// <platform> is a folder of npm/, such as linux-x64-gnu. The package is put
// together in a folder of its own, so the checkout stays as it is.

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const [platform] = process.argv.slice(2);
if (platform === undefined || !readdirSync(join(root, 'npm')).includes(platform)) {
  throw new Error('usage: npm run pack:platform <platform>, a folder of npm/');
}
// npm gives its own program to what it runs; on Windows its command is a file
// that only a shell would start.
const npm = process.env['npm_execpath'];
if (npm === undefined) {
  throw new Error('run it with npm: npm run pack:platform <platform>');
}
const source = join(root, 'npm', platform);
const { main } = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')) as {
  main: string;
};
const packs = join(root, 'packs');
mkdirSync(packs, { recursive: true });
for (const old of readdirSync(packs)) {
  if (old.startsWith(`veiledproject-underneath-${platform}-`)) {
    rmSync(join(packs, old));
  }
}

const folder = mkdtempSync(join(tmpdir(), 'underneath-pack-'));
try {
  cpSync(source, folder, { recursive: true });
  copyFileSync(join(root, 'dist', 'native', main), join(folder, main));
  copyFileSync(join(root, 'LICENSE'), join(folder, 'LICENSE'));
  const licences = join(folder, 'THIRD-PARTY-LICENCES.md');
  execFileSync(process.execPath, [join(root, 'scripts', 'licences.ts'), platform, licences], {
    cwd: root,
    stdio: 'inherit',
  });
  execFileSync(process.execPath, [npm, 'pack', '--ignore-scripts', '--pack-destination', packs], {
    cwd: folder,
    stdio: 'inherit',
  });
} finally {
  rmSync(folder, { recursive: true });
}
