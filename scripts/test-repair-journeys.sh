#!/usr/bin/env bash
#
# Live evidence for the repair journeys (#532).
#
# scripts/repair.test.mjs proves the repair grammar against a fake docker
# shim: credential rotation never issues a real ALTER ROLE, restart-services
# proves itself with a marker file, and SQLSTATE 28P01 is a canned exit code.
# That is correct unit evidence and it stays. This harness is the other half:
# a real Compose stack, broken for real, recovered by scripts/repair.sh.
#
# The rule this harness lives by: a journey that cannot be run live is
# reported as absent, never approximated. A harness that quietly fakes a
# journey is worse than no harness, because it turns an untested path into a
# green tick. The `absent` list below is printed on every run that has
# anything in it, for exactly that reason.
#
# Isolation: this script names the Compose project outright, so everything it
# creates carries the orbit-repair-journeys project label and can be swept
# even after a SIGKILL. It never touches a project it did not create.
#
# It used to get that label for free from the target directory's name, which
# install.sh took as the project when nothing better was offered. Since #999
# nothing better means `docker-compose.yml`'s own `name: orbit` — the whole
# point of that fix — so every install would land in the `orbit` project and
# this run's sweep would be aimed at somebody else's stack. The check after
# install.sh proves the label rather than trusting it, and would refuse.
#
# Usage: scripts/test-repair-journeys.sh [--keep] [--journey <name>] [--list]
#   ORBIT_REPAIR_JOURNEYS_IMAGE=<ref>  use this image instead of building one
#   ORBIT_REPAIR_JOURNEYS_REGISTRY_IMAGE=<ref>  image for the throwaway local
#                                        registry (default registry:3.1.2 by digest). CI
#                                        sets this to the group dependency
#                                        proxy path (ai/orbit#1022); a local
#                                        run has no proxy credential, so it
#                                        keeps pulling the vendor tag direct.
#   ORBIT_REPAIR_JOURNEYS_PRIOR_VERSION=<vX.Y.Z>  the published release the
#                                        exact-image-prior-version journey
#                                        installs (default: prior_version_default
#                                        below; never below the v0.3.0 floor).
#   CI_IMAGE_CACHE_GHCR=<host:port>      when set (a CI runner), that journey
#                                        pulls the release through this GHCR
#                                        cache, as scripts/ci/upgrade-cell.sh does.
set -Eeuo pipefail

repo_root="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
# shellcheck source=scripts/release-metadata-patterns.sh
source "${repo_root}/scripts/release-metadata-patterns.sh"

# Journeys proven live by this script, in the order they run. The order is
# load-bearing: cancelled-repair refuses the very drift that credential-drift
# then repairs, which is what proves the refusal mutated nothing;
# signal-cleanup runs next, while the drift is still unrepaired, because it
# needs a real --execute --dangerous run to interrupt mid-flight, and its own
# contract requires leaving the drift untouched, so credential-drift (which
# repairs it) and idempotent-rerun (which re-runs that completed repair) still
# see exactly the deployment they see today. The last five (#681) each start
# from, and hand back, the healthy repaired deployment, so their internal
# order is free. exact-image-prior-version (#680) is always last: it tears the
# shared deployment down and installs a different one, a published earlier
# release, because docker-compose.yml's fixed container names leave room for
# one Orbit stack per machine (#536).
readonly journeys=(cancelled-repair signal-cleanup credential-drift idempotent-rerun
                   hostile-value-privacy-negatives retained-volume-new-target
                   interrupted-configuration-migration
                   unsafe-permissions missing-files failed-db-migration
                   unhealthy-app successful-rollback locked-key
                   start-loads-settings push-key-restart
                   exact-image-prior-version)

# Acceptance criteria of #532 with no live evidence yet. Printed on every run
# so the gap is visible in the log rather than implied by a green tick. Empty
# since #680 made exact-image-prior-version live; a journey that cannot be run
# live goes back here rather than being approximated.
readonly absent=()

# The release exact-image-prior-version installs: an operator on a
# still-supported earlier release. Bumped to the newest published release at
# each release, so the journey always proves the release operators are most
# likely to be on. Never below the v0.3.0 floor (ADR-0016 decision 1). A
# release before v0.3.11 fails at the restore: this checkout's restore.sh asks
# the image's engine for --owner-check (#2014), which first shipped there.
readonly prior_version_default=v0.3.12
readonly prior_version_floor=v0.3.0

keep_mode=0 only_journey="" list_mode=0
while (($#)); do
  case "$1" in
    --keep) keep_mode=1 ;;
    --journey) shift; only_journey="${1:-}"; [[ -n "$only_journey" ]] || { printf 'test-repair-journeys: --journey needs a name\n' >&2; exit 2; } ;;
    --list) list_mode=1 ;;
    *) printf 'test-repair-journeys: unknown option %s\n' "$1" >&2; exit 2 ;;
  esac
  shift
done

if [[ "$list_mode" == 1 ]]; then
  printf 'live %s\n' "${journeys[@]}"
  ((${#absent[@]} == 0)) || printf 'absent %s\n' "${absent[@]}"
  exit 0
fi

prior_version="${ORBIT_REPAIR_JOURNEYS_PRIOR_VERSION:-$prior_version_default}"
[[ "$prior_version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  { printf 'test-repair-journeys: ORBIT_REPAIR_JOURNEYS_PRIOR_VERSION must be vX.Y.Z, got %s\n' "$prior_version" >&2; exit 2; }
# `sort -C` succeeds only when its input is already in order: floor first.
printf '%s\n%s\n' "$prior_version_floor" "$prior_version" | sort -V -C ||
  { printf 'test-repair-journeys: %s is below the supported floor %s (ADR-0016)\n' "$prior_version" "$prior_version_floor" >&2; exit 2; }
readonly prior_version

workdir="$(mktemp -d /tmp/orbit-repair-journeys.XXXXXX)"
project="orbit-repair-journeys"
target="$workdir/$project"
registry_name="orbit-repair-journeys-registry"
# Deliberately not the install harness's 5300/3210: the two harnesses must be
# able to run at the same time on one machine without fighting over a port.
registry_port=5301
orbit_port=3211
repository="repair-journeys/orbit"
issuer="https://oidc.repair.invalid/application/o/orbit/"
household_id="7f1d6f2c-3b5e-4a71-9d0c-2e8b5a4c1f33"

note() { printf '[repair-journeys] %s\n' "$*"; }
fail() { printf '[repair-journeys] FAIL: %s\n' "$*" >&2; exit 1; }
result_line() { printf 'journey %s result=%s\n' "$1" "$2"; }

sweep_debris() {
  docker rm -f -v "$registry_name" >/dev/null 2>&1 || true
  docker ps -aq --filter "label=com.docker.compose.project=$project" |
    xargs -r docker rm -f >/dev/null 2>&1 || true
  docker volume ls -q --filter "label=com.docker.compose.project=$project" |
    xargs -r docker volume rm >/dev/null 2>&1 || true
  docker network ls -q --filter "label=com.docker.compose.project=$project" |
    xargs -r docker network rm >/dev/null 2>&1 || true
}

# The background health sampler start-loads-settings runs, when one is live:
# stopped here too, so a cancel during that journey cannot orphan it (#2114).
health_sampler_pid=""

cleanup() {
  local status=$?
  [[ -z "$health_sampler_pid" ]] || kill "$health_sampler_pid" 2>/dev/null || true
  if [[ "$keep_mode" == 1 || ( "$status" -ne 0 && -n "${ORBIT_REPAIR_JOURNEYS_KEEP_ON_FAIL:-}" ) ]]; then
    note "keeping work directory: $target"
    return 0
  fi
  if [[ -f "$target/.env-orbit" && -f "$target/docker-compose.yml" ]]; then
    chmod 600 "$target/.env-orbit" 2>/dev/null || true
    (cd "$target" && docker compose --env-file .env-orbit down --volumes --remove-orphans >/dev/null 2>&1) || true
  fi
  sweep_debris
  rm -rf -- "$workdir"
}
trap cleanup EXIT

command -v docker >/dev/null 2>&1 || fail 'Docker is required.'
command -v curl >/dev/null 2>&1 || fail 'curl is required.'
# Resolved before any shim is put on PATH: the prior-version journey's shim
# hands the prior release's own assets to this one (write_prior_shim).
real_curl="$(command -v curl)"

# --- the deployment under test -------------------------------------------

# install.sh validates OIDC discovery over the network and pulls its image
# from a registry, so a live journey needs both served locally: a curl shim
# for the fixture discovery document, and a throwaway registry for the image.
# The deployment assets need no shim -- they come out of the image itself
# (ADR-0019). This mirrors scripts/test-install-acceptance.sh rather than
# sharing code with it -- the two harnesses set up opposite states (that one a
# good deployment, this one a broken one) and coupling them would make each
# harder to read.
write_shim() {
  mkdir -p "$workdir/shim"
  cat > "$workdir/discovery.json" <<EOF
{
  "issuer": "$issuer",
  "authorization_endpoint": "https://oidc.repair.invalid/application/o/authorize/",
  "token_endpoint": "https://oidc.repair.invalid/application/o/token/",
  "jwks_uri": "https://oidc.repair.invalid/application/o/orbit/jwks/",
  "response_types_supported": ["code"],
  "code_challenge_methods_supported": ["S256"],
  "scopes_supported": ["openid", "profile", "email"],
  "id_token_signing_alg_values_supported": ["RS256"]
}
EOF
  cat > "$workdir/shim/curl" <<SHIM
#!/usr/bin/env bash
# Serves the fixture discovery document; every other URL fails closed, so an
# unexpected network dependency surfaces as a failure rather than as a silent
# fetch from the internet. Deployment assets are not fetched at all any more:
# install.sh takes them out of the image it resolved (ADR-0019).
set -Eeuo pipefail
discovery_url="${issuer}.well-known/openid-configuration"
output="" write_out="" url=""
# Real curl refuses an option it does not know with exit 2 and this message,
# and refuses an option given no value with exit 2 as well (curl 8.14.1;
# scripts/tool-parity.test.mjs re-asserts both against the real binary). The
# shim used to ignore every unrecognised flag, so install.sh could have grown
# one curl has never had and this harness would still have gone green -- the
# same class of blindness as the plain 'docker exec -T' that shipped in #607.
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
  "\$discovery_url") serve "$workdir/discovery.json" ;;
  # Real curl still writes the --write-out template when the transfer never
  # happened; %{http_code} is 000 with no response, and a host that will not
  # resolve exits 6 (curl 8.14.1; scripts/tool-parity.test.mjs).
  *) [[ -z "\$write_out" ]] || printf '000'; exit 6 ;;
esac
SHIM
  chmod 755 "$workdir/shim/curl"
  # This image is built here and never signed, so a host cosign would refuse
  # it (install.sh verifies only when cosign answers `cosign version`). CI's
  # job image has no cosign; hide this host's so the install takes the same
  # path, and leave signature checks to the harnesses that test them.
  printf '#!/bin/sh\nexit 127\n' > "$workdir/shim/cosign"
  chmod 755 "$workdir/shim/cosign"
}

make_target() {
  rm -rf -- "$target"
  mkdir -p -- "$target/.orbit-secrets"
  chmod 700 "$target/.orbit-secrets"
  printf 'repair-journeys-client-secret\n' > "$target/.orbit-secrets/oidc-client-secret"
  chmod 600 "$target/.orbit-secrets/oidc-client-secret"
  {
    printf 'APP_URL=https://orbit.repair.invalid\n'
    printf 'ORBIT_PORT=%s\n' "$orbit_port"
    printf 'ORBIT_BIND_ADDRESS=127.0.0.1\n'
    printf 'OIDC_ISSUER=%s\n' "$issuer"
    printf 'OIDC_CLIENT_ID=orbit-repair-journeys\n'
    printf 'OIDC_CLIENT_SECRET_FILE=/run/orbit-secrets/orbit-oidc-client-secret\n'
    printf 'OIDC_CALLBACK_URL=https://orbit.repair.invalid/api/auth/callback\n'
  } > "$target/.env-orbit"
  chmod 600 "$target/.env-orbit"
}

install_deployment() {
  local image revision
  revision="$(git -C "$repo_root" rev-parse HEAD)"
  if [[ -n "${ORBIT_REPAIR_JOURNEYS_IMAGE:-}" ]]; then
    image="$ORBIT_REPAIR_JOURNEYS_IMAGE"
  else
    image="orbit-repair-journeys-local:$revision"
    note 'building working-tree image (this takes several minutes)'
    # The development version, as the install acceptance harness stamps.
    docker build --quiet -t "$image" \
      --build-arg ORBIT_VERSION=v0.0.0 \
      --build-arg ORBIT_REVISION="$revision" \
      --build-arg ORBIT_CHANNEL=ci "$repo_root" >/dev/null ||
      fail 'working-tree image build failed'
  fi

  docker rm -f -v "$registry_name" >/dev/null 2>&1 || true
  # Pinned by digest (ai/orbit#1111) so a local run without
  # ORBIT_REPAIR_JOURNEYS_REGISTRY_IMAGE set still pulls a known-good image
  # instead of a moving tag; CI points the variable at the dependency
  # proxy copy of the same digest.
  docker run -d --name "$registry_name" -p "127.0.0.1:$registry_port:5000" \
      "${ORBIT_REPAIR_JOURNEYS_REGISTRY_IMAGE:-registry:3.1.2@sha256:be9a7062dd7e3316e5c0368e42740dc991a9ceb5d382317675a8738db0112af0}" >/dev/null ||
    fail 'local registry did not start'
  local local_tag="127.0.0.1:$registry_port/$repository:latest"
  docker tag "$image" "$local_tag"
  docker push --quiet "$local_tag" >/dev/null ||
    fail 'push to the local registry failed'

  # install.sh now refuses to run at all without a release manifest it can
  # verify (ADR-0031 #7): on the default channel ("latest") it self-fetches
  # one from GitHub, which does not exist for this locally built, unpublished
  # image (#1107 pipeline 1626: "Could not download the release manifest for
  # channel latest"). Hand it one directly instead -- the same already-verified
  # hand-over path get-orbit.sh and the launcher use -- naming the exact
  # digest this push just gave the registry, read from RepoDigests before
  # anything else can retag or remove it. `grep -m1`, not `| head -n1` (#809):
  # grep itself is the one process that stops once it has enough, rather than
  # a separate head risking a SIGPIPE against docker still writing.
  # Global: push-key-restart writes its own manifest for the same digest (#2118).
  pushed_digest="$(
    docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$local_tag" |
      grep -m1 -F "127.0.0.1:$registry_port/$repository@"
  )"
  pushed_digest="${pushed_digest#*@}"
  [[ "$pushed_digest" =~ $ORBIT_DIGEST_PATTERN ]] ||
    fail "could not read the digest the local registry gave $local_tag"
  # Global: push-key-restart's update reads it too (#2114).
  release_manifest="$workdir/orbit-release-manifest.json"
  bash "$repo_root/scripts/ci/write-test-manifest.sh" \
    "$release_manifest" "127.0.0.1:$registry_port/$repository" "$pushed_digest" >/dev/null ||
    fail 'could not write the test release manifest'

  write_shim
  make_target

  note 'installing the deployment under test'
  (cd "$target" && env PATH="$workdir/shim:$PATH" \
      COMPOSE_PROJECT_NAME="$project" \
      ORBIT_REGISTRY="127.0.0.1:$registry_port" ORBIT_REPOSITORY="$repository" \
      ORBIT_RELEASE_MANIFEST="$release_manifest" \
      bash "$repo_root/scripts/install.sh" </dev/null) > "$workdir/install.log" 2>&1 ||
    { tail -n 30 "$workdir/install.log" >&2; fail "install.sh failed; log: $workdir/install.log"; }

  # Confirm the isolation claim rather than trusting it: the wrong project
  # label would attach this run to somebody else's stack, and the teardown
  # below removes volumes (docs/testing.md, "Local traps": compose). The name is set on the
  # install above; this proves install.sh honoured it.
  # The container name is the fixed pin from docker-compose.yml, not a
  # project-prefixed one, which is also why refuse_foreign_stack runs first.
  local owner
  owner="$(docker inspect orbit-postgres --format '{{index .Config.Labels "com.docker.compose.project"}}' 2>/dev/null || true)"
  [[ "$owner" == "$project" ]] ||
    fail "the stack is not owned by $project (got '${owner:-none}'); refusing to continue"

  apply_ci_healthcheck_override
}

# Shortens the app's healthcheck interval for this throwaway deployment, so
# the unhealthy-app journey's wait for Docker's own health flip costs about
# fifty seconds instead of about two minutes (#923 recommendation 20). The
# override changes the interval and nothing else -- probe command, probe
# timeout and retry count are still the image's own, and the production
# numbers are held honest by scripts/healthcheck-timing-contract.test.mjs
# rather than by this harness sitting through them.
#
# It has to go in AFTER install.sh runs, not before: install.sh accepts a
# non-empty target only when it is already a deployment or is a
# pre-provisioned input holding exactly .env-orbit and .orbit-secrets
# (install.sh's is_preprovisioned_input), so seeding a third file first would
# make the install refuse. `docker-compose.override.yml` is the name Compose
# loads automatically beside docker-compose.yml, which is what puts the
# override in front of every later compose call -- this harness's, repair.sh's
# and install.sh's alike -- rather than only the one that installed it.
#
# Recreating orbit-app is what applies it: a container's healthcheck is fixed
# when the container is created. That is also why nothing later in the run can
# lose it -- repair.sh's restart-services uses `docker restart` on the
# existing container (repair.sh's restart_compose_service), which keeps the
# configuration it was created with.
apply_ci_healthcheck_override() {
  local interval
  cp -a -- "$repo_root/compose/docker-compose.repair-journeys-ci.yml" \
    "$target/docker-compose.override.yml" ||
    fail 'could not place the CI healthcheck override in the target'

  compose up -d --no-deps --force-recreate orbit-app >/dev/null 2>&1 ||
    fail 'could not recreate the app container with the CI healthcheck override'

  # Prove it landed. Without this a Compose that stopped auto-loading the
  # override file would leave the journey waiting the full production
  # interval, and the only symptom would be unhealthy-app timing out on a
  # deadline that no longer allows for it -- a failure that reads as a
  # broken repair path rather than as a missing override.
  interval="$(docker inspect orbit \
    --format '{{if .Config.Healthcheck}}{{.Config.Healthcheck.Interval}}{{end}}' 2>/dev/null || true)"
  [[ "$interval" == 2s ]] ||
    fail "the CI healthcheck override did not take effect (interval '${interval:-none}', wanted 2s)"
}

# docker-compose.yml pins fixed container names (orbit, orbit-postgres, ...),
# so only one Orbit stack can exist on a machine at a time whatever project it
# belongs to (#536). Running anyway would either fail halfway or, worse, leave
# this script's teardown pointing `down --volumes` at a stack it did not
# create. Refuse instead, and say whose it is.
refuse_foreign_stack() {
  local existing owner
  for existing in orbit orbit-postgres; do
    owner="$(docker inspect "$existing" --format '{{index .Config.Labels "com.docker.compose.project"}}' 2>/dev/null || true)"
    [[ -n "$owner" ]] || continue
    [[ "$owner" == "$project" ]] &&
      fail "a previous $project run left '$existing' behind; remove it and retry"
    fail "container '$existing' already exists, owned by Compose project '$owner'. Only one Orbit stack can run at a time; stop that one first."
  done
}

compose() { (cd "$target" && docker compose --env-file .env-orbit "$@"); }

# Capture first, test second (issue #809): `curl | grep -q` can still be
# streaming the rest of the body when grep matches early and exits, which
# would SIGPIPE curl and turn a healthy response into a 141 instead of an
# answer.
health_check() {
  local body
  body="$(curl --fail --silent --max-time 5 "http://127.0.0.1:$orbit_port/api/health")" || true
  [[ "$body" == *'"status":"ready"'* ]]
}

wait_for_health() {
  local deadline=$((SECONDS + 90))
  until health_check; do
    if ((SECONDS >= deadline)); then
      printf '[repair-journeys] wait_for_health: timed out after 90s polling http://127.0.0.1:%s/api/health\n' \
        "$orbit_port" >&2
      container_snapshot orbit >&2
      container_snapshot orbit-postgres >&2
      fail 'the deployment did not become healthy within 90s'
    fi
    sleep 2
  done
}

wait_for_unhealthy() {
  local deadline=$((SECONDS + 90))
  while health_check; do
    if ((SECONDS >= deadline)); then
      printf '[repair-journeys] wait_for_unhealthy: timed out after 90s, still polling ready at http://127.0.0.1:%s/api/health\n' \
        "$orbit_port" >&2
      container_snapshot orbit >&2
      container_snapshot orbit-postgres >&2
      fail 'the deployment stayed healthy after its credential drifted'
    fi
    sleep 2
  done
}

# --- execution-phase diagnostics (#1089) ------------------------------------
#
# #1089: repair_journeys failed in a different journey on each run of the same
# commit, and passed again on a retry with nothing changed. These snapshots
# were added to make the next failure say what the world looked like at the
# moment it mattered, and they did their job: every `repair --execute ...`
# call below prints, right before invoking repair.sh, what repair.sh's own
# execution phase is about to see.
#
# What they found was two separate faults wearing one signature.
#
# 1. The mismatch going missing from the diagnosis (jobs 18392, 18463, 19795,
#    20612, all before these snapshots existed). All four printed the same
#    five lines -- `execution result=unactionable`, `dangerous result=empty
#    reason=none`, and then `finding class=database-credential-mismatch` from
#    the FINAL re-diagnosis, the one after execution. So the execution-phase
#    diagnosis had no credential finding to plan from, and a later pass found
#    it perfectly well. All four reached that state within 6-9s of the journey
#    starting, far inside the 75s budget, which rules out
#    `database-credential-unverifiable` (#1026) as the explanation and leaves
#    the silent one: see the retry loop in `check_database_reachability`
#    (scripts/repair.sh).
#
# 2. This diagnostic eating the answer of the run it was describing (jobs
#    20104 and 20663, the only two sightings after `execution_snapshot`
#    landed in 40d0cfc8). Both ended in `prompt-abort` -- `field=safe-batch`
#    for `printf 'y\n' | repair --execute --safe-only`, `field=action-word`
#    for credential-drift's three-line `--dangerous` pipe -- which is what
#    stdin at EOF looks like from inside repair.sh. See `app_secret_probe`.
#
# app_secret_probe mirrors an existing repair.sh signal rather than
# inventing a new one: it is the same read-only check
# check_database_reachability (scripts/repair.sh:2487) runs at :2579-2580
# before deciding
# between `database-credential-mismatch` (safe to plan
# rotate-database-credential) and `database-credential-unverifiable`
# (scripts/repair.sh:2608, #1026 -- "the application restarts too fast for
# repair to read the credential it presents", routed to `manual`, never
# rotate).
last_setup_label="" last_setup_at=0

# Call at the point each journey considers its own fixture/fault fully in
# place, right before it starts asking repair.sh to diagnose or fix it.
mark_setup_done() {
  last_setup_label="$1"
  last_setup_at=$SECONDS
}

container_snapshot() {
  local name="$1" out
  out="$(docker inspect "$name" \
    --format 'status={{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} restarting={{.State.Restarting}} startedAt={{.State.StartedAt}}' \
    2>&1)" || out="inspect failed: $out"
  printf 'container=%s %s\n' "$name" "$out"
}

# Read-only, mirrors repair.sh's own check_database_reachability probe
# exactly (scripts/repair.sh:2579-2580): can the app container currently read its
# own copy of the database credential. Never used to gate, skip or retry
# anything here -- printed only, so it can never mask a journey's own
# assertions.
app_secret_probe() {
  # </dev/null is load-bearing, not tidiness (#1089). `docker compose exec -T`
  # keeps stdin attached and streams it to the container: against a running
  # container it consumes everything the caller's stdin holds (measured on
  # docker-ce 29.7.2 / compose v5.5.0: 10 runs out of 10), and against a
  # stopped one it fails before reading anything. Every journey that answers a
  # machine prompt does it by piping the answer into `repair`, and `repair`
  # calls execution_snapshot on the way -- so without this the diagnostic
  # swallowed the very answer the run under test was waiting for, repair.sh
  # read EOF, and the journey failed on a prompt nobody declined: job 20104
  # (`prompt-abort field=safe-batch`, unsafe-permissions, exit 1) and job
  # 20663 (`prompt-abort field=action-word`, credential-drift, exit 6) are
  # the two sightings of it, and the only two after this file grew an
  # execution_snapshot in 40d0cfc8. Whether it swallowed the answer depended
  # on whether orbit-app happened to be up at that moment -- up, it ate the
  # lot; restarting, it failed before reading anything -- which is why the
  # journey it broke moved between runs.
  compose exec -T orbit-app sh -c '
    f="${POSTGRES_PASSWORD_FILE:-}"
    if [ -z "$f" ]; then printf "no-POSTGRES_PASSWORD_FILE-set\n"; exit 1; fi
    if [ -r "$f" ]; then printf "readable:%s\n" "$f"; else printf "unreadable:%s\n" "$f"; fi
  ' </dev/null 2>&1 || true
}

# Printed to stderr, which every journey already folds into its own
# `output="$(... 2>&1)"` capture -- so this shows up on a failing journey's
# own printed output with no change to what any assertion greps for.
execution_snapshot() {
  local label="$1" age='no setup step marked yet'
  if [[ "$last_setup_at" -gt 0 ]]; then
    age="${last_setup_label:-unlabelled}, $((SECONDS - last_setup_at))s ago"
  fi
  {
    printf '[repair-journeys] execution-snapshot before: %s\n' "$label"
    printf '[repair-journeys]   setup completed: %s\n' "$age"
    printf '[repair-journeys]   deployment health-check ready: %s\n' "$(health_check && echo yes || echo no)"
    printf '[repair-journeys]   app-secret-probe (mirrors repair.sh check_database_reachability): %s\n' \
      "$(app_secret_probe)"
    container_snapshot orbit
    container_snapshot orbit-postgres
    # The structural half of the same rule: nothing this diagnostic runs may
    # read the stdin of the run it is describing, so the whole group is given
    # /dev/null rather than trusting each probe added here to remember.
  } >&2 </dev/null
}

# The copy install.sh placed in the deployment, never the one in this
# checkout: repair.sh resolves the deployment it operates on from its own
# location (scripts/repair.sh:1263), not from the working directory, so the
# repo's copy would diagnose the developer's own checkout and report findings
# that have nothing to do with the target. It is the same code either way --
# the image under test is built from this working tree and carries these
# assets (ADR-0019).
repair() {
  local arg
  for arg in "$@"; do
    [[ "$arg" != --execute ]] || { execution_snapshot "repair $*"; break; }
  done
  (cd "$target" && env ORBIT_REPAIR_PROMPTS=machine bash "$target/scripts/repair.sh" "$@")
}

# A freshly installed deployment must be healthy by repair's own diagnosis
# before anything is broken on purpose. Without this, a harness failure two
# steps later reads as "repair got it wrong" when the truth may be that the
# deployment was never clean.
assert_baseline_healthy() {
  local status=0 output
  output="$(repair --check 2>&1)" || status=$?
  [[ "$status" == 0 ]] || {
    printf '%s\n' "$output" >&2
    fail "the freshly installed deployment is not healthy by repair --check (exit $status)"
  }
}

# --- fixture data, written under the original password --------------------

seed_household() {
  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command="
      delete from households where id = '\''$1'\'';
      insert into households (id, name, timezone, default_currency, setup_completed)
        values ('\''$1'\'', '\''repair-journeys-household'\'', '\''Europe/London'\'', '\''GBP'\'', true);"' \
    sh "$household_id" >/dev/null || fail 'could not seed the household fixture'
}

household_name() {
  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --tuples-only --no-align --command="
      select name from households where id = '\''$1'\'';"' \
    sh "$household_id" | tr -d '\r' | tail -1
}

# A manifest of everything repair is allowed to touch: path, mode, and content
# hash of every managed file, so "byte-identical" is asserted rather than
# eyeballed.
deployment_manifest() {
  (cd "$target" && find . -path ./node_modules -prune -o -type f -print |
    LC_ALL=C sort |
    while read -r path; do
      printf '%s %s %s\n' "$path" "$(stat -c '%a' "$path")" "$(sha256sum "$path" | awk '{print $1}')"
    done)
}

# Say on stderr what differs between two manifests: each path added, removed,
# re-moded or with new content, by path and mode only. Never the hashes:
# .env-orbit and .orbit-secrets/* are secrets, and a CI log is no place for
# even a digest of one. A plain `diff` of the manifests printed them.
manifest_diff() {
  awk '
    NF < 3 { next }
    {
      hash = $NF; mode = $(NF - 1)
      path = substr($0, 1, length($0) - length(hash) - length(mode) - 2)
    }
    FILENAME == ARGV[1] { was_mode[path] = mode; was_hash[path] = hash; next }
    {
      seen[path] = 1
      if (!(path in was_mode)) { printf "  added    %s (mode %s)\n", path, mode; next }
      if (was_mode[path] != mode) printf "  mode     %s %s -> %s\n", path, was_mode[path], mode
      if (was_hash[path] != hash) printf "  content  %s (mode %s)\n", path, mode
    }
    END { for (path in was_mode) if (!(path in seen)) printf "  removed  %s (mode %s)\n", path, was_mode[path] }
  ' <(printf '%s\n' "$1") <(printf '%s\n' "$2") >&2
}

# Fail with message $2 unless the live deployment still matches manifest $1,
# naming what differs first.
assert_manifest() {
  local now
  now="$(deployment_manifest)"
  [[ "$now" == "$1" ]] && return 0
  printf '[repair-journeys] the deployment differs from its earlier manifest:\n' >&2
  manifest_diff "$1" "$now"
  fail "$2"
}

# --- the drift every journey below is built on ----------------------------

drift_the_credential() {
  # Real drift, not a simulated one: the database volume keeps the password it
  # was initialised with, and only the Orbit side moves. This is what an
  # operator produces by restoring a secrets directory over a retained volume.
  #
  # The write REPLACES the file rather than truncating it, because that is what
  # a restore actually does -- `tar -x`, `rsync` and `mv` all leave a new inode
  # at the path, and a Compose `file:` secret is a bind mount of an inode. An
  # in-place `>` keeps every running container in step and so cannot exercise
  # the stale-mount path at all, which is exactly why this harness missed #629
  # on its first run. Only orbit-app is restarted afterwards, deliberately: the
  # database container carries on with the file it started with, as it would
  # for an operator who restored secrets without stopping the stack.
  local staged="$target/.orbit-secrets/.drift.XXXXXX"
  staged="$(mktemp "$target/.orbit-secrets/.drift.XXXXXX")"
  printf 'drifted-password-%s\n' "$RANDOM" > "$staged"
  chmod 600 "$staged"
  mv -- "$staged" "$target/.orbit-secrets/postgres-password"
  # Fingerprint the drift so a later journey can prove it is still the one this
  # run seeded (#785). The hash, never the password: the credential already
  # lives in exactly one place and this harness does not make a second copy.
  sha256sum "$target/.orbit-secrets/postgres-password" | awk '{print $1}' > "$workdir/drift.sha256"
  compose restart orbit-app >/dev/null 2>&1 || true
  wait_for_unhealthy
  mark_setup_done credential-drift-established
}

# The drift is a fact about the secrets file, and this is how to ask.
#
# `health_check` was the only thing guarding it, and health is a lagging
# signal: the app can still be reported unhealthy for seconds after its
# credential has been put right, so a journey that repaired the drift could
# pass and leave the next one to fail in its place. That is #785 — the same
# journey failed in four different spots across four runs, none of them where
# the fault was. This answers instantly and cannot be raced.
#
# A rotation that completed replaces this file by rename (#629), and a
# completed restore-transaction can remove a managed path it has no staged
# original for, so both mutations show up here.
assert_credential_still_drifted() {
  local context="$1" now expected
  [[ -f "$target/.orbit-secrets/postgres-password" ]] ||
    fail "$context: the drifted credential file is gone — something removed it, so the journeys after this one cannot start from the state they assume"
  expected="$(cat "$workdir/drift.sha256")"
  now="$(sha256sum "$target/.orbit-secrets/postgres-password" | awk '{print $1}')"
  [[ "$now" == "$expected" ]] ||
    fail "$context: the credential is no longer the drifted one this run seeded — something repaired or replaced it, so the journeys after this one no longer start from the state they assume"
}

# --- journeys -------------------------------------------------------------

journey_cancelled_repair() {
  local before after
  before="$(deployment_manifest)"

  # Three attempts at the typed action word, all wrong, then the batch is
  # refused: exit 6, reason=refused-by-operator, and nothing mutated.
  local output status=0
  output="$(printf 'not-the-word\nnot-the-word\nnot-the-word\n' | repair --execute --dangerous 2>&1)" || status=$?

  [[ "$status" == 6 ]] || {
    printf '%s\n' "$output" >&2
    fail "a refused dangerous batch exited $status, expected 6"
  }
  grep -q 'prompt-abort field=action-word' <<<"$output" ||
    fail 'a refused dangerous batch did not abort the action-word prompt'
  grep -q 'dangerous result=refused .*reason=refused-by-operator' <<<"$output" ||
    fail 'a refused dangerous batch did not report reason=refused-by-operator'

  after="$(deployment_manifest)"
  [[ "$before" == "$after" ]] || {
    manifest_diff "$before" "$after"
    fail 'a cancelled repair changed the deployment'
  }
  health_check && fail 'a cancelled repair silently fixed the drift'
  result_line cancelled-repair pass
}

# Proves the EXIT trap documented above scripts/repair.sh's cleanup()
# (~line 1266): a real --execute run, interrupted while it holds a private
# mode-700 copy of live secrets, removes that copy and is never silent.
#
# An earlier version of this journey interrupted the credential rotation and
# asserted no `.orbit-repair-recovery.*` was left behind. It passed -- and it
# passed just as happily with cleanup_recovery_dir deliberately removed from
# repair.sh, because on that path no recovery directory is ever created:
# ensure_recovery_dir is called only by do_restore_transaction (repair.sh:2692)
# and do_restore_configuration_rollback (:2794). The assertion searched for
# something that never existed. So this journey seeds the finding that does
# open one.
#
# The fixture is a leftover installer staging directory, which is
# staging-evidence-present -> restore-transaction. It must satisfy every
# precondition do_restore_transaction re-verifies (real non-symlink dirs,
# rollback and rollback/original both mode 700) and must NOT carry the
# `committed` marker, which repair.sh refuses on sight. It carries the
# rollback/original.whole sign, as a copy this release's engine made does
# (#2010); repair never restores from an unsigned one. The staged backup of
# .env-orbit is byte-identical to the live file, so if the restore does get
# partway before the signal lands it is a no-op on content.
#
# The run is --execute --safe-only, so the credential rotation is not selected
# at all and the drift survives untouched for credential-drift and
# idempotent-rerun.
#
# The interrupt is landed on the recovery directory's own existence rather
# than on a log line: poll until `.orbit-repair-recovery.*` is really there,
# then signal. That makes the precondition the trigger, so this journey can
# never again assert the absence of something that was never created.
#
# The signal deliberately lands inside the creation window, every run. The
# poll notices the directory the moment it exists on disk, which can be
# before repair.sh itself knows its name: the shape #655 caught on CI was
# recovery_dir="$(mktemp -d ...)" killed after mktemp's mkdir but before the
# assignment, leaving the EXIT trap holding an empty variable and the copy
# orphaned. That window is microseconds wide, so CI hit it once in many
# runs. The PATH shims below stretch whichever command creates the directory
# (mktemp for the old shape, mkdir for the current assign-first shape) by
# 300ms after creation, so the TERM sent on first sight of the directory
# arrives while creation is still in flight — the worst legal moment, made
# deterministic. A regression to name-after-creation fails this journey
# every run instead of one run in hundreds.
#
# `exec` inside the backgrounded subshell replaces its own process image with
# repair.sh, so $! is repair.sh's real PID and the signal lands on the process
# that owns the trap, not on a throwaway parent shell.
#
# Terminating that one PID is not enough (#785). repair.sh's EXIT trap runs
# and the process exits within milliseconds of SIGTERM -- well before a
# foreground external command it is waiting on (here, the window-stretching
# mkdir/mktemp shim below) gets anywhere near its own exit. Bash does not
# forward the signal to that child, so it is orphaned: reparented off
# repair.sh and left running on its own schedule, unrelated to `wait "$pid"`
# returning. On an idle machine it finishes in the 0.3s the shim sleeps and
# nobody notices; on a loaded machine the scheduler can take much longer to
# give an orphan its remaining CPU, and the harness had already moved on to
# credential-drift assuming signal-cleanup's process was gone. Confirmed by
# direct reproduction: killing only the tracked PID leaves the shim's child
# alive and running seconds after `wait` returns.
#
# The fix is to make the backgrounded job its own process group (job control
# on for exactly the fork, via `set -m`/`set +m`) and signal the whole group,
# then prove the group is actually empty before this journey hands control to
# the next one -- not just that the one PID we were watching exited.
terminate_process_group() {
  local pid="$1" status=0 group_deadline
  kill -TERM -- "-$pid" 2>/dev/null || true
  # `wait` reports the signalled child's 128+15, and this script runs under
  # `set -e`: an unguarded `wait` here kills the harness itself with 143
  # instead of the journey observing the interruption it just caused.
  wait "$pid" 2>/dev/null || status=$?
  group_deadline=$((SECONDS + 30))
  while kill -0 -- "-$pid" 2>/dev/null; do
    ((SECONDS < group_deadline)) ||
      fail "signal-cleanup: a process in the interrupted repair's group (pgid $pid) is still running 30s after SIGTERM -- it can still touch the deployment while later journeys assume it is gone"
    sleep 0.05
  done
  return "$status"
}

journey_signal_cleanup() {
  local before after out infile staging pid status=0 found=0 leftover

  before="$(deployment_manifest)"

  staging="$(mktemp -d "$target/.orbit-install-staging.XXXXXX")"
  chmod 700 -- "$staging"
  mkdir -p -- "$staging/rollback/original"
  chmod 700 -- "$staging/rollback" "$staging/rollback/original"
  cp -a -- "$target/.env-orbit" "$staging/rollback/original/.env-orbit"
  # The completion sign this release's engine writes once the copy is whole
  # (#2010). Without it repair treats the copy as an older release's
  # unverified one and, since it matches the live file, removes it without
  # opening a recovery directory, leaving nothing to interrupt (#2114).
  : > "$staging/rollback/original.whole"

  out="$workdir/signal-cleanup.out"
  infile="$workdir/signal-cleanup.in"
  : > "$out"
  # --safe-only, not --dangerous: repair.sh's flags are selectors, not
  # modifiers (its usage at :1188), so --dangerous alone selects stage two
  # and would skip restore-transaction entirely -- which is the only action
  # here that opens a recovery directory. `y` approves the safe batch
  # (confirm_safe_batch, machine prompts). The credential drift is left
  # untouched by this invocation, so the journeys after this one are
  # unaffected by construction rather than by luck of the class order.
  printf 'y\n' > "$infile"

  # Window-stretching shims — see the journey comment above. Absolute paths
  # inside, because the shim directory itself is on PATH.
  local shimdir
  shimdir="$workdir/signal-cleanup-shims"
  mkdir -p -- "$shimdir"
  cat > "$shimdir/mktemp" <<'SHIM'
#!/usr/bin/env bash
created="$(/usr/bin/mktemp "$@")" || exit
printf '%s\n' "$created"
sleep 0.3
SHIM
  cat > "$shimdir/mkdir" <<'SHIM'
#!/usr/bin/env bash
/bin/mkdir "$@"; rc=$?
sleep 0.3
exit "$rc"
SHIM
  chmod 755 -- "$shimdir/mktemp" "$shimdir/mkdir"

  mark_setup_done signal-cleanup-staging-fixture-ready
  execution_snapshot 'repair.sh --execute --safe-only (backgrounded, signal-cleanup)'

  # Job control on for exactly this fork: without it bash puts a background
  # job in the harness's own process group, and a group signal later would
  # reach everything the harness itself has started, not just this job. With
  # it, the job becomes its own group (pgid == pid), so terminate_process_group
  # can signal everything repair.sh forks without touching anything else.
  set -m
  (
    cd "$target"
    exec env ORBIT_REPAIR_PROMPTS=machine PATH="$shimdir:$PATH" \
      bash "$target/scripts/repair.sh" --execute --safe-only
  ) <"$infile" >"$out" 2>&1 &
  pid=$!
  set +m

  local deadline=$((SECONDS + 60)) stop_reason=timed-out
  while :; do
    if compgen -G "$target/.orbit-repair-recovery.*" >/dev/null 2>&1; then found=1; break; fi
    kill -0 "$pid" 2>/dev/null || { stop_reason=child-exited-first; break; }
    ((SECONDS < deadline)) || { stop_reason=timed-out; break; }
    sleep 0.005
  done

  if [[ "$found" != 1 ]]; then
    terminate_process_group "$pid" || true
    rm -rf -- "$staging"
    cat "$out" >&2
    # Name which of the two ways this can fail actually happened (rule:
    # "a step that prints nothing cannot be diagnosed"): a background repair
    # that exited before ever creating a recovery directory is a different
    # fault from a poll that genuinely ran out its 60s budget waiting.
    fail "signal-cleanup: never observed a private recovery directory to interrupt (reason=$stop_reason)"
  fi

  status=0
  terminate_process_group "$pid" || status=$?
  [[ "$status" != 0 ]] || fail 'an interrupted repair exited 0'

  # The contract, and the assertion that now genuinely fails when the trap
  # stops removing the recovery copy.
  leftover="$(find "$target" -maxdepth 1 -name '.orbit-repair-recovery.*' -print 2>/dev/null)"
  [[ -z "$leftover" ]] ||
    fail "signal-cleanup: an interrupted repair orphaned a private recovery copy: $leftover"

  grep -q 'interrupted before completion' "$out" ||
    { cat "$out" >&2; fail 'signal-cleanup: the interrupted run printed no recovery guidance'; }

  # Teardown: the seeded staging directory is this journey's own fixture, and
  # repair.sh deliberately leaves it in place for a retry. Remove it so the
  # journeys after this one see the deployment they expect.
  rm -rf -- "$staging"
  find "$target" -maxdepth 1 -name '.orbit-install-staging.*' -exec rm -rf -- {} + 2>/dev/null || true

  after="$(deployment_manifest)"
  [[ "$before" == "$after" ]] || {
    manifest_diff "$before" "$after"
    fail 'an interrupted repair left the deployment changed'
  }

  [[ "$(household_name)" == 'repair-journeys-household' ]] ||
    fail 'an interrupted repair disturbed the fixture data'
  health_check && fail 'an interrupted repair silently fixed the drift'
  # The assertion with teeth. The line above can only notice a drift that was
  # repaired AND whose app has already recovered; this one notices the repair
  # itself, at the moment it happened (#785).
  assert_credential_still_drifted 'signal-cleanup'
  result_line signal-cleanup pass
}

journey_credential_drift() {
  local output status=0
  # Start from a drift this journey has confirmed, rather than one it assumes
  # the journeys before it left alone (#785). Without this the failure lands on
  # whichever assertion below happens to notice first, and reads as a defect in
  # repair.sh's credential handling rather than in the run-up to it.
  assert_credential_still_drifted 'credential-drift: precondition'
  output="$(repair --check 2>&1)" || status=$?
  [[ "$status" == 4 ]] || { printf '%s\n' "$output" >&2
    fail "--check on a drifted credential exited $status, expected 4"; }
  # Print what --check did say. Exit 4 only means it found something; which
  # finding it reported instead is the whole diagnosis, and without this the
  # failure names the missing finding and nothing else.
  grep -q 'finding class=database-credential-mismatch' <<<"$output" ||
    { printf '%s\n' "$output" >&2
      fail '--check did not report database-credential-mismatch'; }

  status=0
  output="$(printf 'rotate\nrepair-journeys-passphrase\nrepair-journeys-passphrase\n' |
    repair --execute --dangerous 2>&1)" || status=$?
  [[ "$status" == 0 ]] || {
    printf '%s\n' "$output" >&2
    fail "the dangerous batch exited $status, expected 0"
  }
  # Print what the batch did say: without it a miss here names the missing
  # line and nothing else, and the run cannot be diagnosed from CI (!897).
  grep -q 'execute action=rotate-database-credential .*result=done' <<<"$output" ||
    { printf '%s\n' "$output" >&2
      docker ps -a --filter "label=com.docker.compose.project=$project" \
        --format '{{.ID}} {{.Status}} {{.Label "com.docker.compose.service"}}' >&2 || true
      fail 'rotate-database-credential did not report result=done'; }
  grep -q 'dangerous result=complete' <<<"$output" ||
    { printf '%s\n' "$output" >&2
      fail 'the dangerous batch did not complete'; }

  # Authentication works again...
  wait_for_health
  status=0
  repair --check >/dev/null 2>&1 || status=$?
  [[ "$status" == 0 ]] || fail "--check after rotation exited $status, expected 0 (healthy)"

  # ...and the data written under the original password is still there, which
  # is the half a rotation could destroy and a marker file could never prove.
  [[ "$(household_name)" == 'repair-journeys-household' ]] ||
    fail 'the fixture written under the original password did not survive rotation'
  result_line credential-drift pass
}

journey_idempotent_rerun() {
  local output status=0
  output="$(printf 'rotate\nrepair-journeys-passphrase\nrepair-journeys-passphrase\n' |
    repair --execute --dangerous 2>&1)" || status=$?
  [[ "$status" == 0 ]] || {
    printf '%s\n' "$output" >&2
    fail "re-running a completed repair exited $status, expected 0"
  }
  grep -q 'dangerous result=empty' <<<"$output" ||
    fail 're-running a completed repair found work to do'
  health_check || fail 're-running a completed repair left the deployment unhealthy'
  [[ "$(household_name)" == 'repair-journeys-household' ]] ||
    fail 're-running a completed repair disturbed the fixture data'
  result_line idempotent-rerun pass
}

# Proves the #261 fixed-project collision guard: a retained database volume
# paired with a NEW target directory must never have a fresh password minted
# against it.
#
# This is the failure that motivated repair mode in the first place. An
# operator points a new install at a directory whose named volume survived
# (`docker compose down` without `--volumes`, a moved checkout, a restored
# host). The volume still holds the OLD role's password hash. The obvious
# automatic fix -- "the secret file is missing, mint one" -- produces a
# SECOND broken credential and buries the original failure under a new one.
# repair.sh routes that specific secret-missing to rotate-database-credential
# instead, and routes a retained document volume to `manual`, because a new
# document key would make retained documents permanently unreadable
# (repair.sh's EXCEPTION 1 and EXCEPTION 2, ADR-0014 decision 5).
#
# The journey is read-only by construction: only --check and --plan run
# against the new target, never --execute. That matters twice over -- it is
# what the guard is about, and it means this journey cannot disturb the live
# deployment whose volume it borrows.
#
# The new target deliberately carries the SAME COMPOSE_PROJECT_NAME, because
# the collision only exists when the retained volume belongs to the project
# the new directory names. `${project}_orbit-db-data` is the exact volume
# repair.sh looks for (repair.sh:2115).
journey_retained_volume_new_target() {
  local newtarget output status=0 plan before
  before="$(deployment_manifest)"
  newtarget="$workdir/new-target"
  rm -rf -- "$newtarget"
  mkdir -p -- "$newtarget/scripts"

  cp -a -- "$target/.env-orbit" "$newtarget/.env-orbit"
  cp -a -- "$target/docker-compose.yml" "$newtarget/docker-compose.yml"
  cp -a -- "$target/scripts/repair.sh" "$newtarget/scripts/repair.sh"
  for helper in recovery-crypto.mjs release-metadata-patterns.sh; do
    [[ -f "$target/scripts/$helper" ]] && cp -a -- "$target/scripts/$helper" "$newtarget/scripts/$helper"
  done

  # The secrets directory is present and VALID, holding every secret except
  # postgres-password. That precise shape is what reaches the guard, and the
  # first version of this journey got it wrong: with no .orbit-secrets at all,
  # no `secret-missing` finding is raised, `resolve_secret_missing_action` is
  # never consulted, and the plan line the journey asserted came from the
  # unconditional `volume-retained-without-credentials -> rotate-database-
  # credential` class mapping instead. It passed with the guard deliberately
  # disabled, which is to say it proved nothing about the guard. Verified by
  # mutation both ways -- see the journey's evidence on #532.
  cp -a -- "$target/.orbit-secrets" "$newtarget/.orbit-secrets"
  rm -f -- "$newtarget/.orbit-secrets/postgres-password"
  chmod 700 -- "$newtarget/.orbit-secrets"

  docker volume inspect "${project}_orbit-db-data" >/dev/null 2>&1 ||
    fail 'retained-volume-new-target: the database volume this journey needs does not exist'

  status=0
  output="$( (cd "$newtarget" && env ORBIT_REPAIR_PROMPTS=machine bash ./scripts/repair.sh --check) 2>&1 )" || status=$?
  [[ "$status" == 4 ]] ||
    { printf '%s\n' "$output" >&2; fail "retained-volume-new-target: --check exited $status, expected 4"; }
  grep -q 'finding class=volume-retained-without-credentials' <<<"$output" ||
    { printf '%s\n' "$output" >&2
      fail 'retained-volume-new-target: --check did not report volume-retained-without-credentials'; }
  # Both findings must be present, or the guard below is not the thing under
  # test: it only fires where a missing postgres-password and a retained
  # volume coincide.
  grep -q 'finding class=secret-missing target=postgres-password' <<<"$output" ||
    { printf '%s\n' "$output" >&2
      fail 'retained-volume-new-target: --check did not report the missing postgres-password'; }

  status=0
  plan="$( (cd "$newtarget" && env ORBIT_REPAIR_PROMPTS=machine bash ./scripts/repair.sh --plan) 2>&1 )" || status=$?

  # The guard itself. regenerate-secret against a retained volume is the
  # wrong fix, and its absence here is the whole point of the journey -- so
  # it is asserted alongside the positive routing, never on its own.
  grep -q 'plan action=rotate-database-credential' <<<"$plan" ||
    { printf '%s\n' "$plan" >&2
      fail 'retained-volume-new-target: the retained-volume password was not planned as rotate-database-credential'; }
  grep -q 'plan action=regenerate-secret' <<<"$plan" &&
    { printf '%s\n' "$plan" >&2
      fail 'retained-volume-new-target: a fresh secret was planned against a retained volume'; }

  # Neither read-only mode may touch the live deployment it borrowed from.
  # Asserted as "unchanged", not as "healthy": whether the live stack is
  # healthy at this point depends on which journeys ran before this one, and
  # a health check would make this journey pass or fail for reasons that have
  # nothing to do with what it tests. The manifest is the honest question --
  # did diagnosing a second directory alter the first one.
  assert_manifest "$before" 'retained-volume-new-target: diagnosing a new target changed the live deployment'

  rm -rf -- "$newtarget"
  result_line retained-volume-new-target pass
}

# Live evidence for #532's "interrupted configuration migration, recovered via
# slice 2's boundary" (ADR-0014 decision 7).
#
# configuration.sh's migrate_file() writes a new .env-orbit by assembling it
# elsewhere and renaming it into place, keeping the previous content beside it
# at `.env-orbit.orbit-config.rollback`. An interruption between those two
# steps is the case this journey builds: a live file that no longer validates,
# next to a rollback copy that does.
#
# repair.sh only raises configuration-migration-interrupted where BOTH halves
# hold -- `configure.sh --check` fails AND `--check-rollback` passes on a
# mode-600 regular file. Where the rollback is not recoverable the class
# degrades to configuration-invalid/-incomplete, whose action is
# rerun-configuration, not a restore. That distinction is the whole point, so
# this journey asserts the negative first: it proves the class can be absent
# for the right reason before believing the run where it is present.
#
# It works on a copy of the live deployment rather than on the deployment
# itself, like retained-volume-new-target above, because unlike every other
# journey here it has to run --execute and actually mutate what it diagnoses.
journey_interrupted_configuration_migration() {
  local newtarget rollback live before expected status output plan
  before="$(deployment_manifest)"
  newtarget="$workdir/interrupted-migration"
  rm -rf -- "$newtarget"

  # A whole-directory copy rather than a hand-picked file list: repair.sh
  # checks fourteen managed paths (repair.sh's restore_transaction_paths), and
  # a copy missing any of them raises managed-file-missing findings that have
  # nothing to do with what this journey tests.
  cp -a -- "$target" "$newtarget"

  live="$newtarget/.env-orbit"
  rollback="$newtarget/.env-orbit.orbit-config.rollback"

  # The rollback copy, exactly as migrate_file() leaves it: byte-identical to
  # the good file, mode 600.
  cp -a -- "$live" "$rollback"
  chmod 600 -- "$rollback"
  expected="$(sha256sum "$rollback" | awk '{print $1}')"

  # The interruption itself -- a half-written live file. Truncating to the
  # first few lines is what a rename that never happened leaves behind: valid
  # syntax, missing required keys.
  head -n 4 -- "$rollback" > "$live"
  chmod 600 -- "$live"

  # Prove the precondition rather than assuming it. If --check were to pass
  # here, or --check-rollback to fail, every assertion below would be about
  # some other code path and would still look like a pass.
  status=0
  (cd "$newtarget" && bash scripts/configure.sh --check >/dev/null 2>&1) || status=$?
  [[ "$status" != 0 ]] ||
    fail 'interrupted-configuration-migration: the truncated .env-orbit still passes --check, so the fixture is wrong'
  status=0
  (cd "$newtarget" && bash scripts/configure.sh --check-rollback >/dev/null 2>&1) || status=$?
  [[ "$status" == 0 ]] ||
    fail 'interrupted-configuration-migration: the rollback copy does not pass --check-rollback, so the class cannot fire'

  # --- the negative: an unrecoverable rollback must NOT reach this class ----
  # 644 is what a careless `cp` without -a leaves, and it must degrade to
  # configuration-invalid/-incomplete, whose action is rerun-configuration
  # rather than a restore.
  #
  # What this proves, precisely: the SYSTEM refuses an unrecoverable rollback.
  # It does not attribute the refusal to repair.sh's own guard, and cannot --
  # `configure.sh --check-rollback` enforces the identical two conditions at
  # configure.sh:956-960 (regular non-symlink file, mode 600), so
  # configuration_migration_rollback_recoverable's first two lines are
  # redundant with the subprocess it then runs. Established by mutation:
  # deleting repair.sh's `has_mode` line leaves this journey passing, because
  # --check-rollback had already failed the copy. A symlinked rollback was
  # tried as a fixture that might separate them and does not -- configure.sh
  # refuses that too.
  #
  # The criterion is about the boundary's behaviour, not about which of two
  # layers enforces it, so this is the honest form of the assertion. The
  # journey's ability to fail rests on the positive path below, where removing
  # the rollback-copy deletion from do_restore_configuration_rollback does
  # break it.
  chmod 644 -- "$rollback"
  status=0
  output="$( (cd "$newtarget" && bash scripts/repair.sh --check) 2>&1 )" || status=$?
  grep -q 'finding class=configuration-migration-interrupted' <<<"$output" &&
    { printf '%s\n' "$output" >&2
      fail 'interrupted-configuration-migration: the class fired on a mode-644 rollback, so the recoverability guard is not being consulted'; }
  grep -qE 'finding class=configuration-(invalid|incomplete)' <<<"$output" ||
    { printf '%s\n' "$output" >&2
      fail 'interrupted-configuration-migration: an unrecoverable rollback produced neither configuration-invalid nor configuration-incomplete'; }

  chmod 600 -- "$rollback"

  # --- the positive -------------------------------------------------------
  status=0
  output="$( (cd "$newtarget" && bash scripts/repair.sh --check) 2>&1 )" || status=$?
  [[ "$status" == 4 ]] ||
    { printf '%s\n' "$output" >&2; fail "interrupted-configuration-migration: --check exited $status, expected 4"; }
  grep -q 'finding class=configuration-migration-interrupted target=configuration severity=fail' <<<"$output" ||
    { printf '%s\n' "$output" >&2
      fail 'interrupted-configuration-migration: --check did not report configuration-migration-interrupted'; }

  status=0
  plan="$( (cd "$newtarget" && bash scripts/repair.sh --plan) 2>&1 )" || status=$?
  grep -q 'plan action=restore-transaction resolves=configuration-migration-interrupted mutation=reversible backup=required' <<<"$plan" ||
    { printf '%s\n' "$plan" >&2
      fail 'interrupted-configuration-migration: the interruption was not planned as a reversible, backed-up restore-transaction'; }

  # --execute --safe-only runs every planned action that is not
  # rotate-database-credential or regenerate-secret -- restart-services and
  # fix-permissions included, and restart-services would restart the LIVE
  # containers this copy still names. Refuse to execute unless the restore is
  # the only thing in the batch, rather than discovering that afterwards.
  # Captured into a variable rather than tested through a pipeline: under
  # `set -o pipefail` a `grep -v` that matches nothing exits 1, which is the
  # success case here, and the pipeline's status would report a failure the
  # final command never had.
  local unexpected
  unexpected="$(grep -E '^plan action=' <<<"$plan" |
    grep -vE '^plan action=(restore-transaction|manual) ' || true)"
  [[ -z "$unexpected" ]] ||
    { printf '%s\n' "$plan" >&2
      fail "interrupted-configuration-migration: the plan carries executable actions beyond the restore, refusing to execute: $unexpected"; }

  status=0
  output="$( (cd "$newtarget" && bash scripts/repair.sh --execute --safe-only) 2>&1 )" || status=$?
  [[ "$status" == 0 ]] ||
    { printf '%s\n' "$output" >&2; fail "interrupted-configuration-migration: --execute exited $status, expected 0"; }
  grep -q 'execute action=restore-transaction resolves=configuration-migration-interrupted result=done' <<<"$output" ||
    { printf '%s\n' "$output" >&2
      fail 'interrupted-configuration-migration: the restore did not report done'; }

  # The boundary's actual promise: the live file is the rollback's content,
  # byte for byte, at mode 600 -- and the rollback copy is consumed, so a
  # second run has nothing left to restore.
  [[ "$(sha256sum "$live" | awk '{print $1}')" == "$expected" ]] ||
    fail 'interrupted-configuration-migration: .env-orbit was not restored to the rollback content'
  [[ "$(stat -c '%a' "$live")" == 600 ]] ||
    fail 'interrupted-configuration-migration: the restored .env-orbit is not mode 600'
  [[ ! -e "$rollback" ]] ||
    fail 'interrupted-configuration-migration: the rollback copy survived a completed restore'

  # And the repaired copy now diagnoses its configuration as clean.
  status=0
  output="$( (cd "$newtarget" && bash scripts/repair.sh --check) 2>&1 )" || status=$?
  grep -qE 'finding class=configuration-' <<<"$output" &&
    { printf '%s\n' "$output" >&2
      fail 'interrupted-configuration-migration: a configuration finding survived the restore'; }

  assert_manifest "$before" 'interrupted-configuration-migration: repairing a copy changed the live deployment'

  rm -rf -- "$newtarget"
  result_line interrupted-configuration-migration pass
}

# Proves the "Privacy" contract above scripts/repair.sh:765 against values an
# attacker chooses: hostile configuration, filenames and container labels
# never reach output.
#
# An absence assertion is worthless unless the hostile value was actually
# handled, so each of the three vectors is paired with the finding class that
# only fires if repair.sh really did read it. If a class is missing the
# journey fails rather than quietly asserting nothing:
#
#   filename       .orbit-install-staging.<canary>/  -> staging-evidence-present
#   configuration  ORBIT_PORT=<canary> in .env-orbit -> compose-interpolation-failed
#   container      a container labelled into this project with a hostile
#                  compose service label            -> container-foreign-owner
#
# The configuration vector was written expecting configuration-invalid and
# observed compose-interpolation-failed: a non-numeric port breaks Compose's
# own interpolation before configure.sh --check is ever reached. That is the
# sharper vector of the two, because `docker compose config` quotes the
# offending value back in its error text and repair.sh captures that stderr
# wholesale. The contract says none of it may be reprinted.
journey_hostile_value_privacy_negatives() {
  local canary before after output status=0 missing=()
  canary="h0stile-$RANDOM-$$-canary"
  before="$(deployment_manifest)"

  local staging="$target/.orbit-install-staging.$canary"
  mkdir -p -- "$staging/rollback/original"
  chmod 700 -- "$staging" "$staging/rollback" "$staging/rollback/original"

  cp -a -- "$target/.env-orbit" "$workdir/env-orbit.orig"
  printf 'ORBIT_PORT=%s\n' "$canary" >> "$target/.env-orbit"

  # ORBIT_REPAIR_JOURNEYS_CANARY_IMAGE overrides the image (CI sets it to the
  # same digest-pinned plain Docker Hub name, which the runner's image cache
  # mirrors, ai/orbit#1510). The default is busybox pinned by digest: the
  # container is a disposable label vector for the hostile-value journey, but
  # the supply-chain policy has no exemption for a throwaway pull (#1111,
  # #1536 D-SEC3), so it is recorded in .github/supply-chain-policy.json.
  docker run -d --name "orbit-journeys-$canary" \
    --label "com.docker.compose.project=$project" \
    --label "com.docker.compose.service=$canary" \
    --label "com.docker.compose.container-number=1" \
    "${ORBIT_REPAIR_JOURNEYS_CANARY_IMAGE:-busybox:1.38.0@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4}" sleep 600 >/dev/null 2>&1 ||
    fail 'hostile-value: could not start the labelled container vector'

  output="$(repair --check 2>&1)" || status=$?

  # Each vector must have been processed, or its absence from the output
  # proves nothing about privacy.
  grep -q 'finding class=staging-evidence-present' <<<"$output" || missing+=(staging-evidence-present)
  grep -q 'finding class=compose-interpolation-failed' <<<"$output" || missing+=(compose-interpolation-failed)
  grep -q 'finding class=container-foreign-owner' <<<"$output" || missing+=(container-foreign-owner)

  local leaked=0
  grep -q -- "$canary" <<<"$output" && leaked=1

  # Teardown before any assertion can exit, so a failure here never strands
  # the shared deployment for the journeys that follow.
  docker rm -f "orbit-journeys-$canary" >/dev/null 2>&1 || true
  rm -rf -- "$staging"
  cp -a -- "$workdir/env-orbit.orig" "$target/.env-orbit"

  if [[ ${#missing[@]} -gt 0 ]]; then
    printf '%s\n' "$output" >&2
    fail "hostile-value: repair never reported ${missing[*]}, so the vector was not exercised"
  fi
  if [[ "$leaked" == 1 ]]; then
    grep -n -- "$canary" <<<"$output" >&2 || true
    fail 'hostile-value: an operator-chosen value reached repair output'
  fi

  after="$(deployment_manifest)"
  [[ "$before" == "$after" ]] || {
    manifest_diff "$before" "$after"
    fail 'hostile-value: the journey did not restore the deployment it borrowed'
  }
  result_line hostile-value-privacy-negatives pass
}

# The five journeys below (#681, criterion 27) run after the shared
# deployment is healthy again — credential-drift has repaired the drift and
# idempotent-rerun has proven the rerun empty — so each starts from, and
# must hand back, a healthy deployment with an unchanged manifest. That
# also means `--journey <one-of-these>` cannot work alone: the global
# setup drifts the credential unconditionally, and only the earlier
# journeys repair it, so a standalone tail journey sees an unhealthy
# deployment and fails on its own preconditions. successful-rollback stays
# last: its completed restore replaces every managed file's inode, and a
# Compose file: secret is a bind mount of an inode (#629), so running
# containers keep the pre-restore secret files — identical in content, but
# a journey relying on inode identity after it would be misled.

journey_unsafe_permissions() {
  local before output status=0
  before="$(deployment_manifest)"

  chmod 644 -- "$target/.env-orbit"
  chmod 644 -- "$target/.orbit-secrets/postgres-password"
  mark_setup_done unsafe-permissions-applied

  output="$(repair --check 2>&1)" || status=$?
  [[ "$status" == 4 ]] || { printf '%s\n' "$output" >&2; fail "unsafe-permissions: --check exited $status, expected 4"; }
  grep -q 'finding class=managed-file-permissions target=environment-file severity=fail' <<<"$output" ||
    { printf '%s\n' "$output" >&2; fail 'unsafe-permissions: --check did not report managed-file-permissions'; }
  grep -q 'finding class=secret-permissions target=postgres-password severity=fail' <<<"$output" ||
    { printf '%s\n' "$output" >&2; fail 'unsafe-permissions: --check did not report secret-permissions'; }

  status=0
  output="$(printf 'y\n' | repair --execute --safe-only 2>&1)" || status=$?
  [[ "$status" == 0 ]] ||
    { printf '%s\n' "$output" >&2; fail "unsafe-permissions: --execute exited $status, expected 0"; }
  grep -q 'execute action=fix-permissions resolves=managed-file-permissions result=done' <<<"$output" ||
    { printf '%s\n' "$output" >&2; fail 'unsafe-permissions: the environment-file fix did not report done'; }
  grep -q 'execute action=fix-permissions resolves=secret-permissions result=done' <<<"$output" ||
    { printf '%s\n' "$output" >&2; fail 'unsafe-permissions: the secret-file fix did not report done'; }

  [[ "$(stat -c '%a' "$target/.env-orbit")" == 600 ]] ||
    fail 'unsafe-permissions: .env-orbit was not restored to mode 600'
  [[ "$(stat -c '%a' "$target/.orbit-secrets/postgres-password")" == 600 ]] ||
    fail 'unsafe-permissions: postgres-password was not restored to mode 600'

  assert_manifest "$before" 'unsafe-permissions: the repaired deployment does not match its pre-breakage manifest'
  health_check || fail 'unsafe-permissions: the deployment is unhealthy after a permissions repair'
  result_line unsafe-permissions pass
}

# A missing Compose file is routed either to `restore-compose-file` (#1484:
# the pinned image carries the exact file for its version, so putting it back
# is a restore, not fabrication) or, when the image cannot supply it, to
# `manual` (managed-file-missing) — repair never invents a managed file's
# content. This journey is read-only like retained-volume-new-target: it
# proves the diagnosis and the routing, and proves --check and --plan leave
# the gap alone. (scripts/repair-compose-from-image.test.mjs covers the
# restore itself against a stubbed docker.)
journey_missing_files() {
  local before output plan status=0
  before="$(deployment_manifest)"

  cp -a -- "$target/docker-compose.yml" "$workdir/docker-compose.yml.orig"
  rm -f -- "$target/docker-compose.yml"

  output="$(repair --check 2>&1)" || status=$?
  [[ "$status" == 4 ]] || { printf '%s\n' "$output" >&2; fail "missing-files: --check exited $status, expected 4"; }
  grep -Eq 'finding class=(managed-file-missing|compose-file-restorable) target=compose-file severity=fail' <<<"$output" ||
    { printf '%s\n' "$output" >&2; fail 'missing-files: --check did not report the missing Compose file'; }

  status=0
  plan="$(repair --plan 2>&1)" || status=$?
  if grep -q 'plan action=restore-compose-file resolves=compose-file-restorable' <<<"$plan"; then
    :
  else
    grep -q 'plan action=manual resolves=managed-file-missing' <<<"$plan" ||
      { printf '%s\n' "$plan" >&2; fail 'missing-files: the missing file was routed neither to a restore nor to manual'; }
    grep -q 'manual step: recreate the missing managed file' <<<"$plan" ||
      { printf '%s\n' "$plan" >&2; fail 'missing-files: no manual guidance was printed for the missing file'; }
  fi
  [[ ! -e "$target/docker-compose.yml" ]] ||
    fail 'missing-files: --check or --plan recreated the managed file; only --execute may'

  cp -a -- "$workdir/docker-compose.yml.orig" "$target/docker-compose.yml"

  status=0
  repair --check >/dev/null 2>&1 || status=$?
  [[ "$status" == 0 ]] || fail "missing-files: --check after restoring the file exited $status, expected 0"
  assert_manifest "$before" 'missing-files: the restored deployment does not match its pre-breakage manifest'
  result_line missing-files pass
}

# migration-failed routes to `manual` by design (ADR-0004's recovery point
# is the operator's rollback boundary), so this journey too is read-only on
# the deployment: what it proves live is the SQL backstop against a real
# PostgreSQL — the row a genuinely failed migration leaves behind is
# exactly what it seeds. The negative runs first: the class must be absent
# on the healthy deployment before its presence after seeding means
# anything.
journey_failed_db_migration() {
  local before output plan status=0
  before="$(deployment_manifest)"

  output="$(repair --check 2>&1)" || status=$?
  [[ "$status" == 0 ]] ||
    { printf '%s\n' "$output" >&2; fail "failed-db-migration: the deployment is not healthy before seeding (exit $status)"; }
  grep -q 'migration-failed' <<<"$output" &&
    fail 'failed-db-migration: the class fired before a failure was seeded, so the fixture proves nothing'

  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command="
      insert into drizzle.orbit_migration_runs (started_at, finished_at, outcome, reason)
        values (now(), now(), '\''failed'\'', '\''migration_failed'\'');"' >/dev/null ||
    fail 'failed-db-migration: could not seed the failed migration run'

  status=0
  output="$(repair --check 2>&1)" || status=$?
  [[ "$status" == 4 ]] || { printf '%s\n' "$output" >&2; fail "failed-db-migration: --check exited $status, expected 4"; }
  grep -q 'finding class=migration-failed target=database severity=fail' <<<"$output" ||
    { printf '%s\n' "$output" >&2; fail 'failed-db-migration: --check did not report migration-failed'; }

  status=0
  plan="$(repair --plan 2>&1)" || status=$?
  grep -q 'plan action=manual resolves=migration-failed' <<<"$plan" ||
    { printf '%s\n' "$plan" >&2; fail 'failed-db-migration: the failed migration was not routed to manual'; }
  grep -q 'recovery point' <<<"$plan" ||
    { printf '%s\n' "$plan" >&2; fail 'failed-db-migration: the manual guidance does not name the recovery point'; }

  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command="
      delete from drizzle.orbit_migration_runs where outcome = '\''failed'\'';"' >/dev/null ||
    fail 'failed-db-migration: could not remove the seeded failure row'

  status=0
  repair --check >/dev/null 2>&1 || status=$?
  [[ "$status" == 0 ]] || fail "failed-db-migration: --check after cleanup exited $status, expected 0"
  assert_manifest "$before" 'failed-db-migration: diagnosing a database state changed the deployment files'
  result_line failed-db-migration pass
}

# A genuinely wedged application: SIGSTOP freezes the app's PID 1, so the
# health endpoint stops answering while the container keeps running, and
# Docker's own healthcheck eventually marks it unhealthy — the exact state an
# operator sees from a hung app. A restart genuinely fixes it, which is what
# makes restart-services the honest routing to prove here.
#
# The docker-status wait is still the long pole: the flip needs ten
# consecutive probe failures, each of which sits out the 3s probe timeout
# before the interval starts again. apply_ci_healthcheck_override cuts the
# interval to 2s for this deployment only, which puts the flip near fifty
# seconds instead of the production interval's two minutes; the deadline
# below leaves more than double that for a contended runner.
journey_unhealthy_app() {
  local before output status=0 health deadline
  before="$(deployment_manifest)"

  docker kill --signal=STOP orbit >/dev/null 2>&1 ||
    fail 'unhealthy-app: could not freeze the app container'

  deadline=$((SECONDS + 120))
  while :; do
    health="$(docker inspect orbit --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' 2>/dev/null || true)"
    [[ "$health" == unhealthy ]] && break
    ((SECONDS < deadline)) || { docker kill --signal=CONT orbit >/dev/null 2>&1 || true
      fail 'unhealthy-app: the frozen app never reached docker health status unhealthy'; }
    sleep 2
  done
  mark_setup_done application-frozen-unhealthy

  # On failure, print the window repair.sh step 12 reads. Which run of the
  # container a sentinel came from is the whole question this journey got
  # wrong once (#778), and neither the finding nor the exit code says: only
  # the timestamps against the container's own start time do. Read-only, and
  # only on the failing path, so a passing run stays quiet.
  unhealthy_app_window() {
    printf '[repair-journeys] unhealthy-app: container started at %s\n' \
      "$(docker inspect orbit --format '{{.State.StartedAt}}' 2>/dev/null || echo unknown)"
    printf '[repair-journeys] unhealthy-app: docker logs --tail 50 at --check time:\n'
    docker logs --timestamps --tail 50 orbit 2>&1 || true
  }

  output="$(repair --check 2>&1)" || status=$?
  [[ "$status" == 4 ]] || { printf '%s\n' "$output" >&2
    unhealthy_app_window >&2
    docker kill --signal=CONT orbit >/dev/null 2>&1 || true
    fail "unhealthy-app: --check exited $status, expected 4"; }
  grep -q 'finding class=application-unhealthy target=application severity=fail' <<<"$output" ||
    { printf '%s\n' "$output" >&2
      unhealthy_app_window >&2
      docker kill --signal=CONT orbit >/dev/null 2>&1 || true
      fail 'unhealthy-app: --check did not report application-unhealthy'; }

  status=0
  output="$(printf 'y\n' | repair --execute --safe-only 2>&1)" || status=$?
  [[ "$status" == 0 ]] ||
    { printf '%s\n' "$output" >&2
      docker kill --signal=CONT orbit >/dev/null 2>&1 || true
      fail "unhealthy-app: --execute exited $status, expected 0"; }
  grep -q 'execute action=restart-services resolves=application-unhealthy result=done' <<<"$output" ||
    { printf '%s\n' "$output" >&2; fail 'unhealthy-app: restart-services did not report done'; }

  wait_for_health
  assert_manifest "$before" 'unhealthy-app: a service restart changed the deployment files'
  [[ "$(household_name)" == 'repair-journeys-household' ]] ||
    fail 'unhealthy-app: the restart disturbed the fixture data'
  result_line unhealthy-app pass
}

# Criterion 27's "successful rollback": a recognized installer transaction
# is rolled back to completion. The staged backup deliberately differs from
# the live file — signal-cleanup's byte-identical fixture proves an
# interrupted restore mutates nothing, so this journey must prove the
# complement: a completed restore really moves the deployment back to the
# rollback content, byte for byte, and consumes the staging evidence so a
# rerun has nothing left to restore.
journey_successful_rollback() {
  local before staging expected live output plan status=0
  before="$(deployment_manifest)"
  live="$target/.env-orbit"

  staging="$(mktemp -d "$target/.orbit-install-staging.XXXXXX")"
  chmod 700 -- "$staging"
  mkdir -p -- "$staging/rollback/original"
  chmod 700 -- "$staging/rollback" "$staging/rollback/original"

  # Stage a backup of EVERY managed path that exists, exactly as
  # install.sh's prepare_rollback_area does before touching anything. The
  # restore treats a managed path with no staged original as one the
  # interrupted transaction created and REMOVES it — the first version of
  # this fixture staged only .env-orbit, and the completed rollback duly
  # rolled the deployment's own scripts out of existence (exit 127 on the
  # next repair invocation). The list mirrors repair.sh's
  # restore_transaction_paths, the same way interrupted-configuration-
  # migration's whole-directory copy already leans on it, and
  # src/lib/deployment-assets.test.ts holds the two equal: when #1212 added
  # the recovery-bundle scripts there and not here, the rollback removed
  # both from the deployment as paths the transaction had created.
  local managed
  for managed in docker-compose.yml docker-compose.mail.yml \
      docker-compose.kek-rotation.yml docker-compose.no-document-key.yml \
      docker-compose.scanner-off.yml .env-orbit.example \
      config/tika-config.json scripts/configure.sh scripts/installer-ui.sh \
      scripts/backup.sh scripts/restore.sh \
      scripts/repair.sh \
      scripts/export-recovery-bundle.sh scripts/import-recovery-bundle.sh \
      scripts/end-maintenance.sh scripts/start-maintenance.sh update.sh \
      .env-orbit .orbit-secrets .orbit-files; do
    [[ -e "$target/$managed" ]] || continue
    mkdir -p -- "$staging/rollback/original/$(dirname -- "$managed")"
    cp -a -- "$target/$managed" "$staging/rollback/original/$managed"
  done
  expected="$(sha256sum "$staging/rollback/original/.env-orbit" | awk '{print $1}')"
  # The completion sign, as signal-cleanup's fixture carries it: an unsigned
  # copy is never restored from (#2010, #2114).
  : > "$staging/rollback/original.whole"

  # The interrupted install's half-applied change: a live value that moved
  # after the backup was staged. ORBIT_PORT keeps the file valid — APP_URL
  # was tried first and fails configure.sh's readiness, because its host no
  # longer matches OIDC_CALLBACK_URL's — so the only finding is the staging
  # evidence and the restore is the only executable action. The running
  # container keeps its published port either way; only the file moves.
  sed -i 's|^ORBIT_PORT=.*|ORBIT_PORT=3212|' "$live"
  local drifted
  drifted="$(sha256sum "$live" | awk '{print $1}')"
  [[ "$drifted" != "$expected" ]] ||
    fail 'successful-rollback: the drifted live file still matches the backup, so the fixture proves nothing'
  mark_setup_done successful-rollback-fixture-staged

  status=0
  output="$(repair --check 2>&1)" || status=$?
  [[ "$status" == 3 ]] || { printf '%s\n' "$output" >&2; fail "successful-rollback: --check exited $status, expected 3 (attention)"; }
  grep -q 'finding class=staging-evidence-present target=staging severity=warn' <<<"$output" ||
    { printf '%s\n' "$output" >&2; fail 'successful-rollback: --check did not report the staging evidence'; }

  status=0
  plan="$(repair --plan 2>&1)" || status=$?
  grep -q 'plan action=restore-transaction resolves=staging-evidence-present mutation=reversible backup=required' <<<"$plan" ||
    { printf '%s\n' "$plan" >&2; fail 'successful-rollback: the staging evidence was not planned as a backed-up restore-transaction'; }
  local unexpected
  unexpected="$(grep -E '^plan action=' <<<"$plan" |
    grep -vE '^plan action=(restore-transaction|manual|rerun-configuration) ' || true)"
  [[ -z "$unexpected" ]] ||
    { printf '%s\n' "$plan" >&2
      fail "successful-rollback: the plan carries executable actions beyond the restore, refusing to execute: $unexpected"; }

  status=0
  output="$(printf 'y\n' | repair --execute --safe-only 2>&1)" || status=$?
  [[ "$status" == 0 ]] ||
    { printf '%s\n' "$output" >&2; fail "successful-rollback: --execute exited $status, expected 0"; }
  grep -q 'execute action=restore-transaction resolves=staging-evidence-present result=done' <<<"$output" ||
    { printf '%s\n' "$output" >&2; fail 'successful-rollback: the restore did not report done'; }

  [[ "$(sha256sum "$live" | awk '{print $1}')" == "$expected" ]] ||
    fail 'successful-rollback: .env-orbit was not rolled back to the staged content'
  [[ "$(stat -c '%a' "$live")" == 600 ]] ||
    fail 'successful-rollback: the rolled-back .env-orbit is not mode 600'
  compgen -G "$target/.orbit-install-staging.*" >/dev/null 2>&1 &&
    fail 'successful-rollback: the staging evidence survived a completed rollback'

  # The restore never deletes a live secret path: it moves the one it
  # replaces to a dated copy beside it (repair.sh, #1151 O2-S1), so a
  # rollback that restored the wrong thing still leaves the operator what
  # was live. Both live secret paths get one: .env-orbit (the drifted file)
  # and the .orbit-secrets directory (staged too, so restored too, though
  # nothing in it moved). Prove each copy, then leave them out of the
  # manifest comparison below — they are the two entries a correct
  # rollback adds.
  local kept
  kept="$(compgen -G "$target/.env-orbit.pre-restore.*" || true)"
  [[ -n "$kept" && "$(wc -l <<<"$kept")" == 1 ]] ||
    fail "successful-rollback: expected exactly one .env-orbit.pre-restore.* copy, found: ${kept:-none}"
  [[ "$(sha256sum "$kept" | awk '{print $1}')" == "$drifted" ]] ||
    fail 'successful-rollback: the pre-restore copy does not hold the live file the rollback replaced'
  [[ "$(stat -c '%a' "$kept")" == 600 ]] ||
    fail 'successful-rollback: the pre-restore copy is not mode 600'
  kept="$(compgen -G "$target/.orbit-secrets.pre-restore.*" || true)"
  [[ -n "$kept" && "$(wc -l <<<"$kept")" == 1 && -d "$kept" ]] ||
    fail "successful-rollback: expected exactly one .orbit-secrets.pre-restore.* directory, found: ${kept:-none}"
  diff -r -- "$kept" "$target/.orbit-secrets" >/dev/null ||
    fail 'successful-rollback: the pre-restore secrets directory differs from the restored one, though nothing in it drifted'

  status=0
  repair --check >/dev/null 2>&1 || status=$?
  [[ "$status" == 0 ]] || fail "successful-rollback: --check after the rollback exited $status, expected 0"
  local after
  after="$(deployment_manifest | grep -vE '^\./\.(env-orbit|orbit-secrets)\.pre-restore\.' || true)"
  [[ "$after" == "$before" ]] || {
    printf '[repair-journeys] the rolled-back deployment differs from its pre-drift manifest:\n' >&2
    manifest_diff "$before" "$after"
    fail 'successful-rollback: the rolled-back deployment does not match its pre-drift manifest'
  }
  health_check || fail 'successful-rollback: the deployment is unhealthy after the rollback'
  [[ "$(household_name)" == 'repair-journeys-household' ]] ||
    fail 'successful-rollback: the rollback disturbed the fixture data'
  result_line successful-rollback pass
}

# #1405: no usable encryption key puts Orbit into maintenance. This is the
# stack-level check no browser spec can make, because it changes the key the
# container runs with. The instance has written no encrypted value yet, so
# there is no key row to disagree with; one is seeded by SQL, wrapped under a
# key id this deployment does not hold (the probe reads the row's key id and
# never unwraps a row it has no key for, so the bytes need not be a real
# envelope), then the app is restarted so its startup self-test sees it.
#
# While locked: every screen (the prerendered /login and /logout aside) and
# every sign-in answers 503 with the one screen; the healthcheck still says "maintenance" at 200 and the container is
# neither unhealthy nor restarting (a restart cannot help, ADR-0013 decision
# 6); the log states the fault once at startup, names both key ids and never
# the key. Then the row is removed, the app restarted, and the deployment is
# what it was, with the log saying which key it holds.
journey_locked_key() {
  local before stored_id held_id kek restarts body status headers
  before="$(deployment_manifest)"
  stored_id=ffffffffffffffffffffffff
  kek="$(tr -d '\r\n' < "$target/.orbit-secrets/document-kek")"
  [[ "$kek" =~ ^[0-9a-fA-F]{64}$ ]] || fail 'locked-key: the deployment has no 64-hex document key to hold'
  held_id="$(node -e 'const c=require("node:crypto");process.stdout.write(c.createHash("sha256").update("orbit-document-kek-v1\0").update(Buffer.from(process.argv[1],"hex")).digest("hex").slice(0,24))' "$kek")"

  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command="
      delete from metadata_keys where scope = '\''instance'\'';
      insert into metadata_keys (scope, envelope_version, wrapped_dek, wrap_iv, wrap_auth_tag, key_id)
        values ('\''instance'\'', 1, '\''seeded'\'', '\''seeded'\'', '\''seeded'\'', '\''$1'\'');"' \
    sh "$stored_id" >/dev/null || fail 'locked-key: could not seed an instance key written under another key'
  mark_setup_done instance-key-row-under-another-key

  compose restart orbit-app >/dev/null 2>&1 || fail 'locked-key: could not restart the app'
  locked_health_wait() {
    local deadline=$((SECONDS + 90)) answer
    until answer="$(curl --silent --max-time 5 "http://127.0.0.1:$orbit_port/api/health" || true)"; [[ "$answer" == *'"status":"maintenance"'* ]]; do
      ((SECONDS < deadline)) || { container_snapshot orbit >&2; fail 'locked-key: health never answered maintenance'; }
      sleep 2
    done
  }
  locked_health_wait

  # Every screen: 503, the same body, at the address that was asked for, never stored.
  # (/login is a prerendered page that adapter-node serves before the server's
  # gate ever runs, so curl sees it answer 200; the door's own script is what
  # sends a reader on, and that is the browser's to prove, in door-state.test.mjs.)
  local path
  for path in / /home /settings; do
    headers="$(curl --silent --max-time 10 --output "$workdir/locked-body" --dump-header - --write-out '' "http://127.0.0.1:$orbit_port$path" | tr -d '\r')"
    status="$(sed -n '1s/^HTTP[^ ]* \([0-9]*\).*/\1/p' <<<"$headers")"
    [[ "$status" == 503 ]] || { printf '%s\n' "$headers" >&2; fail "locked-key: $path answered $status, expected 503"; }
    grep -qi '^cache-control:.*no-store' <<<"$headers" || fail "locked-key: $path was not marked no-store"
    ! grep -qi '^retry-after:' <<<"$headers" || fail "locked-key: $path promised a return time"
    grep -q 'locked' "$workdir/locked-body" || fail "locked-key: $path did not carry the locked screen"
  done

  # Every sign-in: 503, named for what is wrong.
  body="$(curl --silent --max-time 10 --write-out '\n%{http_code}' -X POST \
    -H 'content-type: application/json' -H "origin: http://127.0.0.1:$orbit_port" \
    --data '{"email":"someone@example.invalid","password":"not-checked"}' \
    "http://127.0.0.1:$orbit_port/api/auth/local/login")"
  [[ "$(tail -1 <<<"$body")" == 503 ]] || fail 'locked-key: password sign-in was not refused with 503'
  grep -q '"error":"encryption_key_unavailable"' <<<"$body" || fail 'locked-key: password sign-in did not say the key is unavailable'
  body="$(curl --silent --max-time 10 "http://127.0.0.1:$orbit_port/api/auth/availability")"
  grep -q '"encryptionKey":"unusable"' <<<"$body" || fail 'locked-key: availability did not name the lock'

  # The container is up, healthy as far as Docker knows, and not restarting.
  [[ "$(docker inspect orbit --format '{{.State.Health.Status}}')" != unhealthy ]] || fail 'locked-key: the locked container is marked unhealthy'
  restarts="$(docker inspect orbit --format '{{.RestartCount}}')"
  sleep 5
  [[ "$(docker inspect orbit --format '{{.RestartCount}}')" == "$restarts" ]] || fail 'locked-key: the locked container is restarting'

  # The log: one blocked line, both ids, no key.
  local log_text blocked blocked_line ready_line
  log_text="$(docker logs orbit 2>&1)"
  blocked="$(grep -c 'encryption\.key.*state=blocked.*reason=key_unavailable' <<<"$log_text" || true)"
  [[ "$blocked" -ge 1 ]] || { printf '%s\n' "$log_text" | tail -40 >&2; fail 'locked-key: the log never stated the fault'; }
  # Capture first, test second (issue #809): no pipeline into `grep -q`.
  blocked_line="$(grep -m1 'encryption\.key.*state=blocked' <<<"$log_text" || true)"
  [[ "$blocked_line" == *"$stored_id"* ]] || fail 'locked-key: the log line does not name the key the database was written under'
  [[ "$blocked_line" == *"$held_id"* ]] || fail 'locked-key: the log line does not name the key held'
  ! grep -qi "$kek" <<<"$log_text" || fail 'locked-key: the key itself is in the log'

  # Put it right: remove the foreign row, restart, and the door is back.
  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command="delete from metadata_keys where scope = '\''instance'\'';"' \
    >/dev/null || fail 'locked-key: could not remove the seeded key row'
  compose restart orbit-app >/dev/null 2>&1 || fail 'locked-key: could not restart the app after the fix'
  wait_for_health
  [[ "$(curl --silent --max-time 10 --output /dev/null --write-out '%{http_code}' "http://127.0.0.1:$orbit_port/")" == 200 ]] ||
    fail 'locked-key: the door did not come back after the fix'
  log_text="$(docker logs orbit 2>&1)"
  ready_line="$(grep -m1 'encryption\.key.*state=ready' <<<"$log_text" || true)"
  [[ "$ready_line" == *"$held_id"* ]] || fail 'locked-key: the log did not say which key it holds once fixed'
  assert_manifest "$before" 'locked-key: the journey changed the deployment files'
  [[ "$(household_name)" == 'repair-journeys-household' ]] || fail 'locked-key: the journey disturbed the fixture data'
  result_line locked-key pass
}

# #2054 (D13): a Repair start loads the settings on disk into the containers it
# starts, and never into one that is running. Change one setting the validator
# accepts (ORBIT_LOG_LEVEL, read by the app through env_file), stop the app, run
# --execute --safe-only: the app is made again on the new value, the running
# database is the same container, and both data volumes are the ones that were
# there (same name, same creation time). Then the same with both stopped, and
# the app must have started only after the database was healthy.
start_setting() { sed -i "s/^ORBIT_LOG_LEVEL=.*/ORBIT_LOG_LEVEL=$1/" "$target/.env-orbit"; }
container_id() { docker inspect "$1" --format '{{.Id}}' 2>/dev/null || true; }
app_log_level() { docker inspect orbit --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^ORBIT_LOG_LEVEL=//p'; }
project_volumes() {
  local name
  for name in $(docker volume ls -q --filter "label=com.docker.compose.project=$project" | LC_ALL=C sort); do
    printf '%s %s\n' "$name" "$(docker volume inspect "$name" --format '{{.CreatedAt}}')"
  done
}

journey_start_loads_settings() {
  local db_before app_before volumes_before output status=0 db_after level_now app_started

  grep -q '^ORBIT_LOG_LEVEL=' "$target/.env-orbit" ||
    printf 'ORBIT_LOG_LEVEL=info\n' >>"$target/.env-orbit"
  db_before="$(container_id orbit-postgres)"
  app_before="$(container_id orbit)"
  volumes_before="$(project_volumes)"
  [[ -n "$db_before" && -n "$app_before" && -n "$volumes_before" ]] ||
    fail 'start-loads-settings: the deployment is missing a container or a volume before the journey'

  # Part 1: app stopped, database running, one setting changed.
  start_setting debug
  compose stop orbit-app >/dev/null 2>&1 || fail 'start-loads-settings: could not stop the app'
  mark_setup_done app-stopped-settings-changed
  output="$(printf 'y\n' | repair --execute --safe-only 2>&1)" || status=$?
  [[ "$status" == 0 ]] || { printf '%s\n' "$output" >&2; fail "start-loads-settings: --execute exited $status, expected 0"; }
  grep -q 'execute action=start-services resolves=services-not-running result=done' <<<"$output" ||
    { printf '%s\n' "$output" >&2; fail 'start-loads-settings: start-services did not report done'; }
  wait_for_health
  [[ "$(container_id orbit)" != "$app_before" ]] ||
    fail 'start-loads-settings: the app kept its old container, so it still has the old settings'
  [[ "$(app_log_level)" == debug ]] ||
    fail 'start-loads-settings: the app does not have the new ORBIT_LOG_LEVEL in its environment'
  [[ "$(container_id orbit-postgres)" == "$db_before" ]] ||
    fail 'start-loads-settings: the running database container was replaced'
  [[ "$(project_volumes)" == "$volumes_before" ]] ||
    fail 'start-loads-settings: a data volume was replaced (name or creation time changed)'

  # Part 2: both stopped, the setting changed again.
  start_setting warn
  app_before="$(container_id orbit)"
  compose stop orbit-app orbit-db >/dev/null 2>&1 || fail 'start-loads-settings: could not stop both services'
  mark_setup_done both-stopped-settings-changed
  # Docker keeps only the last five health results (about 25 s at the 5 s
  # interval), so the database's first passing check after this start can be
  # gone by the time repair returns. Sample the log every second while repair
  # runs and keep every line; the first pass is read from the samples (#2114).
  local samples="$workdir/start-loads-settings-db-health" sampler
  : >"$samples"
  sample_db_health() {
    docker inspect orbit-postgres --format '{{range .State.Health.Log}}{{if eq .ExitCode 0}}{{println (.End.Format "2006-01-02T15:04:05.999999999Z07:00")}}{{end}}{{end}}' >>"$samples" 2>/dev/null || true
  }
  (
    while :; do
      sample_db_health
      sleep 1
    done
  ) &
  sampler=$!
  health_sampler_pid="$sampler"
  status=0
  output="$(printf 'y\n' | repair --execute --safe-only 2>&1)" || status=$?
  kill "$sampler" 2>/dev/null || true
  wait "$sampler" 2>/dev/null || true
  health_sampler_pid=""
  # One last sample, so a pass in the last second before repair returned is kept.
  sample_db_health
  [[ "$status" == 0 ]] || { printf '%s\n' "$output" >&2; fail "start-loads-settings: second --execute exited $status, expected 0"; }
  wait_for_health
  level_now="$(app_log_level)"
  [[ "$level_now" == warn ]] || fail "start-loads-settings: after starting both, the app has ORBIT_LOG_LEVEL=$level_now, expected warn"
  [[ "$(container_id orbit)" != "$app_before" ]] || fail 'start-loads-settings: the app kept its old container after both were stopped'
  [[ "$(project_volumes)" == "$volumes_before" ]] ||
    fail 'start-loads-settings: a data volume was replaced by the second start'
  # The app started only after the database was healthy: its start time is
  # not before the database's first passing health check since its own
  # latest start. Results from before the stop are left out, or a stale pass
  # would satisfy the check. Times are RFC 3339: Go's default
  # (`... +0000 UTC`) is one GNU date cannot read (#2114).
  local db_started_ns line line_ns first_ns=""
  db_started_ns="$(date -d "$(docker inspect orbit-postgres --format '{{.State.StartedAt}}')" +%s%N)"
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    line_ns="$(date -d "$line" +%s%N)" || continue
    ((line_ns >= db_started_ns)) || continue
    [[ -n "$first_ns" ]] && ((line_ns >= first_ns)) || first_ns="$line_ns"
  done <"$samples"
  app_started="$(docker inspect orbit --format '{{.State.StartedAt}}')"
  [[ -n "$first_ns" ]] || fail 'start-loads-settings: the database has no passing health check on record since its start'
  (( $(date -d "$app_started" +%s%N) >= first_ns )) ||
    fail 'start-loads-settings: the app started before the database was healthy'

  # Hand the healthy deployment back on its original setting.
  start_setting info
  compose up -d --no-build >/dev/null 2>&1 || fail 'start-loads-settings: could not restore the original setting'
  wait_for_health
  assert_baseline_healthy
  result_line start-loads-settings pass
}

# #2055 T18. First run live for #2114, which settled its two guesses. The
# update runs this tree's install.sh with the install's own environment, as
# install_deployment does: update.sh would fetch the published get-orbit.sh
# from GitHub instead of the code under test. The key the app hands out is
# read by a one-line Node call inside the container, because /api/push/config
# needs a sign-in; it reads the private key file the entrypoint copied in, so
# it shows what the app works out from that file, not the HTTP answer itself.
push_env_record() { sed -n 's/^VAPID_PUBLIC_KEY=//p' "$target/.env-orbit"; }
container_push_record() { docker inspect orbit --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^VAPID_PUBLIC_KEY=//p'; }
handed_out_push_key() {
  docker exec orbit node -e 'const c=require("node:crypto");const k=require("node:fs").readFileSync("/run/orbit-secrets/orbit-vapid-private-key","utf8").trim();const e=c.createECDH("prime256v1");e.setPrivateKey(Buffer.from(k,"base64url"));process.stdout.write(e.getPublicKey().toString("base64url"))' 2>/dev/null
}

journey_push_key_restart() {
  local app_before key_before record_before key_after status=0

  app_before="$(container_id orbit)"
  key_before="$(handed_out_push_key)"
  record_before="$(container_push_record)"
  [[ -n "$app_before" && -n "$key_before" && -n "$record_before" ]] ||
    fail 'push-key-restart: could not read the app container, its push key or its record before the journey'

  # A lost private key file, then configure.sh makes a new pair.
  rm -f "$target/.orbit-secrets/vapid-private-key"
  (cd "$target" && bash scripts/configure.sh </dev/null) > "$workdir/push-key-configure.log" 2>&1 ||
    { tail -n 30 "$workdir/push-key-configure.log" >&2; fail 'push-key-restart: configure.sh failed after the key file was removed'; }
  [[ -s "$target/.orbit-secrets/vapid-private-key" ]] || fail 'push-key-restart: configure.sh did not make a new private key'

  # A plain restart, no update: the container is the same one.
  docker restart orbit >/dev/null 2>&1 || fail 'push-key-restart: could not restart the app'
  wait_for_health
  [[ "$(container_id orbit)" == "$app_before" ]] || fail 'push-key-restart: the restart made a new container, so it proves nothing'
  [[ "$(container_push_record)" == "$record_before" ]] ||
    fail 'push-key-restart: the container environment no longer holds the old VAPID_PUBLIC_KEY'
  key_after="$(handed_out_push_key)"
  [[ -n "$key_after" && "$key_after" != "$key_before" ]] || fail 'push-key-restart: the app still hands out the old public key'
  [[ "$key_after" == "$(push_env_record)" ]] ||
    fail 'push-key-restart: the key the app hands out is not the VAPID_PUBLIC_KEY line now in .env-orbit'

  # Then the update: the handed-out key does not change. The installer only
  # updates from a listed release (#1667), and in CI the build under test
  # records its untagged candidate version, so this update gets a manifest
  # that lists the installed version (#2118).
  local installed_version
  installed_version="$(sed -n 's/^ORBIT_CONFIG_APPLIED_VERSION=//p' "$target/.env-orbit" | tail -n 1 | tr -d "\"'\r")"
  [[ -n "$installed_version" ]] || fail 'push-key-restart: .env-orbit records no ORBIT_CONFIG_APPLIED_VERSION'
  ORBIT_TEST_MANIFEST_UPDATE_FROM="$installed_version" bash "$repo_root/scripts/ci/write-test-manifest.sh" "$workdir/push-key-manifest.json" \
    "127.0.0.1:$registry_port/$repository" "$pushed_digest" >/dev/null ||
    fail 'push-key-restart: could not write the update manifest'
  (cd "$target" && env PATH="$workdir/shim:$PATH" \
      COMPOSE_PROJECT_NAME="$project" \
      ORBIT_REGISTRY="127.0.0.1:$registry_port" ORBIT_REPOSITORY="$repository" \
      ORBIT_RELEASE_MANIFEST="$workdir/push-key-manifest.json" \
      bash "$repo_root/scripts/install.sh" </dev/null) > "$workdir/push-key-update.log" 2>&1 || status=$?
  [[ "$status" == 0 ]] || { tail -n 30 "$workdir/push-key-update.log" >&2; fail "push-key-restart: the update exited $status"; }
  wait_for_health
  [[ "$(handed_out_push_key)" == "$key_after" ]] || fail 'push-key-restart: the update changed the key the app hands out'

  assert_baseline_healthy
  result_line push-key-restart pass
}

# --- exact-image-prior-version (#680) ----------------------------------------
#
# An operator on a still-supported earlier release (ADR-0016 decision 2)
# installs it, repairs it with current tooling, and restores a backup taken
# from it. Everything above runs against an image built from this working
# tree; this journey is the one that runs against what operators actually
# have: a published release, pulled by its version tag.
#
# How that operator installed it decides what the journey installs with. They
# ran that release's own install.sh, when it was current -- get-orbit.sh and
# the launcher both run the install.sh the release names, never a newer one --
# so this does too: v<prior>'s scripts/ come out of its git tag, exactly as
# scripts/ci/upgrade-cell.sh's old-release install takes them (#1747), and
# ORBIT_CHANNEL=<prior> sends that installer down its own version-pin path: it
# fetches the release's signed manifest from the release assets, checks the
# signature against the key it embeds and that the manifest is for <prior>,
# and pins the digest the manifest names. The current install.sh is not used
# for this install: it would prove "today's installer can install an old
# image", which is a different claim and not one any operator path makes.
#
# Current tooling then reaches the deployment the only way it can: repair.sh,
# backup.sh and restore.sh each find their deployment from their own location
# (scripts/..), and the launcher runs the deployment's own copy, so this
# checkout's three are put in place over the release's, as
# scripts/test-backup-restore.sh --own-stack places its own scripts. The rest
# of the deployment -- compose files, configure.sh and the image -- stays the
# release's.
#
# Signature checks: the release manifest's signature is checked for real, by
# the prior installer's own openssl step. cosign is hidden, as it is for the
# shared install above, so neither the image signature nor the manifest's
# countersignature bundle is verified here: CI's job image has no cosign, and
# a host cosign would need the public Sigstore services. The digest pin is
# proved independently below instead.
#
# Network: the release assets from github.com and the image from ghcr.io (or
# CI_IMAGE_CACHE_GHCR). Nothing else: the curl shim passes only the asset URLs
# of this one release through to the real curl and fails every other URL.

prior_asset_base() { printf 'https://github.com/tomlawesome/orbit/releases/download/%s' "$prior_version"; }

# The shared deployment shares fixed container names with the one this
# journey installs (#536), so it goes first, volumes and all, and the journey
# proves it is gone rather than assuming it.
teardown_shared_stack() {
  local name leftover
  if [[ -f "$target/.env-orbit" && -f "$target/docker-compose.yml" ]]; then
    chmod 600 "$target/.env-orbit" 2>/dev/null || true
    compose down --volumes --remove-orphans >/dev/null 2>&1 ||
      fail 'exact-image-prior-version: could not tear the shared deployment down'
  fi
  sweep_debris
  rm -rf -- "$target"
  for name in orbit orbit-postgres; do
    ! docker inspect "$name" >/dev/null 2>&1 ||
      fail "exact-image-prior-version: '$name' still exists after the shared deployment was torn down"
  done
  leftover="$(docker volume ls -q --filter "label=com.docker.compose.project=$project")"
  [[ -z "$leftover" ]] ||
    fail "exact-image-prior-version: the shared deployment left volumes behind: $leftover"
}

# The release's own scripts/, from its tag. A CI clone may not carry tags, so
# fetch just that one when it is missing.
fetch_prior_tree() {
  prior_tree="$workdir/prior-release"
  if ! git -C "$repo_root" rev-parse -q --verify "refs/tags/$prior_version^{commit}" >/dev/null; then
    git -C "$repo_root" fetch --quiet --depth=1 origin tag "$prior_version" >/dev/null 2>&1 ||
      fail "exact-image-prior-version: tag $prior_version is not in this clone and could not be fetched from origin"
  fi
  rm -rf -- "$prior_tree"
  mkdir -p -- "$prior_tree"
  git -C "$repo_root" archive "$prior_version" scripts | tar -xf - -C "$prior_tree" ||
    fail "exact-image-prior-version: could not take scripts/ out of tag $prior_version"
  [[ -f "$prior_tree/scripts/install.sh" ]] ||
    fail "exact-image-prior-version: tag $prior_version carries no scripts/install.sh"
}

# cosign hidden (see above); curl limited to this release's assets.
write_prior_shim() {
  prior_shim="$workdir/prior-shim"
  mkdir -p -- "$prior_shim"
  printf '#!/bin/sh\nexit 127\n' > "$prior_shim/cosign"
  cat > "$prior_shim/curl" <<SHIM
#!/usr/bin/env bash
# Passes the prior release's own assets to the real curl and fails every
# other URL the way an unresolvable host does (exit 6), so a network
# dependency the journey does not know about surfaces as a failure.
set -Eeuo pipefail
allowed='$(prior_asset_base)/'
for arg in "\$@"; do
  case "\$arg" in
    http://*|https://*)
      [[ "\$arg" == "\$allowed"* ]] || {
        printf 'curl: (6) repair-journeys shim: %s is not an asset of the prior release\\n' "\$arg" >&2
        exit 6
      } ;;
  esac
done
exec '$real_curl' "\$@"
SHIM
  chmod 755 -- "$prior_shim/cosign" "$prior_shim/curl"
}

install_prior_deployment() {
  local label owner
  local -a registry_env=(-u ORBIT_REGISTRY)
  [[ -z "${CI_IMAGE_CACHE_GHCR:-}" ]] || registry_env=(ORBIT_REGISTRY="$CI_IMAGE_CACHE_GHCR")
  prior_repository="${CI_IMAGE_CACHE_GHCR:-ghcr.io}/tomlawesome/orbit"

  # What the tag resolves to, asked of the registry by this harness rather
  # than read back from the installer: the pin the install makes is checked
  # against it below. `grep -m1`, not `| head -n1` (#809).
  note "resolving $prior_repository:$prior_version to a digest"
  docker pull --quiet "$prior_repository:$prior_version" >/dev/null ||
    fail "exact-image-prior-version: could not pull $prior_repository:$prior_version"
  prior_digest="$(
    docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$prior_repository:$prior_version" |
      grep -m1 -F "$prior_repository@"
  )" || true
  prior_digest="${prior_digest#*@}"
  [[ "$prior_digest" =~ $ORBIT_DIGEST_PATTERN ]] ||
    fail "exact-image-prior-version: could not read the digest $prior_repository:$prior_version resolved to"
  label="$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.version"}}' "$prior_repository:$prior_version")"
  [[ "$label" == "$prior_version" ]] ||
    fail "exact-image-prior-version: the image at tag $prior_version says it is '${label:-nothing}'"

  fetch_prior_tree
  write_prior_shim
  # The same pre-provisioned input the shared deployment gets, so the release
  # is the only thing that differs from every journey above. It leaves
  # ORBIT_AUTH_OIDC unset, so neither installer checks OIDC discovery (the
  # install orchestrator, unchanged since the prior release, verifies the
  # provider only when it is "true"), and it selects no Compose profile, so
  # the optional services -- orbit-ollama among them, whose fixed name another
  # stack on this machine may hold -- are never started.
  make_target

  note "installing $prior_version with its own installer"
  (cd "$target" && env -u ORBIT_RELEASE_MANIFEST -u ORBIT_REPOSITORY -u ORBIT_INSTALL_TEST_MANIFEST_BASE_URL "${registry_env[@]}" \
      PATH="$prior_shim:$PATH" COMPOSE_PROJECT_NAME="$project" ORBIT_CHANNEL="$prior_version" \
      bash "$prior_tree/scripts/install.sh" --plain --install </dev/null) > "$workdir/prior-install.log" 2>&1 ||
    { tail -n 30 "$workdir/prior-install.log" >&2; fail "exact-image-prior-version: the $prior_version install.sh failed"; }

  # The same isolation proof install_deployment makes.
  owner="$(docker inspect orbit-postgres --format '{{index .Config.Labels "com.docker.compose.project"}}' 2>/dev/null || true)"
  [[ "$owner" == "$project" ]] ||
    fail "exact-image-prior-version: the stack is not owned by $project (got '${owner:-none}'); refusing to continue"

  apply_ci_healthcheck_override
}

# The deployment is still the prior release, pinned to the immutable digest
# its tag resolved to: in .env-orbit, in the container's own configuration,
# and as the very image the tag pulled. Checked after install and again after
# every mutation, since a repair or a restore that moved the deployment onto
# another image would quietly stop proving anything about the prior release.
assert_prior_pin() {
  local context="$1" want env_image running running_id tag_id applied
  want="$prior_repository@$prior_digest"
  env_image="$(sed -n 's/^ORBIT_IMAGE=//p' "$target/.env-orbit" | tail -n 1)"
  [[ "$env_image" == "$want" ]] ||
    fail "exact-image-prior-version: $context: ORBIT_IMAGE is '${env_image:-unset}', expected $want"
  running="$(docker inspect orbit --format '{{.Config.Image}}' 2>/dev/null || true)"
  [[ "$running" == "$want" ]] ||
    fail "exact-image-prior-version: $context: the app container runs '${running:-nothing}', expected $want"
  running_id="$(docker inspect orbit --format '{{.Image}}' 2>/dev/null || true)"
  tag_id="$(docker image inspect --format '{{.Id}}' "$prior_repository:$prior_version" 2>/dev/null || true)"
  [[ -n "$tag_id" && "$running_id" == "$tag_id" ]] ||
    fail "exact-image-prior-version: $context: the app container's image is not the one tag $prior_version pulled"
  applied="$(sed -n 's/^ORBIT_CONFIG_APPLIED_VERSION=//p' "$target/.env-orbit" | tail -n 1)"
  [[ "$applied" == "$prior_version" ]] ||
    fail "exact-image-prior-version: $context: ORBIT_CONFIG_APPLIED_VERSION is '${applied:-unset}', expected $prior_version"
}

# This checkout's repair.sh, backup.sh and restore.sh over the release's,
# each keeping the mode the install gave its own copy.
place_current_tooling() {
  local script mode
  for script in repair backup restore; do
    mode="$(stat -c '%a' "$target/scripts/$script.sh")" ||
      fail "exact-image-prior-version: the $prior_version deployment has no scripts/$script.sh"
    install -m "$mode" -- "$repo_root/scripts/$script.sh" "$target/scripts/$script.sh" ||
      fail "exact-image-prior-version: could not place the current scripts/$script.sh"
  done
}

journey_exact_image_prior_version() {
  local output status bundle

  note 'tearing the shared deployment down first: one Orbit stack per machine (#536)'
  teardown_shared_stack
  install_prior_deployment
  wait_for_health
  assert_prior_pin 'after install'
  note "$prior_version is healthy, pinned to $prior_repository@$prior_digest"

  # --- criterion 1: current repair.sh diagnoses the prior release clean -----
  place_current_tooling
  status=0
  output="$(repair --check 2>&1)" || status=$?
  [[ "$status" == 0 ]] || { printf '%s\n' "$output" >&2
    fail "exact-image-prior-version: current repair.sh --check on a fresh $prior_version exited $status, expected 0"; }

  # --- criterion 2: a real credential drift, repaired by current repair.sh --
  # The same drift and the same rotation as credential-drift above, on the
  # prior release this time.
  seed_household
  drift_the_credential
  status=0
  output="$(repair --check 2>&1)" || status=$?
  [[ "$status" == 4 ]] || { printf '%s\n' "$output" >&2
    fail "exact-image-prior-version: --check on a drifted $prior_version exited $status, expected 4"; }
  grep -q 'finding class=database-credential-mismatch' <<<"$output" ||
    { printf '%s\n' "$output" >&2
      fail "exact-image-prior-version: --check on a drifted $prior_version did not report database-credential-mismatch"; }

  status=0
  output="$(printf 'rotate\nrepair-journeys-passphrase\nrepair-journeys-passphrase\n' |
    repair --execute --dangerous 2>&1)" || status=$?
  [[ "$status" == 0 ]] || { printf '%s\n' "$output" >&2
    fail "exact-image-prior-version: the dangerous batch on $prior_version exited $status, expected 0"; }
  grep -q 'execute action=rotate-database-credential .*result=done' <<<"$output" ||
    { printf '%s\n' "$output" >&2
      fail "exact-image-prior-version: rotate-database-credential on $prior_version did not report result=done"; }
  grep -q 'dangerous result=complete' <<<"$output" ||
    { printf '%s\n' "$output" >&2
      fail "exact-image-prior-version: the dangerous batch on $prior_version did not complete"; }

  wait_for_health
  status=0
  output="$(repair --check 2>&1)" || status=$?
  [[ "$status" == 0 ]] || { printf '%s\n' "$output" >&2
    fail "exact-image-prior-version: --check after rotation on $prior_version exited $status, expected 0"; }
  [[ "$(household_name)" == 'repair-journeys-household' ]] ||
    fail "exact-image-prior-version: the fixture written before the drift did not survive rotation on $prior_version"
  assert_prior_pin 'after the credential repair'

  # --- criterion 3: current backup.sh and restore.sh round-trip it ----------
  # The fixture row is changed after the backup, so a restore that did
  # nothing cannot pass: only the restored content brings the name back.
  status=0
  output="$(cd "$target" && bash scripts/backup.sh 2>&1 </dev/null)" || status=$?
  [[ "$status" == 0 ]] || { printf '%s\n' "$output" >&2
    fail "exact-image-prior-version: current backup.sh on $prior_version exited $status, expected 0"; }
  bundle="$(sed -n 's/^Orbit backup created: //p' <<<"$output" | tail -n 1)"
  [[ -n "$bundle" && -f "$bundle" ]] || { printf '%s\n' "$output" >&2
    fail "exact-image-prior-version: backup.sh on $prior_version named no bundle"; }
  wait_for_health

  compose exec -T orbit-db sh -c \
    'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --set=ON_ERROR_STOP=1 --command="
      update households set name = '\''changed-after-backup'\'' where id = '\''$1'\'';"' \
    sh "$household_id" </dev/null >/dev/null || fail 'exact-image-prior-version: could not change the fixture after the backup'
  [[ "$(household_name)" == 'changed-after-backup' ]] ||
    fail 'exact-image-prior-version: the fixture change after the backup did not land, so the restore would prove nothing'

  status=0
  output="$(cd "$target" && ORBIT_NONINTERACTIVE_RESTORE=true bash scripts/restore.sh --yes "$bundle" 2>&1 </dev/null)" || status=$?
  [[ "$status" == 0 ]] || { printf '%s\n' "$output" >&2
    fail "exact-image-prior-version: current restore.sh on $prior_version exited $status, expected 0"; }
  [[ ! -e "$target/backups/.orbit-restore/restore.journal" && ! -e "$target/.orbit-restore-pending" ]] ||
    fail "exact-image-prior-version: the restore on $prior_version left its journal behind"
  wait_for_health
  [[ "$(household_name)" == 'repair-journeys-household' ]] ||
    fail "exact-image-prior-version: the restore on $prior_version did not bring back the backed-up fixture row"
  status=0
  output="$(repair --check 2>&1)" || status=$?
  [[ "$status" == 0 ]] || { printf '%s\n' "$output" >&2
    fail "exact-image-prior-version: --check after the restore on $prior_version exited $status, expected 0"; }
  assert_prior_pin 'after the restore'
  result_line exact-image-prior-version pass
}

# --- run ------------------------------------------------------------------

refuse_foreign_stack
# exact-image-prior-version tears the shared deployment down before anything
# else, so asked for alone it does not build, install and drift one first.
if [[ "$only_journey" != exact-image-prior-version ]]; then
  install_deployment
  wait_for_health
  assert_baseline_healthy
  note 'the freshly installed deployment diagnoses healthy'
  seed_household
  note 'seeded fixture data under the original database password'
  drift_the_credential
  note 'the database volume keeps password A; the Orbit side now holds password B'
fi

ran=0
for journey in "${journeys[@]}"; do
  if [[ -n "$only_journey" && "$only_journey" != "$journey" ]]; then continue; fi
  note "journey: $journey"
  "journey_${journey//-/_}"
  ran=$((ran + 1))
done

if [[ -n "$only_journey" && "$ran" == 0 ]]; then
  fail "no such journey: $only_journey (see --list)"
fi

for missing in "${absent[@]}"; do
  result_line "$missing" absent
done
note "journeys run=$ran absent=${#absent[@]}"
