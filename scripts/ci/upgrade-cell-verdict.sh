#!/usr/bin/env bash
#
# Whether this upgrade cell may stand on an earlier pass (#2152). The first step
# of each upgrade cell job, before its Docker daemon starts:
#   upgrade-cell-verdict.sh <job> <slot> <shape>
#
# Reads the cell's line in .orbit-upgrade/gate.env, which classify wrote
# (scripts/ci/upgrade-cells-gate.mjs), and compares the Docker version the pass
# ran on with this job image's own `dockerd`, the one the cell would run on.
# Compared here, not in classify, because this is the runner that would run it.
#
# Exit 0 only for a skip: the SKIP line and the earlier job's URL are printed and
# kept in upgrade-cells/<slot>-<shape>.line. Every other exit runs the cell, so a
# missing file, a malformed line or a crash here can never skip one.
set -euo pipefail

run_cell() {
  printf 'upgrade cell runs: %s\n' "$1"
  exit 3
}

[[ $# -eq 3 && $1 =~ ^[a-z_]+$ && $2 =~ ^latest-[0-9]+$ && $3 =~ ^[a-z-]+$ ]] ||
  run_cell "the verdict needs a job, a slot and a shape"
id="$1-$2-$3" slot="$2" shape="$3"
gate=.orbit-upgrade/gate.env

[[ -r $gate ]] || run_cell "no $gate from classify"
mapfile -t verdicts < <(grep -- "^${id}=" "$gate" || true)
((${#verdicts[@]} == 1)) || run_cell "$gate holds ${#verdicts[@]} verdicts for this cell, not one"
[[ ${verdicts[0]} != "${id}=run "* ]] || run_cell "no earlier pass to stand on; classify's log has the reason"

pattern='=skip ([0-9a-f]{64}) ([1-9][0-9]*) ([1-9][0-9]*) ([0-9a-f]{40}) (https?://[A-Za-z0-9._~:/-]+) ([0-9]+\.[0-9]+\.[0-9]+[A-Za-z0-9.+~-]*)$'
[[ ${verdicts[0]} =~ ^"$id"$pattern ]] || run_cell "its verdict in $gate is malformed"
key="${BASH_REMATCH[1]}" job="${BASH_REMATCH[2]}" pipeline="${BASH_REMATCH[3]}"
commit="${BASH_REMATCH[4]}" url="${BASH_REMATCH[5]}" passed_on="${BASH_REMATCH[6]}"

slot_variable="ORBIT_UPGRADE_SLOT_$(printf '%s' "$slot" | tr 'a-z-' 'A-Z_')"
version="${!slot_variable:-}"
[[ $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || run_cell "slot $slot names no release"

printed="$(dockerd --version 2>/dev/null)" || run_cell "this runner's Docker version is unreadable"
[[ $printed =~ ^Docker\ version\ ([^[:space:],]+),\ build\ [^[:space:]]+$ ]] ||
  run_cell "this runner's Docker version is unreadable"
docker_version="${BASH_REMATCH[1]}"
[[ $docker_version == "$passed_on" ]] ||
  run_cell "job $job passed on Docker $passed_on and this runner has Docker $docker_version"

line="upgrade-cell SKIP version=$version shape=$shape reason=\"same inputs passed in job $job, pipeline $pipeline, commit ${commit:0:12}, key ${key:0:12}\""
mkdir -p upgrade-cells
printf '%s\n%s\n' "$line" "$url" >"upgrade-cells/$slot-$shape.line"
printf '%s\n%s\n' "$line" "$url"
