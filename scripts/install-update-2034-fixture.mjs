// Shared by install.update-resume-consent-2034.test.mjs and install.update-resume-consent-2034-terminal.test.mjs
// (#2177: the one file was cut in two so the chunk's workers run the halves side by side). Not a test file.
// The words of the helpers and constants are as they were in the one test file; each test file sets its own
// Vitest limits and builds its own stopped-folder template, and every folder the helpers make is a fresh
// mkdtemp, removed when the process ends, so two files running at once share nothing.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { processWatchdog } from "./process-budget.mjs";
import { until } from "./test-wait.mjs";
import { baseEnvironment, installScript, makeFakeBin, readOptional, runInstallOnTerminal, runInstallSignalled, scratchDir, stagingLeftovers, terminalFailure, treeSnapshot } from "./install-test-support.mjs";
import { FROM, NEW_IMAGE, NOT_READY, OLD_IMAGE, TO, callLines, composeRest, envImage, folderState, isUpdateUp, leftoverRecords, orbitLines, recordWrites, restoreRuns, update, updateEnv } from "./install-update-1987-fixture.mjs";
import { GUARD, RESUME_LINE, backupRuns, readRecord, restoreCalls, stateBeforeUpdate, stoppedFolder, updateDetached, writeRecord } from "./install-update-1988-fixture.mjs";

// --- the lines the specification gives (point 4 and point 6) ------------------------

export const TIME = "27 November 2026, 10:15";
export const TAKEN = Date.UTC(2026, 10, 27, 10, 15, 0) / 1000;
export const PROMPT = 'Put the previous version back and restore that backup? Only "yes" does; anything else changes nothing [yes/N]: ';
export const ASKED_FIRST = (what) => `Orbit installer: the update to ${TO} did not finish: ${what}.`;
export const ASKED_SECOND = (backup) =>
  `Orbit installer: putting the previous version, ${FROM}, back restores the backup ${backup}, taken ${TIME}, which an earlier run of this update took. Anything Orbit stored after that is lost.`;
export const NO_FIRST = () =>
  "Orbit installer: nothing was put back and nothing was restored. The new version's files are in place, and its containers were started or were being started.";
export const NO_SECOND = (backup) =>
  `Orbit installer: run the update again to carry on from here. If it fails again, it asks before it restores the backup ${backup}, taken ${TIME}; with ORBIT_FINISH_ROLLBACK=yes set, it restores it without asking. Restoring it loses anything Orbit stored after that.`;
export const CONTINUING_WITHOUT = `Orbit installer: if this run fails, that backup is restored only after a yes: typed at the terminal, or ORBIT_FINISH_ROLLBACK=yes set beforehand. Restoring it loses anything Orbit stored after ${TIME}.`;
export const CONTINUING_WITH = `Orbit installer: ORBIT_FINISH_ROLLBACK=yes is set: if this run fails or is stopped, that backup is restored without asking, and anything Orbit stored after ${TIME} is lost.`;
export const failedLine = (what) => `Orbit installer: the update to ${TO} failed: ${what}.`;

// --- running ----------------------------------------------------------------------

export const env = (extra = {}) => ({ TZ: "UTC", ...extra });
export const HANG_APP = { FAKE_HANG_PROBE_FOR_IMAGE: JSON.stringify({ [NEW_IMAGE]: "orbit-app" }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60" };
export const FAILED_OUTCOME = "status=failed\nphase=configuration\ncomponent=configuration\nreason=configuration-failure\naction=retry\nmessage=The configuration could not be applied; nothing was changed.\n";
export const STOPPED_OUTCOME = "status=stopped\nmessage=Cancelled; no deployment files or services were changed.\n";

/** A stopped folder whose record reads `before`, its backup's time fixed. */
export function resumable(before) {
  const folder = stoppedFolder();
  writeRecord(folder, { state: before });
  utimesSync(folder.backup, TAKEN, TAKEN);
  return folder;
}

/** A signal sent to the installer's own process (a terminal has no process group of ours), then the hung fake command ended. */
export function findInstaller(stateDir) {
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
export function onTerminalSignalled(folder, extra, signal) {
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
export async function signalled(folder, extra, signal) {
  const stateDir = scratchDir("state-2034");
  const mvLog = join(scratchDir("mvlog-2034"), "mv.jsonl");
  const result = await runInstallSignalled(folder.dir, updateEnv(env({ FAKE_STATE_DIR: stateDir, FAKE_MV_LOG: mvLog, ...extra })), { signal, marker: "hung-probe", args: ["--plain", "--update"] });
  return { ...result, logDir: stateDir, mvLog };
}

/**
 * One resumed run of `cause`: { setting } sets ORBIT_FINISH_ROLLBACK=yes; { input } is typed at the question on a
 * terminal (the run is on a pty); { terminal: true } runs on a pty with nothing to type.
 */
export async function run(folder, cause, { setting = false, input, terminal = false, extra = {} } = {}) {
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
export const output = (result) => `${result.stdout}\n${result.stderr}`.replaceAll("\r", "");
export const said = (result) => orbitLines(output(result));
export const rollbackWritten = (result) => recordWrites(result.mvLog).some((fields) => fields.state === "rolling-back");
/** stop_dropped_services (the run going forward, after `up`): `stop <svc>` and `rm -f <svc>` for orbit-tika and orbit-ollama only. */
export const DROPPED_SERVICE_STEP = /^(stop|rm -f) (orbit-tika|orbit-ollama)$/u;
export const CHANGING =/^(up|start|stop|restart|kill|rm|down|create|pull)\b/u;
export const fields = (line) => Object.fromEntries(line.split(" ").filter((part) => part.includes("=")).map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)]));

// --- the causes that reach the rollback on a resumed run ------------------------------

/** `before`: the record states the cause is run from; `signalStatus`: the exit status of a stop. */
export const CAUSES = [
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
export const SCENARIOS = CAUSES.flatMap((cause) => cause.before.map((before) => [`${cause.id}, record \`${before}\` before the run`, cause, before]));

// --- what a no leaves, and what a yes does as today ---------------------------------------

/** A no (point 5): nothing put back, nothing restored, the record as the run left it, the lines of point 4. */
export function expectNo(result, folder, cause, { filesBefore, backupBytes }) {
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
export function expectNoLines(result, folder, cause) {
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
export function expectRolledBack(result, folder, cause, { data = "restored" } = {}) {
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

export const expectAsked = (result, folder, cause) => {
  const lines = said(result);
  const first = lines.indexOf(ASKED_FIRST(cause.what));
  expect(first, `the first asked line in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
  expect(lines[first + 1]).toBe(ASKED_SECOND(folder.backup));
  return first;
};
export const expectNotAsked = (result) => {
  expect(output(result)).not.toContain(PROMPT);
  expect(said(result).filter((line) => line.startsWith(`Orbit installer: the update to ${TO} did not finish`) || line.includes("which an earlier run of this update took"))).toEqual([]);
};

/** The next run, with nothing wrong: carries on from the record to healthy. */
export function expectNextRunCarriesOn(folder) {
  const next = update(folder.dir);
  expect(next.status, next.stderr).toBe(0);
  expect(backupRuns(next)).toEqual([]);
  expect(orbitLines(next.stderr).filter((line) => line.includes(RESUME_LINE(TO)))).toHaveLength(1);
  expect(envImage(folder.dir)).toBe(NEW_IMAGE);
  expect(leftoverRecords(folder.dir)).toEqual([]);
}
export const NOT_HEALTHY = CAUSES[0];
export const SIGNAL = CAUSES.find((cause) => cause.signal !== undefined);

