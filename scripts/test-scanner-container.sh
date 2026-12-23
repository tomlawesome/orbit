#!/usr/bin/env bash
# Runs the real orbit-clamav service definition from docker-compose.yml, alone,
# under its own Compose project, container and volume names, and checks how the
# scanner container behaves when things stop. Run by hand, not in CI.
#
#   scripts/test-scanner-container.sh [--online] [scenario number ...]
#
# Offline by default: both networks are internal, so nothing is downloaded.
# Only the image already on this host is used (no build, no pull). Scenario 6
# needs the real network and only runs with --online.
set -Eeuo pipefail

repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_dir"

online=0
requested=()
for argument in "$@"; do
  case "$argument" in
    --online) online=1 ;;
    [1-6]) requested+=("$argument") ;;
    *)
      printf 'Scanner container test: unknown argument "%s". Use --online and/or scenario numbers 1 to 6.\n' "$argument" >&2
      exit 2
      ;;
  esac
done
if [[ ${#requested[@]} -eq 0 ]]; then
  requested=(1 2 3 4 5)
  [[ "$online" -eq 0 ]] || requested+=(6)
fi

command -v docker >/dev/null 2>&1 || {
  printf 'Scanner container test: Docker is required.\n' >&2
  exit 1
}

project="orbit-clamav-test-$$"
container="${project}-scanner"
volume="${project}-data"
helper="${project}-helper"
work_dir="$(mktemp -d)"
compose_file="${work_dir}/compose.yaml"
failures=0

# Scenario time limits, in seconds.
readonly ready_limit=300
readonly restart_limit=300
readonly watch_seconds=60
readonly online_limit=900

dc() {
  docker compose -p "$project" -f "$compose_file" "$@"
}

cleanup() {
  local status=$?
  trap - EXIT
  set +e
  docker rm -f "$helper" >/dev/null 2>&1
  [[ ! -f "$compose_file" ]] || dc down --volumes --remove-orphans --timeout 1 >/dev/null 2>&1
  docker rm -f "$container" >/dev/null 2>&1
  docker volume rm -f "$volume" >/dev/null 2>&1
  rm -rf -- "$work_dir"
  local left
  left="$(docker ps -a --filter "name=${project}" -q | wc -l)"
  left=$((left + $(docker volume ls --filter "name=${project}" -q | wc -l)))
  left=$((left + $(docker network ls --filter "name=${project}" -q | wc -l)))
  if [[ "$left" -ne 0 ]]; then
    printf 'Scanner container test: %s Docker object(s) named %s are still there.\n' "$left" "$project" >&2
    [[ "$status" -ne 0 ]] || status=1
  fi
  exit "$status"
}
trap cleanup EXIT

# Build a compose file holding only the orbit-clamav service, copied unchanged
# from docker-compose.yml apart from the container name and the volume name.
build_compose_file() {
  local service
  service="$(awk '
    /^  orbit-clamav:$/ { found = 1 }
    found && /^  [a-z][a-z0-9-]*:$/ && !/^  orbit-clamav:$/ { exit }
    found && /^[a-z]/ { exit }
    found { print }
  ' docker-compose.yml | sed -e "s|^    container_name: .*|    container_name: ${container}|")"
  [[ -n "$service" ]] || {
    printf 'Scanner container test: no orbit-clamav service in docker-compose.yml.\n' >&2
    exit 1
  }
  local updates_internal='    internal: true'
  [[ "$online" -eq 0 ]] || updates_internal='    internal: false'
  {
    printf 'name: %s\nservices:\n%s\n' "$project" "$service"
    printf 'networks:\n  orbit-document-processing:\n    internal: true\n'
    printf '  orbit-malware-signature-updates:\n%s\n' "$updates_internal"
    printf 'volumes:\n  orbit-clamav-data:\n    name: %s\n' "$volume"
  } > "$compose_file"
}

build_compose_file
dc config --quiet || {
  printf 'Scanner container test: the reduced compose file is not valid.\n' >&2
  exit 1
}
image="$(dc config --images)"
docker image inspect "$image" >/dev/null 2>&1 || {
  printf 'Scanner container test: the pinned image %s is not on this host, and this test never pulls.\n' "$image" >&2
  exit 1
}

start_scanner() {
  dc up --detach --no-build --pull never >/dev/null 2>&1
}

remove_scanner() {
  dc down --timeout 1 >/dev/null 2>&1 || true
}

reset_all() {
  dc down --volumes --remove-orphans --timeout 1 >/dev/null 2>&1 || true
}

# Leave the volume with no signatures, as an empty bind mount would be. One
# marker file stays: Docker fills a completely empty named volume from the
# image again, bundled database included, when a container is created on it.
empty_volume() {
  docker volume create "$volume" >/dev/null
  docker run --rm --pull never --name "$helper" --network none --user root --entrypoint /bin/sh \
    -v "${volume}:/v" "$image" -c 'find /v -mindepth 1 -delete && touch /v/orbit-test-emptied' >/dev/null 2>&1
}

state() { docker inspect -f "{{$1}}" "$container" 2>/dev/null || echo "missing"; }

# Process ids of a program inside the container that are alive, not zombies:
# pidof also lists dead processes, so look at /proc/<pid>/status.
# Only numbers count: when the container is restarting, docker prints its
# "exec failed" message on standard output.
live_pids() {
  # shellcheck disable=SC2016 # the loop runs inside the container
  timeout 20 docker exec "$container" sh -c '
    for d in /proc/[0-9]*; do
      [ "$(cat "$d/comm" 2>/dev/null)" = "$1" ] || continue
      grep -q "^State:[[:space:]]*[ZX]" "$d/status" 2>/dev/null && continue
      echo "${d#/proc/}"
    done' sh "$1" 2>/dev/null | grep -xE '[0-9]+' || true
}

ping_ok() {
  timeout 30 docker exec "$container" clamdscan --ping 1 >/dev/null 2>&1
}

# Wait until clamd answers, for at most $1 seconds.
wait_for_ping() {
  local deadline=$((SECONDS + $1))
  while ((SECONDS < deadline)); do
    ping_ok && return 0
    sleep 3
  done
  return 1
}

# Run one scenario function and print one timed line for it.
run_scenario() {
  local number="$1" title="$2" function_name="$3" started=$SECONDS reason
  if reason="$("$function_name" 2>&1)"; then
    printf 'PASS  %s  %s (%ss)\n' "$number" "$title" "$((SECONDS - started))"
  else
    printf 'FAIL  %s  %s (%ss): %s\n' "$number" "$title" "$((SECONDS - started))" "${reason##*$'\n'}"
    failures=$((failures + 1))
  fi
  reset_all
}

# Ends the scenario. Scenarios run in a subshell whose result is tested, where
# `set -e` does nothing, so a plain `return 1` would let the scenario carry on.
fail() {
  printf '%s\n' "$*"
  exit 1
}

scenario_1() {
  reset_all
  start_scanner || fail "the container did not start"
  wait_for_ping "$ready_limit" || fail "clamd did not answer within ${ready_limit} seconds on a new offline volume"
}

# 2: stop clamd with signal $1 and expect the container to restart by itself.
restart_after_signal() {
  local signal="$1" before pid
  reset_all
  start_scanner || fail "the container did not start"
  wait_for_ping "$ready_limit" || fail "clamd did not answer before the test began"
  before="$(state .RestartCount)"
  pid="$(live_pids clamd)"; pid="${pid%%$'\n'*}"
  [[ -n "$pid" ]] || fail "no running clamd process to signal"
  timeout 20 docker exec "$container" kill "-$signal" "$pid" || fail "could not send $signal to clamd"
  local deadline=$((SECONDS + restart_limit)) count
  while ((SECONDS < deadline)); do
    count="$(state .RestartCount)"
    if [[ "$count" =~ ^[0-9]+$ && "$count" -gt "$before" ]] && ping_ok; then
      return 0
    fi
    sleep 3
  done
  fail "after $signal to clamd the container did not restart and answer within ${restart_limit} seconds (restarts ${before} -> $(state .RestartCount), container is $(state .State.Status))"
}
scenario_2a() { restart_after_signal KILL; }
scenario_2b() { restart_after_signal TERM; }

scenario_3() {
  reset_all
  start_scanner || fail "the container did not start"
  wait_for_ping "$ready_limit" || fail "clamd did not answer before the test began"
  local deadline=$((SECONDS + 60)) pids=""
  while ((SECONDS < deadline)); do
    pids="$(live_pids freshclam)"
    [[ -z "$pids" ]] || break
    sleep 3
  done
  [[ -n "$pids" ]] || fail "no running updater (freshclam) process to kill"
  local before
  before="$(state .RestartCount)"
  # shellcheck disable=SC2086 # several process ids, split on purpose
  timeout 20 docker exec "$container" kill -9 $pids || fail "could not kill the updater"
  deadline=$((SECONDS + watch_seconds))
  while ((SECONDS < deadline)); do
    [[ "$(state .RestartCount)" == "$before" ]] || fail "the container restarted after the updater was killed"
    [[ "$(state .State.Running)" == "true" ]] || fail "the container stopped after the updater was killed"
    ping_ok || fail "clamd stopped answering after the updater was killed"
    sleep 5
  done
}

# 4: docker stop must end in under 10 seconds and not by SIGKILL (exit 137).
stop_quickly() {
  local started=$SECONDS code
  docker stop "$container" >/dev/null 2>&1 || fail "docker stop failed"
  local took=$((SECONDS - started))
  code="$(state .State.ExitCode)"
  [[ "$took" -lt 10 ]] || fail "docker stop took ${took} seconds (limit: under 10)"
  [[ "$code" != "137" ]] || fail "docker stop ended with exit code 137, the container had to be killed"
}
scenario_4a() {
  reset_all
  start_scanner || fail "the container did not start"
  wait_for_ping "$ready_limit" || fail "clamd did not answer before the test began"
  stop_quickly
}
scenario_4b() {
  reset_all
  remove_scanner
  empty_volume || fail "could not empty the volume"
  start_scanner || fail "the container did not start"
  sleep 8
  [[ "$(state .State.Running)" == "true" ]] || fail "the container was not running during its first update"
  stop_quickly
}

scenario_5() {
  reset_all
  remove_scanner
  empty_volume || fail "could not empty the volume"
  start_scanner || fail "the container did not start"
  local deadline=$((SECONDS + watch_seconds + 30)) health status
  while ((SECONDS < deadline)); do
    health="$(state .State.Health.Status)"
    [[ "$health" != "healthy" ]] || fail "the container reported healthy with no signature database"
    status="$(state .State.Status)"
    if [[ "$status" == "running" ]]; then
      [[ -z "$(live_pids clamd)" ]] || fail "clamd was started with no signature database"
    fi
    sleep 3
  done
  status="$(state .State.Status)"
  [[ "$status" == "running" || "$status" == "restarting" ]] || fail "the container gave up retrying (it is ${status})"
  [[ "$(state .State.Running)" != "true" || -n "$(live_pids freshclam)" || "$(state .RestartCount)" -gt 0 ]] ||
    fail "the container is running but no update is being attempted"
}

scenario_6() {
  reset_all
  remove_scanner
  empty_volume || fail "could not empty the volume"
  start_scanner || fail "the container did not start"
  wait_for_ping "$online_limit" || fail "clamd did not answer within ${online_limit} seconds after downloading the database"
}

wanted() {
  local number
  for number in "${requested[@]}"; do
    [[ "$number" != "$1" ]] || return 0
  done
  return 1
}

printf 'Scanner container test: project %s, image %s, %s.\n' "$project" "$image" \
  "$([[ "$online" -eq 1 ]] && echo 'online' || echo 'offline (internal networks)')"
total_started=$SECONDS
if wanted 1; then run_scenario 1 "new volume starts offline and answers" scenario_1; fi
if wanted 2; then
  run_scenario 2a "kill -9 of clamd: container restarts and answers" scenario_2a
  run_scenario 2b "TERM to clamd: container restarts and answers" scenario_2b
fi
if wanted 3; then run_scenario 3 "updater killed: clamd keeps answering, no restart" scenario_3; fi
if wanted 4; then
  run_scenario 4a "docker stop on a running scanner" scenario_4a
  run_scenario 4b "docker stop during the first update" scenario_4b
fi
if wanted 5; then run_scenario 5 "emptied volume offline: keeps retrying, never healthy, no clamd" scenario_5; fi
if wanted 6; then run_scenario 6 "emptied volume online: downloads and answers" scenario_6; fi

printf 'Scanner container test: %s failed, finished in %ss.\n' "$failures" "$((SECONDS - total_started))"
[[ "$failures" -eq 0 ]]
