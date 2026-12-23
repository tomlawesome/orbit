// #2050, Repair's side: once an update's rollback has undone the update but the
// previous version did not come up, the installer closes the record, so Repair
// is no longer held by `update-unfinished` and plans its own start of a stopped
// Orbit. Repair's code and lines do not change. Written from the issue's
// section 5 (tests 14 and 15) alone, before the change; test 14 is expected to
// fail until it is built, test 15 pins today's behaviour.
//
// Fixtures: the folder is made by the real installer, as the installer suite's
// tests 1 and 2 make it (install.update-rollback-not-ready-2050.test.mjs), then
// what it holds of the update is put into a Repair fixture at the same paths
// (`transplant`, as the #2028 case 6 suite does).
//
// Choices made here, where the issue gives no exact form:
// - Orbit's database is running and its application stopped, which is how the
//   closed rollback leaves it ("stopped, except the database").
// - "No line contains 'update'" is checked over the whole --plan output, stdout
//   and stderr, case-insensitive.
// - The record put back by hand (test 15) is written into the update's own dated
//   folder (made again, 0700, when the close removed it as empty), naming the
//   update's own backup, with today's `rolling-back` fields.

import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { FIXTURE_IMAGE, makeFixture, runRepair, stderrLines } from "./repair-test-harness.mjs";
import { NEW_IMAGE, OLD_IMAGE, answer, backupPathOf, installed, update } from "./install-update-1987-fixture.mjs";
import { transplant, walk } from "./update-case6-2028-shapes.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

const FINDING_CLASS = "class=update-unfinished";
const APP_STOPPED = { db: "running", app: "stopped" };
const STARTING = answer(503, { status: "starting", service: "orbit" });
const EXITED = { status: "exited", exitCode: 1 };
const appFacts = (byImage) => ({ FAKE_CONTAINERS: JSON.stringify({ "orbit-app": { status: "running", byImage } }) });
// As the installer suite's test 1: the new build stops, then the previous one never reports ready (reached=started, data restored).
const PREVIOUS_NEVER_READY = { ...appFacts({ [NEW_IMAGE]: EXITED }), FAKE_HEALTH_ANSWERS: JSON.stringify({ [OLD_IMAGE]: [STARTING] }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "3" };
// As its test 2: the new version never started (reached=committed, data unchanged).
const NEVER_STARTED = { FAKE_COMPOSE_CONFIG_FAIL: "1", FAKE_HEALTH_ANSWERS: JSON.stringify({ [OLD_IMAGE]: [STARTING] }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "3" };
const FINISH_GUIDANCE =
  "The last update failed and putting the previous version back was interrupted. Keep Orbit stopped and run the update again from this folder: it finishes putting the previous version back before it does anything else.";

const planned = (result) => result.stdout.split("\n").filter((line) => line.startsWith("plan action="));

/** The installer's folder after the not-ready close, put into a Repair fixture; the update's backup path, as the installer printed it. */
function closedFolder(settings) {
  const source = installed();
  const result = update(source, settings);
  expect(result.status, result.stderr).toBe(1);
  const backup = backupPathOf(result.stdout);
  const targetDir = transplant(source, makeFixture());
  // cpSync keeps the installer's modes; Repair's own checks want the update's folders private.
  // The close removes an emptied dated folder and an emptied orbit-install-backups/ (update_release_record_dir).
  const kept = join(targetDir, "orbit-install-backups");
  if (!existsSync(kept)) return { targetDir, backup };
  chmodSync(kept, 0o700);
  for (const path of walk(kept).map((entry) => join(kept, entry))) if (lstatSync(path).isDirectory()) chmodSync(path, 0o700);
  return { targetDir, backup };
}

const CASES = [
  ["as test 1 leaves it (data restored)", PREVIOUS_NEVER_READY],
  ["as test 2 leaves it (data unchanged)", NEVER_STARTED],
];

describe("#2050: Repair on a folder whose not-ready rollback was closed", () => {
  it.each(CASES)("14: %s: --check raises no update-unfinished; --plan plans start-services for services-not-running, not manual, and no line names the update", (_label, settings) => {
    const { targetDir } = closedFolder(settings);
    const check = runRepair(targetDir, ["--check"], APP_STOPPED);
    expect(check.stdout, check.stdout).not.toContain(FINDING_CLASS);
    const plan = runRepair(targetDir, ["--plan"], APP_STOPPED);
    expect(planned(plan).some((line) => line.startsWith("plan action=start-services resolves=services-not-running ")), plan.stdout).toBe(true);
    expect(planned(plan).filter((line) => line.startsWith("plan action=manual resolves=services-not-running"))).toEqual([]);
    const all = `${plan.stdout}\n${plan.stderr}`.split("\n");
    expect(all.filter((line) => /update/iu.test(line)), "no line names the update").toEqual([]);
  });

  it.each(CASES)("15: %s, with the record put back by hand at step=health: today's rolling-back line, every action manual (pinned)", (_label, settings) => {
    const { targetDir, backup } = closedFolder(settings);
    // The update's dated folder, made again (0700) when the close removed it as empty.
    const kept = join(targetDir, "orbit-install-backups");
    const existing = existsSync(kept) ? readdirSync(kept).filter((name) => /^\d{8}T\d{6}Z/u.test(name)) : [];
    expect(existing.length, "at most the update's one dated folder").toBeLessThanOrEqual(1);
    const dated = existing.length === 1 ? existing : ["20261127T101500Z"];
    mkdirSync(join(kept, dated[0]), { recursive: true, mode: 0o700 });
    chmodSync(kept, 0o700);
    const record = { "from-image": FIXTURE_IMAGE, "to-image": NEW_IMAGE, backup, state: "rolling-back", step: "health", reached: "started", "database-volume": "repairtest_orbit-db-data" };
    writeFileSync(join(targetDir, "orbit-install-backups", dated[0], "update-record"), `${Object.entries(record).map(([key, value]) => `${key}=${value}`).join("\n")}\n`, { mode: 0o600 });
    const check = runRepair(targetDir, ["--check"], APP_STOPPED);
    expect(check.stdout).toContain("finding class=update-unfinished target=deployment severity=fail");
    const plan = runRepair(targetDir, ["--plan"], APP_STOPPED);
    expect(stderrLines(plan)).toContain(`manual step: ${FINISH_GUIDANCE} (resolves=update-unfinished)`);
    expect(planned(plan).filter((line) => !line.startsWith("plan action=manual")), "every action manual").toEqual([]);
  });
});
