// scripts/install.sh, the bootstrap shell around the install engine (#1212):
// an interrupt that lands on an Update after the engine's commit. #1518 made
// such an update roll forward; #1987 (note 74182, point 11) replaces that: an
// interrupt after the commit and before the new build is healthy rolls the
// update back to the verified checkpoint, then the run exits with the signal's
// status -- one terminal `failed` event, `reason=failure` in the phase it
// stopped in, `retry` after a complete rollback. The roll-forward assertions are
// replaced; the O-S3 and O-S1 cases, the fresh install and the normal-ending
// guards stay. Written from the specification alone, before the change.
// Fixtures and helpers: install-test-support.mjs, and for the rollback cases
// install-update-1987-fixture.mjs (an update from v1.1.0 by the real engine, so
// there is a files copy and a record to roll back to).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import {
  allThreeVolumes,
  eventLines,
  pidAlive,
  readOptional,
  recognisedVolume,
  recoveryFixture,
  runInstall,
  runInstallSignalled,
  scratchDir,
  terminalFailure,
  treeSnapshot,
  volumeRemovals,
  volumesLeftBehind,
  wellFormedEvent,
} from "./install-test-support.mjs";
import { NEW_IMAGE, OLD_IMAGE, envImage, expectCompleteRollback, installed, restoreRuns, updateEnv } from "./install-update-1987-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const statusCodes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

/** A deployment already installed, then an update of it: the engine says `ok` and not fresh, as the model-download tests set it up. */
function updateFixture() {
  const fixture = recoveryFixture();
  expect(runInstall(fixture.targetDir, fixture.environment).status).toBe(0);
  const own = recognisedVolume("orbit");
  const stateDir = scratchDir("state");
  return {
    targetDir: fixture.targetDir,
    stateDir,
    environment: {
      FAKE_STATE_DIR: stateDir,
      FAKE_VOLUMES: own.volume,
      FAKE_PS: JSON.stringify(own.ps),
      FAKE_CONTAINER_IMAGES: JSON.stringify(own.images),
      FAKE_ENGINE_EXIT: "0",
      FAKE_ENGINE_OUTCOME: "status=ok\nfresh=0\nprofile=standard\nmodel-pull=0\ndatabase-volume=\n",
    },
  };
}

function failedEvents(stdout) {
  return eventLines(stdout).filter((line) => / state=failed /.test(line));
}

/** An update from v1.1.0 by the real engine, run to a signal; the fakes write to stateDir, which the 1987 readers take as logDir. */
async function rollbackUpdate(extraEnv, options) {
  const targetDir = installed();
  const stateDir = scratchDir("state");
  const result = await runInstallSignalled(targetDir, updateEnv({ FAKE_STATE_DIR: stateDir, ...extraEnv }), { args: ["--plain", "--update"], ...options });
  return { ...result, targetDir, stateDir, logDir: stateDir };
}

/** One terminal `failed` event, matching `pattern`, after a complete rollback, and no completion (#1987). */
function expectRolledBackTerminal(result, pattern, options) {
  for (const line of eventLines(result.stdout)) expect(line).toMatch(wellFormedEvent);
  expect(failedEvents(result.stdout)).toHaveLength(1);
  expectCompleteRollback(result, pattern, options);
  expect(eventLines(result.stdout).some((line) => /^phase=complete /.test(line))).toBe(false);
}

describe("install.sh: an interrupt after an update's commit rolls the update back (#1987, replacing #1518's roll-forward)", () => {
  it.each(Object.entries(statusCodes))("on %s during the database wait: rolled back, one terminal failed event, retry, exit %i", async (signal, code) => {
    const result = await rollbackUpdate(
      { FAKE_HANG_PROBE_FOR_IMAGE: JSON.stringify({ [NEW_IMAGE]: "orbit-db" }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60" },
      { signal, marker: "hung-probe" },
    );
    expect(result.signalSent).toBe(true);
    expect(result.status).toBe(code);
    expectRolledBackTerminal(result, /^phase=database component=database state=failed reason=failure action=retry /);
    expect(result.calls).not.toContain("volume rm");
    expect(result.calls).not.toContain(" down ");
    expect(existsSync(join(result.targetDir, "docker-compose.yml"))).toBe(true);
    expect(envImage(result.targetDir)).toBe(OLD_IMAGE);
    expect(result.hungAlive).toBe(false);
  });

  it("on SIGTERM during an image pull: stops on the signal (exit 143, no watchdog kill), rolled back with the data unchanged, retry, the containers never started", async () => {
    const result = await rollbackUpdate({ FAKE_HANG_PULL: "orbit-db", ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60" }, { signal: "SIGTERM", marker: "hung-pull" });
    expect(result.signalSent).toBe(true);
    expect(result.status).toBe(143);
    expectRolledBackTerminal(result, /^phase=preparation component=database state=failed reason=failure action=retry /, { data: "unchanged" });
    expect(existsSync(join(result.stateDir, "up-called"))).toBe(false);
    expect(restoreRuns(result)).toEqual([]);
    expect(result.hungAlive).toBe(false);
  });

  it.each([
    ["the database", "orbit-db", /^phase=database component=database state=failed reason=failure action=retry /],
    ["the application", "orbit-app", /^phase=application component=application state=failed reason=failure action=retry /],
  ])("on SIGTERM during the wait for %s: stops on the signal (exit 143, no watchdog kill), rolled back, one terminal failure", async (_name, probe, terminal) => {
    const result = await rollbackUpdate(
      { FAKE_HANG_PROBE_FOR_IMAGE: JSON.stringify({ [NEW_IMAGE]: probe }), ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60", ORBIT_INSTALLER_POLL_INTERVAL_SECONDS: "2" },
      { signal: "SIGTERM", marker: "hung-probe" },
    );
    expect(result.signalSent).toBe(true);
    expect(result.status).toBe(143);
    expectRolledBackTerminal(result, terminal);
    expect(result.hungAlive).toBe(false);
  });
});

describe("install.sh: a stop that arrives with a real failure keeps the cause (audit Low O-S3)", () => {
  it("an update stopped during `compose up` that then fails for its own reason still shows Docker's reason", async () => {
    const { targetDir, environment } = updateFixture();
    const result = await runInstallSignalled(
      targetDir,
      {
        ...environment,
        FAKE_UP_DELAY: "3",
        FAKE_COMPOSE_UP_FAIL: "1",
        FAKE_COMPOSE_UP_STDERR: "Error: no space left on device\n",
        ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60",
      },
      { signal: "SIGTERM", marker: "hung-up" },
    );
    expect(result.signalSent).toBe(true);
    expect(result.stderr).toContain("no space left on device");
  });
});

describe("install.sh: `compose up` is never cut by an interrupt (#1518)", () => {
  it("an update: the start runs to its end, then the update is rolled back (#1987): retry, exit 143, no waits, the previous files back", async () => {
    const before = treeSnapshot(installed());
    const result = await rollbackUpdate({ FAKE_UP_DELAY: "3", ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60" }, { signal: "SIGTERM", marker: "hung-up" });
    expect(result.signalSent).toBe(true);
    expect(existsSync(join(result.stateDir, "up-finished"))).toBe(true);
    expect(result.status).toBe(143);
    expectRolledBackTerminal(result, /^phase=preparation component=compose state=failed reason=failure action=retry /);
    expect(eventLines(result.stdout).some((line) => line.includes("reason=database-health"))).toBe(false);
    expect(result.calls).not.toContain("volume rm");
    expect(result.calls).not.toContain(" down ");
    // The previous release's files are back.
    const after = treeSnapshot(result.targetDir);
    for (const name of [".env-orbit", "docker-compose.yml"]) {
      expect(after[name]).toBeDefined();
      expect(after[name]).toBe(before[name]);
    }
    expect(readFileSync(join(result.targetDir, ".env-orbit"), "utf8")).toContain(`ORBIT_IMAGE=${OLD_IMAGE}`);
    expect(result.hungAlive).toBe(false);
  });

  it("a fresh install: the start runs to its end, then the rollback still puts everything back (retry)", async () => {
    const { targetDir, stateDir, environment, before } = recoveryFixture();
    const result = await runInstallSignalled(
      targetDir,
      { ...environment, FAKE_UP_DELAY: "3", ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60" },
      { signal: "SIGTERM", marker: "hung-up" },
    );
    expect(result.signalSent).toBe(true);
    expect(existsSync(join(stateDir, "up-finished"))).toBe(true);
    expect(result.status).toBe(143);
    expect(failedEvents(result.stdout)).toHaveLength(1);
    expect(terminalFailure(result.stdout)).toMatch(/ action=retry /);
    expect(eventLines(result.stdout).some((line) => /^phase=rollback component=installer state=completed /.test(line))).toBe(true);
    expect(treeSnapshot(targetDir)).toEqual(before);
    expect(volumeRemovals(result.calls)).toEqual(allThreeVolumes);
    expect(volumesLeftBehind(stateDir)).toEqual([]);
    expect(result.hungAlive).toBe(false);
  });
});

describe("install.sh: the bound on `compose up` (#1518)", () => {
  it("ORBIT_INSTALLER_COMPOSE_UP_TIMEOUT_SECONDS=2: an update whose start never ends fails as a failed start, the start is stopped, and the update is rolled back (#1987)", () => {
    const targetDir = installed();
    const stateDir = scratchDir("state");
    let result;
    let alive = false;
    try {
      result = runInstall(
        targetDir,
        updateEnv({ FAKE_STATE_DIR: stateDir, FAKE_HANG_UP: "1", ORBIT_INSTALLER_COMPOSE_UP_TIMEOUT_SECONDS: "2", ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60" }),
        ["--plain", "--update"],
      );
    } finally {
      // Whatever happened, do not leave the hung fake start behind.
      const hungPid = Number(readOptional(join(stateDir, "hung-up")));
      alive = Number.isInteger(hungPid) && hungPid > 0 && pidAlive(hungPid);
      if (alive) process.kill(hungPid, "SIGKILL");
    }
    expect(result.status).not.toBe(0);
    // The 2 s bound fired: the readiness bound is 60 s, so nothing else ends this start.
    expect(`${result.stdout}\n${result.stderr}`).toContain("did not finish within 2 s");
    expect(failedEvents(result.stdout)).toHaveLength(1);
    expectCompleteRollback({ ...result, logDir: stateDir }, /^phase=preparation component=compose state=failed reason=docker-host action=retry /);
    expect(alive).toBe(false);
  });
});

describe("install.sh: the note a stopped `compose up` leaves (#1536 O-S1)", () => {
  // A person on a stalled host reads "did not finish within N s" and needs to
  // know which setting to raise; the note names it, on the same line.
  it("the 'did not finish within N s' note names ORBIT_INSTALLER_COMPOSE_UP_TIMEOUT_SECONDS", () => {
    const { targetDir, stateDir, environment } = updateFixture();
    let result;
    try {
      result = runInstall(targetDir, {
        ...environment,
        FAKE_HANG_UP: "1",
        ORBIT_INSTALLER_COMPOSE_UP_TIMEOUT_SECONDS: "2",
        ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60",
      });
    } finally {
      const hungPid = Number(readOptional(join(stateDir, "hung-up")));
      if (Number.isInteger(hungPid) && hungPid > 0 && pidAlive(hungPid)) process.kill(hungPid, "SIGKILL");
    }
    const lines = `${result.stdout}\n${result.stderr}`.split("\n");
    const note = lines.filter((line) => line.includes("did not finish within 2 s"));
    expect(note, `no 'did not finish within 2 s' line in the output:\n${result.stderr}`).not.toHaveLength(0);
    expect(note.some((line) => line.includes("ORBIT_INSTALLER_COMPOSE_UP_TIMEOUT_SECONDS"))).toBe(true);
  });
});

describe("install.sh: guards for an update's normal endings (#1518)", () => {
  it("an update with no interrupt still ends complete, deployment-ready, exit 0", () => {
    const { targetDir, environment } = updateFixture();
    const result = runInstall(targetDir, environment);
    expect(result.status).toBe(0);
    expect(eventLines(result.stdout).some((line) => /^phase=complete .* state=completed reason=deployment-ready /.test(line))).toBe(true);
    expect(failedEvents(result.stdout)).toEqual([]);
  });

  it("an interrupt during the optional window of an update still ends complete, exit 0", async () => {
    const { targetDir, environment } = updateFixture();
    const result = await runInstallSignalled(
      targetDir,
      { ...environment, FAKE_HANG_PROBE: "orbit-clamav", ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "60" },
      { signal: "SIGTERM", marker: "hung-probe" },
    );
    expect(result.signalSent).toBe(true);
    expect(result.status).toBe(0);
    const events = eventLines(result.stdout);
    expect(events.some((line) => /^phase=complete .* state=completed /.test(line))).toBe(true);
    expect(failedEvents(result.stdout)).toEqual([]);
    expect(events.some((line) => /^phase=rollback /.test(line))).toBe(false);
    expect(result.hungAlive).toBe(false);
  });
});
