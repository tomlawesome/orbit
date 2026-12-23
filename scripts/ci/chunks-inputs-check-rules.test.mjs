import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { pipelineOf } from "../test-support/ci-simulate.mjs";
import { jobNamesOf, readCi } from "../test-support/gitlab-ci.mjs";

/*
 * ai/orbit#2128 (gate-2 review): `chunks_inputs_check` holds every chunk job to
 * the manifest, so it must run in every pipeline in which any chunk job in
 * ci/chunks-jobs.yml runs. Otherwise a stale manifest could reach a batch
 * unchecked. The node chunks also run on a batch-intake merge request and on
 * the nightly schedule; the docker and integration chunks do not.
 *
 * Rules are evaluated by the shared simulator (scripts/test-support/ci-simulate.mjs),
 * with `!reference` resolved against the agent-infra template fixtures, as
 * batch-intake-ci.test.mjs does.
 */
const ci = readCi();
const templates = [
  readFileSync(new URL("../test-support/fixtures/backmerge-skip-v3-ci-template.yml", import.meta.url), "utf8"),
  readFileSync(new URL("../test-support/fixtures/dev-landing-v1-ci-template.yml", import.meta.url), "utf8"),
];
// Since step 3 the chunk jobs run in the child pipeline of `chunks:run`; in the main
// pipeline the jobs that stand for them are `chunks:plan` and `chunks:run`.
const CHUNK_JOBS = ["chunks:plan", "chunks:run"];

const mr = (source, target, extra = {}) => ({
  CI_PIPELINE_SOURCE: "merge_request_event",
  CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: source,
  CI_MERGE_REQUEST_TARGET_BRANCH_NAME: target,
  ...extra,
});
const push = (branch) => ({ CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: branch });

const CONTEXTS = {
  "batch-intake merge request into batch-a": mr("feature/x", "batch-a", { BATCH_INTAKE: "true" }),
  "batch-intake merge request into batch-b": mr("feature/x", "batch-b", { BATCH_INTAKE: "true" }),
  "nightly schedule (ORBIT_NIGHTLY_BROWSERS=true)": { CI_PIPELINE_SOURCE: "schedule", CI_COMMIT_BRANCH: "dev", ORBIT_NIGHTLY_BROWSERS: "true" },
  "ordinary merge request into dev": mr("feature/x", "dev"),
  "push to preview": push("preview"),
  "push to main": push("main"),
  "plain schedule without the nightly variable": { CI_PIPELINE_SOURCE: "schedule", CI_COMMIT_BRANCH: "dev" },
  "hotfix merge request into preview": mr("hotfix/1.2.3", "preview", { HOTFIX_PREVIEW_MR: "true" }),
};

describe("chunks_inputs_check runs wherever a chunk job runs (#2128)", () => {
  it("finds the chunk jobs and the check", () => {
    for (const name of CHUNK_JOBS) expect(jobNamesOf(ci), name).toContain(name);
    expect(jobNamesOf(ci)).toContain("chunks_inputs_check");
  });

  for (const [context, env] of Object.entries(CONTEXTS)) {
    it(`${context}: the check runs if any chunk job runs`, () => {
      const { pipeline, jobs = {} } = pipelineOf(env, ci, templates);
      if (!pipeline) return;
      const running = CHUNK_JOBS.filter((name) => name in jobs);
      if (running.length === 0) return;
      expect(
        "chunks_inputs_check" in jobs,
        `chunk jobs run (${running.slice(0, 3).join(", ")}${running.length > 3 ? ", ..." : ""}) but chunks_inputs_check does not`,
      ).toBe(true);
    });
  }
});
