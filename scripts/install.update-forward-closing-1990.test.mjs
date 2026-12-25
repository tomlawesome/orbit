import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { F4, F4_MACHINE, REPRESENTATIVE, buildTemplates, callLines, forward, isStackStop, listAll, said } from "./update-forward-2028-fixture.mjs";

// #1990, items 9 and 11 (the forward run): a sign left behind by the set-aside step, and closing words that said Orbit
// was stopped when the run never got as far as stopping it. Written from the specification alone, before the change.
//
// Choices made here:
// - "Stop not reached" is the run whose first record cannot be written (FAKE_MV_FAIL_RECORD_STEP=stop).
// - "Stop tried and failed", and the failures before the run's set-aside folder is made, are the stop, guard and
//   set-aside rows of install.update-forward-2028-steps.test.mjs (expectF4).

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 4, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

beforeAll(buildTemplates);

const SIGNS = ["files", "resume-files", "update-added", "update-added.list", "update-refused", "update-record"];

describe("install.sh --update, a forward run's set-aside step takes resume-files too (#1990)", () => {
  it("resume-files/ is in the dated folder's set-aside/ with the others, and no sign stands in the dated folder", () => {
    const { dir } = REPRESENTATIVE.build();
    const list = listAll(join(dir, "orbit-install-backups")).find((path) => /^[^/]+\/update-added\.list$/u.test(path));
    expect(list, "the folder holds update-added.list").toBeDefined();
    const dated = join(dir, "orbit-install-backups", dirname(list));
    mkdirSync(join(dated, "resume-files"), { recursive: true, mode: 0o700 });
    writeFileSync(join(dated, "resume-files", "docker-compose.yml"), "services: {}\n", { mode: 0o600 });
    const result = forward(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(dated, "set-aside", "update-added.list")), "the others were set aside").toBe(true);
    expect(readdirSync(dated).filter((name) => SIGNS.includes(name)), "no sign stands").toEqual([]);
    expect(readFileSync(join(dated, "set-aside", "resume-files", "docker-compose.yml"), "utf8")).toBe("services: {}\n");
  });
});

describe("install.sh --update, a forward run that fails before it stops Orbit (#1990)", () => {
  it("its first record cannot be written: Orbit was not stopped, nothing was moved, no folder named", () => {
    const { dir } = REPRESENTATIVE.build();
    const result = forward(dir, { FAKE_MV_FAIL_RECORD_STEP: "stop" });
    expect(result.status, result.stderr).toBe(1);
    expect(callLines(result).filter(isStackStop), "no stop ran").toEqual([]);
    const lines = said(result);
    const [first, , third] = F4();
    const at = lines.findIndex((line) => first.test(line));
    expect(at, lines.join("\n")).toBeGreaterThanOrEqual(0);
    expect(lines[at + 1]).toBe("Orbit installer: Orbit was not stopped. Nothing was deleted or moved.");
    expect(lines[at + 2]).toMatch(third);
    expect(result.stderr).not.toContain("should stay stopped");
    expect(result.stdout.split("\n").filter((line) => line.startsWith("update forward "))).toEqual([expect.stringMatching(F4_MACHINE("stop"))]);
  });
});
