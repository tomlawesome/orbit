# OIDC_BASE_IMAGE_PREFIX is an optional registry prefix for this pull; empty by
# default, which is a plain Docker Hub name. CI leaves it empty too: the runner
# hosts mirror Docker Hub through the image cache (ai/orbit#1510).
ARG OIDC_BASE_IMAGE_PREFIX=
FROM ${OIDC_BASE_IMAGE_PREFIX}node:24-alpine@sha256:a9de004a1475c9773927f37f844bae1d3d0fbe9a8b3a9bd68c3e259c45d2292e

RUN apk add --no-cache openssl

WORKDIR /app
COPY start.sh server.mjs ./
RUN chmod 0555 start.sh

EXPOSE 4443
ENTRYPOINT ["./start.sh"]
