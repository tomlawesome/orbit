import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";

// #2024 (specification, points 8 and "Tests"): a journal in state `removing`
// means the restore is already over, only the removal of its checkpoint is
// left. `restore.sh --finish` then does not wait for Orbit's health, and ends
// well; after it a backup and a new restore are accepted. `backup.sh` still
// refuses on the journal and names --finish. Written from the specification
// alone, before the fix.
//
// The fake docker and curl are those of restore-owner-2014.test.mjs, with the
// engine's `--finish` standing in for the real removal: it takes the journal
// and the checkpoint folder it names away and logs `engine=<argv>`. Every
// health probe is logged as `probe`. Not covered here: install.sh and
// repair.sh, which keep refusing on any journal (their own tests need the
// whole update and repair harness).

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const scriptsDir = join(fileURLToPath(import.meta.url), "..");
const dirs = [];
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    try {
      chmodSync(dir, 0o700);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});
const scratch = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const ID_A = "0123456789abcdef0123456789abcdef";
const ID_B = "fedcba9876543210fedcba9876543210";
const L1 = (theirs, ours) =>
  `preflight/owner failed; the unfinished restore in this backup folder belongs to another Orbit install (${theirs}; this one is ${ours}), so nothing was changed. Finish it from that install's folder. Each install needs its own backup folder: set ORBIT_BACKUP_DIR to one that only this install uses.`;

const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
if (argv[0] === "info") { process.stdout.write("[name=seccomp,profile=builtin name=cgroupns]\\n"); process.exit(0); }
if (argv[0] === "wait") { process.stdout.write("0\\n"); process.exit(0); }
if (argv[0] !== "compose") process.exit(1);
if (argv[1] === "version") process.exit(0);
let i = 1;
while (argv[i] === "--project-name" || argv[i] === "--env-file") i += 2;
const verb = argv[i];
const log = (line) => fs.appendFileSync(process.env.FAKE_LOG, line + "\\n");
if (verb === "stop") { log("stop"); process.exit(0); }
if (verb === "start") { log("start"); process.exit(0); }
if (verb === "exec") { process.stdout.write("mail-sending source=ui imported-from-environment=false\\n"); process.exit(0); }
if (verb === "run") {
  if (argv.includes("--owner-check")) {
    log("owner-check=" + JSON.stringify(argv));
    if (process.env.FAKE_OWNER_LINE) { process.stderr.write("orbit: " + process.env.FAKE_OWNER_LINE + "\\n"); process.exit(1); }
    process.exit(0);
  }
  log("engine=" + JSON.stringify(argv));
  if (argv.includes("--preflight")) process.exit(0);
  if (argv.includes("--finish")) {
    const root = path.dirname(process.env.FAKE_JOURNAL);
    fs.rmSync(process.env.FAKE_JOURNAL, { force: true });
    for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) if (name.startsWith("checkpoint-")) fs.rmSync(path.join(root, name), { recursive: true, force: true });
    process.exit(0);
  }
  process.exit(0);
}
process.exit(1);
`;

function journalText(state, { ended, installId = ID_A } = {}) {
  return `format_version=1\nrestore_id=abc\nstate=${state}\n${ended ? `ended=${ended}\n` : ""}install_id=${installId}\ndatabase_sha256=${"a".repeat(64)}\ndocuments_sha256=${"b".repeat(64)}\ndocument_kek_sha256=${"c".repeat(64)}\n`;
}

/** A deployment with its own install id, the fake docker and curl, and (by default) a journal in `state` with a checkpoint holding all three files. */
function makeDeployment({ state = "removing", ended = "completed", installId = ID_A, journal = true } = {}) {
  const deployDir = scratch("orbit-restore-removing-");
  mkdirSync(join(deployDir, "scripts"));
  for (const script of ["restore.sh", "backup.sh"]) writeFileSync(join(deployDir, "scripts", script), readFileSync(join(scriptsDir, script)));
  writeFileSync(join(deployDir, ".env-orbit"), "ORBIT_IMAGE=orbit-local:abcdef123456\n", { mode: 0o600 });
  mkdirSync(join(deployDir, ".orbit-secrets"), { mode: 0o700 });
  writeFileSync(join(deployDir, ".orbit-secrets", "document-kek"), `${"a".repeat(64)}\n`, { mode: 0o600 });
  writeFileSync(join(deployDir, ".orbit-install-id"), `${ID_A}\n`);
  const binDir = scratch("orbit-restore-removing-bin-");
  writeFileSync(join(binDir, "docker"), FAKE_DOCKER);
  writeFileSync(join(binDir, "curl"), "#!/usr/bin/env bash\nprintf 'probe\\n' >> \"$FAKE_LOG\"\nexit \"${FAKE_CURL_STATUS:-0}\"\n");
  chmodSync(join(binDir, "docker"), 0o755);
  chmodSync(join(binDir, "curl"), 0o755);
  const root = join(deployDir, "backups", ".orbit-restore");
  const d = { deployDir, binDir, root, journal: join(root, "restore.journal"), checkpoint: join(root, "checkpoint-abc"), log: join(binDir, "log") };
  if (journal) {
    mkdirSync(d.checkpoint, { recursive: true, mode: 0o700 });
    for (const member of ["database.dump", "documents.tar", "document-kek"]) writeFileSync(join(d.checkpoint, member), "checkpoint copy\n", { mode: 0o600 });
    writeFileSync(d.journal, journalText(state, { ended: state === "removing" ? ended : undefined, installId }), { mode: 0o600 });
  }
  return d;
}

function run(d, script, args, env = {}) {
  rmSync(d.log, { force: true });
  const result = failOnProcessDeadline(
    spawnSync("bash", [join(d.deployDir, "scripts", script), ...args], {
      cwd: d.deployDir,
      encoding: "utf8",
      input: "",
      env: {
        PATH: `${d.binDir}:${process.env.PATH}`,
        HOME: process.env.HOME ?? tmpdir(),
        FAKE_LOG: d.log,
        FAKE_JOURNAL: d.journal,
        ORBIT_RESTORE_HEALTH_SECONDS: "1",
        ...env,
      },
      ...processGuard(),
    }),
    { label: `${script} ${args.join(" ")}` },
  );
  const log = existsSync(d.log) ? readFileSync(d.log, "utf8") : "";
  return { ...result, log, logLines: log.split("\n").filter(Boolean) };
}

const probes = (result) => result.logLines.filter((line) => line === "probe");
const engineRuns = (result) => result.logLines.filter((line) => line.startsWith("engine=")).map((line) => JSON.parse(line.slice("engine=".length)));
const ownerChecks = (result) => result.logLines.filter((line) => line.startsWith("owner-check=")).map((line) => JSON.parse(line.slice("owner-check=".length)));
const touchedApp = (result) => result.logLines.filter((line) => line === "stop" || line === "start");
const bundleIn = (d) => {
  const bundle = join(d.deployDir, "b.tar");
  writeFileSync(bundle, "bundle");
  return bundle;
};
const UNATTENDED = { ORBIT_NONINTERACTIVE_RESTORE: "true" };

describe("#2024 restore.sh --finish on a journal in state removing: the restore is already over", () => {
  it.each(["completed", "rolled-back"])("ended=%s with an unhealthy Orbit: no health wait, exit 0, the engine's --finish runs, the journal and checkpoint are gone, Orbit is neither stopped nor started", (ended) => {
    const d = makeDeployment({ ended });
    const result = run(d, "restore.sh", ["--finish"], { FAKE_CURL_STATUS: "7" });
    expect(result.status, result.stderr).toBe(0);
    expect(probes(result), "no health wait").toEqual([]);
    expect(result.stderr).not.toMatch(/not healthy/i);
    expect(result.stderr).not.toContain("keep Orbit stopped");
    expect(ownerChecks(result), "the owner question is still asked first").toHaveLength(1);
    expect(ownerChecks(result)[0]).toEqual(expect.arrayContaining(["restore", "--owner-check", "--finish"]));
    const finishes = engineRuns(result).filter((argv) => argv.includes("--finish"));
    expect(finishes).toHaveLength(1);
    expect(result.logLines.findIndex((line) => line.startsWith("owner-check="))).toBeLessThan(result.logLines.findIndex((line) => line.startsWith("engine=")));
    expect(touchedApp(result)).toEqual([]);
    expect(existsSync(d.journal)).toBe(false);
    expect(existsSync(d.checkpoint)).toBe(false);
  });

  it("with a healthy Orbit too: still no health wait", () => {
    const d = makeDeployment();
    const result = run(d, "restore.sh", ["--finish"], { FAKE_CURL_STATUS: "0" });
    expect(result.status, result.stderr).toBe(0);
    expect(probes(result)).toEqual([]);
  });

  it("another install's removing journal: refused by the owner question as for any state, no health wait, no engine --finish, nothing removed", () => {
    const d = makeDeployment({ installId: ID_B });
    const result = run(d, "restore.sh", ["--finish"], { FAKE_OWNER_LINE: L1(ID_B, ID_A), FAKE_CURL_STATUS: "7" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(L1(ID_B, ID_A));
    expect(probes(result)).toEqual([]);
    expect(engineRuns(result)).toEqual([]);
    expect(existsSync(d.journal)).toBe(true);
    expect(existsSync(join(d.checkpoint, "document-kek"))).toBe(true);
  });

  it("after it, a backup is accepted: Orbit is stopped, the engine runs, Orbit is started", () => {
    const d = makeDeployment();
    expect(run(d, "restore.sh", ["--finish"], { FAKE_CURL_STATUS: "7" }).status).toBe(0);
    const result = run(d, "backup.sh", []);
    expect(result.status, result.stderr).toBe(0);
    expect(result.logLines.filter((line) => line === "stop" || line === "start" || line.startsWith("engine=")).map((line) => line.split("=")[0])).toEqual(["stop", "engine", "start"]);
  });

  it("after it, a new restore is accepted: it goes through to a full engine run and ends well", () => {
    const d = makeDeployment();
    expect(run(d, "restore.sh", ["--finish"], { FAKE_CURL_STATUS: "7" }).status).toBe(0);
    const result = run(d, "restore.sh", ["--yes", bundleIn(d)], UNATTENDED);
    expect(result.status, result.stderr).toBe(0);
    expect(engineRuns(result).filter((argv) => !argv.includes("--preflight"))).toHaveLength(1);
  });
});

describe("#2024 backup.sh still refuses on a journal in state removing, and names --finish", () => {
  it("refuses before touching the app or the engine", () => {
    const d = makeDeployment();
    const result = run(d, "backup.sh", []);
    expect(result.status).toBe(1);
    expect(result.logLines).toEqual([]);
    expect(result.stderr).toContain("bash scripts/restore.sh --finish");
    expect(existsSync(d.journal)).toBe(true);
    expect(existsSync(join(d.checkpoint, "document-kek"))).toBe(true);
  });
});

describe("#2024 the other states are waited for as before (passes today)", () => {
  it("database-restored with an unhealthy Orbit still waits, fails and names --recover", () => {
    const d = makeDeployment({ state: "database-restored" });
    const result = run(d, "restore.sh", ["--finish"], { FAKE_CURL_STATUS: "7" });
    expect(result.status).toBe(1);
    expect(probes(result).length).toBeGreaterThan(0);
    expect(result.stderr).toMatch(/not healthy/i);
    expect(engineRuns(result)).toEqual([]);
    expect(existsSync(d.journal)).toBe(true);
  });

  it("checkpointed still says keep Orbit stopped, with no health wait", () => {
    const d = makeDeployment({ state: "checkpointed" });
    const result = run(d, "restore.sh", ["--finish"], { FAKE_CURL_STATUS: "7" });
    expect(result.status).toBe(1);
    expect(probes(result)).toEqual([]);
    expect(result.stderr).toContain("keep Orbit stopped");
    expect(engineRuns(result)).toEqual([]);
  });
});
