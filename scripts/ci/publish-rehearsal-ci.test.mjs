import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { BATCH_EVENTS, OTHER_EVENTS, verdictOf } from "../test-support/ci-simulate.mjs";
import { effectiveRules, jobBlock, ruleEntries, readCi } from "../test-support/gitlab-ci.mjs";

/*
 * #1231, architecture ruling 2026-11-27 and its amendment (same day): the publish rehearsal is one job,
 * `publish_rehearsal`, that runs the real publish scripts end to end against a
 * disposable loopback registry and a throwaway key. It runs on merge request
 * pipelines only (into `preview` and `hotfix/*` always; into `dev` only when
 * the publish path changed) and never on a push, so it never sits in the
 * pipeline that publishes. The publish path is one shared list,
 * `*publish_path`, used by this job and by `build_launcher_branch`.
 *
 * Amendment A: never on a merge request into batch-a or batch-b (no image is
 * built there). Amendment B: no `when: manual` fallback; wherever the job is
 * present, build_image and build_launcher_branch are present too.
 *
 * Same shape as the other CI rule tests (dev-landing-ci.test.mjs): the rules
 * are read from .gitlab-ci.yml and its pinned templates and simulated with
 * ci-simulate.mjs. The simulator counts a `changes:` rule as matched unless
 * the event says EMPTY_DIFF, so "the publish path changed" is the default
 * event and EMPTY_DIFF is "it did not". Whether the list itself is the right
 * one is read from the text.
 *
 * What a unit test cannot prove, and the first real run of the job does: that
 * the scripts run green against a real registry and a real cosign, and that
 * the job's `needs` resolve in a real merge request pipeline.
 */
const JOB = "publish_rehearsal";
const ci = readCi();
const landing = readFileSync(new URL("../test-support/fixtures/dev-landing-v1-ci-template.yml", import.meta.url), "utf8");
const backmerge = readFileSync(new URL("../test-support/fixtures/backmerge-skip-v1-ci-template.yml", import.meta.url), "utf8");
const templates = [landing, backmerge];

// Variables the workflow:rules would set for the event (DEV_LANDING on a push
// to dev, BATCH_INTAKE on a merge request into a batch, BACKMERGE_EMPTY on an
// empty back-merge) are added by `withVariables`.
const verdict = (env, job = JOB) => verdictOf(effectiveRules(job, ci, templates), env);
const withVariables = (env) => {
  const batch = env.CI_PIPELINE_SOURCE === "merge_request_event" && /^batch-[ab]$/u.test(env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME ?? "");
  const landing = env.CI_PIPELINE_SOURCE === "push" && env.CI_COMMIT_BRANCH === "dev";
  return { ...env, ...(batch ? { BATCH_INTAKE: "true" } : {}), ...(landing ? { DEV_LANDING: "true" } : {}) };
};
const EVENTS = Object.entries({ ...OTHER_EVENTS, ...BATCH_EVENTS }).map(([name, env]) => [name, withVariables(env)]);
const PUSH_TO = {
  preview: OTHER_EVENTS.pushPreview,
  "hotfix/*": OTHER_EVENTS.pushHotfix,
  dev: withVariables(OTHER_EVENTS.pushDev),
  main: OTHER_EVENTS.pushMain,
};

// The shared list: the lines after the first `&publish_path` anchor.
function publishPath(text = ci) {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => /&publish_path\b/u.test(line));
  if (at === -1) return null;
  const items = [];
  for (const line of lines.slice(at + 1)) {
    if (/^\s*(#.*)?$/u.test(line)) continue;
    const item = /^\s*-\s+"?([^"#\s]+)"?\s*(#.*)?$/u.exec(line);
    if (!item) break;
    items.push(item[1]);
  }
  return items;
}

const PUBLISH_PATH = [
  ".gitlab-ci.yml",
  "scripts/ci/**/*",
  "scripts/release-metadata-patterns.sh",
  "scripts/supply-chain-policy.mjs",
  ".github/supply-chain-policy.json",
  "launcher/pin.json",
  "cosign.pub",
  "scripts/install.sh",
  "scripts/get-orbit.sh",
  "Dockerfile",
];

describe("publish_rehearsal never runs on a push (#1231)", () => {
  for (const [branch, env] of Object.entries(PUSH_TO)) {
    it(`is absent from a push pipeline on ${branch}`, () => {
      expect(verdict(env)).toBe("never");
    });
  }

  it("is in no push pipeline and no scheduled pipeline, on any branch", () => {
    const sourced = EVENTS.filter(([, env]) => ["push", "schedule"].includes(env.CI_PIPELINE_SOURCE));
    expect(sourced.length).toBeGreaterThanOrEqual(12);
    for (const [name, env] of sourced) expect(verdict(env), name).toBe("never");
  });

  it("is absent from every scheduled pipeline", () => {
    const schedules = Object.entries(OTHER_EVENTS).filter(([name]) => name.startsWith("schedule"));
    expect(schedules.length).toBeGreaterThan(5);
    for (const [name, env] of schedules) expect(verdict(env), name).toBe("never");
  });

  it("is absent from an empty back-merge, like every full-pipeline job", () => {
    expect(verdict({ ...OTHER_EVENTS.backMergePreviewIntoDevEmpty, BACKMERGE_EMPTY: "true" })).toBe("never");
  });
});

describe("publish_rehearsal runs on merge requests (#1231)", () => {
  it("runs on a merge request into preview", () => {
    expect(verdict(OTHER_EVENTS.mrIntoPreview)).toBe("run");
  });

  it("runs on a merge request into preview even when the publish path did not change", () => {
    expect(verdict({ ...OTHER_EVENTS.mrIntoPreview, EMPTY_DIFF: "true" })).toBe("run");
  });

  it("runs on a merge request into hotfix/*", () => {
    expect(verdict(OTHER_EVENTS.mrIntoHotfix)).toBe("run");
  });

  it("runs on a merge request into dev when the publish path changed", () => {
    expect(verdict(OTHER_EVENTS.mrIntoDev)).toBe("run");
  });

  it("is absent from a merge request into dev when the publish path did not change", () => {
    expect(verdict({ ...OTHER_EVENTS.mrIntoDev, EMPTY_DIFF: "true" })).toBe("never");
  });

  it("starts its rules with the same skips as the other full-pipeline jobs, in the ruled order", () => {
    const [first, second, third, fourth, fifth] = ruleEntries(JOB, ci);
    expect(first).toEqual({ reference: [".dev-landing", "job_rule"] });
    expect(second).toEqual({ reference: [".backmerge-skip", "job_rule"] });
    expect(third).toEqual({ alias: "batch_intake_skip" });
    expect(fourth).toEqual({ alias: "not_on_main_push" });
    expect(fifth).toEqual({ alias: "not_scheduled" });
  });
});

describe("publish_rehearsal and the merge requests into a batch (amendment A)", () => {
  for (const [name, env] of Object.entries(BATCH_EVENTS)) {
    it(`is absent from ${name}`, () => {
      expect(verdict(withVariables(env))).toBe("never");
    });
  }

  it("is absent from a merge request into a batch even when the publish path changed", () => {
    expect(verdict(withVariables(BATCH_EVENTS.mrIntoBatchA))).toBe("never");
    expect(verdict(withVariables(BATCH_EVENTS.mrIntoBatchB))).toBe("never");
  });

  it("is present on the merge request that carries a batch into dev", () => {
    expect(verdict(OTHER_EVENTS.mrFromBatchIntoDev)).toBe("run");
    expect(verdict(OTHER_EVENTS.mrFromBatchBIntoDev)).toBe("run");
  });
});

describe("publish_rehearsal has no manual fallback, and never outlives its needs (amendment B)", () => {
  it("has no rule with `when: manual`, and no rule without an `if`", () => {
    const rules = effectiveRules(JOB, ci, templates);
    expect(rules.filter((rule) => rule.when === "manual")).toEqual([]);
    expect(rules.filter((rule) => rule.if === undefined)).toEqual([]);
    expect(jobBlock(JOB, ci)).not.toMatch(/when:\s*manual/u);
  });

  it("is never a manual job, in any simulated pipeline", () => {
    for (const [name, env] of EVENTS) expect(verdict(env), name).not.toBe("manual");
  });

  it("wherever it is present, build_image and build_launcher_branch are present too", () => {
    const present = EVENTS.filter(([, env]) => verdict(env) !== "never");
    expect(present.length).toBeGreaterThan(2);
    for (const [name, env] of present) {
      expect(verdict(env, "build_image"), `${name}: build_image`).not.toBe("never");
      expect(verdict(env, "build_launcher_branch"), `${name}: build_launcher_branch`).not.toBe("never");
    }
  });

  // The cover the coordinator named, each event with and without a changed publish path.
  const COVER = {
    "a merge request into preview": OTHER_EVENTS.mrIntoPreview,
    "a merge request into hotfix/x": OTHER_EVENTS.mrIntoHotfix,
    "a merge request into dev that changes the publish path": OTHER_EVENTS.mrIntoDev,
    "a merge request into dev that does not": { ...OTHER_EVENTS.mrIntoDev, EMPTY_DIFF: "true" },
    "a merge request into a batch": withVariables(BATCH_EVENTS.mrIntoBatchA),
    "a push to preview": OTHER_EVENTS.pushPreview,
    "a push to hotfix/x": OTHER_EVENTS.pushHotfix,
    "a schedule": OTHER_EVENTS.scheduleRenovate,
  };
  for (const [name, env] of Object.entries(COVER)) {
    for (const empty of [false, true]) {
      const event = empty ? { ...env, EMPTY_DIFF: "true" } : env;
      it(`${name}${empty ? " (empty diff)" : ""}: the job is present only with both of its needs`, () => {
        const job = verdict(event);
        if (job === "never") return;
        expect(["merge_request_event"], name).toContain(event.CI_PIPELINE_SOURCE);
        expect(verdict(event, "build_image"), "build_image").not.toBe("never");
        expect(verdict(event, "build_launcher_branch"), "build_launcher_branch").not.toBe("never");
      });
    }
  }

  it("build_launcher_branch runs on a merge request into hotfix/*, whether or not any file changed", () => {
    expect(verdict(OTHER_EVENTS.mrIntoHotfix, "build_launcher_branch")).toBe("run");
    expect(verdict({ ...OTHER_EVENTS.mrIntoHotfix, EMPTY_DIFF: "true" }, "build_launcher_branch")).toBe("run");
  });

  it("build_launcher_branch still runs on a merge request into preview whether or not any file changed", () => {
    expect(verdict({ ...OTHER_EVENTS.mrIntoPreview, EMPTY_DIFF: "true" }, "build_launcher_branch")).toBe("run");
  });
});

describe("the shared publish path list (#1231)", () => {
  it("is one anchor, `publish_path`, holding the files the ruling names", () => {
    const list = publishPath();
    expect(list, "no &publish_path anchor in .gitlab-ci.yml").not.toBeNull();
    for (const entry of PUBLISH_PATH) expect(list, entry).toContain(entry);
    expect(ci.match(/&publish_path\b/gu)).toHaveLength(1);
  });

  it("is the `changes: paths:` of publish_rehearsal's merge request rule", () => {
    expect(jobBlock(JOB, ci)).toMatch(/changes:\s*\n\s*paths:\s*\*publish_path\b/u);
  });

  it("is also used by build_launcher_branch, so the archives exist whenever the rehearsal runs", () => {
    // build_launcher_branch's own rules or the shared list it aliases.
    const text = `${jobBlock("build_launcher_branch", ci)}\n${jobBlock(".launcher_branch_rules", ci)}`;
    expect(text).toMatch(/\*publish_path\b/u);
    expect(ci.match(/\*publish_path\b/gu).length).toBeGreaterThanOrEqual(2);
  });
});

describe("the publish_rehearsal job (#1231)", () => {
  const block = () => jobBlock(JOB, ci);

  it("is a publish-stage job on the dind runner, with a 15 minute timeout and no `interruptible: false`", () => {
    expect(block()).toMatch(/^ {2}stage: publish\s*$/mu);
    expect(block()).toMatch(/^ {2}extends: \.dind\s*$/mu);
    expect(block()).toMatch(/^ {2}timeout: 15m\s*$/mu);
    expect(block()).not.toMatch(/interruptible:\s*false/u);
  });

  it("needs the built image and the launcher archives, and the SBOM job when it ran", () => {
    expect(block()).toMatch(/- job: build_image\s*\n\s*artifacts: true/u);
    expect(block()).toMatch(/- job: build_launcher_branch\s*\n\s*artifacts: true/u);
    expect(block()).toMatch(/- job: supply_chain_image\s*\n\s*artifacts: true\s*\n\s*optional: true/u);
  });

  it("reaches no key and no token: no orbit-signing tag, no environment, no signing mount", () => {
    expect(block()).not.toContain("orbit-signing");
    expect(block()).not.toMatch(/^ {2}environment:/mu);
    expect(block()).not.toContain("/etc/orbit-signing");
  });

  // Amendment: scripts/ci/publish-rehearsal.sh stays and holds the six steps;
  // they are driven by scripts/ci/publish-rehearsal.test.mjs, not by this text.
  it("has one script line: scripts/ci/publish-rehearsal.sh", () => {
    const lines = block().split("\n");
    const at = lines.findIndex((line) => /^ {2}script:\s*$/u.test(line));
    expect(at, "no own `script:` in publish_rehearsal").toBeGreaterThanOrEqual(0);
    const items = [];
    for (const line of lines.slice(at + 1)) {
      if (/^\s*(#.*)?$/u.test(line)) continue;
      if (/^ {2}\S/u.test(line)) break;
      if (/^ {4}- /u.test(line)) items.push(line.trim());
    }
    expect(items).toHaveLength(1);
    expect(items[0]).toMatch(/^- (?:bash )?(?:\.\/)?scripts\/ci\/publish-rehearsal\.sh\b/u);
  });

  it("sets no rehearsal variable itself: the script does", () => {
    expect(block()).not.toContain("ORBIT_PUBLISH_DRY_RUN");
    expect(block()).not.toContain("COSIGN_PUBLIC_KEY");
    expect(block()).not.toContain("CI_COMMIT_BRANCH=preview");
  });

  it("keeps the throwaway key out of artifacts", () => {
    const artifacts = /^ {2}artifacts:\n((?: {4}.*\n?)+)/mu.exec(block())?.[1] ?? "";
    expect(artifacts).not.toMatch(/cosign|\.key|\.pub/u);
  });
});

describe("what the ruling removes (#1231)", () => {
  it("builds no tag-nothing dry-run flag into the pipeline", () => {
    expect(ci).not.toContain("ORBIT_PUBLISH_DRY_RUN");
  });

  it("creates no COSIGN_PUBLIC_KEY anywhere in the pipeline: the release key is the committed cosign.pub", () => {
    expect(ci).not.toContain("COSIGN_PUBLIC_KEY");
  });
});
