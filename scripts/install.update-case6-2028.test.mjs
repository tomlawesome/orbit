// #2028 (update dead ends), case 6, the installer's side: the wrong go-ahead is
// refused. Written from the design note (sections 1, 2 row 6 and its "Decided
// here" bullets, 3, and 6 "Case 6 (first slice)") alone, before the change;
// expected to fail until it is built.
//
// A record is never set aside, and a guard never removed, on the strength of
// what is missing: while a rollback sign stands (read from the folder, never
// from the record's words) no fresh update starts, the record is not renamed,
// the guard is kept, and the folder is unchanged. Ruling T's last clause is
// withdrawn: a guard with no `rolling-back` record beside it is never removed.
//
// Fixtures: update-case6-2028-shapes.mjs (two real rollbacks killed in their
// files step, then damaged; one table of shapes shared with Repair's suite).
//
// Choices made here, where the note gives no exact form:
// - The refusal is the forward run's line F1 (#2028 forward, section 5) for
//   record-unusable or guard-alone, with its command on the next line, as the
//   forward fixture's expectF1 reads it. Its exit status is checked as not 0.
// - "Unchanged" is the install suites' treeSnapshot of the whole folder (every
//   path, folders included, its mode and its content), and "no container
//   started or stopped" is the #1988 suites' changesMade (no Compose change, no
//   apply run, no backup.sh, no restore.sh), plus no pull.
// - The update runs with the fake docker's default answers (the database
//   reads as up), as the #1988 and #2021 suites run it, so the run reaches the
//   reading of the earlier records, where section 3 puts the refusals; the
//   stopped-database path is the probe's work (section 4), not this slice.
// - The source guard finds a guard removal as a call of update_guard_remove,
//   or an `rm`/`rmdir` word on a line naming the guard ($guard,
//   update_guard_name or the guard's own name), outside full-line comments.
//   Only update_guard_remove itself and update_guard_make (taking back a guard
//   it could not finish making) may hold such an `rm`; update_guard_remove may
//   be called only in update_roll_back after its `rolling-back health` record
//   write (the rollback's health step), and in update_finish_rollback only as
//   `((restore == 1)) || update_guard_remove`: a finishing run past its restore,
//   under a usable rolling-back record, is that step too (coordinator, review of
//   987d14c94). The forward run's start step (update_forward_start_step) is
//   the one other caller, after its `update_forward_write start` record write
//   (#2028 forward, section 4 step 6).

import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { treeSnapshot } from "./install-test-support.mjs";
import { envImage, update } from "./install-update-1987-fixture.mjs";
import { NEW_IMAGE, callLines, changesMade, orbitLines, planFields, stoppedRecords } from "./install-update-1988-fixture.mjs";
import { SHAPES, buildKilledRollbacks, noSignShape, listedFolder, runningAsRoot, whileUnreadable } from "./update-case6-2028-shapes.mjs";
import { F1, expectF1 } from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 4 });

beforeAll(buildKilledRollbacks);

const pulls = (result) => callLines(result).filter((line) => /^docker (compose .* )?pull\b/u.test(line));
const HELD_CODES = ["record-unusable", "guard-alone"];
const f1Lines = (result) => orbitLines(result.stderr).filter((line) => F1(HELD_CODES).test(line));

describe("install.sh --update: a rollback sign stands, so no fresh update starts (#2028 case 6)", () => {
  it.each(SHAPES.filter((shape) => shape.held).map((shape) => [shape.id, shape.label, shape]))("%s: %s: refused, the record not renamed, the guard kept, the folder unchanged, nothing started or stopped", (_id, _label, shape) => {
    const folder = shape.build();
    const before = treeSnapshot(folder.dir);
    const result = update(folder.dir);
    expect(result.status, result.stderr).not.toBe(0);
    expectF1(result, HELD_CODES);
    expect(f1Lines(result), orbitLines(result.stderr).join("\n")).toHaveLength(1);
    expect(changesMade(result), "no container started or stopped, no apply, backup or restore").toEqual([]);
    expect(pulls(result), "no pull").toEqual([]);
    expect(stoppedRecords(folder.dir), "the record is not set aside").toEqual([]);
    expect(treeSnapshot(folder.dir), "the folder, byte for byte (the record and the guard included)").toEqual(before);
  });
});

describe("install.sh --update: a damaged record with no rollback sign is set aside as today (#2028 case 6, pinned)", () => {
  it.each(SHAPES.filter((shape) => !shape.held).map((shape) => [shape.id, shape.label, shape]))("%s: %s: kept as update-record.stopped, a fresh update runs to the end", (_id, _label, shape) => {
    const folder = shape.build();
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(stoppedRecords(folder.dir)).toEqual([`${folder.stamp}/update-record.stopped`]);
    expect(planFields(result.stdout).fields.resume).toBe("no");
    expect(f1Lines(result)).toEqual([]);
    expect(envImage(folder.dir)).toBe(NEW_IMAGE);
  });
});

describe("install.sh --update: the sign search fails closed (#2028 case 6)", () => {
  it.skipIf(runningAsRoot)("a damaged record with no sign, and a folder inside a listed path (.orbit-secrets/) that cannot be read: refused, the record not renamed, the folder unchanged", () => {
    const folder = noSignShape().build();
    const notes = listedFolder(folder.dir);
    const before = treeSnapshot(folder.dir);
    const result = whileUnreadable(notes, () => update(folder.dir));
    expect(result.status, result.stderr).not.toBe(0);
    expectF1(result, HELD_CODES);
    expect(f1Lines(result), orbitLines(result.stderr).join("\n")).toHaveLength(1);
    expect(changesMade(result), "no container started or stopped, no apply, backup or restore").toEqual([]);
    expect(stoppedRecords(folder.dir), "the record is not set aside").toEqual([]);
    expect(treeSnapshot(folder.dir), "the folder, byte for byte").toEqual(before);
  });
});

// --- the source guard ------------------------------------------------------------------------

const SOURCE = readFileSync(new URL("./install.sh", import.meta.url), "utf8").split("\n");

/** Each function's name and its lines ({ number, text }), by `name() {` at the start of a line. */
function functionsOf(lines) {
  const found = [];
  let current = { name: "(top level)", lines: [] };
  found.push(current);
  lines.forEach((text, index) => {
    const head = /^([A-Za-z_][A-Za-z0-9_]*)\(\)\s*\{/u.exec(text);
    if (head) {
      current = { name: head[1], lines: [] };
      found.push(current);
    }
    current.lines.push({ number: index + 1, text });
  });
  return found;
}
const code = (text) => !/^\s*#/u.test(text);
const callsRemove = (text) => code(text) && /(^|[\s;&|(!])update_guard_remove(\s|;|$|\))/u.test(text) && !/^update_guard_remove\(\)/u.test(text);
const removesGuard = (text) => code(text) && /(^|[\s;&|'"])(rm|rmdir)(\s)/u.test(text) && /(\$\{?guard\b|update_guard_name|\.orbit-install-staging\.rollback)/u.test(text);

describe("install.sh: a guard is removed only by the rollback's health step or the forward run's start step (#2028 case 6, source guard)", () => {
  const functions = functionsOf(SOURCE);

  it("update_guard_alone is gone: no definition and no caller (ruling T's last clause withdrawn)", () => {
    expect(SOURCE.filter((text) => code(text) && /\bupdate_guard_alone\b/u.test(text)).map((text) => text.trim())).toEqual([]);
  });

  it("update_guard_remove is called only in update_roll_back after its `rolling-back health` record write, in update_finish_rollback only when no restore is still to do, and in update_forward_start_step after its `start` record write", () => {
    const callers = functions.flatMap((fn) => fn.lines.filter((line) => callsRemove(line.text)).map((line) => ({ fn, ...line })));
    expect(callers.length, "the health step still removes the guard").toBeGreaterThan(0);
    const outside = callers.filter(({ fn, number, text }) => {
      // A finishing run whose rollback is past its restore (no restore still to do) is the health step's removal too.
      if (fn.name === "update_finish_rollback") return !/^\s*\(\(\s*restore\s*==\s*1\s*\)\)\s*\|\|\s*update_guard_remove(\s|$)/u.test(text);
      // #2028 forward: the forward run's start step, once its record says start.
      if (fn.name === "update_forward_start_step") {
        const start = fn.lines.find((line) => code(line.text) && /update_forward_write start\b/u.test(line.text));
        return start === undefined || number < start.number;
      }
      if (fn.name !== "update_roll_back") return true;
      const health = fn.lines.find((line) => code(line.text) && /update_write_record rolling-back health\b/u.test(line.text));
      return health === undefined || number < health.number;
    });
    expect(outside.map(({ fn, number, text }) => `${fn.name}:${number}: ${text.trim()}`)).toEqual([]);
  });

  it("no rm of the guard outside update_guard_remove and update_guard_make", () => {
    const removals = functions.flatMap((fn) => fn.lines.filter((line) => removesGuard(line.text)).map((line) => `${fn.name}:${line.number}: ${line.text.trim()}`));
    expect(removals.filter((entry) => !/^update_guard_(remove|make):/u.test(entry))).toEqual([]);
  });
});
