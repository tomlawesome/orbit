// #2028 (update dead ends), `update-added/` after a completed rollback: with no record, that folder is a sign of an
// unfinished rollback only when `update-added.list` is beside it. Both tools: the update and Repair. Written from the
// specification's behaviours 3.1 to 3.3 alone, before the change; 3.1 is expected to fail until it is built, 3.2 and
// 3.3 are what must stay and pass today.
//
// Fixtures: the forward fixture's committed staging folder holding rollback/original, with no record and an empty
// dated folder (NO_RECORD_SHAPES "empty-dated-folder"), then what each case leaves in that dated folder. Repair gets
// the same folder through update-case6-2028-shapes.mjs's transplant.
//
// Choices made here, where the specification gives no exact form:
// - "What each does today with no sign": the same folder without update-added/, run the same way, says the same lines.
// - Repair's --check prints the finding alone; the line RF and the action it offers are printed by --plan, so both run.
//
// Not repeated here: a staged `.orbit-rollback.<digits>` copy as the sign (install.update-forward-2028-row4.test.mjs,
// repair-forward-2028.test.mjs), and update-added/ beside a record (update_rollback_signs: SHAPES
// "added-folder-alone", run by the case 6 suites of both tools).

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { makeFixture, runRepair, treeSnapshot } from "./repair-test-harness.mjs";
import { transplant } from "./update-case6-2028-shapes.mjs";
import {
  ENGINE_STAGING_REFUSAL,
  FORWARD_COMMAND,
  NO_RECORD_SHAPES,
  STAGING,
  buildTemplates,
  expectF1,
  expectUnchanged,
  forward,
  forwardRecords,
  planRuns,
  said,
  unattended,
  unchangedView,
} from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

beforeAll(buildTemplates);

const STOPPED = { db: "stopped", app: "stopped" };
const FINDING = "finding class=update-unfinished target=deployment severity=fail";
const RF = /An update in this folder did not finish and can be neither carried on nor undone: .+ Run: ORBIT_UPDATE_FORWARD=yes \.\/update\.sh/u;
const COMMITTED_LINE = `${STAGING} is marked committed by a completed install`;

// --- the folders -------------------------------------------------------------------------------

const EMPTY = NO_RECORD_SHAPES.find((shape) => shape.id === "empty-dated-folder");
/** What a rollback leaves for good: the files the update had added, moved aside. */
function addedFolder(dated) {
  mkdirSync(join(dated, "update-added", "scripts"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dated, "update-added", "scripts", "added-by-update.sh"), "#!/bin/sh\n", { mode: 0o755 });
}
const file = (name, text) => (dated) => writeFileSync(join(dated, name), text, { mode: 0o600 });
const folderNamed = (name) => (dated) => {
  mkdirSync(join(dated, name), { mode: 0o700 });
  writeFileSync(join(dated, name, "docker-compose.yml"), "services: {}\n", { mode: 0o644 });
};
/** The row 4 folder, each of `leave` put into its dated folder. */
function row4(...leave) {
  const folder = EMPTY.build();
  for (const put of leave) put(folder.datedDir);
  return folder;
}
function repairOf(folder) {
  const targetDir = transplant(folder.dir, makeFixture());
  // cpSync leaves these 0775; restore-transaction's 0700 check would refuse first (as repair-forward-2028.test.mjs sets them).
  for (const path of [[STAGING], [STAGING, "rollback"], [STAGING, "rollback", "original"]]) chmodSync(join(targetDir, ...path), 0o700);
  return targetDir;
}
const planned = (result) => result.stdout.split("\n").filter((line) => line.startsWith("plan action="));

/** Each leftover that is still a sign on its own (`list with folder` is a rollback stopped after it moved files). */
const SIGNS = [
  ["update-added.list beside update-added/", [addedFolder, file("update-added.list", "scripts/added-by-update.sh\n")]],
  ["update-added.list alone", [file("update-added.list", "")]],
  ["files/", [folderNamed("files")]],
  ["resume-files/", [folderNamed("resume-files")]],
  ["update-refused", [file("update-refused", `record-sha256=${"0".repeat(64)}\nreason=files-copy\nat=2026-11-27T10:20:00Z\n`)]],
];

// --- 3.1: the leftover of a completed rollback -----------------------------------------------------

describe("a committed staging folder with no record, beside the update-added/ of a completed rollback (#2028)", () => {
  it("the update: not F1 but the engine's own refusal, word for word as with no sign, nothing touched", () => {
    const folder = row4(addedFolder);
    const before = unchangedView(folder.dir);
    const result = unattended(folder.dir);
    expect(result.stdout + result.stderr, "no F1, no forward command").not.toContain(FORWARD_COMMAND);
    expect(result.stderr).toContain(ENGINE_STAGING_REFUSAL);
    expect(result.stderr).toContain(STAGING);
    expectUnchanged(result, folder.dir, before, { pulled: true });
    const plain = row4();
    const without = unattended(plain.dir);
    const words = (run, dir) => said(run).map((line) => line.replaceAll(dir, "<folder>"));
    expect(words(result, folder.dir)).toEqual(words(without, plain.dir));
    expect(result.status).toBe(without.status);
  });

  it("the update with ORBIT_UPDATE_FORWARD=yes: the same refusal, no forward run", () => {
    const folder = row4(addedFolder);
    const before = unchangedView(folder.dir);
    const result = forward(folder.dir);
    expect(result.stderr).toContain(ENGINE_STAGING_REFUSAL);
    expectUnchanged(result, folder.dir, before, { pulled: true });
    expect(forwardRecords(folder.dir)).toEqual([]);
  });

  it("Repair: not RF but restore-transaction, which ends with its line for a committed folder", () => {
    const targetDir = repairOf(row4(addedFolder));
    const check = runRepair(targetDir, ["--check"], STOPPED);
    expect(check.stderr, "no RF").not.toMatch(RF);
    expect(check.stdout, "no unfinished update").not.toContain(FINDING);
    const plan = runRepair(targetDir, ["--plan"], STOPPED);
    expect(plan.stderr).not.toMatch(RF);
    expect(planned(plan).filter((line) => line.startsWith("plan action=restore-transaction ")), planned(plan).join("\n")).toHaveLength(1);
    const result = runRepair(targetDir, ["--execute", "--safe-only"], { ...STOPPED, input: "y\n" });
    expect(result.stdout, result.stderr).toMatch(/^execute action=restore-transaction .*result=failed/mu);
    expect(result.stderr).toContain(COMMITTED_LINE);
  });
});

// --- 3.2, 3.3: still signs ---------------------------------------------------------------------------

describe("a committed staging folder with no record, beside what is still a sign (#2028)", () => {
  it.each(SIGNS)("%s: the update gives F1, before the pull and the plan run, nothing touched", (_label, leave) => {
    const folder = row4(...leave);
    const before = unchangedView(folder.dir);
    const result = unattended(folder.dir);
    expectF1(result, ["staging-committed-no-record"], { entry: STAGING });
    expectUnchanged(result, folder.dir, before);
    expect(planRuns(result)).toEqual([]);
    expect(result.stderr).not.toContain(ENGINE_STAGING_REFUSAL);
  });

  it.each(SIGNS)("%s: Repair gives RF and offers no other action, nothing touched", (_label, leave) => {
    const targetDir = repairOf(row4(...leave));
    const before = treeSnapshot(targetDir);
    const check = runRepair(targetDir, ["--check"], STOPPED);
    expect(check.stdout).toContain(FINDING);
    const plan = runRepair(targetDir, ["--plan"], STOPPED);
    expect(plan.stderr).toMatch(RF);
    expect(planned(plan).filter((line) => !line.startsWith("plan action=manual")), "nothing offered").toEqual([]);
    expect(treeSnapshot(targetDir)).toBe(before);
  });
});
