import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { readConfig, shardNames } from "./ci/job-inputs.mjs";
import { jobBlocks, readCi } from "./test-support/gitlab-ci.mjs";

/*
 * #2166: `smoke` is two chunks (`parallel: 2`), each with its own stack, running
 * at the same time. The producers are the text of .gitlab-ci.yml (the shared
 * reader), job-inputs.json, scripts/test-frontend.sh and the docs. The
 * partition, the chunk selection and the listing are in e2e-chunk-*.test.mjs;
 * the evidence names are in ci/reuse-lookup.test.mjs and ci/job-inputs.test.mjs;
 * the release check is in release-readiness.test.mjs.
 *
 * What only a real CI run can prove is not asserted here: that GitLab expands
 * `$CI_NODE_INDEX` in `resource_group`, that each chunk claims its stack and
 * passes, that a second pipeline stands on both chunks' evidence, that the early
 * image fetch saves time, and the real chunk times.
 */
const repo = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const ci = readCi();
const blocks = jobBlocks(ci);
const smoke = blocks.get("smoke");
const commands = (block) =>
  block
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n");
// The entries of a job's `script:`, one string each (a `- |` block is one entry).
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

describe("the job (#2166 points 12 to 16)", () => {
  it("is smoke, still defined, with `parallel: 2` and two shards in job-inputs.json (point 12)", () => {
    expect(smoke, "smoke is defined").toBeDefined();
    expect(smoke).toMatch(/^ {2}parallel: 2\s*$/mu);
    expect(readConfig().jobs.smoke.shards).toBe(2);
    expect(shardNames(readConfig(), "smoke")).toEqual(["smoke 1/2", "smoke 2/2"]);
  });

  it("has a resource group per chunk, heavy-smoke-$CI_NODE_INDEX, and leaves the other stack jobs' groups alone (point 13)", () => {
    expect(smoke).toMatch(/^ {2}resource_group: heavy-smoke-\$CI_NODE_INDEX\s*$/mu);
    expect(blocks.get("smoke_local_only"), "smoke_local_only").toMatch(/^ {2}resource_group: heavy-smoke_local_only\s*$/mu);
    // #2165: smoke_webkit is chunked the same way.
    expect(blocks.get("smoke_webkit"), "smoke_webkit").toMatch(/^ {2}resource_group: heavy-smoke_webkit-\$CI_NODE_INDEX\s*$/mu);
  });

  it("starts its own stack and runs the four verify checks in each chunk (point 14)", () => {
    const text = commands(smoke);
    for (const script of ["start-acceptance-stack.sh", "verify-health-endpoint.sh", "verify-startup-banner.sh", "verify-nonroot-runtime.sh", "verify-privacy-boundary.sh"]) {
      expect(text, script).toContain(`scripts/ci/${script}`);
    }
    expect(text).toMatch(/docker compose --env-file \.env-orbit \$COMPOSE_FILES build orbit-oidc orbit-dkim-dns orbit-greenmail/u);
  });

  it("caps the suite at 25 minutes inside a 33-minute job, the quarantine run at 8; nothing is raised (point 15)", () => {
    expect(smoke).toMatch(/^ {2}timeout: 33m\s*$/mu);
    expect(commands(smoke)).toMatch(/timeout -k 30s 25m bash scripts\/test-frontend\.sh \|\|/u);
    expect(commands(smoke)).toMatch(/timeout -k 30s 8m bash scripts\/test-frontend\.sh --quarantine/u);
    expect(commands(smoke)).not.toMatch(/\b(35|43)m\b/u);
    // The comment above the timeout no longer states the old pair.
    const comment = smoke.slice(0, smoke.indexOf("  timeout:")).split("\n").filter((line) => /^ {2}#/u.test(line)).join("\n");
    expect(comment).not.toMatch(/\b(35|43)m\b/u);
    // #2165: smoke_webkit's pair is 12m and 20m.
    expect(blocks.get("smoke_webkit")).toMatch(/^ {2}timeout: 20m\s*$/mu);
  });

  it("names each chunk's artefact differently, so a job that downloads both keeps both reports (point 16)", () => {
    const artifacts = smoke.slice(smoke.indexOf("\n  artifacts:\n"));
    const name = /^ {4}name: (.+)$/mu.exec(artifacts)?.[1];
    expect(name, "smoke's artifacts have a name").toBeDefined();
    expect(name).toMatch(/\$\{?CI_NODE_INDEX\}?/u);
  });
});

describe("the chunk comes from the pipeline, and the quarantine run is the gate's chunk (#2166 points 2 and 11)", () => {
  it("sets no ORBIT_E2E_CHUNK in the job: each chunk reads GitLab's CI_NODE_INDEX and CI_NODE_TOTAL", () => {
    expect(smoke).toMatch(/\n {2}variables:\n/u);
    expect(commands(smoke)).not.toMatch(/ORBIT_E2E_CHUNK/u);
  });

  it("runs the gate and the quarantine run through the same script with no per-run chunk variable", () => {
    const runs = commands(smoke).split("\n").filter((line) => /bash scripts\/test-frontend\.sh/u.test(line));
    expect(runs, "the gate run and the quarantine run").toHaveLength(2);
    for (const line of runs) expect(line, line).not.toMatch(/(ORBIT_E2E_CHUNK|CI_NODE_(INDEX|TOTAL))=/u);
  });

  it("is a script that neither unsets nor sets the chunk between the runs", () => {
    const script = readFileSync(repo("scripts/test-frontend.sh"), "utf8").split("\n").filter((line) => !/^\s*#/u.test(line)).join("\n");
    expect(script.length, "scripts/test-frontend.sh was read").toBeGreaterThan(500);
    expect(script).not.toMatch(/(unset|env -u)[^\n]*(ORBIT_E2E_CHUNK|CI_NODE_)/u);
    expect(script).not.toMatch(/(ORBIT_E2E_CHUNK|CI_NODE_(INDEX|TOTAL))=/u);
  });
});

describe("the early image fetch (#2166 point 17)", () => {
  // Structural: where the steps stand. The failure path (a failed fetch fails the job at the wait,
  // with the fetch's output in the log) is not run here; it needs the stack's images.
  const steps = scriptSteps(smoke);
  const at = (pattern, from = 0) => {
    const found = steps.findIndex((step, index) => index >= from && pattern.test(step));
    return found;
  };

  it("starts fetching before the test services are built", () => {
    const build = at(/build orbit-oidc orbit-dkim-dns orbit-greenmail/u);
    expect(build, "the build step").toBeGreaterThan(-1);
    const fetch = at(/\bpull\b/u);
    expect(fetch, "a step that fetches the stack's images").toBeGreaterThan(-1);
    expect(fetch, "before the build").toBeLessThan(build);
    expect(steps[fetch], "in the background, with its output kept").toMatch(/&\s*($|\n)|&\s*\n|\bnohup\b/u);
  });

  it("waits for that fetch before the stack starts, and says what the fetch printed when it failed", () => {
    const build = at(/build orbit-oidc orbit-dkim-dns orbit-greenmail/u);
    const start = at(/start-acceptance-stack\.sh/u);
    const wait = at(/\bwait\b/u, build);
    expect(wait, "a wait after the build").toBeGreaterThan(-1);
    expect(wait, "before the stack starts").toBeLessThan(start);
    expect(steps[wait], "the wait fails the job and prints the fetch's output").toMatch(/wait[^\n]*\|\||\bexit\b/u);
    expect(steps[wait]).toMatch(/\bcat\b|\btail\b|\bsed\b|\bnl\b/u);
  });

  it("runs the background fetch under `timeout -k 30s 10m`, and a fetch that hits it fails the job with its log printed", () => {
    const fetch = at(/\bpull\b/u);
    expect(fetch).toBeGreaterThan(-1);
    expect(steps[fetch], "the fetch is bounded").toMatch(/timeout -k 30s 10m[^\n]*\bpull\b/u);
    // timeout exits 124 (or 137 after the kill), which is non-zero, so the wait fails the job and prints the log.
    const build = at(/build orbit-oidc orbit-dkim-dns orbit-greenmail/u);
    const wait = at(/\bwait\b/u, build);
    expect(steps[wait], "a failed or timed-out fetch fails the job").toMatch(/wait[^\n]*\|\||\bexit\b/u);
    expect(steps[wait], "and prints what the fetch logged").toMatch(/\bcat\b|\btail\b|\bsed\b|\bnl\b/u);
  });

  it("does not fetch what the job builds: the three test services", () => {
    const fetch = at(/\bpull\b/u);
    expect(fetch).toBeGreaterThan(-1);
    expect(steps[fetch]).not.toMatch(/orbit-oidc|orbit-dkim-dns|orbit-greenmail/u);
  });
});

describe("what depends on the job (#2166 points 18 and 20)", () => {
  it("records and reads its evidence under the chunk's own job name (CI_JOB_NAME), written last", () => {
    const steps = scriptSteps(smoke);
    expect(steps, "the reuse gate").toContain("*reuse_gate");
    expect(steps).toContain("*reuse_evidence");
    expect(ci).toMatch(/reuse-evidence\.sh "\$CI_JOB_NAME"/u);
    expect(ci).toMatch(/reuse-gate\.sh "\$CI_JOB_NAME"/u);
  });

  it("is waited for as `smoke`, which GitLab reads as both chunks, and no job waits for one chunk alone", () => {
    const waiting = [...blocks].filter(([, block]) => /- job: smoke\n/u.test(block));
    expect(waiting.length, "a needs list names smoke").toBeGreaterThan(0);
    for (const [name, block] of waiting) {
      const entry = /- job: smoke\n((?: {8,}[^\n]*\n)*)/u.exec(block)[1];
      expect(entry, `${name}: the wait on smoke is not narrowed to a matrix`).not.toMatch(/parallel|matrix/u);
    }
    expect(ci).not.toMatch(/job: smoke \d+\/\d+/u);
    expect(ci).not.toMatch(/^\s*- smoke \d+\/\d+/mu);
  });
});

describe("what #2166 leaves alone (points 21 to 24)", () => {
  it("keeps smoke's rules, needs, lane, Chromium engine and retry settings as they were", () => {
    expect(smoke).toMatch(/^ {2}rules: \*smoke_rules\s*$/mu);
    expect(smoke).toMatch(/^ {2}needs: \*needs_gated_image_checked\s*$/mu);
    expect(commands(smoke)).toMatch(/orbit_lane_admits smoke \|\| exit 0/u);
    expect(smoke).toMatch(/^ {4}ORBIT_E2E_ENGINES: chromium\s*$/mu);
    expect(commands(smoke)).not.toMatch(/--retries|--workers|retry:/u);
    expect(smoke).toMatch(/\n {2}allow_failure:\n {4}exit_codes:\n {6}- 3\n/u);
  });

  it("describes smoke as two chunks, not one job, in the pipeline's own comments and in docs/releasing.md (point 24)", () => {
    const start = ci.search(/^smoke:/mu);
    const header = ci.slice(ci.lastIndexOf("\n\n", start), start) + smoke.slice(0, smoke.indexOf("  script:"));
    expect(header).toMatch(/chunk|1\/2|two stacks/iu);
    const releasing = readFileSync(repo("docs/releasing.md"), "utf8");
    expect(releasing).toMatch(/smoke[^\n]{0,80}(two chunks|chunks|1\/2)|(two chunks|chunks)[^\n]{0,80}smoke/iu);
  });
});
