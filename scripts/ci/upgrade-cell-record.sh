#!/usr/bin/env bash
#
# Records an upgrade cell's pass, so a later pipeline with the same inputs can
# stand on it (#2152). The last step of each upgrade cell job:
#   upgrade-cell-record.sh <job> <slot> <shape>
#
# Only after a PASS line, and only with the key classify computed and a readable
# Docker version, it writes upgrade-cells/<slot>-<shape>.json, kept with the
# job's artefacts, and uploads the same JSON to the package registry under the
# key. The gate believes the artefact; the package only says which job to ask
# about (scripts/ci/upgrade-cells-gate.mjs).
#
# Always exits 0: a pass that is not recorded costs a rerun, nothing else.
set -uo pipefail

# Every step is checked by hand: errexit is off inside `record || ...`.
record() {
  [[ $# -eq 3 && $1 =~ ^[a-z_]+$ && $2 =~ ^latest-[0-9]+$ && $3 =~ ^[a-z-]+$ ]] ||
    { echo "the record needs a job, a slot and a shape"; return 1; }
  local id="$1-$2-$3" base="upgrade-cells/$2-$3" shape="$3"
  local key line printed docker_version time proof
  local -a verdicts

  [[ -r $base.line && -r .orbit-upgrade/gate.env ]] || { echo "no verdict line or no gate file"; return 1; }
  line="$(<"$base.line")" || { echo "the verdict line is unreadable"; return 1; }
  [[ $line =~ ^upgrade-cell\ PASS\ version=v[0-9]+\.[0-9]+\.[0-9]+\ shape="$shape"\ seconds=[0-9]+$ ]] ||
    { echo "the cell did not end in a PASS"; return 1; }

  mapfile -t verdicts < <(grep -- "^${id}=" .orbit-upgrade/gate.env)
  ((${#verdicts[@]} == 1)) || { echo "the gate file holds ${#verdicts[@]} verdicts for this cell, not one"; return 1; }
  [[ ${verdicts[0]} =~ ^"$id"=(run|skip)\ ([0-9a-f]{64})(\ .*)?$ ]] ||
    { echo "the gate file holds no key for this cell"; return 1; }
  key="${BASH_REMATCH[2]}"

  printed="$(dockerd --version 2>/dev/null)" || { echo "the Docker version is unreadable"; return 1; }
  [[ $printed =~ ^Docker\ version\ ([0-9]+\.[0-9]+\.[0-9]+[A-Za-z0-9.+~-]*),\ build\ [^[:space:]]+$ ]] ||
    { echo "the Docker version is unreadable"; return 1; }
  docker_version="${BASH_REMATCH[1]}"

  [[ ${CI_JOB_ID:-} =~ ^[1-9][0-9]*$ && ${CI_PIPELINE_ID:-} =~ ^[1-9][0-9]*$ && ${CI_COMMIT_SHA:-} =~ ^[0-9a-f]{40}$ ]] ||
    { echo "the job, pipeline or commit is unknown"; return 1; }
  time="$(date -u +%Y-%m-%dT%H:%M:%SZ)" || { echo "the time is unknown"; return 1; }
  # Every value here matched a pattern that admits no quote and no backslash.
  proof="$(printf '{"key":"%s","job":%s,"pipeline":%s,"commit":"%s","line":"%s","time":"%s","docker":"%s"}' \
    "$key" "$CI_JOB_ID" "$CI_PIPELINE_ID" "$CI_COMMIT_SHA" "$line" "$time" "$docker_version")"
  printf '%s\n' "$proof" >"$base.json" || { echo "could not write $base.json"; return 1; }

  [[ -n ${CI_API_V4_URL:-} && ${CI_PROJECT_ID:-} =~ ^[1-9][0-9]*$ && -n ${CI_JOB_TOKEN:-} ]] ||
    { echo "the package registry is unknown"; return 1; }
  # The token goes in on stdin: a command line is readable by every process here.
  # The time limits keep a slow registry from timing out a cell that passed.
  printf 'header = "JOB-TOKEN: %s"\n' "$CI_JOB_TOKEN" |
    curl --config - --fail --silent --show-error --connect-timeout 10 --max-time 30 --output /dev/null \
      --upload-file "$base.json" \
      "$CI_API_V4_URL/projects/$CI_PROJECT_ID/packages/generic/upgrade-cell-pass/$key/$id.json" ||
    { echo "the package registry did not take the record"; return 1; }
  echo "recorded under key ${key:0:12}"
}

result="$(record "$@")" || result="not recorded, so the next pipeline runs this cell: ${result:-the record step failed}"
printf 'upgrade cell pass: %s\n' "$result"
exit 0
