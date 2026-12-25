import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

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
