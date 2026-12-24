// #2028 (update dead ends), the forward run, Repair's side: in each no-way-back
// state, and for a dead forward record, Repair raises update-unfinished, holds
// every other action, and its line RF ends with the same command the update
// prints; R3's and R4's folders (and R2's where restore-transaction does not
// accept the copy) now give RF; R1 and R5 are unchanged. Written from the
// design note (sections 4 "The record", 5 "Repair, RF", 6 "Forward" and the
// "Repair:" line) alone, before the change; expected to fail until it is built.
//
// Fixtures: the forward fixture's no-way-back folders, each built from a real
// interrupted update and then put into a Repair fixture at the same paths
// (update-case6-2028-shapes.mjs's transplant); R1 to R5's folders built as the
// #2021 Repair suite builds them (its builders copied here, as they are local
// to that file).
//
// Choices made here, where the note gives no exact form:
// - RF is read by its fixed words; <phrase> is any text, so a folder's code is
//   not pinned here (the installer's suites pin the phrases). The
//   parenthetical `(<what the record says>)` is required where a usable record
//   stands and allowed elsewhere.
// - "Nothing started" and "unchanged" are as the case 6 Repair suite reads
//   them (no Compose up, start, create, restart or run; both containers still
//   stopped after `--execute --safe-only` confirmed with "y"; the Repair
//   harness's treeSnapshot of the whole folder).
// - A dead forward record is `state=forward step=files` with a pid no process
//   has, its to-version and to-image set, and no staging entry beside it.

import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { deadPid, makeGuard } from "./install-update-1988-fixture.mjs";
import { FIXTURE_IMAGE, makeFixture, runRepair, stderrLines, treeSnapshot } from "./repair-test-harness.mjs";
import { transplant } from "./update-case6-2028-shapes.mjs";
import { FOLDERS, NO_RECORD_SHAPES, buildTemplates } from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

beforeAll(buildTemplates);

const FINDING = "finding class=update-unfinished target=deployment severity=fail";
const STOPPED = { db: "stopped", app: "stopped" };
const RUNNING = { db: "running", app: "running" };
const STAMP = "20261127T101500Z";
const NEW_IMAGE = `ghcr.io/tomlawesome/orbit@sha256:${"c".repeat(64)}`;
const OTHER_IMAGE = `ghcr.io/tomlawesome/orbit@sha256:${"7".repeat(64)}`;
const STAGING = ".orbit-install-staging.abc123";

const escape = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** RF; `parenthetical` true requires `(<what the record says>)`, false allows it. */
const RF = ({ parenthetical }) =>
  new RegExp(
    `An update in this folder did not finish and can be neither carried on nor undone: .+${parenthetical ? " \\(.+\\)" : ""}\\. Repair's other actions stay held; keep Orbit stopped\\. The way out is to install the current release fresh over it: the previous version cannot be put back afterwards, your data is kept as it stands, and no backup is restored or removed\\. Run: ${escape("ORBIT_UPDATE_FORWARD=yes ./update.sh")}$`,
    "mu",
  );
// #2021's R1 and R5 (their fixed words), and the openings of R2, R3 and R4 that RF replaces.
const R1 = /An update in this folder did not finish and cannot be carried on: .+ Repair can set the unfinished update aside: nothing is deleted, its record and what it left are moved into .+, and the update and Repair's other actions work again\. Run: bash scripts\/repair\.sh --execute -/mu;
const R5 = /An update in this folder did not finish and cannot be carried on: .+ \S*\.orbit-install-staging\.abc123 holds a copy of files an update replaced, in rollback\/original, and it may be the only copy\. Move it out of this folder by hand and keep it, then run Repair again/mu;
const OLD_LINES = [/ stands in a shape Repair does not know, so the unfinished update is not set aside\./u, /putting the previous version back cannot be finished from its record: /u, / holds the previous version's files, so the unfinished update is not set aside while it stands\./u];

const planned = (result) => result.stdout.split("\n").filter((line) => line.startsWith("plan action="));
const startingCalls = (result) => result.argv.filter((line) => /^compose\b/u.test(line) && /(^|\s)(up|start|create|restart|run)(\s|$)/u.test(line));

/** Held with RF: the finding, only manual actions (one resolving it), RF said once, no old line, nothing offered. */
function expectRF(targetDir, state, { parenthetical }) {
  expect(runRepair(targetDir, ["--check"], state).stdout).toContain(FINDING);
  const result = runRepair(targetDir, ["--plan"], state);
  const plan = planned(result);
  expect(plan.some((line) => line.startsWith("plan action=manual resolves=update-unfinished")), plan.join("\n")).toBe(true);
  expect(plan.filter((line) => !line.startsWith("plan action=manual")), "every other action manual, nothing offered").toEqual([]);
  expect(result.stderr.match(new RegExp(RF({ parenthetical }).source, "gmu")) ?? [], `RF\n${result.stderr}`).toHaveLength(1);
  for (const old of OLD_LINES) expect(result.stderr, "not the line RF replaces").not.toMatch(old);
  return result;
}

// --- the forward fixture's folders, in a Repair fixture ------------------------------------

/**
 * #2028 review: with no usable record, RF leaves `(<what the record says>)` out (section 5), so the line names none of
 * a record's details: no parenthetical before "Repair's other actions", no dated folder's name, no version.
 */
function expectNoRecordDetails(result, targetDir) {
  const line = result.stderr.split("\n").find((text) => RF({ parenthetical: false }).test(text));
  expect(line, result.stderr).toBeDefined();
  expect(line, "no parenthetical").not.toMatch(/\)\. Repair's other actions stay held/u);
  const stamps = existsSync(join(targetDir, "orbit-install-backups")) ? readdirSync(join(targetDir, "orbit-install-backups")) : [];
  for (const stamp of stamps) expect(line, `no dated folder's name (${stamp})`).not.toContain(stamp);
  expect(line, "no version").not.toMatch(/\bv\d+\.\d+\.\d+\b/u);
  expect(line, "no record's fields").not.toMatch(/\b(state|step|to-version|to-image|from-image|backup)=/u);
}

function repairFolder(folder) {
  const targetDir = transplant(folder.build().dir, makeFixture());
  // A safe action that would be planned without the hold (as the case 6 Repair suite does).
  chmodSync(join(targetDir, ".orbit-secrets", "postgres-password"), 0o644);
  return targetDir;
}

describe("repair.sh: a no-way-back state (#2028 forward)", () => {
  it.each(FOLDERS.filter((folder) => folder.repairHolds !== false).map((folder) => [folder.id, folder.label, folder]))("%s: %s: update-unfinished, RF with the command, every other action manual, nothing started, unchanged", (_id, _label, folder) => {
    const targetDir = repairFolder(folder);
    const rfPlan = expectRF(targetDir, STOPPED, { parenthetical: folder.usable });
    if (!folder.usable) expectNoRecordDetails(rfPlan, targetDir);
    const before = treeSnapshot(targetDir);
    const result = runRepair(targetDir, ["--execute", "--safe-only"], { ...STOPPED, input: "y\n" });
    expect(result.stdout).not.toMatch(/^execute action=(?!manual)/mu);
    expect(startingCalls(result), stderrLines(result).join("\n")).toEqual([]);
    expect(result.stateOf("orbit-app")).toBe("stopped");
    expect(result.stateOf("orbit-db")).toBe("stopped");
    expect(treeSnapshot(targetDir)).toBe(before);
  });

  it("a dead forward record: update-unfinished, RF with the command", () => {
    const targetDir = makeFixture();
    plant(targetDir, { state: "forward", step: "files", pid: String(deadPid()), "pid-start": "1" });
    expectRF(targetDir, STOPPED, { parenthetical: true });
  });
});

// --- row 4 amended: a committed staging folder with no record, by its signs -------------------

describe("repair.sh: row 4 amended, a committed staging folder with no record (#2028 forward)", () => {
  const COMMITTED_LINE = `${STAGING} is marked committed by a completed install`;
  it.each(NO_RECORD_SHAPES.filter((shape) => !shape.forward).map((shape) => [shape.id, shape.label, shape]))(
    "%s: %s: no sign, so no RF: restore-transaction planned, and it fails with the 'is marked committed' line",
    (_id, _label, shape) => {
      const targetDir = transplant(shape.build().dir, makeFixture());
      // cpSync leaves these 0775; restore-transaction's 0700 check would refuse first (as the #1834 fixtures set them).
      for (const path of [[STAGING], [STAGING, "rollback"], [STAGING, "rollback", "original"]]) chmodSync(join(targetDir, ...path), 0o700);
      const plan = runRepair(targetDir, ["--plan"], STOPPED);
      expect(plan.stderr, "no RF").not.toContain("ORBIT_UPDATE_FORWARD=yes");
      expect(plan.stdout, "no update-unfinished").not.toContain(FINDING);
      expect(planned(plan).filter((line) => line.startsWith("plan action=restore-transaction ")), planned(plan).join("\n")).toHaveLength(1);
      const result = runRepair(targetDir, ["--execute", "--safe-only"], { ...STOPPED, input: "y\n" });
      expect(result.stdout, result.stderr).toMatch(/^execute action=restore-transaction .*result=failed/mu);
      expect(result.stderr).toContain(COMMITTED_LINE);
      expect(result.stderr, "no RF").not.toContain("ORBIT_UPDATE_FORWARD=yes");
      expect(existsSync(join(targetDir, STAGING, "committed")), "the staging folder left for the hand step").toBe(true);
      expect(existsSync(join(targetDir, STAGING, "rollback", "original")), "its copy kept").toBe(true);
    },
  );

  it("a staged <entry>.orbit-rollback.<digits> copy standing: the sign, so RF with the command and nothing offered", () => {
    const shape = NO_RECORD_SHAPES.find((entry) => entry.forward);
    const targetDir = transplant(shape.build().dir, makeFixture());
    const before = treeSnapshot(targetDir);
    expectNoRecordDetails(expectRF(targetDir, STOPPED, { parenthetical: false }), targetDir);
    expect(treeSnapshot(targetDir)).toBe(before);
  });
});

// --- #2021's folders (builders as in repair-set-update-aside-2021.test.mjs) ------------------

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
function plant(targetDir, fields, { stamp = STAMP, files = false, raw = null } = {}) {
  const folder = join(targetDir, "orbit-install-backups", stamp);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const backup = join(targetDir, "backups", "orbit-20261127-101500.tar");
  mkdirSync(join(targetDir, "backups"), { recursive: true });
  writeFileSync(backup, "fake Orbit backup bundle\n", { mode: 0o600 });
  const record = { "from-image": FIXTURE_IMAGE, "to-image": NEW_IMAGE, "to-version": "v1.2.0", backup, ...fields };
  const body = raw ?? `${Object.entries(record).map(([key, value]) => `${key}=${value}`).join("\n")}\n`;
  writeFileSync(join(folder, "update-record"), body, { mode: 0o600 });
  if (files) {
    mkdirSync(join(folder, "files", ".orbit-secrets"), { recursive: true });
    writeFileSync(join(folder, "files", ".env-orbit"), `ORBIT_IMAGE=${FIXTURE_IMAGE}\n`, { mode: 0o600 });
  }
  return { folder, backup };
}
function mark(folder, code = "files-copy") {
  writeFileSync(join(folder, "update-refused"), `record-sha256=${sha256(join(folder, "update-record"))}\nreason=${code}\nat=2026-11-27T10:20:00Z\n`, { mode: 0o600 });
}
function markedFolder({ fields = { state: "started" }, files = true, raw = null, code = "files-copy", staging = null } = {}) {
  const targetDir = makeFixture();
  const planted = plant(targetDir, fields, { files, raw });
  if (staging) staging(targetDir);
  mark(planted.folder, code);
  return targetDir;
}
function committedStaging({ original = false, signed = false } = {}) {
  return (targetDir) => {
    mkdirSync(join(targetDir, STAGING), { mode: 0o700 });
    writeFileSync(join(targetDir, STAGING, "committed"), "");
    if (original) {
      mkdirSync(join(targetDir, STAGING, "rollback", "original"), { recursive: true, mode: 0o700 });
      writeFileSync(join(targetDir, STAGING, "rollback", "original", ".env-orbit"), `ORBIT_IMAGE=${FIXTURE_IMAGE}\n`, { mode: 0o600 });
      if (signed) writeFileSync(join(targetDir, STAGING, "rollback", "original.whole"), "", { mode: 0o600 });
    }
  };
}
const MANAGED_PATHS = [
  "docker-compose.yml", "docker-compose.mail.yml", "docker-compose.kek-rotation.yml", "docker-compose.no-document-key.yml", "docker-compose.scanner-off.yml",
  ".env-orbit.example", "config/tika-config.json", "scripts/configure.sh", "scripts/installer-ui.sh", "scripts/backup.sh", "scripts/restore.sh", "scripts/repair.sh",
  "scripts/export-recovery-bundle.sh", "scripts/import-recovery-bundle.sh", "scripts/end-maintenance.sh", "update.sh", ".env-orbit", ".orbit-secrets", ".orbit-files",
];
function copyStaging({ image }) {
  return (targetDir) => {
    const original = join(targetDir, STAGING, "rollback", "original");
    mkdirSync(original, { recursive: true, mode: 0o700 });
    writeFileSync(join(targetDir, STAGING, "rollback", "original.whole"), "", { mode: 0o600 });
    for (const path of MANAGED_PATHS) {
      if (!existsSync(join(targetDir, path))) continue;
      mkdirSync(dirname(join(original, path)), { recursive: true });
      cpSync(join(targetDir, path), join(original, path), { recursive: true, preserveTimestamps: true });
    }
    writeFileSync(join(original, ".env-orbit"), `${readFileSync(join(targetDir, ".env-orbit"), "utf8").replace(/^ORBIT_IMAGE=.*$/mu, `ORBIT_IMAGE=${image}`)}# the files as the first run committed them\n`, { mode: 0o600 });
  };
}
const ROLLING_BACK = { state: "rolling-back", step: "files", reached: "started", "database-volume": "repairtest_orbit-db-data" };

describe("repair.sh: R3's, R4's and R2's no-way-back folders now give RF (#2028 forward)", () => {
  it.each([
    ["R3: two staging entries", () => markedFolder({ staging: (dir) => { mkdirSync(join(dir, STAGING, "rollback", "original.partial"), { recursive: true }); mkdirSync(join(dir, ".orbit-install-staging.def456", "rollback"), { recursive: true }); } }), true],
    ["R3: the rollback guard beside a record that does not say rolling-back", () => markedFolder({ staging: (dir) => makeGuard(dir) }), true],
    ["R3: a staging entry that is a file, not a folder", () => markedFolder({ staging: (dir) => writeFileSync(join(dir, STAGING), "not a folder\n") }), true],
    ["R3: a committed-marked staging folder with no rollback/original and no files/", () => markedFolder({ files: false, staging: committedStaging() }), true],
    ["R4: a stopped rollback with files/", () => markedFolder({ fields: ROLLING_BACK, code: "record-fields" }), true],
    ["R4: a stopped rollback with no files/", () => markedFolder({ fields: { ...ROLLING_BACK, step: "data", reached: "committed" }, files: false, code: "record-fields" }), true],
    [
      "R4: a stopped rollback whose record does not name its backup",
      () => markedFolder({ raw: `from-image=${FIXTURE_IMAGE}\nto-image=${NEW_IMAGE}\nstate=rolling-back\nstep=files\nreached=started\ndatabase-volume=repairtest_orbit-db-data\n`, code: "record-fields" }),
      false,
    ],
    ["R2: an unmarked staging copy restore-transaction does not accept (its .env-orbit names another image)", () => markedFolder({ fields: { state: "committed" }, files: false, staging: copyStaging({ image: OTHER_IMAGE }) }), true],
    ["S2: a `backed-up` record with files/ and an unmarked signed staging copy (its .env-orbit names the record's to-image)", () => markedFolder({ fields: { state: "backed-up" }, files: true, staging: copyStaging({ image: NEW_IMAGE }) }), true],
  ])("%s: RF with the command, not the old line, nothing offered, nothing moved", (_label, build, parenthetical) => {
    const targetDir = build();
    const before = treeSnapshot(targetDir);
    expectRF(targetDir, RUNNING, { parenthetical });
    expect(treeSnapshot(targetDir)).toBe(before);
  });
});

describe("repair.sh: R1 and R5 unchanged by the forward run (#2028 forward)", () => {
  it("R1: a marked `started` record with files/: the set aside is offered, no RF", () => {
    const targetDir = markedFolder();
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(result.stderr).toMatch(R1);
    expect(planned(result).filter((line) => line.startsWith("plan action=set-update-aside resolves=update-unfinished"))).toHaveLength(1);
    expect(result.stderr).not.toContain("ORBIT_UPDATE_FORWARD=yes");
  });

  it("R5: a usable record beside a committed-marked staging folder holding rollback/original: the hand move, no RF", () => {
    const targetDir = markedFolder({ staging: committedStaging({ original: true, signed: true }) });
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(result.stderr).toMatch(R5);
    expect(result.stderr).not.toContain("ORBIT_UPDATE_FORWARD=yes");
  });
});
