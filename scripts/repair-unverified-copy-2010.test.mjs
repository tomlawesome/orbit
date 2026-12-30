import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { runOwner } from "./repair-owner-fixtures.mjs";
import { privShims } from "./repair-priv-shims.mjs";
import { FIXTURE_IMAGE, makeFixture, repoDir, runRepair, scratchDir, stderrLines } from "./repair-test-harness.mjs";
import { DEPLOYMENT_ASSETS, buildManagedPaths } from "../src/lib/deployment-assets.ts";
import { InstallTransaction } from "../src/lib/install-transaction.ts";

// #1990 L9: the engine's undo stopped part way. `refuse(to)`: a rename onto that path fails. `killAfter`: once that
// path is renamed into place the run is dead, so every later write throws and the folder stays as it was.
const undo = vi.hoisted(() => ({ refuse: "", killAfter: "", dead: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal();
  const alive = (name) => (...args) => {
    if (undo.dead) throw new Error(`killed before ${name}`);
    return actual[name](...args);
  };
  const names = ["rmSync", "rmdirSync", "unlinkSync", "mkdirSync", "copyFileSync", "cpSync", "writeFileSync", "writeSync", "chmodSync", "fchmodSync", "linkSync", "symlinkSync"];
  return {
    ...actual,
    ...Object.fromEntries(names.map((name) => [name, alive(name)])),
    renameSync: (from, to) => {
      if (to === undo.refuse) throw Object.assign(new Error("EIO: rename"), { code: "EIO" });
      alive("renameSync")(from, to);
      if (to === undo.killAfter) undo.dead = true;
    },
  };
});

// #2010 (Repair side): a staging folder whose copy of the previous files has no
// completion sign (rollback/original.whole) was left by an older release and is
// never restored from. P (every file the copy holds matches the folder): the
// folder is removed with the P line. U (anything else): the action fails with
// the two U lines and nothing changes. Written from the decision note on #2010
// alone, before the change; expected to fail until it is built.
//
// Old-layout folders are hand-built in exactly the layout the v0.3.9 engine
// leaves when it is stopped inside its copy (src/lib/install-transaction.ts at
// v0.3.9, prepareRollbackArea): the staging folder, rollback/ and
// rollback/original each a real folder, mode 700, every parent folder made in
// the copy mode 700, each copied path with its own mode and bytes; no
// original.partial, no committed marker, no sign. That engine is TypeScript run
// inside the image, so the harness cannot fetch and run it.
//
// Choices made here, where the note gives no exact form:
// - <folder> in a line is the staging folder's name; it is matched as any
//   non-blank text ending in that name (a path or a quote around it allowed).
// - "Confirmed" is ORBIT_REPAIR_PROMPTS=machine with "y" (runOwner); "no
//   terminal" is a plain run with no confirmation channel at all (runRepair);
//   "a terminal" is ORBIT_REPAIR_TTY_INPUT=1 with "y".
// - A held engine lock is a lock file written now (not stale). Its line is not
//   checked (the note: "a held lock fails the action with nothing changed").
// - "A held folder part-filled" is checked as the copy's .orbit-secrets holding
//   one secret whole, one cut short and the rest missing, as a copy stopped
//   inside that folder leaves it. A part-filled folder holding only whole
//   files whose bytes all match is P (decided on #2010: "What the folder has
//   and the copy lacks is ignored" governs; the Tests line means a part-filled
//   folder with a file that differs) and is not tested here.
// - The v0.3.9 control fetches v0.3.9's scripts/repair.sh, configure.sh and
//   installer-ui.sh with `git show v0.3.9:<path>` from this checkout. A
//   checkout without the v0.3.9 tag (the fast CI jobs fetch no tags) skips it
//   with a reason naming the tag; where the tag is present it runs.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2 });

const RUNNING = { db: "running", app: "running" };
const STAGING = ".orbit-install-staging.abc123";
const NEW_IMAGE = `ghcr.io/tomlawesome/orbit@sha256:${"c".repeat(64)}`;
const STAMP = "20261127T101500Z";
const LOCK = ".orbit-engine.lock";
const MANAGED_PATHS = [
  "docker-compose.yml", "docker-compose.mail.yml", "docker-compose.kek-rotation.yml", "docker-compose.no-document-key.yml", "docker-compose.scanner-off.yml",
  ".env-orbit.example", "config/tika-config.json", "scripts/configure.sh", "scripts/installer-ui.sh", "scripts/backup.sh", "scripts/restore.sh", "scripts/repair.sh",
  "scripts/export-recovery-bundle.sh", "scripts/import-recovery-bundle.sh", "scripts/end-maintenance.sh", "update.sh", ".env-orbit", ".orbit-secrets", ".orbit-files",
];

const escape = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const F = `\\S*${escape(STAGING)}'?`;
const line = (text) => new RegExp(`^${text}$`, "mu");
// Repair's confirmation prompt ends without a newline, so on a terminal run the line after it starts on the
// prompt's line: there a line is matched whole, at a line start or right after the prompt, and counted.
const PROMPT = "Orbit repair: \\d+ safe action\\(s\\) proposed above\\. Proceed\\? \\[y/N\\] ";
const afterPrompt = (re) => new RegExp(`(?:^|${PROMPT})${re.source.slice(1)}`, "gmu");
const printedOnce = (output, re) => expect(output.match(afterPrompt(re)) ?? [], output).toHaveLength(1);
const PLAN_NOTICE = line(
  `Orbit repair: ${F} holds a copy of the previous files that is not marked as whole \\(an older release never marked one, and a run stopped just before the mark leaves one unmarked\\)\\. Repair does not restore from it: with --execute it removes the folder if every file in that copy matches the one in this folder, and otherwise changes nothing\\.`,
);
const P_LINE = line(
  `Orbit repair: removed ${F}; no install is running and every file in its copy matches the one in this folder, so there was nothing to restore\\. The copy is not marked as whole \\(an older release never marked one, and a run stopped just before the mark leaves one unmarked\\), so no file missing from the copy was touched\\.`,
);
// #1990 (D/A-F1): a run of this release killed just before the mark is written leaves the same copy, so the refusal
// gives both causes. How the folder's name joins the sentence is the builder's.
const U_FIRST = line(
  `Orbit repair: refusing restore-transaction; (?!.*was left by an older release)${F}.*Its copy of the previous files is not marked as whole \\(an older release never marked one, and a run stopped just before the mark leaves one unmarked\\), so the copy may be incomplete\\. Nothing was restored and nothing was changed\\.`,
);
const U_SECOND = line(
  `Orbit repair: if Orbit is working, or you only want to update, move ${F} out of this folder and run the update again\\. To get a file back as it was, copy it by hand from ${F}/rollback/original\\. Keep the folder until Orbit is working\\.`,
);
const UNWRITABLE = "repair can't check whether an install is running: the engine lock at";
const SECRETS_QUESTION = /would restore the live \S+ from an install-staging snapshot|this is never automatic/u;
const OLD_REMOVED = "restoring from it would change nothing (every saved file matches the live one)";
const DONE = "execute action=restore-transaction resolves=staging-evidence-present result=done";
const FAILED = "execute action=restore-transaction resolves=staging-evidence-present result=failed";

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
/** The folder outside the staging folder. */
const outsideStaging = (dir) => Object.fromEntries(Object.entries(exactTree(dir)).filter(([name]) => !name.startsWith(STAGING)));
const preRestore = (dir) => readdirSync(dir).filter((name) => name.includes(".pre-restore"));
const discards = (dir) => readdirSync(dir).filter((name) => name.startsWith(".orbit-repair-discard."));
const planned = (result) => result.stdout.split("\n").filter((entry) => entry.startsWith("plan action="));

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

/**
 * The old-layout staging folder (v0.3.9's engine stopped inside its copy): every managed path the folder has is
 * copied into rollback/original, except those in `lacking`; then `shape(original)` changes the copy.
 */
function oldCopy(targetDir, { lacking = [], shape = () => {}, sign = false } = {}) {
  const staging = join(targetDir, STAGING);
  const rollback = join(staging, "rollback");
  const original = join(rollback, "original");
  mkdirSync(original, { recursive: true, mode: 0o700 });
  for (const dir of [staging, rollback, original]) chmodSync(dir, 0o700);
  for (const path of MANAGED_PATHS) {
    if (lacking.includes(path) || !existsSync(join(targetDir, path))) continue;
    mkdirSync(dirname(join(original, path)), { recursive: true, mode: 0o700 });
    copyKeepingMode(join(targetDir, path), join(original, path));
  }
  shape(original);
  if (sign) writeFileSync(join(rollback, "original.whole"), "", { mode: 0o600 });
  return { staging, original };
}

const appendTo = (path, text) => writeFileSync(path, readFileSync(path, "utf8") + text);
const cutShort = (path) => writeFileSync(path, readFileSync(path).subarray(0, Math.floor(readFileSync(path).length / 2)));

/** The shapes of the note's Tests section. `p`: every file the copy holds matches the folder. */
const SHAPES = {
  "the body's folder: the copy lacks .orbit-secrets, the rest matches": { p: true, lacking: [".orbit-secrets"] },
  "a copy holding nothing": { p: true, lacking: MANAGED_PATHS },
  "a copy holding every path, all matching": { p: true },
  "the copy lacks .orbit-secrets and one held path differs": {
    p: false,
    lacking: [".orbit-secrets"],
    shape: (original) => appendTo(join(original, "docker-compose.yml"), "# the previous file\n"),
  },
  "a held folder part-filled (one secret whole, one cut short, the rest missing)": {
    p: false,
    shape: (original) => {
      const secrets = join(original, ".orbit-secrets");
      for (const name of readdirSync(secrets)) if (!["session-secret", "postgres-password"].includes(name)) rmSync(join(secrets, name));
      cutShort(join(secrets, "postgres-password"));
    },
  },
  "a held file cut short (.env-orbit)": { p: false, shape: (original) => cutShort(join(original, ".env-orbit")) },
  "a copy holding every path, one differing": { p: false, shape: (original) => appendTo(join(original, "docker-compose.yml"), "# the previous file\n") },
};
const P_SHAPES = Object.keys(SHAPES).filter((name) => SHAPES[name].p);
const U_SHAPES = Object.keys(SHAPES).filter((name) => !SHAPES[name].p);
function shaped(name) {
  const targetDir = makeFixture();
  const { lacking, shape } = SHAPES[name];
  oldCopy(targetDir, { lacking, shape });
  return targetDir;
}
const confirmed = (targetDir, extra = {}) => runOwner(targetDir, { shims: privShims(targetDir, { root: false }), state: RUNNING, args: ["--execute", "--safe-only"], input: "y\n", ...extra });

function expectP(targetDir, result, before, { prompted = false } = {}) {
  if (prompted) printedOnce(result.stderr, P_LINE);
  else expect(result.stderr, result.stdout).toMatch(P_LINE);
  expect(result.stdout).toContain(DONE);
  expect(existsSync(join(targetDir, STAGING)), "the staging folder is removed").toBe(false);
  expect(discards(targetDir)).toEqual([]);
  expect(preRestore(targetDir)).toEqual([]);
  expect(outsideStaging(targetDir), "every managed path byte for byte, no recovery copy").toEqual(before);
  expect(result.stderr).not.toMatch(SECRETS_QUESTION);
}
function expectU(targetDir, result, before, { prompted = false } = {}) {
  if (prompted) {
    printedOnce(result.stderr, U_FIRST);
    printedOnce(result.stderr, U_SECOND);
  } else {
    expect(result.stderr, result.stdout).toMatch(U_FIRST);
    expect(result.stderr).toMatch(U_SECOND);
  }
  expect(result.stdout).toContain(FAILED);
  expect(exactTree(targetDir), "the staging folder and the deployment byte for byte").toEqual(before);
  expect(preRestore(targetDir)).toEqual([]);
  expect(result.stderr).not.toMatch(P_LINE);
  expect(result.stderr).not.toMatch(SECRETS_QUESTION);
}

describe("repair.sh --execute on an unverified copy, confirmed (#2010)", () => {
  it("the body's check: the live .orbit-secrets and every other managed path stay byte for byte, no .pre-restore, the staging folder removed, the P line", () => {
    const targetDir = shaped(P_SHAPES[0]);
    const secretsBefore = exactTree(join(targetDir, ".orbit-secrets"));
    const before = outsideStaging(targetDir);
    const result = confirmed(targetDir);
    expect(existsSync(join(targetDir, ".orbit-secrets")), "the live .orbit-secrets is in place").toBe(true);
    expect(exactTree(join(targetDir, ".orbit-secrets"))).toEqual(secretsBefore);
    expect(readdirSync(targetDir).filter((name) => name.startsWith(".orbit-secrets.pre-restore"))).toEqual([]);
    expectP(targetDir, result, before);
  });

  it.each(P_SHAPES.slice(1))("P, %s: the staging folder removed and nothing else, the P line", (name) => {
    const targetDir = shaped(name);
    const before = outsideStaging(targetDir);
    const result = confirmed(targetDir);
    expectP(targetDir, result, before);
    expect(result.stderr).not.toContain(OLD_REMOVED);
  });

  it.each(U_SHAPES)("U, %s: the action fails, the two lines, the staging folder and the deployment byte for byte", (name) => {
    const targetDir = shaped(name);
    const before = exactTree(targetDir);
    const result = confirmed(targetDir);
    expectU(targetDir, result, before);
  });
});

describe("repair.sh --plan on an unverified copy (#2010)", () => {
  it.each(Object.keys(SHAPES))("%s: today's plan line, then the older-release line on stderr; nothing changed", (name) => {
    const targetDir = shaped(name);
    const before = exactTree(targetDir);
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(planned(result).filter((entry) => entry.startsWith("plan action=restore-transaction resolves=staging-evidence-present")), result.stdout).toHaveLength(1);
    expect(result.stderr).toMatch(PLAN_NOTICE);
    expect(exactTree(targetDir)).toEqual(before);
  });
});

describe("repair.sh --execute --safe-only on an unverified copy, with no terminal and with one (#2010)", () => {
  const runs = {
    "no terminal, no confirmation channel": (targetDir) => runRepair(targetDir, ["--execute", "--safe-only"], RUNNING),
    "a terminal, confirmed": (targetDir) => runRepair(targetDir, ["--execute", "--safe-only"], { ...RUNNING, input: "y\n", env: { ORBIT_REPAIR_TTY_INPUT: "1" } }),
  };
  for (const [how, run] of Object.entries(runs)) {
    const prompted = how === "a terminal, confirmed";
    it(`${how}, the body's folder: P, the secrets question never printed`, () => {
      const targetDir = shaped(P_SHAPES[0]);
      const before = outsideStaging(targetDir);
      expectP(targetDir, run(targetDir), before, { prompted });
    });
    it(`${how}, one held path differing: U, the secrets question never printed`, () => {
      const targetDir = shaped("a copy holding every path, one differing");
      const before = exactTree(targetDir);
      expectU(targetDir, run(targetDir), before, { prompted });
    });
  }
});

describe("repair.sh --execute on an unverified copy while an engine may be running (#2010)", () => {
  const held = (targetDir) => writeFileSync(join(targetDir, LOCK), "4242:00000000-0000-4000-8000-000000000000\n", { mode: 0o600 });
  const unopenable = (targetDir) => {
    const path = join(targetDir, LOCK);
    writeFileSync(path, "", { mode: 0o400 });
    chmodSync(path, 0o400);
    const when = new Date("2020-01-01T00:00:00Z");
    utimesSync(path, when, when);
  };
  it.each([P_SHAPES[0], "a copy holding every path, one differing"])("a held lock, %s: the action fails, nothing changed", (name) => {
    const targetDir = shaped(name);
    held(targetDir);
    const before = exactTree(targetDir);
    const result = confirmed(targetDir);
    expect(result.stdout, result.stderr).toContain(FAILED);
    expect(exactTree(targetDir)).toEqual(before);
    expect(result.stderr).not.toMatch(P_LINE);
  });
  it.each([P_SHAPES[0], "a copy holding every path, one differing"])("a lock that cannot be opened, %s: the existing refusal, nothing changed", (name) => {
    const targetDir = shaped(name);
    unopenable(targetDir);
    const before = exactTree(targetDir);
    const result = confirmed(targetDir);
    expect(result.stderr, result.stdout).toContain(UNWRITABLE);
    expect(result.stdout).toContain(FAILED);
    expect(exactTree(targetDir)).toEqual(before);
    expect(result.stderr).not.toMatch(P_LINE);
  });
});

// --- beside an update record that raises update-unfinished (M b needs the sign) ---

function plant(targetDir, state) {
  const folder = join(targetDir, "orbit-install-backups", STAMP);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const backup = join(targetDir, "backups", "orbit-20261127-101500.tar");
  mkdirSync(join(targetDir, "backups"), { recursive: true });
  writeFileSync(backup, "fake Orbit backup bundle\n", { mode: 0o600 });
  const record = { "from-image": FIXTURE_IMAGE, "to-image": NEW_IMAGE, backup, state };
  writeFileSync(join(folder, "update-record"), `${Object.entries(record).map(([key, value]) => `${key}=${value}`).join("\n")}\n`, { mode: 0o600 });
}
/** M b's folder: a whole copy whose .env-orbit names the record's to-image, the live files as the first run committed them. */
function namingToImage(state, { sign }) {
  const targetDir = makeFixture();
  plant(targetDir, state);
  oldCopy(targetDir, {
    sign,
    shape: (original) => {
      writeFileSync(join(original, ".env-orbit"), readFileSync(join(targetDir, ".env-orbit"), "utf8").replace(/^ORBIT_IMAGE=.*$/mu, `ORBIT_IMAGE=${NEW_IMAGE}`), { mode: 0o600 });
      appendTo(join(original, "docker-compose.yml"), "# first run's copy\n");
    },
  });
  return targetDir;
}

describe("an unverified copy naming the record's to-image beside a dead `committed` or `started` record (#2010, M b needs the sign)", () => {
  it.each(["committed", "started"])("`%s`, no sign: --plan puts every action at manual, restore-transaction included, with the general guidance", (state) => {
    const targetDir = namingToImage(state, { sign: false });
    const before = exactTree(targetDir);
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(planned(result).length).toBeGreaterThan(0);
    expect(planned(result).filter((entry) => !entry.startsWith("plan action=manual")), result.stdout).toEqual([]);
    const text = stderrLines(result).join("\n");
    expect(text).toContain("did not finish");
    expect(text).toContain("Run the update again from this folder");
    expect(text).not.toContain("was stopped while it was writing its files");
    expect(exactTree(targetDir)).toEqual(before);
  });

  it.each(["committed", "started"])("`%s`, no sign: --execute changes nothing", (state) => {
    const targetDir = namingToImage(state, { sign: false });
    const before = exactTree(targetDir);
    const result = confirmed(targetDir);
    expect(exactTree(targetDir)).toEqual(before);
    expect(result.stdout).not.toMatch(/^execute action=(?!manual)/mu);
  });

  it("`committed`, with the sign: M b as built, restore-transaction planned (control)", () => {
    const targetDir = namingToImage("committed", { sign: true });
    const result = runRepair(targetDir, ["--plan"], RUNNING);
    expect(planned(result).some((entry) => entry.startsWith("plan action=restore-transaction")), result.stdout).toBe(true);
    expect(stderrLines(result).join("\n")).toContain("was stopped while it was writing its files");
  });
});

describe("a signed whole copy (#2010: everything as built)", () => {
  it("a signed copy lacking a live path: the path is taken away, as today", () => {
    const targetDir = makeFixture();
    oldCopy(targetDir, { lacking: [".env-orbit.example"], sign: true, shape: (original) => appendTo(join(original, "docker-compose.yml"), "# the previous file\n") });
    const result = confirmed(targetDir);
    expect(result.stdout, result.stderr).toContain(DONE);
    expect(existsSync(join(targetDir, ".env-orbit.example")), "recorded absent, so taken away").toBe(false);
    expect(readFileSync(join(targetDir, "docker-compose.yml"), "utf8")).toMatch(/# the previous file\n$/u);
    expect(existsSync(join(targetDir, STAGING))).toBe(false);
  });
});

describe("the real v0.3.9 Repair on the body's folder (control: the fixture is the issue's shape)", () => {
  const SCRIPTS = ["scripts/repair.sh", "scripts/configure.sh", "scripts/installer-ui.sh"];
  const readable = SCRIPTS.every((path) => spawnSync("git", ["-C", repoDir, "cat-file", "-e", `v0.3.9:${path}`]).status === 0);
  const show = (path) => {
    const result = spawnSync("git", ["-C", repoDir, "show", `v0.3.9:${path}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (result.status !== 0) throw new Error(`v0.3.9:${path} could not be read from this checkout: ${result.stderr}`);
    return result.stdout;
  };
  it("v0.3.9's Repair moves the live .orbit-secrets aside", ({ skip }) => {
    skip(!readable, "the v0.3.9 tag is missing from this checkout, so v0.3.9's scripts cannot be read (fetch tags to run this control)");
    const targetDir = shaped(P_SHAPES[0]);
    for (const path of ["scripts/repair.sh", "scripts/configure.sh", "scripts/installer-ui.sh"]) {
      writeFileSync(join(targetDir, path), show(path));
      chmodSync(join(targetDir, path), 0o755);
    }
    // The copy holds the scripts as they were: the folder's own (v0.3.9's) files.
    for (const path of ["scripts/repair.sh", "scripts/configure.sh", "scripts/installer-ui.sh"]) cpSync(join(targetDir, path), join(targetDir, STAGING, "rollback", "original", path), { preserveTimestamps: true });
    const secretsBefore = exactTree(join(targetDir, ".orbit-secrets"));
    const result = confirmed(targetDir);
    const aside = readdirSync(targetDir).filter((name) => name.startsWith(".orbit-secrets.pre-restore."));
    expect(aside, `${result.stdout}\n${result.stderr}`).toHaveLength(1);
    expect(exactTree(join(targetDir, aside[0]))).toEqual(secretsBefore);
    expect(existsSync(join(targetDir, ".orbit-secrets"))).toBe(false);
  });
});

// #2010: when `stat -c %a` gives no mode for a held file, that file does not count as matching, in both
// comparison functions. The functions are sourced out of repair.sh and run in a fixture folder where a stub
// `stat`, first on PATH, fails with no output for `-c %a` on both sides and passes every other call through.
describe("a held file whose mode cannot be read is not a match (#2010)", () => {
  const REPAIR = join(repoDir, "scripts", "repair.sh");
  const FUNCTIONS = ["restore_transaction_originals_match_live", "restore_transaction_copy_matches_live"];
  const unreadableMode = (name) => {
    const targetDir = makeFixture();
    const stubDir = scratchDir(`stat-stub-${name}-`); // removed with the other scratch folders
    writeFileSync(join(stubDir, "stat"), '#!/bin/bash\nfor arg in "$@"; do [[ "$arg" == "%a" ]] && exit 1; done\nexec /usr/bin/stat "$@"\n', { mode: 0o755 });
    mkdirSync(join(targetDir, STAGING, "rollback", "original"), { recursive: true });
    // One held file, byte for byte and mode for mode the same as the live one.
    writeFileSync(join(targetDir, "update.sh"), "#!/bin/sh\necho live\n", { mode: 0o644 });
    chmodSync(join(targetDir, "update.sh"), 0o644); // the mode above is cut by the umask; set it exactly, as the copy's is
    mkdirSync(dirname(join(targetDir, STAGING, "rollback", "original", "update.sh")), { recursive: true });
    cpSync(join(targetDir, "update.sh"), join(targetDir, STAGING, "rollback", "original", "update.sh"));
    chmodSync(join(targetDir, STAGING, "rollback", "original", "update.sh"), 0o644);
    return { targetDir, stubDir };
  };
  const call = (name, withStub) => {
    const { targetDir, stubDir } = unreadableMode(name);
    const script = [
      "set -u",
      `eval "$(awk '/^${name}\\(\\) \\{/{p=1} p{print} p&&/^\\}/{exit}' "$REPAIR")"`,
      'restore_transaction_paths=(update.sh)',
      `${name} "${STAGING}" 2>/dev/null`,
    ].join("\n");
    const env = { ...process.env, REPAIR, PATH: withStub ? `${stubDir}:${process.env.PATH}` : process.env.PATH };
    return spawnSync("bash", ["-c", script], { cwd: targetDir, env, encoding: "utf8" });
  };

  it("restore_transaction_originals_match_live: no mode on either side is a mismatch", () => {
    expect(call(FUNCTIONS[0], false).status, "control: with a working stat the identical pair matches").toBe(0);
    const result = call(FUNCTIONS[0], true);
    expect(result.status, `an unverified pair was treated as matching\n${result.stderr}`).not.toBe(0);
  });

  it("restore_transaction_copy_matches_live: no mode on either side is a mismatch", () => {
    expect(call(FUNCTIONS[1], false).status, "control: with a working stat the identical pair matches").toBe(0);
    const result = call(FUNCTIONS[1], true);
    expect(result.status, `an unverified pair was treated as matching\n${result.stderr}`).not.toBe(0);
  });
});

// #1990 L9: Repair over the folder the real engine's half-finished undo leaves. Before the change the undo moved each
// file out of the signed copy, so Repair read a file already put back as made by the run and took it away.
describe("repair.sh: restore-transaction after the engine's undo stopped part way (#1990 L9)", () => {
  it.each([
    ["killed once .env-orbit was back", { killAfter: ".env-orbit" }],
    [".orbit-secrets could not be put back", { refuse: ".orbit-secrets" }],
  ])("%s: every file is back with its contents, and none is left only as a .pre-restore. copy", (_label, stop) => {
    const targetDir = makeFixture();
    const paths = buildManagedPaths(DEPLOYMENT_ASSETS);
    const isManaged = ([name]) => paths.some(({ path }) => name === path || name.startsWith(`${path}/`));
    const managedTree = () => Object.fromEntries(Object.entries(exactTree(targetDir)).filter(isManaged));
    const before = managedTree();
    const run = InstallTransaction.begin(targetDir, paths);
    for (const path of [".env-orbit", "docker-compose.yml", "docker-compose.mail.yml"]) {
      run.writeStagedFile(path, existsSync(join(targetDir, path)) ? `${readFileSync(join(targetDir, path), "utf8")}# the new release\n` : "services: {}\n");
      run.commitMove(path, "file");
    }
    writeFileSync(join(targetDir, ".orbit-secrets", "session-secret"), `${"b".repeat(64)}\n`);
    for (const [when, path] of Object.entries(stop)) undo[when] = join(targetDir, path);
    try {
      run.dispose();
    } catch {
      // a killed run says nothing; the folder it leaves is what counts
    } finally {
      Object.assign(undo, { refuse: "", killAfter: "", dead: false });
    }
    expect(existsSync(run.stagingDir), "the staging folder the undo leaves").toBe(true);
    if (existsSync(join(targetDir, LOCK))) utimesSync(join(targetDir, LOCK), new Date(0), new Date(0)); // a killed run's lock, long since stale
    const result = runRepair(targetDir, ["--execute", "--safe-only"], { ...RUNNING, input: "y\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } });
    const after = managedTree();
    expect(Object.keys({ ...before, ...after }).filter((name) => after[name] !== before[name]), `missing, extra or changed:\n${result.stderr}`).toEqual([]);
    expect(preRestore(targetDir).filter((name) => !existsSync(join(targetDir, name.replace(/\.pre-restore\..*$/u, ""))))).toEqual([]);
    expect(result.stdout, result.stderr).toContain(DONE);
  });
});
