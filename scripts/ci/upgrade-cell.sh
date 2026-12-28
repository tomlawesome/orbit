#!/usr/bin/env bash
#
# Upgrade matrix (#1664, part of #1647): one cell, one old version x one shape.
#
# Installs the old release, seeds it, updates it with the candidate's own
# installer and checks the result. Prints exactly one verdict line, last, and
# writes it to upgrade-cells/<slot>-<shape>.{line,xml} (JUnit) under the
# working directory:
#   upgrade-cell PASS version=<v> shape=<s> seconds=<n>
#   upgrade-cell FAIL version=<v> shape=<s> step=<step> assertion=<id> detail="<one line>"
#   upgrade-cell SKIP version=<v|-> shape=<s> reason="<why>"
# Exit 0 for PASS and SKIP, 1 for FAIL.
#
# A blocked starting release (#2113, BLOCKED_STARTING_RELEASES in
# upgrade-versions.mjs) cannot update straight to the candidate, so its cell has
# two hops: after the seed it checks that the candidate's update is refused
# before anything changes, with the app still running and naming the stop,
# then updates to the stop (slot latest-1, the newest release) with the stop's
# own installer, pinned with ORBIT_CHANNEL=<tag> as step 4 pins the old
# release, then to the candidate. Every other cell is unchanged.
#
# Every step's output goes to a private temp file: the installer and seed
# output can carry a claim code. Only sanitised lines leave it: the last one in
# the verdict and, when a step fails, its last 5 on stderr (#1746).
#
# Environment: SLOT, SHAPE, ORBIT_UPGRADE_SLOT_<NAME>, IMAGE_NAME (the candidate repository),
# ORBIT_RELEASE_MANIFEST (candidate manifest; step 1 replaces it with the one it
# writes), and for step 1 what `acceptance` uses: ORBIT_IMAGE_TAG,
# ORBIT_IMAGE_ID, ORBIT_RUN_ID, ORBIT_RUN_ATTEMPT. CI_IMAGE_CACHE_GHCR, when
# set, is the registry step 4's old release is pulled from (#1746).
# SHAPE_SCRIPT names the shape script when it differs from SHAPE (the verdict
# label); #1666 sets it. Test hooks: UPGRADE_CELL_{OLD_INSTALLER,NEW_INSTALLER,SEED,SHAPES_DIR,
# OLD_TREE,TARGET,STOP_INSTALLER,STOP_TREE} and UPGRADE_CELL_SKIP_REGISTRY=1 (skips step 1);
# refused when CI is set (cell_refuse_overrides).
#
# Run as a script it does everything. Sourced (#1666's launcher cell), it
# defines cell_init and the step functions cell_refuse_overrides,
# cell_skip_checks, cell_registry,
# cell_old_tree, cell_shape, cell_old_install, cell_seed and cell_assert;
# the caller installs its own cell_finish trap.
set -Eeuo pipefail

REGISTRY_ADDR=127.0.0.1:5000

# one_line: stdin to a single sanitised line of at most 200 characters. Claim
# codes and anything token-shaped (16+ characters with a digit) are redacted,
# quotes and backslashes are replaced so the line sits inside detail="...".
# shellcheck disable=SC1003 # the backslash is a literal character to translate
one_line() {
  tr '\r\n\t' '   ' |
    sed -E 's/(claim code|#claim=)[: =]*[^ ]+/\1 [redacted]/Ig' |
    awk '{ for (i = 1; i <= NF; i++) if (length($i) >= 16 && $i ~ /[0-9]/) $i = "[redacted]"; print }' |
    tr '"\\' "'/" | cut -c1-200
}

xml_attr() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g'; }

cell_init() {
  : "${SLOT:?SLOT is required}" "${SHAPE:?SHAPE is required}"
  REPO_ROOT="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
  WORK="$PWD"
  SHAPES_DIR="${UPGRADE_CELL_SHAPES_DIR:-$REPO_ROOT/scripts/ci/upgrade-shapes}"
  SEED="${UPGRADE_CELL_SEED:-$REPO_ROOT/scripts/ci/upgrade-seed.sh}"
  NEW_INSTALLER="${UPGRADE_CELL_NEW_INSTALLER:-$REPO_ROOT/scripts/install.sh}"
  OLD_TREE="${UPGRADE_CELL_OLD_TREE:-$WORK/old}"
  OLD_INSTALLER="${UPGRADE_CELL_OLD_INSTALLER:-$OLD_TREE/scripts/install.sh}"
  TARGET="${UPGRADE_CELL_TARGET:-$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/orbit-upgrade-target.XXXXXX")}"
  # #2115: a local run shares one Docker daemon with real deployments, and the
  # installer's default Compose project is "orbit". Give this cell its own
  # project, before the old installer runs; the installer, the shapes and the
  # clean-up below all see it through the environment. In CI each job has its
  # own daemon, so the name changes nothing there. The name keeps this cell's
  # volumes and networks apart and limits the clean-up to them. It does not
  # rename the fixed container names in docker-compose.yml, which still clash:
  # a cell cannot run beside a real Orbit on the same Docker daemon.
  COMPOSE_PROJECT_NAME="orbit-cell-${SLOT}-${SHAPE}-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
  COMPOSE_PROJECT_NAME="$(printf '%s' "$COMPOSE_PROJECT_NAME" | tr 'A-Z' 'a-z')"
  export COMPOSE_PROJECT_NAME
  LOGDIR="$(mktemp -d)"
  OUT="$LOGDIR/step.out"
  slot_var="ORBIT_UPGRADE_SLOT_$(printf '%s' "$SLOT" | tr 'a-z-' 'A-Z_')"
  VERSION="${!slot_var:-}"
  V_KIND='' V_LINE='' REGISTRY_NAME='' REGISTRY_ID='' BACKUPS_BEFORE=''
  # A blocked starting release's stop and the manifest's releases (#2113); empty otherwise.
  STOP_VERSION='' MANIFEST_RELEASES=''
  STOP_TREE="${UPGRADE_CELL_STOP_TREE:-$WORK/stop}"
  STOP_INSTALLER="${UPGRADE_CELL_STOP_INSTALLER:-$STOP_TREE/scripts/install.sh}"
  # The oidc cell's stand-in provider (#1750); empty for every other shape.
  OIDC_CONTAINER='' OIDC_IMAGE='' SHIM_DIR=''
  # Port from the provisioned .env-orbit when there is one; the example's default otherwise.
  BASE_URL="http://127.0.0.1:3000"
  SECONDS=0
}

# verdict_* record the outcome; cell_finish prints it after clean-up.
skip() {
  V_KIND=SKIP
  V_LINE="upgrade-cell SKIP version=${VERSION:--} shape=$SHAPE reason=\"$1\""
  exit 0
}

# fail STEP ID DETAIL: DETAIL is sanitised here.
fail() {
  V_KIND=FAIL
  V_LINE="upgrade-cell FAIL version=${VERSION:--} shape=$SHAPE step=$1 assertion=$2 detail=\"$(printf '%s' "$3" | one_line)\""
  exit 1
}

# fail_from_out STEP DEFAULT_ID: the id the script printed, else DEFAULT_ID; the
# detail it printed, else its last non-blank line.
fail_from_out() {
  local id detail
  id="$(grep -oE 'assertion=[A-Za-z0-9_-]+' "$OUT" | tail -n 1 | cut -d= -f2 || true)"
  detail="$(sed -nE 's/.*detail="([^"]*)".*/\1/p' "$OUT" | tail -n 1)"
  [[ -n $detail ]] || detail="$(grep -v '^[[:space:]]*$' "$OUT" | tail -n 1 || true)"
  # The verdict keeps one line; the job log also gets the step's own last words
  # (Docker's, say), redacted the same way (#1746).
  local line
  while IFS= read -r line; do
    printf 'upgrade-cell output: %s\n' "$(printf '%s' "$line" | one_line)" >&2
  done < <(grep -v '^[[:space:]]*$' "$OUT" | tail -n 5 || true)
  fail "$1" "${id:-$2}" "$detail"
}

# in_target CMD...: run in the install directory, output to $OUT.
in_target() { (cd "$TARGET" && "$@") >"$OUT" 2>&1; }

# Step 0a (#2152): later pipelines stand on a pass, so in CI nothing may be
# swapped for a stand-in. Every UPGRADE_CELL_* variable is refused, so that a new
# test hook is too, except the two inputs the launcher job itself sets.
cell_refuse_overrides() {
  [[ -n ${CI:-} ]] || return 0
  local name
  for name in "${!UPGRADE_CELL_@}"; do
    [[ -n ${!name} ]] || continue
    if [[ $SHAPE == launcher ]]; then
      [[ $name != UPGRADE_CELL_LAUNCHER_SRC ]] || continue
      [[ $name != UPGRADE_CELL_OLD_TREE || -z ${CI_PROJECT_DIR:-} || ${!name} != "$CI_PROJECT_DIR/.orbit-upgrade-old" ]] || continue
    fi
    fail install test-override-refused "$name is a test override and is refused in CI"
  done
}

# Step 0.
cell_skip_checks() {
  # orbit_lane_admits is a CI shell function; it is only there when exported or sourced.
  if declare -F orbit_lane_admits >/dev/null && ! orbit_lane_admits upgrade_cell >/dev/null; then
    skip "this pipeline's lane does not run the upgrade cells (#1647)"
  fi
  [[ -n $VERSION ]] || skip "slot $SLOT is empty"
}

# Step 0b (#2113): a blocked starting release goes through the newest release.
# The candidate's manifest then lists the newest releases as the real one does:
# all of them in releases, the stop (not the blocked one) in updateFrom.
cell_stop_plan() {
  node "$REPO_ROOT/scripts/ci/upgrade-versions.mjs" --is-blocked "$VERSION" >/dev/null 2>&1 || return 0
  STOP_VERSION="${ORBIT_UPGRADE_SLOT_LATEST_1:-}"
  [[ -n $STOP_VERSION && $STOP_VERSION != "$VERSION" ]] ||
    fail install stop-release-named "$VERSION is a blocked starting release (#2113) and slot latest-1 names no newer release to update through"
  local i=1 var
  while var="ORBIT_UPGRADE_SLOT_LATEST_$i" && [[ -n ${!var:-} ]]; do
    MANIFEST_RELEASES+="${MANIFEST_RELEASES:+ }${!var}"
    i=$((i + 1))
  done
}

# Step 1: the same scripts `acceptance` runs, then the candidate manifest they write.
cell_registry() {
  [[ ${UPGRADE_CELL_SKIP_REGISTRY:-0} != 1 ]] || return 0
  local outputs="$LOGDIR/registry.outputs"
  : >"$outputs"
  { docker load --input image.tar &&
    # The candidate updates this cell's own old release, so the manifest must
    # list it in updateFrom or install.sh refuses the path (#1665); for a
    # blocked one it lists the stop instead (#2113).
    TESTED_IMAGE_TAG="${ORBIT_IMAGE_TAG:?}" TESTED_IMAGE_ID="${ORBIT_IMAGE_ID:?}" GITHUB_OUTPUT="$outputs" \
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

# Step 2.
cell_old_tree() {
  [[ -z ${UPGRADE_CELL_OLD_TREE:-} ]] || return 0
  { git fetch --depth=1 origin tag "$VERSION" &&
    mkdir -p "$OLD_TREE" &&
    git archive "$VERSION" scripts .env-orbit.example | tar -xf - -C "$OLD_TREE"; } >"$OUT" 2>&1 ||
    fail install old-tree-fetched "$(grep -v '^[[:space:]]*$' "$OUT" | tail -n 1 || true)"
}

# Step 2b (#2113): the stop release's scripts, as step 2 fetches the old one's.
cell_stop_tree() {
  [[ -n $STOP_VERSION && -z ${UPGRADE_CELL_STOP_TREE:-} ]] || return 0
  { git fetch --depth=1 origin tag "$STOP_VERSION" &&
    mkdir -p "$STOP_TREE" &&
    git archive "$STOP_VERSION" scripts .env-orbit.example | tar -xf - -C "$STOP_TREE"; } >"$OUT" 2>&1 ||
    fail install stop-tree-fetched "$(grep -v '^[[:space:]]*$' "$OUT" | tail -n 1 || true)"
}

# cell_shape VERB: provision (step 3) and after_install (step 6); assert is cell_assert's.
cell_shape() {
  # The stop tells a shape the update came in two hops (#2118); empty on one.
  UPGRADE_CELL_STOP_VERSION="$STOP_VERSION" \
    "$SHAPES_DIR/${SHAPE_SCRIPT:-$SHAPE}.sh" "$1" "$TARGET" "$OLD_TREE" >"$OUT" 2>&1 || fail_from_out shape shape-exited-0
  if [[ -f $TARGET/.env-orbit ]]; then
    local port
    port="$(sed -n 's/^ORBIT_PORT=//p' "$TARGET/.env-orbit" | tail -n 1 | tr -d "\"'\r")"
    BASE_URL="http://127.0.0.1:${port:-3000}"
  fi
}

# The oidc cell's stand-in provider (#1750). The old installers check the
# provider at install, from inside the engine container, over verified https,
# so this runs the tests/oidc sidecar as scripts/test-install-acceptance.sh
# does (start_oidc, write_shim; copied minimally from there) in whatever docker
# daemon is current: the in-job dockerd in CI, the user's rootless docker on a
# developer host. Nothing needs --privileged. Verification is never turned off:
# the engine is handed the sidecar's own certificate as its trusted CA.
OIDC_HOST=orbit-oidc.invalid
OIDC_ISSUER_URL="https://${OIDC_HOST}:4443/"

# Step 3b: start the sidecar, take its CA, and write the docker shim into SHIM_DIR.
cell_oidc_start() {
  [[ $SHAPE == oidc ]] || return 0
  local waited=0 host_port address ca="$LOGDIR/oidc-ca.pem"
  OIDC_CONTAINER="orbit-upgrade-oidc-$SLOT-$$"
  OIDC_IMAGE="$OIDC_CONTAINER:test"
  {
    docker build --quiet -t "$OIDC_IMAGE" \
      --build-arg "OIDC_BASE_IMAGE_PREFIX=${OIDC_BASE_IMAGE_PREFIX:-}" "$REPO_ROOT/tests/oidc" &&
      docker run --detach --name "$OIDC_CONTAINER" --env TEST_OIDC_ISSUER="$OIDC_ISSUER_URL" \
        --publish "127.0.0.1::4443" "$OIDC_IMAGE"
  } >"$OUT" 2>&1 || fail install oidc-provider-started "could not start the stand-in OIDC provider"
  host_port="$(docker port "$OIDC_CONTAINER" 4443/tcp | sed -n 's/^127\.0\.0\.1:\([0-9]*\)$/\1/p')"
  [[ $host_port =~ ^[0-9]+$ ]] || fail install oidc-provider-started "could not read the OIDC provider's published port"
  address="$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$OIDC_CONTAINER")"
  [[ $address =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
    fail install oidc-provider-started "could not read the OIDC provider's bridge address"
  until openssl s_client -connect "127.0.0.1:${host_port}" -showcerts </dev/null 2>/dev/null |
    openssl x509 -outform pem >"$ca" 2>/dev/null && [[ -s $ca ]]; do
    waited=$((waited + 1))
    [[ $waited -lt 30 ]] || fail install oidc-provider-started "the OIDC provider did not serve TLS within 30s"
    sleep 1
  done
  chmod 644 "$ca"
  curl --fail --silent --show-error --cacert "$ca" --resolve "${OIDC_HOST}:${host_port}:127.0.0.1" \
    "https://${OIDC_HOST}:${host_port}/.well-known/openid-configuration" >"$LOGDIR/oidc-discovery.json" 2>"$OUT" ||
    fail install oidc-provider-started "the OIDC provider did not serve a discovery document"
  grep -qF "\"issuer\":\"$OIDC_ISSUER_URL\"" "$LOGDIR/oidc-discovery.json" ||
    fail install oidc-provider-started "the OIDC provider did not serve a discovery document naming $OIDC_ISSUER_URL"
  local real_docker
  real_docker="$(command -v docker)" || fail install oidc-provider-started "docker is required"
  SHIM_DIR="$LOGDIR/shim"
  mkdir -p "$SHIM_DIR"
  # Everything reaches the real docker unchanged except the install engine's
  # one `docker run`, which also gets the host entry and the CA.
  cat >"$SHIM_DIR/docker" <<SHIM
#!/usr/bin/env bash
set -Eeuo pipefail
if [[ "\${1:-}" == "run" && " \$* " == *" /opt/orbit/cli/orbit.js install "* ]]; then
  exec "$real_docker" run --add-host "${OIDC_HOST}:${address}" \\
    -v "$ca:/orbit-test-oidc-ca.pem:ro" -e NODE_EXTRA_CA_CERTS=/orbit-test-oidc-ca.pem "\${@:2}"
fi
exec "$real_docker" "\$@"
SHIM
  chmod 755 "$SHIM_DIR/docker"
}

# Step 4.
# In CI the old release's image comes through the GHCR image cache, as every
# other ghcr.io pull there does (#1510); the in-job daemon's mirror covers
# Docker Hub only (#1746). Digests are the same through the cache.
cell_old_install() {
  local registry=(-u ORBIT_REGISTRY)
  [[ -z ${CI_IMAGE_CACHE_GHCR:-} ]] || registry=(ORBIT_REGISTRY="$CI_IMAGE_CACHE_GHCR")
  # Step 1 exported the candidate's manifest for the update; the old release
  # installs from its own signed manifest, fetched for its channel (#1747).
  in_target env -u ORBIT_RELEASE_MANIFEST "${registry[@]}" PATH="${SHIM_DIR:+$SHIM_DIR:}$PATH" ORBIT_CHANNEL="$VERSION" bash "$OLD_INSTALLER" --plain --install || fail_from_out install install-exited-0
}

# Step 5.
cell_seed() {
  "$SEED" seed "$TARGET" "$BASE_URL" >"$OUT" 2>&1 || fail_from_out seed seed-exited-0
}

# The folder's backups/orbit-*.tar names, one per line.
cell_list_backups() {
  local file
  for file in "$TARGET"/backups/orbit-*.tar; do
    [[ ! -f $file ]] || printf '%s\n' "${file##*/}"
  done
}

# Before step 7: the backups already there, so step 8 finds the one the update
# took itself (#1985).
cell_backups_before() {
  BACKUPS_BEFORE="$(cell_list_backups)"
}

# Step 7: ORBIT_CHANNEL=preview because any other channel counts as stable, and
# with cosign on PATH install.sh then refuses the candidate's missing
# countersignature (spike, #1647). install.sh builds the image name from
# ORBIT_REGISTRY/ORBIT_REPOSITORY and ignores the manifest's repository.
cell_update() {
  in_target env PATH="${SHIM_DIR:+$SHIM_DIR:}$PATH" ORBIT_REGISTRY="$REGISTRY_ADDR" ORBIT_REPOSITORY="${IMAGE_NAME:?}" ORBIT_CHANNEL=preview \
    ORBIT_RELEASE_MANIFEST="${ORBIT_RELEASE_MANIFEST:?}" bash "$NEW_INSTALLER" --plain --update ||
    fail_from_out update update-exited-0
  grep -q 'preflight passed' "$OUT" || fail update preflight-accepted "the update did not print its preflight-passed line"
}

# What an update leaves in the folder besides .env-orbit (#2113): each
# orbit-install-backups/ entry, each .orbit-install-staging* folder and each
# backups/orbit-*.tar, one name per line.
cell_installer_leftovers() {
  local path
  for path in "$TARGET"/orbit-install-backups "$TARGET"/orbit-install-backups/* "$TARGET"/.orbit-install-staging* "$TARGET"/backups/orbit-*.tar; do
    [[ ! -e $path ]] || printf '%s\n' "${path#"$TARGET"/}"
  done
}

# Step 7a (#2113), a blocked starting release only: the candidate's direct
# update is refused before anything changes, names the stop and its command,
# and leaves the old release running with its data readable.
cell_direct_refused() {
  [[ -n $STOP_VERSION ]] || return 0
  local env_before image_before started_before leftovers_before
  env_before="$(cksum <"$TARGET/.env-orbit" 2>/dev/null || true)"
  leftovers_before="$(cell_installer_leftovers)"
  image_before="$(docker inspect orbit --format '{{.Config.Image}}' 2>/dev/null || true)"
  # The start time proves the refusal restarted nothing; the readback below
  # asks once, so it cannot tell a restart it outlived (#2118).
  started_before="$(docker inspect orbit --format '{{.State.StartedAt}}' 2>/dev/null || true)"
  if in_target env PATH="${SHIM_DIR:+$SHIM_DIR:}$PATH" ORBIT_REGISTRY="$REGISTRY_ADDR" ORBIT_REPOSITORY="${IMAGE_NAME:?}" ORBIT_CHANNEL=preview \
    ORBIT_RELEASE_MANIFEST="${ORBIT_RELEASE_MANIFEST:?}" bash "$NEW_INSTALLER" --plain --update; then
    fail update direct-update-refused "the candidate updated the blocked starting release $VERSION straight away instead of refusing"
  fi
  grep -q 'reason=update-path' "$OUT" || fail_from_out update direct-update-refused
  grep -qF "ORBIT_VERSION=$STOP_VERSION ./update.sh" "$OUT" ||
    fail update refusal-names-stop "the refusal does not name the stop $STOP_VERSION with its ORBIT_VERSION command"
  [[ "$(cksum <"$TARGET/.env-orbit" 2>/dev/null || true)" == "$env_before" ]] ||
    fail update refusal-changed-nothing ".env-orbit changed although the update was refused"
  [[ "$(docker inspect orbit --format '{{.Config.Image}}' 2>/dev/null || true)" == "$image_before" ]] ||
    fail update refusal-changed-nothing "the running container changed although the update was refused"
  [[ -n $started_before && "$(docker inspect orbit --format '{{.State.StartedAt}}' 2>/dev/null || true)" == "$started_before" ]] ||
    fail update refusal-changed-nothing "the app container restarted although the update was refused"
  [[ "$(cell_installer_leftovers)" == "$leftovers_before" ]] ||
    fail update refusal-changed-nothing "the refused update left an install backup, a staging folder or a backup file in the folder"
  # The id the seed prints wins, as in step 8.
  "$SEED" readback "$TARGET" "$BASE_URL" >"$OUT" 2>&1 || fail_from_out update refusal-left-app-running
}

# Step 7b (#2113): the first hop, to the stop, with the stop's own installer
# and its own signed manifest for its channel, as step 4 installs the old one.
cell_stop_update() {
  [[ -n $STOP_VERSION ]] || return 0
  local registry=(-u ORBIT_REGISTRY) applied
  [[ -z ${CI_IMAGE_CACHE_GHCR:-} ]] || registry=(ORBIT_REGISTRY="$CI_IMAGE_CACHE_GHCR")
  in_target env -u ORBIT_RELEASE_MANIFEST "${registry[@]}" PATH="${SHIM_DIR:+$SHIM_DIR:}$PATH" ORBIT_CHANNEL="$STOP_VERSION" \
    bash "$STOP_INSTALLER" --plain --update || fail_from_out stop stop-update-exited-0
  applied=''
  [[ ! -f $TARGET/.env-orbit ]] ||
    applied="$(sed -n 's/^ORBIT_CONFIG_APPLIED_VERSION=//p' "$TARGET/.env-orbit" | tail -n 1 | tr -d "\"'\r")"
  [[ $applied == "$STOP_VERSION" ]] ||
    fail stop stop-version-applied "after the first hop .env-orbit records ${applied:-no version}, not $STOP_VERSION"
  # The document and its page preview after this hop too (Done-when 2); the
  # id the seed prints wins.
  "$SEED" readback "$TARGET" "$BASE_URL" >"$OUT" 2>&1 || fail_from_out stop stop-readback-exited-0
}

# Step 8, in order, stopping at the first failure.
cell_assert() {
  local digest want running env_image
  # The image digest by name: the manifest also holds file checksums.
  digest="$(jq -r '.image.digest // .digest // empty' "${ORBIT_RELEASE_MANIFEST:?}" 2>/dev/null || true)"
  [[ -n $digest ]] || fail assert image-is-candidate "no digest in the candidate manifest"
  want="$REGISTRY_ADDR/$IMAGE_NAME@$digest"
  running="$(docker inspect orbit --format '{{.Config.Image}}' 2>/dev/null || true)"
  env_image="$(sed -n 's/^ORBIT_IMAGE=//p' "$TARGET/.env-orbit" | tail -n 1)"
  [[ $running == "$want" ]] || fail assert image-is-candidate "the running container image is not the candidate's"
  [[ $env_image == "$want" ]] || fail assert image-is-candidate "ORBIT_IMAGE differs from the candidate"
  UPGRADE_CELL_STOP_VERSION="$STOP_VERSION" \
    "$SHAPES_DIR/${SHAPE_SCRIPT:-$SHAPE}.sh" assert "$TARGET" "$OLD_TREE" >"$OUT" 2>&1 || fail_from_out assert assert-exited-0
  "$SEED" readback "$TARGET" "$BASE_URL" >"$OUT" 2>&1 || fail_from_out assert readback-exited-0
  # #1985: the update took exactly one backup of its own, and it verifies.
  local name
  local -a taken=()
  while IFS= read -r name; do
    [[ -n $name ]] || continue
    grep -qxF -- "$name" <<<"$BACKUPS_BEFORE" || taken+=("$name")
  done < <(cell_list_backups)
  ((${#taken[@]} == 1)) || fail assert update-backup-taken "the update left ${#taken[@]} new backups/orbit-*.tar files, not exactly one"
  in_target bash scripts/backup.sh --verify "$TARGET/backups/${taken[0]}" || fail_from_out assert update-backup-verifies
}

# Clean-up, whatever the outcome; its own failures never change the verdict.
cell_cleanup() {
  (cd "$TARGET" && docker compose -p "$COMPOSE_PROJECT_NAME" --env-file .env-orbit down -v --remove-orphans) >/dev/null 2>&1 || true
  REGISTRY_NAME="$REGISTRY_NAME" REGISTRY_ID="$REGISTRY_ID" bash "$REPO_ROOT/scripts/ci/clean-up-installer.sh" >/dev/null 2>&1 || true
  if [[ -n $OIDC_CONTAINER ]]; then
    docker rm -f -v "$OIDC_CONTAINER" >/dev/null 2>&1 || true
    docker rmi "$OIDC_IMAGE" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$LOGDIR"
}

# Verdict last, after clean-up: print it, write the .line and JUnit artefacts.
cell_finish() {
  local rc=$?
  set +e
  trap - EXIT
  cell_cleanup
  if [[ -z $V_KIND ]]; then
    if [[ $rc -eq 0 ]]; then
      V_KIND=PASS V_LINE="upgrade-cell PASS version=$VERSION shape=$SHAPE seconds=$SECONDS"
    else
      V_KIND=FAIL V_LINE="upgrade-cell FAIL version=${VERSION:--} shape=$SHAPE step=shape assertion=cell-error detail=\"the cell script stopped unexpectedly\""
      rc=1
    fi
  fi
  local dir="$WORK/upgrade-cells" base="$SLOT-$SHAPE" failure=''
  mkdir -p "$dir"
  printf '%s\n' "$V_LINE" >"$dir/$base.line"
  [[ $V_KIND != FAIL ]] || failure="<failure message=\"$(printf '%s' "$V_LINE" | xml_attr)\"/>"
  printf '<testsuite name="upgrade-cell" tests="1" failures="%s"><testcase name="%s/%s">%s</testcase></testsuite>\n' \
    "$([[ $V_KIND == FAIL ]] && echo 1 || echo 0)" "${VERSION:--}" "$SHAPE" "$failure" >"$dir/$base.xml"
  printf '%s\n' "$V_LINE"
  exit "$rc"
}

main() {
  cell_init
  trap cell_finish EXIT
  cell_refuse_overrides
  cell_skip_checks
  cell_stop_plan
  mkdir -p "$TARGET"
  cell_registry
  cell_old_tree
  cell_stop_tree
  cell_shape provision
  cell_oidc_start
  cell_old_install
  cell_seed
  cell_shape after_install
  cell_direct_refused
  cell_stop_update
  cell_backups_before
  cell_update
  cell_assert
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
fi
