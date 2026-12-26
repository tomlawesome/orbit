#!/usr/bin/env bash
set -Eeuo pipefail

# Orbit installer: the bootstrap shell around the install engine (#1212).
#
# Deploys a published, digest-pinned image. It does not clone the
# repository: a deployment needs compose assets and a published image, not
# source or tests. Building from source is a separate developer workflow;
# see the README.
#
# Three phases, two owners (#1212 build note F1). This script does what
# touches Docker or the network before an image exists: tool checks, the
# release manifest and its signatures, the pull, the image's labels and
# banner, and the Docker facts the engine needs (gather_host_facts). It then
# runs the install engine once, from the image it has just verified, as a
# disposable `docker run --rm` one-off with the deployment directory
# mounted (run_engine). The engine (src/lib/install-orchestrator.ts) does
# everything between: target validation, the install/update menu and the
# profile wizard on the terminal passed through to it, database-volume
# safety, the deployment assets out of its own image, guided configuration,
# the configuration migration, OIDC discovery, and the file transaction,
# which it commits or rolls back. The engine never touches Docker (#295):
# what Docker must do afterwards comes back in its outcome file, and this
# script starts Compose, waits for readiness and prints the completion
# screen. Nothing here writes a deployment file, with one exception: a fresh
# install that fails after the engine's commit is rolled back (#1456,
# rollback_fresh_install), which puts this folder's own files back from the
# copy taken before the engine ran.
#
# Environment (besides the settings read below):
#   ORBIT_LAUNCHER_CONFIG_TREE  set by orbit-launcher to an empty directory it
#     created, mode 0700 and owned by the running user. On any exit whose
#     event reason is configuration-failure the engine copies
#     scripts/configure.sh, scripts/installer-ui.sh and .env-orbit.example,
#     from its own image, and .orbit-image, the resolved digest reference on
#     one line, into it before rolling back, owner-only (0600/0700), all or
#     nothing. It writes nothing, and says so in one stderr line, if the
#     directory is missing, not a directory, a symlink, not mode 0700, not
#     empty or not owned by the current user (#1225, docs/engine-events.md).
#     The launcher may leave .env-orbit and .orbit-secrets/ there for the
#     engine to take in as its configuration (#1519), which "empty" allows.
#     This script only mounts the directory into the engine.

readonly repository="${ORBIT_REPOSITORY:-tomlawesome/orbit}"
readonly registry="${ORBIT_REGISTRY:-ghcr.io}"
readonly channel="${ORBIT_CHANNEL:-latest}"
readonly environment_file=".env-orbit"
readonly launcher_config_tree="${ORBIT_LAUNCHER_CONFIG_TREE:-}"
readonly database_volume_key="orbit-db-data"
# Every named volume docker-compose.yml declares that `compose up` can
# create. A failed fresh start removes, by exact name, only those this
# attempt created (#1151, #1207, #1455).
readonly -a deployment_volume_keys=(orbit-db-data orbit-documents-data orbit-clamav-data orbit-ollama-data)
# Docker's words in a failure: at most this many characters (#1455), from the last docker_capture_bytes it wrote.
readonly docker_output_bound=500 docker_capture_bytes=16384
# This release's scripts/backup.sh, added to a folder without one (#1985): at most this many bytes.
readonly update_backup_script_cap=1048576
# A staging copy's .env-orbit read for its ORBIT_IMAGE (#1988 ruling Q): at
# most this many bytes, as repair.sh's owner_read_cap; a larger one does not
# name the image.
readonly update_copy_env_cap=1048576
# The read itself, repair.sh's owner_read pattern: the path a regular file
# (lstat, no link followed), the file opened that same regular file (device
# and inode), at most <cap> bytes before and after the read; anything else
# fails. Run under a time limit, so a FIFO swapped in cannot hold the run.
# shellcheck disable=SC2016 # expanded by the child bash
readonly update_copy_read_script='before="$(stat -c "%d:%i %F" -- "$1")" || exit 1
case "${before#* }" in "regular file"|"regular empty file") ;; *) exit 3;; esac
exec 3<"$1" || exit 1
read -r id size type < <(stat -L -c "%d:%i %s %F" /dev/fd/3) || exit 1
case "$type" in "regular file"|"regular empty file") ;; *) exit 3;; esac
[[ "$id" == "${before%% *}" ]] || exit 5
((size <= $2)) || exit 4
head -c "$2" <&3 || exit 1
size="$(stat -L -c %s /dev/fd/3)" || exit 1
((size <= $2)) || exit 4'
readonly image_repository="${registry}/${repository}"
# ADR-0031 #7: byte-identical to cosign.pub (scripts/get-orbit.test.mjs also
# checks this, and the copy embedded in scripts/get-orbit.sh, against the
# same file). Rotation: docs/releasing.md.
readonly embedded_public_key='-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEz/p19d5ZrSimfOQ80OCeSG8s32dm
k91OtCbfzOoGPhJnnXIynC5JDfyBoZiS59rCFb2hSiERGWQmLH1i8XV4nQ==
-----END PUBLIC KEY-----'
# The identity countersign.yml signs the image and the release manifest
# bundle under (ADR-0031 #4, #7; .github/workflows/countersign.yml).
readonly countersign_identity_regexp='^https://github.com/tomlawesome/orbit/'
readonly countersign_oidc_issuer='https://token.actions.githubusercontent.com'
# Test-only: overrides where the release manifest is fetched from when
# ORBIT_RELEASE_MANIFEST is not set. Never for user environments.
readonly release_manifest_base_url="${ORBIT_INSTALL_TEST_MANIFEST_BASE_URL:-https://github.com/tomlawesome/orbit}"
readonly installer_process_started_at="$SECONDS"
# The run's start time in UTC, which names its backup folder (snapshot_fresh_target).
run_stamp="$(date -u +%Y%m%dT%H%M%SZ 2>/dev/null)" || run_stamp=""
readonly run_stamp
# Where the engine one-off sees what this script hands it (run_engine).
readonly engine_cli="/opt/orbit/cli/orbit.js"
readonly engine_mount="/orbit-deploy"
readonly engine_result_mount="/orbit-install-result"
readonly engine_launcher_tree_mount="/orbit-launcher-config-tree"
readonly app_readiness_probe='fetch("http://127.0.0.1:3000/api/health", { cache: "no-store", signal: AbortSignal.timeout(3000) })
  .then(async (response) => {
    let body;
    try { body = await response.json(); } catch { process.exit(1); }
    process.exit(response.status === 200 && body !== null && typeof body === "object" &&
      (body.status === "ready" || body.status === "maintenance") && body.service === "orbit" ? 0 : 1);
  })
  .catch(() => process.exit(1));'
readonly tika_readiness_probe='fetch("http://orbit-tika:9998/version", { cache: "no-store", signal: AbortSignal.timeout(3000) })
  .then((response) => process.exit(response.status === 200 ? 0 : 1))
  .catch(() => process.exit(1));'

print_usage() {
  printf 'Usage: %s [--plain] [--install|--update [--plan]|--repair] [--remove-old-undo-copies] | [--plain] --simulate\n' "$0" >&2
}

# #1998: Configure's answers reach the engine only from this script, for
# the plan run and the apply run of a Configure (#2001); a value from the
# caller never does.
unset ORBIT_INSTALL_CONFIGURE_PROFILE ORBIT_INSTALL_CONFIGURE_SCANNER

plain_mode=0
simulate_mode=0
# --plan (#1984): an update's plan stage only. The checks that change
# nothing and the engine's plan run, then the plan line, and exit.
plan_only=0
requested_action=""
# --remove-old-undo-copies, or ORBIT_REMOVE_OLD_UNDO_COPIES=yes (exactly
# that value; ./update.sh passes no arguments): an update removes the old
# undo copies it lists without asking (prune_old_undo_copies, #1834).
remove_old_undo_copies=0
[[ "${ORBIT_REMOVE_OLD_UNDO_COPIES:-}" != yes ]] || remove_old_undo_copies=1
while [[ $# -gt 0 ]]; do
  case "$1" in
    --plain)
      plain_mode=1
      shift
      ;;
    --simulate)
      simulate_mode=1
      shift
      ;;
    --plan)
      plan_only=1
      shift
      ;;
    --remove-old-undo-copies)
      remove_old_undo_copies=1
      shift
      ;;
    --install|--update|--repair)
      [[ -z "$requested_action" ]] || {
        print_usage
        exit 2
      }
      requested_action="${1#--}"
      shift
      ;;
    --)
      shift
      break
      ;;
    *)
      print_usage
      exit 2
      ;;
  esac
done
[[ $# -eq 0 ]] || {
  print_usage
  exit 2
}
if [[ "$plan_only" == 1 && ( "$simulate_mode" == 1 || "$requested_action" != update ) ]]; then
  print_usage
  printf 'Orbit installer: --plan is only for --update, and cannot be combined with --simulate.\n' >&2
  exit 2
fi
if [[ "$simulate_mode" == 1 && -n "$requested_action" ]]; then
  print_usage
  printf 'Orbit installer: --simulate cannot be combined with --install, --update or --repair.\n' >&2
  exit 2
fi
if [[ "$plain_mode" == 1 ]]; then
  export ORBIT_INSTALLER_PLAIN=1
fi

# Simulation dispatches immediately after safe argument parsing and before
# any target, deployment-environment, Docker/curl/timeout, registry/image/
# OIDC, staging or transaction step. It only ever invokes the fixed sibling
# simulation script (never a fetched, caller-supplied or symlinked path),
# which in turn may only source the fixed sibling installer-ui.sh.
if [[ "$simulate_mode" == 1 ]]; then
  installer_script_dir="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")" && pwd -P)" ||
    { printf 'Orbit installer: could not resolve the installer script directory for simulation.\n' >&2; exit 1; }
  simulation_script="$installer_script_dir/installer-simulation.sh"
  simulation_ui_script="$installer_script_dir/installer-ui.sh"
  [[ -f "$simulation_script" && ! -L "$simulation_script" ]] ||
    { printf 'Orbit installer: the simulation helper is missing or unsafe.\n' >&2; exit 1; }
  [[ -f "$simulation_ui_script" && ! -L "$simulation_ui_script" ]] ||
    { printf 'Orbit installer: the simulation UI helper is missing or unsafe.\n' >&2; exit 1; }
  simulate_args=()
  [[ "$plain_mode" == 1 ]] && simulate_args+=(--plain)
  exec bash "$simulation_script" "${simulate_args[@]}"
fi

# The readiness bounds (#1987): the database's 180 s on every run, the
# application's 180 s on a fresh install and 300 s on an update (set once
# the engine's outcome says which); the setting overrides all of them.
readiness_timeout_seconds="${ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS:-180}"
app_readiness_timeout_seconds="$readiness_timeout_seconds"
readiness_poll_seconds="${ORBIT_INSTALLER_POLL_INTERVAL_SECONDS:-2}"
if [[ ! "$readiness_timeout_seconds" =~ ^[1-9][0-9]{0,2}$ ]] ||
  ((10#$readiness_timeout_seconds > 900)); then
  printf 'Orbit installer: ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS must be between 1 and 900.\n' >&2
  exit 2
fi
if [[ ! "$readiness_poll_seconds" =~ ^[1-9]$ ]]; then
  printf 'Orbit installer: ORBIT_INSTALLER_POLL_INTERVAL_SECONDS must be between 1 and 9.\n' >&2
  exit 2
fi
# The bound on `compose up` (#1518), stated only here; docs/engine-events.md publishes it.
readonly compose_up_timeout_default=300 compose_up_timeout_ceiling=900
compose_up_timeout_seconds="${ORBIT_INSTALLER_COMPOSE_UP_TIMEOUT_SECONDS:-$compose_up_timeout_default}"
if [[ ! "$compose_up_timeout_seconds" =~ ^[1-9][0-9]{0,2}$ ]] ||
  ((10#$compose_up_timeout_seconds > compose_up_timeout_ceiling)); then
  printf 'Orbit installer: ORBIT_INSTALLER_COMPOSE_UP_TIMEOUT_SECONDS must be between 1 and %s.\n' "$compose_up_timeout_ceiling" >&2
  exit 2
fi
# The measuring step's stall stop (#2033): it ends after this long with no
# new line from the engine, however long it has run in all. The default
# 600 is the owner's answer (131a).
measure_stall_seconds="${ORBIT_INSTALLER_MEASURE_STALL_SECONDS:-600}"
if [[ ! "$measure_stall_seconds" =~ ^[1-9][0-9]{0,3}$ ]] ||
  ((10#$measure_stall_seconds > 3600)); then
  printf 'Orbit installer: ORBIT_INSTALLER_MEASURE_STALL_SECONDS must be between 1 and 3600.\n' >&2
  exit 2
fi
[[ "$channel" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || {
  printf 'Orbit installer: ORBIT_CHANNEL is invalid.\n' >&2
  exit 2
}
[[ "$repository" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$ ]] || {
  printf 'Orbit installer: ORBIT_REPOSITORY is invalid.\n' >&2
  exit 2
}
[[ "$registry" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]{1,5})?$ ]] || {
  printf 'Orbit installer: ORBIT_REGISTRY is invalid.\n' >&2
  exit 2
}
# ADR-0031 #7: preview is for testing, not for trusting -- a missing
# countersignature is tolerated only there; every other channel (latest, or
# a pinned version tag) is treated as stable.
if [[ "$channel" == "preview" ]]; then
  readonly release_manifest_stable=0
else
  readonly release_manifest_stable=1
fi

release_manifest_work_dir=""
engine_work_dir=""
update_readiness_work_dir=""
# 1 once the readiness check got a ready answer: only then is the backup
# measured (#1986, the note "measuring becomes its own step").
update_readiness_ready=0
# The backup's room (#1986). update_sizes_state: skipped (a run that is
# not an --update, on a folder with no applied stamp, asks nothing), absent (no sizes line: the
# database did not answer, or the measuring one-off printed none), unreadable, or ok.
update_sizes_state=skipped
update_data_bytes=""
update_room_needs=""
update_room_free=""
# The free room below which a rollback would run out (#1986): worked out
# once, in check_backup_room, for the plan line and the engine alike.
update_room_rollback_needs=""
# The backup folder, and its parents up to update_backup_dir_made_below, as
# make_backup_dir made them once the plan passed: a run that then stops
# removes them while still empty.
update_backup_dir_made=0
update_backup_dir_made_below=""
cosign_usable=0
compose_project_name=""
installer_ui_loaded=0
installer_ui_phase=host
installer_ui_component=host
installer_failure_reason=""
installer_failure_action=""
selected_profile=""
# #1170: on unless the engine reports DOCUMENT_SCAN_MODE=disabled (scanner=off).
selected_scanner=on
model_pull_requested=0
model_pull_deferred=0
model_pull_ok=0
ollama_was_ready=1
target_was_empty=0
declare -a pending_ui_events=()
installer_failure_detail=""
declare -a installer_failure_notes=()
declare -a optional_notes=()
container_state=unknown
container_summary=""
container_exit_code=""
# The fresh-install rollback (#1456): an all-or-nothing install with a start
# record and rollback. The record is a copy of this folder's own entries,
# taken before the engine runs into orbit-install-backups/<stamp>/originals
# inside the folder, and the list of this project's volumes that already
# existed before `compose up`. Nothing is kept anywhere else, and nothing
# between runs.
backup_root=""
# Set when this run made orbit-install-backups, so only this run removes it.
backup_root_created=0
# This run's dated folder, once made: orbit-install-backups/<stamp>.
backup_dir=""
rollback_snapshot_taken=0
# Set when the folder could not be put back: the copy of the originals stays.
rollback_keep_originals=0
rollback_armed=0
compose_started=0
rollback_copy_release_failed=0
declare -a rollback_original_entries=()
# The relative paths the engine journals, before its first write, as ones it
# may create (read_engine_journal): with the staging directory, the lock and
# the scratch names, only these are removed outright by a rollback. Anything
# else new may be the person's, saved while the engine ran, and is moved
# aside, never deleted.
declare -a rollback_engine_entries=()
# Set when anything of the folder's was moved out (moved/, or engine/ with no
# journal), and which.
rollback_moved=0
rollback_moved_aside=0
rollback_kept_unrecorded=0
declare -a rollback_preexisting_volumes=()
# What the rollback could not do, one sentence each, and the lines saying
# where moved files are kept.
declare -a rollback_obstacles=()
declare -a rollback_report=()
rollback_down_failed=0
# This attempt's volumes when `down` failed (the stop command removes them),
# and those a successful `down` could not remove.
declare -a rollback_down_volumes=()
declare -a rollback_failed_volumes=()
rollback_folder_failed=0
rollback_restore_named=0
# The kinds of obstacle a failed folder rollback met, each with its own
# closing line: an original that could not be put back (its live paths), an
# engine entry that could not be removed or moved, and nothing moved because
# the dated folder could not be made. The volumes could not be listed.
declare -a rollback_restore_failed_paths=()
rollback_entry_failed=0
rollback_nothing_moved=0
rollback_volumes_unlisted=0
# The rollback's shared Docker deadline (a SECONDS value; empty outside the
# rollback), and whether a Docker call ran out of it.
rollback_docker_deadline=""
rollback_docker_timed_out=0
rollback_interrupted=0
# Set by read_engine_journal only when the engine left a journal it accepted.
rollback_journal_present=0
# The walk's pass (plan or apply), what it found, and the claim on one entry.
rollback_walk=apply
rollback_needs_backup=0
rollback_claim=none
# The one command the person may need, offered as the recovery command: the
# stop command when `down` failed, or the volume removal.
rollback_recovery_command=""
rollback_stop_command=""
# complete or incomplete once rollback_fresh_install has run, and the
# terminal event's action then.
rollback_outcome=""
rollback_action=""
# The optional phase (#1456 ruling, note 40394): once the database and the
# application are ready the rollback is disarmed, and an interrupt only ends
# the optional waits.
optional_window=0
optional_interrupted=0
interruptible_pid=""
# An update after the commit cuts no step part-way (#1518); until it is
# healthy, its failure or interrupt then rolls it back (#1987). rolling_forward
# is set once the engine has committed an update; an interrupt from then on
# only records its exit status here
# (130, 143 or 129), the step under way ends (at once, if it only waits or
# pulls), and fail() ends the run as that step's failure.
rolling_forward=0
stop_status=""
failure_outlived_stop=0
container_restarts=""
declare -A restarts_before=()
# An update's own backup and its write-ahead record (#1985): checkpoint
# before apply. The record is orbit-install-backups/<stamp>/update-record in
# its own dated folder (update_record_dir), the backup the file backup.sh
# made and --verify accepted, and the files copy the apply run keeps there.
update_record_dir=""
held_out=""
declare -a held_parts=()
field_value="" environment_value="" backup_tail_text=""
update_record=""
update_record_state=""
update_record_from_image=""
update_backup_path=""
# The SHA-256 of update_backup_path once verified (#2028); empty: not known.
update_backup_sha256=""
# What this run's one read of a backup gave, by path: the file's identity at
# that time and its SHA-256, empty where it is not known (update_backup_sum).
declare -A update_sum_ids=() update_sum_values=()
update_sum="" update_sum_said=0 update_sum_no_more=0 update_hash_pid=""
update_backup_work_dir=""
update_files_dir=""
update_apply_started=0
update_database_down=0
# #2021: 1 while orbit-db runs only because this run started it to carry an
# update on: the exit stops it again (update_stop_started_database).
update_started_database=0
update_changed_nothing=0
# #1987: health-gated release with automatic rollback to the verified
# checkpoint. Armed once the record says committed, disarmed when it says
# healthy: in between, a failure, a stop or any other early end puts the
# previous version back from the files copy and the backup (update_roll_back).
update_rollback_armed=0
# A held step (the backup, the rollback): INT, TERM and HUP only store their
# exit status here, the first one kept, and the step's commands run shielded
# (held_run). The step looks at it when it ends.
update_holding=0
held_signal_status=""
# The rollback's outcome, for its lines (update_rollback_report).
rb_result="" rb_files="" rb_containers="" rb_data="" rb_what_failed="" rb_command="" rb_not_ready=0
rb_files_text="" rb_containers_text="" rb_data_text="" rb_restore_line="" rb_restore_failed=0
# The deploy lock the rollback's put-back holds (.orbit-engine.lock, as
# src/lib/deploy-lock.ts takes it), and its content when this run holds it.
readonly deploy_lock_name=".orbit-engine.lock" deploy_lock_stale_seconds=600
deploy_lock_owner=""
deploy_lock_held=0
# The lock's temporary file while deploy_lock_take holds one: removed by the
# exit's clean-up when the run is stopped during the wait (#1988).
deploy_lock_tmp=""
# #2025: the hard-link check's file and its link while check_hard_links holds
# them, removed by the exit's clean-up whatever ends the run.
link_check_tmp="" link_check_ln=""
# link_check_drop: those two names removed, each only while it is a regular
# file (both carry this run's pid and mktemp's suffix, so they are this
# run's own; a copy `ln` made in place of a link goes too). A folder is
# never removed, and neither is followed if it has become a symbolic link.
link_check_drop() {
  if [[ -n "$link_check_ln" && -f "$link_check_ln" && ! -L "$link_check_ln" ]]; then
    rm -f -- "$link_check_ln" || true
  fi
  if [[ -n "$link_check_tmp" && ! -L "$link_check_tmp" ]]; then
    rm -f -- "$link_check_tmp" || true
  fi
  link_check_tmp="" link_check_ln=""
}
update_plan_from="" update_plan_to="" update_rollback_reached="" update_exit_status=1
gate_reason="" gate_message="" gate_lookup="" rb_room_note=0 rollback_room=""
declare -a rollback_entries=() rollback_added=()
declare -a update_staged_parents=() update_staged_folders=()
declare -A update_staged_entries=()
rollback_keep_staged=""
# #1988: an earlier run's record, read before the plan run (rulings G and
# I). update_resume=1 when this run resumes it; update_resume_taken=1 once
# the record is this run's (its pid written in), after which the exit never
# removes it. The records set aside (renamed .stopped) once the plan passes,
# and every other record seen then, compared again after this run's own
# record is written.
update_resume=0 update_resume_taken=0
update_resume_dir="" update_resume_state="" update_resume_from_image="" update_resume_backup="" update_resume_backup_sha256=""
update_resume_from_version="" update_resume_from_digest="" update_resume_staging="" update_resume_staging_action=""
update_resume_keep_dir="" update_resume_stopped_on="" update_own_pid_start="" update_own_pid_start_read=0 proc_start=""
update_resume_volume="" update_resume_volume_known=0
declare -a update_set_aside=() update_others_seen=()
declare -A ur=()
ur_has_pid=0
staging_count=0 staging_path="" staging_marked=0 staging_original=0 staging_real=0
update_to_version=""
# #1988 ruling S: the record's database-volume= line, written with every
# write once the engine's outcome is known (or once a finishing run or a
# resume has read it from the record it takes over, or a rollback has
# started), and the to-image= a finishing run
# writes (its record's own; empty: this run's build).
update_record_volume="" update_record_volume_known=0 update_record_to_image=""
# #2020 O-F3: the database volume this update's plan run saw (may be empty).
update_plan_volume=""
# A finishing run (ruling S): this run finishes a dead rolling-back record;
# the step it named, and the pid it held before the take-over.
update_finishing=0 update_finish_step="" update_finish_old_pid=""
# Ruling T: the rollback's "do not start" guard, a folder every earlier
# release's Repair reads as a staging folder, and its README.txt.
readonly update_guard_name=".orbit-install-staging.rollback"
readonly update_guard_text="Orbit: an update in this folder failed, and putting the previous version back has not finished.
Do not start Orbit and do not remove this folder: the database may still hold what the newer version wrote.
Run the update again from this folder (./update.sh). It finishes putting the previous version back and removes this folder itself.
"
# The half-made guard's temporary file (update_guard_half_made), and rm's
# last line when the guard could not be removed (update_guard_remove).
update_guard_temp=""
update_guard_said=""
# #2028: the forward run (update_forward_run), the new release installed
# fresh over an unfinished update that can be neither carried on nor undone.
# Its guard has the rollback's name and shape, with its own three lines.
readonly update_forward_guard_text="Orbit: a fresh install of the new version over an unfinished update has not finished.
Do not start Orbit and do not remove this folder: the files beside it may be part old and part new.
Run the update again from this folder (./update.sh). It finishes the install and removes this folder itself.
"
readonly update_forward_command="ORBIT_UPDATE_FORWARD=yes ./update.sh"
readonly update_forward_steps="stop guard set-aside files backup start"
# update_forward_state: what update_classify read (none, refused, nwb or
# carry); update_forward_fields: a no-way-back state's code, marker reason,
# phrase and records; update_forward_pending=1 once the run goes forward.
update_forward_state="" update_forward_carry_record="" update_forward_pending=0 update_forward_db_down=0
update_forward_not_needed_due=0 update_forward_carried_from="" update_forward_prewritten=0
update_forward_gone_path="" update_putting_back=0 update_forward_volume=""
declare -a update_forward_fields=()
update_classifying=0 update_classify_fd="" update_classify_hash="" update_others_restore="" update_forward_phrase_text="" update_forward_version=""
update_forward_active=0 update_forward_moved=0 update_forward_step="" update_forward_aside="" update_forward_guard_due=0
update_forward_secrets_copy="" update_forward_clean=0 update_forward_reading_text="" update_forward_shown="" update_forward_said_not_needed=0 update_backup_keep_stopped=0

# installer-ui.sh renders this script's own phases (build note F6). Here
# it is sourced only from the deployment the engine has just committed,
# which the engine copied out of the verified image at the asset's checked
# mode, and only after bash -n. Until then events are queued, and replayed
# here, exactly as before; a failure before this point prints them as plain
# lines. One other path sources the folder's copy from before this run:
# update_load_reader (#1988 ruling S), for a run that finishes an
# interrupted rollback and has no engine run, only to ask its one question;
# it never loads the UI, so that run's events stay plain.
load_installer_ui() {
  local candidate="scripts/installer-ui.sh"

  is_regular_non_symlink_file "$candidate" || return 1
  bash -n "$candidate" 2>/dev/null || return 1
  # shellcheck source=/dev/null
  source "$candidate"
  declare -F installer_ui_init >/dev/null || return 1
  declare -F installer_ui_emit >/dev/null || return 1
  declare -F installer_ui_resume_clock >/dev/null || return 1
  if [[ "$plain_mode" == 1 ]]; then
    installer_ui_init --plain
  else
    installer_ui_init
  fi
  installer_ui_resume_clock "$installer_process_started_at" || return 1
  installer_ui_loaded=1
  local pending phase component state reason action elapsed
  for pending in "${pending_ui_events[@]}"; do
    IFS='|' read -r phase component state reason action elapsed <<< "$pending"
    installer_ui_emit "$phase" "$component" "$state" "$reason" "$action" "$elapsed"
  done
  pending_ui_events=()
}

installer_ui_event() {
  if [[ "$installer_ui_loaded" == 1 ]]; then
    # Reporting never stops the install: a launcher that went away (a closed
    # pipe) must not leave a committed install half-started (#1456).
    installer_ui_emit "$@" 2>/dev/null || true
  else
    pending_ui_events+=("$1|$2|$3|$4|$5|$((SECONDS - installer_process_started_at))")
  fi
}

flush_pending_ui_events() {
  local pending phase component state reason action elapsed
  for pending in "${pending_ui_events[@]}"; do
    IFS='|' read -r phase component state reason action elapsed <<< "$pending"
    printf 'phase=%s component=%s state=%s reason=%s action=%s elapsed=%ss\n' \
      "$phase" "$component" "$state" "$reason" "$action" "$elapsed"
  done
  pending_ui_events=()
}

default_failure_reason() {
  case "${installer_ui_phase:-host}" in
    host) printf 'docker-host' ;;
    identity|assets|preparation) printf 'image-registry' ;;
    configuration|compose) printf 'configuration-failure' ;;
    oidc) printf 'provider-unavailable' ;;
    database) printf 'database-auth-migration' ;;
    application) printf 'health-timeout' ;;
    optional) printf 'optional-unavailable' ;;
    *) printf 'failure' ;;
  esac
}

default_failure_action() {
  case "${installer_ui_phase:-host}" in
    database|application|optional) printf 'repair' ;;
    *) printf 'retry' ;;
  esac
}

fail() {
  local reason action phase component elapsed
  reason="${installer_failure_reason:-$(default_failure_reason)}"
  action="${installer_failure_action:-$(default_failure_action)}"
  phase="${installer_ui_phase:-host}"
  component="${installer_ui_component:-host}"
  # #2028: a forward run's step that fails ends with F4, Orbit stopped and
  # the record kept; nothing is rolled back.
  [[ "$update_forward_active" != 1 ]] || update_forward_failed "$*"
  # #1987: an update that fails or is stopped between the commit and the
  # application's gate is rolled back to the previous version first.
  if [[ "$update_rollback_armed" == 1 ]]; then
    update_fail_and_roll_back "$reason" "$phase" "$component" "$*"
    exit "$update_exit_status"
  fi
  # An update stopped after the commit (#1518) ends as a failure of the step
  # it stopped in, whatever that step then said: nothing is undone, and the
  # next step is a retry while the running services are unchanged (the image
  # pulls), Repair once Compose has begun starting them. Docker's words from
  # a stopped command are not the cause, so they are not shown. A step that
  # ran to its end through the stop (`compose up`) and failed for its own
  # reason keeps that reason and its message (O-S3).
  if [[ -n "$stop_status" ]]; then
    reason=failure
    if [[ "$failure_outlived_stop" == 1 ]]; then
      installer_failure_notes+=("$*")
    else
      installer_failure_detail=""
      installer_failure_notes=()
    fi
    if [[ "$compose_started" == 1 ]]; then
      action=repair
      set -- "The update was stopped after its files were committed, while Orbit's services were being started or checked; nothing was undone. Run Repair."
    else
      action=retry
      set -- "The update was stopped after its files were committed, before Orbit's services were changed; nothing was undone. Run the update again."
    fi
  fi
  # A fresh install that fails after the commit is undone before the
  # terminal event, so the event can say whether a retry can work (#1456).
  # A complete rollback leaves nothing to repair, so the next step is a
  # retry once the cause named here is fixed; so does one that put the
  # folder back but left something in Docker, once the one command has run.
  # A folder that could not be put back needs the person first: `abort`.
  if [[ "$rollback_armed" == 1 ]]; then
    # A second signal must not cut the rollback short: caught from before
    # the disarm, and remembered for the exit status.
    trap 'rollback_interrupted=130' INT; trap 'rollback_interrupted=143' TERM; trap 'rollback_interrupted=129' HUP
    rollback_armed=0
    rollback_fresh_install || true
  fi
  case "$rollback_outcome" in
    complete) action=retry ;;
    incomplete) action="$rollback_action" ;;
  esac
  # Everything below only reports: a launcher that has gone away (a closed
  # pipe) must not stop the exit, and the rollback above has already run.
  emit_terminal_failure "$phase" "$component" "$reason" "$action"
  # Docker's own words come before the message: the launcher shows the last
  # few stderr lines, so the message and what to do next stay in view.
  if [[ -n "$installer_failure_detail" ]]; then
    printf 'Orbit installer: Docker said: %s\n' "$installer_failure_detail" >&2 || true
  fi
  local note
  for note in "${installer_failure_notes[@]}"; do
    printf 'Orbit installer: %s\n' "$note" >&2 || true
  done
  printf 'Orbit installer: %s\n' "$*" >&2 || true
  case "$rollback_outcome" in
    complete)
      print_rollback_report
      printf 'Orbit installer: This install was rolled back: the folder is as it was before%s%s. Fix the cause, then install again.\n' \
        "$(rollback_unit_clause)" "$(rollback_docker_clause)" >&2 || true
      ;;
    incomplete) print_rollback_obstacles ;;
    *)
      if [[ "$action" == repair ]]; then
        printf 'Orbit installer: next action is the bounded Repair path; no deletion or credential reset is recommended.\n' >&2 || true
      fi
      ;;
  esac
  # An interrupt during the rollback ends the run with that signal's status,
  # as does an update's stop.
  ((rollback_interrupted == 0)) || exit "$rollback_interrupted"
  [[ -z "$stop_status" ]] || exit "$stop_status"
  # A signal held during the update's backup (#1987) is the run's status.
  [[ -z "$held_signal_status" ]] || exit "$held_signal_status"
  exit 1
}

# emit_terminal_failure <phase> <component> <reason> <action>
#
# The one terminal `failed` event, through installer-ui.sh once it is loaded
# and as a plain line (after any queued events) before. When the person has a
# command to run, a plain stream carries it on the line just before, as
# `recovery-command: <command>`, and the event ends ` recovery=command`
# (docs/engine-events.md, "Recovery command"): a launcher shows it in a copy
# box instead of matching it in the stderr prose. Never fails.
emit_terminal_failure() {
  local elapsed="$((SECONDS - installer_process_started_at))" recovery=""
  [[ -z "$rollback_recovery_command" ]] || recovery="command"
  if [[ "$installer_ui_loaded" == 1 ]]; then
    # shellcheck disable=SC2154 # set by installer-ui.sh
    if [[ -n "$recovery" && "$installer_ui_mode" == plain ]]; then
      printf 'recovery-command: %s\n' "$rollback_recovery_command" 2>/dev/null || true
      # shellcheck disable=SC2034 # read by installer_ui_emit
      installer_ui_recovery="command"
    fi
    installer_ui_emit "$1" "$2" failed "$3" "$4" "$elapsed" 2>/dev/null || true
  else
    flush_pending_ui_events 2>/dev/null || true
    [[ -z "$recovery" ]] || printf 'recovery-command: %s\n' "$rollback_recovery_command" 2>/dev/null || true
    printf 'phase=%s component=%s state=failed reason=%s action=%s elapsed=%ss%s\n' \
      "$1" "$2" "$3" "$4" "$elapsed" "${recovery:+ recovery=$recovery}" 2>/dev/null || true
  fi
}

fail_with() {
  installer_failure_reason="$1"
  installer_failure_action="$2"
  shift 2
  fail "$@"
}

# compose's command line, in compose_argv: for compose() and for the
# callers that run it under `timeout`, which runs programs, not functions.
compose_command_line() {
  compose_argv=(docker compose --project-name "$compose_project_name" --env-file "$environment_file")
}

compose() {
  local -a compose_argv
  compose_command_line
  "${compose_argv[@]}" "$@"
}

is_regular_non_symlink_file() {
  [[ -f "$1" && ! -L "$1" ]]
}

has_controlling_terminal() {
  local terminal_fd=""
  if ! { exec {terminal_fd}<>/dev/tty; } 2>/dev/null; then
    return 1
  fi
  exec {terminal_fd}>&-
}

read_environment_value() {
  read_environment_value_into "$@" || return 1
  printf '%s' "$environment_value"
}

# read_environment_value_into <key> [file]: read_environment_value's value
# into environment_value, with no command substitution (for a held step).
read_environment_value_into() {
  local requested_key="$1" line value="" found=0 head tail quote
  environment_value=""
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" == "${requested_key}="* ]]; then
      # The engine writes CRLF lines into a CRLF file; drop the CR.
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
  environment_value="$value"
}

# signal_exit <status>: the exit of a signal's trap. Not once the clean-up has
# begun with a database to stop: that exit would skip the stop (#2021).
signal_exit() {
  [[ "${update_started_database:-0}" != 1 || " ${FUNCNAME[*]} " != *" cleanup "* ]] || return 0
  exit "$1"
}

cleanup() {
  local exit_status=$? exit_status_name=""
  [[ "${update_started_database:-0}" != 1 ]] || trap '' INT TERM HUP # #2021: a second signal must not skip its stop below
  # A signal's trap runs inside whatever command it interrupted, with that
  # command's redirections still applied -- a health probe's >/dev/null, say
  # -- so report on the streams the script started with.
  if [[ -n "$original_stdout_fd" && -n "$original_stderr_fd" ]]; then
    exec 1>&"$original_stdout_fd" 2>&"$original_stderr_fd" || true
  fi

  # Any other way a fresh install ends early after the commit -- an
  # interrupt (the INT/TERM/HUP traps below turn each into a non-zero exit),
  # an unexpected command failure, a launcher that went away -- is rolled
  # back too, first, and then reported with the one terminal `failed` event.
  if [[ "$rollback_armed" == 1 && "$exit_status" != 0 ]]; then
    trap 'rollback_interrupted=130' INT; trap 'rollback_interrupted=143' TERM; trap 'rollback_interrupted=129' HUP
    rollback_armed=0
    ((exit_status < 128)) || exit_status_name="interrupted"
    if rollback_fresh_install; then
      emit_terminal_failure "${installer_ui_phase:-host}" "${installer_ui_component:-host}" failure retry
      print_rollback_report
      printf 'Orbit installer: The install stopped before it finished (%s), and was rolled back: the folder is as it was before%s%s. You can install again.\n' \
        "${exit_status_name:-exit status ${exit_status}}" "$(rollback_unit_clause)" "$(rollback_docker_clause)" >&2 || true
    else
      emit_terminal_failure "${installer_ui_phase:-host}" "${installer_ui_component:-host}" failure "$rollback_action"
      printf 'Orbit installer: The install stopped before it finished (%s).\n' "${exit_status_name:-exit status ${exit_status}}" >&2 || true
      print_rollback_obstacles
    fi
  fi
  # #1987: the same for an update between the commit and the application's
  # gate: it is rolled back, then reported as a failure of the step it was in.
  if [[ "$update_rollback_armed" == 1 && "$exit_status" != 0 ]]; then
    case "$exit_status" in 129 | 130 | 143) [[ -n "$stop_status" ]] || stop_status="$exit_status" ;; esac
    update_fail_and_roll_back failure "${installer_ui_phase:-host}" "${installer_ui_component:-host}" \
      "it stopped before it finished (exit status ${exit_status})" "$exit_status"
    exit_status="$update_exit_status"
  fi
  # #2021: a database this run started to carry an update on, and did not.
  [[ "${update_started_database:-0}" != 1 ]] || update_stop_started_database
  deploy_lock_drop_tmp
  link_check_drop
  deploy_lock_release || true
  # A copy kept because the folder could not be put back is the user's only
  # copy of their original files; print_rollback_obstacles named it.
  # Otherwise the copy goes, with the emptied folders (any exit: a success,
  # a refusal, an engine that rolled itself back).
  # O-S2: after a success the copy is only scratch; one that cannot be
  # removed is named (release_rollback_copies says where) but does not fail
  # a finished install.
  if [[ "$rollback_keep_originals" != 1 ]]; then
    if ! release_rollback_copies && [[ "$exit_status" == 0 ]]; then
      printf 'Orbit installer: Orbit is installed; remove that copy yourself once you no longer need it.\n' >&2 || true
    fi
  fi
  if [[ -n "$engine_work_dir" ]] && ! rm -rf -- "$engine_work_dir"; then
    printf 'Orbit installer: could not remove a temporary directory: %s.\n' "$engine_work_dir" >&2 || true
    exit_status=1
  fi
  # #1986: a run that stops leaves no backup folder it made and never used.
  if [[ "$update_backup_dir_made" == 1 && "$exit_status" != 0 ]]; then
    remove_unused_backup_dir
  fi
  if [[ -n "$update_readiness_work_dir" ]]; then
    rm -rf -- "$update_readiness_work_dir" || true
  fi
  if [[ -n "$release_manifest_work_dir" ]] && ! rm -rf -- "$release_manifest_work_dir"; then
    printf 'Orbit installer: could not remove a temporary directory: %s.\n' "$release_manifest_work_dir" >&2 || true
    exit_status=1
  fi
  # #1985: last, so its closing line is the last stderr line.
  if declare -F update_record_at_exit >/dev/null; then update_record_at_exit || true; fi
  # #1915 O-R1: stty on the terminal from a background job stops it
  # (SIGTTOU), so only the terminal's foreground group restores it; TTOU is
  # ignored for a group that could not be told or that moves mid-restore.
  if [[ -n "${saved_stty:-}" ]] && ! terminal_background_job; then
    trap '' TTOU
    { stty "$saved_stty" </dev/tty 2>/dev/null; stty echo </dev/tty 2>/dev/null; } || true
  fi
  exit "$exit_status"
}

# terminal_background_job: true when this process's group is known not to be
# the terminal's foreground group (/proc, else ps); false when it is, or when
# that cannot be told.
terminal_background_job() {
  local stat fields pgid="" tpgid=""
  if { read -r stat </proc/$$/stat; } 2>/dev/null; then
    read -r -a fields <<<"${stat##*) }"
    pgid="${fields[2]:-}" tpgid="${fields[5]:-}"
  else
    read -r pgid tpgid < <(ps -o pgid= -o tpgid= -p "$$" 2>/dev/null) || true
  fi
  [[ "$pgid" =~ ^[0-9]+$ && "$tpgid" =~ ^-?[0-9]+$ && "$tpgid" -gt 0 && "$pgid" != "$tpgid" ]]
}

original_stdout_fd="" original_stderr_fd="" saved_stty=""
if { : </dev/tty; } 2>/dev/null; then saved_stty="$(stty -g </dev/tty 2>/dev/null)" || saved_stty=""; fi
exec {original_stdout_fd}>&1 {original_stderr_fd}>&2 || true
trap cleanup EXIT
# An untrapped INT/TERM/HUP ends bash with $? still 0 in the EXIT trap, so
# cleanup could not tell an interrupt from success: each becomes a non-zero
# exit instead (128 + the signal's number). installer-ui.sh saves and
# restores these around its prompts. A launcher that went away closes our
# pipes: writing to them must fail as a write, not kill the script before
# the rollback.
trap 'signal_exit 130' INT
trap 'signal_exit 143' TERM
trap 'signal_exit 129' HUP
trap '' PIPE

# manifest_list <manifest-path> <literal-key>
#
# A string array from the manifest as space-separated words, whether it is
# on one line (as the writer makes it) or several. Each word is validated by
# its caller, like manifest_field's.
manifest_list() {
  tr -d '\n' < "$1" 2> /dev/null | sed -n "s/.*\"$2\": *\[\([^]]*\)\].*/\1/p" | tr -d '" ' | tr ',' ' '
}
# The brace twin (#2113 note 86732): a one-line JSON map, braces kept, so
# `{}` and a value that is not a map read differently (empty output).
manifest_map() {
  tr -d '\n' < "$1" 2> /dev/null | sed -n "s/.*\"$2\": *\({[^}]*}\).*/\1/p"
}

# manifest_field <manifest-path> <literal-key>
#
# Extracts a string field from the release manifest (ADR-0031 #1's fixed
# schema, written by scripts/ci/write-release-manifest.sh) by literal key
# match, not a general JSON parser: safe here because write-release-manifest.sh
# always writes one field per line, every key this script reads ("digest") is
# unique in that schema, and every value read back is validated against its
# own pattern before use.
manifest_field() {
  grep -F "\"$2\":" "$1" 2> /dev/null | sed -n 's/.*: *"\([^"]*\)".*/\1/p' | head -n1
}

# check_cosign_usable
#
# A `cosign` on PATH that cannot even answer `cosign version` is treated the
# same as no cosign at all: ADR-0031 only ever asks "is cosign present", and
# a broken binary on PATH is not meaningfully different from an absent one
# for that question.
check_cosign_usable() {
  command -v cosign > /dev/null 2>&1 && cosign version > /dev/null 2>&1
}

# self_fetch_release_manifest
#
# ADR-0031 #7: when install.sh runs on its own -- no manifest handed over by
# get-orbit.sh or the launcher via ORBIT_RELEASE_MANIFEST -- it fetches and
# verifies the manifest for its own channel with the same embedded key, so
# the plain `install.sh | bash` path is also signature-checked and a moving
# tag becomes a lookup, never the identity (ADR-0008).
#
# Only the stable channel shapes get-orbit.sh itself understands -- latest,
# a vX.Y.Z pin -- have a known release-assets location. Preview is refused
# here: a preview install needs a verified release manifest passed in via
# ORBIT_RELEASE_MANIFEST instead. Any other ORBIT_CHANNEL has no self-fetch
# home either; pass ORBIT_RELEASE_MANIFEST instead.
#
# Prints the verified manifest's path on success.
self_fetch_release_manifest() {
  local asset_base key_file manifest_json manifest_sig der_file bundle
  local version_pin_pattern='^v[0-9]+\.[0-9]+\.[0-9]+$'

  if [[ "$channel" == "latest" ]]; then
    asset_base="${release_manifest_base_url}/releases/latest/download"
  elif [[ "$channel" == "preview" ]]; then
    fail "The self-fetch path only installs stable releases (ORBIT_CHANNEL=latest, the default, or a vX.Y.Z pin). A preview install needs a verified release manifest passed in via ORBIT_RELEASE_MANIFEST; see docs/releasing.md."
  elif [[ "$channel" =~ $version_pin_pattern ]]; then
    asset_base="${release_manifest_base_url}/releases/download/${channel}"
  else
    fail "ORBIT_CHANNEL (${channel}) has no known release-manifest location to fetch on its own; set ORBIT_RELEASE_MANIFEST to an already-verified manifest for this channel instead."
  fi

  # The release manifest is the one thing this script still fetches over
  # curl; OIDC discovery moved into the engine (#1212 F5).
  command -v curl >/dev/null 2>&1 || fail "curl is required to fetch the release manifest."

  release_manifest_work_dir="$(mktemp -d "${TMPDIR:-/tmp}/orbit-install-manifest.XXXXXX")" ||
    fail "Could not create a private temporary directory for the release manifest."

  key_file="$release_manifest_work_dir/trusted.pub"
  if [[ -n "${ORBIT_INSTALL_TEST_PUBLIC_KEY_FILE:-}" ]]; then
    [[ "${ORBIT_INSTALL_TEST_ALLOW_KEY_OVERRIDE:-}" == "1" ]] ||
      fail "ORBIT_INSTALL_TEST_PUBLIC_KEY_FILE is set without ORBIT_INSTALL_TEST_ALLOW_KEY_OVERRIDE=1; refusing to swap the trust anchor."
    cp "$ORBIT_INSTALL_TEST_PUBLIC_KEY_FILE" "$key_file"
  else
    printf '%s\n' "$embedded_public_key" > "$key_file"
  fi

  manifest_json="$release_manifest_work_dir/orbit-release-manifest.json"
  manifest_sig="$release_manifest_work_dir/orbit-release-manifest.json.sig"
  curl --silent --show-error --fail --location --connect-timeout 5 --max-time 60 \
    -o "$manifest_json" "${asset_base}/orbit-release-manifest.json" ||
    fail "Could not download the release manifest for channel ${channel}."
  curl --silent --show-error --fail --location --connect-timeout 5 --max-time 60 \
    -o "$manifest_sig" "${asset_base}/orbit-release-manifest.json.sig" ||
    fail "Could not download the release manifest's signature for channel ${channel}."

  der_file="$release_manifest_work_dir/manifest.sig.der"
  if ! base64 -d < "$manifest_sig" > "$der_file" 2>/dev/null || [[ ! -s "$der_file" ]]; then
    fail "The release manifest's signature is not valid base64; refusing an unverifiable manifest."
  fi
  openssl dgst -sha256 -verify "$key_file" -signature "$der_file" "$manifest_json" > /dev/null 2>&1 ||
    fail "Could not verify the release manifest's signature against the trusted key."

  if [[ "$cosign_usable" == 1 ]]; then
    bundle="$release_manifest_work_dir/orbit-release-manifest.json.sigstore.json"
    if curl --silent --show-error --fail --location --connect-timeout 5 --max-time 60 \
      -o "$bundle" "${asset_base}/orbit-release-manifest.json.sigstore.json" 2> /dev/null; then
      cosign verify-blob \
        --bundle "$bundle" \
        --certificate-identity-regexp "$countersign_identity_regexp" \
        --certificate-oidc-issuer "$countersign_oidc_issuer" \
        "$manifest_json" > /dev/null 2>&1 ||
        fail "cosign could not verify the release manifest's countersignature bundle."
    else
      # self_fetch_release_manifest only ever runs for a stable channel
      # (preview is refused above), so a missing bundle always refuses here.
      fail "No countersignature bundle for this release yet; refusing on channel ${channel}."
    fi
  fi

  # A validly signed manifest for a different release must not stand in for
  # the version asked for: an older signed release is still signed.
  if [[ "$channel" =~ $version_pin_pattern ]]; then
    local manifest_version
    # The manifest records the image label, `vX.Y.Z`.
    manifest_version="$(grep -F '"version":' "$manifest_json" | sed -n 's/.*: *"\([^"]*\)".*/\1/p' | head -n1)"
    [[ "$manifest_version" == "$channel" ]] ||
      fail "Asked for ${channel} but the signed release manifest is for ${manifest_version}; refusing."
  fi

  # Set the global directly rather than printing it for a caller to capture
  # via $(...): command substitution runs this whole function in a subshell,
  # so release_manifest_work_dir above would only ever be set in that
  # subshell and cleanup() in the parent shell would never see it -- leaking
  # orbit-install-manifest.* on every self-fetch run (#1151 #1201).
  release_manifest_path="$manifest_json"
}

# --- the engine's Docker facts (build note F3) ------------------------------

# One fact for the engine: the output of a docker call, base64-encoded byte
# for byte as $(...) captured it (so building JSON here needs no escaping),
# or null when the call failed. The engine applies every bound and pattern
# to the decoded text itself (src/lib/host-facts.ts); a gap fails closed.
encoded_fact() {
  local output
  if output="$("$@" 2>/dev/null)"; then
    printf '"%s"' "$(printf '%s' "$output" | base64 | tr -d '\n')"
  else
    printf 'null'
  fi
}

base64_string() {
  printf '"%s"' "$(printf '%s' "$1" | base64 | tr -d '\n')"
}

# note_working_dirs <docker ps lines>
#
# For each distinct `working_dir` label (the fourth field) among the lines,
# appends to working_dirs_json whether that folder exists and its physical path
# (`cd` into it, `pwd -P`, in a subshell; null when it cannot be entered), so
# the engine can tell a deployment folder that was moved or renamed from
# another folder (#1570). Only gather_host_facts calls it: it shares that
# function's variables. A label it skips (not absolute, too long, or past the
# cap) gets no fact, which the engine reads as a folder that exists elsewhere.
# The folder is gone (exists=false) by repair.sh's rule (#1804 point 6): only
# when nothing exists at the path and the nearest existing folder above it can
# be searched. Anything at the path, a file or a folder that cannot be entered
# included, exists; under an unsearchable parent the label gets no fact.
note_working_dirs() {
  local line label physical exists ancestor probe
  while IFS= read -r line || [[ -n "$line" ]]; do
    IFS='|' read -r _ _ _ label <<< "$line"
    [[ "$label" == /* && ${#label} -le 4096 && -z "${working_dir_seen[$label]:-}" ]] || continue
    ((${#working_dir_seen[@]} < 1024)) || continue
    working_dir_seen["$label"]=1
    exists=false
    # b2 O-R2: a label on a dead network mount can hang a plain test or cd
    # for good, so both run under timeout; a probe that does not answer
    # gives the label no fact, as an unsearchable parent does.
    probe=0
    timeout --signal=KILL 5s test -e "$label" </dev/null 2>/dev/null || probe=$?
    if ((probe == 0)); then
      exists=true
    elif ((probe != 1)); then
      continue
    else
      ancestor="$label"
      while [[ "$ancestor" == */ && "$ancestor" != / ]]; do ancestor="${ancestor%/}"; done
      ancestor="${ancestor%/*}"
      while [[ -n "$ancestor" && ! -e "$ancestor" ]]; do ancestor="${ancestor%/*}"; done
      [[ -n "$ancestor" ]] || ancestor=/
      [[ -d "$ancestor" && -x "$ancestor" ]] || continue
    fi
    [[ -z "$working_dirs_json" ]] || working_dirs_json+=","
    working_dirs_json+="{\"label\":$(base64_string "$label"),\"exists\":${exists},\"physical\":"
    # The label is absolute (checked above), so sh's cd cannot read it as an option.
    # shellcheck disable=SC2016 # expanded by the inner sh
    if physical="$(timeout --signal=KILL 5s sh -c 'cd "$1" && pwd -P' sh "$label" </dev/null 2>/dev/null)"; then
      working_dirs_json+="$(base64_string "$physical")}"
    else
      working_dirs_json+="null}"
    fi
  done <<< "$1"
}

# gather_host_facts
#
# Runs the docker calls the engine's volume-safety check needs, with the
# argv src/lib/database-volume-safety.ts documents for each, and leaves the
# JSON in ORBIT_INSTALL_HOST_FACTS. Every Orbit database volume on the host
# is described -- its labels, the containers attached to it, the containers
# of the project its labels name and the image of each orbit-app among them
# -- because which of them matters is the engine's decision (#1239, #1261),
# not this script's.
# The facts are JSON, not shell words: their quotes are data for the
# engine's parser.
# shellcheck disable=SC2089,SC2090
gather_host_facts() {
  local volume_list="" volume labels project container_id service
  local volumes_json="" projects_json="" images_json="" volume_list_json working_dirs_json="" volume_containers
  local -a volume_names=() project_names=() app_containers=()
  local -A project_seen=() container_seen=() working_dir_seen=()

  if volume_list="$(docker volume ls --filter "name=${database_volume_key}" --format '{{.Name}}' 2>/dev/null)"; then
    volume_list_json="$(base64_string "$volume_list")"
    while IFS= read -r volume || [[ -n "$volume" ]]; do
      [[ "$volume" == *"$database_volume_key" ]] || continue
      [[ "$volume" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || continue
      volume_names+=("$volume")
    done <<< "$volume_list"
  else
    volume_list_json=null
  fi
  ((${#volume_names[@]} <= 256)) ||
    fail "Could not verify the existing Orbit database volume; refusing to start Compose."

  for volume in "${volume_names[@]}"; do
    [[ -z "$volumes_json" ]] || volumes_json+=","
    volumes_json+="{\"name\":$(base64_string "$volume")"
    project=""
    if labels="$(docker volume inspect --format '{{index .Labels "com.docker.compose.project"}}|{{index .Labels "com.docker.compose.volume"}}' "$volume" 2>/dev/null)"; then
      volumes_json+=",\"labels\":$(base64_string "$labels")"
      project="${labels%%|*}"
    else
      volumes_json+=",\"labels\":null"
    fi
    if volume_containers="$(docker ps -a --filter "volume=$volume" --format '{{.ID}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}|{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null)"; then
      volumes_json+=",\"containers\":$(base64_string "$volume_containers")}"
      note_working_dirs "$volume_containers"
    else
      volumes_json+=",\"containers\":null}"
    fi
    if [[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ && -z "${project_seen[$project]:-}" ]]; then
      project_seen["$project"]=1
      project_names+=("$project")
    fi
  done

  for project in "${project_names[@]}"; do
    local containers=""
    [[ -z "$projects_json" ]] || projects_json+=","
    if containers="$(docker ps -a --filter "label=com.docker.compose.project=$project" \
      --format '{{.ID}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}|{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null)"; then
      projects_json+="{\"name\":$(base64_string "$project"),\"containers\":$(base64_string "$containers")}"
      note_working_dirs "$containers"
      while IFS='|' read -r container_id _ service _ || [[ -n "$container_id" ]]; do
        [[ "$service" == orbit-app && "$container_id" =~ ^[0-9a-f]{12,64}$ && -z "${container_seen[$container_id]:-}" ]] || continue
        container_seen["$container_id"]=1
        app_containers+=("$container_id")
      done <<< "$containers"
    else
      projects_json+="{\"name\":$(base64_string "$project"),\"containers\":null}"
    fi
  done

  for container_id in "${app_containers[@]}"; do
    [[ -z "$images_json" ]] || images_json+=","
    images_json+="{\"container\":$(base64_string "$container_id"),\"image\":$(encoded_fact docker inspect --format '{{.Config.Image}}' "$container_id")}"
  done

  local cosign_json=false
  [[ "$cosign_usable" == 1 ]] && cosign_json=true
  ORBIT_INSTALL_HOST_FACTS="{\"targetBasename\":$(base64_string "$(basename -- "$target_dir")"),\"targetFolder\":$(base64_string "$target_dir"),\"targetFolderLogical\":$(base64_string "$(pwd -L)")"
  ORBIT_INSTALL_HOST_FACTS+=",\"workingDirs\":[${working_dirs_json}]"
  ORBIT_INSTALL_HOST_FACTS+=",\"cosignUsable\":${cosign_json},\"imageVersion\":\"${image_version}\""
  ORBIT_INSTALL_HOST_FACTS+=",\"imageRevision\":\"${revision}\",\"appliedDigest\":\"${applied_digest}\""
  ORBIT_INSTALL_HOST_FACTS+=",\"volumeList\":${volume_list_json}"
  ORBIT_INSTALL_HOST_FACTS+=",\"volumes\":[${volumes_json}],\"projects\":[${projects_json}],\"images\":[${images_json}]}"
  export ORBIT_INSTALL_HOST_FACTS
}

# --- the engine one-off ------------------------------------------------------

# Files the engine writes on the host belong to the operator (#1210 D5).
engine_host_identity() {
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

# run_engine
#
# One `docker run --rm` of the verified image's engine (#1210 D1's shape,
# #1212 F1): the deployment directory mounted read-write at /orbit-deploy, a
# private directory for the outcome file, the launcher's directory when it
# gave one. Unlike configure.sh's one-offs it keeps the default network:
# OIDC discovery runs in here, against the same network the application
# will use (F5). `--init` makes the engine an ordinary child of a minimal
# init, so a signal reaches it as a signal. A terminal is passed through
# (D3) when there is one; machine prompts read stdin; otherwise stdin is
# closed, so a piped `curl | bash` never feeds the rest of this script to
# the engine. Sets engine_status.
#
# run_engine choose: the first run of an action the menu or auto-detect
# chooses (#2001): `--action auto --choose`, with the input a full run has.
# An update it chooses (Configure included) ends at the choice, before the
# review; an install carries on in that run.
# run_engine plan: the update's plan run (#1984): `--plan`, so the engine
# stages nothing. It asks its questions on a terminal only: with machine
# prompts it asks none, and stdin stays closed so the launcher's answers
# are left for the apply run. A Configure's plan run is given its two
# answers (ORBIT_INSTALL_CONFIGURE_PROFILE and _SCANNER, #2001).
# run_engine apply: the update's apply run after a plan, non-interactive:
# the plan's choices come in the environment (ORBIT_INSTALL_PROFILE, or a
# Configure plan's ORBIT_INSTALL_CONFIGURE_PROFILE and _SCANNER, and
# ORBIT_INSTALL_FOLDER_MOVED), with no terminal and no machine-prompt pipe.
# run_engine apply-ask: the same apply run, given the terminal (or, with
# machine prompts, the pipe) because the plan found required settings
# missing; the engine asks only for those.
# Both pass `--planned`, so the review is not shown again.
run_engine() {
  local -a docker_args=(run --rm --init)
  local action="${requested_action:-auto}" tree reason="" stage="${1:-}" taken zone
  local input=none
  local -a stage_args=()

  # The plan run's directory (#1984): its outcome has been read, and the exit
  # trap removes only the last run's.
  if [[ -n "$engine_work_dir" ]]; then
    rm -rf -- "$engine_work_dir" || fail "Could not remove a temporary directory: ${engine_work_dir}."
    engine_work_dir=""
  fi
  engine_work_dir="$(mktemp -d "${TMPDIR:-/tmp}/orbit-install-engine.XXXXXX")" ||
    fail "Could not create a private temporary directory for the install engine."
  chmod 700 "$engine_work_dir" || fail "Could not restrict the install engine's temporary directory."

  if [[ "${ORBIT_CONFIGURE_PROMPTS:-}" == machine ]]; then
    if [[ "$stage" != plan && "$stage" != apply ]]; then
      input=pipe
      docker_args+=(-i -e ORBIT_INSTALL_INTERACTIVE=1)
    fi
  elif [[ "$stage" != apply ]] && has_controlling_terminal; then
    input=terminal
    docker_args+=(-i -t -e ORBIT_INSTALL_INTERACTIVE=1)
  fi
  [[ "$plain_mode" == 1 ]] && docker_args+=(-e ORBIT_INSTALLER_PLAIN=1)
  [[ -n "${COMPOSE_PROJECT_NAME:-}" ]] && docker_args+=(-e COMPOSE_PROJECT_NAME)
  # #2028: the forward run's plan and apply runs (section 4, "Engine (E)").
  [[ "$update_forward_pending" != 1 ]] || docker_args+=(-e ORBIT_INSTALL_FORWARD=1)
  case "$stage" in
    plan)
      stage_args+=(--plan)
      # #1988: a resumed update's review is the resume's (note 72943).
      if [[ "$update_resume" == 1 ]]; then
        taken="$(stat -c %Y -- "$update_resume_backup" 2>/dev/null || printf 0)"
        docker_args+=(
          -e ORBIT_INSTALL_RESUME_FROM_VERSION="$update_resume_from_version"
          -e ORBIT_INSTALL_RESUME_FROM_DIGEST="$update_resume_from_digest"
          -e ORBIT_INSTALL_RESUME_BACKUP="$update_resume_backup"
          -e ORBIT_INSTALL_RESUME_BACKUP_TAKEN="$taken"
        )
        # #1990: this host's offset at that time; the container's is its own.
        if [[ "$taken" != 0 ]]; then
          printf -v zone '%(%z)T' "$taken"
          docker_args+=(-e ORBIT_INSTALL_RESUME_BACKUP_ZONE="$zone")
        fi
      fi
      # A plan-only run claims and removes nothing, so an earlier update's
      # staging folder install.sh has read is still there (the record's own
      # on a resume, or Q's unfinished copy before a fresh run): the engine
      # is told its name and leaves it as it is.
      if [[ "$plan_only" == 1 && -n "$update_resume_staging" ]]; then
        docker_args+=(-e ORBIT_INSTALL_RESUME_STAGING="${update_resume_staging##*/}")
      fi
      # #2001: a Configure's answers, set by the main script after the choosing run.
      [[ -z "${ORBIT_INSTALL_CONFIGURE_PROFILE+set}" ]] || docker_args+=(-e ORBIT_INSTALL_CONFIGURE_PROFILE)
      [[ -z "${ORBIT_INSTALL_CONFIGURE_SCANNER+set}" ]] || docker_args+=(-e ORBIT_INSTALL_CONFIGURE_SCANNER)
      ;;
    # choose (#2001, replacing #1985 decision 1's auto-plan): the first run
    # of an action the menu or auto-detect chooses, with the input a full
    # run has; an update it chooses ends at the choice, an install carries on.
    choose)
      stage_args+=(--choose)
      # #1998: the menu's Configure is refused at once, before its questions,
      # when the database is not running (#1985 decision 2).
      [[ "$update_database_down" != 1 ]] || docker_args+=(-e ORBIT_INSTALL_DATABASE_DOWN=1)
      ;;
    apply | apply-ask)
      # No apply run of an update without a verified backup (#1985). A
      # resumed one (#1988) has its record's, checked before the plan run,
      # and its files/ copy already: the apply run keeps the files it
      # replaces (the new ones, as they are) in a copy of its own.
      if [[ "$update_forward_active" == 1 ]]; then
        # #2028: the forward run's files step comes before its backup (step
        # 5); its record says forward, and this run's files/ keeps what the
        # apply run replaces.
        [[ "$update_record_state" == forward && -n "$update_files_dir" ]] ||
          fail_with failure retry "The forward run's record does not say it reached its files step, so the release files were not written."
        docker_args+=(-e ORBIT_INSTALL_UPDATE_FILES_DIR="$update_files_dir")
      elif [[ "$update_resume_taken" == 1 ]]; then
        [[ "$update_record_state" =~ ^(committed|started)$ && -n "$update_backup_path" && -n "$update_resume_keep_dir" ]] ||
          fail_with backup-unverified retry "The update has no verified backup, so it was not applied. Run the update again."
        docker_args+=(-e ORBIT_INSTALL_UPDATE_FILES_DIR="$update_resume_keep_dir")
      else
        [[ "$update_record_state" == backed-up && -n "$update_backup_path" && -n "$update_files_dir" ]] ||
          fail_with backup-unverified retry "The update has no verified backup, so it was not applied. Run the update again."
        docker_args+=(-e ORBIT_INSTALL_UPDATE_FILES_DIR="$update_files_dir")
      fi
      update_apply_started=1
      stage_args+=(--planned)
      # What the plan saw, still in engine_outcome: the apply run refuses
      # when the deployment no longer matches it (#1984 review).
      docker_args+=(
        -e ORBIT_INSTALL_PLANNED_FROM_VERSION="${engine_outcome[from-version]}"
        -e ORBIT_INSTALL_PLANNED_FROM_DIGEST="${engine_outcome[from-digest]}"
        -e ORBIT_INSTALL_PLANNED_TO_DIGEST="${engine_outcome[to-digest]}"
        -e ORBIT_INSTALL_PLANNED_FOLDER="${engine_outcome[folder]}"
        -e ORBIT_INSTALL_PLANNED_FROM_PROFILE="${engine_outcome[from-profile]:-}"
        -e ORBIT_INSTALL_PLANNED_FROM_SCANNER="${engine_outcome[from-scanner]:-}"
      )
      # #1998: a Configure plan's answers, set by the main script for the plan run and this run only.
      [[ -z "${ORBIT_INSTALL_CONFIGURE_PROFILE+set}" ]] || docker_args+=(-e ORBIT_INSTALL_CONFIGURE_PROFILE)
      [[ -z "${ORBIT_INSTALL_CONFIGURE_SCANNER+set}" ]] || docker_args+=(-e ORBIT_INSTALL_CONFIGURE_SCANNER)
      ;;
  esac

  if [[ -n "$launcher_config_tree" ]]; then
    tree="$launcher_config_tree"
    while [[ "$tree" == */ && "$tree" != / ]]; do
      tree="${tree%/}"
    done
    if [[ -L "$tree" ]]; then
      reason="it is a symlink"
    elif [[ ! -e "$tree" ]]; then
      reason="it does not exist"
    elif [[ ! -d "$tree" ]]; then
      reason="it is not a directory"
    elif [[ "$tree" == *:* ]] || ! tree="$(cd -- "$tree" 2>/dev/null && pwd -P)"; then
      reason="it could not be entered"
    fi
    if [[ -n "$reason" ]]; then
      docker_args+=(-e "ORBIT_LAUNCHER_CONFIG_TREE_UNAVAILABLE=${reason}")
    else
      docker_args+=(-v "${tree}:${engine_launcher_tree_mount}:rw" -e "ORBIT_LAUNCHER_CONFIG_TREE=${engine_launcher_tree_mount}")
    fi
  fi

  # ORBIT_HOST_DEPLOY_DIR makes paths the engine prints host paths, as
  # backup.sh does.
  docker_args+=(
    -e ORBIT_HOST_UID="$host_uid"
    -e ORBIT_HOST_GID="$host_gid"
    -e ORBIT_HOST_DEPLOY_DIR="$target_dir"
    -e ORBIT_IMAGE="$resolved_reference"
    -e ORBIT_CHANNEL="$channel"
    -e ORBIT_INSTALLER_ELAPSED="$((SECONDS - installer_process_started_at))"
    -e ORBIT_INSTALL_HOST_FACTS
    -e ORBIT_INSTALL_PROFILE
    -e ORBIT_INSTALL_SCANNER
    -e ORBIT_INSTALL_FOLDER_MOVED
    -e ORBIT_INSTALL_BACKUP_DIR="$update_backup_dir"
    -e ORBIT_INSTALL_BACKUP_NEEDS="${update_room_free:+$update_room_needs}"
    -e ORBIT_INSTALL_BACKUP_FREE="$update_room_free"
    -e ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS="${update_room_free:+$update_room_rollback_needs}"
    -e ORBIT_CONFIGURE_PROMPTS
    -e ORBIT_CONFIGURE_APP_URL
    -e ORBIT_CONFIGURE_OIDC_ISSUER
    -e ORBIT_CONFIGURE_OIDC_CLIENT_ID
    -e ORBIT_CONFIGURE_AUTH_MODE
    -v "${target_dir}:${engine_mount}:rw"
    -v "${engine_work_dir}:${engine_result_mount}:rw"
    --entrypoint node
    "$resolved_reference" "$engine_cli" install --action "$action" ${stage_args[@]+"${stage_args[@]}"}
    --dir "$engine_mount" --outcome "${engine_result_mount}/outcome"
  )

  engine_status=0
  case "$input" in
    terminal)
      if [[ -t 0 ]]; then
        docker "${docker_args[@]}" || engine_status=$?
      else
        docker "${docker_args[@]}" </dev/tty || engine_status=$?
      fi
      ;;
    pipe) docker "${docker_args[@]}" || engine_status=$? ;;
    *) docker "${docker_args[@]}" </dev/null || engine_status=$? ;;
  esac
}

# read_engine_outcome
#
# Reads the engine's key=value outcome file into engine_outcome[...]: only
# known keys, each value checked against its own pattern, the file a
# regular one. Returns 1 when there is no usable outcome.
declare -A engine_outcome=()
read_engine_outcome() {
  local file="${engine_work_dir}/outcome" line key value
  engine_outcome=()
  is_regular_non_symlink_file "$file" || return 1
  [[ "$(stat -c '%s' -- "$file" 2>/dev/null)" -le 8192 ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    key="${line%%=*}"
    value="${line#*=}"
    [[ "$line" == *=* ]] || return 1
    case "$key" in
      status) [[ "$value" =~ ^(ok|failed|stopped|repair)$ ]] || return 1 ;;
      fresh|model-pull|recreate|plan|configure|choice) [[ "$value" =~ ^[01]$ ]] || return 1 ;;
      # The plan's facts (#1984); folder and backup-dir come percent-encoded.
      from-version|to-version) [[ "$value" =~ ^(none|v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*))$ ]] || return 1 ;;
      from-digest|to-digest) [[ "$value" =~ ^(none|sha256:[0-9a-f]{64})$ ]] || return 1 ;;
      folder|backup-dir) [[ "$value" =~ ^/[A-Za-z0-9/._~%-]*$ && ${#value} -le 4096 ]] || return 1 ;;
      missing-config) [[ "$value" =~ ^([A-Z][A-Z0-9_]{0,63}( [A-Z][A-Z0-9_]{0,63}){0,15})?$ ]] || return 1 ;;
      profile | from-profile) [[ "$value" =~ ^(standard|processing|ai|full)$ ]] || return 1 ;;
      scanner | from-scanner) [[ "$value" =~ ^(on|off)$ ]] || return 1 ;;
      database-volume) [[ -z "$value" || "$value" =~ ^[a-z0-9][a-z0-9_-]*_orbit-db-data$ ]] || return 1 ;;
      drop-services) [[ "$value" =~ ^((orbit-tika|orbit-ollama)( (orbit-tika|orbit-ollama))?)?$ ]] || return 1 ;;
      phase|component|reason|action) [[ "$value" =~ ^[a-z][a-z-]{0,63}$ ]] || return 1 ;;
      message) [[ "$value" != *[[:cntrl:]]* && ${#value} -le 4096 ]] || return 1 ;;
      *) return 1 ;;
    esac
    engine_outcome["$key"]="$value"
  done < "$file"
  [[ -n "${engine_outcome[status]:-}" ]]
}

bounded_compose_probe() {
  # stdin is closed on purpose (#836): `timeout` runs the command in its own
  # process group, a background one when the installer has a terminal (the
  # launcher gives it one), and `compose exec` keeps stdin attached even with
  # -T. Its first read of the terminal would stop it with SIGTTIN, TERM cannot
  # wake a stopped process, and every probe would fail at the bound.
  # In a held step (#1987) the probe is held too.
  if [[ "${update_holding:-0}" == 1 ]]; then
    held_run 5 docker compose --project-name "$compose_project_name" --env-file "$environment_file" "$@"
    return $?
  fi
  if [[ "${optional_window:-0}" == 1 || "${rolling_forward:-0}" == 1 ]]; then
    run_interruptibly timeout --signal=TERM --kill-after=1s 5s \
      docker compose --project-name "$compose_project_name" --env-file "$environment_file" "$@" </dev/null
    return $?
  fi
  timeout --signal=TERM --kill-after=1s 5s \
    docker compose --project-name "$compose_project_name" --env-file "$environment_file" "$@" </dev/null
}

# stopping: an interrupt has asked the run to end (the optional phase's, or
# an update's after the commit).
stopping() {
  [[ "$optional_interrupted" == 1 || -n "$stop_status" ]]
}

# stop_point: between two steps of an update after the commit, a stop that
# came during the last one ends the run here, as a failure of the step
# about to begin (fail(), #1518).
stop_point() {
  [[ -z "$stop_status" ]] || fail "stopped"
}

# run_interruptibly <program> <argument>...
#
# In the optional phase, and on an update after the commit: runs the
# program as a background child and waits for it, so a trapped INT/TERM/HUP
# returns at once (bash runs a trap only
# after a foreground child ends), then kills the child itself -- it may not
# have had the signal: `timeout` puts itself in its own process group, and
# the signal may have been sent to this script alone. Returns 130 when
# interrupted.
run_interruptibly() {
  local status=0 tries
  "$@" &
  interruptible_pid=$!
  while :; do
    # A signal that landed before `wait` began is seen here, not after the
    # child ends by itself.
    if ! stopping; then
      if wait "$interruptible_pid"; then status=0; else status=$?; fi
    fi
    if stopping; then
      kill -TERM "$interruptible_pid" 2>/dev/null || true
      for ((tries = 0; tries < 30; tries++)); do
        kill -0 "$interruptible_pid" 2>/dev/null || break
        sleep 0.1
      done
      kill -KILL "$interruptible_pid" 2>/dev/null || true
      wait "$interruptible_pid" 2>/dev/null || true
      status=130
      break
    fi
    kill -0 "$interruptible_pid" 2>/dev/null || break
  done
  interruptible_pid=""
  return "$status"
}

probe_database_health() {
  # These variables expand inside the database container, not in the installer.
  # shellcheck disable=SC2016
  bounded_compose_probe exec -T orbit-db sh -ec \
    'exec pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"' >/dev/null 2>&1
}

probe_application_health() {
  bounded_compose_probe exec -T orbit-app node -e "$app_readiness_probe" >/dev/null 2>&1
}

probe_clamav_health() {
  bounded_compose_probe exec -T orbit-clamav clamdscan --ping 1 >/dev/null 2>&1
}

probe_tika_health() {
  bounded_compose_probe exec -T orbit-app node -e "$tika_readiness_probe" >/dev/null 2>&1
}

probe_ollama_health() {
  bounded_compose_probe exec -T orbit-ollama ollama list >/dev/null 2>&1
}

wait_for_component_health() {
  local phase="$1" component="$2" reason="$3" probe="$4"
  local deadline=$((SECONDS + 10#$readiness_timeout_seconds)) remaining pause
  while true; do
    ! stopping || return 1
    if "$probe"; then
      installer_ui_event "$phase" "$component" healthy "$reason" health
      return 0
    fi
    ! stopping || return 1
    installer_ui_event "$phase" "$component" waiting "$reason" wait
    remaining=$((deadline - SECONDS))
    ((remaining > 0)) || return 1
    pause=$((10#$readiness_poll_seconds))
    ((pause <= remaining)) || pause="$remaining"
    if [[ "$optional_window" == 1 || "$rolling_forward" == 1 ]]; then
      run_interruptibly sleep "$pause" || ! stopping || return 1
    else
      sleep "$pause"
    fi
    ((SECONDS < deadline)) || return 1
  done
}

# --- Docker's own words in a failure (#1455) ---------------------------------

# docker_reporting <command>...
#
# Runs a Docker command with its output captured in memory and bounded --
# not in a file: a full disk is one of the reasons it fails -- and, when it
# fails, keeps Docker's own words for fail() to show. pipefail keeps the
# command's own status.
#
# On an update after the commit (#1518) it runs as a background child
# (run_interruptibly), so a stop ends it at once rather than after it; the
# excerpt comes back through a pipe, still in memory. A stopped command's
# words are not kept: the stop, not Docker, is the cause. (The launcher's
# stop and a Ctrl-C reach the whole group, Docker's client included; a
# signal to this script alone ends the wait, and the pull it leaves running
# changes nothing that runs.)
docker_reporting() {
  local output status=0 words_fd
  if [[ "$rolling_forward" != 1 ]]; then
    if output="$("$@" 2>&1 | tail -c "$docker_capture_bytes")"; then
      return 0
    fi
    installer_failure_detail="$(printf '%s' "$output" | docker_output_excerpt)"
    return 1
  fi
  # A pipe open at both ends: the child writes the excerpt (at most
  # docker_output_bound characters, well inside a pipe's buffer) and a NUL,
  # and has ended before it is read, so the read never waits.
  exec {words_fd}<> <(:)
  run_interruptibly docker_reporting_child "$words_fd" "$@" || status=$?
  if ((status != 0)) && ! stopping; then
    IFS= read -r -d '' -t 1 -u "$words_fd" installer_failure_detail || true
  fi
  exec {words_fd}>&-
  ((status == 0))
}

# docker_reporting_child <fd> <command>...: docker_reporting's background
# half. pipefail keeps the command's own status.
docker_reporting_child() {
  local fd="$1" status=0
  shift
  "$@" 2>&1 | docker_output_excerpt >&"$fd" || status=$?
  printf '\0' >&"$fd"
  return "$status"
}

# docker_reporting_whole <bound-seconds> <command>...
#
# docker_reporting for the one step that is never cut part-way, `compose up`
# (#1518): an update stopped half-way through it is left with only some
# containers restarted. `timeout` runs the command in a process group of its
# own, so neither the launcher's stop (a signal to the installer's whole
# group) nor a terminal Ctrl-C reaches it, and the capture around it ignores
# INT, TERM and HUP, so its words are still read. bash runs the trap once it
# has ended. The bound is published (docs/engine-events.md): the launcher's
# grace for a stop after the commit is the bound plus a margin. stdin is
# closed, as for the probes (#836): a background group that reads the
# terminal is stopped.
docker_reporting_whole() {
  local bound="$1" output status=0
  shift
  if output="$(trap '' INT TERM HUP
    timeout --signal=TERM --kill-after=10s "${bound}s" "$@" </dev/null 2>&1 | tail -c "$docker_capture_bytes")"; then
    return 0
  else
    status=$?
  fi
  installer_failure_detail="$(printf '%s' "$output" | docker_output_excerpt)"
  # O-S3: this step is never cut short by a stop, so its failure is its own.
  failure_outlived_stop=1
  if ((status == 124 || status == 137)); then
    installer_failure_notes+=("Docker Compose did not finish within ${bound} s, so it was stopped; ORBIT_INSTALLER_COMPOSE_UP_TIMEOUT_SECONDS sets this bound (1-${compose_up_timeout_ceiling}).")
  fi
  return 1
}

# docker_output_excerpt < docker-output
#
# Docker's output as one line a terminal and the launcher can show safely:
# escape sequences, bytes that are not valid UTF-8 (a raw 8-bit C1 such as
# 0x9b, when iconv is there), C0 and UTF-8-encoded C1 controls, and the
# bidirectional overrides U+202A-202E and U+2066-2069 removed (Docker's text
# is untrusted, held to the same no-control-characters rule as the engine's
# message in read_engine_outcome), only the lines that
# report a failure kept (Compose's progress lines dropped; the last line
# when none reads as an error), joined with " | ", and only the last
# docker_output_bound characters kept: the launcher wraps the last six
# stderr lines, and a long excerpt pushes its failure menu off the screen
# (#1485). Pipes only, no temporary file: the disk may be
# what is full.
docker_output_excerpt() {
  local esc=$'\033' joined
  joined="$(tail -c "$docker_capture_bytes" |
    LC_ALL=C sed -E "s|${esc}\\[[0-9;?]*[ -/]*[@-~]||g" |
    LC_ALL=C tr '\r\t' '\n ' |
    { if command -v iconv >/dev/null 2>&1; then iconv -c -f UTF-8 -t UTF-8 2>/dev/null || true; else cat; fi; } |
    LC_ALL=C sed $'s/\xc2[\x80-\x9f]//g; s/\xe2\x80[\xaa-\xae]//g; s/\xe2\x81[\xa6-\xa9]//g' |
    LC_ALL=C tr -d '\000-\010\013-\037\177' |
    LC_ALL=C awk '
      { gsub(/^ +| +$/, "") }
      length($0) == 0 { next }
      { last = $0 }
      /^(Network|Volume|Container|Image|Service) .* (Creating|Created|Recreate|Recreated|Starting|Started|Stopping|Stopped|Removing|Removed|Waiting|Healthy|Running|Exited|Pulling|Pulled|Building|Built|Skipped)$/ { next }
      tolower($0) ~ /error|fail|denied|refused|cannot|unable|no space|not found|invalid|timed out|timeout/ {
        printf "%s%s", separator, $0; separator = " | "; kept = 1
      }
      END { if (!kept && length(last) > 0) printf "%s", last }')" || joined=""
  if ((${#joined} > docker_output_bound)); then
    joined="...${joined: -$((docker_output_bound - 3))}"
  fi
  printf '%s' "$joined"
}

# --- the fresh-install rollback (#1456) --------------------------------------
#
# All-or-nothing install with a start record and rollback: a write-ahead
# journal with compensating undo, and quarantine instead of deletion. A fresh
# install -- an empty folder, or one holding only the pre-provisioned
# .env-orbit and .orbit-secrets (guarantee #6) -- that fails after the
# engine's commit puts the folder back as it found it and removes what it
# created in Docker: containers first, while docker-compose.yml still exists,
# then volumes by exact name. Before its first write the engine journals
# every path it may create; the rollback removes exactly those, and moves
# anything else new aside into orbit-install-backups/<stamp>/ inside the
# folder, never deleting it. Nothing is kept between runs: a rollback that
# cannot finish says what is left, and the next run starts from what it finds
# in the folder. The engine's own file transaction cannot do this part: it
# ends at its commit, before Compose runs, and removes its backup then (#56).
# An update has its own rollback, to its files copy and backup (#1987, below).

# backup_root_is_sane
#
# orbit-install-backups is the installer's own folder by contract: a real
# directory of that name is ignored by everything that decides whether a
# folder is fresh, and nothing in it is ever read, run, moved or deleted. A
# symlink (dangling or not) or a file of that name is not usable.
backup_root_is_sane() {
  [[ ! -L "$backup_root" ]] && { [[ ! -e "$backup_root" ]] || [[ -d "$backup_root" ]]; }
}

# backup_dir_refused <required|optional> <reason>
#
# A dated folder that could not be made: a root this run made is removed
# again; with `required` the install is refused before anything changed,
# saying which cause applied and what to do, since each needs a different
# fix before a retry can work.
backup_dir_refused() {
  if [[ "$backup_root_created" == 1 ]] && rmdir -- "$backup_root" 2>/dev/null; then
    backup_root_created=0
  fi
  [[ "$1" == required ]] || return 1
  installer_ui_phase=host
  installer_ui_component=host
  fail_with failure abort "Could not make a backup folder under $(printf '%q' "$backup_root"): $2 Nothing was changed."
}

# prepare_backup_dir <required|optional>
#
# Makes this run's dated folder, backup_dir: orbit-install-backups/<stamp>,
# the stamp the run's UTC start time, `-2`..`-9` appended when that name
# exists. Each is an atomic `mkdir` (never `mkdir -p`), so an existing name is
# never reused or emptied. The root is made 0700 or, when it exists, accepted
# only as a real directory owned by the current user, and made 0700: it may
# hold secrets moved aside. With `required` a folder that cannot be made
# refuses the install before anything is changed; with `optional` (a
# rollback with a file to move) it returns 1.
prepare_backup_dir() {
  local mode="$1" suffix
  if [[ ! "$run_stamp" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]; then
    backup_dir_refused "$mode" "the clock could not be read to date it. Check that the date command works, then try again."
    return 1
  fi
  if ! backup_root_is_sane; then
    backup_dir_refused "$mode" "it is a link or a file, not a folder. Rename or remove it, then try again."
    return 1
  fi
  if [[ -d "$backup_root" ]]; then
    if [[ ! -O "$backup_root" ]] || ! chmod 700 -- "$backup_root"; then
      backup_dir_refused "$mode" "it is owned by another user or cannot be made private (0700) by this user. Change its owner to this user (chown), or rename or remove it, then try again."
      return 1
    fi
  elif mkdir -m 700 -- "$backup_root"; then
    backup_root_created=1
  else
    backup_dir_refused "$mode" "could not create it. Check that the install folder is writable by this user and has free space, then try again."
    return 1
  fi
  for suffix in "" -2 -3 -4 -5 -6 -7 -8 -9; do
    if mkdir -m 700 -- "${backup_root}/${run_stamp}${suffix}" 2>/dev/null; then
      backup_dir="${backup_root}/${run_stamp}${suffix}"
      return 0
    fi
    # Only a name that already exists moves on to the next suffix; any other
    # failure would fail the same way for every suffix.
    if [[ ! -e "${backup_root}/${run_stamp}${suffix}" && ! -L "${backup_root}/${run_stamp}${suffix}" ]]; then
      backup_dir_refused "$mode" "could not create a dated folder in it. Check that it is writable by this user and has free space, then try again."
      return 1
    fi
  done
  backup_dir_refused "$mode" "all nine dated names for this second ($run_stamp to $run_stamp-9) are already taken. Remove old dated folders you no longer need from it, then try again."
  return 1
}

# snapshot_fresh_target
#
# The start record for the files: before the engine runs, a candidate fresh
# folder's own entries are copied with `cp -a` (content, modes and structure,
# as the engine's rollback/original backup does, #9 #47) into
# orbit-install-backups/<stamp>/originals/ inside the folder, never under the
# home, state or temporary directory. Any other folder is an update or a
# refusal, and gets no start record.
#
# #1943 O-S1: a rollback's aside is ignored only while its original is in the
# folder. A lone aside means a restore was killed after the original was
# moved aside, so the folder is not known to be fresh: the run stops before
# anything is written, naming the aside, every backed-up copy of its original
# and the step that recovers it. The original is not put back automatically:
# the aside carries no stamp, so with two dated copies the choice is a guess.
snapshot_fresh_target() {
  local saved_options name original found
  local -a entries=() originals=() asides=() copies=()
  saved_options="$(shopt -p nullglob dotglob)" || true
  shopt -s nullglob dotglob
  entries=(*)
  eval "$saved_options"
  for name in "${entries[@]}"; do
    case "$name" in
      .env-orbit | .orbit-secrets) originals+=("$name") ;;
      # O-R1: a rollback's aside left by an interrupted restore is the
      # installer's own; it is not an original and is not copied.
      ..env-orbit.orbit-restore.*.aside | ..orbit-secrets.orbit-restore.*.aside) asides+=("$name") ;;
      orbit-install-backups) ;;
      *) return 0 ;;
    esac
  done
  for name in "${asides[@]}"; do
    original="${name#.}"
    original="${original%%.orbit-restore.*}"
    [[ -e "$original" || -L "$original" ]] && continue
    saved_options="$(shopt -p nullglob dotglob)" || true
    shopt -s nullglob dotglob
    copies=(orbit-install-backups/*/originals/"$original")
    eval "$saved_options"
    if ((${#copies[@]} > 0)); then
      found="$(printf ' %q' "${copies[@]}")"
      found="Copies of ${original} were found at:${found}."
    else
      found="No copy of ${original} was found under orbit-install-backups."
    fi
    installer_ui_phase=host
    installer_ui_component=host
    fail_with failure abort "$(printf '%q' "$name") is left from an interrupted rollback, and ${original} is not in this folder. ${found} Copy the original back, or remove the aside if you meant an empty folder, then install again. Nothing was changed."
  done
  backup_root="${target_dir}/orbit-install-backups"
  if ! backup_root_is_sane; then
    installer_ui_phase=host
    installer_ui_component=host
    fail_with failure abort "$(printf '%q' "$backup_root") is not a folder: the installer keeps its backups under that name and cannot use a file or a link there. Rename it, then install again. Nothing was changed."
  fi
  # An empty folder has nothing to copy: its record is the empty list, and
  # its backup folder is made only when a rollback has a file to move aside.
  # Armed from here like any fresh folder.
  if ((${#originals[@]} == 0)); then
    rollback_snapshot_taken=1
    rollback_armed=1
    return 0
  fi
  prepare_backup_dir required
  for name in "${originals[@]}"; do
    # Recorded before the copy, so a copy that dies part-way is removed too.
    rollback_original_entries+=("$name")
    if ! { [[ -d "${backup_dir}/originals" ]] || mkdir -m 700 -- "${backup_dir}/originals"; } ||
      ! cp -a -- "$name" "${backup_dir}/originals/${name}"; then
      rm -rf -- "${backup_dir:?}/originals" || true
      release_rollback_copies || true
      backup_dir=""
      rollback_original_entries=()
      installer_ui_phase=host
      installer_ui_component=host
      fail_with failure abort "Could not copy this folder's files to put it back if the install fails; nothing was changed. Check that you can read everything in this folder and that there is space for a copy in it, then install again."
    fi
  done
  rollback_snapshot_taken=1
  # Armed from here, not from the engine's outcome: an interrupt while the
  # engine runs may land after its commit. Putting the copy back over a
  # folder the engine never changed leaves it as it was.
  rollback_armed=1
}

# target_unchanged_since_snapshot
#
# O-F5: whether the fresh folder is exactly as snapshot_fresh_target found
# it: the same entries (besides orbit-install-backups) and each original
# identical to its copy. Anything it cannot show (a new entry, a difference,
# no diff) counts as changed, so the rollback still runs.
target_unchanged_since_snapshot() {
  local saved_options name known original
  local -a entries=()
  [[ "$rollback_snapshot_taken" == 1 ]] || return 1
  command -v diff >/dev/null 2>&1 || return 1
  saved_options="$(shopt -p nullglob dotglob)" || true
  shopt -s nullglob dotglob
  entries=(*)
  eval "$saved_options"
  for name in "${entries[@]}"; do
    [[ "$name" != orbit-install-backups ]] || continue
    known=0
    for original in "${rollback_original_entries[@]}"; do
      [[ "$name" != "$original" ]] || known=1
    done
    [[ "$known" == 1 ]] || return 1
  done
  for name in "${rollback_original_entries[@]}"; do
    [[ -e "$name" || -L "$name" ]] || return 1
    diff -r --no-dereference -q -- "${backup_dir}/originals/${name}" "$name" >/dev/null 2>&1 || return 1
  done
  return 0
}

# list_deployment_volumes <array-name>
#
# This project's own volumes that exist now, by exact name; returns 1 when
# Docker cannot say.
list_deployment_volumes() {
  local -n found_volumes="$1"
  local listing key name status=0
  found_volumes=()
  listing="$(bounded_docker 5 volume ls --filter "name=${compose_project_name}_orbit-" --format '{{.Name}}' 2>/dev/null)" || status=$?
  if ((status != 0)); then
    # The substitution's subshell cannot set the flag here, so set it again.
    note_rollback_docker_timeout "$status"
    return 1
  fi
  for key in "${deployment_volume_keys[@]}"; do
    name="${compose_project_name}_${key}"
    if [[ $'\n'"$listing"$'\n' == *$'\n'"$name"$'\n'* ]]; then
      found_volumes+=("$name")
    fi
  done
}

# created_deployment_volumes <array-name>
#
# The volumes this attempt created: there now, not there before `compose up`.
created_deployment_volumes() {
  local -n created_volumes="$1"
  local -a current=()
  local name before
  created_volumes=()
  list_deployment_volumes current || return 1
  for name in "${current[@]}"; do
    for before in "${rollback_preexisting_volumes[@]}"; do
      [[ "$name" != "$before" ]] || continue 2
    done
    created_volumes+=("$name")
  done
}

# shell_words <word>...
#
# A command line for the user to paste: every word shell-quoted, so a
# folder or project name can never become shell syntax.
shell_words() {
  local line
  printf -v line '%q ' "$@"
  printf '%s' "${line% }"
}

# bounded_docker <seconds> <docker-argument>...
#
# One Docker call that a hung daemon cannot hold past its bound (plus a
# second for the KILL); the timeout's exit 124 is a failure like any other.
# Bash runs a trapped signal only after its foreground child ends, and
# `timeout` runs in its own process group, out of reach of a terminal's
# Ctrl-C, so the bound is also the longest a trapped interrupt waits.
# stdin is closed for the reason given at bounded_compose_probe.
# Inside the rollback the bound is also trimmed to the time left on
# rollback_docker_deadline (deadline propagation: min(own cap, time left)),
# and with none left Docker is not run at all; either way of running out
# sets rollback_docker_timed_out so the report can name the cause.
bounded_docker() {
  local seconds="$1" left status=0
  shift
  if [[ -n "$rollback_docker_deadline" ]]; then
    left=$((rollback_docker_deadline - SECONDS))
    if ((left <= 0)); then
      rollback_docker_timed_out=1
      return 124
    fi
    ((seconds <= left)) || seconds="$left"
  fi
  timeout --signal=TERM --kill-after=1s "${seconds}s" docker "$@" </dev/null || status=$?
  note_rollback_docker_timeout "$status"
  return "$status"
}

# note_rollback_docker_timeout <status>
#
# Inside the rollback, a bounded Docker call that ran out of time: 124 when
# the TERM ended it, 137 when it ignored the TERM and the KILL did.
note_rollback_docker_timeout() {
  [[ -n "$rollback_docker_deadline" ]] || return 0
  [[ "$1" != 124 && "$1" != 137 ]] || rollback_docker_timed_out=1
}

# rollback_docker
#
# This attempt's volumes listed, then the containers down while
# docker-compose.yml is still in place, then each listed volume removed by
# its exact name -- never a wildcard, a prune or `down --volumes`, which
# would take a volume that predates this attempt. Only after `compose up`
# was tried: nothing earlier creates a container or a volume. Returns 1
# when something could not be removed.
rollback_docker() {
  local name
  local -a created=()
  [[ "$compose_started" == 1 ]] || return 0
  # Listed before `down`, the step most likely to hang, so a failed `down`
  # still knows which volumes the stop command must remove. The volumes
  # exist once `compose up` ran, so this list is already complete. Each
  # call's cap (listing 5 s, down 6 s, each removal 5 s) fits inside the
  # 8 s deadline rollback_fresh_install sets, which they all share.
  if ! created_deployment_volumes created; then
    # A daemon that cannot list in 5 s will not stop the containers in the
    # time left; the printed stop command does that later.
    rollback_volumes_unlisted=1
    rollback_down_failed=1
    return 1
  fi
  # The containers are being removed, so a short stop loses nothing: 2 s
  # to stop, the rest of the 6 s to kill and remove them and the network.
  if ! bounded_docker 6 compose --project-name "$compose_project_name" --env-file "$environment_file" \
    down --remove-orphans --timeout 2 >/dev/null 2>&1; then
    # The containers may still be running and using the volumes, so the
    # volumes are left: the one stop command removes them once the
    # containers are gone.
    rollback_down_failed=1
    rollback_down_volumes=("${created[@]}")
    return 1
  fi
  for name in "${created[@]}"; do
    bounded_docker 5 volume rm -- "$name" >/dev/null 2>&1 || rollback_failed_volumes+=("$name")
  done
  ((${#rollback_failed_volumes[@]} == 0))
}

# read_engine_journal
#
# Fills rollback_engine_entries from the engine's journal, `written` beside
# its outcome: one relative path per line, a directory the engine owns whole
# with a trailing slash. It crosses from the image to the host, so it is used
# only when it is a small regular file whose every line is a plain relative
# path with no `.` or `..` component, and every claim matches what stands in
# the folder: a file claimed where a directory is, or the reverse, is an
# older engine's journal of top-level names. Otherwise (or an image that
# writes none) it is not trusted, and every new entry but the scratch names
# is moved aside. Never fails.
read_engine_journal() {
  local file line size component path
  local path_pattern='^[A-Za-z0-9._-]{1,255}(/[A-Za-z0-9._-]{1,255})*/?$'
  local -a names=() components=()
  rollback_engine_entries=()
  rollback_journal_present=0
  [[ -n "$engine_work_dir" ]] || return 0
  file="${engine_work_dir}/written"
  is_regular_non_symlink_file "$file" || return 0
  size="$(wc -c < "$file" 2>/dev/null)" || return 0
  size="${size//[[:space:]]/}"
  if [[ ! "$size" =~ ^[0-9]+$ ]] || ((size > 8192)); then
    return 0
  fi
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ $path_pattern ]] || return 0
    IFS=/ read -r -a components <<< "${line%/}"
    for component in "${components[@]}"; do
      [[ "$component" != . && "$component" != .. ]] || return 0
    done
    names+=("$line")
  done < "$file" || return 0
  for line in "${names[@]}"; do
    path="${target_dir}/${line%/}"
    if [[ "$line" == */ ]]; then
      if [[ -L "$path" ]] || { [[ -e "$path" ]] && [[ ! -d "$path" ]]; }; then
        return 0
      fi
    elif [[ -d "$path" && ! -L "$path" ]]; then
      return 0
    fi
  done
  rollback_engine_entries=("${names[@]}")
  rollback_journal_present=1
}

rollback_moved_clause() {
  [[ "$rollback_moved" != 1 ]] || printf ' apart from the files moved out and named above,'
}

# O-F3: the end of the closing line, by what existed. Containers and volumes
# exist only once Compose has begun starting them.
rollback_docker_clause() {
  if [[ "$compose_started" == 1 ]]; then
    printf ',%s and the containers and volumes it created are removed' "$(rollback_moved_clause)"
  else
    rollback_moved_phrase
  fi
}

# The same, inside a sentence that goes on after it.
rollback_moved_phrase() {
  [[ "$rollback_moved" != 1 ]] || printf ', apart from the files moved out and named above'
}

# The unit rule, in the closing line, which is the one a launcher showing the
# last few lines still has.
rollback_unit_clause() {
  ((${#rollback_original_entries[@]} == 0)) ||
    printf ' (.env-orbit and .orbit-secrets put back as a unit: anything changed in or added to them while the install ran was replaced)'
}

# rollback_obstacle <format> <path>
#
# One sentence naming what the rollback could not do, the path shell-quoted.
rollback_obstacle() {
  local sentence
  # shellcheck disable=SC2059 # the formats are this script's own
  printf -v sentence "$1" "$(printf '%q' "$2")"
  rollback_obstacles+=("$sentence")
  rollback_entry_failed=1
  rollback_folder_failed=1
}

# rollback_move <relative-path> <moved|engine>
#
# Moves an entry into the dated folder's moved/ or engine/, its relative path
# kept, parents made 0700. A destination that already exists is never
# overwritten. In the planning walk it only notes that the dated folder is
# needed. Returns 1 when the entry was not moved.
rollback_move() {
  local destination="${backup_dir}/$2/$1"
  if [[ "$rollback_walk" == plan ]]; then
    rollback_needs_backup=1
    return 1
  fi
  [[ -n "$backup_dir" && ! -e "$destination" && ! -L "$destination" ]] || return 1
  (umask 077 && mkdir -p -- "${destination%/*}") || return 1
  mv -- "${target_dir}/$1" "$destination"
}

# rollback_claim_of <relative-path>
#
# Sets rollback_claim: `own` when the journal claims the path (a file, or a
# directory whole), `parent` when it claims something inside it, else `none`.
rollback_claim_of() {
  local claim
  rollback_claim=none
  for claim in "${rollback_engine_entries[@]}"; do
    if [[ "$claim" == "$1" || "$claim" == "$1/" ]]; then
      rollback_claim=own
      return 0
    fi
    [[ "$claim" != "$1/"?* ]] || rollback_claim=parent
  done
}

# rollback_entry <relative-path>
#
# One entry of the walk (rollback_walk is `plan` or `apply`). A path the
# journal claims is removed, or, when the containers could not be stopped,
# moved into engine/; a real directory holding claimed paths is descended
# into and then removed with rmdir, which cannot remove anything left in it;
# anything else is moved into moved/ (or, with no journal and the containers
# still up, into engine/ with everything else new).
rollback_entry() {
  local relative="$1" path="${target_dir}/$1" saved_options child
  local -a children=()
  if [[ "$rollback_journal_present" == 1 ]]; then
    rollback_claim_of "$relative"
    case "$rollback_claim" in
      own)
        if [[ "$rollback_down_failed" == 1 ]]; then
          rollback_move "$relative" engine || [[ "$rollback_walk" == plan ]] ||
            rollback_obstacle 'Could not move %s aside.' "$path"
        elif [[ "$rollback_walk" == apply ]] && ! rm -rf -- "$path"; then
          rollback_obstacle 'Could not remove %s.' "$path"
        fi
        return 0
        ;;
      parent)
        if [[ -d "$path" && ! -L "$path" ]]; then
          saved_options="$(shopt -p nullglob dotglob)" || true
          shopt -s nullglob dotglob
          children=("$path"/*)
          eval "$saved_options"
          for child in "${children[@]}"; do
            rollback_entry "${relative}/${child##*/}"
          done
          if [[ "$rollback_walk" == apply ]] && ! rmdir -- "$path" 2>/dev/null; then
            rollback_obstacle 'Could not remove %s.' "$path"
          fi
          return 0
        fi
        ;;
    esac
  fi
  if [[ "$rollback_journal_present" != 1 && "$rollback_down_failed" == 1 ]]; then
    if rollback_move "$relative" engine; then
      rollback_kept_unrecorded=1
      return 0
    fi
  elif rollback_move "$relative" moved; then
    rollback_moved_aside=1
    return 0
  fi
  [[ "$rollback_walk" == plan ]] || rollback_obstacle 'Could not move %s aside.' "$path"
}

# rollback_walk_folder <path>...
#
# The walk over the folder's top-level entries: the originals and
# orbit-install-backups are skipped; the engine's fixed scratch names are
# removed; everything else goes through rollback_entry.
rollback_walk_folder() {
  local path name original
  for path in "$@"; do
    name="${path##*/}"
    [[ -e "$path" || -L "$path" ]] || continue
    for original in "${rollback_original_entries[@]}"; do
      [[ "$name" != "$original" ]] || continue 2
    done
    [[ "$name" != orbit-install-backups ]] || continue
    # Fixed by contract: made before the engine's first staged write, or the
    # engine's atomic-write and lock-reclaim scratch names.
    case "$name" in
      .orbit-install-staging.* | .orbit-engine.lock | \
        .env-orbit.installing.* | .env-orbit.updating.* | .env-orbit.migrating.* | .orbit-engine.lock.stale-*)
        if [[ "$rollback_walk" == apply ]] && ! rm -rf -- "$path"; then
          rollback_obstacle 'Could not remove %s.' "$path"
        fi
        continue
        ;;
    esac
    rollback_entry "$name"
  done
}

# restore_originals
#
# Puts each original entry back from originals/ as a unit, staged then
# switched (O-R4): the copy is made with `cp -a` beside the entry and verified
# with `diff -r`, then the current entry is removed (or, when the containers
# could not be stopped, moved into engine/, where the stop command needs it)
# and the staged copy renamed into place. When the staging copy fails and the
# entry is still there, restore_original_aside puts the entry aside and copies
# straight into place (O-R1). A put-back that fails keeps the copy and names it.
restore_originals() {
  local name path staged copy="${backup_dir}/originals"
  for name in "${rollback_original_entries[@]}"; do
    path="${target_dir}/${name}"
    # O-R4: stage then switch. The copy is made and checked beside the path
    # first, so a copy that fails leaves what is there untouched; only then
    # is the current entry removed (one that cannot be is an obstacle, as
    # before) and the staged copy renamed into place.
    staged="${target_dir}/.${name}.orbit-restore.$$"
    rm -rf -- "$staged" 2>/dev/null || true
    if ! cp -a -- "${copy}/${name}" "$staged" ||
      ! diff -r --no-dereference -- "${copy}/${name}" "$staged" >/dev/null 2>&1; then
      rm -rf -- "$staged" 2>/dev/null || true
      # O-R1: with the path still there, put it aside and copy into place.
      if [[ -e "$path" || -L "$path" ]]; then
        restore_original_aside "$name" "$staged" || rollback_restore_failed "$path"
      else
        rollback_restore_failed "$path"
      fi
      continue
    fi
    if [[ -e "$path" || -L "$path" ]]; then
      if [[ "$rollback_down_failed" == 1 ]]; then
        rollback_move "$name" engine || {
          rm -rf -- "$staged" 2>/dev/null || true
          rollback_restore_failed "$path"
          continue
        }
      elif ! rm -rf -- "$path"; then
        rm -rf -- "$staged" 2>/dev/null || true
        rollback_restore_failed "$path"
        continue
      fi
    fi
    if ! mv -T -- "$staged" "$path"; then
      rm -rf -- "$staged" 2>/dev/null || true
      rollback_restore_failed "$path"
    fi
  done
}

# restore_original_aside <name> <staged>
#
# O-R1: the fallback when the staged copy could not be made. The current
# entry is renamed to "<staged>.aside" (or, when the containers could not be
# stopped, moved into engine/ as before), the original is copied straight
# into place with `cp -a` and checked with `diff -r`, and only then is the
# aside removed. If that copy fails too, the partial copy is removed (the
# original is still in originals/) and the aside is moved back; an aside
# that cannot be moved back is kept and named. Returns 1 when the original
# is not back in place.
restore_original_aside() {
  local name="$1" path="${target_dir}/$1" source="${backup_dir}/originals/$1" aside="$2.aside"
  if [[ "$rollback_down_failed" == 1 ]]; then
    aside="${backup_dir}/engine/${name}"
    rollback_move "$name" engine || return 1
  else
    [[ ! -e "$aside" && ! -L "$aside" ]] || return 1
    mv -T -- "$path" "$aside" || return 1
  fi
  if cp -a -- "$source" "$path" &&
    diff -r --no-dereference -- "$source" "$path" >/dev/null 2>&1; then
    if [[ "$rollback_down_failed" != 1 ]] && ! rm -rf -- "$aside"; then
      rollback_obstacle 'Could not remove %s, which holds what the install left in place of the original.' "$aside"
    fi
    return 0
  fi
  if { [[ ! -e "$path" && ! -L "$path" ]] || rm -rf -- "$path"; } &&
    [[ ! -e "$path" && ! -L "$path" ]] && mv -T -- "$aside" "$path"; then
    return 1
  fi
  # Not an entry to clear: the aside may sit under the backups folder
  # (engine/), and the caller's rollback_restore_failed names the copy of the
  # original and the closing "Replace ..." line (guarantee 58).
  rollback_obstacles+=("Could not move $(printf '%q' "$aside") back; it holds what the install left in place of the original. Keep it: the original is in $(printf '%q' "${backup_dir}/originals").")
  rollback_folder_failed=1
  return 1
}

rollback_restore_failed() {
  rollback_keep_originals=1
  rollback_restore_named=1
  rollback_restore_failed_paths+=("$1")
  rollback_obstacles+=("Could not put back $(printf '%q' "$1"); a copy of the original is kept in $(printf '%q' "${backup_dir}/originals").")
  rollback_folder_failed=1
}

# rollback_files
#
# Puts the folder back (section 2 of the design, redesign r5): a planning
# walk first, so the dated folder is made only when something has to be moved
# into it -- if it cannot be made, nothing is moved and the folder is left as
# the rollback found it -- then the walk itself, then the originals.
rollback_files() {
  local saved_options
  local -a present=()
  # Read here, not after the engine: a signal's trap reaches the rollback
  # before any line after run_engine.
  read_engine_journal
  [[ "$rollback_snapshot_taken" == 1 && -n "$target_dir" && "$target_dir" != / ]] || return 1
  saved_options="$(shopt -p nullglob dotglob)" || true
  shopt -s nullglob dotglob
  present=("$target_dir"/*)
  eval "$saved_options"
  rollback_walk=plan
  rollback_needs_backup=0
  rollback_walk_folder "${present[@]}"
  if [[ "$rollback_needs_backup" == 1 ]]; then
    if [[ -n "$backup_dir" ]] && ! backup_root_is_sane; then
      backup_dir=""
    elif [[ -z "$backup_dir" ]]; then
      prepare_backup_dir optional 2>/dev/null || true
    fi
    if [[ -z "$backup_dir" ]]; then
      rollback_obstacles+=("Could not make $(printf '%q' "$backup_root") to keep files in; nothing was moved.")
      rollback_nothing_moved=1
      rollback_folder_failed=1
      return 1
    fi
  fi
  rollback_walk=apply
  rollback_walk_folder "${present[@]}"
  restore_originals
  if [[ "$rollback_moved_aside" == 1 && "$rollback_journal_present" == 1 ]]; then
    rollback_report+=("Files this install did not write were moved, not deleted: they are in $(printf '%q' "${backup_dir}/moved")")
  elif [[ "$rollback_moved_aside" == 1 ]]; then
    rollback_report+=("The engine did not record which files it wrote (an image older than this installer, or an engine that stopped before recording), so everything new was moved, not deleted: it is in $(printf '%q' "${backup_dir}/moved")")
  elif [[ "$rollback_kept_unrecorded" == 1 ]]; then
    rollback_report+=("The engine did not record which files it wrote (an image older than this installer, or an engine that stopped before recording), and the containers' stop command needs its files, so everything new was kept together, not deleted, in $(printf '%q' "${backup_dir}/engine")")
  fi
  [[ "$rollback_moved_aside" != 1 && "$rollback_kept_unrecorded" != 1 ]] || rollback_moved=1
  [[ "$rollback_folder_failed" != 1 ]]
}

# rollback_fresh_install
#
# Docker first (Compose needs the files it is about to lose), then the
# folder, which is put back even when the containers could not be stopped:
# what the engine wrote is then kept whole in engine/, where the one stop
# command runs. Returns 0 only when everything the attempt created is gone.
# Sets rollback_action: `retry` when installing again can work (after the
# one command, when there is one), `abort` when the folder could not be put
# back. A second interrupt does not stop it half-way: INT, TERM and HUP are
# caught (not ignored, which every child would inherit) until it ends; a
# signal waits for the current Docker call. All its Docker calls share one
# 8 s deadline: the launcher kills 15 s after its TERM, a TERM landing in a
# bounded probe may already have cost 6 s, and the last kill-after adds 1 s.
rollback_fresh_install() {
  local status=0 stop_dir
  rollback_obstacles=()
  rollback_report=()
  rollback_down_failed=0
  rollback_down_volumes=()
  rollback_failed_volumes=()
  rollback_folder_failed=0
  rollback_restore_failed_paths=()
  rollback_entry_failed=0
  rollback_nothing_moved=0
  rollback_volumes_unlisted=0
  rollback_recovery_command=""
  rollback_stop_command=""
  trap 'rollback_interrupted=130' INT; trap 'rollback_interrupted=143' TERM; trap 'rollback_interrupted=129' HUP
  installer_ui_event rollback installer running rollback rollback 2>/dev/null || true
  rollback_docker_timed_out=0
  rollback_docker_deadline=$((SECONDS + 8))
  rollback_docker || status=1
  rollback_docker_deadline=""
  # First in the report, so it precedes the obstacles it explains.
  [[ "$rollback_docker_timed_out" != 1 ]] ||
    rollback_report+=("Docker did not finish within 8 s, so the rollback stopped waiting for it; what it could not do is named below. Once Docker is answering again (check that it is running and its disk is not full), run the command below.")
  rollback_files || status=1
  if [[ "$rollback_down_failed" == 1 ]]; then
    stop_dir="$target_dir"
    if [[ -n "$backup_dir" ]] && is_regular_non_symlink_file "${backup_dir}/engine/docker-compose.yml"; then
      stop_dir="${backup_dir}/engine"
    fi
    rollback_stop_command="cd $(printf '%q' "$stop_dir") && $(shell_words docker compose --project-name "$compose_project_name" --env-file "$environment_file" down --remove-orphans)"
    ((${#rollback_down_volumes[@]} == 0)) ||
      rollback_stop_command+=" && $(shell_words docker volume rm -- "${rollback_down_volumes[@]}")"
  fi
  if [[ "$status" == 0 ]]; then
    rollback_outcome=complete
    rollback_action=retry
    installer_ui_event rollback installer completed rollback rollback 2>/dev/null || true
  elif [[ "$rollback_folder_failed" == 1 ]]; then
    # Installing again cannot work until the person acts: no command, and
    # the copy of the originals is kept.
    rollback_outcome=incomplete
    rollback_action=abort
    ((${#rollback_original_entries[@]} == 0)) || rollback_keep_originals=1
  else
    # The folder is fresh again; what is left is in Docker.
    rollback_outcome=incomplete
    rollback_action=retry
    if [[ -n "$rollback_stop_command" ]]; then
      rollback_recovery_command="$rollback_stop_command"
    elif ((${#rollback_failed_volumes[@]} > 0)); then
      rollback_recovery_command="$(shell_words docker volume rm -- "${rollback_failed_volumes[@]}")"
    fi
  fi
  [[ "$rollback_keep_originals" == 1 ]] || release_rollback_copies || true
  ((rollback_interrupted == 0)) ||
    printf 'Orbit installer: An interrupt arrived during the rollback; the rollback was finished first.\n' >&2 || true
  trap 'signal_exit 130' INT
  trap 'signal_exit 143' TERM
  trap 'signal_exit 129' HUP
  return "$status"
}

# print_rollback_report
#
# What the rollback moved, and where it is kept, one line each.
print_rollback_report() {
  local line
  for line in "${rollback_report[@]}"; do
    printf 'Orbit installer: %s\n' "$line" >&2 || true
  done
}

# print_rollback_obstacles
#
# The report of a rollback that could not finish: what is left, then the
# next step. A command is alone on its own line so it can be copied whole.
# Nothing here asks the person to delete anything, and the closing line
# fits the obstacle: an original to copy back, files left in the folder, or
# entries to clear (never the copy of the originals).
print_rollback_obstacles() {
  local obstacle name path copy_line
  local no_volume_line='If the next install names a volume this install left, remove that volume by the name it prints.'
  print_rollback_report
  if [[ "$rollback_folder_failed" == 1 ]]; then
    if [[ "$rollback_down_failed" == 1 ]]; then
      printf 'Orbit installer: This install could not be fully rolled back: the containers could not be stopped.\n' >&2 || true
    else
      printf 'Orbit installer: This install could not be fully rolled back.\n' >&2 || true
    fi
    for obstacle in "${rollback_obstacles[@]}"; do
      printf 'Orbit installer: %s\n' "$obstacle" >&2 || true
    done
    for name in "${rollback_failed_volumes[@]}"; do
      printf 'Orbit installer: The volume %s could not be removed.\n' "$name" >&2 || true
    done
    [[ "$rollback_volumes_unlisted" != 1 ]] ||
      printf 'Orbit installer: The volumes this install created could not be listed. %s\n' "$no_volume_line" >&2 || true
    # copy_line: a line above named the originals copy, either this one or a
    # "Could not put back" obstacle.
    copy_line="$rollback_restore_named"
    if [[ "$rollback_keep_originals" == 1 && "$rollback_restore_named" != 1 ]]; then
      printf "Orbit installer: A copy of this folder's original files is kept in %s.\n" "$(printf '%q' "${backup_dir}/originals")" >&2 || true
      copy_line=1
    fi
    [[ -z "$rollback_stop_command" ]] ||
      printf 'Orbit installer: To stop the containers, run this in a terminal:\n%s\n' "$rollback_stop_command" >&2 || true
    ((${#rollback_failed_volumes[@]} == 0)) ||
      printf 'Orbit installer: To remove the volumes, run this in a terminal:\n%s\n' "$(shell_words docker volume rm -- "${rollback_failed_volumes[@]}")" >&2 || true
    # The closing line depends on the obstacle: never a bare "clear what is
    # named above" under a line naming the backups folder or the copy.
    for path in "${rollback_restore_failed_paths[@]}"; do
      printf 'Orbit installer: Replace %s with the copy in %s, then install again.\n' \
        "$(printf '%q' "$path")" "$(printf '%q' "${backup_dir}/originals/$(basename -- "$path")")" >&2 || true
    done
    if [[ "$rollback_nothing_moved" == 1 ]]; then
      if [[ "$rollback_down_failed" == 1 || "$rollback_volumes_unlisted" == 1 ]] || ((${#rollback_failed_volumes[@]} > 0)); then
        printf 'Orbit installer: The files this install wrote are still in the folder. Fix the cause named above, then install again.\n' >&2 || true
      else
        printf 'Orbit installer: The containers and volumes were removed; the files this install wrote are still in the folder. Fix the cause named above, then install again.\n' >&2 || true
      fi
    fi
    if [[ "$rollback_entry_failed" == 1 ]]; then
      if [[ "$copy_line" == 1 ]]; then
        printf 'Orbit installer: Clear the entries this install could not remove, named above, then install again. The copy of your original files can stay where it is.\n' >&2 || true
      else
        printf 'Orbit installer: Clear the entries this install could not remove, named above, then install again.\n' >&2 || true
      fi
    fi
  elif [[ "$rollback_down_failed" == 1 ]]; then
    printf 'Orbit installer: This install could not be fully rolled back: the containers could not be stopped. The folder is as it was before%s%s; what this install wrote is kept in %s so the containers can still be stopped.\n' \
      "$(rollback_unit_clause)" "$(rollback_moved_phrase)" "$(printf '%q' "${backup_dir}/engine")" >&2 || true
    printf 'Orbit installer: Run this in a terminal, then install again:\n%s\n' "$rollback_recovery_command" >&2 || true
    if [[ "$rollback_volumes_unlisted" == 1 ]]; then
      printf 'Orbit installer: The volumes this install created could not be listed. %s\n' "$no_volume_line" >&2 || true
    elif ((${#rollback_down_volumes[@]} == 0)); then
      printf 'Orbit installer: %s\n' "$no_volume_line" >&2 || true
    fi
  elif ((${#rollback_failed_volumes[@]} > 0)); then
    for name in "${rollback_failed_volumes[@]}"; do
      printf 'Orbit installer: This install could not be fully rolled back: the volume %s could not be removed.\n' "$name" >&2 || true
    done
    printf 'Orbit installer: Run this in a terminal, then install again:\n%s\n' "$rollback_recovery_command" >&2 || true
  else
    printf 'Orbit installer: This install could not be fully rolled back: the volumes it created could not be listed. The folder is as it was before%s%s.\n' \
      "$(rollback_unit_clause)" "$(rollback_moved_phrase)" >&2 || true
    printf 'Orbit installer: %s\n' "$no_volume_line" >&2 || true
  fi
}

# release_rollback_copies
#
# Removes the copy of the original entries, then the emptied dated folder
# and the root this run made, each with rmdir, which cannot remove a folder
# that still holds moved/, engine/ or an earlier run's folder.
release_rollback_copies() {
  [[ -n "$backup_dir" ]] || return 0
  # Said once: a later call (the exit's) only repeats the answer.
  [[ "$rollback_copy_release_failed" != 1 ]] || return 1
  if ! rm -rf -- "${backup_dir}/originals" 2>/dev/null; then
    rollback_copy_release_failed=1
    printf "Orbit installer: could not remove the copy of this folder's original files: %s.\n" "$(printf '%q' "${backup_dir}/originals")" >&2 || true
    return 1
  fi
  if rmdir -- "$backup_dir" 2>/dev/null && [[ "$backup_root_created" == 1 ]]; then
    rmdir -- "$backup_root" 2>/dev/null || true
  fi
  return 0
}

# name_earlier_originals
#
# A run killed hard leaves its originals/ (the operator's own files, copied
# before the engine ran) in its dated folder. Every later run names each one
# on stderr and never removes it, as with moved/ (#1834 slice 4).
name_earlier_originals() {
  local root="${target_dir}/orbit-install-backups" saved_options path
  [[ -d "$root" && ! -L "$root" ]] || return 0
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  for path in "$root"/*/originals; do
    [[ -d "$path" && ! -L "$path" && ! -L "$(dirname -- "$path")" ]] || continue
    printf "Orbit installer: an earlier run's copy of this folder's original files is kept in %s; the installer never removes it. Remove it yourself once you no longer need it.\n" "$(printf '%q' "$path")" >&2 || true
  done
  eval "$saved_options"
}

# The one-time clean-up of old undo copies (#1834 slice 5, owner decision
# 10a, 2026-11-14). Earlier releases left dated folders in
# orbit-install-backups holding undo copies, full .env-orbit copies with
# secrets among them. As apt's `clean` and Homebrew's `cleanup` do, they are
# removed only on request, never silently: an update lists them, and removes
# them only on an exact "yes" typed at a terminal, after saying plainly that
# it CANNOT be undone, or with --remove-old-undo-copies. Unattended, it lists
# them and removes nothing.
readonly undo_copy_folder_pattern='^[0-9]{8}T[0-9]{6}Z(-repair)?(-[2-9])?$'

# smtp_copy_tmp_name <name>: <name> is a temporary file repair.sh's mktemp
# makes in an undo folder, which a killed repair leaves (#1848 FR-S1b).
smtp_copy_tmp_name() {
  local LC_ALL=C
  [[ "$1" =~ ^((\.env-orbit|docker-compose\.mail\.yml)\.smtp-copy|\.orbit-smtp-undo)\.[A-Za-z0-9]{6}$ ]]
}

# update_temp_record_stale <path>: #1988 ruling R. A temporary record file
# (update-record. and six letters or digits, the name update_write_record's
# mktemp makes) counts as an undo copy when it is a regular file, not a link,
# last written more than the deploy lock's stale time ago. A time that cannot
# be read, or one in the future, does not count: the age is what shows it is
# not a running update's record in the middle of being written.
update_temp_record_stale() {
  local LC_ALL=C mtime now
  [[ "${1##*/}" =~ ^update-record\.[A-Za-z0-9]{6}$ ]] && is_regular_non_symlink_file "$1" || return 1
  mtime="$(stat -c %Y -- "$1" 2>/dev/null)" || return 1
  [[ "$mtime" =~ ^[0-9]{1,12}$ ]] || return 1
  printf -v now '%(%s)T' -1
  ((10#$mtime <= now && now - 10#$mtime > deploy_lock_stale_seconds))
}

# undo_copy_folder_qualifies <folder>: <folder> is a real dated folder (not a
# symlink) directly inside a real orbit-install-backups, readable, holding
# nothing but the names the installer and repair.sh write there, each a
# regular file, nothing else. #1988 ruling H: a stopped update's folder too:
# update-record*.stopped, with files/ and update-added/ folders holding only
# regular files and folders, no link inside. Ruling R: a stale temporary
# record file (update_temp_record_stale), in any dated folder, and a stopped
# update's resume-files/, as files/ is. #2000: update-added/ alone, with no
# record, as a completed rollback (update_roll_back) leaves the folder.
# #1990: a held step's .held-out.<pid>, once no process has that id.
undo_copy_folder_qualifies() {
  local folder="$1" root="${target_dir}/orbit-install-backups" entry saved_options status=0 stopped=0 found
  local -a folders=()
  [[ "${folder%/*}" == "$root" && "${folder##*/}" =~ $undo_copy_folder_pattern ]] || return 1
  [[ -d "$root" && ! -L "$root" && -d "$folder" && ! -L "$folder" && -r "$folder" && -x "$folder" ]] || return 1
  saved_options="$(shopt -p nullglob dotglob)" || true
  shopt -s nullglob dotglob
  for entry in "$folder"/*; do
    case "${entry##*/}" in
      .env-orbit | "$smtp_overlay_file" | "$smtp_copy_marker" | .env-orbit.smtp-copy.tmp) ;;
      update-record.stopped | update-record.[2-9].stopped) stopped=1 ;;
      update-record.??????) update_temp_record_stale "$entry" || { status=1; break; } ;;
      .held-out.*) [[ "${entry##*.}" =~ ^[1-9][0-9]{0,9}$ && ! -e "/proc/${entry##*.}" ]] || { status=1; break; } ;;
      files | update-added | resume-files)
        [[ -d "$entry" && ! -L "$entry" ]] || { status=1; break; }
        folders+=("$entry")
        continue
        ;;
      *) smtp_copy_tmp_name "${entry##*/}" || { status=1; break; } ;;
    esac
    is_regular_non_symlink_file "$entry" || { status=1; break; }
  done
  eval "$saved_options"
  ((status == 0)) || return 1
  ((${#folders[@]} == 0 || stopped == 1)) || [[ "${folders[*]##*/}" == update-added ]] || return 1
  for entry in "${folders[@]}"; do
    found="$(find "$entry" ! -type f ! -type d -print -quit 2>&1)" || return 1
    [[ -z "$found" ]] || return 1
  done
  return 0
}

# undo_copy_size <folder>: the total size of its files, those inside a
# stopped update's files/, update-added/ and resume-files/ included, for a
# person to read.
undo_copy_size() {
  local file bytes total=0 saved_options
  saved_options="$(shopt -p nullglob dotglob)" || true
  shopt -s nullglob dotglob
  for file in "$1"/*; do
    if [[ -d "$file" && ! -L "$file" ]]; then
      while IFS= read -r bytes; do
        [[ "$bytes" =~ ^[0-9]+$ ]] && total=$((total + bytes))
      done < <(find "$file" -type f -printf '%s\n' 2>/dev/null)
      continue
    fi
    bytes="$(wc -c < "$file" 2>/dev/null)" || bytes=0
    total=$((total + ${bytes//[^0-9]/}))
  done
  eval "$saved_options"
  if ((total < 1024)); then
    printf '%d bytes' "$total"
  elif ((total < 1048576)); then
    printf '%d KiB' "$(((total + 1023) / 1024))"
  else
    printf '%d MiB' "$(((total + 1048575) / 1048576))"
  fi
}

# prune_old_undo_copies: on an update, the candidates are the dated folders
# directly inside orbit-install-backups, except this run's own folder, the
# one the step record names, and, while a retirement is due, one its copy
# marker names. Each is listed with its path, date and size; any other
# dated folder is listed as not removed, even when none qualifies (then with
# no prompt and no hint). Nothing to clean up: nothing is printed. Never changes the update's result or exit code.
prune_old_undo_copies() {
  local root="${target_dir}/orbit-install-backups" saved_options folder name marker answer="" remove=0 terminal_fd="" saved_terminal=""
  local -a offered=() kept=()
  local -A live=()
  [[ "$target_was_empty" != 1 ]] || return 0
  [[ -d "$root" && ! -L "$root" ]] || return 0
  ! stopping || return 0
  if [[ -n "$backup_dir" ]]; then live["${backup_dir##*/}"]=1; fi
  if [[ -n "$update_record_dir" ]]; then live["${update_record_dir##*/}"]=1; fi
  smtp_read_record
  if [[ -n "$smtp_copy_dir" ]]; then live["${smtp_copy_dir##*/}"]=1; fi

  saved_options="$(shopt -p nullglob dotglob)" || true
  shopt -s nullglob
  shopt -u dotglob
  for folder in "$root"/*; do
    name="${folder##*/}"
    [[ "$name" =~ $undo_copy_folder_pattern ]] || continue
    [[ -z "${live[$name]:-}" ]] || continue
    marker="$folder/$smtp_copy_marker"
    if [[ -d "$folder" && ! -L "$folder" && -f "$marker" && ! -L "$marker" ]] &&
      [[ "$(head -c 128 -- "$marker" 2>/dev/null)" == "copy=orbit-install-backups/$name" ]] && smtp_retirement_due; then
      continue
    fi
    if undo_copy_folder_qualifies "$folder"; then offered+=("$folder"); else kept+=("$folder"); fi
  done
  eval "$saved_options"

  # A dated folder that does not qualify is always named, even when nothing
  # can be removed: it may hold an old full .env-orbit, secrets included.
  {
    if ((${#offered[@]} > 0)); then
      printf 'Orbit installer: old undo copies from earlier updates and repairs are kept in %s. They can hold a copy of .env-orbit, secrets included:\n' "$(printf '%q' "$root")"
      for folder in "${offered[@]}"; do
        name="${folder##*/}"
        printf '  %s  %s  %s\n' "$(printf '%q' "$folder")" \
          "${name:0:4}-${name:4:2}-${name:6:2}T${name:9:2}:${name:11:2}:${name:13:2}Z" "$(undo_copy_size "$folder")"
      done
    fi
    for folder in "${kept[@]}"; do
      printf '  %s  not removed: it holds something besides undo copies (another file, a sub-folder or a link) and may hold an old copy of .env-orbit. Check it yourself.\n' "$(printf '%q' "$folder")"
    done
  } >&2 || true
  ((${#offered[@]} > 0)) || return 0

  if [[ "$remove_old_undo_copies" == 1 ]]; then
    printf 'Orbit installer: removing them is permanent. It CANNOT be undone: no other copy is kept.\n' >&2 || true
    remove=1
  # Asked only where the question is seen: /dev/tty opens and stderr, where
  # the list and the CANNOT line go, is a terminal. The answer is read
  # bounded (installer-ui.sh's reader: at most 16 characters, no controls).
  elif [[ "${ORBIT_CONFIGURE_PROMPTS:-}" != machine && -t 2 ]] && declare -F installer_ui_read_text >/dev/null &&
    { exec {terminal_fd}<>/dev/tty; } 2>/dev/null; then
    # Out of canonical mode before the CANNOT line, so an answer typed as soon
    # as it shows (end of input included) reaches the reader; put back after.
    saved_terminal="$(stty -g <&"$terminal_fd" 2>/dev/null)" || saved_terminal=""
    [[ -z "$saved_terminal" ]] || stty -echo -icanon min 1 time 0 <&"$terminal_fd" 2>/dev/null || true
    printf 'Orbit installer: removing them is permanent. It CANNOT be undone: no other copy is kept.\n' >&2 || true
    answer="$(installer_ui_read_text "$terminal_fd" 'Remove them? Only "yes" removes them; anything else keeps them [yes/N]: ' 16)" || answer=""
    [[ -z "$saved_terminal" ]] || stty "$saved_terminal" <&"$terminal_fd" 2>/dev/null || true
    exec {terminal_fd}>&-
    [[ "$answer" != yes ]] || remove=1
  else
    printf 'Orbit installer: nothing was deleted. To delete them, run ./update.sh again on a terminal (interactively) and answer yes, or run ORBIT_REMOVE_OLD_UNDO_COPIES=yes ./update.sh.\n' >&2 || true
  fi
  [[ "$remove" == 1 ]] || return 0
  ! stopping || return 0

  for folder in "${offered[@]}"; do
    # Checked again just before: still a real dated folder, directly inside a
    # real orbit-install-backups, holding only undo copies.
    if ! undo_copy_folder_qualifies "$folder"; then
      printf 'Orbit installer: %s was not removed: it changed since it was listed.\n' "$(printf '%q' "$folder")" >&2 || true
    elif rm -rf -- "$folder" 2>/dev/null && [[ ! -e "$folder" && ! -L "$folder" ]]; then
      printf 'Orbit installer: removed %s\n' "$(printf '%q' "$folder")" >&2 || true
    else
      printf 'Orbit installer: %s could not be fully removed; what is left of it is still there. Check its permissions and delete it yourself.\n' "$(printf '%q' "$folder")" >&2 || true
    fi
  done
}

prepare_database_image() {
  installer_ui_phase=preparation
  installer_ui_component=database
  installer_ui_event preparation database starting service-preparation pull
  stop_point
  docker_reporting compose pull orbit-db ||
    fail_with image-registry retry "Could not prepare the Orbit database image."
  installer_ui_event preparation database completed service-preparation pull
}

prepare_service_images() {
  prepare_database_image

  installer_ui_component=application
  # No actual pull call: the application image was already resolved and
  # pulled during the identity phase above. Still emits the same
  # starting/completed pair every sibling component in this phase gets
  # (#1151 O1-Q2), so a UI tracking per-component state never sees a
  # "completed" with no matching "starting".
  installer_ui_event preparation application starting service-preparation pull
  installer_ui_event preparation application completed service-preparation pull

  installer_ui_component=clamav
  # #1170: with the scanner off by choice the overlay leaves orbit-clamav
  # out of the stack, so there is nothing to pull.
  if [[ "$selected_scanner" == off ]]; then
    installer_ui_event preparation clamav skipped service-preparation skip
  else
    installer_ui_event preparation clamav starting service-preparation pull
    stop_point
    docker_reporting compose pull orbit-clamav ||
      fail_with image-registry retry "Could not prepare the private scanner image."
    installer_ui_event preparation clamav completed service-preparation pull
  fi

  case "$selected_profile" in
    processing|full)
      installer_ui_component=tika
      installer_ui_event preparation tika starting service-preparation pull
      stop_point
      docker_reporting compose pull orbit-tika ||
        fail_with image-registry retry "Could not prepare the optional document-processing image."
      installer_ui_event preparation tika completed service-preparation pull
      ;;
    *) installer_ui_event preparation tika skipped service-preparation skip ;;
  esac
  case "$selected_profile" in
    ai|full)
      installer_ui_component=ollama
      installer_ui_event preparation ollama starting service-preparation pull
      stop_point
      docker_reporting compose pull orbit-ollama ||
        fail_with image-registry retry "Could not prepare the optional local-model service image."
      installer_ui_event preparation ollama completed service-preparation pull
      ;;
    *) installer_ui_event preparation ollama skipped service-preparation skip ;;
  esac
}

start_services() {
  local output

  # Starting the containers is the last step of preparing services, not the
  # database wait (#1455): the database is waited on only once they exist.
  installer_ui_phase=preparation
  installer_ui_component=compose
  # The start record for Docker (#1456): which of this project's volumes
  # existed before `compose up`. The engine already refused a fresh install
  # beside an existing database volume (#1151 O1-S3); the others may be
  # left from an older attempt, and stay. If Docker cannot say, nothing is
  # started, so nothing needs cleaning up.
  if [[ "$target_was_empty" == 1 ]] && ! list_deployment_volumes rollback_preexisting_volumes; then
    fail_with docker-host retry "Could not list Docker volumes before starting services, so a failed start could not be cleaned up; nothing was started."
  fi
  installer_ui_event preparation compose starting service-start start
  stop_point
  # #1576: the engine found the containers were made in a folder that is gone and
  # the operator chose to make them again from here (never a missing key: an older engine).
  local -a recreate=()
  if [[ "$target_was_empty" != 1 && "${engine_outcome[recreate]:-0}" == 1 ]]; then
    printf 'Orbit installer: the containers were made in another folder; making them again from this folder.\n' || true
    recreate=(--force-recreate)
  fi
  # #1985: an update's record says started before `compose up` changes the
  # running services.
  if [[ -n "$update_record" ]] && ! update_write_record started; then
    fail_with failure retry "The update's record could not be written before Orbit's services were started, so the services were not changed."
  fi
  compose_started=1
  local -a compose_argv
  compose_command_line
  if ! docker_reporting_whole "$compose_up_timeout_seconds" "${compose_argv[@]}" up -d --no-build --remove-orphans "${recreate[@]}"; then
    note_why_not_running orbit-db orbit-app
    # A fresh install is rolled back by fail(), Docker included, and then
    # says retry; an update keeps its deployment and points at Repair.
    fail_with docker-host repair "Orbit services could not be created or started."
  fi
  stop_point
  installer_ui_event preparation compose completed service-start start
}

# stop_disabled_scanner (#1170 design amendment, note 54738)
#
# With the scanner off by choice the overlay hides orbit-clamav from Compose,
# but `up -d --remove-orphans` does not stop a hidden service that is still
# running from before (nor does `down`); `compose rm -s -f` does. Run on every
# scanner=off run: with no container it removes nothing and exits 0, so it is
# idempotent and reports nothing. Bounded by `timeout` like the probes. Named
# volumes are never removed, so orbit-clamav-data (the signature database)
# stays and switching back on is cheap. A failure does not fail the run --
# the scanner left running costs memory, not safety -- and the completion
# screen names the command to run by hand.
stop_disabled_scanner() {
  [[ "$selected_scanner" == off ]] || return 0
  local -a compose_argv
  compose_command_line
  stop_point
  if ! docker_reporting timeout --signal=TERM --kill-after=10s 60s "${compose_argv[@]}" rm -s -f orbit-clamav </dev/null; then
    stop_point
    optional_notes+=("Private scanner: switched off, but orbit-clamav could not be stopped; run: docker compose --env-file ${environment_file} rm -s -f orbit-clamav")
  fi
}

# stop_dropped_services (#1542)
#
# A profile change (processing -> standard, or the wizard's change away from
# a local model) leaves the dropped service's container running: Compose
# does not treat a service behind a now-inactive profile as an orphan, so
# `up -d --remove-orphans` keeps it (checked with Compose v5.7.0). The
# engine names every optional service outside the selected profile in its
# outcome on every run, not only the run that changed it, so an interrupted
# change is finished by the next run (#1803); each is stopped and then
# removed by name, which Compose accepts with the profile inactive. Both are
# no-ops for a missing container. Named volumes are never removed. As with
# the scanner, a failure costs memory, not safety: it does not fail the run,
# and the completion screen names the command to run by hand.
stop_dropped_services() {
  local service
  local -a compose_argv dropped=()
  read -r -a dropped <<<"${engine_outcome[drop-services]:-}"
  [[ ${#dropped[@]} -gt 0 ]] || return 0
  compose_command_line
  for service in "${dropped[@]}"; do
    stop_point
    if ! docker_reporting timeout --signal=TERM --kill-after=10s 60s "${compose_argv[@]}" stop "$service" </dev/null ||
      ! docker_reporting timeout --signal=TERM --kill-after=10s 60s "${compose_argv[@]}" rm -f "$service" </dev/null; then
      stop_point
      optional_notes+=("Optional profiles: ${service} is no longer part of the ${selected_profile} profile but could not be stopped; run: docker compose --env-file ${environment_file} stop ${service} && docker compose --env-file ${environment_file} rm -f ${service}")
    fi
  done
}

# --- why a service is not ready (#1456 decision, note 40388) ------------------
#
# A readiness wait that ends is classified the way Kubernetes classifies a
# rollout: a container that is not running (exited, dead, restarting,
# created, missing) has failed; one still running with its probe failing has
# not yet progressed. The facts come from single `docker inspect --format`
# fields of the service's container only -- never its logs (the
# application's log carries the claim code; Postgres can log passwords) and
# never the whole inspect document (it holds the environment).

# inspect_field <container> <single-field template>
inspect_field() {
  inspect_field_into "$@" || return 1
  printf '%s' "$field_value"
}

# inspect_field_into <id> <format>: inspect_field's value into field_value,
# with no command substitution in a held step (held_capture).
inspect_field_into() {
  local value
  field_value=""
  if [[ "${update_holding:-0}" == 1 ]]; then
    held_capture_line 5 docker inspect --format "$2" "$1" 2>/dev/null || return 1
    value="$held_out"
  else
    value="$(timeout --signal=TERM --kill-after=1s 5s docker inspect --format "$2" "$1" 2>/dev/null </dev/null)" || return 1
  fi
  value="${value%%$'\n'*}"
  [[ "$value" != *[[:cntrl:]]* && "$value" != "<no value>" ]] || return 1
  field_value="$value"
}

# container_facts <service>
#
# Sets container_state (running, stopped, missing or unknown),
# container_exit_code, and container_summary: one line naming the service
# and its facts.
container_facts() {
  local service="$1" id status exit_code oom restarts health error
  container_state=unknown
  container_exit_code=unknown
  container_restarts=unknown
  container_summary="${service}: its state could not be read"
  if ! id="$(bounded_compose_probe ps --all -q "$service" 2>/dev/null)"; then
    return 0
  fi
  id="${id%%$'\n'*}"
  if [[ -z "$id" ]]; then
    container_state=missing
    container_summary="${service} is not running: its container is missing"
    return 0
  fi
  [[ "$id" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || return 0
  status="$(inspect_field "$id" '{{.State.Status}}')" || return 0
  exit_code="$(inspect_field "$id" '{{.State.ExitCode}}')" || exit_code=""
  oom="$(inspect_field "$id" '{{.State.OOMKilled}}')" || oom=""
  restarts="$(inspect_field "$id" '{{.RestartCount}}')" || restarts=""
  health="$(inspect_field "$id" '{{.State.Health.Status}}')" || health=""
  error="$(inspect_field "$id" '{{.State.Error}}' | docker_output_excerpt)" || error=""
  [[ "$exit_code" =~ ^-?[0-9]{1,10}$ ]] || exit_code=unknown
  [[ "$oom" =~ ^(true|false)$ ]] || oom=unknown
  [[ "$restarts" =~ ^[0-9]{1,10}$ ]] || restarts=unknown
  [[ "$health" =~ ^[a-z]{1,16}$ ]] || health=""
  case "$status" in
    running) container_state=running ;;
    exited|dead|restarting|created|removing) container_state=stopped ;;
    *) return 0 ;;
  esac
  container_exit_code="$exit_code"
  container_restarts="$restarts"
  if [[ "$container_state" == running ]]; then
    container_summary="${service} is running:"
  else
    container_summary="${service} stopped:"
  fi
  container_summary+=" status=${status} exit-code=${exit_code} oom-killed=${oom} restarts=${restarts}"
  [[ -z "$health" || "$health" == none ]] || container_summary+=" health=${health}"
  [[ -z "$error" ]] || container_summary+=" error=${error:0:300}"
}

# free_space_summary
#
# One line: the space left (`df -Pk`) in this folder's file system and in
# Docker's data directory, the two a start fills. Either is left out when it
# cannot be read.
free_space_summary() {
  local root kb line=""
  kb="$(df -Pk -- "$target_dir" 2>/dev/null | awk 'NR == 2 { print $4 }')" || kb=""
  [[ ! "$kb" =~ ^[0-9]{1,15}$ ]] || line="$((kb / 1024)) MB available for this folder"
  root="$(timeout --signal=TERM --kill-after=1s 5s docker info --format '{{.DockerRootDir}}' 2>/dev/null </dev/null)" || root=""
  if [[ "$root" == /* && "$root" != *[[:cntrl:]]* && ${#root} -le 512 ]]; then
    kb="$(df -Pk -- "$root" 2>/dev/null | awk 'NR == 2 { print $4 }')" || kb=""
    [[ ! "$kb" =~ ^[0-9]{1,15}$ ]] || line+="${line:+; }$((kb / 1024)) MB available for Docker's data (${root})"
  fi
  [[ -z "$line" ]] || printf 'Free space: %s' "$line"
}

# note_why_not_running <service>...
#
# After a failed start: a facts line for each of these services whose
# container exists and is not running, then the free-space line.
note_why_not_running() {
  local service line
  for service in "$@"; do
    container_facts "$service"
    [[ "$container_state" != stopped ]] || installer_failure_notes+=("$container_summary")
  done
  line="$(free_space_summary)"
  [[ -z "$line" ]] || installer_failure_notes+=("$line")
}

# sample_restart_count <service>
#
# The service's restart count before its wait, for the crash-loop check.
sample_restart_count() {
  local id count
  id="$(bounded_compose_probe ps --all -q "$1" 2>/dev/null)" || return 0
  id="${id%%$'\n'*}"
  [[ "$id" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || return 0
  count="$(inspect_field "$id" '{{.RestartCount}}')" || return 0
  [[ ! "$count" =~ ^[0-9]{1,10}$ ]] || restarts_before["$1"]="$count"
}

# required_service_not_ready <service> <label> <stopped-reason> <running-reason>
#
# A required service's wait ended on a fresh install. A container that is not
# running has failed: its facts and the free space are shown and fail() rolls
# back, so the next step is a retry. One still running, or whose state
# cannot be read, has not failed: nothing is removed -- a rollback would
# delete the progress a retry needs -- and the deployment is left to finish
# starting, with Repair the next step.
required_service_not_ready() {
  local service="$1" label="$2" stopped_reason="$3" running_reason="$4" line check before
  container_facts "$service"
  # A crash loop (Kubernetes' CrashLoopBackOff) can read `running` at the
  # deadline: three or more restarts since before the wait is a failure. One
  # or two may be a slow start, and take the left-running path below.
  before="${restarts_before[$service]:-}"
  if [[ "$container_state" == running && "$before" =~ ^[0-9]+$ && "$container_restarts" =~ ^[0-9]+$ ]] &&
    ((10#$container_restarts - 10#$before >= 3)); then
    container_state=stopped
    container_summary="${container_summary/ is running:/ keeps restarting:} (restarts before the wait: ${before})"
  fi
  installer_failure_notes+=("$container_summary")
  if [[ "$container_state" == stopped || "$container_state" == missing ]]; then
    line="$(free_space_summary)"
    [[ -z "$line" ]] || installer_failure_notes+=("$line")
    fail_with "$stopped_reason" repair "${label} stopped before it was ready."
  fi
  rollback_armed=0
  check="cd $(printf '%q' "$target_dir") && $(shell_words docker compose --project-name "$compose_project_name" --env-file "$environment_file" ps)"
  if [[ "$container_state" == running ]]; then
    fail_with "$running_reason" repair "${label} did not report ready within ${readiness_timeout_seconds} s; it is left running and may still finish starting. Check: ${check}. If it is not ready in a few minutes, run Repair."
  fi
  fail_with "$running_reason" repair "${label} did not report ready within ${readiness_timeout_seconds} s, and its state could not be read, so nothing was removed; the deployment is left in place. Check: ${check}. Then run Repair."
}

# optional_service_not_ready <component> <service> <label> <starting-note> <update-message>
#
# An optional service never fails a fresh install (#1456 decision): its last
# event is `waiting ... continue`, and the completion screen says why it is
# not ready. An update keeps failing on it, as before.
optional_service_not_ready() {
  local component="$1" service="$2" label="$3" starting="$4" message="$5"
  if [[ "$optional_interrupted" == 1 ]]; then
    optional_notes+=("${label}: ${starting}")
    installer_ui_event optional "$component" waiting optional-status continue
    return 0
  fi
  # An update keeps failing on an optional service -- except the local model
  # service on a run with a confirmed download: the download is its own step,
  # which never fails an install (#1474), and is not skipped for it.
  if [[ "$target_was_empty" != 1 ]] && ! [[ "$component" == ollama && "$model_pull_requested" == 1 ]]; then
    fail_with optional-unavailable repair "$message"
  fi
  container_facts "$service"
  case "$container_state" in
    stopped) optional_notes+=("${label}: stopped (exit ${container_exit_code}); run Repair.") ;;
    missing) optional_notes+=("${label}: not running (its container is missing); run Repair.") ;;
    *) optional_notes+=("${label}: ${starting}") ;;
  esac
  installer_ui_event optional "$component" waiting optional-status continue
}

wait_for_deployment_readiness() {
  installer_ui_phase=database
  installer_ui_component=database
  installer_ui_event database database starting database-health start
  [[ "$target_was_empty" != 1 ]] || sample_restart_count orbit-db
  if ! wait_for_component_health database database database-health probe_database_health; then
    [[ "$target_was_empty" == 1 ]] ||
      fail_with database-auth-migration repair "The database did not become healthy within ${readiness_timeout_seconds} s."
    # O-F9: a database container that died is not shown to be an authentication
    # or migration fault, so it gets the neutral reason; one still starting keeps its own.
    required_service_not_ready orbit-db "The database" failure database-auth-migration
  fi

  installer_ui_phase=application
  installer_ui_component=application
  installer_ui_event application application starting application-health start
  if [[ "$target_was_empty" != 1 ]]; then
    # #1987: an update's application passes the gate (update_app_gate) or
    # the update is rolled back; once it passes, the update is kept.
    update_app_gate "$resolved_reference" 1 ||
      fail_with "${gate_reason:-failure}" repair "${gate_message:-Orbit did not report ready.}"
    update_mark_healthy
  else
    sample_restart_count orbit-app
    wait_for_component_health application application application-health probe_application_health ||
      required_service_not_ready orbit-app "Orbit" application-startup health-timeout
  fi

  # The database and the application are ready: the deployment is real and
  # usable, and the optional phase only reports how the rest converges
  # (#1456 ruling, note 40394). The rollback is disarmed, and an interrupt
  # from here kills the waiting child and ends the optional waits.
  trap 'optional_interrupted=1' INT TERM HUP
  # An update's stop that came as the application became ready is the
  # optional phase's from here: the deployment is ready (#1518).
  if [[ -n "$stop_status" ]]; then
    optional_interrupted=1
    stop_status=""
  fi
  rolling_forward=0
  rollback_armed=0
  # Nothing is rolled back from here, so the copy of the originals goes.
  release_rollback_copies || true
  optional_window=1

  installer_ui_phase=optional
  installer_ui_component=clamav
  # #1170: a scanner that is off by choice is not awaited, so an update with
  # it off can never fail on its health (guarantee #62).
  if [[ "$selected_scanner" == off ]]; then
    installer_ui_event optional clamav skipped optional-status skip
  else
    [[ "$optional_interrupted" == 1 ]] || installer_ui_event optional clamav starting optional-status health
    if [[ "$optional_interrupted" == 1 ]] || ! wait_for_component_health optional clamav optional-status probe_clamav_health; then
      optional_service_not_ready clamav orbit-clamav "Scanner" \
        "still starting (first signature download); uploads are held until it is ready." \
        "The private scanner did not become healthy within the bounded startup window."
    fi
  fi

  case "$selected_profile" in
    processing|full)
      installer_ui_component=tika
      [[ "$optional_interrupted" == 1 ]] || installer_ui_event optional tika starting optional-status health
      if [[ "$optional_interrupted" == 1 ]] || ! wait_for_component_health optional tika optional-status probe_tika_health; then
        optional_service_not_ready tika orbit-tika "Document processing" \
          "still starting; documents are processed once it is ready." \
          "The selected document-processing service did not become healthy within the bounded startup window."
      fi
      ;;
    *) installer_ui_event optional tika skipped optional-status skip ;;
  esac

  case "$selected_profile" in
    ai|full)
      installer_ui_component=ollama
      local ollama_ready=1
      [[ "$optional_interrupted" == 1 ]] || installer_ui_event optional ollama starting optional-status health
      if [[ "$optional_interrupted" == 1 ]] || ! wait_for_component_health optional ollama optional-status probe_ollama_health; then
        ollama_ready=0
        optional_service_not_ready ollama orbit-ollama "Local model service" \
          "still starting; it is used once it is ready." \
          "The selected local-model service did not become healthy within the bounded startup window."
      fi
      if [[ "$model_pull_requested" == 1 ]]; then
        # O-R2: the download runs after the ready screen (run_deferred_model_pull).
        model_pull_deferred=1
        ollama_was_ready="$ollama_ready"
      else
        # The service's last event matches its completion line.
        [[ "$ollama_ready" == 1 ]] || installer_ui_event optional ollama waiting optional-status continue
      fi
      ;;
    *) installer_ui_event optional ollama skipped optional-status skip ;;
  esac
}

# pull_confirmed_model
#
# The confirmed model is downloaded by the one-off orbit-ollama-model-pull
# service, the documented command (#1474): orbit-ollama itself sits only on
# the internal processing network and has no route out. A failed download
# never fails the install: Orbit runs without it, and the pull's own words
# and the command to run it again are shown.
pull_confirmed_model() {
  local again words_fd
  # A known, project-scoped name: the container outlives a killed client
  # (its first process is a shell with no TERM handler), so an interrupt
  # removes it by this name -- that container only, never `compose down`.
  local container="${compose_project_name}-orbit-ollama-model-pull-install"
  # O-F9: run from anywhere, like the Check command for a service left starting.
  again="cd $(printf '%q' "$target_dir") && $(shell_words docker compose --env-file "$environment_file" --profile ai-model-pull run --rm orbit-ollama-model-pull)"
  model_pull_ok=0
  installer_failure_detail=""
  if [[ "$optional_interrupted" != 1 ]]; then
    installer_ui_event optional ollama running service-preparation pull
    # A killed earlier run can leave this container behind; Docker refuses
    # a second one under the same name, so every retry would fail.
    timeout --signal=TERM --kill-after=1s 15s docker rm -f -- "$container" </dev/null >/dev/null 2>&1 || true
    # A background child, so an interrupt can stop the download (#1456
    # ruling). Its words come back through a pipe, as docker_reporting's do:
    # a full disk is one reason a model download fails, and a file in the
    # work folder could not then hold Docker's reason (audit Low).
    exec {words_fd}<> <(:)
    if run_interruptibly docker_reporting_child "$words_fd" docker compose --project-name "$compose_project_name" --env-file "$environment_file" \
      --profile ai-model-pull run --rm -T --name "$container" orbit-ollama-model-pull </dev/null; then
      exec {words_fd}>&-
      model_pull_ok=1
      installer_ui_event optional ollama completed service-preparation pull
      return 0
    fi
    if [[ "$optional_interrupted" == 1 ]]; then
      timeout --signal=TERM --kill-after=1s 15s docker rm -f -- "$container" </dev/null >/dev/null 2>&1 || true
    else
      IFS= read -r -d '' -t 1 -u "$words_fd" installer_failure_detail || true
    fi
    exec {words_fd}>&-
  fi
  installer_ui_event optional ollama waiting optional-status continue
  if [[ "$optional_interrupted" == 1 ]]; then
    installer_failure_detail=""
    optional_notes+=("Local model: not downloaded (the install was interrupted); Orbit runs without it. To download it: ${again}")
    return 0
  fi
  if [[ -n "$installer_failure_detail" ]]; then
    printf 'Orbit installer: Docker said: %s\n' "$installer_failure_detail" >&2 || true
  fi
  installer_failure_detail=""
  optional_notes+=("Local model: the confirmed download did not complete; Orbit runs without it. To try again: ${again}")
}

# run_deferred_model_pull
#
# O-R2: the confirmed model download, once the ready screen and the claim
# line are on screen, so a long download never holds them back. Its notes
# are printed after it. The service's last event still matches its line:
# a failed download already ends on `waiting ... continue` (O-R3), so only
# a download that worked on a service still starting adds that event.
run_deferred_model_pull() {
  [[ "$model_pull_deferred" == 1 ]] || return 0
  local first_note=${#optional_notes[@]} index
  installer_ui_phase=optional
  installer_ui_component=ollama
  [[ "$optional_interrupted" == 1 ]] ||
    printf 'Local model: downloading it now; Orbit can already be used.\n' || true
  pull_confirmed_model
  if [[ "$ollama_was_ready" != 1 && "$model_pull_ok" == 1 ]]; then
    installer_ui_event optional ollama waiting optional-status continue
  fi
  for ((index = first_note; index < ${#optional_notes[@]}; index++)); do
    printf '%s\n' "${optional_notes[index]}" || true
  done
}

print_completion_screen() {
  local public_url
  # The deployment is committed and running by now, so this is the generic
  # failure, never configuration-failure: that reason tells the launcher to
  # reconfigure and hands it the configure tree (#1227).
  public_url="$(read_environment_value APP_URL)" ||
    fail_with failure retry "The validated public URL could not be read for completion."

  printf '\nOrbit is ready.\n'
  printf 'Public URL: %s\n' "$public_url"
  printf 'Version: %s\n' "$image_version"
  printf 'Channel: %s\n' "$channel"
  printf 'Revision: %s\n' "${revision:0:12}"
  printf 'Image digest: %s\n' "$applied_digest"
  printf 'Optional profiles: %s\n' "$selected_profile"
  if [[ "$selected_scanner" == off ]]; then
    printf 'Private scanner: off by choice (DOCUMENT_SCAN_MODE=disabled); documents are not virus-scanned. Turn on: scripts/configure.sh --set-scanner on, then update.\n'
  fi
  local note
  for note in "${optional_notes[@]}"; do
    printf '%s\n' "$note"
  done
  if [[ -n "$update_backup_path" ]]; then
    printf 'The backup taken before this update is %s. Keep it until you are sure the new version is right; it is an ordinary Orbit backup.\n' "$update_backup_path"
  fi
  printf 'Status: docker compose --env-file %s ps\n' "$environment_file"
  printf 'Logs: docker compose --env-file %s logs --tail 200\n' "$environment_file"
  # ADR-0022 section 1: the claim is generated in the running process's
  # memory only and printed once, by the application after its start-up
  # reports, in the container's own log -- it has no file, no Compose secret and no installer-visible
  # form, so this is a pointer to where to read it, never the code itself.
  # 10-22: the grep picks the notice's heading and link out of the start-up log.
  printf 'Claim this instance: run "docker compose --env-file %s logs orbit-app | grep -i claim" and open the claim link it prints to create the first administrator.\n' "$environment_file"
  # #968 (slice 1 of #966): a hard block here was considered and rejected --
  # it would fail an offline install -- so this is an instruction, not a
  # gate. The administration screen carries its own persistent reminder
  # until a bundle is actually recorded.
  printf 'Export a recovery bundle now: run "bash scripts/backup.sh" then "bash scripts/export-recovery-bundle.sh <backup.tar>" in the deployment directory -- see "Exporting a recovery bundle" in the administrator guide. It is the only way back in if the encryption key is ever lost.\n'
}

# --- the update's own backup (#1985) ------------------------------------------
#
# Checkpoint before apply, with a write-ahead record (#1573 design, "The
# backup" and "The update record"). After the plan run and before the apply
# run, an update writes orbit-install-backups/<stamp>/update-record
# (state=backing-up), runs the folder's own scripts/backup.sh, checks the
# file it made with --verify, and records it (state=backed-up). Only then
# does the apply run start, told to keep the previous files in
# orbit-install-backups/<stamp>/files; the record then reads committed, and
# started just before `compose up`. A healthy update removes the record and
# the files copy and keeps the backup. Any doubt about the backup refuses the
# update before the apply run, with Orbit running.

# update_write_record <state> [<step>]: the record, written to a temporary
# file beside it and renamed over it (smtp_write_record's pattern), 0600. A
# rolling-back record (#1987) also names its step and the state it replaced
# (update_rollback_reached). Once the engine's outcome is known, a resumed
# record that had it is taken over, or a rollback starts, every write names
# the database volume (#1988 ruling S, #2020 O-F3). In a held step its commands
# are held too.
update_write_record() {
  local tmp=""
  [[ -n "$update_record" ]] || return 1
  # #1988 ruling I: this run's pid and its start time, read once.
  if [[ "$update_own_pid_start_read" != 1 ]]; then
    update_own_pid_start_read=1
    if update_process_start "$$"; then update_own_pid_start="$proc_start"; fi
  fi
  # mktemp makes the file 0600; the lines are written by the shell itself,
  # with no subshell a signal could end part way.
  if held_capture_line 0 mktemp "${update_record}.XXXXXX" && tmp="$held_out" && [[ -n "$tmp" ]] &&
    {
      printf 'from-image=%s\n' "$update_record_from_image" &&
        printf 'to-image=%s\n' "${update_record_to_image:-$resolved_reference}" &&
        printf 'to-version=%s\n' "$update_to_version" &&
        if [[ -n "$update_backup_path" ]]; then printf 'backup=%s\n' "$update_backup_path"; fi &&
        if [[ -n "$update_backup_path" && -n "$update_backup_sha256" ]]; then printf 'backup-sha256=%s\n' "$update_backup_sha256"; fi &&
        printf 'state=%s\n' "$1" &&
        if [[ "$1" == rolling-back ]]; then printf 'step=%s\nreached=%s\n' "$2" "$update_rollback_reached"; fi &&
        if [[ "$1" == forward ]]; then printf 'step=%s\n' "$2"; fi &&
        if [[ "$update_record_volume_known" == 1 ]]; then printf 'database-volume=%s\n' "$update_record_volume"; fi &&
        printf 'pid=%s\npid-start=%s\n' "$$" "$update_own_pid_start"
    } >"$tmp" &&
    held_or_plain chmod 600 -- "$tmp" &&
    held_or_plain mv -f -- "$tmp" "$update_record"; then
    update_record_state="$1"
    return 0
  fi
  [[ -z "$tmp" ]] || held_or_plain rm -f -- "$tmp" || true
  return 1
}

# update_release_record_dir: this run's dated folder, once empty, and the
# root this run made, each with rmdir, which removes nothing that is in them.
update_release_record_dir() {
  [[ -n "$update_record_dir" ]] || return 0
  held_capture_done
  if rmdir -- "$update_record_dir" 2>/dev/null; then
    update_record_dir=""
    if [[ "$backup_root_created" == 1 ]]; then rmdir -- "$backup_root" 2>/dev/null || true; fi
  fi
  return 0
}

# update_remove_record: the record goes (nothing was changed, or the update
# finished), then its emptied folder.
update_remove_record() {
  [[ -n "$update_record" ]] || return 0
  rm -f -- "$update_record" || return 1
  update_record=""
  update_record_state=""
  update_release_record_dir
}

# Not for a folder without the regular .env-orbit and docker-compose.yml and
# the real .orbit-secrets/ of a deployment (the engine's validateTarget,
# src/lib/target-identity.ts): the plan run then gives the engine's own
# refusal (#1990), and refuse_without_sizes stands behind it.
refuse_update_database_down() {
  is_regular_non_symlink_file "${target_dir}/.env-orbit" &&
    is_regular_non_symlink_file "${target_dir}/docker-compose.yml" &&
    [[ -d "${target_dir}/.orbit-secrets" && ! -L "${target_dir}/.orbit-secrets" ]] || return 0
  installer_ui_phase=backup
  installer_ui_component=backup
  fail_with backup-failure retry "Orbit's database is not running, so the update cannot take its backup. Start Orbit from this folder (or run Repair), then run the update again."
}

# update_database_state: orbit-db's container, into database_state: running
# (restarting and paused too), stopped (or no container), or unknown (its
# state could not be read, or is one a start does not follow from).
update_database_state() {
  local id
  database_state=unknown
  held_capture_line 30 docker compose --project-name "$compose_project_name" --env-file "$environment_file" \
    ps --all -q orbit-db 2>/dev/null || return 0
  id="$held_out"
  if [[ -z "$id" ]]; then
    database_state=stopped
    return 0
  fi
  [[ "$id" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || return 0
  held_capture_line 30 docker inspect --format '{{.State.Status}}' "$id" 2>/dev/null || return 0
  case "$held_out" in
    running | restarting | paused) database_state=running ;;
    created | exited | dead) database_state=stopped ;;
  esac
}

# update_database_image_missing: the image Compose names for orbit-db is not
# on this machine. False also when that name cannot be read.
update_database_image_missing() {
  local line image="" in_service=0
  held_capture 60 docker compose --project-name "$compose_project_name" --env-file "$environment_file" \
    config 2>/dev/null || return 1
  # The service's own block of the rendered file (Compose v2.0/v2.1 have no
  # `config --images`): two spaces before its name, more before its keys.
  while IFS= read -r line; do
    if [[ "$line" =~ ^\ {0,2}[^[:space:]] ]]; then
      in_service=0
      [[ "$line" != "  orbit-db:" ]] || in_service=1
    elif ((in_service == 1)) && [[ "$line" =~ ^\ {4}image:[[:space:]]*(.*)$ ]]; then
      image="${BASH_REMATCH[1]%"${BASH_REMATCH[1]##*[![:space:]]}"}"
      break
    fi
  done <<<"$held_out"
  [[ "$image" =~ ^\"(.*)\"$ || "$image" =~ ^\'(.*)\'$ ]] && image="${BASH_REMATCH[1]}"
  [[ "$image" =~ ^[A-Za-z0-9][A-Za-z0-9._/:@-]*$ ]] || return 1
  ! held_run 60 docker image inspect --format '{{.Id}}' "$image" >/dev/null 2>&1
}

# update_resume_start_database (#2021): the database does not answer and the
# record just read can be carried on: recovery before new work. A restore of
# Orbit's data that is unfinished comes first, with its own command. Then
# orbit-db's container is read: one that is running is only waited for, and
# never started or stopped here (#2028). A stopped one, and nothing else, is
# started as the rollback's step 3 starts it. The volume the record names is
# looked up first, so none is made; a record that names none only has its
# container started, which makes nothing. Returns with the database checked
# for this release (check_update_readiness), or refuses.
update_resume_start_database() {
  local compose_project_name volume="$update_resume_volume" version quoted_backup started=0
  local -x ORBIT_IMAGE="$resolved_reference"
  local refusal running_refusal database_state="" saved_phase saved_component
  update_refuse_unfinished_restore "$update_resume_backup"
  version="$(manifest_field "$release_manifest_path" version)" || version=""
  version="${version//[[:cntrl:]]/}"
  refusal="Orbit's database could not be started, so the update to ${version} that did not finish could not be carried on. Orbit is stopped and no data was changed. Check that Docker is running and that this machine has free disk space, then run the update again."
  # Only the project the folder itself names: under a guessed one, `up`
  # would make a new, empty volume.
  compose_project_name="$(read_environment_value COMPOSE_PROJECT_NAME 2>/dev/null)" || compose_project_name=""
  [[ "$compose_project_name" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || update_refuse_not_carried_on "$refusal"
  running_refusal="Orbit's database is running but did not answer, so the update to ${version} that did not finish could not be carried on. Nothing was changed. Look at the log of its container, orbit-db, for the reason, then run the update again."
  update_database_state
  case "$database_state" in
    running)
      refusal="$running_refusal"
      printf "Orbit installer: Orbit's database is running but does not answer yet. Waiting for it.\n" >&2 || true
      started=1
      ;;
    stopped)
      printf "Orbit installer: Orbit's database is not running. Starting the database, and nothing else, to carry on the update that did not finish.\n" >&2 || true
      if [[ -n "$volume" ]]; then
        if ! update_volume_stands "$volume"; then
          printf -v quoted_backup '%q' "$update_resume_backup"
          update_refuse_not_carried_on "Orbit's database volume, ${volume}, is missing or could not be checked, so the database was not started and an empty one was not created. The update to ${version} that did not finish could not be carried on. Check that Docker is running, then run the update again. If the volume has been deleted, the backup ${quoted_backup} holds your data as it was before the update: keep it."
        fi
        # Before the hold: a pull has no limit of its own, and says so.
        if update_database_image_missing; then
          saved_phase="$installer_ui_phase" saved_component="$installer_ui_component"
          prepare_database_image
          installer_ui_phase="$saved_phase" installer_ui_component="$saved_component"
          # A pull can take long: somebody may have started it meanwhile.
          update_database_state
        fi
      fi
      # Held, so a signal cannot leave a start running behind the stop.
      hold_begin
      if [[ "$database_state" == running ]]; then
        refusal="$running_refusal"
        printf "Orbit installer: Orbit's database is running but does not answer yet. Waiting for it.\n" >&2 || true
        started=1
      elif [[ "$database_state" != stopped ]]; then
        started=0
      elif [[ -z "$volume" ]] || rollback_compose "$compose_up_timeout_seconds" up -d --no-build --no-start orbit-db; then
        update_started_database=1
        if rollback_compose "$compose_up_timeout_seconds" start orbit-db; then started=1; fi
      fi
      hold_end
      if [[ -n "$held_signal_status" ]]; then
        flush_pending_ui_events 2>/dev/null || true
        exit "$held_signal_status"
      fi
      ;;
    *) update_refuse_not_carried_on "$refusal" ;;
  esac
  ((started == 1)) && quiet_wait_database || update_refuse_not_carried_on "$refusal"
  update_database_down=0
  check_update_readiness
  # It stopped answering in between.
  [[ "$update_database_down" != 1 ]] || update_refuse_not_carried_on "$refusal"
}

update_refuse_not_carried_on() {
  installer_ui_phase=backup
  installer_ui_component=backup
  fail_with backup-failure retry "$1"
}

# update_stop_started_database: from the exit, once: the database is left as
# this run found it, stopped. Not when another update runs here by now: the
# database is that run's.
update_stop_started_database() {
  local compose_project_name path
  trap '' INT TERM HUP
  update_started_database=0
  for path in "${target_dir}"/orbit-install-backups/*/update-record; do
    if update_parse_record "$path" && [[ "${ur[pid]:-}" != "$$" ]] && update_record_is_live; then return 0; fi
  done
  compose_project_name="$(read_environment_value COMPOSE_PROJECT_NAME 2>/dev/null)" || return 0
  printf 'Orbit installer: stopping the database this update started.\n' >&2 || true
  rollback_compose 60 stop orbit-db || true
}

# update_volume_stands <volume>: it is there, by its exact name; 1 when it is
# not, 2 when that cannot be read.
update_volume_stands() {
  held_capture 30 docker volume ls --filter "name=^${1}\$" --format '{{.Name}}' 2>/dev/null || return 2
  [[ "${held_out%$'\n'}" == "$1" ]]
}

# update_start_app_again: decision 7, after a failed backup or check that
# another run does not own: Orbit is started whatever backup.sh's own trap
# did. Bounded; stdin closed, as the probes'.
update_start_app_again() {
  local project
  project="$(update_readiness_project_name)" || return 1
  timeout --signal=TERM --kill-after=5s 120s \
    docker compose --project-name "$project" --env-file "$environment_file" start orbit-app </dev/null >/dev/null 2>&1
}

# update_backup_tail <file>: at most docker_capture_bytes from the end of a
# file backup.sh wrote, NUL bytes dropped, and without the line the cut
# began part way through. Never reads the whole of a large file.
update_backup_tail() {
  update_backup_tail_into "$1"
  printf '%s' "$backup_tail_text"
}

# update_backup_tail_into <file>: update_backup_tail's text into
# backup_tail_text, with no command substitution in a held step.
update_backup_tail_into() {
  local file="$1" size text
  backup_tail_text=""
  [[ -f "$file" && ! -L "$file" ]] || return 0
  held_capture_line 0 stat -c %s -- "$file" 2>/dev/null || return 0
  size="$held_out"
  held_capture 0 tail -c "$docker_capture_bytes" -- "$file" 2>/dev/null || return 0
  text="$held_out"
  if [[ "$size" =~ ^[0-9]+$ ]] && ((size > docker_capture_bytes)); then
    text="${text#*$'\n'}"
  fi
  backup_tail_text="$text"
}

# update_backup_refused <reason> <backup.sh status> <message>: the update
# stops before the apply run. backup.sh's own last stderr line is forwarded,
# the record goes (the update was not applied), and Orbit is started again
# unless another backup or restore owns it (exit 75).
update_backup_refused() {
  local reason="$1" status="$2" message="$3" line="" last="" text=""
  if [[ -n "$update_backup_work_dir" ]]; then
    update_backup_tail_into "${update_backup_work_dir}/err"
    text="$backup_tail_text"
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line//[[:cntrl:]]/}"
      [[ -z "$line" ]] || last="$line"
    done <<<"$text"
  fi
  [[ -z "$last" ]] || installer_failure_notes+=("${last:0:400}")
  # #2028: the forward run keeps its record, and Orbit stays stopped.
  [[ "$update_forward_active" != 1 ]] || fail_with "$reason" retry "$message"
  update_remove_record || true
  if [[ "$status" != 75 ]] && ! update_start_app_again; then
    installer_failure_notes+=("Orbit could not be started again after the backup; start it from this folder (or run Repair).")
  fi
  fail_with "$reason" retry "$message"
}

# update_keep_earlier_records: decision 6. A record an earlier run left is
# renamed in place to update-record.stopped (.2.stopped and on when that is
# taken) and named; one that cannot be kept aside refuses the update.
#
# #1988: only the records update_read_earlier_records set aside (dead, and
# nothing to resume or refuse), never one found later.
update_keep_earlier_records() {
  local path stopped suffix
  for path in "${update_set_aside[@]}"; do
    [[ "${path%/update-record}" != "$update_record_dir" ]] || continue
    [[ -d "${path%/update-record}" && ! -L "${path%/update-record}" ]] || continue
    stopped=""
    for suffix in "" .2 .3 .4 .5 .6 .7 .8 .9; do
      if [[ ! -e "${path}${suffix}.stopped" && ! -L "${path}${suffix}.stopped" ]]; then
        stopped="${path}${suffix}.stopped"
        break
      fi
    done
    # #2021: the refusal's marker goes before the record is renamed.
    [[ -z "$stopped" ]] || update_remove_refused_marker "$path"
    if [[ -z "$stopped" ]] || ! mv -- "$path" "$stopped"; then
      fail_with failure retry "An earlier update's record, $(printf '%q' "$path"), could not be kept aside, so the update was not applied. Rename it yourself, then run the update again."
    fi
    printf 'Orbit installer: an earlier update in this folder did not finish; its record is kept as %s.\n' "$(printf '%q' "$stopped")" >&2 || true
  done
}

# --- an earlier run's record (#1988) ------------------------------------------
#
# Write-ahead record read on the next start (the #1573 design, "When the
# machine stops mid-update"; rulings G-I, note 74625, clarified by note
# 74757). Before the plan run an update reads every
# orbit-install-backups/*/update-record another run left: a live one stops
# it (I); a dead one is resumed, refused, or set aside, by its state read
# against the folder (G). That reading changes nothing, but for ruling Q's
# one step: under a backed-up record, an unfinished copy of the originals
# is removed there (not on a plan-only run). The plan run sees no record of this run's (#1985):
# once the plan has passed, this run writes its own record, reads the others
# again, and only then renames any or takes one over. The ruling's order
# (own record first, then the others) is kept by that second reading.

readonly update_stopped_writing_text="an earlier update in this folder was stopped while it was writing its files, so this update did not start. Run Repair from this folder, which puts the previous files back, then run the update again."
readonly update_stopped_again_text="an earlier update in this folder was stopped again while it was writing its files, so this update did not start. Run Repair from this folder, which puts those files back as that update left them, then run the update again."
readonly update_does_not_match_text="an earlier update in this folder did not finish, and what it left does not match its record, so nothing was touched. Run Repair from this folder to see what stands."

# update_process_start <pid>: field 22 of /proc/<pid>/stat, the process's
# start time, into proc_start. Returns 2 when no process has that pid, 1
# when that cannot be told or the time cannot be read, 0 when read.
update_process_start() {
  local stat="" rest
  local -a fields=()
  proc_start=""
  [[ "$1" =~ ^[1-9][0-9]{0,9}$ && -r /proc/self/stat ]] || return 1
  [[ -e "/proc/$1" ]] || return 2
  if ! { IFS= read -r stat || [[ -n "$stat" ]]; } <"/proc/$1/stat" 2>/dev/null; then
    [[ -e "/proc/$1" ]] || return 2
    return 1
  fi
  rest="${stat##*) }"
  read -ra fields <<<"$rest"
  proc_start="${fields[19]:-}"
  [[ "$proc_start" =~ ^[0-9]+$ ]] || { proc_start=""; return 1; }
  return 0
}

# update_parse_record <path>: the record's lines into ur (ur_has_pid=1 when
# it has a pid= line). Returns 1 when it is not a readable regular file.
update_parse_record() {
  local line key
  ur=()
  ur_has_pid=0
  [[ -f "$1" && ! -L "$1" && -r "$1" ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" == ?*=* ]] || continue
    key="${line%%=*}"
    case "$key" in
      from-image | to-image | to-version | backup | backup-sha256 | state | step | reached | pid | pid-start | database-volume)
        ur["$key"]="${line#*=}"
        [[ "$key" != pid ]] || ur_has_pid=1
        ;;
    esac
  done <"$1" || return 1
  return 0
}

# update_parse_record_text <text>: as update_parse_record, from the
# record's bytes already read.
update_parse_record_text() {
  local line key
  ur=()
  ur_has_pid=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" == ?*=* ]] || continue
    key="${line%%=*}"
    case "$key" in
      from-image | to-image | to-version | backup | backup-sha256 | state | step | reached | pid | pid-start | database-volume)
        ur["$key"]="${line#*=}"
        [[ "$key" != pid ]] || ur_has_pid=1
        ;;
    esac
  done <<<"$1"
}

# update_record_is_live: ruling I, for the record in ur. Dead only when that
# can be shown: no pid= line (written before #1988), a pid= that is not a
# process number (O), no process with that pid, or that process started at
# another time. Anything else is live, a
# start time that cannot be read on either side included.
update_record_is_live() {
  local status=0
  [[ "$ur_has_pid" == 1 ]] || return 1
  # O: a pid= that is not a process number was never written by a running
  # update; no process has it.
  [[ "${ur[pid]:-}" =~ ^[1-9][0-9]{0,9}$ ]] || return 1
  update_process_start "${ur[pid]:-}" || status=$?
  ((status != 2)) || return 1
  ((status == 0)) || return 0
  [[ -z "${ur[pid-start]:-}" || "${ur[pid-start]}" == "$proc_start" ]]
}

# update_read_staging: the engine's .orbit-install-staging* folders here:
# how many, and for one, whether it is a real folder, has its `committed`
# marker and still holds rollback/original.
update_read_staging() {
  local saved_options
  local -a entries=()
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  entries=(.orbit-install-staging*)
  eval "$saved_options"
  staging_count=${#entries[@]} staging_path="" staging_marked=0 staging_original=0 staging_real=0
  ((staging_count == 1)) || return 0
  staging_path="${target_dir}/${entries[0]}"
  [[ -d "$staging_path" && ! -L "$staging_path" && ! -L "${staging_path}/rollback" ]] || return 0
  staging_real=1
  ! is_regular_non_symlink_file "${staging_path}/committed" || staging_marked=1
  [[ ! -e "${staging_path}/rollback/original" && ! -L "${staging_path}/rollback/original" ]] || staging_original=1
  return 0
}

# update_staging_unfinished <staging>: ruling Q's shape "the copy was not
# finished" (note 74905): a real folder with no committed marker, holding
# nothing or only a real rollback folder, which holds nothing or only a
# real folder original.partial; so no rollback/original. In this shape no
# file Orbit uses was changed by the stopped run.
update_staging_unfinished() {
  local saved_options ok=0
  local -a entries=()
  [[ -d "$1" && ! -L "$1" && -r "$1" && -x "$1" ]] || return 1
  saved_options="$(shopt -p nullglob dotglob)" || true
  shopt -s nullglob dotglob
  entries=("$1"/*)
  if ((${#entries[@]} == 0)); then
    ok=1
  elif ((${#entries[@]} == 1)) && [[ "${entries[0]}" == "$1/rollback" && -d "$1/rollback" && ! -L "$1/rollback" &&
    -r "$1/rollback" && -x "$1/rollback" ]]; then
    entries=("$1/rollback"/*)
    if ((${#entries[@]} == 0)); then
      ok=1
    elif ((${#entries[@]} == 1)) && [[ "${entries[0]}" == "$1/rollback/original.partial" &&
      -d "$1/rollback/original.partial" && ! -L "$1/rollback/original.partial" ]]; then
      ok=1
    fi
  fi
  eval "$saved_options"
  ((ok == 1))
}

# update_staging_partial_seen <staging>: an original.partial is there, of
# any type; with anything else beside or around it, near the shape but not it.
update_staging_partial_seen() {
  [[ -e "$1/rollback/original.partial" || -L "$1/rollback/original.partial" ]]
}

# #2010: the paths Repair's restore-transaction may touch
# (scripts/repair.sh, restore_transaction_paths): the engine's managed paths.
# Only these decide whether an unverified copy matches the folder.
readonly -a update_copy_paths=(
  docker-compose.yml
  docker-compose.mail.yml
  docker-compose.kek-rotation.yml
  docker-compose.no-document-key.yml
  docker-compose.scanner-off.yml
  .env-orbit.example
  config/tika-config.json
  scripts/configure.sh
  scripts/installer-ui.sh
  scripts/backup.sh
  scripts/restore.sh
  scripts/repair.sh
  scripts/export-recovery-bundle.sh
  scripts/import-recovery-bundle.sh
  scripts/end-maintenance.sh
  scripts/start-maintenance.sh
  update.sh
  .env-orbit
  .orbit-secrets
  .orbit-files
)

# update_staging_signed <staging> (#2010): the verified copy: the engine's
# sign rollback/original.whole a regular file, not a link, in a real
# rollback folder beside a real folder rollback/original, with no
# original.partial. Its contents are not read.
update_staging_signed() {
  [[ -d "$1/rollback" && ! -L "$1/rollback" && -d "$1/rollback/original" && ! -L "$1/rollback/original" ]] &&
    [[ ! -e "$1/rollback/original.partial" && ! -L "$1/rollback/original.partial" ]] &&
    is_regular_non_symlink_file "$1/rollback/original.whole"
}

# update_staging_unverified <staging> (#2010): the old layout: a real folder
# with no committed marker, a real rollback folder holding a real folder
# original, no original.partial and no sign. Such a copy may have been
# stopped part way; install.sh never reads or moves it as the previous files.
update_staging_unverified() {
  [[ -d "$1" && ! -L "$1" && ! -e "$1/committed" && ! -L "$1/committed" ]] &&
    [[ -d "$1/rollback" && ! -L "$1/rollback" && -d "$1/rollback/original" && ! -L "$1/rollback/original" ]] &&
    [[ ! -e "$1/rollback/original.partial" && ! -L "$1/rollback/original.partial" ]] &&
    [[ ! -e "$1/rollback/original.whole" && ! -L "$1/rollback/original.whole" ]]
}

# update_tree_modes <dir>: each entry under <dir>, its type and mode, sorted.
update_tree_modes() {
  (set -o pipefail && cd -- "$1" && find . -mindepth 1 -printf '%P %y %m\n' | LC_ALL=C sort)
}

# update_copy_matches_live <staging> (#2010 case P): every file, folder and
# entry the copy holds under update_copy_paths is in this folder at the same
# place with the same type, mode and bytes. What the folder has and the copy
# lacks is ignored; a copy holding none of the paths matches. A link on
# either side, a path through a linked parent, or a read that fails, never
# matches. Reads only.
update_copy_matches_live() {
  local original="$1/rollback/original" path copy live copy_modes live_modes entry listed
  for path in "${update_copy_paths[@]}"; do
    copy="${original}/${path}"
    live="${target_dir}/${path}"
    [[ -e "$copy" || -L "$copy" ]] || continue
    [[ -e "$live" || -L "$live" ]] || return 1
    [[ ! -L "$copy" && ! -L "$live" && ! -L "${copy%/*}" && ! -L "${live%/*}" ]] || return 1
    copy_modes="$(stat -c %a -- "$copy" 2>/dev/null)" && live_modes="$(stat -c %a -- "$live" 2>/dev/null)" && [[ -n "$copy_modes" && "$copy_modes" == "$live_modes" ]] || return 1
    if [[ -f "$copy" ]]; then
      [[ -f "$live" ]] && cmp -s -- "$copy" "$live" || return 1
    elif [[ -d "$copy" ]]; then
      [[ -d "$live" ]] || return 1
      copy_modes="$(update_tree_modes "$copy")" || return 1
      live_modes="$(update_tree_modes "$live")" || return 1
      # Only folders and regular files in the copy; a link, or a name the
      # listing splits, never matches.
      [[ -z "$copy_modes" ]] || ! LC_ALL=C grep -Evq ' [fd] [0-7]+$' <<<"$copy_modes" || return 1
      [[ -z "$(LC_ALL=C comm -23 <(printf '%s\n' "$copy_modes") <(printf '%s\n' "$live_modes"))" ]] || return 1
      # The listing ends with "/", which no entry's name can be, only when
      # find succeeded.
      listed=0
      while IFS= read -r -d '' entry; do
        if [[ "$entry" == / ]]; then
          listed=1
          break
        fi
        cmp -s -- "${copy}/${entry}" "${live}/${entry}" || return 1
      done < <(find "$copy" -mindepth 1 -type f -printf '%P\0' 2>/dev/null && printf '/\0')
      ((listed == 1)) || return 1
    else
      return 1
    fi
  done
  return 0
}

# update_refuse_unverified <staging> (#2010 case U): in the form of the
# "does not match its record" refusal, but action=abort (#1990) and with no
# command: the Repair of an older release takes away what the copy lacks.
# Nothing is touched.
update_refuse_unverified() {
  local quoted
  printf -v quoted '%q' "$1"
  rollback_recovery_command=""
  update_refuse_earlier abort "an earlier install or update in this folder was stopped and left ${quoted}. Its copy of the previous files is not marked as whole (an older release never marked one, and a run stopped just before the mark leaves one unmarked), so the copy may be incomplete; nothing was put back and nothing was touched. Do not run Repair on it: the Repair of an older release takes away files that are missing from the copy.
Orbit installer: if Orbit is working, or you only want to update, move ${quoted} out of this folder and run the update again. To get a file back as it was, copy it by hand from ${quoted}/rollback/original. Keep the folder until Orbit is working."
}

# update_say_unverified_removed <quoted folder> (#2010 case P): the line.
update_say_unverified_removed() {
  printf 'Orbit installer: an earlier install or update in this folder was stopped and left %s. Every file in its copy of the previous files matches the one in this folder, so there was nothing to put back. It was removed; nothing else was touched.\n' "$1" >&2 || true
}

# update_discard_staging <staging> (#2023): rename to a tombstone, then
# delete, as Repair's discard_staging_root (#1876). Called under the deploy
# lock, after the caller's own shape checks, by each of the five places that
# remove a staging folder during an update. The folder is renamed in place,
# in one step, to `.orbit-repair-discard.<same suffix>`; the rename never
# replaces anything, and if it fails nothing is deleted. Only the tombstone
# name is then removed, and only a real folder. A stop leaves the folder
# whole under its staging name, or under the tombstone with nothing at the
# staging name; the engine and this script read only staging names, so the
# next update sees what a finished removal leaves, and removes the tombstone
# (update_remove_leftover_discards), as Repair does.
update_discard_staging() {
  local staging="$1" parent="." base discard
  base="${staging##*/}"
  [[ "$staging" != */* ]] || parent="${staging%/*}"
  [[ "$base" == .orbit-install-staging.?* ]] || return 1
  discard="${parent}/.orbit-repair-discard.${base#.orbit-install-staging.}"
  [[ ! -e "$discard" && ! -L "$discard" ]] || return 1
  mv -n -T -- "$staging" "$discard" || return 1
  [[ ! -e "$staging" && ! -L "$staging" ]] || return 1
  [[ -d "$discard" && ! -L "$discard" ]] || return 1
  rm -rf -- "$discard"
}

# update_remove_leftover_discards (#2023): on an update that is not
# plan-only (never a fresh install), before the records are read and before
# the plan run, under the deploy lock: each `.orbit-repair-discard.*` an
# earlier run left part removed (this script's update_discard_staging, or
# Repair's discard_staging_root) is removed and said. It never reads what is
# inside. Only a real folder is removed, and rm -rf follows no link inside
# it; anything else at such a name is named and left, and the update carries
# on. With no deploy lock, each is named and left.
update_remove_leftover_discards() {
  local saved_options entry quoted
  local -a entries=()
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  entries=(.orbit-repair-discard.*)
  eval "$saved_options"
  ((${#entries[@]} > 0)) || return 0
  if ! deploy_lock_take; then
    for entry in "${entries[@]}"; do
      printf -v quoted '%q' "$entry"
      printf 'Orbit installer: %s was kept: the deploy lock could not be taken to remove it. A later update removes it if an earlier run left it part removed.\n' "$quoted" >&2 || true
    done
    return 0
  fi
  for entry in "${entries[@]}"; do
    printf -v quoted '%q' "$entry"
    if [[ -d "$entry" && ! -L "$entry" ]] && rm -rf -- "$entry"; then
      printf 'Orbit installer: removed %s, which an earlier run left part removed.\n' "$quoted" >&2 || true
    else
      printf 'Orbit installer: %s was kept: it is not a folder an earlier run left, or it could not be removed; check it and delete it yourself.\n' "$quoted" >&2 || true
    fi
  done
  deploy_lock_release
}

# update_screen_unverified <staging> (#2010), before the plan run: P is
# removed whole under the deploy lock, the folder read again under it, and
# said; a plan-only run removes nothing and names the folder to the engine.
# U is refused. Returns only for P.
update_screen_unverified() {
  local quoted ok=1
  update_copy_matches_live "$1" || update_refuse_unverified "$1"
  if [[ "$plan_only" == 1 ]]; then
    update_resume_staging="$1"
    return 0
  fi
  printf -v quoted '%q' "$1"
  deploy_lock_take ||
    update_refuse_repair "The deploy lock could not be taken to finish an earlier update's files in ${quoted}, so this update did not start. Run Repair from this folder to see what stands."
  if update_staging_unverified "$1" && ! update_copy_matches_live "$1"; then
    deploy_lock_release
    update_refuse_unverified "$1"
  fi
  { update_staging_unverified "$1" && update_discard_staging "$1"; } || ok=0
  deploy_lock_release
  ((ok == 1)) ||
    update_refuse_repair "An earlier update's staging folder, ${quoted}, changed or could not be tidied while this update was finishing its files, so this update did not start. Run Repair from this folder to see what stands."
  update_say_unverified_removed "$quoted"
}

# update_copy_names_image <dir> <to-image>: ruling Q's check on M (b): the
# copy's .env-orbit is a regular file and its ORBIT_IMAGE the record's
# to-image, so the copy is as that update left the files.
update_copy_names_image() {
  [[ -n "$2" && -d "$1" && ! -L "$1" ]] && is_regular_non_symlink_file "$1/.env-orbit" || return 1
  held_capture 10 env LC_ALL=C bash -c "$update_copy_read_script" copy-read "$1/.env-orbit" "$update_copy_env_cap" 2>/dev/null ||
    return 1
  read_environment_value_into ORBIT_IMAGE <(printf '%s' "$held_out") 2>/dev/null && [[ "$environment_value" == "$2" ]]
}

# update_remove_unfinished_copy <staging>: ruling Q for a
# backed-up record with no files/, before the plan run: under the deploy
# lock, the shape read again under it, the staging folder removed whole.
update_remove_unfinished_copy() {
  local quoted ok=1
  printf -v quoted '%q' "$1"
  deploy_lock_take ||
    update_refuse_repair "The deploy lock could not be taken to finish an earlier update's files in ${quoted}, so this update did not start. Run Repair from this folder to see what stands."
  { update_staging_unfinished "$1" && update_discard_staging "$1"; } || ok=0
  deploy_lock_release
  ((ok == 1)) ||
    update_refuse_repair "An earlier update's staging folder, ${quoted}, changed or could not be tidied while this update was finishing its files, so this update did not start. Run Repair from this folder to see what stands."
  update_say_unfinished_copy_removed "$quoted"
}

# update_say_unfinished_copy_removed <quoted folder>: ruling Q's line.
update_say_unfinished_copy_removed() {
  printf 'Orbit installer: an earlier update in this folder was stopped before it had changed any file. Its unfinished working copy, %s, was removed; nothing else was touched.\n' "$1" >&2 || true
}

# update_files_copy_matches <dir> <from-image>: #1987 decision 5's checks on
# a copy of the previous files: a real folder, a regular .env-orbit, its
# ORBIT_IMAGE the record's from-image.
update_files_copy_matches() {
  [[ -n "$2" && -d "$1" && ! -L "$1" ]] && is_regular_non_symlink_file "$1/.env-orbit" &&
    read_environment_value_into ORBIT_IMAGE "$1/.env-orbit" 2>/dev/null && [[ "$environment_value" == "$2" ]]
}

# update_refuse_earlier <action> <message>: the run stops, its own record
# (when written) and dated folder gone again; nothing else was touched.
update_refuse_earlier() {
  installer_ui_phase=backup
  installer_ui_component=backup
  update_remove_record || true
  fail_with failure "$1" "$2"
}

# update_refuse_repair <message>: a refusal whose one command is Repair's check.
update_refuse_repair() {
  rollback_recovery_command="bash scripts/repair.sh --check"
  update_refuse_earlier repair "$1"
}

# --- the refusal's marker (#2021) ---------------------------------------------
#
# When an unfinished update is refused because what it left does not match
# its record, the refusal writes orbit-install-backups/<stamp>/update-refused
# beside that record, for Repair: the record's SHA-256, the reason's code and
# the UTC time, written whole to a temporary name in the same folder and
# renamed into place, never through a link. Nothing else is touched. The
# marker goes when the record is carried on, finished as a rollback, or kept
# as update-record.stopped (update_remove_refused_marker).

readonly update_refused_marker_name="update-refused"

# update_refusal_phrase <code>: the phrase the refusal line prints for that
# reason code, into update_refusal_phrase_text.
update_refusal_phrase() {
  case "$1" in
    records-several) update_refusal_phrase_text="more than one unfinished update's record stands" ;;
    record-fields) update_refusal_phrase_text="its record's fields cannot be used" ;;
    files-copy) update_refusal_phrase_text="its copy of the previous files is missing or is not the previous version's" ;;
    live-image) update_refusal_phrase_text="the image this folder runs is not the one its record names" ;;
    *) update_refusal_phrase_text="a staging folder stands in a shape no update leaves" ;;
  esac
}

# update_refused_marker_blocked <record>: the marker's name beside <record>
# is taken by something that is not a regular file (a link, a folder).
# Sets update_marker_error.
update_refused_marker_blocked() {
  local marker="${1%/*}/${update_refused_marker_name}"
  if [[ -e "$marker" || -L "$marker" ]] && ! is_regular_non_symlink_file "$marker"; then
    update_marker_error="$(printf '%q' "$marker") is there and is not a regular file"
    return 0
  fi
  return 1
}

# update_aside_marker_applies <record>: a set aside of <record> was begun and
# not finished (#2021 A3, review round 1): a marker that applies, as Repair
# reads one (B1), stands in <stamp>/set-aside/. A real folder set-aside/, the
# marker a regular file, not a link, of exactly the three lines with a known
# reason, naming the SHA-256 of the record's bytes now.
update_aside_marker_applies() {
  local aside="${1%/*}/set-aside" sum="" want=""
  local pattern='^record-sha256=([0-9a-f]{64})'$'\n''reason=(records-several|record-fields|files-copy|live-image|staging-folder)'$'\n''at=[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z'$'\n''$'
  [[ -d "$aside" && ! -L "$aside" ]] || return 1
  is_regular_non_symlink_file "${aside}/${update_refused_marker_name}" || return 1
  update_read_small "${aside}/${update_refused_marker_name}" 4096 || return 1
  [[ "$update_small_text" =~ $pattern ]] || return 1
  want="${BASH_REMATCH[1]}"
  sum="$(sha256sum <"$1" 2>/dev/null)" || return 1
  [[ "${sum%% *}" == "$want" ]]
}

# update_write_refused_marker <record> <code>: the marker beside <record>,
# replacing an earlier one. Returns 1 with update_marker_error set when it
# cannot be written; then nothing is left behind.
update_write_refused_marker() {
  local record="$1" marker="${1%/*}/${update_refused_marker_name}" tmp="" sum="" at="" err=""
  update_marker_error=""
  ! update_refused_marker_blocked "$record" || return 1
  if ! sum="$(sha256sum <"$record" 2>&1)" || [[ ! "${sum%% *}" =~ ^[0-9a-f]{64}$ ]]; then
    update_marker_error="the record could not be read: ${sum//[[:cntrl:]]/ }"
    return 1
  fi
  at="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)" || at=""
  [[ "$at" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || {
    update_marker_error="the time could not be read"
    return 1
  }
  if ! tmp="$(mktemp "${marker}.XXXXXX" 2>&1)" || [[ -z "$tmp" || ! -f "$tmp" || -L "$tmp" ]]; then
    update_marker_error="${tmp//[[:cntrl:]]/ }"
    [[ -n "$update_marker_error" ]] || update_marker_error="a temporary file could not be made"
    return 1
  fi
  # mktemp makes the file 0600; it is renamed over the marker's name, which
  # replaces a regular file and is never written through a link.
  if ! err="$({ printf 'record-sha256=%s\nreason=%s\nat=%s\n' "${sum%% *}" "$2" "$at" >"$tmp"; } 2>&1)" ||
    ! err="$(chmod 600 -- "$tmp" 2>&1)" || update_refused_marker_blocked "$record" ||
    ! err="$(mv -f -T -- "$tmp" "$marker" 2>&1)"; then
    [[ -n "$update_marker_error" ]] || update_marker_error="${err//[[:cntrl:]]/ }"
    [[ -n "$update_marker_error" ]] || update_marker_error="it could not be written"
    rm -f -- "$tmp" 2>/dev/null || true
    return 1
  fi
  return 0
}

# update_remove_refused_marker <record>: the marker beside <record> goes,
# before the record is rewritten or renamed. A link is removed as a link;
# anything else that is not a regular file is left, and is no marker to
# Repair. A marker that cannot be removed names the record's old bytes, so
# it no longer applies once the record is rewritten or renamed.
update_remove_refused_marker() {
  local marker="${1%/*}/${update_refused_marker_name}"
  [[ -L "$marker" ]] || is_regular_non_symlink_file "$marker" || return 0
  held_or_plain rm -f -- "$marker" 2>/dev/null || true
  return 0
}

# update_refuse_unmatched <code> <record>...: the refusal of an unfinished
# update whose record does not match what it left (#2021 A). A real run
# writes the marker beside each record named, then refuses with Repair's
# check as the one command; a plan-only run records nothing; a marker that
# cannot be written still refuses, saying so. Never returns.
update_refuse_unmatched() {
  local code="$1" record head
  shift
  update_refusal_phrase "$code"
  head="an earlier update in this folder did not finish, and ${update_refusal_phrase_text}, so nothing was touched."
  if [[ "$plan_only" == 1 ]]; then
    rollback_recovery_command=""
    update_refuse_earlier retry "${head} A plan-only run records nothing: run the update itself, which records the reason for Repair."
  fi
  update_mark_records "$head" "$code" "$@"
  update_refuse_repair "${head} The reason is recorded for Repair. Run Repair from this folder: it shows what stands and, where that is safe, offers to set the unfinished update aside."
}

# update_mark_records <head> <code> <record>...: #2021's marker beside each
# record named, for <code>; a marker that cannot be written refuses, with
# <head> and saying so.
update_mark_records() {
  local head="$1" code="$2" record
  shift 2
  # A3 (review round 1): a record whose set aside was begun keeps the marker
  # in its set-aside/ and gets none beside it, so Repair can finish the set
  # aside. Every other name is checked before any marker is written.
  local -a to_mark=()
  for record in "$@"; do
    update_aside_marker_applies "$record" || to_mark+=("$record")
  done
  for record in ${to_mark[@]+"${to_mark[@]}"}; do
    if update_refused_marker_blocked "$record"; then
      rollback_recovery_command=""
      update_refuse_earlier retry "${head} The reason could not be recorded for Repair (${update_marker_error}); make sure this folder can be written to, then run the update again."
    fi
  done
  for record in ${to_mark[@]+"${to_mark[@]}"}; do
    if ! update_write_refused_marker "$record" "$code"; then
      rollback_recovery_command=""
      update_refuse_earlier retry "${head} The reason could not be recorded for Repair (${update_marker_error}); make sure this folder can be written to, then run the update again."
    fi
  done
  return 0
}

# update_refuse_unreadable <record>: a record that is a regular file this
# account may not read (#2021 F.1). Its process cannot be shown dead, so no
# marker is written and nothing is touched, on a plan-only run too. The
# backups folder itself, when it cannot be listed, is named as a folder
# (#1990). Never returns.
update_refuse_unreadable() {
  rollback_recovery_command=""
  if [[ "$1" == "${target_dir}/orbit-install-backups" ]]; then
    update_refuse_earlier retry "an earlier update in this folder may not have finished: its backups folder, $(printf '%q' "${1#"$target_dir"/}"), cannot be listed by this account, so nothing was touched. Run the update as the account that made the folder, or make that folder readable and searchable by the account that runs the update; then run the update again."
  fi
  update_refuse_earlier retry "an earlier update in this folder did not finish, and its record, $(printf '%q' "${1#"$target_dir"/}"), cannot be read by this account, so nothing was touched. Run the update as the account that made the record, or make that file readable by the account that runs the update; then run the update again."
}

# update_refuse_running <pid>: ruling I's line, before every other rule.
update_refuse_running() {
  update_refuse_earlier retry "another update is running in this folder (process ${1//[[:cntrl:]]/}). Nothing was changed. Wait for it to finish, then run the update again if it is still needed."
}

# update_refuse_newer_release <record>: ruling N, for the record in ur, whose
# to-image is the live image while this run installs another build. A
# record with no readable to-version cannot name the pinned command.
update_refuse_newer_release() {
  local version="${ur[to-version]:-}"
  [[ "$version" =~ $semver_pattern ]] || update_refuse_unmatched record-fields "$1"
  rollback_recovery_command="ORBIT_VERSION=${version} ./update.sh"
  update_refuse_earlier retry "an earlier update in this folder, to ${version}, did not finish, and a newer version has been released since. Finish that update first: run the command below from this folder, then update again for the newer version.
Orbit installer:   ${rollback_recovery_command}"
}

# update_guard_exact [text]: ruling T's guard in its exact shape here: a
# real folder, mode 700, holding one regular file, README.txt, mode 600,
# with the three lines (the rollback's, or <text>: #2028's forward run's).
# Reads only.
update_guard_exact() {
  local guard="${target_dir}/${update_guard_name}" saved_options content="" text="${1:-$update_guard_text}"
  local -a entries=()
  [[ -d "$guard" && ! -L "$guard" ]] || return 1
  held_capture_line 10 stat -c %a -- "$guard" 2>/dev/null && [[ "$held_out" == 700 ]] || return 1
  saved_options="$(shopt -p nullglob dotglob)" || true
  shopt -s nullglob dotglob
  entries=("$guard"/*)
  eval "$saved_options"
  ((${#entries[@]} == 1)) && [[ "${entries[0]}" == "${guard}/README.txt" ]] || return 1
  is_regular_non_symlink_file "${guard}/README.txt" || return 1
  held_capture_line 10 stat -c %a -- "${guard}/README.txt" 2>/dev/null && [[ "$held_out" == 600 ]] || return 1
  bounded_head 10 4096 "${guard}/README.txt" 2>/dev/null || return 1
  content="$held_out"
  [[ "$content" == "$text" ]]
}

# update_guard_emptied: the guard's folder alone, a real folder this run
# can read and search, holding nothing: what a removal of the guard that
# stopped part way leaves (its README.txt gone first). Reads only.
update_guard_emptied() {
  local guard="${target_dir}/${update_guard_name}" saved_options
  local -a entries=()
  [[ -d "$guard" && ! -L "$guard" && -r "$guard" && -x "$guard" ]] || return 1
  saved_options="$(shopt -p nullglob dotglob)" || true
  shopt -s nullglob dotglob
  entries=("$guard"/*)
  eval "$saved_options"
  ((${#entries[@]} == 0))
}

# update_guard_half_made: the guard's folder as a run killed inside
# update_guard_make leaves it: a real folder this run can read and search,
# holding one regular file,
# README.txt. and mktemp's six characters, and nothing else. That file's
# path is left in update_guard_temp. Reads only.
update_guard_half_made() {
  local guard="${target_dir}/${update_guard_name}" saved_options
  local -a entries=()
  update_guard_temp=""
  [[ -d "$guard" && ! -L "$guard" && -r "$guard" && -x "$guard" ]] || return 1
  saved_options="$(shopt -p nullglob dotglob)" || true
  shopt -s nullglob dotglob
  entries=("$guard"/*)
  eval "$saved_options"
  ((${#entries[@]} == 1)) && [[ "${entries[0]#"${guard}/"}" =~ ^README\.txt\.[A-Za-z0-9]{6}$ ]] || return 1
  is_regular_non_symlink_file "${entries[0]}" || return 1
  update_guard_temp="${entries[0]}"
}

# update_guard_make: ruling T. The guard, made after the rollback's stop
# and before its files step: the folder, then README.txt by temporary file
# and rename. One already there in its exact shape is kept; an emptied one,
# or one a killed run left half made (its temporary file goes first), is
# filled again; anything else there, or a step that fails, and it is not
# made (a folder this call made goes). #2028: [text], the forward run's
# lines in place of the rollback's.
update_guard_make() {
  local guard="${target_dir}/${update_guard_name}" tmp="" made=0 text="${1:-$update_guard_text}"
  if [[ -e "$guard" || -L "$guard" ]]; then
    ! update_guard_exact "$text" || return 0
    if update_guard_half_made; then held_or_plain rm -f -- "$update_guard_temp" || return 1; fi
    update_guard_emptied || return 1
  else
    held_or_plain mkdir -m 700 -- "$guard" || return 1
    made=1
  fi
  if held_or_plain chmod 700 -- "$guard" && held_capture_line 0 mktemp "${guard}/README.txt.XXXXXX" &&
    tmp="$held_out" && [[ -n "$tmp" ]] && printf '%s' "$text" >"$tmp" &&
    held_or_plain chmod 600 -- "$tmp" && held_or_plain mv -f -- "$tmp" "${guard}/README.txt"; then
    return 0
  fi
  [[ -z "$tmp" ]] || held_or_plain rm -f -- "$tmp" || true
  ((made == 0)) || held_or_plain rmdir -- "$guard" 2>/dev/null || true
  return 1
}

# update_guard_remove: the guard goes, once the data is the backup's (or a
# finishing run finds it where it should not stand). rm's own last line,
# when it says one, is left in update_guard_said for the rollback's notes;
# its words are read through tail, at most docker_capture_bytes of them.
update_guard_remove() {
  local guard="${target_dir}/${update_guard_name}" status=0 line=""
  update_guard_said=""
  [[ -e "$guard" || -L "$guard" ]] || return 0
  # shellcheck disable=SC2016 # expanded by the inner bash
  held_capture 0 bash -c 'set -o pipefail; rm -rf -- "$1" 2>&1 >/dev/null | tail -c "$2"' bash "$guard" "$docker_capture_bytes" || status=$?
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line//[[:cntrl:]]/}"
    [[ -z "$line" ]] || update_guard_said="${line:0:400}"
  done <<<"$held_out"
  return "$status"
}

# --- a rollback sign stands (#2028 case 6) ------------------------------------
#
# A record is never set aside, and a guard never removed, on the strength of
# what is missing: while a sign of a rollback stands, the folder may be part
# old and part new, so no fresh update starts. Ruling T's last clause (a
# guard with no rolling-back record is removed) is withdrawn (ADR-0049).

# update_staged_search (#1990 D1): where staged copies are made, the only
# places the staged-copy search looks. The rollback stages a copy beside
# each entry it puts back (rollback_file_entries): every entry of a dated
# folder's files/ copy (orbit-install-backups/<stamp>/files/, every file
# below it and .orbit-secrets as one), all of them under the update path
# list (update_copy_paths) when the update wrote them. So the search looks
# beside each entry of the update path list and of every files/ copy, and
# inside each listed entry that is a folder. repair.sh keeps the same search
# (restore_transaction_paths); the two share no code. update_staged_entries
# gets the entries (keys, relative), update_staged_parents the real folders
# that hold them, update_staged_folders the listed entries that are real
# folders; a folder that is missing, or a link, holds no staged copy the
# rollback made. Fails closed: status 1 when a files/ copy,
# orbit-install-backups/ or a real dated folder in it cannot be read in
# full. Reads only.
update_staged_search() {
  local path parent copy
  local -A seen=()
  update_staged_entries=()
  update_staged_parents=()
  update_staged_folders=()
  for path in "${update_copy_paths[@]}"; do
    update_staged_entries["$path"]=1
    [[ ! -d "${target_dir}/${path}" || -L "${target_dir}/${path}" ]] || update_staged_folders+=("${target_dir}/${path}")
  done
  # orbit-install-backups/ and each real dated folder in it must be listed
  # in full, or a files/ copy could be missed (#1990 L1); links are not
  # followed, and a missing orbit-install-backups/ holds no copy.
  copy="${target_dir}/orbit-install-backups"
  if [[ -d "$copy" && ! -L "$copy" ]]; then
    held_capture 0 find "$copy" -mindepth 1 -maxdepth 2 -printf '' || return 1
  fi
  for copy in "${target_dir}"/orbit-install-backups/*/files; do
    [[ -d "$copy" && ! -L "$copy" ]] || continue
    held_capture 0 find "$copy" -mindepth 1 \( -path "${copy}/.orbit-secrets" -prune -printf '%P\n' \) \
      -o \( ! -type d -printf '%P\n' \) || return 1
    while IFS= read -r path; do
      [[ -z "$path" ]] || update_staged_entries["$path"]=1
    done <<<"$held_out"
  done
  for path in "${!update_staged_entries[@]}"; do
    parent="$target_dir"
    [[ "$path" != */* ]] || parent="${target_dir}/${path%/*}"
    [[ -z "${seen[$parent]:-}" ]] || continue
    seen["$parent"]=1
    [[ -d "$parent" && ! -L "$parent" ]] || continue
    update_staged_parents+=("$parent")
  done
}

# update_staged_sibling <path>: true when <path> is an entry's own staged
# copy, <target>/<entry>.orbit-rollback.<digits>.
update_staged_sibling() {
  local path="${1#"$target_dir"/}"
  [[ "$path" =~ ^(.+)\.orbit-rollback\.[0-9]+$ ]] || return 1
  [[ -n "${update_staged_entries[${BASH_REMATCH[1]}]:-}" ]]
}

# The two finds of the search: each listed entry's siblings, then inside the
# listed folders, at any depth.
update_staged_find_siblings() {
  find "${update_staged_parents[@]}" -mindepth 1 -maxdepth 1 -name '*.orbit-rollback.[0-9]*' -print 2>/dev/null
}
update_staged_find_inside() {
  find "${update_staged_folders[@]}" -mindepth 1 -name '*.orbit-rollback.[0-9]*' -print 2>/dev/null
}

# update_staged_filter <find output> <siblings|inside>: each staged copy in
# it, one per line.
update_staged_filter() {
  local path
  while IFS= read -r path; do
    [[ "$path" =~ \.orbit-rollback\.[0-9]+$ && "$path" == "$target_dir"/* ]] || continue
    [[ "$2" == inside ]] || update_staged_sibling "$path" || continue
    printf '%s\n' "$path"
  done <<<"$1"
}

# update_staged_copies: the staged copies the search finds, one per line.
# Fails closed: status 1 when a folder it reads cannot be read in full.
# Reads only.
update_staged_copies() {
  local out=""
  update_staged_search || return 1
  if ((${#update_staged_parents[@]} > 0)); then
    out="$(update_staged_find_siblings)" || return 1
    update_staged_filter "$out" siblings
  fi
  if ((${#update_staged_folders[@]} > 0)); then
    out="$(update_staged_find_inside)" || return 1
    update_staged_filter "$out" inside
  fi
  return 0
}

# update_rollback_signs <dated folder> [unusable|rolled-back]: true when a
# rollback sign stands for the record in <dated folder>, read from the
# folder, never from the record's words (beyond the state its caller
# passes). Reads only. The list, in this order (repair.sh keeps
# the same list in the same order in its update_rollback_signs; the two
# share no code):
# 1. anything at the guard's name, in any form;
# 2. a staged copy, <entry>.orbit-rollback.<digits>, of the update path
#    list (update_staged_copies; #1990 D1);
# 3. update-added/ or update-added.list in <dated folder> (the rollback's
#    files step writes the list before its first switch; nothing else does),
#    except beside a `rolled-back` record, where they are a finished
#    rollback's leftovers (one stopped between its `rolled-back` write and
#    the record's removal; update-added/ always stays), not a sign (#1990);
# 4. for a record whose state cannot be used (`unusable`) only: files/ in
#    <dated folder>.
update_rollback_signs() {
  local dir="$1" found=""
  [[ ! -e "${target_dir}/${update_guard_name}" && ! -L "${target_dir}/${update_guard_name}" ]] || return 0
  # Fail closed: a listed folder that cannot be read in full may hide one.
  found="$(update_staged_copies)" && [[ -z "$found" ]] || return 0
  if [[ "${2:-}" != rolled-back ]]; then
    [[ ! -e "${dir}/update-added" && ! -L "${dir}/update-added" ]] || return 0
    [[ ! -e "${dir}/update-added.list" && ! -L "${dir}/update-added.list" ]] || return 0
  fi
  [[ "${2:-}" == unusable ]] || return 1
  [[ ! -e "${dir}/files" && ! -L "${dir}/files" ]] || return 0
  return 1
}

# --- the no-way-back states (#2028 section 4) ----------------------------------
#
# An unfinished update that can be neither carried on nor undone. Its one way
# out is the forward run: the new release installed fresh over it (roll-
# forward recovery from a verified source, with a write-ahead step record).

# update_forward_set_version: <X>, the release this run installs, once.
update_forward_set_version() {
  [[ -z "$update_forward_version" ]] || return 0
  update_forward_version="$(manifest_field "$release_manifest_path" version 2>/dev/null)" || update_forward_version=""
  update_forward_version="${update_forward_version//[[:cntrl:]]/}"
}

# update_forward_phrase <code>: the state's phrase (section 4's table) into
# update_forward_phrase_text; the staging codes name the entries that stand.
update_forward_phrase() {
  local saved_options name list=""
  local -a entries=()
  case "$1" in
    rollback-stopped) update_forward_phrase_text="putting the previous version back was interrupted and cannot be finished from its record" ;;
    record-unusable) update_forward_phrase_text="its record cannot be used, and the folder shows the previous version may have been partly put back" ;;
    guard-alone) update_forward_phrase_text='a "do not start" guard stands with no record of the rollback that made it' ;;
    backup-gone)
      printf -v name '%q' "${update_forward_gone_path//[[:cntrl:]]/}"
      update_forward_phrase_text="the backup its record names, ${name}, is not there"
      ;;
    backup-changed)
      printf -v name '%q' "${update_forward_gone_path//[[:cntrl:]]/}"
      update_forward_phrase_text="the backup its record names, ${name}, is no longer the file the update checked when it took it"
      ;;
    *)
      saved_options="$(shopt -p nullglob)" || true
      shopt -s nullglob
      entries=(.orbit-install-staging*)
      eval "$saved_options"
      for name in ${entries[@]+"${entries[@]}"}; do
        printf -v name '%q' "${target_dir}/${name}"
        list+="${list:+, }${name}"
      done
      if [[ "$1" == staging-committed-no-record ]]; then
        update_forward_phrase_text="${list} holds the previous version's files and no record says which update left it"
      else
        update_forward_phrase_text="${list} stand in a shape no update leaves"
      fi
      ;;
  esac
}

# update_no_way_back <code> <marker reason> [<record>...]: the run is in a
# no-way-back state. While update_classify reads the folder, the state is
# handed to it and the reading ends; otherwise the run refuses with F1.
update_no_way_back() {
  local code="$1" reason="$2" record out sep=$'\x1f'
  shift 2
  update_forward_phrase "$code"
  if [[ "$update_classifying" == 1 ]]; then
    out="nwb${sep}${code}${sep}${reason}${sep}${update_forward_phrase_text//[[:cntrl:]]/}"
    for record in "$@"; do out+="${sep}${record//[[:cntrl:]]/}"; done
    printf '%s' "$out" >&"$update_classify_fd"
    exit 0
  fi
  update_refuse_forward "$code" "$reason" "$update_forward_phrase_text" "$@"
}

# update_refuse_forward <code> <marker reason> <phrase> [<record>...]: F1.
# Where a usable record stands, #2021's marker is written first (with
# today's reason; not on a plan-only run). Nothing else is touched.
update_refuse_forward() {
  local reason="$2" phrase="$3" head moved=""
  # backup-gone: the backup may only have been moved (section 5).
  [[ "$1" != backup-gone ]] || moved="If that backup was only moved, or its disk is not attached, put it back and run the update again instead. "
  shift 3
  head="an earlier update in this folder did not finish, and ${phrase}, so nothing was touched."
  if [[ "$plan_only" != 1 && -n "$reason" ]] && (($# > 0)); then
    update_mark_records "$head" "$reason" "$@"
  fi
  update_forward_set_version
  rollback_recovery_command="$update_forward_command"
  update_refuse_earlier retry "${head} It can be neither carried on nor undone. ${moved}The way out is to install ${update_forward_version} fresh over it: the previous version cannot be put back afterwards, your data is kept as it stands, and no backup is restored or removed. To do that, run the command below from this folder.
Orbit installer:   ${update_forward_command}"
}

# update_refuse_if_signs <record> [unusable|rolled-back]: a rollback sign
# stands for <record>, which would be set aside: the run stops in the
# no-way-back state record-unusable. Called before anything is changed for
# that record.
update_refuse_if_signs() {
  ! update_rollback_signs "${1%/update-record}" "${2:-}" || update_no_way_back record-unusable ""
}

# update_set_record_aside <record> [unusable|rolled-back]: the record joins
# update_set_aside, unless a rollback sign stands for it.
update_set_record_aside() {
  update_refuse_if_signs "$@"
  update_set_aside+=("$1")
}

# update_refuse_guard_alone: a guard, in any form, with no dead rolling-back
# record beside it is the no-way-back state guard-alone. It is never
# removed: no interruption leaves a guard alone, only a hand change does.
update_refuse_guard_alone() {
  [[ -e "${target_dir}/${update_guard_name}" || -L "${target_dir}/${update_guard_name}" ]] || return 0
  update_no_way_back guard-alone ""
}

# update_staging_holds_original <staging>: rollback/original in any form the
# engine writes (original, original.whole, original.partial), whatever its
# type. repair.sh keeps the same list in its update_aside_holds_original.
update_staging_holds_original() {
  local form
  for form in original original.whole original.partial; do
    [[ ! -e "$1/rollback/$form" && ! -L "$1/rollback/$form" ]] || return 0
  done
  return 1
}

# update_staging_known_shape [<dated folder>]: the one staging entry
# (update_read_staging) is in a shape with a step of its own: #2021's R1
# (Repair offers to set the update aside: an unfinished copy; a real folder
# with no committed and no rollback; a real folder with a regular committed
# file and no rollback/original in any form, the record's files/ a real
# folder) or R5 (committed, holding rollback/original in any form), or the
# old-layout copy (#2010); also, with no record, a signed copy with no
# committed marker (Repair's restore-transaction puts it back). Under a
# record such a copy is only ever one restore-transaction does not accept
# (repair.sh's update_aside_copy_accepted, R2), so it is staging-unknown, as
# anything else is (#2028 case 3).
# Reads only. repair.sh reads the same shapes, in the same order, in its
# update_aside_judge and update_aside_offered_shape, and with no record in
# update_forward_staging_known.
update_staging_known_shape() {
  local entry="$staging_path" dir="${1:-}"
  ((staging_count == 1)) && [[ -n "$entry" && "${entry##*/}" != "$update_guard_name" ]] || return 1
  [[ -d "$entry" && ! -L "$entry" ]] || return 1
  ! update_staging_unverified "$entry" || return 0
  if is_regular_non_symlink_file "$entry/committed"; then
    ! update_staging_holds_original "$entry" || return 0
    [[ -z "$dir" ]] || [[ -d "$dir/files" && ! -L "$dir/files" ]]
    return $?
  fi
  [[ ! -e "$entry/committed" && ! -L "$entry/committed" ]] || return 1
  ! update_staging_unfinished "$entry" || return 0
  # A signed copy is Repair's restore-transaction only with no record; under
  # one, the copies Repair accepts left earlier (update_refuse_repair), so
  # what reaches here is one it does not accept: staging-unknown (#2028 row 3).
  [[ -n "$dir" ]] || ! update_staging_signed "$entry" || return 0
  [[ ! -e "$entry/rollback" && ! -L "$entry/rollback" ]]
}

# update_refuse_staging <record>...: a staging folder stands where the
# record's update would not leave one. In a shape with a step of its own,
# #2021's refusal as today; any other is staging-unknown. Never returns.
update_refuse_staging() {
  update_staging_known_shape "${1%/update-record}" || update_no_way_back staging-unknown staging-folder "$@"
  update_refuse_unmatched staging-folder "$@"
}

# update_no_record_signs: true when a sign of an unfinished update or
# rollback stands beside a committed staging folder with no record (#2028
# row 4 amended); without one the commit marker is proof of a whole folder
# and today's handling stays. Reads only. The list, in this order (repair.sh
# keeps the same list in the same order in its update_no_record_signs; the
# two share no code):
# 1. a staged copy, <entry>.orbit-rollback.<digits>, of the update path
#    list (update_staged_copies; #1990 D1);
# 2. in any dated folder with no update-record: files/, update-added.list,
#    resume-files or update-refused, in any form. Not update-added/ alone: a
#    completed rollback always leaves it, and one that stopped has its list.
update_no_record_signs() {
  local found="" dir name
  # Fail closed: a listed folder that cannot be read in full may hide one.
  found="$(update_staged_copies)" && [[ -z "$found" ]] || return 0
  [[ -d "${target_dir}/orbit-install-backups" && ! -L "${target_dir}/orbit-install-backups" ]] || return 1
  for dir in "${target_dir}"/orbit-install-backups/*/; do
    dir="${dir%/}"
    [[ -d "$dir" && ! -L "$dir" ]] || continue
    [[ ! -e "$dir/update-record" && ! -L "$dir/update-record" ]] || continue
    for name in files update-added.list resume-files update-refused; do
      [[ ! -e "$dir/$name" && ! -L "$dir/$name" ]] || return 0
    done
  done
  return 1
}

# update_staging_no_record: staging entries with no active record (the
# guard refused before): a committed folder holding rollback/original is
# staging-committed-no-record while a sign stands (update_no_record_signs),
# and with none is left to the engine's own refusal as today; a shape no
# update leaves is staging-unknown; the shapes with a step of their own are
# left as today.
update_staging_no_record() {
  ((staging_count > 0)) || return 0
  if ((staging_count == 1 && staging_real == 1 && staging_marked == 1)) && update_staging_holds_original "$staging_path"; then
    if ! update_no_record_signs; then
      # Another way out stands (the engine's refusal names the hand step):
      # the reading counts it as refused, so the setting's not-needed line
      # is not said and the run says what it says without the setting.
      [[ "$update_classifying" != 1 ]] || exit 1
      return 0
    fi
    update_no_way_back staging-committed-no-record ""
  fi
  update_staging_known_shape || update_no_way_back staging-unknown ""
}

# update_read_small <file> <max>: at most <max> bytes of the regular file <file> into
# update_small_text, reading no more than <max>+1; false when it is longer, holds a NUL,
# or cannot be read (#2014 review: the engine tests differently; guarantee 74).
update_read_small() {
  local LC_ALL=C chunk="" nul=0
  update_small_text=""
  while IFS= read -r -d '' chunk; do
    nul=1
    update_small_text+="$chunk"
  done < <(head -c "$(($2 + 1))" -- "$1" 2>/dev/null)
  update_small_text+="$chunk"
  ((nul == 0 && ${#update_small_text} <= $2)) && [[ -f "$1" && -r "$1" ]]
}

# #2014: true only when the restore journal at $1 is shown to be another
# install's: a regular file (not a link) the installer can read, with exactly
# one well-formed install_id= line, whose id differs from this folder's
# .orbit-install-id or this folder has none, and nothing at this folder's
# .orbit-restore-pending. Anything short of that is false: today's behaviour.
update_journal_is_another_installs() {
  local journal="$1" line theirs="" count=0 LC_ALL=C
  [[ ! -e .orbit-restore-pending && ! -L .orbit-restore-pending ]] || return 1
  [[ -f "$journal" && ! -L "$journal" && -r "$journal" ]] || return 1
  # Over 65536 bytes, or a NUL anywhere, and it is not shown to be anyone's.
  update_read_small "$journal" 65536 || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" == install_id=* ]] || continue
    count=$((count + 1))
    theirs="${line#install_id=}"
  done <<<"${update_small_text%$'\n'}"
  ((count == 1)) && [[ "$theirs" =~ ^[0123456789abcdef]{32}$ ]] || return 1
  [[ -e .orbit-install-id || -L .orbit-install-id ]] || return 0
  [[ -f .orbit-install-id && ! -L .orbit-install-id && -r .orbit-install-id ]] || return 1
  update_read_small .orbit-install-id 4096 || return 1
  # Exactly 32 lowercase hex and a newline; anything else cannot be compared.
  [[ ${#update_small_text} == 33 && "${update_small_text:32}" == $'\n' && "${update_small_text:0:32}" =~ ^[0123456789abcdef]{32}$ ]] || return 1
  [[ "${update_small_text:0:32}" != "$theirs" ]]
}

# update_staging_stands: ruling T's staging test for a rollback that is
# finished (update_finish_rollback): true unless there is no staging entry
# here, or the guard alone in its exact shape. An emptied guard is one whose
# removal stopped part way, and a half-made one a run killed inside
# update_guard_make left: the rollback removes the one, or fills the other
# again. Reads only.
update_staging_stands() {
  local saved_options
  local -a entries=()
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  entries=(.orbit-install-staging*)
  eval "$saved_options"
  ((${#entries[@]} > 0)) || return 1
  ! { ((${#entries[@]} == 1)) && [[ "${entries[0]}" == "$update_guard_name" ]] &&
    { update_guard_exact || update_guard_emptied || update_guard_half_made; }; }
}

# update_refuse_unfinished_restore <backup>: a restore of this install's data
# is under way (the pending marker, or a journal): the run refuses with the
# restore's own command. The journal is looked for in the folder of the
# record's backup, where the update's own ORBIT_BACKUP_DIR put it, and in
# this run's; the command names the folder that holds it (the record's, for
# the marker alone). #2014: a journal shown to be another install's is not a
# restore under way here; one in this run's backup folder, where a restore
# would run, is noted in update_others_restore.
update_refuse_unfinished_restore() {
  local backup_folder="$update_backup_dir" journal_folder="" dir quoted_dir command
  update_others_restore=""
  if [[ "$1" == /?*/* && "$1" != *[[:cntrl:]]* ]]; then backup_folder="${1%/*}"; fi
  for dir in "$backup_folder" "$update_backup_dir"; do
    if [[ -e "${dir}/.orbit-restore/restore.journal" || -L "${dir}/.orbit-restore/restore.journal" ]]; then
      if update_journal_is_another_installs "${dir}/.orbit-restore/restore.journal"; then
        [[ "$dir" != "$update_backup_dir" ]] || update_others_restore="$dir"
        continue
      fi
      journal_folder="$dir"
      break
    fi
  done
  [[ -n "$journal_folder" || -e .orbit-restore-pending || -L .orbit-restore-pending ]] || return 0
  [[ -n "$journal_folder" ]] || journal_folder="$backup_folder"
  command="bash scripts/restore.sh --recover"
  printf -v quoted_dir '%q' "$journal_folder"
  [[ "$journal_folder" == "${target_dir}/backups" ]] || command="ORBIT_BACKUP_DIR=${quoted_dir} ${command}"
  rollback_recovery_command="$command"
  update_refuse_earlier repair "The last update's rollback was interrupted. Keep Orbit stopped and run ${command} (or ${command%--recover}--finish if Orbit is running the restored data), then run the update again."
}

# update_finish_rollback <dir>: ruling S, for the one dead rolling-back
# record (in ur), in <dir>. Its checks (reads only; a refusal touches
# nothing), whether the backup is restored again, consent when it is, then
# #1987's rollback run again from its first step under this run's pid, and
# its lines. Never returns: the run ends there, and never goes on to update.
# `put-back` (#2028 case 5, from update_put_back, which has said its line
# and settled the staging folder): a dead `committed` or `backed-up` record
# whose backup is gone, rolled back as a rollback that reached only
# `committed` (from its first step, no restore, no question), the resume's
# checks not made again but T, read again under the claim's lock (#1990 D2).
update_finish_rollback() {
  local dir="$1" put_back="${2:-}" step="${ur[step]:-}" reached="${ur[reached]:-}" from_image="${ur[from-image]:-}" to_image="${ur[to-image]:-}"
  local backup="${ur[backup]:-}" volume="${ur[database-volume]:-}" to_version="${ur[to-version]:-}" live_image="" restore=0
  local from_version=none taken="an unknown time" mtime command quoted_dir quoted_backup="" answer="" yes=0
  local terminal_fd="" saved_terminal="" data_sentence="" backup_folder="$update_backup_dir" record_text="" claimed=0
  local volume_known=0 backup_sha256="${ur[backup-sha256]:-}"
  to_version="${to_version//[[:cntrl:]]/}"
  [[ -z "${ur[database-volume]+set}" ]] || volume_known=1
  if [[ "$put_back" == put-back ]]; then
    step=stop reached=committed
    update_putting_back=1
  fi
  # The record as the checks read it: the take-over goes on only while it
  # is still this, byte for byte (S step 4, "as in G and L").
  bounded_head 10 65536 "${dir}/update-record" 2>/dev/null && record_text="$held_out"
  # 1. The record: its step, reached, from-image, database-volume line and,
  # when the backup is to be restored, an absolute backup path.
  case "$step" in stop | files | containers | data | health) ;; *) update_no_way_back rollback-stopped record-fields "${dir}/update-record" ;; esac
  [[ "$reached" == committed || "$reached" == started ]] || update_no_way_back rollback-stopped record-fields "${dir}/update-record"
  [[ -n "$from_image" ]] && [[ "$put_back" == put-back || "$volume_known" == 1 ]] || update_no_way_back rollback-stopped record-fields "${dir}/update-record"
  [[ -z "$volume" || "$volume" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || update_no_way_back rollback-stopped record-fields "${dir}/update-record"
  # 2. The backup is restored again unless the new build never ran or the
  # record says the earlier restore succeeded.
  if [[ "$reached" == started && "$step" != health ]]; then restore=1; fi
  if ((restore == 1)) && [[ "$backup" != /* || "$backup" == *[[:cntrl:]]* ]]; then
    update_no_way_back rollback-stopped record-fields "${dir}/update-record"
  fi
  # The copy of the previous files (#1987 decision 5), and the live image
  # one of the record's two.
  # A put-back: the resume's own checks (the files copy, the live image, the
  # staging folder, settled since) were made before it was chosen.
  if [[ "$put_back" != put-back ]]; then
    update_files_copy_matches "${dir}/files" "$from_image" || update_no_way_back rollback-stopped files-copy "${dir}/update-record"
    if read_environment_value_into ORBIT_IMAGE 2>/dev/null; then live_image="$environment_value"; fi
    [[ -n "$live_image" ]] && [[ "$live_image" == "$from_image" || ( -n "$to_image" && "$live_image" == "$to_image" ) ]] ||
      update_no_way_back rollback-stopped live-image "${dir}/update-record"
  fi
  # T: no staging folder here, or the guard alone in its exact shape. A
  # put-back settled its staging folder under the lock and let the lock go:
  # it is read again under the claim's lock (#1990 D2).
  if [[ "$put_back" != put-back ]] && update_staging_stands; then
    update_no_way_back rollback-stopped staging-folder "${dir}/update-record"
  fi
  # No restore under way: the installer never touches one. This run's restore
  # uses the folder of the record's backup.
  if [[ "$backup" == /?*/* && "$backup" != *[[:cntrl:]]* ]]; then backup_folder="${backup%/*}"; fi
  update_refuse_unfinished_restore "$backup"
  # #2014: the backup has to be restored again where another install's restore is unfinished.
  if ((restore == 1)) && [[ -n "$update_others_restore" ]]; then
    printf -v quoted_dir '%q' "$update_others_restore"
    update_refuse_earlier repair "The last update's rollback was interrupted, and the backup folder ${quoted_dir} holds an unfinished restore that belongs to another Orbit install. Finish that restore from its own install's folder, then run the update again. Each install needs its own backup folder."
  fi
  if ((restore == 1)); then
    # #2028 case 5: the backup to restore is gone: no way back.
    if ! is_regular_non_symlink_file "$backup"; then
      update_forward_gone_path="$backup"
      update_no_way_back backup-gone "" "${dir}/update-record"
    fi
    if update_backup_changed "$backup" "$backup_sha256"; then
      update_forward_gone_path="$backup"
      update_no_way_back backup-changed "" "${dir}/update-record"
    fi
    printf -v quoted_backup '%q' "$backup"
    mtime="$(stat -c %Y -- "$backup" 2>/dev/null)" || mtime=""
    update_format_time "$mtime"
    taken="$update_time_text"
    data_sentence="Finishing it restores the backup ${quoted_backup}, taken ${taken}; anything Orbit stored after that is lost. "
  fi
  # <from>, read as the resume reads it.
  if read_environment_value_into ORBIT_CONFIG_APPLIED_VERSION "${dir}/files/.env-orbit" 2>/dev/null &&
    [[ "$environment_value" =~ $semver_pattern ]]; then
    from_version="$environment_value"
  fi

  # 3. Consent, only when the backup is restored. A --plan run never acts.
  command="./update.sh"
  ((restore == 0)) || command="ORBIT_FINISH_ROLLBACK=yes ./update.sh"
  if [[ "$plan_only" == 1 ]]; then
    update_refuse_finish "$to_version" "$data_sentence" "$command"
  fi
  if ((restore == 1)); then
    if [[ "${ORBIT_FINISH_ROLLBACK:-}" == yes ]]; then
      update_say_finish_asked "$to_version" "$from_version" "$quoted_backup" "$taken"
      yes=1
    elif [[ "${ORBIT_CONFIGURE_PROMPTS:-}" != machine && -t 2 ]] && update_load_reader &&
      { exec {terminal_fd}<>/dev/tty; } 2>/dev/null; then
      # As the old undo copies' question: out of canonical mode before the
      # lines, so an answer typed as soon as they show reaches the reader.
      saved_terminal="$(stty -g <&"$terminal_fd" 2>/dev/null)" || saved_terminal=""
      [[ -z "$saved_terminal" ]] || stty -echo -icanon min 1 time 0 <&"$terminal_fd" 2>/dev/null || true
      update_say_finish_asked "$to_version" "$from_version" "$quoted_backup" "$taken"
      answer="$(installer_ui_read_text "$terminal_fd" 'Finish putting the previous version back? Only "yes" does; anything else changes nothing [yes/N]: ' 16)" || answer=""
      [[ -z "$saved_terminal" ]] || stty "$saved_terminal" <&"$terminal_fd" 2>/dev/null || true
      exec {terminal_fd}>&-
      [[ "$answer" != yes ]] || yes=1
      if ((yes == 0)); then
        flush_pending_ui_events 2>/dev/null || true
        printf 'Orbit installer: the previous version is still not back, and Orbit should stay stopped. Run the update again to finish putting it back.\n' >&2 || true
        exit 130
      fi
    else
      update_refuse_finish "$to_version" "$data_sentence" "$command"
    fi
  elif [[ "$put_back" == put-back ]]; then
    # update_put_back said its line.
    :
  else
    printf 'Orbit installer: an earlier update in this folder, to %s, failed, and putting the previous version, %s, back was interrupted. This run finishes that; it does not update. Your data is not changed.\n' \
      "$to_version" "$from_version" >&2 || true
  fi

  # 4. The work: the take-over (the record written with this run's pid, the
  # same step and reached), then #1987's rollback from its first step, held.
  installer_ui_phase=backup
  installer_ui_component=backup
  update_finishing=1
  update_finish_step="$step"
  update_finish_old_pid="${ur[pid]:-}"
  update_record_dir="$dir"
  update_record="${dir}/update-record"
  update_record_from_image="$from_image"
  update_record_to_image="$to_image"
  update_to_version="$to_version"
  update_backup_path="$backup"
  update_keep_backup_sha256 "$backup_sha256"
  update_backup_dir="$backup_folder"
  update_files_dir="orbit-install-backups/${dir##*/}/files"
  update_record_state="rolling-back"
  update_rollback_reached="$reached"
  update_record_volume="$volume"
  update_record_volume_known="$volume_known"
  update_resume_taken=1
  update_plan_from="$from_version"
  update_plan_to="$to_version"
  [[ -n "${ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS:-}" ]] || app_readiness_timeout_seconds=300
  hold_begin
  update_reclaim_dead_lock
  # The claim, as G's: under the deploy lock, the record read again and
  # written with this run's pid only while it is still what the checks read.
  # Another run may have finished it, or claimed it, while this one waited
  # at the question.
  if ! deploy_lock_take; then
    hold_end
    update_record=""
    update_record_state=""
    rollback_recovery_command="bash scripts/repair.sh --check"
    fail_with failure repair "The earlier update's record, $(printf '%q' "${dir}/update-record"), could not be written, so that update was not carried on. Run Repair from this folder to see what stands."
  fi
  # The bytes compared are the ones parsed again (a refusal's running line
  # too): a record that turned live before they were read is another run's,
  # and the dead pid this run takes over (whose staged copies and lock it
  # clears) must be the checks' one.
  ur=()
  ur_has_pid=0
  if [[ -f "${dir}/update-record" && ! -L "${dir}/update-record" ]] &&
    bounded_head 10 65536 "${dir}/update-record" 2>/dev/null; then
    update_parse_record_text "$held_out"
    if [[ -n "$record_text" && "$held_out" == "$record_text" ]] && ! update_record_is_live &&
      [[ "${ur[pid]:-}" == "$update_finish_old_pid" ]]; then
      claimed=1
    fi
  fi
  if ((claimed == 0)); then
    held_capture_done
    deploy_lock_release
    hold_end
    update_record=""
    update_record_state=""
    ! update_record_is_live || update_refuse_running "${ur[pid]:-}"
    update_refuse_repair "$update_does_not_match_text"
  fi
  # #1990 D2: a staging entry made between the put-back's settle and this
  # lock is not missed: T, read again under the lock, refuses as above,
  # before anything is written.
  if [[ "$put_back" == put-back ]] && update_staging_stands; then
    held_capture_done
    deploy_lock_release
    hold_end
    update_record=""
    update_record_state=""
    update_no_way_back rollback-stopped staging-folder "${dir}/update-record"
  fi
  # Temporary files the dead run left before its renames, and captures of
  # runs that are gone. The record is this run's now and the lock is held,
  # so no live run writes update-record or update-added.list beside it; a
  # capture whose run lives is left.
  held_or_plain rm -f -- "$dir"/update-record.?????? "$dir"/update-added.list.?????? 2>/dev/null || true
  for quoted_dir in "$dir"/.held-out.*; do
    [[ "${quoted_dir##*.}" =~ ^[1-9][0-9]{0,9}$ && "${quoted_dir##*.}" != "$$" && ! -e "/proc/${quoted_dir##*.}" ]] || continue
    held_or_plain rm -f -- "$quoted_dir" 2>/dev/null || true
  done
  # #2021: the refusal's marker goes before the record is rewritten.
  update_remove_refused_marker "${dir}/update-record"
  if ! update_write_record rolling-back "$step"; then
    deploy_lock_release
    hold_end
    update_record=""
    update_record_state=""
    rollback_recovery_command="bash scripts/repair.sh --check"
    fail_with failure repair "The earlier update's record, $(printf '%q' "${dir}/update-record"), could not be written, so that update was not carried on. Run Repair from this folder to see what stands."
  fi
  deploy_lock_release
  # T: the guard stands only while a restore is still to do.
  ((restore == 1)) || update_guard_remove || true
  update_roll_back || true
  held_capture_done
  # 5. The end: #1987 decision 7's lines, as today's refusal's step.
  update_rollback_report backup backup failure "it was interrupted"
  exit "${held_signal_status:-1}"
}

# #1988 ruling S: the deploy lock a killed rollback held while it put the
# files back. Its owner line names that run's process, the record's earlier
# pid, which is gone, so the lock is taken back rather than waited out for
# ten minutes, as a stale lock is reclaimed, never taking a lock another
# run made since the first read. The lock is hard-linked to a name of this
# run's own and read again there: anything but that dead run's exact line
# (another run's lock by now) and the link goes, the lock left as it is.
# Then the lock is renamed to a second name of this run's own and removed
# only if it is still the file read (the same device and inode); if not,
# it is put back by hard link, which never replaces a lock made since. A
# lock naming any other process, or a process that exists, is left to
# deploy_lock_take, which waits as usual.
update_reclaim_dead_lock() {
  local content peek_name=".orbit-engine.lock.stale-$$-peek" stale_name=".orbit-engine.lock.stale-$$-dead" peek_id stale_id
  [[ "$update_finish_old_pid" =~ ^[1-9][0-9]{0,9}$ && "$update_finish_old_pid" != "$$" ]] || return 0
  [[ -f "$deploy_lock_name" && ! -L "$deploy_lock_name" && ! -e "/proc/${update_finish_old_pid}" ]] || return 0
  [[ ! -e "$peek_name" && ! -L "$peek_name" && ! -e "$stale_name" && ! -L "$stale_name" ]] || return 0
  bounded_head 5 128 "$deploy_lock_name" 2>/dev/null || return 0
  content="$held_out"
  [[ "$content" =~ ^${update_finish_old_pid}:[0-9a-f-]{32,36}$'\n'$ ]] || return 0
  held_or_plain ln -- "$deploy_lock_name" "$peek_name" 2>/dev/null || return 0
  if ! { [[ -f "$peek_name" && ! -L "$peek_name" ]] && bounded_head 5 128 "$peek_name" 2>/dev/null &&
    [[ "$held_out" == "$content" ]] && held_capture_line 0 stat -c %d:%i -- "$peek_name" 2>/dev/null; }; then
    held_or_plain rm -f -- "$peek_name" || true
    return 0
  fi
  peek_id="$held_out"
  if held_or_plain mv -n -- "$deploy_lock_name" "$stale_name" 2>/dev/null && [[ -e "$stale_name" || -L "$stale_name" ]]; then
    stale_id=""
    if held_capture_line 0 stat -c %d:%i -- "$stale_name" 2>/dev/null; then stale_id="$held_out"; fi
    if [[ -n "$stale_id" && "$stale_id" == "$peek_id" ]]; then
      held_or_plain rm -f -- "$stale_name" || true
    elif held_or_plain ln -T -- "$stale_name" "$deploy_lock_name" 2>/dev/null; then
      held_or_plain rm -f -- "$stale_name" || true
    fi
  fi
  held_or_plain rm -f -- "$peek_name" || true
  return 0
}

# update_format_time <epoch seconds>: as the resume's line, in the machine's
# own zone (27 November 2026, 10:15), into update_time_text.
update_format_time() {
  local LC_ALL=C
  update_time_text="an unknown time"
  [[ ! "$1" =~ ^[0-9]{1,12}$ ]] || printf -v update_time_text '%(%-d %B %Y, %H:%M)T' "$1"
}

# update_say_finish_asked <to> <from> <backup> <time>: ruling S's two lines
# before the backup is restored again.
update_say_finish_asked() {
  printf 'Orbit installer: an earlier update in this folder, to %s, failed, and putting the previous version, %s, back was interrupted. This run finishes that; it does not update.\n' "$1" "$2" >&2 || true
  printf 'Orbit installer: it restores the backup %s, taken %s. Anything Orbit stored after that is lost.\n' "$3" "$4" >&2 || true
}

# update_refuse_finish <to> <data sentence> <command>: ruling S's refusal
# with no terminal and no variable, and on every --plan run.
update_refuse_finish() {
  rollback_recovery_command="$3"
  update_refuse_earlier repair "an earlier update in this folder, to ${1}, failed, and putting the previous version back was interrupted. ${2}Nothing was changed. To finish putting it back, run the command below from this folder.
Orbit installer:   ${3}"
}

# update_load_reader: installer-ui.sh's bounded reader, for ruling S's
# question, sourced from the folder before any engine run. A finishing run
# runs the folder's own scripts (restore.sh) in any case; it never loads
# the rest of the UI, so its events stay plain.
update_load_reader() {
  local candidate="scripts/installer-ui.sh"
  declare -F installer_ui_read_text >/dev/null && return 0
  is_regular_non_symlink_file "$candidate" || return 1
  bash -n "$candidate" 2>/dev/null || return 1
  # shellcheck source=/dev/null
  source "$candidate" || return 1
  declare -F installer_ui_read_text >/dev/null
}

# update_read_earlier_records [probe]: before the plan run, changing nothing
# but for ruling Q: under a dead backed-up record with no files/, the
# unfinished staging folder is removed here, under the deploy lock (not on a
# plan-only run, where its name goes to the engine instead). Sets
# update_others_seen, update_set_aside and, for a record to resume,
# update_resume=1 with what the resume needs; every refusal ends the run.
#
# #1988 rulings S and T: `probe`, before the image is pulled and before any
# engine run (an update the menu chooses included), acts only on a dead
# rolling-back record, which it finishes (update_finish_rollback); anything
# else is left to the read before the plan run. #2028 case 6: in both modes
# a record is not set aside while a rollback sign stands, and the probe
# refuses a "do not start" guard with no such record.
update_read_earlier_records() {
  local mode="${1:-}" root="${target_dir}/orbit-install-backups" saved_options path dir state files from_image live_image="" previous_image="" quoted
  local -a records=() active=()
  local rolling=0 lost=""
  update_set_aside=() update_others_seen=()
  update_resume=0
  if [[ ! -d "$root" || -L "$root" ]]; then
    update_refuse_guard_alone
    if [[ "$mode" != probe ]]; then
      # #2010: no record: an old-layout folder is P or U here.
      update_read_staging
      if ((staging_count == 1 && staging_real == 1)) && update_staging_unverified "$staging_path"; then
        update_screen_unverified "$staging_path"
      else
        # #2028 cases 3 and 4.
        update_staging_no_record
      fi
    fi
    return 0
  fi
  # #1990 L1: an orbit-install-backups/ that cannot be listed in full may
  # hide a record, which cannot then be shown dead; repair.sh holds it the
  # same way (update_unfinished_today).
  find "$root" -mindepth 1 -maxdepth 1 -printf '' 2>/dev/null || update_refuse_unreadable "$root"
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  records=("$root"/*/update-record)
  eval "$saved_options"
  # I: a live record stops the run first, whatever its state.
  for path in "${records[@]}"; do
    dir="${path%/update-record}"
    [[ "$dir" != "$update_record_dir" && -d "$dir" && ! -L "$dir" ]] || continue
    update_others_seen+=("$path")
    if update_parse_record "$path"; then
      ! update_record_is_live || update_refuse_running "${ur[pid]:-}"
    elif [[ -f "$path" && ! -L "$path" ]]; then
      # A record that cannot be read cannot be shown dead.
      update_refuse_unreadable "$path"
    fi
  done
  # #2028: a dead forward run's record, before any other.
  update_forward_records
  if read_environment_value_into ORBIT_IMAGE 2>/dev/null; then live_image="$environment_value"; fi
  if read_environment_value_into ORBIT_PREVIOUS_IMAGE 2>/dev/null; then previous_image="$environment_value"; fi
  update_read_staging
  # G: the dead records, by state. Stale: from-image is neither image here.
  for path in "${update_others_seen[@]}"; do
    dir="${path%/update-record}"
    if ! update_parse_record "$path"; then
      update_set_record_aside "$path" unusable
      continue
    fi
    from_image="${ur[from-image]:-}"
    case "${ur[state]:-}" in
      committed | started)
        if [[ -n "$from_image" && ("$from_image" == "$live_image" || "$from_image" == "$previous_image") ]]; then
          active+=("$path")
        else
          update_set_record_aside "$path"
        fi
        ;;
      rolling-back) active+=("$path") ;;
      backed-up)
        if [[ -e "${dir}/files" || -L "${dir}/files" ]] || ((staging_count > 0)); then
          active+=("$path")
        else
          update_set_record_aside "$path"
        fi
        ;;
      # States this installer writes on its way to finishing or before the
      # engine: usable, so a leftover files/ is not a sign (#2028). Beside a
      # rolled-back record, update-added/ and its list are not either (#1990).
      healthy | backing-up) update_set_record_aside "$path" ;;
      rolled-back) update_set_record_aside "$path" rolled-back ;;
      *) update_set_record_aside "$path" unusable ;;
    esac
  done
  if [[ "$mode" == probe ]]; then
    for path in "${active[@]}"; do
      # #2028 case 5: a put-back is done here too, before the pull.
      if update_parse_record "$path" && { [[ "${ur[state]:-}" == rolling-back ]] || update_put_back_due "${path%/update-record}"; }; then rolling=1; fi
    done
    if ((rolling == 0)); then
      update_refuse_guard_alone
      return 0
    fi
  fi
  if ((${#active[@]} == 0)); then
    # #2028 case 6: a guard with no rolling-back record, in both modes.
    update_refuse_guard_alone
    # #2010: no unfinished record: an old-layout folder is P or U here.
    if ((staging_count == 1 && staging_real == 1)) && update_staging_unverified "$staging_path"; then
      update_screen_unverified "$staging_path"
    else
      # #2028 cases 3 and 4.
      update_staging_no_record
    fi
    return 0
  fi
  # I: more than one: nothing is chosen between them.
  ((${#active[@]} == 1)) || update_refuse_unmatched records-several "${active[@]}"
  path="${active[0]}"
  dir="${path%/update-record}"
  if ! update_parse_record "$path"; then
    [[ ! -f "$path" || -L "$path" ]] || update_refuse_unreadable "$path"
    update_refuse_repair "$update_does_not_match_text"
  fi
  state="${ur[state]:-}"
  from_image="${ur[from-image]:-}"
  # S: a dead rolling-back record is finished, never resumed or set aside.
  [[ "$state" != rolling-back ]] || update_finish_rollback "$dir"
  files="${dir}/files"
  update_resume_staging="" update_resume_staging_action=""
  if [[ "$state" == backed-up && ! -e "$files" && ! -L "$files" ]]; then
    # Q: the engine stopped inside its copy of the originals, before any
    # file was changed. The folder goes (not on a plan-only run), and the
    # record is then G's first row: set aside, and this run a fresh one.
    if ((staging_count == 1)) && update_staging_unfinished "$staging_path"; then
      # #2028 case 6: checked before the folder goes.
      update_refuse_if_signs "$path"
      if [[ "$plan_only" == 1 ]]; then
        # The plan previews the fresh run: the engine leaves this one
        # folder, just read, as it is.
        update_resume_staging="$staging_path"
      else
        update_remove_unfinished_copy "$staging_path"
      fi
      update_set_record_aside "$path"
      return 0
    fi
    # #2010: an old-layout folder is P (removed, then G's first row, as in
    # Q) or U (refused), never the stopped-while-writing text.
    if ((staging_count == 1 && staging_real == 1)) && update_staging_unverified "$staging_path"; then
      update_refuse_if_signs "$path"
      update_screen_unverified "$staging_path"
      update_set_record_aside "$path"
      return 0
    fi
    # Near that shape but not it, or an unmarked folder with no whole copy.
    if ((staging_count == 1 && staging_real == 1)) && { update_staging_partial_seen "$staging_path" ||
      [[ "$staging_marked" == 0 && "$staging_original" == 0 ]]; }; then
      update_refuse_staging "$path"
    fi
    # G's rows with no files/ copy: the staging folder says where the
    # engine stopped. Unmarked: while writing. Marked with the previous
    # files still in it: inside the commit, after the commit point.
    # #2010: either only for a verified copy.
    if ((staging_count == 1 && staging_real == 1 && staging_marked == 0)); then
      update_staging_signed "$staging_path" || update_refuse_staging "$path"
      update_refuse_repair "$update_stopped_writing_text"
    fi
    if ! ((staging_count == 1 && staging_real == 1 && staging_original == 1)) ||
      [[ ! -d "${staging_path}/rollback/original" || -L "${staging_path}/rollback/original" ]] ||
      ! update_staging_signed "$staging_path"; then
      update_refuse_staging "$path"
    fi
    update_resume_staging_action=finish
    files="${staging_path}/rollback/original"
  elif ((staging_count > 0)); then
    # Q: under a committed or started record, a resumed apply run stopped
    # inside its copy of the originals changed no file: once resume's checks
    # below pass, the take-over removes the folder and the run resumes.
    if [[ "$state" != backed-up ]] && ((staging_count == 1)) && update_staging_unfinished "$staging_path"; then
      update_resume_staging_action=unfinished
    elif ((staging_count == 1 && staging_real == 1)) && update_staging_partial_seen "$staging_path"; then
      # Near that shape but not it.
      update_refuse_staging "$path"
    elif [[ "$state" != backed-up ]] && ((staging_count == 1 && staging_real == 1)) && update_staging_unverified "$staging_path"; then
      # #2010: a copy with no sign (only this release's own, stopped
      # between the rename and the sign, under these records): once
      # resume's checks below pass, P is removed at the take-over and the
      # run resumes; U is refused.
      update_resume_staging_action=unverified
    elif [[ "$state" != backed-up ]] && ((staging_count == 1 && staging_real == 1 && staging_marked == 0)); then
      # M (b): under a committed or started record, an unmarked staging
      # folder with a whole copy is a resumed apply run stopped while
      # writing; Repair's restore-transaction puts those files back. Q: the
      # copy is checked to be as that update left them, not assumed. #2010:
      # only a verified copy.
      if [[ "$staging_original" == 1 ]] && update_staging_signed "$staging_path" &&
        update_copy_names_image "${staging_path}/rollback/original" "${ur[to-image]:-}"; then
        update_refuse_repair "$update_stopped_again_text"
      fi
      update_refuse_staging "$path"
    fi
    # A marked staging folder goes before the apply run, which would refuse
    # it: one holding nothing to restore from, or (M a) under a committed or
    # started record, one whose rollback/original is only a resumed apply
    # run's copy of the new files (the previous ones are in files/). Any
    # other is not known.
    [[ "$update_resume_staging_action" == unfinished || "$update_resume_staging_action" == unverified ]] ||
      ((staging_count == 1 && staging_real == 1 && staging_marked == 1)) ||
      update_refuse_staging "$path"
    if [[ "$update_resume_staging_action" == unfinished || "$update_resume_staging_action" == unverified ]]; then
      :
    elif ((staging_original == 0)); then
      update_resume_staging_action=remove
    else
      # #2010: M (a)'s discard needs the verified copy.
      [[ "$state" != backed-up ]] || update_refuse_staging "$path"
      update_staging_signed "$staging_path" || update_refuse_staging "$path"
      update_resume_staging_action=discard
    fi
  fi
  update_resume_staging="$staging_path"
  # The copy is the previous files, the folder holds the new ones, and this
  # run installs the build the record was going to.
  update_files_copy_matches "$files" "$from_image" || update_refuse_unmatched files-copy "$path"
  [[ -n "${ur[to-image]:-}" && "${ur[to-image]}" == "$live_image" ]] ||
    update_refuse_unmatched live-image "$path"
  # Never resumed without its recovery point. #2028 case 5: with the backup
  # gone, a `committed` or `backed-up` record (the new version never
  # started), in a shape the resume accepts, is put back; any other is the
  # no-way-back state backup-gone (no #2021 marker).
  # One proved changed since that update verified it is as good as gone.
  update_resume_backup="${ur[backup]:-}"
  update_resume_backup_sha256="${ur[backup-sha256]:-}"
  if update_backup_gone "$update_resume_backup"; then
    lost="backup-gone"
  elif update_backup_changed "$update_resume_backup" "$update_resume_backup_sha256"; then
    lost="backup-changed"
  fi
  if [[ -n "$lost" ]]; then
    update_forward_gone_path="$update_resume_backup"
    if [[ "$state" == committed || "$state" == backed-up ]]; then
      # #2010: U keeps its refusal, checked here as below.
      if [[ "$update_resume_staging_action" == unverified ]] && ! update_copy_matches_live "$staging_path"; then
        update_refuse_unverified "$staging_path"
      fi
      update_resume_staging="$staging_path"
      update_put_back "$dir" "$files" "$lost"
    fi
    update_no_way_back "$lost" "" "$path"
  fi
  # N: this run carries the update on only with the build it was going to;
  # a newer release since is refused with the pinned update as the way out.
  [[ "${ur[to-image]}" == "$resolved_reference" ]] || update_refuse_newer_release "$path"
  # #2010: resume's checks passed; an unverified copy that differs from the
  # folder is U, refused here, a plan-only run included.
  if [[ "$update_resume_staging_action" == unverified ]] && ! update_copy_matches_live "$staging_path"; then
    update_refuse_unverified "$staging_path"
  fi
  update_resume_from_version=none
  if read_environment_value_into ORBIT_CONFIG_APPLIED_VERSION "${files}/.env-orbit" 2>/dev/null &&
    [[ "$environment_value" =~ $semver_pattern ]]; then
    update_resume_from_version="$environment_value"
  fi
  update_resume_from_digest=none
  [[ ! "${from_image##*@}" =~ ^sha256:[0-9a-f]{64}$ ]] || update_resume_from_digest="${from_image##*@}"
  # #1988 (#2020 O-F3): the record's database-volume= line, kept by the
  # take-over, checked as a finishing run checks it.
  update_resume_volume="" update_resume_volume_known=0
  if [[ -n "${ur[database-volume]+set}" ]]; then
    update_resume_volume="${ur[database-volume]}"
    [[ -z "$update_resume_volume" || "$update_resume_volume" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] ||
      update_refuse_unmatched record-fields "$path"
    update_resume_volume_known=1
  fi
  update_resume=1
  update_resume_dir="$dir"
  update_resume_state="$state"
  update_resume_from_image="$from_image"
  update_resume_when
}

# update_backup_gone <path>: a record's backup= is not an absolute path to
# a regular file that is there.
update_backup_gone() {
  [[ "$1" != /* || "$1" == *[[:cntrl:]]* ]] || ! is_regular_non_symlink_file "$1"
}

# update_backup_changed <path> <hash>: the backup is proved not to be the
# file the update verified: <hash>, its record's, is well formed, and the
# regular file, read to its end, has another. Anything short of that is not
# known: false, and the backup is handled as a good one. Reads only.
update_backup_changed() {
  [[ "$2" =~ ^[0123456789abcdef]{64}$ ]] && is_regular_non_symlink_file "$1" || return 1
  update_backup_sum "$1" && [[ "$update_sum" != "$2" ]]
}

# update_backup_sum <path>: the backup's SHA-256 into update_sum; false when
# it is not known (it could not be read to its end, or was written to
# meanwhile). A run asks several times, once under the deploy lock, and a
# large backup takes minutes to read, so each answer, "not known" too, is
# kept in this shell's memory and given again while the file's device, inode,
# size and times are the same. While update_classify reads, in a subshell
# that cannot keep it, the read is asked of the run itself.
update_backup_sum() {
  local id
  update_sum=""
  update_backup_identity "$1" || return 1
  id="$held_out"
  if [[ "${update_sum_ids[$1]:-}" != "$id" ]]; then
    [[ "$update_sum_no_more" != 1 ]] || return 1
    if [[ "$update_classifying" == 1 ]]; then
      printf 'hash\x1f%s' "$1" >&"$update_classify_fd"
      exit 0
    fi
    update_hash_backup "$1" || update_sum=""
    # Cut short by a held signal: no answer, and none kept.
    [[ -z "$held_signal_status" ]] || return 1
    update_backup_identity "$1" || held_out=""
    if [[ "$held_out" != "$id" ]]; then
      update_sum=""
      id="$held_out"
    fi
    update_sum_ids[$1]="$id"
    update_sum_values[$1]="$update_sum"
  fi
  update_sum="${update_sum_values[$1]:-}"
  [[ -n "$update_sum" ]]
}

# update_backup_identity <path>: what says the file is still the same one,
# into held_out.
update_backup_identity() {
  held_capture_line 0 stat -c '%d:%i:%s:%y:%z' -- "$1" 2>/dev/null && [[ -n "$held_out" ]]
}

# update_hash_backup <path>: its SHA-256 into update_sum; false when it could
# not be read to its end within 600 seconds. Said once per run, before the
# first. It runs beside this shell, which waits for it with `wait`, and as a
# held step, so no signal finds a hash running that this shell does not know
# of. An INT, TERM or HUP ends it at once (held_signal), and the run then ends
# with that signal's status: here, or at the hold's own end when the caller
# holds one.
update_hash_backup() {
  local fd status=0 tries=0 held="$update_holding"
  update_sum=""
  if [[ "$update_sum_said" != 1 ]]; then
    update_sum_said=1
    printf "Orbit installer: checking the update's backup. A large one can take a few minutes.\n" >&2 || true
  fi
  [[ "$held" == 1 ]] || hold_begin
  # A pipe open at both ends, as docker_reporting's.
  exec {fd}<> <(:)
  # shellcheck disable=SC2016 # the inner bash expands its own "$1"
  ( trap - INT TERM HUP; exec timeout --signal=TERM --kill-after=1s 600s bash -c 'exec sha256sum <"$1"' hash "$1" ) </dev/null 1>&"$fd" 2>/dev/null &
  update_hash_pid=$!
  while kill -0 "$update_hash_pid" 2>/dev/null; do
    if [[ -z "$held_signal_status" ]]; then
      wait "$update_hash_pid" || true
      continue
    fi
    # Sent until it has gone: one that reached the child before its own traps
    # were reset is lost. After 3 s it is left; it only reads.
    kill -TERM "$update_hash_pid" 2>/dev/null || true
    ((++tries <= 30)) || break
    sleep 0.1 || true
  done
  ((tries > 30)) || wait "$update_hash_pid" || status=$?
  update_hash_pid=""
  # One line, well inside a pipe's buffer. The empty one after it is for a
  # hash that wrote none: the read never waits.
  if ((status == 0)) && [[ -z "$held_signal_status" ]] && printf '\n' >&"$fd"; then IFS= read -r update_sum <&"$fd" || update_sum=""; fi
  exec {fd}<&-
  if [[ "$held" != 1 ]]; then
    hold_end
    if [[ -n "$held_signal_status" ]]; then
      flush_pending_ui_events 2>/dev/null || true
      exit "$held_signal_status"
    fi
  fi
  update_sum="${update_sum%% *}"
  [[ "$update_sum" =~ ^[0123456789abcdef]{64}$ ]]
}

# update_keep_backup_sha256 <hash>: a taken-over record's hash, for every
# later write of it; one that is not well formed says nothing and is dropped.
update_keep_backup_sha256() {
  update_backup_sha256=""
  [[ ! "$1" =~ ^[0123456789abcdef]{64}$ ]] || update_backup_sha256="$1"
}

# update_put_back_due <dir>: the probe's test (the record in ur, in <dir>)
# for #2028 case 5's put-back, done before the pull: the backup gone or
# proved changed, the record `committed`, or `backed-up` with its files/ or a marked staging
# folder (so Q's copy beside a `backed-up` record, which the reading
# removes for a fresh update, is never removed before the pull). The
# reading decides; this only lets the probe read on.
update_put_back_due() {
  local entry shape=0
  if [[ "${ur[state]:-}" == committed ]]; then
    shape=1
  elif [[ "${ur[state]:-}" == backed-up ]]; then
    [[ ! -e "$1/files" && ! -L "$1/files" ]] || shape=1
    for entry in .orbit-install-staging*; do
      [[ ! -f "${entry}/committed" || -L "${entry}/committed" ]] || shape=1
    done
  fi
  ((shape == 1)) || return 1
  update_backup_gone "${ur[backup]:-}" || update_backup_changed "${ur[backup]:-}" "${ur[backup-sha256]:-}"
}

# update_put_back <dir> <files copy> <backup-gone|backup-changed>: #2028 case
# 5, the new version never started and the backup lost: the line, then (not on a plan-only run,
# which changes nothing) the staging folder settled as the take-over
# settles it (update_settle_staging) and the previous version put back as
# a rollback that reached only `committed` (update_finish_rollback,
# put-back). While update_classify reads, no forward is needed here.
update_put_back() {
  local from_version=none tail_text
  if [[ "$update_classifying" == 1 ]]; then
    printf 'none' >&"$update_classify_fd"
    exit 0
  fi
  if read_environment_value_into ORBIT_CONFIG_APPLIED_VERSION "${2}/.env-orbit" 2>/dev/null &&
    [[ "$environment_value" =~ $semver_pattern ]]; then
    from_version="$environment_value"
  fi
  update_forward_phrase "$3"
  [[ "$update_forward_not_needed_due" != 1 ]] || update_forward_say_not_needed
  # A plan-only run says what an update run would do (#1990): it changes nothing.
  if [[ "$plan_only" == 1 ]]; then
    printf -v tail_text 'an update run puts the previous version, %s, back; it does not update.' "$from_version"
  else
    # #1990 D3: the next step is said once, by the rollback's closing lines.
    printf -v tail_text 'this run puts the previous version, %s, back; it does not update.' "$from_version"
  fi
  printf 'Orbit installer: an earlier update in this folder, to %s, did not finish, and %s. The new version was never started, so your data is as it was: %s\n' \
    "${ur[to-version]//[[:cntrl:]]/}" "$update_forward_phrase_text" "$tail_text" >&2 || true
  if [[ "$plan_only" == 1 ]]; then
    rollback_recovery_command="./update.sh"
    update_refuse_earlier retry "this was a plan-only run, so nothing was changed. To put the previous version back, run the command below from this folder.
Orbit installer:   ./update.sh"
  fi
  update_resume_dir="$1"
  update_settle_staging
  update_finish_rollback "$1" put-back
}

# update_resume_when: when the interrupted update stopped (its record's
# last write, in the machine's own zone), read before this run writes it.
update_resume_when() {
  local LC_ALL=C mtime
  update_resume_stopped_on="an unknown time"
  mtime="$(stat -c %Y -- "${update_resume_dir}/update-record" 2>/dev/null)" || mtime=""
  [[ ! "$mtime" =~ ^[0-9]{1,12}$ ]] || printf -v update_resume_stopped_on '%(%-d %B %Y, %H:%M)T' "$mtime"
}

# update_say_resume: the body's line, before the plan run (and its review).
update_say_resume() {
  local mtime
  printf 'Orbit installer: Continuing the update to %s that stopped on %s; its backup %s is the way back.\n' \
    "$(manifest_field "$release_manifest_path" version)" "$update_resume_stopped_on" "$update_resume_backup" >&2 || true
  # #2034 (ruling U): that backup is an earlier run's, so restoring it needs a yes.
  mtime="$(stat -c %Y -- "$update_resume_backup" 2>/dev/null)" || mtime=""
  update_format_time "$mtime"
  if [[ "${ORBIT_FINISH_ROLLBACK:-}" == yes ]]; then
    printf 'Orbit installer: ORBIT_FINISH_ROLLBACK=yes is set: if this run fails or is stopped, that backup is restored without asking, and anything Orbit stored after %s is lost.\n' "$update_time_text" >&2 || true
  else
    printf 'Orbit installer: if this run fails, that backup is restored only after a yes: typed at the terminal, or ORBIT_FINISH_ROLLBACK=yes set beforehand. Restoring it loses anything Orbit stored after %s.\n' "$update_time_text" >&2 || true
  fi
}

# update_set_to_version: ruling N's to-version= line, the manifest's version,
# read once, before any held step.
update_set_to_version() {
  [[ -z "$update_to_version" ]] || return 0
  update_to_version="$(manifest_field "$release_manifest_path" version)" || update_to_version=""
  update_to_version="${update_to_version//[[:cntrl:]]/}"
}

# update_write_own_record: this run's dated folder and its record,
# backing-up, with its pid (ruling I).
update_write_own_record() {
  local saved_backup_dir="$backup_dir" saved_phase="$installer_ui_phase" saved_component="$installer_ui_component"
  installer_ui_phase=backup
  installer_ui_component=backup
  backup_root="${target_dir}/orbit-install-backups"
  backup_dir=""
  prepare_backup_dir required
  update_record_dir="$backup_dir"
  backup_dir="$saved_backup_dir"
  update_record_from_image="$(read_environment_value ORBIT_IMAGE 2>/dev/null || true)"
  update_record_from_image="${update_record_from_image//[[:cntrl:]]/}"
  update_record="${update_record_dir}/update-record"
  update_files_dir="orbit-install-backups/${update_record_dir##*/}/files"
  update_set_to_version
  update_write_record backing-up ||
    fail_with backup-failure retry "The update's record could not be written in $(printf '%q' "$update_record_dir"), so the update was not applied."
  installer_ui_phase="$saved_phase"
  installer_ui_component="$saved_component"
}

# update_claim_records: once the plan has passed (a resumed update: before
# its plan run, see update_take_over_record). This run's own record,
# then the others read again: one live now stops the run, one not there
# before the plan is not known; only then are the dead ones set aside and a
# resumed one taken over.
update_claim_records() {
  local saved_options path dir
  local -a records=()
  local -A seen=()
  update_write_own_record
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  records=("$backup_root"/*/update-record)
  eval "$saved_options"
  for path in "${update_others_seen[@]}"; do seen["$path"]=1; done
  for path in "${records[@]}"; do
    dir="${path%/update-record}"
    [[ "$dir" != "$update_record_dir" && -d "$dir" && ! -L "$dir" ]] || continue
    if update_parse_record "$path" && update_record_is_live; then update_refuse_running "${ur[pid]:-}"; fi
  done
  for path in "${records[@]}"; do
    dir="${path%/update-record}"
    [[ "$dir" != "$update_record_dir" && -d "$dir" && ! -L "$dir" ]] || continue
    [[ -n "${seen[$path]:-}" ]] || update_refuse_repair "$update_does_not_match_text"
  done
  update_keep_earlier_records
  [[ "$update_resume" != 1 ]] || update_take_over_record
}

# update_same_device <a> <b>: both on one filesystem (stat's %d); a value
# that cannot be read counts as different.
update_same_device() {
  local first second
  first="$(stat -c %d -- "$1" 2>/dev/null)" || return 1
  second="$(stat -c %d -- "$2" 2>/dev/null)" || return 1
  [[ "$first" =~ ^[0-9]+$ && "$first" == "$second" ]]
}

# update_rename_dir <from> <to>: a rename that never falls back to a copy
# where the host's mv can say so; elsewhere update_same_device is the guard.
update_rename_dir() {
  local help=""
  help="$(mv --help 2>/dev/null)" || help=""
  if [[ "$help" == *--no-copy* ]]; then
    mv -T --no-copy -- "$1" "$2"
  else
    mv -T -- "$1" "$2"
  fi
}

# update_say_still_unfinished: K, last on stderr after a No (or a cancel, or
# a closed terminal) at the resume review: the update stands, resumable.
update_say_still_unfinished() {
  [[ "$update_resume_taken" == 1 && -n "$update_record" ]] || return 0
  printf 'Orbit installer: the update to %s is still unfinished. Run the update again to carry on with it; its backup %s is still the way back.\n' \
    "$update_to_version" "${update_resume_backup//[[:cntrl:]]/}" >&2 || true
}

# update_settle_staging: the take-over's staging step, also #2028 case 5's
# put-back's (update_put_back): under the deploy lock, the staging folder
# the reading named (update_resume_staging) is read again and settled as
# update_resume_staging_action says: finish (the commit's last move, one
# rename into the record's files/), unfinished (Q: removed), unverified
# (#2010: P removed, U refused), remove or discard (a marked folder holding
# nothing to restore from, or only a copy of the new files). Nothing to do
# without an action. A refusal changes nothing it has not settled.
update_settle_staging() {
  local staging="$update_resume_staging" ok=1 quoted
  local files="${update_resume_dir}/files"
  if [[ -n "$update_resume_staging_action" ]]; then
    printf -v quoted '%q' "$staging"
    deploy_lock_take ||
      update_refuse_repair "The deploy lock could not be taken to finish an earlier update's files in ${quoted}, so this update did not start. Run Repair from this folder to see what stands."
    if [[ "$update_resume_staging_action" == finish ]]; then
      { [[ ! -e "$files" && ! -L "$files" ]] && is_regular_non_symlink_file "${staging}/committed" &&
        [[ -d "${staging}/rollback/original" && ! -L "${staging}/rollback/original" ]] &&
        update_staging_signed "$staging"; } || ok=0
      # P: only a single rename, as the engine's own move was. Across two
      # filesystems (or when that cannot be read) the commit could never
      # have completed: its marker goes, the engine's step on a failed move,
      # and the folder is an update stopped while writing.
      if ((ok == 1)) && ! update_same_device "${staging}/rollback/original" "$update_resume_dir"; then
        if rm -f -- "${staging}/committed"; then
          deploy_lock_release
          update_refuse_repair "$update_stopped_writing_text"
        fi
        ok=0
      fi
      ((ok == 0)) || update_rename_dir "${staging}/rollback/original" "$files" || ok=0
    fi
    if [[ "$update_resume_staging_action" == unfinished ]]; then
      # Q: the shape read again under the lock, then the folder goes whole.
      { update_staging_unfinished "$staging" && update_discard_staging "$staging"; } || ok=0
    elif [[ "$update_resume_staging_action" == unverified ]]; then
      # #2010: P read again under the lock, then the folder goes whole; U
      # is refused with nothing touched.
      if update_staging_unverified "$staging" && ! update_copy_matches_live "$staging"; then
        deploy_lock_release
        update_refuse_unverified "$staging"
      fi
      { update_staging_unverified "$staging" && update_discard_staging "$staging"; } || ok=0
    elif ((ok == 1)); then
      { [[ -d "$staging" && ! -L "$staging" ]] && is_regular_non_symlink_file "${staging}/committed" &&
        if [[ "$update_resume_staging_action" == discard ]]; then
          [[ -d "${staging}/rollback/original" && ! -L "${staging}/rollback/original" ]] && update_staging_signed "$staging"
        else
          [[ ! -e "${staging}/rollback/original" && ! -L "${staging}/rollback/original" ]]
        fi && update_discard_staging "$staging"; } || ok=0
    fi
    deploy_lock_release
    ((ok == 1)) ||
      update_refuse_repair "An earlier update's staging folder, ${quoted}, changed or could not be tidied while this update was finishing its files, so this update did not start. Run Repair from this folder to see what stands."
    [[ "$update_resume_staging_action" != unfinished ]] || update_say_unfinished_copy_removed "$quoted"
    [[ "$update_resume_staging_action" != unverified ]] || update_say_unverified_removed "$quoted"
  fi
}

# update_take_over_record: G's resume, before the plan run, whose engine
# refuses a folder with a staging folder in it. Under the deploy lock, each
# checked again first: the commit's last move (rollback/original to the
# record's files/, one rename), then the marked staging folder that holds
# nothing to restore from. Then the record is this run's: written with its
# pid (backed-up becomes committed), and the record this run wrote for
# itself removed with its dated folder. The rollback is armed only once the
# plan has passed: a No at the review, or a refusal, leaves the record for
# the next run to resume, and never restores anything unasked.
update_take_over_record() {
  local own_record="$update_record" own_dir="$update_record_dir" new_state="$update_resume_state"
  update_settle_staging
  # A temporary record file a killed run left before its rename: that run
  # is dead (its record is being taken over), and it was never a record.
  rm -f -- "${update_resume_dir}"/update-record.?????? 2>/dev/null || true
  # A copy an earlier resumed apply run kept and did not remove: the new
  # files, as they are in the folder now.
  update_resume_keep_dir="orbit-install-backups/${update_resume_dir##*/}/resume-files"
  if [[ -e "$update_resume_keep_dir" || -L "$update_resume_keep_dir" ]] && ! rm -rf -- "$update_resume_keep_dir"; then
    update_refuse_repair "$(printf '%q' "$update_resume_keep_dir") could not be removed, so the earlier update in this folder was not carried on. Remove it, then run the update again."
  fi
  update_record_dir="$update_resume_dir"
  update_record="${update_resume_dir}/update-record"
  update_record_from_image="$update_resume_from_image"
  update_backup_path="$update_resume_backup"
  update_keep_backup_sha256 "$update_resume_backup_sha256"
  update_files_dir="orbit-install-backups/${update_resume_dir##*/}/files"
  update_record_state="$update_resume_state"
  update_resume_taken=1
  # #1988 (#2020 O-F3): a write-ahead record never drops a field the undo
  # depends on; this run uses the line until its apply run reports one.
  if [[ "$update_resume_volume_known" == 1 ]]; then
    update_record_volume="$update_resume_volume"
    update_record_volume_known=1
  fi
  [[ "$new_state" != backed-up ]] || new_state=committed
  # #2021: the refusal's marker goes before the record is rewritten.
  update_remove_refused_marker "${update_resume_dir}/update-record"
  if ! update_write_record "$new_state"; then
    rm -f -- "$own_record" && rmdir -- "$own_dir" 2>/dev/null || true
    update_record=""
    installer_ui_phase=backup
    installer_ui_component=backup
    rollback_recovery_command="bash scripts/repair.sh --check"
    fail_with failure repair "The earlier update's record, $(printf '%q' "${update_resume_dir}/update-record"), could not be written, so that update was not carried on. Run Repair from this folder to see what stands."
  fi
  rm -f -- "$own_record" && rmdir -- "$own_dir" 2>/dev/null || true
}

# update_add_backup_script: decision 3. A folder with no scripts/backup.sh
# (an older deployment) gets this release's copy from the image's bundled
# assets, at the mode the apply run writes it, and says so.
update_add_backup_script() {
  local added="" refusal="This folder has no scripts/backup.sh, and this release's copy could not be added to take the update's backup, so the update was not applied."
  [[ ! -e scripts/backup.sh && ! -L scripts/backup.sh ]] || return 0
  if [[ ! -e scripts && ! -L scripts ]]; then
    mkdir -- scripts || fail_with backup-failure retry "$refusal"
  fi
  [[ -d scripts && ! -L scripts ]] || fail_with backup-failure retry "$refusal"
  added="$(mktemp "scripts/.backup.sh.XXXXXX")" || fail_with backup-failure retry "$refusal"
  # Bounded in time like the other one-off docker calls here, and in bytes:
  # a copy longer than update_backup_script_cap is refused, never cut short.
  if ! timeout --signal=TERM --kill-after=10s 60s \
    docker run --rm --network none --entrypoint cat "$resolved_reference" "${bundled_assets_root}/scripts/backup.sh" </dev/null 2>/dev/null |
    head -c "$((update_backup_script_cap + 1))" >"$added" ||
    [[ ! -s "$added" ]] || (($(wc -c <"$added") > update_backup_script_cap)) ||
    ! chmod 644 -- "$added" || ! mv -f -- "$added" scripts/backup.sh; then
    rm -f -- "$added" || true
    fail_with backup-failure retry "$refusal"
  fi
  printf "Orbit installer: this folder had no scripts/backup.sh; this release's copy was added to take the update's backup.\n" >&2 || true
}

# take_update_backup: the backup phase, after the plan run and before the
# apply run. Returns only with a verified backup recorded as backed-up;
# every other way out refuses the update.
take_update_backup() {
  local saved_phase="$installer_ui_phase" saved_component="$installer_ui_component" quoted=""
  installer_ui_phase=backup
  installer_ui_component=backup
  installer_ui_event backup backup running backup-point start

  # This update's own dated folder and its record (backing-up) were written
  # by update_claim_records (#1988), and the earlier records set aside.
  update_add_backup_script
  is_regular_non_symlink_file scripts/backup.sh ||
    fail_with backup-failure retry "This folder's scripts/backup.sh is not a regular file; the update's backup could not be taken, so the update was not applied."

  # #1987 decision 9: from backing-up to backed-up the backup is a held step.
  hold_begin
  update_backup_run
  # #2028: what was verified, so a later run can tell a file that has changed
  # since. A hash that cannot be taken refuses nothing.
  if [[ -z "$held_signal_status" ]] && update_backup_sum "$update_backup_path"; then update_backup_sha256="$update_sum"; fi

  printf -v quoted '%q' "$update_record_dir"
  update_write_record backed-up ||
    fail_with backup-failure retry "The update's record could not be written in ${quoted} after its backup, so the update was not applied."
  # The hold point: a signal held during the backup ends the run here with
  # its status; the exit removes the record and names the backup taken.
  held_capture_done
  hold_end
  if [[ -n "$held_signal_status" ]]; then
    flush_pending_ui_events 2>/dev/null || true
    exit "$held_signal_status"
  fi
  rm -rf -- "$update_backup_work_dir" || true
  update_backup_work_dir=""
  installer_ui_event backup backup completed backup-verified verify
  printf 'update backup path=%s\n' "$update_backup_path" || true
  installer_ui_phase="$saved_phase"
  installer_ui_component="$saved_component"
}

# update_backup_run: backup.sh and its --verify, in a held step, into
# update_backup_path; every other way out refuses (update_backup_refused).
# Shared by take_update_backup and the forward run's backup step (#2028),
# which sets update_backup_keep_stopped=1 so orbit-app is not started again.
update_backup_run() {
  local status=0 line path="" work text="" saved_options existing name="" path_folder="" backup_folder="" quoted=""
  local -A backups_before=()
  local -a backup_env=(ORBIT_BACKUP_DIR="$update_backup_dir")
  [[ "$update_backup_keep_stopped" != 1 ]] || backup_env+=(ORBIT_BACKUP_KEEP_STOPPED=1)
  if ! held_capture_line 0 mktemp -d "${TMPDIR:-/tmp}/orbit-update-backup.XXXXXX" || [[ -z "$held_out" ]]; then
    fail_with backup-failure retry "Could not create a private temporary directory for the update's backup, so the update was not applied."
  fi
  update_backup_work_dir="$held_out"
  work="$update_backup_work_dir"
  held_or_plain chmod 700 -- "$work" ||
    fail_with backup-failure retry "Could not restrict the update backup's temporary directory, so the update was not applied."

  # The backups already in the folder: the one this run takes must be new.
  # (No command substitution in a held step: shopt -q, not shopt -p.)
  saved_options=-u
  ! shopt -q nullglob || saved_options=-s
  shopt -s nullglob
  for existing in "$update_backup_dir"/orbit-*.tar; do
    backups_before["${existing##*/}"]=1
  done
  shopt "$saved_options" nullglob

  # The installed release's copy, run from this folder as a person would. Its
  # output goes to files, never to a stream a launcher may have closed.
  held_run 0 env "${backup_env[@]}" bash scripts/backup.sh >"${work}/out" 2>"${work}/err" || status=$?
  if [[ "$status" == 75 ]]; then
    update_backup_refused backup-failure 75 "Another backup or restore is running in this folder; the update's backup could not be taken, so the update was not applied. Wait for it to finish, then run the update again."
  elif [[ "$status" != 0 ]]; then
    update_backup_refused backup-failure "$status" "The update's backup could not be taken (backup.sh exit status ${status}), so the update was not applied. Fix the cause above, then run the update again."
  fi
  update_backup_tail_into "${work}/out"
  text="$backup_tail_text"
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" != "Orbit backup created: "* ]] || path="${line#Orbit backup created: }"
  done <<<"$text"
  # The file it names must be a new orbit-*.tar directly in the folder this
  # run gave it (physical paths compared), and a regular file.
  name="${path##*/}"
  if [[ "$path" == /* && "$path" != *[[:cntrl:]]* && "$name" == orbit-*.tar ]]; then
    # Each folder's physical path, from a held bash (not a subshell).
    # shellcheck disable=SC2016 # the inner bash expands its own "$1"
    if held_capture_line 0 bash -c 'cd -P -- "$1" && pwd -P' folder "${path%/*}/" 2>/dev/null; then
      path_folder="$held_out"
    fi
    # shellcheck disable=SC2016 # the inner bash expands its own "$1"
    if held_capture_line 0 bash -c 'cd -P -- "$1" && pwd -P' folder "$update_backup_dir" 2>/dev/null; then
      backup_folder="$held_out"
    fi
  fi
  if [[ -z "$path_folder" || "$path_folder" != "$backup_folder" || -n "${backups_before["$name"]:-}" ]] ||
    ! is_regular_non_symlink_file "$path"; then
    printf -v quoted '%q' "$update_backup_dir"
    update_backup_refused backup-failure 1 "backup.sh did not name a new backup file in ${quoted}, so the update was not applied. Run the update again; if this repeats, run bash scripts/backup.sh yourself to see why."
  fi

  status=0
  printf -v quoted '%q' "$path"
  held_run 0 env "${backup_env[@]}" bash scripts/backup.sh --verify "$path" >"${work}/verify-out" 2>"${work}/err" || status=$?
  if [[ "$status" == 75 ]]; then
    update_backup_refused backup-unverified 75 "Another backup or restore is running in this folder; the update's backup ${quoted} could not be checked, so the update was not applied. Wait for it to finish, then run the update again."
  elif [[ "$status" != 0 ]]; then
    update_backup_refused backup-unverified "$status" "The update's backup ${quoted} did not pass its check (backup.sh --verify exit status ${status}), so the update was not applied. Fix the cause above, then run the update again."
  fi

  update_backup_path="$path"
}

# update_apply_changed_nothing: decision 5. An apply run that failed or was
# cancelled, leaving no files copy and no staging directory, changed nothing
# here: the record goes and the backup is kept; the exit names it.
update_apply_changed_nothing() {
  local saved_options
  local -a staging=()
  [[ -n "$update_record" && "$update_apply_started" == 1 ]] || return 0
  [[ ! -e "${update_record_dir}/files" && ! -L "${update_record_dir}/files" ]] || return 0
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  staging=(.orbit-install-staging*)
  eval "$saved_options"
  ((${#staging[@]} == 0)) || return 0
  update_remove_record || return 0
  update_changed_nothing=1
}

# finish_update_record: a healthy update. The record and the files copy go;
# the backup stays. One that cannot be removed is named, and does not fail a
# finished update.
finish_update_record() {
  [[ -n "$update_record" ]] || return 0
  if rm -rf -- "${update_record_dir:?}/files" && rm -f -- "$update_record"; then
    update_record=""
    update_record_state=""
    update_release_record_dir
    return 0
  fi
  printf "Orbit installer: the update finished, but its record or its copy of the previous files could not be removed from %s; remove them yourself.\n" "$(printf '%q' "$update_record_dir")" >&2 || true
  return 0
}

# update_record_at_exit: from the exit trap. A record whose apply run never
# started goes (nothing was changed); one an apply run may have acted on
# stays for the next run. When the update changed nothing after its backup,
# the last stderr line names the backup.
update_record_at_exit() {
  if [[ -n "$update_backup_work_dir" ]]; then
    rm -rf -- "$update_backup_work_dir" || true
    update_backup_work_dir=""
  fi
  # A rolling-back record is never removed here (#1987 decision 8), nor an
  # earlier run's record this run took over to resume (#1988).
  if [[ "$update_record_state" == rolling-back ]] || [[ "$update_resume_taken" == 1 && -n "$update_record" ]]; then
    :
  elif [[ -n "$update_record" && "$update_apply_started" != 1 ]]; then
    if update_remove_record && [[ -n "$update_backup_path" ]]; then update_changed_nothing=1; fi
  elif [[ -z "$update_record" ]]; then
    update_release_record_dir
  fi
  if [[ "$update_changed_nothing" == 1 && -n "$update_backup_path" ]]; then
    printf 'Orbit installer: the update changed nothing. The backup it took first is %s.\n' "$(printf '%q' "$update_backup_path")" >&2 || true
  fi
}

# --- the forward run (#2028 section 4) -----------------------------------------
#
# Roll-forward recovery from a verified source, with a write-ahead step
# record: in a no-way-back state, with consent, X is installed fresh over
# what the earlier update left. It only renames and rewrites: nothing is
# deleted, no backup is restored or removed, and Orbit is not started from
# the stop step to the start step. Each step writes its step= first and can
# be run again; a run of the same build carries a stopped one on.

# update_forward_records: the dead forward records here. One the same build
# wrote, at a step it can carry on from, is handed to update_classify;
# any other is the no-way-back state record-unusable.
update_forward_records() {
  local path found="" count=0
  for path in ${update_others_seen[@]+"${update_others_seen[@]}"}; do
    update_parse_record "$path" && [[ "${ur[state]:-}" == forward ]] || continue
    count=$((count + 1))
    found="$path"
  done
  ((count > 0)) || return 0
  if ((count == 1)) && update_parse_record "$found" && update_forward_record_usable; then
    if [[ "$update_classifying" == 1 ]]; then
      printf 'carry%s%s' $'\x1f' "$found" >&"$update_classify_fd"
      exit 0
    fi
    update_refuse_repair "$update_does_not_match_text"
  fi
  update_no_way_back record-unusable ""
}

# update_forward_record_usable: the forward record in ur names one of the
# steps, this run's image and a version, and from its start step on a
# backup that is there.
update_forward_record_usable() {
  local step="${ur[step]:-}"
  [[ -n "$step" && " ${update_forward_steps} " == *" ${step} "* ]] || return 1
  [[ "${ur[to-image]:-}" == "$resolved_reference" && "${ur[to-version]:-}" =~ $semver_pattern ]] || return 1
  [[ "$step" != start ]] || { [[ "${ur[backup]:-}" == /* ]] && is_regular_non_symlink_file "${ur[backup]}"; }
}

# update_classify: the full reading of the earlier records, in a subshell
# that changes nothing (as a plan-only run reads), into
# update_forward_state: nwb (update_forward_fields: code, marker reason,
# phrase, records), carry (update_forward_carry_record), none (with
# update_forward_clean=1 when no unfinished update stands at all), or refused
# (the reading refuses for another reason). A reading that needs a backup's
# SHA-256 ends with its path instead: this shell reads the backup, keeps the
# answer (update_backup_sum), and the folder is read again. After three, for
# a file that keeps changing, one still wanted is not known.
update_classify() {
  local tries
  for ((tries = 0; tries < 3; tries++)); do
    update_classify_once
    [[ "$update_forward_state" == hash ]] || return 0
    update_backup_sum "$update_classify_hash" || true
  done
  update_sum_no_more=1
  update_classify_once
  update_sum_no_more=0
}

update_classify_once() {
  local out="" status=0
  local -a parts=()
  update_forward_state=none update_forward_carry_record="" update_forward_fields=() update_forward_clean=0
  out="$(
    trap - EXIT INT TERM HUP
    exec {update_classify_fd}>&1 >/dev/null 2>&1
    update_classifying=1
    plan_only=1
    update_read_earlier_records
    # #1990: `none` with `clean` when no unfinished update stands at all (no
    # record, no staging entry, no guard, and no staged copy or dated folder's
    # leftovers, update_no_record_signs); a put-back says `none` alone.
    update_read_staging
    if ((${#update_others_seen[@]} == 0 && staging_count == 0)) &&
      [[ ! -e "${target_dir}/${update_guard_name}" && ! -L "${target_dir}/${update_guard_name}" ]] &&
      ! update_no_record_signs; then
      printf 'none\x1fclean' >&"$update_classify_fd"
    else
      printf 'none' >&"$update_classify_fd"
    fi
  )" || status=$?
  if ((status != 0)); then
    update_forward_state=refused
    return 0
  fi
  IFS=$'\x1f' read -r -a parts <<<"$out" || true
  case "${parts[0]:-}" in
    nwb)
      update_forward_state=nwb
      update_forward_fields=("${parts[@]:1}")
      ;;
    carry)
      update_forward_state=carry
      update_forward_carry_record="${parts[1]:-}"
      ;;
    hash)
      update_forward_state="hash"
      update_classify_hash="${parts[1]:-}"
      ;;
    none) [[ "${parts[1]:-}" != clean ]] || update_forward_clean=1 ;;
  esac
  return 0
}

# update_forward_on_terminal: ruling S's test for a person at a terminal.
update_forward_on_terminal() {
  [[ "${ORBIT_CONFIGURE_PROMPTS:-}" != machine && -t 2 ]] && has_controlling_terminal
}

# update_forward_say_not_needed: the setting's line where no forward is
# needed, once, when an ordinary update goes on: due from the probe (or the
# forward run's own reading), said once the full reading has passed.
update_forward_say_not_needed() {
  [[ "${ORBIT_UPDATE_FORWARD:-}" == yes && "$update_forward_said_not_needed" != 1 ]] || return 0
  update_forward_said_not_needed=1
  printf 'Orbit installer: ORBIT_UPDATE_FORWARD=yes is set, but no unfinished update here needs it; this run is an ordinary update.\n' >&2 || true
}

# update_forward_consented: a run that may go on in a no-way-back state: a
# plan-only run, the setting, or a terminal to ask at.
update_forward_consented() {
  [[ "$plan_only" == 1 || "${ORBIT_UPDATE_FORWARD:-}" == yes ]] || update_forward_on_terminal
}

# update_forward_probe: before the pull. A forward run to carry on, or a
# no-way-back state a run may go on in, makes the run a forward one; any
# other run in a no-way-back state refuses here with F1.
update_forward_probe() {
  update_classify
  case "$update_forward_state" in
    carry) update_forward_pending=1 ;;
    nwb)
      update_forward_consented || update_refuse_forward "${update_forward_fields[@]}"
      update_forward_pending=1
      ;;
    none) update_forward_not_needed_due=1 ;;
  esac
  # A run the menu would choose for is an update here, and meets #2007's check.
  if [[ "$update_forward_pending" == 1 && -z "$requested_action" ]]; then requested_action=update; refuse_separate_backups_mount; fi
  return 0
}

# update_forward_project: the Compose project name, as the rollback reads
# it: the live .env-orbit, else a copy's (a files/ copy, then a staged
# one). None: false, nothing guessed.
update_forward_project() {
  local file saved_options
  local -a candidates=()
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  candidates=("$environment_file" "${target_dir}"/orbit-install-backups/*/files/.env-orbit "${target_dir}"/.env-orbit.orbit-rollback.*)
  eval "$saved_options"
  for file in "${candidates[@]}"; do
    is_regular_non_symlink_file "$file" || continue
    if read_environment_value_into COMPOSE_PROJECT_NAME "$file" 2>/dev/null &&
      [[ "$environment_value" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
      compose_project_name="$environment_value"
      return 0
    fi
  done
  return 1
}

# update_forward_refuse_secrets <words>: F6, nothing touched.
update_forward_refuse_secrets() {
  rollback_recovery_command=""
  update_refuse_earlier retry "an earlier update in this folder did not finish, and ${1}, so nothing was touched. Orbit's keys cannot be chosen for you: put the right one in place from your recovery bundle, move the other out of this folder, then run the update again."
}

# update_forward_checks: section 4's checks before anything changes; each
# refusal changes nothing.
update_forward_checks() {
  local root="${target_dir}/orbit-install-backups" secrets="${target_dir}/.orbit-secrets" path dir saved_options
  local copy quoted quoted_copy version oldest="" live="" command="" journal_folder="" quoted_dir in_hand other_volume="" status=0
  local -a records=() entries=() copies=() versions=() backup_folders=()
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  records=("$root"/*/update-record)
  entries=("${secrets}".orbit-rollback.*)
  eval "$saved_options"
  update_forward_no_live_record
  # The folders of the records' backups, the newest first, and the database
  # volume: the one named by the record that led here (the newest that names
  # one, of several), else by the newest other record that names one. A state
  # read from a rollback's signs, or from records it cannot use, names none:
  # every record of an unfinished update then counts as one that led here.
  update_forward_volume=""
  in_hand=$'\x1f'"${update_forward_carry_record}"$'\x1f'
  for path in ${update_forward_fields[@]+"${update_forward_fields[@]:3}"}; do in_hand+="${path}"$'\x1f'; done
  for path in ${records[@]+"${records[@]}"}; do
    update_parse_record "$path" || continue
    if [[ "${ur[backup]:-}" == /?*/* && "${ur[backup]}" != *[[:cntrl:]]* ]]; then
      backup_folders=("${ur[backup]%/*}" ${backup_folders[@]+"${backup_folders[@]}"})
    fi
    [[ "${ur[database-volume]:-}" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || continue
    if [[ "$in_hand" == *$'\x1f'"${path}"$'\x1f'* ]] ||
      [[ "$in_hand" == $'\x1f\x1f' && "${ur[state]:-}" =~ ^(forward|backed-up|committed|started|rolling-back)$ ]]; then
      update_forward_volume="${ur[database-volume]}"
    else
      other_volume="${ur[database-volume]}"
    fi
  done
  # No restore unfinished: the restore's own command, as ruling S gives it.
  # Its journal is looked for in this run's backup folder, then in the
  # records'.
  for dir in "$update_backup_dir" ${backup_folders[@]+"${backup_folders[@]}"}; do
    if [[ -e "${dir}/.orbit-restore/restore.journal" || -L "${dir}/.orbit-restore/restore.journal" ]] &&
      ! update_journal_is_another_installs "${dir}/.orbit-restore/restore.journal"; then
      journal_folder="$dir"
      break
    fi
  done
  if [[ -n "$journal_folder" || -e .orbit-restore-pending || -L .orbit-restore-pending ]]; then
    # The marker alone: the folder of the record's backup, else this run's
    # (as update_finish_rollback); of several records, the newest's.
    [[ -n "$journal_folder" ]] || journal_folder="${backup_folders[0]:-$update_backup_dir}"
    command="bash scripts/restore.sh --recover"
    if [[ "$journal_folder" != "${target_dir}/backups" ]]; then
      printf -v quoted_dir '%q' "$journal_folder"
      command="ORBIT_BACKUP_DIR=${quoted_dir} ${command}"
    fi
    rollback_recovery_command="$command"
    update_refuse_earlier repair "an earlier update in this folder did not finish, and a restore of Orbit's data here did not finish either, so nothing was touched. Keep Orbit stopped and run the command below from this folder (or ${command%--recover}--finish if Orbit is running the restored data), then run the update again.
Orbit installer:   ${command}"
  fi
  # Another record's counts only while it exists: one long gone does not
  # refuse the run. One that cannot be looked up is refused below.
  if [[ -z "$update_forward_volume" && -n "$other_volume" ]]; then
    update_volume_stands "$other_volume" || status=$?
    ((status == 1)) || update_forward_volume="$other_volume"
  fi
  # #2028: Compose would make a missing volume, and Orbit start empty.
  if [[ -n "$update_forward_volume" ]] && ! update_volume_stands "$update_forward_volume"; then
    rollback_recovery_command=""
    update_refuse_earlier retry "Orbit's database volume, ${update_forward_volume}, is missing or could not be checked, so the update did not go forward: it would start ${update_forward_version} with an empty database. Nothing was changed. Check that Docker is running, then run the update again. If the volume has been deleted, do not go forward: a backup taken before the update holds your data; keep it and see \"Restore\" in docs/upgrades-and-backups.md."
  fi
  # .env-orbit, and .orbit-secrets with its staged copies.
  if ! is_regular_non_symlink_file "$environment_file"; then
    rollback_recovery_command=""
    update_refuse_earlier retry "an earlier update in this folder did not finish, and .env-orbit is not a regular file, so nothing was touched. Put Orbit's .env-orbit back from your recovery bundle, then run the update again."
  fi
  for copy in ${entries[@]+"${entries[@]}"}; do
    [[ ! "$copy" =~ \.orbit-rollback\.[0-9]+$ ]] || copies+=("$copy")
  done
  update_forward_secrets_copy=""
  printf -v quoted '%q' "$secrets"
  if [[ -e "$secrets" || -L "$secrets" ]]; then
    for copy in ${copies[@]+"${copies[@]}"}; do
      if ! diff -r -- "$secrets" "$copy" >/dev/null 2>&1; then
        printf -v quoted_copy '%q' "$copy"
        update_forward_refuse_secrets "${quoted} and its copy ${quoted_copy} differ"
      fi
    done
  else
    ((${#copies[@]} == 1)) || update_forward_refuse_secrets "${quoted} is missing"
    update_forward_secrets_copy="${copies[0]}"
  fi
  # X is not older than any version the folder names, and the update path
  # passes for the oldest of them.
  if read_environment_value_into ORBIT_CONFIG_APPLIED_VERSION 2>/dev/null; then
    live="$environment_value"
    versions+=("$live")
  fi
  for path in ${records[@]+"${records[@]}"}; do
    if update_parse_record "$path"; then versions+=("${ur[to-version]:-}"); fi
    if read_environment_value_into ORBIT_CONFIG_APPLIED_VERSION "${path%/update-record}/files/.env-orbit" 2>/dev/null; then
      versions+=("$environment_value")
    fi
  done
  for version in ${versions[@]+"${versions[@]}"}; do
    [[ "$version" =~ $semver_pattern ]] || continue
    if [[ "$version" != "$update_forward_version" &&
      "$(printf '%s\n%s\n' "$version" "$update_forward_version" | sort -V | tail -n1)" == "$version" ]]; then
      rollback_recovery_command=""
      update_refuse_earlier abort "an earlier update in this folder did not finish, and the folder names ${version//[[:cntrl:]]/}, which is newer than ${update_forward_version}, so nothing was touched. The installer does not install an older version over a newer one."
    fi
    if [[ -z "$oldest" || "$(printf '%s\n%s\n' "$version" "$oldest" | sort -V | head -n1)" == "$version" ]]; then
      oldest="$version"
    fi
  done
  if [[ -n "$oldest" && "$oldest" != "$live" ]]; then check_update_path "$release_manifest_path" "$oldest"; fi
  return 0
}

# update_forward_no_live_record: no dated folder's record is live (another
# run's); otherwise the running-update refusal, the deploy lock let go.
update_forward_no_live_record() {
  local path dir saved_options
  local -a records=()
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  records=("${target_dir}"/orbit-install-backups/*/update-record)
  eval "$saved_options"
  for path in ${records[@]+"${records[@]}"}; do
    dir="${path%/update-record}"
    [[ -d "$dir" && ! -L "$dir" ]] || continue
    if update_parse_record "$path" && update_record_is_live; then
      deploy_lock_release || true
      update_refuse_running "${ur[pid]:-}"
    fi
  done
}

# update_forward_screen <phrase>: F2.
update_forward_screen() {
  local aside
  printf -v aside '%q' "${target_dir}/orbit-install-backups/${run_stamp}/set-aside"
  printf 'Orbit installer: an earlier update in this folder did not finish, and %s. It can be neither carried on nor undone.\n' "$1" >&2 || true
  printf 'Orbit installer: this run installs %s fresh: it stops Orbit, moves what the earlier update left into %s, writes every release file again, backs up your data as it stands, then starts Orbit.\n' "$update_forward_version" "$aside" >&2 || true
  printf 'Orbit installer: the previous version cannot be put back, by this run or a later one. If this run fails, Orbit stays stopped until the update is run again and finishes. No earlier backup is restored or removed.\n' >&2 || true
}

# update_forward_declined: F3. Nothing was changed.
update_forward_declined() {
  flush_pending_ui_events 2>/dev/null || true
  printf 'Orbit installer: nothing was changed. The unfinished update still stands; run the update again when you are ready.\n' >&2 || true
  exit 130
}

# update_forward_main: in place of the update's own reading, room check,
# plan run and backup when the probe found a forward run. The full reading
# classifies again first: with the state gone, it returns and the run is an
# ordinary update. Otherwise never returns.
update_forward_main() {
  local saved_phase="$installer_ui_phase" saved_component="$installer_ui_component" line mtime answer=""
  local terminal_fd="" saved_terminal="" rollback_room=no
  update_classify
  if [[ "$update_forward_state" != nwb && "$update_forward_state" != carry ]]; then
    update_forward_pending=0
    [[ "$update_forward_state" != none ]] || update_forward_not_needed_due=1
    [[ "$update_forward_db_down" != 1 ]] || refuse_update_database_down
    return 0
  fi
  [[ "$update_forward_state" != nwb ]] || update_forward_consented || update_refuse_forward "${update_forward_fields[@]}"
  update_forward_set_version
  update_forward_checks
  # #1990: what the person is shown and consents to, read again under the
  # deploy lock (update_forward_recheck).
  update_forward_reading
  update_forward_shown="$update_forward_reading_text"
  # Room and hard links, as any update, when the database answers;
  # otherwise in step 5.
  if [[ "$update_forward_db_down" != 1 ]]; then
    measure_update_sizes
    [[ "$update_sizes_state" != ok ]] || check_backup_room
  fi
  installer_ui_phase="$saved_phase"
  installer_ui_component="$saved_component"
  # The plan run: the engine is told it is a forward run (run_engine).
  run_engine plan
  if ! read_engine_outcome; then
    if [[ "$engine_status" == 130 ]]; then
      flush_pending_ui_events
      exit 130
    fi
    fail_with failure retry "The install engine's plan stopped without reporting a result (docker run exit status ${engine_status}); nothing was changed."
  fi
  case "${engine_outcome[status]}" in
    ok)
      [[ "${engine_outcome[plan]:-}" == 1 && "$engine_status" == 0 ]] ||
        fail_with failure retry "The install engine did not return a plan for this update (exit status ${engine_status}); nothing was changed."
      ;;
    failed)
      installer_ui_phase="${engine_outcome[phase]:-host}"
      installer_ui_component="${engine_outcome[component]:-host}"
      fail_with "${engine_outcome[reason]:-failure}" "${engine_outcome[action]:-retry}" \
        "${engine_outcome[message]:-The install engine failed.}"
      ;;
    stopped)
      flush_pending_ui_events
      [[ "$engine_status" =~ ^(1|2|130)$ ]] || engine_status=1
      exit "$engine_status"
      ;;
    *)
      fail_with failure retry "The install engine did not return a plan for this update; nothing was changed."
      ;;
  esac
  [[ "$update_forward_db_down" == 1 ]] || refuse_without_sizes
  ((${update_room_free:-0} < ${update_room_rollback_needs:-0})) || rollback_room=yes
  line="update plan folder=${engine_outcome[folder]} from=${engine_outcome[from-version]} from-digest=${engine_outcome[from-digest]}"
  line+=" to=${engine_outcome[to-version]} to-digest=${engine_outcome[to-digest]} backup-dir=${engine_outcome[backup-dir]}"
  line+=" needs=${update_room_needs:-} free=${update_room_free:-} rollback-room=${rollback_room} resume=no"
  plan_missing_config="${engine_outcome[missing-config]:-}"
  line+=" rollback-needs=${update_room_rollback_needs:-} missing-config=${plan_missing_config// /%20} forward=yes"
  if ! printf '%s\n' "$line"; then
    [[ "$plan_only" != 1 ]] || exit 1
  fi
  if [[ "$plan_only" == 1 ]]; then
    flush_pending_ui_events
    [[ "$update_forward_state" != carry ]] || exit 0
    # A plan-only run writes no marker.
    update_refuse_forward "${update_forward_fields[0]}" "" "${update_forward_fields[2]}"
  fi
  # The consent, once, after the plan run (section 2, "Decided here").
  if [[ "$update_forward_state" == carry ]]; then
    update_parse_record "$update_forward_carry_record" || true
    mtime="$(stat -c %Y -- "$update_forward_carry_record" 2>/dev/null)" || mtime=""
    update_format_time "$mtime"
    printf 'Orbit installer: Continuing the fresh install of %s that stopped on %s, at its %s step. The previous version cannot be put back.\n' \
      "$update_forward_version" "$update_time_text" "${ur[step]:-}" >&2 || true
  elif [[ "${ORBIT_UPDATE_FORWARD:-}" == yes ]]; then
    update_forward_screen "${update_forward_fields[2]}"
  elif update_forward_on_terminal && update_load_reader && { exec {terminal_fd}<>/dev/tty; } 2>/dev/null; then
    # As ruling S's question: out of canonical mode before the lines, so an
    # answer typed as soon as they show reaches the reader.
    saved_terminal="$(stty -g <&"$terminal_fd" 2>/dev/null)" || saved_terminal=""
    [[ -z "$saved_terminal" ]] || stty -echo -icanon min 1 time 0 <&"$terminal_fd" 2>/dev/null || true
    update_forward_screen "${update_forward_fields[2]}"
    answer="$(installer_ui_read_text "$terminal_fd" "Install ${update_forward_version} fresh, with no way back to the previous version? Only \"forward\" does; anything else changes nothing [forward/N]: " 16)" || answer=""
    [[ -z "$saved_terminal" ]] || stty "$saved_terminal" <&"$terminal_fd" 2>/dev/null || true
    exec {terminal_fd}>&-
    [[ "$answer" == forward ]] || update_forward_declined
  else
    update_refuse_forward "${update_forward_fields[@]}"
  fi
  update_forward_run
}

# update_forward_write <step>: the record says this step, before its action.
# The first step's record, written under the deploy lock before the steps
# (update_forward_run), stands for that step's own first write.
update_forward_write() {
  if [[ "$update_forward_prewritten" == 1 && "$1" == "$update_forward_step" ]]; then
    update_forward_prewritten=0
    return 0
  fi
  update_forward_prewritten=0
  update_forward_step="$1"
  update_write_record forward "$1" ||
    fail "its record could not be written in $(printf '%q' "$update_record_dir") at the ${1} step"
}

# update_forward_free <path>: the first of <path>, <path>.2 to <path>.9 that
# is not taken, into update_forward_free_name; false when none is free.
update_forward_free() {
  local suffix
  update_forward_free_name=""
  for suffix in "" .2 .3 .4 .5 .6 .7 .8 .9; do
    if [[ ! -e "${1}${suffix}" && ! -L "${1}${suffix}" ]]; then
      update_forward_free_name="${1}${suffix}"
      return 0
    fi
  done
  return 1
}

# update_forward_rename <from> <to>: a no-replace rename (mv -n -T), then
# checked: <from> gone and <to> the entry that was <from> (its device and
# inode, read without following a link). A name taken in between is never
# replaced: <from> stays and the step fails.
update_forward_rename() {
  local quoted id=""
  printf -v quoted '%q' "$1"
  if held_capture_line 0 stat -c '%d:%i' -- "$1" 2>/dev/null; then id="$held_out"; fi
  [[ -n "$id" ]] || fail "${quoted} could not be read before it was moved"
  held_or_plain mv -n -T -- "$1" "$2" || fail "${quoted} could not be moved to $(printf '%q' "$2")"
  [[ -e "$1" || -L "$1" ]] || update_forward_moved=1
  if [[ -e "$1" || -L "$1" ]] || ! held_capture_line 0 stat -c '%d:%i' -- "$2" 2>/dev/null || [[ "$held_out" != "$id" ]]; then
    fail "${quoted} was not moved to $(printf '%q' "$2")"
  fi
}

# update_forward_move <from> <to>: update_forward_rename to <to> or its next
# free suffix. Any failure stops the step.
update_forward_move() {
  local quoted
  printf -v quoted '%q' "$1"
  held_or_plain mkdir -p -- "${2%/*}" || fail "$(printf '%q' "${2%/*}") could not be made, so ${quoted} was not moved"
  update_forward_free "$2" || fail "no free name for ${quoted} under $(printf '%q' "${2%/*}") (${2##*/} to ${2##*/}.9 are taken)"
  update_forward_rename "$1" "$update_forward_free_name"
}

# Step 1, stop.
update_forward_stop_step() {
  update_forward_write stop
  rollback_compose "$compose_up_timeout_seconds" stop || fail "Orbit's containers could not be stopped"
}

# Step 2, guard: one that is not this run's goes into set-aside/, then the
# forward guard is made.
update_forward_guard_step() {
  local guard="${target_dir}/${update_guard_name}"
  update_forward_write guard
  update_forward_guard_due=1
  if [[ -e "$guard" || -L "$guard" ]] && ! update_guard_exact "$update_forward_guard_text"; then
    update_forward_move "$guard" "${update_forward_aside}/${update_guard_name}"
  fi
  update_guard_make "$update_forward_guard_text" || fail "the \"do not start\" guard could not be made"
}

# Step 3, set-aside, under the deploy lock, by rename only: the one staged
# .orbit-secrets copy into place first; every other staging entry and
# staged copy into this run's set-aside/ under its own relative path; each
# other dated folder's update files into that folder's own set-aside/,
# update-record last (#2021 C2). repair.sh's do_set_update_aside moves
# files, resume-files, update-refused, update-record in this order; this
# list adds the rollback's update-added and update-added.list. The two
# share no code.
update_forward_set_aside_step() {
  local root="${target_dir}/orbit-install-backups" name path other saved_options found
  local -a others=()
  update_forward_write set-aside
  deploy_lock_take || fail "the deploy lock could not be taken"
  if [[ -n "$update_forward_secrets_copy" && ! -e "${target_dir}/.orbit-secrets" && ! -L "${target_dir}/.orbit-secrets" ]]; then
    update_forward_rename "$update_forward_secrets_copy" "${target_dir}/.orbit-secrets"
  fi
  update_forward_aside_staging
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  others=("$root"/*/)
  eval "$saved_options"
  # The staged copies, found by update_rollback_signs's bounded search
  # (#1990 D1): an operator's own name elsewhere stays where it is.
  update_staged_search || fail "the install folder could not be searched for staged copies"
  found=""
  if ((${#update_staged_parents[@]} > 0)); then
    held_capture 0 find "${update_staged_parents[@]}" -mindepth 1 -maxdepth 1 -name '*.orbit-rollback.[0-9]*' -print 2>/dev/null ||
      fail "the install folder could not be searched for staged copies"
    found+="$(update_staged_filter "$held_out" siblings)"$'\n'
  fi
  if ((${#update_staged_folders[@]} > 0)); then
    held_capture 0 find "${update_staged_folders[@]}" -mindepth 1 -name '*.orbit-rollback.[0-9]*' -print 2>/dev/null ||
      fail "the install folder could not be searched for staged copies"
    found+="$(update_staged_filter "$held_out" inside)"
  fi
  while IFS= read -r path; do
    [[ -n "$path" ]] || continue
    [[ -e "$path" || -L "$path" ]] || continue
    update_forward_move "$path" "${update_forward_aside}/${path#"$target_dir"/}"
  done <<<"$found"
  for other in ${others[@]+"${others[@]}"}; do
    other="${other%/}"
    [[ "$other" != "$update_record_dir" && -d "$other" && ! -L "$other" ]] || continue
    for name in files resume-files update-added update-added.list update-refused update-record; do
      [[ -e "${other}/${name}" || -L "${other}/${name}" ]] || continue
      update_forward_move "${other}/${name}" "${other}/set-aside/${name}"
    done
  done
  deploy_lock_release
}

# update_forward_aside_staging: under the deploy lock, every staging entry
# but the guard into this run's set-aside/ under its own name.
update_forward_aside_staging() {
  local name saved_options
  local -a entries=()
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  entries=(.orbit-install-staging*)
  eval "$saved_options"
  for name in ${entries[@]+"${entries[@]}"}; do
    [[ "$name" != "$update_guard_name" ]] || continue
    update_forward_move "${target_dir}/${name}" "${update_forward_aside}/${name}"
  done
}

# Step 4, files: a staging folder an apply run killed in this step left goes
# into set-aside/ first, as step 3 moves them; then the engine's apply run;
# this run's files/ (what was there, perhaps a mix) then goes into set-aside/.
update_forward_files_step() {
  local files="${update_record_dir}/files"
  update_forward_write files
  deploy_lock_take || fail "the deploy lock could not be taken"
  update_forward_aside_staging
  deploy_lock_release
  if [[ -e "$files" || -L "$files" ]]; then update_forward_move "$files" "${update_forward_aside}/files"; fi
  run_engine apply
  read_engine_outcome || fail "the install engine stopped without reporting a result (exit status ${engine_status})"
  [[ "${engine_outcome[status]}" == ok && "$engine_status" == 0 ]] ||
    fail "the install engine did not write the release files (${engine_outcome[message]:-exit status ${engine_status}})"
  if [[ -e "$files" || -L "$files" ]]; then update_forward_move "$files" "${update_forward_aside}/files"; fi
}

# update_forward_need_volume: before each `up` of the forward run, which
# would make a missing volume: the one its checks found is still there.
update_forward_need_volume() {
  [[ -z "$update_forward_volume" ]] || update_volume_stands "$update_forward_volume" ||
    fail "Orbit's database volume, ${update_forward_volume}, is missing or could not be checked, and an empty one was not created"
}

# Step 5, backup: the database alone on X, the readiness and room checks if
# it was down when the run began, then backup.sh with Orbit kept stopped.
update_forward_backup_step() {
  update_forward_write backup
  update_forward_need_volume
  if ! rollback_compose "$compose_up_timeout_seconds" up -d --no-build --no-start --remove-orphans ||
    ! rollback_compose "$compose_up_timeout_seconds" start orbit-db || ! quiet_wait_database; then
    fail "Orbit's database could not be started on ${update_forward_version} to take the backup"
  fi
  if [[ "$update_forward_db_down" == 1 ]]; then
    update_forward_db_down=0
    check_update_readiness
    measure_update_sizes
    [[ -z "$held_signal_status" ]] || fail "the run was stopped"
    [[ "$update_sizes_state" != ok ]] || check_backup_room
    refuse_without_sizes
  fi
  # A backup this forward run took and recorded is not taken again.
  if [[ -n "$update_backup_path" ]] && is_regular_non_symlink_file "$update_backup_path"; then return 0; fi
  update_backup_path=""
  make_backup_dir
  update_add_backup_script
  is_regular_non_symlink_file scripts/backup.sh || fail "this folder's scripts/backup.sh is not a regular file"
  update_backup_keep_stopped=1
  update_backup_run
  update_backup_keep_stopped=0
  [[ -z "$update_backup_work_dir" ]] || held_or_plain rm -rf -- "$update_backup_work_dir" || true
  update_backup_work_dir=""
  update_forward_write backup
}

# Step 6, start: the forward guard goes (its exact text only), then every
# service, the database and the application's gate.
update_forward_start_step() {
  local guard="${target_dir}/${update_guard_name}"
  update_forward_write start
  # Carried on at this step, the guard may already be gone (a run stopped
  # after its removal); one that stands must be this run's.
  if [[ -e "$guard" || -L "$guard" ]]; then
    update_guard_exact "$update_forward_guard_text" || fail "the \"do not start\" guard is not the one this run made"
    update_guard_remove || fail "the \"do not start\" guard could not be removed"
  elif [[ "$update_forward_carried_from" != start ]]; then
    fail "the \"do not start\" guard is not the one this run made"
  fi
  update_forward_need_volume
  if ! rollback_compose "$compose_up_timeout_seconds" up -d --no-build --no-start --remove-orphans ||
    ! rollback_compose "$compose_up_timeout_seconds" start; then
    fail "Orbit could not be started"
  fi
  if read_environment_value_into DOCUMENT_SCAN_MODE 2>/dev/null && [[ "$environment_value" == disabled ]]; then
    rollback_compose 60 rm -s -f orbit-clamav || true
  fi
  quiet_wait_database || fail "Orbit's database did not answer after Orbit was started"
  update_app_gate "$resolved_reference" 0 || fail "${gate_message:-Orbit did not report ready}"
}

# update_forward_reading: the reading a forward run went on from, as one
# text, into update_forward_reading_text: the state, every field (code,
# marker reason, phrase, records), the carried record, whether .orbit-secrets
# stands and the staged copy the checks chose for it, and every record the
# reading finds (orbit-install-backups/*/update-record), so a dated folder
# renamed since stops the run too.
update_forward_reading() {
  local sep=$'\x1f' secrets=no field saved_options
  local -a records=()
  [[ ! -e "${target_dir}/.orbit-secrets" && ! -L "${target_dir}/.orbit-secrets" ]] || secrets=yes
  update_forward_reading_text="${update_forward_state}${sep}${update_forward_carry_record}${sep}${secrets}${sep}${update_forward_secrets_copy}"
  for field in ${update_forward_fields[@]+"${update_forward_fields[@]}"}; do update_forward_reading_text+="${sep}${field}"; done
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  records=("${target_dir}"/orbit-install-backups/*/update-record)
  eval "$saved_options"
  update_forward_reading_text+="${sep}records"
  for field in ${records[@]+"${records[@]}"}; do update_forward_reading_text+="${sep}${field}"; done
}

# update_forward_changed: the folder is not as it was consented to; the lock
# goes and the run stops, nothing changed.
update_forward_changed() {
  deploy_lock_release || true
  fail_with failure retry "The folder changed while this run waited for the deploy lock, so the fresh install did not start; nothing was changed. Run the update again."
}

# update_forward_recheck (#1990), under the deploy lock, before the first
# step: the folder is read again by the same reading that chose the forward
# run, and section 4's checks run again (in a subshell that says nothing and
# leaves the lock to this run). With no unfinished update left at all
# (another run finished it) the run says so and ends, exit 0. The consent
# covered the reading shown (update_forward_shown, taken once the checks
# passed, before the plan run and the question), so anything but that same
# reading stops the run (update_forward_changed). Changes nothing.
update_forward_recheck() {
  local copy checked_fd
  update_classify
  if [[ "$update_forward_state" == none ]]; then
    [[ "$update_forward_clean" == 1 ]] || update_forward_changed
    deploy_lock_release || true
    flush_pending_ui_events
    printf 'Orbit installer: another run has already finished this; nothing needs doing, and nothing was changed.\n' >&2 || true
    exit 0
  fi
  copy="$(
    trap - EXIT INT TERM HUP
    deploy_lock_held=0
    exec {checked_fd}>&1 >/dev/null 2>&1
    update_forward_checks
    printf '%s' "$update_forward_secrets_copy" >&"$checked_fd"
  )" || update_forward_changed
  update_forward_secrets_copy="$copy"
  update_forward_reading
  [[ "$update_forward_reading_text" == "$update_forward_shown" ]] || update_forward_changed
}

# update_forward_run: the steps, from the top or, carried on, from the one
# the record names; then done (F5). Never returns.
update_forward_run() {
  local saved_backup_dir="$backup_dir" dir step from=0 index quoted_aside quoted_backup
  local -a steps=()
  read -r -a steps <<<"$update_forward_steps"
  installer_ui_phase=backup
  installer_ui_component=backup
  # Under the deploy lock until the first step is recorded: no live record
  # stands (two runs that both answered at the question).
  deploy_lock_take || fail_with failure retry "The deploy lock could not be taken; nothing was changed."
  update_forward_no_live_record
  update_forward_recheck
  if [[ "$update_forward_state" == carry ]]; then
    update_parse_record "$update_forward_carry_record" || fail_with failure retry "The forward run's record could not be read again; nothing was changed."
    dir="${update_forward_carry_record%/update-record}"
    for index in "${!steps[@]}"; do [[ "${steps[index]}" != "${ur[step]:-}" ]] || from="$index"; done
    update_record_from_image="${ur[from-image]:-}"
    if [[ "${ur[backup]:-}" == /* ]] && is_regular_non_symlink_file "${ur[backup]}"; then update_backup_path="${ur[backup]}"; fi
    update_forward_carried_from="${steps[from]}"
  else
    backup_root="${target_dir}/orbit-install-backups"
    backup_dir=""
    prepare_backup_dir required
    dir="$backup_dir"
    backup_dir="$saved_backup_dir"
    update_record_from_image="$(read_environment_value ORBIT_IMAGE 2>/dev/null || true)"
  fi
  update_record_from_image="${update_record_from_image//[[:cntrl:]]/}"
  update_record_dir="$dir"
  update_record="${dir}/update-record"
  update_files_dir="orbit-install-backups/${dir##*/}/files"
  update_forward_aside="${dir}/set-aside"
  update_record_to_image="$resolved_reference"
  update_to_version="$update_forward_version"
  # Named in this run's record too, for a run that carries it on once the
  # records that named it are set aside.
  update_record_volume="$update_forward_volume" update_record_volume_known=0
  [[ -z "$update_forward_volume" ]] || update_record_volume_known=1
  # The record stays at the exit, whatever happens (update_record_at_exit).
  update_resume_taken=1
  hold_begin
  # Every Compose call and the backup's engine: a caller's own ORBIT_IMAGE
  # would win over .env-orbit. The run ends here, so nothing needs the old one.
  export ORBIT_IMAGE="$resolved_reference"
  update_forward_active=1
  update_forward_write "${steps[from]}"
  update_forward_prewritten=1
  deploy_lock_release
  # Read before any step, so a run carried on past step 1 has it too.
  update_forward_project || fail "Orbit's Compose project name could not be read from .env-orbit or a copy of it, so Orbit was not stopped"
  # Carried on past step 2: its guard is this run's to keep.
  for ((index = 0; index < from; index++)); do [[ "${steps[index]}" != guard ]] || update_forward_guard_due=1; done
  for ((index = from; index < ${#steps[@]}; index++)); do
    step="${steps[index]}"
    case "$step" in
      stop) update_forward_stop_step ;;
      guard) update_forward_guard_step ;;
      set-aside) update_forward_set_aside_step ;;
      files) update_forward_files_step ;;
      backup) update_forward_backup_step ;;
      start) update_forward_start_step ;;
    esac
    [[ -z "$held_signal_status" ]] || fail "the run was stopped"
  done
  # 7. done.
  update_forward_active=0
  update_forward_guard_due=0
  update_write_record healthy || true
  finish_update_record
  hold_end
  printf -v quoted_aside '%q' "$update_forward_aside"
  printf -v quoted_backup '%q' "$update_backup_path"
  flush_pending_ui_events 2>/dev/null || true
  printf 'update forward result=complete step=done backup=%s\n' "$(percent_encode "$update_backup_path")" || true
  printf 'Orbit installer: Orbit %s is running. The unfinished update is closed.\n' "$update_forward_version" >&2 || true
  printf 'Orbit installer: what it left was moved, not deleted, into %s. A backup of your data, taken before Orbit started, is %s. Earlier backups are where they were.\n' \
    "$quoted_aside" "$quoted_backup" >&2 || true
  exit 0
}

# update_forward_failed <message>: from fail(), a step of the forward run
# failed: Orbit stopped, the guard in place from step 2 on, the record
# kept, nothing rolled back; F4. #1990: the lines say only what is so: a stop
# that failed or was not reached, and a set-aside folder not yet made.
update_forward_failed() {
  local what="$1" backup="" note quoted_aside stopped="Orbit was not stopped." kept
  update_forward_active=0
  what="${what//[[:cntrl:]]/ }"
  what="${what%.}"
  if [[ -n "$compose_project_name" ]]; then
    stopped="Orbit is stopped and should stay stopped."
    rollback_compose "$compose_up_timeout_seconds" stop || stopped="Orbit may still be running: it could not be stopped."
  fi
  if [[ "$update_forward_guard_due" == 1 ]]; then update_guard_make "$update_forward_guard_text" || true; fi
  deploy_lock_release || true
  rollback_recovery_command=""
  emit_terminal_failure "${installer_ui_phase:-host}" "${installer_ui_component:-host}" failure retry
  [[ -z "$update_backup_path" ]] || backup="$(percent_encode "$update_backup_path")"
  printf 'update forward result=incomplete step=%s backup=%s\n' "$update_forward_step" "$backup" 2>/dev/null || true
  for note in ${installer_failure_notes[@]+"${installer_failure_notes[@]}"}; do
    printf 'Orbit installer: %s\n' "$note" >&2 || true
  done
  printf -v quoted_aside '%q' "$update_forward_aside"
  kept="Nothing was deleted; what the earlier update left is in ${quoted_aside}."
  case "$update_forward_step" in
    stop | guard | set-aside)
      if [[ -z "$(find "$update_forward_aside" -mindepth 1 -print -quit 2>/dev/null)" ]]; then
        kept="Nothing was deleted or moved."
        [[ "$update_forward_moved" != 1 && "$update_forward_carried_from" != set-aside ]] || kept="Nothing was deleted."
      fi
      ;;
  esac
  printf 'Orbit installer: installing %s fresh did not finish: %s.\n' "$update_forward_version" "$what" >&2 || true
  printf 'Orbit installer: %s %s\n' "$stopped" "$kept" >&2 || true
  printf 'Orbit installer: run the update again from this folder: it carries on from the step that failed.\n' >&2 || true
  exit "${held_signal_status:-1}"
}

# --- the update's health gate and rollback (#1987) ---------------------------
#
# Health-gated release with automatic rollback to the verified checkpoint
# (note 74182 on #1987). An update is kept once orbit-db and then orbit-app
# pass the gate (update_app_gate); until then, from the `committed` record
# on, a failure, a stop or any other early end puts the previous version
# back (update_roll_back): its files from the files copy, its containers,
# its data from the backup when the record reached `started`, then the same
# gate on the previous build. Every doubt stops the rollback with Orbit
# stopped and one command to run. The rollback is a held step.

# held_run <bound-seconds> <program> <argument>...
#
# One command of a held step (decision 9): `timeout` runs it in a process
# group of its own, entered with INT, TERM and HUP ignored and standard
# input closed, so neither a signal to the installer's whole group nor a
# Ctrl-C reaches it. A bound of 0 is none. The installer waits for it with
# `wait`, so each signal's trap runs as it arrives: signals still pending when
# a foreground command ends run in signal-number order, and the first one
# must be the status kept. In a command substitution the traps are reset, so
# that subshell only ignores the signals the installer itself records.
held_run() {
  local bound="$1" pid status
  shift
  ((BASH_SUBSHELL == 0)) || trap ':' INT TERM HUP
  ( trap '' INT TERM HUP; exec timeout --signal=TERM --kill-after=10s "${bound}s" "$@" ) </dev/null &
  pid=$!
  # A signal interrupts `wait` (status 128+n); the child may end before the
  # check, so its status is read once more after the loop.
  while kill -0 "$pid" 2>/dev/null; do
    wait "$pid" || true
  done
  status=0
  wait "$pid" || status=$?
  return "$status"
}

# bounded_head <seconds> <bytes> <file>: at most <bytes> of <file> into
# held_out, the read bounded in time too, so a FIFO put there cannot block
# the run; held in a held step.
bounded_head() {
  held_capture "$1" head -c "$2" -- "$3"
}

# held_or_plain <program> <argument>...: held_run with no bound in a held
# step, the command itself otherwise.
held_or_plain() {
  if [[ "$update_holding" == 1 ]]; then
    held_run 0 "$@"
  else
    "$@"
  fi
}

# held_capture <bound> <program> <argument>...: the command's standard
# output in held_out, byte for byte but for NUL bytes, and split at its NUL
# bytes in held_parts. In a held step it runs through held_run, and not in a
# command substitution: there the installer would be reading the output
# when a signal came, and signals still pending at its end run in
# signal-number order; here it waits for the command itself, so each one is
# recorded as it arrives. The output goes through a file in the record's
# private folder (held_capture_done removes it); with no record folder it
# comes through a pipe instead (held_capture_pipe). Outside a held step it
# is an ordinary command substitution, and held_parts has one part.
# <bound> is seconds; 0 is held_run's own limit, or none outside a hold.
held_capture() {
  local bound="$1" file status=0 chunk=""
  shift
  held_out=""
  held_parts=()
  if [[ "$update_holding" == 1 && ( -z "$update_record_dir" || ! -d "$update_record_dir" || -L "$update_record_dir" ) ]]; then
    held_capture_pipe "$bound" "$@"
    return $?
  fi
  if [[ "$update_holding" != 1 ]]; then
    if ((10#$bound > 0)); then
      held_out="$(timeout --signal=TERM --kill-after=1s "${bound}s" "$@" </dev/null; status=$?; printf x; exit "$status")" || status=$?
    else
      held_out="$("$@" </dev/null; status=$?; printf x; exit "$status")" || status=$?
    fi
    held_out="${held_out%x}"
    held_parts=("$held_out")
    return "$status"
  fi
  file="${update_record_dir}/.held-out.$$"
  held_run "$bound" "$@" >"$file" || status=$?
  while IFS= read -r -d '' chunk; do
    held_out+="$chunk"
    held_parts+=("$chunk")
  done <"$file" || true
  held_out+="$chunk"
  [[ -z "$chunk" ]] || held_parts+=("$chunk")
  return "$status"
}

# held_capture_pipe <bound> <program> <argument>...: held_capture's held
# step with no record folder. The command runs as held_run's does, its
# output read through a pipe by the read builtin, which runs each trap as
# its signal arrives (and then goes on reading), so the order is kept.
held_capture_pipe() {
  local bound="$1" fd pid status=0 chunk carry=""
  shift
  ((BASH_SUBSHELL == 0)) || trap ':' INT TERM HUP
  exec {fd}< <(trap '' INT TERM HUP; exec timeout --signal=TERM --kill-after=10s "${bound}s" "$@" </dev/null)
  pid=$!
  while :; do
    chunk=""
    if IFS= read -r -d '' -u "$fd" chunk; then
      held_out+="$carry$chunk"
      held_parts+=("$carry$chunk")
      carry=""
      continue
    fi
    status=$?
    carry+="$chunk"
    ((status > 128)) || break
  done
  exec {fd}<&-
  held_out+="$carry"
  [[ -z "$carry" ]] || held_parts+=("$carry")
  while kill -0 "$pid" 2>/dev/null; do
    wait "$pid" || true
  done
  status=0
  wait "$pid" || status=$?
  return "$status"
}

# held_capture_line <bound> <program> <argument>...: held_capture, then only
# its first line (as a command substitution's single-line result).
held_capture_line() {
  local status=0
  held_capture "$@" || status=$?
  held_out="${held_out%%$'\n'*}"
  return "$status"
}

# held_capture_done: the capture file goes.
held_capture_done() {
  [[ -n "$update_record_dir" ]] || return 0
  [[ -e "${update_record_dir}/.held-out.$$" ]] || return 0
  held_or_plain rm -f -- "${update_record_dir}/.held-out.$$" || true
}

# hold_begin / hold_end: while a step is held, INT, TERM and HUP only store
# their exit status; the first one stored is the run's.
held_signal() {
  [[ -n "$held_signal_status" ]] || held_signal_status="$1"
  # The backup's hash is not cut short part way through a change: it ends now.
  [[ -z "${update_hash_pid:-}" ]] || kill -TERM "$update_hash_pid" 2>/dev/null || true
}
hold_begin() {
  update_holding=1
  trap 'held_signal 130' INT; trap 'held_signal 143' TERM; trap 'held_signal 129' HUP
}
hold_end() {
  update_holding=0
  trap 'signal_exit 130' INT; trap 'signal_exit 143' TERM; trap 'signal_exit 129' HUP
}

# percent_encode <text>: as the plan line's values, every byte outside
# [A-Za-z0-9/._~-] as %XX.
percent_encode() {
  local LC_ALL=C text="$1" out="" char index
  for ((index = 0; index < ${#text}; index++)); do
    char="${text:index:1}"
    case "$char" in
      [A-Za-z0-9/._~-]) out+="$char" ;;
      *) printf -v char '%%%02X' "'$char"; out+="$char" ;;
    esac
  done
  printf '%s' "$out"
}

# now_microseconds: the clock in microseconds, into now_us (EPOCHREALTIME
# from bash 5; whole seconds on an older bash).
now_microseconds() {
  if [[ -n "${EPOCHREALTIME:-}" ]]; then
    now_us="${EPOCHREALTIME//[!0-9]/}"
    now_us=$((10#$now_us))
  else
    now_us=$((SECONDS * 1000000))
  fi
}

# gate_pause <microseconds>: the wait before the next poll. On an update a
# stop ends it (returns 1); in the rollback nothing does.
gate_pause() {
  local wait_us="$1" seconds
  ((wait_us > 0)) || return 0
  printf -v seconds '%d.%06d' "$((wait_us / 1000000))" "$((wait_us % 1000000))"
  if [[ "$update_holding" == 1 ]]; then
    held_run 0 sleep "$seconds" || true
  elif [[ "$rolling_forward" == 1 || "$optional_window" == 1 ]]; then
    run_interruptibly sleep "$seconds" || ! stopping || return 1
  else
    sleep "$seconds"
  fi
}

# gate_stopped: on an update, a stop ends the gate; the rollback's gate is
# held, so nothing ends it.
gate_stopped() {
  [[ "$update_holding" != 1 ]] && stopping
}

# update_app_gate <image> <events 1|0>
#
# Decisions 1 and 2: the image's ID is read once; then, one poll every
# ORBIT_INSTALLER_POLL_INTERVAL_SECONDS, a good answer is orbit-app
# running that image (its ID, read from the local Docker, equal to the
# target's), the probe passing, and its RestartCount the same as at the
# previous good answer of the run. Three in a row pass. The polls keep to
# their schedule (the n-th is due n intervals after the first), and one
# due within the bound is taken. A container that has exited, is dead or
# missing, has restarted three times since the wait began, or runs another
# image ends the wait at once. A value that cannot be read (a failed or
# empty read of the status, the image ID or the restart count, or a
# malformed image ID or count) is never a good answer, and does not end the
# wait either. Sets gate_reason and gate_message on a failure; on a
# stop it returns 1 with neither set.
update_app_gate() {
  local image="$1" loud="$2" target id status running restarts start good=0 good_restarts="" probed
  local interval_us=$((10#$readiness_poll_seconds * 1000000)) bound_us=$((10#$app_readiness_timeout_seconds * 1000000))
  local first slot=0 behind status_read restarts_read
  gate_reason="" gate_message=""
  if [[ "$update_holding" == 1 ]]; then
    target=""
    if held_capture_line 60 docker image inspect --format '{{.Id}}' "$image" 2>/dev/null; then target="$held_out"; fi
  else
    target="$(timeout --signal=TERM --kill-after=5s 60s docker image inspect --format '{{.Id}}' "$image" 2>/dev/null </dev/null)" || target=""
  fi
  target="${target%%$'\n'*}"
  if [[ ! "$target" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    gate_reason="application-startup"
    gate_message="Orbit's container is not running the build this update installs."
    return 1
  fi
  # The container is looked up again only when it cannot be read: a restart
  # keeps its ID, and every Docker call counts against the poll.
  start="" id=""
  if gate_container_id && inspect_field_into "$id" '{{.RestartCount}}'; then start="$field_value"; fi
  now_microseconds
  first="$now_us"
  while :; do
    ! gate_stopped || return 1
    status="" running="" restarts="" status_read=0 restarts_read=0
    # Docker always answers these for a container (a state name, an image
    # ID, a number), so an empty answer is an unreadable one.
    if [[ -n "$id" ]] && inspect_field_into "$id" '{{.State.Status}}' && [[ -n "$field_value" ]]; then
      status="$field_value" status_read=1
    elif gate_container_id && inspect_field_into "$id" '{{.State.Status}}' && [[ -n "$field_value" ]]; then
      status="$field_value" status_read=1
    fi
    if [[ -n "$id" ]]; then
      if inspect_field_into "$id" '{{.Image}}'; then running="$field_value"; fi
      if inspect_field_into "$id" '{{.RestartCount}}' && [[ "$field_value" =~ ^[0-9]{1,10}$ ]]; then
        restarts="$field_value" restarts_read=1
      fi
    elif [[ "$gate_lookup" == empty ]]; then
      status=missing
    fi
    ! gate_stopped || return 1
    case "$status" in
      exited | dead | missing)
        gate_reason="application-startup"
        gate_message="Orbit stopped before it was ready."
        return 1
        ;;
    esac
    # A malformed ID is unreadable (never a good answer), not another image.
    [[ "$running" =~ ^sha256:[0-9a-f]{64}$ ]] || running=""
    if [[ -n "$running" && "$running" != "$target" ]]; then
      gate_reason="application-startup"
      gate_message="Orbit's container is not running the build this update installs."
      return 1
    fi
    # The count at the start, when it could not be read then, is the first
    # one read.
    [[ ! "$restarts" =~ ^[0-9]{1,10}$ ]] || [[ "$start" =~ ^[0-9]{1,10}$ ]] || start="$restarts"
    if [[ "$restarts" =~ ^[0-9]{1,10}$ ]] && ((10#$restarts - 10#$start >= 3)); then
      gate_reason="application-startup"
      gate_message="Orbit stopped before it was ready."
      return 1
    fi
    probed=0
    if probe_application_health; then probed=1; fi
    ! gate_stopped || return 1
    # An unreadable status, image or restart count is not a good answer.
    if [[ "$probed" == 1 && "$status_read" == 1 && "$status" == running &&
      "$running" == "$target" && "$restarts_read" == 1 ]] &&
      { ((good == 0)) || [[ "$restarts" == "$good_restarts" ]]; }; then
      if ((good == 0)); then good_restarts="$restarts"; fi
      good=$((good + 1))
    else
      good=0
    fi
    if ((good >= 3)); then
      [[ "$loud" != 1 ]] || installer_ui_event application application healthy application-health health
      return 0
    fi
    [[ "$loud" != 1 ]] || installer_ui_event application application waiting application-health wait
    # The next poll's slot: the one after this, or the one now due when a
    # poll took longer than the interval.
    now_microseconds
    slot=$((slot + 1))
    behind=$(((now_us - first) / interval_us))
    ((behind <= slot)) || slot="$behind"
    if ((slot * interval_us > bound_us)); then
      gate_reason="health-timeout"
      gate_message="Orbit did not report ready within ${app_readiness_timeout_seconds} s."
      return 1
    fi
    gate_pause "$((first + slot * interval_us - now_us))" || return 1
  done
}

# gate_container_id: orbit-app's container, from `compose ps --all -q`, into
# id; gate_lookup says empty when Compose answered with none.
gate_container_id() {
  local found
  id="" gate_lookup=""
  if [[ "$update_holding" == 1 ]]; then
    held_capture_line 5 docker compose --project-name "$compose_project_name" --env-file "$environment_file" \
      ps --all -q orbit-app 2>/dev/null || return 1
    found="$held_out"
  else
    found="$(bounded_compose_probe ps --all -q orbit-app 2>/dev/null)" || return 1
  fi
  found="${found%%$'\n'*}"
  if [[ -z "$found" ]]; then
    gate_lookup=empty
    return 1
  fi
  [[ "$found" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]] || return 1
  id="$found"
}

# quiet_wait_database: the rollback's database wait (decision 6): the
# update's bound and poll, no events.
quiet_wait_database() {
  local deadline=$((SECONDS + 10#$readiness_timeout_seconds)) remaining pause
  while :; do
    if probe_database_health; then return 0; fi
    remaining=$((deadline - SECONDS))
    ((remaining > 0)) || return 1
    pause=$((10#$readiness_poll_seconds))
    ((pause <= remaining)) || pause="$remaining"
    held_run 0 sleep "$pause" || true
    ((SECONDS < deadline)) || return 1
  done
}

# update_mark_healthy: decision 1. The application passed: the rollback is
# disarmed, the record says healthy, then the files copy and the record go.
# Only then does the optional phase begin.
update_mark_healthy() {
  update_rollback_armed=0
  [[ -n "$update_record" ]] || return 0
  update_write_record healthy || true
  finish_update_record
}

# rollback_compose <bound-seconds> <compose argument>...: a held Compose call
# of the rollback; its output is not shown.
rollback_compose() {
  local bound="$1"
  shift
  held_run "$bound" docker compose --project-name "$compose_project_name" --env-file "$environment_file" "$@" >/dev/null 2>&1
}

# deploy_lock_take: decision 3. The engine's lock (src/lib/deploy-lock.ts),
# taken its way: a temporary file holding <pid>:<uuid> and a newline, mode
# 0600, hard-linked to .orbit-engine.lock, which fails while the name
# exists. A lock last changed more than 600 s ago is reclaimed: renamed to
# .orbit-engine.lock.stale-<pid> and removed, then one more try. A younger
# one is waited for, one try per poll, saying so once. The temporary file
# is made beside the lock, .orbit-engine.lock.XXXXXX in the folder (the
# lock's own filesystem, so the hard link works), never in a dated folder,
# where a run killed during the wait would leave it for good; its name is
# kept in deploy_lock_tmp until it is removed, so a run stopped during the
# wait (the exit's clean-up) leaves none behind.
deploy_lock_take() {
  local uuid="" tmp mtime now said=0 stale_name=".orbit-engine.lock.stale-$$"
  if [[ -r /proc/sys/kernel/random/uuid ]]; then
    IFS= read -r uuid </proc/sys/kernel/random/uuid || uuid=""
  fi
  if [[ ! "$uuid" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
    held_capture 0 od -An -tx1 -N16 /dev/urandom 2>/dev/null || held_out=""
    uuid="${held_out//[[:space:]]/}"
    [[ "$uuid" =~ ^[0-9a-f]{32}$ ]] || return 1
    uuid="${uuid:0:8}-${uuid:8:4}-4${uuid:13:3}-a${uuid:17:3}-${uuid:20:12}"
  fi
  deploy_lock_owner="$$:${uuid}"
  held_capture_line 0 mktemp "${deploy_lock_name}.XXXXXX" || return 1
  tmp="$held_out"
  [[ -n "$tmp" ]] || return 1
  deploy_lock_tmp="$tmp"
  if ! { printf '%s\n' "$deploy_lock_owner" >"$tmp" && held_or_plain chmod 600 -- "$tmp"; }; then
    deploy_lock_drop_tmp
    return 1
  fi
  while :; do
    if held_or_plain ln -T -- "$tmp" "$deploy_lock_name" 2>/dev/null; then
      deploy_lock_drop_tmp
      deploy_lock_held=1
      return 0
    fi
    # #1990 L7: a folder, or a link to one, is no run's lock, and no wait
    # clears it.
    if [[ -d "$deploy_lock_name" ]]; then
      deploy_lock_drop_tmp
      printf 'Orbit installer: the deploy lock %s is a folder, or a link to one, which Orbit never makes. Once no install or update is running, move it out of this folder, then run this again.\n' "$deploy_lock_name" >&2 || true
      return 1
    fi
    # The link failed with no lock there (no hard links, another
    # filesystem): waiting would never end, so the step fails.
    if [[ ! -e "$deploy_lock_name" && ! -L "$deploy_lock_name" ]]; then
      deploy_lock_drop_tmp
      return 1
    fi
    mtime=""
    if held_capture_line 0 stat -c %Y -- "$deploy_lock_name" 2>/dev/null; then mtime="$held_out"; fi
    printf -v now '%(%s)T' -1
    if [[ "$mtime" =~ ^[0-9]{1,12}$ ]] && ((now - 10#$mtime > deploy_lock_stale_seconds)) &&
      held_or_plain mv -- "$deploy_lock_name" "$stale_name" 2>/dev/null; then
      held_or_plain rm -f -- "$stale_name" || true
      if held_or_plain ln -T -- "$tmp" "$deploy_lock_name" 2>/dev/null; then
        deploy_lock_drop_tmp
        deploy_lock_held=1
        return 0
      fi
    fi
    if ((said == 0)); then
      said=1
      printf 'Orbit installer: waiting for another configuration change in this folder to finish.\n' >&2 || true
    fi
    held_run 0 sleep "$((10#$readiness_poll_seconds))" || true
  done
}

# deploy_lock_drop_tmp: the lock's temporary file, when deploy_lock_take
# still holds one, removed.
deploy_lock_drop_tmp() {
  [[ -n "$deploy_lock_tmp" ]] || return 0
  held_or_plain rm -f -- "$deploy_lock_tmp" || true
  deploy_lock_tmp=""
}

# deploy_lock_release: the lock goes only while it still holds this run's line.
deploy_lock_release() {
  local content
  [[ "$deploy_lock_held" == 1 ]] || return 0
  deploy_lock_held=0
  [[ -f "$deploy_lock_name" && ! -L "$deploy_lock_name" ]] || return 0
  bounded_head 5 128 "$deploy_lock_name" 2>/dev/null || return 0
  content="$held_out"
  [[ "$content" == "${deploy_lock_owner}"$'\n' ]] || return 0
  held_or_plain rm -f -- "$deploy_lock_name" || true
}

# rollback_file_entries <files-dir>: the files copy's entries, relative:
# every file below it, and .orbit-secrets as one entry.
rollback_file_entries() {
  local entry
  rollback_entries=()
  held_capture 0 find "$1" -mindepth 1 \( -path "$1/.orbit-secrets" -prune -printf '%P\0' \) \
    -o \( ! -type d -printf '%P\0' \) || return 1
  for entry in "${held_parts[@]}"; do
    [[ -n "$entry" && "$entry" != *[[:cntrl:]]* ]] || return 1
    rollback_entries+=("$entry")
  done
  ((${#rollback_entries[@]} > 0))
}

# rollback_added_paths: decision 4. Before the put-back: each path the new
# release's .orbit-files names that is a plain relative path inside the
# folder (not absolute, no `.` or `..` part, no control character).
#
# #1988 ruling S: the put-back replaces .orbit-files, so the list is saved
# first, as update-added.list in the record's folder (temporary file, then
# rename), before anything is switched; a files step run again reads the
# saved list when it is there. It goes with the record.
rollback_added_paths() {
  local line list count=0 source=.orbit-files saved="${update_record_dir}/update-added.list" tmp=""
  rollback_added=()
  if [[ -n "$update_record_dir" && ( -e "$saved" || -L "$saved" ) ]]; then
    is_regular_non_symlink_file "$saved" || return 1
    source="$saved"
  elif ! is_regular_non_symlink_file .orbit-files; then
    source=""
  fi
  if [[ -n "$source" ]]; then
    # At most 1 MiB and 10000 lines; a longer list fails the step before
    # anything is changed.
    bounded_head 10 1048577 "$source" 2>/dev/null || return 1
    list="$held_out"
    ((${#list} <= 1048576)) || return 1
    while IFS= read -r line || [[ -n "$line" ]]; do
      count=$((count + 1))
      ((count <= 10000)) || return 1
      [[ -n "$line" && "$line" != "#"* && "$line" != /* && "$line" != *[[:cntrl:]]* ]] || continue
      line="${line%/}"
      [[ -n "$line" && "/${line}/" != */../* && "/${line}/" != */./* && "/${line}/" != *//* ]] || continue
      rollback_added+=("$line")
    done <<<"$list"
  fi
  [[ "$source" != "$saved" && -n "$update_record_dir" ]] || return 0
  if held_capture_line 0 mktemp "${saved}.XXXXXX" && tmp="$held_out" && [[ -n "$tmp" ]] &&
    { ((${#rollback_added[@]} == 0)) || printf '%s\n' "${rollback_added[@]}"; } >"$tmp" &&
    held_or_plain chmod 600 -- "$tmp" && held_or_plain mv -f -- "$tmp" "$saved"; then
    return 0
  fi
  [[ -z "$tmp" ]] || held_or_plain rm -f -- "$tmp" || true
  return 1
}

# rollback_remove_staged: the staged copies of the files step go.
rollback_remove_staged() {
  local entry
  for entry in "${rollback_entries[@]}"; do
    [[ "${entry}.orbit-rollback.$$" != "${rollback_keep_staged:-}" ]] || continue
    if [[ -e "${entry}.orbit-rollback.$$" || -L "${entry}.orbit-rollback.$$" ]]; then
      held_or_plain rm -rf -- "${entry}.orbit-rollback.$$" || true
    fi
  done
}

# rollback_put_back_files <files-dir>: decision 3's stage then switch, under
# the deploy lock, then decision 4's moves. Sets rb_files_text when it fails.
rollback_put_back_files() {
  local files="$1" entry staged switched=0 changed=0 parent added="${update_record_dir}/update-added"
  rb_files_text="the new version's"
  rb_added_stuck=""
  rollback_deferred_added=""
  rollback_keep_staged=""
  rollback_entries=()
  rollback_added_paths || return 1
  rollback_file_entries "$files" || return 1
  deploy_lock_take || return 1
  # #1988 ruling S: staged copies a killed put-back left, under the pid the
  # record held before a finishing run took it over, go first.
  if [[ "$update_finish_old_pid" =~ ^[1-9][0-9]{0,9}$ && "$update_finish_old_pid" != "$$" ]]; then
    for entry in "${rollback_entries[@]}"; do
      staged="${entry}.orbit-rollback.${update_finish_old_pid}"
      [[ -e "$staged" || -L "$staged" ]] || continue
      if ! held_or_plain rm -rf -- "$staged"; then
        deploy_lock_release
        return 1
      fi
    done
  fi
  # Stage: a copy beside each destination, compared with its source.
  for entry in "${rollback_entries[@]}"; do
    staged="${entry}.orbit-rollback.$$"
    parent="${entry%/*}"
    if [[ "$parent" != "$entry" && ! -d "$parent" ]] && ! held_or_plain mkdir -p -- "$parent"; then
      rollback_remove_staged
      deploy_lock_release
      return 1
    fi
    if ! held_or_plain cp -a -- "${files}/${entry}" "$staged" ||
      if [[ -d "${files}/${entry}" ]]; then
        ! held_or_plain diff -r -q -- "${files}/${entry}" "$staged" >/dev/null 2>&1
      else
        ! held_or_plain cmp -s -- "${files}/${entry}" "$staged"
      fi; then
      rollback_remove_staged
      deploy_lock_release
      return 1
    fi
  done
  # Switch: each staged copy renamed over its destination; .orbit-secrets
  # replaced as a unit.
  for entry in "${rollback_entries[@]}"; do
    staged="${entry}.orbit-rollback.$$"
    if [[ -d "$staged" && ! -L "$staged" ]]; then
      # Once the live folder is being removed it has changed: if the switch
      # does not finish, the staged copy is the only whole one and stays.
      if [[ -e "$entry" || -L "$entry" ]] && ! held_or_plain rm -rf -- "$entry"; then
        changed=1 rollback_keep_staged="$staged"
        break
      fi
      if ! held_or_plain mv -- "$staged" "$entry"; then
        changed=1 rollback_keep_staged="$staged"
        break
      fi
    else
      held_or_plain mv -f -- "$staged" "$entry" || break
    fi
    switched=$((switched + 1))
  done
  if ((switched < ${#rollback_entries[@]})); then
    ((switched == 0 && changed == 0)) || rb_files_text="partly put back"
    rollback_remove_staged
    deploy_lock_release
    return 1
  fi
  # The paths the update added are moved aside, not left and not deleted.
  for entry in "${rollback_added[@]}"; do
    [[ ! -e "${files}/${entry}" && ! -L "${files}/${entry}" ]] || continue
    [[ -e "$entry" || -L "$entry" ]] || continue
    # #1987 (audit O-S1): while the backup is still to be restored, a
    # scripts/restore.sh the update added stays; the data step runs it and
    # the rollback's messages name it. It is moved aside after the restore.
    if [[ "$entry" == scripts/restore.sh && "${rollback_keep_restore_script:-0}" == 1 ]]; then
      rollback_deferred_added="$entry"
      continue
    fi
    parent="${added}/${entry}"
    parent="${parent%/*}"
    # Decision C: every entry was switched, so the files are the previous
    # version's; the path that would not move is named, and the step stops.
    if ! held_or_plain mkdir -p -- "$parent" || ! held_or_plain mv -- "$entry" "${added}/${entry}"; then
      rb_added_stuck="$entry"
      rb_files_text="the previous version's, with files the update added still in place"
      deploy_lock_release
      return 1
    fi
  done
  deploy_lock_release
  return 0
}

# rollback_move_deferred_added: #1987 (audit O-S1). The added path the files
# step kept for the restore (rollback_deferred_added) is moved aside into the
# same update-added/ folder, under the deploy lock, once the restore has
# succeeded and the record is at `health`. Sets rb_added_stuck when it fails.
rollback_move_deferred_added() {
  local entry="${rollback_deferred_added:-}" added="${update_record_dir}/update-added" parent
  [[ -n "$entry" ]] || return 0
  [[ -e "$entry" || -L "$entry" ]] || return 0
  parent="${added}/${entry}"
  parent="${parent%/*}"
  if ! deploy_lock_take; then
    rb_added_stuck="$entry"
    return 1
  fi
  if ! held_or_plain mkdir -p -- "$parent" || ! held_or_plain mv -- "$entry" "${added}/${entry}"; then
    rb_added_stuck="$entry"
    deploy_lock_release
    return 1
  fi
  deploy_lock_release
  rollback_deferred_added=""
}

# rollback_restore_tail <file>: restore.sh's last non-empty stderr line,
# into rb_restore_line.
rollback_restore_tail() {
  local line last="" text
  update_backup_tail_into "$1"
  text="$backup_tail_text"
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line//[[:cntrl:]]/}"
    [[ -z "$line" ]] || last="$line"
  done <<<"$text"
  rb_restore_line="${last:0:400}"
}

# rollback_stop_app: decision D. At steps 4 and 5 every service of the
# previous files but orbit-db is stopped, in one stop: the services as
# `compose config --services` lists them, plain names only, orbit-db taken
# out and orbit-app always in. A listing that cannot be read, or a stop
# that fails, leaves the containers unknown; so does a listing with no
# plain service name (decision J): orbit-app is still stopped, but the
# stack was not shown stopped.
rollback_stop_app() {
  local line listed=0
  local -a names=(orbit-app)
  if held_capture 60 docker compose --project-name "$compose_project_name" --env-file "$environment_file" \
    config --services 2>/dev/null; then
    while IFS= read -r line; do
      [[ "$line" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || continue
      listed=1
      [[ "$line" != orbit-db && "$line" != orbit-app ]] || continue
      names+=("$line")
    done <<<"$held_out"
    if rollback_compose "$compose_up_timeout_seconds" stop "${names[@]}" && ((listed)); then
      rb_containers_text="stopped, except the database"
      return 0
    fi
  fi
  rb_containers=unknown
  rb_containers_text="may still be running"
}

# rollback_check_images: decision E. The image: line of each service in the
# put-back files' plain `compose config`, each looked up with `docker image
# inspect`. A listing that fails, gives no image or a line that is not a
# plain reference cannot be read; the first missing image is named, with
# `docker pull <image>` as the command for a digest reference.
rollback_check_images() {
  local line image seen=" " what="$rb_what_failed"
  local -a images=()
  rb_what_failed="the images the previous version needs could not be listed"
  held_capture 60 docker compose --project-name "$compose_project_name" --env-file "$environment_file" \
    config 2>/dev/null || return 1
  while IFS= read -r line; do
    [[ "$line" =~ ^[[:space:]]+image:[[:space:]]*(.*)$ ]] || continue
    image="${BASH_REMATCH[1]%"${BASH_REMATCH[1]##*[![:space:]]}"}"
    [[ "$image" =~ ^\"(.*)\"$ || "$image" =~ ^\'(.*)\'$ ]] && image="${BASH_REMATCH[1]}"
    [[ "$image" =~ ^[A-Za-z0-9][A-Za-z0-9._/:@-]*$ ]] || return 1
    [[ "$seen" != *" ${image} "* ]] || continue
    seen+="${image} "
    images+=("$image")
  done <<<"$held_out"
  ((${#images[@]} > 0)) || return 1
  for image in "${images[@]}"; do
    held_run 60 docker image inspect --format '{{.Id}}' "$image" >/dev/null 2>&1 && continue
    rb_what_failed="an image the previous version needs, ${image}, is no longer on this machine"
    [[ "$image" != *@sha256:* ]] || printf -v rb_command 'docker pull %q' "$image"
    return 1
  done
  rb_what_failed="$what"
}

# rollback_stop_all: at the checks and steps 1 to 3 everything is stopped.
rollback_stop_all() {
  rollback_compose "$compose_up_timeout_seconds" stop && return 0
  rb_containers=unknown
  rb_containers_text="may still be running"
}

# update_settle_record_volume (#2020 O-F3): the record's database-volume
# names the volume last seen. This run's engine's name (its latest outcome,
# else its plan run's) replaces it; an empty report never erases a known one.
update_settle_record_volume() {
  if [[ -n "${engine_outcome[database-volume]:-}" ]]; then
    update_record_volume="${engine_outcome[database-volume]}"
  elif [[ -n "$update_plan_volume" ]]; then
    update_record_volume="$update_plan_volume"
  fi
  update_record_volume_known=1
}

# update_roll_back: decisions 3 to 8, each step recorded before it is
# taken. Sets the rb_* results; returns 0 when the previous version passed
# its gate.
#
# #1988: a finishing run (ruling S) runs it again from the first step with
# the record's reached; at step=health the earlier run's restore succeeded,
# so the data step is not taken again. Ruling T: while the backup is still
# to be restored, the "do not start" guard stands from after the stop until
# the restore has exited 0.
update_roll_back() {
  local reached="$update_record_state" files="${update_files_dir}" from_image="" project="" status=0 work="" quoted_backup quoted_dir volume restore=0
  local stop_step=stop files_step=files containers_step=containers guard_left
  [[ "$update_finishing" != 1 ]] || reached="$update_rollback_reached"
  # #1988 (#2020 O-F3): every rolling-back write names the volume step 3
  # checks, settled from what this run's engine saw and the record's.
  update_settle_record_volume
  printf -v quoted_backup '%q' "$update_backup_path"
  printf -v quoted_dir '%q' "$update_backup_dir"
  rb_result=incomplete rb_files=kept rb_containers=stopped rb_data=unchanged rb_not_ready=0
  rb_command="bash scripts/repair.sh --check" rb_restore_line="" rb_restore_failed=0 rb_room_note=0 rb_added_stuck=""
  rb_files_text="the new version's" rb_containers_text="stopped" rb_data_text="not restored; the backup is ${quoted_backup}"
  rb_what_failed="the copy of the previous files is missing or does not match the update's record"
  update_rollback_reached="$reached"
  if [[ "$reached" == started ]]; then
    if [[ "$update_finishing" == 1 && "$update_finish_step" == health ]]; then
      rb_data=restored
      rb_data_text="restored from ${quoted_backup}"
      # #1988 ruling S: `health` says the restore succeeded. The steps run
      # again before it keep that in the record, so a run killed in them
      # never leaves one that would restore the backup a second time.
      stop_step=health files_step=health containers_step=health
    else
      restore=1
    fi
  fi
  installer_ui_event rollback installer running rollback rollback 2>/dev/null || true

  # The checks, reads only (decision 5). Decision J: a project name the run
  # has not read (or read and refused) comes from files/.env-orbit, else
  # from the live .env-orbit; an update does not change it.
  [[ "$compose_project_name" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || compose_project_name=""
  if [[ -d "$files" && ! -L "$files" ]] && is_regular_non_symlink_file "${files}/.env-orbit"; then
    if read_environment_value_into ORBIT_IMAGE "${files}/.env-orbit" 2>/dev/null; then from_image="$environment_value"; fi
    [[ -z "$compose_project_name" ]] &&
      read_environment_value_into COMPOSE_PROJECT_NAME "${files}/.env-orbit" 2>/dev/null &&
      project="$environment_value" &&
      [[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]] && compose_project_name="$project"
  fi
  [[ -z "$compose_project_name" ]] &&
    read_environment_value_into COMPOSE_PROJECT_NAME 2>/dev/null &&
    project="$environment_value" &&
    [[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]] && compose_project_name="$project"
  if [[ -z "$from_image" || "$from_image" != "$update_record_from_image" || -z "$compose_project_name" ]]; then
    # Decision J: containers=stopped only after a stop that succeeded; with
    # no name the stop cannot be tried, and nothing is guessed.
    if [[ -n "$compose_project_name" ]]; then
      rollback_stop_all
    else
      rb_containers=unknown
      rb_containers_text="may still be running"
    fi
    return 1
  fi
  if ! held_run 60 docker image inspect --format '{{.Id}}' "$from_image" >/dev/null 2>&1; then
    rb_what_failed="the previous build's image is no longer on this machine"
    if [[ "$from_image" == *@sha256:* ]]; then
      printf -v rb_command 'docker pull %q' "$from_image"
    fi
    rollback_stop_all
    return 1
  fi

  # 1. stop
  rb_what_failed="Orbit's containers could not be stopped"
  # A step whose record cannot be written is not taken: here compose stop
  # did not run, so the containers are not known to be stopped.
  if ! update_write_record rolling-back "$stop_step"; then
    rb_containers=unknown
    rb_containers_text="may still be running"
    return 1
  fi
  if ! rollback_compose "$compose_up_timeout_seconds" stop; then
    rb_containers=unknown
    rb_containers_text="may still be running"
    return 1
  fi

  # 2. files
  rb_what_failed="the previous files could not be put back"
  # T: from here the Repair in the folder may be the previous release's,
  # which does not read the record; the guard holds its start back. If it
  # cannot be made, the files step is not taken.
  if ((restore == 1)); then update_guard_make || return 1; fi
  update_write_record rolling-back "$files_step" || return 1
  # #1987 (audit O-S1): undo in an order that keeps what the undo still
  # needs. By the record's step: with the backup still to restore, a
  # scripts/restore.sh the update added stays until the restore succeeded.
  rollback_keep_restore_script="$restore"
  if ! rollback_put_back_files "$files"; then
    if [[ -n "$rb_added_stuck" ]]; then
      rb_files=restored
      printf -v rb_what_failed 'a file the update added, %q, could not be moved out of the folder' "$rb_added_stuck"
    fi
    return 1
  fi
  rb_files=restored
  rb_files_text="the previous version's"

  # 3. containers, from the previous files and image
  rb_what_failed="the previous version's containers could not be created or its database did not start"
  export ORBIT_IMAGE="$from_image"
  update_write_record rolling-back "$containers_step" || return 1
  # Decision A: `up` creates a missing volume, so the database volume the
  # update attached to must still be there, by its exact name, first.
  # #1988 ruling S: the record's database-volume, settled at the start.
  volume="$update_record_volume"
  if [[ -n "$volume" ]]; then
    if ! update_volume_stands "$volume"; then
      rb_what_failed="Orbit's database volume, ${volume}, is missing or could not be checked, and an empty one was not created"
      rollback_stop_all
      return 1
    fi
  fi
  # Decision E: a rollback never pulls, so the images the previous files
  # need are checked first. They are the image: lines of plain `compose
  # config` (Compose v2.0/v2.1 have no `config --images`).
  rollback_check_images || { rollback_stop_all; return 1; }
  if ! rollback_compose "$compose_up_timeout_seconds" up -d --no-build --no-start --remove-orphans ||
    ! rollback_compose "$compose_up_timeout_seconds" start orbit-db || ! quiet_wait_database; then
    rollback_stop_all
    return 1
  fi

  # 4. data, only when the new build was started (and, in a finishing run,
  # its restore did not already succeed)
  if ((restore == 1)); then
    if ! update_write_record rolling-back data; then
      # The table's "data, never ran": the repair line (#1988 ruling S); the
      # update restores it when it runs again.
      rb_what_failed="the backup could not be restored"
      rollback_stop_app
      return 1
    fi
    local out=/dev/null err=/dev/null
    if held_capture_line 0 mktemp -d "${TMPDIR:-/tmp}/orbit-update-restore.XXXXXX" && work="$held_out" &&
      [[ -n "$work" ]] && held_or_plain chmod 700 -- "$work"; then
      out="${work}/out" err="${work}/err"
    else
      work=""
    fi
    held_run 0 env ORBIT_NONINTERACTIVE_RESTORE=true "ORBIT_BACKUP_DIR=${update_backup_dir}" \
      "ORBIT_RESTORE_HEALTH_SECONDS=${app_readiness_timeout_seconds}" \
      bash scripts/restore.sh --yes "$update_backup_path" >"$out" 2>"$err" || status=$?
    if ((status == 0)); then
      rb_data=restored
      rb_data_text="restored from ${quoted_backup}"
    else
      [[ -z "$work" ]] || rollback_restore_tail "${work}/err"
      [[ "${rollback_room:-}" != no ]] || rb_room_note=1
      # #2014: only another install's journal there is not this restore's.
      if [[ -e .orbit-restore-pending ]] || { [[ -e "${update_backup_dir}/.orbit-restore/restore.journal" ]] &&
        ! update_journal_is_another_installs "${update_backup_dir}/.orbit-restore/restore.journal"; }; then
        rb_data=interrupted
        rb_what_failed="the restore of the backup did not finish"
        rb_data_text="the restore of ${quoted_backup} was interrupted"
        if [[ "$update_backup_dir" == "${target_dir}/backups" ]]; then
          rb_command="bash scripts/restore.sh --recover"
        else
          rb_command="ORBIT_BACKUP_DIR=${quoted_dir} bash scripts/restore.sh --recover"
        fi
      else
        rb_what_failed="the backup could not be restored"
        # Not when restore.sh was locked out, nor with another install's
        # journal there: neither says anything about the backup.
        if ((status != 75)) && [[ ! -e "${update_backup_dir}/.orbit-restore/restore.journal" && ! -L "${update_backup_dir}/.orbit-restore/restore.journal" ]]; then
          rb_restore_failed=1
        fi
      fi
      [[ -z "$work" ]] || held_or_plain rm -rf -- "$work" || true
      rollback_stop_app
      return 1
    fi
    [[ -z "$work" ]] || held_or_plain rm -rf -- "$work" || true
  fi

  # 5. health: every service of the previous files, then the gate on the
  # previous build, with no database or application events.
  rb_what_failed="the previous version did not report ready within ${app_readiness_timeout_seconds} s"
  update_write_record rolling-back health || { rollback_stop_app; return 1; }
  # T: the data is the backup's now, so a start is safe: the guard goes
  # before Compose starts anything. One still there (a removal that stopped
  # part way) and the rollback stops here, the record kept at `health`, so
  # the next run removes it and finishes ("after completion there is none").
  if ((restore == 1)); then update_guard_remove || true; fi
  if [[ -e "${target_dir}/${update_guard_name}" || -L "${target_dir}/${update_guard_name}" ]]; then
    printf -v guard_left '%q' "${target_dir}/${update_guard_name}"
    rb_what_failed="the \"do not start\" guard, ${guard_left}, could not be removed"
    [[ -z "${update_guard_said:-}" ]] || installer_failure_notes+=("$update_guard_said")
    rollback_stop_app
    return 1
  fi
  # #1987 (audit O-S1): the restore succeeded and the record says `health`,
  # so the scripts/restore.sh the files step kept goes aside now. One that
  # will not move is named and the rollback stops at `health`; the next run
  # moves it in its files step without restoring again.
  if ! rollback_move_deferred_added; then
    rb_files_text="the previous version's, with files the update added still in place"
    printf -v rb_what_failed 'a file the update added, %q, could not be moved out of the folder' "$rb_added_stuck"
    rollback_stop_app
    return 1
  fi
  # #2050: the undo is complete from here. A start, a database or a gate
  # that fails is an ordinary failed start: the record is closed as for a
  # complete rollback, and the way out is Repair.
  if ! rollback_compose "$compose_up_timeout_seconds" start; then
    rb_what_failed="the previous version's containers could not be started"
    rollback_stop_app
    update_rollback_close_not_ready
    return 1
  fi
  if read_environment_value_into DOCUMENT_SCAN_MODE 2>/dev/null && [[ "$environment_value" == disabled ]]; then
    rollback_compose 60 rm -s -f orbit-clamav || true
  fi
  if ! quiet_wait_database; then
    rb_what_failed="the previous version's database did not answer after the start"
    rollback_stop_app
    update_rollback_close_not_ready
    return 1
  fi
  if ! update_app_gate "$from_image" 0; then
    case "$gate_message" in
      "Orbit stopped before it was ready.") rb_what_failed="the previous version stopped before it was ready" ;;
      "Orbit's container is not running the build this update installs.")
        rb_what_failed="the previous version's container is not running the previous build" ;;
    esac
    rollback_stop_app
    update_rollback_close_not_ready
    return 1
  fi

  update_rollback_close_record || true
  rb_result=complete
  rb_containers=previous
  installer_ui_event rollback installer completed rollback rollback 2>/dev/null || true
  return 0
}

# update_rollback_close_record [must]: the close of an undo that is
# complete: rolled-back, then the copy and the record go; the backup and
# update-added/ stay. With `must` (#2050), a rolled-back that cannot be
# written closes nothing and returns 1: the record stays rolling-back with
# its files copy, for the next run to finish. A record that is rolled-back
# but cannot be removed is a finished leftover the next run sets aside.
update_rollback_close_record() {
  if ! update_write_record rolled-back; then
    [[ "${1:-}" != must ]] || return 1
  fi
  held_or_plain rm -rf -- "${update_record_dir:?}/files" || true
  held_or_plain rm -f -- "${update_record_dir:?}/update-added.list" || true
  if held_or_plain rm -f -- "$update_record"; then
    update_record=""
    update_record_state=""
    update_release_record_dir
  fi
  return 0
}

# update_rollback_close_not_ready (#2050): the undo is complete but the
# previous version did not start. The record is closed as for a complete
# rollback, with no completed event; the containers stay as
# rollback_stop_app left them. Only a rolled-back that cannot be written
# keeps today's outcome (incomplete, the next run finishes it). Never fails.
update_rollback_close_not_ready() {
  local quoted_backup
  update_rollback_close_record must || return 0
  rb_result=not-ready
  rb_not_ready=1
  if [[ "$rb_data" == unchanged ]]; then
    printf -v quoted_backup '%q' "$update_backup_path"
    rb_data_text="not changed by the update; the backup is ${quoted_backup}"
  fi
  return 0
}

# update_rollback_report <phase> <component> <reason> <message>
#
# Decision 7: the `update rollback` line, the one command when there is one,
# the terminal event (the failing step's phase, component and reason), then
# stderr: Docker's words and the notes, and the lines for a complete or an
# incomplete rollback. Never fails.
update_rollback_report() {
  local action=retry encoded quoted_backup
  [[ "$installer_ui_loaded" == 1 ]] || flush_pending_ui_events 2>/dev/null || true
  encoded="$(percent_encode "$update_backup_path")"
  printf 'update rollback result=%s files=%s containers=%s data=%s backup=%s\n' \
    "$rb_result" "$rb_files" "$rb_containers" "$rb_data" "$encoded" 2>/dev/null || true
  rollback_recovery_command=""
  if [[ "$rb_result" != complete ]]; then
    action=repair
    rollback_recovery_command="$rb_command"
  fi
  emit_terminal_failure "$1" "$2" "$3" "$action"
  if [[ -n "$installer_failure_detail" ]]; then
    printf 'Orbit installer: Docker said: %s\n' "$installer_failure_detail" >&2 || true
  fi
  local note
  for note in "${installer_failure_notes[@]}"; do
    printf 'Orbit installer: %s\n' "$note" >&2 || true
  done
  [[ -z "$rb_restore_line" ]] || printf 'Orbit installer: %s\n' "$rb_restore_line" >&2 || true
  if [[ "$rb_room_note" == 1 ]]; then
    printf 'Orbit installer: the backup folder was short of room for a rollback when the update began.\n' >&2 || true
  fi
  # #1990: containers that could not be stopped or listed may still run.
  local running=running stopped="Orbit is stopped."
  [[ "$rb_containers" != unknown ]] || stopped="Orbit may still be running."
  # #1988 ruling S: a finishing run says what became of the earlier update.
  if [[ "${update_finishing:-0}" != 1 ]]; then
    printf 'Orbit installer: the update to %s failed: %s.\n' "$update_plan_to" "$4" >&2 || true
  elif [[ "$rb_not_ready" == 1 && "${update_putting_back:-0}" == 1 ]]; then
    printf 'Orbit installer: the update to %s that did not finish earlier has now been undone, but the previous version did not start.\n' "$update_plan_to" >&2 || true
  elif [[ "$rb_not_ready" == 1 ]]; then
    printf 'Orbit installer: the update to %s that failed earlier has now been undone, but the previous version did not start.\n' "$update_plan_to" >&2 || true
  elif [[ "$rb_result" == complete && "${update_putting_back:-0}" == 1 ]]; then
    printf 'Orbit installer: the update to %s that did not finish earlier has now been undone.\n' "$update_plan_to" >&2 || true
  elif [[ "$rb_result" == complete ]]; then
    printf 'Orbit installer: the update to %s that failed earlier has now been undone.\n' "$update_plan_to" >&2 || true
  else
    printf 'Orbit installer: the update to %s that failed earlier could not be undone this time either.\n' "$update_plan_to" >&2 || true
  fi
  if [[ "$rb_result" == complete ]]; then
    printf -v quoted_backup '%q' "$update_backup_path"
    if [[ "$rb_data" == restored ]]; then
      printf 'Orbit installer: the previous version, %s, is running again with your settings and data as they were before the update (data restored from %s).\n' "$update_plan_from" "$quoted_backup" >&2 || true
    else
      printf 'Orbit installer: the previous version, %s, is running again with your settings and data as they were before the update.\n' "$update_plan_from" >&2 || true
    fi
    # #1990 D3: a put-back's next step is the update it did not make.
    if [[ "${update_putting_back:-0}" == 1 ]]; then
      printf 'Orbit installer: run the update again to update to %s. Keep the lines above if you ask for help.\n' "$update_plan_to" >&2 || true
    else
      printf 'Orbit installer: nothing more to do now. Run the update again later; keep the lines above if you ask for help.\n' >&2 || true
    fi
  elif [[ "$rb_not_ready" == 1 ]]; then
    [[ "$rb_containers" != unknown ]] || running=ready
    printf -v quoted_backup '%q' "$update_backup_path"
    if [[ "$rb_data" == restored ]]; then
      printf 'Orbit installer: the previous version, %s, is back in this folder with your settings and data as they were before the update (data restored from %s), but it is not %s: %s.\n' "$update_plan_from" "$quoted_backup" "$running" "$rb_what_failed" >&2 || true
    else
      printf 'Orbit installer: the previous version, %s, is back in this folder with your settings and data as they were before the update, but it is not %s: %s.\n' "$update_plan_from" "$running" "$rb_what_failed" >&2 || true
    fi
    printf 'Orbit installer: %s Files: %s. Containers: %s. Data: %s.\n' "$stopped" "$rb_files_text" "$rb_containers_text" "$rb_data_text" >&2 || true
    printf 'Orbit installer: nothing is left for the update to finish. To see why Orbit is not starting, and to start it, run Repair in a terminal, from this folder:\n' >&2 || true
    printf 'Orbit installer:   %s\n' "$rb_command" >&2 || true
  else
    printf 'Orbit installer: the previous version, %s, could not be put back: %s.\n' "$update_plan_from" "$rb_what_failed" >&2 || true
    printf 'Orbit installer: %s Files: %s. Containers: %s. Data: %s.\n' "$stopped" "$rb_files_text" "$rb_containers_text" "$rb_data_text" >&2 || true
    printf 'Orbit installer: run this in a terminal, from this folder:\n' >&2 || true
    printf 'Orbit installer:   %s\n' "$rb_command" >&2 || true
    # #1988 ruling S: a record left rolling-back is finished by the update.
    if [[ "${update_record_state:-}" == rolling-back ]]; then
      printf 'Orbit installer: then run the update again from this folder: it finishes putting the previous version back before it does anything else.\n' >&2 || true
      # #2028: a backup that can never be restored has one way out, by hand.
      if [[ "$rb_restore_failed" == 1 ]]; then
        printf -v quoted_backup '%q' "$update_backup_path"
        printf 'Orbit installer: if the restore stops for the same reason every time and the backup cannot be used, the previous version cannot be put back. Then move the backup %s out of its folder, keep it, and run the update again: it will offer to install %s over this folder instead, and asks before it does.\n' "$quoted_backup" "$update_plan_to" >&2 || true
      fi
    fi
  fi
}

# update_fail_and_roll_back <reason> <phase> <component> <message>
#
# The update failed, stopped or ended early between committed and healthy:
# the rollback runs as a held step, then the lines. Sets update_exit_status:
# the signal's status when a signal started or arrived during the rollback,
# else 1. Returns; the caller exits.
update_fail_and_roll_back() {
  local reason="$1" phase="$2" component="$3" message="$4" stopped_with="$stop_status" own_status="${5:-1}"
  update_rollback_armed=0
  # #2034 (ruling U): a rollback undoes only its own change; going back to an
  # older backup is a point-in-time restore, done only on a confirmation that
  # names what is lost. A resumed run whose rollback would restore the
  # backup an earlier run took (the record reached `started`, as
  # update_roll_back reads it) settles the yes here, once, before anything
  # is held, stopped or written. A no leaves what a hard kill here leaves.
  if [[ "${update_resume:-0}" == 1 && "${update_finishing:-0}" != 1 && "${update_record_state:-}" == started ]] &&
    ! update_resume_restore_consent "$message" "$stopped_with"; then
    update_resume_declined "$reason" "$phase" "$component" "$message" "$stopped_with" "$own_status"
    return 0
  fi
  hold_begin
  [[ -z "$stopped_with" ]] || held_signal "$stopped_with"
  stop_status=""
  rolling_forward=0
  optional_window=0
  if [[ -n "$stopped_with" ]]; then
    reason=failure
    if [[ "$failure_outlived_stop" == 1 ]]; then
      installer_failure_notes+=("$message")
    else
      installer_failure_detail=""
      installer_failure_notes=()
    fi
    message="it was interrupted"
  fi
  message="${message%.}"
  update_roll_back || true
  held_capture_done
  update_rollback_report "$phase" "$component" "$reason" "$message"
  update_exit_status="${held_signal_status:-1}"
}

# refuse_separate_backups_mount (#2007): an update's commit moves its copy of
# the previous files into orbit-install-backups with one rename, which fails
# across filesystems, so that folder must be on the folder's own filesystem
# and mount. Checked as a host fact, before anything is made or backed up.
# A different device number refuses; so does `mountpoint`, where the host has
# it (a bind mount of the same disk keeps the device number). A device number
# that cannot be read does not refuse: the engine's commit refusal covers it.
# A link refuses too, whether it names a real folder or nothing: the commit
# would refuse it only after the backup. A missing folder passes: the
# installer makes it inside the folder.
refuse_separate_backups_mount() {
  local backups="${target_dir}/orbit-install-backups" folder_device backups_device separate=0
  if [[ -L "$backups" ]]; then
    installer_ui_phase=host
    installer_ui_component=host
    fail "orbit-install-backups in $(printf '%q' "$target_dir") is a link, so the update cannot keep its copy of the previous files there. Nothing was changed and no backup was taken. Replace it with an ordinary folder, then run the update again. To keep Orbit's backups on another disk, set ORBIT_BACKUP_DIR to a folder on that disk instead."
  fi
  [[ -d "$backups" ]] || return 0
  folder_device="$(stat -c %d -- "$target_dir" 2>/dev/null)" || folder_device=""
  backups_device="$(stat -c %d -- "$backups" 2>/dev/null)" || backups_device=""
  if [[ "$folder_device" =~ ^[0-9]+$ && "$backups_device" =~ ^[0-9]+$ && "$folder_device" != "$backups_device" ]]; then
    separate=1
  elif command -v mountpoint >/dev/null 2>&1 && mountpoint -q -- "$backups" >/dev/null 2>&1; then
    separate=1
  fi
  [[ "$separate" == 1 ]] || return 0
  installer_ui_phase=host
  installer_ui_component=host
  fail "orbit-install-backups in $(printf '%q' "$target_dir") is on a different disk or mount from the folder, so the update cannot keep its copy of the previous files there. Nothing was changed and no backup was taken. Unmount it, then run the update again. To keep Orbit's backups on another disk, set ORBIT_BACKUP_DIR to a folder on that disk instead."
}

# update_resume_restore_consent <message> <stopped with>: #2034's yes, in
# ruling U's order: ORBIT_FINISH_ROLLBACK=yes (the two lines, no question);
# a stop, by signal or the engine's `stopped` outcome whatever its exit
# status (no); a terminal, as ruling S's question reads one (the
# two lines, then the question; only a typed `yes`); otherwise no. Sets
# update_consent_backup and update_consent_taken for the lines of a no, and
# update_consent_signal when a signal came while the question waited.
update_consent_backup="" update_consent_taken="" update_consent_signal=""
update_resume_restore_consent() {
  local what="$1" mtime terminal_fd="" saved_terminal="" saved_traps="" answer=""
  [[ -z "$2" ]] || what="it was interrupted"
  what="${what%.}"
  printf -v update_consent_backup '%q' "$update_backup_path"
  mtime="$(stat -c %Y -- "$update_backup_path" 2>/dev/null)" || mtime=""
  update_format_time "$mtime"
  update_consent_taken="$update_time_text"
  if [[ "${ORBIT_FINISH_ROLLBACK:-}" == yes ]]; then
    update_say_resume_restore_asked "$what"
    return 0
  fi
  [[ -z "$2" && "${engine_outcome[status]:-}" != stopped ]] || return 1
  if [[ "${ORBIT_CONFIGURE_PROMPTS:-}" != machine && -t 2 ]] && update_load_reader &&
    { exec {terminal_fd}<>/dev/tty; } 2>/dev/null; then
    saved_traps="$(trap -p INT TERM HUP)"
    trap 'update_consent_signal=130' INT; trap 'update_consent_signal=143' TERM; trap 'update_consent_signal=129' HUP
    # As ruling S's question: out of canonical mode before the lines.
    saved_terminal="$(stty -g <&"$terminal_fd" 2>/dev/null)" || saved_terminal=""
    [[ -z "$saved_terminal" ]] || stty -echo -icanon min 1 time 0 <&"$terminal_fd" 2>/dev/null || true
    update_say_resume_restore_asked "$what"
    answer="$(installer_ui_read_text "$terminal_fd" 'Put the previous version back and restore that backup? Only "yes" does; anything else changes nothing [yes/N]: ' 16)" || answer=""
    [[ -z "$saved_terminal" ]] || stty "$saved_terminal" <&"$terminal_fd" 2>/dev/null || true
    exec {terminal_fd}>&-
    trap - INT TERM HUP
    eval "$saved_traps"
    [[ -z "$update_consent_signal" && "$answer" == yes ]] && return 0
  fi
  return 1
}

# update_say_resume_restore_asked <what failed>: #2034's two lines.
update_say_resume_restore_asked() {
  [[ "$installer_ui_loaded" == 1 ]] || flush_pending_ui_events 2>/dev/null || true
  printf 'Orbit installer: the update to %s did not finish: %s.\n' "$update_plan_to" "$1" >&2 || true
  printf 'Orbit installer: putting the previous version, %s, back restores the backup %s, taken %s, which an earlier run of this update took. Anything Orbit stored after that is lost.\n' \
    "$update_plan_from" "$update_consent_backup" "$update_consent_taken" >&2 || true
}

# update_resume_declined <reason> <phase> <component> <message> <stopped
# with> <own status>: #2034's no. Nothing is put back, restored, stopped or
# written: the record stays as the run left it, for the next run to carry
# on from. The failure is the step it failed in (its reason kept, the next
# step a retry), then the two lines of a no. Sets update_exit_status: the
# signal's status, else the failure's own.
update_resume_declined() {
  local reason="$1" phase="$2" component="$3" message="$4" stopped_with="$5" note
  stop_status=""
  rolling_forward=0
  optional_window=0
  if [[ -n "$stopped_with" ]]; then
    reason=failure
    if [[ "$failure_outlived_stop" == 1 ]]; then
      installer_failure_notes+=("$message")
    else
      installer_failure_detail=""
      installer_failure_notes=()
    fi
    message="it was interrupted"
  fi
  message="${message%.}"
  [[ "$installer_ui_loaded" == 1 ]] || flush_pending_ui_events 2>/dev/null || true
  rollback_recovery_command=""
  emit_terminal_failure "$phase" "$component" "$reason" retry
  if [[ -n "$installer_failure_detail" ]]; then
    printf 'Orbit installer: Docker said: %s\n' "$installer_failure_detail" >&2 || true
  fi
  for note in ${installer_failure_notes[@]+"${installer_failure_notes[@]}"}; do
    printf 'Orbit installer: %s\n' "$note" >&2 || true
  done
  printf 'Orbit installer: the update to %s failed: %s.\n' "$update_plan_to" "$message" >&2 || true
  printf "Orbit installer: nothing was put back and nothing was restored. The new version's files are in place, and its containers were started or were being started.\n" >&2 || true
  printf 'Orbit installer: run the update again to carry on from here. If it fails again, it asks before it restores the backup %s, taken %s; with ORBIT_FINISH_ROLLBACK=yes set, it restores it without asking. Restoring it loses anything Orbit stored after that.\n' \
    "$update_consent_backup" "$update_consent_taken" >&2 || true
  update_exit_status="${stopped_with:-${update_consent_signal:-$6}}"
}

# --- the hard-link check (#2025, audit C O-L1) --------------------------------
#
# A preflight check: before a run changes anything, it tests that the folder
# can make hard links (the backup's publishing, the restore marker, the
# install id and the deploy lock all need them), and refuses with nothing
# changed when it cannot. check_hard_links <folder> <install|backup>: makes
# .orbit-link-check.<pid>.XXXXXX there, links it as the same name plus .ln,
# confirms the link is the same file, removes both. A backup folder not made
# yet is checked in the nearest folder above it that is there; nothing is
# made. First it clears what a killed check left in that folder: regular files
# of that exact name whose process is gone. A folder or a symbolic link of
# that name, or a file of a live process, is left alone. `ln` speaks in the C
# locale, so the cause can be told from its message: "Operation not
# permitted", "Operation not supported" or "Function not implemented", or a
# link that is not the same file, is the disk; anything else (read-only, no
# room, no permission) is reported as it is, without blaming the disk.
check_hard_links() {
  local dir="$1" kind="$2" saved_options path name status out cause shown
  if [[ "$kind" == backup ]]; then
    while [[ ! -e "$dir" && ! -L "$dir" && "$dir" != / ]]; do dir="$(dirname -- "$dir")"; done
  fi
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  for path in "$dir"/.orbit-link-check.*; do
    name="${path##*/}"
    [[ "$name" =~ ^\.orbit-link-check\.([1-9][0-9]{0,9})\.[A-Za-z0-9]{6}(\.ln)?$ ]] || continue
    [[ -f "$path" && ! -L "$path" ]] || continue
    status=0
    update_process_start "${BASH_REMATCH[1]}" || status=$?
    ((status != 2)) || rm -f -- "$path" 2>/dev/null || true
  done
  eval "$saved_options"
  shown="$(printf '%q' "$dir")"
  cause=""
  if out="$(LC_ALL=C mktemp "${dir}/.orbit-link-check.$$.XXXXXX" 2>&1)"; then
    link_check_tmp="$out"
    link_check_ln="${out}.ln"
    if out="$(LC_ALL=C ln -- "$link_check_tmp" "$link_check_ln" 2>&1)"; then
      if [[ ! -f "$link_check_ln" || -L "$link_check_ln" || ! "$link_check_ln" -ef "$link_check_tmp" ]]; then
        cause=disk out="the link it made is not the same file"
      fi
    else
      case "$out" in
        *"Operation not permitted"* | *"Operation not supported"* | *"Function not implemented"*) cause=disk ;;
        *) cause=other ;;
      esac
    fi
  else
    cause=other
  fi
  link_check_drop
  [[ -n "$cause" ]] || return 0
  # The system's error: the end of its message's first line, after the last ": ".
  out="${out%%$'\n'*}"
  out="${out##*: }"
  [[ -n "$out" ]] || out="no error was given"
  if [[ "$cause" == other ]]; then
    fail_with hard-links retry "Orbit could not check that ${shown} can make hard links (${out}). Nothing was changed. Put that right, then run this again."
  elif [[ "$kind" == backup ]]; then
    fail_with hard-links abort "Orbit needs its backup folder on a disk that can make hard links, and ${shown} cannot (${out}). Nothing was changed. Set ORBIT_BACKUP_DIR to a folder on a disk that can: see \"What you need\" in docs/installing.md."
  fi
  fail_with hard-links abort "Orbit needs its folder on a disk that can make hard links, and ${shown} cannot (${out}). Nothing was changed. Use a folder on a disk that can; to move an existing install, see \"Moving or renaming the deployment folder\" in docs/operating.md."
}

# --- the bootstrap ------------------------------------------------------------

installer_ui_event host host starting host-tools check

# repair is signposted, never run, before anything else (#533): the two
# scripts' exit-code vocabularies collide (docs/engine-events.md, "Repair
# stream"). Install and update are the engine's to accept or refuse, since
# only it validates the target.
if [[ "$requested_action" == repair ]]; then
  printf 'phase=rollback component=installer state=blocked reason=repair-unavailable action=repair elapsed=%ss\n' \
    "$((SECONDS - installer_process_started_at))"
  printf 'Orbit installer: repair_unavailable; this installer does not perform repair. Run "bash scripts/repair.sh --check" from this directory to diagnose, then "--plan" to see what it would do. No deployment files or services were changed.\n' >&2
  exit 3
fi

target_dir="$(pwd -P)" || fail "Could not resolve the installation directory."
[[ "$target_dir" != *:* ]] ||
  fail "The installation directory's path contains a character Docker cannot mount; choose a directory without ':'."
# Where an update's backup goes (#1984): ORBIT_BACKUP_DIR as backup.sh reads
# it from this folder, else backups/ here; the engine shows it and the plan
# line names it.
update_backup_dir="${ORBIT_BACKUP_DIR:-${target_dir}/backups}"
[[ "$update_backup_dir" == /* ]] || update_backup_dir="${target_dir}/${update_backup_dir}"
[[ "$update_backup_dir" != *[[:cntrl:]]* ]] ||
  fail "ORBIT_BACKUP_DIR contains a control character; set it to the backups folder's path."
# #2025: every run that can write checks its folder can make hard links,
# first, before anything is written, locked or pulled (an update's backup
# folder too, and the menu's, whose early look at earlier records can put
# back a stopped update from it). A plan-only run writes nothing, so it
# makes no check.
if [[ "$plan_only" != 1 ]]; then
  check_hard_links "$target_dir" install
  if [[ "$requested_action" == update || -z "$requested_action" ]]; then
    check_hard_links "$update_backup_dir" backup
  fi
fi

command -v docker >/dev/null 2>&1 || fail "Docker is required."
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is required."
command -v timeout >/dev/null 2>&1 || fail "GNU timeout is required for bounded health checks."
[[ "$requested_action" != update ]] || refuse_separate_backups_mount
installer_ui_event host host completed host-tools check

# Resolve the release manifest (ADR-0031 #7) and pin the pull to the digest
# it names, never a moving tag, so `latest`/`preview`/a version pin all
# become a lookup and never the identity itself (ADR-0008 already says this
# of tags).
installer_ui_phase=identity
installer_ui_component=image
installer_ui_event identity image starting image-identity pull
check_cosign_usable && cosign_usable=1 || cosign_usable=0

if [[ -n "${ORBIT_RELEASE_MANIFEST:-}" ]]; then
  # Handed over already verified -- by get-orbit.sh, or by the launcher via
  # ai/orbit-launcher#171's ORBIT_LAUNCHER_INSTALL_SCRIPT_PATH caller.
  [[ -f "$ORBIT_RELEASE_MANIFEST" ]] ||
    fail "ORBIT_RELEASE_MANIFEST does not point at a readable file: ${ORBIT_RELEASE_MANIFEST}."
  release_manifest_path="$ORBIT_RELEASE_MANIFEST"
else
  # Called directly, not via $(...): see the comment at the end of
  # self_fetch_release_manifest for why command substitution here would
  # silently drop its cleanup of release_manifest_work_dir.
  self_fetch_release_manifest
fi

manifest_digest="$(manifest_field "$release_manifest_path" digest)"
[[ "$manifest_digest" =~ ^sha256:[0-9a-f]{64}$ ]] ||
  fail "The release manifest names no valid image digest."

# update_path_tail: how a refusal of check_update_path ends. A stop this
# target cannot itself be updated to from ($stop, not in its $window) is not
# the last one, and that installer names the next (#1990). Both are the
# caller's.
update_path_tail() {
  local entry
  for entry in "${window[@]}"; do
    [[ "$entry" != "$stop" ]] || { printf 'then to %s' "$target"; return 0; }
  done
  printf 'then run the update again from this folder: it names the next release to update to'
}

# Update path (#1667): an update may start only from a release the manifest's
# `updateFrom` names, so every path the installer allows is one the upgrade
# matrix tests. The lists are in the signed manifest, so this reads no tags; it
# refuses before anything is pulled or changed. Membership decides, not a
# position in `releases`: a blocked starting release (#2113) is kept in
# `releases` but left out of `updateFrom`, so `updateFrom` need not be a
# leading slice of `releases`.
#
# The stop a refusal names. The manifest's `blockedFrom` (#2113 note 86732)
# maps each blocked release to its stop, and a blocked install is told exactly
# that stop; a malformed map refuses every update. Any other refused release
# goes through the newest `updateFrom` release at most update_path_window
# releases ahead, else the newest one there that `blockedFrom` does not name
# (a blocked one only when all are). A manifest without the field (older than
# note 86732) keeps the position rule: a release among the newest
# update_path_window that `updateFrom` leaves out is blocked.
#
# update_path_window is UPGRADE_FROM_COUNT (scripts/ci/upgrade-versions.mjs;
# a test fails when they differ): how many of the newest releases each
# manifest's window spans, blocked ones included. It only picks the stop a
# refusal names, never what is allowed.
update_path_window=3
semver_pattern='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
check_update_path() {
  local target installed entry index=-1 i stop='' from map pair key value has_map=''
  local -a window releases pairs
  local -A blocked_from=() position=()
  # Installed before means an applied stamp, as the engine's
  # environmentHasAppliedStamp reads it: configure.sh alone writes ORBIT_IMAGE
  # but no stamp, and its first install is not an update. #2028: the forward
  # run passes the oldest version the folder names as <installed>.
  if [[ -n "${2:-}" ]]; then
    installed="$2"
  else
    installed="$(read_environment_value ORBIT_CONFIG_APPLIED_VERSION 2> /dev/null || true)"
    [[ -n "$installed" || -n "$(read_environment_value ORBIT_CONFIG_APPLIED_DIGEST 2> /dev/null || true)" ]] ||
      return 0 # a fresh install
  fi
  target="$(manifest_field "$1" version)"
  # The release being installed is the one already installed, even if it was
  # a preview build that never became a tag: it crosses no untested path.
  [[ -z "$installed" || "$installed" != "$target" ]] || return 0
  [[ "$installed" =~ $semver_pattern ]] ||
    fail_with update-path abort "This install's .env-orbit does not record an Orbit release version (ORBIT_CONFIG_APPLIED_VERSION), so the installer cannot tell which releases it may update from. Run \"bash scripts/repair.sh --check\" from this directory."
  # A preview install (#1678, owner 58a) may update from any earlier recorded
  # version, never to an older one: the release-list rule protects stable
  # installs, and a preview train that never became a tag is not on it. Both
  # the caller's channel and the signed manifest's must say preview, so
  # setting ORBIT_CHANNEL=preview on a stable release keeps the stable rule.
  if [[ "$channel" == "preview" && "$(manifest_field "$1" channel)" == "preview" ]]; then
    [[ "$target" =~ $semver_pattern ]] ||
      fail_with update-path abort "The release manifest names no release version (${target:-nothing}), so the installer cannot tell whether ${installed} may update to it."
    [[ "$(printf '%s\n%s\n' "$installed" "$target" | sort -V | tail -n1)" != "$installed" ]] ||
      fail_with update-path abort "This install is on ${installed}, which is newer than ${target}; the installer does not downgrade."
    return 0
  fi
  grep -qF '"updateFrom":' "$1" ||
    fail_with update-path abort "This release manifest predates the update-path rule, so the installer cannot tell whether ${installed} may update to ${target}."
  read -ra window <<< "$(manifest_list "$1" updateFrom)"
  read -ra releases <<< "$(manifest_list "$1" releases)"
  for entry in "${window[@]}" "${releases[@]}"; do
    [[ "$entry" =~ $semver_pattern ]] ||
      fail_with update-path abort "The release manifest's update lists hold ${entry:-nothing} where a release version belongs."
  done
  for i in "${!releases[@]}"; do position[${releases[i]}]="$i"; done
  # blockedFrom: each key a release in `releases` and not in `updateFrom`,
  # each value a newer release there that is not itself a key. Anything else
  # fails closed, so a bad map never names a wrong stop.
  if grep -qF '"blockedFrom":' "$1"; then
    has_map=1
    map="$(manifest_map "$1" blockedFrom)"
    [[ -n "$map" ]] ||
      fail_with update-path abort "The release manifest's blockedFrom is not a map from a release to the release to update to first."
    map="${map#\{}"
    map="${map%\}}"
    IFS=',' read -ra pairs <<< "$map"
    for pair in ${pairs[@]+"${pairs[@]}"}; do
      pair="${pair//[\"[:space:]]/}"
      key="${pair%%:*}"
      value="${pair#*:}"
      if ! [[ "$pair" == *:* && "$key" =~ $semver_pattern && "$value" =~ $semver_pattern &&
        -n "${position[$key]+x}" && -n "${position[$value]+x}" ]] ||
        ((position[$value] >= position[$key])); then
        fail_with update-path abort "The release manifest's blockedFrom holds ${pair:-nothing} where a listed release and a newer listed release to update to first belong."
      fi
      for entry in "${window[@]}"; do
        [[ "$entry" != "$key" ]] ||
          fail_with update-path abort "The release manifest's blockedFrom blocks ${key}, which its updateFrom allows."
      done
      blocked_from[$key]="$value"
    done
    for key in "${!blocked_from[@]}"; do
      [[ -z "${blocked_from[${blocked_from[$key]}]+x}" ]] ||
        fail_with update-path abort "The release manifest's blockedFrom sends ${key} to ${blocked_from[$key]}, which is blocked itself."
    done
  fi
  [[ -n "${position[$installed]+x}" ]] ||
    fail_with update-path abort "This install is on ${installed}, which is not a stable Orbit release this installer can update from."
  index="${position[$installed]}"
  if [[ "$target" =~ $semver_pattern && "$(printf '%s\n%s\n' "$installed" "$target" | sort -V | tail -n1)" == "$installed" ]]; then
    fail_with update-path abort "This install is on ${installed}, which is newer than ${target}; the installer does not downgrade."
  fi
  for entry in "${window[@]}"; do [[ "$entry" != "$installed" ]] || return 0; done
  # Refused. A blocked release named in blockedFrom goes to its stop.
  if [[ -n "${blocked_from[$installed]+x}" ]]; then
    stop="${blocked_from[$installed]}"
    fail_with update-path abort "This install is on ${installed}. It cannot update straight to ${target}: update to ${stop} first with ORBIT_VERSION=${stop} ./update.sh from this folder, $(update_path_tail)."
  fi
  # Otherwise the newest updateFrom release at most update_path_window
  # releases newer than the installed one, so the first hop is inside the
  # stop's own window and the second is in updateFrom.
  from=$((index > update_path_window ? index - update_path_window : 0))
  for ((i = from; i < index; i++)); do
    for entry in "${window[@]}"; do [[ "${releases[i]}" != "$entry" ]] || stop="${releases[i]}"; done
    [[ -z "$stop" ]] || break
  done
  if [[ -z "$has_map" ]] && ((index < update_path_window)); then
    # No blockedFrom: among the newest releases but left out of updateFrom is
    # blocked (#2113), and the stop comes from positions.
    [[ -n "$stop" ]] ||
      fail_with update-path abort "This install is on ${installed}. It cannot update straight to ${target}, and the release manifest names no release to update to first."
    fail_with update-path abort "This install is on ${installed}. It cannot update straight to ${target}: update to ${stop} first with ORBIT_VERSION=${stop} ./update.sh from this folder, $(update_path_tail)."
  fi
  if [[ -z "$stop" ]]; then
    # Too far back for any updateFrom release: the newest release in reach
    # that is not blocked (blockedFrom names it or, without the field, it is
    # among the newest update_path_window), else the newest in reach.
    for ((i = from; i < index; i++)); do
      if [[ -n "$has_map" ]]; then
        [[ -n "${blocked_from[${releases[i]}]+x}" ]] || { stop="${releases[i]}" && break; }
      else
        ((i < update_path_window)) || { stop="${releases[i]}" && break; }
      fi
    done
    [[ -n "$stop" ]] || stop="${releases[from]}"
  fi
  fail_with update-path abort "This install is on ${installed}. Update to ${stop} first, $(update_path_tail)."
}

# Update readiness (#1779, note 58520 B; guarantee 69). Pattern: expand ->
# backfill -> contract with a check-before-switch preflight gate, in
# restore.sh's E3a shape: the new image's engine asks the live database, as a
# compose one-off on the running project's network, whether this release's
# contract migrations would refuse. It runs after the image is verified and
# before the engine, so a refusal changes nothing and the old version keeps
# running (and backfilling). Update only (the applied stamp, as
# check_update_path reads it). A database that does not answer pg_isready is
# not asked: the migration's own refusal at boot is the backstop. With it
# answering, anything but a clean answer refuses (fail closed). The one-off
# sends only reads.

# read_compose_project_name <compose-manifest>
#
# docker-compose.yml's own top-level `name:`, or return 1. Identical text in
# repair.sh and the other operator scripts (#1842);
# scripts/compose-project-name-resolution.test.mjs proves that.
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

# The running project's name, with restore.sh's derive_compose_project_name
# precedence: .env-orbit, the caller's environment, docker-compose.yml's
# top-level name:, the directory's basename.
update_readiness_project_name() {
  local candidate
  candidate="$(read_environment_value COMPOSE_PROJECT_NAME 2>/dev/null || true)"
  [[ "$candidate" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || candidate="${COMPOSE_PROJECT_NAME:-}"
  if [[ ! "$candidate" =~ ^[a-z0-9][a-z0-9_-]*$ && -f docker-compose.yml ]]; then
    candidate="$(read_compose_project_name docker-compose.yml 2>/dev/null || true)"
  fi
  if [[ ! "$candidate" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
    candidate="$(basename -- "$target_dir" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9_-' '-')"
    while [[ "$candidate" == [-_]* ]]; do candidate="${candidate:1}"; done
  fi
  [[ "$candidate" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || return 1
  printf '%s' "$candidate"
}

readonly update_readiness_timeout_seconds=60
readonly update_readiness_output_cap=16384

# remove_update_readiness_one_off <name>: bounded, failure ignored (a
# one-off already gone is fine).
remove_update_readiness_one_off() {
  timeout --signal=TERM --kill-after=1s 10s docker rm -f "$1" </dev/null >/dev/null 2>&1 || true
}

# stop_update_readiness_one_off <subshell-pid> <name> [<pid-file>]: after an
# interrupt. TERM to timeout, which passes it on to the one-off (or, for the
# measuring one-off, which runs under no timeout, to its compose client, whose
# pid is in <pid-file>); a one-off still there after 10 s is killed; then its
# container is removed. Every step bounded.
stop_update_readiness_one_off() {
  local subshell_pid="$1" name="$2" pid_file="${3:-$update_readiness_work_dir/timeout.pid}" timeout_pid="" tries
  # The subshell writes timeout's pid first thing; give it a moment. A signal
  # to the whole group ends the `cat` and each `sleep` too: that never ends
  # the clean-up.
  for ((tries = 0; tries < 20; tries++)); do
    timeout_pid="$(cat -- "$pid_file" 2>/dev/null || true)" || timeout_pid=""
    [[ ! "$timeout_pid" =~ ^[0-9]+$ ]] || break
    kill -0 "$subshell_pid" 2>/dev/null || break
    sleep 0.1 || true
  done
  [[ "$timeout_pid" =~ ^[0-9]+$ ]] || timeout_pid=""
  [[ -z "$timeout_pid" ]] || kill -TERM "$timeout_pid" 2>/dev/null || true
  for ((tries = 0; tries < 100; tries++)); do
    kill -0 "$subshell_pid" 2>/dev/null || break
    sleep 0.1 || true
  done
  if kill -0 "$subshell_pid" 2>/dev/null; then
    [[ -z "$timeout_pid" ]] || kill -KILL "$timeout_pid" 2>/dev/null || true
    kill -KILL "$subshell_pid" 2>/dev/null || true
  fi
  wait "$subshell_pid" 2>/dev/null || true
  remove_update_readiness_one_off "$name"
}

# end_interrupted_one_off <status> [<clean-up> <argument>...]: a signal came
# while an update's one-off ran: the clean-up, then the run's end with the
# signal's status; a forward run ends as any failed step (#2028). All of it
# is bounded, so further signals are ignored and cannot cut it short.
end_interrupted_one_off() {
  local status="$1"
  shift
  trap '' INT TERM HUP
  (($# == 0)) || "$@"
  if [[ "$update_forward_active" == 1 ]]; then
    held_signal "$status"
    fail "the run was stopped"
  fi
  exit "$status"
}

readonly update_readiness_could_not_check="Orbit could not check whether the database is ready for this release; see the lines above."

# update_one_off_compose_file: as restore.sh's run_engine: Docker will not
# mount a missing secret file, so without the key file an update one-off
# (the readiness check, the measuring step) adds the overlay that points it
# at /dev/null, keeping the compose files Compose would use otherwise. Prints
# that COMPOSE_FILE; returns 1, printing nothing, when the key file is there.
update_one_off_compose_file() {
  [[ ! -e .orbit-secrets/document-kek && ! -L .orbit-secrets/document-kek ]] || return 1
  local compose_files="${COMPOSE_FILE:-}" separator="${COMPOSE_PATH_SEPARATOR:-}"
  [[ -n "$compose_files" ]] || compose_files="$(read_environment_value COMPOSE_FILE 2>/dev/null || true)"
  [[ -n "$separator" ]] || separator="$(read_environment_value COMPOSE_PATH_SEPARATOR 2>/dev/null || true)"
  if [[ -z "$compose_files" ]]; then
    compose_files=docker-compose.yml
    [[ ! -e docker-compose.override.yml ]] || compose_files+="${separator:-:}docker-compose.override.yml"
  fi
  printf '%s' "${compose_files}${separator:-:}docker-compose.no-document-key.yml"
}

check_update_readiness() {
  # Every --update asks, stamped or not (#1986): an install from before the
  # applied stamp holds real data, and its backup is measured only after a
  # ready answer. Otherwise only an install with the stamp: a fresh one
  # never runs it.
  [[ "$requested_action" == update ||
    -n "$(read_environment_value ORBIT_CONFIG_APPLIED_VERSION 2> /dev/null || true)" ||
    -n "$(read_environment_value ORBIT_CONFIG_APPLIED_DIGEST 2> /dev/null || true)" ]] ||
    return 0 # a fresh install
  # Local: compose() and the probe read it; the name install.sh uses after
  # the engine is still the one the engine commits.
  local compose_project_name output status=0 line count=0
  compose_project_name="$(update_readiness_project_name)" ||
    fail_with update-readiness retry "$update_readiness_could_not_check"
  if ! probe_database_health; then
    # #1985 decision 2: an update cannot take its backup from a database that
    # is not running, so it stops before the plan run (and before the
    # measuring step and the room check of #1986, which then measure
    # nothing). An action the menu or auto-detect will choose is refused
    # once it is known to be an update.
    update_sizes_state=absent
    case "$requested_action" in
      update)
        # #2028: a forward run checks in its backup step instead.
        if [[ "$update_forward_pending" == 1 ]]; then
          update_forward_db_down=1
          return 0
        fi
        # #2021: the main path refuses, or starts the database to carry an
        # unfinished update on, once it has read the earlier records.
        update_database_down=1
        return 0
        ;;
      "")
        update_database_down=1
        return 0
        ;;
    esac
    printf 'Orbit installer: the database did not answer its health check, so the update readiness check will run when Orbit starts.\n' >&2 || true
    return 0
  fi
  # Without the key file, the overlay that points it at /dev/null.
  local -x ORBIT_IMAGE="$resolved_reference"
  local overlay
  if overlay="$(update_one_off_compose_file)"; then
    local -x COMPOSE_FILE="$overlay"
  fi
  # stdout is the engine's answer; its stderr (and Compose's) passes through.
  # Bounded like the other probes: a database that accepts the connection and
  # then stalls must not hold the update before the engine with no way out;
  # the timeout's exit 124 is "could not check", as any other failure.
  local -a compose_argv
  compose_command_line
  # #1842: run in the background and poll, so an interrupt is acted on while
  # the one-off lives (bash runs a trap only once its foreground command
  # ends); named, so a one-off the timeout or an interrupt cut off can be
  # removed; its stdout capped, and the rest drained so the one-off's own
  # status stands, so output that never stops cannot fill the installer's
  # memory (the timeout bounds it). A ':' in the folder was refused at the
  # start, and a ',' means nothing to `compose run -v`.
  local preflight_name="orbit-update-preflight-$$" preflight_pid interrupted=""
  update_readiness_work_dir="$(mktemp -d "${TMPDIR:-/tmp}/orbit-update-preflight.XXXXXX")" ||
    fail_with update-readiness retry "$update_readiness_could_not_check"
  # Saved to a file, not $(trap -p): the current shell's traps, on any bash.
  trap -p INT TERM HUP >"$update_readiness_work_dir/traps" ||
    fail_with update-readiness retry "$update_readiness_could_not_check"
  # Set before the fork, so no signal finds the old traps with a one-off
  # already running.
  trap 'interrupted=130' INT; trap 'interrupted=143' TERM; trap 'interrupted=129' HUP
  # One a forward run's hold has stored since the last check (#2028).
  [[ -z "$held_signal_status" ]] || interrupted="$held_signal_status"
  (
    trap - INT TERM HUP
    set +e # the one-off's own status, not the reader's
    # The first element writes its own pid and becomes timeout, so an
    # interrupt can reach timeout, which passes it on to the one-off.
    { printf '%s' "$BASHPID" >"$update_readiness_work_dir/timeout.pid"
      exec timeout --signal=TERM --kill-after=10s "${update_readiness_timeout_seconds}s" \
        "${compose_argv[@]}" run --rm --no-deps -T --name "$preflight_name" -v "${target_dir}:/orbit-deploy:ro" \
        --entrypoint node orbit-app /opt/orbit/cli/orbit.js update --preflight --dir /orbit-deploy </dev/null; } |
      { head -c "$update_readiness_output_cap"; cat >/dev/null; } >"$update_readiness_work_dir/output"
    exit "${PIPESTATUS[0]}"
  ) &
  preflight_pid=$!
  while [[ -z "$interrupted" ]] && kill -0 "$preflight_pid" 2>/dev/null; do
    # A signal to the whole group ends this sleep too: the loop reads it.
    sleep 0.1 || true
  done
  [[ -z "$interrupted" ]] ||
    end_interrupted_one_off "$interrupted" stop_update_readiness_one_off "$preflight_pid" "$preflight_name"
  status=0
  wait "$preflight_pid" || status=$?
  # Each saved trap replaces its own, so no signal finds none set.
  eval "$(<"$update_readiness_work_dir/traps")"
  # A signal between the loop and the restore: the subshell has ended, but
  # the one-off may outlive it.
  [[ -z "$interrupted" ]] ||
    end_interrupted_one_off "$interrupted" remove_update_readiness_one_off "$preflight_name"
  output="$(<"$update_readiness_work_dir/output")" || output=""
  rm -rf -- "$update_readiness_work_dir" || true
  update_readiness_work_dir=""
  if ((status == 0)); then
    # Ready: the measuring step comes later, as its own one-off (#1986).
    update_readiness_ready=1
    return 0
  fi
  ((status < 128 && status != 124)) || remove_update_readiness_one_off "$preflight_name"
  ((status != 124)) ||
    installer_failure_notes+=("The update readiness check did not finish within ${update_readiness_timeout_seconds} s, so it was stopped.")
  # The engine's lines, bounded and without control characters, as notes
  # before the terminal message.
  while IFS= read -r line && ((count < 20)); do
    line="${line//[[:cntrl:]]/}"
    [[ -n "$line" ]] || continue
    installer_failure_notes+=("${line:0:400}")
    count=$((count + 1))
  done <<< "$output"
  if ((status == 1 && count > 0)) && [[ "${installer_failure_notes[0]}" == "update-preflight: blocked "* ]]; then
    local last="${installer_failure_notes[count - 1]}"
    unset 'installer_failure_notes[count - 1]'
    fail_with update-readiness retry "$last"
  fi
  fail_with update-readiness retry "$update_readiness_could_not_check"
}

# --- the backup's room (#1986) ------------------------------------------------
#
# The #1573 design's "Room", in restore.sh's check_capacity shape: a capacity
# check before the checkpoint. The new image's `orbit update --measure`
# reports the size of the database and of the document tree, as its own step
# with no total time limit that stops after the stall time without progress
# (measure_update_sizes); the backup needs about twice their
# sum (the bundle and its scratch), a rollback about that again. Free space
# in the backup folder's filesystem below the backup's needs refuses the
# update before anything changes; below `rollback-needs` (twice them,
# check_backup_room), the plan line says rollback-room=no.

readonly backup_database_not_running="Orbit's database is not running, so the update cannot take its backup. Start Orbit from this folder (or run Repair), then run the update again."
readonly backup_sizes_not_measured="Orbit couldn't measure its database and documents, so the update cannot check there is room for its backup. Nothing has changed. Run the update again; if it stops here again, keep these lines when you ask for help."
readonly backup_sizes_unreadable="Orbit could not read the size of its data, so the update cannot check there is room for its backup. Check that Orbit is running from this folder (or run Repair), then run the update again."

# The same refusals in a forward run's backup step (#2028): Orbit is stopped
# and its files replaced, and the run's own closing lines say what to do.
readonly forward_database_not_running="Orbit's database is not running, so its backup cannot be taken. Check the log of its container, orbit-db, for the reason."
readonly forward_sizes_not_measured="Orbit couldn't measure its database and documents, so it cannot check there is room for its backup. If it stops here again, keep these lines when you ask for help."
readonly forward_sizes_unreadable="Orbit could not read the size of its data, so it cannot check there is room for its backup. If it stops here again, keep these lines when you ask for help."

# refuse_backup <reason> <words> <forward words>
refuse_backup() {
  [[ "$update_forward_active" != 1 ]] || fail_with "$1" retry "$3"
  fail_with "$1" retry "$2"
}

# read_update_sizes <sizes-lines>
#
# The one `update-measure: sizes database=<bytes> documents=<bytes>` line:
# two plain decimals of at most 18 digits (below 1 EB, so twice their sum
# fits in bash's arithmetic). Any other line that starts like it, or a
# second one, is unreadable. Given the measuring one-off's sizes-shaped
# lines, at most two (update_measure_reader keeps no more).
read_update_sizes() {
  local line found=0 database="" documents=""
  local pattern='^update-measure: sizes database=(0|[1-9][0-9]{0,17}) documents=(0|[1-9][0-9]{0,17})$'
  while IFS= read -r line; do
    [[ "$line" == "update-measure: sizes"* ]] || continue
    found=$((found + 1))
    if ((found == 1)) && [[ "$line" =~ $pattern ]]; then
      database="${BASH_REMATCH[1]}"
      documents="${BASH_REMATCH[2]}"
    else
      database=""
    fi
  done <<< "$1"
  if ((found == 0)); then
    update_sizes_state=absent
  elif [[ -z "$database" ]] || ((found > 1)); then
    update_sizes_state=unreadable
  else
    update_sizes_state=ok
    update_data_bytes=$((database + documents))
  fi
}

# --- measuring the backup's sizes (#1986) ------------------------------------
#
# The note on #1986, "measuring becomes its own step": a bounded readiness
# probe (check_update_readiness, 60 s), then a separate unbounded job that
# reports a heartbeat and can be interrupted. After a ready answer, the new
# image's `orbit update --measure` runs as a second named one-off with no
# total time limit: measuring a large document tree takes as long as it
# takes. It stops after the stall time without progress (#2033, a stall
# stop: an idle timeout, as rsync's --timeout and curl's --speed-time count
# idle time): no new line from the engine for measure_stall_seconds (default
# 10 minutes) stops and removes the one-off as an interrupt does, and the
# update refuses (backup-space) naming the part it was on, from the last
# `update-measure: database` or `documents` line (none: it did not start).
# One that keeps printing is never cut off.
# The heartbeat is the engine's own progress lines, not the installer's
# clock, so a measurement that has hung is one a person can see stop: a
# waiting event at most once a poll interval, and only for output the
# engine printed since the last event, counted at the poll before (so a
# burst of output just before the one-off exits is not mistaken for
# progress). An interrupt stops and removes the one-off as the readiness
# check does, and nothing has changed. What the installer keeps of the
# one-off's stdout stays bounded however long it runs, and no amount of
# progress can push the sizes line out: the reader keeps at most
# update_measure_line_cap bytes of each line, and a count of the lines, the
# first two sizes-shaped lines (a second makes them unreadable) and, for a
# failure, the first 20 lines as notes, as the readiness check keeps its
# own. Nothing stands between the one-off and the reader: a filter writing
# to a pipe holds its output back (`cut` until about 4 KB), and the
# heartbeat would not move.

readonly update_measure_line_cap=1024

# update_measure_event <state> <action> <words>: the measuring step's
# backup-space event, out as it happens. The measuring step always comes
# before the engine runs, so installer-ui.sh is not loaded yet (it is
# sourced only from the deployment the engine commits) and events are
# queued, to come out after the engine has run; a heartbeat that waits for
# the engine is no heartbeat. So on a plain stream the queue (this event
# last) is written now, in the order and form it would have had. On a
# terminal the event's plain words are written now, on stderr; the starting
# event is also queued once, to be shown in the terminal's own form as
# before, and a heartbeat is never queued, so no stale heartbeat is
# replayed later.
update_measure_event() {
  if [[ "$plain_mode" != 1 && "${ORBIT_INSTALLER_PLAIN:-0}" != 1 && -t 1 && ! -v NO_COLOR && "${TERM:-}" != dumb ]]; then
    [[ "$1" == waiting ]] || installer_ui_event backup backup "$1" backup-space "$2"
    printf 'Orbit installer: %s\n' "$3" >&2 || true
  else
    installer_ui_event backup backup "$1" backup-space "$2"
    flush_pending_ui_events 2>/dev/null || true
  fi
}

# update_measure_reader <work-dir>: the end of the measuring one-off's
# pipeline, reading its stdout straight from the pipe, so each line is acted
# on as it arrives. Writes `seen` (lines begun so far), `part` (database
# or documents, from the last `update-measure: database` or
# `update-measure: documents ...` line, rewritten only when it changes,
# #2033), `sizes` and `notes` there; returns 1 when it cannot write one of
# them. A line is read in
# pieces: `read -n` under LC_ALL=C returns after update_measure_line_cap
# bytes, or at a newline, which it consumes and does not keep. The first
# piece is the line as kept; a full-length piece may have more behind it,
# which is read and thrown away piece by piece up to the newline, so a line
# of any length is never held whole and costs no more than its bytes. A
# piece shorter than the cap ended its line (an empty one: the newline just
# after a full piece). At the end of input with no newline, read fails with
# what it read, which still counts as a line. bash drops a NUL byte without
# counting it, so a NUL neither ends a piece nor shortens one.
update_measure_reader() {
  local dir="$1" piece line more=1 rest=0 seen=0 sizes=0 notes=0 part="" now
  local LC_ALL=C
  while ((more)); do
    piece=""
    IFS= read -r -n "$update_measure_line_cap" piece || more=0
    if ((rest)); then
      ((${#piece} == update_measure_line_cap)) || rest=0
      continue
    fi
    ((more)) || [[ -n "$piece" ]] || break
    ((${#piece} < update_measure_line_cap)) || rest=1
    seen=$((seen + 1))
    now=""
    [[ "$piece" != "update-measure: database" ]] || now=database
    [[ "$piece" != "update-measure: documents "* ]] || now=documents
    if [[ -n "$now" && "$now" != "$part" ]]; then
      printf '%s\n' "$now" >"$dir/part" || return 1
      part="$now"
    fi
    if [[ "$piece" == "update-measure: sizes"* ]] && ((sizes < 2)); then
      printf '%s\n' "$piece" >>"$dir/sizes" || return 1
      sizes=$((sizes + 1))
    fi
    if ((notes < 20)); then
      line="${piece//[[:cntrl:]]/}"
      if [[ -n "$line" ]]; then
        printf '%s\n' "${line:0:400}" >>"$dir/notes" || return 1
        notes=$((notes + 1))
      fi
    fi
    printf '%s\n' "$seen" >"$dir/seen" || return 1
  done
}

# measure_stall_words <seconds>: the stall time as the refusal reads it
# (#2033): whole minutes as "1 minute" or "10 minutes", else "<n> s".
measure_stall_words() {
  local seconds=$((10#$1))
  if ((seconds % 60 != 0)); then
    printf '%d s' "$seconds"
  elif ((seconds == 60)); then
    printf '1 minute'
  else
    printf '%d minutes' "$((seconds / 60))"
  fi
}

# measure_update_sizes
#
# On an update whose readiness check got a ready answer (an --update, or
# one the menu chose, after its choosing run, #2001), before the room
# check and the plan run: emits the backup's starting event once, runs the
# measuring one-off and reads its sizes line into update_sizes_state. A
# one-off that exits 0 leaves the sizes (ok, unreadable or absent) to the
# room check and refuse_without_sizes, as before; one that fails refuses
# here, before the plan run, with its lines as notes.
measure_update_sizes() {
  [[ "$update_readiness_ready" == 1 ]] || return 0
  installer_ui_phase=backup
  installer_ui_component=backup
  local compose_project_name overlay status=0 measure_pid interrupted="" line sizes=""
  local -a statuses
  local measure_name="orbit-update-measure-$$" beat_at seen snapshot=0 reported=0
  local started="$SECONDS" progress_at progressed=0 stalled="" part="" stall_words
  update_measure_event starting check "Measuring Orbit's database and documents for the backup."
  compose_project_name="$(update_readiness_project_name)" ||
    refuse_backup backup-space "$backup_sizes_not_measured" "$forward_sizes_not_measured"
  local -x ORBIT_IMAGE="$resolved_reference"
  if overlay="$(update_one_off_compose_file)"; then
    local -x COMPOSE_FILE="$overlay"
  fi
  local -a compose_argv
  compose_command_line
  update_readiness_work_dir="$(mktemp -d "${TMPDIR:-/tmp}/orbit-update-measure.XXXXXX")" ||
    refuse_backup backup-space "$backup_sizes_not_measured" "$forward_sizes_not_measured"
  trap -p INT TERM HUP >"$update_readiness_work_dir/traps" ||
    refuse_backup backup-space "$backup_sizes_not_measured" "$forward_sizes_not_measured"
  trap 'interrupted=130' INT; trap 'interrupted=143' TERM; trap 'interrupted=129' HUP
  # One a forward run's hold has stored since the last check (#2028).
  [[ -z "$held_signal_status" ]] || interrupted="$held_signal_status"
  (
    trap - INT TERM HUP
    set +e # the one-off's own status, then the reader's
    # The first element writes its own pid and becomes the compose client,
    # so an interrupt can reach it; no `timeout` (#1986). Its stdout goes
    # straight to the reader. A reader that fails is a failed measurement.
    { printf '%s' "$BASHPID" >"$update_readiness_work_dir/one-off.pid"
      exec "${compose_argv[@]}" run --rm --no-deps -T --name "$measure_name" -v "${target_dir}:/orbit-deploy:ro" \
        --entrypoint node orbit-app /opt/orbit/cli/orbit.js update --measure --dir /orbit-deploy </dev/null; } |
      update_measure_reader "$update_readiness_work_dir"
    statuses=("${PIPESTATUS[@]}")
    ((statuses[0] == 0)) || exit "${statuses[0]}"
    ((statuses[1] == 0)) || exit 1
    exit 0
  ) &
  measure_pid=$!
  # The beat is timed by the clock, not by counting the 0.1 s polls: on a
  # busy host each `sleep` takes longer, and counted polls would stretch a
  # beat past a short measurement. SECONDS, as the installer's other
  # deadlines: a beat comes at the first poll after the whole second it is
  # due, so beats keep one poll interval apart on average and never drift.
  # The stall stop counts idle time on the same clock, from the last poll
  # that saw a new line; `>` because SECONDS moves in whole seconds, so
  # the one-off has been silent for at least the stall time when it ends.
  beat_at="$SECONDS"
  progress_at="$SECONDS"
  while [[ -z "$interrupted" ]] && kill -0 "$measure_pid" 2>/dev/null; do
    sleep 0.1 || true # as the readiness check's
    ((SECONDS - beat_at >= 10#$readiness_poll_seconds)) || continue
    beat_at="$SECONDS"
    if ((snapshot > reported)) && [[ -z "$interrupted" ]] && kill -0 "$measure_pid" 2>/dev/null; then
      update_measure_event waiting wait "Still measuring Orbit's database and documents for the backup ($((SECONDS - started)) s)."
      reported="$snapshot"
    fi
    seen=""
    { read -r seen <"$update_readiness_work_dir/seen"; } 2>/dev/null || true
    [[ ! "$seen" =~ ^[0-9]{1,18}$ ]] || snapshot="$seen"
    if ((snapshot > progressed)); then
      progressed="$snapshot"
      progress_at="$SECONDS"
    elif ((SECONDS - progress_at > 10#$measure_stall_seconds)) && [[ -z "$interrupted" ]] && kill -0 "$measure_pid" 2>/dev/null; then
      stalled=1
      break
    fi
  done
  [[ -z "$interrupted" ]] ||
    end_interrupted_one_off "$interrupted" stop_update_readiness_one_off "$measure_pid" "$measure_name" "$update_readiness_work_dir/one-off.pid"
  if [[ -n "$stalled" ]]; then
    stop_update_readiness_one_off "$measure_pid" "$measure_name" "$update_readiness_work_dir/one-off.pid"
    eval "$(<"$update_readiness_work_dir/traps")"
    # A signal while it was being stopped or the traps restored: an interrupt.
    [[ -z "$interrupted" ]] || end_interrupted_one_off "$interrupted"
    { read -r part <"$update_readiness_work_dir/part"; } 2>/dev/null || part=""
    rm -rf -- "$update_readiness_work_dir" || true
    update_readiness_work_dir=""
    stall_words="$(measure_stall_words "$measure_stall_seconds")"
    case "$part" in
      database) line="Measuring Orbit's database for the backup made no progress for $stall_words, so it was stopped." part="Check that the database is answering" ;;
      documents) line="Measuring Orbit's documents for the backup made no progress for $stall_words, so it was stopped." part="Check the disk that holds Orbit's documents" ;;
      *) line="Measuring for the backup did not start within $stall_words, so it was stopped." part="Check that Docker is responding" ;;
    esac
    refuse_backup backup-space "$line Nothing was changed. $part, then run the update again." "$line $part."
  fi
  wait "$measure_pid" || status=$?
  eval "$(<"$update_readiness_work_dir/traps")"
  # A signal between the loop and the restore: the client has ended, but
  # the one-off may outlive it, so its container is removed too.
  [[ -z "$interrupted" ]] ||
    end_interrupted_one_off "$interrupted" remove_update_readiness_one_off "$measure_name"
  if ((status == 0)); then
    [[ ! -f "$update_readiness_work_dir/sizes" ]] || sizes="$(<"$update_readiness_work_dir/sizes")" || sizes=""
    rm -rf -- "$update_readiness_work_dir" || true
    update_readiness_work_dir=""
    read_update_sizes "$sizes"
    return 0
  fi
  # A failed run's figures are never used. The one-off may outlive its
  # client, so its container is removed (bounded, failure ignored).
  remove_update_readiness_one_off "$measure_name"
  if [[ -f "$update_readiness_work_dir/notes" ]]; then
    while IFS= read -r line; do
      installer_failure_notes+=("$line")
    done <"$update_readiness_work_dir/notes"
  fi
  rm -rf -- "$update_readiness_work_dir" || true
  update_readiness_work_dir=""
  refuse_backup backup-space "$backup_sizes_not_measured" "$forward_sizes_not_measured"
}

# human_size <bytes> [down]: as a person reads it (note 72693): binary
# units labelled MB and GB, to one decimal, GB from 1024.0 MB; rounded up,
# or down with "down" (free space, so a refusal never reads "1.2 GB needed,
# 1.2 GB free"). The engine's formatBackupSize gives the same words.
human_size() {
  local bytes="$1" tenths label=MB up=1
  [[ "${2:-}" != down ]] || up=0
  tenths=$(((bytes / 1048576) * 10 + ((bytes % 1048576) * 10 + up * 1048575) / 1048576))
  if ((tenths >= 10240)); then
    tenths=$(((bytes / 1073741824) * 10 + ((bytes % 1073741824) * 10 + up * 1073741823) / 1073741824))
    label=GB
  fi
  printf '%d.%d %s' "$((tenths / 10))" "$((tenths % 10))" "$label"
}

# backup_room_free_bytes <folder>
#
# The free space, in bytes, available to this user on the filesystem the
# folder is on, or its nearest existing parent's while it does not exist
# yet: a folder not yet made is not a mount point, so it will be made on
# that filesystem. `stat -f`'s available blocks times its block size (GNU,
# and BusyBox where it has it); else `df -Pk`'s Avail, found as the number
# before the first Capacity-shaped field ("NN%") after three numbers, so a
# space in the device name or the mount point cannot shift it. The answer
# is capped at 999999999999999999 bytes (18 digits, what the engine reads),
# without bash arithmetic wrapping. Returns 1 when it cannot be measured, or
# when the path is there but is not a folder.
backup_room_free_bytes() {
  local folder="$1" kib answer
  while [[ ! -e "$folder" && ! -L "$folder" ]]; do
    folder="$(dirname -- "$folder")"
  done
  [[ -d "$folder" ]] || return 1
  if answer="$(stat -f -c '%a %S' -- "$folder" 2>/dev/null)" &&
    [[ "$answer" =~ ^(0|[1-9][0-9]*)\ ([1-9][0-9]{0,6})$ ]]; then
    backup_room_capped_product "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
    return 0
  fi
  kib="$(df -Pk -- "$folder" 2>/dev/null | awk 'NR == 2 {
    for (i = 5; i <= NF; i++) if ($i ~ /^[0-9]+%$/ && $(i - 1) ~ /^[0-9]+$/ && $(i - 2) ~ /^[0-9]+$/ && $(i - 3) ~ /^[0-9]+$/) { print $(i - 1); exit }
  }')" || return 1
  [[ "$kib" =~ ^(0|[1-9][0-9]*)$ ]] || return 1
  backup_room_capped_product "$kib" 1024
}

# backup_room_capped_product <count> <size>
#
# Prints count times size (both plain decimal, size at most 7 digits),
# or 999999999999999999 when the product would be larger. A count of 19
# digits or more is capped before any arithmetic, so nothing wraps.
backup_room_capped_product() {
  local count="$1" size="$2" cap=999999999999999999
  if (( ${#count} > 18 )) || (( count > cap / size )); then
    printf '%s' "$cap"
  else
    printf '%s' "$((count * size))"
  fi
}

# remove_unused_backup_dir
#
# Removes the backup folder make_backup_dir made, and the parents it made,
# while each is still empty (rmdir refuses otherwise, so a backup is kept).
remove_unused_backup_dir() {
  local dir="$update_backup_dir"
  while [[ "$dir" != "$update_backup_dir_made_below" && "$dir" != / ]] && rmdir -- "$dir" 2>/dev/null; do
    dir="$(dirname -- "$dir")"
  done
  return 0
}

# check_backup_room
#
# Before the plan run, with the sizes read (#1986; the measuring step has
# emitted the backup's starting event): measures the free space of the
# backup folder, or of its nearest existing parent while it is missing,
# into update_room_free, making nothing, and refuses when it is below the
# backup's needs. It also works out update_room_rollback_needs, the free
# room below which a rollback would run out: twice the needs, capped like
# the free space so it is always a byte count the engine reads. Before
# the plan run, so a person short of room is never asked "Start the
# update?" (or a Configure's "Apply these choices?") first, however the
# update was chosen (#2001); a refusal leaves nothing behind.
check_backup_room() {
  installer_ui_phase=backup
  installer_ui_component=backup
  update_room_needs=$((2 * update_data_bytes))
  update_room_rollback_needs="$(backup_room_capped_product "$update_room_needs" 2)"
  update_room_free="$(backup_room_free_bytes "$update_backup_dir")" ||
    fail_with backup-space retry "Could not measure the free space in ${update_backup_dir}, so the update cannot check there is room for its backup. Check that it is a folder this user can read, or set ORBIT_BACKUP_DIR to one, then run the update again."
  # #1988: a resumed update takes no new backup, so it needs no room for
  # one; the rollback's own figure stands.
  if [[ "$update_resume" == 1 ]]; then
    update_room_needs=0
    return 0
  fi
  ((update_room_free >= update_room_needs)) ||
    fail_with backup-space retry "Not enough room for the backup: about $(human_size "$update_room_needs") is needed in ${update_backup_dir} and $(human_size "$update_room_free" down) is free. Free some space, or set ORBIT_BACKUP_DIR to a folder with room, then run the update again."
}

# make_backup_dir
#
# Once the plan has passed, before the apply run (#1986): makes the backup
# folder mode 0700, as backup.sh does, and its parents with the usual mode,
# remembering what it made so a run that then stops removes them again
# while still empty.
make_backup_dir() {
  [[ ! -e "$update_backup_dir" && ! -L "$update_backup_dir" ]] || return 0
  installer_ui_phase=backup
  installer_ui_component=backup
  update_backup_dir_made_below="$(dirname -- "$update_backup_dir")"
  while [[ ! -e "$update_backup_dir_made_below" && ! -L "$update_backup_dir_made_below" && "$update_backup_dir_made_below" != / ]]; do
    update_backup_dir_made_below="$(dirname -- "$update_backup_dir_made_below")"
  done
  update_backup_dir_made=1
  { mkdir -p -- "$(dirname -- "$update_backup_dir")" && mkdir -m 700 -- "$update_backup_dir"; } ||
    fail_with backup-space retry "Could not create the backup folder ${update_backup_dir}. Check that its parent folder is writable by this user, or set ORBIT_BACKUP_DIR to a folder that is, then run the update again."
}

# refuse_without_sizes
#
# After the plan run, so the engine's own refusals (a folder that is not a
# deployment, say) come first: an update with no sizes line (the measuring
# one-off printed none, or, when readiness was never reached, the database
# did not answer) or an unreadable one stops here, before the plan line. An
# update the menu chose has had those refusals in its choosing run, so it
# stops here before its plan run (#2001).
refuse_without_sizes() {
  [[ "$update_sizes_state" != ok ]] || return 0
  installer_ui_phase=backup
  installer_ui_component=backup
  [[ "$update_sizes_state" != unreadable ]] || refuse_backup backup-space "$backup_sizes_unreadable" "$forward_sizes_unreadable"
  # The database answered, so the measuring ran but gave no sizes.
  [[ "$update_readiness_ready" != 1 ]] || refuse_backup backup-space "$backup_sizes_not_measured" "$forward_sizes_not_measured"
  refuse_backup backup-failure "$backup_database_not_running" "$forward_database_not_running"
}

# --- retiring the SMTP lines (#1817) ----------------------------------------
#
# #1629 moved outgoing mail into Orbit's Mail settings and imports the SMTP_*
# lines once; an update finishes that migration. The pattern is a one-shot
# migration completed by the tool that owns the folder, gated on a durable
# done-marker (`orbit mail-sending-status`, read through `compose exec -T`
# like the readiness probes), each step idempotent: every file is written to a
# temporary file beside it and renamed over it, and a step record
# ($smtp_retirement_record) says how far a retirement got, so a crash between
# steps resumes on the next run. repair.sh's retire-smtp-lines runs the same
# steps (it is standalone, so the code is a same-shape copy).
#
# Order: copy the lines the rewrite removes or changes into an undo copy (the
# SMTP_* lines except SMTP_PASSWORD=, and a COMPOSE_FILE line naming the
# overlay; nothing else of .env-orbit), rewrite it without the SMTP_* keys and
# without the mail overlay in COMPOSE_FILE, start the stack on it and wait
# until it is ready, then delete the overlay and .orbit-secrets/smtp-password.
# Nothing the running stack mounts goes before the stack stops mounting it.
# The secret is deleted, never copied (owner decision, 2026-11-13). Unsure at
# any point: leave everything as it is; the next update asks again.
#
# The undo copy lasts only until the change is confirmed (#1834, owner
# decision 10a, 2026-11-14): once the secret is gone, `orbit
# mail-sending-status` is asked again, and a usable answer removes the copy,
# its folder when nothing else is in it, and the step record. Otherwise the
# copy and the record stay, one line names the copy, and the next run asks
# again and removes them, never making a new copy. The record names the copy's
# folder (copy=orbit-install-backups/<name>).
readonly smtp_retirement_record=".orbit-smtp-retirement"
# Written into the undo copy's folder before the copy, naming that folder, so
# a run killed before the step record leaves a copy the next run can adopt
# (#1834 slice 4); a dated folder without it is never taken for one.
readonly smtp_copy_marker=".orbit-smtp-undo"
readonly smtp_secret_file=".orbit-secrets/smtp-password"
readonly smtp_overlay_file="docker-compose.mail.yml"
readonly mail_sending_status_timeout_seconds=30
readonly smtp_completion_line="Outgoing mail: SMTP credentials were migrated to Orbit's mail settings. They were removed from .env-orbit and deleted from the secrets folder."

# smtp_env_rewrite <retire|backup> < .env-orbit > copy
#
# retire: drops the SMTP_* keys (src/lib/config-contract.ts's list) and the
# mail overlay's entry in COMPOSE_FILE; commented lines and every other line
# are copied byte for byte (a CR included). backup: keeps only the lines
# retire drops or rewrites, as they were (#1834): the SMTP_* lines except
# SMTP_PASSWORD=, and a COMPOSE_FILE line naming the overlay. Exits 3, writing
# nothing usable, when a COMPOSE_FILE line naming the overlay is not a plain
# colon-separated list or would be left empty.
smtp_env_rewrite() {
  awk -v mode="$1" '
    BEGIN { keys["SMTP_HOST"]; keys["SMTP_PORT"]; keys["SMTP_SECURITY"]; keys["SMTP_USER"]
            keys["SMTP_PASSWORD"]; keys["SMTP_PASSWORD_FILE"]; keys["SMTP_FROM"]; refused = 0 }
    {
      key = $0; sub(/=.*/, "", key)
      if (index($0, "=") == 0) key = ""
      if (mode == "backup") {
        if ((key in keys && key != "SMTP_PASSWORD") || (key == "COMPOSE_FILE" && $0 ~ /docker-compose\.mail\.yml/)) print
        next
      }
      if (key in keys) next
      if (key == "COMPOSE_FILE" && $0 ~ /docker-compose\.mail\.yml/) {
        cr = ""; value = substr($0, 14)
        if (value ~ /\r$/) { cr = "\r"; value = substr(value, 1, length(value) - 1) }
        if (value !~ /^[A-Za-z0-9._\/:-]+$/) { refused = 1; exit 3 }
        n = split(value, parts, ":"); kept = ""
        for (i = 1; i <= n; i++) {
          if (parts[i] == "docker-compose.mail.yml" || parts[i] == "./docker-compose.mail.yml" || parts[i] == "") continue
          kept = (kept == "" ? parts[i] : kept ":" parts[i])
        }
        if (kept == "") { refused = 1; exit 3 }
        print "COMPOSE_FILE=" kept cr
        next
      }
      print
    }
    END { if (refused) exit 3 }
  '
}

smtp_lines_present() {
  grep -qE '^SMTP_(HOST|PORT|SECURITY|USER|PASSWORD|PASSWORD_FILE|FROM)=' "$environment_file" 2>/dev/null
}

smtp_overlay_listed() {
  grep -qE '^COMPOSE_FILE=.*docker-compose\.mail\.yml' "$environment_file" 2>/dev/null
}

# ensure_smtp_secret_placeholder (#1789 D-S3)
#
# The retired mail overlay still declares .orbit-secrets/smtp-password as a
# Compose secret file, so while COMPOSE_FILE lists it Compose refuses to
# start without that file. Dropping the secret from the overlay would lose
# the password on Orbit's one-time import, so instead a missing file is made
# again, empty, mode 0600 and owned like its folder (Orbit reads an empty
# password as unusable, as it did a missing one). An existing file, or
# anything at the path, is never touched: the create is exclusive.
ensure_smtp_secret_placeholder() {
  local secrets_folder="${smtp_secret_file%/*}"
  smtp_overlay_listed || return 0
  [[ ! -e "$smtp_secret_file" && ! -L "$smtp_secret_file" ]] || return 0
  [[ -d "$secrets_folder" && ! -L "$secrets_folder" ]] || return 0
  if ! ( set -C; umask 077; : > "$smtp_secret_file" ) 2>/dev/null; then
    [[ -e "$smtp_secret_file" || -L "$smtp_secret_file" ]] ||
      printf 'Orbit installer: %s is missing and could not be made again (empty); Compose may refuse to start while COMPOSE_FILE lists docker-compose.mail.yml.\n' "$smtp_secret_file" >&2 || true
    return 0
  fi
  chmod 600 -- "$smtp_secret_file" 2>/dev/null || true
  if ((EUID == 0)); then
    chown --reference="$secrets_folder" -- "$smtp_secret_file" 2>/dev/null || true
  fi
}

# What an update retires. The overlay file alone does not count: it is a
# deployment asset this update has just laid again, and with nothing naming it
# it is inert, so a retired deployment's next update changes nothing.
smtp_retirement_due() {
  smtp_lines_present || smtp_overlay_listed ||
    [[ -e "$smtp_secret_file" || -L "$smtp_secret_file" || -e "$smtp_retirement_record" ]]
}

# The gate: exactly one answer from the closed vocabulary, exit 0, and a
# source of imported or ui. A missing command (an older image), a stopped
# container, a timeout or any other answer: the gate does not hold.
mail_sending_gate_holds() {
  local answer
  # At most 257 bytes are read; the sentinel keeps the trailing newlines $(...)
  # would strip, so an answer over 256 bytes is refused.
  answer="$(set -o pipefail
    { timeout --signal=TERM --kill-after=1s "${mail_sending_status_timeout_seconds}s" \
      docker compose --project-name "$compose_project_name" --env-file "$environment_file" \
      exec -T orbit-app node /opt/orbit/cli/orbit.js mail-sending-status </dev/null 2>/dev/null; } |
      head -c 257 && printf x)" || return 1
  answer="${answer%x}"
  ((${#answer} <= 256)) || return 1
  answer="${answer%$'\n'}"
  [[ "$answer" =~ ^mail-sending\ source=(imported|ui|none)\ imported-from-environment=(true|false)$ ]] || return 1
  [[ "${BASH_REMATCH[1]}" != none ]]
}

# The undo copy's folder, relative to the deployment folder, once made or read
# back from the step record; empty when none is known. The step, as read back.
smtp_copy_dir=""
smtp_record_step=""

# smtp_write_record <step>: the step record, written beside its target and
# renamed; it names the undo copy's folder when one is known. #1848: a
# unique mktemp name beside it, never the old fixed .tmp name.
smtp_write_record() {
  local tmp=""
  if tmp="$(mktemp "${smtp_retirement_record}.XXXXXX")" &&
    ( umask 077 && { printf 'step=%s\n' "$1" && if [[ -n "$smtp_copy_dir" ]]; then printf 'copy=%s\n' "$smtp_copy_dir"; fi; } > "$tmp" ) &&
    chmod 600 -- "$tmp" &&
    mv -f -- "$tmp" "$smtp_retirement_record"; then
    return 0
  fi
  [[ -z "$tmp" ]] || rm -f -- "$tmp"
  return 1
}

# smtp_read_record: sets $smtp_record_step and $smtp_copy_dir from the step
# record. A copy= line naming anything but a dated folder directly inside
# orbit-install-backups is ignored, so nothing outside it is ever removed.
smtp_read_record() {
  local entry
  smtp_record_step=""
  smtp_copy_dir=""
  if [[ ! -f "$smtp_retirement_record" || -L "$smtp_retirement_record" ]]; then return 0; fi
  while IFS= read -r entry || [[ -n "$entry" ]]; do
    if [[ "$entry" == step=* ]]; then
      smtp_record_step="${entry#step=}"
    elif [[ "$entry" =~ ^copy=(orbit-install-backups/[0-9]{8}T[0-9]{6}Z(-repair)?(-[2-9])?)$ ]]; then
      smtp_copy_dir="${BASH_REMATCH[1]}"
    fi
  done < "$smtp_retirement_record"
  return 0
}

# smtp_discard_copy: the change is confirmed. Removes the files the
# retirement wrote into the undo copy's folder (.env-orbit's lines and its
# temporary file, the copy marker and its temporary file and, from repair.sh,
# the overlay and the temporary files a killed repair left, #1848 FR-S1b,
# #1915 O-F1), the folder when
# nothing else is in it, then the step record. Anything else in the folder
# stays.
smtp_discard_copy() {
  local saved_options entry status=0
  if [[ -n "$smtp_copy_dir" && ! -L orbit-install-backups && -d "$smtp_copy_dir" && ! -L "$smtp_copy_dir" ]]; then
    rm -f -- "$smtp_copy_dir/.env-orbit" "$smtp_copy_dir/$smtp_overlay_file" "$smtp_copy_dir/$smtp_copy_marker" \
      "$smtp_copy_dir/.env-orbit.smtp-copy.tmp" || return 1
    saved_options="$(shopt -p nullglob)" || true
    shopt -s nullglob
    for entry in "$smtp_copy_dir"/.env-orbit.smtp-copy.?????? "$smtp_copy_dir/$smtp_overlay_file".smtp-copy.?????? \
      "$smtp_copy_dir/$smtp_copy_marker".??????; do
      if smtp_copy_tmp_name "${entry##*/}"; then rm -f -- "$entry" || status=1; fi
    done
    eval "$saved_options"
    [[ "$status" == 0 ]] || return 1
    rmdir -- "$smtp_copy_dir" 2>/dev/null || true
  fi
  rm -f -- "$smtp_retirement_record"
}

# smtp_find_orphan_copy: with no step record, the newest dated folder in
# orbit-install-backups whose copy marker is a regular file naming that same
# folder is a killed run's undo copy; sets $smtp_copy_dir to it. A folder
# without the marker (a hand-made one included), with a symlinked marker, or
# whose copy is a link or not a file, is never taken.
smtp_find_orphan_copy() {
  local saved_options folder name marker found=""
  smtp_copy_dir=""
  [[ -d orbit-install-backups && ! -L orbit-install-backups ]] || return 1
  saved_options="$(shopt -p nullglob dotglob)" || true
  shopt -s nullglob
  shopt -u dotglob
  for folder in orbit-install-backups/*; do
    name="${folder#orbit-install-backups/}"
    [[ "$name" =~ ^[0-9]{8}T[0-9]{6}Z(-repair)?(-[2-9])?$ && -d "$folder" && ! -L "$folder" ]] || continue
    marker="$folder/$smtp_copy_marker"
    [[ -f "$marker" && ! -L "$marker" && "$(head -c 128 -- "$marker")" == "copy=$folder" ]] || continue
    if [[ -L "$folder/.env-orbit" ]] || { [[ -e "$folder/.env-orbit" ]] && [[ ! -f "$folder/.env-orbit" ]]; }; then
      continue
    fi
    found="$folder"
  done
  eval "$saved_options"
  [[ -n "$found" ]] || return 1
  smtp_copy_dir="$found"
}

# smtp_write_copy <folder>: the undo copy of the lines the retirement removes
# from .env-orbit, written to a temporary file in <folder> and renamed over
# <folder>/.env-orbit, so an existing copy (a hard link included) is
# replaced, never written through (#1834). #1848: the temporary file has a
# unique mktemp name, as repair.sh's FIX-S1 does; the old fixed .tmp name is
# never opened, followed or removed here.
smtp_write_copy() {
  local tmp="" saved_options entry
  # A run killed mid-copy leaves its mktemp file; an adopted folder's go
  # first so it keeps one copy. The old fixed .tmp name is not matched.
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  for entry in "$1"/.env-orbit.smtp-copy.??????; do
    if smtp_copy_tmp_name "${entry##*/}" && [[ -f "$entry" && ! -L "$entry" ]]; then rm -f -- "$entry"; fi
  done
  eval "$saved_options"
  if tmp="$(mktemp "$1/.env-orbit.smtp-copy.XXXXXX")" &&
    ( umask 077 && smtp_env_rewrite backup < "$environment_file" > "$tmp" ) &&
    chmod 600 -- "$tmp" &&
    mv -f -- "$tmp" "$1/$environment_file"; then
    return 0
  fi
  [[ -z "$tmp" ]] || rm -f -- "$tmp"
  return 1
}

# smtp_confirm_or_keep: after the secret is gone, asks the gate again.
# Usable: the undo copy and the record go. Otherwise both stay, and one line
# names the copy; the next update asks again.
smtp_confirm_or_keep() {
  local copy="${target_dir}/${smtp_copy_dir}/.env-orbit"
  if ! stopping && mail_sending_gate_holds; then
    smtp_discard_copy && return 0
    printf 'Orbit installer: outgoing mail: the undo copy %s could not be removed; the next update tries again.\n' "$copy" >&2 || true
    return 0
  fi
  if [[ -n "$smtp_copy_dir" && -f "$smtp_copy_dir/.env-orbit" ]]; then
    printf 'Orbit installer: outgoing mail: the undo copy %s was kept, because mail sending could not be confirmed after the SMTP password file was deleted; the next update removes it once it is.\n' "$copy" >&2 || true
  fi
}

# smtp_retirement_note <why>: one line to stderr; nothing was deleted.
smtp_retirement_note() {
  printf 'Orbit installer: outgoing mail: %s The SMTP password file was kept; the next update tries again.\n' "$1" >&2 || true
}

# Waits, quietly and bounded, for the database and the application after the
# retirement's restart.
smtp_wait_ready() {
  local deadline=$((SECONDS + 10#$readiness_timeout_seconds))
  while :; do
    ! stopping || return 1
    probe_database_health && probe_application_health && return 0
    ((SECONDS < deadline)) || return 1
    run_interruptibly sleep "$((10#$readiness_poll_seconds))" || return 1
  done
}

# #1855: the retirement holds the backup/restore lock that backup.sh,
# restore.sh, the engine's export and repair.sh take (the shared flock
# pattern), taken as repair.sh's acquire_backup_restore_lock takes it, in the
# backups folder worked out as they work it out. Held from before the first
# change until the confirmation and the step-record removal are done.
smtp_lock_fd=""
smtp_backup_restore_lock_path() {
  local dir="${ORBIT_BACKUP_DIR:-$target_dir/backups}"
  [[ "$dir" == /* ]] || dir="$target_dir/$dir"
  printf '%s/.orbit-backup-restore.lock' "$dir"
}

# smtp_take_backup_restore_lock: 0 with the lock on $smtp_lock_fd (or with no
# flock on PATH, said once); 1 with one stdout line when the retirement must
# wait: the lock is held, or its file is unusable (never opened, followed or
# replaced: a missing one is created only with O_EXCL, noclobber).
smtp_take_backup_restore_lock() {
  local lock fd status=0 words esc=$'\033'
  lock="$(smtp_backup_restore_lock_path)"
  if ! command -v flock >/dev/null 2>&1; then
    printf 'Orbit installer: flock is not installed, so the old mail settings are being retired without the backup/restore lock; make sure no backup, restore or Repair run is going on.\n' || true
    return 0
  fi
  local unusable="Orbit installer: the backup/restore lock at ${lock} can't be used (a link, not a regular file, unreadable, or it can't be created), so the old mail settings were left in place; the next update or Repair run will retire them."
  if [[ ! -e "$lock" && ! -L "$lock" ]]; then
    ( umask 077 && mkdir -p -- "${lock%/*}" && set -C && : > "$lock" ) 2>/dev/null || true
  fi
  if [[ -L "$lock" || ! -f "$lock" || ! -r "$lock" ]] || ! { exec {fd}<"$lock"; } 2>/dev/null; then
    printf '%s\n' "$unusable" || true
    return 1
  fi
  # Swapped for a link between the test and the open: let it go untouched.
  if [[ -L "$lock" || ! "/dev/fd/$fd" -ef "$lock" ]]; then
    exec {fd}<&-
    printf '%s\n' "$unusable" || true
    return 1
  fi
  # flock's words kept: exit 1 with none is a holder; with words (an
  # unsupported filesystem) it is untestable, as repair.sh reads it.
  words="$(flock -n -x "$fd" 2>&1 >/dev/null)" || status=$?
  if [[ "$status" == 0 ]]; then
    smtp_lock_fd="$fd"
    return 0
  fi
  exec {fd}<&-
  if [[ "$status" == 1 && -z "$words" ]]; then
    printf 'Orbit installer: a backup, restore or Repair run is using the backups folder, so the old mail settings were left in place; the next update or Repair run will retire them.\n' || true
  else
    # One bounded, control-free line, as repair.sh's lock_words_excerpt makes it.
    words="$(printf '%s' "$words" | LC_ALL=C sed -E "s|${esc}\\[[0-9;?]*[ -/]*[@-~]||g" |
      LC_ALL=C tr '\r\n\t' '   ' | LC_ALL=C tr -d '\000-\037\177' | LC_ALL=C tr -s ' ' |
      LC_ALL=C sed -E 's/^ +| +$//g' | { head -c 200; cat >/dev/null; })"
    [[ -n "$words" ]] || words="exit status $status"
    printf 'Orbit installer: the backup/restore lock at %s could not be tested (flock said: %s), so the old mail settings were left in place; the next update or Repair run will retire them.\n' "$lock" "$words" || true
  fi
  return 1
}

smtp_release_backup_restore_lock() {
  [[ -z "$smtp_lock_fd" ]] || exec {smtp_lock_fd}<&-
  smtp_lock_fd=""
}

# smtp_sweep_retire_tmp: removes the .env-orbit.retire-smtp.<6> files a
# killed retirement left (#1901 O-R3); they hold the SMTP lines. Run with the lock where flock exists;
# without it a live one may go too, which only fails that run's rename. Only exact-name regular files go.
smtp_sweep_retire_tmp() {
  local saved_options entry LC_ALL=C
  saved_options="$(shopt -p nullglob)" || true
  shopt -s nullglob
  for entry in "$environment_file".retire-smtp.??????; do
    [[ "$entry" =~ ^\.env-orbit\.retire-smtp\.[A-Za-z0-9]{6}$ && -f "$entry" && ! -L "$entry" ]] || continue
    rm -f -- "$entry" || true
  done
  eval "$saved_options"
}

retire_smtp_lines() {
  [[ "$target_was_empty" != 1 ]] || return 0
  smtp_retirement_due || return 0
  ! stopping || return 0
  mail_sending_gate_holds || return 0
  smtp_take_backup_restore_lock || return 0
  retire_smtp_steps
  smtp_release_backup_restore_lock
}

# The retirement itself, under the lock retire_smtp_lines took.
retire_smtp_steps() {
  smtp_sweep_retire_tmp
  smtp_read_record

  # A retirement that finished but was not confirmed: the gate holds now, so
  # its undo copy goes; nothing new is copied.
  if [[ "$smtp_record_step" == retired ]] && ! smtp_lines_present && ! smtp_overlay_listed &&
    [[ ! -e "$smtp_secret_file" && ! -L "$smtp_secret_file" ]]; then
    smtp_discard_copy ||
      printf 'Orbit installer: outgoing mail: the undo copy %s could not be removed; the next update tries again.\n' "${target_dir}/${smtp_copy_dir}/.env-orbit" >&2 || true
    return 0
  fi

  # 1. The undo copy, once per retirement: a resumed run keeps the first
  # copy, the one taken before anything changed. The marker naming the copy
  # goes first, then the copy, then the step record (#1834 slice 4): a run
  # killed before the record leaves a marked folder, which the next run
  # adopts, rewriting the copy while .env-orbit still holds the SMTP lines,
  # so there is never a second copy.
  if [[ ! -e "$smtp_retirement_record" ]]; then
    if smtp_find_orphan_copy; then
      if { smtp_lines_present || smtp_overlay_listed; } && ! smtp_write_copy "$smtp_copy_dir"; then
        smtp_retirement_note "the SMTP lines were left in .env-orbit: a backup of it could not be made."
        return 0
      fi
    else
      [[ -n "$backup_root" ]] || backup_root="${target_dir}/orbit-install-backups"
      if ! prepare_backup_dir optional 2>/dev/null ||
        ! ( umask 077 && printf 'copy=%s\n' "${backup_dir#"$target_dir"/}" > "${backup_dir}/${smtp_copy_marker}" ) ||
        ! smtp_write_copy "$backup_dir"; then
        smtp_retirement_note "the SMTP lines were left in .env-orbit: a backup of it could not be made."
        return 0
      fi
      smtp_copy_dir="${backup_dir#"$target_dir"/}"
    fi
    smtp_write_record backed-up || { smtp_retirement_note "the SMTP lines were left in .env-orbit: the step record could not be written."; return 0; }
  fi
  if smtp_lines_present || smtp_overlay_listed; then
    # #1848: a unique name beside the file (mktemp, as repair.sh does), then
    # the same-folder rename; a fixed name could meet another run's file.
    local retire_tmp=""
    if ! retire_tmp="$(mktemp "${environment_file}.retire-smtp.XXXXXX")" ||
      ! ( umask 077 && smtp_env_rewrite retire < "$environment_file" > "$retire_tmp" ) ||
      ! chmod 600 -- "$retire_tmp" ||
      ! mv -f -- "$retire_tmp" "$environment_file"; then
      [[ -z "$retire_tmp" ]] || rm -f -- "$retire_tmp"
      smtp_retirement_note "the SMTP lines were left in .env-orbit: its COMPOSE_FILE line could not be rewritten safely; remove docker-compose.mail.yml from it by hand."
      return 0
    fi
  fi

  # 2. Start the stack on the rewritten file; until it is up, the running
  # containers may still mount the secret.
  ! stopping || return 0
  local -a compose_argv
  compose_command_line
  if ! docker_reporting_whole "$compose_up_timeout_seconds" "${compose_argv[@]}" up -d --no-build; then
    note_why_not_running orbit-db orbit-app
    fail_with docker-host repair "Orbit could not be restarted after the SMTP lines were removed from .env-orbit; the SMTP password file was kept."
  fi
  if ! smtp_wait_ready; then
    stopping && return 0
    fail_with health-timeout repair "Orbit did not report ready after the SMTP lines were removed from .env-orbit; the SMTP password file was kept."
  fi
  smtp_write_record restarted || { smtp_retirement_note "the step record could not be written."; return 0; }

  # 3. Nothing mounts them now. The secret is deleted, never copied.
  rm -f -- "$smtp_overlay_file" "$smtp_secret_file" || { smtp_retirement_note "the SMTP password file could not be deleted."; return 0; }

  # 4. Done; the undo copy goes once Orbit confirms mail sending without the
  # secret (#1834).
  printf '%s\n' "$smtp_completion_line" || true
  smtp_write_record retired || true
  smtp_confirm_or_keep
}

name_earlier_originals
check_update_path "$release_manifest_path"

resolved_reference="${image_repository}@${manifest_digest}"
[[ "$resolved_reference" =~ ^[A-Za-z0-9._:/-]+@sha256:[0-9a-f]{64}$ ]] ||
  fail "The release manifest's image reference is not an immutable digest reference."
# #1988 rulings S and T: a dead rolling-back record is finished here, before
# the pull and before any engine run (the menu's choosing run refuses a
# folder holding a staging folder, and the guard is one); it needs nothing
# from the new image. #2028 case 6: a guard with no such record, or a
# rollback sign beside a record that would be set aside, refuses here.
if [[ "$requested_action" == update || -z "$requested_action" ]]; then
  # #2028: a no-way-back state, or a forward run to carry on, first.
  update_forward_probe
  [[ "$update_forward_pending" == 1 ]] || update_read_earlier_records probe
fi
docker_reporting docker pull --quiet "$resolved_reference" ||
  fail "Could not pull ${resolved_reference} named by the release manifest. If the image is private, authenticate with ${registry} first."

if ! inspect_output="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$resolved_reference" 2>/dev/null)"; then
  fail "Could not inspect ${resolved_reference} to confirm its digest."
fi

digest_confirmed=0
while IFS= read -r candidate; do
  if [[ "$candidate" == "$resolved_reference" ]]; then
    digest_confirmed=1
    break
  fi
done <<< "$inspect_output"
[[ "$digest_confirmed" == 1 ]] ||
  fail "The registry did not return an immutable digest matching ${resolved_reference} named by the release manifest."

if [[ "$cosign_usable" == 1 ]]; then
  if ! cosign verify "$resolved_reference" \
    --certificate-identity-regexp "$countersign_identity_regexp" \
    --certificate-oidc-issuer "$countersign_oidc_issuer" \
    > /dev/null 2>&1; then
    if [[ "$release_manifest_stable" == 1 ]]; then
      fail "cosign could not verify the countersignature on ${resolved_reference}; refusing on channel ${channel}."
    fi
    printf 'Orbit installer: no countersignature yet for %s; continuing with the release-manifest check only.\n' "$resolved_reference" >&2
  fi
fi

# The image records the exact source revision that produced it. That revision
# is identity evidence, not a download location: the deployment assets come
# out of this same digest (ADR-0019), so a compose file cannot drift from the
# image it configures and no commit id has to stay resolvable for an install
# to work.
if ! revision="$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$resolved_reference" 2>/dev/null)"; then
  fail "Could not inspect ${resolved_reference} for its source revision."
fi
[[ "$revision" =~ ^[0-9a-f]{40}$ ]] ||
  fail "The published image does not record the source revision that produced it."

if ! image_version="$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.version"}}' "$resolved_reference" 2>/dev/null)"; then
  fail "Could not inspect the published image for its semantic version."
fi
[[ "$image_version" =~ $semver_pattern ]] ||
  fail "The published image does not record a valid semantic version."
# A tag can be moved; the label inside a digest cannot. So when the operator
# pins a version tag, require the image's own embedded version to name that
# same release — an image parked at a version tag is not evidence that it is
# that version (ADR-0016).
if [[ "$channel" =~ $semver_pattern && "$image_version" != "$channel" ]]; then
  fail "The published image's embedded version (${image_version}) does not match the requested version tag (${channel})."
fi
readonly applied_digest="${resolved_reference##*@}"

# The image says where it keeps the assets it was built from. An image
# without that label predates ADR-0019 and cannot be installed from: there is
# nothing to extract, and the revision it names may no longer resolve. The
# label is read before the image is asked for its banner (#1016): an image
# built before ADR-0019 cannot render the banner either, and that failure
# reports a retryable registry fault, which sends an operator round a loop
# no retry can end. The supportability question is cheap, needs no
# container, and has the accurate answer.
readonly deployment_assets_root="/opt/orbit/deploy"
if ! bundled_assets_root="$(docker image inspect --format '{{index .Config.Labels "io.orbit.deployment-assets"}}' "$resolved_reference" 2>/dev/null)"; then
  fail "Could not inspect ${resolved_reference} for its bundled deployment assets."
fi
# This refusal can never succeed by retrying: the image was built before
# ADR-0019 and no later attempt against the same tag changes that. The
# default action for this phase is "retry" (default_failure_action), which
# would tell a consumer to loop forever (#1038); action=abort marks it
# terminal instead. install_ui is never loaded this early (load_installer_ui
# runs after assets are staged), so this raw fail() line bypasses
# installer-ui.sh's action vocabulary and abort is emitted verbatim — see
# #1038 for the launcher-side change still needed to treat it as terminal.
[[ -n "$bundled_assets_root" ]] ||
  fail_with image-registry abort "The published image was built before Orbit bundled its deployment assets and is not a supported install target (ADR-0016, ADR-0019)."
[[ "$bundled_assets_root" == "$deployment_assets_root" ]] ||
  fail "The published image records deployment assets somewhere other than ${deployment_assets_root}."
readonly bundled_assets_root

# Guarantee #69: before anything in the deployment changes, an update asks
# the running database whether this release's migrations would refuse.
check_update_readiness

installer_ui_event identity image running image-identity inspect
# Captured, then shown: a launcher that went away (a closed stdout) must not
# turn into a banner the image "could not render".
if ! banner="$(docker run --rm --entrypoint /opt/orbit/scripts/container-entrypoint.sh \
  "$resolved_reference" --banner)"; then
  fail "The resolved Orbit image could not render its canonical banner."
fi
printf '%s\n' "$banner" || true
installer_ui_event identity image completed image-identity verify

gather_host_facts
engine_host_identity

# The update's plan (#1984, the #1573 design's stage 2): a first engine run
# makes every check the update makes before its first write (and, on a
# terminal, asks the review screen's question) and stages nothing. A refusal
# here is the same refusal as a full run's, and nothing has changed yet.
# The plan line is the authoritative statement of what the run acts on.
# --install stays one engine run. A run whose action the engine's menu or
# auto-detect chooses is first a choosing run (--choose, #2001, replacing
# #1985 decision 1): an update it chooses ends at the choice, before the
# review, and goes on exactly as --update does (readiness, measuring, room
# check, plan run), so every update is room-checked before its one question
# and the engine never applies an update in a run that was not --planned;
# an install it chooses carries on in that same run.
engine_stage=""
engine_ran=0
menu_chosen=0
configure_asked=0
auto_outcome_read=0
if [[ -z "$requested_action" ]]; then
  snapshot_fresh_target
  run_engine choose
  engine_ran=1
  auto_outcome_read=0
  read_engine_outcome && auto_outcome_read=1
  if [[ "$auto_outcome_read" == 1 && "${engine_outcome[status]}" == ok && "${engine_outcome[choice]:-}" == 1 ]]; then
    # Only an update's choice, with no plan: a Configure's carries its scanner answer.
    [[ "${engine_outcome[action]:-}" == update && "$engine_status" == 0 && -z "${engine_outcome[plan]+set}" ]] &&
      [[ "${engine_outcome[configure]:-0}" != 1 || "${engine_outcome[scanner]:-}" =~ ^(on|off)$ ]] ||
      fail_with failure retry "The install engine returned a choice that is not an update's (exit status ${engine_status}); nothing was changed."
    # A choice changed nothing: a start record taken for a fresh install is
    # not needed.
    rollback_armed=0
    release_rollback_copies || true
    backup_dir=""
    rollback_snapshot_taken=0
    rollback_original_entries=()
    requested_action=update
    menu_chosen=1
    engine_ran=0
    # #2007: an update the menu chose meets the same host fact.
    refuse_separate_backups_mount
    # #1986: every update's backup is measured after a ready readiness
    # check. A folder without the applied stamp was not asked before the
    # menu chose; now it is known to be an update, it is.
    [[ "$update_readiness_ready" == 1 || "$update_database_down" == 1 ]] || check_update_readiness
    # What was chosen goes to the plan run: the folder-moved answer, and a
    # Configure's answers in the two variables only this script sets (a kept
    # local-model profile leaves the profile one unset). The caller's own
    # profile and scanner requests reach neither the plan run nor the apply run.
    [[ "${engine_outcome[recreate]:-0}" != 1 ]] || export ORBIT_INSTALL_FOLDER_MOVED=recreate
    if [[ "${engine_outcome[configure]:-0}" == 1 ]]; then
      configure_asked=1
      unset ORBIT_INSTALL_PROFILE ORBIT_INSTALL_SCANNER
      case "${engine_outcome[profile]:-}" in
        standard | processing) export ORBIT_INSTALL_CONFIGURE_PROFILE="${engine_outcome[profile]}" ;;
      esac
      export ORBIT_INSTALL_CONFIGURE_SCANNER="${engine_outcome[scanner]}"
    fi
  elif [[ "$auto_outcome_read" == 1 && "${engine_outcome[status]}" == ok && "${engine_outcome[fresh]:-}" != 1 ]]; then
    # Fail closed: a run with no action finishes only a fresh install. Any
    # other success (an update applied without a plan and a backup) goes no
    # further: Compose is not started and nothing here is rolled back.
    rollback_armed=0
    fail_with failure retry "The install engine reported a finished update from a run that was only to choose one, so Orbit's services were not changed. Run the update again."
  fi
  # Anything else (a fresh install this run finished, a failure, a stop, a
  # Repair choice or no outcome at all) is handled below, as for a run with
  # an action.
fi
if [[ "$requested_action" == update ]]; then
  # #2028: the forward run, which never returns; or, the state gone since
  # the probe, an ordinary update.
  [[ "$update_forward_pending" != 1 ]] || update_forward_main
  # #1988: a record an earlier run left, read first: a live one stops this
  # run, a dead one is resumed, refused or set aside. Nothing is changed
  # here but for ruling Q: under a backed-up record, an unfinished staging
  # folder is removed (not on a plan-only run).
  # #2023: first, a tombstone an earlier run's stopped removal left goes
  # (not on a plan-only run; an update only, so never a fresh install).
  [[ "$plan_only" == 1 ]] || update_remove_leftover_discards
  update_read_earlier_records
  # #2021: the database is down. Only an unfinished update that can be
  # carried on starts it: that takes no backup. A plan-only run starts nothing.
  if [[ "$update_database_down" == 1 ]]; then
    if [[ "$update_resume" == 1 && "$plan_only" != 1 ]]; then
      update_resume_start_database
    else
      refuse_update_database_down
    fi
  fi
  # #2028: the reading passed, so the update goes on: the setting's line now.
  [[ "$update_forward_not_needed_due" != 1 ]] || update_forward_say_not_needed
  if [[ "$update_resume" == 1 && "$plan_only" != 1 ]]; then
    update_claim_records
    update_say_resume
  fi
  # The backup's room (#1986), before the plan run: a refusal comes before
  # the review screen's question, and the figures go on that screen. The
  # measuring is its own step with no total time limit, after the image and host
  # facts. Every update, however chosen, is measured here: an update the
  # menu chose (#2001) after its choosing run, before its one plan run.
  room_saved_phase="$installer_ui_phase"
  room_saved_component="$installer_ui_component"
  measure_update_sizes
  [[ "$update_sizes_state" != ok ]] || check_backup_room
  installer_ui_phase="$room_saved_phase"
  installer_ui_component="$room_saved_component"
  # The choosing run has made the engine's own refusals already, so an
  # update the menu chose with no sizes, or unreadable ones, stops here,
  # before its plan run.
  [[ "$menu_chosen" != 1 ]] || refuse_without_sizes
  if [[ "$menu_chosen" == 1 && -n "${ORBIT_INSTALL_SCANNER+set}" ]]; then
    # The choosing run has said the caller's scanner request is ignored on an
    # update, so its plan run is not handed the request and does not say it
    # again; the apply run still is (#2001).
    menu_scanner_request="$ORBIT_INSTALL_SCANNER"
    unset ORBIT_INSTALL_SCANNER
    run_engine plan
    export ORBIT_INSTALL_SCANNER="$menu_scanner_request"
  else
    run_engine plan
  fi
  if ! read_engine_outcome; then
    if [[ "$engine_status" == 130 ]]; then
      flush_pending_ui_events
      update_say_still_unfinished
      exit 130
    fi
    fail_with failure retry "The install engine's plan stopped without reporting a result (docker run exit status ${engine_status}); nothing was changed."
  fi
  case "${engine_outcome[status]}" in
    ok)
      [[ "${engine_outcome[plan]:-}" == 1 && "$engine_status" == 0 ]] ||
        fail_with failure retry "The install engine did not return a plan for this update (exit status ${engine_status}); nothing was changed."
      ;;
    failed)
      installer_ui_phase="${engine_outcome[phase]:-host}"
      installer_ui_component="${engine_outcome[component]:-host}"
      fail_with "${engine_outcome[reason]:-failure}" "${engine_outcome[action]:-retry}" \
        "${engine_outcome[message]:-The install engine failed.}"
      ;;
    stopped)
      flush_pending_ui_events
      update_say_still_unfinished
      [[ "$engine_status" =~ ^(1|2|130)$ ]] || engine_status=1
      exit "$engine_status"
      ;;
    *)
      fail_with failure retry "The install engine did not return a plan for this update; nothing was changed."
      ;;
  esac
  # #1998, #2001: a Configure plan only when this run asked for one, and,
  # when it did, no other plan.
  if [[ "$configure_asked" == 1 && "${engine_outcome[configure]:-0}" != 1 ]]; then
    fail_with failure retry "The install engine returned a plan that is not the Configure this run asked for; nothing was changed."
  elif [[ "$configure_asked" != 1 && "${engine_outcome[configure]:-0}" == 1 ]]; then
    fail_with failure retry "The install engine returned a Configure plan this run did not ask for; nothing was changed."
  fi
  # No sizes, or unreadable ones (#1986): the update cannot take its backup.
  refuse_without_sizes
  # #1988 (note 72943): a resumed update's from and from-digest are the
  # release the interrupted update was leaving, from its record.
  if [[ "$update_resume" == 1 ]]; then
    plan_line="update plan folder=${engine_outcome[folder]} from=${update_resume_from_version} from-digest=${update_resume_from_digest}"
  else
    plan_line="update plan folder=${engine_outcome[folder]} from=${engine_outcome[from-version]} from-digest=${engine_outcome[from-digest]}"
  fi
  plan_line+=" to=${engine_outcome[to-version]} to-digest=${engine_outcome[to-digest]} backup-dir=${engine_outcome[backup-dir]}"
  rollback_room=no
  ((update_room_free < update_room_rollback_needs)) || rollback_room=yes
  # The versions the rollback's lines name (#1987 decision 7).
  update_plan_from="${engine_outcome[from-version]}"
  [[ "$update_resume" != 1 ]] || update_plan_from="$update_resume_from_version"
  update_plan_to="${engine_outcome[to-version]}"
  # #2020 O-F3: the volume the plan run saw, for update_settle_record_volume
  # only (no record write before it names it).
  update_plan_volume="${engine_outcome[database-volume]:-}"
  plan_line+=" needs=${update_room_needs} free=${update_room_free} rollback-room=${rollback_room}"
  # #1988: resume=yes when an interrupted update is carried on.
  if [[ "$update_resume" == 1 ]]; then plan_line+=" resume=yes"; else plan_line+=" resume=no"; fi
  # The rollback figure, then the settings the folder lacks (names only, in
  # the outcome's order), percent-encoded like the other values: the names
  # are [A-Z0-9_] by read_engine_outcome, so the space between them is the
  # only character that encoding changes.
  plan_missing_config="${engine_outcome[missing-config]:-}"
  plan_line+=" rollback-needs=${update_room_rollback_needs} missing-config=${plan_missing_config// /%20}"
  # #1988: a resumed update's recovery point, the record's backup, last.
  [[ "$update_resume" != 1 ]] || plan_line+=" backup=$(percent_encode "$update_resume_backup")"
  if ! printf '%s\n' "$plan_line"; then
    # A --plan run never exits 0 without its plan line.
    [[ "$plan_only" != 1 ]] || exit 1
  fi
  if [[ "$plan_only" == 1 ]]; then
    flush_pending_ui_events
    exit 0
  fi
  # #1988: this run's own record, the others read again and the dead ones
  # set aside (a resumed update did so before its plan run). A resumed
  # update is rolled back from here until healthy (#1987).
  if [[ "$update_resume" == 1 ]]; then
    # From here the rollback, not the exit, settles the database (#2021).
    update_started_database=0
    update_rollback_armed=1
  else
    update_claim_records
  fi
  # The plan passed: now the backup folder may be made (#1986).
  room_saved_phase="$installer_ui_phase"
  room_saved_component="$installer_ui_component"
  [[ "$update_resume" == 1 ]] || make_backup_dir
  installer_ui_phase="$room_saved_phase"
  installer_ui_component="$room_saved_component"
  if [[ "${engine_outcome[configure]:-0}" == 1 ]]; then
    # #1998: a Configure plan, made only after the menu's choosing run chose
    # Configure (#2001). Its answers go to the apply run in the two variables
    # only this script sets, from the plan; a kept local-model profile leaves
    # the profile one unset. The caller's own profile and scanner requests do
    # not reach that run.
    [[ "$configure_asked" == 1 && "${engine_outcome[scanner]:-}" =~ ^(on|off)$ ]] ||
      fail_with failure retry "The install engine returned a Configure plan this run did not ask for; nothing was changed."
    unset ORBIT_INSTALL_PROFILE ORBIT_INSTALL_SCANNER
    case "${engine_outcome[profile]}" in
      standard | processing) export ORBIT_INSTALL_CONFIGURE_PROFILE="${engine_outcome[profile]}" ;;
    esac
    export ORBIT_INSTALL_CONFIGURE_SCANNER="${engine_outcome[scanner]}"
  else
    # The apply run takes the plan's choices as the launcher passes them. A
    # local-model profile is only ever kept (ORBIT_INSTALL_PROFILE cannot name
    # it on an update), so it is kept by leaving the request unset.
    case "${engine_outcome[profile]}" in
      standard | processing) export ORBIT_INSTALL_PROFILE="${engine_outcome[profile]}" ;;
      *) unset ORBIT_INSTALL_PROFILE ;;
    esac
  fi
  [[ "${engine_outcome[recreate]:-0}" != 1 ]] || export ORBIT_INSTALL_FOLDER_MOVED=recreate
  engine_stage=apply
  # A deliberate exception to "the apply run is non-interactive": the plan
  # cannot ask for a missing setting and pass the answer on, because the OIDC
  # client secret cannot travel in the environment. So when the plan names
  # missing settings, the apply run gets the terminal, or the launcher's
  # machine-prompt pipe, as an update did before the plan stage, and asks
  # only for those. With neither, the plan run has already refused.
  if [[ -n "${engine_outcome[missing-config]:-}" ]] &&
    { [[ "${ORBIT_CONFIGURE_PROMPTS:-}" == machine ]] || has_controlling_terminal; }; then
    engine_stage=apply-ask
  fi
  # #1985: the update's own backup, taken and checked before the apply run;
  # a resumed one (#1988) has its record's.
  [[ "$update_resume" == 1 ]] || take_update_backup
fi

# The engine: everything that reads or writes the deployment (F1). It prints
# its own events and questions; what happened comes back in its outcome.
if [[ "$engine_ran" != 1 ]]; then
  snapshot_fresh_target
  run_engine "$engine_stage"
fi
# #1988: the copy a resumed apply run kept is the new files as they were.
if [[ -n "$update_resume_keep_dir" ]]; then rm -rf -- "$update_resume_keep_dir" 2>/dev/null || true; fi
if ! read_engine_outcome; then
  installer_ui_phase=configuration
  installer_ui_component=configuration
  # A fresh folder is rolled back like any other failure, staging directory
  # included, and the rollback's own report says whether the copy is kept.
  staging_note=""
  [[ "$rollback_armed" == 1 ]] ||
    staging_note=" A hard interruption leaves its staging directory for review: remove it, then rerun."
  # O-F5: an engine that ended having changed nothing here (cancelled at
  # its menu, or killed before its first write) leaves nothing to undo.
  if [[ "$rollback_armed" == 1 ]] && target_unchanged_since_snapshot; then
    rollback_armed=0
    if [[ "$engine_status" == 130 ]]; then
      flush_pending_ui_events
      exit 130
    fi
  fi
  fail_with failure retry "The install engine stopped without reporting a result (docker run exit status ${engine_status}); see the lines above.${staging_note}"
fi
# Without an outcome the engine may have committed, so the rollback stayed
# armed above. An outcome says: one that failed has rolled itself back, one
# that stopped changed nothing, and only a committed fresh install stays armed.
[[ "${engine_outcome[status]}" == ok && "${engine_outcome[fresh]:-}" == 1 ]] || rollback_armed=0
case "${engine_outcome[status]}" in
  ok)
    # The engine committed: from here a fresh install is rolled back on any
    # failure, this one included (#1456).
    [[ "${engine_outcome[fresh]:-}" != 1 ]] || rollback_armed=1
    # An update committed: an interrupt is recorded, not obeyed (#1518): the
    # step under way ends (a pull or a wait at once; `compose up` only by
    # itself), then the update is rolled back (#1987) and the run ends as
    # that step's failure, with the signal's exit status.
    if [[ "${engine_outcome[fresh]:-}" != 1 ]]; then
      trap 'stop_status=130' INT; trap 'stop_status=143' TERM; trap 'stop_status=129' HUP
      rolling_forward=1
      # #1987: an update's application wait is 300 s unless the setting says.
      [[ -n "${ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS:-}" ]] || app_readiness_timeout_seconds=300
    fi
    # #1985: the update's files are committed, the previous ones kept in
    # the record's folder.
    # #1988 ruling S: from here every write names the database volume.
    if [[ -n "$update_record" && "${engine_outcome[fresh]:-}" != 1 ]]; then
      update_settle_record_volume
    fi
    # A resumed record already `started` stays so (#1988): the earlier run's
    # new build may have changed the data.
    if [[ -n "$update_record" && "$update_record_state" != started ]] && ! update_write_record committed; then
      # #1990: a resumed update is rolled back from here, and that says the rest.
      [[ "$update_rollback_armed" != 1 ]] ||
        fail_with failure retry "The update's files were committed, but its record could not be written, so Orbit's services were not changed."
      fail_with failure retry "The update's files were committed, but its record could not be written, so Orbit's services were not changed; nothing was undone. Run the update again."
    fi
    # #1987: from here until healthy, any end of the run rolls the update back.
    [[ -z "$update_record" || "${engine_outcome[fresh]:-}" == 1 ]] || update_rollback_armed=1
    [[ "$engine_status" == 0 ]] ||
      fail_with failure retry "The install engine reported success but exited with status ${engine_status}."
    ;;
  failed)
    update_apply_changed_nothing
    # The engine has already rolled back, and handed the launcher its tree
    # on a configuration-failure; the terminal event is this script's.
    installer_ui_phase="${engine_outcome[phase]:-configuration}"
    installer_ui_component="${engine_outcome[component]:-configuration}"
    fail_with "${engine_outcome[reason]:-failure}" "${engine_outcome[action]:-retry}" \
      "${engine_outcome[message]:-The install engine failed.}"
    ;;
  stopped)
    # Cancelled (130), the terminal closed (1) or an answer was refused (2);
    # the engine said which, and nothing was changed.
    update_apply_changed_nothing
    flush_pending_ui_events
    [[ "$engine_status" =~ ^(1|2|130)$ ]] || engine_status=1
    exit "$engine_status"
    ;;
  repair)
    flush_pending_ui_events
    exit 3
    ;;
esac

# --- after the commit: Compose (F1's third phase) ---------------------------

# The files are committed by now. A failure from here on is never
# configuration-failure, which tells the launcher to reconfigure (#1227). On
# a fresh install it rolls the folder and Docker back (#1456); an update's
# committed files stay.
target_was_empty="${engine_outcome[fresh]}"
selected_profile="${engine_outcome[profile]}"
selected_scanner="${engine_outcome[scanner]:-on}"
load_installer_ui || fail_with failure retry "The deployment's installer UI helper is unavailable."

compose_project_name="$(read_environment_value COMPOSE_PROJECT_NAME 2>/dev/null)" ||
  fail_with failure retry "Could not read the deployment's Docker Compose project name; refusing to start Compose."
[[ "$compose_project_name" =~ ^[a-z0-9][a-z0-9_-]*$ ]] ||
  fail_with failure retry "Could not verify the configured Docker Compose project name; refusing to start Compose."

# Guarantee #17: the database volume this update attached to is still the
# one, and the only one, by that exact name. #2020 O-F3: an update with a
# record that reported none checks the record's settled name.
recheck_volume="${engine_outcome[database-volume]}"
if [[ -z "$recheck_volume" && -n "$update_record" && "${engine_outcome[fresh]:-}" != 1 ]]; then
  recheck_volume="$update_record_volume"
fi
if [[ -n "$recheck_volume" ]]; then
  recheck_list="$(docker volume ls --filter "name=^${recheck_volume}\$" --format '{{.Name}}' 2>/dev/null)" ||
    fail_with failure retry "Could not verify the existing Orbit database volume; refusing to start Compose."
  [[ "$recheck_list" == "$recheck_volume" ]] ||
    fail_with failure retry "The existing Orbit database volume changed during installation; refusing to start Compose."
fi

if [[ "${engine_outcome[model-pull]}" == 1 ]]; then
  model_pull_requested=1
  # The pull service reads OLLAMA_MODEL from .env-orbit itself (#1474).
  read_environment_value OLLAMA_MODEL >/dev/null 2>&1 ||
    fail_with failure retry "The confirmed local model could not be read from the configuration."
fi

export ORBIT_IMAGE="$resolved_reference"
installer_ui_phase=compose
installer_ui_component=compose
stop_point
ensure_smtp_secret_placeholder
if ! compose config --quiet >/dev/null 2>&1; then
  fail_with failure retry "Docker Compose configuration is invalid; review the named configuration fields and rerun."
fi
installer_ui_event compose compose completed compose-validation check
printf 'Orbit installer: configuration, OIDC discovery, and Docker Compose preflight passed; starting services.\n' || true

prepare_service_images
start_services
stop_disabled_scanner
stop_dropped_services
wait_for_deployment_readiness
retire_smtp_lines
prune_old_undo_copies || true

# Installed and ready: nothing after this is a reason to undo it.
rollback_armed=0
emit_completion_event() {
  installer_ui_phase=complete
  installer_ui_component=installer
  installer_ui_event complete installer completed deployment-ready complete
}
# Installed: a closed stdout only loses the screen, not the result. The
# screen comes before a model download (O-R2), and the run still ends with
# the complete event (docs/engine-events.md): after the download when there
# is one, else before the screen as always.
if [[ "$model_pull_deferred" == 1 ]]; then
  print_completion_screen || true
  run_deferred_model_pull
  emit_completion_event
else
  emit_completion_event
  print_completion_screen || true
fi
