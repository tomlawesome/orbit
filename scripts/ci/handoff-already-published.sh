#!/usr/bin/env bash
#
# Tells GitHub that a `preview` push has nothing to publish (#2127): a merged
# hotfix or an empty back-merge, as hotfix-promotion-gate.sh decided. GitHub's
# publish run for the commit would otherwise wait two hours for a handoff that
# never comes, and end red. The handoff_to_github job runs this in place of the
# real handoff.
#
# It hands over one file, already-published.json, through the usual
# github-upload-handoff.sh. GitHub does not take its word alone:
# github-await-handoff.sh also checks that the commit is a merge holding exactly
# the files of the branch it merged, and that GHCR has a build of them.
#
# Inputs (environment), all required, as github-upload-handoff.sh describes:
#   GITHUB_HANDOFF_TOKEN, GITHUB_HANDOFF_REPO, ORBIT_COMMIT, ORBIT_PIPELINE_URL
set -Eeuo pipefail

fail() { printf 'handoff-already-published: %s\n' "$1" >&2; exit 1; }

for name in GITHUB_HANDOFF_TOKEN GITHUB_HANDOFF_REPO ORBIT_COMMIT ORBIT_PIPELINE_URL; do
  [[ -n "${!name:-}" ]] || fail "${name} is not set (docs/releasing.md)"
done
[[ "$ORBIT_COMMIT" =~ ^[0-9a-f]{40}$ ]] || fail "ORBIT_COMMIT is not an exact commit SHA: ${ORBIT_COMMIT}"

dir="$(mktemp -d)"
trap 'rm -rf -- "$dir"' EXIT
printf '{"commit": "%s", "alreadyPublished": true}\n' "$ORBIT_COMMIT" > "${dir}/already-published.json"
ORBIT_HANDOFF_DIR="$dir" bash "$(dirname -- "${BASH_SOURCE[0]}")/github-upload-handoff.sh"
