import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { writeEngineDockerShim } from "./engine-docker-shim.mjs";
import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard, processWatchdog } from "./process-budget.mjs";

// Tests here run scripts/repair.sh under bash, some asynchronously; a spawn
// that takes tens of milliseconds quiet takes seconds on a starved core
// (#698). Budget and reasoning: scripts/process-budget.mjs.
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

// This suite runs repair.sh from copied fixtures in temporary directories:
// like configure.sh, repair.sh forces its own cwd to its containing
// checkout (`dirname "$0"/..`), so it must never be pointed at the real
// repository. A fake `docker` executable is placed ahead of the real one on
// PATH (this sandbox has a real Docker CLI installed) for every invocation,
// so no test ever reaches a real daemon, container, volume, or image.

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoDir = join(scriptsDir, "..");
const repairScriptSource = readFileSync(join(scriptsDir, "repair.sh"), "utf8");
const configureScriptSource = readFileSync(join(scriptsDir, "configure.sh"), "utf8");
const installerUiSource = readFileSync(join(scriptsDir, "installer-ui.sh"), "utf8");
const environmentExampleSource = readFileSync(join(repoDir, ".env-orbit.example"), "utf8");

// The engine behind configure.sh --check (#1210) refuses ORBIT_CONFIG_APPLIED_VERSION
// without a matching ORBIT_CONFIG_APPLIED_DIGEST, and the digest must be the
// one ORBIT_IMAGE is pinned to, so every healthy fixture pins a digest image.
const FIXTURE_IMAGE_DIGEST = `sha256:${"d".repeat(64)}`;
const FIXTURE_IMAGE = `ghcr.io/tomlawesome/orbit@${FIXTURE_IMAGE_DIGEST}`;

// The ORBIT_CONFIG_APPLIED_DIGEST line that agrees with `image`, or nothing
// when `image` is not digest-pinned (there is no digest to record).
function appliedDigestLines(image) {
  const match = /@(sha256:[0-9a-f]{64})$/.exec(image);
  return match ? [`ORBIT_CONFIG_APPLIED_DIGEST=${match[1]}`] : [];
}

const scratchDirs = [];

afterEach(() => {
  while (scratchDirs.length > 0) {
    rmSync(scratchDirs.pop(), { recursive: true, force: true });
  }
});

function scratchDir() {
  const dir = mkdtempSync(join(tmpdir(), "orbit-repair-"));
  scratchDirs.push(dir);
  return dir;
}

// A `docker` shim covering every read-only subcommand repair.sh issues:
//   - `docker ps -a` (bare)                             -> connectivity probe
//   - `docker ps -a --filter project ... --format ...`    -> container ownership
//   - `docker ps -a --filter project --filter service=orbit-db --format ...`
//     / `...service=orbit-app...`                         -> per-service discovery
//   - `docker compose --project-name X ... config --quiet` -> interpolation
//   - `docker volume ls --filter ... --format ...`         -> volume retention
//   - `docker exec ... pg_isready ...` / `docker exec -e PGPASSWORD ... psql ...`
//                                                           -> database reachability/auth,
//                                                              plus the issue #528
//                                                              migration-failed backstop
//                                                              SELECT (fingerprinted by the
//                                                              literal orbit_migration_runs
//                                                              table name)
//   - `docker inspect --format '{{.Config.Image}}|...' <id>` -> app image/health/start time
//   - `docker inspect --format '{{.Image}}' <id>`           -> issue #528 running image ID
//   - `docker image inspect --format '{{.Id}}' <ref>`       -> issue #528 locally-present
//                                                              image for the pinned ref
// `unavailable: true` makes every subcommand fail, simulating a missing or
// unreachable Docker without needing to hide the real `docker` binary from
// PATH (which shares a directory with bash/coreutils in this sandbox).
//
// Every invocation's full argv is appended to `argvLogPath` (when provided)
// before dispatch, regardless of outcome, so tests can assert a secret value
// never appears on any `docker` command line even when the scenario is
// deliberately built to make repair.sh's own captured output leaky.
// The real scripts/recovery-crypto.mjs (issue #296 slice 1) — the ORBKEK01
// CLI repair.sh's stage-two checkpoint step shells out to inside a one-off
// orbit-app container. The fake `docker` shim below dispatches a
// `compose ... run ... --entrypoint node orbit-app
// /opt/orbit/scripts/recovery-crypto.mjs <encrypt|decrypt> <path>` straight
// to this REAL script (with the real `node` already on PATH — this suite
// shims `docker` only), remapping the fixed container-internal paths
// repair.sh uses back to host paths, so no real Docker daemon or built
// image is ever required to exercise the actual ORBKEK01 crypto.
const recoveryCryptoScriptPath = join(scriptsDir, "recovery-crypto.mjs");

function dockerShimScript({
  unavailable = false,
  volumes = [],
  // SS1-S4: makes `docker volume ls --filter name=<this value> ...` fail
  // (exit 1) rather than listing anything, simulating a transient
  // docker/daemon hiccup on THIS specific probe even though the initial
  // `docker ps -a` connectivity probe (docker_available) already
  // succeeded. Unset (the default) leaves every `volume ls` call
  // succeeding, exactly as before this option existed.
  volumeLsFailFilter = "",
  containers = [],
  composeFails = false,
  db = { present: true, ready: true, authResult: "ok" },
  // SF2-F9: matches makeFixture()'s own default ORBIT_IMAGE
  // (FIXTURE_IMAGE) so an ordinary test sees pinned_image ==
  // actual_image and never trips stale-container by accident now that
  // repair.sh recognizes the installer-local tag form as well as a
  // digest. A test that wants a mismatch already overrides this (and/or
  // calls writeDigestPinnedEnv) explicitly — see e.g. the restart-services
  // and image-identity-mismatch tests below.
  app = { present: true, image: FIXTURE_IMAGE, health: "healthy" },
  argvLogPath = "",
  // --execute's restart-services support: `restartFails` makes every
  // `docker restart` invocation fail (exit 1); `healthMarkerPath`, when
  // set, makes a successful `docker restart` write a marker file, and
  // makes subsequent `docker inspect` report `healthy` once that marker
  // exists — this is what lets a test prove the post-execution
  // re-diagnosis honestly reflects a real restart rather than a canned
  // answer.
  restartFails = false,
  healthMarkerPath = "",
  // `restartLogPath`, when set, appends the container id of every successful
  // `docker restart` to that file, one per line, in call order. A rotation
  // must refresh the database container's view of the secret file as well as
  // the application's (#629), and "which containers were restarted, in what
  // order" is the only way to assert that without real containers.
  restartLogPath = "",
  // #632: the credential under test now comes from the APPLICATION container,
  // piped into psql in the database container, because that is the credential
  // the running application actually presents. The shim therefore models three
  // separate values, which is what lets a test reproduce the two mounts and
  // the catalogue disagreeing without real containers:
  //   appSecret  - what `cat $POSTGRES_PASSWORD_FILE` yields in the app container
  //   catalogue  - what the database will actually accept; when set, the psql
  //                branch decides ok/mismatch by comparing the two rather than
  //                by the canned `db.authResult`
  // appSecretReadable=false models an app container that cannot say which file
  // holds its password, which repair must treat as "cannot classify".
  appSecret = "credential-in-use",
  appSecretReadable = true,
  catalogue = "",
  // --execute --dangerous's rotate-database-credential support:
  // `alterRoleFails` makes every script-mode `psql -f -` exec'd for the
  // rotate-credential step fail (exit 1), simulating that step itself
  // failing after a successful checkpoint. `recoveryCryptoFails` makes
  // every `compose run ... recovery-crypto.mjs ...` invocation fail
  // outright (exit 1) BEFORE dispatching to the real script, simulating a
  // Docker/compose-level failure distinct from a crypto-level one (e.g. a
  // bad passphrase, which the real script itself already reports via its
  // own nonzero exit — no separate flag needed for that case).
  alterRoleFails = false,
  recoveryCryptoFails = false,
  // When set, a successful rotate-credential exec touches this marker
  // file, and the psql-auth branch reports `ok` (regardless of
  // `db.authResult`) once the marker exists — mirroring `healthMarkerPath`
  // above, this is what lets a test prove the post-execution re-diagnosis
  // honestly reflects a real rotation rather than a canned answer.
  dbAuthMarkerPath = "",
  // The rotate-credential step delivers its SQL (including the fresh
  // credential) over `psql -f -`'s STDIN, never argv (see the coordinator
  // review this fixes: the SQL must never appear in `docker`/`psql` argv,
  // observable via /proc). When set, the shim's `-f -` branch captures
  // exactly what it received on its own stdin into this path, so a test can
  // assert the rotation SQL genuinely arrived via stdin (not argv, and not
  // simply absent because the call never happened).
  execStdinLogPath = "",
  // When set, the shim's `exec)` branch appends its full argument list (one
  // invocation per line) to this path — lets a test assert exactly which
  // host the authenticated database probe dialed (e.g. the compose service
  // name `orbit-db`, never a loopback literal — see #610) without having to
  // pick the exec call out of every other `docker` invocation logged to
  // `argvLogPath`.
  execArgvLogPath = "",
  // issue #528 migration-failed backstop support: the single fixed-literal
  // `SELECT "outcome", "reason" FROM "drizzle"."orbit_migration_runs" ...`
  // repair.sh issues over the already-authenticated probe path, fingerprinted
  // by the literal table name (never by full SQL text matching — that would
  // defeat the point of testing byte-for-byte literal issuance). Default
  // (`migrationRun: undefined`, `migrationRunRaw: undefined`) simulates the
  // bookkeeping table not existing yet (a real `psql` ERROR on stderr, exit
  // 1) so every test that doesn't opt in stays a no-finding skip.
  // `migrationRun: { outcome, reason }` returns a clean
  // `-t -A -F'|'` row: `${outcome}|${reason}`, exit 0. `migrationRunRaw`
  // overrides with an arbitrary raw byte sequence (for hostile/garbage-output
  // tests) instead of the outcome/reason shape, still exit 0.
  migrationRun = undefined,
  migrationRunRaw = undefined,
  // issue #528 image-identity-mismatch support. `imageInspect: { present,
  // id }` controls `docker image inspect --format '{{.Id}}' <pinned-ref>`:
  // present=false (the default) makes it fail, exactly like a pinned image
  // never pulled locally, so every test that doesn't opt in leaves Step 13 a
  // no-finding skip. `appImageId` controls `docker inspect --format
  // '{{.Image}}' <container>` — the RUNNING container's actual image ID,
  // deliberately independent from `app.image` (the Config.Image reference
  // string Step 12's stale-container check reads).
  imageInspect = { present: false, id: "" },
  appImageId = "sha256:" + "9".repeat(64),
  // #822: the app_secret_readable retry loop (repair.sh ~2485) probes
  // `docker inspect --format '{{.State.Status}}'` between failed readability
  // checks, and gives up immediately unless it sees "running" or
  // "restarting". `appState` sets what that probe answers, so a test can
  // reproduce a container that is momentarily "exited" mid-crash-loop under
  // `restart: unless-stopped` (docker-compose.yml) — a state that WILL come
  // back on its own, unlike a container with no restart policy.
  appState = "running",
  // Gates the readability check (`[ -r "$POSTGRES_PASSWORD_FILE" ]`, the
  // un-suffixed POSTGRES_PASSWORD_FILE branch below, distinct from the
  // `exec cat` content read) so it fails for the first
  // `appSecretDelayAttempts - 1` calls and only then succeeds — modelling a
  // container whose secret becomes readable after a few crash/restart
  // cycles rather than on the very first probe. Requires
  // `appSecretDelayCounterPath` (a scratch file this shim uses to persist
  // the attempt count across separate `docker exec` invocations, each its
  // own process). 0 (default) leaves the existing immediate
  // `appSecretReadable` behaviour untouched.
  appSecretDelayAttempts = 0,
  appSecretDelayCounterPath = "",
  // #1089: the same crash-loop, one step later. The readability check above
  // and the `exec cat` READ of the secret are two separate `docker exec`
  // calls, so a container that holds still for the first can be back in
  // `restarting` for the second — and `docker exec` into a restarting
  // container prints "Container ... is restarting, wait until the container
  // is running" on stderr and exits 1 with nothing on stdout (measured
  // against docker-ce 29.7.2). `appReaderFailAttempts` makes the reader
  // branch answer that way for the first `appReaderFailAttempts - 1` calls
  // and succeed on that call — set it beyond what the budget can reach to
  // model a container that never lets the read land at all. Requires
  // `appReaderFailCounterPath` (scratch file, same reason as
  // `appSecretDelayCounterPath`: each exec is its own process).
  appReaderFailAttempts = 0,
  appReaderFailCounterPath = "",
  // #1210: configure.sh (which repair.sh runs for --check/--check-rollback) is
  // a thin shell over `docker image inspect <image>`, `docker pull`,
  // `docker info` and `docker run ... /opt/orbit/cli/orbit.js ...`. When set,
  // those are handed to this engine shim (see writeEngineDockerShim), which
  // runs this checkout's orbit CLI. The `image inspect --format` probe
  // repair.sh itself issues (Step 13) stays with this shim's own branch.
  engineDockerPath = "",
  // #1576 step 3 (folder-moved / recreate-services). `workingDirLabelsPath`
  // names a file holding one `com.docker.compose.project.working_dir` label
  // value per line (a container each, raw bytes, so a test can plant a
  // malformed or control-character label); the `docker ps -a --filter
  // label=com.docker.compose.project=... --format ...` call whose format
  // mentions working_dir renders its format once per line. `workingDirHookPath`
  // is a bash script run once, just before the SECOND such answer (the
  // execution-time re-read; diagnosis reads first), so a test can change the world between diagnosis and
  // execution. `composeUpLogPath` records `cwd=<PWD>` of each `compose up`;
  // a successful `up` rewrites the labels file to that cwd, as a real
  // recreate would. `composeUpFails` makes `compose up` exit 1.
  workingDirLabelsPath = "",
  workingDirHookPath = "",
  // #1834: when set, the FIRST successful `docker restart` runs `bash` on this
  // path, so a test can act mid-run, after the rotation's checkpoint step
  // (e.g. simulate a second repair run creating its own checkpoint).
  restartHookPath = "",
  composeUpLogPath = "",
  composeUpFails = false,
} = {}) {
  if (unavailable) {
    // #1210: configure.sh --check now runs through docker too, so the engine
    // calls stay answerable (repair.sh would otherwise report the missing
    // daemon as a configuration finding, not docker-unavailable).
    return engineDockerPath
      ? [
          "#!/usr/bin/env bash",
          'case "${1:-}" in',
          `  run|info|pull) exec '${engineDockerPath}' "$@" ;;`,
          `  image) [[ "\${2:-}" == "inspect" ]] && exec '${engineDockerPath}' "$@" ;;`,
          "esac",
          "exit 1",
          "",
        ].join("\n")
      : "#!/usr/bin/env bash\nexit 1\n";
  }
  const volumeLines = volumes.map((name) => `    printf '%s\\n' '${name}'`).join("\n");
  const containerLines = containers
    .map(({ id, service }) => `      printf '%s\\n' '${id}|${service}'`)
    .join("\n");
  const dbId = db && db.present !== false ? (db.id ?? "1111aaaa2222") : "";
  const appId = app && app.present !== false ? (app.id ?? "3333bbbb4444") : "";
  const dbReadyExit = db && db.ready === false ? 1 : 0;
  const authResult = (db && db.authResult) || "ok";
  const appImage = (app && app.image) || "";
  const appHealth = app && app.health !== undefined ? app.health : "healthy";
  // The app's own operational log, so a refusal to start over the database can
  // be told apart from a generic unhealthy container (#437). This is what the
  // CURRENT run of the container wrote.
  const appLog = (app && app.log) || "";
  // issue #778: what an EARLIER run of the same container wrote. `docker logs`
  // replays every run of a container, not only the current one, so these lines
  // are visible to an unbounded read and hidden from one bounded by
  // `--since <StartedAt>`. Empty by default, so a test that does not opt in
  // sees exactly what it did before.
  const appPriorLog = (app && app.priorLog) || "";
  // issue #778: the container's current start time, the lower bound Step 12
  // reads off its own inspect. A real timestamp by default rather than an
  // empty string, so the default shim exercises the bounded read the way a
  // real docker does.
  const appStartedAt = (app && app.startedAt) || "2026-01-01T00:00:00.000000000Z";
  const alterRoleExit = alterRoleFails ? 1 : 0;
  const migrationRunHasData = migrationRunRaw !== undefined || migrationRun;
  const migrationRunExit = migrationRunHasData ? 0 : 1;
  const migrationRunLine =
    migrationRunRaw !== undefined
      ? `printf '%s' '${migrationRunRaw}'`
      : migrationRun
        ? `printf '%s|%s\\n' '${migrationRun.outcome ?? ""}' '${migrationRun.reason ?? ""}'`
        : `printf 'ERROR:  relation \"drizzle.orbit_migration_runs\" does not exist\\n' >&2`;
  const imageInspectPresent = Boolean(imageInspect && imageInspect.present === true);
  // Defaults to appImageId (not a separate literal) so a "match" scenario
  // needs only `imageInspect: { present: true }`, and a "mismatch" scenario
  // only needs to override this one field.
  const imageInspectId = (imageInspect && imageInspect.id) || appImageId;
  const logLine = argvLogPath
    ? `printf '%s\\n' "$*" >> '${argvLogPath}' 2>/dev/null || true`
    : "true";
  const appHealthExpr = healthMarkerPath
    ? `if [[ -e '${healthMarkerPath}' ]]; then printf 'healthy'; else printf '%s' '${appHealth}'; fi`
    : `printf '%s' '${appHealth}'`;
  const composeRunLines = [
    // "run" can appear at any position after --project-name/--env-file, so
    // this scans the whole argv rather than checking a fixed index.
    "    is_run=0",
    '    for a in "$@"; do [[ "$a" == "run" ]] && is_run=1; done',
    '    if [[ "$is_run" == 1 ]]; then',
    '      args=("$@")',
    "      idx=0",
    "      recovery_op=''",
    "      recovery_path=''",
    "      volume_src=''",
    "      volume_dst=''",
    '      while [[ "$idx" -lt "${#args[@]}" ]]; do',
    '        a="${args[$idx]}"',
    '        case "$a" in',
    "          --volume)",
    "            idx=$((idx + 1))",
    '            vol="${args[$idx]:-}"',
    '            volume_src="${vol%%:*}"',
    '            rest="${vol#*:}"',
    '            volume_dst="${rest%%:*}"',
    "            ;;",
    "          encrypt|decrypt)",
    '            recovery_op="$a"',
    "            idx=$((idx + 1))",
    '            recovery_path="${args[$idx]:-}"',
    "            ;;",
    "        esac",
    "        idx=$((idx + 1))",
    "      done",
    '      if [[ -n "$recovery_op" ]]; then',
    recoveryCryptoFails ? "        exit 1" : "        true",
    '        real_path="$recovery_path"',
    '        if [[ -n "$volume_src" && "$recovery_path" == "$volume_dst" ]]; then',
    '          real_path="$volume_src"',
    '        elif [[ "$recovery_path" == "/run/secrets/orbit-postgres-password" ]]; then',
    '          real_path=".orbit-secrets/postgres-password"',
    "        fi",
    `        exec node '${recoveryCryptoScriptPath}' "$recovery_op" "$real_path"`,
    "      fi",
    "    fi",
  ].join("\n");
  return [
    "#!/usr/bin/env bash",
    "set -Eeuo pipefail",
    logLine,
    engineDockerPath
      ? [
          'if [[ "${1:-}" == "run" || "${1:-}" == "info" || "${1:-}" == "pull" ]]; then',
          `  exec '${engineDockerPath}' "$@"`,
          "fi",
          'if [[ "${1:-}" == "image" && "${2:-}" == "inspect" ]]; then',
          "  engine_inspect_format=0",
          '  for a in "$@"; do [[ "$a" == "--format" || "$a" == "-f" ]] && engine_inspect_format=1; done',
          `  if [[ "$engine_inspect_format" == 0 ]]; then exec '${engineDockerPath}' "$@"; fi`,
          "fi",
        ].join("\n")
      : "true",
    'case "${1:-}" in',
    "  ps)",
    // Real `docker ps` refuses a flag it does not know, with exit 125 (see
    // the `exec)` branch's comment for why this shim is deliberately
    // strict: a fake that accepts anything real Docker rejects lets the
    // caller's argv drift away from reality unnoticed).
    "    ps_args=(\"${@:2}\")",
    "    ps_idx=0",
    '    while (( ps_idx < ${#ps_args[@]} )); do',
    '      ps_arg="${ps_args[ps_idx]}"',
    '      case "$ps_arg" in',
    "        -a|--all|-l|--latest|--no-trunc|-q|--quiet|-s|--size) ps_idx=$((ps_idx + 1)) ;;",
    "        -f|--filter|--format|-n|--last) ps_idx=$((ps_idx + 2)) ;;",
    '        *) printf "unknown flag: %s\\n" "$ps_arg" >&2; exit 125 ;;',
    "      esac",
    "    done",
    "    filter_count=0",
    '    for a in "$@"; do [[ "$a" == "--filter" ]] && filter_count=$((filter_count + 1)); done',
    '    joined="$*"',
    '    if [[ "$filter_count" -ge 2 && "$joined" == *"service=orbit-db"* ]]; then',
    `      ${dbId ? `printf '%s\\n' '${dbId}'` : "true"}`,
    "      exit 0",
    "    fi",
    '    if [[ "$filter_count" -ge 2 && "$joined" == *"service=orbit-app"* ]]; then',
    `      ${appId ? `printf '%s\\n' '${appId}'` : "true"}`,
    "      exit 0",
    "    fi",
    workingDirLabelsPath
      ? [
          '    if [[ "$joined" == *project.working_dir* ]]; then',
          "      wd_format=''",
          '      for (( wi = 1; wi < $#; wi++ )); do',
          '        if [[ "${!wi}" == --format ]]; then wj=$((wi + 1)); wd_format="${!wj}"; fi',
          "      done",
          workingDirHookPath
            ? `      printf x >> '${workingDirHookPath}.reads'; if [[ "$(wc -c < '${workingDirHookPath}.reads')" -eq 2 ]]; then bash '${workingDirHookPath}' || true; fi`
            : "      true",
          `      if [[ -f '${workingDirLabelsPath}' ]]; then`,
          "        while IFS= read -r wd_value || [[ -n \"$wd_value\" ]]; do",
          '          wd_out="${wd_format//\\{\\{.ID\\}\\}/aaaabbbbcccc}"',
          '          while [[ "$wd_out" =~ \\{\\{[^}]*working_dir[^}]*\\}\\} ]]; do wd_out="${wd_out/"${BASH_REMATCH[0]}"/"$wd_value"}"; done',
          '          while [[ "$wd_out" =~ \\{\\{[^}]*service[^}]*\\}\\} ]]; do wd_out="${wd_out/"${BASH_REMATCH[0]}"/orbit-app}"; done',
          "          printf '%s\\n' \"$wd_out\"",
          `        done < '${workingDirLabelsPath}'`,
          "      fi",
          "      exit 0",
          "    fi",
        ].join("\n")
      : "    true",
    '    if [[ "$filter_count" -ge 1 ]]; then',
    containerLines || "      true",
    "    fi",
    "    exit 0",
    "    ;;",
    "  compose)",
    // Real `docker compose` refuses an unknown flag or an unrecognised
    // subcommand with exit 1 (the compose plugin, unlike plain `docker`,
    // never uses 125 for this). repair.sh issues exactly two shapes:
    // `compose --project-name X --env-file Y config --quiet` and
    // `compose --project-name X --env-file Y run --rm --no-deps -T
    // [--volume V] --entrypoint node orbit-app <script> <args...>` — this
    // allowlists only those two subcommands and their flags, then stops
    // validating at the first positional token (the service name / command
    // for `run`), exactly like the `exec)` branch's flag parser above.
    "    compose_args=(\"${@:2}\")",
    '    if (( ${#compose_args[@]} == 0 )); then',
    "      exit 0",
    "    fi",
    "    compose_idx=0",
    "    compose_subcommand=''",
    '    while (( compose_idx < ${#compose_args[@]} )); do',
    '      compose_arg="${compose_args[compose_idx]}"',
    '      case "$compose_arg" in',
    "        --project-name|-p|--env-file) compose_idx=$((compose_idx + 2)) ;;",
    '        --*) printf "unknown flag: %s\\n" "$compose_arg" >&2; exit 1 ;;',
    '        *) compose_subcommand="$compose_arg"; compose_idx=$((compose_idx + 1)); break ;;',
    "      esac",
    "    done",
    '    case "$compose_subcommand" in',
    "      config)",
    '        while (( compose_idx < ${#compose_args[@]} )); do',
    '          compose_arg="${compose_args[compose_idx]}"',
    '          case "$compose_arg" in',
    "            -q|--quiet) compose_idx=$((compose_idx + 1)) ;;",
    '            *) printf "unknown flag: %s\\n" "$compose_arg" >&2; exit 1 ;;',
    "          esac",
    "        done",
    "        ;;",
    "      run)",
    '        while (( compose_idx < ${#compose_args[@]} )); do',
    '          compose_arg="${compose_args[compose_idx]}"',
    '          case "$compose_arg" in',
    "            --rm|--no-deps|-T|--no-tty) compose_idx=$((compose_idx + 1)) ;;",
    "            --entrypoint|--volume|-v) compose_idx=$((compose_idx + 2)) ;;",
    '            --*) printf "unknown flag: %s\\n" "$compose_arg" >&2; exit 1 ;;',
    "            *) break ;;",
    "          esac",
    "        done",
    "        ;;",
    "      up)",
    '        while (( compose_idx < ${#compose_args[@]} )); do',
    '          compose_arg="${compose_args[compose_idx]}"',
    '          case "$compose_arg" in',
    "            -d|--detach|--no-build|--force-recreate) compose_idx=$((compose_idx + 1)) ;;",
    '            *) printf "unknown flag: %s\\n" "$compose_arg" >&2; exit 1 ;;',
    "          esac",
    "        done",
    composeUpLogPath ? `        printf 'cwd=%s\\n' "$PWD" >> '${composeUpLogPath}'` : "        true",
    composeUpFails ? "        exit 1" : "        true",
    workingDirLabelsPath ? `        printf '%s\\n' "$PWD" > '${workingDirLabelsPath}'` : "        true",
    "        exit 0",
    "        ;;",
    "      *)",
    '        printf "unknown docker command: \\"compose %s\\"\\n" "$compose_subcommand" >&2',
    "        exit 1",
    "        ;;",
    "    esac",
    composeRunLines,
    composeFails ? "    exit 1" : "    exit 0",
    "    ;;",
    "  volume)",
    '    if [[ "${2:-}" == "ls" ]]; then',
    // Real `docker volume ls` refuses an unknown flag with exit 125, same
    // rationale as `ps)` above.
    "      volume_args=(\"${@:3}\")",
    "      volume_idx=0",
    "      volume_filter=''",
    '      while (( volume_idx < ${#volume_args[@]} )); do',
    '        volume_arg="${volume_args[volume_idx]}"',
    '        case "$volume_arg" in',
    "          -q|--quiet) volume_idx=$((volume_idx + 1)) ;;",
    "          -f|--filter)",
    "            volume_idx=$((volume_idx + 1))",
    '            volume_filter="${volume_args[volume_idx]:-}"',
    "            volume_idx=$((volume_idx + 1))",
    "            ;;",
    "          --format) volume_idx=$((volume_idx + 2)) ;;",
    '          *) printf "unknown flag: %s\\n" "$volume_arg" >&2; exit 125 ;;',
    "        esac",
    "      done",
    volumeLsFailFilter
      ? `      if [[ "$volume_filter" == 'name=${volumeLsFailFilter}' ]]; then exit 1; fi`
      : "      true",
    volumeLines || "      true",
    "      exit 0",
    "    fi",
    "    exit 1",
    "    ;;",
    "  exec)",
    execArgvLogPath ? `    printf '%s\\n' "$*" >> '${execArgvLogPath}' 2>/dev/null || true` : "    true",
    // Real `docker exec` refuses a flag it does not know, with exit 125 and
    // this message. The shim used to accept anything, so `docker exec -T` --
    // a `docker compose exec` flag that plain `docker exec` has never had --
    // passed every test here and failed on every real deployment (#607). A
    // fake producer that is more permissive than the real one cannot catch
    // the code drifting away from it, so this branch is deliberately strict.
    '    exec_args=("${@:2}")',
    "    exec_idx=0",
    '    while (( exec_idx < ${#exec_args[@]} )); do',
    '      exec_arg="${exec_args[exec_idx]}"',
    '      case "$exec_arg" in',
    "        --env|--user|--workdir|--env-file|--detach-keys) exec_idx=$((exec_idx + 2)) ;;",
    "        --detach|--interactive|--tty|--privileged) exec_idx=$((exec_idx + 1)) ;;",
    '        --*) printf "unknown flag: %s\\n" "$exec_arg" >&2; exit 125 ;;',
    "        -e|-u|-w) exec_idx=$((exec_idx + 2)) ;;",
    "        -*)",
    '          exec_rest="${exec_arg#-}"',
    '          for (( exec_c = 0; exec_c < ${#exec_rest}; exec_c++ )); do',
    '            case "${exec_rest:exec_c:1}" in',
    "              d|i|t) ;;",
    '              *) printf "unknown shorthand flag: \x27%s\x27 in -%s\\n" "${exec_rest:exec_c:1}" "${exec_rest:exec_c:1}" >&2; exit 125 ;;',
    "            esac",
    "          done",
    "          exec_idx=$((exec_idx + 1))",
    "          ;;",
    "        *) break ;;",
    "      esac",
    "    done",
    '    joined="$*"',
    // #632: repair first asks the app container whether it can name its own
    // secret file, then reads it. Two calls, distinguished by the `exec cat`
    // the reader carries and the precondition does not.
    '    if [[ "$joined" == *"POSTGRES_PASSWORD_FILE"* && "$joined" == *"exec cat"* ]]; then',
    appReaderFailAttempts > 0
      ? [
          `      reader_attempt=0`,
          `      [[ -f '${appReaderFailCounterPath}' ]] && reader_attempt="$(cat '${appReaderFailCounterPath}')"`,
          `      reader_attempt=$((reader_attempt + 1))`,
          `      printf '%s' "$reader_attempt" > '${appReaderFailCounterPath}'`,
          `      if (( reader_attempt < ${appReaderFailAttempts} )); then`,
          `        printf 'Error response from daemon: Container %s is restarting, wait until the container is running\\n' '${appId}' >&2`,
          `        exit 1`,
          `      fi`,
        ].join("\n")
      : "      true",
    appSecretReadable ? `      printf '%s\\n' '${appSecret}'` : "      exit 97",
    appSecretReadable ? "      exit 0" : "",
    "    fi",
    '    if [[ "$joined" == *"POSTGRES_PASSWORD_FILE"* ]]; then',
    appSecretDelayAttempts > 0
      ? [
          `      attempt_so_far=0`,
          `      [[ -f '${appSecretDelayCounterPath}' ]] && attempt_so_far="$(cat '${appSecretDelayCounterPath}')"`,
          `      attempt_so_far=$((attempt_so_far + 1))`,
          `      printf '%s' "$attempt_so_far" > '${appSecretDelayCounterPath}'`,
          `      if (( attempt_so_far < ${appSecretDelayAttempts} )); then exit 1; else exit 0; fi`,
        ].join("\n")
      : appSecretReadable ? "      exit 0" : "      exit 1",
    "    fi",
    '    if [[ "$joined" == *"pg_isready"* ]]; then',
    `      exit ${dbReadyExit}`,
    "    fi",
    // The rotate-credential step's script-mode invocation
    // (`psql -v ON_ERROR_STOP=1 ... -f -`) is fingerprinted by the literal
    // trailing " -f -" token, never by SQL text (there is none in argv —
    // that is exactly the property under test). This exec call is the ONLY
    // one repair.sh ever pipes real stdin content into, so reading it here
    // is safe: the other exec branches below never touch stdin, and so
    // never race with repair.sh's own prompt reads on its primary stdin.
    '    if [[ "$joined" == *" -f -"* ]]; then',
    execStdinLogPath ? `      cat > '${execStdinLogPath}'` : "      cat > /dev/null",
    alterRoleExit === 0 && dbAuthMarkerPath ? `      : > '${dbAuthMarkerPath}'` : "      true",
    `      exit ${alterRoleExit}`,
    "    fi",
    // issue #528 migration-failed backstop: fingerprinted by the literal
    // table name, checked BEFORE the generic *psql* branch below (which
    // would otherwise also match this call and answer with the unrelated
    // SELECT-1 authResult instead).
    '    if [[ "$joined" == *"orbit_migration_runs"* ]]; then',
    // The credential arrives on stdin now (#632); consume it so the writer
    // never takes a SIGPIPE.
    '      probe_password="$(cat)"; : "$probe_password"',
    `      ${migrationRunLine}`,
    `      exit ${migrationRunExit}`,
    "    fi",
    // issue #610: the official Postgres image's pg_hba.conf trusts loopback
    // unconditionally (`host all all 127.0.0.1/32 trust`), so a probe that
    // dials 127.0.0.1/::1/localhost would be accepted no matter what
    // password it supplied — `database-credential-mismatch` could never
    // fire on a real deployment. This mirrors that trust rule here so a
    // repair.sh regression back to dialing loopback (instead of the
    // compose service name) makes every credential-mismatch fixture below
    // report healthy, and those tests fail (#610).
    '    if [[ "$joined" == *"127.0.0.1"* || "$joined" == *"::1"* || "$joined" == *"localhost"* ]]; then',
    "      exit 0",
    "    fi",
    '    if [[ "$joined" == *"psql"* ]]; then',
    '      probe_password="$(cat)"',
    // repair.sh's own $authenticated_probe runs `PGPASSWORD="$(cat)"` and
    // exits $PROBE_NO_SECRET_STATUS when nothing arrived, so the shim must
    // too: a reader whose `docker exec` failed sends no bytes, and a shim
    // that answered "mismatch" to an empty password would hide exactly the
    // path #1089 turned out to run down.
    '      if [[ -z "$probe_password" ]]; then exit 97; fi',
    dbAuthMarkerPath
      ? `      effective_auth_result="${authResult}"; [[ -e '${dbAuthMarkerPath}' ]] && effective_auth_result=ok`
      : `      effective_auth_result="${authResult}"`,
    // When a catalogue value is supplied the outcome is decided by comparing
    // the credential that actually arrived against what the database would
    // accept — the only way to reproduce #629/#632, where the wrong copy of
    // the password was tested and the canned answer could not tell.
    catalogue
      ? `      if [[ "$probe_password" == '${catalogue}' ]]; then effective_auth_result=ok; else effective_auth_result=mismatch; fi`
      : "      true",
    '      case "$effective_auth_result" in',
    "        ok) exit 0 ;;",
    "        mismatch)",
    // Deliberately echoes the (env-forwarded) PGPASSWORD value into stderr,
    // as a hostile/leaky client might, so tests can prove repair.sh never
    // re-emits captured subprocess output even in the worst case.
    "          printf 'psql: error: connection to server at \"127.0.0.1\", port 5432 failed: FATAL:  password authentication failed for user \"orbit\" (shim-saw-password=%s)\\n' \"${probe_password:-}\" >&2",
    "          exit 2",
    "          ;;",
    "        *)",
    "          printf 'psql: error: connection to server at \"127.0.0.1\", port 5432 failed: could not translate host name\\n' >&2",
    "          exit 1",
    "          ;;",
    "      esac",
    "    fi",
    "    exit 1",
    "    ;;",
    "  logs)",
    // Real `docker logs` refuses an unknown flag with exit 125, and refuses
    // a call naming no container with exit 1 ("requires 1 argument").
    "    logs_args=(\"${@:2}\")",
    "    logs_idx=0",
    "    logs_target=''",
    "    logs_since=''",
    '    while (( logs_idx < ${#logs_args[@]} )); do',
    '      logs_arg="${logs_args[logs_idx]}"',
    '      case "$logs_arg" in',
    "        --details|-f|--follow|-t|--timestamps) logs_idx=$((logs_idx + 1)) ;;",
    // issue #778: --since is the lower bound on the window, so unlike the
    // other two-argument flags its value is kept, not just stepped over.
    "        --since)",
    "          logs_idx=$((logs_idx + 1))",
    '          logs_since="${logs_args[logs_idx]:-}"',
    "          logs_idx=$((logs_idx + 1))",
    "          ;;",
    "        -n|--tail|--until) logs_idx=$((logs_idx + 2)) ;;",
    '        --*) printf "unknown flag: %s\\n" "$logs_arg" >&2; exit 125 ;;',
    '        *) logs_target="$logs_arg"; logs_idx=$((logs_idx + 1)) ;;',
    "      esac",
    "    done",
    '    if [[ -z "$logs_target" ]]; then',
    "      printf 'docker: '\"'\"'docker logs'\"'\"' requires 1 argument\\n' >&2",
    "      exit 1",
    "    fi",
    // The app's own operational log, so a refusal to start over the database
    // can be told apart from a generic unhealthy container (#437). An earlier
    // run's output is replayed only to a reader that set no lower bound,
    // exactly as a real `docker logs` does (#778).
    ...(appPriorLog
      ? [
          '    if [[ -z "$logs_since" ]]; then',
          `      printf '%s\\n' '${appPriorLog}'`,
          "    fi",
        ]
      : []),
    `    printf '%s\\n' '${appLog}'`,
    "    exit 0",
    "    ;;",
    "  inspect)",
    // Real `docker inspect` refuses an unknown flag with exit 125, and a
    // call naming no object with exit 1 ("requires at least 1 argument").
    // issue #528 Step 13: `docker inspect --format '{{.Image}}' <id>` — the
    // running container's actual image ID — is a distinct call from Step
    // 12's combined Config.Image/Health format, dispatched on the parsed
    // `--format` value below rather than a fixed argv position.
    "    inspect_args=(\"${@:2}\")",
    "    inspect_idx=0",
    "    inspect_format=''",
    "    inspect_target=''",
    '    while (( inspect_idx < ${#inspect_args[@]} )); do',
    '      inspect_arg="${inspect_args[inspect_idx]}"',
    '      case "$inspect_arg" in',
    "        -s|--size) inspect_idx=$((inspect_idx + 1)) ;;",
    "        -f|--format)",
    "          inspect_idx=$((inspect_idx + 1))",
    '          inspect_format="${inspect_args[inspect_idx]:-}"',
    "          inspect_idx=$((inspect_idx + 1))",
    "          ;;",
    "        --type) inspect_idx=$((inspect_idx + 2)) ;;",
    '        --*) printf "unknown flag: %s\\n" "$inspect_arg" >&2; exit 125 ;;',
    '        *) inspect_target="$inspect_arg"; inspect_idx=$((inspect_idx + 1)) ;;',
    "      esac",
    "    done",
    '    if [[ -z "$inspect_target" ]]; then',
    "      printf \"docker: 'docker inspect' requires at least 1 argument\\n\" >&2",
    "      exit 1",
    "    fi",
    '    if [[ "$inspect_format" == "{{.Image}}" ]]; then',
    `      printf '%s\\n' '${appImageId}'`,
    "      exit 0",
    "    fi",
    // #822: the app_secret_readable retry loop's own state probe, answered
    // independently of the combined Config.Image/Health/StartedAt format
    // below (which a real docker inspect would never combine with this one).
    '    if [[ "$inspect_format" == "{{.State.Status}}" ]]; then',
    `      printf '%s\\n' '${appState}'`,
    "      exit 0",
    "    fi",
    `    app_health="$(${appHealthExpr})"`,
    // Third field is the container's start time (#778): the lower bound Step
    // 12 puts on its log window, read off this same inspect rather than a
    // second probe. Emitted only when the caller's format asks for it, the
    // way a real `docker inspect` answers the format it was given — so a
    // caller that does not ask still gets exactly two fields.
    '    if [[ "$inspect_format" == *"{{.State.StartedAt}}"* ]]; then',
    `      printf '%s|%s|%s\\n' '${appImage}' "$app_health" '${appStartedAt}'`,
    "    else",
    `      printf '%s|%s\\n' '${appImage}' "$app_health"`,
    "    fi",
    "    exit 0",
    "    ;;",
    "  image)",
    // issue #528 Step 13: `docker image inspect --format '{{.Id}}' <ref>` —
    // the locally-present image for the pinned reference. Absent by default
    // (imageInspectPresent=false), simulating a pinned image never pulled
    // locally, so Step 13 skips (never guesses) unless a test opts in.
    // Real `docker image inspect` refuses an unknown flag with exit 125 and
    // a call naming no image with exit 1; an unknown `docker image`
    // subcommand is refused outright (exit 1), same as real Docker.
    '    if [[ "${2:-}" == "inspect" ]]; then',
    "      image_args=(\"${@:3}\")",
    "      image_idx=0",
    "      image_target=''",
    '      while (( image_idx < ${#image_args[@]} )); do',
    '        image_arg="${image_args[image_idx]}"',
    '        case "$image_arg" in',
    "          -f|--format|--platform) image_idx=$((image_idx + 2)) ;;",
    '          --*) printf "unknown flag: %s\\n" "$image_arg" >&2; exit 125 ;;',
    '          *) image_target="$image_arg"; image_idx=$((image_idx + 1)) ;;',
    "        esac",
    "      done",
    '      if [[ -z "$image_target" ]]; then',
    "        printf \"docker: 'docker image inspect' requires at least 1 argument\\n\" >&2",
    "        exit 1",
    "      fi",
    imageInspectPresent ? `      printf '%s\\n' '${imageInspectId}'` : "      true",
    imageInspectPresent ? "      exit 0" : "      exit 1",
    "    fi",
    "    printf \"docker: unknown command: 'docker image %s'\\\\n\" \"${2:-}\" >&2",
    "    exit 1",
    "    ;;",
    "  restart)",
    // Real `docker restart` refuses an unknown flag with exit 125, and a
    // call naming no container with exit 1 ("requires at least 1
    // argument"). repair.sh never passes a flag here, only a container ID.
    "    restart_args=(\"${@:2}\")",
    "    restart_idx=0",
    "    restart_target=''",
    '    while (( restart_idx < ${#restart_args[@]} )); do',
    '      restart_arg="${restart_args[restart_idx]}"',
    '      case "$restart_arg" in',
    "        -s|--signal|-t|--timeout) restart_idx=$((restart_idx + 2)) ;;",
    '        --*) printf "unknown flag: %s\\n" "$restart_arg" >&2; exit 125 ;;',
    '        *) restart_target="$restart_arg"; restart_idx=$((restart_idx + 1)) ;;',
    "      esac",
    "    done",
    '    if [[ -z "$restart_target" ]]; then',
    "      printf \"docker: 'docker restart' requires at least 1 argument\\n\" >&2",
    "      exit 1",
    "    fi",
    restartLogPath ? `    printf '%s\\n' "$restart_target" >> '${restartLogPath}'` : "",
    restartHookPath && !restartFails
      ? `    if [[ ! -e '${restartHookPath}.ran' ]]; then : > '${restartHookPath}.ran'; bash '${restartHookPath}' || true; fi`
      : "",
    restartFails ? "    exit 1" : healthMarkerPath ? `    : > '${healthMarkerPath}'` : "    exit 0",
    healthMarkerPath && !restartFails ? "    exit 0" : "",
    "    ;;",
    "esac",
    "exit 1",
    "",
  ].join("\n");
}

function makeFakeBin(dockerOptions) {
  const binDir = mkdtempSync(join(tmpdir(), "orbit-repair-fakebin-"));
  scratchDirs.push(binDir);
  const engineDir = mkdtempSync(join(tmpdir(), "orbit-repair-engine-"));
  scratchDirs.push(engineDir);
  const engineDockerPath = writeEngineDockerShim(engineDir);
  writeFileSync(join(binDir, "docker"), dockerShimScript({ engineDockerPath, ...dockerOptions }));
  chmodSync(join(binDir, "docker"), 0o755);
  return binDir;
}

// Builds a target directory that repair.sh --check reports as fully
// healthy: recognized managed files, a valid .orbit-secrets with all four
// managed secrets, and (when `withConfigure` is true) a configure.sh that
// reports the deployment as ready.
function makeFixture({ withConfigure = true, withComposeAndEnv = true, withSecrets = true } = {}) {
  const targetDir = scratchDir();
  mkdirSync(join(targetDir, "scripts"));
  writeFileSync(join(targetDir, "scripts", "repair.sh"), repairScriptSource);
  chmodSync(join(targetDir, "scripts", "repair.sh"), 0o755);
  if (withConfigure) {
    writeFileSync(join(targetDir, "scripts", "configure.sh"), configureScriptSource);
    chmodSync(join(targetDir, "scripts", "configure.sh"), 0o755);
    writeFileSync(join(targetDir, "scripts", "installer-ui.sh"), installerUiSource);
    chmodSync(join(targetDir, "scripts", "installer-ui.sh"), 0o755);
    writeFileSync(join(targetDir, ".env-orbit.example"), environmentExampleSource);
  }
  if (withComposeAndEnv) {
    writeFileSync(join(targetDir, "docker-compose.yml"), "services:\n  orbit-app:\n    image: busybox\n");
    const envLines = [
      "APP_URL=https://orbit.repair-test.internal",
      `ORBIT_IMAGE=${FIXTURE_IMAGE}`,
      // Every install writes this key (ADR-0016 gate, #681).
      "ORBIT_CONFIG_APPLIED_VERSION=v0.3.0",
      ...appliedDigestLines(FIXTURE_IMAGE),
      "OIDC_ISSUER=https://auth.repair-test.internal/application/o/orbit/",
      "OIDC_CLIENT_ID=repair-test-client",
      "OIDC_CLIENT_SECRET=repair-test-secret",
      "OIDC_CALLBACK_URL=https://orbit.repair-test.internal/api/auth/callback",
      "COMPOSE_PROJECT_NAME=repairtest",
      "",
    ].join("\n");
    writeFileSync(join(targetDir, ".env-orbit"), envLines);
    chmodSync(join(targetDir, ".env-orbit"), 0o600);
  }
  if (withSecrets) {
    mkdirSync(join(targetDir, ".orbit-secrets"), { mode: 0o700 });
    for (const name of ["session-secret", "postgres-password", "document-kek", "oidc-client-secret"]) {
      writeFileSync(join(targetDir, ".orbit-secrets", name), "a".repeat(64) + "\n");
      chmodSync(join(targetDir, ".orbit-secrets", name), 0o600);
    }
  }
  return targetDir;
}

// Overwrites .env-orbit with the given ORBIT_IMAGE — one of the two forms
// check_application_container's regex in repair.sh accepts (SF2-F9: a digest
// or an installer-local tag such as "orbit-local:abcdef123456"). Tests that want
// a stale-container/image-identity comparison use this helper (and/or an
// explicit `app: { image: ... }` override) to get a specific, deliberately
// matched or mismatched value rather than relying on either default.
function writeDigestPinnedEnv(targetDir, orbitImage) {
  const envLines = [
    "APP_URL=https://orbit.repair-test.internal",
    `ORBIT_IMAGE=${orbitImage}`,
    "ORBIT_CONFIG_APPLIED_VERSION=v0.3.0",
    ...appliedDigestLines(orbitImage),
    "OIDC_ISSUER=https://auth.repair-test.internal/application/o/orbit/",
    "OIDC_CLIENT_ID=repair-test-client",
    "OIDC_CLIENT_SECRET=repair-test-secret",
    "OIDC_CALLBACK_URL=https://orbit.repair-test.internal/api/auth/callback",
    "COMPOSE_PROJECT_NAME=repairtest",
    "",
  ].join("\n");
  writeFileSync(join(targetDir, ".env-orbit"), envLines);
  chmodSync(join(targetDir, ".env-orbit"), 0o600);
}

// Overwrites .env-orbit with a file-backed OIDC_CLIENT_SECRET_FILE instead
// of makeFixture()'s default direct OIDC_CLIENT_SECRET value — the shape
// every real install.sh deployment actually produces. Backed by the
// .orbit-secrets/oidc-client-secret file makeFixture() already writes, so
// no other setup is needed. A targeted overwrite (mirroring
// writeDigestPinnedEnv above), not a makeFixture() option: makeFixture() is
// shared by ~170 other tests that rely on its direct-secret default, and
// this shape is only relevant to the configuration-migration-interrupted
// tests below (issue #529 follow-up — the staged-directory validation this
// replaced could never see this shape, since it deliberately omitted
// .orbit-secrets).
function writeFileBackedOidcSecretEnv(targetDir) {
  const envLines = [
    "APP_URL=https://orbit.repair-test.internal",
    `ORBIT_IMAGE=${FIXTURE_IMAGE}`,
    "ORBIT_CONFIG_APPLIED_VERSION=v0.3.0",
    ...appliedDigestLines(FIXTURE_IMAGE),
    "OIDC_ISSUER=https://auth.repair-test.internal/application/o/orbit/",
    "OIDC_CLIENT_ID=repair-test-client",
    "OIDC_CLIENT_SECRET_FILE=/run/orbit-secrets/orbit-oidc-client-secret",
    "OIDC_CALLBACK_URL=https://orbit.repair-test.internal/api/auth/callback",
    "COMPOSE_PROJECT_NAME=repairtest",
    "",
  ].join("\n");
  writeFileSync(join(targetDir, ".env-orbit"), envLines);
  chmodSync(join(targetDir, ".env-orbit"), 0o600);
}

// O2-S4 (#1151): builds the env for a repair.sh child, with the fake
// `docker` shim directory ALWAYS first on PATH — even when the caller's
// own `env` supplies its own PATH override (e.g. to add a second shim,
// for `mv`/`mkdir`/etc., ahead of the real one). A plain object spread
// (`{ PATH: ..., ...env }`) lets a later `env.PATH` silently replace the
// whole key, dropping the docker shim and letting that one test probe
// whatever real `docker` happens to be on this host's PATH — exactly the
// invariant dockerShimScript's own header comment promises never happens.
// Prepending binDir here, after the spread, is what makes it win
// regardless of what the caller passed; a caller's own shim directory
// (first in its PATH value) still runs ahead of the real system PATH,
// just behind the one directory that must never be skipped.
function repairChildEnv(binDir, env) {
  const merged = { HOME: process.env.HOME ?? tmpdir(), ...env };
  merged.PATH = `${binDir}:${merged.PATH ?? process.env.PATH}`;
  return merged;
}

function runRepair(targetDir, args, dockerOptions = {}, { input, env } = {}) {
  const binDir = makeFakeBin(dockerOptions);
  return failOnProcessDeadline(spawnSync("bash", [join(targetDir, "scripts", "repair.sh"), ...args], {
    cwd: targetDir,
    encoding: "utf8",
    input,
    env: repairChildEnv(binDir, env),
    ...processGuard(),
  }), { label: "runRepair" });
}

// Async counterpart to runRepair, for tests that need to interact with a
// still-running repair.sh — e.g. sending it input, waiting for a specific
// prompt to appear, and THEN signaling it — none of which spawnSync (fully
// synchronous, all input supplied upfront) can express.
function spawnRepair(targetDir, args, dockerOptions = {}, { env } = {}) {
  const binDir = makeFakeBin(dockerOptions);
  const child = spawn("bash", [join(targetDir, "scripts", "repair.sh"), ...args], {
    cwd: targetDir,
    env: repairChildEnv(binDir, env),
  });
  let stdout = "";
  let stderr = "";
  // A test may kill this child itself (e.g. SIGTERM, to exercise signal
  // handling); that only clears the deliberate-kill path below, since it
  // never calls this watchdog's own fire(). The watchdog still stands guard
  // against silence or a genuine hang (#698).
  const watchdog = processWatchdog({ label: "spawnRepair", kill: () => child.kill("SIGKILL") });
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    watchdog.touch();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    watchdog.touch();
  });
  const exited = new Promise((resolve, reject) => {
    child.on("close", (status, signal) => {
      watchdog.stop();
      if (watchdog.reason) {
        reject(watchdog.error({ stdout, stderr }));
        return;
      }
      resolve({ status, signal, stdoutText: () => stdout, stderrText: () => stderr });
    });
  });
  return { child, exited, stdoutSoFar: () => stdout, stderrSoFar: () => stderr };
}

// Resolves once `predicate(accumulatedStderr)` first becomes true, and rejects
// at once if the child ends before it does — used to wait for a specific
// prompt to appear on a spawnRepair() child's stderr before acting on it
// (e.g. sending a signal), without a fixed sleep. It has no clock of its own
// (#2039): how long the prompt takes depends on the runner, and a child that
// is stuck instead of slow is ended by spawnRepair's watchdog (20 s idle,
// 30 s ceiling), which rejects `exited`, and so this wait, with its message.
function waitForStderr(spawned, predicate) {
  return new Promise((resolve, reject) => {
    if (predicate(spawned.stderrSoFar())) {
      resolve();
      return;
    }
    const handler = () => {
      if (predicate(spawned.stderrSoFar())) {
        spawned.child.stderr.off("data", handler);
        resolve();
      }
    };
    spawned.child.stderr.on("data", handler);
    spawned.exited.then(
      () => {
        spawned.child.stderr.off("data", handler);
        if (predicate(spawned.stderrSoFar())) resolve();
        else reject(new Error(`repair.sh ended before the expected stderr appeared; stderr so far:\n${spawned.stderrSoFar().slice(0, 1500)}`));
      },
      (error) => {
        spawned.child.stderr.off("data", handler);
        reject(error);
      },
    );
  });
}

// Snapshots every path/mode/mtime under targetDir, for asserting "zero
// mutation" (declined/EOF confirmation, or a not-in-safe-set-only plan)
// the same way the --check suite above already does.
function treeSnapshot(targetDir) {
  return spawnSync("find", [targetDir, "-printf", "%p %m %T@\n"], { encoding: "utf8" }).stdout;
}

function lines(stdout) {
  return stdout.split("\n").filter(Boolean);
}

describe("scripts/repair.sh: what it is allowed to do to a deployment", () => {
  /*
   * Owner constraint, 2026-08-25: repair must never recreate the database
   * container in an automated way. Recreating is how an instance gets rebuilt
   * out from under someone, and no diagnosis is worth that risk.
   *
   * `docker restart` is the sanctioned mechanism and is not the same thing: it
   * stops and starts the SAME container, leaving the container, its volumes
   * and its data untouched. The rotation depends on it (#629) to refresh a
   * bind-mounted secret.
   *
   * These are source assertions rather than behavioural ones on purpose. A
   * behavioural test only covers the paths it happens to walk; the constraint
   * is that these verbs appear NOWHERE, including in a branch no fixture
   * reaches. The fake docker shim is the second line of defence -- it exits 1
   * on any subcommand it does not implement -- but nothing there states the
   * intent, and a future change could teach it a new verb without anyone
   * noticing what was licensed.
   */
  const FORBIDDEN = [
    ["docker rm", "removes a container outright"],
    ["docker compose down", "tears the deployment down, and with --volumes destroys data"],
    ["--remove-orphans", "removes containers Compose does not know about"],
    ["docker volume rm", "destroys a user's data directly"],
    ["docker volume prune", "destroys a user's data directly"],
    ["docker stop", "leaves the deployment down; restart is the sanctioned cycle"],
    ["docker kill", "leaves the deployment down; restart is the sanctioned cycle"],
  ];

  it.each(FORBIDDEN)("never issues %s (%s)", (verb) => {
    expect(repairScriptSource).not.toContain(verb);
  });

  // #1535: a compose up repair may issue is the Compose reconcile that
  // start-services runs; it creates or starts, and never touches running
  // containers. Diagnosis (--check/--plan) never runs it: see
  // repair-start-services.test.mjs. #1576: the only other is
  // recreate-services' `up -d --no-build --force-recreate`, inside
  // do_recreate_services.
  it("issues compose up only as start-services' --no-recreate or recreate-services' --force-recreate, each inside its own function", () => {
    const body = (name) => {
      const start = repairScriptSource.search(new RegExp(`^${name}\\(\\)`, "mu"));
      return [start, start < 0 ? -1 : repairScriptSource.indexOf("\n}\n", start)];
    };
    const [startFn, startEnd] = body("do_start_services");
    const [recreateFn, recreateEnd] = body("do_recreate_services");
    // #1817: retire-smtp-lines starts the stack on the rewritten .env-orbit, as the issue specifies.
    const [retireFn, retireEnd] = body("do_retire_smtp_lines");
    let ups = 0;
    for (const match of repairScriptSource.matchAll(/docker compose[^\n]*(?:\\\n[^\n]*)*?\bup\b[^\n]*/gu)) {
      ups += 1;
      if (/up -d --no-build( \\)?$/u.test(match[0])) {
        expect(retireFn, "compose up outside do_retire_smtp_lines").toBeGreaterThan(-1);
        expect(match.index).toBeGreaterThan(retireFn);
        expect(match.index).toBeLessThan(retireEnd);
      } else if (match[0].includes("up -d --no-build --no-recreate")) {
        expect(startFn, "compose up outside do_start_services").toBeGreaterThan(-1);
        expect(match.index).toBeGreaterThan(startFn);
        expect(match.index).toBeLessThan(startEnd);
      } else {
        expect(match[0]).toContain("up -d --no-build --force-recreate");
        expect(recreateFn, "compose up outside do_recreate_services").toBeGreaterThan(-1);
        expect(match.index).toBeGreaterThan(recreateFn);
        expect(match.index).toBeLessThan(recreateEnd);
      }
    }
    expect(ups).toBe(3);
  });

  it("cycles a container only by restarting the one that is already there", () => {
    // The one compose invocation that creates anything is the checkpoint's
    // throwaway encrypt/decrypt helper: the APP image, --no-deps so it starts
    // nothing else, --rm so it is gone immediately. It never touches the
    // database container or any volume.
    // #1576: matched as a `run` word on the compose line or its continuation,
    // so a later message such as "running it again" is not taken for one.
    const runs = repairScriptSource.match(/docker compose[^\n]*\\\n\s*run\s[^\n]*|docker compose[^\n]*\srun\s[^\n]*/gu) ?? [];
    expect(runs.length).toBeGreaterThan(0);
    for (const composeRun of runs) {
      expect(composeRun).toContain("--rm");
      expect(composeRun).toContain("--no-deps");
    }
    // #1576: the only `compose up` is recreate-services', and --force-recreate
    // appears nowhere else.
    const code = repairScriptSource.split("\n").filter((line) => !/^\s*#/u.test(line)).join("\n");
    expect(code.match(/--force-recreate/gu) ?? []).toHaveLength(1);
    const ups = code.match(/docker compose[^\n]*\\\n\s*up\s[^\n]*/gu) ?? [];
    expect(ups).toHaveLength(1);
    expect(ups[0]).toContain("up -d --no-build --force-recreate");
    expect(repairScriptSource).toContain("docker restart");
  });
});

describe("scripts/repair.sh --check", () => {
  it("rejects an invocation without --check", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, []);
    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
    expect(result.stdout).toBe("");
  });

  it("rejects an unrecognised argument", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--bogus"]);
    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("tolerates --plain in either order around --check", () => {
    const targetDir = makeFixture();
    const first = runRepair(targetDir, ["--check", "--plain"]);
    const second = runRepair(targetDir, ["--plain", "--check"]);
    expect(first.status, first.stderr + first.stdout).toBe(0);
    expect(second.status, second.stderr + second.stdout).toBe(0);
    expect(first.stdout).toBe(second.stdout);
  });

  it("reports a fully healthy sandbox with exit 0 and no findings", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(lines(result.stdout)).toEqual(["diagnosis result=healthy checked=20 skipped=0"]);
  });

  // #1170: ClamAV is optional, on by default. DOCUMENT_SCAN_MODE is the
  // declared intent; the scanner-off overlay in COMPOSE_FILE follows it.
  // Repair reports a disagreement, never guesses, never writes.
  describe("scanner configuration (#1170)", () => {
    const OVERLAY = "docker-compose.scanner-off.yml";
    function withScannerSettings(lines, { overlayFile = true } = {}) {
      const targetDir = makeFixture();
      appendFileSync(join(targetDir, ".env-orbit"), `${lines.join("\n")}\n`);
      if (overlayFile) writeFileSync(join(targetDir, OVERLAY), "services:\n  orbit-clamav:\n    profiles: [\"scanner-off\"]\n");
      return targetDir;
    }

    it("treats scanner off by choice as healthy: no finding, exit 0", () => {
      const targetDir = withScannerSettings(["DOCUMENT_SCAN_MODE=disabled", `COMPOSE_FILE=docker-compose.yml:${OVERLAY}`]);
      const result = runRepair(targetDir, ["--check"]);
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(lines(result.stdout)).toEqual(["diagnosis result=healthy checked=20 skipped=0"]);
    });

    it("treats the default (no mode set, no overlay) as healthy", () => {
      const targetDir = withScannerSettings([]);
      expect(lines(runRepair(targetDir, ["--check"]).stdout)).toEqual(["diagnosis result=healthy checked=20 skipped=0"]);
    });

    it("treats an explicit required mode with no overlay as healthy", () => {
      const targetDir = withScannerSettings(["DOCUMENT_SCAN_MODE=required"]);
      const result = runRepair(targetDir, ["--check"]);
      expect(result.status, result.stderr + result.stdout).toBe(0);
    });

    it("reports scanner-configuration-mismatch as a failure when the overlay is listed but the mode is required", () => {
      const targetDir = withScannerSettings(["DOCUMENT_SCAN_MODE=required", `COMPOSE_FILE=docker-compose.yml:${OVERLAY}`]);
      const result = runRepair(targetDir, ["--check"]);
      expect(result.status, result.stderr + result.stdout).not.toBe(0);
      expect(result.stdout).toMatch(/^finding class=scanner-configuration-mismatch target=\S+ severity=fail$/mu);
    });

    it("reports the same failure when the overlay is listed and no mode is set", () => {
      const targetDir = withScannerSettings([`COMPOSE_FILE=docker-compose.yml:${OVERLAY}`]);
      expect(runRepair(targetDir, ["--check"]).stdout).toMatch(/^finding class=scanner-configuration-mismatch target=\S+ severity=fail$/mu);
    });

    it("reports the mismatch as info only when the mode is disabled and the overlay is not listed", () => {
      const targetDir = withScannerSettings(["DOCUMENT_SCAN_MODE=disabled"]);
      const result = runRepair(targetDir, ["--check"]);
      expect(result.stdout).toMatch(/^finding class=scanner-configuration-mismatch target=\S+ severity=info$/mu);
      expect(result.stdout).not.toMatch(/severity=fail/u);
    });

    // #1170 review: Compose resolves ./docker-compose.scanner-off.yml to the same file.
    it("recognises the overlay written as ./docker-compose.scanner-off.yml", () => {
      const healthy = runRepair(withScannerSettings(["DOCUMENT_SCAN_MODE=disabled", `COMPOSE_FILE=docker-compose.yml:./${OVERLAY}`]), ["--check"]);
      expect(healthy.status, healthy.stderr + healthy.stdout).toBe(0);
      expect(healthy.stdout).not.toContain("scanner-configuration-mismatch");
      const mismatch = runRepair(withScannerSettings(["DOCUMENT_SCAN_MODE=required", `COMPOSE_FILE=docker-compose.yml:./${OVERLAY}`]), ["--check"]);
      expect(mismatch.stdout).toContain("finding class=scanner-configuration-mismatch target=configuration severity=fail");
    });

    it("honours COMPOSE_PATH_SEPARATOR when reading the overlay", () => {
      const targetDir = withScannerSettings(["COMPOSE_PATH_SEPARATOR=;", "DOCUMENT_SCAN_MODE=disabled", `COMPOSE_FILE=docker-compose.yml;${OVERLAY}`]);
      const result = runRepair(targetDir, ["--check"]);
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(result.stdout).not.toContain("scanner-configuration-mismatch");
    });

    it("never changes the deployment while reporting the mismatch", () => {
      const targetDir = withScannerSettings(["DOCUMENT_SCAN_MODE=required", `COMPOSE_FILE=docker-compose.yml:${OVERLAY}`]);
      const before = readFileSync(join(targetDir, ".env-orbit"), "utf8");
      runRepair(targetDir, ["--check"]);
      expect(readFileSync(join(targetDir, ".env-orbit"), "utf8")).toBe(before);
    });
  });

  // O2-S4 (#1151): a test's own PATH override (e.g. to add a second shim
  // for mv/mkdir ahead of the real one, as the EXIT-trap signal tests
  // below do) must never drop the fake docker shim — the one thing this
  // whole suite depends on to never reach a real daemon. Proven here with
  // a decoy directory that ALSO defines `docker`, distinguishably wrong
  // (exit 99): if the merge ever let a caller's PATH win outright, this
  // decoy would run instead of the real fake shim and the deployment would
  // report docker-unavailable instead of healthy.
  it("a caller-supplied PATH override never shadows the fake docker shim (runRepair and spawnRepair alike)", async () => {
    const targetDir = makeFixture();
    const decoyDir = mkdtempSync(join(tmpdir(), "orbit-repair-path-decoy-"));
    scratchDirs.push(decoyDir);
    writeFileSync(join(decoyDir, "docker"), "#!/usr/bin/env bash\nexit 99\n", { mode: 0o755 });

    const syncResult = runRepair(targetDir, ["--check"], {}, { env: { PATH: `${decoyDir}:${process.env.PATH}` } });
    expect(syncResult.status, syncResult.stderr + syncResult.stdout).toBe(0);
    expect(syncResult.stdout).not.toContain("docker-unavailable");

    const spawned = spawnRepair(targetDir, ["--check"], {}, { env: { PATH: `${decoyDir}:${process.env.PATH}` } });
    const { status } = await failOnProcessDeadline(spawned.exited, { label: "spawnRepair PATH override" });
    expect(status, spawned.stderrSoFar() + spawned.stdoutSoFar()).toBe(0);
    expect(spawned.stdoutSoFar()).not.toContain("docker-unavailable");
  });

  it("never emits ANSI or cursor-control bytes", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--check"]);
    expect(result.stdout).not.toMatch(/\x1b/u);
    expect(result.stderr).not.toMatch(/\x1b/u);
  });

  // Criterion 29 (#261): the honest form of the NO_COLOR contract for a
  // script that never emits ANSI in the first place is byte-identity — the
  // variable must change nothing, on a run that produces findings as well as
  // the identity/diagnosis lines, not just on the empty healthy case.
  it("output is byte-identical with and without NO_COLOR, and still free of ANSI", () => {
    const targetDir = makeFixture();
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const plain = runRepair(targetDir, ["--check"]);
    const noColor = runRepair(targetDir, ["--check"], {}, { env: { NO_COLOR: "1" } });

    expect(plain.stdout).toContain("finding class=managed-file-permissions");
    expect(noColor.stdout).toBe(plain.stdout);
    expect(noColor.stderr).toBe(plain.stderr);
    expect(noColor.status, noColor.stderr + noColor.stdout).toBe(plain.status);
    expect(noColor.stdout).not.toMatch(/\x1b/u);
    expect(noColor.stderr).not.toMatch(/\x1b/u);
  });

  // Criterion 29 (#261), narrow terminals: repair.sh writes whole lines and
  // never reads the terminal width, so a narrow COLUMNS must not reflow,
  // truncate or otherwise vary the output. Byte-identity is the assertion;
  // wrapping on display is the terminal's business, not the script's.
  it("output is byte-identical under a narrow COLUMNS", () => {
    const targetDir = makeFixture();
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const plain = runRepair(targetDir, ["--check"]);
    const narrow = runRepair(targetDir, ["--check"], {}, { env: { COLUMNS: "20" } });

    expect(plain.stdout).toContain("finding class=managed-file-permissions");
    expect(narrow.stdout).toBe(plain.stdout);
    expect(narrow.stderr).toBe(plain.stderr);
    expect(narrow.status, narrow.stderr + narrow.stdout).toBe(plain.status);
  });

  it("produces byte-identical output across repeated runs", () => {
    const targetDir = makeFixture();
    const first = runRepair(targetDir, ["--check"]);
    const second = runRepair(targetDir, ["--check"]);
    expect(first.stdout).toBe(second.stdout);
    expect(first.status, first.stderr + first.stdout).toBe(second.status);
  });

  it("never mutates the sandbox tree (identical path/mode/mtime snapshot before and after)", () => {
    const targetDir = makeFixture();
    const before = spawnSync("find", [targetDir, "-printf", "%p %m %T@\n"], { encoding: "utf8" });
    const result = runRepair(targetDir, ["--check"]);
    const after = spawnSync("find", [targetDir, "-printf", "%p %m %T@\n"], { encoding: "utf8" });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(after.stdout).toBe(before.stdout);
  });

  it("reports not-orbit-directory and exits 5 for a directory with no Orbit fingerprint", () => {
    const targetDir = scratchDir();
    mkdirSync(join(targetDir, "scripts"));
    writeFileSync(join(targetDir, "scripts", "repair.sh"), repairScriptSource);
    chmodSync(join(targetDir, "scripts", "repair.sh"), 0o755);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(5);
    expect(lines(result.stdout)).toEqual([
      "finding class=not-orbit-directory target=directory severity=fail",
      "diagnosis result=failed checked=1 skipped=19",
    ]);
  });

  it("reports managed-file-missing for an absent .env-orbit", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".env-orbit"));

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=managed-file-missing target=environment-file severity=fail");
    expect(result.stdout).toContain("diagnosis result=failed");
  });

  it("reports managed-file-symlink for a symlinked .env-orbit", () => {
    const targetDir = makeFixture({ withConfigure: false });
    const realFile = join(targetDir, "real-env-orbit");
    writeFileSync(realFile, "APP_URL=https://orbit.repair-test.internal\n");
    chmodSync(realFile, 0o600);
    rmSync(join(targetDir, ".env-orbit"));
    symlinkSync(realFile, join(targetDir, ".env-orbit"));

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=managed-file-symlink target=environment-file severity=fail");
  });

  it("reports managed-file-permissions for a loosely-permissioned .env-orbit", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=managed-file-permissions target=environment-file severity=fail");
  });

  it("reports secrets-directory-invalid for a wrong-permission .orbit-secrets", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".orbit-secrets"), 0o755);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=secrets-directory-invalid target=secrets-directory severity=fail");
  });

  it("reports secrets-directory-invalid for a symlinked .orbit-secrets", () => {
    const targetDir = makeFixture({ withConfigure: false });
    const realDir = join(targetDir, "real-secrets");
    mkdirSync(realDir, { mode: 0o700 });
    rmSync(join(targetDir, ".orbit-secrets"), { recursive: true, force: true });
    symlinkSync(realDir, join(targetDir, ".orbit-secrets"));

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=secrets-directory-invalid target=secrets-directory severity=fail");
  });

  it("reports secret-missing (warn) for an absent managed secret file", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "document-kek"));

    const result = runRepair(targetDir, ["--check"]);

    expect(result.stdout).toContain("finding class=secret-missing target=document-kek severity=warn");
  });

  it("reports secret-missing (warn) for an empty managed secret file", () => {
    const targetDir = makeFixture({ withConfigure: false });
    writeFileSync(join(targetDir, ".orbit-secrets", "session-secret"), "");

    const result = runRepair(targetDir, ["--check"]);

    expect(result.stdout).toContain("finding class=secret-missing target=session-secret severity=warn");
  });

  it("reports secret-permissions (fail) for a loosely-permissioned secret file", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=secret-permissions target=postgres-password severity=fail");
  });

  it("reports secret-permissions (fail) for a symlinked secret file", () => {
    const targetDir = makeFixture({ withConfigure: false });
    const realFile = join(targetDir, "real-document-kek");
    writeFileSync(realFile, "b".repeat(64));
    chmodSync(realFile, 0o600);
    rmSync(join(targetDir, ".orbit-secrets", "document-kek"));
    symlinkSync(realFile, join(targetDir, ".orbit-secrets", "document-kek"));

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=secret-permissions target=document-kek severity=fail");
  });

  it("reports staging-evidence-present (warn) for a leftover installer staging directory", () => {
    const targetDir = makeFixture();
    mkdirSync(join(targetDir, ".orbit-install-staging.abcdef"), { mode: 0o700 });

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(lines(result.stdout)).toEqual([
      "finding class=staging-evidence-present target=staging severity=warn",
      "diagnosis result=attention checked=20 skipped=0",
    ]);
  });

  it("reports configuration-incomplete when configure.sh --check fails without stderr output", () => {
    const targetDir = makeFixture();
    // ORBIT_IMAGE stays so configure.sh can resolve an engine image (#1210);
    // without it that is a refusal on stderr, i.e. configuration-invalid.
    // APP_URL is what is missing: the engine reports it and exits 1 quietly.
    writeFileSync(
      join(targetDir, ".env-orbit"),
      `ORBIT_IMAGE=${FIXTURE_IMAGE}\n`,
    );
    chmodSync(join(targetDir, ".env-orbit"), 0o600);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=configuration-incomplete target=configuration severity=fail");
  });

  it("reports configuration-invalid when configure.sh --check fails with stderr output", () => {
    const targetDir = makeFixture();
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=configuration-invalid target=configuration severity=fail");
  });

  // --- configuration-migration-interrupted (ADR-0014 decision 7, issue #529) -

  it("reports configuration-migration-interrupted instead of configuration-invalid when a valid .orbit-config.rollback copy exists", () => {
    const targetDir = makeFixture();
    const goodEnv = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    writeFileSync(join(targetDir, ".env-orbit.orbit-config.rollback"), goodEnv);
    chmodSync(join(targetDir, ".env-orbit.orbit-config.rollback"), 0o600);
    chmodSync(join(targetDir, ".env-orbit"), 0o644); // live fails validation

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain(
      "finding class=configuration-migration-interrupted target=configuration severity=fail",
    );
    expect(result.stdout).not.toContain("configuration-invalid");
    expect(result.stdout).not.toContain("configuration-incomplete");
  });

  it("fires on the file-backed OIDC_CLIENT_SECRET_FILE shape a real install produces (issue #529 follow-up)", () => {
    const targetDir = makeFixture();
    writeFileBackedOidcSecretEnv(targetDir);
    const goodEnv = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    writeFileSync(join(targetDir, ".env-orbit.orbit-config.rollback"), goodEnv);
    chmodSync(join(targetDir, ".env-orbit.orbit-config.rollback"), 0o600);
    // Live fails validation (content-incomplete, not mode-644, so this
    // exercises the same file-backed-secret shape on both sides without a
    // managed-file-permissions finding also firing).
    writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://orbit.repair-test.internal\n");
    chmodSync(join(targetDir, ".env-orbit"), 0o600);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain(
      "finding class=configuration-migration-interrupted target=configuration severity=fail",
    );
  });

  it("reports plain configuration-invalid, unchanged, when the live file fails validation and no rollback copy exists", () => {
    const targetDir = makeFixture();
    chmodSync(join(targetDir, ".env-orbit"), 0o644);
    expect(existsSync(join(targetDir, ".env-orbit.orbit-config.rollback"))).toBe(false);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=configuration-invalid target=configuration severity=fail");
    expect(result.stdout).not.toContain("configuration-migration-interrupted");
  });

  it("does not report configuration-migration-interrupted when the rollback copy also fails validation", () => {
    const targetDir = makeFixture();
    writeFileSync(join(targetDir, ".env-orbit.orbit-config.rollback"), "APP_URL=https://orbit.repair-test.internal\n");
    chmodSync(join(targetDir, ".env-orbit.orbit-config.rollback"), 0o600);
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=configuration-invalid target=configuration severity=fail");
    expect(result.stdout).not.toContain("configuration-migration-interrupted");
  });

  it("does not report configuration-migration-interrupted when the rollback copy is a symlink", () => {
    const targetDir = makeFixture();
    const goodEnv = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    writeFileSync(join(targetDir, ".env-orbit.real-rollback"), goodEnv);
    chmodSync(join(targetDir, ".env-orbit.real-rollback"), 0o600);
    symlinkSync(join(targetDir, ".env-orbit.real-rollback"), join(targetDir, ".env-orbit.orbit-config.rollback"));
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=configuration-invalid target=configuration severity=fail");
    expect(result.stdout).not.toContain("configuration-migration-interrupted");
  });

  it("a stale rollback copy next to an already-healthy live .env-orbit produces no finding", () => {
    const targetDir = makeFixture();
    const goodEnv = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    writeFileSync(join(targetDir, ".env-orbit.orbit-config.rollback"), goodEnv);
    chmodSync(join(targetDir, ".env-orbit.orbit-config.rollback"), 0o600);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(lines(result.stdout)).toEqual(["diagnosis result=healthy checked=20 skipped=0"]);
  });

  it("the .orbit-config.rollback suffix literal agrees across the engine (writes it), repair.sh (restores it), and configure.sh (checks it) — ADR-0014 decision 7's mirroring bargain", () => {
    const extractReadonlyString = (source, varName) => {
      const match = source.match(new RegExp(`readonly ${varName}=("[^"]*")`));
      if (!match) {
        throw new Error(`Could not find "readonly ${varName}=" in the given source`);
      }
      return JSON.parse(match[1]);
    };
    // #1210: configuration.sh is gone; the suffix is written by the engine
    // (src/lib/configuration-migration.ts), which configure.sh now runs.
    const engineSource = readFileSync(join(repoDir, "src", "lib", "configuration-migration.ts"), "utf8");
    const engineMatch = engineSource.match(/export const CONFIGURATION_ROLLBACK_SUFFIX = ("[^"]*")/);
    if (!engineMatch) {
      throw new Error("Could not find CONFIGURATION_ROLLBACK_SUFFIX in configuration-migration.ts");
    }
    const fromEngine = JSON.parse(engineMatch[1]);
    const fromRepair = extractReadonlyString(repairScriptSource, "configuration_rollback_suffix");

    expect(fromEngine).toBe(".orbit-config.rollback");
    expect(fromRepair).toBe(fromEngine);
    // configure.sh no longer keeps its own constant: it only names the
    // rollback copy beside .env-orbit to resolve the engine image from it.
    expect(configureScriptSource).toContain(`\${environment_file}${fromEngine}`);
  });

  it("reports compose-interpolation-failed when docker compose config fails", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--check"], { composeFails: true });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=compose-interpolation-failed target=compose severity=fail");
  });

  it("reports volume-retained-without-credentials for the #261 fixed-project collision", () => {
    const targetDir = makeFixture();
    rmSync(join(targetDir, ".orbit-secrets", "postgres-password"));

    const result = runRepair(targetDir, ["--check"], { volumes: ["repairtest_orbit-db-data"] });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=secret-missing target=postgres-password severity=warn");
    expect(result.stdout).toContain(
      "finding class=volume-retained-without-credentials target=database-volume severity=fail",
    );
  });

  it("does not report volume-retained-without-credentials when the credential is present", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], { volumes: ["repairtest_orbit-db-data"] });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).not.toContain("volume-retained-without-credentials");
  });

  // --- ADR-0014 decision 5's second retention guard: document-kek --------

  it("reports document-volume-retained-without-key when a document volume is retained without document-kek", () => {
    const targetDir = makeFixture();
    rmSync(join(targetDir, ".orbit-secrets", "document-kek"));

    const result = runRepair(targetDir, ["--check"], { volumes: ["repairtest_orbit-documents-data"] });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=secret-missing target=document-kek severity=warn");
    expect(result.stdout).toContain(
      "finding class=document-volume-retained-without-key target=document-volume severity=fail",
    );
  });

  it("does not report document-volume-retained-without-key when document-kek is present", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], { volumes: ["repairtest_orbit-documents-data"] });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).not.toContain("document-volume-retained-without-key");
  });

  it("does not cross-wire the two retention guards: a retained database volume alone never reports document-volume-retained-without-key, and vice versa", () => {
    const targetDir = makeFixture();
    rmSync(join(targetDir, ".orbit-secrets", "postgres-password"));
    rmSync(join(targetDir, ".orbit-secrets", "document-kek"));

    const result = runRepair(targetDir, ["--check"], { volumes: ["repairtest_orbit-db-data"] });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=volume-retained-without-credentials target=database-volume severity=fail");
    expect(result.stdout).not.toContain("document-volume-retained-without-key");
  });

  // SS1-S4 (#1151): a transient failure of THIS probe — docker briefly
  // unreachable, a timeout — must never be read as "no volume found". Before
  // the fix, the `|| true` on `docker volume ls` swallowed the failure and
  // left found_ours=0, so a retained document volume could go completely
  // unreported and document-kek would be planned for a silent
  // regenerate-secret that destroys it. The fix treats a failed probe exactly
  // like a found, retained volume: document-volume-retained-without-key
  // fires and secret-missing/document-kek resolves to manual, never
  // regenerate-secret.
  it("SS1-S4: treats a failed document-volume probe as retained (manual), never as safe to regenerate, even though the initial docker_available probe succeeded", () => {
    const targetDir = makeFixture();
    rmSync(join(targetDir, ".orbit-secrets", "document-kek"));

    const result = runRepair(targetDir, ["--check"], { volumeLsFailFilter: "orbit-documents-data" });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=secret-missing target=document-kek severity=warn");
    expect(result.stdout).toContain(
      "finding class=document-volume-retained-without-key target=document-volume severity=fail",
    );

    const plan = runRepair(targetDir, ["--plan"], { volumeLsFailFilter: "orbit-documents-data" });
    expect(plan.stdout).toContain(
      "plan action=manual resolves=secret-missing mutation=none backup=not-required target=document-kek rollback=not-required expect=operator-action",
    );
    expect(plan.stdout).not.toContain("action=regenerate-secret resolves=secret-missing");
  });

  it("SS1-S4: a failed document-volume probe does not affect the unrelated database-volume guard", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], { volumeLsFailFilter: "orbit-documents-data" });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).not.toContain("document-volume-retained-without-key");
  });

  it("reports unrelated-resource-present for a document volume belonging to a different Compose project", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], { volumes: ["someother_orbit-documents-data"] });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("finding class=unrelated-resource-present target=document-volume severity=info");
  });

  it("reports unrelated-resource-present for a volume belonging to a different Compose project", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], { volumes: ["someother_orbit-db-data"] });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("finding class=unrelated-resource-present target=database-volume severity=info");
  });

  it("reports container-foreign-owner for a container in-project without a known Orbit service label", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], {
      containers: [{ id: "0123456789ab", service: "not-an-orbit-service" }],
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=container-foreign-owner target=container severity=fail");
  });

  it("does not report container-foreign-owner for a recognized Orbit service", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], {
      containers: [{ id: "0123456789ab", service: "orbit-db" }],
    });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).not.toContain("container-foreign-owner");
  });

  it("reports docker-unavailable for every docker-backed check when docker cannot be used", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], { unavailable: true });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("finding class=docker-unavailable target=compose severity=info");
    expect(result.stdout).toContain("finding class=docker-unavailable target=database-volume severity=info");
    expect(result.stdout).toContain("finding class=docker-unavailable target=document-volume severity=info");
    expect(result.stdout).toContain("finding class=docker-unavailable target=container severity=info");
    expect(result.stdout).toContain("finding class=docker-unavailable target=database severity=info");
    expect(result.stdout).toContain("finding class=docker-unavailable target=application severity=info");
    expect(result.stdout).toContain("finding class=docker-unavailable target=image severity=info");
    expect(result.stdout).toContain("finding class=docker-unavailable target=configuration severity=info");
    expect(lines(result.stdout).at(-1)).toBe("diagnosis result=healthy checked=11 skipped=9");
  });

  // #1316: when Docker cannot answer the configuration check (daemon
  // unreachable, or the pinned image not present locally) the check cannot run
  // at all. That is "docker unavailable" (info), not a broken configuration,
  // and a read-only --check must never `docker pull`.
  function runRepairWithFakeDocker(targetDir, args, { dockerScript, engineOptions, argvLogPath, env = {} }) {
    const binDir = mkdtempSync(join(tmpdir(), "orbit-repair-fakebin-"));
    scratchDirs.push(binDir);
    let script = dockerScript;
    if (script === undefined) {
      const engineDir = mkdtempSync(join(tmpdir(), "orbit-repair-engine-"));
      scratchDirs.push(engineDir);
      const engineDockerPath = writeEngineDockerShim(engineDir, engineOptions);
      script = dockerShimScript({ engineDockerPath, argvLogPath });
    }
    writeFileSync(join(binDir, "docker"), script);
    chmodSync(join(binDir, "docker"), 0o755);
    return failOnProcessDeadline(spawnSync("bash", [join(targetDir, "scripts", "repair.sh"), ...args], {
      cwd: targetDir,
      encoding: "utf8",
      env: repairChildEnv(binDir, env),
      ...processGuard(),
    }), { label: "runRepairWithFakeDocker" });
  }

  function expectDockerUnavailableNotConfigurationFailure(result, argvLogPath) {
    const argvLog = existsSync(argvLogPath) ? readFileSync(argvLogPath, "utf8") : "";
    expect(argvLog).not.toMatch(/^pull(\s|$)/m);
    expect(result.stdout).toContain("finding class=docker-unavailable target=configuration severity=info");
    expect(result.stdout).not.toContain("configuration-invalid");
    expect(result.stdout).not.toContain("configuration-incomplete");
    expect(result.status, result.stderr + result.stdout).not.toBe(4);
  }

  it("records docker-unavailable, not configuration-invalid, and never pulls when the docker daemon is unreachable", () => {
    const targetDir = makeFixture();
    const argvLogPath = join(scratchDir(), "docker-argv.log");
    const dockerScript = [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >> '${argvLogPath}'`,
      "exit 1",
      "",
    ].join("\n");

    const result = runRepairWithFakeDocker(targetDir, ["--check"], { dockerScript, argvLogPath });

    expectDockerUnavailableNotConfigurationFailure(result, argvLogPath);
  });

  it("records docker-unavailable, not configuration-invalid, and never pulls when the pinned image is absent locally", () => {
    const targetDir = makeFixture();
    const argvLogPath = join(scratchDir(), "docker-argv.log");

    const result = runRepairWithFakeDocker(targetDir, ["--check"], {
      engineOptions: { imagePresent: false, pullSucceeds: true },
      argvLogPath,
    });

    expectDockerUnavailableNotConfigurationFailure(result, argvLogPath);
  });

  // #1316 (A): a tag pin is something configure.sh refuses outright. The
  // image-absent shortcut must not hide that behind docker-unavailable: the
  // pin is invalid whether or not the image is local, so it is a fail-level
  // configuration-invalid finding, and still nothing is pulled.
  it("records configuration-invalid (fail), not docker-unavailable, and never pulls when .env-orbit pins a tag instead of a digest — #1316", () => {
    const targetDir = makeFixture();
    writeDigestPinnedEnv(targetDir, "ghcr.io/tomlawesome/orbit:v0.3.0");
    const argvLogPath = join(scratchDir(), "docker-argv.log");

    const result = runRepairWithFakeDocker(targetDir, ["--check"], {
      engineOptions: { imagePresent: false, pullSucceeds: true },
      argvLogPath,
    });

    const argvLog = existsSync(argvLogPath) ? readFileSync(argvLogPath, "utf8") : "";
    expect(argvLog).not.toMatch(/^pull(\s|$)/m);
    expect(result.stdout).toContain("finding class=configuration-invalid target=configuration severity=fail");
    expect(result.stdout).not.toContain("finding class=docker-unavailable target=configuration");
  });

  // #1316 (B): configure.sh runs the image in the ORBIT_IMAGE environment
  // variable ahead of the one in .env-orbit. The presence check must look at
  // that same image; checking the file's (present) one lets configure.sh go
  // on to `docker pull` the exported (absent) one.
  it("checks the exported ORBIT_IMAGE, not the file's, so an absent exported digest is docker-unavailable and never pulled — #1316", () => {
    const targetDir = makeFixture();
    const scratch = scratchDir();
    const argvLogPath = join(scratch, "docker-argv.log");
    const wrappedLogPath = join(scratch, "wrapped-docker-argv.log");
    const engineDir = mkdtempSync(join(tmpdir(), "orbit-repair-engine-"));
    scratchDirs.push(engineDir);
    const engineDockerPath = writeEngineDockerShim(engineDir, { imagePresent: true, pullSucceeds: true });
    const innerPath = join(scratch, "docker-inner");
    writeFileSync(innerPath, dockerShimScript({ engineDockerPath, argvLogPath }));
    chmodSync(innerPath, 0o755);
    const exportedDigest = `sha256:${"e".repeat(64)}`;
    // Only the image .env-orbit names (FIXTURE_IMAGE_DIGEST) is local; every
    // other `docker image inspect` fails like an image that was never pulled.
    const dockerScript = [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >> '${wrappedLogPath}'`,
      'if [ "$1" = image ] && [ "$2" = inspect ]; then',
      `  case "$*" in *'${FIXTURE_IMAGE_DIGEST}'*) ;; *) exit 1 ;; esac`,
      "fi",
      `exec '${innerPath}' "$@"`,
      "",
    ].join("\n");

    const result = runRepairWithFakeDocker(targetDir, ["--check"], {
      dockerScript,
      argvLogPath,
      env: { ORBIT_IMAGE: `ghcr.io/tomlawesome/orbit@${exportedDigest}` },
    });

    const wrappedLog = existsSync(wrappedLogPath) ? readFileSync(wrappedLogPath, "utf8") : "";
    expect(wrappedLog).not.toMatch(/^pull(\s|$)/m);
    expect(result.stdout).toContain("finding class=docker-unavailable target=configuration severity=info");
    expect(result.stdout).not.toContain("configuration-invalid");
    expect(result.status, result.stderr + result.stdout).not.toBe(4);
  });

  // The #1316 (B) wrapper: only the image .env-orbit names (FIXTURE_IMAGE_DIGEST)
  // is local, every other `docker image inspect` fails like an image never
  // pulled, and everything else goes to the engine shim. The wrapper logs every
  // argv, repair.sh's and configure.sh's alike, to wrappedLogPath.
  function fixtureImageOnlyDocker() {
    const scratch = scratchDir();
    const argvLogPath = join(scratch, "docker-argv.log");
    const wrappedLogPath = join(scratch, "wrapped-docker-argv.log");
    const engineDir = mkdtempSync(join(tmpdir(), "orbit-repair-engine-"));
    scratchDirs.push(engineDir);
    const engineDockerPath = writeEngineDockerShim(engineDir, { imagePresent: true, pullSucceeds: true });
    const innerPath = join(scratch, "docker-inner");
    writeFileSync(innerPath, dockerShimScript({ engineDockerPath, argvLogPath }));
    chmodSync(innerPath, 0o755);
    const dockerScript = [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >> '${wrappedLogPath}'`,
      'if [ "$1" = image ] && [ "$2" = inspect ]; then',
      `  case "$*" in *'${FIXTURE_IMAGE_DIGEST}'*) ;; *) exit 1 ;; esac`,
      "fi",
      `exec '${innerPath}' "$@"`,
      "",
    ].join("\n");
    return { dockerScript, argvLogPath, wrappedLogPath };
  }

  function wrappedDockerLog(wrappedLogPath) {
    return existsSync(wrappedLogPath) ? readFileSync(wrappedLogPath, "utf8") : "";
  }

  function writeOrbitImagePin(targetDir, content) {
    const pinPath = join(targetDir, ".orbit-image");
    writeFileSync(pinPath, content, { mode: 0o600 });
    chmodSync(pinPath, 0o600);
  }

  // A launcher config tree pins its image in .orbit-image, which configure.sh
  // resolves before the exported ORBIT_IMAGE and .env-orbit and then pulls when
  // the digest is absent. The presence check must read the same pin first, or
  // `repair.sh --check` reaches that pull.
  it("checks the .orbit-image pin, not .env-orbit's image, so an absent pinned digest is docker-unavailable and never pulled", () => {
    const targetDir = makeFixture();
    writeOrbitImagePin(targetDir, `ghcr.io/tomlawesome/orbit@sha256:${"f".repeat(64)}\n`);
    const { dockerScript, argvLogPath, wrappedLogPath } = fixtureImageOnlyDocker();

    const result = runRepairWithFakeDocker(targetDir, ["--check"], { dockerScript, argvLogPath });

    expect(wrappedDockerLog(wrappedLogPath)).not.toMatch(/^pull(\s|$)/m);
    expect(result.stdout).toContain("finding class=docker-unavailable target=configuration severity=info");
    expect(result.stdout).not.toContain("configuration-invalid");
    expect(result.stdout).not.toContain("configuration-incomplete");
    expect(result.status, result.stderr + result.stdout).not.toBe(4);
  });

  it("lets the .orbit-image pin win over an absent exported ORBIT_IMAGE: the check runs on the present pin and nothing is pulled", () => {
    const targetDir = makeFixture();
    writeOrbitImagePin(targetDir, `${FIXTURE_IMAGE}\n`);
    const { dockerScript, argvLogPath, wrappedLogPath } = fixtureImageOnlyDocker();

    const result = runRepairWithFakeDocker(targetDir, ["--check"], {
      dockerScript,
      argvLogPath,
      env: { ORBIT_IMAGE: `ghcr.io/tomlawesome/orbit@sha256:${"e".repeat(64)}` },
    });

    expect(wrappedDockerLog(wrappedLogPath)).not.toMatch(/^pull(\s|$)/m);
    expect(result.stdout).not.toContain("finding class=docker-unavailable target=configuration");
    expect(result.stdout).not.toContain("configuration-invalid");
    expect(result.stdout).not.toContain("configuration-incomplete");
  });

  // The refusal half: configure.sh rejects a linked or invalid pin before it
  // touches Docker, so that is a configuration finding, not a missing image.
  it("records configuration-invalid (fail), not docker-unavailable, and never pulls when .orbit-image is a link", () => {
    const targetDir = makeFixture();
    const realPin = join(scratchDir(), "real-orbit-image");
    writeFileSync(realPin, `${FIXTURE_IMAGE}\n`, { mode: 0o600 });
    symlinkSync(realPin, join(targetDir, ".orbit-image"));
    const argvLogPath = join(scratchDir(), "docker-argv.log");

    // Every image is present, so the guard passes and configure.sh itself refuses the pin.
    const result = runRepairWithFakeDocker(targetDir, ["--check"], { argvLogPath });

    const argvLog = existsSync(argvLogPath) ? readFileSync(argvLogPath, "utf8") : "";
    expect(argvLog).not.toMatch(/^pull(\s|$)/m);
    expect(result.stdout).toContain("finding class=configuration-invalid target=configuration severity=fail");
    expect(result.stdout).not.toContain("finding class=docker-unavailable target=configuration");
  });

  it("records configuration-invalid (fail), not docker-unavailable, and never pulls when .orbit-image pins a tag", () => {
    const targetDir = makeFixture();
    writeOrbitImagePin(targetDir, "ghcr.io/tomlawesome/orbit:v0.3.0\n");
    const argvLogPath = join(scratchDir(), "docker-argv.log");

    // Every image is present, so the guard passes and configure.sh itself refuses the pin.
    const result = runRepairWithFakeDocker(targetDir, ["--check"], { argvLogPath });

    const argvLog = existsSync(argvLogPath) ? readFileSync(argvLogPath, "utf8") : "";
    expect(argvLog).not.toMatch(/^pull(\s|$)/m);
    expect(result.stdout).toContain("finding class=configuration-invalid target=configuration severity=fail");
    expect(result.stdout).not.toContain("finding class=docker-unavailable target=configuration");
  });

  it("groups findings by the fixed class order regardless of discovery order", () => {
    const targetDir = makeFixture();
    // Triggers, in filesystem-discovery order: secret-missing (step 3) before
    // staging-evidence-present (step 4) before compose-interpolation-failed
    // (step 8) — but the fixed class order prints managed-file-* classes
    // ahead of secret-missing, and staging-evidence-present ahead of
    // compose-interpolation-failed, regardless of check execution order.
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));
    mkdirSync(join(targetDir, ".orbit-install-staging.xyz"), { mode: 0o700 });

    const result = runRepair(targetDir, ["--check"], { composeFails: true });
    const findingClasses = lines(result.stdout)
      .filter((line) => line.startsWith("finding "))
      .map((line) => line.match(/class=([a-z-]+)/u)[1]);

    expect(findingClasses).toEqual([
      "secret-missing",
      "staging-evidence-present",
      "compose-interpolation-failed",
    ]);
  });

  it("never discloses a path, configured value, or secret on stdout", () => {
    const targetDir = makeFixture();
    rmSync(join(targetDir, ".env-orbit"));

    const result = runRepair(targetDir, ["--check"]);

    expect(result.stdout).not.toContain(targetDir);
    expect(result.stdout).not.toContain("repair-test-secret");
    expect(result.stdout).not.toContain(".env-orbit");
  });

  // --- Slice 2 (issue #261): database and application container diagnosis --
  //
  // makeFixture()'s default dockerShimScript() options simulate a fully
  // healthy orbit-db + orbit-app (present, ready, authenticating, matching
  // image, healthy), which is why every test above this point — none of
  // which pass `db`/`app` docker options — stays healthy/unaffected by
  // these new checks. The tests below override just `db`/`app` to exercise
  // each new reason class in isolation.

  // #822 (credential-drift flake, variant "healthy exit 0 when 4 expected"):
  // a credential-mismatched app crash-loops under `restart: unless-stopped`
  // (docker-compose.yml), so the container this check reads from is not
  // always "running" or "restarting" at the instant it is probed — it also
  // passes through "exited" on its way back up on its own. The retry loop
  // (repair.sh ~2485) used to treat any state other than running/restarting
  // as final and gave up on the spot, discarding the rest of its 20s budget
  // the moment it caught the container mid-cycle, and silently fell back to
  // the database's own copy of the credential — which always "authenticates"
  // against itself — so the real mismatch was never classified.
  it("does not give up on a crash-looping app container caught mid-restart (\"exited\") before its secret becomes readable — #822", () => {
    const targetDir = makeFixture();
    const attemptCounterPath = join(scratchDir(), "app-secret-attempts");

    const result = runRepair(targetDir, ["--check"], {
      db: { present: true, ready: true, authResult: "mismatch" },
      app: { present: true, health: "healthy" },
      appState: "exited",
      appSecretDelayAttempts: 3,
      appSecretDelayCounterPath: attemptCounterPath,
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=database-credential-mismatch target=database severity=fail");
    expect(result.stdout).not.toContain("diagnosis result=healthy");
  });

  // #1026: the #822 retry loop above rides out a container passing through
  // "exited", but its budget is still finite. A container that never once
  // holds still long enough for the readability check to succeed exhausts
  // that budget every time — exactly what a credential-mismatched app does
  // once Docker's own restart-policy backoff for it grows past the budget.
  // Before this fix, hitting that budget silently fell back to reading the
  // database's own copy of the credential (which always "authenticates"
  // against itself), so the dangerous pass saw no finding at all — "no fault
  // found" and "could not determine" were indistinguishable on the wire.
  // ORBIT_REPAIR_APP_SECRET_BUDGET lets this test exhaust the real budget in
  // well under a second rather than waiting out the full 75s.
  it("reports database-credential-unverifiable (fail), never a guessed mismatch, when the app container never holds still long enough to prove its credential either way — #1026", () => {
    const targetDir = makeFixture();

    const result = runRepair(
      targetDir,
      ["--check"],
      {
        db: { present: true, ready: true, authResult: "mismatch" },
        app: { present: true, health: "healthy" },
        appState: "running",
        appSecretReadable: false,
      },
      { env: { ORBIT_REPAIR_APP_SECRET_BUDGET: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=database-credential-unverifiable target=database severity=fail");
    expect(result.stdout).not.toContain("database-credential-mismatch");
    expect(result.stdout).not.toContain("diagnosis result=healthy");
  });

  it("plans database-credential-unverifiable as manual, never as an automatic rotate-database-credential guess — #1026", () => {
    const targetDir = makeFixture();

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      {
        db: { present: true, ready: true, authResult: "mismatch" },
        app: { present: true, health: "healthy" },
        appState: "running",
        appSecretReadable: false,
      },
      { input: "rotate\n", env: { ORBIT_REPAIR_PROMPTS: "machine", ORBIT_REPAIR_APP_SECRET_BUDGET: "1" } },
    );

    expect(result.stdout).toContain("execute action=manual resolves=database-credential-unverifiable result=skipped");
    expect(result.stdout).toContain("dangerous result=empty done=0 failed=0 reason=none");
    expect(result.stdout).not.toContain("rotate-database-credential");
  });

  // #1089: the readability loop of #822/#1026 guards the question "can this
  // container read its secret file"; the `exec cat` that reads it was a
  // single attempt against the one container that is crash-looping by
  // definition whenever its credential is wrong. When that attempt lands
  // between restarts `docker exec` writes its error to stderr and exits 1
  // with nothing on stdout, the probe downstream receives an empty password
  // and exits 97, and 97 used to mean "this container names no secret file":
  // no finding at all. The mismatch disappeared from the diagnosis, nothing
  // planned rotate-database-credential, and the repair journeys failed in a
  // different journey on each run of the same commit.
  it("still reports the credential mismatch when the app container's secret read is lost to a restart and the retry lands — #1089", () => {
    const targetDir = makeFixture();
    const readerCounterPath = join(scratchDir(), "app-reader-attempts");

    const result = runRepair(targetDir, ["--check"], {
      db: { present: true, ready: true, authResult: "mismatch" },
      app: { present: true, health: "healthy" },
      appState: "running",
      appReaderFailAttempts: 2,
      appReaderFailCounterPath: readerCounterPath,
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=database-credential-mismatch target=database severity=fail");
    expect(result.stdout).not.toContain("diagnosis result=healthy");
  });

  // #1089, the other end of the same budget: a read that never lands must
  // report the uncertainty it has, in the same terms #1026 chose for the
  // readability check — never silence, which reads as a healthy deployment.
  it("reports database-credential-unverifiable, never silence, when the secret read never lands inside the budget — #1089", () => {
    const targetDir = makeFixture();
    const readerCounterPath = join(scratchDir(), "app-reader-attempts-exhausted");

    const result = runRepair(
      targetDir,
      ["--check"],
      {
        db: { present: true, ready: true, authResult: "mismatch" },
        app: { present: true, health: "healthy" },
        appState: "running",
        // Far beyond what a 1s budget of 0.25s retries can reach.
        appReaderFailAttempts: 1000,
        appReaderFailCounterPath: readerCounterPath,
      },
      { env: { ORBIT_REPAIR_APP_SECRET_BUDGET: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=database-credential-unverifiable target=database severity=fail");
    expect(result.stdout).not.toContain("diagnosis result=healthy");
  });

  // #1535: an absent database container is services-not-running, no longer
  // database-unreachable (which now means running but not ready).
  it("reports services-not-running (fail), not database-unreachable, when the orbit-db container is absent", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], { db: { present: false } });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=services-not-running target=container severity=fail");
    expect(result.stdout).not.toContain("database-unreachable");
    expect(result.stdout).not.toContain("database-credential-mismatch");
  });

  it("reports database-unreachable (fail) when pg_isready does not succeed", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], { db: { present: true, ready: false } });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=database-unreachable target=database severity=fail");
  });

  it("reports database-credential-mismatch (fail) for a 28P01-style auth failure — the motivating #261 failure", () => {
    const targetDir = makeFixture();
    const distinctPassword = "N0t-4-Re4l-Postgres-Password-XyZ99";
    writeFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), `${distinctPassword}\n`);
    chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o600);

    const result = runRepair(targetDir, ["--check"], {
      db: { present: true, ready: true, authResult: "mismatch" },
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=database-credential-mismatch target=database severity=fail");
    expect(result.stdout).not.toContain("database-unreachable");
    expect(result.stdout).not.toContain(distinctPassword);
    expect(result.stderr).not.toContain(distinctPassword);
  });

  it("dials the compose service name for the authenticated probe, never loopback — #610", () => {
    const targetDir = makeFixture();
    const execArgvLogPath = join(scratchDir(), "exec-argv.log");

    const result = runRepair(targetDir, ["--check"], {
      db: { present: true, ready: true, authResult: "mismatch" },
      execArgvLogPath,
    });

    const execArgvLog = readFileSync(execArgvLogPath, "utf8");
    expect(execArgvLog).toContain("orbit-db");
    expect(execArgvLog).not.toContain("127.0.0.1");
    expect(result.stdout).toContain("finding class=database-credential-mismatch target=database severity=fail");
  });

  it("reports no database finding when pg_isready and authentication both succeed", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], {
      db: { present: true, ready: true, authResult: "ok" },
    });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).not.toContain("database-unreachable");
    expect(result.stdout).not.toContain("database-credential-mismatch");
  });

  it("reports database-unreachable (fail), not credential-mismatch, for a non-auth psql error", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], {
      db: { present: true, ready: true, authResult: "other-error" },
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=database-unreachable target=database severity=fail");
    expect(result.stdout).not.toContain("database-credential-mismatch");
  });

  it("reports stale-container (warn) when the running app image does not match ORBIT_IMAGE", () => {
    const targetDir = makeFixture();
    const pinned = `ghcr.io/tomlawesome/orbit@sha256:${"a".repeat(64)}`;
    const running = `ghcr.io/tomlawesome/orbit@sha256:${"b".repeat(64)}`;
    writeDigestPinnedEnv(targetDir, pinned);

    const result = runRepair(targetDir, ["--check"], {
      app: { present: true, image: running, health: "healthy" },
    });

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(result.stdout).toContain("finding class=stale-container target=container severity=warn");
  });

  it("does not report stale-container when the running app image matches ORBIT_IMAGE", () => {
    const targetDir = makeFixture();
    const pinned = `ghcr.io/tomlawesome/orbit@sha256:${"a".repeat(64)}`;
    writeDigestPinnedEnv(targetDir, pinned);

    const result = runRepair(targetDir, ["--check"], {
      app: { present: true, image: pinned, health: "healthy" },
    });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).not.toContain("stale-container");
  });

  it("does not report stale-container when ORBIT_IMAGE matches neither accepted form (nothing safe to compare)", () => {
    // SF2-F9: repair.sh accepts BOTH a digest-pinned reference and
    // an installer-local tag
    // ("orbit-local:abcdef123456") — neither is silently dropped any more.
    // Only a value matching neither form leaves nothing safe to compare.
    const targetDir = makeFixture({ withConfigure: false });
    writeDigestPinnedEnv(targetDir, "ghcr.io/tomlawesome/orbit:latest");

    const result = runRepair(targetDir, ["--check"], {
      app: { present: true, image: "something-else:latest", health: "healthy" },
    });
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).not.toContain("stale-container");
  });

  it("reports stale-container when the installer-local ORBIT_IMAGE tag no longer matches the running container (SF2-F9)", () => {
    const targetDir = makeFixture({ withConfigure: false });
    writeDigestPinnedEnv(targetDir, "orbit-local:abcdef123456");

    const result = runRepair(targetDir, ["--check"], {
      app: { present: true, image: "orbit-local:fedcba987654", health: "healthy" },
    });

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(result.stdout).toContain("finding class=stale-container target=container severity=warn");
  });

  // --- image-identity-mismatch (issue #528 slice C) -------------------------
  //
  // Distinct from stale-container above: this compares content-addressable
  // image IDs (docker inspect .Image on the container vs. docker image
  // inspect .Id on the pinned reference), not the Config.Image string.

  it("reports image-identity-mismatch (fail) when the running image ID differs from the locally pinned image", () => {
    const targetDir = makeFixture();
    const pinned = `ghcr.io/tomlawesome/orbit@sha256:${"a".repeat(64)}`;
    writeDigestPinnedEnv(targetDir, pinned);
    const runningId = "sha256:" + "1".repeat(64);
    const pinnedLocalId = "sha256:" + "2".repeat(64);

    const result = runRepair(targetDir, ["--check"], {
      app: { present: true, image: pinned, health: "healthy" },
      appImageId: runningId,
      imageInspect: { present: true, id: pinnedLocalId },
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=image-identity-mismatch target=image severity=fail");
  });

  it("does not report image-identity-mismatch when the running image ID matches the locally pinned image", () => {
    const targetDir = makeFixture();
    const pinned = `ghcr.io/tomlawesome/orbit@sha256:${"a".repeat(64)}`;
    writeDigestPinnedEnv(targetDir, pinned);
    const sameId = "sha256:" + "3".repeat(64);

    const result = runRepair(targetDir, ["--check"], {
      app: { present: true, image: pinned, health: "healthy" },
      appImageId: sameId,
      imageInspect: { present: true, id: sameId },
    });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).not.toContain("image-identity-mismatch");
  });

  it("skips image-identity-mismatch (never guesses) when the pinned image is not present locally", () => {
    const targetDir = makeFixture();
    const pinned = `ghcr.io/tomlawesome/orbit@sha256:${"a".repeat(64)}`;
    writeDigestPinnedEnv(targetDir, pinned);

    const result = runRepair(targetDir, ["--check"], {
      app: { present: true, image: pinned, health: "healthy" },
      appImageId: "sha256:" + "1".repeat(64),
      imageInspect: { present: false },
    });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).not.toContain("image-identity-mismatch");
  });

  it("skips image-identity-mismatch when ORBIT_IMAGE matches neither accepted form", () => {
    // SF2-F9: unlike makeFixture()'s own default installer-local tag (now
    // recognized), a value matching neither accepted form leaves nothing
    // safe to compare against.
    const targetDir = makeFixture({ withConfigure: false });
    writeDigestPinnedEnv(targetDir, "ghcr.io/tomlawesome/orbit:latest");

    const result = runRepair(targetDir, ["--check"], {
      app: { present: true, image: "something-else:latest", health: "healthy" },
      appImageId: "sha256:" + "1".repeat(64),
      imageInspect: { present: true, id: "sha256:" + "2".repeat(64) },
    });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).not.toContain("image-identity-mismatch");
  });

  it("skips image-identity-mismatch when the app container does not exist", () => {
    const targetDir = makeFixture();
    const pinned = `ghcr.io/tomlawesome/orbit@sha256:${"a".repeat(64)}`;
    writeDigestPinnedEnv(targetDir, pinned);

    const result = runRepair(targetDir, ["--check"], {
      app: { present: false },
      imageInspect: { present: true, id: "sha256:" + "2".repeat(64) },
    });

    // #1535: an absent orbit-app is itself services-not-running; this test's
    // own point is only that nothing else is reported.
    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=services-not-running target=container severity=fail");
    expect(result.stdout).not.toContain("image-identity-mismatch");
  });

  it("reports application-unhealthy (fail) when the app container's health status is unhealthy", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], { app: { present: true, health: "unhealthy" } });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=application-unhealthy target=application severity=fail");
  });

  it("names a database the app refuses, rather than calling it unhealthy (#437)", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], {
      app: {
        present: true,
        health: "unhealthy",
        log: "ERROR orbit migrations startup.migration state=exhausted reason=database_mismatch action=attach_matching_database impact=migration_blocked",
      },
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=database-schema-mismatch target=application severity=fail");
    // Reported INSTEAD of, not as well as: restarting cannot change either side.
    expect(result.stdout).not.toContain("application-unhealthy");
  });

  it("ignores a dead boot's mismatch sentinel when the current run is sound (#778)", () => {
    const targetDir = makeFixture();

    // The state the repair journeys hit: the app refused to start over its
    // database, the restart policy revived it against a database that had
    // since been put right, and it is now frozen rather than mismatched.
    // `docker logs` replays both runs, so the dead boot's sentinel is still
    // in the last 50 lines. The remedy for what the operator is looking at
    // is "restart", and reading the earlier run gives them "attach a
    // different database" instead.
    const result = runRepair(targetDir, ["--check"], {
      app: {
        present: true,
        health: "unhealthy",
        startedAt: "2026-09-03T21:13:21.429036251Z",
        priorLog:
          "ERROR orbit migrations startup.migration state=exhausted reason=database_mismatch action=attach_matching_database impact=migration_blocked",
        log: "INFO orbit application application.startup state=ready reason=- action=none impact=-",
      },
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=application-unhealthy target=application severity=fail");
    expect(result.stdout).not.toContain("database-schema-mismatch");
  });

  it("still names the mismatch when the current run is the one that wrote it (#437, #778)", () => {
    const targetDir = makeFixture();

    // The complement, and the reason the fix bounds the window rather than
    // dropping the scan: an earlier run that ALSO failed must not stop the
    // current run's sentinel being read.
    const result = runRepair(targetDir, ["--check"], {
      app: {
        present: true,
        health: "unhealthy",
        startedAt: "2026-09-03T21:13:21.429036251Z",
        priorLog: "INFO orbit application application.startup state=ready reason=- action=none impact=-",
        log: "ERROR orbit migrations startup.migration state=exhausted reason=database_mismatch action=attach_matching_database impact=migration_blocked",
      },
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=database-schema-mismatch target=application severity=fail");
    expect(result.stdout).not.toContain("application-unhealthy");
  });

  it("plans neither of those as a restart (#437)", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--plan"], {
      app: {
        present: true,
        health: "unhealthy",
        log: "reason=database_mismatch",
      },
    });

    expect(result.stdout).not.toContain("restart-services");
    expect(result.stdout).toContain("manual");
  });

  // --- migration-failed (issue #528 slice B) ---------------------------------
  //
  // Primary path: extends the existing #437 app-log sentinel scan with
  // `reason=migration_failed` (works on a stopped/crash-looping container).
  // Backstop: a single fixed-literal SELECT of the migrator's own outcome
  // bookkeeping row, sequenced strictly AFTER the sentinel scan and skipped
  // whenever that scan already reported; run only over the
  // already-authenticated SELECT-1 probe path (check_database_reachability
  // records the coordinates, the query itself fires after Step 12), for when
  // logs are rotated away or the container is gone entirely.

  it("reports migration-failed (fail) via the app-log sentinel scan on a crash-looping/stopped container", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], {
      app: {
        present: true,
        health: "unhealthy",
        log: "ERROR orbit migrations startup.migration state=exhausted reason=migration_failed impact=migration_blocked",
      },
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=migration-failed target=application severity=fail");
    // Reported INSTEAD of, not as well as (same #437 discipline as the other
    // two sentinel-derived classes).
    expect(result.stdout).not.toContain("application-unhealthy");
  });

  it("keeps the sentinel scan primary: when both channels would report, the sentinel fires and the backstop SQL is never issued", () => {
    const targetDir = makeFixture();
    const logDir = scratchDir();
    const argvLogPath = join(logDir, "docker-argv.log");

    const result = runRepair(targetDir, ["--check"], {
      app: {
        present: true,
        health: "unhealthy",
        log: "ERROR orbit migrations startup.migration state=exhausted reason=migration_failed impact=migration_blocked",
      },
      migrationRun: { outcome: "failed", reason: "migration_error" },
      argvLogPath,
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    // The finding comes from the log-sentinel channel (target=application),
    // never the SQL channel (target=database), and only once.
    const migrationFindingLines = lines(result.stdout).filter((line) => line.includes("class=migration-failed"));
    expect(migrationFindingLines).toHaveLength(1);
    expect(migrationFindingLines[0]).toContain("target=application");
    // The ordering proof: every docker invocation's argv is logged by the
    // shim, and the backstop's outcome-row query (fingerprinted by its
    // literal table name) must never have been issued at all.
    const argvLog = readFileSync(argvLogPath, "utf8");
    expect(argvLog).not.toContain("orbit_migration_runs");
  });

  it("falls back to the SQL backstop when the container is present but the sentinel has rotated out of its logs", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], {
      app: {
        present: true,
        health: "unhealthy",
        // The bounded --tail window no longer carries any startup sentinel:
        // exactly the rotated-logs case the backstop exists for.
        log: "unrelated recent log output only",
      },
      migrationRun: { outcome: "failed", reason: "migration_error" },
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=migration-failed target=database severity=fail");
  });

  it("reports migration-failed (fail) via the SQL backstop when the app container is absent (logs unavailable)", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], {
      app: { present: false },
      migrationRun: { outcome: "failed", reason: "migration_error" },
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=migration-failed target=database severity=fail");
  });

  it("does not report migration-failed (backstop) when the latest migration run succeeded", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], {
      app: { present: false },
      migrationRun: { outcome: "succeeded", reason: "" },
    });

    // #1535: an absent orbit-app is itself services-not-running; this test's
    // own point is only that nothing else is reported.
    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=services-not-running target=container severity=fail");
    expect(result.stdout).not.toContain("migration-failed");
  });

  it("does not report migration-failed (skip, never guess) when the outcome bookkeeping table does not exist yet", () => {
    const targetDir = makeFixture();

    // migrationRun left unset: the shim simulates `orbit_migration_runs` not
    // existing yet (a real psql ERROR, non-matching output).
    const result = runRepair(targetDir, ["--check"], { app: { present: false } });

    // #1535: an absent orbit-app is itself services-not-running; this test's
    // own point is only that nothing else is reported.
    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=services-not-running target=container severity=fail");
    expect(result.stdout).not.toContain("migration-failed");
  });

  it("does not report migration-failed (skip, never guess) for hostile backstop output that fails the strict enum pattern", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], {
      app: { present: false },
      migrationRunRaw: "not a valid enum row; DROP TABLE orbit_migration_runs; -- 12345",
    });

    // #1535: an absent orbit-app is itself services-not-running; this test's
    // own point is only that nothing else is reported.
    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=services-not-running target=container severity=fail");
    expect(result.stdout).not.toContain("migration-failed");
  });

  it("emits at most one migration-failed finding when both the sentinel and the backstop would independently report it", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], {
      app: {
        present: true,
        health: "unhealthy",
        log: "reason=migration_failed",
      },
      migrationRun: { outcome: "failed", reason: "migration_error" },
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    const migrationFindingLines = lines(result.stdout).filter((line) => line.includes("class=migration-failed"));
    expect(migrationFindingLines).toHaveLength(1);
  });

  it("retires the unsupported-schema reserved class name entirely (issue #528)", () => {
    expect(repairScriptSource).not.toContain("unsupported-schema");
  });

  it("does not report application-unhealthy while the app container is still starting", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], { app: { present: true, health: "starting" } });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).not.toContain("application-unhealthy");
  });

  it("does not report application-unhealthy when the app container has no healthcheck at all", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], { app: { present: true, health: "" } });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).not.toContain("application-unhealthy");
  });

  it("does not report a stale-container or application-unhealthy finding when the app container does not exist yet", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--check"], { app: { present: false } });

    // #1535: an absent orbit-app is itself services-not-running; this test's
    // own point is only that nothing else is reported.
    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=services-not-running target=container severity=fail");
    expect(result.stdout).not.toContain("stale-container");
    expect(result.stdout).not.toContain("application-unhealthy");
  });

  it("never leaks the postgres-password secret value on stdout, stderr, or any docker argv, across every database scenario", () => {
    const distinctPassword = "Zx9-Very-Distinct-Postgres-Secret-Q7";
    const scenarios = [
      { db: { present: false } },
      { db: { present: true, ready: false } },
      { db: { present: true, ready: true, authResult: "mismatch" } },
      { db: { present: true, ready: true, authResult: "ok" } },
      { db: { present: true, ready: true, authResult: "other-error" } },
    ];

    for (const dockerOptions of scenarios) {
      const targetDir = makeFixture();
      writeFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), `${distinctPassword}\n`);
      chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o600);
      const logDir = scratchDir();
      const argvLogPath = join(logDir, "docker-argv.log");

      const result = runRepair(targetDir, ["--check"], { ...dockerOptions, argvLogPath });

      expect(result.stdout).not.toContain(distinctPassword);
      expect(result.stderr).not.toContain(distinctPassword);
      let argvLog = "";
      try {
        argvLog = readFileSync(argvLogPath, "utf8");
      } catch {
        argvLog = "";
      }
      expect(argvLog).not.toContain(distinctPassword);
    }
  });
});

// --- #681 criterion 9: the ADR-0016 supported-version gate ----------------
//
// ORBIT_CONFIG_APPLIED_VERSION is written on every install, so a readable
// .env-orbit without it is the signature of a hand-assembled deployment and
// fails closed. While the finding is present,
// --execute refuses the whole batch: even the safe executors must not mutate
// a layout repair was never proven against.

// Rewrites makeFixture()'s .env-orbit with the given
// ORBIT_CONFIG_APPLIED_VERSION line (or no such line when null), keeping
// every other field identical to the fixture default.
function writeVersionedEnv(targetDir, versionLine) {
  const envLines = [
    "APP_URL=https://orbit.repair-test.internal",
    `ORBIT_IMAGE=${FIXTURE_IMAGE}`,
    ...(versionLine === null ? [] : [versionLine, ...appliedDigestLines(FIXTURE_IMAGE)]),
    "OIDC_ISSUER=https://auth.repair-test.internal/application/o/orbit/",
    "OIDC_CLIENT_ID=repair-test-client",
    "OIDC_CLIENT_SECRET=repair-test-secret",
    "OIDC_CALLBACK_URL=https://orbit.repair-test.internal/api/auth/callback",
    "COMPOSE_PROJECT_NAME=repairtest",
    "",
  ].join("\n");
  writeFileSync(join(targetDir, ".env-orbit"), envLines);
  chmodSync(join(targetDir, ".env-orbit"), 0o600);
}

describe("scripts/repair.sh: the ADR-0016 supported-version gate (#681 criterion 9)", () => {
  // #1403 D3: the gate is "key present and well-formed", nothing more. The
  // floor arithmetic and the retracted-1.x wording are gone, so any
  // well-formed version is accepted, including ones the old floor refused.
  it.each([
    ["v1.2.0", "formerly refused as a retracted 1.x alpha"],
    ["v1.0.0", "formerly refused as the pre-configuration.sh era"],
    ["v2.0.0", "formerly refused as above the retracted 1.x line"],
    ["v0.2.9", "formerly refused as a 0.x release below the floor"],
    ["v0.0.0", "formerly refused as a development build"],
  ])("accepts the well-formed version %s with no version finding (%s)", (version) => {
    const targetDir = makeFixture();
    writeVersionedEnv(targetDir, `ORBIT_CONFIG_APPLIED_VERSION=${version}`);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).not.toContain("deployment-version-unsupported");
  });

  // #1210: the engine behind configure.sh --check refuses a malformed
  // applied version itself, and repair skips the version gate while a
  // configuration finding is present, so these surface as
  // configuration-invalid rather than deployment-version-unsupported.
  it.each([
    ["v0.9", "a malformed (two-component) version"],
    ["v1.3.0-rc1", "a malformed (pre-release-suffixed) version"],
    ["1.3.0", "a malformed (unprefixed) version"],
  ])("reports configuration-invalid for %s (%s)", (version) => {
    const targetDir = makeFixture();
    writeVersionedEnv(targetDir, `ORBIT_CONFIG_APPLIED_VERSION=${version}`);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=configuration-invalid target=configuration severity=fail");
  });

  it("fails closed when ORBIT_CONFIG_APPLIED_VERSION is absent from a readable .env-orbit", () => {
    const targetDir = makeFixture();
    writeVersionedEnv(targetDir, null);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("finding class=deployment-version-unsupported target=deployment severity=fail");
  });

  it.each([["v0.3.0"], ["v0.3.1"], ["v0.4.0"], ["v0.10.0"]])(
    "accepts %s with no version finding",
    (version) => {
      const targetDir = makeFixture();
      writeVersionedEnv(targetDir, `ORBIT_CONFIG_APPLIED_VERSION=${version}`);

      const result = runRepair(targetDir, ["--check"]);

      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(result.stdout).not.toContain("deployment-version-unsupported");
    },
  );

  it("skips the version check while a configuration finding is present, so the restore that repairs a half-written .env-orbit is never refused by it", () => {
    // The interrupted-migration shape: a truncated live file (which
    // legitimately lacks ORBIT_CONFIG_APPLIED_VERSION) beside a recoverable
    // rollback copy. The gate must yield to the configuration diagnosis —
    // fail-closed on the absent key here would refuse the very
    // restore-transaction that makes the file believable again.
    const targetDir = makeFixture();
    const goodEnv = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    writeFileSync(join(targetDir, ".env-orbit.orbit-config.rollback"), goodEnv);
    chmodSync(join(targetDir, ".env-orbit.orbit-config.rollback"), 0o600);
    writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://orbit.repair-test.internal\n");
    chmodSync(join(targetDir, ".env-orbit"), 0o600);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.stdout).toContain("finding class=configuration-migration-interrupted target=configuration severity=fail");
    expect(result.stdout).not.toContain("deployment-version-unsupported");
  });

  it("skips the version check, rather than refusing, while .env-orbit itself is untrustworthy", () => {
    // A wrong-mode .env-orbit already has its own finding, and fixing it is
    // exactly what repair is for — a version refusal here would turn repair
    // off for the states it exists to repair. The version re-evaluates on
    // the next run, once the file can be believed.
    const targetDir = makeFixture();
    writeVersionedEnv(targetDir, "ORBIT_CONFIG_APPLIED_VERSION=v1.2.0");
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(targetDir, ["--check"]);

    expect(result.stdout).toContain("finding class=managed-file-permissions target=environment-file severity=fail");
    expect(result.stdout).not.toContain("deployment-version-unsupported");
  });

  it("plans the finding as manual, with value-free guidance and criterion 6's preview fields", () => {
    const targetDir = makeFixture();
    writeVersionedEnv(targetDir, null);

    const result = runRepair(targetDir, ["--plan"]);

    expect(result.stdout).toContain(
      "plan action=manual resolves=deployment-version-unsupported mutation=none backup=not-required target=deployment rollback=not-required expect=operator-action",
    );
    expect(result.stderr).toContain("no well-formed ORBIT_CONFIG_APPLIED_VERSION");
  });

  it("--execute --safe-only refuses the entire batch, exit 6, mutating nothing", () => {
    const targetDir = makeFixture();
    writeVersionedEnv(targetDir, null);
    // A genuinely executable safe action must be on the table, or this test
    // proves refusal of an empty batch — which nothing distinguishes from
    // the ordinary empty path.
    chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);

    const before = treeSnapshot(targetDir);
    const result = runRepair(targetDir, ["--execute", "--safe-only"], {}, { input: "y\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } });

    expect(result.status, result.stderr + result.stdout).toBe(6);
    expect(result.stdout).toContain("execution result=refused done=0 failed=0 reason=deployment-version-unsupported");
    expect(result.stdout).not.toContain("execute action=");
    expect(treeSnapshot(targetDir)).toBe(before);
    expect(result.stdout).toContain("finding class=secret-permissions target=postgres-password severity=fail");
  });

  it("--execute --dangerous reports the dangerous batch refused for the same reason", () => {
    const targetDir = makeFixture();
    writeVersionedEnv(targetDir, null);

    const result = runRepair(targetDir, ["--execute", "--dangerous"], {}, { input: "y\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } });

    expect(result.status, result.stderr + result.stdout).toBe(6);
    expect(result.stdout).toContain("execution result=refused done=0 failed=0 reason=deployment-version-unsupported");
    expect(result.stdout).toContain("dangerous result=refused done=0 failed=0 reason=deployment-version-unsupported");
  });

  // #1798 point 3: every stdout line repair.sh can emit matches a shape in
  // STDOUT_LINE_PATTERNS, the refused execution line and its reason included.
  it.each([
    [["--execute", "--safe-only"]],
    [["--execute", "--dangerous"]],
    [["--execute", "--safe-only", "--dangerous"]],
  ])("%j: every stdout line, the refused execution line included, matches STDOUT_LINE_PATTERNS", (args) => {
    const targetDir = makeFixture();
    writeVersionedEnv(targetDir, null);
    chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);

    const result = runRepair(targetDir, args, {}, { input: "y\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } });

    expect(result.status, result.stderr + result.stdout).toBe(6);
    expect(result.stdout).toContain("execution result=refused done=0 failed=0 reason=deployment-version-unsupported");
    expectStdoutIsEnumOnly(result.stdout);
  });
});

// --- Slice 3 (issue #261): --plan — a proposed, classified repair plan ----
//
// --plan runs the identical read-only diagnosis as --check (same shims,
// same fixtures) and turns the resulting findings into `plan ...` lines
// instead of `finding ...` lines. These tests reuse makeFixture()/
// runRepair()/dockerShimScript() from the --check suite above rather than
// re-deriving fixture-building logic.

describe("scripts/repair.sh --plan", () => {
  it("rejects an invocation combining --check and --plan", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--check", "--plan"]);

    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
    expect(result.stdout).toBe("");
  });

  it("rejects an invocation combining --plan and --check (reverse order)", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--plan", "--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("reports an empty plan (exit 0) for a fully healthy sandbox", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--plan"]);

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(lines(result.stdout)).toEqual(["plan result=empty actions=0 manual=0"]);
    expect(result.stderr).toBe("");
  });

  it("tolerates --plain in either order around --plan and produces identical output", () => {
    const targetDir = makeFixture();
    const first = runRepair(targetDir, ["--plan", "--plain"]);
    const second = runRepair(targetDir, ["--plain", "--plan"]);
    expect(first.status, first.stderr + first.stdout).toBe(0);
    expect(second.status, second.stderr + second.stdout).toBe(0);
    expect(first.stdout).toBe(second.stdout);
  });

  it("never emits ANSI or cursor-control bytes under --plan", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--plan"]);
    expect(result.stdout).not.toMatch(/\x1b/u);
    expect(result.stderr).not.toMatch(/\x1b/u);
  });

  it("produces byte-identical --plan output across repeated runs", () => {
    const targetDir = makeFixture();
    const first = runRepair(targetDir, ["--plan"]);
    const second = runRepair(targetDir, ["--plan"]);
    expect(first.stdout).toBe(second.stdout);
    expect(first.status, first.stderr + first.stdout).toBe(second.status);
  });

  it("never mutates the sandbox tree under --plan (identical path/mode/mtime snapshot before and after)", () => {
    const targetDir = makeFixture();
    const before = spawnSync("find", [targetDir, "-printf", "%p %m %T@\n"], { encoding: "utf8" });
    const result = runRepair(targetDir, ["--plan"]);
    const after = spawnSync("find", [targetDir, "-printf", "%p %m %T@\n"], { encoding: "utf8" });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(after.stdout).toBe(before.stdout);
  });

  it("plans not-an-orbit-installation as manual and still exits 5", () => {
    const targetDir = scratchDir();
    mkdirSync(join(targetDir, "scripts"));
    writeFileSync(join(targetDir, "scripts", "repair.sh"), repairScriptSource);
    chmodSync(join(targetDir, "scripts", "repair.sh"), 0o755);

    const result = runRepair(targetDir, ["--plan"]);

    expect(result.status, result.stderr + result.stdout).toBe(5);
    expect(lines(result.stdout)).toEqual([
      "plan action=manual resolves=not-orbit-directory mutation=none backup=not-required target=directory rollback=not-required expect=operator-action",
      "plan result=manual-required actions=0 manual=1",
    ]);
    expect(result.stderr).toContain("resolves=not-orbit-directory");
  });

  it("plans staging-evidence-present as restore-transaction (reversible, backup required)", () => {
    const targetDir = makeFixture();
    mkdirSync(join(targetDir, ".orbit-install-staging.abcdef"), { mode: 0o700 });

    const result = runRepair(targetDir, ["--plan"]);

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(result.stdout).toContain(
      "plan action=restore-transaction resolves=staging-evidence-present mutation=reversible backup=required",
    );
    expect(lines(result.stdout).at(-1)).toBe("plan result=ready actions=1 manual=0");
  });

  it("plans managed-file-permissions as fix-permissions (reversible, no backup needed)", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(targetDir, ["--plan"]);

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(result.stdout).toContain(
      "plan action=fix-permissions resolves=managed-file-permissions mutation=reversible backup=not-required",
    );
  });

  it("plans secrets-directory-invalid as fix-permissions", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".orbit-secrets"), 0o755);

    const result = runRepair(targetDir, ["--plan"]);

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(result.stdout).toContain(
      "plan action=fix-permissions resolves=secrets-directory-invalid mutation=reversible backup=not-required",
    );
  });

  it("plans secret-permissions as fix-permissions", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);

    const result = runRepair(targetDir, ["--plan"]);

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(result.stdout).toContain(
      "plan action=fix-permissions resolves=secret-permissions mutation=reversible backup=not-required",
    );
  });

  it("plans a missing non-database secret as regenerate-secret (no backup needed)", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));

    const result = runRepair(targetDir, ["--plan"]);

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(result.stdout).toContain(
      "plan action=regenerate-secret resolves=secret-missing mutation=reversible backup=not-required",
    );
  });

  it("plans a missing postgres-password as regenerate-secret when no volume is retained", () => {
    const targetDir = makeFixture();
    rmSync(join(targetDir, ".orbit-secrets", "postgres-password"));

    // No `volumes` option passed to the docker shim: nothing is retained.
    const result = runRepair(targetDir, ["--plan"]);

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(result.stdout).toContain(
      "plan action=regenerate-secret resolves=secret-missing mutation=reversible backup=not-required",
    );
    expect(result.stdout).not.toContain("rotate-database-credential");
  });

  it("plans a missing postgres-password as rotate-database-credential (never regenerate-secret) when the volume is retained — the #261 fixed-project collision", () => {
    const targetDir = makeFixture();
    rmSync(join(targetDir, ".orbit-secrets", "postgres-password"));

    const result = runRepair(targetDir, ["--plan"], { volumes: ["repairtest_orbit-db-data"] });

    expect(result.status, result.stderr + result.stdout).toBe(3);
    const planLines = lines(result.stdout).filter((line) => line.startsWith("plan action="));
    expect(planLines).toEqual([
      "plan action=rotate-database-credential resolves=secret-missing mutation=credential-rotation backup=required target=postgres-password rollback=credential-checkpoint expect=authentication-restored",
      "plan action=rotate-database-credential resolves=volume-retained-without-credentials mutation=credential-rotation backup=required target=database-volume rollback=credential-checkpoint expect=authentication-restored",
    ]);
    expect(result.stdout).not.toContain("regenerate-secret");
    expect(lines(result.stdout).at(-1)).toBe("plan result=ready actions=2 manual=0");
  });

  it("plans volume-retained-without-credentials as rotate-database-credential when the secrets directory itself is invalid", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".orbit-secrets"), 0o755);

    const result = runRepair(targetDir, ["--plan"], { volumes: ["repairtest_orbit-db-data"] });

    expect(result.stdout).toContain(
      "plan action=rotate-database-credential resolves=volume-retained-without-credentials mutation=credential-rotation backup=required",
    );
    // secrets-directory-invalid suppresses the individual secret-missing check
    // (see repair.sh Step 3), so only one rotate-database-credential line
    // appears here, alongside the fix-permissions line for the directory itself.
    expect(result.stdout).toContain(
      "plan action=fix-permissions resolves=secrets-directory-invalid mutation=reversible backup=not-required",
    );
  });

  // --- ADR-0014 decision 5's second retention guard: document-kek plans as
  // manual, never regenerate-secret, when a document volume is retained ----

  it("plans a missing document-kek as manual (never regenerate-secret) when a document volume is retained", () => {
    const targetDir = makeFixture();
    rmSync(join(targetDir, ".orbit-secrets", "document-kek"));

    const result = runRepair(targetDir, ["--plan"], { volumes: ["repairtest_orbit-documents-data"] });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    const planLines = lines(result.stdout).filter((line) => line.startsWith("plan action="));
    expect(planLines).toEqual([
      "plan action=manual resolves=secret-missing mutation=none backup=not-required target=document-kek rollback=not-required expect=operator-action",
      "plan action=manual resolves=document-volume-retained-without-key mutation=none backup=not-required target=document-volume rollback=not-required expect=operator-action",
    ]);
    expect(result.stdout).not.toContain("regenerate-secret");
    expect(result.stderr).toContain("manual step:");
    expect(result.stderr).toContain("document-kek");
    expect(lines(result.stdout).at(-1)).toBe("plan result=manual-required actions=0 manual=2");
  });

  it("plans a missing document-kek as regenerate-secret when no document volume is retained", () => {
    const targetDir = makeFixture();
    rmSync(join(targetDir, ".orbit-secrets", "document-kek"));

    // No `volumes` option passed to the docker shim: nothing is retained.
    const result = runRepair(targetDir, ["--plan"]);

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(result.stdout).toContain(
      "plan action=regenerate-secret resolves=secret-missing mutation=reversible backup=not-required",
    );
    expect(result.stdout).not.toContain("document-volume-retained-without-key");
    expect(result.stdout).not.toContain("action=manual");
  });

  it("does not cross-wire the two retention guards in planning: a retained document volume never routes postgres-password away from regenerate-secret, and a retained database volume never routes document-kek to manual", () => {
    const targetDir = makeFixture();
    rmSync(join(targetDir, ".orbit-secrets", "postgres-password"));
    rmSync(join(targetDir, ".orbit-secrets", "document-kek"));

    const result = runRepair(targetDir, ["--plan"], {
      volumes: ["repairtest_orbit-documents-data"],
    });

    expect(result.stdout).toContain(
      "plan action=regenerate-secret resolves=secret-missing mutation=reversible backup=not-required",
    );
    expect(result.stdout).not.toContain("rotate-database-credential");

    const targetDir2 = makeFixture();
    rmSync(join(targetDir2, ".orbit-secrets", "postgres-password"));
    rmSync(join(targetDir2, ".orbit-secrets", "document-kek"));

    const result2 = runRepair(targetDir2, ["--plan"], {
      volumes: ["repairtest_orbit-db-data"],
    });

    expect(result2.stdout).toContain(
      "plan action=rotate-database-credential resolves=secret-missing mutation=credential-rotation backup=required",
    );
    const planLines2 = lines(result2.stdout).filter((line) => line.startsWith("plan action="));
    // document-kek is still missing but no document volume is retained, so it
    // still regenerates safely — never manual.
    expect(planLines2).toContain(
      "plan action=regenerate-secret resolves=secret-missing mutation=reversible backup=not-required target=document-kek rollback=not-required expect=secret-recreated",
    );
    expect(result2.stdout).not.toContain("action=manual");
  });

  it("plans database-credential-mismatch as rotate-database-credential — the motivating #261 failure", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--plan"], { db: { present: true, ready: true, authResult: "mismatch" } });

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(result.stdout).toContain(
      "plan action=rotate-database-credential resolves=database-credential-mismatch mutation=credential-rotation backup=required",
    );
  });

  it("plans application-unhealthy as restart-services", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--plan"], { app: { present: true, health: "unhealthy" } });

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(result.stdout).toContain(
      "plan action=restart-services resolves=application-unhealthy mutation=service-restart backup=not-required",
    );
  });

  it("plans stale-container as restart-services", () => {
    const targetDir = makeFixture();
    const pinned = `ghcr.io/tomlawesome/orbit@sha256:${"a".repeat(64)}`;
    const running = `ghcr.io/tomlawesome/orbit@sha256:${"b".repeat(64)}`;
    writeDigestPinnedEnv(targetDir, pinned);

    const result = runRepair(targetDir, ["--plan"], { app: { present: true, image: running, health: "healthy" } });

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(result.stdout).toContain(
      "plan action=restart-services resolves=stale-container mutation=service-restart backup=not-required",
    );
  });

  it("plans configuration-incomplete as rerun-configuration (no mutation)", () => {
    const targetDir = makeFixture();
    writeFileSync(
      join(targetDir, ".env-orbit"),
      `ORBIT_IMAGE=${FIXTURE_IMAGE}\n`,
    );
    chmodSync(join(targetDir, ".env-orbit"), 0o600);

    const result = runRepair(targetDir, ["--plan"]);

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(result.stdout).toContain(
      "plan action=rerun-configuration resolves=configuration-incomplete mutation=none backup=not-required",
    );
  });

  it("plans configuration-invalid as rerun-configuration (no mutation)", () => {
    const targetDir = makeFixture();
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(targetDir, ["--plan"]);

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(result.stdout).toContain(
      "plan action=rerun-configuration resolves=configuration-invalid mutation=none backup=not-required",
    );
  });

  it("plans configuration-migration-interrupted as the safe restore-transaction batch (ADR-0014 decision 7, issue #529)", () => {
    const targetDir = makeFixture();
    const goodEnv = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    writeFileSync(join(targetDir, ".env-orbit.orbit-config.rollback"), goodEnv);
    chmodSync(join(targetDir, ".env-orbit.orbit-config.rollback"), 0o600);
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(targetDir, ["--plan"]);

    expect(result.status, result.stderr + result.stdout).toBe(3);
    expect(result.stdout).toContain(
      "plan action=restore-transaction resolves=configuration-migration-interrupted mutation=reversible backup=required",
    );
    expect(result.stdout).not.toContain("rerun-configuration");
  });

  // --- manual-class findings: no safe automatic action -----------------

  const manualScenarios = [
    {
      name: "managed-file-missing",
      resolves: "managed-file-missing",
      setup: (targetDir) => rmSync(join(targetDir, ".env-orbit")),
      dockerOptions: {},
      withConfigure: false,
    },
    {
      name: "managed-file-symlink",
      resolves: "managed-file-symlink",
      setup: (targetDir) => {
        const realFile = join(targetDir, "real-env-orbit");
        writeFileSync(realFile, "APP_URL=https://orbit.repair-test.internal\n");
        chmodSync(realFile, 0o600);
        rmSync(join(targetDir, ".env-orbit"));
        symlinkSync(realFile, join(targetDir, ".env-orbit"));
      },
      dockerOptions: {},
      withConfigure: false,
    },
    {
      name: "compose-interpolation-failed",
      resolves: "compose-interpolation-failed",
      setup: () => {},
      dockerOptions: { composeFails: true },
      withConfigure: true,
    },
    {
      name: "container-foreign-owner",
      resolves: "container-foreign-owner",
      setup: () => {},
      dockerOptions: { containers: [{ id: "0123456789ab", service: "not-an-orbit-service" }] },
      withConfigure: true,
    },
    {
      name: "database-unreachable",
      resolves: "database-unreachable",
      setup: () => {},
      // #1535: database-unreachable is a running database that is not ready.
      dockerOptions: { db: { present: true, ready: false } },
      withConfigure: true,
    },
    {
      name: "database-schema-mismatch",
      resolves: "database-schema-mismatch",
      setup: () => {},
      dockerOptions: {
        app: {
          present: true,
          health: "unhealthy",
          log: "ERROR orbit migrations startup.migration state=exhausted reason=database_mismatch action=attach_matching_database impact=migration_blocked",
        },
      },
      withConfigure: true,
    },
    {
      // issue #528 slice B.
      name: "migration-failed",
      resolves: "migration-failed",
      setup: () => {},
      dockerOptions: {
        app: {
          present: true,
          health: "unhealthy",
          log: "ERROR orbit migrations startup.migration state=exhausted reason=migration_failed impact=migration_blocked",
        },
      },
      withConfigure: true,
    },
    {
      // issue #528 slice C.
      name: "image-identity-mismatch",
      resolves: "image-identity-mismatch",
      setup: (targetDir) => writeDigestPinnedEnv(targetDir, `ghcr.io/tomlawesome/orbit@sha256:${"a".repeat(64)}`),
      dockerOptions: {
        app: { present: true, image: `ghcr.io/tomlawesome/orbit@sha256:${"a".repeat(64)}`, health: "healthy" },
        appImageId: "sha256:" + "1".repeat(64),
        imageInspect: { present: true, id: "sha256:" + "2".repeat(64) },
      },
      withConfigure: true,
    },
    // Note: unrelated-resource-present and docker-unavailable are
    // deliberately NOT in this table — both are always info-severity
    // findings under --check, and the severity gate (see the "Severity
    // gate" section of the --plan header comment) means an info-severity
    // finding is never planned at all, not even as `action=manual`. See
    // the dedicated "severity gate" tests below instead.
  ];

  for (const scenario of manualScenarios) {
    it(`plans ${scenario.name} as manual, with a matching stderr manual-step line`, () => {
      const targetDir = makeFixture({ withConfigure: scenario.withConfigure });
      scenario.setup(targetDir);

      const result = runRepair(targetDir, ["--plan"], scenario.dockerOptions);

      expect(result.stdout).toContain(
        `plan action=manual resolves=${scenario.resolves} mutation=none backup=not-required`,
      );
      expect(result.stderr).toContain(`resolves=${scenario.resolves}`);
      expect(result.stderr.length).toBeGreaterThan(0);
    });
  }

  it("migration-failed's manual guidance cites the ADR-0004 recovery point, field-level only (no path/value)", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--plan"], {
      app: {
        present: true,
        health: "unhealthy",
        log: "reason=migration_failed",
      },
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stderr).toContain("resolves=migration-failed");
    expect(result.stderr.toLowerCase()).toContain("recovery point");
    expect(result.stderr).not.toContain(targetDir);
    expect(result.stderr).not.toContain(".env-orbit");
  });

  // --- severity gate: info-severity findings are never planned ----------
  //
  // --check itself never lets an info-severity finding (docker-unavailable,
  // unrelated-resource-present) make the deployment anything other than
  // `healthy` (exit 0). --plan must not contradict that verdict for the
  // identical state: an info-only diagnosis must also come back
  // `result=empty` / exit 0, not `manual-required` / exit 4.

  it("plans docker-unavailable (info-only) as an empty plan, exit 0 — matches --check's healthy verdict for the same state", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--plan"], { unavailable: true });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(lines(result.stdout)).toEqual(["plan result=empty actions=0 manual=0"]);
    expect(result.stdout).not.toContain("docker-unavailable");
    expect(result.stderr).toBe("");
  });

  it("plans unrelated-resource-present (info-only) as an empty plan, exit 0 — matches --check's healthy verdict for the same state", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--plan"], { volumes: ["someother_orbit-db-data"] });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(lines(result.stdout)).toEqual(["plan result=empty actions=0 manual=0"]);
    expect(result.stdout).not.toContain("unrelated-resource-present");
    expect(result.stderr).toBe("");
  });

  it("plans only the fail-severity finding when an info-severity and a fail-severity finding are both present", () => {
    const targetDir = makeFixture();
    // unrelated-resource-present (info, from the mismatched-project volume)
    // alongside database-unreachable (fail, from an orbit-db container that
    // is running but not ready, #1535): only the fail-severity finding should
    // be planned.
    const result = runRepair(targetDir, ["--plan"], {
      volumes: ["someother_orbit-db-data"],
      db: { present: true, ready: false },
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(lines(result.stdout)).toEqual([
      "plan action=manual resolves=database-unreachable mutation=none backup=not-required target=database rollback=not-required expect=operator-action",
      "plan result=manual-required actions=0 manual=1",
    ]);
    expect(result.stdout).not.toContain("unrelated-resource-present");
  });

  // --- exit-code semantics: 3 = at least one automatic action planned, --
  // --- 4 = findings exist but none of them has an automatic action ------

  it("exits 3 (plan-available) when automatic actions and manual findings are both present", () => {
    const targetDir = makeFixture();
    // staging-evidence-present -> restore-transaction (automatic) alongside
    // database-unreachable -> manual (no automatic action).
    mkdirSync(join(targetDir, ".orbit-install-staging.xyz"), { mode: 0o700 });

    // The database volume is kept (#1804 point 5): without it an absent
    // database container also raises database-volume-missing, a second manual.
    const result = runRepair(targetDir, ["--plan"], { db: { present: false }, volumes: ["repairtest_orbit-db-data"] });

    expect(result.status, result.stderr + result.stdout).toBe(3);
    const summary = lines(result.stdout).at(-1);
    expect(summary).toBe("plan result=ready actions=1 manual=1");
  });

  it("exits 4 (unplannable-failures-present) when findings exist but none has an automatic action", () => {
    const targetDir = makeFixture();

    const result = runRepair(targetDir, ["--plan"], { db: { present: true, ready: false } });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(lines(result.stdout)).toEqual([
      "plan action=manual resolves=database-unreachable mutation=none backup=not-required target=database rollback=not-required expect=operator-action",
      "plan result=manual-required actions=0 manual=1",
    ]);
  });

  it("groups plan lines by the fixed class order regardless of discovery order", () => {
    const targetDir = makeFixture();
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));
    mkdirSync(join(targetDir, ".orbit-install-staging.xyz"), { mode: 0o700 });

    const result = runRepair(targetDir, ["--plan"], { composeFails: true });
    const resolvesClasses = lines(result.stdout)
      .filter((line) => line.startsWith("plan action="))
      .map((line) => line.match(/resolves=([a-z-]+)/u)[1]);

    expect(resolvesClasses).toEqual(["secret-missing", "staging-evidence-present", "compose-interpolation-failed"]);
  });

  it("never discloses a path, configured value, or secret on stdout or stderr under --plan", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".env-orbit"));

    const result = runRepair(targetDir, ["--plan"]);

    expect(result.stdout).not.toContain(targetDir);
    expect(result.stdout).not.toContain("repair-test-secret");
    expect(result.stdout).not.toContain(".env-orbit");
    expect(result.stderr).not.toContain(targetDir);
    expect(result.stderr).not.toContain(".env-orbit");
  });

  it("never leaks the postgres-password secret value on stdout, stderr, or any docker argv under --plan", () => {
    const distinctPassword = "Zx9-Very-Distinct-Postgres-Secret-Q7-Plan";
    const targetDir = makeFixture();
    writeFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), `${distinctPassword}\n`);
    chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o600);
    const logDir = scratchDir();
    const argvLogPath = join(logDir, "docker-argv.log");

    const result = runRepair(targetDir, ["--plan"], {
      db: { present: true, ready: true, authResult: "mismatch" },
      argvLogPath,
    });

    expect(result.stdout).not.toContain(distinctPassword);
    expect(result.stderr).not.toContain(distinctPassword);
    let argvLog = "";
    try {
      argvLog = readFileSync(argvLogPath, "utf8");
    } catch {
      argvLog = "";
    }
    expect(argvLog).not.toContain(distinctPassword);
  });
});

// ---------------------------------------------------------------------------
// --execute --safe-only (issue #261, slice 4 stage one)
// ---------------------------------------------------------------------------

function mode(path) {
  return (statSync(path).mode & 0o777).toString(8);
}

// Builds a leftover `.orbit-install-staging.*` directory shaped like
// install.sh's own prepare_rollback_area: rollback/original/<path>, mode
// 700 throughout. `envBackupLines`, when given, becomes the staged
// .env-orbit backup content restore-transaction should restore live.
// `committed`, when true, drops install.sh's own commit marker (issue #383
// finding 2) into the staging directory, marking it as belonging to an
// install that already succeeded rather than one that was interrupted.
function makeStagingTransaction(targetDir, { envBackupLines, committed = false } = {}) {
  const stagingDir = join(targetDir, ".orbit-install-staging.abc123");
  const originalDir = join(stagingDir, "rollback", "original");
  mkdirSync(originalDir, { recursive: true, mode: 0o700 });
  chmodSync(stagingDir, 0o700);
  chmodSync(join(stagingDir, "rollback"), 0o700);
  chmodSync(originalDir, 0o700);
  // #2010: a whole copy carries its completion sign.
  writeFileSync(join(stagingDir, "rollback", "original.whole"), "", { mode: 0o600 });
  if (envBackupLines) {
    writeFileSync(join(originalDir, ".env-orbit"), envBackupLines.join("\n") + "\n");
    chmodSync(join(originalDir, ".env-orbit"), 0o600);
  }
  if (committed) {
    writeFileSync(join(stagingDir, "committed"), "");
  }
  return stagingDir;
}

describe("scripts/repair.sh --execute --safe-only", () => {
  // --- usage / flag contract -------------------------------------------

  it("rejects --execute without --safe-only, explaining stage two is not implemented", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--execute"]);

    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
    expect(result.stderr).toContain("--safe-only");
    expect(result.stdout).toBe("");
  });

  it("rejects --safe-only without --execute", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--safe-only"]);

    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("rejects --execute --safe-only combined with --check", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--execute", "--safe-only", "--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("rejects --safe-only combined with --plan", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--plan", "--safe-only"]);

    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  // --- not-an-orbit-installation forces exit 5, same as --check/--plan --

  it("reports not-orbit-directory as a skipped manual action and forces exit 5", () => {
    const targetDir = scratchDir();
    mkdirSync(join(targetDir, "scripts"));
    writeFileSync(join(targetDir, "scripts", "repair.sh"), repairScriptSource);
    chmodSync(join(targetDir, "scripts", "repair.sh"), 0o755);

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.status, result.stderr + result.stdout).toBe(5);
    expect(lines(result.stdout)).toEqual([
      "execute action=manual resolves=not-orbit-directory result=skipped",
      "execution result=empty done=0 failed=0",
      "finding class=not-orbit-directory target=directory severity=fail",
      "diagnosis result=failed checked=1 skipped=19",
    ]);
  });

  // --- healthy / empty-plan case ------------------------------------------

  it("reports execution result=empty for a fully healthy target, exit 0", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(lines(result.stdout)).toEqual([
      "execution result=empty done=0 failed=0",
      "diagnosis result=healthy checked=20 skipped=0",
    ]);
  });

  // --- unactionable: a plan exists but nothing is in the safe set --------

  it("reports execution result=unactionable when every planned action is outside the safe set, without prompting", () => {
    const targetDir = makeFixture();
    const before = treeSnapshot(targetDir);

    const result = runRepair(targetDir, ["--execute", "--safe-only"], { db: { present: true, ready: false } });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("execute action=manual resolves=database-unreachable result=skipped");
    expect(result.stdout).toContain("execution result=unactionable done=0 failed=0");
    expect(result.stdout).not.toContain("plan action=");
    expect(result.stdout).not.toContain("prompt");
    expect(treeSnapshot(targetDir)).toBe(before);
  });

  // --- automation contract: non-interactive proceeds without any prompt --

  it("proceeds without any confirmation preview or prompt line under non-interactive automation", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.stdout).not.toContain("plan action=");
    expect(result.stdout).not.toContain("prompt");
    expect(result.stdout).toContain("execute action=fix-permissions resolves=managed-file-permissions result=done");
    expect(mode(join(targetDir, ".env-orbit"))).toBe("600");
  });

  // --- fix-permissions ------------------------------------------------------

  it("fix-permissions: chmods a loosely-permissioned .env-orbit back to 600", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("execute action=fix-permissions resolves=managed-file-permissions result=done");
    expect(result.stdout).toContain("execution result=complete done=1 failed=0");
    expect(mode(join(targetDir, ".env-orbit"))).toBe("600");
  });

  it("fix-permissions: chmods a loosely-permissioned secret file back to 600", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.stdout).toContain("execute action=fix-permissions resolves=secret-permissions result=done");
    expect(mode(join(targetDir, ".orbit-secrets", "postgres-password"))).toBe("600");
  });

  it("fix-permissions: chmods a loosely-permissioned .orbit-secrets directory back to 700", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".orbit-secrets"), 0o755);

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.stdout).toContain(
      "execute action=fix-permissions resolves=secrets-directory-invalid result=done",
    );
    expect(mode(join(targetDir, ".orbit-secrets"))).toBe("700");
  });

  it("fix-permissions: refuses to chmod through a symlinked secret, reporting failed and leaving the symlink untouched", () => {
    const targetDir = makeFixture({ withConfigure: false });
    const realTarget = join(targetDir, "real-secret-target");
    writeFileSync(realTarget, "outside-content");
    chmodSync(realTarget, 0o600);
    rmSync(join(targetDir, ".orbit-secrets", "postgres-password"));
    symlinkSync(realTarget, join(targetDir, ".orbit-secrets", "postgres-password"));

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("execute action=fix-permissions resolves=secret-permissions result=failed");
    expect(result.stdout).toContain("execution result=failed done=0 failed=1");
    const linkStat = statSync(join(targetDir, ".orbit-secrets", "postgres-password"), { throwIfNoEntry: false });
    expect(linkStat).toBeTruthy();
    expect(
      spawnSync("test", ["-L", join(targetDir, ".orbit-secrets", "postgres-password")]).status,
    ).toBe(0);
  });

  // --- restore-transaction ---------------------------------------------------

  it("restore-transaction: restores a staged prior .env-orbit over the current live copy and removes the staging directory on success", () => {
    const targetDir = makeFixture({ withConfigure: false });
    makeStagingTransaction(targetDir, {
      envBackupLines: [
        "APP_URL=https://orbit.old-good-state.internal",
        "ORBIT_IMAGE=orbit-local:oldgood",
        "COMPOSE_PROJECT_NAME=repairtest",
      ],
    });

    // O2-S1: restoring .env-orbit from a staging snapshot is never
    // automatic (see the "live secrets are never restored automatically"
    // tests below) — explicitly
    // confirm via the machine-prompt channel, exactly like the dangerous
    // batch's own never-automatable approval.
    const result = runRepair(targetDir, ["--execute", "--safe-only"], {}, {
      env: { ORBIT_REPAIR_PROMPTS: "machine" },
      input: "y\n",
    });

    expect(result.stdout).toContain(
      "execute action=restore-transaction resolves=staging-evidence-present result=done",
    );
    const restoredEnv = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    expect(restoredEnv).toContain("APP_URL=https://orbit.old-good-state.internal");
    expect(restoredEnv).toContain("ORBIT_IMAGE=orbit-local:oldgood");
    expect(mode(join(targetDir, ".env-orbit"))).toBe("600");
    expect(spawnSync("bash", ["-c", `ls -d '${targetDir}'/.orbit-install-staging.* 2>/dev/null`], { encoding: "utf8" }).stdout).toBe(
      "",
    );
  });

  it("restore-transaction: removes a live managed path that has no staged backup (created by the interrupted transaction)", () => {
    const targetDir = makeFixture({ withConfigure: false });
    makeStagingTransaction(targetDir, {
      envBackupLines: ["APP_URL=https://orbit.old-good-state.internal", "COMPOSE_PROJECT_NAME=repairtest"],
    });
    // docker-compose.mail.yml exists live but was never backed up: per
    // install.sh's own managed_was_present bookkeeping, that means it did
    // not exist before the interrupted transaction and must be removed.
    writeFileSync(join(targetDir, "docker-compose.mail.yml"), "services: {}\n");

    // O2-S1: this staging snapshot also carries a backup of .env-orbit
    // (envBackupLines above), so this restore needs explicit confirmation
    // too — see this test's sibling above.
    const result = runRepair(targetDir, ["--execute", "--safe-only"], {}, {
      env: { ORBIT_REPAIR_PROMPTS: "machine" },
      input: "y\n",
    });

    expect(result.stdout).toContain(
      "execute action=restore-transaction resolves=staging-evidence-present result=done",
    );
    expect(statSync(join(targetDir, "docker-compose.mail.yml"), { throwIfNoEntry: false })).toBeFalsy();
  });

  // --- restore-transaction: live secrets are never restored automatically ---
  // The guard do_restore_transaction runs when the staging snapshot carries a
  // backup of .env-orbit or .orbit-secrets (the "dedicated" tests the three
  // comments above point at).

  it("restore-transaction: refuses to restore a live .env-orbit unattended, leaving the live file and the staging directory untouched", () => {
    const targetDir = makeFixture({ withConfigure: false });
    const stagingDir = makeStagingTransaction(targetDir, {
      envBackupLines: ["APP_URL=https://orbit.old-good-state.internal", "COMPOSE_PROJECT_NAME=repairtest"],
    });
    const liveBefore = readFileSync(join(targetDir, ".env-orbit"), "utf8");

    // No terminal, no ORBIT_REPAIR_PROMPTS=machine: the --safe-only automation path.
    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.stderr).toContain("this is never automatic");
    expect(result.stdout).not.toContain("execute action=restore-transaction resolves=staging-evidence-present result=done");
    expect(readFileSync(join(targetDir, ".env-orbit"), "utf8")).toBe(liveBefore);
    expect(statSync(stagingDir).isDirectory()).toBe(true);
  });

  it("restore-transaction: a confirmed restore keeps the live .env-orbit as a dated .pre-restore copy rather than deleting it", () => {
    const targetDir = makeFixture({ withConfigure: false });
    makeStagingTransaction(targetDir, {
      envBackupLines: ["APP_URL=https://orbit.old-good-state.internal", "COMPOSE_PROJECT_NAME=repairtest"],
    });
    const liveBefore = readFileSync(join(targetDir, ".env-orbit"), "utf8");

    const result = runRepair(targetDir, ["--execute", "--safe-only"], {}, {
      env: { ORBIT_REPAIR_PROMPTS: "machine" },
      input: "y\n",
    });

    expect(result.stdout).toContain("execute action=restore-transaction resolves=staging-evidence-present result=done");
    const kept = readdirSync(targetDir).filter((name) => name.startsWith(".env-orbit.pre-restore."));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(targetDir, kept[0]), "utf8")).toBe(liveBefore);
  });

  it("restore-transaction: self-restores every path it already touched and leaves the staging directory intact when a later path fails", () => {
    const targetDir = makeFixture({ withConfigure: false });
    const stagingDir = makeStagingTransaction(targetDir, {
      envBackupLines: ["APP_URL=https://orbit.old-good-state.internal", "COMPOSE_PROJECT_NAME=repairtest"],
    });
    // Stage a backup for scripts/configure.sh too (so it's a path this
    // action will also try to touch), then make the live scripts/
    // directory read-only so removing scripts/configure.sh fails partway
    // through the same restore-transaction action, after .env-orbit (which
    // sorts first in the fixed allowlist) has already been replaced.
    mkdirSync(join(stagingDir, "rollback", "original", "scripts"), { recursive: true, mode: 0o700 });
    writeFileSync(join(stagingDir, "rollback", "original", "scripts", "configure.sh"), configureScriptSource);
    chmodSync(join(stagingDir, "rollback", "original", "scripts", "configure.sh"), 0o600);
    const beforeEnv = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    chmodSync(join(targetDir, "scripts"), 0o555);

    let result;
    try {
      result = runRepair(targetDir, ["--execute", "--safe-only"]);
    } finally {
      chmodSync(join(targetDir, "scripts"), 0o755);
    }

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain(
      "execute action=restore-transaction resolves=staging-evidence-present result=failed",
    );
    expect(result.stdout).toContain("execution result=failed done=0 failed=1");
    expect(readFileSync(join(targetDir, ".env-orbit"), "utf8")).toBe(beforeEnv);
    expect(
      spawnSync("bash", ["-c", `ls -d '${targetDir}'/.orbit-install-staging.* 2>/dev/null`], { encoding: "utf8" }).stdout,
    ).not.toBe("");
  });

  // issue #383 finding 2: a leftover `.orbit-install-staging.*` directory is
  // not necessarily evidence of an INTERRUPTED transaction — install.sh only
  // starts the long image-pull/health-wait phase after its own transaction
  // has already committed, and a host crash during that phase can leave
  // staging behind next to a successfully installed deployment. Before this
  // fix, restore-transaction could not tell the two cases apart and would
  // silently revert a completed install/update back to the pre-update
  // files. The worst-case variant the verifier reproduced: a path with no
  // staged backup (`.orbit-secrets`, exactly what a first-time install's own
  // bookkeeping produces for a brand-new secrets directory) was treated as
  // "created by the interrupted transaction" and deleted outright, with only
  // a private recovery copy — cleaned up before the run even finished —
  // ever holding a copy. install.sh now writes a `committed` marker into the
  // staging directory at the moment its own transaction commits; repair.sh
  // must refuse restore-transaction outright whenever that marker is
  // present, touching nothing.
  it("finding 2 (issue #383): refuses restore-transaction outright when the staging directory is marked committed, and .orbit-secrets survives untouched", () => {
    const targetDir = makeFixture({ withConfigure: false });
    // Mirrors the verifier's worst-case repro: .orbit-secrets has NO staged
    // backup under rollback/original (exactly what a fresh install's own
    // prepare_rollback_area records for a brand-new secrets directory —
    // managed_was_present=0), so an interrupted-transaction reading of this
    // same staging directory would treat it as "created by the transaction"
    // and remove it.
    makeStagingTransaction(targetDir, {
      envBackupLines: ["APP_URL=https://orbit.old-good-state.internal", "COMPOSE_PROJECT_NAME=repairtest"],
      committed: true,
    });
    const beforeEnv = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    const beforeSecretNames = readdirSync(join(targetDir, ".orbit-secrets")).sort();
    const beforePostgresPassword = readFileSync(
      join(targetDir, ".orbit-secrets", "postgres-password"),
      "utf8",
    );

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain(
      "execute action=restore-transaction resolves=staging-evidence-present result=failed",
    );
    expect(result.stdout).toContain("execution result=failed done=0 failed=1");
    // Loud, not silent: an operator running this must be told why, on
    // stderr (stdout stays enum-only per the stdout contract).
    expect(result.stderr).toContain("refusing restore-transaction");
    expect(result.stderr).toContain("committed");
    expect(result.stderr).not.toBe("");

    // Nothing was touched: the completed install's .env-orbit is untouched...
    expect(readFileSync(join(targetDir, ".env-orbit"), "utf8")).toBe(beforeEnv);
    // ...and — the critical regression — .orbit-secrets was never deleted.
    expect(existsSync(join(targetDir, ".orbit-secrets"))).toBe(true);
    expect(readdirSync(join(targetDir, ".orbit-secrets")).sort()).toEqual(beforeSecretNames);
    expect(readFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), "utf8")).toBe(
      beforePostgresPassword,
    );
    expect(mode(join(targetDir, ".orbit-secrets"))).toBe("700");
    // The staging directory itself is left in place for manual review, not
    // silently swallowed either.
    expect(
      spawnSync("bash", ["-c", `ls -d '${targetDir}'/.orbit-install-staging.* 2>/dev/null`], { encoding: "utf8" })
        .stdout,
    ).not.toBe("");
  });

  // #1834 slice 4: the engine's staging folder (rollback/original) is removed
  // only after restore-transaction has succeeded, or when the live files match
  // its contents byte for byte; otherwise it is kept and named.
  const stagingLeft = (targetDir) =>
    spawnSync("bash", ["-c", `ls -d '${targetDir}'/.orbit-install-staging.* 2>/dev/null`], { encoding: "utf8" }).stdout;
  // Repair's fixed allowlist (restore_transaction_paths in repair.sh).
  const RESTORE_TRANSACTION_PATHS = [
    "docker-compose.yml", "docker-compose.mail.yml", "docker-compose.kek-rotation.yml", "docker-compose.no-document-key.yml",
    "docker-compose.scanner-off.yml", ".env-orbit.example", "config/tika-config.json", "scripts/configure.sh",
    "scripts/installer-ui.sh", "scripts/backup.sh", "scripts/restore.sh", "scripts/repair.sh",
    "scripts/export-recovery-bundle.sh", "scripts/import-recovery-bundle.sh", "scripts/end-maintenance.sh", "scripts/start-maintenance.sh", "update.sh",
    ".env-orbit", ".orbit-secrets", ".orbit-files",
  ];
  // A staging folder whose rollback/original holds a `cp -a` copy (bytes and modes) of every
  // allowlisted path that exists live, so none of them reads as created by the transaction.
  // `omit` leaves those paths without a saved original.
  function makeMatchingStaging(targetDir, { committed, omit = [] }) {
    const stagingDir = makeStagingTransaction(targetDir, { committed });
    const original = join(stagingDir, "rollback", "original");
    for (const path of RESTORE_TRANSACTION_PATHS) {
      if (omit.includes(path) || !existsSync(join(targetDir, path))) continue;
      mkdirSync(dirname(join(original, path)), { recursive: true });
      const copied = spawnSync("cp", ["-a", "--", join(targetDir, path), join(original, path)], { encoding: "utf8" });
      expect(copied.status, copied.stderr).toBe(0);
    }
    chmodSync(original, 0o700);
    return stagingDir;
  }
  const liveState = (targetDir) => ({
    env: readFileSync(join(targetDir, ".env-orbit"), "utf8"),
    compose: readFileSync(join(targetDir, "docker-compose.yml"), "utf8"),
    secrets: readdirSync(join(targetDir, ".orbit-secrets")).sort(),
    postgres: readFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), "utf8"),
  });

  it("slice 4 (#1834): a staging folder marked committed whose originals match the live files byte for byte is removed, and nothing live changes", () => {
    const targetDir = makeFixture({ withConfigure: false });
    makeMatchingStaging(targetDir, { committed: true });
    const before = liveState(targetDir);

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("execute action=restore-transaction resolves=staging-evidence-present result=done");
    expect(stagingLeft(targetDir)).toBe("");
    expect(liveState(targetDir)).toEqual(before);
    expect(readdirSync(targetDir).filter((name) => name.includes(".pre-restore."))).toEqual([]);
  });

  // #1985: an update's commit moves rollback/original to orbit-install-backups/<stamp>/files, so an update killed after
  // its commit and before dispose leaves a committed staging folder whose rollback/ holds no original/.
  it("#1985: a staging folder marked committed with no rollback/original (the previous files were kept elsewhere) is removed, and nothing live changes", () => {
    const targetDir = makeFixture({ withConfigure: false });
    const stagingDir = join(targetDir, ".orbit-install-staging.abc123");
    mkdirSync(join(stagingDir, "rollback"), { recursive: true, mode: 0o700 });
    chmodSync(stagingDir, 0o700);
    chmodSync(join(stagingDir, "rollback"), 0o700);
    writeFileSync(join(stagingDir, "committed"), "");
    const before = liveState(targetDir);

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("execute action=restore-transaction resolves=staging-evidence-present result=done");
    expect(stagingLeft(targetDir)).toBe("");
    expect(liveState(targetDir)).toEqual(before);
    expect(readdirSync(targetDir).filter((name) => name.includes(".pre-restore."))).toEqual([]);
  });

  it("slice 4 (#1834): an unmarked staging folder whose originals match the live files byte for byte is removed unattended, with no restore and no .pre-restore copy", () => {
    const targetDir = makeFixture({ withConfigure: false });
    makeMatchingStaging(targetDir, { committed: false });
    const before = liveState(targetDir);

    // No terminal, no ORBIT_REPAIR_PROMPTS: nothing would be restored, so nothing needs confirming.
    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("execute action=restore-transaction resolves=staging-evidence-present result=done");
    expect(result.stderr).not.toContain("this is never automatic");
    expect(stagingLeft(targetDir)).toBe("");
    expect(liveState(targetDir)).toEqual(before);
    expect(readdirSync(targetDir).filter((name) => name.includes(".pre-restore."))).toEqual([]);
  });

  it("slice 4 (#1834): a committed staging folder whose originals differ from the live files is kept, and the run names it", () => {
    const targetDir = makeFixture({ withConfigure: false });
    const stagingDir = makeStagingTransaction(targetDir, {
      envBackupLines: ["APP_URL=https://orbit.old-good-state.internal", "COMPOSE_PROJECT_NAME=repairtest"],
      committed: true,
    });
    const result = runRepair(targetDir, ["--execute", "--safe-only"]);
    expect(result.stdout).toContain("execute action=restore-transaction resolves=staging-evidence-present result=failed");
    expect(statSync(stagingDir).isDirectory()).toBe(true);
    expect(result.stderr).toContain(".orbit-install-staging.abc123");
  });

  it("slice 4 (#1834): one differing original is enough to keep an unmarked staging folder when the restore is not confirmed", () => {
    const targetDir = makeFixture({ withConfigure: false });
    const stagingDir = makeMatchingStaging(targetDir, { committed: false });
    writeFileSync(join(stagingDir, "rollback", "original", ".env-orbit"), "APP_URL=https://orbit.old-good-state.internal\n");
    chmodSync(join(stagingDir, "rollback", "original", ".env-orbit"), 0o600);
    const result = runRepair(targetDir, ["--execute", "--safe-only"]);
    expect(result.stdout).not.toContain("execute action=restore-transaction resolves=staging-evidence-present result=done");
    expect(statSync(stagingDir).isDirectory()).toBe(true);
    expect(result.stderr).toContain(".orbit-install-staging.abc123");
  });

  // Review of a7aa25e5 (#1834 slice 4): the byte-match removal is not a match when an engine
  // transaction may be live, when a live managed path has no saved original, or when a mode differs.
  const hasStaging = (targetDir) => stagingLeft(targetDir) !== "";

  it("slice 4 review: a matching staging folder is kept and named while the deploy lock (.orbit-engine.lock) is freshly held by another run", () => {
    const targetDir = makeFixture({ withConfigure: false });
    makeMatchingStaging(targetDir, { committed: true });
    // What acquireDeployLock leaves while its holder runs: an O_EXCL file naming the holder, written just now.
    writeFileSync(join(targetDir, ".orbit-engine.lock"), "4242:another-run\n", { mode: 0o600 });
    const result = runRepair(targetDir, ["--execute", "--safe-only"]);
    expect(result.stdout).not.toContain("execute action=restore-transaction resolves=staging-evidence-present result=done");
    expect(hasStaging(targetDir)).toBe(true);
    expect(result.stderr).toContain(".orbit-install-staging.abc123");
  });

  it("slice 4 review: a matching staging folder is kept and named while another process holds .orbit-engine.lock with flock", async () => {
    const targetDir = makeFixture({ withConfigure: false });
    makeMatchingStaging(targetDir, { committed: true });
    const lockPath = join(targetDir, ".orbit-engine.lock");
    const holder = spawn("flock", ["--exclusive", lockPath, "bash", "-c", "echo held; sleep 60"], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise((resolve, reject) => {
        holder.stdout.once("data", resolve);
        holder.once("exit", () => reject(new Error("the flock holder exited before taking the lock")));
      });
      const result = runRepair(targetDir, ["--execute", "--safe-only"]);
      expect(result.stdout).not.toContain("execute action=restore-transaction resolves=staging-evidence-present result=done");
      expect(hasStaging(targetDir)).toBe(true);
      expect(result.stderr).toContain(".orbit-install-staging.abc123");
    } finally {
      holder.kill("SIGKILL");
    }
  });

  it("slice 4 review: a live docker-compose.mail.yml with no saved original is not a match: a committed folder is refused as before and nothing is removed", () => {
    const targetDir = makeFixture({ withConfigure: false });
    makeMatchingStaging(targetDir, { committed: true });
    writeFileSync(join(targetDir, "docker-compose.mail.yml"), "services: {}\n");
    const result = runRepair(targetDir, ["--execute", "--safe-only"]);
    expect(result.stdout).toContain("execute action=restore-transaction resolves=staging-evidence-present result=failed");
    expect(result.stderr).toContain("refusing restore-transaction");
    expect(hasStaging(targetDir)).toBe(true);
    expect(readFileSync(join(targetDir, "docker-compose.mail.yml"), "utf8")).toBe("services: {}\n");
  });

  it("slice 4 review: a live .orbit-secrets with no saved original is not a match: an unmarked folder takes the normal path (refused unattended) and nothing is removed", () => {
    const targetDir = makeFixture({ withConfigure: false });
    makeMatchingStaging(targetDir, { committed: false, omit: [".orbit-secrets"] });
    const before = liveState(targetDir);
    const result = runRepair(targetDir, ["--execute", "--safe-only"]);
    expect(result.stderr).toContain("this is never automatic");
    expect(result.stdout).not.toContain("execute action=restore-transaction resolves=staging-evidence-present result=done");
    expect(hasStaging(targetDir)).toBe(true);
    expect(liveState(targetDir)).toEqual(before);
  });

  it("slice 4 review: same bytes but a different mode is not a match: a committed folder is refused as before and kept", () => {
    const targetDir = makeFixture({ withConfigure: false });
    const stagingDir = makeMatchingStaging(targetDir, { committed: true });
    expect(mode(join(targetDir, ".env-orbit"))).toBe("600");
    chmodSync(join(stagingDir, "rollback", "original", ".env-orbit"), 0o644);
    const result = runRepair(targetDir, ["--execute", "--safe-only"]);
    expect(result.stdout).toContain("execute action=restore-transaction resolves=staging-evidence-present result=failed");
    expect(hasStaging(targetDir)).toBe(true);
    expect(result.stderr).toContain(".orbit-install-staging.abc123");
  });

  it("restore-transaction still restores normally when the staging directory has no commit marker (a genuinely interrupted transaction)", () => {
    const targetDir = makeFixture({ withConfigure: false });
    makeStagingTransaction(targetDir, {
      envBackupLines: ["APP_URL=https://orbit.old-good-state.internal", "COMPOSE_PROJECT_NAME=repairtest"],
      committed: false,
    });

    // O2-S1: explicit confirmation required — see the "live secrets are
    // never restored automatically" tests above.
    const result = runRepair(targetDir, ["--execute", "--safe-only"], {}, {
      env: { ORBIT_REPAIR_PROMPTS: "machine" },
      input: "y\n",
    });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain(
      "execute action=restore-transaction resolves=staging-evidence-present result=done",
    );
    expect(readFileSync(join(targetDir, ".env-orbit"), "utf8")).toContain(
      "APP_URL=https://orbit.old-good-state.internal",
    );
  });

  // --- restore-transaction (configuration-migration-interrupted boundary, ---
  // --- ADR-0014 decision 7, issue #529) ---------------------------------------

  it("restores the .orbit-config.rollback copy into .env-orbit, removes the rollback file, and ends healthy", () => {
    const targetDir = makeFixture();
    const goodEnv = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    writeFileSync(join(targetDir, ".env-orbit.orbit-config.rollback"), goodEnv);
    chmodSync(join(targetDir, ".env-orbit.orbit-config.rollback"), 0o600);
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain(
      "execute action=restore-transaction resolves=configuration-migration-interrupted result=done",
    );
    expect(readFileSync(join(targetDir, ".env-orbit"), "utf8")).toBe(goodEnv);
    expect(mode(join(targetDir, ".env-orbit"))).toBe("600");
    expect(existsSync(join(targetDir, ".env-orbit.orbit-config.rollback"))).toBe(false);
    expect(result.stdout).toContain("diagnosis result=healthy");
  });

  it("O-R4 review: a failing sync does not stop the .env-orbit rollback", () => {
    const targetDir = makeFixture();
    const goodEnv = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    writeFileSync(join(targetDir, ".env-orbit.orbit-config.rollback"), goodEnv);
    chmodSync(join(targetDir, ".env-orbit.orbit-config.rollback"), 0o600);
    chmodSync(join(targetDir, ".env-orbit"), 0o644);
    const shimDir = scratchDir();
    writeFileSync(join(shimDir, "sync"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(shimDir, "sync"), 0o755);

    const result = runRepair(targetDir, ["--execute", "--safe-only"], {}, { env: { PATH: `${shimDir}:${process.env.PATH}` } });

    expect(result.stdout).toContain(
      "execute action=restore-transaction resolves=configuration-migration-interrupted result=done",
    );
    expect(readFileSync(join(targetDir, ".env-orbit"), "utf8")).toBe(goodEnv);
    expect(existsSync(join(targetDir, ".env-orbit.orbit-config.rollback"))).toBe(false);
  });

  // O-S5 V3 "a root restore gives .env-orbit the folder's owner" and "a chown that fails on the staged copy leaves .env-orbit as it was" retired: #1857 S4 writes and renames as the owner through setpriv with no root chown. The first is covered by "the recovery folder, its evidence copy, the staged file, its rename ... run under setpriv" in repair-owner-writes-1857.test.mjs; the failure promise (.env-orbit as it was, reports failed) by "injected failure mid-restore" below.

  it("injected failure mid-restore: self-restores .env-orbit and reports failed (exit 4), leaving the rollback copy in place", () => {
    const targetDir = makeFixture();
    const goodEnv = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    writeFileSync(join(targetDir, ".env-orbit.orbit-config.rollback"), goodEnv);
    chmodSync(join(targetDir, ".env-orbit.orbit-config.rollback"), 0o600);
    // Content-incomplete rather than mode-644: mode 644 would ALSO trigger
    // managed-file-permissions/fix-permissions in the same safe batch, which
    // only touches the mode (not the content) and would confound this
    // test's done/failed count with an unrelated successful action.
    writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://orbit.repair-test.internal\n");
    chmodSync(join(targetDir, ".env-orbit"), 0o600);
    const beforeBrokenEnv = readFileSync(join(targetDir, ".env-orbit"), "utf8");

    // A failing `mv` ahead of the real one on PATH injects a failure at the
    // final same-filesystem rename step, after the live .env-orbit has
    // already been backed up into the private recovery directory — this
    // exercises the self-restore path, not a refusal before anything is
    // touched.
    const binDir = makeFakeBin({});
    writeFileSync(join(binDir, "mv"), "#!/usr/bin/env bash\nexit 1\n");
    chmodSync(join(binDir, "mv"), 0o755);
    const result = spawnSync("bash", [join(targetDir, "scripts", "repair.sh"), "--execute", "--safe-only"], {
      cwd: targetDir,
      encoding: "utf8",
      env: { PATH: `${binDir}:${process.env.PATH}`, HOME: process.env.HOME ?? tmpdir() },
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain(
      "execute action=restore-transaction resolves=configuration-migration-interrupted result=failed",
    );
    expect(result.stdout).toContain("execution result=failed done=0 failed=1");
    expect(readFileSync(join(targetDir, ".env-orbit"), "utf8")).toBe(beforeBrokenEnv);
    expect(mode(join(targetDir, ".env-orbit"))).toBe("600");
    expect(existsSync(join(targetDir, ".env-orbit.orbit-config.rollback"))).toBe(true);
    expect(readdirSync(targetDir).filter((name) => name.startsWith(".env-orbit.repair-restore."))).toEqual([]);
  });

  it("output hygiene: restoring the rollback copy never prints the target directory path or a configured value", () => {
    const targetDir = makeFixture();
    const goodEnv = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    writeFileSync(join(targetDir, ".env-orbit.orbit-config.rollback"), goodEnv);
    chmodSync(join(targetDir, ".env-orbit.orbit-config.rollback"), 0o600);
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    const combined = `${result.stdout}\n${result.stderr}`;
    expect(combined).not.toContain(targetDir);
    expect(combined).not.toContain("orbit-repair-configuration-rollback");
    expect(combined).not.toContain(".orbit-config.rollback");
    expect(combined).not.toContain("APP_URL=");
    expect(combined).not.toContain("repair-test-secret");
    expect(combined).not.toContain("repairtest");
  });

  // --- restart-services -------------------------------------------------------

  it("restart-services: restarts the orbit-app container exactly once even when both stale-container and application-unhealthy fire, and the re-diagnosis honestly reflects it", () => {
    const targetDir = makeFixture({ withConfigure: false });
    writeDigestPinnedEnv(targetDir, "ghcr.io/tomlawesome/orbit@sha256:" + "1".repeat(64));
    const scratch = scratchDir();
    const argvLogPath = join(scratch, "docker-argv.log");
    const healthMarkerPath = join(scratch, "healed");

    const result = runRepair(targetDir, ["--execute", "--safe-only"], {
      app: {
        image: "ghcr.io/tomlawesome/orbit@sha256:" + "0".repeat(64),
        health: "unhealthy",
      },
      argvLogPath,
      healthMarkerPath,
    });

    expect(result.stdout).toContain("execute action=restart-services resolves=stale-container result=done");
    expect(result.stdout).toContain("execute action=restart-services resolves=application-unhealthy result=done");
    expect(result.stdout).toContain("execution result=complete done=2 failed=0");
    // Honest re-diagnosis: application-unhealthy clears (the shim's health
    // marker simulates the restart curing the healthcheck), but a plain
    // `docker restart` never changes the running image, so
    // stale-container's underlying cause is untouched and it honestly
    // persists in the re-diagnosis below the terminal execution line — the
    // tool never pretends a restart fixed something it structurally
    // cannot fix.
    const reDiagnosis = result.stdout.slice(result.stdout.indexOf("execution result="));
    expect(reDiagnosis).not.toContain("finding class=application-unhealthy");
    expect(reDiagnosis).toContain("finding class=stale-container target=container severity=warn");

    let argvLog = "";
    try {
      argvLog = readFileSync(argvLogPath, "utf8");
    } catch {
      argvLog = "";
    }
    const restartCount = argvLog.split("\n").filter((line) => line.startsWith("restart ")).length;
    expect(restartCount).toBe(1);
  });

  it("restart-services: reports failed when the docker restart command itself fails", () => {
    const targetDir = makeFixture({ withConfigure: false });

    const result = runRepair(targetDir, ["--execute", "--safe-only"], {
      app: { health: "unhealthy" },
      restartFails: true,
    });

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("execute action=restart-services resolves=application-unhealthy result=failed");
    expect(result.stdout).toContain("execution result=failed done=0 failed=1");
  });

  // --- out-of-safe-set findings are always reported skipped, never executed --

  it("reports regenerate-secret-eligible findings as skipped and leaves the secret absent", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.stdout).toContain("execute action=regenerate-secret resolves=secret-missing result=skipped");
    expect(statSync(join(targetDir, ".orbit-secrets", "session-secret"), { throwIfNoEntry: false })).toBeFalsy();
  });

  it("reports rotate-database-credential findings as skipped and never touches the postgres-password secret", () => {
    const distinctPassword = "Zx9-Very-Distinct-Postgres-Secret-Execute";
    const targetDir = makeFixture({ withConfigure: false });
    writeFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), `${distinctPassword}\n`);
    chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o600);
    const scratch = scratchDir();
    const argvLogPath = join(scratch, "docker-argv.log");

    const result = runRepair(targetDir, ["--execute", "--safe-only"], {
      db: { present: true, ready: true, authResult: "mismatch" },
      argvLogPath,
    });

    expect(result.stdout).toContain(
      "execute action=rotate-database-credential resolves=database-credential-mismatch result=skipped",
    );
    expect(readFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), "utf8")).toContain(
      distinctPassword,
    );
    expect(result.stdout).not.toContain(distinctPassword);
    expect(result.stderr).not.toContain(distinctPassword);
    let argvLog = "";
    try {
      argvLog = readFileSync(argvLogPath, "utf8");
    } catch {
      argvLog = "";
    }
    expect(argvLog).not.toContain(distinctPassword);
  });

  it("reports manual findings as skipped and never fabricates a missing managed file", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, "docker-compose.yml"));

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.stdout).toContain("execute action=manual resolves=managed-file-missing result=skipped");
    expect(statSync(join(targetDir, "docker-compose.yml"), { throwIfNoEntry: false })).toBeFalsy();
  });

  // --- confirmation model: machine prompts (ORBIT_REPAIR_PROMPTS=machine) --

  it("machine prompts: shows the plan preview, then prompt/prompt-accept, and executes on a bare 'y'", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(
      targetDir,
      ["--execute", "--safe-only"],
      {},
      { input: "y\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } },
    );

    expect(result.stdout).toContain("plan action=fix-permissions resolves=managed-file-permissions");
    expect(result.stdout).toContain("prompt field=safe-batch kind=confirm required=true attempt=1");
    expect(result.stdout).toContain("prompt-accept field=safe-batch");
    expect(result.stdout).toContain("execute action=fix-permissions resolves=managed-file-permissions result=done");
    expect(mode(join(targetDir, ".env-orbit"))).toBe("600");
  });

  // O2-F1 (#1151): confirm_safe_batch's own prompt says "N safe action(s)
  // proposed above", so the preview it shows must be only those N — never
  // the manual/dangerous lines of the rest of the plan, which this batch is
  // not about to run and the operator is not being asked about here.
  it("O2-F1: the safe-batch preview shows only the safe action, never a manual finding that happens to be in the same plan", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644); // safe: fix-permissions
    rmSync(join(targetDir, "docker-compose.yml")); // manual: managed-file-missing

    const result = runRepair(
      targetDir,
      ["--execute", "--safe-only"],
      {},
      { input: "y\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } },
    );

    const preview = result.stdout.slice(0, result.stdout.indexOf("prompt field=safe-batch"));
    expect(preview).toContain("plan action=fix-permissions resolves=managed-file-permissions");
    expect(preview).not.toContain("action=manual");
    expect(result.stdout).toContain("execute action=fix-permissions resolves=managed-file-permissions result=done");
    expect(result.stdout).toContain("execute action=manual resolves=managed-file-missing result=skipped");
  });

  it("O2-F1: the interactive safe-batch preview shows only the safe action too", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644); // safe: fix-permissions
    rmSync(join(targetDir, "docker-compose.yml")); // manual: managed-file-missing

    const result = runRepair(
      targetDir,
      ["--execute", "--safe-only"],
      {},
      { input: "y\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    const preview = result.stdout.slice(0, result.stdout.indexOf("plan action=fix-permissions"));
    // Nothing printed to stdout before the one safe plan line — in
    // particular, no manual plan line precedes it.
    expect(preview).toBe("");
    const previewSection = result.stdout.slice(0, result.stdout.indexOf("execute action="));
    expect(previewSection).not.toContain("action=manual");
    expect(result.stdout).toContain("execute action=fix-permissions resolves=managed-file-permissions result=done");
    expect(result.stdout).toContain("execute action=manual resolves=managed-file-missing result=skipped");
  });

  it("machine prompts: a non-'y' answer aborts with zero mutation", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644);
    const before = treeSnapshot(targetDir);

    const result = runRepair(
      targetDir,
      ["--execute", "--safe-only"],
      {},
      { input: "n\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(result.stdout).toContain("prompt-abort field=safe-batch");
    expect(result.stdout).toContain("execute action=fix-permissions resolves=managed-file-permissions result=skipped");
    expect(result.stdout).toContain("execution result=declined done=0 failed=0");
    expect(treeSnapshot(targetDir)).toBe(before);
  });

  it("machine prompts: EOF (no answer line) aborts with zero mutation", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644);
    const before = treeSnapshot(targetDir);

    const result = runRepair(
      targetDir,
      ["--execute", "--safe-only"],
      {},
      { input: "", env: { ORBIT_REPAIR_PROMPTS: "machine" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(result.stdout).toContain("prompt-abort field=safe-batch");
    expect(treeSnapshot(targetDir)).toBe(before);
  });

  // #533's second criterion: "a bare terminal gets the same lines plus fixed
  // stderr guidance, with no launcher present". The machine-prompt tests above
  // prove what the launcher sees; nothing proved the two agree. A consumer's
  // whole reason to trust this stream is that repair does not have a launcher
  // dialect and a human dialect -- so the machine-prompt opt-in must only ever
  // ADD prompt lines, never alter, reorder or withhold a state line.
  //
  // "Bare terminal" is an operator at a real TTY with no launcher attached --
  // repair.sh's `interactive` path, reached here through the same
  // ORBIT_REPAIR_TTY_INPUT=1 hook the interactive tests below use. It is not
  // the unattended path: that one skips the plan preview altogether, which is
  // a different contract and is asserted separately.
  it("machine prompts add prompt lines and change nothing else about stdout", () => {
    const promptLine = /^prompt(-accept|-abort)? /u;

    const machineDir = makeFixture({ withConfigure: false });
    chmodSync(join(machineDir, ".env-orbit"), 0o644);
    const machine = runRepair(
      machineDir,
      ["--execute", "--safe-only"],
      {},
      { input: "y\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } },
    );

    const bareDir = makeFixture({ withConfigure: false });
    chmodSync(join(bareDir, ".env-orbit"), 0o644);
    const bare = runRepair(
      bareDir,
      ["--execute", "--safe-only"],
      {},
      { input: "y\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    // The prompt grammar is the entire difference on stdout.
    expect(lines(machine.stdout).some((line) => promptLine.test(line))).toBe(true);
    expect(lines(bare.stdout).filter((line) => promptLine.test(line))).toEqual([]);
    expect(lines(machine.stdout).filter((line) => !promptLine.test(line))).toEqual(
      lines(bare.stdout),
    );

    // Same decision, same exit code, and both stay enum-only.
    expect(bare.status, bare.stderr + bare.stdout).toBe(machine.status);
    expectStdoutIsEnumOnly(bare.stdout);
    expectStdoutIsEnumOnly(machine.stdout);

    // Both actually did the work, so this is parity between two runs that
    // repaired, not between two that refused -- a pair of no-ops would match
    // trivially and prove nothing.
    expect(bare.stdout).toContain(
      "execute action=fix-permissions resolves=managed-file-permissions result=done",
    );
    expect(mode(join(bareDir, ".env-orbit"))).toBe("600");
    expect(mode(join(machineDir, ".env-orbit"))).toBe("600");

    // The bare run's guidance is fixed prose on stderr, and stays off the
    // stream a consumer parses. The launcher, having asked in the grammar,
    // is not given it at all.
    expect(bare.stderr).toContain("Proceed?");
    expect(machine.stderr).not.toContain("Proceed?");
  });
  // The other half of the parity claim above, and the reason it is scoped to a
  // bare TTY rather than to "no launcher": with neither a terminal nor the
  // machine opt-in there is nobody to ask, so confirm_safe_batch takes its
  // final `return 0` and the plan preview -- which exists only to show an
  // operator what they are approving -- is never printed. A consumer that
  // waits for a `plan` line before reading `execute` lines hangs on this path,
  // so the contract documents it and this pins it.
  it("unattended: the safe batch proceeds, and previews nothing it did not ask about", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(targetDir, ["--execute", "--safe-only"], {}, { input: "" });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain(
      "execute action=fix-permissions resolves=managed-file-permissions result=done",
    );
    expect(mode(join(targetDir, ".env-orbit"))).toBe("600");

    expect(lines(result.stdout).filter((line) => line.startsWith("plan "))).toEqual([]);
    expect(lines(result.stdout).filter((line) => line.startsWith("prompt"))).toEqual([]);
    expectStdoutIsEnumOnly(result.stdout);
  });
  // --- confirmation model: interactive TTY (ORBIT_REPAIR_TTY_INPUT=1 test hook) --

  it("interactive prompt: accepting with 'y' executes the safe batch", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(
      targetDir,
      ["--execute", "--safe-only"],
      {},
      { input: "y\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stderr).toContain("Proceed?");
    expect(result.stdout).toContain("plan action=fix-permissions resolves=managed-file-permissions");
    expect(mode(join(targetDir, ".env-orbit"))).toBe("600");
  });

  it("interactive prompt: declining with 'n' leaves the deployment unmutated", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644);
    const before = treeSnapshot(targetDir);

    const result = runRepair(
      targetDir,
      ["--execute", "--safe-only"],
      {},
      { input: "n\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(result.stdout).toContain("execution result=declined done=0 failed=0");
    expect(treeSnapshot(targetDir)).toBe(before);
  });

  it("interactive prompt: EOF (Ctrl-D) leaves the deployment unmutated", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644);
    const before = treeSnapshot(targetDir);

    const result = runRepair(
      targetDir,
      ["--execute", "--safe-only"],
      {},
      { input: "", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(treeSnapshot(targetDir)).toBe(before);
  });

  // --- determinism / no-ANSI / privacy, mirroring the --check/--plan suites --

  it("produces byte-identical output across repeated declined runs", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const first = runRepair(
      targetDir,
      ["--execute", "--safe-only"],
      {},
      { input: "n\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } },
    );
    const second = runRepair(
      targetDir,
      ["--execute", "--safe-only"],
      {},
      { input: "n\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } },
    );

    expect(first.stdout).toBe(second.stdout);
    expect(first.status, first.stderr + first.stdout).toBe(second.status);
  });

  it("never emits ANSI or cursor-control bytes", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.stdout).not.toMatch(/\x1b/u);
    expect(result.stderr).not.toMatch(/\x1b/u);
  });

  it("never discloses a path, configured value, or secret on stdout or stderr under --execute", () => {
    const targetDir = makeFixture({ withConfigure: false });
    chmodSync(join(targetDir, ".env-orbit"), 0o644);

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.stdout).not.toContain(targetDir);
    expect(result.stdout).not.toContain("repair-test-secret");
    expect(result.stdout).not.toContain(".env-orbit");
    expect(result.stderr).not.toContain(targetDir);
  });
});

// ---------------------------------------------------------------------------
// --execute --dangerous (issue #261, slice 5, stage two:
// rotate-database-credential) — owner decisions on issue #261:
//   - "Slice 4 decisions (owner, 2026-08-13)" — two-stage execution,
//     checkpoints are passphrase-encrypted ORBKEK01 recovery bundles.
//   - "Slice 4 approval model (owner, 2026-08-13)" — hybrid confirmation,
//     dangerous actions require the operator to TYPE THE ACTION WORD,
//     dangerous actions are never automatable.
//   - "Stage two approved for build (owner, 2026-08-13)" — checkpoint
//     first, typed action word, never non-interactive, post-execution
//     re-diagnosis, #297 machine-prompt style.
//   - "Recorded intention (owner)" — step iterator, both execution styles
//     must remain structurally possible.
// ---------------------------------------------------------------------------

const ROTATE_PASSPHRASE = "correct-horse-battery-staple";
const ORIGINAL_POSTGRES_PASSWORD = "a".repeat(64);
const HEX_SECRET_PATTERN = /^[0-9a-f]{64}$/;

// The exact, closed set of stdout line SHAPES this script may ever emit —
// used for schema-blind "stdout stays enums-only" assertions (issue #261
// stage-two contract-discipline requirement): every line of stdout, in
// every scenario, must match one of these, never a bespoke path/value/
// secret-carrying line.
const STDOUT_LINE_PATTERNS = [
  /^finding class=[a-z-]+ target=[a-z-]+ severity=(info|warn|fail)$/,
  /^diagnosis result=(healthy|attention|failed) checked=\d+ skipped=\d+$/,
  /^plan action=[a-z-]+ resolves=[a-z-]+ mutation=(none|reversible|credential-rotation|service-restart|service-start|containers) backup=(required|not-required) target=[a-z0-9-]+ rollback=(recovery-directory|prior-mode|not-required|credential-checkpoint) expect=(files-restored|permissions-safe|compose-file-restored|secret-recreated|authentication-restored|services-healthy|configuration-valid|operator-action)$/,
  /^plan result=(empty|ready|manual-required) actions=\d+ manual=\d+$/,
  /^execute action=[a-z-]+ resolves=[a-z-]+ result=(done|failed|skipped)$/,
  /^execution result=(empty|complete|unactionable|declined|failed|refused) done=\d+ failed=\d+( reason=deployment-version-unsupported)?$/,
  /^dangerous result=(empty|complete|refused|failed) done=\d+ failed=\d+ reason=(none|non-interactive|refused-by-operator|checkpoint-failed|step-failed|deployment-version-unsupported)$/,
  /^prompt field=[a-z-]+ kind=(confirm|typed-word|secret) required=true attempt=\d+$/,
  /^prompt-accept field=[a-z-]+$/,
  /^prompt-reject field=[a-z-]+ reason=[a-z-]+$/,
  /^prompt-abort field=[a-z-]+$/,
];

function expectStdoutIsEnumOnly(stdout) {
  for (const line of lines(stdout)) {
    expect(STDOUT_LINE_PATTERNS.some((pattern) => pattern.test(line)), `unexpected stdout line: ${line}`).toBe(true);
  }
}

// A deployment with exactly one warn/fail finding — database-credential-mismatch
// — the #261 "motivating failure" fixture (mirrors the existing --plan/
// --execute --safe-only tests' own setup), and always a valid 64-hex
// postgres-password so the checkpoint step has something real to preserve.
function makeCredentialMismatchFixture() {
  const targetDir = makeFixture({ withConfigure: false });
  return targetDir;
}

function findCheckpointDir(targetDir) {
  const match = readdirSync(targetDir).find((name) => name.startsWith(".orbit-repair-checkpoint."));
  return match ? join(targetDir, match) : null;
}

function findCheckpointBundle(targetDir) {
  const dir = findCheckpointDir(targetDir);
  if (!dir) return null;
  const member = readdirSync(dir).find((name) => name.endsWith(".orbkek"));
  return member ? join(dir, member) : null;
}

const stagedPasswordPath = (targetDir) => join(targetDir, ".orbit-secrets", ".repair-staged-postgres-password");

describe("scripts/repair.sh --execute --dangerous (issue #261 slice 5, stage two)", () => {
  // --- usage / flag contract ------------------------------------------------

  it("rejects --dangerous without --execute", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--dangerous"]);

    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("rejects --execute --dangerous combined with --check", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--execute", "--dangerous", "--check"]);

    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("rejects --dangerous combined with --plan", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--plan", "--dangerous"]);

    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("accepts --execute --dangerous alone (without --safe-only) as a valid invocation", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--execute", "--dangerous"]);

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("dangerous result=empty done=0 failed=0 reason=none");
  });

  // --- never automatable (Slice 4 approval-model decision: "dangerous
  // actions are never automatable"; no flag combination bypasses approval) --

  it("--execute --safe-only alone (no --dangerous) still only ever reports rotate-database-credential as skipped, with zero checkpoint activity", () => {
    const targetDir = makeCredentialMismatchFixture();
    const before = treeSnapshot(targetDir);

    const result = runRepair(targetDir, ["--execute", "--safe-only"], {
      db: { present: true, ready: true, authResult: "mismatch" },
    });

    expect(result.stdout).toContain(
      "execute action=rotate-database-credential resolves=database-credential-mismatch result=skipped",
    );
    expect(findCheckpointDir(targetDir)).toBeNull();
    expect(treeSnapshot(targetDir)).toBe(before);
  });

  it("refuses the dangerous batch under a genuinely non-interactive invocation, stable exit 6, reason=non-interactive, zero mutation, no prompt shown", () => {
    const targetDir = makeCredentialMismatchFixture();
    const before = treeSnapshot(targetDir);
    const argvLogPath = join(scratchDir(), "argv.log");

    const result = runRepair(targetDir, ["--execute", "--dangerous"], {
      db: { present: true, ready: true, authResult: "mismatch" },
      argvLogPath,
    });

    expect(result.status, result.stderr + result.stdout).toBe(6);
    expect(result.stdout).toContain("execute action=rotate-database-credential resolves=database-credential-mismatch result=skipped");
    expect(result.stdout).toContain("dangerous result=refused done=0 failed=0 reason=non-interactive");
    expect(result.stdout).not.toContain("prompt field=");
    expect(findCheckpointDir(targetDir)).toBeNull();
    expect(treeSnapshot(targetDir)).toBe(before);
    const argvLog = existsSync(argvLogPath) ? readFileSync(argvLogPath, "utf8") : "";
    expect(argvLog).not.toContain("ALTER ROLE");
  });

  it("combined --safe-only --dangerous, non-interactive: the safe batch still runs unattended while the dangerous batch is refused — each batch is independent", () => {
    const targetDir = makeCredentialMismatchFixture();
    chmodSync(join(targetDir, ".env-orbit"), 0o644); // adds a fixable managed-file-permissions finding

    const result = runRepair(targetDir, ["--execute", "--safe-only", "--dangerous"], {
      db: { present: true, ready: true, authResult: "mismatch" },
    });

    expect(result.status, result.stderr + result.stdout).toBe(6);
    expect(result.stdout).toContain("execute action=fix-permissions resolves=managed-file-permissions result=done");
    expect(result.stdout).toContain("execution result=complete done=1 failed=0");
    expect(result.stdout).toContain("dangerous result=refused done=0 failed=0 reason=non-interactive");
    expect(mode(join(targetDir, ".env-orbit"))).toBe("600");
    expect(findCheckpointDir(targetDir)).toBeNull();
  });

  // O2-F2 (#1151): the EXIT CODES (--execute --dangerous) table says exit 1
  // (safe batch declined) is reachable whenever the dangerous batch's own
  // result is not itself FAILED — refused is not failed, so an explicit
  // safe-batch decline must still be reported as 1 even when the
  // independent dangerous batch was also refused, never silently replaced
  // by exit 6.
  it("an explicit safe-batch decline is reported (exit 1), never masked by the independent dangerous batch also being refused", () => {
    const targetDir = makeCredentialMismatchFixture();
    chmodSync(join(targetDir, ".env-orbit"), 0o644); // adds a fixable managed-file-permissions finding
    const before = treeSnapshot(targetDir);

    const result = runRepair(
      targetDir,
      ["--execute", "--safe-only", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      // "n" declines the safe-batch confirm; stdin then runs out, so the
      // dangerous batch's own typed-word prompt hits EOF on its first
      // attempt and is refused too (reason=refused-by-operator) — both
      // batches decline/refuse, and the explicit decline must win.
      { input: "n\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(result.stdout).toContain("prompt-abort field=safe-batch");
    expect(result.stdout).toContain("execution result=declined done=0 failed=0");
    expect(result.stdout).toContain("dangerous result=refused done=0 failed=0 reason=refused-by-operator");
    expect(treeSnapshot(targetDir)).toBe(before);
  });

  // --- typed-word approval gate (owner: "operator must TYPE THE ACTION
  // WORD... a non-standard input, so muscle-memory Enter can never fire it")

  it("a bare Enter (empty input) refuses the dangerous action, exit 6, zero mutation", () => {
    const targetDir = makeCredentialMismatchFixture();
    const before = treeSnapshot(targetDir);

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      { input: "\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(6);
    expect(result.stdout).toContain("dangerous result=refused done=0 failed=0 reason=refused-by-operator");
    expect(treeSnapshot(targetDir)).toBe(before);
  });

  it("EOF during the typed-word prompt refuses the dangerous action, exit 6, zero mutation", () => {
    const targetDir = makeCredentialMismatchFixture();
    const before = treeSnapshot(targetDir);

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      { input: "", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(6);
    expect(result.stdout).toContain("dangerous result=refused done=0 failed=0 reason=refused-by-operator");
    expect(treeSnapshot(targetDir)).toBe(before);
  });

  it("any word other than the exact literal 'rotate' refuses (case-sensitive: 'Rotate'/'ROTATE'/'y' all refuse)", () => {
    for (const word of ["Rotate", "ROTATE", "y", "yes"]) {
      const targetDir = makeCredentialMismatchFixture();
      const result = runRepair(
        targetDir,
        ["--execute", "--dangerous"],
        { db: { present: true, ready: true, authResult: "mismatch" } },
        { input: `${word}\n${word}\n${word}\n`, env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
      );
      expect(result.status, result.stderr + result.stdout).toBe(6);
      expect(result.stdout).toContain("dangerous result=refused done=0 failed=0 reason=refused-by-operator");
    }
  });

  it("bounded re-prompt: a wrong word on attempt 1, then the correct word on attempt 2, proceeds", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      {
        input: `nope\nrotate\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`,
        env: { ORBIT_REPAIR_TTY_INPUT: "1" },
      },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("dangerous result=complete done=1 failed=0 reason=none");
    expect(result.stderr).toContain("attempt(s) remaining");
  });

  // FIX-S1 test 8 (audit v0.3.9-c, #1844, V13): the staged credential is written to a
  // mktemp name and renamed into place, so a symlink the folder's owner planted at the
  // fixed staged name is replaced, never written through. No root shims: the redirect
  // follows a link as any user.
  it("FIX-S1: a symlink planted at the staged credential name is not written through", () => {
    const targetDir = makeCredentialMismatchFixture();
    const outsideDir = scratchDir();
    const outsidePath = join(outsideDir, "target");
    writeFileSync(outsidePath, "KEEP\n");
    chmodSync(outsidePath, 0o644);
    const snap = (path) => {
      const stat = statSync(path);
      return { bytes: readFileSync(path).toString("hex"), mode: stat.mode & 0o7777, uid: stat.uid, gid: stat.gid };
    };
    const before = snap(outsidePath);
    symlinkSync(outsidePath, stagedPasswordPath(targetDir));

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      { input: `rotate\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`, env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(existsSync(outsidePath), "the outside file is gone").toBe(true);
    expect(snap(outsidePath), `written through the planted link: ${JSON.stringify(readFileSync(outsidePath, "utf8"))}`).toEqual(before);
    expect(result.stdout, result.stderr).toContain("dangerous result=complete done=1 failed=0 reason=none");
    const live = join(targetDir, ".orbit-secrets", "postgres-password");
    expect(lstatSync(live).isFile(), "postgres-password is not a regular file").toBe(true);
    expect(mode(live)).toBe("600");
    expect(readFileSync(live, "utf8")).toMatch(/^[0-9a-f]{64}\n$/u);
    let stagedLeft = true;
    try {
      lstatSync(stagedPasswordPath(targetDir));
    } catch {
      stagedLeft = false;
    }
    expect(stagedLeft, "the staged credential name is still there: it was not renamed into place").toBe(false);
    expect(readdirSync(join(targetDir, ".orbit-secrets")).filter((name) => /^\.installing\..{6}$/u.test(name))).toEqual([]);
  });

  it("machine prompts: the typed-word field is bounded at exactly 3 attempts, then prompt-abort", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      { input: "no\nno\nno\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(6);
    const promptLines = lines(result.stdout).filter((line) => line.startsWith("prompt field=action-word"));
    const rejectLines = lines(result.stdout).filter((line) => line.startsWith("prompt-reject field=action-word"));
    expect(promptLines).toEqual([
      "prompt field=action-word kind=typed-word required=true attempt=1",
      "prompt field=action-word kind=typed-word required=true attempt=2",
      "prompt field=action-word kind=typed-word required=true attempt=3",
    ]);
    // configure.sh's own machine_prompt_collect convention (see
    // engine-prompts.test.mjs "aborts after a third rejected answer"): all
    // 3 attempts are individually rejected, THEN prompt-abort follows —
    // there is no 4th prompt.
    expect(rejectLines).toHaveLength(3);
    expect(result.stdout).toContain("prompt-abort field=action-word");
    expect(result.stdout).not.toContain("prompt-accept field=action-word");
  });

  it("machine prompts: an empty answer for the typed-word field is classified reason=empty, a wrong word reason=mismatch", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      { input: "\nwrong\nwrong\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } },
    );

    expect(result.stdout).toContain("prompt-reject field=action-word reason=empty");
    expect(result.stdout).toContain("prompt-reject field=action-word reason=mismatch");
  });

  // --- checkpoint-before-rotation ordering & ORBKEK01 format (owner:
  // "Checkpoints are passphrase-encrypted recovery bundles... write the
  // checkpoint in the ORBKEK01 recovery-bundle format... no new formats") --

  /*
   * #629. The rotation replaces the secret file by rename (update-config's
   * `mktemp` + `mv`, which is what keeps a half-written secret impossible).
   * A Compose `file:` secret is a bind mount of an inode, not of a path, so a
   * container that keeps running through that rename holds the OLD file
   * forever. The application is restarted and re-resolves; the database
   * container was not, so repair's own credential probe then read a spent
   * copy and reported a rotation it had just completed as failed.
   *
   * Restarting the database is the whole fix: it is the only place in Orbit
   * that swaps that file while a container keeps running. Asserting the order
   * matters too — the application must come back against a database that has
   * already restarted.
   */
  it("restarts the database as well as the application, so neither is left holding the pre-rotation secret file — #629", () => {
    const targetDir = makeCredentialMismatchFixture();
    const dbAuthMarkerPath = join(scratchDir(), "db-auth-marker");
    const restartLogPath = join(scratchDir(), "restart.log");

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" }, dbAuthMarkerPath, restartLogPath },
      { input: `rotate\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`, env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("execute action=rotate-database-credential resolves=database-credential-mismatch result=done");

    const restarted = readFileSync(restartLogPath, "utf8").trim().split("\n").filter(Boolean);
    expect(restarted).toEqual(["1111aaaa2222", "3333bbbb4444"]);
  });

  it("the happy path: typed word + matching passphrase rotates the credential, and proves checkpoint-before-rotation ordering end to end", () => {
    const targetDir = makeCredentialMismatchFixture();
    const dbAuthMarkerPath = join(scratchDir(), "db-auth-marker");
    const argvLogPath = join(scratchDir(), "argv.log");
    const execStdinLogPath = join(scratchDir(), "exec-stdin.log");

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" }, dbAuthMarkerPath, argvLogPath, execStdinLogPath },
      { input: `rotate\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`, env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("execute action=rotate-database-credential resolves=database-credential-mismatch result=done");
    expect(result.stdout).toContain("dangerous result=complete done=1 failed=0 reason=none");
    // Post-execution re-diagnosis reflects a REAL rotation (the shim only
    // reports the database auth as healthy once the ALTER ROLE step actually
    // ran — see dbAuthMarkerPath), not a canned answer: the mismatch finding
    // is gone from the re-diagnosis's own `finding ...` lines (it still
    // legitimately appears earlier, in the `plan`/`execute` lines that
    // resolved it), and the trailing diagnosis is the very last thing
    // printed, reporting the deployment healthy.
    expect(result.stdout).not.toContain("finding class=database-credential-mismatch");
    expect(lines(result.stdout).at(-1)).toBe("diagnosis result=healthy checked=19 skipped=1");
    expect(existsSync(dbAuthMarkerPath)).toBe(true);

    // The local secret was actually rotated to a fresh 64-hex value, distinct
    // from the original.
    const newPassword = readFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), "utf8").trim();
    expect(newPassword).toMatch(HEX_SECRET_PATTERN);
    expect(newPassword).not.toBe(ORIGINAL_POSTGRES_PASSWORD);
    expect(mode(join(targetDir, ".orbit-secrets", "postgres-password"))).toBe("600");

    // The staged intermediate file was moved into place, not left behind.
    expect(existsSync(stagedPasswordPath(targetDir))).toBe(false);

    // #1834 (owner decision 11b, 2026-11-14): the checkpoint holds the OLD
    // credential, which opens nothing once the ALTER ROLE has landed. This
    // run's own full re-diagnosis came back clean (asserted above), so the
    // checkpoint is removed in this same run, and stderr says so in exactly
    // one line. Its ORBKEK01 format and modes while it exists are pinned by
    // the "#1834 checkpoint kept" tests below, which leave it in place.
    const checkpointLeftovers = readdirSync(targetDir).filter((name) => name.startsWith(".orbit-repair-checkpoint."));
    expect(checkpointLeftovers).toEqual([]);
    const removalLines = lines(result.stderr).filter((line) => /checkpoint/i.test(line) && /removed/i.test(line));
    expect(removalLines).toHaveLength(1);

    // The restart step actually ran.
    const argvLog = readFileSync(argvLogPath, "utf8");
    expect(argvLog).toMatch(/^restart /m);

    // The rotation SQL — including the fresh credential — was delivered
    // ONLY over psql's stdin (`-f -`), never as `docker`/`psql` argv:
    // neither the literal statement text nor any 64-hex-char candidate
    // (which would be the credential) ever appears in the argv log, even
    // though the exec call for it did happen (proven by the `-f -` fixture
    // matching in the log below).
    expect(argvLog).not.toContain("ALTER ROLE");
    expect(argvLog.replaceAll(FIXTURE_IMAGE_DIGEST, "<image digest>")).not.toMatch(/[0-9a-f]{64}/);
    expect(argvLog).toMatch(/ -f -(\s|$)/m);

    // ...and it DID genuinely arrive over stdin: the shim's `-f -` branch
    // captured exactly what repair.sh piped into it.
    const execStdin = readFileSync(execStdinLogPath, "utf8");
    expect(execStdin).toContain(`ALTER ROLE "orbit" WITH PASSWORD '${newPassword}'`);

    expectStdoutIsEnumOnly(result.stdout);
    expect(result.stdout).not.toContain(targetDir);
    expect(result.stdout).not.toContain(ROTATE_PASSPHRASE);
    expect(result.stdout).not.toContain(ORIGINAL_POSTGRES_PASSWORD);
    expect(result.stdout).not.toContain(newPassword);
    expect(result.stderr).not.toContain(ROTATE_PASSPHRASE);
    expect(result.stderr).not.toContain(newPassword);
    // repair.sh prints the checkpoint directory as the relative path it
    // created it under (never the absolute host path) — see "Privacy"
    // above; the creation line names it before the removal.
    expect(result.stderr).toMatch(/checkpoint created and verified at \.\/\.orbit-repair-checkpoint\.[A-Za-z0-9]{6}/);
  });

  it("checkpoint precedes rotation: when the checkpoint itself cannot be created, no rotation SQL is ever sent (argv or stdin) and the credential is never touched", () => {
    const targetDir = makeCredentialMismatchFixture();
    const argvLogPath = join(scratchDir(), "argv.log");
    const execStdinLogPath = join(scratchDir(), "exec-stdin.log");

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      {
        db: { present: true, ready: true, authResult: "mismatch" },
        recoveryCryptoFails: true,
        argvLogPath,
        execStdinLogPath,
      },
      { input: `rotate\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`, env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("dangerous result=failed done=0 failed=1 reason=checkpoint-failed");
    expect(result.stdout).toContain("execute action=rotate-database-credential resolves=database-credential-mismatch result=failed");
    expect(
      readFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), "utf8").trim(),
    ).toBe(ORIGINAL_POSTGRES_PASSWORD);
    expect(findCheckpointDir(targetDir)).toBeNull(); // the failed attempt's own directory is cleaned up
    const argvLog = existsSync(argvLogPath) ? readFileSync(argvLogPath, "utf8") : "";
    expect(argvLog).not.toContain("ALTER ROLE");
    expect(argvLog).not.toMatch(/ -f -(\s|$)/m); // the rotate-credential exec never even ran
    expect(argvLog).not.toContain("restart");
    // No rotation SQL was received over stdin either — the shim's `-f -`
    // branch (the only thing that would have written this file) was never
    // reached at all.
    expect(existsSync(execStdinLogPath)).toBe(false);
  });

  it("when the current postgres-password secret is missing/invalid, the checkpoint step is a documented no-op (no passphrase prompt) and rotation still proceeds", () => {
    const targetDir = makeCredentialMismatchFixture();
    // Overwrite with non-hex content: repair.sh's own diagnosis never
    // content-validates secrets (only presence/mode), so this still reaches
    // rotate-database-credential the same way an entirely-missing secret
    // would (per the header's "Checkpoint — the checkpoint step is a
    // documented no-op" note), without requiring a full missing-secret
    // fixture rebuild.
    writeFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), "not-a-valid-hex-secret\n");
    chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o600);

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      { input: "rotate\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("dangerous result=complete done=1 failed=0 reason=none");
    expect(result.stderr).toContain("proceeding without a content checkpoint");
    expect(result.stderr).not.toContain("checkpoint passphrase");
    expect(findCheckpointDir(targetDir)).toBeNull();
  });

  // --- rotation-step failure: guidance + checkpoint preserved + stable exit -

  it("rotation-step failure (the rotate-credential exec fails after a successful checkpoint): guidance referencing the checkpoint, checkpoint preserved, credential/config untouched, stable exit 4", () => {
    const targetDir = makeCredentialMismatchFixture();
    const argvLogPath = join(scratchDir(), "argv.log");
    const execStdinLogPath = join(scratchDir(), "exec-stdin.log");

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      {
        db: { present: true, ready: true, authResult: "mismatch" },
        alterRoleFails: true,
        argvLogPath,
        execStdinLogPath,
      },
      { input: `rotate\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`, env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("dangerous result=failed done=0 failed=1 reason=step-failed");
    expect(result.stdout).toContain("execute action=rotate-database-credential resolves=database-credential-mismatch result=failed");

    // The checkpoint from BEFORE the failed step is preserved (never
    // cleaned up), and its path is named in stderr recovery guidance.
    const checkpointDir = findCheckpointDir(targetDir);
    expect(checkpointDir).not.toBeNull();
    expect(existsSync(findCheckpointBundle(targetDir))).toBe(true);
    expect(result.stderr).toContain("stage two step 'rotate-credential' failed");
    expect(result.stderr).toContain(basename(checkpointDir));
    expect(result.stderr).toContain("checkpoint passphrase");

    // The live secret was never overwritten (update-config never ran).
    expect(
      readFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), "utf8").trim(),
    ).toBe(ORIGINAL_POSTGRES_PASSWORD);

    // restart-services never ran (the sequence stopped at rotate-credential).
    const argvLog = readFileSync(argvLogPath, "utf8");
    expect(argvLog).not.toMatch(/^restart /m);

    // The rotate-credential exec DID happen (the checkpoint had already
    // succeeded), and its SQL — including the staged credential — still
    // arrived only over stdin, never argv, even on this failing attempt.
    expect(argvLog).not.toContain("ALTER ROLE");
    expect(argvLog.replaceAll(FIXTURE_IMAGE_DIGEST, "<image digest>")).not.toMatch(/[0-9a-f]{64}/);
    expect(existsSync(execStdinLogPath)).toBe(true);
    expect(readFileSync(execStdinLogPath, "utf8")).toContain('ALTER ROLE "orbit" WITH PASSWORD');

    expect(result.stdout).not.toContain(ROTATE_PASSPHRASE);
    expect(result.stdout).not.toContain(checkpointDir);
  });

  it("O-F1/O-F4: the rotation restart-failure guidance names a command that restarts (docker restart), not compose up -d", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" }, restartFails: true },
      { input: `rotate\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`, env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.stderr).toContain("stage two step 'restart-services' failed");
    expect(result.stderr).not.toMatch(/up -d/);
    expect(result.stderr).toMatch(/docker restart/);
  });

  // O2-R2 (#1151): by the time restart-services (step 4) is the one that
  // fails, the rotation has already fully landed — rotate-credential and
  // update-config both succeeded. The checkpoint holds the OLD credential,
  // which the database no longer accepts at this point, so repeating the
  // "recoverable from the checkpoint" guidance here would send the operator
  // to reintroduce the exact mismatch the rotation just fixed. Contrast the
  // test immediately above: same reason=step-failed, different step,
  // different and non-overlapping guidance.
  it("restart-services failure (the only step to fail, after rotate-credential and update-config both succeeded): guidance says restart yourself, never to restore the checkpoint", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" }, restartFails: true },
      { input: `rotate\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`, env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("dangerous result=failed done=0 failed=1 reason=step-failed");
    expect(result.stdout).toContain("execute action=rotate-database-credential resolves=database-credential-mismatch result=failed");
    expect(result.stderr).toContain("stage two step 'restart-services' failed");

    // The new, state-accurate guidance: already rotated, restart yourself.
    expect(result.stderr).toContain("already rotated");
    // #1625: an installed directory has no scripts/deploy-container.sh, so the
    // hint names a command that works there. O-F1/O-F4 (#1670): that command
    // restarts the containers (docker restart, as repair does); `up -d` does
    // not restart a running container whose configuration is unchanged.
    expect(result.stderr).toContain('docker restart "$(docker compose --env-file .env-orbit ps -q orbit-db)"');
    expect(result.stderr).toContain('docker restart "$(docker compose --env-file .env-orbit ps -q orbit-app)"');
    expect(result.stderr).not.toContain("deploy-container.sh");
    // O-F1: an empty name means that container is not running; say so next to
    // the commands, so a `docker restart ""` error is explained.
    expect(result.stderr).toContain("not running");
    // Never the old, now-wrong "recoverable from the checkpoint" guidance,
    // which would send the operator to reintroduce the mismatch.
    expect(result.stderr).not.toContain("remains recoverable from the checkpoint");
    expect(result.stderr).not.toContain("decrypt it with your checkpoint passphrase");

    // The new credential IS already in the live secret file (update-config
    // succeeded) — only the container restart failed.
    expect(readFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), "utf8").trim()).toMatch(
      HEX_SECRET_PATTERN,
    );
  });

  // --- passphrase rule enforcement (owner: "existing ≥12-char rule,
  // prompted twice") -----------------------------------------------------

  it("a too-short passphrase is rejected and re-prompted; correcting it on the next attempt still succeeds", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      {
        input: `rotate\nshort\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`,
        env: { ORBIT_REPAIR_TTY_INPUT: "1" },
      },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("dangerous result=complete done=1 failed=0 reason=none");
    expect(result.stderr).toContain("at least 12 characters");
  });

  it("a too-short passphrase, never corrected within 3 attempts, fails the checkpoint step (reason=checkpoint-failed, exit 4), not the approval gate", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      { input: "rotate\nshort\nshort\nshort\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("dangerous result=failed done=0 failed=1 reason=checkpoint-failed");
    expect(
      readFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), "utf8").trim(),
    ).toBe(ORIGINAL_POSTGRES_PASSWORD);
  });

  it("a mismatched passphrase confirmation is rejected and re-prompted; a matching confirmation on the next attempt still succeeds", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      {
        input: `rotate\n${ROTATE_PASSPHRASE}\nwrong-confirmation-value\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`,
        env: { ORBIT_REPAIR_TTY_INPUT: "1" },
      },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("dangerous result=complete done=1 failed=0 reason=none");
    expect(result.stderr).toContain("did not match");
  });

  it("a mismatched passphrase confirmation, never corrected within 3 attempts, fails the checkpoint step (exit 4)", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      {
        // The passphrase-entry field is satisfied on its first attempt
        // (accepted immediately, ≥12 characters); all 3 remaining answer
        // lines go to the confirmation field, and MUST each differ from
        // ROTATE_PASSPHRASE (never re-using the correct value) so none of
        // them accidentally matches and short-circuits the exhaustion.
        input: `rotate\n${ROTATE_PASSPHRASE}\nwrong-confirm-1\nwrong-confirm-2\nwrong-confirm-3\n`,
        env: { ORBIT_REPAIR_TTY_INPUT: "1" },
      },
    );

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("dangerous result=failed done=0 failed=1 reason=checkpoint-failed");
  });

  it("machine prompts: a blank passphrase is reason=empty, a too-short-but-nonempty passphrase is reason=too-short", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      { input: "rotate\n\nshort\nshort\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } },
    );

    expect(result.stdout).toContain("prompt-reject field=checkpoint-passphrase reason=empty");
    expect(result.stdout).toContain("prompt-reject field=checkpoint-passphrase reason=too-short");
  });

  it("machine prompts: a passphrase-confirmation mismatch is reason=mismatch", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      {
        input: `rotate\n${ROTATE_PASSPHRASE}\nnope\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`,
        env: { ORBIT_REPAIR_PROMPTS: "machine" },
      },
    );

    expect(result.stdout).toContain("prompt-reject field=checkpoint-passphrase-confirm reason=mismatch");
    expect(result.status, result.stderr + result.stdout).toBe(0);
  });

  // --- machine-prompt grammar (#297 style; schema-blind — grammar shape,
  // not hardcoded text where the grammar forbids it) ----------------------

  it("machine prompts: emits the full field/kind/attempt grammar for action-word, checkpoint-passphrase and checkpoint-passphrase-confirm, and never the answer itself", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      { input: `rotate\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`, env: { ORBIT_REPAIR_PROMPTS: "machine" } },
    );

    expect(result.stdout).toContain("prompt field=action-word kind=typed-word required=true attempt=1");
    expect(result.stdout).toContain("prompt-accept field=action-word");
    expect(result.stdout).toContain("prompt field=checkpoint-passphrase kind=secret required=true attempt=1");
    expect(result.stdout).toContain("prompt-accept field=checkpoint-passphrase");
    expect(result.stdout).toContain("prompt field=checkpoint-passphrase-confirm kind=secret required=true attempt=1");
    expect(result.stdout).toContain("prompt-accept field=checkpoint-passphrase-confirm");
    expect(result.stdout).not.toContain(ROTATE_PASSPHRASE);
    expect(result.stdout).not.toContain("rotate\n"); // the typed word itself is never echoed as a value either
    expectStdoutIsEnumOnly(result.stdout);
  });

  it("machine prompts: EOF during the checkpoint-passphrase field aborts that field and refuses (checkpoint-failed)", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      { input: "rotate\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("prompt-abort field=checkpoint-passphrase");
    expect(result.stdout).toContain("dangerous result=failed done=0 failed=1 reason=checkpoint-failed");
  });

  // --- post-execution re-diagnosis always runs, on every terminal outcome --

  it("post-execution re-diagnosis runs and is the final thing printed, even when the dangerous batch was refused", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = runRepair(targetDir, ["--execute", "--dangerous"], {
      db: { present: true, ready: true, authResult: "mismatch" },
    });

    expect(lines(result.stdout).at(-1)).toMatch(/^diagnosis result=/);
  });

  it("post-execution re-diagnosis runs and is the final thing printed, even when the dangerous batch failed", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" }, alterRoleFails: true },
      { input: `rotate\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`, env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(lines(result.stdout).at(-1)).toMatch(/^diagnosis result=/);
  });

  // --- stdout stays enums-only in every scenario --------------------------

  it("stdout is enum-lines-only for a refused (non-interactive) run", () => {
    const targetDir = makeCredentialMismatchFixture();
    const result = runRepair(targetDir, ["--execute", "--dangerous"], {
      db: { present: true, ready: true, authResult: "mismatch" },
    });
    expectStdoutIsEnumOnly(result.stdout);
  });

  it("stdout is enum-lines-only for a declined (wrong-word) interactive run", () => {
    const targetDir = makeCredentialMismatchFixture();
    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      { input: "no\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );
    expectStdoutIsEnumOnly(result.stdout);
  });

  it("stdout is enum-lines-only for a failed rotation step", () => {
    const targetDir = makeCredentialMismatchFixture();
    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" }, alterRoleFails: true },
      { input: `rotate\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`, env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );
    expectStdoutIsEnumOnly(result.stdout);
  });

  it("never discloses the checkpoint directory path, the passphrase, or either credential value on stdout, across the full happy path", () => {
    const targetDir = makeCredentialMismatchFixture();
    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      { input: `rotate\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`, env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.stdout).not.toContain(targetDir);
    expect(result.stdout).not.toContain(ROTATE_PASSPHRASE);
    expect(result.stdout).not.toContain(ORIGINAL_POSTGRES_PASSWORD);
  });

  // --- combined safe + dangerous batches in one invocation -----------------

  it("both batches together: an interactively-approved safe fix and an interactively-approved dangerous rotation both execute, under one final re-diagnosis", () => {
    const targetDir = makeCredentialMismatchFixture();
    chmodSync(join(targetDir, ".env-orbit"), 0o644); // adds managed-file-permissions (safe)

    const result = runRepair(
      targetDir,
      ["--execute", "--safe-only", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      {
        input: `y\nrotate\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`,
        env: { ORBIT_REPAIR_TTY_INPUT: "1" },
      },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("execute action=fix-permissions resolves=managed-file-permissions result=done");
    expect(result.stdout).toContain("execution result=complete done=1 failed=0");
    expect(result.stdout).toContain("execute action=rotate-database-credential resolves=database-credential-mismatch result=done");
    expect(result.stdout).toContain("dangerous result=complete done=1 failed=0 reason=none");
    expect(mode(join(targetDir, ".env-orbit"))).toBe("600");
    // Exactly one trailing diagnosis block, not one per batch.
    expect(lines(result.stdout).filter((line) => line.startsWith("diagnosis result="))).toHaveLength(1);
  });

  // issue #383 finding 1: do_restart_services memoizes per service in
  // $service_restart_result, and execute_repair resets that memo only ONCE
  // before both batches run. On a deployment with BOTH
  // database-credential-mismatch (dangerous -> rotate-database-credential,
  // whose step 4 reuses do_restart_services) and application-unhealthy
  // (safe -> restart-services) — the exact #261 motivating combination,
  // since a bad credential is precisely what makes the app's own
  // healthcheck fail — `--execute --safe-only --dangerous` used to run the
  // safe batch's restart first, memoize it `done`, and then have the
  // rotation's own step 4 hit that memo and skip the restart entirely: the
  // run reported complete/done with the container still holding the
  // pre-rotation password. The fix clears the memo immediately before the
  // dangerous batch's own restart-services dispatch, so the post-rotation
  // restart always actually runs.
  it("finding 1 (issue #383): the post-rotation restart is not skipped by an earlier safe-batch restart in the same --safe-only --dangerous run", () => {
    const targetDir = makeCredentialMismatchFixture();
    const argvLogPath = join(scratchDir(), "argv.log");

    const result = runRepair(
      targetDir,
      ["--execute", "--safe-only", "--dangerous"],
      {
        db: { present: true, ready: true, authResult: "mismatch" },
        app: { health: "unhealthy" },
        argvLogPath,
      },
      {
        input: `y\nrotate\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`,
        env: { ORBIT_REPAIR_TTY_INPUT: "1" },
      },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("execute action=restart-services resolves=application-unhealthy result=done");
    expect(result.stdout).toContain("execution result=complete done=1 failed=0");
    expect(result.stdout).toContain(
      "execute action=rotate-database-credential resolves=database-credential-mismatch result=done",
    );
    expect(result.stdout).toContain("dangerous result=complete done=1 failed=0 reason=none");

    const argvLog = readFileSync(argvLogPath, "utf8");
    const argvLines = lines(argvLog);
    const restartIndexes = argvLines
      .map((line, index) => (line.startsWith("restart ") ? index : -1))
      .filter((index) => index !== -1);
    const alterRoleIndex = argvLines.findIndex((line) => line.includes(" -f -"));

    // The bug reproduced with exactly one restart, issued BEFORE the ALTER
    // ROLE (the safe batch's own restart, with the dangerous batch's step 4
    // silently skipped by the stale memo). The fix requires the safe batch's
    // restart, then further restarts strictly AFTER the credential rotation,
    // so the containers actually pick up the new password.
    //
    // Three since #629: the safe batch's orbit-app, then the rotation's
    // orbit-db and orbit-app. The database is in that list because the
    // rotation replaces the secret file by rename, and a container running
    // across a rename keeps the old inode.
    expect(restartIndexes).toHaveLength(3);
    expect(alterRoleIndex).toBeGreaterThan(-1);
    expect(restartIndexes[0]).toBeLessThan(alterRoleIndex);
    expect(restartIndexes[1]).toBeGreaterThan(alterRoleIndex);
    expect(restartIndexes[2]).toBeGreaterThan(alterRoleIndex);
  });
});

// ---------------------------------------------------------------------------
// --execute --dangerous: regenerate-secret (#530 slice, ADR-0014 decision 5)
// ---------------------------------------------------------------------------

function secretsDirEntries(targetDir) {
  return readdirSync(join(targetDir, ".orbit-secrets"));
}

describe("scripts/repair.sh --execute --dangerous: regenerate-secret (#530 slice)", () => {
  // --- never automatable / typed-word approval gate -----------------------

  it("refuses the dangerous batch under a genuinely non-interactive invocation, exit 6, zero mutation, no prompt shown", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));
    const before = treeSnapshot(targetDir);

    const result = runRepair(targetDir, ["--execute", "--dangerous"]);

    expect(result.status, result.stderr + result.stdout).toBe(6);
    expect(result.stdout).toContain("execute action=regenerate-secret resolves=secret-missing result=skipped");
    expect(result.stdout).toContain("dangerous result=refused done=0 failed=0 reason=non-interactive");
    expect(result.stdout).not.toContain("prompt field=");
    expect(treeSnapshot(targetDir)).toBe(before);
    expect(existsSync(join(targetDir, ".orbit-secrets", "session-secret"))).toBe(false);
  });

  it("a bare Enter (empty input) refuses, exit 6, zero mutation", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));
    const before = treeSnapshot(targetDir);

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      {},
      { input: "\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(6);
    expect(result.stdout).toContain("dangerous result=refused done=0 failed=0 reason=refused-by-operator");
    expect(treeSnapshot(targetDir)).toBe(before);
  });

  it("EOF during the typed-word prompt refuses, exit 6, zero mutation", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));
    const before = treeSnapshot(targetDir);

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      {},
      { input: "", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(6);
    expect(result.stdout).toContain("dangerous result=refused done=0 failed=0 reason=refused-by-operator");
    expect(treeSnapshot(targetDir)).toBe(before);
  });

  it("any word other than the exact literal 'regenerate' refuses (case-sensitive), 3 attempts then exit 6, zero mutation", () => {
    for (const word of ["Regenerate", "REGENERATE", "y", "rotate"]) {
      const targetDir = makeFixture({ withConfigure: false });
      rmSync(join(targetDir, ".orbit-secrets", "session-secret"));

      const result = runRepair(
        targetDir,
        ["--execute", "--dangerous"],
        {},
        { input: `${word}\n${word}\n${word}\n`, env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
      );

      expect(result.status, result.stderr + result.stdout).toBe(6);
      expect(result.stdout).toContain("dangerous result=refused done=0 failed=0 reason=refused-by-operator");
      expect(existsSync(join(targetDir, ".orbit-secrets", "session-secret"))).toBe(false);
    }
  });

  it("bounded re-prompt: a wrong word on attempt 1, then the correct word on attempt 2, proceeds", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      {},
      { input: "nope\nregenerate\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("dangerous result=complete done=1 failed=0 reason=none");
    expect(result.stderr).toContain("attempt(s) remaining");
  });

  it("machine prompts: the typed-word field is bounded at exactly 3 attempts, then prompt-abort, using the word 'regenerate'", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      {},
      { input: "no\nno\nno\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(6);
    const promptLines = lines(result.stdout).filter((line) => line.startsWith("prompt field=action-word"));
    expect(promptLines).toEqual([
      "prompt field=action-word kind=typed-word required=true attempt=1",
      "prompt field=action-word kind=typed-word required=true attempt=2",
      "prompt field=action-word kind=typed-word required=true attempt=3",
    ]);
    expect(result.stdout).toContain("prompt-abort field=action-word");
    expect(result.stdout).not.toContain("prompt-accept field=action-word");
  });

  it("machine prompts: the correct word 'regenerate' is accepted and mutates the secret", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      {},
      { input: "regenerate\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("prompt-accept field=action-word");
    expect(result.stdout).toContain("dangerous result=complete done=1 failed=0 reason=none");
    expect(result.stdout).not.toContain("regenerate\n"); // the typed word itself is never echoed as a value
  });

  // --- successful regeneration: write discipline ---------------------------

  it("the successful regeneration writes a fresh 64-hex secret at mode 600, with no leftover staging temp file", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      {},
      { input: "regenerate\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("execute action=regenerate-secret resolves=secret-missing result=done");
    expect(result.stdout).toContain("dangerous result=complete done=1 failed=0 reason=none");

    const secretPath = join(targetDir, ".orbit-secrets", "session-secret");
    const content = readFileSync(secretPath, "utf8").trim();
    expect(content).toMatch(HEX_SECRET_PATTERN);
    expect(statSync(secretPath).mode & 0o777).toBe(0o600);

    // No leftover `.installing.*` staging temp file — the rename onto the
    // live path is the last thing the write discipline does.
    const leftoverStaging = secretsDirEntries(targetDir).filter((name) => name.startsWith(".installing."));
    expect(leftoverStaging).toHaveLength(0);
  });

  // SF2-F10 (#1151): oidc-client-secret is issued by the identity provider,
  // not minted by Orbit, so unlike every other generated secret it is NEVER
  // regenerated — even in the exact zero-byte-placeholder shape
  // (ensure_oidc_client_secret_placeholder in configure.sh) a real
  // install.sh deployment produces before an operator ever runs
  // --set-oidc-secret.
  it("never regenerates oidc-client-secret, even from a real zero-byte placeholder (install.sh's own OIDC_CLIENT_SECRET_FILE shape) — plans manual instead, pointing at configure.sh", () => {
    const targetDir = makeFixture({ withConfigure: false });
    writeFileSync(join(targetDir, ".orbit-secrets", "oidc-client-secret"), "");
    chmodSync(join(targetDir, ".orbit-secrets", "oidc-client-secret"), 0o600);

    const plan = runRepair(targetDir, ["--plan"]);
    expect(plan.stdout).toContain(
      "plan action=manual resolves=secret-missing mutation=none backup=not-required target=oidc-client-secret rollback=not-required expect=operator-action",
    );
    expect(plan.stderr).toContain("bash scripts/configure.sh --set-oidc-secret");

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      {},
      { input: "regenerate\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("dangerous result=empty done=0 failed=0 reason=none");
    expect(result.stdout).not.toContain("action=regenerate-secret resolves=secret-missing target=oidc-client-secret");

    const secretPath = join(targetDir, ".orbit-secrets", "oidc-client-secret");
    expect(readFileSync(secretPath, "utf8")).toBe("");
  });

  it("regenerates every distinct missing-secret target deferred in the same run, except oidc-client-secret (SF2-F10)", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));
    rmSync(join(targetDir, ".orbit-secrets", "oidc-client-secret"));

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      {},
      { input: "regenerate\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    const doneLines = lines(result.stdout).filter(
      (line) => line === "execute action=regenerate-secret resolves=secret-missing result=done",
    );
    expect(doneLines).toHaveLength(1);
    expect(result.stdout).toContain("dangerous result=complete done=1 failed=0 reason=none");
    expect(result.stdout).toContain("execute action=manual resolves=secret-missing result=skipped");

    const sessionSecret = readFileSync(join(targetDir, ".orbit-secrets", "session-secret"), "utf8").trim();
    expect(sessionSecret).toMatch(HEX_SECRET_PATTERN);
    expect(statSync(join(targetDir, ".orbit-secrets", "oidc-client-secret"), { throwIfNoEntry: false })).toBeFalsy();
  });

  // SS1-S5 (#1151): a freshly minted secret is useless to the running
  // application until orbit-app restarts and re-resolves the bind-mounted
  // secret file (the same #629 lesson regenerate-secret was missing).
  it("restarts orbit-app after regenerating a secret, so the new value actually reaches the running container", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));
    const restartLogPath = join(scratchDir(), "restart.log");

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { restartLogPath },
      { input: "regenerate\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain("dangerous result=complete done=1 failed=0 reason=none");
    const restarted = readFileSync(restartLogPath, "utf8").trim().split("\n").filter(Boolean);
    expect(restarted).toEqual(["3333bbbb4444"]); // the app container id, exactly once
  });

  it("reports failure (never a silent success) when the new secret was written but restarting orbit-app itself failed", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { restartFails: true },
      { input: "regenerate\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("dangerous result=failed done=0 failed=1 reason=step-failed");
    expect(result.stderr).toContain("restarting orbit-app failed");
    expect(result.stderr).toContain("still using the OLD value");

    // The new secret material WAS written — only the restart failed — so
    // this is never reported as if nothing happened.
    const sessionSecret = readFileSync(join(targetDir, ".orbit-secrets", "session-secret"), "utf8").trim();
    expect(sessionSecret).toMatch(HEX_SECRET_PATTERN);
  });

  // --- step failure: TOCTOU re-proof catches a change during the approval
  // window, leaving the secret recoverable (still absent, never corrupted) --

  it("a permissions change on the secrets directory during the approval window fails the step cleanly: reason=step-failed, exit 4, secret still absent and recoverable on retry", async () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));

    const spawned = spawnRepair(targetDir, ["--execute", "--dangerous"], {}, { env: { ORBIT_REPAIR_TTY_INPUT: "1" } });

    try {
      await waitForStderr(spawned, (text) => text.includes("type 'regenerate'"));
      // Simulates a concurrent process/operator narrowing the secrets
      // directory's permissions in the window between the plan preview and
      // the operator's typed confirmation — exactly the TOCTOU gap
      // do_regenerate_secret_step's own re-proof (mirroring
      // fix-permissions') exists to catch.
      chmodSync(join(targetDir, ".orbit-secrets"), 0o500);
      spawned.child.stdin.write("regenerate\n");
      spawned.child.stdin.end();

      const result = await spawned.exited;

      expect(result.status, result.stderr + result.stdout).toBe(4);
      expect(result.stdoutText()).toContain("dangerous result=failed done=0 failed=1 reason=step-failed");
      expect(result.stdoutText()).toContain(
        "execute action=regenerate-secret resolves=secret-missing result=failed",
      );
      expect(result.stderrText()).toContain("stage two regenerate-secret step");

      // Recoverable: nothing was written. Restore the directory mode an
      // operator would fix, and confirm a plain retry still works.
      chmodSync(join(targetDir, ".orbit-secrets"), 0o700);
      expect(existsSync(join(targetDir, ".orbit-secrets", "session-secret"))).toBe(false);
      const leftoverStaging = secretsDirEntries(targetDir).filter((name) => name.startsWith(".installing."));
      expect(leftoverStaging).toHaveLength(0);

      const retry = runRepair(
        targetDir,
        ["--execute", "--dangerous"],
        {},
        { input: "regenerate\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
      );
      expect(retry.status, retry.stderr + retry.stdout).toBe(0);
      expect(
        readFileSync(join(targetDir, ".orbit-secrets", "session-secret"), "utf8").trim(),
      ).toMatch(HEX_SECRET_PATTERN);
    } finally {
      chmodSync(join(targetDir, ".orbit-secrets"), 0o700);
    }
  });

  // O-R1 (#1679): an earlier target already written must not be lost to a
  // later failure. Today the batch stops before the restart and says nothing
  // changed, so a re-run (which finds nothing missing) never restarts orbit-app.
  it("O-R1: when a later target fails after an earlier one was written, says so and still restarts orbit-app (or says a restart is needed)", async () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));
    rmSync(join(targetDir, ".orbit-secrets", "postgres-password"));
    const restartLogPath = join(scratchDir(), "restart.log");

    const spawned = spawnRepair(targetDir, ["--execute", "--dangerous"], { restartLogPath }, { env: { ORBIT_REPAIR_TTY_INPUT: "1" } });
    await waitForStderr(spawned, (text) => text.includes("type 'regenerate'"));
    // postgres-password (the second target) reappears in the approval window,
    // so its re-proof refuses while session-secret (first) is still written.
    writeFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), "appeared-in-the-gap\n", { mode: 0o600 });
    spawned.child.stdin.write("regenerate\n");
    spawned.child.stdin.end();
    const result = await spawned.exited;

    expect(result.status, result.stderr + result.stdout).toBe(4);
    // The earlier target really was written.
    expect(readFileSync(join(targetDir, ".orbit-secrets", "session-secret"), "utf8").trim()).toMatch(HEX_SECRET_PATTERN);
    // So the operator must not be told nothing changed.
    expect(result.stderrText()).not.toContain("the deployment is unchanged here");
    const restarted = existsSync(restartLogPath) && readFileSync(restartLogPath, "utf8").includes("3333bbbb4444");
    const toldToRestart = /restart orbit-app/i.test(result.stderrText()) && /session-secret/.test(result.stderrText());
    expect(restarted || toldToRestart, `neither restarted orbit-app nor said a restart is needed.\n${result.stderrText()}`).toBe(true);
  });

  // O-F1 / O-F4 (#1679): `compose up -d` does not restart a running container
  // whose config is unchanged; repair itself uses `docker restart`.
  it("O-F1/O-F4: the regenerate restart-failure guidance names a command that restarts (docker restart), not compose up -d", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { restartFails: true },
      { input: "regenerate\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.stderr).toContain("restarting orbit-app failed");
    expect(result.stderr).not.toMatch(/up -d/);
    expect(result.stderr).toMatch(/docker restart/);
  });

  // --- mixed dangerous batch: rotate-database-credential AND
  // regenerate-secret together in one run --------------------------------

  it("a mixed dangerous batch (retained-volume rotation + an unrelated missing secret) requires BOTH typed words in turn, then executes both", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "postgres-password"));
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));
    const restartLogPath = join(scratchDir(), "restart.log");

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { volumes: ["repairtest_orbit-db-data"], restartLogPath },
      { input: "rotate\nregenerate\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain(
      "execute action=rotate-database-credential resolves=secret-missing result=done",
    );
    expect(result.stdout).toContain(
      "execute action=rotate-database-credential resolves=volume-retained-without-credentials result=done",
    );
    expect(result.stdout).toContain("execute action=regenerate-secret resolves=secret-missing result=done");
    expect(result.stdout).toContain("dangerous result=complete done=3 failed=0 reason=none");

    expect(
      readFileSync(join(targetDir, ".orbit-secrets", "postgres-password"), "utf8").trim(),
    ).toMatch(HEX_SECRET_PATTERN);
    expect(
      readFileSync(join(targetDir, ".orbit-secrets", "session-secret"), "utf8").trim(),
    ).toMatch(HEX_SECRET_PATTERN);

    // #1151 RANGE-F7: rotate runs first (its own restart-services step
    // restarts orbit-db then orbit-app, memoizing
    // service_restart_result[orbit-app]=done), then regenerate-secret
    // writes a fresh session-secret and must restart orbit-app itself
    // rather than silently skipping on that same memo -- otherwise the
    // running container keeps the OLD session-secret despite the batch
    // reporting done. Three restarts, not two: orbit-db, orbit-app
    // (rotation), orbit-app again (regenerate) -- container ids
    // 1111aaaa2222 (orbit-db) and 3333bbbb4444 (orbit-app), same fixture
    // the #629 rotation-restart test above uses.
    const restarted = readFileSync(restartLogPath, "utf8").trim().split("\n").filter(Boolean);
    expect(restarted).toEqual(["1111aaaa2222", "3333bbbb4444", "3333bbbb4444"]);
  });

  it("in a mixed batch, refusing the SECOND word (regenerate) refuses the WHOLE batch — the credential is never rotated either, even though 'rotate' was typed correctly", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "postgres-password"));
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));
    const argvLogPath = join(scratchDir(), "argv.log");

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { volumes: ["repairtest_orbit-db-data"], argvLogPath },
      { input: "rotate\nwrong\nwrong\nwrong\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(6);
    expect(result.stdout).toContain("dangerous result=refused done=0 failed=0 reason=refused-by-operator");
    expect(existsSync(join(targetDir, ".orbit-secrets", "postgres-password"))).toBe(false);
    expect(existsSync(join(targetDir, ".orbit-secrets", "session-secret"))).toBe(false);
    expect(findCheckpointDir(targetDir)).toBeNull();
    const argvLog = existsSync(argvLogPath) ? readFileSync(argvLogPath, "utf8") : "";
    expect(argvLog).not.toContain("ALTER ROLE");
  });

  // --- output hygiene: no path, secret value or raw error anywhere --------

  it("never discloses the generated secret value, a path, or a raw error on stdout, stderr, argv or logs", () => {
    const targetDir = makeFixture({ withConfigure: false });
    rmSync(join(targetDir, ".orbit-secrets", "session-secret"));
    const argvLogPath = join(scratchDir(), "argv.log");

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { argvLogPath },
      { input: "regenerate\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    expect(result.status, result.stderr + result.stdout).toBe(0);
    const newSecret = readFileSync(join(targetDir, ".orbit-secrets", "session-secret"), "utf8").trim();
    expect(result.stdout).not.toContain(newSecret);
    expect(result.stderr).not.toContain(newSecret);
    expect(result.stdout).not.toContain(targetDir);
    expect(result.stderr).not.toContain(targetDir);
    expect(result.stdout).not.toContain(".orbit-secrets");
    expectStdoutIsEnumOnly(result.stdout);
    const argvLog = existsSync(argvLogPath) ? readFileSync(argvLogPath, "utf8") : "";
    expect(argvLog).not.toContain(newSecret);
  });
});

// issue #383 finding 4: unlike install.sh/restore.sh/backup.sh/configure.sh
// (all `trap cleanup EXIT`), repair.sh registered no trap at all, so an
// abrupt termination (Ctrl-C, SIGTERM) mid-`--execute` left this run's own
// private recovery directory (`.orbit-repair-recovery.*`, holding plaintext
// copies of whatever restore-transaction had touched so far) behind
// forever, with no message to the operator. The fix adds `trap cleanup
// EXIT`, mirroring the other scripts' shape: it removes the recovery
// directory (the same removal cleanup_recovery_dir already performs at the
// end of every normal run) and prints interrupt guidance, without ever
// printing the recovery directory's own path (the "Privacy" contract is
// unchanged).
describe("scripts/repair.sh EXIT trap (issue #383 finding 4)", () => {
  it("removes its own private recovery directory and prints interrupt guidance when killed mid-run, instead of leaving it behind silently", async () => {
    const targetDir = makeCredentialMismatchFixture();
    makeStagingTransaction(targetDir, {
      envBackupLines: ["APP_URL=https://orbit.old-good-state.internal", "COMPOSE_PROJECT_NAME=repairtest"],
    });

    const spawned = spawnRepair(
      targetDir,
      ["--execute", "--safe-only", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      { env: { ORBIT_REPAIR_TTY_INPUT: "1" } },
    );

    try {
      // Approve the safe batch: restore-transaction runs, which opens this
      // run's private recovery directory (the only action class that ever
      // needs one — see "Private recovery directory" in repair.sh's own
      // header). Then wait for the dangerous batch's own typed-word prompt
      // — the natural pause point after the recovery directory exists but
      // before execute_repair's own end-of-run cleanup_recovery_dir has had
      // a chance to run.
      await waitForStderr(spawned, (text) => text.includes("Proceed? [y/N]"));
      spawned.child.stdin.write("y\n");
      await waitForStderr(spawned, (text) => text.includes("type 'rotate'"));

      // Confirm the recovery directory genuinely exists before the kill —
      // otherwise this test would trivially pass for the wrong reason.
      const beforeKill = readdirSync(targetDir).filter((name) => name.startsWith(".orbit-repair-recovery."));
      expect(beforeKill).toHaveLength(1);

      spawned.child.kill("SIGTERM");
      const result = await spawned.exited;

      expect(result.signal).toBe("SIGTERM");
      expect(result.stderrText()).toContain("interrupted before completion");
      // Never discloses the recovery directory's own path, killed or not.
      expect(result.stderrText()).not.toContain(beforeKill[0]);
      const afterKill = readdirSync(targetDir).filter((name) => name.startsWith(".orbit-repair-recovery."));
      expect(afterKill).toHaveLength(0);
    } finally {
      if (!spawned.child.killed) {
        spawned.child.kill("SIGKILL");
      }
    }
  });

  // The test above kills at a safe moment: repair.sh is parked at a prompt,
  // long after the recovery directory was both created and named. That
  // proves the trap removes what it knows about, and it passed throughout
  // #655 — during which CI twice caught a real orphan.
  //
  // The gap was the creation itself. `recovery_dir="$(mktemp -d ...)"` is
  // two events, not one: mktemp's mkdir, then the assignment. A fatal
  // signal in between kills the shell with the directory on disk and
  // $recovery_dir still empty, so the trap removes nothing. The window is
  // microseconds wide, which is why CI hit it roughly one run in a hundred
  // rather than never or always.
  //
  // Stretching the window makes it deterministic: a mkdir shim that sleeps
  // after creating the directory holds repair.sh inside creation while the
  // TERM lands. Under the old shape this test fails every run; under
  // assign-the-name-first it passes every run, because there is no moment
  // at which the directory exists and the trap cannot name it.
  it("removes the recovery directory even when killed during its creation, not only afterwards", async () => {
    const targetDir = makeCredentialMismatchFixture();
    makeStagingTransaction(targetDir, {
      envBackupLines: ["APP_URL=https://orbit.old-good-state.internal", "COMPOSE_PROJECT_NAME=repairtest"],
    });

    // Shims both commands that can create the directory: mkdir for the
    // current shape, mktemp for the shape #655 fixed, so this test keeps
    // its teeth if that construction ever comes back.
    const shimDir = mkdtempSync(join(tmpdir(), "orbit-repair-window-"));
    writeFileSync(
      join(shimDir, "mkdir"),
      ['#!/usr/bin/env bash', '/bin/mkdir "$@"; rc=$?', "sleep 0.3", 'exit "$rc"'].join("\n"),
      { mode: 0o755 },
    );
    writeFileSync(
      join(shimDir, "mktemp"),
      ['#!/usr/bin/env bash', 'created="$(/usr/bin/mktemp "$@")" || exit', "printf '%s\\n' \"$created\"", "sleep 0.3"].join("\n"),
      { mode: 0o755 },
    );

    const spawned = spawnRepair(
      targetDir,
      ["--execute", "--safe-only"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      { env: { ORBIT_REPAIR_TTY_INPUT: "1", PATH: `${shimDir}:${process.env.PATH}` } },
    );

    try {
      await waitForStderr(spawned, (text) => text.includes("Proceed? [y/N]"));
      spawned.child.stdin.write("y\n");

      // Signal on the directory's first appearance on disk — which, with
      // the shim holding creation open, is while repair.sh is still inside
      // it. Polling the filesystem rather than a log line keeps the trigger
      // the precondition itself.
      const deadline = Date.now() + 10_000;
      let appeared = false;
      while (Date.now() < deadline) {
        if (readdirSync(targetDir).some((name) => name.startsWith(".orbit-repair-recovery."))) {
          appeared = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(appeared).toBe(true);

      spawned.child.kill("SIGTERM");
      const result = await spawned.exited;
      expect(result.signal).toBe("SIGTERM");

      const afterKill = readdirSync(targetDir).filter((name) => name.startsWith(".orbit-repair-recovery."));
      expect(afterKill).toEqual([]);
    } finally {
      if (!spawned.child.killed) {
        spawned.child.kill("SIGKILL");
      }
      rmSync(shimDir, { recursive: true, force: true });
    }
    // This test gives itself 10 seconds to watch the directory appear, and
    // then still has to kill repair.sh and wait for it to exit: the file-level
    // PROCESS_TEST_TIMEOUT_MS budget is what lets those 10 seconds be spent
    // (#698); the spawnRepair watchdog fails it first if repair.sh hangs.
  });
});

// ---------------------------------------------------------------------------
// --export-diagnostics (issue #531, ADR-0014 decision 10)
// ---------------------------------------------------------------------------
//
// Decision 10: exported diagnostics are the deterministic --check/--plan
// stream and nothing else, plus exactly one identity line of already-safe
// metadata (configuration schema version, applied version, the digest-
// pinned image reference — public values under ADR-0008). The full content
// is printed to the terminal and explicitly confirmed before any file is
// written; allowlisting is inherited entirely from --check/--plan's own
// enum-only contract, never a second redaction layer.

const IDENTITY_DIGEST = "b".repeat(64);
const IDENTITY_APPLIED_DIGEST = `sha256:${IDENTITY_DIGEST}`;
const IDENTITY_IMAGE = `ghcr.io/tomlawesome/orbit@${IDENTITY_APPLIED_DIGEST}`;
const IDENTITY_LINE_PATTERN =
  /^identity schema_version=(?:\d{1,10}|unknown) applied_version=(?:v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)|unknown) image=(?:[A-Za-z0-9._:/-]+@sha256:[0-9a-f]{64}|unknown)$/;

// Overwrites .env-orbit with the three ADR-0014 decision 10 identity fields
// set to well-formed values by default — the exact shapes
// configuration.sh's own is_valid_applied_version/is_valid_applied_digest/
// is_valid_immutable_image validators require (configuration.sh:93-103;
// repair.sh mirrors rather than shares these per decision 2) — plus a
// representative spread of the OTHER configured values a real deployment
// carries (APP_URL, OIDC settings, a project name), so the leak test below
// has real non-identity values to prove absent. Pass `null` for
// schemaVersion/appliedVersion/image to omit that key entirely (the
// "missing" case); pass any other string to test the "malformed" case.
function writeIdentityEnv(targetDir, overrides = {}) {
  const schemaVersion = "schemaVersion" in overrides ? overrides.schemaVersion : "1";
  const appliedVersion = "appliedVersion" in overrides ? overrides.appliedVersion : "v1.2.0";
  const image = "image" in overrides ? overrides.image : IDENTITY_IMAGE;

  const envLines = [
    "APP_URL=https://orbit.repair-test.internal",
    ...(image === null ? [] : [`ORBIT_IMAGE=${image}`]),
    "OIDC_ISSUER=https://auth.repair-test.internal/application/o/orbit/",
    "OIDC_CLIENT_ID=repair-test-client",
    "OIDC_CLIENT_SECRET=repair-test-secret",
    "OIDC_CALLBACK_URL=https://orbit.repair-test.internal/api/auth/callback",
    "COMPOSE_PROJECT_NAME=repairtest",
    ...(schemaVersion === null ? [] : [`ORBIT_CONFIG_SCHEMA_VERSION=${schemaVersion}`]),
    ...(appliedVersion === null ? [] : [`ORBIT_CONFIG_APPLIED_VERSION=${appliedVersion}`]),
    `ORBIT_CONFIG_APPLIED_DIGEST=${IDENTITY_APPLIED_DIGEST}`,
    "",
  ].join("\n");
  writeFileSync(join(targetDir, ".env-orbit"), envLines);
  chmodSync(join(targetDir, ".env-orbit"), 0o600);
}

describe("scripts/repair.sh --export-diagnostics (issue #531, ADR-0014 decision 10)", () => {
  // The docker shim's own `app.image` must match ORBIT_IMAGE or the
  // unrelated stale-container check fires a warn finding, which would make
  // the preview/byte-identical tests below depend on an incidental finding
  // instead of the export-diagnostics contract itself.
  const HEALTHY_APP_OPTIONS = { app: { image: IDENTITY_IMAGE, health: "healthy" } };
  const DECLINE = { input: "n\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } };
  const ACCEPT = { input: "y\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } };

  // --- flag surface -----------------------------------------------------

  it("rejects a bare invocation with no mode", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, []);
    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("rejects --export-diagnostics combined with --check", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--export-diagnostics", "--check"]);
    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("rejects --export-diagnostics combined with --plan", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--plan", "--export-diagnostics"]);
    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("rejects --export-diagnostics combined with --execute", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--execute", "--export-diagnostics"]);
    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("rejects --safe-only alongside --export-diagnostics", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--export-diagnostics", "--safe-only"]);
    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("rejects --dangerous alongside --export-diagnostics", () => {
    const targetDir = makeFixture();
    const result = runRepair(targetDir, ["--export-diagnostics", "--dangerous"]);
    expect(result.status, result.stderr + result.stdout).toBe(2);
    expect(result.stderr).toContain("Usage:");
  });

  it("tolerates --plain in either order around --export-diagnostics", () => {
    const targetDir = makeFixture();
    const first = runRepair(targetDir, ["--export-diagnostics", "--plain"], {}, DECLINE);
    const second = runRepair(targetDir, ["--plain", "--export-diagnostics"], {}, DECLINE);
    expect(first.status, first.stderr + first.stdout).toBe(1);
    expect(second.status, second.stderr + second.stdout).toBe(1);
    expect(first.stdout).toBe(second.stdout);
  });

  it("exits 5 for a directory with no Orbit fingerprint: prints exactly the --check + --plan early content, never an identity line, a prompt, or a file", () => {
    const targetDir = scratchDir();
    mkdirSync(join(targetDir, "scripts"));
    writeFileSync(join(targetDir, "scripts", "repair.sh"), repairScriptSource);
    chmodSync(join(targetDir, "scripts", "repair.sh"), 0o755);

    const result = runRepair(targetDir, ["--export-diagnostics"]);

    expect(result.status, result.stderr + result.stdout).toBe(5);
    expect(lines(result.stdout)).toEqual([
      "finding class=not-orbit-directory target=directory severity=fail",
      "diagnosis result=failed checked=1 skipped=19",
      "plan action=manual resolves=not-orbit-directory mutation=none backup=not-required target=directory rollback=not-required expect=operator-action",
      "plan result=manual-required actions=0 manual=1",
    ]);
    expect(result.stdout).not.toContain("identity ");
    expect(result.stderr).not.toContain("[y/N]");
    expect(readdirSync(targetDir).some((name) => name.startsWith(".orbit-repair-diagnostics."))).toBe(false);
  });

  // --- preview content -------------------------------------------------

  it("previews the exact --check + --plan content plus the identity line, on stdout, before any confirmation prompt", () => {
    const targetDir = makeFixture({ withConfigure: false });
    writeIdentityEnv(targetDir);

    const checkResult = runRepair(targetDir, ["--check"], HEALTHY_APP_OPTIONS);
    const planResult = runRepair(targetDir, ["--plan"], HEALTHY_APP_OPTIONS);
    const result = runRepair(targetDir, ["--export-diagnostics"], HEALTHY_APP_OPTIONS, DECLINE);

    const expectedIdentity = `identity schema_version=1 applied_version=v1.2.0 image=${IDENTITY_IMAGE}`;
    expect(result.stdout).toBe(`${checkResult.stdout}${planResult.stdout}${expectedIdentity}\n`);
    expect(result.stderr).toContain("write the diagnostics above to a file? [y/N]");
  });

  // --- decline -----------------------------------------------------------

  it("declining writes nothing at all: no file, no temporary file left behind, exit 1, zero mutation", () => {
    const targetDir = makeFixture({ withConfigure: false });
    writeIdentityEnv(targetDir);
    const before = treeSnapshot(targetDir);

    const result = runRepair(targetDir, ["--export-diagnostics"], HEALTHY_APP_OPTIONS, DECLINE);

    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(treeSnapshot(targetDir)).toBe(before);
    expect(readdirSync(targetDir).some((name) => name.startsWith(".orbit-repair-diagnostics."))).toBe(false);
  });

  it("declines with no confirmation channel at all (fully non-interactive), without a prompt or a file", () => {
    const targetDir = makeFixture({ withConfigure: false });
    writeIdentityEnv(targetDir);
    const before = treeSnapshot(targetDir);

    const result = runRepair(targetDir, ["--export-diagnostics"], HEALTHY_APP_OPTIONS);

    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(result.stderr).not.toContain("[y/N]");
    expect(treeSnapshot(targetDir)).toBe(before);
    expect(readdirSync(targetDir).some((name) => name.startsWith(".orbit-repair-diagnostics."))).toBe(false);
  });

  // --- accept --------------------------------------------------------------

  it("accepting writes a mode-600 file whose content matches the preview, reporting the path on stderr only", () => {
    const targetDir = makeFixture({ withConfigure: false });
    writeIdentityEnv(targetDir);

    const result = runRepair(targetDir, ["--export-diagnostics"], HEALTHY_APP_OPTIONS, ACCEPT);

    expect(result.status, result.stderr + result.stdout).toBe(0);
    const written = readdirSync(targetDir).find((name) => name.startsWith(".orbit-repair-diagnostics."));
    expect(written).toBeDefined();
    const writtenPath = join(targetDir, written);
    expect(mode(writtenPath)).toBe("600");
    expect(readFileSync(writtenPath, "utf8")).toBe(result.stdout);
    expect(result.stdout).not.toContain(written);
    expect(result.stdout).not.toContain(targetDir);
    expect(result.stderr).toContain(written);
    expect(result.stderr).toContain("diagnostics exported to");
  });

  // --- identity line grammar ------------------------------------------------

  it("the identity line carries exactly three named fields matching a fixed grammar", () => {
    const targetDir = makeFixture({ withConfigure: false });
    writeIdentityEnv(targetDir);

    const result = runRepair(targetDir, ["--export-diagnostics"], HEALTHY_APP_OPTIONS, DECLINE);

    const identityLines = lines(result.stdout).filter((line) => line.startsWith("identity"));
    expect(identityLines).toHaveLength(1);
    expect(identityLines[0]).toMatch(IDENTITY_LINE_PATTERN);
    // "identity" + exactly 3 "key=value" tokens: a 4th field appended
    // anywhere would fail this even if it happened to look field-shaped.
    expect(identityLines[0].split(" ")).toHaveLength(4);
  });

  // --- the leak test: nothing but the three identity fields ever appears ---

  it("never contains any other configured value from .env-orbit — only the three identity fields, ever", () => {
    const targetDir = makeFixture({ withConfigure: false });
    writeIdentityEnv(targetDir);

    const result = runRepair(targetDir, ["--export-diagnostics"], HEALTHY_APP_OPTIONS, ACCEPT);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const written = readdirSync(targetDir).find((name) => name.startsWith(".orbit-repair-diagnostics."));
    const fileContent = readFileSync(join(targetDir, written), "utf8");

    const otherConfiguredValues = [
      "https://orbit.repair-test.internal", // APP_URL
      "https://auth.repair-test.internal/application/o/orbit/", // OIDC_ISSUER
      "repair-test-client", // OIDC_CLIENT_ID
      "repair-test-secret", // OIDC_CLIENT_SECRET
      "https://orbit.repair-test.internal/api/auth/callback", // OIDC_CALLBACK_URL
      "repairtest", // COMPOSE_PROJECT_NAME
      "a".repeat(64), // every .orbit-secrets file's raw value
    ];
    for (const value of otherConfiguredValues) {
      expect(result.stdout).not.toContain(value);
      expect(fileContent).not.toContain(value);
    }

    // The bounded exception: exactly the identity line's three fields.
    const expectedIdentity = `identity schema_version=1 applied_version=v1.2.0 image=${IDENTITY_IMAGE}`;
    expect(fileContent).toContain(expectedIdentity);
  });

  // --- missing/malformed identity fields -> placeholder, never the raw value

  describe("a missing or malformed identity field falls back to the fixed placeholder", () => {
    const scenarios = [
      { label: "missing schema_version", overrides: { schemaVersion: null }, field: "schema_version" },
      { label: "malformed schema_version (non-numeric)", overrides: { schemaVersion: "not-a-number" }, field: "schema_version" },
      { label: "missing applied_version", overrides: { appliedVersion: null }, field: "applied_version" },
      { label: "malformed applied_version (missing v prefix)", overrides: { appliedVersion: "1.2.0" }, field: "applied_version" },
      { label: "missing image (ORBIT_IMAGE)", overrides: { image: null }, field: "image" },
      { label: "malformed image (not digest-pinned)", overrides: { image: "orbit-local:abcdef123456" }, field: "image" },
    ];

    for (const { label, overrides, field } of scenarios) {
      it(`${label} -> placeholder "unknown" for ${field}, raw value never appears, still exactly three fields`, () => {
        const targetDir = makeFixture({ withConfigure: false });
        writeIdentityEnv(targetDir, overrides);

        const result = runRepair(targetDir, ["--export-diagnostics"], {}, DECLINE);

        const identity = lines(result.stdout).find((line) => line.startsWith("identity"));
        expect(identity).toMatch(IDENTITY_LINE_PATTERN);
        expect(identity).toContain(`${field}=unknown`);
        expect(identity.split(" ")).toHaveLength(4);

        const rawValue = overrides[Object.keys(overrides)[0]];
        if (rawValue) {
          expect(result.stdout).not.toContain(rawValue);
        }
      });
    }
  });

  // --- determinism -----------------------------------------------------

  it("produces byte-identical output across two runs against identical state", () => {
    const targetDir = makeFixture({ withConfigure: false });
    writeIdentityEnv(targetDir);

    const first = runRepair(targetDir, ["--export-diagnostics"], HEALTHY_APP_OPTIONS, DECLINE);
    const second = runRepair(targetDir, ["--export-diagnostics"], HEALTHY_APP_OPTIONS, DECLINE);

    expect(first.status, first.stderr + first.stdout).toBe(second.status);
    expect(first.stdout).toBe(second.stdout);
  });
});

// --- #1576 step 3: folder-moved / folder-elsewhere / recreate-services ------
//
// Spec: the note-56175 design brief with owner answers 43a (unattended
// `--execute --safe-only` may recreate, on conditions) and 44c (Orbit never
// moves the folder; no `mv` anywhere). The fake docker answers the
// working_dir-label read from a labels file (see dockerShimScript's
// `workingDirLabelsPath`); the "old folder" in a label is a real temp path
// that either exists or does not.
describe("scripts/repair.sh: folder-moved and recreate-services (#1576 step 3)", () => {
  function movedWorld({ withConfigure = true, extraLabels = [], oldExists = false, hook = null } = {}) {
    const targetDir = makeFixture({ withConfigure });
    const scratch = scratchDir();
    const oldDir = join(scratch, "old-orbit-folder");
    if (oldExists) mkdirSync(oldDir);
    const labelsPath = join(scratch, "labels");
    writeFileSync(labelsPath, [oldDir, ...extraLabels].join("\n") + "\n");
    const argvLogPath = join(scratch, "argv.log");
    const composeUpLogPath = join(scratch, "up.log");
    let workingDirHookPath = "";
    if (hook) {
      workingDirHookPath = join(scratch, "hook.sh");
      writeFileSync(workingDirHookPath, hook({ oldDir, targetDir, labelsPath }));
    }
    const dockerOptions = { workingDirLabelsPath: labelsPath, workingDirHookPath, argvLogPath, composeUpLogPath };
    const run = (args, extraDocker = {}, runOptions = {}) =>
      runRepair(targetDir, args, { ...dockerOptions, ...extraDocker }, runOptions);
    const argv = () => (existsSync(argvLogPath) ? readFileSync(argvLogPath, "utf8") : "");
    const upLines = () => argv().split("\n").filter((line) => /(^| )up( |$)/.test(line) && line.startsWith("compose"));
    const upCwds = () => (existsSync(composeUpLogPath) ? readFileSync(composeUpLogPath, "utf8") : "");
    return { targetDir, scratch, oldDir, labelsPath, run, argv, upLines, upCwds };
  }

  // No run, in any mode, may issue a volume-removing, `down` or move command.
  function expectNoDestructiveCommand(world, result) {
    for (const line of world.argv().split("\n")) {
      expect(line, `argv: ${line}`).not.toMatch(/(^| )down( |$)/);
      // `-v` is a volume flag on compose and volume commands; the config
      // engine's own `docker run ... -v <dir>:/orbit-deploy:ro` mount is not.
      if (/^(compose|volume|rm|down)( |$)/.test(line)) expect(line, `argv: ${line}`).not.toMatch(/(^| )-v( |$)/);
      expect(line, `argv: ${line}`).not.toMatch(/volume rm/);
      expect(line, `argv: ${line}`).not.toMatch(/(^| )mv /);
    }
    expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/(^|[\s;&|'"`])mv\s+\S/m);
  }

  const MOVED_FINDING = "finding class=folder-moved target=deployment severity=fail";
  const ELSEWHERE_FINDING = "finding class=folder-elsewhere target=deployment severity=fail";

  describe("diagnosis", () => {
    it("reports folder-moved (fail) when a label names a folder that no longer exists", () => {
      const world = movedWorld();
      const result = world.run(["--check"]);
      expect(result.stdout).toContain(MOVED_FINDING);
      expect(result.stdout).not.toContain("folder-elsewhere");
      expect(result.status, result.stderr + result.stdout).toBe(4);
    });

    it("counts the new check: totals use 20", () => {
      const world = movedWorld();
      expect(lines(world.run(["--check"]).stdout).at(-1)).toBe("diagnosis result=failed checked=20 skipped=0");
    });

    it("reports folder-elsewhere (fail) when a label names another folder that still exists", () => {
      const world = movedWorld({ oldExists: true });
      const result = world.run(["--check"]);
      expect(result.stdout).toContain(ELSEWHERE_FINDING);
      expect(result.stdout).not.toContain("folder-moved");
    });

    it("folder-elsewhere wins over folder-moved when both kinds of label are present", () => {
      const other = scratchDir();
      const world = movedWorld({ extraLabels: [other] });
      const result = world.run(["--check"]);
      expect(result.stdout).toContain(ELSEWHERE_FINDING);
      expect(result.stdout).not.toContain("folder-moved");
    });

    it("reports neither when every label is this folder (trailing slash ignored)", () => {
      const world = movedWorld();
      writeFileSync(world.labelsPath, `${world.targetDir}\n${world.targetDir}/\n`);
      const result = world.run(["--check"]);
      expect(result.stdout).not.toContain("folder-moved");
      expect(result.stdout).not.toContain("folder-elsewhere");
      expect(lines(result.stdout)).toEqual(["diagnosis result=healthy checked=20 skipped=0"]);
    });

    it("compares by physical path too: a label that is a symlink to this folder is this folder", () => {
      const world = movedWorld();
      const link = join(world.scratch, "link-to-deployment");
      symlinkSync(world.targetDir, link);
      writeFileSync(world.labelsPath, `${link}\n`);
      const result = world.run(["--check"]);
      expect(result.stdout).not.toContain("folder-moved");
      expect(result.stdout).not.toContain("folder-elsewhere");
      expect(lines(result.stdout)).toEqual(["diagnosis result=healthy checked=20 skipped=0"]);
    });

    const malformed = [
      ["not absolute", "relative/old-orbit-zzmark"],
      ["over 4096 bytes", `/${"zzmark".repeat(700)}`],
      ["holding an escape control character", "/tmp/zzmark\u001b[31mred"],
      ["holding a tab control character", "/tmp/zzmark\tafter"],
      ["holding a carriage return", "/tmp/zzmark\rafter"],
    ];
    for (const [name, label] of malformed) {
      it(`a label ${name} gives neither finding, counts as not decided, and is never printed`, () => {
        const world = movedWorld();
        writeFileSync(world.labelsPath, `${label}\n`);
        for (const args of [["--check"], ["--plan"], ["--execute", "--safe-only"]]) {
          const result = world.run(args);
          expect(result.stdout).not.toContain("folder-moved");
          expect(result.stdout).not.toContain("folder-elsewhere");
          expect(result.stdout).not.toContain("zzmark");
          expect(result.stderr).not.toContain("zzmark");
          expect(result.stdout + result.stderr).not.toContain("\u001b[31m");
        }
        expect(lines(world.run(["--check"]).stdout).at(-1)).toBe("diagnosis result=healthy checked=19 skipped=1");
        expect(world.upLines()).toEqual([]);
      });
    }

    it("is skipped like the other checks when Docker is unavailable", () => {
      const world = movedWorld();
      const result = world.run(["--check"], { unavailable: true });
      expect(result.stdout).not.toContain("folder-moved");
      expect(lines(result.stdout).at(-1)).toBe("diagnosis result=healthy checked=11 skipped=9");
    });
  });

  describe("output channels", () => {
    it("puts no path on stdout in any mode, and the old folder on stderr in diagnosis, plan and execute", () => {
      const world = movedWorld();
      for (const args of [["--check"], ["--plan"], ["--execute", "--safe-only"]]) {
        const result = world.run(args);
        expect(result.stdout, args.join(" ")).not.toContain(world.oldDir);
        expect(result.stdout, args.join(" ")).not.toContain(world.scratch);
        expect(result.stderr, args.join(" ")).toContain(world.oldDir);
        expectNoDestructiveCommand(world, result);
      }
    });

    it("the machine-prompt run keeps stdout path-free and still names the old folder on stderr", () => {
      const world = movedWorld();
      const result = world.run(["--execute", "--safe-only"], {}, { env: { ORBIT_REPAIR_PROMPTS: "machine" }, input: "y\n" });
      expect(result.stdout).not.toContain(world.oldDir);
      expect(result.stderr).toContain(world.oldDir);
    });

    it("folder-elsewhere is manual only: plan action=manual, stderr names that folder and says to run Repair or Update from there, no mv", () => {
      const world = movedWorld({ oldExists: true });
      const result = world.run(["--plan"]);
      expect(result.stdout).toContain("plan action=manual resolves=folder-elsewhere");
      expect(result.stdout).not.toContain("recreate-services");
      expect(result.stdout).not.toContain(world.oldDir);
      expect(result.stderr).toMatch(/manual step:.*(Repair|Update)/s);
      expect(result.stderr).toContain(world.oldDir);
      expectNoDestructiveCommand(world, result);
    });

    it("folder-elsewhere is never executed: --execute --safe-only skips it and recreates nothing", () => {
      const world = movedWorld({ oldExists: true });
      const result = world.run(["--execute", "--safe-only"]);
      expect(result.stdout).toContain("execute action=manual resolves=folder-elsewhere result=skipped");
      expect(world.upLines()).toEqual([]);
      expectNoDestructiveCommand(world, result);
    });
  });

  describe("--plan", () => {
    it("plans folder-moved as recreate-services (mutation containers, no backup) and never as restart-services", () => {
      const world = movedWorld();
      const result = world.run(["--plan"]);
      expect(result.stdout).toContain(
        "plan action=recreate-services resolves=folder-moved mutation=containers backup=not-required target=deployment",
      );
      expect(result.stdout).not.toContain("plan action=restart-services");
      expect(result.status, result.stderr + result.stdout).toBe(3);
    });

    it("recreate-services REPLACES restart-services in a run that also has an unhealthy application", () => {
      const world = movedWorld();
      const result = world.run(["--plan"], { app: { present: true, health: "unhealthy" } });
      expect(result.stdout).toContain("plan action=recreate-services resolves=folder-moved");
      expect(result.stdout).not.toContain("plan action=restart-services");
    });

    it("folder-moved with services-not-running (db container absent) plans recreate-services and no start-services or restart-services", () => {
      const world = movedWorld();
      // The database volume is kept (#1804 point 5): without it the absent
      // database container raises database-volume-missing, which blocks the recreate.
      const state = { db: { present: false }, volumes: ["repairtest_orbit-db-data"] };
      const check = world.run(["--check"], state);
      expect(check.stdout).toContain(MOVED_FINDING);
      expect(check.stdout).toContain("finding class=services-not-running");
      const result = world.run(["--plan"], state);
      expect(result.stdout).toContain("plan action=recreate-services resolves=folder-moved");
      expect(result.stdout).not.toContain("plan action=start-services");
      expect(result.stdout).not.toContain("plan action=restart-services");
    });

    it("folder-moved with services-not-running: --execute --safe-only never runs a start-services step", () => {
      const world = movedWorld();
      const result = world.run(["--execute", "--safe-only"], { db: { present: false }, volumes: ["repairtest_orbit-db-data"] });
      expect(result.stdout).not.toContain("execute action=start-services");
      expect(result.stdout).not.toContain("execute action=restart-services");
    });

    it("folder-elsewhere with services-not-running plans services-not-running as manual, naming folder-elsewhere on stderr", () => {
      const world = movedWorld({ oldExists: true });
      const state = { db: { present: false } };
      const check = world.run(["--check"], state);
      expect(check.stdout).toContain(ELSEWHERE_FINDING);
      expect(check.stdout).toContain("finding class=services-not-running");
      const result = world.run(["--plan"], state);
      expect(result.stdout).toContain("plan action=manual resolves=services-not-running");
      expect(result.stdout).not.toContain("plan action=start-services");
      expect(result.stderr).toMatch(/folder-elsewhere/);
    });

    // #1798 point 3 (pins what 46de07ec already did for the plan line).
    it("plan and execute lines for recreate-services all match STDOUT_LINE_PATTERNS", () => {
      const world = movedWorld({ withConfigure: false });
      expectStdoutIsEnumOnly(world.run(["--plan"]).stdout);
      expectStdoutIsEnumOnly(world.run(["--execute", "--safe-only"]).stdout);
    });

    it("plan lines for start-services match STDOUT_LINE_PATTERNS", () => {
      const targetDir = makeFixture({ withConfigure: false });
      const state = { db: { present: false }, app: { present: false }, volumes: ["repairtest_orbit-db-data"] };
      const plan = runRepair(targetDir, ["--plan"], state);
      expect(plan.stdout).toContain("plan action=start-services resolves=services-not-running mutation=service-start");
      expectStdoutIsEnumOnly(plan.stdout);
    });

    it("does not mutate anything or recreate in --plan", () => {
      const world = movedWorld();
      const before = treeSnapshot(world.targetDir);
      const result = world.run(["--plan"]);
      expect(treeSnapshot(world.targetDir)).toBe(before);
      expect(world.upLines()).toEqual([]);
      expectNoDestructiveCommand(world, result);
    });
  });

  describe("--execute --safe-only", () => {
    it("UNATTENDED: recreates when the old folder is gone, with exactly the specified argv, from the deployment folder", () => {
      const world = movedWorld({ withConfigure: false });
      const result = world.run(["--execute", "--safe-only"]);

      expect(result.stdout).toContain("execute action=recreate-services resolves=folder-moved result=done");
      expect(result.stdout).toContain("execution result=complete done=1 failed=0");
      expect(result.stdout).not.toContain("prompt");
      expect(result.status, result.stderr + result.stdout).toBe(0);
      // One stderr line naming the old folder before it acts.
      expect(result.stderr).toContain(world.oldDir);
      expect(result.stderr).toMatch(/recreate-services/);

      const ups = world.upLines();
      expect(ups).toHaveLength(1);
      expect(ups[0]).toMatch(/--env-file \S*\.env-orbit up -d --no-build --force-recreate$/);
      expect(world.upCwds()).toBe(`cwd=${realpathSync(world.targetDir)}\n`);
      expect(world.argv()).not.toMatch(/^restart /m);
      expectNoDestructiveCommand(world, result);
    });

    it("honestly re-diagnoses afterwards: the recreate moved the label, so folder-moved is gone", () => {
      const world = movedWorld({ withConfigure: false });
      const result = world.run(["--execute", "--safe-only"]);
      expect(result.stdout).toContain("execution result=complete done=1 failed=0");
      const reDiagnosis = result.stdout.slice(result.stdout.indexOf("execution result="));
      expect(reDiagnosis).not.toContain("finding class=folder-moved");
      expect(reDiagnosis).not.toContain("finding class=folder-elsewhere");
    });

    it("recreate replaces restart-services: an unhealthy application is not also restarted", () => {
      const world = movedWorld({ withConfigure: false });
      const result = world.run(["--execute", "--safe-only"], { app: { present: true, health: "unhealthy" } });
      expect(result.stdout).toContain("execute action=recreate-services resolves=folder-moved result=done");
      expect(result.stdout).not.toContain("execute action=restart-services");
      expect(world.argv()).not.toMatch(/^restart /m);
    });

    it("reports failed when docker compose up itself fails", () => {
      const world = movedWorld({ withConfigure: false });
      const result = world.run(["--execute", "--safe-only"], { composeUpFails: true });
      expect(result.stdout).toContain("execute action=recreate-services resolves=folder-moved result=failed");
      expect(result.status, result.stderr + result.stdout).toBe(4);
      expectNoDestructiveCommand(world, result);
    });

    it("machine prompts: asks the safe-batch confirmation, and recreates on y", () => {
      const world = movedWorld({ withConfigure: false });
      const result = world.run(["--execute", "--safe-only"], {}, { env: { ORBIT_REPAIR_PROMPTS: "machine" }, input: "y\n" });
      expect(result.stdout).toContain("prompt field=safe-batch kind=confirm");
      expect(result.stdout).toContain("prompt-accept field=safe-batch");
      expect(result.stdout).toContain("execute action=recreate-services resolves=folder-moved result=done");
      expect(world.upLines()).toHaveLength(1);
    });

    it("machine prompts: a refusal does nothing", () => {
      const world = movedWorld({ withConfigure: false });
      const before = treeSnapshot(world.targetDir);
      const result = world.run(["--execute", "--safe-only"], {}, { env: { ORBIT_REPAIR_PROMPTS: "machine" }, input: "n\n" });
      expect(result.stdout).toContain("prompt-abort field=safe-batch");
      expect(world.upLines()).toEqual([]);
      expect(treeSnapshot(world.targetDir)).toBe(before);
    });

    it("at a terminal: asks [y/N], and recreates on y", () => {
      const world = movedWorld({ withConfigure: false });
      const result = world.run(["--execute", "--safe-only"], {}, { env: { ORBIT_REPAIR_TTY_INPUT: "1" }, input: "y\n" });
      expect(result.stderr).toContain("Proceed? [y/N]");
      expect(result.stdout).toContain("execute action=recreate-services resolves=folder-moved result=done");
      expect(world.upLines()).toHaveLength(1);
    });

    it("at a terminal: N does nothing", () => {
      const world = movedWorld({ withConfigure: false });
      const result = world.run(["--execute", "--safe-only"], {}, { env: { ORBIT_REPAIR_TTY_INPUT: "1" }, input: "n\n" });
      expect(result.stdout).toContain("plan action=recreate-services resolves=folder-moved");
      expect(result.stdout).not.toContain("result=done");
      expect(world.upLines()).toEqual([]);
    });

    // --- the four execution-time refusals. Each is read again at execution,
    // never trusted from the diagnosis: the diagnosis sees a plain
    // folder-moved (so recreate-services is planned) and the shim's hook then
    // changes the world right after that first label read.
    function expectRefusal(world, result, reason) {
      expect(result.stdout).toMatch(/execute action=recreate-services resolves=folder-moved result=(failed|skipped)/);
      expect(result.stdout).not.toContain("resolves=folder-moved result=done");
      expect(world.upLines()).toEqual([]);
      expect(world.argv()).not.toMatch(/^restart /m);
      expect(result.stderr).toMatch(/recreate-services/);
      expect(result.stderr).toMatch(reason);
      expect(result.stdout).not.toContain(world.oldDir);
      expectNoDestructiveCommand(world, result);
    }

    it("refuses, doing nothing, when the old folder exists again by execution time", () => {
      const world = movedWorld({ withConfigure: false, hook: (w) => `mkdir -p '${w.oldDir}'\n` });
      expectRefusal(world, world.run(["--execute", "--safe-only"]), /exist/i);
    });

    it("refuses, doing nothing, when a label names another existing folder by execution time", () => {
      const other = scratchDir();
      const world = movedWorld({ withConfigure: false, hook: (w) => `printf '%s\\n' '${other}' >> '${w.labelsPath}'\n` });
      expectRefusal(world, world.run(["--execute", "--safe-only"]), /another|other folder|elsewhere/i);
    });

    it("refuses, doing nothing, when a secret goes missing by execution time", () => {
      const world = movedWorld({ withConfigure: false, hook: (w) => `rm -f '${w.targetDir}/.orbit-secrets/session-secret'\n` });
      expectRefusal(world, world.run(["--execute", "--safe-only"]), /secret/i);
    });

    it("refuses, doing nothing, when a secret's permissions go wrong by execution time", () => {
      const world = movedWorld({ withConfigure: false, hook: (w) => `chmod 644 '${w.targetDir}/.orbit-secrets/document-kek'\n` });
      expectRefusal(world, world.run(["--execute", "--safe-only"]), /secret/i);
    });

    it("refuses, doing nothing, when .env-orbit is missing by execution time", () => {
      const world = movedWorld({ withConfigure: false, hook: (w) => `rm -f '${w.targetDir}/.env-orbit'\n` });
      expectRefusal(world, world.run(["--execute", "--safe-only"]), /\.env-orbit/);
    });

    it("refuses, doing nothing, when the Compose file is missing by execution time", () => {
      const world = movedWorld({ withConfigure: false, hook: (w) => `rm -f '${w.targetDir}/docker-compose.yml'\n` });
      expectRefusal(world, world.run(["--execute", "--safe-only"]), /compose/i);
    });

    it("never recreates when the secret is already missing at diagnosis, in any consent mode", () => {
      for (const [runOptions, extra] of [
        [{}, null],
        [{ env: { ORBIT_REPAIR_PROMPTS: "machine" }, input: "y\n" }, null],
        [{ env: { ORBIT_REPAIR_TTY_INPUT: "1" }, input: "y\n" }, null],
      ]) {
        const world = movedWorld({ withConfigure: false });
        rmSync(join(world.targetDir, ".orbit-secrets", "session-secret"));
        const result = world.run(["--execute", "--safe-only"], {}, runOptions);
        void extra;
        expect(result.stdout).toContain("finding class=folder-moved");
        expect(result.stdout).toContain("finding class=secret-missing");
        expect(world.upLines()).toEqual([]);
        expect(result.stdout).not.toContain("execute action=recreate-services resolves=folder-moved result=done");
        expect(existsSync(join(world.targetDir, ".orbit-secrets", "session-secret"))).toBe(false);
        expectNoDestructiveCommand(world, result);
      }
    });

    it("never recreates when the old folder exists, or another folder exists, at diagnosis", () => {
      for (const world of [movedWorld({ withConfigure: false, oldExists: true }), movedWorld({ withConfigure: false, extraLabels: [scratchDir()] })]) {
        const result = world.run(["--execute", "--safe-only"]);
        expect(result.stdout).toContain("finding class=folder-elsewhere");
        expect(world.upLines()).toEqual([]);
        expect(result.stdout).not.toContain("recreate-services");
        expectNoDestructiveCommand(world, result);
      }
    });
  });

  describe("review findings", () => {
    it("A: compose up is pinned to the project repair resolved, whatever the shell's COMPOSE_PROJECT_NAME is", () => {
      const world = movedWorld({ withConfigure: false });
      const result = world.run(["--execute", "--safe-only"], {}, { env: { COMPOSE_PROJECT_NAME: "shellproj-zzmark" } });
      expect(result.stdout).toContain("execute action=recreate-services resolves=folder-moved result=done");
      const ups = world.upLines();
      expect(ups).toHaveLength(1);
      expect(ups[0]).toContain("--project-name repairtest");
      expect(ups[0]).not.toContain("shellproj-zzmark");
      expect(world.argv()).not.toContain("shellproj-zzmark");
    });

    it("B: refuses at execution when .env-orbit is present but diagnosis does not mark it ok (unsafe mode)", () => {
      const world = movedWorld({ withConfigure: false, hook: (w) => `chmod 644 '${w.targetDir}/.env-orbit'\n` });
      const result = world.run(["--execute", "--safe-only"]);
      expect(result.stdout).not.toContain("resolves=folder-moved result=done");
      expect(world.upLines()).toEqual([]);
      expect(result.stderr).toMatch(/recreate-services/);
      expect(result.stderr).toMatch(/\.env-orbit/);
      expectNoDestructiveCommand(world, result);
    });

    it("B: refuses at execution when .env-orbit is present but malformed (syntax error)", () => {
      const world = movedWorld({
        withConfigure: false,
        hook: (w) => `printf 'this is not = a valid\\n$(oops\\n' >> '${w.targetDir}/.env-orbit'\n`,
      });
      const result = world.run(["--execute", "--safe-only"]);
      expect(result.stdout).not.toContain("resolves=folder-moved result=done");
      expect(world.upLines()).toEqual([]);
      expect(result.stderr).toMatch(/recreate-services/);
      expect(result.stderr).toMatch(/\.env-orbit/);
    });

    it.skipIf(process.getuid?.() === 0)("C: an old folder under a parent the user cannot search is not gone", () => {
      const world = movedWorld();
      const parent = join(world.scratch, "locked-parent");
      const oldDir = join(parent, "old-orbit-folder");
      mkdirSync(oldDir, { recursive: true });
      writeFileSync(world.labelsPath, `${oldDir}\n`);
      chmodSync(parent, 0o000);
      try {
        for (const args of [["--check"], ["--plan"], ["--execute", "--safe-only"]]) {
          const result = world.run(args);
          expect(result.stdout, args.join(" ")).not.toContain("folder-moved");
          expect(result.stdout, args.join(" ")).not.toContain("recreate-services");
          expect(result.stderr, args.join(" ")).not.toMatch(/no longer exists/i);
          expect(result.stdout).not.toContain(oldDir);
        }
        expect(world.upLines()).toEqual([]);
      } finally {
        chmodSync(parent, 0o755);
      }
    });
  });
});

// Docs and guarantees for #1576 step 3 are pinned next to the repair stream
// contract, in scripts/repair-stream-contract.test.mjs.

// --- #1834 slice 3: the credential checkpoint is removed after a clean re-check
//
// Owner decision 11b (2026-11-14): "We need to be absolutely sure it's worked,
// then remove it." The checkpoint holds the OLD database password; once the
// ALTER ROLE lands it opens nothing but a volume snapshot the operator took
// themselves. Repair removes it in the same run, only after that run's own
// full re-diagnosis is clean (no postgres-password or database-credential
// finding, services ready) and no action in the run failed. "Orbit started"
// is never enough. Otherwise it is kept, named, and the next step is given;
// a later --execute run whose own re-check is clean removes it. --check and
// --plan never remove it. Reverses ADR-0014 section 6 for this one artefact.
describe("scripts/repair.sh credential checkpoint removal after a clean re-check (#1834)", () => {
  const checkpointDirs = (targetDir) =>
    readdirSync(targetDir).filter((name) => name.startsWith(".orbit-repair-checkpoint."));
  // A removal line says the checkpoint was removed; a line saying one was
  // kept ("... could not be removed") is not one.
  const removalLines = (stderr) =>
    lines(stderr).filter((line) => /checkpoint/i.test(line) && /removed/i.test(line) && !/kept/i.test(line));
  const rotateInput = { input: `rotate\n${ROTATE_PASSPHRASE}\n${ROTATE_PASSPHRASE}\n`, env: { ORBIT_REPAIR_TTY_INPUT: "1" } };

  // Kept-checkpoint guidance: one stderr line names the checkpoint (relative
  // path) and says it was kept, and stderr gives the next step (re-run repair).
  function expectKeptAndNamed(result, checkpointName) {
    const keptLines = lines(result.stderr).filter((line) => line.includes(checkpointName) && /kept/i.test(line));
    expect(keptLines.length, `no stderr line names ${checkpointName} as kept:\n${result.stderr}`).toBeGreaterThanOrEqual(1);
    expect(result.stderr).toMatch(/re-?run[^\n]*repair|repair[^\n]*--execute/i);
    expect(removalLines(result.stderr)).toEqual([]);
  }

  // The rotation lands and Orbit restarts healthy, but the database still
  // refuses the credential (no dbAuthMarkerPath, so the shim keeps answering
  // `mismatch`): the re-check is not clean.
  function rotateWithUncleanRecheck(targetDir) {
    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" } },
      rotateInput,
    );
    expect(result.stdout).toContain("execute action=rotate-database-credential resolves=database-credential-mismatch result=done");
    expect(lines(result.stdout).filter((line) => line === "finding class=database-credential-mismatch target=database severity=fail").length).toBeGreaterThanOrEqual(1);
    return result;
  }

  it("keeps the checkpoint when the re-check still reports the credential finding, even though the rotation ran and Orbit restarted healthy, and names it with the next step", () => {
    const targetDir = makeCredentialMismatchFixture();

    const result = rotateWithUncleanRecheck(targetDir);

    // Orbit started (restart done, app healthy) — never enough on its own.
    expect(lines(result.stdout).at(-1)).not.toMatch(/^diagnosis result=healthy/);
    const kept = checkpointDirs(targetDir);
    expect(kept).toHaveLength(1);
    expect(existsSync(findCheckpointBundle(targetDir))).toBe(true);
    // The kept checkpoint is an ORBKEK01 bundle in an owner-only folder with an
    // owner-only file: the format and modes the happy-path test no longer sees.
    expect(mode(join(targetDir, kept[0]))).toBe("700");
    expect(mode(findCheckpointBundle(targetDir))).toBe("600");
    expect(readFileSync(findCheckpointBundle(targetDir)).subarray(0, 8).toString("ascii")).toBe("ORBKEK01");
    expectKeptAndNamed(result, kept[0]);
    expectStdoutIsEnumOnly(result.stdout);
  });

  it("keeps the checkpoint when the credential is accepted but services are not ready in the re-check", () => {
    const targetDir = makeCredentialMismatchFixture();
    const dbAuthMarkerPath = join(scratchDir(), "db-auth-marker");

    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      {
        db: { present: true, ready: true, authResult: "mismatch" },
        app: { present: true, image: FIXTURE_IMAGE, health: "unhealthy" },
        dbAuthMarkerPath,
      },
      rotateInput,
    );

    expect(result.stdout).toContain("execute action=rotate-database-credential resolves=database-credential-mismatch result=done");
    expect(existsSync(dbAuthMarkerPath)).toBe(true);
    expect(lines(result.stdout).at(-1)).not.toMatch(/^diagnosis result=healthy/);
    const kept = checkpointDirs(targetDir);
    expect(kept).toHaveLength(1);
    expectKeptAndNamed(result, kept[0]);
  });

  it("keeps the checkpoint when an action in the run failed, even if the re-check itself comes back clean", () => {
    const targetDir = makeCredentialMismatchFixture();
    const dbAuthMarkerPath = join(scratchDir(), "db-auth-marker");

    // ALTER ROLE and update-config land (marker set, so the re-check's
    // credential probe passes); only the restart fails.
    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" }, dbAuthMarkerPath, restartFails: true },
      rotateInput,
    );

    expect(result.status, result.stderr + result.stdout).toBe(4);
    expect(result.stdout).toContain("dangerous result=failed done=0 failed=1 reason=step-failed");
    expect(existsSync(dbAuthMarkerPath)).toBe(true);
    expect(result.stdout).not.toContain("finding class=database-credential-mismatch");
    expect(checkpointDirs(targetDir)).toHaveLength(1);
    expect(removalLines(result.stderr)).toEqual([]);
  });

  it("a later --execute run whose own re-check is clean removes the kept checkpoint and says so in one line", () => {
    const targetDir = makeCredentialMismatchFixture();
    rotateWithUncleanRecheck(targetDir);
    expect(checkpointDirs(targetDir)).toHaveLength(1);

    // The operator follows the next step; the database now accepts the
    // rotated credential.
    const dbAuthMarkerPath = join(scratchDir(), "db-auth-marker");
    writeFileSync(dbAuthMarkerPath, "");
    const result = runRepair(targetDir, ["--execute", "--safe-only"], {
      db: { present: true, ready: true, authResult: "mismatch" },
      dbAuthMarkerPath,
    });

    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(lines(result.stdout).at(-1)).toMatch(/^diagnosis result=healthy/);
    expect(checkpointDirs(targetDir)).toEqual([]);
    expect(removalLines(result.stderr)).toHaveLength(1);
    expectStdoutIsEnumOnly(result.stdout);
  });

  it("a later --execute run whose re-check is still not clean keeps the checkpoint and names it again", () => {
    const targetDir = makeCredentialMismatchFixture();
    rotateWithUncleanRecheck(targetDir);
    const [checkpointName] = checkpointDirs(targetDir);

    const result = runRepair(targetDir, ["--execute", "--safe-only"], {
      db: { present: true, ready: true, authResult: "mismatch" },
    });

    expect(checkpointDirs(targetDir)).toEqual([checkpointName]);
    expectKeptAndNamed(result, checkpointName);
  });

  for (const args of [["--check"], ["--plan"]]) {
    it(`${args.join(" ")} never removes a kept checkpoint, even when the deployment is now healthy`, () => {
      const targetDir = makeCredentialMismatchFixture();
      rotateWithUncleanRecheck(targetDir);
      const [checkpointName] = checkpointDirs(targetDir);

      const dbAuthMarkerPath = join(scratchDir(), "db-auth-marker");
      writeFileSync(dbAuthMarkerPath, "");
      const result = runRepair(targetDir, args, {
        db: { present: true, ready: true, authResult: "mismatch" },
        dbAuthMarkerPath,
      });

      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(checkpointDirs(targetDir)).toEqual([checkpointName]);
      expect(existsSync(join(targetDir, checkpointName, "postgres-password.orbkek"))).toBe(true);
      expect(removalLines(result.stderr)).toEqual([]);
    });
  }

  // --- review gaps (#1834) ------------------------------------------------

  // A clean rotation run: the shim accepts the rotated credential once the
  // ALTER ROLE ran, so the re-check is healthy.
  function rotateWithCleanRecheck(targetDir, extraOptions = {}) {
    const dbAuthMarkerPath = join(scratchDir(), "db-auth-marker");
    const result = runRepair(
      targetDir,
      ["--execute", "--dangerous"],
      { db: { present: true, ready: true, authResult: "mismatch" }, dbAuthMarkerPath, ...extraOptions },
      rotateInput,
    );
    expect(result.stdout).toContain("execute action=rotate-database-credential resolves=database-credential-mismatch result=done");
    return result;
  }

  it("a re-check whose only finding is a warning (diagnosis result=attention, stale-container) keeps the checkpoint and prints the kept line", () => {
    const targetDir = makeCredentialMismatchFixture();
    const pinned = `ghcr.io/tomlawesome/orbit@sha256:${"a".repeat(64)}`;
    const running = `ghcr.io/tomlawesome/orbit@sha256:${"b".repeat(64)}`;
    writeDigestPinnedEnv(targetDir, pinned);

    const result = rotateWithCleanRecheck(targetDir, { app: { present: true, image: running, health: "healthy" } });

    expect(result.stdout).not.toContain("finding class=database-credential-mismatch");
    expect(lines(result.stdout)).toContain("finding class=stale-container target=container severity=warn");
    expect(lines(result.stdout).at(-1)).toMatch(/^diagnosis result=attention /);
    const kept = checkpointDirs(targetDir);
    expect(kept).toHaveLength(1);
    expectKeptAndNamed(result, kept[0]);
  });

  it("never removes a .orbit-repair-checkpoint.* entry that is a symlink, a plain file, or a folder holding an extra or dot file, and names each; the real bundle folder beside them is still removed after a clean re-check", () => {
    const targetDir = makeCredentialMismatchFixture();
    const bundleBytes = Buffer.from("ORBKEK01-not-a-real-bundle");
    const plantBundleDir = (dir, extras = []) => {
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, "postgres-password.orbkek"), bundleBytes, { mode: 0o600 });
      for (const name of extras) writeFileSync(join(dir, name), "operator note\n", { mode: 0o600 });
    };
    const outsideDir = join(scratchDir(), "outside-checkpoint");
    plantBundleDir(outsideDir);
    const decoys = {
      symlink: ".orbit-repair-checkpoint.lnk000",
      plainFile: ".orbit-repair-checkpoint.file00",
      extraFile: ".orbit-repair-checkpoint.extra0",
      dotFile: ".orbit-repair-checkpoint.dot000",
    };
    symlinkSync(outsideDir, join(targetDir, decoys.symlink));
    writeFileSync(join(targetDir, decoys.plainFile), bundleBytes, { mode: 0o600 });
    plantBundleDir(join(targetDir, decoys.extraFile), ["notes.txt"]);
    plantBundleDir(join(targetDir, decoys.dotFile), [".hidden"]);

    const result = rotateWithCleanRecheck(targetDir);

    expect(lines(result.stdout).at(-1)).toMatch(/^diagnosis result=healthy /);
    // Only the decoys remain: this run's own bundle folder was removed.
    expect(checkpointDirs(targetDir).sort()).toEqual(Object.values(decoys).sort());
    expect(lstatSync(join(targetDir, decoys.symlink)).isSymbolicLink()).toBe(true);
    expect(existsSync(join(outsideDir, "postgres-password.orbkek"))).toBe(true);
    expect(readFileSync(join(targetDir, decoys.plainFile))).toEqual(bundleBytes);
    expect(existsSync(join(targetDir, decoys.extraFile, "notes.txt"))).toBe(true);
    expect(existsSync(join(targetDir, decoys.extraFile, "postgres-password.orbkek"))).toBe(true);
    expect(existsSync(join(targetDir, decoys.dotFile, ".hidden"))).toBe(true);
    expect(existsSync(join(targetDir, decoys.dotFile, "postgres-password.orbkek"))).toBe(true);
    for (const name of Object.values(decoys)) {
      expect(lines(result.stderr).some((line) => line.includes(name)), `${name} is not named on stderr`).toBe(true);
    }
    expect(removalLines(result.stderr)).toHaveLength(1);
  });

  it("does not remove a checkpoint folder created after this run started (a second, concurrent repair run's), only its own", () => {
    const targetDir = makeCredentialMismatchFixture();
    const foreign = ".orbit-repair-checkpoint.other1";
    const restartHookPath = join(scratchDir(), "second-run.sh");
    // Runs at the first restart, i.e. after this run's checkpoint step:
    // another run checkpoints in the same shape repair creates.
    writeFileSync(
      restartHookPath,
      [
        `mkdir -m 700 '${join(targetDir, foreign)}'`,
        `printf 'ORBKEK01-second-run' > '${join(targetDir, foreign, "postgres-password.orbkek")}'`,
        `chmod 600 '${join(targetDir, foreign, "postgres-password.orbkek")}'`,
        "",
      ].join("\n"),
    );

    const result = rotateWithCleanRecheck(targetDir, { restartHookPath });

    expect(existsSync(`${restartHookPath}.ran`)).toBe(true);
    expect(lines(result.stdout).at(-1)).toMatch(/^diagnosis result=healthy /);
    expect(checkpointDirs(targetDir)).toEqual([foreign]);
    expect(existsSync(join(targetDir, foreign, "postgres-password.orbkek"))).toBe(true);
    expect(removalLines(result.stderr).some((line) => line.includes(foreign))).toBe(false);
  });

  // check_database_reachability's silent `return 0` paths skip the credential
  // check. In this harness none of them can end in a healthy re-check (each
  // raises a finding of its own: services-not-running for the no-application
  // and borrowed-copy paths, database-credential-unverifiable for an
  // application reader stuck on 97, secret-missing for no readable secret),
  // so these pin the outcome: an unchecked credential never removes it.
  for (const [label, dockerOptions, prepare] of [
    ["no application container (borrowed database copy)", { app: { present: false } }, null],
    ["an application reader that cannot read its secret (status 97)", { appSecretReadable: false }, null],
    ["no readable postgres-password secret", {}, (targetDir) => rmSync(join(targetDir, ".orbit-secrets", "postgres-password"))],
  ]) {
    it(`keeps the checkpoint when the re-check skipped the credential check: ${label}`, () => {
      const targetDir = makeCredentialMismatchFixture();
      rotateWithUncleanRecheck(targetDir);
      const [checkpointName] = checkpointDirs(targetDir);
      if (prepare) prepare(targetDir);
      const dbAuthMarkerPath = join(scratchDir(), "db-auth-marker");
      writeFileSync(dbAuthMarkerPath, "");

      const result = runRepair(
        targetDir,
        ["--execute", "--safe-only"],
        { db: { present: true, ready: true, authResult: "mismatch" }, dbAuthMarkerPath, ...dockerOptions },
        { env: { ORBIT_REPAIR_APP_SECRET_BUDGET: "1" } },
      );

      expect(lines(result.stdout).at(-1)).not.toMatch(/^diagnosis result=healthy /);
      expect(checkpointDirs(targetDir)).toEqual([checkpointName]);
      expectKeptAndNamed(result, checkpointName);
    });
  }

  it("the exit 5 path (diagnosis stops early: not-orbit-directory) prints the kept line", () => {
    const targetDir = makeCredentialMismatchFixture();
    rotateWithUncleanRecheck(targetDir);
    const [checkpointName] = checkpointDirs(targetDir);
    // Exit 5 is reached only when no Orbit fingerprint is left (no
    // .env-orbit, docker-compose.yml, .orbit-secrets or install staging);
    // the checkpoint folder is not a fingerprint.
    for (const name of [".env-orbit", "docker-compose.yml", ".orbit-secrets"]) {
      rmSync(join(targetDir, name), { recursive: true, force: true });
    }

    const result = runRepair(targetDir, ["--execute", "--safe-only"]);

    expect(result.status, result.stderr + result.stdout).toBe(5);
    expect(checkpointDirs(targetDir)).toEqual([checkpointName]);
    expectKeptAndNamed(result, checkpointName);
  });

  it("the exit 6 path (deployment version unsupported) prints the kept line with a next step that names the version problem, not a re-run that refuses the same way", () => {
    const targetDir = makeCredentialMismatchFixture();
    rotateWithUncleanRecheck(targetDir);
    const [checkpointName] = checkpointDirs(targetDir);
    writeVersionedEnv(targetDir, null);

    const result = runRepair(targetDir, ["--execute", "--safe-only"], {
      db: { present: true, ready: true, authResult: "mismatch" },
    });

    expect(result.status, result.stderr + result.stdout).toBe(6);
    expect(checkpointDirs(targetDir)).toEqual([checkpointName]);
    const stderrLines = lines(result.stderr);
    expect(stderrLines.some((line) => line.includes(checkpointName) && /kept/i.test(line))).toBe(true);
    expect(result.stderr).not.toMatch(/re-?run[^\n]*repair\.sh --execute/i);
    expect(
      stderrLines.some((line) => /next step/i.test(line) && /version/i.test(line)),
      `no next-step line names the version problem:\n${result.stderr}`,
    ).toBe(true);
    expect(removalLines(result.stderr)).toEqual([]);
  });
});
