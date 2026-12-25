import { spawn, spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { composeUpCalls, makeFixture, runRepair, stderrLines } from "./repair-test-harness.mjs";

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

describe("repair.sh: restore-transaction and an engine lock that waiting cannot clear (#1990 L2)", () => {
  const LOCKS = [
    ["a link", /link|symbolic|symlink/iu, (targetDir) => {
      writeFileSync(join(targetDir, "lock-target"), "4242:00000000-0000-4000-8000-000000000000\n", { mode: 0o600 });
      symlinkSync(join(targetDir, "lock-target"), join(targetDir, LOCK));
    }],
    ["a folder", /folder|director/iu, (targetDir) => mkdirSync(join(targetDir, LOCK), { mode: 0o700 })],
    ["a file this account cannot read", /read|permission|readable/iu, (targetDir) => writeFileSync(join(targetDir, LOCK), "4242:00000000-0000-4000-8000-000000000000\n", { mode: 0o000 })],
  ];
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
