#!/usr/bin/env bash
set -Eeuo pipefail

# Orbit backup: the host shell around `orbit backup` (#1211).
#
# Taking and verifying the bundle -- the lock, the dump, the document
# archive, encryption, the manifest and its authentication tag -- runs once,
# in the TypeScript engine inside the Orbit image (src/cli/orbit.ts,
# src/lib/backup-restore-cli.ts), as a `docker compose run --rm --no-deps`
# one-off on orbit-app, with the deployment mounted at /orbit-deploy (docs/
# engine-events.md, "In-container engine invocation"). This script only stops
# orbit-app for a point-in-time copy, runs the engine, and starts it again.

repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$repo_dir"

readonly environment_file="${ORBIT_ENV_FILE:-.env-orbit}"
# A relative directory is relative to the deployment directory; passed bare to -v it would be a named volume.
backup_directory="${ORBIT_BACKUP_DIR:-$repo_dir/backups}"
[[ "$backup_directory" == /* ]] || backup_directory="$repo_dir/$backup_directory"
readonly backup_directory
readonly secrets_directory="$repo_dir/.orbit-secrets"
# The engine one-off's container name: unique to this run, so the EXIT trap can `docker wait` for it.
readonly engine_name="orbit-backup-engine-$$"
readonly journal_path="$backup_directory/.orbit-restore/restore.journal"
# The engine's exit status when the backup/restore lock is held by a run that
# stopped orbit-app (a backup or restore; a preflight takes no lock), so that
# run owns orbit-app and this one leaves it alone. A running export also holds
# the lock but never stops the app; meeting it is an ordinary failure, so this
# run restarts orbit-app.
readonly engine_locked_status=75
# ORBIT_BACKUP_KEEP_STOPPED=1 (#2028): the installer's forward run takes its
# backup with Orbit stopped and starts it itself once the backup is verified,
# so orbit-app is not started after the backup or by the exit trap.
keep_stopped=false
[[ "${ORBIT_BACKUP_KEEP_STOPPED:-}" != 1 ]] || keep_stopped=true
readonly keep_stopped

fail() {
  printf 'Orbit backup: %s\n' "$*" >&2
  exit 1
}

# --- Shared by backup.sh, restore.sh, export-recovery-bundle.sh and ----------
# --- import-recovery-bundle.sh (#1345). The same text in all four, pinned by
# --- scripts/compose-project-name-resolution.test.mjs: these scripts stay
# --- standalone (no sourced library), so "shared" means "identical", proved
# --- rather than assumed. Change one, change all four. A script that does not
# --- wait for health still carries health_probe_url and wait_for_health.

# Reads a single KEY=value line out of $environment_file (the last one wins).
read_environment_value() {
  local requested_key="$1" line value="" found=0 head tail quote
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" == "${requested_key}="* ]]; then
      # A CRLF .env-orbit is valid; drop the CR.
      value="${line#*=}"
      value="${value%$'\r'}"
      # Compose drops blanks between the "=" and the value; so do we.
      value="${value#"${value%%[![:blank:]]*}"}"
      # Read the value the way Compose's env-file parser does: a trailing
      # comment (spaces or tabs, then "#", to the end) comes off, then
      # trailing spaces and tabs, then one pair of matching quotes. Otherwise
      # a quoted or commented COMPOSE_FILE keeps its quote marks or padding
      # and the overlay appended to it names a file that does not exist.
      # A "#" inside the quotes is part of the value, so for a quoted value
      # the comment is looked for only after the closing quote. That is the
      # first same quote after the opening one, not the last on the line: a
      # comment may hold an apostrophe or quote marks of its own.
      head="" tail="$value" quote="${value:0:1}"
      if [[ ( "$quote" == \" || "$quote" == \' ) && "${value:1}" == *"$quote"* ]]; then
        tail="${value:1}"
        head="$quote${tail%%"$quote"*}$quote"
        tail="${tail#*"$quote"}"
      fi
      tail="${tail%%[[:blank:]]#*}"
      while [[ "$tail" == *[[:blank:]] ]]; do tail="${tail%[[:blank:]]}"; done
      value="$head$tail"
      case "$value" in
        \"*\" | \'*\') value="${value:1:${#value}-2}" ;;
      esac
      found=1
    fi
  done < "${2:-$environment_file}"
  [[ "$found" == 1 ]] || return 1
  printf '%s' "$value"
}

# read_compose_project_name <compose-manifest>
#
# Prints <compose-manifest>'s own top-level `name:` value and returns 0, or
# returns 1 with nothing printed when the file has no such line (#921: a
# worktree or an operator directory not literally called "orbit" must not
# guess the project from the directory). A top-level-key line read, not a
# YAML parse, and dependency-free. Identical text in end-maintenance.sh and
# repair.sh -- scripts/compose-project-name-resolution.test.mjs proves that.
read_compose_project_name() {
  local compose_manifest="$1" line value
  [[ -f "$compose_manifest" ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" =~ ^name:[[:space:]]*(.*)$ ]]; then
      value="${BASH_REMATCH[1]%%#*}"
      value="$(printf '%s' "$value" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
      value="${value%\"}"
      value="${value#\"}"
      value="${value%\'}"
      value="${value#\'}"
      [[ -n "$value" ]] || return 1
      printf '%s' "$value"
      return 0
    fi
  done < "$compose_manifest"
  return 1
}

# The Compose project to address, with the precedence repair.sh and
# end-maintenance.sh use: .env-orbit's own COMPOSE_PROJECT_NAME, then the
# caller's environment, then docker-compose.yml's own `name:` (#921), then a
# sanitized guess from the current directory's basename. Compose's own order
# puts the caller's environment first, so without an explicit --project-name
# an exported COMPOSE_PROJECT_NAME addressed a different project from the one
# install created (#1345).
derive_compose_project_name() {
  local candidate
  candidate="$(read_environment_value COMPOSE_PROJECT_NAME 2>/dev/null || true)"
  if [[ "$candidate" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
    printf '%s' "$candidate"
    return 0
  fi
  if [[ -n "${COMPOSE_PROJECT_NAME:-}" && "$COMPOSE_PROJECT_NAME" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
    printf '%s' "$COMPOSE_PROJECT_NAME"
    return 0
  fi
  candidate="$(read_compose_project_name docker-compose.yml 2>/dev/null || true)"
  if [[ "$candidate" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
    printf '%s' "$candidate"
    return 0
  fi
  candidate="$(basename -- "$(pwd -P)" 2>/dev/null || true)"
  candidate="$(printf '%s' "$candidate" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9_-' '-' 2>/dev/null || true)"
  while [[ "$candidate" == [-_]* ]]; do
    candidate="${candidate:1}"
  done
  if [[ -n "$candidate" && "$candidate" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
    printf '%s' "$candidate"
    return 0
  fi
  return 1
}

compose() {
  local project
  project="$(derive_compose_project_name)" || fail 'preflight/configuration failed; could not derive a Compose project name.'
  docker compose --project-name "$project" --env-file "$environment_file" "$@"
}

# require_deployment [health]: "health" is for a script that waits for Orbit
# to answer, which needs curl; the others do not ask for it.
# shellcheck disable=SC2120  # not every script passes the argument
require_deployment() {
  command -v docker >/dev/null 2>&1 || fail 'preflight/tools failed; Docker is required.'
  docker compose version >/dev/null 2>&1 || fail 'preflight/tools failed; Docker Compose v2 is required.'
  [[ "${1:-}" != health ]] || command -v curl >/dev/null 2>&1 || fail 'preflight/tools failed; curl is required.'
  [[ -f "$environment_file" ]] || fail 'preflight/configuration failed; the Orbit environment file is missing.'
  [[ -d "$secrets_directory" && ! -L "$secrets_directory" ]] || fail 'preflight/configuration failed; the secrets directory must be a regular directory.'
}

# The live document key must be a regular file: Orbit cannot start without it.
# The recovery import and restore.sh --recover do not ask for it: each puts a
# key back, or puts back "no key" (#1420).
# shellcheck disable=SC2317  # import-recovery-bundle.sh carries it unused
require_live_key() {
  refuse_dangling_key
  [[ -f "$secrets_directory/document-kek" && ! -L "$secrets_directory/document-kek" ]] || fail 'preflight/key failed; the configured document key is missing.'
}

# A dangling document-key link is neither a key nor its absence: name the link and how to put
# the key back, never only "the key is missing" (#1536 O-F2, X-F3; #1603 O-S1, ops-2). The two
# recovery paths pass `recovery`: they put the key back themselves (#1901 O-S2).
refuse_dangling_key() {
  if [[ -L "$secrets_directory/document-kek" && ! -e "$secrets_directory/document-kek" ]]; then
    [[ "${1:-}" != recovery ]] || fail 'preflight/key failed; .orbit-secrets/document-kek is a link to a file that does not exist. This recovery puts the key back itself, so remove the link and run again: rm .orbit-secrets/document-kek, then run again.'
    fail 'preflight/key failed; .orbit-secrets/document-kek is a link to a file that does not exist, so the key file is missing. Remove the link and restore the document key from your kept copy of the secrets directory: rm .orbit-secrets/document-kek && install -m 0600 /path/to/your/copy/document-kek .orbit-secrets/document-kek, then run again.'
  fi
}

# Who owns what the engine writes (#1210 D5, #1258). The one-off runs as the
# image's root. Under rootless Docker that root is the operator already, so
# 0:0; under rootful Docker the engine hands each file it creates to the
# operator's own uid/gid. Never `--user`: under rootless Docker a numeric
# --user maps to a subordinate uid the operator cannot access.
engine_host_identity() {
  # Read whole, then matched: `docker info | grep -q` under pipefail could
  # report a SIGPIPE'd docker as "not rootless", the dangerous answer here.
  local security_options
  # Fail closed: a guessed "not rootless" hands the files to a uid the
  # operator cannot reach.
  security_options="$(docker info --format '{{.SecurityOptions}}' 2>/dev/null)" ||
    fail "Could not tell whether Docker is rootless, so refusing to guess who should own the deployment files. Check that 'docker info' works, then rerun."
  if [[ "$security_options" == *rootless* ]]; then
    host_uid=0
    host_gid=0
  else
    host_uid="$(id -u)"
    host_gid="$(id -g)"
  fi
}

# run_engine <bundle|""> <orbit args...>: one compose one-off (#1211 E1/E5).
# A backups directory outside the deployment gets its own mount;
# the bundle being read is mounted read-only. The ORBIT_HOST_* paths let the
# engine print host paths. The drill's switches and ORBIT_RESTORE_CLAIM (#2014) are forwarded when set (the
# engine ignores the ones its command does not use). Exit status passes through.
# The one-off is named $engine_name so an EXIT trap can wait for it to end.
run_engine() {
  local input_file="$1" name
  shift
  local -a run_args=(run --rm --no-deps --name "$engine_name" -i) directory_args=()
  if [[ -t 0 && -t 1 ]]; then run_args+=(-t); else run_args+=(-T); fi
  run_args+=(-e "ORBIT_HOST_UID=$host_uid" -e "ORBIT_HOST_GID=$host_gid" -e "ORBIT_HOST_DEPLOY_DIR=$repo_dir")
  for name in ORBIT_NONINTERACTIVE_RESTORE ORBIT_RECOVERY_PROMPTS ORBIT_RECOVERY_TEST_MODE ORBIT_RESTORE_TEST_MODE ORBIT_RESTORE_TEST_SYNC_FAILURE_STAGE \
    ORBIT_RESTORE_TEST_FAILURE_STAGE ORBIT_RESTORE_TEST_CHECKPOINT_FAILURE ORBIT_RESTORE_TEST_HARD_INTERRUPT_STAGE ORBIT_RESTORE_CLAIM; do
    [[ -z "${!name:-}" ]] || run_args+=(-e "$name=${!name}")
  done
  run_args+=(-v "$repo_dir:/orbit-deploy:rw")
  if [[ "$backup_directory" != "$repo_dir/backups" ]]; then
    { mkdir -p -- "$backup_directory" && chmod 700 -- "$backup_directory"; } || fail "Could not create ${backup_directory}."
    run_args+=(-v "$backup_directory:/orbit-backups:rw" -e "ORBIT_HOST_BACKUP_DIR=$backup_directory")
    directory_args+=(--backup-dir /orbit-backups)
  fi
  if [[ -n "$input_file" ]]; then
    run_args+=(-v "$input_file:/orbit-input/bundle.tar:ro" -e "ORBIT_HOST_INPUT_FILE=$input_file")
  fi
  # No live key file (#1420): Docker will not mount a missing secret file, so this one call adds
  # the overlay that points the secret at /dev/null. The engine reads the key from the deployment
  # directory, never from the secret. The files Compose would use otherwise are kept, in its order:
  # an exported COMPOSE_FILE, then .env-orbit's, then docker-compose.yml plus the
  # docker-compose.override.yml Compose loads by default when one is present.
  if [[ ! -e "$secrets_directory/document-kek" && ! -L "$secrets_directory/document-kek" ]]; then
    local compose_files="${COMPOSE_FILE:-}" separator="${COMPOSE_PATH_SEPARATOR:-}"
    [[ -n "$compose_files" ]] || compose_files="$(read_environment_value COMPOSE_FILE 2>/dev/null || true)"
    [[ -n "$separator" ]] || separator="$(read_environment_value COMPOSE_PATH_SEPARATOR 2>/dev/null || true)"
    if [[ -z "$compose_files" ]]; then
      compose_files=docker-compose.yml
      [[ ! -e docker-compose.override.yml ]] || compose_files+="${separator:-:}docker-compose.override.yml"
    fi
    local -x COMPOSE_FILE="${compose_files}${separator:-:}docker-compose.no-document-key.yml"
  fi
  compose "${run_args[@]}" --entrypoint node orbit-app /opt/orbit/cli/orbit.js "$@" --dir /orbit-deploy "${directory_args[@]}"
}

# Where compose published orbit-app: the drill's own text, word for word (#383, #684, #1241).
health_probe_url() {
  local bind_address port

  bind_address="$(awk -F= '$1 == "ORBIT_BIND_ADDRESS" { sub(/\r$/, ""); sub(/^[^=]*=/, ""); value = $0 } END { print value }' "$environment_file")"
  port="$(awk -F= '$1 == "ORBIT_PORT" { sub(/\r$/, ""); sub(/^[^=]*=/, ""); value = $0 } END { print value }' "$environment_file")"
  # An exported value wins over the file, exactly as it does for Compose's
  # own interpolation, so the probe reaches the port Compose published (#1241).
  bind_address="${ORBIT_BIND_ADDRESS:-${bind_address:-0.0.0.0}}"
  port="${ORBIT_PORT:-${port:-3000}}"

  # 0.0.0.0 means "listen on every interface"; it is not itself a
  # connectable address, so probe via loopback there, same as any other
  # client on the host would have to.
  [[ "$bind_address" == "0.0.0.0" ]] && bind_address="127.0.0.1"

  printf 'http://%s:%s/api/health' "$bind_address" "$port"
}

# The health wait: 45 s by default; ORBIT_RESTORE_HEALTH_SECONDS sets it (the
# installer's update rollback passes its own application bound, #1987).
wait_for_health() {
  local health_deadline=$((SECONDS + ${ORBIT_RESTORE_HEALTH_SECONDS:-45})) probe_url
  probe_url="$(health_probe_url)"
  until curl --fail --silent --max-time 2 "$probe_url" >/dev/null 2>&1; do
    (( SECONDS < health_deadline )) || return 1
    sleep 1
  done
}
# #1848 O-S1, called by restore.sh only: once a restore or --finish has
# succeeded, ask the restored app whether outgoing mail is set up, with
# repair's rule (mail_sending_gate_holds):
# exactly one answer line, exit 0, source imported or ui. Anything else, a
# failed exec or a timeout prints one line saying the SMTP password may have
# to be entered again. Never changes the exit status; no copy is kept.
# shellcheck disable=SC2317  # only restore.sh calls it
mail_sending_notice() {
  local answer project seconds="${ORBIT_RESTORE_MAIL_STATUS_SECONDS:-30}"
  [[ "$seconds" =~ ^[1-9][0-9]{0,3}$ ]] || seconds=30
  if project="$(derive_compose_project_name)" &&
    answer="$(set -o pipefail
      { timeout --signal=TERM --kill-after=1s "$seconds" \
        docker compose --project-name "$project" --env-file "$environment_file" \
        exec -T orbit-app node /opt/orbit/cli/orbit.js mail-sending-status </dev/null 2>/dev/null; } |
        head -c 257 && printf x)"; then
    answer="${answer%x}"
    answer="${answer%$'\n'}"
    if ((${#answer} <= 256)) &&
      [[ "$answer" =~ ^mail-sending\ source=(imported|ui|none)\ imported-from-environment=(true|false)$ ]] &&
      [[ "${BASH_REMATCH[1]}" != none ]]; then
      return 0
    fi
  fi
  printf '%s\n' "Orbit restore: outgoing mail is not set up on the restored data (or Orbit could not confirm it). If this backup was taken before the update that moved the SMTP password into Orbit's Mail settings, that password was deleted from the server and is not in the backup: enter it again in Administration > Mail." >&2
}
# --- End of the shared functions. -------------------------------------------

# The bundle as an absolute path to a regular file, never a link.
input_bundle() {
  local path="$1"
  [[ "$path" == /* ]] || path="$PWD/$path"
  [[ -f "$path" && ! -L "$path" ]] || fail "The bundle must be a regular, non-symbolic-link file."
  [[ "$path" != *:* ]] || fail "The bundle path must not contain a colon."
  printf '%s' "$path"
}

if [[ "${1:-}" == "--verify" ]]; then
  [[ "$#" == 2 ]] || fail "Usage: bash scripts/backup.sh --verify <backup.tar>"
  # shellcheck disable=SC2119  # this script does not wait for health
  require_deployment
  require_live_key
  bundle="$(input_bundle "$2")"
  engine_host_identity
  # --verify reads a bundle and changes nothing: the app keeps running.
  run_engine "$bundle" backup --verify /orbit-input/bundle.tar
elif [[ "$#" == 0 ]]; then
  # shellcheck disable=SC2119  # this script does not wait for health
  require_deployment
  require_live_key
  # Before the stop: an unfinished restore (in its health wait, or failed and
  # left stopped for --recover) owns orbit-app, and stopping then restarting
  # it would undo that. The engine checks again under the lock.
  [[ ! -e "$journal_path" && ! -L "$journal_path" ]] || fail 'A restore has not been finished; run bash scripts/restore.sh --finish once Orbit is healthy, or --recover to roll it back.'
  engine_host_identity
  # A signal, a timeout or a fail() after the stop must not leave Orbit down
  # once the engine has ended (the trap waits for it):
  # the engine's own restart is a no-op in its container.
  app_stopped=false
  # shellcheck disable=SC2317  # run by the EXIT trap
  restart_app() {
    [[ "$app_stopped" == true && "${status:-0}" != "$engine_locked_status" ]] || return 0
    # A signal reaches this shell, not the engine (node ignores TERM/HUP as PID 1): wait for it to end
    # before starting Orbit, never under a backup still in flight. Gone: wait fails.
    docker wait "$engine_name" >/dev/null 2>&1 || true
    [[ "$keep_stopped" == false ]] || return 0
    compose start orbit-app >/dev/null 2>&1 || printf 'Orbit could not be started again after the backup.\n' >&2
  }
  trap restart_app EXIT
  compose stop orbit-app >/dev/null || fail "Orbit could not be stopped for a point-in-time backup."
  app_stopped=true
  status=0
  run_engine "" backup || status=$?
  app_stopped=false # the engine has returned: the lines below decide
  if [[ "$status" != "$engine_locked_status" && "$keep_stopped" == false ]]; then
    compose start orbit-app >/dev/null || fail "Orbit could not be started again after the backup."
  fi
  exit "$status"
else
  fail "Usage: bash scripts/backup.sh [--verify <backup.tar>]"
fi
