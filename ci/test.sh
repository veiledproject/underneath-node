#!/bin/sh
# Runs the package's tests in a container of ci/linux.ts, with the platform
# package at /pack.tgz installed where npm installs it. The container has no
# network, so a test that would reach further than the machine fails.
set -eu
installed="node_modules/@veiledproject/underneath-$1"
mkdir -p "$installed"
tar -xzf /pack.tgz -C "$installed" --strip-components 1
export UNDERNEATH_TEST_OFFLINE=1
# The limit of a whole file, which an emulated processor needs more of.
limit=60000
if [ "${UNDERNEATH_TEST_EMULATED:-}" = 1 ]; then limit=360000; fi
tests() {
  node "$@" --import ./test/setup.ts --test --test-timeout="$limit" 'test/**/*.test.ts'
}
echo 'The tests'
tests
# The permission model covers the network from Node.js 25 on.
if [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 25 ]; then
  echo 'The tests under the lock'
  tests --permission --allow-addons '--allow-fs-read=*' --test-isolation=none
fi
