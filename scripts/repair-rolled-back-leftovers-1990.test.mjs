// #1990 (note 79931), Repair's side: a `rolled-back` record beside update-added/
// or update-added.list is a finished rollback's leftovers, so `check_update_unfinished`
// raises no `update-unfinished` for it, as the installer sets it aside and
// updates; a guard or a staged copy beside the same record still raises it.
// Written from the issue note alone, before the change; expected to fail until
// it is built. Fixtures: update-rolled-back-leftovers-1990-shapes.mjs, put into a
// Repair fixture as the case 6 Repair suite does.

import { chmodSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { makeFixture, runRepair } from "./repair-test-harness.mjs";
import { transplant } from "./update-case6-2028-shapes.mjs";
import { LEFTOVER_SHAPES, SIGN_SHAPES } from "./update-rolled-back-leftovers-1990-shapes.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 4 });

const FINDING = "finding class=update-unfinished target=deployment severity=fail";
const STOPPED = { db: "stopped", app: "stopped" };

function repairFolder(shape) {
  const targetDir = transplant(shape.build().dir, makeFixture());
  chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);
  return targetDir;
}

describe("repair.sh: a rolled-back record beside a finished rollback's leftovers (#1990)", () => {
  it.each(LEFTOVER_SHAPES.map((shape) => [shape.id, shape.label, shape]))("%s: %s: no update-unfinished", (_id, _label, shape) => {
    const result = runRepair(repairFolder(shape), ["--check"], STOPPED);
    expect(result.stdout).not.toContain("class=update-unfinished");
  });

  it.each(SIGN_SHAPES.map((shape) => [shape.id, shape.label, shape]))("%s: %s: update-unfinished, as today", (_id, _label, shape) => {
    const result = runRepair(repairFolder(shape), ["--check"], STOPPED);
    expect(result.stdout).toContain(FINDING);
  });
});
