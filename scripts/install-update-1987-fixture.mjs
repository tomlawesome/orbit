// Shared fixture for the #1987 suites (the update's health gate and automatic
// rollback): a folder installed from an older release (v1.1.0, its own image
// digest), updated to this checkout's release (v1.2.0, resolvedReference) by the
// real engine against the fake docker of install-test-support.mjs. The two
// builds have different references, so the fake's per-image knobs
// (FAKE_HEALTH_ANSWERS, FAKE_PROBE_FAIL_FOR_IMAGE, FAKE_HANG_PROBE_FOR_IMAGE,
// FAKE_CONTAINER_IMAGE_IDS, byImage in FAKE_CONTAINERS) can fail the new build
// alone and leave the previous one healthy. The folder's scripts/backup.sh and
// scripts/restore.sh are the suites' fakes (fakeBackupAssetsEnv): the installed
// release's copies are tagged "installed", the new release's "new".

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";

import {
  copyInstalledFolder,
  eventLines,
  fakeBackupAssetsEnv,
  imageRepository,
  makePreprovisionedDeployment,
  makeTarget,
  readOptional,
  recognisedVolume,
  releaseManifestPath,
  resolvedReference,
  runInstall,
  scratchDir,
  terminalFailure,
  treeSnapshot,
} from "./install-test-support.mjs";

export const FROM = "v1.1.0";
export const TO = "v1.2.0";
export const OLD_IMAGE = `${imageRepository}@sha256:${"e".repeat(64)}`;
export const NEW_IMAGE = resolvedReference;
export const REPAIR_LINE = "bash scripts/repair.sh --check";
export const RECOVER_LINE = "bash scripts/restore.sh --recover";
export const ROLLBACK_RUNNING = "phase=rollback component=installer state=running reason=rollback action=rollback";
export const ROLLBACK_COMPLETED = /^phase=rollback component=installer state=completed /u;
export const NOTHING_MORE = "Orbit installer: nothing more to do now. Run the update again later; keep the lines above if you ask for help.";
export const ROOM_LINE = "Orbit installer: the backup folder was short of room for a rollback when the update began.";
export const WAITING_LINE = "Orbit installer: waiting for another configuration change in this folder to finish.";
// #1988 ruling S (note 75029): after the four lines, whenever the record is left `rolling-back`.
export const AGAIN_LINE = "Orbit installer: then run the update again from this folder: it finishes putting the previous version back before it does anything else.";

function manifestFile(edit) {
  const manifest = JSON.parse(readFileSync(releaseManifestPath, "utf8"));
  edit(manifest);
  const path = join(scratchDir("manifest-1987"), "orbit-release-manifest.json");
  writeFileSync(path, JSON.stringify(manifest, null, 2));
  return path;
}
let oldManifest;
let newManifest;
const fromManifest = () =>
  (oldManifest ??= manifestFile((manifest) => {
    manifest.version = FROM;
    manifest.image.digest = `sha256:${"e".repeat(64)}`;
  }));
const toManifest = () =>
  (newManifest ??= manifestFile((manifest) => {
    manifest.updateFrom = [FROM];
    manifest.releases = [FROM];
  }));

function installedTemplate() {
  const targetDir = makeTarget();
  makePreprovisionedDeployment(targetDir);
  const result = runInstall(targetDir, { ...fakeBackupAssetsEnv("installed"), ORBIT_RELEASE_MANIFEST: fromManifest(), FAKE_DOCKER_VERSION: FROM }, ["--plain", "--install"]);
  expect(result.status, result.stderr).toBe(0);
  return targetDir;
}
let template;
/** A fresh copy of a folder installed from v1.1.0. */
export const installed = () => copyInstalledFolder((template ??= installedTemplate()));

/** The environment of an update to v1.2.0: the running deployment is v1.1.0's, every container starts `running`. */
export function updateEnv(extraEnv = {}) {
  const own = recognisedVolume("orbit", OLD_IMAGE);
  return {
    ...fakeBackupAssetsEnv("new"),
    ORBIT_RELEASE_MANIFEST: toManifest(),
    FAKE_VOLUMES: own.volume,
    FAKE_PS: JSON.stringify(own.ps),
    FAKE_CONTAINER_IMAGES: JSON.stringify(own.images),
    FAKE_CONTAINERS: JSON.stringify({}),
    FAKE_COMPOSE_TRACE: "1",
    FAKE_FILE_CALLS: "1",
    ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "10",
    ...extraEnv,
  };
}
/** Runs the update; the result carries `mvLog`, the log of every move onto the update record (FAKE_MV_LOG). */
export function update(targetDir, extraEnv = {}) {
  const mvLog = extraEnv.FAKE_MV_LOG ?? join(scratchDir("mvlog-1987"), "mv.jsonl");
  return { ...runInstall(targetDir, updateEnv({ FAKE_MV_LOG: mvLog, ...extraEnv }), ["--plain", "--update"]), mvLog };
}

/** FAKE_HEALTH_ANSWERS for the new build only. */
export const newBuildAnswers = (answers) => JSON.stringify({ [NEW_IMAGE]: answers });
export const answer = (status, body) => ({ status, body });
export const NOT_READY = { FAKE_HEALTH_ANSWERS: newBuildAnswers([answer(503, { status: "starting", service: "orbit" })]), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "5" };
/** The new build's orbit-app has exited after the `up`: the gate ends at once (application-startup), with no readiness bound of its own (#2039). */
export const NEW_BUILD_STOPPED = { FAKE_CONTAINERS: JSON.stringify({ "orbit-app": { status: "running", byImage: { [NEW_IMAGE]: { status: "exited", exitCode: 1 } } } }) };

// --- reading the results -------------------------------------------------------

export const lines = (text) => text.replaceAll("\r", "").split("\n");
export const orbitLines = (text) => lines(text).filter((line) => line.startsWith("Orbit installer: "));
export const jsonLines = (path) =>
  readOptional(path)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
export const noElapsed = (line) => line.replace(/ elapsed=\d+s/u, "");
export const events = (stdout) => eventLines(stdout).map(noElapsed);
export const callLines = (result) => result.calls.split("\n").filter(Boolean);
export const healthProbes = (result, image) => jsonLines(join(result.logDir, "health-log.jsonl")).filter((entry) => image === undefined || entry.image === image);
export const restoreRuns = (result) => jsonLines(join(result.logDir, "restore.log"));
export const composeTrace = (result) => jsonLines(join(result.logDir, "compose-trace.jsonl"));
export const parseFields = (text) =>
  Object.fromEntries(
    text
      .split(/[\n ]/u)
      .filter((part) => part.includes("="))
      .map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)]),
  );
/** The record states written, in order, from the mv log (each write is a move onto update-record). */
export const recordWrites = (mvLog) => jsonLines(mvLog).filter((entry) => entry.srcContent !== null).map((entry) => parseFields(entry.srcContent));

export function planOf(stdout) {
  const found = lines(stdout).filter((line) => line.startsWith("update plan "));
  expect(found).toHaveLength(1);
  return parseFields(found[0].slice("update plan ".length));
}
export function backupPathOf(stdout) {
  const found = lines(stdout).filter((line) => line.startsWith("update backup path="));
  expect(found).toHaveLength(1);
  return found[0].slice("update backup path=".length);
}
export function rollbackLineOf(stdout) {
  const found = lines(stdout).filter((line) => line.startsWith("update rollback "));
  expect(found, "one `update rollback` line").toHaveLength(1);
  return found[0];
}
export const rollbackLine = (fields) => `update rollback ${fields}`;

/** The folder's own files, apart from the two folders an update adds to. */
export const folderState = (dir) => Object.fromEntries(Object.entries(treeSnapshot(dir)).filter(([name]) => !/^(backups|orbit-install-backups)(\/|$)/u.test(name)));
export function listAll(dir) {
  const found = [];
  const walk = (relative) => {
    if (!existsSync(join(dir, relative))) return;
    for (const name of readdirSync(join(dir, relative))) {
      const path = join(relative, name);
      found.push(path);
      if (statSync(join(dir, path)).isDirectory()) walk(path);
    }
  };
  walk("");
  return found;
}
/** Update records and files copies still in the folder (records set aside as `.stopped` by an earlier run do not count). */
export const leftoverRecords = (dir) => listAll(join(dir, "orbit-install-backups")).filter((path) => /(^|\/)(update-record|files)(\.|\/|$)/u.test(path) && !path.endsWith(".stopped"));
/** The one update record left in the folder, parsed. */
export function recordLeft(dir) {
  const records = listAll(join(dir, "orbit-install-backups")).filter((path) => /^[^/]+\/update-record$/u.test(path));
  expect(records, "one update record left").toHaveLength(1);
  return parseFields(readFileSync(join(dir, "orbit-install-backups", records[0]), "utf8"));
}
export const envImage = (dir) => /^ORBIT_IMAGE=(.*)$/mu.exec(readFileSync(join(dir, ".env-orbit"), "utf8"))?.[1];

/** A complete rollback: running then completed, the `update rollback` line, the terminal event right after, no recovery command. */
export function expectCompleteRollback(result, terminal, { data = "restored" } = {}) {
  const all = events(result.stdout);
  const running = all.indexOf(ROLLBACK_RUNNING);
  expect(running, "a rollback running event").toBeGreaterThanOrEqual(0);
  const completed = all.findIndex((line) => ROLLBACK_COMPLETED.test(line));
  expect(completed, "a rollback completed event").toBeGreaterThan(running);
  const backup = backupPathOf(result.stdout);
  expect(rollbackLineOf(result.stdout)).toBe(rollbackLine(`result=complete files=restored containers=previous data=${data} backup=${backup}`));
  const out = lines(result.stdout);
  const terminalLine = terminalFailure(result.stdout);
  expect(terminalLine, "a terminal failed event").toBeDefined();
  expect(terminalLine).toMatch(terminal);
  expect(terminalLine).toMatch(/ action=retry /u);
  expect(terminalLine).not.toMatch(/recovery=/u);
  expect(out.filter((line) => line.startsWith("recovery-command: "))).toEqual([]);
  // Order: completed, the update rollback line, the terminal event.
  const completedAt = out.findIndex((line) => ROLLBACK_COMPLETED.test(line));
  const rollbackAt = out.indexOf(rollbackLineOf(result.stdout));
  const terminalAt = out.lastIndexOf(terminalLine);
  expect(completedAt).toBeLessThan(rollbackAt);
  expect(rollbackAt).toBeLessThan(terminalAt);
  expect(all.at(-1)).toBe(noElapsed(terminalLine));
  // Step 5 emits no database or application events (note 74182, decision 6).
  expect(all.slice(running + 1, -1).filter((line) => !line.startsWith("phase=rollback "))).toEqual([]);
  return backup;
}

/** The three stderr lines after a complete rollback, consecutive, the last the run's last Orbit installer line. */
export function expectRolledBackLines(result, message, backup) {
  const said = orbitLines(result.stderr);
  const expected = [
    `Orbit installer: the update to ${TO} failed: ${message}.`,
    backup === null
      ? `Orbit installer: the previous version, ${FROM}, is running again with your settings and data as they were before the update.`
      : `Orbit installer: the previous version, ${FROM}, is running again with your settings and data as they were before the update (data restored from ${backup}).`,
    NOTHING_MORE,
  ];
  expect(said.slice(-3)).toEqual(expected);
}

/** A rollback that could not finish: the running event, no completed one, the line, the command, the terminal event with repair. */
export function expectIncompleteRollback(result, { fields, command, terminal }) {
  const all = events(result.stdout);
  expect(all).toContain(ROLLBACK_RUNNING);
  expect(all.some((line) => ROLLBACK_COMPLETED.test(line)), "no rollback completed event").toBe(false);
  const backup = backupPathOf(result.stdout);
  expect(rollbackLineOf(result.stdout)).toBe(rollbackLine(`result=incomplete ${fields} backup=${backup}`));
  const out = lines(result.stdout);
  const commands = out.filter((line) => line.startsWith("recovery-command: "));
  expect(commands).toEqual([`recovery-command: ${command}`]);
  const terminalLine = terminalFailure(result.stdout);
  expect(terminalLine).toBeDefined();
  if (terminal) expect(terminalLine).toMatch(terminal);
  expect(terminalLine).toMatch(/ action=repair /u);
  expect(terminalLine.endsWith(" recovery=command")).toBe(true);
  // Order: the update rollback line, the recovery command, the terminal event.
  const rollbackAt = out.indexOf(rollbackLineOf(result.stdout));
  const commandAt = out.indexOf(commands[0]);
  expect(rollbackAt).toBeLessThan(commandAt);
  expect(out[commandAt + 1]).toBe(terminalLine);
  expect(result.status).toBe(1);
  return backup;
}

export const MAY_RUN = "may still be running";
/** #1990: the state line says Orbit is stopped only when its containers are known to be. */
export const stateLine = ({ files, containers, data }) =>
  `Orbit installer: ${containers === MAY_RUN ? "Orbit may still be running" : "Orbit is stopped"}. Files: ${files}. Containers: ${containers}. Data: ${data}.`;

/**
 * The four stderr lines after the `failed:` line when the rollback could not finish (decision 7), then (#1988 ruling S)
 * AGAIN_LINE when the record is left `rolling-back` (`again`, the default), and no AGAIN_LINE at all when it is not (the
 * checks row). `first` is the line the four follow (a finishing run's "could not be undone this time either" line).
 */
export function expectStoppedLines(result, { message, whatFailed, files, containers, data, command, again = true, first }) {
  const said = orbitLines(result.stderr);
  const failedLine = first ?? `Orbit installer: the update to ${TO} failed: ${message}.`;
  const at = said.indexOf(failedLine);
  expect(at, `the failed: line in\n${said.join("\n")}`).toBeGreaterThanOrEqual(0);
  expect(said.slice(at + 1, at + 5)).toEqual([
    `Orbit installer: the previous version, ${FROM}, could not be put back: ${whatFailed}.`,
    stateLine({ files, containers, data }),
    "Orbit installer: run this in a terminal, from this folder:",
    `Orbit installer:   ${command}`,
  ]);
  if (again) expect(said[at + 5], "the line that sends the person back to the update (ruling S)").toBe(AGAIN_LINE);
  else expect(said, "no AGAIN_LINE where the record is not left rolling-back").not.toContain(AGAIN_LINE);
}

// --- #2050: the undo is complete, the previous version did not start -----------------------------
// (issue #2050, section 3 "The lines"): the record is closed, result=not-ready, the way out is Repair.

export const NOT_READY_N1 = `Orbit installer: the update to ${TO} that failed earlier has now been undone, but the previous version did not start.`;
export const NOT_READY_N1P = `Orbit installer: the update to ${TO} that did not finish earlier has now been undone, but the previous version did not start.`;
export const NOT_READY_N4 = "Orbit installer: nothing is left for the update to finish. To see why Orbit is not starting, and to start it, run Repair in a terminal, from this folder:";
export const NOT_READY_N5 = `Orbit installer:   ${REPAIR_LINE}`;
/** N2: the data restored (`backup`), or unchanged (`backup` null); #1990: "not ready" when the containers may still run. */
export const notReadyN2 = (whatFailed, backup, state = "running") =>
  backup === null
    ? `Orbit installer: the previous version, ${FROM}, is back in this folder with your settings and data as they were before the update, but it is not ${state}: ${whatFailed}.`
    : `Orbit installer: the previous version, ${FROM}, is back in this folder with your settings and data as they were before the update (data restored from ${backup}), but it is not ${state}: ${whatFailed}.`;
const escapeRe = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * The machine side of a closed rollback (result=not-ready): the running event and no completed one, the `update rollback`
 * line, the repair command, the terminal event with action=repair right after it. Returns the backup.
 */
export function expectNotReadyRollback(result, { data, backup = backupPathOf(result.stdout), terminal, containers = "stopped" } = {}) {
  const all = events(result.stdout);
  expect(all, "the rollback running event").toContain(ROLLBACK_RUNNING);
  expect(all.some((line) => ROLLBACK_COMPLETED.test(line)), "no rollback completed event").toBe(false);
  expect(rollbackLineOf(result.stdout)).toBe(rollbackLine(`result=not-ready files=restored containers=${containers} data=${data} backup=${backup}`));
  const out = lines(result.stdout);
  const commands = out.filter((line) => line.startsWith("recovery-command: "));
  expect(commands).toEqual([`recovery-command: ${REPAIR_LINE}`]);
  const terminalLine = terminalFailure(result.stdout);
  expect(terminalLine, "a terminal failed event").toBeDefined();
  if (terminal) expect(terminalLine).toMatch(terminal);
  expect(terminalLine).toMatch(/ action=repair /u);
  expect(terminalLine.endsWith(" recovery=command")).toBe(true);
  const rollbackAt = out.indexOf(rollbackLineOf(result.stdout));
  const commandAt = out.indexOf(commands[0]);
  expect(rollbackAt).toBeLessThan(commandAt);
  expect(out[commandAt + 1]).toBe(terminalLine);
  return backup;
}

/**
 * The stderr side: `first` (default: the update's unchanged `failed:` line), then N2 to N5, N5 the last line; no line
 * says "run the update again" or "keep Orbit stopped". `whatFailed` and `containers` are pinned when given.
 */
export function expectNotReadyLines(result, { first, whatFailed, data, backup, containers, said = orbitLines(result.stderr) }) {
  const at = first === undefined ? said.findIndex((line) => line.startsWith(`Orbit installer: the update to ${TO} failed: `)) : said.indexOf(first);
  expect(at, `the first line in\n${said.join("\n")}`).toBeGreaterThanOrEqual(0);
  const restored = data === "restored";
  const [n2, n3, n4, n5] = said.slice(at + 1, at + 5);
  if (whatFailed === undefined) {
    const head = notReadyN2("", restored ? backup : null).slice(0, -1);
    expect(n2?.startsWith(head), `N2 in\n${said.join("\n")}`).toBe(true);
  } else expect(n2).toBe(notReadyN2(whatFailed, restored ? backup : null, containers === MAY_RUN ? "ready" : "running"));
  const dataText = restored ? `restored from ${backup}` : `not changed by the update; the backup is ${backup}`;
  if (containers === undefined) expect(n3).toMatch(new RegExp(`^Orbit installer: Orbit is stopped\\. Files: the previous version's\\. Containers: .+\\. Data: ${escapeRe(dataText)}\\.$`, "u"));
  else expect(n3).toBe(stateLine({ files: "the previous version's", containers, data: dataText }));
  expect([n4, n5]).toEqual([NOT_READY_N4, NOT_READY_N5]);
  expect(said.at(-1), "N5 is the last line").toBe(NOT_READY_N5);
  expect(said.filter((line) => /run the update again/iu.test(line) || /keep orbit stopped/iu.test(line))).toEqual([]);
}

/** Index of the first call log line matching `pattern` (a RegExp or a predicate) at or after `from`, or -1 (also when `from` is -1: the step before it was not found). */
export function callIndex(calls, pattern, from = 0) {
  if (from < 0) return -1;
  const matches = typeof pattern === "function" ? pattern : (line) => pattern.test(line);
  for (let index = from; index < calls.length; index += 1) if (matches(calls[index])) return index;
  return -1;
}
/** Every write of the update record, in order: its index in the call log (FAKE_FILE_CALLS logs the move) and its fields (from the mv log). */
export function recordWritesInCalls(result) {
  const calls = callLines(result);
  const at = calls.map((line, index) => (/^mv .*(^|[ /])update-record$/u.test(line) ? index : -1)).filter((index) => index >= 0);
  const writes = recordWrites(result.mvLog);
  expect(at.length, "every record move was logged twice").toBe(writes.length);
  return writes.map((fields, index) => ({ at: at[index], fields }));
}
/** The record write whose fields match `wanted`, after the update's start (`from`). */
export const writeOf = (writes, wanted, from = 0) => writes.find(({ at, fields }) => at >= from && Object.entries(wanted).every(([key, value]) => fields[key] === value));
/** The compose subcommand a call log line runs, with the project and env-file flags taken off. */
export const composeRest = (line) => line.replace(/^docker compose --project-name \S+ --env-file \S+ /u, "");
export const isStackStop = (line) => line.startsWith("docker compose ") && /^stop\b/u.test(composeRest(line)) && !/\borbit-/u.test(composeRest(line));
export const isStackStart = (line) => line.startsWith("docker compose ") && /^start\b/u.test(composeRest(line)) && !/\borbit-/u.test(composeRest(line));
export const isUpdateUp = (line) => line.startsWith("docker compose ") && /^up\b/u.test(composeRest(line)) && !composeRest(line).includes("--no-start");
export const isNoStartUp = (line) => line.startsWith("docker compose ") && /^up\b/u.test(composeRest(line)) && composeRest(line).includes("--no-start");
export const isAppProbe = (line) => line.includes(" exec -T orbit-app node -e ") && line.includes("/api/health");

/** At steps 4 and 5 (decision 6): after `from`, orbit-app is stopped and orbit-db is left running; the installer never starts orbit-app. */
export function expectAppStoppedDatabaseLeft(result, from) {
  const after = callLines(result).slice(from + 1).filter((line) => line.startsWith("docker compose "));
  expect(after.some((line) => /^stop\b/u.test(composeRest(line)) && /\borbit-app\b/u.test(composeRest(line))), "orbit-app is stopped").toBe(true);
  expect(after.filter((line) => /^(stop|down|rm|kill)\b/u.test(composeRest(line)) && (/\borbit-db\b/u.test(composeRest(line)) || !/\borbit-/u.test(composeRest(line)))), "orbit-db is left running").toEqual([]);
  expect(after.filter((line) => /^(start|up|restart)\b/u.test(composeRest(line))), "nothing is started after the step failed").toEqual([]);
}
