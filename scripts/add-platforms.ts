// Lists every platform package in npm/ as an optional dependency of the
// root package, at exactly its version, just before the release publishes
// it. They are not in the committed manifest: a platform package exists on
// npm only once a release has published it, so the lockfile could not hold
// one before.

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface Manifest {
  name: string;
  version: string;
  optionalDependencies?: Record<string, string>;
}

const read = (path: string): Manifest => JSON.parse(readFileSync(path, 'utf8')) as Manifest;

const root = read('package.json');
const optional: Record<string, string> = {};
for (const folder of readdirSync('npm').sort()) {
  const platform = read(join('npm', folder, 'package.json'));
  optional[platform.name] = platform.version;
}
root.optionalDependencies = optional;
writeFileSync('package.json', `${JSON.stringify(root, null, 2)}\n`);
console.log(
  `underneath ${root.version}: ${String(Object.keys(optional).length)} platform packages`,
);
