// #1988 (slice 5 of #1573): the next update in a folder reads the record an
// earlier run left, and resumes, refuses, or sets it aside. Written from the
// specification alone (issue #1988, notes 72943, 73034 and 73076, and the
// design ruling G-I, note 74625 with its "Found on the way, and adopted"
// section), before the change; expected to fail until it is built.
//
// Fixture: install-update-1988-fixture.mjs. A real update is killed while the
// new build starts; each test shapes a copy of that folder.
//
// Choices made here, where the specification gives no exact form:
// - The resume line is checked as `Continuing the update to <to> that stopped
//   on ...; its backup <path> is the way back.` inside an `Orbit installer: `
//   line; the time's format is not checked.
// - Two refusals the ruling words (G's) and the running-update line (I's) are
//   compared whole. Ruling S (note 75029) keeps the interrupted-rollback
//   refusal only while a restore is under way (the marker or the journal), in
//   the body's words; every other dead `rolling-back` record is finished by the
//   run (install.update-finish-rollback-1988.test.mjs).
// - "Nothing touched" is: no change to the stack, no apply run, no backup.sh
//   or restore.sh run, and every file in the folder as it was (an empty folder
//   the run made for its own record is not counted).
// - A `backed-up` record resumed from G's rows is written `committed`, then the
//   run is an ordinary update: `started` before its own `up`, so a gate failure
//   after the `up` restores data from the record's backup, and a failure before
//   the `up` does not (design reviewer's clarification, note 1988 decisions).
// - A record with no `pid=` line is what the build's predecessor wrote, so the
//   stopped folder's own record is a dead one; tests that need another state
//   of the process write `pid=` and `pid-start=` themselves.
// - A `started` or `committed` record whose live ORBIT_IMAGE is the record's
//   from-image or a third image, and that is not stale, gets G's second refusal.
// - The missing-backup refusal's wording is the builder's: checked for the
//   file's path, exit 1 and that nothing was touched.

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, processWatchdog } from "./process-budget.mjs";
import { until } from "./test-wait.mjs";
import {
  baseEnvironment,
  installScript,
  makeFakeBin,
  readOptional,
  releaseManifestPath,
  runInstallOnTerminal,
  runInstallSignalled,
  repositoryRoot,
  runInstall,
  scratchDir,
  stagingLeftovers,
  treeSnapshot,
  terminalFailure,
} from "./install-test-support.mjs";
import { runOwner } from "./repair-owner-fixtures.mjs";
import { privShims } from "./repair-priv-shims.mjs";
import { runRepair } from "./repair-test-harness.mjs";
import { NEW_BUILD_STOPPED, NOT_READY, FROM, TO, REPAIR_LINE, WAITING_LINE, envImage, installed, leftoverRecords, recordWrites, restoreRuns, update, updateEnv } from "./install-update-1987-fixture.mjs";
import {
  DOES_NOT_MATCH,
  NEW_IMAGE,
  OLD_IMAGE,
  RESUME_LINE,
  ROLLBACK_INTERRUPTED,
  RUNNING_LINE,
  STAMP,
  STOPPED_WRITING,
  addRecord,
  backupRuns,
  buildInterruptedTemplate,
  changesMade,
  datedFolders,
  deadPid,
  expectRefusedFolder,
  filesOnly,
  folderState,
  liveProcess,
  orbitLines,
  planFields,
  processStart,
  readRecord,
  recordText,
  recoveryCommands,
  refusalLine,
  restoreCalls,
  setLiveImage,
  stagingFolder,
  stateBeforeUpdate,
  stderrOrbit,
  stoppedFolder,
  stoppedRecords,
  updateDetached,
  updateKilledAt,
  updateRecords,
  writeRecord,
} from "./install-update-1988-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

beforeAll(buildInterruptedTemplate);

const STRANGER = `${OLD_IMAGE.slice(0, OLD_IMAGE.indexOf("@"))}@sha256:${"9".repeat(64)}`;
const deployLock = readFileSync(join(repositoryRoot, "src", "lib", "deploy-lock.ts"), "utf8");
const LOCK_NAME = /export const DEPLOY_LOCK_FILE_NAME = "([^"]+)";/u.exec(deployLock)?.[1];
const STALE_SECONDS =
  (/export const DEPLOY_LOCK_STALE_MS = ([\d\s*]+);/u.exec(deployLock)?.[1] ?? "0")
    .split("*")
    .reduce((product, factor) => product * Number(factor.trim()), 1) / 1000;

const dated = (dir) => join(dir, "orbit-install-backups");
/** A folder where nothing was committed: the installed v1.1.0, with a record the killed run could have left in its backup. */
function uncommittedFolder(state, { files = false } = {}) {
  const dir = installed();
  mkdirSync(join(dir, "backups"), { recursive: true });
  const backup = join(dir, "backups", "orbit-20261127-101500.tar");
  writeFileSync(backup, "fake Orbit backup bundle\n", { mode: 0o600 });
  const fields = { "from-image": OLD_IMAGE, "to-image": NEW_IMAGE, ...(state === "backing-up" ? {} : { backup }), state };
  const recordPath = addRecord(dir, STAMP, fields);
  if (files) mkdirSync(join(dir, "orbit-install-backups", STAMP, "files"));
  return { dir, recordPath, backup };
}
/** Dated folders left in the folder: a refused or resuming run removes the one it made for its own record. */
const heldDated = (dir) => datedFolders(dir);
const exactBackupRuns = (result) => backupRuns(result).filter((line) => line.trim() === "backup.sh");
const terminalOf = (result) => terminalFailure(result.stdout) ?? "";
const updateWith = (dir, args, extra = {}) => runInstall(dir, updateEnv(extra), ["--plain", "--update", ...args]);

/** A refusal that touched nothing: exit 1, the record where and as it was, the folder as it was, nothing run. */
function expectUntouched(result, folder, { before, recordBefore, refused }) {
  expect(result.status).toBe(1);
  expect(changesMade(result)).toEqual([]);
  // #2021: a refusal for a reason writes its marker beside the record, and nothing else changes.
  if (refused) {
    expectRefusedFolder(folder.dir, refused.records ?? [folder.recordPath], refused.code, before);
    expect(stderrOrbit(result)).toContain(refusalLine(refused.code));
  } else expect(filesOnly(folder.dir)).toEqual(before);
  expect(recordText(folder)).toBe(recordBefore);
  expect(stoppedRecords(folder.dir)).toEqual([]);
  // The run's own record and dated folder are gone again: no folder that was not there before.
  const had = new Set(Object.keys(before).map((name) => name.split("/")[1]).filter(Boolean));
  expect(datedFolders(folder.dir).filter((name) => !had.has(name)), "a dated folder the refused run made").toEqual([]);
}

// --- each record state x a re-run --------------------------------------------------

describe("install.sh --update: a record left by an earlier run (#1988)", () => {
  it.each(["backing-up", "backed-up"])("`%s` with nothing committed: renamed update-record.stopped, named on stderr, a fresh run with a new backup", (state) => {
    const { dir, recordPath } = uncommittedFolder(state);
    const before = recordText({}, recordPath);
    const result = update(dir);
    expect(result.status, result.stderr).toBe(0);
    const stopped = stoppedRecords(dir);
    expect(stopped.map((path) => path.split("/").at(-1))).toEqual(["update-record.stopped"]);
    expect(existsSync(recordPath)).toBe(false);
    expect(readFileSync(join(dir, "orbit-install-backups", stopped[0]), "utf8")).toBe(before);
    expect(stderrOrbit(result).filter((line) => line.includes("update-record.stopped"))).toHaveLength(1);
    expect(exactBackupRuns(result)).toHaveLength(1);
    expect(planFields(result.stdout).fields.resume).toBe("no");
    expect(result.stderr).not.toContain(RESUME_LINE(TO));
    expect(envImage(dir)).toBe(NEW_IMAGE);
  });

  it.each(["committed", "started"])("`%s` and ORBIT_IMAGE equals the record's to-image: resumed, no new backup, the line and the plan line, the record and files/ gone, exit 0", (state) => {
    const folder = stoppedFolder();
    writeRecord(folder, { state });
    const recordBefore = readRecord(folder);
    expect(recordBefore["to-image"]).toBe(NEW_IMAGE);
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(exactBackupRuns(result), "no new backup").toEqual([]);
    expect(result.calls).not.toMatch(/^backup\.sh/mu);
    const said = stderrOrbit(result).filter((line) => line.includes(RESUME_LINE(TO)));
    expect(said, stderrOrbit(result).join("\n")).toHaveLength(1);
    expect(said[0]).toMatch(new RegExp(`${RESUME_LINE(TO)}.+; its backup ${folder.backup.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")} is the way back\\.$`, "u"));
    const { fields, keys } = planFields(result.stdout);
    expect(fields.resume).toBe("yes");
    expect(fields.needs).toBe("0");
    expect(keys.at(-1)).toBe("backup");
    expect(fields.backup).toBe(folder.backup);
    expect(fields.from).toBe(FROM);
    expect(fields["from-digest"]).toBe(OLD_IMAGE.slice(OLD_IMAGE.indexOf("@") + 1));
    expect(fields.to).toBe(TO);
    expect(leftoverRecords(folder.dir)).toEqual([]);
    expect(existsSync(folder.filesDir)).toBe(false);
    expect(existsSync(folder.recordPath)).toBe(false);
    expect(stoppedRecords(folder.dir)).toEqual([]);
    // The resumed run works in the record's own dated folder; it leaves no second one holding anything.
    expect(heldDated(folder.dir).filter((name) => name !== folder.stamp)).toEqual([]);
    expect(envImage(folder.dir)).toBe(NEW_IMAGE);
  });

  // #2034: a resumed run restores the earlier run's backup only after a yes; ORBIT_FINISH_ROLLBACK=yes is that yes here.
  it("a resumed `started` record whose new build is not healthy rolls back from the record's backup and files/ (with ORBIT_FINISH_ROLLBACK=yes, #2034): the recorded backup restored, the previous files back", () => {
    const folder = stoppedFolder();
    const result = update(folder.dir, { ...NEW_BUILD_STOPPED, ORBIT_FINISH_ROLLBACK: "yes" });
    expect(result.status).toBe(1);
    expect(exactBackupRuns(result), "no new backup").toEqual([]);
    expect(stderrOrbit(result).some((line) => line.includes(RESUME_LINE(TO)))).toBe(true);
    const runs = restoreRuns(result);
    expect(runs).toHaveLength(1);
    expect(runs[0].argv).toEqual(["--yes", folder.backup]);
    expect(result.stdout).toContain(`update rollback result=complete files=restored containers=previous data=restored backup=${folder.backup}`);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    expect(folderState(folder.dir)).toEqual(stateBeforeUpdate());
    expect(leftoverRecords(folder.dir)).toEqual([]);
  });

  it("`--update --plan` on a resumable record prints resume=yes, names the backup, needs=0, and changes nothing", () => {
    const folder = stoppedFolder();
    const before = filesOnly(folder.dir);
    const recordBefore = recordText(folder);
    const result = updateWith(folder.dir, ["--plan"]);
    expect(result.status, result.stderr).toBe(0);
    const { fields } = planFields(result.stdout);
    expect(fields.resume).toBe("yes");
    expect(fields.needs).toBe("0");
    expect(fields.backup).toBe(folder.backup);
    expect(changesMade(result)).toEqual([]);
    expect(filesOnly(folder.dir)).toEqual(before);
    expect(recordText(folder)).toBe(recordBefore);
  });

  it("the record's backup file is gone: stops before touching anything, names the file, never resumes without a recovery point", () => {
    const folder = stoppedFolder();
    rmSync(folder.backup);
    const before = filesOnly(folder.dir);
    const recordBefore = recordText(folder);
    const result = update(folder.dir);
    expectUntouched(result, folder, { before, recordBefore });
    expect(result.stderr).toContain(folder.backup);
    expect(stderrOrbit(result).some((line) => line.includes(RESUME_LINE(TO)))).toBe(false);
    expect(terminalOf(result)).toMatch(/ state=failed /u);
  });

  it.each([
    ["the live ORBIT_IMAGE is the record's from-image", OLD_IMAGE],
    ["the live ORBIT_IMAGE is a third image the record does not name", STRANGER],
  ])("`started`, not stale, but %s: G's second refusal, nothing touched, no rollback", (_label, image) => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "started" });
    setLiveImage(folder.dir, image, image === STRANGER ? { ORBIT_PREVIOUS_IMAGE: OLD_IMAGE } : {});
    const before = filesOnly(folder.dir);
    const recordBefore = recordText(folder);
    const result = update(folder.dir);
    expectUntouched(result, folder, { before, recordBefore, refused: { code: "live-image" } });
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${REPAIR_LINE}`]);
    expect(terminalOf(result)).toMatch(/ action=repair .*recovery=command$/u);
  });

  it.each(["committed", "started"])("a stale `%s` record (from-image is neither ORBIT_IMAGE nor ORBIT_PREVIOUS_IMAGE): renamed aside and named, a fresh run with a new backup, its files/ kept", (state) => {
    const { dir, recordPath, backup } = uncommittedFolder(state);
    writeRecord({}, { "from-image": STRANGER }, recordPath);
    const filesDir = join(dated(dir), STAMP, "files");
    mkdirSync(filesDir);
    writeFileSync(join(filesDir, ".env-orbit"), `ORBIT_IMAGE=${STRANGER}\n`, { mode: 0o600 });
    const before = recordText({}, recordPath);
    const result = update(dir);
    expect(result.status, result.stderr).toBe(0);
    const stopped = stoppedRecords(dir);
    expect(stopped.map((path) => path.split("/").at(-1))).toEqual(["update-record.stopped"]);
    expect(readFileSync(join(dated(dir), stopped[0]), "utf8")).toBe(before);
    expect(stderrOrbit(result).filter((line) => line.includes("update-record.stopped"))).toHaveLength(1);
    expect(exactBackupRuns(result)).toHaveLength(1);
    expect(readFileSync(join(filesDir, ".env-orbit"), "utf8"), "a stopped record keeps its files/ (ruling H)").toBe(`ORBIT_IMAGE=${STRANGER}\n`);
    expect(existsSync(backup)).toBe(true);
    expect(stderrOrbit(result).some((line) => line.includes(RESUME_LINE(TO)))).toBe(false);
  });
});

// --- a rolling-back record -------------------------------------------------------------

describe("install.sh --update: a `rolling-back` record with a restore under way (#1988, as ruling S amends it)", () => {
  // Ruling S: the refusal is kept only while a restore is under way (the marker or the journal); every other dead
  // `rolling-back` record is finished by the run (install.update-finish-rollback-1988.test.mjs). It was a refusal at
  // every step, with #1987's command for the recorded step.
  const BODY =
    "Orbit installer: The last update's rollback was interrupted. Keep Orbit stopped and run bash scripts/restore.sh --recover (or bash scripts/restore.sh --finish if Orbit is running the restored data), then run the update again.";
  const VOLUME = "orbit_orbit-db-data";
  const recoverMarker = (dir) => writeFileSync(join(dir, ".orbit-restore-pending"), "restore in progress\n");
  const journal = (backups) => (dir) => {
    mkdirSync(join(dir, backups, ".orbit-restore"), { recursive: true });
    writeFileSync(join(dir, backups, ".orbit-restore", "restore.journal"), "journal\n");
  };
  it.each([
    ["the marker", recoverMarker, {}, "bash scripts/restore.sh --recover"],
    ["the journal", journal("backups"), {}, "bash scripts/restore.sh --recover"],
    ["the journal, the backup folder elsewhere", journal("deep/nested/backups"), { ORBIT_BACKUP_DIR: "deep/nested/backups" }, /^ORBIT_BACKUP_DIR=\S+\/deep\/nested\/backups bash scripts\/restore\.sh --recover$/u],
  ])("step=data, %s: refused before anything is touched, the body's sentence, one recovery-command, action=repair, exit 1", (_label, shape, env, command) => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "rolling-back", step: "data", reached: "started", "database-volume": VOLUME });
    shape(folder.dir);
    const before = filesOnly(folder.dir);
    const recordBefore = recordText(folder);
    const result = update(folder.dir, env);
    expectUntouched(result, folder, { before, recordBefore });
    expect(result.stderr).toContain(ROLLBACK_INTERRUPTED);
    if (env.ORBIT_BACKUP_DIR === undefined) expect(stderrOrbit(result)).toContain(BODY);
    const commands = recoveryCommands(result.stdout);
    expect(commands).toHaveLength(1);
    if (typeof command === "string") expect(commands[0]).toBe(`recovery-command: ${command}`);
    else expect(commands[0].slice("recovery-command: ".length)).toMatch(command);
    expect(terminalOf(result)).toMatch(/ action=repair .*recovery=command$/u);
    expect(readRecord(folder).state).toBe("rolling-back");
  });

  it("a `rolling-back` record with an .orbit-restore-pending marker: refused, nothing run, the marker and record left", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "rolling-back", step: "data", reached: "started", "database-volume": VOLUME });
    writeFileSync(join(folder.dir, ".orbit-restore-pending"), "restore in progress\n");
    const before = filesOnly(folder.dir);
    const recordBefore = recordText(folder);
    const result = update(folder.dir);
    expectUntouched(result, folder, { before, recordBefore });
    expect(result.stderr).toContain(ROLLBACK_INTERRUPTED);
    expect(restoreCalls(result)).toEqual([]);
    expect(existsSync(join(folder.dir, ".orbit-restore-pending"))).toBe(true);
  });
});

// --- G: a record that says `backed-up` while the new files are in place ----------------

describe("install.sh --update: a `backed-up` record, read against the folder (#1988 ruling G)", () => {
  function backedUp({ staging, keepFiles = true } = {}) {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "backed-up" });
    if (staging) stagingFolder(folder, { ...staging, original: staging.original && !keepFiles });
    return folder;
  }
  /** The record states written by a run, in order, from the move log. */
  const writtenStates = (result) => recordWrites(result.mvLog).map((fields) => fields.state);
  /** A resumed run that failed after its own `up`: `started` was written, then the recorded backup was restored. `env` is what the run was given. */
  function expectRestoredFromRecord(result, folder, env) {
    // install.sh hands its readiness bound to the restore as ORBIT_RESTORE_HEALTH_SECONDS.
    const healthSeconds = updateEnv(env).ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS;
    const states = writtenStates(result);
    expect(states, states.join(",")).toContain("started");
    expect(states.indexOf("committed")).toBeLessThan(states.indexOf("started"));
    const runs = restoreRuns(result);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      argv: ["--yes", folder.backup],
      ORBIT_NONINTERACTIVE_RESTORE: "true",
      ORBIT_BACKUP_DIR: join(folder.dir, "backups"),
      ORBIT_RESTORE_HEALTH_SECONDS: healthSeconds,
    });
    expect(result.stdout).toContain(`update rollback result=complete files=restored containers=previous data=restored backup=${folder.backup}`);
  }

  it("marker written, rollback/original in staging, no files/: the move to files/, the record written `committed`, the staging folder removed, no backup, the resume line, exit 0, the record and files/ gone", () => {
    const folder = backedUp({ staging: { marker: true, original: true }, keepFiles: false });
    expect(existsSync(folder.filesDir)).toBe(false);
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(exactBackupRuns(result)).toEqual([]);
    expect(stderrOrbit(result).filter((line) => line.includes(RESUME_LINE(TO)))).toHaveLength(1);
    expect(planFields(result.stdout).fields.resume).toBe("yes");
    expect(stagingLeftovers(folder.dir)).toEqual([]);
    const states = writtenStates(result);
    // The run's own record (ruling I) may be written first; the resumed record is written `committed`, before any `started`.
    expect(states, states.join(",")).toContain("committed");
    if (states.includes("started")) expect(states.indexOf("committed")).toBeLessThan(states.indexOf("started"));
    expect(leftoverRecords(folder.dir)).toEqual([]);
    expect(existsSync(folder.filesDir)).toBe(false);
    expect(heldDated(folder.dir).filter((name) => name !== folder.stamp)).toEqual([]);
    expect(existsSync(join(folder.dir, LOCK_NAME))).toBe(false);
  });

  it("the same, with the new build unhealthy after the `up` (and ORBIT_FINISH_ROLLBACK=yes, #2034): `started` was written before the `up`, and the rollback restores the data from the record's backup", () => {
    const folder = backedUp({ staging: { marker: true, original: true }, keepFiles: false });
    const env = { ...NEW_BUILD_STOPPED, ORBIT_FINISH_ROLLBACK: "yes" };
    const result = update(folder.dir, env);
    expect(result.status).toBe(1);
    expectRestoredFromRecord(result, folder, env);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    expect(folderState(folder.dir)).toEqual(stateBeforeUpdate());
    expect(exactBackupRuns(result)).toEqual([]);
  });

  it("files/ there and the record `backed-up`: resumed from the second step on (written `committed`, no backup, the line, exit 0)", () => {
    const folder = backedUp();
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(exactBackupRuns(result)).toEqual([]);
    expect(stderrOrbit(result).filter((line) => line.includes(RESUME_LINE(TO)))).toHaveLength(1);
    expect(writtenStates(result)).toContain("committed");
    expect(leftoverRecords(folder.dir)).toEqual([]);
  });

  it("files/ there, `backed-up`, the new build unhealthy after the `up` (with ORBIT_FINISH_ROLLBACK=yes, #2034): rolled back from files/, data restored from the record's backup", () => {
    const folder = backedUp();
    const env = { ...NEW_BUILD_STOPPED, ORBIT_FINISH_ROLLBACK: "yes" };
    const result = update(folder.dir, env);
    expect(result.status).toBe(1);
    expectRestoredFromRecord(result, folder, env);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    expect(folderState(folder.dir)).toEqual(stateBeforeUpdate());
  });

  it("files/ there, `backed-up`, the run failing before its own `up` (invalid Compose configuration): rolled back from files/ with no restore.sh, data=unchanged", () => {
    const folder = backedUp();
    const result = update(folder.dir, { FAKE_COMPOSE_CONFIG_FAIL: "1" });
    expect(result.status).toBe(1);
    expect(restoreCalls(result)).toEqual([]);
    expect(restoreRuns(result)).toEqual([]);
    expect(result.stdout).toContain(`update rollback result=complete files=restored containers=previous data=unchanged backup=${folder.backup}`);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    expect(folderState(folder.dir)).toEqual(stateBeforeUpdate());
  });

  it("files/ there and a marked staging folder with no rollback/original: resumed, the staging folder removed", () => {
    const folder = backedUp({ staging: { marker: true, original: false } });
    expect(stagingLeftovers(folder.dir)).toHaveLength(1);
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(stagingLeftovers(folder.dir)).toEqual([]);
    expect(exactBackupRuns(result)).toEqual([]);
  });

  it.each(["committed", "started"])("a `%s` record with a marked staging folder that holds no rollback/original: the folder is removed before the apply run, which would refuse it", (state) => {
    const folder = stoppedFolder();
    writeRecord(folder, { state });
    stagingFolder(folder, { marker: true, original: false });
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(stagingLeftovers(folder.dir)).toEqual([]);
    expect(exactBackupRuns(result)).toEqual([]);
  });

  it("a staging folder with no committed marker: the first refusal, the record still `backed-up` and not renamed, no backup, no engine run, nothing changed", () => {
    const folder = backedUp({ staging: { marker: false, original: true }, keepFiles: false });
    const before = filesOnly(folder.dir);
    const recordBefore = recordText(folder);
    const result = update(folder.dir);
    expectUntouched(result, folder, { before, recordBefore });
    expect(stderrOrbit(result)).toContain(STOPPED_WRITING);
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${REPAIR_LINE}`]);
    expect(terminalOf(result)).toMatch(/ action=repair .*recovery=command$/u);
    expect(readRecord(folder).state).toBe("backed-up");
    expect(exactBackupRuns(result)).toEqual([]);
  });

  it("files/.env-orbit names another image than from-image: the second refusal, nothing changed", () => {
    const folder = backedUp();
    setLiveImage(folder.filesDir, STRANGER);
    const before = filesOnly(folder.dir);
    const recordBefore = recordText(folder);
    const result = update(folder.dir);
    expectUntouched(result, folder, { before, recordBefore, refused: { code: "files-copy" } });
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${REPAIR_LINE}`]);
  });

  it("anything else (a marked staging folder with rollback/original and files/ both): the second refusal, nothing touched", () => {
    const folder = backedUp();
    const staging = stagingFolder(folder, { marker: true, original: false });
    mkdirSync(join(staging, "rollback", "original"), { recursive: true });
    const before = filesOnly(folder.dir);
    const recordBefore = recordText(folder);
    const result = update(folder.dir);
    expectUntouched(result, folder, { before, recordBefore, refused: { code: "staging-folder" } });
  });

  it("files/ there but the live ORBIT_IMAGE is not the record's to-image: the second refusal (the last row), nothing touched", () => {
    const folder = backedUp();
    setLiveImage(folder.dir, OLD_IMAGE);
    const before = filesOnly(folder.dir);
    const recordBefore = recordText(folder);
    const result = update(folder.dir);
    expectUntouched(result, folder, { before, recordBefore, refused: { code: "live-image" } });
  });

  it("a lock left by a killed engine: the waiting line once, then the move, the removal and the resume", async () => {
    const folder = backedUp({ staging: { marker: true, original: true }, keepFiles: false });
    const lock = join(folder.dir, LOCK_NAME);
    // A fresh lock: the installer sees a live one and says so. The test ages it past stale only once that line has
    // appeared, so the order never depends on how long the run took to get there.
    writeFileSync(lock, "4242:00000000-0000-4000-8000-000000000000\n", { mode: 0o600 });
    const logDir = scratchDir("log-lock-1988");
    const mvLog = join(scratchDir("mvlog-1988"), "mv.jsonl");
    const child = spawn("bash", [installScript, "--plain", "--update"], {
      cwd: folder.dir,
      env: { ...baseEnvironment(makeFakeBin(), logDir), ...updateEnv({ FAKE_MV_LOG: mvLog }) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let aged = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (!aged && stderr.includes(WAITING_LINE)) {
        aged = true;
        // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
        const past = new Date(Date.now() - (STALE_SECONDS + 5) * 1000);
        utimesSync(lock, past, past);
      }
    });
    const status = await new Promise((resolve, reject) => {
      const watchdog = processWatchdog({
        label: "an update waiting on a live lock",
        kill: () => child.kill("SIGKILL"),
        idleMs: PROCESS_TEST_TIMEOUT_MS * 2,
        ceilingMs: PROCESS_TEST_TIMEOUT_MS * 2,
      });
      child.on("close", (code) => {
        watchdog.stop();
        if (watchdog.reason) return reject(watchdog.error({ stdout, stderr }));
        resolve(code);
      });
    });
    const result = { status, stdout, stderr, logDir, mvLog, calls: readOptional(join(logDir, "calls.log")) };
    expect(result.status, result.stderr).toBe(0);
    expect(stderrOrbit(result).filter((line) => line === WAITING_LINE)).toHaveLength(1);
    expect(stderrOrbit(result).filter((line) => line.includes(RESUME_LINE(TO)))).toHaveLength(1);
    expect(stagingLeftovers(folder.dir)).toEqual([]);
    expect(exactBackupRuns(result)).toEqual([]);
    expect(existsSync(lock)).toBe(false);
  });
});

// --- I: telling a running update from a dead one ---------------------------------------

describe("install.sh --update: a running update is not a stopped one (#1988 ruling I)", () => {
  const liveRecord = (folder, { pid, start, state }) => {
    writeRecord(folder, { state, pid: String(pid), "pid-start": start });
    if (state === "rolling-back") writeRecord(folder, { step: "data", reached: "started" });
  };
  /** The run stops before touching anything, names the process, removes its own record, ends retry; the earlier record is as it was. */
  function expectRunningStop(result, folder, { pid, before, recordBefore }) {
    expect(result.status).toBe(1);
    expect(stderrOrbit(result)).toContain(RUNNING_LINE(pid));
    expect(terminalOf(result)).toMatch(/ action=retry( |$)/u);
    expect(changesMade(result)).toEqual([]);
    expect(recordText(folder)).toBe(recordBefore);
    expect(updateRecords(folder.dir)).toEqual([`${folder.stamp}/update-record`]);
    expect(stoppedRecords(folder.dir)).toEqual([]);
    expect(filesOnly(folder.dir)).toEqual(before);
    expect(exactBackupRuns(result)).toEqual([]);
  }

  it.each(["backing-up", "committed", "started", "rolling-back"])("a `%s` record whose pid is a running process with the same start time: the running line, the record unchanged and not renamed, this run's own record gone, no backup, no engine run", (state) => {
    const folder = stoppedFolder();
    const owner = liveProcess();
    liveRecord(folder, { ...owner, state });
    const before = filesOnly(folder.dir);
    const recordBefore = recordText(folder);
    const result = update(folder.dir);
    expectRunningStop(result, folder, { pid: owner.pid, before, recordBefore });
  });

  it("a live `rolling-back` record gets the running line, not the interrupted-rollback line", () => {
    const folder = stoppedFolder();
    const owner = liveProcess();
    liveRecord(folder, { ...owner, state: "rolling-back" });
    const result = update(folder.dir);
    expect(stderrOrbit(result)).toContain(RUNNING_LINE(owner.pid));
    expect(result.stderr).not.toContain(ROLLBACK_INTERRUPTED);
    expect(recoveryCommands(result.stdout)).toEqual([]);
  });

  it("a pid-start that cannot be read (empty) on a running process: live", () => {
    const folder = stoppedFolder();
    const owner = liveProcess();
    liveRecord(folder, { pid: owner.pid, start: "", state: "started" });
    const before = filesOnly(folder.dir);
    const recordBefore = recordText(folder);
    const result = update(folder.dir);
    expectRunningStop(result, folder, { pid: owner.pid, before, recordBefore });
  });

  it("the same pid with another start time: dead, handled by its state (a `started` record is resumed)", () => {
    const folder = stoppedFolder();
    const owner = liveProcess();
    liveRecord(folder, { pid: owner.pid, start: String(Number(owner.start) + 1000), state: "started" });
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(stderrOrbit(result).some((line) => line.includes(RESUME_LINE(TO)))).toBe(true);
    expect(result.stderr).not.toContain("another update is running");
  });

  it("no such process: dead, handled by its state (a `rolling-back` record is finished: with no terminal, ruling S's refusal)", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "rolling-back", step: "files", reached: "started", "database-volume": "orbit_orbit-db-data", pid: String(deadPid()), "pid-start": "12345" });
    const result = updateDetached(folder.dir);
    expect(result.status).toBe(1);
    expect(stderrOrbit(result).some((line) => line.startsWith(`Orbit installer: an earlier update in this folder, to ${TO}, failed, and putting the previous version back was interrupted.`)), result.stderr).toBe(true);
    expect(result.stderr).not.toContain("another update is running");
  });

  it("a record with no pid= line is dead (written before this slice): a `committed` record is resumed", () => {
    const folder = stoppedFolder();
    // Ruling I: the built run writes pid= on every record, so a record from before it is made by taking the lines out.
    writeRecord(folder, { state: "committed", pid: null, "pid-start": null });
    expect(readRecord(folder).pid).toBeUndefined();
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(stderrOrbit(result).some((line) => line.includes(RESUME_LINE(TO)))).toBe(true);
  });

  it("two records each naming a live process: the run stops, both records unchanged", () => {
    const folder = stoppedFolder();
    const first = liveProcess();
    const second = liveProcess();
    liveRecord(folder, { ...first, state: "started" });
    const otherPath = addRecord(folder.dir, "20261126T090000Z", { "from-image": OLD_IMAGE, "to-image": NEW_IMAGE, backup: folder.backup, state: "started", pid: second.pid, "pid-start": second.start });
    const otherBefore = readFileSync(otherPath, "utf8");
    const recordBefore = recordText(folder);
    const result = update(folder.dir);
    expect(result.status).toBe(1);
    expect(stderrOrbit(result).filter((line) => line === RUNNING_LINE(first.pid) || line === RUNNING_LINE(second.pid))).toHaveLength(1);
    expect(changesMade(result)).toEqual([]);
    expect(recordText(folder)).toBe(recordBefore);
    expect(readFileSync(otherPath, "utf8")).toBe(otherBefore);
    expect(stoppedRecords(folder.dir)).toEqual([]);
  });

  it("more than one dead record in committed, started or rolling-back: G's second refusal, nothing chosen between them", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "started" });
    const otherPath = addRecord(folder.dir, "20261126T090000Z", { "from-image": OLD_IMAGE, "to-image": NEW_IMAGE, backup: folder.backup, state: "rolling-back", step: "files", reached: "started" });
    const otherBefore = readFileSync(otherPath, "utf8");
    const before = filesOnly(folder.dir);
    const recordBefore = recordText(folder);
    const result = update(folder.dir);
    expect(result.status).toBe(1);
    expect(stderrOrbit(result)).toContain(refusalLine("records-several"));
    expect(changesMade(result)).toEqual([]);
    expect(readFileSync(otherPath, "utf8")).toBe(otherBefore);
    expect(recordText(folder)).toBe(recordBefore);
    expectRefusedFolder(folder.dir, [folder.recordPath, otherPath], "records-several", before);
    expect(stoppedRecords(folder.dir)).toEqual([]);
  });

  it("every record the installer writes carries pid= (its own pid) and pid-start= (field 22 of /proc/<pid>/stat)", async () => {
    const dir = installed();
    const stateDir = scratchDir("state-writes-1988");
    const logDir = scratchDir("log-writes-1988");
    const child = spawn("bash", [installScript, "--plain", "--update"], {
      cwd: dir,
      env: { ...baseEnvironment(makeFakeBin(), logDir), ...updateEnv({ FAKE_STATE_DIR: stateDir, FAKE_BACKUP_DELAY_MS: "20000" }) },
      stdio: "ignore",
    });
    const closed = new Promise((resolve) => child.once("close", (code) => resolve(`the update ended first (${code})`)));
    try {
      await until("the update to reach its backup", () => existsSync(join(stateDir, "hung-backup")), { unless: closed });
      expect(existsSync(join(stateDir, "hung-backup")), "the update reached its backup").toBe(true);
      const records = updateRecords(dir);
      expect(records).toHaveLength(1);
      const fields = readRecord({}, join(dir, "orbit-install-backups", records[0]));
      expect(fields.state).toBe("backing-up");
      expect(fields.pid).toBe(String(child.pid));
      expect(fields["pid-start"]).toBe(processStart(child.pid));
    } finally {
      child.kill("SIGKILL");
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
      const hung = Number(readOptional(join(stateDir, "hung-backup")));
      if (hung > 0) {
        try {
          process.kill(hung, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });

  it("two updates in one folder: the second stops while the first is in its backup, and the first finishes untouched", async () => {
    const dir = installed();
    const stateDir = scratchDir("state-first-1988");
    const logDir = scratchDir("log-first-1988");
    let firstOut = "";
    const first = spawn("bash", [installScript, "--plain", "--update"], {
      cwd: dir,
      env: { ...baseEnvironment(makeFakeBin(), logDir), ...updateEnv({ FAKE_STATE_DIR: stateDir, FAKE_BACKUP_DELAY_MS: "15000" }) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    first.stdout.on("data", (chunk) => (firstOut += chunk));
    first.stderr.on("data", (chunk) => (firstOut += chunk));
    const finished = new Promise((resolve) => first.on("close", resolve));
    try {
      await until("the first update to reach its backup", () => existsSync(join(stateDir, "hung-backup")), { unless: finished.then((code) => `the first update ended first (${code})`) });
      expect(existsSync(join(stateDir, "hung-backup")), "the first update reached its backup").toBe(true);
      const second = update(dir);
      expect(second.status).toBe(1);
      expect(stderrOrbit(second)).toContain(RUNNING_LINE(first.pid));
      expect(terminalOf(second)).toMatch(/ action=retry( |$)/u);
      expect(changesMade(second)).toEqual([]);
      expect(updateRecords(dir)).toHaveLength(1);
      expect(stoppedRecords(dir)).toEqual([]);
      expect(readRecord({}, join(dir, "orbit-install-backups", updateRecords(dir)[0])).state).toBe("backing-up");
      expect(await finished, firstOut).toBe(0);
      expect(leftoverRecords(dir)).toEqual([]);
    } finally {
      first.kill("SIGKILL");
    }
  });
});

// --- H: the files/ copies of stopped records -----------------------------------------------

describe("install.sh --update: stopped records and their files/ are offered with the other old undo copies (#1988 ruling H)", () => {
  const SIZE = /\b\d+(?:[.,]\d+)?\s?(?:B|bytes?|K|KB|KiB|M|MB|MiB)\b/u;
  const ENV_COPY = ["APP_URL=https://orbit.example.test", `ORBIT_IMAGE=${OLD_IMAGE}`, ""].join("\n");
  const RECORD = `from-image=${OLD_IMAGE}\nto-image=${NEW_IMAGE}\nstate=started\n`;
  const FOLDERS = {
    "20250102T030405Z": "the record only",
    "20250203T040506Z": "the record with files/",
    "20250304T050607Z": "the record with files/ and update-added/",
  };
  const ISO = { "20250102T030405Z": "2025-01-02", "20250203T040506Z": "2025-02-03", "20250304T050607Z": "2025-03-04" };
  const root = (dir) => join(dir, "orbit-install-backups");

  function plant(dir, { link = false } = {}) {
    const stopped = (name) => {
      mkdirSync(join(root(dir), name), { recursive: true, mode: 0o700 });
      writeFileSync(join(root(dir), name, "update-record.stopped"), RECORD, { mode: 0o600 });
    };
    stopped("20250102T030405Z");
    stopped("20250203T040506Z");
    mkdirSync(join(root(dir), "20250203T040506Z", "files", ".orbit-secrets"), { recursive: true });
    writeFileSync(join(root(dir), "20250203T040506Z", "files", ".env-orbit"), ENV_COPY, { mode: 0o600 });
    writeFileSync(join(root(dir), "20250203T040506Z", "files", ".orbit-secrets", "session-secret"), "x".repeat(64), { mode: 0o600 });
    stopped("20250304T050607Z");
    mkdirSync(join(root(dir), "20250304T050607Z", "files"), { recursive: true });
    mkdirSync(join(root(dir), "20250304T050607Z", "update-added", "scripts"), { recursive: true });
    writeFileSync(join(root(dir), "20250304T050607Z", "files", ".env-orbit"), ENV_COPY, { mode: 0o600 });
    writeFileSync(join(root(dir), "20250304T050607Z", "update-added", "scripts", "added.sh"), "echo added\n");
    if (link) symlinkSync(join(dir, ".env-orbit"), join(root(dir), "20250304T050607Z", "files", "link"));
    // The date a folder is listed with is its own time, as in the #1834 suite.
    for (const name of Object.keys(FOLDERS)) {
      const [, y, mo, d, h, mi, sec] = name.match(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/u);
      const when = new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +sec));
      utimesSync(join(root(dir), name, "update-record.stopped"), when, when);
      utimesSync(join(root(dir), name), when, when);
    }
    return dir;
  }
  const lines = (text) => text.replaceAll("\r", "").split("\n");
  const mentioning = (text, name) => lines(text).filter((line) => line.includes(`orbit-install-backups/${name}`));
  const notRemoved = (text, name) => mentioning(text, name).some((line) => /not removed/iu.test(line));
  const removed = (text, name) => mentioning(text, name).some((line) => /removed/iu.test(line) && !/not removed/iu.test(line));
  const run = (dir, args = []) => updateWith(dir, args);

  it("a healthy update lists each stopped folder with its path, date and size, and removes nothing unasked", () => {
    const dir = plant(installed());
    const result = run(dir);
    expect(result.status, result.stderr).toBe(0);
    for (const name of Object.keys(FOLDERS)) {
      const listed = mentioning(result.stderr, name);
      expect(listed.some((line) => line.includes(ISO[name]) && SIZE.test(line) && !/not removed/iu.test(line)), `${name} (${FOLDERS[name]}) is listed: ${listed.join(" | ")}`).toBe(true);
      expect(existsSync(join(root(dir), name, "update-record.stopped"))).toBe(true);
    }
    expect(existsSync(join(root(dir), "20250304T050607Z", "files", ".env-orbit"))).toBe(true);
  });

  it("--remove-old-undo-copies removes them, files/ and update-added/ with the record", () => {
    const dir = plant(installed());
    const result = run(dir, ["--remove-old-undo-copies"]);
    expect(result.status, result.stderr).toBe(0);
    for (const name of Object.keys(FOLDERS)) {
      expect(existsSync(join(root(dir), name)), `${name} removed`).toBe(false);
      expect(removed(result.stderr, name), `${name} reported removed`).toBe(true);
    }
  });

  it("the size shown counts what is inside files/ and update-added/", () => {
    const dir = plant(installed());
    writeFileSync(join(root(dir), "20250304T050607Z", "files", "big.bin"), Buffer.alloc(3 * 1024 * 1024));
    const result = run(dir);
    const listed = mentioning(result.stderr, "20250304T050607Z").filter((line) => !/not removed/iu.test(line));
    expect(listed.some((line) => /\b[3-4](?:[.,]\d+)?\s?(?:M|MB|MiB)\b/u.test(line)), listed.join(" | ")).toBe(true);
  });

  it("a link anywhere inside files/ puts the folder on the `not removed` line, and it stays even with --remove-old-undo-copies", () => {
    const dir = plant(installed(), { link: true });
    const result = run(dir, ["--remove-old-undo-copies"]);
    expect(result.status, result.stderr).toBe(0);
    expect(notRemoved(result.stderr, "20250304T050607Z")).toBe(true);
    expect(existsSync(join(root(dir), "20250304T050607Z", "update-record.stopped"))).toBe(true);
    expect(existsSync(join(root(dir), "20250102T030405Z"))).toBe(false);
  });

  it("a stopped folder is never removed by the update that renames its record: a stale record's files/ survives the update", () => {
    const { dir } = uncommittedFolder("started");
    const staleFiles = join(root(dir), STAMP, "files");
    mkdirSync(staleFiles);
    writeFileSync(join(staleFiles, ".env-orbit"), `ORBIT_IMAGE=${STRANGER}\n`);
    writeRecord({}, { "from-image": STRANGER }, join(root(dir), STAMP, "update-record"));
    const result = run(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(staleFiles, ".env-orbit"))).toBe(true);
    // Listed, not removed, on the next healthy update's list.
    expect(mentioning(result.stderr, STAMP).length).toBeGreaterThan(0);
  });

  it("an update that does not remove them leaves the secrets copy in place (a person says yes, or the setting does)", () => {
    const dir = plant(installed());
    const before = readFileSync(join(root(dir), "20250203T040506Z", "files", ".orbit-secrets", "session-secret"), "utf8");
    chmodSync(join(root(dir), "20250203T040506Z", "files", ".orbit-secrets", "session-secret"), 0o600);
    const result = run(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(root(dir), "20250203T040506Z", "files", ".orbit-secrets", "session-secret"), "utf8")).toBe(before);
    expect(readdirSync(root(dir))).toEqual(expect.arrayContaining(Object.keys(FOLDERS)));
  });
});

// --- a resumed update that is itself killed (#1988, ruling L) ----------------------

/** A resumed run killed (SIGKILL, so no trap runs) when the fake writes `marker`. */
async function killResumed(folder, marker, env = {}) {
  const run = await runInstallSignalled(
    folder.dir,
    updateEnv({
      FAKE_STATE_DIR: scratchDir(`state-1988-${marker}`),
      ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60",
      ...env,
    }),
    { signal: "SIGKILL", marker, args: ["--plain", "--update"] },
  );
  expect(run.signalSent, `the resumed run was killed at ${marker}`).toBe(true);
}
const HANG_NEW_APP = { FAKE_HANG_PROBE_FOR_IMAGE: JSON.stringify({ [NEW_IMAGE]: "orbit-app" }) };

/** Ruling L: the record never leaves its original dated folder; one record, beside its files/, with the same backup, and a dead pid. */
function expectRecordStayed(folder, state) {
  const records = updateRecords(folder.dir);
  expect(records, "exactly one record that is not .stopped, in the original dated folder").toEqual([`${folder.stamp}/update-record`]);
  expect(datedFolders(folder.dir), "no other dated folder").toEqual([folder.stamp]);
  const left = readRecord(folder);
  expect(left.state).toBe(state);
  expect(left.backup).toBe(folder.backup);
  expect(existsSync(folder.filesDir), "files/ beside the record").toBe(true);
  expect(existsSync(join(folder.filesDir, ".env-orbit"))).toBe(true);
  expect(left.pid, "the record names the killed run's pid").toMatch(/^\d+$/u);
  expect(existsSync(`/proc/${left.pid}`), "that process is gone").toBe(false);
  expect(existsSync(folder.backup), "the backup").toBe(true);
}

describe("a resumed update that is itself killed (#1988, L)", () => {
  it.each([
    ["during the gate's wait", "hung-probe", HANG_NEW_APP],
    ["after the take-over and before the plan run", "hung-engine-run", { FAKE_HANG_ENGINE_RUN: "plan" }],
    ["after the Yes, before the record is written `started` for the `up` (the third record write)", "hung-record-write", { FAKE_MV_HANG_RECORD_WRITE: "3" }],
  ])("killed %s: the record stays in its own folder with files/, and a third run resumes it, same backup and same from", async (_label, marker, env) => {
    const folder = stoppedFolder();
    await killResumed(folder, marker, env);
    expectRecordStayed(folder, "started");
    const third = update(folder.dir);
    expect(third.status, third.stderr).toBe(0);
    expect(exactBackupRuns(third), "no new backup").toEqual([]);
    expect(stderrOrbit(third).filter((line) => line.includes(RESUME_LINE(TO)))).toHaveLength(1);
    const { fields } = planFields(third.stdout);
    expect(fields.resume).toBe("yes");
    expect(fields.backup).toBe(folder.backup);
    expect(fields.from).toBe(FROM);
    // A run killed just before a rename leaves its temporary record file behind; that is not a record.
    expect(leftoverRecords(folder.dir).filter((path) => !/update-record\.[A-Za-z0-9]+$/u.test(path))).toEqual([]);
    expect(envImage(folder.dir)).toBe(NEW_IMAGE);
  });

  it.each([
    ["during the gate's wait", "hung-probe", HANG_NEW_APP],
    ["after the take-over and before the plan run", "hung-engine-run", { FAKE_HANG_ENGINE_RUN: "plan" }],
    ["after the Yes, before the record is written `started` for the `up` (the third record write)", "hung-record-write", { FAKE_MV_HANG_RECORD_WRITE: "3" }],
  ])("killed %s, then a third run whose new build is unhealthy (with ORBIT_FINISH_ROLLBACK=yes, #2034): the previous files from the original files/ are put back and the record's backup is restored", async (_label, marker, env) => {
    const folder = stoppedFolder();
    await killResumed(folder, marker, env);
    expectRecordStayed(folder, "started");
    const third = update(folder.dir, { ...NEW_BUILD_STOPPED, ORBIT_FINISH_ROLLBACK: "yes" });
    expect(third.status).toBe(1);
    expect(restoreRuns(third)).toHaveLength(1);
    expect(restoreRuns(third)[0].argv).toEqual(["--yes", folder.backup]);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    expect(folderState(folder.dir)).toEqual(stateBeforeUpdate());
  });

  // The inspect hang lands in the previous build's health gate, after the rollback's restore succeeded: the record is
  // `step=health`, so the backup is not restored again and there is no question (ruling S: "At `health`: no question,
  // no `restore.sh`, `data=restored`"). No terminal and no ORBIT_FINISH_ROLLBACK: none is needed.
  it("killed during the rollback's health gate (the killed run has ORBIT_FINISH_ROLLBACK=yes, #2034): the record stays in its own folder as `rolling-back` at step=health, and a third run, unasked, finishes putting the previous version back with no restore (ruling S)", async () => {
    const folder = stoppedFolder();
    await killResumed(folder, "hung-inspect", { ...NOT_READY, ORBIT_FINISH_ROLLBACK: "yes", FAKE_INSPECT_DELAY_MS: "60000" });
    expectRecordStayed(folder, "rolling-back");
    expect(readRecord(folder)).toMatchObject({ step: "health", reached: "started" });
    const third = updateDetached(folder.dir);
    expect(third.status).toBe(1);
    expect(third.stdout).toContain(`update rollback result=complete files=restored containers=previous data=restored backup=${folder.backup}`);
    expect(restoreRuns(third)).toEqual([]);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    expect(leftoverRecords(folder.dir)).toEqual([]);
  });

  // The resumed run's rollback is killed inside its restore (the fake leaves no marker or journal, as after --finish):
  // at step=data the backup is always restored again, after the yes (ruling S, check 2).
  it("killed during the rollback's restore (the killed run has ORBIT_FINISH_ROLLBACK=yes, #2034): the record stays as `rolling-back` at step=data, and a third run, told to, restores the record's backup once and finishes putting the previous version back (ruling S)", async () => {
    const folder = stoppedFolder();
    const killed = await updateKilledAt(folder.dir, { ...NOT_READY, ORBIT_FINISH_ROLLBACK: "yes", FAKE_STATE_DIR: scratchDir("state-1988-resume-restore"), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60", FAKE_RESTORE_DELAY_MS: "60000" }, "hung-restore");
    expect(killed.signalSent, "the resumed run was killed in its restore").toBe(true);
    expectRecordStayed(folder, "rolling-back");
    expect(readRecord(folder)).toMatchObject({ step: "data", reached: "started" });
    const third = updateDetached(folder.dir, { ORBIT_FINISH_ROLLBACK: "yes" });
    expect(third.status).toBe(1);
    expect(third.stdout).toContain(`update rollback result=complete files=restored containers=previous data=restored backup=${folder.backup}`);
    expect(restoreRuns(third).map((run) => run.argv)).toEqual([["--yes", folder.backup]]);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    expect(leftoverRecords(folder.dir)).toEqual([]);
  });
});

// --- a No at the resume review (#1988, K) -----------------------------------------

const STILL_UNFINISHED = (backup) => `Orbit installer: the update to ${TO} is still unfinished. Run the update again to carry on with it; its backup ${backup} is still the way back.`;

describe("a No at the resume review leaves the update unfinished and resumable (#1988, K)", () => {
  const cases = [
    ["`backed-up` with files/", "committed", (folder) => {
      writeRecord(folder, { state: "backed-up" });
      return treeSnapshot(folder.filesDir);
    }],
    ["`backed-up` with the marked staging folder (rollback/original, no files/)", "committed", (folder) => {
      writeRecord(folder, { state: "backed-up" });
      const held = treeSnapshot(folder.filesDir);
      stagingFolder(folder, { marker: true, original: true });
      return held;
    }],
    ["`committed`", "committed", (folder) => {
      writeRecord(folder, { state: "committed" });
      return treeSnapshot(folder.filesDir);
    }],
    ["`started`", "started", (folder) => treeSnapshot(folder.filesDir)],
  ];

  it.each(cases)("%s: the still-unfinished line last, no `changed nothing`, exit 130, nothing changed, then a second run resumes it", async (_label, after, shape) => {
    const folder = stoppedFolder();
    const filesBefore = shape(folder);
    const otherPid = readRecord(folder).pid;
    const rest = (dir) =>
      Object.fromEntries(
        Object.entries(treeSnapshot(dir)).filter(([name]) => !name.startsWith(`orbit-install-backups/${folder.stamp}/`) && !name.startsWith(".orbit-install-staging") && !name.endsWith("deploy.lock")),
      );
    const restBefore = rest(folder.dir);
    const datedBefore = datedFolders(folder.dir);

    const result = await runInstallOnTerminal(folder.dir, updateEnv(), [{ after: "Choose [yes/no]", input: "2\r" }], ["--update"]);
    const output = result.stdout.replaceAll("\r", "") + result.stderr.replaceAll("\r", "");
    expect(output).toContain("Carry on with the update?");
    expect(result.status, output).toBe(130);
    const said = orbitLines(output);
    expect(said.at(-1)).toBe(STILL_UNFINISHED(folder.backup));
    expect(output).not.toContain("the update changed nothing");
    expect(output).not.toContain("update rollback");
    expect(output).not.toMatch(/phase=rollback/u);

    const record = readRecord(folder);
    expect(record.state).toBe(after);
    expect(record.backup).toBe(folder.backup);
    expect(record.pid, "the record names this run's pid").toMatch(/^\d+$/u);
    expect(record.pid).not.toBe(otherPid);
    expect(existsSync(`/proc/${record.pid}`), "which is dead once the run ends").toBe(false);
    expect(treeSnapshot(folder.filesDir), "files/ as it was").toEqual(filesBefore);
    expect(rest(folder.dir), "the rest of the folder as it was").toEqual(restBefore);
    expect(stagingLeftovers(folder.dir)).toEqual([]);
    expect(datedFolders(folder.dir), "no dated folder of this run's own").toEqual(datedBefore);
    expect(changesMade(result)).toEqual([]);
    expect(restoreCalls(result)).toEqual([]);
    expect(backupRuns(result)).toEqual([]);

    const check = runRepair(folder.dir, ["--check"], { db: "running", app: "running" });
    expect(check.stdout).toContain("finding class=update-unfinished");

    const again = update(folder.dir);
    expect(again.status, again.stderr).toBe(0);
    expect(stderrOrbit(again).filter((line) => line.includes(RESUME_LINE(TO)))).toHaveLength(1);
    expect(planFields(again.stdout).fields.resume).toBe("yes");
    expect(exactBackupRuns(again)).toEqual([]);
  });
});

describe("a resumed run killed between its own record and the take-over (#1988, L)", () => {
  it("the earlier record is untouched, the run's own `backing-up` record is set aside by the next run, and the earlier one is resumed", async () => {
    const folder = stoppedFolder();
    const recordBefore = recordText(folder);
    await killResumed(folder, "hung-record-write", { FAKE_MV_HANG_RECORD_WRITE: "2" });
    expect(recordText(folder), "the earlier record is not yet rewritten").toBe(recordBefore);
    expect(existsSync(folder.filesDir)).toBe(true);
    const own = updateRecords(folder.dir).filter((path) => path !== `${folder.stamp}/update-record`);
    expect(own, "the run's own record").toHaveLength(1);
    expect(readRecord(folder, join(dated(folder.dir), own[0])).state).toBe("backing-up");
    const third = update(folder.dir);
    expect(third.status, third.stderr).toBe(0);
    expect(stoppedRecords(folder.dir), "the `backing-up` record set aside").toHaveLength(1);
    expect(stderrOrbit(third).filter((line) => line.includes(RESUME_LINE(TO)))).toHaveLength(1);
    expect(stderrOrbit(third).join("\n")).not.toContain(DOES_NOT_MATCH);
    expect(exactBackupRuns(third)).toEqual([]);
    expect(updateRecords(folder.dir)).toEqual([]);
  });
});

// --- ruling M: a next step for every unfinished update -----------------------------

const STOPPED_AGAIN =
  "Orbit installer: an earlier update in this folder was stopped again while it was writing its files, so this update did not start. Run Repair from this folder, which puts those files back as that update left them, then run the update again.";
const MANAGED_PATHS = [
  "docker-compose.yml", "docker-compose.mail.yml", "docker-compose.kek-rotation.yml", "docker-compose.no-document-key.yml", "docker-compose.scanner-off.yml",
  ".env-orbit.example", "config/tika-config.json", "scripts/configure.sh", "scripts/installer-ui.sh", "scripts/backup.sh", "scripts/restore.sh", "scripts/repair.sh",
  "scripts/export-recovery-bundle.sh", "scripts/import-recovery-bundle.sh", "scripts/end-maintenance.sh", "update.sh", ".env-orbit", ".orbit-secrets", ".orbit-files",
];
/** Every managed path the folder has, copied into `original`, as a real engine copy holds them (restore-transaction deletes what the copy lacks). */
function copyManaged(dir, original) {
  for (const path of MANAGED_PATHS) {
    if (!existsSync(join(dir, path))) continue;
    mkdirSync(dirname(join(original, path)), { recursive: true });
    cpSync(join(dir, path), join(original, path), { recursive: true, preserveTimestamps: true });
  }
}
/** A staging folder the way an apply run leaves it: `rollback/original` holds `content` (file name to text), `files/` is left where it is. */
function stagingHolding(folder, { marker, content }) {
  const staging = join(folder.dir, ".orbit-install-staging.abc123");
  const original = join(staging, "rollback", "original");
  mkdirSync(original, { recursive: true, mode: 0o700 });
  copyManaged(folder.dir, original);
  for (const [name, text] of Object.entries(content)) writeFileSync(join(original, name), text, { mode: 0o600 });
  writeFileSync(join(staging, "rollback", "original.whole"), "", { mode: 0o600 }); // #2010: a whole copy carries its completion sign.
  if (marker) writeFileSync(join(staging, "committed"), "");
  return staging;
}
/** The folder's own two files with a comment added: a copy that differs from the live files and is still a working configuration. */
const committedCopy = (dir) => ({
  ".env-orbit": `${readFileSync(join(dir, ".env-orbit"), "utf8")}# the files as the first run committed them\n`,
  "docker-compose.yml": `${readFileSync(join(dir, "docker-compose.yml"), "utf8")}# first run's copy\n`,
});

describe("a marked staging folder under a `committed` or `started` record is removed and the update resumed (#1988, M a)", () => {
  it.each(["committed", "started"])("%s: staging removed, files/ left, the resume line, resumed to the end (rolled back with ORBIT_FINISH_ROLLBACK=yes, #2034)", (state) => {
    const folder = stoppedFolder();
    writeRecord(folder, { state });
    const files = treeSnapshot(folder.filesDir);
    stagingHolding(folder, { marker: true, content: committedCopy(folder.dir) });
    const result = update(folder.dir, { ...NEW_BUILD_STOPPED, ORBIT_FINISH_ROLLBACK: "yes" });
    expect(stderrOrbit(result).filter((line) => line.includes(RESUME_LINE(TO)))).toHaveLength(1);
    expect(stderrOrbit(result).join("\n")).not.toContain(DOES_NOT_MATCH);
    expect(stagingLeftovers(folder.dir)).toEqual([]);
    // Unhealthy new build: the rollback puts back the previous files from files/, which only works if files/ was left whole.
    expect(result.status).toBe(1);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    expect(folderState(folder.dir)).toEqual(stateBeforeUpdate());
    expect(Object.keys(files).length).toBeGreaterThan(0);
  });

  it("a healthy run ends exit 0 with the record and files/ gone", () => {
    const folder = stoppedFolder();
    stagingHolding(folder, { marker: true, content: committedCopy(folder.dir) });
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(stagingLeftovers(folder.dir)).toEqual([]);
    expect(planFields(result.stdout).fields.resume).toBe("yes");
    expect(updateRecords(folder.dir)).toEqual([]);
  });
});

describe("an unmarked staging folder under a `committed` record: Repair is the next step (#1988, M b)", () => {
  it("install.sh prints the stopped-again line, action=repair, and changes nothing", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "committed" });
    stagingHolding(folder, { marker: false, content: committedCopy(folder.dir) });
    const before = filesOnly(folder.dir);
    const recordBefore = recordText(folder);
    const result = update(folder.dir);
    expectUntouched(result, folder, { before, recordBefore });
    expect(stderrOrbit(result)).toContain(STOPPED_AGAIN);
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${REPAIR_LINE}`]);
    expect(terminalOf(result)).toMatch(/ action=repair .*recovery=command$/u);
  });

  it("the journey: update refuses, Repair --execute puts those files back and removes the staging folder, the next update resumes", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "committed" });
    const copy = committedCopy(folder.dir);
    stagingHolding(folder, { marker: false, content: copy });
    expect(update(folder.dir).status).toBe(1);
    const recordBefore = recordText(folder);
    const repaired = runOwner(folder.dir, { shims: privShims(folder.dir, { root: false }), state: { db: "running", app: "running" }, args: ["--execute", "--safe-only"], input: "y\n" });
    expect(repaired.stdout, repaired.stderr).toContain("execute action=restore-transaction");
    expect(stagingLeftovers(folder.dir)).toEqual([]);
    expect(readFileSync(join(folder.dir, ".env-orbit"), "utf8")).toBe(copy[".env-orbit"]);
    expect(readFileSync(join(folder.dir, "docker-compose.yml"), "utf8")).toBe(copy["docker-compose.yml"]);
    expect(recordText(folder), "the record untouched").toBe(recordBefore);
    const again = update(folder.dir);
    expect(again.status, again.stderr).toBe(0);
    expect(stderrOrbit(again).filter((line) => line.includes(RESUME_LINE(TO)))).toHaveLength(1);
  });
});

// --- ruling N: a newer release since the interrupted update ----------------------

const NEWER = "v1.3.0";
function newerManifest() {
  const manifest = JSON.parse(readFileSync(releaseManifestPath, "utf8"));
  manifest.version = NEWER;
  manifest.image.digest = `sha256:${"f".repeat(64)}`;
  manifest.updateFrom = [FROM, TO];
  manifest.releases = [FROM, TO, NEWER];
  const path = join(scratchDir("manifest-1988"), "orbit-release-manifest.json");
  writeFileSync(path, JSON.stringify(manifest, null, 2));
  return path;
}

describe("a newer release since the interrupted update (#1988, N)", () => {
  it.each(["committed", "started"])("a `%s` record whose to-image is the live image, the manifest naming another build: the two lines, the pinned command, nothing changed, the record not renamed", (state) => {
    const folder = stoppedFolder();
    writeRecord(folder, { state });
    expect(readRecord(folder)["to-version"], "the record carries to-version").toBe(TO);
    const before = filesOnly(folder.dir);
    const recordBefore = recordText(folder);
    const result = update(folder.dir, { ORBIT_RELEASE_MANIFEST: newerManifest() });
    expectUntouched(result, folder, { before, recordBefore });
    const said = stderrOrbit(result);
    expect(said).toContain(`Orbit installer: an earlier update in this folder, to ${TO}, did not finish, and a newer version has been released since. Finish that update first: run the command below from this folder, then update again for the newer version.`);
    expect(said).toContain(`Orbit installer:   ORBIT_VERSION=${TO} ./update.sh`);
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ORBIT_VERSION=${TO} ./update.sh`]);
    expect(terminalOf(result)).toMatch(/ action=retry /u);
  });

  it("the same folder with the manifest of the record's version resumes", () => {
    const folder = stoppedFolder();
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(stderrOrbit(result).filter((line) => line.includes(RESUME_LINE(TO)))).toHaveLength(1);
  });

  it("a live image that is not the record's to-image at all: the `does not match its record` refusal stands", () => {
    const folder = stoppedFolder();
    setLiveImage(folder.dir, STRANGER);
    const result = update(folder.dir, { ORBIT_RELEASE_MANIFEST: newerManifest() });
    expect(result.status).toBe(1);
    expect(stderrOrbit(result)).toContain(refusalLine("live-image"));
  });

  it("every write of the record carries to-version: a resumed run and a fresh update", () => {
    const folder = stoppedFolder();
    const resumed = update(folder.dir);
    expect(resumed.status, resumed.stderr).toBe(0);
    const writes = recordWrites(resumed.mvLog);
    expect(writes.length).toBeGreaterThan(0);
    for (const fields of writes) expect(fields["to-version"], JSON.stringify(fields)).toBe(TO);
    const fresh = update(installed());
    expect(fresh.status, fresh.stderr).toBe(0);
    const freshWrites = recordWrites(fresh.mvLog);
    expect(freshWrites.length).toBeGreaterThan(0);
    for (const fields of freshWrites) expect(fields["to-version"], JSON.stringify(fields)).toBe(TO);
  });

  it("update.sh run with ORBIT_VERSION set hands that version to the installer (and none when it is unset)", () => {
    const dir = scratchDir("update-sh-1988");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const out = join(dir, "seen");
    writeFileSync(join(dir, "update.sh"), readFileSync(join(repositoryRoot, "scripts", "update.sh")), { mode: 0o755 });
    writeFileSync(join(dir, "stub.sh"), `#!/usr/bin/env bash\nprintf '%s' "\${ORBIT_VERSION-unset}" > ${out}\n`);
    writeFileSync(join(bin, "curl"), `#!/bin/sh\nwhile [ "$#" -gt 0 ]; do if [ "$1" = -o ]; then o="$2"; fi; shift; done\ncat ${join(dir, "stub.sh")} > "$o"\n`, { mode: 0o755 });
    const run = (extra) => spawnSync("bash", [join(dir, "update.sh")], { cwd: dir, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, ORBIT_UPDATE_SELF_REPLACED: "1", ...extra } });
    expect(run({ ORBIT_VERSION: TO }).status).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(TO);
    expect(run({}).status).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("unset");
  });
});

// --- ruling O: a pid= that is not a process number is dead ----------------------

const BAD_PIDS = [["empty", ""], ["non-numeric", "abc"], ["zero", "0"], ["eleven digits", "12345678901"], ["with a space", "12 34"]];

describe("a pid= that is not a process number is dead (#1988, O)", () => {
  it.each(BAD_PIDS)("`committed` with a pid that is %s: resumed, never the running line", (_label, value) => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "committed", pid: value, "pid-start": null });
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(stderrOrbit(result).some((line) => line.includes(RESUME_LINE(TO)))).toBe(true);
    expect(result.stderr).not.toContain("(process )");
    expect(result.stderr).not.toContain("another update is running");
  });

  it.each(BAD_PIDS)("`backing-up` with a pid that is %s: set aside, a fresh run, never the running line", (_label, value) => {
    const folder = uncommittedFolder("backing-up");
    writeRecord(folder, { pid: value }, folder.recordPath);
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(stoppedRecords(folder.dir)).toHaveLength(1);
    expect(result.stderr).not.toContain("(process )");
    expect(result.stderr).not.toContain("another update is running");
  });
});

// --- ruling P: the finishing move is a single rename -----------------------------

describe("the finishing move only when it is one rename (#1988, P)", () => {
  it.each([
    ["different devices", "differ"],
    ["an unreadable device number", "unreadable"],
  ])("%s: nothing moved, the marker removed, the stopped-while-writing refusal, the record still `backed-up`", (_label, mode) => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "backed-up" });
    const staging = stagingFolder(folder, { marker: true, original: true });
    const original = treeSnapshot(join(staging, "rollback", "original"));
    const recordBefore = recordText(folder);
    const result = update(folder.dir, { FAKE_STAT_DEVICE: mode });
    expect(result.status).toBe(1);
    expect(treeSnapshot(join(staging, "rollback", "original")), "rollback/original not touched").toEqual(original);
    expect(existsSync(folder.filesDir), "no files/ created").toBe(false);
    expect(existsSync(join(staging, "committed")), "the marker removed").toBe(false);
    expect(stderrOrbit(result)).toContain(STOPPED_WRITING);
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${REPAIR_LINE}`]);
    expect(recordText(folder)).toBe(recordBefore);
    expect(readRecord(folder).state).toBe("backed-up");
    expect(changesMade(result)).toEqual([]);
  });
});
