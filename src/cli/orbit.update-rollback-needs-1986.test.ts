import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../../scripts/process-budget.mjs";

// The engine's reading of the room figures in its environment (#1986, note on
// #1573 "Build specification: two trailing fields on the plan line", section 2
// and test 9). Written from that note alone, before the change; expected to
// fail until it is built.
//
// install.sh hands the engine three figures that travel together: all three or
// none. ORBIT_INSTALL_BACKUP_NEEDS, ORBIT_INSTALL_BACKUP_FREE and the new
// ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS. Any one missing, or not a plain decimal
// byte count, is refused "the way a missing needs or free is today": the
// process exits 1, saying so on stderr before reading anything else.
//
// Shape copied from the process tests of `orbit update --measure`
// (src/cli/orbit.update-measure-1986.test.ts): the command is run as a process
// under tsx with ORBIT_ENGINE_CONTEXT=container. There is no existing engine
// test of "must both be byte counts" (it is only asserted absent in
// scripts/install.update-room-1986.test.mjs), so this is a new file and not an
// addition to one.
//
// Choices made here:
// - The message's words are the build's; what is asserted of a refusal is the
//   exit status (1), that stderr names ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS, and
//   that the run stopped before its next check (ORBIT_IMAGE), as it does today
//   for needs and free.
// - The control (all three valid, or none) goes past the room check and stops
//   at the next one, ORBIT_IMAGE not being set, which is cheap and needs no
//   deployment or Docker.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const cli = fileURLToPath(new URL("./orbit.ts", import.meta.url));
const tsx = join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");

const sandboxes: string[] = [];
afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) rmSync(sandbox, { recursive: true, force: true });
});

const NEEDS = "ORBIT_INSTALL_BACKUP_NEEDS";
const FREE = "ORBIT_INSTALL_BACKUP_FREE";
const ROLLBACK = "ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS";
const NEXT_CHECK = "ORBIT_IMAGE must be the immutable digest reference";

type Figures = Partial<Record<typeof NEEDS | typeof FREE | typeof ROLLBACK, string>>;
const valid: Figures = { [NEEDS]: "314572800", [FREE]: "419430400", [ROLLBACK]: "629145600" };

function run(figures: Figures, args: string[] = ["--plan"]) {
  const root = mkdtempSync(join(tmpdir(), "orbit-cli-rollback-needs-"));
  sandboxes.push(root);
  const environment: NodeJS.ProcessEnv = { ...process.env, ORBIT_ENGINE_CONTEXT: "container" };
  for (const name of [NEEDS, FREE, ROLLBACK, "ORBIT_IMAGE", "ORBIT_INSTALL_BACKUP_DIR"]) delete environment[name];
  Object.assign(environment, figures);
  const result = failOnProcessDeadline(
    spawnSync("node", [tsx, cli, "update", "--dir", root, ...args], { encoding: "utf8", env: environment, ...processGuard() }),
    { label: "orbit update (room figures)" },
  );
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr, written: readdirSync(root) };
}

function expectRefused(figures: Figures) {
  const result = run(figures);
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain(ROLLBACK);
  expect(result.stderr, "refused before the next check").not.toContain(NEXT_CHECK);
  expect(result.stdout).toBe("");
  expect(result.written, "nothing written").toEqual([]);
}

describe("the engine reads the three room figures together (#1986)", () => {
  it("none of the three: no room figures, no refusal for them (the run goes on to its next check)", () => {
    const result = run({});
    expect(result.stderr).not.toContain(ROLLBACK);
    expect(result.stderr).toContain(NEXT_CHECK);
  });

  it("all three, each a plain decimal byte count: accepted (the run goes on to its next check)", () => {
    const result = run(valid);
    expect(result.stderr).not.toContain("byte counts");
    expect(result.stderr).not.toContain(ROLLBACK);
    expect(result.stderr).toContain(NEXT_CHECK);
  });

  it("all three, as zero: accepted", () => {
    const result = run({ [NEEDS]: "0", [FREE]: "0", [ROLLBACK]: "0" });
    expect(result.stderr).not.toContain(ROLLBACK);
    expect(result.stderr).toContain(NEXT_CHECK);
  });

  it("all three, at 18 digits: accepted", () => {
    const result = run({ [NEEDS]: "999999999999999999", [FREE]: "999999999999999999", [ROLLBACK]: "999999999999999999" });
    expect(result.stderr).not.toContain(ROLLBACK);
    expect(result.stderr).toContain(NEXT_CHECK);
  });

  describe("two of the three is refused", () => {
    it.each([
      ["needs and free, without the rollback figure", { [NEEDS]: valid[NEEDS], [FREE]: valid[FREE] }],
      ["needs and the rollback figure, without free", { [NEEDS]: valid[NEEDS], [ROLLBACK]: valid[ROLLBACK] }],
      ["free and the rollback figure, without needs", { [FREE]: valid[FREE], [ROLLBACK]: valid[ROLLBACK] }],
    ] as Array<[string, Figures]>)("%s", (_label, figures) => {
      const result = run(figures);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(ROLLBACK);
      expect(result.stderr).not.toContain(NEXT_CHECK);
      expect(result.stdout).toBe("");
      expect(result.written).toEqual([]);
    });
  });

  describe("one of the three alone is refused", () => {
    it("the rollback figure alone", () => {
      expectRefused({ [ROLLBACK]: valid[ROLLBACK] });
    });
  });

  describe("a rollback figure that is not a byte count is refused, the other two being fine", () => {
    it.each([
      ["empty", ""],
      ["letters", "lots"],
      ["a negative number", "-1"],
      ["a plus sign", "+5"],
      ["a fraction", "1.5"],
      ["exponent form", "1e9"],
      ["hexadecimal", "0x10"],
      ["a space inside", "100 200"],
      ["a leading space", " 100"],
      ["a trailing newline", "100\n"],
      ["a unit", "600MB"],
    ])("%s", (_label, bad) => {
      expectRefused({ ...valid, [ROLLBACK]: bad });
    });
  });
});
