# The addon cross-built for Linux on armv7, ppc64le and s390x, and the
# package's tests run on Node.js of each, under QEMU's user mode inside this
# container, so the machine running Docker needs no emulator. Each base
# image by its digest; Dependabot proposes their updates.

# Node.js for each emulated target: from its official image where there is
# one, and from its release, checked by its digest, for s390x, which has no
# image. armv7 has Node.js 22 alone: later lines publish no armv7 build.
FROM --platform=linux/ppc64le node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS node-ppc64le
FROM --platform=linux/arm/v7 node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS node-armv7
# Node.js for the machine itself, which runs npm and napi's tools.
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS node

FROM rust:1.100.1@sha256:d8efef4176c256ac3b3a94cb964ce570e37906df5a818b4e8a0993a886b5932f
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
ARG NODE_S390X=26.15.1
ARG NODE_S390X_SHA256=3a8ab9b9a1a7072c4ca1621e779378dbf6f0c2d7558ec52d4ca581bd9f6b110b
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
# Debug data and incremental builds would only fill the disk here.
ENV CARGO_INCREMENTAL=0 \
    CARGO_PROFILE_DEV_DEBUG=0
