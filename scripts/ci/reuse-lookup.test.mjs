import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { compositeKey } from "./job-inputs.mjs";
import { MAX_EVIDENCE_AGE_MS, MAX_PIPELINES, run } from "./reuse-lookup.mjs";

/*
 * The lookup half of ADR-0028 (#1060 slice 3), against a real HTTP server
 * standing in for GitLab.
 *
 * A fake server rather than a stubbed fetch, because what is being asserted is
 * an exchange -- which pipelines are asked for, in which order, and what a 404
 * on an evidence file means -- and a stub that answers whatever it is asked
 * proves only that the code calls it.
 *
 * Four things are new here over #898, and each has its own group below: the
 * walk goes project-wide rather than down one merge request's pipelines, so a
 * pass on `dev` counts; evidence older than seven days is not believed; a human
 * can turn the whole thing off with a label or a variable; and the six jobs
 * that test the image have their keys finished here, from the content ID, and
 * written out whether or not anything is reused.
 *
 * The reuse verdict can only ever be wrong in two directions, and one of them
 * is expensive while the other ships a stale result. Most of what follows is
 * about the second.
 */

const TOKEN = "TEST-REUSE-TOKEN-NOT-REAL";
const KEY = "a".repeat(64);
const OTHER_KEY = "b".repeat(64);
const SOURCE = "e".repeat(64);
const CONTENT_ID = "f".repeat(64);

/* A fixed "now", so the seven-day limit is asserted rather than raced. */
const NOW = Date.parse("2026-09-23T12:00:00Z");
const RECENT = new Date(NOW - 60_000).toISOString();
const STALE = new Date(NOW - MAX_EVIDENCE_AGE_MS - 60_000).toISOString();

let server;
let base;
let seen;

// pipelines: [{ id, jobs: [{ id, name, status, finished_at }] }], newest first.
// evidence: { <job id>: { <job name>: object } }
function start({ pipelines = [], evidence = {} } = {}) {
  seen = { paths: [], tokens: [] };
  return new Promise((resolve) => {
    server = createServer((request, response) => {
      seen.paths.push(request.url);
      seen.tokens.push(request.headers["private-token"]);
      const url = request.url;
      const send = (status, body) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };

      if (url.startsWith("/api/v4/projects/49/pipelines?")) {
        return send(200, pipelines.map(({ id, ref }) => ({ id, ref: ref ?? "dev" })));
      }
      const jobsMatch = url.match(/^\/api\/v4\/projects\/49\/pipelines\/(\d+)\/jobs\?per_page=100$/u);
      if (jobsMatch) {
        const pipeline = pipelines.find((entry) => entry.id === Number(jobsMatch[1]));
        return send(200, pipeline ? pipeline.jobs : []);
      }
      const artifactMatch = url.match(/^\/api\/v4\/projects\/49\/jobs\/(\d+)\/artifacts\/ci-evidence\/(.+)\.json$/u);
      if (artifactMatch) {
        const found = evidence[artifactMatch[1]]?.[artifactMatch[2]];
        if (!found) return send(404, { message: "404 Not Found" });
        return send(200, found);
      }
      return send(404, { message: "404 Not Found" });
    });
    server.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${server.address().port}/api/v4`;
      resolve();
    });
  });
}

afterEach(() => new Promise((resolve) => (server ? server.close(resolve) : resolve())));

let directory;
let envFile;
let outFile;
const logged = [];

const passed = (id, name, finishedAt = RECENT) => ({ id, name, status: "success", finished_at: finishedAt });

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "orbit-reuse-"));
  envFile = join(directory, "reuse.env");
  outFile = join(directory, "image.env");
  writeFileSync(envFile, [
    `ORBIT_INPUTS_FAST_COVERAGE=${KEY}`,
    `ORBIT_INPUTS_FAST_CHECKS=${KEY}`,
    `ORBIT_INPUTS_RIG_CHROMIUM=${KEY}`,
    // #1546: the shard is the unit of evidence, so the gate of `rig_chromium 1/3`
    // reads the variables of its own full name (one definition hash serves all
    // shards, so every shard of a job carries the same key).
    `ORBIT_INPUTS_RIG_CHROMIUM_1_3=${KEY}`,
    `ORBIT_INPUTS_RIG_CHROMIUM_2_3=${KEY}`,
    `ORBIT_INPUTS_RIG_CHROMIUM_3_3=${KEY}`,
    `ORBIT_INPUTS_RIG_WEBKIT=${KEY}`,
    `ORBIT_INPUTS_RIG_WEBKIT_1_4=${KEY}`,
    `ORBIT_INPUTS_RIG_WEBKIT_2_4=${KEY}`,
    `ORBIT_INPUTS_RIG_WEBKIT_3_4=${KEY}`,
    `ORBIT_INPUTS_RIG_WEBKIT_4_4=${KEY}`,
    // #2163: screens_chromium is three chunks, each with its own variable.
    `ORBIT_INPUTS_SCREENS_CHROMIUM=${KEY}`,
    `ORBIT_INPUTS_SCREENS_CHROMIUM_1_3=${KEY}`,
    `ORBIT_INPUTS_SCREENS_CHROMIUM_2_3=${KEY}`,
    `ORBIT_INPUTS_SCREENS_CHROMIUM_3_3=${KEY}`,
    `ORBIT_SOURCE_SMOKE=${SOURCE}`,
    // #2166: smoke is two chunks. classify publishes the job's source key; the per-chunk names are here too,
    // so these tests hold whichever of the two the lookup reads.
    `ORBIT_SOURCE_SMOKE_1_2=${SOURCE}`,
    `ORBIT_SOURCE_SMOKE_2_2=${SOURCE}`,
    "",
  ].join("\n"));
  writeFileSync(outFile, "");
  logged.length = 0;
});

function environment(overrides = {}) {
  return {
    CI_PIPELINE_SOURCE: "merge_request_event",
    CI_PROJECT_ID: "49",
    CI_MERGE_REQUEST_IID: "7",
    CI_PIPELINE_ID: "300",
    ORBIT_REUSE_TOKEN: TOKEN,
    ORBIT_REUSE_API_URL: base,
    ...overrides,
  };
}

const log = (line) => logged.push(String(line));
const emitted = () => readFileSync(envFile, "utf8");
const emittedImage = () => readFileSync(outFile, "utf8");
const lines = () => logged.join("\n");

describe("the source-keyed lookup", () => {
  it("stands on the newest successful run whose evidence names the same key", async () => {
    await start({
      pipelines: [{ id: 299, jobs: [passed(9001, "fast_coverage")] }],
      evidence: { 9001: { "fast-coverage": { job: "fast_coverage", inputs: KEY, pipeline: 299, job_id: 9001, stands_on: null } } },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).toContain("ORBIT_REUSE_FAST_COVERAGE=9001");
    expect(emitted()).toContain("ORBIT_REUSE_FAST_COVERAGE_PIPELINE=299");
    expect(lines()).toContain("fast_coverage: stands on job 9001 from pipeline 299");
  });

  it("treats fast_checks as source-keyed and stands on its own earlier run (#1831)", async () => {
    await start({
      pipelines: [{ id: 299, jobs: [passed(9002, "fast_checks")] }],
      evidence: { 9002: { "fast-checks": { job: "fast_checks", inputs: KEY, pipeline: 299, job_id: 9002, stands_on: null } } },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).toContain("ORBIT_REUSE_FAST_CHECKS=9002");
    expect(lines()).toContain("fast_checks: stands on job 9002 from pipeline 299");
  });

  it("sends the token as a header and never in the URL", async () => {
    await start({
      pipelines: [{ id: 299, jobs: [passed(9001, "fast_coverage")] }],
      evidence: { 9001: { "fast-coverage": { inputs: KEY, pipeline: 299, job_id: 9001 } } },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(seen.tokens.every((value) => value === TOKEN)).toBe(true);
    expect(seen.paths.join("\n")).not.toContain(TOKEN);
  });

  it("does not reuse a run whose key has since changed", async () => {
    await start({
      pipelines: [{ id: 299, jobs: [passed(9001, "fast_coverage")] }],
      evidence: { 9001: { "fast-coverage": { inputs: OTHER_KEY, pipeline: 299, job_id: 9001 } } },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toContain("ORBIT_REUSE_FAST_COVERAGE");
    expect(lines()).toContain("ran on a different key");
  });

  it("does not reuse a job that did not succeed", async () => {
    await start({
      pipelines: [{ id: 299, jobs: [{ id: 9001, name: "fast_coverage", status: "failed", finished_at: RECENT }] }],
      evidence: { 9001: { "fast-coverage": { inputs: KEY, pipeline: 299, job_id: 9001 } } },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toContain("ORBIT_REUSE_FAST_COVERAGE");
    expect(lines()).toContain("fast_coverage: runs");
  });

  // A job that gated itself out is green and has no evidence. Green is not the
  // same as "did the work", and this is the only thing that tells them apart.
  it("does not reuse a green job that left no evidence", async () => {
    await start({ pipelines: [{ id: 299, jobs: [passed(9001, "fast_coverage")] }] });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toContain("ORBIT_REUSE_FAST_COVERAGE");
  });

  it("follows a reused run back to the job that really did the work", async () => {
    await start({
      pipelines: [
        { id: 299, jobs: [passed(9100, "rig_chromium 1/3")] },
        { id: 250, jobs: [passed(8000, "rig_chromium 1/3")] },
      ],
      evidence: {
        9100: {
          // #1546: rig_chromium is sharded, so the job and its evidence file
          // carry the shard's name (the file its slug).
          "rig-chromium-1-3": { inputs: KEY, pipeline: 299, job_id: 9100, stands_on: 8000, stands_on_pipeline: 250 },
        },
      },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    // 8000, not 9100: 9100 stood on it, and 8000 is the run that did the work.
    expect(emitted()).toContain("ORBIT_REUSE_RIG_CHROMIUM_1_3=8000");
    expect(emitted()).toContain("ORBIT_REUSE_RIG_CHROMIUM_1_3_PIPELINE=250");
  });

  it("keeps looking through older pipelines for a job the newest one did not run", async () => {
    await start({
      pipelines: [
        { id: 299, jobs: [passed(9100, "rig_chromium")] },
        { id: 250, jobs: [passed(8000, "fast_coverage")] },
      ],
      evidence: { 8000: { "fast-coverage": { inputs: KEY, pipeline: 250, job_id: 8000 } } },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).toContain("ORBIT_REUSE_FAST_COVERAGE=8000");
  });

  it("never looks at the pipeline it is running in", async () => {
    await start({
      pipelines: [{ id: 300, jobs: [passed(9001, "fast_coverage")] }],
      evidence: { 9001: { "fast-coverage": { inputs: KEY, pipeline: 300, job_id: 9001 } } },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toContain("ORBIT_REUSE_FAST_COVERAGE");
    expect(lines()).toContain("no earlier pipeline");
  });

  it("reuses nothing, and does not throw, when the API cannot be reached", async () => {
    await start();
    const unreachable = `http://127.0.0.1:${server.address().port + 1}/api/v4`;

    await run({ env: environment({ ORBIT_REUSE_API_URL: unreachable }), envFile, now: NOW, log });

    expect(emitted()).not.toContain("ORBIT_REUSE_");
    expect(lines()).toContain("could not be listed");
  });
});

describe("the walk goes project-wide", () => {
  // The point of the whole change: the key names content, so a pass on `dev`
  // against the same content is evidence for a merge request that never ran it.
  it("asks for the project's own pipelines, not this merge request's", async () => {
    await start({
      pipelines: [{ id: 299, ref: "dev", jobs: [passed(9001, "fast_coverage")] }],
      evidence: { 9001: { "fast-coverage": { inputs: KEY, pipeline: 299, job_id: 9001 } } },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(seen.paths[0]).toBe(`/api/v4/projects/49/pipelines?per_page=${MAX_PIPELINES}&order_by=id&sort=desc`);
    expect(seen.paths.join("\n")).not.toContain("merge_requests");
    expect(emitted()).toContain("ORBIT_REUSE_FAST_COVERAGE=9001");
  });

  it("looks no further back than twenty pipelines", async () => {
    const pipelines = Array.from({ length: MAX_PIPELINES + 6 }, (unused, index) => ({
      id: 400 - index,
      jobs: index === MAX_PIPELINES + 5 ? [passed(9001, "fast_coverage")] : [],
    }));
    await start({
      pipelines,
      evidence: { 9001: { "fast-coverage": { inputs: KEY, pipeline: 374, job_id: 9001 } } },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toContain("ORBIT_REUSE_FAST_COVERAGE");
    expect(seen.paths.filter((path) => path.includes("/jobs?")).length).toBe(MAX_PIPELINES);
  });
});

describe("the seven-day limit", () => {
  it("does not reuse a pass older than seven days", async () => {
    await start({
      pipelines: [{ id: 299, jobs: [passed(9001, "fast_coverage", STALE)] }],
      evidence: { 9001: { "fast-coverage": { inputs: KEY, pipeline: 299, job_id: 9001 } } },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toContain("ORBIT_REUSE_FAST_COVERAGE");
    expect(lines()).toContain("finished too long ago");
    // And never even reads the evidence, so a stale artefact costs no request.
    expect(seen.paths.join("\n")).not.toContain("ci-evidence");
  });

  // D1-S2 (#1151): the candidate here is the job that *found* the pass, not
  // the job that ran it, and it always finishes "just now" -- so without
  // following stands_on to check the real run's own age, a chain of same-day
  // reuses would keep one pass from 8 days ago alive forever.
  it("does not reuse a chain of reuses standing on a pass older than seven days", async () => {
    await start({
      pipelines: [
        { id: 299, jobs: [passed(9001, "fast_coverage", RECENT)] },
        { id: 100, jobs: [passed(7000, "fast_coverage", STALE)] },
      ],
      evidence: {
        9001: {
          "fast-coverage": { inputs: KEY, pipeline: 299, job_id: 9001, stands_on: 7000, stands_on_pipeline: 100 },
        },
      },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toContain("ORBIT_REUSE_FAST_COVERAGE");
    expect(lines()).toContain("the one that really ran, finished too long ago");
  });

  it("does not reuse a pass whose finish time the API did not report", async () => {
    await start({
      pipelines: [{ id: 299, jobs: [{ id: 9001, name: "fast_coverage", status: "success" }] }],
      evidence: { 9001: { "fast-coverage": { inputs: KEY, pipeline: 299, job_id: 9001 } } },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toContain("ORBIT_REUSE_FAST_COVERAGE");
    expect(lines()).toContain("no finish time");
  });
});

describe("the escape hatches", () => {
  async function withOnePass() {
    await start({
      pipelines: [{ id: 299, jobs: [passed(9001, "fast_coverage")] }],
      evidence: { 9001: { "fast-coverage": { inputs: KEY, pipeline: 299, job_id: 9001 } } },
    });
  }

  it("asks nothing when the merge request is labelled 'ci: rerun'", async () => {
    await withOnePass();

    await run({ env: environment({ CI_MERGE_REQUEST_LABELS: "type: chore,ci: rerun" }), envFile, now: NOW, log });

    expect(seen.paths).toEqual([]);
    expect(emitted()).not.toContain("ORBIT_REUSE_FAST_COVERAGE");
    expect(lines()).toContain("ci: rerun");
  });

  it("is not turned off by some other label", async () => {
    await withOnePass();

    await run({ env: environment({ CI_MERGE_REQUEST_LABELS: "ci: acceptance" }), envFile, now: NOW, log });

    expect(emitted()).toContain("ORBIT_REUSE_FAST_COVERAGE=9001");
  });

  it("asks nothing when ORBIT_REUSE is off", async () => {
    await withOnePass();

    await run({ env: environment({ ORBIT_REUSE: "off" }), envFile, now: NOW, log });

    expect(seen.paths).toEqual([]);
    expect(lines()).toContain("ORBIT_REUSE=off");
  });

  it("asks nothing at all when there is no token", async () => {
    await withOnePass();

    await run({ env: environment({ ORBIT_REUSE_TOKEN: "" }), envFile, now: NOW, log });

    expect(seen.paths).toEqual([]);
    expect(emitted()).not.toContain("ORBIT_REUSE_");
    expect(lines()).toContain("ORBIT_REUSE_TOKEN");
  });

  // What #898 used. It can push, and it is protected since #1084: the lookup
  // reads ORBIT_REUSE_TOKEN alone and never falls back to it (#1412).
  it("does not fall back to BASE_REPIN_TOKEN when ORBIT_REUSE_TOKEN is unset", async () => {
    await withOnePass();

    await run({
      env: environment({ ORBIT_REUSE_TOKEN: "", BASE_REPIN_TOKEN: TOKEN }), envFile, now: NOW, log,
    });

    expect(seen.paths).toEqual([]);
    expect(seen.tokens).toEqual([]);
    expect(emitted()).not.toContain("ORBIT_REUSE_");
    expect(lines()).toContain("ORBIT_REUSE_TOKEN");
  });

  // ADR-0028 section 2: delivery branches never consume evidence; they record it.
  it("reuses nothing outside a merge request", async () => {
    await withOnePass();

    await run({ env: environment({ CI_PIPELINE_SOURCE: "push" }), envFile, now: NOW, log });

    expect(seen.paths).toEqual([]);
    expect(emitted()).not.toContain("ORBIT_REUSE_");
  });
});

describe("the image jobs' keys", () => {
  const environmentWithImage = (overrides = {}) =>
    environment({ ORBIT_IMAGE_CONTENT_ID: CONTENT_ID, ...overrides });
  const smokeKey = () => compositeKey("smoke", SOURCE, CONTENT_ID);
  // #2166: smoke is `smoke 1/2` and `smoke 2/2`; both carry the one key, under their own variables, and nothing is
  // written under the bare name.
  const expectChunkKeys = () => {
    expect(emittedImage()).toContain(`ORBIT_INPUTS_SMOKE_1_2=${smokeKey()}`);
    expect(emittedImage()).toContain(`ORBIT_INPUTS_SMOKE_2_2=${smokeKey()}`);
    expect(emittedImage()).not.toMatch(/^ORBIT_INPUTS_SMOKE=/mu);
  };

  it("finishes each key from the source key and the image content ID", async () => {
    await start({ pipelines: [] });

    await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

    expectChunkKeys();
    // classify's own file is left alone: the two are separate artefacts.
    expect(emitted()).not.toContain("ORBIT_INPUTS_SMOKE");
  });

  it("stands on a run whose evidence names that finished key", async () => {
    await start({
      pipelines: [{ id: 299, ref: "dev", jobs: [passed(9001, "smoke 1/2")] }],
      evidence: { 9001: { "smoke-1-2": { inputs: compositeKey("smoke", SOURCE, CONTENT_ID), job_id: 9001 } } },
    });

    await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

    // The chunk that passed stands, by its own name; the other runs; nothing is decided for the whole job (#2166 point 18).
    expect(emittedImage()).toContain("ORBIT_REUSE_SMOKE_1_2=9001");
    expect(emittedImage()).not.toMatch(/ORBIT_REUSE_SMOKE_2_2|ORBIT_REUSE_SMOKE=/u);
    expect(lines()).toContain("smoke 2/2: runs");
    expect(seen.paths).toContain("/api/v4/projects/49/jobs/9001/artifacts/ci-evidence/smoke-1-2.json");
  });

  it("stands on both chunks when each passed with its own evidence, and on neither by the other's evidence (#2166 point 18)", async () => {
    await start({
      pipelines: [{ id: 299, ref: "dev", jobs: [passed(9001, "smoke 1/2"), passed(9002, "smoke 2/2")] }],
      evidence: {
        9001: { "smoke-1-2": { inputs: smokeKey(), job_id: 9001 } },
        9002: { "smoke-2-2": { inputs: smokeKey(), job_id: 9002 } },
      },
    });

    await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

    expect(emittedImage()).toContain("ORBIT_REUSE_SMOKE_1_2=9001");
    expect(emittedImage()).toContain("ORBIT_REUSE_SMOKE_2_2=9002");
  });

  it("runs chunk 2 when only chunk 1's pass is on record, and when chunk 2's job carries chunk 1's evidence file", async () => {
    await start({
      pipelines: [{ id: 299, ref: "dev", jobs: [passed(9002, "smoke 2/2")] }],
      evidence: { 9002: { "smoke-1-2": { inputs: smokeKey(), job_id: 9002 } } },
    });

    await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

    expect(emittedImage()).not.toMatch(/ORBIT_REUSE_SMOKE/u);
  });

  it("does not stand on the old single smoke job's pass for either chunk (#2166 point 18)", async () => {
    await start({
      pipelines: [{ id: 299, ref: "dev", jobs: [passed(9001, "smoke")] }],
      evidence: { 9001: { smoke: { inputs: smokeKey(), job_id: 9001 } } },
    });

    await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

    expect(emittedImage()).not.toMatch(/ORBIT_REUSE_SMOKE(?!_WEBKIT|_LOCAL)/u);
    expect(seen.paths.filter((path) => path.endsWith("/ci-evidence/smoke.json")), "no read of an evidence file named smoke").toEqual([]);
  });

  // A different image is a different thing under test, whatever the checkout
  // says. This is the axis the deny-list for src/** and web/** rests on.
  it("does not stand on a run of the same source against another image", async () => {
    await start({
      pipelines: [{ id: 299, jobs: [passed(9001, "smoke 1/2")] }],
      evidence: { 9001: { "smoke-1-2": { inputs: compositeKey("smoke", SOURCE, "another-content-id"), job_id: 9001 } } },
    });

    await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

    expect(emittedImage()).not.toContain("ORBIT_REUSE_SMOKE");
  });

  // Delivery pipelines are where the evidence the merge requests stand on comes
  // from, so the keys have to be written even where nothing is looked up.
  it("writes the keys on a delivery pipeline, which consumes nothing", async () => {
    await start({ pipelines: [{ id: 299, jobs: [passed(9001, "smoke 1/2")] }] });

    await run({
      env: environmentWithImage({ CI_PIPELINE_SOURCE: "push" }), envFile, artefact: "image", outFile, now: NOW, log,
    });

    expectChunkKeys();
    expect(emittedImage()).not.toContain("ORBIT_REUSE_SMOKE");
    expect(seen.paths).toEqual([]);
  });

  it("writes the keys, and reuses nothing, when the lookup is turned off", async () => {
    await start({ pipelines: [] });

    await run({
      env: environmentWithImage({ ORBIT_REUSE: "off" }), envFile, artefact: "image", outFile, now: NOW, log,
    });

    expectChunkKeys();
  });

  // No content ID means no artefact axis, so there is no key any of the six can
  // be compared on -- and no evidence worth recording either.
  it("writes no key at all when the content ID is missing", async () => {
    await start({ pipelines: [] });

    await run({ env: environment(), envFile, artefact: "image", outFile, now: NOW, log });

    expect(emittedImage()).toBe("");
    expect(lines()).toContain("ORBIT_IMAGE_CONTENT_ID is unset");
  });

  // #2165 points 1 and 6: smoke_webkit is two chunks, `smoke_webkit 1/2` (desktop) and `smoke_webkit 2/2` (phone),
  // each the unit of evidence under its own name; the second WebKit job of the old plan stays retired.
  describe("smoke_webkit in two chunks (#2165)", () => {
    const retired = ["smoke_webkit", "mobile"].join("_");
    const webkitKey = () => compositeKey("smoke_webkit", SOURCE, CONTENT_ID);
    const withSource = () => writeFileSync(envFile, `ORBIT_SOURCE_SMOKE_WEBKIT=${SOURCE}\nORBIT_SOURCE_${retired.toUpperCase()}=${SOURCE}\n`);

    it("writes one key per chunk, none under the bare name and none for the retired job", async () => {
      withSource();
      await start({ pipelines: [] });

      await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

      expect(emittedImage()).toContain(`ORBIT_INPUTS_SMOKE_WEBKIT_1_2=${webkitKey()}`);
      expect(emittedImage()).toContain(`ORBIT_INPUTS_SMOKE_WEBKIT_2_2=${webkitKey()}`);
      expect(emittedImage()).not.toMatch(/^ORBIT_INPUTS_SMOKE_WEBKIT=/mu);
      expect(emittedImage()).not.toContain(retired.toUpperCase());
      expect(lines()).toContain("smoke_webkit 1/2: runs");
      expect(lines()).toContain("smoke_webkit 2/2: runs");
      expect(lines()).not.toContain(retired);
    });

    it("stands on a chunk that passed with its own evidence, and runs the other", async () => {
      withSource();
      await start({
        pipelines: [{ id: 299, ref: "dev", jobs: [passed(9001, "smoke_webkit 1/2")] }],
        evidence: { 9001: { "smoke-webkit-1-2": { inputs: webkitKey(), job_id: 9001 } } },
      });

      await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

      expect(emittedImage()).toContain("ORBIT_REUSE_SMOKE_WEBKIT_1_2=9001");
      expect(emittedImage()).not.toMatch(/ORBIT_REUSE_SMOKE_WEBKIT_2_2|ORBIT_REUSE_SMOKE_WEBKIT=/u);
      expect(lines()).toContain("smoke_webkit 2/2: runs");
    });

    it("stands on both chunks when each passed with its own evidence", async () => {
      withSource();
      await start({
        pipelines: [{ id: 299, ref: "dev", jobs: [passed(9001, "smoke_webkit 1/2"), passed(9002, "smoke_webkit 2/2")] }],
        evidence: {
          9001: { "smoke-webkit-1-2": { inputs: webkitKey(), job_id: 9001 } },
          9002: { "smoke-webkit-2-2": { inputs: webkitKey(), job_id: 9002 } },
        },
      });

      await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

      expect(emittedImage()).toContain("ORBIT_REUSE_SMOKE_WEBKIT_1_2=9001");
      expect(emittedImage()).toContain("ORBIT_REUSE_SMOKE_WEBKIT_2_2=9002");
    });

    it("runs chunk 2 when only chunk 1 passed, and when chunk 2's job carries chunk 1's evidence file (a pass by one never stands in for the other)", async () => {
      withSource();
      await start({
        pipelines: [{ id: 299, ref: "dev", jobs: [passed(9002, "smoke_webkit 2/2")] }],
        evidence: { 9002: { "smoke-webkit-1-2": { inputs: webkitKey(), job_id: 9002 } } },
      });

      await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

      expect(emittedImage()).not.toMatch(/ORBIT_REUSE_SMOKE_WEBKIT/u);
    });

    it("does not stand on the old single smoke_webkit job's pass for either chunk", async () => {
      withSource();
      await start({
        pipelines: [{ id: 299, ref: "dev", jobs: [passed(9001, "smoke_webkit")] }],
        evidence: { 9001: { "smoke-webkit": { inputs: webkitKey(), job_id: 9001 } } },
      });

      await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

      expect(emittedImage()).not.toMatch(/ORBIT_REUSE_SMOKE_WEBKIT/u);
      expect(seen.paths.filter((path) => path.endsWith("/ci-evidence/smoke-webkit.json")), "no read of an evidence file named smoke_webkit").toEqual([]);
    });
  });

  // #1741: launcher_install_compat is two chunks, `launcher_install_compat 1/2` and `launcher_install_compat 2/2`,
  // each the unit of evidence under its own name, as the two smoke jobs are: a pass of chunk 1 never lets chunk 2 be skipped.
  describe("launcher_install_compat in two chunks (#1741)", () => {
    const compatKey = () => compositeKey("launcher_install_compat", SOURCE, CONTENT_ID);
    const withSource = () => writeFileSync(envFile, `ORBIT_SOURCE_LAUNCHER_INSTALL_COMPAT=${SOURCE}\n`);

    it("writes one key per chunk and none under the bare name", async () => {
      withSource();
      await start({ pipelines: [] });

      await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

      expect(emittedImage()).toContain(`ORBIT_INPUTS_LAUNCHER_INSTALL_COMPAT_1_2=${compatKey()}`);
      expect(emittedImage()).toContain(`ORBIT_INPUTS_LAUNCHER_INSTALL_COMPAT_2_2=${compatKey()}`);
      expect(emittedImage()).not.toMatch(/^ORBIT_INPUTS_LAUNCHER_INSTALL_COMPAT=/mu);
      expect(lines()).toContain("launcher_install_compat 1/2: runs");
      expect(lines()).toContain("launcher_install_compat 2/2: runs");
    });

    it("stands on a chunk that passed with its own evidence, and runs the other", async () => {
      withSource();
      await start({
        pipelines: [{ id: 299, ref: "dev", jobs: [passed(9001, "launcher_install_compat 1/2")] }],
        evidence: { 9001: { "launcher-install-compat-1-2": { inputs: compatKey(), job_id: 9001 } } },
      });

      await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

      expect(emittedImage()).toContain("ORBIT_REUSE_LAUNCHER_INSTALL_COMPAT_1_2=9001");
      expect(emittedImage()).not.toMatch(/ORBIT_REUSE_LAUNCHER_INSTALL_COMPAT_2_2|ORBIT_REUSE_LAUNCHER_INSTALL_COMPAT=/u);
      expect(lines()).toContain("launcher_install_compat 2/2: runs");
    });

    it("stands on both chunks when each passed with its own evidence", async () => {
      withSource();
      await start({
        pipelines: [{ id: 299, ref: "dev", jobs: [passed(9001, "launcher_install_compat 1/2"), passed(9002, "launcher_install_compat 2/2")] }],
        evidence: {
          9001: { "launcher-install-compat-1-2": { inputs: compatKey(), job_id: 9001 } },
          9002: { "launcher-install-compat-2-2": { inputs: compatKey(), job_id: 9002 } },
        },
      });

      await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

      expect(emittedImage()).toContain("ORBIT_REUSE_LAUNCHER_INSTALL_COMPAT_1_2=9001");
      expect(emittedImage()).toContain("ORBIT_REUSE_LAUNCHER_INSTALL_COMPAT_2_2=9002");
    });

    it("runs chunk 1 when only chunk 2 passed, and chunk 2 when only chunk 1 passed, and when chunk 2's job carries chunk 1's evidence file", async () => {
      withSource();
      await start({
        pipelines: [{ id: 299, ref: "dev", jobs: [passed(9002, "launcher_install_compat 2/2")] }],
        evidence: { 9002: { "launcher-install-compat-1-2": { inputs: compatKey(), job_id: 9002 } } },
      });

      await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

      expect(emittedImage()).not.toMatch(/ORBIT_REUSE_LAUNCHER_INSTALL_COMPAT/u);
    });

    it("does not stand on the old single launcher_install_compat job's pass for either chunk", async () => {
      withSource();
      await start({
        pipelines: [{ id: 299, ref: "dev", jobs: [passed(9001, "launcher_install_compat")] }],
        evidence: { 9001: { "launcher-install-compat": { inputs: compatKey(), job_id: 9001 } } },
      });

      await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

      expect(emittedImage()).not.toMatch(/ORBIT_REUSE_LAUNCHER_INSTALL_COMPAT/u);
    });
  });

  it("leaves a job out when classify published no source key for it", async () => {
    writeFileSync(envFile, `ORBIT_INPUTS_FAST_COVERAGE=${KEY}\n`);
    await start({ pipelines: [] });

    await run({ env: environmentWithImage(), envFile, artefact: "image", outFile, now: NOW, log });

    expect(emittedImage()).toBe("");
    expect(lines()).toMatch(/smoke( 1\/2)?: classify published no source key/u);
  });
});

// v0.3.2 audit D-F17. Fails on current code: successfulJobs counts only
// status === "success", so a browser job that exited 3 (a quarantined test;
// GitLab records status failed with allow_failure true) is never reused.
describe("a job that failed with an allowed exit code (D-F17)", () => {
  const allowedFailure = (id, name) => ({
    id,
    name,
    status: "failed",
    allow_failure: true,
    finished_at: RECENT,
  });

  it("is reused when status is failed and allow_failure is true, highest id winning", async () => {
    await start({
      pipelines: [{ id: 299, jobs: [allowedFailure(9001, "fast_coverage"), allowedFailure(9002, "fast_coverage")] }],
      evidence: {
        9001: { "fast-coverage": { job: "fast_coverage", inputs: KEY, pipeline: 299, job_id: 9001, stands_on: null } },
        9002: { "fast-coverage": { job: "fast_coverage", inputs: KEY, pipeline: 299, job_id: 9002, stands_on: null } },
      },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).toContain("ORBIT_REUSE_FAST_COVERAGE=9002");
  });

  it("is not reused when status is failed and allow_failure is false", async () => {
    await start({
      pipelines: [
        {
          id: 299,
          jobs: [{ id: 9001, name: "fast_coverage", status: "failed", allow_failure: false, finished_at: RECENT }],
        },
      ],
      evidence: { 9001: { "fast-coverage": { job: "fast_coverage", inputs: KEY, pipeline: 299, job_id: 9001, stands_on: null } } },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toContain("ORBIT_REUSE_FAST_COVERAGE");
  });
});

/*
 * #1546 (design note 52876): a sharded candidate is the GitLab jobs
 * `name 1/N` ... `name N/N`. The lookup decides each shard on its own, by the
 * shard's full name, so shard 1's pass never stands for shard 2, and a change
 * of N orphans the old evidence. The evidence file is named by the job's slug
 * (CI_JOB_NAME_SLUG), because the slash in `rig_webkit 1/4` would make a folder.
 */
describe("sharded candidates (#1546)", () => {
  const shardPass = (id, name) => ({ id, name, status: "success", finished_at: RECENT });
  const evidenceFor = (id, slug, extra = {}) => ({ [id]: { [slug]: { inputs: KEY, pipeline: 299, job_id: id, stands_on: null, ...extra } } });

  it("stands on shard 1's pass for shard 1 only, and runs shard 2", async () => {
    await start({
      pipelines: [{ id: 299, ref: "dev", jobs: [shardPass(9301, "rig_webkit 1/4")] }],
      evidence: evidenceFor(9301, "rig-webkit-1-4"),
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).toContain("ORBIT_REUSE_RIG_WEBKIT_1_4=9301");
    expect(emitted()).toContain("ORBIT_REUSE_RIG_WEBKIT_1_4_PIPELINE=299");
    expect(emitted()).not.toMatch(/ORBIT_REUSE_RIG_WEBKIT_2_4/u);
    expect(emitted()).not.toMatch(/ORBIT_REUSE_RIG_WEBKIT_3_4/u);
    expect(emitted()).not.toMatch(/ORBIT_REUSE_RIG_WEBKIT_4_4/u);
    // Nothing is decided for the job as a whole.
    expect(emitted()).not.toMatch(/ORBIT_REUSE_RIG_WEBKIT=/u);
    expect(lines()).toContain("rig_webkit 1/4: stands on job 9301 from pipeline 299");
    expect(lines()).toContain("rig_webkit 2/4: runs");
    expect(lines()).toContain("rig_webkit 3/4: runs");
    expect(lines()).toContain("rig_webkit 4/4: runs");
  });

  it("reads each shard's evidence by its slug, never by a name with a space or a slash in it", async () => {
    await start({
      pipelines: [{ id: 299, ref: "dev", jobs: [shardPass(9301, "rig_webkit 1/4")] }],
      evidence: evidenceFor(9301, "rig-webkit-1-4"),
    });

    await run({ env: environment(), envFile, now: NOW, log });

    const reads = seen.paths.filter((path) => path.includes("/artifacts/"));
    expect(reads.length, "an evidence file was asked for").toBeGreaterThan(0);
    expect(reads).toContain("/api/v4/projects/49/jobs/9301/artifacts/ci-evidence/rig-webkit-1-4.json");
    for (const path of reads) expect(path, path).not.toMatch(/%2F|%20|\/rig_webkit|1\/3/iu);
  });

  it("does not let one shard's evidence stand for another's", async () => {
    // Shard 2's job name carrying shard 1's evidence file: the key matches, the
    // slug does not, so there is nothing to read for it.
    await start({
      pipelines: [{ id: 299, ref: "dev", jobs: [shardPass(9302, "rig_webkit 2/4")] }],
      evidence: evidenceFor(9302, "rig-webkit-1-4"),
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toMatch(/ORBIT_REUSE_RIG_WEBKIT/u);
  });

  it("stands on every shard when every shard passed", async () => {
    await start({
      pipelines: [{
        id: 299,
        ref: "dev",
        jobs: [1, 2, 3, 4].map((n) => shardPass(9300 + n, `rig_webkit ${n}/4`)),
      }],
      evidence: Object.assign({}, ...[1, 2, 3, 4].map((n) => evidenceFor(9300 + n, `rig-webkit-${n}-4`))),
    });

    await run({ env: environment(), envFile, now: NOW, log });

    for (const n of [1, 2, 3, 4]) expect(emitted()).toContain(`ORBIT_REUSE_RIG_WEBKIT_${n}_4=${9300 + n}`);
  });

  it("ignores an evidence set from a parallel: 2 run once shards is 4", async () => {
    await start({
      pipelines: [{
        id: 299,
        ref: "dev",
        jobs: [shardPass(9401, "rig_webkit 1/2"), shardPass(9402, "rig_webkit 2/2")],
      }],
      evidence: {
        ...evidenceFor(9401, "rig-webkit-1-2"),
        ...evidenceFor(9402, "rig-webkit-2-2"),
      },
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toMatch(/ORBIT_REUSE_RIG_WEBKIT/u);
    for (const n of [1, 2, 3, 4]) expect(lines()).toContain(`rig_webkit ${n}/4: runs`);
  });

  it("still looks up an unsharded candidate by its own name", async () => {
    // #2163: screens_chromium is sharded now; fast_checks is one that is not.
    await start({
      pipelines: [{ id: 299, ref: "dev", jobs: [shardPass(9501, "fast_checks")] }],
      evidence: evidenceFor(9501, "fast-checks"),
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).toContain("ORBIT_REUSE_FAST_CHECKS=9501");
    expect(lines()).toContain("fast_checks: stands on job 9501 from pipeline 299");
  });

  // #2163 point 10: each screens_chromium chunk reads and reuses its own evidence, under its own name.
  it("stands on one screens_chromium chunk's pass for that chunk only, and runs the other two", async () => {
    await start({
      pipelines: [{ id: 299, ref: "dev", jobs: [shardPass(9601, "screens_chromium 2/3")] }],
      evidence: evidenceFor(9601, "screens-chromium-2-3"),
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).toContain("ORBIT_REUSE_SCREENS_CHROMIUM_2_3=9601");
    expect(emitted()).not.toMatch(/ORBIT_REUSE_SCREENS_CHROMIUM_1_3|ORBIT_REUSE_SCREENS_CHROMIUM_3_3|ORBIT_REUSE_SCREENS_CHROMIUM=/u);
    expect(lines()).toContain("screens_chromium 2/3: stands on job 9601 from pipeline 299");
    expect(lines()).toContain("screens_chromium 1/3: runs");
    expect(lines()).toContain("screens_chromium 3/3: runs");
    expect(seen.paths).toContain("/api/v4/projects/49/jobs/9601/artifacts/ci-evidence/screens-chromium-2-3.json");
  });

  it("does not let the old single screens_chromium job's pass stand for any chunk", async () => {
    await start({
      pipelines: [{ id: 299, ref: "dev", jobs: [shardPass(9602, "screens_chromium")] }],
      evidence: evidenceFor(9602, "screens-chromium"),
    });

    await run({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toMatch(/ORBIT_REUSE_SCREENS_CHROMIUM/u);
    for (const n of [1, 2, 3]) expect(lines()).toContain(`screens_chromium ${n}/3: runs`);
  });
});
