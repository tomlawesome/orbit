import { expect, vi } from "vitest";
import { log } from "@/lib/logger";
import { until } from "../../scripts/test-wait.mjs";
import {
  lastPdfSandboxChildPidForTests,
  setPdfStructureSandboxLimitsForTests,
} from "@/server/documents/pdf-structure-sandbox";

/**
 * Helpers shared by the sandbox tests (src/server/documents/image-sandbox.test.ts,
 * pdf-structure-sandbox-poppler.test.ts and preview.test.ts).
 */

export const MB = 1024 * 1024;

/** Sandbox limit overrides, including the per-process memory ceilings (#1427, #1436). */
export type SandboxLimits = {
  wallMs?: number;
  startupMs?: number;
  pollMs?: number;
  concurrency?: { check: number; view: number; background: number };
  heapMb?: number;
  structureMemoryMb?: number;
  renderMemoryMb?: number;
  imageMemoryMb?: number;
  pdfinfoPath?: string;
  pdftoppmPath?: string;
  /** File URL of the canvas backend the image child imports; tests point it at a module that throws, to force a crash. */
  canvasUrl?: string;
};

export function setSandboxLimits(limits: SandboxLimits | undefined): void {
  setPdfStructureSandboxLimitsForTests(limits as Parameters<typeof setPdfStructureSandboxLimitsForTests>[0]);
}

/** Everything logged at any level while `run` executes, as one string, plus the run's result. */
export async function withCapturedLogs<T>(run: () => Promise<T>): Promise<{ result: T; logged: string; calls: number }> {
  const spies = (["error", "warn", "info", "debug"] as const).map((level) =>
    vi.spyOn(log, level).mockImplementation(() => undefined));
  try {
    const result = await run();
    const recorded = spies.flatMap((spy) => spy.mock.calls);
    return { result, logged: JSON.stringify(recorded), calls: recorded.length };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** One log record the sandbox wrote: its level and the fields it passed. */
export type LoggedRecord = { level: "error" | "warn" | "info" | "debug"; fields: Record<string, unknown> };

/** Every record logged at any level while `run` executes, in order, with its level; the result of the run too. */
export async function withLogRecords<T>(run: () => Promise<T>): Promise<{ result: T; records: LoggedRecord[] }> {
  const records: LoggedRecord[] = [];
  const spies = (["error", "warn", "info", "debug"] as const).map((level) =>
    vi.spyOn(log, level).mockImplementation(((fields: unknown) => {
      records.push({ level, fields: (fields ?? {}) as Record<string, unknown> });
    }) as never));
  try {
    const result = await run();
    return { result, records };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** Highest process RSS seen while `run` executes, minus the RSS before it started. */
export async function peakRssGrowth<T>(run: () => Promise<T>): Promise<{ result: T; growthBytes: number }> {
  const before = process.memoryUsage().rss;
  let peak = before;
  // eslint-disable-next-line no-restricted-syntax -- a measurement: samples this process's memory while the job runs
  const sampler = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().rss);
  }, 15);
  try {
    const result = await run();
    peak = Math.max(peak, process.memoryUsage().rss);
    return { result, growthBytes: peak - before };
  } finally {
    clearInterval(sampler);
  }
}

/**
 * Waits for the job's child to be gone: `process.kill(pid, 0)`
 * throwing ESRCH. `before` is the last child pid seen before the job, so the
 * pid checked is this job's own child, not an earlier one.
 */
export async function expectChildGone(before: number | undefined): Promise<void> {
  const pid = lastPdfSandboxChildPidForTests();
  expect(pid).toEqual(expect.any(Number));
  expect(pid).not.toBe(before);
  await until(`the job's child ${pid} is gone`, () => {
    try {
      process.kill(pid as number, 0);
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
      return true;
    }
    return false;
  });
}
