// #1988 / #2020 (audit C, finding O-F3): a resumed update keeps the record's
// `database-volume=` line, so a rollback that follows knows the volume. Written
// from the finding's note alone (note-1988-of3), before the fix; A to D are
// expected to fail until it is built, E to pass.
//
// Fixture: install-update-1988-fixture.mjs (a real update killed while the new
// build starts; each test shapes a copy of that folder), and the #1987 fixture.
//
// Choices made here, where the note gives no exact form:
// - "The apply run fails before reporting ok" is a canned engine that exits 1
//   with a `status=failed` outcome (B, C); "ends with no outcome" is one that
//   exits 1 and writes none (D). The plan run is always the real engine.
// - "The rollback ends incomplete" is: restore.sh fails (B, a `started` record
//   restores data), the volume is missing (C), or the previous build never
//   reports ready and the close cannot be recorded (D, a `committed` record
//   restores nothing; since #2050 a recorded close is not-ready, not incomplete).
// - "The next update run finishes the rollback instead of refusing" is the
//   finishing run's `update rollback result=complete` line and the record gone,
//   with the "does not match its record" refusal not printed.

import { existsSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { runInstallOnTerminal } from "./install-test-support.mjs";
import { answer, callLines, leftoverRecords, lines, recordWrites, restoreRuns, update, updateEnv } from "./install-update-1987-fixture.mjs";
import {
  DOES_NOT_MATCH,
  buildInterruptedTemplate,
  datedFolders,
  orbitLines,
  readRecord,
  stoppedFolder,
  updateDetached,
  writeRecord,
} from "./install-update-1988-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

beforeAll(buildInterruptedTemplate);

/** The apply run fails: exit 1 with a failed outcome. */
const APPLY_FAILS = { FAKE_ENGINE_EXIT: "1", FAKE_ENGINE_OUTCOME: "status=failed\nreason=failure\naction=retry\nmessage=The install engine failed.\n" };
/** The apply run ends with no outcome at all. */
const APPLY_NO_OUTCOME = { FAKE_ENGINE_EXIT: "1" };
/** The previous build is never ready and the close cannot be recorded: #2050 closes the first alone as not-ready. */
const PREVIOUS_NOT_READY_NOT_CLOSED = { FAKE_HEALTH_ANSWERS: JSON.stringify({ "*": [answer(503, { status: "starting", service: "orbit" })] }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "3", FAKE_MV_FAIL_RECORD_STATE: "rolled-back" };

const rollbackLines = (result) => lines(result.stdout).filter((line) => line.startsWith("update rollback "));

/** A dead `started` record, as the killed update left it, with its database-volume line. */
function startedWithVolume() {
  const folder = stoppedFolder();
  const volume = readRecord(folder)["database-volume"];
  expect(volume, "the killed update's record names the database volume").toMatch(/_orbit-db-data$/u);
  expect(readRecord(folder).state).toBe("started");
  return { folder, volume };
}

/** The next update after an incomplete rollback finishes it instead of refusing. */
function expectFinishedByNextRun(folder, { data, env = {} }) {
  const next = updateDetached(folder.dir, env);
  expect(orbitLines(next.stderr), "no refusal").not.toContain(DOES_NOT_MATCH);
  expect(rollbackLines(next)).toEqual([`update rollback result=complete files=restored containers=previous data=${data} backup=${folder.backup}`]);
  expect(next.status, next.stderr).toBe(1);
  expect(leftoverRecords(folder.dir), "the record and files/ are gone").toEqual([]);
}

describe("a resumed update keeps the record's database-volume= line (#1988, #2020 O-F3)", () => {
  it("A: a No at the resume review leaves the record with the line, the same value", async () => {
    const { folder, volume } = startedWithVolume();
    const result = await runInstallOnTerminal(folder.dir, updateEnv(), [{ after: "Choose [yes/no]", input: "2\r" }], ["--update"]);
    const output = result.stdout.replaceAll("\r", "") + result.stderr.replaceAll("\r", "");
    expect(output).toContain("Carry on with the update?");
    expect(result.status, output).toBe(130);
    expect(existsSync(folder.recordPath), "the record is left for the next run").toBe(true);
    expect(datedFolders(folder.dir)).toContain(folder.stamp);
    const left = readRecord(folder);
    expect(left.state).toBe("started");
    expect(left["database-volume"]).toBe(volume);
  });

  it("B: the apply run fails and the rollback ends incomplete: the rolling-back record has the line, and the next run finishes the rollback (with ORBIT_FINISH_ROLLBACK=yes, #2034)", () => {
    const { folder, volume } = startedWithVolume();
    const result = update(folder.dir, { ...APPLY_FAILS, ORBIT_FINISH_ROLLBACK: "yes", FAKE_RESTORE_EXIT: "1" });
    expect(result.status).toBe(1);
    expect(rollbackLines(result)[0]).toMatch(/^update rollback result=incomplete /u);
    const left = readRecord(folder);
    expect(left.state).toBe("rolling-back");
    expect(left["database-volume"], "the rolling-back record keeps the volume").toBe(volume);
    expectFinishedByNextRun(folder, { data: "restored", env: { ORBIT_FINISH_ROLLBACK: "yes" } });
  });

  it("C: the apply run fails and the named volume is missing: the rollback stops on the missing volume and creates nothing (with ORBIT_FINISH_ROLLBACK=yes, #2034)", () => {
    const { folder, volume } = startedWithVolume();
    const result = update(folder.dir, { ...APPLY_FAILS, ORBIT_FINISH_ROLLBACK: "yes", FAKE_VOLUME_GONE: "1" });
    expect(result.status).toBe(1);
    expect(orbitLines(result.stderr).join("\n")).toContain(`Orbit's database volume, ${volume}, is missing or could not be checked, and an empty one was not created`);
    expect(callLines(result).filter((line) => line.startsWith("docker volume create")), "no volume created").toEqual([]);
    expect(rollbackLines(result)[0]).toMatch(/^update rollback result=incomplete /u);
    expect(restoreRuns(result), "no restore after a missing volume").toEqual([]);
    const left = readRecord(folder);
    expect(left.state).toBe("rolling-back");
    expect(left["database-volume"]).toBe(volume);
  });

  it("D: a `backed-up` record (no line) resumed, the plan run reports the volume, the apply run ends with no outcome, the rollback ends incomplete: the rolling-back record names the plan run's volume, and the next run finishes the rollback", () => {
    const folder = stoppedFolder();
    const volume = readRecord(folder)["database-volume"];
    expect(volume, "the plan run's real engine reports this name").toMatch(/_orbit-db-data$/u);
    writeRecord(folder, { state: "backed-up", "database-volume": null });
    expect(readRecord(folder)["database-volume"]).toBeUndefined();
    const result = update(folder.dir, { ...APPLY_NO_OUTCOME, ...PREVIOUS_NOT_READY_NOT_CLOSED });
    expect(result.status).toBe(1);
    expect(rollbackLines(result)[0]).toMatch(/^update rollback result=incomplete /u);
    const left = readRecord(folder);
    expect(left.state).toBe("rolling-back");
    expect(left["database-volume"], "the name the plan run reported is kept").toBe(volume);
    expectFinishedByNextRun(folder, { data: "unchanged" });
  });

  it("D2: a `backed-up` record (no line) resumed, the plan run reports no volume, the apply run ends with no outcome, the rollback ends incomplete: the rolling-back record has an empty database-volume= line, and the next run finishes the rollback", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "backed-up", "database-volume": null });
    expect(readRecord(folder)["database-volume"]).toBeUndefined();
    const result = update(folder.dir, { ...APPLY_NO_OUTCOME, ...PREVIOUS_NOT_READY_NOT_CLOSED, FAKE_PLAN_OUTCOME_PATCH: JSON.stringify({ "database-volume": "" }) });
    expect(result.status).toBe(1);
    expect(rollbackLines(result)[0]).toMatch(/^update rollback result=incomplete /u);
    const left = readRecord(folder);
    expect(left.state).toBe("rolling-back");
    expect(Object.hasOwn(left, "database-volume"), "a database-volume= line, empty when the volume was never learned").toBe(true);
    expect(left["database-volume"]).toBe("");
    expectFinishedByNextRun(folder, { data: "unchanged" });
  });

  it("E: a resumed update whose apply run reports ok writes records that all name the same volume and ends healthy", () => {
    const { folder, volume } = startedWithVolume();
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    const writes = recordWrites(result.mvLog);
    expect(writes.length).toBeGreaterThan(0);
    for (const fields of writes) {
      if ("database-volume" in fields) expect(fields["database-volume"], JSON.stringify(fields)).toBe(volume);
    }
    expect(writes.at(-1)["database-volume"], "the last record write names the volume").toBe(volume);
    expect(leftoverRecords(folder.dir)).toEqual([]);
  });
});
