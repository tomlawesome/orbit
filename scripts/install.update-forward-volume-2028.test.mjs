// #2028 (update dead ends), changes after the review: which record's volume a forward run checks (R7), and the check
// before its start step. Written from the specification alone, before the change.
//
// Fixtures: a stopped rollback whose backup is gone ("the record in hand" names a volume, or none), beside another
// record that is no unfinished update (state `healthy`), older or newer; the folder whose only record is garbled; and
// folders where no one record led to the forward run (a record that fits neither image here beside the guard, or a
// stopped forward run's once a newer release is out), so every unfinished update's record counts as the one in hand.

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { imageRepository, scratchDir, terminalFailure, treeSnapshot } from "./install-test-support.mjs";
import { OLD_IMAGE, addRecord, makeGuard, stoppedFolder } from "./install-update-1988-fixture.mjs";
import { VOLUME, downDocker } from "./update-database-down-2028-fixture.mjs";
import {
  FOLDERS,
  NEW_IMAGE,
  REPRESENTATIVE,
  TO,
  backupRuns,
  buildTemplates,
  callLines,
  envImage,
  expectF4,
  expectForwardDone,
  expectUnchanged,
  forward,
  forwardRecords,
  isAppStart,
  newerBuild,
  recoveryCommands,
  unchangedView,
  writeRecord,
} from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

const GONE = "formerly_orbit-db-data";
const CHECK = (volume) => `Orbit's database volume, ${volume}, is missing or could not be checked`;
const OLDER = "20260101T101500Z";
// Later than the folder's own record, which carries the time of the run.
const NEWER = "20991224T101500Z";

/** A stopped rollback whose backup is gone, its record naming `volume` (null: none). */
function inHand(volume) {
  const folder = stoppedFolder();
  writeRecord(folder, { state: "rolling-back", step: "data", reached: "started", "database-volume": volume });
  makeGuard(folder.dir);
  renameSync(folder.backup, join(scratchDir("moved-2028v"), "moved.tar"));
  return folder;
}
const another = (dir, stamp, volume, state = "healthy") => addRecord(dir, stamp, { "from-image": OLD_IMAGE, "to-image": NEW_IMAGE, "to-version": TO, state, "database-volume": volume });
/** Refused before anything changed, naming `volume`. */
function expectRefused(result, dir, before, volume) {
  expect(result.stderr).toContain(CHECK(volume));
  expect(terminalFailure(result.stdout)).toMatch(/ action=retry( |$)/u);
  expectUnchanged(result, dir, before, { pulled: true });
  expect(forwardRecords(dir)).toEqual([]);
}

beforeAll(async () => {
  await buildTemplates();
});

describe("a forward run checks the volume of the record in hand (#2028)", () => {
  it.each([
    ["older", OLDER],
    ["newer", NEWER],
  ])("it names the volume that is there; another, %s, names one long gone: goes forward", (_label, stamp) => {
    const { dir } = inHand(VOLUME);
    another(dir, stamp, GONE);
    const before = treeSnapshot(dir);
    expectForwardDone(forward(dir), dir, before);
  });

  it.each([
    ["older", OLDER],
    ["newer", NEWER],
  ])("it names one that is gone; another, %s, names the one that is there: refused, naming its own", (_label, stamp) => {
    const { dir } = inHand(GONE);
    another(dir, stamp, VOLUME);
    const before = unchangedView(dir);
    expectRefused(forward(dir), dir, before, GONE);
  });
});

describe("a forward run carried on after a failure (#2028)", () => {
  it.each([
    ["older", OLDER],
    ["newer", NEWER],
  ])("the first record named the volume that is there; another, %s, names one long gone: goes forward", (_label, stamp) => {
    const { dir } = inHand(VOLUME);
    another(dir, stamp, GONE);
    expectF4(forward(dir, { FAKE_ENGINE_EXIT: "1" }), "files", dir);
    const result = forward(dir);
    expect(result.stderr).not.toContain(CHECK(GONE));
    expect(result.status, result.stderr).toBe(0);
    expect(envImage(dir)).toBe(NEW_IMAGE);
    expect(forwardRecords(dir)).toEqual([]);
  });
});

describe("a forward run with no volume in the record in hand (#2028)", () => {
  const without = [
    ["the record in hand names none", () => inHand(null).dir],
    ["the only unfinished record is garbled", () => REPRESENTATIVE.build().dir],
  ];

  it.each(without)("%s; another record names one long gone: goes forward", (_label, build) => {
    const dir = build();
    another(dir, OLDER, GONE);
    const before = treeSnapshot(dir);
    const result = forward(dir);
    expect(result.stderr).not.toContain(CHECK(GONE));
    expectForwardDone(result, dir, before);
  });

  it.each(without)("%s; another record names the one that is there: that one is checked, also before the containers and the start", (_label, build) => {
    const dir = build();
    another(dir, OLDER, VOLUME);
    const result = forward(dir, downDocker({ container: "running", VOLUME_GONE_AFTER_BACKUP: "1" }).env);
    expect(result.stderr).toContain(CHECK(VOLUME));
    expectF4(result, "start", dir);
    expect(callLines(result).filter(isAppStart)).toEqual([]);
  });
});

describe("the volume goes away after the forward run's backup (#2028)", () => {
  it("the start step stops before it starts anything, the forward record kept", () => {
    const { dir } = inHand(VOLUME);
    const result = forward(dir, downDocker({ container: "running", VOLUME_GONE_AFTER_BACKUP: "1" }).env);
    expect(backupRuns(result), "the backup was taken").not.toEqual([]);
    expect(result.stderr).toContain(CHECK(VOLUME));
    expectF4(result, "start", dir);
    expect(callLines(result).filter(isAppStart), "nothing started").toEqual([]);
  });
});

describe("a forward run no one record led to: every unfinished update's record counts as the one in hand (#2028)", () => {
  const ELSEWHERE = { "from-image": `${imageRepository}@sha256:${"7".repeat(64)}`, "to-image": `${imageRepository}@sha256:${"8".repeat(64)}`, "to-version": TO };
  /** A dead record in `state` that fits neither image here and names `volume`, beside a rollback's guard. */
  function unmatched(state, volume) {
    const folder = stoppedFolder();
    writeRecord(folder, { ...ELSEWHERE, state, "database-volume": volume, ...(state === "rolling-back" ? { step: "data", reached: "started" } : {}) });
    makeGuard(folder.dir);
    return folder;
  }

  it.each(["started", "committed", "backed-up", "rolling-back"])("a record `%s` names one that is gone: refused, nothing started", (state) => {
    const { dir } = unmatched(state, GONE);
    const before = unchangedView(dir);
    expectRefused(forward(dir), dir, before, GONE);
  });

  it("the volume it names cannot be looked up: refused, nothing started", () => {
    const { dir } = unmatched("started", VOLUME);
    const before = unchangedView(dir);
    expectRefused(forward(dir, { FAKE_VOLUME_LS_FAIL: "1" }), dir, before, VOLUME);
  });

  it("the volume it names is there: goes forward", () => {
    const { dir } = unmatched("started", VOLUME);
    const before = treeSnapshot(dir);
    expectForwardDone(forward(dir), dir, before);
  });

  it("a stopped forward run's record names one that is gone, and a newer release is out: refused, nothing started, the record kept", () => {
    const { dir } = inHand(VOLUME);
    expectF4(forward(dir, { FAKE_ENGINE_EXIT: "1" }), "files", dir);
    const record = join(dir, "orbit-install-backups", forwardRecords(dir)[0]);
    const text = readFileSync(record, "utf8");
    expect(text).toContain(`database-volume=${VOLUME}\n`);
    writeFileSync(record, text.replace(`database-volume=${VOLUME}\n`, `database-volume=${GONE}\n`));
    const before = unchangedView(dir);
    const result = forward(dir, newerBuild().env);
    expect(result.stderr).toContain(CHECK(GONE));
    expect(terminalFailure(result.stdout)).toMatch(/ action=retry( |$)/u);
    expectUnchanged(result, dir, before, { pulled: true });
  });

  it("of two that name one, the newest counts: gone, refused", () => {
    const { dir } = unmatched("started", VOLUME);
    addRecord(dir, NEWER, { ...ELSEWHERE, state: "committed", "database-volume": GONE });
    const before = unchangedView(dir);
    expectRefused(forward(dir), dir, before, GONE);
  });

  it("of two that name one, the newest counts: there, goes forward", () => {
    const { dir } = unmatched("started", VOLUME);
    addRecord(dir, OLDER, { ...ELSEWHERE, state: "committed", "database-volume": GONE });
    const before = treeSnapshot(dir);
    expectForwardDone(forward(dir), dir, before);
  });

  it.each(["rolled-back", "backing-up"])("a record `%s` is no unfinished update's: the one long gone it names does not refuse the run", (state) => {
    const { dir } = REPRESENTATIVE.build();
    another(dir, OLDER, GONE, state);
    const before = treeSnapshot(dir);
    expectForwardDone(forward(dir), dir, before);
  });
});

describe("a forward run beside an unfinished restore (#2028)", () => {
  const RECOVER = "bash scripts/restore.sh --recover";
  it.each([
    ["the usual folder", false],
    ["another folder", true],
  ])("the record's backup in %s: both of the restore's commands name the same backup folder", (_label, elsewhere) => {
    // A record that no longer matches the folder, so the forward run is reached, not the finishing of the rollback.
    const folder = FOLDERS.find(({ id }) => id === "rollback-stopped").build();
    const other = scratchDir("backups-2028v");
    if (elsewhere) {
      const backup = join(other, "orbit-20261127-101500.tar");
      writeFileSync(backup, "fake Orbit backup bundle\n", { mode: 0o600 });
      writeRecord(folder, { backup });
    }
    writeFileSync(join(folder.dir, ".orbit-restore-pending"), "restore in progress\n");
    const before = unchangedView(folder.dir);
    const result = forward(folder.dir);
    const setting = elsewhere ? `ORBIT_BACKUP_DIR=${other} ` : "";
    expectUnchanged(result, folder.dir, before, { pulled: true });
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${setting}${RECOVER}`]);
    expect(result.stderr).toContain("a restore of Orbit's data here did not finish either");
    expect(result.stderr).toContain(`(or ${setting}bash scripts/restore.sh --finish if Orbit is running the restored data)`);
  });
});
