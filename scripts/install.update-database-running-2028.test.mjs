// #2021, #2028 (update dead ends), changes after the review: an update that did not finish, and a database that does not
// answer. A database that is running is waited for, never started or stopped (R1); only its own container is made (R2);
// its missing image is pulled first (R3); with a restore unfinished the advice is the restore's command (R6); and what a
// signal, another update or a failure of the engine leaves of a database this run started. Written from the
// specification alone, before the change: R1, R2, R3 and R6 are expected to fail until it is built.
//
// Choices made here, where the specification gives no exact form:
// - The container's state may be read by `docker inspect` or `compose ps`; the wrapper answers both. A state that
//   "cannot be read" is either of them failing.
// - Whether D1 is printed when the state cannot be read is not specified, so it is not checked; nor is what a paused
//   container is.
// - R3's "way, events and failure words the update already uses" are today's for that image: `compose pull orbit-db`
//   between `component=database ... action=pull`, starting and completed, and "Could not prepare the Orbit database
//   image." with image-registry and retry.
// - R6: the words from "Keep Orbit stopped" on are the finishing run's; what stands before them is not pinned.
// - A signal "during" a step is sent by the fake docker itself, inside that call, to the installer's process group.
//
// Not repeated here: the stopped database (install.update-database-down-2021.test.mjs).

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { runInstallSignalled, scratchDir, terminalFailure, treeSnapshot } from "./install-test-support.mjs";
import { RECOVER_LINE, TO, isNoStartUp, updateEnv } from "./install-update-1987-fixture.mjs";
import {
  NEW_IMAGE,
  OLD_IMAGE,
  RESUME_LINE,
  buildInterruptedTemplate,
  callLines,
  changesMade,
  filesOnly,
  isApplyRun,
  liveProcess,
  recoveryCommands,
  updateDetached,
  updateRecords,
  writeRecord,
} from "./install-update-1988-fixture.mjs";
import {
  D1,
  DB_CONTAINER_STEP,
  NOT_ANSWERING,
  NOT_STARTED,
  START_ORBIT,
  STOPPING,
  WAITING,
  compose,
  downDocker,
  expectNothingDone,
  expectOneStop,
  filesButOwner,
  isDbStart,
  isDbStop,
  isPull,
  output,
  signalInCleanup,
  times,
  unfinished,
} from "./update-database-down-2028-fixture.mjs";
import { envImage } from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

const RETRY = / reason=backup-failure action=retry( |$)/u;
const NO_ROOM = { FAKE_FREE_BYTES: "1", FAKE_STAT_FS_FAIL: "1", FAKE_DF_AVAIL_KIB: "unknown" };
const NO_ROOM_WORDS = "Could not measure the free space in ";
const SLOW = { DB_ANSWERS_AFTER_STATE: "1" };
/** The calls before the engine's apply run, where the database's own steps lie. */
const beforeEngine = (result) => {
  const calls = callLines(result);
  const apply = calls.findIndex(isApplyRun);
  return apply < 0 ? calls : calls.slice(0, apply);
};
const touchesContainers = (line) => /^(up|start|stop|restart|kill|rm|down|create)\b/u.test(compose(line));

/** The update ended healthy on the new version. */
function expectFinished(result, folder) {
  expect(result.status, output(result)).toBe(0);
  expect(output(result)).toContain(RESUME_LINE(TO));
  expect(output(result)).not.toContain(START_ORBIT);
  expect(envImage(folder.dir)).toBe(NEW_IMAGE);
  expect(updateRecords(folder.dir)).toEqual([]);
  expect(readFileSync(folder.backup).equals(folder.backupBytes), "the backup, byte for byte").toBe(true);
}

beforeAll(async () => {
  await buildInterruptedTemplate();
});

// --- R1: a database that is running is only waited for -------------------------------------------

describe("install.sh --update, an unfinished update and a database that runs but does not answer (#2021)", () => {
  it.each(["running", "restarting"])("%s and slow: said so, waited for, never started or stopped, then the update is carried on", (container) => {
    const folder = unfinished();
    const db = downDocker({ container, ...SLOW });
    const result = updateDetached(folder.dir, db.env);
    expect(times(result, WAITING), output(result)).toBe(1);
    expect(output(result)).not.toContain(D1);
    expectFinished(result, folder);
    expect(beforeEngine(result).filter(touchesContainers), "no up, start or stop").toEqual([]);
    expect(callLines(result).filter((line) => isDbStart(line) || isDbStop(line)), "nor at the exit").toEqual([]);
    expect(output(result)).not.toContain(STOPPING);
    expect(db.running()).toBe(true);
  });

  it.each([
    ["running", {}],
    ["restarting", {}],
    ["running", { "database-volume": null }],
  ])("%s and never answers (record %j): refused with its own words, nothing started, stopped or changed", (container, changes) => {
    const folder = unfinished("committed", changes);
    const before = filesOnly(folder.dir);
    const db = downDocker({ container, DB_NEVER_READY: "1", ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "2" });
    const result = updateDetached(folder.dir, db.env);
    expect(times(result, WAITING), output(result)).toBe(1);
    expect(output(result)).toContain(NOT_ANSWERING);
    expect(output(result)).not.toContain(D1);
    expect(output(result)).not.toContain(START_ORBIT);
    expect(output(result)).not.toContain(STOPPING);
    expect(result.status).not.toBe(0);
    expect(terminalFailure(result.stdout)).toMatch(RETRY);
    expectNothingDone(result, folder, before);
    expect(db.state(), "as it was").toBe(container);
  });

  it("a later refusal does not stop it", () => {
    const folder = unfinished();
    const before = filesButOwner(folder);
    const db = downDocker({ container: "running", ...SLOW, ...NO_ROOM });
    const result = updateDetached(folder.dir, db.env);
    expect(output(result)).toContain(WAITING);
    expect(output(result)).toContain(NO_ROOM_WORDS);
    expect(output(result)).not.toContain(STOPPING);
    expect(changesMade(result), "no container created, started or stopped, no engine run").toEqual([]);
    expect(filesButOwner(folder), "every file, byte for byte, but the record's pid and pid-start").toEqual(before);
    expect(db.running()).toBe(true);
  });

  it("a later signal does not stop it", async () => {
    const folder = unfinished();
    const db = downDocker({ container: "running", ...SLOW, FAKE_STATE_DIR: scratchDir("state-2028r"), FAKE_MEASURE_SCRIPT: JSON.stringify([{ hang: true }]) });
    const result = await runInstallSignalled(folder.dir, updateEnv(db.env), { signal: "SIGTERM", marker: "hung-measure", args: ["--plain", "--update"] });
    expect(result.signalSent, output(result)).toBe(true);
    expect(result.status).toBe(143);
    expect(output(result)).toContain(WAITING);
    expect(output(result)).not.toContain(STOPPING);
    expect(changesMade(result)).toEqual([]);
    expect(db.running()).toBe(true);
  });

  it.each(["ps", "inspect"])("its state cannot be read (%s fails): the refusal of a database that could not be started, nothing started or stopped", (way) => {
    const folder = unfinished();
    const before = filesOnly(folder.dir);
    const db = downDocker({ DB_STATE_UNREADABLE: way });
    const result = updateDetached(folder.dir, db.env);
    expect(output(result)).toContain(NOT_STARTED);
    expect(output(result)).not.toContain(START_ORBIT);
    expect(output(result)).not.toContain(WAITING);
    expect(result.status).not.toBe(0);
    expect(terminalFailure(result.stdout)).toMatch(RETRY);
    expectNothingDone(result, folder, before);
    expect(db.state()).toBe("exited");
  });

  it("no container: as a stopped one: made, started, carried on", () => {
    const folder = unfinished();
    const db = downDocker({ container: "missing" });
    const result = updateDetached(folder.dir, db.env);
    expect(output(result)).toContain(D1);
    expect(output(result)).not.toContain(WAITING);
    expectFinished(result, folder);
    expect(beforeEngine(result).filter(touchesContainers).map(compose)).toEqual([DB_CONTAINER_STEP, "start orbit-db"]);
  });
});

// --- R2: no other container ----------------------------------------------------------------------

describe("install.sh --update, starting the database for an unfinished update touches no other container (#2021)", () => {
  // The fake docker's orbit-app runs throughout: only orbit-db has a stopped container here.
  it("Orbit's application running, and a later refusal: the database's container made, started and stopped; nothing else", () => {
    const folder = unfinished();
    const db = downDocker(NO_ROOM);
    const result = updateDetached(folder.dir, db.env);
    expect(output(result)).toContain(NO_ROOM_WORDS);
    const touched = callLines(result).filter(touchesContainers).map(compose);
    expect(touched).toEqual([DB_CONTAINER_STEP, "start orbit-db", expect.stringMatching(/^stop\b.* orbit-db$/u)]);
    expectOneStop(result, db);
  });
});

// --- R3: the database's image is not here ---------------------------------------------------------

describe("install.sh --update, starting the database for an unfinished update when its image is not here (#2021)", () => {
  const PULL_EVENT = (state) => new RegExp(`phase=preparation component=database state=${state} reason=service-preparation action=pull`, "u");

  it("the image is pulled before the container is made, with today's events; no other image", () => {
    const folder = unfinished();
    const db = downDocker({ DB_IMAGE_GONE: "1" });
    const result = updateDetached(folder.dir, db.env);
    const calls = callLines(result);
    const up = calls.findIndex(isNoStartUp);
    expect(up, "the containers step").toBeGreaterThanOrEqual(0);
    expect(calls.slice(0, up).filter(isPull).map(compose), "one pull, before the containers step").toEqual([expect.stringMatching(/^pull\b.* orbit-db$|^pull orbit-db$/u)]);
    expect(result.stdout).toMatch(PULL_EVENT("starting"));
    expect(result.stdout).toMatch(PULL_EVENT("completed"));
    expectFinished(result, folder);
  });

  it("the image is here: nothing pulled for it", () => {
    const folder = unfinished();
    const result = updateDetached(folder.dir, downDocker().env);
    expectFinished(result, folder);
    expect(beforeEngine(result).filter(isPull)).toEqual([]);
  });

  it("the pull fails: today's words for that image, no container made, started or stopped, the record unchanged", () => {
    const folder = unfinished();
    const before = filesOnly(folder.dir);
    const db = downDocker({ DB_IMAGE_GONE: "1", FAKE_COMPOSE_PULL_FAIL: "orbit-db", FAKE_COMPOSE_PULL_STDERR: "Error response from daemon: registry unreachable\n" });
    const result = updateDetached(folder.dir, db.env);
    expect(output(result)).toContain("Could not prepare the Orbit database image.");
    expect(result.status).not.toBe(0);
    expect(terminalFailure(result.stdout), output(result)).toMatch(/ reason=image-registry action=retry( |$)/u);
    expect(callLines(result).filter(touchesContainers)).toEqual([]);
    expect(callLines(result).filter(isApplyRun)).toEqual([]);
    expect(filesOnly(folder.dir)).toEqual(before);
    expect(db.running()).toBe(false);
  });

  describe("and somebody else starts the database during the pull", () => {
    const STARTED_BY_ANOTHER = { DB_IMAGE_GONE: "1", DB_PULL_STARTS: "1" };
    /** Pulled; then no container made, started or stopped, not at the exit either: the database still runs. */
    function expectOnlyPulled(calls, db) {
      expect(calls.filter(isPull), "the pull").toHaveLength(1);
      expect(calls.filter(touchesContainers), "no up, start or stop").toEqual([]);
      expect(db.running(), "not stopped at the exit").toBe(true);
    }

    it("it answers: said so, only waited for, then the update is carried on", () => {
      const folder = unfinished();
      const db = downDocker(STARTED_BY_ANOTHER);
      const result = updateDetached(folder.dir, db.env);
      expectFinished(result, folder);
      expect(times(result, WAITING), output(result)).toBe(1);
      expect(output(result)).not.toContain(STOPPING);
      expectOnlyPulled(beforeEngine(result), db);
      expect(callLines(result).filter((line) => isDbStart(line) || isDbStop(line)), "nor later").toEqual([]);
    });

    it.each([
      ["it never answers", { DB_NEVER_READY: "1", ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "2" }, NOT_ANSWERING, 1],
      ["its state cannot be read after the pull", { DB_UNREADABLE_AFTER_PULL: "1" }, NOT_STARTED, 0],
    ])("%s: refused with its own words, nothing started, stopped or changed", (_label, fault, words, waiting) => {
      const folder = unfinished();
      const before = filesOnly(folder.dir);
      const db = downDocker({ ...STARTED_BY_ANOTHER, ...fault });
      const result = updateDetached(folder.dir, db.env);
      expect(output(result)).toContain(words);
      expect(times(result, WAITING), output(result)).toBe(waiting);
      expect(output(result)).not.toContain(START_ORBIT);
      expect(output(result)).not.toContain(STOPPING);
      expect(result.status).not.toBe(0);
      expect(terminalFailure(result.stdout)).toMatch(RETRY);
      expectOnlyPulled(callLines(result), db);
      expect(callLines(result).filter(isApplyRun)).toEqual([]);
      expect(filesOnly(folder.dir), "record, backup and every other file, byte for byte").toEqual(before);
    });
  });
});

// --- R6: a restore did not finish either ----------------------------------------------------------

describe("install.sh --update, the database down, an unfinished update and an unfinished restore (#2021)", () => {
  const OURS = "fedcba9876543210fedcba9876543210";
  const journal = (dir, owner) => {
    mkdirSync(join(dir, ".orbit-restore"), { mode: 0o700 });
    writeFileSync(join(dir, ".orbit-restore", "restore.journal"), `format_version=1\nrestore_id=abc123\nstate=documents-replaced\ninstall_id=${owner}\ndatabase_sha256=${"1".repeat(64)}\ndocuments_sha256=${"2".repeat(64)}\ndocument_kek_sha256=${"3".repeat(64)}\n`, { mode: 0o600 });
  };
  /** The folder, its record's backup in a folder of its own when `elsewhere`. */
  const folderWith = (elsewhere = false) => {
    const folder = unfinished();
    writeFileSync(join(folder.dir, ".orbit-install-id"), `${OURS}\n`);
    if (elsewhere) {
      folder.elsewhere = scratchDir("backups-2028r");
      folder.backup = join(folder.elsewhere, "orbit-20261127-101500.tar");
      writeFileSync(folder.backup, folder.backupBytes, { mode: 0o600 });
      writeRecord(folder, { backup: folder.backup });
    }
    return folder;
  };

  it.each([
    ["the pending marker", () => {
      const folder = folderWith();
      writeFileSync(join(folder.dir, ".orbit-restore-pending"), "");
      return { folder, env: {}, command: RECOVER_LINE };
    }],
    ["a journal in the usual backup folder", () => {
      const folder = folderWith();
      journal(join(folder.dir, "backups"), OURS);
      return { folder, env: {}, command: RECOVER_LINE };
    }],
    ["a journal in this run's own backup folder", () => {
      const folder = folderWith();
      const own = scratchDir("own-backups-2028r");
      journal(own, OURS);
      return { folder, env: { ORBIT_BACKUP_DIR: own }, command: `ORBIT_BACKUP_DIR=${own} ${RECOVER_LINE}` };
    }],
    ["a journal in the folder of the record's backup", () => {
      const folder = folderWith(true);
      journal(folder.elsewhere, OURS);
      return { folder, env: {}, command: `ORBIT_BACKUP_DIR=${folder.elsewhere} ${RECOVER_LINE}` };
    }],
  ])("%s: the restore's command, not the advice to start Orbit; nothing started", (_label, build) => {
    const { folder, env, command } = build();
    const before = filesOnly(folder.dir);
    const elsewhere = folder.elsewhere ? treeSnapshot(folder.elsewhere) : null;
    const db = downDocker(env);
    const result = updateDetached(folder.dir, db.env);
    expect(output(result)).toContain(`Keep Orbit stopped and run ${command} (or ${command.replace("--recover", "--finish")} if Orbit is running the restored data), then run the update again.`);
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${command}`]);
    expect(terminalFailure(result.stdout)).toMatch(/ action=repair( |$)/u);
    expect(output(result)).not.toContain(START_ORBIT);
    expect(output(result)).not.toContain(D1);
    expect(result.status).not.toBe(0);
    expectNothingDone(result, folder, before);
    if (elsewhere) expect(treeSnapshot(folder.elsewhere)).toEqual(elsewhere);
    expect(db.running()).toBe(false);
  });

  it("another install's journal in the folder of the record's backup: carried on", () => {
    const folder = folderWith(true);
    journal(folder.elsewhere, "0123456789abcdef0123456789abcdef");
    const result = updateDetached(folder.dir, downDocker().env);
    expect(output(result)).toContain(D1);
    expectFinished(result, folder);
  });
});

// --- also to be proved: what is left of a database this run started -------------------------------

describe("install.sh --update, the database this run started, when the run does not end well (#2021)", () => {
  it.each(["INT", "TERM", "HUP"])("%s during the exit's clean-up, after a refusal: the stop is not skipped", (signal) => {
    const folder = unfinished();
    const db = downDocker({ ...NO_ROOM, DB_SIGNAL_AT: "stop", DB_SIGNAL: signal });
    const result = updateDetached(folder.dir, db.env);
    expect(db.signalled(), output(result)).toBe(true);
    expect(result.status).not.toBe(0);
    expect(callLines(result).filter(isDbStop)).not.toEqual([]);
    expect(db.running()).toBe(false);
  });

  const BY_SIGNAL = { DB_SIGNAL_AT: "probe", DB_SIGNAL: "INT", DB_NEVER_READY: "1" };
  it.each([
    ["after a first signal, before the clean-up's first command", "first", BY_SIGNAL],
    ["after a first signal, before the stop is announced", "line", BY_SIGNAL],
    ["after a refusal, before the clean-up's first command", "first", NO_ROOM],
  ])("a signal just as the exit's clean-up begins, %s: the stop is not skipped", (_label, at, ending) => {
    const folder = unfinished();
    const late = signalInCleanup("TERM", at);
    const db = downDocker({ ...late.env, ...ending });
    const result = updateDetached(folder.dir, db.env);
    if (ending === BY_SIGNAL) expect(db.signalled(), output(result)).toBe(true);
    else expect(output(result)).toContain(NO_ROOM_WORDS);
    expect(late.sent(), "the signal in the clean-up was sent").toBe(true);
    expect(result.status).not.toBe(0);
    expect(callLines(result).filter(isDbStop), output(result)).toHaveLength(1);
    expect(db.running()).toBe(false);
  });

  it.each([
    ["at once", 0],
    ["a moment later", 40],
  ])("a second signal %s after the first: the database is stopped all the same", async (_label, afterMs) => {
    const folder = unfinished();
    const db = downDocker({ FAKE_STATE_DIR: scratchDir("state-2028r"), FAKE_MEASURE_SCRIPT: JSON.stringify([{ hang: true }]) });
    const result = await runInstallSignalled(folder.dir, updateEnv(db.env), { signal: "SIGINT", marker: "hung-measure", args: ["--plain", "--update"], then: { signal: "SIGTERM", afterMs } });
    expect(result.signalSent, output(result)).toBe(true);
    expect([130, 143]).toContain(result.status);
    expect(callLines(result).filter(isDbStop)).not.toEqual([]);
    expect(db.running()).toBe(false);
  });

  it.each([
    ["INT", "start", 130],
    ["TERM", "start", 143],
    ["HUP", "start", 129],
    ["TERM", "probe", 143],
  ])("%s while the database is being started (in its %s call): left stopped, exit %i", (signal, at, status) => {
    const folder = unfinished();
    const before = filesOnly(folder.dir);
    const db = downDocker({ DB_SIGNAL_AT: at, DB_SIGNAL: signal, ...(at === "probe" ? { DB_NEVER_READY: "1" } : {}) });
    const result = updateDetached(folder.dir, db.env);
    expect(db.signalled(), output(result)).toBe(true);
    expect(result.status, output(result)).toBe(status);
    const calls = callLines(result);
    expect(calls.findLastIndex(isDbStop), "stopped after its start").toBeGreaterThan(calls.findLastIndex(isDbStart));
    expect(db.running()).toBe(false);
    expect(filesOnly(folder.dir)).toEqual(before);
  });

  it("another update is running by the time this one refuses: its database is not stopped", () => {
    const folder = unfinished();
    const { pid, start } = liveProcess();
    const other = join(scratchDir("record-2028r"), "update-record");
    writeFileSync(other, `from-image=${OLD_IMAGE}\nto-image=${NEW_IMAGE}\nto-version=${TO}\nstate=backing-up\npid=${pid}\npid-start=${start}\n`, { mode: 0o600 });
    const dated = join(folder.dir, "orbit-install-backups", "20261224T101500Z");
    const db = downDocker({ ...NO_ROOM, DB_MEASURE_HOOK: `mkdir -m 700 '${dated}' && cp -p '${other}' '${dated}/update-record'` });
    const result = updateDetached(folder.dir, db.env);
    expect(updateRecords(folder.dir), "the other update's record was there").toHaveLength(2);
    expect(result.status).not.toBe(0);
    expect(callLines(result).some(isDbStart), output(result)).toBe(true);
    expect(callLines(result).filter(isDbStop)).toEqual([]);
    expect(output(result)).not.toContain(STOPPING);
    expect(db.running()).toBe(true);
  });

  it("the engine's run fails: from there on the calls of a run that found the database up, and no stop of its own", () => {
    const fails = { FAKE_ENGINE_EXIT: "1" };
    const afterEngine = (result) => {
      const calls = callLines(result);
      const apply = calls.findIndex(isApplyRun);
      expect(apply, output(result)).toBeGreaterThanOrEqual(0);
      return calls.slice(apply + 1).filter((line) => touchesContainers(line)).map(compose);
    };
    const reference = unfinished();
    const up = updateDetached(reference.dir, fails);
    expect(up.status, "fails with the database up").not.toBe(0);
    const folder = unfinished();
    const db = downDocker(fails);
    const result = updateDetached(folder.dir, db.env);
    expect(result.status).toBe(up.status);
    expect(callLines(result).some(isDbStart)).toBe(true);
    expect(afterEngine(result)).toEqual(afterEngine(up));
    expect(callLines(result).filter(isDbStop)).toEqual([]);
    expect(output(result)).not.toContain(STOPPING);
    expect(updateRecords(folder.dir).length, "the record kept or closed as there").toBe(updateRecords(reference.dir).length);
    expect(envImage(folder.dir)).toBe(envImage(reference.dir));
  });
});
