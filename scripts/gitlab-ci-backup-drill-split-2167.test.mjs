import { describe, expect, it } from "vitest";

import { jobBlocks, readCi } from "./test-support/gitlab-ci.mjs";

/*
 * #2167: `backup_drill` takes the image `build_image` already built, and runs as
 * two chunks (`parallel: 2`), each its own stack, one group of the script's
 * scenarios (`--group $CI_NODE_INDEX/$CI_NODE_TOTAL`), one after the other in one
 * resource group, 30 minutes each. Its rules (nightly only) and the rule that a
 * red chunk fails the night are unchanged and stay in
 * gitlab-ci-backup-drill-1927.test.mjs, which runs the job's real rules.
 *
 * These read the job as written in .gitlab-ci.yml: the job's definition is all
 * there is to test without a pipeline. What a real run proves (install.sh takes
 * the pipeline's image, each group passes alone, the seconds each takes) is not
 * here and is listed on the issue.
 */

const ci = readCi();
const blocks = jobBlocks(ci);
const block = blocks.get("backup_drill");

// The job's own lines, whole-line comments left out.
const code = (block ?? "")
  .split("\n")
  .filter((line) => !/^\s*#/u.test(line))
  .join("\n");

// The `script:` list: from its key to the next key of the job.
function scriptSection() {
  const start = code.search(/^ {2}script:\s*$/mu);
  expect(start, "backup_drill has no script:").toBeGreaterThanOrEqual(0);
  const rest = code.slice(start).split("\n").slice(1);
  const end = rest.findIndex((line) => /^ {2}[A-Za-z_]+:/u.test(line));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

// `needs: *anchor` resolves to the anchor's list; a list written out stands as it is.
function needsText() {
  const alias = /^ {2}needs:\s*\*(\S+)/mu.exec(code)?.[1];
  if (alias === undefined) return code.slice(code.search(/^ {2}needs:/mu));
  const holder = [...blocks].find(([, text]) => new RegExp(`^\\S+:\\s*&${alias}\\b`, "mu").test(text.split("\n")[0]));
  expect(holder, `the anchor &${alias} that backup_drill's needs: points at`).toBeDefined();
  return holder[1];
}

const DRILL_COMMAND = /scripts\/test-backup-restore\.sh\b[^\n]*/u;

describe("backup_drill uses the image the pipeline built (#2167 point 1)", () => {
  it("exists", () => {
    expect(block).toBeDefined();
  });

  it("waits for build_image and receives its artefacts (the tarball and build.env)", () => {
    expect(needsText()).toMatch(/- job: build_image\n\s+artifacts: true\b/u);
  });

  it("loads build_image's tarball", () => {
    expect(scriptSection()).toMatch(/^\s*- docker load --input image\.tar\s*$/mu);
  });

  it("does not let a failed or missing load pass (no `|| true`, `|| :` or `|| echo` after it)", () => {
    const load = scriptSection().split("\n").find((line) => /docker load --input image\.tar/u.test(line));
    expect(load).toBeDefined();
    expect(load).not.toMatch(/\|\|/u);
  });

  it("fails the job, before loading, when the tarball is missing or empty (a reused build leaves an empty one)", () => {
    const section = scriptSection();
    const load = section.search(/docker load --input image\.tar/u);
    const test = section.search(/-[sfer]\s+"?image\.tar"?/u);
    expect(test, "no test of image.tar before the load").toBeGreaterThanOrEqual(0);
    expect(test).toBeLessThan(load);
    expect(section.slice(test, load), "the test must stop the job").toMatch(/\bexit [1-9]\b|\bfalse\b/u);
  });

  it("sets ORBIT_BACKUP_DRILL_IMAGE to the tag the tarball carries (from build.env), not to a tag of this commit", () => {
    const set = /ORBIT_BACKUP_DRILL_IMAGE(?::\s*|=)(\S+)/u.exec(code);
    expect(set, "ORBIT_BACKUP_DRILL_IMAGE is never set in the job").not.toBeNull();
    expect(set[1].replaceAll(/["']/gu, ""), "an empty value would mean a build").not.toBe("");
    // Either it is the dotenv tag, or it is a tag made from it by `docker tag` on a line before.
    expect(code).toMatch(/\$\{?ORBIT_IMAGE_TAG\}?/u);
    expect(code).not.toMatch(/ORBIT_BACKUP_DRILL_IMAGE(?::\s*|=)\S*(?:CI_COMMIT_SHA|ORBIT_CI_IMAGE)/u);
  });

  it("sets it before the drill starts, and the load comes before that", () => {
    const section = scriptSection();
    const load = section.search(/docker load --input image\.tar/u);
    const drill = section.search(DRILL_COMMAND);
    expect(drill, "the drill's command").toBeGreaterThanOrEqual(0);
    expect(load).toBeLessThan(drill);
    const inScript = section.search(/ORBIT_BACKUP_DRILL_IMAGE=/u);
    const inVariables = /^ {4}ORBIT_BACKUP_DRILL_IMAGE:/mu.test(code);
    expect(inVariables || (inScript >= 0 && inScript < drill), "the variable reaches the drill").toBe(true);
  });

  it("never builds an image, so a missing tarball cannot fall back to a build", () => {
    expect(code).not.toMatch(/docker (?:buildx )?build\b/u);
    expect(code).not.toMatch(/\bkaniko\b|\bbuildah\b/u);
    expect(scriptSection(), "the drill is not behind an `if` that could skip the image").not.toMatch(/\bif\b[^\n]*image\.tar[^\n]*\bthen\b/u);
  });
});

describe("backup_drill is two chunks, one group each (#2167 points 10 to 12)", () => {
  it("has `parallel: 2`", () => {
    expect(code).toMatch(/^ {2}parallel: 2\s*(?:#.*)?$/mu);
  });

  it("passes its chunk to the drill as --group \"$CI_NODE_INDEX/$CI_NODE_TOTAL\", still with --own-stack", () => {
    const command = DRILL_COMMAND.exec(scriptSection())?.[0] ?? "";
    expect(command).toMatch(/--own-stack\b/u);
    expect(command).toMatch(/--group\s+"\$\{?CI_NODE_INDEX\}?\/\$\{?CI_NODE_TOTAL\}?"/u);
  });

  it("is in the resource group heavy-backup_drill, which both chunks share", () => {
    expect(code).toMatch(/^ {2}resource_group: heavy-backup_drill\s*(?:#.*)?$/mu);
    // Only this job names it: one group, one after the other.
    expect([...ci.matchAll(/resource_group: heavy-backup_drill\b/gu)]).toHaveLength(1);
  });

  it("has a limit of 30 minutes for each chunk", () => {
    expect(code).toMatch(/^ {2}timeout: 30m\s*(?:#.*)?$/mu);
    expect(code).not.toMatch(/timeout: 45m/u);
  });

  it("is still in the acceptance stage, is not interruptible and is not allowed to fail (the night still goes red)", () => {
    expect(code).toMatch(/^ {2}stage: acceptance\s*$/mu);
    expect(code).toMatch(/^ {2}interruptible: false\s*$/mu);
    expect(code).not.toMatch(/allow_failure:\s*true/u);
    // Two chunks as a matrix would give each its own variables; the split is by index only.
    expect(code).not.toMatch(/^ {4}matrix:/mu);
  });

  it("still ends its after_script with the Docker teardown, as each chunk starts its own daemon", () => {
    const after = code.slice(code.search(/^ {2}after_script:/mu));
    const entries = [...after.matchAll(/^ {4}- (.*)$/gmu)].map((match) => match[1].trim());
    expect(entries.at(-1)).toBe("*docker_in_job_teardown");
  });
});
