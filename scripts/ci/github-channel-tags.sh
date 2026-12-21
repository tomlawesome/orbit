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
# Inputs (environment):
#   GITHUB_SHA         the commit this run publishes
#   GITHUB_REF_NAME    the branch (preview, or hotfix/<name>)
#   GITHUB_REPOSITORY  owner/name
#   GITHUB_OUTPUT      file the result is appended to
#   GH_TOKEN           read by `gh`; never printed
#   ORBIT_CHANNEL      the channel tag to move
#
# Output: one line `list=<space-separated tags>` appended to $GITHUB_OUTPUT. A
# failed or empty `gh` read exits non-zero and writes nothing: no list is better
# than a guessed one.
set -Eeuo pipefail

fail() { printf 'github-channel-tags: %s\n' "$1" >&2; exit 1; }

: "${GITHUB_SHA:?the commit being published is required}"
: "${GITHUB_REF_NAME:?the branch is required}"
: "${GITHUB_REPOSITORY:?the repository is required}"
: "${GITHUB_OUTPUT:?the output file is required}"
: "${ORBIT_CHANNEL:?the channel tag is required}"

api="repos/${GITHUB_REPOSITORY}"
head="$(gh api "${api}/branches/${GITHUB_REF_NAME}" --jq '.commit.sha')" || fail "could not read branch ${GITHUB_REF_NAME}"
head_tree="$(gh api "${api}/branches/${GITHUB_REF_NAME}" --jq '.commit.commit.tree.sha')" || fail "could not read the tree of ${GITHUB_REF_NAME}"
tree="$(gh api "${api}/commits/${GITHUB_SHA}" --jq '.commit.tree.sha')" || fail "could not read commit ${GITHUB_SHA}"
for value in "${head}" "${head_tree}" "${tree}"; do
  [[ "${value}" =~ ^[0-9a-f]{40}$ ]] || fail "GitHub gave no usable commit or tree id (got '${value}')"
done

tags="sha-${GITHUB_SHA}"
if [[ "${head}" == "${GITHUB_SHA}" || "${head_tree}" == "${tree}" ]]; then
  tags="${tags} ${ORBIT_CHANNEL}"
else
  printf '::warning::%s (tree %s) is no longer the head of %s (now %s, tree %s) and its tree differs; publishing only the sha- tag, not %s.\n' \
    "${GITHUB_SHA}" "${tree}" "${GITHUB_REF_NAME}" "${head}" "${head_tree}" "${ORBIT_CHANNEL}"
fi
printf 'list=%s\n' "${tags}" >> "${GITHUB_OUTPUT}"
