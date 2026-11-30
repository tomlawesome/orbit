// #2007: an update refuses, before it takes a backup, when orbit-install-backups
// inside the Orbit folder is on another disk or mount. Written from the
// specification alone (issue #2007 and the design ruling, note 74855, "What the
// tests show" 1 to 5 and 7), before the change. The engine's side (test 6) is in
// src/lib/install-transaction.keep-exdev.test.ts.
//
// Fixture: install-update-1987-fixture.mjs (v1.1.0 installed, updated to v1.2.0 by
// the real engine against the fake docker; scripts/backup.sh is the suites' fake).
//
// How the host is made to look different (tests 1 to 5): the run gets two extra
// shims ahead of PATH, on top of the suite's usual fake bin.
// - `stat`: a query for a device number (a `%d` format, given with -c or
//   --format=) about a path ending in orbit-install-backups answers
//   FAKE_BACKUPS_DEV when that is set; FAKE_STAT_D_FAIL=1 makes any `%d` query
//   fail (the device cannot be read). Everything else is the suite's stat.
// - `mountpoint`: for a path ending in orbit-install-backups it says "is a
//   mountpoint" (exit 0) when FAKE_MOUNTPOINT=mount, else "is not a mountpoint"
//   (exit 1); other paths are never mount points. FAKE_MOUNTPOINT=absent leaves
//   the command off PATH altogether (PATH is rebuilt from links to every other
//   command on the host).
//
// Choices made here, where the note gives no form:
// - The refusal's exit status is 1, as the other host-fact refusals' (#1984's
//   changed-plan refusal); with --plan it is only asserted to be non-zero.
// - "The folder is byte-for-byte unchanged" is treeSnapshot of the whole folder
//   (orbit-install-backups included) before and after.
// - "Orbit keeps running" is: no stop, kill, rm or down call to docker, no
//   backup.sh, no apply run of the engine.
// - The folder in the line is realPath(folder), quoted as `printf %q` would;
//   the test folders hold nothing that quoting changes.
//
// Test 7 (a real mount) needs a mount: it runs install.sh under
// `unshare -Urm` with a tmpfs mounted at orbit-install-backups, and skips cleanly
// where a user namespace cannot mount (no unprivileged user namespaces, or no
// tmpfs mount inside one). It needs no root.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";
import { baseEnvironment, installScript, makeFakeBin, readOptional, realPath, terminalFailure, treeSnapshot } from "./install-test-support.mjs";
import { callLines, events, installed, lines, listAll, orbitLines, update as plainUpdate, updateEnv, NOT_READY } from "./install-update-1987-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const BACKUPS = "orbit-install-backups";

const refusalLine = (folder) =>
  `Orbit installer: orbit-install-backups in ${folder} is on a different disk or mount from the folder, so the update cannot keep its copy of the previous files there. Nothing was changed and no backup was taken. Unmount it, then run the update again. To keep Orbit's backups on another disk, set ORBIT_BACKUP_DIR to a folder on that disk instead.`;

// --- the shims -------------------------------------------------------------------

const statShim = (original) => `#!/bin/sh
format=""; previous=""
for a in "$@"; do
  case "$a" in --format=*) format="\${a#--format=}" ;; esac
  if [ "$previous" = "-c" ]; then format="$a"; fi
  previous="$a"
done
case "$format" in
  *%d*)
    if [ "\${FAKE_STAT_D_FAIL:-}" = 1 ]; then exit 1; fi
    if [ -n "\${FAKE_BACKUPS_DEV:-}" ]; then
      for last in "$@"; do :; done
      case "$last" in *${BACKUPS} | *${BACKUPS}/) printf '%s\\n' "$FAKE_BACKUPS_DEV"; exit 0 ;; esac
    fi
    ;;
esac
exec "${original}" "$@"
`;

const mountpointShim = `#!/bin/sh
for last in "$@"; do :; done
case "$last" in
  *${BACKUPS} | *${BACKUPS}/)
    if [ "\${FAKE_MOUNTPOINT:-}" = mount ]; then
      case " $* " in *" -q "* | *" --quiet "*) ;; *) printf '%s is a mountpoint\\n' "$last" ;; esac
      exit 0
    fi
    ;;
esac
case " $* " in *" -q "* | *" --quiet "*) ;; *) printf '%s is not a mountpoint\\n' "$last" ;; esac
exit 1
`;

let toolsWithoutMountpoint;
/** A directory of links to every command on the host's PATH except mountpoint. */
function withoutMountpointDir() {
  if (toolsWithoutMountpoint !== undefined) return toolsWithoutMountpoint;
  const dir = mkdtempSync(join(tmpdir(), "orbit-install-nomountpoint-"));
  for (const pathDir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    let names;
    try {
      names = readdirSync(pathDir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name === "mountpoint") continue;
      try {
        symlinkSync(join(pathDir, name), join(dir, name));
      } catch {
        // an earlier PATH entry already has this name: it wins, as on a real PATH
      }
    }
  }
  toolsWithoutMountpoint = dir;
  return dir;
}

/** The device number a stat reports for `path`. */
const deviceOf = (path) => statSync(path).dev;

/** install.sh run as `runInstall` runs it, with the stat and mountpoint shims in front; `knobs` are the shims' environment. */
function runShimmed(targetDir, args, knobs = {}, extraEnv = {}) {
  const binDir = makeFakeBin();
  const logDir = mkdtempSync(join(tmpdir(), "orbit-install-log-"));
  const originalStat = join(binDir, "stat.fake-free");
  writeFileSync(originalStat, readFileSync(join(binDir, "stat")));
  chmodSync(originalStat, 0o755);
  writeFileSync(join(binDir, "stat"), statShim(originalStat));
  writeFileSync(join(binDir, "mountpoint"), mountpointShim);
  chmodSync(join(binDir, "stat"), 0o755);
  chmodSync(join(binDir, "mountpoint"), 0o755);
  const env = { ...baseEnvironment(binDir, logDir), ...updateEnv(), ...knobs, ...extraEnv };
  if (knobs.FAKE_MOUNTPOINT === "absent") {
    rmSync(join(binDir, "mountpoint"));
    env.PATH = `${binDir}:${withoutMountpointDir()}`;
  }
  const result = failOnProcessDeadline(spawnSync("bash", [installScript, ...args], { cwd: targetDir, encoding: "utf8", env, ...processGuard() }), { label: "runShimmed" });
  return { ...result, logDir, calls: readOptional(join(logDir, "calls.log")) };
}

const FULL = ["--plain", "--update"];
const PLAN = ["--plain", "--update", "--plan"];

/** An installed folder with orbit-install-backups as an ordinary directory, so the check has something to look at. */
function folderWithBackups() {
  const targetDir = installed();
  mkdirSync(join(targetDir, BACKUPS), { recursive: true, mode: 0o700 });
  return targetDir;
}

// --- what a refusal looks like ------------------------------------------------------

const isBackupRun = (line) => line.trimEnd() === "backup.sh";
const isEngineApply = (line) => line.startsWith("docker run ") && line.includes("/opt/orbit/cli/orbit.js install") && line.includes(" --planned ");
const isStopping = (line) => /^docker (compose .* )?(stop|kill|rm|down)\b/u.test(line);
const datedFolders = (dir) => (existsSync(join(dir, BACKUPS)) ? readdirSync(join(dir, BACKUPS)) : []);

function expectRefusedBeforeTheBackup(result, targetDir, before, { plan = false } = {}) {
  if (plan) expect(result.status, result.stderr).not.toBe(0);
  else expect(result.status, result.stderr).toBe(1);
  expect(orbitLines(result.stderr)).toContain(refusalLine(realPath(targetDir)));
  const terminal = terminalFailure(result.stdout);
  expect(terminal, "a terminal failed event").toBeDefined();
  expect(terminal).toMatch(/^phase=host component=host state=failed /u);
  // The words are the only new thing: no new event reason is invented, so it is one of the host-fact reasons.
  expect(events(result.stdout).filter((line) => / state=failed /u.test(line))).toHaveLength(1);
  const calls = callLines(result);
  expect(calls.filter(isBackupRun)).toEqual([]);
  expect(calls.filter(isEngineApply)).toEqual([]);
  expect(calls.filter(isStopping)).toEqual([]);
  expect(lines(result.stdout).filter((line) => line.startsWith("update backup path="))).toEqual([]);
  if (plan) expect(lines(result.stdout).filter((line) => line.startsWith("update plan "))).toEqual([]);
  // No dated folder, no record, and the folder as it was.
  expect(listAll(join(targetDir, BACKUPS)).filter((path) => /update-record/u.test(path))).toEqual([]);
  expect(treeSnapshot(targetDir)).toEqual(before);
}

// --- tests 1 to 5 ----------------------------------------------------------------------

describe("install.sh --update refuses a separately mounted orbit-install-backups before the backup (#2007)", () => {
  it("1. stat reports a different device: refuses with the line, no backup.sh, no dated folder or record, the folder unchanged, Orbit running", () => {
    const targetDir = folderWithBackups();
    const before = treeSnapshot(targetDir);
    const result = runShimmed(targetDir, FULL, { FAKE_BACKUPS_DEV: String(deviceOf(join(targetDir, BACKUPS)) + 7), FAKE_MOUNTPOINT: "notmount" });
    expectRefusedBeforeTheBackup(result, targetDir, before);
    expect(datedFolders(targetDir)).toEqual([]);
  });

  it("2. the same with --plan: non-zero exit and no plan line", () => {
    const targetDir = folderWithBackups();
    const before = treeSnapshot(targetDir);
    const result = runShimmed(targetDir, PLAN, { FAKE_BACKUPS_DEV: String(deviceOf(join(targetDir, BACKUPS)) + 7), FAKE_MOUNTPOINT: "notmount" });
    expectRefusedBeforeTheBackup(result, targetDir, before, { plan: true });
  });

  it("3. mountpoint says it is a mount point while the device numbers are equal (a bind mount): refused the same way", () => {
    const targetDir = folderWithBackups();
    const before = treeSnapshot(targetDir);
    const result = runShimmed(targetDir, FULL, { FAKE_MOUNTPOINT: "mount" });
    expectRefusedBeforeTheBackup(result, targetDir, before);
  });

  describe("4. what does not refuse", () => {
    it("the same device and not a mount point: the update goes on", () => {
      const targetDir = folderWithBackups();
      const result = runShimmed(targetDir, FULL, { FAKE_MOUNTPOINT: "notmount" });
      expect(result.status, result.stderr).toBe(0);
      expect(orbitLines(result.stderr).filter((line) => line.includes("different disk or mount"))).toEqual([]);
      expect(callLines(result).filter(isBackupRun)).toHaveLength(1);
    });

    it("no orbit-install-backups at all: the update goes on", () => {
      const targetDir = installed();
      rmSync(join(targetDir, BACKUPS), { recursive: true, force: true });
      // Even a stat that would say another device, and a mount point, cannot matter for a folder that is not there.
      const result = runShimmed(targetDir, FULL, { FAKE_BACKUPS_DEV: "999999", FAKE_MOUNTPOINT: "mount" });
      expect(result.status, result.stderr).toBe(0);
      expect(orbitLines(result.stderr).filter((line) => line.includes("different disk or mount"))).toEqual([]);
      expect(callLines(result).filter(isBackupRun)).toHaveLength(1);
    });

    it("the device cannot be read and there is no mountpoint command: the update goes on", () => {
      const targetDir = folderWithBackups();
      const result = runShimmed(targetDir, FULL, { FAKE_STAT_D_FAIL: "1", FAKE_MOUNTPOINT: "absent" });
      expect(result.status, result.stderr).toBe(0);
      expect(orbitLines(result.stderr).filter((line) => line.includes("different disk or mount"))).toEqual([]);
      expect(callLines(result).filter(isBackupRun)).toHaveLength(1);
    });
  });

  it("5. a resumed update, the folder now on another device: refused, and the earlier record is left as it was", () => {
    const targetDir = folderWithBackups();
    // A first update that stops and leaves its record (as #1987's "the checks" test does).
    const first = plainUpdate(targetDir, { ...NOT_READY, FAKE_UP_HOOK: "rm -f orbit-install-backups/*/files/.env-orbit" });
    expect(first.status, first.stderr).not.toBe(0);
    const records = listAll(join(targetDir, BACKUPS)).filter((path) => /^[^/]+\/update-record$/u.test(path));
    expect(records, "the first run leaves one record").toHaveLength(1);
    const recordBefore = readFileSync(join(targetDir, BACKUPS, records[0]), "utf8");
    const before = treeSnapshot(targetDir);
    const result = runShimmed(targetDir, FULL, { FAKE_BACKUPS_DEV: String(deviceOf(join(targetDir, BACKUPS)) + 7), FAKE_MOUNTPOINT: "notmount" });
    expect(result.status, result.stderr).toBe(1);
    expect(orbitLines(result.stderr)).toContain(refusalLine(realPath(targetDir)));
    expect(terminalFailure(result.stdout)).toMatch(/^phase=host component=host state=failed /u);
    expect(callLines(result).filter(isBackupRun)).toEqual([]);
    // The record is where it was, not set aside as update-record.stopped, and nothing else changed.
    expect(readFileSync(join(targetDir, BACKUPS, records[0]), "utf8")).toBe(recordBefore);
    expect(listAll(join(targetDir, BACKUPS)).filter((path) => path.endsWith(".stopped"))).toEqual([]);
    expect(treeSnapshot(targetDir)).toEqual(before);
  });
});

// --- the menu-chosen update (review finding 1) ---------------------------------------------

const MENU = ["--plain"];
const MENU_UPDATE = { FAKE_AUTO_PLAN_RESOLVES: "update" };

describe("an update the menu chose meets the same mount check (#2007)", () => {
  // Case 1: this behaviour is already in place; these tests are the kept proof, not a fix, and should pass today.
  it("8. a separately mounted orbit-install-backups: refused with the mount line before any dated folder, record or backup", () => {
    const targetDir = folderWithBackups();
    const before = treeSnapshot(targetDir);
    const result = runShimmed(targetDir, MENU, { ...MENU_UPDATE, FAKE_BACKUPS_DEV: String(deviceOf(join(targetDir, BACKUPS)) + 7), FAKE_MOUNTPOINT: "notmount" });
    expectRefusedBeforeTheBackup(result, targetDir, before);
    expect(datedFolders(targetDir)).toEqual([]);
  });

  it("9. the device matching and not a mount point: the menu's update goes on past the check", () => {
    const targetDir = folderWithBackups();
    const result = runShimmed(targetDir, MENU, { ...MENU_UPDATE, FAKE_MOUNTPOINT: "notmount" });
    expect(result.status, result.stderr).toBe(0);
    expect(orbitLines(result.stderr).filter((line) => line.includes("different disk or mount"))).toEqual([]);
    expect(callLines(result).filter(isBackupRun)).toHaveLength(1);
  });

  it("10. no orbit-install-backups at all: the menu's update goes on", () => {
    const targetDir = installed();
    rmSync(join(targetDir, BACKUPS), { recursive: true, force: true });
    const result = runShimmed(targetDir, MENU, { ...MENU_UPDATE, FAKE_MOUNTPOINT: "notmount" });
    expect(result.status, result.stderr).toBe(0);
    expect(callLines(result).filter(isBackupRun)).toHaveLength(1);
  });
});

// --- a linked orbit-install-backups (review finding 2) -------------------------------------------

const linkLine = (folder) =>
  `Orbit installer: orbit-install-backups in ${folder} is a link, so the update cannot keep its copy of the previous files there. Nothing was changed and no backup was taken. Replace it with an ordinary folder, then run the update again. To keep Orbit's backups on another disk, set ORBIT_BACKUP_DIR to a folder on that disk instead.`;

/** A snapshot that does not follow links (a dangling link must not throw): type, mode, content or link target. */
function looseSnapshot(dir) {
  const snapshot = {};
  const walk = (relative) => {
    for (const name of readdirSync(join(dir, relative)).sort()) {
      const path = relative === "" ? name : `${relative}/${name}`;
      const stats = lstatSync(join(dir, path));
      if (stats.isSymbolicLink()) snapshot[path] = `link:${readlinkSync(join(dir, path))}`;
      else if (stats.isDirectory()) {
        snapshot[`${path}/`] = (stats.mode & 0o777).toString(8);
        walk(path);
      } else snapshot[path] = `${(stats.mode & 0o777).toString(8)}:${readFileSync(join(dir, path)).toString("base64")}`;
    }
  };
  walk("");
  return snapshot;
}

/** An installed folder whose orbit-install-backups is a link: to a real directory (kept empty), or to nothing. */
function folderWithLinkedBackups(kind) {
  const targetDir = installed();
  rmSync(join(targetDir, BACKUPS), { recursive: true, force: true });
  const elsewhere = mkdtempSync(join(tmpdir(), "orbit-linked-backups-"));
  const destination = kind === "dangling" ? join(elsewhere, "no-such-folder") : elsewhere;
  symlinkSync(destination, join(targetDir, BACKUPS));
  return { targetDir, destination, elsewhere };
}

describe("a linked orbit-install-backups is refused before the backup (#2007)", () => {
  const knobs = { FAKE_MOUNTPOINT: "notmount" };
  const paths = [
    ["--update", FULL, {}, false],
    ["--update --plan", PLAN, {}, true],
    ["the menu's update", MENU, MENU_UPDATE, false],
  ];
  for (const kind of ["directory", "dangling"]) {
    for (const [name, args, extra, plan] of paths) {
      it(`11. a link to ${kind === "directory" ? "a real directory" : "nothing"}, on ${name}: refused with the link line, nothing made, no backup.sh`, () => {
        const { targetDir, destination, elsewhere } = folderWithLinkedBackups(kind);
        const before = looseSnapshot(targetDir);
        const result = runShimmed(targetDir, args, { ...knobs, ...extra });
        if (plan) expect(result.status, result.stderr).not.toBe(0);
        else expect(result.status, result.stderr).toBe(1);
        expect(orbitLines(result.stderr)).toContain(linkLine(realPath(targetDir)));
        const terminal = terminalFailure(result.stdout);
        expect(terminal, "a terminal failed event").toBeDefined();
        expect(terminal).toMatch(/^phase=host component=host state=failed /u);
        const calls = callLines(result);
        expect(calls.filter(isBackupRun)).toEqual([]);
        expect(calls.filter(isEngineApply)).toEqual([]);
        expect(calls.filter(isStopping)).toEqual([]);
        expect(lines(result.stdout).filter((line) => line.startsWith("update backup path="))).toEqual([]);
        if (plan) expect(lines(result.stdout).filter((line) => line.startsWith("update plan "))).toEqual([]);
        // No dated folder or record behind the link, the link itself untouched, the folder as it was.
        if (kind === "directory") expect(readdirSync(destination)).toEqual([]);
        else expect(existsSync(destination)).toBe(false);
        expect(readdirSync(elsewhere).filter((entry) => entry !== "no-such-folder")).toEqual([]);
        expect(lstatSync(join(targetDir, BACKUPS)).isSymbolicLink()).toBe(true);
        expect(looseSnapshot(targetDir)).toEqual(before);
      });
    }
  }
});

// --- test 7: a real mount -------------------------------------------------------------------

/** Whether a user namespace here can mount a tmpfs: the probe is the same unshare the test uses. */
function canMountInUserNamespace() {
  const dir = mkdtempSync(join(tmpdir(), "orbit-mount-probe-"));
  try {
    const probe = spawnSync("unshare", ["-Urm", "sh", "-c", 'mount -t tmpfs tmpfs "$1" && [ "$(stat -c %d "$1")" != "$(stat -c %d "$1/..")" ]', "sh", dir], { encoding: "utf8", timeout: 10_000 });
    return probe.status === 0;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("install.sh --update on a real mount at orbit-install-backups (#2007)", () => {
  // Needs no root: a tmpfs is mounted at orbit-install-backups inside a user namespace (unshare -Urm).
  // Reported as skipped (with a reason) where that cannot be done; run it where a mount is available (a CI cell that can mount, or a host with unprivileged user namespaces).
  it("7. the refusal fires: before the backup, with the line, nothing changed", (ctx) => {
    if (!canMountInUserNamespace()) ctx.skip("this host cannot mount inside a user namespace");
    const targetDir = folderWithBackups();
    const before = treeSnapshot(targetDir);
    const binDir = makeFakeBin();
    const logDir = mkdtempSync(join(tmpdir(), "orbit-install-log-"));
    const env = { ...baseEnvironment(binDir, logDir), ...updateEnv() };
    // The snapshot is of the folder as the update sees it: the mount is empty, so it is taken as the ordinary directory's (empty) content.
    const script = `mount -t tmpfs tmpfs "$1/${BACKUPS}" && exec bash "$2" --plain --update`;
    const result = failOnProcessDeadline(spawnSync("unshare", ["-Urm", "bash", "-c", script, "bash", targetDir, installScript], { cwd: targetDir, encoding: "utf8", env, ...processGuard() }), { label: "real mount" });
    const calls = readOptional(join(logDir, "calls.log")).split("\n").filter(Boolean);
    expect(result.status, result.stderr).toBe(1);
    expect(orbitLines(result.stderr)).toContain(refusalLine(realPath(targetDir)));
    expect(terminalFailure(result.stdout)).toMatch(/^phase=host component=host state=failed /u);
    expect(calls.filter(isBackupRun)).toEqual([]);
    expect(calls.filter(isEngineApply)).toEqual([]);
    // Outside the namespace the folder is as it was (the mount is gone with it).
    expect(treeSnapshot(targetDir)).toEqual(before);
  });
});
