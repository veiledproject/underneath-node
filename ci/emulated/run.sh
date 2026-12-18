#!/bin/sh
# Builds the addon for one emulated target and runs the package's tests on
# that target's Node.js under QEMU. With PACK, the path of a platform
# package's tarball, and PLATFORM, its platform, the tests are of that
# pack instead, and nothing is
# built. The test runner runs in one process,
# since a child process it started would not run under QEMU.
set -eu
target=$1
case "$target" in
  armv7-unknown-linux-gnueabihf) qemu=qemu-arm; root=/usr/arm-linux-gnueabihf; node=/opt/node-armv7/bin/node ;;
  powerpc64le-unknown-linux-gnu) qemu=qemu-ppc64le; root=/usr/powerpc64le-linux-gnu; node=/opt/node-ppc64le/bin/node ;;
  s390x-unknown-linux-gnu) qemu=qemu-s390x; root=/usr/s390x-linux-gnu; node=/opt/node-s390x/bin/node ;;
  *) echo "no emulated target $target" >&2; exit 2 ;;
esac
# The checkout is mounted read-only at /src: work on a copy.
mkdir -p /work
tar -C /src --exclude=./node_modules --exclude=./dist --exclude=./native/target -cf - . | tar -C /work -xf -
cd /work
npm ci --ignore-scripts
run() { "$qemu" -L "$root" "$node" "$@"; }
run --version
if [ -n "${PACK:-}" ]; then
  # The platform package as built and packed, installed where npm
  # installs it: the tests are of that pack.
  mkdir -p "node_modules/@veiledproject/underneath-$PLATFORM"
  tar -xzf "$PACK" -C "node_modules/@veiledproject/underneath-$PLATFORM" --strip-components 1
else
  npx napi build --manifest-path native/Cargo.toml --platform --release --target "$target" \
    --output-dir dist/native --no-js --dts ../../native/target/napi.d.ts
  run scripts/link-native.ts
fi
# Node.js 22 names the flag experimental; later lines do not.
case "$(run --version)" in
  v22.*) isolation=--experimental-test-isolation=none ;;
  *) isolation=--test-isolation=none ;;
esac
UNDERNEATH_TEST_NO_CHILDREN=1 run --import ./test/setup.ts --test --test-timeout=120000 "$isolation" 'test/**/*.test.ts'
