import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { installed } from "./install-update-1987-fixture.mjs";
import { deadPid, liveProcess, updateDetached } from "./install-update-1988-fixture.mjs";

// #1990, item 10: a dated folder holding the capture a killed run left (.held-out.<pid>) is an old undo copy like any
// other once that run is gone. Written from the specification alone, before the change.
//
// Choices made here:
// - "Qualifies" is seen from outside: with ORBIT_REMOVE_OLD_UNDO_COPIES=yes the folder is removed whole; one that does
//   not qualify stays, with everything in it, and is listed as not removed.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 2 });

const STAMP = "20250102T030405Z";

/** An installed folder with one dated folder: an old .env-orbit copy and what `leave(folder)` puts beside it. */
function withDatedFolder(leave) {
  const dir = installed();
  const folder = join(dir, "orbit-install-backups", STAMP);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, ".env-orbit"), "APP_URL=https://orbit.example.test\n", { mode: 0o600 });
  leave(folder);
  const when = new Date(Date.UTC(2025, 0, 2, 3, 4, 5));
  utimesSync(folder, when, when);
  return { dir, folder };
}
const removing = (dir) => updateDetached(dir, { ORBIT_REMOVE_OLD_UNDO_COPIES: "yes" });
const linesNaming = (result) => result.stderr.split("\n").filter((line) => line.includes(`orbit-install-backups/${STAMP}`));

function expectKept(result, folder, entry) {
  expect(result.status, result.stderr).toBe(0);
  expect(linesNaming(result).some((line) => /not removed/iu.test(line)), result.stderr).toBe(true);
  expect(existsSync(join(folder, ".env-orbit")), "the folder is left alone").toBe(true);
  expect(existsSync(join(folder, entry))).toBe(true);
}

describe("install.sh --update: old undo copies beside a killed run's .held-out.<pid> (#1990)", () => {
  it("no process has that id: the folder qualifies and is removed whole", () => {
    const pid = deadPid();
    const { dir, folder } = withDatedFolder((path) => writeFileSync(join(path, `.held-out.${pid}`), "captured\n", { mode: 0o600 }));
    const result = removing(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(linesNaming(result).filter((line) => /not removed/iu.test(line))).toEqual([]);
    expect(existsSync(folder), result.stderr).toBe(false);
  });

  it("a process with that id is running: it does not qualify", () => {
    const { pid } = liveProcess();
    const { dir, folder } = withDatedFolder((path) => writeFileSync(join(path, `.held-out.${pid}`), "captured\n", { mode: 0o600 }));
    expectKept(removing(dir), folder, `.held-out.${pid}`);
  });

  it.each([
    ["a link", (path) => symlinkSync("../../.env-orbit", path)],
    ["a folder", (path) => mkdirSync(path, { mode: 0o700 })],
  ])("%s by that name: it does not qualify", (_label, make) => {
    const name = `.held-out.${deadPid()}`;
    const { dir, folder } = withDatedFolder((path) => make(join(path, name)));
    expectKept(removing(dir), folder, name);
  });

  it("a name that does not end in a process id: it does not qualify", () => {
    const { dir, folder } = withDatedFolder((path) => writeFileSync(join(path, ".held-out.notes"), "a note\n", { mode: 0o600 }));
    expectKept(removing(dir), folder, ".held-out.notes");
  });
});
