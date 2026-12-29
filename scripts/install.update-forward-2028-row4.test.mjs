// #2028 (update dead ends), the forward run, row 4 amended: a committed staging
// folder holding rollback/original with no record is staging-committed-no-record
// (forward, F1 and RF) only when a sign of an unfinished update or rollback also
// stands. With none, both tools keep today's handling, also with
// ORBIT_UPDATE_FORWARD=yes. Written from the amendment (the latest note on the
// issue) alone, before the change.
//
// Fixtures: update-forward-2028-fixture.mjs's NO_RECORD_SHAPES (the #1988
// interrupted update whose files/ copy is in the committed staging folder, its
// orbit-install-backups/ then removed, and one sign or none put back).
//
// Choices made here, where the amendment gives no exact form:
// - "The engine's existing refusal" is its staging line's fixed words
//   (src/lib/target-identity.ts) and the staging folder's name; "unchanged" is
//   the forward suites' expectUnchanged, a pull allowed (the engine refuses in
//   its plan run). With the setting, the run says exactly what the run without
//   it says, not the ordinary-update line, with the same exit status.
// - "The two tools agree" is read as: the update prints the forward command
//   exactly when Repair's line RF does, and both match the shape.

import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { makeFixture, runRepair } from "./repair-test-harness.mjs";
import { transplant } from "./update-case6-2028-shapes.mjs";
import {
  ENGINE_STAGING_REFUSAL,
  F1_COMMAND,
  FORWARD_COMMAND,
  NOT_NEEDED,
  NO_RECORD_SHAPES,
  STAGING,
  buildTemplates,
  expectF1,
  expectUnchanged,
  forward,
  forwardRecords,
  forwardWrites,
  planRuns,
  said,
  unattended,
  unchangedView,
} from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

beforeAll(buildTemplates);

const byShape = (shapes) => shapes.map((shape) => [shape.id, shape.label, shape]);
const NO_SIGN = byShape(NO_RECORD_SHAPES.filter((shape) => !shape.forward));
const SIGNED = NO_RECORD_SHAPES.find((shape) => shape.forward);
const RF_COMMAND = "Run: ORBIT_UPDATE_FORWARD=yes ./update.sh";

describe("install.sh --update, row 4 amended: a committed staging folder with no record and no sign (#2028 forward)", () => {
  it.each(NO_SIGN)("%s: %s: no F1, the engine's existing refusal, nothing touched; the same with ORBIT_UPDATE_FORWARD=yes", (_id, _label, shape) => {
    const plain = shape.build();
    const plainBefore = unchangedView(plain.dir);
    const without = unattended(plain.dir);
    expectUnchanged(without, plain.dir, plainBefore, { pulled: true });
    expect(without.stderr, "the engine's refusal").toContain(ENGINE_STAGING_REFUSAL);
    expect(without.stderr, "naming the staging folder").toContain(STAGING);
    expect(without.stderr, "no F1, no forward command").not.toContain(FORWARD_COMMAND);

    const withSetting = shape.build();
    const before = unchangedView(withSetting.dir);
    const result = forward(withSetting.dir);
    expectUnchanged(result, withSetting.dir, before, { status: without.status, pulled: true });
    const norm = (run, dir) => said(run).map((line) => line.replaceAll(dir, "<dir>"));
    expect(said(result), "not the ordinary-update line").not.toContain(NOT_NEEDED);
    expect(norm(result, withSetting.dir), "what the run without the setting says").toEqual(norm(without, plain.dir));
    expect(result.stderr).toContain(ENGINE_STAGING_REFUSAL);
    expect(forwardWrites(result), "no forward record written").toEqual([]);
    expect(forwardRecords(withSetting.dir)).toEqual([]);
  });

  it(`${SIGNED.id}: ${SIGNED.label}: F1 and the command, refused before the pull and the plan run, nothing touched`, () => {
    const built = SIGNED.build();
    const before = unchangedView(built.dir);
    const result = unattended(built.dir);
    expectUnchanged(result, built.dir, before);
    expectF1(result, ["staging-committed-no-record"], { entry: STAGING });
    expect(planRuns(result), "refused before the plan run").toEqual([]);
    expect(result.stderr, "not the engine's refusal").not.toContain(ENGINE_STAGING_REFUSAL);
  });
});

describe("row 4 amended: the update and Repair agree on each committed staging folder with no record (#2028 forward)", () => {
  it.each(byShape(NO_RECORD_SHAPES))("%s: %s: forward offered by both or by neither, as the shape's signs say", (_id, _label, shape) => {
    const update = unattended(shape.build().dir);
    const repair = runRepair(transplant(shape.build().dir, makeFixture()), ["--plan"], { db: "stopped", app: "stopped" });
    const updateOffers = said(update).includes(F1_COMMAND);
    const repairOffers = repair.stderr.includes(RF_COMMAND);
    expect({ update: updateOffers, repair: repairOffers }, `${said(update).join("\n")}\n--- repair ---\n${repair.stderr}`).toEqual({ update: shape.forward, repair: shape.forward });
  });
});
