import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import * as readiness from "../release-readiness.mjs";
import { BATCH_EVENTS, OTHER_EVENTS, pipelineOf } from "../test-support/ci-simulate.mjs";
import { jobBlock, jobBlocks, jobNamesOf, readCi, ruleEntries } from "../test-support/gitlab-ci.mjs";

/*
 * #2160: agent-infra's shared release-record check, as a job of its own beside
 * `release_readiness`. The template is not in this repository, so these tests
 * read what this file pins, passes in and overrides; the rules are simulated,
 * like release-readiness-ci.test.mjs.
 */
// Each simulated pipeline reads the whole CI file: allow for it.
vi.setConfig({ testTimeout: 120_000 });

const ci = readCi();
const templates = [
  readFileSync(new URL("../test-support/fixtures/backmerge-skip-v3-ci-template.yml", import.meta.url), "utf8"),
  readFileSync(new URL("../test-support/fixtures/dev-landing-v1-ci-template.yml", import.meta.url), "utf8"),
];
const TEMPLATE = "scripts/release-record/ci-template.yml";
const unquoted = (value) => value.replace(/\s+#.*$/u, "").trim().replace(/^(["'])(.*)\1$/u, "$2");

/** The include of the shared template: { project, ref, file, inputs: {...} }, or undefined. */
function recordInclude() {
  const entries = (jobBlocks(ci).get("include") ?? "").split(/^ {2}- /mu).slice(1).map((entry) => {
    const found = { inputs: {} };
    for (const line of `    ${entry}`.split("\n")) {
      const [, indent, key, value] = /^( {4}| {6})(\w+): (.+)$/u.exec(line) ?? [];
      if (key) (indent.length === 4 ? found : found.inputs)[key] = unquoted(value);
    }
    return found;
  });
  const matching = entries.filter((entry) => entry.file === TEMPLATE);
  expect(matching, `includes of ${TEMPLATE} in .gitlab-ci.yml`).toHaveLength(1);
  return matching[0];
}

describe("the include of the shared release-record template (#2160)", () => {
  it("T27: the job, its input and the readiness script are pinned to one commit", () => {
    const include = recordInclude();
    expect(include.project).toBe("ai/agent-infra");
    expect(include.ref).toMatch(/^[0-9a-f]{40}$/u);
    expect(include.inputs.sha).toBe(include.ref);
    expect(readiness.RELEASE_RECORD_COMMIT).toBe(include.ref);
  });

  it("T28: passes the guide's heading, the version command that fetches tags first, and the policy job off", () => {
    const { sha: _sha, ...inputs } = recordInclude().inputs;
    expect(inputs).toEqual({
      steps: "What you do, in short",
      policy: "off",
      version_command: "git fetch --quiet --tags origin && node scripts/calculate-version.mjs --channel preview",
    });
    // Nothing here turns the policy job back on by defining it.
    expect(jobNamesOf(ci)).not.toContain("release-record-policy");
  });

  describe("T29: the heading the check is told to read", () => {
    const guide = readFileSync(new URL("../../docs/releasing.md", import.meta.url), "utf8").split("\n");
    const headingAt = (heading) => guide.flatMap((line, index) => (line === `## ${heading}` ? [index] : []));

    it("is in the guide once, with steps numbered 1 to N", () => {
      const found = headingAt("What you do, in short");
      expect(found).toHaveLength(1);
      const section = guide.slice(found[0] + 1);
      const end = section.findIndex((line) => /^##? /u.test(line));
      const steps = section.slice(0, end).flatMap((line) => /^(\d+)\. /u.exec(line)?.[1] ?? []);
      expect(steps.length).toBeGreaterThan(0);
      expect(steps).toEqual(steps.map((_step, index) => String(index + 1)));
    });

    it("is the steps input", () => {
      expect(headingAt(recordInclude().inputs.steps)).toHaveLength(1);
    });
  });
});

describe("when release-record runs (#2160)", () => {
  const mr = (source, target, extra = {}) => ({
    CI_PIPELINE_SOURCE: "merge_request_event",
    CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: source,
    CI_MERGE_REQUEST_TARGET_BRANCH_NAME: target,
    ...extra,
  });
  const PROMOTIONS = { "dev into preview": mr("dev", "preview"), "preview into main": mr("preview", "main") };
  const { mrIntoPreview: _preview, mrIntoMain: _main, ...others } = { ...OTHER_EVENTS, ...BATCH_EVENTS };
  const NOT_THERE = {
    "a hotfix into preview": mr("hotfix/x", "preview"),
    "another branch into preview": mr("feature/x", "preview"),
    "a release branch into preview": mr("release/v1.2.3", "preview"),
    "a hotfix into main": mr("hotfix/x", "main"),
    "a release branch into dev": mr("release/v1.2.3", "dev"),
    "a release branch into batch-a": mr("release/v1.2.3", "batch-a"),
    // Every other merge request, push, tag, schedule and manual pipeline, the back-merges among them.
    ...others,
  };
  /** The job's verdict, held to release_readiness's on the same event. */
  function verdict(env) {
    // Without this, a job that is not defined would pass every "does not run" row.
    expect(jobNamesOf(ci)).toContain("release-record");
    const jobs = pipelineOf(env, ci, templates).jobs ?? {};
    expect(jobs["release-record"]).toBe(jobs.release_readiness);
    return jobs["release-record"];
  }

  it.each(Object.entries(PROMOTIONS))("T30: runs on %s", (_name, env) => {
    expect(verdict(env)).toBe("run");
  });

  it.each(Object.entries(NOT_THERE))("T30: does not run on %s", (_name, env) => {
    expect(verdict(env)).toBeUndefined();
  });

  it("T30: has release_readiness's rule list, entry for entry", () => {
    expect(ruleEntries("release_readiness", ci).length).toBeGreaterThan(0);
    expect(ruleEntries("release-record", ci)).toEqual(ruleEntries("release_readiness", ci));
  });
});

describe("what this file sets on the release-record job (#2160)", () => {
  it("T31: waits for nothing, has the full history, and runs on the pinned image that holds git and node", () => {
    const block = jobBlock("release-record", ci);
    expect(block).toMatch(/^ {2}needs: \[\]\s*$/mu);
    // Anything less makes the template fetch without file contents into a checkout the runner reuses.
    expect(block).toMatch(/^ {2}variables:\n(?: {4}.*\n)*? {4}GIT_DEPTH: "?0"?\s*$/mu);
    expect(block).toMatch(/^ {2}image:\n(?: {4}.*\n)*? {4}name: \$NODE_IMAGE\s*$/mu);
    // The full Debian image: the slim and alpine ones have no git.
    expect(ci).toMatch(/^ {2}NODE_IMAGE: node:\d+-bookworm@sha256:[0-9a-f]{64}\s*$/mu);
  });

  it("T31: leaves the script to the template, and adds none before or after it", () => {
    expect(jobBlock("release-record", ci)).not.toMatch(/^ {2}(?:script|before_script|after_script):/mu);
  });
});
