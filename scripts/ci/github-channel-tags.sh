#!/usr/bin/env bash
#
# Decides which GHCR tags a publish run may take (#2130). It runs inside the
# locked publish job, right before the channel tag moves, so two runs cannot
# interleave the check.
#
# Every run gets `sha-<commit>`. The channel tag (ORBIT_CHANNEL) goes only to a
# run whose commit is still the head of the branch, or whose tree equals the
# head's: a back-merge that changed no file leaves the content the same, so the
# older run may still move the tag. A head with a different tree means a newer
# commit owns the channel; this run publishes its sha- tag only and says so.
#
# Same tree, but not the head (#2134): the head's own run may already have
# moved the channel tag, and this late run must not take it back. So GHCR is
# asked for the digest of `sha-<head>` and, if there is one, of the channel tag.
#   - `sha-<head>` has no image: this run takes the channel tag (a back-merge
#     that never publishes must not leave the tag behind, #2130).
#   - The channel tag names the head's image: this run publishes its sha- tag
#     only and warns, naming both commits.
#   - The channel tag names another image, or is missing: the head's run failed
#     before it moved the tag, so this run takes it.
# "No image" is MANIFEST_UNKNOWN or `404 Not Found` from crane about that very
# tag; any other failure, or an answer that is not sha256:<64 hex>, exits
# non-zero before anything is written. GHCR is not asked when this commit is
# the head or the trees differ.
#
# Inputs (environment):
#   GITHUB_SHA         the commit this run publishes
#   GITHUB_REF_NAME    the branch (preview, or hotfix/<name>)
#   GITHUB_REPOSITORY  owner/name
#   GITHUB_OUTPUT      file the result is appended to
#   GH_TOKEN           read by `gh`; never printed
#   ORBIT_CHANNEL      the channel tag to move
#   ORBIT_IMAGE        ghcr.io/<owner>/<name>, the image `crane digest` asks
#                      about; crane must be on PATH and logged in
#
# Output: one line `list=<space-separated tags>` appended to $GITHUB_OUTPUT. A
# failed or empty `gh` read exits non-zero and writes nothing: no list is better
# than a guessed one.
set -Eeuo pipefail

repo_root="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
# shellcheck source=scripts/release-metadata-patterns.sh
source "${repo_root}/scripts/release-metadata-patterns.sh"

fail() { printf 'github-channel-tags: %s\n' "$1" >&2; exit 1; }

# Prints the digest a tag names on GHCR, or nothing when the tag has no image.
# crane's stderr tells "not found" from every other failure; it is never printed.
image_digest() {
  local tag="$1" answer
  if answer="$(crane digest "${ORBIT_IMAGE}:${tag}" 2>"${err}")"; then
    [[ "${answer}" =~ ${ORBIT_DIGEST_PATTERN} ]] || fail "GHCR gave no usable digest for ${tag}"
    printf '%s' "${answer}"
  elif ! grep -qE "/manifests/${tag//./\\.}: .*(MANIFEST_UNKNOWN|404 Not Found)" "${err}"; then
    fail "could not ask GHCR whether ${tag} has an image"
  fi
}

: "${GITHUB_SHA:?the commit being published is required}"
: "${GITHUB_REF_NAME:?the branch is required}"
: "${GITHUB_REPOSITORY:?the repository is required}"
: "${GITHUB_OUTPUT:?the output file is required}"
: "${ORBIT_CHANNEL:?the channel tag is required}"
: "${ORBIT_IMAGE:?the image name is required}"

# The ref is printed into a workflow command below; accept only plain branch
# names, so this script is safe on its own, not only behind the wait script.
[[ "${GITHUB_REF_NAME}" =~ ^[A-Za-z0-9._/-]+$ ]] || fail "unexpected branch name"

api="repos/${GITHUB_REPOSITORY}"
# One read for the head and its tree, so both describe the same commit.
branch="$(gh api "${api}/branches/${GITHUB_REF_NAME}" --jq '.commit.sha + " " + .commit.commit.tree.sha')" || fail "could not read branch ${GITHUB_REF_NAME}"
read -r head head_tree <<<"${branch}" || true
head="${head:-}" head_tree="${head_tree:-}"
tree="$(gh api "${api}/commits/${GITHUB_SHA}" --jq '.commit.tree.sha')" || fail "could not read commit ${GITHUB_SHA}"
for value in "${head}" "${head_tree}" "${tree}"; do
  [[ "${value}" =~ ^[0-9a-f]{40}$ ]] || fail "GitHub gave no usable commit or tree id (got '${value}')"
done

err="$(mktemp)"
trap 'rm -f "${err}"' EXIT
tags="sha-${GITHUB_SHA}"
if [[ "${head}" == "${GITHUB_SHA}" ]]; then
  tags="${tags} ${ORBIT_CHANNEL}"
elif [[ "${head_tree}" == "${tree}" ]]; then
  head_digest="$(image_digest "sha-${head}")"
  channel_digest=""
  [[ -z "${head_digest}" ]] || channel_digest="$(image_digest "${ORBIT_CHANNEL}")"
  if [[ -n "${head_digest}" && "${channel_digest}" == "${head_digest}" ]]; then
    printf '::warning::%s has the same tree as %s, the head of %s, whose own run has already moved %s; publishing only the sha- tag.\n' \
      "${GITHUB_SHA}" "${head}" "${GITHUB_REF_NAME}" "${ORBIT_CHANNEL}"
  else
    tags="${tags} ${ORBIT_CHANNEL}"
  fi
else
  printf '::warning::%s (tree %s) is no longer the head of %s (now %s, tree %s) and its tree differs; publishing only the sha- tag, not %s.\n' \
    "${GITHUB_SHA}" "${tree}" "${GITHUB_REF_NAME}" "${head}" "${head_tree}" "${ORBIT_CHANNEL}"
fi
printf 'list=%s\n' "${tags}" >> "${GITHUB_OUTPUT}"
