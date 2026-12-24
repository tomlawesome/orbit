import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * API-R1 (#2151): `registerNode` loads five modules together before its first
 * log line and outside any `try`. When one cannot be loaded the process exits 1
 * and says nothing. A boot module that cannot be loaded is logged by
 * `start()` in src/server/http/mount.ts, and must stay logged exactly once.
 */

const mocks = vi.hoisted(() => ({
  rendered: [] as string[],
  errors: [] as unknown[],
}));

vi.mock("@/lib/logger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/logger")>();
  const capture = (level: "error" | "warn" | "info" | "debug") => (event: import("@/lib/logger").OperationalEvent) => {
    if (level === "error") mocks.errors.push(event);
    mocks.rendered.push(actual.formatRecord(level, event, "2026-01-01T00:00:00.000Z"));
  };
  return { ...actual, log: { error: capture("error"), warn: capture("warn"), info: capture("info"), debug: capture("debug") } };
});

describe("start-up when a module cannot be loaded (API-R1, #2151)", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.rendered.length = 0;
    mocks.errors.length = 0;
  });

  it("logs one error with the cause when a module registerNode needs cannot be loaded, and rejects", async () => {
    vi.doMock("@/lib/startup-config", () => {
      throw new Error("startup-config-load-cause");
    });
    const { registerNode } = await import("./boot");

    await expect(registerNode()).rejects.toThrow();

    expect(mocks.errors).toHaveLength(1);
    const text = mocks.rendered.join("\n");
    expect(text).toContain("application.startup");
    expect(text).toContain("startup-config-load-cause");
  });

  it("still logs a boot module that cannot be loaded once, from the mount", async () => {
    vi.doMock("@/server/boot", () => {
      throw new Error("boot-module-load-cause");
    });
    const { start } = await import("@/server/http/mount");

    await expect(start()).rejects.toThrow();

    expect(mocks.errors).toHaveLength(1);
    expect(mocks.rendered.join("\n")).toContain("boot-module-load-cause");
  });
});
