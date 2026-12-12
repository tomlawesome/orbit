import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { runOwner } from "./repair-owner-fixtures.mjs";
import { privShims } from "./repair-priv-shims.mjs";
import { makeGuard } from "./install-update-1988-fixture.mjs";
import { FIXTURE_IMAGE, makeFixture, runRepair, stderrLines, treeSnapshot } from "./repair-test-harness.mjs";

// #1988 (Repair side): a new finding, `update-unfinished` (severity fail, target
// `deployment`), when an update record is in `committed`, `started` or
// `rolling-back`, or in `backed-up` with a `files/` copy or a marked staging
// folder; no mutating action is planned while it stands; the guidance is the
// matching line of the update's own refusals. Written from the specification
// alone (issue #1988 and the design ruling G-I, note 74625), before the change.
//
// Choices made here, where the specification gives no exact form:
// - The guidance for `committed` and `started` is checked as naming the
//   record's backup (the way back) and the update to run again; its wording is
//   the builder's. The `rolling-back` guidance is ruling S's (note 75029),
//   word for word, as `manual step: <text> (resolves=update-unfinished)`; a
//   live record's by its exact line.
// - "No mutating action is planned" is checked against a folder that would
//   otherwise plan a safe action (a secret file with the wrong mode): the plan
//   then holds only `manual` actions and `--execute --safe-only` changes nothing.
// - A record in `backing-up`, or in `backed-up` with neither `files/` nor a
//   marked staging folder, raises no finding: the next update sets it aside.
// - A `.stopped` record (any numbering) raises no finding.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2 });

const RUNNING = { db: "running", app: "running" };
const NEW_IMAGE = `ghcr.io/tomlawesome/orbit@sha256:${"c".repeat(64)}`;
const FINDING = "finding class=update-unfinished target=deployment severity=fail";
const STAMP = "20261127T101500Z";
const LIVE = (pid) => `An update is running in this folder (process ${pid}); wait for it to finish.`;

const holders = [];
afterEach(() => {
  while (holders.length > 0) holders.pop().kill("SIGKILL");
});
function liveProcess() {
  const child = spawn("sleep", ["infinity"], { stdio: "ignore" });
  holders.push(child);
  const stat = readFileSync(`/proc/${child.pid}/stat`, "utf8");
  return { pid: child.pid, start: stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] };
}

function plant(targetDir, fields, { name = "update-record", files = false, stamp = STAMP } = {}) {
  const folder = join(targetDir, "orbit-install-backups", stamp);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const backup = join(targetDir, "backups", "orbit-20261127-101500.tar");
  mkdirSync(join(targetDir, "backups"), { recursive: true });
  writeFileSync(backup, "fake Orbit backup bundle\n", { mode: 0o600 });
  const record = { "from-image": FIXTURE_IMAGE, "to-image": NEW_IMAGE, backup, ...fields };
  writeFileSync(join(folder, name), `${Object.entries(record).map(([key, value]) => `${key}=${value}`).join("\n")}\n`, { mode: 0o600 });
  if (files) {
    mkdirSync(join(folder, "files", ".orbit-secrets"), { recursive: true });
    writeFileSync(join(folder, "files", ".env-orbit"), `ORBIT_IMAGE=${FIXTURE_IMAGE}\n`, { mode: 0o600 });
  }
  return { folder, backup };
}
function staging(targetDir, { marker, original }) {
  const dir = join(targetDir, ".orbit-install-staging.abc123");
  mkdirSync(join(dir, "rollback"), { recursive: true, mode: 0o700 });
  if (marker) writeFileSync(join(dir, "committed"), "");
  if (original) mkdirSync(join(dir, "rollback", "original"), { mode: 0o700 });
  return dir;
}
const findings = (result) => result.stdout.split("\n").filter((line) => line.startsWith("finding "));
const planned = (result) => result.stdout.split("\n").filter((line) => line.startsWith("plan action="));

describe("repair.sh --check: an unfinished update (#1988)", () => {
  it.each([
    ["committed", {}],
    ["started", {}],
    ["rolling-back", { step: "files", reached: "started" }],
  ])("a `%s` record raises update-unfinished, severity fail, target deployment", (state, extra) => {
    const targetDir = makeFixture();
    plant(targetDir, { state, ...extra });
    const result = runRepair(targetDir, ["--check"], RUNNING);
    expect(result.stdout).toContain(FINDING);
    expect(findings(result).filter((line) => line.includes("class=update-unfinished"))).toHaveLength(1);
  });

  it("a `backed-up` record with a files/ copy raises it", () => {
    const targetDir = makeFixture();
    plant(targetDir, { state: "backed-up" }, { files: true });
    expect(runRepair(targetDir, ["--check"], RUNNING).stdout).toContain(FINDING);
  });

  it.each([
    ["with rollback/original", true],
    ["with no rollback/original", false],
  ])("a `backed-up` record with a marked staging folder %s raises it", (_label, original) => {
    const targetDir = makeFixture();
    plant(targetDir, { state: "backed-up" });
    staging(targetDir, { marker: true, original });
    expect(runRepair(targetDir, ["--check"], RUNNING).stdout).toContain(FINDING);
  });

  it("a `backed-up` record with an unmarked staging folder and no files/: no finding from the record (restore-transaction is free to act)", () => {
    const targetDir = makeFixture();
    plant(targetDir, { state: "backed-up" });
    staging(targetDir, { marker: false, original: true });
    const result = runRepair(targetDir, ["--check"], RUNNING);
    expect(result.stdout).not.toContain("class=update-unfinished");
  });

  it.each(["backing-up", "backed-up"])("a `%s` record with nothing else in the folder: no finding", (state) => {
    const targetDir = makeFixture();
    plant(targetDir, { state });
    expect(runRepair(targetDir, ["--check"], RUNNING).stdout).not.toContain("class=update-unfinished");
  });

  it.each(["update-record.stopped", "update-record.2.stopped"])("a %s record, whatever it says: no finding", (name) => {
    const targetDir = makeFixture();
    plant(targetDir, { state: "started" }, { name, files: true });
    expect(runRepair(targetDir, ["--check"], RUNNING).stdout).not.toContain("class=update-unfinished");
  });

  it("no record at all: no finding (control)", () => {
    const targetDir = makeFixture();
    expect(runRepair(targetDir, ["--check"], RUNNING).stdout).not.toContain("class=update-unfinished");
  });

  it("a live record (a running process with the same start time) raises it too", () => {
    const targetDir = makeFixture();
    const owner = liveProcess();
    plant(targetDir, { state: "started", pid: String(owner.pid), "pid-start": owner.start });
    expect(runRepair(targetDir, ["--check"], RUNNING).stdout).toContain(FINDING);
  });
});

describe("repair.sh --plan and --execute: nothing mutating while an update is unfinished (#1988)", () => {
  // A safe action would otherwise be planned: a secret file with the wrong mode.
  const withSafeAction = () => {
    const targetDir = makeFixture();
    chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);
    return targetDir;
  };

  it("control: without a record the same folder plans an action that is not manual", () => {
    const result = runRepair(withSafeAction(), ["--plan"], RUNNING);
    expect(planned(result).some((line) => !line.startsWith("plan action=manual"))).toBe(true);
  });

  it.each([
    ["committed", {}],
    ["started", {}],
    ["rolling-back", { step: "containers", reached: "started" }],
  ])("a `%s` record: --plan holds `manual` for update-unfinished and no other action", (state, extra) => {
    const targetDir = withSafeAction();
    plant(targetDir, { state, ...extra });
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(planned(result).some((line) => line.startsWith("plan action=manual resolves=update-unfinished"))).toBe(true);
    expect(planned(result).filter((line) => !line.startsWith("plan action=manual"))).toEqual([]);
  });

  it("--execute --safe-only changes nothing in the folder while the record stands", () => {
    const targetDir = withSafeAction();
    plant(targetDir, { state: "started" });
    const before = treeSnapshot(targetDir);
    const result = runRepair(targetDir, ["--execute", "--safe-only"], RUNNING);
    expect(treeSnapshot(targetDir)).toBe(before);
    expect(result.stdout).not.toMatch(/^execute action=(?!manual)/mu);
  });

  it("the \"do not start\" guard beside a `rolling-back` record (#1988 ruling T): update-unfinished, every action manual, no restore-transaction, --execute --safe-only changes nothing and starts nothing", () => {
    const targetDir = withSafeAction();
    plant(targetDir, { state: "rolling-back", step: "containers", reached: "started", "database-volume": "repairtest_orbit-db-data" }, { files: true });
    makeGuard(targetDir);
    const STOPPED = { db: "stopped", app: "stopped" };
    expect(runRepair(targetDir, ["--check"], STOPPED).stdout).toContain(FINDING);
    const plan = runRepair(targetDir, ["--plan"], STOPPED);
    expect(planned(plan).some((line) => line.startsWith("plan action=manual resolves=update-unfinished")), planned(plan).join("\n")).toBe(true);
    expect(planned(plan).filter((line) => !line.startsWith("plan action=manual"))).toEqual([]);
    expect(planned(plan).filter((line) => line.startsWith("plan action=restore-transaction"))).toEqual([]);
    const before = treeSnapshot(targetDir);
    const result = runRepair(targetDir, ["--execute", "--safe-only"], { ...STOPPED, input: "y\n" });
    expect(treeSnapshot(targetDir)).toBe(before);
    expect(result.stdout).not.toMatch(/^execute action=(?!manual)/mu);
    expect(result.argv.filter((line) => /^compose\b/u.test(line) && /(^|\s)(up|start|create|restart|run)(\s|$)/u.test(line))).toEqual([]);
    expect(result.stateOf("orbit-app")).toBe("stopped");
  });

  it("a `.stopped` record does not hold the safe action back", () => {
    const targetDir = withSafeAction();
    plant(targetDir, { state: "started" }, { name: "update-record.stopped" });
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(planned(result).some((line) => !line.startsWith("plan action=manual"))).toBe(true);
  });
});

describe("repair.sh: the guidance names the state and what to do (#1988)", () => {
  const guidance = (result) => stderrLines(result).join("\n");

  it.each(["committed", "started"])("a `%s` record: the guidance names the backup, the way back, and the update to run again", (state) => {
    const targetDir = makeFixture();
    const { backup } = plant(targetDir, { state });
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(guidance(result)).toContain(backup);
    expect(guidance(result)).toMatch(/update/iu);
  });

  // Ruling S (note 75029) replaces the per-step commands: a dead `rolling-back` record is finished by the next update,
  // so the guidance sends the person there, unless a restore is under way, when it is the update's refusal.
  const FINISH_GUIDANCE =
    "The last update failed and putting the previous version back was interrupted. Keep Orbit stopped and run the update again from this folder: it finishes putting the previous version back before it does anything else.";
  const UNDER_WAY =
    "The last update's rollback was interrupted. Keep Orbit stopped and run bash scripts/restore.sh --recover (or bash scripts/restore.sh --finish if Orbit is running the restored data), then run the update again.";

  it.each(["stop", "files", "containers", "data", "health"])("a `rolling-back` record at step=%s, no restore under way: ruling S's guidance, as a manual step", (step) => {
    const targetDir = makeFixture();
    plant(targetDir, { state: "rolling-back", step, reached: "started", "database-volume": "repairtest_orbit-db-data" });
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(stderrLines(result)).toContain(`manual step: ${FINISH_GUIDANCE} (resolves=update-unfinished)`);
    expect(guidance(result)).not.toContain("The last update's rollback was interrupted.");
  });

  it.each([
    ["a restore marker", (targetDir) => writeFileSync(join(targetDir, ".orbit-restore-pending"), "restore in progress\n")],
    [
      "a restore journal",
      (targetDir) => {
        mkdirSync(join(targetDir, "backups", ".orbit-restore"), { recursive: true });
        writeFileSync(join(targetDir, "backups", ".orbit-restore", "restore.journal"), "journal\n");
      },
    ],
  ])("a `rolling-back` record at step=data with %s: the update's refusal, word for word", (_label, shape) => {
    const targetDir = makeFixture();
    plant(targetDir, { state: "rolling-back", step: "data", reached: "started", "database-volume": "repairtest_orbit-db-data" });
    shape(targetDir);
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(stderrLines(result)).toContain(`manual step: ${UNDER_WAY} (resolves=update-unfinished)`);
    expect(guidance(result)).not.toContain(FINISH_GUIDANCE);
  });

  it("a live record: `An update is running in this folder (process <pid>); wait for it to finish.`", () => {
    const targetDir = makeFixture();
    const owner = liveProcess();
    plant(targetDir, { state: "rolling-back", step: "data", reached: "started", pid: String(owner.pid), "pid-start": owner.start });
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(stderrLines(result)).toContain(LIVE(owner.pid));
    expect(guidance(result)).not.toContain("The last update's rollback was interrupted.");
  });

  it("a record whose process has another start time is dead: not the running line", () => {
    const targetDir = makeFixture();
    const owner = liveProcess();
    plant(targetDir, { state: "started", pid: String(owner.pid), "pid-start": String(Number(owner.start) + 1000) });
    expect(runRepair(targetDir, ["--check"], RUNNING).stdout).toContain(FINDING);
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(guidance(result)).not.toContain("An update is running in this folder");
  });

  it("a record with a pid-start that cannot be read is live", () => {
    const targetDir = makeFixture();
    const owner = liveProcess();
    plant(targetDir, { state: "started", pid: String(owner.pid), "pid-start": "" });
    expect(stderrLines(runRepair(targetDir, ["--plan"], RUNNING))).toContain(LIVE(owner.pid));
  });
});

describe("the finding is documented (#1988)", () => {
  it.each([
    ["docs/engine-events.md", "docs/engine-events.md"],
    ["ADR-0014", "docs/adr/0014-repair-mode-diagnosis-planning-and-execution.md"],
  ])("%s names update-unfinished", (_label, path) => {
    const text = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    expect(text).toContain("update-unfinished");
  });
});

describe("a live record raises the finding in any state (#1988, plain fix)", () => {
  it.each([
    ["backing-up"],
    ["backed-up"],
  ])("a live `%s` record with nothing else in the folder: update-unfinished and the running line", (state) => {
    const targetDir = makeFixture();
    const owner = liveProcess();
    plant(targetDir, { state, pid: String(owner.pid), "pid-start": owner.start });
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(runRepair(targetDir, ["--check"], RUNNING).stdout).toContain(FINDING);
    expect(stderrLines(result)).toContain(LIVE(owner.pid));
  });
});

describe("a stale record is not an unfinished update (#1988, plain fix: install.sh renames it aside)", () => {
  it("a `committed` record whose from-image is neither the live image nor the previous one: no finding", () => {
    const targetDir = makeFixture();
    plant(targetDir, { state: "committed", "from-image": `ghcr.io/tomlawesome/orbit@sha256:${"9".repeat(64)}`, "to-image": FIXTURE_IMAGE });
    expect(runRepair(targetDir, ["--check"], RUNNING).stdout).not.toContain("class=update-unfinished");
  });
});

describe("a pid= that is not a process number is dead (#1988, O)", () => {
  it.each([["empty", ""], ["non-numeric", "abc"], ["zero", "0"], ["eleven digits", "12345678901"], ["with a space", "12 34"]])(
    "`committed` with a pid that is %s: the dead record's guidance, never the running line",
    (_label, value) => {
      const targetDir = makeFixture();
      plant(targetDir, { state: "committed", pid: value });
      expect(runRepair(targetDir, ["--check"], RUNNING).stdout).toContain(FINDING);
      const text = stderrLines(runRepair(targetDir, ["--plan"], RUNNING)).join("\n");
      expect(text).toContain("did not finish");
      expect(text).not.toContain("An update is running");
      expect(text).not.toContain("(process )");
    },
  );

  it.each([["empty", ""], ["non-numeric", "abc"], ["zero", "0"], ["eleven digits", "12345678901"], ["with a space", "12 34"]])(
    "`backing-up` with a pid that is %s: no running line",
    (_label, value) => {
      const targetDir = makeFixture();
      plant(targetDir, { state: "backing-up", pid: value });
      const result = runRepair(targetDir, ["--plan"], RUNNING);
      expect(result.stdout).not.toContain("class=update-unfinished");
      expect(stderrLines(result).join("\n")).not.toContain("An update is running");
    },
  );
});

const MANAGED_PATHS = [
  "docker-compose.yml", "docker-compose.mail.yml", "docker-compose.kek-rotation.yml", "docker-compose.no-document-key.yml", "docker-compose.scanner-off.yml",
  ".env-orbit.example", "config/tika-config.json", "scripts/configure.sh", "scripts/installer-ui.sh", "scripts/backup.sh", "scripts/restore.sh", "scripts/repair.sh",
  "scripts/export-recovery-bundle.sh", "scripts/import-recovery-bundle.sh", "scripts/end-maintenance.sh", "update.sh", ".env-orbit", ".orbit-secrets", ".orbit-files",
];
/** Every managed path the folder has, copied into `original`, as a real engine copy holds them (restore-transaction deletes what the copy lacks). */
function copyManaged(dir, original) {
  for (const path of MANAGED_PATHS) {
    if (!existsSync(join(dir, path))) continue;
    mkdirSync(dirname(join(original, path)), { recursive: true });
    cpSync(join(dir, path), join(original, path), { recursive: true, preserveTimestamps: true });
  }
}

describe("an unmarked staging folder under a dead `committed` record: restore-transaction is the next step (#1988, M b)", () => {
  // The live files with a comment added: a copy that differs and is still a working configuration.
  const ENV_COMMENT = "# the files as the first run committed them\n";
  const COMPOSE_COMMENT = "# first run's copy\n";
  const GUIDANCE =
    "An update in this folder was stopped while it was writing its files. Repair puts them back as that update left them; then run the update again from this folder, which carries that update on or puts the previous version back.";
  function folderWithStaging() {
    const targetDir = makeFixture();
    plant(targetDir, { state: "committed" });
    const original = join(targetDir, ".orbit-install-staging.abc123", "rollback", "original");
    mkdirSync(original, { recursive: true, mode: 0o700 });
    for (const dir of [join(targetDir, ".orbit-install-staging.abc123"), join(targetDir, ".orbit-install-staging.abc123", "rollback"), original]) chmodSync(dir, 0o700);
    writeFileSync(join(original, "..", "original.whole"), "", { mode: 0o600 }); // #2010: a whole copy carries its completion sign.
    copyManaged(targetDir, original);
    writeFileSync(join(original, ".env-orbit"), readFileSync(join(targetDir, ".env-orbit"), "utf8").replace(/^ORBIT_IMAGE=.*$/mu, `ORBIT_IMAGE=${NEW_IMAGE}`) + ENV_COMMENT, { mode: 0o600 });
    writeFileSync(join(original, "docker-compose.yml"), readFileSync(join(targetDir, "docker-compose.yml"), "utf8") + COMPOSE_COMMENT);
    return targetDir;
  }

  it("--plan: update-unfinished stands, restore-transaction is planned, every other action is manual, and the guidance is the stopped-while-writing one", () => {
    const targetDir = folderWithStaging();
    chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(runRepair(targetDir, ["--check"], RUNNING).stdout).toContain(FINDING);
    expect(planned(result).some((line) => line.startsWith("plan action=restore-transaction"))).toBe(true);
    expect(planned(result).filter((line) => !line.startsWith("plan action=manual") && !line.startsWith("plan action=restore-transaction"))).toEqual([]);
    expect(stderrLines(result).join("\n")).toContain(GUIDANCE);
  });

  it("--execute: the files are back byte for byte, the staging folder is gone, the record is untouched, and update-unfinished still stands with the run-again guidance", () => {
    const targetDir = folderWithStaging();
    const record = join(targetDir, "orbit-install-backups", STAMP, "update-record");
    const recordBefore = readFileSync(record, "utf8");
    const envBefore = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    const composeBefore = readFileSync(join(targetDir, "docker-compose.yml"), "utf8");
    const result = runOwner(targetDir, { shims: privShims(targetDir, { root: false }), state: RUNNING, args: ["--execute", "--safe-only"], input: "y\n", capSeconds: 60 });
    expect(result.stdout + result.stderr).toContain("execute action=restore-transaction");
    expect(readFileSync(join(targetDir, ".env-orbit"), "utf8").replace(/^ORBIT_IMAGE=.*$/mu, `ORBIT_IMAGE=${FIXTURE_IMAGE}`)).toBe(envBefore + ENV_COMMENT);
    expect(readFileSync(join(targetDir, "docker-compose.yml"), "utf8")).toBe(composeBefore + COMPOSE_COMMENT);
    expect(existsSync(join(targetDir, ".orbit-install-staging.abc123"))).toBe(false);
    expect(readFileSync(record, "utf8")).toBe(recordBefore);
  });
});

describe("a staged copy whose .env-orbit names another image than the record's to-image (#1988, Q with M b)", () => {
  const OTHER = `ghcr.io/tomlawesome/orbit@sha256:${"7".repeat(64)}`;
  const mismatched = (change) => {
    const targetDir = makeFixture();
    plant(targetDir, { state: "committed" });
    const original = join(targetDir, ".orbit-install-staging.abc123", "rollback", "original");
    mkdirSync(original, { recursive: true, mode: 0o700 });
    writeFileSync(join(original, "..", "original.whole"), "", { mode: 0o600 }); // #2010: a whole copy carries its completion sign.
    copyManaged(targetDir, original);
    change(original);
    return targetDir;
  };
  it.each([
    ["names another image", (original) => writeFileSync(join(original, ".env-orbit"), `ORBIT_IMAGE=${OTHER}\n`, { mode: 0o600 })],
    ["has no ORBIT_IMAGE", (original) => writeFileSync(join(original, ".env-orbit"), "APP_URL=https://orbit.example.test\n", { mode: 0o600 })],
  ])("--plan: .env-orbit %s: no restore-transaction, every action manual, the finding's general guidance", (_label, change) => {
    const targetDir = mismatched(change);
    const before = treeSnapshot(targetDir);
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(runRepair(targetDir, ["--check"], RUNNING).stdout).toContain(FINDING);
    expect(planned(result).some((line) => line.startsWith("plan action=restore-transaction"))).toBe(false);
    expect(planned(result).length).toBeGreaterThan(0);
    expect(planned(result).filter((line) => !line.startsWith("plan action=manual"))).toEqual([]);
    const text = stderrLines(result).join("\n");
    expect(text).toContain("did not finish");
    expect(text).toContain("Run the update again from this folder");
    expect(text).not.toContain("was stopped while it was writing its files");
    expect(treeSnapshot(targetDir)).toEqual(before);
  });
});

describe("the update-unfinished guidance mentions a newer release (#1988, N)", () => {
  it.each(["committed", "started"])("a `%s` record: `If the update says a newer version has been released, run the command it prints.`", (state) => {
    const targetDir = makeFixture();
    plant(targetDir, { state });
    expect(stderrLines(runRepair(targetDir, ["--plan"], RUNNING)).join("\n")).toContain("If the update says a newer version has been released, run the command it prints.");
  });
});
