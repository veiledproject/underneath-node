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

- `glibc/`: the oldest Linux with glibc that `build.yml` loads the packed
  x64 addon on before a release, Debian 11 with the oldest Node.js the
  package supports. It holds Node.js alone; the build mounts the packs.

`build.sh` builds the musl addons in the `musl` image for the release, and
`offline.sh` runs the tests with loopback alone.
