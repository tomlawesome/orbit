#!/usr/bin/env bash
#
# Every coverage chunk's Vitest blob, in .vitest/blob/, before `fast_coverage`
# merges them (#2128 step 3, points 18 and 19).
#
# The chunks run in the child pipeline, whose files this pipeline cannot take
# through `needs`, or they did not run at all because their inputs did not
# change. Either way the plan made after `chunks:run` calls each one SKIP and
# names the green job that did the work in the row's `job_id` (a JSON whole
# number of at least 1), so every blob is fetched from that job, with the job
# token.
#
# The coverage chunks are the jobs in ci/chunks-jobs.yml (generated from the
# manifest, so there is no list here to drift) with CHUNK_COVERAGE "true";
# each writes .vitest/blob/<CHUNK_SLUG>.json. A coverage chunk, or any other
# chunk that extends .chunk_node or .chunk_node_light, that is not green is a
# failure: merging what is there would measure the floors on part of the suite.
# The rest (docker, integration) are printed with their decision; `chunks:run`
# answers for them, except that a `revoked` record is a failure for every
# chunk: a run of it failed after the pass this pipeline skipped it on.
# A file already in the folder fails too: `--merge-reports` merges every file.
#
# All faults are reported, then it exits 1 and takes back what it fetched, so
# a second run in the same checkout does not find strays of its own.
#
# Usage: chunk-coverage-blobs.sh <plan>   (from the checkout root; <plan> is
# what `chunks plan --plan` wrote)
set -Eeuo pipefail

script_dir="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(CDPATH='' cd -- "${script_dir}/../.." && pwd -P)"
readonly script_dir repo_root
cd "${repo_root}"

if [[ "$#" -ne 1 || -z "${1:-}" ]]; then
  printf 'chunk-coverage-blobs: one argument is needed, the plan; usage: chunk-coverage-blobs.sh <plan>\n' >&2
  exit 1
fi
plan="$1"
if [[ ! -f "${plan}" ]]; then
  printf 'chunk-coverage-blobs: the plan %s does not exist\n' "${plan}" >&2
  exit 1
fi
if ! node -e 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))' "${plan}" 2> /dev/null; then
  printf 'chunk-coverage-blobs: the plan %s is not valid JSON\n' "${plan}" >&2
  exit 1
fi

jobs_file="ci/chunks-jobs.yml"
blob_dir=".vitest/blob"

# <base job> <coverage: true or -> <slug or -> <name> for every chunk job.
chunks="$(awk '
  function emit() { if (name != "") print base, cov, slug, name }
  /^"[^"]+":[[:space:]]*$/ { emit(); name = $0; sub(/^"/, "", name); sub(/":[[:space:]]*$/, "", name); base = "-"; slug = "-"; cov = "-"; next }
  /^[^[:space:]#]/ { emit(); name = ""; next }
  /^  extends: / { base = $2 }
  /^    CHUNK_SLUG: "[^"]+"/ { slug = $0; sub(/^    CHUNK_SLUG: "/, "", slug); sub(/".*$/, "", slug) }
  /^    CHUNK_COVERAGE: "true"/ { cov = "true" }
  END { emit() }
' "${jobs_file}")"

if ! grep -q '^[^ ]* true [^-]' <<< "${chunks}"; then
  printf 'chunk-coverage-blobs: %s names no coverage chunk\n' "${jobs_file}" >&2
  exit 1
fi

# One line per chunk: `fetch <job id> <slug> <name>`, or `fault <text>`, or
# `note <text>` (also a green node chunk that writes no coverage).
# shellcheck disable=SC2016  # the dollar signs are JavaScript's
verdicts="$(node -e '
  const [planFile, chunks] = process.argv.slice(1);
  const plan = JSON.parse(require("node:fs").readFileSync(planFile, "utf8"));
  const rows = new Map((Array.isArray(plan?.chunks) ? plan.chunks : []).map((row) => [row?.chunk, row]));
  for (const line of chunks.split("\n")) {
    const [base, coverage, slug, name] = line.split(" ");
    const row = rows.get(name);
    if (!row) {
      console.log(`fault ${name} is not in the plan`);
      continue;
    }
    const reason = typeof row.reason === "string" ? row.reason : "no reason given";
    const text = `${name}: ${row.decision} (${reason})`.replace(/[\r\n]+/g, " ");
    const held = coverage === "true" || [".chunk_node", ".chunk_node_light"].includes(base);
    const jobId = row.job_id;
    const usable = Number.isSafeInteger(jobId) && jobId >= 1;
    if (held && row.decision === "SKIP" && !usable) console.log(`fault ${name}: its plan row has no usable job_id (a JSON whole number of at least 1) to take the coverage from: ${JSON.stringify(jobId) ?? "missing"}`);
    else if (held && row.decision !== "SKIP") console.log(`fault ${text}: no green run of this chunk to take the coverage of; rerun its job in this pipeline\x27s child pipeline, then retry fast_coverage`);
    else if (reason === "revoked") console.log(`fault ${text}: a later run of this chunk failed; rerun its job in this pipeline\x27s child pipeline, then retry fast_coverage`);
    else if (coverage === "true") console.log(`fetch ${jobId} ${slug} ${name}`);
    else console.log(`note ${text}`);
  }
' "${plan}" "${chunks}")"

mkdir -p "${blob_dir}"

failed=0

# Nothing may be there before the first download.
while IFS= read -r file; do
  [[ -n "${file}" ]] || continue
  printf 'chunk-coverage-blobs: stray file %s: the folder must be empty, every coverage file is fetched\n' "${file}" >&2
  failed=1
done < <(find "${blob_dir}" -mindepth 1 -maxdepth 1 | sort)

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

# fetch_blob <job id> <slug> <name>
fetch_blob() {
  local job_id="$1" blob="${blob_dir}/$2.json" name="$3" partial why=""
  partial="${blob}.part"
  printf '%s: green in job %s; fetching its coverage file\n' "${name}" "${job_id}"
  job_token_header
  # No --location: curl would send the JOB-TOKEN header on to whatever host a
  # redirect names. 500 MB and five minutes bound a runaway download.
  if ! curl --fail --silent --show-error --max-time 300 --max-filesize 500000000 \
    --header @"${header_file}" \
    "${CI_API_V4_URL:?}/projects/${CI_PROJECT_ID:?}/jobs/${job_id}/artifacts/${blob}" \
    -o "${partial}"; then
    why="${blob} could not be fetched from job ${job_id} (expired?)"
  # curl calls an unfollowed redirect or a sign-in page a success too, so the
  # body has to parse as the JSON that Vitest writes before it may be merged.
  elif ! node -e 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))' "${partial}" 2> /dev/null; then
    why="what job ${job_id} returned for ${blob} is not a coverage file"
  fi
  if [[ -n "${why}" ]]; then
    rm -f "${partial}"
    printf "chunk-coverage-blobs: %s: %s; play that chunk's manual job once in this pipeline's child pipeline, then retry fast_coverage\n" "${name}" "${why}" >&2
    return 1
  fi
  mv "${partial}" "${blob}"
  fetched+=("${blob}")
}

fetched=()
while read -r verdict rest; do
  case "${verdict}" in
    note) printf '%s\n' "${rest}" ;;
    fetch)
      read -r job_id slug name <<< "${rest}"
      fetch_blob "${job_id}" "${slug}" "${name}" || failed=1
      ;;
    *)
      printf 'chunk-coverage-blobs: %s\n' "${rest}" >&2
      failed=1
      ;;
  esac
done <<< "${verdicts}"

if [[ "${failed}" -ne 0 ]]; then
  rm -f "${fetched[@]}"
  exit 1
fi
printf 'chunk-coverage-blobs: %s blobs ready to merge\n' "${#fetched[@]}"
