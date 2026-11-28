import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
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
//   the builder's. The `rolling-back` guidance is checked by the first sentence
//   of the update's refusal and the command for the recorded step; a live
//   record's by its exact line.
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
  const child = spawn("sleep", ["600"], { stdio: "ignore" });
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

  it.each([
    ["stop", "bash scripts/repair.sh --check"],
    ["files", "bash scripts/repair.sh --check"],
    ["containers", "bash scripts/repair.sh --check"],
    ["health", "bash scripts/repair.sh --check"],
  ])("a `rolling-back` record at step=%s: the interrupted-rollback sentence, and the command for that step", (step, command) => {
    const targetDir = makeFixture();
    plant(targetDir, { state: "rolling-back", step, reached: "started" });
    const text = guidance(runRepair(targetDir, ["--plan"], RUNNING));
    expect(text).toContain("The last update's rollback was interrupted.");
    expect(text).toContain(command);
  });

  it("a `rolling-back` record at step=data with a restore marker: the recover command", () => {
    const targetDir = makeFixture();
    plant(targetDir, { state: "rolling-back", step: "data", reached: "started" });
    writeFileSync(join(targetDir, ".orbit-restore-pending"), "restore in progress\n");
    const text = guidance(runRepair(targetDir, ["--plan"], RUNNING));
    expect(text).toContain("The last update's rollback was interrupted.");
    expect(text).toContain("bash scripts/restore.sh --recover");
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
