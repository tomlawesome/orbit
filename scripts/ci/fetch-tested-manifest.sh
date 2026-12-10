#!/usr/bin/env bash
#
# Fetches a tested commit's signed release manifest and its .sig (#2066): the
# record_image job of a pipeline for that commit wrote them as artifacts. Used
# by publish-channel.sh (second-parent path) and promote-stable.sh (hotfix
# lookup), so the pipelines?sha= walk lives in one place. A hotfix branch is
# deleted when it merges, so a branch-ref artifact URL would 404; the commit's
# own pipelines are found instead.
#
# Usage:
#   scripts/ci/fetch-tested-manifest.sh <commit> <outdir> <header-file> [<expected-imageDigest>]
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
# different imageDigest is skipped, and the next one is tried.
#
# Inputs (environment): CI_API_V4_URL, CI_PROJECT_ID.
set -Eeuo pipefail

fail() { printf 'fetch-tested-manifest: %s\n' "$1" >&2; exit 1; }

[[ "$#" -ge 3 && "$#" -le 4 ]] || fail "usage: fetch-tested-manifest.sh <commit> <outdir> <header-file> [<expected-imageDigest>]"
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
# redirect named (#1679 D-SEC1a).
api_curl() {
  curl --silent --show-error --fail --max-time 60 --header "@${header_file}" "$@"
}

pipelines="$(api_curl "${project_api}/pipelines?sha=${commit}" 2> /dev/null)" || pipelines=""

record_job_of() {
  node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d).find(x=>x.name==="record_image"&&x.status==="success");if(j)process.stdout.write(String(j.id))}catch{}})' 2> /dev/null || true
}
digest_of() {
  node -e 'try{const d=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(typeof d.imageDigest==="string"?d.imageDigest:"")}catch{}' -- "$1" 2> /dev/null || true
}

found_job=false
while IFS= read -r pipeline_id; do
  [[ "$pipeline_id" =~ ^[0-9]+$ ]] || continue
  jobs="$(api_curl "${project_api}/pipelines/${pipeline_id}/jobs?per_page=100" 2> /dev/null)" || continue
  job_id="$(printf '%s' "$jobs" | record_job_of)"
  [[ "$job_id" =~ ^[0-9]+$ ]] || continue
  found_job=true
  rm -f -- "$manifest_out" "${manifest_out}.sig"
  api_curl --output "$manifest_out" "${project_api}/jobs/${job_id}/artifacts/${artifact_path}" 2> /dev/null ||
    fail "could not download the release manifest of record_image job ${job_id} for the tested commit ${commit}"
  if [[ -n "$expected_digest" && "$(digest_of "$manifest_out")" != "$expected_digest" ]]; then
    rm -f -- "$manifest_out"
    continue
  fi
  api_curl --output "${manifest_out}.sig" "${project_api}/jobs/${job_id}/artifacts/${artifact_path}.sig" 2> /dev/null ||
    fail "could not download the .sig of the release manifest of record_image job ${job_id} for the tested commit ${commit}"
  exit 0
done < <(printf '%s' "$pipelines" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{for(const p of JSON.parse(d))console.log(p.id)}catch{}})' 2> /dev/null || true)

if [[ "$found_job" == "true" ]]; then
  fail "no pipeline of the tested commit ${commit} has a record_image manifest whose imageDigest is ${expected_digest}"
fi
fail "no successful record_image job found for the tested commit ${commit}, so its signed release manifest cannot be fetched"
