// #2021 and #2028 (update dead ends): shared fixture for the suites in which Orbit's database does not answer
// (install.update-database-*.test.mjs), and for those that count or hold the reading of an update's backup
// (install.update-backup-read-2028.test.mjs, install.update-forward-volume-2028.test.mjs). Written from the
// specification alone.
//
// The shared fake docker's database does not follow start and stop, so `downDocker` puts a wrapper in front of it: a
// container for orbit-db with a state of its own, which answers its probe only while it runs. `hashShim` puts a
// `sha256sum` in front that notes each reading of a backup and can hold it, fail it or let the file change under it.

import { spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, vi } from "vitest";

import { PROCESS_DEADLINE_MS } from "./process-budget.mjs";
import { baseEnvironment, installScript, makeFakeBin, readOptional, recognisedVolume, scratchDir } from "./install-test-support.mjs";
import { TO, updateEnv } from "./install-update-1987-fixture.mjs";
import { OLD_IMAGE, callLines, changesMade, composeRest, filesOnly, stoppedFolder, writeRecord } from "./install-update-1988-fixture.mjs";

export const VOLUME = recognisedVolume("orbit", OLD_IMAGE).volume;

// --- the lines ---------------------------------------------------------------------------------

export const D1 = "Orbit installer: Orbit's database is not running. Starting the database, and nothing else, to carry on the update that did not finish.";
export const WAITING = "Orbit installer: Orbit's database is running but does not answer yet. Waiting for it.";
export const STOPPING = "Orbit installer: stopping the database this update started.";
export const READING = "Orbit installer: checking the update's backup. A large one can take a few minutes.";
export const START_ORBIT = "Start Orbit from this folder";
export const NOT_STARTED = `Orbit's database could not be started, so the update to ${TO} that did not finish could not be carried on. Orbit is stopped and no data was changed. Check that Docker is running and that this machine has free disk space, then run the update again.`;
export const NOT_ANSWERING = `Orbit's database is running but did not answer, so the update to ${TO} that did not finish could not be carried on. Nothing was changed. Look at the log of its container, orbit-db, for the reason, then run the update again.`;

// --- a docker whose database follows start and stop --------------------------------------------

const WRAPPER = `#!/usr/bin/env bash
# DB_STATE_DIR/container holds the state of orbit-db's container: running, restarting, exited, created or missing.
# DB_START_FAILS=1: its start fails. DB_NEVER_READY=1: it runs and never answers. DB_ANSWERS_AFTER_STATE=1: it answers
# from the second probe after its state was read, a restarting one having come up by then. DB_STATE_UNREADABLE=ps|inspect: that way of reading it fails.
# DB_IMAGE_GONE=1: its image is not here until it is pulled. DB_PULL_STARTS=1: somebody else starts the database during that pull,
# and with DB_UNREADABLE_AFTER_PULL=1 its state cannot be read from then on. DB_SIGNAL_AT=start|probe|stop with DB_SIGNAL=INT|TERM|HUP: that signal
# goes to the installer's group during the first such call. DB_MEASURE_HOOK: a command run before the measuring.
# VOLUME_GONE_AFTER_BACKUP=1: the volume is not found once backup.sh ran.
args=("$@")
state="$DB_STATE_DIR"
is() { [[ " $* " == *" $(<"$state/container") "* ]]; }
log() { printf 'docker %s\\n' "\${args[*]}" >>"$FAKE_CALL_LOG"; }
no() { log; echo "fake docker: refused" >&2; exit 1; }
signal_at() {
  [[ "\${DB_SIGNAL_AT:-}" == "$1" && ! -e "$state/signalled" ]] || return 0
  local stat leader
  stat="$(<"/proc/$$/stat")"
  read -r _ _ _ leader _ <<<"\${stat##*) }"
  tr '\\0' ' ' <"/proc/$leader/cmdline" | grep -q install.sh || { echo "$leader" >"$state/no-installer"; return 0; }
  echo "$leader" >"$state/signalled"
  kill -s "$DB_SIGNAL" -- "-$leader"
}
is_db() { [[ "$1" == *orbit-db* ]]; }

if [[ "\${1:-}" == compose ]]; then
  i=1
  while ((i < $#)); do
    case "\${args[i]}" in
      --project-name | --env-file | --profile | --file | -f | -p) i=$((i + 2)) ;;
      -*) i=$((i + 1)) ;;
      *) break ;;
    esac
  done
  sub="\${args[i]:-}"
  rest=" \${args[*]:i+1} "
  covers_db=0
  if [[ "$rest" == *" orbit-db "* || "$rest" != *" orbit-"* ]]; then covers_db=1; fi
  case "$sub" in
    exec)
      if [[ "$rest" == *" orbit-db "* ]]; then
        [[ ! -e "$state/started" ]] || signal_at probe
        [[ "\${DB_NEVER_READY:-}" != 1 ]] || no
        if [[ "\${DB_ANSWERS_AFTER_STATE:-}" == 1 ]]; then
          [[ -e "$state/state-read" ]] || no
          [[ -e "$state/probed" ]] || { : >"$state/probed"; no; }
          ! is restarting || echo running >"$state/container"
        fi
        is running || no
      fi
      ;;
    ps)
      if [[ "$rest" == *" orbit-db "* ]]; then
        [[ "\${DB_STATE_UNREADABLE:-}" != ps && ! -e "$state/unreadable" ]] || no
        if [[ "$rest" == *" -q "* || "$rest" == *" --quiet "* ]]; then
          if is missing || { [[ "$rest" != *" -a "* && "$rest" != *" --all "* ]] && ! is running restarting; }; then log; exit 0; fi
        elif [[ "$rest" == *" --format "* ]]; then
          log
          : >"$state/state-read"
          is missing && exit 0
          if [[ "$rest" == *json* ]]; then printf '{"Service":"orbit-db","State":"%s"}\\n' "$(<"$state/container")"; else cat "$state/container"; fi
          exit 0
        fi
      fi
      ;;
    pull)
      if ((covers_db)) && [[ "\${FAKE_COMPOSE_PULL_FAIL:-}" != orbit-db ]]; then rm -f "$state/image-gone"; fi
      if ((covers_db)) && [[ "\${DB_PULL_STARTS:-}" == 1 ]]; then
        echo running >"$state/container"
        [[ "\${DB_UNREADABLE_AFTER_PULL:-}" != 1 ]] || : >"$state/unreadable"
      fi
      ;;
    config)
      if [[ "$rest" == *" --images "* ]]; then log; echo docker.io/library/postgres:16-fake; exit 0; fi
      if [[ "$rest" == *" json "* || "$rest" == *"=json "* ]]; then log; echo '{"services":{"orbit-db":{"image":"docker.io/library/postgres:16-fake"}}}'; exit 0; fi
      if [[ "$rest" != *" -q "* && "$rest" != *" --quiet "* && "$rest" != *" --services "* ]]; then
        set -o pipefail
        "\${0%/*}/docker-fake" "$@" | sed -e 's/orbit-fake0/orbit-app/' -e 's/orbit-fake1/orbit-db/'
        exit
      fi
      ;;
    start)
      if ((covers_db)); then
        [[ "\${DB_START_FAILS:-}" != 1 ]] || no
        if is missing; then no; fi
        echo running >"$state/container"
        : >"$state/started"
        signal_at start
      fi
      ;;
    up)
      [[ "\${FAKE_VOLUME_GONE:-}" != 1 ]] || : >"$state/empty-volume-created"
      if ((covers_db)); then
        if [[ "$rest" != *" --no-start "* ]]; then echo running >"$state/container"; elif is missing; then echo created >"$state/container"; fi
      fi
      ;;
    stop | down | kill)
      if ((covers_db)); then
        signal_at stop
        if [[ "$sub" == down ]]; then echo missing >"$state/container"; elif ! is missing; then echo exited >"$state/container"; fi
      fi
      ;;
    run)
      if [[ "$rest" == *" --measure "* && -n "\${DB_MEASURE_HOOK:-}" ]]; then bash -c "$DB_MEASURE_HOOK"; fi
      ;;
  esac
elif [[ "\${1:-}" == run && " $* " == *" --measure "* && -n "\${DB_MEASURE_HOOK:-}" ]]; then
  bash -c "$DB_MEASURE_HOOK"
elif [[ "\${1:-}" == image && "\${2:-}" == inspect && -e "$state/image-gone" && " $* " == *postgres* ]]; then
  no
elif [[ "\${1:-}" == images || "\${1:-} \${2:-}" == "image ls" ]] && [[ " $* " == *postgres* ]]; then
  log
  [[ -e "$state/image-gone" ]] || echo fake-image-id
  exit 0
elif [[ "\${1:-}" == volume && "\${2:-}" == ls && "\${VOLUME_GONE_AFTER_BACKUP:-}" == 1 ]] && grep -q '^backup\\.sh' "$FAKE_CALL_LOG"; then
  log
  exit 0
elif [[ "\${1:-}" == inspect || "\${1:-} \${2:-}" == "container inspect" ]] && is_db "\${args[-1]}"; then
  template=""
  for ((i = 0; i < $#; i++)); do
    case "\${args[i]}" in
      --format | -f) template="\${args[i + 1]}" ;;
      --format=*) template="\${args[i]#*=}" ;;
    esac
  done
  if [[ "$template" == *.State.Status* || "$template" == *.State.Running* || "$template" == *.State.Restarting* ]]; then
    if [[ "\${DB_STATE_UNREADABLE:-}" == inspect || -e "$state/unreadable" ]] || is missing; then no; fi
    log
    : >"$state/state-read"
    up=false restarting=false
    ! is running restarting || up=true
    ! is restarting || restarting=true
    template="\${template//'{{.State.Status}}'/$(<"$state/container")}"
    template="\${template//'{{.State.Running}}'/$up}"
    printf '%s\\n' "\${template//'{{.State.Restarting}}'/$restarting}"
    exit 0
  fi
fi
exec "\${0%/*}/docker-fake" "$@"
`;

/** Moves the fake `name` of a new fake bin aside as `<name>-fake` when it has one, and puts `script` in its place. */
function wrapped(name, script) {
  const binDir = makeFakeBin();
  if (existsSync(join(binDir, name))) renameSync(join(binDir, name), join(binDir, `${name}-fake`));
  writeFileSync(join(binDir, name), script);
  chmodSync(join(binDir, name), 0o755);
  return binDir;
}

/**
 * The environment of a run whose database container is in state `container` (stopped, unless it says otherwise), what
 * that state is now, and what else the wrapper saw.
 */
export function downDocker({ container = "exited", ...extra } = {}) {
  const stateDir = scratchDir("db-state-2021");
  const timeoutLog = join(stateDir, "timeout.log");
  writeFileSync(join(stateDir, "container"), `${container}\n`);
  if (extra.DB_IMAGE_GONE === "1") writeFileSync(join(stateDir, "image-gone"), "");
  const state = () => readFileSync(join(stateDir, "container"), "utf8").trim();
  return {
    env: { PATH: `${wrapped("docker", WRAPPER)}:${process.env.PATH}`, DB_STATE_DIR: stateDir, FAKE_TIMEOUT_LOG: timeoutLog, ...extra },
    state,
    running: () => ["running", "restarting"].includes(state()),
    emptyVolume: () => existsSync(join(stateDir, "empty-volume-created")),
    signalled: () => existsSync(join(stateDir, "signalled")),
    timeouts: () => readOptional(timeoutLog).split("\n").filter(Boolean),
  };
}

// --- a sha256sum that notes each reading of a backup -------------------------------------------

const HASH_SHIM = `#!/usr/bin/env bash
# HASH_STATE_DIR/reads gets one line per reading of a file backups/orbit-* (or of the file HASH_OF names). HASH_FAULT, for
# those: fails (part of a sum, then an error), silent (no output), hangs, or changes (the file grows while it is read).
backup=""
for path in "$@" "$(readlink "/proc/$$/fd/0")"; do
  case "$path" in */backups/orbit-*) backup="$path" ;; esac
  [[ -z "\${HASH_OF:-}" || "$path" != "$HASH_OF" ]] || backup="$path"
done
here="$(cd "\${0%/*}" && pwd)"
PATH=":$PATH:"
PATH="\${PATH//":$here:"/:}"
PATH="\${PATH#:}"
PATH="\${PATH%:}"
if [[ -n "$backup" ]]; then
  echo "$backup" >>"$HASH_STATE_DIR/reads"
  case "\${HASH_FAULT:-}" in
    fails) printf '0123456789abcdef'; echo "sha256sum: read error" >&2; exit 1 ;;
    silent) exit 0 ;;
    hangs) echo "$$" >"$HASH_STATE_DIR/hung-hash.new"; mv "$HASH_STATE_DIR/hung-hash.new" "$HASH_STATE_DIR/hung-hash"; exec sleep infinity ;;
    changes) echo more >>"$backup" ;;
  esac
fi
exec sha256sum "$@"
`;

/** `env` for a run (its PATH in front of `path`), and `reads()`: the backups read for their hash, in order. */
export function hashShim({ fault = "", path = process.env.PATH, of = "" } = {}) {
  const stateDir = scratchDir("hash-2028");
  return {
    env: { PATH: `${wrapped("sha256sum", HASH_SHIM)}:${path}`, HASH_STATE_DIR: stateDir, FAKE_STATE_DIR: stateDir, HASH_FAULT: fault, HASH_OF: of },
    reads: () => readOptional(join(stateDir, "reads")).split("\n").filter(Boolean),
  };
}

/** How long an installer that was sent a signal may take to exit: the hang bound, and once one ran into it in this file, less. */
let exitBound = PROCESS_DEADLINE_MS;

/** The processes of a run (all have its HASH_STATE_DIR, which no other run has), zombies left out: "pid command". */
function processesOf(stateDir) {
  const found = [];
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/u.test(name))) {
    try {
      if (!readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`HASH_STATE_DIR=${stateDir}`)) continue;
      found.push({ pid: Number(pid), command: readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim() });
    } catch {
      // gone, or another user's
    }
  }
  return found.filter(({ command }) => command !== "");
}

/**
 * The update, `signal` sent once the reading of a backup hangs: to the installer's process group, as a terminal does, or
 * to the installer alone (`alone`), as `kill` does. Resolves once the installer has exited: { signalSent, exited, left
 * (the processes of the run still there after it; whatever is left is then killed), status, stdout, stderr, logDir, calls }.
 */
export async function signalledWhileReading(dir, shim, signal, { alone = false, env = {} } = {}) {
  const stateDir = shim.env.HASH_STATE_DIR;
  const logDir = scratchDir("log-2028h");
  const child = spawn("bash", [installScript, "--plain", "--update"], {
    cwd: dir,
    env: { ...baseEnvironment(makeFakeBin(), logDir), ...updateEnv({ ...shim.env, ...env }) },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const result = { signalSent: false, exited: false, status: null, stdout: "", stderr: "", logDir };
  child.stdout.setEncoding("utf8").on("data", (chunk) => (result.stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (result.stderr += chunk));
  let over = false;
  child.on("exit", (status) => over || Object.assign(result, { exited: true, status }));
  const closed = new Promise((resolve) => child.on("close", resolve));
  const until = (condition, timeout) => vi.waitUntil(condition, { timeout, interval: 20 }).catch(() => false);
  try {
    await until(() => result.exited || existsSync(join(stateDir, "hung-hash")), PROCESS_DEADLINE_MS);
    if (!result.exited && existsSync(join(stateDir, "hung-hash"))) {
      result.signalSent = true;
      process.kill(alone ? child.pid : -child.pid, signal);
      await until(() => result.exited, exitBound);
      if (!result.exited) exitBound = 30_000;
    }
    // A process that was killed with the installer may take a moment to go.
    await until(() => processesOf(stateDir).length === 0, 2000);
    result.left = processesOf(stateDir).map(({ command }) => command);
  } finally {
    // An exit from here on is this clean-up's doing.
    over = true;
    for (const { pid } of processesOf(stateDir)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone
      }
    }
  }
  await closed;
  return { ...result, calls: readOptional(join(logDir, "calls.log")) };
}

// --- the folders and the calls -----------------------------------------------------------------

/** An update that stopped after the engine's commit, its record in `state`. */
export function unfinished(state = "committed", changes = {}) {
  const folder = stoppedFolder();
  writeRecord(folder, { state, "database-volume": VOLUME, ...changes });
  folder.backupBytes = readFileSync(folder.backup);
  return folder;
}

export const compose = (line) => (line.startsWith("docker compose ") ? composeRest(line) : "");
export const isDbStart = (line) => /^start orbit-db$/u.test(compose(line));
export const isDbStop = (line) => /^stop\b.* orbit-db$/u.test(compose(line)) && !line.includes("orbit-app");
export const isAnyUp = (line) => /^up\b/u.test(compose(line));
export const isDbProbe = (line) => /^exec\b.*\borbit-db\b/u.test(compose(line));
/** The containers step: the database's own container alone. */
export const DB_CONTAINER_STEP = "up -d --no-build --no-start orbit-db";
export const isPull = (line) => /^pull\b/u.test(compose(line));
export const output = (result) => (result.stdout + result.stderr).replaceAll("\r", "");
/** How often a line was printed. */
export const times = (result, line) => output(result).split("\n").filter((printed) => printed === line).length;

/**
 * The database this run started was stopped once, said so once, and the stop is bounded at 60 seconds. `came: false`: its
 * start failed, so whether "a database this run started" is stopped, and the line due, is not specified.
 */
export function expectOneStop(result, db, { came = true } = {}) {
  const calls = callLines(result);
  expect(calls.filter(isDbStop), "one stop of orbit-db").toHaveLength(1);
  expect(calls.findIndex(isDbStop), "after its start").toBeGreaterThan(calls.findIndex(isDbStart));
  if (came) expect(times(result, STOPPING), `"${STOPPING}", once, in\n${output(result)}`).toBe(1);
  expect(db.timeouts().filter((line) => / stop\b.* orbit-db$/u.test(line)), "the stop is bounded at 60 seconds").toEqual([expect.stringMatching(/(^| )60s? docker compose /u)]);
  expect(db.running(), "the database is left as it was found").toBe(false);
}

/**
 * filesOnly of the folder, the values of `pid` and `pid-start` in its record left out: a run that carries an update on
 * takes its record over, before the checks that may still refuse.
 */
export function filesButOwner(folder) {
  const files = filesOnly(folder.dir);
  const record = relative(folder.dir, folder.recordPath);
  const [mode, bytes] = files[record].split(":");
  const text = Buffer.from(bytes, "base64").toString("utf8");
  return { ...files, [record]: `${mode}:${text.replace(/^(pid|pid-start)=.*$/gmu, "$1=")}` };
}

/**
 * How a signal is sent to the installer alone from inside its own exit clean-up, with no wait for the moment: a file
 * bash reads before the script (BASH_ENV) sends it just before the clean-up's first command (`first`), or just before
 * the line that announces the stop is printed (`line`). `sent()` says that it went out.
 */
export function signalInCleanup(signal, at) {
  const dir = scratchDir("cleanup-signal-2028");
  const sent = join(dir, "sent");
  const file = join(dir, "env.sh");
  const send = `{ : >'${sent}'; kill -s ${signal} "$$"; }`;
  // `first`: commands are traced from the script's own exit on, so nothing before the clean-up is slowed or changed.
  const first = `send_in_cleanup() {
  [[ "\${FUNCNAME[1]:-}" != cleanup || -e '${sent}' ]] || ${send}
}
exit() {
  local status="\${1:-$?}"
  if ((BASH_SUBSHELL == 0)); then set -T; trap send_in_cleanup DEBUG; fi
  builtin exit "$status"
}`;
  const line = `printf() {
  [[ "$*" != *"${STOPPING}"* || -e '${sent}' ]] || ${send}
  builtin printf "$@"
}`;
  writeFileSync(file, `[[ "$0" == *install.sh ]] || return 0\n${at === "first" ? first : line}\n`);
  return { env: { BASH_ENV: file }, sent: () => existsSync(sent) };
}

/** Nothing on disk or in Docker was changed. */
export function expectNothingDone(result, folder, before) {
  expect(changesMade(result), "no container created, started or stopped, no engine run").toEqual([]);
  expect(filesOnly(folder.dir), "record, backup and every other file, byte for byte").toEqual(before);
}
