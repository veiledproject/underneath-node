# The image the traced proof runs in: Rust's official image of the release
# rust-toolchain.toml names, which builds the addon, with Node.js 26 and
# strace. Each by its digest, so that a moved tag changes nothing unseen;
# Dependabot proposes their updates.
FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS node
FROM rust:1.100.1@sha256:d8efef4176c256ac3b3a94cb964ce570e37906df5a818b4e8a0993a886b5932f
# strace records the scenarios' system calls. The distribution's package is
# whatever is current when the image is built; its version is printed, so a
# change shows in the build log. The list of relays is fetched by the
# proof's runner in Node.js.
RUN apt-get update \
 && apt-get install -y --no-install-recommends strace \
 && rm -rf /var/lib/apt/lists/* \
 && dpkg-query --show strace
COPY --from=node /usr/local /usr/local
# rust-toolchain.toml asks for these components; with them in the image,
# rustup has nothing to download.
RUN rustup component add clippy rustfmt
# Debug data and incremental builds would only fill the disk here.
ENV CARGO_INCREMENTAL=0 \
    CARGO_PROFILE_DEV_DEBUG=0
