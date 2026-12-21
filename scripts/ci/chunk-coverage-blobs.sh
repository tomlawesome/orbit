#!/usr/bin/env bash
#
# Every coverage chunk's Vitest blob, in .vitest/blob/, before `fast_coverage`
# merges them (#2128 addendum, items 9-11; the pattern of the retired
# fast-coverage-blobs.sh, keyed by chunk name instead of shard index).
#
# The coverage chunks are the jobs in ci/chunks-jobs.yml (generated from the
# manifest, so there is no list here to drift) with CHUNK_COVERAGE "true";
# each writes .vitest/blob/<CHUNK_SLUG>.json. A chunk that ran in this
# pipeline left that file as an artefact. A chunk that stood on an earlier
# run (reuse-gate.sh) left none, so its blob is fetched, under its own file
# name, from the job that really did the work, whose id the reuse verdict
# names (ORBIT_REUSE_<CHUNK>). The job token reads this project's artefacts;
# the reuse lookup's read-only token is never used here (ADR-0028 keeps it
# out of the job side). Removed with the chunk reuse gate when the step-3
# plan job decides (#2128).
#
# A chunk with neither blob is a failure, not a skip: merging what is there
# would measure the floors on part of the suite. So is any other file in the
# folder: `--merge-reports` merges every file, and a second copy of one chunk
# would double-count.
#
# Usage: chunk-coverage-blobs.sh   (from the checkout root; no arguments)
set -Eeuo pipefail

script_dir="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(CDPATH='' cd -- "${script_dir}/../.." && pwd -P)"
readonly script_dir repo_root
cd "${repo_root}"

# shellcheck source=scripts/ci/reuse-env.sh
. "${script_dir}/reuse-env.sh"

jobs_file="ci/chunks-jobs.yml"
blob_dir=".vitest/blob"
rerun="rerun the pipeline with the \`ci: rerun\` label or ORBIT_REUSE=off"

# name<TAB>slug for every job whose variables set CHUNK_COVERAGE "true".
chunks="$(awk '
  function emit() { if (name != "" && cov == "true" && slug != "") print name "\t" slug }
  /^"[^"]+":[[:space:]]*$/ { emit(); name = $0; sub(/^"/, "", name); sub(/":[[:space:]]*$/, "", name); slug = ""; cov = ""; next }
  /^[^[:space:]#]/ { emit(); name = ""; next }
  /^    CHUNK_SLUG: "[^"]*"/ { slug = $0; sub(/^    CHUNK_SLUG: "/, "", slug); sub(/".*$/, "", slug) }
  /^    CHUNK_COVERAGE: "true"/ { cov = "true" }
  END { emit() }
' "${jobs_file}")"

if [[ -z "${chunks}" ]]; then
  printf 'chunk-coverage-blobs: %s names no coverage chunk\n' "${jobs_file}" >&2
  exit 1
fi

mkdir -p "${blob_dir}"

# The job token goes to curl in a header file, never on its command line,
# where the process list would show it (as fetch-tested-manifest.sh does).
# Written only when a blob has to be fetched; removed on every exit.
header_file=""
cleanup() { [[ -z "${header_file}" ]] || rm -f "${header_file}"; }
trap cleanup EXIT
job_token_header() {
  if [[ -z "${header_file}" ]]; then
    header_file="$(umask 077 && mktemp)"
    printf 'JOB-TOKEN: %s\n' "${CI_JOB_TOKEN:?CI_JOB_TOKEN is required to fetch a blob}" > "${header_file}"
  fi
}

failed=0
count=0
declare -A expected=()

while IFS=$'\t' read -r name slug; do
  count=$((count + 1))
  blob="${blob_dir}/${slug}.json"
  expected["${slug}.json"]="${name}"
  if [[ -f "${blob}" ]]; then
    printf '%s: blob from this pipeline\n' "${name}"
    continue
  fi
  suffix="$(printf '%s' "${name}" | tr '[:lower:]' '[:upper:]' | tr -c 'A-Z0-9' '_')"
  job_id="$(orbit_reuse_value "ORBIT_REUSE_${suffix}")"
  if [[ -z "${job_id}" ]]; then
    printf 'chunk-coverage-blobs: %s left no blob and stood on no earlier run; %s\n' "${name}" "${rerun}" >&2
    failed=1
    continue
  fi
  if ! [[ "${job_id}" =~ ^[0-9]+$ ]]; then
    printf 'chunk-coverage-blobs: %s stood on "%s", which is not a job id; %s\n' "${name}" "${job_id}" "${rerun}" >&2
    failed=1
    continue
  fi
  printf '%s: stood on job %s; fetching its blob\n' "${name}" "${job_id}"
  partial="${blob}.part"
  # No --location: curl would send the JOB-TOKEN header on to whatever host a
  # redirect names. 500 MB and five minutes bound a runaway download.
  job_token_header
  if ! curl --fail --silent --show-error --max-time 300 --max-filesize 500000000 \
    --header @"${header_file}" \
    "${CI_API_V4_URL:?}/projects/${CI_PROJECT_ID:?}/jobs/${job_id}/artifacts/${blob}" \
    -o "${partial}"; then
    rm -f "${partial}"
    printf 'chunk-coverage-blobs: %s has no blob: job %s'"'"'s artefact %s could not be fetched (expired?); %s\n' \
      "${name}" "${job_id}" "${blob}" "${rerun}" >&2
    failed=1
    continue
  fi
  # curl calls an unfollowed redirect or a sign-in page a success too, so the
  # body has to parse as the JSON that Vitest writes before it may be merged.
  if ! node -e 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))' "${partial}" 2> /dev/null; then
    rm -f "${partial}"
    printf 'chunk-coverage-blobs: %s has no blob: what job %s returned for %s is not a coverage file; %s\n' \
      "${name}" "${job_id}" "${blob}" "${rerun}" >&2
    failed=1
    continue
  fi
  mv "${partial}" "${blob}"
done <<< "${chunks}"

# Anything else in the folder would be merged too.
while IFS= read -r file; do
  [[ -n "${file}" ]] || continue
  base="${file##*/}"
  [[ -n "${expected[${base}]:-}" ]] && continue
  owner=""
  for known in "${!expected[@]}"; do
    if [[ "${base}" == "${known%.json}"[!a-z0-9]* ]]; then owner="${expected[${known}]}"; fi
  done
  if [[ -n "${owner}" ]]; then
    printf 'chunk-coverage-blobs: stray blob %s, a second blob for %s; expected exactly one per coverage chunk\n' "${base}" "${owner}" >&2
  else
    printf 'chunk-coverage-blobs: stray blob %s belongs to no coverage chunk; expected exactly one per coverage chunk\n' "${base}" >&2
  fi
  failed=1
done < <(find "${blob_dir}" -maxdepth 1 -type f | sort)

if [[ "${failed}" -ne 0 ]]; then
  exit 1
fi
printf 'chunk-coverage-blobs: %s blobs ready to merge\n' "${count}"
