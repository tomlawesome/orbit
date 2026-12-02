// #1987 (slice 4 of #1573): an update whose new build is not healthy is rolled
// back to the verified checkpoint. Written from the specification alone (issue
// #1987 and note 74182, decisions 3 to 8), before the change. Fixture:
// install-update-1987-fixture.mjs (v1.1.0 installed, updated to v1.2.0 by the
// real engine against the fake docker); the folder's scripts/restore.sh is the
// suites' fake (install-test-support.mjs), which logs how it was run.
//
// Choices made here, where the spec gives no form:
// - The rollback's steps are found in the call log: `compose stop` with no
//   service named, the staged copies' moves (names holding `.orbit-rollback.`),
//   `compose up ... --no-start`, `compose start orbit-db`, restore.sh, then a
//   `compose start` with no service named and the application probe.
// - "orbit-app is stopped and orbit-db left running" (steps 4 and 5) is a
//   `compose stop` naming orbit-app, and no stop, rm or down of orbit-db or of
//   the whole stack, after the step failed.
// - A failed switch is made by failing the second rename of a staged copy, so
//   at least one entry was switched whatever the order of the entries.
// - Paths in the lines are compared as the same string as `update backup
//   path=` and the plan's `backup-dir=`; the test folders hold nothing that
//   percent-encoding or `printf %q` would change.
//
// Amended by #1988 rulings S and T (notes 75029, 75034): every stop that leaves
// the record `rolling-back` ends with the line that sends the person back to the
// update (AGAIN_LINE), and the checks row does not; the "data, never ran" row
// names the repair line; the "data, interrupted" row's data text drops "after the
// command, restore it with ..."; a rollback that reached `started` and stops
// before its data step leaves the "do not start" guard in the folder.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { assetsRoot, imageRepository, makePreprovisionedDeployment, makeTarget, realPath, recognisedVolume, repositoryRoot, runInstall, scratchDir, terminalFailure } from "./install-test-support.mjs";
import { GUARD, expectGuard } from "./install-update-1988-fixture.mjs";
import {
  AGAIN_LINE,
  FROM,
  NEW_IMAGE,
  NEW_BUILD_STOPPED,
  NOT_READY,
  OLD_IMAGE,
  RECOVER_LINE,
  REPAIR_LINE,
  ROOM_LINE,
  TO,
  answer,
  backupPathOf,
  callIndex,
  callLines,
  composeRest,
  composeTrace,
  envImage,
  expectAppStoppedDatabaseLeft,
  expectCompleteRollback,
  expectIncompleteRollback,
  expectRolledBackLines,
  expectStoppedLines,
  folderState,
  installed,
  isAppProbe,
  isNoStartUp,
  isStackStart,
  isStackStop,
  isUpdateUp,
  leftoverRecords,
  lines,
  listAll,
  orbitLines,
  planOf,
  recordLeft,
  recordWritesInCalls,
  restoreRuns,
  rollbackLineOf,
  update,
  updateEnv,
  writeOf,
} from "./install-update-1987-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2 });

const APP_TIMEOUT = /^phase=application component=application state=failed reason=health-timeout /u;
const VOLUME = recognisedVolume("orbit", OLD_IMAGE).volume;
const VOLUME_LS = `docker volume ls --filter name=^${VOLUME}$ --format {{.Name}}`;
const DB_GONE = `Orbit's database volume, ${VOLUME}, is missing or could not be checked, and an empty one was not created`;
const SERVICE_IMAGE = "docker.io/library/postgres:16-fake";
const DIGEST_IMAGE = `registry.example/orbit-db@sha256:${"a".repeat(64)}`;
const STRANGER_IMAGE = `${imageRepository}@sha256:${"f".repeat(64)}`;
const isRollbackMove = (line) => line.startsWith("mv ") && line.includes(".orbit-rollback.");
const isRestore = (line) => line.startsWith("restore.sh ");
const isInspect = (image) => (line) => line.startsWith("docker image inspect ") && line.endsWith(` ${image}`);
// Plain `compose config` (Compose v2.0/v2.1 have no `config --images`): the images are its `image:` lines.
const isConfig = (what) => (line) => line.startsWith("docker compose ") && composeRest(line) === `config${what ? " " + what : ""}`;
/** The `compose stop <service>...` lines after index `from` (the stops that name services). */
const serviceStops = (result, from) => callLines(result).slice(from + 1).filter((line) => line.startsWith("docker compose ") && /^stop\b/u.test(composeRest(line)) && /\borbit-/u.test(composeRest(line)));
const servicesNamed = (line) => composeRest(line).split(" ").filter((word) => /^orbit-/u.test(word)).sort();
/** A folder state without the rollback's "do not start" guard (#1988 ruling T). */
const withoutGuard = (state) => Object.fromEntries(Object.entries(state).filter(([name]) => name !== `${GUARD}/` && !name.startsWith(`${GUARD}/`)));
const rollbackStart = (result) => {
  const calls = callLines(result);
  return callIndex(calls, isStackStop, callIndex(calls, isUpdateUp));
};

describe("install.sh --update: a complete rollback (#1987)", () => {
  it("puts the previous version back: the events, the lines, the folder as it was, the backup kept, exit 1", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, NOT_READY);
    expect(result.status).toBe(1);
    const backup = expectCompleteRollback(result, APP_TIMEOUT);
    expectRolledBackLines(result, "Orbit did not report ready within 5 s", backup);
    expect(folderState(targetDir)).toEqual(before);
    expect(envImage(targetDir)).toBe(OLD_IMAGE);
    expect(leftoverRecords(targetDir), "the files copy and the record are removed").toEqual([]);
    expect(existsSync(backup), "the backup is kept").toBe(true);
    expect(listAll(targetDir).filter((path) => /\.orbit-rollback\.|\.orbit-engine\.lock/u.test(path))).toEqual([]);
  });

  it("runs the steps in order, each recorded first: stop, files, up --no-start, start orbit-db, restore.sh, start, the gate", () => {
    const result = update(installed(), NEW_BUILD_STOPPED);
    expect(result.status).toBe(1);
    const calls = callLines(result);
    const stop = rollbackStart(result);
    const files = callIndex(calls, isRollbackMove, stop);
    const create = callIndex(calls, isNoStartUp, files);
    const database = callIndex(calls, (line) => /^start orbit-db$/u.test(line.replace(/^docker compose --project-name \S+ --env-file \S+ /u, "")), create);
    const restore = callIndex(calls, isRestore, database);
    const start = callIndex(calls, isStackStart, restore);
    const probe = callIndex(calls, isAppProbe, start);
    expect([stop, files, create, database, restore, start, probe].every((index) => index >= 0), [stop, files, create, database, restore, start, probe].join(" ")).toBe(true);
    const writes = recordWritesInCalls(result);
    const up = callIndex(calls, isUpdateUp);
    const steps = writes.filter(({ at }) => at > up).map(({ fields }) => ({ state: fields.state, step: fields.step, reached: fields.reached }));
    expect(steps).toEqual([
      { state: "rolling-back", step: "stop", reached: "started" },
      { state: "rolling-back", step: "files", reached: "started" },
      { state: "rolling-back", step: "containers", reached: "started" },
      { state: "rolling-back", step: "data", reached: "started" },
      { state: "rolling-back", step: "health", reached: "started" },
      { state: "rolled-back", step: undefined, reached: undefined },
    ]);
    expect(writeOf(writes, { step: "stop" }, up).at).toBeLessThan(stop);
    expect(writeOf(writes, { step: "files" }, up).at).toBeLessThan(files);
    expect(writeOf(writes, { step: "containers" }, up).at).toBeLessThan(create);
    expect(writeOf(writes, { step: "data" }, up).at).toBeLessThan(restore);
    expect(writeOf(writes, { step: "health" }, up).at).toBeLessThan(start);
    expect(writeOf(writes, { state: "rolled-back" }, up).at).toBeGreaterThan(probe);
  });

  it("stages each entry with cp -a beside its destination as <name>.orbit-rollback.<pid>, then renames it in", () => {
    const result = update(installed(), NEW_BUILD_STOPPED);
    expect(result.status).toBe(1);
    const calls = callLines(result).slice(rollbackStart(result));
    expect(calls.some((line) => /^cp -a\b.*\.env-orbit\.orbit-rollback\.\d+$/u.test(line)), calls.filter((line) => line.startsWith("cp ")).join("\n")).toBe(true);
    expect(calls.some((line) => /^cp -a\b.*\.orbit-secrets\.orbit-rollback\.\d+$/u.test(line)), "the secrets folder is staged as one entry").toBe(true);
    expect(calls.some((line) => /^mv\b.*\.env-orbit\.orbit-rollback\.\d+ \S*\.env-orbit$/u.test(line))).toBe(true);
    expect(calls.some((line) => /^mv\b.*\.orbit-secrets\.orbit-rollback\.\d+ \S*\.orbit-secrets$/u.test(line))).toBe(true);
  });

  it("runs restore.sh from the folder, the previous release's copy, with --yes <backup> and the three variables", () => {
    const targetDir = installed();
    const env = NEW_BUILD_STOPPED;
    const result = update(targetDir, env);
    expect(result.status).toBe(1);
    const backup = backupPathOf(result.stdout);
    const plan = planOf(result.stdout);
    const runs = restoreRuns(result);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      argv: ["--yes", backup],
      release: "installed",
      ORBIT_NONINTERACTIVE_RESTORE: "true",
      ORBIT_BACKUP_DIR: plan["backup-dir"],
      // install.sh hands its readiness bound to the restore as ORBIT_RESTORE_HEALTH_SECONDS.
      ORBIT_RESTORE_HEALTH_SECONDS: updateEnv(env).ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS,
      ORBIT_IMAGE: OLD_IMAGE,
    });
    expect(realPath(runs[0].cwd)).toBe(realPath(targetDir));
  });

  it("exports the previous ORBIT_IMAGE for every Compose call from the containers step on", () => {
    const result = update(installed(), NEW_BUILD_STOPPED);
    expect(result.status).toBe(1);
    const trace = composeTrace(result);
    const create = trace.findIndex((entry) => entry.sub === "up" && entry.argv.includes("--no-start"));
    expect(create, "the rollback's up --no-start").toBeGreaterThanOrEqual(0);
    expect(trace.slice(create).filter((entry) => entry.orbitImage !== OLD_IMAGE).map((entry) => entry.argv.join(" "))).toEqual([]);
    expect(trace[create].argv).toEqual(expect.arrayContaining(["-d", "--no-build", "--no-start", "--remove-orphans"]));
  });

  it("never pulls an image during the rollback", () => {
    const result = update(installed(), NEW_BUILD_STOPPED);
    expect(result.status).toBe(1);
    const calls = callLines(result).slice(rollbackStart(result));
    expect(calls.filter((line) => /^docker (compose .* )?pull\b/u.test(line))).toEqual([]);
  });

  it("an update that fails before compose up rolls back files and containers without a restore (data=unchanged)", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = update(targetDir, { FAKE_COMPOSE_CONFIG_FAIL: "1" });
    expect(result.status).toBe(1);
    expectCompleteRollback(result, / state=failed /u, { data: "unchanged" });
    expect(restoreRuns(result)).toEqual([]);
    expect(result.calls).not.toMatch(/^restore\.sh /mu);
    const said = orbitLines(result.stderr);
    expect(said.at(-2)).toBe(`Orbit installer: the previous version, ${FROM}, is running again with your settings and data as they were before the update.`);
    expect(said.at(-3)).toMatch(new RegExp(`^Orbit installer: the update to ${TO.replaceAll(".", "\\.")} failed: .+\\.$`, "u"));
    expect(folderState(targetDir)).toEqual(before);
    expect(envImage(targetDir)).toBe(OLD_IMAGE);
  });

  it("a failed compose up rolls the update back (replaces install.rollback.test.mjs 'never rolls back an update', overruled by #1987)", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    const result = update(targetDir, { FAKE_COMPOSE_UP_FAIL: "1" });
    expect(result.status).toBe(1);
    expect(callLines(result).some(isUpdateUp), "the update did try to start the new build").toBe(true);
    expectCompleteRollback(result, / state=failed /u);
    expect(folderState(targetDir)).toEqual(before);
    expect(envImage(targetDir)).toBe(OLD_IMAGE);
  });

  it("a rollback from before the start records reached=committed and skips the data step", () => {
    const result = update(installed(), { FAKE_COMPOSE_CONFIG_FAIL: "1" });
    expect(result.status).toBe(1);
    const rollingBack = recordWritesInCalls(result).filter(({ fields }) => fields.state === "rolling-back");
    expect(rollingBack.length).toBeGreaterThan(0);
    expect(new Set(rollingBack.map(({ fields }) => fields.reached))).toEqual(new Set(["committed"]));
  });

  it("moves the paths the update added to orbit-install-backups/<stamp>/update-added/, ignoring lines that are not plain relative paths", () => {
    const targetDir = installed();
    const outside = join(scratchDir("outside-1987"), "outside.txt");
    writeFileSync(outside, "not Orbit's\n");
    const sibling = join(dirname(targetDir), `sibling-1987-${process.pid}.txt`);
    writeFileSync(sibling, "beside the folder\n");
    // The folder before the update lacks scripts/end-maintenance.sh (an older release's shape); the new release lists and writes it.
    rmSync(join(targetDir, "scripts", "end-maintenance.sh"));
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, {
      ...NOT_READY,
      FAKE_UP_HOOK: [
        `printf '%s\\n' ${JSON.stringify(outside)} ${JSON.stringify(`../${sibling.split("/").at(-1)}`)} "scripts/tab$(printf '\\t')name.sh" >> .orbit-files`,
        `printf 'x\\n' > "scripts/tab$(printf '\\t')name.sh"`,
      ].join("\n"),
    });
    expect(result.status).toBe(1);
    expectCompleteRollback(result, APP_TIMEOUT);
    const added = listAll(join(targetDir, "orbit-install-backups")).filter((path) => /^[^/]+\/update-added\//u.test(path));
    expect(added).toContain(`${added[0]?.split("/")[0]}/update-added/scripts/end-maintenance.sh`);
    expect(existsSync(join(targetDir, "scripts", "end-maintenance.sh")), "the added script is not left runnable").toBe(false);
    expect(readFileSync(outside, "utf8"), "an absolute line is ignored").toBe("not Orbit's\n");
    expect(readFileSync(sibling, "utf8"), "a .. line is ignored").toBe("beside the folder\n");
    expect(existsSync(join(targetDir, "scripts", "tab\tname.sh")), "a line with a control character is ignored").toBe(true);
    expect(leftoverRecords(targetDir)).toEqual([]);
  });

  it("after the rollback's start, removes orbit-clamav when the put-back .env-orbit has DOCUMENT_SCAN_MODE=disabled", () => {
    const targetDir = installed();
    const environment = readFileSync(join(targetDir, ".env-orbit"), "utf8");
    writeFileSync(join(targetDir, ".env-orbit"), /^DOCUMENT_SCAN_MODE=/mu.test(environment) ? environment.replace(/^DOCUMENT_SCAN_MODE=.*$/mu, "DOCUMENT_SCAN_MODE=disabled") : `${environment}DOCUMENT_SCAN_MODE=disabled\n`);
    const result = update(targetDir, NEW_BUILD_STOPPED);
    expect(result.status).toBe(1);
    const calls = callLines(result);
    const start = callIndex(calls, isStackStart, callIndex(calls, isRestore));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(callIndex(calls, (line) => / rm -s -f orbit-clamav$/u.test(line), start), "orbit-clamav removed after the rollback's start").toBeGreaterThan(start);
  });
});

describe("install.sh --update: where a rollback stops, and its one command (#1987 decisions 5 to 7)", () => {
  it("the checks: no regular files/.env-orbit: nothing changed, Orbit stopped, the record as it was, the repair line", () => {
    const targetDir = installed();
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_UP_HOOK: "rm -f orbit-install-backups/*/files/.env-orbit" });
    const backup = expectIncompleteRollback(result, { fields: "files=kept containers=stopped data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the copy of the previous files is missing or does not match the update's record",
      files: "the new version's",
      containers: "stopped",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
      again: false,
    });
    expect(recordLeft(targetDir)).toMatchObject({ state: "started" });
    expect(recordLeft(targetDir).step).toBeUndefined();
    expect(callLines(result).some(isStackStop)).toBe(true);
    expect(callLines(result).some(isNoStartUp)).toBe(false);
    expect(restoreRuns(result)).toEqual([]);
    expect(envImage(targetDir)).toBe(NEW_IMAGE);
  });

  it("the checks: files/.env-orbit names another image than the record's from-image: the same stop", () => {
    const targetDir = installed();
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_UP_HOOK: `sed -i 's|^ORBIT_IMAGE=.*|ORBIT_IMAGE=${STRANGER_IMAGE}|' orbit-install-backups/*/files/.env-orbit` });
    const backup = expectIncompleteRollback(result, { fields: "files=kept containers=stopped data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the copy of the previous files is missing or does not match the update's record",
      files: "the new version's",
      containers: "stopped",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
      again: false,
    });
    expect(recordLeft(targetDir).state).toBe("started");
  });

  it("the checks: the previous image is gone: docker pull <from-image> as the command, and the image is never pulled", () => {
    const targetDir = installed();
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_IMAGE_GONE_AFTER_UP: OLD_IMAGE });
    const command = `docker pull ${OLD_IMAGE}`;
    const backup = expectIncompleteRollback(result, { fields: "files=kept containers=stopped data=unchanged", command, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the previous build's image is no longer on this machine",
      files: "the new version's",
      containers: "stopped",
      data: `not restored; the backup is ${backup}`,
      command,
      again: false,
    });
    // Never pulled during the rollback (note 74182, decision 5): from the stop after the update's start on.
    const stop = rollbackStart(result);
    expect(stop, "Orbit stopped after the update's start").toBeGreaterThanOrEqual(0);
    expect(callLines(result).slice(stop).filter((line) => /^docker (compose .* )?pull\b/u.test(line))).toEqual([]);
    expect(recordLeft(targetDir).state).toBe("started");
  });

  it("stop: compose stop fails: containers=unknown, `may still be running`, step=stop, the repair line", () => {
    const targetDir = installed();
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_COMPOSE_STOP_ALL_FAIL: "1" });
    const backup = expectIncompleteRollback(result, { fields: "files=kept containers=unknown data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "Orbit's containers could not be stopped",
      files: "the new version's",
      containers: "may still be running",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "stop", reached: "started" });
  });

  it("files: a staged copy cannot be made: files=kept, nothing live changed, the staged copies removed, step=files", () => {
    const targetDir = installed();
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_CP_FAIL_ROLLBACK: "1" });
    const backup = expectIncompleteRollback(result, { fields: "files=kept containers=stopped data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the previous files could not be put back",
      files: "the new version's",
      containers: "stopped",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "files", reached: "started" });
    expect(listAll(targetDir).filter((path) => path.includes(".orbit-rollback."))).toEqual([]);
    expect(envImage(targetDir)).toBe(NEW_IMAGE);
  });

  it("files: a switch fails part-way: files=kept and stderr says the files are partly put back", () => {
    const targetDir = installed();
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_MV_FAIL_SWITCH_AT: "2" });
    const backup = expectIncompleteRollback(result, { fields: "files=kept containers=stopped data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the previous files could not be put back",
      files: "partly put back",
      containers: "stopped",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "files" });
  });

  it("containers: the previous version's containers cannot be created: files=restored, step=containers, the repair line", () => {
    const targetDir = installed();
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_COMPOSE_UP_NO_START_FAIL: "1" });
    const backup = expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the previous version's containers could not be created or its database did not start",
      files: "the previous version's",
      containers: "stopped",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "containers", reached: "started" });
    expect(envImage(targetDir)).toBe(OLD_IMAGE);
    expect(restoreRuns(result)).toEqual([]);
  });

  it("containers: the previous version's database does not start either: the same stop", () => {
    const targetDir = installed();
    const result = update(targetDir, { FAKE_PROBE_FAIL: "orbit-db", FAKE_PROBE_FAIL_AFTER_UP: "1", ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "4" });
    const backup = expectIncompleteRollback(result, {
      fields: "files=restored containers=stopped data=unchanged",
      command: REPAIR_LINE,
      terminal: /^phase=database component=database state=failed reason=database-auth-migration /u,
    });
    expectStoppedLines(result, {
      message: "The database did not become healthy within 4 s",
      whatFailed: "the previous version's containers could not be created or its database did not start",
      files: "the previous version's",
      containers: "stopped",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "containers" });
  });

  it("data, never ran: restore.sh refuses before it changes anything: data=unchanged, its last stderr line, the repair line (#1988 ruling S)", () => {
    const targetDir = installed();
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_RESTORE_EXIT: "1", FAKE_RESTORE_STDERR: "restore.sh: refused before anything changed (fake)" });
    const backup = backupPathOf(result.stdout);
    const command = REPAIR_LINE;
    expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=unchanged", command, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the backup could not be restored",
      files: "the previous version's",
      containers: "stopped, except the database",
      data: `not restored; the backup is ${backup}`,
      command,
    });
    expect(result.stderr).toContain("restore.sh: refused before anything changed (fake)");
    expect(result.stderr, "only restore.sh's last stderr line is shown").not.toContain("restore.sh: working (fake)");
    expect(result.stderr).not.toContain(ROOM_LINE);
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "data", reached: "started" });
    expectAppStoppedDatabaseLeft(result, callIndex(callLines(result), isRestore));
  });

  it.each([["marker"], ["journal"]])(
    "data, interrupted (restore.sh left its %s): data=interrupted, bash scripts/restore.sh --recover, exit 1, orbit-app never started",
    (leaves) => {
      const targetDir = installed();
      // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
      const result = update(targetDir, { ...NOT_READY, FAKE_RESTORE_EXIT: "1", FAKE_RESTORE_LEAVES: leaves });
      const backup = expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=interrupted", command: RECOVER_LINE, terminal: APP_TIMEOUT });
      expectStoppedLines(result, {
        message: "Orbit did not report ready within 5 s",
        whatFailed: "the restore of the backup did not finish",
        files: "the previous version's",
        containers: "stopped, except the database",
        data: `the restore of ${backup} was interrupted`,
        command: RECOVER_LINE,
      });
      expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "data" });
      expectAppStoppedDatabaseLeft(result, callIndex(callLines(result), isRestore));
    },
  );

  it("data, interrupted, with the backup folder elsewhere: ORBIT_BACKUP_DIR=<dir> bash scripts/restore.sh --recover", () => {
    const targetDir = installed();
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, ORBIT_BACKUP_DIR: "deep/nested/backups", FAKE_RESTORE_EXIT: "1", FAKE_RESTORE_LEAVES: "journal" });
    const plan = planOf(result.stdout);
    expect(realPath(plan["backup-dir"])).toBe(realPath(join(targetDir, "deep", "nested", "backups")));
    const command = `ORBIT_BACKUP_DIR=${plan["backup-dir"]} ${RECOVER_LINE}`;
    expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=interrupted", command, terminal: APP_TIMEOUT });
    expect(restoreRuns(result).map((run) => run.ORBIT_BACKUP_DIR)).toEqual([plan["backup-dir"]]);
  });

  it("data: a failed restore after a plan with rollback-room=no adds the short-of-room line", () => {
    const targetDir = installed();
    const mib = 1024 * 1024;
    const result = update(targetDir, {
      ...NEW_BUILD_STOPPED,
      FAKE_MEASURE_STDOUT: `update-measure: database\nupdate-measure: sizes database=${100 * mib} documents=${50 * mib}\n`,
      FAKE_FREE_BYTES: String(400 * mib),
      FAKE_RESTORE_EXIT: "1",
    });
    expect(planOf(result.stdout)["rollback-room"]).toBe("no");
    expect(result.status).toBe(1);
    expect(orbitLines(result.stderr)).toContain(ROOM_LINE);
  });

  it("health: the previous version is not ready either: data=restored, step=health, orbit-app stopped and orbit-db left, the repair line", () => {
    const targetDir = installed();
    // Kept the 503s: asserts the health-timeout reason and message (APP_TIMEOUT, `within 3 s`) (#2045).
    const result = update(targetDir, { FAKE_HEALTH_ANSWERS: JSON.stringify({ "*": [answer(503, { status: "starting", service: "orbit" })] }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "3" });
    const backup = expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=restored", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 3 s",
      whatFailed: "the previous version did not report ready within 3 s",
      files: "the previous version's",
      containers: "stopped, except the database",
      data: `restored from ${backup}`,
      command: REPAIR_LINE,
    });
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "health", reached: "started" });
    const calls = callLines(result);
    expectAppStoppedDatabaseLeft(result, callIndex(calls, isStackStart, callIndex(calls, isRestore)));
  });
});

describe("the documents the rollback changes (#1987 decisions 6 and 7)", () => {
  const read = (path) => readFileSync(join(repositoryRoot, path), "utf8");
  const section = (text, heading) => {
    const start = text.indexOf(heading);
    expect(start, heading).toBeGreaterThanOrEqual(0);
    const rest = text.slice(start + heading.length);
    const next = rest.search(/^#{2,3} /mu);
    return next < 0 ? rest : rest.slice(0, next);
  };

  it("engine-events.md, Recovery command (v0): action=<retry|abort|repair>, and repair on an update whose rollback could not finish", () => {
    const text = section(read("docs/engine-events.md"), "## Recovery command (v0)");
    expect(text).toContain("action=<retry|abort|repair>");
    expect(text.replace(/\s+/gu, " ")).toContain("with `repair`, on an update whose rollback could not finish");
  });

  it("engine-events.md, install.sh after the commit: rewritten for updates (no longer `never rolled back`)", () => {
    const text = section(read("docs/engine-events.md"), "### install.sh after the commit").replace(/\s+/gu, " ");
    expect(text).not.toContain("An update is never rolled back");
    expect(text).toContain("update rollback");
  });

  it("the ORBIT_RESTORE_HEALTH_SECONDS comment is reworded, and identical, in backup.sh, restore.sh and the two recovery-bundle scripts", () => {
    const comments = ["backup.sh", "restore.sh", "export-recovery-bundle.sh", "import-recovery-bundle.sh"].map((name) => {
      const source = read(`scripts/${name}`).split("\n");
      const at = source.findIndex((line) => line.startsWith("wait_for_health() {"));
      expect(at, name).toBeGreaterThan(0);
      let first = at;
      while (first > 0 && source[first - 1].startsWith("#")) first -= 1;
      return source.slice(first, at).join("\n");
    });
    expect(comments[0]).toContain("ORBIT_RESTORE_HEALTH_SECONDS");
    expect(comments[0]).not.toContain("is for the shell's own tests");
    for (const comment of comments) expect(comment).toBe(comments[0]);
  });
});

describe("install.sh --update: rollback faults found in review (#1987)", () => {
  it("files: the lock cannot be made for a reason other than a held lock: the step fails with its one command, no waiting", () => {
    const targetDir = installed();
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_LN_FAIL_LOCK: "1" });
    const backup = expectIncompleteRollback(result, { fields: "files=kept containers=stopped data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the previous files could not be put back",
      files: "the new version's",
      containers: "stopped",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
    // No lock is held by anyone, so nothing is waited for.
    expect(result.stderr).not.toContain("waiting for another configuration change");
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "files" });
  });

  it("files: the live .orbit-secrets is removed and the staged copy cannot be moved in: the staged copy is kept, stderr does not say the new version's files", () => {
    const targetDir = installed();
    expect(existsSync(join(targetDir, ".orbit-secrets")), "the fixture has .orbit-secrets").toBe(true);
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_MV_FAIL_SECRETS_SWITCH: "1" });
    const backup = expectIncompleteRollback(result, { fields: "files=kept containers=stopped data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the previous files could not be put back",
      files: "partly put back",
      containers: "stopped",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
    expect(listAll(targetDir).filter((path) => /^\.orbit-secrets\.orbit-rollback\.\d+$/u.test(path)), "the staged secrets copy is kept").toHaveLength(1);
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "files" });
  });

  it("stop: the record cannot be written: the line, stderr and the one command agree with the table's stop row", () => {
    const targetDir = installed();
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_MV_FAIL_RECORD_STEP: "stop" });
    expect(result.status).toBe(1);
    const backup = backupPathOf(result.stdout);
    const line = rollbackLineOf(result.stdout);
    expect(line).toMatch(new RegExp(`^update rollback result=incomplete files=kept containers=(stopped|unknown) data=unchanged backup=`, "u"));
    const containers = /containers=(\w+)/u.exec(line)[1];
    const said = orbitLines(result.stderr);
    const at = said.indexOf("Orbit installer: the update to v1.2.0 failed: Orbit did not report ready within 5 s.");
    expect(at).toBeGreaterThanOrEqual(0);
    const [whatFailed, state, ...rest] = said.slice(at + 1, at + 5);
    expect(rest).toEqual(["Orbit installer: run this in a terminal, from this folder:", `Orbit installer:   ${REPAIR_LINE}`]);
    // #1988 ruling S: the record was never written `rolling-back`, so the line that sends the person back to the update is not printed.
    expect(recordLeft(targetDir).state).toBe("started");
    expect(said).not.toContain(AGAIN_LINE);
    expect(state).toBe(`Orbit installer: Orbit is stopped. Files: the new version's. Containers: ${containers === "unknown" ? "may still be running" : "stopped"}. Data: not restored; the backup is ${backup}.`);
    // Stopped containers are never reported as ones that could not be stopped.
    if (containers === "stopped") expect(whatFailed).not.toContain("Orbit's containers could not be stopped");
    expect(whatFailed).toMatch(/^Orbit installer: the previous version, v1\.1\.0, could not be put back: .+\.$/u);
    expect(lines(result.stdout).filter((entry) => entry.startsWith("recovery-command: "))).toEqual([`recovery-command: ${REPAIR_LINE}`]);
  });

  it("data: the record cannot be written: the table's `data, never ran` row, the repair line (#1988 ruling S), restore.sh not run", () => {
    const targetDir = installed();
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_MV_FAIL_RECORD_STEP: "data" });
    const backup = backupPathOf(result.stdout);
    const command = REPAIR_LINE;
    expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=unchanged", command, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the backup could not be restored",
      files: "the previous version's",
      containers: "stopped, except the database",
      data: `not restored; the backup is ${backup}`,
      command,
    });
    expect(restoreRuns(result)).toEqual([]);
  });
});

describe("install.sh --update: the rollback never creates the database volume (#1987 decision A)", () => {
  const stopAtVolume = (result, targetDir, before) => {
    const backup = expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: DB_GONE,
      files: "the previous version's",
      containers: "stopped",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "containers", reached: "started" });
    const calls = callLines(result);
    expect(calls.some(isStackStop), "Orbit is stopped").toBe(true);
    expect(calls.some(isNoStartUp), "no up: nothing is created").toBe(false);
    expect(restoreRuns(result)).toEqual([]);
    expect(envImage(targetDir)).toBe(OLD_IMAGE);
    // #1988 ruling T: the rollback reached `started` and its data step has not run, so the "do not start" guard stands.
    expectGuard(targetDir);
    expect(withoutGuard(folderState(targetDir))).toEqual(before);
  };

  it("step 3: the database volume is gone: no up, everything stopped, the containers row, the repair line", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    stopAtVolume(update(targetDir, { ...NOT_READY, FAKE_VOLUME_GONE_IN_ROLLBACK: "1" }), targetDir, before);
  });

  it("step 3: the volume listing fails: the same stop", () => {
    const targetDir = installed();
    const before = folderState(targetDir);
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    stopAtVolume(update(targetDir, { ...NOT_READY, FAKE_VOLUME_LS_FAIL_IN_ROLLBACK: "1" }), targetDir, before);
  });

  it("step 3: the volume is there: it is listed by exact name before the create-only up", () => {
    const result = update(installed(), NEW_BUILD_STOPPED);
    expect(result.status).toBe(1);
    const calls = callLines(result);
    const stop = rollbackStart(result);
    const listing = callIndex(calls, (line) => line === VOLUME_LS, stop);
    const create = callIndex(calls, isNoStartUp, stop);
    expect(listing, "the listing after the rollback's stop").toBeGreaterThan(stop);
    expect(create).toBeGreaterThan(listing);
  });

  it("step 3: neither the plan run nor the apply run named a volume: no listing, the up runs", () => {
    const noVolume = JSON.stringify({ "database-volume": "" });
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(installed(), { ...NOT_READY, FAKE_PLAN_OUTCOME_PATCH: noVolume, FAKE_OUTCOME_PATCH: noVolume, FAKE_VOLUME_LS_FAIL_IN_ROLLBACK: "1" });
    expect(result.status).toBe(1);
    expectCompleteRollback(result, APP_TIMEOUT);
    const calls = callLines(result);
    const stop = rollbackStart(result);
    expect(calls.slice(stop).filter((line) => line.startsWith("docker volume ls"))).toEqual([]);
    expect(callIndex(calls, isNoStartUp, stop)).toBeGreaterThan(stop);
  });
});

/**
 * The EXIT trap's handler, taken from install.sh as it is, in a small bash harness: the update's state is armed (or
 * not) as install.sh does after `update_write_record committed`, the rollback is a stub that records it ran, and the
 * script exits with status 7.
 */
function exitTrapHarness(armed) {
  const source = readFileSync(join(repositoryRoot, "scripts", "install.sh"), "utf8");
  const functionText = (name) => {
    const found = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, "mu").exec(source);
    expect(found, `install.sh defines ${name}()`).not.toBeNull();
    return found[0];
  };
  const names = ["cleanup", "update_fail_and_roll_back", "update_rollback_report", "held_signal", "hold_begin", "percent_encode"];
  return [
    "set -u",
    'rollback_armed=0 update_rollback_armed=0 stop_status="" failure_outlived_stop=0 installer_failure_detail="" installer_failure_notes=()',
    'original_stdout_fd="" original_stderr_fd="" update_backup_dir_made=0 update_readiness_work_dir="" engine_work_dir="" release_manifest_work_dir=""',
    'rollback_keep_originals=0 saved_stty="" update_holding=0 held_signal_status="" update_record_dir="" installer_ui_loaded=1',
    'update_plan_to=9.9.9 update_plan_from=1.0.0 update_backup_path=/backup update_exit_status=1 rb_restore_line="" rb_room_note=0',
    "rb_result=complete rb_files=restored rb_containers=started rb_data=unchanged rb_what_failed=none rb_command=none rb_files_text=- rb_containers_text=- rb_data_text=-",
    "deploy_lock_release() { :; }; release_rollback_copies() { :; }; emit_terminal_failure() { :; }",
    'update_roll_back() { echo "ROLLBACK RAN"; }',
    ...names.map(functionText),
    "trap cleanup EXIT",
    `update_rollback_armed=${armed ? 1 : 0}`,
    "exit 7",
  ].join("\n");
}

describe("install.sh --update: the two messages the build added (#1987 decision B)", () => {
  // Tested on the EXIT trap directly: every command in the armed window is guarded, so no failure injected from
  // outside reaches this line; it is the trap's safety net for a failure nothing else caught.
  it("an unexpected exit (status 7) after the commit: `it stopped before it finished (exit status 7)`, the rollback runs, exit 1", () => {
    const run = spawnSync("bash", ["-c", exitTrapHarness(true)], { encoding: "utf8", timeout: 30000 });
    expect(run.stdout).toContain("ROLLBACK RAN");
    expect(orbitLines(run.stderr)).toContain("Orbit installer: the update to 9.9.9 failed: it stopped before it finished (exit status 7).");
    expect(run.stderr).not.toContain("it was interrupted");
    expect(run.status).toBe(1);
  });

  it("the same exit before the commit (not armed): no rollback, no update failure line, the exit status stays 7", () => {
    const run = spawnSync("bash", ["-c", exitTrapHarness(false)], { encoding: "utf8", timeout: 30000 });
    expect(run.stdout).not.toContain("ROLLBACK RAN");
    expect(run.stderr).not.toContain("the update to 9.9.9 failed");
    expect(run.status).toBe(7);
  });
});

describe("install.sh --update: a path the update added cannot be moved aside (#1987 decision C)", () => {
  it("files=restored, both new texts with the path, the previous files back, no up, exit 1, action=repair", () => {
    const targetDir = installed();
    rmSync(join(targetDir, "scripts", "end-maintenance.sh"));
    const before = folderState(targetDir);
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_MV_FAIL_ADDED: "1" });
    const backup = expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "a file the update added, scripts/end-maintenance.sh, could not be moved out of the folder",
      files: "the previous version's, with files the update added still in place",
      containers: "stopped",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "files" });
    // #1988 ruling T: the data step has not run, so the "do not start" guard stands.
    expectGuard(targetDir);
    const after = withoutGuard(folderState(targetDir));
    delete after["scripts/end-maintenance.sh"];
    expect(after, "every previous file is byte-for-byte back").toEqual(before);
    expect(envImage(targetDir)).toBe(OLD_IMAGE);
    expect(callLines(result).some(isNoStartUp)).toBe(false);
    expect(result.stderr).not.toContain("partly put back");
  });
});

describe("install.sh --update: a rollback that stops at step 4 or 5 stops everything but the database (#1987 decision D)", () => {
  it("step 4 (the restore fails): one stop naming every listed service but orbit-db, none started after", () => {
    const targetDir = installed();
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_RESTORE_EXIT: "1" });
    const backup = expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the backup could not be restored",
      files: "the previous version's",
      containers: "stopped, except the database",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
    const calls = callLines(result);
    const restore = callIndex(calls, isRestore);
    expect(callIndex(calls, isConfig("--services"), rollbackStart(result)), "the services are listed").toBeGreaterThan(rollbackStart(result));
    const stops = serviceStops(result, restore);
    expect(stops).toHaveLength(1);
    expect(servicesNamed(stops[0])).toEqual(["orbit-app", "orbit-clamav", "orbit-mail"]);
    expectAppStoppedDatabaseLeft(result, restore);
  });

  it("step 5 (the previous build never reports ready): the same one stop", () => {
    const targetDir = installed();
    // Kept the 503s: asserts the health-timeout reason and message (APP_TIMEOUT, `within 3 s`) (#2045).
    const result = update(targetDir, { FAKE_HEALTH_ANSWERS: JSON.stringify({ "*": [answer(503, { status: "starting", service: "orbit" })] }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "3" });
    expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=restored", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    const calls = callLines(result);
    const start = callIndex(calls, isStackStart, callIndex(calls, isRestore));
    const stops = serviceStops(result, start);
    expect(stops).toHaveLength(1);
    expect(servicesNamed(stops[0])).toEqual(["orbit-app", "orbit-clamav", "orbit-mail"]);
    expectAppStoppedDatabaseLeft(result, start);
  });

  it("orbit-app is always in the stop, listed or not; a line that is not a plain service name is dropped", () => {
    const result = update(installed(), { ...NEW_BUILD_STOPPED, FAKE_RESTORE_EXIT: "1", FAKE_COMPOSE_SERVICES: "orbit-db,orbit-clamav,WARN something odd;rm,$(touch x)" });
    expect(result.status).toBe(1);
    const stops = serviceStops(result, callIndex(callLines(result), isRestore));
    expect(stops).toHaveLength(1);
    expect(servicesNamed(stops[0])).toEqual(["orbit-app", "orbit-clamav"]);
    expect(composeRest(stops[0])).not.toMatch(/[;$()]|WARN|something/u);
  });

  it("the services cannot be listed: containers=unknown and `may still be running`", () => {
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(installed(), { ...NOT_READY, FAKE_RESTORE_EXIT: "1", FAKE_COMPOSE_SERVICES_FAIL: "1" });
    const backup = expectIncompleteRollback(result, { fields: "files=restored containers=unknown data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the backup could not be restored",
      files: "the previous version's",
      containers: "may still be running",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
  });

  it("`compose config --services` succeeds but prints nothing usable: containers=unknown, `may still be running`, never `stopped` (decision J)", () => {
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(installed(), { ...NOT_READY, FAKE_RESTORE_EXIT: "1", FAKE_COMPOSE_SERVICES: "" });
    // orbit-app may still be stopped as a best effort; the whole stack was not shown stopped, so it is not reported so.
    const stops = serviceStops(result, callIndex(callLines(result), isRestore));
    expect(stops, "orbit-app's stop was attempted").toHaveLength(1);
    expect(servicesNamed(stops[0])).toEqual(["orbit-app"]);
    const backup = expectIncompleteRollback(result, { fields: "files=restored containers=unknown data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the backup could not be restored",
      files: "the previous version's",
      containers: "may still be running",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
    expect(rollbackLineOf(result.stdout)).not.toMatch(/containers=stopped/u);
    expect(orbitLines(result.stderr).join("\n")).not.toContain("stopped, except the database");
  });

  it("the stop fails: containers=unknown and `may still be running`", () => {
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(installed(), { ...NOT_READY, FAKE_RESTORE_EXIT: "1", FAKE_COMPOSE_STOP_SERVICES_FAIL: "1" });
    const backup = expectIncompleteRollback(result, { fields: "files=restored containers=unknown data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the backup could not be restored",
      files: "the previous version's",
      containers: "may still be running",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
  });

  it("at the checks and steps 1 to 3 the text stays `stopped`: a failed create-only up", () => {
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(installed(), { ...NOT_READY, FAKE_COMPOSE_UP_NO_START_FAIL: "1" });
    expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expect(orbitLines(result.stderr).filter((line) => line.includes("except the database"))).toEqual([]);
  });
});

describe("install.sh --update: the rollback's up carries no --pull; the images are checked first (#1987 decision E)", () => {
  it("plain config (no --images), an image inspect for each image it gave, then an up with no --pull anywhere", () => {
    const result = update(installed(), NEW_BUILD_STOPPED);
    expect(result.status).toBe(1);
    const calls = callLines(result);
    const config = callIndex(calls, isConfig(""), rollbackStart(result));
    expect(config, "plain config in the rollback").toBeGreaterThan(rollbackStart(result));
    const first = callIndex(calls, isInspect(OLD_IMAGE), config);
    const second = callIndex(calls, isInspect(SERVICE_IMAGE), config);
    const create = callIndex(calls, isNoStartUp, config);
    expect(first).toBeGreaterThan(config);
    expect(second).toBeGreaterThan(first);
    expect(create).toBeGreaterThan(second);
    expect(calls[create]).not.toContain("--pull");
    expect(calls.slice(rollbackStart(result)).filter((line) => line.includes("--pull"))).toEqual([]);
    expect(composeTrace(result).find((entry) => entry.sub === "up" && entry.argv.includes("--no-start")).argv).toEqual(expect.arrayContaining(["-d", "--no-build", "--no-start", "--remove-orphans"]));
  });

  it("an image missing, named by a tag: no up, the containers row, the repair line, the first missing image named", () => {
    const targetDir = installed();
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_CONFIG_IMAGES: `${OLD_IMAGE},${SERVICE_IMAGE},${DIGEST_IMAGE}`, FAKE_IMAGE_GONE_AFTER_UP: `${SERVICE_IMAGE},${DIGEST_IMAGE}` });
    const backup = expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: `an image the previous version needs, ${SERVICE_IMAGE}, is no longer on this machine`,
      files: "the previous version's",
      containers: "stopped",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "containers" });
    expect(callLines(result).some(isNoStartUp)).toBe(false);
    expect(callLines(result).slice(rollbackStart(result)).filter((line) => /\bpull\b/u.test(line))).toEqual([]);
  });

  it("an image missing, named by a digest reference: the command is docker pull <image>", () => {
    const targetDir = installed();
    const command = `docker pull ${DIGEST_IMAGE}`;
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_CONFIG_IMAGES: `${OLD_IMAGE},${DIGEST_IMAGE}`, FAKE_IMAGE_GONE_AFTER_UP: DIGEST_IMAGE });
    const backup = expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=unchanged", command, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: `an image the previous version needs, ${DIGEST_IMAGE}, is no longer on this machine`,
      files: "the previous version's",
      containers: "stopped",
      data: `not restored; the backup is ${backup}`,
      command,
    });
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "containers" });
    expect(callLines(result).some(isNoStartUp)).toBe(false);
  });

  it("the config listing fails: no up, the second text, the repair line", () => {
    const targetDir = installed();
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, { ...NOT_READY, FAKE_CONFIG_IMAGES_FAIL: "1" });
    const backup = expectIncompleteRollback(result, { fields: "files=restored containers=stopped data=unchanged", command: REPAIR_LINE, terminal: APP_TIMEOUT });
    expectStoppedLines(result, {
      message: "Orbit did not report ready within 5 s",
      whatFailed: "the images the previous version needs could not be listed",
      files: "the previous version's",
      containers: "stopped",
      data: `not restored; the backup is ${backup}`,
      command: REPAIR_LINE,
    });
    expect(recordLeft(targetDir)).toMatchObject({ state: "rolling-back", step: "containers" });
    expect(callLines(result).some(isNoStartUp)).toBe(false);
  });
});

describe("install.sh --update: a file only the old release managed (#1987 decision F)", () => {
  // The old release's .orbit-files lists scripts/old-only.sh; the new release does not manage it.
  const planted = () => {
    const targetDir = installed();
    writeFileSync(join(targetDir, "scripts", "old-only.sh"), "#!/bin/sh\n# only the old release managed this\n");
    const listed = readFileSync(join(targetDir, ".orbit-files"), "utf8");
    writeFileSync(join(targetDir, ".orbit-files"), `${listed}${listed.endsWith("\n") ? "" : "\n"}scripts/old-only.sh\n`);
    return targetDir;
  };
  const AT_START = 'cp -p scripts/old-only.sh "$FAKE_STATE_DIR/old-only-at-start"';

  it("the update leaves it byte-for-byte in place after the commit (seen at the start, before the gate)", () => {
    const targetDir = planted();
    const original = readFileSync(join(targetDir, "scripts", "old-only.sh"));
    const result = update(targetDir, { ...NEW_BUILD_STOPPED, FAKE_UP_HOOK: AT_START });
    expect(result.status).toBe(1);
    expect(readFileSync(join(result.logDir, "old-only-at-start"))).toEqual(original);
  });

  it("a complete rollback leaves it in place, unchanged, and not in update-added/", () => {
    const targetDir = planted();
    const before = folderState(targetDir);
    const original = readFileSync(join(targetDir, "scripts", "old-only.sh"));
    // Kept NOT_READY: asserts the health-timeout reason or message (APP_TIMEOUT, `within 5 s`) (#2045).
    const result = update(targetDir, NOT_READY);
    expect(result.status).toBe(1);
    expectCompleteRollback(result, APP_TIMEOUT);
    expect(readFileSync(join(targetDir, "scripts", "old-only.sh"))).toEqual(original);
    expect(listAll(join(targetDir, "orbit-install-backups")).filter((path) => path.includes("update-added") && path.includes("old-only"))).toEqual([]);
    expect(folderState(targetDir)).toEqual(before);
  });
});

describe("install.sh --update: the rollback finds the project name itself, and stops Orbit (#1987 decision J)", () => {
  // The update fails after the commit, before the installer has read the Compose project name: the committed
  // installer-ui.sh is a link or not valid bash. The fake engine leaves no files copy unless FAKE_ENGINE_FILES_COPY says so.
  const STRANGER = `${imageRepository}@sha256:${"f".repeat(64)}`;
  const damages = [
    ["a symlink", (path) => {
      rmSync(path);
      symlinkSync(join(assetsRoot, "scripts", "installer-ui.sh"), path);
    }],
    ["not valid bash", (path) => writeFileSync(path, "installer_ui_init() {\n")],
  ];
  const withName = (targetDir, name) => {
    const path = join(targetDir, ".env-orbit");
    const text = readFileSync(path, "utf8").replace(/^COMPOSE_PROJECT_NAME=.*\n?/mu, "");
    writeFileSync(path, `${text}${text.endsWith("\n") ? "" : "\n"}COMPOSE_PROJECT_NAME=${name}\n`);
  };
  // `engineName` is the name the update's own commit leaves in .env-orbit (unset: the live name stays). The installer reads the live name
  // before the engine and refuses an invalid one then, so an invalid live name can only be reached by the commit writing it.
  const run = (damage, { live, previous, engineName, extraEnv = {} }) => {
    const targetDir = makeTarget();
    makePreprovisionedDeployment(targetDir);
    expect(runInstall(targetDir).status).toBe(0);
    damage(join(targetDir, "scripts", "installer-ui.sh"));
    withName(targetDir, live);
    const leaves = engineName === undefined ? {} : { FAKE_ENGINE_LEAVES: JSON.stringify({ ".env-orbit": readFileSync(join(targetDir, ".env-orbit"), "utf8").replace(/^COMPOSE_PROJECT_NAME=.*$/mu, `COMPOSE_PROJECT_NAME=${engineName}`) }) };
    const copy = previous === undefined ? {} : { FAKE_ENGINE_FILES_COPY: JSON.stringify({ ".env-orbit": `COMPOSE_PROJECT_NAME=${previous}\nORBIT_IMAGE=${STRANGER}\n` }) };
    return runInstall(targetDir, {
      FAKE_ENGINE_EXIT: "0",
      FAKE_ENGINE_OUTCOME: "status=ok\nfresh=0\nprofile=standard\nmodel-pull=0\ndatabase-volume=\n",
      ...copy,
      ...leaves,
      ...extraEnv,
    });
  };
  const stopsOf = (result, name) => callLines(result).filter((line) => line.startsWith(`docker compose --project-name ${name} `) && isStackStop(line));
  const composeAfterEngine = (result) => {
    const calls = callLines(result);
    // The calls before the engine's apply run end with the backup's verification (the earlier ones name the folder's own project).
    const engine = calls.findLastIndex((line) => line.startsWith("backup.sh --verify "));
    expect(engine, "the update got as far as its backup").toBeGreaterThanOrEqual(0);
    return calls.slice(engine + 1).filter((line) => line.startsWith("docker compose "));
  };

  it.each(damages)("a committed installer-ui.sh that is %s, no files copy: the name comes from the live .env-orbit, compose stop runs, then containers=stopped", (_label, damage) => {
    const result = run(damage, { live: "live-proj" });
    expect(result.status).toBe(1);
    const stops = stopsOf(result, "live-proj");
    expect(stops, callLines(result).join("\n")).toHaveLength(1);
    expect(rollbackLineOf(result.stdout)).toMatch(/^update rollback result=incomplete files=kept containers=stopped data=unchanged backup=/u);
    expect(lines(result.stdout)).toContain(`recovery-command: ${REPAIR_LINE}`);
    expect(terminalFailure(result.stdout)).toMatch(/ action=repair .* recovery=command$/u);
    expect(orbitLines(result.stderr)).toContain(`Orbit installer: Orbit is stopped. Files: the new version's. Containers: stopped. Data: not restored; the backup is ${backupPathOf(result.stdout)}.`);
    // The stop is in the call log before the engine's outcome is reported; nothing is started.
    expect(composeAfterEngine(result).filter((line) => /^(up|start|restart|down|pull|create)\b/u.test(composeRest(line)))).toEqual([]);
  });

  it("the name comes from files/.env-orbit first, when it is a regular file: the stop names it, not the live name", () => {
    const result = run(damages[1][1], { live: "live-proj", previous: "prev-proj" });
    expect(result.status).toBe(1);
    expect(stopsOf(result, "prev-proj"), callLines(result).join("\n")).toHaveLength(1);
    expect(stopsOf(result, "live-proj")).toEqual([]);
    expect(rollbackLineOf(result.stdout)).toMatch(/^update rollback result=incomplete files=kept containers=stopped data=unchanged backup=/u);
  });

  it("neither file gives a valid name: no Compose call after the engine, containers=unknown, `may still be running`, the repair line", () => {
    const result = run(damages[1][1], { live: "live-proj", engineName: "Not A Name!", previous: "-bad" });
    expect(result.status).toBe(1);
    expect(composeAfterEngine(result)).toEqual([]);
    expect(rollbackLineOf(result.stdout)).toMatch(/^update rollback result=incomplete files=kept containers=unknown data=unchanged backup=/u);
    expect(orbitLines(result.stderr)).toContain(`Orbit installer: Orbit is stopped. Files: the new version's. Containers: may still be running. Data: not restored; the backup is ${backupPathOf(result.stdout)}.`);
    expect(lines(result.stdout)).toContain(`recovery-command: ${REPAIR_LINE}`);
    expect(terminalFailure(result.stdout)).toMatch(/ action=repair .* recovery=command$/u);
  });

  it("no files copy and an invalid live name (written by the commit): the same, no Compose call and containers=unknown", () => {
    const result = run(damages[0][1], { live: "live-proj", engineName: "UPPER" });
    expect(result.status).toBe(1);
    expect(composeAfterEngine(result)).toEqual([]);
    expect(rollbackLineOf(result.stdout)).toMatch(/ containers=unknown data=unchanged /u);
    expect(orbitLines(result.stderr).join("\n")).toContain("Containers: may still be running.");
  });

  it("the stop fails: containers=unknown and `may still be running`, never `stopped`", () => {
    const result = run(damages[1][1], { live: "live-proj", extraEnv: { FAKE_COMPOSE_STOP_ALL_FAIL: "1" } });
    expect(result.status).toBe(1);
    expect(stopsOf(result, "live-proj"), "the stop was tried").toHaveLength(1);
    expect(rollbackLineOf(result.stdout)).toMatch(/ containers=unknown data=unchanged /u);
    expect(rollbackLineOf(result.stdout)).not.toMatch(/containers=stopped/u);
    expect(orbitLines(result.stderr).join("\n")).toContain("Containers: may still be running.");
  });
});
