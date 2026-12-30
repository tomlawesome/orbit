import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { inputsVariable, jobNames, readConfig, shardNames, sourceVariable } from "./ci/job-inputs.mjs";
import { SLOW_GATES } from "./release-readiness.mjs";
import { inBatches, listStackSuite, listed } from "./test-support/e2e-list.mjs";
import { jobBlocks, jobNamesOf, readCi } from "./test-support/gitlab-ci.mjs";

/*
 * #2165: `smoke_webkit` is two chunks (`parallel: 2`), one per device, each on
 * its own stack and running at the same time: chunk 1 the desktop device,
 * chunk 2 the phone. It replaces the plan in which one job ran both devices.
 * Standard pattern: the same job as `smoke` (#2166), split by a GitLab
 * parallel index, here mapped to a device.
 *
 * The producers are the real ones: the text of .gitlab-ci.yml read by the
 * shared reader; the job's own script steps that choose the device, run in
 * bash with the variables GitLab gives a chunk; the suite's own
 * `playwright test --list` run with those variables and the sliver files
 * scripts/test-frontend.sh names; the real playwright.config.ts; and
 * job-inputs.json. What only a real CI run can prove (both chunks passing,
 * GitLab expanding `$CI_NODE_INDEX` in `resource_group`, the time of each
 * chunk) is not asserted here.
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

// The entries of a job's `script:`, one string each (a `- |` block is one entry), comments removed.
function scriptSteps(block) {
  const start = block.indexOf("\n  script:\n");
  const end = block.indexOf("\n  allow_failure:", start);
  return block
    .slice(start + "\n  script:\n".length, end)
    .split(/\n {4}- /u)
    .map((step, index) => (index === 0 ? step.replace(/^ {4}- /u, "") : step))
    .map((step) => step.split("\n").filter((line) => !/^\s*#/u.test(line)).join("\n").trim())
    .filter(Boolean);
}

// A step that is a YAML alias (`*name`) is the text of the anchor it names.
function resolveAlias(step) {
  const alias = /^\*([A-Za-z0-9_]+)$/u.exec(step);
  if (!alias) return step;
  const definition = new RegExp(`&${alias[1]} \\|\\n((?: {2}.*\\n?)+)`, "u").exec(ci);
  return definition ? definition[1].replaceAll(/^ {2}/gmu, "") : step;
}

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

/*
 * Chunk `index` of `total` as the job runs it: the job's own script steps that
 * pick the device (any step naming ORBIT_E2E_WEBKIT_DEVICES, ORBIT_E2E_CHUNK
 * or CI_NODE_INDEX), run in bash with the variables GitLab sets. Returns the
 * exit code, what it printed and the ORBIT_E2E_* variables left exported for
 * the test run.
 */
function chunkRun(index, total = "2") {
  const steps = scriptSteps(job).map(resolveAlias).filter((step) => /ORBIT_E2E_WEBKIT_DEVICES|ORBIT_E2E_CHUNK|CI_NODE_INDEX/u.test(step));
  if (steps.length === 0) return { status: 1, output: "the job has no step that chooses the device from CI_NODE_INDEX", exported: {}, found: false };
  const run = spawnSync("bash", ["-c", `set -e\n${steps.join("\n")}\nenv`], {
    cwd: repo(""),
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...variablesOf(job), CI_NODE_INDEX: index, CI_NODE_TOTAL: total },
    timeout: 60_000,
  });
  const exported = Object.fromEntries(
    run.stdout.split("\n").map((line) => /^(ORBIT_E2E_[A-Z_]+)=(.*)$/u.exec(line)).filter(Boolean).map((match) => [match[1], match[2]]),
  );
  return { status: run.status, output: `${run.stdout}${run.stderr}`, exported, found: true };
}

// The environment one chunk gives the gate run (test-frontend.sh sets the quarantine mode itself).
const chunkEnv = (index) => {
  const { ORBIT_E2E_ENGINES, ORBIT_ACCEPTANCE_OIDC, TEST_OIDC_PORT } = variablesOf(job);
  const { exported } = chunkRun(String(index));
  return Object.fromEntries(
    Object.entries({ ORBIT_E2E_ENGINES, ORBIT_ACCEPTANCE_OIDC, TEST_OIDC_PORT, ...exported, CI_NODE_INDEX: String(index), CI_NODE_TOTAL: "2", ORBIT_E2E_QUARANTINE: "exclude" }).filter(([, value]) => value !== undefined),
  );
};
const listChunk = async (index) => {
  const run = chunkRun(String(index));
  if (run.status !== 0) return { tests: [], error: `chunk ${index} did not start: ${run.output}` };
  return listStackSuite(chunkEnv(index), sliverFiles);
};

const base = { ORBIT_E2E_ENGINES: "webkit", ORBIT_ACCEPTANCE_OIDC: "true", TEST_OIDC_PORT: "4443", ORBIT_E2E_QUARANTINE: "exclude" };
// Listed while this file is collected, a few at a time (the host is busy), so each test only reads the result.
const [chunk1, chunk2, desktopOld, mobileOld] = await inBatches(
  [
    () => listChunk(1),
    () => listChunk(2),
    // What the two old jobs listed: the same run, one device each, no chunk variables.
    () => listStackSuite({ ...base, ORBIT_E2E_WEBKIT_DEVICES: "desktop" }, sliverFiles),
    () => listStackSuite({ ...base, ORBIT_E2E_WEBKIT_DEVICES: "mobile" }, sliverFiles),
  ],
  4,
);

describe("the job (#2165 points 1, 4, 5, 6)", () => {
  it("has no job named smoke_webkit_mobile, and smoke_webkit is still defined (point 1)", () => {
    expect(jobNamesOf(ci), "smoke_webkit is a job").toContain("smoke_webkit");
    expect(jobNamesOf(ci)).not.toContain(OLD_JOB);
    expect(blocks.has(OLD_JOB)).toBe(false);
  });

  it("is one definition with `parallel: 2` and two shards in job-inputs.json (point 1)", () => {
    expect(job, "smoke_webkit block").toBeDefined();
    expect(job).toMatch(/^ {2}parallel: 2\s*$/mu);
    expect(readConfig().jobs.smoke_webkit.shards).toBe(2);
    expect(shardNames(readConfig(), "smoke_webkit")).toEqual(["smoke_webkit 1/2", "smoke_webkit 2/2"]);
  });

  it("caps the suite at 12 minutes inside a 20-minute job, the quarantine run at 8; nothing is raised (point 4, owner 83a)", () => {
    expect(job).toMatch(/^ {2}timeout: 20m\s*$/mu);
    expect(commands(job)).toMatch(/timeout -k 30s 12m bash scripts\/test-frontend\.sh \|\|/u);
    expect(commands(job)).toMatch(/timeout -k 30s 8m bash scripts\/test-frontend\.sh --quarantine/u);
    expect(commands(job)).not.toMatch(/timeout -k 30s (?!12m|8m|10m)\d+m/u);
    expect(commands(job)).not.toMatch(/\b(40|48)m\b/u);
    // The starved-runner message names the limit the job has.
    expect(commands(job)).toMatch(/smoke_webkit: suite exceeded 12m/u);
    // The comment above the timeout no longer states the old pair.
    const comment = job.slice(0, job.indexOf("  timeout:")).split("\n").filter((line) => /^ {2}#/u.test(line)).join("\n");
    expect(comment).not.toMatch(/\b(40|48)m\b/u);
  });

  it("has a resource group per chunk, heavy-smoke_webkit-$CI_NODE_INDEX (point 5)", () => {
    expect(job).toMatch(/^ {2}resource_group: heavy-smoke_webkit-\$CI_NODE_INDEX\s*$/mu);
    expect(job).not.toMatch(/^ {2}resource_group: heavy-smoke_webkit\s*$/mu);
  });

  it("names each chunk's artefact differently, so a job that downloads both keeps both reports (point 6)", () => {
    const artifacts = job.slice(job.indexOf("\n  artifacts:\n"));
    const name = /^ {4}name: (.+)$/mu.exec(artifacts)?.[1];
    expect(name, "smoke_webkit's artifacts have a name").toBeDefined();
    expect(name).toMatch(/\$\{?CI_NODE_INDEX\}?/u);
  });

  it("records and reads its evidence under the chunk's own job name (CI_JOB_NAME), written last (point 6)", () => {
    const steps = scriptSteps(job);
    expect(steps, "the reuse gate").toContain("*reuse_gate");
    expect(steps).toContain("*reuse_evidence");
    expect(ci).toMatch(/reuse-evidence\.sh "\$CI_JOB_NAME"/u);
    expect(ci).toMatch(/reuse-gate\.sh "\$CI_JOB_NAME"/u);
    const tail = steps.slice(steps.indexOf("*reuse_evidence") + 1).join("\n");
    expect(tail, "nothing but the quarantine exit after the evidence").not.toMatch(/test-frontend\.sh/u);
  });

  it("keeps the sign-in provider's hosts-file entry and TEST_OIDC_PORT 4443 (point 8)", () => {
    expect(variablesOf(job).TEST_OIDC_PORT).toBe("4443");
    expect(commands(job)).toMatch(/^ {4}- \*webkit_oidc_hosts$/mu);
    const entry = blocks.get(".webkit_oidc_hosts");
    expect(entry, "the hosts-file entry's definition").toBeDefined();
    expect(commands(entry)).toMatch(/\/etc\/hosts/u);
    expect(commands(entry)).toMatch(/127\.0\.0\.1 orbit-oidc/u);
  });

  it("keeps its rules, needs, image, engine and retries as they were (point 8)", () => {
    expect(job).toMatch(/^ {2}rules: \*browser_suite_rules\s*$/mu);
    expect(job).toMatch(/^ {2}needs: \*needs_gated_image_checked\s*$/mu);
    expect(variablesOf(job).ORBIT_IMAGE).toBe("$ORBIT_IMAGE_TAG");
    expect(variablesOf(job).ORBIT_E2E_ENGINES).toBe("webkit");
    expect(commands(job)).toMatch(/orbit_lane_admits smoke_webkit \|\| exit 0/u);
    expect(commands(job)).toMatch(/docker load --input image\.tar/u);
    expect(commands(job)).not.toMatch(/--retries|retry:/u);
  });
});

describe("chunk 1 is the desktop device, chunk 2 the phone, anything else fails (#2165 point 2)", () => {
  it("sets ORBIT_E2E_WEBKIT_DEVICES to desktop for chunk 1", () => {
    const run = chunkRun("1");
    expect(run.found, run.output).toBe(true);
    expect(run.status, run.output).toBe(0);
    expect(run.exported.ORBIT_E2E_WEBKIT_DEVICES).toBe("desktop");
  });

  it("sets ORBIT_E2E_WEBKIT_DEVICES to mobile for chunk 2", () => {
    const run = chunkRun("2");
    expect(run.found, run.output).toBe(true);
    expect(run.status, run.output).toBe(0);
    expect(run.exported.ORBIT_E2E_WEBKIT_DEVICES).toBe("mobile");
  });

  it.each(["0", "3", "9", "", "x", "1,2"])("fails the job with a message for chunk number %j, and exports no device list", (index) => {
    const run = chunkRun(index);
    expect(run.found, run.output).toBe(true);
    expect(run.status, "a chunk number that is not 1 or 2 must fail the job").not.toBe(0);
    expect(run.output.trim().length, "and say why").toBeGreaterThan(0);
    expect(run.exported.ORBIT_E2E_WEBKIT_DEVICES, "never falls through to both devices or to none").toBeUndefined();
  });

  it("does this before the stack is built, so a wrong number fails at once", () => {
    const steps = scriptSteps(job).map(resolveAlias);
    const pick = steps.findIndex((step) => /ORBIT_E2E_WEBKIT_DEVICES/u.test(step));
    const build = steps.findIndex((step) => /docker compose .*build orbit-oidc/u.test(step));
    expect(pick, "a step that picks the device").toBeGreaterThan(-1);
    expect(pick).toBeLessThan(build);
  });
});

describe("what the two chunks list (#2165 point 3, real Playwright listing)", () => {
  const device = (tests, project) => tests.filter((test) => test.project === project).map((test) => test.text);

  it("lists, in chunk 1, exactly the tests the old desktop job listed, and in chunk 2 exactly those of the old phone job", () => {
    const one = listed(chunk1, "chunk 1");
    const two = listed(chunk2, "chunk 2");
    const desktop = listed(desktopOld, "desktop job as it was");
    const mobile = listed(mobileOld, "mobile job as it was");
    expect(device(desktop, "desktop-webkit").length, "the desktop job listed desktop tests").toBeGreaterThan(0);
    expect(device(mobile, "mobile-webkit").length, "the mobile job listed mobile tests").toBeGreaterThan(0);
    expect(one.map((test) => test.text)).toEqual(desktop.map((test) => test.text));
    expect(two.map((test) => test.text)).toEqual(mobile.map((test) => test.text));
  });

  it("runs every test the two old jobs ran: the union of both chunks equals the union of the old two", () => {
    const union = (...lists) => [...new Set(lists.flatMap((tests) => tests.map((test) => test.text)))].sort();
    expect(union(listed(chunk1, "chunk 1"), listed(chunk2, "chunk 2"))).toEqual(union(listed(desktopOld, "old desktop"), listed(mobileOld, "old mobile")));
  });

  it("runs each device's tests in exactly one chunk: no device test is in both", () => {
    const one = listed(chunk1, "chunk 1");
    const two = listed(chunk2, "chunk 2");
    const deviceTests = (tests) => tests.filter((test) => /-webkit$/u.test(test.project)).map((test) => test.text);
    const inBoth = deviceTests(one).filter((text) => deviceTests(two).includes(text));
    expect(inBoth).toEqual([]);
    expect(one.some((test) => test.project === "mobile-webkit"), "chunk 1 has no phone test").toBe(false);
    expect(two.some((test) => test.project === "desktop-webkit"), "chunk 2 has no desktop test").toBe(false);
    expect(deviceTests(one).length).toBeGreaterThan(0);
    expect(deviceTests(two).length).toBeGreaterThan(0);
  });

  it("runs the unclaimed checks, then the claim, in both chunks, each once", () => {
    for (const [name, chunk] of [["chunk 1", chunk1], ["chunk 2", chunk2]]) {
      const tests = listed(chunk, name);
      const unclaimed = tests.filter((test) => test.project === "unclaimed");
      expect(unclaimed.length, `${name}: the unclaimed checks are present`).toBeGreaterThan(0);
      expect(unclaimed.every((test) => test.file === "bootstrap-protection.spec.ts")).toBe(true);
      expect(unclaimed.map((test) => test.text), `${name}: the same checks the old jobs listed`).toEqual(listed(desktopOld, "old desktop").filter((test) => test.project === "unclaimed").map((test) => test.text));
      expect(tests.filter((test) => test.project === "setup"), `${name}: the stack is claimed once`).toHaveLength(1);
      const texts = tests.map((test) => test.text);
      expect(new Set(texts).size, `${name}: no test listed twice`).toBe(texts.length);
    }
  });

  it("keeps the project order in each chunk: unclaimed, then setup, then the chunk's device", () => {
    expect([...new Set(listed(chunk1, "chunk 1").map((test) => test.project))]).toEqual(["unclaimed", "setup", "desktop-webkit"]);
    expect([...new Set(listed(chunk2, "chunk 2").map((test) => test.project))]).toEqual(["unclaimed", "setup", "mobile-webkit"]);
  });

  it("lists only the sliver's files for the device projects, in both chunks", () => {
    for (const [name, chunk] of [["chunk 1", chunk1], ["chunk 2", chunk2]]) {
      const files = new Set(listed(chunk, name).filter((test) => /-webkit$/u.test(test.project)).map((test) => test.file));
      expect([...files].sort(), name).toEqual([...sliverFiles].sort());
    }
  });
});

describe("the config's graph with each chunk's variables (#2165 points 2, 3, 8)", () => {
  const KEYS = ["ORBIT_E2E_ENGINES", "ORBIT_E2E_WEBKIT_DEVICES", "ORBIT_ACCEPTANCE_OIDC", "ORBIT_E2E_WORKERS", "ORBIT_E2E_REUSE", "ORBIT_E2E_QUARANTINE", "ORBIT_E2E_CHUNK", "CI", "CI_NODE_INDEX", "CI_NODE_TOTAL", "TEST_OIDC_PORT"];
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
  const load = async (index, extra = {}) => {
    Object.assign(process.env, chunkEnv(index), extra);
    vi.resetModules();
    const config = (await import("../tests/e2e/playwright.config.ts")).default;
    return { config, byName: new Map(config.projects.map((project) => [project.name, project])) };
  };

  it("runs unclaimed, setup (after unclaimed), then the desktop device (after setup) in chunk 1", async () => {
    const { config, byName } = await load(1);
    expect(config.projects.map((project) => project.name)).toEqual(["unclaimed", "setup", "desktop-webkit"]);
    expect(byName.get("setup").dependencies).toEqual(["unclaimed"]);
    expect(byName.get("desktop-webkit").dependencies).toEqual(["setup"]);
  });

  it("runs unclaimed, setup (after unclaimed), then the phone (after setup) in chunk 2", async () => {
    const { config, byName } = await load(2);
    expect(config.projects.map((project) => project.name)).toEqual(["unclaimed", "setup", "mobile-webkit"]);
    expect(byName.get("setup").dependencies).toEqual(["unclaimed"]);
    expect(byName.get("mobile-webkit").dependencies).toEqual(["setup"]);
  });

  it("keeps two workers and one retry in CI, and the job does not override the worker count (point 8)", async () => {
    expect(variablesOf(job), "the job leaves the worker count to the config").not.toHaveProperty("ORBIT_E2E_WORKERS");
    for (const index of [1, 2]) {
      const { config } = await load(index, { CI: "true" });
      expect(config.workers, `chunk ${index}`).toBe(2);
      expect(config.retries, `chunk ${index}`).toBe(1);
    }
  });

  it("still lets ORBIT_E2E_WEBKIT_DEVICES pick one device for a run by hand", async () => {
    const { config } = await load(1, { ORBIT_E2E_WEBKIT_DEVICES: "mobile" });
    expect(config.projects.map((project) => project.name)).toEqual(["unclaimed", "setup", "mobile-webkit"]);
  });
});

describe("what depends on the chunks (#2165 point 7)", () => {
  it("is waited for as `smoke_webkit`, which GitLab reads as both chunks, and no job waits for one chunk alone", () => {
    const waiting = [...blocks].filter(([, block]) => /- job: smoke_webkit\n/u.test(block));
    expect(waiting.length, "a needs list names smoke_webkit").toBeGreaterThan(0);
    for (const [name, block] of waiting) {
      expect(block.match(/- job: smoke_webkit\b/gu), name).toHaveLength(1);
      const entry = /- job: smoke_webkit\n((?: {8,}[^\n]*\n)*)/u.exec(block)[1];
      expect(entry, `${name}: the wait on smoke_webkit is not narrowed to a matrix`).not.toMatch(/parallel|matrix/u);
    }
    expect(ci).not.toMatch(/job: smoke_webkit \d+\/\d+/u);
    expect(ci).not.toMatch(/^\s*- smoke_webkit \d+\/\d+/mu);
  });

  it("has a candidate for smoke_webkit with two shards in job-inputs.json and a key variable per chunk", () => {
    const config = readConfig();
    expect(jobNames(config)).toContain("smoke_webkit");
    expect(shardNames(config, "smoke_webkit").map(inputsVariable)).toEqual(["ORBIT_INPUTS_SMOKE_WEBKIT_1_2", "ORBIT_INPUTS_SMOKE_WEBKIT_2_2"]);
    expect(sourceVariable("smoke_webkit")).toBe("ORBIT_SOURCE_SMOKE_WEBKIT");
  });
});

describe("nothing still names smoke_webkit_mobile (#2165 point 1)", () => {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: repo(""), encoding: "utf8" }).split("\0").filter(Boolean);
  // Historical records keep the old name.
  const HISTORY = [/^docs\/flakes\.md$/u, /^docs\/adr\//u, /^scripts\/test-support\/fixtures\/ci-pipelines-before-1737\.json$/u];
  // Not history, but they have to name the retired job to prove it is gone: this file (it spells it in two parts),
  // and the reuse lookup's test, whose case asserts no candidate is offered for the retired name.
  const ASSERTS_ITS_ABSENCE = ["scripts/smoke-webkit-chunks-job.test.mjs", "scripts/ci/reuse-lookup.test.mjs"];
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
    expect(jobNames(config)).not.toContain(OLD_JOB);
    const all = jobNames(config).flatMap((name) => shardNames(config, name));
    expect(all).not.toContain(OLD_JOB);
    for (const name of all) {
      expect(inputsVariable(name), name).not.toMatch(/SMOKE_WEBKIT_MOBILE/u);
      expect(sourceVariable(name), name).not.toMatch(/SMOKE_WEBKIT_MOBILE/u);
    }
  });

  it("describes the WebKit smoke job as two chunks, one per device, in the pipeline's comments and the docs", () => {
    const start = ci.search(/^smoke_webkit:/mu);
    const header = ci.slice(ci.lastIndexOf("\n\n", start), start) + job.slice(0, job.indexOf("  script:"));
    expect(header).toMatch(/chunk|1\/2|two stacks/iu);
    expect(header).not.toMatch(/both device projects share this job's one stack/iu);
    for (const file of ["docs/releasing.md", "docs/testing.md", "docs/quality-strategy.md", "tests/e2e/playwright.config.ts"]) {
      const text = readFileSync(repo(file), "utf8");
      expect(text, file).not.toContain(OLD_JOB);
      expect(text, file).not.toMatch(/two WebKit (smoke )?jobs|WebKit splits by device|split further by device/iu);
    }
  });
});

describe("what #2165 leaves alone", () => {
  it("keeps the sliver's three files", () => {
    expect([...sliverFiles].sort()).toEqual(["local-sign-in.spec.ts", "v19-entry.spec.ts", "v19-first-run-door.spec.ts"]);
  });

  // Release-readiness does not read smoke_webkit today (see the hand-back note on point 7).
  it("does not make smoke_webkit a release gate", () => {
    expect(SLOW_GATES).not.toContain("smoke_webkit");
    expect(SLOW_GATES).toContain("smoke");
  });
});
