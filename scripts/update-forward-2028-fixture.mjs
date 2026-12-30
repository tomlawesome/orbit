// #2028 (update dead ends), the forward run: shared fixture for the installer's
// forward suites (install.update-forward-2028-*.test.mjs) and Repair's
// (repair-forward-2028.test.mjs). Written from the design note (sections 2
// cases 1 to 4 and "Decided here", 4, 5 and 6 "Forward" and the "Repair:"
// line) alone, before the change. Case 5 (backup gone) is out of scope here:
// no `backup-gone` folder, line or test.
//
// The no-way-back folders, one or more per code of section 4's table, each
// built from a real interrupted update and then damaged as the case says:
// - rollback-stopped: the #2028 case 6 rollback killed in its files step
//   (record `rolling-back`, the guard made), whose copy of the previous files
//   is then removed, so the record no longer matches the folder (a
//   `update_finish_rollback` refusal before the claim, `files-copy`).
// - record-unusable: case 6's "never-started-list-alone" shape (a rollback of
//   a never-started update, record garbled, update-added.list its only sign).
// - guard-alone: case 6's "started-record-removed" shape (the guard stands,
//   the record removed by hand).
// - staging-unknown: the #1988 interrupted update (record `started`, files/,
//   its backup) beside a staging entry that is a file, not a folder; and the
//   same entry in a folder with no record.
// - staging-committed-no-record: the #1988 interrupted update whose files/
//   copy is in a committed-marked staging folder's rollback/original, the
//   record then removed by hand.
//
// Choices made here, where the note gives no exact form:
// - The lines are section 5's, with <X> = v1.2.0 (the 1987 fixture's new
//   release). Where a line holds a path or a list of entries (<set-aside>,
//   <entries>, <backup>, <time>) only the fixed words around it are pinned,
//   and an entry's name is looked for in it.
// - "Unchanged" is every file of the folder with its mode and bytes, apart
//   from #2021's refusal marker (written first where a usable record stands,
//   section 4) and empty folders a refused run may leave (as the #1988
//   suites read it); "no container started or stopped" is the #1988
//   suites' changesMade, plus no pull.
// - "The app is started" is a Compose `up` without --no-start, or a `start`
//   or `restart` of the whole stack or of orbit-app; a `start orbit-db` is
//   not. Compose `run` one-offs (the readiness preflight) are not the app.
// - "Never on a mix" is read from the call log: no app start after the run's
//   last stop of the stack or of orbit-app, at the end of every stopped or
//   failed run (so no app container runs on whatever files it left).
// - A kill leaves the deploy lock the killed run held; as the case 6 shapes
//   do, the stale lock is cleared before the next run, since a stale lock is
//   not this case and the next run would otherwise wait on it.

import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expect } from "vitest";

import { imageRepository, releaseManifestPath, runInstallOnTerminal, scratchDir, terminalFailure, treeSnapshot } from "./install-test-support.mjs";
import { NEW_IMAGE, TO, callLines, composeRest, envImage, installed, jsonLines, lines, orbitLines, recordWritesInCalls, updateEnv } from "./install-update-1987-fixture.mjs";
import {
  GUARD,
  backupRuns,
  buildInterruptedTemplate,
  changesMade,
  filesOnly,
  listAll,
  readRecord,
  recoveryCommands,
  restoreCalls,
  stagingFolder,
  stagingNames,
  stoppedFolder,
  updateDetached,
  updateKilledAt,
  withoutRefusalMarkers,
  writeRecord,
} from "./install-update-1988-fixture.mjs";
import { SHAPES, buildKilledRollbacks, garbled, killedCopy, stagedCopies } from "./update-case6-2028-shapes.mjs";

export { GUARD, NEW_IMAGE, TO, backupRuns, callLines, changesMade, envImage, garbled, lines, listAll, orbitLines, readRecord, recoveryCommands, restoreCalls, stagedCopies, stagingNames, writeRecord };

export const FORWARD_COMMAND = "ORBIT_UPDATE_FORWARD=yes ./update.sh";
export const STAGING = ".orbit-install-staging.abc123";
const esc = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Makes every template the folders are built from; call from a `beforeAll`. */
export async function buildTemplates() {
  await buildKilledRollbacks();
  await buildInterruptedTemplate();
}

// --- the lines (section 5) --------------------------------------------------------------------

/** Each code's phrase (section 4's table), as a pattern (the staging codes name their entries). */
export const PHRASE = {
  "rollback-stopped": esc("putting the previous version back was interrupted and cannot be finished from its record"),
  "record-unusable": esc("its record cannot be used, and the folder shows the previous version may have been partly put back"),
  "guard-alone": esc('a "do not start" guard stands with no record of the rollback that made it'),
  "staging-unknown": `.+ stand in a shape no update leaves`,
  "staging-committed-no-record": `.+ holds the previous version's files and no record says which update left it`,
};
const phraseOf = (codes) => `(?:${codes.map((code) => PHRASE[code]).join("|")})`;

/** F1, the refusal's first line, for any of `codes`, and <X> `to`. */
export const F1 = (codes, to = TO) =>
  new RegExp(
    `^Orbit installer: an earlier update in this folder did not finish, and ${phraseOf(codes)}, so nothing was touched\\. It can be neither carried on nor undone\\. The way out is to install ${esc(to)} fresh over it: the previous version cannot be put back afterwards, your data is kept as it stands, and no backup is restored or removed\\. To do that, run the command below from this folder\\.$`,
    "u",
  );
export const F1_COMMAND = `Orbit installer:   ${FORWARD_COMMAND}`;
/** F2, the screen, its three lines. */
export const F2 = (codes, to = TO) => [
  new RegExp(`^Orbit installer: an earlier update in this folder did not finish, and ${phraseOf(codes)}\\. It can be neither carried on nor undone\\.$`, "u"),
  new RegExp(
    `^Orbit installer: this run installs ${esc(to)} fresh: it stops Orbit, moves what the earlier update left into (.+), writes every release file again, backs up your data as it stands, then starts Orbit\\.$`,
    "u",
  ),
  /^Orbit installer: the previous version cannot be put back, by this run or a later one\. If this run fails, Orbit stays stopped until the update is run again and finishes\. No earlier backup is restored or removed\.$/u,
];
export const QUESTION = (to = TO) => `Install ${to} fresh, with no way back to the previous version? Only "forward" does; anything else changes nothing [forward/N]: `;
export const PROMPT_TAIL = "[forward/N]: ";
export const F3 = "Orbit installer: nothing was changed. The unfinished update still stands; run the update again when you are ready.";
/** #1990: F4's second line says what became of the stop, and names the set-aside folder only once it was made. */
export const F4 = (to = TO, { stopped = true, aside = true } = {}) => [
  new RegExp(`^Orbit installer: installing ${esc(to)} fresh did not finish: .+\\.$`, "u"),
  new RegExp(
    `^Orbit installer: ${stopped ? "Orbit is stopped and should stay stopped" : "Orbit may still be running: it could not be stopped"}\\. ${aside ? "Nothing was deleted; what the earlier update left is in .+" : "Nothing was deleted or moved"}\\.$`,
    "u",
  ),
  /^Orbit installer: run the update again from this folder: it carries on from the step that failed\.$/u,
];
export const F4_MACHINE = (step) => new RegExp(`^update forward result=incomplete step=${esc(step)} backup=\\S*$`, "u");
export const F5 = (to = TO) => [
  `Orbit installer: Orbit ${to} is running. The unfinished update is closed.`,
  /^Orbit installer: what it left was moved, not deleted, into (.+)\. A backup of your data, taken before Orbit started, is (.+)\. Earlier backups are where they were\.$/u,
];
export const F5_MACHINE = /^update forward result=complete step=done backup=(\S+)$/u;
export const CARRIED_ON = (step, to = TO) =>
  new RegExp(`^Orbit installer: Continuing the fresh install of ${esc(to)} that stopped on .+, at its ${esc(step)} step\\. The previous version cannot be put back\\.$`, "u");
export const F6_DIFFER =
  /^Orbit installer: an earlier update in this folder did not finish, and (.+) and its copy (.+) differ, so nothing was touched\. Orbit's keys cannot be chosen for you: put the right one in place from your recovery bundle, move the other out of this folder, then run the update again\.$/u;
export const F6_MISSING =
  /^Orbit installer: an earlier update in this folder did not finish, and (.+) is missing, so nothing was touched\. Orbit's keys cannot be chosen for you: put the right one in place from your recovery bundle, move the other out of this folder, then run the update again\.$/u;
export const NOT_NEEDED = "Orbit installer: ORBIT_UPDATE_FORWARD=yes is set, but no unfinished update here needs it; this run is an ordinary update.";
export const FORWARD_GUARD_README = [
  "Orbit: a fresh install of the new version over an unfinished update has not finished.",
  "Do not start Orbit and do not remove this folder: the files beside it may be part old and part new.",
  "Run the update again from this folder (./update.sh). It finishes the install and removes this folder itself.",
];
/** The forward run's steps (section 4), in order. */
export const STEPS = ["stop", "guard", "set-aside", "files", "backup", "start"];

// --- the no-way-back folders ------------------------------------------------------------------

const shape = (id) => SHAPES.find((entry) => entry.id === id).build();

/** The record's backup= named the template's own backup; it names this copy's, as the #1988 fixture's copies do. */
function ownBackup(folder) {
  const fields = readRecord(folder);
  if (fields.backup) writeRecord(folder, { backup: join(folder.dir, "backups", basename(fields.backup)) });
  return folder;
}

/**
 * One entry per folder: { id, code, label, entry (a staging name the phrase names, or null), usable (a usable record
 * stands, so #2021's marker is written first), repairHolds (false: Repair, run before the update's refusal marker is
 * written, does not give RF), build() → { dir, ... } }.
 */
export const FOLDERS = [
  {
    id: "rollback-stopped",
    code: "rollback-stopped",
    label: "a stopped rollback (guard made) whose copy of the previous files is then removed: its record no longer matches the folder",
    entry: null,
    usable: true,
    build: () => {
      const folder = ownBackup(killedCopy("started"));
      rmSync(join(folder.datedDir, "files"), { recursive: true, force: true });
      return folder;
    },
  },
  {
    id: "record-unusable",
    code: "record-unusable",
    label: "a stopped rollback of a never-started update, record garbled, update-added.list its only sign",
    entry: null,
    usable: false,
    build: () => shape("never-started-list-alone"),
  },
  {
    id: "guard-alone",
    code: "guard-alone",
    label: "a stopped rollback (guard made), its record removed by hand",
    entry: null,
    usable: false,
    build: () => shape("started-record-removed"),
  },
  {
    id: "staging-unknown",
    code: "staging-unknown",
    label: "an interrupted update (record `started`) beside a staging entry that is a file, not a folder",
    entry: STAGING,
    usable: true,
    build: () => {
      const folder = stoppedFolder();
      writeFileSync(join(folder.dir, STAGING), "not a folder\n", { mode: 0o600 });
      return folder;
    },
  },
  {
    // #2170 S1: Repair's restore-transaction does not accept the copy (its .env-orbit is not the record's to-image), so
    // the update must not send it there.
    id: "signed-copy-other-image",
    code: "staging-unknown",
    label: "an interrupted update (record `started`) beside a whole signed copy whose .env-orbit does not name the record's to-image",
    entry: STAGING,
    usable: true,
    // Repair with no marker (the update not yet run) plans restore-transaction or gives its general line, not RF.
    repairHolds: false,
    build: () => {
      const folder = stoppedFolder();
      stagingFolder(folder, { marker: false, original: true });
      return folder;
    },
  },
  {
    // #2170 S2: a `backed-up` record with its files/ standing and a signed copy beside it.
    id: "signed-copy-backed-up-files",
    code: "staging-unknown",
    label: "an interrupted update (record `backed-up`, files/ standing) beside a whole signed copy",
    entry: STAGING,
    usable: true,
    // Repair with no marker (the update not yet run) plans restore-transaction or gives its general line, not RF.
    repairHolds: false,
    build: () => {
      const folder = stoppedFolder();
      writeRecord(folder, { state: "backed-up" });
      const staging = join(folder.dir, STAGING);
      mkdirSync(join(staging, "rollback"), { recursive: true, mode: 0o700 });
      cpSync(folder.filesDir, join(staging, "rollback", "original"), { recursive: true, preserveTimestamps: true });
      writeFileSync(join(staging, "rollback", "original.whole"), "", { mode: 0o600 });
      return folder;
    },
  },
  {
    id: "staging-unknown-no-record",
    code: "staging-unknown",
    label: "a healthy install with a staging entry that is a file, and no record",
    entry: STAGING,
    usable: false,
    build: () => {
      const dir = installed();
      writeFileSync(join(dir, STAGING), "not a folder\n", { mode: 0o600 });
      return { dir };
    },
  },
  {
    id: "staging-committed-no-record",
    code: "staging-committed-no-record",
    label: "a committed-marked staging folder holding rollback/original (the only copy of the previous files), the record removed by hand",
    entry: STAGING,
    usable: false,
    build: () => {
      const folder = stoppedFolder();
      stagingFolder(folder, { marker: true, original: true });
      rmSync(folder.recordPath);
      // The row 4 amendment: a sign of an unfinished update must stand too; update-added.list, in its record-less dated folder.
      if (!existsSync(join(folder.datedDir, "update-added.list"))) writeFileSync(join(folder.datedDir, "update-added.list"), "", { mode: 0o600 });
      return folder;
    },
  },
];
// --- row 4 amended: a committed staging folder with no record, by its signs ---------------------

/**
 * The staging-committed-no-record folder with no sign of an unfinished update or rollback: no orbit-install-backups/,
 * no staged copy (the ordinary source is a finished install whose clean-up was killed).
 */
function committedNoRecord() {
  const folder = stoppedFolder();
  stagingFolder(folder, { marker: true, original: true });
  rmSync(join(folder.dir, "orbit-install-backups"), { recursive: true, force: true });
  for (const path of stagedCopies(folder.dir)) rmSync(join(folder.dir, path), { recursive: true, force: true });
  return folder;
}

/**
 * The amendment's four folders, each { id, label, forward (a sign stands, so both tools go forward), build() }. A
 * record-less dated folder alone is not a sign; a staged copy is.
 */
export const NO_RECORD_SHAPES = [
  {
    id: "empty-dated-folder",
    label: "a committed staging folder holding rollback/original, no record, an empty dated folder",
    forward: false,
    build: () => {
      const folder = committedNoRecord();
      mkdirSync(folder.datedDir, { recursive: true, mode: 0o700 });
      return folder;
    },
  },
  {
    id: "originals-only",
    label: "a committed staging folder holding rollback/original, no record, a dated folder holding only originals/",
    forward: false,
    build: () => {
      const folder = committedNoRecord();
      mkdirSync(join(folder.datedDir, "originals"), { recursive: true, mode: 0o700 });
      cpSync(join(folder.dir, "docker-compose.yml"), join(folder.datedDir, "originals", "docker-compose.yml"), { preserveTimestamps: true });
      return folder;
    },
  },
  {
    id: "no-backups-folder",
    label: "a committed staging folder holding rollback/original, no record, no orbit-install-backups/",
    forward: false,
    build: committedNoRecord,
  },
  {
    id: "staged-copy",
    label: "a committed staging folder holding rollback/original, no record, no orbit-install-backups/, a staged <entry>.orbit-rollback.<digits> copy standing",
    forward: true,
    build: () => {
      const folder = committedNoRecord();
      cpSync(join(folder.dir, ".env-orbit"), join(folder.dir, ".env-orbit.orbit-rollback.424242"), { preserveTimestamps: true });
      return folder;
    },
  },
];
/** The engine's refusal for a staging folder left behind (src/lib/target-identity.ts), its fixed words. */
export const ENGINE_STAGING_REFUSAL = 'If it holds a "committed" marker the update finished: remove it once you have confirmed the deployment is working.';

/** The folder most step tests run on: record-unusable (no guard, no usable record, Orbit stopped). */
export const REPRESENTATIVE = FOLDERS.find((folder) => folder.id === "record-unusable");

// --- running --------------------------------------------------------------------------------

/** The update with the consent setting, no terminal. */
export const forward = (dir, env = {}, args = []) => updateDetached(dir, { ORBIT_UPDATE_FORWARD: "yes", ...env }, args);
/** The update with no setting, no terminal. */
export const unattended = (dir, env = {}, args = []) => updateDetached(dir, env, args);
/** The update on a terminal, answering the forward question with `input` (no answer when undefined). */
export async function onTerminal(dir, input, env = {}) {
  const mvLog = join(scratchDir("mvlog-2028f"), "mv.jsonl");
  const result = await runInstallOnTerminal(dir, updateEnv({ FAKE_MV_LOG: mvLog, ...env }), input === undefined ? [] : [{ after: PROMPT_TAIL, input }], ["--plain", "--update"]);
  return { ...result, mvLog };
}

/** Clears the deploy lock a killed run left (see the header). */
export function clearStaleLock(dir) {
  for (const name of readdirSync(dir).filter((entry) => entry.startsWith(".orbit-engine.lock"))) rmSync(join(dir, name), { force: true });
}
/** A forward run (consent given) killed with SIGKILL once the fake writes `marker` (hung-record-step: FAKE_MV_HANG_RECORD_STEP). */
export async function killedForward(dir, env, marker = "hung-record-step", options = {}) {
  const run = await updateKilledAt(dir, { ORBIT_UPDATE_FORWARD: "yes", FAKE_STATE_DIR: scratchDir("state-2028f"), ...env }, marker, [], options);
  clearStaleLock(dir);
  return run;
}

/** A build newer than X: v1.3.0, its own digest, which may update from v1.1.0 and v1.2.0. */
let newerManifest;
export function newerBuild() {
  if (newerManifest === undefined) {
    const manifest = JSON.parse(readFileSync(releaseManifestPath, "utf8"));
    manifest.version = "v1.3.0";
    manifest.image.digest = `sha256:${"3".repeat(64)}`;
    manifest.updateFrom = ["v1.1.0", "v1.2.0"];
    manifest.releases = ["v1.1.0", "v1.2.0"];
    newerManifest = join(scratchDir("manifest-2028f"), "orbit-release-manifest.json");
    writeFileSync(newerManifest, JSON.stringify(manifest, null, 2));
  }
  return { version: "v1.3.0", image: `${imageRepository}@sha256:${"3".repeat(64)}`, env: { ORBIT_RELEASE_MANIFEST: newerManifest, FAKE_DOCKER_VERSION: "v1.3.0" } };
}

// --- reading the results --------------------------------------------------------------------

export const said = (result) => orbitLines(result.stderr);
/** On a terminal stdout and stderr are one stream. */
export const saidOnTerminal = (result) => orbitLines(result.stdout);
export const pulls = (result) => callLines(result).filter((line) => /^docker (compose .* )?pull\b/u.test(line));
export const engineRunsOf = (result) => jsonLines(join(result.logDir, "engine.log"));
export const planRuns = (result) => engineRunsOf(result).filter((run) => run.rest.includes("--plan"));
export const applyRuns = (result) => engineRunsOf(result).filter((run) => run.rest.includes("--planned"));
export const backupEnv = (result) => jsonLines(join(result.logDir, "backup-env.jsonl"));
const services = (line) => composeRest(line).split(" ").slice(1).filter((word) => word.startsWith("orbit-"));
const isCompose = (line) => line.startsWith("docker compose ");
/** A start of the app (see the header). */
export const isAppStart = (line) =>
  isCompose(line) &&
  ((/^up\b/u.test(composeRest(line)) && !composeRest(line).includes("--no-start")) ||
    (/^(start|restart)\b/u.test(composeRest(line)) && (services(line).length === 0 || services(line).includes("orbit-app"))));
/** A stop of the app: a stop, kill, rm or down of the whole stack or of orbit-app. */
export const isAppStop = (line) => isCompose(line) && /^(stop|kill|rm|down)\b/u.test(composeRest(line)) && (services(line).length === 0 || services(line).includes("orbit-app"));
export const isStackStop = (line) => isCompose(line) && /^stop\b/u.test(composeRest(line)) && services(line).length === 0;

/** The writes of a forward record (state=forward), in order: { at, fields }. */
export const forwardWrites = (result) => recordWritesInCalls(result).filter(({ fields }) => fields.state === "forward");
/** The steps the forward record went through, consecutive repeats folded. */
export const forwardSteps = (result) => forwardWrites(result).map(({ fields }) => fields.step).filter((step, index, all) => step !== all[index - 1]);

/** The live records in the folder (not under a set-aside/), as paths under orbit-install-backups/. */
export const liveRecords = (dir) => listAll(join(dir, "orbit-install-backups")).filter((path) => /^[^/]+\/update-record$/u.test(path));
/** The live forward records: their paths. */
export const forwardRecords = (dir) => liveRecords(dir).filter((path) => /^state=forward$/mu.test(readFileSync(join(dir, "orbit-install-backups", path), "utf8")));

/** What "unchanged" compares (see the header). */
export const unchangedView = (dir) => withoutRefusalMarkers(filesOnly(dir));

/**
 * Refused, nothing touched: exit not 0 (or `status`), no change to the stack, no apply run, backup or restore, the
 * folder as `before`; and no pull unless `pulled` (a run refused after its plan run, which needs the new image).
 */
export function expectUnchanged(result, dir, before, { status, pulled = false } = {}) {
  if (status === undefined) expect(result.status, result.stderr || result.stdout).not.toBe(0);
  else expect(result.status, result.stderr || result.stdout).toBe(status);
  expect(changesMade(result), "no container started or stopped, no apply, backup or restore").toEqual([]);
  expect(applyRuns(result), "no apply run").toEqual([]);
  if (!pulled) expect(pulls(result), "no pull").toEqual([]);
  expect(unchangedView(dir), "the folder, byte for byte").toEqual(before);
}

/** F1 with the command, from an unattended run: the line, the command line after it, the recovery-command line, action=retry. */
export function expectF1(result, codes, { entry = null, to = TO } = {}) {
  const lines = said(result);
  const pattern = F1(codes, to);
  const at = lines.findIndex((line) => pattern.test(line));
  expect(at, `F1 (${codes.join(" or ")}) in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
  expect(lines[at + 1], "the command, on the line after").toBe(F1_COMMAND);
  if (entry !== null) expect(lines[at], "the phrase names the entry").toContain(entry);
  expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${FORWARD_COMMAND}`]);
  expect(terminalFailure(result.stdout) ?? "", "the outcome action").toMatch(/ action=retry( |$)/u);
  expect(lines.filter((line) => line.includes("Keep the folder as it is.")), "not the interim line").toEqual([]);
}

/** F2, the screen: its three lines, consecutive, in `lines`. Returns the index of the first. */
export function expectScreen(lines, codes, to = TO) {
  const [first, second, third] = F2(codes, to);
  const at = lines.findIndex((line) => first.test(line));
  expect(at, `F2 in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
  expect(lines[at + 1]).toMatch(second);
  expect(lines[at + 2]).toMatch(third);
  return at;
}

/**
 * F4 and the machine line for `step`; the record kept, exit not 0. `stopped`: false when the stop was tried and failed;
 * `aside`: false when the run failed before its set-aside folder was made.
 */
export function expectF4(result, step, dir, { stopped, aside } = {}) {
  expect(result.status, result.stderr).not.toBe(0);
  const lines = said(result);
  const [first, second, third] = F4(TO, { stopped, aside });
  const at = lines.findIndex((line) => first.test(line));
  expect(at, `F4 in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
  expect(lines[at + 1]).toMatch(second);
  expect(lines[at + 2]).toMatch(third);
  expect(result.stdout.replaceAll("\r", "").split("\n").filter((line) => line.startsWith("update forward ")), "the machine line").toEqual([expect.stringMatching(F4_MACHINE(step))]);
  expect(forwardRecords(dir), "the forward record is kept").toHaveLength(1);
}

/** The forward guard in its exact shape: a real folder holding README.txt alone, the three forward lines. */
export function expectForwardGuard(dir) {
  const guard = join(dir, GUARD);
  expect(existsSync(guard), "the forward guard").toBe(true);
  expect(lstatSync(guard).isDirectory()).toBe(true);
  expect(readdirSync(guard)).toEqual(["README.txt"]);
  expect(readFileSync(join(guard, "README.txt"), "utf8")).toBe(`${FORWARD_GUARD_README.join("\n")}\n`);
}

/** Never on a mix: no app start after the run's last stop of the app (or none at all). */
export function expectAppNotRunningAtEnd(result) {
  const calls = callLines(result);
  const lastStart = calls.findLastIndex(isAppStart);
  const lastStop = calls.findLastIndex(isAppStop);
  expect(lastStart === -1 || lastStart < lastStop, `no app start after the last stop:\n${calls.filter(isCompose).join("\n")}`).toBe(true);
}

/**
 * In one run: the app is never started from the run's first forward record write up to its `start` step's write (or
 * the run's end); where the run records the `stop` step, a stop of the stack follows it. Returns the window.
 */
export function expectAppStoppedThroughSteps(result) {
  const calls = callLines(result);
  const writes = forwardWrites(result);
  if (writes.length === 0) return { from: -1, to: -1 };
  const from = writes[0].at;
  const to = writes.find(({ fields }) => fields.step === "start")?.at ?? calls.length;
  const window = calls.slice(from, to);
  expect(window.filter(isAppStart), "no app start between step 1 and step 6").toEqual([]);
  const stop = writes.find(({ fields }) => fields.step === "stop");
  if (stop !== undefined) expect(calls.slice(stop.at, to).some(isStackStop), "Orbit is stopped in step 1").toBe(true);
  return { from, to };
}

/** A path of the earlier tree is kept: at its own path, or under some set-aside/ with the same name, byte for byte (and mode). */
function keptSomewhere(after, path, value) {
  if (after[path] === value) return true;
  const name = path.replace(/\/$/u, "").split("/").at(-1);
  return Object.entries(after).some(([key, kept]) => /(^|\/)set-aside\//u.test(key) && key.replace(/\/$/u, "").endsWith(`/${name}`) && (path.endsWith("/") || kept === value));
}

/**
 * A forward run that ended healthy on `image`: exit 0, F5 and its machine line (one new verified backup, named), the
 * folder on `image`, no live record, no staging entry, no staged copy; everything in `before` (a full treeSnapshot) kept
 * at its path or under a set-aside/; nothing under backups/ removed or changed; no restore; the backup taken with the
 * setting that leaves Orbit stopped, and the app never started between step 1 and step 6. `runs` are the forward runs
 * that together did the work (a killed or failed run and the one that carried it on; default: this one): the one
 * backup and the stopped app are read across them. `lines` overrides where the Orbit installer lines are read. `backups`
 * is how many backups those runs took between them (two where a forward record that cannot be used sent the run back to
 * the top after an earlier run's backup step).
 */
export function expectForwardDone(result, dir, before, { to = TO, image = NEW_IMAGE, runs = [result], lines: given, backups = 1 } = {}) {
  expect(result.status, result.stderr).toBe(0);
  const lines = given ?? said(result);
  const [done, moved] = F5(to);
  const at = lines.indexOf(done);
  expect(at, `F5 in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
  expect(lines[at + 1]).toMatch(moved);
  const machine = result.stdout.replaceAll("\r", "").split("\n").filter((line) => line.startsWith("update forward "));
  expect(machine, "one machine line").toHaveLength(1);
  expect(machine[0]).toMatch(F5_MACHINE);
  const backup = decodeURIComponent(F5_MACHINE.exec(machine[0])[1]);
  expect(lines[at + 1], "F5 names the backup").toContain(basename(backup));
  expect(envImage(dir)).toBe(image);
  expect(liveRecords(dir), "no live record").toEqual([]);
  expect(stagingNames(dir), "no staging entry, the guard gone").toEqual([]);
  expect(stagedCopies(dir), "no staged copy").toEqual([]);
  const after = treeSnapshot(dir);
  const lost = Object.entries(before).filter(([path, value]) => !keptSomewhere(after, path, value)).map(([path]) => path);
  expect(lost, "every file and folder that stood before, at its path or under a set-aside/").toEqual([]);
  const backupsBefore = Object.entries(before).filter(([path]) => path.startsWith("backups/"));
  expect(backupsBefore.filter(([path, value]) => after[path] !== value).map(([path]) => path), "nothing under backups/ removed or changed").toEqual([]);
  expect(runs.flatMap(restoreCalls), "restore.sh never run").toEqual([]);
  // One new verified backup, taken with Orbit left stopped.
  expect(runs.flatMap(backupRuns).filter((line) => line.trim() === "backup.sh"), "one backup per forward run from the top").toHaveLength(backups);
  expect(runs.flatMap(backupRuns).filter((line) => line.startsWith("backup.sh --verify ")), "verified").toContain(`backup.sh --verify ${backup}`);
  expect(backup.startsWith(join(dir, "backups") + "/"), backup).toBe(true);
  expect(existsSync(backup) && before[backup.slice(dir.length + 1)] === undefined, "the backup is new and kept").toBe(true);
  expect(runs.flatMap(backupEnv).filter((run) => run.argv.length === 0).map((run) => run.keepStopped), "ORBIT_BACKUP_KEEP_STOPPED=1").toEqual(Array(backups).fill("1"));
  for (const run of runs) {
    const { from, to: start } = expectAppStoppedThroughSteps(run);
    const taken = callLines(run).findIndex((line) => line.trim() === "backup.sh");
    if (taken >= 0) expect(taken > from && taken < start, "the backup is taken between step 1 and step 6, Orbit not running").toBe(true);
  }
  return backup;
}
