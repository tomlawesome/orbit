// #2050: a rollback whose previous version will not come up. Written from the
// design call in the issue (sections 2 to 5) alone, before the change; expected
// to fail until it is built. Once the undo is complete (the files back, the data
// restored or never touched, the guard gone, the deferred added file moved), a
// failed start of the previous version closes the record as a complete rollback
// does: `result=not-ready`, lines N1/N1p and N2 to N5, the way out is Repair,
// and the next update is an ordinary one.
//
// Fixtures: install-update-1987-fixture.mjs (v1.1.0 installed, updated to
// v1.2.0 by the real engine against the fake docker) for first rollbacks, and
// install-update-1988-fixture.mjs (a real update killed while the new build
// starts, shaped into a dead `rolling-back` or `committed` record) for finishing
// runs and the put-back.
//
// Choices made here, where the issue gives no exact form:
// - "Never ready" in a run that updates first is the fixtures' 503 answer for
//   the previous build with a 3 s limit; the new build's container has exited
//   (its gate ends at once). In a finishing run or a put-back, which updates
//   nothing, the previous build's container has exited instead, so the gate
//   ends at once ("the previous version stopped before it was ready").
// - Test 3's causes that the fake could not make on its own use three knobs
//   added to the fake docker for this suite: FAKE_COMPOSE_START_ALL_FAIL (the
//   start of the whole stack fails), FAKE_PROBE_FAIL_AFTER_START_ALL (a probe
//   fails once that start has run) and FAKE_START_ALL_HOOK (a command run at
//   it, test 11's read-only dated folder). In an update run the only start of
//   the whole stack is the rollback's step 5. The fifth gate message of
//   section 3 (not the previous build) is checked too.
// - Test 2's "new version never started" is an update whose Compose
//   configuration fails before the start (FAKE_COMPOSE_CONFIG_FAIL), as the
//   #1987 restore-script suite makes it.
// - Test 6's put-back folder is the #1988 interrupted update, its record set
//   to `committed` and its backup removed.
// - Test 9's signal is SIGTERM during the new build's gate (its probe held),
//   so it is pending through the whole rollback, its gate included.
// - Test 10 pins today's lines and outcome; test 11's next run closes the
//   record with the previous version still not starting (N1).
// - Test 13 pins update_app_gate's text by its SHA-256 at b6bb22ee9, and the
//   time-limit lines by their text.

import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { recognisedVolume, repositoryRoot, runInstallSignalled, scratchDir } from "./install-test-support.mjs";
import {
  AGAIN_LINE,
  FROM,
  NEW_IMAGE,
  NOT_READY_N1,
  NOT_READY_N1P,
  NOT_READY_N4,
  NOT_READY_N5,
  OLD_IMAGE,
  REPAIR_LINE,
  TO,
  answer,
  backupPathOf,
  callIndex,
  callLines,
  envImage,
  expectAppStoppedDatabaseLeft,
  expectNotReadyLines,
  expectNotReadyRollback,
  expectStoppedLines,
  installed,
  isStackStart,
  leftoverRecords,
  lines,
  listAll,
  orbitLines,
  planOf,
  recordLeft,
  restoreRuns,
  rollbackLineOf,
  update,
  updateEnv,
} from "./install-update-1987-fixture.mjs";
import {
  GUARD,
  backupRuns,
  buildInterruptedTemplate,
  isApplyRun,
  makeGuard,
  restoreCalls,
  stagingNames,
  stoppedFolder,
  updateDetached,
  updateRecords,
  writeRecord,
} from "./install-update-1988-fixture.mjs";
import { NOT_NEEDED } from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

beforeAll(buildInterruptedTemplate);

// --- the folders and settings ---------------------------------------------------------------

const VOLUME = recognisedVolume("orbit", OLD_IMAGE).volume;
const STARTING = answer(503, { status: "starting", service: "orbit" });
const EXITED = { status: "exited", exitCode: 1 };
const appFacts = (byImage) => ({ FAKE_CONTAINERS: JSON.stringify({ "orbit-app": { status: "running", byImage } }) });
/** An update whose new build's container has exited, and whose previous build answers 503 until the 3 s limit. */
const PREVIOUS_NEVER_READY = { ...appFacts({ [NEW_IMAGE]: EXITED }), FAKE_HEALTH_ANSWERS: JSON.stringify({ [OLD_IMAGE]: [STARTING] }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "3" };
/** A run that updates nothing (a finishing run, a put-back): the previous build's container has exited. */
const PREVIOUS_STOPS = appFacts({ [OLD_IMAGE]: EXITED });
const NEW_FAILED = `Orbit installer: the update to ${TO} failed: Orbit stopped before it was ready.`;
const TIMEOUT_TEXT = "the previous version did not report ready within 3 s";
const STOPPED_TEXT = "the previous version stopped before it was ready";
const ROLLBACK_DB_LEFT = "stopped, except the database";
const FINISHES = "finishes putting the previous version back";
const EITHER = "this time either";
const FINISHING_TERMINAL = /^phase=backup component=backup state=failed /u;

/** A copy of the #1988 stopped folder whose record is a dead `rolling-back` one at `step`, with `reached`. */
function rollingBack({ step, reached = "started", guard = false }) {
  const folder = stoppedFolder();
  writeRecord(folder, { state: "rolling-back", step, reached, "database-volume": VOLUME });
  if (guard) makeGuard(folder.dir);
  return folder;
}
const unattended = (folder, extra = {}) => updateDetached(folder.dir, { TZ: "UTC", ...extra });
const said = (result) => orbitLines(result.stderr);
const datedEntries = (dir) => listAll(join(dir, "orbit-install-backups"));
const exactBackups = (result) => backupRuns(result).filter((line) => line.trim() === "backup.sh");

/** The folder a closed rollback leaves: no record, no files/, no update-added.list, no staging entry; the backup kept. */
function expectClosed(dir, backup) {
  expect(leftoverRecords(dir), "no update-record and no files/").toEqual([]);
  expect(datedEntries(dir).filter((path) => path.endsWith("update-added.list")), "no update-added.list").toEqual([]);
  expect(stagingNames(dir), "no staging entry, no guard").toEqual([]);
  if (backup) expect(existsSync(backup), "the backup is kept").toBe(true);
  expect(envImage(dir)).toBe(OLD_IMAGE);
}

/** An ordinary update: one plan line, a new backup, an apply run; never the finishing run's words. */
function expectOrdinaryUpdate(result) {
  planOf(result.stdout);
  expect(exactBackups(result), "a new backup").toHaveLength(1);
  expect(callLines(result).some(isApplyRun), "the engine's apply run").toBe(true);
  expect(result.stderr).not.toContain(FINISHES);
  expect(result.stderr).not.toContain(EITHER);
}

/** Test 1's folder: an update rolled back whose previous version never became ready, closed. */
function closedAfterFirst() {
  const dir = installed();
  const result = update(dir, PREVIOUS_NEVER_READY);
  expect(result.status, result.stderr).toBe(1);
  expect(rollbackLineOf(result.stdout)).toMatch(/^update rollback result=not-ready /u);
  return { dir, first: result, backup: backupPathOf(result.stdout) };
}

// --- 1 to 3: a first rollback --------------------------------------------------------------

describe("#2050: an update's rollback whose previous version does not start closes its record", () => {
  it("1: the gate failed, the previous version never ready (reached=started): result=not-ready, data restored, N2 to N5, the record closed, the backup and update-added/ kept, orbit-app stopped and orbit-db left, one restore", () => {
    const dir = installed();
    // An added path, so the rollback fills update-added/.
    rmSync(join(dir, "scripts", "end-maintenance.sh"));
    const result = update(dir, PREVIOUS_NEVER_READY);
    expect(result.status, result.stderr).toBe(1);
    const backup = expectNotReadyRollback(result, { data: "restored", terminal: /^phase=application component=application state=failed /u });
    expectNotReadyLines(result, { first: NEW_FAILED, whatFailed: TIMEOUT_TEXT, data: "restored", backup, containers: ROLLBACK_DB_LEFT });
    expectClosed(dir, backup);
    expect(datedEntries(dir).filter((path) => /^[^/]+\/update-added\/scripts\/end-maintenance\.sh$/u.test(path)), "update-added/ kept").toHaveLength(1);
    expect(restoreRuns(result), "one restore").toHaveLength(1);
    const calls = callLines(result);
    expectAppStoppedDatabaseLeft(result, callIndex(calls, isStackStart, callIndex(calls, (line) => line.startsWith("restore.sh "))));
  });

  it.each([
    ["the services' stop fails", { FAKE_COMPOSE_STOP_SERVICES_FAIL: "1" }],
    ["the services cannot be listed", { FAKE_COMPOSE_SERVICES_FAIL: "1" }],
  ])("1a (#1990): as test 1, but %s: containers=unknown, Orbit may still be running, never `stopped` or `not running`", (_label, env) => {
    const dir = installed();
    const result = update(dir, { ...PREVIOUS_NEVER_READY, ...env });
    expect(result.status, result.stderr).toBe(1);
    const backup = expectNotReadyRollback(result, { data: "restored", containers: "unknown" });
    expectNotReadyLines(result, { first: NEW_FAILED, whatFailed: TIMEOUT_TEXT, data: "restored", backup, containers: "may still be running" });
    expect(result.stderr).not.toContain("Orbit is stopped.");
    expectClosed(dir, backup);
  });

  it("1b: the `rolled-back` write succeeds but the record's removal fails: result=not-ready, N1 to N5 as test 1, the record reads rolled-back, no files/, no update-added.list, and a following update is ordinary", () => {
    const dir = installed();
    rmSync(join(dir, "scripts", "end-maintenance.sh"));
    const result = update(dir, { ...PREVIOUS_NEVER_READY, FAKE_RM_RECORD_FAIL: "1" });
    expect(result.status, result.stderr).toBe(1);
    const backup = expectNotReadyRollback(result, { data: "restored", terminal: /^phase=application component=application state=failed /u });
    expectNotReadyLines(result, { first: NEW_FAILED, whatFailed: TIMEOUT_TEXT, data: "restored", backup, containers: ROLLBACK_DB_LEFT });
    expect(result.stderr).not.toContain("could not be put back");
    expect(result.stderr).not.toContain("run the update again");
    expect(recordLeft(dir).state, "the record reads rolled-back").toBe("rolled-back");
    expect(datedEntries(dir).filter((path) => /(^|\/)files(\/|$)/u.test(path)), "no files/").toEqual([]);
    expect(datedEntries(dir).filter((path) => path.endsWith("update-added.list")), "no update-added.list").toEqual([]);
    expect(existsSync(backup), "the backup is kept").toBe(true);
    expect(envImage(dir)).toBe(OLD_IMAGE);
    const next = update(dir, PREVIOUS_NEVER_READY);
    expectOrdinaryUpdate(next);
    expect(next.stderr).not.toContain("record-unusable");
    expect(next.stderr).not.toContain("can be neither carried on nor undone");
  });

  it("2: the new version never started (reached=committed): data=unchanged, N2 without the bracket, `Data: not changed by the update; the backup is <path>`, no restore, the record closed", () => {
    const dir = installed();
    const result = update(dir, { FAKE_COMPOSE_CONFIG_FAIL: "1", FAKE_HEALTH_ANSWERS: JSON.stringify({ [OLD_IMAGE]: [STARTING] }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "3" });
    expect(result.status, result.stderr).toBe(1);
    const backup = expectNotReadyRollback(result, { data: "unchanged" });
    expectNotReadyLines(result, { whatFailed: TIMEOUT_TEXT, data: "unchanged", backup });
    expect(restoreRuns(result), "no restore").toEqual([]);
    expectClosed(dir, backup);
  });

  it.each([
    ["the gate's time limit", PREVIOUS_NEVER_READY, TIMEOUT_TEXT],
    ["a container that exits", appFacts({ [NEW_IMAGE]: EXITED, [OLD_IMAGE]: EXITED }), STOPPED_TEXT],
    ["`compose start` failing", { ...appFacts({ [NEW_IMAGE]: EXITED }), FAKE_COMPOSE_START_ALL_FAIL: "1" }, "the previous version's containers could not be started"],
    ["the database not answering after the start", { ...appFacts({ [NEW_IMAGE]: EXITED }), FAKE_PROBE_FAIL_AFTER_START_ALL: "orbit-db", ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "3" }, "the previous version's database did not answer after the start"],
    ["the container not running the previous build", { ...appFacts({ [NEW_IMAGE]: EXITED }), FAKE_CONTAINER_IMAGE_IDS: JSON.stringify({ [OLD_IMAGE]: `sha256:${"9".repeat(64)}` }) }, "the previous version's container is not running the previous build"],
  ])("3: %s: its own words in N2, result=not-ready, the record closed", (_cause, knobs, whatFailed) => {
    const dir = installed();
    const result = update(dir, knobs);
    expect(result.status, result.stderr).toBe(1);
    const backup = expectNotReadyRollback(result, { data: "restored" });
    expectNotReadyLines(result, { first: NEW_FAILED, whatFailed, data: "restored", backup });
    expectClosed(dir, backup);
  });
});

// --- 4 to 6: a finishing run, a put-back ---------------------------------------------------

describe("#2050: a finishing run whose previous version does not start closes the record", () => {
  it.each([
    ["stop", "committed"],
    ["files", "committed"],
    ["containers", "committed"],
    ["health", "committed"],
    ["health", "started"],
  ])("4: a dead record at step=%s, reached=%s: no question, no restore, N1 then N2 to N5, the record gone", (step, reached) => {
    const folder = rollingBack({ step, reached });
    const result = unattended(folder, PREVIOUS_STOPS);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).not.toContain("[yes/N]");
    expect(restoreCalls(result), "no restore").toEqual([]);
    const data = reached === "started" ? "restored" : "unchanged";
    expectNotReadyRollback(result, { data, backup: folder.backup, terminal: FINISHING_TERMINAL });
    expectNotReadyLines(result, { first: NOT_READY_N1, whatFailed: STOPPED_TEXT, data, backup: folder.backup, containers: ROLLBACK_DB_LEFT });
    expect(updateRecords(folder.dir), "the record is gone").toEqual([]);
    expectClosed(folder.dir, folder.backup);
  });

  it("5: a finishing run that restores (reached=started, step=files, consent given): one restore, N1, the record gone, no guard", () => {
    const folder = rollingBack({ step: "files", guard: true });
    const result = unattended(folder, { ORBIT_FINISH_ROLLBACK: "yes", ...PREVIOUS_STOPS });
    expect(result.status, result.stderr).toBe(1);
    expect(restoreRuns(result), "one restore").toHaveLength(1);
    expectNotReadyRollback(result, { data: "restored", backup: folder.backup, terminal: FINISHING_TERMINAL });
    expectNotReadyLines(result, { first: NOT_READY_N1, whatFailed: STOPPED_TEXT, data: "restored", backup: folder.backup });
    expect(updateRecords(folder.dir)).toEqual([]);
    expect(stagingNames(folder.dir), "no guard").toEqual([]);
    expectClosed(folder.dir, folder.backup);
  });

  it("6: a put-back (#2028 case 5: record `committed`, its backup gone), the previous version never ready: N1p, the record gone", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "committed" });
    rmSync(folder.backup);
    const result = unattended(folder, PREVIOUS_STOPS);
    expect(result.status, result.stderr).not.toBe(0);
    expect(rollbackLineOf(result.stdout)).toMatch(/^update rollback result=not-ready /u);
    // The put-back's opening line, printed before the rollback runs, is unchanged and still names the update: the
    // "never run the update again" check covers the lines from N1p on.
    const fromN1p = said(result).slice(said(result).indexOf(NOT_READY_N1P));
    expectNotReadyLines(result, { first: NOT_READY_N1P, whatFailed: STOPPED_TEXT, data: "unchanged", backup: folder.backup, said: fromN1p });
    expect(updateRecords(folder.dir), "the record is gone").toEqual([]);
    expectClosed(folder.dir, null);
  });
});

// --- 7 to 12: what comes after the close ---------------------------------------------------

describe("#2050: after the close, the update is an ordinary one", () => {
  it("7: no loop: a second update takes a new backup and runs the engine; never ready again, it closes again; a third is again ordinary", () => {
    const { dir, backup } = closedAfterFirst();
    const second = update(dir, PREVIOUS_NEVER_READY);
    expect(second.status, second.stderr).toBe(1);
    expectOrdinaryUpdate(second);
    expect(backupPathOf(second.stdout), "a new backup").not.toBe(backup);
    expect(rollbackLineOf(second.stdout)).toMatch(/^update rollback result=not-ready /u);
    expect(leftoverRecords(dir), "no record left").toEqual([]);
    const third = update(dir, PREVIOUS_NEVER_READY);
    expectOrdinaryUpdate(third);
    expect(leftoverRecords(dir)).toEqual([]);
  });

  it("8: a second update with a healthy new version ends updated, exit 0", () => {
    const { dir } = closedAfterFirst();
    const second = update(dir);
    expect(second.status, second.stderr).toBe(0);
    expectOrdinaryUpdate(second);
    expect(envImage(dir)).toBe(NEW_IMAGE);
    expect(leftoverRecords(dir)).toEqual([]);
  });

  it("9: a signal during the gate: the record is still closed, the exit status is the signal's", async () => {
    const dir = installed();
    const stateDir = scratchDir("state-2050");
    const result = await runInstallSignalled(
      dir,
      updateEnv({
        ...PREVIOUS_NEVER_READY,
        FAKE_CONTAINERS: JSON.stringify({}),
        FAKE_HANG_PROBE_FOR_IMAGE: JSON.stringify({ [NEW_IMAGE]: "orbit-app" }),
        FAKE_STATE_DIR: stateDir,
        FAKE_MV_LOG: join(scratchDir("mvlog-2050"), "mv.jsonl"),
      }),
      { signal: "SIGTERM", marker: "hung-probe", args: ["--plain", "--update"] },
    );
    expect(result.signalSent).toBe(true);
    expect(result.status, "the signal's status").toBe(143);
    expect(rollbackLineOf(result.stdout)).toMatch(/^update rollback result=not-ready files=restored containers=stopped data=restored /u);
    expect(lines(result.stdout)).toContain(`recovery-command: ${REPAIR_LINE}`);
    expect(said(result).slice(-2)).toEqual([NOT_READY_N4, NOT_READY_N5]);
    expectClosed(dir);
  });

  it("10: unchanged: the guard that cannot be removed keeps the record at health and today's lines, the update named again", () => {
    const dir = installed();
    const result = update(dir, { ...appFacts({ [NEW_IMAGE]: EXITED }), FAKE_RM_GUARD_PARTIAL: "1" });
    expect(result.status).toBe(1);
    const backup = backupPathOf(result.stdout);
    expect(rollbackLineOf(result.stdout)).toBe(`update rollback result=incomplete files=restored containers=stopped data=restored backup=${backup}`);
    expectStoppedLines(result, {
      message: "Orbit stopped before it was ready",
      whatFailed: `the "do not start" guard, ${join(dir, GUARD)}, could not be removed`,
      files: "the previous version's",
      containers: ROLLBACK_DB_LEFT,
      data: `restored from ${backup}`,
      command: REPAIR_LINE,
    });
    expect(recordLeft(dir)).toMatchObject({ state: "rolling-back", step: "health" });
    expect(said(result)).not.toContain(NOT_READY_N4);
  });

  it("10: unchanged: the added file that will not move keeps the record at health and today's lines, the update named again", () => {
    const dir = installed();
    // A folder with no scripts/restore.sh: the update adds it, and the rollback moves it aside only after its restore.
    rmSync(join(dir, "scripts", "restore.sh"));
    const result = update(dir, { ...appFacts({ [NEW_IMAGE]: EXITED }), FAKE_MV_FAIL_ADDED: "1" });
    expect(result.status).toBe(1);
    expect(rollbackLineOf(result.stdout)).toMatch(/^update rollback result=incomplete /u);
    expect(said(result).join("\n")).toContain("scripts/restore.sh, could not be moved out of the folder");
    expect(said(result).at(-1)).toBe(AGAIN_LINE);
    expect(recordLeft(dir)).toMatchObject({ state: "rolling-back", step: "health" });
    expect(said(result)).not.toContain(NOT_READY_N4);
  });

  it.skipIf(process.geteuid?.() === 0)("11: the record cannot be removed at the close (the dated folder read-only for the step): result=incomplete, today's lines, the record kept; the next run closes it", () => {
    const dir = installed();
    const root = join(dir, "orbit-install-backups");
    let result;
    try {
      result = update(dir, { ...PREVIOUS_NEVER_READY, FAKE_START_ALL_HOOK: "chmod 0500 orbit-install-backups/*/" });
    } finally {
      for (const stamp of readdirSync(root)) chmodSync(join(root, stamp), 0o700);
    }
    expect(result.status).toBe(1);
    expect(rollbackLineOf(result.stdout)).toMatch(/^update rollback result=incomplete files=restored containers=stopped data=restored /u);
    expect(said(result).some((line) => line.startsWith(`Orbit installer: the previous version, ${FROM}, could not be put back: `)), said(result).join("\n")).toBe(true);
    expect(said(result).at(-1)).toBe(AGAIN_LINE);
    expect(recordLeft(dir)).toMatchObject({ state: "rolling-back", step: "health" });
    const next = updateDetached(dir, { TZ: "UTC", ...PREVIOUS_STOPS });
    expect(next.status, next.stderr).toBe(1);
    expect(said(next)).toContain(NOT_READY_N1);
    expect(rollbackLineOf(next.stdout)).toMatch(/^update rollback result=not-ready /u);
    expect(updateRecords(dir), "the record is gone").toEqual([]);
  });

  it("12: ORBIT_UPDATE_FORWARD=yes after the close: the \"no unfinished update here needs it\" line and an ordinary update", () => {
    const { dir } = closedAfterFirst();
    const result = updateDetached(dir, { ORBIT_UPDATE_FORWARD: "yes" });
    expect(result.status, result.stderr).toBe(0);
    expect(said(result)).toContain(NOT_NEEDED);
    expectOrdinaryUpdate(result);
    expect(lines(result.stdout).filter((line) => line.startsWith("update forward ")), "no forward run").toEqual([]);
    expect(envImage(dir)).toBe(NEW_IMAGE);
  });
});

// --- 13: the source guard ------------------------------------------------------------------

describe("#2050: the gate and the time limits are untouched", () => {
  const source = readFileSync(join(repositoryRoot, "scripts", "install.sh"), "utf8");

  it("13: update_app_gate is as it was at b6bb22ee9", () => {
    const start = source.indexOf("\nupdate_app_gate() {\n") + 1;
    expect(start).toBeGreaterThan(0);
    const end = source.indexOf("\n}\n", start) + 3;
    expect(createHash("sha256").update(source.slice(start, end)).digest("hex")).toBe("94d8fe89c3dc5b007cab6512b76561ee32a56ca190952610c9157880a8adcb79");
  });

  it("13: the time limits: 180 s by default, the poll 2 s, 300 s for a finishing run and a put-back, 60 s for the readiness check", () => {
    const all = source.split("\n");
    expect(all).toContain('readiness_timeout_seconds="${ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS:-180}"');
    expect(all).toContain('app_readiness_timeout_seconds="$readiness_timeout_seconds"');
    expect(all).toContain('readiness_poll_seconds="${ORBIT_INSTALLER_POLL_INTERVAL_SECONDS:-2}"');
    expect(all).toContain("readonly update_readiness_timeout_seconds=60");
    expect(all.filter((line) => /app_readiness_timeout_seconds=/u.test(line)).map((line) => line.trim())).toEqual([
      'app_readiness_timeout_seconds="$readiness_timeout_seconds"',
      '[[ -n "${ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS:-}" ]] || app_readiness_timeout_seconds=300',
      '[[ -n "${ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS:-}" ]] || app_readiness_timeout_seconds=300',
    ]);
  });
});
