// #2028 (update dead ends), case 6: the folder shapes the installer's and
// Repair's suites both run, so the two tools' rollback-sign lists are pinned to
// agree (design note section 3: "Both tools implement the sign list separately;
// the tests pin that they agree"). Written from the design note alone, before
// the change.
//
// Each shape is built from a real interrupted rollback, then damaged as the
// case says. Two rollbacks are made for real once per suite (buildKilledRollbacks):
// the #1987 fixture's update (v1.1.0 to v1.2.0 by the real engine against the
// fake docker), failed, and killed with SIGKILL in its rollback's files step,
// just after the staged copy of `.env-orbit` was switched in
// (FAKE_MV_HANG_AFTER_SWITCH, as the #1988 suites do):
// - STARTED: the new build was started and did not come up (its orbit-app
//   container is a fake one that has exited, so no real wait), so the record
//   reached `started` and the rollback made the "do not start" guard.
// - NEVER_STARTED: the update failed before compose up (FAKE_COMPOSE_CONFIG_FAIL),
//   so the record reached `committed` and no guard was made.
// Shapes with no rollback sign at all (the go-ahead kept as today) are a
// healthy v1.1.0 install holding a damaged record, as the #2021 suite builds
// its `.stopped` case.
//
// `held`: the installer refuses (no update started, nothing changed) and Repair
// raises `update-unfinished` and holds every other action. Not held: the
// installer keeps the record as `.stopped` and runs a fresh update, and Repair
// raises no `update-unfinished` for it.

import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect } from "vitest";

import { copyInstalledFolder, scratchDir } from "./install-test-support.mjs";
import { NEW_IMAGE, OLD_IMAGE, installed } from "./install-update-1987-fixture.mjs";
import { GUARD, addRecord, readRecord, updateKilledAt, updateRecords } from "./install-update-1988-fixture.mjs";

export const STAMP = "20261127T101500Z";
/** The interim line's stable parts (design note, "Open for the owner" point 2), until the forward run exists. */
export const INTERIM = ["nothing was touched and no update was started.", "Keep Orbit stopped", "Keep the folder as it is."];

/** A `<entry>.orbit-rollback.<digits>` name. */
export const STAGED_COPY = /\.orbit-rollback\.\d+$/u;

// --- the two real rollbacks, killed in their files step ---------------------------------------

/** FAKE_CONTAINERS: the new build's orbit-app has exited (it does not come up), the previous build's runs. */
const NEW_BUILD_EXITS = JSON.stringify({ "orbit-app": { status: "running", byImage: { [NEW_IMAGE]: { status: "exited", exitCode: 1 } } } });

const killed = {};

/** Every path under `dir` (relative), not following links, skipping orbit-install-backups/ and backups/ when `outside`. */
export function walk(dir, { outside = false } = {}) {
  const found = [];
  const visit = (relative) => {
    for (const name of readdirSync(join(dir, relative))) {
      const path = relative === "" ? name : join(relative, name);
      if (outside && relative === "" && (name === "orbit-install-backups" || name === "backups")) continue;
      found.push(path);
      const stats = lstatSync(join(dir, path));
      if (stats.isDirectory()) visit(path);
    }
  };
  visit("");
  return found;
}
/** Staged rollback copies in the install folder, at any depth, outside the two backup folders. */
export const stagedCopies = (dir) => walk(dir, { outside: true }).filter((path) => STAGED_COPY.test(path));

async function killedRollback(label, reached, env) {
  const dir = installed();
  const run = await updateKilledAt(dir, { FAKE_STATE_DIR: scratchDir(`state-2028-${label}`), FAKE_MV_HANG_AFTER_SWITCH: ".env-orbit", ...env }, "hung-switch");
  expect(run.signalSent, `the ${label} rollback was killed after its first switch\n${run.stderr}`).toBe(true);
  const records = updateRecords(dir);
  expect(records, "one update record left by the killed rollback").toHaveLength(1);
  const stamp = records[0].split("/")[0];
  const recordPath = join(dir, "orbit-install-backups", stamp, "update-record");
  expect(readRecord({}, recordPath), "the record a rollback killed in its files step leaves").toMatchObject({ state: "rolling-back", step: "files", reached });
  expect(existsSync(join(dir, "orbit-install-backups", stamp, "update-added.list")), "update-added.list saved before the first switch").toBe(true);
  expect(existsSync(join(dir, GUARD)), "the guard stands only when the rollback has a restore to do").toBe(reached === "started");
  // The deploy lock the killed put-back held is left behind; the next run would wait on it. A stale lock is not
  // this case, so it is cleared (as the person would once it is stale), leaving the rollback's own signs as they are.
  for (const name of readdirSync(dir).filter((entry) => entry.startsWith(".orbit-engine.lock"))) rmSync(join(dir, name), { force: true });
  return { dir, stamp };
}

/** Makes the two rollbacks once; call from a `beforeAll`. */
export async function buildKilledRollbacks() {
  killed.started ??= await killedRollback("started", "started", { FAKE_CONTAINERS: NEW_BUILD_EXITS });
  killed.neverStarted ??= await killedRollback("never-started", "committed", { FAKE_COMPOSE_CONFIG_FAIL: "1" });
}

/** A copy of one of the killed rollbacks: { dir, stamp, datedDir, recordPath }. */
function copyOf(which) {
  const source = killed[which];
  expect(source, "buildKilledRollbacks ran first").toBeDefined();
  const dir = copyInstalledFolder(source.dir);
  const datedDir = join(dir, "orbit-install-backups", source.stamp);
  return { dir, stamp: source.stamp, datedDir, recordPath: join(datedDir, "update-record") };
}

/** #2028 forward run: a copy of one of the killed rollbacks ("started" or "neverStarted"), undamaged. */
export const killedCopy = (which) => copyOf(which);

// --- damage ---------------------------------------------------------------------------------

/** The record's content cannot be used: it is not `key=value` lines at all. */
export const garbled = (folder) => writeFileSync(folder.recordPath, "this is not an update record\n%%% ~~~ %%%\n", { mode: 0o600 });
/** The record's content cannot be used: its state is a word no update writes (the rest as the rollback left it). */
export const unknownState = (folder) =>
  writeFileSync(folder.recordPath, readFileSync(folder.recordPath, "utf8").replace(/^state=.*$/mu, "state=r0lling-b4ck"), { mode: 0o600 });

/** Takes away every rollback sign but those named in `keep` (guard, list, added, staged, files). */
function only(folder, keep) {
  const want = new Set(keep);
  if (!want.has("guard")) rmSync(join(folder.dir, GUARD), { recursive: true, force: true });
  if (!want.has("list")) rmSync(join(folder.datedDir, "update-added.list"), { force: true });
  if (!want.has("added")) rmSync(join(folder.datedDir, "update-added"), { recursive: true, force: true });
  if (!want.has("files")) rmSync(join(folder.datedDir, "files"), { recursive: true, force: true });
  if (!want.has("staged")) for (const path of stagedCopies(folder.dir)) rmSync(join(folder.dir, path), { recursive: true, force: true });
  return folder;
}
/** A staged copy of `entry` (a copy of the live one, as the put-back stages it), with a pid-like suffix. */
function stage(folder, entry) {
  const path = join(folder.dir, `${entry}.orbit-rollback.424242`);
  cpSync(join(folder.dir, entry), path, { recursive: true, preserveTimestamps: true });
  return path;
}
/** A healthy v1.1.0 install holding a damaged record and nothing else of an update. */
function installedWithDamagedRecord() {
  const dir = installed();
  const recordPath = addRecord(dir, STAMP, { state: "started" });
  const folder = { dir, stamp: STAMP, datedDir: dirname(recordPath), recordPath };
  garbled(folder);
  return folder;
}

/**
 * A healthy v1.1.0 install holding a dead record in a state the installer writes and can use, with files/ still in its
 * dated folder and nothing else (a run killed while removing its files copy). `healthy` names an earlier update to the
 * live image; `rolled-back` and `backing-up` one from the live image to v1.2.0.
 */
function installedWithUsableRecordAndFiles(state) {
  const dir = installed();
  const earlier = `${OLD_IMAGE.slice(0, OLD_IMAGE.indexOf("@"))}@sha256:${"9".repeat(64)}`;
  const [from, to] = state === "healthy" ? [earlier, OLD_IMAGE] : [OLD_IMAGE, NEW_IMAGE];
  const recordPath = addRecord(dir, STAMP, { "from-image": from, "to-image": to, "to-version": "v1.2.0", state });
  const datedDir = dirname(recordPath);
  mkdirSync(join(datedDir, "files"), { mode: 0o700 });
  writeFileSync(join(datedDir, "files", ".env-orbit"), `ORBIT_IMAGE=${from}\n`, { mode: 0o600 });
  return { dir, stamp: STAMP, datedDir, recordPath, record: "kept" };
}

// --- the shapes -------------------------------------------------------------------------------

/**
 * One table, run through both tools. `build()` returns { dir, stamp, datedDir, recordPath, record }: the install folder,
 * shaped; `record` is "kept" (damaged, in place) or "removed".
 */
export const SHAPES = [
  {
    id: "started-garbled",
    label: "a stopped rollback (guard made), its record's content then garbled",
    held: true,
    build: () => {
      const folder = copyOf("started");
      garbled(folder);
      expect(existsSync(join(folder.dir, GUARD))).toBe(true);
      return { ...folder, record: "kept" };
    },
  },
  {
    id: "started-unknown-state",
    label: "a stopped rollback (guard made), its record's state then changed to a word no update writes",
    held: true,
    build: () => {
      const folder = copyOf("started");
      unknownState(folder);
      return { ...folder, record: "kept" };
    },
  },
  {
    id: "started-record-removed",
    label: "a stopped rollback (guard made), its record then removed by hand",
    held: true,
    build: () => {
      const folder = copyOf("started");
      rmSync(folder.recordPath);
      expect(existsSync(join(folder.dir, GUARD))).toBe(true);
      return { ...folder, record: "removed" };
    },
  },
  {
    id: "never-started-list-alone",
    label: "a stopped rollback of a never-started update (no guard), record garbled, update-added.list its only sign",
    held: true,
    build: () => {
      const folder = only(copyOf("neverStarted"), ["list"]);
      garbled(folder);
      expect(existsSync(join(folder.datedDir, "update-added.list"))).toBe(true);
      expect(stagedCopies(folder.dir)).toEqual([]);
      return { ...folder, record: "kept" };
    },
  },
  {
    id: "never-started-staged-alone",
    label: "a stopped rollback of a never-started update (no guard), record garbled, a staged <entry>.orbit-rollback.<digits> copy its only sign",
    held: true,
    build: () => {
      const folder = only(copyOf("neverStarted"), ["staged"]);
      if (stagedCopies(folder.dir).length === 0) stage(folder, "docker-compose.yml");
      garbled(folder);
      expect(stagedCopies(folder.dir).length).toBeGreaterThan(0);
      expect(existsSync(join(folder.datedDir, "update-added.list"))).toBe(false);
      return { ...folder, record: "kept" };
    },
  },
  {
    id: "staged-at-depth",
    label: "a stopped rollback of a never-started update (no guard), record garbled, a staged copy below scripts/ its only sign",
    held: true,
    build: () => {
      const folder = only(copyOf("neverStarted"), []);
      stage(folder, join("scripts", "backup.sh"));
      garbled(folder);
      return { ...folder, record: "kept" };
    },
  },
  {
    id: "added-folder-alone",
    label: "a stopped rollback of a never-started update (no guard), record garbled, an update-added/ folder its only sign",
    held: true,
    build: () => {
      const folder = only(copyOf("neverStarted"), []);
      mkdirSync(join(folder.datedDir, "update-added", "scripts"), { recursive: true, mode: 0o700 });
      writeFileSync(join(folder.datedDir, "update-added", "scripts", "added-by-update.sh"), "#!/bin/sh\n", { mode: 0o755 });
      garbled(folder);
      return { ...folder, record: "kept" };
    },
  },
  {
    id: "guard-is-a-file",
    label: "a stopped rollback, record garbled, the guard a plain file and no other sign",
    held: true,
    build: () => {
      const folder = only(copyOf("started"), []);
      writeFileSync(join(folder.dir, GUARD), "not a folder\n", { mode: 0o600 });
      garbled(folder);
      return { ...folder, record: "kept" };
    },
  },
  {
    id: "files-alone",
    label: "a damaged record with files/ and no other sign",
    held: true,
    build: () => {
      const folder = only(copyOf("neverStarted"), ["files"]);
      garbled(folder);
      expect(existsSync(join(folder.datedDir, "files"))).toBe(true);
      return { ...folder, record: "kept" };
    },
  },
  {
    id: "no-sign",
    label: "a damaged record with no sign at all",
    held: false,
    build: () => ({ ...installedWithDamagedRecord(), record: "kept" }),
  },
  ...["healthy", "rolled-back", "backing-up"].map((state) => ({
    id: `${state}-with-files`,
    label: `a dead \`${state}\` record (a state that can be used) with files/ and no other sign (files/ is a sign only for a record that cannot be used)`,
    held: false,
    build: () => installedWithUsableRecordAndFiles(state),
  })),
  {
    id: "staged-name-in-backups-only",
    label: "a damaged record whose only staged-copy name is inside backups/ (not read for signs)",
    held: false,
    build: () => {
      const folder = installedWithDamagedRecord();
      mkdirSync(join(folder.dir, "backups"), { recursive: true });
      writeFileSync(join(folder.dir, "backups", ".env-orbit.orbit-rollback.424242"), "ORBIT_IMAGE=kept-elsewhere\n", { mode: 0o600 });
      return { ...folder, record: "kept" };
    },
  },
];

// --- the search fails closed ------------------------------------------------------------------

/** The "no sign" shape: a damaged record and nothing else of an update (built fresh). */
export const noSignShape = () => SHAPES.find((shape) => shape.id === "no-sign");
/** Makes a folder of the person's own, `notes/` at the top of `dir`, holding one file; returns its path (still readable). */
export function personalFolder(dir) {
  const path = join(dir, "notes");
  mkdirSync(path, { mode: 0o755 });
  writeFileSync(join(path, "kept.txt"), "the person's own notes\n", { mode: 0o644 });
  return path;
}
/** #1990 D1: like personalFolder, but inside the listed folder .orbit-secrets/ (the update path list), which the sign search reads. */
export function listedFolder(dir) {
  const path = join(dir, ".orbit-secrets", "locked");
  mkdirSync(path, { mode: 0o755 });
  writeFileSync(join(path, "kept.txt"), "kept inside a listed folder\n", { mode: 0o644 });
  return path;
}
/** Runs `run` with `path` at mode 000 (the sign search cannot read it), its mode put back afterwards whatever happens. */
export function whileUnreadable(path, run) {
  chmodSync(path, 0o000);
  try {
    return run();
  } finally {
    chmodSync(path, 0o755);
  }
}
export const runningAsRoot = process.getuid?.() === 0;

// --- Repair's copy of a shape ---------------------------------------------------------------

/**
 * Puts what a shaped install folder holds of an update into a Repair fixture: orbit-install-backups/ whole, every
 * staging-named entry at the top, and every staged rollback copy (at any depth, backups/ included), each at its own path.
 */
export function transplant(source, fixtureDir) {
  const copy = (relative) => {
    mkdirSync(dirname(join(fixtureDir, relative)), { recursive: true });
    rmSync(join(fixtureDir, relative), { recursive: true, force: true });
    cpSync(join(source, relative), join(fixtureDir, relative), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  };
  if (existsSync(join(source, "orbit-install-backups"))) copy("orbit-install-backups");
  for (const name of readdirSync(source).filter((entry) => entry.startsWith(".orbit-install-staging"))) copy(name);
  for (const path of walk(source).filter((entry) => STAGED_COPY.test(entry) && !entry.startsWith("orbit-install-backups/"))) copy(path);
  return fixtureDir;
}
