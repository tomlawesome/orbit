// #2079 (owner decision 50a): the installer test harness must not shorten the
// readiness time-out for every install. Tests that are not about the time-out
// run with install.sh's real default (180 s); a test that is about the
// time-out sets its own small value. The poll interval stays 1 s in the
// harness: it only makes polling quicker, it bounds nothing, and install.sh
// caps it at 9 s.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { baseEnvironment, runInstall, makeTarget, makePreprovisionedDeployment } from "./install-test-support.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const here = dirname(fileURLToPath(import.meta.url));
const installSh = readFileSync(join(here, "install.sh"), "utf8");
const KEY = "ORBIT_INSTALLER_READINESS_TIMEOUT_SECONDS";

describe("the installer test harness's readiness time-out (#2079)", () => {
  it("(a) the harness base environment does not set the readiness time-out", () => {
    const env = baseEnvironment("/nonexistent-bin", "/nonexistent-log");
    expect(Object.keys(env)).not.toContain(KEY);
  });

  it("(b) a caller's time-out is what a failed health wait reports", () => {
    const targetDir = makeTarget();
    makePreprovisionedDeployment(targetDir);
    const result = runInstall(targetDir, {
      [KEY]: "2",
      FAKE_PROBE_FAIL: "orbit-app",
      FAKE_CONTAINERS: JSON.stringify({ "orbit-app": { status: "running", health: "starting" } }),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/did not report ready within 2 ?s/);
  });

  it("(c) install.sh's readiness time-out default is still 180 s", () => {
    expect(installSh).toContain(`readiness_timeout_seconds="\${${KEY}:-180}"`);
  });

  it("the harness poll interval stays 1 s (it speeds polling only, it is not a bound)", () => {
    expect(baseEnvironment("/b", "/l").ORBIT_INSTALLER_POLL_INTERVAL_SECONDS).toBe("1");
  });
});
