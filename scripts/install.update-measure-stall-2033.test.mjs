// #2033: the measuring step ends when the engine has printed nothing new for
// the stall time (ORBIT_INSTALLER_MEASURE_STALL_SECONDS, default 600, 1 to
// 3600), however long it has run in all. Written from the issue's "Lead's
// ruling" alone, before the change, in the shape of
// install.update-measure-1986.test.mjs and with its fake docker.
//
// The host is busy, so no test asserts a tight time window: a stalled run is
// asserted to have ended (the fake one-off is told to stay silent for 12 s,
// past the 2 or 3 s stall time, and then to print the sizes, so a run
// that does not stop it ends in a plan run or a success), and not to have
// ended before the stall time. The poll interval is the support file's 1 s.
// The installer's stall clock starts when it launches the one-off, and on a
// busy host the fake can take longer than 2 s to print its first line. So
// where the one-off prints before it goes silent, `heldUntilRead` holds the
// installer's own polling until those lines have been read.
//
// Not pinned here: the "10 minutes" wording at the default (waiting 600 s is
// not affordable and the installer has no function a test can call alone).
// The unit form "<n> s" is pinned with a setting of 3.

import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_DEADLINE_MS } from "./process-budget.mjs";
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
  stagingLeftovers,
  targetEntries,
  treeSnapshot,
} from "./install-test-support.mjs";

const LONG_TEST_MS = 180_000;
vi.setConfig({ testTimeout: LONG_TEST_MS });

const MIB = 1024 * 1024;
const REFUSAL = "phase=backup component=backup state=failed reason=backup-space action=retry";
const DATABASE_LINE = "update-measure: database\n";
const DOCUMENTS_ZERO = "update-measure: documents entries=0\n";
const STANDARD = `update-measure: sizes database=${100 * MIB} documents=${50 * MIB}\n`;
const script = (steps) => JSON.stringify(steps);
const SILENT_MS = 12_000;
const SETTING = "ORBIT_INSTALLER_MEASURE_STALL_SECONDS";

const line = (part, action) =>
  `Measuring Orbit's ${part} for the backup made no progress for ${action}, so it was stopped. Nothing was changed. `;
const DATABASE_STALL = (time) => `${line("database", time)}Check that the database is answering, then run the update again.`;
const DOCUMENTS_STALL = (time) => `${line("documents", time)}Check the disk that holds Orbit's documents, then run the update again.`;
const NOT_STARTED = (time) => `Measuring for the backup did not start within ${time}, so it was stopped. Nothing was changed. Check that Docker is responding, then run the update again.`;

function installed() {
  const targetDir = makeTarget();
  makePreprovisionedDeployment(targetDir);
  expect(runInstall(targetDir, {}, ["--plain", "--install"]).status).toBe(0);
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
 * The environment that holds the installer's first poll of the measuring one-off (its `sleep 0.1`) until its reader
 * has counted `lines` lines, so the stall clock runs from output, not from how soon the fake starts. Gives up after 60 s.
 */
function heldUntilRead(lines) {
  const bin = makeFakeBin();
  const tmp = mkdtempSync(join(tmpdir(), "orbit-measure-2033-tmp-"));
  writeFileSync(
    join(bin, "sleep"),
    `#!/usr/bin/env bash
until ((SECONDS >= 60)); do
  dir="$(compgen -G "$TMPDIR/orbit-update-measure.*")" || break
  seen=0
  { read -r seen <"$dir/seen"; } 2>/dev/null
  ((\${seen:-0} < ${lines})) || break
  # shell-sleep-ok -- the gap between two looks at the installer's own count of lines read, a file that gives no event; ends after 60 s
  command -p sleep 0.05
done
# shell-sleep-ok -- the installer's own sleep, passed on unchanged
command -p sleep "$@"
`,
  );
  chmodSync(join(bin, "sleep"), 0o755);
  return { PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp };
}

const backupEvents = (stdout) =>
  eventLines(stdout)
    .filter((entry) => entry.startsWith("phase=backup ") && entry.includes(" reason=backup-space "))
    .map((entry) => entry.split(" elapsed=")[0]);
const planLines = (stdout) => stdout.split("\n").filter((entry) => entry.startsWith("update plan "));
const removals = (calls) => calls.split("\n").filter((entry) => /^docker rm /u.test(entry));
const measureCall = (calls) => calls.split("\n").find((entry) => entry.includes("update --measure"));
const oneOffName = (entry) => /--name (\S+)/u.exec(entry ?? "")?.[1];

/** Runs an update whose measuring one-off follows `steps`, with the stall time set to `stall` seconds. */
function stalled(steps, stall) {
  const { targetDir, marker } = installed();
  const before = targetEntries(targetDir);
  const silentAt = steps.findIndex((step) => step.sleepMs);
  const started = performance.now();
  const result = update(targetDir, ["--plain", "--update"], {
    ...(silentAt > 0 ? heldUntilRead(silentAt) : {}), // each step before the silence prints one line
    FAKE_MEASURE_SCRIPT: script(steps),
    [SETTING]: String(stall),
  });
  // eslint-disable-next-line no-restricted-syntax -- the measurement under test: how soon the stall stop ends the measuring (#2033), not a wait
  const elapsedMs = performance.now() - started;
  return { result, elapsedMs, targetDir, marker, before };
}

/** Everything the stall stop must leave behind, whichever part stalled. */
function expectStopped({ result, elapsedMs, targetDir, marker, before }, stall, message) {
  const shown = `${result.stdout}\n${result.stderr}`;
  expect(elapsedMs, "did not end before the stall time").toBeGreaterThanOrEqual(stall * 1000);
  expect(elapsedMs, "ended well before the silent one-off would have finished by itself").toBeLessThan(SILENT_MS + 60_000);
  expect(result.status, shown).toBe(1);
  expect(shown).toContain(message);
  expect(shown).not.toContain("Not enough room");
  const events = backupEvents(result.stdout);
  expect(events.filter((event) => event === REFUSAL)).toHaveLength(1);
  expect(events.at(-1)).toBe(REFUSAL);
  const name = oneOffName(measureCall(result.calls));
  expect(name, "the measuring one-off was named").toBeTruthy();
  expect(removals(result.calls), "the one-off was removed, as on an interrupt").toEqual([`docker rm -f ${name}`]);
  expect(planLines(result.stdout), "no plan run").toEqual([]);
  expect(result.engineRuns).toEqual([]);
  expect(existsSync(marker), "no backup was taken").toBe(false);
  expect(existsSync(join(targetDir, "backups")), "no backup folder").toBe(false);
  expect(stagingLeftovers(targetDir)).toEqual([]);
  expect(targetEntries(targetDir)).toEqual(before);
}

describe("install.sh --update: a measuring step that keeps printing is never cut off (#2033)", () => {
  it("prints a new progress line more often than the stall time for four stall times and more, then the sizes: the update goes on", () => {
    const { targetDir } = installed();
    const steps = [{ out: DATABASE_LINE }, { out: DOCUMENTS_ZERO }];
    for (let entries = 100; entries < 100 + 18 * 100; entries += 100) steps.push({ sleepMs: 700 }, { out: `update-measure: documents entries=${entries}\n` });
    steps.push({ out: STANDARD });
    const started = performance.now();
    const result = update(targetDir, ["--plain", "--update", "--plan"], { ...heldUntilRead(1), FAKE_MEASURE_SCRIPT: script(steps), [SETTING]: "3" });
    // eslint-disable-next-line no-restricted-syntax -- the measurement under test: how long the update takes with a 3 s stall limit (#2033), not a wait
    const elapsedMs = performance.now() - started;
    expect(result.status, result.stderr).toBe(0);
    expect(elapsedMs, "ran past four stall times in all").toBeGreaterThanOrEqual(12_000);
    expect(`${result.stdout}\n${result.stderr}`).not.toContain("made no progress");
    expect(backupEvents(result.stdout)).not.toContain(REFUSAL);
    expect(result.measureOneOffs).toHaveLength(1);
    expect(removals(result.calls)).toEqual([]);
    expect(planLines(result.stdout)[0]).toContain(`needs=${300 * MIB}`);
  });
});

describe("install.sh --update: a measuring step that goes silent is ended at the stall time (#2033)", () => {
  it("silent after the database line: ended, names the database", () => {
    const run = stalled([{ out: DATABASE_LINE }, { sleepMs: SILENT_MS }, { out: STANDARD }], 2);
    expectStopped(run, 2, DATABASE_STALL("2 s"));
  });

  it("silent after the database line and documents entries=0: ended, names the documents", () => {
    const run = stalled([{ out: DATABASE_LINE }, { out: DOCUMENTS_ZERO }, { sleepMs: SILENT_MS }, { out: STANDARD }], 2);
    expectStopped(run, 2, DOCUMENTS_STALL("2 s"));
  });

  it("silent after documents entries=5 as the last line: ended, names the documents", () => {
    const run = stalled([{ out: DATABASE_LINE }, { out: DOCUMENTS_ZERO }, { out: "update-measure: documents entries=5\n" }, { sleepMs: SILENT_MS }, { out: STANDARD }], 2);
    expectStopped(run, 2, DOCUMENTS_STALL("2 s"));
  });

  it("nothing printed at all: says it did not start", () => {
    const run = stalled([{ sleepMs: SILENT_MS }, { out: DATABASE_LINE + STANDARD }], 2);
    expectStopped(run, 2, NOT_STARTED("2 s"));
  });

  it("a setting that is not whole minutes reads in seconds: 3 s", () => {
    const run = stalled([{ out: DATABASE_LINE }, { sleepMs: SILENT_MS }, { out: STANDARD }], 3);
    expectStopped(run, 3, DATABASE_STALL("3 s"));
  });
});

describe("install.sh --update: an interrupt while measuring still works with the stall time set (#2033)", () => {
  /** Hangs the one-off after the database line; sends `signal` to the installer once it hangs, well inside the stall time. */
  function interrupted(signal) {
    const { targetDir } = installed();
    const before = treeSnapshot(targetDir);
    const logDir = mkdtempSync(join(tmpdir(), "orbit-measure-2033-log-"));
    const env = {
      ...baseEnvironment(makeFakeBin(), logDir),
      ...recognised(),
      FAKE_FREE_BYTES: String(400 * MIB),
      FAKE_MEASURE_SCRIPT: script([{ out: DATABASE_LINE }, { hang: true }]),
      [SETTING]: "60",
    };
    return new Promise((resolve, reject) => {
      const child = spawn("bash", [installScript, "--plain", "--update"], { cwd: targetDir, env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      let sent = false;
      const hungPid = () => Number(readOptional(join(logDir, "hung-measure"))) || 0;
      // eslint-disable-next-line no-restricted-syntax -- the hung child writes a file and gives no event, so the file is checked every 10 ms to send the signal while it hangs
      const poll = setInterval(() => {
        if (!sent && existsSync(join(logDir, "hung-measure"))) {
          sent = true;
          child.kill(signal);
        }
      }, 10);
      // eslint-disable-next-line no-restricted-syntax -- a safety net, not a wait: kills a hung measure child if the test fails, so no process outlives it
      const watchdog = setTimeout(() => {
        if (hungPid()) try { process.kill(hungPid(), "SIGKILL"); } catch { /* gone */ }
        child.kill("SIGKILL");
      }, PROCESS_DEADLINE_MS - 5000);
      child.on("error", reject);
      child.on("close", (code) => {
        clearInterval(poll);
        clearTimeout(watchdog);
        const pid = hungPid();
        const oneOffAlive = pid > 0 && pidAlive(pid);
        if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
        resolve({
          code,
          sent,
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

  it.each([
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ])("%s during a silent stretch shorter than the stall time: the interrupt's exit status, not the stall refusal", async (signal, status) => {
    const result = await interrupted(signal);
    expect(result.sent, "the signal was sent while the one-off hung").toBe(true);
    expect(result.code).toBe(status);
    expect(`${result.stdout}\n${result.stderr}`).not.toContain("made no progress");
    expect(backupEvents(result.stdout)).not.toContain(REFUSAL);
    const name = oneOffName(measureCall(result.calls));
    expect(removals(result.calls)).toEqual([`docker rm -f ${name}`]);
    expect(result.oneOffAlive).toBe(false);
    expect(result.engineRuns).toEqual([]);
    expect(result.backupsFolder).toBe(false);
    expect(result.after).toEqual(result.before);
  });
});

describe("install.sh --update: the stall setting is checked before anything runs (#2033)", () => {
  it.each([["0"], ["3601"], ["abc"], ["-5"]])("%s: exit 2 with the message, and the fake docker was never called", (value) => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update"], { [SETTING]: value });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Orbit installer: ORBIT_INSTALLER_MEASURE_STALL_SECONDS must be between 1 and 3600.");
    expect(result.calls, "docker was never called").toBe("");
    expect(result.measureOneOffs).toEqual([]);
  });

  it.each([["1"], ["3600"]])("%s is allowed: no complaint about the setting", (value) => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update", "--plan"], { [SETTING]: value });
    expect(result.stderr).not.toContain("ORBIT_INSTALLER_MEASURE_STALL_SECONDS must be");
  });
});
