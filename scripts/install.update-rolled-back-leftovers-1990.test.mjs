// #1990 (note 79931), the installer's side: a `rolled-back` record beside
// update-added/ or update-added.list (a rollback killed between its
// `rolled-back` write and the record's removal) is set aside as a usable
// record and the update goes ahead as an ordinary update: no `record-unusable`
// refusal, no forward offer. A guard or a staged copy beside the same record
// still refuses as today. Written from the issue note alone, before the
// change; expected to fail until it is built. Fixtures:
// update-rolled-back-leftovers-1990-shapes.mjs.
//
// Choice made here: "set aside" is read as the case 6 suite reads it for a
// usable-but-dead record: kept as <stamp>/update-record.stopped.

import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { treeSnapshot } from "./install-test-support.mjs";
import { envImage, update } from "./install-update-1987-fixture.mjs";
import { NEW_IMAGE, callLines, changesMade, orbitLines, planFields, stoppedRecords } from "./install-update-1988-fixture.mjs";
import { LEFTOVER_SHAPES, SIGN_SHAPES } from "./update-rolled-back-leftovers-1990-shapes.mjs";
import { F1, expectF1 } from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 4 });

const HELD_CODES = ["record-unusable", "guard-alone"];
const f1Lines = (result) => orbitLines(result.stderr).filter((line) => F1(HELD_CODES).test(line));
const pulls = (result) => callLines(result).filter((line) => /^docker (compose .* )?pull\b/u.test(line));

describe("install.sh --update: a rolled-back record beside a finished rollback's leftovers is set aside, the update goes ahead (#1990)", () => {
  it.each(LEFTOVER_SHAPES.map((shape) => [shape.id, shape.label, shape]))("%s: %s: no refusal, no forward offer, the record set aside, an ordinary update to the end", (_id, _label, shape) => {
    const folder = shape.build();
    const result = update(folder.dir);
    expect(f1Lines(result), `no record-unusable refusal in\n${orbitLines(result.stderr).join("\n")}`).toEqual([]);
    expect(result.stderr + result.stdout, "no forward offer").not.toContain("ORBIT_UPDATE_FORWARD=yes");
    expect(result.status, result.stderr).toBe(0);
    expect(stoppedRecords(folder.dir)).toEqual([`${folder.stamp}/update-record.stopped`]);
    expect(planFields(result.stdout).fields.resume).toBe("no");
    expect(envImage(folder.dir)).toBe(NEW_IMAGE);
  });
});

describe("install.sh --update: a rolled-back record beside a guard or a staged copy still refuses as today (#1990)", () => {
  it.each(SIGN_SHAPES.map((shape) => [shape.id, shape.label, shape]))("%s: %s: refused, the record not renamed, the folder unchanged, nothing started or stopped", (_id, _label, shape) => {
    const folder = shape.build();
    const before = treeSnapshot(folder.dir);
    const result = update(folder.dir);
    expect(result.status, result.stderr).not.toBe(0);
    expectF1(result, HELD_CODES);
    expect(changesMade(result), "no container started or stopped, no apply, backup or restore").toEqual([]);
    expect(pulls(result), "no pull").toEqual([]);
    expect(stoppedRecords(folder.dir), "the record is not set aside").toEqual([]);
    expect(treeSnapshot(folder.dir), "the folder, byte for byte").toEqual(before);
  });
});
