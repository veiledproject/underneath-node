# The image the traced proof runs in: Rust's official image of the release
# rust-toolchain.toml names, which builds the addon, with Node.js 26 and
# strace. Each by its digest, so that a moved tag changes nothing unseen;
# Dependabot proposes their updates.
FROM node:26.15.0-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS node
FROM rust:1.100.1@sha256:df62ac7989cb1de3fe91497ed50fdb5148534baafcb75bdabef0a5f7b965f7a2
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
