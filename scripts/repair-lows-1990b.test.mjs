// #1990 (installer lows, second batch), item D1, Repair's side: the staged-copy search of Repair's
// update_rollback_signs looks only at restore_transaction_paths (the installer's update path list, the same 20
// entries) and what is inside its folders. Written from the spec (1990-lows2-spec.md) alone, before the fix;
// expected to fail until it is built. Fixtures: update-case6-2028-shapes.mjs, as the #2028 case 6 suite runs them;
// the installer's side is scripts/install.update-lows-1990b.test.mjs, run on the same folders (both tools agree).
//
// Choices made here, where the spec gives no exact form:
// - "Not a sign": a damaged record with no other sign, beside an operator's `*.orbit-rollback.<digits>` file, raises
//   no `update-unfinished` (the installer sets such a record aside; the two tools agree, as in #2028 case 6).
// - "Still a sign": the same folder with a staged copy beside a listed file or deep inside .orbit-secrets/ raises
//   `update-unfinished` and holds every other action. A listed folder that cannot be read counts as a sign (a
//   folder inside .orbit-secrets/ at mode 000; .orbit-files is a file in the fixture).
// - D4 and the forward run's set-aside are the installer's, not tested here.

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { makeFixture, runRepair, treeSnapshot } from "./repair-test-harness.mjs";
import { SHAPES, buildKilledRollbacks, noSignShape, runningAsRoot, transplant, whileUnreadable } from "./update-case6-2028-shapes.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 4 });

beforeAll(buildKilledRollbacks);

const FINDING = "finding class=update-unfinished target=deployment severity=fail";
const STOPPED = { db: "stopped", app: "stopped" };
const planned = (result) => result.stdout.split("\n").filter((line) => line.startsWith("plan action="));

const OPERATOR_FILES = [
  ["at the top of the install folder", "operator-report.orbit-rollback.20261101"],
  ["inside a folder of the operator's", "notes/old.orbit-rollback.1"],
  ["beside an unlisted file in config/", "config/custom.orbit-rollback.7"],
];
const LISTED_COPIES = [
  ["beside a listed file in a subfolder (config/tika-config.json)", "config/tika-config.json.orbit-rollback.424242"],
  ["deep inside the listed folder .orbit-secrets/", ".orbit-secrets/a/b/c/key.orbit-rollback.424242"],
];

/** A Repair fixture holding the no-sign folder's update and `relative`, with a safe action that would otherwise be planned. */
function repairFolderWith(relative) {
  const source = noSignShape().build();
  const path = join(source.dir, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "staged or kept\n");
  const targetDir = transplant(source.dir, makeFixture());
  chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);
  return targetDir;
}

/** The hold: the finding, every other action manual, nothing restored. */
function expectHeld(targetDir) {
  expect(runRepair(targetDir, ["--check"], STOPPED).stdout).toContain(FINDING);
  const plan = planned(runRepair(targetDir, ["--plan"], STOPPED));
  expect(plan.some((line) => line.startsWith("plan action=manual resolves=update-unfinished")), plan.join("\n")).toBe(true);
  expect(plan.filter((line) => !line.startsWith("plan action=manual")), "every other action manual").toEqual([]);
}

describe("repair.sh: a staged-copy name outside the update path list is not a rollback sign (#1990 D1)", () => {
  it.each(OPERATOR_FILES)("%s: no update-unfinished", (_label, relative) => {
    const targetDir = repairFolderWith(relative);
    expect(runRepair(targetDir, ["--check"], STOPPED).stdout).not.toContain("class=update-unfinished");
  });

  it.skipIf(runningAsRoot)("a folder of the operator's that cannot be read is outside the search: no update-unfinished", () => {
    const targetDir = repairFolderWith("operator-report.orbit-rollback.20261101");
    const notes = join(targetDir, "notes");
    mkdirSync(notes, { mode: 0o755 });
    writeFileSync(join(notes, "kept.txt"), "the person's own notes\n");
    const result = whileUnreadable(notes, () => runRepair(targetDir, ["--check"], STOPPED));
    expect(result.stdout).not.toContain("class=update-unfinished");
  });
});

describe("repair.sh: a staged copy under the update path list is still a rollback sign (#1990 D1, pinned)", () => {
  it.each(LISTED_COPIES)("%s: update-unfinished, every other action manual", (_label, relative) => {
    expectHeld(repairFolderWith(relative));
  });

  it.skipIf(runningAsRoot)("a listed folder that cannot be read in full counts as a sign: update-unfinished, the folder unchanged", () => {
    const targetDir = repairFolderWith("operator-report.orbit-rollback.20261101");
    const locked = join(targetDir, ".orbit-secrets", "locked");
    mkdirSync(locked, { mode: 0o755 });
    writeFileSync(join(locked, "kept.txt"), "inside a listed folder\n");
    const before = treeSnapshot(targetDir);
    whileUnreadable(locked, () => {
      expectHeld(targetDir);
    });
    expect(treeSnapshot(targetDir)).toBe(before);
  });
});

describe("repair.sh: a staged copy beside an entry of the record's files/ copy is a sign, listed or not (#1990 D1)", () => {
  /** A dead `healthy` record whose files/ holds `extra/thing` (not in the list), with extra/thing.orbit-rollback.1 beside the live entry. */
  function folderWith({ inFiles }) {
    const folder = SHAPES.find((shape) => shape.id === "healthy-with-files").build();
    if (inFiles) {
      mkdirSync(join(folder.datedDir, "files", "extra"), { recursive: true });
      writeFileSync(join(folder.datedDir, "files", "extra", "thing"), "previous\n");
    }
    mkdirSync(join(folder.dir, "extra"), { recursive: true });
    writeFileSync(join(folder.dir, "extra", "thing.orbit-rollback.1"), "staged\n");
    const targetDir = transplant(folder.dir, makeFixture());
    chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);
    return targetDir;
  }

  it("extra/thing in files/ and extra/thing.orbit-rollback.1 in the folder: update-unfinished, every other action manual", () => {
    expectHeld(folderWith({ inFiles: true }));
  });

  it("the same name with no matching files/ entry: not a sign, no update-unfinished", () => {
    expect(runRepair(folderWith({ inFiles: false }), ["--check"], STOPPED).stdout).not.toContain("class=update-unfinished");
  });
});
