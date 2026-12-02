// #1987 / #2020 (audit finding O-S1): a rollback keeps scripts/restore.sh until
// it has restored. Written from the note on that finding alone (note 1987-os1,
// "What the code must do" and "Tests wanted"), before the fix. A folder that had
// no scripts/restore.sh before the update (an older deployment) gets this
// release's copy from the update; the rollback's files step moves it aside with
// the other added paths, and its data step then has no script to run.
//
// How the added copy is told from a copy the folder had: the fixtures' fake
// scripts/restore.sh is tagged by release (install-test-support.mjs). The
// folder's own copy is tagged "installed", the one the update adds is the new
// release's, tagged "new"; each restore run is logged with its `release` tag
// and the folder it ran in (restoreRuns). So `release: "new"` is the added copy.

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { realPath } from "./install-test-support.mjs";
import { updateDetached } from "./install-update-1988-fixture.mjs";
import {
  NEW_BUILD_STOPPED,
  NOT_READY,
  OLD_IMAGE,
  REPAIR_LINE,
  RECOVER_LINE,
  backupPathOf,
  callLines,
  envImage,
  expectCompleteRollback,
  expectIncompleteRollback,
  folderState,
  installed,
  leftoverRecords,
  lines,
  listAll,
  orbitLines,
  recordLeft,
  restoreRuns,
  rollbackLineOf,
  update,
} from "./install-update-1987-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

const APP_TIMEOUT = /^phase=application component=application state=failed reason=health-timeout /u;

/** A folder installed from an older release that had no scripts/restore.sh. */
function withoutRestoreScript() {
  const targetDir = installed();
  rmSync(join(targetDir, "scripts", "restore.sh"));
  return targetDir;
}
const restoreScript = (targetDir) => join(targetDir, "scripts", "restore.sh");
/** The paths under the record's update-added/ folders. */
const addedPaths = (targetDir) =>
  listAll(join(targetDir, "orbit-install-backups"))
    .filter((path) => /^[^/]+\/update-added\//u.test(path))
    .map((path) => path.replace(/^[^/]+\/update-added\//u, ""));
const movesAside = (result) => callLines(result).filter((line) => line.startsWith("mv ") && line.includes("update-added") && line.includes("restore.sh"));

/** A run that finishes a rollback the earlier run left: the update again, with consent given for a restore. */
const finishingRun = (targetDir, extra = {}) => updateDetached(targetDir, { ORBIT_FINISH_ROLLBACK: "yes", ...extra });

/** The finishing run is complete: exit 1, result=complete, the record and copy gone, the script moved aside. */
function expectFinishedRollback(result, targetDir, backup) {
  expect(result.status, result.stderr).toBe(1);
  expect(lines(result.stdout).filter((line) => line.startsWith("update rollback "))).toEqual([
    `update rollback result=complete files=restored containers=previous data=restored backup=${backup}`,
  ]);
  expect(leftoverRecords(targetDir), "the record and files/ are gone").toEqual([]);
  expect(existsSync(restoreScript(targetDir)), "scripts/restore.sh is moved aside").toBe(false);
  expect(addedPaths(targetDir)).toContain("scripts/restore.sh");
  expect(envImage(targetDir)).toBe(OLD_IMAGE);
}

describe("install.sh --update: the rollback keeps scripts/restore.sh until it has restored (#1987, audit O-S1)", () => {
  it("A: a folder without scripts/restore.sh, the update fails after the new build started: the rollback completes, the restore ran with the update's backup, and the script is then in update-added/scripts/", () => {
    const targetDir = withoutRestoreScript();
    const before = folderState(targetDir);
    // Kept NOT_READY: asserts the health-timeout reason (APP_TIMEOUT) (#2045).
    const result = update(targetDir, NOT_READY);
    expect(result.status).toBe(1);
    expect(callLines(result).some((line) => /^docker compose .* up\b/u.test(line) && !line.includes("--no-start")), "the new build was started").toBe(true);
    const backup = expectCompleteRollback(result, APP_TIMEOUT);
    const runs = restoreRuns(result);
    expect(runs, "the restore ran once").toHaveLength(1);
    expect(runs[0]).toMatchObject({ argv: ["--yes", backup], release: "new" });
    expect(realPath(runs[0].cwd)).toBe(realPath(targetDir));
    expect(existsSync(restoreScript(targetDir)), "scripts/restore.sh is not left in the folder").toBe(false);
    expect(addedPaths(targetDir)).toContain("scripts/restore.sh");
    expect(folderState(targetDir), "the folder is as it was before the update").toEqual(before);
    expect(leftoverRecords(targetDir)).toEqual([]);
  });

  it("B: the same folder, the restore fails: the rollback is incomplete, scripts/restore.sh is still in the folder, and the update run again finishes the rollback", () => {
    const targetDir = withoutRestoreScript();
    const before = folderState(targetDir);
    // Kept NOT_READY: asserts the health-timeout reason (APP_TIMEOUT) (#2045).
    const first = update(targetDir, { ...NOT_READY, FAKE_RESTORE_EXIT: "1" });
    const backup = expectIncompleteRollback(first, { fields: "files=restored containers=stopped data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expect(restoreRuns(first), "the restore was tried with the added script").toHaveLength(1);
    expect(restoreRuns(first)[0]).toMatchObject({ argv: ["--yes", backup], release: "new" });
    // The commands the rollback's own messages name (--recover, --finish) must exist.
    expect(existsSync(restoreScript(targetDir)), `scripts/restore.sh stays so that ${RECOVER_LINE} exists`).toBe(true);
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "data" });

    const second = finishingRun(targetDir);
    expect(restoreRuns(second), "the finishing run restores once, from the script that stayed").toHaveLength(1);
    expect(restoreRuns(second)[0]).toMatchObject({ argv: ["--yes", backup], release: "new" });
    expectFinishedRollback(second, targetDir, backup);
    expect(folderState(targetDir), "the folder is as it was before the update").toEqual(before);
  });

  it("C: the same folder, moving scripts/restore.sh aside after a good restore fails: the record is at health, the path is named, and the next run finishes without restoring again", () => {
    const targetDir = withoutRestoreScript();
    const before = folderState(targetDir);
    const first = update(targetDir, { ...NEW_BUILD_STOPPED, FAKE_MV_FAIL_ADDED: "1" });
    expect(first.status).toBe(1);
    const backup = backupPathOf(first.stdout);
    expect(restoreRuns(first), "the restore ran, and ran once").toHaveLength(1);
    expect(restoreRuns(first)[0]).toMatchObject({ argv: ["--yes", backup], release: "new" });
    expect(rollbackLineOf(first.stdout)).toMatch(/^update rollback result=incomplete /u);
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "health" });
    expect(orbitLines(first.stderr).join("\n")).toContain("scripts/restore.sh, could not be moved out of the folder");
    expect(existsSync(restoreScript(targetDir)), "the script that would not move is still there").toBe(true);

    const second = updateDetached(targetDir, {});
    expect(restoreRuns(second), "the restore is not run a second time").toEqual([]);
    expect(callLines(second).filter((line) => line.startsWith("restore.sh "))).toEqual([]);
    expectFinishedRollback(second, targetDir, backup);
    expect(folderState(targetDir), "the folder is as it was before the update").toEqual(before);
  });

  it("D: the same folder, the update fails before the new build started: no restore runs and scripts/restore.sh is moved aside in the files step", () => {
    const targetDir = withoutRestoreScript();
    const before = folderState(targetDir);
    const result = update(targetDir, { FAKE_COMPOSE_CONFIG_FAIL: "1" });
    expect(result.status).toBe(1);
    expectCompleteRollback(result, / state=failed /u, { data: "unchanged" });
    expect(restoreRuns(result)).toEqual([]);
    expect(callLines(result).filter((line) => line.startsWith("restore.sh "))).toEqual([]);
    expect(movesAside(result), "scripts/restore.sh was moved aside").not.toEqual([]);
    expect(existsSync(restoreScript(targetDir))).toBe(false);
    expect(addedPaths(targetDir)).toContain("scripts/restore.sh");
    expect(folderState(targetDir)).toEqual(before);
  });

  it("E: a folder that had scripts/restore.sh: the rollback uses the copy put back, and nothing of that name lands in update-added/", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    // Kept NOT_READY: asserts the health-timeout reason (APP_TIMEOUT) (#2045).
    const result = update(targetDir, NOT_READY);
    expect(result.status).toBe(1);
    const backup = expectCompleteRollback(result, APP_TIMEOUT);
    const runs = restoreRuns(result);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ argv: ["--yes", backup], release: "installed" });
    expect(addedPaths(targetDir).filter((path) => path.endsWith("restore.sh"))).toEqual([]);
    expect(existsSync(restoreScript(targetDir)), "the folder's own copy is back").toBe(true);
    expect(folderState(targetDir)).toEqual(before);
  });
});
