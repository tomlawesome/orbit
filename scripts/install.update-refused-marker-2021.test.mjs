// #2021 (an update that did not finish and cannot be carried on), the installer's
// side: section A of the build specification and the installer rows of its test
// list D. Written from the specification alone, before the change; expected to
// fail until it is built.
//
// When the update refuses an unfinished update because what it left does not
// match its record, it writes `orbit-install-backups/<stamp>/update-refused`
// beside the record (three lines: the record's SHA-256, a reason code, a UTC
// time), prints the line with the reason's phrase, and touches nothing else.
//
// Fixtures: the #1988 suites' (install-update-1988-fixture.mjs): a real update
// killed while the new build starts, copied and shaped per test.
//
// Choices made here, where the specification gives no exact form:
// - "Three lines" is read as exactly three lines, each ended by a newline (a
//   missing final newline is accepted); mode 0600, a regular file.
// - A record this account cannot read (section F) is made with mode 000. It is
//   not a reason code: no marker, nothing touched, its own line, action `retry`,
//   on a real run and a plan-only run alike. A record with damaged content is
//   not such a record and is not tested here.
// - The marker-cannot-be-written fixtures are an `update-refused` that is a
//   symlink and one that is a folder (the specification: "there and not a
//   regular file"). The system's reason in the third line is matched as any
//   text in parentheses.
// - The plan-only and cannot-write lines are compared whole; their terminal
//   action is checked as `retry`, and no recovery command is checked for them.
// - A refusal with its own working step (missing backup, stopped while writing,
//   a running update) writes no marker (A3).
// - Not covered: the two race refusals (A3: the claim that lost a race, a record
//   that appeared after the plan). No fixture here can change the folder between
//   the install's own reads without a new hook in the fake tools.
// - "A fresh update runs to the end after set aside" is shaped by hand: the
//   record, its files copy and its marker are moved by rename into
//   `<stamp>/set-aside/` (what Repair's set aside does, C2) in a folder that is
//   otherwise a healthy v1.1.0 install.

import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { F1, F1_COMMAND, FORWARD_COMMAND } from "./update-forward-2028-fixture.mjs";
import { recognisedVolume, runInstall, terminalFailure, treeSnapshot } from "./install-test-support.mjs";
import { REPAIR_LINE, TO, installed, leftoverRecords, listAll, update, updateEnv } from "./install-update-1987-fixture.mjs";
import {
  DOES_NOT_MATCH,
  NEW_IMAGE,
  OLD_IMAGE,
  RESUME_LINE,
  STAMP,
  STOPPED_WRITING,
  addRecord,
  buildInterruptedTemplate,
  changesMade,
  datedFolders,
  filesOnly,
  liveProcess,
  planFields,
  recordText,
  recoveryCommands,
  setLiveImage,
  stagingFolder,
  stderrOrbit,
  stoppedFolder,
  stoppedRecords,
  updateDetached,
  writeRecord,
} from "./install-update-1988-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

beforeAll(buildInterruptedTemplate);

const STRANGER = `${OLD_IMAGE.slice(0, OLD_IMAGE.indexOf("@"))}@sha256:${"9".repeat(64)}`;
const VOLUME = recognisedVolume("orbit", OLD_IMAGE).volume;
const MARKER = "update-refused";
const escape = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

// A2: one code, one phrase.
const PHRASE = {
  "records-several": "more than one unfinished update's record stands",
  "record-fields": "its record's fields cannot be used",
  "files-copy": "its copy of the previous files is missing or is not the previous version's",
  "live-image": "the image this folder runs is not the one its record names",
  "staging-folder": "a staging folder stands in a shape no update leaves",
};
const HEAD = (phrase) => `Orbit installer: an earlier update in this folder did not finish, and ${phrase}, so nothing was touched.`;
const REAL_RUN = (phrase) => `${HEAD(phrase)} The reason is recorded for Repair. Run Repair from this folder: it shows what stands and, where that is safe, offers to set the unfinished update aside.`;
const PLAN_ONLY = (phrase) => `${HEAD(phrase)} A plan-only run records nothing: run the update itself, which records the reason for Repair.`;
const NOT_RECORDED = (phrase) =>
  new RegExp(`^${escape(HEAD(phrase))} The reason could not be recorded for Repair \\(.+\\); make sure this folder can be written to, then run the update again\\.$`, "u");

// F.1: the line for a record this account cannot read. The path is the record's path from the install
// folder; the specification says "quoted as the installer quotes paths elsewhere", so any one quote
// character (or none) around it is accepted.
const unreadableLine = (stamp) => new RegExp(
  `^Orbit installer: an earlier update in this folder did not finish, and its record, ["'\`]?${escape(`orbit-install-backups/${stamp}/update-record`)}["'\`]?, cannot be read by this account, so nothing was touched\\. Run the update as the account that made the record, or make that file readable by the account that runs the update; then run the update again\\.$`,
  "u",
);

const terminalOf = (result) => terminalFailure(result.stdout) ?? "";
const updateWith = (dir, args, extra = {}) => runInstall(dir, updateEnv(extra), ["--plain", "--update", ...args]);
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const markerOf = (recordPath) => join(dirname(recordPath), MARKER);
const anyMarkers = (dir) => listAll(join(dir, "orbit-install-backups")).filter((path) => /(^|\/)update-refused$/u.test(path));

/** The marker is a regular file, mode 0600, with the three lines in order: the record's hash, the code, a UTC time. */
function expectMarker(markerPath, recordPath, code, { exactHash = true } = {}) {
  expect(existsSync(markerPath), `${markerPath} is written`).toBe(true);
  const stats = lstatSync(markerPath);
  expect(stats.isFile(), "a regular file").toBe(true);
  expect((stats.mode & 0o777).toString(8), "mode").toBe("600");
  const lines = readFileSync(markerPath, "utf8").replace(/\n$/u, "").split("\n");
  expect(lines, "three lines").toHaveLength(3);
  if (exactHash) expect(lines[0]).toBe(`record-sha256=${sha256(recordPath)}`);
  else expect(lines[0]).toMatch(/^record-sha256=[0-9a-f]{64}$/u);
  expect(lines[1]).toBe(`reason=${code}`);
  expect(lines[2]).toMatch(/^at=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u);
}

/** A refusal that wrote its marker and nothing else: the real-run line, the repair command, nothing run, the folder as it was. */
function expectRefused(result, folder, code, before, { recordPath = folder.recordPath, recordBefore = recordText(folder), exactHash = true, rollingBack = false } = {}) {
  expect(result.status, result.stderr).toBe(1);
  if (rollingBack) {
    // #2028 (section 4, `rollback-stopped`): a dead rolling-back record that no longer matches the folder gets F1 and
    // the forward command in place of this refusal's line; the marker below is still written first. A staging-folder
    // refusal outside the shapes #2021 knows may read as staging-unknown.
    const codes = code === "staging-folder" ? ["rollback-stopped", "staging-unknown"] : ["rollback-stopped"];
    const lines = stderrOrbit(result);
    const at = lines.findIndex((line) => F1(codes).test(line));
    expect(at, `F1 (${codes.join(" or ")}) in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
    expect(lines[at + 1], "the command, on the line after").toBe(F1_COMMAND);
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${FORWARD_COMMAND}`]);
    expect(terminalOf(result), "the outcome action (F1: retry)").toMatch(/ action=retry( |$)/u);
  } else {
    expect(stderrOrbit(result)).toContain(REAL_RUN(PHRASE[code]));
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${REPAIR_LINE}`]);
    expect(terminalOf(result)).toMatch(/ action=repair .*recovery=command$/u);
  }
  expect(stderrOrbit(result)).not.toContain(DOES_NOT_MATCH);
  expect(changesMade(result)).toEqual([]);
  expectMarker(markerOf(recordPath), recordPath, code, { exactHash });
  const after = filesOnly(folder.dir);
  delete after[relative(folder.dir, markerOf(recordPath))];
  expect(after, "everything else in the folder as it was").toEqual(before);
  expect(readFileSync(recordPath, "utf8")).toBe(recordBefore);
  expect(stoppedRecords(folder.dir)).toEqual([]);
  const had = new Set(Object.keys(before).map((name) => name.split("/")[1]).filter(Boolean));
  expect(datedFolders(folder.dir).filter((name) => !had.has(name)), "a dated folder the refused run made").toEqual([]);
}

/** A dead `rolling-back` record whose files/ copy is the previous files (so each check but the one under test passes). */
function rollingBack() {
  const folder = stoppedFolder();
  writeRecord(folder, { state: "rolling-back", step: "files", reached: "committed", "database-volume": VOLUME });
  return folder;
}
/** A record where nothing was committed, with its backup and an optional files/ folder. */
function uncommittedFolder(state, { files = false } = {}) {
  const dir = installed();
  mkdirSync(join(dir, "backups"), { recursive: true });
  const backup = join(dir, "backups", "orbit-20261127-101500.tar");
  writeFileSync(backup, "fake Orbit backup bundle\n", { mode: 0o600 });
  const recordPath = addRecord(dir, STAMP, { "from-image": OLD_IMAGE, "to-image": NEW_IMAGE, backup, state });
  if (files) mkdirSync(join(dir, "orbit-install-backups", STAMP, "files"));
  return { dir, recordPath, backup };
}
/** A marker as a refusal of this record would have left it, planted by hand. */
function plantMarker(recordPath, code = "live-image") {
  const path = markerOf(recordPath);
  writeFileSync(path, `record-sha256=${sha256(recordPath)}\nreason=${code}\nat=2026-11-27T10:20:00Z\n`, { mode: 0o600 });
  return path;
}

// --- each reason code ------------------------------------------------------------------

describe("install.sh --update: a refusal records its reason beside the record (#2021 A)", () => {
  const cases = [
    [
      "record-fields",
      "a rolling-back record with a step no update writes",
      () => {
        const folder = rollingBack();
        writeRecord(folder, { step: "sideways" });
        return folder;
      },
    ],
    [
      "record-fields",
      "a resumed record whose database-volume line is not a volume name",
      () => {
        const folder = stoppedFolder();
        writeRecord(folder, { state: "started", "database-volume": "not a volume!" });
        return folder;
      },
    ],
    [
      "files-copy",
      "a backed-up record whose files/ copy names another image than its from-image",
      () => {
        const folder = stoppedFolder();
        writeRecord(folder, { state: "backed-up" });
        setLiveImage(folder.filesDir, STRANGER);
        return folder;
      },
    ],
    [
      "files-copy",
      "a rolling-back record whose files/ copy names another image than its from-image",
      () => {
        const folder = rollingBack();
        setLiveImage(folder.filesDir, STRANGER);
        return folder;
      },
    ],
    [
      "live-image",
      "a started record whose live ORBIT_IMAGE is its from-image, not its to-image",
      () => {
        const folder = stoppedFolder();
        writeRecord(folder, { state: "started" });
        setLiveImage(folder.dir, OLD_IMAGE);
        return folder;
      },
    ],
    [
      "live-image",
      "a rolling-back record whose live ORBIT_IMAGE is neither of its two images",
      () => {
        const folder = rollingBack();
        setLiveImage(folder.dir, STRANGER, { ORBIT_PREVIOUS_IMAGE: OLD_IMAGE });
        return folder;
      },
    ],
    [
      "staging-folder",
      "a backed-up record with files/ and a marked staging folder that also holds rollback/original",
      () => {
        const folder = stoppedFolder();
        writeRecord(folder, { state: "backed-up" });
        const staging = stagingFolder(folder, { marker: true, original: false });
        mkdirSync(join(staging, "rollback", "original"), { recursive: true });
        return folder;
      },
    ],
    [
      "staging-folder",
      "a rolling-back record with a marked staging folder that is not the guard",
      () => {
        const folder = rollingBack();
        stagingFolder(folder, { marker: true, original: false });
        return folder;
      },
    ],
  ];

  it.each(cases)("%s: %s: the real-run line with the phrase (F1 and the forward command for a rolling-back record, #2028), the marker with this record's hash, nothing else changed", (code, label, shape) => {
    const folder = shape();
    const before = filesOnly(folder.dir);
    const recordBefore = recordText(folder);
    const result = update(folder.dir);
    expectRefused(result, folder, code, before, { recordBefore, rollingBack: label.startsWith("a rolling-back record") });
  });

  it("records-several: two unfinished records, a marker beside each with its own record's hash", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "started" });
    const otherPath = addRecord(folder.dir, "20261126T090000Z", { "from-image": OLD_IMAGE, "to-image": NEW_IMAGE, backup: folder.backup, state: "rolling-back", step: "files", reached: "started" });
    const before = filesOnly(folder.dir);
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(1);
    expect(stderrOrbit(result)).toContain(REAL_RUN(PHRASE["records-several"]));
    expect(changesMade(result)).toEqual([]);
    expectMarker(markerOf(folder.recordPath), folder.recordPath, "records-several");
    expectMarker(markerOf(otherPath), otherPath, "records-several");
    const after = filesOnly(folder.dir);
    delete after[relative(folder.dir, markerOf(folder.recordPath))];
    delete after[relative(folder.dir, markerOf(otherPath))];
    expect(after).toEqual(before);
  });

  // F.1: a record that is a regular file this account may not read. No marker, nothing touched, action `retry`.
  it.skipIf(process.getuid?.() === 0).each([
    ["a real run", []],
    ["a plan-only run", ["--plan"]],
  ])("a record this account cannot read (mode 000), %s: its own line with the record's path, no marker, the folder unchanged, action=retry", (_label, args) => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "started" });
    const before = filesOnly(folder.dir);
    chmodSync(folder.recordPath, 0o000);
    try {
      const result = updateWith(folder.dir, args);
      chmodSync(folder.recordPath, 0o600);
      expect(result.status, result.stderr).toBe(1);
      expect(stderrOrbit(result).filter((line) => unreadableLine(folder.stamp).test(line)), stderrOrbit(result).join("\n")).toHaveLength(1);
      expect(terminalOf(result)).toMatch(/ action=retry( |$)/u);
      expect(changesMade(result)).toEqual([]);
      expect(anyMarkers(folder.dir)).toEqual([]);
      expect(filesOnly(folder.dir)).toEqual(before);
      expect(stoppedRecords(folder.dir)).toEqual([]);
    } finally {
      chmodSync(folder.recordPath, 0o600);
    }
  });

  it("a second refusal of the same record replaces the marker", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "started" });
    setLiveImage(folder.dir, OLD_IMAGE);
    writeFileSync(markerOf(folder.recordPath), `record-sha256=${"0".repeat(64)}\nreason=files-copy\nat=2020-01-01T00:00:00Z\n`, { mode: 0o600 });
    const before = filesOnly(folder.dir);
    delete before[relative(folder.dir, markerOf(folder.recordPath))];
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(1);
    expectMarker(markerOf(folder.recordPath), folder.recordPath, "live-image");
    const after = filesOnly(folder.dir);
    delete after[relative(folder.dir, markerOf(folder.recordPath))];
    expect(after).toEqual(before);
  });
});

// --- a set aside already begun (review round 1, M1; A3) ----------------------------------

describe("install.sh --update: a set aside already begun (#2021 A3, review round 1)", () => {
  it("update-refused already in set-aside/, the record still in place: the usual line, no new marker beside the record, nothing else changed", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "started" });
    setLiveImage(folder.dir, OLD_IMAGE);
    const marker = plantMarker(folder.recordPath, "live-image");
    const aside = join(folder.datedDir, "set-aside");
    mkdirSync(aside, { mode: 0o700 });
    renameSync(marker, join(aside, MARKER));
    const before = filesOnly(folder.dir);
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(1);
    expect(stderrOrbit(result)).toContain(REAL_RUN(PHRASE["live-image"]));
    expect(terminalOf(result)).toMatch(/ action=repair .*recovery=command$/u);
    expect(changesMade(result)).toEqual([]);
    expect(existsSync(markerOf(folder.recordPath)), "no new marker beside the record").toBe(false);
    expect(filesOnly(folder.dir), "the folder, the marker in set-aside/ included, as it was").toEqual(before);
    expect(stoppedRecords(folder.dir)).toEqual([]);
  });
});

// --- plan-only, and a marker that cannot be written ----------------------------------

describe("install.sh --update: plan-only runs and unwritable markers (#2021 A4, A6, A7)", () => {
  function filesCopyFolder() {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "backed-up" });
    setLiveImage(folder.filesDir, STRANGER);
    return folder;
  }

  it("--plan on a refused record: its own line, no marker, nothing changed", () => {
    const folder = filesCopyFolder();
    const before = filesOnly(folder.dir);
    const result = updateWith(folder.dir, ["--plan"]);
    expect(result.status, result.stderr).toBe(1);
    expect(stderrOrbit(result)).toContain(PLAN_ONLY(PHRASE["files-copy"]));
    expect(stderrOrbit(result)).not.toContain(REAL_RUN(PHRASE["files-copy"]));
    expect(terminalOf(result)).toMatch(/ action=retry( |$)/u);
    expect(anyMarkers(folder.dir)).toEqual([]);
    expect(changesMade(result)).toEqual([]);
    expect(filesOnly(folder.dir)).toEqual(before);
  });

  it("update-refused is a symlink: the third line, action=retry, nothing touched, the link and its target as they were", () => {
    const folder = filesCopyFolder();
    const link = markerOf(folder.recordPath);
    symlinkSync(join(folder.dir, ".env-orbit"), link);
    const before = filesOnly(folder.dir);
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(1);
    expect(stderrOrbit(result).filter((line) => NOT_RECORDED(PHRASE["files-copy"]).test(line)), stderrOrbit(result).join("\n")).toHaveLength(1);
    expect(terminalOf(result)).toMatch(/ action=retry( |$)/u);
    expect(changesMade(result)).toEqual([]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(filesOnly(folder.dir)).toEqual(before);
  });

  it("update-refused is a folder: the third line, action=retry, nothing touched", () => {
    const folder = filesCopyFolder();
    const path = markerOf(folder.recordPath);
    mkdirSync(path);
    writeFileSync(join(path, "keep"), "kept\n");
    const before = filesOnly(folder.dir);
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(1);
    expect(stderrOrbit(result).filter((line) => NOT_RECORDED(PHRASE["files-copy"]).test(line)), stderrOrbit(result).join("\n")).toHaveLength(1);
    expect(terminalOf(result)).toMatch(/ action=retry( |$)/u);
    expect(changesMade(result)).toEqual([]);
    expect(lstatSync(path).isDirectory()).toBe(true);
    expect(filesOnly(folder.dir)).toEqual(before);
  });
});

// --- refusals that keep their own text, and write no marker ---------------------------

describe("install.sh --update: refusals with their own working step write no marker (#2021 A3)", () => {
  it("the record's backup file is gone: today's refusal, no marker", () => {
    const folder = stoppedFolder();
    rmSync(folder.backup);
    const result = update(folder.dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(folder.backup);
    expect(anyMarkers(folder.dir)).toEqual([]);
  });

  it("stopped while writing (an unmarked staging folder with a signed copy): today's line, no marker", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "backed-up" });
    stagingFolder(folder, { marker: false, original: true });
    const result = update(folder.dir);
    expect(result.status).toBe(1);
    expect(stderrOrbit(result)).toContain(STOPPED_WRITING);
    expect(anyMarkers(folder.dir)).toEqual([]);
  });

  it("a running update: its own line, no marker", () => {
    const folder = stoppedFolder();
    const owner = liveProcess();
    writeRecord(folder, { state: "started", pid: String(owner.pid), "pid-start": owner.start });
    const result = update(folder.dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`another update is running in this folder (process ${owner.pid})`);
    expect(anyMarkers(folder.dir)).toEqual([]);
  });
});

// --- the marker goes ---------------------------------------------------------------------

describe("install.sh --update: the marker goes with the record's end (#2021 A5)", () => {
  it("the record is carried on: the marker is removed", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "started" });
    const marker = plantMarker(folder.recordPath);
    expect(existsSync(marker)).toBe(true);
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(stderrOrbit(result).some((line) => line.includes(RESUME_LINE(TO)))).toBe(true);
    expect(anyMarkers(folder.dir)).toEqual([]);
    expect(leftoverRecords(folder.dir)).toEqual([]);
  });

  it("refused (a marker written), the folder put right by hand, then carried on: the marker is removed", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "started" });
    setLiveImage(folder.dir, OLD_IMAGE);
    const first = update(folder.dir);
    expect(first.status, first.stderr).toBe(1);
    expectMarker(markerOf(folder.recordPath), folder.recordPath, "live-image");
    setLiveImage(folder.dir, NEW_IMAGE);
    const second = update(folder.dir);
    expect(second.status, second.stderr).toBe(0);
    expect(stderrOrbit(second).some((line) => line.includes(RESUME_LINE(TO)))).toBe(true);
    expect(anyMarkers(folder.dir)).toEqual([]);
  });

  it("refused (a marker written), the files/ copy put right by hand, then the rollback finished: the marker is removed", () => {
    const folder = rollingBack();
    const copy = readFileSync(join(folder.filesDir, ".env-orbit"), "utf8");
    setLiveImage(folder.filesDir, STRANGER);
    const first = updateDetached(folder.dir, { TZ: "UTC" });
    expect(first.status, first.stderr).toBe(1);
    expectMarker(markerOf(folder.recordPath), folder.recordPath, "files-copy");
    writeFileSync(join(folder.filesDir, ".env-orbit"), copy);
    const second = updateDetached(folder.dir, { TZ: "UTC" });
    expect(second.stdout).toContain(`update rollback result=complete files=restored containers=previous data=unchanged backup=${folder.backup}`);
    expect(anyMarkers(folder.dir)).toEqual([]);
    expect(leftoverRecords(folder.dir)).toEqual([]);
  });

  it("the record is kept as update-record.stopped: the marker is removed", () => {
    const { dir, recordPath } = uncommittedFolder("started", { files: true });
    writeRecord({}, { "from-image": STRANGER }, recordPath);
    const marker = plantMarker(recordPath);
    expect(existsSync(marker)).toBe(true);
    const result = update(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(stoppedRecords(dir).map((path) => path.split("/").at(-1))).toEqual(["update-record.stopped"]);
    expect(anyMarkers(dir)).toEqual([]);
  });
});

// --- after a set aside --------------------------------------------------------------------

describe("install.sh --update: a dated folder holding a set-aside/ folder (#2021 C2, D 'afterwards')", () => {
  it("a fresh update runs to the end, takes its own backup, and leaves set-aside/ byte for byte as it was", () => {
    const { dir } = uncommittedFolder("started", { files: true });
    const dated = join(dir, "orbit-install-backups", STAMP);
    writeFileSync(join(dated, "files", ".env-orbit"), `ORBIT_IMAGE=${OLD_IMAGE}\n`, { mode: 0o600 });
    const recordPath = join(dated, "update-record");
    plantMarker(recordPath, "files-copy");
    const aside = join(dated, "set-aside");
    mkdirSync(aside, { mode: 0o700 });
    for (const name of ["files", MARKER, "update-record"]) renameSync(join(dated, name), join(aside, name));
    const before = treeSnapshot(aside);
    expect(Object.keys(before).length).toBeGreaterThan(0);
    const result = update(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(planFields(result.stdout).fields.resume).toBe("no");
    expect(stderrOrbit(result)).not.toContain(DOES_NOT_MATCH);
    expect(result.stderr).not.toMatch(/did not finish, and/u);
    expect(treeSnapshot(aside)).toEqual(before);
    expect(anyMarkers(dir).filter((path) => !path.includes("/set-aside/"))).toEqual([]);
  });
});
