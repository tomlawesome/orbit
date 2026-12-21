import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { BATCH_EVENTS, OTHER_EVENTS, evaluate, verdictOf } from "../test-support/ci-simulate.mjs";
import { effectiveRules, jobBlock, jobBlocks, jobNamesOf, ruleEntries, readCi } from "../test-support/gitlab-ci.mjs";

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
 * Amendment 2 (after the build review), points D and E: the job runs its own
 * Docker daemon in its own container (`.privileged_runner` and the
 * `*docker_in_job` block, in the `docker:...-dind` image the dind service
 * pins), and the three run rules are shared by publish_rehearsal, build_image
 * and build_launcher_branch, where they set ORBIT_BUILD_FOR_REHEARSAL so the
 * lane and reach guards do not stop the build.
 *
 * What a unit test cannot prove, and the first real run of the job does: that
 * the scripts run green against a real registry and a real cosign, and that
 * the job's `needs` resolve in a real merge request pipeline.
 */
const JOB = "publish_rehearsal";
const ci = readCi();
const landing = readFileSync(new URL("../test-support/fixtures/dev-landing-v1-ci-template.yml", import.meta.url), "utf8");
const backmerge = readFileSync(new URL("../test-support/fixtures/backmerge-skip-v3-ci-template.yml", import.meta.url), "utf8");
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


const BUILD_JOBS = ["build_image", "build_launcher_branch"];

// The rule that, in a build job, makes it build for the rehearsal. Written as a
// one-line mapping (`variables: { ORBIT_BUILD_FOR_REHEARSAL: "true" }`): the
// shared reader keeps no nested maps, so a block-style `variables:` reads as
// `true` and is not recognised here.
const carriesFlag = (rule) => /^\{\s*ORBIT_BUILD_FOR_REHEARSAL:\s*"true"\s*\}\s*(#.*)?$/u.test(String(rule?.variables ?? ""));
// The rule GitLab would take for an event: the first whose `if` holds (and whose `changes` matched).
const firstMatch = (rules, env) =>
  rules.find((rule) => (rule.if === undefined || evaluate(rule.if, env)) && !(rule.changes && env.EMPTY_DIFF === "true"));

// The `script:` items of a job as text, one per `- ` entry, taken from the job
// or, when it has none of its own, from the template it extends.
function scriptItems(block) {
  let text = block;
  if (!/^ {2}script:\s*$/mu.test(text)) {
    const parent = /^ {2}extends:\s*(\.\S+)\s*$/mu.exec(text)?.[1];
    if (parent === undefined) throw new Error("no script: and no single extends: in the job");
    text = jobBlock(parent, ci);
  }
  const lines = text.slice(text.search(/^ {2}script:\s*$/mu)).split("\n").slice(1);
  const items = [];
  let current = null;
  for (const line of lines) {
    if (/^ {2}\S/u.test(line)) break;
    if (/^ {4}- /u.test(line)) {
      current = [line.slice(6)];
      items.push(current);
    } else if (/^\s*(#.*)?$/u.test(line)) {
      current = null;
    } else if (current) {
      current.push(line.slice(6));
    }
  }
  return items.map((item) => (item[0] === "|" ? item.slice(1) : item).join("\n"));
}

// The text a YAML anchor holds (`.name: &anchor |`), dedented as GitLab runs it.
function anchorText(anchor) {
  for (const [, block] of jobBlocks(ci)) {
    const [header, ...body] = block.split("\n");
    if (new RegExp(`^\\S+:\\s*&${anchor}\\b`, "u").test(header)) return body.map((line) => line.replace(/^ {2}/u, "")).join("\n");
  }
  throw new Error(`no anchor &${anchor} in .gitlab-ci.yml`);
}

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

/*
 * Amendment 2, E: where the rehearsal runs, the image is built. The rehearsal's
 * three run rules (target `preview`; target `hotfix/...`; any merge request
 * whose changes hit the publish path) are the same in publish_rehearsal,
 * build_image and build_launcher_branch, and in the two build jobs each sets
 * ORBIT_BUILD_FOR_REHEARSAL=true, after the skip rules and before any other
 * rule that can run the job.
 */
describe("the rehearsal's run rules are the same in the three jobs (amendment 2 E)", () => {
  const rulesOf = (job) => effectiveRules(job, ci, templates);
  const own = () => rulesOf(JOB).filter((rule) => rule.when !== "never");
  const byIf = (rules) => [...rules].sort((a, b) => a.if.localeCompare(b.if));

  it("publish_rehearsal has exactly three run rules: preview, hotfix/*, and a change to the publish path", () => {
    const rules = own();
    expect(rules).toHaveLength(3);
    expect(rules.filter((rule) => rule.changes)).toHaveLength(1);
    expect(rules.filter((rule) => /"preview"/u.test(rule.if))).toHaveLength(1);
    expect(rules.filter((rule) => /hotfix/u.test(rule.if))).toHaveLength(1);
  });

  for (const job of BUILD_JOBS) {
    it(`${job} has the same three, with the same \`if\` and \`changes\`, each setting ORBIT_BUILD_FOR_REHEARSAL: "true"`, () => {
      const flagged = rulesOf(job).filter(carriesFlag);
      expect(flagged, `${job}: rules carrying ORBIT_BUILD_FOR_REHEARSAL: "true"`).toHaveLength(3);
      expect(byIf(flagged).map((rule) => rule.if)).toEqual(byIf(own()).map((rule) => rule.if));
      expect(byIf(flagged).map((rule) => Boolean(rule.changes))).toEqual(byIf(own()).map((rule) => Boolean(rule.changes)));
      for (const rule of flagged) expect(rule.when ?? "on_success", `${job}: ${rule.if}`).toBe("on_success");
    });
  }

  // Every simulated event, with and without a change to the publish path; the
  // empty back-merges carry BACKMERGE_EMPTY as workflow:rules would set it.
  const EVERY_EVENT = EVENTS.flatMap(([name, env]) => {
    const event = /Empty$/u.test(name) ? { ...env, BACKMERGE_EMPTY: "true" } : env;
    return [
      [name, event],
      [`${name} (empty diff)`, { ...event, EMPTY_DIFF: "true" }],
    ];
  });
  // What the three rules and the skips say, written out from the ruling and not from the rules.
  const rehearses = (env) => {
    if (env.CI_PIPELINE_SOURCE !== "merge_request_event") return false;
    if (env.BATCH_INTAKE === "true" || env.BACKMERGE_EMPTY === "true") return false;
    const target = env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME ?? "";
    return target === "preview" || target.startsWith("hotfix/") || env.EMPTY_DIFF !== "true";
  };

  it("publish_rehearsal runs exactly where the ruling says", () => {
    expect(EVERY_EVENT.length).toBeGreaterThan(60);
    for (const [name, env] of EVERY_EVENT) expect(verdict(env) === "run", name).toBe(rehearses(env));
  });

  for (const job of BUILD_JOBS) {
    it(`${job}: wherever the rehearsal runs, the rule that takes the event is a flagged one, and it takes no other event, so the skips come first and no other rule runs first`, () => {
      for (const [name, env] of EVERY_EVENT) {
        const taken = firstMatch(rulesOf(job), env);
        expect(carriesFlag(taken), `${job}: ${name}`).toBe(rehearses(env));
        if (rehearses(env)) expect(verdict(env, job), `${job}: ${name}`).toBe("run");
      }
    });
  }
});

/*
 * With ORBIT_BUILD_FOR_REHEARSAL=true the build jobs' lane and reach guards do
 * not stop the job in the `ci` lane, in `ignore_policy`, or in `full` with
 * ORBIT_SYSTEM=false; without it they stop as before. Run, not read: the
 * job's own script items up to the first one that does work, in `sh`, as
 * scripts/gitlab-ci-lanes.test.mjs runs `orbit_lane_admits`. The shell is the
 * one the pipeline holds; where the build puts the check does not matter.
 */
describe("the build jobs' lane and reach guards, with and without ORBIT_BUILD_FOR_REHEARSAL (amendment 2 E)", () => {
  // The guards of a job: its script items before the first that does work
  // (installs a package, calls docker or git, or runs the build script), with
  // aliases expanded to the text they hold.
  const guards = (job) => {
    const items = scriptItems(jobBlock(job, ci));
    const work = items.findIndex((item) => /\bapk_(?:retry|add)\b|\bdocker\b|\bgit\b|build-launcher\.sh/u.test(item));
    expect(work, `${job}: an item that does work`).toBeGreaterThan(0);
    return items.slice(0, work).map((item) => (/^\*[A-Za-z_]\w*$/u.test(item.trim()) ? anchorText(item.trim().slice(1)) : item));
  };
  const passes = (job, env) => {
    const result = spawnSync("sh", ["-c", `${guards(job).join("\n")}\necho REACHED_AFTER_GUARDS`], {
      encoding: "utf8",
      timeout: 30_000,
      env: { PATH: process.env.PATH, ...env },
    });
    expect(result.error, result.stderr).toBeUndefined();
    return result.stdout.includes("REACHED_AFTER_GUARDS");
  };
  const FLAG = { ORBIT_BUILD_FOR_REHEARSAL: "true" };
  const mergeRequestIntoDev = { CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "dev" };
  const CASES = {
    "the ci lane": { ...mergeRequestIntoDev, ORBIT_LANE: "ci" },
    "the ignore_policy lane": { ...mergeRequestIntoDev, ORBIT_LANE: "ignore_policy" },
    "the full lane with no system-risk change": { ...mergeRequestIntoDev, ORBIT_LANE: "full", ORBIT_SYSTEM: "false" },
  };
  // The lane test stops a build job in the ci and ignore_policy lanes; the
  // system-lane test stops build_image alone, in full with no system risk.
  const STOPS = {
    build_image: ["the ci lane", "the ignore_policy lane", "the full lane with no system-risk change"],
    build_launcher_branch: ["the ci lane", "the ignore_policy lane"],
  };

  for (const job of BUILD_JOBS) {
    for (const [name, env] of Object.entries(CASES)) {
      const stops = STOPS[job].includes(name);
      it(`${job} in ${name}: ${stops ? "stops without the variable" : "is not stopped"}, and is not stopped with it`, () => {
        expect(passes(job, env), "without ORBIT_BUILD_FOR_REHEARSAL").toBe(!stops);
        expect(passes(job, { ...env, ...FLAG }), "with ORBIT_BUILD_FOR_REHEARSAL=true").toBe(true);
      });
    }
  }

  // Only the lane check itself is run, never the rest of these jobs' scripts.
  it("the variable changes nothing about the jobs that test the image: the lane check still stops them in the ci lane", () => {
    for (const job of ["supply_chain_image", "smoke", "acceptance", "repair_journeys"]) {
      const line = scriptItems(jobBlock(job, ci)).find((item) => item.trim() === `orbit_lane_admits ${job} || exit 0`);
      expect(line, `${job}: its lane check`).toBeDefined();
      const result = spawnSync("sh", ["-c", `${anchorText("reach_helpers")}\n${line}\necho REACHED`], {
        encoding: "utf8",
        timeout: 30_000,
        env: { PATH: process.env.PATH, ORBIT_LANE: "ci", ORBIT_BUILD_FOR_REHEARSAL: "true" },
      });
      expect(result.stdout, job).toContain("skipped:");
      expect(result.stdout, job).not.toContain("REACHED");
    }
  });

  // #2128: `integration` is the integration chunk jobs (ci/chunks-jobs.yml). Their lane
  // check is the gate at the head of their before_script, which readCi() writes out.
  it("the integration chunks' lane gate still stops them in the ci lane, with the variable set", () => {
    const names = jobNamesOf(ci).filter((name) => name.startsWith("test:integration:"));
    expect(names.length).toBeGreaterThan(0);
    for (const job of names) {
      const lines = jobBlock(job, ci).split("\n");
      const at = lines.findIndex((line) => /^ {2}before_script:\s*$/u.test(line));
      expect(lines[at + 1], `${job}: its gate is the first before_script entry`).toBe("    - |");
      const gate = [];
      for (const line of lines.slice(at + 2)) {
        if (!line.startsWith("      ")) break;
        gate.push(line.slice(6));
      }
      const result = spawnSync("sh", ["-c", `CHUNK_KIND=integration\n${gate.join("\n")}\necho REACHED`], {
        encoding: "utf8",
        timeout: 30_000,
        env: { PATH: process.env.PATH, ORBIT_LANE: "ci", ORBIT_BUILD_FOR_REHEARSAL: "true" },
      });
      expect(result.stdout, job).toContain("skipped:");
      expect(result.stdout, job).not.toContain("REACHED");
    }
  });
});

describe("the shared publish path list (#1231)", () => {
  it("is one anchor, `publish_path`, holding the files the ruling names", () => {
    const list = publishPath();
    expect(list, "no &publish_path anchor in .gitlab-ci.yml").not.toBeNull();
    for (const entry of PUBLISH_PATH) expect(list, entry).toContain(entry);
    expect(ci.match(/&publish_path\b/gu)).toHaveLength(1);
  });

  // Amendment 2 E: the three run rules are written once and used by all three
  // jobs, so the list is read from the text of the whole file, and each job's
  // rules are read as GitLab resolves them (the rule may sit in a shared list).
  it("is the `changes: paths:` of the merge request rule the jobs share", () => {
    expect(ci).toMatch(/changes:\s*\n\s*paths:\s*\*publish_path\b/u);
    expect(ci.match(/\*publish_path\b/gu).length).toBeGreaterThanOrEqual(1);
    expect(effectiveRules(JOB, ci, templates).filter((rule) => rule.changes), "publish_rehearsal's `changes` rule").toHaveLength(1);
  });

  it("is also what build_image and build_launcher_branch run their rehearsal rule on, so the image and the archives exist whenever the rehearsal runs", () => {
    for (const job of BUILD_JOBS) {
      const flagged = effectiveRules(job, ci, templates).filter(carriesFlag);
      expect(flagged.filter((rule) => rule.changes), `${job}: a flagged rule with \`changes\``).toHaveLength(1);
    }
  });
});

describe("the publish_rehearsal job (#1231)", () => {
  const block = () => jobBlock(JOB, ci);
  // The job's text without comment lines: a comment may name what the job must not do.
  const code = () =>
    block()
      .split("\n")
      .filter((line) => !/^\s*#/u.test(line))
      .map((line) => line.replace(/\s+#\s.*$/u, ""))
      .join("\n");

  it("is a publish-stage job with a 15 minute timeout and no `interruptible: false`", () => {
    expect(block()).toMatch(/^ {2}stage: publish\s*$/mu);
    expect(block()).toMatch(/^ {2}timeout: 15m\s*$/mu);
    expect(block()).not.toMatch(/interruptible:\s*false/u);
  });

  // Amendment 2 D: the daemon is the job's own, so a registry published on
  // 127.0.0.1 is reachable by cosign, imagetools and curl, which run in the job's container.
  it("extends .privileged_runner and neither .dind nor .dind_service", () => {
    expect(code()).toMatch(/^ {2}extends: \.privileged_runner\s*$/mu);
    expect(code()).not.toMatch(/\.dind\b/u);
    expect(code()).not.toMatch(/\.dind_service\b/u);
  });

  it("sets no DOCKER_HOST: it talks to its own daemon", () => {
    expect(code()).not.toContain("DOCKER_HOST");
  });

  it("runs in the docker:...-dind image the dind service pins, by the same name and digest", () => {
    const service = /^\s*- name: (docker:\S+-dind@sha256:[0-9a-f]{64})\s*$/mu.exec(jobBlock(".dind_service", ci))?.[1];
    expect(service, "the dind service image in .dind_service").toBeDefined();
    const image = /^ {2}image:[ \t]+(\S+)[ \t]*$/mu.exec(code())?.[1] ?? /^ {2}image:[ \t]*\n(?: {4}\S.*\n)*? {4}name:[ \t]+(\S+)/mu.exec(code())?.[1];
    expect(image, "publish_rehearsal's image").toBe(service);
  });

  it("keeps its apk_add line for the tools the driver uses", () => {
    const line = /^\s*- apk_add (.*)$/mu.exec(code())?.[1] ?? "";
    for (const tool of ["bash", "curl", "jq", "openssl", "nodejs", "git"]) expect(line.split(/\s+/u), tool).toContain(tool);
  });

  it("starts its own Docker daemon before the driver, and tears it down last (*docker_in_job)", () => {
    const items = scriptItems(block());
    const driver = items.findIndex((item) => /publish-rehearsal\.sh\b/u.test(item));
    expect(driver, "the driver is a script item").toBeGreaterThanOrEqual(0);
    // The anchor is expanded when GitLab parses the file; the text keeps the alias, or the block itself.
    const daemon = items.findIndex((item) => item === "*docker_in_job" || item.includes("nohup dockerd --data-root"));
    expect(daemon, "the in-job daemon is started by a script item").toBeGreaterThanOrEqual(0);
    expect(daemon).toBeLessThan(driver);
    const after = /^ {2}after_script:\s*\n((?: {4}.*\n?)+)/mu.exec(block())?.[1] ?? "";
    const entries = [...after.matchAll(/^ {4}- (.*)$/gmu)].map((match) => match[1].trim());
    expect(entries.at(-1), "the last after_script entry").toBe("*docker_in_job_teardown");
  });

  it("needs the built image and the launcher archives, and the SBOM job when it ran", () => {
    expect(block()).toMatch(/- job: build_image\s*\n\s*artifacts: true/u);
    expect(block()).toMatch(/- job: build_launcher_branch\s*\n\s*artifacts: true/u);
    expect(block()).toMatch(/- job: supply_chain_image\s*\n\s*artifacts: true\s*\n\s*optional: true/u);
  });

  it("reaches no key and no token: no orbit-signing tag, no environment, no signing mount", () => {
    expect(code()).not.toContain("orbit-signing");
    expect(code()).not.toMatch(/^ {2}environment:/mu);
    expect(code()).not.toContain("/etc/orbit-signing");
  });

  // Amendment: scripts/ci/publish-rehearsal.sh stays and holds the six steps;
  // they are driven by scripts/ci/publish-rehearsal.test.mjs, not by this text.
  // Amendment 2 D: the driver is the job's last script item, once; the daemon item comes before it.
  it("runs scripts/ci/publish-rehearsal.sh once, as its last script item", () => {
    const items = scriptItems(block());
    const drivers = items.filter((item) => /scripts\/ci\/publish-rehearsal\.sh\b/u.test(item));
    expect(drivers).toHaveLength(1);
    expect(items.at(-1)).toMatch(/scripts\/ci\/publish-rehearsal\.sh\b/u);
  });

  it("sets no rehearsal variable itself: the script does", () => {
    expect(code()).not.toContain("ORBIT_PUBLISH_DRY_RUN");
    expect(code()).not.toContain("COSIGN_PUBLIC_KEY");
    expect(code()).not.toContain("CI_COMMIT_BRANCH=preview");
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
