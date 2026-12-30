import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { realTool } from "./repair-priv-shims.mjs";
import { composeUpCalls, makeFixture, runRepair, scratchDir, stderrLines } from "./repair-test-harness.mjs";

// #1990, items 2 to 4 (Repair): three refusals that said nothing, said "done", or named the wrong thing.
// Written from the specification alone, before the change.
//
// Choices made here:
// - "The engine lock is held or fresh" is a lock file written now.
// - A backups folder that cannot be listed is checked with mode 000. The dated-folder half of item 4 is not tested:
//   Repair never reports a dated folder as unreadable by that line (reported back with the specification).

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2 });

const RUNNING = { db: "running", app: "running" };
const EXECUTE = ["--execute", "--safe-only"];
const STAGING = ".orbit-install-staging.abc123";
const FAILED = "execute action=restore-transaction resolves=staging-evidence-present result=failed";
const BUSY =
  "Orbit repair: refusing restore-transaction; the engine lock .orbit-engine.lock is held or was written less than 10 minutes ago, so an install or update may be running. Wait for it to finish, then run Repair again. Nothing was changed.";

/** Every entry under `dir` with its type, mode and bytes. */
function exactTree(dir, relative = "") {
  const out = {};
  for (const name of readdirSync(join(dir, relative)).sort()) {
    const path = join(relative, name);
    const stats = lstatSync(join(dir, path));
    const mode = (stats.mode & 0o777).toString(8);
    if (stats.isDirectory()) Object.assign(out, { [`${path}/`]: mode }, exactTree(dir, path));
    else out[path] = `${mode}:${readFileSync(join(dir, path)).toString("base64")}`;
  }
  return out;
}

const COPIES = {
  "an unfinished copy": "original.partial",
  "a copy with no completion sign": "original",
};
function folderWith(copy) {
  const targetDir = makeFixture();
  for (const path of [STAGING, join(STAGING, "rollback"), join(STAGING, "rollback", COPIES[copy])]) mkdirSync(join(targetDir, path), { mode: 0o700 });
  writeFileSync(join(targetDir, STAGING, "rollback", COPIES[copy], "docker-compose.yml"), "services: {}\n", { mode: 0o644 });
  return targetDir;
}

describe("repair.sh: restore-transaction while the engine lock is busy says so (#1990)", () => {
  it.each(Object.keys(COPIES))("%s: the refusal once on stderr, the result failed, the folder byte for byte", (copy) => {
    const targetDir = folderWith(copy);
    writeFileSync(join(targetDir, ".orbit-engine.lock"), "4242:00000000-0000-4000-8000-000000000000\n", { mode: 0o600 });
    const before = exactTree(targetDir);
    const result = runRepair(targetDir, EXECUTE, RUNNING);
    expect(result.stdout, result.stderr).toContain(FAILED);
    expect(exactTree(targetDir)).toEqual(before);
    expect(stderrLines(result).filter((line) => line === BUSY), result.stderr).toHaveLength(1);
  });

  it.each(Object.keys(COPIES))("%s, no lock: the refusal is not printed (control)", (copy) => {
    const result = runRepair(folderWith(copy), EXECUTE, RUNNING);
    expect(result.stderr).not.toContain("is held or was written less than 10 minutes ago");
    expect(result.stdout).toContain("execute action=restore-transaction resolves=staging-evidence-present result=");
  });
});

// For two or more the specification gives "containers are"; "resume it" or "resume them" may follow.
const PAUSED = (names) =>
  new RegExp(`^Orbit repair: start-services refused, nothing was changed: the ${names} paused; resume ${names.endsWith(" are") ? "(it|them)" : "it"} with docker unpause, then re-run repair\\.$`, "u");
const START = (result) => `execute action=start-services resolves=services-not-running result=${result}`;
/** No container started, stopped or resumed. */
const touched = (result) => result.argv.filter((line) => /^(start|stop|restart|unpause|kill|rm)\b/u.test(line) || /^compose .* (up|start|stop|restart|unpause|down|rm|kill)( |$)/u.test(line));

describe("repair.sh: start-services does not call a paused container started (#1990)", () => {
  it.each([
    ["the app paused, the database running", { db: "running", app: "paused" }, "orbit-app container is"],
    ["the app paused, the database stopped", { db: "stopped", app: "paused" }, "orbit-app container is"],
    ["both paused", { db: "paused", app: "paused" }, "orbit-db orbit-app containers are"],
  ])("%s: refused, naming it, and nothing is started", (_label, state, names) => {
    const result = runRepair(makeFixture(), EXECUTE, state);
    expect(result.stdout, result.stderr).toContain("resolves=services-not-running");
    expect(touched(result)).toEqual([]);
    expect(result.stdout, result.stderr).toContain(START("failed"));
    expect(stderrLines(result).filter((line) => PAUSED(names).test(line)), result.stderr).toHaveLength(1);
    expect([result.stateOf("orbit-db"), result.stateOf("orbit-app")]).toEqual([state.db, state.app]);
  });

  it("a paused container of a service Orbit does not need: the stopped ones still start, and it is left alone (control)", () => {
    const result = runRepair(makeFixture(), EXECUTE, {
      db: "stopped",
      app: "stopped",
      stateFiles: { "config-services": "orbit-db\norbit-app\norbit-scanner\n", "orbit-scanner": "paused" },
    });
    expect(result.stdout, result.stderr).toContain(START("done"));
    expect(composeUpCalls(result)).toHaveLength(1);
    expect(result.stateOf("orbit-scanner")).toBe("paused");
  });
});

describe("repair.sh: a backups folder that cannot be listed is called a folder (#1990)", () => {
  it.skipIf(process.getuid?.() === 0)("orbit-install-backups/ at mode 000: named as the backups folder, with a folder's remedy", () => {
    const targetDir = makeFixture();
    const backups = join(targetDir, "orbit-install-backups");
    mkdirSync(join(backups, "20261127T101500Z"), { recursive: true, mode: 0o700 });
    const mode = statSync(backups).mode & 0o777;
    chmodSync(backups, 0o000);
    try {
      const result = runRepair(targetDir, ["--plan"], RUNNING);
      expect(result.stdout, result.stderr).toContain("plan action=manual resolves=update-unfinished");
      const lines = stderrLines(result).filter((line) => line.includes("cannot be") && line.endsWith("(resolves=update-unfinished)"));
      expect(lines, result.stderr).toHaveLength(1);
      expect(lines[0]).toMatch(/its backups folder, \S*orbit-install-backups\S*, cannot be listed by this account/u);
      expect(lines[0]).toContain("make that folder readable and searchable by the account that runs the update");
      expect(lines[0]).not.toContain("that file");
      expect(lines[0]).not.toContain("its record, ");
    } finally {
      chmodSync(backups, mode);
    }
  });
});

// #1990 L2: the "Wait" line is said only when it is true. A lock that is a link, a folder or a file this account
// cannot read does not clear by waiting; the refusal says which, says waiting does not help and what to check.
// Meaning is checked with loose patterns: the wording is the builder's.
const LOCK = ".orbit-engine.lock";
const WAIT = /Wait for it to finish/u;
const holders = [];
afterEach(() => {
  while (holders.length > 0) holders.pop().kill("SIGKILL");
});
const refusalLines = (result) => stderrLines(result).filter((line) => line.includes("refusing restore-transaction"));
/** Every line that tells the operator to delete the lock must say to check first that no install or update runs. */
function expectNoBlindDelete(result) {
  for (const line of stderrLines(result).filter((entry) => /\b(delete|remove|rm)\b/iu.test(entry) && entry.includes(LOCK))) {
    expect(line, "a delete is advised only after checking nothing runs").toMatch(/(no|neither|nothing)[^.]{0,60}(install|update)[^.]{0,60}(runs?|running|is|are)|(install|update)[^.]{0,40}(is|are) not running|(make sure|check|confirm|verify|ensure)[^.]{0,60}(install|update)/iu);
  }
}
const SAYS_WAITING_DOES_NOT_HELP = /wait\w*[^.\n]{0,50}\b(not|never|won't|doesn't|cannot|can't|no use|no help)\b|\b(not|never)\b[^.\n]{0,60}\b(by|from|with|after) waiting|will not (clear|go away)|does not clear/iu;

const LOCKS = [
  ["a link", /link|symbolic|symlink/iu, (targetDir) => {
    writeFileSync(join(targetDir, "lock-target"), "4242:00000000-0000-4000-8000-000000000000\n", { mode: 0o600 });
    symlinkSync(join(targetDir, "lock-target"), join(targetDir, LOCK));
  }],
  ["a folder", /folder|director/iu, (targetDir) => mkdirSync(join(targetDir, LOCK), { mode: 0o700 })],
  ["a file this account cannot read", /read|permission|readable/iu, (targetDir) => writeFileSync(join(targetDir, LOCK), "4242:00000000-0000-4000-8000-000000000000\n", { mode: 0o000 })],
];

describe("repair.sh: restore-transaction and an engine lock that waiting cannot clear (#1990 L2)", () => {
  it.each(LOCKS)("%s: the refusal names that, says waiting does not help, never says Wait, changes nothing", (label, kind, plant) => {
    if (label.includes("cannot read") && process.getuid?.() === 0) return;
    const targetDir = folderWith("an unfinished copy");
    plant(targetDir);
    const snapshot = () => {
      if (label.includes("cannot read")) chmodSync(join(targetDir, LOCK), 0o600);
      const tree = exactTree(targetDir);
      if (label.includes("cannot read")) chmodSync(join(targetDir, LOCK), 0o000);
      return tree;
    };
    const before = snapshot();
    const result = runRepair(targetDir, EXECUTE, RUNNING);
    expect(result.stdout, result.stderr).toContain(FAILED);
    const lines = refusalLines(result);
    expect(lines, result.stderr).toHaveLength(1);
    expect(lines[0]).toContain("Nothing was changed.");
    expect(lines[0]).toContain(LOCK);
    expect(lines[0], "the kind of problem is named").toMatch(kind);
    if (label.includes("cannot read")) expect(lines[0], "L6: the remedy asks for read and write").toMatch(/readable and writable/u);
    expect(result.stderr, "no Wait").not.toMatch(WAIT);
    expect(lines[0], "waiting is said not to help").toMatch(SAYS_WAITING_DOES_NOT_HELP);
    expect(lines[0], "what the operator checks").toMatch(/check|make sure|look at|inspect|confirm/iu);
    expectNoBlindDelete(result);
    expect(snapshot()).toEqual(before);
    if (label.includes("cannot read")) chmodSync(join(targetDir, LOCK), 0o600);
  });

  it("a lock that is a link, with the other copy (no completion sign): the same", () => {
    const targetDir = folderWith("a copy with no completion sign");
    writeFileSync(join(targetDir, "lock-target"), "x\n", { mode: 0o600 });
    symlinkSync(join(targetDir, "lock-target"), join(targetDir, LOCK));
    const result = runRepair(targetDir, EXECUTE, RUNNING);
    expect(result.stdout, result.stderr).toContain(FAILED);
    expect(result.stderr).not.toMatch(WAIT);
    expect(refusalLines(result).join("\n")).toMatch(/link|symbolic|symlink/iu);
  });

  it("a lock held by flock, though old: still the Wait line (it is true)", async () => {
    const targetDir = folderWith("an unfinished copy");
    const lock = join(targetDir, LOCK);
    writeFileSync(lock, "4242:00000000-0000-4000-8000-000000000000\n", { mode: 0o600 });
    const old = new Date(Date.now() - 3600_000);
    utimesSync(lock, old, old);
    const holder = spawn("flock", ["--no-fork", lock, "sh", "-c", "echo held; exec sleep infinity"], { stdio: ["ignore", "pipe", "ignore"] });
    holders.push(holder);
    // The holder says so once it has the lock.
    await new Promise((resolve) => holder.stdout.once("data", resolve));
    expect(spawnSync("flock", ["-n", lock, "true"], { stdio: "ignore" }).status, "the lock is held").not.toBe(0);
    const result = runRepair(targetDir, EXECUTE, RUNNING);
    expect(stderrLines(result).filter((line) => line === BUSY), result.stderr).toHaveLength(1);
  });
});

// #1990 L5: a signed copy that is not committed is no longer restored while the engine lock is not idle. The
// answer y is given on the machine channel, as an operator confirms.
const ANSWER_Y = { ...RUNNING, input: "y\n", env: { ORBIT_REPAIR_PROMPTS: "machine" } };
const DONE = "execute action=restore-transaction resolves=staging-evidence-present result=done";
/** A signed copy (rollback/original.whole) whose saved file differs from the live one, so a restore would change it. */
function signedCopy({ committed = false } = {}) {
  const targetDir = folderWith("a copy with no completion sign");
  writeFileSync(join(targetDir, STAGING, "rollback", "original.whole"), "", { mode: 0o600 });
  if (committed) writeFileSync(join(targetDir, STAGING, "committed"), "");
  return targetDir;
}
const oldLock = (targetDir) => {
  const old = new Date(Date.now() - 3600_000);
  utimesSync(join(targetDir, LOCK), old, old);
};
const FRESH_LOCK = (targetDir) => writeFileSync(join(targetDir, LOCK), "4242:00000000-0000-4000-8000-000000000000\n", { mode: 0o600 });

describe("repair.sh: a signed, uncommitted copy is not restored while the engine lock is not idle (#1990 L5)", () => {
  const unreadable = (label) => label.includes("cannot read");
  const snapshotOf = (targetDir, label) => {
    if (unreadable(label)) chmodSync(join(targetDir, LOCK), 0o600);
    const tree = exactTree(targetDir);
    if (unreadable(label)) chmodSync(join(targetDir, LOCK), 0o000);
    return tree;
  };
  it.each([["a fresh lock a running install holds", /held or was written less than 10 minutes ago/u, FRESH_LOCK], ...LOCKS])(
    "%s: refused in the existing words, every live file, the staging folder and the lock as before",
    (label, kind, plant) => {
      if (unreadable(label) && process.getuid?.() === 0) return;
      const targetDir = signedCopy();
      plant(targetDir);
      const before = snapshotOf(targetDir, label);
      const result = runRepair(targetDir, EXECUTE, ANSWER_Y);
      try {
        expect(result.stdout, result.stderr).toContain(FAILED);
        expect(result.stdout).not.toContain(DONE);
        const lines = refusalLines(result);
        expect(lines, result.stderr).toHaveLength(1);
        expect(lines[0]).toContain("Nothing was changed.");
        expect(lines[0]).toMatch(kind);
        if (label.startsWith("a fresh lock")) expect(lines[0]).toBe(BUSY);
        expect(snapshotOf(targetDir, label)).toEqual(before);
      } finally {
        if (unreadable(label)) chmodSync(join(targetDir, LOCK), 0o600);
      }
    },
  );

  it("a lock more than ten minutes old that a running process holds: refused with the busy words, nothing changed", async () => {
    const targetDir = signedCopy();
    FRESH_LOCK(targetDir);
    oldLock(targetDir);
    const lock = join(targetDir, LOCK);
    const holder = spawn("flock", ["--no-fork", lock, "sh", "-c", "echo held; exec sleep infinity"], { stdio: ["ignore", "pipe", "ignore"] });
    holders.push(holder);
    await new Promise((resolve) => holder.stdout.once("data", resolve));
    const before = exactTree(targetDir);
    const result = runRepair(targetDir, EXECUTE, ANSWER_Y);
    expect(result.stdout, result.stderr).toContain(FAILED);
    expect(stderrLines(result).filter((line) => line === BUSY), result.stderr).toHaveLength(1);
    expect(exactTree(targetDir)).toEqual(before);
  });

  it("no lock: restored as before (control)", () => {
    const targetDir = signedCopy();
    const result = runRepair(targetDir, EXECUTE, ANSWER_Y);
    expect(result.stdout, result.stderr).toContain(DONE);
    expect(result.stderr).not.toContain("is held or was written less than 10 minutes ago");
  });

  it("a lock over ten minutes old with nothing holding it: restored as before (control)", () => {
    const targetDir = signedCopy();
    FRESH_LOCK(targetDir);
    oldLock(targetDir);
    const result = runRepair(targetDir, EXECUTE, ANSWER_Y);
    expect(result.stdout, result.stderr).toContain(DONE);
    expect(result.stderr).not.toContain("is held or was written less than 10 minutes ago");
  });

  it("a committed copy with a fresh lock: the committed refusal as before, not the lock's (control)", () => {
    const targetDir = signedCopy({ committed: true });
    FRESH_LOCK(targetDir);
    const before = exactTree(targetDir);
    const result = runRepair(targetDir, EXECUTE, ANSWER_Y);
    expect(result.stdout, result.stderr).toContain(FAILED);
    expect(result.stderr).toContain("is marked committed by a completed install");
    expect(result.stderr).not.toContain("is held or was written less than 10 minutes ago");
    expect(exactTree(targetDir)).toEqual(before);
  });
});

// #1990 L10 and L11: the engine lock Repair takes while it moves files. A stand-in on PATH acts at a known step of the
// real script: `ln` is what puts the lock at its name, after the first check of the copy and before the second; `cp`
// from rollback/original is a file being put back.
const TAKING = '[[ "$1" == -T && "$*" == *" .orbit-engine.lock" ]]';
const PUTTING_BACK = '[[ "$*" == *"/rollback/original/"* ]]';
const FOREIGN = "4242:00000000-0000-4000-8000-000000000000";
/** The run with `tool` standing in: when `test` holds it does `act` first, in the deployment folder, then its own work. */
function runWith(targetDir, tool, test, act) {
  const bin = scratchDir("orbit-1990-bin-");
  const log = join(bin, "seen.log");
  writeFileSync(join(bin, tool), `#!/usr/bin/env bash\nif ${test}; then\n  echo "$PPID $(cat .orbit-engine.lock 2>&1)" >> '${log}'\n  ${act}\nfi\nexec '${realTool(tool)}' "$@"\n`, { mode: 0o755 });
  const result = runRepair(targetDir, EXECUTE, { ...ANSWER_Y, env: { ...ANSWER_Y.env, PATH: `${bin}:${process.env.PATH}` } });
  /** At each such step: the process that ran it and the lock at that moment. */
  const seen = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
  return { ...result, seen };
}
const refusal = (why) => `Orbit repair: refusing restore-transaction; ${why}`;
const COULD_NOT_BE_TAKEN = refusal("the engine lock .orbit-engine.lock could not be taken, so an install or update may be running. Wait for it to finish, then run Repair again. Nothing was changed.");
const COULD_NOT_BE_MADE = refusal("the engine lock .orbit-engine.lock could not be made: the disk may be full or read-only, or may not support hard links. Nothing was changed.");
const CHANGED = refusal(`${STAGING} changed while Repair was checking it. Nothing was changed. Run Repair again to see it.`);

describe("repair.sh: an engine lock that could not be made is not called taken (#1990 L10)", () => {
  it.each([
    ["the hard link fails", "ln", TAKING],
    ["the lock's own file cannot be written", "dd", '[[ "$*" == *".orbit-engine.lock."* ]]'],
  ])("%s and no lock stands: the exact sentence, the result failed, nothing changed", (_label, tool, test) => {
    const targetDir = signedCopy();
    const before = exactTree(targetDir);
    const result = runWith(targetDir, tool, test, "exit 1");
    expect(result.seen, "the stand-in was reached").toHaveLength(1);
    expect(refusalLines(result), result.stderr).toEqual([COULD_NOT_BE_MADE]);
    expect(result.stdout).toContain(FAILED);
    expect(exactTree(targetDir)).toEqual(before);
  });
});

/** A signed copy of every file of the folder, two of them older than the live ones. */
function wholeCopy() {
  const targetDir = signedCopy();
  const original = join(targetDir, STAGING, "rollback", "original");
  for (const path of [".env-orbit.example", ".env-orbit", ".orbit-secrets", "scripts"]) cpSync(join(targetDir, path), join(original, path), { recursive: true });
  chmodSync(join(original, ".orbit-secrets"), 0o700);
  writeFileSync(join(original, ".env-orbit"), `${readFileSync(join(targetDir, ".env-orbit"), "utf8")}OLD_EXTRA=1\n`);
  return targetDir;
}
/** The folder without the staging folder and the dated copies a restore keeps. */
const liveFiles = (targetDir) => Object.fromEntries(Object.entries(exactTree(targetDir)).filter(([name]) => !name.startsWith(STAGING) && !name.includes(".pre-restore.")));
/** Every step seen while files moved had the lock at its name, holding the line of the very process that moved them. */
function expectOwnLock(seen, steps) {
  expect(seen).toHaveLength(steps);
  for (const line of seen) expect(line).toMatch(/^(\d+) \1:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
}
const COPIES_PUT_BACK = 5;

describe("repair.sh: the engine lock is held while files move, and only Repair's own is removed (#1990 L11)", () => {
  it("a good restore: at every file put back the lock holds Repair's own line, and it is gone at the end", () => {
    const targetDir = wholeCopy();
    const result = runWith(targetDir, "cp", PUTTING_BACK, ":");
    expect(result.stdout, result.stderr).toContain(DONE);
    expect(readFileSync(join(targetDir, ".env-orbit"), "utf8")).toContain("OLD_EXTRA=1");
    expect(existsSync(join(targetDir, LOCK)), "the lock after the restore").toBe(false);
    expectOwnLock(result.seen, result.seen.length);
    expect(result.seen.length).toBeGreaterThanOrEqual(COPIES_PUT_BACK);
  });

  it("a restore that fails part way: the live files are as before and the lock is gone", () => {
    const targetDir = wholeCopy();
    const before = liveFiles(targetDir);
    const result = runWith(targetDir, "cp", '[[ "$*" == *"/rollback/original/.env-orbit "* ]]', "exit 1");
    expect(result.stdout, result.stderr).toContain(FAILED);
    expect(liveFiles(targetDir), "the live files, and no lock").toEqual(before);
    expectOwnLock(result.seen, 1);
  });

  it("SIGTERM while a file is put back: the run ends by that signal and the lock is gone", () => {
    const targetDir = wholeCopy();
    const result = runWith(targetDir, "cp", '[[ "$*" == *"/rollback/original/.env-orbit "* ]]', 'kill -TERM "$PPID"');
    expect(result.signal, `status ${result.status}: ${result.stderr}`).toBe("SIGTERM");
    expect(existsSync(join(targetDir, LOCK)), "the lock after the signal").toBe(false);
    expectOwnLock(result.seen, 1);
  });

  it("the lock's line became another run's while files moved: that lock is not removed", () => {
    const targetDir = wholeCopy();
    const result = runWith(targetDir, "cp", '[[ "$*" == *"/rollback/original/.env-orbit "* ]]', `echo ${FOREIGN} > .orbit-engine.lock`);
    expect(result.stdout, result.stderr).toContain(DONE);
    expect(readFileSync(join(targetDir, LOCK), "utf8")).toBe(`${FOREIGN}\n`);
    expectOwnLock(result.seen, 1);
  });

  it.each([
    ["became committed", `: > ${STAGING}/committed`, (targetDir) => writeFileSync(join(targetDir, STAGING, "committed"), "")],
    ["lost its sign", `rm -f ${STAGING}/rollback/original.whole`, (targetDir) => rmSync(join(targetDir, STAGING, "rollback", "original.whole"))],
  ])("a copy that %s between the first check and the lock: refused as changed, nothing touched, no lock left", (_label, act, same) => {
    const targetDir = wholeCopy();
    const result = runWith(targetDir, "ln", TAKING, act);
    const after = exactTree(targetDir);
    expect(refusalLines(result), result.stderr).toEqual([CHANGED]);
    expect(result.stdout).toContain(FAILED);
    const untouched = wholeCopy();
    same(untouched);
    expect(after).toEqual(exactTree(untouched));
  });

  it("another run takes the lock in that gap: refused as not taken (a lock stands), nothing touched, its lock kept", () => {
    const targetDir = wholeCopy();
    const before = exactTree(targetDir);
    const result = runWith(targetDir, "ln", TAKING, `(umask 077; echo ${FOREIGN} > .orbit-engine.lock)`);
    expect(refusalLines(result), result.stderr).toEqual([COULD_NOT_BE_TAKEN]);
    expect(result.stdout).toContain(FAILED);
    expect(readFileSync(join(targetDir, LOCK), "utf8")).toBe(`${FOREIGN}\n`);
    rmSync(join(targetDir, LOCK));
    expect(exactTree(targetDir)).toEqual(before);
  });

  it("a dangling link lands at the lock's name in that gap: refused as a link, nothing touched, no file made through it", () => {
    const targetDir = wholeCopy();
    const before = exactTree(targetDir);
    const result = runWith(targetDir, "ln", TAKING, `'${realTool("ln")}' -s nowhere .orbit-engine.lock`);
    expect(refusalLines(result), result.stderr).toHaveLength(1);
    expect(refusalLines(result)[0]).toMatch(/is a symbolic link.*Nothing was changed\.$/u);
    expect(result.stdout).toContain(FAILED);
    expect(lstatSync(join(targetDir, LOCK)).isSymbolicLink()).toBe(true);
    rmSync(join(targetDir, LOCK));
    expect(exactTree(targetDir)).toEqual(before);
  });
});
