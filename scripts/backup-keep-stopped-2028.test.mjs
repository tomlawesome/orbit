// #2028 (update dead ends), backup.sh's part in the forward run (B): with
// ORBIT_BACKUP_KEEP_STOPPED=1, orbit-app is not started after the backup or by
// the exit trap: not on success, not on failure, not on a signal. Without it,
// as today. Written from the design note (sections 4 "backup.sh (B)" and 6
// "Forward", its last row) alone, before the change; expected to fail until it
// is built.
//
// Harness: a copy of backup-restore-shell.test.mjs's fake docker and curl, its
// deployment and its run and signal helpers, cut down to what backup.sh needs
// (they are local to that file). The signal helper keeps that file's own
// guard (half of PROCESS_DEADLINE_MS) on the script ending after the signal, and
// the test's own limit on the fake engine starting; no new time limit.
//
// Choices made here, where the note gives no exact form:
// - "Not started" is no Compose `start` (or up, restart) call and no health
//   probe; the stop before the engine run stays, as "everything else as
//   today": the verbs are `stop`, `run`.
// - "On failure" is the engine run failing (exit 1), and backup.sh's own
//   failure after the stop (its backups folder cannot be made private).
// - "On a signal" is SIGTERM to the script's process group while the engine
//   runs.
// - The setting's value is `1`; other values are not pinned.

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_DEADLINE_MS, PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard, processWatchdog } from "./process-budget.mjs";
import { until } from "./test-wait.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const KEEP = { ORBIT_BACKUP_KEEP_STOPPED: "1" };

const scratchDirs = [];
afterEach(() => {
  while (scratchDirs.length > 0) rmSync(scratchDirs.pop(), { recursive: true, force: true });
});
function scratchDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

// The fake docker (cut down from backup-restore-shell.test.mjs): records every call; `compose ... run` is the
// engine, exiting FAKE_ENGINE_STATUS, or, with FAKE_ENGINE_HANG_READY, writing that file and blocking until killed.
const FAKE_DOCKER = `#!/usr/bin/env node
const { appendFileSync, writeFileSync } = require("node:fs");
const argv = process.argv.slice(2);
appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(argv) + "\\n");
if (argv[0] === "info") { process.stdout.write("[name=seccomp,profile=builtin name=cgroupns]\\n"); process.exit(0); }
if (argv[0] === "stop") process.exit(0);
if (argv[0] === "wait") { process.stdout.write("0\\n"); process.exit(0); }
if (argv[0] !== "compose") process.exit(1);
if (argv[1] === "version") process.exit(0);
let verbIndex = 1;
while (argv[verbIndex] === "--project-name" || argv[verbIndex] === "--env-file") verbIndex += 2;
const verb = argv[verbIndex];
if (verb === "stop" || verb === "start") process.exit(0);
if (verb === "exec") { process.stdout.write("mail-sending source=ui imported-from-environment=false\\n"); process.exit(0); }
if (verb === "run") {
  if (process.env.FAKE_ENGINE_HANG_READY) {
    writeFileSync(process.env.FAKE_ENGINE_HANG_READY, "ready\\n");
    setInterval(() => {}, 1000);
    return;
  }
  process.exit(Number(process.env.FAKE_ENGINE_STATUS || 0));
}
process.exit(1);
`;

const FAKE_CURL = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_CURL_LOG"
exit 0
`;

function makeDeployment() {
  const deployDir = scratchDir("orbit-backup-keep-");
  mkdirSync(join(deployDir, "scripts"));
  writeFileSync(join(deployDir, "scripts", "backup.sh"), readFileSync(join(scriptsDir, "backup.sh")));
  writeFileSync(join(deployDir, ".env-orbit"), "ORBIT_IMAGE=orbit-local:abcdef123456\n", { mode: 0o600 });
  mkdirSync(join(deployDir, ".orbit-secrets"), { mode: 0o700 });
  writeFileSync(join(deployDir, ".orbit-secrets", "document-kek"), `${"a".repeat(64)}\n`, { mode: 0o600 });
  const binDir = join(deployDir, "fakebin");
  mkdirSync(binDir);
  writeFileSync(join(binDir, "docker"), FAKE_DOCKER);
  writeFileSync(join(binDir, "curl"), FAKE_CURL);
  chmodSync(join(binDir, "docker"), 0o755);
  chmodSync(join(binDir, "curl"), 0o755);
  return { deployDir, binDir };
}

const readJsonLines = (path) => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const readLines = (path) => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : []);
const baseEnv = (deployment) => ({
  PATH: `${deployment.binDir}:${process.env.PATH}`,
  HOME: process.env.HOME ?? tmpdir(),
  FAKE_DOCKER_LOG: join(deployment.binDir, "docker.jsonl"),
  FAKE_CURL_LOG: join(deployment.binDir, "curl.log"),
});

function run(deployment, args, { env = {} } = {}) {
  const result = failOnProcessDeadline(
    spawnSync("bash", [join(deployment.deployDir, "scripts", "backup.sh"), ...args], {
      cwd: deployment.deployDir,
      encoding: "utf8",
      env: { ...baseEnv(deployment), ...env },
      ...processGuard(),
    }),
    { label: `backup.sh ${args.join(" ")}` },
  );
  return { ...result, calls: readJsonLines(join(deployment.binDir, "docker.jsonl")), probes: readLines(join(deployment.binDir, "curl.log")) };
}

/** backup.sh with an engine that blocks; SIGTERM to its process group once the engine runs (as backup-restore-shell's helper). */
async function runSignalledMidEngine(deployment, { env = {} } = {}) {
  const ready = join(deployment.binDir, "engine-ready");
  const child = spawn("bash", [join(deployment.deployDir, "scripts", "backup.sh")], {
    cwd: deployment.deployDir,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...baseEnv(deployment), FAKE_ENGINE_HANG_READY: ready, ...env },
  });
  let stderr = "";
  child.stdout.on("data", () => {});
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const ended = new Promise((resolve) => child.on("close", (status, signal) => resolve({ status, signal })));
  const killGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // already gone
    }
  };
  try {
    // The test's own limit ends this wait (test-wait.mjs, #2039).
    await until("the fake engine to start", () => existsSync(ready), { unless: ended.then((outcome) => `backup.sh ended first (${JSON.stringify(outcome)}); stderr: ${stderr}`) });
    killGroup("SIGTERM");
    const watchdog = processWatchdog({ label: "backup.sh", kill: () => killGroup("SIGKILL"), idleMs: PROCESS_DEADLINE_MS / 2, ceilingMs: PROCESS_DEADLINE_MS / 2 });
    const outcome = await ended;
    watchdog.stop();
    if (watchdog.reason) throw new Error(`backup.sh: still running ${PROCESS_DEADLINE_MS / 2}ms after SIGTERM; stderr: ${stderr}`);
    return { ...outcome, stderr, calls: readJsonLines(join(deployment.binDir, "docker.jsonl")), probes: readLines(join(deployment.binDir, "curl.log")) };
  } finally {
    killGroup("SIGKILL");
  }
}

/** The compose verbs in call order (the mail-status `exec` left out), as backup-restore-shell reads them. */
function verbs(calls) {
  return calls
    .filter((call) => call[0] === "compose" && call.includes("--env-file"))
    .map((call) => {
      let index = 1;
      while (call[index] === "--project-name" || call[index] === "--env-file") index += 2;
      return call[index];
    })
    .filter((verb) => verb !== "exec");
}
const STARTS = new Set(["start", "up", "restart"]);
const starts = (calls) => verbs(calls).filter((verb) => STARTS.has(verb));

/** A backups folder that cannot be made private: chmod fails after the stop (as backup-restore-shell does). */
function failingChmod(deployment) {
  writeFileSync(join(deployment.binDir, "chmod"), "#!/usr/bin/env bash\nexit 1\n");
  chmodSync(join(deployment.binDir, "chmod"), 0o755);
  return { ORBIT_BACKUP_DIR: scratchDir("orbit-backups-keep-") };
}

describe("backup.sh with ORBIT_BACKUP_KEEP_STOPPED=1: orbit-app is not started again (#2028 B)", () => {
  it("on success: stop, run, no start, no health probe, exit 0", () => {
    const result = run(makeDeployment(), [], { env: KEEP });
    expect(result.status, result.stderr).toBe(0);
    expect(verbs(result.calls)).toEqual(["stop", "run"]);
    expect(starts(result.calls)).toEqual([]);
    expect(result.probes).toEqual([]);
  });

  it("on failure of the engine run: no start, the failure passed through", () => {
    const result = run(makeDeployment(), [], { env: { ...KEEP, FAKE_ENGINE_STATUS: "1" } });
    expect(result.status).toBe(1);
    expect(verbs(result.calls)).toEqual(["stop", "run"]);
    expect(result.probes).toEqual([]);
  });

  it("on its own failure after the stop (the backups folder cannot be made private): no start", () => {
    const deployment = makeDeployment();
    const result = run(deployment, [], { env: { ...KEEP, ...failingChmod(deployment) } });
    expect(result.status).toBe(1);
    expect(verbs(result.calls)).toEqual(["stop"]);
    expect(result.probes).toEqual([]);
  });

  it("on SIGTERM while the engine runs: the exit trap does not start it", async () => {
    const result = await runSignalledMidEngine(makeDeployment(), { env: KEEP });
    expect(verbs(result.calls)).toEqual(["stop", "run"]);
    expect(result.probes).toEqual([]);
  });
});

describe("backup.sh without ORBIT_BACKUP_KEEP_STOPPED: as today (#2028 B, pinned)", () => {
  it("on success: stop, run, start", () => {
    const result = run(makeDeployment(), []);
    expect(result.status, result.stderr).toBe(0);
    expect(verbs(result.calls)).toEqual(["stop", "run", "start"]);
  });

  it("on failure of the engine run: stop, run, start", () => {
    const result = run(makeDeployment(), [], { env: { FAKE_ENGINE_STATUS: "1" } });
    expect(result.status).toBe(1);
    expect(verbs(result.calls)).toEqual(["stop", "run", "start"]);
  });

  it("on its own failure after the stop: stop, start", () => {
    const deployment = makeDeployment();
    const result = run(deployment, [], { env: failingChmod(deployment) });
    expect(result.status).toBe(1);
    expect(verbs(result.calls)).toEqual(["stop", "start"]);
  });

  it("on SIGTERM while the engine runs: stop, run, start", async () => {
    const result = await runSignalledMidEngine(makeDeployment());
    expect(verbs(result.calls)).toEqual(["stop", "run", "start"]);
  });
});
