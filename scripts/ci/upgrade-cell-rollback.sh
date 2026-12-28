#!/usr/bin/env bash
#
# Upgrade matrix (#1987, note 74182 decision 10): the rollback cell, SLOT
# (latest-1 when unset) x plain. Steps 0-6 are upgrade-cell.sh's (#1664),
# sourced as a library. The
# candidate is replaced by a fixture built from it whose application exits on
# start while its command-line engine still runs (the image's CMD only), and
# that fixture is what the cell's own registry and manifest carry. The update
# must then roll back: exit 1, `update rollback result=complete
# files=restored containers=previous data=restored`, `action=retry`, the
# previous version healthy, the seeded row and document read back, .env-orbit
# byte for byte the earlier one, and the update's backup kept. Verdict line as
# upgrade-cell.sh, with shape=rollback.
#
# SLOT=latest-3 (#2113, Done-when 3) runs only when latest-3's release is a
# blocked starting release, and SKIPs naming #2113 otherwise. Its old release
# first updates to the stop with the stop's own installer, as upgrade-cell.sh
# does (step=stop, with a readback after it); the candidate's failing update
# then starts from the stop, and the rollback must leave the stop's files:
# its image running, .env-orbit and scripts/ byte for byte the stop's
# (stop-files-restored), and the seeded data read back.
#
# Environment: upgrade-cell.sh's. The fixture is built FROM ORBIT_IMAGE_TAG
# once image.tar is loaded.
set -Eeuo pipefail

# shellcheck source=scripts/ci/upgrade-cell.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/upgrade-cell.sh"
# shellcheck source=scripts/release-metadata-patterns.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../release-metadata-patterns.sh"

FIXTURE_TAG='' OLD_IMAGE=''

# The fixture image goes too, then upgrade-cell.sh's clean-up and verdict.
cell_rollback_finish() {
  local rc=$?
  set +e
  [[ -z $FIXTURE_TAG ]] || docker rmi "$FIXTURE_TAG" >/dev/null 2>&1 || true
  (exit "$rc")
  cell_finish
}

# Step 1, for the fixture: load the candidate, build the fixture from it, and
# publish the fixture through the same disposable registry and test manifest.
cell_rollback_registry() {
  [[ ${UPGRADE_CELL_SKIP_REGISTRY:-0} != 1 ]] || return 0
  local outputs="$LOGDIR/registry.outputs" fixture_id
  : >"$outputs"
  FIXTURE_TAG="orbit-rollback-fixture:${ORBIT_RUN_ID:?}-${ORBIT_RUN_ATTEMPT:?}"
  { docker load --input image.tar &&
    printf 'FROM %s\nCMD ["sh", "-c", "exit 1"]\n' "${ORBIT_IMAGE_TAG:?}" |
      docker build --quiet --tag "$FIXTURE_TAG" -; } >"$OUT" 2>&1 ||
    fail install fixture-built "$(grep -v '^[[:space:]]*$' "$OUT" | tail -n 1 || true)"
  fixture_id="$(docker image inspect --format '{{.Id}}' "$FIXTURE_TAG" 2>/dev/null || true)"
  [[ $fixture_id =~ $ORBIT_DIGEST_PATTERN ]] || fail install fixture-built "could not read the fixture image's ID"
  { TESTED_IMAGE_TAG="$FIXTURE_TAG" TESTED_IMAGE_ID="$fixture_id" GITHUB_OUTPUT="$outputs" \
      ORBIT_TEST_MANIFEST_UPDATE_FROM="${STOP_VERSION:-$VERSION}" ORBIT_TEST_MANIFEST_RELEASES="$MANIFEST_RELEASES" \
      TESTED_IMAGE_VERSION="${ORBIT_IMAGE_VERSION:-}" \
      bash "$REPO_ROOT/scripts/ci/start-installer-registry.sh"; } >"$OUT" 2>&1 ||
    { REGISTRY_NAME="$(sed -n 's/^registry_name=//p' "$outputs")" REGISTRY_ID="$(sed -n 's/^registry_id=//p' "$outputs")"
      fail install candidate-registry "$(grep -v '^[[:space:]]*$' "$OUT" | tail -n 1 || true)"; }
  REGISTRY_NAME="$(sed -n 's/^registry_name=//p' "$outputs")"
  REGISTRY_ID="$(sed -n 's/^registry_id=//p' "$outputs")"
  ORBIT_RELEASE_MANIFEST="$(sed -n 's/^release_manifest=//p' "$outputs")"
  export ORBIT_RELEASE_MANIFEST
}

# Before step 7: what the rollback must bring back.
cell_rollback_before() {
  cp -p -- "$TARGET/.env-orbit" "$LOGDIR/env-orbit.before" || fail update env-saved "could not copy .env-orbit before the update"
  OLD_IMAGE="$(sed -n 's/^ORBIT_IMAGE=//p' "$TARGET/.env-orbit" | tail -n 1)"
  [[ -n $OLD_IMAGE ]] || fail update env-saved "no ORBIT_IMAGE in .env-orbit before the update"
  # From the stop (#2113): its scripts/ too, for stop-files-restored.
  [[ -z $STOP_VERSION ]] || cp -pR -- "$TARGET/scripts" "$LOGDIR/scripts.before" ||
    fail update env-saved "could not copy scripts/ before the update"
}

# Step 7: as upgrade-cell.sh's, but the update must fail and roll back.
cell_rollback_update() {
  local status=0 terminal
  in_target env ORBIT_REGISTRY="$REGISTRY_ADDR" ORBIT_REPOSITORY="${IMAGE_NAME:?}" ORBIT_CHANNEL=preview \
    ORBIT_RELEASE_MANIFEST="${ORBIT_RELEASE_MANIFEST:?}" bash "$NEW_INSTALLER" --plain --update || status=$?
  ((status == 1)) || fail_from_out update update-exited-1
  grep -qE '^update rollback result=complete files=restored containers=previous data=restored backup=' "$OUT" ||
    fail_from_out update rollback-complete
  terminal="$(grep -E '^phase=[a-z-]+ component=[a-z-]+ state=failed ' "$OUT" | tail -n 1 || true)"
  [[ $terminal == *' action=retry '* ]] ||
    fail update rollback-action-retry "the update's terminal event is not action=retry"
}

# Step 8, in order, stopping at the first failure.
cell_rollback_assert() {
  local running response
  running="$(docker inspect orbit --format '{{.Config.Image}}' 2>/dev/null || true)"
  [[ $running == "$OLD_IMAGE" ]] || fail assert previous-image-running "the running container image is not the previous release's"
  response="$(curl --fail --silent --show-error --max-time 30 --max-filesize 65536 "$BASE_URL/api/health" 2>&1 || true)"
  jq --exit-status '.status == "ready" and .service == "orbit"' <<<"$response" >/dev/null 2>&1 ||
    fail assert previous-version-healthy "the previous version does not answer ready"
  cmp -s -- "$LOGDIR/env-orbit.before" "$TARGET/.env-orbit" ||
    fail assert env-byte-identical ".env-orbit differs from the one before the update"
  [[ -z $STOP_VERSION ]] || diff -r -- "$LOGDIR/scripts.before" "$TARGET/scripts" >/dev/null 2>&1 ||
    fail assert stop-files-restored "scripts/ differs from the stop $STOP_VERSION's after the rollback"
  "$SEED" readback "$TARGET" "$BASE_URL" >"$OUT" 2>&1 || fail_from_out assert readback-exited-0
  local name
  local -a taken=()
  while IFS= read -r name; do
    [[ -n $name ]] || continue
    grep -qxF -- "$name" <<<"$BACKUPS_BEFORE" || taken+=("$name")
  done < <(cell_list_backups)
  ((${#taken[@]} == 1)) || fail assert update-backup-kept "the update left ${#taken[@]} new backups/orbit-*.tar files, not exactly one"
  in_target bash scripts/backup.sh --verify "$TARGET/backups/${taken[0]}" || fail_from_out assert update-backup-verifies
}

main_rollback() {
  SLOT="${SLOT:-latest-1}" SHAPE=rollback SHAPE_SCRIPT=plain
  cell_init
  trap cell_rollback_finish EXIT
  cell_refuse_overrides
  cell_skip_checks
  # latest-1 rolls back in one hop. Another slot runs only for a blocked
  # starting release, rolling back onto its stop (#2113).
  if [[ $SLOT != latest-1 ]]; then
    cell_stop_plan
    [[ -n $STOP_VERSION ]] ||
      skip "the $SLOT rollback cell runs only for a blocked starting release, and $VERSION is not one (#2113)"
  fi
  mkdir -p "$TARGET"
  cell_rollback_registry
  cell_old_tree
  cell_stop_tree
  cell_shape provision
  cell_old_install
  cell_seed
  cell_shape after_install
  cell_stop_update
  cell_backups_before
  cell_rollback_before
  cell_rollback_update
  cell_rollback_assert
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main_rollback "$@"
fi
