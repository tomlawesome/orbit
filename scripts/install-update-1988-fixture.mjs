// Shared fixture for the #1988 suites (an update that was stopped part way, and
// what the next run does with its record). Written from the specification
// alone (issue #1988, notes 72943, 73034, 73076, and the design ruling G-I,
// note 74625), before the change.
//
// An interrupted update is made for real once per suite: the #1987 fixture's
// update (v1.1.0 to v1.2.0 by the real engine, against the fake docker) is
// stopped with SIGKILL while the new build's application probe hangs. That
// leaves what a power cut leaves: the committed files, the record at `started`,
// the previous files in `files/`, and the verified backup. Each test then
// takes a copy of that folder and shapes it (another record state, a staging
// folder, a record from another process) with the helpers below. A record the
// build under test did not write has no `pid=` line, which the ruling reads as
// a dead run; tests that need a live or dead process say so with `pid=`.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, expect } from "vitest";

import { copyInstalledFolder, runInstallSignalled, scratchDir, treeSnapshot } from "./install-test-support.mjs";
import {
  NEW_IMAGE,
  OLD_IMAGE,
  callLines,
  composeRest,
  folderState,
  installed,
  listAll,
  orbitLines,
  parseFields,
  updateEnv,
} from "./install-update-1987-fixture.mjs";

export { callLines, composeRest, folderState, listAll, orbitLines, parseFields, NEW_IMAGE, OLD_IMAGE };

export const RESUME_LINE = (to) => `Continuing the update to ${to} that stopped on `;
export const ROLLBACK_INTERRUPTED = "The last update's rollback was interrupted.";
export const STOPPED_WRITING =
  "Orbit installer: an earlier update in this folder was stopped while it was writing its files, so this update did not start. Run Repair from this folder, which puts the previous files back, then run the update again.";
export const DOES_NOT_MATCH =
  "Orbit installer: an earlier update in this folder did not finish, and what it left does not match its record, so nothing was touched. Run Repair from this folder to see what stands.";
export const RUNNING_LINE = (pid) =>
  `Orbit installer: another update is running in this folder (process ${pid}). Nothing was changed. Wait for it to finish, then run the update again if it is still needed.`;
export const REPAIR_COMMAND = "bash scripts/repair.sh --check";
export const STAMP = "20261127T101500Z";

// --- the interrupted update, made once -----------------------------------------

let templateDir;
let beforeState;
let originDir;
let stampName;

/** Builds the stopped folder once; call from a `beforeAll`. */
export async function buildInterruptedTemplate() {
  if (templateDir !== undefined) return;
  const dir = installed();
  beforeState = folderState(dir);
  originDir = dir;
  const stateDir = scratchDir("state-1988");
  const result = await runInstallSignalled(
    dir,
    updateEnv({
      FAKE_STATE_DIR: stateDir,
      FAKE_HANG_PROBE_FOR_IMAGE: JSON.stringify({ [NEW_IMAGE]: "orbit-app" }),
      ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60",
    }),
    { signal: "SIGKILL", marker: "hung-probe", args: ["--plain", "--update"] },
  );
  expect(result.signalSent, "the update was killed while the new build was starting").toBe(true);
  const root = join(dir, "orbit-install-backups");
  const stamps = readdirSync(root).filter((name) => existsSync(join(root, name, "update-record")));
  expect(stamps, "one update record left by the killed update").toHaveLength(1);
  stampName = stamps[0];
  expect(parseFields(readFileSync(join(root, stampName, "update-record"), "utf8")).state).toBe("started");
  expect(existsSync(join(root, stampName, "files", ".env-orbit")), "the previous files copy").toBe(true);
  templateDir = dir;
}

/** The folder as it was before the killed update ran (without the two backup folders). */
export const stateBeforeUpdate = () => beforeState;

/** A copy of the stopped folder, its record's backup path pointed at the copy. */
export function stoppedFolder() {
  const dir = copyInstalledFolder(templateDir);
  const folder = {
    dir,
    stamp: stampName,
    datedDir: join(dir, "orbit-install-backups", stampName),
    recordPath: join(dir, "orbit-install-backups", stampName, "update-record"),
    filesDir: join(dir, "orbit-install-backups", stampName, "files"),
  };
  const fields = readRecord(folder);
  folder.backup = join(dir, "backups", basename(fields.backup));
  writeRecord(folder, { backup: folder.backup });
  expect(existsSync(folder.backup), "the backup the record names").toBe(true);
  return folder;
}

// --- shaping a folder ---------------------------------------------------------

export function readRecord(folder, path = folder.recordPath) {
  return parseFields(readFileSync(path, "utf8"));
}
export const recordText = (folder, path = folder.recordPath) => readFileSync(path, "utf8");

/** Sets (string) or removes (null) record lines, keeping the order; a new key goes last. */
export function writeRecord(folder, changes, path = folder.recordPath) {
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  const kept = [];
  const seen = new Set();
  for (const line of lines) {
    const key = line.slice(0, line.indexOf("="));
    if (key in changes) {
      seen.add(key);
      if (changes[key] !== null) kept.push(`${key}=${changes[key]}`);
    } else kept.push(line);
  }
  for (const [key, value] of Object.entries(changes)) if (!seen.has(key) && value !== null) kept.push(`${key}=${value}`);
  writeFileSync(path, `${kept.join("\n")}\n`, { mode: 0o600 });
}

/** A record in a dated folder of its own, as another run would have left it. */
export function addRecord(dir, stamp, fields, name = "update-record") {
  const folder = join(dir, "orbit-install-backups", stamp);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, name), `${Object.entries(fields).map(([key, value]) => `${key}=${value}`).join("\n")}\n`, { mode: 0o600 });
  return join(folder, name);
}

/** The live .env-orbit's image, set (the previous image names a folder the update never committed). */
export function setLiveImage(dir, image, extra = {}) {
  const path = join(dir, ".env-orbit");
  let text = readFileSync(path, "utf8").replace(/^ORBIT_IMAGE=.*$/mu, `ORBIT_IMAGE=${image}`);
  for (const [key, value] of Object.entries(extra)) text = new RegExp(`^${key}=`, "mu").test(text) ? text.replace(new RegExp(`^${key}=.*$`, "mu"), `${key}=${value}`) : `${text.replace(/\n?$/u, "\n")}${key}=${value}\n`;
  writeFileSync(path, text, { mode: 0o600 });
}

/** The engine's staging folder: `marker` writes `committed`; `original` leaves the previous files in rollback/original (moved out of `files/`). */
export function stagingFolder(folder, { marker, original }) {
  const staging = join(folder.dir, ".orbit-install-staging.abc123");
  mkdirSync(staging, { mode: 0o700 });
  if (marker) writeFileSync(join(staging, "committed"), "");
  if (original) renameSync(folder.filesDir, join(staging, "rollback-original-tmp"));
  mkdirSync(join(staging, "rollback"), { recursive: true, mode: 0o700 });
  if (original) renameSync(join(staging, "rollback-original-tmp"), join(staging, "rollback", "original"));
  return staging;
}

// --- processes the record can name ---------------------------------------------

/** Field 22 of /proc/<pid>/stat: the process's start time. */
export function processStart(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
}

const holders = [];
afterEach(() => {
  while (holders.length > 0) holders.pop().kill("SIGKILL");
});
/** A running process another update could be: its pid and start time. */
export function liveProcess() {
  const child = spawn("sleep", ["600"], { stdio: "ignore" });
  holders.push(child);
  return { pid: child.pid, start: processStart(child.pid) };
}
/** A pid no process has (a child that has already ended). */
export const deadPid = () => spawnSync("true").pid;

// --- reading the results -------------------------------------------------------

const CHANGING = /^(up|start|stop|restart|kill|rm|down|create|pull)\b/u;
export const isApplyRun = (line) => line.startsWith("docker run ") && line.includes("/opt/orbit/cli/orbit.js install") && line.includes(" --planned ");
export const backupRuns = (result) => callLines(result).filter((line) => line.startsWith("backup.sh"));
export const restoreCalls = (result) => callLines(result).filter((line) => line.startsWith("restore.sh"));
/** Everything a refused run must not have done: any change to the stack, an apply run, a backup, a restore. */
export function changesMade(result) {
  return callLines(result).filter(
    (line) => (line.startsWith("docker compose ") && CHANGING.test(composeRest(line))) || isApplyRun(line) || line.startsWith("backup.sh") || line.startsWith("restore.sh"),
  );
}
/** Files and their modes, apart from empty folders (a refused run may leave its own dated folder empty, never a record in it). */
export const filesOnly = (dir) => Object.fromEntries(Object.entries(treeSnapshot(dir)).filter(([name]) => !name.endsWith("/")));
export const datedFolders = (dir) => (existsSync(join(dir, "orbit-install-backups")) ? readdirSync(join(dir, "orbit-install-backups")).sort() : []);
export const updateRecords = (dir) => listAll(join(dir, "orbit-install-backups")).filter((path) => /(^|\/)update-record$/u.test(path));
export const stoppedRecords = (dir) => listAll(join(dir, "orbit-install-backups")).filter((path) => /update-record(\.\d)?\.stopped$/u.test(path));
export const recoveryCommands = (stdout) => stdout.replaceAll("\r", "").split("\n").filter((line) => line.startsWith("recovery-command: "));

/** The `update plan` line's fields, percent-decoded. */
export function planFields(stdout) {
  const found = stdout.replaceAll("\r", "").split("\n").filter((line) => line.startsWith("update plan "));
  expect(found, "one update plan line").toHaveLength(1);
  const keys = found[0].slice("update plan ".length).split(" ").map((part) => part.slice(0, part.indexOf("=")));
  return { keys, fields: Object.fromEntries(Object.entries(parseFields(found[0].slice("update plan ".length))).map(([key, value]) => [key, decodeURIComponent(value)])) };
}
export const stderrOrbit = (result) => orbitLines(result.stderr);
