# Containers for CI

Each folder builds an image that CI runs a part of the checks in, and that
runs the same on any machine with Docker. The checkout is mounted
read-only, and each script works on a copy.

- `musl/`: the addon and the tests on Linux with musl, in Alpine, on the
  machine's own architecture.

      docker build -t underneath-node-musl ci/musl
      docker run --rm -v "$PWD:/src:ro" underneath-node-musl /src/ci/musl/run.sh

- `emulated/`: the addon cross-built for armv7, ppc64le and s390x, and the
  tests run on each one's Node.js under QEMU's user mode inside the
  container.

      docker build -t underneath-node-emulated ci/emulated
      docker run --rm -v "$PWD:/src:ro" underneath-node-emulated /src/ci/emulated/run.sh s390x-unknown-linux-gnu
