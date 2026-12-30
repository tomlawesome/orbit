import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CHUNKS_JOBS_PATH, chunkJobsText, jobBlocks, jobNamesOf } from "../test-support/gitlab-ci.mjs";

/*
 * #2128 step 3 (points 18 and 19): scripts/ci/chunk-coverage-blobs.sh, run by
 * fast_coverage as `bash scripts/ci/chunk-coverage-blobs.sh <plan>`, reads the
 * plan `chunks plan` wrote and makes sure .vitest/blob/<CHUNK_SLUG>.json exists
 * exactly once for every coverage chunk. Every coverage chunk must be a SKIP
 * whose `job_id` (tool 0.2.0) is the green job, and its file is fetched from that job, even
 * when the chunk ran in this pipeline. Anything else is reported, and the
 * script exits 1 after reporting all of it. Written from the specification
 * alone; the real script runs against a local fake GitLab and a curl wrapper
 * that only logs its arguments.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = "scripts/ci/chunk-coverage-blobs.sh";
const BLOB = ".vitest/blob";
const PLAN = "ci-evidence/chunks-plan.json";
const TOKEN = "job-token-not-real";
const PROJECT = "42";

// Logs its arguments and the header file's content, then runs the real curl.
const realCurl = () => {
  for (const dir of (process.env.PATH ?? "").split(":")) if (dir && existsSync(join(dir, "curl"))) return join(dir, "curl");
  throw new Error("no curl on PATH");
};
const wrapperCurl = (real) => `#!/bin/sh
printf 'curl' >> "$STUB_LOG"
for a in "$@"; do
  printf '\\037%s' "$a" >> "$STUB_LOG"
  case "$a" in @*) cat "\${a#@}" >> "$STUB_LOG.headers" 2>/dev/null; printf '\\n' >> "$STUB_LOG.headers" ;; esac
done
printf '\\n' >> "$STUB_LOG"
exec ${real} "$@"
`;

const slugOf = (name) => name.replace(/[^a-z0-9]+/g, "-");
// A jobs file in the shape chunks-jobs.mjs writes: name, extends, variables.
const jobsYml = (chunks) =>
  chunks
    .map(({ name, kind, coverage }) => {
      const vars = [`CHUNK_SLUG: "${slugOf(name)}"`];
      if (kind === "node" || kind === "node_light") vars.push(`CHUNK_COVERAGE: "${coverage}"`, 'CHUNK_COSIGN: "false"');
      if (kind === "docker") vars.push('CHUNK_GREENMAIL: "false"');
      if (kind === "integration") vars.push('CHUNK_WEB_BUILD: "false"');
      return `"${name}":\n  extends: .chunk_${kind}\n  variables:\n${vars.map((v) => `    ${v}`).join("\n")}\n  script:\n    - echo hi\n`;
    })
    .join("\n");

const CHUNKS = [
  { name: "test:node:alpha", kind: "node", coverage: "true" },
  { name: "test:node:beta", kind: "node", coverage: "true" },
  { name: "test:node:gamma", kind: "node", coverage: "true" },
  { name: "test:node:plain", kind: "node", coverage: "false" }, // extends .chunk_node, writes no coverage
  { name: "test:node:docker", kind: "docker" },
  { name: "test:integration:db", kind: "integration" },
];
const COVERED = CHUNKS.filter((c) => c.coverage === "true").map((c) => c.name);
const green = (job) => `green: job ${job}, pipeline ${job + 1000}, commit 0123456789ab`;
const JOB = { "test:node:alpha": 101, "test:node:beta": 202, "test:node:gamma": 303, "test:node:plain": 404 };
// A plan in which every .chunk_node chunk is SKIP on a green record, the others as `chunks plan` would leave them.
const planEntry = (chunk, decision, reason) => ({ chunk, decision, reason, base: "a".repeat(64), unknown_tools: [] });
// Tool 0.2.0 (SPEC 9.3): a SKIP row carries `job_id`, a JSON number, next to the reason; a RUN, CHECK or OUTSIDE row has none.
const skipEntry = (chunk, job) => ({ ...planEntry(chunk, "SKIP", green(job)), final: "b".repeat(64), job_id: job });
const goodPlan = () => [
  ...Object.entries(JOB).map(([name, job]) => skipEntry(name, job)),
  planEntry("test:node:docker", "RUN", "no green record"),
  planEntry("test:integration:db", "OUTSIDE", "not run on merge requests"),
];
// A patch that makes a row something other than SKIP drops its job_id, as the tool leaves it out there.
const withEntry = (entries, name, patch) =>
  entries.map((e) => {
    if (e.chunk !== name) return e;
    const next = { ...e, ...patch };
    if (next.decision !== "SKIP") delete next.job_id;
    return next;
  });
const without = (entries, name) => entries.filter((e) => e.chunk !== name);

let root;
let log;
let server;
let other;
let apiBase;
let seen; // requests the fake GitLab got: { job, path, token }
let otherHits;
let behaviour; // job id -> { status, body, location }
const scratch = [];

const listen = (srv) =>
  new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => resolve(srv.address().port));
  });
const close = (srv) => new Promise((resolve) => (srv ? srv.close(resolve) : resolve()));

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "chunk-coverage-blobs-")));
  scratch.push(root);
  log = join(root, "curl.log");
  seen = [];
  otherHits = [];
  behaviour = {};
  mkdirSync(join(root, "scripts", "ci"), { recursive: true });
  mkdirSync(join(root, "ci"));
  mkdirSync(join(root, "ci-evidence"));
  mkdirSync(join(root, "bin"));
  for (const f of ["chunk-coverage-blobs.sh", "reuse-env.sh"]) {
    if (existsSync(join(HERE, f))) copyFileSync(join(HERE, f), join(root, "scripts", "ci", f));
  }
  writeFileSync(join(root, "bin", "curl"), wrapperCurl(realCurl()));
  chmodSync(join(root, "bin", "curl"), 0o755);
  writeFileSync(join(root, "ci", "chunks-jobs.yml"), jobsYml(CHUNKS));
  other = createServer((request, response) => {
    otherHits.push({ url: request.url, token: request.headers["job-token"] });
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"from":"the other host"}');
  });
  const otherPort = await listen(other);
  server = createServer((request, response) => {
    const match = /^\/api\/v4\/projects\/(\d+)\/jobs\/(\d+)\/artifacts\/(.+)$/u.exec(request.url);
    seen.push({ job: match ? Number(match[2]) : null, project: match?.[1], path: match?.[3], token: request.headers["job-token"], url: request.url });
    if (!match) {
      response.writeHead(404).end("{}");
      return;
    }
    const job = Number(match[2]);
    const how = behaviour[job] ?? {};
    if (how.location) {
      response.writeHead(302, { location: how.location.replace("OTHER", `http://127.0.0.1:${otherPort}`) });
      response.end();
      return;
    }
    response.writeHead(how.status ?? 200, { "content-type": "application/json" });
    response.end(how.body ?? JSON.stringify({ blob: match[3], job }));
  });
  const port = await listen(server);
  apiBase = `http://127.0.0.1:${port}/api/v4`;
});
afterEach(async () => {
  await close(server);
  await close(other);
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const writePlan = (entries, path = PLAN) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), JSON.stringify({ scheme: 1, commit: "f".repeat(40), run_all: false, release_pipeline: false, chunks: entries }));
};
function present(...names) {
  mkdirSync(join(root, BLOB), { recursive: true });
  for (const n of names) writeFileSync(join(root, BLOB, `${slugOf(n)}.json`), `{"local":"${n}"}`);
}
// Runs the script as a child process, with the event loop free to serve it.
function run({ args = [PLAN], env = {} } = {}) {
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) if (/^ORBIT_REUSE/u.test(k)) delete clean[k];
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [SCRIPT, ...args], {
      cwd: root,
      env: { ...clean, PATH: `${join(root, "bin")}:${process.env.PATH}`, STUB_LOG: log, CI_JOB_TOKEN: TOKEN, CI_API_V4_URL: apiBase, CI_PROJECT_ID: PROJECT, ...env },
      timeout: 60_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status, stdout, stderr, all: `${stdout}\n${stderr}` });
    });
  });
}
const curlCalls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split("\u001f").slice(1)) : []);
const blobs = () => (existsSync(join(root, BLOB)) ? readdirSync(join(root, BLOB)).sort() : []);
const fetched = () => seen.map((s) => s.job).sort((a, b) => a - b);
const slugFiles = (names) => names.map((n) => `${slugOf(n)}.json`).sort();

describe("chunk-coverage-blobs.sh: the plan decides, every file is fetched (point 18)", () => {
  it("fetches each coverage chunk's file from the job its SKIP row's job_id names, with the job token, and nothing else", async () => {
    writePlan(goodPlan());
    const r = await run({ args: [PLAN] });
    expect(r.status, r.all).toBe(0);
    expect(blobs()).toEqual(slugFiles(COVERED));
    for (const name of COVERED) {
      const hit = seen.find((s) => s.job === JOB[name]);
      expect(hit, name).toBeDefined();
      expect(hit.project).toBe(PROJECT);
      expect(hit.path).toBe(`${BLOB}/${slugOf(name)}.json`);
      expect(hit.token, name).toBe(TOKEN);
      expect(JSON.parse(readFileSync(join(root, BLOB, `${slugOf(name)}.json`), "utf8")).job).toBe(JOB[name]);
    }
    // One request per coverage chunk: the chunk that writes no coverage, and the docker and integration chunks, fetch nothing.
    expect(seen).toHaveLength(COVERED.length);
  });

  it("fetches every file, even for a chunk that ran in this pipeline: the plan's job, not a local file", async () => {
    // fast_coverage's pipeline holds no chunk artefacts (chunks:run is a trigger job), so the folder starts empty.
    writePlan(goodPlan());
    const r = await run();
    expect(r.status, r.all).toBe(0);
    expect(fetched()).toEqual(COVERED.map((n) => JOB[n]).sort((a, b) => a - b));
  });

  it("takes the plan from the argument it is given, wherever that is", async () => {
    writePlan(goodPlan(), "elsewhere/plan-copy.json");
    const r = await run({ args: ["elsewhere/plan-copy.json"] });
    expect(r.status, r.all).toBe(0);
    expect(blobs()).toEqual(slugFiles(COVERED));
  });

  it("reads the coverage chunks from ci/chunks-jobs.yml: a new one is required, and fetched", async () => {
    writeFileSync(join(root, "ci", "chunks-jobs.yml"), jobsYml([...CHUNKS, { name: "test:node:delta", kind: "node", coverage: "true" }]));
    writePlan(goodPlan());
    const missing = await run();
    expect(missing.status).toBe(1);
    expect(missing.all).toContain("test:node:delta");
    writePlan([...goodPlan(), skipEntry("test:node:delta", 505)]);
    const ok = await run();
    expect(ok.status, ok.all).toBe(0);
    expect(blobs()).toContain("test-node-delta.json");
  });

  it("prints every other chunk with its decision and does not fail for them", async () => {
    writePlan(goodPlan());
    const r = await run();
    expect(r.status, r.all).toBe(0);
    const lines = r.all.split("\n");
    expect(lines.some((l) => l.includes("test:node:docker") && l.includes("RUN")), r.all).toBe(true);
    expect(lines.some((l) => l.includes("test:integration:db") && l.includes("OUTSIDE")), r.all).toBe(true);
  });

  for (const decision of ["RUN", "CHECK", "OUTSIDE"]) {
    it(`a docker chunk that is ${decision} is printed and is not a fault`, async () => {
      writePlan(withEntry(goodPlan(), "test:node:docker", { decision, reason: "whatever the plan said" }));
      const r = await run();
      expect(r.status, r.all).toBe(0);
      expect(r.all.split("\n").some((l) => l.includes("test:node:docker") && l.includes(decision))).toBe(true);
    });
  }

  for (const decision of ["RUN", "CHECK", "OUTSIDE"]) {
    it(`fails naming the chunk, the decision and the reason when a coverage chunk is ${decision}`, async () => {
      writePlan(withEntry(goodPlan(), "test:node:beta", { decision, reason: "a reason the plan gave" }));
      const r = await run();
      expect(r.status).toBe(1);
      expect(r.all).toContain("test:node:beta");
      expect(r.all).toContain(decision);
      expect(r.all).toContain("a reason the plan gave");
      expect(blobs()).not.toContain("test-node-beta.json");
    });
  }

  for (const decision of ["RUN", "CHECK", "OUTSIDE"]) {
    it(`a coverage chunk that is ${decision} also says to rerun it in this pipeline's child pipeline and retry fast_coverage`, async () => {
      writePlan(withEntry(goodPlan(), "test:node:beta", { decision, reason: "a reason the plan gave" }));
      const r = await run();
      expect(r.status).toBe(1);
      expect(r.all).toContain("test:node:beta");
      expect(r.all).toMatch(/child pipeline/u);
      expect(r.all).toContain("retry fast_coverage");
    });
  }

  it("holds a chunk that extends .chunk_node but writes no coverage to the same rule", async () => {
    for (const decision of ["RUN", "CHECK", "OUTSIDE"]) {
      writePlan(withEntry(goodPlan(), "test:node:plain", { decision, reason: "no green record" }));
      const r = await run();
      expect(r.status, decision).toBe(1);
      expect(r.all).toContain("test:node:plain");
      expect(r.all).toContain(decision);
    }
    const noJob = goodPlan().map((e) => (e.chunk === "test:node:plain" ? (({ job_id: _gone, ...rest }) => rest)(e) : e));
    writePlan(noJob);
    const plain = await run();
    expect(plain.status).toBe(1);
    expect(plain.all).toContain("test:node:plain");
    writePlan(without(goodPlan(), "test:node:plain"));
    const gone = await run();
    expect(gone.status).toBe(1);
    expect(gone.all).toContain("test:node:plain");
  });

  // #1741: a chunk on the light lane extends .chunk_node_light, which extends .chunk_node; the rule is the same.
  it("holds a chunk that extends .chunk_node_light but writes no coverage to the same rule (#1741)", async () => {
    writeFileSync(join(root, "ci", "chunks-jobs.yml"), jobsYml([...CHUNKS, { name: "test:node:lightplain", kind: "node_light", coverage: "false" }]));
    const base = [...goodPlan(), skipEntry("test:node:lightplain", 606)];
    writePlan(base);
    const ok = await run();
    expect(ok.status, ok.all).toBe(0);
    expect(fetched()).not.toContain(606);
    for (const decision of ["RUN", "CHECK", "OUTSIDE"]) {
      writePlan(withEntry(base, "test:node:lightplain", { decision, reason: "no green record" }));
      const r = await run();
      expect(r.status, decision).toBe(1);
      expect(r.all).toContain("test:node:lightplain");
      expect(r.all).toContain(decision);
    }
    writePlan(base.map((e) => (e.chunk === "test:node:lightplain" ? (({ job_id: _gone, ...rest }) => rest)(e) : e)));
    const noJob = await run();
    expect(noJob.status).toBe(1);
    expect(noJob.all).toContain("test:node:lightplain");
    writePlan(without(base, "test:node:lightplain"));
    const gone = await run();
    expect(gone.status).toBe(1);
    expect(gone.all).toContain("test:node:lightplain");
  });

  it("fetches the file of a green .chunk_node_light chunk that writes coverage (#1741)", async () => {
    writeFileSync(join(root, "ci", "chunks-jobs.yml"), jobsYml([...CHUNKS, { name: "test:node:lightcov", kind: "node_light", coverage: "true" }]));
    writePlan([...goodPlan(), skipEntry("test:node:lightcov", 707)]);
    const r = await run();
    expect(r.status, r.all).toBe(0);
    expect(fetched()).toContain(707);
    expect(blobs()).toContain("test-node-lightcov.json");
  });

  it("does not fetch a file for a node chunk that writes no coverage, and leaves no file for it", async () => {
    writePlan(goodPlan());
    const r = await run();
    expect(r.status, r.all).toBe(0);
    expect(fetched()).not.toContain(JOB["test:node:plain"]);
    expect(blobs()).not.toContain("test-node-plain.json");
  });

  // #2181: the job comes from `job_id` and from nothing else; the reason is text for people. The script no
  // longer reads a job number out of it.
  it("takes the job from job_id, whatever the reason says: a reason that names no job still fetches from job_id", async () => {
    writePlan(withEntry(goodPlan(), "test:node:gamma", { reason: "green" }));
    const r = await run();
    expect(r.status, r.all).toBe(0);
    expect(fetched()).toContain(JOB["test:node:gamma"]);
    expect(blobs()).toContain("test-node-gamma.json");
  });

  it("takes the job from job_id when the reason names another job: the reason is not read", async () => {
    writePlan(withEntry(goodPlan(), "test:node:gamma", { job_id: 4711, reason: green(99) }));
    const r = await run();
    expect(r.status, r.all).toBe(0);
    expect(fetched()).toContain(4711);
    expect(fetched()).not.toContain(99);
    expect(fetched()).not.toContain(JOB["test:node:gamma"]);
    expect(JSON.parse(readFileSync(join(root, BLOB, "test-node-gamma.json"), "utf8")).job).toBe(4711);
  });

  it("fetches from the job_id of a row with no reason at all", async () => {
    const entries = goodPlan().map((e) => (e.chunk === "test:node:gamma" ? { chunk: e.chunk, decision: "SKIP", base: e.base, job_id: e.job_id } : e));
    writePlan(entries);
    const r = await run();
    expect(r.status, r.all).toBe(0);
    expect(fetched()).toContain(JOB["test:node:gamma"]);
  });

  // A SKIP row with no usable job_id is a failure that names the chunk, even with a perfect "green: job N" reason
  // beside it: a smaller merge would measure the floors on part of the suite.
  const MISSING = (() => {
    const row = (name) => goodPlan().find((e) => e.chunk === name);
    const { job_id: _ignored, ...noJobId } = row("test:node:gamma");
    return noJobId;
  })();
  it("fails naming the chunk and job_id when a coverage chunk's SKIP row has no job_id, and keeps no file", async () => {
    writePlan(goodPlan().map((e) => (e.chunk === "test:node:gamma" ? MISSING : e)));
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("test:node:gamma");
    expect(r.stderr).toContain("job_id");
    expect(blobs()).toEqual([]);
  });
  const BAD_JOB_IDS = [
    ["zero", 0],
    ["a negative number", -7],
    ["a fraction", 1.5],
    ["null", null],
    ["text", "abc"],
    ["text that starts with digits", "12abc"],
    ["true", true],
    ["an empty string", ""],
    ["a list", [303]],
    ["an object", { id: 303 }],
  ];
  for (const [label, value] of BAD_JOB_IDS) {
    it(`fails naming the chunk and job_id when a coverage chunk's job_id is ${label}, and fetches nothing for it`, async () => {
      writePlan(withEntry(goodPlan(), "test:node:gamma", { job_id: value }));
      const r = await run();
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("test:node:gamma");
      expect(r.stderr).toContain("job_id");
      expect(blobs()).toEqual([]);
      // nothing was asked of the server for a job that was never named
      expect(fetched()).not.toContain(0);
      expect(fetched()).not.toContain(-7);
    });
  }
  it("names every chunk whose row has no usable job_id, not only the first", async () => {
    let entries = withEntry(goodPlan(), "test:node:alpha", { job_id: 0 });
    entries = entries.map((e) => (e.chunk === "test:node:beta" ? (({ job_id: _gone, ...rest }) => rest)(e) : e));
    writePlan(entries);
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("test:node:alpha");
    expect(r.stderr).toContain("test:node:beta");
  });

  it("fails naming a coverage chunk the plan does not hold", async () => {
    writePlan(without(goodPlan(), "test:node:beta"));
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.all).toContain("test:node:beta");
    expect(blobs()).not.toContain("test-node-beta.json");
  });

  it("names every coverage chunk when the plan holds no chunks at all", async () => {
    writePlan([]);
    const r = await run();
    expect(r.status).toBe(1);
    for (const name of COVERED) expect(r.all).toContain(name);
    expect(seen).toEqual([]);
  });

  it("reports every fault in one run, then exits 1", async () => {
    // alpha: not SKIP; beta: a job_id that is not a number; gamma: gone from the plan;
    // plain: job 404 answers 404; and a stray file in the folder.
    const entries = withEntry(withEntry(without(goodPlan(), "test:node:gamma"), "test:node:alpha", { decision: "RUN", reason: "no green record" }), "test:node:beta", { job_id: "20x" });
    writePlan(entries);
    behaviour[JOB["test:node:plain"]] = { status: 404, body: "{}" };
    present();
    writeFileSync(join(root, BLOB, "stray-file.json"), "{}");
    const r = await run();
    expect(r.status).toBe(1);
    for (const name of ["test:node:alpha", "test:node:beta", "test:node:gamma"]) expect(r.all, name).toContain(name);
    expect(r.all).toContain("stray-file.json");
  });

  it("reports a fetch fault for each chunk it affects, and still fetches the rest", async () => {
    writePlan(goodPlan());
    behaviour[JOB["test:node:alpha"]] = { status: 404, body: "{}" };
    behaviour[JOB["test:node:gamma"]] = { status: 200, body: "<html>sign in</html>" };
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.all).toContain("test:node:alpha");
    expect(r.all).toContain(String(JOB["test:node:alpha"]));
    expect(r.all).toContain("test:node:gamma");
    expect(r.all).toContain(String(JOB["test:node:gamma"]));
    expect(fetched()).toContain(JOB["test:node:beta"]);
  });
});

describe("chunk-coverage-blobs.sh: strays and what a failed fetch leaves", () => {
  it("fails on a file already in the folder for a coverage chunk, even when the plan is right", async () => {
    writePlan(goodPlan());
    present("test:node:beta");
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.all).toContain("test-node-beta.json");
  });

  it("fails on a file already in the folder for every coverage chunk", async () => {
    writePlan(goodPlan());
    present(...COVERED);
    const r = await run();
    expect(r.status).toBe(1);
    for (const name of COVERED) expect(r.all, name).toContain(`${slugOf(name)}.json`);
  });

  it("fails on a file that belongs to no coverage chunk", async () => {
    writePlan(goodPlan());
    present();
    writeFileSync(join(root, BLOB, "test-node-unknown.json"), "{}");
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.all).toContain("test-node-unknown.json");
  });

  it("fails on a second file for one chunk (--merge-reports would double-count)", async () => {
    writePlan(goodPlan());
    present();
    writeFileSync(join(root, BLOB, "test-node-beta-1.json"), "{}");
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.all).toContain("test-node-beta-1.json");
  });

  it("fails on a file that is not JSON in the folder, whatever its name", async () => {
    writePlan(goodPlan());
    present();
    writeFileSync(join(root, BLOB, "notes.txt"), "hello");
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.all).toContain("notes.txt");
  });

  it("a successful run leaves exactly one file per coverage chunk and nothing else", async () => {
    writePlan(goodPlan());
    expect((await run()).status).toBe(0);
    expect(blobs()).toEqual(slugFiles(COVERED));
  });

  it("names the chunk and the job id, and says to play the chunk's manual job in this pipeline's child pipeline and retry fast_coverage, when a file cannot be fetched", async () => {
    writePlan(goodPlan());
    behaviour[JOB["test:node:beta"]] = { status: 404, body: '{"message":"404 Not Found"}' };
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.all).toContain("test:node:beta");
    expect(r.all).toContain(String(JOB["test:node:beta"]));
    expect(r.all).toMatch(/manual job/iu);
    expect(r.all).toMatch(/child pipeline/iu);
    expect(r.all).toMatch(/retry/iu);
    expect(r.all).toContain("fast_coverage");
    // The old remedy is gone with the reuse gate.
    expect(r.all).not.toContain("ORBIT_REUSE");
    expect(r.all).not.toContain("ci: rerun");
  });

  it.each([
    ["404", { status: 404, body: "{}" }],
    ["500", { status: 500, body: "{}" }],
  ])("leaves no file, partial or whole, for a chunk whose fetch is answered %s, and names it and its job", async (_label, how) => {
    writePlan(goodPlan());
    behaviour[JOB["test:node:beta"]] = how;
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.all).toContain("test:node:beta");
    expect(r.all).toContain(String(JOB["test:node:beta"]));
    for (const file of blobs()) {
      expect(file.endsWith(".json"), file).toBe(true);
      expect(file).not.toBe("test-node-beta.json");
      expect(() => JSON.parse(readFileSync(join(root, BLOB, file), "utf8")), file).not.toThrow();
    }
  });

  // A server can answer 200 with a body that is not the coverage file: an empty
  // one, a sign-in page, or a document cut off half way.
  it.each([
    ["an empty body", ""],
    ["an HTML page answered with 200", "<!DOCTYPE html><html><body>Sign in</body></html>"],
    ["a JSON document cut off half way", '{"version":1,"files":[{"name":"a.t'],
  ])("fails naming the chunk and the job, and leaves no file behind, when the body is %s", async (_label, body) => {
    writePlan(goodPlan());
    behaviour[JOB["test:node:beta"]] = { status: 200, body };
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.all).toContain("test:node:beta");
    expect(r.all).toContain(String(JOB["test:node:beta"]));
    expect(blobs()).not.toContain("test-node-beta.json");
    for (const file of blobs()) expect(() => JSON.parse(readFileSync(join(root, BLOB, file), "utf8")), file).not.toThrow();
    expect(blobs().every((f) => f.endsWith(".json"))).toBe(true);
  });

  it("does not follow a redirect: the other host is never asked, and the chunk fails", async () => {
    writePlan(goodPlan());
    behaviour[JOB["test:node:beta"]] = { location: "OTHER/stolen/test-node-beta.json" };
    const r = await run();
    expect(r.status).toBe(1);
    expect(otherHits).toEqual([]);
    expect(r.all).toContain("test:node:beta");
    expect(r.all).toContain(String(JOB["test:node:beta"]));
    expect(blobs()).not.toContain("test-node-beta.json");
    for (const call of curlCalls()) {
      for (const a of call) {
        expect(a).not.toBe("--location");
        expect(a).not.toBe("--location-trusted");
        expect(a).not.toMatch(/^-[A-Za-z]*L/u);
      }
    }
  });
});

describe("chunk-coverage-blobs.sh: the plan argument", () => {
  const nothingFetched = () => expect(seen).toEqual([]);

  it("with no argument, exits 1 and says an argument is missing", async () => {
    writePlan(goodPlan());
    const r = await run({ args: [] });
    expect(r.status).toBe(1);
    expect(r.all).toMatch(/argument|usage/iu);
    nothingFetched();
  });

  it("with a plan that does not exist, exits 1 and names it", async () => {
    const r = await run({ args: ["ci-evidence/no-such-plan.json"] });
    expect(r.status).toBe(1);
    expect(r.all).toContain("ci-evidence/no-such-plan.json");
    nothingFetched();
  });

  it.each([
    ["text", "this is not json"],
    ["an empty file", ""],
    ["a JSON document cut off", '{"chunks":[{"chunk":"test:node:alpha"'],
  ])("with a plan that is %s, exits 1 and says it is not valid JSON", async (_label, text) => {
    writeFileSync(join(root, PLAN), text);
    const r = await run();
    expect(r.status).toBe(1);
    expect(r.all).toContain(PLAN);
    expect(r.all).toMatch(/json/iu);
    nothingFetched();
  });

  it("with a plan that is JSON but holds no chunks, names every coverage chunk as missing", async () => {
    writeFileSync(join(root, PLAN), "{}");
    const r = await run();
    expect(r.status).toBe(1);
    for (const name of COVERED) expect(r.all, name).toContain(name);
    nothingFetched();
  });
});

describe("chunk-coverage-blobs.sh: what it keeps and what it no longer reads", () => {
  it("never puts the job token on curl's command line: it goes in a header file, and the server gets it", async () => {
    writePlan(goodPlan());
    const r = await run();
    expect(r.status, r.all).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) expect(s.token).toBe(TOKEN);
    expect(readFileSync(log, "utf8")).not.toContain(TOKEN);
    expect(r.all).not.toContain(TOKEN);
  });

  it("never sends the reuse lookup's token", async () => {
    writePlan(goodPlan());
    const r = await run({ env: { ORBIT_REUSE_TOKEN: "reuse-token-not-real" } });
    expect(r.status, r.all).toBe(0);
    expect(seen.every((s) => s.token === TOKEN)).toBe(true);
    expect(existsSync(log) ? readFileSync(log, "utf8") : "").not.toContain("reuse-token-not-real");
    expect(r.all).not.toContain("reuse-token-not-real");
  });

  // Guard on behaviour that must stay: the size and time limits of the download.
  it("bounds each download by size and by time", async () => {
    writePlan(goodPlan());
    expect((await run()).status).toBe(0);
    const calls = curlCalls();
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.some((a) => a === "--max-time" || a === "-m" || a.startsWith("--max-time=")), call.join(" ")).toBe(true);
      expect(call.some((a) => a === "--max-filesize" || a.startsWith("--max-filesize=")), call.join(" ")).toBe(true);
    }
  });

  it("prints no line that starts with `skipped: `, on success or on failure", async () => {
    writePlan(goodPlan());
    const ok = await run();
    expect(ok.status, ok.all).toBe(0);
    writePlan(withEntry(goodPlan(), "test:node:beta", { decision: "RUN", reason: "no green record" }));
    const bad = await run();
    expect(bad.status).toBe(1);
    for (const r of [ok, bad]) for (const line of r.all.split("\n")) expect(line.startsWith("skipped: "), line).toBe(false);
  });

  it("ignores ORBIT_REUSE_*: the job id comes from the plan, whatever a verdict says", async () => {
    writePlan(goodPlan());
    const suffix = (name) => name.toUpperCase().replace(/[^A-Z0-9]/gu, "_");
    const env = { ORBIT_REUSE: "on", ORBIT_REUSE_TOKEN: "x" };
    for (const name of COVERED) env[`ORBIT_REUSE_${suffix(name)}`] = "999";
    mkdirSync(join(root, ".orbit-reuse"));
    writeFileSync(join(root, ".orbit-reuse", "reuse.env"), `ORBIT_REUSE_${suffix("test:node:beta")}=888\n`);
    const r = await run({ env });
    expect(r.status, r.all).toBe(0);
    expect(fetched()).toEqual(COVERED.map((n) => JOB[n]).sort((a, b) => a - b));
    expect(fetched()).not.toContain(999);
    expect(fetched()).not.toContain(888);
  });

  it("does not let an ORBIT_REUSE_* verdict stand in for a chunk the plan did not skip", async () => {
    writePlan(withEntry(goodPlan(), "test:node:beta", { decision: "RUN", reason: "no green record" }));
    const r = await run({ env: { ORBIT_REUSE_TEST_NODE_BETA: "777" } });
    expect(r.status).toBe(1);
    expect(r.all).toContain("test:node:beta");
    expect(fetched()).not.toContain(777);
  });

  it("does not stop on a malformed ORBIT_REUSE_* value either", async () => {
    writePlan(goodPlan());
    const r = await run({ env: { ORBIT_REUSE_TEST_NODE_ALPHA: "not-a-job", ORBIT_REUSE_TEST_NODE_BETA: "" } });
    expect(r.status, r.all).toBe(0);
  });
});

describe("chunk-coverage-blobs.sh on the repository's own ci/chunks-jobs.yml", () => {
  // The jobs file as the script reads it: each chunk, its kind, its slug, whether it writes coverage.
  const text = chunkJobsText(CHUNKS_JOBS_PATH);
  const blocks = jobBlocks(text);
  const real = jobNamesOf(text)
    .filter((n) => n.startsWith("test:"))
    .map((name) => {
      const block = blocks.get(name);
      return {
        name,
        kind: /^ {2}extends: \.chunk_(\w+)$/mu.exec(block)?.[1],
        slug: /CHUNK_SLUG: "([^"]+)"/u.exec(block)?.[1],
        coverage: /CHUNK_COVERAGE: "true"/u.test(block),
      };
    });

  const coverage = real.filter((c) => c.coverage);
  const entries = real.map((c, i) => (c.kind === "node" || c.kind === "node_light" ? skipEntry(c.name, 5000 + i) : planEntry(c.name, "RUN", "no green record")));

  // One run of the script in each of these two: both in one test took over 5 s on a busy host.
  it("reads 21 coverage chunks, and fetches one file for each, from the job the plan names", async () => {
    writeFileSync(join(root, "ci", "chunks-jobs.yml"), readFileSync(CHUNKS_JOBS_PATH, "utf8"));
    expect(coverage).toHaveLength(21);
    writePlan(entries);
    const r = await run();
    expect(r.status, r.all).toBe(0);
    expect(blobs()).toEqual(coverage.map((c) => `${c.slug}.json`).sort());
    expect(seen).toHaveLength(21);
  });

  it("fails on a coverage chunk of the real file that is not SKIP, naming it", async () => {
    writeFileSync(join(root, "ci", "chunks-jobs.yml"), readFileSync(CHUNKS_JOBS_PATH, "utf8"));
    const victim = coverage[0];
    writePlan(entries.map((e) => (e.chunk === victim.name ? { ...e, decision: "RUN", reason: "no green record" } : e)));
    const bad = await run();
    expect(bad.status).toBe(1);
    expect(bad.all).toContain(victim.name);
  });
});

// Gate 2, point H: a record that was revoked is a fault for a chunk of any kind.
describe("chunk-coverage-blobs.sh: a revoked record (gate 2, point H)", () => {
  const OTHERS = [
    ["docker", "test:node:docker"],
    ["integration", "test:integration:db"],
  ];

  for (const [kind, name] of OTHERS) {
    it(`a ${kind} chunk that is RUN with the reason exactly "revoked" fails, naming it on standard error, and takes back what it fetched`, async () => {
      writePlan(withEntry(goodPlan(), name, { decision: "RUN", reason: "revoked" }));
      const r = await run();
      expect(r.status, r.all).toBe(1);
      expect(r.stderr).toContain(name);
      expect(r.stderr).toContain("revoked");
      // The coverage chunks were fetched before the fault was reached; none stays.
      expect(seen.length).toBeGreaterThan(0);
      expect(blobs()).toEqual([]);
    });

    for (const reason of ["no green record", "store read failed"]) {
      it(`a ${kind} chunk that is RUN with the reason "${reason}" stays a note and passes`, async () => {
        writePlan(withEntry(goodPlan(), name, { decision: "RUN", reason }));
        const r = await run();
        expect(r.status, r.all).toBe(0);
        expect(r.stdout.split("\n").some((l) => l.includes(name) && l.includes(reason))).toBe(true);
        expect(blobs()).toEqual(slugFiles(COVERED));
      });
    }

    for (const reason of ["revoked later", "not revoked", "Revoked", " revoked", "revoked "]) {
      it(`a ${kind} chunk whose reason is ${JSON.stringify(reason)}, not exactly "revoked", stays a note`, async () => {
        writePlan(withEntry(goodPlan(), name, { decision: "RUN", reason }));
        const r = await run();
        expect(r.status, r.all).toBe(0);
      });
    }
  }

  it("both a docker and an integration chunk revoked are named", async () => {
    writePlan(withEntry(withEntry(goodPlan(), "test:node:docker", { decision: "RUN", reason: "revoked" }), "test:integration:db", { decision: "RUN", reason: "revoked" }));
    const r = await run();
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain("test:node:docker");
    expect(r.stderr).toContain("test:integration:db");
    expect(blobs()).toEqual([]);
  });

  it("a revoked coverage node chunk and a revoked node chunk without coverage are still faults", async () => {
    for (const name of ["test:node:beta", "test:node:plain"]) {
      writePlan(withEntry(goodPlan(), name, { decision: "RUN", reason: "revoked" }));
      const r = await run();
      expect(r.status, name).toBe(1);
      expect(r.stderr, name).toContain(name);
      expect(blobs(), name).toEqual([]);
    }
  });
});
