import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";
import { baseEnvironment, installScript, makeFakeBin, repositoryRoot, runInstall, scratchDir } from "./install-test-support.mjs";
import { NEW_IMAGE, OLD_IMAGE, envImage, installed, update, updateEnv } from "./install-update-1987-fixture.mjs";
import { STAMP, addRecord, buildInterruptedTemplate, stagingFolder, stderrOrbit, stoppedFolder, writeRecord } from "./install-update-1988-fixture.mjs";

// #2023: install.sh never removes a staging folder in place. Every removal of a
// `.orbit-install-staging.<x>` folder during an update (five places) first
// renames it to `.orbit-repair-discard.<x>` (Repair's tombstone, #1876), then
// removes that name; a stop leaves the folder whole under its staging name or
// under the tombstone name with nothing at the staging name. The next update
// removes a leftover tombstone and says so. Written from the specification
// alone, before the change; expected to fail until it is built.
//
// Choices made here, where the specification gives no exact form:
// - "A stop after the rename" is a fake `rm` that, asked to remove a
//   `.orbit-repair-discard.*` name, deletes part of it (rollback/original and
//   the committed marker) and exits 1. "The rename fails" is a fake `mv` that
//   exits 1 on any `.orbit-repair-discard.*` name. Both stand before the
//   harness's own fake bin on PATH and pass every other call through.
// - Something "already at the tombstone name" is a regular file (a real folder
//   there would be a leftover tombstone, removed first by the next update).
// - The line for a leftover tombstone is matched as `removed ` + the name +
//   `which an earlier run left part removed`; for a link or file at such a
//   name only that the name appears in what the run says, and that no
//   "removed" line is said for it.
// - The source guard reads install.sh: no `rm` in the three functions that hold
//   the five places (three of them in update_settle_staging, which
//   update_take_over_record and the put-back call, #2028) names a staging
//   variable, and the script names the tombstone prefix.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

const STAGING = ".orbit-install-staging.abc123";
const TOMBSTONE = ".orbit-repair-discard.abc123";
const LEFTOVER = ".orbit-repair-discard.old111";
const TIDY = "changed or could not be tidied";
const MANAGED = [
  "docker-compose.yml", "docker-compose.mail.yml", "docker-compose.kek-rotation.yml", "docker-compose.no-document-key.yml", "docker-compose.scanner-off.yml",
  ".env-orbit.example", "config/tika-config.json", "scripts/configure.sh", "scripts/installer-ui.sh", "scripts/backup.sh", "scripts/restore.sh", "scripts/repair.sh",
  "scripts/export-recovery-bundle.sh", "scripts/import-recovery-bundle.sh", "scripts/end-maintenance.sh", "update.sh", ".env-orbit", ".orbit-secrets", ".orbit-files",
];
const escape = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const staged = (dir) => readdirSync(dir).filter((name) => name.startsWith(".orbit-install-staging.")).sort();
const tombs = (dir) => readdirSync(dir).filter((name) => name.startsWith(".orbit-repair-discard.")).sort();
const removedLine = (name) => new RegExp(`^Orbit installer: removed \\S*${escape(name)}\\S*,? which an earlier run left part removed`, "u");
const removedLines = (result, name) => stderrOrbit(result).filter((line) => removedLine(name).test(line));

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

const deployLock = readFileSync(join(repositoryRoot, "src", "lib", "deploy-lock.ts"), "utf8");
const LOCK_NAME = /export const DEPLOY_LOCK_FILE_NAME = "([^"]+)";/u.exec(deployLock)?.[1];
const STALE_SECONDS =
  (/export const DEPLOY_LOCK_STALE_MS = ([\d\s*]+);/u.exec(deployLock)?.[1] ?? "0")
    .split("*")
    .reduce((product, factor) => product * Number(factor.trim()), 1) / 1000;
const PAST_STALE_MS = (STALE_SECONDS + 60) * 1000;
/** The lock a killed engine left, gone stale as time would make it. */
function lockGoneStale(dir) {
  const lock = join(dir, LOCK_NAME);
  if (!existsSync(lock)) return; // the folder the interrupted template gives holds no lock
  expect(lstatSync(lock).isFile(), "the killed engine left its lock").toBe(true);
  expect(STALE_SECONDS).toBeGreaterThan(0);
  const when = new Date(Date.now() - PAST_STALE_MS);
  utimesSync(lock, when, when);
}

/** The update with fake commands first on PATH; each is `body`, and every other call passes through to the harness's own. */
function updateWith(dir, stubs, { args = ["--plain", "--update"], extraEnv = {} } = {}) {
  const binDir = makeFakeBin();
  const logDir = mkdtempSync(join(tmpdir(), "orbit-install-log-"));
  const stubDir = scratchDir("stubs-2023");
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(stubDir, name), `#!/usr/bin/env bash\n${body(name, binDir)}\n`);
    chmodSync(join(stubDir, name), 0o755);
  }
  const env = { ...baseEnvironment(binDir, logDir), ...updateEnv(extraEnv) };
  env.PATH = `${stubDir}:${env.PATH}`;
  const result = failOnProcessDeadline(spawnSync("bash", [installScript, ...args], { cwd: dir, encoding: "utf8", env, ...processGuard() }), { label: "updateWith" });
  return { ...result, logDir };
}
// rm that dies part way through a tombstone: takes some of its entries, then fails.
const RM_STOPS = (name, binDir) => `for a in "$@"; do case "$a" in *.orbit-repair-discard.*)
  /usr/bin/rm -rf -- "$a/rollback/original" "$a/rollback/original.partial" "$a/committed"
  echo "rm: interrupted" >&2
  exit 1;; esac; done
exec '${binDir}/${name}' "$@"`;
// mv that refuses any name of a tombstone.
const MV_REFUSES = (name, binDir) => `for a in "$@"; do case "$a" in *.orbit-repair-discard.*) echo "mv: cannot move: Input/output error" >&2; exit 1;; esac; done
exec '${binDir}/${name}' "$@"`;

// --- the five places, each reached by a folder of its own ------------------------

/** cpSync, then each copied entry given its source's mode. */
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
/** The old-layout staging folder: a copy of every managed path in rollback/original, no sign, no marker. */
function oldCopy(dir) {
  const staging = join(dir, STAGING);
  const original = join(staging, "rollback", "original");
  mkdirSync(original, { recursive: true, mode: 0o700 });
  for (const path of [staging, join(staging, "rollback"), original]) chmodSync(path, 0o700);
  for (const path of MANAGED) {
    if (!existsSync(join(dir, path))) continue;
    mkdirSync(dirname(join(original, path)), { recursive: true, mode: 0o700 });
    copyKeepingMode(join(dir, path), join(original, path));
  }
  return staging;
}
/** The shape "the copy was not finished": rollback/original.partial and nothing else. */
function unfinishedCopy(dir) {
  const staging = join(dir, STAGING);
  mkdirSync(join(staging, "rollback", "original.partial"), { recursive: true, mode: 0o700 });
  for (const path of [staging, join(staging, "rollback"), join(staging, "rollback", "original.partial")]) chmodSync(path, 0o700);
  return staging;
}
/** The installed v1.1.0 with a dead `backed-up` record and no files/. */
function backedUpFolder() {
  const dir = installed();
  mkdirSync(join(dir, "backups"), { recursive: true });
  const backup = join(dir, "backups", "orbit-20261127-101500.tar");
  writeFileSync(backup, "fake Orbit backup bundle\n", { mode: 0o600 });
  addRecord(dir, STAMP, { "from-image": OLD_IMAGE, "to-image": NEW_IMAGE, backup, state: "backed-up" });
  return dir;
}
/** The folder a killed resumed update left, its record `committed`. */
function committedFolder() {
  const folder = stoppedFolder();
  writeRecord(folder, { state: "committed" });
  lockGoneStale(folder.dir);
  return folder;
}

const PLACES = {
  "update_screen_unverified (an old-layout copy, no record)": () => {
    const dir = installed();
    oldCopy(dir);
    return dir;
  },
  "update_remove_unfinished_copy (an unfinished copy under a backed-up record)": () => {
    const dir = backedUpFolder();
    unfinishedCopy(dir);
    return dir;
  },
  "update_take_over_record, unfinished (a committed record)": () => {
    const folder = committedFolder();
    unfinishedCopy(folder.dir);
    return folder.dir;
  },
  "update_take_over_record, unverified (a committed record)": () => {
    const folder = committedFolder();
    oldCopy(folder.dir);
    return folder.dir;
  },
  "update_take_over_record, committed (a committed record, a marked folder holding nothing to restore)": () => {
    const folder = committedFolder();
    stagingFolder(folder, { marker: true, original: false });
    return folder.dir;
  },
};

describe("each place that removes a staging folder renames it to a tombstone first (#2023)", () => {
  beforeAll(buildInterruptedTemplate);

  describe.each(Object.keys(PLACES))("%s", (place) => {
    it("a finished removal leaves neither folder, and the run carries on", () => {
      const dir = PLACES[place]();
      expect(staged(dir)).toEqual([STAGING]);
      const result = update(dir);
      expect(result.status, result.stderr).toBe(0);
      expect(staged(dir)).toEqual([]);
      expect(tombs(dir)).toEqual([]);
      expect(envImage(dir)).toBe(NEW_IMAGE);
    });

    it("a removal stopped after the rename: nothing at the staging name, the tombstone there, the run refuses", () => {
      const dir = PLACES[place]();
      const result = updateWith(dir, { rm: RM_STOPS });
      expect(staged(dir), "a folder with the staging name was left").toEqual([]);
      expect(tombs(dir), "no tombstone was made").toEqual([TOMBSTONE]);
      expect(lstatSync(join(dir, TOMBSTONE)).isDirectory()).toBe(true);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(TIDY);
    });

    it("a rename that fails deletes nothing: the folder whole under its own name, the run refuses", () => {
      const dir = PLACES[place]();
      const before = exactTree(join(dir, STAGING));
      const result = updateWith(dir, { mv: MV_REFUSES });
      expect(staged(dir)).toEqual([STAGING]);
      expect(tombs(dir)).toEqual([]);
      expect(exactTree(join(dir, STAGING)), "the folder byte for byte").toEqual(before);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(TIDY);
    });

    it("something already at the tombstone name for the same suffix: nothing is deleted, the run refuses", () => {
      const dir = PLACES[place]();
      const before = exactTree(join(dir, STAGING));
      writeFileSync(join(dir, TOMBSTONE), "in the way\n");
      const result = update(dir);
      expect(staged(dir)).toEqual([STAGING]);
      expect(exactTree(join(dir, STAGING)), "the folder byte for byte").toEqual(before);
      expect(readFileSync(join(dir, TOMBSTONE), "utf8")).toBe("in the way\n");
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(TIDY);
    });
  });
});

describe("no staging-named folder is ever removed in place (#2023, source guard)", () => {
  const source = readFileSync(join(repositoryRoot, "scripts", "install.sh"), "utf8");
  const body = (name) => new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, "mu").exec(source)?.[0] ?? "";

  it.each(["update_screen_unverified", "update_remove_unfinished_copy", "update_settle_staging", "update_take_over_record"])("%s has no rm of a staging folder", (name) => {
    const text = body(name);
    expect(text.length, `${name} found in scripts/install.sh`).toBeGreaterThan(0);
    const removals = text.split("\n").filter((line) => /(^|[\s{;&|(])rm\s/u.test(line) && /"\$(\{)?(1|staging)(\})?"/u.test(line));
    expect(removals, "an rm of the staging folder by its own name").toEqual([]);
  });

  // One function removes a staging folder at all five places: the three callers
  // go through update_discard_staging, and none holds a recursive rm of its own.
  const code = (name) => body(name).split("\n").filter((line) => !/^\s*#/u.test(line));
  const RM_COMMAND = /(^|[\s{;&|(])rm\s/u;
  const RM_RECURSIVE = /(^|[\s{;&|(])rm\s+(?:-\S+\s+)*(?:-[A-Za-z]*[rR][A-Za-z]*|--recursive)(\s|$)/u;
  // Recursive rm kept in a caller for something that is not a staging folder, by variable.
  const OTHER_RECURSIVE_RM = { update_take_over_record: ['"$update_resume_keep_dir"'] };
  const CALLS = { update_screen_unverified: 1, update_remove_unfinished_copy: 1, update_settle_staging: 3 };
  const NO_OTHER_RM = [...Object.keys(CALLS), "update_take_over_record"];

  it.each(Object.keys(CALLS))("%s calls update_discard_staging", (name) => {
    const calls = code(name).filter((line) => /(^|[\s{;&|(])update_discard_staging\s/u.test(line));
    expect(calls.length, `calls of update_discard_staging in ${name}`).toBeGreaterThanOrEqual(CALLS[name]);
  });

  it.each(NO_OTHER_RM)("%s has no recursive rm besides the allowed ones", (name) => {
    expect(body(name).length, `${name} found in scripts/install.sh`).toBeGreaterThan(0);
    const allowed = OTHER_RECURSIVE_RM[name] ?? [];
    const removals = code(name).filter((line) => RM_RECURSIVE.test(line)).filter((line) => !allowed.some((variable) => line.includes(`-- ${variable}`) && !line.includes('"$1"') && !line.includes('"$staging"')));
    expect(removals, "a recursive rm that could remove a staging folder").toEqual([]);
  });

  describe("update_discard_staging", () => {
    const lines = code("update_discard_staging");
    const rms = lines.filter((line) => RM_COMMAND.test(line));
    const moves = lines.filter((line) => /(^|[\s{;&|(])mv\s/u.test(line));

    it("has one rm, naming only the tombstone, after the mv", () => {
      expect(lines.length, "update_discard_staging found in scripts/install.sh").toBeGreaterThan(0);
      expect(rms, "exactly one rm").toHaveLength(1);
      expect(rms[0]).toMatch(/\brm\s+(?:-\S+\s+)*"\$discard"\s*$/u);
      expect(rms[0]).not.toMatch(/\$(\{)?(1|staging|parent|base)\b/u);
      expect(moves, "exactly one mv").toHaveLength(1);
      expect(lines.indexOf(rms[0]), "the rm comes after the mv").toBeGreaterThan(lines.indexOf(moves[0]));
    });

    it("renames with -n and -T", () => {
      expect(moves[0]).toMatch(/\bmv\s(?:\S+\s)*?-n\s/u);
      expect(moves[0]).toMatch(/\bmv\s(?:\S+\s)*?-T\s/u);
    });
  });

  it("the script names the tombstone prefix", () => {
    expect(source).toContain(".orbit-repair-discard.");
  });
});

// --- the next update finishes a removal an earlier run left part done ----------------

/** A tombstone the way a stopped removal leaves it, and a folder outside it that a link in it points to. */
function tombstone(dir, shape, name = LEFTOVER) {
  const path = join(dir, name);
  const outside = scratchDir("tombstone-outside-2023");
  writeFileSync(join(outside, "keep.txt"), "keep\n");
  mkdirSync(path, { mode: 0o700 });
  if (shape === "whole") {
    mkdirSync(join(path, "rollback", "original", "scripts"), { recursive: true, mode: 0o700 });
    writeFileSync(join(path, "committed"), "");
    writeFileSync(join(path, "rollback", "original", "docker-compose.yml"), "services: {}\n");
    writeFileSync(join(path, "rollback", "original", "scripts", "repair.sh"), "#!/bin/sh\n");
    writeFileSync(join(path, "rollback", "original.whole"), "");
    symlinkSync(outside, join(path, "link-to-outside"));
  } else if (shape === "part removed") {
    mkdirSync(join(path, "rollback", "original.partial"), { recursive: true, mode: 0o700 });
    writeFileSync(join(path, "rollback", "stray"), "x");
  }
  return outside;
}

describe("the next update removes a leftover tombstone (#2023)", () => {
  it.each(["whole", "part removed", "empty"])("%s: removed, said once, the update carries on to finish", (shape) => {
    const dir = installed();
    const outside = tombstone(dir, shape);
    const result = update(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(removedLines(result, LEFTOVER), stderrOrbit(result).join("\n")).toHaveLength(1);
    expect(tombs(dir)).toEqual([]);
    expect(readFileSync(join(outside, "keep.txt"), "utf8"), "nothing outside was followed").toBe("keep\n");
    expect(envImage(dir)).toBe(NEW_IMAGE);
  });

  it("two tombstones: each is removed and said", () => {
    const dir = installed();
    tombstone(dir, "whole");
    tombstone(dir, "empty", ".orbit-repair-discard.old222");
    const result = update(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(removedLines(result, LEFTOVER)).toHaveLength(1);
    expect(removedLines(result, ".orbit-repair-discard.old222")).toHaveLength(1);
    expect(tombs(dir)).toEqual([]);
  });

  it.each(["whole", "part removed", "empty"])("a plan-only run leaves a %s tombstone and says nothing of it", (shape) => {
    const dir = installed();
    tombstone(dir, shape);
    const before = exactTree(dir);
    const result = runInstall(dir, updateEnv(), ["--plain", "--update", "--plan"]);
    expect(result.status, result.stderr).toBe(0);
    expect(tombs(dir)).toEqual([LEFTOVER]);
    expect(exactTree(dir)).toEqual(before);
    expect(removedLines(result, LEFTOVER)).toEqual([]);
  });

  it("a link at a tombstone name is named and left, what it points at untouched, the update carries on", () => {
    const dir = installed();
    const outside = scratchDir("tombstone-outside-link-2023");
    writeFileSync(join(outside, "keep.txt"), "keep\n");
    symlinkSync(outside, join(dir, LEFTOVER));
    const result = update(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr, "the link is named").toContain(LEFTOVER);
    expect(removedLines(result, LEFTOVER)).toEqual([]);
    expect(lstatSync(join(dir, LEFTOVER)).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep\n");
    expect(envImage(dir)).toBe(NEW_IMAGE);
  });

  it("a file at a tombstone name is named and left, the update carries on", () => {
    const dir = installed();
    writeFileSync(join(dir, LEFTOVER), "mine\n");
    const result = update(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr, "the file is named").toContain(LEFTOVER);
    expect(removedLines(result, LEFTOVER)).toEqual([]);
    expect(readFileSync(join(dir, LEFTOVER), "utf8")).toBe("mine\n");
    expect(envImage(dir)).toBe(NEW_IMAGE);
  });
});
