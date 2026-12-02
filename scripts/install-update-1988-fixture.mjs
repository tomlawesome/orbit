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
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, expect } from "vitest";

import { failOnProcessDeadline, processGuard } from "./process-budget.mjs";
import { baseEnvironment, copyInstalledFolder, installScript, makeFakeBin, readOptional, runInstallSignalled, scratchDir, treeSnapshot } from "./install-test-support.mjs";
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

// #2021 (section A): a refusal that means the record and what it left do not match prints the phrase of its reason
// and writes `<stamp>/update-refused` beside the record. DOES_NOT_MATCH above stays the line of the two refusals that
// mean the record changed under the run (a claim that lost a race; a record that appeared after the plan): no marker.
export const REASON_PHRASE = {
  "records-several": "more than one unfinished update's record stands",
  "record-fields": "its record's fields cannot be used",
  "files-copy": "its copy of the previous files is missing or is not the previous version's",
  "live-image": "the image this folder runs is not the one its record names",
  "staging-folder": "a staging folder stands in a shape no update leaves",
};
/** The real-run refusal line for a reason code (without the plan-only and could-not-write variants). */
export const refusalLine = (code) =>
  `Orbit installer: an earlier update in this folder did not finish, and ${REASON_PHRASE[code]}, so nothing was touched. The reason is recorded for Repair. Run Repair from this folder: it shows what stands and, where that is safe, offers to set the unfinished update aside.`;
const REFUSED_MARKER = /(^|\/)update-refused$/u;
/** The marker beside a record: three lines (the record's SHA-256, the reason code, a UTC time), a regular file, mode 0600. */
export function expectRefusalMarker(recordPath, code) {
  const markerPath = join(dirname(recordPath), "update-refused");
  expect(existsSync(markerPath), `${markerPath} is written`).toBe(true);
  const stats = lstatSync(markerPath);
  expect(stats.isFile(), "the marker is a regular file").toBe(true);
  expect((stats.mode & 0o777).toString(8), "the marker's mode").toBe("600");
  const lines = readFileSync(markerPath, "utf8").replace(/\n$/u, "").split("\n");
  expect(lines, "three lines").toHaveLength(3);
  expect(lines[0]).toBe(`record-sha256=${createHash("sha256").update(readFileSync(recordPath)).digest("hex")}`);
  expect(lines[1]).toBe(`reason=${code}`);
  expect(lines[2]).toMatch(/^at=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u);
}
/** A snapshot (file or tree map keyed by path relative to the folder) without any refusal marker. */
export const withoutRefusalMarkers = (snapshot) => Object.fromEntries(Object.entries(snapshot).filter(([name]) => !REFUSED_MARKER.test(name)));
/** Every refusal marker the install folder holds (paths relative to the dated-folder root). */
export const refusalMarkers = (dir) => listAll(join(dir, "orbit-install-backups")).filter((path) => REFUSED_MARKER.test(path));
/**
 * The refusal wrote a marker beside each of `records` for `code` and no other: afterwards the folder, apart from those
 * markers, equals `before` (a map from `snapshot()`, taken before the run). Returns nothing.
 */
export function expectRefusedFolder(dir, records, code, before, snapshot = filesOnly) {
  for (const record of records) expectRefusalMarker(record, code);
  expect(refusalMarkers(dir).length, "a marker beside each record named and no other").toBe(records.length);
  expect(withoutRefusalMarkers(snapshot(dir)), "everything else in the folder as it was").toEqual(before);
}
export const RUNNING_LINE = (pid) =>
  `Orbit installer: another update is running in this folder (process ${pid}). Nothing was changed. Wait for it to finish, then run the update again if it is still needed.`;
export const REPAIR_COMMAND = "bash scripts/repair.sh --check";
export const STAMP = "20261127T101500Z";

// #1988 ruling T (note 75034): the rollback's "do not start" guard, and its README.txt.
export const GUARD = ".orbit-install-staging.rollback";
export const GUARD_README = [
  "Orbit: an update in this folder failed, and putting the previous version back has not finished.",
  "Do not start Orbit and do not remove this folder: the database may still hold what the newer version wrote.",
  "Run the update again from this folder (./update.sh). It finishes putting the previous version back and removes this folder itself.",
];
/** Makes the guard in its exact shape (ruling T): a real folder, 0700, holding README.txt alone, 0600, the three lines. */
export function makeGuard(dir) {
  const guard = join(dir, GUARD);
  mkdirSync(guard, { mode: 0o700 });
  chmodSync(guard, 0o700);
  writeFileSync(join(guard, "README.txt"), `${GUARD_README.join("\n")}\n`, { mode: 0o600 });
  chmodSync(join(guard, "README.txt"), 0o600);
  return guard;
}
/** The guard is there in its exact shape. */
export function expectGuard(dir, label = "the guard") {
  const guard = join(dir, GUARD);
  expect(existsSync(guard), label).toBe(true);
  expect(lstatSync(guard).isDirectory(), `${label} is a real folder`).toBe(true);
  expect((lstatSync(guard).mode & 0o777).toString(8), `${label}'s mode`).toBe("700");
  expect(readdirSync(guard), `${label} holds README.txt alone`).toEqual(["README.txt"]);
  expect(lstatSync(join(guard, "README.txt")).isFile()).toBe(true);
  expect((lstatSync(join(guard, "README.txt")).mode & 0o777).toString(8), "README.txt's mode").toBe("600");
  expect(readFileSync(join(guard, "README.txt"), "utf8")).toBe(`${GUARD_README.join("\n")}\n`);
}
/** Staging-named entries in the folder. */
export const stagingNames = (dir) => readdirSync(dir).filter((name) => name.startsWith(".orbit-install-staging")).sort();

/** The update under `setsid -w`: no controlling terminal, so /dev/tty cannot be opened, wherever the suite runs (the unattended run). */
export function updateDetached(targetDir, extraEnv = {}, args = []) {
  const binDir = makeFakeBin();
  const logDir = mkdtempSync(join(tmpdir(), "orbit-install-log-"));
  const mvLog = extraEnv.FAKE_MV_LOG ?? join(scratchDir("mvlog-1988"), "mv.jsonl");
  const result = failOnProcessDeadline(
    spawnSync("setsid", ["-w", "bash", installScript, "--plain", "--update", ...args], {
      cwd: targetDir,
      encoding: "utf8",
      env: { ...baseEnvironment(binDir, logDir), ...updateEnv({ FAKE_MV_LOG: mvLog, ...extraEnv }) },
      ...processGuard(),
    }),
    { label: "updateDetached" },
  );
  return { ...result, logDir, mvLog, calls: readOptional(join(logDir, "calls.log")) };
}

/**
 * The update, spawned detached (no terminal), killed with SIGKILL once `marker` appears in FAKE_STATE_DIR, as a power
 * cut would: the run's process group and, when the marker holds a pid, that process's own group too. A held step runs
 * its command under `timeout`, in a group of its own that a kill of the run's group does not reach, and the hung
 * command would hold the run's output open. Resolves when the output closes: { signalSent, status, stdout, stderr,
 * logDir, calls }.
 */
// #2028 review: `whileHeld(pid)`, when given, is called once the marker appears and before the kill, with the held
// run's pid, so a test can run something (a second update) while the first holds its step; its result is returned as
// `held`.
export function updateKilledAt(targetDir, extraEnv, marker, args = [], { whileHeld } = {}) {
  const stateDir = extraEnv.FAKE_STATE_DIR;
  const binDir = makeFakeBin();
  const logDir = mkdtempSync(join(tmpdir(), "orbit-install-log-"));
  const mvLog = extraEnv.FAKE_MV_LOG ?? join(scratchDir("mvlog-1988"), "mv.jsonl");
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [installScript, "--plain", "--update", ...args], {
      cwd: targetDir,
      env: { ...baseEnvironment(binDir, logDir), ...updateEnv({ FAKE_MV_LOG: mvLog, ...extraEnv }) },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const killGroup = (pid) => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // gone
      }
    };
    let stdout = "";
    let stderr = "";
    let signalSent = false;
    let held;
    const tryKill = () => {
      if (signalSent || !existsSync(join(stateDir, marker))) return;
      signalSent = true;
      if (whileHeld) {
        try {
          held = whileHeld(child.pid);
        } catch (error) {
          held = { error };
        }
      }
      killGroup(child.pid);
      const hung = Number(readOptional(join(stateDir, marker)).trim());
      if (Number.isInteger(hung) && hung > 0) {
        try {
          const stat = readFileSync(`/proc/${hung}/stat`, "utf8");
          killGroup(Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]));
        } catch {
          // gone
        }
        try {
          process.kill(hung, "SIGKILL");
        } catch {
          // gone
        }
      }
    };
    const poll = setInterval(tryKill, 50);
    const deadline = setTimeout(() => {
      killGroup(child.pid);
      reject(new Error(`updateKilledAt: ${marker} did not appear within 120 s\n${stdout}\n${stderr}`));
    }, 120_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      clearInterval(poll);
      clearTimeout(deadline);
      killGroup(child.pid);
      resolve({ signalSent, status, stdout, stderr, logDir, mvLog, held, calls: readOptional(join(logDir, "calls.log")) });
    });
  });
}

// --- the interrupted update, made once -----------------------------------------

let templateDir;
let beforeState;
let stampName;

/** Builds the stopped folder once; call from a `beforeAll`. */
export async function buildInterruptedTemplate() {
  if (templateDir !== undefined) return;
  const dir = installed();
  beforeState = folderState(dir);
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

/**
 * The engine's staging folder: `marker` writes `committed`; `original` leaves the previous files in rollback/original
 * (moved out of `files/`), a whole copy, so with its completion sign rollback/original.whole (#2010) unless `sign` is false.
 */
export function stagingFolder(folder, { marker, original, sign = true }) {
  const staging = join(folder.dir, ".orbit-install-staging.abc123");
  mkdirSync(staging, { mode: 0o700 });
  if (marker) writeFileSync(join(staging, "committed"), "");
  if (original) renameSync(folder.filesDir, join(staging, "rollback-original-tmp"));
  mkdirSync(join(staging, "rollback"), { recursive: true, mode: 0o700 });
  if (original) renameSync(join(staging, "rollback-original-tmp"), join(staging, "rollback", "original"));
  if (original && sign) writeFileSync(join(staging, "rollback", "original.whole"), "", { mode: 0o600 });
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
