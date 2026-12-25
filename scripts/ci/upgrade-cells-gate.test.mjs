import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { run, updateRelevant } from "./upgrade-cells-gate.mjs";
import { UPGRADE_MATRIX_PATTERNS } from "./upgrade-versions.mjs";

/*
 * The re-run check for the upgrade cells (#1665, owner answer 60a), from the
 * specification note on the issue.
 *
 * On a dev -> preview merge request the cells run on the first pipeline and
 * after that only when a commit touches something an update depends on, since
 * the last commit whose cells passed. The same shape as the reuse lookup
 * (ADR-0028): skip only when a passing run covers the content, and run on any
 * doubt.
 *
 * A fake fetch stands in for GitLab and a real temporary git repository stands
 * in for the checkout, so `git diff` really runs. The repository has no
 * remote, so a base commit that is not in it cannot be fetched either.
 */

const TOKEN = "TEST-GATE-TOKEN-NOT-REAL";
const API = "https://gitlab.example.test/api/v4";
const PROJECT = "49";
const MR = "7";
const CURRENT = 300;

let directory;
let repo;
let outFile;
let calls;
const logged = [];

const log = (line) => logged.push(String(line));
const lines = () => logged.join("\n");
const written = () => readFileSync(outFile, "utf8");

function git(...args) {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: directory,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.test",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.test",
    },
  }).trim();
}

// Commit the given files (path -> content) and return the new sha.
function commit(files, message = "change") {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  git("add", "-A");
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}

let counter = 0;
const touch = (path) => commit({ [path]: `change ${(counter += 1)}\n` }, `touch ${path}`);

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "orbit-upgrade-gate-"));
  repo = join(directory, "repo");
  mkdirSync(repo);
  git("init", "-q", "-b", "work");
  commit({ "README.md": "base\n" }, "base");
  outFile = join(directory, "gate.env");
  calls = [];
  logged.length = 0;
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

const ok = (body, nextPage = "") => ({
  ok: true,
  status: 200,
  headers: { get: (name) => (String(name).toLowerCase() === "x-next-page" ? nextPage : null) },
  json: async () => body,
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});
const fail = (status) => ({
  ok: false,
  status,
  json: async () => ({ message: `${status}` }),
  text: async () => `${status}`,
});

/*
 * pipelines: [{ id, sha, jobs: [{ id, name, status }], gate }], newest first.
 * gate is the text of the classify job's .orbit-upgrade/gate.env, or undefined
 * for "no such artefact" (404).
 * A job named "classify" is added to each pipeline with id pipeline*10.
 */
function fakeFetch({ pipelines = [], others = [], mergeRequests = [], mrPipelinesStatus = 200, jobsStatus = 200 } = {}) {
  /*
   * others (#1767): pipelines of the project that are not on this merge
   * request, each { id, sha, status, source, ref, jobs, gate }. They are served
   * by the project-wide listing (/projects/:id/pipelines, with source and ref,
   * as reuse-lookup.mjs reads it) and by /merge_requests/:iid/pipelines of
   * their own merge request (ref refs/merge-requests/<iid>/head).
   * mergeRequests: [{ iid, target_branch }] served by /merge_requests, filtered
   * by ?target_branch= when given. An implementation may use any of these.
   */
  const everything = [...pipelines, ...others];
  return async (url, options = {}) => {
    calls.push({ url: String(url), headers: options.headers ?? {} });
    const { pathname } = new URL(String(url));
    const path = pathname.replace(/^\/api\/v4\//u, "");

    if (path === `projects/${PROJECT}/merge_requests/${MR}/pipelines`) {
      if (mrPipelinesStatus !== 200) return fail(mrPipelinesStatus);
      return ok(pipelines.map(({ id, sha, status = "success" }) => ({ id, sha, status })));
    }
    if (path === `projects/${PROJECT}/pipelines`) {
      return ok(everything.map(({ id, sha, status = "success", source = "merge_request_event", ref }) => ({ id, sha, status, source, ref })));
    }
    if (path === `projects/${PROJECT}/merge_requests`) {
      const target = new URL(String(url)).searchParams.get("target_branch");
      return ok(mergeRequests.filter((entry) => !target || entry.target_branch === target));
    }
    const otherMr = path.match(/^projects\/49\/merge_requests\/(\d+)\/pipelines$/u);
    if (otherMr) {
      return ok(others
        .filter((entry) => entry.ref === `refs/merge-requests/${otherMr[1]}/head`)
        .map(({ id, sha, status = "success", source = "merge_request_event", ref }) => ({ id, sha, status, source, ref })));
    }
    const jobsMatch = path.match(/^projects\/49\/pipelines\/(\d+)\/jobs$/u);
    if (jobsMatch) {
      if (jobsStatus !== 200) return fail(jobsStatus);
      const pipeline = everything.find((entry) => entry.id === Number(jobsMatch[1]));
      if (!pipeline) return ok([]);
      // pipeline.pages, when given, is a list of job pages served with x-next-page.
      const pages = pipeline.pages ?? [pipeline.jobs];
      const page = Number(new URL(String(url)).searchParams.get("page") ?? 1) || 1;
      const classify = [{ id: pipeline.id * 10, name: "classify", status: "success" }];
      const jobs = [...(page === 1 ? classify : []), ...(pages[page - 1] ?? [])];
      return ok(jobs, page < pages.length ? String(page + 1) : "");
    }
    const artefactMatch = path.match(/^projects\/49\/jobs\/(\d+)\/artifacts\/\.orbit-upgrade\/gate\.env$/u);
    if (artefactMatch) {
      const pipeline = everything.find((entry) => entry.id * 10 === Number(artefactMatch[1]));
      if (!pipeline || pipeline.gate === undefined) return fail(404);
      return ok(pipeline.gate);
    }
    return fail(404);
  };
}

const cell = (status, name = "upgrade_cell", id = 1) => ({ id, name, status });
const gateRun = "UPGRADE_CELLS=run\n";
const gateSkip = (since) => `UPGRADE_CELLS=skip\nUPGRADE_CELLS_SINCE=${since}\n`;

function environment(overrides = {}) {
  return {
    CI_PIPELINE_SOURCE: "merge_request_event",
    CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "preview",
    CI_MERGE_REQUEST_IID: MR,
    CI_PROJECT_ID: PROJECT,
    CI_API_V4_URL: API,
    CI_PIPELINE_ID: String(CURRENT),
    CI_COMMIT_SHA: git("rev-parse", "HEAD"),
    ORBIT_REUSE_TOKEN: TOKEN,
    ...overrides,
  };
}

async function gate({ env = {}, fetchImpl } = {}) {
  return run({
    env: environment(env),
    argv: [outFile],
    fetchImpl,
    cwd: repo,
    log,
  });
}

// One earlier pipeline on `sha` whose cells passed and which ran for real.
const passedRun = (sha, id = 299, gate = gateRun + SLOTS) => ({ id, sha, jobs: [cell("success")], gate });

// A passed run on another merge request (iid `mr`), into preview unless the case says otherwise.
const previewRun = (sha, id, mr, gate = gateRun, extra = {}) => ({
  id,
  sha,
  jobs: [cell("success")],
  gate,
  source: "merge_request_event",
  ref: `refs/merge-requests/${mr}/head`,
  ...extra,
});
const PREVIEW_MRS = [{ iid: 5, target_branch: "preview" }, { iid: 6, target_branch: "preview" }];
const SLOTS = "ORBIT_UPGRADE_SLOT_LATEST_1=v1.2.0\nORBIT_UPGRADE_SLOT_LATEST_2=v1.1.0\n";
const slotEnv = { ORBIT_UPGRADE_SLOT_LATEST_1: "v1.2.0", ORBIT_UPGRADE_SLOT_LATEST_2: "v1.1.0" };

function expectRun(result) {
  expect(result.decision).toBe("run");
  expect(written()).toContain("UPGRADE_CELLS=run");
  expect(written()).not.toContain("UPGRADE_CELLS=skip");
  expect(written()).not.toContain("UPGRADE_CELLS_SINCE");
  expect(logged.length).toBeGreaterThan(0);
}

function expectNoTokenAnywhere() {
  expect(lines()).not.toContain(TOKEN);
  expect(written()).not.toContain(TOKEN);
  expect(calls.map((call) => call.url).join("\n")).not.toContain(TOKEN);
}

describe("the first pipeline of the merge request", () => {
  it("writes run when the merge request has no earlier pipeline", async () => {
    const result = await gate({ fetchImpl: fakeFetch({ pipelines: [] }) });

    expectRun(result);
  });

  it("writes run when the only earlier pipeline is the current one", async () => {
    const sha = git("rev-parse", "HEAD");
    const result = await gate({
      fetchImpl: fakeFetch({ pipelines: [passedRun(sha, CURRENT)] }),
    });

    expectRun(result);
  });

  it("writes run when no earlier pipeline has passed cells", async () => {
    const sha = git("rev-parse", "HEAD");
    touch("src/a.test.ts");
    const result = await gate({
      fetchImpl: fakeFetch({
        pipelines: [
          { id: 299, sha, jobs: [], gate: gateRun },
          { id: 298, sha, jobs: [cell("failed")], gate: gateRun },
        ],
      }),
    });

    expectRun(result);
  });

  it("creates the output file's directory when it does not exist", async () => {
    outFile = join(directory, ".orbit-upgrade", "gate.env");

    await gate({ fetchImpl: fakeFetch({ pipelines: [] }) });

    expect(written()).toContain("UPGRADE_CELLS=run");
  });
});

describe("a change to something updates depend on, after a passed run", () => {
  // One representative file per group in the specification, plus the matrix.
  it.each([
    ["the installer scripts", "scripts/install.sh"],
    ["the installer scripts", "scripts/update-and-start.sh"],
    ["the compose files at the root", "docker-compose.mail.yml"],
    ["the compose directory", "compose/x.yml"],
    ["database migrations", "drizzle/0001_x.sql"],
    ["the env template", ".env-orbit.example"],
    ["the settings directory", "config/tika-config.json"],
    ["the matrix itself", "scripts/ci/upgrade-cell.sh"],
    ["the matrix's manifest writer", "scripts/ci/write-test-manifest.sh"],
    ["the launcher checkout the launcher cell builds from", "scripts/ci/checkout-launcher-source.sh"],
    ["the registry the cells install from", "scripts/ci/start-installer-registry.sh"],
    ["the oidc sidecar the oidc cell builds", "tests/oidc/Dockerfile"],
    ["this script", "scripts/ci/upgrade-cells-gate.mjs"],
  ])("writes run for %s (%s)", async (unused, path) => {
    const base = git("rev-parse", "HEAD");
    touch(path);

    const result = await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [passedRun(base)] }) });

    expectRun(result);
  });

  it("writes run when an update-relevant change sits among test-only ones", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");
    touch("drizzle/0002_y.sql");
    touch("docs/notes.md");

    const result = await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [passedRun(base)] }) });

    expectRun(result);
  });
});

describe("a change to nothing updates depend on, after a passed run", () => {
  it("writes skip with the base sha for a test-only change", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/widget.test.ts");

    const result = await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [passedRun(base)] }) });

    expect(result).toEqual({ decision: "skip", since: base });
    expect(written()).toContain("UPGRADE_CELLS=skip");
    expect(written()).toContain(`UPGRADE_CELLS_SINCE=${base}`);
  });

  it("prints the sha it relies on", async () => {
    const base = git("rev-parse", "HEAD");
    touch("docs/notes.md");

    await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [passedRun(base)] }) });

    expect(lines()).toContain(base);
  });

  it("does not treat near-miss paths as update-relevant", async () => {
    const base = git("rev-parse", "HEAD");
    touch("scripts/ci/reuse-lookup.mjs");
    touch("scripts/other.sh");
    touch("web/config/page.ts");
    touch("src/compose/notes.md");

    const result = await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [passedRun(base)] }) });

    expect(result).toEqual({ decision: "skip", since: base });
  });

  it("writes skip when nothing at all changed since the base", async () => {
    const base = git("rev-parse", "HEAD");

    const result = await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [passedRun(base)] }) });

    expect(result).toEqual({ decision: "skip", since: base });
  });
});

describe("a chain of skips", () => {
  it("keeps the sha of the original real run, not the skipping pipeline's", async () => {
    const realRun = git("rev-parse", "HEAD");
    const skipped = touch("src/a.test.ts");
    touch("src/b.test.ts");

    const result = await gate({
      env: slotEnv,
      fetchImpl: fakeFetch({
        pipelines: [
          // The newest pipeline skipped: its cells exited 0 and count as passed.
          { id: 299, sha: skipped, jobs: [cell("success")], gate: gateSkip(realRun) + SLOTS },
        ],
      }),
    });

    expect(result).toEqual({ decision: "skip", since: realRun });
    expect(written()).toContain(`UPGRADE_CELLS_SINCE=${realRun}`);
    expect(written()).not.toContain(skipped);
    expect(lines()).toContain(realRun);
  });

  it("writes run when an update-relevant change came after the original run", async () => {
    const realRun = git("rev-parse", "HEAD");
    const skipped = touch("src/a.test.ts");
    touch("compose/x.yml");

    const result = await gate({
      env: slotEnv,
      fetchImpl: fakeFetch({
        pipelines: [{ id: 299, sha: skipped, jobs: [cell("success")], gate: gateSkip(realRun) + SLOTS }],
      }),
    });

    expectRun(result);
  });

  it("writes run when the skipping pipeline's own change was update-relevant", async () => {
    // The skip would have been wrong to rely on: the diff runs from the real run.
    const realRun = git("rev-parse", "HEAD");
    const skipped = touch("scripts/install.sh");
    touch("src/b.test.ts");

    const result = await gate({
      env: slotEnv,
      fetchImpl: fakeFetch({
        pipelines: [{ id: 299, sha: skipped, jobs: [cell("success")], gate: gateSkip(realRun) + SLOTS }],
      }),
    });

    expectRun(result);
  });
});

describe("which earlier pipeline is the base", () => {
  it("walks on past a failed cell to an older pipeline that passed", async () => {
    const older = git("rev-parse", "HEAD");
    const newer = touch("src/a.test.ts");
    touch("src/b.test.ts");

    const result = await gate({
      env: slotEnv,
      fetchImpl: fakeFetch({
        pipelines: [
          { id: 299, sha: newer, jobs: [cell("failed")], gate: gateRun + SLOTS },
          passedRun(older, 298),
        ],
      }),
    });

    expect(result).toEqual({ decision: "skip", since: older });
  });

  it("does not count a pipeline as passed when any one cell failed", async () => {
    const older = git("rev-parse", "HEAD");
    const newer = touch("src/a.test.ts");

    const result = await gate({
      env: slotEnv,
      fetchImpl: fakeFetch({
        pipelines: [
          {
            id: 299,
            sha: newer,
            jobs: [cell("success", "upgrade_cell", 1), cell("failed", "upgrade_cell", 2)],
            gate: gateRun + SLOTS,
          },
          passedRun(older, 298),
        ],
      }),
    });

    expect(result).toEqual({ decision: "skip", since: older });
  });

  it("counts the launcher job as one of the cells", async () => {
    const older = git("rev-parse", "HEAD");
    const newer = touch("src/a.test.ts");

    const result = await gate({
      env: slotEnv,
      fetchImpl: fakeFetch({
        pipelines: [
          {
            id: 299,
            sha: newer,
            jobs: [cell("success", "upgrade_cell", 1), cell("failed", "upgrade_cell_launcher", 2)],
            gate: gateRun + SLOTS,
          },
          passedRun(older, 298),
        ],
      }),
    });

    expect(result).toEqual({ decision: "skip", since: older });
  });

  it("takes the newest passed pipeline when several passed", async () => {
    const oldest = git("rev-parse", "HEAD");
    const newer = touch("scripts/install.sh");
    touch("src/a.test.ts");

    const result = await gate({
      env: slotEnv,
      fetchImpl: fakeFetch({
        pipelines: [passedRun(newer, 299), passedRun(oldest, 298)],
      }),
    });

    // The newest passed run is the base, so the installer change is covered.
    expect(result).toEqual({ decision: "skip", since: newer });
  });

  it("never uses the current pipeline as the base", async () => {
    const older = git("rev-parse", "HEAD");
    const current = touch("src/a.test.ts");

    const result = await gate({
      env: slotEnv,
      fetchImpl: fakeFetch({
        pipelines: [passedRun(current, CURRENT, gateSkip(older) + SLOTS), passedRun(older, 298)],
      }),
    });

    expect(result).toEqual({ decision: "skip", since: older });
  });

  it("looks beyond this merge request's pipelines, and still reads at most twenty", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");
    const pipelines = Array.from({ length: 25 }, (unused, index) => ({
      id: 299 - index,
      sha: base,
      jobs: [],
      gate: gateRun + SLOTS,
    }));

    const result = await gate({
      env: slotEnv,
      fetchImpl: fakeFetch({
        pipelines,
        others: [previewRun(base, 150, 5, gateRun + SLOTS)],
        mergeRequests: [{ iid: 5, target_branch: "preview" }],
      }),
    });

    // Nothing of this merge request passed, but a run on another preview merge request did (#1767 U1).
    expect(result).toEqual({ decision: "skip", since: base });
    expect(calls.some((call) => new URL(call.url).pathname === `/api/v4/projects/${PROJECT}/pipelines`
      || /\/merge_requests(\?|\/)/u.test(call.url) && !call.url.includes(`/merge_requests/${MR}/`))).toBe(true);
    const jobCalls = calls.filter((call) => /\/pipelines\/\d+\/jobs/u.test(call.url));
    expect(jobCalls.length).toBeLessThanOrEqual(20);
  });

  it("reads the gate file from the classify job of the passed pipeline", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");

    await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [passedRun(base)] }) });

    expect(calls.map((call) => new URL(call.url).pathname)).toContain(
      "/api/v4/projects/49/jobs/2990/artifacts/.orbit-upgrade/gate.env",
    );
  });
});

describe("the escape hatches and the pipelines that always run", () => {
  async function withASkippablePass(env) {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");
    const result = await gate({ env: { ...slotEnv, ...env }, fetchImpl: fakeFetch({ pipelines: [passedRun(base)] }) });
    return result;
  }

  it("writes run, asking nothing, when there is no token", async () => {
    const result = await withASkippablePass({ ORBIT_REUSE_TOKEN: "" });

    expectRun(result);
    expect(calls).toEqual([]);
  });

  it("writes run, asking nothing, when the token variable is absent", async () => {
    const result = await withASkippablePass({ ORBIT_REUSE_TOKEN: undefined });

    expectRun(result);
    expect(calls).toEqual([]);
  });

  it("writes run, asking nothing, when the merge request is labelled 'ci: rerun'", async () => {
    const result = await withASkippablePass({ CI_MERGE_REQUEST_LABELS: "type: chore,ci: rerun" });

    expectRun(result);
    expect(calls).toEqual([]);
  });

  it("is not turned off by some other label", async () => {
    const result = await withASkippablePass({ CI_MERGE_REQUEST_LABELS: "ci: acceptance" });

    expect(result.decision).toBe("skip");
  });

  it("writes run, asking nothing, when ORBIT_REUSE is off", async () => {
    const result = await withASkippablePass({ ORBIT_REUSE: "off" });

    expectRun(result);
    expect(calls).toEqual([]);
  });

  it("writes run for a merge request into dev", async () => {
    const result = await withASkippablePass({ CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "dev" });

    expectRun(result);
  });

  it("writes run for a push to a hotfix branch", async () => {
    const result = await withASkippablePass({
      CI_PIPELINE_SOURCE: "push",
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: undefined,
      CI_MERGE_REQUEST_IID: undefined,
      CI_COMMIT_BRANCH: "hotfix/v0.3.6-1",
    });

    expectRun(result);
  });

  it("writes run for a push to preview", async () => {
    const result = await withASkippablePass({
      CI_PIPELINE_SOURCE: "push",
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: undefined,
      CI_MERGE_REQUEST_IID: undefined,
    });

    expectRun(result);
  });

  it("writes run for a scheduled pipeline", async () => {
    const result = await withASkippablePass({ CI_PIPELINE_SOURCE: "schedule" });

    expectRun(result);
  });
});

describe("any doubt writes run, and the script never throws", () => {
  it("writes run when the merge request's pipelines cannot be listed", async () => {
    touch("src/a.test.ts");

    const result = await gate({ env: slotEnv, fetchImpl: fakeFetch({ mrPipelinesStatus: 500 }) });

    expectRun(result);
    expectNoTokenAnywhere();
  });

  it("writes run when the request itself throws", async () => {
    touch("src/a.test.ts");
    const fetchImpl = async () => {
      throw new Error(`connection refused (token ${TOKEN} must not leak)`);
    };

    const result = await gate({ env: slotEnv, fetchImpl });

    expectRun(result);
    expect(lines()).not.toContain(TOKEN);
  });

  it("writes run when the jobs of a pipeline cannot be listed", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");

    const result = await gate({
      env: slotEnv,
      fetchImpl: fakeFetch({ pipelines: [passedRun(base)], jobsStatus: 500 }),
    });

    expectRun(result);
  });

  it("writes run when the pipeline list is not JSON of the expected shape", async () => {
    touch("src/a.test.ts");
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("Unexpected token");
      },
      text: async () => "<html>",
    });

    const result = await gate({ env: slotEnv, fetchImpl });

    expectRun(result);
  });

  it("writes run when the gate file is missing", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");

    const result = await gate({
      env: slotEnv,
      fetchImpl: fakeFetch({ pipelines: [{ ...passedRun(base, 299), gate: undefined }] }),
    });

    expectRun(result);
  });

  it.each([
    ["garbage", "this is not a dotenv file\n\u0000\u0001"],
    ["empty", ""],
    ["an unknown verdict", "UPGRADE_CELLS=maybe\n"],
    ["a skip with no sha", "UPGRADE_CELLS=skip\n"],
    ["a skip with an empty sha", "UPGRADE_CELLS=skip\nUPGRADE_CELLS_SINCE=\n"],
    ["a skip with a malformed sha", "UPGRADE_CELLS=skip\nUPGRADE_CELLS_SINCE=not-a-sha\n"],
  ])("writes run when the gate file is malformed (%s)", async (unused, gateText) => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");

    const result = await gate({
      env: slotEnv,
      fetchImpl: fakeFetch({ pipelines: [passedRun(base, 299, gateText + SLOTS)] }),
    });

    expectRun(result);
  });

  it("writes run when the git diff fails because the base is unknown and cannot be fetched", async () => {
    touch("src/a.test.ts");
    const unknownBase = "1234567890abcdef1234567890abcdef12345678";

    const result = await gate({
      env: slotEnv,
      fetchImpl: fakeFetch({ pipelines: [passedRun(unknownBase)] }),
    });

    expectRun(result);
  });

  it("writes run when the working directory is not a git repository", async () => {
    const base = git("rev-parse", "HEAD");
    const notARepo = mkdtempSync(join(directory, "plain-"));

    const result = await run({
      env: environment(),
      argv: [outFile],
      fetchImpl: fakeFetch({ pipelines: [passedRun(base)] }),
      cwd: notARepo,
      log,
    });

    expectRun(result);
  });
});

describe("the token", () => {
  it("is sent as the PRIVATE-TOKEN header on every request", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");

    await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [passedRun(base)] }) });

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const names = Object.keys(call.headers);
      const name = names.find((entry) => entry.toLowerCase() === "private-token");
      expect(name).toBeDefined();
      expect(call.headers[name]).toBe(TOKEN);
    }
    expect(calls.map((call) => call.url).join("\n")).not.toContain(TOKEN);
  });

  it("goes to the configured API base", async () => {
    await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [] }) });

    expect(calls.every((call) => call.url.startsWith(`${API}/`))).toBe(true);
  });

  it("appears in no logged line, whatever was decided", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");
    await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [passedRun(base)] }) });
    expectNoTokenAnywhere();

    touch("scripts/install.sh");
    await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [passedRun(base)] }) });
    expectNoTokenAnywhere();

    await gate({ env: slotEnv, fetchImpl: fakeFetch({ mrPipelinesStatus: 401 }) });
    expectNoTokenAnywhere();

    await gate({ env: { ORBIT_REUSE: "off" }, fetchImpl: fakeFetch() });
    expectNoTokenAnywhere();
  });
});

describe("review additions (note 51657)", () => {
  const filler = (count) => Array.from({ length: count }, (unused, index) => ({
    id: 5000 + index,
    name: `lane_${index}`,
    status: "success",
  }));

  it("writes run when a failed cell is on the second page of the jobs listing", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");
    const pipeline = {
      id: 299,
      sha: base,
      pages: [[...filler(99), cell("success", "upgrade_cell", 1)], [cell("failed", "upgrade_cell", 2)]],
      gate: gateRun + SLOTS,
    };

    const result = await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [pipeline] }) });

    expectRun(result);
    expect(calls.some((call) => new URL(call.url).searchParams.get("page") === "2")).toBe(true);
  });

  it("still writes skip when every cell, on both pages, passed", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");
    const pipeline = {
      id: 299,
      sha: base,
      pages: [[...filler(99), cell("success", "upgrade_cell", 1)], [cell("success", "upgrade_cell", 2)]],
      gate: gateRun + SLOTS,
    };

    const result = await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [pipeline] }) });

    expect(result).toEqual({ decision: "skip", since: base });
  });

  it("writes run for a non-ASCII path under config/ after a passed run", async () => {
    const base = git("rev-parse", "HEAD");
    touch("config/\u00e9.json");

    const result = await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [passedRun(base)] }) });

    expectRun(result);
  });

  it("does not take an earlier pipeline that is still running as the base", async () => {
    const older = git("rev-parse", "HEAD");
    const newer = touch("src/a.test.ts");
    touch("src/b.test.ts");

    const result = await gate({
      env: slotEnv,
      fetchImpl: fakeFetch({
        pipelines: [{ ...passedRun(newer, 299, gateRun + SLOTS), status: "running" }, passedRun(older, 298)],
      }),
    });

    expect(result).toEqual({ decision: "skip", since: older });
  });

  it.each(["created", "pending", "running", "waiting_for_resource", "preparing", "scheduled"])(
    "writes run when the only earlier pipeline is %s",
    async (status) => {
      const base = git("rev-parse", "HEAD");
      touch("src/a.test.ts");

      const result = await gate({
        env: slotEnv,
        fetchImpl: fakeFetch({ pipelines: [{ ...passedRun(base), status }] }),
      });

      expectRun(result);
    },
  );

  it("masks CI_JOB_TOKEN in a logged git fetch error", async () => {
    const jobToken = "TEST-JOB-TOKEN-NOT-REAL";
    git("remote", "add", "origin", join(directory, "missing", jobToken));
    touch("src/a.test.ts");
    const unknownBase = "1234567890abcdef1234567890abcdef12345678";

    const result = await gate({
      env: { CI_JOB_TOKEN: jobToken },
      fetchImpl: fakeFetch({ pipelines: [passedRun(unknownBase)] }),
    });

    expectRun(result);
    expect(lines()).not.toContain(jobToken);
    expect(written()).not.toContain(jobToken);
  });
});

/*
 * D-F4 (#1722): the gate must re-run the cells for every path that
 * upgrade-versions.mjs watches, or a later push that only changes one of them
 * prints SKIP after one green run.
 */
describe("the gate watches what upgrade-versions.mjs watches (#1722)", () => {
  // One example path per UPGRADE_MATRIX_PATTERNS entry, keyed by the pattern.
  const EXAMPLES = {
    "^scripts\\/install\\.sh$": "scripts/install.sh",
    "^scripts\\/configure\\.sh$": "scripts/configure.sh",
    "^scripts\\/installer-ui\\.sh$": "scripts/installer-ui.sh",
    "^scripts\\/configuration[^/]*\\.sh$": "scripts/configuration-network.sh",
    "^\\.env-orbit\\.example$": ".env-orbit.example",
    "^docker-compose[^/]*\\.yml$": "docker-compose.mail.yml",
    "^src\\/db\\/migrations\\/": "src/db/migrations/0001_x.sql",
    "^src\\/lib\\/install-orchestrator\\.ts$": "src/lib/install-orchestrator.ts",
    "^src\\/lib\\/install-orchestrator\\/": "src/lib/install-orchestrator/steps.ts",
    "^src\\/server\\/": "src/server/http/router.ts",
    "^drizzle\\/": "drizzle/0001_init.sql",
  };

  it.each(UPGRADE_MATRIX_PATTERNS.map((pattern) => [pattern.source]))(
    "has an example path for the pattern %s",
    (source) => {
      expect(EXAMPLES[source], `add an example for ${source}`).toBeDefined();
    },
  );

  it.each(UPGRADE_MATRIX_PATTERNS.map((pattern) => [pattern.source, EXAMPLES[pattern.source]]))(
    "treats a path matching %s as update-relevant (%s)",
    (source, path) => {
      const pattern = UPGRADE_MATRIX_PATTERNS.find((entry) => entry.source === source);
      expect(pattern.test(path)).toBe(true);
      expect(updateRelevant(path)).toBe(true);
    },
  );

  it.each([
    "launcher/pin.json",
    "src/lib/install-orchestrator.ts",
    "src/lib/install-orchestrator/steps.ts",
    "src/db/migrations/0001_x.sql",
    "scripts/configuration-network.sh",
  ])("treats %s as update-relevant", (path) => {
    expect(updateRelevant(path)).toBe(true);
  });

  it("treats a server file as update-relevant and a look-alike as not (#2152)", () => {
    expect(updateRelevant("src/server/http/router.ts")).toBe(true);
    expect(updateRelevant("src/server.ts")).toBe(false);
  });

  it("keeps unrelated paths irrelevant", () => {
    for (const path of ["README.md", "launcher/README.md", "src/lib/install-orchestrator-notes.md"]) {
      expect(updateRelevant(path)).toBe(false);
    }
  });

  it("writes run when only launcher/pin.json changed since a passed run", async () => {
    const base = git("rev-parse", "HEAD");
    touch("launcher/pin.json");

    const result = await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [passedRun(base)] }) });

    expectRun(result);
  });

  it("writes run when only the install orchestrator changed since a passed run", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/lib/install-orchestrator/steps.ts");

    const result = await gate({ env: slotEnv, fetchImpl: fakeFetch({ pipelines: [passedRun(base)] }) });

    expectRun(result);
  });
});

/*
 * Reuse across merge requests into preview (#1767 U1-U6). Assumed API shape:
 * the project-wide pipeline list carries id, sha, status, source and ref; a
 * run's slot tags are ORBIT_UPGRADE_SLOT_* lines in its gate artefact, and
 * this pipeline's are in its environment.
 */
describe("a passed run on another merge request into preview (#1767)", () => {
  const crossMr = (env, others, extra = {}) => ({
    env,
    fetchImpl: fakeFetch({ others, mergeRequests: PREVIEW_MRS, ...extra }),
  });

  it("skips when it ran on the same base with the same slot tags", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");

    const result = await gate(crossMr(slotEnv, [previewRun(base, 250, 5, gateRun + SLOTS)]));

    expect(result).toEqual({ decision: "skip", since: base });
    expect(written()).toContain(`UPGRADE_CELLS_SINCE=${base}`);
  });

  it("takes the base B from a skip's own gate artefact, not the run's sha", async () => {
    const real = git("rev-parse", "HEAD");
    const reused = touch("src/a.test.ts");
    touch("src/b.test.ts");

    const result = await gate(crossMr(slotEnv, [previewRun(reused, 250, 5, gateSkip(real) + SLOTS)]));

    expect(result).toEqual({ decision: "skip", since: real });
  });

  it("runs when a slot tag differs (a new stable release)", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");

    const result = await gate(crossMr(
      { ...slotEnv, ORBIT_UPGRADE_SLOT_LATEST_1: "v1.3.0" },
      [previewRun(base, 250, 5, gateRun + SLOTS)],
    ));

    expectRun(result);
  });

  it("runs when the run recorded no slot tags but this pipeline has them", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");

    expectRun(await gate(crossMr(slotEnv, [previewRun(base, 250, 5, gateRun)])));
  });

  it("runs when this pipeline has no slot tags, even if a passed run matches otherwise", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");

    // The run's gate file also has no slot lines: two empty strings must not count as equal.
    expectRun(await gate(crossMr({}, [previewRun(base, 250, 5, gateRun)])));
    // ...and a run that did record tags is no match for a pipeline that has none.
    expectRun(await gate(crossMr({}, [previewRun(base, 250, 5, gateRun + SLOTS)])));
  });

  it("treats a run whose gate file has no slot lines as missing data and ends the search with run", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");

    // Newest is a pre-slot artefact; an older run matches in every way. Passing the
    // newest over and skipping on the older one would be a wrong skip.
    expectRun(await gate(crossMr(slotEnv, [
      previewRun(base, 250, 5, gateRun),
      previewRun(base, 240, 6, gateRun + SLOTS),
    ])));
  });

  it("runs when an update-relevant path changed since B", async () => {
    const base = git("rev-parse", "HEAD");
    touch("scripts/install.sh");

    expectRun(await gate(crossMr(slotEnv, [previewRun(base, 250, 5, gateRun + SLOTS)])));
  });

  it("is never a hotfix push or branch pipeline", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");
    const others = [
      previewRun(base, 250, 5, gateRun + SLOTS, { source: "push", ref: "hotfix/1.2.1" }),
      previewRun(base, 249, 5, gateRun + SLOTS, { source: "push", ref: "preview" }),
    ];

    expectRun(await gate(crossMr(slotEnv, others)));
  });

  it("is never a merge request into another branch", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");

    const result = await gate(crossMr(
      slotEnv,
      [previewRun(base, 250, 9, gateRun + SLOTS)],
      { mergeRequests: [{ iid: 9, target_branch: "dev" }] },
    ));

    expectRun(result);
  });

  it("runs when the other run's gate artefact is missing", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");

    expectRun(await gate(crossMr(slotEnv, [previewRun(base, 250, 5, undefined)])));
  });

  it("runs when the other run's gate artefact does not parse", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");

    expectRun(await gate(crossMr(slotEnv, [previewRun(base, 250, 5, "<html>nope</html>")])));
  });

  it("runs when the other run's base is not a commit in this checkout", async () => {
    touch("src/a.test.ts");
    const unknown = "0123456789abcdef0123456789abcdef01234567";

    expectRun(await gate(crossMr(slotEnv, [previewRun(unknown, 250, 5, gateRun + SLOTS)])));
  });

  it("runs when the project-wide listing cannot be read", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");
    const failing = async (url) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith(`/projects/${PROJECT}/pipelines`) || /\/merge_requests$/u.test(path)) return fail(500);
      return fakeFetch({ others: [previewRun(base, 250, 5, gateRun + SLOTS)], mergeRequests: PREVIEW_MRS })(url);
    };

    expectRun(await gate({ env: slotEnv, fetchImpl: failing }));
  });

  it("names the reused run, its sha and the base in the skip line", async () => {
    const base = git("rev-parse", "HEAD");
    const reused = touch("src/a.test.ts");
    touch("src/b.test.ts");

    await gate(crossMr(slotEnv, [previewRun(reused, 250, 5, gateSkip(base) + SLOTS)]));

    expect(lines()).toMatch(/upgrade cells: skip/u);
    expect(lines()).toContain("250");
    expect(lines()).toContain(reused);
    expect(lines()).toContain(base);
    expectNoTokenAnywhere();
  });

  it.each([
    ["no token", { ORBIT_REUSE_TOKEN: "" }],
    ["the label ci: rerun", { CI_MERGE_REQUEST_LABELS: "ci: rerun" }],
    ["ORBIT_REUSE=off", { ORBIT_REUSE: "off" }],
  ])("still runs, asking nothing, with %s", async (unused, force) => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");

    expectRun(await gate(crossMr({ ...slotEnv, ...force }, [previewRun(base, 250, 5, gateRun + SLOTS)])));
    expect(calls).toEqual([]);
  });

  it("keeps reusing this merge request's own passed run (U6)", async () => {
    const base = git("rev-parse", "HEAD");
    touch("src/a.test.ts");

    const result = await gate({
      env: slotEnv,
      fetchImpl: fakeFetch({ pipelines: [passedRun(base, 299, gateRun + SLOTS)], mergeRequests: PREVIEW_MRS }),
    });

    expect(result).toEqual({ decision: "skip", since: base });
  });
});
