// #1990 (installer lows, third batch), items L1 and L2, Repair's side (update_rollback_signs). Written from the spec
// (1990-lows3-spec.md) alone, before the fix. The installer's side: install.update-lows-1990c.test.mjs, on the same
// folders (both tools agree). Fixtures: update-case6-2028-shapes.mjs.
//
// Choices made here, where the spec gives no exact form:
// - "Fails closed" is the same hold the #1990b file pins: `update-unfinished` raised, every other action manual.
// - L1 cases build on the no-sign shape, transplanted into a Repair fixture, the added folder made in the fixture.
//   orbit-install-backups/ that cannot be listed is mode 0311. Modes are put back whatever happens; chmod cases are
//   skipped only when running as root.

import { chmodSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { makeFixture, runRepair } from "./repair-test-harness.mjs";
import { SHAPES, buildKilledRollbacks, noSignShape, runningAsRoot, transplant } from "./update-case6-2028-shapes.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 4 });

beforeAll(buildKilledRollbacks);

const FINDING = "finding class=update-unfinished target=deployment severity=fail";
const STOPPED = { db: "stopped", app: "stopped" };
const planned = (result) => result.stdout.split("\n").filter((line) => line.startsWith("plan action="));

function withMode(path, mode, run) {
  const old = statSync(path).mode & 0o7777;
  chmodSync(path, mode);
  try {
    return run();
  } finally {
    chmodSync(path, old);
  }
}

/** The hold: the finding, every other action manual. */
function expectHeld(targetDir) {
  expect(runRepair(targetDir, ["--check"], STOPPED).stdout).toContain(FINDING);
  const plan = planned(runRepair(targetDir, ["--plan"], STOPPED));
  expect(plan.some((line) => line.startsWith("plan action=manual resolves=update-unfinished")), plan.join("\n")).toBe(true);
  expect(plan.filter((line) => !line.startsWith("plan action=manual")), "every other action manual").toEqual([]);
}
const notHeld = (targetDir) => expect(runRepair(targetDir, ["--check"], STOPPED).stdout).not.toContain("class=update-unfinished");

/** A Repair fixture holding the no-sign folder's update. */
function noSignRepair() {
  const targetDir = transplant(noSignShape().build().dir, makeFixture());
  chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);
  return targetDir;
}
/** The same, with a second dated folder beside the record's. */
function withSiblingDated() {
  const targetDir = noSignRepair();
  const sibling = join(targetDir, "orbit-install-backups", "20261101T000000Z");
  mkdirSync(sibling, { recursive: true, mode: 0o755 });
  writeFileSync(join(sibling, "update-note"), "kept\n");
  return { targetDir, sibling };
}

describe("repair.sh: an unreadable dated backup folder fails closed (#1990 L1)", () => {
  it.skipIf(runningAsRoot)("a real dated folder at mode 000 beside the record's: update-unfinished, every other action manual", () => {
    const { targetDir, sibling } = withSiblingDated();
    withMode(sibling, 0o000, () => expectHeld(targetDir));
  });

  it.skipIf(runningAsRoot)("orbit-install-backups/ itself cannot be listed (mode 0311): update-unfinished, every other action manual", () => {
    const targetDir = noSignRepair();
    withMode(join(targetDir, "orbit-install-backups"), 0o311, () => expectHeld(targetDir));
  });

  it("control: a readable dated folder with no files/ is no sign", () => {
    notHeld(withSiblingDated().targetDir);
  });

  it.skipIf(runningAsRoot)("a dated folder that is a link to an unreadable folder is not a real folder: no sign", () => {
    const targetDir = noSignRepair();
    const target = join(targetDir, "unreadable-target");
    mkdirSync(target, { mode: 0o755 });
    writeFileSync(join(target, "x"), "x\n");
    symlinkSync(target, join(targetDir, "orbit-install-backups", "20261101T000000Z"));
    withMode(target, 0o000, () => notHeld(targetDir));
  });
});

describe("repair.sh: second batch's missing cases (#1990 L2)", () => {
  /** A dead `healthy` record (files/ alone is no sign for it); `inFiles` puts some/dir/file in files/, with some/dir/file.orbit-rollback.1 beside the live entry. */
  function folderWith({ inFiles }) {
    const folder = SHAPES.find((shape) => shape.id === "healthy-with-files").build();
    if (inFiles) {
      mkdirSync(join(folder.datedDir, "files", "some", "dir"), { recursive: true });
      writeFileSync(join(folder.datedDir, "files", "some", "dir", "file"), "previous\n");
    }
    mkdirSync(join(folder.dir, "some", "dir"), { recursive: true });
    writeFileSync(join(folder.dir, "some", "dir", "file"), "live\n");
    writeFileSync(join(folder.dir, "some", "dir", "file.orbit-rollback.1"), "staged\n");
    const targetDir = transplant(folder.dir, makeFixture());
    chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);
    return targetDir;
  }

  it.skipIf(runningAsRoot)("a files/ copy that cannot be read (mode 000) fails closed: update-unfinished, every other action manual", () => {
    const folder = SHAPES.find((shape) => shape.id === "healthy-with-files").build();
    const targetDir = transplant(folder.dir, makeFixture());
    chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);
    const files = join(targetDir, "orbit-install-backups", folder.stamp, "files");
    withMode(files, 0o000, () => expectHeld(targetDir));
  });

  it("a staged copy of a nested files/ entry (some/dir/file) is a sign: update-unfinished, every other action manual", () => {
    expectHeld(folderWith({ inFiles: true }));
  });

  it("control: the same nested name with no matching files/ entry is no sign", () => {
    notHeld(folderWith({ inFiles: false }));
  });
});
