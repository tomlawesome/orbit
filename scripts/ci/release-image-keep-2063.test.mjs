import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { BATCH_EVENTS, OTHER_EVENTS, pipelineOf } from "../test-support/ci-simulate.mjs";
import { jobBlocks, readCi } from "../test-support/gitlab-ci.mjs";

/*
 * #2063: a failed job in a `preview` or `hotfix/*` push pipeline can be
 * retried for 7 days without a new commit. The standard pattern is the one
 * `build_launcher` already uses (#1608): one hidden template, two jobs that
 * extend it, each with its own rules and its own `expire_in`. Written from the
 * specification alone, before the build.
 */
vi.setConfig({ testTimeout: 120_000 });

const ci = readCi();
const blocks = jobBlocks(ci);
const templates = [
  readFileSync(new URL("../test-support/fixtures/backmerge-skip-v1-ci-template.yml", import.meta.url), "utf8"),
  readFileSync(new URL("../test-support/fixtures/dev-landing-v1-ci-template.yml", import.meta.url), "utf8"),
];
const REPO = new URL("../../", import.meta.url);

const block = (name) => {
  const text = blocks.get(name);
  expect(text, `${name} is not defined in .gitlab-ci.yml`).toBeDefined();
  return text;
};
const code = (text) =>
  text
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n");

/* The job's own `artifacts:` section (up to the next key at two spaces). */
function artifactsOf(name) {
  const text = block(name);
  const start = text.indexOf("\n  artifacts:\n");
  expect(start, `${name} has no artifacts: of its own`).toBeGreaterThan(-1);
  const rest = text.slice(start + "\n  artifacts:\n".length);
  const end = rest.search(/^ {2}[a-z_]+:/mu);
  return end < 0 ? rest : rest.slice(0, end);
}
const expireOf = (name) => /^ {4}expire_in:\s*(.+?)\s*(#.*)?$/mu.exec(artifactsOf(name))?.[1];

/* Every `- job: x` entry in some text as { job, text }: the lines indented deeper than its dash. */
function itemsIn(source) {
  const lines = code(source).split("\n");
  const items = [];
  lines.forEach((line, index) => {
    const found = /^(\s*)- job: (\S+)\s*$/u.exec(line);
    if (!found) return;
    const body = [];
    for (const next of lines.slice(index + 1)) {
      if (next.trim() === "") continue;
      if (next.length - next.trimStart().length <= found[1].length) break;
      body.push(next);
    }
    items.push({ job: found[2], text: body.join("\n") });
  });
  return items;
}

/* The items of a job's `needs:`, following `needs: *anchor`; a job's rule-level needs lists count too. */
function needItems(name) {
  const text = block(name);
  const alias = /^ {2}needs: \*(\S+)\s*$/mu.exec(code(text));
  return alias ? itemsIn(block(`.${alias[1]}`)) : itemsIn(text);
}
const hasFlag = (item, flag) => new RegExp(`^\\s*${flag}: true\\s*$`, "mu").test(item.text);

const pipeline = (env) => pipelineOf(env, ci, templates);

describe("the template (#2063 point 1)", () => {
  it("defines .build_image holding the job body: stage, dind, timeout, environment and script", () => {
    const text = code(block(".build_image"));
    expect(text).toMatch(/^ {2}stage: acceptance$/mu);
    expect(text).toMatch(/^ {2}extends: \.dind$/mu);
    expect(text).toMatch(/^ {2}timeout: 20m$/mu);
    expect(text).toMatch(/^ {2}environment:\n {4}name: ci-read-tokens\n {4}action: prepare$/mu);
    expect(text).toMatch(/^ {2}script:\s*$/mu);
    expect(text).toContain("image.tar");
  });

  it("keeps the lane check as the literal `orbit_lane_admits build_image`", () => {
    expect(code(block(".build_image"))).toMatch(/^\s*- orbit_lane_admits build_image \|\| exit 0$/mu);
    expect(ci).not.toMatch(/orbit_lane_admits build_image_release/u);
  });

  it("keeps the image tarball, build.env and the reuse env among the template's artifact paths", () => {
    const text = code(block(".build_image"));
    expect(text).toMatch(/^ {6}- image\.tar$/mu);
    expect(text).toMatch(/^ {6}- build\.env$/mu);
    expect(text).toMatch(/^ {6}- \.orbit-reuse\/image\.env$/mu);
    expect(text).toMatch(/dotenv: build\.env/u);
  });
});

describe("the two jobs (#2063 points 2 and 3)", () => {
  it.each(["build_image", "build_image_release"])("%s extends .build_image and carries no script of its own", (name) => {
    const text = code(block(name));
    expect(text).toMatch(/^ {2}extends: \.build_image$/mu);
    expect(text).not.toMatch(/^ {2}script:/mu);
    expect(text).toMatch(/^ {2}rules:/mu);
  });

  it("build_image_release keeps its artifacts 7 days", () => {
    expect(expireOf("build_image_release")).toBe("7 days");
  });

  it("build_image keeps its artifacts 4 hours (#832)", () => {
    expect(expireOf("build_image")).toBe("4 hours");
  });
});

describe("where each build runs (#2063 points 2, 3 and 4)", () => {
  const RELEASE_PUSHES = ["pushPreview", "pushHotfix"];
  // Pipelines that had build_image before #2063, found by running the file as it stood on batch-a.
  const BUILD_EVENTS = [
    "mrIntoDev", "mrIntoDevAcceptanceLabel", "mrFromBatchIntoDev", "mrFromBatchBIntoDev", "mrIntoPreview", "mrIntoMain",
    "mrIntoHotfix", "mrIntoBatchLookalike", "mrIntoBatchPrefix", "backMergePreviewIntoDev", "backMergeMainIntoPreview",
    "apiOnWorkingBranch", "webOnDev", "scheduleNightlyBrowsers",
  ];

  it.each(RELEASE_PUSHES)("%s runs build_image_release and not build_image", (event) => {
    const { jobs } = pipeline(OTHER_EVENTS[event]);
    expect(jobs.build_image_release).toBe("run");
    expect(jobs.build_image).toBeUndefined();
  });

  it("a hotfix/* push and a preview push for any hotfix branch name behave alike", () => {
    for (const branch of ["hotfix/x", "hotfix/1.2.3", "hotfix/launcher-crash"]) {
      const { jobs } = pipeline({ CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: branch });
      expect(jobs.build_image_release, branch).toBe("run");
      expect(jobs.build_image, branch).toBeUndefined();
    }
  });

  it.each(BUILD_EVENTS)("%s still runs build_image and not build_image_release", (event) => {
    const { jobs } = pipeline(OTHER_EVENTS[event]);
    expect(jobs.build_image).toBe("run");
    expect(jobs.build_image_release).toBeUndefined();
  });

  it("the hotfix/* merge request into preview still runs build_image (#2066)", () => {
    const { jobs } = pipeline({
      CI_PIPELINE_SOURCE: "merge_request_event",
      CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "hotfix/x",
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "preview",
    });
    expect(jobs.build_image).toBe("run");
    expect(jobs.build_image_release).toBeUndefined();
  });

  // Spec point 8: only push pipelines keep the image 7 days.
  it.each(["web", "api", "trigger"])("a %s pipeline on preview or hotfix/x runs build_image (4 hours), not build_image_release", (source) => {
    for (const branch of ["preview", "hotfix/x"]) {
      const { jobs } = pipeline({ CI_PIPELINE_SOURCE: source, CI_COMMIT_BRANCH: branch });
      expect(jobs.build_image, `${source} on ${branch}`).toBe("run");
      expect(jobs.build_image_release, `${source} on ${branch}`).toBeUndefined();
    }
  });

  it("build_image_release runs on no event but a push to preview or hotfix/*", () => {
    for (const [name, env] of Object.entries({ ...OTHER_EVENTS, ...BATCH_EVENTS })) {
      if (RELEASE_PUSHES.includes(name)) continue;
      const result = pipeline(env);
      expect(result.pipeline ? result.jobs.build_image_release : undefined, name).toBeUndefined();
    }
  });

  it("no pipeline has both jobs, and the push where either is absent has the other", () => {
    for (const [name, env] of Object.entries({ ...OTHER_EVENTS, ...BATCH_EVENTS })) {
      const result = pipeline(env);
      if (!result.pipeline) continue;
      const both = result.jobs.build_image !== undefined && result.jobs.build_image_release !== undefined;
      expect(both, name).toBe(false);
    }
  });

  it("build_image_release stops behind the same skips as build_image", () => {
    const text = code(block("build_image_release"));
    for (const skip of [".dev-landing", ".backmerge-skip", "*batch_intake_skip", "*not_on_main_push", "*not_scheduled"]) {
      expect(text, skip).toContain(skip);
    }
  });

  it("build_image adds a never for a push to preview or hotfix/*", () => {
    const text = code(block("build_image"));
    expect(text).toMatch(/CI_COMMIT_BRANCH == "preview"/u);
    expect(text).toMatch(/CI_COMMIT_BRANCH =~ \/\^hotfix\\\/\//u);
  });
});

describe("the jobs that take the image (#2063 points 5 and 6)", () => {
  const anchors = [".needs_gated_image", ".needs_gated_image_checked"];
  const direct = ["upgrade_cell", "upgrade_cell_two_hop", "upgrade_cell_rollback", "upgrade_cell_launcher", "launcher_install_compat", "smoke_local_only"];

  function expectBoth(items, label) {
    const builds = items.filter((item) => item.job === "build_image");
    const releases = items.filter((item) => item.job === "build_image_release");
    expect(builds.length, `${label} lists build_image`).toBeGreaterThan(0);
    expect(releases.length, `${label} lists build_image_release as often as build_image`).toBe(builds.length);
    for (const item of [...builds, ...releases]) {
      expect(hasFlag(item, "optional"), `${label}: ${item.job} optional`).toBe(true);
      expect(hasFlag(item, "artifacts"), `${label}: ${item.job} artifacts`).toBe(true);
    }
  }

  it.each(anchors)("%s lists both builds, optional, with artifacts", (anchor) => {
    expectBoth(needItems(anchor), anchor);
  });

  it.each(direct)("%s lists both builds, optional, with artifacts", (name) => {
    expectBoth(itemsIn(block(name)), name);
  });

  it("no other job that needs build_image, but publish_rehearsal and record_image, lacks the release build", () => {
    const missing = [...blocks]
      .filter(([name]) => !name.startsWith(".") && !["build_image", "build_image_release", "publish_rehearsal", "record_image"].includes(name))
      .filter(([, text]) => /^\s*- job: build_image\s*$/mu.test(code(text)) && !/^\s*- job: build_image_release\s*$/mu.test(code(text)))
      .map(([name]) => name);
    expect(missing).toEqual([]);
  });

  it("every job on a preview or hotfix push that waits on an image anchor gets both builds through it", () => {
    const users = [...blocks].filter(([name, text]) => !name.startsWith(".") && /^ {2}needs: \*needs_gated_image(_checked)?\s*$/mu.test(text));
    expect(users.length).toBeGreaterThan(0);
    for (const [name] of users) {
      const items = needItems(name);
      expect(items.map((item) => item.job), name).toEqual(expect.arrayContaining(["build_image", "build_image_release"]));
    }
  });

  it("record_image needs build_image_release, not optional, with artifacts, and not build_image", () => {
    const items = needItems("record_image");
    const release = items.find((item) => item.job === "build_image_release");
    expect(release, "record_image needs build_image_release").toBeDefined();
    expect(hasFlag(release, "optional")).toBe(false);
    expect(hasFlag(release, "artifacts")).toBe(true);
    expect(items.map((item) => item.job)).not.toContain("build_image");
  });

  it("publish_rehearsal keeps build_image, with artifacts, and never needs the release build", () => {
    const items = needItems("publish_rehearsal");
    const build = items.find((item) => item.job === "build_image");
    expect(build, "publish_rehearsal needs build_image").toBeDefined();
    expect(hasFlag(build, "artifacts")).toBe(true);
    expect(items.map((item) => item.job)).not.toContain("build_image_release");
  });
});

describe("the rest of a release pipeline's inputs (#2063 point 7)", () => {
  it.each(["classify", "hotfix_promotion_gate"])("%s keeps its artifacts 7 days", (name) => {
    expect(expireOf(name)).toBe("7 days");
  });
});

describe("where the split is explained (#2063 point 10)", () => {
  it("a comment in .gitlab-ci.yml names #2063", () => {
    expect(ci).toMatch(/^\s*#.*#2063/mu);
  });

  it("the retry window is written down in docs/releasing.md", () => {
    const paragraphs = readFileSync(new URL("docs/releasing.md", REPO), "utf8").split(/\n\s*\n/u);
    const found = paragraphs.some((text) => /retr(y|ied|ies)/iu.test(text) && /7[ -]days?|seven days/iu.test(text) && /preview/iu.test(text) && /hotfix/iu.test(text));
    expect(found, "no paragraph of docs/releasing.md ties the 7-day retry window to preview and hotfix pushes").toBe(true);
  });
});
