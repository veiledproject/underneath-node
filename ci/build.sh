#!/bin/sh
# Builds the addon for one target in a container, into /out, for the
# release: the musl image builds for its own architecture. The glibc
# targets are built outside a container, against glibc 2.17.
set -eu
target=$1
mkdir -p /work
tar -C /src --exclude=./node_modules --exclude=./dist --exclude=./native/target -cf - . | tar -C /work -xf -
cd /work
npm ci --ignore-scripts
npx napi build --manifest-path native/Cargo.toml --platform --release --target "$target" \
  --output-dir /out --no-js --dts ../work/native/target/napi.d.ts
