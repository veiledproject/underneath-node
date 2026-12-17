# The addon cross-built for Linux on armv7, ppc64le and s390x, and the
# package's tests run on Node.js of each, under QEMU's user mode inside this
# container, so the machine running Docker needs no emulator. Each base
# image by its digest; Dependabot proposes their updates.

# Node.js for each emulated target: from its official image where there is
# one, and from its release, checked by its digest, for s390x, which has no
# image. armv7 has Node.js 22 alone: later lines publish no armv7 build.
FROM --platform=linux/ppc64le node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS node-ppc64le
FROM --platform=linux/arm/v7 node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS node-armv7
# Node.js for the machine itself, which runs npm and napi's tools.
FROM node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS node

FROM rust:1.100.1@sha256:df62ac7989cb1de3fe91497ed50fdb5148534baafcb75bdabef0a5f7b965f7a2
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      gcc-arm-linux-gnueabihf libc6-dev-armhf-cross libstdc++6-armhf-cross \
      gcc-powerpc64le-linux-gnu libc6-dev-ppc64el-cross libstdc++6-ppc64el-cross \
      gcc-s390x-linux-gnu libc6-dev-s390x-cross libstdc++6-s390x-cross \
      qemu-user xz-utils \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local /usr/local
COPY --from=node-ppc64le /usr/local/bin/node /opt/node-ppc64le/bin/node
COPY --from=node-armv7 /usr/local/bin/node /opt/node-armv7/bin/node
ARG NODE_S390X=26.15.0
ARG NODE_S390X_SHA256=b0d7c8300c34e5695cf4fe50bca3f8613f89461835a7787f32f71db7b933fd2b
RUN curl -fsSL -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_S390X}/node-v${NODE_S390X}-linux-s390x.tar.xz" \
 && echo "${NODE_S390X_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
 && mkdir -p /opt/node-s390x \
 && tar -xJf /tmp/node.tar.xz -C /opt/node-s390x --strip-components 1 \
 && rm /tmp/node.tar.xz
RUN rustup component add clippy rustfmt \
 && rustup target add armv7-unknown-linux-gnueabihf powerpc64le-unknown-linux-gnu s390x-unknown-linux-gnu
ENV CC_armv7_unknown_linux_gnueabihf=arm-linux-gnueabihf-gcc \
    CARGO_TARGET_ARMV7_UNKNOWN_LINUX_GNUEABIHF_LINKER=arm-linux-gnueabihf-gcc \
    CC_powerpc64le_unknown_linux_gnu=powerpc64le-linux-gnu-gcc \
    CARGO_TARGET_POWERPC64LE_UNKNOWN_LINUX_GNU_LINKER=powerpc64le-linux-gnu-gcc \
    CC_s390x_unknown_linux_gnu=s390x-linux-gnu-gcc \
    CARGO_TARGET_S390X_UNKNOWN_LINUX_GNU_LINKER=s390x-linux-gnu-gcc
