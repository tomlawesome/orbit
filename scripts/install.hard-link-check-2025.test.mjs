// #2025 (audit C finding O-L1): the installer checks that its folder can make
// hard links before it changes anything. Written from the specification alone
// (the issue's design and the build specification note), before the change.
//
// The check makes a temporary file named `.orbit-link-check.<pid>.XXXXXX` in the
// folder, hard-links it under the same name plus `.ln`, confirms the link and
// removes both; it leaves nothing behind. It runs at the start of every run that
// is not plan-only, on the install folder, and (an update) on the backup folder
// (the nearest existing folder above it when it is not there yet). A run's
// clear-up removes only regular files of that exact name pattern whose pid is
// no longer alive; a folder, a symbolic link or a file of a live process is left.
//
// Links are refused by a fake `ln` first on PATH (this file's own shim; the
// shared fake bin is untouched): FAKE_LN_REFUSE_DIR / FAKE_LN_REFUSE_DIR_2 name
// folders in which making a link fails with the system's "Operation not
// permitted"; FAKE_LN_KILL_PARENT=1 kills the installer's shell (SIGKILL) when it
// makes a check link; FAKE_LN_MEET=<folder> holds each check link until two have
// arrived there, so two checks overlap; FAKE_LN_LOG logs each call; FAKE_LN_COPY=1 makes a check link a plain
// copy (`cp`, exit 0), so the link is made but is not the same file.
//
// Choices made here where the specification is silent:
// - The system's error inside the parentheses is checked only for containing
//   "Operation not permitted" (the shim's words) in the hard-link refusals, and
//   for being non-empty in the read-only case (whose wording is the host's).
// - The folder named in a line is accepted spelled as the path the test made or
//   as its real path, in no quote or one quote character. For a backup folder
//   that does not exist yet, either that folder or the folder above it that was
//   checked is accepted.
// - The refusals for an install folder come before any engine run (the check
//   is the first step); a backup-folder refusal for --update likewise.
// - The "killed during the check" test kills the installer's shell from the
//   shim; if that kill misses (the shim is not a direct child), the test plants
//   a hand-made leftover of the same shape and says so on the console.

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_DEADLINE_MS, PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard, processWatchdog } from "./process-budget.mjs";
import {
  baseEnvironment,
  copyInstalledFolder,
  fakeBackupAssetsEnv,
  installScript,
  makeFakeBin,
  makePreprovisionedDeployment,
  makeTarget,
  readOptional,
  realPath,
  recognisedVolume,
  runInstall,
  scratchDir,
  treeSnapshot,
} from "./install-test-support.mjs";
import { OLD_IMAGE, updateEnv as stoppedUpdateEnv } from "./install-update-1987-fixture.mjs";
import { buildInterruptedTemplate, makeGuard, stoppedFolder, writeRecord } from "./install-update-1988-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

// --- the fake ln --------------------------------------------------------------

const TEST_WAIT_SH = fileURLToPath(new URL("./test-wait.sh", import.meta.url));

const LN_SHIM = String.raw`#!/bin/sh
last=""
first=""
for a in "$@"; do
  last="$a"
  case "$a" in -*) ;; *) [ -n "$first" ] || first="$a" ;; esac
done
if [ -n "$FAKE_LN_LOG" ]; then printf 'ln %s\n' "$*" >> "$FAKE_LN_LOG"; fi
real=$(cd "$(dirname -- "$last")" 2>/dev/null && pwd -P)
for refused in "$FAKE_LN_REFUSE_DIR" "$FAKE_LN_REFUSE_DIR_2"; do
  if [ -n "$refused" ] && [ "$real" = "$refused" ]; then
    q="'"
    printf 'ln: failed to create hard link %s%s%s => %s%s%s: Operation not permitted\n' "$q" "$last" "$q" "$q" "$first" "$q" >&2
    exit 1
  fi
done
case "$last" in
  *.orbit-link-check.*)
    if [ -n "$FAKE_LN_COPY" ]; then cp -- "$first" "$last"; exit 0; fi
    if [ -n "$FAKE_LN_KILL_PARENT" ]; then kill -9 "$PPID"; exit 1; fi
    if [ -n "$FAKE_LN_MEET" ]; then
      : > "$FAKE_LN_MEET/arrived.$$"
      . "$FAKE_TEST_WAIT_SH"
      wait_until "" sh -c 'set -- "$1"/arrived.*; [ "$#" -ge 2 ]' meet "$FAKE_LN_MEET"
    fi ;;
esac
exec /usr/bin/ln "$@"
`;

/** The shared fake bin with this file's ln in place of its own. */
function shimBin() {
  const binDir = makeFakeBin();
  writeFileSync(join(binDir, "ln"), LN_SHIM);
  chmodSync(join(binDir, "ln"), 0o755);
  return binDir;
}

function resultOf(raw, logDir) {
  return {
    ...raw,
    logDir,
    calls: readOptional(join(logDir, "calls.log")),
    engineRuns: readOptional(join(logDir, "engine.log")).split("\n").filter(Boolean),
    backupRuns: readOptional(join(logDir, "backup.log")).split("\n").filter(Boolean),
    lnCalls: readOptional(join(logDir, "ln.log")).split("\n").filter(Boolean),
  };
}

/** install.sh in `targetDir` with the shim's ln; `detached` runs it under `setsid -w` (no controlling terminal). */
function run(targetDir, extraEnv, args, { detached = false } = {}) {
  const binDir = shimBin();
  const logDir = mkdtempSync(join(tmpdir(), "orbit-install-log-"));
  const env = { ...baseEnvironment(binDir, logDir), FAKE_LN_LOG: join(logDir, "ln.log"), ...extraEnv };
  const command = detached ? "setsid" : "bash";
  const argv = detached ? ["-w", "bash", installScript, ...args] : [installScript, ...args];
  const raw = failOnProcessDeadline(spawnSync(command, argv, { cwd: targetDir, encoding: "utf8", env, ...processGuard() }), { label: "hard-link-check run" });
  return resultOf(raw, logDir);
}

/** The same run, not waited for: resolves when it ends. */
function runAsync(targetDir, extraEnv, args) {
  const binDir = shimBin();
  const logDir = mkdtempSync(join(tmpdir(), "orbit-install-log-"));
  const env = { ...baseEnvironment(binDir, logDir), FAKE_LN_LOG: join(logDir, "ln.log"), ...extraEnv };
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [installScript, ...args], { cwd: targetDir, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const watchdog = processWatchdog({
      label: "a concurrent install run",
      kill: () => child.kill("SIGKILL"),
      idleMs: PROCESS_DEADLINE_MS * 3,
      ceilingMs: PROCESS_DEADLINE_MS * 3,
    });
    child.on("error", reject);
    child.on("close", (status, signal) => {
      watchdog.stop();
      if (watchdog.reason) return reject(watchdog.error({ stdout, stderr }));
      resolve(resultOf({ status, signal, stdout, stderr }, logDir));
    });
  });
}

// --- fixtures -----------------------------------------------------------------

function installedTemplate() {
  const targetDir = makeTarget();
  makePreprovisionedDeployment(targetDir);
  const result = runInstall(targetDir, fakeBackupAssetsEnv("installed"), ["--plain", "--install"]);
  expect(result.status, result.stderr).toBe(0);
  return targetDir;
}
let template;
/** A fresh copy of an installed folder (a real plain install). */
const installed = () => copyInstalledFolder((template ??= installedTemplate()));

const ownEnv = () => {
  const own = recognisedVolume("orbit");
  return { FAKE_VOLUMES: own.volume, FAKE_PS: JSON.stringify(own.ps), FAKE_CONTAINER_IMAGES: JSON.stringify(own.images) };
};
const updateEnv = (extra = {}) => ({ ...fakeBackupAssetsEnv("new"), ...ownEnv(), ...extra });

/** A pid no process has: a child that has already ended. */
const deadPid = () => spawnSync("true").pid;

/** A leftover pair as an interrupted check leaves it: the file and its hard link, for `pid`. */
function plantLeftover(dir, pid, suffix = "abc123") {
  const file = join(dir, `.orbit-link-check.${pid}.${suffix}`);
  writeFileSync(file, "");
  const link = `${file}.ln`;
  linkSync(file, link);
  return [file, link];
}

/** Every entry under `dir`, however deep, whose name holds `.orbit-link-check`. */
function linkCheckEntries(dir) {
  const found = [];
  const walk = (relative) => {
    for (const entry of readdirSync(join(dir, relative), { withFileTypes: true })) {
      const path = join(relative, entry.name);
      if (entry.name.includes(".orbit-link-check")) found.push(path);
      if (entry.isDirectory()) walk(path);
    }
  };
  walk("");
  return found;
}

// --- reading the results --------------------------------------------------------

const textLines = (text) => text.replaceAll("\r", "").split("\n");
const orbitLines = (result) => textLines(result.stderr).filter((line) => line.startsWith("Orbit installer: "));
const allLines = (result) => [...textLines(result.stdout), ...textLines(result.stderr)];
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const quoted = (folders) => `["']?(?:${folders.map(escape).join("|")})["']?`;
/** The folder spelled as made and as resolved. */
const spellings = (...paths) => [...new Set(paths.flatMap((path) => [path, realPath(path)]))];

const installFolderLine = (folders) =>
  new RegExp(
    `^Orbit installer: Orbit needs its folder on a disk that can make hard links, and ${quoted(folders)} cannot \\(.*Operation not permitted.*\\)\\. Nothing was changed\\. Use a folder on a disk that can; to move an existing install, see "Moving or renaming the deployment folder" in docs/operating\\.md\\.$`,
    "u",
  );
const notSameFileLine = (folders) =>
  new RegExp(
    `^Orbit installer: Orbit needs its folder on a disk that can make hard links, and ${quoted(folders)} cannot \\(.*the link it made is not the same file.*\\)\\. Nothing was changed\\. Use a folder on a disk that can; to move an existing install, see "Moving or renaming the deployment folder" in docs/operating\\.md\\.$`,
    "u",
  );
const backupFolderLine = (folders) =>
  new RegExp(
    `^Orbit installer: Orbit needs its backup folder on a disk that can make hard links, and ${quoted(folders)} cannot \\(.*Operation not permitted.*\\)\\. Nothing was changed\\. Set ORBIT_BACKUP_DIR to a folder on a disk that can: see "What you need" in docs/installing\\.md\\.$`,
    "u",
  );
const couldNotCheckLine = (folders) =>
  new RegExp(
    `^Orbit installer: Orbit could not check that ${quoted(folders)} can make hard links \\(.+\\)\\. Nothing was changed\\. Put that right, then run this again\\.$`,
    "u",
  );
const NO_CHECK_LINES = /make hard links|could not check that/u;

const pulls = (result) => result.calls.split("\n").filter((line) => /^docker (compose .* )?pull\b/u.test(line));
const stackChanges = (result) => result.calls.split("\n").filter((line) => /^docker compose .* (up|down|stop|start|restart|kill|rm|create)( |$)/u.test(line) || /^docker (stop|rm|kill|volume rm)\b/u.test(line));
const outcomes = (result, reason, action) => allLines(result).filter((line) => line.startsWith("phase=") && line.includes(` reason=${reason} action=${action}`) && !line.includes(" state=running"));

/**
 * A refusal that changed nothing: the one exact line on stderr, the outcome with its reason and action, a non-zero
 * exit, no pull and no change to the stack, no engine run, no backup run, the install folder as it was, nothing of
 * the check left in it.
 */
function expectRefused(result, { line, action = "abort", dir, before, pull = true }) {
  expect(result.status, `${result.stdout}\n${result.stderr}`).not.toBe(0);
  expect(result.signal).toBeNull();
  const said = orbitLines(result).filter((candidate) => NO_CHECK_LINES.test(candidate));
  expect(said, "exactly one line about the check").toHaveLength(1);
  expect(said[0]).toMatch(line);
  expect(outcomes(result, "hard-links", action), "the outcome line").toHaveLength(1);
  if (pull) expect(pulls(result), "no image was pulled").toEqual([]);
  expect(stackChanges(result), "a running Orbit is left running").toEqual([]);
  expect(result.engineRuns, "no engine run").toEqual([]);
  expect(result.backupRuns, "no backup").toEqual([]);
  expect(treeSnapshot(dir), "the folder as it was").toEqual(before);
  expect(linkCheckEntries(dir), "nothing of the check left").toEqual([]);
}

// --- the install folder cannot make links ------------------------------------------

describe("links refused in the install folder (#2025)", () => {
  it("--install on an empty folder stops with the line and the outcome, and the folder stays empty", () => {
    const dir = makeTarget();
    const before = treeSnapshot(dir);
    expect(before).toEqual({});
    const result = run(dir, { FAKE_LN_REFUSE_DIR: realPath(dir) }, ["--plain", "--install"]);
    expectRefused(result, { line: installFolderLine(spellings(dir)), dir, before });
  });

  it("--update on an installed folder stops with the line and the outcome, byte for byte as it was", () => {
    const dir = installed();
    const before = treeSnapshot(dir);
    const result = run(dir, updateEnv({ FAKE_LN_REFUSE_DIR: realPath(dir) }), ["--plain", "--update"]);
    expectRefused(result, { line: installFolderLine(spellings(dir)), dir, before });
  });

  describe("--update on a folder holding a stopped update", () => {
    beforeAll(buildInterruptedTemplate);
    const VOLUME = recognisedVolume("orbit", OLD_IMAGE).volume;
    const stoppedRun = (folder, extra = {}) => run(folder.dir, stoppedUpdateEnv({ TZ: "UTC", FAKE_LN_REFUSE_DIR: realPath(folder.dir), ...extra }), ["--plain", "--update"], { detached: true });

    it("one to carry on (its record `committed`): stops before the lock, the record and the folder untouched", () => {
      const folder = stoppedFolder();
      writeRecord(folder, { state: "committed" });
      const before = treeSnapshot(folder.dir);
      const result = stoppedRun(folder);
      expectRefused(result, { line: installFolderLine(spellings(folder.dir)), dir: folder.dir, before });
    });

    it("one to put back (a dead `rolling-back` record, even told to finish it): stops before the lock, the record and the folder untouched", () => {
      const folder = stoppedFolder();
      writeRecord(folder, { state: "rolling-back", step: "stop", reached: "started", "database-volume": VOLUME });
      makeGuard(folder.dir);
      const before = treeSnapshot(folder.dir);
      const result = stoppedRun(folder, { ORBIT_FINISH_ROLLBACK: "yes" });
      expectRefused(result, { line: installFolderLine(spellings(folder.dir)), dir: folder.dir, before });
    });
  });
});

// --- only the backup folder cannot make links ----------------------------------------

describe("links refused only in the backup folder (#2025)", () => {
  it("--update stops with the backup-folder line, before any record or backup", () => {
    const dir = installed();
    const backups = scratchDir("backups-2025");
    const before = treeSnapshot(dir);
    const result = run(dir, updateEnv({ ORBIT_BACKUP_DIR: backups, FAKE_LN_REFUSE_DIR: realPath(backups) }), ["--plain", "--update"]);
    expectRefused(result, { line: backupFolderLine(spellings(backups)), dir, before });
    expect(readdirSync(backups), "nothing made in the backup folder").toEqual([]);
  });

  it("the same when the backup folder does not exist yet and the folder above it refuses", () => {
    const dir = installed();
    const above = scratchDir("backups-above-2025");
    const backups = join(above, "deep", "backups");
    const before = treeSnapshot(dir);
    const result = run(dir, updateEnv({ ORBIT_BACKUP_DIR: backups, FAKE_LN_REFUSE_DIR: realPath(above) }), ["--plain", "--update"]);
    expectRefused(result, { line: backupFolderLine([...spellings(above), backups, join(realPath(above), "deep", "backups")]), dir, before });
    expect(readdirSync(above), "no folder was made for the backups").toEqual([]);
  });
});

// --- a menu run, links refused only in the backup folder ----------------------------------

describe("a menu run with links refused only in the backup folder (#2025)", () => {
  it("on an installed folder stops with the backup-folder line before anything is written", () => {
    const dir = installed();
    const backups = scratchDir("backups-menu-2025");
    const before = treeSnapshot(dir);
    const choice = "status=ok\nchoice=1\naction=update\nrecreate=0\n";
    const result = run(dir, updateEnv({ ORBIT_BACKUP_DIR: backups, FAKE_LN_REFUSE_DIR: realPath(backups), FAKE_AUTO_PLAN_RESOLVES: "update", FAKE_CHOOSE_OUTCOME: choice }), ["--plain"]);
    expectRefused(result, { line: backupFolderLine(spellings(backups)), dir, before });
    expect(readdirSync(backups), "nothing made in the backup folder").toEqual([]);
  });

  it("on a folder holding a stopped rollback stops with the backup-folder line before anything is put back", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "rolling-back", step: "stop", reached: "started", "database-volume": recognisedVolume("orbit", OLD_IMAGE).volume });
    makeGuard(folder.dir);
    const backups = scratchDir("backups-rollback-2025");
    const before = treeSnapshot(folder.dir);
    const result = run(folder.dir, stoppedUpdateEnv({ TZ: "UTC", ORBIT_BACKUP_DIR: backups, FAKE_LN_REFUSE_DIR: realPath(backups), ORBIT_FINISH_ROLLBACK: "yes" }), ["--plain"], { detached: true });
    expectRefused(result, { line: backupFolderLine(spellings(backups)), dir: folder.dir, before });
    expect(readdirSync(backups), "nothing made in the backup folder").toEqual([]);
  });
});

// --- a stopped rollback whose record names another backup folder than this run's setting ---------

describe("a stopped rollback whose record names a backup folder other than the one this run is set to (#2025)", () => {
  // The put-back only reads the backup its record names; it makes no hard link in that folder (the links are the
  // lock, restore marker and install id in the install folder). So that folder is not checked, and a refusal there would strand a half rollback.
  it("the folder the record's backup lies in cannot make links, this run's backup folder can: the put-back still finishes, because it only reads that backup", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "rolling-back", step: "stop", reached: "started", "database-volume": recognisedVolume("orbit", OLD_IMAGE).volume });
    makeGuard(folder.dir);
    const recordedBackups = join(folder.dir, "backups");
    expect(existsSync(folder.backup), "the backup the record names is in the install folder's own backups").toBe(true);
    const elsewhere = scratchDir("backups-elsewhere-2025");
    const result = run(folder.dir, stoppedUpdateEnv({ TZ: "UTC", ORBIT_BACKUP_DIR: elsewhere, FAKE_LN_REFUSE_DIR: realPath(recordedBackups), ORBIT_FINISH_ROLLBACK: "yes" }), ["--plain", "--update"], { detached: true });
    const out = `${result.stdout}\n${result.stderr}`;
    expect(allLines(result).filter((line) => NO_CHECK_LINES.test(line)), out).toEqual([]);
    expect(outcomes(result, "hard-links", "abort"), out).toEqual([]);
    expect(outcomes(result, "hard-links", "retry"), out).toEqual([]);
    expect(result.signal).toBeNull();
    expect(result.status, out).toBe(1);
    expect(out).toContain("that failed earlier has now been undone");
    expect(out).toContain("is running again with your settings and data as they were before the update");
    expect(out).toContain("data restored from");
    expect(result.calls, "the files were put back").toMatch(/cp -a -- orbit-install-backups\/[^/]+\/files\//u);
    expect(result.calls, "the stack was stopped for the put-back").toContain("--env-file .env-orbit stop");
    expect(linkCheckEntries(folder.dir), "nothing of the check left in the install folder").toEqual([]);
    expect(linkCheckEntries(elsewhere), "nothing of the check left in this run's backup folder").toEqual([]);
  });
});

// --- --install does not check the backup folder -------------------------------------------

describe("--install with links refused only in the backup folder (#2025)", () => {
  it("says nothing about the check and goes as far as the engine run", () => {
    const dir = makeTarget();
    makePreprovisionedDeployment(dir);
    const backups = scratchDir("backups-install-2025");
    const result = run(dir, { ...fakeBackupAssetsEnv("installed"), ORBIT_BACKUP_DIR: backups, FAKE_LN_REFUSE_DIR: realPath(backups) }, ["--plain", "--install"]);
    expect(allLines(result).filter((line) => NO_CHECK_LINES.test(line)), `${result.stdout}\n${result.stderr}`).toEqual([]);
    expect(outcomes(result, "hard-links", "abort")).toEqual([]);
    expect(result.engineRuns.length, "the run reached the engine").toBeGreaterThan(0);
    expect(linkCheckEntries(dir)).toEqual([]);
  });
});

// --- an ln that copies ----------------------------------------------------------------------

describe("an ln that copies instead of linking (#2025)", () => {
  it("--update on an installed folder stops with the line saying the link is not the same file, and leaves nothing of the check", () => {
    const dir = installed();
    const before = treeSnapshot(dir);
    const result = run(dir, updateEnv({ FAKE_LN_COPY: "1" }), ["--plain", "--update"]);
    expectRefused(result, { line: notSameFileLine(spellings(dir)), dir, before });
  });
});

// --- a menu run -------------------------------------------------------------------------

describe("a menu run on an installed folder (#2025)", () => {
  it("stops the same way as --update, before anything is written", () => {
    const dir = installed();
    const before = treeSnapshot(dir);
    const choice = "status=ok\nchoice=1\naction=update\nrecreate=0\n";
    const result = run(dir, updateEnv({ FAKE_LN_REFUSE_DIR: realPath(dir), FAKE_AUTO_PLAN_RESOLVES: "update", FAKE_CHOOSE_OUTCOME: choice }), ["--plain"]);
    expectRefused(result, { line: installFolderLine(spellings(dir)), dir, before });
  });
});

// --- the check passes --------------------------------------------------------------------

describe("the check passes (#2025)", () => {
  it("leaves no .orbit-link-check entry, says nothing about it, and the install and the update go on as before", () => {
    const fresh = makeTarget();
    makePreprovisionedDeployment(fresh);
    const install = run(fresh, fakeBackupAssetsEnv("installed"), ["--plain", "--install"]);
    expect(install.status, install.stderr).toBe(0);
    expect(linkCheckEntries(fresh)).toEqual([]);
    expect(allLines(install).filter((line) => NO_CHECK_LINES.test(line))).toEqual([]);
    expect(outcomes(install, "hard-links", "abort")).toEqual([]);

    const dir = installed();
    const update = run(dir, updateEnv(), ["--plain", "--update"]);
    expect(update.status, update.stderr).toBe(0);
    expect(linkCheckEntries(dir)).toEqual([]);
    expect(allLines(update).filter((line) => NO_CHECK_LINES.test(line))).toEqual([]);
    expect(outcomes(update, "hard-links", "abort")).toEqual([]);
    expect(pulls(update).length).toBeGreaterThan(0);
  });
});

// --- leftovers ------------------------------------------------------------------------------

describe("what an earlier check left behind (#2025)", () => {
  it("a run killed during the check leaves a leftover that the next real run removes, and that run goes on", () => {
    const dir = makeTarget();
    makePreprovisionedDeployment(dir);
    const killed = run(dir, { FAKE_LN_KILL_PARENT: "1", ...fakeBackupAssetsEnv("installed") }, ["--plain", "--install"]);
    let leftovers = linkCheckEntries(dir);
    if (killed.signal !== "SIGKILL" || leftovers.length === 0) {
      // The kill missed (the shim is not a direct child of the installer's shell): fall back to a hand-made leftover.
      console.info("hard-link-check-2025: the kill during the check missed; using a hand-made leftover");
      plantLeftover(dir, deadPid());
      leftovers = linkCheckEntries(dir);
    }
    expect(leftovers.length, "a leftover exists before the next run").toBeGreaterThan(0);
    expect(leftovers.every((name) => /^\.orbit-link-check\.\d+\.[A-Za-z0-9]+(\.ln)?$/u.test(name)), leftovers.join(", ")).toBe(true);

    const next = run(dir, fakeBackupAssetsEnv("installed"), ["--plain", "--install"]);
    expect(next.status, next.stderr).toBe(0);
    expect(linkCheckEntries(dir)).toEqual([]);
    expect(allLines(next).filter((line) => NO_CHECK_LINES.test(line))).toEqual([]);
  });

  it("an older leftover that is a folder, or a symbolic link, is not removed (dead process or not)", () => {
    const dir = installed();
    const gone = deadPid();
    const folder = join(dir, `.orbit-link-check.${gone}.old999`);
    mkdirSync(folder);
    writeFileSync(join(folder, "kept.txt"), "kept\n");
    const link = join(dir, `.orbit-link-check.${gone}.sym123`);
    symlinkSync(".env-orbit", link);
    const result = run(dir, updateEnv(), ["--plain", "--update"]);
    expect(allLines(result).filter((line) => NO_CHECK_LINES.test(line))).toEqual([]);
    expect(lstatSync(folder).isDirectory()).toBe(true);
    expect(readFileSync(join(folder, "kept.txt"), "utf8")).toBe("kept\n");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(".env-orbit");
  });

  it("a leftover pair of a process that is still alive is left alone, byte for byte, and the run's own check passes", () => {
    const dir = installed();
    const [file, link] = plantLeftover(dir, process.pid, "live01");
    writeFileSync(file, "held by a running check\n");
    const result = run(dir, updateEnv(), ["--plain", "--update"]);
    expect(allLines(result).filter((line) => NO_CHECK_LINES.test(line))).toEqual([]);
    expect(outcomes(result, "hard-links", "abort")).toEqual([]);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(link)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("held by a running check\n");
    expect(readFileSync(link, "utf8")).toBe("held by a running check\n");
    expect(linkCheckEntries(dir).sort()).toEqual([`.orbit-link-check.${process.pid}.live01`, `.orbit-link-check.${process.pid}.live01.ln`]);
  });

  it("two checks at once in the same folder: neither run says the folder cannot make links or that the check could not be made, and nothing is left", async () => {
    const dir = installed();
    const env = updateEnv({ FAKE_LN_MEET: mkdtempSync(join(tmpdir(), "orbit-link-meet-")), FAKE_TEST_WAIT_SH: TEST_WAIT_SH });
    const [first, second] = await Promise.all([runAsync(dir, env, ["--plain", "--update"]), runAsync(dir, env, ["--plain", "--update"])]);
    for (const result of [first, second]) {
      expect(allLines(result).filter((line) => NO_CHECK_LINES.test(line)), `${result.stdout}\n${result.stderr}`).toEqual([]);
      expect(outcomes(result, "hard-links", "abort")).toEqual([]);
      expect(outcomes(result, "hard-links", "retry")).toEqual([]);
    }
    expect(linkCheckEntries(dir)).toEqual([]);
  });
});

// --- a plan-only run -----------------------------------------------------------------------------

describe("--update --plan with links refused (#2025)", () => {
  it("runs no check and says nothing about it, and writes nothing", () => {
    const dir = installed();
    const before = treeSnapshot(dir);
    const result = run(dir, updateEnv({ FAKE_LN_REFUSE_DIR: realPath(dir) }), ["--plain", "--update", "--plan"]);
    expect(result.status, result.stderr).toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/hard[- ]links?/iu);
    expect(outcomes(result, "hard-links", "abort")).toEqual([]);
    expect(result.lnCalls.filter((call) => call.includes(".orbit-link-check")), "the check made no link").toEqual([]);
    expect(treeSnapshot(dir)).toEqual(before);
    expect(linkCheckEntries(dir)).toEqual([]);
  });
});

// --- a failure that is not about hard links --------------------------------------------------------

describe("a read-only install folder (#2025)", () => {
  it.skipIf(process.getuid?.() === 0)("gets the could-not-check line with the system's error, not the hard-link sentence", () => {
    const dir = makeTarget();
    makePreprovisionedDeployment(dir);
    const before = treeSnapshot(dir);
    chmodSync(dir, 0o555);
    try {
      const result = run(dir, fakeBackupAssetsEnv("installed"), ["--plain", "--install"]);
      expect(result.status, `${result.stdout}\n${result.stderr}`).not.toBe(0);
      expect(result.signal).toBeNull();
      const said = orbitLines(result).filter((line) => NO_CHECK_LINES.test(line));
      expect(said, "exactly one line about the check").toHaveLength(1);
      expect(said[0]).toMatch(couldNotCheckLine(spellings(dir)));
      expect(said[0]).not.toMatch(/on a disk that can make hard links/u);
      expect(outcomes(result, "hard-links", "retry"), "the outcome line").toHaveLength(1);
      expect(outcomes(result, "hard-links", "abort")).toEqual([]);
      expect(pulls(result)).toEqual([]);
      expect(result.engineRuns).toEqual([]);
      expect(treeSnapshot(dir)).toEqual(before);
      expect(linkCheckEntries(dir)).toEqual([]);
    } finally {
      chmodSync(dir, 0o755);
    }
  });
});
