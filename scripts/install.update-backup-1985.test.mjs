// #1985 (slice 2 of #1573): an update takes and verifies its own backup before
// anything changes, and keeps the previous files for rollback. Written from the
// specification alone (issue #1985 with notes 72681, 72859 and 72862), before
// the change. The real engine runs against the fake docker, and the folder's
// scripts/backup.sh is the fake of install-test-support.mjs (fakeBackupAssetsEnv):
// it logs how it was run, makes scripts/orbit-*.tar-shaped bundles and has exit
// knobs. Two opt-in shims read the update record from outside: a `mv` that logs
// every move onto an update record (FAKE_MV_LOG) and a hook that snapshots the
// record at every docker and backup.sh call (FAKE_RECORD_TRACE).
//
// Choices made here, where the issue gives no wording or form:
// - The first engine run of an update the menu or auto-detect chooses is stood
//   in for by FAKE_AUTO_PLAN_RESOLVES (the engine's answer to `--action auto
//   --plan`); the engine's own menu handling is not under test here.
// - Event failures are asserted by phase, component, reason and action; the
//   database-not-running refusal only by reason and action (the issue gives
//   just those two).
// - A path in the record, the `update backup path=` line and the closing lines
//   is compared as the same string; the test folders contain nothing a
//   percent-encoding would change.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import {
  copyInstalledFolder,
  eventLines,
  fakeBackupAssetsEnv,
  fakeBackupScript,
  makePreprovisionedDeployment,
  makeTarget,
  readOptional,
  realPath,
  recognisedVolume,
  resolvedReference,
  runInstall,
  runInstallOnTerminal,
  scratchDir,
  stagingLeftovers,
  treeSnapshot,
} from "./install-test-support.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

// --- fixtures ----------------------------------------------------------------

/** An installed deployment, made by a real plain install whose bundled backup.sh is the fake tagged "installed". */
function installedTemplate() {
  const targetDir = makeTarget();
  makePreprovisionedDeployment(targetDir);
  const result = runInstall(targetDir, fakeBackupAssetsEnv("installed"), ["--plain", "--install"]);
  expect(result.status, result.stderr).toBe(0);
  return targetDir;
}
let template;
const installed = () => copyInstalledFolder((template ??= installedTemplate()));

const ownEnv = () => {
  const own = recognisedVolume("orbit");
  return { FAKE_VOLUMES: own.volume, FAKE_PS: JSON.stringify(own.ps), FAKE_CONTAINER_IMAGES: JSON.stringify(own.images) };
};
/** The image the release being applied carries a different backup.sh (tag "new"), so a run of the folder's own copy is told apart. */
const updateEnv = (extraEnv = {}) => ({
  ...fakeBackupAssetsEnv("new"),
  FAKE_RECORD_TRACE: "1",
  FAKE_ENGINE_MARKS: "1",
  ...ownEnv(),
  ...extraEnv,
});
const update = (targetDir, args, extraEnv = {}) => runInstall(targetDir, updateEnv(extraEnv), args);
const updateOnTerminal = (targetDir, args, extraEnv = {}) => runInstallOnTerminal(targetDir, updateEnv(extraEnv), [], args);

// --- reading the results -------------------------------------------------------

const clean = (text) => text.replaceAll("\r", "");
const outputLines = (text) => clean(text).split("\n");
const jsonLines = (path) =>
  readOptional(path)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const backupRuns = (result) => jsonLines(join(result.logDir, "backup.log"));
const traceOf = (result) => jsonLines(join(result.logDir, "record-trace.jsonl"));
const callLines = (result) => result.calls.split("\n").filter(Boolean);
const noElapsed = (line) => line.replace(/ elapsed=\d+s( .*)?$/u, "");
const eventsOf = (stdout) => eventLines(clean(stdout)).map(noElapsed);
const orbitLines = (text) => outputLines(text).filter((line) => line.startsWith("Orbit installer: "));
const parseRecord = (text) =>
  Object.fromEntries(
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );

const isEngineCall = (line) => line.startsWith("docker run ") && line.includes("/opt/orbit/cli/orbit.js install");
const isPlanRun = (line) => isEngineCall(line) && line.includes(" --plan ");
const isApplyRun = (line) => isEngineCall(line) && line.includes(" --planned ");
const isBackupRun = (line) => line.trimEnd() === "backup.sh";
const isVerifyRun = (line) => line.startsWith("backup.sh --verify ");
const isComposeStart = (line) => /^docker compose .* start orbit-app\b/u.test(line);
const isComposeUp = (line) => /^docker compose .* up( |$)/u.test(line);

/** The folder's files as they stand, apart from the two folders an update adds to. */
const folderState = (dir) => Object.fromEntries(Object.entries(treeSnapshot(dir)).filter(([name]) => !/^(backups|orbit-install-backups)(\/|$)/u.test(name)));
const listAll = (dir) => {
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
};
const leftoverRecords = (dir) => listAll(join(dir, "orbit-install-backups")).filter((path) => /(^|\/)(update-record|files)(\.|\/|$)/u.test(path) && !path.endsWith(".stopped"));

/** The record the trace saw at one call, with its stamp, or null when there was none. */
function recordIn(entry) {
  const stamp = Object.keys(entry.records).find((name) => entry.records[name]["update-record"]);
  if (stamp === undefined) return null;
  const { content, mode } = entry.records[stamp]["update-record"];
  return { stamp, mode, fields: parseRecord(content), files: entry.records[stamp].files, filesEnv: entry.records[stamp].filesEnv };
}

const RUNNING = "phase=backup component=backup state=running reason=backup-point action=start";
const VERIFIED = "phase=backup component=backup state=completed reason=backup-verified action=verify";
const failedEvent = (reason) => `phase=backup component=backup state=failed reason=${reason} action=retry`;
const DATABASE_DOWN = "Orbit installer: Orbit's database is not running, so the update cannot take its backup. Start Orbit from this folder (or run Repair), then run the update again.";
const CHANGED_NOTHING = /^Orbit installer: the update changed nothing\. The backup it took first is (.+)\.$/u;
const backupPathOf = (stdout) => {
  const lines = outputLines(stdout).filter((line) => line.startsWith("update backup path="));
  expect(lines).toHaveLength(1);
  return lines[0].slice("update backup path=".length);
};

/** One update run that succeeds, shared by the tests that only read its results. */
let shared;
function successfulUpdate() {
  if (shared === undefined) {
    const targetDir = installed();
    const envBefore = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    const mvLog = join(scratchDir("mv"), "mv.log");
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MV_LOG: mvLog });
    shared = { targetDir, envBefore, mvLog, result };
  }
  return shared;
}

// --- the backup, the events and the lines --------------------------------------

describe("install.sh --plain --update takes and verifies a backup before the apply run (#1985)", () => {
  it("runs the folder's own backup.sh after the plan run, then checks the file it made, then applies", () => {
    const { targetDir, result } = successfulUpdate();
    expect(result.status, result.stderr).toBe(0);
    const lines = callLines(result);
    const planAt = lines.findIndex(isPlanRun);
    const backupAt = lines.findIndex(isBackupRun);
    const verifyAt = lines.findIndex(isVerifyRun);
    const applyAt = lines.findIndex(isApplyRun);
    expect(planAt).toBeGreaterThanOrEqual(0);
    expect(backupAt).toBeGreaterThan(planAt);
    expect(verifyAt).toBeGreaterThan(backupAt);
    expect(applyAt).toBeGreaterThan(verifyAt);
    expect(lines.filter(isBackupRun)).toHaveLength(1);
    expect(lines.filter(isVerifyRun)).toHaveLength(1);

    const [backup, verify, ...more] = backupRuns(result);
    expect(more).toEqual([]);
    expect(backup.argv).toEqual([]);
    // The installed release's copy, run from the deployment folder.
    expect(backup.release).toBe("installed");
    expect(backup.script).toMatch(/(^|\/)scripts\/backup\.sh$/u);
    expect(backup.cwd).toBe(realPath(targetDir));
    expect(backup.backupDir).not.toBeNull();
    expect(realPath(resolve(backup.cwd, backup.backupDir))).toBe(realPath(join(targetDir, "backups")));
    // The check reads the file the backup said it made.
    expect(verify.argv).toHaveLength(2);
    expect(verify.argv[0]).toBe("--verify");
    expect(verify.release).toBe("installed");
    expect(existsSync(verify.argv[1])).toBe(true);
  });

  it("names the backup in the stream: the backup phase events in order, then the plan line, `update backup path=`, all before the apply run", () => {
    const { result } = successfulUpdate();
    expect(result.status, result.stderr).toBe(0);
    const events = eventsOf(result.stdout);
    const running = events.indexOf(RUNNING);
    const verified = events.indexOf(VERIFIED);
    expect(running).toBeGreaterThanOrEqual(0);
    expect(verified).toBeGreaterThan(running);
    expect(events.filter((event) => event.startsWith("phase=backup ") && event.includes("state=failed"))).toEqual([]);

    const lines = outputLines(result.stdout);
    const planLine = lines.findIndex((line) => line.startsWith("update plan "));
    const backupLine = lines.findIndex((line) => line.startsWith("update backup path="));
    const applyMark = lines.indexOf("fake-engine-run: apply");
    expect(planLine).toBeGreaterThanOrEqual(0);
    expect(backupLine).toBeGreaterThan(planLine);
    expect(applyMark).toBeGreaterThan(backupLine);

    // It names a file the backup made, the one the check was given.
    const path = backupPathOf(result.stdout);
    const [, verify] = backupRuns(result);
    expect(path).toBe(verify.argv[1]);
    expect(basename(path)).toMatch(/^orbit-\d{8}-\d{6}\.tar$/u);
    expect(readFileSync(path, "utf8")).toContain("fake Orbit backup bundle");
  });

  it("puts the backup's sentence on the completion screen, after the screen's own lines begin", () => {
    const { result } = successfulUpdate();
    expect(result.status, result.stderr).toBe(0);
    const path = backupPathOf(result.stdout);
    const sentence = `The backup taken before this update is ${path}. Keep it until you are sure the new version is right; it is an ordinary Orbit backup.`;
    const lines = outputLines(result.stdout);
    expect(lines.filter((line) => line === sentence)).toHaveLength(1);
    expect(lines.indexOf(sentence)).toBeGreaterThan(lines.indexOf("Orbit is ready."));
  });

  it("takes the backup into ORBIT_BACKUP_DIR when it is set, and names that file", () => {
    const targetDir = installed();
    const backups = scratchDir("backups");
    const result = update(targetDir, ["--plain", "--update"], { ORBIT_BACKUP_DIR: backups });
    expect(result.status, result.stderr).toBe(0);
    const [backup] = backupRuns(result);
    expect(realPath(resolve(backup.cwd, backup.backupDir))).toBe(realPath(backups));
    const path = backupPathOf(result.stdout);
    expect(dirname(path)).toBe(realPath(backups));
    expect(readdirSync(backups).filter((name) => /^orbit-\d{8}-\d{6}\.tar$/u.test(name))).toEqual([basename(path)]);
    expect(existsSync(join(targetDir, "backups"))).toBe(false);
  });
});

// --- the update record ------------------------------------------------------------

describe("the update record (#1985)", () => {
  it("moves through backing-up, backed-up, committed and started in that order, each state written before its step", () => {
    const { envBefore, mvLog, result } = successfulUpdate();
    expect(result.status, result.stderr).toBe(0);
    const writes = jsonLines(mvLog);
    const states = writes.map((write) => parseRecord(write.srcContent).state);
    expect(states.filter((state, index) => state !== states[index - 1])).toEqual(["backing-up", "backed-up", "committed", "started"]);

    const path = backupPathOf(result.stdout);
    const first = parseRecord(writes[0].srcContent);
    expect(first["from-image"]).toBe(/^ORBIT_IMAGE=(.*)$/mu.exec(envBefore)[1]);
    expect(first["to-image"]).toBe(resolvedReference);
    expect(parseRecord(writes.find((write) => parseRecord(write.srcContent).state === "backed-up").srcContent).backup).toBe(path);

    // What each step saw, read by the shim's hook at its docker and backup.sh calls.
    const trace = traceOf(result);
    const planRun = trace.find((entry) => isPlanRun(entry.call));
    expect(recordIn(planRun)).toBeNull();
    const [backup] = backupRuns(result);
    expect(parseRecord(backup.records[Object.keys(backup.records)[0]]["update-record"].content).state).toBe("backing-up");
    const applyRecord = recordIn(trace.find((entry) => isApplyRun(entry.call)));
    expect(applyRecord.fields.state).toBe("backed-up");
    expect(applyRecord.fields.backup).toBe(path);
    expect(recordIn(trace.find((entry) => isComposeUp(entry.call))).fields.state).toBe("started");
  });

  it("is written 0600, each time to a temporary file in its own folder that is then renamed over the old record", () => {
    const { mvLog, result } = successfulUpdate();
    expect(result.status, result.stderr).toBe(0);
    const writes = jsonLines(mvLog);
    expect(writes.length).toBeGreaterThanOrEqual(4);
    writes.forEach((write, index) => {
      expect(write.srcMode).toBe("600");
      expect(basename(write.dest)).toBe("update-record");
      expect(dirname(write.src)).toBe(dirname(write.dest));
      expect(write.src).not.toBe(write.dest);
      // Until the rename the old record is whole: the first write finds none, every later one the previous state.
      expect(write.destBefore).toBe(index === 0 ? null : writes[index - 1].srcContent);
      expect(write.srcContent.endsWith("\n")).toBe(true);
    });
    const modes = traceOf(result).flatMap((entry) => Object.values(entry.records).flatMap((folder) => (folder["update-record"] ? [folder["update-record"].mode] : [])));
    expect(modes.length).toBeGreaterThan(0);
    expect(new Set(modes)).toEqual(new Set(["600"]));
  });

  it("tells the apply run where to keep the previous files, and has them there from the commit until the update is healthy", () => {
    const { envBefore, result } = successfulUpdate();
    expect(result.status, result.stderr).toBe(0);
    const trace = traceOf(result);
    const up = recordIn(trace.find((entry) => isComposeUp(entry.call)));
    expect(result.engineRuns).toHaveLength(2);
    expect(result.engineRuns[1].rest).toContain("--planned");
    expect(result.engineRuns[1].env.ORBIT_INSTALL_UPDATE_FILES_DIR).toBe(`orbit-install-backups/${up.stamp}/files`);
    expect(up.stamp).toMatch(/^\d{8}T\d{6}Z(-[2-9])?$/u);
    // At `compose up` the previous .env-orbit is in the copy, byte for byte.
    expect(up.files).toContain(".env-orbit");
    expect(up.filesEnv).toBe(envBefore);
  });

  it("removes the record and the files copy once the update is healthy, and keeps the backup", () => {
    const { targetDir, result } = successfulUpdate();
    expect(result.status, result.stderr).toBe(0);
    expect(leftoverRecords(targetDir)).toEqual([]);
    const path = backupPathOf(result.stdout);
    expect(existsSync(path)).toBe(true);
    expect(readdirSync(join(targetDir, "backups"))).toEqual([basename(path)]);
    expect(stagingLeftovers(targetDir)).toEqual([]);
  });

  it("is left with the files copy while the update is unfinished (the start failed), the backup kept", () => {
    const targetDir = installed();
    const envBefore = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    const result = update(targetDir, ["--plain", "--update"], { FAKE_COMPOSE_UP_FAIL: "1" });
    expect(result.status).toBe(1);
    const stamps = readdirSync(join(targetDir, "orbit-install-backups"));
    expect(stamps).toHaveLength(1);
    const folder = join(targetDir, "orbit-install-backups", stamps[0]);
    expect(parseRecord(readFileSync(join(folder, "update-record"), "utf8")).state).toBe("started");
    expect(readFileSync(join(folder, "files", ".env-orbit"), "utf8")).toBe(envBefore);
    expect(existsSync(backupPathOf(result.stdout))).toBe(true);
  });
});

// --- a backup that fails, or does not check out ------------------------------------

describe("install.sh --update stops before the apply run when the backup fails (#1985)", () => {
  function expectNothingChanged(targetDir, before, result) {
    expect(result.engineRuns).toHaveLength(1);
    expect(result.engineRuns[0].rest).toContain("--plan");
    expect(callLines(result).filter(isApplyRun)).toEqual([]);
    expect(stagingLeftovers(targetDir)).toEqual([]);
    expect(folderState(targetDir)).toEqual(before);
  }

  it.each([
    ["backup.sh fails", { FAKE_BACKUP_EXIT: "1", FAKE_BACKUP_STDERR: "backup.sh: the backup failed: no space left on device" }, "backup-failure", "backup.sh: the backup failed: no space left on device", false],
    ["--verify fails", { FAKE_BACKUP_VERIFY_EXIT: "1", FAKE_BACKUP_VERIFY_STDERR: "backup.sh: the backup could not be verified: checksum mismatch" }, "backup-unverified", "backup.sh: the backup could not be verified: checksum mismatch", true],
  ])("%s: refuses with the reason, exit 1, Orbit started again by install.sh, nothing changed", (_name, knobs, reason, line, verifyRan) => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = update(targetDir, ["--plain", "--update"], knobs);
    expect(result.status).toBe(1);
    const events = eventsOf(result.stdout);
    expect(events.filter((event) => event.includes("state=failed"))).toEqual([failedEvent(reason)]);
    expect(events.indexOf(RUNNING)).toBeGreaterThanOrEqual(0);
    expect(events.indexOf(RUNNING)).toBeLessThan(events.indexOf(failedEvent(reason)));
    expect(events).not.toContain(VERIFIED);
    expect(outputLines(result.stdout).filter((l) => l.startsWith("update backup path="))).toEqual([]);
    // backup.sh's own line, forwarded.
    expect(orbitLines(result.stderr)).toContain(`Orbit installer: ${line}`);
    expect(callLines(result).filter(isVerifyRun)).toHaveLength(verifyRan ? 1 : 0);
    // install.sh itself starts Orbit again, after the backup and whatever backup.sh's own trap did.
    const lines = callLines(result);
    const backupAt = lines.findIndex(isBackupRun);
    expect(backupAt).toBeGreaterThanOrEqual(0);
    expect(lines.findIndex(isComposeStart)).toBeGreaterThan(backupAt);
    if (verifyRan) expect(lines.findIndex(isComposeStart)).toBeGreaterThan(lines.findIndex(isVerifyRun));
    expectNothingChanged(targetDir, before, result);
  });

  it("exit 75 (another backup or restore owns the app): refuses naming the other run, starts nothing", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const other = "backup.sh: another backup or restore is running (pid 4242); wait for it to finish, then run the backup again.";
    const result = update(targetDir, ["--plain", "--update"], { FAKE_BACKUP_EXIT: "75", FAKE_BACKUP_STDERR: other });
    expect([1, 3]).toContain(result.status);
    expect(eventsOf(result.stdout).filter((event) => event.includes("state=failed"))).toEqual([failedEvent("backup-failure")]);
    expect(orbitLines(result.stderr)).toContain(`Orbit installer: ${other}`);
    expect(callLines(result).filter(isComposeStart)).toEqual([]);
    expect(callLines(result).filter(isVerifyRun)).toEqual([]);
    expectNothingChanged(targetDir, before, result);
  });

  // A path install.sh may not trust: it would hand a file it did not make, or one outside the backup folder, to the check and the record.
  function expectRefusedPath(knobs, plant) {
    const targetDir = installed();
    if (plant) plant(targetDir);
    const before = folderState(targetDir);
    const result = update(targetDir, ["--plain", "--update"], knobs);
    expect(result.status).toBe(1);
    expect(eventsOf(result.stdout).filter((event) => event.includes("state=failed"))).toEqual([failedEvent("backup-failure")]);
    expect(orbitLines(result.stderr).length).toBeGreaterThan(0);
    expect(outputLines(result.stdout).filter((line) => line.startsWith("update backup path="))).toEqual([]);
    const lines = callLines(result);
    expect(lines.findIndex(isComposeStart)).toBeGreaterThan(lines.findIndex(isBackupRun));
    expect(lines.findIndex(isBackupRun)).toBeGreaterThanOrEqual(0);
    // A bundle the fake made outside the backup folder is the fake's own doing: count it, then set it aside before comparing the folder.
    const outside = readdirSync(targetDir).filter((name) => name.startsWith("orbit-outside-"));
    for (const name of outside) rmSync(join(targetDir, name));
    expectNothingChanged(targetDir, before, result);
    return { targetDir, result, outside };
  }

  it("a `Orbit backup created:` path outside the backup folder is refused like a failed backup", () => {
    const { outside } = expectRefusedPath({ FAKE_BACKUP_PRINTS_OUTSIDE: "1" });
    // The bundle was made outside the backup folder; the update does not take it for its backup.
    expect(outside).toHaveLength(1);
  });

  it("a `Orbit backup created:` path naming a file already in the backup folder before the run is refused like a failed backup", () => {
    const old = "orbit-20200101-000000.tar";
    const { targetDir } = expectRefusedPath({ FAKE_BACKUP_PRINTS_EXISTING: old }, (dir) => {
      mkdirSync(join(dir, "backups"), { recursive: true });
      writeFileSync(join(dir, "backups", old), "an older backup\n", { mode: 0o600 });
    });
    expect(readFileSync(join(targetDir, "backups", old), "utf8")).toBe("an older backup\n");
  });
});

// --- the database is not running ----------------------------------------------------

describe("install.sh refuses an update whose database is not running, before any backup (#1985 decision 2)", () => {
  const down = { FAKE_PROBE_FAIL: "orbit-db" };
  function expectRefusedBeforeBackup(targetDir, before, result, engineRuns) {
    expect(result.status).toBe(1);
    expect(orbitLines(result.stderr)).toContain(DATABASE_DOWN);
    const failed = eventsOf(result.stdout).filter((event) => event.includes("state=failed"));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatch(/ state=failed reason=backup-failure action=retry$/u);
    expect(result.engineRuns).toHaveLength(engineRuns);
    expect(callLines(result).filter(isApplyRun)).toEqual([]);
    expect(readOptional(join(result.logDir, "backup.log"))).toBe("");
    expect(callLines(result).filter((line) => line.startsWith("backup.sh"))).toEqual([]);
    expect(stagingLeftovers(targetDir)).toEqual([]);
    expect(folderState(targetDir)).toEqual(before);
    expect(existsSync(join(targetDir, "orbit-install-backups"))).toBe(false);
  }

  it("--update: stops before the plan run", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = update(targetDir, ["--plain", "--update"], down);
    expectRefusedBeforeBackup(targetDir, before, result, 0);
  });

  it("--update --plan: exits 1 with no plan line", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = update(targetDir, ["--plain", "--update", "--plan"], down);
    expectRefusedBeforeBackup(targetDir, before, result, 0);
    expect(outputLines(result.stdout).filter((line) => line.startsWith("update plan "))).toEqual([]);
  });

  it("an update the menu chooses: stops right after the choice, which is the one engine run", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = update(targetDir, ["--plain"], { ...down, FAKE_AUTO_PLAN_RESOLVES: "update" });
    expectRefusedBeforeBackup(targetDir, before, result, 1);
    expect(result.engineRuns[0].rest).toContain("--plan");
  });

  // #2001: the menu's first run is a choosing run (--choose); the refusal follows it at once, with no measuring.
  it("an update the menu chooses (#2001): refused right after the choice, with no measuring, no plan run and the one engine run a choosing run", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = update(targetDir, ["--plain"], { ...down, FAKE_AUTO_PLAN_RESOLVES: "update" });
    expectRefusedBeforeBackup(targetDir, before, result, 1);
    expect(result.engineRuns[0].rest).toContain("--choose");
    expect(result.engineRuns[0].rest).not.toContain("--plan");
    expect(result.engineRuns[0].env.ORBIT_INSTALL_DATABASE_DOWN).toBe("1");
    expect(result.measureOneOffs, "a database that is not running is not measured").toEqual([]);
  });
});

// --- a folder with no scripts/backup.sh -----------------------------------------------

describe("install.sh --update in a folder without scripts/backup.sh (#1985 decision 3)", () => {
  const ADDED = "Orbit installer: this folder had no scripts/backup.sh; this release's copy was added to take the update's backup.";
  function withoutBackupScript() {
    const targetDir = installed();
    rmSync(join(targetDir, "scripts", "backup.sh"));
    return targetDir;
  }

  it("adds this release's copy from the image, says so on one stderr line, and takes the backup with it", () => {
    const targetDir = withoutBackupScript();
    const result = update(targetDir, ["--plain", "--update"], fakeBackupAssetsEnv("bundled"));
    expect(result.status, result.stderr).toBe(0);
    expect(orbitLines(result.stderr).filter((line) => line === ADDED)).toHaveLength(1);
    // The only copy there was when the backup ran is the one from the image, at the mode the apply run writes assets.
    const [backup] = backupRuns(result);
    expect(backup.release).toBe("bundled");
    expect(backup.scriptMode).toBe("644");
    expect(readFileSync(join(targetDir, "scripts", "backup.sh"), "utf8")).toBe(fakeBackupScript("bundled"));
    const lines = callLines(result);
    expect(lines.findIndex(isPlanRun)).toBeLessThan(lines.findIndex(isBackupRun));
    expect(lines.findIndex(isBackupRun)).toBeLessThan(lines.findIndex(isApplyRun));
  });

  it("refuses like any failed backup when that backup fails, with the added copy left in the folder", () => {
    const targetDir = withoutBackupScript();
    const result = update(targetDir, ["--plain", "--update"], { ...fakeBackupAssetsEnv("bundled"), FAKE_BACKUP_EXIT: "1" });
    expect(result.status).toBe(1);
    expect(orbitLines(result.stderr)).toContain(ADDED);
    expect(eventsOf(result.stdout).filter((event) => event.includes("state=failed"))).toEqual([failedEvent("backup-failure")]);
    expect(result.engineRuns).toHaveLength(1);
    expect(readFileSync(join(targetDir, "scripts", "backup.sh"), "utf8")).toBe(fakeBackupScript("bundled"));
    expect(statSync(join(targetDir, "scripts", "backup.sh")).mode & 0o777).toBe(0o644);
    expect(callLines(result).filter(isComposeStart)).toHaveLength(1);
  });
});

// --- an apply run that fails or is cancelled after the backup ---------------------------

describe("an apply run that changes nothing, after the backup (#1985 decision 5, notes 72681 and 72859)", () => {
  /** Everything the person and the launcher are owed when the apply run ended with nothing changed. */
  function expectChangedNothing(targetDir, before, stdout, stderr) {
    const last = outputLines(stderr).filter(Boolean).at(-1);
    const match = CHANGED_NOTHING.exec(last);
    expect(match, `last line: ${last}`).not.toBeNull();
    const path = backupPathOf(stdout);
    expect(match[1]).toBe(path);
    // The record is gone, the backup is kept, the folder is as it was.
    expect(existsSync(path)).toBe(true);
    expect(leftoverRecords(targetDir)).toEqual([]);
    expect(stagingLeftovers(targetDir)).toEqual([]);
    expect(folderState(targetDir)).toEqual(before);
    return path;
  }

  it("a plan that no longer matches the folder: refused by the apply run, naming the backup", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = update(targetDir, ["--plain", "--update"], { FAKE_PLAN_OUTCOME_PATCH: JSON.stringify({ "from-version": "v0.0.1" }) });
    expect(result.status, result.stderr).toBe(1);
    expect(result.engineRuns).toHaveLength(2);
    expect(result.stderr).toContain("The deployment changed after this update was planned (from-version was v0.0.1, is now ");
    expect(callLines(result).findIndex(isBackupRun)).toBeLessThan(callLines(result).findIndex(isApplyRun));
    expectChangedNothing(targetDir, before, result.stdout, result.stderr);
    expect(callLines(result).filter(isComposeUp)).toEqual([]);
  });

  it("a failure the engine rolled back: the same ending, exit status as today", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const outcome = "status=failed\nphase=configuration\ncomponent=configuration\nreason=configuration-failure\naction=retry\nmessage=The configuration could not be applied; nothing was changed.\n";
    const result = update(targetDir, ["--plain", "--update"], { FAKE_ENGINE_EXIT: "1", FAKE_ENGINE_OUTCOME: outcome });
    expect(result.status, result.stderr).toBe(1);
    expect(result.engineRuns).toHaveLength(2);
    expect(result.stderr).toContain("The configuration could not be applied; nothing was changed.");
    expectChangedNothing(targetDir, before, result.stdout, result.stderr);
  });

  it("Ctrl-C at a missing-settings question (the apply run ends 130): exit 130, nothing changed, the end line names the backup", async () => {
    const targetDir = installed();
    const envFile = join(targetDir, ".env-orbit");
    writeFileSync(envFile, readFileSync(envFile, "utf8").split("\n").filter((line) => !line.startsWith("APP_URL=")).join("\n"));
    const before = folderState(targetDir);
    const canned = { FAKE_ENGINE_EXIT: "130", FAKE_ENGINE_OUTCOME: "status=stopped\nmessage=Cancelled; no deployment files or services were changed.\n" };
    const result = await updateOnTerminal(targetDir, ["--plain", "--update"], canned);
    expect(result.status, result.stdout).toBe(130);
    expect(result.engineRuns).toHaveLength(2);
    // The apply run was given the terminal to ask with, which is why this is the question's cancel.
    expect(result.engineRuns[1].argv).toContain("-t");
    const lines = result.calls.split("\n");
    expect(lines.findIndex(isBackupRun)).toBeGreaterThan(lines.findIndex(isPlanRun));
    expect(lines.findIndex(isBackupRun)).toBeLessThan(lines.findIndex(isApplyRun));
    expectChangedNothing(targetDir, before, result.stdout, result.stdout);
  });
});

// --- a record left by an earlier run -------------------------------------------------------

describe("a record left by an earlier run (#1985 decision 6)", () => {
  it("is renamed in place to update-record.stopped and named on one stderr line each; the run goes on", () => {
    const targetDir = installed();
    const old = ["20260101T000000Z", "20260102T000000Z"].map((stamp, index) => {
      const folder = join(targetDir, "orbit-install-backups", stamp);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const content = `from-image=example/old@sha256:${"1".repeat(64)}\nto-image=example/new@sha256:${"2".repeat(64)}\nstate=${["started", "backed-up"][index]}\n`;
      writeFileSync(join(folder, "update-record"), content, { mode: 0o600 });
      return { folder, content };
    });
    const result = update(targetDir, ["--plain", "--update"]);
    expect(result.status, result.stderr).toBe(0);
    const prefix = "Orbit installer: an earlier update in this folder did not finish; its record is kept as ";
    const named = orbitLines(result.stderr)
      .filter((line) => line.startsWith(prefix))
      .map((line) => {
        expect(line.endsWith(".")).toBe(true);
        const path = line.slice(prefix.length, -1);
        return realPath(isAbsolute(path) ? path : join(targetDir, path));
      });
    expect(named.sort()).toEqual(old.map(({ folder }) => realPath(join(folder, "update-record.stopped"))).sort());
    for (const { folder, content } of old) {
      expect(readFileSync(join(folder, "update-record.stopped"), "utf8")).toBe(content);
      expect(existsSync(join(folder, "update-record"))).toBe(false);
    }
    // This run took its own backup afresh, and finished.
    expect(backupRuns(result)).toHaveLength(2);
    expect(leftoverRecords(targetDir)).toEqual([]);
  });
});

// --- an update the menu or auto-detect chooses (decision 1, note 72859) --------------------

describe("an engine that answers --action auto --plan with an update that is not a plan (#1985 decision 1)", () => {
  it("is refused by install.sh: non-zero exit, no backup, no second engine run, nothing started", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = update(targetDir, ["--plain"], {
      FAKE_AUTO_PLAN_NO_PLAN: "1",
      FAKE_ENGINE_EXIT: "0",
      FAKE_ENGINE_OUTCOME: "status=ok\nfresh=0\nprofile=standard\nscanner=on\nmodel-pull=0\ndatabase-volume=\nrecreate=0\n",
    });
    expect(result.status).not.toBe(0);
    expect(result.engineRuns).toHaveLength(1);
    expect(result.engineRuns[0].rest).toContain("--plan");
    expect(callLines(result).filter((line) => line.startsWith("backup.sh"))).toEqual([]);
    expect(readOptional(join(result.logDir, "backup.log"))).toBe("");
    expect(callLines(result).filter(isComposeUp)).toEqual([]);
    expect(callLines(result).filter(isApplyRun)).toEqual([]);
    expect(folderState(targetDir)).toEqual(before);
  });
});

describe("an update chosen at the menu, or by auto-detect, is the same two runs as --update (#1985 decision 1, note 72859)", () => {
  function expectTwoRunsWithBackup(result, requireTerminal) {
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(2);
    // The first run is given --plan whenever the action is not --install; it ends as a plan.
    expect(result.engineRuns[0].rest).toContain("--plan");
    expect(result.engineRuns[0].rest[result.engineRuns[0].rest.indexOf("--action") + 1]).toBe("auto");
    expect(result.engineRuns[1].rest).toContain("--planned");
    expect(result.engineRuns[1].rest[result.engineRuns[1].rest.indexOf("--action") + 1]).toBe("update");
    if (requireTerminal) expect(result.engineRuns[0].argv).toContain("-t");
    const lines = callLines(result);
    const planAt = lines.findIndex(isPlanRun);
    const backupAt = lines.findIndex(isBackupRun);
    const verifyAt = lines.findIndex(isVerifyRun);
    const applyAt = lines.findIndex(isApplyRun);
    expect(planAt).toBeGreaterThanOrEqual(0);
    expect(backupAt).toBeGreaterThan(planAt);
    expect(verifyAt).toBeGreaterThan(backupAt);
    expect(applyAt).toBeGreaterThan(verifyAt);
    // The record reads backed-up when the apply run starts, and names the backup.
    const applyRecord = recordIn(traceOf(result).find((entry) => isApplyRun(entry.call)));
    expect(applyRecord.fields.state).toBe("backed-up");
    expect(applyRecord.fields.backup).toBe(backupPathOf(result.stdout));
    expect(applyRecord.fields.backup).toBe(backupRuns(result)[1].argv[1]);
  }

  it("chosen by auto-detect without a terminal: plan run, backup.sh, apply run", () => {
    const result = update(installed(), ["--plain"], { FAKE_AUTO_PLAN_RESOLVES: "update" });
    expectTwoRunsWithBackup(result, false);
  });

  it("chosen at the menu on a terminal: plan run, backup.sh, apply run (--action update --planned)", async () => {
    const result = await updateOnTerminal(installed(), ["--plain"], { FAKE_AUTO_PLAN_RESOLVES: "update" });
    expectTwoRunsWithBackup(result, true);
  });
});

describe("what takes no backup (#1985 decision 1: an install stays one engine run)", () => {
  const nothingBackedUp = (result, targetDir) => {
    expect(readOptional(join(result.logDir, "backup.log"))).toBe("");
    expect(callLines(result).filter((line) => line.startsWith("backup.sh"))).toEqual([]);
    expect(leftoverRecords(targetDir)).toEqual([]);
    expect(existsSync(join(targetDir, "backups"))).toBe(false);
  };

  it("an install the menu chooses is still one engine run, with no backup.sh run", () => {
    const targetDir = makeTarget();
    makePreprovisionedDeployment(targetDir);
    const result = runInstall(targetDir, { ...fakeBackupAssetsEnv("installed"), FAKE_RECORD_TRACE: "1", FAKE_AUTO_PLAN_RESOLVES: "install" }, ["--plain"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(1);
    expect(result.engineRuns[0].rest).not.toContain("--planned");
    nothingBackedUp(result, targetDir);
  });

  it("the first engine run of an auto action carries --plan even when it goes on to install", () => {
    const targetDir = makeTarget();
    makePreprovisionedDeployment(targetDir);
    const result = runInstall(targetDir, { ...fakeBackupAssetsEnv("installed"), FAKE_AUTO_PLAN_RESOLVES: "install" }, ["--plain"]);
    expect(result.engineRuns[0].rest[result.engineRuns[0].rest.indexOf("--action") + 1]).toBe("auto");
    expect(result.engineRuns[0].rest).toContain("--plan");
  });

  it("--install is one engine run, not planned, and takes no backup", () => {
    const targetDir = makeTarget();
    makePreprovisionedDeployment(targetDir);
    const result = runInstall(targetDir, { ...fakeBackupAssetsEnv("installed"), FAKE_RECORD_TRACE: "1" }, ["--plain", "--install"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(1);
    expect(result.engineRuns[0].rest).not.toContain("--plan");
    nothingBackedUp(result, targetDir);
  });

  it("--update --plan changes nothing: no backup, no record", () => {
    const targetDir = installed();
    const result = update(targetDir, ["--plain", "--update", "--plan"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(1);
    nothingBackedUp(result, targetDir);
    expect(existsSync(join(targetDir, "orbit-install-backups"))).toBe(false);
  });
});

// --- #2001: the menu's choosing run, and what install.sh does with what it reports ------------------------

const CHOOSE_MENU = "Choose [install/update/configure/repair/exit]";
const CHOOSE_REVIEW = "Choose [yes/no]";
const isChooseRun = (run) => run.rest.includes("--choose");
const isPlanningRun = (run) => run.rest.includes("--plan");
const menuUpdate = (targetDir, extraEnv = {}) => update(targetDir, ["--plain"], { FAKE_AUTO_PLAN_RESOLVES: "update", ...extraEnv });
const CHOICE = "status=ok\nchoice=1\naction=update\nrecreate=0\n";

describe("the folder-moved answer reaches the plan run (#2001)", () => {
  it("recreate=1 from the choosing run reaches the plan run as ORBIT_INSTALL_FOLDER_MOVED=recreate", () => {
    const targetDir = installed();
    const result = menuUpdate(targetDir, { FAKE_CHOOSE_OUTCOME: "status=ok\nchoice=1\naction=update\nrecreate=1\n" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(3);
    expect(isChooseRun(result.engineRuns[0])).toBe(true);
    expect(result.engineRuns[1].rest).toContain("--plan");
    expect(result.engineRuns[1].env.ORBIT_INSTALL_FOLDER_MOVED).toBe("recreate");
  });

  it("recreate=0: the variable is not set for the plan run", () => {
    const targetDir = installed();
    const result = menuUpdate(targetDir, { FAKE_CHOOSE_OUTCOME: CHOICE });
    expect(result.status, result.stderr).toBe(0);
    expect(isChooseRun(result.engineRuns[0])).toBe(true);
    expect(result.engineRuns[1].rest).toContain("--plan");
    expect(result.engineRuns[1].env).not.toHaveProperty("ORBIT_INSTALL_FOLDER_MOVED");
  });
});

describe("install.sh fails closed on a choosing run that reports anything but an update's choice (#2001)", () => {
  it.each([
    ["a choice that carries a plan (plan=1)", { FAKE_CHOOSE_OUTCOME: "status=ok\nchoice=1\naction=update\nplan=1\nrecreate=0\n" }, /nothing was changed/u],
    ["a choice whose action is not update", { FAKE_CHOOSE_OUTCOME: "status=ok\nchoice=1\naction=install\nrecreate=0\n" }, /nothing was changed/u],
    ["a choice with a non-zero exit status", { FAKE_CHOOSE_OUTCOME: CHOICE, FAKE_CHOOSE_EXIT: "3" }, /nothing was changed/u],
    ["a Configure plan when none was asked for", { FAKE_CHOOSE_OUTCOME: CHOICE, FAKE_PLAN_OUTCOME_PATCH: JSON.stringify({ configure: "1", profile: "processing", scanner: "off" }) }, /nothing was changed/u],
    [
      "a finished update from a run that was only to choose",
      { FAKE_CHOOSE_OUTCOME: "status=ok\nfresh=0\nprofile=standard\nscanner=on\nmodel-pull=0\ndatabase-volume=\nrecreate=0\n" },
      /reported a finished update/u,
    ],
  ])("%s: non-zero exit, no backup, nothing started, nothing changed", (_name, env, message) => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = menuUpdate(targetDir, env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(message);
    expect(isChooseRun(result.engineRuns[0]), "the first run is the choosing run").toBe(true);
    // A refused Configure plan is the one case in which the plan run has happened; nothing past it may.
    expect(result.engineRuns.filter((run) => run.rest.includes("--planned"))).toEqual([]);
    expect(callLines(result).filter((line) => line.startsWith("backup.sh"))).toEqual([]);
    expect(readOptional(join(result.logDir, "backup.log"))).toBe("");
    expect(callLines(result).filter(isComposeUp)).toEqual([]);
    expect(folderState(targetDir)).toEqual(before);
    expect(existsSync(join(targetDir, "backups"))).toBe(false);
  });
});

describe("No at the plan run's question after a menu choice (#2001)", () => {
  it("a cancelled run: no backup, no apply run, the folder as it was; the menu and the question each shown once", async () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = await runInstallOnTerminal(targetDir, updateEnv(), [{ after: CHOOSE_MENU, input: "update\r" }, { after: CHOOSE_REVIEW, input: "no\r" }], []);
    const text = clean(result.stdout + result.stderr);
    expect(result.status, text).toBe(130);
    expect(result.engineRuns).toHaveLength(2);
    expect(isChooseRun(result.engineRuns[0])).toBe(true);
    expect(isPlanningRun(result.engineRuns[0])).toBe(false);
    expect(result.engineRuns[1].rest).toContain("--plan");
    expect(text.split("Start the update?")).toHaveLength(2);
    expect(text.split("Greetings, what can we do for you today?")).toHaveLength(2);
    expect(callLines(result).filter(isApplyRun)).toEqual([]);
    expect(callLines(result).filter((line) => line.startsWith("backup.sh"))).toEqual([]);
    expect(readOptional(join(result.logDir, "backup.log"))).toBe("");
    expect(existsSync(join(targetDir, "backups"))).toBe(false);
    expect(folderState(targetDir)).toEqual(before);
  });
});
