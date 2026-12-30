// #2028 (update dead ends), "the backup is there but cannot be used": the record holds the backup's hash, a backup
// proved changed is a way out of its own, and a forward run never starts on an empty database. Written from the
// specification's behaviours 2.1 to 2.8 alone, before the change. Expected to fail until it is built: 2.1, 2.3, 2.4,
// 2.6's new line and 2.7. The rest must stay as it is and passes today.
//
// Fixtures: the #1988 interrupted update (`stoppedFolder`, record `started`, a real backup beside it), its record's
// state set as each case says. The hash line is written by the test (the SHA-256 of the backup's original bytes) and
// the file then altered, so these cases do not depend on 2.1 being built. "Altered" is one byte changed in place.
//
// Choices made here, where the specification gives no exact form:
// - A path that needs no quoting is the same shell-quoted, so the paths are matched as they are.
// - "The hash cannot be taken" is a `sha256sum` that fails for a file under backups/ and works for any other.
// - The forward run's second volume check: the volume goes away after its stop step (FAKE_VOLUME_GONE_IN_ROLLBACK).
//
// Not repeated here: F1 and the forward run for a missing backup (install.update-backup-gone-2028.test.mjs).

import { createHash } from "node:crypto";
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { makeFakeBin, readOptional, recognisedVolume, runInstallOnTerminal, scratchDir, terminalFailure, treeSnapshot } from "./install-test-support.mjs";
import { AGAIN_LINE, FROM, NEW_BUILD_STOPPED, OLD_IMAGE, TO, backupPathOf, folderState, installed, recordWrites, update, updateEnv } from "./install-update-1987-fixture.mjs";
import { makeGuard, recordText, stateBeforeUpdate, stoppedFolder, updateDetached, updateRecords } from "./install-update-1988-fixture.mjs";
import { runRepair, makeFixture } from "./repair-test-harness.mjs";
import { runningAsRoot, transplant } from "./update-case6-2028-shapes.mjs";
import {
  F1_COMMAND,
  F2,
  FORWARD_COMMAND,
  NEW_IMAGE,
  PROMPT_TAIL,
  REPRESENTATIVE,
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
  isAppStop,
  isStackStop,
  planRuns,
  recoveryCommands,
  restoreCalls,
  said,
  saidOnTerminal,
  stagedCopies,
  stagingNames,
  unattended,
  unchangedView,
  writeRecord,
} from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

const VOLUME = recognisedVolume("orbit", OLD_IMAGE).volume;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// --- the lines ---------------------------------------------------------------------------------

const CHANGED = (backup) => `the backup its record names, ${backup}, is no longer the file the update checked when it took it`;
const GONE = (backup) => `the backup its record names, ${backup}, is not there`;
const ONLY_MOVED = "If that backup was only moved, or its disk is not attached, put it back and run the update again instead.";
const NO_WAY_BACK = (phrase, moved = "") =>
  `Orbit installer: an earlier update in this folder did not finish, and ${phrase}, so nothing was touched. It can be neither carried on nor undone. ${moved}The way out is to install ${TO} fresh over it: the previous version cannot be put back afterwards, your data is kept as it stands, and no backup is restored or removed. To do that, run the command below from this folder.`;
const SCREEN = (phrase) => `Orbit installer: an earlier update in this folder did not finish, and ${phrase}. It can be neither carried on nor undone.`;
const PUT_BACK = (phrase) =>
  `Orbit installer: an earlier update in this folder, to ${TO}, did not finish, and ${phrase}. The new version was never started, so your data is as it was: this run puts the previous version, ${FROM}, back; it does not update.`;
const NOT_UNDONE = `Orbit installer: the update to ${TO} that failed earlier could not be undone this time either.`;
const HAND_STEP = (backup) =>
  `Orbit installer: if the restore stops for the same reason every time and the backup cannot be used, the previous version cannot be put back. Then move the backup ${backup} out of its folder, keep it, and run the update again: it will offer to install ${TO} over this folder instead, and asks before it does.`;
const VOLUME_CHECK = `Orbit's database volume, ${VOLUME}, is missing or could not be checked`;
const VOLUME_MISSING = `${VOLUME_CHECK}, so the update did not go forward: it would start ${TO} with an empty database. Nothing was changed. Check that Docker is running, then run the update again. If the volume has been deleted, do not go forward: a backup taken before the update holds your data; keep it and see "Restore" in docs/upgrades-and-backups.md.`;
const FINISH_TAIL = "[yes/N]: ";

// --- the folders -------------------------------------------------------------------------------

/** The interrupted update, its record in `state`, holding its backup's hash (`hash: null` for none). */
function folderIn(state, { hash, ...changes } = {}) {
  const folder = stoppedFolder();
  folder.original = readFileSync(folder.backup);
  writeRecord(folder, { state, "database-volume": VOLUME, "backup-sha256": hash === undefined ? sha256(folder.original) : hash, ...changes });
  return folder;
}
/** A stopped rollback of a started update, about to restore: the guard stands. */
function rollingBack(changes = {}) {
  const folder = folderIn("rolling-back", { step: "data", reached: "started", ...changes });
  makeGuard(folder.dir);
  return folder;
}
/** Changes one byte of the backup in place; `kept()` is whether the file is still exactly that. */
function alter(folder) {
  const bytes = Buffer.from(folder.original);
  bytes[3] ^= 0x01;
  writeFileSync(folder.backup, bytes);
  folder.altered = bytes;
  return folder;
}
const holds = (folder, bytes) => expect(readFileSync(folder.backup).equals(bytes), "the backup file, byte for byte where it was").toBe(true);
/** Moves the backup out of the folder. */
const moveAway = (folder) => renameSync(folder.backup, join(scratchDir("moved-backup-2028c"), basename(folder.backup)));

const MAY_HAVE_STARTED = [
  ["a dead `started` record", () => folderIn("started")],
  ["a `rolling-back` record about to restore", () => rollingBack()],
];
const machine = (result, prefix) => result.stdout.replaceAll("\r", "").split("\n").filter((line) => line.startsWith(prefix));
const noStartOrUp = (result) => expect(callLines(result).filter((line) => /^docker compose .* (up|start|create|restart) /u.test(`${line} `) || line.startsWith("docker volume create")), "no `up`, no start, no volume created").toEqual([]);

beforeAll(async () => {
  await buildTemplates();
});

// --- 2.1: the record names the backup's hash -----------------------------------------------------

describe("the update's record holds its backup's hash (#2028)", () => {
  const HASH = "backup-sha256";
  const fromBackedUp = (writes) => writes.slice(writes.findIndex((fields) => fields.state === "backed-up"));

  it.each([
    ["an update that ends healthy", {}, "healthy"],
    ["an update that is rolled back", NEW_BUILD_STOPPED, "rolling-back"],
  ])("%s: the `backed-up` write and every later one hold the SHA-256 of the backup; none before does", (_label, env, reaches) => {
    const dir = installed();
    const result = update(dir, env);
    const writes = recordWrites(result.mvLog);
    const later = fromBackedUp(writes);
    expect(later.map((fields) => fields.state), "the run went that far").toContain(reaches);
    const expected = sha256(readFileSync(backupPathOf(result.stdout)));
    expect(later.map((fields) => fields[HASH])).toEqual(later.map(() => expected));
    expect(writes.slice(0, writes.length - later.length).filter((fields) => HASH in fields), "not before the backup was verified").toEqual([]);
  });

  it("a resumed update keeps the line in every write of the record it carries on", () => {
    const folder = folderIn("committed");
    const result = updateDetached(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    // The run's own record (`backing-up`) comes before it takes over the one it carries on.
    const writes = recordWrites(result.mvLog).filter((fields) => fields.state !== "backing-up");
    expect(writes.map((fields) => fields.state)).toEqual(expect.arrayContaining(["committed", "started"]));
    expect(writes.map((fields) => fields[HASH])).toEqual(writes.map(() => sha256(folder.original)));
  });

  it("the hash cannot be taken: the update goes on, and its record has no such line", () => {
    const binDir = makeFakeBin();
    const refused = join(scratchDir("sha-2028"), "refused");
    writeFileSync(
      join(binDir, "sha256sum"),
      `#!/usr/bin/env bash
for path in "$@" "$(readlink "/proc/$$/fd/0")"; do
  case "$path" in */backups/orbit-*) echo x >>${JSON.stringify(refused)}; echo "sha256sum: read error" >&2; exit 1 ;; esac
done
here="\${0%/*}"
PATH="\${PATH#"$here":}" exec sha256sum "$@"
`,
    );
    chmodSync(join(binDir, "sha256sum"), 0o755);
    const dir = installed();
    const result = update(dir, { PATH: `${binDir}:${process.env.PATH}` });
    expect(result.status, result.stderr).toBe(0);
    expect(envImage(dir)).toBe(NEW_IMAGE);
    expect(recordWrites(result.mvLog).filter((fields) => HASH in fields)).toEqual([]);
    expect(readOptional(refused), "the hash was tried").not.toBe("");
  });
});

// --- 2.3: changed, the new version may have started ----------------------------------------------

describe("the backup changed since the update checked it, the new version may have started (#2028)", () => {
  it.each(MAY_HAVE_STARTED)("%s, no setting: F1 with the changed-backup phrase, before the pull; no question, no restore, nothing touched", (_label, build) => {
    const folder = alter(build());
    const before = unchangedView(folder.dir);
    const result = unattended(folder.dir);
    const lines = said(result);
    const at = lines.indexOf(NO_WAY_BACK(CHANGED(folder.backup)));
    expect(at, lines.join("\n")).toBeGreaterThanOrEqual(0);
    expect(lines[at + 1]).toBe(F1_COMMAND);
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${FORWARD_COMMAND}`]);
    expect(terminalFailure(result.stdout)).toMatch(/ action=retry( |$)/u);
    expect(result.stderr).not.toContain(ONLY_MOVED);
    expect(result.stdout + result.stderr, "no question").not.toMatch(/\/N\]: /u);
    expectUnchanged(result, folder.dir, before);
    expect(planRuns(result)).toEqual([]);
    expect(forwardRecords(folder.dir)).toEqual([]);
    holds(folder, folder.altered);
  });

  it.each(MAY_HAVE_STARTED)("%s, ORBIT_UPDATE_FORWARD=yes: the forward run ends healthy, no restore, the altered file where it was", (_label, build) => {
    const folder = alter(build());
    const before = treeSnapshot(folder.dir);
    const result = forward(folder.dir);
    const lines = said(result);
    const at = lines.indexOf(SCREEN(CHANGED(folder.backup)));
    expect(at, lines.join("\n")).toBeGreaterThanOrEqual(0);
    const [, second, third] = F2(["guard-alone"]);
    expect(lines[at + 1]).toMatch(second);
    expect(lines[at + 2]).toMatch(third);
    expect(result.stderr).not.toContain(ONLY_MOVED);
    expectForwardDone(result, folder.dir, before);
    holds(folder, folder.altered);
  });

  it("on a terminal: the forward question, not the one that finishes the rollback; anything but `forward` changes nothing", async () => {
    const folder = alter(rollingBack());
    const before = unchangedView(folder.dir);
    const result = await runInstallOnTerminal(folder.dir, updateEnv(), [{ after: "/N]: ", input: "no\r" }], ["--plain", "--update"]);
    expect(result.stdout).toContain(PROMPT_TAIL);
    expect(result.stdout).not.toContain(FINISH_TAIL);
    expect(saidOnTerminal(result)).toContain(SCREEN(CHANGED(folder.backup)));
    expect(restoreCalls(result)).toEqual([]);
    expect(callLines(result).filter(isAppStart)).toEqual([]);
    expect(unchangedView(folder.dir)).toEqual(before);
    holds(folder, folder.altered);
  });
});

// --- 2.4: changed, the new version never started -------------------------------------------------

describe("the backup changed since the update checked it, the new version never started (#2028)", () => {
  it.each(["committed", "backed-up"])("record `%s`: the previous version put back with no question and no restore, the line says the file changed", (state) => {
    const folder = alter(folderIn(state));
    const result = unattended(folder.dir);
    expect(said(result)).toContain(PUT_BACK(CHANGED(folder.backup)));
    expect(result.stderr).not.toContain("is not there");
    expect(result.stdout + result.stderr, "no question").not.toMatch(/\/N\]: /u);
    expect(result.stdout + result.stderr).not.toContain(FORWARD_COMMAND);
    expect(result.stderr, "what to do next").toMatch(/run the update again/iu);
    expect(folderState(folder.dir), "the previous version's files, as before the update").toEqual(stateBeforeUpdate());
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    const calls = callLines(result);
    expect(calls.findLastIndex(isAppStart), "the previous version is left running").toBeGreaterThan(calls.findLastIndex(isAppStop));
    expect(restoreCalls(result)).toEqual([]);
    expect(backupRuns(result), "it does not update").toEqual([]);
    expect(calls.filter((line) => /\bvolume rm\b|\bdown\b.* -v\b/u.test(line)), "no data removed").toEqual([]);
    expect(machine(result, "update rollback ")).toEqual([expect.stringMatching(/^update rollback result=complete files=restored containers=previous data=unchanged /u)]);
    expect(updateRecords(folder.dir)).toEqual([]);
    expect(stagingNames(folder.dir)).toEqual([]);
    expect(stagedCopies(folder.dir)).toEqual([]);
    holds(folder, folder.altered);
  });
});

// --- 2.2, 2.5: a good backup, or one nothing is known about (passes today) ------------------------

/** The rollback finished with its restore, as today with a good backup. */
function expectFinished(folder) {
  const asked = unattended(folder.dir);
  expect(asked.status).not.toBe(0);
  expect(said(asked).join("\n")).toContain("putting the previous version back was interrupted. Finishing it restores the backup ");
  expect(asked.stdout + asked.stderr).toContain("ORBIT_FINISH_ROLLBACK=yes ./update.sh");
  expect(asked.stdout + asked.stderr).not.toContain(FORWARD_COMMAND);
  expect(restoreCalls(asked), "nothing restored without a yes").toEqual([]);
  const result = updateDetached(folder.dir, { ORBIT_FINISH_ROLLBACK: "yes" });
  expect(result.status, "a finished rollback is not an update").not.toBe(0);
  expect(restoreCalls(result), "restored").toEqual([expect.stringContaining(folder.backup)]);
  expect(machine(result, "update rollback ")).toEqual([expect.stringMatching(/^update rollback result=complete files=restored containers=previous data=restored /u)]);
  expect(envImage(folder.dir)).toBe(OLD_IMAGE);
  expect(updateRecords(folder.dir)).toEqual([]);
}

describe("a backup not proved changed is handled as a good one (#2028)", () => {
  it("altered, then replaced by a byte-identical copy: asks to finish the rollback, and restores it", () => {
    const folder = alter(rollingBack());
    const copy = join(scratchDir("copy-2028c"), "copy.tar");
    writeFileSync(copy, folder.original);
    renameSync(copy, folder.backup);
    expectFinished(folder);
    holds(folder, folder.original);
  });

  it.each([
    ["no hash line", null],
    ["a hash line of 63 characters", "a".repeat(63)],
    ["a hash line of 65 characters", "a".repeat(65)],
    ["a hash line in capitals", "A".repeat(64)],
    ["an empty hash line", ""],
  ])("%s, the file altered: asks to finish the rollback, and restores it", (_label, hash) => {
    const folder = alter(rollingBack({ hash }));
    expectFinished(folder);
    holds(folder, folder.altered);
  });

  it.skipIf(runningAsRoot)("the file cannot be read: not said to have changed, and the finishing run goes to the restore", () => {
    const folder = alter(rollingBack());
    chmodSync(folder.backup, 0o000);
    const asked = unattended(folder.dir);
    const result = updateDetached(folder.dir, { ORBIT_FINISH_ROLLBACK: "yes" });
    chmodSync(folder.backup, 0o600);
    expect(asked.stderr + result.stderr).not.toContain("is no longer the file");
    expect(asked.stdout + asked.stderr).not.toContain(FORWARD_COMMAND);
    expect(restoreCalls(result)).toEqual([expect.stringContaining(folder.backup)]);
    holds(folder, folder.altered);
  });

  it("a dead `started` record, its backup as it was checked: carried on, as today", () => {
    const folder = folderIn("started");
    const result = updateDetached(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(envImage(folder.dir)).toBe(NEW_IMAGE);
    expect(restoreCalls(result)).toEqual([]);
    expect(backupRuns(result)).toEqual([]);
    holds(folder, folder.original);
  });
});

// --- 2.6: not known, and the restore fails -------------------------------------------------------

describe("the restore fails and the backup is not proved changed (#2028)", () => {
  const SAID = "restore: the archive could not be read";
  const failing = { ORBIT_FINISH_ROLLBACK: "yes", FAKE_RESTORE_EXIT: "1", FAKE_RESTORE_STDERR: SAID };

  it.each([
    ["no hash line", null],
    ["the hash matches", undefined],
  ])("%s: today's lines, then the one that names the step by hand; the record kept; forward only once the file is moved", (_label, hash) => {
    const folder = rollingBack({ hash });
    const result = updateDetached(folder.dir, failing);
    expect(result.status).not.toBe(0);
    const lines = said(result);
    expect(lines).toContain(NOT_UNDONE);
    expect(lines).toContain(AGAIN_LINE);
    expect(result.stderr).toContain(SAID);
    expect(lines.filter((line) => line === HAND_STEP(folder.backup)), lines.join("\n")).toHaveLength(1);
    expect(result.stderr.indexOf(HAND_STEP(folder.backup)), "after the restore's own line and today's").toBeGreaterThan(Math.max(result.stderr.indexOf(SAID), result.stderr.indexOf(AGAIN_LINE)));
    expect(result.stdout + result.stderr, "forward is not offered while the file is there").not.toContain(FORWARD_COMMAND);
    expect(recordText(folder)).toMatch(/^state=rolling-back$/mu);
    holds(folder, folder.original);

    const again = unattended(folder.dir);
    expect(again.stdout + again.stderr).toContain("ORBIT_FINISH_ROLLBACK=yes ./update.sh");
    expect(again.stdout + again.stderr).not.toContain(FORWARD_COMMAND);

    moveAway(folder);
    const before = unchangedView(folder.dir);
    const moved = unattended(folder.dir);
    expect(said(moved)).toContain(NO_WAY_BACK(GONE(folder.backup), `${ONLY_MOVED} `));
    expectUnchanged(moved, folder.dir, before);
  });

  it.each([
    ["the restore left its journal", { FAKE_RESTORE_LEAVES: "journal" }],
    ["the restore left its pending marker", { FAKE_RESTORE_LEAVES: "marker" }],
    ["the restore was locked out (exit 75)", { FAKE_RESTORE_EXIT: "75" }],
    ["the rollback stopped before its restore", { FAKE_VOLUME_GONE: "1" }],
  ])("%s: the line is not printed", (_label, fault) => {
    const folder = rollingBack({ hash: null });
    const result = updateDetached(folder.dir, { ...failing, ...fault });
    expect(said(result)).toContain(NOT_UNDONE);
    expect(result.stderr).not.toContain("the backup cannot be used");
    expect(recordText(folder)).toMatch(/^state=rolling-back$/mu);
    holds(folder, folder.original);
  });
});

// --- 2.7: never forward onto an empty database ----------------------------------------------------

describe("a forward run whose database volume is gone (#2028)", () => {
  it.each([
    ["the volume is missing", { FAKE_VOLUME_GONE: "1" }],
    ["the volume could not be looked up", { FAKE_VOLUME_LS_FAIL: "1" }],
  ])("%s: refused before anything changes: no forward record, no `up`, no volume created", (_label, fault) => {
    const folder = rollingBack();
    moveAway(folder);
    const before = unchangedView(folder.dir);
    const result = forward(folder.dir, fault);
    expect(result.stderr).toContain(VOLUME_MISSING);
    expect(terminalFailure(result.stdout)).toMatch(/ action=retry( |$)/u);
    expectUnchanged(result, folder.dir, before, { pulled: true });
    noStartOrUp(result);
    expect(forwardRecords(folder.dir)).toEqual([]);
    expect(backupRuns(result)).toEqual([]);
  });

  it("the volume goes after those checks: the backup step fails before its `up`, the forward record kept", () => {
    const folder = rollingBack();
    moveAway(folder);
    const state = scratchDir("state-2028c");
    writeFileSync(join(state, "up-called"), "");
    const result = forward(folder.dir, { FAKE_STATE_DIR: state, FAKE_VOLUME_GONE_IN_ROLLBACK: "1" });
    expect(callLines(result).some(isStackStop), "it got past its checks").toBe(true);
    expect(result.stderr).toContain(VOLUME_CHECK);
    expectF4(result, "backup", folder.dir);
    noStartOrUp(result);
    expect(backupRuns(result)).toEqual([]);
  });

  it("no usable record names a volume: as today", () => {
    const { dir } = REPRESENTATIVE.build();
    const before = treeSnapshot(dir);
    const result = forward(dir, { FAKE_VOLUME_GONE: "1" });
    expect(result.stderr).not.toContain(VOLUME_CHECK);
    expectForwardDone(result, dir, before);
  });
});

// --- 2.8: Repair (passes today) -------------------------------------------------------------------

describe("Repair and a changed backup (#2028)", () => {
  it("says to run the update again, and offers no forward command", () => {
    const folder = alter(rollingBack());
    const fixture = transplant(folder.dir, makeFixture());
    const check = runRepair(fixture, ["--plan"], { db: "stopped", app: "stopped" });
    expect(check.stderr).toMatch(/Keep Orbit stopped and run the update again from this folder/u);
    expect(check.stdout + check.stderr).not.toContain(FORWARD_COMMAND);
    holds(folder, folder.altered);
  });
});
