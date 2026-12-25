import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { DEPLOYMENT_ASSETS, buildManagedPaths } from "../src/lib/deployment-assets.ts";
import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { copyInstalledFolder, repositoryRoot, runInstall, runInstallSignalled, scratchDir, terminalFailure } from "./install-test-support.mjs";
import { TO, envImage, installed, update, updateEnv } from "./install-update-1987-fixture.mjs";
import {
  NEW_IMAGE,
  OLD_IMAGE,
  RESUME_LINE,
  STAMP,
  STOPPED_WRITING,
  addRecord,
  backupRuns,
  buildInterruptedTemplate,
  changesMade,
  expectRefusalMarker,
  expectRefusedFolder,
  recordText,
  recoveryCommands,
  refusalLine,
  stagingFolder,
  stderrOrbit,
  stoppedFolder,
  stoppedRecords,
  writeRecord,
} from "./install-update-1988-fixture.mjs";

// #2010 (installer side): install.sh reads or moves rollback/original only as a
// verified copy (rollback/original.whole beside it). An unverified folder is P
// (every file its copy holds matches the folder: removed, the P line) or U (the
// two U lines, in the form of the "does not match its record" refusal, nothing
// touched). Written from the decision note on #2010 alone, before the change;
// expected to fail until it is built.
//
// Old-layout folders are hand-built in the layout the v0.3.9 engine leaves when
// stopped inside its copy (see scripts/repair-unverified-copy-2010.test.mjs);
// this release's folder stopped between the rename and the sign is made by the
// real engine with ORBIT_INSTALL_TEST_STOP_BEFORE_SIGN=<marker file> (the test
// writer's naming, see src/lib/install-transaction.sign-2010.test.ts).
//
// Choices made here, where the note gives no exact form:
// - <folder> in a line is matched as any non-blank text ending in the staging
//   folder's name (a path or a quote around it allowed).
// - "No line names Repair as the thing to run": neither `scripts/repair.sh` nor
//   `Run Repair` appears in stdout or stderr. The U line's "Do not run Repair
//   on it" is not such a line.
// - "No new value on stdout" is checked as no `update plan` line and no
//   `recovery-command:` line.
// - "Nothing touched" is: no change to the stack, no apply run, no backup or
//   restore run, and every file in the folder with its mode and bytes as it was
//   (an empty folder the run made for its own record is not counted).

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

const STAGING = ".orbit-install-staging.abc123";
const MANAGED = [
  "docker-compose.yml", "docker-compose.mail.yml", "docker-compose.kek-rotation.yml", "docker-compose.no-document-key.yml", "docker-compose.scanner-off.yml",
  ".env-orbit.example", "config/tika-config.json", "scripts/configure.sh", "scripts/installer-ui.sh", "scripts/backup.sh", "scripts/restore.sh", "scripts/repair.sh",
  "scripts/export-recovery-bundle.sh", "scripts/import-recovery-bundle.sh", "scripts/end-maintenance.sh", "update.sh", ".env-orbit", ".orbit-secrets", ".orbit-files",
];
const escape = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const folderOf = (name) => `\\S*${escape(name)}'?`;
const P_LINE = (name) =>
  new RegExp(
    `^Orbit installer: an earlier install or update in this folder was stopped and left ${folderOf(name)}\\. Every file in its copy of the previous files matches the one in this folder, so there was nothing to put back\\. It was removed; nothing else was touched\\.$`,
    "u",
  );
const U_FIRST = (name) =>
  new RegExp(
    `^Orbit installer: an earlier install or update in this folder was stopped and left ${folderOf(name)}\\. Its copy of the previous files is not marked as whole \\(an older release never marked one, and a run stopped just before the mark leaves one unmarked\\), so the copy may be incomplete; nothing was put back and nothing was touched\\. Do not run Repair on it: the Repair of an older release takes away files that are missing from the copy\\.$`,
    "u",
  );
const U_SECOND = (name) =>
  new RegExp(
    `^Orbit installer: if Orbit is working, or you only want to update, move ${folderOf(name)} out of this folder and run the update again\\. To get a file back as it was, copy it by hand from ${folderOf(name)}/rollback/original\\. Keep the folder until Orbit is working\\.$`,
    "u",
  );

/** Every entry under `dir` with its type, mode and bytes (a link by its target), nothing followed. */
function exactTree(dir, relative = "") {
  const out = {};
  for (const name of readdirSync(join(dir, relative)).sort()) {
    const path = join(relative, name);
    const stats = lstatSync(join(dir, path));
    const mode = (stats.mode & 0o777).toString(8);
    if (stats.isSymbolicLink()) out[path] = `link:${readlinkSync(join(dir, path))}`;
    else if (stats.isDirectory()) {
      out[`${path}/`] = mode;
      Object.assign(out, exactTree(dir, path));
    } else out[path] = `${mode}:${readFileSync(join(dir, path)).toString("base64")}`;
  }
  return out;
}
/** Every file with its mode and bytes, folders left out (a refused run may leave its own dated folder empty). */
const exactFiles = (dir) => Object.fromEntries(Object.entries(exactTree(dir)).filter(([name]) => !name.endsWith("/")));
const stagingOf = (dir) => readdirSync(dir).filter((name) => name.startsWith(".orbit-install-staging."));
const matching = (result, pattern) => stderrOrbit(result).filter((entry) => pattern.test(entry));
const exactBackupRuns = (result) => backupRuns(result).filter((entry) => entry.trim() === "backup.sh");

const deployLock = readFileSync(join(repositoryRoot, "src", "lib", "deploy-lock.ts"), "utf8");
const LOCK_NAME = /export const DEPLOY_LOCK_FILE_NAME = "([^"]+)";/u.exec(deployLock)?.[1];
const STALE_SECONDS =
  (/export const DEPLOY_LOCK_STALE_MS = ([\d\s*]+);/u.exec(deployLock)?.[1] ?? "0")
    .split("*")
    .reduce((product, factor) => product * Number(factor.trim()), 1) / 1000;
/** The lock a killed engine left, gone stale as time would make it. */
function lockGoneStale(dir) {
  const lock = join(dir, LOCK_NAME);
  expect(lstatSync(lock).isFile(), "the killed engine left its lock").toBe(true);
  expect(STALE_SECONDS).toBeGreaterThan(0);
  // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
  const when = new Date(Date.now() - (STALE_SECONDS + 60) * 1000);
  utimesSync(lock, when, when);
}

/** cpSync, then each copied entry given its source's mode, as v0.3.9's engine copies (copyPreservingMode). */
function copyKeepingMode(source, destination) {
  cpSync(source, destination, { recursive: true, preserveTimestamps: true });
  const keep = (from, to) => {
    const stats = lstatSync(from);
    if (stats.isSymbolicLink()) return;
    if (stats.isDirectory()) for (const entry of readdirSync(from)) keep(join(from, entry), join(to, entry));
    chmodSync(to, stats.mode & 0o777);
  };
  keep(source, destination);
}

/** The old-layout staging folder (v0.3.9's engine stopped inside its copy): every managed path but `lacking`, then `shape`. */
function oldCopy(dir, { lacking = [], shape = () => {} } = {}) {
  const staging = join(dir, STAGING);
  const rollback = join(staging, "rollback");
  const original = join(rollback, "original");
  mkdirSync(original, { recursive: true, mode: 0o700 });
  for (const path of [staging, rollback, original]) chmodSync(path, 0o700);
  for (const path of MANAGED) {
    if (lacking.includes(path) || !existsSync(join(dir, path))) continue;
    mkdirSync(dirname(join(original, path)), { recursive: true, mode: 0o700 });
    copyKeepingMode(join(dir, path), join(original, path));
  }
  shape(original);
  return staging;
}
const differing = (original) => writeFileSync(join(original, "docker-compose.yml"), `${readFileSync(join(original, "docker-compose.yml"), "utf8")}# the previous file\n`);
const P_SHAPES = {
  "every path, all matching": {},
  "the copy lacks .orbit-secrets, the rest matching": { lacking: [".orbit-secrets"] },
};

/** The refusal in U's words: exit 1, action=abort (#1990: never repair, which the words forbid), no command, nothing touched, Repair never named. */
function expectU(result, dir, before, name = STAGING) {
  expect(result.status, result.stderr).toBe(1);
  expect(matching(result, U_FIRST(name)), stderrOrbit(result).join("\n")).toHaveLength(1);
  expect(matching(result, U_SECOND(name))).toHaveLength(1);
  expect(terminalFailure(result.stdout) ?? "").toMatch(/ state=failed reason=failure action=abort( |$)/u);
  expect(result.stdout).not.toContain("recovery=command");
  expect(recoveryCommands(result.stdout)).toEqual([]);
  expect(result.stdout.split("\n").filter((entry) => entry.startsWith("update plan "))).toEqual([]);
  expect(changesMade(result)).toEqual([]);
  expect(exactFiles(dir), "the staging folder and the deployment byte for byte").toEqual(before);
  const said = `${result.stdout}\n${result.stderr}`;
  expect(said).not.toContain("scripts/repair.sh");
  expect(said).not.toContain("Run Repair");
}

describe("install.sh --update, no record, an old-layout staging folder (#2010)", () => {
  it.each(Object.keys(P_SHAPES))("P (%s): the P line once, the folder gone, the update runs as a fresh one", (label) => {
    const dir = installed();
    oldCopy(dir, P_SHAPES[label]);
    const result = update(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(matching(result, P_LINE(STAGING)), stderrOrbit(result).join("\n")).toHaveLength(1);
    expect(stagingOf(dir)).toEqual([]);
    expect(exactBackupRuns(result), "a fresh run with its own backup").toHaveLength(1);
    expect(result.stderr).not.toContain(RESUME_LINE(TO));
    expect(envImage(dir)).toBe(NEW_IMAGE);
  });

  it("U (one held path differs): the two lines, action=abort, exit 1, the folder and the deployment byte for byte, Repair never named", () => {
    const dir = installed();
    oldCopy(dir, { shape: differing });
    const before = exactFiles(dir);
    const result = update(dir);
    expectU(result, dir, before);
  });

  it("a plan-only run on P removes nothing", () => {
    const dir = installed();
    oldCopy(dir);
    const before = exactTree(dir);
    const result = runInstall(dir, updateEnv(), ["--plain", "--update", "--plan"]);
    expect(result.status, result.stderr).toBe(0);
    expect(exactTree(dir)).toEqual(before);
    expect(stagingOf(dir)).toEqual([STAGING]);
  });

  it("a plan-only run on U: the refusal, nothing removed", () => {
    const dir = installed();
    oldCopy(dir, { shape: differing });
    const before = exactTree(dir);
    const result = runInstall(dir, updateEnv(), ["--plain", "--update", "--plan"]);
    expect(result.status).toBe(1);
    expect(matching(result, U_FIRST(STAGING)), stderrOrbit(result).join("\n")).toHaveLength(1);
    expect(matching(result, U_SECOND(STAGING))).toHaveLength(1);
    expect(exactTree(dir)).toEqual(before);
  });
});

/** The installed v1.1.0 with a dead `backed-up` record and no files/, as a killed run could have left it. */
function backedUpFolder() {
  const dir = installed();
  mkdirSync(join(dir, "backups"), { recursive: true });
  const backup = join(dir, "backups", "orbit-20261127-101500.tar");
  writeFileSync(backup, "fake Orbit backup bundle\n", { mode: 0o600 });
  const recordPath = addRecord(dir, STAMP, { "from-image": OLD_IMAGE, "to-image": NEW_IMAGE, backup, state: "backed-up" });
  return { dir, recordPath };
}

describe("install.sh --update, a dead `backed-up` record with no files/, an old-layout staging folder (#2010)", () => {
  it("P: the P line, the record set aside .stopped, a fresh run with a new backup", () => {
    const { dir, recordPath } = backedUpFolder();
    oldCopy(dir);
    const result = update(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(matching(result, P_LINE(STAGING)), stderrOrbit(result).join("\n")).toHaveLength(1);
    expect(stagingOf(dir)).toEqual([]);
    expect(existsSync(recordPath)).toBe(false);
    expect(stoppedRecords(dir)).toHaveLength(1);
    expect(exactBackupRuns(result)).toHaveLength(1);
    expect(stderrOrbit(result)).not.toContain(STOPPED_WRITING);
    expect(envImage(dir)).toBe(NEW_IMAGE);
  });

  it("U: the refusal, nothing touched, the record as it was, not the stopped-while-writing text", () => {
    const { dir, recordPath } = backedUpFolder();
    oldCopy(dir, { shape: differing });
    const before = exactFiles(dir);
    const recordBefore = recordText({}, recordPath);
    const result = update(dir);
    expectU(result, dir, before);
    expect(recordText({}, recordPath)).toBe(recordBefore);
    expect(stoppedRecords(dir)).toEqual([]);
    expect(stderrOrbit(result)).not.toContain(STOPPED_WRITING);
  });
});

describe("install.sh --update, a marked folder with a copy and no sign beside a dead `backed-up` record (#2010)", () => {
  beforeAll(buildInterruptedTemplate);

  it("the staging-folder refusal (#2021); nothing moved to files/", () => {
    const folder = stoppedFolder();
    writeRecord(folder, { state: "backed-up" });
    const staging = stagingFolder(folder, { marker: true, original: true, sign: false });
    expect(existsSync(folder.filesDir)).toBe(false);
    const before = exactFiles(folder.dir);
    const recordBefore = recordText(folder);
    const result = update(folder.dir);
    expect(result.status).toBe(1);
    expect(stderrOrbit(result)).toContain(refusalLine("staging-folder"));
    expect(existsSync(folder.filesDir), "nothing moved to files/").toBe(false);
    expect(lstatSync(join(staging, "rollback", "original")).isDirectory()).toBe(true);
    expect(changesMade(result)).toEqual([]);
    expectRefusedFolder(folder.dir, [folder.recordPath], "staging-folder", before, exactFiles);
    expect(recordText(folder)).toBe(recordBefore);
  });
});

describe("install.sh --update, a dead `committed` record, the resumed apply run stopped between the rename and the sign (#2010)", () => {
  let template; // { dir, stamp, backup }: the resumed update killed at ORBIT_INSTALL_TEST_STOP_BEFORE_SIGN
  beforeAll(async () => {
    await buildInterruptedTemplate();
    const folder = stoppedFolder();
    const stateDir = scratchDir("state-2010-sign");
    const run = await runInstallSignalled(
      folder.dir,
      updateEnv({ FAKE_STATE_DIR: stateDir, ORBIT_INSTALL_TEST_STOP_BEFORE_SIGN: `${stateDir}/hung-sign` }),
      { signal: "SIGKILL", marker: "hung-sign", args: ["--plain", "--update"] },
    );
    expect(run.signalSent, "the apply run was killed between the rename and the sign").toBe(true);
    const staging = stagingOf(folder.dir);
    expect(staging, "one staging folder from the killed run").toHaveLength(1);
    expect(readdirSync(join(folder.dir, staging[0], "rollback")), "a whole copy, no sign").toEqual(["original"]);
    template = folder;
  });
  /** A copy of the killed folder, its record `committed` and its backup pointed at the copy. */
  function killedFolder() {
    const dir = copyInstalledFolder(template.dir);
    const folder = { ...template, dir, recordPath: join(dir, "orbit-install-backups", template.stamp, "update-record"), filesDir: join(dir, "orbit-install-backups", template.stamp, "files") };
    folder.backup = join(dir, "backups", basename(template.backup));
    writeRecord(folder, { state: "committed", backup: folder.backup });
    return { ...folder, staging: stagingOf(dir)[0] };
  }

  it("the P line, the run resumes and finishes", () => {
    const folder = killedFolder();
    lockGoneStale(folder.dir);
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(matching(result, P_LINE(folder.staging)), stderrOrbit(result).join("\n")).toHaveLength(1);
    expect(stderrOrbit(result).filter((entry) => entry.includes(RESUME_LINE(TO)))).toHaveLength(1);
    expect(stagingOf(folder.dir)).toEqual([]);
    expect(envImage(folder.dir)).toBe(NEW_IMAGE);
  });

  it("resume's checks failing first (the live image is not the record's to-image): the live-image refusal (#2021), its marker written, the folder still there", () => {
    const folder = killedFolder();
    lockGoneStale(folder.dir);
    writeRecord(folder, { "to-image": `${NEW_IMAGE.slice(0, NEW_IMAGE.indexOf("@"))}@sha256:${"8".repeat(64)}` });
    const result = update(folder.dir);
    expect(result.status).toBe(1);
    expect(stderrOrbit(result)).toContain(refusalLine("live-image"));
    expectRefusalMarker(folder.recordPath, "live-image");
    expect(stagingOf(folder.dir)).toEqual([folder.staging]);
    expect(matching(result, P_LINE(folder.staging))).toEqual([]);
  });
});

// #2010 guard: install.sh decides P or U over update_copy_paths, Repair over
// restore_transaction_paths, and the engine copies buildManagedPaths. The
// three must be the same list, entry for entry and in the same order, or the
// installer and Repair could judge the same copy differently. Read from the
// scripts' source, as deployment-assets.test.ts reads repair.sh's list.
describe("the paths an unverified copy is checked over are one list (#2010 guard)", () => {
  const readArray = (script, name) => {
    const source = readFileSync(join(repositoryRoot, "scripts", script), "utf8");
    const match = new RegExp(`^readonly -a ${name}=\\(\\n([\\s\\S]*?)\\n\\)$`, "mu").exec(source);
    if (!match) throw new Error(`Could not find ${name} in scripts/${script}; it may have been renamed.`);
    return match[1].split("\n").map((entry) => entry.trim()).filter(Boolean);
  };

  it("install.sh's update_copy_paths is repair.sh's restore_transaction_paths and the engine's managed paths, in order", () => {
    const installer = readArray("install.sh", "update_copy_paths");
    const repair = readArray("repair.sh", "restore_transaction_paths");
    expect(installer.length).toBeGreaterThan(0);
    expect(installer).toEqual(repair);
    expect(installer).toEqual(buildManagedPaths(DEPLOYMENT_ASSETS).map(({ path }) => path));
  });
});
