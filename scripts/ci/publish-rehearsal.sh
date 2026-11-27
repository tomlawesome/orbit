#!/usr/bin/env bash
#
# Publish rehearsal (#1231 item 1): runs the publish stage's own scripts, in
# the publish stage's order, so a preview push is never the first run of any
# of them. The v0.3.0 train failed twice in scripts that only ever ran there
# (#1228, #1230).
#
#   1. write-release-manifest.sh   against the given image and launcher/pin.json
#   2. sign-release-manifest.sh    with a THROWAWAY key pair made here
#   3. verify-release-manifest.sh  against that throwaway public key
#   4. publish-channel.sh          with ORBIT_PUBLISH_DRY_RUN=1, always
#
# It never publishes and never signs with a real key:
#   - publish-channel always runs in dry-run, which stops before its only
#     registry write; an ambient ORBIT_PUBLISH_DRY_RUN=0 is overridden.
#   - every ambient signing variable (ORBIT_SIGNING_DIR and every COSIGN_* and
#     SIGSTORE_* variable) is unset before any step runs, so a real key in the
#     environment cannot reach a step; the only key any step sees is the one
#     generated in a fresh temporary directory, which is removed on exit.
#   - it refuses to run at all where the signing runner's key mount exists.
#
# Fails closed: the first step that fails stops the run with
# "publish-rehearsal: step <name> failed".
#
# Usage:
#   scripts/ci/publish-rehearsal.sh <image-repository> <image-digest>
#
# Inputs (environment):
#   ORBIT_VERSION        The image's version label, passed through to step 1.
#   ORBIT_LAUNCHER_PIN   Optional; path to the launcher pin, default
#                        launcher/pin.json. Its "tag" and "commit" become
#                        ORBIT_LAUNCHER_TAG and ORBIT_LAUNCHER_COMMIT.
#   ORBIT_COSIGN         Optional; the cosign command, used here to generate
#                        the throwaway key pair and passed to every step.
#                        Default: the pin from scripts/ci/ensure-cosign.sh.
#   ORBIT_RELEASE_MANIFEST_FILE  Optional; where step 1 writes the manifest,
#                        default .orbit-supply-chain/orbit-release-manifest.json.
#   ORBIT_REHEARSAL_WRITE_SCRIPT, ORBIT_REHEARSAL_SIGN_SCRIPT,
#   ORBIT_REHEARSAL_VERIFY_SCRIPT, ORBIT_REHEARSAL_PUBLISH_SCRIPT
#                        Optional; the step scripts, overridable only so tests
#                        can shim them. Real use always takes scripts/ci/*.sh.
#   Everything else each step reads (CI_COMMIT_SHA, CI_COMMIT_BRANCH,
#   CI_REGISTRY_IMAGE, the launcher archives, ORBIT_EVIDENCE_FILE) passes
#   through to it unchanged.
set -Eeuo pipefail

repo_root="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
cd "${repo_root}"

fail() { printf 'publish-rehearsal: %s\n' "$1" >&2; exit 1; }
step_failed() { printf 'publish-rehearsal: step %s failed\n' "$1" >&2; exit 1; }

image_repository="${1:-}"
image_digest="${2:-}"
[[ -n "$image_repository" ]] || fail 'an image repository is required as the first argument'
[[ -n "$image_digest" ]] || fail 'an image digest is required as the second argument'

# --- No real key, ever -------------------------------------------------------
# The signing runner's mount (docs/releasing.md, scripts/ci/ensure-cosign.sh):
# if it is here, this is the wrong machine for a rehearsal.
[[ ! -e /etc/orbit-signing ]] ||
  fail 'refusing to rehearse where the signing key mount /etc/orbit-signing exists; the rehearsal must never run with a real key in reach'
# Everything lib-signing.sh and cosign read a key or password from.
unset ORBIT_SIGNING_DIR
while IFS= read -r name; do
  unset "$name"
done < <(compgen -e | grep -E '^(COSIGN|SIGSTORE)_' || :)

# The rehearsal's publish step is a dry run whatever the caller set.
export ORBIT_PUBLISH_DRY_RUN=1

write_script="${ORBIT_REHEARSAL_WRITE_SCRIPT:-${repo_root}/scripts/ci/write-release-manifest.sh}"
sign_script="${ORBIT_REHEARSAL_SIGN_SCRIPT:-${repo_root}/scripts/ci/sign-release-manifest.sh}"
verify_script="${ORBIT_REHEARSAL_VERIFY_SCRIPT:-${repo_root}/scripts/ci/verify-release-manifest.sh}"
publish_script="${ORBIT_REHEARSAL_PUBLISH_SCRIPT:-${repo_root}/scripts/ci/publish-channel.sh}"
manifest_file="${ORBIT_RELEASE_MANIFEST_FILE:-${repo_root}/.orbit-supply-chain/orbit-release-manifest.json}"

# --- Launcher pin ------------------------------------------------------------
pin_file="${ORBIT_LAUNCHER_PIN:-${repo_root}/launcher/pin.json}"
[[ -f "$pin_file" ]] || fail "no launcher pin at ${pin_file}"
# shellcheck disable=SC2016 # the single quotes hold JavaScript, not shell
pin_fields="$(node -e '
  const pin = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const field = (value) => (typeof value === "string" ? value : "");
  process.stdout.write(`${field(pin.tag)}\n${field(pin.commit)}\n`);
' -- "$pin_file")" || fail "could not read ${pin_file} as JSON"
ORBIT_LAUNCHER_TAG="$(sed -n 1p <<< "$pin_fields")"
ORBIT_LAUNCHER_COMMIT="$(sed -n 2p <<< "$pin_fields")"
export ORBIT_LAUNCHER_TAG ORBIT_LAUNCHER_COMMIT

# --- Throwaway key pair ------------------------------------------------------
cosign_cmd="${ORBIT_COSIGN:-}"
if [[ -z "$cosign_cmd" ]]; then
  cosign_cmd="$(bash scripts/ci/ensure-cosign.sh)" || fail 'could not get the pinned cosign'
fi
export ORBIT_COSIGN="$cosign_cmd"

key_dir="$(mktemp -d "${TMPDIR:-/tmp}/publish-rehearsal-key.XXXXXX")"
trap 'rm -rf "$key_dir"' EXIT
throwaway_password="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"

(cd "$key_dir" && COSIGN_PASSWORD="$throwaway_password" "$cosign_cmd" generate-key-pair > /dev/null) ||
  step_failed generate-key-pair
[[ -f "${key_dir}/cosign.key" && -f "${key_dir}/cosign.pub" ]] || step_failed generate-key-pair

# --- The four steps, in the publish stage's order -----------------------------
bash "$write_script" "$image_repository" "$image_digest" ||
  step_failed write-release-manifest

COSIGN_PRIVATE_KEY="${key_dir}/cosign.key" COSIGN_PASSWORD="$throwaway_password" \
  bash "$sign_script" "$manifest_file" "$image_digest" ||
  step_failed sign-release-manifest

COSIGN_PUBLIC_KEY="${key_dir}/cosign.pub" \
  bash "$verify_script" "$manifest_file" ||
  step_failed verify-release-manifest

# Dry run: ORBIT_PUBLISH_DRY_RUN=1 is exported above and repeated here so the
# call itself shows it.
ORBIT_PUBLISH_DRY_RUN=1 COSIGN_PUBLIC_KEY="${key_dir}/cosign.pub" ORBIT_RELEASE_MANIFEST_FILE="$manifest_file" \
  bash "$publish_script" ||
  step_failed publish-channel

printf 'publish-rehearsal: all four publish steps passed for %s@%s (throwaway key, nothing published)\n' \
  "$image_repository" "$image_digest"
