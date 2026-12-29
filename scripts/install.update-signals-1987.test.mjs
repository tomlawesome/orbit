// #1987 (slice 4 of #1573): signals during an update, and the deploy lock the
// rollback's file step takes. Written from the specification alone (issue #1987
// and note 74182, decisions 3 and 9), before the change. Fixture:
// install-update-1987-fixture.mjs; signals go to the installer's whole process
// group (runInstallSignalled), as a launcher or Ctrl-C sends them.
//
// Choices made here, where the spec gives no form:
// - A lock left by another run is planted when the update's `compose up` runs
//   (FAKE_UP_HOOK), so it is there when the rollback reaches its file step; its
//   age is set with `touch -d`, either side of deploy-lock.ts's stale age.
// - The lock "content is this run's line" is checked as `<digits>:<uuid-like>`
//   and a newline, mode 0600, at every rename of a staged copy (FAKE_LOCK_LOG).
// - "The existing closing line names the backup" is checked as the last
//   `Orbit installer:` line containing the backup's path.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { repositoryRoot, runInstallSignalled, scratchDir } from "./install-test-support.mjs";
import {
  NEW_IMAGE,
  NEW_BUILD_STOPPED,
  OLD_IMAGE,
  ROLLBACK_RUNNING,
  WAITING_LINE,
  envImage,
  events,
  expectCompleteRollback,
  expectRolledBackLines,
  folderState,
  installed,
  jsonLines,
  leftoverRecords,
  listAll,
  orbitLines,
  restoreRuns,
  update,
  updateEnv,
} from "./install-update-1987-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2 });

const statusCodes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

const deployLock = readFileSync(join(repositoryRoot, "src", "lib", "deploy-lock.ts"), "utf8");
const LOCK_NAME = /export const DEPLOY_LOCK_FILE_NAME = "([^"]+)";/u.exec(deployLock)?.[1];
const STALE_MS = (/export const DEPLOY_LOCK_STALE_MS = ([\d\s*]+);/u.exec(deployLock)?.[1] ?? "0")
  .split("*")
  .reduce((product, factor) => product * Number(factor.trim()), 1);
const STALE_SECONDS = STALE_MS / 1000;

/** Runs an update to the signal; the result's logDir is the state directory, where the fakes log. */
async function signalled(targetDir, extraEnv, options) {
  const stateDir = scratchDir("state-1987");
  const mvLog = join(scratchDir("mvlog-1987"), "mv.jsonl");
  const result = await runInstallSignalled(targetDir, updateEnv({ FAKE_STATE_DIR: stateDir, FAKE_MV_LOG: mvLog, ...extraEnv }), { args: ["--plain", "--update"], ...options });
  return { ...result, logDir: stateDir, mvLog, stateDir };
}
const TEST_WAIT_SH = fileURLToPath(new URL("./test-wait.sh", import.meta.url));
// #1990 (G/L-S1): the hook runs several processes below the installer. Walk up from the hook to the outermost process running install.sh and
// wait on that pid, so the background wait ends when the installer's run ends instead of going on to its own limit (an inner subshell ends sooner).
const OUTERMOST_INSTALLER_PID = `installer_pid=''; walk=$$; while [ "$walk" -gt 1 ]; do case "$(tr '\\0' ' ' < /proc/$walk/cmdline 2>/dev/null)" in *install.sh*) installer_pid=$walk ;; esac; walk=$(sed 's/^.*) . //' /proc/$walk/stat 2>/dev/null | cut -d' ' -f1); [ -n "$walk" ] || break; done`;
const plantLock = (ageSeconds, then = "") =>
  `printf '4242:00000000-0000-4000-8000-000000000000\\n' > ${LOCK_NAME} && chmod 600 ${LOCK_NAME} && touch -d "@$(( $(date +%s) - ${ageSeconds} ))" ${LOCK_NAME}${then}`;

describe("install.sh --update: an interrupt after the commit runs the rollback, then exits with the signal's status (#1987 decision 9)", () => {
  it.each(Object.entries(statusCodes))("%s during the new build's application wait: rolled back, exit %i, `it was interrupted`", async (signal, code) => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = await signalled(
      targetDir,
      { FAKE_HANG_PROBE_FOR_IMAGE: JSON.stringify({ [NEW_IMAGE]: "orbit-app" }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60" },
      { signal, marker: "hung-probe" },
    );
    expect(result.signalSent).toBe(true);
    expect(result.status).toBe(code);
    const backup = expectCompleteRollback(result, /^phase=application component=application state=failed reason=failure /u);
    expectRolledBackLines(result, "it was interrupted", backup);
    expect(folderState(targetDir)).toEqual(before);
    expect(envImage(targetDir)).toBe(OLD_IMAGE);
    expect(result.hungAlive).toBe(false);
  });

  it("SIGTERM during the gate's wait: `failed: it was interrupted.` and no `Orbit did not report ready.` anywhere on stderr (#1987 decision B)", async () => {
    const targetDir = installed();
    const result = await signalled(
      targetDir,
      { FAKE_HANG_PROBE_FOR_IMAGE: JSON.stringify({ [NEW_IMAGE]: "orbit-app" }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60" },
      { signal: "SIGTERM", marker: "hung-probe" },
    );
    expect(result.status).toBe(143);
    expect(orbitLines(result.stderr)).toContain("Orbit installer: the update to v1.2.0 failed: it was interrupted.");
    expect(result.stderr).not.toContain("Orbit did not report ready.");
  });

  it("SIGTERM during the new build's database wait: rolled back, exit 143", async () => {
    const targetDir = installed();
    const result = await signalled(
      targetDir,
      { FAKE_HANG_PROBE_FOR_IMAGE: JSON.stringify({ [NEW_IMAGE]: "orbit-db" }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60" },
      { signal: "SIGTERM", marker: "hung-probe" },
    );
    expect(result.status).toBe(143);
    expectCompleteRollback(result, /^phase=database component=database state=failed reason=failure /u);
    expect(envImage(targetDir)).toBe(OLD_IMAGE);
  });

  it("SIGTERM during an image pull (before the start): rolled back without a restore, exit 143", async () => {
    const targetDir = installed();
    const result = await signalled(targetDir, { FAKE_HANG_PULL: "orbit-db", ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60" }, { signal: "SIGTERM", marker: "hung-pull" });
    expect(result.status).toBe(143);
    const backup = expectCompleteRollback(result, /^phase=preparation component=database state=failed reason=failure /u, { data: "unchanged" });
    expectRolledBackLines(result, "it was interrupted", null);
    expect(backup).toBeTruthy();
    expect(restoreRuns(result)).toEqual([]);
    expect(existsSync(join(result.stateDir, "up-called")), "the new build was never started").toBe(false);
    expect(envImage(targetDir)).toBe(OLD_IMAGE);
  });

  it("SIGTERM during compose up: the start runs to its end, then the rollback, exit 143", async () => {
    const targetDir = installed();
    const result = await signalled(targetDir, { FAKE_UP_DELAY: "3", ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60" }, { signal: "SIGTERM", marker: "hung-up" });
    expect(result.status).toBe(143);
    expect(existsSync(join(result.stateDir, "up-finished"))).toBe(true);
    expectCompleteRollback(result, /^phase=preparation component=compose state=failed reason=failure /u);
    expect(envImage(targetDir)).toBe(OLD_IMAGE);
  });

  it("before the commit nothing changes: SIGTERM during the plan run ends 143 with no rollback", async () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = await signalled(targetDir, { FAKE_ENGINE_HANG_BEFORE: "1" }, { signal: "SIGTERM", marker: "hung-engine" });
    expect(result.signalSent).toBe(true);
    expect(result.status).toBe(143);
    expect(events(result.stdout)).not.toContain(ROLLBACK_RUNNING);
    expect(folderState(targetDir)).toEqual(before);
  });
});

describe("install.sh --update: held steps (#1987 decision 9)", () => {
  it("a signal during the rollback, and a second one, do not cut it short: restore.sh runs to its end, exit 143", async () => {
    const targetDir = installed();
    const result = await signalled(targetDir, { ...NEW_BUILD_STOPPED, FAKE_RESTORE_DELAY_MS: "3000" }, { signal: "SIGTERM", marker: "hung-restore", then: { signal: "SIGINT", afterMs: 500 } });
    expect(result.signalSent).toBe(true);
    expect(existsSync(join(result.stateDir, "restore-finished")), "restore.sh was not cut").toBe(true);
    expect(result.status, "the first signal's status").toBe(143);
    expectCompleteRollback(result, /^phase=application component=application state=failed /u);
    expect(restoreRuns(result)).toHaveLength(1);
    expect(envImage(targetDir)).toBe(OLD_IMAGE);
  });

  it("a signal during the backup is held: backup.sh and its check run to their end, then the run exits 143, changing nothing", async () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = await signalled(targetDir, { FAKE_BACKUP_DELAY_MS: "3000" }, { signal: "SIGTERM", marker: "hung-backup" });
    expect(result.signalSent).toBe(true);
    expect(existsSync(join(result.stateDir, "backup-finished")), "backup.sh was not cut").toBe(true);
    const runs = jsonLines(join(result.stateDir, "backup.log"));
    expect(runs.some((run) => run.argv[0] === "--verify"), "the backup was checked").toBe(true);
    expect(result.status).toBe(143);
    expect(result.calls).not.toMatch(/ --planned /u);
    expect(leftoverRecords(targetDir)).toEqual([]);
    expect(folderState(targetDir)).toEqual(before);
    const bundles = existsSync(join(targetDir, "backups")) ? readdirSync(join(targetDir, "backups")).filter((name) => name.endsWith(".tar")) : [];
    expect(bundles).toHaveLength(1);
    expect(orbitLines(result.stderr).at(-1)).toContain(join(targetDir, "backups", bundles[0]).split("/").at(-1));
  });
});

describe("install.sh --update: the rollback's deploy lock (#1987 decision 3)", () => {
  it("pins the lock's name, the 600 s stale age and the .stale- rename against src/lib/deploy-lock.ts", () => {
    expect(LOCK_NAME).toBe(".orbit-engine.lock");
    expect(STALE_MS).toBe(600 * 1000);
    expect(deployLock).toMatch(/\$\{lockPath\}\.stale-\$\{process\.pid\}/u);
    const installer = readFileSync(join(repositoryRoot, "scripts", "install.sh"), "utf8");
    expect(installer).toContain(`${LOCK_NAME}.stale-`);
    expect(installer).toMatch(new RegExp(`\\b${STALE_SECONDS}\\b`, "u"));
  });

  it("holds the lock, <pid>:<uuid> and a newline, mode 0600, at every switch, and leaves none behind", () => {
    const targetDir = installed();
    const lockLog = join(scratchDir("locklog-1987"), "lock.jsonl");
    const result = update(targetDir, { ...NEW_BUILD_STOPPED, FAKE_LOCK_LOG: lockLog, FAKE_LOCK_PATH: join(targetDir, LOCK_NAME) });
    expect(result.status).toBe(1);
    expectCompleteRollback(result, /^phase=application /u);
    const seen = jsonLines(lockLog);
    expect(seen.length, "a staged copy was renamed in").toBeGreaterThan(0);
    for (const entry of seen) {
      expect(entry.lock).toMatch(/^\d+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\n$/u);
      expect(entry.mode).toBe("600");
    }
    expect(listAll(targetDir).filter((path) => path.startsWith(LOCK_NAME))).toEqual([]);
  });

  it("a lock older than the stale age is renamed to .stale-<pid>, removed, and taken", () => {
    const targetDir = installed();
    const result = update(targetDir, { ...NEW_BUILD_STOPPED, FAKE_UP_HOOK: plantLock(STALE_SECONDS + 60) });
    expect(result.status).toBe(1);
    expectCompleteRollback(result, /^phase=application /u);
    expect(result.calls).toMatch(new RegExp(`^mv .*${LOCK_NAME.replaceAll(".", "\\.")} \\S*${LOCK_NAME.replaceAll(".", "\\.")}\\.stale-\\d+$`, "mu"));
    expect(result.stderr).not.toContain(WAITING_LINE);
    expect(listAll(targetDir).filter((path) => path.startsWith(LOCK_NAME))).toEqual([]);
  });

  it("a younger lock is waited for, saying so once, and the rollback goes on when it goes", () => {
    const targetDir = installed();
    // Planted at the start (the gate fails at once on the stopped new build, #2045), removed once the rollback has found it and is waiting on it: the installer reads a lock's
    // age (stat) only when it could not take it, and the fake stat marks that read.
    const result = update(targetDir, { ...NEW_BUILD_STOPPED, FAKE_STAT_MARK: LOCK_NAME, FAKE_UP_HOOK: plantLock(STALE_SECONDS - 120, `\n${OUTERMOST_INSTALLER_PID}\n( . '${TEST_WAIT_SH}'; wait_for_path "$FAKE_STATE_DIR/stat-seen" "$installer_pid"; rm -f ${LOCK_NAME} ) >/dev/null 2>&1 &`) });
    expect(result.status).toBe(1);
    expect(result.stderr.split("\n").filter((line) => line === WAITING_LINE)).toHaveLength(1);
    expectCompleteRollback(result, /^phase=application /u);
    expect(result.calls).not.toMatch(/\.stale-\d+$/mu);
  });

  it("a lock that is no longer this run's line is not removed on release", () => {
    const targetDir = installed();
    const result = update(targetDir, { ...NEW_BUILD_STOPPED, FAKE_LOCK_SWAP: "1", FAKE_LOCK_PATH: join(targetDir, LOCK_NAME) });
    expect(result.status).toBe(1);
    expect(existsSync(join(result.logDir, "lock-swapped")), "the lock was rewritten at a switch").toBe(true);
    expect(readFileSync(join(targetDir, LOCK_NAME), "utf8")).toBe("1:someone-else\n");
  });
});

/** The held-step functions, taken from install.sh as they are, in a small bash harness with a held step begun, then `body`. */
function heldHarness(body) {
  const source = readFileSync(join(repositoryRoot, "scripts", "install.sh"), "utf8");
  const functionText = (name) => {
    const found = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, "mu").exec(source);
    expect(found, `install.sh defines ${name}()`).not.toBeNull();
    return found[0];
  };
  const names = ["held_run", "held_or_plain", "held_capture", "held_capture_line", "held_capture_done", "held_signal", "hold_begin", "hold_end"];
  return ["set -u", 'update_holding=0 held_signal_status="" update_record_dir=""', ...names.map(functionText), "hold_begin", ...body].join("\n");
}

describe("install.sh --update: held steps, found in review (#1987 decision 9)", () => {
  it("TERM then INT during a held docker inspect of the rollback: it runs to its end, and the run exits 143, the first signal's status", async () => {
    const targetDir = installed();
    const result = await signalled(targetDir, { ...NEW_BUILD_STOPPED, FAKE_INSPECT_DELAY_MS: "2500" }, { signal: "SIGTERM", marker: "hung-inspect", then: { signal: "SIGINT", afterMs: 500 } });
    expect(result.signalSent).toBe(true);
    expect(existsSync(join(result.stateDir, "inspect-finished")), "the held inspect was not cut").toBe(true);
    expect(result.status, result.stderr).toBe(143);
  });

  it("TERM then INT while a held command's output is captured (held_capture): the first signal's status, 143, is kept", () => {
    // As install.sh captures a held command's output: held_capture_line with the record's private folder there,
    // so the installer waits on the command itself, not on a command substitution. Both signals arrive while it waits.
    // INT is sent only once TERM's status is stored (held_signal is wrapped to mark that): two signals pending at once
    // have no defined order, since the kernel delivers and bash runs traps by signal number, INT first (#2101).
    const recordDir = scratchDir("held-capture-1987");
    const markDir = scratchDir("held-signal-1987");
    const run = spawnSync("bash", ["-c", heldHarness([
      `update_record_dir=${JSON.stringify(recordDir)}`,
      `eval "installer_$(declare -f held_signal)"; held_signal() { installer_held_signal "$@"; : >${JSON.stringify(markDir)}/stored-"$1"; }`,
      // shell-sleep-ok -- the held child outlives its own signals a moment, so INT arrives while the installer still waits on it: the case under test, with no event inside the shell to wait on
      `held_capture_line 0 bash -c '. "$3"; kill -TERM "$1"; wait_for_path "$2"; kill -INT "$1"; sleep 0.3; echo out' held-child "$$" ${JSON.stringify(join(markDir, "stored-143"))} ${JSON.stringify(TEST_WAIT_SH)} || printf "status=%s\\n" "$?"`,
      'printf "x=%s signal=%s\\n" "$held_out" "$held_signal_status"',
      "held_capture_done",
    ])], { encoding: "utf8", timeout: 30000 });
    expect(run.stderr).toBe("");
    expect(run.stdout.trim()).toBe("x=out signal=143");
    expect(readdirSync(recordDir), "held_capture_done removed the capture file").toEqual([]);
  });

  it("install.sh starts no held command directly inside $(...) or <(...) (held_capture's own no-folder fallback aside)", () => {
    // Static, and only for direct calls: a command substitution or process substitution whose first word is one
    // of the held-step primitives. held_capture's body is left out: it falls back to a command substitution
    // when there is no record folder to write to.
    const source = readFileSync(join(repositoryRoot, "scripts", "install.sh"), "utf8");
    const capture = /^held_capture\(\) \{\n[\s\S]*?^\}$/mu.exec(source);
    expect(capture, "install.sh defines held_capture()").not.toBeNull();
    const rest = source.replace(capture[0], "");
    const found = rest
      .split("\n")
      .filter((line) => !/^\s*#/u.test(line))
      .filter((line) => /(\$\(|<\()\s*(held_run|held_or_plain|held_capture|held_capture_line|bounded_head)\b/u.test(line));
    expect(found).toEqual([]);
  });

  it("a held child that exits while a held signal interrupts the wait: the step reads the child's own status (exit 0 is a success)", () => {
    // `kill` is wrapped so that any check made after the signal comes when the child has surely exited and been reaped.
    const harness = heldHarness([
      // shell-sleep-ok -- this shell is the one that reaps the child, so it cannot wait on the reaping as an event; the pause puts every later liveness check after it (the case under test)
      'kill() { if [[ "${1:-}" == -0 ]]; then sleep 0.5; fi; builtin kill "$@"; }',
      "status=0",
      `held_or_plain bash -c 'kill -TERM "$1"; exit 0' held-child "$$" || status=$?`,
      'printf "status=%s signal=%s\\n" "$status" "$held_signal_status"',
    ]);
    const run = spawnSync("bash", ["-c", harness], { encoding: "utf8", timeout: 30000 });
    expect(run.stderr).toBe("");
    expect(run.stdout.trim()).toBe("status=0 signal=143");
  });
});
