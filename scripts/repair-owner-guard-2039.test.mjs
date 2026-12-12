import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PROCESS_DEADLINE_MS, PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { privShims } from "./repair-priv-shims.mjs";

/*
 * #2039 (owner 85a, note 86109): runOwner uses the house hang guard and a breaker.
 *
 * Test-only knob, the one the builder must implement: the `guardSeconds` OPTION of runOwner
 * (runOwner(targetDir, { ..., guardSeconds: 1 })). It replaces the seconds given to the outer
 * `timeout -k 2 <n>` and nothing else. Without it the guard is PROCESS_DEADLINE_MS / 1000.
 *
 * Specified behaviour covered here:
 *  1. the outer `timeout -k 2 <n>` is PROCESS_DEADLINE_MS / 1000; `capSeconds` is gone and passing
 *     it throws an error naming "capSeconds" before anything is started;
 *  2. the spawnSync timeout is PROCESS_TEST_TIMEOUT_MS;
 *  3. `hung` stays in the result (true on exit 124, 137 or no status);
 *  4. breaker: after one hung call in a file the next call throws
 *     "runOwner: an earlier run in this file hit the hang guard; not started" and starts nothing;
 *  6. guardSeconds shortens the guard so a real hang is proved in seconds.
 *
 * Mock cases replace spawnSync for repair.sh only (nothing real starts, no time passes). Real cases
 * use a fake repair.sh that never finishes, killed by the shortened guard; the marker file counts
 * starts. Each case loads a fresh copy of the fixtures module, so the breaker state is per case.
 */

vi.setConfig({ testTimeout: 60_000 });

const spy = vi.hoisted(() => ({ fake: null, calls: [] }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    spawnSync: (command, args, ...rest) => {
      const isRepair = Array.isArray(args) && args.some((arg) => String(arg).endsWith("repair.sh"));
      if (!isRepair || !spy.fake) return actual.spawnSync(command, args, ...rest);
      spy.calls.push({ command, args: args.map(String), options: rest[0] });
      return { signal: null, stdout: "", stderr: "", output: [null, "", ""], pid: 0, ...spy.fake };
    },
  };
});

const load = async () => {
  vi.resetModules();
  return import("./repair-owner-fixtures.mjs");
};

const MESSAGE = "runOwner: an earlier run in this file hit the hang guard; not started";

// A deployment folder whose repair.sh is replaced by `body`; every start appends a line to `marker`.
async function folderWith(body) {
  const { makeFixture } = await import("./repair-test-harness.mjs");
  const targetDir = makeFixture();
  const marker = join(targetDir, "started.marker");
  const script = join(targetDir, "scripts", "repair.sh");
  writeFileSync(script, `#!/usr/bin/env bash\necho started >> '${marker}'\n${body}\n`);
  chmodSync(script, 0o755);
  const starts = () => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0);
  return { targetDir, starts, shims: privShims(targetDir, { root: false }) };
}

beforeEach(() => {
  spy.fake = null;
  spy.calls = [];
});

describe("runOwner guard (#2039): house value and the removed cap", () => {
  it("runs the outer timeout at PROCESS_DEADLINE_MS / 1000 and spawnSync at PROCESS_TEST_TIMEOUT_MS", async () => {
    const { runOwner } = await load();
    const { targetDir, shims } = await folderWith("exit 0");
    spy.fake = { status: 0 };

    const result = runOwner(targetDir, { shims });

    expect(result.hung).toBe(false);
    expect(spy.calls).toHaveLength(1);
    const { args, options } = spy.calls[0];
    expect(args.slice(0, 3)).toEqual(["-k", "2", String(PROCESS_DEADLINE_MS / 1000)]);
    expect(options.timeout).toBe(PROCESS_TEST_TIMEOUT_MS);
  });

  it("guardSeconds replaces only the seconds given to the outer timeout", async () => {
    const { runOwner } = await load();
    const { targetDir, shims } = await folderWith("exit 0");
    spy.fake = { status: 0 };

    runOwner(targetDir, { shims, guardSeconds: 7 });

    expect(spy.calls[0].args.slice(0, 3)).toEqual(["-k", "2", "7"]);
  });

  it("rejects capSeconds with an error that names the option, and starts nothing", async () => {
    const { runOwner } = await load();
    const { targetDir, shims, starts } = await folderWith("exit 0");

    expect(() => runOwner(targetDir, { shims, capSeconds: 60 })).toThrow(/capSeconds/u);
    expect(starts()).toBe(0);
  });
});

describe("runOwner hung result (#2039)", () => {
  it.each([[124], [137], [null]])("status %s is hung", async (status) => {
    const { runOwner } = await load();
    const { targetDir, shims } = await folderWith("exit 0");
    spy.fake = { status };

    expect(runOwner(targetDir, { shims }).hung).toBe(true);
  });

  it("status 0 and status 1 are not hung", async () => {
    const { runOwner } = await load();
    const { targetDir, shims } = await folderWith("exit 0");
    for (const status of [0, 1]) {
      spy.fake = { status };
      expect(runOwner(targetDir, { shims }).hung).toBe(false);
    }
  });

  it("a repair.sh that exits 0 at once is not hung, and later calls still run", async () => {
    const { runOwner } = await load();
    const { targetDir, shims, starts } = await folderWith("exit 0");

    expect(runOwner(targetDir, { shims, guardSeconds: 30 }).hung).toBe(false);
    expect(runOwner(targetDir, { shims, guardSeconds: 30 }).hung).toBe(false);
    expect(starts()).toBe(2);
  });
});

describe("runOwner breaker (#2039)", () => {
  it("after a call that exits 124 the next call throws and spawns nothing", async () => {
    const { runOwner } = await load();
    const { targetDir, shims } = await folderWith("exit 0");
    spy.fake = { status: 124 };

    expect(runOwner(targetDir, { shims }).hung).toBe(true);
    expect(spy.calls).toHaveLength(1);

    expect(() => runOwner(targetDir, { shims })).toThrow(MESSAGE);
    expect(spy.calls).toHaveLength(1);
  });

  it("a never-finishing repair.sh is killed by the shortened guard, then the next call throws and starts nothing", async () => {
    const { runOwner } = await load();
    const { targetDir, shims, starts } = await folderWith("exec sleep infinity");

    const first = runOwner(targetDir, { shims, guardSeconds: 1 });
    expect(first.hung).toBe(true);
    expect(starts()).toBe(1);

    expect(() => runOwner(targetDir, { shims, guardSeconds: 1 })).toThrow(MESSAGE);
    expect(starts()).toBe(1);
  });
});
