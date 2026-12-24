import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync, cpSync } from "node:fs";
import { basename, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { copyInstalledFolder, makePreprovisionedDeployment, makeTarget, repositoryRoot, runInstall, runInstallOnStderr, runInstallSignalled, scratchDir, terminalFailure } from "./install-test-support.mjs";
import { runOwner } from "./repair-owner-fixtures.mjs";
import { privShims } from "./repair-priv-shims.mjs";
import { WAITING_LINE, envImage, installed, update, updateEnv } from "./install-update-1987-fixture.mjs";
import {
  NEW_IMAGE,
  RESUME_LINE,
  backupRuns,
  buildInterruptedTemplate,
  expectRefusedFolder,
  planFields,
  readRecord,
  recordText,
  refusalLine,
  stderrOrbit,
  stoppedFolder,
  stoppedRecords,
  recoveryCommands,
  updateRecords,
  writeRecord,
} from "./install-update-1988-fixture.mjs";
import { TO } from "./install-update-1987-fixture.mjs";
import { F1, F1_COMMAND, FORWARD_COMMAND } from "./update-forward-2028-fixture.mjs";

// #1988 rulings Q (a copy of the originals stopped part way is never restored
// from) and R (leftovers in a set-aside folder are offered, never removed
// unasked). Written from note 74905 alone, before the change; expected to fail
// until it is built. The interrupted folders are made by the real engine,
// stopped inside its copy by ORBIT_INSTALL_TEST_STOP_IN_COPY=<n>:<marker file>
// (the knob is the test writer's naming; see src/lib/install-transaction.copy-1988.test.ts).

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

const RUNNING = { db: "running", app: "running" };
const REMOVED_LINE = /^Orbit installer: an earlier update in this folder was stopped before it had changed any file\. Its unfinished working copy, \S+, was removed; nothing else was touched\.$/u;
const REPAIR_REMOVED = /^Orbit repair: removed \S+; no install is running and it held only an unfinished copy made before any file was changed, so there was nothing to restore\.$/mu;
const MANAGED = [
  "docker-compose.yml", "docker-compose.mail.yml", "docker-compose.kek-rotation.yml", "docker-compose.no-document-key.yml", "docker-compose.scanner-off.yml",
  ".env-orbit.example", "config/tika-config.json", "scripts/configure.sh", "scripts/installer-ui.sh", "scripts/backup.sh", "scripts/restore.sh", "scripts/repair.sh",
  "scripts/export-recovery-bundle.sh", "scripts/import-recovery-bundle.sh", "scripts/end-maintenance.sh", "update.sh", ".env-orbit", ".orbit-secrets", ".orbit-files",
];

/** Every entry under `dir` with its type, mode and content (a link by its target), nothing followed. */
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
const managedState = (dir) => Object.fromEntries(Object.entries(exactTree(dir)).filter(([name]) => MANAGED.some((path) => name === path || name.startsWith(`${path}/`) || name === `${path}/`)));
const stagingOf = (dir) => readdirSync(dir).filter((name) => name.startsWith(".orbit-install-staging."));
const preRestore = (dir) => readdirSync(dir).filter((name) => name.includes(".pre-restore"));

const deployLock = readFileSync(join(repositoryRoot, "src", "lib", "deploy-lock.ts"), "utf8");
const LOCK_NAME = /export const DEPLOY_LOCK_FILE_NAME = "([^"]+)";/u.exec(deployLock)?.[1];
const STALE_SECONDS =
  (/export const DEPLOY_LOCK_STALE_MS = ([\d\s*]+);/u.exec(deployLock)?.[1] ?? "0")
    .split("*")
    .reduce((product, factor) => product * Number(factor.trim()), 1) / 1000;
/**
 * The lock the killed engine left, gone stale as time would make it: the same file, its last-written
 * time moved back a minute past DEPLOY_LOCK_STALE_MS. Rulings G and Q: a lock left by a killed engine
 * is waited out (up to ten minutes); Repair acts only when no engine may be running (an idle lock).
 */
function lockGoneStale(dir) {
  const lock = join(dir, LOCK_NAME);
  expect(lstatSync(lock).isFile(), "the killed engine left its lock").toBe(true);
  expect(STALE_SECONDS).toBeGreaterThan(0);
  // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
  const when = new Date(Date.now() - (STALE_SECONDS + 60) * 1000);
  utimesSync(lock, when, when);
}

/** The real engine stopped inside its copy of the originals (SIGKILL), whichever update run it was. */
async function killedInCopy(dir, { args = ["--plain", "--update"], env = {}, paths = 2 } = {}) {
  const stateDir = scratchDir("state-1988-copy");
  const run = await runInstallSignalled(
    dir,
    updateEnv({ FAKE_STATE_DIR: stateDir, ORBIT_INSTALL_TEST_STOP_IN_COPY: `${paths}:${stateDir}/hung-copy`, ...env }),
    { signal: "SIGKILL", marker: "hung-copy", args },
  );
  expect(run.signalSent, "the engine was killed inside its copy").toBe(true);
}

let template; // a resumed update killed inside the copy: { dir, backup, stamp }
beforeAll(async () => {
  await buildInterruptedTemplate();
  const folder = stoppedFolder();
  await killedInCopy(folder.dir);
  expect(stagingOf(folder.dir), "one staging folder from the killed copy").toHaveLength(1);
  template = folder;
});
/** A copy of the killed folder, its record's backup pointed at the copy. */
function killedFolder(state = "committed") {
  const dir = copyInstalledFolder(template.dir);
  const folder = { ...template, dir, recordPath: join(dir, "orbit-install-backups", template.stamp, "update-record"), filesDir: join(dir, "orbit-install-backups", template.stamp, "files") };
  folder.backup = join(dir, "backups", basename(template.backup));
  writeRecord(folder, { state, backup: folder.backup });
  const staging = join(dir, stagingOf(dir)[0]);
  return { ...folder, staging };
}

describe("a stopped copy of the originals under a committed or started record (#1988, Q)", () => {
  it("the folder the real engine leaves holds rollback/original.partial and no rollback/original", () => {
    const folder = killedFolder();
    expect(existsSync(join(folder.staging, "rollback", "original.partial"))).toBe(true);
    expect(existsSync(join(folder.staging, "rollback", "original"))).toBe(false);
  });

  it("the finding itself: Repair --execute leaves every managed path in place, makes no .pre-restore file, removes the staging folder, leaves the record, and the next update resumes", () => {
    const folder = killedFolder();
    lockGoneStale(folder.dir);
    const before = managedState(folder.dir);
    const recordBefore = recordText(folder);
    const repaired = runOwner(folder.dir, { shims: privShims(folder.dir, { root: false }), state: RUNNING, args: ["--execute", "--safe-only"], input: "y\n" });
    expect(repaired.stderr).toMatch(REPAIR_REMOVED);
    expect(managedState(folder.dir)).toEqual(before);
    expect(existsSync(join(folder.dir, ".env-orbit"))).toBe(true);
    expect(existsSync(join(folder.dir, ".orbit-secrets"))).toBe(true);
    expect(preRestore(folder.dir)).toEqual([]);
    expect(stagingOf(folder.dir)).toEqual([]);
    expect(recordText(folder)).toBe(recordBefore);
    const again = update(folder.dir);
    expect(again.status, again.stderr).toBe(0);
    expect(stderrOrbit(again).filter((line) => line.includes(RESUME_LINE(TO)))).toHaveLength(1);
  });

  it.each(["committed", "started"])("%s, no Repair: the update removes the working copy itself, says so, resumes and finishes", (state) => {
    const folder = killedFolder(state);
    lockGoneStale(folder.dir);
    const before = managedState(folder.dir);
    const result = update(folder.dir);
    expect(result.status, result.stderr).toBe(0);
    expect(stderrOrbit(result).filter((line) => REMOVED_LINE.test(line))).toHaveLength(1);
    expect(stagingOf(folder.dir)).toEqual([]);
    expect(stderrOrbit(result).filter((line) => line.includes(RESUME_LINE(TO)))).toHaveLength(1);
    expect(envImage(folder.dir)).toBe(NEW_IMAGE);
    expect(Object.keys(before).length).toBeGreaterThan(0);
  });

  it("a plan-only run removes nothing", () => {
    const folder = killedFolder();
    const before = exactTree(folder.dir);
    const result = runInstall(folder.dir, updateEnv(), ["--plain", "--update", "--plan"]);
    expect(result.status, result.stderr).toBe(0);
    expect(exactTree(folder.dir)).toEqual(before);
    expect(stagingOf(folder.dir)).toHaveLength(1);
  });

  it("a lock left by a killed engine: the waiting line once, then the removal", async () => {
    const folder = killedFolder();
    const lockName = /export const DEPLOY_LOCK_FILE_NAME = "([^"]+)";/u.exec(readFileSync(join(repositoryRoot, "src", "lib", "deploy-lock.ts"), "utf8"))[1];
    const lock = join(folder.dir, lockName);
    // A fresh lock: the installer sees a live one and says so. The test ages it past stale only once that line has
    // appeared on stderr, so the order never depends on how long the run took to reach the lock.
    writeFileSync(lock, "4242:00000000-0000-4000-8000-000000000000\n", { mode: 0o600 });
    let aged = false;
    const result = await runInstallOnStderr(folder.dir, updateEnv(), {
      args: ["--plain", "--update"],
      onStderr: (stderr) => {
        if (aged || !stderr.includes(WAITING_LINE)) return;
        aged = true;
        // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
        const past = new Date(Date.now() - (STALE_SECONDS + 60) * 1000);
        utimesSync(lock, past, past);
      },
    });
    expect(aged, "the waiting line appeared").toBe(true);
    expect(result.status, result.stderr).toBe(0);
    expect(stderrOrbit(result).filter((line) => line === WAITING_LINE)).toHaveLength(1);
    expect(stagingOf(folder.dir)).toEqual([]);
  });

  describe("anything near the shape but not it: the staging-folder refusal (#2021), the folder byte for byte as it was but for the marker", () => {
    const near = {
      "original.partial beside rollback/original": (staging) => mkdirSync(join(staging, "rollback", "original")),
      "another entry inside the staging folder": (staging) => writeFileSync(join(staging, "extra"), "x"),
      "another entry inside rollback": (staging) => writeFileSync(join(staging, "rollback", "extra"), "x"),
      "a committed marker beside original.partial": (staging) => writeFileSync(join(staging, "committed"), ""),
      "original.partial that is a link": (staging) => {
        rmSync(join(staging, "rollback", "original.partial"), { recursive: true });
        symlinkSync(join(staging, ".."), join(staging, "rollback", "original.partial"));
      },
      "original.partial that is a file": (staging) => {
        rmSync(join(staging, "rollback", "original.partial"), { recursive: true });
        writeFileSync(join(staging, "rollback", "original.partial"), "x");
      },
      "rollback that is a link": (staging) => {
        const target = scratchDir("rollback-link-1988");
        cpSync(join(staging, "rollback"), join(target, "rollback"), { recursive: true });
        rmSync(join(staging, "rollback"), { recursive: true });
        symlinkSync(join(target, "rollback"), join(staging, "rollback"));
      },
      "more than one staging folder": (staging) => cpSync(staging, `${staging}2`, { recursive: true }),
    };
    // #2028 (section 4, `staging-unknown`): a staging shape with no step of its own gets F1 and the forward command in
    // place of #2021's line (action=retry); the marker below is still written first. Only the committed marker beside
    // original.partial is a shape with a step of its own (#2021's), so its refusal is today's.
    const ownStep = new Set(["a committed marker beside original.partial"]);
    it.each(Object.keys(near))("%s", (name) => {
      const folder = killedFolder();
      near[name](folder.staging);
      const before = exactTree(folder.dir);
      const result = update(folder.dir);
      expect(result.status).toBe(1);
      if (ownStep.has(name)) {
        expect(stderrOrbit(result)).toContain(refusalLine("staging-folder"));
      } else {
        const lines = stderrOrbit(result);
        const at = lines.findIndex((line) => F1(["staging-unknown"]).test(line));
        expect(at, `F1 (staging-unknown) in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
        expect(lines[at + 1], "the command, on the line after").toBe(F1_COMMAND);
        expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${FORWARD_COMMAND}`]);
        expect(terminalFailure(result.stdout) ?? "", "the outcome action (F1: retry)").toMatch(/ action=retry( |$)/u);
      }
      expectRefusedFolder(folder.dir, [folder.recordPath], "staging-folder", before, exactTree);
    });
  });

  // #2028 (case 5 widened, design call on #2028): a `committed` record beside Q's copy whose backup is gone is put
  // back (the copy removed as the take-over does), no longer refused.
  it("the backup file gone: the copy removed, the previous version put back, no backup restored, the record gone", () => {
    const folder = killedFolder();
    lockGoneStale(folder.dir);
    rmSync(folder.backup);
    const result = update(folder.dir);
    expect(stagingOf(folder.dir)).toEqual([]);
    expect(stderrOrbit(result).some((line) => line.includes("The new version was never started") && line.includes(folder.backup)), stderrOrbit(result).join("\n")).toBe(true);
    expect(envImage(folder.dir)).not.toBe(NEW_IMAGE);
    expect(result.calls).not.toMatch(/^restore\.sh/mu);
    expect(updateRecords(folder.dir)).toEqual([]);
  });

  it("resume's checks failing (the live image is not the record's to-image): the does-not-match refusal, the staging folder still there", () => {
    const folder = killedFolder();
    writeRecord(folder, { "to-image": `${NEW_IMAGE.slice(0, NEW_IMAGE.indexOf("@"))}@sha256:${"8".repeat(64)}` });
    const result = update(folder.dir);
    expect(result.status).toBe(1);
    expect(stagingOf(folder.dir)).toHaveLength(1);
  });
});

describe("a stopped copy under a `backed-up` record (#1988, Q)", () => {
  it("the first run killed inside the copy: the next run removes the folder, sets the record aside and starts afresh with a new backup", async () => {
    const dir = installed();
    await killedInCopy(dir);
    const record = updateRecords(dir);
    expect(record).toHaveLength(1);
    expect(readRecord({ recordPath: join(dir, "orbit-install-backups", record[0]) }).state).toBe("backed-up");
    expect(existsSync(join(dir, "orbit-install-backups", record[0].split("/")[0], "files"))).toBe(false);
    expect(stagingOf(dir)).toHaveLength(1);
    lockGoneStale(dir);
    const result = update(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(stderrOrbit(result).filter((line) => REMOVED_LINE.test(line))).toHaveLength(1);
    expect(stagingOf(dir)).toEqual([]);
    expect(stoppedRecords(dir)).toHaveLength(1);
    expect(backupRuns(result).filter((line) => line.trim() === "backup.sh")).toHaveLength(1);
  });

  it("a plan-only run removes nothing: exit 0 with the plan, no line sending the person to Repair, the staging folder and the record byte-for-byte", async () => {
    const dir = installed();
    await killedInCopy(dir);
    const [record] = updateRecords(dir);
    const recordPath = join(dir, "orbit-install-backups", record);
    expect(readRecord({ recordPath }).state).toBe("backed-up");
    expect(existsSync(join(dir, "orbit-install-backups", record.split("/")[0], "files"))).toBe(false);
    expect(stagingOf(dir)).toHaveLength(1);
    const staging = join(dir, stagingOf(dir)[0]);
    expect(existsSync(join(staging, "rollback", "original.partial")), "the not-finished shape").toBe(true);
    expect(existsSync(join(staging, "rollback", "original"))).toBe(false);
    lockGoneStale(dir);
    const before = exactTree(staging);
    const recordBefore = readFileSync(recordPath, "utf8");
    const result = runInstall(dir, updateEnv(), ["--plain", "--update", "--plan"]);
    expect(result.status, result.stderr).toBe(0);
    expect(planFields(result.stdout).keys.length).toBeGreaterThan(0);
    expect(`${result.stdout}\n${result.stderr}`, "never sent to Repair").not.toContain("scripts/repair.sh");
    expect(stagingOf(dir)).toHaveLength(1);
    expect(exactTree(staging)).toEqual(before);
    expect(readFileSync(recordPath, "utf8")).toBe(recordBefore);
  });
});

// Note 75063 (clarifying Q): for a first install Q's Repair sentence is withdrawn; the way out is the
// engine's existing refusal on the re-run (#383, #1212). For an installed folder with no update record
// it stands: Repair removes the unfinished copy with Q's line.
describe("a first install stopped inside the copy (#1988, Q as clarified by note 75063)", () => {
  it("the re-run gives the engine's interrupted-install refusal and changes nothing; once the person removes what it names, the install completes", async () => {
    const dir = makeTarget();
    makePreprovisionedDeployment(dir);
    const stateDir = scratchDir("state-1988-install");
    const run = await runInstallSignalled(
      dir,
      { FAKE_STATE_DIR: stateDir, ORBIT_INSTALL_TEST_STOP_IN_COPY: `2:${stateDir}/hung-copy` },
      { signal: "SIGKILL", marker: "hung-copy", args: ["--plain", "--install"] },
    );
    expect(run.signalSent).toBe(true);
    const staging = stagingOf(dir);
    expect(staging).toHaveLength(1);
    expect(existsSync(join(dir, staging[0], "rollback", "original.partial"))).toBe(true);
    expect(existsSync(join(dir, staging[0], "rollback", "original"))).toBe(false);
    expect(existsSync(join(dir, "scripts", "repair.sh")), "the stopped first install wrote no file, Repair included").toBe(false);

    const before = exactTree(dir);
    const again = runInstall(dir, { FAKE_STATE_DIR: scratchDir("state-1988-install-again") }, ["--plain", "--install"]);
    expect(again.status).not.toBe(0);
    const refusal = new RegExp(
      `A previous install attempt was interrupted and left (?:\\S+ )*${staging[0].replaceAll(".", "\\.")}(?: \\S+)* behind in this directory\\. Review its contents, then remove (?:it|them) \\(safe once you have confirmed no install is still in progress\\) and retry\\.`,
      "u",
    );
    expect(again.stdout + again.stderr).toMatch(refusal);
    expect(exactTree(dir)).toEqual(before);
    expect(stagingOf(dir)).toEqual(staging);
    expect(existsSync(join(dir, LOCK_NAME))).toBe(true);
    expect(preRestore(dir)).toEqual([]);
    // No Compose call on the deployment; the installer's read-only `docker compose version` probe is not one.
    expect(again.calls.split("\n").filter((line) => /\bcompose\b/u.test(line) && line.trim() !== "docker compose version")).toEqual([]);

    rmSync(join(dir, staging[0]), { recursive: true });
    rmSync(join(dir, LOCK_NAME));
    const fresh = runInstall(dir, { FAKE_STATE_DIR: scratchDir("state-1988-install-fresh") }, ["--plain", "--install"]);
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(stagingOf(dir)).toEqual([]);
    expect(existsSync(join(dir, "scripts", "repair.sh"))).toBe(true);
  });
});

describe("an installed folder with no update record, stopped inside the copy (#1988, Q as clarified by note 75063)", () => {
  it("Repair --execute removes the staging folder with the Repair line and changes nothing else", async () => {
    // A configuration run does not go through the engine's copy, so: an update killed there, its
    // `backed-up` record then removed, the staging folder still the engine's own (note 75063).
    const dir = installed();
    await killedInCopy(dir);
    const records = updateRecords(dir);
    expect(records).toHaveLength(1);
    rmSync(join(dir, "orbit-install-backups", records[0]));
    expect(updateRecords(dir)).toEqual([]);
    const staging = stagingOf(dir);
    expect(staging).toHaveLength(1);
    expect(existsSync(join(dir, staging[0], "rollback", "original.partial"))).toBe(true);
    expect(existsSync(join(dir, "scripts", "repair.sh"))).toBe(true);
    lockGoneStale(dir);
    const before = managedState(dir);
    const repaired = runOwner(dir, { shims: privShims(dir, { root: false }), state: RUNNING, args: ["--execute", "--safe-only"], input: "y\n" });
    expect(repaired.stderr, repaired.stdout).toMatch(REPAIR_REMOVED);
    expect(stagingOf(dir)).toEqual([]);
    expect(preRestore(dir)).toEqual([]);
    expect(managedState(dir)).toEqual(before);
  });
});

describe("a whole copy whose .env-orbit names another image than the record's to-image (#1988, Q with M b)", () => {
  it("install.sh gives the staging-unknown refusal with the forward command (#2170), not the stopped-again line", () => {
    const folder = killedFolder();
    const original = join(folder.staging, "rollback", "original");
    rmSync(join(original, "..", "original.partial"), { recursive: true, force: true });
    mkdirSync(original, { recursive: true });
    writeFileSync(join(original, ".env-orbit"), `ORBIT_IMAGE=ghcr.io/tomlawesome/orbit@sha256:${"7".repeat(64)}\n`, { mode: 0o600 });
    writeFileSync(join(original, "..", "original.whole"), "", { mode: 0o600 }); // #2010: a whole copy carries its completion sign.
    const before = exactTree(folder.dir);
    const result = update(folder.dir);
    expect(result.status).toBe(1);
    const lines = stderrOrbit(result);
    const at = lines.findIndex((line) => F1(["staging-unknown"]).test(line));
    expect(at, `F1 (staging-unknown) in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
    expect(lines[at + 1], "the command, on the line after").toBe(F1_COMMAND);
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${FORWARD_COMMAND}`]);
    expect(terminalFailure(result.stdout) ?? "", "the outcome action (F1: retry)").toMatch(/ action=retry( |$)/u);
    expect(lines.join("\n")).not.toContain("stopped again");
    expectRefusedFolder(folder.dir, [folder.recordPath], "staging-folder", before, exactTree);
  });
});

