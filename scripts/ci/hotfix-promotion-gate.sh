#!/usr/bin/env bash
#
# The first job on a `preview` push (#2066, owner decisions 70a and 71a): decides
# whether this push is a merged `hotfix/*` branch whose tip already passed its
# own pipeline, and hands the answer on as a dotenv variable, HOTFIX_PROMOTED.
# With "true", every test, build and publish job on the push ends at the top of
# its script (`.hotfix_promoted_skip` in .gitlab-ci.yml) and `publish_channel`
# moves the `preview` tag to the hotfix tip's own image. With "false" -- the
# answer for every other push, and for every doubt -- the full lane runs.
#
# It says "true" only when ALL of these hold, read from local git and the
# registry, never from the merge message or the merge request API:
#   - HEAD has exactly two parents, and P2 is the second;
#   - P2's tree is HEAD's tree (the merge added nothing of its own);
#   - the project registry has `sha-<P2>`, built by the hotfix branch's pipeline;
#   - that image's source-branch label is `hotfix/*` and its revision label is P2;
#   - scripts/ci/verify-validation-evidence.sh, unchanged, accepts the digest for
#     ORBIT_COMMIT=P2 and ORBIT_REF=<that label>. The evidence is signed only on
#     the protected signing runner, so a pass also proves the source was a
#     protected `hotfix/*` branch, and it carries the policy-version and
#     seven-day checks.
# It never mints evidence, tags an image or fails the pipeline: any error is
# "false", and the exit status is always 0.
#
# If it is not a promoted hotfix, a second question (#2127): is this the push
# after an empty back-merge, whose files `preview` already published? Then
# HOTFIX_PROMOTED is "true" as well, so the same jobs end early, and
# PREVIEW_ALREADY_PUBLISHED is "true", so `publish_channel` ends too: the tag is
# already right. It holds only when ALL of these do:
#   - HEAD has exactly two parents and both have HEAD's tree (with only the
#     first equal, the new tip must still be published before it goes to `main`);
#   - `:preview` names an image built from `preview` or `hotfix/*`, whose
#     revision R is an ancestor of HEAD, not HEAD itself, with HEAD's tree (on a
#     retry `:preview` may be this push's own image: nothing was published before);
#   - `sha-<R>` names the same digest;
#   - the same verifier accepts that digest for R and that branch.
#
# Inputs (environment):
#   CI_REGISTRY_IMAGE, CI_COMMIT_SHA  The project's registry repository and the
#                         pushed commit (predefined GitLab variables).
#   HOTFIX_GATE_ENV       Optional; where to write the dotenv, default
#                         hotfix-gate.env in the working directory.
#   ORBIT_VERIFY_SCRIPT   Optional (HOTFIX_VERIFY_SCRIPT is the same); the
#                         verifier to run, overridable only so tests can stub it.
#
# The caller must already be logged in to the registry.
set -uo pipefail

env_file="${HOTFIX_GATE_ENV:-hotfix-gate.env}"
[[ "$env_file" == /* ]] || env_file="${PWD}/${env_file}"

write_answer() {
  mkdir -p -- "$(dirname -- "$env_file")" 2> /dev/null
  printf 'HOTFIX_PROMOTED=%s\nPREVIEW_ALREADY_PUBLISHED=%s\n' "$1" "$2" > "$env_file" 2> /dev/null
}

say() { printf 'hotfix-promotion-gate: %s\n' "$1" >&2; }

# What both questions start from. Sets the caller's repo_root, head and parents;
# 1 when HEAD is not a two-parent merge or something cannot be read.
read_merge() {
  local line
  repo_root="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)" || return 1
  cd "$repo_root" || return 1
  # shellcheck source=scripts/release-metadata-patterns.sh
  source "${repo_root}/scripts/release-metadata-patterns.sh" || return 1
  # shellcheck source=scripts/ci/lib-digest.sh
  source "${repo_root}/scripts/ci/lib-digest.sh" || return 1

  [[ -n "${CI_REGISTRY_IMAGE:-}" ]] || { say "CI_REGISTRY_IMAGE is not set"; return 1; }
  head="${CI_COMMIT_SHA:-}"
  [[ "$head" =~ ^[0-9a-f]{40}$ ]] || { say "CI_COMMIT_SHA is not an exact commit"; return 1; }

  line="$(git rev-list --parents -n 1 "$head")" || { say "cannot read the parents of ${head}"; return 1; }
  read -r -a parents <<< "$line"
  [[ "${#parents[@]}" -eq 3 && "${parents[0]}" == "$head" ]] || { say "HEAD is not a two-parent merge commit"; return 1; }
}

# Prints the digest that tag $1 of the project's image names, or returns 1.
digest_of_tag() {
  local out found
  out="$(docker buildx imagetools inspect "${CI_REGISTRY_IMAGE}:$1" 2> /dev/null)" || { say "no image $1"; return 1; }
  found="$(printf '%s\n' "$out" | first_inspect_digest "$ORBIT_DIGEST_AWK_PATTERN")" || return 1
  [[ "$found" =~ $ORBIT_DIGEST_PATTERN ]] || { say "$1 resolves to no digest"; return 1; }
  printf '%s' "$found"
}

# Sets the caller's source_branch and revision from the labels of digest $1.
read_labels() {
  local pinned="${CI_REGISTRY_IMAGE}@$1"
  docker pull "$pinned" > /dev/null 2>&1 || return 1
  source_branch="$(docker image inspect --format '{{ index .Config.Labels "io.github.tomlawesome.orbit.source-branch" }}' "$pinned")" || return 1
  revision="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$pinned")" || return 1
}

# Runs the unchanged verifier for digest $1, built from commit $2 on branch $3.
evidence_holds() {
  ORBIT_IMAGE="$CI_REGISTRY_IMAGE" \
  ORBIT_DIGEST="$1" \
  ORBIT_COMMIT="$2" \
  ORBIT_REF="$3" \
    bash "${ORBIT_VERIFY_SCRIPT:-${HOTFIX_VERIFY_SCRIPT:-${repo_root}/scripts/ci/verify-validation-evidence.sh}}" >&2 || { say "the validation evidence for $2 was refused"; return 1; }
}

# Returns 0 only for a promoted hotfix; every other path returns 1.
promoted() {
  local repo_root head p2 digest source_branch revision
  local -a parents
  read_merge || return 1
  p2="${parents[2]}"
  [[ "$p2" =~ ^[0-9a-f]{40}$ ]] || return 1

  git diff --quiet "${p2}^{tree}" "${head}^{tree}" || { say "the merge's tree differs from its second parent ${p2:0:7}"; return 1; }

  digest="$(digest_of_tag "sha-${p2}")" || return 1
  read_labels "$digest" || return 1
  [[ "$source_branch" =~ ^hotfix/ ]] || { say "the image's source branch (${source_branch:-<none>}) is not hotfix/*"; return 1; }
  [[ "$revision" == "$p2" ]] || { say "the image's revision label (${revision:-<none>}) is not ${p2}"; return 1; }

  evidence_holds "$digest" "$p2" "$source_branch"
}

# Returns 0 only for an empty back-merge whose files `:preview` already holds.
already_published() {
  local repo_root head parent digest sha_digest source_branch revision
  local -a parents
  read_merge || return 1
  for parent in "${parents[@]:1}"; do
    git diff --quiet "${parent}^{tree}" "${head}^{tree}" || { say "the merge's tree differs from its parent ${parent:0:7}"; return 1; }
  done

  digest="$(digest_of_tag preview)" || return 1
  read_labels "$digest" || return 1
  [[ "$source_branch" == preview || "$source_branch" =~ ^hotfix/ ]] || { say "the :preview image's source branch (${source_branch:-<none>}) is not preview or hotfix/*"; return 1; }
  [[ "$revision" =~ ^[0-9a-f]{40}$ ]] || { say "the :preview image's revision label (${revision:-<none>}) is not an exact commit"; return 1; }
  [[ "$revision" != "$head" ]] || { say "the :preview image is this push's own, from an earlier run of this pipeline"; return 1; }
  git merge-base --is-ancestor "$revision" "$head" || { say "the :preview image's commit ${revision:0:7} is not in this merge's history"; return 1; }
  git diff --quiet "${revision}^{tree}" "${head}^{tree}" || { say "the merge's tree differs from the :preview image's commit ${revision:0:7}"; return 1; }
  sha_digest="$(digest_of_tag "sha-${revision}")" || return 1
  [[ "$sha_digest" == "$digest" ]] || { say "sha-${revision} and :preview name different images"; return 1; }

  evidence_holds "$digest" "$revision" "$source_branch"
}

# False first, so a crash anywhere below leaves the full lane.
write_answer false false
if (promoted); then
  write_answer true false
  say "promoted: the hotfix tip passed its own pipeline; this push skips what it proved"
elif (already_published); then
  write_answer true true
  say "an empty back-merge: preview already published these files, so this push builds, tests and publishes nothing"
else
  write_answer false false
  say "not a promoted hotfix or an empty back-merge: the full lane runs"
fi
exit 0
