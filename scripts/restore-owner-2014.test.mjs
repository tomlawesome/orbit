import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";

// #2014 (decision note, section 4, `scripts/restore.sh`): the owner decision is
// the engine's, asked before the marker is written and before Orbit is stopped,
// in all three modes. On L1 to L4: exit 1, the line on stderr, no marker
// written, no `compose stop`, no id file made by --recover/--finish, the journal
// and checkpoint untouched, an existing marker left as it is. --recover and
// --finish pass ORBIT_RESTORE_CLAIM through. Written from the specification
// alone, before the change.
//
// Choices made here, where the note gives no form:
// - The question is one engine one-off before anything else: `orbit restore
//   --owner-check` for a fresh restore, `orbit restore --owner-check --recover`
//   and `orbit restore --owner-check --finish` for the other two. Exit 0 is
//   "go on"; exit 1 with the line on stderr is a refusal. The fake engine below
//   answers it from FAKE_OWNER_LINE.
// - The line is checked as contained in stderr, not with a prefix: the engine
//   prints its refusals as `orbit: <line>`, and restore.sh passes them through.
// - ORBIT_RESTORE_CLAIM reaches the engine as `-e ORBIT_RESTORE_CLAIM=<value>` on
//   the compose run, as the other forwarded switches do.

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
const L2 =
  "preflight/owner failed; the unfinished restore in this backup folder was started by an older version of Orbit and does not say which install it belongs to, so nothing was changed. If this is the only install that uses this backup folder, run ORBIT_RESTORE_CLAIM=yes bash scripts/restore.sh --recover to roll that restore back, or ORBIT_RESTORE_CLAIM=yes bash scripts/restore.sh --finish if Orbit is running the restored data. If another install uses the folder too, run the command from the install that started the restore.";
const L3 =
  "preflight/owner failed; .orbit-install-id in this folder is not a readable install id, so Orbit cannot tell whether the unfinished restore is this install's. Nothing was changed. Check that file; do not delete it while a restore is unfinished.";
const L4 = "preflight/owner failed; could not write .orbit-install-id in this folder, so the restore was not started and nothing was changed.";

// Fake docker, as restore-pending-marker.test.mjs's, plus the owner question:
// a `compose run` carrying --owner-check logs `owner-check=<argv, marker seen>`
// and answers from FAKE_OWNER_LINE (printed as the engine prints a refusal,
// exit 1), else exit 0. Every other engine run is logged as `engine=<argv>`.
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
const marker = process.env.FAKE_MARKER;
const seenMarker = () => { try { return fs.readFileSync(marker, "utf8"); } catch { return "absent"; } };
if (verb === "stop") {
  fs.appendFileSync(process.env.FAKE_LOG, "stop-saw-marker=" + JSON.stringify(seenMarker()) + "\\n");
  process.exit(0);
}
if (verb === "start") { fs.appendFileSync(process.env.FAKE_LOG, "start\\n"); process.exit(0); }
if (verb === "exec") { process.stdout.write("mail-sending source=ui imported-from-environment=false\\n"); process.exit(0); }
if (verb === "run") {
  if (argv.includes("--owner-check")) {
    fs.appendFileSync(process.env.FAKE_LOG, "owner-check=" + JSON.stringify({ argv, marker: seenMarker() }) + "\\n");
    if (process.env.FAKE_OWNER_LINE) { process.stderr.write("orbit: " + process.env.FAKE_OWNER_LINE + "\\n"); process.exit(1); }
    process.exit(0);
  }
  fs.appendFileSync(process.env.FAKE_LOG, "engine=" + JSON.stringify(argv) + "\\n");
  if (argv.includes("--preflight")) process.exit(0);
  const journal = process.env.FAKE_JOURNAL;
  if (argv.includes("--recover") || argv.includes("--finish")) { fs.rmSync(journal, { force: true }); process.exit(0); }
  process.exit(1);
}
process.exit(1);
`;

const JOURNAL_TEXT = `format_version=1\nrestore_id=abc\nstate=database-restored\ninstall_id=${ID_A}\n`;

function makeDeployment({ id = ID_B, journal = true, marker = false } = {}) {
  const deployDir = scratch("orbit-restore-owner-");
  mkdirSync(join(deployDir, "scripts"));
  writeFileSync(join(deployDir, "scripts", "restore.sh"), readFileSync(join(scriptsDir, "restore.sh")));
  writeFileSync(join(deployDir, ".env-orbit"), "ORBIT_IMAGE=orbit-local:abcdef123456\n", { mode: 0o600 });
  mkdirSync(join(deployDir, ".orbit-secrets"), { mode: 0o700 });
  writeFileSync(join(deployDir, ".orbit-secrets", "document-kek"), `${"a".repeat(64)}\n`, { mode: 0o600 });
  if (id !== null) writeFileSync(join(deployDir, ".orbit-install-id"), `${id}\n`);
  const binDir = scratch("orbit-restore-owner-bin-");
  writeFileSync(join(binDir, "docker"), FAKE_DOCKER);
  // #2014 review: every health probe is logged as "probe"; FAKE_CURL_STATUS is its exit status (default 0).
  writeFileSync(join(binDir, "curl"), "#!/usr/bin/env bash\nprintf 'probe\\n' >> \"$FAKE_LOG\"\nexit \"${FAKE_CURL_STATUS:-0}\"\n");
  chmodSync(join(binDir, "docker"), 0o755);
  chmodSync(join(binDir, "curl"), 0o755);
  // The backup folder another install shares: outside this deployment.
  const backups = scratch("orbit-restore-owner-shared-");
  const d = {
    deployDir,
    binDir,
    backups,
    journal: join(backups, ".orbit-restore", "restore.journal"),
    checkpointFile: join(backups, ".orbit-restore", "checkpoint-abc", "database.dump"),
    marker: join(deployDir, ".orbit-restore-pending"),
    idFile: join(deployDir, ".orbit-install-id"),
    log: join(binDir, "log"),
  };
  if (journal) {
    mkdirSync(join(backups, ".orbit-restore", "checkpoint-abc"), { recursive: true, mode: 0o700 });
    writeFileSync(d.journal, JOURNAL_TEXT, { mode: 0o600 });
    writeFileSync(d.checkpointFile, "checkpoint dump\n", { mode: 0o600 });
  }
  if (marker) writeFileSync(d.marker, `${d.journal}\n`);
  return d;
}

function run(d, args, env = {}) {
  rmSync(d.log, { force: true });
  const result = failOnProcessDeadline(
    spawnSync("bash", [join(d.deployDir, "scripts", "restore.sh"), ...args], {
      cwd: d.deployDir,
      encoding: "utf8",
      input: "",
      env: {
        PATH: `${d.binDir}:${process.env.PATH}`,
        HOME: process.env.HOME ?? tmpdir(),
        FAKE_LOG: d.log,
        FAKE_MARKER: d.marker,
        FAKE_JOURNAL: d.journal,
        ORBIT_BACKUP_DIR: d.backups,
        ORBIT_RESTORE_HEALTH_SECONDS: "1",
        ...env,
      },
      ...processGuard(),
    }),
    { label: `restore.sh ${args.join(" ")}` },
  );
  const log = existsSync(d.log) ? readFileSync(d.log, "utf8") : "";
  return { ...result, log, logLines: log.split("\n").filter(Boolean) };
}

const ownerChecks = (result) => result.logLines.filter((l) => l.startsWith("owner-check=")).map((l) => JSON.parse(l.slice("owner-check=".length)));
const engineRuns = (result) => result.logLines.filter((l) => l.startsWith("engine=")).map((l) => JSON.parse(l.slice("engine=".length)));
const bundleIn = (d) => {
  const bundle = join(d.deployDir, "b.tar");
  writeFileSync(bundle, "bundle");
  return bundle;
};
const UNATTENDED = { ORBIT_NONINTERACTIVE_RESTORE: "true" };

const MODES = [
  ["a fresh restore", (d) => ["--yes", bundleIn(d)], [], UNATTENDED],
  ["--recover", () => ["--recover"], ["--recover"], {}],
  ["--finish", () => ["--finish"], ["--finish"], {}],
];
const REFUSALS = [
  ["L1 (another install's)", L1(ID_A, ID_B)],
  ["L2 (no owner recorded)", L2],
  ["L3 (an unreadable id file)", L3],
];

/** Refused by the owner question: exit 1, the line, nothing changed, no stop, no marker, no other engine run. */
function expectRefusedUntouched(result, d, line, { markerBefore = null } = {}) {
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain(line);
  expect(ownerChecks(result), "the owner question was asked once").toHaveLength(1);
  expect(result.log, "Orbit was not stopped").not.toContain("stop-saw-marker");
  expect(result.logLines, "Orbit was not started").not.toContain("start");
  expect(engineRuns(result).filter((argv) => !argv.includes("--preflight")), "no restore, --recover or --finish run").toEqual([]);
  if (markerBefore === null) expect(existsSync(d.marker), "no marker written").toBe(false);
  else expect(readFileSync(d.marker, "utf8")).toBe(markerBefore);
  expect(readFileSync(d.journal, "utf8")).toBe(JOURNAL_TEXT);
  expect(readFileSync(d.checkpointFile, "utf8")).toBe("checkpoint dump\n");
}

describe("#2014 restore.sh asks the engine whose restore it is, before the marker and the stop", () => {
  it.each(MODES.flatMap(([mode, args, flags, env]) => REFUSALS.map(([label, line]) => [mode, label, args, flags, env, line])))(
    "%s refused with %s: exit 1, the line, no marker, no stop, the journal and checkpoint untouched",
    (_mode, _label, args, flags, env, line) => {
      const d = makeDeployment();
      const result = run(d, args(d), { ...env, FAKE_OWNER_LINE: line });
      expectRefusedUntouched(result, d, line);
      const [check] = ownerChecks(result);
      expect(check.argv).toEqual(expect.arrayContaining(["restore", "--owner-check", ...flags]));
      for (const other of ["--recover", "--finish"].filter((flag) => !flags.includes(flag))) expect(check.argv).not.toContain(other);
    },
  );

  it("a fresh restore refused with L4 (the id file cannot be written): exit 1, the line, no marker, no stop", () => {
    const d = makeDeployment({ id: null, journal: true });
    const result = run(d, ["--yes", bundleIn(d)], { ...UNATTENDED, FAKE_OWNER_LINE: L4 });
    expectRefusedUntouched(result, d, L4);
  });

  it.each([["--recover"], ["--finish"]])("%s refused: an existing marker naming the journal is left as it is", (flag) => {
    const d = makeDeployment({ marker: true });
    const before = readFileSync(d.marker, "utf8");
    const result = run(d, [flag], { FAKE_OWNER_LINE: L1(ID_A, ID_B) });
    expectRefusedUntouched(result, d, L1(ID_A, ID_B), { markerBefore: before });
  });

  it.each([["--recover"], ["--finish"]])("%s refused in a folder with no id file: restore.sh makes none", (flag) => {
    const d = makeDeployment({ id: null });
    const result = run(d, [flag], { FAKE_OWNER_LINE: L1(ID_A, "not named yet") });
    expectRefusedUntouched(result, d, L1(ID_A, "not named yet"));
    expect(existsSync(d.idFile)).toBe(false);
  });

  it.each([
    ["a fresh restore", (d) => ["--yes", bundleIn(d)], UNATTENDED],
    ["--recover", () => ["--recover"], {}],
  ])("%s that may go on: the question is asked before the marker is written and before Orbit is stopped", (_mode, args, env) => {
    const d = makeDeployment({ journal: false });
    const result = run(d, args(d), env);
    const checkAt = result.logLines.findIndex((l) => l.startsWith("owner-check="));
    const stopAt = result.logLines.findIndex((l) => l.startsWith("stop-saw-marker="));
    expect(checkAt, "the owner question was asked").toBeGreaterThanOrEqual(0);
    expect(stopAt, "Orbit was stopped afterwards").toBeGreaterThan(checkAt);
    expect(ownerChecks(result)[0].marker, "no marker yet when it was asked").toBe("absent");
    const firstRestoreRun = result.logLines.findIndex((l) => l.startsWith("engine=") && !l.includes("--preflight"));
    expect(firstRestoreRun).toBeGreaterThan(checkAt);
  });

  it("--finish that may go on: the question comes before the engine's --finish", () => {
    const d = makeDeployment();
    const result = run(d, ["--finish"]);
    expect(result.status, result.stderr).toBe(0);
    const checkAt = result.logLines.findIndex((l) => l.startsWith("owner-check="));
    const finishAt = result.logLines.findIndex((l) => l.startsWith("engine=") && l.includes("--finish"));
    expect(checkAt).toBeGreaterThanOrEqual(0);
    expect(finishAt).toBeGreaterThan(checkAt);
  });

  it("a marker this install already had is still there when the question is asked (the engine counts only a marker from before this run)", () => {
    const d = makeDeployment({ marker: true });
    const result = run(d, ["--recover"]);
    expect(ownerChecks(result)).toHaveLength(1);
    expect(ownerChecks(result)[0].marker).toBe(`${d.journal}\n`);
  });
});

// #2014 review: --finish asks the owner question before it reads the journal's
// state and before it waits for health. With another install's journal, in any
// state, it says L1 and nothing else: not the "keep Orbit stopped and run
// --recover" line (a command that cannot help from here), no health wait, and
// no engine --finish.
describe("#2014 review: restore.sh --finish asks whose journal it is before the state check and the health wait", () => {
  const probes = (result) => result.logLines.filter((line) => line === "probe");
  const journalAt = (d, state) => {
    const text = JOURNAL_TEXT.replace("state=database-restored", `state=${state}`);
    writeFileSync(d.journal, text, { mode: 0o600 });
    return text;
  };

  it.each(["checkpointed", "documents-replaced", "database-restored"])(
    "another install's journal at state=%s: exit 1 with L1, no keep-stopped line, no health wait, no engine --finish",
    (state) => {
      const d = makeDeployment();
      const text = journalAt(d, state);
      const result = run(d, ["--finish"], { FAKE_OWNER_LINE: L1(ID_A, ID_B), FAKE_CURL_STATUS: "7" });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(L1(ID_A, ID_B));
      expect(result.stderr).not.toContain("keep Orbit stopped");
      expect(result.stderr).not.toContain("bash scripts/restore.sh --recover");
      expect(result.stderr).not.toContain("not healthy");
      expect(probes(result), "no health wait").toEqual([]);
      expect(ownerChecks(result), "the owner question was asked once").toHaveLength(1);
      expect(ownerChecks(result)[0].argv).toEqual(expect.arrayContaining(["restore", "--owner-check", "--finish"]));
      expect(engineRuns(result), "no engine --finish").toEqual([]);
      expect(result.log, "Orbit was not stopped").not.toContain("stop-saw-marker");
      expect(result.logLines, "Orbit was not started").not.toContain("start");
      expect(existsSync(d.marker)).toBe(false);
      expect(readFileSync(d.journal, "utf8")).toBe(text);
      expect(readFileSync(d.checkpointFile, "utf8")).toBe("checkpoint dump\n");
    },
  );

  it("this install's journal at state=database-restored: the owner question comes before the first health probe", () => {
    const d = makeDeployment();
    const result = run(d, ["--finish"]);
    expect(result.status, result.stderr).toBe(0);
    const checkAt = result.logLines.findIndex((line) => line.startsWith("owner-check="));
    const probeAt = result.logLines.indexOf("probe");
    const finishAt = result.logLines.findIndex((line) => line.startsWith("engine=") && line.includes("--finish"));
    expect(checkAt, "the owner question was asked").toBeGreaterThanOrEqual(0);
    expect(probeAt, "health was probed").toBeGreaterThanOrEqual(0);
    expect(probeAt, "the owner question came first").toBeGreaterThan(checkAt);
    expect(finishAt).toBeGreaterThan(probeAt);
  });

  it("this install's journal at state=checkpointed: the owner question is asked, then today's keep-stopped refusal, with no health wait and no engine --finish", () => {
    const d = makeDeployment();
    const text = journalAt(d, "checkpointed");
    const result = run(d, ["--finish"], { FAKE_CURL_STATUS: "7" });
    expect(result.status).toBe(1);
    expect(ownerChecks(result)).toHaveLength(1);
    expect(result.stderr).toContain("finish failed; the restore journal does not record a completed restore; keep Orbit stopped and run bash scripts/restore.sh --recover.");
    expect(probes(result)).toEqual([]);
    expect(engineRuns(result)).toEqual([]);
    expect(readFileSync(d.journal, "utf8")).toBe(text);
  });
});

describe("#2014 restore.sh passes ORBIT_RESTORE_CLAIM through to the engine", () => {
  const carries = (argv, value) => argv.some((arg, index) => arg === `ORBIT_RESTORE_CLAIM=${value}` && argv[index - 1] === "-e");

  it.each([["--recover"], ["--finish"]])("%s with ORBIT_RESTORE_CLAIM=yes: the owner question and the engine's run both carry it", (flag) => {
    const d = makeDeployment();
    const result = run(d, [flag], { ORBIT_RESTORE_CLAIM: "yes" });
    expect(result.status, result.stderr).toBe(0);
    expect(ownerChecks(result)).toHaveLength(1);
    expect(carries(ownerChecks(result)[0].argv, "yes"), JSON.stringify(ownerChecks(result)[0].argv)).toBe(true);
    const runs = engineRuns(result).filter((argv) => argv.includes(flag));
    expect(runs.length).toBeGreaterThan(0);
    for (const argv of runs) expect(carries(argv, "yes"), JSON.stringify(argv)).toBe(true);
  });

  it("--recover passes the value as it is, whatever it is (the engine decides that only `yes` counts)", () => {
    const d = makeDeployment();
    const result = run(d, ["--recover"], { ORBIT_RESTORE_CLAIM: "YES" });
    expect(carries(ownerChecks(result)[0]?.argv ?? [], "YES")).toBe(true);
  });

  it("without the variable nothing is passed", () => {
    const d = makeDeployment();
    const result = run(d, ["--recover"]);
    expect(ownerChecks(result)).toHaveLength(1);
    for (const argv of [...ownerChecks(result).map((c) => c.argv), ...engineRuns(result)]) {
      expect(argv.some((arg) => arg.startsWith("ORBIT_RESTORE_CLAIM="))).toBe(false);
    }
  });
});

describe("#2014 restore.sh: what does not change", () => {
  it("--recover that may go on recovers as today: the journal and the marker go", () => {
    const d = makeDeployment();
    const result = run(d, ["--recover"]);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(d.journal)).toBe(false);
    expect(existsSync(d.marker)).toBe(false);
  });

  it("the marker guard is unchanged: a marker naming a different, existing journal refuses before the stop", () => {
    const d = makeDeployment({ journal: false });
    const otherDir = scratch("orbit-restore-owner-other-");
    const other = join(otherDir, "restore.journal");
    writeFileSync(other, "x\n");
    writeFileSync(d.marker, `${other}\n`);
    const result = run(d, ["--yes", bundleIn(d)], UNATTENDED);
    expect(result.status).not.toBe(0);
    expect(result.log).not.toContain("stop-saw-marker");
    expect(result.stderr).toContain("an earlier restore is unfinished");
    expect(readFileSync(d.marker, "utf8")).toBe(`${other}\n`);
  });
});
