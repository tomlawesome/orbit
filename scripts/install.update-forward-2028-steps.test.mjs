// #2028 (update dead ends), the forward run's steps: a run killed at each step
// (and between the engine's commit and the rename of `files`) is carried on by
// the next run of the same build with no question; a newer build shows the
// screen again; a failure at each step leaves Orbit stopped with F4 and the
// next run finishes; a forward record damaged at each step is a no-way-back
// state again. Written from the design note (sections 2 "Decided here", 4
// "The record" and "The steps", 5 F4 and "Carried on", 6 "Forward") alone,
// before the change; expected to fail until it is built.
//
// Fixtures: update-forward-2028-fixture.mjs, on its representative folder
// (record-unusable: no guard, no usable record, Orbit stopped).
//
// Choices made here, where the note gives no exact form:
// - A kill point is the fake `mv` holding the run just after it moved a
//   forward record with step=<step> into place (FAKE_MV_HANG_RECORD_STEP), so
//   the step is recorded and its action not yet done; between the engine's
//   commit and the rename of `files` is the engine stand-in hanging after its
//   commit (FAKE_ENGINE_HANG_AFTER). The killed run's stale deploy lock is
//   cleared before the next run (see the fixture's header).
// - "Run again with the same build" is a plain run, with no setting and no
//   terminal: a forward record of the same build is carried on without a new
//   consent. It prints the "Carried on" line naming the step it resumes.
// - "Run again with a newer build" is a run with the setting and v1.3.0's
//   manifest: the screen (F2's second and third lines; its first names
//   whichever code the stopped forward run reads as), then every step from
//   `stop`, healthy on v1.3.0.
// - The failure injected at each step: stop, the stack's stop fails; guard,
//   the guard cannot be moved into place; set-aside, every name `.2` to `.9`
//   under the other record's set-aside/ is taken (removed before the next
//   run); files, the engine's apply run fails; backup, backup.sh fails; start,
//   orbit-app on X's image exits. A failed backup.sh is not the one backup:
//   after a backup failure the one backup is read from the next run alone.
// - "Guard present from step 2" is checked on failures from set-aside on (a
//   failure in the guard step leaves no guard to see); it is the forward
//   guard in its exact shape.
// - A forward record damaged at each step: the killed run's record garbled,
//   then a plain run gives F1 for record-unusable or guard-alone and changes
//   nothing, then a run with the setting shows the screen and ends healthy.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { treeSnapshot } from "./install-test-support.mjs";
import {
  CARRIED_ON,
  F2,
  NEW_IMAGE,
  PROMPT_TAIL,
  REPRESENTATIVE,
  STEPS,
  buildTemplates,
  expectAppNotRunningAtEnd,
  expectF1,
  expectF4,
  expectForwardDone,
  expectForwardGuard,
  expectScreen,
  expectUnchanged,
  forward,
  forwardRecords,
  forwardSteps,
  garbled,
  killedForward,
  listAll,
  newerBuild,
  said,
  unattended,
  unchangedView,
} from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 4, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

beforeAll(buildTemplates);

const KILL_POINTS = [
  ...STEPS.map((step) => [`its ${step} step`, step, { FAKE_MV_HANG_RECORD_STEP: step }, "hung-record-step"]),
  ["between the engine's commit and the rename of files", "files", { FAKE_ENGINE_HANG_AFTER: "1" }, "hung-engine"],
];
const stepsSeen = (result) => forwardSteps(result).filter((step) => step !== "done");
const recordPathOf = (dir) => join(dir, "orbit-install-backups", forwardRecords(dir)[0]);

/** A forward run of the representative folder, killed at `marker`; returns the folder, the tree before, and the killed run. */
async function killedAt(env, marker) {
  const built = REPRESENTATIVE.build();
  const before = treeSnapshot(built.dir);
  const killed = await killedForward(built.dir, env, marker);
  expect(killed.signalSent, `the forward run reached the kill point\n${killed.stderr}`).toBe(true);
  expect(forwardRecords(built.dir), "the killed run left its forward record").toHaveLength(1);
  expectAppNotRunningAtEnd(killed);
  return { built, before, killed };
}

describe("install.sh --update, a forward run killed at each step, then run again (#2028 forward)", () => {
  it.each(KILL_POINTS)("killed at %s; the same build carries it on with no question and ends healthy, nothing lost", async (_label, step, env, marker) => {
    const { built, before, killed } = await killedAt(env, marker);
    const again = unattended(built.dir);
    expect(said(again), "the carried-on line").toEqual(expect.arrayContaining([expect.stringMatching(CARRIED_ON(step))]));
    expect(again.stderr + again.stdout, "no question").not.toContain(PROMPT_TAIL);
    expect(said(again).filter((line) => F2([REPRESENTATIVE.code])[1].test(line)), "no screen").toEqual([]);
    expect(stepsSeen(again)[0], "carried on from the step it stopped at").toBe(step);
    expectForwardDone(again, built.dir, before, { runs: [killed, again] });
  });

  it("killed in its files step, then run with a newer build: the screen again, every step from the top, healthy on the newer build", async () => {
    const { built, before, killed } = await killedAt({ FAKE_MV_HANG_RECORD_STEP: "files" }, "hung-record-step");
    const newer = newerBuild();
    const again = forward(built.dir, newer.env);
    const [, second, third] = F2([REPRESENTATIVE.code], newer.version);
    const lines = said(again);
    const at = lines.findIndex((line) => second.test(line));
    expect(at, `the screen for ${newer.version}\n${lines.join("\n")}`).toBeGreaterThan(0);
    expect(lines[at + 1]).toMatch(third);
    expect(lines.filter((line) => line.startsWith("Orbit installer: Continuing the fresh install ")), "not carried on").toEqual([]);
    expect(stepsSeen(again), "every step from the top").toEqual(STEPS);
    expectForwardDone(again, built.dir, before, { runs: [killed, again], to: newer.version, image: newer.image });
  });
});

/** The other record's dated folder (the one update-added.list stands in), relative to the install folder. */
function otherDatedFolder(dir) {
  const list = listAll(join(dir, "orbit-install-backups")).find((path) => /^[^/]+\/update-added\.list$/u.test(path));
  expect(list, "the representative folder holds update-added.list").toBeDefined();
  return join(dir, "orbit-install-backups", dirname(list));
}

const FAILURES = [
  ["stop", "the stack's stop fails", () => ({ env: { FAKE_COMPOSE_STOP_ALL_FAIL: "1" } })],
  ["guard", "the guard cannot be moved into place", () => ({ env: { FAKE_MV_FAIL_GUARD: "1" } })],
  [
    "set-aside",
    "every free name under the other record's set-aside/ is taken",
    (dir) => {
      const setAside = join(otherDatedFolder(dir), "set-aside");
      mkdirSync(setAside, { recursive: true });
      const taken = ["update-added.list", ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `update-added.list.${n}`)].map((name) => join(setAside, name));
      for (const path of taken) writeFileSync(path, "taken\n", { mode: 0o600 });
      return { env: {}, undo: () => rmSync(setAside, { recursive: true, force: true }) };
    },
  ],
  ["files", "the engine's apply run fails", () => ({ env: { FAKE_ENGINE_EXIT: "1" } })],
  ["backup", "backup.sh fails", () => ({ env: { FAKE_BACKUP_EXIT: "1" } })],
  ["start", "orbit-app on X's image exits", () => ({ env: { FAKE_CONTAINERS: JSON.stringify({ "orbit-app": { status: "running", byImage: { [NEW_IMAGE]: { status: "exited", exitCode: 1 } } } }) } })],
];

describe("install.sh --update, a failure injected at each forward step (#2028 forward)", () => {
  it.each(FAILURES)("%s (%s): F4, exit not 0, the record kept, the guard from step 2; the next run finishes", (step, _label, inject) => {
    const built = REPRESENTATIVE.build();
    const before = treeSnapshot(built.dir);
    const { env, undo } = inject(built.dir);
    const failed = forward(built.dir, env);
    // #1990: a stop that failed is not called stopped, and nothing had been moved up to the set-aside step's own failure.
    expectF4(failed, step, built.dir, { stopped: step !== "stop", aside: STEPS.indexOf(step) > STEPS.indexOf("set-aside") });
    expectAppNotRunningAtEnd(failed);
    if (STEPS.indexOf(step) >= STEPS.indexOf("set-aside")) expectForwardGuard(built.dir);
    undo?.();
    const again = unattended(built.dir);
    expectForwardDone(again, built.dir, before, { runs: step === "backup" ? [again] : [failed, again] });
  });
});

describe("install.sh --update, a forward record damaged at each step (#2028 forward)", () => {
  it.each(STEPS.map((step) => [step]))("damaged at its %s step: refused as record-unusable or guard-alone, unchanged; then consent again and healthy", async (step) => {
    const { built, before, killed } = await killedAt({ FAKE_MV_HANG_RECORD_STEP: step }, "hung-record-step");
    const recordPath = recordPathOf(built.dir);
    garbled({ recordPath });
    expect(existsSync(recordPath)).toBe(true);
    // Every backup that stands after the kill (the killed run's own, where it reached its backup step) is kept.
    const backupsAfterKill = Object.entries(treeSnapshot(built.dir)).filter(([path]) => path.startsWith("backups/"));
    const held = unchangedView(built.dir);
    const refused = unattended(built.dir);
    expectUnchanged(refused, built.dir, held);
    expectF1(refused, ["record-unusable", "guard-alone"]);
    const done = forward(built.dir);
    expectScreen(said(done), ["record-unusable", "guard-alone"]);
    expect(stepsSeen(done), "every step from the top").toEqual(STEPS);
    // Damaged at start, the killed run had taken its backup; the run from the top takes its own (spec: "the steps from
    // the top").
    expectForwardDone(done, built.dir, before, { runs: [killed, done], backups: step === "start" ? 2 : 1 });
    const now = treeSnapshot(built.dir);
    expect(backupsAfterKill.filter(([path, value]) => now[path] !== value).map(([path]) => path), "no earlier backup removed or changed").toEqual([]);
  });
});
