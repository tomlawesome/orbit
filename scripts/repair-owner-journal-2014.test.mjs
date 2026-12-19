import { chmodSync, mkdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { FIXTURE_IMAGE, composeUpCalls, makeFixture, runRepair, runRepairBetweenPlanAndExecute, scratchDir, stderrLines } from "./repair-test-harness.mjs";

// #2014 (decision note, section 4, "Repair"): a restore journal shown to be
// another install's does not hold this install's Orbit down and is not a
// restore under way for its unfinished update. Written from the specification
// alone, before the change; the shapes are repair-restore-guard.test.mjs's and
// repair-update-unfinished-1988.test.mjs's.
//
// "Shown to be another install's": a regular file (not a link) Repair can read,
// with exactly one well-formed `install_id=` line, whose id differs from this
// folder's `.orbit-install-id` or this folder has none, and no
// `.orbit-restore-pending` here. Everything else still counts as today: the
// marker, a link, an unsearchable folder, an unreadable journal, a journal with
// no install_id. The controls below assert today's lines and pass today.
// No new finding and no new Repair line.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2 });

const ID_A = "0123456789abcdef0123456789abcdef";
const ID_B = "fedcba9876543210fedcba9876543210";
const RUNNING = { db: "running", app: "running" };
const STOPPED = { db: "stopped", app: "stopped" };
const NEW_IMAGE = `ghcr.io/tomlawesome/orbit@sha256:${"c".repeat(64)}`;
const RESTORE_FINDING = "finding class=restore-unfinished target=restore severity=warn";
const FINISH_GUIDANCE =
  "The last update failed and putting the previous version back was interrupted. Keep Orbit stopped and run the update again from this folder: it finishes putting the previous version back before it does anything else.";
const UNDER_WAY =
  "The last update's rollback was interrupted. Keep Orbit stopped and run bash scripts/restore.sh --recover (or bash scripts/restore.sh --finish if Orbit is running the restored data), then run the update again.";

const journalText = (ownerLines) =>
  `format_version=1\nrestore_id=abc123\nstate=documents-replaced\n${ownerLines}database_sha256=${"1".repeat(64)}\ndocuments_sha256=${"2".repeat(64)}\ndocument_kek_sha256=${"3".repeat(64)}\n`;
const OTHERS = journalText(`install_id=${ID_A}\n`);

const journalPathOf = (backupsDir) => join(backupsDir, ".orbit-restore", "restore.journal");
function plantJournal(backupsDir, text = OTHERS) {
  mkdirSync(join(backupsDir, ".orbit-restore"), { recursive: true });
  writeFileSync(journalPathOf(backupsDir), text, { mode: 0o600 });
  return journalPathOf(backupsDir);
}
const plantId = (targetDir, id = ID_B) => writeFileSync(join(targetDir, ".orbit-install-id"), `${id}\n`);

/** As repair-update-unfinished-1988.test.mjs's plant: a dead update record and its backup. */
function plantRecord(targetDir, fields) {
  const folder = join(targetDir, "orbit-install-backups", "20261127T101500Z");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const backup = join(targetDir, "backups", "orbit-20261127-101500.tar");
  mkdirSync(join(targetDir, "backups"), { recursive: true });
  writeFileSync(backup, "fake Orbit backup bundle\n", { mode: 0o600 });
  const record = { "from-image": FIXTURE_IMAGE, "to-image": NEW_IMAGE, backup, ...fields };
  writeFileSync(join(folder, "update-record"), `${Object.entries(record).map(([key, value]) => `${key}=${value}`).join("\n")}\n`, { mode: 0o600 });
}
const rollingBack = (targetDir) => plantRecord(targetDir, { state: "rolling-back", step: "data", reached: "started", "database-volume": "repairtest_orbit-db-data" });

/** The two "another install's" shapes: this folder with a different id, and with no id file. */
const OTHER_INSTALL = [
  ["this folder has another id", (targetDir) => {
    plantId(targetDir);
    plantJournal(join(targetDir, "backups"));
  }],
  ["this folder has no id file", (targetDir) => plantJournal(join(targetDir, "backups"))],
];

/** Anything short of that: today's behaviour. */
const CONTROLS = [
  ["the journal names this install", (targetDir) => {
    plantId(targetDir, ID_A);
    plantJournal(join(targetDir, "backups"));
  }],
  ["the journal has no install_id line", (targetDir) => {
    plantId(targetDir);
    plantJournal(join(targetDir, "backups"), journalText(""));
  }],
  ["this folder has a marker", (targetDir) => {
    plantId(targetDir);
    const journal = plantJournal(join(targetDir, "backups"));
    writeFileSync(join(targetDir, ".orbit-restore-pending"), `${journal}\n`);
  }],
  ["the journal is a link to another install's journal", (targetDir) => {
    plantId(targetDir);
    const real = plantJournal(scratchDir());
    mkdirSync(join(targetDir, "backups", ".orbit-restore"), { recursive: true });
    symlinkSync(real, journalPathOf(join(targetDir, "backups")));
  }],
  ["the install_id line appears twice", (targetDir) => {
    plantId(targetDir);
    plantJournal(join(targetDir, "backups"), journalText(`install_id=${ID_A}\ninstall_id=${ID_A}\n`));
  }],
  ["the install_id line is malformed", (targetDir) => {
    plantId(targetDir);
    plantJournal(join(targetDir, "backups"), journalText("install_id=not-an-id\n"));
  }],
];
if (process.getuid?.() !== 0) {
  CONTROLS.push(["the journal cannot be read", (targetDir) => {
    plantId(targetDir);
    chmodSync(plantJournal(join(targetDir, "backups")), 0o000);
  }]);
}

/**
 * #2014 review: shapes the engine never counts as another install's, which
 * Repair (reading with bash) counted as one: they must fail closed as well.
 * A journal over 65536 bytes, an id file over 4096 bytes (sparse zeros after a
 * good line), an id file with a NUL and junk after a good line, and an
 * install_id line with a NUL inside (bash's read drops it, leaving 32 hex).
 */
const READ_LIMITS = [
  ["the journal is over 65536 bytes", (targetDir) => {
    plantId(targetDir);
    plantJournal(join(targetDir, "backups"), `${OTHERS}padding=${"x".repeat(70000)}\n`);
  }],
  ["the id file is over 4096 bytes", (targetDir) => {
    plantId(targetDir);
    truncateSync(join(targetDir, ".orbit-install-id"), 8 * 1024 * 1024);
    plantJournal(join(targetDir, "backups"));
  }],
  ["the id file has a NUL and junk after its line", (targetDir) => {
    writeFileSync(join(targetDir, ".orbit-install-id"), `${ID_B}\n\0junk`);
    plantJournal(join(targetDir, "backups"));
  }],
  ["the install_id line contains a NUL", (targetDir) => {
    plantId(targetDir);
    plantJournal(join(targetDir, "backups"), journalText(`install_id=${ID_A.slice(0, 16)}\0${ID_A.slice(16)}\n`));
  }],
];

describe("#2014 check_update_unfinished: a rolling-back record with another install's journal", () => {
  it.each(OTHER_INSTALL)("%s: the finish guidance with no restore command, not the restore-under-way line", (_label, shape) => {
    const targetDir = makeFixture();
    rollingBack(targetDir);
    shape(targetDir);
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(stderrLines(result)).toContain(`manual step: ${FINISH_GUIDANCE} (resolves=update-unfinished)`);
    expect(stderrLines(result).join("\n")).not.toContain("The last update's rollback was interrupted.");
  });

  it.each(CONTROLS)("%s: the restore-under-way line, as today (passes today)", (_label, shape) => {
    const targetDir = makeFixture();
    rollingBack(targetDir);
    shape(targetDir);
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(stderrLines(result)).toContain(`manual step: ${UNDER_WAY} (resolves=update-unfinished)`);
    expect(stderrLines(result).join("\n")).not.toContain(FINISH_GUIDANCE);
  });

  it.each(READ_LIMITS)("#2014 review: %s: the restore-under-way line, failing closed as the engine does", (_label, shape) => {
    const targetDir = makeFixture();
    rollingBack(targetDir);
    shape(targetDir);
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(stderrLines(result)).toContain(`manual step: ${UNDER_WAY} (resolves=update-unfinished)`);
    expect(stderrLines(result).join("\n")).not.toContain(FINISH_GUIDANCE);
  });
});

describe("#2014 the restore-unfinished finding and the start guards: another install's journal is not counted", () => {
  it.each(OTHER_INSTALL)("%s: no restore-unfinished finding, and start-services is planned", (_label, shape) => {
    const targetDir = makeFixture();
    shape(targetDir);
    const result = runRepair(targetDir, ["--plan"], STOPPED);
    expect(result.stdout).not.toContain(RESTORE_FINDING);
    expect(result.stdout).toContain("plan action=start-services resolves=services-not-running");
  });

  it("with ORBIT_BACKUP_DIR elsewhere and another install's journal there: no finding", () => {
    const targetDir = makeFixture();
    plantId(targetDir);
    const custom = scratchDir();
    plantJournal(custom);
    const result = runRepair(targetDir, ["--check"], { ...STOPPED, env: { ORBIT_BACKUP_DIR: custom } });
    expect(result.stdout).not.toContain(RESTORE_FINDING);
  });

  it("--execute --safe-only starts Orbit: start-services done, compose up once; the journal and the id file untouched", () => {
    const targetDir = makeFixture();
    plantId(targetDir);
    const journal = plantJournal(join(targetDir, "backups"));
    const result = runRepair(targetDir, ["--execute", "--safe-only"], STOPPED);
    expect(result.stdout).toContain("execute action=start-services resolves=services-not-running result=done");
    expect(composeUpCalls(result)).toHaveLength(1);
    expect(readFileSync(journal, "utf8")).toBe(OTHERS);
    expect(readFileSync(join(targetDir, ".orbit-install-id"), "utf8")).toBe(`${ID_B}\n`);
  });

  it("another install's journal appearing between the plan and the action: start-services is not refused", async () => {
    const targetDir = makeFixture();
    plantId(targetDir);
    const result = await runRepairBetweenPlanAndExecute(targetDir, ["--execute", "--safe-only"], STOPPED, () => plantJournal(join(targetDir, "backups")));
    expect(result.stdout).toContain("plan action=start-services resolves=services-not-running");
    expect(result.stdout).toContain("execute action=start-services resolves=services-not-running result=done");
    expect(result.stderr).not.toContain("start-services refused");
    expect(composeUpCalls(result)).toHaveLength(1);
  });

  const CONTROLS_AND_UNSEARCHABLE = [...CONTROLS];
  if (process.getuid?.() !== 0) {
    CONTROLS_AND_UNSEARCHABLE.push(["an unsearchable .orbit-restore", (targetDir) => {
      plantId(targetDir);
      plantJournal(join(targetDir, "backups"));
      chmodSync(join(targetDir, "backups", ".orbit-restore"), 0o000);
    }]);
  }

  it.each(CONTROLS_AND_UNSEARCHABLE)("%s: the finding is raised and nothing is started, as today (passes today)", (_label, shape) => {
    const targetDir = makeFixture();
    shape(targetDir);
    const check = runRepair(targetDir, ["--check"], STOPPED);
    expect(check.stdout).toContain(RESTORE_FINDING);
    const result = runRepair(targetDir, ["--execute", "--safe-only"], STOPPED);
    expect(composeUpCalls(result)).toEqual([]);
    try {
      chmodSync(join(targetDir, "backups", ".orbit-restore"), 0o700);
    } catch {}
  });

  it.each(READ_LIMITS)("#2014 review: %s: the finding is raised and nothing is started, failing closed as the engine does", (_label, shape) => {
    const targetDir = makeFixture();
    shape(targetDir);
    const check = runRepair(targetDir, ["--check"], STOPPED);
    expect(check.stdout).toContain(RESTORE_FINDING);
    const result = runRepair(targetDir, ["--execute", "--safe-only"], STOPPED);
    expect(composeUpCalls(result)).toEqual([]);
  });
});
