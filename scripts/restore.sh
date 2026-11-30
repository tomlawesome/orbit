#!/usr/bin/env bash
set -Eeuo pipefail

# Orbit restore: the shell around `orbit restore` (#1211, src/lib/restore-engine.ts), a compose one-off
# in the Orbit image. A bundle is checked (--preflight) while Orbit still runs (E3a); then this stops
# orbit-app, restores, starts it and waits for health -- unless a journal was left: it stays stopped (E3).
repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$repo_dir"

readonly environment_file="${ORBIT_ENV_FILE:-.env-orbit}"
# A relative directory is relative to the deployment directory; passed bare to -v it would be a named volume.
backup_directory="${ORBIT_BACKUP_DIR:-$repo_dir/backups}"
[[ "$backup_directory" == /* ]] || backup_directory="$repo_dir/$backup_directory"
readonly backup_directory
readonly secrets_directory="$repo_dir/.orbit-secrets"
readonly engine_name="orbit-restore-engine-$$" # unique to this run, so the EXIT trap can `docker wait` for it
readonly journal_path="$backup_directory/.orbit-restore/restore.journal"
# #1823 O-S1: write-ahead marker naming the journal, in a fixed place for repair.sh; dropped once that journal is gone. #1848 O-R1: written whole or not at all (temp file, sync, then ln).
readonly marker_path="$repo_dir/.orbit-restore-pending"; marker_new=false
marker_names() { local named=""; [[ -f "$marker_path" && ! -L "$marker_path" ]] && { IFS= read -r named <"$marker_path"; } 2>/dev/null; printf '%s' "$named"; }
drop_marker() { local named; named="$(marker_names)"; [[ -n "$named" && ! -e "$named" && ! -L "$named" ]] || return 0; rm -f -- "$marker_path" || true; }
# 75: the lock's holder stopped orbit-app (a backup or restore) and owns it; an export's lock is an ordinary failure.
readonly engine_locked_status=75
readonly usage='usage failed; use bash scripts/restore.sh [--yes] <backup.tar> (--yes also needs ORBIT_NONINTERACTIVE_RESTORE=true), bash scripts/restore.sh --finish or bash scripts/restore.sh --recover.'

fail() { printf 'Orbit restore: %s\n' "$*" >&2; exit 1; }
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

yes_flag=() && recover=false && finish=false && backup_file=""
for argument in "$@"; do
  case "$argument" in
    --yes) yes_flag=(--yes) ;;
    --recover) recover=true ;;
    --finish) finish=true ;;
    *) [[ -z "$backup_file" ]] || fail "$usage"; backup_file="$argument" ;;
  esac
done
# --finish: a restore whose finish step never ran or failed. Orbit should be running the restored data, so it is
# neither stopped nor started; an unfinished one (by the journal) is told to stay stopped. #2024: at state=removing the restore is over, so no health wait.
if [[ "$finish" == true ]]; then
  [[ "$#" == 1 ]] || fail 'usage failed; --finish takes no other argument.'
  require_deployment
  require_live_key
  engine_host_identity
  run_engine "" restore --owner-check --finish </dev/null || exit $? # #2014: whose restore it is, first
  if [[ -f "$journal_path" ]] && ! grep -qx 'state=removing' "$journal_path"; then
    grep -qx 'state=database-restored' "$journal_path" || fail 'finish failed; the restore journal does not record a completed restore; keep Orbit stopped and run bash scripts/restore.sh --recover.'
    # The checkpoint is the only way back, so it goes only once the restored data is serving.
    wait_for_health || fail 'finish failed; Orbit is not healthy on the restored data, so the restore journal and checkpoint are kept. Start Orbit with docker compose up -d from this folder, then run bash scripts/restore.sh --finish again, or run bash scripts/restore.sh --recover to roll back.'
  fi
  run_engine "" restore --finish </dev/null || exit $?
  drop_marker; mail_sending_notice; exit 0
fi
if [[ "$recover" == true ]]; then
  [[ -z "$backup_file" && "${#yes_flag[@]}" == 0 ]] || fail 'usage failed; --recover does not accept a new backup bundle.'
else
  [[ -n "$backup_file" ]] || fail "$usage"
  [[ "$backup_file" == /* ]] || backup_file="$PWD/$backup_file"
  [[ -f "$backup_file" && ! -L "$backup_file" && "$backup_file" != *:* ]] || fail 'preflight/archive failed; the recovery bundle must be a regular file.'
fi
# The engine refuses --yes without the variable, but only after Orbit was stopped: refuse it here first.
[[ "${#yes_flag[@]}" == 0 || "${ORBIT_NONINTERACTIVE_RESTORE:-}" == true ]] || fail 'usage failed; --yes also needs ORBIT_NONINTERACTIVE_RESTORE=true (one switch alone never confirms a restore).'

require_deployment health
# A dangling document-key link is neither a key nor its absence: refuse it before Orbit is
# touched, naming the link and what to do (#1536 O-F2, X-F3). It goes before the generic key
# check, which follows the link and would only say the key is missing.
if [[ "$recover" == true ]]; then refuse_dangling_key recovery; else refuse_dangling_key; fi
[[ "$recover" == true ]] || require_live_key
engine_host_identity
if [[ "$recover" == true ]]; then run_engine "" restore --owner-check --recover; else run_engine "$backup_file" restore --owner-check --preflight /orbit-input/bundle.tar; fi </dev/null || exit $? # #2014: owner, before marker and stop
keep_stopped_message='Orbit restore: recovery evidence was preserved; keep Orbit stopped and run bash scripts/restore.sh --recover.'
# A signal, a timeout or a fail() after the stop must not leave Orbit down once the engine has
# ended (the trap waits for it): the engine's own restart is a no-op in its container. A locked
# run (75) does not own the app; recovery evidence keeps it stopped.
app_stopped=false
# shellcheck disable=SC2317  # run by the EXIT trap
restart_app() {
  [[ "$app_stopped" == true && "${status:-0}" != "$engine_locked_status" ]] || { [[ "${status:-0}" != "$engine_locked_status" || "$marker_new" == true ]] && drop_marker; return 0; }
  # A signal reaches this shell, not the engine (node ignores TERM/HUP as PID 1): wait for it to end
  # before reading the journal, never start Orbit under a restore still in flight. Gone: wait fails.
  docker wait "$engine_name" >/dev/null 2>&1 || true
  if [[ -f "$journal_path" ]]; then
    printf '%s\n' "$keep_stopped_message" >&2
    return 0
  fi
  drop_marker
  compose start orbit-app >/dev/null 2>&1 || printf 'Orbit could not be started again.\n' >&2
}
trap restart_app EXIT
marked="$(marker_names)"
[[ -n "$marked" || ! ( -e "$marker_path" || -L "$marker_path" ) ]] || fail 'checkpoint/marker failed; .orbit-restore-pending in this folder is not a readable restore marker, so Orbit was not stopped. Check it, and remove it only if no restore is unfinished.'
[[ -z "$marked" || "$marked" == "$journal_path" ]] || { [[ ! -e "$marked" && ! -L "$marked" ]] || { marked_dir="${marked%/.orbit-restore/restore.journal}"; marked_hint="Set ORBIT_BACKUP_DIR to the backups folder that holds it and run bash scripts/restore.sh --recover"; [[ -z "$marked_dir" || "$marked_dir" == "$marked" ]] || marked_hint="Run ORBIT_BACKUP_DIR=$(printf '%q' "$marked_dir") bash scripts/restore.sh --recover"; fail "checkpoint/marker failed; an earlier restore is unfinished (its journal is $marked), so Orbit was not stopped. $marked_hint"; }; rm -f -- "$marker_path"; }
[[ -e "$marker_path" ]] || { { marker_temporary="$(mktemp "$marker_path.XXXXXX")" && chmod "$(printf '%o' "$((0666 & ~0$(umask)))")" "$marker_temporary" && printf '%s\n' "$journal_path" >"$marker_temporary" && sync -- "$marker_temporary" && ln -- "$marker_temporary" "$marker_path"; } 2>/dev/null && marker_written=0 || marker_written=$?; rm -f -- "${marker_temporary:-}" 2>/dev/null || true; ((marker_written == 0)) || fail 'checkpoint/marker failed; could not write the restore marker, so Orbit was not stopped.'; marker_new=true; }
compose stop orbit-app >/dev/null 2>&1 || fail 'checkpoint/stop failed; Orbit was not stopped for a consistent recovery point.'
app_stopped=true
status=0
if [[ "$recover" == true ]]; then run_engine "" restore --recover || status=$?
else run_engine "$backup_file" restore "${yes_flag[@]}" /orbit-input/bundle.tar || status=$?; fi
app_stopped=false # the engine has returned: the lines below decide
[[ "$status" != "$engine_locked_status" ]] || exit "$status"
# A restore that exits 0 keeps its journal and checkpoint until Orbit is healthy on the
# restored data, so a bundle the running image cannot serve can still be recovered. There is
# no automatic rollback: if health never comes, Orbit is stopped again for the operator.
if [[ "$status" == 0 && -f "$journal_path" ]]; then
  if compose start orbit-app >/dev/null 2>&1 && wait_for_health; then
    run_engine "" restore --finish </dev/null ||
      fail 'finish failed; Orbit is running the restored data, but the restore journal and checkpoint could not be removed; run bash scripts/restore.sh --finish.'
    mail_sending_notice; exit 0
  fi
  compose stop orbit-app >/dev/null 2>&1 || printf 'Orbit could not be stopped again.\n' >&2
  printf '%s\n' "$keep_stopped_message" >&2
  exit 1
fi
if [[ -f "$journal_path" ]]; then
  printf '%s\n' "$keep_stopped_message" >&2
  exit "$((status == 0 ? 1 : status))"
fi
compose start orbit-app >/dev/null 2>&1 || fail 'health failed; Orbit could not be started again.'
wait_for_health || fail 'health failed; Orbit did not become healthy after the restore.'
[[ "$status" != 0 || "$recover" == true ]] || mail_sending_notice; exit "$status"
