// #2028 (update dead ends), case 5: an update whose backup is gone, the
// installer's side. Written from the design note (section 2 row 5, section 4's
// `backup-gone` row, section 5's F1 "If that backup was only moved" sentence
// and the "Case 5, new version never started" line, section 6 "Case 5") and
// the owner's answer to open point 1 (put the previous version back) alone,
// before the change; expected to fail until it is built.
//
// - Record `committed` (the new version never started): the update puts the
//   previous version's files back itself, asks nothing, restores no data,
//   leaves no record, says to run the update again; the next run is an
//   ordinary update. Today it refuses (the resume's backup-gone refusal).
// - Record `started`, and a `rolling-back` record that still has to restore:
//   the no-way-back state `backup-gone`, F1 with the "only moved" sentence,
//   no #2021 marker; with consent, the forward run ends healthy. Today both
//   refuse with the old backup-gone line and no command.
//
// Fixtures, each from a real interrupted update, then the backup the record
// names removed (or moved out of the folder):
// - committed: the #1987 update killed (SIGKILL) just before its fourth record
//   write, the one that would write `started` before `compose up` (record
//   writes of a fresh update: backing-up, backed-up, committed, started).
// - started: the #1988 interrupted update (killed while the new build was
//   starting).
// - rolling-back: case 6's rollback killed in its files step after a started
//   update (reached=started, the guard made), so it still has to restore.
//
// Choices made here, where the note gives no exact form:
// - <path> in the lines is any text that contains the record's backup path
//   (it may be quoted); <from> is v1.1.0 and <X> v1.2.0, the fixture's.
// - "The previous version is running again" is: the folder's files as before
//   the update (the #1988 suites' folderState), ORBIT_IMAGE the previous
//   image, and an app start after the run's last stop. "Data untouched": no
//   restore.sh, no volume removed, nothing under backups/ changed. The run's
//   exit status is not pinned (the note does not give it); "the existing
//   rollback lines" are read by the `update rollback` machine line,
//   result=complete files=restored containers=previous data=unchanged.
// - "No question" on a terminal: any prompt ending `/N]: ` is answered `no`,
//   and the test requires that none was asked.
// - The time limit is the harness's own (the vi.setConfig line the other
//   #2028 suites use); no limit is added or changed.

import { existsSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { copyInstalledFolder, runInstallOnTerminal, scratchDir, terminalFailure, treeSnapshot } from "./install-test-support.mjs";
import { FROM, OLD_IMAGE, TO, folderState, installed, updateEnv } from "./install-update-1987-fixture.mjs";
import { planFields, refusalMarkers, stoppedFolder, updateDetached, updateKilledAt, updateRecords } from "./install-update-1988-fixture.mjs";
import { killedCopy } from "./update-case6-2028-shapes.mjs";
import {
  F1_COMMAND,
  F2,
  FORWARD_COMMAND,
  NEW_IMAGE,
  NOT_NEEDED,
  PROMPT_TAIL,
  backupRuns,
  buildTemplates,
  callLines,
  clearStaleLock,
  envImage,
  expectForwardDone,
  expectUnchanged,
  forward,
  forwardRecords,
  isAppStart,
  isAppStop,
  planRuns,
  readRecord,
  recoveryCommands,
  restoreCalls,
  said,
  saidOnTerminal,
  stagedCopies,
  stagingNames,
  unattended,
  unchangedView,
  writeRecord,
} from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

const esc = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

// --- the lines ---------------------------------------------------------------------------------

const GONE_PHRASE = "the backup its record names, (.+), is not there";
const ONLY_MOVED = "If that backup was only moved, or its disk is not attached, put it back and run the update again instead.";
/** F1 for `backup-gone`: the "only moved" sentence before "The way out". */
const F1_GONE = new RegExp(
  `^Orbit installer: an earlier update in this folder did not finish, and ${GONE_PHRASE}, so nothing was touched\\. It can be neither carried on nor undone\\. ${esc(ONLY_MOVED)} The way out is to install ${esc(TO)} fresh over it: the previous version cannot be put back afterwards, your data is kept as it stands, and no backup is restored or removed\\. To do that, run the command below from this folder\\.$`,
  "u",
);
/** F2's first line for `backup-gone`. */
const F2_GONE = new RegExp(`^Orbit installer: an earlier update in this folder did not finish, and ${GONE_PHRASE}\\. It can be neither carried on nor undone\\.$`, "u");
/** Section 5, "Case 5, new version never started". */
const PUT_BACK = new RegExp(
  `^Orbit installer: an earlier update in this folder, to ${esc(TO)}, did not finish, and ${GONE_PHRASE}\\. The new version was never started, so your data is as it was: this run puts the previous version, ${esc(FROM)}, back; it does not update\\. Run the update again afterwards\\.$`,
  "u",
);
/** Today's lines that the build replaces here. */
const OLD_GONE = "That backup is the only way back to the version before that update";
const WAY_BACK = /its backup .* is the way back/u;

function expectF1Gone(result, backup) {
  const lines = said(result);
  const at = lines.findIndex((line) => F1_GONE.test(line));
  expect(at, `F1 (backup-gone) in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
  expect(F1_GONE.exec(lines[at])[1], "the phrase names the backup").toContain(backup);
  expect(lines[at + 1], "the command, on the line after").toBe(F1_COMMAND);
  expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${FORWARD_COMMAND}`]);
  expect(terminalFailure(result.stdout) ?? "", "the outcome action").toMatch(/ action=retry( |$)/u);
  expect(result.stderr, "not today's backup-gone line").not.toContain(OLD_GONE);
  expect(result.stderr).not.toMatch(WAY_BACK);
}

// --- the folders -------------------------------------------------------------------------------

let committedTemplate;

/** The #1987 update killed just before it writes `started`: a dead `committed` record, the new files committed, never started. */
async function buildCommittedTemplate() {
  if (committedTemplate !== undefined) return;
  const dir = installed();
  const before = folderState(dir);
  const run = await updateKilledAt(dir, { FAKE_STATE_DIR: scratchDir("state-2028-gone"), FAKE_MV_HANG_RECORD_WRITE: "4" }, "hung-record-write");
  expect(run.signalSent, `the update was killed before writing \`started\`\n${run.stderr}`).toBe(true);
  clearStaleLock(dir);
  const records = updateRecords(dir);
  expect(records, "one update record left by the killed update").toHaveLength(1);
  const stamp = records[0].split("/")[0];
  const recordPath = join(dir, "orbit-install-backups", stamp, "update-record");
  const fields = readRecord({}, recordPath);
  expect(fields.state, "the record a run killed before `started` leaves").toBe("committed");
  expect(envImage(dir), "the new files committed").toBe(NEW_IMAGE);
  expect(existsSync(join(dir, "orbit-install-backups", stamp, "files", ".env-orbit")), "the previous files copy").toBe(true);
  expect(existsSync(fields.backup), "the backup the record names").toBe(true);
  expect(callLines(run).filter(isAppStart), "the new version was never started").toEqual([]);
  committedTemplate = { dir, stamp, before };
}

/** Points the copy's record at the copy's own backup, then removes it (or moves it out of the folder). Returns its path. */
function loseBackup(folder, how = "removed") {
  const fields = readRecord(folder);
  expect(fields.backup, "the record names a backup").toBeTruthy();
  const backup = join(folder.dir, "backups", basename(fields.backup));
  writeRecord(folder, { backup });
  expect(existsSync(backup), "the copy's backup, before it goes").toBe(true);
  if (how === "removed") rmSync(backup);
  else renameSync(backup, join(scratchDir("moved-backup-2028"), basename(backup)));
  return backup;
}

function committedFolder(how) {
  const dir = copyInstalledFolder(committedTemplate.dir);
  const datedDir = join(dir, "orbit-install-backups", committedTemplate.stamp);
  const folder = { dir, datedDir, recordPath: join(datedDir, "update-record") };
  folder.backup = loseBackup(folder, how);
  return folder;
}

/** The forward half: record `started`, and a rollback that still has to restore. */
const FORWARD_FOLDERS = [
  {
    id: "started",
    label: "an update killed while the new build was starting (record `started`)",
    build: () => {
      const folder = stoppedFolder();
      return { dir: folder.dir, backup: loseBackup(folder) };
    },
  },
  {
    id: "rolling-back",
    label: "a rollback of a started update killed in its files step (record `rolling-back`, reached=started, the guard made): it still has to restore",
    build: () => {
      const folder = killedCopy("started");
      expect(readRecord(folder)).toMatchObject({ state: "rolling-back", reached: "started" });
      return { dir: folder.dir, backup: loseBackup(folder) };
    },
  },
];
const byForwardFolder = FORWARD_FOLDERS.map((folder) => [folder.id, folder.label, folder]);

beforeAll(async () => {
  await buildTemplates();
  await buildCommittedTemplate();
});

const snapshotOf = (dir, prefix) => Object.fromEntries(Object.entries(treeSnapshot(dir)).filter(([path]) => path.startsWith(prefix)));

// --- record `committed`: put the previous version back --------------------------------------

/** The put-back: the line, no question, the previous files and image, the app started on them, no data touched, no record. */
function expectPutBack(result, folder, backupsBefore, lines = said(result)) {
  const at = lines.findIndex((line) => PUT_BACK.test(line));
  expect(at, `the case 5 line in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
  expect(PUT_BACK.exec(lines[at])[1], "the line names the backup").toContain(folder.backup);
  expect(folderState(folder.dir), "the previous version's files, as before the update").toEqual(committedTemplate.before);
  expect(envImage(folder.dir)).toBe(OLD_IMAGE);
  const calls = callLines(result);
  const lastStart = calls.findLastIndex(isAppStart);
  expect(lastStart, "the previous version is started").toBeGreaterThanOrEqual(0);
  expect(lastStart > calls.findLastIndex(isAppStop), "and left running").toBe(true);
  expect(restoreCalls(result), "no backup restored").toEqual([]);
  expect(calls.filter((line) => /\bvolume rm\b|\bdown\b.* -v\b/u.test(line)), "no data removed").toEqual([]);
  expect(backupRuns(result), "no backup taken: it does not update").toEqual([]);
  expect(snapshotOf(folder.dir, "backups/"), "nothing under backups/ changed").toEqual(backupsBefore);
  const machine = result.stdout.replaceAll("\r", "").split("\n").filter((line) => line.startsWith("update rollback "));
  expect(machine, "the existing rollback line").toHaveLength(1);
  expect(machine[0]).toMatch(/^update rollback result=complete files=restored containers=previous data=unchanged /u);
  expect(updateRecords(folder.dir), "the record gone").toEqual([]);
  expect(stagingNames(folder.dir), "no guard, no staging entry").toEqual([]);
  expect(stagedCopies(folder.dir), "no staged copy").toEqual([]);
  expect(result.stdout + result.stderr, "no forward command").not.toContain(FORWARD_COMMAND);
  expect(result.stderr, "not today's backup-gone line").not.toContain(OLD_GONE);
}

describe("install.sh --update, case 5, record `committed` (the new version never started), its backup gone (#2028)", () => {
  it.each(["removed", "moved out of the folder"])("the backup %s: the previous version put back with no question, data untouched, no backup restored, the record gone; a second run updates normally", (how) => {
    const folder = committedFolder(how);
    const backupsBefore = snapshotOf(folder.dir, "backups/");
    const result = unattended(folder.dir);
    expect(result.stderr + result.stdout, "no question").not.toMatch(/\/N\]: /u);
    expectPutBack(result, folder, backupsBefore);

    const second = updateDetached(folder.dir);
    expect(second.status, second.stderr).toBe(0);
    expect(envImage(folder.dir), "updated").toBe(NEW_IMAGE);
    expect(backupRuns(second).filter((line) => line.trim() === "backup.sh"), "a fresh backup, as any update").toHaveLength(1);
    expect(restoreCalls(second)).toEqual([]);
    expect(said(second).filter((line) => line.includes("did not finish")), "an ordinary update").toEqual([]);
    expect(updateRecords(folder.dir)).toEqual([]);
  });

  it("with ORBIT_UPDATE_FORWARD=yes: the \"no unfinished update here needs it\" line, then the same put-back, not the forward run", () => {
    const folder = committedFolder("removed");
    const backupsBefore = snapshotOf(folder.dir, "backups/");
    const result = forward(folder.dir);
    expect(said(result), "the setting is not needed here").toContain(NOT_NEEDED);
    expect(said(result).filter((line) => F2_GONE.test(line)), "not the forward screen").toEqual([]);
    expect(forwardRecords(folder.dir), "no forward record").toEqual([]);
    expect(result.stdout.split("\n").filter((line) => line.startsWith("update forward ")), "no forward machine line").toEqual([]);
    expectPutBack(result, folder, backupsBefore);
  });

  it("on a terminal: no question asked, the previous version put back", async () => {
    const folder = committedFolder("removed");
    const backupsBefore = snapshotOf(folder.dir, "backups/");
    const result = await runInstallOnTerminal(folder.dir, updateEnv({}), [{ after: "/N]: ", input: "no\r" }], ["--plain", "--update"]);
    expect(result.promptedInteractions, "no question").toBe(0);
    expectPutBack(result, folder, backupsBefore, saidOnTerminal(result));
  });
});

// --- record `started`, or a rollback that must restore: forward ------------------------------

describe("install.sh --update, case 5, the new version was started, its backup gone: the no-way-back state `backup-gone` (#2028)", () => {
  it.each(byForwardFolder)("%s: %s: no setting, no terminal: F1 with the \"only moved\" sentence and the command, before the plan run, no #2021 marker, nothing touched", (_id, _label, folder) => {
    const built = folder.build();
    const before = unchangedView(built.dir);
    const result = unattended(built.dir);
    expectUnchanged(result, built.dir, before);
    expectF1Gone(result, built.backup);
    expect(planRuns(result), "refused before the plan run").toEqual([]);
    expect(result.stderr, "no question").not.toContain(PROMPT_TAIL);
    expect(refusalMarkers(built.dir), "backup-gone writes no marker").toEqual([]);
    expect(forwardRecords(built.dir)).toEqual([]);
  });

  it.each(byForwardFolder)("%s: %s: a plan-only run: the plan with forward=yes, then F1 and the command, nothing touched", (_id, _label, folder) => {
    const built = folder.build();
    const before = unchangedView(built.dir);
    const result = unattended(built.dir, {}, ["--plan"]);
    expectUnchanged(result, built.dir, before, { pulled: true });
    expect(planFields(result.stdout).fields.forward, "the plan says forward=yes").toBe("yes");
    expectF1Gone(result, built.backup);
    expect(refusalMarkers(built.dir)).toEqual([]);
  });

  it.each(byForwardFolder)("%s: %s: ORBIT_UPDATE_FORWARD=yes: the screen with the backup-gone phrase, then healthy on X, nothing lost, no restore, one new backup", (_id, _label, folder) => {
    const built = folder.build();
    const before = treeSnapshot(built.dir);
    const result = forward(built.dir);
    const lines = said(result);
    const at = lines.findIndex((line) => F2_GONE.test(line));
    expect(at, `F2 (backup-gone) in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
    expect(F2_GONE.exec(lines[at])[1]).toContain(built.backup);
    const [, second, third] = F2(["guard-alone"]);
    expect(lines[at + 1]).toMatch(second);
    expect(lines[at + 2]).toMatch(third);
    expect(result.stderr + result.stdout, "no question without a terminal").not.toContain(PROMPT_TAIL);
    expectForwardDone(result, built.dir, before);
    expect(existsSync(built.backup), "the missing backup is not made up").toBe(false);
  });
});


// --- a rollback that reached only `committed`: no restore due, so its backup is not needed ----------

describe("install.sh --update, a stopped rollback that reached only `committed` (no restore due), its backup gone (#2028 coordinator's decision)", () => {
  it("finishes the rollback without the backup: no question, no backup-gone line, no forward command, data unchanged, the record gone", () => {
    const folder = killedCopy("neverStarted");
    expect(readRecord(folder)).toMatchObject({ state: "rolling-back", reached: "committed" });
    const backup = loseBackup(folder);
    const result = unattended(folder.dir);
    expect(result.stderr + result.stdout, "no question").not.toMatch(/\/N\]: /u);
    expect(said(result).filter((line) => line.includes(backup) && line.includes("is not there")), "no backup-gone line").toEqual([]);
    expect(result.stdout + result.stderr, "no forward command").not.toContain(FORWARD_COMMAND);
    expect(said(result)).toContain(
      `Orbit installer: an earlier update in this folder, to ${TO}, failed, and putting the previous version, ${FROM}, back was interrupted. This run finishes that; it does not update. Your data is not changed.`,
    );
    const machine = result.stdout.replaceAll("\r", "").split("\n").filter((line) => line.startsWith("update rollback "));
    expect(machine).toHaveLength(1);
    expect(machine[0]).toMatch(/^update rollback result=complete files=restored containers=previous data=unchanged /u);
    expect(restoreCalls(result)).toEqual([]);
    expect(updateRecords(folder.dir), "the record gone").toEqual([]);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
  });
});
