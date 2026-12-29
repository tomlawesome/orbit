// #2028 (update dead ends), the forward run: cases the review of the built run
// found unpinned. Written from the design note (sections 2 "Decided here", 4
// "Checks" and "The steps", 6 "Forward") before their fix; expected to fail
// where the review found a fault.
// - A kill inside the engine's apply run (before and after its commit, before
//   its clean-up) leaves the engine's own staging folder; the same build's
//   next run must still end healthy, with that folder under a set-aside/.
// - A kill in step 6 after the guard is gone (before the stack's start, and
//   once it has been started): the next run ends healthy in one run, no F4.
// - The setting on a folder that has another way out (set aside, the hand
//   move of R5, restore-transaction): today's refusal unchanged and no "this
//   run is an ordinary update" line.
// - Two forward runs at once: the second, started while the first holds its
//   first step, refuses with the running-update line and changes nothing.
//
// Fixtures: update-forward-2028-fixture.mjs, its representative folder
// (record-unusable), and #1988's interrupted update for the other ways out.
//
// Choices made here, where the note gives no exact form:
// - The apply run's kill points are the engine's own SIGKILL points
//   (transaction-begun, before the commit; transaction-committed, after it),
//   with the run then killed while the fake docker holds
//   (FAKE_ENGINE_KILL_STAGE). That a staging folder other than the guard is
//   left is checked before the next run, so the test fails loudly if a kill
//   point stops leaving one.
// - Step 6's kill points are the fake holding on the start of the whole stack
//   (the start step's own, after the guard's removal), before it and once it
//   is done (FAKE_HANG_START_ALL). The fake's containers read as running
//   either way, so the two differ in which call the run was in.
// - "Byte for byte" for the engine's staging folder is every path under it,
//   with its mode and bytes, found under some set-aside/ by its path from the
//   staging folder's name down.
// - The restore-transaction folder is #1988's interrupted update whose copy of
//   the previous files is in an unmarked, signed staging folder's
//   rollback/original (#2010's shape).
// - The second run is the setting with no terminal; the first is held just
//   after it recorded step=stop, its forward record naming its live pid.

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { treeSnapshot } from "./install-test-support.mjs";
import { RUNNING_LINE, stagingFolder, stoppedFolder } from "./install-update-1988-fixture.mjs";
import {
  F4,
  GUARD,
  NEW_IMAGE,
  NOT_NEEDED,
  REPRESENTATIVE,
  STAGING,
  applyRuns,
  buildTemplates,
  changesMade,
  expectForwardDone,
  forward,
  forwardWrites,
  killedForward,
  said,
  stagingNames,
  unattended,
  unchangedView,
} from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 4, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

beforeAll(buildTemplates);

/** Forward killed at `marker`; the folder, the tree before, and the killed run. */
async function killedAt(env, marker) {
  const built = REPRESENTATIVE.build();
  const before = treeSnapshot(built.dir);
  const killed = await killedForward(built.dir, env, marker);
  expect(killed.signalSent, `the forward run reached the kill point\n${killed.stderr}`).toBe(true);
  return { built, before, killed };
}
const noF4 = (result) => said(result).filter((line) => F4()[0].test(line));

describe("install.sh --update, a forward run killed inside the engine's apply run (#2028 review)", () => {
  it.each([
    ["before its commit", "transaction-begun"],
    ["after its commit, before its clean-up", "transaction-committed"],
  ])("killed %s: the engine's staging folder is left; the same build's next run ends healthy with it under a set-aside/, byte for byte", async (_label, stage) => {
    const { built, before, killed } = await killedAt({ FAKE_ENGINE_KILL_STAGE: stage }, "hung-engine-killed");
    const left = stagingNames(built.dir).filter((name) => name !== GUARD);
    expect(left, "the killed engine left its staging folder").toHaveLength(1);
    const staged = Object.entries(treeSnapshot(built.dir)).filter(([path]) => path === `${left[0]}/` || path.startsWith(`${left[0]}/`));
    const again = unattended(built.dir);
    expect(noF4(again), "no F4").toEqual([]);
    expectForwardDone(again, built.dir, before, { runs: [killed, again] });
    const after = treeSnapshot(built.dir);
    const missing = staged.filter(([path, value]) => !Object.entries(after).some(([key, kept]) => key.endsWith(`set-aside/${path}`) && kept === value)).map(([path]) => path);
    expect(missing, "every path of the engine's staging folder under a set-aside/, with its mode and bytes").toEqual([]);
  });
});

describe("install.sh --update, a forward run killed in its start step after the guard is gone (#2028 review)", () => {
  it.each([
    ["before the stack's start", "before"],
    ["once the stack has been started", "after"],
  ])("killed %s: the same build's next run ends healthy in one run, no F4", async (_label, when) => {
    const { built, before, killed } = await killedAt({ FAKE_HANG_START_ALL: when }, "hung-start-all");
    expect(existsSync(join(built.dir, GUARD)), "the guard was already removed").toBe(false);
    const again = unattended(built.dir);
    expect(noF4(again), `no F4\n${said(again).join("\n")}`).toEqual([]);
    expectForwardDone(again, built.dir, before, { runs: [killed, again] });
  });
});

describe("ORBIT_UPDATE_FORWARD=yes on a folder with another way out (#2028 review)", () => {
  /** The same refusal with and without the setting (the folder's path written as <dir>), no NOT_NEEDED line, nothing touched. */
  function sameAsWithout(build) {
    const plain = build();
    const withSetting = build();
    const before = unchangedView(withSetting.dir);
    const without = unattended(plain.dir);
    const result = forward(withSetting.dir);
    const norm = (run, dir) => said(run).map((line) => line.replaceAll(dir, "<dir>"));
    expect(without.status, "today's run refuses").not.toBe(0);
    expect(said(result), "not the ordinary-update line").not.toContain(NOT_NEEDED);
    expect(result.status).toBe(without.status);
    expect(norm(result, withSetting.dir)).toEqual(norm(without, plain.dir));
    expect(unchangedView(withSetting.dir), "nothing touched").toEqual(before);
    expect(forwardWrites(result)).toEqual([]);
  }

  it("set aside (an interrupted update whose copy of the previous files is gone): today's refusal, no ordinary-update line", () => {
    sameAsWithout(() => {
      const folder = stoppedFolder();
      rmSync(folder.filesDir, { recursive: true, force: true });
      return folder;
    });
  });

  it("R5's hand move (a usable record beside a committed staging folder holding rollback/original): today's refusal, no ordinary-update line", () => {
    sameAsWithout(() => {
      const folder = stoppedFolder();
      stagingFolder(folder, { marker: true, original: true });
      return folder;
    });
  });

  it("restore-transaction (a usable record beside an unmarked, signed staging copy that names the record's to-image): today's refusal, no ordinary-update line", () => {
    sameAsWithout(() => {
      const folder = stoppedFolder();
      stagingFolder(folder, { marker: false, original: true });
      // Repair accepts only a copy that names the record's to-image (#2170); the previous files name the old one.
      const copied = join(folder.dir, STAGING, "rollback", "original", ".env-orbit");
      writeFileSync(copied, readFileSync(copied, "utf8").replace(/^ORBIT_IMAGE=.*$/mu, `ORBIT_IMAGE=${NEW_IMAGE}`), { mode: 0o600 });
      return folder;
    });
  });
});

describe("two forward runs at once (#2028 review)", () => {
  it("a second run started while the first holds its stop step: the running-update line naming the first, nothing changed", async () => {
    const built = REPRESENTATIVE.build();
    const first = await killedForward(built.dir, { FAKE_MV_HANG_RECORD_STEP: "stop" }, "hung-record-step", {
      whileHeld: (pid) => {
        const before = unchangedView(built.dir);
        const second = forward(built.dir);
        return { pid, before, second, after: unchangedView(built.dir) };
      },
    });
    expect(first.signalSent, `the first run reached its stop step\n${first.stderr}`).toBe(true);
    const { pid, before, second, after, error } = first.held ?? {};
    expect(error, String(error)).toBeUndefined();
    expect(second.status, second.stderr).not.toBe(0);
    expect(said(second), said(second).join("\n")).toContain(RUNNING_LINE(pid));
    expect(changesMade(second), "no container started or stopped, no apply, backup or restore").toEqual([]);
    expect(applyRuns(second)).toEqual([]);
    expect(forwardWrites(second), "no forward record written").toEqual([]);
    expect(after, "the folder as the first run held it").toEqual(before);
  });
});
