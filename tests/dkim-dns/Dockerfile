# The e2e stack's DKIM key stand-in (#1681): built from the same pinned
# node:24-alpine as tests/oidc/Dockerfile, so it adds no third-party image.
# OIDC_BASE_IMAGE_PREFIX, the same build arg tests/oidc takes so one setting
# covers both node pulls, is an optional registry prefix; empty by default,
# which is a plain Docker Hub name. CI leaves it empty too: the runner hosts
# mirror Docker Hub through the image cache (ai/orbit#1510).
ARG OIDC_BASE_IMAGE_PREFIX=
FROM ${OIDC_BASE_IMAGE_PREFIX}node:24-alpine@sha256:315dfd2667ee8871f17e3ff68ceb3712a85c42f50356853103d1d341e7b5fb70

WORKDIR /app
COPY server.mjs ./
USER node

EXPOSE 5353/udp
ENTRYPOINT ["node", "server.mjs"]
