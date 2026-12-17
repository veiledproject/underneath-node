// Places the addon built by `npm run build:native` where npm installs a
// platform package, so the package loads it during development and tests
// exactly as it does once installed. The shipped loader has no other way in:
// it takes the platform package of the package's own version, from the
// `node_modules` folders above it.

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { currentRuntime, packageFor } from '../src/binding.ts';

const name = packageFor(currentRuntime());
if (name === undefined) {
  throw new Error(`no platform package for ${process.platform} ${process.arch}`);
}
const read = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
const { version } = read('package.json') as { version: string };
// The addon this platform's manifest names, not whichever was built last.
const { main } = read(
  join('npm', name.replace('@veiledproject/underneath-', ''), 'package.json'),
) as {
  main: string;
};
const folder = join('node_modules', ...name.split('/'));
mkdirSync(folder, { recursive: true });
try {
  copyFileSync(join('dist/native', main), join(folder, main));
} catch (cause) {
  throw new Error(`no ${main} in dist/native: run npm run build:native first`, { cause });
}
writeFileSync(
  join(folder, 'package.json'),
  `${JSON.stringify({ name, version, main }, null, 2)}\n`,
);
console.log(`${name}: ${main}`);
