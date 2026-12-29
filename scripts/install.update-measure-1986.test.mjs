// #1986: measuring the database and documents for the update's backup is its
// own installer step with no time limit. Written from the note on #1986
// ("Ruling: measuring becomes its own step", sections 1, 2 and 4) alone,
// before the change. After the readiness check (60 s, unchanged) and only when
// it got a ready answer, install.sh runs `orbit update --measure` as a second
// named one-off with no `timeout`; the room check then reads its one sizes line.
//
// The fake docker answers the measuring one-off from FAKE_MEASURE_SCRIPT (steps:
// print, sleep, hang), FAKE_MEASURE_STDOUT, FAKE_MEASURE_EXIT and
// FAKE_MEASURE_STDERR (scripts/install-test-support.mjs). The poll interval in
// these tests is ORBIT_INSTALLER_POLL_INTERVAL_SECONDS=1 (the support file's
// base environment), so "several poll intervals" is a few seconds of the fake
// sleeping; no test waits for the 60 s limit: the readiness one-off's bound is
// read from a wrapper `timeout` that records how it was called.
//
// Choices made here (not in the note):
//  - Event names are the existing ones: starting/check once, waiting/wait while
//    the engine prints something new, failed/retry on a refusal.
//  - The engine's lines before a failed measurement come out on stderr as
//    notes, as the readiness check's do today.
//  - A measuring one-off that exits 0 with no sizes line at all is "couldn't
//    measure" too (#1990; the database had answered); that case is in
//    install.update-room-1986.test.mjs.
//  - The terminal wording is checked loosely: every line that says "measur..."
//    on a terminal also names the database, the documents and the backup.
//
// Second round (rules from brief-1986-measure-r2-tests, also written before the
// change): the heartbeat is timed (the installer's stdout read as it is
// written, to a pipe and to a file), a progress line of 1 MiB does not hold up
// the sizes line, and on a terminal no measuring `waiting` event is replayed
// or flushed later. The fake docker's `fill` step (install-test-support.mjs)
// makes the long lines: an environment variable cannot carry 1 MiB.

import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_DEADLINE_MS, PROCESS_TEST_TIMEOUT_MS, processWatchdog } from "./process-budget.mjs";
import { until } from "./test-wait.mjs";
import {
  baseEnvironment,
  eventLines,
  fakeBackupScript,
  installScript,
  makeFakeBin,
  makePreprovisionedDeployment,
  makeTarget,
  pidAlive,
  readOptional,
  recognisedVolume,
  runInstall,
  runInstallOnTerminal,
  stagingLeftovers,
  targetEntries,
  treeSnapshot,
} from "./install-test-support.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const MIB = 1024 * 1024;
const NEEDS = 300 * MIB;
const NOT_MEASURED = "Orbit couldn't measure its database and documents, so the update cannot check there is room for its backup. Nothing has changed. Run the update again; if it stops here again, keep these lines when you ask for help.";
const STARTING = "phase=backup component=backup state=starting reason=backup-space action=check";
const WAITING = "phase=backup component=backup state=waiting reason=backup-space action=wait";
const REFUSAL = "phase=backup component=backup state=failed reason=backup-space action=retry";
const DATABASE_LINE = "update-measure: database\n";
const sizesLine = (database, documents) => `update-measure: sizes database=${database} documents=${documents}\n`;
const STANDARD = sizesLine(100 * MIB, 50 * MIB);
const script = (steps) => JSON.stringify(steps);

function installed() {
  const targetDir = makeTarget();
  makePreprovisionedDeployment(targetDir);
  expect(runInstall(targetDir, {}, ["--plain", "--install"]).status).toBe(0);
  // A backup.sh that records that it ran, so "it never ran" can be seen to mean something.
  // Since #1985 every update that goes on takes its backup with it, so past the
  // marker it is the suites' fake backup.sh, which makes and names one.
  mkdirSync(join(targetDir, "scripts"), { recursive: true });
  const marker = join(tmpdir(), `orbit-backup-ran-${process.pid}-${Math.random().toString(36).slice(2)}`);
  writeFileSync(join(targetDir, "scripts", "backup.sh"), fakeBackupScript("installed").replace("\n", `\necho ran >> "${marker}"\n`));
  chmodSync(join(targetDir, "scripts", "backup.sh"), 0o755);
  return { targetDir, marker };
}

const recognised = () => {
  const own = recognisedVolume("orbit");
  return { FAKE_VOLUMES: own.volume, FAKE_PS: JSON.stringify(own.ps), FAKE_CONTAINER_IMAGES: JSON.stringify(own.images) };
};

function update(targetDir, args, extraEnv = {}) {
  return runInstall(targetDir, { ...recognised(), FAKE_FREE_BYTES: String(400 * MIB), ...extraEnv }, args);
}

/**
 * The room step's backup events of a run, without their elapsed field. Since
 * #1985 the backup itself follows in the same phase (backup-point,
 * backup-verified), which its own suite checks; these are the backup-space ones.
 */
const backupEvents = (stdout) =>
  eventLines(stdout)
    .filter((line) => line.startsWith("phase=backup ") && line.includes(" reason=backup-space "))
    .map((line) => line.split(" elapsed=")[0]);
const count = (events, event) => events.filter((line) => line === event).length;
const planLines = (stdout) => stdout.split("\n").filter((line) => line.startsWith("update plan "));
const planFields = (line) => Object.fromEntries(line.slice("update plan ".length).split(" ").map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)]));
const removals = (calls) => calls.split("\n").filter((line) => /^docker rm /u.test(line));
const measureCall = (calls) => calls.split("\n").find((line) => line.includes("update --measure"));
const oneOffName = (line) => /--name (\S+)/u.exec(line ?? "")?.[1];

/** A wrapper `timeout` first on PATH that records how it was called and then runs the real one. */
function timeoutWrapper() {
  const dir = mkdtempSync(join(tmpdir(), "orbit-measure-1986-timeout-"));
  const log = join(dir, "timeout.log");
  const real = ["/usr/bin/timeout", "/bin/timeout"].find((path) => existsSync(path));
  writeFileSync(join(dir, "timeout"), ["#!/usr/bin/env bash", `printf '%s\\n' "$*" >> '${log}'`, `exec ${real} "$@"`, ""].join("\n"));
  chmodSync(join(dir, "timeout"), 0o755);
  return { path: `${dir}:${makeFakeBin()}:${process.env.PATH}`, calls: () => readOptional(log).split("\n").filter(Boolean) };
}

describe("install.sh --update: the measuring step runs as its own one-off (#1986)", () => {
  it("runs the readiness one-off under a 60 s timeout and the measuring one-off under none, after it and before the plan run", () => {
    const { targetDir } = installed();
    const wrapper = timeoutWrapper();
    const result = update(targetDir, ["--plain", "--update"], { PATH: wrapper.path });
    expect(result.status, result.stderr).toBe(0);
    const bounded = wrapper.calls();
    const preflight = bounded.filter((line) => line.includes("update --preflight"));
    expect(preflight).toHaveLength(1);
    expect(preflight[0]).toMatch(/(^| )60s /u);
    // The measuring one-off ran (so its absence from the bounded calls means something) ...
    expect(result.measureOneOffs, "the measuring one-off ran").toHaveLength(1);
    // ... and no bounded command is it: no `update --measure` argument, and the readiness one-off is the only bounded orbit-app run.
    expect(bounded.filter((line) => line.includes("update --measure"))).toEqual([]);
    expect(bounded.filter((line) => / run /u.test(line) && line.includes("orbit-app"))).toHaveLength(1);
    const lines = result.calls.split("\n");
    const readiness = lines.findIndex((line) => line.includes("update --preflight"));
    const measuring = lines.findIndex((line) => line.includes("update --measure"));
    expect(readiness).toBeGreaterThanOrEqual(0);
    expect(measuring, "measuring comes after the readiness check").toBeGreaterThan(readiness);
    expect(result.engineRuns.length, "and the plan run came after").toBeGreaterThan(0);
  });

  it("is a second named one-off on the same image, run for the deployment folder", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.oneOffs).toHaveLength(1);
    expect(result.measureOneOffs).toHaveLength(1);
    const [readiness] = result.oneOffs;
    const [measuring] = result.measureOneOffs;
    expect(measuring.argv).toEqual(expect.arrayContaining(["run", "--name", "orbit-app", "update", "--measure", "--dir"]));
    expect(oneOffName(measuring.argv.join(" ")), "named").toBeTruthy();
    expect(oneOffName(measuring.argv.join(" "))).not.toBe(oneOffName(readiness.argv.join(" ")));
    expect(measuring.orbitImage).toBe(readiness.orbitImage);
  });

  it("emits starting/check exactly once, before the measuring one-off, and no waiting event for a measurement that is over at once", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_STDOUT: DATABASE_LINE + STANDARD });
    expect(result.status, result.stderr).toBe(0);
    expect(backupEvents(result.stdout)).toEqual([STARTING]);
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(NEEDS) });
  });
});

describe("install.sh --update: the measuring step keeps the seconds moving while the engine moves (#1986)", () => {
  // Slow: three 1.3 s sleeps over a 1 s poll interval. Each progress line is new, so each is answered by a waiting event.
  const PROGRESS = [
    { out: DATABASE_LINE },
    { sleepMs: 1300 },
    { out: "update-measure: documents entries=100\n" },
    { sleepMs: 1300 },
    { out: "update-measure: documents entries=250\n" },
    { sleepMs: 1300 },
    { out: STANDARD },
  ];

  it("a measurement of several poll intervals that prints progress: waiting events fall between the one starting event and the room check's refusal", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_SCRIPT: script(PROGRESS), FAKE_FREE_BYTES: String(200 * MIB) });
    expect(result.status).toBe(1);
    const events = backupEvents(result.stdout);
    expect(count(events, STARTING), "starting/check once in the run").toBe(1);
    expect(events[0]).toBe(STARTING);
    expect(events.at(-1), "the room check's result comes last").toBe(REFUSAL);
    const between = events.slice(1, -1);
    expect(between.length, "at least one waiting event while it measured").toBeGreaterThanOrEqual(1);
    expect(between.every((event) => event === WAITING), between.join("\n")).toBe(true);
    // Only when the engine printed something new: it printed four times, so never more than four.
    expect(between.length).toBeLessThanOrEqual(4);
    expect(result.stderr).toContain("Not enough room for the backup: about 300.0 MB is needed");
  });

  it("the same run with room ends in the plan run, and starting/check is still emitted once", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update", "--plan"], { FAKE_MEASURE_SCRIPT: script([...PROGRESS.slice(0, 5), { out: STANDARD }]) });
    expect(result.status, result.stderr).toBe(0);
    const events = backupEvents(result.stdout);
    expect(count(events, STARTING)).toBe(1);
    expect(events.filter((event) => event === WAITING).length).toBeGreaterThanOrEqual(1);
    expect(events).not.toContain(REFUSAL);
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(NEEDS) });
  });

  it("a measurement that is slow and silent emits no waiting event", () => {
    const { targetDir } = installed();
    // Nothing is printed for over three poll intervals; everything comes at the end.
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_SCRIPT: script([{ sleepMs: 3300 }, { out: DATABASE_LINE + STANDARD }]) });
    expect(result.status, result.stderr).toBe(0);
    expect(backupEvents(result.stdout)).toEqual([STARTING]);
  });

  it("a measurement that stops moving after one line stops emitting: no event for each poll interval it stood still", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_SCRIPT: script([{ out: DATABASE_LINE }, { sleepMs: 3300 }, { out: STANDARD }]) });
    expect(result.status, result.stderr).toBe(0);
    const events = backupEvents(result.stdout);
    // The one line is new once (one event); a heartbeat of the installer's own would give three or four. The second
    // allowed event is the sizes line arriving just before the exit.
    expect(events.filter((event) => event === WAITING).length).toBeLessThanOrEqual(2);
    expect(count(events, STARTING)).toBe(1);
  });
});

describe("install.sh --update: the sizes line survives any amount of progress (#1986)", () => {
  it("more than 16 KB of progress lines before the sizes line: the sizes are still read and the room check uses them", () => {
    const { targetDir } = installed();
    const progress = Array.from({ length: 2500 }, (_, index) => `update-measure: documents entries=${100000 + index}\n`).join("");
    expect(progress.length).toBeGreaterThan(16384 * 5);
    const result = update(targetDir, ["--plain", "--update", "--plan"], { FAKE_MEASURE_STDOUT: DATABASE_LINE + progress + STANDARD });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("could not read the size of its data");
    expect(result.stderr).not.toContain("database is not running");
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(NEEDS), free: String(400 * MIB) });
  });

  it("the same flood, with room too short: the refusal's figure is the measured one, not a guess", () => {
    const { targetDir } = installed();
    const progress = Array.from({ length: 2500 }, (_, index) => `update-measure: documents entries=${100000 + index}\n`).join("");
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_STDOUT: DATABASE_LINE + progress + STANDARD, FAKE_FREE_BYTES: String(200 * MIB) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Not enough room for the backup: about 300.0 MB is needed");
  });
});

describe("install.sh --update: the measuring one-off fails (#1986)", () => {
  it.each([
    ["exits 1 after some progress", { FAKE_MEASURE_EXIT: "1", FAKE_MEASURE_STDOUT: `${DATABASE_LINE}update-measure: documents entries=12\n`, FAKE_MEASURE_STDERR: "orbit: update --measure: preflight/capacity failed; current document usage could not be measured.\n" }],
    ["exits 2 with the database line only", { FAKE_MEASURE_EXIT: "2", FAKE_MEASURE_STDOUT: DATABASE_LINE }],
    ["exits non-zero even though a sizes line was printed (a failed run's figures are never used)", { FAKE_MEASURE_EXIT: "1", FAKE_MEASURE_STDOUT: DATABASE_LINE + STANDARD }],
  ])("%s: backup-space with the could-not-measure message, before the plan run, nothing changed", (_name, env) => {
    const { targetDir, marker } = installed();
    const before = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update"], { FAKE_FREE_BYTES: String(4096 * MIB), ...env });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(NOT_MEASURED);
    expect(result.stderr).not.toContain("Not enough room");
    expect(result.stderr).not.toContain("could not check whether the database is ready");
    expect(result.measureOneOffs).toHaveLength(1);
    expect(count(backupEvents(result.stdout), REFUSAL)).toBe(1);
    expect(backupEvents(result.stdout).at(-1)).toBe(REFUSAL);
    expect(result.stdout).not.toContain("reason=update-readiness");
    expect(planLines(result.stdout)).toEqual([]);
    expect(result.engineRuns, "before the plan run").toEqual([]);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(targetDir, "backups"))).toBe(false);
    expect(stagingLeftovers(targetDir)).toEqual([]);
    expect(targetEntries(targetDir)).toEqual(before);
  });

  it("the engine's own lines before the failure come out as notes", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_EXIT: "1", FAKE_MEASURE_STDOUT: `${DATABASE_LINE}update-measure: documents entries=12\n` });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("update-measure: documents entries=12");
  });

  it("the notes stay bounded however much the failed run printed", () => {
    const { targetDir } = installed();
    const progress = Array.from({ length: 2500 }, (_, index) => `update-measure: documents entries=${100000 + index}\n`).join("");
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_EXIT: "1", FAKE_MEASURE_STDOUT: DATABASE_LINE + progress });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(NOT_MEASURED);
    expect(result.stderr.split("\n").filter((line) => line.includes("update-measure: documents entries=")).length).toBeLessThanOrEqual(20);
  });
});

describe("install.sh --update --plan: measures the same way and still creates nothing (#1986)", () => {
  it("runs the measuring one-off once, emits its events, makes no backup folder and changes nothing", () => {
    const { targetDir, marker } = installed();
    const before = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update", "--plan"], { FAKE_MEASURE_STDOUT: DATABASE_LINE + STANDARD });
    expect(result.status, result.stderr).toBe(0);
    expect(result.measureOneOffs).toHaveLength(1);
    expect(count(backupEvents(result.stdout), STARTING)).toBe(1);
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(NEEDS), free: String(400 * MIB) });
    expect(result.engineRuns.every((run) => run.rest.includes("--plan"))).toBe(true);
    expect(existsSync(join(targetDir, "backups"))).toBe(false);
    expect(existsSync(marker)).toBe(false);
    expect(stagingLeftovers(targetDir)).toEqual([]);
    expect(targetEntries(targetDir)).toEqual(before);
  });

  it("a measurement that fails refuses a --plan run too", () => {
    const { targetDir } = installed();
    const before = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update", "--plan"], { FAKE_MEASURE_EXIT: "1" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(NOT_MEASURED);
    expect(result.engineRuns).toEqual([]);
    expect(targetEntries(targetDir)).toEqual(before);
  });
});

/**
 * Runs an update whose measuring one-off hangs; once it is hanging, sends `signal` to the installer alone.
 * Reports what was left: the exit code, whether the one-off process still lives, the docker calls, the engine runs, the folder.
 */
function interruptedWhileMeasuring(signal, args = ["--plain", "--update"], extraEnv = {}) {
  const { targetDir } = installed();
  const before = treeSnapshot(targetDir);
  const binDir = makeFakeBin();
  const logDir = mkdtempSync(join(tmpdir(), "orbit-measure-1986-log-"));
  const env = {
    ...baseEnvironment(binDir, logDir),
    ...recognised(),
    FAKE_FREE_BYTES: String(400 * MIB),
    FAKE_MEASURE_SCRIPT: script([{ out: DATABASE_LINE }, { hang: true }]),
    ...extraEnv,
  };
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [installScript, ...args], { cwd: targetDir, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    let sentAt = 0;
    const closed = new Promise((done) => child.once("close", done));
    until("the measure step to hang", () => existsSync(join(logDir, "hung-measure")), { unless: closed }).then(() => {
      sentAt = Date.now();
      try {
        child.kill(signal);
      } catch {
        // already gone
      }
    }, () => {
      // the run ended before the measure step hung: `started` is false and the test says so
    });
    const hungPid = () => Number(readOptional(join(logDir, "hung-measure"))) || 0;
    const watchdog = processWatchdog({
      label: "an update interrupted while measuring",
      kill: () => {
        const pid = hungPid();
        if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
        child.kill("SIGKILL");
      },
      idleMs: PROCESS_DEADLINE_MS - 5000,
      ceilingMs: PROCESS_DEADLINE_MS - 5000,
    });
    child.on("error", reject);
    child.on("close", (code) => {
      watchdog.stop();
      const pid = hungPid();
      const oneOffAlive = pid > 0 && pidAlive(pid);
      if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      resolve({
        code,
        started: sentAt > 0,
        // eslint-disable-next-line no-restricted-syntax -- the measurement under test: how soon the run ends after the signal (asserted under 8 s), not a wait
        elapsedMs: sentAt ? Date.now() - sentAt : -1,
        oneOffAlive,
        stdout,
        stderr,
        calls: readOptional(join(logDir, "calls.log")),
        engineRuns: readOptional(join(logDir, "engine.log")).split("\n").filter(Boolean),
        backupsFolder: existsSync(join(targetDir, "backups")),
        before,
        after: treeSnapshot(targetDir),
      });
    });
  });
}

describe("install.sh --update: an interrupt while measuring is acted on at once (#1986)", () => {
  it.each([
    ["SIGTERM", 143],
    ["SIGINT", 130],
    ["SIGHUP", 129],
  ])("%s: the one-off is stopped and removed, the exit status is the signal's, no plan run, no backup folder, nothing changed", async (signal, status) => {
    const result = await interruptedWhileMeasuring(signal);
    expect(result.started, "the signal was sent while the one-off hung").toBe(true);
    expect(result.elapsedMs, "ended within a few seconds, with no time limit to wait for").toBeLessThan(8000);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(status);
    const name = oneOffName(measureCall(result.calls));
    expect(name, "the measuring one-off was named").toBeTruthy();
    expect(removals(result.calls)).toEqual([`docker rm -f ${name}`]);
    expect(result.oneOffAlive, "the one-off process was stopped").toBe(false);
    expect(result.engineRuns, "no plan run").toEqual([]);
    expect(result.calls).not.toMatch(/^docker compose .* (up|down|stop|rm|kill|restart)\b/mu);
    expect(result.backupsFolder, "no backup folder made").toBe(false);
    expect(result.after).toEqual(result.before);
  });
});

// #2001: an update the menu chooses is measured after the choosing run, so an interrupt there stops with only that run made.
describe("an interrupt while measuring an update the menu chose (#2001)", () => {
  it.each([
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ])("%s: the one-off is stopped and removed, the exit status is the signal's, the choosing run was the only engine run, nothing changed", async (signal, status) => {
    const result = await interruptedWhileMeasuring(signal, ["--plain"], { FAKE_AUTO_PLAN_RESOLVES: "update" });
    expect(result.started, "the signal was sent while the one-off hung").toBe(true);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(status);
    const name = oneOffName(measureCall(result.calls));
    expect(name, "the measuring one-off was named").toBeTruthy();
    expect(removals(result.calls)).toEqual([`docker rm -f ${name}`]);
    expect(result.oneOffAlive, "the one-off process was stopped").toBe(false);
    const runs = result.engineRuns.map((line) => JSON.parse(line));
    expect(runs, "only the choosing run").toHaveLength(1);
    expect(runs[0].rest).toContain("--choose");
    expect(runs.filter((run) => run.rest.includes("--plan"))).toEqual([]);
    expect(result.calls).not.toMatch(/^docker compose .* (up|down|stop|rm|kill|restart)\b/mu);
    expect(result.backupsFolder, "no backup folder made").toBe(false);
    expect(result.after).toEqual(result.before);
  });
});

describe("install.sh --update on a terminal: the measuring step says what it is doing (#1986)", () => {
  it("every starting and waiting line that mentions measuring names the database, the documents and the backup", async () => {
    const { targetDir } = installed();
    const result = await runInstallOnTerminal(
      targetDir,
      {
        ...recognised(),
        FAKE_FREE_BYTES: String(400 * MIB),
        FAKE_MEASURE_SCRIPT: script([
          { out: DATABASE_LINE },
          { sleepMs: 1300 },
          { out: "update-measure: documents entries=100\n" },
          { sleepMs: 1300 },
          { out: STANDARD },
        ]),
      },
      [{ after: "Choose [yes/no]", input: "2\r" }],
      ["--update"],
    );
    const text = (result.stdout + result.stderr).replace(/\u001b\[[0-9;?]*[A-Za-z]/gu, "");
    const lines = text.split(/\r?\n/u).filter((line) => /measur/iu.test(line));
    // At least the starting line and one waiting line, each in words.
    expect(lines.length, text).toBeGreaterThanOrEqual(2);
    for (const line of lines) {
      expect(line, "names the database").toMatch(/database/iu);
      expect(line, "names the documents").toMatch(/documents/iu);
      expect(line, "names the backup").toMatch(/backup/iu);
    }
  });
});

/**
 * Runs `install.sh --plain --update` and reads its stdout while it is being written, not when the run is over, so
 * each output line carries the time it reached us (ms since the start). `sink` is where the installer's stdout goes:
 * a "pipe" read as data arrives, or a "file" read every 20 ms; neither is a terminal.
 */
function runStreaming(targetDir, extraEnv, sink) {
  const binDir = makeFakeBin();
  const logDir = mkdtempSync(join(tmpdir(), "orbit-measure-1986-stream-"));
  const outFile = join(logDir, "installer-stdout.txt");
  const fd = sink === "file" ? openSync(outFile, "w") : undefined;
  const env = { ...baseEnvironment(binDir, logDir), ...recognised(), FAKE_FREE_BYTES: String(400 * MIB), ...extraEnv };
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [installScript, "--plain", "--update"], { cwd: targetDir, env, stdio: ["ignore", sink === "file" ? fd : "pipe", "pipe"] });
    if (fd !== undefined) closeSync(fd);
    const started = performance.now();
    const seen = [];
    let carry = "";
    let consumed = 0;
    let stderr = "";
    const take = (text) => {
      carry += text;
      const parts = carry.split("\n");
      carry = parts.pop();
      // eslint-disable-next-line no-restricted-syntax -- the measurement under test: when each line reached us, ms into the run (#1986), not a wait
      const at = performance.now() - started;
      for (const line of parts) seen.push({ line, at });
    };
    const readFile = () => {
      const text = readOptional(outFile);
      take(text.slice(consumed));
      consumed = text.length;
    };
    if (sink === "pipe") {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", take);
    }
    // eslint-disable-next-line no-restricted-syntax -- the instrument of the measurement: a file gives no event per line, so it is read every 20 ms to time each line's arrival (see the docblock)
    const poll = sink === "file" ? setInterval(readFile, 20) : undefined;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const watchdog = processWatchdog({
      label: "a streamed update",
      kill: () => child.kill("SIGKILL"),
      idleMs: PROCESS_DEADLINE_MS - 5000,
      ceilingMs: PROCESS_DEADLINE_MS - 5000,
    });
    child.on("error", reject);
    child.on("close", (status) => {
      watchdog.stop();
      if (poll) clearInterval(poll);
      if (sink === "file") readFile();
      if (carry) take("\n");
      resolve({ status, stderr, seen });
    });
  });
}

/** The backup events of a streamed run, each with the time it reached us. */
const timedBackupEvents = (seen) =>
  seen.filter(({ line }) => line.startsWith("phase=backup ")).map(({ line, at }) => ({ event: line.split(" elapsed=")[0], at }));

describe("install.sh --update: the heartbeat moves while the run is still going (#1986)", () => {
  // Short lines (well under 100 bytes), 1.5 s apart: further apart than the 1 s poll. The engine's last line, the sizes
  // line, is printed 1.5 s after the last progress line, about 6 s after it started.
  const SPACED = [
    { out: DATABASE_LINE },
    { sleepMs: 1500 },
    { out: "update-measure: documents entries=100\n" },
    { sleepMs: 1500 },
    { out: "update-measure: documents entries=250\n" },
    { sleepMs: 1500 },
    { out: "update-measure: documents entries=400\n" },
    { sleepMs: 1500 },
    { out: STANDARD },
  ];

  it.each(["pipe", "file"])("with stdout going to a %s, a waiting event reaches it long before the run ends, not all together at the end", async (sink) => {
    const { targetDir } = installed();
    expect(SPACED.every((step) => (step.out ?? "").length < 100)).toBe(true);
    // Too little room, so the run ends at the room check's refusal, which can only come after the engine's last line.
    const result = await runStreaming(targetDir, { FAKE_MEASURE_SCRIPT: script(SPACED), FAKE_FREE_BYTES: String(200 * MIB) }, sink);
    expect(result.status, result.stderr).toBe(1);
    const events = timedBackupEvents(result.seen);
    const refusal = events.find(({ event }) => event === REFUSAL);
    expect(refusal, JSON.stringify(events)).toBeDefined();
    const waiting = events.filter(({ event }) => event === WAITING);
    expect(waiting.length, "at least one waiting event").toBeGreaterThanOrEqual(1);
    const report = JSON.stringify(events);
    // The engine ran about 6 s after its first line: a waiting event that came with the refusal came with the end of the run.
    expect(waiting[0].at, `the first waiting event, ms into the run, against the refusal: ${report}`).toBeLessThan(refusal.at - 2500);
    // And it keeps moving: more than one event came well before the end.
    expect(waiting.filter(({ at }) => at < refusal.at - 1000).length, report).toBeGreaterThanOrEqual(2);
    // Order is still the run's own: the one starting event, the waiting events, then the room check's result.
    expect(events.map(({ event }) => event)[0]).toBe(STARTING);
    expect(events.at(-1).event).toBe(REFUSAL);
  });

  // A `sleep` first on PATH that sleeps six times as long as `sleep 0.1` asks and passes every other call through. Only
  // install.sh's own `sleep 0.1` calls are slowed: the fake docker waits inside node, and the test harness does not shell out to sleep.
  function slowSleepShim() {
    const dir = mkdtempSync(join(tmpdir(), "orbit-measure-1986-sleep-"));
    const real = ["/usr/bin/sleep", "/bin/sleep"].find((path) => existsSync(path));
    writeFileSync(join(dir, "sleep"), ["#!/bin/sh", `if [ "$#" -eq 1 ] && [ "$1" = "0.1" ]; then exec ${real} 0.6; fi`, `exec ${real} "$@"`, ""].join("\n"));
    chmodSync(join(dir, "sleep"), 0o755);
    return `${dir}:${makeFakeBin()}:${process.env.PATH}`;
  }

  // shell-sleep-ok -- the title names the installer's own `sleep 0.1`, the call this test slows; nothing here sleeps
  it("the beat is timed by the clock, not by counting sleeps: with every `sleep 0.1` six times slower, waiting events still come about once a second", async () => {
    const { targetDir } = installed();
    // A new progress line about every 0.5 s for about 5 s (the fake docker's own waits are not slowed), then the sizes line.
    const steps = [{ out: DATABASE_LINE }];
    for (let line = 1; line <= 10; line += 1) steps.push({ sleepMs: 500 }, { out: `update-measure: documents entries=${line * 100}\n` });
    steps.push({ out: STANDARD });
    // Too little room, so the run ends at the room check's refusal, which can only come after the engine's last line.
    const result = await runStreaming(targetDir, { PATH: slowSleepShim(), ORBIT_INSTALLER_POLL_INTERVAL_SECONDS: "1", FAKE_MEASURE_SCRIPT: script(steps), FAKE_FREE_BYTES: String(200 * MIB) }, "pipe");
    expect(result.status, result.stderr).toBe(1);
    const events = timedBackupEvents(result.seen);
    const report = JSON.stringify(events);
    expect(events.at(-1)?.event, report).toBe(REFUSAL);
    // Counting ten slowed sleeps a beat is about 6 s a beat, so at most one waiting event could come; the clock gives about five.
    expect(events.filter(({ event }) => event === WAITING).length, `waiting events (a beat each poll interval of 1 s): ${report}`).toBeGreaterThanOrEqual(3);
  });
});

describe("install.sh --update: one very long progress line does not hold up the sizes line (#1986)", () => {
  const LONG = 1024 * 1024;
  const PREFIX = "update-measure: documents entries=";
  it.each([
    ["1 MiB line ending in a newline, then the sizes line", [{ out: DATABASE_LINE }, { out: PREFIX }, { fill: { text: "7", times: LONG } }, { out: "\n" + STANDARD }]],
    ["1 MiB with no newline in it, the newline and the sizes line arriving in a later write", [{ out: DATABASE_LINE }, { fill: { text: "x", times: LONG } }, { sleepMs: 300 }, { out: "\n" + STANDARD }]],
    ["four 1 MiB lines in a row, then the sizes line", [{ out: DATABASE_LINE }, ...Array.from({ length: 4 }, () => ({ fill: { text: "9", times: LONG } })).flatMap((step) => [step, { out: "\n" }]), { out: STANDARD }]],
    ["a 1 MiB line straight after the database line and again just before the sizes line", [{ fill: { text: "a", times: LONG } }, { out: "\n" + DATABASE_LINE }, { fill: { text: "b", times: LONG } }, { out: "\n" + STANDARD }]],
  ])("%s: the update goes on and the room check uses the sizes", (_name, steps) => {
    const { targetDir, marker } = installed();
    const result = update(targetDir, ["--plain", "--update", "--plan"], { FAKE_MEASURE_SCRIPT: script(steps) });
    expect(result.status, result.stderr.slice(0, 2000)).toBe(0);
    expect(result.stderr).not.toContain("could not read the size of its data");
    expect(result.stderr).not.toContain("database is not running");
    expect(result.stderr).not.toContain(NOT_MEASURED);
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(NEEDS), free: String(400 * MIB) });
    expect(existsSync(marker)).toBe(false);
  });
});

describe("install.sh --update on a terminal: the measuring heartbeat is plain words and is never replayed (#1986)", () => {
  const SLOW = script([
    { out: DATABASE_LINE },
    { sleepMs: 1300 },
    { out: "update-measure: documents entries=100\n" },
    { sleepMs: 1300 },
    { out: "update-measure: documents entries=250\n" },
    { sleepMs: 1300 },
    { out: STANDARD },
  ]);
  const clean = (result) => (result.stdout + result.stderr).replace(/\u001b\[[0-9;?]*[A-Za-z]/gu, "");
  const startings = (text) => text.match(/state=starting reason=backup-space|starting\s+backup-space/gu) ?? [];
  // Anything that shows a waiting event for the measuring step: its raw form, or the terminal's own rendering of it.
  const waitings = (text) => text.match(/phase=backup [^\n]*state=waiting|waiting\s+backup-space/gu) ?? [];
  const plainWords = (text) => text.split(/\r?\n/u).filter((line) => /measur/iu.test(line) && !/backup-space|phase=|state=/u.test(line));

  // On a terminal a plan run asks "Start the update?" (#1984); the test answers 2, which is "No", so the run ends at once.
  it("the run ends early (--update --plan): plain words while it measured, no waiting event shown afterwards, no raw phase= waiting line", async () => {
    const { targetDir } = installed();
    const result = await runInstallOnTerminal(targetDir, { ...recognised(), FAKE_FREE_BYTES: String(400 * MIB), FAKE_MEASURE_SCRIPT: SLOW }, [{ after: "Choose [yes/no]", input: "2\r" }], ["--update", "--plan"]);
    const text = clean(result);
    expect(result.status, text).toBe(130);
    expect(plainWords(text).length, "the heartbeat's plain words were written").toBeGreaterThanOrEqual(1);
    expect(waitings(text), text).toEqual([]);
    expect(startings(text).length, "the starting event is not recorded twice").toBeLessThanOrEqual(1);
  });

  it("a refusal straight after measuring: plain words, then the refusal; no waiting event as a raw phase= line or in the replay, starting once", async () => {
    const { targetDir } = installed();
    const result = await runInstallOnTerminal(targetDir, { ...recognised(), FAKE_FREE_BYTES: String(200 * MIB), FAKE_MEASURE_SCRIPT: SLOW }, [], ["--update"]);
    const text = clean(result);
    expect(result.status, text).toBe(1);
    expect(text).toContain("Not enough room for the backup: about 300.0 MB is needed");
    expect(plainWords(text).length, "the heartbeat's plain words were written").toBeGreaterThanOrEqual(1);
    expect(waitings(text), text).toEqual([]);
    expect(startings(text), text).toHaveLength(1);
  });
});
