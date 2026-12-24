import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { inputsVariable, jobNames, readConfig, shardNames, sourceVariable } from "./ci/job-inputs.mjs";
import { SLOW_GATES } from "./release-readiness.mjs";
import { inBatches, listStackSuite, listed } from "./test-support/e2e-list.mjs";
import { jobBlocks, jobNamesOf, readCi } from "./test-support/gitlab-ci.mjs";

/*
 * #2165: `smoke_webkit` runs the WebKit sign-in sliver on both devices, on one
 * stack, and `smoke_webkit_mobile` is gone. Standard pattern: one fixture,
 * several browser projects (as `smoke` does with its two Chromium projects).
 *
 * The producers are the real ones: the text of .gitlab-ci.yml read by the
 * shared reader, the suite's own `playwright test --list` run with the
 * variables the job sets and the sliver files scripts/test-frontend.sh names,
 * the real playwright.config.ts, and job-inputs.json. What only a real CI run
 * can prove (both devices passing on one stack with two workers, the evidence
 * of the new definition, the job's time) is not asserted here.
 */
const repo = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const OLD_JOB = ["smoke_webkit", "mobile"].join("_"); // spelled in two parts so this file does not name it
const ci = readCi();
const blocks = jobBlocks(ci);
const job = blocks.get("smoke_webkit");
const commands = (block) =>
  block
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n");

// The `variables:` of a job, as the job sets them.
function variablesOf(block) {
  const lines = block.split("\n");
  const start = lines.indexOf("  variables:");
  if (start < 0) return {};
  const found = {};
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/u.test(line) || /^\S/u.test(line)) break;
    const match = /^ {4}([A-Z0-9_]+): (.*)$/u.exec(line);
    if (match) found[match[1]] = match[2].replace(/\s+#.*$/u, "").replace(/^"(.*)"$/u, "$1");
  }
  return found;
}

// What scripts/test-frontend.sh gives Playwright for the WebKit engine.
const sliverFiles = readFileSync(repo("tests/e2e/webkit-sliver-specs.txt"), "utf8")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line !== "" && !line.startsWith("#"));

// The environment the job gives the gate run (test-frontend.sh sets the quarantine mode itself).
const jobEnv = () => {
  const { ORBIT_E2E_ENGINES, ORBIT_E2E_WEBKIT_DEVICES, ORBIT_ACCEPTANCE_OIDC, TEST_OIDC_PORT } = variablesOf(job);
  return Object.fromEntries(
    Object.entries({ ORBIT_E2E_ENGINES, ORBIT_E2E_WEBKIT_DEVICES, ORBIT_ACCEPTANCE_OIDC, TEST_OIDC_PORT, ORBIT_E2E_QUARANTINE: "exclude" }).filter(([, value]) => value !== undefined),
  );
};

const base = { ORBIT_E2E_ENGINES: "webkit", ORBIT_ACCEPTANCE_OIDC: "true", TEST_OIDC_PORT: "4443", ORBIT_E2E_QUARANTINE: "exclude" };
// Listed while this file is collected, a few at a time (the host is busy), so each test only reads the result.
const [oneJob, desktopOnly, mobileOnly] = await inBatches(
  [
    () => listStackSuite(jobEnv(), sliverFiles),
    // What the two jobs listed between them before this change: the same run, one device each.
    () => listStackSuite({ ...base, ORBIT_E2E_WEBKIT_DEVICES: "desktop" }, sliverFiles),
    () => listStackSuite({ ...base, ORBIT_E2E_WEBKIT_DEVICES: "mobile" }, sliverFiles),
  ],
  3,
);

describe("one job, smoke_webkit, runs both WebKit devices (#2165 points 1 to 7)", () => {
  it("has no job named smoke_webkit_mobile, and smoke_webkit still exists", () => {
    expect(jobNamesOf(ci), "smoke_webkit is a job").toContain("smoke_webkit");
    expect(jobNamesOf(ci)).not.toContain(OLD_JOB);
    expect(blocks.has(OLD_JOB)).toBe(false);
  });

  it("does not set ORBIT_E2E_WEBKIT_DEVICES, so both devices run", () => {
    expect(job, "smoke_webkit block").toBeDefined();
    expect(variablesOf(job).ORBIT_E2E_ENGINES, "the reader found the job's variables").toBe("webkit");
    expect(commands(job)).not.toMatch(/ORBIT_E2E_WEBKIT_DEVICES/u);
  });

  it("lists, with the job's own variables and the sliver's files, each device's tests the two jobs listed between them, once", () => {
    const one = listed(oneJob, "the one job");
    const desktop = listed(desktopOnly, "desktop job as it was");
    const mobile = listed(mobileOnly, "mobile job as it was");
    const device = (tests, project) => tests.filter((test) => test.project === project).map((test) => test.text);
    expect(device(desktop, "desktop-webkit").length, "the desktop job listed desktop tests").toBeGreaterThan(0);
    expect(device(mobile, "mobile-webkit").length, "the mobile job listed mobile tests").toBeGreaterThan(0);
    expect(device(one, "desktop-webkit")).toEqual(device(desktop, "desktop-webkit"));
    expect(device(one, "mobile-webkit")).toEqual(device(mobile, "mobile-webkit"));
    // Nothing is listed twice: the unclaimed checks, the claim and every device test appear once.
    const texts = one.map((test) => test.text);
    expect(new Set(texts).size, "no test listed twice").toBe(texts.length);
  });

  it("lists the unclaimed checks once and the claim once (#2165 points 2, 3, 14)", () => {
    const one = listed(oneJob, "the one job");
    const unclaimed = one.filter((test) => test.project === "unclaimed");
    expect(unclaimed.length, "the unclaimed checks are present").toBeGreaterThan(0);
    expect(unclaimed.every((test) => test.file === "bootstrap-protection.spec.ts")).toBe(true);
    // The same checks the single-device run listed, none dropped and none doubled.
    expect(unclaimed.map((test) => test.text)).toEqual(listed(desktopOnly, "desktop").filter((test) => test.project === "unclaimed").map((test) => test.text));
    expect(one.filter((test) => test.project === "setup"), "the stack is claimed once").toHaveLength(1);
  });

  it("keeps the project order: unclaimed, then setup, then both device projects", () => {
    const order = [...new Set(listed(oneJob, "the one job").map((test) => test.project))];
    expect(order).toEqual(["unclaimed", "setup", "desktop-webkit", "mobile-webkit"]);
  });

  it("lists only the sliver's files for the device projects", () => {
    const files = new Set(listed(oneJob, "the one job").filter((test) => /-webkit$/u.test(test.project)).map((test) => test.file));
    expect([...files].sort()).toEqual([...sliverFiles].sort());
  });

  describe("the config's graph with the job's variables", () => {
    const KEYS = ["ORBIT_E2E_ENGINES", "ORBIT_E2E_WEBKIT_DEVICES", "ORBIT_ACCEPTANCE_OIDC", "ORBIT_E2E_WORKERS", "ORBIT_E2E_REUSE", "ORBIT_E2E_QUARANTINE", "CI", "TEST_OIDC_PORT"];
    let saved;
    beforeEach(() => {
      saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
      for (const key of KEYS) delete process.env[key];
      vi.resetModules();
    });
    afterEach(() => {
      for (const key of KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    });
    const load = async (extra = {}) => {
      Object.assign(process.env, jobEnv(), extra);
      vi.resetModules();
      const config = (await import("../tests/e2e/playwright.config.ts")).default;
      return { config, byName: new Map(config.projects.map((project) => [project.name, project])) };
    };

    it("runs unclaimed, setup (after unclaimed), then both devices (after setup)", async () => {
      const { config, byName } = await load();
      expect(config.projects.map((project) => project.name)).toEqual(["unclaimed", "setup", "desktop-webkit", "mobile-webkit"]);
      expect(byName.get("setup").dependencies).toEqual(["unclaimed"]);
      expect(byName.get("desktop-webkit").dependencies).toEqual(["setup"]);
      expect(byName.get("mobile-webkit").dependencies).toEqual(["setup"]);
    });

    it("keeps two workers and one retry in CI, and the job does not override the worker count (point 5)", async () => {
      expect(variablesOf(job), "the job leaves the worker count to the config").not.toHaveProperty("ORBIT_E2E_WORKERS");
      const { config } = await load({ CI: "true" });
      expect(config.workers).toBe(2);
      expect(config.retries).toBe(1);
    });

    it("still lets ORBIT_E2E_WEBKIT_DEVICES pick one device for a run by hand (point 12)", async () => {
      const { config } = await load({ ORBIT_E2E_WEBKIT_DEVICES: "mobile" });
      expect(config.projects.map((project) => project.name)).toEqual(["unclaimed", "setup", "mobile-webkit"]);
      const listing = listed(mobileOnly, "mobile only");
      expect(listing.some((test) => test.project === "desktop-webkit")).toBe(false);
      expect(listing.some((test) => test.project === "mobile-webkit")).toBe(true);
    });
  });

  it("keeps the sign-in provider's hosts-file entry and TEST_OIDC_PORT 4443 (point 4)", () => {
    expect(variablesOf(job).TEST_OIDC_PORT).toBe("4443");
    expect(commands(job)).toMatch(/^ {4}- \*webkit_oidc_hosts$/mu);
    const entry = blocks.get(".webkit_oidc_hosts");
    expect(entry, "the hosts-file entry's definition").toBeDefined();
    expect(commands(entry)).toMatch(/\/etc\/hosts/u);
    expect(commands(entry)).toMatch(/127\.0\.0\.1 orbit-oidc/u);
  });

  it("caps the suite at 25 minutes inside a 33-minute job, plus the 8-minute quarantine cap; nothing is raised (point 6)", () => {
    expect(job).toMatch(/^ {2}timeout: 33m\s*$/mu);
    expect(commands(job)).toMatch(/timeout -k 30s 25m bash scripts\/test-frontend\.sh \|\|/u);
    expect(commands(job)).toMatch(/timeout -k 30s 8m bash scripts\/test-frontend\.sh --quarantine/u);
    expect(commands(job)).not.toMatch(/timeout -k 30s (?!25m|8m)\d+m/u);
  });

  it("keeps resource group heavy-smoke_webkit, its rules, its needs and its retries (points 5, 7)", () => {
    expect(job).toMatch(/^ {2}resource_group: heavy-smoke_webkit\s*$/mu);
    expect(job).toMatch(/^ {2}rules: \*browser_suite_rules\s*$/mu);
    expect(job).toMatch(/^ {2}needs: \*needs_gated_image_checked\s*$/mu);
    expect(commands(job)).toMatch(/orbit_lane_admits smoke_webkit \|\| exit 0/u);
  });

  it("still sends the failed test to repeat alone: retries come from the config, and the job sets none", () => {
    expect(commands(job)).not.toMatch(/--retries|retry:/u);
  });
});

describe("nothing still names smoke_webkit_mobile (#2165 points 8, 9, 10, 15)", () => {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: repo(""), encoding: "utf8" }).split("\0").filter(Boolean);
  // Historical records keep the old name (point 10); this file spells it in two parts.
  const HISTORY = [/^docs\/flakes\.md$/u, /^docs\/adr\//u, /^scripts\/test-support\/fixtures\/ci-pipelines-before-1737\.json$/u];
  // Not history, but they have to name the retired job to prove it is gone: this file (it checks the name, so it
  // spells it in comments and titles), and the reuse lookup's test, whose point 9 case asserts no candidate is
  // offered for the retired name (#2165 point 9).
  const ASSERTS_ITS_ABSENCE = ["scripts/smoke-webkit-one-job.test.mjs", "scripts/ci/reuse-lookup.test.mjs"];
  const scanned = files.filter((file) => !HISTORY.some((pattern) => pattern.test(file)) && !ASSERTS_ITS_ABSENCE.includes(file) && /\.(ya?ml|json|mjs|js|ts|md|sh|txt)$/u.test(file));
  const mentioning = (needle) =>
    scanned.filter((file) => {
      try {
        return readFileSync(repo(file), "utf8").includes(needle);
      } catch {
        return false;
      }
    });

  it("scans a real set of files, including the pipeline, the docs and the tests", () => {
    expect(scanned.length, "files scanned").toBeGreaterThan(200);
    for (const file of [".gitlab-ci.yml", "docs/releasing.md", "docs/testing.md", "scripts/ci/job-inputs.json", "scripts/gitlab-ci-lanes.test.mjs"]) {
      expect(scanned, file).toContain(file);
    }
  });

  it("finds the name in the history it is allowed in (so the scan can see it where it exists)", () => {
    for (const file of ["docs/flakes.md", "scripts/test-support/fixtures/ci-pipelines-before-1737.json", "docs/adr/0039-three-test-runners-cheapest-that-proves-it.md"]) {
      expect(readFileSync(repo(file), "utf8"), file).toContain(OLD_JOB);
    }
  });

  it("is named by no file outside the history: pipeline, comments, job-inputs.json, needs, lists, tests, docs", () => {
    expect(mentioning(OLD_JOB)).toEqual([]);
  });

  it("has no candidate, shard, key variable or needs entry for it", () => {
    const config = readConfig();
    expect(jobNames(config), "job-inputs.json has candidates").toContain("smoke_webkit");
    expect(jobNames(config)).not.toContain(OLD_JOB);
    const all = jobNames(config).flatMap((name) => shardNames(config, name));
    expect(all).not.toContain(OLD_JOB);
    for (const name of all) {
      expect(inputsVariable(name), name).not.toMatch(/SMOKE_WEBKIT_MOBILE/u);
      expect(sourceVariable(name), name).not.toMatch(/SMOKE_WEBKIT_MOBILE/u);
    }
  });

  it("makes every wait on the WebKit job a single wait on smoke_webkit", () => {
    const waiting = [...blocks].filter(([, block]) => /- job: smoke_webkit\b/u.test(block));
    expect(waiting.length, "something waits for smoke_webkit").toBeGreaterThan(0);
    for (const [name, block] of waiting) {
      expect(block.match(/- job: smoke_webkit\b/gu), name).toHaveLength(1);
    }
  });

  it("corrects the documents that describe the WebKit smoke jobs, releasing.md included (point 15)", () => {
    for (const file of ["docs/releasing.md", "docs/testing.md", "docs/quality-strategy.md", "tests/e2e/playwright.config.ts"]) {
      const text = readFileSync(repo(file), "utf8");
      expect(text.length, file).toBeGreaterThan(0);
      expect(text, file).not.toContain(OLD_JOB);
      expect(text, file).not.toMatch(/two WebKit (smoke )?jobs|WebKit splits by device|split further by device/iu);
    }
  });
});

describe("what #2165 leaves alone (points 11, 13)", () => {
  it("keeps the sliver's three files", () => {
    expect([...sliverFiles].sort()).toEqual(["local-sign-in.spec.ts", "v19-entry.spec.ts", "v19-first-run-door.spec.ts"]);
  });

  it("does not make smoke_webkit a release gate", () => {
    expect(SLOW_GATES).not.toContain("smoke_webkit");
    expect(SLOW_GATES).toContain("smoke");
  });
});
