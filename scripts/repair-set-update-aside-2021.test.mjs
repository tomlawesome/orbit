// #2021 (an update that did not finish and cannot be carried on), Repair's side:
// sections B and C of the build specification and the Repair rows of its test
// list D. Written from the specification alone, before the change; expected to
// fail until it is built.
//
// Repair reads the marker the update leaves beside a record
// (`orbit-install-backups/<stamp>/update-refused`), judges the folder, and where
// it is safe offers one new dangerous-batch action, `set-update-aside`, behind
// the typed word `aside`, which renames the record and what it left into
// `<stamp>/set-aside/` and deletes nothing.
//
// Choices made here, where the specification gives no exact form:
// - Lines R1 to R5 and the C5 lines are searched for in stderr. What the
//   `<what the record says>` and `<destination>` parts hold is checked by
//   content (the record's path, state, to-version and backup; the set-aside
//   folder), not by separators.
// - The plan line is `plan action=set-update-aside resolves=update-unfinished`.
//   `--execute --safe-only` alone reports `execute action=set-update-aside
//   resolves=update-unfinished result=skipped`; a done dangerous batch ends
//   `dangerous result=complete done=1 failed=0 reason=none`; the wrong word three
//   times ends `dangerous result=refused ... reason=refused-by-operator` with
//   exit 6; no terminal and no machine prompts ends `reason=non-interactive`
//   with exit 6 (the existing typed-word exchange's documented grammar); a
//   stopped action ends `dangerous result=failed`.
// - "Stopped after each rename" cannot be made by killing Repair between two
//   renames, so each part-way state is built by hand: the items the named
//   renames would have moved are moved into `set-aside/` before the run.
// - "A rename that fails" is a `set-aside/` folder that does not allow new
//   entries (mode 0500); "a name already taken" is a `set-aside/files` that is
//   already there. Neither is checked for the system's reason text, only for the
//   path `set-aside` in the output.
// - The source guard finds the set-aside code as every shell function whose name
//   contains `aside`, and takes a standalone `rm` word outside full-line comments
//   as a violation. At least one such function must exist.
// - The new plan action and the typed-word run are given a folder with no other
//   safe action, so no safe-batch confirmation comes first.

import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { treeSnapshot as fullSnapshot } from "./install-test-support.mjs";
import { makeGuard } from "./install-update-1988-fixture.mjs";
import { runOwner } from "./repair-owner-fixtures.mjs";
import { privShims } from "./repair-priv-shims.mjs";
import { FIXTURE_IMAGE, makeFixture, runRepair, scratchDir, scriptsDir, treeSnapshot } from "./repair-test-harness.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

const RUNNING = { db: "running", app: "running" };
const STAMP = "20261127T101500Z";
const NEW_IMAGE = `ghcr.io/tomlawesome/orbit@sha256:${"c".repeat(64)}`;
const OTHER_IMAGE = `ghcr.io/tomlawesome/orbit@sha256:${"7".repeat(64)}`;
const STAGING = ".orbit-install-staging.abc123";
const FINDING = "finding class=update-unfinished target=deployment severity=fail";
const DATED = `orbit-install-backups/${STAMP}`;
const ASIDE = `${DATED}/set-aside`;
const escape = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const PHRASE = {
  "records-several": "more than one unfinished update's record stands",
  "record-fields": "its record's fields cannot be used",
  "files-copy": "its copy of the previous files is missing or is not the previous version's",
  "live-image": "the image this folder runs is not the one its record names",
  "staging-folder": "a staging folder stands in a shape no update leaves",
};
const TODAY = "Run the update again from this folder";
const OFFERED_WORDS = "Repair can set the unfinished update aside";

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

// --- the lines ---------------------------------------------------------------------------

const HEAD = (phrase) => `An update in this folder did not finish and cannot be carried on: ${escape(phrase)} \\((.*)\\)\\.`;
const R1 = (phrase) =>
  new RegExp(`${HEAD(phrase)} Repair can set the unfinished update aside: nothing is deleted, its record and what it left are moved into (.+), and the update and Repair's other actions work again\\. Run: bash scripts/repair\\.sh --execute --dangerous`, "u");
const R5 = (phrase, staging = STAGING) =>
  new RegExp(
    `${HEAD(phrase)} \\S*${escape(staging)} holds a copy of files an update replaced, in rollback/original, and it may be the only copy\\. Move it out of this folder by hand and keep it, then run Repair again: it can then set the unfinished update aside\\. Repair's other actions stay held\\.`,
    "u",
  );
// #2028 forward: R2 (where restore-transaction does not accept the copy), R3 and R4 are no-way-back states, line RF;
// `phrase` and `says` are patterns; `says` is matched inside the parenthetical. A stopped rollback's phrase is the
// update's rollback-stopped one; R3's names the staging entries as the update's staging-unknown phrase does.
const ROLLBACK_STOPPED = "putting the previous version back was interrupted and cannot be finished from its record";
const RF = (phrase, says = ".*") =>
  new RegExp(
    `An update in this folder did not finish and can be neither carried on nor undone: ${phrase} \\((${says})\\)\\. Repair's other actions stay held; keep Orbit stopped\\. The way out is to install the current release fresh over it: the previous version cannot be put back afterwards, your data is kept as it stands, and no backup is restored or removed\\. Run: ORBIT_UPDATE_FORWARD=yes \\./update\\.sh$`,
    "mu",
  );

// --- fixtures ------------------------------------------------------------------------------

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const planned = (result) => result.stdout.split("\n").filter((line) => line.startsWith("plan action="));
const offering = (result) => planned(result).filter((line) => line.startsWith("plan action=set-update-aside resolves=update-unfinished"));

/** A record in a dated folder, with its backup, and optionally files/ and a body that is not a record. */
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
  return { folder, backup, record: join(folder, "update-record") };
}
/** The marker an update's refusal leaves, planted beside (or, `where` "set-aside", inside set-aside/ beside) the record. */
function mark(folder, { code = "files-copy", hash, where = "top", lines } = {}) {
  const home = where === "top" ? folder : join(folder, "set-aside");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const text = lines ?? [`record-sha256=${hash ?? sha256(join(folder, "update-record"))}`, `reason=${code}`, "at=2026-11-27T10:20:00Z"];
  const path = join(home, "update-refused");
  writeFileSync(path, `${text.join("\n")}\n`, { mode: 0o600 });
  return path;
}

/** A folder with a marked record (`started` by default, with files/) and optionally a staging entry. */
function markedFolder({ fields = { state: "started" }, files = true, raw = null, code = "files-copy", staging = null, stamp = STAMP } = {}) {
  const targetDir = makeFixture();
  const planted = plant(targetDir, fields, { files, raw, stamp });
  if (staging) staging(targetDir);
  mark(planted.folder, { code });
  return { targetDir, ...planted };
}

// Staging entries.
function unfinishedCopy(targetDir) {
  mkdirSync(join(targetDir, STAGING, "rollback", "original.partial"), { recursive: true, mode: 0o700 });
  writeFileSync(join(targetDir, STAGING, "rollback", "original.partial", "docker-compose.yml"), "services: {}\n");
}
function noRollbackEntry(targetDir) {
  mkdirSync(join(targetDir, STAGING, "new"), { recursive: true, mode: 0o700 });
  writeFileSync(join(targetDir, STAGING, "new", "docker-compose.yml"), "services: {}\n");
  writeFileSync(join(targetDir, STAGING, "notes"), "left by the engine\n");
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
/** An unmarked staging folder with a whole copy of every managed path; `.env-orbit` there names `image`; `signed` writes the sign (#2010). */
function copyStaging({ image = NEW_IMAGE, signed = true } = {}) {
  return (targetDir) => {
    const staging = join(targetDir, STAGING);
    const original = join(staging, "rollback", "original");
    mkdirSync(original, { recursive: true, mode: 0o700 });
    for (const dir of [staging, join(staging, "rollback"), original]) chmodSync(dir, 0o700);
    if (signed) writeFileSync(join(staging, "rollback", "original.whole"), "", { mode: 0o600 });
    for (const path of MANAGED_PATHS) {
      if (!existsSync(join(targetDir, path))) continue;
      mkdirSync(dirname(join(original, path)), { recursive: true });
      cpSync(join(targetDir, path), join(original, path), { recursive: true, preserveTimestamps: true });
    }
    writeFileSync(join(original, ".env-orbit"), `${readFileSync(join(targetDir, ".env-orbit"), "utf8").replace(/^ORBIT_IMAGE=.*$/mu, `ORBIT_IMAGE=${image}`)}# the files as the first run committed them\n`, { mode: 0o600 });
  };
}

/** `--execute --dangerous` with the typed word given on stdin (machine prompts: one answer per line). */
const dangerous = (targetDir, input, { args = ["--execute", "--dangerous"], env = { ORBIT_REPAIR_PROMPTS: "machine" } } = {}) => runRepair(targetDir, args, { ...RUNNING, env, input });

const plan = (targetDir) => runRepair(targetDir, ["--plan"], RUNNING);

/** Offered: the plan names the action once, the finding stands, and R1 is said with this record's facts. */
function expectOffered(folderInfo, { code = "files-copy" } = {}) {
  const result = plan(folderInfo.targetDir);
  expect(runRepair(folderInfo.targetDir, ["--check"], RUNNING).stdout).toContain(FINDING);
  expect(offering(result), result.stdout).toHaveLength(1);
  expect(result.stderr).toMatch(R1(PHRASE[code]));
  expect(planned(result).filter((line) => !line.startsWith("plan action=manual") && !line.startsWith("plan action=set-update-aside"))).toEqual([]);
  return result;
}
/** Not offered: the line, no new action, no word given moves anything. */
function expectNotOffered(targetDir, line) {
  const before = treeSnapshot(targetDir);
  const result = plan(targetDir);
  expect(result.stderr, result.stderr).toMatch(line);
  expect(offering(result)).toEqual([]);
  expect(result.stderr).not.toContain(OFFERED_WORDS);
  expect(planned(result).filter((entry) => !entry.startsWith("plan action=manual"))).toEqual([]);
  expect(runRepair(targetDir, ["--check"], RUNNING).stdout).toContain(FINDING);
  const run = dangerous(targetDir, "aside\n");
  expect(run.stdout).not.toContain("set-update-aside");
  expect(treeSnapshot(targetDir)).toBe(before);
}

// --- B1: when a marker applies ---------------------------------------------------------------

describe("repair.sh: when a marker applies (#2021 B1)", () => {
  it("no marker: today's line, nothing new offered", () => {
    const targetDir = makeFixture();
    plant(targetDir, { state: "started" }, { files: true });
    const result = plan(targetDir);
    expect(result.stderr).toContain(TODAY);
    expect(result.stderr).not.toContain(OFFERED_WORDS);
    expect(offering(result)).toEqual([]);
    expect(planned(result).some((line) => line.startsWith("plan action=manual resolves=update-unfinished"))).toBe(true);
  });

  const wrong = [
    ["a hash that is another record's", (folder) => mark(folder, { hash: createHash("sha256").update("another record\n").digest("hex") })],
    ["a hash that is too short", (folder) => mark(folder, { hash: "abc123" })],
    ["only two lines", (folder) => mark(folder, { lines: [`record-sha256=${sha256(join(folder, "update-record"))}`, "reason=files-copy"] })],
    ["a fourth line", (folder) => mark(folder, { lines: [`record-sha256=${sha256(join(folder, "update-record"))}`, "reason=files-copy", "at=2026-11-27T10:20:00Z", "extra=1"] })],
    ["a reason no update writes", (folder) => mark(folder, { code: "made-up-reason" })],
    ["a reason that is no longer a code (`record-unreadable`)", (folder) => mark(folder, { code: "record-unreadable" })],
    [
      "a link to a good marker",
      (folder) => {
        const target = mark(folder);
        const elsewhere = join(folder, "good-marker");
        renameSync(target, elsewhere);
        symlinkSync(elsewhere, target);
      },
    ],
    [
      "a folder",
      (folder) => {
        mkdirSync(join(folder, "update-refused"));
        writeFileSync(join(folder, "update-refused", "keep"), "x\n");
      },
    ],
  ];
  it.each(wrong)("a marker that is %s: today's line, the file left alone", (_label, shape) => {
    const targetDir = makeFixture();
    const { folder } = plant(targetDir, { state: "started" }, { files: true });
    shape(folder);
    const before = treeSnapshot(targetDir);
    const result = plan(targetDir);
    expect(result.stderr).toContain(TODAY);
    expect(result.stderr).not.toContain(OFFERED_WORDS);
    expect(offering(result)).toEqual([]);
    expect(treeSnapshot(targetDir)).toBe(before);
  });

  it("a good marker, then the record changes: the hash no longer matches, today's line", () => {
    const { targetDir, record } = markedFolder();
    writeFileSync(record, `${readFileSync(record, "utf8")}note=changed after the refusal\n`);
    const result = plan(targetDir);
    expect(result.stderr).toContain(TODAY);
    expect(offering(result)).toEqual([]);
  });

  it("a marker inside set-aside/ (a set aside that was begun) applies", () => {
    const targetDir = makeFixture();
    const { folder } = plant(targetDir, { state: "started" }, { files: true });
    mark(folder, { where: "set-aside" });
    expectOffered({ targetDir });
  });
});

// --- B2, B4, B5: offered ------------------------------------------------------------------------

describe("repair.sh: a marked record is offered the set aside (#2021 B2, B4, B5)", () => {
  it.each([
    ["started", { state: "started" }, true],
    ["committed", { state: "committed" }, true],
    ["backing-up", { state: "backing-up" }, false],
    ["backed-up", { state: "backed-up" }, true],
    ["started with no files/", { state: "started" }, false],
  ])("a `%s` record, no staging entry: update-unfinished, the plan action and R1 with the record's facts", (_label, fields, files) => {
    const folderInfo = markedFolder({ fields, files });
    const result = expectOffered(folderInfo);
    const says = R1(PHRASE["files-copy"]).exec(result.stderr);
    expect(says[1]).toContain(`${DATED}/update-record`);
    expect(says[1]).toContain(fields.state);
    expect(says[1]).toContain("v1.2.0");
    expect(says[1]).toContain(folderInfo.backup);
    expect(says[2]).toContain(`${ASIDE}`);
  });

  it.each(Object.keys(PHRASE))("reason %s: R1 says that reason's phrase", (code) => {
    expectOffered(markedFolder({ code }), { code });
  });

  it.each([
    ["an unfinished copy (no file was changed)", unfinishedCopy, true],
    ["a real folder with no committed entry and no rollback entry", noRollbackEntry, true],
    ["a committed folder with no rollback/original, files/ holding the copy", committedStaging(), true],
  ])("a staging entry that is %s: offered", (_label, staging, files) => {
    expectOffered(markedFolder({ staging, files }));
  });

  it("a record that does not give its to-version or its backup: offered; the line says `not given` for each", () => {
    const raw = `from-image=${FIXTURE_IMAGE}\nto-image=${NEW_IMAGE}\nstate=started\n`;
    const result = expectOffered(markedFolder({ raw, files: true }));
    const says = R1(PHRASE["files-copy"]).exec(result.stderr)[1];
    expect(says).toContain("not given");
    expect(says).not.toContain("not readable");
  });

  it("two marked records: each is reported, the action is offered, and each is named", () => {
    const targetDir = makeFixture();
    const first = plant(targetDir, { state: "started" }, { files: true });
    const second = plant(targetDir, { state: "committed" }, { files: true, stamp: "20261126T090000Z" });
    mark(first.folder);
    mark(second.folder, { code: "live-image" });
    const result = plan(targetDir);
    expect(offering(result).length).toBeGreaterThan(0);
    expect(result.stderr).toContain("orbit-install-backups/20261126T090000Z/update-record");
    expect(result.stderr).toContain(`${DATED}/update-record`);
    expect(result.stderr.match(/cannot be carried on:/gu)?.length).toBeGreaterThanOrEqual(2);
  });
});

// --- B3, B4: not offered --------------------------------------------------------------------------

describe("repair.sh: where the set aside is not offered (#2021 B3, B4)", () => {
  it.each([
    ["a rolling-back record with files/", { state: "rolling-back", step: "files", reached: "started", "database-volume": "repairtest_orbit-db-data" }, true],
    ["a rolling-back record with no files/", { state: "rolling-back", step: "data", reached: "committed", "database-volume": "repairtest_orbit-db-data" }, false],
  ])("%s (a stopped rollback): RF naming the backup, nothing offered, nothing moved (#2028 forward: was R4)", (_label, fields, files) => {
    const folderInfo = markedFolder({ fields, files, code: "record-fields" });
    expectNotOffered(folderInfo.targetDir, RF(escape(ROLLBACK_STOPPED), `.*, backup ${escape(folderInfo.backup)}`));
  });

  it("a rolling-back record that does not name its backup: RF, and what the record says gives its backup as not given (#2028 forward: was R4)", () => {
    const folderInfo = markedFolder({ raw: `from-image=${FIXTURE_IMAGE}\nto-image=${NEW_IMAGE}\nstate=rolling-back\nstep=files\nreached=started\ndatabase-volume=repairtest_orbit-db-data\n`, files: true, code: "record-fields" });
    expectNotOffered(folderInfo.targetDir, RF(escape(ROLLBACK_STOPPED), ".*, backup not given"));
  });

  it("an unmarked staging copy restore-transaction does not accept (its .env-orbit names another image): RF (#2028 forward: was R2)", () => {
    const folderInfo = markedFolder({ fields: { state: "committed" }, files: false, staging: copyStaging({ image: OTHER_IMAGE }) });
    expectNotOffered(folderInfo.targetDir, RF(escape(PHRASE["files-copy"])));
  });

  it.each([
    ["signed", true],
    ["unsigned", false],
  ])("a committed-marked staging folder that holds rollback/original, %s: R5, nothing moved", (_label, signed) => {
    const folderInfo = markedFolder({ staging: committedStaging({ original: true, signed }) });
    expectNotOffered(folderInfo.targetDir, R5(PHRASE["files-copy"]));
  });

  // Review round 1: B4 says "no rollback/original in any form" for the committed-marked shape. The forms the
  // installer knows (original, original.whole, original.partial): `original` is tested above.
  it.each([
    ["rollback/original.whole (the sign alone)", (staging) => writeFileSync(join(staging, "rollback", "original.whole"), "", { mode: 0o600 })],
    [
      "rollback/original.partial",
      (staging) => {
        mkdirSync(join(staging, "rollback", "original.partial"), { recursive: true, mode: 0o700 });
        writeFileSync(join(staging, "rollback", "original.partial", ".env-orbit"), `ORBIT_IMAGE=${FIXTURE_IMAGE}\n`, { mode: 0o600 });
      },
    ],
  ])("a committed-marked staging folder that still holds a copy as %s: R5, nothing offered, nothing moved", (_label, addCopy) => {
    const folderInfo = markedFolder({
      staging: (targetDir) => {
        committedStaging()(targetDir);
        mkdirSync(join(targetDir, STAGING, "rollback"), { recursive: true, mode: 0o700 });
        addCopy(join(targetDir, STAGING));
      },
    });
    expectNotOffered(folderInfo.targetDir, R5(PHRASE["files-copy"]));
  });

  it("two staging entries: RF (#2028 forward: was R3)", () => {
    const folderInfo = markedFolder({
      staging: (targetDir) => {
        unfinishedCopy(targetDir);
        mkdirSync(join(targetDir, ".orbit-install-staging.def456", "rollback"), { recursive: true, mode: 0o700 });
      },
    });
    expectNotOffered(folderInfo.targetDir, RF(`\\S*\\.orbit-install-staging\\.\\w+, \\S*\\.orbit-install-staging\\.\\w+ stand in a shape no update leaves`));
  });

  it("the rollback guard beside a record that does not say rolling-back: RF (#2028 forward: was R3)", () => {
    const folderInfo = markedFolder({ staging: (targetDir) => makeGuard(targetDir) });
    expectNotOffered(folderInfo.targetDir, RF(`\\S*\\.orbit-install-staging\\.rollback stand in a shape no update leaves`));
  });

  it("a staging entry that is a file, not a folder: RF (#2028 forward: was R3)", () => {
    const folderInfo = markedFolder({ staging: (targetDir) => writeFileSync(join(targetDir, STAGING), "not a folder\n") });
    expectNotOffered(folderInfo.targetDir, RF(`\\S*${escape(STAGING)} stand in a shape no update leaves`));
  });

  it("a committed-marked staging folder with no rollback/original and no files/ for the record: RF (the copy is nowhere; #2028 forward: was R3)", () => {
    const folderInfo = markedFolder({ files: false, staging: committedStaging() });
    expectNotOffered(folderInfo.targetDir, RF(`\\S*${escape(STAGING)} stand in a shape no update leaves`));
  });

  it("a record whose process is running: the running line, nothing new offered", () => {
    const targetDir = makeFixture();
    const owner = liveProcess();
    const { folder } = plant(targetDir, { state: "started", pid: String(owner.pid), "pid-start": owner.start }, { files: true });
    mark(folder);
    const result = plan(targetDir);
    expect(result.stderr).toContain(`An update is running in this folder (process ${owner.pid}); wait for it to finish.`);
    expect(result.stderr).not.toContain(OFFERED_WORDS);
    expect(offering(result)).toEqual([]);
  });

  it("a restore journal stands: Repair's existing lines, nothing new offered", () => {
    const folderInfo = markedFolder();
    mkdirSync(join(folderInfo.targetDir, "backups", ".orbit-restore"), { recursive: true });
    writeFileSync(join(folderInfo.targetDir, "backups", ".orbit-restore", "restore.journal"), "journal\n");
    const result = plan(folderInfo.targetDir);
    expect(runRepair(folderInfo.targetDir, ["--check"], RUNNING).stdout).toContain("class=restore-unfinished");
    expect(result.stderr).not.toContain(OFFERED_WORDS);
    expect(offering(result)).toEqual([]);
  });

  /** The plan and the words of the same folder with and without the marker (paths made alike). */
  function twin(make) {
    const run = (marked) => {
      const targetDir = makeFixture();
      const { folder } = make(targetDir);
      if (marked) mark(folder);
      const result = plan(targetDir);
      return { plan: planned(result), stderr: result.stderr.replaceAll(targetDir, "<dir>"), stdout: result.stdout };
    };
    return { without: run(false), with: run(true) };
  }

  it("a signed unmarked copy that restore-transaction accepts: today's action is planned, set aside is not offered", () => {
    const { without, with: marked } = twin((targetDir) => {
      const planted = plant(targetDir, { state: "committed" });
      copyStaging()(targetDir);
      return planted;
    });
    expect(without.plan.some((line) => line.startsWith("plan action=restore-transaction"))).toBe(true);
    expect(marked.plan).toEqual(without.plan);
    expect(marked.stderr).not.toContain(OFFERED_WORDS);
    expect(marked.stdout).not.toContain("set-update-aside");
  });

  it("the old-layout unsigned copy: today's lines and actions, unchanged by the marker", () => {
    const { without, with: marked } = twin((targetDir) => {
      const planted = plant(targetDir, { state: "committed" });
      copyStaging({ signed: false })(targetDir);
      return planted;
    });
    expect(marked.plan).toEqual(without.plan);
    expect(marked.stderr).toEqual(without.stderr);
    expect(marked.stdout).not.toContain("set-update-aside");
  });
});

// --- F.2, F.3: a record this account cannot read -------------------------------------------------------

describe("repair.sh: a record this account cannot read (#2021 F.2, F.3)", () => {
  const RU = new RegExp(
    `An update in this folder did not finish, and its record, \\S*${escape(DATED)}/update-record\\S*, cannot be read by this account, so Repair cannot tell whether that update is still running\\. Run the update as the account that made the record, or make that file readable by the account that runs the update; then run the update again\\. Repair's other actions stay held\\.`,
    "u",
  );
  const asUser = it.skipIf(process.getuid?.() === 0);

  /** Run `check` with the first record at mode 000; the mode is restored whatever happens, so the folder can be cleaned up. */
  function unreadable(record, check) {
    chmodSync(record, 0o000);
    try {
      check();
    } finally {
      chmodSync(record, 0o600);
    }
  }

  asUser("a mode-000 record: update-unfinished, line RU, no other action planned, no set aside offered", () => {
    const targetDir = makeFixture();
    const { record } = plant(targetDir, { state: "started" }, { files: true });
    unreadable(record, () => expectNotOffered(targetDir, RU));
  });

  asUser("a mode-000 record with a well-formed marker beside it: the same", () => {
    const targetDir = makeFixture();
    const { folder, record } = plant(targetDir, { state: "started" }, { files: true });
    mark(folder);
    unreadable(record, () => expectNotOffered(targetDir, RU));
  });

  asUser("a mode-000 record, and a readable, properly marked record in another dated folder that would otherwise be offered: the same", () => {
    const targetDir = makeFixture();
    const { record } = plant(targetDir, { state: "started" }, { files: true });
    const other = plant(targetDir, { state: "committed" }, { files: true, stamp: "20261126T090000Z" });
    mark(other.folder, { code: "live-image" });
    unreadable(record, () => expectNotOffered(targetDir, RU));
  });
});

// --- pinned: restore-transaction today -------------------------------------------------------------------

describe("repair.sh: restore-transaction and a committed-marked folder that holds rollback/original (#2021 B4, pinned as today)", () => {
  it.each([
    ["signed", true],
    ["unsigned", false],
  ])("%s: --execute --safe-only changes nothing", (_label, signed) => {
    const targetDir = makeFixture();
    plant(targetDir, { state: "committed" }, { files: true });
    committedStaging({ original: true, signed })(targetDir);
    const before = treeSnapshot(targetDir);
    const result = runOwner(targetDir, { shims: privShims(targetDir, { root: false }), state: RUNNING, args: ["--execute", "--safe-only"], input: "y\n" });
    expect(result.stdout + result.stderr).not.toMatch(/execute action=restore-transaction \S+ result=done/u);
    expect(treeSnapshot(targetDir)).toBe(before);
  });
});

// --- offered afterwards ----------------------------------------------------------------------------------

describe("repair.sh: offered once the staging entry is out of the way (#2021 D)", () => {
  it("restore-transaction has run on the signed unmarked copy: the set aside is offered", () => {
    const targetDir = makeFixture();
    const { folder } = plant(targetDir, { state: "committed" });
    copyStaging()(targetDir);
    mark(folder);
    const first = runOwner(targetDir, { shims: privShims(targetDir, { root: false }), state: RUNNING, args: ["--execute", "--safe-only"], input: "y\n" });
    expect(first.stdout + first.stderr).toContain("execute action=restore-transaction");
    expect(existsSync(join(targetDir, STAGING))).toBe(false);
    expectOffered({ targetDir });
  });

  it.each([
    ["a committed-marked folder holding rollback/original, signed", committedStaging({ original: true, signed: true })],
    ["the same, unsigned", committedStaging({ original: true, signed: false })],
    ["the old-layout copy", copyStaging({ signed: false })],
  ])("%s moved out by hand: the set aside is offered", (_label, staging) => {
    const folderInfo = markedFolder({ staging, files: false });
    expect(offering(plan(folderInfo.targetDir))).toEqual([]);
    renameSync(join(folderInfo.targetDir, STAGING), join(scratchDir("orbit-moved-by-hand-"), "kept"));
    expectOffered(folderInfo);
  });
});

// --- C1: consent ------------------------------------------------------------------------------------------

describe("repair.sh: the typed word and what changes nothing (#2021 C1)", () => {
  it("--check, --plan and --execute --safe-only change nothing; the last reports the action skipped", () => {
    const folderInfo = markedFolder({ staging: unfinishedCopy });
    const before = treeSnapshot(folderInfo.targetDir);
    expect(runRepair(folderInfo.targetDir, ["--check"], RUNNING).stdout).toContain(FINDING);
    expect(treeSnapshot(folderInfo.targetDir)).toBe(before);
    expect(offering(plan(folderInfo.targetDir))).toHaveLength(1);
    expect(treeSnapshot(folderInfo.targetDir)).toBe(before);
    const safeOnly = runRepair(folderInfo.targetDir, ["--execute", "--safe-only"], { ...RUNNING, input: "y\n" });
    expect(safeOnly.stdout).toContain("execute action=set-update-aside resolves=update-unfinished result=skipped");
    expect(treeSnapshot(folderInfo.targetDir)).toBe(before);
  });

  it("the wrong word three times: three prompts, the batch refused with exit 6, nothing changed", () => {
    const folderInfo = markedFolder({ staging: unfinishedCopy });
    const before = treeSnapshot(folderInfo.targetDir);
    const result = dangerous(folderInfo.targetDir, "wrong\nnope\n\n");
    expect(result.stdout).toContain("prompt field=action-word kind=typed-word required=true attempt=3");
    expect(result.stdout).toContain("reason=refused-by-operator");
    expect(result.status).toBe(6);
    expect(treeSnapshot(folderInfo.targetDir)).toBe(before);
  });

  it("no terminal and no machine prompts: refused as non-interactive with exit 6, nothing changed", () => {
    const folderInfo = markedFolder({ staging: unfinishedCopy });
    const before = treeSnapshot(folderInfo.targetDir);
    const result = dangerous(folderInfo.targetDir, "aside\n", { env: {} });
    expect(result.stdout).toContain("dangerous result=refused done=0 failed=0 reason=non-interactive");
    expect(result.status).toBe(6);
    expect(treeSnapshot(folderInfo.targetDir)).toBe(before);
  });

  it("the word `aside` alone completes it: no checkpoint and no passphrase is asked for", () => {
    const folderInfo = markedFolder({ staging: unfinishedCopy });
    const result = dangerous(folderInfo.targetDir, "aside\n");
    expect(result.stdout, result.stderr).toContain("prompt field=action-word kind=typed-word required=true attempt=1");
    expect(result.stdout).not.toContain("checkpoint-passphrase");
    expect(result.stdout).toContain("dangerous result=complete done=1 failed=0 reason=none");
    expect(result.status).toBe(0);
  });
});

// --- C2, C5: what moves and what is said -------------------------------------------------------------------------

/** Where each moved path goes, as a map over a before-snapshot (keys as treeSnapshot makes them). */
function expectedAfter(before) {
  const moves = [
    [STAGING, `${ASIDE}/${STAGING}`],
    [`${DATED}/files`, `${ASIDE}/files`],
    [`${DATED}/resume-files`, `${ASIDE}/resume-files`],
    [`${DATED}/update-refused`, `${ASIDE}/update-refused`],
    [`${DATED}/update-record`, `${ASIDE}/update-record`],
  ];
  const expected = {};
  for (const [key, value] of Object.entries(before)) {
    const move = moves.find(([from]) => key === from || key.startsWith(`${from}/`));
    expected[move ? `${move[1]}${key.slice(move[0].length)}` : key] = value;
  }
  expected[`${ASIDE}/`] = "700";
  return { expected, old: moves.map(([from]) => from) };
}
function expectMovedWholly(targetDir, before) {
  const after = fullSnapshot(targetDir);
  const { expected, old } = expectedAfter(before);
  expect(Object.fromEntries(Object.keys(expected).map((key) => [key, after[key]])), "every item is in set-aside/ byte for byte, nothing deleted").toEqual(expected);
  expect(Object.keys(after).filter((key) => old.some((from) => key === from || key.startsWith(`${from}/`))), "nothing left where it was").toEqual([]);
}

describe("repair.sh: the set aside moves everything and deletes nothing (#2021 C2, C5)", () => {
  it("with `aside`: the staging entry, files/, the marker and the record are in set-aside/, byte for byte; nothing else moved", () => {
    const folderInfo = markedFolder({ staging: unfinishedCopy });
    const before = fullSnapshot(folderInfo.targetDir);
    const result = dangerous(folderInfo.targetDir, "aside\n");
    expect(result.status, result.stderr).toBe(0);
    expectMovedWholly(folderInfo.targetDir, before);
  });

  it("with a committed-marked staging folder and the copy already in files/: moved the same way", () => {
    const folderInfo = markedFolder({ staging: committedStaging() });
    const before = fullSnapshot(folderInfo.targetDir);
    const result = dangerous(folderInfo.targetDir, "aside\n");
    expect(result.status, result.stderr).toBe(0);
    expectMovedWholly(folderInfo.targetDir, before);
  });

  it("with no staging entry and no files/: the marker and the record move", () => {
    const folderInfo = markedFolder({ files: false });
    const before = fullSnapshot(folderInfo.targetDir);
    expect(dangerous(folderInfo.targetDir, "aside\n").status).toBe(0);
    expectMovedWholly(folderInfo.targetDir, before);
  });

  it("two marked records: each goes into its own dated folder's set-aside/", () => {
    const targetDir = makeFixture();
    const first = plant(targetDir, { state: "started" }, { files: true });
    const second = plant(targetDir, { state: "started" }, { files: true, stamp: "20261126T090000Z" });
    mark(first.folder);
    mark(second.folder, { code: "live-image" });
    const before = fullSnapshot(targetDir);
    const result = dangerous(targetDir, "aside\n");
    expect(result.status, result.stderr).toBe(0);
    for (const stamp of [STAMP, "20261126T090000Z"]) {
      const dated = join(targetDir, "orbit-install-backups", stamp);
      expect(existsSync(join(dated, "update-record")), `${stamp}'s record moved`).toBe(false);
      expect(existsSync(join(dated, "set-aside", "update-record")), `${stamp}'s record is in its set-aside/`).toBe(true);
      expect(readFileSync(join(dated, "set-aside", "update-record"), "utf8")).toBe(Buffer.from(before[`orbit-install-backups/${stamp}/update-record`].split(":")[1], "base64").toString("utf8"));
      expect(existsSync(join(dated, "set-aside", "files", ".env-orbit"))).toBe(true);
      expect(existsSync(join(dated, "set-aside", "update-refused"))).toBe(true);
    }
  });

  it("after it, Repair says the five things in order", () => {
    const folderInfo = markedFolder({ fields: { state: "started", "to-image": FIXTURE_IMAGE }, staging: unfinishedCopy });
    const result = dangerous(folderInfo.targetDir, "aside\n");
    const said = result.stderr;
    const first = said.search(/Orbit repair: the unfinished update was set aside; nothing was deleted\. Its record and what it left are in \S*orbit-install-backups\/[0-9TZ]+\/set-aside\.?/u);
    const data = said.indexOf("Orbit's data may already have been changed by the newer version; the record cannot tell.");
    const next = said.indexOf("Next: run the update from this folder. It starts fresh, takes its own backup, and either finishes or puts everything back.");
    expect(first, said).toBeGreaterThanOrEqual(0);
    expect(data).toBeGreaterThan(first);
    expect(next).toBeGreaterThan(data);
    const image = said.slice(first, data);
    expect(image, "the image the folder runs now").toContain(FIXTURE_IMAGE);
    expect(image, "the version, when the image is the record's to-image").toContain("v1.2.0");
    expect(said.slice(data, next), "where the backup is").toContain(folderInfo.backup);
  });

  it("the version is not said when the folder's image is not the record's to-image; a record with no backup says so", () => {
    const folderInfo = markedFolder({ fields: { state: "started", backup: null }, staging: unfinishedCopy });
    const record = folderInfo.record;
    writeFileSync(record, readFileSync(record, "utf8").split("\n").filter((line) => line !== "" && !line.startsWith("backup=")).join("\n") + "\n");
    mark(folderInfo.folder);
    const result = dangerous(folderInfo.targetDir, "aside\n");
    const said = result.stderr;
    const first = said.indexOf("Orbit repair: the unfinished update was set aside");
    const data = said.indexOf("Orbit's data may already have been changed");
    expect(first).toBeGreaterThanOrEqual(0);
    expect(said.slice(first, data)).toContain(FIXTURE_IMAGE);
    expect(said.slice(first, data)).not.toContain("v1.2.0");
    expect(said.slice(data)).toMatch(/does not name/u);
  });
});

// --- C3, C4: a stop part-way ------------------------------------------------------------------------------------

describe("repair.sh: a stop part-way (#2021 C3, C4)", () => {
  const setAsideBy = (targetDir, names) => {
    const aside = join(targetDir, ASIDE);
    mkdirSync(aside, { recursive: true, mode: 0o700 });
    chmodSync(aside, 0o700);
    for (const name of names) {
      if (name === STAGING) renameSync(join(targetDir, STAGING), join(aside, STAGING));
      else renameSync(join(targetDir, DATED, name), join(aside, name));
    }
  };

  it.each([
    ["after the staging entry's rename", [STAGING]],
    ["after the files/ rename", [STAGING, "files"]],
    ["after the marker's rename (the record still where it was)", [STAGING, "files", "update-refused"]],
  ])("stopped %s: the next run offers it again and, with consent, moves what is left", (_label, done) => {
    const folderInfo = markedFolder({ staging: unfinishedCopy });
    const before = fullSnapshot(folderInfo.targetDir);
    setAsideBy(folderInfo.targetDir, done);
    expect(existsSync(join(folderInfo.targetDir, DATED, "update-record")), "the record moves last, so it is still here").toBe(true);
    expect(runRepair(folderInfo.targetDir, ["--check"], RUNNING).stdout).toContain(FINDING);
    expect(offering(plan(folderInfo.targetDir))).toHaveLength(1);
    const result = dangerous(folderInfo.targetDir, "aside\n");
    expect(result.status, result.stderr).toBe(0);
    expectMovedWholly(folderInfo.targetDir, before);
  });

  it("a name already taken in set-aside/: stopped with a line naming the path, nothing copied, deleted or moved back", () => {
    const folderInfo = markedFolder();
    mkdirSync(join(folderInfo.targetDir, ASIDE, "files"), { recursive: true, mode: 0o700 });
    writeFileSync(join(folderInfo.targetDir, ASIDE, "files", "already-there"), "mine\n");
    const before = fullSnapshot(folderInfo.targetDir);
    const result = dangerous(folderInfo.targetDir, "aside\n");
    expect(result.stdout).toContain("dangerous result=failed");
    expect(result.stderr + result.stdout).toContain("set-aside/files");
    const after = fullSnapshot(folderInfo.targetDir);
    expect(Object.fromEntries(Object.keys(before).map((key) => [key, after[key]]))).toEqual(before);
    expect(Object.keys(after).filter((key) => key.startsWith(`${ASIDE}/files/`) && !(key in before))).toEqual([]);
    expect(runRepair(folderInfo.targetDir, ["--check"], RUNNING).stdout, "the hold stands").toContain(FINDING);
  });

  // Review round 1 (M1): the stuck state. A set aside was begun and stopped after update-refused moved into
  // set-aside/; the update then refused again and (A3) wrote no new marker beside the record, so the folder is
  // exactly this. Repair finishes it with consent; nothing is deleted; update-unfinished is gone.
  it("a set aside begun and stopped after update-refused moved, the record still in place: Repair finishes it, nothing deleted, update-unfinished gone", () => {
    const folderInfo = markedFolder({ staging: unfinishedCopy });
    const before = fullSnapshot(folderInfo.targetDir);
    setAsideBy(folderInfo.targetDir, [STAGING, "files", "update-refused"]);
    expect(existsSync(join(folderInfo.targetDir, DATED, "update-refused")), "no new marker beside the record").toBe(false);
    expect(existsSync(join(folderInfo.targetDir, ASIDE, "update-refused")), "the marker in set-aside/ still applies").toBe(true);
    expect(runRepair(folderInfo.targetDir, ["--check"], RUNNING).stdout).toContain(FINDING);
    expectOffered(folderInfo);
    const result = dangerous(folderInfo.targetDir, "aside\n");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("dangerous result=complete done=1 failed=0 reason=none");
    expectMovedWholly(folderInfo.targetDir, before);
    expect(existsSync(join(folderInfo.targetDir, ASIDE, "update-record"))).toBe(true);
    expect(runRepair(folderInfo.targetDir, ["--check"], RUNNING).stdout).not.toContain("class=update-unfinished");
  });

  // Review round 1 (C2): set-aside/ must be a real folder; a link is never followed out of the dated folder.
  const notAFolder = [
    [
      "a symbolic link to a folder outside the dated folder",
      (targetDir) => {
        const outside = scratchDir("orbit-aside-link-target-");
        symlinkSync(outside, join(targetDir, ASIDE));
        return () => expect(readdirSync(outside), "nothing is in the link's target").toEqual([]);
      },
    ],
    [
      "a regular file",
      (targetDir) => {
        writeFileSync(join(targetDir, ASIDE), "not a folder\n");
        return () => expect(readFileSync(join(targetDir, ASIDE), "utf8")).toBe("not a folder\n");
      },
    ],
  ];
  it.each(notAFolder)("set-aside is %s: with consent it stops before any rename, the line names the path, nothing moved", (_label, shape) => {
    const folderInfo = markedFolder({ staging: unfinishedCopy });
    const check = shape(folderInfo.targetDir);
    const before = treeSnapshot(folderInfo.targetDir);
    const result = dangerous(folderInfo.targetDir, "aside\n");
    expect(result.stdout).toContain("dangerous result=failed");
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr + result.stdout).toContain(`${DATED}/set-aside`);
    expect(treeSnapshot(folderInfo.targetDir), "nothing moved, nothing created, nothing deleted").toBe(before);
    check();
    expect(runRepair(folderInfo.targetDir, ["--check"], RUNNING).stdout, "the hold stands").toContain(FINDING);
  });

  // The permission mode does nothing when the tests run as root.
  it.skipIf(process.getuid?.() === 0)("a rename that fails (set-aside/ takes no new entries): stopped, nothing copied instead, nothing deleted", () => {
    const folderInfo = markedFolder({ staging: unfinishedCopy });
    const aside = join(folderInfo.targetDir, ASIDE);
    mkdirSync(aside, { recursive: true, mode: 0o700 });
    chmodSync(aside, 0o500);
    try {
      const before = fullSnapshot(folderInfo.targetDir);
      const result = dangerous(folderInfo.targetDir, "aside\n");
      expect(result.stdout).toContain("dangerous result=failed");
      expect(result.stderr + result.stdout).toContain("set-aside");
      const after = fullSnapshot(folderInfo.targetDir);
      expect(Object.fromEntries(Object.keys(before).map((key) => [key, after[key]]))).toEqual(before);
      expect(readdirSync(aside), "nothing was copied into set-aside/").toEqual([]);
    } finally {
      chmodSync(aside, 0o700);
    }
  });
});

// --- afterwards ----------------------------------------------------------------------------------------------------

describe("repair.sh: after the set aside (#2021 C5, D 'afterwards')", () => {
  it("update-unfinished is gone, the hold is lifted, and the folder's own safe action is planned", () => {
    const folderInfo = markedFolder({ staging: unfinishedCopy });
    expect(dangerous(folderInfo.targetDir, "aside\n").status).toBe(0);
    const check = runRepair(folderInfo.targetDir, ["--check"], RUNNING);
    expect(check.stdout).not.toContain("class=update-unfinished");
    chmodSync(join(folderInfo.targetDir, ".orbit-secrets", "postgres-password"), 0o644);
    const result = plan(folderInfo.targetDir);
    expect(result.stdout).not.toContain("class=update-unfinished");
    expect(planned(result).some((line) => !line.startsWith("plan action=manual"))).toBe(true);
    expect(planned(result).filter((line) => line.includes("resolves=update-unfinished"))).toEqual([]);
  });

  it("the moved record, kept in set-aside/, is not read as an unfinished update again (a second run finds nothing to do)", () => {
    const folderInfo = markedFolder();
    expect(dangerous(folderInfo.targetDir, "aside\n").status).toBe(0);
    const before = treeSnapshot(folderInfo.targetDir);
    const again = dangerous(folderInfo.targetDir, "aside\n");
    expect(again.stdout).toContain("dangerous result=empty");
    expect(treeSnapshot(folderInfo.targetDir)).toBe(before);
    expect(lstatSync(join(folderInfo.targetDir, ASIDE)).isDirectory()).toBe(true);
  });
});

// --- #1990 L1: resume-files, what a killed resumed update leaves ------------------------------------------------

/** What a resumed update that was killed leaves beside the record: resume-files/, with a nested entry. */
function plantResumeFiles(folder) {
  mkdirSync(join(folder, "resume-files", "config"), { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "resume-files", "docker-compose.yml"), "services: {}\n", { mode: 0o600 });
  writeFileSync(join(folder, "resume-files", "config", "tika-config.json"), "{}\n", { mode: 0o600 });
}

describe("repair.sh: set-update-aside also moves resume-files (#1990 L1)", () => {
  it("resume-files/ goes into set-aside/ with the rest, contents unchanged, and Repair's closing line is true", () => {
    const folderInfo = markedFolder({ staging: unfinishedCopy });
    plantResumeFiles(folderInfo.folder);
    const before = fullSnapshot(folderInfo.targetDir);
    const result = dangerous(folderInfo.targetDir, "aside\n");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("dangerous result=complete done=1 failed=0 reason=none");
    expect(existsSync(join(folderInfo.folder, "resume-files")), "resume-files is not left where it was").toBe(false);
    expectMovedWholly(folderInfo.targetDir, before);
    expect(readFileSync(join(folderInfo.folder, "set-aside", "resume-files", "config", "tika-config.json"), "utf8")).toBe("{}\n");
    expect(result.stderr).toMatch(/Its record and what it left are in \S*set-aside/u);
    expect(readdirSync(folderInfo.folder).sort(), "only set-aside/ stands in the dated folder").toEqual(["set-aside"]);
  });

  it("afterwards a second Repair run, and the same folder with a committed copy back, no longer read an update without a record", () => {
    const folderInfo = markedFolder({ files: true });
    plantResumeFiles(folderInfo.folder);
    expect(dangerous(folderInfo.targetDir, "aside\n").status).toBe(0);
    const again = dangerous(folderInfo.targetDir, "aside\n");
    expect(again.stdout).toContain("dangerous result=empty");
    expect(runRepair(folderInfo.targetDir, ["--check"], RUNNING).stdout).not.toContain("class=update-unfinished");
    // The sign the folder used to hold: a committed staging folder holding rollback/original beside a dated folder with no record. With
    // resume-files left behind that is "an update with no record"; with it set aside it is not.
    committedStaging({ original: true })(folderInfo.targetDir);
    const check = runRepair(folderInfo.targetDir, ["--check"], RUNNING);
    expect(check.stdout, check.stderr).not.toContain(FINDING);
    expect(runRepair(folderInfo.targetDir, ["--plan"], RUNNING).stderr).not.toContain("did not finish and can be neither carried on nor undone");
  });

  it("a resume-files already in set-aside/: stopped before anything moves, as for the other names", () => {
    const folderInfo = markedFolder({ staging: unfinishedCopy });
    plantResumeFiles(folderInfo.folder);
    mkdirSync(join(folderInfo.targetDir, ASIDE, "resume-files"), { recursive: true, mode: 0o700 });
    writeFileSync(join(folderInfo.targetDir, ASIDE, "resume-files", "already-there"), "mine\n");
    const before = fullSnapshot(folderInfo.targetDir);
    const result = dangerous(folderInfo.targetDir, "aside\n");
    expect(result.stdout).toContain("dangerous result=failed");
    expect(result.stderr + result.stdout).toContain("set-aside/resume-files");
    expect(fullSnapshot(folderInfo.targetDir), "nothing moved, copied or deleted").toEqual(before);
  });
});

// --- the source guard ---------------------------------------------------------------------------------------------------

describe("repair.sh: the set-aside code deletes nothing (#2021 C, source guard)", () => {
  it("every function with `aside` in its name holds no `rm`", () => {
    const source = readFileSync(join(scriptsDir, "repair.sh"), "utf8");
    const bodies = [];
    for (const match of source.matchAll(/^(\w*aside\w*)\(\) \{\n([\s\S]*?)\n\}$/gmu)) bodies.push([match[1], match[2]]);
    expect(bodies.length, "a shell function for the set aside").toBeGreaterThan(0);
    for (const [name, body] of bodies) {
      const code = body.split("\n").filter((line) => !/^\s*#/u.test(line)).join("\n");
      expect(code, `${name} holds an rm`).not.toMatch(/(^|[^\w./-])rm(\s|$)/mu);
    }
  });
});

// #1990 L7: the deploy lock is taken with a hard link; with a folder, or a link to a folder, in the lock's place the
// link used to land inside it and the run went on as if it held the lock.
describe("repair.sh: set-update-aside when the lock's name is a folder, or a link to one (#1990 L7)", () => {
  const LOCK_NAME = ".orbit-engine.lock";
  const lockPlacedAs = {
    "a folder": (targetDir) => {
      mkdirSync(join(targetDir, LOCK_NAME), { mode: 0o700 });
      return join(targetDir, LOCK_NAME);
    },
    "a link to a folder": (targetDir) => {
      const elsewhere = join(scratchDir("lock-folder-1990"), "lock-folder");
      mkdirSync(elsewhere, { mode: 0o700 });
      symlinkSync(elsewhere, join(targetDir, LOCK_NAME));
      return elsewhere;
    },
  };
  it.each(Object.keys(lockPlacedAs))("%s: the action fails, nothing moves, and the folder stays empty", (kind) => {
    const folderInfo = markedFolder({ staging: unfinishedCopy });
    const folder = lockPlacedAs[kind](folderInfo.targetDir);
    const before = fullSnapshot(folderInfo.targetDir);
    const result = dangerous(folderInfo.targetDir, "aside\n");
    expect(result.stdout, result.stderr).toContain("dangerous result=failed");
    expect(readdirSync(folder), "nothing is left inside the folder").toEqual([]);
    expect(fullSnapshot(folderInfo.targetDir), "nothing moved").toEqual(before);
    expect(existsSync(join(folderInfo.targetDir, ASIDE)), "no set-aside/ was made").toBe(false);
  });
});
