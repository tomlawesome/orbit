// #2028 (update dead ends), case 5: an update whose backup is gone, Repair's
// side. Written from the design note (section 2 row 5, section 5's "Repair,
// RF" and "Repair, backup gone" lines, section 6 "Case 5": "Repair with the
// backup gone, each state: the matching line; never 'its backup ... is the
// way back'") alone, before the change; expected to fail until it is built.
//
// - A dead `committed` record whose backup is gone: update-unfinished and the
//   "new version was never started" line, which sends the person to the update
//   (it puts the previous version back), not the forward command.
// - A dead `started` record, and a dead `rolling-back` record that still has
//   to restore (reached=started), whose backup is gone: RF with the
//   `backup-gone` phrase and the "only moved" sentence, every other action
//   held, nothing started, unchanged.
//
// Fixtures: the same real interrupted updates as the installer's case 5
// suite (a #1987 update killed before writing `started`; the #1988 update
// killed while the new build was starting; case 6's rollback killed in its
// files step), put into a Repair fixture with update-case6-2028-shapes.mjs's
// transplant; the record's backup= then names a path in the Repair fixture's
// own backups/ that is not there.
//
// Choices made here, where the note gives no exact form:
// - <path> is any text containing the record's backup path. Where RF carries
//   the "only moved" sentence is not pinned, only that it is on RF's line,
//   which still opens with the phrase and ends with the command.
// - The `committed` line's plan actions are not pinned (the note gives only
//   the line); the finding is, since the line is raised in
//   check_update_unfinished.
// - "Nothing started" and "unchanged" are read as repair-forward-2028 reads
//   them. The time limit is the harness's own vi.setConfig line.

import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { copyInstalledFolder, runInstallSignalled, scratchDir } from "./install-test-support.mjs";
import { installed, updateEnv } from "./install-update-1987-fixture.mjs";
import { readRecord, setLiveImage, stagingFolder, stagingNames, stoppedFolder, updateKilledAt, updateRecords, writeRecord } from "./install-update-1988-fixture.mjs";
import { makeFixture, runRepair, stderrLines, treeSnapshot } from "./repair-test-harness.mjs";
import { killedCopy, transplant } from "./update-case6-2028-shapes.mjs";
import { buildTemplates, clearStaleLock } from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

const FINDING = "finding class=update-unfinished target=deployment severity=fail";
const STOPPED = { db: "stopped", app: "stopped" };
const COMMAND = "ORBIT_UPDATE_FORWARD=yes ./update.sh";
const esc = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const ONLY_MOVED = "If that backup was only moved, or its disk is not attached, put it back and run the update again instead.";
const RF_OPENING = /^An update in this folder did not finish and can be neither carried on nor undone: the backup its record names, (.+), is not there\b/u;
const RF_PARTS = [
  ONLY_MOVED,
  "Repair's other actions stay held; keep Orbit stopped.",
  "The way out is to install the current release fresh over it: the previous version cannot be put back afterwards, your data is kept as it stands, and no backup is restored or removed.",
];
const COMMITTED_LINE = /^An update in this folder did not finish, and the backup its record names, (.+), is not there\. The new version was never started\. Run the update again from this folder: it puts the previous version back; then run it once more to update\.$/u;
const WAY_BACK = /its backup .* is the way back/u;

const planned = (result) => result.stdout.split("\n").filter((line) => line.startsWith("plan action="));
const startingCalls = (result) => result.argv.filter((line) => /^compose\b/u.test(line) && /(^|\s)(up|start|create|restart|run)(\s|$)/u.test(line));
/** Repair's lines: stderr, each line with any leading tag taken off up to the sentence. */
const repairLines = (result) => result.stderr.replaceAll("\r", "").split("\n");
const lineMatching = (result, pattern) => repairLines(result).map((line) => line.slice(Math.max(0, line.indexOf("An update in this folder")))).filter((line) => pattern.test(line));

// --- the folders -------------------------------------------------------------------------------

let committedSource;
/** The #1987 update killed just before it writes `started`: a dead `committed` record (as the installer's case 5 suite). */
async function buildCommitted() {
  if (committedSource !== undefined) return;
  const dir = installed();
  const run = await updateKilledAt(dir, { FAKE_STATE_DIR: scratchDir("state-2028-gone-repair"), FAKE_MV_HANG_RECORD_WRITE: "4" }, "hung-record-write");
  expect(run.signalSent, run.stderr).toBe(true);
  clearStaleLock(dir);
  const records = updateRecords(dir);
  expect(records).toHaveLength(1);
  expect(readRecord({}, join(dir, "orbit-install-backups", records[0])).state).toBe("committed");
  committedSource = dir;
}

/** Transplants `source` into a Repair fixture, then points its record's backup= at a path in the fixture that is not there. */
function repairFolder(source, shape = () => {}) {
  const targetDir = transplant(source, makeFixture());
  const records = updateRecords(targetDir);
  expect(records, "one update record").toHaveLength(1);
  const recordPath = join(targetDir, "orbit-install-backups", records[0]);
  const fields = readRecord({}, recordPath);
  expect(fields.backup, "the record names a backup").toBeTruthy();
  const backup = join(targetDir, "backups", basename(fields.backup));
  writeRecord({}, { backup }, recordPath);
  expect(existsSync(backup), "the backup is gone").toBe(false);
  // The Repair fixture's own live image names neither of the record's images, which reads as a stale record; a real
  // interrupted update leaves the live image one the record names, so it is set to the record's from-image.
  if (["committed", "started", "backed-up"].includes(fields.state)) {
    expect(fields["from-image"], "the record names its from-image").toBeTruthy();
    setLiveImage(targetDir, fields["from-image"]);
  }
  // A safe action that would be planned without the hold (as the case 6 and forward Repair suites do); made before
  // `shape`, so a staging copy of the live files matches them.
  chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);
  shape(targetDir);
  return { targetDir, backup, state: fields.state };
}

const FORWARD_FOLDERS = [
  ["started", "a dead `started` record (an update killed while the new build was starting)", () => stoppedFolder().dir],
  ["rolling-back", "a dead `rolling-back` record that still has to restore (reached=started, the guard made)", () => killedCopy("started").dir],
];

beforeAll(async () => {
  await buildTemplates();
  await buildCommitted();
});

// --- the tests ---------------------------------------------------------------------------------

describe("repair.sh, case 5: the update's backup is gone (#2028)", () => {
  it("a dead `committed` record (the new version never started): update-unfinished and the line that sends the person to the update, not the forward command", () => {
    const { targetDir, backup, state } = repairFolder(committedSource);
    expect(state).toBe("committed");
    const check = runRepair(targetDir, ["--check"], STOPPED);
    expect(check.stdout).toContain(FINDING);
    const result = runRepair(targetDir, ["--plan"], STOPPED);
    const found = lineMatching(result, COMMITTED_LINE);
    expect(found, `the committed line in\n${result.stderr}`).toHaveLength(1);
    expect(COMMITTED_LINE.exec(found[0])[1], "the line names the backup").toContain(backup);
    expect(result.stderr, "not the forward command").not.toContain(COMMAND);
    expect(result.stderr + check.stderr).not.toMatch(WAY_BACK);
    const plan = planned(result);
    expect(plan.some((line) => line.startsWith("plan action=manual resolves=update-unfinished")), plan.join("\n")).toBe(true);
    expect(plan.filter((line) => !line.startsWith("plan action=manual")), "every other action held").toEqual([]);
  });

  it("a dead `rolling-back` record that reached only `committed` (no restore due): its backup is not needed, so no RF and no backup-gone line, only today's unfinished-rollback line", () => {
    const { targetDir, backup, state } = repairFolder(killedCopy("neverStarted").dir);
    expect(state).toBe("rolling-back");
    const check = runRepair(targetDir, ["--check"], STOPPED);
    expect(check.stdout).toContain(FINDING);
    const result = runRepair(targetDir, ["--plan"], STOPPED);
    expect(result.stderr).toContain(
      "The last update failed and putting the previous version back was interrupted. Keep Orbit stopped and run the update again from this folder: it finishes putting the previous version back before it does anything else.",
    );
    expect(lineMatching(result, RF_OPENING), "no RF").toEqual([]);
    expect(result.stderr, "no backup-gone line").not.toContain(`${backup}`);
    expect(result.stderr).not.toContain("is not there");
    expect(result.stderr, "no forward command").not.toContain(COMMAND);
    expect(result.stderr).not.toContain(ONLY_MOVED);
  });

  it.each(FORWARD_FOLDERS)("%s: %s: update-unfinished, RF with the backup-gone phrase, the \"only moved\" sentence and the command, every other action manual, nothing started, unchanged", (_id, _label, build) => {
    const { targetDir, backup } = repairFolder(build());
    expect(runRepair(targetDir, ["--check"], STOPPED).stdout).toContain(FINDING);
    const result = runRepair(targetDir, ["--plan"], STOPPED);
    const found = lineMatching(result, RF_OPENING);
    expect(found, `RF (backup-gone) in\n${result.stderr}`).toHaveLength(1);
    expect(RF_OPENING.exec(found[0])[1], "the phrase names the backup").toContain(backup);
    for (const part of RF_PARTS) expect(found[0], "on RF's line").toContain(part);
    expect(found[0], "RF ends with the command").toMatch(new RegExp(`Run: ${esc(COMMAND)}$`, "u"));
    expect(result.stderr).not.toMatch(WAY_BACK);
    const plan = planned(result);
    expect(plan.some((line) => line.startsWith("plan action=manual resolves=update-unfinished")), plan.join("\n")).toBe(true);
    expect(plan.filter((line) => !line.startsWith("plan action=manual")), "every other action manual, nothing offered").toEqual([]);

    const before = treeSnapshot(targetDir);
    const executed = runRepair(targetDir, ["--execute", "--safe-only"], { ...STOPPED, input: "y\n" });
    expect(executed.stdout).not.toMatch(/^execute action=(?!manual)/mu);
    expect(startingCalls(executed), stderrLines(executed).join("\n")).toEqual([]);
    expect(executed.stateOf("orbit-app")).toBe("stopped");
    expect(executed.stateOf("orbit-db")).toBe("stopped");
    expect(treeSnapshot(targetDir)).toBe(before);
  });
});

// --- the wider case 5 (design call on #2028): Repair gives the same put-back line --------------------
//
// The shapes of the installer's suite. Those whose staging entry copies the live files are made in the Repair
// fixture from its own live files, after the record is transplanted, so "matches the live files" holds there.

const MANAGED = [
  "docker-compose.yml", "docker-compose.mail.yml", "docker-compose.kek-rotation.yml", "docker-compose.no-document-key.yml", "docker-compose.scanner-off.yml",
  ".env-orbit.example", "config/tika-config.json", "scripts/configure.sh", "scripts/installer-ui.sh", "scripts/backup.sh", "scripts/restore.sh", "scripts/repair.sh",
  "scripts/export-recovery-bundle.sh", "scripts/import-recovery-bundle.sh", "scripts/end-maintenance.sh", "update.sh", ".env-orbit", ".orbit-secrets", ".orbit-files",
];
const STAGING_NAME = ".orbit-install-staging.abc123";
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
function liveCopyStaging(dir, { marked, signed }) {
  const staging = join(dir, STAGING_NAME);
  const original = join(staging, "rollback", "original");
  mkdirSync(original, { recursive: true, mode: 0o700 });
  for (const path of [staging, join(staging, "rollback"), original]) chmodSync(path, 0o700);
  for (const path of MANAGED) {
    if (!existsSync(join(dir, path))) continue;
    mkdirSync(dirname(join(original, path)), { recursive: true, mode: 0o700 });
    copyKeepingMode(join(dir, path), join(original, path));
  }
  if (marked) writeFileSync(join(staging, "committed"), "");
  if (signed) writeFileSync(join(staging, "rollback", "original.whole"), "", { mode: 0o600 });
}
async function killedInCopy(dir) {
  const stateDir = scratchDir("state-2028-gone-repair-copy");
  const run = await runInstallSignalled(dir, updateEnv({ FAKE_STATE_DIR: stateDir, ORBIT_INSTALL_TEST_STOP_IN_COPY: `2:${stateDir}/hung-copy` }), {
    signal: "SIGKILL",
    marker: "hung-copy",
    args: ["--plain", "--update"],
  });
  expect(run.signalSent, "the engine was killed inside its copy").toBe(true);
  clearStaleLock(dir);
  expect(stagingNames(dir)).toHaveLength(1);
}

let qCommitted; // the #1988 folder whose resumed run was killed inside its copy
let qBackedUp; // a fresh update killed inside its copy: a dead `backed-up` record, no files/
beforeAll(async () => {
  if (qCommitted === undefined) {
    qCommitted = stoppedFolder().dir;
    await killedInCopy(qCommitted);
  }
  if (qBackedUp === undefined) {
    qBackedUp = installed();
    await killedInCopy(qBackedUp);
  }
});

/** A copy of `dir` with its one record's state set to `state` (and, for `staging`, a staging folder made from files/). */
function withState(dir, state, staging = null) {
  const copy = copyInstalledFolder(dir);
  const records = updateRecords(copy);
  expect(records).toHaveLength(1);
  const stamp = records[0].split("/")[0];
  const folder = { dir: copy, recordPath: join(copy, "orbit-install-backups", records[0]), filesDir: join(copy, "orbit-install-backups", stamp, "files") };
  writeRecord(folder, { state });
  if (staging) stagingFolder(folder, staging);
  return copy;
}
const markedNoOriginal = (dir) => {
  mkdirSync(join(dir, STAGING_NAME, "rollback"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, STAGING_NAME, "committed"), "");
};

const REPAIR_SHAPES = [
  ["backed-up, files/ standing, no staging", () => repairFolder(withState(stoppedFolder().dir, "backed-up"))],
  ["backed-up, files/ standing beside a marked staging folder with no original", () => repairFolder(withState(stoppedFolder().dir, "backed-up", { marker: true, original: false }))],
  ["backed-up, a marked, signed staging folder holding the previous files (finish)", () => repairFolder(withState(stoppedFolder().dir, "backed-up", { marker: true, original: true }))],
  ["committed, beside Q's unfinished copy", () => repairFolder(withState(qCommitted, "committed"))],
  ["committed, beside a marked staging folder with no original", () => repairFolder(committedSource, markedNoOriginal)],
  ["committed, beside a marked, signed staging folder (a copy of the new files)", () => repairFolder(committedSource, (dir) => liveCopyStaging(dir, { marked: true, signed: true }))],
  ["committed, beside an old-layout copy that matches the live files", () => repairFolder(committedSource, (dir) => liveCopyStaging(dir, { marked: false, signed: false }))],
];

describe("repair.sh, the wider case 5: the new version never started, the backup gone (#2028)", () => {
  it.each(REPAIR_SHAPES)("%s: the put-back line, never \"its backup ... is the way back\", no RF, no forward command", (_label, build) => {
    const { targetDir, backup } = build();
    const check = runRepair(targetDir, ["--check"], STOPPED);
    expect(check.stdout).toContain(FINDING);
    const result = runRepair(targetDir, ["--plan"], STOPPED);
    const found = lineMatching(result, COMMITTED_LINE);
    expect(found, `the put-back line in\n${result.stderr}`).toHaveLength(1);
    expect(COMMITTED_LINE.exec(found[0])[1], "the line names the backup").toContain(backup);
    expect(lineMatching(result, RF_OPENING), "no RF").toEqual([]);
    expect(result.stderr, "no forward command").not.toContain(COMMAND);
    expect(result.stderr + check.stderr).not.toMatch(WAY_BACK);
  });

  it("backed-up, no files/ and no staging (the update just runs fresh): no put-back line, no RF, no backup-gone line, no forward command", () => {
    const source = withState(qBackedUp, "backed-up");
    for (const name of stagingNames(source)) rmSync(join(source, name), { recursive: true, force: true });
    const { targetDir, backup } = repairFolder(source);
    const result = runRepair(targetDir, ["--plan"], STOPPED);
    const said = `${result.stdout}\n${result.stderr}`;
    expect(lineMatching(result, COMMITTED_LINE), "no put-back line").toEqual([]);
    expect(lineMatching(result, RF_OPENING), "no RF").toEqual([]);
    expect(said, "no backup-gone line").not.toContain(`${backup}, is not there`);
    expect(said).not.toContain(COMMAND);
    expect(said).not.toMatch(WAY_BACK);
    expect(said).not.toContain(FINDING);
  });
});
