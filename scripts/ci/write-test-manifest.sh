#!/usr/bin/env bash
#
# Writes a release manifest (ADR-0031 #1's schema) for a locally built,
# not-yet-published image, so a CI harness can hand install.sh an
# already-verified manifest via ORBIT_RELEASE_MANIFEST instead of install.sh
# self-fetching a signed manifest that does not exist yet for this image
# (ADR-0031 #7's "handed over already verified" path -- get-orbit.sh and the
# launcher use the same path for the real thing).
#
# Why not scripts/ci/write-release-manifest.sh: that script is the real
# publication-time writer, and refuses outside its own narrow context --
# CI_COMMIT_BRANCH must be preview/hotfix/*, and it needs the launcher
# archives, launcher pin and a semantic ORBIT_VERSION, none of which exist in
# an ordinary merge request pipeline. The harnesses this script serves
# (repair_journeys, acceptance, launcher_install_compat) run on every merge
# request and test a throwaway image with none of that context. install.sh
# itself, when handed ORBIT_RELEASE_MANIFEST directly, reads only the
# manifest's "digest" field (scripts/install.sh's manifest_field/
# resolved_reference) -- everything else in the schema is descriptive -- so
# this script fills the rest with fixed, schema-valid placeholder values
# instead of pretending to a real version, launcher pin or file set. The
# shape below matches write-release-manifest.sh's output field for field so
# the two are easy to compare by eye.
#
# Usage:
#   scripts/ci/write-test-manifest.sh <output-path> <image-repository> <image-digest>
#
# <image-repository> is the repository the harness's disposable registry
# serves (e.g. 127.0.0.1:5000/tomlawesome/orbit) -- written into the
# manifest's image.repository field for readability only; install.sh computes
# its own pull reference from ORBIT_REGISTRY/ORBIT_REPOSITORY and reads only
# the digest back out of the manifest.
# <image-digest> is the immutable "sha256:<64 hex>" digest the harness's own
# registry push just produced -- the same value install.sh will pull and then
# re-check against the registry's RepoDigests, so it must be the real digest
# of the exact image under test, not a tag.
#
# Output: writes <output-path> and prints it.
set -Eeuo pipefail

fail() { printf 'write-test-manifest: %s\n' "$1" >&2; exit 1; }

# shellcheck source=scripts/release-metadata-patterns.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../release-metadata-patterns.sh"

output="${1:-}"
image_repository="${2:-}"
image_digest="${3:-}"

[[ -n "$output" ]] || fail 'an output path is required as the first argument'
[[ -n "$image_repository" ]] || fail 'an image repository is required as the second argument'
[[ -n "$image_digest" ]] || fail 'an image digest is required as the third argument'
[[ "$image_digest" =~ $ORBIT_DIGEST_PATTERN ]] ||
  fail "image digest is not an immutable manifest digest: ${image_digest}"
[[ "$image_repository" =~ ^[A-Za-z0-9._-]+(:[0-9]+)?(/[A-Za-z0-9._-]+)+$ ]] ||
  fail "image repository is not a plain registry reference: ${image_repository}"

output_dir="$(dirname -- "$output")"
mkdir -p "$output_dir"

recorded_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
placeholder_sha="0000000000000000000000000000000000000000000000000000000000000000"
placeholder_sha="${placeholder_sha:0:64}"
placeholder_commit="0000000000000000000000000000000000000000"
# The harness builds its images as v0.0.0, so an update over one is in the
# window (#1667). An upgrade cell installs a real old release first, so it
# names that release in ORBIT_TEST_MANIFEST_UPDATE_FROM to put it in the
# window too (#1665). releases is the same list: install.sh's rule needs each
# installed version at an index below updateFrom's length.
update_from=(v0.0.0)
# An upgrade cell's candidate carries its real version, and the launcher's
# update test reads the manifest's version as what the app must report (#1749).
manifest_version="${ORBIT_TEST_MANIFEST_VERSION:-0.0.0-ci-test}"
if [[ -n "${ORBIT_TEST_MANIFEST_VERSION:-}" ]]; then
  [[ "$manifest_version" =~ $ORBIT_VERSION_PATTERN ]] ||
    fail "ORBIT_TEST_MANIFEST_VERSION holds ${manifest_version}, which is not a release version (vX.Y.Z)"
fi
IFS=', ' read -ra extras <<< "${ORBIT_TEST_MANIFEST_UPDATE_FROM:-}"
for extra in ${extras[@]+"${extras[@]}"}; do
  [[ -n "$extra" ]] || continue
  [[ "$extra" =~ $ORBIT_VERSION_PATTERN ]] ||
    fail "ORBIT_TEST_MANIFEST_UPDATE_FROM holds ${extra}, which is not a release version (vX.Y.Z)"
  [[ " ${update_from[*]} " == *" ${extra} "* ]] || update_from+=("$extra")
done
# A blocked starting release (#2113) is in releases but not updateFrom. An
# upgrade cell for one names the real newest releases, newest first, in
# ORBIT_TEST_MANIFEST_RELEASES, so install.sh sees the shape the real manifest
# has and names the stop; every updateFrom entry not in it follows. Unset,
# releases is updateFrom.
releases=()
IFS=', ' read -ra listed <<< "${ORBIT_TEST_MANIFEST_RELEASES:-}"
for entry in ${listed[@]+"${listed[@]}"} "${update_from[@]}"; do
  [[ -n "$entry" ]] || continue
  [[ "$entry" =~ $ORBIT_VERSION_PATTERN ]] ||
    fail "ORBIT_TEST_MANIFEST_RELEASES holds ${entry}, which is not a release version (vX.Y.Z)"
  [[ " ${releases[*]} " == *" ${entry} "* ]] || releases+=("$entry")
done
# Each entry matched the version pattern, so quoting is all JSON needs.
update_from_json="$(printf '"%s", ' "${update_from[@]}")"
update_from_json="[${update_from_json%, }]"
releases_json="$(printf '"%s", ' "${releases[@]}")"
releases_json="[${releases_json%, }]"
# blockedFrom (#2113 note 86732): {} unless releases were named, then the line
# the release writer (manifestListLines) gives those releases. Unset, releases
# is updateFrom, which holds no blocked release.
blocked_from_json="{}"
if [[ ${#listed[@]} -gt 0 ]]; then
  lists_module="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/upgrade-versions.mjs"
  # The module path goes in the environment: as argv[1] it would run the CLI.
  blocked_line="$(ORBIT_LISTS_MODULE="$lists_module" node --input-type=module -e '
    const { manifestListLines } = await import(process.env.ORBIT_LISTS_MODULE);
    process.stdout.write(manifestListLines(process.argv.slice(1))[2]);
  ' "${releases[@]}")" || fail "could not work out blockedFrom from ${lists_module}"
  [[ "$blocked_line" =~ ^\ \ \"blockedFrom\":\ (\{[^}]*\}),$ ]] ||
    fail "upgrade-versions.mjs gave an unexpected blockedFrom line: ${blocked_line}"
  blocked_from_json="${BASH_REMATCH[1]}"
fi

cat > "$output" <<JSON
{
  "schema": "https://tomlawson.io/schemas/orbit-release-manifest/v1",
  "version": "${manifest_version}",
  "updateFrom": ${update_from_json},
  "releases": ${releases_json},
  "blockedFrom": ${blocked_from_json},
  "channel": "ci-test",
  "commit": "${placeholder_commit}",
  "image": {
    "repository": "${image_repository}",
    "digest": "${image_digest}"
  },
  "launcher": {
    "tag": "v0.0.0",
    "commit": "${placeholder_commit}"
  },
  "files": {
    "orbit-launcher_linux_amd64.tar.gz": "sha256:${placeholder_sha}",
    "orbit-launcher_linux_arm64.tar.gz": "sha256:${placeholder_sha}",
    "install.sh": "sha256:${placeholder_sha}",
    "get-orbit.sh": "sha256:${placeholder_sha}"
  },
  "recordedAt": "${recorded_at}"
}
JSON

printf 'write-test-manifest: wrote %s for %s@%s\n' "$output" "$image_repository" "$image_digest"
