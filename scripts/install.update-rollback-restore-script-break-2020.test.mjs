// #1987 / #2020 break test for the rollback's kept scripts/restore.sh (O-S1).
// A folder without scripts/restore.sh; the update fails after the new build
// started; the restore succeeds and the script is moved aside (late move); then
// the previous version's own health gate fails, so the rollback ends incomplete
// AFTER the late move. The next (finishing) run must not restore again, must not
// find or need the script, and must finish with the script in update-added/.

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { updateDetached } from "./install-update-1988-fixture.mjs";
import {
  NEW_IMAGE,
  OLD_IMAGE,
  answer,
  backupPathOf,
  installed,
  leftoverRecords,
  listAll,
  recordLeft,
  restoreRuns,
  rollbackLineOf,
  update,
} from "./install-update-1987-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

const NOT_READY = { status: "starting", service: "orbit" };

describe("install.sh --update: the kept restore script and a rollback that fails after the late move (#1987, #2020)", () => {
  it("the previous build not ready after a good restore: record at health, script already aside, the next run does not restore again and finishes", () => {
    const targetDir = installed();
    rmSync(join(targetDir, "scripts", "restore.sh"));
    const first = update(targetDir, {
      FAKE_HEALTH_ANSWERS: JSON.stringify({ [NEW_IMAGE]: [answer(503, NOT_READY)], [OLD_IMAGE]: [answer(503, NOT_READY)] }),
      ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "5",
    });
    expect(first.status).toBe(1);
    const backup = backupPathOf(first.stdout);
    expect(restoreRuns(first), "the restore ran once").toHaveLength(1);
    expect(rollbackLineOf(first.stdout)).toMatch(/^update rollback result=incomplete /u);
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "health" });
    expect(existsSync(join(targetDir, "scripts", "restore.sh")), "the late move already happened").toBe(false);

    const second = updateDetached(targetDir, { ORBIT_FINISH_ROLLBACK: "yes" });
    expect(restoreRuns(second), "no second restore").toEqual([]);
    expect(second.stdout).toContain(`update rollback result=complete files=restored containers=previous data=restored backup=${backup}`);
    expect(leftoverRecords(targetDir)).toEqual([]);
    expect(existsSync(join(targetDir, "scripts", "restore.sh"))).toBe(false);
    const added = listAll(join(targetDir, "orbit-install-backups")).filter((path) => /^[^/]+\/update-added\//u.test(path));
    expect(added.some((path) => path.endsWith("scripts/restore.sh")), "the script is in update-added/").toBe(true);
  });
});
