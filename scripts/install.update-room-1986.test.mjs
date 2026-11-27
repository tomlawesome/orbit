// #1986 (slice 3 of #1573): an update refuses when there is no room for its
// backup, and says how much is needed. Written from the issue's specification
// alone, before the change. install.sh reads the sizes line the new image's
// `orbit update --preflight` prints (the fake docker's readiness one-off:
// FAKE_READINESS_STDOUT), measures the free space of the backup folder's
// filesystem (the fake bin's df and stat answer FAKE_FREE_BYTES, #1986), and
// compares: needs = 2 x (database + documents), refuse below needs, rollback
// room short below 2 x needs. The real engine runs against the fake docker.
//
// Choices made here: the backup is not built yet (#1985), so "no backup.sh run"
// is a backup.sh planted in the folder that records a marker file when run.
// Sizes: database 100 MiB + documents 50 MiB, so needs = 300 MiB (314572800),
// 2 x needs = 600 MiB. The size formatter is checked through the stderr text
// (and, directly, in src/lib/install-orchestrator-room-1986.test.ts through
// the review screen). Binary units labelled GB and MB, rounded up to one
// decimal: 1234567890 reads 1.2 GB, 52428800 reads 50.0 MB.

import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { eventLines, makePreprovisionedDeployment, makeTarget, realPath, recognisedVolume, runInstall, runInstallOnTerminal, stagingLeftovers, targetEntries } from "./install-test-support.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const MIB = 1024 * 1024;
const NEEDS = 300 * MIB;
const sizes = (database, documents) => `update-preflight: ready\nupdate-preflight: sizes database=${database} documents=${documents}\n`;
const STANDARD_SIZES = sizes(100 * MIB, 50 * MIB);
const NOT_RUNNING = "Orbit's database is not running, so the update cannot take its backup. Start Orbit from this folder (or run Repair), then run the update again.";

function installed() {
  const targetDir = makeTarget();
  makePreprovisionedDeployment(targetDir);
  expect(runInstall(targetDir, {}, ["--plain", "--install"]).status).toBe(0);
  // A backup.sh that records that it ran (the backup itself is #1985).
  mkdirSync(join(targetDir, "scripts"), { recursive: true });
  const marker = join(tmpdir(), `orbit-backup-ran-${process.pid}-${Math.random().toString(36).slice(2)}`);
  writeFileSync(join(targetDir, "scripts", "backup.sh"), `#!/bin/sh\necho ran >> "${marker}"\nexit 0\n`);
  chmodSync(join(targetDir, "scripts", "backup.sh"), 0o755);
  return { targetDir, marker };
}

function update(targetDir, args, extraEnv = {}) {
  const own = recognisedVolume("orbit");
  return runInstall(targetDir, { FAKE_VOLUMES: own.volume, FAKE_PS: JSON.stringify(own.ps), FAKE_CONTAINER_IMAGES: JSON.stringify(own.images), ...extraEnv }, args);
}

const planLines = (stdout) => stdout.split("\n").filter((line) => line.startsWith("update plan "));
const planFields = (line) => Object.fromEntries(line.slice("update plan ".length).split(" ").map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)]));
// The backup folder is created first (as backup.sh does), so it is not a change.
const entriesWithoutBackups = (targetDir) => targetEntries(targetDir).filter((name) => name !== "backups");
const REFUSAL_EVENT = "phase=backup component=backup state=failed reason=backup-space action=retry";
const refusalEvents = (stdout) => eventLines(stdout).filter((line) => line.startsWith(REFUSAL_EVENT));

function expectNothingChanged(result, targetDir, before, marker) {
  expect(existsSync(marker), "backup.sh was not run").toBe(false);
  expect(result.engineRuns.filter((run) => !run.rest.includes("--plan")), "no apply run").toEqual([]);
  expect(result.calls).not.toMatch(/^docker compose .* (up|down|stop|rm|kill|restart)\b/mu);
  expect(stagingLeftovers(targetDir)).toEqual([]);
  expect(entriesWithoutBackups(targetDir)).toEqual(before);
}

describe("install.sh --update: not enough room for the backup (#1986)", () => {
  it("refuses with the exact message, the backup-space event and exit 1, running no backup.sh and changing nothing", () => {
    const { targetDir, marker } = installed();
    const before = entriesWithoutBackups(targetDir);
    const result = update(targetDir, ["--plain", "--update"], { FAKE_READINESS_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(200 * MIB) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `Not enough room for the backup: about 300.0 MB is needed in ${realPath(targetDir)}/backups and 200.0 MB is free. Free some space, or set ORBIT_BACKUP_DIR to a folder with room, then run the update again.`,
    );
    expect(refusalEvents(result.stdout)).toHaveLength(1);
    expect(planLines(result.stdout).every((line) => !line.includes("rollback-room=yes"))).toBe(true);
    expectNothingChanged(result, targetDir, before, marker);
  });

  it("creates the backup folder first, mode 0700, as backup.sh does", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update"], { FAKE_READINESS_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(200 * MIB) });
    expect(result.status).toBe(1);
    expect(statSync(join(targetDir, "backups")).mode & 0o777).toBe(0o700);
  });

  it("a --plan run refuses the same way (the room check comes before the plan run, before anything changes)", () => {
    const { targetDir, marker } = installed();
    const before = entriesWithoutBackups(targetDir);
    const result = update(targetDir, ["--plain", "--update", "--plan"], { FAKE_READINESS_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(200 * MIB) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Not enough room for the backup: about 300.0 MB is needed");
    expect(refusalEvents(result.stdout)).toHaveLength(1);
    expectNothingChanged(result, targetDir, before, marker);
  });

  it("free exactly equal to needs is room enough (the refusal is free < needs)", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update"], { FAKE_READINESS_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(NEEDS) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("Not enough room");
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(NEEDS), free: String(NEEDS), "rollback-room": "no" });
  });

  it("reads sizes as a person does in the message: 1234567890 bytes needed reads 1.2 GB, 52428800 free reads 50.0 MB", () => {
    const { targetDir } = installed();
    // 2 x (600000000 + 17283945) = 1234567890.
    const result = update(targetDir, ["--plain", "--update"], { FAKE_READINESS_STDOUT: sizes(600000000, 17283945), FAKE_FREE_BYTES: "52428800" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("about 1.2 GB is needed in ");
    expect(result.stderr).toContain(" and 50.0 MB is free. ");
  });
});

// Added by the build (coordinator, on decision 1): the room check comes before
// the plan run, so a person short of room is never asked "Start the update?".
describe("install.sh --update on a terminal: the review question and the room (#1986)", () => {
  const own = () => {
    const volume = recognisedVolume("orbit");
    return { FAKE_VOLUMES: volume.volume, FAKE_PS: JSON.stringify(volume.ps), FAKE_CONTAINER_IMAGES: JSON.stringify(volume.images) };
  };

  it("short of room: refuses before the plan run, and the review question is never shown", async () => {
    const { targetDir, marker } = installed();
    const before = entriesWithoutBackups(targetDir);
    const result = await runInstallOnTerminal(targetDir, { ...own(), FAKE_READINESS_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(200 * MIB) }, [], ["--update"]);
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    expect(output).toContain("Not enough room for the backup: about 300.0 MB is needed");
    expect(output).not.toContain("Start the update?");
    expect(output).not.toContain("Update Orbit");
    expect(result.engineRuns, "no engine run at all").toEqual([]);
    expect(existsSync(marker)).toBe(false);
    expect(stagingLeftovers(targetDir)).toEqual([]);
    expect(entriesWithoutBackups(targetDir)).toEqual(before);
  });

  it("with room: the review screen shows the figures and asks (the control for the test above)", async () => {
    const { targetDir } = installed();
    const result = await runInstallOnTerminal(
      targetDir,
      { ...own(), FAKE_READINESS_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB) },
      [{ after: "Choose [yes/no]", input: "2\r" }],
      ["--update"],
    );
    const output = result.stdout + result.stderr;
    expect(output).toContain("Start the update?");
    expect(output).toContain("(needs about 300.0 MB; 400.0 MB free)");
    expect(output).toContain("If the update had to be rolled back, about 200.0 MB more would be needed here");
    expect(result.status, output).toBe(130);
    expect(result.engineRuns.filter((run) => !run.rest.includes("--plan")), "no apply run after a No").toEqual([]);
    expect(existsSync(join(targetDir, "backups")), "a run stopped after the room check removes the empty backup folder it made").toBe(false);
  });
});

describe("install.sh --update: room for the backup, short or ample room for a rollback (#1986)", () => {
  it("between needs and 2 x needs: proceeds, with needs, free and rollback-room=no in the plan line", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update"], { FAKE_READINESS_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("Not enough room");
    expect(refusalEvents(result.stdout)).toEqual([]);
    const [line] = planLines(result.stdout);
    expect(line).toBeDefined();
    expect(planFields(line)).toMatchObject({ needs: String(NEEDS), free: String(400 * MIB), "rollback-room": "no", resume: "no" });
  });

  it("at 2 x needs and above: proceeds with rollback-room=yes", () => {
    for (const free of [2 * NEEDS, 4 * 1024 * MIB]) {
      const { targetDir } = installed();
      const result = update(targetDir, ["--plain", "--update"], { FAKE_READINESS_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(free) });
      expect(result.status, result.stderr).toBe(0);
      const [line] = planLines(result.stdout);
      expect(planFields(line)).toMatchObject({ needs: String(NEEDS), free: String(free), "rollback-room": "yes" });
    }
  });

  it("a --plan run with room exits 0 and the plan line carries the figures", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update", "--plan"], { FAKE_READINESS_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB) });
    expect(result.status, result.stderr).toBe(0);
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(NEEDS), free: String(400 * MIB), "rollback-room": "no" });
  });

  // Added by the build: the review screen's figures come from install.sh,
  // which measures before the plan run.
  it("the plan run is given the figures for its review screen", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update", "--plan"], { FAKE_READINESS_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB) });
    expect(result.status, result.stderr).toBe(0);
    const [plan] = result.engineRuns;
    expect(plan.rest).toContain("--plan");
    expect(plan.env).toMatchObject({ ORBIT_INSTALL_BACKUP_NEEDS: String(NEEDS), ORBIT_INSTALL_BACKUP_FREE: String(400 * MIB) });
  });

  it("the figures use the sizes line the one-off printed, not a fixed number (zero documents)", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update", "--plan"], { FAKE_READINESS_STDOUT: sizes(10 * MIB, 0), FAKE_FREE_BYTES: String(1024 * MIB) });
    expect(result.status, result.stderr).toBe(0);
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(20 * MIB), "rollback-room": "yes" });
  });
});

describe("install.sh --update: the sizes line is missing or unreadable (#1986)", () => {
  it("absent: the update stops as 'database not running', before anything changes", () => {
    const { targetDir, marker } = installed();
    const before = entriesWithoutBackups(targetDir);
    const result = update(targetDir, ["--plain", "--update"], { FAKE_READINESS_STDOUT: "update-preflight: ready\n", FAKE_FREE_BYTES: String(4096 * MIB) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(NOT_RUNNING);
    expect(result.stderr).not.toContain("Not enough room");
    expectNothingChanged(result, targetDir, before, marker);
  });

  it("absent because the database did not answer its health check: also stops with the same words (today it goes on)", () => {
    const { targetDir, marker } = installed();
    const before = entriesWithoutBackups(targetDir);
    const result = update(targetDir, ["--plain", "--update"], { FAKE_PROBE_FAIL: "orbit-db", FAKE_FREE_BYTES: String(4096 * MIB) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(NOT_RUNNING);
    expectNothingChanged(result, targetDir, before, marker);
  });

  it.each([
    ["a non-numeric database size", "update-preflight: sizes database=lots documents=5\n"],
    ["a non-numeric documents size", "update-preflight: sizes database=5 documents=\n"],
    ["a size in exponent form", "update-preflight: sizes database=1e9 documents=5\n"],
    ["a negative size", "update-preflight: sizes database=-5 documents=5\n"],
    ["a field longer than 40 characters", `update-preflight: sizes database=${"1".repeat(41)} documents=5\n`],
    ["a third field", "update-preflight: sizes database=5 documents=5 extra=1\n"],
    ["a missing field", "update-preflight: sizes database=5\n"],
  ])("%s: refused as unreadable, nothing changed, no room figure invented", (_name, line) => {
    const { targetDir, marker } = installed();
    const before = entriesWithoutBackups(targetDir);
    const result = update(targetDir, ["--plain", "--update"], { FAKE_READINESS_STDOUT: `update-preflight: ready\n${line}`, FAKE_FREE_BYTES: String(4096 * MIB) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toContain("Not enough room");
    expect(planLines(result.stdout)).toEqual([]);
    expectNothingChanged(result, targetDir, before, marker);
  });
});
