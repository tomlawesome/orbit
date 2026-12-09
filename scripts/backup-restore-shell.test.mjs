import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_DEADLINE_MS, PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard, processWatchdog } from "./process-budget.mjs";
import { until } from "./test-wait.mjs";
import { installTimeoutShim, shimFired } from "./test-support/timeout-shim.mjs";

// scripts/backup.sh, restore.sh, export-recovery-bundle.sh and
// import-recovery-bundle.sh after #1211: thin shells that stop and start
// orbit-app and run `orbit backup|restore|export-recovery-bundle|
// import-recovery-bundle` as one `docker compose run --rm --no-deps` one-off
// on the orbit-app service (build notes E3-E5). A fake `docker` (and `curl`)
// on PATH records every call and plays the engine's part as configured, so
// these tests prove the docker invocation and the shell's one rule: stop,
// run the engine, then start the app and wait for health, unless the
// engine left an unfinished-restore journal behind (Orbit stays stopped for
// `restore.sh --recover`) or another backup/restore holds the lock (that run
// owns the app). restore.sh <bundle> and import-recovery-bundle.sh first
// validate the bundle with an engine `--preflight` run while Orbit is still
// up, and stop it only once that passed (#1211 amendment E3a). No test
// reaches a real daemon.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = ["backup.sh", "restore.sh", "export-recovery-bundle.sh", "import-recovery-bundle.sh"];
const ENGINE_LOCKED_EXIT = 75;

const scratchDirs = [];
afterEach(() => {
  while (scratchDirs.length > 0) rmSync(scratchDirs.pop(), { recursive: true, force: true });
});
function scratchDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

// The fake docker. `compose ... run` stands in for the engine: it prints
// FAKE_ENGINE_STDOUT, creates FAKE_ENGINE_JOURNAL (an unfinished restore)
// when set, and exits FAKE_ENGINE_STATUS. A `--preflight` run does none of
// that: it exits FAKE_PREFLIGHT_STATUS (default 0), as the engine's
// preflight leaves no journal and prints nothing on success; it writes
// FAKE_PREFLIGHT_STDERR, when set, to standard error first, as a refusal does. An
// `--owner-check` run with no --preflight (restore.sh --recover and --finish
// ask whose journal it is first, #2014) likewise only exits
// FAKE_OWNER_CHECK_STATUS (default 0): the engine's owner check changes nothing. Every run
// appends to FAKE_ENGINE_STDIN_KIND_LOG whether its standard input was
// /dev/null. FAKE_ENGINE_IMPORT_ROLLBACK, when set, is a path the full run
// creates: the previous key an interrupted import leaves beside the live
// document key (<secrets dir>/document-kek.import-rollback, #1316 O2-R1).
// FAKE_ENGINE_HANG_READY, when set, is a path the full run creates once its
// other effects are done (journal included) before it blocks until a signal
// kills it, so a test can signal the script while the engine is running
// (#1316 O2-R2). With FAKE_ENGINE_EXIT_AFTER_SIGNAL_MS also set it ignores
// TERM and HUP and keeps running that long after the first, then appends an
// ["engine-exited"] line to FAKE_DOCKER_LOG and exits; it writes
// FAKE_ENGINE_JOURNAL_AFTER_SIGNAL (a journal path) only at that point.
// FAKE_ENGINE_STDERR, when set, is written to standard error by the full run
// (not a --preflight run), as an engine refusal is (A-S2).
// FAKE_FINISH_STATUS, when set, is the exit status of a \`restore --finish\` run
// alone, which then does nothing else (#1316 R1-4).
// \`docker wait <name>\` and \`docker stop <name>\` are accepted and recorded
// (wait blocks until the engine-exited marker when the engine is slow).
const FAKE_DOCKER = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, writeFileSync } = require("node:fs");
const { dirname } = require("node:path");
const argv = process.argv.slice(2);
appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(argv) + "\\n");
if (argv[0] === "info") { process.stdout.write("[name=seccomp,profile=builtin name=cgroupns]\\n"); process.exit(0); }
if (argv[0] === "stop") process.exit(0);
if (argv[0] === "wait") {
  // \`docker wait <name>\`: with a slow engine (FAKE_ENGINE_EXIT_AFTER_SIGNAL_MS) it blocks until
  // the engine has logged its exit marker, as the real command blocks until the container ends.
  if (process.env.FAKE_ENGINE_EXIT_AFTER_SIGNAL_MS) {
    const { readFileSync } = require("node:fs");
    const until = Date.now() + 10000;
    const exited = () => readFileSync(process.env.FAKE_DOCKER_LOG, "utf8").includes('["engine-exited"]');
    const poll = () => { if (exited() || Date.now() > until) { process.stdout.write("0\\n"); process.exit(0); } setTimeout(poll, 25); };
    poll();
    return;
  }
  process.stdout.write("0\\n");
  process.exit(0);
}
if (argv[0] !== "compose") process.exit(1);
if (argv[1] === "version") process.exit(0);
let verbIndex = 1;
while (argv[verbIndex] === "--project-name" || argv[verbIndex] === "--env-file") verbIndex += 2;
const verb = argv[verbIndex];
if (verb === "stop") process.exit(Number(process.env.FAKE_STOP_STATUS || 0));
if (verb === "start") process.exit(Number(process.env.FAKE_START_STATUS || 0));
if (verb === "exec") {
  // The mail-sending-status question (#1848 O-S1): FAKE_MAIL_STATUS_HANG blocks it, FAKE_MAIL_STATUS_EXIT
  // is its exit status, FAKE_MAIL_STATUS_ANSWER its output (default: a "set up" answer, so a test that
  // does not care about mail never sees the not-set-up line).
  // On the timeout shim (#2039 ruling v2 4 B) the hang writes hung-mail-status for the shim's call, which ends it.
  if (process.env.FAKE_MAIL_STATUS_HANG) {
    if (process.env.ORBIT_TIMEOUT_SHIM_DIR) require("node:fs").writeFileSync(process.env.ORBIT_TIMEOUT_SHIM_DIR + "/hung-mail-status." + process.env.ORBIT_TIMEOUT_SHIM_CALL, "");
    setInterval(() => {}, 1000);
    return;
  }
  process.stdout.write(process.env.FAKE_MAIL_STATUS_ANSWER ?? "mail-sending source=ui imported-from-environment=false\\n");
  process.exit(Number(process.env.FAKE_MAIL_STATUS_EXIT || 0));
}
if (verb === "run") {
  if (process.env.FAKE_ENGINE_STDIN_KIND_LOG) {
    const { fstatSync, statSync } = require("node:fs");
    const stdin = fstatSync(0);
    const devNull = statSync("/dev/null");
    appendFileSync(process.env.FAKE_ENGINE_STDIN_KIND_LOG, (stdin.isCharacterDevice() && stdin.rdev === devNull.rdev ? "devnull" : "other") + "\\n");
  }
  if (argv.includes("--preflight")) {
    if (process.env.FAKE_PREFLIGHT_STDERR) process.stderr.write(process.env.FAKE_PREFLIGHT_STDERR);
    process.exit(Number(process.env.FAKE_PREFLIGHT_STATUS || 0));
  }
  if (argv.includes("--owner-check")) process.exit(Number(process.env.FAKE_OWNER_CHECK_STATUS || 0));
  if (argv.includes("--finish") && process.env.FAKE_FINISH_STATUS) process.exit(Number(process.env.FAKE_FINISH_STATUS));
  if (process.env.FAKE_ENGINE_STDIN_LOG) {
    let input = "";
    try { input = require("node:fs").readFileSync(0, "utf8"); } catch {}
    writeFileSync(process.env.FAKE_ENGINE_STDIN_LOG, input);
  }
  if (process.env.FAKE_ENGINE_JOURNAL) {
    mkdirSync(dirname(process.env.FAKE_ENGINE_JOURNAL), { recursive: true });
    writeFileSync(process.env.FAKE_ENGINE_JOURNAL, "state=checkpointed\\n");
  }
  if (process.env.FAKE_ENGINE_IMPORT_ROLLBACK) {
    mkdirSync(dirname(process.env.FAKE_ENGINE_IMPORT_ROLLBACK), { recursive: true });
    writeFileSync(process.env.FAKE_ENGINE_IMPORT_ROLLBACK, "b".repeat(64) + "\\n");
  }
  if (process.env.FAKE_ENGINE_STDOUT) process.stdout.write(process.env.FAKE_ENGINE_STDOUT);
  if (process.env.FAKE_ENGINE_STDERR) process.stderr.write(process.env.FAKE_ENGINE_STDERR);
  if (process.env.FAKE_ENGINE_HANG_READY) {
    if (process.env.FAKE_ENGINE_EXIT_AFTER_SIGNAL_MS) {
      // A slow engine: it survives TERM and HUP (as \`trap '' TERM HUP\` would), keeps working
      // for FAKE_ENGINE_EXIT_AFTER_SIGNAL_MS after the first one, writes the journal then when
      // FAKE_ENGINE_JOURNAL_AFTER_SIGNAL is set, logs an engine-exited marker and ends.
      let signalled = false;
      const onSignal = () => {
        if (signalled) return;
        signalled = true;
        setTimeout(() => {
          if (process.env.FAKE_ENGINE_JOURNAL_AFTER_SIGNAL) {
            mkdirSync(dirname(process.env.FAKE_ENGINE_JOURNAL_AFTER_SIGNAL), { recursive: true });
            writeFileSync(process.env.FAKE_ENGINE_JOURNAL_AFTER_SIGNAL, "state=checkpointed\\n");
          }
          appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(["engine-exited"]) + "\\n");
          process.exit(Number(process.env.FAKE_ENGINE_STATUS || 0));
        }, Number(process.env.FAKE_ENGINE_EXIT_AFTER_SIGNAL_MS));
      };
      process.on("SIGTERM", onSignal);
      process.on("SIGHUP", onSignal);
    }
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
exit "\${FAKE_CURL_STATUS:-0}"
`;

function makeDeployment({ envFile = "ORBIT_IMAGE=orbit-local:abcdef123456\n", key = true } = {}) {
  const deployDir = scratchDir("orbit-backup-shell-");
  mkdirSync(join(deployDir, "scripts"));
  for (const script of SCRIPTS) writeFileSync(join(deployDir, "scripts", script), readFileSync(join(scriptsDir, script)));
  writeFileSync(join(deployDir, ".env-orbit"), envFile, { mode: 0o600 });
  mkdirSync(join(deployDir, ".orbit-secrets"), { mode: 0o700 });
  if (key) writeFileSync(join(deployDir, ".orbit-secrets", "document-kek"), `${"a".repeat(64)}\n`, { mode: 0o600 });
  const binDir = join(deployDir, "fakebin");
  mkdirSync(binDir);
  writeFileSync(join(binDir, "docker"), FAKE_DOCKER);
  writeFileSync(join(binDir, "curl"), FAKE_CURL);
  chmodSync(join(binDir, "docker"), 0o755);
  chmodSync(join(binDir, "curl"), 0o755);
  return { deployDir, binDir, journal: join(deployDir, "backups", ".orbit-restore", "restore.journal") };
}

// restore.sh --yes refuses unless ORBIT_NONINTERACTIVE_RESTORE=true is set too (#1316).
const UNATTENDED = { ORBIT_NONINTERACTIVE_RESTORE: "true" };
function yesEnv(args) {
  return args.includes("--yes") ? UNATTENDED : {};
}

function run(deployment, script, args, { env = {}, input = "" } = {}) {
  const dockerLog = join(deployment.binDir, "docker.jsonl");
  const curlLog = join(deployment.binDir, "curl.log");
  rmSync(dockerLog, { force: true });
  rmSync(curlLog, { force: true });
  const result = failOnProcessDeadline(
    spawnSync("bash", [join(deployment.deployDir, "scripts", script), ...args], {
      cwd: deployment.deployDir,
      input,
      encoding: "utf8",
      env: {
        PATH: `${deployment.binDir}:${process.env.PATH}`,
        HOME: process.env.HOME ?? tmpdir(),
        FAKE_DOCKER_LOG: dockerLog,
        FAKE_CURL_LOG: curlLog,
        ...env,
      },
      ...processGuard(),
    }),
    { label: `${script} ${args.join(" ")}` },
  );
  const calls = existsSync(dockerLog) ? readFileSync(dockerLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const probes = existsSync(curlLog) ? readFileSync(curlLog, "utf8").trim().split("\n").filter(Boolean) : [];
  return { ...result, calls, probes };
}

/**
 * Runs a script whose fake engine blocks (FAKE_ENGINE_HANG_READY), waits until
 * the engine says it is running, sends SIGTERM to the script's whole process
 * group (what a terminal hang-up or a service manager's stop does), and
 * resolves once the script has ended, with the docker calls recorded.
 */
async function runSignalledMidEngine(deployment, script, args, { env = {} } = {}) {
  const dockerLog = join(deployment.binDir, "docker.jsonl");
  const ready = join(deployment.binDir, "engine-ready");
  rmSync(dockerLog, { force: true });
  rmSync(ready, { force: true });
  const child = spawn("bash", [join(deployment.deployDir, "scripts", script), ...args], {
    cwd: deployment.deployDir,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: `${deployment.binDir}:${process.env.PATH}`,
      HOME: process.env.HOME ?? tmpdir(),
      FAKE_DOCKER_LOG: dockerLog,
      FAKE_CURL_LOG: join(deployment.binDir, "curl.log"),
      FAKE_ENGINE_HANG_READY: ready,
      ...env,
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const ended = new Promise((resolve) => child.on("close", (status, signal) => resolve({ status, signal })));
  const killGroup = (signal) => { try { process.kill(-child.pid, signal); } catch { /* already gone */ } };
  try {
    await until(`${script}: the fake engine to start`, () => existsSync(ready), { unless: ended });
    killGroup("SIGTERM");
    // Today's limit (PROCESS_DEADLINE_MS / 2) as both deadlines, so none is lowered.
    const watchdog = processWatchdog({ label: script, kill: () => killGroup("SIGKILL"), idleMs: PROCESS_DEADLINE_MS / 2, ceilingMs: PROCESS_DEADLINE_MS / 2 });
    const outcome = await ended;
    watchdog.stop();
    if (watchdog.reason) throw new Error(`${script}: still running ${PROCESS_DEADLINE_MS / 2}ms after SIGTERM`);
    const calls = existsSync(dockerLog) ? readFileSync(dockerLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    return { ...outcome, stdout, stderr, calls };
  } finally {
    killGroup("SIGKILL");
  }
}

/**
 * One `docker compose` call split into its global options (--project-name,
 * --env-file, in either order), its verb and the rest. The scripts name the
 * Compose project explicitly (#1345), so the verb's position is not fixed.
 */
function composeCall(call) {
  const options = {};
  let index = 1;
  while (call[index] === "--project-name" || call[index] === "--env-file") {
    options[call[index]] = call[index + 1];
    index += 2;
  }
  return { project: options["--project-name"], envFile: options["--env-file"], verb: call[index], rest: call.slice(index + 1) };
}

/** Every docker call that went through the script's compose() wrapper. */
function composeCalls(calls) {
  return calls.filter((call) => call[0] === "compose" && call.includes("--env-file")).map(composeCall);
}

/** The compose verbs in call order: "stop", "run", "start" (the mail-status "exec" is asked about in mailStatusCalls). */
function verbs(calls) {
  return composeCalls(calls).map((call) => call.verb).filter((verb) => verb !== "exec");
}

/** Every `compose run` in call order, parsed by parseRun. */
function engineRuns(calls) {
  return composeCalls(calls).filter((call) => call.verb === "run").map(parseRun);
}

/** The engine run that does the work: the last one (a restore or import first runs a --preflight). */
function engineRun(calls) {
  return engineRuns(calls).at(-1);
}

/** The pieces of a `compose run` argv these tests assert on. */
function parseRun(composed) {
  const call = composed.rest;
  const flags = call.slice(0, call.indexOf("--entrypoint"));
  const env = {};
  const volumes = [];
  for (let index = 0; index < flags.length; index += 1) {
    if (flags[index] === "-e") {
      const [name, ...value] = flags[++index].split("=");
      env[name] = value.join("=");
    } else if (flags[index] === "-v") volumes.push(flags[++index]);
  }
  const entrypointIndex = call.indexOf("--entrypoint");
  return {
    envFile: composed.envFile,
    project: composed.project,
    flags: flags.filter((flag) => flag.startsWith("-") && flag !== "-e" && flag !== "-v"),
    env,
    volumes,
    entrypoint: call[entrypointIndex + 1],
    service: call[entrypointIndex + 2],
    command: call.slice(entrypointIndex + 3),
  };
}

describe("the one-off each script becomes (E1/E5)", () => {
  it("backup.sh runs orbit backup as a compose one-off on orbit-app with the deployment at /orbit-deploy", () => {
    const deployment = makeDeployment();
    const result = run(deployment, "backup.sh", [], { env: { FAKE_ENGINE_STDOUT: "Orbit backup created: /srv/x.tar\n" } });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("Orbit backup created: /srv/x.tar\n");
    const engine = engineRun(result.calls);
    expect(engine.envFile).toBe(".env-orbit");
    expect(engine.flags).toEqual(["--rm", "--no-deps", "--name", "-i", "-T"]);
    const engineCall = result.calls.find((call) => call.includes("--name"));
    expect(engineCall[engineCall.indexOf("--name") + 1]).toMatch(/^orbit-backup-engine-\d+$/u);
    expect(engine.volumes).toEqual([`${deployment.deployDir}:/orbit-deploy:rw`]);
    expect(engine.env).toMatchObject({ ORBIT_HOST_UID: String(process.getuid()), ORBIT_HOST_GID: String(process.getgid()), ORBIT_HOST_DEPLOY_DIR: deployment.deployDir });
    expect(engine.entrypoint).toBe("node");
    expect(engine.service).toBe("orbit-app");
    expect(engine.command).toEqual(["/opt/orbit/cli/orbit.js", "backup", "--dir", "/orbit-deploy"]);
  });

  it.each([
    ["backup.sh", ["--verify"], ["backup", "--verify", "/orbit-input/bundle.tar"]],
    ["restore.sh", ["--yes"], ["restore", "--yes", "/orbit-input/bundle.tar"]],
    ["export-recovery-bundle.sh", [], ["export-recovery-bundle", "/orbit-input/bundle.tar"]],
    ["import-recovery-bundle.sh", [], ["import-recovery-bundle", "/orbit-input/bundle.tar"]],
  ])("%s mounts the bundle it is given read-only at /orbit-input/bundle.tar and says where it came from", (script, flags, command) => {
    const deployment = makeDeployment();
    const bundle = join(scratchDir("orbit-bundle-"), "some bundle.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, [...flags, bundle], { env: yesEnv(flags) });
    const engine = engineRun(result.calls);
    expect(engine.volumes).toContain(`${bundle}:/orbit-input/bundle.tar:ro`);
    expect(engine.env.ORBIT_HOST_INPUT_FILE).toBe(bundle);
    expect(engine.command).toEqual(["/opt/orbit/cli/orbit.js", ...command, "--dir", "/orbit-deploy"]);
  });

  it.each(SCRIPTS)("%s maps an outside ORBIT_BACKUP_DIR onto a mount and a flag", (script) => {
    const deployment = makeDeployment();
    const outside = scratchDir("orbit-outside-");
    const backups = join(outside, "backups");
    const bundle = join(outside, "bundle.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, script === "backup.sh" ? [] : [bundle], { env: { ORBIT_BACKUP_DIR: backups } });
    const engine = engineRun(result.calls);
    expect(engine.volumes).toContain(`${backups}:/orbit-backups:rw`);
    expect(engine.env).toMatchObject({ ORBIT_HOST_BACKUP_DIR: backups });
    expect(engine.command.slice(-4)).toEqual(["--dir", "/orbit-deploy", "--backup-dir", "/orbit-backups"]);
    // Created by the shell, as the operator, before docker could create it as root.
    expect(statSync(backups).mode & 0o777).toBe(0o700);
  });

  // O2-F1 (#1316): a relative ORBIT_BACKUP_DIR is relative to the
  // deployment directory. One that names the default location adds no mount and no
  // flag; any other becomes an absolute host path, never a bare relative mount source.
  function bundleFor(script, deployment) {
    if (script === "backup.sh") return [];
    const bundle = join(deployment.deployDir, "rel-bundle.tar");
    writeFileSync(bundle, "bundle");
    return [bundle];
  }

  it.each(SCRIPTS)("%s treats ORBIT_BACKUP_DIR=backups as the default: no backups mount and no --backup-dir", (script) => {
    const deployment = makeDeployment();
    const result = run(deployment, script, bundleFor(script, deployment), { env: { ORBIT_BACKUP_DIR: "backups" } });
    const engine = engineRun(result.calls);
    expect(engine.volumes.filter((volume) => volume.includes("/orbit-backups"))).toEqual([]);
    expect(engine.command).not.toContain("--backup-dir");
  });

  it.each(SCRIPTS)("%s resolves a relative ORBIT_BACKUP_DIR=elsewhere to the absolute <deployDir>/elsewhere", (script) => {
    const deployment = makeDeployment();
    const absolute = join(deployment.deployDir, "elsewhere");
    const result = run(deployment, script, bundleFor(script, deployment), { env: { ORBIT_BACKUP_DIR: "elsewhere" } });
    const engine = engineRun(result.calls);
    expect(engine.volumes).toContain(`${absolute}:/orbit-backups:rw`);
    expect(engine.env.ORBIT_HOST_BACKUP_DIR).toBe(absolute);
    expect(engine.command).toEqual(expect.arrayContaining(["--backup-dir", "/orbit-backups"]));
  });

  it("ORBIT_ENV_FILE is the env file compose reads", () => {
    const deployment = makeDeployment();
    writeFileSync(join(deployment.deployDir, "other.env"), "ORBIT_IMAGE=orbit-local:abcdef123456\n");
    const result = run(deployment, "backup.sh", [], { env: { ORBIT_ENV_FILE: "other.env" } });
    expect(composeCalls(result.calls).length).toBeGreaterThan(0);
    expect(composeCalls(result.calls).every((call) => call.envFile === "other.env")).toBe(true);
  });

  it("forwards restore.sh's test switches and ORBIT_NONINTERACTIVE_RESTORE, and nothing unset", () => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const switches = {
      ORBIT_NONINTERACTIVE_RESTORE: "true",
      ORBIT_RESTORE_TEST_MODE: "true",
      ORBIT_RESTORE_TEST_SYNC_FAILURE_STAGE: "journal-file",
      ORBIT_RESTORE_TEST_FAILURE_STAGE: "after-document-replacement",
      ORBIT_RESTORE_TEST_CHECKPOINT_FAILURE: "true",
      ORBIT_RESTORE_TEST_HARD_INTERRUPT_STAGE: "after-checkpoint",
    };
    const engine = engineRun(run(deployment, "restore.sh", ["--yes", bundle], { env: switches }).calls);
    expect(engine.env).toMatchObject(switches);
    const bare = engineRun(run(deployment, "restore.sh", [bundle]).calls);
    expect(Object.keys(bare.env).filter((name) => name.startsWith("ORBIT_RESTORE_TEST") || name === "ORBIT_NONINTERACTIVE_RESTORE")).toEqual([]);
  });

  it.each(["export-recovery-bundle.sh", "import-recovery-bundle.sh"])("%s forwards ORBIT_RECOVERY_TEST_MODE and passes standard input straight through", (script) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "r.tar");
    writeFileSync(bundle, "bundle");
    const stdinLog = join(deployment.binDir, "stdin.txt");
    const passphrase = "orbit-test-recovery-passphrase";
    const result = run(deployment, script, [bundle], { env: { ORBIT_RECOVERY_TEST_MODE: "true", FAKE_ENGINE_STDIN_LOG: stdinLog }, input: `${passphrase}\n${passphrase}\n` });
    expect(engineRun(result.calls).env.ORBIT_RECOVERY_TEST_MODE).toBe("true");
    expect(readFileSync(stdinLog, "utf8")).toBe(`${passphrase}\n${passphrase}\n`);
    // The passphrase only ever travels on standard input.
    expect(JSON.stringify(result.calls)).not.toContain(passphrase);
  });

  // #1316 audit: ORBIT_RECOVERY_PROMPTS=machine tells the engine to use the
  // machine prompt protocol; it has to reach the one-off like the other switches.
  function recoveryPromptsArgs(script) {
    return script === "backup.sh" ? [] : script === "restore.sh" ? ["--yes"] : [];
  }

  it.each(SCRIPTS)("%s forwards ORBIT_RECOVERY_PROMPTS=machine to the engine run as -e ORBIT_RECOVERY_PROMPTS=machine", (script) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "p.tar");
    writeFileSync(bundle, "bundle");
    const args = script === "backup.sh" ? [] : [...recoveryPromptsArgs(script), bundle];
    const result = run(deployment, script, args, { env: { ...yesEnv(args), ORBIT_RECOVERY_PROMPTS: "machine" } });
    expect(result.status).toBe(0);
    const engine = engineRun(result.calls);
    expect(engine.env.ORBIT_RECOVERY_PROMPTS).toBe("machine");
    const runCall = composeCalls(result.calls).filter((call) => call.verb === "run").at(-1).rest;
    const flagIndex = runCall.findIndex((arg, index) => arg === "-e" && runCall[index + 1] === "ORBIT_RECOVERY_PROMPTS=machine");
    expect(flagIndex).toBeGreaterThanOrEqual(0);
  });

  it.each(SCRIPTS)("%s does not pass ORBIT_RECOVERY_PROMPTS to the engine run when it is unset", (script) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "p.tar");
    writeFileSync(bundle, "bundle");
    const args = script === "backup.sh" ? [] : [...recoveryPromptsArgs(script), bundle];
    const result = run(deployment, script, args, { env: yesEnv(args) });
    expect(result.status).toBe(0);
    expect(engineRuns(result.calls).length).toBeGreaterThan(0);
    for (const engine of engineRuns(result.calls)) expect(Object.keys(engine.env)).not.toContain("ORBIT_RECOVERY_PROMPTS");
    expect(JSON.stringify(result.calls)).not.toContain("ORBIT_RECOVERY_PROMPTS");
  });

  it.each(SCRIPTS)("%s passes the engine's exit status through", (script) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, script === "backup.sh" ? [] : [bundle], { env: { FAKE_ENGINE_STATUS: "3" } });
    expect(result.status).toBe(3);
  });
});

describe("refusals that never reach docker", () => {
  it.each([
    ["backup.sh", ["extra"]],
    ["backup.sh", ["--verify"]],
    ["restore.sh", []],
    ["restore.sh", ["--recover", "x.tar"]],
    ["export-recovery-bundle.sh", []],
    ["import-recovery-bundle.sh", []],
  ])("%s %j is a usage error that stops nothing", (script, args) => {
    const deployment = makeDeployment();
    const result = run(deployment, script, args);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/[Uu]sage/);
    expect(verbs(result.calls)).toEqual([]);
  });

  it.each(["restore.sh", "import-recovery-bundle.sh", "export-recovery-bundle.sh", "backup.sh"])("%s refuses a bundle that is a symbolic link before stopping anything", (script) => {
    const deployment = makeDeployment();
    const target = join(deployment.deployDir, "real.tar");
    writeFileSync(target, "bundle");
    const link = join(deployment.deployDir, "link.tar");
    spawnSync("ln", ["-s", target, link]);
    const result = run(deployment, script, script === "backup.sh" ? ["--verify", link] : [link]);
    expect(result.status).not.toBe(0);
    expect(verbs(result.calls)).toEqual([]);
  });

  it.each(["backup.sh", "restore.sh"])("%s refuses a missing document key before stopping the app, which could not start again without it", (script) => {
    const deployment = makeDeployment({ key: false });
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, script === "backup.sh" ? [] : [bundle]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("the configured document key is missing");
    expect(verbs(result.calls)).toEqual([]);
  });

  // #1420: the bundle brings its own key, so a lost live key is no reason to
  // refuse: nothing is set aside, the import runs, and a missing key is not
  // reported as a preflight failure.
  it("import-recovery-bundle.sh accepts a missing document key: it preflights, stops the app and runs the import", () => {
    const deployment = makeDeployment({ key: false });
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, "import-recovery-bundle.sh", [bundle]);
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("document key is missing");
    expect(verbs(result.calls).slice(0, 3)).toEqual(["run", "stop", "run"]);
  });

  // #1536 O-F2, X-F3: a document-kek that is a symbolic link to nothing is neither a key nor
  // an absent key (which the overlay path covers). Both scripts refuse it before any engine
  // run, stop or start, and leave the secrets directory exactly as found.
  const secretsSnapshot = (deployment) => {
    const dir = join(deployment.deployDir, ".orbit-secrets");
    return readdirSync(dir).sort().map((name) => {
      const stats = lstatSync(join(dir, name));
      const detail = stats.isSymbolicLink() ? readlinkSync(join(dir, name)) : stats.isFile() ? readFileSync(join(dir, name), "utf8") : "";
      return { name, link: stats.isSymbolicLink(), detail, mtimeMs: stats.mtimeMs };
    });
  };
  const withDanglingKey = () => {
    const deployment = makeDeployment({ key: false });
    const target = join(deployment.deployDir, "no-such-key-target");
    symlinkSync(target, join(deployment.deployDir, ".orbit-secrets", "document-kek"));
    expect(existsSync(target)).toBe(false);
    return { deployment, target };
  };

  it.each([
    ["restore.sh", ["--recover"]],
    ["restore.sh", ["BUNDLE"]],
    ["import-recovery-bundle.sh", ["BUNDLE"]],
  ])("%s %j refuses a dangling document-key link before touching anything (#1536)", (script, args) => {
    const { deployment, target } = withDanglingKey();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const before = secretsSnapshot(deployment);
    const result = run(deployment, script, args.map((arg) => (arg === "BUNDLE" ? bundle : arg)));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(script === "restore.sh" && args[0] !== "--recover" ? "preflight/key failed; .orbit-secrets/document-kek is a link to a file that does not exist, so the key file is missing." : "preflight/key failed; .orbit-secrets/document-kek is a link to a file that does not exist.");
    // A plain restore must name the link, not send the person looking for a key file (#1584 O-F1).
    expect(result.stderr).not.toContain("document key is missing");
    expect(verbs(result.calls)).toEqual([]);
    const link = join(deployment.deployDir, ".orbit-secrets", "document-kek");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(target);
    expect(secretsSnapshot(deployment)).toEqual(before);
  });

  it("restore.sh --recover with no document key at all still runs: owner check, stop, engine, start", () => {
    const deployment = makeDeployment({ key: false });
    const result = run(deployment, "restore.sh", ["--recover"]);
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("document key is missing");
    expect(verbs(result.calls)).toEqual(["run", "stop", "run", "start"]);
    expect(existsSync(join(deployment.deployDir, ".orbit-secrets", "document-kek"))).toBe(false);
  });

  it("import-recovery-bundle.sh with no document key at all still runs: preflight, stop, engine", () => {
    const deployment = makeDeployment({ key: false });
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, "import-recovery-bundle.sh", [bundle]);
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("document key is missing");
    expect(verbs(result.calls).slice(0, 3)).toEqual(["run", "stop", "run"]);
    expect(existsSync(join(deployment.deployDir, ".orbit-secrets", "document-kek"))).toBe(false);
  });

  it.each(SCRIPTS)("%s refuses without .env-orbit", (script) => {
    const deployment = makeDeployment();
    rmSync(join(deployment.deployDir, ".env-orbit"));
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, script === "backup.sh" ? [] : [bundle]);
    expect(result.status).toBe(1);
    expect(verbs(result.calls)).toEqual([]);
  });
});

// #1345: the scripts must address the Compose project the install created.
// Compose's own order is caller environment, then --env-file, then the compose
// file's name:, so with no --project-name an exported COMPOSE_PROJECT_NAME beat
// the one install wrote to .env-orbit. They derive the name as repair.sh does:
// .env-orbit, then the caller's environment, then docker-compose.yml's name:,
// then the directory.
describe("every compose call names the project (#1345)", () => {
  const composeFile = "name: orbit\n\nservices:\n  orbit-app:\n    image: busybox\n";
  const argsFor = (script, deployment) => {
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    return script === "backup.sh" ? [] : [bundle];
  };

  it.each(SCRIPTS)("%s uses .env-orbit's COMPOSE_PROJECT_NAME over the caller's", (script) => {
    const deployment = makeDeployment({ envFile: "COMPOSE_PROJECT_NAME=hz1345-from-file\n" });
    const result = run(deployment, script, argsFor(script, deployment), { env: { COMPOSE_PROJECT_NAME: "hz1345-from-caller" } });
    expect(result.status).toBe(0);
    const projects = composeCalls(result.calls).map((call) => call.project);
    expect(projects.length).toBeGreaterThan(0);
    expect(new Set(projects)).toEqual(new Set(["hz1345-from-file"]));
  });

  it.each(SCRIPTS)("%s uses the caller's COMPOSE_PROJECT_NAME when .env-orbit names none", (script) => {
    const deployment = makeDeployment();
    writeFileSync(join(deployment.deployDir, "docker-compose.yml"), composeFile);
    const result = run(deployment, script, argsFor(script, deployment), { env: { COMPOSE_PROJECT_NAME: "hz1345-from-caller" } });
    expect(new Set(composeCalls(result.calls).map((call) => call.project))).toEqual(new Set(["hz1345-from-caller"]));
  });

  it.each(SCRIPTS)("%s falls back to docker-compose.yml's name:, not the directory, from a directory not called orbit", (script) => {
    const deployment = makeDeployment();
    writeFileSync(join(deployment.deployDir, "docker-compose.yml"), composeFile);
    expect(deployment.deployDir.split("/").pop()).not.toBe("orbit");
    const result = run(deployment, script, argsFor(script, deployment));
    expect(new Set(composeCalls(result.calls).map((call) => call.project))).toEqual(new Set(["orbit"]));
  });
});

describe("a CRLF .env-orbit (#1316)", () => {
  // An env file saved with Windows line endings: every value ends in a
  // carriage return the scripts must not carry into the project name or the
  // probe URL.
  const crlfEnv = "ORBIT_IMAGE=orbit-local:abcdef123456\r\nCOMPOSE_PROJECT_NAME=orbit-home\r\nORBIT_PORT=3123\r\n";

  it.each(SCRIPTS)("%s names the Compose project orbit-home on every compose call", (script) => {
    const deployment = makeDeployment({ envFile: crlfEnv });
    // The compose file's own name is what a script falls back to when it
    // misreads the env file, so a wrong answer shows as "orbit".
    writeFileSync(join(deployment.deployDir, "docker-compose.yml"), "name: orbit\n\nservices:\n  orbit-app:\n    image: busybox\n");
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, script === "backup.sh" ? [] : [bundle]);
    expect(result.status).toBe(0);
    const projects = composeCalls(result.calls).map((call) => call.project);
    expect(projects.length).toBeGreaterThan(0);
    expect(new Set(projects)).toEqual(new Set(["orbit-home"]));
  });

  it("restore.sh probes health on port 3123 with no stray byte in the URL", () => {
    const deployment = makeDeployment({ envFile: crlfEnv });
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, "restore.sh", ["--yes", bundle], { env: UNATTENDED });
    expect(result.status).toBe(0);
    expect(result.probes).toEqual(["--fail --silent --max-time 2 http://127.0.0.1:3123/api/health"]);
  });
});

describe("the stop / engine / start rule (E3)", () => {
  it("backup.sh stops orbit-app, runs the engine, and starts it again", () => {
    const deployment = makeDeployment();
    expect(verbs(run(deployment, "backup.sh", []).calls)).toEqual(["stop", "run", "start"]);
  });

  // #1316: a restore that exited 0 keeps its journal until restore.sh --finish.
  // backup.sh must refuse before it stops orbit-app, runs the engine or
  // starts anything, and say how to finish or recover.
  it("backup.sh refuses before touching the app while a restore journal exists, naming --finish and --recover", () => {
    const deployment = makeDeployment();
    mkdirSync(dirname(deployment.journal), { recursive: true });
    writeFileSync(deployment.journal, "format_version=1\nstate=database-restored\n");
    const result = run(deployment, "backup.sh", []);
    expect(result.status).toBe(1);
    expect(verbs(result.calls)).toEqual([]);
    expect(result.stderr).toContain("bash scripts/restore.sh --finish");
    expect(result.stderr).toContain("--recover");
  });

  it("backup.sh starts the app again when the backup fails", () => {
    const deployment = makeDeployment();
    const result = run(deployment, "backup.sh", [], { env: { FAKE_ENGINE_STATUS: "1" } });
    expect(result.status).toBe(1);
    expect(verbs(result.calls)).toEqual(["stop", "run", "start"]);
  });

  it("backup.sh --verify and export-recovery-bundle.sh leave the app alone", () => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    expect(verbs(run(deployment, "backup.sh", ["--verify", bundle]).calls)).toEqual(["run"]);
    expect(verbs(run(deployment, "export-recovery-bundle.sh", [bundle]).calls)).toEqual(["run"]);
  });

  it.each([
    ["backup.sh", ["stop", "run"]],
    ["restore.sh", ["run", "stop", "run"]],
    ["import-recovery-bundle.sh", ["run", "stop", "run"]],
  ])("%s leaves the app to the run that holds the backup/restore lock (engine exit 75)", (script, expected) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, script === "backup.sh" ? [] : [bundle], { env: { FAKE_ENGINE_STATUS: String(ENGINE_LOCKED_EXIT) } });
    expect(result.status).toBe(ENGINE_LOCKED_EXIT);
    expect(verbs(result.calls)).toEqual(expected);
    expect(result.probes).toEqual([]);
  });

  // #1316 O2-R2: once backup.sh has stopped orbit-app, every way out except
  // the engine's lock-held exit 75 must start it again.
  it("backup.sh starts the app again when its backups directory cannot be made private (chmod fails after the stop)", () => {
    const deployment = makeDeployment();
    const backups = scratchDir("orbit-backups-");
    writeFileSync(join(deployment.binDir, "chmod"), "#!/usr/bin/env bash\nexit 1\n");
    chmodSync(join(deployment.binDir, "chmod"), 0o755);
    const result = run(deployment, "backup.sh", [], { env: { ORBIT_BACKUP_DIR: backups } });
    expect(result.status).toBe(1);
    expect(verbs(result.calls)).toEqual(["stop", "start"]);
  });

  it("backup.sh starts the app again when it is sent SIGTERM while the engine runs", async () => {
    const deployment = makeDeployment();
    const result = await runSignalledMidEngine(deployment, "backup.sh", []);
    expect(verbs(result.calls)).toEqual(["stop", "run", "start"]);
  });

  it("restore.sh with no journal starts the app again when it is sent SIGTERM while the engine runs", async () => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = await runSignalledMidEngine(deployment, "restore.sh", ["--yes", bundle], { env: UNATTENDED });
    expect(verbs(result.calls)).toEqual(["run", "stop", "run", "start"]);
  });

  it("restore.sh with a journal left keeps the app stopped on SIGTERM while the engine runs, and points at --recover", async () => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = await runSignalledMidEngine(deployment, "restore.sh", ["--yes", bundle], { env: { ...UNATTENDED, FAKE_ENGINE_JOURNAL: deployment.journal } });
    expect(verbs(result.calls)).toEqual(["run", "stop", "run"]);
    expect(result.stderr).toContain("bash scripts/restore.sh --recover");
  });

  // #1316 audit: a signal must not start the app while the engine, which
  // ignores TERM and HUP, is still working on the data. The app may start
  // only after the engine has ended, and the journal is looked for then.
  const SLOW_ENGINE = { FAKE_ENGINE_EXIT_AFTER_SIGNAL_MS: "1500" };
  const appStartIndex = (calls) => calls.findIndex((call) => call[0] === "compose" && call.includes("--env-file") && composeCall(call).verb === "start" && composeCall(call).rest.includes("orbit-app"));

  it.each([
    ["backup.sh", []],
    ["restore.sh", ["--yes"]],
    ["import-recovery-bundle.sh", []],
  ])("%s does not start the app on SIGTERM until the engine, which ignores TERM and HUP, has ended", async (script, flags) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const args = script === "backup.sh" ? [] : [...flags, bundle];
    const result = await runSignalledMidEngine(deployment, script, args, { env: { ...yesEnv(flags), ...SLOW_ENGINE } });
    const exited = result.calls.findIndex((call) => call[0] === "engine-exited");
    expect(exited, "the engine should have logged engine-exited").toBeGreaterThanOrEqual(0);
    const started = appStartIndex(result.calls);
    expect(started, "compose start orbit-app should be recorded").toBeGreaterThanOrEqual(0);
    expect(started, "compose start orbit-app was recorded before the engine exited").toBeGreaterThan(exited);
  });

  it("restore.sh looks for the journal after the engine has ended: one written only after SIGTERM keeps the app stopped and points at --recover", async () => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = await runSignalledMidEngine(deployment, "restore.sh", ["--yes", bundle], {
      env: { ...UNATTENDED, ...SLOW_ENGINE, FAKE_ENGINE_JOURNAL_AFTER_SIGNAL: deployment.journal },
    });
    expect(existsSync(deployment.journal)).toBe(true);
    expect(appStartIndex(result.calls), "compose start orbit-app must not be recorded").toBe(-1);
    expect(result.stderr).toContain("--recover");
  });

  // A bundle is validated while Orbit runs (E3a); --recover has none, but asks the engine
  // whose journal it is before it stops Orbit (#2014, note section 4).
  const RESTORE_CASES = [
    ["restore.sh", ["--yes"], ["run", "stop", "run"]],
    ["restore.sh", ["--recover"], ["run", "stop", "run"]],
    ["import-recovery-bundle.sh", [], ["run", "stop", "run"]],
  ];

  it.each(RESTORE_CASES)("%s %j: success starts the app and waits for health", (script, flags, engineVerbs) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, flags[0] === "--recover" ? flags : [...flags, bundle], { env: yesEnv(flags) });
    expect(result.status).toBe(0);
    expect(verbs(result.calls)).toEqual([...engineVerbs, "start"]);
    expect(result.probes).toEqual(["--fail --silent --max-time 2 http://127.0.0.1:3000/api/health"]);
  });

  it.each(RESTORE_CASES)("%s %j: a failure with no journal starts the app and waits for health", (script, flags, engineVerbs) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, flags[0] === "--recover" ? flags : [...flags, bundle], { env: { ...yesEnv(flags), FAKE_ENGINE_STATUS: "1" } });
    expect(result.status).toBe(1);
    expect(verbs(result.calls)).toEqual([...engineVerbs, "start"]);
    expect(result.probes.length).toBeGreaterThan(0);
  });

  it.each(RESTORE_CASES)("%s %j: an unfinished-restore journal keeps Orbit stopped and points at --recover", (script, flags, engineVerbs) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, flags[0] === "--recover" ? flags : [...flags, bundle], {
      env: { ...yesEnv(flags), FAKE_ENGINE_STATUS: "1", FAKE_ENGINE_JOURNAL: deployment.journal },
    });
    expect(result.status).toBe(1);
    expect(verbs(result.calls)).toEqual(engineVerbs);
    expect(result.probes).toEqual([]);
    expect(result.stderr).toContain("bash scripts/restore.sh --recover");
  });

  // #1316 O2-R1: an import interrupted (exit 130) after it swapped in the
  // recovered key but before it could put the previous key back leaves that
  // key in <secrets dir>/document-kek.import-rollback and no journal. The
  // live key is then the recovered one, not the one the database was
  // encrypted with, so starting Orbit would run it on the wrong key.
  it("import-recovery-bundle.sh: a run that exits 130 leaving document-kek.import-rollback and no journal keeps Orbit stopped, names the file and says so", () => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const rollbackFile = join(deployment.deployDir, ".orbit-secrets", "document-kek.import-rollback");
    const result = run(deployment, "import-recovery-bundle.sh", [bundle], {
      env: { FAKE_ENGINE_STATUS: "130", FAKE_ENGINE_IMPORT_ROLLBACK: rollbackFile },
    });
    expect(existsSync(rollbackFile)).toBe(true);
    expect(existsSync(deployment.journal)).toBe(false);
    expect(result.status).not.toBe(0);
    expect(verbs(result.calls)).toEqual(["run", "stop", "run"]);
    expect(result.probes).toEqual([]);
    expect(result.stderr).toContain("document-kek.import-rollback");
    expect(result.stderr).toMatch(/keep Orbit stopped/i);
  });

  // #1603 b1 L-F3: the key-less import (#1420) leaves <secrets dir>/document-kek.import-no-key
  // when it is killed after writing the recovered key and before the journal records "no
  // previous key". The live key is then not the deployment's, so Orbit must stay stopped.
  it("import-recovery-bundle.sh: a run that exits 130 leaving document-kek.import-no-key and no journal keeps Orbit stopped and names the file (#1603 L-F3)", () => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const markerFile = join(deployment.deployDir, ".orbit-secrets", "document-kek.import-no-key");
    const result = run(deployment, "import-recovery-bundle.sh", [bundle], {
      env: { FAKE_ENGINE_STATUS: "130", FAKE_ENGINE_IMPORT_ROLLBACK: markerFile },
    });
    expect(existsSync(markerFile)).toBe(true);
    expect(existsSync(deployment.journal)).toBe(false);
    expect(result.status).not.toBe(0);
    expect(verbs(result.calls)).toEqual(["run", "stop", "run"]);
    expect(result.probes).toEqual([]);
    expect(result.stderr).toContain("document-kek.import-no-key");
    expect(result.stderr).toMatch(/keep Orbit stopped/i);
  });

  const danglingKeyDeployment = () => {
    const deployment = makeDeployment({ key: false });
    symlinkSync(join(deployment.deployDir, "no-such-key-target"), join(deployment.deployDir, ".orbit-secrets", "document-kek"));
    return { deployment };
  };

  // #1603 O-S1 / ops-2: a dangling document-kek link means the key file is gone. The refusal
  // says the key is missing and how to get it back (restore it from the backup or the
  // recovery bundle), not only "remove the link"; --finish names the link first, not the
  // generic "document key is missing".
  it.each([
    ["restore.sh", ["BUNDLE"]],
  ])("%s %j: a dangling document-key link says the key is missing and how to restore it (#1603 O-S1)", (script, args) => {
    const { deployment } = danglingKeyDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, args.map((arg) => (arg === "BUNDLE" ? bundle : arg)));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/key (file )?(is|was) (missing|gone)|(missing|lost) (document )?key|key file (is )?missing|does not exist/i);
    expect(result.stderr).toMatch(/restore (it|the (document )?key)|put the (document )?key back|copy the (document )?key back/i);
  });

  it("restore.sh --finish with a dangling document-key link names the link, not a generic missing key (#1603 ops-2)", () => {
    const { deployment } = danglingKeyDeployment();
    const result = run(deployment, "restore.sh", ["--finish"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/document-kek is a link to a file that does not exist/);
    expect(result.stderr).not.toContain("the configured document key is missing");
    expect(verbs(result.calls)).toEqual([]);
  });

  // #1603 review: the dangling-link advice must be a key-only step. The recovery import also
  // restores the bundle's backup over the live database, so sending the operator there for a
  // lost key would lose every change since that backup. The step is the kept key file put back
  // (docs/administrator-operations.md, "To restore it"), with the exact command.
  it.each([
    ["backup.sh", []],
    ["restore.sh", ["BUNDLE"]],
    ["restore.sh", ["--finish"]],
    ["export-recovery-bundle.sh", ["BUNDLE"]],
  ])("%s %j: the dangling document-key advice puts back the kept key file, never the recovery import", (script, args) => {
    const { deployment } = danglingKeyDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, args.map((arg) => (arg === "BUNDLE" ? bundle : arg)));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("document-kek is a link to a file that does not exist");
    expect(result.stderr).toContain("install -m 0600 /path/to/your/copy/document-kek .orbit-secrets/document-kek");
    expect(result.stderr).not.toContain("import-recovery-bundle.sh");
    expect(verbs(result.calls)).toEqual([]);
  });

  // #1901 O-S2 (note 66164, ruling 5): the two recovery paths put the key back themselves, so
  // their refusal says to remove the link and run again; the live-key preflights keep the
  // "restore the key from your kept copy" text.
  const RECOVERY_DANGLING = "preflight/key failed; .orbit-secrets/document-kek is a link to a file that does not exist. This recovery puts the key back itself, so remove the link and run again: rm .orbit-secrets/document-kek, then run again.";
  it.each([
    ["restore.sh", ["--recover"]],
    ["import-recovery-bundle.sh", ["BUNDLE"]],
  ])("%s %j: a dangling document-key link gets the recovery wording (#1901 O-S2)", (script, args) => {
    const { deployment } = danglingKeyDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, args.map((arg) => (arg === "BUNDLE" ? bundle : arg)));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(RECOVERY_DANGLING);
    expect(result.stderr).not.toContain("install -m 0600");
    expect(result.stderr).not.toContain("so the key file is missing");
    expect(verbs(result.calls)).toEqual([]);
  });

  it.each([
    ["backup.sh", []],
    ["export-recovery-bundle.sh", ["BUNDLE"]],
    ["restore.sh", ["BUNDLE"]],
  ])("%s %j: a dangling document-key link keeps the live-key wording (#1901 O-S2)", (script, args) => {
    const { deployment } = danglingKeyDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, args.map((arg) => (arg === "BUNDLE" ? bundle : arg)));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("preflight/key failed; .orbit-secrets/document-kek is a link to a file that does not exist, so the key file is missing. Remove the link and restore the document key from your kept copy of the secrets directory: rm .orbit-secrets/document-kek && install -m 0600 /path/to/your/copy/document-kek .orbit-secrets/document-kek, then run again.");
    expect(result.stderr).not.toContain("This recovery puts the key back itself");
    expect(verbs(result.calls)).toEqual([]);
  });

  it("refuse_dangling_key() is the same text in all four operator scripts", () => {
    const bodies = SCRIPTS.map((script) => {
      const source = readFileSync(join(scriptsDir, script), "utf8");
      const start = source.indexOf("refuse_dangling_key() {");
      expect(start, script).toBeGreaterThanOrEqual(0);
      return source.slice(start, source.indexOf("\n}\n", start) + 2);
    });
    for (const body of bodies) expect(body).toBe(bodies[0]);
  });

  it("restore.sh: a hard-killed engine (exit 137) that left its journal keeps Orbit stopped", () => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, "restore.sh", ["--yes", bundle], { env: { ...UNATTENDED, FAKE_ENGINE_STATUS: "137", FAKE_ENGINE_JOURNAL: deployment.journal } });
    expect(result.status).toBe(137);
    expect(verbs(result.calls)).toEqual(["run", "stop", "run"]);
  });

  // #1316 O2-S1 (owner decision, note 35310): a restore that exits 0 keeps its
  // journal and checkpoint until the shell has seen Orbit healthy. Only then
  // does the shell run `restore --finish`; if health never comes, Orbit is
  // stopped again and the --recover line printed. There is no automatic rollback.
  describe.each([
    ["restore.sh", ["--yes"]],
    ["import-recovery-bundle.sh", []],
  ])("%s: a successful engine run that leaves its journal (#1316 O2-S1)", (script, flags) => {
    function runWithJournal(env) {
      const deployment = makeDeployment();
      const bundle = join(deployment.deployDir, "b.tar");
      writeFileSync(bundle, "bundle");
      const result = run(deployment, script, [...flags, bundle], { env: { ...yesEnv(flags), FAKE_ENGINE_JOURNAL: deployment.journal, ...env } });
      return { deployment, result };
    }

    it("stops Orbit again, keeps the journal and prints the --recover line when health never passes", () => {
      const { deployment, result } = runWithJournal({ FAKE_CURL_STATUS: "7", ORBIT_RESTORE_HEALTH_SECONDS: "1" });
      expect(result.status).toBe(1);
      expect(verbs(result.calls)).toEqual(["run", "stop", "run", "start", "stop"]);
      expect(existsSync(deployment.journal)).toBe(true);
      expect(result.stderr).toContain("bash scripts/restore.sh --recover");
    });

    it("runs `restore --finish` once health passes, and exits 0", () => {
      const { result } = runWithJournal({});
      expect(result.status).toBe(0);
      expect(verbs(result.calls)).toEqual(["run", "stop", "run", "start", "run"]);
      const finish = engineRuns(result.calls).at(-1);
      expect(finish.command).toEqual(expect.arrayContaining(["restore", "--finish"]));
      expect(finish.command.indexOf("--finish")).toBe(finish.command.indexOf("restore") + 1);
    });
  });

  // #1316 R1-4: the lock is free while the shell waits for health, so a
  // scheduled backup can slip in and make `restore --finish` fail. The message
  // must name the command that finishes the journal, not leave the operator
  // with only --recover (which discards what members entered since).
  it.each([
    ["restore.sh", ["--yes"]],
    ["import-recovery-bundle.sh", []],
  ])("%s: a failed `restore --finish` names `bash scripts/restore.sh --finish` (#1316 R1-4)", (script, flags) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, [...flags, bundle], {
      env: { ...yesEnv(flags), FAKE_ENGINE_JOURNAL: deployment.journal, FAKE_FINISH_STATUS: "1" },
    });
    expect(result.status).not.toBe(0);
    expect(engineRuns(result.calls).at(-1).command).toEqual(expect.arrayContaining(["restore", "--finish"]));
    expect(result.stderr).toContain("bash scripts/restore.sh --finish");
  });

  // #1316: restore.sh --finish reads the journal state before anything else.
  function writeJournal(deployment, state) {
    mkdirSync(dirname(deployment.journal), { recursive: true });
    writeFileSync(deployment.journal, `format_version=1\nstate=${state}\n`);
  }

  // #1316 R1-4: restore.sh --finish finishes a journal left by an earlier
  // restore whose own --finish never ran or failed. Orbit is already running
  // the restored data, so it must not be stopped or started.
  it("restore.sh --finish runs the engine's owner check, then `restore --finish` once, and neither stops nor starts orbit-app (#1316 R1-4, #2014)", () => {
    const deployment = makeDeployment();
    writeJournal(deployment, "database-restored");
    const result = run(deployment, "restore.sh", ["--finish"], { env: { FAKE_CURL_STATUS: "0", ORBIT_RESTORE_HEALTH_SECONDS: "1" } });
    expect(result.status, result.stderr).toBe(0);
    const runs = engineRuns(result.calls);
    expect(runs).toHaveLength(2);
    expect(runs[0].command).toEqual(["/opt/orbit/cli/orbit.js", "restore", "--owner-check", "--finish", "--dir", "/orbit-deploy"]);
    expect(runs[1].command).toEqual(["/opt/orbit/cli/orbit.js", "restore", "--finish", "--dir", "/orbit-deploy"]);
    expect(verbs(result.calls)).toEqual(["run", "run"]);
    expect(result.calls.filter((call) => call.includes("stop") || call.includes("start"))).toEqual([]);
  });

  // #1316 (owner decision 3a): the rollback copy is only discarded once the
  // restored data is proven to work. With Orbit unhealthy, --finish runs no
  // engine command (journal and checkpoint stay), touches no container, and
  // names --recover as the way back.
  // #2014 review: the owner question comes first, so it is the one engine run here.
  it("restore.sh --finish with an unhealthy Orbit fails, runs only the engine's owner check, stops/starts nothing and names --recover (#1316 3a, #2014)", () => {
    const deployment = makeDeployment();
    writeJournal(deployment, "database-restored");
    const result = run(deployment, "restore.sh", ["--finish"], { env: { FAKE_CURL_STATUS: "7", ORBIT_RESTORE_HEALTH_SECONDS: "1" } });
    expect(result.status).not.toBe(0);
    expect(engineRuns(result.calls).map((engine) => engine.command)).toEqual([["/opt/orbit/cli/orbit.js", "restore", "--owner-check", "--finish", "--dir", "/orbit-deploy"]]);
    expect(result.calls.filter((call) => call.includes("stop") || call.includes("start"))).toEqual([]);
    expect(result.stderr).toMatch(/not healthy/i);
    expect(result.stderr).toContain("bash scripts/restore.sh --recover");
  });

  // #1316 (audit): a journal still at state=checkpointed means the data was
  // never restored; Orbit runs the old data, so a health probe proves nothing.
  // --finish must refuse before probing and point at --recover.
  // #2014 review: the owner question comes before the state check, so it is the one engine run here.
  it("restore.sh --finish on a checkpointed journal makes no health probe, runs only the engine's owner check, and says keep Orbit stopped and --recover (#1316, #2014)", () => {
    const deployment = makeDeployment();
    writeJournal(deployment, "checkpointed");
    const result = run(deployment, "restore.sh", ["--finish"], { env: { FAKE_CURL_STATUS: "7", ORBIT_RESTORE_HEALTH_SECONDS: "1" } });
    expect(result.status).toBe(1);
    expect(result.probes).toEqual([]);
    expect(engineRuns(result.calls).map((engine) => engine.command)).toEqual([["/opt/orbit/cli/orbit.js", "restore", "--owner-check", "--finish", "--dir", "/orbit-deploy"]]);
    expect(result.calls.filter((call) => call.includes("stop") || call.includes("start"))).toEqual([]);
    expect(result.stderr).toContain("keep Orbit stopped");
    expect(result.stderr).toContain("bash scripts/restore.sh --recover");
    expect(result.stderr).not.toContain("Start Orbit");
  });

  // #1316 (audit): with no journal there is nothing to wait for. --finish
  // hands straight to the engine (which reports nothing to finish) and does
  // not probe health or claim a journal is kept.
  it("restore.sh --finish with no journal makes no health probe and runs the owner check, then `restore --finish` once, exiting 0 (#1316, #2014)", () => {
    const deployment = makeDeployment();
    const result = run(deployment, "restore.sh", ["--finish"], { env: { FAKE_CURL_STATUS: "7", ORBIT_RESTORE_HEALTH_SECONDS: "1" } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.probes).toEqual([]);
    const runs = engineRuns(result.calls);
    expect(runs).toHaveLength(2);
    expect(runs[0].command).toEqual(["/opt/orbit/cli/orbit.js", "restore", "--owner-check", "--finish", "--dir", "/orbit-deploy"]);
    expect(runs[1].command).toEqual(["/opt/orbit/cli/orbit.js", "restore", "--finish", "--dir", "/orbit-deploy"]);
    expect(verbs(result.calls)).toEqual(["run", "run"]);
  });

  it("restore.sh reports a restore that never became healthy, and fails", () => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, "restore.sh", ["--yes", bundle], { env: { ...UNATTENDED, FAKE_CURL_STATUS: "7", ORBIT_RESTORE_HEALTH_SECONDS: "1" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Orbit did not become healthy");
  });

  it("restore.sh refuses before the full engine run when orbit-app cannot be stopped", () => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, "restore.sh", ["--yes", bundle], { env: { ...UNATTENDED, FAKE_STOP_STATUS: "1" } });
    expect(result.status).toBe(1);
    expect(verbs(result.calls)).toEqual(["run", "stop"]);
    expect(engineRun(result.calls).command).toContain("--preflight");
  });
});

// Amendment E3a: a bundle Orbit cannot restore must never cost the running
// instance anything, so restore.sh <bundle> and import-recovery-bundle.sh
// validate it with the engine's --preflight while Orbit is still up, and
// only then stop it for the full run.
describe("validate the bundle before stopping Orbit (E3a)", () => {
  const PREFLIGHT_CASES = [
    // #2014: restore.sh's preflight also asks whose journal is in the folder, before the marker and the stop.
    ["restore.sh", ["--yes"], ["restore", "--owner-check", "--preflight", "/orbit-input/bundle.tar"]],
    ["restore.sh", [], ["restore", "--owner-check", "--preflight", "/orbit-input/bundle.tar"]],
    ["import-recovery-bundle.sh", [], ["import-recovery-bundle", "--preflight", "/orbit-input/bundle.tar"]],
  ];

  it.each(PREFLIGHT_CASES)("%s %j runs the engine's preflight first, then stops, runs and starts", (script, flags, preflightCommand) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const stdinKinds = join(deployment.binDir, "stdin-kinds.log");
    const result = run(deployment, script, [...flags, bundle], { env: { ...yesEnv(flags), FAKE_ENGINE_STDIN_KIND_LOG: stdinKinds } });
    expect(result.status).toBe(0);
    expect(verbs(result.calls)).toEqual(["run", "stop", "run", "start"]);
    const [preflight, full] = engineRuns(result.calls);
    expect(preflight.command).toEqual(["/opt/orbit/cli/orbit.js", ...preflightCommand, "--dir", "/orbit-deploy"]);
    expect(preflight.command).not.toContain("--yes");
    expect(preflight.flags).toContain("-T");
    expect(preflight.flags).not.toContain("-t");
    expect(preflight.volumes).toContain(`${bundle}:/orbit-input/bundle.tar:ro`);
    expect(full.command).not.toContain("--preflight");
    // The preflight never reads the operator's terminal: its standard input
    // is /dev/null, which is also what makes run_engine pick -T. The full
    // run keeps the shell's own standard input for prompts.
    expect(readFileSync(stdinKinds, "utf8")).toBe("devnull\nother\n");
  });

  it.each(PREFLIGHT_CASES)("%s %j: a preflight refusal is the engine run alone; Orbit is never stopped", (script, flags) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, [...flags, bundle], { env: { ...yesEnv(flags), FAKE_PREFLIGHT_STATUS: "1" } });
    expect(result.status).toBe(1);
    expect(verbs(result.calls)).toEqual(["run"]);
    expect(result.probes).toEqual([]);
  });

  // #1965: the engine's refusal line (here, a backup from a newer Orbit)
  // reaches the person as the engine wrote it, and nothing follows it: no
  // stop, no full run, no checkpoint.
  it.each(PREFLIGHT_CASES)("%s %j: shows the preflight's refusal line unchanged and stops there (#1965)", (script, flags) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const line =
      "orbit: preflight/migrations failed; this backup was made by a newer Orbit than this one. Update Orbit to the release that made the backup, or newer, then restore again. Nothing was changed.\n";
    const result = run(deployment, script, [...flags, bundle], { env: { ...yesEnv(flags), FAKE_PREFLIGHT_STATUS: "1", FAKE_PREFLIGHT_STDERR: line } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(line);
    expect(verbs(result.calls)).toEqual(["run"]);
  });

  // A-S2 ruling ("verify, then use"): the --preflight run has no key and makes
  // no database check, so a backup from a newer Orbit is refused by the full
  // run, after the script stopped Orbit. That refusal leaves no journal, no
  // import-rollback and no import-no-key file: the script starts Orbit again,
  // exits with the engine's status, and the engine's line reaches the person.
  it("import-recovery-bundle.sh: a full run refused for a newer backup, leaving nothing behind, starts Orbit again and shows the engine's line (A-S2)", () => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const line =
      "orbit: preflight/migrations failed; this backup was made by a newer Orbit than this one. Update Orbit to the release that made the backup, or newer, then restore again. Nothing was changed.\n";
    const result = run(deployment, "import-recovery-bundle.sh", [bundle], { env: { FAKE_ENGINE_STATUS: "1", FAKE_ENGINE_STDERR: line } });
    expect(existsSync(deployment.journal)).toBe(false);
    expect(existsSync(join(deployment.deployDir, ".orbit-secrets", "document-kek.import-rollback"))).toBe(false);
    expect(existsSync(join(deployment.deployDir, ".orbit-secrets", "document-kek.import-no-key"))).toBe(false);
    expect(result.status).toBe(1);
    expect(verbs(result.calls)).toEqual(["run", "stop", "run", "start"]);
    const [preflight, full] = engineRuns(result.calls);
    expect(preflight.command).toContain("--preflight");
    expect(full.command).not.toContain("--preflight");
    expect(result.stderr).toContain(line);
  });

  it.each(PREFLIGHT_CASES)("%s %j: a preflight that finds the lock held (exit 75) touches nothing", (script, flags) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, script, [...flags, bundle], { env: { ...yesEnv(flags), FAKE_PREFLIGHT_STATUS: String(ENGINE_LOCKED_EXIT) } });
    expect(result.status).toBe(ENGINE_LOCKED_EXIT);
    expect(verbs(result.calls)).toEqual(["run"]);
    expect(result.probes).toEqual([]);
  });

  it("restore.sh --recover has no bundle to validate: it asks the engine's owner check, then stops, runs and starts (#2014)", () => {
    const deployment = makeDeployment();
    const result = run(deployment, "restore.sh", ["--recover"]);
    expect(verbs(result.calls)).toEqual(["run", "stop", "run", "start"]);
    expect(engineRuns(result.calls).map((engine) => engine.command)).toEqual([
      ["/opt/orbit/cli/orbit.js", "restore", "--owner-check", "--recover", "--dir", "/orbit-deploy"],
      ["/opt/orbit/cli/orbit.js", "restore", "--recover", "--dir", "/orbit-deploy"],
    ]);
  });

  it("import-recovery-bundle.sh asks for the passphrase once, in the full run", () => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "r.tar");
    writeFileSync(bundle, "bundle");
    const stdinLog = join(deployment.binDir, "stdin.txt");
    const passphrase = "orbit-test-recovery-passphrase";
    const result = run(deployment, "import-recovery-bundle.sh", [bundle], { env: { FAKE_ENGINE_STDIN_LOG: stdinLog }, input: `${passphrase}\n` });
    expect(result.status).toBe(0);
    expect(engineRuns(result.calls)).toHaveLength(2);
    expect(readFileSync(stdinLog, "utf8")).toBe(`${passphrase}\n`);
  });
});

// #1316: `restore.sh --yes <bundle>` skips the typed confirmation, so
// without ORBIT_NONINTERACTIVE_RESTORE=true it must refuse, naming the switch,
// before stopping Orbit; the generic cancel message would not tell the operator
// what to set.
describe("restore.sh --yes needs ORBIT_NONINTERACTIVE_RESTORE=true (#1316)", () => {
  function bundleIn(deployment) {
    const bundle = join(deployment.deployDir, "bundle.tar");
    writeFileSync(bundle, "bundle");
    return bundle;
  }

  it("with the variable unset, exits 1 naming ORBIT_NONINTERACTIVE_RESTORE=true and never stops Orbit", () => {
    const deployment = makeDeployment();
    const result = run(deployment, "restore.sh", ["--yes", bundleIn(deployment)]);
    expect(result.status).toBe(1);
    expect(result.stderr + result.stdout).toContain("ORBIT_NONINTERACTIVE_RESTORE=true");
    expect(verbs(result.calls)).not.toContain("stop");
  });

  it("with the variable set to true, proceeds: stop, full engine run, start", () => {
    const deployment = makeDeployment();
    const result = run(deployment, "restore.sh", ["--yes", bundleIn(deployment)], { env: { ORBIT_NONINTERACTIVE_RESTORE: "true" } });
    expect(result.status).toBe(0);
    expect(verbs(result.calls)).toEqual(["run", "stop", "run", "start"]);
  });
});

// restore.sh's health_probe_url (#383 finding 3, #1241): the probe follows
// the address and port docker-compose.yml publishes orbit-app on.
describe("restore.sh and import-recovery-bundle.sh health probe", () => {
  it.each([
    ["no keys", "", {}, "http://127.0.0.1:3000/api/health"],
    ["explicit default bind address", "ORBIT_BIND_ADDRESS=0.0.0.0\nORBIT_PORT=3000\n", {}, "http://127.0.0.1:3000/api/health"],
    ["custom bind address, default port", "ORBIT_BIND_ADDRESS=192.0.2.50\n", {}, "http://192.0.2.50:3000/api/health"],
    ["default bind address, custom port", "ORBIT_PORT=8443\n", {}, "http://127.0.0.1:8443/api/health"],
    ["custom bind address and port among unrelated lines", "\nCOMPOSE_PROFILES=mail\nORBIT_PORT=4000\n\nORBIT_BIND_ADDRESS=198.51.100.1\n", {}, "http://198.51.100.1:4000/api/health"],
    ["an exported value wins over the file, as for compose (#1241)", "ORBIT_PORT=4000\n", { ORBIT_PORT: "4100" }, "http://127.0.0.1:4100/api/health"],
  ])("%s", (_label, keys, env, url) => {
    for (const script of ["restore.sh", "import-recovery-bundle.sh"]) {
      const deployment = makeDeployment({ envFile: `ORBIT_IMAGE=orbit-local:abcdef123456\n${keys}` });
      const bundle = join(deployment.deployDir, "b.tar");
      writeFileSync(bundle, "bundle");
      const result = run(deployment, script, script === "restore.sh" ? ["--yes", bundle] : [bundle], { env: { ...(script === "restore.sh" ? UNATTENDED : {}), ...env } });
      expect(result.probes, script).toEqual([`--fail --silent --max-time 2 ${url}`]);
    }
  });
});

describe("shared shapes", () => {
  function functionText(source, name) {
    const start = source.indexOf(`${name}() {`);
    if (start < 0) return undefined;
    return source.slice(start, source.indexOf("\n}\n", start) + 2);
  }

  it.each(SCRIPTS)("%s decides the operator's identity with configure.sh's own engine_host_identity, word for word (D5)", (script) => {
    const configure = readFileSync(join(scriptsDir, "configure.sh"), "utf8");
    const source = readFileSync(join(scriptsDir, script), "utf8");
    expect(functionText(source, "engine_host_identity")).toBe(functionText(configure, "engine_host_identity"));
  });

  // The functions every one of the four carries verbatim (#1345) sit between
  // two marker lines and are pinned identical by
  // compose-project-name-resolution.test.mjs; the cap is on what is each
  // script's own, which is what "thin" has always been about.
  it.each(SCRIPTS)("%s stays a thin shell (at most 120 lines of its own, outside the shared functions)", (script) => {
    const source = readFileSync(join(scriptsDir, script), "utf8");
    const start = source.indexOf("# --- Shared by ");
    const end = source.indexOf("# --- End of the shared functions.");
    expect(start, "the shared-functions start marker").toBeGreaterThanOrEqual(0);
    expect(end, "the shared-functions end marker").toBeGreaterThan(start);
    const own = source.slice(0, start) + source.slice(source.indexOf("\n", end) + 1);
    expect(own.split("\n").length).toBeLessThanOrEqual(121);
  });

  it("under rootless Docker the engine is told 0:0, since container root is the operator", () => {
    const deployment = makeDeployment();
    writeFileSync(
      join(deployment.binDir, "docker"),
      FAKE_DOCKER.replace("[name=seccomp,profile=builtin name=cgroupns]", "[name=seccomp,profile=builtin name=rootless name=cgroupns]"),
    );
    const engine = engineRun(run(deployment, "backup.sh", []).calls);
    expect(engine.env).toMatchObject({ ORBIT_HOST_UID: "0", ORBIT_HOST_GID: "0" });
  });
});

// #1848 O-S1: after a successful restore, restore.sh asks the running app whether outgoing
// mail is set up and says so on stderr when it is not. Written from the specification alone.
const MAIL_STATUS_COMMAND = ["orbit-app", "node", "/opt/orbit/cli/orbit.js", "mail-sending-status"];
const mailStatusCalls = (calls) => composeCalls(calls).filter((call) => call.verb === "exec");
const NOT_SET_UP = /not set up|could not confirm/i;
const mailLine = (stderr) => stderr.split("\n").filter((line) => /Administration > Mail/.test(line));

describe("#1848 O-S1 restore.sh asks whether outgoing mail is set up", () => {
  const restore = (env = {}, flags = ["--yes"]) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    return run(deployment, "restore.sh", [...flags, bundle], { env: { ...UNATTENDED, ORBIT_RESTORE_HEALTH_SECONDS: "1", ...env } });
  };

  it("#1848 O-S1 a successful restore asks `exec -T orbit-app node ... mail-sending-status` with the same project and env file", () => {
    const result = restore();
    expect(result.status, result.stderr).toBe(0);
    const asked = mailStatusCalls(result.calls);
    expect(asked).toHaveLength(1);
    expect(asked[0].rest).toEqual(["-T", ...MAIL_STATUS_COMMAND]);
    const stop = composeCalls(result.calls).find((call) => call.verb === "stop");
    expect(asked[0].project).toBeTruthy();
    expect(asked[0].project).toBe(stop.project);
    expect(asked[0].envFile).toBe(stop.envFile);
  });

  it("#1848 O-S1 source=none prints the one stderr line and still exits 0", () => {
    const result = restore({ FAKE_MAIL_STATUS_ANSWER: "mail-sending source=none imported-from-environment=false\n" });
    expect(result.status).toBe(0);
    const lines = mailLine(result.stderr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(NOT_SET_UP);
    expect(lines[0]).toMatch(/password/i);
  });

  it.each([
    ["source=imported", "mail-sending source=imported imported-from-environment=true\n"],
    ["source=imported, not from the environment", "mail-sending source=imported imported-from-environment=false\n"],
    ["source=ui", "mail-sending source=ui imported-from-environment=false\n"],
    ["source=ui, from the environment", "mail-sending source=ui imported-from-environment=true\n"],
  ])("#1848 O-S1 %s: nothing is printed and the exit is 0", (_n, answer) => {
    const result = restore({ FAKE_MAIL_STATUS_ANSWER: answer });
    expect(result.status).toBe(0);
    expect(mailStatusCalls(result.calls)).toHaveLength(1);
    expect(result.stderr).toBe("");
  });

  it.each([
    ["no output", ""],
    ["a different line", "something else\n"],
    ["an unknown source", "mail-sending source=maybe imported-from-environment=true\n"],
    ["a missing field", "mail-sending source=ui\n"],
    ["two lines, the first one fine", "mail-sending source=ui imported-from-environment=false\nextra line\n"],
    ["two set-up lines", "mail-sending source=ui imported-from-environment=false\nmail-sending source=imported imported-from-environment=true\n"],
  ])("#1848 O-S1 a malformed or multi-line answer (%s) prints the line, exit 0", (_n, answer) => {
    const result = restore({ FAKE_MAIL_STATUS_ANSWER: answer });
    expect(result.status).toBe(0);
    expect(mailLine(result.stderr)).toHaveLength(1);
  });

  it("#1848 O-S1 a failed exec (an older image without the command) prints the line, exit 0, even with a set-up answer", () => {
    const result = restore({ FAKE_MAIL_STATUS_EXIT: "1" });
    expect(result.status).toBe(0);
    const lines = mailLine(result.stderr);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(NOT_SET_UP);
    expect(lines[0]).toMatch(/password/i);
  });

  it("#1848 O-S1 a hanging exec is cut off by ORBIT_RESTORE_MAIL_STATUS_SECONDS: line printed, exit 0", () => {
    // #2039: the timeout shim, not a clock, ends the hung exec; its record shows the bound restore.sh gave it.
    const deployment = makeDeployment();
    const shimDir = join(deployment.deployDir, "timeout-shim");
    mkdirSync(shimDir);
    installTimeoutShim(deployment.binDir, shimDir);
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const result = run(deployment, "restore.sh", ["--yes", bundle], {
      env: { ...UNATTENDED, ORBIT_RESTORE_HEALTH_SECONDS: "1", ORBIT_TIMEOUT_SHIM_DIR: shimDir, FAKE_MAIL_STATUS_HANG: "1", ORBIT_RESTORE_MAIL_STATUS_SECONDS: "1" },
    });
    const ended = shimFired(shimDir);
    expect(ended, JSON.stringify(ended)).toHaveLength(1);
    expect(ended[0]).toMatchObject({ marker: "hung-mail-status", status: 124, duration: "1" });
    expect(ended[0].command).toMatch(/^docker compose .* exec -T orbit-app node \/opt\/orbit\/cli\/orbit\.js mail-sending-status$/u);
    expect(result.status, result.stderr).toBe(0);
    expect(mailLine(result.stderr)).toHaveLength(1);
  });

  it.each([
    ["the engine fails", { FAKE_ENGINE_STATUS: "1" }],
    ["Orbit does not start", { FAKE_START_STATUS: "1" }],
    ["Orbit is not healthy", { FAKE_CURL_STATUS: "7" }],
    ["the engine is locked", { FAKE_ENGINE_STATUS: String(ENGINE_LOCKED_EXIT) }],
    ["the engine leaves a journal and fails", { FAKE_ENGINE_STATUS: "1", FAKE_ENGINE_JOURNAL: "__JOURNAL__" }],
  ])("#1848 O-S1 when %s: no mail-status exec and no mail line", (_n, env) => {
    const deployment = makeDeployment();
    const bundle = join(deployment.deployDir, "b.tar");
    writeFileSync(bundle, "bundle");
    const settled = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v === "__JOURNAL__" ? deployment.journal : v]));
    const result = run(deployment, "restore.sh", ["--yes", bundle], { env: { ...UNATTENDED, ORBIT_RESTORE_HEALTH_SECONDS: "1", FAKE_MAIL_STATUS_ANSWER: "mail-sending source=none imported-from-environment=false\n", ...settled } });
    expect(result.status).not.toBe(0);
    expect(mailStatusCalls(result.calls)).toEqual([]);
    expect(mailLine(result.stderr)).toEqual([]);
  });

  it("#1848 O-S1 restore.sh --recover asks nothing and prints no mail line", () => {
    const deployment = makeDeployment();
    const result = run(deployment, "restore.sh", ["--recover"], { env: { ORBIT_RESTORE_HEALTH_SECONDS: "1", FAKE_MAIL_STATUS_ANSWER: "mail-sending source=none imported-from-environment=false\n" } });
    expect(result.status).toBe(0);
    expect(mailStatusCalls(result.calls)).toEqual([]);
    expect(mailLine(result.stderr)).toEqual([]);
  });
});

describe("#1848 O-S1 docs/upgrades-and-backups.md tells how to re-enter the SMTP password", () => {
  it("#1848 O-S1 the 'Go back after a failed update' section says to re-enter it in Administration > Mail", () => {
    const doc = readFileSync(join(scriptsDir, "..", "docs", "upgrades-and-backups.md"), "utf8");
    const start = doc.indexOf("## Go back after a failed update");
    expect(start).toBeGreaterThanOrEqual(0);
    const next = doc.indexOf("\n## ", start + 1);
    const section = doc.slice(start, next === -1 ? undefined : next);
    expect(section).toContain("Administration > Mail");
    expect(section).toMatch(/SMTP password/i);
    expect(section).toContain("restore.sh");
  });
});
