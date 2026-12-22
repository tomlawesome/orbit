import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { BATCH_EVENTS, OTHER_EVENTS, pipelineOf, workflowOf } from "../test-support/ci-simulate.mjs";
import { effectiveRules, jobBlock, jobNamesOf, readCi } from "../test-support/gitlab-ci.mjs";
import { stripBatchIntake } from "../test-support/strip-batch-intake.mjs";

/*
 * #1720: a merge request into `batch-a` or `batch-b` runs only the quick
 * static checks. The batch reaches `dev` by a merge request that runs the full
 * pipeline after its audit, so the full run on each merge into a batch tested
 * code the audit then changes. Every other pipeline is unchanged.
 *
 * "Unchanged" is checked against the current file with the batch-intake rule
 * removed (scripts/test-support/strip-batch-intake.mjs), simulated the same way
 * (scripts/test-support/ci-simulate.mjs). So the comparison proves the rule
 * changes only batch-target merge requests, on whatever the file is today.
 */
const ci = readCi();
const templates = [
  readFileSync(new URL("../test-support/fixtures/backmerge-skip-v3-ci-template.yml", import.meta.url), "utf8"),
  readFileSync(new URL("../test-support/fixtures/dev-landing-v1-ci-template.yml", import.meta.url), "utf8"),
];
const withoutRule = stripBatchIntake(ci);
const before = Object.fromEntries(Object.entries(OTHER_EVENTS).map(([event, env]) => [event, pipelineOf(env, withoutRule, templates)]));

// The static checks: secret scan, private details, and the quarantine and
// flake check. Nothing that installs the app's dependencies, builds an image
// or starts a browser or a service.
const STATIC_CHECKS = ["flake_check", "gitleaks", "private-details"];

// #1776 (owner 14a): a batch merge request also runs the unit tests, and whatever
// they need. Since #2128 step 3 the unit tests run in the child pipeline of
// `chunks:run`, which `fast_coverage` needs, so its closure stands where `fast`'s
// did. Read from the file, so a changed `needs:` is followed.
function needsOf(name, text) {
  // A need on a job the file does not define has no needs of its own to follow.
  if (!jobNamesOf(text).includes(name)) return [];
  const block = jobBlock(name, text);
  const m = /^ {2}needs:\s*(\[\])?\s*\n((?: {4}.*\n?)*)/mu.exec(block);
  if (!m || m[1]) return [];
  return [...m[2].matchAll(/^ {4}- (?:job:\s*)?"?([\w.:-]+)"?\s*(?:#.*)?$/gmu)].map((x) => x[1]);
}
function closureOf(name, text, seen = new Set()) {
  for (const need of needsOf(name, text)) {
    if (!seen.has(need)) {
      seen.add(need);
      closureOf(need, text, seen);
    }
  }
  return seen;
}
const FAST_NEEDS = [...closureOf("fast_coverage", ci)];
// #1831: `fast_checks` is the static half of what `fast` was, so it runs here too.
// #1933: `fast_coverage` carries `fast`'s rules (it holds its floor check); on a
// batch merge request it sees a narrowed run and stops at once.
// #2128 gate 2: `chunks_inputs_check` runs wherever a chunk runs, so a stale
// chunk manifest cannot reach a batch unchecked.
// #2128: `test_image` too, but only when its Dockerfile changed (the simulated
// diff matches every path): the change is finished with the digests it pushes.
// Step 3: `chunks:plan` and `chunks:run` carry fast_coverage's rules, so they run too.
const BATCH_JOBS = [...new Set([...STATIC_CHECKS, "chunks_inputs_check", "chunks:plan", "fast_checks", "fast_coverage", "test_image", ...FAST_NEEDS])].sort();

describe("a merge request into a batch branch (#1720)", () => {
  for (const [event, env] of Object.entries(BATCH_EVENTS)) {
    it(`${event}: creates a pipeline, with the batch-intake variable set`, () => {
      const variables = workflowOf(env, ci, templates);
      expect(variables, "workflow:rules refused the pipeline; pipelines must succeed, so the MR could never merge").not.toBeNull();
      expect(variables).toMatchObject({ BATCH_INTAKE: "true" });
    });

    it(`${event}: runs exactly the static checks, the chunk run and what it needs, automatically (#1776, #2128)`, () => {
      expect(FAST_NEEDS, "fast_coverage needs classify").toContain("classify");
      expect(FAST_NEEDS, "fast_coverage needs the chunk run, which holds the unit tests").toContain("chunks:run");
      expect(FAST_NEEDS.filter((name) => name.startsWith("test:")), "no chunk job is in the main pipeline").toEqual([]);
      const { jobs } = pipelineOf(env, ci, templates);
      expect(Object.keys(jobs).sort()).toEqual(BATCH_JOBS);
      for (const name of BATCH_JOBS) expect(jobs[name], name).toBe("run");
    });
  }

  it("before #1720, the same merge request ran the full pipeline (the cost this removes)", () => {
    // A guard on the baseline's premise: without the rule, the batch target
    // falls through to the generic merge-request rules and gets everything.
    expect(Object.keys(before.mrIntoBatchLookalike.jobs).length).toBeGreaterThan(STATIC_CHECKS.length + 10);
    for (const [event, env] of Object.entries(BATCH_EVENTS)) {
      const full = pipelineOf(env, withoutRule, templates);
      expect(Object.keys(full.jobs).length, event).toBeGreaterThan(STATIC_CHECKS.length + 10);
    }
  });
});

describe("every other pipeline is as it is without the batch-intake rule (#1720)", () => {
  it("the baseline covers every simulated event and nothing else, and has no rule left", () => {
    expect(Object.keys(before).sort()).toEqual(Object.keys(OTHER_EVENTS).sort());
    expect(withoutRule).not.toMatch(/BATCH_INTAKE/u);
    expect(ci).toMatch(/BATCH_INTAKE/u);
  });

  for (const [event, env] of Object.entries(OTHER_EVENTS)) {
    // A push to dev starts the fast-check pipeline since #1737 (dev-landing-ci.test.mjs).
    if (event === "pushDev") continue;
    it(`${event}: same pipeline, same jobs, same verdicts`, () => {
      expect(pipelineOf(env, ci, templates)).toEqual(before[event]);
    });

    it(`${event}: the batch-intake variable is not set`, () => {
      const variables = workflowOf(env, ci, templates);
      expect(variables?.BATCH_INTAKE).toBeUndefined();
    });
  }
});

describe("the skip does not hang on the variable alone (#1720)", () => {
  // A pipeline variable BATCH_INTAKE=true set by hand on a merge request into
  // `dev` must not strip that pipeline's gate.
  it("a stray BATCH_INTAKE=true on a merge request into dev or a push to preview changes no job", () => {
    for (const event of ["mrIntoDev", "pushPreview", "mrIntoMain"]) {
      const env = { ...OTHER_EVENTS[event], BATCH_INTAKE: "true" };
      expect(pipelineOf(env, ci, templates), event).toEqual(before[event]);
    }
  });
});

describe("the static checks still run where they ran (#1720)", () => {
  it("each is a job in .gitlab-ci.yml with no dependency on a skipped job", () => {
    const names = jobNamesOf(ci);
    for (const name of STATIC_CHECKS) {
      expect(names, name).toContain(name);
      expect(effectiveRules(name, ci, templates).length, name).toBeGreaterThan(0);
      // `needs: []`: a need on a job the batch pipeline skips would fail
      // pipeline creation instead of skipping this one.
      expect(jobBlock(name, ci), name).toMatch(/^ {2}needs: \[\]\s*$/mu);
    }
  });
});

describe("the rule is documented (#1720)", () => {
  it("in .gitlab-ci.yml, beside the #113 rule", () => {
    const flat = ci.replace(/\s+/gu, " ");
    expect(flat).toMatch(/#1720/u);
    const at113 = ci.indexOf("ai/agent-infra#113");
    const at1720 = ci.indexOf("#1720");
    expect(flat).toMatch(/#1776/u);
    expect(at113).toBeGreaterThan(-1);
    expect(Math.abs(at1720 - at113), "the #1720 note sits beside the #113 rule").toBeLessThan(3000);
  });

  it("in docs/releasing.md: a batch merge request runs the static checks and the tests whose inputs changed (#1776, #2128)", () => {
    const page = readFileSync(new URL("../../docs/releasing.md", import.meta.url), "utf8");
    const doc = page.replace(/\s+/gu, " ");
    expect(doc).toMatch(/#1720/u);
    expect(doc).toMatch(/#1776/u);
    // Only the bullet about batch merge requests counts: the page names the chunks elsewhere too.
    const [bullet = ""] = /^- A merge request into `batch-a` or `batch-b` runs .*\n(?: {2}.*\n)*/mu.exec(page) ?? [];
    // Step 3: chunks of every kind run there when their inputs changed, in chunks:run's child pipeline.
    expect(bullet.replace(/\s+/gu, " ")).toMatch(/the tests whose inputs changed \(`chunks:plan`, `chunks:run`, `fast_coverage`; #2128\), with the `classify` job they need/u);
    expect(bullet, "no chunk is a job of the main pipeline").not.toMatch(/`test:(node|integration)/u);
    expect(bullet, "the `fast` job is gone").not.toContain("`fast`");
    expect(doc).toMatch(/`batch-a`/u);
    expect(doc).toMatch(/`batch-b`/u);
    for (const name of STATIC_CHECKS) expect(doc, name).toContain(`\`${name}\``);
  });
});
