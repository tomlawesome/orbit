import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { OTHER_EVENTS, verdictOf } from "../test-support/ci-simulate.mjs";
import { effectiveRules, jobBlock, ruleEntries, readCi } from "../test-support/gitlab-ci.mjs";

/*
 * #1231, architecture ruling 2026-11-27: the publish rehearsal is one job,
 * `publish_rehearsal`, that runs the real publish scripts end to end against a
 * disposable loopback registry and a throwaway key. It runs on merge request
 * pipelines only (into `preview` and `hotfix/*` always; into `dev` only when
 * the publish path changed) and never on a push, so it never sits in the
 * pipeline that publishes. The publish path is one shared list,
 * `*publish_path`, used by this job and by `build_launcher_branch`.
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
// to dev, BACKMERGE_EMPTY on an empty back-merge).
const verdict = (env, job = JOB) => verdictOf(effectiveRules(job, ci, templates), env);
const PUSH_TO = {
  preview: OTHER_EVENTS.pushPreview,
  "hotfix/*": OTHER_EVENTS.pushHotfix,
  dev: { ...OTHER_EVENTS.pushDev, DEV_LANDING: "true" },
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

  it("does not run by itself on a merge request into dev when the publish path did not change", () => {
    // `manual` (a button, allowed to fail) is not running by itself.
    expect(verdict({ ...OTHER_EVENTS.mrIntoDev, EMPTY_DIFF: "true" })).not.toBe("run");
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

  it("runs the real publish scripts in the ruled order", () => {
    const script = block();
    const ordered = [
      "docker load",
      "scripts/ci/publish-image.sh",
      "scripts/ci/gitlab-record-tested-image.sh",
      "generate-key-pair",
      "scripts/ci/attest-tested-image.sh",
      "scripts/ci/read-launcher-pin.sh",
      "scripts/ci/write-release-manifest.sh",
      "scripts/ci/sign-release-manifest.sh",
      "scripts/ci/publish-channel.sh",
    ];
    let from = 0;
    for (const step of ordered) {
      const found = script.indexOf(step, from);
      expect(found, `${step} missing or out of order`).toBeGreaterThanOrEqual(0);
      from = found + step.length;
    }
  });

  it("publishes in rehearsal mode, against a loopback registry, trusting only the throwaway public key", () => {
    const script = block();
    expect(script).toContain("ORBIT_PUBLISH_REHEARSAL=true");
    expect(script).toContain("ORBIT_REHEARSAL_PUBLIC_KEY=");
    expect(script).toContain("CI_REGISTRY_IMAGE=");
    expect(script).toMatch(/127\.0\.0\.1|localhost/u);
    expect(script).not.toContain("ORBIT_PUBLISH_DRY_RUN");
    expect(script).not.toContain("COSIGN_PUBLIC_KEY");
  });

  it("fakes CI_COMMIT_BRANCH=preview for exactly two scripts: the manifest writer and publish-channel", () => {
    expect(block().match(/CI_COMMIT_BRANCH=preview/gu)).toHaveLength(2);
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
