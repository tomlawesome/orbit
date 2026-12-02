// #1988 / #2020 (audit C, finding O-F3): a known database-volume name is never
// erased by an empty report. Written from the rule alone.
//
// The rule: an update keeps a record whose `database-volume=` line names the
// volume last seen. A name, once known (from an earlier run's record, or from
// this run's engine in its plan run or apply run), is not erased by an empty
// report; a later name from this run's engine replaces it. Before a rollback
// starts the previous version it checks the named volume still exists; if it is
// gone it stops with the "Orbit's database volume, <name>, ..." line and never
// runs `compose up`.
//
// Set-up: the stopped folder of the #1988 fixture (resumed update). The plan run
// is the real engine, its outcome patched with FAKE_PLAN_OUTCOME_PATCH; the
// apply run is canned (FAKE_ENGINE_EXIT / FAKE_ENGINE_OUTCOME) or the real one
// patched (FAKE_OUTCOME_PATCH). FAKE_VOLUME_GONE=1 hides every volume from the
// fake docker's listing; FAKE_VOLUMES lists the ones present.

import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { NEW_BUILD_STOPPED, callLines, lines, update } from "./install-update-1987-fixture.mjs";
import { buildInterruptedTemplate, composeRest, orbitLines, readRecord, stoppedFolder, writeRecord } from "./install-update-1988-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

beforeAll(buildInterruptedTemplate);

/** #2034: a resumed run restores the earlier run's backup only after a yes; these runs resume a `started` record. */
const RESTORE_YES = { ORBIT_FINISH_ROLLBACK: "yes" };
const FAILED = "status=failed\nreason=failure\naction=retry\nmessage=The install engine failed.\n";
const missingLine = (volume) => `Orbit's database volume, ${volume}, is missing or could not be checked, and an empty one was not created`;
const composeUps = (result) => callLines(result).filter((line) => line.startsWith("docker compose ") && /^up\b/u.test(composeRest(line)));
const rollbackLines = (result) => lines(result.stdout).filter((line) => line.startsWith("update rollback "));

function shaped(record) {
  const folder = stoppedFolder();
  const volume = readRecord(folder)["database-volume"];
  expect(volume).toMatch(/^[a-z0-9][a-z0-9_-]*_orbit-db-data$/u);
  writeRecord(folder, { "database-volume": record(volume) });
  return { folder, volume };
}

/** The rollback stopped on the missing volume, started nothing, and the record left names the volume. */
function expectStoppedOn(result, folder, volume) {
  expect(result.status).toBe(1);
  expect(orbitLines(result.stderr).join("\n"), "the volume line").toContain(missingLine(volume));
  expect(composeUps(result), "compose up not run").toEqual([]);
  expect(callLines(result).filter((line) => line.startsWith("docker volume create")), "no volume created").toEqual([]);
  expect(readRecord(folder)["database-volume"], "the record left names the volume").toBe(volume);
}

describe("a known database-volume name is never erased by an empty report (#2020 O-F3)", () => {
  it("V2: no line in the record, the plan run names the volume, the apply run fails naming none: the rollback stops on the volume", () => {
    const { folder, volume } = shaped(() => null);
    expect(readRecord(folder)["database-volume"]).toBeUndefined();
    const result = update(folder.dir, {
      ...RESTORE_YES,
      FAKE_PLAN_OUTCOME_PATCH: JSON.stringify({ "database-volume": volume }),
      FAKE_ENGINE_EXIT: "1",
      FAKE_ENGINE_OUTCOME: `${FAILED}database-volume=\n`,
      FAKE_VOLUME_GONE: "1",
    });
    expectStoppedOn(result, folder, volume);
  });

  it("V2b: no line in the record, the plan run names the volume, the apply run ends with no outcome: the rollback stops on the volume", () => {
    const { folder, volume } = shaped(() => null);
    const result = update(folder.dir, {
      ...RESTORE_YES,
      FAKE_PLAN_OUTCOME_PATCH: JSON.stringify({ "database-volume": volume }),
      FAKE_ENGINE_EXIT: "1",
      FAKE_VOLUME_GONE: "1",
    });
    expectStoppedOn(result, folder, volume);
  });

  it("V3: the record names the volume, the apply run reports ok with an empty database-volume=, the health check fails: the rollback stops on the volume", () => {
    const { folder, volume } = shaped((name) => name);
    const result = update(folder.dir, { ...RESTORE_YES, FAKE_OUTCOME_PATCH: JSON.stringify({ "database-volume": "" }), ...NEW_BUILD_STOPPED, FAKE_VOLUME_GONE: "1" });
    expectStoppedOn(result, folder, volume);
  });

  it("V4: the record names one volume, this run's engine names another that is missing: the rollback stops on the engine's name", () => {
    const { folder, volume: engineVolume } = shaped(() => "older_orbit-db-data");
    const result = update(folder.dir, {
      ...RESTORE_YES,
      FAKE_ENGINE_EXIT: "1",
      FAKE_ENGINE_OUTCOME: `${FAILED}database-volume=${engineVolume}\n`,
      FAKE_VOLUMES: "older_orbit-db-data",
    });
    expect(result.status).toBe(1);
    expect(orbitLines(result.stderr).join("\n"), "the volume line names this run's volume").toContain(missingLine(engineVolume));
    expect(composeUps(result), "compose up not run").toEqual([]);
    expect(readRecord(folder)["database-volume"], "this run's name replaced the record's").toBe(engineVolume);
  });

  it("V5 (guard): the record names a volume that is present, the apply run names none: the check passes and the rollback goes on", () => {
    const { folder, volume } = shaped((name) => name);
    const result = update(folder.dir, { ...RESTORE_YES, FAKE_ENGINE_EXIT: "1", FAKE_ENGINE_OUTCOME: FAILED });
    expect(result.status).toBe(1);
    expect(orbitLines(result.stderr).join("\n")).not.toContain(missingLine(volume));
    expect(rollbackLines(result)[0], "the rollback completed").toMatch(/^update rollback result=complete /u);
  });
});
