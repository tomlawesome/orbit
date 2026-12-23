#!/usr/bin/env bash
#
# GitHub's half of the release handoff (#1824): waits for the published
# release handoff-<commit> that GitLab's handoff_to_github job fills and
# publishes (github-upload-handoff.sh) in the separate public handoff
# repository (GITHUB_HANDOFF_REPO, <owner>/orbit-handoff), downloads what this run needs from it, checks
# every file against handoff-complete.json, and checks GitLab's evidence
# against what this run knows on its own. It talks to GitHub's API only, and
# only reads (GET): no GitHub workflow connects to GitLab or writes to the
# handoff repository. For a commit with nothing to publish it also reads GHCR's
# public preview image, without a token.
#
# The release is a carrier and is not trusted. These checks keep a wrong or
# half-finished handoff from being acted on; the trust decision is the
# cryptographic one the caller makes next, with
# scripts/ci/verify-validation-evidence.sh and the committed cosign.pub.
#
# It refuses, rather than guessing, when:
#   - no published handoff-<commit> with a handoff-complete.json appears
#     within the wait budget (it polls until then, printing a line each
#     time). A draft is not there: GitLab publishes only once every file is up;
#   - more than one published release has that name;
#   - handoff-complete.json is not for this commit, or a file this run needs
#     is not listed in it, is not on the release, or differs from its listed
#     sha256 or size;
#   - the evidence names another commit, ref or pipeline, is malformed,
#     points outside GitLab's registry, or is older than seven days.
#
# The SBOM is not handed off: it travels inside the image as GitLab's signed
# spdxjson attestation, and the verifier extracts it (D-S6 43a, #1848).
#
# Inputs (environment):
#   GH_TOKEN            the run's own read-only token: the handoff repository
#                       is public, so reading it needs no write access
#                       (#1107, 21a); never printed
#   GITHUB_HANDOFF_REPO owner/name of the handoff repository; GITHUB_REPOSITORY
#                       is never read
#   GITHUB_API_URL      optional; default https://api.github.com
#   GITLAB_REGISTRY     optional; the registry host the evidence must point
#                       into, default GitLab's own. Compared as text only,
#                       never contacted.
#   ORBIT_COMMIT        the commit being published (GITHUB_SHA)
#   ORBIT_REF           the branch it was tested on
#   ORBIT_WAIT_MINUTES  optional; how long to wait for the handoff, default 120
#   ORBIT_POLL_SECONDS  optional; seconds between polls, default 60
#   ORBIT_EVIDENCE_DIR  optional; where to write the files, default
#                       .orbit-supply-chain
#   ORBIT_FETCH_IMAGE   optional; "1" also downloads orbit-image.oci.tar
#   ORBIT_FETCH_LAUNCHER_ASSETS
#                       optional; "1" also downloads the signed release
#                       manifest, its .sig and the two launcher archives
#                       (ADR-0031 #8/#9)
#   ORBIT_ALLOW_ALREADY_PUBLISHED
#                       optional; "1" accepts GitLab's word that this commit has
#                       nothing to publish (already-published.json, from
#                       handoff-already-published.sh, #2127), if the checkout
#                       shows a two-parent merge whose second parent has its
#                       tree, and GHCR's preview image was built from that tree
#                       (or a newer commit owns the tag). Needs both parents in
#                       the checkout, crane on PATH and the two inputs below.
#                       Without it the file is ignored, and the missing evidence
#                       refused.
#   ORBIT_SOURCE_REPO   for that check only: owner/name of Orbit's own repository
#   ORBIT_GHCR_IMAGE    for that check only: the public image, without a tag
#
# Outputs (appended to $GITHUB_OUTPUT when set, and only once every check has
# passed): digest, source_reference, pipeline_url, evidence; with
# ORBIT_FETCH_IMAGE=1, image_archive; with ORBIT_FETCH_LAUNCHER_ASSETS=1,
# release_manifest, release_manifest_sig, launcher_amd64_archive,
# launcher_arm64_archive. When there is nothing to publish, only
# already_published=true.
set -Eeuo pipefail

fail() { printf 'github-await-handoff: %s\n' "$1" >&2; exit 1; }

# shellcheck source=scripts/release-metadata-patterns.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../release-metadata-patterns.sh"
# shellcheck source=scripts/ci/lib-github-handoff.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/lib-github-handoff.sh"

readonly COMPLETE=handoff-complete.json
readonly EVIDENCE=gitlab-tested-image.json
readonly IMAGE=orbit-image.oci.tar
readonly ALREADY=already-published.json
# For the two small JSON files; the image and the launcher files have no limit.
readonly MAX_JSON_BYTES=1048576

: "${GH_TOKEN:?a GitHub token that can read the handoff repository is required}"
: "${ORBIT_COMMIT:?the commit to publish is required}"
: "${ORBIT_REF:?the tested ref is required}"
# The name GitLab's registry goes by in the evidence. Only compared with the
# evidence below: nothing here connects to it.
registry="${GITLAB_REGISTRY:-registry.tomlawson.io}"

[[ "$ORBIT_COMMIT" =~ ^[0-9a-f]{40}$ ]] || fail "ORBIT_COMMIT is not an exact commit SHA: ${ORBIT_COMMIT}"
[[ "$ORBIT_REF" =~ ^[A-Za-z0-9._/-]+$ ]] || fail "ORBIT_REF is not a plain ref name: ${ORBIT_REF}"
[[ "$registry" =~ ^[A-Za-z0-9._-]+(:[0-9]+)?$ ]] || fail "GITLAB_REGISTRY is not a registry host: ${registry}"

wait_minutes="${ORBIT_WAIT_MINUTES:-120}"
[[ "$wait_minutes" =~ ^[0-9]+$ ]] || fail "ORBIT_WAIT_MINUTES is not a whole number: ${wait_minutes}"
poll_seconds="${ORBIT_POLL_SECONDS:-60}"
[[ "$poll_seconds" =~ ^[0-9]+$ ]] || fail "ORBIT_POLL_SECONDS is not a whole number: ${poll_seconds}"
evidence_dir="${ORBIT_EVIDENCE_DIR:-.orbit-supply-chain}"
fetch_image="${ORBIT_FETCH_IMAGE:-}"
fetch_launcher="${ORBIT_FETCH_LAUNCHER_ASSETS:-}"

wanted=("$EVIDENCE")
if [[ "$fetch_image" == 1 ]]; then wanted+=("$IMAGE"); fi
launcher=(orbit-release-manifest.json orbit-release-manifest.json.sig
  orbit-launcher_linux_amd64.tar.gz orbit-launcher_linux_arm64.tar.gz)
if [[ "$fetch_launcher" == 1 ]]; then wanted+=("${launcher[@]}"); fi

gh_init "$GH_TOKEN"
tag="handoff-${ORBIT_COMMIT}"

# Poll until the release is published and carries handoff-complete.json, which
# GitLab uploads last. A draft is ignored: a read-only token is not shown one
# anyway, and GitLab publishes only once every file is up.
#
# A failed read while waiting is "not yet" (#1848 SEC-D-S4): one brief GitHub
# error must not end a wait of up to two hours. Three failed polls in a row end
# it at once, so a lasting fault (a revoked token, a wrong repository) is
# reported within minutes, not at the deadline.
readonly MAX_FAILED_POLLS=3
failed_polls=0
read_error="${gh_tmp}/read-error"
deadline=$((SECONDS + wait_minutes * 60))
while :; do
  if releases="$(gh_releases 2>"$read_error")" &&
    mine="$(awk -F '\t' -v tag="$tag" '$2 == tag && $3 == "false"' <<< "$releases")" &&
    found="$(grep -c . <<< "$mine" || :)" &&
    { ((found <= 1)) || fail "${found} published releases are named ${tag}; refusing to pick one"; } &&
    { ((found == 0)) || {
      release_id="$(cut -f1 <<< "$mine")"
      [[ "$release_id" =~ ^[0-9]+$ ]] || fail "GitHub gave no release id for ${tag}"
      assets="$(gh_assets "$release_id" 2>"$read_error")"
    }; }; then
    failed_polls=0
    if ((found == 1)); then
      awk -F '\t' -v c="$COMPLETE" '$2 == c { found = 1 } END { exit !found }' <<< "$assets" && break
      waiting="${tag} has no ${COMPLETE} yet"
    else
      waiting="no published ${tag} in ${gh_repo} yet"
    fi
  else
    failed_polls=$((failed_polls + 1))
    last_error="$(tail -n 1 "$read_error" 2>/dev/null || :)"
    ((failed_polls < MAX_FAILED_POLLS)) ||
      fail "GitHub could not be read ${MAX_FAILED_POLLS} polls in a row: ${last_error:-no error text}"
    waiting="GitHub could not be read (${failed_polls} of ${MAX_FAILED_POLLS} in a row): ${last_error:-no error text}"
  fi
  if ((SECONDS >= deadline)); then
    fail "gave up after ${wait_minutes} minutes: ${waiting}. GitLab's handoff_to_github job for ${ORBIT_COMMIT} uploads it last; if that job failed, retry it on GitLab, then re-run this with \`gh run rerun <id> --failed\`"
  fi
  printf 'Waiting: %s.\n' "$waiting"
  sleep "$poll_seconds"
done
printf 'Found %s with %s.\n' "$tag" "$COMPLETE"

asset_id() { awk -F '\t' -v n="$1" '$2 == n { print $1; exit }' <<< "$assets"; }

# Downloads one asset by its API URL, so every request goes to GitHub's API
# for the handoff repository. GitHub answers with a redirect to its storage host;
# curl drops the Authorization header when it follows a redirect to another
# host, so the token goes to GitHub's API only.
download() { # $1 asset name, $2 destination, $3 optional size limit in bytes
  local id
  local -a limit=()
  if [[ -n "${3:-}" ]]; then limit=(--max-filesize "$3"); fi
  id="$(asset_id "$1")"
  [[ "$id" =~ ^[0-9]+$ ]] || fail "$1 is listed in ${COMPLETE} but is not on ${tag}"
  gh_curl --location --max-time 1800 --retry 2 --retry-delay 3 "${limit[@]}" \
    --header 'Accept: application/octet-stream' \
    --output "$2" "${gh_api}/repos/${gh_repo}/releases/assets/${id}" ||
    fail "could not download $1 from ${tag}"
  # curl before 8.4 applies --max-filesize only to a length the server declared.
  [[ -z "${3:-}" ]] || (($(stat -c %s "$2") <= $3)) || fail "$1 on ${tag} is over the ${3} bytes allowed"
}

download "$COMPLETE" "${gh_tmp}/${COMPLETE}" "$MAX_JSON_BYTES"
complete="${gh_tmp}/${COMPLETE}"
[[ "$(json 'typeof input === "object" && input !== null && !Array.isArray(input) && Array.isArray(input.assets)' < "$complete" || :)" == true ]] ||
  fail "${COMPLETE} is not a JSON object with an assets list"
listed_commit="$(json 'input.commit' < "$complete")"
[[ "$listed_commit" == "$ORBIT_COMMIT" ]] || fail "${COMPLETE} is for commit ${listed_commit:-<missing>}, not ${ORBIT_COMMIT}"
pipeline_url="$(json 'input.pipelineUrl' < "$complete")"
[[ "$pipeline_url" =~ ^https://[A-Za-z0-9._:/-]+/pipelines/([0-9]+)$ ]] ||
  fail "${COMPLETE} names no GitLab pipeline URL: ${pipeline_url:-<missing>}"
handoff_pipeline="${BASH_REMATCH[1]}"

# GitLab's word that there is nothing to publish replaces the files wanted.
already=""
if [[ "${ORBIT_ALLOW_ALREADY_PUBLISHED:-}" == 1 ]]; then
  already="$(json 'input.assets.some((a) => a && a.name === arg)' "$ALREADY" < "$complete")"
  if [[ "$already" == true ]]; then wanted=("$ALREADY"); fi
fi

# Each wanted file: listed once, on the release, and the same bytes as listed.
# Downloaded beside its final name and moved there only once it checks out.
mkdir -p "$evidence_dir"
for name in "${wanted[@]}"; do
  # shellcheck disable=SC2016 # a JavaScript template literal, not shell
  entry="$(json 'input.assets.filter((a) => a && a.name === arg).map((a) => `${a.sha256} ${a.size}`)' "$name" < "$complete")"
  [[ -n "$entry" ]] || fail "${COMPLETE} does not list ${name}"
  [[ "$entry" != *$'\n'* ]] || fail "${COMPLETE} lists ${name} more than once"
  read -r want_sha want_size <<< "$entry"
  [[ "$want_sha" =~ ^[0-9a-f]{64}$ && "$want_size" =~ ^[0-9]+$ ]] || fail "${COMPLETE} lists ${name} without a sha256 and size"
  partial="${evidence_dir}/${name}.partial"
  size_limit=""
  if [[ "$name" == "$ALREADY" ]]; then
    size_limit="$MAX_JSON_BYTES"
    # The digit count first: a longer number could wrap in shell arithmetic.
    [[ "${#want_size}" -le "${#MAX_JSON_BYTES}" ]] && ((10#$want_size <= MAX_JSON_BYTES)) ||
      fail "${COMPLETE} lists ${name} as ${want_size} bytes, more than the ${MAX_JSON_BYTES} allowed"
  fi
  download "$name" "$partial" "$size_limit"
  got_sha="$(sha256sum < "$partial" | cut -d' ' -f1)"
  got_size="$(stat -c %s "$partial")"
  if [[ "$got_sha" != "$want_sha" || "$got_size" != "$want_size" ]]; then
    rm -f "$partial"
    fail "${name} on ${tag} is not the file GitLab listed (sha256 ${got_sha}, ${got_size} bytes; listed ${want_sha}, ${want_size} bytes)"
  fi
  mv -f "$partial" "${evidence_dir}/${name}"
done

# One look at GHCR for a commit with nothing to publish (gate 2, #2128). Returns
# 0 with ghcr_reason set when `:preview` holds this tree or a newer commit owns
# the tag, 1 with `waiting` set when it does not yet, and 2 when something could
# not be read, with the error in $read_error.
ghcr_look() {
  local config revision_tree branch head head_tree relation
  : > "$read_error"
  # Public, so without the token: crane never sees it.
  config="$(env -u GH_TOKEN timeout 120 crane config "${ghcr_image}:preview" 2> "$read_error")" || return 2
  revision="$(json 'input?.config?.Labels?.[arg]' org.opencontainers.image.revision <<< "$config")" || revision=""
  [[ "$revision" =~ ^[0-9a-f]{40}$ ]] || {
    printf '%s:preview names no exact commit as its revision\n' "$ghcr_image" > "$read_error"
    return 2
  }
  revision_tree="$(gh_get "${source_api}/git/commits/${revision}" 2> "$read_error" | json 'input?.tree?.sha')" || return 2
  [[ "$revision_tree" =~ ^[0-9a-f]{40}$ ]] || {
    printf 'GitHub gave no tree for commit %s\n' "$revision" > "$read_error"
    return 2
  }
  if [[ "$revision_tree" == "$own_tree" ]]; then
    ghcr_reason="GHCR's preview image was built from the same files, at ${revision}"
    return 0
  fi
  # One read for the head and its tree, so both describe the same commit.
  branch="$(gh_get "${source_api}/branches/${ORBIT_REF}" 2> "$read_error" |
    json '`${input?.commit?.sha} ${input?.commit?.commit?.tree?.sha}`')" || return 2
  read -r head head_tree <<< "$branch" || :
  [[ "$head" =~ ^[0-9a-f]{40}$ && "$head_tree" =~ ^[0-9a-f]{40}$ ]] || {
    printf 'GitHub gave no commit and tree for branch %s\n' "$ORBIT_REF" > "$read_error"
    return 2
  }
  if [[ "$head" != "$ORBIT_COMMIT" && "$head_tree" != "$own_tree" ]]; then
    # A stale answer names an older head, so GitHub must say this commit is an
    # ancestor of the one it gave.
    relation="$(gh_get "${source_api}/compare/${ORBIT_COMMIT}...${head}?per_page=1" 2> "$read_error" |
      json 'typeof input?.status === "string" ? input.status : ""')" || return 2
    case "$relation" in
      ahead)
        ghcr_reason="${ORBIT_REF} has moved on to ${head}, whose own run owns the preview tag"
        return 0
        ;;
      behind | diverged)
        waiting="GHCR's preview image is still the build of ${revision}, and GitHub names ${head} as the head of ${ORBIT_REF}, which does not contain ${ORBIT_COMMIT}"
        return 1
        ;;
      *)
        printf 'GitHub did not say how %s relates to %s\n' "$head" "$ORBIT_COMMIT" > "$read_error"
        return 2
        ;;
    esac
  fi
  waiting="GHCR's preview image is still the build of ${revision}, whose files are not those of ${ORBIT_COMMIT}"
  return 1
}

# GitLab's word that there is nothing to publish is not taken alone. The merge
# must have added nothing to the branch it merged, and GHCR must hold a build of
# these files: if the earlier build's own GitHub run failed, this run is the last
# one that could say so. That run may still be going, so this waits for it within
# the same budget.
if [[ "$already" == true ]]; then
  note="${evidence_dir}/${ALREADY}"
  noted_commit="$(json 'input?.commit' < "$note")" || fail "${ALREADY} is not readable JSON"
  [[ "$noted_commit" == "$ORBIT_COMMIT" ]] || fail "${ALREADY} is for commit ${noted_commit:-<missing>}, not ${ORBIT_COMMIT}"
  [[ "$(json 'input.alreadyPublished === true' < "$note")" == true ]] || fail "${ALREADY} does not say alreadyPublished: true"
  parents_line="$(git rev-list --parents -n 1 "$ORBIT_COMMIT")" || fail "cannot read the parents of ${ORBIT_COMMIT}"
  read -r -a parents <<< "$parents_line"
  [[ "${#parents[@]}" -eq 3 ]] || fail "${ALREADY} is only for a two-parent merge, and ${ORBIT_COMMIT} is not one"
  git diff --quiet "${parents[2]}^{tree}" "${ORBIT_COMMIT}^{tree}" ||
    fail "${ALREADY} says there is nothing to publish, but the files of ${ORBIT_COMMIT} are not those of ${parents[2]}, the branch it merged"
  own_tree="$(git rev-parse --verify "${ORBIT_COMMIT}^{tree}")" || fail "cannot read the tree of ${ORBIT_COMMIT}"

  [[ "${ORBIT_SOURCE_REPO:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] ||
    fail "ORBIT_SOURCE_REPO is not owner/name (Orbit's own repository): ${ORBIT_SOURCE_REPO:-<unset>}"
  source_api="${gh_api}/repos/${ORBIT_SOURCE_REPO}"
  ghcr_image="${ORBIT_GHCR_IMAGE:-}"
  ghcr_image="${ghcr_image,,}"
  [[ "$ghcr_image" =~ ^[a-z0-9][a-z0-9.-]*(:[0-9]+)?(/[a-z0-9][a-z0-9._-]*)+$ ]] ||
    fail "ORBIT_GHCR_IMAGE is not an image name without a tag: ${ORBIT_GHCR_IMAGE:-<unset>}"

  failed_polls=0
  while :; do
    look=0
    ghcr_look || look=$?
    ((look != 0)) || break
    if ((look == 2)); then
      failed_polls=$((failed_polls + 1))
      last_error="$(tail -n 1 "$read_error" 2>/dev/null || :)"
      waiting="whether GHCR has the build could not be read (${failed_polls} of ${MAX_FAILED_POLLS} in a row): ${last_error:-no error text}"
      ((failed_polls < MAX_FAILED_POLLS)) || fail "$waiting"
    else
      failed_polls=0
    fi
    if ((SECONDS >= deadline)); then
      # A failed read says nothing about the earlier build, so blames nothing.
      ((look != 2)) || fail "gave up after ${wait_minutes} minutes: ${waiting}. Rerun this run (\`gh run rerun <id> --failed\`)"
      fail "gave up after ${wait_minutes} minutes: ${waiting}. The GitHub run of the earlier build probably failed: rerun that one first (\`gh run rerun <id> --failed\`), then this one. If the preview image is a newer hotfix's, nothing failed; docs/releasing.md has both cases"
    fi
    printf 'Waiting: %s.\n' "$waiting"
    sleep "$poll_seconds"
  done

  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then printf 'already_published=true\n' >> "$GITHUB_OUTPUT"; fi
  printf 'Nothing to publish: %s only merged files already published (%s); %s.\n' "$ORBIT_COMMIT" "$pipeline_url" "$ghcr_reason"
  exit 0
fi

# Every field the publisher will act on, checked against what this run knows
# independently.
evidence="${evidence_dir}/${EVIDENCE}"
[[ "$(json 'typeof input === "object" && input !== null && !Array.isArray(input)' < "$evidence" || :)" == true ]] ||
  fail "${EVIDENCE} is not a JSON object"
field() { json 'input[arg]' "$1" < "$evidence"; }
recorded_commit="$(field commit)"
recorded_ref="$(field ref)"
recorded_pipeline="$(field pipelineId)"
digest="$(field imageDigest)"
source_reference="$(field imageReference)"
recorded_at="$(field recordedAt)"

[[ "$recorded_commit" == "$ORBIT_COMMIT" ]] || fail "evidence is for commit ${recorded_commit:-<missing>}, not ${ORBIT_COMMIT}"
[[ "$recorded_ref" == "$ORBIT_REF" ]] || fail "evidence is for ref ${recorded_ref:-<missing>}, not ${ORBIT_REF}"
[[ "$recorded_pipeline" == "$handoff_pipeline" ]] ||
  fail "evidence names pipeline ${recorded_pipeline:-<missing>}, but the handoff came from pipeline ${handoff_pipeline}"
[[ "$digest" =~ $ORBIT_DIGEST_PATTERN ]] || fail "evidence digest is not an immutable manifest digest: ${digest:-<missing>}"
[[ "$source_reference" == "${registry}/"*"@${digest}" && "$source_reference" =~ $ORBIT_REGISTRY_REFERENCE_PATTERN ]] ||
  fail "evidence image reference ${source_reference:-<missing>} is not ${registry}/...@${digest}"
[[ "$recorded_at" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] ||
  fail "evidence recordedAt is not a UTC timestamp: ${recorded_at:-<missing>}"
recorded_epoch="$(date -u -d "$recorded_at" +%s)"
now_epoch="$(date -u +%s)"
((now_epoch - recorded_epoch <= 7 * 24 * 3600)) || fail "evidence recorded at ${recorded_at} is older than seven days"
((recorded_epoch <= now_epoch + 300)) || fail "evidence recorded at ${recorded_at} is in the future"

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  {
    printf 'digest=%s\n' "$digest"
    printf 'source_reference=%s\n' "$source_reference"
    printf 'pipeline_url=%s\n' "$pipeline_url"
    printf 'evidence=%s\n' "$evidence"
    if [[ "$fetch_image" == 1 ]]; then
      printf 'image_archive=%s\n' "${evidence_dir}/${IMAGE}"
    fi
    if [[ "$fetch_launcher" == 1 ]]; then
      printf 'release_manifest=%s\n' "${evidence_dir}/${launcher[0]}"
      printf 'release_manifest_sig=%s\n' "${evidence_dir}/${launcher[1]}"
      printf 'launcher_amd64_archive=%s\n' "${evidence_dir}/${launcher[2]}"
      printf 'launcher_arm64_archive=%s\n' "${evidence_dir}/${launcher[3]}"
    fi
  } >> "$GITHUB_OUTPUT"
fi
printf 'github-await-handoff: %s tested as %s (%s)\n' "$ORBIT_COMMIT" "$source_reference" "$pipeline_url"
