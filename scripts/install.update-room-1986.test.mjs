// #1986 (slice 3 of #1573): an update refuses when there is no room for its
// backup, and says how much is needed. Written from the issue's specification
// alone, before the change. install.sh reads the sizes line the new image's
// `orbit update --measure` prints (the fake docker's measuring one-off:
// FAKE_MEASURE_STDOUT; moved there from the readiness one-off by the note on
// #1986, "measuring becomes its own step", sections 1 and 2), measures the free space of the backup folder's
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

import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { eventLines, fakeBackupScript, makePreprovisionedDeployment, makeTarget, realPath, recognisedVolume, runInstall, runInstallOnTerminal, stagingLeftovers, targetEntries } from "./install-test-support.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const MIB = 1024 * 1024;
const NEEDS = 300 * MIB;
const sizes = (database, documents) => `update-measure: database\nupdate-measure: sizes database=${database} documents=${documents}\n`;
const STANDARD_SIZES = sizes(100 * MIB, 50 * MIB);
const UNREADABLE = "Orbit could not read the size of its data, so the update cannot check there is room for its backup. Check that Orbit is running from this folder (or run Repair), then run the update again.";
const NOT_MEASURED = "Orbit couldn't measure its database and documents, so the update cannot check there is room for its backup. Nothing has changed. Run the update again; if it stops here again, keep these lines when you ask for help.";
const NOT_RUNNING = "Orbit's database is not running, so the update cannot take its backup. Start Orbit from this folder (or run Repair), then run the update again.";

function installed() {
  const targetDir = makeTarget();
  makePreprovisionedDeployment(targetDir);
  expect(runInstall(targetDir, {}, ["--plain", "--install"]).status).toBe(0);
  // A backup.sh that records that it ran. Since #1985 every update that goes
  // on takes its backup with it, so past the marker it is the suites' fake
  // backup.sh, which makes and names one.
  mkdirSync(join(targetDir, "scripts"), { recursive: true });
  const marker = join(tmpdir(), `orbit-backup-ran-${process.pid}-${Math.random().toString(36).slice(2)}`);
  writeFileSync(join(targetDir, "scripts", "backup.sh"), fakeBackupScript("installed").replace("\n", `\necho ran >> "${marker}"\n`));
  chmodSync(join(targetDir, "scripts", "backup.sh"), 0o755);
  return { targetDir, marker };
}

function update(targetDir, args, extraEnv = {}) {
  const own = recognisedVolume("orbit");
  return runInstall(targetDir, { FAKE_VOLUMES: own.volume, FAKE_PS: JSON.stringify(own.ps), FAKE_CONTAINER_IMAGES: JSON.stringify(own.images), ...extraEnv }, args);
}

const planLines = (stdout) => stdout.split("\n").filter((line) => line.startsWith("update plan "));
const planFields = (line) => Object.fromEntries(line.slice("update plan ".length).split(" ").map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)]));
const REFUSAL_EVENT = "phase=backup component=backup state=failed reason=backup-space action=retry";
const refusalEvents = (stdout) => eventLines(stdout).filter((line) => line.startsWith(REFUSAL_EVENT));

function expectNothingChanged(result, targetDir, before, marker) {
  expect(existsSync(marker), "backup.sh was not run").toBe(false);
  expect(result.engineRuns.filter((run) => !run.rest.includes("--plan")), "no apply run").toEqual([]);
  expect(result.calls).not.toMatch(/^docker compose .* (up|down|stop|rm|kill|restart)\b/mu);
  expect(stagingLeftovers(targetDir)).toEqual([]);
  expect(targetEntries(targetDir)).toEqual(before);
}

describe("install.sh --update: not enough room for the backup (#1986)", () => {
  it("refuses with the exact message, the backup-space event and exit 1, running no backup.sh and changing nothing", () => {
    const { targetDir, marker } = installed();
    const before = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(200 * MIB) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `Not enough room for the backup: about 300.0 MB is needed in ${realPath(targetDir)}/backups and 200.0 MB is free. Free some space, or set ORBIT_BACKUP_DIR to a folder with room, then run the update again.`,
    );
    expect(refusalEvents(result.stdout)).toHaveLength(1);
    expect(planLines(result.stdout).every((line) => !line.includes("rollback-room=yes"))).toBe(true);
    expectNothingChanged(result, targetDir, before, marker);
  });

  // Changed by the build (review of d31f64051): the check measures the nearest
  // existing folder and makes nothing; the folder is made, mode 0700, only once
  // the plan has passed. So a room refusal leaves no backup folder behind.
  it("a room refusal leaves no backup folder; an update that goes on makes it mode 0700, as backup.sh does", () => {
    const short = installed();
    expect(update(short.targetDir, ["--plain", "--update"], { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(200 * MIB) }).status).toBe(1);
    expect(existsSync(join(short.targetDir, "backups"))).toBe(false);
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB) });
    expect(result.status, result.stderr).toBe(0);
    expect(statSync(join(targetDir, "backups")).mode & 0o777).toBe(0o700);
  });

  it("a --plan run refuses the same way (the room check comes before the plan run, before anything changes)", () => {
    const { targetDir, marker } = installed();
    const before = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update", "--plan"], { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(200 * MIB) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Not enough room for the backup: about 300.0 MB is needed");
    expect(refusalEvents(result.stdout)).toHaveLength(1);
    expectNothingChanged(result, targetDir, before, marker);
  });

  it("free exactly equal to needs is room enough (the refusal is free < needs)", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(NEEDS) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("Not enough room");
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(NEEDS), free: String(NEEDS), "rollback-room": "no" });
  });

  it("reads sizes as a person does in the message: 1234567890 bytes needed reads 1.2 GB, 52428800 free reads 50.0 MB", () => {
    const { targetDir } = installed();
    // 2 x (600000000 + 17283945) = 1234567890.
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_STDOUT: sizes(600000000, 17283945), FAKE_FREE_BYTES: "52428800" });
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
    const before = targetEntries(targetDir);
    const result = await runInstallOnTerminal(targetDir, { ...own(), FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(200 * MIB) }, [], ["--update"]);
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    expect(output).toContain("Not enough room for the backup: about 300.0 MB is needed");
    expect(output).not.toContain("Start the update?");
    expect(output).not.toContain("Update Orbit");
    expect(result.engineRuns, "no engine run at all").toEqual([]);
    expect(existsSync(marker)).toBe(false);
    expect(stagingLeftovers(targetDir)).toEqual([]);
    expect(targetEntries(targetDir)).toEqual(before);
  });

  it("with room: the review screen shows the figures and asks (the control for the test above)", async () => {
    const { targetDir } = installed();
    const result = await runInstallOnTerminal(
      targetDir,
      { ...own(), FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB) },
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
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB) });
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
      const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(free) });
      expect(result.status, result.stderr).toBe(0);
      const [line] = planLines(result.stdout);
      expect(planFields(line)).toMatchObject({ needs: String(NEEDS), free: String(free), "rollback-room": "yes" });
    }
  });

  it("a --plan run with room exits 0 and the plan line carries the figures", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update", "--plan"], { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB) });
    expect(result.status, result.stderr).toBe(0);
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(NEEDS), free: String(400 * MIB), "rollback-room": "no" });
  });

  // Added by the build: the review screen's figures come from install.sh,
  // which measures before the plan run.
  it("the plan run is given the figures for its review screen", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update", "--plan"], { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB) });
    expect(result.status, result.stderr).toBe(0);
    const [plan] = result.engineRuns;
    expect(plan.rest).toContain("--plan");
    expect(plan.env).toMatchObject({ ORBIT_INSTALL_BACKUP_NEEDS: String(NEEDS), ORBIT_INSTALL_BACKUP_FREE: String(400 * MIB) });
  });

  it("the figures use the sizes line the one-off printed, not a fixed number (zero documents)", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update", "--plan"], { FAKE_MEASURE_STDOUT: sizes(10 * MIB, 0), FAKE_FREE_BYTES: String(1024 * MIB) });
    expect(result.status, result.stderr).toBe(0);
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(20 * MIB), "rollback-room": "yes" });
  });
});

describe("install.sh --update: the sizes line is missing or unreadable (#1986)", () => {
  it("absent though the database answered (#1990): the update stops as not measured, never as 'database not running', before anything changes", () => {
    const { targetDir, marker } = installed();
    const before = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_STDOUT: "update-measure: database\n", FAKE_FREE_BYTES: String(4096 * MIB) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(NOT_MEASURED);
    expect(result.stderr).not.toContain("not running");
    expect(refusalEvents(result.stdout)).toHaveLength(1);
    expect(existsSync(join(targetDir, "backups")), "no backup folder").toBe(false);
    expect(result.stderr).not.toContain("Not enough room");
    expectNothingChanged(result, targetDir, before, marker);
  });

  it("absent because the database did not answer its health check: stops as 'database not running' (today it goes on)", () => {
    const { targetDir, marker } = installed();
    const before = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update"], { FAKE_PROBE_FAIL: "orbit-db", FAKE_FREE_BYTES: String(4096 * MIB) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(NOT_RUNNING);
    expect(result.measureOneOffs, "a database that is not running is not measured").toEqual([]);
    expectNothingChanged(result, targetDir, before, marker);
  });

  it.each([
    ["a non-numeric database size", "update-measure: sizes database=lots documents=5\n"],
    ["a non-numeric documents size", "update-measure: sizes database=5 documents=\n"],
    ["a size in exponent form", "update-measure: sizes database=1e9 documents=5\n"],
    ["a negative size", "update-measure: sizes database=-5 documents=5\n"],
    ["a field longer than 40 characters", `update-measure: sizes database=${"1".repeat(41)} documents=5\n`],
    ["a third field", "update-measure: sizes database=5 documents=5 extra=1\n"],
    ["a missing field", "update-measure: sizes database=5\n"],
    ["a repeated sizes line", "update-measure: sizes database=5 documents=5\nupdate-measure: sizes database=5 documents=5\n"],
  ])("%s: refused as unreadable, nothing changed, no room figure invented", (_name, line) => {
    const { targetDir, marker } = installed();
    const before = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_STDOUT: `update-measure: database\n${line}`, FAKE_FREE_BYTES: String(4096 * MIB) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(UNREADABLE);
    expect(refusalEvents(result.stdout)).toHaveLength(1);
    expect(result.stderr).not.toContain("Not enough room");
    expect(planLines(result.stdout)).toEqual([]);
    expectNothingChanged(result, targetDir, before, marker);
  });
});

// Added by the build (review of d31f64051).
describe("install.sh --update: where and how the free space is measured (#1986)", () => {
  const freeLog = () => join(tmpdir(), `orbit-free-log-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const asked = (log) => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);

  it("--plan with a backup folder whose parents are missing measures the nearest existing folder and makes nothing", () => {
    const { targetDir } = installed();
    const log = freeLog();
    const before = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update", "--plan"], {
      FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB), FAKE_FREE_LOG: log, ORBIT_BACKUP_DIR: "deep/nested/backups",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(asked(log).length).toBeGreaterThan(0);
    expect(asked(log).every((line) => line.endsWith(` ${realPath(targetDir)}`)), asked(log).join("\n")).toBe(true);
    expect(targetEntries(targetDir)).toEqual(before);
  });

  // Since #1985 the update takes its backup into the folder it made, so the
  // folder is still empty only when the run stops before the backup is made:
  // a failed backup.sh is that stop. A run that stops later keeps the folder,
  // which then holds the backup (the second test).
  it("a full update that stops after making the backup folder removes it and the parents it made", () => {
    const { targetDir } = installed();
    const before = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update"], {
      FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB), ORBIT_BACKUP_DIR: "deep/nested/backups",
      // backup.sh fails after the folder was made, before anything is in it.
      FAKE_BACKUP_EXIT: "1",
    });
    expect(result.status).not.toBe(0);
    expect(result.engineRuns.filter((run) => !run.rest.includes("--plan")), "no apply run").toEqual([]);
    expect(existsSync(join(targetDir, "deep"))).toBe(false);
    expect(targetEntries(targetDir)).toEqual(before);
  });

  it("a full update whose apply run fails after the backup keeps the folder, holding only that backup", () => {
    const { targetDir } = installed();
    const before = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update"], {
      FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB), ORBIT_BACKUP_DIR: "deep/nested/backups",
      // The application fails its health check once the services are up: the apply run fails.
      ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS: "2", FAKE_PROBE_FAIL: "orbit-app", FAKE_PROBE_FAIL_AFTER_UP: "1",
    });
    expect(result.status).not.toBe(0);
    expect(result.engineRuns.some((run) => !run.rest.includes("--plan")), "the apply run ran").toBe(true);
    expect(statSync(join(targetDir, "deep", "nested", "backups")).mode & 0o777).toBe(0o700);
    expect(targetEntries(join(targetDir, "deep", "nested", "backups"))).toEqual([expect.stringMatching(/^orbit-\d{8}-\d{6}\.tar$/u)]);
    // The update record the unfinished start keeps (#1985) is not this test's concern.
    expect(targetEntries(targetDir).filter((entry) => !["deep", "orbit-install-backups"].includes(entry))).toEqual(before);
  });

  it("the control: an update that finishes keeps the folder it made, mode 0700, and its parents", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB), ORBIT_BACKUP_DIR: "deep/nested/backups" });
    expect(result.status, result.stderr).toBe(0);
    expect(statSync(join(targetDir, "deep", "nested", "backups")).mode & 0o777).toBe(0o700);
  });

  it("reads df's Avail column right when the device name and the mount point contain spaces (stat -f unavailable)", () => {
    const { targetDir } = installed();
    const log = freeLog();
    const result = update(targetDir, ["--plain", "--update", "--plan"], {
      FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB), FAKE_FREE_LOG: log,
      FAKE_STAT_FS_FAIL: "1", FAKE_DF_DEVICE: "my backup disk", FAKE_DF_MOUNT: "/mnt/my backups",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(asked(log).some((line) => line.startsWith("df ")), "df answered").toBe(true);
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(NEEDS), free: String(400 * MIB) });
  });

  it("rounds the free figure down and the needs up, so a refusal never reads the same figure twice", () => {
    const { targetDir } = installed();
    // needs = 2 x 644245094 = 1288490188 (just under 1.2 GB); free 3276 bytes less.
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_STDOUT: sizes(644245094, 0), FAKE_FREE_BYTES: "1288486912" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("about 1.2 GB is needed in ");
    expect(result.stderr).toContain(" and 1.1 GB is free. ");
  });

  it("emits the starting event before it measures, so a folder that cannot be measured still shows it first", () => {
    const { targetDir } = installed();
    // A real folder passes the hard-link check (#2025); stat -f fails and df's figure is not a number, so it cannot be measured.
    mkdirSync(join(targetDir, "a-folder"));
    const result = update(targetDir, ["--plain", "--update"], { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB), FAKE_STAT_FS_FAIL: "1", FAKE_DF_AVAIL_KIB: "unreadable", ORBIT_BACKUP_DIR: "a-folder" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Could not measure the free space in ");
    const backupEvents = eventLines(result.stdout).filter((line) => line.startsWith("phase=backup "));
    expect(backupEvents.map((line) => line.split(" elapsed=")[0])).toEqual([
      "phase=backup component=backup state=starting reason=backup-space action=check",
      REFUSAL_EVENT,
    ]);
  });
});

// Changed by the note on #1986 ("measuring becomes its own step", sections 2
// and 4.8): the preflight no longer measures, so a failure or a timeout after
// its ready line is a readiness failure, never `backup-space`. The special case
// that turned it into "could not measure" is gone. (The measuring one-off's own
// failures are in scripts/install.update-measure-1986.test.mjs.)
describe("install.sh --update: the ready line came, then the readiness check failed (#1986)", () => {
  const READINESS_TERMINAL = "phase=identity component=image state=failed reason=update-readiness action=retry";
  it.each([
    ["the preflight ran out of time after its ready line", { FAKE_READINESS_EXIT: "124" }, true],
    ["the preflight failed after its ready line", {
      FAKE_READINESS_EXIT: "1",
      FAKE_READINESS_STDERR: "orbit: update --preflight: the database could not be reached.\n",
    }, false],
  ])("%s: refused as update-readiness, not backup-space, with no measuring and nothing changed", (_name, env, timedOut) => {
    const { targetDir, marker } = installed();
    const before = targetEntries(targetDir);
    const result = update(targetDir, ["--plain", "--update"], { FAKE_READINESS_STDOUT: "update-preflight: ready\n", FAKE_FREE_BYTES: String(4096 * MIB), ...env });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Orbit could not check whether the database is ready for this release");
    expect(result.stderr).not.toContain(NOT_MEASURED);
    if (timedOut) expect(result.stderr).toContain("did not finish within 60 s");
    expect(eventLines(result.stdout).filter((line) => line.startsWith(READINESS_TERMINAL))).toHaveLength(1);
    expect(result.stdout).not.toContain("reason=backup-space");
    expect(result.measureOneOffs, "the measuring step never started").toEqual([]);
    expect(result.engineRuns, "no engine run").toEqual([]);
    expect(existsSync(marker)).toBe(false);
    expect(targetEntries(targetDir)).toEqual(before);
  });

  it("the control: no ready line at all is the same refusal", () => {
    const { targetDir } = installed();
    const result = update(targetDir, ["--plain", "--update"], { FAKE_READINESS_STDOUT: "", FAKE_READINESS_EXIT: "124", FAKE_FREE_BYTES: String(4096 * MIB) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Orbit could not check whether the database is ready for this release");
    expect(result.stdout).toContain("reason=update-readiness");
    expect(result.stderr).not.toContain(NOT_MEASURED);
  });
});

// The free figure is capped (#1986): the engine accepts at most 18 digits in
// ORBIT_INSTALL_BACKUP_FREE, so a filesystem that reports enormous free space
// is read as 999999999999999999 bytes, never wrapped in bash arithmetic and
// never refused for figures that are not byte counts. "Got past the room check" is
// what the tests above look at: exit 0, no "Not enough room", no backup-space
// refusal event, and the plan line carries the figure.
// Choice: the shims are extended (FAKE_STAT_BLOCKS, FAKE_STAT_BSIZE,
// FAKE_DF_AVAIL_KIB) so stat and df can report figures that FAKE_FREE_BYTES
// alone cannot express.
describe("install.sh --update: an enormous free space is capped, not wrapped (#1986)", () => {
  const CAP = "999999999999999999";
  const run = (env) => {
    const { targetDir } = installed();
    return update(targetDir, ["--plain", "--update", "--plan"], { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB), ...env });
  };
  const expectRoomEnough = (result) => {
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("Not enough room");
    expect(result.stderr).not.toContain("be byte counts");
    expect(result.stdout).not.toContain("be byte counts");
    expect(refusalEvents(result.stdout)).toEqual([]);
  };

  it("stat: 999999999999999 blocks of 9999999 bytes (the product overflows 64 bits) is capped at 999999999999999999", () => {
    const result = run({ FAKE_STAT_BLOCKS: "999999999999999", FAKE_STAT_BSIZE: "9999999" });
    expectRoomEnough(result);
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(NEEDS), free: CAP, "rollback-room": "yes" });
    expect(result.engineRuns[0].env).toMatchObject({ ORBIT_INSTALL_BACKUP_FREE: CAP });
  });

  // 1000000000000000 blocks is 16 digits, outside what install.sh accepts from
  // stat, so it may fall back to df; df here reports the same space (4096 x 10^15
  // bytes is 4 x 10^15 KiB, also 16 digits). The product, 4.096e18, does not
  // overflow, so this is not a wrap case; only "no refusal" is asserted.
  it("stat: 1000000000000000 blocks of 4096 bytes (16 digits) does not refuse for room or byte counts", () => {
    const result = run({ FAKE_STAT_BLOCKS: "1000000000000000", FAKE_STAT_BSIZE: "4096", FAKE_DF_AVAIL_KIB: "4000000000000000" });
    expectRoomEnough(result);
    const free = planFields(planLines(result.stdout)[0]).free;
    expect(free).toMatch(/^[0-9]{1,18}$/u);
    expect(BigInt(free) >= BigInt(NEEDS)).toBe(true);
  });

  it("stat unavailable, df reports 999999999999999 KiB available: capped at 999999999999999999", () => {
    const result = run({ FAKE_STAT_FS_FAIL: "1", FAKE_DF_AVAIL_KIB: "999999999999999" });
    expectRoomEnough(result);
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(NEEDS), free: CAP, "rollback-room": "yes" });
    expect(result.engineRuns[0].env).toMatchObject({ ORBIT_INSTALL_BACKUP_FREE: CAP });
  });
});

// --- #2001: an update the menu chooses is measured and room-checked before its plan run ------------------
//
// The menu's first engine run is a choosing run (`--choose`): it shows the menu and ends at the choice.
// install.sh then goes on exactly as `--update` does. Written from the issue's "Tests" section alone.
// Two stand-ins: the real engine's menu on a terminal (script), where the engine's own behaviour matters, and,
// with no terminal, FAKE_AUTO_PLAN_RESOLVES=update, which ends the choosing run at "update chosen" (the outcome is
// FAKE_CHOOSE_OUTCOME when a test needs another), so the plan run after it is the real engine, as for --update.

const MENU = "Choose [install/update/configure/repair/exit]";
const REVIEW_QUESTION = "Choose [yes/no]";
const engineCall = (line) => line.startsWith("docker run ") && line.includes("/opt/orbit/cli/orbit.js install");
const isChooseCall = (line) => engineCall(line) && /(^| )--choose( |$)/u.test(line);
const isPlanCall = (line) => engineCall(line) && line.includes(" --plan ");
const isApplyCall = (line) => engineCall(line) && line.includes(" --planned ");
const isMeasureCall = (line) => line.includes("update --measure");
const isReadinessCall = (line) => line.includes("update --preflight");
const isBackupCall = (line) => line.trimEnd() === "backup.sh";
const callList = (result) => result.calls.split("\n").filter(Boolean);
const actionOf = (run) => run.rest[run.rest.indexOf("--action") + 1];
const choosing = (run) => run.rest.includes("--choose");
const planning = (run) => run.rest.includes("--plan");
const menuUpdate = (targetDir, extraEnv = {}, args = ["--plain"]) => update(targetDir, args, { FAKE_AUTO_PLAN_RESOLVES: "update", ...extraEnv });
const own = () => {
  const volume = recognisedVolume("orbit");
  return { FAKE_VOLUMES: volume.volume, FAKE_PS: JSON.stringify(volume.ps), FAKE_CONTAINER_IMAGES: JSON.stringify(volume.images) };
};
const stripStamp = (targetDir) => {
  const file = join(targetDir, ".env-orbit");
  writeFileSync(file, readFileSync(file, "utf8").split("\n").filter((line) => !line.startsWith("ORBIT_CONFIG_APPLIED_")).join("\n"));
};

describe("an update chosen at the menu is room-checked before its plan run (#2001)", () => {
  it("too little room: the exact refusal, the engine ran once with --choose, no run with --plan, no backup, nothing changed", async () => {
    const { targetDir, marker } = installed();
    const before = targetEntries(targetDir);
    const result = await runInstallOnTerminal(
      targetDir,
      { ...own(), FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(200 * MIB) },
      // The last answer is for a build that still plans first (it asks the review question); the build under test never asks it.
      [{ after: MENU, input: "update\r" }, { after: REVIEW_QUESTION, input: "no\r" }],
      [],
    );
    const output = result.stdout.replaceAll("\r", "") + result.stderr.replaceAll("\r", "");
    expect(result.status, output).toBe(1);
    expect(output).toContain(
      `Not enough room for the backup: about 300.0 MB is needed in ${realPath(targetDir)}/backups and 200.0 MB is free. Free some space, or set ORBIT_BACKUP_DIR to a folder with room, then run the update again.`,
    );
    expect(output).not.toContain("Start the update?");
    expect(refusalEvents(result.stdout)).toHaveLength(1);
    expect(result.engineRuns).toHaveLength(1);
    expect(choosing(result.engineRuns[0])).toBe(true);
    expect(actionOf(result.engineRuns[0])).toBe("auto");
    expect(result.engineRuns.filter(planning)).toEqual([]);
    expect(existsSync(marker), "no backup").toBe(false);
    expect(existsSync(join(targetDir, "backups")), "no backups folder").toBe(false);
    expect(stagingLeftovers(targetDir)).toEqual([]);
    expect(targetEntries(targetDir)).toEqual(before);
  });

  it("with room: choosing run, measuring one-off, one plan run with the three figures, the plan line once, the backup, the apply run, in that order", async () => {
    const { targetDir } = installed();
    const result = await runInstallOnTerminal(
      targetDir,
      { ...own(), FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(1024 * MIB) },
      [{ after: MENU, input: "update\r" }, { after: REVIEW_QUESTION, input: "yes\r" }],
      [],
    );
    const output = result.stdout.replaceAll("\r", "") + result.stderr.replaceAll("\r", "");
    expect(result.status, output).toBe(0);
    expect(result.engineRuns).toHaveLength(3);
    const [choose, plan, apply] = result.engineRuns;
    expect(choosing(choose)).toBe(true);
    expect(planning(choose)).toBe(false);
    expect(actionOf(plan)).toBe("update");
    expect(planning(plan)).toBe(true);
    expect(plan.env).toMatchObject({ ORBIT_INSTALL_BACKUP_NEEDS: String(NEEDS), ORBIT_INSTALL_BACKUP_FREE: String(1024 * MIB) });
    expect(plan.env.ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS).toBe(String(2 * NEEDS));
    expect(apply.rest).toContain("--planned");
    const lines = callList(result);
    const at = { choose: lines.findIndex(isChooseCall), measure: lines.findIndex(isMeasureCall), plan: lines.findIndex(isPlanCall), backup: lines.findIndex(isBackupCall), apply: lines.findIndex(isApplyCall) };
    expect(at.choose).toBeGreaterThanOrEqual(0);
    expect(at.measure).toBeGreaterThan(at.choose);
    expect(at.plan).toBeGreaterThan(at.measure);
    expect(at.backup).toBeGreaterThan(at.plan);
    expect(at.apply).toBeGreaterThan(at.backup);
    expect(lines.filter(isMeasureCall)).toHaveLength(1);
    expect(planLines(result.stdout)).toHaveLength(1);
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(NEEDS), free: String(1024 * MIB) });
    // The review, with the figures, is shown and asked once.
    expect(output.split("Start the update?")).toHaveLength(2);
    expect(output).toContain("(needs about 300.0 MB; 1.0 GB free)");
  });

  it("a folder without the applied stamp: no readiness check before the menu; after the Update choice, readiness, then measuring, then the plan run", () => {
    const { targetDir } = installed();
    stripStamp(targetDir);
    const result = menuUpdate(targetDir, { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(1024 * MIB) });
    expect(result.status, result.stderr).toBe(0);
    const lines = callList(result);
    const choose = lines.findIndex(isChooseCall);
    const readiness = lines.findIndex(isReadinessCall);
    const measure = lines.findIndex(isMeasureCall);
    const plan = lines.findIndex(isPlanCall);
    expect(choose, "the choosing run").toBeGreaterThanOrEqual(0);
    expect(lines.filter(isReadinessCall), "asked once").toHaveLength(1);
    expect(readiness, "not before the menu").toBeGreaterThan(choose);
    expect(measure).toBeGreaterThan(readiness);
    expect(plan).toBeGreaterThan(measure);
  });

  it("measuring that fails after the choice: the refusal, no plan run, nothing changed", () => {
    const { targetDir, marker } = installed();
    const before = targetEntries(targetDir);
    const result = menuUpdate(targetDir, { FAKE_MEASURE_EXIT: "1", FAKE_FREE_BYTES: String(1024 * MIB) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(NOT_MEASURED);
    expect(result.engineRuns).toHaveLength(1);
    expect(choosing(result.engineRuns[0])).toBe(true);
    expect(result.engineRuns.filter(planning)).toEqual([]);
    expect(existsSync(marker)).toBe(false);
    expect(targetEntries(targetDir)).toEqual(before);
  });

  it("measuring that gives no readable sizes after the choice: refused as unreadable, no plan run", () => {
    const { targetDir, marker } = installed();
    const before = targetEntries(targetDir);
    const result = menuUpdate(targetDir, { FAKE_MEASURE_STDOUT: "update-measure: database\nupdate-measure: sizes database=lots documents=5\n", FAKE_FREE_BYTES: String(1024 * MIB) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(UNREADABLE);
    expect(result.engineRuns).toHaveLength(1);
    expect(choosing(result.engineRuns[0])).toBe(true);
    expect(result.engineRuns.filter(planning)).toEqual([]);
    expect(existsSync(marker)).toBe(false);
    expect(targetEntries(targetDir)).toEqual(before);
  });

  it("no terminal, no action, an installed folder: the same order, and the plan line once", () => {
    const { targetDir } = installed();
    const result = menuUpdate(targetDir, { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(400 * MIB) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.engineRuns).toHaveLength(3);
    expect(choosing(result.engineRuns[0])).toBe(true);
    expect(actionOf(result.engineRuns[0])).toBe("auto");
    expect(result.engineRuns[1].rest).toEqual(expect.arrayContaining(["--plan"]));
    expect(actionOf(result.engineRuns[1])).toBe("update");
    expect(result.engineRuns[2].rest).toContain("--planned");
    const lines = callList(result);
    expect(lines.findIndex(isChooseCall)).toBeGreaterThanOrEqual(0);
    expect(lines.findIndex(isMeasureCall)).toBeGreaterThan(lines.findIndex(isChooseCall));
    expect(lines.findIndex(isPlanCall)).toBeGreaterThan(lines.findIndex(isMeasureCall));
    expect(lines.findIndex(isBackupCall)).toBeGreaterThan(lines.findIndex(isPlanCall));
    expect(lines.findIndex(isApplyCall)).toBeGreaterThan(lines.findIndex(isBackupCall));
    expect(planLines(result.stdout)).toHaveLength(1);
    expect(planFields(planLines(result.stdout)[0])).toMatchObject({ needs: String(NEEDS), free: String(400 * MIB) });
    expect(result.engineRuns[1].env).toMatchObject({ ORBIT_INSTALL_BACKUP_NEEDS: String(NEEDS), ORBIT_INSTALL_BACKUP_FREE: String(400 * MIB) });
  });

  it("no terminal, too little room: the one engine run is the choosing run", () => {
    const { targetDir, marker } = installed();
    const before = targetEntries(targetDir);
    const result = menuUpdate(targetDir, { FAKE_MEASURE_STDOUT: STANDARD_SIZES, FAKE_FREE_BYTES: String(200 * MIB) });
    expect(result.status).toBe(1);
    expect(refusalEvents(result.stdout)).toHaveLength(1);
    expect(result.engineRuns).toHaveLength(1);
    expect(choosing(result.engineRuns[0])).toBe(true);
    expect(result.engineRuns.filter(planning)).toEqual([]);
    expect(planLines(result.stdout)).toEqual([]);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(targetDir, "backups"))).toBe(false);
    expect(targetEntries(targetDir)).toEqual(before);
  });
});
