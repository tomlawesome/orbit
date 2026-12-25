// The fake `docker` generator the repair.sh suites share (repair.test.mjs,
// repair-start-services.test.mjs, repair-test-harness.mjs and
// repair-local-oidc-2015.test.mjs). It lived in repair.test.mjs and the
// others lifted its source text; a module of its own lets them import it
// without registering repair.test.mjs's tests (#2015).
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));

// The engine behind configure.sh --check (#1210) refuses ORBIT_CONFIG_APPLIED_VERSION
// without a matching ORBIT_CONFIG_APPLIED_DIGEST, and the digest must be the
// one ORBIT_IMAGE is pinned to, so every healthy fixture pins a digest image.
export const FIXTURE_IMAGE_DIGEST = `sha256:${"d".repeat(64)}`;
export const FIXTURE_IMAGE = `ghcr.io/tomlawesome/orbit@${FIXTURE_IMAGE_DIGEST}`;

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

export function dockerShimScript({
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
  // `restartLogPath`, when set, appends the container id of every
  // `docker restart` that names one to that file, one per line, in call order.
  // The line is written before the `restartFails` exit, so a restart made to
  // fail is logged too. A rotation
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
