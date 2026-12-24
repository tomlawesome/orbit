// #2021 (update dead ends), "the database is down and an update did not finish": the update starts the database
// itself to carry that update on, instead of refusing with advice that cannot be followed. Written from the
// specification's behaviours 1.1 to 1.9 alone, before the change; expected to fail until it is built, but for the
// behaviours that must stay (1.9), which pass today.
//
// Fixtures: the #1988 interrupted update (`stoppedFolder`: v1.1.0 to v1.2.0, killed while the new build was
// starting), its record made to say `committed` or left at `started`, and naming the database volume.
//
// The shared fake docker's database does not follow start and stop, so this file puts a wrapper in front of it
// (`downDocker`): orbit-db answers its probe only after a `start` or `up` that starts it, and a `stop` that covers it
// takes it down. An `up` while the volume is missing notes that Docker would have made an empty one.
//
// Choices made here, where the specification gives no exact form:
// - "Today's refusal, word for word" is the same run on the same folder with the database up: its "Orbit installer:"
//   lines, exit status and last event are compared, the folder's own path replaced.
// - "No time limit differs from rollback step 3's" is read from the arguments the `timeout` shim logs, against the
//   same calls of a run that finishes a stopped rollback.
// - That the line D1 is printed is checked; its place among the docker calls cannot be seen from outside.
// - 1.7's room refusal: a resume takes no backup, so the "not enough room" refusal cannot be reached by one; the room
//   check's other refusal (the free space cannot be measured) stands in for it, beside the readiness check's.
// - Repair's --check prints the finding alone; the offer and its line R1 are printed by --plan, so both run.
// - The signals land while the measuring step is held, which lies between D1 and the engine's run.
//
// Not repeated here: 1.8 (no unfinished update) is pinned by install.update-backup-1985.test.mjs, --update and the
// menu; 1.9's forward run by install.update-forward-2028-refuse.test.mjs ("the database down").

import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { makeFakeBin, readOptional, recognisedVolume, runInstallOnTerminal, runInstallSignalled, scratchDir, terminalFailure } from "./install-test-support.mjs";
import { TO, isNoStartUp, updateEnv } from "./install-update-1987-fixture.mjs";
import {
  NEW_IMAGE,
  OLD_IMAGE,
  RESUME_LINE,
  backupRuns,
  buildInterruptedTemplate,
  callLines,
  changesMade,
  composeRest,
  expectRefusedFolder,
  filesOnly,
  isApplyRun,
  makeGuard,
  orbitLines,
  recordText,
  recoveryCommands,
  refusalLine,
  refusalMarkers,
  setLiveImage,
  stoppedFolder,
  updateDetached,
  updateRecords,
  writeRecord,
} from "./install-update-1988-fixture.mjs";
import { envImage, isAppStart } from "./update-forward-2028-fixture.mjs";
import { makeFixture, runRepair } from "./repair-test-harness.mjs";
import { transplant } from "./update-case6-2028-shapes.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

const VOLUME = recognisedVolume("orbit", OLD_IMAGE).volume;
const STOPPED = { db: "stopped", app: "stopped" };
const STRANGER = `${OLD_IMAGE.slice(0, OLD_IMAGE.indexOf("@"))}@sha256:${"9".repeat(64)}`;

// --- the lines ---------------------------------------------------------------------------------

const D1 = "Orbit installer: Orbit's database is not running. Starting the database, and nothing else, to carry on the update that did not finish.";
const START_ORBIT = "Start Orbit from this folder";
const DATABASE_DOWN = `Orbit's database is not running, so the update cannot take its backup. ${START_ORBIT} (or run Repair), then run the update again.`;
const VOLUME_MISSING = (backup) =>
  `Orbit's database volume, ${VOLUME}, is missing or could not be checked, so the database was not started and an empty one was not created. The update to ${TO} that did not finish could not be carried on. Check that Docker is running, then run the update again. If the volume has been deleted, the backup ${backup} holds your data as it was before the update: keep it.`;
const NOT_STARTED = `Orbit's database could not be started, so the update to ${TO} that did not finish could not be carried on. Orbit is stopped and no data was changed. Check that Docker is running and that this machine has free disk space, then run the update again.`;

// --- a docker whose database follows start and stop --------------------------------------------

const WRAPPER = `#!/usr/bin/env bash
# DB_STATE_DIR holds db-running while the database answers. DB_START_FAILS=1: its start fails. DB_NEVER_READY=1: it
# starts and never answers.
args=("$@")
if [[ "\${1:-}" == compose ]]; then
  i=1
  while ((i < $#)); do
    case "\${args[i]}" in
      --project-name | --env-file | --profile | --file | -f | -p) i=$((i + 2)) ;;
      -*) i=$((i + 1)) ;;
      *) break ;;
    esac
  done
  sub="\${args[i]:-}"
  rest=" \${args[*]:i+1} "
  covers_db=0
  if [[ "$rest" == *" orbit-db "* || "$rest" != *" orbit-"* ]]; then covers_db=1; fi
  no() { printf 'docker %s\\n' "\${args[*]}" >>"$FAKE_CALL_LOG"; exit 1; }
  case "$sub" in
    exec)
      if [[ "$rest" == *" orbit-db "* ]] && [[ ! -e "$DB_STATE_DIR/db-running" || "\${DB_NEVER_READY:-}" == 1 ]]; then no; fi
      ;;
    start)
      if ((covers_db)); then
        [[ "\${DB_START_FAILS:-}" != 1 ]] || no
        : >"$DB_STATE_DIR/db-running"
      fi
      ;;
    up)
      [[ "\${FAKE_VOLUME_GONE:-}" != 1 ]] || : >"$DB_STATE_DIR/empty-volume-created"
      if ((covers_db)) && [[ "$rest" != *" --no-start "* ]]; then : >"$DB_STATE_DIR/db-running"; fi
      ;;
    stop | down | kill)
      if ((covers_db)); then rm -f "$DB_STATE_DIR/db-running"; fi
      ;;
  esac
fi
exec "\${0%/*}/docker-fake" "$@"
`;

/** The environment of a run whose database is stopped, and `running()`: whether it is up now. */
function downDocker(extra = {}) {
  const binDir = makeFakeBin();
  renameSync(join(binDir, "docker"), join(binDir, "docker-fake"));
  writeFileSync(join(binDir, "docker"), WRAPPER);
  chmodSync(join(binDir, "docker"), 0o755);
  const stateDir = scratchDir("db-state-2021");
  const timeoutLog = join(stateDir, "timeout.log");
  return {
    env: { PATH: `${binDir}:${process.env.PATH}`, DB_STATE_DIR: stateDir, FAKE_TIMEOUT_LOG: timeoutLog, ...extra },
    running: () => existsSync(join(stateDir, "db-running")),
    emptyVolume: () => existsSync(join(stateDir, "empty-volume-created")),
    timeouts: () => readOptional(timeoutLog).split("\n").filter(Boolean),
  };
}

// --- the folders and the calls -----------------------------------------------------------------

/** An update that stopped after the engine's commit, its record in `state`. */
function unfinished(state = "committed", changes = {}) {
  const folder = stoppedFolder();
  writeRecord(folder, { state, "database-volume": VOLUME, ...changes });
  folder.backupBytes = readFileSync(folder.backup);
  return folder;
}

const compose = (line) => (line.startsWith("docker compose ") ? composeRest(line) : "");
const isDbStart = (line) => /^start orbit-db$/u.test(compose(line));
const isDbStop = (line) => /^stop\b.* orbit-db$/u.test(compose(line)) && !line.includes("orbit-app");
const isAnyUp = (line) => /^up\b/u.test(compose(line));
const isDbProbe = (line) => /^exec\b.*\borbit-db\b/u.test(compose(line));
const isOneOff = (flag) => (line) => /^run\b/u.test(compose(line)) && line.includes(flag);
const VOLUME_LOOKUP = `docker volume ls --filter name=^${VOLUME}$ --format {{.Name}}`;
const volumesCreated = (result) => callLines(result).filter((line) => line.startsWith("docker volume create"));
const output = (result) => (result.stdout + result.stderr).replaceAll("\r", "");

/** The step's position, after `from`; the assertion names it when it is not there. */
function after(calls, from, predicate, label) {
  const at = calls.findIndex((line, index) => index > from && predicate(line));
  expect(at, `${label}, after call ${from}, in\n${calls.filter((line) => line.startsWith("docker ")).join("\n")}`).toBeGreaterThan(from);
  return at;
}

/** The update was carried on, as a resume does: said so, no backup of its own, healthy on the new image, no record left. */
function expectCarriedOn(result, folder, db) {
  expect(output(result)).toContain(D1);
  expect(output(result)).not.toContain(START_ORBIT);
  expect(result.status, output(result)).toBe(0);
  expect(output(result)).toContain(RESUME_LINE(TO));
  expect(backupRuns(result), "no new backup").toEqual([]);
  expect(readFileSync(folder.backup).equals(folder.backupBytes), "the backup, byte for byte").toBe(true);
  expect(envImage(folder.dir)).toBe(NEW_IMAGE);
  expect(updateRecords(folder.dir), "the update finished").toEqual([]);
  expect(volumesCreated(result)).toEqual([]);
  expect(db.emptyVolume()).toBe(false);
  const calls = callLines(result);
  const apply = calls.findIndex(isApplyRun);
  expect(apply, "the engine's apply run").toBeGreaterThanOrEqual(0);
  const firstStart = calls.findIndex(isAppStart);
  expect(firstStart, "the application is started by the resume, after the engine's run").toBeGreaterThan(apply);
  expect(calls.filter(isDbStop), "the database it started is left running").toEqual([]);
  expect(db.running()).toBe(true);
}

/** From the database's start on: waited for, then the readiness check, the measuring and the engine, in that order. */
function expectChecksAfter(calls, start) {
  const probe = after(calls, start, isDbProbe, "the wait");
  const readiness = after(calls, probe, isOneOff("--preflight"), "the readiness check");
  const measure = after(calls, readiness, isOneOff("--measure"), "the measuring");
  after(calls, measure, isApplyRun, "the apply run");
}

/** A refusal of 1.5 or 1.6: its words, `retry` and `backup-failure`, nothing on disk changed, no marker. */
function expectRefusedDown(result, folder, before, message) {
  expect(output(result)).toContain(message);
  expect(output(result)).toContain(D1);
  expect(output(result)).not.toContain(START_ORBIT);
  expect(result.status).not.toBe(0);
  expect(terminalFailure(result.stdout)).toMatch(/ reason=backup-failure action=retry( |$)/u);
  expect(filesOnly(folder.dir), "record, backup and every other file, byte for byte").toEqual(before);
  expect(refusalMarkers(folder.dir), "no marker").toEqual([]);
  expect(volumesCreated(result)).toEqual([]);
  const calls = callLines(result);
  expect(calls.filter(isAppStart), "the application is not started").toEqual([]);
  expect(calls.filter(isApplyRun)).toEqual([]);
  expect(backupRuns(result)).toEqual([]);
}

/** What a refusal says, for comparing two copies of one folder: the installer's lines (without D1), status, last event. */
const refusalOf = (result, dir) => ({
  lines: orbitLines(result.stderr).filter((line) => line !== D1).map((line) => line.replaceAll(dir, "<folder>")),
  status: result.status,
  event: terminalFailure(result.stdout)?.replace(/ elapsed=\d+s/u, "").replaceAll(dir, "<folder>"),
  commands: recoveryCommands(result.stdout),
});

beforeAll(async () => {
  await buildInterruptedTemplate();
});

// --- 1.1, 1.2, 1.4: carried on -----------------------------------------------------------------

describe("install.sh --update, the database down, an unfinished update that can be carried on (#2021)", () => {
  it.each(["committed", "started"])("record `%s`: the volume looked up, containers created without starting, orbit-db alone started, the usual checks, then the resume", (state) => {
    const folder = unfinished(state);
    const db = downDocker();
    const result = updateDetached(folder.dir, db.env);
    expectCarriedOn(result, folder, db);
    const calls = callLines(result);
    const lookup = after(calls, -1, (line) => line === VOLUME_LOOKUP, "the volume lookup");
    const create = after(calls, lookup, isAnyUp, "the first up");
    expect(compose(calls[create])).toBe("up -d --no-build --no-start --remove-orphans");
    const start = after(calls, create, isDbStart, "start orbit-db");
    expect(calls.slice(0, start).filter((line) => /^(start|restart|create)\b/u.test(compose(line))), "nothing else started first").toEqual([]);
    expectChecksAfter(calls, start);
  });

  it("creates the containers and starts the database with the time limits of the rollback's own containers step", () => {
    const bounded = (db) => db.timeouts().filter((line) => / up -d --no-build --no-start --remove-orphans$| start orbit-db$/u.test(line)).map((line) => line.replace(/^(.*?) docker compose .*? (up|start) /u, "$1 $2 "));
    const rollingBack = unfinished("rolling-back", { step: "containers", reached: "started" });
    makeGuard(rollingBack.dir);
    const rollback = downDocker();
    updateDetached(rollingBack.dir, { ...rollback.env, ORBIT_FINISH_ROLLBACK: "yes" });
    expect(bounded(rollback), "the rollback's two bounded calls").toHaveLength(2);
    const resumed = downDocker();
    updateDetached(unfinished().dir, resumed.env);
    expect(bounded(resumed)).toEqual(bounded(rollback));
  });

  it("chosen at the menu, on a terminal: the same", async () => {
    const folder = unfinished();
    const db = downDocker({ FAKE_AUTO_PLAN_RESOLVES: "update" });
    const result = await runInstallOnTerminal(folder.dir, updateEnv(db.env), [], ["--plain"]);
    expectCarriedOn(result, folder, db);
    const calls = callLines(result);
    const create = after(calls, calls.indexOf(VOLUME_LOOKUP), isNoStartUp, "the no-start up");
    expectChecksAfter(calls, after(calls, create, isDbStart, "start orbit-db"));
  });

  it("a record that names no volume: orbit-db started with no `up` before it, then the same", () => {
    const folder = unfinished("committed", { "database-volume": null });
    const db = downDocker();
    const result = updateDetached(folder.dir, db.env);
    expectCarriedOn(result, folder, db);
    const calls = callLines(result);
    const start = after(calls, -1, isDbStart, "start orbit-db");
    expect(calls.slice(0, start).filter(isAnyUp), "no `up`: no container or volume can be made").toEqual([]);
    expectChecksAfter(calls, start);
  });
});

// --- 1.3: cannot be carried on -------------------------------------------------------------------

describe("install.sh --update, the database down, an unfinished update whose record does not match the folder (#2021)", () => {
  it("today's refusal and marker, as with the database running; nothing started; Repair then offers to set the update aside", () => {
    const folder = unfinished();
    setLiveImage(folder.filesDir, STRANGER);
    const before = filesOnly(folder.dir);
    const reference = unfinished();
    setLiveImage(reference.filesDir, STRANGER);
    const up = updateDetached(reference.dir);
    expect(orbitLines(up.stderr), "with the database running").toContain(refusalLine("files-copy"));

    const db = downDocker();
    const result = updateDetached(folder.dir, db.env);
    expect(output(result)).not.toContain(START_ORBIT);
    expect(orbitLines(result.stderr)).not.toContain(D1);
    expect(refusalOf(result, folder.dir)).toEqual(refusalOf(up, reference.dir));
    expect(changesMade(result), "no container created or started").toEqual([]);
    expect(volumesCreated(result)).toEqual([]);
    expect(db.running()).toBe(false);
    expectRefusedFolder(folder.dir, [folder.recordPath], "files-copy", before);

    const fixture = transplant(folder.dir, makeFixture());
    expect(runRepair(fixture, ["--check"], STOPPED).stdout).toContain("finding class=update-unfinished target=deployment severity=fail");
    const plan = runRepair(fixture, ["--plan"], STOPPED);
    expect(plan.stdout).toMatch(/^plan action=set-update-aside resolves=update-unfinished/mu);
    expect(plan.stderr).toMatch(/An update in this folder did not finish and cannot be carried on: .+ Repair can set the unfinished update aside: nothing is deleted/u);
  });
});

// --- 1.5, 1.6: the database cannot be started ----------------------------------------------------

describe("install.sh --update, the database down and not to be started (#2021)", () => {
  it.each([
    ["is missing", { FAKE_VOLUME_GONE: "1" }],
    ["could not be looked up", { FAKE_VOLUME_LS_FAIL: "1" }],
  ])("its volume %s: refused, no empty one made, nothing started, record and backup unchanged", (_label, fault) => {
    const folder = unfinished();
    const before = filesOnly(folder.dir);
    const db = downDocker(fault);
    const result = updateDetached(folder.dir, db.env);
    expectRefusedDown(result, folder, before, VOLUME_MISSING(folder.backup));
    expect(changesMade(result).filter((line) => !isDbStop(line)), "no `up`, no start").toEqual([]);
    expect(db.emptyVolume(), "no empty volume").toBe(false);
    expect(db.running()).toBe(false);
  });

  it.each([
    ["its start fails", {}, { DB_START_FAILS: "1" }],
    ["it never answers", {}, { DB_NEVER_READY: "1", ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "2" }],
    ["the record names no volume and its container is not there", { "database-volume": null }, { DB_START_FAILS: "1" }],
  ])("%s: refused, one stop of orbit-db, the record unchanged", (_label, changes, fault) => {
    const folder = unfinished("committed", changes);
    const before = filesOnly(folder.dir);
    const db = downDocker(fault);
    const result = updateDetached(folder.dir, db.env);
    expectRefusedDown(result, folder, before, NOT_STARTED);
    const calls = callLines(result);
    expect(calls.filter(isDbStop), "one stop of orbit-db").toHaveLength(1);
    expect(calls.findIndex(isDbStop), "after its start").toBeGreaterThan(calls.findIndex(isDbStart));
    expect(db.timeouts().filter((line) => / stop\b.* orbit-db$/u.test(line)), "the stop is bounded").toHaveLength(1);
    expect(db.running()).toBe(false);
  });
});

// --- 1.7: a later refusal, or a signal, stops it again -------------------------------------------

/** What this run started, it stopped, once; nothing more was done to Orbit. */
function expectStoppedAgain(result, folder, db) {
  expect(output(result)).toContain(D1);
  const calls = callLines(result);
  const start = calls.findIndex(isDbStart);
  expect(start, "orbit-db was started").toBeGreaterThanOrEqual(0);
  expect(calls.filter(isDbStop), "one stop of orbit-db").toHaveLength(1);
  expect(calls.findIndex(isDbStop)).toBeGreaterThan(start);
  expect(db.timeouts().filter((line) => / stop\b.* orbit-db$/u.test(line)), "the stop is bounded").toHaveLength(1);
  expect(db.running(), "the database is left as it was found").toBe(false);
  expect(calls.filter(isAppStart), "the application is not started").toEqual([]);
  expect(calls.filter(isApplyRun)).toEqual([]);
  expect(readFileSync(folder.backup).equals(folder.backupBytes), "the backup, byte for byte").toBe(true);
  expect(recordText(folder)).toMatch(/^state=committed$/mu);
}

describe("install.sh --update, stopped after it started the database (#2021)", () => {
  it.each([
    ["the room check refuses", { FAKE_FREE_BYTES: "1", FAKE_STAT_FS_FAIL: "1", FAKE_DF_AVAIL_KIB: "unknown" }, "Could not measure the free space in "],
    ["the readiness check refuses", { FAKE_READINESS_EXIT: "1" }, "Orbit could not check whether the database is ready"],
  ])("%s: the refusal of a run with the database up, word for word, then orbit-db stopped again", (_label, fault, words) => {
    const reference = unfinished();
    const up = updateDetached(reference.dir, fault);
    expect(up.status, "refused with the database up").not.toBe(0);
    expect(up.stderr).toContain(words);
    const folder = unfinished();
    const db = downDocker(fault);
    const result = updateDetached(folder.dir, db.env);
    expect(refusalOf(result, folder.dir)).toEqual(refusalOf(up, reference.dir));
    expectStoppedAgain(result, folder, db);
  });

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ])("%s while the database is up for the checks: orbit-db stopped again, exit %i", async (signal, status) => {
    const folder = unfinished();
    const db = downDocker({ FAKE_STATE_DIR: scratchDir("state-2021"), FAKE_MEASURE_SCRIPT: JSON.stringify([{ hang: true }]) });
    const result = await runInstallSignalled(folder.dir, updateEnv(db.env), { signal, marker: "hung-measure", args: ["--plain", "--update"] });
    expect(result.signalSent, `the measuring step was reached\n${output(result)}`).toBe(true);
    expect(result.status).toBe(status);
    expectStoppedAgain(result, folder, db);
  });
});

// --- 1.9: what stays (passes today) --------------------------------------------------------------

describe("install.sh --update, the database down: what stays as it was (#2021)", () => {
  it.each(["committed", "started"])("a plan-only run beside a record `%s`: today's line, nothing started, nothing changed", (state) => {
    const folder = unfinished(state);
    const before = filesOnly(folder.dir);
    const db = downDocker();
    const result = updateDetached(folder.dir, db.env, ["--plan"]);
    expect(output(result)).toContain(DATABASE_DOWN);
    expect(output(result)).not.toContain(D1);
    expect(result.status).not.toBe(0);
    expect(changesMade(result)).toEqual([]);
    expect(db.running()).toBe(false);
    expect(filesOnly(folder.dir)).toEqual(before);
  });

  it("a stopped rollback is finished as with the database running", () => {
    const run = (docker) => {
      const folder = unfinished("rolling-back", { step: "data", reached: "started" });
      makeGuard(folder.dir);
      const result = updateDetached(folder.dir, { ...docker, ORBIT_FINISH_ROLLBACK: "yes" });
      return { lines: refusalOf(result, folder.dir), records: updateRecords(folder.dir), image: envImage(folder.dir), changes: changesMade(result).map((line) => line.replaceAll(folder.dir, "<folder>")) };
    };
    const down = run(downDocker().env);
    expect(down).toEqual(run({}));
    expect(down).toMatchObject({ records: [], image: OLD_IMAGE });
    expect(down.lines.lines).not.toContain(D1);
  });

  it("a never-started update whose backup is gone is put back as with the database running", () => {
    const run = (docker) => {
      const folder = unfinished();
      renameSync(folder.backup, join(scratchDir("moved-2021"), "moved.tar"));
      const result = updateDetached(folder.dir, docker);
      return { lines: refusalOf(result, folder.dir), records: updateRecords(folder.dir), image: envImage(folder.dir), changes: changesMade(result) };
    };
    const down = run(downDocker().env);
    expect(down).toEqual(run({}));
    expect(down).toMatchObject({ records: [], image: OLD_IMAGE });
    expect(down.lines.lines).not.toContain(D1);
  });
});
