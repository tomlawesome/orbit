import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { denyGlobs, jobNames, readConfig, shardNames, selects, definitionCoversPipeline } from "./job-inputs.mjs";

/*
 * #1933 (103a): reuse keys for the five `fast` shards and for fast_coverage.
 * Written from the ruling alone. Run: pnpm exec vitest run scripts/ci/job-inputs-fast-shards-1933.test.mjs
 */
const raw = JSON.parse(readFileSync(new URL("./job-inputs.json", import.meta.url), "utf8"));
const config = readConfig();

// #2128: `fast` and its five shards are the node chunk jobs in ci/chunks-jobs.yml.
// "fast has 5 shards" (and its @source_only deny-list, a job-inputs entry the chunk
// jobs do not have) has no home: chunks forbid `parallel:`. The matching properties
// of the new design are below.
describe("the node chunks in place of the sharded fast job (#1933, #2128)", () => {
  const chunkText = readFileSync(new URL("../../ci/chunks-jobs.yml", import.meta.url), "utf8");
  const pipelineText = readFileSync(new URL("../../.gitlab-ci.yml", import.meta.url), "utf8");
  const headers = [...chunkText.matchAll(/^"(test:[^"]+)":\s*$/gmu)];
  const jobs = headers.map((match, index) => ({
    name: match[1],
    body: chunkText.slice(match.index, index + 1 < headers.length ? headers[index + 1].index : chunkText.length),
  }));

  it("has no chunk job that uses parallel:, and fast is no job-inputs entry", () => {
    expect(jobs.length).toBeGreaterThan(20);
    expect(chunkText.split("\n").filter((line) => /^\s*parallel:/u.test(line))).toEqual([]);
    expect(raw.jobs.fast).toBeUndefined();
    expect(jobNames(config)).not.toContain("fast");
  });

  it("makes fast_coverage need chunks:run and no chunk, and count the coverage-writing chunks (#2128 step 3)", () => {
    const writers = jobs.filter(({ body }) => /CHUNK_COVERAGE: "true"/u.test(body)).map(({ name }) => name).sort();
    expect(writers.length).toBeGreaterThan(10);
    const block = /^fast_coverage:\n((?:[ \t].*\n|\n)*)/mu.exec(pipelineText)[1];
    const needed = [...block.matchAll(/^ {4}- job: "?([^"\s]+)"?/gmu)].map((match) => match[1]);
    expect(needed).toContain("chunks:run");
    expect(needed.filter((name) => name.startsWith("test:"))).toEqual([]);
    expect(block).toContain(`CHUNK_COVERAGE_BLOBS: "${writers.length}"`);
  });

  it("declares fast_coverage as a candidate, one job, denying @source_only but taking back the floors", () => {
    expect(jobNames(config)).toContain("fast_coverage");
    expect(raw.jobs.fast_coverage).toEqual({ deny: ["@source_only", "!supply-chain/coverage-floors.mjs"] });
    expect(shardNames(config, "fast_coverage")).toEqual(["fast_coverage"]);
  });

  it("counts supply-chain/coverage-floors.mjs as an input of fast_coverage, but not other supply-chain files", () => {
    const denied = (path) => selects(denyGlobs(config, "fast_coverage"), path);
    expect(denied("supply-chain/coverage-floors.mjs")).toBe(false);
    expect(denied("supply-chain/other.mjs")).toBe(true);
    expect(denied("docs/readme.md")).toBe(true);
  });

  it("does not make a CI definition edit stand for fast_coverage (same as fast_checks, its sibling)", () => {
    expect(definitionCoversPipeline(config, "fast_coverage")).toBe(definitionCoversPipeline(config, "fast_checks"));
    expect(definitionCoversPipeline(config, "fast_coverage")).toBe(false);
  });
});
