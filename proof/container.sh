#!/bin/sh
# Runs the traced proof inside its container: builds the addon and the
# package, installs both into a scratch project as npm installs them, and
# runs every scenario, or those whose names contain $1.
set -eu
only=${1:-}

# The checkout is mounted read-only at /src: work on a copy.
rm -rf /work
mkdir -p /work
tar -C /src --exclude=./node_modules --exclude=./dist --exclude=./native/target --exclude=./.git \
  -cf - . | tar -C /work -xf -
cd /work
npm ci --ignore-scripts --no-audit --no-fund
npm run build:native
npm run build

# The package as npm receives it, and its platform package with the addon,
# as the release fills it.
packs=/tmp/packs
rm -rf "$packs"
mkdir -p "$packs"
npm pack --pack-destination "$packs"
platform=$(node --input-type=module -e "
  import { currentRuntime, packageFor } from './src/binding.ts';
  console.log(packageFor(currentRuntime()).replace('@veiledproject/underneath-', ''));
")
addon=$(node -p "require('./npm/$platform/package.json').main")
cp "dist/native/$addon" LICENSE "npm/$platform/"
(cd "npm/$platform" && npm pack --pack-destination "$packs")

# A scratch project that installs both, as an application's npm install
# does: the platform package lands where npm puts an optional dependency.
project=/proof
rm -rf "$project"
mkdir -p "$project"
cp -R proof/programs "$project/programs"
rm "$project/programs/tsconfig.json"
cd "$project"
printf '{ "name": "underneath-proof", "private": true, "type": "module" }\n' > package.json
npm install --ignore-scripts --no-audit --no-fund "$packs"/*.tgz
test -f "node_modules/@veiledproject/underneath-$platform/$addon"

# The relays the client may reach before it has a directory, from the same
# release of Underneath as the addon.
cp /work/native/Cargo.lock /work/proof/relays/Cargo.lock
cargo run --quiet --manifest-path /work/proof/relays/Cargo.toml > /tmp/bootstrap-relays

node /work/proof/run.ts "$project" /tmp/bootstrap-relays $only
