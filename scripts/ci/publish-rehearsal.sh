#!/usr/bin/env bash
#
# Publish rehearsal (#1231, architecture ruling 2026-11-27 and its
# amendment): the one script line of the publish_rehearsal job. It runs the
# publish stage's own scripts, unchanged and in the publish stage's order,
# against a disposable registry on this job's loopback address and a
# throwaway key, so a preview push is never the first run of any of them. The
# v0.3.0 train failed twice in scripts that only ever ran there (#1228,
# #1230).
#
#   1. docker load image.tar; start the disposable registry; publish-image.sh
#      pushes sha-<commit> to it; gitlab-record-tested-image.sh records the
#      digest the registry returned (record_image's steps)
#   2. cosign generate-key-pair, in a fresh directory outside the checkout,
#      with a random password
#   3. attest-tested-image.sh with that key (sign_evidence's first step)
#   4. write-release-manifest.sh, ORBIT_VERSION from the image's version
#      label and the launcher pin from read-launcher-pin.sh (record_image's)
#   5. sign-release-manifest.sh with the same key (sign_evidence's second)
#   6. publish-channel.sh with ORBIT_PUBLISH_REHEARSAL=true and
#      ORBIT_REHEARSAL_PUBLIC_KEY at the throwaway public key (publish_channel)
#
# Every step sees CI_REGISTRY_IMAGE as the loopback repository
# (127.0.0.1:5000/<project path>), never the project registry. Nothing logs in
# to the project registry and no step is given its name.
#
# CI_COMMIT_BRANCH=preview is faked for the two scripts that refuse anything
# but a publishing branch, write-release-manifest.sh and publish-channel.sh,
# and for no other: a merge request pipeline has no CI_COMMIT_BRANCH, and the
# rehearsal publishes the preview channel tag into the disposable registry.
#
# It never signs with a real key:
#   - every ambient signing variable (ORBIT_SIGNING_DIR and every COSIGN_* and
#     SIGSTORE_* variable) is unset before any step runs, so a real key in the
#     environment cannot reach a step; the only key any step sees is the one
#     generated here, which is removed on exit.
#   - it refuses to run where the signing runner's key mount exists.
#   - it refuses to run in a push pipeline, and so does publish-channel.sh.
#     The trusted-key rule (scripts/ci/lib-trusted-key.sh) is stricter: it
#     honours the rehearsal key in a merge-request pipeline and nowhere else.
#
# Fails closed: the first step that fails stops the run with
# "publish-rehearsal: step <name> failed", and nothing after it runs.
#
# Usage:
#   scripts/ci/publish-rehearsal.sh
#
# Inputs (environment, from the job):
#   CI_PROJECT_DIR       The checkout; image.tar (build_image), the launcher
#                        archives (build_launcher_branch) and, when
#                        supply_chain_image ran, .orbit-supply-chain/image.spdx.json
#                        are read from it.
#   ORBIT_IMAGE_BUILT    build_image's placeholder dotenv sets it to false when
#                        no image was built; the driver then stops before
#                        anything else (amendment 2 E). A real build leaves it
#                        unset.
#   ORBIT_IMAGE_TAG, ORBIT_IMAGE_ID  The tested image's local tag and identity
#                        (build_image's dotenv).
#   CI_REGISTRY_IMAGE    Only its project path is kept, under the loopback
#                        registry.
#   CI_COMMIT_SHA, CI_COMMIT_REF_NAME, CI_PIPELINE_ID, CI_PIPELINE_URL,
#   CI_PIPELINE_SOURCE   Passed through to the steps.
#   ORBIT_COSIGN         Optional; the cosign command. Default: the pin from
#                        scripts/ci/ensure-cosign.sh.
#   ORBIT_INSTALLER_REGISTRY_IMAGE  Required; the registry image, the
#                        pipeline-wide pin scripts/ci/start-installer-registry.sh
#                        also uses. This script holds no image reference of its
#                        own, so the pin is written in one place.
set -Eeuo pipefail

repo_root="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
cd "${repo_root}"
# shellcheck source=scripts/release-metadata-patterns.sh
source "${repo_root}/scripts/release-metadata-patterns.sh"

fail() { printf 'publish-rehearsal: %s\n' "$1" >&2; exit 1; }
step_failed() { printf 'publish-rehearsal: step %s failed\n' "$1" >&2; exit 1; }

# --- Where it may run --------------------------------------------------------
[[ "${CI_PIPELINE_SOURCE:-}" != "push" ]] ||
  fail 'a publish rehearsal never runs in a push pipeline: a push is where real publication happens (docs/releasing.md)'
# The signing runner's mount (docs/releasing.md, scripts/ci/ensure-cosign.sh):
# if it is here, this is the wrong machine for a rehearsal.
[[ ! -e /etc/orbit-signing ]] ||
  fail 'refusing to rehearse where the signing key mount /etc/orbit-signing exists; the rehearsal must never run with a real key in reach'

# --- No real key, ever -------------------------------------------------------
# Everything lib-signing.sh and cosign read a key or password from, and the
# rehearsal's own variables, which only step 6 is given.
unset ORBIT_SIGNING_DIR ORBIT_PUBLISH_REHEARSAL ORBIT_REHEARSAL_PUBLIC_KEY ORBIT_SBOM_FILE
while IFS= read -r name; do
  unset "$name"
done < <(compgen -e | grep -E '^(COSIGN|SIGSTORE)_' || :)
# Only steps 4 and 6 are given a branch, and only preview.
unset CI_COMMIT_BRANCH

: "${CI_PROJECT_DIR:?CI_PROJECT_DIR is not set; this script runs inside the publish_rehearsal job}"
: "${CI_COMMIT_SHA:?CI_COMMIT_SHA is not set; this script runs inside the publish_rehearsal job}"
: "${CI_REGISTRY_IMAGE:?CI_REGISTRY_IMAGE is not set; this script runs inside the publish_rehearsal job}"
# build_image leaves a placeholder image.tar and a build.env holding only
# ORBIT_IMAGE_BUILT=false when it built nothing. Asked before the tag, so the
# failure says what happened rather than which variable is missing. A green
# rehearsal that published nothing is what #1231 exists to stop.
[[ "${ORBIT_IMAGE_BUILT:-}" != "false" ]] ||
  fail "no image was built in this pipeline (build_image handed over ORBIT_IMAGE_BUILT=false), so there is nothing to rehearse with; nothing was rehearsed"
: "${ORBIT_IMAGE_TAG:?ORBIT_IMAGE_TAG is not set; build_image hands it over in its dotenv}"
: "${ORBIT_IMAGE_ID:?ORBIT_IMAGE_ID is not set; build_image hands it over in its dotenv}"
: "${ORBIT_INSTALLER_REGISTRY_IMAGE:?ORBIT_INSTALLER_REGISTRY_IMAGE is not set; the job hands the driver the pipeline-wide registry image pin}"
[[ "$CI_COMMIT_SHA" =~ ^[0-9a-f]{40}$ ]] || fail "CI_COMMIT_SHA is not an exact commit SHA: ${CI_COMMIT_SHA}"

image_archive="${CI_PROJECT_DIR}/image.tar"
[[ -f "$image_archive" ]] ||
  fail "no image.tar at ${image_archive}: build_image did not hand over an image, so there is nothing to rehearse with"

# The loopback repository: the project path, under the disposable registry.
registry_port=5000
loopback_registry="127.0.0.1:${registry_port}"
project_path="${CI_REGISTRY_IMAGE#*/}"
[[ "$project_path" != "$CI_REGISTRY_IMAGE" && "$project_path" =~ ^[a-z0-9][a-z0-9._/-]*$ ]] ||
  fail "CI_REGISTRY_IMAGE is not <registry>/<project path>: ${CI_REGISTRY_IMAGE}"
loopback_repository="${loopback_registry}/${project_path}"
image_tag="${loopback_repository}:sha-${CI_COMMIT_SHA}"
# From here on no step can be handed the project registry's name.
export CI_REGISTRY_IMAGE="$loopback_repository"
export CI_REGISTRY="$loopback_registry"

# Named up front and removed by that name, so a `docker run` that created the
# container and then failed (a port already bound, a start that died after the
# create) still leaves nothing behind. "No such container" is ignored.
registry_name="orbit-rehearsal-registry-${CI_PIPELINE_ID:-local}-${CI_JOB_ID:-$$}"
registry_attempted=""
key_dir=""
step_output=""
cleanup() {
  [[ -z "$registry_attempted" ]] || docker rm --force "$registry_name" > /dev/null 2>&1 || :
  [[ -z "$key_dir" ]] || rm -rf -- "$key_dir"
  [[ -z "$step_output" ]] || rm -f -- "$step_output"
}
trap cleanup EXIT

# --- 1. Load, the disposable registry, push and record -----------------------
docker load --input "$image_archive" > /dev/null || step_failed 'docker load'

# Bound to loopback only, like scripts/ci/start-installer-registry.sh's: this
# registry exists for this job and is thrown away with it.
registry_attempted=1
docker run --detach --name "$registry_name" --publish "${loopback_registry}:5000" \
  "$ORBIT_INSTALLER_REGISTRY_IMAGE" > /dev/null ||
  step_failed 'start the disposable registry'
ready=""
for _ in $(seq 1 30); do
  if curl --silent --fail --output /dev/null "http://${loopback_registry}/v2/"; then
    ready=1
    break
  fi
  sleep 1
done
[[ -n "$ready" ]] || fail "step start the disposable registry failed: it did not answer at http://${loopback_registry}/v2/"

docker tag "$ORBIT_IMAGE_TAG" "$image_tag" || step_failed 'docker tag'

step_output="$(mktemp "${TMPDIR:-/tmp}/publish-rehearsal-output.XXXXXX")"
IMAGE_TAG="$image_tag" TESTED_IMAGE_ID="$ORBIT_IMAGE_ID" GITHUB_OUTPUT="$step_output" \
  bash "${repo_root}/scripts/ci/publish-image.sh" ||
  step_failed publish-image
digest="$(sed -n 's/^digest=//p' "$step_output" | tail -n 1)"
[[ "$digest" =~ $ORBIT_DIGEST_PATTERN ]] ||
  fail "step publish-image failed: it reported no immutable digest (got ${digest:-<nothing>})"

policy_version="$(bash "${repo_root}/scripts/ci/policy-version.sh")" || step_failed policy-version
bash "${repo_root}/scripts/ci/gitlab-record-tested-image.sh" \
  "${loopback_repository}@${digest}" "$digest" "$policy_version" ||
  step_failed gitlab-record-tested-image

# --- 2. The throwaway key pair -----------------------------------------------
cosign_cmd="${ORBIT_COSIGN:-}"
if [[ -z "$cosign_cmd" ]]; then
  cosign_cmd="$(bash "${repo_root}/scripts/ci/ensure-cosign.sh")" || step_failed 'ensure-cosign'
fi
export ORBIT_COSIGN="$cosign_cmd"

key_dir="$(mktemp -d "${TMPDIR:-/tmp}/publish-rehearsal-key.XXXXXX")"
case "${key_dir}/" in
  "${repo_root}/"* | "${CI_PROJECT_DIR%/}/"*)
    fail "the throwaway key directory ${key_dir} is inside the checkout; set TMPDIR outside it" ;;
esac
throwaway_password="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
[[ "${#throwaway_password}" -eq 48 ]] || fail 'could not make a random password for the throwaway key'
(cd "$key_dir" && COSIGN_PASSWORD="$throwaway_password" "$cosign_cmd" generate-key-pair > /dev/null) ||
  step_failed generate-key-pair
[[ -f "${key_dir}/cosign.key" && -f "${key_dir}/cosign.pub" ]] || step_failed generate-key-pair

# --- 3. The attestation ------------------------------------------------------
# supply_chain_image is an optional need. Where it skipped (a lane, a reuse
# verdict) it hands over no SBOM, or at most an empty file: both are "no SBOM",
# and the attestation is made without one.
sbom_file="${CI_PROJECT_DIR}/.orbit-supply-chain/image.spdx.json"
if [[ -s "$sbom_file" ]]; then
  COSIGN_PRIVATE_KEY="${key_dir}/cosign.key" COSIGN_PASSWORD="$throwaway_password" ORBIT_SBOM_FILE="$sbom_file" \
    bash "${repo_root}/scripts/ci/attest-tested-image.sh" "${loopback_repository}@${digest}" "$digest" ||
    step_failed attest-tested-image
else
  COSIGN_PRIVATE_KEY="${key_dir}/cosign.key" COSIGN_PASSWORD="$throwaway_password" \
    bash "${repo_root}/scripts/ci/attest-tested-image.sh" "${loopback_repository}@${digest}" "$digest" ||
    step_failed attest-tested-image
fi

# --- 4. The release manifest -------------------------------------------------
launcher_tag="$(bash "${repo_root}/scripts/ci/read-launcher-pin.sh" tag)" || step_failed read-launcher-pin
launcher_commit="$(bash "${repo_root}/scripts/ci/read-launcher-pin.sh" commit)" || step_failed read-launcher-pin
version="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' "${loopback_repository}@${digest}")" ||
  step_failed 'read the image version label'
manifest_file="${repo_root}/.orbit-supply-chain/orbit-release-manifest.json"
CI_COMMIT_BRANCH=preview \
ORBIT_VERSION="$version" \
ORBIT_LAUNCHER_TAG="$launcher_tag" \
ORBIT_LAUNCHER_COMMIT="$launcher_commit" \
ORBIT_LAUNCHER_AMD64_ARCHIVE="${CI_PROJECT_DIR}/.orbit-launcher-artifacts/orbit-launcher_linux_amd64.tar.gz" \
ORBIT_LAUNCHER_ARM64_ARCHIVE="${CI_PROJECT_DIR}/.orbit-launcher-artifacts/orbit-launcher_linux_arm64.tar.gz" \
  bash "${repo_root}/scripts/ci/write-release-manifest.sh" "$loopback_repository" "$digest" ||
  step_failed write-release-manifest

# --- 5. Its signature --------------------------------------------------------
COSIGN_PRIVATE_KEY="${key_dir}/cosign.key" COSIGN_PASSWORD="$throwaway_password" \
  bash "${repo_root}/scripts/ci/sign-release-manifest.sh" "$manifest_file" "$digest" ||
  step_failed sign-release-manifest

# --- 6. Publication, into the disposable registry ----------------------------
CI_COMMIT_BRANCH=preview \
ORBIT_PUBLISH_REHEARSAL=true \
ORBIT_REHEARSAL_PUBLIC_KEY="${key_dir}/cosign.pub" \
ORBIT_RELEASE_MANIFEST_FILE="$manifest_file" \
  bash "${repo_root}/scripts/ci/publish-channel.sh" ||
  step_failed publish-channel

printf 'publish-rehearsal: all six publish steps passed for %s@%s (disposable registry, throwaway key)\n' \
  "$loopback_repository" "$digest"
