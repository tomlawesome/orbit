// #2034 break attempt: a stop that arrives while the restore question waits,
// followed by a typed `yes`, must still be a no. The question's own temporary
// INT/TERM/HUP traps only note the signal; the typed answer must not win over
// a stop that came first. Safe behaviour: restore.sh never runs, nothing is put
// back or stopped, the record stays `started`, the run ends non-zero.

import { spawn } from "node:child_process";
import { readFileSync, readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, processWatchdog } from "./process-budget.mjs";
import { baseEnvironment, installScript, makeFakeBin, readOptional, scratchDir, treeSnapshot } from "./install-test-support.mjs";
import { NEW_BUILD_STOPPED, NEW_IMAGE, callLines, composeRest, envImage, isUpdateUp, recordWrites, restoreRuns, updateEnv } from "./install-update-1987-fixture.mjs";
import { buildInterruptedTemplate, readRecord, restoreCalls, stoppedFolder, writeRecord } from "./install-update-1988-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

beforeAll(buildInterruptedTemplate);

const QUESTION = "[yes/N]: ";
const CHANGING = /^(up|start|stop|restart|kill|rm|down|create|pull)\b/u;
const DROPPED = /^(stop|rm -f) (orbit-tika|orbit-ollama)$/u;

function findInstaller(stateDir) {
  const found = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/u.test(name)) continue;
    try {
      const cmd = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0");
      if (!cmd[0].endsWith("bash") || cmd[1] !== installScript) continue;
      if (!readFileSync(`/proc/${name}/environ`, "utf8").split("\0").includes(`FAKE_STATE_DIR=${stateDir}`)) continue;
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      found.push({ pid: Number(name), ppid: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) });
    } catch {
      // gone
    }
  }
  const pids = new Set(found.map(({ pid }) => pid));
  return found.find(({ ppid }) => !pids.has(ppid))?.pid;
}

/** The resumed update on a pty: when the question appears, signal the installer, then type `yes`. */
function runSignalThenYes(folder, signal) {
  const stateDir = scratchDir("state-2034b");
  const logDir = scratchDir("log-2034b");
  const mvLog = join(scratchDir("mvlog-2034b"), "mv.jsonl");
  const environment = { ...baseEnvironment(makeFakeBin(), logDir), ...updateEnv({ TZ: "UTC", FAKE_STATE_DIR: stateDir, FAKE_MV_LOG: mvLog, ...NEW_BUILD_STOPPED }) };
  return new Promise((resolve, reject) => {
    const child = spawn("script", ["-qeE", "never", "-c", `bash ${installScript} --plain --update`, "/dev/null"], { cwd: folder.dir, env: environment });
    let stdout = "";
    let signalled = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (signalled || !stdout.includes(QUESTION)) return;
      signalled = true;
      const pid = findInstaller(stateDir);
      if (pid !== undefined) process.kill(pid, signal);
      /* no wait between the two: kill() has made the signal pending on the installer before the yes is written, and
         its trap only records the signal; the answer is judged after the read returns, so the signal always counts */
      child.stdin.write("yes\r");
    });
    const watchdog = processWatchdog({ label: "a signalled restore question", kill: () => child.kill("SIGKILL"), idleMs: 150_000, ceilingMs: 150_000 });
    child.on("error", reject);
    child.on("close", (status) => {
      watchdog.stop();
      if (watchdog.reason) return reject(watchdog.error({ stdout }));
      resolve({ status, signalled, stdout, stderr: "", logDir, calls: readOptional(join(logDir, "calls.log")), mvLog });
    });
  });
}

describe("a stop while the restore question waits, then a typed yes (#2034)", () => {
  it.each(["SIGTERM", "SIGINT", "SIGHUP"])("%s then `yes`: still a no, nothing restored or changed", async (signal) => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "started" });
    const taken = Date.UTC(2026, 10, 27, 10, 15, 0) / 1000;
    utimesSync(folder.backup, taken, taken);
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await runSignalThenYes(folder, signal);
    const text = `${result.stdout}`.replaceAll("\r", "");
    expect(result.signalled, text).toBe(true);
    expect(result.status, text).not.toBe(0);
    expect(restoreRuns(result), `restore.sh ran:\n${text}`).toEqual([]);
    expect(restoreCalls(result)).toEqual([]);
    const calls = callLines(result);
    const upAt = calls.findLastIndex(isUpdateUp);
    expect(calls.slice(upAt + 1).filter((line) => line.startsWith("docker compose ") && CHANGING.test(composeRest(line)) && !DROPPED.test(composeRest(line)))).toEqual([]);
    expect(recordWrites(result.mvLog).some((fields) => fields.state === "rolling-back")).toBe(false);
    expect(text).not.toContain("phase=rollback");
    expect(envImage(folder.dir)).toBe(NEW_IMAGE);
    expect(treeSnapshot(folder.filesDir)).toEqual(filesBefore);
    expect(readFileSync(folder.backup).equals(backupBytes)).toBe(true);
    expect(readRecord(folder).state).toBe("started");
  });
});
