import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { effectiveRules, jobBlocks, readCi } from "./test-support/gitlab-ci.mjs";

/*
 * #1933 (103a): `fast` runs as two `parallel:` shards and a new `fast_coverage`
 * job merges their Vitest blobs and enforces the coverage floors. Written from
 * the architecture ruling alone; every test here fails on dev, before the
 * change. Run: pnpm exec vitest run scripts/gitlab-ci-fast-shards-1933.test.mjs
 *
 * #2128: `fast`, `fast_docker` and `integration` are the chunk jobs in
 * ci/chunks-jobs.yml; the five `fast` shards are the node chunks. Properties that
 * have no home any more, removed with this change: `fast` is five `parallel:`
 * shards that take ORBIT_TEST_SHARD from CI_NODE_INDEX/CI_NODE_TOTAL and keep
 * their blobs 8 days (chunks forbid `parallel:`; a blob lives 7 days); `fast`'s
 * `needs: classify` (a chunk has no `needs:` and waits by stage); the
 * .fast_run_mode anchor and fast_coverage's GIT_DEPTH 0, which only its
 * run-mode decision needed (a chunk is never narrowed to the changed tests); the
 * #2093 resource_group `fast` that queued the five shards (a chunk has none).
 */
const ci = readCi();
const fixtureTemplates = ["backmerge-skip-v3-ci-template.yml", "dev-landing-v1-ci-template.yml"].map((file) =>
  readFileSync(new URL(`./test-support/fixtures/${file}`, import.meta.url), "utf8"),
);
const blocks = jobBlocks(ci);
const block = (name) => blocks.get(name) ?? "";
// The chunk jobs, from the file they are generated into (readCi() adds only the parts the
// rule and script readers use).
const chunkText = readFileSync(new URL("../ci/chunks-jobs.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const chunkHeaders = [...chunkText.matchAll(/^("?)([A-Za-z_.][\w.:-]*)\1:[ \t]*(?:&\S+[ \t]*)?(?:#.*)?$/gmu)];
const chunkBlocks = new Map(
  chunkHeaders.map((match, index) => [match[2], chunkText.slice(match.index, index + 1 < chunkHeaders.length ? chunkHeaders[index + 1].index : chunkText.length)]),
);
const chunkJobs = [...chunkBlocks].filter(([name]) => name.startsWith("test:"));
const writers = chunkJobs.filter(([, text]) => /CHUNK_COVERAGE: "true"/u.test(text));
const entryIn = (text, job) => {
  const m = text.match(new RegExp(`^( *)- job: "?${job}"?\\n((?:\\1 {2}[^\\n]*\\n)*)`, "mu"));
  return m ? m[0] : null;
};

describe("the node chunks are fast's shards (#1933, #2128)", () => {
  it("keeps the 30m timeout, stage fast and GIT_DEPTH 0, and uses no parallel: and no needs:", () => {
    const chunk = chunkBlocks.get(".chunk");
    expect(chunk).toMatch(/^ {2}timeout: 30m\s*(?:#.*)?$/mu);
    expect(chunk).toMatch(/^ {2}stage: fast\s*$/mu);
    expect(chunk).toMatch(/GIT_DEPTH: 0/u);
    expect(chunkJobs.length).toBeGreaterThan(20);
    expect(chunkText.split("\n").filter((line) => /^\s*parallel:/u.test(line))).toEqual([]);
    for (const [name, text] of chunkJobs) expect(text, name).not.toMatch(/^ {2}needs:/mu);
  });

  it("runs its tests whole: no chunk takes a shard", () => {
    // ORBIT_TEST_SHARD only names the chunk's blob (its job name), not a shard of an index/total.
    expect(chunkText.match(/ORBIT_TEST_SHARD='[^']*'/gu)).toEqual(["ORBIT_TEST_SHARD='$CI_JOB_NAME'"]);
    expect(chunkText).not.toMatch(/--shard[= ]\d+\/\d+/u);
    expect(chunkText).not.toContain("CI_NODE_INDEX");
    expect(chunkText).not.toContain("CI_NODE_TOTAL");
  });

  it("has 18 coverage-writing node chunks, as many as fast_coverage counts", () => {
    expect(writers.length).toBe(18);
    expect(block("fast_coverage")).toContain(`CHUNK_COVERAGE_BLOBS: "${writers.length}"`);
  });

  it("uploads the vitest blob and its reuse evidence, no coverage/ directory, for 8 days", () => {
    for (const [name, text] of writers) {
      const artifacts = text.match(/^ {2}artifacts:\n((?: {4}[^\n]*\n)+)/mu)?.[1] ?? "";
      expect(artifacts, name).toContain(".vitest/blob/");
      expect(artifacts, name).not.toMatch(/coverage\//u);
      // Each chunk records its own reuse evidence since #2128 gate 2 (spec item 5);
      // the retired shards recorded none.
      expect(artifacts, name).toContain("ci-evidence/");
      expect(artifacts, name).toMatch(/expire_in: 8 days/u); // one past the 7-day reuse window (#2134)
    }
  });
});

describe("fast_coverage (#1933)", () => {
  it("exists in stage fast on the light runner, extending .node, with a 10m timeout", () => {
    const job = block("fast_coverage");
    expect(job).not.toBe("");
    expect(job).toMatch(/^ {2}stage: fast\s*$/mu);
    expect(job).toMatch(/^ {2}tags: \[light\]\s*$/mu);
    expect(job).toMatch(/^ {2}extends: \.node\s*$/mu);
    expect(job).toMatch(/^ {2}timeout: 10m\s*$/mu);
  });

  it("has the same rules as the node chunks it stands for", () => {
    const chunkRules = effectiveRules("test:node:scripts", ci, fixtureTemplates);
    expect(chunkRules.length).toBeGreaterThan(0);
    // The chunk's rule list is the replaced `fast`'s: the back-merge and dev-landing
    // references, then the same five conditions.
    expect(effectiveRules("fast_coverage", ci, fixtureTemplates)).toEqual(chunkRules);
  });

  it("needs classify and every coverage-writing chunk, both with artifacts", () => {
    const job = block("fast_coverage");
    expect(job).toMatch(/- job: classify\n\s+artifacts: true/u);
    for (const [name] of writers) expect(job, name).toMatch(new RegExp(`- job: "${name}"\\n\\s+artifacts: true`, "u"));
  });

  it("is admitted by its lane and gated by the reuse gate", () => {
    const job = block("fast_coverage");
    expect(job).toContain("orbit_lane_admits fast_coverage || exit 0");
    expect(job).toContain("*reuse_gate");
    expect(job).toContain("*reuse_evidence");
  });

  it("counts the blobs, merges them without ORBIT_TEST_SHARD, then runs the floor check, in that order", () => {
    const job = block("fast_coverage");
    const blobs = job.indexOf("$CHUNK_COVERAGE_BLOBS");
    const merge = job.indexOf("--merge-reports .vitest/blob");
    const floors = job.indexOf("scripts/ci/coverage-floor-check.mjs");
    expect(blobs).toBeGreaterThan(-1);
    expect(merge).toBeGreaterThan(blobs);
    expect(floors).toBeGreaterThan(merge);
    expect(job).toContain("--coverage.enabled=true");
    expect(job).toContain("--reporter=dot");
    expect(job).not.toContain("ORBIT_TEST_SHARD");
  });

  it("merges every blob: the count it checks is the number of coverage-writing chunks", () => {
    const job = block("fast_coverage");
    const count = job.match(/CHUNK_COVERAGE_BLOBS: "(\d+)"/u)?.[1];
    expect(count).toBe(String(writers.length));
    expect(job).toContain('[ "$found" -ne "$CHUNK_COVERAGE_BLOBS" ]');
  });

  it("publishes coverage/ and ci-evidence/ as orbit-coverage for 7 days", () => {
    const job = block("fast_coverage");
    expect(job).toMatch(/name: orbit-coverage/u);
    expect(job).toMatch(/coverage\//u);
    expect(job).toMatch(/expire_in: 7 days/u);
  });

  it("is in the ci lane's admission list", () => {
    expect(ci).toMatch(/ci:fast_checks \| ci:fast_coverage/u);
  });
});

describe("every wait that names fast also names fast_coverage (#1933)", () => {
  // fast_coverage takes `fast`'s place in each list, with the optional flag `fast` had there.
  const ANCHORS = { needs_gated: true, needs_gated_with_fast_artifacts: false, needs_rig: false, needs_gated_image: true, needs_gated_image_checked: true };
  for (const [anchor, optional] of Object.entries(ANCHORS)) {
    it(`.${anchor} waits for fast_coverage, ${optional ? "optional" : "required"} and without artifacts`, () => {
      const entry = entryIn(block(`.${anchor}`), "fast_coverage");
      expect(entry, `.${anchor} lists fast_coverage`).not.toBeNull();
      expect(entry).toMatch(/artifacts: false/u);
      expect(/optional: true/u.test(entry)).toBe(optional);
    });
  }

  for (const job of ["launcher_install_compat", "record_image"]) {
    it(`${job} lists fast_coverage`, () => {
      const coverage = entryIn(block(job), "fast_coverage");
      expect(coverage, `${job} lists fast_coverage`).not.toBeNull();
      if (job === "launcher_install_compat") expect(/optional: true/u.test(coverage)).toBe(true);
    });
  }

  it("no needs list that names the docker chunk lacks fast_coverage", () => {
    for (const [name, text] of blocks) {
      if (!/- job: "test:node:docker"/u.test(text)) continue;
      expect(text, `${name} names test:node:docker`).toMatch(/- job: fast_coverage\b/u);
    }
  });
});
