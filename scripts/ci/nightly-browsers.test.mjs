import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  ISSUE_TITLE,
  MAX_TEST_LINES,
  TAP_FLOOR_TITLE,
  failingScreens,
  failingTests,
  main,
  nearestMilestone,
  nightlyVerdict,
  plainLog,
} from "./nightly-browsers.mjs";
import { jobBlocks } from "../test-support/gitlab-ci.mjs";

/*
 * The nightly browser run's two questions (#1412), against a real HTTP
 * server standing in for GitLab: has dev moved since the last nightly, and
 * file the failure once.
 *
 * `moved` must only ever err toward running; `report` must file one issue,
 * not one a night. Most of what follows is about those two directions.
 */

const TOKEN = "TEST-NIGHTLY-TOKEN-NOT-REAL";
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

let server;
let seen;

// pipelines: [{ id, sha, status, ref, source, updated_at, jobs: [name | { id, name }] }], newest first.
// traces: { [jobId]: log text }, served at /jobs/:id/trace.
function start({ pipelines = [], issues = [], milestones = [], failedJobs = [], traces = {}, fail = {}, failStatusLookup = false } = {}) {
  seen = { requests: [], tokens: [], created: null, noted: null, createdAll: [], notedAll: [] };
  return new Promise((resolve) => {
    server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const url = new URL(request.url, "http://localhost");
        seen.requests.push(`${request.method} ${url.pathname}${url.search}`);
        seen.tokens.push(request.headers["private-token"]);
        const send = (status, body) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(typeof body === "string" ? body : JSON.stringify(body));
        };
        const path = url.pathname.replace("/api/v4/projects/49", "");
        for (const [prefix, status] of Object.entries(fail)) {
          if (path.startsWith(prefix)) return send(status, { message: "boom" });
        }
        if (request.method === "GET" && path === "/pipelines") {
          const sha = url.searchParams.get("sha");
          const ref = url.searchParams.get("ref");
          const status = url.searchParams.get("status");
          const source = url.searchParams.get("source");
          if (status && failStatusLookup) return send(500, { message: "boom" });
          return send(
            200,
            pipelines
              .filter((pipeline) => (source ? source === (pipeline.source ?? "schedule") : true))
              .filter((pipeline) => (status ? pipeline.status === status : true))
              .filter((pipeline) => (sha ? pipeline.sha === sha : ref ? (pipeline.ref ?? "dev") === ref : true))
              .map(({ id, sha: pipelineSha, status, ref: pipelineRef, updated_at: updatedAt }) => ({
                id,
                sha: pipelineSha,
                status,
                ref: pipelineRef ?? "dev",
                ...(updatedAt ? { updated_at: updatedAt } : {}),
                web_url: `https://gitlab.example.test/ai/orbit/-/pipelines/${id}`,
              })),
          );
        }
        const jobs = path.match(/^\/pipelines\/(\d+)\/jobs$/u);
        if (jobs && request.method === "GET") {
          if (url.searchParams.get("scope[]") === "failed") return send(200, failedJobs);
          const pipeline = pipelines.find((entry) => entry.id === Number(jobs[1]));
          // A job is a name, or { id, name } when a test reads its log. A bare name
          // gets the id pipelineId * 10 + index.
          return send(
            200,
            (pipeline?.jobs ?? ["classify"]).map((job, index) => {
              const { id, name } = typeof job === "string" ? { id: Number(jobs[1]) * 10 + index, name: job } : job;
              return { id, name, status: "success" };
            }),
          );
        }
        const trace = path.match(/^\/jobs\/(\d+)\/trace$/u);
        if (trace) return send(200, traces[trace[1]] ?? "");
        if (request.method === "GET" && path === "/issues") {
          // Honour the query as GitLab does (T-Q1): without state=opened a closed issue
          // is listed, without the title search the page is just the newest per_page.
          const state = url.searchParams.get("state");
          const search = url.searchParams.get("search");
          const perPage = Number(url.searchParams.get("per_page") ?? 20);
          return send(
            200,
            issues
              .filter((issue) => (state ? (issue.state ?? "opened") === state : true))
              .filter((issue) => (search ? issue.title.toLowerCase().includes(search.toLowerCase()) : true))
              .slice(0, perPage),
          );
        }
        if (request.method === "GET" && path === "/milestones") return send(200, milestones);
        const note = path.match(/^\/issues\/(\d+)\/notes$/u);
        if (note && request.method === "POST") {
          seen.noted = { iid: Number(note[1]), ...JSON.parse(Buffer.concat(chunks).toString()) };
          seen.notedAll.push(seen.noted);
          return send(201, { id: 1 });
        }
        if (request.method === "POST" && path === "/issues") {
          seen.created = JSON.parse(Buffer.concat(chunks).toString());
          seen.createdAll.push(seen.created);
          return send(201, { iid: 77 });
        }
        return send(404, { message: "404 Not Found" });
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}/api/v4`));
  });
}

afterEach(() => new Promise((resolve) => (server ? server.close(resolve) : resolve())));

async function run(argv, env) {
  const out = [];
  const err = [];
  const code = await main(argv, env, { out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const base = (api) => ({
  ORBIT_NIGHTLY_API_URL: api,
  CI_PROJECT_ID: "49",
  CI_PIPELINE_ID: "100",
  CI_PIPELINE_URL: "https://gitlab.example.test/ai/orbit/-/pipelines/100",
  CI_COMMIT_SHA: SHA,
  ORBIT_REUSE_TOKEN: TOKEN,
});

describe("moved", () => {
  it("is idle when the last nightly ran on this very commit", async () => {
    const api = await start({ pipelines: [{ id: 90, sha: SHA, status: "success" }] });
    const result = await run(["moved"], base(api));
    expect(result).toMatchObject({ code: 0, out: "idle" });
    expect(seen.tokens.every((token) => token === TOKEN)).toBe(true);
  });

  // #2124: a nightly that did not pass on this commit is no reason to stay idle.
  it.each(["failed", "running", "pending"])("runs when the last nightly on this very commit is %s, and logs its id and status", async (status) => {
    const api = await start({ pipelines: [{ id: 90, sha: SHA, status }] });
    const result = await run(["moved"], base(api));
    expect(result).toMatchObject({ code: 0, out: "run" });
    expect(result.err).toMatch(/pipeline 90\b/u);
    expect(result.err).toContain(status);
  });

  it("stays idle when the last nightly on this commit passed, whatever older ones did", async () => {
    const api = await start({
      pipelines: [
        { id: 90, sha: SHA, status: "success" },
        { id: 80, sha: SHA, status: "failed" },
      ],
    });
    expect(await run(["moved"], base(api))).toMatchObject({ code: 0, out: "idle" });
  });

  it("runs when dev has moved, when no nightly has run, and when the last one failed on an older commit", async () => {
    for (const pipelines of [
      [{ id: 90, sha: OTHER_SHA, status: "success" }],
      [],
      [{ id: 90, sha: OTHER_SHA, status: "failed" }],
    ]) {
      const api = await start({ pipelines });
      expect((await run(["moved"], base(api))).out).toBe("run");
      await new Promise((resolve) => server.close(resolve));
      server = undefined;
    }
  });

  it("skips another schedule's pipeline: one with no classify job is not a nightly", async () => {
    const api = await start({
      pipelines: [
        { id: 95, sha: SHA, status: "success", jobs: ["renovate"] },
        { id: 90, sha: OTHER_SHA, status: "success" },
      ],
    });
    expect((await run(["moved"], base(api))).out).toBe("run");
  });

  it("ignores its own pipeline and a cancelled one", async () => {
    const api = await start({
      pipelines: [
        { id: 100, sha: SHA, status: "running" },
        { id: 99, sha: SHA, status: "canceled" },
        { id: 90, sha: OTHER_SHA, status: "success" },
      ],
    });
    expect((await run(["moved"], base(api))).out).toBe("run");
  });

  it("only looks at dev's schedule pipelines", async () => {
    const api = await start({ pipelines: [{ id: 90, sha: SHA, status: "success", ref: "other" }] });
    expect((await run(["moved"], base(api))).out).toBe("run");
    // The yield check's four preview/main requests come first (#1546); the
    // nightly lookup is the one that names the schedule.
    const nightlyLookup = seen.requests.find((request) => request.includes("source=schedule"));
    expect(nightlyLookup).toContain("ref=dev");
  });

  it("runs, and exits 0, when GitLab cannot be asked or does not answer", async () => {
    const api = await start({ fail: { "/pipelines": 500 } });
    expect(await run(["moved"], base(api))).toMatchObject({ code: 0, out: "run" });
    const noToken = { ...base(api), ORBIT_REUSE_TOKEN: "" };
    expect(await run(["moved"], noToken)).toMatchObject({ code: 0, out: "run" });
    expect((await run(["moved"], noToken)).err).toMatch(/token unknown\): running/u);
  });
});

// L-S1 (#1584): a night that yielded to a promotion, or sat idle, ran classify
// and nothing else. Its pipeline ends green, but it is not the last run: counted
// as one, it would hide the commit from every later night until dev moved. The
// signal is the verdict classify logs, `nightly browser run: <verdict>`.
describe("moved does not count a night that tested nothing", () => {
  const classifyJob = (pipelineId) => ({ id: pipelineId * 10 + 1, name: "classify" });
  const night = (id, sha, extra = {}) => ({
    id,
    sha,
    status: "success",
    jobs: [classifyJob(id), { id: id * 10 + 2, name: "smoke" }],
    ...extra,
  });
  const log = (verdict) => `Running with the runner\nclassified the changes\nnightly browser run: ${verdict}\nCleaning up\n`;
  const traceRequests = () => seen.requests.filter((request) => request.includes("/trace"));

  it("runs when the last nightly on this commit yielded", async () => {
    const api = await start({
      pipelines: [night(90, SHA)],
      traces: { 901: log("yield") },
    });
    const result = await run(["moved"], base(api));
    expect(result.out).toBe("run");
    expect(result.err).toMatch(/pipeline 90\b/u);
    expect(result.err).toMatch(/yield/u);
    expect(seen.tokens.every((token) => token === TOKEN)).toBe(true);
    expect(seen.requests.some((request) => request.startsWith("GET ") && request.includes("/jobs/901/trace"))).toBe(true);
  });

  it("walks past yielded and idle nights to the one that ran", async () => {
    const traces = { 921: log("yield"), 911: log("idle"), 901: log("run") };
    const api = await start({ pipelines: [night(92, SHA), night(91, SHA), night(90, SHA)], traces });
    const result = await run(["moved"], base(api));
    expect(result.out).toBe("idle");
    expect(result.err).toMatch(/pipeline 92\b/u);
    expect(result.err).toMatch(/pipeline 91\b/u);
    expect(result.err).toMatch(/not counted/iu);
    await new Promise((resolve) => server.close(resolve));
    server = undefined;

    const older = await start({ pipelines: [night(92, SHA), night(91, SHA), night(90, OTHER_SHA)], traces });
    const moved = await run(["moved"], base(older));
    expect(moved.out).toBe("run");
    expect(moved.err).toMatch(/pipeline 92\b/u);
    expect(moved.err).toMatch(/pipeline 91\b/u);
  });

  it("still counts a night whose log says it ran, and one with no verdict line at all", async () => {
    for (const trace of [log("run"), "Running with the runner\nan older-shaped log\n"]) {
      const api = await start({ pipelines: [night(90, SHA)], traces: { 901: trace } });
      expect((await run(["moved"], base(api))).out).toBe("idle");
      await new Promise((resolve) => server.close(resolve));
      server = undefined;
    }
  });

  it("does not mistake the echoed command for the verdict, and reads past colour codes and carriage returns", async () => {
    const trace = [
      '$ echo "nightly browser run: ${verdict}"',
      "\u001b[0Knightly browser run: yield\r",
      "",
    ].join("\r\n");
    const api = await start({ pipelines: [night(90, SHA)], traces: { 901: trace } });
    expect((await run(["moved"], base(api))).out).toBe("run");
  });

  it("treats a log holding only the echoed command as having no verdict", async () => {
    const trace = '$ echo "nightly browser run: ${verdict}"\n';
    const api = await start({ pipelines: [night(90, SHA)], traces: { 901: trace } });
    expect((await run(["moved"], base(api))).out).toBe("idle");
  });

  it("does not count a night whose log cannot be read", async () => {
    const api = await start({
      pipelines: [night(90, SHA)],
      traces: { 901: log("run") },
      fail: { "/jobs/901/trace": 500 },
    });
    const result = await run(["moved"], base(api));
    expect(result).toMatchObject({ code: 0, out: "run" });
    expect(result.err).toMatch(/could not be read/iu);
    expect(result.err).toMatch(/not counted/iu);
  });

  it("reads no log when it yields to a promotion", async () => {
    const api = await start({
      pipelines: [
        { id: 3200, sha: OTHER_SHA, status: "running", ref: "preview", source: "push" },
        night(90, SHA),
      ],
      traces: { 901: log("run") },
    });
    expect((await run(["moved"], base(api))).out).toBe("yield");
    expect(traceRequests()).toEqual([]);
  });
});

// #1546 (the nightly yields to a promotion): a running or pending pipeline on
// preview or main means a promotion is under way, so the nightly steps aside.
describe("moved yields to a promotion", () => {
  it("yields to a running preview pipeline, names it, and never looks at the nightlies", async () => {
    const api = await start({
      pipelines: [
        { id: 3200, sha: OTHER_SHA, status: "running", ref: "preview", source: "push" },
        { id: 90, sha: SHA, status: "success" },
      ],
    });
    const result = await run(["moved"], base(api));
    expect(result.out).toBe("yield");
    expect(result.err).toMatch(/pipeline 3200/u);
    expect(result.err).toContain("preview");
    expect(seen.requests.some((request) => request.includes("source=schedule"))).toBe(false);
  });

  it("asks for running and pending pipelines on both preview and main", async () => {
    const api = await start({ pipelines: [{ id: 90, sha: SHA, status: "success" }] });
    await run(["moved"], base(api));
    for (const ref of ["preview", "main"]) {
      for (const status of ["running", "pending"]) {
        expect(seen.requests).toContain(`GET /api/v4/projects/49/pipelines?ref=${ref}&status=${status}`);
      }
    }
  });

  it("yields to a pending main pipeline", async () => {
    const api = await start({
      pipelines: [{ id: 3300, sha: OTHER_SHA, status: "pending", ref: "main", source: "push" }],
    });
    expect((await run(["moved"], base(api))).out).toBe("yield");
  });

  it("does not yield to its own pipeline: the nightly lookup runs as today", async () => {
    const api = await start({
      pipelines: [
        { id: 100, sha: SHA, status: "running", ref: "preview", source: "push" },
        { id: 90, sha: SHA, status: "success" },
      ],
    });
    const result = await run(["moved"], base(api));
    expect(result.out).toBe("idle");
    expect(seen.requests.some((request) => request.includes("source=schedule"))).toBe(true);
  });

  it("does not yield to a finished preview pipeline", async () => {
    const api = await start({
      pipelines: [{ id: 3200, sha: OTHER_SHA, status: "success", ref: "preview", source: "push" }],
    });
    expect((await run(["moved"], base(api))).out).toBe("run");
  });

  it("goes on to the nightly lookup when the yield lookup answers 500", async () => {
    for (const [pipelines, expected] of [
      [[{ id: 90, sha: SHA, status: "success" }], "idle"],
      [[{ id: 90, sha: OTHER_SHA, status: "success" }], "run"],
    ]) {
      const api = await start({ pipelines, failStatusLookup: true });
      const result = await run(["moved"], base(api));
      expect(result).toMatchObject({ code: 0, out: expected });
      await new Promise((resolve) => server.close(resolve));
      server = undefined;
    }
  });

  // A promotion pipeline stuck in running or pending for days must not hold the
  // nightly off for good: only one updated in the last 12 hours is live.
  // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
  const ago = (hours) => new Date(Date.now() - hours * 3600 * 1000).toISOString();

  it("ignores a running preview pipeline last updated two days ago, names it as stale, and runs the nightly lookup", async () => {
    const api = await start({
      pipelines: [
        { id: 3200, sha: OTHER_SHA, status: "running", ref: "preview", source: "push", updated_at: ago(48) },
        { id: 90, sha: SHA, status: "success" },
      ],
    });
    const result = await run(["moved"], base(api));
    expect(result).toMatchObject({ code: 0, out: "idle" });
    expect(result.err).toMatch(/pipeline 3200/u);
    expect(result.err).toMatch(/stale/iu);
    expect(seen.requests.some((request) => request.includes("source=schedule"))).toBe(true);
  });

  it("yields to a running preview pipeline last updated one hour ago", async () => {
    const api = await start({
      pipelines: [
        { id: 3200, sha: OTHER_SHA, status: "running", ref: "preview", source: "push", updated_at: ago(1) },
        { id: 90, sha: SHA, status: "success" },
      ],
    });
    const result = await run(["moved"], base(api));
    expect(result.out).toBe("yield");
    expect(result.err).toMatch(/pipeline 3200/u);
  });

  it("treats a pipeline with no updated_at as live and yields", async () => {
    const api = await start({
      pipelines: [
        { id: 3200, sha: OTHER_SHA, status: "pending", ref: "main", source: "push" },
        { id: 90, sha: SHA, status: "success" },
      ],
    });
    expect((await run(["moved"], base(api))).out).toBe("yield");
  });

  it("draws the line at 12 hours: 11 hours ago is live, 13 hours ago is stale", async () => {
    for (const [hours, expected] of [
      [11, "yield"],
      [13, "idle"],
    ]) {
      const api = await start({
        pipelines: [
          { id: 3200, sha: OTHER_SHA, status: "pending", ref: "main", source: "push", updated_at: ago(hours) },
          { id: 90, sha: SHA, status: "success" },
        ],
      });
      expect((await run(["moved"], base(api))).out, `${hours}h`).toBe(expected);
      await new Promise((resolve) => server.close(resolve));
      server = undefined;
    }
  });

  it("prints yield through the CLI, on its own line, like idle and run", async () => {
    const api = await start({
      pipelines: [{ id: 3200, sha: OTHER_SHA, status: "running", ref: "preview", source: "push" }],
    });
    expect(await run(["moved"], base(api))).toMatchObject({ code: 0, out: "yield" });
  });
});

// #1544 (owner decision 5a): promotion no longer waits on a nightly, so the
// script has no `blocked` mode. It is an unknown command: exit non-zero and
// print the usage line, which lists `moved` and `report` only.
describe("blocked (removed)", () => {
  it("is refused as an unknown command, with a usage line listing only moved | report", async () => {
    const api = await start({ pipelines: [{ id: 90, sha: SHA, status: "failed" }] });
    const result = await run(["blocked"], base(api));
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("usage: nightly-browsers.mjs moved | report");
    expect(result.err).not.toMatch(/blocked/u);
    expect(seen.requests).toEqual([]);
  });
});

describe("report", () => {
  const failedJobs = [
    { id: 11, name: "smoke_webkit", failure_reason: "script_failure", web_url: "https://gitlab.example.test/job/11", allow_failure: false },
    { id: 12, name: "smoke_local_only", failure_reason: "script_failure", web_url: "https://gitlab.example.test/job/12", allow_failure: true },
  ];
  const traces = {
    11: "\u001b[31m  1) [desktop-webkit] › tests/e2e/a.spec.ts:3:1 › opens the door\u001b[39m\nnoise\n  2) [mobile-webkit] › b.spec.ts:9:1 › closes it\n",
  };
  const withIssueToken = (api) => ({ ...base(api), SIDECAR_ISSUE_TOKEN: TOKEN });

  it("files one issue in the nearest open milestone, listing the failed jobs and tests", async () => {
    const api = await start({
      failedJobs,
      traces,
      milestones: [
        { id: 3, title: "v0.9.0 — Later" },
        { id: 2, title: "v0.5.1 — Supply chain" },
        { id: 8, title: "Backlog" },
      ],
    });
    const result = await run(["report"], withIssueToken(api));
    expect(result.code).toBe(0);
    expect(seen.created.title).toBe(ISSUE_TITLE);
    expect(seen.created.milestone_id).toBe(2);
    expect(seen.created.description).toContain("`smoke_webkit`");
    expect(seen.created.description).toContain("[desktop-webkit] › tests/e2e/a.spec.ts:3:1 › opens the door");
    expect(seen.created.description).toContain("[mobile-webkit] › b.spec.ts:9:1 › closes it");
    // An allowed failure is not the night's failure.
    expect(seen.created.description).not.toContain("smoke_local_only");
    expect(seen.created.description).not.toContain("\u001b");
    expect(seen.noted).toBeNull();
  });

  it("comments on the open issue instead of filing a second one", async () => {
    const api = await start({
      failedJobs,
      traces,
      issues: [
        { iid: 5, title: "Something else" },
        { iid: 6, title: ISSUE_TITLE },
      ],
    });
    const result = await run(["report"], withIssueToken(api));
    expect(result.code).toBe(0);
    expect(seen.created).toBeNull();
    expect(seen.noted.iid).toBe(6);
    expect(seen.noted.body).toContain("`smoke_webkit`");
  });

  it("files a new issue rather than commenting on a closed one with the same title", async () => {
    const api = await start({ failedJobs, traces, issues: [{ iid: 4, title: ISSUE_TITLE, state: "closed" }] });
    expect((await run(["report"], withIssueToken(api))).code).toBe(0);
    expect(seen.noted).toBeNull();
    expect(seen.created).not.toBeNull();
  });

  it("finds the open issue by title even when many newer issues come first", async () => {
    const crowd = Array.from({ length: 30 }, (_, index) => ({ iid: 100 + index, title: `Unrelated ${index}` }));
    const api = await start({ failedJobs, traces, issues: [...crowd, { iid: 6, title: ISSUE_TITLE }] });
    expect((await run(["report"], withIssueToken(api))).code).toBe(0);
    expect(seen.created).toBeNull();
    expect(seen.noted.iid).toBe(6);
  });

  it("still files, without a milestone, when none is open", async () => {
    const api = await start({ failedJobs, milestones: [] });
    expect((await run(["report"], withIssueToken(api))).code).toBe(0);
    expect(seen.created).not.toHaveProperty("milestone_id");
  });

  const mixed = [
    { id: 1, title: "v0.4" },
    { id: 2, title: "v0.3.10" },
    { id: 3, title: "Parked" },
    { id: 4, title: "v0.3.9 — Running Orbit" },
    { id: 5, title: "v0.3.x" },
    { id: 6, title: "Waiting on upstream" },
  ];

  it("files into the lowest version milestone, numerically, ignoring non-version titles", async () => {
    const api = await start({ failedJobs, traces, milestones: mixed });
    expect((await run(["report"], withIssueToken(api))).code).toBe(0);
    expect(seen.created.milestone_id).toBe(4);
  });

  it("still files, without a milestone, and says so, when only non-version milestones are open", async () => {
    const titles = ["v0.3.x", "v0.4", "Parked", "Waiting on upstream", "M5 — Now"];
    const api = await start({ failedJobs, traces, milestones: titles.map((title, index) => ({ id: index + 1, title })) });
    const result = await run(["report"], withIssueToken(api));
    expect(result.code).toBe(0);
    expect(seen.created).not.toBeNull();
    expect(seen.created).not.toHaveProperty("milestone_id");
    const lines = `${result.out}\n${result.err}`.split("\n");
    expect(lines.some((line) => /without/i.test(line) && /milestone/i.test(line))).toBe(true);
  });

  it("fails clearly, naming the variable, when SIDECAR_ISSUE_TOKEN is unset", async () => {
    const api = await start({ failedJobs });
    const result = await run(["report"], base(api));
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/SIDECAR_ISSUE_TOKEN is not set/u);
    expect(seen.requests).toEqual([]);
  });

  it("fails when GitLab refuses the filing, so the night is not quietly lost", async () => {
    const api = await start({ failedJobs, fail: { "/issues": 403 } });
    const result = await run(["report"], withIssueToken(api));
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/could not file the issue/u);
    expect(result.err).not.toContain(TOKEN);
  });
});

// #1616 item 3 (owner, 2026-11-01): the full tap-floor measurement runs in its
// own nightly job, `pocket_measure`. A miss is a Low at best, so the job files
// it itself (`tap-floor <log>`) as its own issue, labelled `priority: low`,
// listing the screens that missed, and ends as an allowed warning. The token
// is needed only when there is something to file, so a green night never
// depends on it. A failure whose log names no screen (install, server,
// runner) is not a tap-floor miss: `tap-floor` says so (exit 4), the job fails
// for real, and `report` files it with the night's ordinary failure.
// #2066: the preview -> dev back-merge runs the browser suites in a merge
// request pipeline; its failure is that merge request's, not the nightly's.
describe("report on a preview -> dev back-merge (#2066)", () => {
  const failedJobs = [
    { id: 11, name: "smoke_webkit", failure_reason: "script_failure", web_url: "https://gitlab.example.test/job/11", allow_failure: false },
  ];
  const mergeRequest = (api, extra = {}) => ({
    ...base(api),
    SIDECAR_ISSUE_TOKEN: TOKEN,
    CI_PIPELINE_SOURCE: "merge_request_event",
    CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "preview",
    CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "dev",
    CI_MERGE_REQUEST_IID: "321",
    CI_MERGE_REQUEST_PROJECT_URL: "https://gitlab.example.test/ai/orbit",
    CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: SHA,
    ...extra,
  });

  it("files an issue titled for the back-merge, not the nightly's", async () => {
    const api = await start({ failedJobs });
    const result = await run(["report"], mergeRequest(api));
    expect(result.code, result.err).toBe(0);
    expect(seen.created.title).toBe("Jobs failed on the preview \u2192 dev back-merge");
    expect(seen.created.title).not.toBe(ISSUE_TITLE);
  });

  // #1990 (G/D-R4): the alarm is raised for any failed job, so it does not say
  // "Browser suites". The failed jobs are listed as before.
  it("says jobs failed, not browser suites, when a non-browser job failed, and still lists it", async () => {
    const lintJob = { id: 12, name: "lint_scripts", failure_reason: "script_failure", web_url: "https://gitlab.example.test/job/12", allow_failure: false };
    const api = await start({ failedJobs: [lintJob] });
    const result = await run(["report"], mergeRequest(api));
    expect(result.code, result.err).toBe(0);
    expect(seen.created.title).not.toMatch(/browser suites/iu);
    expect(seen.created.description).not.toMatch(/browser suites/iu);
    expect(seen.created.title).toContain("Jobs failed on the preview \u2192 dev back-merge");
    expect(seen.created.description).toContain("Jobs failed on the preview \u2192 dev back-merge");
    expect(seen.created.description).toContain("`lint_scripts`");
  });

  // #1990 (G/D-F1): outside a merge request pipeline CI_MERGE_REQUEST_SOURCE_BRANCH_SHA
  // is not set; the report then names CI_COMMIT_SHA.
  it.each([
    ["unset", undefined],
    ["empty", ""],
  ])("names CI_COMMIT_SHA as the head commit when CI_MERGE_REQUEST_SOURCE_BRANCH_SHA is %s", async (_name, value) => {
    const api = await start({ failedJobs });
    const result = await run(["report"], mergeRequest(api, { CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: value, CI_COMMIT_SHA: OTHER_SHA }));
    expect(result.code, result.err).toBe(0);
    expect(seen.created.description).toContain(OTHER_SHA.slice(0, 12));
    expect(seen.created.description).not.toContain("undefined");
  });

  it("prefers CI_MERGE_REQUEST_SOURCE_BRANCH_SHA over CI_COMMIT_SHA when both are set", async () => {
    const api = await start({ failedJobs });
    await run(["report"], mergeRequest(api, { CI_COMMIT_SHA: OTHER_SHA }));
    expect(seen.created.description).toContain(SHA.slice(0, 12));
    expect(seen.created.description).not.toContain(OTHER_SHA.slice(0, 12));
  });

  it("names the merge request (iid and link) and its head commit, lists the failed jobs, and has no promotion sentence", async () => {
    const api = await start({ failedJobs });
    await run(["report"], mergeRequest(api));
    const body = seen.created.description;
    expect(body).toContain("321");
    expect(body).toContain("https://gitlab.example.test/ai/orbit/-/merge_requests/321");
    expect(body).toContain(SHA.slice(0, 12));
    expect(body).toContain("`smoke_webkit`");
    expect(body).not.toMatch(/promotion to `?preview`? stops/iu);
    expect(body).not.toMatch(/nightly browser run on `dev`/iu);
  });

  it("never comments on the nightly issue, even when it is open", async () => {
    const api = await start({ failedJobs, issues: [{ iid: 6, title: ISSUE_TITLE }] });
    const result = await run(["report"], mergeRequest(api));
    expect(result.code, result.err).toBe(0);
    expect(seen.notedAll.filter((note) => note.iid === 6)).toEqual([]);
    expect(seen.created?.title).not.toBe(ISSUE_TITLE);
    expect(seen.created).not.toBeNull();
  });

  it("a nightly (schedule) report is unchanged by the merge request variables being absent", async () => {
    const api = await start({ failedJobs });
    await run(["report"], { ...base(api), SIDECAR_ISSUE_TOKEN: TOKEN, CI_PIPELINE_SOURCE: "schedule" });
    expect(seen.created.title).toBe(ISSUE_TITLE);
  });

  it("only a merge request from preview into dev counts: other merge requests keep the nightly report", async () => {
    const api = await start({ failedJobs });
    await run(["report"], mergeRequest(api, { CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "preview", CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "dev" }));
    expect(seen.created.title).toBe(ISSUE_TITLE);
  });
});

describe("tap-floor (#1616)", () => {
  const screensLog = [
    "Running 508 tests using 4 workers",
    "\u001b[31m  1) [pocket-measure] › tests/fidelity/pocket-measure.spec.js:591:7 › pocket measurement at iPhone SE › /inbox · empty meets the pocket floors\u001b[39m",
    "    Error: 1 control under 44px",
    "  2) [pocket-measure] › tests/fidelity/pocket-measure.spec.js:709:7 › pocket measurement at Pixel 7: extra-large text › /home · extra-large meets the pocket floors, does not scroll sideways, scales 1.25x",
    "  1) [pocket-measure] › tests/fidelity/pocket-measure.spec.js:591:7 › pocket measurement at iPhone SE › /inbox · empty meets the pocket floors",
    "  2 failed",
  ].join("\n");
  const dirs = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const logFile = (text) => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-tap-floor-"));
    dirs.push(dir);
    const file = join(dir, "pocket-measure.log");
    writeFileSync(file, text);
    return file;
  };
  const env = (api, extra = {}) => ({ ...base(api), CI_JOB_URL: "https://gitlab.example.test/job/21", SIDECAR_ISSUE_TOKEN: TOKEN, ...extra });

  it("files one Low issue listing the screens that missed", async () => {
    const api = await start({ milestones: [{ id: 2, title: "v0.5.1 — Now" }] });
    const result = await run(["tap-floor", logFile(screensLog)], env(api));
    expect(result.code).toBe(0);
    expect(seen.createdAll).toHaveLength(1);
    const [issue] = seen.createdAll;
    expect(issue.title).toBe(TAP_FLOOR_TITLE);
    expect(issue.title).not.toContain(ISSUE_TITLE);
    expect(issue.labels.split(",")).toEqual(expect.arrayContaining(["ci", "priority: low"]));
    expect(issue.milestone_id).toBe(2);
    expect(issue.description).toContain("- `pocket measurement at iPhone SE › /inbox · empty meets the pocket floors`\n");
    expect(issue.description).toContain("- `pocket measurement at Pixel 7: extra-large text › /home · extra-large meets the pocket floors");
    expect(issue.description).toContain("https://gitlab.example.test/job/21");
    expect(issue.description.match(/\/inbox · empty/gu)).toHaveLength(1);
    expect(issue.description).not.toContain("\u001b");
    expect(issue.description).not.toContain("pocket-measure.spec.js:");
  });

  it("comments on the open tap-floor issue instead of filing a second one", async () => {
    const api = await start({ issues: [{ iid: 9, title: TAP_FLOOR_TITLE }, { iid: 6, title: ISSUE_TITLE }] });
    expect((await run(["tap-floor", logFile(screensLog)], env(api))).code).toBe(0);
    expect(seen.createdAll).toEqual([]);
    expect(seen.notedAll.map((note) => note.iid)).toEqual([9]);
    expect(seen.noted.body).toContain("/inbox · empty");
  });

  it("says a log that names no screen is not a tap-floor miss (exit 4), files nothing and needs no token", async () => {
    for (const text of ["npm ERR! network timeout\n", "Error: Timed out waiting 120000ms from config.webServer.\n"]) {
      const api = await start();
      const result = await run(["tap-floor", logFile(text)], env(api, { SIDECAR_ISSUE_TOKEN: "" }));
      expect(result.code).toBe(4);
      expect(result.err).toMatch(/names no failing screen/u);
      expect(seen.requests).toEqual([]);
      await new Promise((resolve) => server.close(resolve));
      server = undefined;
    }
  });

  it("treats a missing log the same way: not a tap-floor miss", async () => {
    const api = await start();
    const result = await run(["tap-floor", join(tmpdir(), "orbit-no-such-log-file.log")], env(api));
    expect(result.code).toBe(4);
    expect(seen.requests).toEqual([]);
  });

  it("fails, naming the variable, only when there are screens to file and no token", async () => {
    const api = await start();
    const result = await run(["tap-floor", logFile(screensLog)], env(api, { SIDECAR_ISSUE_TOKEN: "" }));
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/SIDECAR_ISSUE_TOKEN is not set/u);
    expect(seen.requests).toEqual([]);
  });

  it("files a pocket_measure that failed for real with the night's ordinary failure, not as a tap-floor Low", async () => {
    const api = await start({
      failedJobs: [{ id: 21, name: "pocket_measure", failure_reason: "script_failure", web_url: "https://gitlab.example.test/job/21", allow_failure: false }],
    });
    expect((await run(["report"], { ...base(api), SIDECAR_ISSUE_TOKEN: TOKEN })).code).toBe(0);
    expect(seen.createdAll.map((issue) => issue.title)).toEqual([ISSUE_TITLE]);
    expect(seen.created.description).toContain("`pocket_measure`");
    expect(seen.created.labels).not.toContain("priority: low");
  });

  it("reads screens out of a Playwright log", () => {
    expect(failingScreens(screensLog)).toEqual([
      "pocket measurement at iPhone SE › /inbox · empty meets the pocket floors",
      "pocket measurement at Pixel 7: extra-large text › /home · extra-large meets the pocket floors, does not scroll sideways, scales 1.25x",
    ]);
  });
});

// #1588: a 401 on the night's jobs left "answered 401" and nothing about which
// token GitLab turned away, and the comment on `nightly_report` named the
// wrong one. `report` makes every call, reads and filing alike, with
// SIDECAR_ISSUE_TOKEN; ORBIT_REUSE_TOKEN is the `moved` step's.
describe("report names the token GitLab rejected (#1588)", () => {
  const SIDECAR_TOKEN = "TEST-SIDECAR-TOKEN-NOT-REAL";
  const failedJobs = [{ id: 11, name: "smoke_webkit", failure_reason: "script_failure", web_url: "https://gitlab.example.test/job/11", allow_failure: false }];
  const env = (api) => ({ ...base(api), SIDECAR_ISSUE_TOKEN: SIDECAR_TOKEN });

  // The read that stops the report: the night's failed jobs, then the open-issue search.
  it.each([
    ["the night's jobs", "/pipelines/100/jobs"],
    ["the open-issue search", "/issues"],
  ])("a 401 reading %s names SIDECAR_ISSUE_TOKEN, and neither token's value", async (_name, prefix) => {
    const api = await start({ failedJobs, fail: { [prefix]: 401 } });
    const result = await run(["report"], env(api));
    expect(result.code).toBe(1);
    expect(result.err).toContain("401");
    expect(result.err).toContain("SIDECAR_ISSUE_TOKEN");
    expect(result.err).not.toContain("ORBIT_REUSE_TOKEN");
    expect(result.err).not.toContain(SIDECAR_TOKEN);
    expect(result.err).not.toContain(TOKEN);
    // The token it names is the one it sent.
    expect(seen.tokens.every((token) => token === SIDECAR_TOKEN)).toBe(true);
  });

  // Reads the report survives: the line that says the read answered 401 names the token too.
  it.each([
    ["a failed job's log", "/jobs/11/trace"],
    ["the milestone list", "/milestones"],
  ])("a 401 reading %s is logged with SIDECAR_ISSUE_TOKEN", async (_name, prefix) => {
    const api = await start({ failedJobs, fail: { [prefix]: 401 } });
    const result = await run(["report"], env(api));
    const line = result.err.split("\n").find((entry) => entry.includes("401"));
    expect(line, `no line mentions the 401:\n${result.err}`).toBeDefined();
    expect(line).toContain("SIDECAR_ISSUE_TOKEN");
    expect(result.err).not.toContain(SIDECAR_TOKEN);
  });
});

// The comment on `nightly_report` in .gitlab-ci.yml said the job reads the
// night's jobs with ORBIT_REUSE_TOKEN; the report step uses SIDECAR_ISSUE_TOKEN.
describe("the nightly_report comment in .gitlab-ci.yml (#1588)", () => {
  const pipeline = readFileSync(new URL("../../.gitlab-ci.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const start = pipeline.search(/^nightly_report:\s*$/mu);
  // The job block, up to the next job at column zero.
  const block = pipeline.slice(start).split(/\n(?=\S)/u)[0];
  // The comments written inside the job, as sentences.
  const comment = block
    .split("\n")
    .filter((line) => line.trim().startsWith("#"))
    .map((line) => line.trim().replace(/^#\s?/u, ""))
    .join(" ")
    .replace(/\s+/gu, " ");

  it("is found", () => {
    expect(start).toBeGreaterThanOrEqual(0);
    expect(comment).not.toBe("");
  });

  it("names SIDECAR_ISSUE_TOKEN, the token the report step uses", () => {
    expect(comment).toContain("SIDECAR_ISSUE_TOKEN");
  });

  it("does not say the job reads with ORBIT_REUSE_TOKEN", () => {
    const claims = comment.split(/(?<=\.)\s/u).filter((sentence) => /\breads?\b/iu.test(sentence) && sentence.includes("ORBIT_REUSE_TOKEN"));
    expect(claims).toEqual([]);
  });
});

describe("helpers", () => {
  it("quotes failing tests only, without colour, once each and no more than the cap", () => {
    const lines = Array.from({ length: MAX_TEST_LINES + 5 }, (_, index) => `  ${index + 1}) [desktop-chromium] › t.spec.ts › test ${index}`);
    const found = failingTests(`ok line\n${lines.join("\n")}\n${lines[0]}\n FAIL  src/x.test.ts > y\n`);
    expect(found).toHaveLength(MAX_TEST_LINES);
    expect(new Set(found).size).toBe(found.length);
    expect(failingTests("all green")).toEqual([]);
  });

  it("picks the lowest version milestone and ignores non-version titles", () => {
    const milestones = [
      { id: 1, title: "v0.4" },
      { id: 2, title: "v0.3.10" },
      { id: 3, title: "Parked" },
      { id: 4, title: "v0.3.9 — Running Orbit" },
      { id: 5, title: "v0.3.x" },
      { id: 6, title: "Waiting on upstream" },
    ];
    expect(nearestMilestone(milestones)).toMatchObject({ id: 4, title: "v0.3.9 — Running Orbit" });
    expect(nearestMilestone(undefined)).toBeNull();
  });

  it("compares versions numerically, not as text", () => {
    const pick = (a, b) => nearestMilestone([{ id: 1, title: a }, { id: 2, title: b }]);
    expect(pick("v0.3.10", "v0.3.9")).toMatchObject({ id: 2 });
    expect(pick("v0.10.0", "v0.9.5")).toMatchObject({ id: 2 });
    expect(pick("v1.0.0", "v0.12.3")).toMatchObject({ id: 2 });
  });

  it("chooses nothing when no title is a three-number version", () => {
    const titles = ["v0.3.x", "v0.4", "Parked", "Waiting on upstream", "M5 — Now"];
    expect(nearestMilestone(titles.map((title, index) => ({ id: index + 1, title })))).toBeNull();
  });

  it("refuses an unknown command", async () => {
    expect((await run(["frobnicate"], {})).code).toBe(2);
  });
});

describe("moved reads only what it needs (#1604 b1 ci-nightly-1)", () => {
  it("stops at the newest counted nightly: older pipelines' jobs and logs are never requested", async () => {
    const pipelines = [95, 94, 93, 92, 91].map((id) => ({ id, sha: OTHER_SHA, status: "success" }));
    const api = await start({ pipelines });
    expect((await run(["moved"], base(api))).out).toBe("run");
    const read = seen.requests.filter((request) => /\/pipelines\/\d+\/jobs|\/jobs\/\d+\/trace/u.test(request));
    const pipelinesRead = new Set(read.map((request) => /\/pipelines\/(\d+)\/jobs/u.exec(request)?.[1]).filter(Boolean));
    expect([...pipelinesRead]).toEqual(["95"]);
    expect(read.filter((request) => request.includes("/trace"))).toHaveLength(1);
  });
});

// #2124 cause 3 / plan C: real job logs start every line with a GitLab prefix.
describe("timestamped job logs (#2124)", () => {
  const STAMP = "2026-12-17T02:03:48.976369Z";
  const line = (text, stream = "01O") => `${STAMP} ${stream} ${text}`;
  const log = (verdictLine, stream) =>
    [
      line("Running with the runner", "00O"),
      "section_start:1765936900:step_script\r\u001b[0K" + line("Executing step_script", "00O"),
      line(verdictLine, stream),
      "section_end:1765936901:step_script\r\u001b[0K",
    ].join("\n") + "\n";

  it.each([
    ["idle", "01O"],
    ["run", "01O"],
    ["yield", "01O"],
    ["idle", "00O"],
    ["yield", "00O"],
    ["run", "01E"],
    ["idle", "02E"],
  ])("reads %s from a prefixed line on stream %s", (verdict, stream) => {
    expect(nightlyVerdict(log(`nightly browser run: ${verdict}`, stream))).toBe(verdict);
  });

  it("reads the verdict through colour codes and carriage returns after the prefix", () => {
    expect(nightlyVerdict(`${STAMP} 01O \u001b[0;32mnightly browser run: idle\u001b[0m\r\n`)).toBe("idle");
  });

  it("reads the verdict from a continued line (the + marker)", () => {
    expect(nightlyVerdict(`${STAMP} 01O+ nightly browser run: yield\n`)).toBe("yield");
  });

  it("does not match the script's own source line with a prefix", () => {
    expect(nightlyVerdict(line('echo "nightly browser run: ${verdict}"'))).toBeNull();
    expect(nightlyVerdict(line("  echo \"nightly browser run: ${verdict}\""))).toBeNull();
  });

  it("does not match a verdict that sits mid-line after the prefix", () => {
    expect(nightlyVerdict(line("the nightly browser run: idle"))).toBeNull();
  });

  it("plainLog strips the prefix and leaves unprefixed lines as they are", () => {
    const text = [line("nightly browser run: idle"), "plain line: 2026 is a year", "01O not a prefix", line("skipped: nightly_idle", "00E")].join("\n");
    expect(plainLog(text).split("\n")).toEqual(["nightly browser run: idle", "plain line: 2026 is a year", "01O not a prefix", "skipped: nightly_idle"]);
  });

  it("plainLog strips the prefix of a continued line and still removes colour codes", () => {
    expect(plainLog(`${STAMP} 01O+ \u001b[33mskipped: x\u001b[0m\r`)).toBe("skipped: x");
  });
});

/*
 * #2168: pocket_measure is two chunks, so `pocket_measure_filing` receives two
 * logs and up to two markers side by side, and must file one issue for the night.
 *
 * Run, not read: the filing job's own script, from .gitlab-ci.yml, in a directory
 * holding the artifacts the chunks leave (`pocket-measure-<i>-of-<n>.log`, `.missed`),
 * with the real nightly-browsers.mjs and the GitLab stub above. It never reaches a
 * real server: the API address is the stub's. The fixtures are shaped like a real
 * job log: timestamps, ANSI colours, the progress lines and the numbered failure blocks.
 */
describe("pocket_measure_filing over two chunks' files (#2168 points 8 to 11)", () => {
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  const job = (name) => {
    const block = jobBlocks(readFileSync(join(repo, ".gitlab-ci.yml"), "utf8")).get(name);
    expect(block, `${name} is defined`).toBeDefined();
    return block;
  };
  // The `- ` items of the job's script, as the text each runs.
  const scriptOf = (block) => {
    const lines = block.split("\n");
    const start = lines.findIndex((line) => /^ {2}script:\s*$/u.test(line));
    expect(start, "the job has a script").toBeGreaterThan(-1);
    const items = [];
    for (const line of lines.slice(start + 1)) {
      if (/^ {2}\S/u.test(line)) break;
      if (line.startsWith("    - ")) items.push([line.slice(6)]);
      else if (line.startsWith("      ") && items.length > 0) items.at(-1).push(line.slice(6));
    }
    // A `- |` item is its lines without the marker.
    // An alias item (`*reach_helpers`) is the text of the hidden key that holds it.
    const expand = (text) => {
      const alias = /^\*([A-Za-z_][A-Za-z0-9_]*)$/u.exec(text.trim());
      if (!alias) return text;
      const hidden = [...jobBlocks(readFileSync(join(repo, ".gitlab-ci.yml"), "utf8"))].find(([name, body]) => name.startsWith(".") && body.split("\n")[0].includes(`&${alias[1]}`));
      expect(hidden, `anchor &${alias[1]}`).toBeDefined();
      return hidden[1].split("\n").slice(1).map((line) => line.replace(/^ {2}/u, "")).join("\n");
    };
    return items.map((item) => expand((item[0] === "|" ? item.slice(1) : item).join("\n"))).join("\n");
  };

  const A = "pocket measurement at 390 › /inbox · empty meets the pocket floors";
  const B = "pocket measurement at 390 › /settings · mail meets the pocket floors";
  const C = "pocket measurement at 360 › /create · extra-large meets the pocket floors, does not scroll sideways";
  const Q = "pocket measurement at 390 › /quarantined · state meets the pocket floors";
  const URL1 = "https://gitlab.example.test/ai/orbit/-/jobs/901";
  const URL2 = "https://gitlab.example.test/ai/orbit/-/jobs/902";
  const FILER_URL = "https://gitlab.example.test/ai/orbit/-/jobs/777";

  let stamp = 0;
  const timestamped = (text) =>
    text
      .split("\n")
      .map((line) => `2026-12-24T05:24:04.${String(266500 + stamp++).padStart(6, "0")}Z 01O ${line}`)
      .join("\n");
  // A chunk's log: the progress lines, then Playwright's numbered failure blocks.
  const chunkLog = (screens) =>
    timestamped(
      [
        "Running 264 tests using 4 workers",
        "  \u001b[32m✓\u001b[39m   41 [pocket-measure] › tests/fidelity/pocket-measure.spec.js:585:7 › pocket measurement at 390 › /home · rest meets the pocket floors (12.5s)",
        ...screens.map((screen, index) => `  \u001b[31m✘\u001b[39m   ${index + 2} [pocket-measure] › tests/fidelity/pocket-measure.spec.js:585:7 › ${screen} (1.0s)`),
        "",
        ...screens.flatMap((screen, index) => [
          `  \u001b[31m${index + 1}) [pocket-measure] › tests/fidelity/pocket-measure.spec.js:585:7 › ${screen} \u001b[39m`,
          "",
          "    Error: 1 control under 44px",
          "",
        ]),
        screens.length > 0 ? `  ${screens.length} failed` : "  264 passed (3.1m)",
      ].join("\n"),
    );
  const noScreenLog = timestamped("npm ERR! network timeout\nError: Timed out waiting 120000ms from config.webServer.");

  const dirs = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // `files` maps an artifact's name to its text; the job runs beside them.
  async function file(files, { open = [], lane = "full", fail = {} } = {}) {
    const api = await start({ milestones: [{ id: 2, title: "v0.5.1 — Now" }], issues: open, fail });
    const dir = mkdtempSync(join(tmpdir(), "orbit-pocket-filing-"));
    dirs.push(dir);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    // The script names the real files by their repository path, in a directory of its own.
    const script = scriptOf(job("pocket_measure_filing")).replaceAll("scripts/ci/", `${join(repo, "scripts/ci")}/`);
    expect(script, "the job runs the real script").toContain(join(repo, "scripts/ci"));
    const child = spawn("sh", ["-e", "-c", script], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        ORBIT_NIGHTLY_API_URL: api,
        CI_PROJECT_ID: "49",
        CI_PIPELINE_URL: "https://gitlab.example.test/ai/orbit/-/pipelines/100",
        CI_COMMIT_SHA: SHA,
        CI_JOB_URL: FILER_URL,
        SIDECAR_ISSUE_TOKEN: TOKEN,
        ORBIT_LANE: lane,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const code = await new Promise((resolve) => child.on("close", resolve));
    return { code, stdout, stderr };
  }

  const log = (i, n) => `pocket-measure-${i}-of-${n}.log`;
  const marker = (i, n) => `pocket-measure-${i}-of-${n}.missed`;
  const quarantineLog = (i, n) => `pocket-measure-quarantine-${i}-of-${n}.log`;
  const created = () => seen.createdAll;

  it("files nothing and passes when no chunk left a marker (point 9)", async () => {
    // The logs name failing screens, so a filer that reads logs instead of markers would file here.
    const result = await file({ [log(1, 2)]: chunkLog([A]), [log(2, 2)]: chunkLog([B]), [quarantineLog(1, 2)]: chunkLog([Q]), [quarantineLog(2, 2)]: chunkLog([Q]) });
    expect(result.code, result.stderr).toBe(0);
    expect(seen.requests, "no call to GitLab").toEqual([]);
  });

  it("files one issue from the one chunk that missed, with that chunk's job address and not the other's (point 10)", async () => {
    const result = await file({ [log(1, 2)]: chunkLog([]), [log(2, 2)]: chunkLog([B, C]), [marker(2, 2)]: `${URL2}\n` });
    expect(result.code, result.stderr).toBe(0);
    expect(created()).toHaveLength(1);
    const [issue] = created();
    expect(issue.title).toBe(TAP_FLOOR_TITLE);
    expect(issue.labels.split(",")).toEqual(expect.arrayContaining(["ci", "priority: low"]));
    expect(issue.description).toContain(`- \`${B}\`\n`);
    expect(issue.description).toContain(`- \`${C}\``);
    expect(issue.description).toContain(URL2);
    expect(issue.description, "chunk 1 had no miss").not.toContain(URL1);
    expect(issue.description).not.toContain("\u001b");
    expect(issue.description).not.toContain("pocket-measure.spec.js:");
  });

  it("files one issue for misses in both chunks, each screen once, and both chunks' job addresses (point 10)", async () => {
    // A is in both chunks: it is listed once.
    const result = await file({
      [log(1, 2)]: chunkLog([A, B]),
      [log(2, 2)]: chunkLog([A, C]),
      [marker(1, 2)]: `${URL1}\n`,
      [marker(2, 2)]: `${URL2}\n`,
    });
    expect(result.code, result.stderr).toBe(0);
    expect(created(), "one issue for the night, not one a chunk").toHaveLength(1);
    const [issue] = created();
    expect(issue.description.match(/\/inbox · empty/gu), "the screen both chunks missed").toHaveLength(1);
    expect(issue.description).toContain(`- \`${B}\`\n`);
    expect(issue.description).toContain(`- \`${C}\``);
    expect(issue.description).toContain(URL1);
    expect(issue.description).toContain(URL2);
    expect(seen.notedAll).toEqual([]);
  });

  it("comments once on the open tap-floor issue instead of filing a second (point 10)", async () => {
    const result = await file(
      { [log(1, 2)]: chunkLog([A]), [log(2, 2)]: chunkLog([C]), [marker(1, 2)]: `${URL1}\n`, [marker(2, 2)]: `${URL2}\n` },
      { open: [{ iid: 9, title: TAP_FLOOR_TITLE }] },
    );
    expect(result.code, result.stderr).toBe(0);
    expect(created()).toEqual([]);
    expect(seen.notedAll.map((note) => note.iid)).toEqual([9]);
    expect(seen.noted.body).toContain("/inbox · empty");
    expect(seen.noted.body).toContain("/create · extra-large");
    expect(seen.noted.body).toContain(URL1);
    expect(seen.noted.body).toContain(URL2);
  });

  it("reads the main logs only: a quarantine log's failures are not filed (point 6)", async () => {
    const result = await file({
      [log(1, 2)]: chunkLog([A]),
      [log(2, 2)]: chunkLog([]),
      [quarantineLog(1, 2)]: chunkLog([Q]),
      [quarantineLog(2, 2)]: chunkLog([Q]),
      [marker(1, 2)]: `${URL1}\n`,
    });
    expect(result.code, result.stderr).toBe(0);
    expect(created()).toHaveLength(1);
    expect(created()[0].description).toContain("/inbox · empty");
    expect(created()[0].description).not.toContain("/quarantined");
  });

  describe("asks the chunks' admission question first (point 8, idle night)", () => {
    it.each(["nightly_idle", "nightly_yield"])("on the %s lane with no logs: says so, makes no GitLab call and passes", async (lane) => {
      const result = await file({}, { lane });
      expect(result.code, result.stderr).toBe(0);
      expect(seen.requests, "no call to GitLab").toEqual([]);
      expect((result.stdout + result.stderr).trim(), "it says why").not.toBe("");
    });

    it("on a full lane with no logs at all: fails (the chunks ran, nothing arrived)", async () => {
      const result = await file({}, { lane: "full" });
      expect(result.code).not.toBe(0);
      expect(seen.requests).toEqual([]);
    });

    it("on a full lane the admission question changes nothing for a complete set with a miss", async () => {
      const result = await file({ [log(1, 2)]: chunkLog([A]), [log(2, 2)]: chunkLog([]), [marker(1, 2)]: `${URL1}\n` }, { lane: "full" });
      expect(result.code, result.stderr).toBe(0);
      expect(created()).toHaveLength(1);
    });

    it("receives ORBIT_LANE: the job needs classify, with its artifacts, as the chunks do", () => {
      const block = job("pocket_measure_filing");
      expect(block).toMatch(/needs:\n(?: {4}.*\n| {6}.*\n)*? {4}- job: classify\n {6}artifacts: true/u);
      expect(block).toMatch(/- job: pocket_measure\n {6}artifacts: true/u);
    });
  });

  describe("an incomplete set still files what the chunks that did report found (#2168 review)", () => {
    const NOT_COMPLETE = /not a complete set/u;

    it("a marked chunk that names screens is filed, then the job fails with exit 1 and says the set is incomplete", async () => {
      const result = await file({ [log(1, 2)]: chunkLog([A, B]), [marker(1, 2)]: `${URL1}\n` });
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(NOT_COMPLETE);
      expect(created(), "the screens are not lost").toHaveLength(1);
      expect(created()[0].description).toContain(`- \`${A}\`\n`);
      expect(created()[0].description).toContain(`- \`${B}\``);
      expect(created()[0].description).toContain(URL1);
    });

    it("comments on the open issue instead, and still fails with exit 1", async () => {
      const result = await file({ [log(2, 2)]: chunkLog([C]), [marker(2, 2)]: `${URL2}\n` }, { open: [{ iid: 9, title: TAP_FLOOR_TITLE }] });
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(NOT_COMPLETE);
      expect(created()).toEqual([]);
      expect(seen.notedAll.map((note) => note.iid)).toEqual([9]);
      expect(seen.noted.body).toContain("/create · extra-large");
    });

    it("files the marked chunks' screens from three chunks of which one left nothing", async () => {
      const result = await file({ [log(1, 3)]: chunkLog([A]), [log(3, 3)]: chunkLog([C]), [marker(1, 3)]: `${URL1}\n`, [marker(3, 3)]: `${URL2}\n` });
      expect(result.code).toBe(1);
      expect(created()).toHaveLength(1);
      expect(created()[0].description).toContain("/inbox · empty");
      expect(created()[0].description).toContain("/create · extra-large");
    });

    it("files nothing and exits 1 when no marked chunk names a screen: an unmarked log is not a miss", async () => {
      const result = await file({ [log(1, 2)]: chunkLog([A, B]) });
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(NOT_COMPLETE);
      expect(created()).toEqual([]);
      expect(seen.notedAll).toEqual([]);
    });

    it("files nothing and exits 1 when the only marked chunk's log names no screen", async () => {
      const result = await file({ [log(1, 2)]: noScreenLog, [marker(1, 2)]: `${URL1}\n`, ...{} });
      expect(result.code).toBe(1);
      expect(created()).toEqual([]);
    });

    it("exits non-zero and says so when filing itself fails", async () => {
      const result = await file({ [log(1, 2)]: chunkLog([A]), [marker(1, 2)]: `${URL1}\n` }, { fail: { "/issues": 403 } });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/could not file the issue/u);
    });

    it("files nothing and exits 1 when the chunks disagree on how many there are, however marked", async () => {
      const result = await file({ [log(1, 2)]: chunkLog([A]), [log(2, 3)]: chunkLog([C]), [marker(1, 2)]: `${URL1}\n`, [marker(2, 3)]: `${URL2}\n` });
      expect(result.code).toBe(1);
      expect(created()).toEqual([]);
      expect(seen.requests).toEqual([]);
    });

    it("files nothing and exits 1 when no log exists at all, even with a marker", async () => {
      const result = await file({ [marker(1, 2)]: `${URL1}\n` });
      expect(result.code).toBe(1);
      expect(seen.requests).toEqual([]);
    });
  });

  describe("a marker becomes a Job: line only when it is one https:// address (#2168 review)", () => {
    it("keeps a single https address", async () => {
      const result = await file({ [log(1, 2)]: chunkLog([A]), [log(2, 2)]: chunkLog([]), [marker(1, 2)]: `${URL1}\n` });
      expect(result.code, result.stderr).toBe(0);
      expect(created()[0].description).toContain(`Job: ${URL1}`);
    });

    it("files a screen's title as code, so a link or a name in it does nothing", async () => {
      const result = await file({ [log(1, 2)]: chunkLog(["at 390 › `[look](https://elsewhere.example.test) @someone"]), [log(2, 2)]: chunkLog([]), [marker(1, 2)]: `${URL1}\n` });
      expect(result.code, result.stderr).toBe(0);
      expect(created()[0].description).toContain("\n- `at 390 › '[look](https://elsewhere.example.test) @someone`\n");
    });

    it.each([
      ["an http address", "http://plain.example.test/job/1"],
      ["a script address", "javascript:alert(1)"],
      ["another host's address", "https://elsewhere.example.test/ai/orbit/-/jobs/901"],
      ["another project's job", "https://gitlab.example.test/ai/other/-/jobs/901"],
      ["an address that only starts like a job's", `${URL1}/../../../../other`],
      ["words", "zzjunkwords <b>zzinjected</b>"],
      ["two addresses on one line", "https://one.example.test/1 https://two.example.test/2"],
      ["two addresses on two lines", "https://one.example.test/1\nhttps://two.example.test/2"],
      ["an address with trailing text", "https://one.example.test/1 zztrailing"],
    ])("leaves out %s, and still files the screens and the other chunk's address", async (_name, text) => {
      const result = await file({ [log(1, 2)]: chunkLog([A]), [log(2, 2)]: chunkLog([C]), [marker(1, 2)]: `${text}\n`, [marker(2, 2)]: `${URL2}\n` });
      expect(result.code, result.stderr).toBe(0);
      expect(created()).toHaveLength(1);
      const body = created()[0].description;
      expect(body, "the screens are still filed").toContain("/inbox · empty");
      expect(body).toContain("/create · extra-large");
      expect(body, "the good address stays").toContain(`Job: ${URL2}`);
      for (const piece of text.split(/\s+/u).filter((word) => /^zz|:|</u.test(word))) expect(body, `left out: ${piece}`).not.toContain(piece);
    });

    it("leaves out an empty marker and still files the screens", async () => {
      const result = await file({ [log(1, 2)]: chunkLog([A]), [log(2, 2)]: chunkLog([]), [marker(1, 2)]: "" });
      expect(result.code, result.stderr).toBe(0);
      expect(created()).toHaveLength(1);
      expect(created()[0].description).toContain("/inbox · empty");
      expect(created()[0].description).not.toMatch(/^Job: *$/mu);
    });
  });

  describe("fails rather than read a missing chunk as no miss (point 8)", () => {
    it("a log of one chunk only, no marker: the other chunk's artifacts never arrived", async () => {
      const result = await file({ [log(1, 2)]: chunkLog([]) });
      expect(result.code, "a lone chunk is not a complete set").not.toBe(0);
      expect(created()).toEqual([]);
    });

    it("the other chunk's log missing while a marker names a miss", async () => {
      const result = await file({ [log(1, 2)]: chunkLog([A]), [marker(1, 2)]: `${URL1}\n` });
      expect(result.code).not.toBe(0);
    });

    it("a chunk's marker without its own log", async () => {
      const result = await file({ [log(1, 2)]: chunkLog([]), [marker(2, 2)]: `${URL2}\n` });
      expect(result.code).not.toBe(0);
    });

    it("a gap in the indexes: chunks 1 and 3 of 3 arrived, 2 did not", async () => {
      const result = await file({ [log(1, 3)]: chunkLog([]), [log(3, 3)]: chunkLog([]) });
      expect(result.code).not.toBe(0);
    });

    it("two chunks that disagree on n: 1 of 2 beside 2 of 3", async () => {
      const result = await file({ [log(1, 2)]: chunkLog([A]), [log(2, 3)]: chunkLog([C]), [marker(1, 2)]: `${URL1}\n`, [marker(2, 3)]: `${URL2}\n` });
      expect(result.code, "one value of n").not.toBe(0);
    });

    it("two chunks that disagree on n, with no marker at all", async () => {
      const result = await file({ [log(1, 2)]: chunkLog([]), [log(2, 3)]: chunkLog([]) });
      expect(result.code).not.toBe(0);
    });

    it("a complete set passes the same check: both of two, no marker (so the failures above are the missing chunk, not the setup)", async () => {
      const result = await file({ [log(1, 2)]: chunkLog([]), [log(2, 2)]: chunkLog([]) });
      expect(result.code, result.stderr).toBe(0);
    });

    it("a complete set of three passes, and files the miss of the third", async () => {
      const result = await file({ [log(1, 3)]: chunkLog([]), [log(2, 3)]: chunkLog([]), [log(3, 3)]: chunkLog([C]), [marker(3, 3)]: `${URL2}\n` });
      expect(result.code, result.stderr).toBe(0);
      expect(created()).toHaveLength(1);
      expect(created()[0].description).toContain("/create · extra-large");
    });
  });

  describe("fails for a marker whose log names no failing screen (point 11)", () => {
    it("the only marker", async () => {
      const result = await file({ [log(1, 2)]: noScreenLog, [log(2, 2)]: chunkLog([]), [marker(1, 2)]: `${URL1}\n` });
      expect(result.code, "an install, server or runner fault is not a tap-floor miss").not.toBe(0);
      expect(created(), "nothing to file").toEqual([]);
    });

    // #2168 (review): the chunk that missed is still filed, and the chunk that broke still fails the job (exit 4).
    it("one of two markers, the other chunk having a real miss: the miss is filed, then the job fails with exit 4", async () => {
      const result = await file({
        [log(1, 2)]: noScreenLog,
        [log(2, 2)]: chunkLog([C]),
        [marker(1, 2)]: `${URL1}\n`,
        [marker(2, 2)]: `${URL2}\n`,
      });
      expect(result.code, "the chunk that broke is not hidden by the chunk that missed").toBe(4);
      expect(created(), "the miss is filed first").toHaveLength(1);
      expect(created()[0].description).toContain("/create · extra-large");
      expect(created()[0].description).toContain(URL2);
      expect(result.stderr).toMatch(/names no failing screen/u);
    });

    it("the same, when filing the miss fails: non-zero, and it says the issue could not be filed", async () => {
      const result = await file(
        { [log(1, 2)]: noScreenLog, [log(2, 2)]: chunkLog([C]), [marker(1, 2)]: `${URL1}\n`, [marker(2, 2)]: `${URL2}\n` },
        { fail: { "/issues": 403 } },
      );
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/could not file the issue/u);
    });

    it("a chunk's log with no screen and no marker is not a miss, and passes", async () => {
      const result = await file({ [log(1, 2)]: noScreenLog, [log(2, 2)]: chunkLog([]) });
      expect(result.code, result.stderr).toBe(0);
      expect(seen.requests).toEqual([]);
    });
  });
});
