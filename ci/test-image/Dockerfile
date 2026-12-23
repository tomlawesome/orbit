# The CI chunk jobs' images (ai/orbit#2128): the Node image the pipeline
# already pins ($NODE_IMAGE in .gitlab-ci.yml), with the three packages the
# tests run for real baked in, so a chunk's tools are fixed by this image's
# digest rather than by whatever apt serves on the day (gate 1 ruling,
# 2026-12-20). jq: scripts/ci/carry-previous-release.sh and
# scripts/test-e2e-local.sh's preflight. poppler-utils and fonts-liberation:
# the PDF sandbox's pdfinfo and pdftoppm, and the fonts they draw with (#1436).
#
# Two targets. `test` is for the node and integration chunks, which run without
# a Docker client on purpose. `test-docker` adds the client and the Compose
# plugin for the docker chunks, copied from the same `dind` image those chunks
# use as their service, so client and daemon move together.
#
# Built and pushed to this project's registry by `test_image` in
# .gitlab-ci.yml when this file changes; the chunk jobs pin the pushed digests
# (scripts/ci/chunks-jobs.template.yml). Bump the FROM together with
# NODE_IMAGE, and the COPY image together with the template's dind service;
# scripts/ci/chunk-test-image-2128.test.mjs fails when they differ.
FROM node:22-bookworm@sha256:de636e50060a9908cf40a20a50d027ed74a99b2e31d2635f3b13e9e4e5e97e74 AS test

RUN set -eu; \
    apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends jq poppler-utils fonts-liberation; \
    rm -rf /var/lib/apt/lists/*; \
    jq --version; pdftoppm -v; test -d /usr/share/fonts/truetype/liberation

FROM test AS test-docker

COPY --from=docker:29.6.2-dind@sha256:bfec1f5159c63a81ca6fdedbd81404d2c0e16378ed0feec3bb3fbf3998847659 /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker:29.6.2-dind@sha256:bfec1f5159c63a81ca6fdedbd81404d2c0e16378ed0feec3bb3fbf3998847659 /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose

RUN docker --version && docker compose version
