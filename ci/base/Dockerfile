# What every image that compiles shares, and what is made from it:
#
#   base       Rust, in the release that rust-toolchain.toml names, with Node.js
#   build      base with Zig: builds the addon for every Linux platform
#   proof      base with strace: runs the traced proof
#   emulators  QEMU for the processors that a machine does not have
#
# Each image and download is named by its digest, so that a moved tag changes
# nothing unseen. Dependabot proposes the updates of the images; look for those
# of Zig and cargo-zigbuild before a release.

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS node

FROM rust:1.101.0@sha256:5acc77a1b13f4770295cabb9bec92ad15fea1f773af2e468a26af954b2fb31be AS base
COPY --from=node /usr/local /usr/local
# rust-toolchain.toml asks for these components; with them in the image,
# rustup has nothing to download.
RUN rustup component add clippy rustfmt
# Debug data and incremental builds would only fill the disk here.
ENV CARGO_INCREMENTAL=0 \
    CARGO_PROFILE_DEV_DEBUG=0

# Zig, for each processor that a machine building here may have.
FROM scratch AS zig
ADD --checksum=sha256:3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a \
    https://ziglang.org/download/0.17.1/zig-x86_64-linux-0.17.1.tar.xz /x86_64.tar.xz
ADD --checksum=sha256:a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795 \
    https://ziglang.org/download/0.17.1/zig-aarch64-linux-0.17.1.tar.xz /aarch64.tar.xz

# Zig holds the C libraries of every target, glibc in each of its versions, so
# one image builds all of them, on any machine. It runs as whoever starts it,
# who has to be able to write where Cargo does, and in the folder around the
# checkout, where napi keeps its locks.
FROM base AS build
RUN --mount=from=zig,target=/zig \
    mkdir /opt/zig \
 && tar -xJf "/zig/$(uname -m).tar.xz" -C /opt/zig --strip-components 1 \
 && ln -s /opt/zig/zig /usr/local/bin/zig \
 && cargo install --locked cargo-zigbuild@0.25.1 \
 && rustup target add \
      x86_64-unknown-linux-gnu \
      aarch64-unknown-linux-gnu \
      armv7-unknown-linux-gnueabihf \
      powerpc64le-unknown-linux-gnu \
      s390x-unknown-linux-gnu \
      x86_64-unknown-linux-musl \
      aarch64-unknown-linux-musl \
 && mkdir -p /work/target \
 && chmod -R a+rwX /work "$CARGO_HOME"

# The distribution's strace is whatever is current when the image is built; its
# version is printed, so a change shows in the build log. The proof's runner
# fetches the list of relays with curl, which the image of Rust has.
FROM base AS proof
RUN apt-get update \
 && apt-get install -y --no-install-recommends strace \
 && rm -rf /var/lib/apt/lists/* \
 && dpkg-query --show strace

FROM tonistiigi/binfmt:qemu-v10.2.3@sha256:400a4873b838d1b89194d982c45e5fb3cda4593fbfd7e08a02e76b03b21166f0 AS emulators
