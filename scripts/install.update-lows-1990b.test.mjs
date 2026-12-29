// #1990 (installer lows, second batch), items D1 to D3, the installer's side. Written from the spec
// (1990-lows2-spec.md) alone, before the fix; expected to fail until it is built. D4 is not here: see the note at
// the end of this file.
//
// D1  the staged-copy search looks only at the update path list (update_copy_paths) and what is inside its folders:
//     an operator's own `*.orbit-rollback.<digits>` elsewhere is no sign, and the forward run's set-aside does not
//     move it. A staged copy at a listed path (a sibling of a listed file, or at any depth inside .orbit-secrets/) is still a sign; a listed folder that cannot be read still counts as a sign.
// D2  a staging entry that appears the moment the put-back's settle has finished is not missed: nothing is restored
//     or switched, today's staging refusal (F1, rollback-stopped) is printed, and nothing changes beyond the settle.
//     The entry is made by FAKE_RM_STAGING_HOOK, a command the fake `rm` runs right after it removed a staging
//     entry (install-test-support.mjs); no wait, sleep or timer.
// D3  the put-back's opening line ends "...it does not update."; a healthy put-back says on its closing lines
//     `Orbit installer: run the update again to update to <to-version>. Keep the lines above if you ask for help.` (#1990 L3); a not-ready one (#2050) says N1p to N5 and
//     never "run the update again".
//
// Choices made here, where the spec gives no exact form:
// - Operator files are made by the test in a copy of the "no-sign" shape (a healthy install holding a damaged
//   record): at the top, in notes/, and beside an unlisted file in config/. A staged copy "at depth" is under
//   .orbit-secrets/ (made by the test; .orbit-files is a file in the fixture) and beside config/tika-config.json.
// - "Not a sign" is the pinned no-sign outcome: the record kept as update-record.stopped, a fresh update, no F1.
// - D2's folder is the #1988 stopped folder with its record `committed`, its backup removed and a marked staging
//   folder with no original (the settle removes it), as #2050's test 6 builds the put-back. A control run, with no
//   hook, shows the folder is put back, so the hook is what the test varies.
// - "Closing lines" of the healthy put-back: the line stands after the opening line, within the last three. The
//   rollback's other closing line ("nothing more to do now. Run the update again later; ...") is not pinned: the spec
//   does not say it goes. A completed put-back's exit status is not pinned (the run exits 1 today).

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { treeSnapshot } from "./install-test-support.mjs";
import { FROM, NOT_READY_N1P, TO, envImage, expectNotReadyLines, rollbackLineOf, update } from "./install-update-1987-fixture.mjs";
import { NEW_IMAGE, OLD_IMAGE, changesMade, orbitLines, planFields, restoreCalls, stagingFolder, stoppedFolder, stoppedRecords, updateDetached, updateRecords, writeRecord } from "./install-update-1988-fixture.mjs";
import { SHAPES, noSignShape, runningAsRoot, transplant, whileUnreadable } from "./update-case6-2028-shapes.mjs";
import { makeFixture, runRepair } from "./repair-test-harness.mjs";
import { F1, F1_COMMAND, NO_RECORD_SHAPES, REPRESENTATIVE, buildTemplates, expectF1, forward, said, stagedCopies, stagingNames, unchangedView } from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

beforeAll(buildTemplates);

const esc = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const HELD_CODES = ["record-unusable", "guard-alone"];
const f1Lines = (result) => orbitLines(result.stderr).filter((line) => F1(HELD_CODES).test(line));

// --- D1: the search --------------------------------------------------------------------------

/** A file of the operator's that merely ends in a staged copy's name: not under the update path list. */
const OPERATOR_FILES = [
  ["at the top of the install folder", "operator-report.orbit-rollback.20261101"],
  ["inside a folder of the operator's", "notes/old.orbit-rollback.1"],
  ["beside an unlisted file in config/", "config/custom.orbit-rollback.7"],
];
/** A staged copy under the update path list: still a sign. */
const LISTED_COPIES = [
  ["beside a listed file in a subfolder (config/tika-config.json)", "config/tika-config.json.orbit-rollback.424242"],
  ["deep inside the listed folder .orbit-secrets/", ".orbit-secrets/a/b/c/key.orbit-rollback.424242"],
];

/** The no-sign folder with `relative` made, holding `text`. */
function withFile(relative, text = "kept by the operator\n") {
  const folder = noSignShape().build();
  const path = join(folder.dir, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return { ...folder, path, text };
}

describe("install.sh --update: a staged-copy name outside the update path list is not a rollback sign (#1990 D1)", () => {
  it.each(OPERATOR_FILES)("%s: the damaged record is set aside as today, a fresh update runs, the operator's file is kept", (_label, relative) => {
    const folder = withFile(relative);
    const result = update(folder.dir);
    expect(f1Lines(result), orbitLines(result.stderr).join("\n")).toEqual([]);
    expect(result.status, result.stderr).toBe(0);
    expect(stoppedRecords(folder.dir)).toEqual([`${folder.stamp}/update-record.stopped`]);
    expect(planFields(result.stdout).fields.resume).toBe("no");
    expect(envImage(folder.dir)).toBe(NEW_IMAGE);
    expect(readFileSync(folder.path, "utf8"), "the operator's file, untouched").toBe(folder.text);
  });

  it.skipIf(runningAsRoot)("a folder of the operator's that cannot be read is outside the search: not a sign either", () => {
    const folder = noSignShape().build();
    const notes = join(folder.dir, "notes");
    mkdirSync(notes, { mode: 0o755 });
    writeFileSync(join(notes, "kept.txt"), "the person's own notes\n");
    const result = whileUnreadable(notes, () => update(folder.dir));
    expect(f1Lines(result), orbitLines(result.stderr).join("\n")).toEqual([]);
    expect(stoppedRecords(folder.dir), "the record is set aside").toEqual([`${folder.stamp}/update-record.stopped`]);
  });
});

describe("install.sh --update: a staged copy under the update path list is still a rollback sign (#1990 D1, pinned)", () => {
  it.each(LISTED_COPIES)("%s: refused, the record not renamed, the folder unchanged", (_label, relative) => {
    const folder = withFile(relative, "staged\n");
    const before = treeSnapshot(folder.dir);
    const result = update(folder.dir);
    expect(result.status, result.stderr).not.toBe(0);
    expectF1(result, HELD_CODES);
    expect(changesMade(result), "no container started or stopped, no apply, backup or restore").toEqual([]);
    expect(stoppedRecords(folder.dir), "the record is not set aside").toEqual([]);
    expect(treeSnapshot(folder.dir), "the folder, byte for byte").toEqual(before);
  });

  it.skipIf(runningAsRoot)("a listed folder that cannot be read in full counts as a sign: refused, the folder unchanged", () => {
    const folder = noSignShape().build();
    const locked = join(folder.dir, ".orbit-secrets", "locked");
    mkdirSync(locked, { recursive: true, mode: 0o755 });
    writeFileSync(join(locked, "kept.txt"), "inside a listed folder\n");
    const before = treeSnapshot(folder.dir);
    const result = whileUnreadable(locked, () => update(folder.dir));
    expect(result.status, result.stderr).not.toBe(0);
    expectF1(result, HELD_CODES);
    expect(stoppedRecords(folder.dir), "the record is not set aside").toEqual([]);
    expect(treeSnapshot(folder.dir)).toEqual(before);
  });
});

describe("install.sh --update with ORBIT_UPDATE_FORWARD=yes: the set-aside moves staged copies of the update path list only (#1990 D1)", () => {
  it("the operator's own names stay where they are, byte for byte; a staged copy of a listed path goes into set-aside/", () => {
    const built = REPRESENTATIVE.build();
    const listed = join(built.dir, ".env-orbit.orbit-rollback.424242");
    writeFileSync(listed, readFileSync(join(built.dir, ".env-orbit")));
    const kept = Object.fromEntries(
      OPERATOR_FILES.map(([, relative]) => {
        const path = join(built.dir, relative);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, `mine: ${relative}\n`);
        return [relative, `mine: ${relative}\n`];
      }),
    );
    const result = forward(built.dir);
    expect(result.status, result.stderr).toBe(0);
    for (const [relative, text] of Object.entries(kept)) {
      expect(existsSync(join(built.dir, relative)), `${relative} is still where the operator left it`).toBe(true);
      expect(readFileSync(join(built.dir, relative), "utf8")).toBe(text);
    }
    expect(stagedCopies(built.dir).sort(), "no staged copy left but the operator's own").toEqual(Object.keys(kept).sort());
    const moved = Object.keys(treeSnapshot(built.dir)).filter((path) => /(^|\/)set-aside\/.*\.orbit-rollback\.\d+$/u.test(path));
    expect(moved.map((path) => path.replace(/^.*set-aside\//u, "")), "only the listed path's copy was set aside").toEqual([".env-orbit.orbit-rollback.424242"]);
  });
});

// --- D1, the rollback's own entries: a file the record's files/ copy holds, outside the list ------------

/** A dead `healthy` record whose files/ holds `extra/thing` (not in the update path list), `staged` for the copy beside it in the install folder. */
function extraEntryFolder({ inFiles }) {
  const folder = SHAPES.find((shape) => shape.id === "healthy-with-files").build();
  if (inFiles) {
    mkdirSync(join(folder.datedDir, "files", "extra"), { recursive: true });
    writeFileSync(join(folder.datedDir, "files", "extra", "thing"), "previous\n");
  }
  mkdirSync(join(folder.dir, "extra"), { recursive: true });
  writeFileSync(join(folder.dir, "extra", "thing.orbit-rollback.1"), "staged\n");
  return folder;
}

describe("install.sh --update: a staged copy beside an entry of the record's files/ copy is a sign, listed or not (#1990 D1)", () => {
  it("extra/thing in files/ and extra/thing.orbit-rollback.1 in the folder: a sign, refused, nothing started, the folder unchanged", () => {
    const folder = extraEntryFolder({ inFiles: true });
    const before = treeSnapshot(folder.dir);
    const result = update(folder.dir);
    expect(result.status, result.stderr).not.toBe(0);
    expect(orbitLines(result.stderr).some((line) => /^Orbit installer: an earlier update in this folder did not finish, and .*, so nothing was touched\./u.test(line)), orbitLines(result.stderr).join("\n")).toBe(true);
    expect(changesMade(result), "no container started or stopped, no apply, backup or restore").toEqual([]);
    expect(stoppedRecords(folder.dir), "the record is not set aside").toEqual([]);
    expect(treeSnapshot(folder.dir)).toEqual(before);
  });

  it("the same name with no matching files/ entry: not a sign, the record set aside, a fresh update", () => {
    const folder = extraEntryFolder({ inFiles: false });
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(orbitLines(result.stderr).filter((line) => line.includes("so nothing was touched"))).toEqual([]);
    expect(envImage(folder.dir)).toBe(NEW_IMAGE);
  });
});

// --- D1, the row-4 sign path (update_no_record_signs) ----------------------------------------

describe("a committed staging folder with no record: only a staged-copy name under the update path list is a sign, in both tools (#1990 D1)", () => {
  const shape = NO_RECORD_SHAPES.find((entry) => entry.id === "no-backups-folder");
  const offers = (relative) => {
    const plant = (dir) => {
      mkdirSync(dirname(join(dir, relative)), { recursive: true });
      writeFileSync(join(dir, relative), "planted\n");
      return dir;
    };
    const update = updateDetached(plant(shape.build().dir), { TZ: "UTC" });
    const repair = runRepair(transplant(plant(shape.build().dir), makeFixture()), ["--plan"], { db: "stopped", app: "stopped" });
    return { update: said(update).includes(F1_COMMAND), repair: repair.stderr.includes("Run: ORBIT_UPDATE_FORWARD=yes ./update.sh") };
  };

  it("an operator file notes/x.orbit-rollback.1: today's no-sign handling, no forward offered by either", () => {
    expect(offers("notes/x.orbit-rollback.1")).toEqual({ update: false, repair: false });
  });

  it("the same name inside a listed path (.orbit-secrets/): a sign, forward offered by both", () => {
    expect(offers(".orbit-secrets/x.orbit-rollback.1")).toEqual({ update: true, repair: true });
  });
});

// --- D2 and D3: the put-back -----------------------------------------------------------------

const OPENING = new RegExp(
  `^Orbit installer: an earlier update in this folder, to ${esc(TO)}, did not finish, and the backup its record names, (.+), is not there\\. The new version was never started, so your data is as it was: this run puts the previous version, ${esc(FROM)}, back; it does not update\\.$`,
  "u",
);
const CLOSING = `Orbit installer: run the update again to update to ${TO}. Keep the lines above if you ask for help.`;
const AGAIN = /run the update again/iu;
const unattended = (folder, extra = {}) => updateDetached(folder.dir, { TZ: "UTC", ...extra });

/** A put-back folder: the #1988 stopped folder, its record `committed`, its backup gone; `staged` adds a marked staging folder with no original. */
function putBackFolder({ staged = false } = {}) {
  const folder = stoppedFolder();
  writeRecord(folder, { state: "committed" });
  rmSync(folder.backup);
  if (staged) stagingFolder(folder, { marker: true, original: false });
  return folder;
}

const LATE = ".orbit-install-staging.late";
const LATE_HOOK = `mkdir -m 700 ${LATE} && : > ${LATE}/engine-was-here`;

describe("install.sh --update: a put-back holds off while a staging entry appears after the settle (#1990 D2)", () => {
  it("control: with no entry appearing, the marked staging folder is settled and the previous version put back", () => {
    const folder = putBackFolder({ staged: true });
    const result = unattended(folder);
    expect(rollbackLineOf(result.stdout), result.stderr).toMatch(/^update rollback result=complete /u);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    expect(stagingNames(folder.dir)).toEqual([]);
  });

  it("an entry made the moment the settle has finished: nothing restored or switched, today's staging refusal, nothing changed beyond the settle", () => {
    const folder = putBackFolder({ staged: true });
    const before = unchangedView(folder.dir);
    const staging = stagingNames(folder.dir);
    expect(staging, "the marked staging folder the settle removes").toHaveLength(1);
    const result = unattended(folder, { FAKE_RM_STAGING_HOOK: LATE_HOOK });
    expect(existsSync(join(folder.dir, LATE)), "the hook ran: the late entry stands").toBe(true);
    expect(result.status, result.stderr).not.toBe(0);
    expectF1(result, ["rollback-stopped"]);
    expect(restoreCalls(result), "no restore").toEqual([]);
    expect(changesMade(result), "no container started or stopped, no apply, backup or restore").toEqual([]);
    expect(result.stdout.split("\n").filter((line) => line.startsWith("update rollback ")), "no rollback ran").toEqual([]);
    expect(envImage(folder.dir), "no file switched back").toBe(NEW_IMAGE);
    expect(stagedCopies(folder.dir), "no staged copy made").toEqual([]);
    expect(updateRecords(folder.dir), "the record is still there").toHaveLength(1);
    expect(readFileSync(folder.recordPath, "utf8")).toContain("state=committed");
    expect(stagingNames(folder.dir), "the late entry, and nothing else of staging").toEqual([LATE]);
    expect(readdirSync(join(folder.dir, LATE))).toEqual(["engine-was-here"]);
    // Everything but the settled staging folder and the late entry is as it was.
    const gone = (path) => staging.some((name) => path === name || path.startsWith(`${name}/`)) || path === LATE || path.startsWith(`${LATE}/`);
    const after = Object.fromEntries(Object.entries(unchangedView(folder.dir)).filter(([path]) => !gone(path)));
    expect(after, "the folder, byte for byte, apart from the settle").toEqual(Object.fromEntries(Object.entries(before).filter(([path]) => !gone(path))));
  });
});

describe("install.sh --update: a put-back never gives two next steps (#1990 D3)", () => {
  it("the opening line ends at \"it does not update.\"; a healthy put-back closes with `run the update again to update to <to-version>. Keep the lines above if you ask for help.`", () => {
    const folder = putBackFolder();
    const result = unattended(folder);
    expect(rollbackLineOf(result.stdout), result.stderr).toMatch(/^update rollback result=complete /u);
    const lines = said(result);
    const at = lines.findIndex((line) => OPENING.test(line));
    expect(at, `the opening line in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
    expect(result.stderr + result.stdout, "the dropped sentence").not.toContain("Run the update again afterwards");
    const closing = lines.indexOf(CLOSING);
    expect(closing, `the closing line in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
    expect(closing, "after the opening line").toBeGreaterThan(at);
    expect(closing, "within the last three lines").toBeGreaterThanOrEqual(lines.length - 3);
  });

  it("a put-back that ends not-ready (#2050) prints N1p to N5 and never \"run the update again\"", () => {
    const folder = putBackFolder();
    const result = unattended(folder, { FAKE_CONTAINERS: JSON.stringify({ "orbit-app": { status: "running", byImage: { [OLD_IMAGE]: { status: "exited", exitCode: 1 } } } }) });
    expect(result.status, result.stderr).not.toBe(0);
    expect(rollbackLineOf(result.stdout)).toMatch(/^update rollback result=not-ready /u);
    expect(said(result).some((line) => OPENING.test(line)), "the opening line, ending at \"it does not update.\"").toBe(true);
    expectNotReadyLines(result, { first: NOT_READY_N1P, whatFailed: "the previous version stopped before it was ready", data: "unchanged", backup: folder.backup });
    expect(result.stderr + result.stdout, "no \"run the update again\" anywhere").not.toMatch(AGAIN);
  });

  it("a plan-only run keeps its own wording, without the dropped sentence", () => {
    const folder = putBackFolder();
    const result = updateDetached(folder.dir, { TZ: "UTC" }, ["--plan"]);
    const plan = new RegExp(
      `^Orbit installer: an earlier update in this folder, to ${esc(TO)}, did not finish, and the backup its record names, (.+), is not there\\. The new version was never started, so your data is as it was: an update run puts the previous version, ${esc(FROM)}, back; it does not update\\.$`,
      "u",
    );
    expect(said(result).filter((line) => plan.test(line))).toHaveLength(1);
    expect(result.stderr + result.stdout).not.toContain("Run the update again afterwards");
  });
});

// D4 (an interrupted readiness wait is not reported as a timeout) is not tested here: see the report.
