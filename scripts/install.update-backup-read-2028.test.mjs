// #2028 (update dead ends), changes after the review: the update's backup is read for its SHA-256 at most once in a run
// (R4), the wait is announced and a signal ends it (R5); and what cannot be told from a reading is "not known", never
// "changed". Written from the specification alone, before the change: R4 and R5 are expected to fail until it is built.
//
// Fixtures: the #1988 interrupted update, its record holding the backup's hash. A `sha256sum` in front of the real one
// notes each reading of a file backups/orbit-*, and can hold, fail or disturb it (hashShim).
//
// Choices made here, where the specification gives no exact form:
// - A run that reads no backup need not print the line, but none may print it twice.
// - "As it does today for a signal at that point": the exit status of the signal, nothing in the folder or in Docker
//   changed. For the reading in an update of its own, where the backup has just been taken, the status, the backup, the
//   previous version's files, and that Orbit is not left stopped are checked.
// - The exit's line and its 60 seconds (R5's last point) are in install.update-database-down-2021.test.mjs and
//   install.update-database-running-2028.test.mjs.

import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { scratchDir } from "./install-test-support.mjs";
import { NEW_BUILD_STOPPED, OLD_IMAGE, TO, backupPathOf, installed, update, updateEnv } from "./install-update-1987-fixture.mjs";
import { makeGuard, stoppedFolder, updateDetached, updateRecords } from "./install-update-1988-fixture.mjs";
import { READING, VOLUME, downDocker, hashShim, output, signalledWhileReading, times } from "./update-database-down-2028-fixture.mjs";
import {
  FORWARD_COMMAND,
  NEW_IMAGE,
  buildTemplates,
  callLines,
  envImage,
  expectUnchanged,
  forward,
  isAppStart,
  isAppStop,
  liveRecords,
  restoreCalls,
  unattended,
  unchangedView,
  writeRecord,
} from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const CHANGED = "is no longer the file the update checked when it took it";

/** The interrupted update, its record in `state` with its backup's hash; `altered`: the file no longer has it. */
function folderIn(state, { altered = false, ...changes } = {}) {
  const folder = stoppedFolder();
  folder.bytes = readFileSync(folder.backup);
  writeRecord(folder, { state, "database-volume": VOLUME, "backup-sha256": sha256(folder.bytes), ...changes });
  if (altered) {
    folder.bytes = Buffer.from(folder.bytes);
    folder.bytes[3] ^= 0x01;
    writeFileSync(folder.backup, folder.bytes);
  }
  return folder;
}
/** A stopped rollback of a started update, about to restore: the guard stands. */
function rollingBack(changes = {}) {
  const folder = folderIn("rolling-back", { step: "data", reached: "started", ...changes });
  makeGuard(folder.dir);
  return folder;
}
const FINISH = { ORBIT_FINISH_ROLLBACK: "yes" };

/** The backup was read once and the wait announced once. A run that takes a backup of its own may read that one, once too. */
function expectOneReading(result, shim, backup) {
  const reads = shim.reads();
  expect(reads.filter((path) => path === backup), `readings of the backup, in\n${output(result)}`).toHaveLength(1);
  expect(reads, "no backup read twice").toHaveLength(new Set(reads).size);
  expect(times(result, READING), output(result)).toBe(1);
}

beforeAll(async () => {
  await buildTemplates();
});

// --- R4, and R5's line ----------------------------------------------------------------------------

describe("install.sh --update reads an earlier update's backup once in a run (#2028)", () => {
  it.each([
    ["the backup changed, no setting: refused", () => folderIn("started", { altered: true }), {}, (result, folder) => {
      expect(output(result)).toContain(CHANGED);
      expect(output(result)).toContain(FORWARD_COMMAND);
      expect(envImage(folder.dir)).toBe(NEW_IMAGE);
    }],
    ["the backup changed, gone forward", () => folderIn("started", { altered: true }), { ORBIT_UPDATE_FORWARD: "yes" }, (result, folder) => {
      expect(result.status, output(result)).toBe(0);
      expect(liveRecords(folder.dir)).toEqual([]);
    }],
    ["the backup changed, a stopped rollback gone forward", () => rollingBack({ altered: true }), { ORBIT_UPDATE_FORWARD: "yes" }, (result) => {
      expect(result.status, output(result)).toBe(0);
    }],
    ["the backup changed, the previous version put back", () => folderIn("committed", { altered: true }), {}, (result, folder) => {
      expect(output(result)).toContain(CHANGED);
      expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    }],
    ["the backup good, asked to finish the rollback", () => rollingBack(), {}, (result) => {
      expect(output(result)).toContain("ORBIT_FINISH_ROLLBACK=yes ./update.sh");
    }],
    ["the backup good, the rollback finished", () => rollingBack(), FINISH, (result, folder) => {
      expect(restoreCalls(result)).toHaveLength(1);
      expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    }],
    ["the backup good, a started update carried on", () => folderIn("started"), {}, (result, folder) => {
      expect(result.status, output(result)).toBe(0);
      expect(updateRecords(folder.dir)).toEqual([]);
    }],
    ["the backup good, a committed update carried on", () => folderIn("committed"), {}, (result) => {
      expect(result.status, output(result)).toBe(0);
    }],
    ["the backup good, a committed update carried on and rolled back", () => folderIn("committed"), { ...NEW_BUILD_STOPPED, ...FINISH }, (result, folder) => {
      expect(result.status).not.toBe(0);
      expect(envImage(folder.dir), output(result)).toBe(OLD_IMAGE);
    }],
  ])("%s", (_label, build, env, check) => {
    const folder = build();
    const shim = hashShim();
    const result = updateDetached(folder.dir, { ...shim.env, ...env });
    check(result, folder);
    expect(readFileSync(folder.backup).equals(folder.bytes), "the backup, byte for byte").toBe(true);
    expectOneReading(result, shim, folder.backup);
  });

  it("the database down, the update carried on", () => {
    const folder = folderIn("committed");
    const db = downDocker();
    const shim = hashShim({ path: db.env.PATH });
    const result = updateDetached(folder.dir, { ...db.env, ...shim.env });
    expect(result.status, output(result)).toBe(0);
    expectOneReading(result, shim, folder.backup);
  });

  it.each(["fails", "silent"])("no answer from the reading (%s): it is not tried again", (fault) => {
    const folder = rollingBack();
    const shim = hashShim({ fault });
    const result = updateDetached(folder.dir, { ...shim.env, ...FINISH });
    expect(restoreCalls(result)).toHaveLength(1);
    expectOneReading(result, shim, folder.backup);
  });

  it("the installer fetched the release manifest itself: the same", () => {
    const { ORBIT_RELEASE_MANIFEST: manifest } = updateEnv();
    const dir = scratchDir("fetch-2028");
    const assets = join(dir, "releases", "download", TO);
    mkdirSync(assets, { recursive: true });
    const bytes = readFileSync(manifest);
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    writeFileSync(join(assets, "orbit-release-manifest.json"), bytes);
    writeFileSync(join(assets, "orbit-release-manifest.json.sig"), sign("sha256", bytes, privateKey).toString("base64"));
    writeFileSync(join(dir, "public.pem"), publicKey.export({ type: "spki", format: "pem" }));
    const folder = folderIn("started", { altered: true });
    const shim = hashShim();
    const result = forward(folder.dir, {
      ...shim.env,
      ORBIT_RELEASE_MANIFEST: "",
      ORBIT_CHANNEL: TO,
      ORBIT_INSTALL_TEST_MANIFEST_BASE_URL: `file://${dir}`,
      ORBIT_INSTALL_TEST_PUBLIC_KEY_FILE: join(dir, "public.pem"),
      ORBIT_INSTALL_TEST_ALLOW_KEY_OVERRIDE: "1",
    });
    expect(result.status, output(result)).toBe(0);
    expect(callLines(result).some((line) => line.startsWith("curl ")), "it was fetched").toBe(true);
    expectOneReading(result, shim, folder.backup);
  });
});

describe("install.sh --update reads the backup it took once (#2028)", () => {
  it.each([
    ["ends healthy", {}, NEW_IMAGE],
    ["is rolled back", NEW_BUILD_STOPPED, OLD_IMAGE],
  ])("an update that %s", (_label, env, image) => {
    const dir = installed();
    const shim = hashShim();
    const result = update(dir, { ...shim.env, ...env });
    expect(envImage(dir), output(result)).toBe(image);
    expectOneReading(result, shim, backupPathOf(result.stdout));
  });
});

// --- R5: a signal while the backup is read --------------------------------------------------------

describe("install.sh --update, a signal while the backup is read for its hash (#2028)", () => {
  const EXITS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
  const everyWay = Object.keys(EXITS).flatMap((signal) => [
    [signal, "the installer and its group", false],
    [signal, "the installer alone", true],
  ]);

  /** The reading was announced and ended, not begun again; the installer exited with the signal's status and nothing of the run is left. */
  function expectEnded(result, shim, signal) {
    expect(result.signalSent, `the reading was reached\n${output(result)}`).toBe(true);
    expect(result.exited, "the installer has exited").toBe(true);
    expect(result.left, "no process of the run is left: no timeout, no sha256sum, no installer").toEqual([]);
    expect(result.status, output(result)).toBe(EXITS[signal]);
    expect(shim.reads(), "not begun again").toHaveLength(1);
    expect(times(result, READING), output(result)).toBe(1);
  }

  it.each(everyWay)("%s to %s, an earlier update's backup: ended at once, nothing left running, nothing changed", async (signal, _label, alone) => {
    const folder = rollingBack({ altered: true });
    const before = unchangedView(folder.dir);
    const shim = hashShim({ fault: "hangs" });
    const result = await signalledWhileReading(folder.dir, shim, signal, { alone });
    expectEnded(result, shim, signal);
    expectUnchanged(result, folder.dir, before, { status: EXITS[signal] });
    expect(readFileSync(folder.backup).equals(folder.bytes), "the backup, byte for byte").toBe(true);
  });

  it("SIGTERM, a rollback to finish: ended, no restore begun, the record kept", async () => {
    const folder = rollingBack();
    const before = unchangedView(folder.dir);
    const shim = hashShim({ fault: "hangs" });
    const result = await signalledWhileReading(folder.dir, shim, "SIGTERM", { env: FINISH });
    expectEnded(result, shim, "SIGTERM");
    expectUnchanged(result, folder.dir, before, { status: EXITS.SIGTERM });
  });

  it.each(everyWay)("%s to %s, the backup this update took: ended at once, nothing left running, the previous version kept", async (signal, _label, alone) => {
    const dir = installed();
    const shim = hashShim({ fault: "hangs" });
    const result = await signalledWhileReading(dir, shim, signal, { alone });
    expectEnded(result, shim, signal);
    expect(envImage(dir)).toBe(OLD_IMAGE);
    expect(readFileSync(shim.reads()[0]).length, "the backup is there").toBeGreaterThan(0);
    const calls = callLines(result);
    expect(calls.findLastIndex(isAppStart), "Orbit is not left stopped").toBeGreaterThanOrEqual(calls.findLastIndex(isAppStop));
  });
});

// --- also to be proved: not known -----------------------------------------------------------------

describe("a backup whose reading proves nothing is not called changed (#2028)", () => {
  it.each([
    ["the reading fails part-way", "fails"],
    ["the reading gives nothing", "silent"],
    ["the file changes while it is read", "changes"],
  ])("%s: asked to finish the rollback, and it is finished with its restore; forward is not offered", (_label, fault) => {
    const folder = rollingBack();
    const asked = unattended(folder.dir, hashShim({ fault }).env);
    expect(output(asked)).not.toContain(CHANGED);
    expect(output(asked)).not.toContain(FORWARD_COMMAND);
    expect(output(asked)).toContain("ORBIT_FINISH_ROLLBACK=yes ./update.sh");
    // A file left altered by the first run would, read whole, rightly be called changed.
    writeFileSync(folder.backup, folder.bytes);
    const shim = hashShim({ fault });
    const result = updateDetached(folder.dir, { ...shim.env, ...FINISH });
    expect(shim.reads(), "the reading was tried").not.toEqual([]);
    expect(output(result)).not.toContain(CHANGED);
    expect(restoreCalls(result), output(result)).toEqual([expect.stringContaining(folder.backup)]);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
  });
});
