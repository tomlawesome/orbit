# The CI chunk jobs' image (ai/orbit#2128): the Node image the pipeline
# already pins ($NODE_IMAGE in .gitlab-ci.yml), with the three packages the
# tests run for real baked in, so a chunk's tools are fixed by this image's
# digest rather than by whatever apt serves on the day (gate 1 ruling,
# 2026-12-20). jq: scripts/ci/carry-previous-release.sh and
# scripts/test-e2e-local.sh's preflight. poppler-utils and fonts-liberation:
# the PDF sandbox's pdfinfo and pdftoppm, and the fonts they draw with (#1436).
#
# Built and pushed to this project's registry by `test_image` in
# .gitlab-ci.yml when this file changes; the chunk jobs pin the pushed digest
# (scripts/ci/chunks-jobs.template.yml). Bump the FROM together with
# NODE_IMAGE.
FROM node:22-bookworm@sha256:de636e50060a9908cf40a20a50d027ed74a99b2e31d2635f3b13e9e4e5e97e74

RUN set -eu; \
    apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends jq poppler-utils fonts-liberation; \
    rm -rf /var/lib/apt/lists/*; \
    jq --version; pdftoppm -v; test -d /usr/share/fonts/truetype/liberation
