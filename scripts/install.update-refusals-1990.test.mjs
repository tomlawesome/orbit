import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { makeTarget, terminalFailure, treeSnapshot } from "./install-test-support.mjs";
import { FROM, NOTHING_MORE, TO, installed, lines, rollbackLineOf, update } from "./install-update-1987-fixture.mjs";
import {
  backupRuns,
  buildInterruptedTemplate,
  changesMade,
  filesOnly,
  orbitLines,
  readRecord,
  recoveryCommands,
  stoppedFolder,
  updateDetached,
  writeRecord,
} from "./install-update-1988-fixture.mjs";
import { runningAsRoot, whileUnreadable } from "./update-case6-2028-shapes.mjs";

// #1990, items 7, 8, 12 and 14 (the update): four messages that named the wrong thing. Written from the specification
// alone, before the change.
//
// Choices made here:
// - Item 7: "a recognised deployment" is a regular .env-orbit, a regular docker-compose.yml and a real .orbit-secrets/,
//   none of them a link; each is taken away in turn. "The engine's refusal and its event" is what the engine says of the
//   same folder with the database up: one sentence for an empty folder, another (its folder check's) for one that holds
//   something else. The specification gives the first for both; the engine never says it of a folder that is not empty.
// - Item 12: only the backups folder itself is tested; the update never reports a dated folder by this line (reported
//   back with the specification).
// - Item 14: the write of the `started` record is refused by the fake mv (FAKE_MV_FAIL_RECORD_STATE), so the rollback
//   that follows can still write its own.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

const EMPTY = "Update requires a recognized existing Orbit deployment.";
const UNKNOWN = "The installation directory is not empty and is not a recognizable Orbit deployment or safe pre-provisioned bootstrap. Refusing to install here.";
const DATABASE_DOWN = "Orbit's database is not running, so the update cannot take its backup. Start Orbit from this folder (or run Repair), then run the update again.";
const NOT_MEASURED =
  "Orbit couldn't measure its database and documents, so the update cannot check there is room for its backup. Nothing has changed. Run the update again; if it stops here again, keep these lines when you ask for help.";
const DOWN = { FAKE_PROBE_FAIL: "orbit-db" };
const count = (text, part) => text.split(part).length - 1;

/** Moves `name` out of the folder and puts a link to it in its place. */
function linked(dir, name) {
  const outside = join(makeTarget(), "elsewhere");
  renameSync(join(dir, name), outside);
  symlinkSync(outside, join(dir, name));
}
const NOT_DEPLOYMENTS = {
  "an empty folder": makeTarget,
  ".env-orbit a symbolic link": () => {
    const dir = installed();
    linked(dir, ".env-orbit");
    return dir;
  },
  "no docker-compose.yml": () => {
    const dir = installed();
    rmSync(join(dir, "docker-compose.yml"));
    return dir;
  },
  "docker-compose.yml a symbolic link": () => {
    const dir = installed();
    linked(dir, "docker-compose.yml");
    return dir;
  },
  "no .orbit-secrets/": () => {
    const dir = installed();
    rmSync(join(dir, ".orbit-secrets"), { recursive: true });
    return dir;
  },
};

describe("install.sh --update, the database down, in a folder that is not a deployment (#1990)", () => {
  it.each(Object.keys(NOT_DEPLOYMENTS))("%s: the engine's refusal, not the database's; nothing created", (label) => {
    const dir = NOT_DEPLOYMENTS[label]();
    const before = treeSnapshot(dir);
    const result = update(dir, DOWN);
    const said = result.stdout + result.stderr;
    expect(result.status, said).toBe(1);
    expect(said).not.toContain("database is not running");
    expect(count(said, label === "an empty folder" ? EMPTY : UNKNOWN), said).toBe(1);
    expect(terminalFailure(result.stdout)).toMatch(/^phase=host component=host state=failed reason=docker-host action=retry( |$)/u);
    expect(changesMade(result)).toEqual([]);
    expect(treeSnapshot(dir), "nothing created or changed").toEqual(before);
  });

  it("a deployment: still the database's refusal, before any engine run (control)", () => {
    const dir = installed();
    const before = treeSnapshot(dir);
    const result = update(dir, DOWN);
    expect(result.status).toBe(1);
    expect(orbitLines(result.stderr)).toContain(`Orbit installer: ${DATABASE_DOWN}`);
    expect(terminalFailure(result.stdout)).toMatch(/ reason=backup-failure action=retry( |$)/u);
    expect(result.engineRuns).toEqual([]);
    expect(treeSnapshot(dir)).toEqual(before);
  });
});

describe("install.sh --update, the database ready, the measuring prints nothing (#1990)", () => {
  beforeAll(buildInterruptedTemplate);

  const expectNotMeasured = (result) => {
    expect(result.status, result.stderr).toBe(1);
    expect(orbitLines(result.stderr).filter((line) => line === `Orbit installer: ${NOT_MEASURED}`), result.stderr).toHaveLength(1);
    expect(result.stderr).not.toContain("not running");
    expect(terminalFailure(result.stdout)).toMatch(/ reason=backup-space action=retry( |$)/u);
    expect(changesMade(result)).toEqual([]);
    expect(backupRuns(result)).toEqual([]);
  };

  it("a first run: the sizes were not measured, never that the database is not running; no backup folder", () => {
    const dir = installed();
    const before = treeSnapshot(dir);
    expectNotMeasured(update(dir, { FAKE_MEASURE_STDOUT: "" }));
    expect(existsSync(join(dir, "backups")), "no backup folder").toBe(false);
    expect(treeSnapshot(dir)).toEqual(before);
  });

  it("a resumed run: the same words", () => {
    const folder = stoppedFolder();
    // The run takes the record over (its process is written in it), so the record is compared by what it says.
    const view = () => Object.fromEntries(Object.entries(filesOnly(folder.dir)).filter(([path]) => !path.endsWith("/update-record")));
    const before = view();
    const { state, backup } = readRecord(folder);
    expectNotMeasured(updateDetached(folder.dir, { FAKE_MEASURE_STDOUT: "" }));
    expect(view(), "every other file byte for byte").toEqual(before);
    expect(readRecord(folder), "still to be carried on").toMatchObject({ state, backup });
  });
});

describe("install.sh --update, orbit-install-backups/ cannot be listed (#1990)", () => {
  it.skipIf(runningAsRoot).each([["a real run", []], ["a plan-only run", ["--plan"]]])("%s: named as a folder, with a folder's remedy; nothing touched", (_label, args) => {
    const dir = installed();
    const root = join(dir, "orbit-install-backups");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    writeFileSync(join(root, "note.txt"), "the person's own note\n", { mode: 0o600 });
    chmodSync(root, 0o755);
    const before = filesOnly(dir);
    const result = whileUnreadable(root, () => updateDetached(dir, {}, args));
    expect(result.status, result.stderr).toBe(1);
    const lines = orbitLines(result.stderr).filter((line) => line.includes("orbit-install-backups"));
    expect(lines, result.stderr).toHaveLength(1);
    expect(lines[0]).toMatch(/its backups folder, \S*orbit-install-backups\S*, cannot be listed by this account/u);
    expect(lines[0]).toContain("make that folder readable and searchable by the account that runs the update");
    expect(lines[0]).not.toContain("that file");
    expect(lines[0]).not.toContain("its record");
    expect(terminalFailure(result.stdout)).toMatch(/ action=retry( |$)/u);
    expect(recoveryCommands(result.stdout)).toEqual([]);
    expect(changesMade(result)).toEqual([]);
    expect(filesOnly(dir)).toEqual(before);
  });
});

describe("install.sh --update, the record cannot be written before the services are started (#1990)", () => {
  const MESSAGE = "The update's record could not be written before Orbit's services were started, so the services were not changed";

  it("the sentence once, never `nothing was undone`; the rollback's own lines say what happened", () => {
    const result = update(installed(), { FAKE_MV_FAIL_RECORD_STATE: "started" });
    expect(result.status, result.stderr).toBe(1);
    expect(rollbackLineOf(result.stdout), "a rollback followed").toMatch(/^update rollback result=complete /u);
    expect(count(result.stderr, `${MESSAGE}.`), result.stderr).toBe(1);
    expect(result.stderr).not.toContain("nothing was undone");
    expect(orbitLines(result.stderr).slice(-3)).toEqual([
      `Orbit installer: the update to ${TO} failed: ${MESSAGE}.`,
      `Orbit installer: the previous version, ${FROM}, is running again with your settings and data as they were before the update.`,
      NOTHING_MORE,
    ]);
  });
});

// #1990 L3: the record of committed files cannot be written. The stop says that nothing was undone only when no
// rollback follows; after a rollback (a resumed update is rolled back from the commit on) it does not.
describe("install.sh --update, the record of the committed files cannot be written (#1990 L3)", () => {
  const COMMITTED = "The update's files were committed, but its record could not be written, so Orbit's services were not changed";

  it("a first run, no rollback follows: the stop says nothing was undone, and to run the update again", () => {
    const result = update(installed(), { FAKE_MV_FAIL_RECORD_STATE: "committed" });
    expect(result.status, result.stderr).toBe(1);
    expect(count(result.stderr, `${COMMITTED}; nothing was undone. Run the update again.`), result.stderr).toBe(1);
    expect(lines(result.stdout).filter((line) => line.startsWith("update rollback ")), "no rollback ran").toEqual([]);
  });

  describe("a resumed run", () => {
    beforeAll(buildInterruptedTemplate);

    it("a rollback follows, so the stop does not say that nothing was undone", () => {
      const folder = stoppedFolder();
      writeRecord(folder, { state: "backed-up" });
      // The resume's own claim writes `committed` first (let through); the write after the engine's commit fails.
      const result = update(folder.dir, { FAKE_MV_FAIL_RECORD_STATE: "committed", FAKE_MV_FAIL_RECORD_SKIP: "1" });
      expect(result.status, result.stderr).toBe(1);
      expect(lines(result.stdout).filter((line) => line.startsWith("update rollback ")), result.stderr + result.stdout).toHaveLength(1);
      expect(count(result.stderr, `${COMMITTED}.`), result.stderr).toBe(1);
      expect(result.stderr).not.toContain("nothing was undone");
    });
  });
});
