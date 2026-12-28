# Containers for CI

Each folder builds an image that CI runs a part of the checks in, and that
runs the same on any machine with Docker. In CI, `musl/run.sh` and
`emulated/run.sh` test the platform package the pipeline built and packed,
given as `PACK` with its `PLATFORM`, and build nothing; run by hand, as
below, they build the addon themselves. The checkout is mounted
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

- `glibc/`: the oldest Linux with glibc that `pipeline.yml` loads the packed
  x64 addon on before a release, Debian 11 with the oldest Node.js the
  package supports. It holds Node.js alone; the build mounts the packs.

`platforms.json` lists the platforms the pipeline builds, each with its
runner and how it is built and tested; `change` marks those a pull request
runs on.

`build.sh` builds the musl addons in the `musl` image for the release, and
`offline.sh` runs the tests with loopback alone.
