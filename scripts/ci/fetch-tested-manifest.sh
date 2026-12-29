#!/usr/bin/env bash
#
# Fetches a tested commit's signed release manifest and its .sig (#2066): the
# record_image job of a pipeline for that commit wrote the manifest as an
# artifact, and the sign_evidence job of the same pipeline wrote the .sig
# (#2102); each is fetched from the job that publishes it. Used
# by publish-channel.sh (second-parent path) and promote-stable.sh, so the
# pipelines?sha= walk lives in one place. A branch-ref artifact URL would not
# do: a hotfix branch may be deleted when it merges, and the newest pipeline on
# `preview` has no manifest after an empty back-merge (#2127). The commit's own
# pipelines are found instead.
#
# Usage:
#   scripts/ci/fetch-tested-manifest.sh <commit> <outdir> <header-file> [<expected-image.digest>]
#
# Writes <outdir>/orbit-release-manifest.json and
# <outdir>/orbit-release-manifest.json.sig. Exits non-zero, naming the commit,
# on any miss. Does not verify the signature: the caller runs
# verify-release-manifest.sh on the two files.
#
# <header-file> holds the credential header (JOB-TOKEN: or PRIVATE-TOKEN:), the
# caller's choice; it is sent as `--header @<file>` on every request, and no
# redirect is followed, so the token never goes to another host.
#
# With the optional fourth argument, a pipeline whose manifest names a
# different image.digest is skipped, and the next one is tried; if none
# matches, the message names each skipped pipeline's image.digest. A request
# that fails is reported as that, with curl's error, never as a missing job.
#
# Inputs (environment): CI_API_V4_URL, CI_PROJECT_ID.
set -Eeuo pipefail

fail() { printf 'fetch-tested-manifest: %s\n' "$1" >&2; exit 1; }

[[ "$#" -ge 3 && "$#" -le 4 ]] || fail "usage: fetch-tested-manifest.sh <commit> <outdir> <header-file> [<expected-image.digest>]"
commit="$1"
outdir="$2"
header_file="$3"
expected_digest="${4:-}"
: "${CI_API_V4_URL:?CI_API_V4_URL is not set}"
: "${CI_PROJECT_ID:?CI_PROJECT_ID is not set}"
[[ -f "$header_file" ]] || fail "header file ${header_file} does not exist"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || fail "not an exact commit SHA: ${commit}"
[[ -d "$outdir" ]] || fail "output folder ${outdir} does not exist"

project_api="${CI_API_V4_URL%/}/projects/${CI_PROJECT_ID}"
artifact_path=".orbit-supply-chain/orbit-release-manifest.json"
manifest_out="${outdir}/orbit-release-manifest.json"

# No --location: curl would send the token header on to whatever host a
# redirect named (#1679 D-SEC1a). 20 MB is far above any answer wanted here.
api_curl() {
  curl --silent --show-error --fail --max-time 60 --max-filesize 20000000 --header "@${header_file}" "$@"
}

pages="$(mktemp -d)" || fail "could not create a temporary folder"
trap 'rm -rf -- "$pages"' EXIT

# api_list <list url, with its query>: prints every page of a listing as one
# JSON array, following X-Next-Page until it is empty (#1990; the walk of
# carry-previous-release.sh). A failed request for any page is a failure. A
# next page that is not a later one is a failure too, never a loop.
api_list() {
  local page=1 next files=()
  while :; do
    : > "${pages}/headers" || return 1
    api_curl --dump-header "${pages}/headers" "${1}&page=${page}" > "${pages}/${page}.json" || return 1
    files+=("${pages}/${page}.json")
    next="$(tr -d '\r' < "${pages}/headers" | awk -F': *' 'tolower($1) == "x-next-page" { v = $2 } END { print v }')" || return 1
    [[ "$next" =~ ^[0-9]{1,9}$ ]] || break
    if ((10#$next <= page)); then
      printf 'fetch-tested-manifest: page %s of %s names page %s as the next one\n' "$page" "$1" "$next" >&2
      return 1
    fi
    page="$((10#$next))"
  done
  node -e 'const all=[];for(const f of process.argv.slice(1)){try{const p=JSON.parse(require("node:fs").readFileSync(f,"utf8"));if(Array.isArray(p))all.push(...p)}catch{}}process.stdout.write(JSON.stringify(all))' -- "${files[@]}"
}

pipelines="$(api_list "${project_api}/pipelines?sha=${commit}&per_page=100")" ||
  fail "could not list the pipelines of the tested commit ${commit} (curl's error is above)"

# Prints the id of the pipeline's successful job named $1, if any.
job_of() {
  node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d).find(x=>x.name===process.argv[1]&&x.status==="success");if(j)process.stdout.write(String(j.id))}catch{}})' -- "$1" 2> /dev/null || true
}
digest_of() {
  node -e 'try{const d=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(typeof d.image?.digest==="string"?d.image.digest:"")}catch{}' -- "$1" 2> /dev/null || true
}

found_job=false
skipped=()
unreadable=()
while IFS= read -r pipeline_id; do
  [[ "$pipeline_id" =~ ^[0-9]+$ ]] || continue
  jobs="$(api_list "${project_api}/pipelines/${pipeline_id}/jobs?per_page=100")" || {
    # Another pipeline may still hold the build; named below if none does.
    unreadable+=("pipeline ${pipeline_id}")
    continue
  }
  job_id="$(printf '%s' "$jobs" | job_of record_image)"
  [[ "$job_id" =~ ^[0-9]+$ ]] || continue
  found_job=true
  rm -f -- "$manifest_out" "${manifest_out}.sig"
  api_curl --output "$manifest_out" "${project_api}/jobs/${job_id}/artifacts/${artifact_path}" ||
    fail "could not download the release manifest of record_image job ${job_id} for the tested commit ${commit}"
  if [[ -n "$expected_digest" ]]; then
    got_digest="$(digest_of "$manifest_out")"
    if [[ "$got_digest" != "$expected_digest" ]]; then
      skipped+=("pipeline ${pipeline_id}: ${got_digest:-<none>}")
      rm -f -- "$manifest_out"
      continue
    fi
  fi
  # The .sig comes from the same pipeline's sign_evidence job; record_image
  # does not upload it.
  sign_job_id="$(printf '%s' "$jobs" | job_of sign_evidence)"
  [[ "$sign_job_id" =~ ^[0-9]+$ ]] || {
    rm -f -- "$manifest_out"
    fail "pipeline ${pipeline_id} of the tested commit ${commit} has a record_image manifest but no successful sign_evidence job, so the manifest's .sig cannot be fetched"
  }
  api_curl --output "${manifest_out}.sig" "${project_api}/jobs/${sign_job_id}/artifacts/${artifact_path}.sig" ||
    fail "could not download the .sig of the release manifest from sign_evidence job ${sign_job_id} for the tested commit ${commit}"
  exit 0
done < <(printf '%s' "$pipelines" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{for(const p of JSON.parse(d))console.log(p.id)}catch{}})' 2> /dev/null || true)

if [[ "${#unreadable[@]}" -gt 0 ]]; then
  names="$(printf ', %s' "${unreadable[@]}")"
  fail "could not read the jobs of ${names:2} of the tested commit ${commit} (curl's error is above), and no other pipeline has the signed release manifest wanted"
fi
if [[ "$found_job" == "true" ]]; then
  fail "no pipeline of the tested commit ${commit} has a record_image manifest whose image.digest is ${expected_digest} (skipped: $(IFS=';'; printf '%s' "${skipped[*]}"))"
fi
fail "no successful record_image job found for the tested commit ${commit}, so its signed release manifest cannot be fetched"
