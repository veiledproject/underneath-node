#!/bin/sh
# Builds the addon on Linux with musl and runs the package's tests, also
# under Node's permission lock.
set -eu
# The checkout is mounted read-only at /src: work on a copy.
mkdir -p /work
tar -C /src --exclude=./node_modules --exclude=./dist --exclude=./native/target -cf - . | tar -C /work -xf -
cd /work
npm ci --ignore-scripts
npm run build:native
npm run link:native
npm test
npm run test:locked
