// #1988 / #2020 (audit C, O-F3), second break attempt: the check before the new
// version starts (guarantee 17) follows the same rule as the rollback's. An
// apply run that reports ok with an empty database-volume= must not hide a name
// known from the record or from the plan run: the volume being gone stops the
// update with the guarantee's line, and `compose up` never runs.

import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { callLines, update } from "./install-update-1987-fixture.mjs";
import { buildInterruptedTemplate, composeRest, readRecord, stoppedFolder, writeRecord } from "./install-update-1988-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

beforeAll(buildInterruptedTemplate);

const CHANGED = "The existing Orbit database volume changed during installation; refusing to start Compose.";
const composeUps = (result) => callLines(result).filter((line) => line.startsWith("docker compose ") && /^up\b/u.test(composeRest(line)));

function expectRefused(result, folder, volume) {
  expect(result.status).toBe(1);
  expect(result.stderr, "guarantee 17 line").toContain(CHANGED);
  expect(composeUps(result), "compose up not run").toEqual([]);
  expect(callLines(result).filter((line) => line.startsWith("docker volume create")), "no volume created").toEqual([]);
  expect(readRecord(folder)["database-volume"] ?? volume, "no other name in the record").toBe(volume);
}

describe("the check before start keeps a known volume name (#2020 O-F3)", () => {
  it("R1: the record names the volume, the apply run reports ok with an empty name, the volume is gone: refused", () => {
    const folder = stoppedFolder();
    const volume = readRecord(folder)["database-volume"];
    writeRecord(folder, { "database-volume": volume });
    const result = update(folder.dir, { FAKE_OUTCOME_PATCH: JSON.stringify({ "database-volume": "" }), FAKE_VOLUME_GONE: "1" });
    expectRefused(result, folder, volume);
  });

  it("R2: no line in the record, the plan run names the volume, the apply run reports ok with an empty name, the volume is gone: refused", () => {
    const folder = stoppedFolder();
    const volume = readRecord(folder)["database-volume"];
    writeRecord(folder, { "database-volume": null });
    const result = update(folder.dir, {
      FAKE_PLAN_OUTCOME_PATCH: JSON.stringify({ "database-volume": volume }),
      FAKE_OUTCOME_PATCH: JSON.stringify({ "database-volume": "" }),
      FAKE_VOLUME_GONE: "1",
    });
    expectRefused(result, folder, volume);
  });
});
