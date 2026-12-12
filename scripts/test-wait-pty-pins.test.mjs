import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { until } from "./test-wait.mjs";

// #2039 chunk 5: pin what the waits do, so moving the owner fixtures and pty drivers onto them keeps it.
const here = dirname(fileURLToPath(import.meta.url));
const sh = (script) => spawnSync("bash", ["-c", `. '${join(here, "test-wait.sh")}'; ${script}`], { encoding: "utf8", timeout: 20_000 });

describe("wait_for_path / until", () => {
  it("wait_for_path returns 0 when the path appears while the caller waits", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-wfp-"));
    const r = sh(`( : > '${dir}/go' ) & wait_for_path '${dir}/go'; echo rc=$?`);
    expect(r.stdout.trim()).toBe("rc=0");
  });
  it("wait_for_path returns 1 when the watched pid exits first", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-wfp-"));
    const r = sh(`true & p=$!; wait_for_path '${dir}/never' $p; echo rc=$?`);
    expect(r.stdout.trim()).toBe("rc=1");
  });
  it("until resolves with the truthy value once the condition holds", async () => {
    let n = 0;
    await expect(until("third poll", () => (++n >= 3 ? "done" : null))).resolves.toBe("done");
  });
  it("until rejects naming the label when `unless` settles first", async () => {
    await expect(until("never", () => false, { unless: Promise.resolve("child exited") })).rejects.toThrow(/never.*child exited/u);
  });
  it("a path written once the test is running is seen without a fixed wait", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-wfp-"));
    queueMicrotask(() => writeFileSync(join(dir, "m"), ""));
    const { existsSync } = await import("node:fs");
    await until("marker", () => existsSync(join(dir, "m")));
  });
});
