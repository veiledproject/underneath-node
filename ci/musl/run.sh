#!/bin/sh
# Builds the addon on Linux with musl and runs the package's tests, also
# under Node's permission lock. With PACK, the path of a platform package's
# tarball, and PLATFORM, its platform, such as linux-x64-musl, the tests
# are of that pack instead, and nothing is built.
set -eu
# The checkout is mounted read-only at /src: work on a copy.
mkdir -p /work
tar -C /src --exclude=./node_modules --exclude=./dist --exclude=./native/target -cf - . | tar -C /work -xf -
cd /work
npm ci --ignore-scripts
if [ -n "${PACK:-}" ]; then
  # The platform package as built and packed, installed where npm
  # installs it: the tests are of that pack.
  mkdir -p "node_modules/@veiledproject/underneath-$PLATFORM"
  tar -xzf "$PACK" -C "node_modules/@veiledproject/underneath-$PLATFORM" --strip-components 1
else
  npm run build:native
  npm run link:native
fi
npm test
npm run test:locked
