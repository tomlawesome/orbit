#!/usr/bin/env bash
# Backup/restore acceptance drill. CI runs it nightly with --own-stack (its own
# throwaway deployment); without the flag it borrows the deployment .env-orbit
# names. It asserts the operator guarantees
# below, cited as Part 2 / script #entry in docs/installer-guarantees.md
# (issue #290 coverage map; the drill predates the catalogue, so citations
# are mapped per test function rather than per assertion):
#
#   run_valid_restore, assert_fixture_present   restore.sh #8 (single-transaction
#     apply), #9 (row-to-blob correspondence — post-restore data equivalence)
#   test_local_key_rejections                   restore.sh #6 (KEK fingerprint
#     match refused before any mutation; wrong and missing key)
#   make_corrupt_{manifest,hmac,checksum}_bundle  restore.sh #3, #6 (HMAC and
#     checksum chain re-verified before the bundle is trusted)
#   make_{missing,truncated,size_mismatch}* variants  restore.sh #9 (every
#     referenced object is present and intact)
#   make_extra_object_bundle                    restore.sh #9 (28e24e0c): an
#     object no row references is residue of an interrupted upload, swept
#     later, so restore accepts the bundle rather than refusing it
#   test_missing_crypto_metadata                restore.sh #9 (transient or
#     crypto-incomplete rows refuse a point-in-time restore)
#   test_journal_publication_failures           restore.sh #15-#17 (crash-safe
#     journal; late failure restores the previous journal)
#   test_ordinary_rollback, checkpoint recovery restore.sh #13, #14, #19, #20
#     (verified, durable, point-in-time checkpoint as the rollback target)
#   test_restore_during_maintenance             ADR-0013 decision 4 (#524): a
#     restore works while the instance is closed, and end-maintenance.sh
#     reopens it afterwards
#   recovery-bundle export/import path          export/import-recovery-bundle.sh
#     entries (Part 2)
#   test_import_with_missing_key                import-recovery-bundle.sh (#1420): a
#     bundle imports into a deployment whose live document key file is gone,
#     installs the bundle's key and leaves Orbit healthy on the backup's data.
#   test_restore_removes_post_backup_table      restore.sh #8 (#1316): a table
#     created after the backup point does not survive restoring it, Orbit
#     boots healthy and the restore does not roll back.
#   seed_real_document, assert_real_document_reads_back  #1199 (--own-stack
#     only): a real PNG uploaded through the app's own API, so the app encrypts
#     it under the document key, is downloaded through the app after every
#     valid restore and after the recovery-bundle import, and must read back
#     as the original bytes. The other fixtures are made-up ciphertext checked
#     by sha256 and row; this one proves a document decrypts.
#   assert_credential_fixture_present            restore.sh #49 (authentication
#     data and the revocation boundary, #917, ADR-0022 §6, ADR-0023 §7): a
#     local credential and an unconsumed setup token seeded before the backup
#     restore intact, and a session created after the backup point does not
#     survive restoring to before it existed.
#
# Usage: scripts/test-backup-restore.sh [--own-stack] [--group 1/2|2/2]
#        scripts/test-backup-restore.sh --list-scenarios [--group 1/2|2/2]
#
# In CI the GitLab job `backup_drill` (.gitlab-ci.yml, #1927) runs this with
# --own-stack, nightly only, on the privileged orbit-build runner, as two
# chunks, one --group each, on the image `build_image` built (#2167); a failure
# fails the nightly pipeline and `nightly_report` files it.
#
# --group runs one half of the scenarios with the whole set-up and clean-up
# around it; without it every scenario runs. --list-scenarios prints their
# names and needs no Docker. The log times each one.
#
# Ownership (#1241, #1273). By default this drill does NOT bring up a stack of
# its own: it runs against the deployment that ORBIT_ENV_FILE (default
# .env-orbit) names, which must already be running. The rest of this
# paragraph describes that borrowed path.
#
# --own-stack is how CI, and a clean local host, run it (#1273): the drill
# builds an image from this working tree (CI hands it the pipeline's), installs
# a throwaway deployment with install.sh into a `mktemp -d` target under its
# own Compose project (orbit-backup-drill,
# app on 127.0.0.1:3212, local registry on 5302), copies this checkout's
# backup, restore, recovery-bundle and end-maintenance scripts into it, and
# runs against that. It owns the whole stack, so teardown removes it all on
# every exit, as scripts/test-repair-journeys.sh does: `compose down --volumes
# --remove-orphans`, every container, volume and network carrying the
# project's label, the registry container and the target directory. The
# working-tree image and its registry tag stay, like repair-journeys' own.
# It refuses to start while any Orbit stack holds the fixed container names,
# and install.sh refuses while any volume ending orbit-db-data exists
# (docs/testing.md, "Local traps"). Environment values aimed
# at another deployment (ORBIT_ENV_FILE, ORBIT_BACKUP_DIR, ORBIT_BIND_ADDRESS,
# ORBIT_PORT, COMPOSE_FILE, COMPOSE_PROJECT_NAME) are
# ignored. ORBIT_BACKUP_DRILL_IMAGE=<ref> skips the build and tests that image.
#
#   Borrowed, never removed: the Compose project and its orbit-app and orbit-db
#   containers, every volume and network, the images, the live document KEK and
#   the backup directory itself. Nothing here runs `compose down`, removes a
#   volume, network or image, or deletes the deployment's data. The restore
#   steps rewind the database and documents to the backup the drill took at its
#   own start, which is the point of the drill.
#
#   The real document (#1199) needs an unclaimed instance to create its
#   administrator, so it is seeded only with --own-stack, whose fresh install
#   always is one; the borrowed path skips it and says so. Its administrator,
#   household and file go with the owned stack.
#
#   Owned, removed on every exit: the fixture rows (household, documents,
#   IMAP message, credential user and the post-backup session) and the three
#   fixture files in orbit-app; the backup bundle, the recovery bundle and the
#   maintenance-window bundle; the temp directory of corrupted-bundle variants;
#   the one-off container `compose run` starts for the HMAC refresh (named, so
#   it can be found).
#
#   Borrowed state it changes, and puts back: the live document KEK (swapped to
#   a wrong and then a missing key), the maintenance flag, a restore journal
#   left by a drill step that did not finish (`restore.sh --recover`), and a
#   stopped or unhealthy orbit-app (restarted).
#
# The teardown is one trap on EXIT, INT and TERM and runs exactly once; with
# --own-stack it removes the owned stack instead of putting a borrowed one
# back, and a failed run's evidence also keeps install.sh's log. A failed
# or interrupted run first copies compose state and logs, the restore journal
# and the failure reason to $ORBIT_EVIDENCE_ROOT/test-backup-restore-<timestamp>/
# (default ~/projects/.backups/orbit) and prints the path. A fixture-free
# deployment before the run is a fixture-free deployment after it.
set -Eeuo pipefail

repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_dir"
# shellcheck source=scripts/release-metadata-patterns.sh
source "${repo_dir}/scripts/release-metadata-patterns.sh"

# --- The scenarios (#2167) ---------------------------------------------------
#
# The one table of what the drill checks between exporting the recovery bundle
# and removing the fixtures, in the order it runs. A row is: group, name, then
# the command and its arguments. `$1` is the function each row is handed to:
# list_scenario prints it, run_scenario runs it. Group 1 comes first, so the two
# groups together are the table in order; every scenario ends with the
# deployment as it found it, which is what lets a group start anywhere. To
# rebalance the CI chunks, change the group of the rows at the boundary.
scenario_table() {
  "$1" 1 recovery-bundle-diagnostics test_recovery_bundle_diagnostics
  "$1" 1 missing-object bundle_case make_missing_object_bundle expect_preflight_rejection missing-object.tar 'missing ciphertext object'
  "$1" 1 missing-attachment-object bundle_case make_missing_attachment_object_bundle expect_preflight_rejection missing-attachment-object.tar 'missing held IMAP attachment object'
  "$1" 1 cross-table-duplicate bundle_case make_cross_table_duplicate_bundle expect_preflight_rejection cross-table-duplicate.tar 'cross-table duplicate object reference'
  "$1" 1 extra-object-accepted bundle_case make_extra_object_bundle expect_restore_acceptance extra-object.tar 'unreferenced ciphertext object'
  "$1" 1 truncated-object bundle_case make_truncated_object_bundle expect_preflight_rejection truncated-object.tar 'truncated ciphertext object'
  "$1" 1 size-mismatch bundle_case make_size_mismatch_bundle expect_preflight_rejection size-mismatch.tar 'size-mismatched ciphertext object'
  "$1" 1 corrupt-manifest bundle_case make_corrupt_manifest_bundle expect_preflight_rejection corrupt-manifest.tar 'corrupt manifest'
  "$1" 1 corrupt-hmac bundle_case make_corrupt_hmac_bundle expect_preflight_rejection corrupt-hmac.tar 'corrupt manifest authentication tag'
  "$1" 1 corrupt-checksum bundle_case make_corrupt_checksum_bundle expect_preflight_rejection corrupt-checksum.tar 'corrupt checksum'
  "$1" 1 invalid-database bundle_case make_invalid_database_bundle expect_preflight_rejection invalid-database.tar 'invalid database archive'
  "$1" 1 local-key-rejections test_local_key_rejections
  "$1" 1 missing-crypto-available test_missing_crypto_metadata available
  "$1" 1 missing-crypto-pending-deletion test_missing_crypto_metadata pending_deletion
  "$1" 1 incomplete-correspondence-query test_incomplete_correspondence_query
  "$1" 1 journal-publication-failures test_journal_publication_failures
  "$1" 1 ordinary-rollback test_ordinary_rollback
  "$1" 2 checkpoint-failure-recovery test_checkpoint_failure_recovery
  "$1" 2 hard-interruption-recovery test_hard_interruption_recovery
  "$1" 2 wrong-recovery-material test_wrong_recovery_material
  "$1" 2 import-with-missing-key test_import_with_missing_key
  "$1" 2 restore-removes-post-backup-table test_restore_removes_post_backup_table
  "$1" 2 restore-during-maintenance test_restore_during_maintenance
}

# bundle_case <make function> <expect function> <bundle file> <label>: build a
# variant of the backup, then restore it and expect the one answer.
bundle_case() {
  "$1"
  "$2" "$test_directory/$3" "$4"
}

scenario_group=""         # --group's value, 1/2 or 2/2; empty runs every scenario
scenario_current=""       # the scenario that is running, for a run that ends inside it
scenario_started=0
completed_scenarios=()    # what this run did, for the closing summary

scenario_selected() {
  [[ -z "$scenario_group" || "$1" == "${scenario_group%/*}" ]]
}

list_scenario() {
  if scenario_selected "$1"; then printf '%s\n' "$2"; fi
}

# The scenario runs as a plain statement in this shell. Not after `if`, `!`,
# `&&` or `||`, here or in any caller: bash switches `set -e` off for all that
# runs there, so a failing check inside the scenario would pass. Not in a
# subshell either: scenarios set globals the teardown reads (key_backup,
# maintenance_backup_path). So one that fails ends the run on the spot, and
# cleanup prints its seconds (report_unfinished_scenario).
run_scenario() {
  if ! scenario_selected "$1"; then return 0; fi
  scenario_current="$2"
  scenario_started=$SECONDS
  printf 'Orbit backup test: scenario %s: starting.\n' "$scenario_current" >&2
  shift 2
  "$@"
  printf 'Orbit backup test: scenario %s: passed in %s s.\n' "$scenario_current" "$((SECONDS - scenario_started))" >&2
  completed_scenarios+=("$scenario_current")
  scenario_current=""
}

report_unfinished_scenario() {
  printf 'Orbit backup test: scenario %s: did not pass; ended after %s s (exit status %s).\n' \
    "$scenario_current" "$((SECONDS - scenario_started))" "$1" >&2
}

# Names only what this run did: the scenarios that completed, and the import
# readback only when the import ran.
print_summary() {
  local names="" name import_note=""
  for name in ${completed_scenarios[@]+"${completed_scenarios[@]}"}; do
    names+="${names:+, }$name"
    if [[ "$name" == import-with-missing-key ]]; then import_note=' and after the recovery-bundle import'; fi
  done
  printf 'Orbit backup test: passed%s, %s scenarios: %s.\n' \
    "${scenario_group:+ (group $scenario_group)}" "${#completed_scenarios[@]}" "$names"
  if [[ "$real_document" == 1 ]]; then
    printf 'Orbit backup test: a real document uploaded through the app decrypted to its original bytes after every restore this run expected to succeed%s.\n' "$import_note"
  fi
}

readonly usage='usage: scripts/test-backup-restore.sh [--own-stack] [--group 1/2|2/2] [--list-scenarios]'
own_stack=0
list_scenarios=0
while (($#)); do
  case "$1" in
    --own-stack) own_stack=1 ;;
    --list-scenarios) list_scenarios=1 ;;
    --group)
      case "${2-}" in
        1/2 | 2/2) scenario_group="$2"; shift ;;
        *) printf "Orbit backup test: --group takes 1/2 or 2/2, not '%s' (%s)\n" "${2-}" "$usage" >&2; exit 2 ;;
      esac ;;
    *) printf 'Orbit backup test: unknown option %s (%s)\n' "$1" "$usage" >&2; exit 2 ;;
  esac
  shift
done
if [[ "$list_scenarios" == 1 ]]; then
  scenario_table list_scenario
  exit 0
fi

# The deployment the drill runs against: this checkout's, or with --own-stack
# the throwaway one it installs (#1273). own_stack_started is set just before
# the drill starts anything of its own in Docker, so a run that stops earlier
# -- including one refused because another stack holds the container names --
# never sweeps a project label it did not populate.
deploy_dir="$repo_dir"
own_workdir=""
own_stack_started=0
readonly own_project="orbit-backup-drill"
readonly own_registry_name="orbit-backup-drill-registry"
# Not the install harness's 5300/3210 nor repair-journeys' 5301/3211, so the
# ports never collide with theirs.
readonly own_registry_port=5302
readonly own_orbit_port=3212
readonly own_repository="backup-drill/orbit"
readonly own_issuer="https://oidc.backup-drill.invalid/application/o/orbit/"
if [[ "$own_stack" == 1 ]]; then
  # The owned stack answers to its own files and project only: a value
  # exported for another deployment must not point the drill, the scripts it
  # runs or Compose's interpolation at that deployment.
  unset ORBIT_ENV_FILE ORBIT_BACKUP_DIR ORBIT_BIND_ADDRESS ORBIT_PORT COMPOSE_FILE
  export COMPOSE_PROJECT_NAME="$own_project"
  own_workdir="$(mktemp -d "${TMPDIR:-/tmp}/orbit-backup-drill.XXXXXX")"
  deploy_dir="$own_workdir/$own_project"
  ORBIT_ENV_FILE="$deploy_dir/.env-orbit"
fi

readonly environment_file="${ORBIT_ENV_FILE:-.env-orbit}"
# The deployment's secrets sit in .orbit-secrets beside its environment file.
environment_directory="$(dirname -- "$environment_file")"
[[ "$environment_directory" == /* ]] || environment_directory="$deploy_dir/$environment_directory"
readonly secrets_directory="${environment_directory%/.}/.orbit-secrets"
readonly live_kek="$secrets_directory/document-kek"
readonly document_id="11111111-1111-4111-8111-111111111111"
readonly recovery_document_id="55555555-5555-4555-8555-555555555555"
readonly household_id="22222222-2222-4222-8222-222222222222"
readonly attachment_message_id="33333333-3333-4333-8333-333333333333"
readonly storage_key="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
readonly extra_storage_key="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
readonly attachment_storage_key="cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
readonly staging_storage_key="dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
readonly storage_path="/var/lib/orbit/documents/objects/aa/aa/${storage_key}.bin"
readonly attachment_storage_path="/var/lib/orbit/documents/objects/cc/cc/${attachment_storage_key}.bin"
readonly staging_path="/var/lib/orbit/documents/staging/${staging_storage_key}.bin"
# M7 slice 15 (#917): a local credential, an unconsumed setup token and a
# linked OIDC identity, seeded before the backup so the whole-database dump
# carries them (ADR-0022 section 6, ADR-0023 section 7 -- the revocation
# boundary). credential_session_id is deliberately inserted only *after* the
# backup is taken (see insert_post_backup_session_fixture below), so it
# proves the opposite: a session that exists only after the backup point
# does not survive a restore to before it existed.
readonly credential_user_id="66666666-6666-4666-8666-666666666666"
readonly credential_setup_token_id="77777777-7777-4777-8777-777777777777"
# #2172: a password-reset link beside it, whose send_confirmed is false (the
# setup one takes the column's default, true), so the column's value, not just
# its existence, is shown to survive.
readonly credential_reset_token_id="55555555-5555-4555-8555-555555555555"
readonly credential_reset_token_hash="8080808080808080808080808080808080808080808080808080808080808080"
readonly credential_identity_id="88888888-8888-4888-8888-888888888888"
readonly credential_session_id="99999999-9999-4999-8999-999999999999"
readonly credential_password_hash='$argon2id$v=19$m=19456,t=2,p=1$backuptestsalt$backuptesthashbackuptesthash'
readonly credential_setup_token_hash="6060606060606060606060606060606060606060606060606060606060606060"
readonly credential_identity_issuer="https://idp.backup-test.invalid/"
readonly credential_identity_subject="backup-drill-subject"
readonly credential_session_token_hash="7070707070707070707070707070707070707070707070707070707070707070"
# #1316: a table that exists only after the backup point, standing in for a
# later migration. Restoring the backup must remove it.
readonly post_backup_table="orbit_drill_post_backup_table"
backup_path=""
recovery_bundle_path=""
maintenance_backup_path=""
test_directory=""
key_backup=""
variant_directory=""
# Teardown state (#1241). `touched` is set before the drill first changes the
# deployment, so a run that fails a precondition never reaches for docker.
# `journal_at_start` records whether an unfinished restore journal already
# existed, so teardown only recovers one this run left behind.
restore_state_directory="${ORBIT_BACKUP_DIR:-$deploy_dir/backups}/.orbit-restore"
drill_run_container="orbit-backup-drill-$$"
touched=0
fixtures_seeded=0
fixtures_removed=0
maintenance_touched=0
maintenance_initial=""
journal_at_start=0
torn_down=0
failure_reason=""
last_error=""
evidence_dir=""
if [[ -f "$restore_state_directory/restore.journal" ]]; then journal_at_start=1; fi

fail() {
  failure_reason="$*"
  printf 'Orbit backup test: %s\n' "$*" >&2
  exit 1
}

# What a failed run needs to be diagnosed, copied before teardown changes the
# deployment (#1241). Compose state and logs only for a run that touched it.
collect_evidence() {
  local status="$1" root dir
  root="${ORBIT_EVIDENCE_ROOT:-${HOME:-/nonexistent}/projects/.backups/orbit}"
  dir="$root/test-backup-restore-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p -- "$root" && mkdir -m 700 -- "$dir" 2>/dev/null || return 1
  {
    printf 'exit_status=%s\nfailure_reason=%s\nlast_failed_command=%s\n' "$status" "$failure_reason" "$last_error"
    printf 'environment_file=%s\nbackup_directory=%s\n' "$environment_file" "${ORBIT_BACKUP_DIR:-$deploy_dir/backups}"
  } > "$dir/run-info.txt"
  if [[ "$touched" == 1 ]]; then
    compose ps -a > "$dir/compose-ps.txt" 2>&1 || true
    compose logs --no-color --timestamps --tail 500 orbit-app orbit-db > "$dir/compose.log" 2>&1 || true
    maintenance_active > "$dir/maintenance-active.txt" 2>&1 || true
  fi
  if [[ -f "$restore_state_directory/restore.journal" ]]; then
    cp -- "$restore_state_directory/restore.journal" "$dir/restore.journal" 2>/dev/null || true
  fi
  ls -laR -- "$restore_state_directory" > "$dir/restore-state-listing.txt" 2>&1 || true
  if [[ -n "$test_directory" ]]; then
    ls -la -- "$test_directory" > "$dir/test-directory-listing.txt" 2>&1 || true
  fi
  if [[ -n "$own_workdir" && -f "$own_workdir/install.log" ]]; then
    cp -- "$own_workdir/install.log" "$dir/install.log" 2>/dev/null || true
  fi
  evidence_dir="$dir"
}

# Put back what the drill changed in the deployment it borrows (#1241). Never
# removes the deployment or any of its data: only the drill's own fixtures, and
# state the drill moved (an unfinished restore, a stopped app, the maintenance
# flag).
restore_deployment() {
  local health_deadline

  if [[ "$journal_at_start" == 0 && -f "$restore_state_directory/restore.journal" ]]; then
    printf 'Orbit backup test: teardown: recovering the unfinished restore this run left.\n' >&2
    timeout 600 bash scripts/restore.sh --recover >/dev/null 2>&1 ||
      printf 'Orbit backup test: teardown: restore recovery failed; run: bash scripts/restore.sh --recover\n' >&2
  fi

  if ! health_check; then
    compose start orbit-app >/dev/null 2>&1 || true
    health_deadline=$((SECONDS + teardown_health_seconds))
    until health_check || (( SECONDS >= health_deadline )); do sleep 1; done
  fi

  if [[ "$maintenance_touched" == 1 && "$maintenance_initial" == f && "$(maintenance_active 2>/dev/null)" == t ]]; then
    timeout 300 bash scripts/end-maintenance.sh >/dev/null 2>&1 ||
      printf 'Orbit backup test: teardown: could not reopen the instance; run: bash scripts/end-maintenance.sh\n' >&2
  fi

  if [[ "$fixtures_seeded" == 1 && "$fixtures_removed" == 0 ]]; then
    remove_document_fixture >/dev/null 2>&1 || true
    remove_credential_fixture >/dev/null 2>&1 || true
    drop_post_backup_table >/dev/null 2>&1 || true
  fi
  # The one-off container `compose run` starts is named, so it is found by name
  # and nothing else of the deployment's is touched.
  timeout 60 docker rm -f -v "$drill_run_container" >/dev/null 2>&1 || true
}

# --- --own-stack: install, and remove, a throwaway deployment (#1273) -------
#
# Copied from scripts/test-repair-journeys.sh rather than shared with it: its
# install helpers read that harness's own globals and apply its CI healthcheck
# override, so sharing them would mean changing it. Same shape: a curl shim
# serving a fixture OIDC discovery document, a throwaway local registry
# holding the image, a release manifest naming the pushed digest, and
# install.sh run under this drill's own COMPOSE_PROJECT_NAME.

# Only one Orbit stack fits on a host: docker-compose.yml pins the container
# names. Refuse before starting anything, so teardown has nothing to remove.
refuse_foreign_stack() {
  local existing owner
  for existing in orbit orbit-postgres; do
    owner="$(docker inspect "$existing" --format '{{index .Config.Labels "com.docker.compose.project"}}' 2>/dev/null || true)"
    [[ -n "$owner" ]] || continue
    [[ "$owner" == "$own_project" ]] &&
      fail "a previous --own-stack run left '$existing' behind; remove it with: bash scripts/cleanup-stacks.sh --project $own_project --remove"
    fail "container '$existing' already exists, owned by Compose project '$owner'. Only one Orbit stack can run at a time; stop that one first."
  done
}

write_own_stack_shim() {
  mkdir -p "$own_workdir/shim"
  cat > "$own_workdir/discovery.json" <<EOF
{
  "issuer": "$own_issuer",
  "authorization_endpoint": "https://oidc.backup-drill.invalid/application/o/authorize/",
  "token_endpoint": "https://oidc.backup-drill.invalid/application/o/token/",
  "jwks_uri": "https://oidc.backup-drill.invalid/application/o/orbit/jwks/",
  "response_types_supported": ["code"],
  "code_challenge_methods_supported": ["S256"],
  "scopes_supported": ["openid", "profile", "email"],
  "id_token_signing_alg_values_supported": ["RS256"]
}
EOF
  cat > "$own_workdir/shim/curl" <<SHIM
#!/usr/bin/env bash
# Serves the fixture discovery document; every other URL fails closed, so an
# unexpected network dependency surfaces as a failure. Same option grammar as
# scripts/test-repair-journeys.sh's shim (curl 8.14.1).
set -Eeuo pipefail
discovery_url="${own_issuer}.well-known/openid-configuration"
output="" write_out="" url=""
refuse_option() {
  printf 'curl: option %s: is unknown\\n' "\$1" >&2
  exit 2
}
require_parameter() {
  printf 'curl: option %s: requires parameter\\n' "\$1" >&2
  exit 2
}
args=("\$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  case "\${args[i]}" in
    --output|-o)
      (( i + 1 < \${#args[@]} )) || require_parameter "\${args[i]}"
      output="\${args[i+1]}"; ((i++)) ;;
    --write-out|-w)
      (( i + 1 < \${#args[@]} )) || require_parameter "\${args[i]}"
      write_out="\${args[i+1]}"; ((i++)) ;;
    --header|-H|--connect-timeout|--max-time|-m|--max-filesize|--proto|--proto-redir|--retry|--resolve)
      (( i + 1 < \${#args[@]} )) || require_parameter "\${args[i]}"
      ((i++)) ;;
    --fail|-f|--silent|-s|--show-error|-S|--location|-L|--tlsv1.2|--tlsv1.3) ;;
    -*) refuse_option "\${args[i]}" ;;
    *) url="\${args[i]}" ;;
  esac
done
serve() {
  [[ -z "\$output" ]] || cp -- "\$1" "\$output"
  [[ -z "\$write_out" ]] || printf '200'
}
case "\$url" in
  "\$discovery_url") serve "$own_workdir/discovery.json" ;;
  *) [[ -z "\$write_out" ]] || printf '000'; exit 6 ;;
esac
SHIM
  chmod 755 "$own_workdir/shim/curl"
  # This image is built here or by the pipeline and never signed, so a host
  # cosign would refuse it (install.sh verifies only when cosign answers
  # `cosign version`). CI's
  # job image has no cosign; hide this host's so the install takes the same
  # path, and leave signature checks to the harnesses that test them.
  printf '#!/bin/sh\nexit 127\n' > "$own_workdir/shim/cosign"
  chmod 755 "$own_workdir/shim/cosign"
}

# install.sh accepts a non-empty target only as a pre-provisioned input
# holding exactly .env-orbit and .orbit-secrets.
make_own_stack_target() {
  rm -rf -- "$deploy_dir"
  mkdir -p -- "$deploy_dir/.orbit-secrets"
  chmod 700 "$deploy_dir/.orbit-secrets"
  printf 'backup-drill-client-secret\n' > "$deploy_dir/.orbit-secrets/oidc-client-secret"
  chmod 600 "$deploy_dir/.orbit-secrets/oidc-client-secret"
  {
    printf 'APP_URL=https://orbit.backup-drill.invalid\n'
    printf 'ORBIT_PORT=%s\n' "$own_orbit_port"
    printf 'ORBIT_BIND_ADDRESS=127.0.0.1\n'
    printf 'OIDC_ISSUER=%s\n' "$own_issuer"
    printf 'OIDC_CLIENT_ID=orbit-backup-drill\n'
    printf 'OIDC_CLIENT_SECRET_FILE=/run/orbit-secrets/orbit-oidc-client-secret\n'
    printf 'OIDC_CALLBACK_URL=https://orbit.backup-drill.invalid/api/auth/callback\n'
  } > "$deploy_dir/.env-orbit"
  chmod 600 "$deploy_dir/.env-orbit"
}

install_own_stack() {
  local image revision local_tag pushed_digest release_manifest owner script
  refuse_foreign_stack
  revision="$(git -C "$repo_dir" rev-parse HEAD)"
  if [[ -n "${ORBIT_BACKUP_DRILL_IMAGE:-}" ]]; then
    image="$ORBIT_BACKUP_DRILL_IMAGE"
  else
    image="orbit-backup-drill-local:$revision"
    printf 'Orbit backup test: building the working-tree image (this takes several minutes).\n' >&2
    # The development version, as the install acceptance harness stamps.
    docker build --quiet -t "$image" \
      --build-arg ORBIT_VERSION=v0.0.0 \
      --build-arg ORBIT_REVISION="$revision" \
      --build-arg ORBIT_CHANNEL=ci "$repo_dir" >/dev/null ||
      fail 'working-tree image build failed'
  fi

  # From here this run owns Docker objects that teardown must remove.
  own_stack_started=1
  docker rm -f -v "$own_registry_name" >/dev/null 2>&1 || true
  docker run -d --name "$own_registry_name" -p "127.0.0.1:$own_registry_port:5000" \
      "registry:3.1.2@sha256:be9a7062dd7e3316e5c0368e42740dc991a9ceb5d382317675a8738db0112af0" >/dev/null ||
    fail 'local registry did not start'
  local_tag="127.0.0.1:$own_registry_port/$own_repository:latest"
  docker tag "$image" "$local_tag"
  docker push --quiet "$local_tag" >/dev/null || fail 'push to the local registry failed'
  # install.sh needs a release manifest it can verify (ADR-0031 #7); hand it
  # one naming the digest this push just gave the registry.
  pushed_digest="$(
    docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$local_tag" |
      grep -m1 -F "127.0.0.1:$own_registry_port/$own_repository@"
  )" || true
  pushed_digest="${pushed_digest#*@}"
  [[ "$pushed_digest" =~ $ORBIT_DIGEST_PATTERN ]] ||
    fail "could not read the digest the local registry gave $local_tag"
  release_manifest="$own_workdir/orbit-release-manifest.json"
  bash "$repo_dir/scripts/ci/write-test-manifest.sh" \
    "$release_manifest" "127.0.0.1:$own_registry_port/$own_repository" "$pushed_digest" >/dev/null ||
    fail 'could not write the test release manifest'

  write_own_stack_shim
  make_own_stack_target

  printf 'Orbit backup test: installing a throwaway deployment as Compose project %s.\n' "$own_project" >&2
  (cd "$deploy_dir" && env PATH="$own_workdir/shim:$PATH" \
      COMPOSE_PROJECT_NAME="$own_project" \
      ORBIT_REGISTRY="127.0.0.1:$own_registry_port" ORBIT_REPOSITORY="$own_repository" \
      ORBIT_RELEASE_MANIFEST="$release_manifest" \
      bash "$repo_dir/scripts/install.sh" </dev/null) > "$own_workdir/install.log" 2>&1 ||
    { tail -n 30 "$own_workdir/install.log" >&2; fail 'install.sh failed; its log is kept with the evidence'; }

  # Prove the isolation rather than trust it: teardown removes this project's
  # volumes, so the wrong label would aim it at somebody else's stack.
  owner="$(docker inspect orbit-postgres --format '{{index .Config.Labels "com.docker.compose.project"}}' 2>/dev/null || true)"
  [[ "$owner" == "$own_project" ]] ||
    fail "the stack is not owned by $own_project (got '${owner:-none}'); refusing to continue"

  # The drill drives five scripts by relative path; a deployment carries only
  # backup.sh and restore.sh. Put this checkout's copies of all five in place,
  # so the drill exercises the working tree's scripts, as the borrowed path
  # does, against this deployment's own files.
  for script in backup restore export-recovery-bundle import-recovery-bundle end-maintenance; do
    install -m 755 -- "$repo_dir/scripts/$script.sh" "$deploy_dir/scripts/$script.sh" ||
      fail "could not place scripts/$script.sh in the throwaway deployment"
  done
}

# Removes everything --own-stack created (#1273): the same steps as
# scripts/test-repair-journeys.sh's cleanup, each bounded so a hung docker
# cannot hang the teardown. Docker is touched only once this run started
# something of its own there; the work directory goes either way.
remove_own_stack() {
  local label="label=com.docker.compose.project=$own_project"
  if [[ "$own_stack_started" == 1 ]]; then
    if [[ -f "$deploy_dir/.env-orbit" && -f "$deploy_dir/docker-compose.yml" ]]; then
      chmod 600 "$deploy_dir/.env-orbit" 2>/dev/null || true
      (cd "$deploy_dir" && timeout 300 docker compose --env-file .env-orbit down --volumes --remove-orphans >/dev/null 2>&1) || true
    fi
    timeout 60 docker rm -f -v "$own_registry_name" >/dev/null 2>&1 || true
    timeout 60 docker ps -aq --filter "$label" 2>/dev/null | xargs -r timeout 60 docker rm -f >/dev/null 2>&1 || true
    timeout 60 docker volume ls -q --filter "$label" 2>/dev/null | xargs -r timeout 60 docker volume rm >/dev/null 2>&1 || true
    timeout 60 docker network ls -q --filter "$label" 2>/dev/null | xargs -r timeout 60 docker network rm >/dev/null 2>&1 || true
  fi
  [[ -z "$own_workdir" ]] || rm -rf -- "$own_workdir" 2>/dev/null ||
    printf 'Orbit backup test: teardown: could not remove %s\n' "$own_workdir" >&2
}

# Teardown is the one exit path: EXIT runs it, and INT/TERM turn into an exit
# so the same trap runs it. `torn_down` makes it fire exactly once however the
# run ends, and signals are ignored while it runs so a second Ctrl-C cannot
# abandon it half way.
readonly teardown_health_seconds="${ORBIT_BACKUP_TEST_TEARDOWN_HEALTH_SECONDS:-60}"
cleanup() {
  local status=$?
  [[ "$torn_down" == 0 ]] || return 0
  torn_down=1
  trap '' INT TERM
  trap - ERR
  set +e +E +u
  if [[ -n "$scenario_current" ]]; then report_unfinished_scenario "$status"; fi
  printf 'Orbit backup test: teardown: starting (exit status %s)\n' "$status" >&2

  # Bounded: a hung docker must not hang the teardown.
  compose() { timeout 120 docker compose --env-file "$environment_file" "$@"; }

  if [[ "$status" -ne 0 ]]; then collect_evidence "$status"; fi

  if [[ -n "$key_backup" && -f "$key_backup" ]]; then
    mv -f -- "$key_backup" "$live_kek" || true
  fi
  # An owned stack is about to be removed whole, so there is nothing to put
  # back in it first.
  if [[ "$touched" == 1 && "$own_stack" != 1 ]]; then restore_deployment; fi
  [[ -z "$backup_path" ]] || rm -f -- "$backup_path"
  [[ -z "$recovery_bundle_path" ]] || rm -f -- "$recovery_bundle_path"
  [[ -z "$maintenance_backup_path" ]] || rm -f -- "$maintenance_backup_path"
  [[ -z "$test_directory" ]] || rm -rf -- "$test_directory"
  if [[ "$own_stack" == 1 ]]; then remove_own_stack; fi
  printf 'Orbit backup test: teardown: complete.\n' >&2
  if [[ -n "$evidence_dir" ]]; then
    printf 'Orbit backup test: evidence kept in: %s\n' "$evidence_dir" >&2
  fi
}
# bash runs a trap only after its foreground command ends. A terminal's Ctrl-C,
# a runner's cancel and `timeout` signal the whole process group, so that
# command dies with the script and the trap runs at once; on_signal also stops
# anything still running underneath. A signal sent to this one process alone
# is acted on when the command it is waiting for returns.
kill_descendants() {
  local child
  for child in $(pgrep -P "$1" 2>/dev/null || true); do
    kill_descendants "$child"
    kill -TERM "$child" 2>/dev/null || true
  done
}
on_signal() {
  trap '' INT TERM
  kill_descendants "$$"
  exit "$1"
}

trap cleanup EXIT
trap 'on_signal 130' INT
trap 'on_signal 143' TERM
trap 'last_error="line $LINENO: $BASH_COMMAND"' ERR
command -v docker >/dev/null 2>&1 || fail 'Docker is required.'
command -v openssl >/dev/null 2>&1 || fail 'OpenSSL is required.'
command -v sha256sum >/dev/null 2>&1 || fail 'sha256sum is required.'
command -v tar >/dev/null 2>&1 || fail 'tar is required.'
command -v head >/dev/null 2>&1 || fail 'head is required.'
if [[ "$own_stack" == 1 ]]; then
  command -v jq >/dev/null 2>&1 || fail 'jq is required for the real-document check.'
fi
if [[ "$own_stack" == 1 ]]; then
  install_own_stack
  # Every relative path below -- Compose's project directory and the
  # `bash scripts/...` calls -- now resolves in the owned deployment.
  cd "$deploy_dir"
fi
[[ -f "$environment_file" ]] || fail "Missing ${environment_file}."
[[ -f "$live_kek" && ! -L "$live_kek" ]] || fail 'Missing regular disposable document key.'

compose() {
  docker compose --env-file "$environment_file" "$@"
}

# Same derivation as scripts/restore.sh's health_probe_url (issue #383
# finding 3), applied here for issue #684. docker-compose.yml publishes
# orbit-app as "${ORBIT_BIND_ADDRESS:-0.0.0.0}:${ORBIT_PORT:-3000}:3000" and
# configure.sh writes both keys into the Deployment section of .env-orbit as
# operator knobs, so a hardcoded 127.0.0.1:3000 probe only ever matched the
# default deployment: on a host where something else already holds 3000 the
# drill could not run at all, and every assertion gated on health_check --
# including the negative ones that assert Orbit is *not* running -- would have
# been answered by whatever unrelated service owned that port. Read the keys
# straight from $environment_file, never from the parent shell's environment,
# exactly like compose's own --env-file.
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

health_check() {
  curl --fail --silent --max-time 2 "$(health_probe_url)" >/dev/null 2>&1
}

wait_for_health() {
  local health_deadline=$((SECONDS + 45))
  until health_check; do
    (( SECONDS < health_deadline )) || fail 'Orbit did not become healthy within the test deadline.'
    sleep 1
  done
}

fixture_name() {
  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --tuples-only --no-align --command="select display_name from documents where id = '\''$1'\'';"' \
    sh "$document_id"
}

attachment_fixture_key() {
  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --tuples-only --no-align --command="select storage_key from imap_ingestion_attachments where message_id = '\''$1'\'' and status = '\''stored'\'';"' \
    sh "$attachment_message_id"
}

assert_fixture_present() {
  [[ "$(fixture_name)" == 'backup-round-trip.bin' ]] || fail 'The document database sentinel changed.'
  local actual_hash
  actual_hash="$(compose exec -T orbit-app sha256sum "$storage_path" | awk '{print $1}')"
  [[ "$actual_hash" == "$expected_hash" ]] || fail 'The document sentinel bytes changed.'
  [[ "$(attachment_fixture_key)" == "$attachment_storage_key" ]] || fail 'The stored IMAP attachment sentinel changed.'
  local actual_attachment_hash
  actual_attachment_hash="$(compose exec -T orbit-app sha256sum "$attachment_storage_path" | awk '{print $1}')"
  [[ "$actual_attachment_hash" == "$attachment_expected_hash" ]] || fail 'The stored IMAP attachment bytes changed.'
}

assert_staging_fixture_present() {
  if ! compose exec -T orbit-app test -f "$staging_path" >/dev/null 2>&1; then
    fail 'The encrypted scanner-recovery staging sentinel was not restored.'
  fi
}

# The restored generation-1 scan job may still be pending, be mid-attempt, or
# have run once: its stage is wrapped under 'backup-stage-key', which this
# instance does not hold, so the attempt is retried as key_unavailable and the
# stage row and file are kept (6bf40cd0). A retry comes round again about 8
# minutes later, so a check made that long after its restore (the
# wrong-material case restores nothing) sees a second attempt: attempts 3 or 4
# are both bounded. Purging the stage fails the drill.
assert_recovery_jobs_restored() {
  local recovery_state recovery_deadline=$((SECONDS + 10))
  while (( SECONDS < recovery_deadline )); do
    recovery_state="$(compose exec -T orbit-db sh -c \
      'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --tuples-only --no-align --command="select case when count(*) = 2 and count(*) filter (where generation = 2 and status = '\''failed'\'' and attempts = 5) = 1 and count(*) filter (where generation = 1 and status = '\''pending'\'' and attempts = 2 and locked_at is null and lease_token is null and lease_expires_at is null) = 1 and exists (select 1 from documents where id = '\''$1'\'' and lifecycle = '\''scanning'\'' and scan_status = '\''error'\'' and exists (select 1 from document_staging_objects where document_id = '\''$1'\'' and status = '\''pending'\'')) then '\''pending'\'' when count(*) = 2 and count(*) filter (where generation = 2 and status = '\''failed'\'' and attempts = 5) = 1 and count(*) filter (where generation = 1 and status = '\''processing'\'' and attempts in (3, 4) and locked_at is not null and lease_token is not null and lease_expires_at > now()) = 1 and exists (select 1 from documents where id = '\''$1'\'' and lifecycle = '\''scanning'\'' and scan_status = '\''error'\'' and exists (select 1 from document_staging_objects where document_id = '\''$1'\'' and status = '\''pending'\'')) then '\''processing'\'' when count(*) = 2 and count(*) filter (where generation = 2 and status = '\''failed'\'' and attempts = 5) = 1 and count(*) filter (where generation = 1 and status = '\''retry'\'' and attempts in (3, 4) and last_error = '\''key_unavailable'\'' and locked_at is null and lease_token is null and lease_expires_at is null and next_attempt_at > now()) = 1 and exists (select 1 from documents where id = '\''$1'\'' and lifecycle = '\''scanning'\'' and scan_status = '\''error'\'' and exists (select 1 from document_staging_objects where document_id = '\''$1'\'' and status = '\''pending'\'')) then '\''retry'\'' else '\''invalid'\'' end from document_jobs where document_id = '\''$1'\'' and kind = '\''scan'\'';"' \
      sh "$recovery_document_id" 2>/dev/null | tr -d '[:space:]')" || recovery_state=invalid
    case "$recovery_state" in
      pending|processing|retry)
        compose exec -T orbit-app test -f "$staging_path" >/dev/null 2>&1 && return 0
        ;;
    esac
    sleep 1
  done
  fail 'Scanner recovery did not reach an expected bounded state.'
}

assert_fixture_absent() {
  [[ -z "$(fixture_name)" ]] || fail 'The rollback database sentinel was not restored.'
  if compose exec -T orbit-app test -e "$storage_path" >/dev/null 2>&1; then
    fail 'The rollback document sentinel was not restored.'
  fi
  [[ -z "$(attachment_fixture_key)" ]] || fail 'The rollback IMAP attachment sentinel was not restored.'
  if compose exec -T orbit-app test -e "$attachment_storage_path" >/dev/null 2>&1; then
    fail 'The rollback IMAP attachment sentinel was not restored.'
  fi
  if compose exec -T orbit-app test -e "$staging_path" >/dev/null 2>&1; then
    fail 'The rollback scanner-recovery staging sentinel was not restored.'
  fi
}

insert_document_fixture() {
  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command="
      delete from households where id = '\''$1'\'';
      delete from imap_ingestion_messages where id = '\''$5'\'';
      insert into households (id, name, timezone, default_currency, setup_completed)
        values ('\''$1'\'', '\''backup-test-household'\'', '\''Europe/London'\'', '\''GBP'\'', true);
      insert into documents (
        id, household_id, display_name, media_type, size_bytes, content_sha256,
        lifecycle, scan_status, available_at
      ) values (
        '\''$2'\'', '\''$1'\'', '\''backup-round-trip.bin'\'', '\''application/octet-stream'\'',
        29, '\''$3'\'', '\''available'\'', '\''skipped'\'', now()
      );
      insert into documents (
        id, household_id, display_name, media_type, size_bytes, content_sha256,
        lifecycle, scan_status, failure_code
      ) values (
        '\''$8'\'', '\''$1'\'', '\''backup-recovery-sentinel'\'', '\''application/octet-stream'\'',
        31, '\''ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'\'', '\''scanning'\'', '\''error'\'', '\''scanner_timeout'\''
      );
      insert into document_staging_objects (
        document_id, storage_key, purpose, ciphertext_size, envelope_version,
        content_iv, content_auth_tag, wrapped_dek, wrap_iv, wrap_auth_tag, key_id,
        status, recovery_expires_at
      ) values (
        '\''$8'\'', '\''$9'\'', '\''scanner_recovery'\'', 30, 1,
        '\''dGVzdC1zdGFnZS1pdg'\'', '\''dGVzdC1zdGFnZS10YWc'\'', '\''dGVzdC1zdGFnZS1kZWs'\'',
        '\''dGVzdC1zdGFnZS13cmFwLWl2'\'', '\''dGVzdC1zdGFnZS13cmFwLXRhZw'\'', '\''backup-stage-key'\'',
        '\''pending'\'', now() + interval '\''1 day'\''
      );
      insert into document_jobs (document_id, kind, status, attempts, next_attempt_at, last_error)
        values ('\''$8'\'', '\''scan'\'', '\''processing'\'', 2, now() - interval '\''1 minute'\'', '\''scanner_timeout'\'');
      insert into document_jobs (document_id, kind, generation, status, attempts, next_attempt_at, last_error)
        values ('\''$8'\'', '\''scan'\'', 2, '\''failed'\'', 5, now() - interval '\''1 minute'\'', '\''scanner_timeout'\'');
      insert into document_crypto (
        document_id, storage_key, ciphertext_size, envelope_version,
        content_iv, content_auth_tag, wrapped_dek, wrap_iv, wrap_auth_tag, key_id
      ) values (
        '\''$2'\'', '\''$4'\'', 29, 1,
        '\''dGVzdC1jb250ZW50LWl2'\'', '\''dGVzdC1jb250ZW50LXRhZw'\'',
        '\''dGVzdC13cmFwcGVkLWRlaw'\'', '\''dGVzdC13cmFwLWl2'\'',
        '\''dGVzdC13cmFwLXRhZw'\'', '\''backup-test-key'\''
      );
      insert into imap_ingestion_messages (
        id, mailbox, mailbox_uid_validity, mailbox_uid,
        recipient_alias_sha256, household_id, status
      ) values (
        '\''$5'\'', '\''backup-test-mailbox'\'', '\''1'\'', 1,
        '\''eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'\'',
        '\''$1'\'', '\''pending_review'\''
      );
      insert into imap_ingestion_attachments (
        message_id, display_name, media_type, size_bytes,
        storage_key, ciphertext_size, envelope_version, content_iv,
        content_auth_tag, wrapped_dek, wrap_iv, wrap_auth_tag, key_id, status
      ) values (
        '\''$5'\'', '\''backup-held-attachment.bin'\'', '\''application/octet-stream'\'', 27,
        '\''$6'\'', 27, 1,
        '\''dGVzdC1hdHRhY2htZW50LWl2'\'', '\''dGVzdC1hdHRhY2htZW50LXRhZw'\'',
        '\''dGVzdC1hdHRhY2htZW50LWRlaw'\'', '\''dGVzdC1hdHRhY2htZW50LXdpdg'\'',
        '\''dGVzdC1hdHRhY2htZW50LWF1dGg'\'', '\''imap-test-key'\'', '\''stored'\''
      );"' \
    sh "$household_id" "$document_id" "$1" "$storage_key" "$attachment_message_id" "$attachment_storage_key" "$attachment_expected_hash" "$recovery_document_id" "$staging_storage_key" >/dev/null
}

remove_document_fixture() {
  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command="delete from households where id = '\''$1'\''; delete from imap_ingestion_messages where id = '\''$2'\'';"' \
    sh "$household_id" "$attachment_message_id" >/dev/null
  compose exec -T orbit-app rm -f "$storage_path" >/dev/null
  compose exec -T orbit-app rm -f "$attachment_storage_path" >/dev/null
  compose exec -T orbit-app rm -f "$staging_path" >/dev/null
}

# M7 slice 15 (#917): a local credential, an unconsumed setup token and a
# linked OIDC identity for one user, inserted before the backup so the
# whole-database dump captures them exactly as any other row (ADR-0022
# section 6, ADR-0023 section 7). Idempotent like insert_document_fixture:
# deleting the user first cascades away any earlier run's rows.
insert_credential_fixture() {
  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command="
      delete from users where id = '\''$1'\'';
      insert into users (id, email_verified, display_name, is_instance_admin)
        values ('\''$1'\'', false, '\''Backup Drill User'\'', false);
      insert into local_credentials (user_id, password_hash)
        values ('\''$1'\'', '\''$2'\'');
      insert into credential_setup_tokens (id, user_id, token_hash, purpose, expires_at)
        values ('\''$3'\'', '\''$1'\'', '\''$4'\'', '\''setup'\'', now() + interval '\''7 days'\'');
      insert into credential_setup_tokens (id, user_id, token_hash, purpose, send_confirmed, expires_at)
        values ('\''$8'\'', '\''$1'\'', '\''$9'\'', '\''reset'\'', false, now() + interval '\''1 hour'\'');
      insert into external_identities (id, user_id, issuer, subject)
        values ('\''$5'\'', '\''$1'\'', '\''$6'\'', '\''$7'\'');"' \
    sh "$credential_user_id" "$credential_password_hash" "$credential_setup_token_id" \
    "$credential_setup_token_hash" "$credential_identity_id" "$credential_identity_issuer" \
    "$credential_identity_subject" "$credential_reset_token_id" "$credential_reset_token_hash" >/dev/null
}

# The opposite fixture: a session for that same user, inserted only *after*
# the backup this drill restores from is already captured, so it proves the
# revocation boundary rather than mere persistence -- a session that exists
# only after the backup point must not come back when restoring to before it
# existed.
insert_post_backup_session_fixture() {
  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command="
      delete from sessions where id = '\''$1'\'';
      insert into sessions (id, user_id, token_hash, expires_at)
        values ('\''$1'\'', '\''$2'\'', '\''$3'\'', now() + interval '\''1 day'\'');"' \
    sh "$credential_session_id" "$credential_user_id" "$credential_session_token_hash" >/dev/null
}

# Runs the SQL-only checks the drill runs, not the app (per docs/plans/
# m7-local-accounts.md section 2.9): the credential row verifies by exact
# stored-hash comparison, the setup token is still unconsumed and its stored
# hash is unchanged, the linked identity survived, and no session created
# after the backup point exists in the restored database.
assert_credential_fixture_present() {
  local stored_hash stored_token_hash stored_subject session_count stored_reset stored_setup_confirmed

  stored_hash="$(compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --tuples-only --no-align --command="select password_hash from local_credentials where user_id = '\''$1'\'';"' \
    sh "$credential_user_id")"
  [[ "$stored_hash" == "$credential_password_hash" ]] ||
    fail 'The local credential password hash did not survive restore intact.'

  stored_token_hash="$(compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --tuples-only --no-align --command="select token_hash from credential_setup_tokens where id = '\''$1'\'' and consumed_at is null;"' \
    sh "$credential_setup_token_id")"
  [[ "$stored_token_hash" == "$credential_setup_token_hash" ]] ||
    fail 'The unconsumed setup token did not survive restore, or was marked consumed.'

  stored_reset="$(compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --tuples-only --no-align --command="select purpose || '\''|'\'' || send_confirmed from credential_setup_tokens where id = '\''$1'\'' and token_hash = '\''$2'\'' and consumed_at is null;"' \
    sh "$credential_reset_token_id" "$credential_reset_token_hash")"
  [[ "$stored_reset" == 'reset|false' ]] ||
    fail 'The unused reset link did not survive restore with its purpose and send_confirmed false.'

  stored_setup_confirmed="$(compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --tuples-only --no-align --command="select send_confirmed from credential_setup_tokens where id = '\''$1'\'';"' \
    sh "$credential_setup_token_id")"
  [[ "$stored_setup_confirmed" == 't' ]] ||
    fail 'The setup token lost send_confirmed true across restore.'

  stored_subject="$(compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --tuples-only --no-align --command="select subject from external_identities where id = '\''$1'\'';"' \
    sh "$credential_identity_id")"
  [[ "$stored_subject" == "$credential_identity_subject" ]] ||
    fail 'The linked identity did not survive restore.'

  session_count="$(compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --tuples-only --no-align --command="select count(*) from sessions where id = '\''$1'\'';"' \
    sh "$credential_session_id")"
  [[ "$session_count" == '0' ]] ||
    fail 'A session created after the backup point survived restore -- the revocation boundary broke.'
}

remove_credential_fixture() {
  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command="delete from sessions where id = '\''$2'\''; delete from users where id = '\''$1'\'';"' \
    sh "$credential_user_id" "$credential_session_id" >/dev/null
}

# --- #1199: a real document, written and read through the app --------------
#
# The fixtures above are made-up bytes, so nothing they prove says a document
# still decrypts after a restore. This one goes through the HTTP API the
# deployment serves. scripts/ci/upgrade-seed.sh's seed, which the upgrade
# matrix uses for the same proof across an update, claims the instance with
# the code from orbit-app's log, creates a local administrator with a
# generated password, a household and an item, and uploads a small PNG, which
# the app encrypts under the document key. Its state (cookie jar, CSRF header,
# credentials, ids, the PNG itself; mode 600) sits in the owned deployment's
# .upgrade-seed directory, so no secret reaches argv and it goes with the stack.
#
# The readback is the drill's own: download the document through the app and
# compare it byte for byte with the PNG. upgrade-seed.sh's readback first reads
# /api/workspace, and an instance administrator's workspace lists every
# household, including the SQL fixture household above, which it refuses to
# render (422); the download is the claim under test, so only it is asked.
real_document=0
if [[ "$own_stack" == 1 ]]; then real_document=1; fi
real_document_state=""

app_base_url() {
  local url
  url="$(health_probe_url)"
  printf '%s' "${url%/api/health}"
}

# The origin the app checks requests against: APP_URL's, not the loopback
# address the drill connects to (as upgrade-seed.sh sends it).
app_origin() {
  awk -F= '$1 == "APP_URL" { sub(/\r$/, ""); sub(/^[^=]*=/, ""); value = $0 } END { print value }' "$environment_file" |
    tr -d "\"'" | sed -E 's#^([a-z]+://[^/]+).*#\1#'
}

real_document_field() {
  jq -r --arg field "$1" '.[$field]' "$real_document_state/ids.json"
}

# One download through the app into $1; prints the HTTP status. Cookies and
# the password come from the seed's 600-mode files, never argv.
real_document_download() {
  local output="$1" base origin document status
  base="$(app_base_url)" origin="$(app_origin)" document="$(real_document_field documentId)"
  status="$(curl -sS --max-time 30 -o "$output" -w '%{http_code}' \
    -b "$real_document_state/cookies" -c "$real_document_state/cookies" -H "Origin: $origin" \
    "$base/api/documents/$document/download" 2>/dev/null)" || status=000
  if [[ "$status" == 401 ]]; then
    # The session may not survive every restore; sign in again, once.
    local login_args=(-sS --max-time 30 -o /dev/null -w '%{http_code}' -X POST
      -b "$real_document_state/cookies" -c "$real_document_state/cookies"
      -H "Origin: $origin" -H 'Content-Type: application/json' --data-binary @-)
    if [[ -s "$real_document_state/csrf-header" ]]; then login_args+=(-H "@$real_document_state/csrf-header"); fi
    jq -c '{email, password}' "$real_document_state/credentials.json" |
      curl "${login_args[@]}" "$base/api/auth/local/login" >/dev/null 2>&1 || true
    status="$(curl -sS --max-time 30 -o "$output" -w '%{http_code}' \
      -b "$real_document_state/cookies" -c "$real_document_state/cookies" -H "Origin: $origin" \
      "$base/api/documents/$document/download" 2>/dev/null)" || status=000
  fi
  printf '%s' "$status"
}

# Retried until a deadline: straight after the upload the scan may still hold
# the document back, and straight after a restore the app may still be warming.
assert_real_document_reads_back() {
  local label="$1" deadline=$((SECONDS + ${2:-30})) download="$test_directory/real-document.download" status=""
  while :; do
    status="$(real_document_download "$download")"
    if [[ "$status" == 200 ]] && cmp -s -- "$download" "$real_document_state/document.png"; then
      rm -f -- "$download"
      return 0
    fi
    (( SECONDS < deadline )) ||
      fail "The real document did not read back through the app as its original bytes ${label} (download answered ${status})."
    sleep 2
  done
}

# What the upload left on disk must be ciphertext: an object holding the
# plaintext would let the readback pass with nothing decrypted.
assert_real_document_encrypted_at_rest() {
  local document plaintext_hash key stored_hash
  document="$(real_document_field documentId)"
  plaintext_hash="$(real_document_field sha256)"
  key="$(compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --tuples-only --no-align --command="select storage_key from document_crypto where document_id = '\''$1'\'' and length(wrapped_dek) > 0;"' \
    sh "$document")"
  [[ "$key" =~ ^[0-9a-f]{64}$ ]] || fail 'The real document has no crypto row with a wrapped key.'
  stored_hash="$(compose exec -T orbit-app sha256sum "/var/lib/orbit/documents/objects/${key:0:2}/${key:2:2}/${key}.bin" | awk '{print $1}')"
  [[ "$stored_hash" =~ ^[0-9a-f]{64}$ ]] || fail 'The real document has no stored object.'
  [[ "$stored_hash" != "$plaintext_hash" ]] || fail 'The real document is stored as plaintext.'
}

seed_real_document() {
  local output
  if [[ "$real_document" != 1 ]]; then
    printf 'Orbit backup test: the real-document check (#1199) needs --own-stack; skipped on a borrowed deployment.\n' >&2
    return 0
  fi
  real_document_state="$deploy_dir/.upgrade-seed"
  output="$(bash "$repo_dir/scripts/ci/upgrade-seed.sh" seed "$deploy_dir" "$(app_base_url)" 2>&1)" ||
    fail "Could not seed a real document through the app: ${output}"
  # The scan decides when the document becomes readable; allow it time.
  assert_real_document_reads_back 'after the upload' 300
  assert_real_document_encrypted_at_rest
}

# Called after each restore and import the drill expects to succeed.
check_real_document() {
  [[ "$real_document" == 1 ]] || return 0
  assert_real_document_reads_back "$1"
}

prepare_variant() {
  local name="$1"
  variant_directory="$test_directory/$name"
  mkdir "$variant_directory"
  tar -xf "$backup_path" -C "$variant_directory"
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 \
    -pass "file:$live_kek" \
    -in "$variant_directory/documents.tar.enc" -out "$variant_directory/documents.tar"
  tar -xf "$variant_directory/documents.tar" -C "$variant_directory"
}

rebuild_documents_archive() {
  (cd "$variant_directory" && rm -f documents.tar documents.tar.enc && tar -cf documents.tar ./objects ./staging)
  openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 -salt \
    -pass "file:$live_kek" \
    -in "$variant_directory/documents.tar" -out "$variant_directory/documents.tar.enc"
  rm -f -- "$variant_directory/documents.tar"
}

package_variant() {
  local output_path="$1" update_checksum="${2:-true}" refresh_auth="${3:-true}"
  if [[ "$update_checksum" == true ]]; then
    (cd "$variant_directory" && sha256sum database.dump documents.tar.enc > checksums.sha256)
  fi
  if [[ "$refresh_auth" == true ]]; then
    cat "$variant_directory/manifest" "$variant_directory/checksums.sha256" > "$variant_directory/manifest-and-checksums"
    compose run --rm --no-deps -T --name "$drill_run_container" --entrypoint node orbit-app \
      /opt/orbit/scripts/recovery-crypto.mjs hmac /run/secrets/orbit-document-kek \
      < "$variant_directory/manifest-and-checksums" > "$variant_directory/manifest.hmac"
  fi
  tar -C "$variant_directory" -cf "$output_path" \
    manifest manifest.hmac checksums.sha256 database.dump documents.tar.enc
}

make_missing_object_bundle() {
  prepare_variant missing-object
  rm -f -- "$variant_directory/objects/aa/aa/${storage_key}.bin"
  rebuild_documents_archive
  package_variant "$test_directory/missing-object.tar"
}

make_missing_attachment_object_bundle() {
  prepare_variant missing-attachment-object
  rm -f -- "$variant_directory/objects/cc/cc/${attachment_storage_key}.bin"
  rebuild_documents_archive
  package_variant "$test_directory/missing-attachment-object.tar"
}

make_cross_table_duplicate_bundle() {
  local bad_dump="$test_directory/cross-table-duplicate.dump"
  compose stop orbit-app >/dev/null
  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command="update imap_ingestion_attachments set storage_key = '\''$1'\'', ciphertext_size = 29 where message_id = '\''$2'\'';"' \
    sh "$storage_key" "$attachment_message_id" >/dev/null
  compose exec -T orbit-db sh -c \
    'exec pg_dump --format=custom --compress=6 --no-owner --no-acl --username="$POSTGRES_USER" --dbname="$POSTGRES_DB"' \
    > "$bad_dump"
  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command="update imap_ingestion_attachments set storage_key = '\''$1'\'' where message_id = '\''$2'\'';"' \
    sh "$attachment_storage_key" "$attachment_message_id" >/dev/null
  compose start orbit-app >/dev/null
  wait_for_health
  insert_document_fixture "$expected_hash"
  prepare_variant cross-table-duplicate
  cp -- "$bad_dump" "$variant_directory/database.dump"
  package_variant "$test_directory/cross-table-duplicate.tar"
}

make_extra_object_bundle() {
  prepare_variant extra-object
  mkdir -p "$variant_directory/objects/bb/bb"
  printf '%s' x > "$variant_directory/objects/bb/bb/${extra_storage_key}.bin"
  rebuild_documents_archive
  package_variant "$test_directory/extra-object.tar"
}

make_truncated_object_bundle() {
  prepare_variant truncated-object
  head -c 10 "$variant_directory/objects/aa/aa/${storage_key}.bin" > "$variant_directory/truncated-object.bin"
  mv -- "$variant_directory/truncated-object.bin" "$variant_directory/objects/aa/aa/${storage_key}.bin"
  rebuild_documents_archive
  package_variant "$test_directory/truncated-object.tar"
}

make_size_mismatch_bundle() {
  prepare_variant size-mismatch
  printf '%s' x >> "$variant_directory/objects/aa/aa/${storage_key}.bin"
  rebuild_documents_archive
  package_variant "$test_directory/size-mismatch.tar"
}

make_corrupt_manifest_bundle() {
  prepare_variant corrupt-manifest
  package_variant "$test_directory/corrupt-manifest.tar"
  printf '%s\n' corruption >> "$variant_directory/manifest"
  package_variant "$test_directory/corrupt-manifest.tar" false false
}

make_corrupt_hmac_bundle() {
  prepare_variant corrupt-hmac
  package_variant "$test_directory/corrupt-hmac.tar"
  printf '%s' x >> "$variant_directory/manifest.hmac"
  package_variant "$test_directory/corrupt-hmac.tar" false false
}

make_corrupt_checksum_bundle() {
  prepare_variant corrupt-checksum
  package_variant "$test_directory/corrupt-checksum.tar"
  awk '{ if ($2 == "database.dump") print "0000000000000000000000000000000000000000000000000000000000000000  database.dump"; else print }' \
    "$variant_directory/checksums.sha256" > "$variant_directory/checksums-bad.sha256"
  mv -- "$variant_directory/checksums-bad.sha256" "$variant_directory/checksums.sha256"
  package_variant "$test_directory/corrupt-checksum.tar" false true
}

make_invalid_database_bundle() {
  prepare_variant invalid-database
  printf '\000' | dd of="$variant_directory/database.dump" bs=1 count=1 conv=notrunc status=none
  package_variant "$test_directory/invalid-database.tar"
}

expect_preflight_rejection() {
  local bundle_path="$1" label="$2"
  if ORBIT_NONINTERACTIVE_RESTORE=true bash scripts/restore.sh --yes "$bundle_path" >/dev/null 2>&1; then
    fail "Restore accepted the ${label} negative case."
  fi
  health_check || fail "Orbit was not healthy after the ${label} preflight rejection."
  assert_fixture_present
  assert_staging_fixture_present
}

# The opposite of expect_preflight_rejection: restore must take this bundle.
# A full restore to the backup point, checked as run_valid_restore checks
# one; the post-backup session it removes is put back, so the restores after
# this one still prove the revocation boundary.
expect_restore_acceptance() {
  local bundle_path="$1" label="$2" output=""
  if ! output="$(ORBIT_NONINTERACTIVE_RESTORE=true bash scripts/restore.sh --yes "$bundle_path" 2>&1)"; then
    fail "Restore refused the ${label} case, which it must accept: ${output}"
  fi
  wait_for_health
  assert_fixture_present
  assert_staging_fixture_present
  assert_credential_fixture_present
  check_real_document "after the ${label} restore"
  insert_post_backup_session_fixture
}

run_valid_restore() {
  ORBIT_NONINTERACTIVE_RESTORE=true bash scripts/restore.sh --yes "$backup_path" >/dev/null
  wait_for_health
  assert_fixture_present
  assert_recovery_jobs_restored
  assert_credential_fixture_present
  check_real_document 'after a restore'
}

maintenance_sql() {
  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --tuples-only --no-align --command="$1"' \
    sh "$1"
}

maintenance_active() {
  maintenance_sql 'select active from instance_maintenance where singleton;'
}

# Maintenance narrative lives in maintenance_windows/maintenance_updates since
# orbit#585 (ADR-0013 decision 1, amended 2026-08-23); the singleton keeps only
# the closure state the guard reads. Closing the instance therefore means an
# open window carrying a `started` entry, with the singleton pointing at it —
# the shape end-maintenance.sh's domain function expects to find. Any window
# left open by an earlier call is resolved first, so this stays safe to call
# more than once against the partial unique index on open windows.
close_instance_for_maintenance() {
  maintenance_sql "update maintenance_windows set status = 'resolved', ended_at = now(), updated_at = now() where status = 'open'; with opened as (insert into maintenance_windows (status, started_at) values ('open', now()) returning id), published as (insert into maintenance_updates (window_id, kind, body) select id, 'started', 'Restore drill.' from opened returning window_id) update instance_maintenance set active = true, current_window_id = (select id from opened), version = instance_maintenance.version + 1, updated_at = now() where singleton;" >/dev/null
}

# The restore-during-maintenance check (#524, ADR-0013 decision 4). Two claims
# that ADR-0013 argues from first principles and nothing has ever tested: a
# restore still works while the instance is closed to users, and an operator
# can always reopen it afterwards — including when the restored database is
# itself the thing saying "closed".
#
# It is also the first end-to-end exercise of scripts/end-maintenance.sh
# against a real deployment. Until now that wrapper had only been syntax
# checked, which is a poor place to discover a mistake: the one moment it
# runs is the moment nobody can sign in.
test_restore_during_maintenance() {
  maintenance_initial="$(maintenance_active)"
  maintenance_touched=1
  close_instance_for_maintenance
  [[ "$(maintenance_active)" == 't' ]] || fail 'Maintenance did not become active for the restore drill.'
  # Maintenance is a healthy category, not an outage, so the readiness probe
  # restore.sh waits on must keep answering while the instance is closed.
  health_check || fail 'Health stopped answering while maintenance was active.'

  local maintenance_backup_output
  maintenance_backup_output="$(bash scripts/backup.sh)"
  maintenance_backup_path="${maintenance_backup_output#Orbit backup created: }"
  [[ -f "$maintenance_backup_path" ]] || fail 'Backup during maintenance did not return a bundle path.'

  ORBIT_NONINTERACTIVE_RESTORE=true bash scripts/restore.sh --yes "$maintenance_backup_path" >/dev/null
  wait_for_health
  [[ "$(maintenance_active)" == 't' ]] || fail 'The restored instance did not come back closed to users.'
  assert_fixture_present

  bash scripts/end-maintenance.sh >/dev/null
  [[ "$(maintenance_active)" == 'f' ]] || fail 'The operator recovery path did not reopen Orbit after a restore.'
  # Idempotent by design, so an operator who is unsure may simply run it again.
  bash scripts/end-maintenance.sh >/dev/null
  [[ "$(maintenance_active)" == 'f' ]] || fail 'Re-running the recovery path did not leave Orbit open.'
  # Downloads are closed while maintenance is on, so the restore made during
  # it is checked once the instance is open again.
  check_real_document 'after the restore during maintenance'

  rm -f -- "$maintenance_backup_path"
  maintenance_backup_path=""
  # Leave the canonical bundle applied for the assertions that follow.
  run_valid_restore
}

# The restore-removes-later-schema drill (#1316). A backup is taken, then a
# table the backup has never heard of is created in the live database, as a
# later migration would. Restoring that backup must leave the database exactly
# as the backup had it: the table gone (pg_restore --clean only drops what the
# archive names, so a table outside the archive survives it), Orbit healthy on
# the restored data, and no rollback -- restore.sh exits 0 and leaves no
# journal. A surviving table would make the migration that creates it fail on
# boot with 'relation already exists', which the restore reads as a failed
# cutover and rolls back.
drop_post_backup_table() {
  maintenance_sql "drop table if exists public.${post_backup_table};" >/dev/null
}

post_backup_table_exists() {
  maintenance_sql "select to_regclass('public.${post_backup_table}') is not null;"
}

test_restore_removes_post_backup_table() {
  local drill_backup_output drill_backup_path restore_status=0

  drill_backup_output="$(bash scripts/backup.sh)"
  drill_backup_path="${drill_backup_output#Orbit backup created: }"
  [[ -f "$drill_backup_path" ]] || fail 'Backup for the post-backup table drill did not return a bundle path.'

  maintenance_sql "drop table if exists public.${post_backup_table}; create table public.${post_backup_table} (id integer primary key);" >/dev/null
  [[ "$(post_backup_table_exists)" == 't' ]] ||
    fail 'The post-backup table was not created for the schema drill.'

  ORBIT_NONINTERACTIVE_RESTORE=true bash scripts/restore.sh --yes "$drill_backup_path" >/dev/null 2>&1 ||
    restore_status=$?
  rm -f -- "$drill_backup_path"

  [[ "$restore_status" == 0 ]] ||
    fail "Restoring a backup older than a later table exited $restore_status; the restore rolled back or failed."
  [[ ! -f "$restore_state_directory/restore.journal" ]] ||
    fail 'Restoring a backup older than a later table left a restore journal behind.'
  wait_for_health
  [[ "$(post_backup_table_exists)" == 'f' ]] || {
    drop_post_backup_table
    fail 'A table created after the backup survived the restore; the database is not as the backup had it.'
  }
  assert_fixture_present
  check_real_document 'after the restore that removes a later table'
}

test_local_key_rejections() {
  key_backup="$test_directory/document-kek.backup"
  cp -- "$live_kek" "$key_backup"
  printf '%064d\n' 0 > "$live_kek"
  expect_preflight_rejection "$backup_path" 'wrong local key'
  mv -f -- "$key_backup" "$live_kek"
  key_backup="$test_directory/document-kek.backup"
  mv -- "$live_kek" "$key_backup"
  expect_preflight_rejection "$backup_path" 'missing local key'
  mv -f -- "$key_backup" "$live_kek"
  key_backup=""
}

test_missing_crypto_metadata() {
  local lifecycle="${1:-available}" bad_dump="$test_directory/missing-crypto-${1:-available}.dump"
  compose stop orbit-app >/dev/null
  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command="delete from document_crypto where document_id = '\''$1'\'';"' \
    sh "$document_id" >/dev/null
  if [[ "$lifecycle" == pending_deletion ]]; then
    compose exec -T orbit-db sh -c \
      'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command="update documents set lifecycle = '\''pending_deletion'\'', delete_after = now() + interval '\''1 day'\'' where id = '\''$1'\'';"' \
      sh "$document_id" >/dev/null
  fi
  compose exec -T orbit-db sh -c \
    'exec pg_dump --format=custom --compress=6 --no-owner --no-acl --username="$POSTGRES_USER" --dbname="$POSTGRES_DB"' \
    > "$bad_dump"
  compose start orbit-app >/dev/null
  wait_for_health
  insert_document_fixture "$expected_hash"
  prepare_variant "missing-crypto-$lifecycle"
  cp -- "$bad_dump" "$variant_directory/database.dump"
  package_variant "$test_directory/missing-crypto.tar"
  expect_preflight_rejection "$test_directory/missing-crypto.tar" 'missing crypto metadata'
}

# Issue #678: a report query that cannot run must be reported as an incomplete
# check naming itself, never as a verdict on the operator's bundle. Dumping
# without document_staging_objects reproduces what was observed live -- psql
# failing with `relation "document_staging_objects" does not exist` -- against
# a real database, and without mutating live state to do it.
test_incomplete_correspondence_query() {
  local bad_dump="$test_directory/absent-relation.dump" output=""
  compose exec -T orbit-db sh -c \
    'exec pg_dump --format=custom --compress=6 --no-owner --no-acl --exclude-table=document_staging_objects --username="$POSTGRES_USER" --dbname="$POSTGRES_DB"' \
    > "$bad_dump"
  prepare_variant absent-relation
  cp -- "$bad_dump" "$variant_directory/database.dump"
  package_variant "$test_directory/absent-relation.tar"
  if output="$(ORBIT_NONINTERACTIVE_RESTORE=true bash scripts/restore.sh --yes "$test_directory/absent-relation.tar" 2>&1)"; then
    fail 'Restore accepted a bundle whose correspondence query could not run.'
  fi
  grep -q 'preflight/correspondence-incomplete failed' <<< "$output" ||
    fail "A correspondence query that could not run was not reported as an incomplete check: ${output}"
  grep -q 'the document-stage check did not run to completion' <<< "$output" ||
    fail "The incomplete correspondence failure did not name the check that stopped: ${output}"
  if grep -q 'use a complete backup and retry' <<< "$output"; then
    fail 'A correspondence query that could not run was still reported to the operator as a corrupt backup.'
  fi
  health_check || fail 'Orbit was not healthy after the incomplete correspondence rejection.'
  assert_fixture_present
  assert_staging_fixture_present
}

test_journal_publication_failures() {
  local restore_root="${ORBIT_BACKUP_DIR:-$deploy_dir/backups}/.orbit-restore"
  if ORBIT_RESTORE_TEST_MODE=true ORBIT_RESTORE_TEST_SYNC_FAILURE_STAGE=journal-file \
    ORBIT_NONINTERACTIVE_RESTORE=true bash scripts/restore.sh --yes "$backup_path" >/dev/null 2>&1; then
    fail 'Restore unexpectedly succeeded when initial journal file synchronization failed.'
  fi
  wait_for_health
  [[ ! -f "$restore_root/restore.journal" ]] || fail 'Unpublished checkpoint failure left a journal behind.'
  if find "$restore_root" -mindepth 1 -maxdepth 1 -type d -name 'checkpoint-*' -print -quit | grep -q .; then
    fail 'Unpublished checkpoint failure left a checkpoint behind.'
  fi
  assert_fixture_present
  assert_staging_fixture_present

  remove_document_fixture
  if ORBIT_RESTORE_TEST_MODE=true ORBIT_RESTORE_TEST_SYNC_FAILURE_STAGE=journal-replacement-directory \
    ORBIT_RESTORE_TEST_FAILURE_STAGE=checkpoint-restore ORBIT_NONINTERACTIVE_RESTORE=true \
    bash scripts/restore.sh --yes "$backup_path" >/dev/null 2>&1; then
    fail 'Restore unexpectedly succeeded when a later journal replacement synchronization failed.'
  fi
  [[ -f "$restore_root/restore.journal" ]] || fail 'Later journal replacement failure did not retain the previous journal.'
  [[ "$(awk -F= '$1 == "state" { print $2 }' "$restore_root/restore.journal")" == checkpointed ]] ||
    fail 'Later journal replacement failure did not preserve the previous published journal state.'
  if health_check; then fail 'Orbit restarted after later journal replacement failure and rollback failure.'; fi
  assert_fixture_absent
  bash scripts/restore.sh --recover >/dev/null
  wait_for_health
  assert_fixture_absent
  run_valid_restore
}

test_ordinary_rollback() {
  remove_document_fixture
  if ORBIT_RESTORE_TEST_MODE=true ORBIT_RESTORE_TEST_FAILURE_STAGE=after-document-replacement \
    ORBIT_NONINTERACTIVE_RESTORE=true bash scripts/restore.sh --yes "$backup_path" >/dev/null 2>&1; then
    fail 'The forced ordinary cutover failure unexpectedly succeeded.'
  fi
  health_check || fail 'Orbit was not healthy after automatic rollback.'
  assert_fixture_absent
  run_valid_restore
}

test_checkpoint_failure_recovery() {
  remove_document_fixture
  if ORBIT_RESTORE_TEST_MODE=true ORBIT_RESTORE_TEST_FAILURE_STAGE=after-document-replacement \
    ORBIT_RESTORE_TEST_CHECKPOINT_FAILURE=true \
    ORBIT_NONINTERACTIVE_RESTORE=true bash scripts/restore.sh --yes "$backup_path" >/dev/null 2>&1; then
    fail 'The forced checkpoint restoration failure unexpectedly succeeded.'
  fi
  [[ -f "${ORBIT_BACKUP_DIR:-$deploy_dir/backups}/.orbit-restore/restore.journal" ]] ||
    fail 'Checkpoint failure did not preserve a restore journal.'
  if health_check; then fail 'Orbit restarted after checkpoint restoration failure.'; fi
  bash scripts/restore.sh --recover >/dev/null
  wait_for_health
  assert_fixture_absent
  run_valid_restore
}

create_recovery_bundle() {
  local export_output
  export_output="$(printf '%s\n%s\n' 'orbit-test-recovery-passphrase' 'orbit-test-recovery-passphrase' |
    ORBIT_RECOVERY_TEST_MODE=true bash scripts/export-recovery-bundle.sh "$backup_path")"
  recovery_bundle_path="${export_output#Orbit recovery bundle created: }"
  [[ -f "$recovery_bundle_path" ]] || fail 'Recovery bundle export did not produce a bundle.'
}

test_recovery_bundle_diagnostics() {
  local malformed_bundle="$test_directory/malformed-recovery.tar"
  local unexpected_bundle="$test_directory/unexpected-recovery-member.tar"
  local checksum_bundle="$test_directory/corrupt-recovery-checksum.tar"
  local unexpected_directory="$test_directory/unexpected-recovery-member"
  local checksum_directory="$test_directory/corrupt-recovery-checksum"
  local output

  printf '%s\n' 'not a tar archive' > "$malformed_bundle"
  output="$(ORBIT_RECOVERY_TEST_MODE=true bash scripts/import-recovery-bundle.sh "$malformed_bundle" 2>&1 || true)"
  [[ "$output" == *'preflight/archive failed'* ]] || fail 'Malformed recovery archive did not return a stable archive category.'
  [[ "$output" != *'tar:'* ]] || fail 'Malformed recovery archive exposed raw tar diagnostics.'

  mkdir "$unexpected_directory"
  printf '%s\n' attacker-controlled-content > "$unexpected_directory/attacker-controlled-member"
  tar -C "$unexpected_directory" -cf "$unexpected_bundle" attacker-controlled-member
  output="$(ORBIT_RECOVERY_TEST_MODE=true bash scripts/import-recovery-bundle.sh "$unexpected_bundle" 2>&1 || true)"
  [[ "$output" == *'preflight/archive failed'* ]] || fail 'Unexpected recovery archive member did not return a stable archive category.'
  [[ "$output" != *'attacker-controlled-member'* ]] || fail 'Unexpected recovery archive member name was exposed.'

  mkdir "$checksum_directory"
  tar -xf "$recovery_bundle_path" -C "$checksum_directory"
  awk '{ if ($2 == "orbit-backup.tar") print "0000000000000000000000000000000000000000000000000000000000000000  orbit-backup.tar"; else print }' \
    "$checksum_directory/checksums.sha256" > "$checksum_directory/checksums-bad.sha256"
  mv -- "$checksum_directory/checksums-bad.sha256" "$checksum_directory/checksums.sha256"
  tar -C "$checksum_directory" -cf "$checksum_bundle" manifest checksums.sha256 orbit-backup.tar document-kek.enc
  output="$(ORBIT_RECOVERY_TEST_MODE=true bash scripts/import-recovery-bundle.sh "$checksum_bundle" 2>&1 || true)"
  [[ "$output" == *'preflight/checksum failed'* ]] || fail 'Corrupt recovery checksum did not return a stable checksum category.'
  [[ "$output" != *'sha256sum:'* && "$output" != *'orbit-backup.tar'* ]] || fail 'Corrupt recovery checksum exposed raw checksum diagnostics or a member name.'
}

test_hard_interruption_recovery() {
  remove_document_fixture
  if ORBIT_RESTORE_TEST_MODE=true ORBIT_RESTORE_TEST_HARD_INTERRUPT_STAGE=after-checkpoint \
    ORBIT_NONINTERACTIVE_RESTORE=true bash scripts/restore.sh --yes "$backup_path" >/dev/null 2>&1; then
    fail 'The hard-interruption seam unexpectedly returned success.'
  fi
  [[ -f "${ORBIT_BACKUP_DIR:-$deploy_dir/backups}/.orbit-restore/restore.journal" ]] ||
    fail 'Hard interruption did not preserve a restore journal.'
  grep -Eq '^database_sha256=[0-9a-f]{64}$' "${ORBIT_BACKUP_DIR:-$deploy_dir/backups}/.orbit-restore/restore.journal" ||
    fail 'Hard interruption journal did not persist a database checkpoint digest.'
  grep -Eq '^documents_sha256=[0-9a-f]{64}$' "${ORBIT_BACKUP_DIR:-$deploy_dir/backups}/.orbit-restore/restore.journal" ||
    fail 'Hard interruption journal did not persist a document checkpoint digest.'
  grep -Eq '^document_kek_sha256=[0-9a-f]{64}$' "${ORBIT_BACKUP_DIR:-$deploy_dir/backups}/.orbit-restore/restore.journal" ||
    fail 'Hard interruption journal did not persist a checkpoint-key digest.'
  if health_check; then fail 'Orbit restarted after hard interruption.'; fi
  test_import_refuses_existing_journal
  test_corrupted_checkpoint_integrity
  if ORBIT_NONINTERACTIVE_RESTORE=true bash scripts/restore.sh --yes "$backup_path" >/dev/null 2>&1; then
    fail 'A new restore overwrote unfinished interruption evidence.'
  fi
  bash scripts/restore.sh --recover >/dev/null
  wait_for_health
  assert_fixture_absent
  run_valid_restore
}

test_import_refuses_existing_journal() {
  local before_key_hash before_started_at after_started_at
  before_key_hash="$(sha256sum "$live_kek" | awk '{print $1}')"
  before_started_at="$(docker inspect --format '{{.State.StartedAt}}' orbit)"
  if printf '%s\n%s\n' 'orbit-test-recovery-passphrase' 'IMPORT RECOVERY' |
    ORBIT_RECOVERY_TEST_MODE=true bash scripts/import-recovery-bundle.sh "$recovery_bundle_path" >/dev/null 2>&1; then
    fail 'Recovery import accepted an unfinished restore journal.'
  fi
  [[ -f "${ORBIT_BACKUP_DIR:-$deploy_dir/backups}/.orbit-restore/restore.journal" ]] ||
    fail 'Recovery import removed unfinished restore evidence.'
  if health_check; then fail 'Recovery import restarted Orbit despite unfinished restore evidence.'; fi
  after_started_at="$(docker inspect --format '{{.State.StartedAt}}' orbit)"
  [[ "$after_started_at" == "$before_started_at" ]] || fail 'Recovery import started Orbit while refusing an unfinished restore.'
  [[ "$(sha256sum "$live_kek" | awk '{print $1}')" == "$before_key_hash" ]] ||
    fail 'Recovery import changed the live document key while refusing an unfinished restore.'
  assert_fixture_absent
}

test_corrupted_checkpoint_integrity() {
  local restore_root="${ORBIT_BACKUP_DIR:-$deploy_dir/backups}/.orbit-restore"
  local restore_id checkpoint_key checkpoint_documents checkpoint_documents_backup before_key_hash output
  restore_id="$(awk -F= '$1 == "restore_id" { print $2 }' "$restore_root/restore.journal")"
  checkpoint_key="$restore_root/checkpoint-$restore_id/document-kek"
  checkpoint_documents="$restore_root/checkpoint-$restore_id/documents.tar"
  checkpoint_documents_backup="$test_directory/checkpoint-documents.tar.backup"
  before_key_hash="$(sha256sum "$live_kek" | awk '{print $1}')"
  cp -- "$checkpoint_documents" "$checkpoint_documents_backup"

  printf '%064d\n' 1 > "$checkpoint_key"
  output="$(bash scripts/restore.sh --recover 2>&1 || true)"
  [[ "$output" == *'recovery/integrity failed'* ]] || fail 'Recovery did not reject a different valid checkpoint document key by digest.'
  if [[ "$output" == *'sha256='* ]]; then
    fail 'Checkpoint integrity failure exposed a digest.'
  fi
  [[ -f "$restore_root/restore.journal" && -f "$checkpoint_key" ]] ||
    fail 'Corrupted checkpoint-key recovery did not preserve durable evidence.'
  if health_check; then fail 'Corrupted checkpoint-key recovery restarted Orbit.'; fi
  [[ "$(sha256sum "$live_kek" | awk '{print $1}')" == "$before_key_hash" ]] ||
    fail 'Corrupted checkpoint-key recovery changed the live document key.'
  assert_fixture_absent
  cp -- "$live_kek" "$checkpoint_key"
  chmod 600 "$checkpoint_key"

  printf '\001' | dd of="$checkpoint_documents" bs=1 count=1 conv=notrunc status=none
  output="$(bash scripts/restore.sh --recover 2>&1 || true)"
  [[ "$output" == *'recovery/integrity failed'* ]] || fail 'Recovery accepted same-length checkpoint document corruption.'
  [[ -f "$restore_root/restore.journal" && -f "$checkpoint_documents" ]] ||
    fail 'Same-length checkpoint corruption did not preserve durable evidence.'
  if health_check; then fail 'Same-length checkpoint corruption restarted Orbit.'; fi
  assert_fixture_absent
  cp -- "$checkpoint_documents_backup" "$checkpoint_documents"
  chmod 600 "$checkpoint_documents"
}

test_wrong_recovery_material() {
  local before_key_hash
  before_key_hash="$(sha256sum "$live_kek" | awk '{print $1}')"
  if printf '%s\n' 'orbit-wrong-recovery-passphrase' |
    ORBIT_RECOVERY_TEST_MODE=true bash scripts/import-recovery-bundle.sh "$recovery_bundle_path" >/dev/null 2>&1; then
    fail 'Import accepted wrong recovery material.'
  fi
  [[ "$(sha256sum "$live_kek" | awk '{print $1}')" == "$before_key_hash" ]] ||
    fail 'Wrong recovery material replaced the live document key.'
  health_check || fail 'Orbit was not healthy after wrong recovery material was rejected.'
  assert_fixture_present
  assert_recovery_jobs_restored
}

# #1420: the bundle brings its own key, so importing it into a deployment whose
# live document key file is gone must work -- nothing to set aside -- and leave
# Orbit healthy on the backup's data with the key installed. The key is moved
# aside the way test_local_key_rejections does (teardown puts it back if this
# fails midway); the recovery bundle was exported from this same key, so the
# installed key must equal the one moved aside.
test_import_with_missing_key() {
  local original_key_hash output
  original_key_hash="$(sha256sum "$live_kek" | awk '{print $1}')"
  key_backup="$test_directory/document-kek.import-missing.backup"
  mv -- "$live_kek" "$key_backup"
  if ! output="$(printf '%s\n%s\n%s\n' 'orbit-test-recovery-passphrase' 'IMPORT RECOVERY' 'RESTORE' |
    ORBIT_RECOVERY_TEST_MODE=true bash scripts/import-recovery-bundle.sh "$recovery_bundle_path" 2>&1)"; then
    fail "Recovery import refused a deployment whose live document key is missing: ${output}"
  fi
  [[ "$output" != *'document key is missing'* ]] || fail 'Recovery import still reports the missing live document key.'
  [[ -f "$live_kek" && ! -L "$live_kek" ]] || fail 'Recovery import did not install the bundle document key.'
  [[ "$(sha256sum "$live_kek" | awk '{print $1}')" == "$original_key_hash" ]] ||
    fail 'Recovery import installed a document key other than the bundle key.'
  [[ ! -e "$live_kek.import-rollback" ]] || fail 'Recovery import left a rollback key behind although there was no key to set aside.'
  [[ ! -f "${ORBIT_BACKUP_DIR:-$deploy_dir/backups}/.orbit-restore/restore.journal" ]] ||
    fail 'Recovery import left its restore journal behind.'
  wait_for_health
  assert_fixture_present
  assert_recovery_jobs_restored
  assert_credential_fixture_present
  check_real_document 'after the recovery-bundle import'
  insert_post_backup_session_fixture
  rm -f -- "$key_backup"
  key_backup=""
}

test_directory="$(mktemp -d "${TMPDIR:-/tmp}/orbit-backup-test.XXXXXX")"
# From here the deployment is changed, so teardown puts it back (#1241).
touched=1
fixtures_seeded=1
seed_real_document
compose exec -T --user orbit:orbit orbit-app sh -c \
  'mkdir -p /var/lib/orbit/documents/objects/aa/aa /var/lib/orbit/documents/objects/cc/cc /var/lib/orbit/documents/staging && printf "%s" "orbit-backup-ciphertext-00001" > "$1" && printf "%s" "orbit-imap-attachment-00001" > "$2" && printf "%s" "orbit-encrypted-recovery-00001" > "$3"' \
  sh "$storage_path" "$attachment_storage_path" "$staging_path"
expected_hash="$(compose exec -T orbit-app sha256sum "$storage_path" | awk '{print $1}')"
attachment_expected_hash="$(compose exec -T orbit-app sha256sum "$attachment_storage_path" | awk '{print $1}')"
insert_document_fixture "$expected_hash"
insert_credential_fixture

backup_output="$(bash scripts/backup.sh)"
backup_path="${backup_output#Orbit backup created: }"
[[ -f "$backup_path" ]] || fail 'Backup script did not return a bundle path.'
bash scripts/backup.sh --verify "$backup_path" >/dev/null
# Deliberately after the backup: see insert_post_backup_session_fixture's own
# comment for why this session must NOT be part of the archive under test.
insert_post_backup_session_fixture
create_recovery_bundle

# A plain statement, never behind `if`, `||`, `&&` or `!`: see run_scenario.
scenario_table run_scenario

remove_document_fixture
assert_fixture_absent
remove_credential_fixture
drop_post_backup_table
fixtures_removed=1

print_summary
