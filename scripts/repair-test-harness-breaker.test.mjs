import { describe, expect, it, vi } from "vitest";

/*
 * #2039 circuit breaker: once runRepair hits the hang guard, the next runRepair
 * in the same file fails at once, so a real hang is paid for once per file.
 * No real time passes: failOnProcessDeadline is replaced so that its first call
 * throws as a deadline kill would, and spawnSync is replaced so that no repair
 * child is ever really started (the call count says whether one was).
 */
const state = vi.hoisted(() => ({ repairStarts: 0, guardCalls: 0 }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    spawnSync: (command, args, ...rest) => {
      const isRepair = Array.isArray(args) && args.some((arg) => String(arg).endsWith("repair.sh"));
      if (!isRepair) return actual.spawnSync(command, args, ...rest);
      state.repairStarts += 1;
      return { status: 0, signal: null, stdout: "", stderr: "", output: [null, "", ""], pid: 0 };
    },
  };
});

vi.mock("./process-budget.mjs", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    failOnProcessDeadline: (result, options) => {
      state.guardCalls += 1;
      if (state.guardCalls === 1) throw new Error(`${options.label}: the child was killed after its deadline without exiting`);
      return result;
    },
  };
});

const { makeFixture, runRepair } = await import("./repair-test-harness.mjs");

describe("repair test harness hang-guard breaker (#2039)", () => {
  it("refuses the next runRepair at once after one hit the hang guard, and starts no child", () => {
    const targetDir = makeFixture();

    expect(() => runRepair(targetDir, ["--diagnose"])).toThrow(/killed after its deadline/u);
    expect(state.repairStarts).toBe(1);

    expect(() => runRepair(targetDir, ["--diagnose"])).toThrow(/hang guard.*not started|not started.*hang guard/su);
    expect(state.repairStarts).toBe(1);
  });
});
