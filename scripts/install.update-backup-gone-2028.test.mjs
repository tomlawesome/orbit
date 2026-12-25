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

import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { copyInstalledFolder, runInstallOnTerminal, runInstallSignalled, scratchDir, terminalFailure, treeSnapshot } from "./install-test-support.mjs";
import { FROM, OLD_IMAGE, TO, folderState, installed, updateEnv } from "./install-update-1987-fixture.mjs";
import { changesMade, planFields, refusalMarkers, stagingFolder, stateBeforeUpdate, stoppedFolder, stoppedRecords, updateDetached, updateKilledAt, updateRecords } from "./install-update-1988-fixture.mjs";
import { killedCopy } from "./update-case6-2028-shapes.mjs";
import {
  F1_COMMAND,
  F2,
  FORWARD_COMMAND,
  NEW_IMAGE,
  NOT_NEEDED,
  applyRuns,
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
  `^Orbit installer: an earlier update in this folder, to ${esc(TO)}, did not finish, and ${GONE_PHRASE}\\. The new version was never started, so your data is as it was: this run puts the previous version, ${esc(FROM)}, back; it does not update\\.$`,
  "u",
);
/** The same line on a plan-only run (#1990): it says what a real run would do, so it does not disagree with "nothing was changed". */
const PUT_BACK_PLAN = new RegExp(
  `^Orbit installer: an earlier update in this folder, to ${esc(TO)}, did not finish, and ${GONE_PHRASE}\\. The new version was never started, so your data is as it was: an update run puts the previous version, ${esc(FROM)}, back; it does not update\\.$`,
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
  expect(folderState(folder.dir), "the previous version's files, as before the update").toEqual(folder.before ?? committedTemplate.before);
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

// --- the wider case 5 (design call on #2028, "case 5 also covers `backed-up`, and `committed` beside a staging entry") ---
//
// Each shape: the new version never started, the backup the record names gone. Put back: the previous version
// running, data untouched, no restore, the record and every staging entry gone, no forward command, and a second
// run that updates normally; a plan-only run changes nothing and says the put-back line; with
// ORBIT_UPDATE_FORWARD=yes the not-needed line, then the put-back.
//
// Choices made here: the `backed-up` shapes and Q's copy are built as the #1988 and #2010 suites build them (the
// #1988 interrupted folder with its record rewritten; the real engine killed inside its copy); the `committed`
// shapes with another staging entry are this suite's real `committed` folder beside that entry. A `committed`
// record's marked, signed staging folder and its old-layout copy hold the live (new) files, as a resumed apply run
// copies them. Where the take-over moves or removes a staging entry is not pinned, only that none is left.

const MANAGED = [
  "docker-compose.yml", "docker-compose.mail.yml", "docker-compose.kek-rotation.yml", "docker-compose.no-document-key.yml", "docker-compose.scanner-off.yml",
  ".env-orbit.example", "config/tika-config.json", "scripts/configure.sh", "scripts/installer-ui.sh", "scripts/backup.sh", "scripts/restore.sh", "scripts/repair.sh",
  "scripts/export-recovery-bundle.sh", "scripts/import-recovery-bundle.sh", "scripts/end-maintenance.sh", "update.sh", ".env-orbit", ".orbit-secrets", ".orbit-files",
];
const STAGING_NAME = ".orbit-install-staging.abc123";

/** cpSync, each copied entry given its source's mode (as the #2010 suite's old-layout copy). */
function copyKeepingMode(source, destination) {
  cpSync(source, destination, { recursive: true, preserveTimestamps: true });
  const keep = (from, to) => {
    const stats = lstatSync(from);
    if (stats.isSymbolicLink()) return;
    if (stats.isDirectory()) for (const entry of readdirSync(from)) keep(join(from, entry), join(to, entry));
    chmodSync(to, stats.mode & 0o777);
  };
  keep(source, destination);
}
/** A staging folder whose rollback/original copies the live managed files; `marked` and `signed` as the engine writes them. */
function liveCopyStaging(dir, { marked, signed, shape = () => {} }) {
  const staging = join(dir, STAGING_NAME);
  const original = join(staging, "rollback", "original");
  mkdirSync(original, { recursive: true, mode: 0o700 });
  for (const path of [staging, join(staging, "rollback"), original]) chmodSync(path, 0o700);
  for (const path of MANAGED) {
    if (!existsSync(join(dir, path))) continue;
    mkdirSync(dirname(join(original, path)), { recursive: true, mode: 0o700 });
    copyKeepingMode(join(dir, path), join(original, path));
  }
  shape(original);
  if (marked) writeFileSync(join(staging, "committed"), "");
  if (signed) writeFileSync(join(staging, "rollback", "original.whole"), "", { mode: 0o600 });
  return staging;
}
const differing = (original) => writeFileSync(join(original, "docker-compose.yml"), `${readFileSync(join(original, "docker-compose.yml"), "utf8")}# the previous file\n`);

/** The real engine killed (SIGKILL) inside its copy of the originals, as the #1988 Q suite does it; the stale lock cleared. */
async function killedInCopy(dir) {
  const stateDir = scratchDir("state-2028-gone-copy");
  const run = await runInstallSignalled(dir, updateEnv({ FAKE_STATE_DIR: stateDir, ORBIT_INSTALL_TEST_STOP_IN_COPY: `2:${stateDir}/hung-copy` }), {
    signal: "SIGKILL",
    marker: "hung-copy",
    args: ["--plain", "--update"],
  });
  expect(run.signalSent, "the engine was killed inside its copy").toBe(true);
  clearStaleLock(dir);
  const staging = stagingNames(dir);
  expect(staging, "one staging folder from the killed copy").toHaveLength(1);
  expect(existsSync(join(dir, staging[0], "rollback", "original.partial")), "Q's unfinished copy").toBe(true);
}

let qCommitted; // the #1988 folder whose resumed run was killed inside its copy: { dir, stamp }
let qBackedUp; // a fresh update killed inside its copy: a dead `backed-up` record, no files/
async function buildCopyTemplates() {
  if (qCommitted === undefined) {
    const folder = stoppedFolder();
    await killedInCopy(folder.dir);
    qCommitted = { dir: folder.dir, stamp: folder.stamp };
  }
  if (qBackedUp === undefined) {
    const dir = installed();
    await killedInCopy(dir);
    const records = updateRecords(dir);
    expect(records).toHaveLength(1);
    expect(readRecord({}, join(dir, "orbit-install-backups", records[0])).state).toBe("backed-up");
    expect(existsSync(join(dir, "orbit-install-backups", records[0].split("/")[0], "files")), "no files/").toBe(false);
    qBackedUp = { dir, stamp: records[0].split("/")[0] };
  }
}
beforeAll(buildCopyTemplates);

const folderAt = (dir, stamp) => ({
  dir,
  stamp,
  datedDir: join(dir, "orbit-install-backups", stamp),
  recordPath: join(dir, "orbit-install-backups", stamp, "update-record"),
  filesDir: join(dir, "orbit-install-backups", stamp, "files"),
});
/** The #1988 interrupted folder, its record `backed-up`, then `staging` made, then its backup lost. */
function backedUpShape(staging) {
  const folder = stoppedFolder();
  writeRecord(folder, { state: "backed-up" });
  if (staging) stagingFolder(folder, staging);
  folder.backup = loseBackup(folder);
  folder.before = stateBeforeUpdate();
  return folder;
}
/** This suite's real `committed` folder, `shape(dir)` beside it, then its backup lost. */
function committedShape(shape) {
  const folder = folderAt(copyInstalledFolder(committedTemplate.dir), committedTemplate.stamp);
  shape(folder.dir);
  folder.backup = loseBackup(folder);
  folder.before = committedTemplate.before;
  return folder;
}
/** A copy of a Q template, its record `state`, its backup lost. */
function copyShape(template, state) {
  const folder = folderAt(copyInstalledFolder(template.dir), template.stamp);
  writeRecord(folder, { state });
  folder.backup = loseBackup(folder);
  folder.before = stateBeforeUpdate();
  return folder;
}

const PUT_BACK_SHAPES = [
  ["backed-up, files/ standing, no staging", () => backedUpShape(null)],
  ["backed-up, files/ standing beside a marked staging folder with no original", () => backedUpShape({ marker: true, original: false })],
  ["backed-up, a marked, signed staging folder holding the previous files (finish)", () => backedUpShape({ marker: true, original: true })],
  ["committed, beside Q's unfinished copy", () => copyShape(qCommitted, "committed")],
  ["committed, beside a marked staging folder with no original", () => committedShape((dir) => {
    mkdirSync(join(dir, STAGING_NAME, "rollback"), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, STAGING_NAME, "committed"), "");
  })],
  ["committed, beside a marked, signed staging folder (a copy of the new files)", () => committedShape((dir) => liveCopyStaging(dir, { marked: true, signed: true }))],
  ["committed, beside an old-layout copy that matches the live files", () => committedShape((dir) => liveCopyStaging(dir, { marked: false, signed: false }))],
];

function expectSecondRunUpdates(dir) {
  const second = updateDetached(dir);
  expect(second.status, second.stderr).toBe(0);
  expect(envImage(dir), "updated").toBe(NEW_IMAGE);
  expect(backupRuns(second).filter((line) => line.trim() === "backup.sh"), "a fresh backup, as any update").toHaveLength(1);
  expect(restoreCalls(second)).toEqual([]);
  expect(said(second).filter((line) => line.includes("did not finish")), "an ordinary update").toEqual([]);
  expect(updateRecords(dir)).toEqual([]);
}

describe("install.sh --update, the wider case 5: the new version never started, the backup gone, beside a staging entry or at `backed-up` (#2028)", () => {
  it.each(PUT_BACK_SHAPES)("%s: the previous version put back, data untouched, the record and staging gone, no forward command; a second run updates normally", (_label, build) => {
    const folder = build();
    const backupsBefore = snapshotOf(folder.dir, "backups/");
    const result = unattended(folder.dir);
    expect(result.stderr + result.stdout, "no question").not.toMatch(/\/N\]: /u);
    expectPutBack(result, folder, backupsBefore);
    expectSecondRunUpdates(folder.dir);
  });

  it.each(PUT_BACK_SHAPES)("%s: a plan-only run: the put-back line, nothing settled, nothing changed", (_label, build) => {
    const folder = build();
    const before = unchangedView(folder.dir);
    const staging = stagingNames(folder.dir);
    const record = readFileSync(folder.recordPath, "utf8");
    const result = unattended(folder.dir, {}, ["--plan"]);
    const lines = said(result);
    expect(lines.filter((line) => PUT_BACK_PLAN.test(line)), `the plan-only put-back line in\n${lines.join("\n")}`).toHaveLength(1);
    expect(lines.filter((line) => PUT_BACK.test(line) || line.includes("this run puts")), "not the real run's line").toEqual([]);
    expect(changesMade(result), "no container started or stopped, no apply, backup or restore").toEqual([]);
    expect(applyRuns(result)).toEqual([]);
    expect(unchangedView(folder.dir), "the folder, byte for byte").toEqual(before);
    expect(stagingNames(folder.dir), "the staging entry as it was").toEqual(staging);
    expect(readFileSync(folder.recordPath, "utf8"), "the record as it was").toBe(record);
    expect(result.stdout + result.stderr, "no forward command").not.toContain(FORWARD_COMMAND);
  });

  it.each(PUT_BACK_SHAPES)("%s: with ORBIT_UPDATE_FORWARD=yes: the not-needed line, then the put-back", (_label, build) => {
    const folder = build();
    const backupsBefore = snapshotOf(folder.dir, "backups/");
    const result = forward(folder.dir);
    expect(said(result), "the setting is not needed here").toContain(NOT_NEEDED);
    expect(said(result).filter((line) => F2_GONE.test(line)), "not the forward screen").toEqual([]);
    expect(forwardRecords(folder.dir)).toEqual([]);
    expectPutBack(result, folder, backupsBefore);
  });

  it("killed between the staging step and the rollback's first record write: the next run finishes the put-back", async () => {
    const folder = copyShape(qCommitted, "committed");
    const backupsBefore = snapshotOf(folder.dir, "backups/");
    const killed = await updateKilledAt(folder.dir, { FAKE_STATE_DIR: scratchDir("state-2028-gone-kill"), FAKE_MV_HANG_RECORD_WRITE: "1" }, "hung-record-write");
    expect(killed.signalSent, `killed before the run's first record write\n${killed.stderr}`).toBe(true);
    clearStaleLock(folder.dir);
    expect(stagingNames(folder.dir), "the staging step was done: Q's copy removed").toEqual([]);
    expect(readRecord(folder).state, "no record written yet").toBe("committed");
    const result = unattended(folder.dir);
    expectPutBack(result, folder, backupsBefore);
    expectSecondRunUpdates(folder.dir);
  });

  it("committed, beside an old-layout copy that differs from the live files: #2010's refusal, in #1990's words", () => {
    const folder = committedShape((dir) => liveCopyStaging(dir, { marked: false, signed: false, shape: differing }));
    const before = unchangedView(folder.dir);
    const result = unattended(folder.dir);
    expect(result.status).toBe(1);
    expect(
      said(result).filter((line) => /^Orbit installer: an earlier install or update in this folder was stopped and left \S*\.orbit-install-staging\.abc123'?\. Its copy of the previous files is not marked as whole \(an older release never marked one, and a run stopped just before the mark leaves one unmarked\), so the copy may be incomplete; nothing was put back and nothing was touched\./u.test(line)),
      said(result).join("\n"),
    ).toHaveLength(1);
    expect(changesMade(result)).toEqual([]);
    expect(unchangedView(folder.dir)).toEqual(before);
    expect(said(result).filter((line) => PUT_BACK.test(line)), "not put back").toEqual([]);
    expect(result.stdout + result.stderr, "no forward command").not.toContain(FORWARD_COMMAND);
  });

  it("backed-up beside Q's unfinished copy, no files/: Q's copy removed, the record set aside, a fresh update with a new backup", () => {
    const folder = copyShape(qBackedUp, "backed-up");
    const result = unattended(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(envImage(folder.dir)).toBe(NEW_IMAGE);
    expect(stagingNames(folder.dir)).toEqual([]);
    expect(existsSync(folder.recordPath), "the record set aside").toBe(false);
    expect(stoppedRecords(folder.dir)).toHaveLength(1);
    expect(backupRuns(result).filter((line) => line.trim() === "backup.sh"), "a fresh backup").toHaveLength(1);
    expect(restoreCalls(result)).toEqual([]);
    expect(said(result).filter((line) => PUT_BACK.test(line)), "not put back").toEqual([]);
    expect(result.stdout + result.stderr, "no forward command").not.toContain(FORWARD_COMMAND);
  });
});
