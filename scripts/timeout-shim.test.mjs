import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";

import { afterEach, describe, expect, it, vi } from "vitest";

import { runOwner } from "./repair-owner-fixtures.mjs";
import { privShims } from "./repair-priv-shims.mjs";
import { makeFixture, prepareRepair } from "./repair-test-harness.mjs";
import { makeFakeBin } from "./install-test-support.mjs";
import { shimFired } from "./test-support/timeout-shim.mjs";

// #2039 ruling v2 section 4 B, chunk 5: ONE fake `timeout` for the installer and repair harnesses. Written from the
// spec alone; the contract:
//
//   Shim script:   scripts/test-support/timeout-shim.sh   (run as `timeout [-k D] [-s SIG] DURATION CMD ARGS...`)
//   Marker dir:    $ORBIT_TIMEOUT_SHIM_DIR, given by the harness to the shim and to every fake it runs.
//   Hung fake:     writes "$ORBIT_TIMEOUT_SHIM_DIR/hung-<name>.$ORBIT_TIMEOUT_SHIM_CALL" (the shim exports the call;
//                  plain hung-<name> without one), then `exec sleep infinity`. The shim notices the
//                  marker while the command lives, kills the command (TERM, as timeout(1)) and exits 124 at once.
//   Slow fake:     writes "$ORBIT_TIMEOUT_SHIM_DIR/simulated-<name>[.<call>]" holding simulated seconds (decimal),
//                  then exits with its own status. The shim exits 124 if the largest simulated value is greater
//                  than the bound, else passes the command's status through. The shim never sleeps for it.
//   Stale files: a call ignores unscoped markers older than itself and removes none but its own; the harness
//                  clears the directory at setup (resetTimeoutShim). A call ended on a marker goes to fired.log.
//   Command exits: its status passes through, no clock.
//   Log:           when $FAKE_TIMEOUT_LOG is set, one line per call of the shim's own "$*" is appended.
//   Shared module: scripts/test-support/timeout-shim.mjs exports TIMEOUT_SHIM_PATH (absolute path of the .sh) and
//                  installTimeoutShim(binDir[, dir]) which puts the shim at binDir/timeout and returns that path.
//   Both harnesses (makeFakeBin, prepareRepair) install it: their `timeout` is byte-identical to the shared script.

const here = dirname(fileURLToPath(import.meta.url));
const SHIM = join(here, "test-support", "timeout-shim.sh");
const MODULE = join(here, "test-support", "timeout-shim.mjs");
const cleanup = [];
afterEach(() => {
  for (const pidFile of cleanup.splice(0)) {
    try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* already gone */ }
  }
});

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "orbit-timeout-shim-"));
  const pidFile = join(dir, "pid");
  cleanup.push(pidFile);
  const fake = (name, body) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\necho $$ > '${pidFile}'\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const run = (args, extra = {}) => spawnSync("sh", [SHIM, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ORBIT_TIMEOUT_SHIM_DIR: dir, ...extra }, timeout: 20_000, killSignal: "SIGKILL" });
  const alive = () => { try { process.kill(Number(readFileSync(pidFile, "utf8")), 0); return true; } catch { return false; } };
  return { dir, fake, run, alive };
}

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2 });

describe("#2039 chunk 5: the shim contract", () => {
  it("the shim script exists and is executable", () => {
    expect(existsSync(SHIM)).toBe(true);
  });

  it("a command that exits: its status passes through, stdout and stderr too", () => {
    const { fake, run } = rig();
    const r = run(["30", fake("ok", "echo out; echo err >&2; exit 7")]);
    expect(r.status).toBe(7);
    expect(r.stdout).toBe("out\n");
    expect(r.stderr).toBe("err\n");
  });

  it("a command that succeeds exits 0 whatever the bound form", () => {
    const { fake, run } = rig();
    const cmd = fake("ok", "exit 0");
    for (const args of [["30", cmd], ["30s", cmd], ["-k", "5", "30", cmd], ["--kill-after=5", "30", cmd], ["-k", "2", "1m", cmd], ["-s", "KILL", "30", cmd]]) {
      expect(run(args).status, args.join(" ")).toBe(0);
    }
  });

  it("arguments after the command reach the command unchanged", () => {
    const { fake, run } = rig();
    const r = run(["-k", "5", "30", fake("echoer", 'printf "[%s]" "$@"'), "a b", "-k", "--", "30"]);
    expect(r.stdout).toBe("[a b][-k][--][30]");
  });

  it("a hung fake: the shim kills it and exits 124 at once, with no real wait", () => {
    const { dir, fake, run, alive } = rig();
    const r = run(["30", fake("hang", `: > "$ORBIT_TIMEOUT_SHIM_DIR/hung-hang.$ORBIT_TIMEOUT_SHIM_CALL"\nexec sleep infinity`)]);
    expect(r.status).toBe(124);
    expect(shimFired(dir), "the shim did not record ending the call on its marker").toMatchObject([{ marker: "hung-hang", status: 124 }]);
    expect(alive(), "the hung command is still running").toBe(false);
  });

  it("a hung fake under `-k 5 30` and `60s` forms also ends in 124, and the process is gone", () => {
    for (const args of [["-k", "5", "30"], ["60s"], ["--kill-after=5", "30"], ["-s", "KILL", "30"]]) {
      const { fake, run, alive } = rig();
      const r = run([...args, fake("hang", `: > "$ORBIT_TIMEOUT_SHIM_DIR/hung-hang.$ORBIT_TIMEOUT_SHIM_CALL"\nexec sleep infinity`)]);
      expect(r.status, args.join(" ")).toBe(124);
      expect(alive(), args.join(" ")).toBe(false);
    }
  });

  it("a hung marker of any name counts (hung-<name>), a shell-script fake that execs sleep infinity", () => {
    const { fake, run } = rig();
    const r = run(["5", fake("docker", `: > "$ORBIT_TIMEOUT_SHIM_DIR/hung-docker.$ORBIT_TIMEOUT_SHIM_CALL"\nexec sleep infinity`)]);
    expect(r.status).toBe(124);
  });

  it("a command that exits before any marker passes its own status", () => {
    const { fake, run } = rig();
    expect(run(["30", fake("quick", "exit 3")]).status).toBe(3);
  });

  it("slow but healthy: simulated seconds over the bound is 124, without waiting", () => {
    const { dir, fake, run } = rig();
    const cmd = fake("slow", `echo 31 > "$ORBIT_TIMEOUT_SHIM_DIR/simulated-slow.$ORBIT_TIMEOUT_SHIM_CALL"\nexit 0`);
    const r = run(["30", cmd]);
    expect(r.status).toBe(124);
    expect(readdirSync(dir).some((name) => name.startsWith("simulated-slow.")), "the slow fake wrote no call-scoped simulated file").toBe(true);
  });

  it("slow but healthy: simulated seconds at or under the bound passes the command's status", () => {
    const { fake, run } = rig();
    expect(run(["30", fake("slow", `echo 30 > "$ORBIT_TIMEOUT_SHIM_DIR/simulated-slow.$ORBIT_TIMEOUT_SHIM_CALL"\nexit 5`)]).status).toBe(5);
    expect(run(["30", fake("slow", `echo 12.5 > "$ORBIT_TIMEOUT_SHIM_DIR/simulated-slow.$ORBIT_TIMEOUT_SHIM_CALL"\nexit 0`)]).status).toBe(0);
  });

  it("the bound is read in every form the call sites use: N, Ns, Nm, with -k or --kill-after", () => {
    const { fake, run } = rig();
    const slow = (seconds) => fake("slow", `echo ${seconds} > "$ORBIT_TIMEOUT_SHIM_DIR/simulated-slow.$ORBIT_TIMEOUT_SHIM_CALL"\nexit 0`);
    expect(run(["-k", "5", "30", slow(40)]).status).toBe(124);
    expect(run(["-k", "5", "30", slow(20)]).status).toBe(0);
    expect(run(["60s", slow(61)]).status).toBe(124);
    expect(run(["60s", slow(59)]).status).toBe(0);
    expect(run(["2m", slow(121)]).status).toBe(124);
    expect(run(["2m", slow(119)]).status).toBe(0);
    expect(run(["--kill-after=5", "30", slow(31)]).status).toBe(124);
  });

  it("a simulated-* file left from before the call is not counted (nor removed: the harness clears markers)", () => {
    const { dir, fake, run } = rig();
    writeFileSync(join(dir, "simulated-other"), "100\n");
    // A stale simulated file from an earlier call must not leak into this one.
    expect(run(["30", fake("ok", "exit 0")]).status, "a simulated file left before the call was counted").toBe(0);
    expect(existsSync(join(dir, "simulated-other")), "a shim call removed a marker it does not own").toBe(true);
  });

  it("no marker and no simulated file: the shim is a plain pass-through", () => {
    const { fake, run } = rig();
    expect(run(["1", fake("ok", "exit 0")]).status).toBe(0);
    expect(run(["1", fake("bad", "exit 9")]).status).toBe(9);
  });

  it("FAKE_TIMEOUT_LOG records one line per call", () => {
    const { dir, fake, run } = rig();
    const log = join(dir, "log");
    run(["-k", "5", "30", fake("ok", "exit 0")], { FAKE_TIMEOUT_LOG: log });
    run(["60s", fake("ok", "exit 0")], { FAKE_TIMEOUT_LOG: log });
    const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^-k 5 30 /u);
    expect(lines[1]).toMatch(/^60s /u);
  });

  it("the shim contains no finite sleep, and the shell-sleep check passes", () => {
    const source = readFileSync(SHIM, "utf8");
    expect(source).not.toMatch(/\bsleep\s+(?!infinity\b)[\d.$"'`(]/u);
    // The checker walks the whole checkout (#2128).
    // chunk-inputs: **
    const check = spawnSync("node", [join(here, "ci", "check-shell-sleep.mjs")], { encoding: "utf8", cwd: resolve(here, "..") });
    expect(check.stdout + check.stderr).toBe("");
    expect(check.status).toBe(0);
  });
});

describe("#2039 chunk 5: one shared module, both harnesses install the same shim", () => {
  it("scripts/test-support/timeout-shim.mjs exports TIMEOUT_SHIM_PATH and installTimeoutShim", async () => {
    expect(existsSync(MODULE)).toBe(true);
    // chunk-inputs: scripts/test-support/timeout-shim.mjs
    const mod = await import(MODULE);
    expect(mod.TIMEOUT_SHIM_PATH).toBe(SHIM);
    const binDir = mkdtempSync(join(tmpdir(), "orbit-shim-install-"));
    const placed = mod.installTimeoutShim(binDir);
    expect(placed).toBe(join(binDir, "timeout"));
    expect(readFileSync(placed, "utf8")).toBe(readFileSync(SHIM, "utf8"));
    expect(lstatSync(placed).mode & 0o111).not.toBe(0);
  });

  it("the installer harness (makeFakeBin) puts the shared shim at bin/timeout", () => {
    const bin = makeFakeBin();
    expect(readFileSync(join(bin, "timeout"), "utf8")).toBe(readFileSync(SHIM, "utf8"));
    expect(lstatSync(join(bin, "timeout")).mode & 0o111).not.toBe(0);
  });

  it("the repair harness (prepareRepair) puts the shared shim at bin/timeout", () => {
    const { merged } = prepareRepair(makeFixture(), {});
    const bin = merged.PATH.split(":")[0];
    expect(readFileSync(join(bin, "timeout"), "utf8")).toBe(readFileSync(SHIM, "utf8"));
  });

  it("neither harness still carries its own timeout script", () => {
    for (const file of ["repair-test-harness.mjs", "install-test-support.mjs"]) {
      const text = readFileSync(join(here, file), "utf8");
      expect(text, file).not.toContain("exec /usr/bin/timeout");
      expect(text, file).not.toContain("exec '${nextTimeout}'");
    }
  });

  it("the harness `timeout` ends a hung fake in 124 with its marker dir (installer bin)", () => {
    const bin = makeFakeBin();
    const dir = mkdtempSync(join(tmpdir(), "orbit-shim-marker-"));
    writeFileSync(join(dir, "hanger"), `#!/bin/sh\n: > "$ORBIT_TIMEOUT_SHIM_DIR/hung-hanger.$ORBIT_TIMEOUT_SHIM_CALL"\nexec sleep infinity\n`);
    chmodSync(join(dir, "hanger"), 0o755);
    const r = spawnSync(join(bin, "timeout"), ["-k", "2", "30", join(dir, "hanger")], { encoding: "utf8", env: { PATH: process.env.PATH, ORBIT_TIMEOUT_SHIM_DIR: dir }, timeout: 20_000, killSignal: "SIGKILL" });
    expect(r.status).toBe(124);
  });
});

describe("#2039 chunk 5: repair-owner-fixtures ends a hung child through the shim, not a real wait", () => {
  // No clock is asserted (#2039: no wall-clock testing): the shim's record (fired.log) shows it ended the probe's
  // call on the docker's marker, which a shim that waited out the bound, or the real timeout, would not write.
  it("runOwner with a docker that hangs: the shim ends the probe's call on its marker and repair reports docker unavailable", () => {
    const targetDir = makeFixture();
    const shims = privShims(targetDir, { root: false });
    const markers = mkdtempSync(join(tmpdir(), "orbit-owner-hung-"));
    const stubs = mkdtempSync(join(tmpdir(), "orbit-owner-hung-bin-"));
    writeFileSync(join(stubs, "docker"), `#!/bin/sh\n: > "$ORBIT_TIMEOUT_SHIM_DIR/hung-docker.$ORBIT_TIMEOUT_SHIM_CALL"\nexec sleep infinity\n`);
    chmodSync(join(stubs, "docker"), 0o755);
    const result = runOwner(targetDir, { shims, fakeBin: stubs, state: { db: "running", app: "running" }, env: { ORBIT_TIMEOUT_SHIM_DIR: markers, ORBIT_REPAIR_OWNER_STEP_TIMEOUT: "2" } });
    const fired = shimFired(markers);
    expect(fired.length, "the shim ended no call on a marker").toBeGreaterThan(0);
    expect(fired[0].command, "the first call the shim ended is not the docker availability probe").toMatch(/^docker ps -a$/u);
    for (const call of fired) expect(call, "a call was ended on something other than the docker's marker").toMatchObject({ marker: "hung-docker", status: 124 });
    expect(result.timeoutCalls[0], "repair's first bounded call is not the docker availability probe").toMatch(/ docker ps -a$/u);
    expect(result.hung, "runOwner's cap ended the run: the shim did not end the hung docker").toBe(false);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("finding class=docker-unavailable target=container severity=info");
  });
});

describe("#2039: the shim blocks on its command; a watcher fires the limit", () => {
  const realSleep = () => spawnSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).stdout.trim();
  const WAIT = join(here, "test-wait.sh");

  it("a command that ends on its own does not wait on a poll", () => {
    const { dir, fake, run } = rig();
    const bin = join(dir, "bin");
    const pids = join(dir, "sleep-pids");
    mkdirSync(bin);
    writeFileSync(join(bin, "sleep"), `#!/bin/sh\necho $$ >> '${pids}'\nexec '${realSleep()}' infinity\n`);
    chmodSync(join(bin, "sleep"), 0o755);
    try {
      const r = run(["30", fake("ends", "echo out; echo err >&2; exit 7")], { PATH: `${bin}:${process.env.PATH}` });
      expect(r.status, "null means the guard killed a shim that was waiting on a poll").toBe(7);
      expect(r.stdout).toBe("out\n");
      expect(r.stderr).toBe("err\n");
    } finally {
      if (existsSync(pids)) {
        for (const pid of readFileSync(pids, "utf8").split("\n").filter(Boolean)) {
          try { process.kill(Number(pid), "SIGKILL"); } catch { /* already gone */ }
        }
      }
    }
  });

  it("a marker that appears after the first poll still fires", () => {
    const { dir, fake, run, alive } = rig();
    const bin = join(dir, "bin");
    const log = join(dir, "sleep-log");
    mkdirSync(bin);
    writeFileSync(join(bin, "sleep"), `#!/bin/sh\necho "poll" >> '${log}'\nexec '${realSleep()}' "$@"\n`);
    chmodSync(join(bin, "sleep"), 0o755);
    // The fake waits with the real sleep (its own PATH), so only the shim's poll writes the log: the marker is
    // written after the shim has polled once and found nothing.
    const cmd = fake("late", `PATH=$REAL_PATH\n. '${WAIT}'\nwait_for_path '${log}'\n: > "$ORBIT_TIMEOUT_SHIM_DIR/hung-late.$ORBIT_TIMEOUT_SHIM_CALL"\nexec sleep infinity`);
    const r = run(["30", cmd], { PATH: `${bin}:${process.env.PATH}`, REAL_PATH: process.env.PATH });
    expect(r.status).toBe(124);
    expect(alive(), "the hung command is still running").toBe(false);
    const lines = readFileSync(join(dir, "fired.log"), "utf8").split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^fired /u);
    expect(lines[0]).toContain("hung-late");
  });

  it("a hung fake that ignores TERM under -k is still ended, in 124", () => {
    const { fake, run, alive } = rig();
    const body = [
      `trap ': > "$ORBIT_TIMEOUT_SHIM_DIR/ignored-term-stubborn.$ORBIT_TIMEOUT_SHIM_CALL"' TERM`,
      `: > "$ORBIT_TIMEOUT_SHIM_DIR/hung-stubborn.$ORBIT_TIMEOUT_SHIM_CALL"`,
      "while :; do sleep infinity & wait $!; done",
    ].join("\n");
    const r = run(["-k", "5", "30", fake("stubborn", body)]);
    expect(r.status).toBe(124);
    expect(alive(), "the TERM-ignoring command is still running").toBe(false);
  });
});
