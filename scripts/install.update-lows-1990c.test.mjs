// #1990 (installer lows, third batch), items L1 and L2, the installer's side. Written from the spec
// (1990-lows3-spec.md) alone, before the fix; expected to fail where the build lacks the behaviour. L3 (the put-back's
// closing line) is pinned in install.update-lows-1990b.test.mjs. Repair's side: repair-lows-1990c.test.mjs.
//
// Choices made here, where the spec gives no exact form:
// - L1 builds on the "no-sign" shape (a damaged record, no other sign). Its added folders: a dated folder beside the
//   record's, at mode 000; orbit-install-backups/ itself at mode 0311 (can be entered, cannot be listed).
// - "Fails closed" for L1 is pinned loosely, as the spec asks for no new word: a non-zero exit, no container touched,
//   the record not set aside, the image unchanged. L2's unreadable files/ and nested copies use the refusal line the
//   #1990b test already reads ("an earlier update ... did not finish, and ..., so nothing was touched.").
// - Mode-changing cases are skipped only when running as root (chmod does not block a root read); modes are put back
//   to what they were whatever happens.
// - The forward run's set-aside is checked by what stands afterwards: no staged copy left in place, one set-aside
//   entry named like it.

import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { treeSnapshot } from "./install-test-support.mjs";
import { envImage, update } from "./install-update-1987-fixture.mjs";
import { NEW_IMAGE, OLD_IMAGE, changesMade, orbitLines, stoppedRecords } from "./install-update-1988-fixture.mjs";
import { SHAPES, noSignShape, runningAsRoot } from "./update-case6-2028-shapes.mjs";
import { REPRESENTATIVE, buildTemplates, forward, stagedCopies } from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

beforeAll(buildTemplates);

const REFUSED = /^Orbit installer: an earlier update in this folder did not finish, and .*, so nothing was touched\./u;
const refusedLine = (result) => orbitLines(result.stderr).some((line) => REFUSED.test(line));

/** Runs `run` with `path` at `mode`, its old mode put back whatever happens. */
function withMode(path, mode, run) {
  const old = statSync(path).mode & 0o7777;
  chmodSync(path, mode);
  try {
    return run();
  } finally {
    chmodSync(path, old);
  }
}

/** The no-sign folder with a second dated folder holding `inside` (a path in it, or null for none). */
function withSiblingDated({ inside }) {
  const folder = noSignShape().build();
  const sibling = join(folder.dir, "orbit-install-backups", "20261101T000000Z");
  mkdirSync(sibling, { recursive: true, mode: 0o755 });
  writeFileSync(join(sibling, "update-note"), "kept\n");
  if (inside) {
    mkdirSync(dirname(join(sibling, inside)), { recursive: true });
    writeFileSync(join(sibling, inside), "previous\n");
  }
  return { ...folder, sibling };
}

/** Pinned: nothing started, the record kept, nothing replaced. */
function expectClosed(folder, result) {
  expect(result.status, result.stderr).not.toBe(0);
  expect(changesMade(result), "no container started or stopped, no apply, backup or restore").toEqual([]);
  expect(existsSync(folder.recordPath), "the record is not set aside").toBe(true);
  expect(stoppedRecords(folder.dir)).toEqual([]);
  expect(envImage(folder.dir), "no fresh update ran").toBe(OLD_IMAGE);
}

describe("install.sh --update: an unreadable dated backup folder fails closed (#1990 L1)", () => {
  it.skipIf(runningAsRoot)("a real dated folder at mode 000 beside the record's: the search counts it as a sign, nothing changes", () => {
    const folder = withSiblingDated({ inside: null });
    const result = withMode(folder.sibling, 0o000, () => update(folder.dir));
    expectClosed(folder, result);
  });

  it.skipIf(runningAsRoot)("orbit-install-backups/ itself cannot be listed (mode 0311): counts as a sign, nothing changes", () => {
    const folder = noSignShape().build();
    const result = withMode(join(folder.dir, "orbit-install-backups"), 0o311, () => update(folder.dir));
    expect(result.status, result.stderr).not.toBe(0);
    expect(changesMade(result), "nothing started").toEqual([]);
    expect(envImage(folder.dir), "no fresh update ran").toBe(OLD_IMAGE);
    expect(existsSync(folder.recordPath), "the record is not set aside").toBe(true);
  });

  it("controls: a readable dated folder with no files/ is no sign; the damaged record is set aside and a fresh update runs", () => {
    const folder = withSiblingDated({ inside: null });
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(stoppedRecords(folder.dir)).toEqual([`${folder.stamp}/update-record.stopped`]);
    expect(envImage(folder.dir)).toBe(NEW_IMAGE);
  });

  it.skipIf(runningAsRoot)("a dated folder that is a link to an unreadable folder is not a real folder: no sign", () => {
    const folder = noSignShape().build();
    const target = join(folder.dir, "unreadable-target");
    mkdirSync(target, { mode: 0o755 });
    writeFileSync(join(target, "x"), "x\n");
    symlinkSync(target, join(folder.dir, "orbit-install-backups", "20261101T000000Z"));
    const result = withMode(target, 0o000, () => update(folder.dir));
    expect(result.status, result.stderr).toBe(0);
    expect(envImage(folder.dir)).toBe(NEW_IMAGE);
  });
});

// --- L2 -------------------------------------------------------------------------------------

/** A dead `healthy` record (files/ alone is no sign for it) whose files/ holds some/dir/file; `staged` makes the copy beside the live entry. */
function nestedFolder({ inFiles, staged = true }) {
  const folder = SHAPES.find((shape) => shape.id === "healthy-with-files").build();
  if (inFiles) {
    mkdirSync(join(folder.datedDir, "files", "some", "dir"), { recursive: true });
    writeFileSync(join(folder.datedDir, "files", "some", "dir", "file"), "previous\n");
  }
  mkdirSync(join(folder.dir, "some", "dir"), { recursive: true });
  writeFileSync(join(folder.dir, "some", "dir", "file"), "live\n");
  if (staged) writeFileSync(join(folder.dir, "some", "dir", "file.orbit-rollback.1"), "staged\n");
  return folder;
}

describe("install.sh --update: second batch's missing cases (#1990 L2)", () => {
  it.skipIf(runningAsRoot)("a files/ copy that cannot be read (mode 000) fails closed: refused, nothing started", () => {
    const folder = SHAPES.find((shape) => shape.id === "healthy-with-files").build();
    const result = withMode(join(folder.datedDir, "files"), 0o000, () => update(folder.dir));
    expect(result.status, result.stderr).not.toBe(0);
    expect(refusedLine(result), orbitLines(result.stderr).join("\n")).toBe(true);
    expect(changesMade(result)).toEqual([]);
    expect(existsSync(folder.recordPath), "the record is not set aside").toBe(true);
    expect(stoppedRecords(folder.dir)).toEqual([]);
  });

  it("a staged copy of a nested files/ entry (some/dir/file, outside the 20 paths) is a sign: refused, the folder unchanged", () => {
    const folder = nestedFolder({ inFiles: true });
    const before = treeSnapshot(folder.dir);
    const result = update(folder.dir);
    expect(result.status, result.stderr).not.toBe(0);
    expect(refusedLine(result), orbitLines(result.stderr).join("\n")).toBe(true);
    expect(changesMade(result)).toEqual([]);
    expect(stoppedRecords(folder.dir)).toEqual([]);
    expect(treeSnapshot(folder.dir)).toEqual(before);
  });

  it("control: the same nested name with no matching files/ entry is no sign", () => {
    const folder = nestedFolder({ inFiles: false });
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(refusedLine(result)).toBe(false);
    expect(envImage(folder.dir)).toBe(NEW_IMAGE);
  });
});

describe("install.sh --update with ORBIT_UPDATE_FORWARD=yes: the set-aside moves a nested staged copy (#1990 L2)", () => {
  it("some/dir/file.orbit-rollback.424242, beside a files/ entry of the record's dated folder, goes into set-aside/", () => {
    const built = REPRESENTATIVE.build();
    mkdirSync(join(built.datedDir, "files", "some", "dir"), { recursive: true });
    writeFileSync(join(built.datedDir, "files", "some", "dir", "file"), "previous\n");
    mkdirSync(join(built.dir, "some", "dir"), { recursive: true });
    writeFileSync(join(built.dir, "some", "dir", "file"), "live\n");
    writeFileSync(join(built.dir, "some", "dir", "file.orbit-rollback.424242"), "staged\n");
    const result = forward(built.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(stagedCopies(built.dir), "no staged copy left where it was").toEqual([]);
    const moved = Object.keys(treeSnapshot(built.dir)).filter((path) => /(^|\/)set-aside\/.*file\.orbit-rollback\.424242$/u.test(path));
    expect(moved, "the copy is in set-aside/").toHaveLength(1);
  });
});
