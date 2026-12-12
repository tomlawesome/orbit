// #1988 ruling T (note 75034): the "do not start" guard an interrupted rollback
// leaves for the Repair already in the folder. Written from the specification
// alone (notes 75029, 75033 and 75034), before the change.
//
// Between the rollback's files step and the restore, scripts/repair.sh in the
// folder is the previous release's. It knows nothing of the update record, and
// v0.3.8 and v0.3.9 offer `start-services` when only the containers are stopped
// (note 75033), which would start the old build on what the failed build wrote.
// The guard is a staging-named folder, `.orbit-install-staging.rollback`, which
// both releases' Repair read as `staging-evidence-present`, a precondition of
// `start-services`, so the start is planned `manual`.
//
// The finding itself, with the real earlier Repair: each release the manifest's
// `updateFrom` names is fetched as the upgrade cells fetch a release
// (`git archive <tag> scripts .env-orbit.example`), and put in a Repair fixture
// whose containers are stopped, with an update record left `rolling-back` and
// the staging entries a real rollback, killed at `step=containers` and at
// `step=data` before the restore, left in its folder. The rollbacks are made for
// real once (beforeAll) with the install suites' fake docker, so this fails
// until the rollback makes the guard: today it makes none, and the earlier
// Repair plans and runs the start.
//
// Choices made here:
// - updateFrom is what this checkout's release manifest is written with
//   (scripts/ci/upgrade-versions.mjs --manifest-lists); today it names
//   v0.3.9, v0.3.8 and v0.3.7 (the note says "v0.3.8 and v0.3.9 today"). Every
//   one is checked for the guard's safety (no start planned or made, nothing
//   changed); the start being held as a manual step is checked where that
//   release, without the guard, offers it (the control: v0.3.8 and v0.3.9;
//   v0.3.7 plans database-unreachable for this folder instead).
// - "Confirmed" is `--execute --safe-only` with "y" on stdin.
// - "Byte-for-byte unchanged" is the install suites' treeSnapshot (every path,
//   its mode and its content) of the whole folder.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { scratchDir as installScratch, treeSnapshot as fullSnapshot } from "./install-test-support.mjs";
import { NEW_BUILD_STOPPED, installed } from "./install-update-1987-fixture.mjs";
import { GUARD, GUARD_README, updateKilledAt } from "./install-update-1988-fixture.mjs";
import { FIXTURE_IMAGE, makeFixture, repoDir, runRepair, stderrLines } from "./repair-test-harness.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 4 });

const NEW_IMAGE = `ghcr.io/tomlawesome/orbit@sha256:${"c".repeat(64)}`;
const STAMP = "20261127T101500Z";
const STOPPED = { db: "stopped", app: "stopped" };
// The list the release manifest is written with (scripts/ci/upgrade-versions.mjs --manifest-lists, as write-release-manifest.sh uses).
const UPDATE_FROM = JSON.parse(/"updateFrom": (\[.*\]),/u.exec(spawnSync("node", [join(repoDir, "scripts", "ci", "upgrade-versions.mjs"), "--manifest-lists"], { cwd: repoDir, encoding: "utf8" }).stdout)[1]);

const staged = (dir) => readdirSync(dir).filter((name) => name.startsWith(".orbit-install-staging"));
const planned = (result) => result.stdout.split("\n").filter((line) => line.startsWith("plan action="));
/** Compose calls that create or start a container. */
const startingCalls = (result) => result.argv.filter((line) => /^compose\b/u.test(line) && /(^|\s)(up|start|create|restart|run)(\s|$)/u.test(line));

// --- the rollbacks, made for real once ------------------------------------------------

/** What a rollback killed at `marker` left: the staging-named entries in the folder, copied with their modes. */
const leftBy = {};
async function killedRollback(step, marker, env) {
  const dir = installed();
  const run = await updateKilledAt(dir, { ...NEW_BUILD_STOPPED, FAKE_STATE_DIR: installScratch(`state-guard-${step}`), ...env }, marker);
  expect(run.signalSent, `the rollback was killed at ${marker}`).toBe(true);
  const records = readdirSync(join(dir, "orbit-install-backups")).filter((name) => existsSync(join(dir, "orbit-install-backups", name, "update-record")));
  expect(records).toHaveLength(1);
  const record = readFileSync(join(dir, "orbit-install-backups", records[0], "update-record"), "utf8");
  expect(record, "the record left by the killed rollback").toMatch(/^state=rolling-back$/mu);
  expect(record).toMatch(new RegExp(`^step=${step}$`, "mu"));
  expect(record).toMatch(/^reached=started$/mu);
  const keep = installScratch(`guard-left-${step}`);
  for (const name of staged(dir)) expect(spawnSync("cp", ["-a", join(dir, name), keep]).status).toBe(0);
  leftBy[step] = keep;
}

beforeAll(async () => {
  await killedRollback("containers", "hung-no-start-up", { FAKE_HANG_NO_START_UP: "1" });
  await killedRollback("data", "hung-restore", { FAKE_RESTORE_DELAY_MS: "60000" });
});

// --- the folder the earlier Repair finds ---------------------------------------------

/** A Repair fixture holding `tag`'s scripts, a `rolling-back` record at `step` with its files/, and what the killed rollback left (unless `guard` is false). */
function folderAfterRollback(tag, step, { guard = true } = {}) {
  const dir = makeFixture();
  rmSync(join(dir, "scripts"), { recursive: true, force: true });
  rmSync(join(dir, ".env-orbit.example"), { force: true });
  const fetched = spawnSync("bash", ["-c", 'git -C "$1" archive "$2" scripts .env-orbit.example | tar -xf - -C "$3"', "fetch", repoDir, tag, dir], { encoding: "utf8" });
  expect(fetched.status, fetched.stderr).toBe(0);
  expect(existsSync(join(dir, "scripts", "repair.sh")), `${tag}'s scripts/repair.sh`).toBe(true);
  const dated = join(dir, "orbit-install-backups", STAMP);
  mkdirSync(join(dated, "files"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, "backups"), { recursive: true });
  const backup = join(dir, "backups", "orbit-20261127-101500.tar");
  writeFileSync(backup, "fake Orbit backup bundle\n", { mode: 0o600 });
  writeFileSync(join(dated, "files", ".env-orbit"), `ORBIT_IMAGE=${FIXTURE_IMAGE}\n`, { mode: 0o600 });
  const record = { "from-image": FIXTURE_IMAGE, "to-image": NEW_IMAGE, "to-version": "v1.2.0", backup, state: "rolling-back", step, reached: "started", "database-volume": "repairtest_orbit-db-data", pid: "999999", "pid-start": "1" };
  writeFileSync(join(dated, "update-record"), `${Object.entries(record).map(([key, value]) => `${key}=${value}`).join("\n")}\n`, { mode: 0o600 });
  if (guard) for (const name of readdirSync(leftBy[step])) expect(spawnSync("cp", ["-a", join(leftBy[step], name), dir]).status).toBe(0);
  return dir;
}

/** Whether `tag`'s Repair plans start-services for the folder at `step` with the guard taken away (the finding itself). */
function offersStart(tag, step) {
  const dir = folderAfterRollback(tag, step, { guard: false });
  expect(staged(dir)).toEqual([]);
  return planned(runRepair(dir, ["--plan"], STOPPED)).some((line) => line.startsWith("plan action=start-services"));
}
// The releases note 75033 names as offering the start; v0.3.7, also in updateFrom, plans database-unreachable (manual)
// for this folder instead, so for it only the guard's safety is checked.
const NAMED = ["v0.3.8", "v0.3.9"];

const cases = UPDATE_FROM.flatMap((tag) => [
  [tag, "containers"],
  [tag, "data"],
]);

describe("ruling T: the guard a killed rollback leaves (#1988)", () => {
  it.each(["containers", "data"])("a rollback killed at step=%s leaves exactly the guard: the folder, mode 700, one README.txt, mode 600, the three lines", (step) => {
    expect(readdirSync(leftBy[step]), "the staging-named entries left in the folder").toEqual([GUARD]);
    const guard = join(leftBy[step], GUARD);
    expect(statSync(guard).isDirectory()).toBe(true);
    expect((statSync(guard).mode & 0o777).toString(8)).toBe("700");
    expect(readdirSync(guard)).toEqual(["README.txt"]);
    expect((statSync(join(guard, "README.txt")).mode & 0o777).toString(8)).toBe("600");
    expect(readFileSync(join(guard, "README.txt"), "utf8")).toBe(`${GUARD_README.join("\n")}\n`);
  });
});

describe("ruling T: the earlier releases' own Repair does not start Orbit beside an interrupted rollback (#1988)", () => {
  it("the manifest names the releases an update comes from", () => {
    expect(UPDATE_FROM.length).toBeGreaterThan(0);
    for (const tag of UPDATE_FROM) expect(spawnSync("git", ["-C", repoDir, "rev-parse", "--verify", "--quiet", `refs/tags/${tag}`]).status, `tag ${tag}`).toBe(0);
  });

  it.each(cases)("%s's repair.sh, killed at step=%s: --plan plans no start-services and nothing that creates or starts a container", (tag, step) => {
    const dir = folderAfterRollback(tag, step);
    const result = runRepair(dir, ["--plan"], STOPPED);
    const plan = planned(result);
    expect(plan.filter((line) => line.startsWith("plan action=start-services")), plan.join("\n")).toEqual([]);
    expect(plan.filter((line) => / mutation=service-start /u.test(line) || / mutation=container-(create|start) /u.test(line))).toEqual([]);
    // Where this release, without the guard, offers the start, the guard turns it into a manual step.
    if (offersStart(tag, step)) expect(plan.some((line) => line.startsWith("plan action=manual") && line.includes("resolves=services-not-running")), plan.join("\n")).toBe(true);
    expect(startingCalls(result)).toEqual([]);
  });

  it.each(cases)("%s's repair.sh, killed at step=%s: --execute --safe-only, confirmed, makes no Compose up, start or create call and leaves the folder and the guard byte-for-byte", (tag, step) => {
    const dir = folderAfterRollback(tag, step);
    const before = fullSnapshot(dir);
    const result = runRepair(dir, ["--execute", "--safe-only"], { ...STOPPED, input: "y\n" });
    expect(startingCalls(result), stderrLines(result).join("\n")).toEqual([]);
    expect(result.stateOf("orbit-app")).toBe("stopped");
    expect(result.stateOf("orbit-db")).toBe("stopped");
    expect(fullSnapshot(dir)).toEqual(before);
    expect(staged(dir)).toEqual([GUARD]);
  });

  it.each(cases.filter(([tag]) => NAMED.includes(tag)))("control, %s at step=%s: the same folder with the guard taken away is offered the start", (tag, step) => {
    expect(offersStart(tag, step)).toBe(true);
  });
});
