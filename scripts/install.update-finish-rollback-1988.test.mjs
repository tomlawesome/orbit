// #1988 rulings S and T (notes 75029, 75032, 75034): an interrupted rollback is
// finished by the next update, and while it is unfinished a "do not start"
// guard stands in the folder. Written from the specification alone, before the
// change; expected to fail until it is built.
//
// Fixture: install-update-1988-fixture.mjs (a real update killed while the new
// build starts; each test shapes a copy of that folder into a dead
// `rolling-back` record), and the #1987 fixture for first rollbacks.
//
// Choices made here, where the rulings give no exact form:
// - "On a terminal" is a real pty (runInstallOnTerminal; stdout and stderr
//   arrive merged); "no terminal" is `setsid -w`, so /dev/tty cannot be opened
//   wherever the suite runs (updateDetached). Runs killed with SIGKILL are
//   spawned detached, so they have no terminal either.
// - `<time>` is checked with TZ=UTC and the backup's mtime set to
//   2026-11-27 10:15 UTC, as the ruling's own example: "27 November 2026, 10:15".
// - "Nothing touched" is as in the #1988 resume suite: no change to the stack,
//   no apply run, no backup.sh or restore.sh run, every file in the folder as
//   it was, the record byte-for-byte, no dated folder the run made left.
// - The exit status of "anything but yes" is 130, the No's at a fresh review
//   (the K test). A closed terminal's exit status is not checked.
// - A finishing run's terminal event is checked for `phase=backup
//   component=backup state=failed` (today's refusal's phase and component) and
//   its action; its reason is not checked.
// - The `update rollback` line of a finishing run carries `backup=<the record's
//   backup>`, as #1987's does.
// - After a finishing run that is complete with data=restored, the second of
//   #1987's closing lines is its "(data restored from <backup>)" form, also at
//   step=health, where the earlier run restored it.
// - The guard with no record: `<folder>` in its line is the guard folder's own
//   path.
// - The "then run the update again" line is printed whenever the record is
//   left `rolling-back`, a finishing run that stops at the checks included
//   (there the record is `rolling-back` already).
// - Review cases added after the build (two finishing runs on one record; the
//   restore-under-way check in the record's backup folder; a guard whose removal
//   fails part-way; a finishing run from step=health that is itself killed)
//   assert the outcome only where the notes give no lines for it.

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, processWatchdog } from "./process-budget.mjs";
import { until } from "./test-wait.mjs";
import { F1, F1_COMMAND, FORWARD_COMMAND } from "./update-forward-2028-fixture.mjs";
import { baseEnvironment, installScript, makeFakeBin, readOptional, recognisedVolume, runInstallOnTerminal, scratchDir, terminalFailure, timeoutShimEnv, treeSnapshot } from "./install-test-support.mjs";
import {
  AGAIN_LINE,
  FROM,
  NOTHING_MORE,
  NEW_BUILD_STOPPED,
  REPAIR_LINE,
  TO,
  answer,
  callIndex,
  composeTrace,
  envImage,
  events,
  expectNotReadyLines,
  expectNotReadyRollback,
  expectStoppedLines,
  NOT_READY_N1,
  installed,
  isNoStartUp,
  isStackStart,
  isStackStop,
  leftoverRecords,
  lines,
  listAll,
  recordWritesInCalls,
  restoreRuns,
  update,
  updateEnv,
  writeOf,
} from "./install-update-1987-fixture.mjs";
import {
  DOES_NOT_MATCH,
  GUARD,
  GUARD_README,
  NEW_IMAGE,
  OLD_IMAGE,
  RUNNING_LINE,
  addRecord,
  backupRuns,
  buildInterruptedTemplate,
  callLines,
  changesMade,
  datedFolders,
  deadPid,
  expectGuard,
  expectRefusedFolder,
  refusalLine,
  filesOnly,
  folderState,
  liveProcess,
  makeGuard,
  orbitLines,
  planFields,
  readRecord,
  recordText,
  recoveryCommands,
  restoreCalls,
  setLiveImage,
  stagingNames,
  stateBeforeUpdate,
  stoppedFolder,
  updateDetached,
  updateKilledAt,
  updateRecords,
  writeRecord,
} from "./install-update-1988-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

beforeAll(buildInterruptedTemplate);

// --- the lines the rulings give -------------------------------------------------------

const VOLUME = recognisedVolume("orbit", OLD_IMAGE).volume;
const TIME = "27 November 2026, 10:15";
const TAKEN = Date.UTC(2026, 10, 27, 10, 15, 0) / 1000;
const FINISH_COMMAND = "ORBIT_FINISH_ROLLBACK=yes ./update.sh";
const PROMPT = 'Finish putting the previous version back? Only "yes" does; anything else changes nothing [yes/N]: ';
const STRANGER = `${OLD_IMAGE.slice(0, OLD_IMAGE.indexOf("@"))}@sha256:${"9".repeat(64)}`;

const ASKED_FIRST = `Orbit installer: an earlier update in this folder, to ${TO}, failed, and putting the previous version, ${FROM}, back was interrupted. This run finishes that; it does not update.`;
const ASKED_SECOND = (backup) => `Orbit installer: it restores the backup ${backup}, taken ${TIME}. Anything Orbit stored after that is lost.`;
const NOT_CHANGED = `Orbit installer: an earlier update in this folder, to ${TO}, failed, and putting the previous version, ${FROM}, back was interrupted. This run finishes that; it does not update. Your data is not changed.`;
const STILL_NOT_BACK = "Orbit installer: the previous version is still not back, and Orbit should stay stopped. Run the update again to finish putting it back.";
const REFUSED = (backup) =>
  `Orbit installer: an earlier update in this folder, to ${TO}, failed, and putting the previous version back was interrupted. ${backup === null ? "" : `Finishing it restores the backup ${backup}, taken ${TIME}; anything Orbit stored after that is lost. `}Nothing was changed. To finish putting it back, run the command below from this folder.`;
const COMMAND_LINE = (command) => `Orbit installer:   ${command}`;
const UNDONE = `Orbit installer: the update to ${TO} that failed earlier has now been undone.`;
const NOT_UNDONE = `Orbit installer: the update to ${TO} that failed earlier could not be undone this time either.`;
const RUNNING_AGAIN = (backup) =>
  backup === null
    ? `Orbit installer: the previous version, ${FROM}, is running again with your settings and data as they were before the update.`
    : `Orbit installer: the previous version, ${FROM}, is running again with your settings and data as they were before the update (data restored from ${backup}).`;
const BODY_REFUSAL =
  "Orbit installer: The last update's rollback was interrupted. Keep Orbit stopped and run bash scripts/restore.sh --recover (or bash scripts/restore.sh --finish if Orbit is running the restored data), then run the update again.";
const GUARD_REMOVED = (dir) => `Orbit installer: a "do not start" guard left by an earlier rollback, ${join(dir, GUARD)}, was removed; no rollback is unfinished in this folder.`;

// --- shaping a dead rolling-back record ----------------------------------------------

/**
 * A copy of the stopped folder whose record is a dead `rolling-back` one at `step`, with `reached`, naming the
 * database volume; the backup's time is TAKEN. `guard`: the guard folder is there (default: when T says it stands,
 * reached=started and the data step not done).
 */
function rollingBack({ step, reached = "started", guard } = {}) {
  const folder = stoppedFolder();
  writeRecord(folder, { state: "rolling-back", step, reached, "database-volume": VOLUME });
  utimesSync(folder.backup, TAKEN, TAKEN);
  if (guard ?? (reached === "started" && step !== "health")) makeGuard(folder.dir);
  return folder;
}
const env = (extra = {}) => ({ TZ: "UTC", ...extra });
const finish = (folder, extra = {}, args = []) => updateDetached(folder.dir, env({ ORBIT_FINISH_ROLLBACK: "yes", ...extra }), args);
const unattended = (folder, extra = {}, args = []) => updateDetached(folder.dir, env(extra), args);
const onTerminal = (folder, input, extra = {}) =>
  runInstallOnTerminal(folder.dir, updateEnv(env({ FAKE_MV_LOG: join(scratchDir("mvlog-1988s"), "mv.jsonl"), ...extra })), input === undefined ? [] : [{ after: "[yes/N]: ", input }], ["--plain", "--update"]);

const said = (result) => orbitLines(result.stderr);
const terminalOf = (result) => terminalFailure(result.stdout) ?? "";
const engineRuns = (result) => readOptional(join(result.logDir, "engine.log")).split("\n").filter(Boolean);
const exactBackupRuns = (result) => backupRuns(result).filter((line) => line.trim() === "backup.sh");
const rollbackLines = (result) => lines(result.stdout).filter((line) => line.startsWith("update rollback "));
const pulls = (result) => callLines(result).filter((line) => /^docker (compose .* )?pull\b/u.test(line));
const isGuardWrite = (line) => line.startsWith("mv ") && line.endsWith(`/${GUARD}/README.txt`);
const isRollbackMove = (line) => line.startsWith("mv ") && line.includes(".orbit-rollback.");
const isRestore = (line) => line.startsWith("restore.sh ");

/** Nothing touched: exit 1, no change to the stack, no apply, backup or restore run, every file as it was, the record byte-for-byte, no new dated folder. */
function expectUntouched(result, folder, { before, recordBefore, status = 1, refused }) {
  expect(result.status, result.stderr).toBe(status);
  expect(changesMade(result)).toEqual([]);
  expect(engineRuns(result).filter((line) => line.includes('"--planned"') || line.includes(" install")), "no apply run").toEqual([]);
  // #2021: a refusal for a reason writes its marker beside each record named, and nothing else changes.
  if (refused) expectRefusedFolder(folder.dir, refused.records ?? [folder.recordPath], refused.code, before);
  else expect(filesOnly(folder.dir)).toEqual(before);
  expect(recordText(folder)).toBe(recordBefore);
  const had = new Set(Object.keys(before).map((name) => name.split("/")[1]).filter(Boolean));
  expect(datedFolders(folder.dir).filter((name) => !had.has(name)), "a dated folder the run made").toEqual([]);
}
const snapshot = (folder) => ({ before: filesOnly(folder.dir), recordBefore: recordText(folder) });

/** A finishing run that completed: the events, the line, no recovery command, action=retry, exit 1, the closing lines, the record and files/ gone. */
function expectFinished(result, folder, { data }) {
  expect(result.status, result.stderr).toBe(1);
  const all = events(result.stdout);
  expect(all).toContain("phase=rollback component=installer state=running reason=rollback action=rollback");
  expect(all.some((line) => /^phase=rollback component=installer state=completed /u.test(line)), "a rollback completed event").toBe(true);
  expect(rollbackLines(result)).toEqual([`update rollback result=complete files=restored containers=previous data=${data} backup=${folder.backup}`]);
  expect(recoveryCommands(result.stdout)).toEqual([]);
  expect(terminalOf(result)).toMatch(/^phase=backup component=backup state=failed /u);
  expect(terminalOf(result)).toMatch(/ action=retry( |$)/u);
  // It needs nothing from the new image: no plan run, no engine run, no backup, no pull, no plan line.
  expect(lines(result.stdout).filter((line) => line.startsWith("update plan ") || line.startsWith("update backup ")), "no plan or backup line").toEqual([]);
  expect(engineRuns(result), "no engine run").toEqual([]);
  expect(backupRuns(result), "no backup").toEqual([]);
  expect(pulls(result), "no pull").toEqual([]);
  expect(said(result).slice(-3)).toEqual([UNDONE, RUNNING_AGAIN(data === "restored" ? folder.backup : null), NOTHING_MORE]);
  expect(said(result)).not.toContain(AGAIN_LINE);
  expect(leftoverRecords(folder.dir), "the record and files/ are gone").toEqual([]);
  expect(listAll(join(folder.dir, "orbit-install-backups")).filter((path) => path.endsWith("update-added.list")), "update-added.list goes with the record").toEqual([]);
  expect(listAll(folder.dir).filter((path) => path.includes(".orbit-rollback.")), "no staged copy left").toEqual([]);
  expect(stagingNames(folder.dir), "no guard after a complete rollback").toEqual([]);
  expect(envImage(folder.dir)).toBe(OLD_IMAGE);
  expect(existsSync(folder.backup), "the backup is kept").toBe(true);
}

/** The next update after a finished rollback is a fresh one: its own backup, resume=no, exit 0. */
function expectFreshUpdate(folder) {
  const next = update(folder.dir);
  expect(next.status, next.stderr).toBe(0);
  expect(planFields(next.stdout).fields.resume).toBe("no");
  expect(exactBackupRuns(next), "a new backup").toHaveLength(1);
  expect(envImage(folder.dir)).toBe(NEW_IMAGE);
}

/** The restore a finishing run makes: once, the previous release's restore.sh, the record's backup and the three variables. */
function expectOneRestore(result, folder) {
  const runs = restoreRuns(result);
  expect(runs, "restore.sh is called once").toHaveLength(1);
  expect(runs[0]).toMatchObject({ argv: ["--yes", folder.backup], release: "installed", ORBIT_NONINTERACTIVE_RESTORE: "true", ORBIT_BACKUP_DIR: join(folder.dir, "backups"), ORBIT_RESTORE_HEALTH_SECONDS: "10", ORBIT_IMAGE: OLD_IMAGE });
}

// --- S: the finishing run -------------------------------------------------------------

describe("ruling S: a dead `rolling-back` record is finished by the next update (#1988)", () => {
  it.each(["stop", "files", "containers", "data", "health"])("reached=committed, step=%s: the one line, no question, no restore, backup or engine, the gate on the previous image, result=complete data=unchanged, action=retry, exit 1; the next update is a fresh one", (step) => {
    const folder = rollingBack({ step, reached: "committed" });
    const result = unattended(folder);
    expect(said(result)).toContain(NOT_CHANGED);
    expect(result.stderr).not.toContain("[yes/N]");
    expect(restoreCalls(result), "no restore.sh").toEqual([]);
    expectFinished(result, folder, { data: "unchanged" });
    expect(callLines(result).some((line) => line.includes(" exec -T orbit-app node -e ") && line.includes("/api/health")), "the gate probed the previous build").toBe(true);
    // T: with reached=committed no guard is made, at any point.
    expect(composeTrace(result).filter((entry) => entry.staging.length > 0)).toEqual([]);
    expect(callLines(result).filter(isGuardWrite)).toEqual([]);
    expectFreshUpdate(folder);
  });

  it.each(["stop", "files", "containers", "data"])("reached=started, step=%s, ORBIT_FINISH_ROLLBACK=yes: the two lines and no question, restore.sh once with the record's backup, data=restored, the folder as before the update, the record gone; the next update is fresh", (step) => {
    const folder = rollingBack({ step });
    const result = finish(folder);
    const at = said(result).indexOf(ASKED_FIRST);
    expect(at, said(result).join("\n")).toBeGreaterThanOrEqual(0);
    expect(said(result)[at + 1]).toBe(ASKED_SECOND(folder.backup));
    expect(result.stderr).not.toContain("[yes/N]");
    expectOneRestore(result, folder);
    expectFinished(result, folder, { data: "restored" });
    expect(folderState(folder.dir)).toEqual(stateBeforeUpdate());
    expectFreshUpdate(folder);
  });

  it("reached=started, step=health: no question, the one line, no restore.sh, data=restored (the earlier run restored it), the guard left beside it removed", () => {
    const folder = rollingBack({ step: "health", guard: true });
    const result = unattended(folder);
    expect(said(result)).toContain(NOT_CHANGED);
    expect(result.stderr).not.toContain("[yes/N]");
    expect(restoreCalls(result)).toEqual([]);
    expectFinished(result, folder, { data: "restored" });
    // T: the guard goes before the run's first step that changes anything, so the stack is never started beside it.
    expect(composeTrace(result).filter((entry) => entry.staging.length > 0), "no Compose call with the guard there").toEqual([]);
    expectFreshUpdate(folder);
  });

  it("reached=started, step=health, no guard: the same, and no guard is made", () => {
    const folder = rollingBack({ step: "health", guard: false });
    const result = unattended(folder);
    expectFinished(result, folder, { data: "restored" });
    expect(callLines(result).filter(isGuardWrite)).toEqual([]);
  });

  it("the work runs #1987's rollback again from its first step: stop, files, containers, data, health, each recorded first, under this run's pid", () => {
    const folder = rollingBack({ step: "data" });
    const result = finish(folder);
    expect(result.status).toBe(1);
    const calls = callLines(result);
    const stop = callIndex(calls, isStackStop);
    const files = callIndex(calls, isRollbackMove, stop);
    const create = callIndex(calls, isNoStartUp, files);
    const restore = callIndex(calls, isRestore, create);
    const start = callIndex(calls, isStackStart, restore);
    expect([stop, files, create, restore, start].every((index) => index >= 0), [stop, files, create, restore, start].join(" ")).toBe(true);
    const writes = recordWritesInCalls(result);
    expect(writes.map(({ fields }) => [fields.state, fields.step ?? ""].join(":"))).toEqual(["rolling-back:data", "rolling-back:stop", "rolling-back:files", "rolling-back:containers", "rolling-back:data", "rolling-back:health", "rolled-back:"]);
    // The take-over: the record written with this run's pid, the same step and reached, before anything else.
    expect(writes[0].at).toBeLessThan(stop);
    expect(writes[0].fields.reached).toBe("started");
    expect(writes[0].fields.pid).toMatch(/^\d+$/u);
    expect(new Set(writes.map(({ fields }) => fields.pid)).size, "every write names this run").toBe(1);
    expect(writeOf(writes, { step: "stop" }, writes[0].at + 1).at).toBeLessThan(stop);
    expect(writeOf(writes, { step: "files" }, writes[0].at + 1).at).toBeLessThan(files);
    expect(writeOf(writes, { step: "containers" }, writes[0].at + 1).at).toBeLessThan(create);
    expect(writeOf(writes, { step: "data" }, writes[0].at + 1).at).toBeLessThan(restore);
    expect(writeOf(writes, { step: "health" }, writes[0].at + 1).at).toBeLessThan(start);
    // #1987 decision A reads the volume from the record in this run: listed by exact name before the create-only up.
    const listing = callIndex(calls, (line) => line === `docker volume ls --filter name=^${VOLUME}$ --format {{.Name}}`, stop);
    expect(listing).toBeGreaterThan(stop);
    expect(listing).toBeLessThan(create);
    // database-volume= on every write.
    expect(writes.filter(({ fields }) => fields["database-volume"] !== VOLUME).map(({ fields }) => fields.state)).toEqual([]);
  });

  it("the bounds are the update's: ORBIT_RESTORE_HEALTH_SECONDS is the setting (300 when unset), and the short-of-room note is not printed", () => {
    const folder = rollingBack({ step: "files" });
    const result = finish(folder, { ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: undefined });
    expect(restoreRuns(result).map((run) => run.ORBIT_RESTORE_HEALTH_SECONDS)).toEqual(["300"]);
    expect(said(result).filter((line) => line.includes("short of room"))).toEqual([]);
  });
});

describe("ruling S: consent before the backup is restored again (#1988)", () => {
  it("on a terminal: the two lines, then the question; `yes` finishes it", async () => {
    const folder = rollingBack({ step: "files" });
    const result = await onTerminal(folder, "yes\r");
    const out = lines(result.stdout);
    const first = out.indexOf(ASKED_FIRST);
    expect(first, result.stdout).toBeGreaterThanOrEqual(0);
    expect(out[first + 1]).toBe(ASKED_SECOND(folder.backup));
    expect(out[first + 2].startsWith(PROMPT), out[first + 2]).toBe(true);
    expect(result.promptedInteractions).toBe(1);
    expect(restoreRuns(result).map((run) => run.argv)).toEqual([["--yes", folder.backup]]);
    expect(result.stdout).toContain(`update rollback result=complete files=restored containers=previous data=restored backup=${folder.backup}`);
    expect(result.status).toBe(1);
    expect(leftoverRecords(folder.dir)).toEqual([]);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    expect(stagingNames(folder.dir)).toEqual([]);
  });

  it.each([
    ["no", "no\r"],
    ["an empty line", "\r"],
    ["`YES`", "YES\r"],
    ["end of input", "\x04"],
  ])("on a terminal, %s: nothing touched, the record byte-for-byte, no Compose change, no restore.sh, no new dated folder, the guard as it was, the still-not-back line last, exit 130; the next run asks again", async (_label, input) => {
    const folder = rollingBack({ step: "files" });
    const shape = snapshot(folder);
    const result = await onTerminal(folder, input);
    expect(result.promptedInteractions).toBe(1);
    expectUntouched(result, folder, { ...shape, status: 130 });
    expect(restoreRuns(result)).toEqual([]);
    expect(orbitLines(result.stdout).at(-1)).toBe(STILL_NOT_BACK);
    expectGuard(folder.dir);
    const again = await onTerminal(folder, "no\r");
    expect(lines(again.stdout).some((line) => line.startsWith(PROMPT)), "the next run asks again").toBe(true);
    expect(recordText(folder)).toBe(shape.recordBefore);
  });

  it("a closed terminal at the question: nothing touched, the record byte-for-byte, no restore.sh, no new dated folder, the guard as it was", async () => {
    const folder = rollingBack({ step: "files" });
    const shape = snapshot(folder);
    const result = await closedAtQuestion(folder);
    expect(result.asked, result.stdout).toBe(true);
    expect(changesMade(result)).toEqual([]);
    expect(restoreRuns(result)).toEqual([]);
    expect(filesOnly(folder.dir)).toEqual(shape.before);
    expect(recordText(folder)).toBe(shape.recordBefore);
    expect(datedFolders(folder.dir)).toEqual([folder.stamp]);
    expectGuard(folder.dir);
  });

  it("no terminal and no variable: the refusal with the data sentence, recovery-command ORBIT_FINISH_ROLLBACK=yes ./update.sh, action=repair, exit 1, nothing touched; that command finishes it", () => {
    const folder = rollingBack({ step: "files" });
    const shape = snapshot(folder);
    const result = unattended(folder);
    expectUntouched(result, folder, shape);
    const at = said(result).indexOf(REFUSED(folder.backup));
    expect(at, said(result).join("\n")).toBeGreaterThanOrEqual(0);
    expect(said(result)[at + 1]).toBe(COMMAND_LINE(FINISH_COMMAND));
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${FINISH_COMMAND}`]);
    expect(terminalOf(result)).toMatch(/ action=repair .*recovery=command$/u);
    expectGuard(folder.dir);
    // Running exactly that command finishes it.
    const finished = finish(folder);
    expectOneRestore(finished, folder);
    expectFinished(finished, folder, { data: "restored" });
  });

  it.each(["1", "true", "YES", ""])("ORBIT_FINISH_ROLLBACK=%j is as if unset: the no-terminal refusal, nothing touched", (value) => {
    const folder = rollingBack({ step: "containers" });
    const shape = snapshot(folder);
    const result = unattended(folder, { ORBIT_FINISH_ROLLBACK: value });
    expectUntouched(result, folder, shape);
    expect(said(result)).toContain(REFUSED(folder.backup));
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${FINISH_COMMAND}`]);
  });

  it.each([
    ["a restore needed", "started", true],
    ["a restore needed, with ORBIT_FINISH_ROLLBACK=yes", "started", true, { ORBIT_FINISH_ROLLBACK: "yes" }],
    ["no restore needed", "committed", false],
  ])("--plan, %s: the refusal, nothing touched, exit 1", (_label, reached, restores, extra = {}) => {
    const folder = rollingBack({ step: "files", reached });
    const shape = snapshot(folder);
    const result = unattended(folder, extra, ["--plan"]);
    expectUntouched(result, folder, shape);
    const command = restores ? FINISH_COMMAND : "./update.sh";
    const at = said(result).indexOf(REFUSED(restores ? folder.backup : null));
    expect(at, said(result).join("\n")).toBeGreaterThanOrEqual(0);
    expect(said(result)[at + 1]).toBe(COMMAND_LINE(command));
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${command}`]);
    expect(terminalOf(result)).toMatch(/ action=repair /u);
  });
});

/** The update on a pty, whose terminal is closed (the `script` holding it killed) once the question is shown; resolves when the run has ended. */
function closedAtQuestion(folder) {
  const binDir = makeFakeBin();
  const logDir = scratchDir("log-1988-closed");
  const environment = { ...baseEnvironment(binDir, logDir), ...updateEnv(env()) };
  return new Promise((resolve, reject) => {
    const child = spawn("script", ["-qeE", "never", "-c", `bash ${installScript} --plain --update`, "/dev/null"], { cwd: folder.dir, env: environment });
    let stdout = "";
    let asked = false;
    const watchdog = processWatchdog({ label: "an update that should reach the question", kill: () => child.kill("SIGKILL"), idleMs: 60_000, ceilingMs: 60_000 });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (!asked && stdout.includes("[yes/N]: ")) {
        asked = true;
        child.kill("SIGKILL");
      }
    });
    child.on("error", reject);
    child.on("close", async () => {
      watchdog.stop();
      if (watchdog.reason) return reject(watchdog.error({ stdout }));
      // Wait for every process still working in the folder (the installer and its children) to end.
      await until("every process still working in the folder to end", () => processesIn(folder.dir) === 0);
      resolve({ asked, stdout, logDir, calls: readOptional(join(logDir, "calls.log")) });
    });
  });
}
/** Processes whose working folder is `dir`. */
function processesIn(dir) {
  let count = 0;
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/u.test(name))) {
    try {
      if (readlinkSync(`/proc/${pid}/cwd`) === dir) count += 1;
    } catch {
      // gone, or not ours
    }
  }
  return count;
}

// #2028: F1 for `codes`, the command on the line after, and the forward command as the recovery command.
const STAGING_CODES = ["rollback-stopped", "staging-unknown"];
function expectForwardRefusal(result, codes) {
  const lines = said(result);
  const at = lines.findIndex((line) => F1(codes).test(line));
  expect(at, `F1 (${codes.join(" or ")}) in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
  expect(lines[at + 1], "the command, on the line after").toBe(F1_COMMAND);
  expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${FORWARD_COMMAND}`]);
  expect(terminalFailure(result.stdout) ?? "", "the outcome action (F1: retry)").toMatch(/ action=retry( |$)/u);
}

describe("ruling S: the checks before anything is touched (#1988)", () => {
  const recordChanges = [
    ["no step line", { step: null }],
    ["a step that is not one of the five", { step: "rewind" }],
    ["no reached line", { reached: null }],
    ["a reached that is neither committed nor started", { reached: "backed-up" }],
    ["no from-image line", { "from-image": null }],
    ["no database-volume line (no release writes one without it)", { "database-volume": null }],
    ["a relative backup path, the backup to be restored", { backup: "backups/orbit.tar" }],
    ["no backup line, the backup to be restored", { backup: null }],
  ];
  // #2028 (section 4, `rollback-stopped`): a stopped rollback whose record no longer matches the folder is refused with
  // F1 and the forward command; #2021's marker is still written first.
  it.each(recordChanges)("%s: F1 and the forward command (#2028), #2021's record-fields marker first, the folder byte-for-byte but for its marker, nothing run", (_label, changes) => {
    const folder = rollingBack({ step: "files" });
    writeRecord(folder, changes);
    const shape = snapshot(folder);
    const result = finish(folder);
    expectUntouched(result, folder, { ...shape, refused: { code: "record-fields" } });
    expectForwardRefusal(result, ["rollback-stopped"]);
  });

  const folderChanges = [
    ["files/ is missing", (folder) => rmSync(folder.filesDir, { recursive: true })],
    [
      "files/ is a link to a real folder",
      (folder) => {
        const elsewhere = join(scratchDir("files-elsewhere"), "files");
        mkdirSync(elsewhere);
        writeFileSync(join(elsewhere, ".env-orbit"), readFileSync(join(folder.filesDir, ".env-orbit")));
        rmSync(folder.filesDir, { recursive: true });
        symlinkSync(elsewhere, folder.filesDir);
      },
    ],
    ["files/.env-orbit is missing", (folder) => rmSync(join(folder.filesDir, ".env-orbit"))],
    [
      "files/.env-orbit is a link",
      (folder) => {
        const target = join(scratchDir("env-elsewhere"), ".env-orbit");
        writeFileSync(target, readFileSync(join(folder.filesDir, ".env-orbit")));
        rmSync(join(folder.filesDir, ".env-orbit"));
        symlinkSync(target, join(folder.filesDir, ".env-orbit"));
      },
    ],
    ["files/.env-orbit names another image than from-image", (folder) => writeFileSync(join(folder.filesDir, ".env-orbit"), `ORBIT_IMAGE=${STRANGER}\n`, { mode: 0o600 })],
    ["the live ORBIT_IMAGE is neither from-image nor to-image", (folder) => setLiveImage(folder.dir, STRANGER)],
    // T: the staging entries allowed beside a dead rolling-back record are none, or the guard alone in its exact shape.
    [
      "the guard is a link to a folder in the guard's shape",
      (folder) => {
        rmSync(join(folder.dir, GUARD), { recursive: true });
        const elsewhere = scratchDir("guard-elsewhere");
        makeGuard(elsewhere);
        symlinkSync(join(elsewhere, GUARD), join(folder.dir, GUARD));
      },
    ],
    [
      "the guard is a file",
      (folder) => {
        rmSync(join(folder.dir, GUARD), { recursive: true });
        writeFileSync(join(folder.dir, GUARD), "not a folder\n", { mode: 0o600 });
      },
    ],
    ["the guard holds something besides README.txt", (folder) => writeFileSync(join(folder.dir, GUARD, "notes.txt"), "x\n", { mode: 0o600 })],
    ["a second staging folder beside the guard", (folder) => mkdirSync(join(folder.dir, ".orbit-install-staging.abc123"), { mode: 0o700 })],
    ["a staging folder that is not the guard, and no guard", (folder) => {
      rmSync(join(folder.dir, GUARD), { recursive: true });
      mkdirSync(join(folder.dir, ".orbit-install-staging.abc123"), { mode: 0o700 });
    }],
  ];
  // #2021 A2: the copy of the previous files (files/, its .env-orbit) is files-copy; the live image is live-image;
  // every staging shape (the guard and any other staging folder) is staging-folder.
  const reasonOf = (label) => (label.startsWith("files/") ? "files-copy" : label.startsWith("the live ORBIT_IMAGE") ? "live-image" : "staging-folder");
  it.each(folderChanges)("%s: F1 and the forward command (#2028), #2021's marker with its reason first, the folder byte-for-byte but for its marker, nothing run", (label, change) => {
    const folder = rollingBack({ step: "files" });
    change(folder);
    const shape = snapshot(folder);
    const linkBefore = lstatSync(join(folder.dir, GUARD), { throwIfNoEntry: false })?.isSymbolicLink() ?? null;
    const result = finish(folder);
    const code = reasonOf(label);
    expectUntouched(result, folder, { ...shape, refused: { code } });
    expectForwardRefusal(result, code === "staging-folder" ? STAGING_CODES : ["rollback-stopped"]);
    if (linkBefore !== null) expect(lstatSync(join(folder.dir, GUARD)).isSymbolicLink()).toBe(linkBefore);
  });

  it.each([
    ["the marker", (folder) => writeFileSync(join(folder.dir, ".orbit-restore-pending"), "restore in progress\n")],
    [
      "the journal",
      (folder) => {
        mkdirSync(join(folder.dir, "backups", ".orbit-restore"), { recursive: true });
        writeFileSync(join(folder.dir, "backups", ".orbit-restore", "restore.journal"), "journal\n");
      },
    ],
  ])("a restore under way (%s): the body's refusal word for word, recovery-command the recover command, action=repair, nothing touched", (_label, shapeIt) => {
    const folder = rollingBack({ step: "data" });
    shapeIt(folder);
    const shape = snapshot(folder);
    const result = finish(folder);
    expectUntouched(result, folder, shape);
    expect(said(result)).toContain(BODY_REFUSAL);
    expect(recoveryCommands(result.stdout)).toEqual(["recovery-command: bash scripts/restore.sh --recover"]);
    expect(terminalOf(result)).toMatch(/ action=repair .*recovery=command$/u);
  });

  it("a restore under way, the backup folder not <folder>/backups: ORBIT_BACKUP_DIR=<dir> in front of the command", () => {
    const folder = rollingBack({ step: "data" });
    const elsewhere = join(folder.dir, "deep", "nested", "backups");
    mkdirSync(join(elsewhere, ".orbit-restore"), { recursive: true });
    writeFileSync(join(elsewhere, ".orbit-restore", "restore.journal"), "journal\n");
    const shape = snapshot(folder);
    const result = finish(folder, { ORBIT_BACKUP_DIR: "deep/nested/backups" });
    expectUntouched(result, folder, shape);
    expect(result.stderr).toContain("The last update's rollback was interrupted.");
    expect(recoveryCommands(result.stdout)).toHaveLength(1);
    expect(recoveryCommands(result.stdout)[0]).toMatch(/^recovery-command: ORBIT_BACKUP_DIR=\S+\/deep\/nested\/backups bash scripts\/restore\.sh --recover$/u);
  });

  // S check 4, "The installer never touches a restore that is under way": the evidence is looked for in the folder
  // of the record's backup= (where the original update's ORBIT_BACKUP_DIR put it), not in this run's ORBIT_BACKUP_DIR.
  it.each([
    ["the journal in that folder (v0.3.8's only evidence)", (_folder, other) => {
      mkdirSync(join(other, ".orbit-restore"), { recursive: true });
      writeFileSync(join(other, ".orbit-restore", "restore.journal"), "journal\n");
    }],
    ["the marker", (folder) => writeFileSync(join(folder.dir, ".orbit-restore-pending"), "restore in progress\n")],
  ])("a restore under way, the original update's ORBIT_BACKUP_DIR another folder and this run started without it, %s: the restore-under-way refusal, its recover command with that folder, no restore.sh, nothing touched", (_label, shapeIt) => {
    const folder = rollingBack({ step: "data" });
    const other = scratchDir("backups-elsewhere-1988");
    const moved = join(other, folder.backup.split("/").at(-1));
    writeFileSync(moved, readFileSync(folder.backup), { mode: 0o600 });
    rmSync(folder.backup);
    utimesSync(moved, TAKEN, TAKEN);
    writeRecord(folder, { backup: moved });
    folder.backup = moved;
    shapeIt(folder, other);
    const shape = snapshot(folder);
    const result = finish(folder);
    expectUntouched(result, folder, shape);
    expect(restoreRuns(result)).toEqual([]);
    expect(result.stderr).toContain("The last update's rollback was interrupted.");
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ORBIT_BACKUP_DIR=${other} bash scripts/restore.sh --recover`]);
  });

  it("the backup is gone and will be restored: the resume's no-longer-there refusal, naming the file, nothing touched", () => {
    const folder = rollingBack({ step: "containers" });
    rmSync(folder.backup);
    const shape = snapshot(folder);
    const result = finish(folder);
    expectUntouched(result, folder, shape);
    expect(result.stderr).toContain(folder.backup);
    expect(said(result)).not.toContain(DOES_NOT_MATCH);
    expect(restoreCalls(result)).toEqual([]);
  });

  it("the backup is gone and none is needed (reached=committed): the run completes", () => {
    const folder = rollingBack({ step: "containers", reached: "committed" });
    rmSync(folder.backup);
    const result = unattended(folder);
    expect(result.status).toBe(1);
    expect(rollbackLines(result).join("\n")).toMatch(/^update rollback result=complete files=restored containers=previous data=unchanged /u);
    expect(leftoverRecords(folder.dir)).toEqual([]);
  });

  it("a live `rolling-back` record: the running line, as before", () => {
    const folder = rollingBack({ step: "files" });
    const owner = liveProcess();
    writeRecord(folder, { pid: String(owner.pid), "pid-start": owner.start });
    const shape = snapshot(folder);
    const result = finish(folder);
    expectUntouched(result, folder, shape);
    expect(said(result)).toContain(RUNNING_LINE(owner.pid));
  });

  // The claim compares the record's first 64 KiB with what the checks read and takes over only the dead pid the checks
  // read. A record longer than that whose bytes the claim sees match, but whose later pid line (the one the checks
  // keep) names another dead process: the claim refuses.
  it("the bytes the claim compares match, but the pid the checks read is another dead one (a record over 64 KiB): the does-not-match refusal after the finishing lines, nothing touched", () => {
    const folder = rollingBack({ step: "files" });
    const first = readRecord(folder).pid;
    const later = String(deadPid());
    expect(later).not.toBe(first);
    const padding = Array.from({ length: 1200 }, (_, index) => `# padding line ${String(index).padStart(4, "0")} ${"x".repeat(48)}`).join("\n");
    writeFileSync(folder.recordPath, `${recordText(folder)}${padding}\npid=${later}\n`, { mode: 0o600 });
    expect(readFileSync(folder.recordPath).length).toBeGreaterThan(65536);
    expect(readFileSync(folder.recordPath).subarray(0, 65536).toString("utf8")).not.toContain(`pid=${later}`);
    const shape = snapshot(folder);
    const result = finish(folder);
    expect(said(result), said(result).join("\n")).toContain(ASKED_FIRST);
    // #2021 A3: the claim that lost a race keeps today's line and writes no marker.
    expectUntouched(result, folder, shape);
    expect(said(result)).toContain(DOES_NOT_MATCH);
    expect(restoreRuns(result)).toEqual([]);
  });

  it("two dead unfinished records: the records-several refusal (#2021), a marker beside each, nothing else changed", () => {
    const folder = rollingBack({ step: "files" });
    const otherPath = addRecord(folder.dir, "20261126T090000Z", { "from-image": OLD_IMAGE, "to-image": NEW_IMAGE, backup: folder.backup, state: "rolling-back", step: "files", reached: "started", "database-volume": VOLUME });
    const shape = snapshot(folder);
    const result = finish(folder);
    expectUntouched(result, folder, { ...shape, refused: { code: "records-several", records: [folder.recordPath, otherPath] } });
    expect(said(result)).toContain(refusalLine("records-several"));
  });
});

describe("ruling S: the restore at step=data, a restore under way, and the way out (#1988)", () => {
  it("the journey: a rollback killed during its restore, then the marker and journal removed as --recover leaves them, then the update asks, restores and completes", async () => {
    const dir = installed();
    const stateDir = scratchDir("state-1988-journey");
    const killed = await updateKilledAt(dir, { ...NEW_BUILD_STOPPED, FAKE_STATE_DIR: stateDir, FAKE_RESTORE_DELAY_MS: "60000" }, "hung-restore");
    expect(killed.signalSent).toBe(true);
    const [recordPath] = updateRecords(dir);
    const folder = { dir, recordPath: join(dir, "orbit-install-backups", recordPath), stamp: recordPath.split("/")[0] };
    folder.filesDir = join(dir, "orbit-install-backups", folder.stamp, "files");
    expect(readRecord(folder)).toMatchObject({ state: "rolling-back", step: "data", reached: "started", "database-volume": VOLUME });
    folder.backup = readRecord(folder).backup;
    expectGuard(dir, "the guard a rollback killed during its restore leaves");
    // A restore under way: the body's refusal.
    writeFileSync(join(dir, ".orbit-restore-pending"), "restore in progress\n");
    const refused = finish(folder);
    expect(refused.status).toBe(1);
    expect(said(refused)).toContain(BODY_REFUSAL);
    expect(restoreCalls(refused)).toEqual([]);
    // As `restore.sh --recover` leaves it: no marker, no journal; nothing shows the restore finished.
    rmSync(join(dir, ".orbit-restore-pending"));
    utimesSync(folder.backup, TAKEN, TAKEN);
    const result = await onTerminal(folder, "yes\r");
    expect(lines(result.stdout)).toContain(ASKED_SECOND(folder.backup));
    expect(restoreRuns(result).map((run) => run.argv)).toEqual([["--yes", folder.backup]]);
    expect(result.stdout).toContain(`update rollback result=complete files=restored containers=previous data=restored backup=${folder.backup}`);
    expect(leftoverRecords(dir)).toEqual([]);
    expect(stagingNames(dir)).toEqual([]);
    expect(envImage(dir)).toBe(OLD_IMAGE);
  });

  it("at step=data with neither marker nor journal (after --finish, say), the backup is restored again", () => {
    const folder = rollingBack({ step: "data" });
    const result = finish(folder);
    expectOneRestore(result, folder);
    expectFinished(result, folder, { data: "restored" });
  });
});

describe("ruling S: a finishing run that cannot finish is not waved through (#1988)", () => {
  /** The stop lines of a finishing run: "this time either", #1987's four lines, the line that sends the person back. */
  const expectNotUndone = (result, rows) => {
    expect(said(result)).not.toContain(UNDONE);
    expectStoppedLines(result, { first: NOT_UNDONE, ...rows });
  };
  /** A state folder in which the fakes see the rollback's stop (no update `up` runs in a finishing run). */
  const rollbackState = () => {
    const stateDir = scratchDir("state-1988-finish");
    writeFileSync(join(stateDir, "up-called"), "");
    return stateDir;
  };

  // Amended by #2050: the undo is complete when only the previous version will not come up, so the record is closed as
  // not-ready and Repair is named; the next update is an ordinary one.
  it("the previous build never reports ready: result=not-ready, the record closed, N1 then N2 to N5; the next update is an ordinary one (#2050)", () => {
    const folder = rollingBack({ step: "containers" });
    // Kept the 503s: asserts the rollback's health-timeout text, `did not report ready within 3 s` (#2045).
    const result = finish(folder, { FAKE_HEALTH_ANSWERS: JSON.stringify({ "*": [answer(503, { status: "starting", service: "orbit" })] }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "3" });
    expect(result.status).toBe(1);
    expectNotReadyRollback(result, { data: "restored", backup: folder.backup, terminal: /^phase=backup component=backup state=failed /u });
    expect(said(result)).not.toContain(UNDONE);
    expectNotReadyLines(result, {
      first: NOT_READY_N1,
      whatFailed: "the previous version did not report ready within 3 s",
      data: "restored",
      backup: folder.backup,
      containers: "stopped, except the database",
    });
    expect(leftoverRecords(folder.dir), "the record closed").toEqual([]);
    expect(stagingNames(folder.dir), "the data step succeeded: no guard").toEqual([]);
    expectFreshUpdate(folder);
  });

  it("restore.sh fails: step=data, data=unchanged, the repair line, the guard stays; a third run asks again", () => {
    const folder = rollingBack({ step: "files" });
    const result = finish(folder, { FAKE_RESTORE_EXIT: "1" });
    expect(rollbackLines(result)).toEqual([`update rollback result=incomplete files=restored containers=stopped data=unchanged backup=${folder.backup}`]);
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${REPAIR_LINE}`]);
    expectNotUndone(result, {
      whatFailed: "the backup could not be restored",
      files: "the previous version's",
      containers: "stopped, except the database",
      data: `not restored; the backup is ${folder.backup}`,
      command: REPAIR_LINE,
    });
    expect(readRecord(folder)).toMatchObject({ state: "rolling-back", step: "data", reached: "started" });
    expectGuard(folder.dir);
    const third = unattended(folder);
    expect(said(third)).toContain(REFUSED(folder.backup));
  });

  it("the database volume is missing: no up, no volume created, the containers row, the record left rolling-back", () => {
    const folder = rollingBack({ step: "containers" });
    const result = finish(folder, { FAKE_VOLUME_GONE: "1" });
    expect(result.status).toBe(1);
    expect(callLines(result).some(isNoStartUp), "no up").toBe(false);
    expect(callLines(result).filter((line) => line.startsWith("docker volume create"))).toEqual([]);
    expect(rollbackLines(result)).toEqual([`update rollback result=incomplete files=restored containers=stopped data=unchanged backup=${folder.backup}`]);
    expectNotUndone(result, {
      whatFailed: `Orbit's database volume, ${VOLUME}, is missing or could not be checked, and an empty one was not created`,
      files: "the previous version's",
      containers: "stopped",
      data: `not restored; the backup is ${folder.backup}`,
      command: REPAIR_LINE,
    });
    expect(readRecord(folder)).toMatchObject({ state: "rolling-back", step: "containers" });
    expect(restoreCalls(result)).toEqual([]);
    expectGuard(folder.dir);
  });

  it("the previous image is missing: no pull, the docker pull command, the record left rolling-back", () => {
    const folder = rollingBack({ step: "containers" });
    const recordBefore = readRecord(folder);
    const result = finish(folder, { FAKE_STATE_DIR: rollbackState(), FAKE_IMAGE_GONE_AFTER_UP: OLD_IMAGE });
    expect(result.status).toBe(1);
    expect(pulls(result)).toEqual([]);
    expect(rollbackLines(result)[0]).toMatch(/^update rollback result=incomplete /u);
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: docker pull ${OLD_IMAGE}`]);
    expect(said(result)).toContain(NOT_UNDONE);
    expect(said(result)).toContain(COMMAND_LINE(`docker pull ${OLD_IMAGE}`));
    expect(said(result).at(-1)).toBe(AGAIN_LINE);
    expect(readRecord(folder).state).toBe("rolling-back");
    expect(readRecord(folder).reached).toBe(recordBefore.reached);
  });
});

describe("ruling S: the files step can be run again (#1988)", () => {
  it("a rollback killed after its first switch (.env-orbit) and before the moves: update-added.list was saved first; the finishing run moves every added path to update-added/ and leaves no staged copy", async () => {
    const dir = installed();
    // The folder before the update lacks scripts/end-maintenance.sh; the new release lists and writes it.
    rmSync(join(dir, "scripts", "end-maintenance.sh"));
    const before = folderState(dir);
    const stateDir = scratchDir("state-1988-switch");
    const killed = await updateKilledAt(dir, { ...NEW_BUILD_STOPPED, FAKE_STATE_DIR: stateDir, FAKE_MV_HANG_AFTER_SWITCH: ".env-orbit" }, "hung-switch");
    expect(killed.signalSent).toBe(true);
    const [recordPath] = updateRecords(dir);
    const stamp = recordPath.split("/")[0];
    const folder = { dir, stamp, recordPath: join(dir, "orbit-install-backups", recordPath), filesDir: join(dir, "orbit-install-backups", stamp, "files") };
    expect(readRecord(folder)).toMatchObject({ state: "rolling-back", step: "files", reached: "started" });
    folder.backup = readRecord(folder).backup;
    const list = join(dir, "orbit-install-backups", stamp, "update-added.list");
    expect(existsSync(list), "update-added.list saved before anything was switched").toBe(true);
    expect(readFileSync(list, "utf8")).toContain("scripts/end-maintenance.sh");
    expect(existsSync(join(dir, "scripts", "end-maintenance.sh")), "the kill left the added path in place").toBe(true);
    const result = finish(folder);
    expectFinished(result, folder, { data: "restored" });
    expect(existsSync(join(dir, "scripts", "end-maintenance.sh")), "the added path is moved out").toBe(false);
    expect(existsSync(join(dir, "orbit-install-backups", stamp, "update-added", "scripts", "end-maintenance.sh"))).toBe(true);
    expect(folderState(dir)).toEqual(before);
  });

  it("staged copies a killed put-back left (<name>.orbit-rollback.<old pid>) are removed before staging again", () => {
    const folder = rollingBack({ step: "files" });
    const oldPid = readRecord(folder).pid ?? "424242";
    writeRecord(folder, { pid: oldPid, "pid-start": "1" });
    writeFileSync(join(folder.dir, `.env-orbit.orbit-rollback.${oldPid}`), "ORBIT_IMAGE=half-staged\n", { mode: 0o600 });
    mkdirSync(join(folder.dir, `.orbit-secrets.orbit-rollback.${oldPid}`), { mode: 0o700 });
    const result = finish(folder);
    expectFinished(result, folder, { data: "restored" });
  });

  it("an update's rollback saves update-added.list in the record's folder, by temporary file and rename, before its first switch", () => {
    const result = update(installed(), NEW_BUILD_STOPPED);
    expect(result.status).toBe(1);
    const calls = callLines(result);
    const saved = callIndex(calls, (line) => line.startsWith("mv ") && line.endsWith("/update-added.list") && !/ \S*update-added\.list /u.test(`${line.slice(0, line.lastIndexOf(" "))} `));
    const switched = callIndex(calls, isRollbackMove);
    expect(saved, calls.filter((line) => line.startsWith("mv ")).join("\n")).toBeGreaterThanOrEqual(0);
    expect(saved).toBeLessThan(switched);
  });
});

describe("ruling S: a finishing run that is itself killed (#1988)", () => {
  it.each([
    ["in its containers step", "hung-no-start-up", { FAKE_HANG_NO_START_UP: "1" }],
    ["during its restore", "hung-restore", { FAKE_RESTORE_DELAY_MS: "60000" }],
    ["after its take-over (its first record write)", "hung-record-write", { FAKE_MV_HANG_RECORD_WRITE: "2" }],
  ])("killed %s: one record, in the original folder, rolling-back, naming the killed run's pid; the next run finishes it", async (_label, marker, extra) => {
    const folder = rollingBack({ step: "files" });
    const before = readRecord(folder);
    const killed = await updateKilledAt(folder.dir, env({ ORBIT_FINISH_ROLLBACK: "yes", FAKE_STATE_DIR: scratchDir(`state-1988-finish-${marker}`), ...extra }), marker);
    expect(killed.signalSent, `killed at ${marker}`).toBe(true);
    expect(updateRecords(folder.dir).filter((path) => /^[^/]+\/update-record$/u.test(path))).toEqual([`${folder.stamp}/update-record`]);
    expect(datedFolders(folder.dir)).toEqual([folder.stamp]);
    const left = readRecord(folder);
    expect(left.state).toBe("rolling-back");
    expect(left.reached).toBe("started");
    expect(left.backup).toBe(folder.backup);
    expect(left.pid, "the killed finishing run's pid").toMatch(/^\d+$/u);
    expect(left.pid).not.toBe(before.pid);
    expect(existsSync(`/proc/${left.pid}`)).toBe(false);
    expect(existsSync(join(folder.filesDir, ".env-orbit"))).toBe(true);
    const next = finish(folder);
    expectFinished(next, folder, { data: "restored" });
  });
});

// Note S: "No when ... `step=health` (the record is written `health` only after the restore succeeded)". A finishing
// run that starts at step=health re-runs the rollback from its stop; killed before its health step is done, it must
// not leave a record that has lost that the restore succeeded.
describe("ruling S: a finishing run from step=health that is itself killed (#1988)", () => {
  it.each([
    ["in its containers step", "hung-no-start-up", { FAKE_HANG_NO_START_UP: "1" }],
    ["in its health gate", "hung-probe", { FAKE_HANG_PROBE_FOR_IMAGE: JSON.stringify({ [OLD_IMAGE]: "orbit-app" }) }],
  ])("killed %s: the record stays rolling-back, and the next run, unattended, asks nothing, runs no restore.sh and completes with data=restored", async (_label, marker, extra) => {
    const folder = rollingBack({ step: "health" });
    const killed = await updateKilledAt(folder.dir, env({ FAKE_STATE_DIR: scratchDir(`state-1988-health-${marker}`), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60", ...extra }), marker);
    expect(killed.signalSent, `killed at ${marker}`).toBe(true);
    expect(restoreRuns(killed), "the killed run restored nothing").toEqual([]);
    expect(readRecord(folder).state).toBe("rolling-back");
    const next = unattended(folder);
    expect(lines(next.stdout).some((line) => line.startsWith(PROMPT)), "no question").toBe(false);
    expect(said(next)).not.toContain(REFUSED(folder.backup));
    expect(restoreRuns(next), "no restore.sh: the restore had succeeded").toEqual([]);
    expectFinished(next, folder, { data: "restored" });
  });
});

// S step 4, "Take-over as in G and L": G re-reads the records after writing its own, and one live now stops the run.
describe("ruling S: two finishing runs on one record (#1988)", () => {
  /** The update on a pty, left waiting at the question; `answer` types into it and resolves when the run has ended. */
  function waitingAtQuestion(folder) {
    const binDir = makeFakeBin();
    const logDir = scratchDir("log-1988-first");
    const environment = { ...baseEnvironment(binDir, logDir), ...updateEnv(env()) };
    const child = spawn("script", ["-qeE", "never", "-c", `bash ${installScript} --plain --update`, "/dev/null"], { cwd: folder.dir, env: environment });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    const closed = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (status) => resolve(status));
    });
    const asked = until("the first run to reach the question", () => stdout.includes("[yes/N]: "), { unless: closed.then((status) => `it ended first (${status}):\n${stdout}`) });
    let ended = false;
    closed.then(() => (ended = true));
    return {
      asked,
      type: (input) => child.stdin.write(input),
      /** Resolves once the run has ended or its output holds `text`. */
      async until(text) {
        await until(`the run to end or its output to hold ${JSON.stringify(text)}`, () => ended || stdout.includes(text));
      },
      async end({ others = true } = {}) {
        const watchdog = processWatchdog({ label: "the first run, to its end", kill: () => child.kill("SIGKILL"), idleMs: 120_000, ceilingMs: 120_000 });
        const status = await closed;
        watchdog.stop();
        if (watchdog.reason) throw watchdog.error({ stdout });
        if (others) await until("every process still working in the folder to end", () => processesIn(folder.dir) === 0);
        child.stdin.end();
        return { status, stdout, stderr: stdout, logDir, calls: readOptional(join(logDir, "calls.log")) };
      },
      async answer(input) {
        child.stdin.write(input);
        return this.end();
      },
    };
  }

  /**
   * A finishing run with no terminal, spawned and left running; `held` resolves once FAKE_STATE_DIR/<marker> exists.
   * `release` lets a FAKE_MV_HANG_RECORD_WRITE hang go on (its sleep killed); `ended` resolves with the run's result.
   */
  function liveRun(folder, extra, marker) {
    const binDir = makeFakeBin();
    const logDir = scratchDir("log-1988-live");
    // Each run has its own FAKE_STATE_DIR here, so the fake restore.sh would log there; point it at logDir,
    // where restoreRuns reads, or every count from a live run reads none.
    const child = spawn("bash", [installScript, "--plain", "--update"], { cwd: folder.dir, env: { ...baseEnvironment(binDir, logDir), ...updateEnv(env(extra)), FAKE_RESTORE_LOG: join(logDir, "restore.log") }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    const stderrNow = () => stderr;
    const ended = new Promise((resolve, reject) => {
      const watchdog = processWatchdog({
        label: "a live finishing run",
        kill: () => {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // gone
          }
        },
        idleMs: 180_000,
        ceilingMs: 180_000,
      });
      child.on("error", reject);
      child.on("close", (status) => {
        watchdog.stop();
        if (watchdog.reason) return reject(watchdog.error({ stdout, stderr }));
        resolve({ status, stdout, stderr, logDir, calls: readOptional(join(logDir, "calls.log")) });
      });
    });
    const markerPath = join(extra.FAKE_STATE_DIR, marker);
    const held = until(`the live run to reach ${marker}`, () => existsSync(markerPath), {
      unless: ended.then(() => `it ended first:\n${stdout}\n${stderr}`, (error) => String(error)),
    });
    return {
      pid: child.pid,
      held,
      ended,
      stderr: stderrNow,
      release() {
        spawnSync("pkill", ["-P", readFileSync(markerPath, "utf8").trim(), "sleep"]);
        return ended;
      },
    };
  }

  /** A path the update added, as its first rollback saved it in update-added.list before it was killed: the finishing run moves it to update-added/, which keeps the dated folder. */
  const withAddedPath = (folder) => {
    writeFileSync(join(folder.dir, "scripts", "added-by-update.sh"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(folder.dir, "orbit-install-backups", folder.stamp, "update-added.list"), "scripts/added-by-update.sh\n", { mode: 0o600 });
  };

  it.each([
    ["the update added no path (the dated folder goes with the record)", false],
    ["the update added a path (update-added/ keeps the dated folder)", true],
  ])("%s: the first waits at the question, the second (ORBIT_FINISH_ROLLBACK=yes) finishes it, then the first answers yes: the first stops having changed nothing, and the next update is a fresh one", async (_label, added) => {
    const folder = rollingBack({ step: "files" });
    if (added) withAddedPath(folder);
    const first = waitingAtQuestion(folder);
    await first.asked;
    const second = finish(folder);
    expectOneRestore(second, folder);
    expectFinished(second, folder, { data: "restored" });
    if (added) expect(existsSync(join(folder.dir, "orbit-install-backups", folder.stamp, "update-added", "scripts", "added-by-update.sh")), "the added path moved to update-added/, which keeps the dated folder").toBe(true);
    const after = { files: filesOnly(folder.dir), dated: datedFolders(folder.dir) };
    const result = await first.answer("yes\r");
    expect(callLines(result).filter(isStackStop), "no compose stop of the Orbit the second run brought back").toEqual([]);
    expect(changesMade(result), "no change to the stack, no restore").toEqual([]);
    expect(callLines(result).filter((line) => isRollbackMove(line) || isGuardWrite(line)), "no file switched, no guard made").toEqual([]);
    expect(leftoverRecords(folder.dir), "no record left").toEqual([]);
    expect(datedFolders(folder.dir)).toEqual(after.dated);
    expect(filesOnly(folder.dir)).toEqual(after.files);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    expectFreshUpdate(folder);
  });

  // S step 4, "as in G": the run that loses the claim changes nothing, in the shared dated folder too.
  it("the first answers yes while the second is live mid-rollback: the second's temporary record file and its .held-out file stay byte for byte, and the second still finishes complete", async () => {
    const folder = rollingBack({ step: "files" });
    const first = waitingAtQuestion(folder);
    await first.asked;
    const second = liveRun(folder, { ORBIT_FINISH_ROLLBACK: "yes", FAKE_STATE_DIR: scratchDir("state-1988-claim-loser"), FAKE_MV_HANG_RECORD_WRITE: "2" }, "hung-record-write");
    await second.held;
    const dated = join(folder.dir, "orbit-install-backups", folder.stamp);
    // The second run's capture file, made here if the second has none open at this moment.
    if (!existsSync(join(dated, `.held-out.${second.pid}`))) writeFileSync(join(dated, `.held-out.${second.pid}`), "the second run's capture\n", { mode: 0o600 });
    const temporary = readdirSync(dated).filter((name) => /^update-record\.[A-Za-z0-9]{6}$/u.test(name));
    expect(temporary, "the second run's temporary record file, before its rename").toHaveLength(1);
    const kept = [`.held-out.${second.pid}`, temporary[0]].map((name) => join(dated, name));
    const shapeOf = (path) => (existsSync(path) ? { text: readFileSync(path, "utf8"), mode: (statSync(path).mode & 0o777).toString(8) } : null);
    const before = kept.map(shapeOf);
    first.type("yes\r");
    // The first either stops or waits for the lock the second holds; whatever it does first happens before either.
    await first.until("waiting for another configuration change");
    expect(kept.map(shapeOf), "the second run's files in the dated folder").toEqual(before);
    const done = await second.release();
    expect(done.stdout).toContain(`update rollback result=complete files=restored containers=previous data=restored backup=${folder.backup}`);
    const result = await first.end();
    expect(callLines(result).filter(isStackStop), "the first stops nothing").toEqual([]);
    expect(changesMade(result)).toEqual([]);
    expect(restoreRuns(result)).toEqual([]);
    expect(leftoverRecords(folder.dir)).toEqual([]);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
  });

  // The standard stale-lock reclaim, and S's "Take-over as in G" under one exclusive lock: a run takes back the lock a
  // dead run left only while it is still that run's. B reads the lock's owner line (the record's dead pid) and is held
  // there; A reclaims it, takes its own lock and is held at its claim's record write, holding it; then B goes on.
  it("two finishing runs both read a lock left by the record's dead run: the one that reads it first and goes on second leaves the other's new lock as it is, and only one run rolls back", async () => {
    const folder = rollingBack({ step: "files" });
    const deadOwner = readRecord(folder).pid;
    expect(deadOwner).toMatch(/^\d+$/u);
    expect(existsSync(`/proc/${deadOwner}`)).toBe(false);
    const lock = join(folder.dir, ".orbit-engine.lock");
    writeFileSync(lock, `${deadOwner}:11111111-2222-4333-8444-555555555555\n`, { mode: 0o600 });
    const stateB = scratchDir("state-1988-lock-b");
    // On the clockless timeout shim (#2039): the installer bounds its head of the lock with `timeout`, and the held read
    // must outlast that bound however long A takes to reach its hold.
    const b = liveRun(folder, { ORBIT_FINISH_ROLLBACK: "yes", FAKE_STATE_DIR: stateB, FAKE_HEAD_HOLD_LOCK: "1", ...timeoutShimEnv() }, "hung-lock-read");
    await b.held;
    expect(readFileSync(join(stateB, "lock-read"), "utf8"), "B read the dead run's owner line").toBe(readFileSync(lock, "utf8"));
    const a = liveRun(folder, { ORBIT_FINISH_ROLLBACK: "yes", FAKE_STATE_DIR: scratchDir("state-1988-lock-a"), FAKE_MV_HANG_RECORD_WRITE: "1" }, "hung-record-write");
    await a.held;
    const lineOfA = readFileSync(lock, "utf8");
    expect(lineOfA, "A holds a lock of its own").toMatch(new RegExp(`^${a.pid}:`, "u"));
    writeFileSync(join(stateB, "release-lock-read"), "");
    // B goes on: it waits for the lock, ends, or changes the lock.
    let bEnded = false;
    b.ended.then(() => (bEnded = true), () => (bEnded = true));
    await until("B to go on: wait for the lock, end, or change the lock", () =>
      bEnded || (existsSync(lock) ? readFileSync(lock, "utf8") : null) !== lineOfA || b.stderr().includes("waiting for another configuration change"));
    expect(existsSync(lock) ? readFileSync(lock, "utf8") : null, "A's lock, with A's line, after B goes on").toBe(lineOfA);
    const doneA = await a.release();
    const doneB = await b.ended;
    expect(restoreRuns(doneA).length + restoreRuns(doneB).length, "one restore.sh in all").toBe(1);
    expect([doneA, doneB].filter((result) => callLines(result).some(isRollbackMove)).length, "one run puts the files back").toBe(1);
  });

  // S step 4: the record must match "the one the checks were about"; liveness is part of the checks. The record is
  // given a live pid (as another run's claim would) between the run's liveness check and its read of the record's
  // bytes, held there by FAKE_HEAD_HANG_RECORD (that read is the run's first `head` of the record).
  it("the record's pid turns live between the liveness check and the read the claim compares: the running line, no rollback, the record as it is", async () => {
    const folder = rollingBack({ step: "files" });
    const owner = liveProcess();
    const stateDir = scratchDir("state-1988-live-claim");
    const run = liveRun(folder, { ORBIT_FINISH_ROLLBACK: "yes", FAKE_STATE_DIR: stateDir, FAKE_HEAD_HANG_RECORD: "1" }, "hung-head");
    await run.held;
    writeRecord(folder, { pid: String(owner.pid), "pid-start": owner.start });
    const recordBefore = recordText(folder);
    writeFileSync(join(stateDir, "release-head"), "");
    const result = await run.ended;
    expect(said(result), said(result).join("\n")).toContain(RUNNING_LINE(owner.pid));
    expect(changesMade(result)).toEqual([]);
    expect(restoreRuns(result)).toEqual([]);
    expect(callLines(result).filter((line) => isRollbackMove(line) || isGuardWrite(line))).toEqual([]);
    expect(recordText(folder)).toBe(recordBefore);
  });
});

describe("ruling S: database-volume= in the record (#1988)", () => {
  it("an update writes database-volume=<name> on every record write once the engine's outcome is known", () => {
    const result = update(installed(), NEW_BUILD_STOPPED);
    expect(result.status).toBe(1);
    const writes = recordWritesInCalls(result).map(({ fields }) => fields);
    const after = writes.slice(writes.findIndex((fields) => fields.state === "committed"));
    expect(after.length, writes.map((fields) => fields.state).join(",")).toBeGreaterThan(1);
    expect(after.filter((fields) => fields["database-volume"] !== VOLUME).map((fields) => fields.state)).toEqual([]);
  });
});

// --- T: the guard in a first rollback ------------------------------------------------

describe("ruling T: the rollback's \"do not start\" guard (#1988)", () => {
  const rollbackStart = (result) => callIndex(callLines(result), isStackStop, callIndex(callLines(result), (line) => line.startsWith("docker compose ") && / up\b/u.test(line) && !line.includes("--no-start")));

  it("made after the stop and before the record is written step=files and the first file is switched; there during the restore; gone before the start", () => {
    const targetDir = installed();
    const result = update(targetDir, NEW_BUILD_STOPPED);
    expect(result.status).toBe(1);
    const calls = callLines(result);
    const stop = rollbackStart(result);
    const made = callIndex(calls, isGuardWrite, stop);
    const switched = callIndex(calls, isRollbackMove, stop);
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(made, "README.txt moved into the guard (temporary file, rename)").toBeGreaterThan(stop);
    expect(made).toBeLessThan(switched);
    const writes = recordWritesInCalls(result);
    expect(writeOf(writes, { step: "files" }, stop).at).toBeGreaterThan(made);
    expect(calls[made].split(" ").at(-2), "written by a temporary file").not.toMatch(/README\.txt$/u);
    const trace = composeTrace(result);
    const create = trace.findIndex((entry) => entry.sub === "up" && entry.argv.includes("--no-start"));
    expect(trace[create].staging, "the guard at the create-only up").toEqual([GUARD]);
    expect(restoreRuns(result).map((run) => run.staging), "the guard while the restore runs").toEqual([[GUARD]]);
    const start = trace.findIndex((entry, index) => index > create && entry.sub === "start" && !entry.argv.some((arg) => arg.startsWith("orbit-")));
    expect(start).toBeGreaterThan(create);
    expect(trace[start].staging, "the guard is gone before compose start").toEqual([]);
    expect(writeOf(writes, { step: "health" }, stop).at).toBeLessThan(callIndex(calls, isStackStart, callIndex(calls, isRestore)));
    expect(stagingNames(targetDir)).toEqual([]);
  });

  it("its shape: the name, a real folder, mode 700, one regular file README.txt, mode 600, the three lines", () => {
    const targetDir = installed();
    const result = update(targetDir, { ...NEW_BUILD_STOPPED, FAKE_RESTORE_EXIT: "1" });
    expect(result.status).toBe(1);
    expect(stagingNames(targetDir)).toEqual([GUARD]);
    expectGuard(targetDir);
  });

  it("reached=committed: no guard at any step, nor at the end", () => {
    const targetDir = installed();
    const result = update(targetDir, { FAKE_COMPOSE_CONFIG_FAIL: "1" });
    expect(result.status).toBe(1);
    expect(callLines(result).filter(isGuardWrite)).toEqual([]);
    expect(composeTrace(result).filter((entry) => entry.staging.length > 0)).toEqual([]);
    expect(stagingNames(targetDir)).toEqual([]);
  });

  it("the stop fails: no guard is made (it is made only after the stop has succeeded)", () => {
    const targetDir = installed();
    const result = update(targetDir, { ...NEW_BUILD_STOPPED, FAKE_COMPOSE_STOP_ALL_FAIL: "1" });
    expect(result.status).toBe(1);
    expect(callLines(result).filter(isGuardWrite)).toEqual([]);
  });

  it("it cannot be made: no file is switched, the files row, the record at step=stop", () => {
    const targetDir = installed();
    const result = update(targetDir, { ...NEW_BUILD_STOPPED, FAKE_MV_FAIL_GUARD: "1" });
    expect(result.status).toBe(1);
    expect(callLines(result).filter(isRollbackMove), "no file switched").toEqual([]);
    expect(rollbackLines(result)[0]).toMatch(/^update rollback result=incomplete files=kept containers=stopped data=unchanged /u);
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${REPAIR_LINE}`]);
    const backup = /backup=(\S+)$/u.exec(rollbackLines(result)[0])[1];
    expectStoppedLines(result, {
      message: "Orbit stopped before it was ready",
      whatFailed: "the previous files could not be put back",
      files: "the new version's",
      containers: "stopped",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
    const [recordPath] = updateRecords(targetDir);
    expect(readRecord({ recordPath: join(targetDir, "orbit-install-backups", recordPath) })).toMatchObject({ state: "rolling-back", step: "stop", reached: "started" });
    expect(envImage(targetDir)).toBe(NEW_IMAGE);
  });

  it.each([
    ["is refused before it changes anything", { FAKE_RESTORE_EXIT: "1" }, "unchanged"],
    ["fails, leaving its journal", { FAKE_RESTORE_EXIT: "1", FAKE_RESTORE_LEAVES: "journal" }, "interrupted"],
  ])("the restore %s: the guard stays", (_label, extra, data) => {
    const targetDir = installed();
    const result = update(targetDir, { ...NEW_BUILD_STOPPED, ...extra });
    expect(result.status).toBe(1);
    expect(rollbackLines(result)[0]).toContain(` data=${data} `);
    expectGuard(targetDir);
  });

  it("the previous build is not ready after the restore succeeded: the guard is gone (the data step succeeded)", () => {
    const targetDir = installed();
    // Both builds' orbit-app exits: the update's gate and the rollback's both end at once (#2045).
    const result = update(targetDir, { FAKE_CONTAINERS: JSON.stringify({ "orbit-app": { status: "running", byImage: { [NEW_IMAGE]: { status: "exited", exitCode: 1 }, [OLD_IMAGE]: { status: "exited", exitCode: 1 } } } }) });
    expect(result.status).toBe(1);
    expect(rollbackLines(result)[0]).toContain(" data=restored ");
    expect(stagingNames(targetDir)).toEqual([]);
  });
});

describe("ruling T: the finishing run and the guard (#1988)", () => {
  it("a guard missing with a restore still to do is made again before the files step", () => {
    const folder = rollingBack({ step: "files", guard: false });
    const result = finish(folder);
    const calls = callLines(result);
    const made = callIndex(calls, isGuardWrite);
    expect(made, "the guard made again").toBeGreaterThanOrEqual(0);
    expect(made).toBeGreaterThan(callIndex(calls, isStackStop));
    expect(made).toBeLessThan(callIndex(calls, isRollbackMove));
    expect(restoreRuns(result).map((run) => run.staging)).toEqual([[GUARD]]);
    expectFinished(result, folder, { data: "restored" });
  });

  it("nothing is made or removed before the yes: a No leaves a missing guard missing", async () => {
    const folder = rollingBack({ step: "files", guard: false });
    const shape = snapshot(folder);
    const result = await onTerminal(folder, "no\r");
    expectUntouched(result, folder, { ...shape, status: 130 });
    expect(stagingNames(folder.dir)).toEqual([]);
  });

  it("after a finishing run completes there is no guard, and the next fresh update's plan run is not refused", () => {
    const folder = rollingBack({ step: "containers" });
    const result = finish(folder);
    expectFinished(result, folder, { data: "restored" });
    const plan = updateDetached(folder.dir, env(), ["--plan"]);
    expect(plan.status, plan.stderr).toBe(0);
    expect(planFields(plan.stdout).fields.resume).toBe("no");
  });

  // A run killed inside the guard's making (the folder made, README.txt still mktemp's README.txt.XXXXXX) is treated as
  // the guard, as an emptied one is: the temporary file goes, the guard is filled again, the run carries on. The
  // coordinator's reading on #1988; only the outcome is checked.
  it.each([
    ["empty (killed after mktemp)", ""],
    ["holding the three lines (killed before the rename)", `${GUARD_README.join("\n")}\n`],
  ])("a guard holding only README.txt's temporary file, %s: no does-not-match refusal; the restore runs with the guard there, the rollback completes, and neither the guard nor the temporary file is left", (_label, content) => {
    const folder = rollingBack({ step: "stop", guard: false });
    mkdirSync(join(folder.dir, GUARD), { mode: 0o700 });
    writeFileSync(join(folder.dir, GUARD, "README.txt.Ab12Cd"), content, { mode: 0o600 });
    const result = finish(folder);
    expect(said(result)).not.toContain(DOES_NOT_MATCH);
    expect(restoreRuns(result).map((run) => run.staging), "the guard stands while the restore runs").toEqual([[GUARD]]);
    expectOneRestore(result, folder);
    expectFinished(result, folder, { data: "restored" });
    expect(existsSync(join(folder.dir, GUARD))).toBe(false);
  });

  // A guard folder that cannot be read may hold anything: it is not an emptied guard. Not checked as root, which reads it.
  it.skipIf(process.getuid?.() === 0).each([
    ["no permissions (000)", 0o000],
    ["readable but not searchable (600)", 0o600],
  ])("a guard folder that cannot be read, %s, holding a file: F1 and the forward command (#2028), #2021's staging-folder marker first, the folder and its file untouched", (_label, mode) => {
    const folder = rollingBack({ step: "files", guard: false });
    const guard = join(folder.dir, GUARD);
    mkdirSync(guard, { mode: 0o700 });
    writeFileSync(join(guard, "notes.txt"), "someone's notes\n", { mode: 0o600 });
    const shape = snapshot(folder);
    chmodSync(guard, mode);
    let result;
    let modeAfter = null;
    try {
      result = finish(folder);
    } finally {
      const left = lstatSync(guard, { throwIfNoEntry: false });
      if (left) {
        modeAfter = left.mode & 0o777;
        chmodSync(guard, 0o700);
      }
    }
    expect(modeAfter, "the folder is there with its mode").toBe(mode);
    expectUntouched(result, folder, { ...shape, refused: { code: "staging-folder" } });
    expectForwardRefusal(result, STAGING_CODES);
    expect(readFileSync(join(guard, "notes.txt"), "utf8")).toBe("someone's notes\n");
  });

  // T: "after completion there is none". The notes give no lines for this; only the outcome is checked.
  it("its removal fails part-way (README.txt gone, the folder left): not reported complete, the record kept; the next run removes the guard and finishes, neither refused nor updating", () => {
    const folder = rollingBack({ step: "files" });
    const result = finish(folder, { FAKE_RM_GUARD_PARTIAL: "1" });
    expect(restoreRuns(result), "the run reached its restore").toHaveLength(1);
    expect(existsSync(join(folder.dir, GUARD)), "the guard folder is left").toBe(true);
    expect(existsSync(join(folder.dir, GUARD, "README.txt"))).toBe(false);
    expect(rollbackLines(result).filter((line) => line.startsWith("update rollback result=complete ")), rollbackLines(result).join("\n")).toEqual([]);
    expect(updateRecords(folder.dir).filter((path) => /^[^/]+\/update-record$/u.test(path)), "the finishing state is kept").toHaveLength(1);
    expect(readRecord(folder).state).toBe("rolling-back");
    const next = unattended(folder);
    expect(said(next)).not.toContain(DOES_NOT_MATCH);
    expect(restoreRuns(next), "the data was restored already").toEqual([]);
    expect(engineRuns(next), "it does not go on to update").toEqual([]);
    expect(backupRuns(next)).toEqual([]);
    expect(stagingNames(folder.dir), "the guard is gone").toEqual([]);
    expect(leftoverRecords(folder.dir)).toEqual([]);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    expectFreshUpdate(folder);
  });

  // #2028 case 6: ruling T's last clause is withdrawn; a guard with no rolling-back record is never removed.
  it("a guard with no unfinished record: refused, the guard kept, the folder unchanged, no update started (#2028)", () => {
    const dir = installed();
    makeGuard(dir);
    const before = treeSnapshot(dir);
    const result = update(dir);
    expect(result.status, result.stderr).not.toBe(0);
    expect(orbitLines(result.stderr)).not.toContain(GUARD_REMOVED(dir));
    expect(orbitLines(result.stderr).filter((line) => line.includes('a "do not start" guard stands with no record of the rollback that made it'))).toHaveLength(1);
    expect(changesMade(result)).toEqual([]);
    expect(treeSnapshot(dir)).toEqual(before);
    expect(envImage(dir)).toBe(OLD_IMAGE);
  });

  it("a guard with no record, not in its exact shape (something else in it): not removed, and not said to be", () => {
    const dir = installed();
    makeGuard(dir);
    writeFileSync(join(dir, GUARD, "notes.txt"), "x\n", { mode: 0o600 });
    const result = update(dir);
    expect(orbitLines(result.stderr)).not.toContain(GUARD_REMOVED(dir));
    expect(existsSync(join(dir, GUARD, "notes.txt"))).toBe(true);
  });
});

