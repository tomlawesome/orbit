// #2170: the two folders whose signed staging copy Repair does not accept, taken forward. The forward run is killed at a
// step, Repair is run in between, then the update again, then an ordinary update.
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { privShims } from "./repair-priv-shims.mjs";
import { runOwner } from "./repair-owner-fixtures.mjs";
import { treeSnapshot } from "./install-test-support.mjs";
import { FOLDERS, buildTemplates, expectForwardDone, forwardRecords, killedForward, liveRecords, stagingNames, unattended } from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 4, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });
beforeAll(buildTemplates);

const fixture = (id) => FOLDERS.find((folder) => folder.id === id);
const repairPlan = (dir) => runOwner(dir, { shims: privShims(dir, { root: false }), state: { db: "stopped", app: "stopped" }, args: ["--plan"], input: "" });

describe("#2170 folders, forward killed, Repair in between, update again", () => {
  it.each([
    ["S1", "signed-copy-other-image", "set-aside"],
    ["S1", "signed-copy-other-image", "files"],
    ["S2", "signed-copy-backed-up-files", "set-aside"],
    ["S2", "signed-copy-backed-up-files", "files"],
  ])("%s (%s) killed at step %s", async (_n, id, step) => {
    const built = fixture(id).build();
    const before = treeSnapshot(built.dir);
    const killed = await killedForward(built.dir, { FAKE_MV_HANG_RECORD_STEP: step }, "hung-record-step");
    expect(killed.signalSent, killed.stderr).toBe(true);
    expect(forwardRecords(built.dir)).toHaveLength(1);
    // The operator runs Repair before trying again: it must not send them back to a dead end or move anything.
    const snap = treeSnapshot(built.dir);
    const repaired = repairPlan(built.dir);
    expect(repaired.stderr, repaired.stdout).toContain("ORBIT_UPDATE_FORWARD=yes");
    expect(treeSnapshot(built.dir), "Repair --plan changes nothing").toEqual(snap);
    const again = unattended(built.dir);
    expectForwardDone(again, built.dir, before, { runs: [killed, again] });
    // An ordinary update afterwards.
    const ordinary = unattended(built.dir);
    expect(ordinary.status, ordinary.stderr).toBe(0);
    expect(liveRecords(built.dir)).toEqual([]);
    expect(stagingNames(built.dir)).toEqual([]);
  });
});
