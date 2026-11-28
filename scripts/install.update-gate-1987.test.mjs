// #1987 (slice 4 of #1573): the health gate an update must pass before it is
// kept. Written from the specification alone (issue #1987 and note 74182,
// decisions 1 and 2), before the change. Fixture: install-update-1987-fixture.mjs
// (v1.1.0 installed, updated to v1.2.0 by the real engine against the fake
// docker); the fake runs the real `app_readiness_probe` text with `fetch`
// answered from FAKE_HEALTH_ANSWERS and logs each probe to health-log.jsonl.
//
// Choices made here, where the spec gives no form:
// - "Three good answers in a row" is counted as health probes of the new build
//   after its `compose up`; with every answer good, the third ends the wait.
// - A restart between good answers is the fake's RestartCount going from 0 to 1
//   once two probes were answered (FAKE_RESTART_AFTER_PROBES); the first good
//   answer after it starts a new run of three.
// - An exited container ends the wait at once: asserted by the absence of the
//   bound's message, not by a reason (the note names none for it).

import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { eventLines, terminalFailure } from "./install-test-support.mjs";
import {
  NEW_IMAGE,
  NOT_READY,
  OLD_IMAGE,
  ROLLBACK_RUNNING,
  answer,
  callLines,
  envImage,
  events,
  expectCompleteRollback,
  expectRolledBackLines,
  healthProbes,
  installed,
  jsonLines,
  leftoverRecords,
  newBuildAnswers,
  recordWrites,
  restoreRuns,
  update,
} from "./install-update-1987-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2 });

const APP_TIMEOUT = /^phase=application component=application state=failed reason=health-timeout action=retry /u;
const APP_STARTUP = /^phase=application component=application state=failed reason=application-startup action=retry /u;
const DB_TIMEOUT = /^phase=database component=database state=failed reason=database-auth-migration action=retry /u;
const newProbesAfterUp = (result) => healthProbes(result, NEW_IMAGE).filter((entry) => entry.upCalled);
const noRollback = (result) => expect(events(result.stdout).some((line) => line.startsWith("phase=rollback ")), "no rollback events").toBe(false);

describe("install.sh --update: one good answer (#1987 decision 1)", () => {
  it("an update whose new build answers ready is kept after exactly three good answers in a row", () => {
    const result = update(installed());
    expect(result.status, result.stderr).toBe(0);
    noRollback(result);
    expect(newProbesAfterUp(result).map((entry) => entry.exit)).toEqual([0, 0, 0]);
  });

  it("200 with status maintenance is a good answer: the update is kept", () => {
    const result = update(installed(), { FAKE_HEALTH_ANSWERS: newBuildAnswers([answer(200, { status: "maintenance", service: "orbit" })]) });
    expect(result.status, result.stderr).toBe(0);
    noRollback(result);
    expect(newProbesAfterUp(result)).toHaveLength(3);
  });

  it.each([
    ["200 degraded", answer(200, { status: "degraded", service: "orbit" })],
    ["503", answer(503, { status: "ready", service: "orbit" })],
    ["200 ready from another service", answer(200, { status: "ready", service: "other" })],
    ["200 that is not JSON", answer(200, undefined)],
  ])("%s is not a good answer: the update is rolled back at the bound with health-timeout", (_name, bad) => {
    const targetDir = installed();
    const result = update(targetDir, { FAKE_HEALTH_ANSWERS: newBuildAnswers([bad]), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "5" });
    expect(result.status).toBe(1);
    const backup = expectCompleteRollback(result, APP_TIMEOUT);
    expectRolledBackLines(result, "Orbit did not report ready within 5 s", backup);
    expect(envImage(targetDir)).toBe(OLD_IMAGE);
  });

  it("two good answers then a restart: the run of good answers starts again, and the update is kept after three more", () => {
    const result = update(installed(), { FAKE_RESTART_AFTER_PROBES: JSON.stringify({ [NEW_IMAGE]: 2 }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "20" });
    expect(result.status, result.stderr).toBe(0);
    noRollback(result);
    expect(newProbesAfterUp(result).length, "the third probe did not end the wait").toBeGreaterThan(3);
  });

  it("good answers interrupted by a bad one: the run of good answers starts again", () => {
    const good = answer(200, { status: "ready", service: "orbit" });
    const bad = answer(503, { status: "starting", service: "orbit" });
    const result = update(installed(), { FAKE_HEALTH_ANSWERS: newBuildAnswers([good, good, bad, good, good, good]), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "20" });
    expect(result.status, result.stderr).toBe(0);
    expect(newProbesAfterUp(result)).toHaveLength(6);
  });
});

describe("install.sh --update: what ends the wait at once (#1987 decision 1)", () => {
  it("three or more restarts: application-startup, `Orbit stopped before it was ready`, rolled back before the bound", () => {
    const targetDir = installed();
    const result = update(targetDir, {
      FAKE_CONTAINERS: JSON.stringify({ "orbit-app": { status: "running", byImage: { [NEW_IMAGE]: { restartsRising: true } } } }),
      ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "25",
    });
    expect(result.status).toBe(1);
    const backup = expectCompleteRollback(result, APP_STARTUP);
    expectRolledBackLines(result, "Orbit stopped before it was ready", backup);
  });

  it("the new build's container has exited: the wait ends at once and the update is rolled back", () => {
    const result = update(installed(), {
      FAKE_CONTAINERS: JSON.stringify({ "orbit-app": { status: "running", byImage: { [NEW_IMAGE]: { status: "exited", exitCode: 1 } } } }),
      ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "25",
    });
    expect(result.status).toBe(1);
    expectCompleteRollback(result, /^phase=application component=application state=failed /u);
    expect(result.stderr).not.toContain("did not report ready within");
  });
});

describe("install.sh --update: the image-ID check (#1987 decision 2)", () => {
  it("reads the target's ID with docker image inspect --format {{.Id}} and the container's with docker inspect --format {{.Image}}", () => {
    const result = update(installed());
    expect(result.status, result.stderr).toBe(0);
    const calls = callLines(result);
    expect(calls).toContain(`docker image inspect --format {{.Id}} ${NEW_IMAGE}`);
    expect(calls.some((line) => /^docker inspect --format \{\{\.Image\}\} \S+$/u.test(line)), "the running container's image ID was read").toBe(true);
  });

  it("the container runs another image than the target: application-startup with the exact message, rolled back at once", () => {
    const targetDir = installed();
    const result = update(targetDir, { FAKE_CONTAINER_IMAGE_IDS: JSON.stringify({ [NEW_IMAGE]: `sha256:${"9".repeat(64)}` }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "25" });
    expect(result.status).toBe(1);
    const backup = expectCompleteRollback(result, APP_STARTUP);
    expectRolledBackLines(result, "Orbit's container is not running the build this update installs", backup);
    expect(envImage(targetDir)).toBe(OLD_IMAGE);
  });

  it("an ID that is not sha256:<64 hex> is never a good answer", () => {
    const result = update(installed(), { FAKE_CONTAINER_IMAGE_IDS: JSON.stringify({ [NEW_IMAGE]: "sha256:short" }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "25" });
    expect(result.status).toBe(1);
    expectCompleteRollback(result, /^phase=application component=application state=failed /u);
  });

  it("the target's ID cannot be read: the update fails at once, as the mismatch does, and is rolled back", () => {
    const result = update(installed(), { FAKE_IMAGE_IDS: JSON.stringify({ [NEW_IMAGE]: "unreadable" }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "25" });
    expect(result.status).toBe(1);
    expectCompleteRollback(result, APP_STARTUP);
    expect(result.stderr).not.toContain("did not report ready within");
  });
});

describe("install.sh --update: the bounds (#1987 decision 1)", () => {
  it("never ready within a 5 s bound: health-timeout, `Orbit did not report ready within 5 s`, rolled back", () => {
    const targetDir = installed();
    const result = update(targetDir, NOT_READY);
    expect(result.status).toBe(1);
    const backup = expectCompleteRollback(result, APP_TIMEOUT);
    expectRolledBackLines(result, "Orbit did not report ready within 5 s", backup);
  });

  it("the application bound on an update is 300 s by default (the bound handed to restore.sh)", () => {
    const result = update(installed(), { FAKE_CONTAINER_IMAGE_IDS: JSON.stringify({ [NEW_IMAGE]: `sha256:${"9".repeat(64)}` }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: undefined });
    expect(result.status).toBe(1);
    expect(restoreRuns(result).map((run) => run.ORBIT_RESTORE_HEALTH_SECONDS)).toEqual(["300"]);
  });

  it("ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS sets the update's application bound", () => {
    const result = update(installed(), { FAKE_HEALTH_ANSWERS: newBuildAnswers([answer(503, {})]), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "4" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`failed: Orbit did not report ready within 4 s.`);
    expect(restoreRuns(result).map((run) => run.ORBIT_RESTORE_HEALTH_SECONDS)).toEqual(["4"]);
  });

  it("the new build's database never healthy: database-auth-migration, `The database did not become healthy within <bound> s`, rolled back", () => {
    const targetDir = installed();
    const result = update(targetDir, { FAKE_PROBE_FAIL_FOR_IMAGE: JSON.stringify({ [NEW_IMAGE]: "orbit-db" }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "5" });
    expect(result.status).toBe(1);
    const backup = expectCompleteRollback(result, DB_TIMEOUT);
    expectRolledBackLines(result, "The database did not become healthy within 5 s", backup);
  });
});

describe("install.sh --update: healthy, then the optional phase (#1987 decision 1)", () => {
  it("writes healthy, then removes the files copy and the record, before the optional services are waited for", () => {
    const targetDir = installed();
    const result = update(targetDir, { FAKE_RECORD_TRACE: "1" });
    expect(result.status, result.stderr).toBe(0);
    const states = recordWrites(result.mvLog).map((fields) => fields.state);
    expect(states.at(-1)).toBe("healthy");
    expect(leftoverRecords(targetDir)).toEqual([]);
    const trace = jsonLines(join(result.logDir, "record-trace.jsonl"));
    const optional = trace.filter((entry) => / exec -T orbit-(clamav|tika|ollama)\b/u.test(entry.call));
    expect(optional.length, "an optional service was waited for").toBeGreaterThan(0);
    for (const entry of optional) {
      for (const stamp of Object.values(entry.records)) {
        expect(stamp["update-record"], `no record at ${entry.call}`).toBeUndefined();
        expect(stamp.files, `no files copy at ${entry.call}`).toBeNull();
      }
    }
  });

  it("an optional service that is not ready never rolls back: optional-unavailable, repair, exit 1, the new version kept, no record", () => {
    const targetDir = installed();
    const result = update(targetDir, { FAKE_PROBE_FAIL: "orbit-clamav", FAKE_PROBE_FAIL_AFTER_UP: "1" });
    expect(result.status).toBe(1);
    expect(terminalFailure(result.stdout)).toMatch(/ reason=optional-unavailable action=repair /u);
    expect(eventLines(result.stdout).some((line) => line.startsWith("phase=rollback "))).toBe(false);
    expect(events(result.stdout)).not.toContain(ROLLBACK_RUNNING);
    expect(result.stdout).not.toContain("update rollback ");
    expect(envImage(targetDir)).toBe(NEW_IMAGE);
    expect(leftoverRecords(targetDir)).toEqual([]);
    expect(restoreRuns(result)).toEqual([]);
  });
});

describe("install.sh --update: values the gate cannot read (#1987 decision 2, review)", () => {
  // "Unlike repair, a value that cannot be read is not skipped: it is not a good answer." Neither is
  // proof of another image or of a restart, so neither ends the wait at once: it runs to the bound.
  it.each([
    ["orbit-app's RestartCount cannot be read", { FAKE_CONTAINERS: JSON.stringify({ "orbit-app": { status: "running", byImage: { [NEW_IMAGE]: { restartsUnreadable: true } } } }) }],
    ["orbit-app's image ID is not sha256:<64 hex>", { FAKE_CONTAINER_IMAGE_IDS: JSON.stringify({ [NEW_IMAGE]: "sha256:short" }) }],
  ])("%s: never a good answer, the wait goes on to the bound (health-timeout), rolled back", (_name, knobs) => {
    const result = update(installed(), { ...knobs, ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "5" });
    expect(result.status, result.stderr).toBe(1);
    expectCompleteRollback(result, APP_TIMEOUT);
    expect(result.stderr).toContain("Orbit installer: the update to v1.2.0 failed: Orbit did not report ready within 5 s.");
    expect(newProbesAfterUp(result).length, "the wait went on past the first polls").toBeGreaterThan(1);
  });
});
