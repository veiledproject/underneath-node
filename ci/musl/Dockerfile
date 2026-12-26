# The addon built and the package tested on Linux with musl, in Alpine, on
# the machine's own architecture. Rust's Alpine image of the release
# rust-toolchain.toml names, and Node.js's, each by its digest, so that a
# moved tag changes nothing unseen; Dependabot proposes their updates.
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS node
FROM rust:1.100.1-alpine@sha256:1906bb6dd3d6de828a5b0707f06fb35c1f1de4e79c3bceb0193df54e7caa6d32
# What AWS-LC and SQLite need to build from source, and what Node.js needs
# to run.
RUN apk add --no-cache musl-dev make cmake perl linux-headers libstdc++
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
# The build is native, so Alpine's own compiler links it: napi's tools
# would otherwise ask for a cross compiler. An addon is a shared library,
# which musl's static C runtime cannot be part of.
ENV CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=gcc \
    CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=gcc \
    CC_x86_64_unknown_linux_musl=gcc \
    CC_aarch64_unknown_linux_musl=gcc \
    RUSTFLAGS="-C target-feature=-crt-static"
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && rustup component add clippy rustfmt
# Debug data and incremental builds would only fill the disk here.
ENV CARGO_INCREMENTAL=0 \
    CARGO_PROFILE_DEV_DEBUG=0
