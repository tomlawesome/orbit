// #2028 (update dead ends), case 6, Repair's side: `check_update_unfinished`
// raises `update-unfinished` and holds every other action, restore-transaction
// included, for a dead record with no usable state while a rollback sign
// stands, and for a guard entry with no `rolling-back` record. Written from the
// design note (sections 2 row 6, 3 and 6 "Case 6 (first slice)") alone, before
// the change; expected to fail until it is built.
//
// Fixtures: update-case6-2028-shapes.mjs, the same table of shapes the
// installer's suite runs (so the two sign lists are pinned to agree): each
// shape is built from a real killed rollback, then what it holds of the update
// (orbit-install-backups/, the staging-named entries, the staged copies) is put
// into a Repair fixture at the same paths, as the #1988 guard suite does.
//
// Choices made here, where the note gives no exact form:
// - Until the forward run exists, Repair's side is the hold alone: the finding,
//   a `manual` plan line resolving it, every other planned action `manual`, no
//   restore-transaction planned or run. Its guidance text is not checked.
// - Orbit is stopped (a stopped rollback), and the folder has a secret file
//   with the wrong mode, so without the hold a safe action would be planned (as
//   the #1988 Repair suite checks the hold).
// - "Nothing started" is no Compose up, start, create, restart or run call and
//   both containers still stopped after `--execute --safe-only`, confirmed with
//   "y"; "unchanged" is the Repair harness's treeSnapshot of the whole folder.
// - A shape the installer goes ahead on (a damaged record with no sign) raises
//   no `update-unfinished` here: the two tools agree.

import { chmodSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { makeFixture, runRepair, stderrLines, treeSnapshot } from "./repair-test-harness.mjs";
import { SHAPES, buildKilledRollbacks, noSignShape, listedFolder, runningAsRoot, transplant, whileUnreadable } from "./update-case6-2028-shapes.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 4 });

beforeAll(buildKilledRollbacks);

const FINDING = "finding class=update-unfinished target=deployment severity=fail";
const STOPPED = { db: "stopped", app: "stopped" };
const planned = (result) => result.stdout.split("\n").filter((line) => line.startsWith("plan action="));
const startingCalls = (result) => result.argv.filter((line) => /^compose\b/u.test(line) && /(^|\s)(up|start|create|restart|run)(\s|$)/u.test(line));

/** A Repair fixture holding what the shaped install folder holds of the update, with a safe action that would otherwise be planned. */
function repairFolder(shape) {
  const targetDir = transplant(shape.build().dir, makeFixture());
  chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);
  return targetDir;
}

describe("repair.sh: a rollback sign beside a record that cannot be used, or a guard with no rolling-back record (#2028 case 6)", () => {
  it.each(SHAPES.filter((shape) => shape.held).map((shape) => [shape.id, shape.label, shape]))("%s: %s: update-unfinished, every other action manual, no restore-transaction, nothing started, the folder unchanged", (_id, _label, shape) => {
    const targetDir = repairFolder(shape);
    expect(runRepair(targetDir, ["--check"], STOPPED).stdout).toContain(FINDING);
    const plan = planned(runRepair(targetDir, ["--plan"], STOPPED));
    expect(plan.some((line) => line.startsWith("plan action=manual resolves=update-unfinished")), plan.join("\n")).toBe(true);
    expect(plan.filter((line) => !line.startsWith("plan action=manual")), "every other action manual").toEqual([]);
    const before = treeSnapshot(targetDir);
    const result = runRepair(targetDir, ["--execute", "--safe-only"], { ...STOPPED, input: "y\n" });
    expect(result.stdout, "restore-transaction not run").not.toContain("action=restore-transaction");
    expect(result.stdout).not.toMatch(/^execute action=(?!manual)/mu);
    expect(startingCalls(result), stderrLines(result).join("\n")).toEqual([]);
    expect(result.stateOf("orbit-app")).toBe("stopped");
    expect(result.stateOf("orbit-db")).toBe("stopped");
    expect(treeSnapshot(targetDir)).toBe(before);
  });
});

describe("repair.sh: a damaged record with no rollback sign is not held, as the installer sets it aside (#2028 case 6, pinned)", () => {
  it.each(SHAPES.filter((shape) => !shape.held).map((shape) => [shape.id, shape.label, shape]))("%s: %s: no update-unfinished", (_id, _label, shape) => {
    const targetDir = repairFolder(shape);
    expect(runRepair(targetDir, ["--check"], STOPPED).stdout).not.toContain("class=update-unfinished");
  });
});

describe("repair.sh: the sign search fails closed (#2028 case 6)", () => {
  it.skipIf(runningAsRoot)("a damaged record with no sign, and a folder inside a listed path (.orbit-secrets/) that cannot be read: update-unfinished, every other action manual, nothing started, the folder unchanged", () => {
    const targetDir = repairFolder(noSignShape());
    const notes = listedFolder(targetDir);
    const before = treeSnapshot(targetDir);
    whileUnreadable(notes, () => {
      expect(runRepair(targetDir, ["--check"], STOPPED).stdout).toContain(FINDING);
      const plan = planned(runRepair(targetDir, ["--plan"], STOPPED));
      expect(plan.some((line) => line.startsWith("plan action=manual resolves=update-unfinished")), plan.join("\n")).toBe(true);
      expect(plan.filter((line) => !line.startsWith("plan action=manual")), "every other action manual").toEqual([]);
      const result = runRepair(targetDir, ["--execute", "--safe-only"], { ...STOPPED, input: "y\n" });
      expect(result.stdout).not.toMatch(/^execute action=(?!manual)/mu);
      expect(startingCalls(result), stderrLines(result).join("\n")).toEqual([]);
      expect(result.stateOf("orbit-app")).toBe("stopped");
    });
    expect(treeSnapshot(targetDir)).toBe(before);
  });
});
