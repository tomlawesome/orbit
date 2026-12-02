// #2014 (decision note, section 4, "The installer"): a restore journal shown to
// be another install's is not a restore under way for this folder. Written from
// the specification alone, before the change; expected to fail until it is
// built. Fixtures: the #1988 interrupted-rollback template for finishing runs,
// and the #1987 fixture for a first rollback whose restore fails.
//
// "Shown to be another install's": a regular file (not a link) the installer can
// read, with exactly one well-formed `install_id=` line, whose id differs from
// this folder's or this folder has no id file, and no `.orbit-restore-pending`
// in this folder. Anything short of that keeps today's behaviour; the controls
// below assert today's lines and pass today.
//
// Choices made here, where the note gives no exact form:
// - L5's refusal is "the same kind of read-only refusal as today": nothing
//   touched, the terminal event's action=repair, and no `recovery-command:`
//   line (the note: none for another install's journal). `<folder>` is a plain
//   path here, so its shell quoting is the path itself.
// - The fake restore.sh's new knob FAKE_RESTORE_JOURNAL is the text of the
//   journal FAKE_RESTORE_LEAVES=journal leaves (install-test-support.mjs).
// - A first rollback whose restore fails, leaving another install's journal and
//   this folder's marker together, is not covered: the fake leaves one or the
//   other. The controls cover the marker case for a finishing run.

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { recognisedVolume, scratchDir, terminalFailure } from "./install-test-support.mjs";
import {
  NOT_READY,
  RECOVER_LINE,
  REPAIR_LINE,
  backupPathOf,
  expectIncompleteRollback,
  expectStoppedLines,
  installed,
  lines,
  recordLeft,
  restoreRuns,
  update,
} from "./install-update-1987-fixture.mjs";
import {
  OLD_IMAGE,
  buildInterruptedTemplate,
  changesMade,
  datedFolders,
  filesOnly,
  makeGuard,
  orbitLines,
  recordText,
  recoveryCommands,
  stoppedFolder,
  updateDetached,
  writeRecord,
} from "./install-update-1988-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

beforeAll(buildInterruptedTemplate);

const VOLUME = recognisedVolume("orbit", OLD_IMAGE).volume;
const TAKEN = Date.UTC(2026, 10, 27, 10, 15, 0) / 1000;
const APP_TIMEOUT = /^phase=application component=application state=failed reason=health-timeout /u;
const ID_A = "0123456789abcdef0123456789abcdef";
const ID_B = "fedcba9876543210fedcba9876543210";

const BODY_REFUSAL =
  "Orbit installer: The last update's rollback was interrupted. Keep Orbit stopped and run bash scripts/restore.sh --recover (or bash scripts/restore.sh --finish if Orbit is running the restored data), then run the update again.";
const L5 = (folder) =>
  `Orbit installer: The last update's rollback was interrupted, and the backup folder ${folder} holds an unfinished restore that belongs to another Orbit install. Finish that restore from its own install's folder, then run the update again. Each install needs its own backup folder.`;

/** A journal as the engine writes it, with `ownerLines` (e.g. `install_id=<id>\n`) where the engine puts the new line. */
const journalText = (ownerLines) =>
  `format_version=1\nrestore_id=abc123\nstate=documents-replaced\n${ownerLines}database_sha256=${"1".repeat(64)}\ndocuments_sha256=${"2".repeat(64)}\ndocument_kek_sha256=${"3".repeat(64)}\n`;
const OTHERS = journalText(`install_id=${ID_A}\n`);

function plantJournal(backupsDir, text = OTHERS) {
  mkdirSync(join(backupsDir, ".orbit-restore"), { recursive: true, mode: 0o700 });
  const path = join(backupsDir, ".orbit-restore", "restore.journal");
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}
const plantId = (dir, id = ID_B) => writeFileSync(join(dir, ".orbit-install-id"), `${id}\n`);

function rollingBack({ step, reached = "started" } = {}) {
  const folder = stoppedFolder();
  writeRecord(folder, { state: "rolling-back", step, reached, "database-volume": VOLUME });
  utimesSync(folder.backup, TAKEN, TAKEN);
  if (reached === "started" && step !== "health") makeGuard(folder.dir);
  return folder;
}
const finish = (folder, extra = {}) => updateDetached(folder.dir, { TZ: "UTC", ORBIT_FINISH_ROLLBACK: "yes", ...extra });
const said = (result) => orbitLines(result.stderr);
const terminalOf = (result) => terminalFailure(result.stdout) ?? "";
const rollbackLines = (result) => lines(result.stdout).filter((line) => line.startsWith("update rollback "));
const snapshot = (folder) => ({ before: filesOnly(folder.dir), recordBefore: recordText(folder) });

/** As the #1988 suite's: exit 1, no change, every file as it was, the record byte-for-byte, no new dated folder, no restore. */
function expectUntouched(result, folder, { before, recordBefore }) {
  expect(result.status, result.stderr).toBe(1);
  expect(changesMade(result)).toEqual([]);
  expect(filesOnly(folder.dir)).toEqual(before);
  expect(recordText(folder)).toBe(recordBefore);
  const had = new Set(Object.keys(before).map((name) => name.split("/")[1]).filter(Boolean));
  expect(datedFolders(folder.dir).filter((name) => !had.has(name))).toEqual([]);
  expect(restoreRuns(result)).toEqual([]);
}

describe("#2014 finishing a rollback (update_finish_rollback) with another install's journal", () => {
  it.each([
    ["this folder has an id", (dir) => plantId(dir)],
    ["this folder has no id file", () => {}],
  ])("a restore is needed and the journal is in this run's backup folder, %s: L5, no recovery-command line, action=repair, nothing touched", (_label, shapeId) => {
    const folder = rollingBack({ step: "data" });
    shapeId(folder.dir);
    plantJournal(join(folder.dir, "backups"));
    const shape = snapshot(folder);
    const result = finish(folder);
    expectUntouched(result, folder, shape);
    expect(said(result)).toContain(L5(join(folder.dir, "backups")));
    expect(said(result)).not.toContain(BODY_REFUSAL);
    expect(recoveryCommands(result.stdout)).toEqual([]);
    expect(terminalOf(result)).toMatch(/ action=repair( |$)/u);
  });

  it.each(["stop", "files", "containers"])("step=%s (a restore still needed): L5", (step) => {
    const folder = rollingBack({ step });
    plantId(folder.dir);
    plantJournal(join(folder.dir, "backups"));
    const shape = snapshot(folder);
    const result = finish(folder);
    expectUntouched(result, folder, shape);
    expect(said(result)).toContain(L5(join(folder.dir, "backups")));
  });

  it("no restore needed (reached=committed): carries on as if the journal were not there; it completes with data=unchanged, and the journal and the id file stay", () => {
    const folder = rollingBack({ step: "data", reached: "committed" });
    plantId(folder.dir);
    const journal = plantJournal(join(folder.dir, "backups"));
    const result = updateDetached(folder.dir, { TZ: "UTC" });
    expect(said(result)).not.toContain(BODY_REFUSAL);
    expect(said(result)).not.toContain(L5(join(folder.dir, "backups")));
    expect(recoveryCommands(result.stdout)).toEqual([]);
    expect(restoreRuns(result)).toEqual([]);
    expect(rollbackLines(result)).toEqual([`update rollback result=complete files=restored containers=previous data=unchanged backup=${folder.backup}`]);
    expect(readFileSync(journal, "utf8")).toBe(OTHERS);
    expect(readFileSync(join(folder.dir, ".orbit-install-id"), "utf8")).toBe(`${ID_B}\n`);
  });

  it("the journal only in the record's backup folder, not this run's: carries on, restore.sh runs once, data=restored", () => {
    const folder = rollingBack({ step: "data" });
    plantId(folder.dir);
    const other = scratchDir("backups-elsewhere-2014");
    const moved = join(other, folder.backup.split("/").at(-1));
    writeFileSync(moved, readFileSync(folder.backup), { mode: 0o600 });
    rmSync(folder.backup);
    utimesSync(moved, TAKEN, TAKEN);
    writeRecord(folder, { backup: moved });
    folder.backup = moved;
    const journal = plantJournal(other);
    const result = finish(folder);
    expect(said(result)).not.toContain(BODY_REFUSAL);
    expect(result.stderr).not.toContain("holds an unfinished restore that belongs to another Orbit install");
    expect(recoveryCommands(result.stdout)).toEqual([]);
    expect(restoreRuns(result), "restore.sh is called once").toHaveLength(1);
    expect(rollbackLines(result)).toEqual([`update rollback result=complete files=restored containers=previous data=restored backup=${moved}`]);
    expect(readFileSync(journal, "utf8")).toBe(OTHERS);
  });

  it("the id file is never removed, replaced or moved by a finishing run (it completes with the folder's id file as it was)", () => {
    const folder = rollingBack({ step: "data" });
    plantId(folder.dir);
    const result = finish(folder);
    expect(restoreRuns(result)).toHaveLength(1);
    expect(readFileSync(join(folder.dir, ".orbit-install-id"), "utf8")).toBe(`${ID_B}\n`);
  });
});

describe("#2014 finishing a rollback: anything short of 'shown to be another install's' keeps today's refusal (fail closed; passes today)", () => {
  const CONTROLS = [
    ["the journal names this install", (folder) => {
      plantId(folder.dir, ID_A);
      plantJournal(join(folder.dir, "backups"));
    }],
    ["the journal has no install_id line", (folder) => {
      plantId(folder.dir);
      plantJournal(join(folder.dir, "backups"), journalText(""));
    }],
    ["this folder has a marker", (folder) => {
      plantId(folder.dir);
      plantJournal(join(folder.dir, "backups"));
      writeFileSync(join(folder.dir, ".orbit-restore-pending"), `${join(folder.dir, "backups", ".orbit-restore", "restore.journal")}\n`);
    }],
    ["the journal is a link to another install's journal", (folder) => {
      plantId(folder.dir);
      const real = plantJournal(scratchDir("journal-target-2014"));
      mkdirSync(join(folder.dir, "backups", ".orbit-restore"), { recursive: true, mode: 0o700 });
      symlinkSync(real, join(folder.dir, "backups", ".orbit-restore", "restore.journal"));
    }],
    ["the install_id line appears twice", (folder) => {
      plantId(folder.dir);
      plantJournal(join(folder.dir, "backups"), journalText(`install_id=${ID_A}\ninstall_id=${ID_A}\n`));
    }],
    ["the install_id line is malformed", (folder) => {
      plantId(folder.dir);
      plantJournal(join(folder.dir, "backups"), journalText(`install_id=${ID_A.toUpperCase()}\n`));
    }],
  ];
  it.each(CONTROLS)("%s: the body's refusal, recovery-command the recover command, action=repair, nothing touched", (_label, shapeIt) => {
    const folder = rollingBack({ step: "data" });
    shapeIt(folder);
    const shape = snapshot(folder);
    const result = finish(folder);
    expectUntouched(result, folder, shape);
    expect(said(result)).toContain(BODY_REFUSAL);
    expect(recoveryCommands(result.stdout)).toEqual(["recovery-command: bash scripts/restore.sh --recover"]);
    expect(terminalOf(result)).toMatch(/ action=repair .*recovery=command$/u);
  });

  // #2014 review: shapes the engine never counts as another install's, which the
  // installer (reading with bash) counted as one. They must fail closed too: a
  // journal over 65536 bytes, an id file over 4096 bytes (sparse zeros after a
  // good line), an id file with a NUL and junk after its line, and an
  // install_id line with a NUL inside (bash's read drops it, leaving 32 hex).
  const READ_LIMITS = [
    ["the journal is over 65536 bytes", (folder) => {
      plantId(folder.dir);
      plantJournal(join(folder.dir, "backups"), `${OTHERS}padding=${"x".repeat(70000)}\n`);
    }],
    ["the id file is over 4096 bytes", (folder) => {
      plantId(folder.dir);
      truncateSync(join(folder.dir, ".orbit-install-id"), 8 * 1024 * 1024);
      plantJournal(join(folder.dir, "backups"));
    }],
    ["the id file has a NUL and junk after its line", (folder) => {
      writeFileSync(join(folder.dir, ".orbit-install-id"), `${ID_B}\n\0junk`);
      plantJournal(join(folder.dir, "backups"));
    }],
    ["the install_id line contains a NUL", (folder) => {
      plantId(folder.dir);
      plantJournal(join(folder.dir, "backups"), journalText(`install_id=${ID_A.slice(0, 16)}\0${ID_A.slice(16)}\n`));
    }],
  ];
  it.each(READ_LIMITS)("#2014 review: %s: the body's refusal, recovery-command the recover command, action=repair, nothing touched", (_label, shapeIt) => {
    const folder = rollingBack({ step: "data" });
    shapeIt(folder);
    const shape = snapshot(folder);
    const result = finish(folder);
    expectUntouched(result, folder, shape);
    expect(said(result)).toContain(BODY_REFUSAL);
    expect(said(result)).not.toContain(L5(join(folder.dir, "backups")));
    expect(recoveryCommands(result.stdout)).toEqual(["recovery-command: bash scripts/restore.sh --recover"]);
    expect(terminalOf(result)).toMatch(/ action=repair .*recovery=command$/u);
  });

  // The folder snapshot reads every file, so the journal is made unreadable only for the run itself.
  it.skipIf(process.getuid?.() === 0)("the journal cannot be read: the body's refusal, recovery-command the recover command, the journal as it was", () => {
    const folder = rollingBack({ step: "data" });
    plantId(folder.dir);
    const journal = plantJournal(join(folder.dir, "backups"));
    const shape = snapshot(folder);
    chmodSync(journal, 0o000);
    const result = finish(folder);
    chmodSync(journal, 0o600);
    expectUntouched(result, folder, shape);
    expect(said(result)).toContain(BODY_REFUSAL);
    expect(recoveryCommands(result.stdout)).toEqual(["recovery-command: bash scripts/restore.sh --recover"]);
  });
});

describe("#2014 a first rollback whose own restore fails (install.sh near the rollback's restore)", () => {
  let installedDir = "";
  it("restore.sh leaves only another install's journal: the 'the backup could not be restored' branch, data=unchanged, the repair line", () => {
    const targetDir = installed();
    plantId(targetDir);
    // Kept NOT_READY: asserts the health-timeout reason and message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_RESTORE_EXIT: "1", FAKE_RESTORE_LEAVES: "journal", FAKE_RESTORE_JOURNAL: OTHERS });
    const backup = backupPathOf(result.stdout);
    expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the backup could not be restored",
      files: "the previous version's",
      containers: "stopped, except the database",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "data" });
    expect(readFileSync(join(targetDir, ".orbit-install-id"), "utf8")).toBe(`${ID_B}\n`);
  });

  // #2014 review: the same read limits where the rollback's own restore failed. The
  // fake leaves the journal from an environment variable, which cannot hold a NUL,
  // so the NUL-in-the-journal shape is covered by the finishing run only.
  it.each([
    ["the journal it leaves is over 65536 bytes", () => plantId(installedDir), () => `${OTHERS}padding=${"x".repeat(70000)}\n`],
    ["this folder's id file is over 4096 bytes", () => {
      plantId(installedDir);
      truncateSync(join(installedDir, ".orbit-install-id"), 8 * 1024 * 1024);
    }, () => OTHERS],
    ["this folder's id file has a NUL and junk after its line", () => writeFileSync(join(installedDir, ".orbit-install-id"), `${ID_B}\n\0junk`), () => OTHERS],
  ])("#2014 review: restore.sh leaves another install's journal but %s: data=interrupted and the recover command, failing closed", (_label, shapeId, text) => {
    installedDir = installed();
    shapeId();
    // Kept NOT_READY: asserts the health-timeout reason (terminal: APP_TIMEOUT) (#2045).
    const result = update(installedDir, { ...NOT_READY, FAKE_RESTORE_EXIT: "1", FAKE_RESTORE_LEAVES: "journal", FAKE_RESTORE_JOURNAL: text() });
    expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=interrupted", command: RECOVER_LINE, terminal: APP_TIMEOUT });
  });

  it.each([
    ["names this install", () => journalText(`install_id=${ID_B}\n`)],
    ["has no install_id line", () => journalText("")],
    ["is the fake's default text", () => undefined],
  ])("restore.sh leaves a journal that %s: data=interrupted and the recover command, as today (passes today)", (_label, text) => {
    const targetDir = installed();
    plantId(targetDir);
    const journal = text();
    // Kept NOT_READY: asserts the health-timeout reason (terminal: APP_TIMEOUT) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_RESTORE_EXIT: "1", FAKE_RESTORE_LEAVES: "journal", ...(journal === undefined ? {} : { FAKE_RESTORE_JOURNAL: journal }) });
    expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=interrupted", command: RECOVER_LINE, terminal: APP_TIMEOUT });
    expect(existsSync(join(targetDir, ".orbit-install-id"))).toBe(true);
  });
});
