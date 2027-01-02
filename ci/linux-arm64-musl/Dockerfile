# The systems that the package for linux-arm64-musl is tested on, one for each
# line of Node.js: the oldest release that is supported, and the newest of each later
# line, on the Alpine of its image.
FROM --platform=linux/arm64 node:22.19.0-alpine@sha256:d2166de198f26e17e5a442f537754dd616ab069c47cc57b889310a717e0abbf9 AS node22
FROM --platform=linux/arm64 node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS node24
FROM --platform=linux/arm64 node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS node26
