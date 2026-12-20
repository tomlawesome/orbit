// #2034 (ruling U): a run restores without asking only a backup it took itself.
// A resumed update (one that carries on an update an earlier run left unfinished)
// whose rollback would restore the backup the earlier run took (the record has
// reached `started`) first needs a yes: a typed `yes` on a terminal, or
// ORBIT_FINISH_ROLLBACK=yes set beforehand. A stop by signal never asks. On a
// no nothing is put back and nothing is restored, and the next run carries on.
// Written from the specification alone (issue #2034, "What the code must do"
// points 1 to 6 and "Tests"), before the change; expected to fail until it is
// built. Fixture: install-update-1988-fixture.mjs (a real update killed while
// the new build starts; each test shapes a copy of that folder).
//
// Choices made here, where the specification gives no exact form:
// - `<time>` is the backup's own time, as ruling S's lines write it: TZ=UTC and
//   the backup's mtime set to TAKEN. The record's own time is different (now), so
//   the two cannot be mistaken for each other.
// - The failure's own line is the first Orbit line that carries the failure's
//   words, apart from the two asked lines. The two "on a no" lines are checked
//   to follow it, one right after the other. For a stop by signal or by the
//   engine's `stopped` outcome the failure's own line is the stopped-after-its-
//   commit text, which the specification does not word here: only the pair, in
//   order, is checked.
// - With no terminal and no setting the two asked lines are not printed: the
//   specification prints them "before the question, and alone when
//   ORBIT_FINISH_ROLLBACK=yes is set", and there is no question there.
// - "The record is unchanged" is: still `started`, the same backup, the same
//   from and to image, its files/ copy as it was; the pid line names the run
//   that ended.
// - A pty is `script` (runInstallOnTerminal); a signal with a terminal is sent
//   to the installer's own process by pid, as the terminal's driver would.
//
// Not covered (the fixture cannot produce it, or the specification does not
// say what to expect): the engine's `repair` outcome (exit 3) as a failed
// apply; the engine's `stopped` outcome with exit status 1 or 2 (not a signal's
// status; the specification only says `stopped` is a stop); the unreadable-
// terminal branches (a /dev/tty that cannot be opened with -t 2 true).

import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, processWatchdog } from "./process-budget.mjs";
import { until } from "./test-wait.mjs";
import { baseEnvironment, installScript, makeFakeBin, readOptional, runInstallOnTerminal, runInstallSignalled, scratchDir, stagingLeftovers, terminalFailure, treeSnapshot } from "./install-test-support.mjs";
import {
  FROM,
  NEW_IMAGE,
  NEW_BUILD_STOPPED,
  NOT_READY,
  OLD_IMAGE,
  TO,
  callLines,
  composeRest,
  envImage,
  folderState,
  installed,
  isUpdateUp,
  leftoverRecords,
  orbitLines,
  recordWrites,
  restoreRuns,
  update,
  updateEnv,
} from "./install-update-1987-fixture.mjs";
import {
  GUARD,
  RESUME_LINE,
  backupRuns,
  buildInterruptedTemplate,
  readRecord,
  restoreCalls,
  stateBeforeUpdate,
  stoppedFolder,
  updateDetached,
  writeRecord,
} from "./install-update-1988-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

beforeAll(buildInterruptedTemplate);

// --- the lines the specification gives (point 4 and point 6) ------------------------

const TIME = "27 November 2026, 10:15";
const TAKEN = Date.UTC(2026, 10, 27, 10, 15, 0) / 1000;
const PROMPT = 'Put the previous version back and restore that backup? Only "yes" does; anything else changes nothing [yes/N]: ';
const ASKED_FIRST = (what) => `Orbit installer: the update to ${TO} did not finish: ${what}.`;
const ASKED_SECOND = (backup) =>
  `Orbit installer: putting the previous version, ${FROM}, back restores the backup ${backup}, taken ${TIME}, which an earlier run of this update took. Anything Orbit stored after that is lost.`;
const NO_FIRST = () =>
  "Orbit installer: nothing was put back and nothing was restored. The new version's files are in place, and its containers were started or were being started.";
const NO_SECOND = (backup) =>
  `Orbit installer: run the update again to carry on from here. If it fails again, it asks before it restores the backup ${backup}, taken ${TIME}; with ORBIT_FINISH_ROLLBACK=yes set, it restores it without asking. Restoring it loses anything Orbit stored after that.`;
const CONTINUING_WITHOUT = `Orbit installer: if this run fails, that backup is restored only after a yes: typed at the terminal, or ORBIT_FINISH_ROLLBACK=yes set beforehand. Restoring it loses anything Orbit stored after ${TIME}.`;
const CONTINUING_WITH = `Orbit installer: ORBIT_FINISH_ROLLBACK=yes is set: if this run fails or is stopped, that backup is restored without asking, and anything Orbit stored after ${TIME} is lost.`;
const failedLine = (what) => `Orbit installer: the update to ${TO} failed: ${what}.`;

// --- running ----------------------------------------------------------------------

const env = (extra = {}) => ({ TZ: "UTC", ...extra });
const HANG_APP = { FAKE_HANG_PROBE_FOR_IMAGE: JSON.stringify({ [NEW_IMAGE]: "orbit-app" }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60" };
const FAILED_OUTCOME = "status=failed\nphase=configuration\ncomponent=configuration\nreason=configuration-failure\naction=retry\nmessage=The configuration could not be applied; nothing was changed.\n";
const STOPPED_OUTCOME = "status=stopped\nmessage=Cancelled; no deployment files or services were changed.\n";

/** A stopped folder whose record reads `before`, its backup's time fixed. */
function resumable(before) {
  const folder = stoppedFolder();
  writeRecord(folder, { state: before });
  utimesSync(folder.backup, TAKEN, TAKEN);
  return folder;
}

/** A signal sent to the installer's own process (a terminal has no process group of ours), then the hung fake command ended. */
function findInstaller(stateDir) {
  const found = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/u.test(name)) continue;
    try {
      const cmd = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0");
      if (!cmd[0].endsWith("bash") || cmd[1] !== installScript) continue;
      if (!readFileSync(`/proc/${name}/environ`, "utf8").split("\0").includes(`FAKE_STATE_DIR=${stateDir}`)) continue;
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      found.push({ pid: Number(name), ppid: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) });
    } catch {
      // gone
    }
  }
  const pids = new Set(found.map(({ pid }) => pid));
  return found.find(({ ppid }) => !pids.has(ppid))?.pid;
}

/** The update on a pty, signalled once the fake writes `hung-probe`; resolves when the run has ended. */
function onTerminalSignalled(folder, extra, signal) {
  const stateDir = scratchDir("state-2034");
  const logDir = scratchDir("log-2034");
  const mvLog = join(scratchDir("mvlog-2034"), "mv.jsonl");
  const environment = { ...baseEnvironment(makeFakeBin(), logDir), ...updateEnv(env({ FAKE_STATE_DIR: stateDir, FAKE_MV_LOG: mvLog, ...extra })) };
  return new Promise((resolve, reject) => {
    const child = spawn("script", ["-qeE", "never", "-c", `bash ${installScript} --plain --update`, "/dev/null"], { cwd: folder.dir, env: environment });
    let stdout = "";
    let sent = false;
    const killHung = () => {
      const hung = Number(readOptional(join(stateDir, "hung-probe")).trim());
      if (!Number.isInteger(hung) || hung <= 0) return;
      try {
        const stat = readFileSync(`/proc/${hung}/stat`, "utf8");
        process.kill(-Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]), "SIGKILL");
      } catch {
        // gone
      }
      try {
        process.kill(hung, "SIGKILL");
      } catch {
        // gone
      }
    };
    const closed = new Promise((resolve) => child.once("close", resolve));
    until("the probe to hang with the installer found", () => existsSync(join(stateDir, "hung-probe")) && findInstaller(stateDir), { unless: closed }).then((pid) => {
      sent = true;
      process.kill(pid, signal);
      killHung();
    }, () => {
      // the run ended without hanging: `signalSent` is false and the test says so
    });
    const watchdog = processWatchdog({ label: "an update signalled on a terminal", kill: () => child.kill("SIGKILL"), idleMs: 120_000, ceilingMs: 120_000 });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      watchdog.stop();
      if (watchdog.reason) return reject(watchdog.error({ stdout }));
      resolve({ status, signalSent: sent, stdout, stderr: "", logDir: stateDir, calls: readOptional(join(logDir, "calls.log")), mvLog });
    });
  });
}

/** A signal sent to the installer's process group, no terminal (a launcher, or Ctrl-C with the terminal gone). */
async function signalled(folder, extra, signal) {
  const stateDir = scratchDir("state-2034");
  const mvLog = join(scratchDir("mvlog-2034"), "mv.jsonl");
  const result = await runInstallSignalled(folder.dir, updateEnv(env({ FAKE_STATE_DIR: stateDir, FAKE_MV_LOG: mvLog, ...extra })), { signal, marker: "hung-probe", args: ["--plain", "--update"] });
  return { ...result, logDir: stateDir, mvLog };
}

/**
 * One resumed run of `cause`: { setting } sets ORBIT_FINISH_ROLLBACK=yes; { input } is typed at the question on a
 * terminal (the run is on a pty); { terminal: true } runs on a pty with nothing to type.
 */
async function run(folder, cause, { setting = false, input, terminal = false, extra = {} } = {}) {
  const environment = { ...cause.env, ...(setting ? { ORBIT_FINISH_ROLLBACK: "yes" } : {}), ...extra };
  let result;
  if (cause.signal !== undefined && (terminal || input !== undefined)) result = await onTerminalSignalled(folder, environment, cause.signal);
  else if (cause.signal !== undefined) result = await signalled(folder, environment, cause.signal);
  else if (terminal || input !== undefined) {
    const mvLog = join(scratchDir("mvlog-2034"), "mv.jsonl");
    result = await runInstallOnTerminal(folder.dir, updateEnv(env({ FAKE_MV_LOG: mvLog, ...environment })), input === undefined ? [] : [{ after: "[yes/N]: ", input }], ["--plain", "--update"]);
    result.mvLog = mvLog;
  } else result = updateDetached(folder.dir, env(environment));
  return result;
}

/** Everything the run said, on stdout and stderr (a pty has one stream), without carriage returns. */
const output = (result) => `${result.stdout}\n${result.stderr}`.replaceAll("\r", "");
const said = (result) => orbitLines(output(result));
const rollbackWritten = (result) => recordWrites(result.mvLog).some((fields) => fields.state === "rolling-back");
/** stop_dropped_services (the run going forward, after `up`): `stop <svc>` and `rm -f <svc>` for orbit-tika and orbit-ollama only. */
const DROPPED_SERVICE_STEP = /^(stop|rm -f) (orbit-tika|orbit-ollama)$/u;
const CHANGING =/^(up|start|stop|restart|kill|rm|down|create|pull)\b/u;
const fields = (line) => Object.fromEntries(line.split(" ").filter((part) => part.includes("=")).map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)]));

// --- the causes that reach the rollback on a resumed run ------------------------------

/** `before`: the record states the cause is run from; `signalStatus`: the exit status of a stop. */
const CAUSES = [
  // Kept NOT_READY: this cause is the health timeout itself, its message asserted (#2045).
  { id: "not healthy in time", env: NOT_READY, what: "Orbit did not report ready within 5 s", before: ["started", "committed"] },
  { id: "a failed compose up", env: { FAKE_COMPOSE_UP_FAIL: "1" }, what: "Orbit services could not be created or started", before: ["started", "committed"] },
  { id: "a failed apply", env: { FAKE_ENGINE_EXIT: "1", FAKE_ENGINE_OUTCOME: FAILED_OUTCOME }, what: "The configuration could not be applied; nothing was changed", before: ["started"] },
  {
    id: "the engine ending with no outcome",
    env: { FAKE_ENGINE_EXIT: "1" },
    what: "The install engine stopped without reporting a result (docker run exit status 1); see the lines above. A hard interruption leaves its staging directory for review: remove it, then rerun",
    before: ["started"],
  },
  { id: "the engine's `stopped` outcome", env: { FAKE_ENGINE_EXIT: "130", FAKE_ENGINE_OUTCOME: STOPPED_OUTCOME }, what: "it was interrupted", before: ["started"], stopped: 130 },
  { id: "the engine's `repair` outcome (exit 3, a failure not a stop)", env: { FAKE_ENGINE_EXIT: "3", FAKE_ENGINE_OUTCOME: "status=repair\n" }, what: "it stopped before it finished (exit status 3)", before: ["started"], stopped: 3, yesStatus: 1 },
  { id: "SIGTERM", env: HANG_APP, what: "it was interrupted", before: ["started", "committed"], signal: "SIGTERM", stopped: 143 },
];
const SCENARIOS = CAUSES.flatMap((cause) => cause.before.map((before) => [`${cause.id}, record \`${before}\` before the run`, cause, before]));

// --- what a no leaves, and what a yes does as today ---------------------------------------

/** A no (point 5): nothing put back, nothing restored, the record as the run left it, the lines of point 4. */
function expectNo(result, folder, cause, { filesBefore, backupBytes }) {
  const status = cause.stopped ?? 1;
  expect(result.status, output(result)).toBe(status);
  expect(restoreRuns(result), "restore.sh is never run").toEqual([]);
  expect(restoreCalls(result)).toEqual([]);
  const calls = callLines(result);
  const upAt = calls.findLastIndex(isUpdateUp);
  expect(
    calls.slice(upAt + 1).filter((line) => line.startsWith("docker compose ") && CHANGING.test(composeRest(line)) && !DROPPED_SERVICE_STEP.test(composeRest(line))),
    "no container is stopped, started or removed after the update's own start (bar the forward step's dropped optional services)",
  ).toEqual([]);
  expect(envImage(folder.dir), "the new version's files are in place").toBe(NEW_IMAGE);
  expect(treeSnapshot(folder.filesDir), "the record's files/ as it was").toEqual(filesBefore);
  expect(readFileSync(folder.backup).equals(backupBytes), "the backup as it was").toBe(true);
  expect(existsSync(join(folder.dir, GUARD)), "no guard is made").toBe(false);
  expect(rollbackWritten(result), "the record is never written rolling-back").toBe(false);
  expect(output(result)).not.toMatch(/^update rollback /mu);
  expect(output(result)).not.toContain("phase=rollback");
  expect(existsSync(folder.recordPath), "the record stays in its own folder").toBe(true);
  const record = readRecord(folder);
  expect(record.state).toBe("started");
  expect(record.backup).toBe(folder.backup);
  expect(record["from-image"]).toBe(OLD_IMAGE);
  expect(record["to-image"]).toBe(NEW_IMAGE);
  expect(existsSync(`/proc/${record.pid}`), "the record's run has ended, so the next run finds a dead record").toBe(false);
  expect(stagingLeftovers(folder.dir)).toEqual([]);
  const terminal = terminalFailure(result.stdout);
  expect(terminal, "a terminal failed event").toBeDefined();
  expect(terminal).toMatch(/ action=retry( |$)/u);
  expect(terminal).not.toMatch(/recovery=/u);
}

/** The two lines of a no, one right after the other, after the failure's own line. */
function expectNoLines(result, folder, cause) {
  const lines = said(result);
  const first = lines.indexOf(NO_FIRST());
  expect(first, `the no lines in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
  expect(lines[first + 1]).toBe(NO_SECOND(folder.backup));
  if (cause.stopped === undefined) {
    const own = lines.findIndex((line) => line.includes(cause.what) && !line.startsWith(ASKED_FIRST("")) && !line.startsWith(`Orbit installer: the update to ${TO} did not finish`));
    expect(own, `the failure's own line in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
    expect(own).toBeLessThan(first);
  }
}

/**
 * The rollback, finished: the old version back, the recorded backup restored once, today's lines. The exit status of a
 * finished rollback is the held signal's status if there was one, else 1 (cleanup() and update_fail_and_roll_back:
 * update_exit_status="${held_signal_status:-1}"), so the engine's `repair` exit 3 ends 1 and its `stopped` exit 130 ends 130 (#2035).
 */
function expectRolledBack(result, folder, cause, { data = "restored" } = {}) {
  expect(result.status, output(result)).toBe(cause.yesStatus ?? cause.stopped ?? 1);
  const runs = restoreRuns(result);
  expect(runs).toHaveLength(1);
  expect(runs[0].argv).toEqual(["--yes", folder.backup]);
  expect(output(result)).toContain(`update rollback result=complete files=restored containers=previous data=${data} backup=${folder.backup}`);
  expect(said(result)).toContain(failedLine(cause.what));
  expect(envImage(folder.dir)).toBe(OLD_IMAGE);
  expect(folderState(folder.dir)).toEqual(stateBeforeUpdate());
  expect(leftoverRecords(folder.dir)).toEqual([]);
  expect(existsSync(join(folder.dir, GUARD))).toBe(false);
}

const expectAsked = (result, folder, cause) => {
  const lines = said(result);
  const first = lines.indexOf(ASKED_FIRST(cause.what));
  expect(first, `the first asked line in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
  expect(lines[first + 1]).toBe(ASKED_SECOND(folder.backup));
  return first;
};
const expectNotAsked = (result) => {
  expect(output(result)).not.toContain(PROMPT);
  expect(said(result).filter((line) => line.startsWith(`Orbit installer: the update to ${TO} did not finish`) || line.includes("which an earlier run of this update took"))).toEqual([]);
};

/** The next run, with nothing wrong: carries on from the record to healthy. */
function expectNextRunCarriesOn(folder) {
  const next = update(folder.dir);
  expect(next.status, next.stderr).toBe(0);
  expect(backupRuns(next)).toEqual([]);
  expect(orbitLines(next.stderr).filter((line) => line.includes(RESUME_LINE(TO)))).toHaveLength(1);
  expect(envImage(folder.dir)).toBe(NEW_IMAGE);
  expect(leftoverRecords(folder.dir)).toEqual([]);
}

// --- no yes: no terminal, no setting ----------------------------------------------------------

describe("a resumed run that fails or is stopped with no yes puts nothing back (#2034, points 1 to 5)", () => {
  it.each(SCENARIOS)("%s: nothing restored, the record still `started`, the two no lines, exit non-zero; the next run carries on to healthy", async (_label, cause, before) => {
    const folder = resumable(before);
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, cause);
    if (cause.signal !== undefined) expect(result.signalSent, "the run was signalled").toBe(true);
    expectNo(result, folder, cause, { filesBefore, backupBytes });
    expectNoLines(result, folder, cause);
    expectNotAsked(result);
    expectNextRunCarriesOn(folder);
  });

  it.each(SCENARIOS)("%s: no yes, then a run that fails again with ORBIT_FINISH_ROLLBACK=yes finishes the rollback as today", async (_label, cause, before) => {
    const folder = resumable(before);
    const first = await run(folder, cause);
    const asked = terminalFailure(first.stdout);
    expect(existsSync(folder.recordPath), "the first run left the record").toBe(true);
    expect(readRecord(folder).state).toBe("started");
    expect(restoreRuns(first)).toEqual([]);
    const second = await run(folder, cause, { setting: true });
    expectAsked(second, folder, cause);
    expect(output(second)).not.toContain(PROMPT);
    expectRolledBack(second, folder, cause);
    // The same step and reason as the first run reported (a no does not change how the failure is named).
    if (cause.stopped === undefined) {
      expect(fields(terminalFailure(second.stdout)).reason).toBe(fields(asked).reason);
      expect(fields(terminalFailure(second.stdout)).phase).toBe(fields(asked).phase);
    }
  });
});

// --- only exactly `yes` is a yes ----------------------------------------------------------------

describe("a setting that is not exactly `yes` is not a yes (#2034, point 2.1)", () => {
  it.each(["YES", "1"])("ORBIT_FINISH_ROLLBACK=%s, no terminal, not healthy in time: nothing restored, the no lines", async (value) => {
    const folder = resumable("started");
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, NOT_HEALTHY, { extra: { ORBIT_FINISH_ROLLBACK: value } });
    expectNotAsked(result);
    expectNo(result, folder, NOT_HEALTHY, { filesBefore, backupBytes });
    expectNoLines(result, folder, NOT_HEALTHY);
  });
});

// --- ORBIT_FINISH_ROLLBACK=yes with no terminal --------------------------------------------------

describe("ORBIT_FINISH_ROLLBACK=yes on a resumed run, no terminal: the two lines, no question, the rollback as today (#2034, point 2.1)", () => {
  it.each(SCENARIOS)("%s", async (_label, cause, before) => {
    const folder = resumable(before);
    const result = await run(folder, cause, { setting: true });
    if (cause.signal !== undefined) expect(result.signalSent, "the run was signalled").toBe(true);
    expectAsked(result, folder, cause);
    expect(output(result)).not.toContain(PROMPT);
    expect(said(result)).not.toContain(NO_FIRST());
    expectRolledBack(result, folder, cause);
  });
});

// --- a terminal --------------------------------------------------------------------------------

const NOT_HEALTHY = CAUSES[0];
const SIGNAL = CAUSES.find((cause) => cause.signal !== undefined);

describe("a resumed run on a terminal asks once, after the two lines (#2034, point 2.3)", () => {
  it.each(["started", "committed"])("record `%s` before the run, a typed `yes`: the two lines, then the question, then the rollback as today", async (before) => {
    const folder = resumable(before);
    const result = await run(folder, NOT_HEALTHY, { input: "yes\r" });
    expect(result.promptedInteractions, "the question was asked").toBe(1);
    const text = output(result);
    const lines = said(result);
    const first = expectAsked(result, folder, NOT_HEALTHY);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(text.indexOf(ASKED_SECOND(folder.backup))).toBeLessThan(text.indexOf(PROMPT));
    expect(text.split(PROMPT)).toHaveLength(2);
    expect(lines).not.toContain(NO_FIRST());
    expectRolledBack(result, folder, NOT_HEALTHY);
  });

  it.each([
    ["no", "no\r"],
    ["an empty line", "\r"],
    ["y", "y\r"],
    ["YES", "YES\r"],
  ])("a typed %s: a no: the lines, the question, then the no lines; nothing put back, the record `started`", async (_label, input) => {
    const folder = resumable("started");
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, NOT_HEALTHY, { input });
    expect(result.promptedInteractions, "the question was asked").toBe(1);
    const text = output(result);
    expectAsked(result, folder, NOT_HEALTHY);
    expect(text.indexOf(ASKED_SECOND(folder.backup))).toBeLessThan(text.indexOf(PROMPT));
    expect(text.indexOf(PROMPT)).toBeLessThan(text.indexOf(NO_FIRST()));
    expectNo(result, folder, NOT_HEALTHY, { filesBefore, backupBytes });
    expectNoLines(result, folder, NOT_HEALTHY);
    expectNextRunCarriesOn(folder);
  });

  it("a typed `no` on a record that reaches `started` during the run: a no", async () => {
    const folder = resumable("committed");
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, NOT_HEALTHY, { input: "no\r" });
    expect(result.promptedInteractions).toBe(1);
    expectNo(result, folder, NOT_HEALTHY, { filesBefore, backupBytes });
    expectNoLines(result, folder, NOT_HEALTHY);
  });

  it("ORBIT_FINISH_ROLLBACK=yes with a terminal: the two lines, no question, the rollback as today", async () => {
    const folder = resumable("started");
    const result = await run(folder, NOT_HEALTHY, { terminal: true, setting: true });
    expectAsked(result, folder, NOT_HEALTHY);
    expect(output(result)).not.toContain(PROMPT);
    expectRolledBack(result, folder, NOT_HEALTHY);
  });

  it("ORBIT_CONFIGURE_PROMPTS=machine with a terminal and no setting: no question, a no", async () => {
    const folder = resumable("started");
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, NOT_HEALTHY, { terminal: true, extra: { ORBIT_CONFIGURE_PROMPTS: "machine" } });
    expectNotAsked(result);
    expectNo(result, folder, NOT_HEALTHY, { filesBefore, backupBytes });
    expectNoLines(result, folder, NOT_HEALTHY);
  });

  it("ORBIT_CONFIGURE_PROMPTS=machine with a terminal and the setting: no question, rolled back as today", async () => {
    const folder = resumable("started");
    const result = await run(folder, NOT_HEALTHY, { terminal: true, setting: true, extra: { ORBIT_CONFIGURE_PROMPTS: "machine" } });
    expectAsked(result, folder, NOT_HEALTHY);
    expect(output(result)).not.toContain(PROMPT);
    expectRolledBack(result, folder, NOT_HEALTHY);
  });

  it.each(["started", "committed"])("a signal with a terminal and no setting, record `%s` before the run: no question, nothing restored, the signal's exit status", async (before) => {
    const folder = resumable(before);
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, SIGNAL, { terminal: true });
    expect(result.signalSent, "the run was signalled").toBe(true);
    expectNotAsked(result);
    expectNo(result, folder, SIGNAL, { filesBefore, backupBytes });
    expectNoLines(result, folder, SIGNAL);
  });

  // Point 2: the engine's `stopped` outcome is a stop whatever its exit status, so it never asks.
  it.each([1, 2])("the engine's `stopped` outcome with exit %i, on a terminal, no setting: no question, nothing restored, the no lines", async (code) => {
    const cause = { id: `stopped, exit ${code}`, env: { FAKE_ENGINE_EXIT: String(code), FAKE_ENGINE_OUTCOME: STOPPED_OUTCOME }, what: "it was interrupted", before: ["started"], stopped: code };
    const folder = resumable("started");
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, cause, { terminal: true });
    expectNotAsked(result);
    expectNo(result, folder, cause, { filesBefore, backupBytes });
    expectNoLines(result, folder, cause);
  });

  it("a signal with a terminal and the setting: rolled back, the signal's exit status", async () => {
    const folder = resumable("started");
    const result = await run(folder, SIGNAL, { terminal: true, setting: true });
    expect(result.signalSent, "the run was signalled").toBe(true);
    expect(output(result)).not.toContain(PROMPT);
    expectAsked(result, folder, SIGNAL);
    expectRolledBack(result, folder, SIGNAL);
  });
});

// --- signals without a terminal, with the other signals ----------------------------------------------

describe("a signal on a resumed run never asks (#2034, point 2.2)", () => {
  it.each(["SIGINT", "SIGHUP"])("%s, no terminal, no setting: a no; with the setting: rolled back", async (signal) => {
    const cause = { ...SIGNAL, signal, stopped: signal === "SIGINT" ? 130 : 129 };
    const folder = resumable("started");
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, cause);
    expect(result.signalSent).toBe(true);
    expectNo(result, folder, cause, { filesBefore, backupBytes });
    expectNoLines(result, folder, cause);
    const again = await run(folder, cause, { setting: true });
    expectAsked(again, folder, cause);
    expectRolledBack(again, folder, cause);
  });
});

// --- a rollback that restores nothing, and a fresh update: unchanged ----------------------------------

describe("a rollback that restores nothing, and a fresh update, are as they were (#2034, point 1)", () => {
  const PLAIN_FAILURES = [
    ["a failed apply", { FAKE_ENGINE_EXIT: "1", FAKE_ENGINE_OUTCOME: FAILED_OUTCOME }, "The configuration could not be applied; nothing was changed"],
    ["the engine ending with no outcome", { FAKE_ENGINE_EXIT: "1" }, "The install engine stopped without reporting a result (docker run exit status 1); see the lines above"],
    ["an invalid Compose configuration (before the start)", { FAKE_COMPOSE_CONFIG_FAIL: "1" }, "Docker Compose configuration is invalid; review the named configuration fields and rerun"],
  ];

  it.each(PLAIN_FAILURES)("a resumed run whose record never reaches `started`, %s, with a terminal and no setting: no question, files put back as today, no restore", async (_label, extra, what) => {
    const folder = resumable("committed");
    const result = await runInstallOnTerminal(folder.dir, updateEnv(env({ FAKE_MV_LOG: join(scratchDir("mvlog-2034"), "mv.jsonl"), ...extra })), [], ["--plain", "--update"]);
    expect(result.status, output(result)).toBe(1);
    expect(output(result)).not.toContain(PROMPT);
    expect(said(result).filter((line) => line.startsWith(`Orbit installer: the update to ${TO} did not finish`) || line.includes("nothing was put back"))).toEqual([]);
    expect(restoreRuns(result)).toEqual([]);
    expect(restoreCalls(result)).toEqual([]);
    expect(output(result)).toContain(`update rollback result=complete files=restored containers=previous data=unchanged backup=${folder.backup}`);
    expect(said(result).some((line) => line.startsWith(failedLine(what).slice(0, -1)))).toBe(true);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    expect(folderState(folder.dir)).toEqual(stateBeforeUpdate());
  });

  it("the same with no terminal and the setting set: no question, no asked lines, files put back as today", async () => {
    const folder = resumable("committed");
    const result = await run(folder, { env: { FAKE_COMPOSE_CONFIG_FAIL: "1" }, what: "Docker Compose configuration is invalid; review the named configuration fields and rerun" }, { setting: true });
    expect(result.status).toBe(1);
    expect(restoreRuns(result)).toEqual([]);
    expectNotAsked(result);
    expect(output(result)).toContain(`update rollback result=complete files=restored containers=previous data=unchanged backup=${folder.backup}`);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
  });

  it("a fresh update that fails after its own `up`, on a terminal with no setting: rolled back as today from its own backup, no question, no new lines", async () => {
    const dir = installed();
    const before = folderState(dir);
    // Kept NOT_READY: asserts the health-timeout message, `Orbit did not report ready within 5 s` (#2045).
    const result = await runInstallOnTerminal(dir, updateEnv(env({ FAKE_MV_LOG: join(scratchDir("mvlog-2034"), "mv.jsonl"), ...NOT_READY })), [], ["--plain", "--update"]);
    expect(result.status, output(result)).toBe(1);
    expect(output(result)).not.toContain(PROMPT);
    expect(said(result).filter((line) => line.includes("did not finish") || line.includes("nothing was put back") || line.includes("which an earlier run"))).toEqual([]);
    expect(restoreRuns(result)).toHaveLength(1);
    expect(output(result)).toMatch(/^update rollback result=complete files=restored containers=previous data=restored backup=/mu);
    expect(said(result)).toContain(failedLine("Orbit did not report ready within 5 s"));
    expect(folderState(dir)).toEqual(before);
    expect(envImage(dir)).toBe(OLD_IMAGE);
  });

  it("a fresh update that fails after its own `up`, no terminal, no setting: the same, unasked", () => {
    const dir = installed();
    const before = folderState(dir);
    const result = updateDetached(dir, env(NEW_BUILD_STOPPED));
    expect(result.status).toBe(1);
    expect(restoreRuns(result)).toHaveLength(1);
    expectNotAsked(result);
    expect(said(result)).not.toContain(NO_FIRST());
    expect(folderState(dir)).toEqual(before);
    expect(envImage(dir)).toBe(OLD_IMAGE);
  });
});

// --- what the person is told before the run (point 6) -----------------------------------------------------

describe("the line after `Continuing the update to ...` (#2034, point 6)", () => {
  const afterContinuing = (result) => {
    const lines = orbitLines(result.stderr);
    const at = lines.findIndex((line) => line.includes(RESUME_LINE(TO)));
    expect(at, `the continuing line in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
    return { lines, at };
  };

  it("without the setting: the line says the backup is restored only after a yes, with the backup's time", () => {
    const folder = resumable("started");
    const result = updateDetached(folder.dir, env());
    expect(result.status, result.stderr).toBe(0);
    const { lines, at } = afterContinuing(result);
    expect(lines[at + 1]).toBe(CONTINUING_WITHOUT);
    expect(lines).not.toContain(CONTINUING_WITH);
  });

  it("with ORBIT_FINISH_ROLLBACK=yes: the line says it is restored without asking, with the backup's time", () => {
    const folder = resumable("started");
    const result = updateDetached(folder.dir, env({ ORBIT_FINISH_ROLLBACK: "yes" }));
    expect(result.status, result.stderr).toBe(0);
    const { lines, at } = afterContinuing(result);
    expect(lines[at + 1]).toBe(CONTINUING_WITH);
    expect(lines).not.toContain(CONTINUING_WITHOUT);
  });

  it.each(["committed", "backed-up"])("a `%s` record, resumed: the same line (every resumed run that is not plan-only)", (state) => {
    const folder = resumable(state);
    const result = updateDetached(folder.dir, env());
    expect(result.status, result.stderr).toBe(0);
    const { lines, at } = afterContinuing(result);
    expect(lines[at + 1]).toBe(CONTINUING_WITHOUT);
  });

  it.each([{}, { ORBIT_FINISH_ROLLBACK: "yes" }])("a plan-only run (--plan) says neither line (%j)", (extra) => {
    const folder = resumable("started");
    const result = updateDetached(folder.dir, env(extra), ["--plan"]);
    expect(result.status, result.stderr).toBe(0);
    const lines = orbitLines(result.stderr);
    expect(lines).not.toContain(CONTINUING_WITHOUT);
    expect(lines).not.toContain(CONTINUING_WITH);
    expect(lines.some((line) => line.includes("restored only after a yes") || line.includes("restored without asking"))).toBe(false);
  });

  it("a fresh update (no record) says neither line", () => {
    const result = updateDetached(installed(), env());
    expect(result.status, result.stderr).toBe(0);
    const lines = orbitLines(result.stderr);
    expect(lines).not.toContain(CONTINUING_WITHOUT);
    expect(lines).not.toContain(CONTINUING_WITH);
  });
});
