import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { run, updateRelevant } from "./upgrade-cells-gate.mjs";
import { UPGRADE_MATRIX_PATTERNS } from "./upgrade-versions.mjs";

/*
 * Which upgrade cells may stand on an earlier pass (#2152 part 1). The contract
 * is at the top of upgrade-cell-key.test.mjs, section 2. This replaces the
 * path-diff gate of #1665 and #1767: a cell now skips only on a pass with the
 * same key, checked through GitLab's job API.
 *
 * What the gate reads, all with the read-only ORBIT_REUSE_TOKEN:
 *   packages/generic/upgrade-cell-pass/<key>/<id>.json   the pointer, untrusted
 *   jobs/<job>                                           name, status, commit
 *   pipelines/<pipeline>                                 source and ref
 *   merge_requests/<iid>                                 the target branch
 *   jobs/<job>/artifacts/upgrade-cells/<slot>-<shape>.line   the verdict
 *   jobs/<job>/artifacts/upgrade-cells/<slot>-<shape>.json   key and Docker version
 *
 * A fake fetch stands in for GitLab and a real temporary git repository for
 * the checkout. Every "must run" case first shows the same world skipping, so
 * a gate that never skips cannot pass it.
 */

const TOKEN = "TEST-GATE-TOKEN-NOT-REAL";
const API = "https://gitlab.example.test/api/v4";
const PROJECT = "49";
const DOCKER = "29.6.2";
const JOB = 900;
const PIPELINE = 800;
const EARLIER_MR = 5;
const TWO_HUNDRED_DAYS_MS = 200 * 86_400_000;

// Written out rather than imported, so a wrong list in the code shows here.
const FIVE = ["plain", "mail", "secrets-file", "oidc", "all-keys"];
const matrixCell = (job, slot, shape) => ({ id: `${job}-${slot}-${shape}`, job, slot, shape, name: `${job}: [${slot}, ${shape}]` });
const CELLS = [
  ...["latest-1", "latest-2"].flatMap((slot) => FIVE.map((shape) => matrixCell("upgrade_cell", slot, shape))),
  ...FIVE.map((shape) => matrixCell("upgrade_cell_two_hop", "latest-3", shape)),
  matrixCell("upgrade_cell_rollback", "latest-1", "rollback"),
  matrixCell("upgrade_cell_rollback", "latest-3", "rollback"),
  { id: "upgrade_cell_launcher-latest-1-launcher", job: "upgrade_cell_launcher", slot: "latest-1", shape: "launcher", name: "upgrade_cell_launcher" },
];
const ALWAYS = [
  "upgrade_cell-latest-1-plain",
  "upgrade_cell_rollback-latest-1-rollback",
  "upgrade_cell_two_hop-latest-3-plain",
  "upgrade_cell_launcher-latest-1-launcher",
];
const MAIL = CELLS.find(({ id }) => id === "upgrade_cell-latest-1-mail");

const RELEASES = ["v0.3.12", "v0.3.11", "v0.3.10", "v0.3.9"];
const SLOTS = { "latest-1": "v0.3.12", "latest-2": "v0.3.11", "latest-3": "v0.3.10" };
const slotEnv = { ORBIT_UPGRADE_SLOT_LATEST_1: "v0.3.12", ORBIT_UPGRADE_SLOT_LATEST_2: "v0.3.11", ORBIT_UPGRADE_SLOT_LATEST_3: "v0.3.10" };

let directory;
let repo;
let outFile;
let calls;
let logged;

const lines = () => logged.join("\n");
const written = () => readFileSync(outFile, "utf8");

function git(...args) {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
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
const head = () => git("rev-parse", "HEAD");

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "orbit-upgrade-gate-"));
  repo = join(directory, "repo");
  mkdirSync(repo);
  git("init", "-q", "-b", "work");
  // Oldest first; v1.0.0 is in scripts/retracted-tags.json, so it is no release.
  for (const tag of ["v1.0.0", ...[...RELEASES].reverse()]) {
    commit({ "release.txt": `${tag}\n` }, tag);
    git("-c", "tag.gpgsign=false", "tag", tag);
  }
  commit({ Dockerfile: "FROM base\n", "scripts/backup.sh": "one\n", "launcher/pin.json": "{}\n", "CHANGELOG.md": "one\n" }, "candidate");
  outFile = join(directory, "gate.env");
  calls = [];
  logged = [];
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

// The input lines of a commit, from what git lists. A commit never changes, so each is read once.
const inputLines = new Map();
function inputsOf(sha) {
  if (!inputLines.has(sha)) {
    inputLines.set(sha, git("ls-tree", "-r", sha).split("\n").map((row) => /^(\d+) blob ([0-9a-f]+)\t(.*)$/u.exec(row))
      .filter(([, , , path]) => !/^docs\/|^[^/]*\.md$|^\.github\/|\.test\.tsx?$/u.test(path))
      .map(([, mode, oid, path]) => `input ${mode} ${oid} ${path}`));
  }
  return inputLines.get(sha);
}

// The key by the specification's own lines.
function keyFor({ job, slot, shape }, sha = head()) {
  const commits = git("rev-parse", ...Object.values(SLOTS).map((tag) => `${tag}^{commit}`)).split("\n");
  const text = [
    "upgrade-cell-key 1",
    `cell ${job} ${slot} ${shape}`,
    ...Object.entries(SLOTS).map(([name, tag], index) => `slot ${name} ${tag} ${commits[index]}`),
    `releases ${RELEASES.join(" ")}`,
    ...inputsOf(sha),
    "",
  ].join("\n");
  return createHash("sha256").update(text).digest("hex");
}

const ok = (body) => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  json: async () => (typeof body === "string" ? JSON.parse(body) : body),
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});
const fail = (status) => ({ ok: false, status, headers: { get: () => null }, json: async () => ({ message: `${status}` }), text: async () => `${status}` });

const jobUrl = (job) => `https://gitlab.example.test/ai/orbit/-/jobs/${job}`;

/*
 * GitLab with one recorded pass per cell, all in one earlier merge-request
 * pipeline: `api` maps an API path (after projects/49/) to its answer, so a
 * case changes exactly one answer. Job ids are JOB + the cell's index.
 */
function passes({ cells = CELLS, sha = head(), target = "dev" } = {}) {
  const api = new Map();
  const pipeline = { id: PIPELINE, sha, ref: `refs/merge-requests/${EARLIER_MR}/head`, source: "merge_request_event", status: "success" };
  api.set(`pipelines/${PIPELINE}`, pipeline);
  api.set(`merge_requests/${EARLIER_MR}`, { iid: EARLIER_MR, target_branch: target });
  for (const cell of cells) {
    const job = JOB + CELLS.indexOf(cell);
    const key = keyFor(cell, sha);
    const line = `upgrade-cell PASS version=${SLOTS[cell.slot]} shape=${cell.shape} seconds=171`;
    const proof = { key, job, pipeline: PIPELINE, commit: sha, line, time: "2026-06-06T10:00:00Z", docker: DOCKER };
    api.set(`packages/generic/upgrade-cell-pass/${key}/${cell.id}.json`, proof);
    api.set(`jobs/${job}`, {
      id: job, name: cell.name, status: "success", ref: pipeline.ref, commit: { id: sha }, pipeline: { ...pipeline },
      created_at: "2026-06-06T09:50:00Z", finished_at: "2026-06-06T10:00:00Z", web_url: jobUrl(job),
    });
    api.set(`jobs/${job}/artifacts/upgrade-cells/${cell.slot}-${cell.shape}.line`, `${line}\n`);
    api.set(`jobs/${job}/artifacts/upgrade-cells/${cell.slot}-${cell.shape}.json`, { ...proof });
  }
  return api;
}

const jobOf = (cell) => JOB + CELLS.indexOf(cell);
const pointerPath = (cell = MAIL, sha = head()) => `packages/generic/upgrade-cell-pass/${keyFor(cell, sha)}/${cell.id}.json`;
const jobPath = (cell = MAIL) => `jobs/${jobOf(cell)}`;
const filePath = (ext, cell = MAIL) => `${jobPath(cell)}/artifacts/upgrade-cells/${cell.slot}-${cell.shape}.${ext}`;

function fetchFrom(api) {
  return async (url, options = {}) => {
    calls.push({ url: String(url), headers: options.headers ?? {} });
    const path = decodeURIComponent(new URL(String(url)).pathname).replace(/^\/api\/v4\/projects\/49\//u, "");
    const answer = api.get(path);
    if (answer === undefined) return fail(404);
    if (typeof answer === "number") return fail(answer);
    if (answer instanceof Error) throw answer;
    return ok(answer);
  };
}

const TO_DEV = { CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "dev", CI_MERGE_REQUEST_IID: "7" };
const TO_PREVIEW = { ...TO_DEV, CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "preview" };
const HOTFIX_PUSH = {
  CI_PIPELINE_SOURCE: "push", CI_COMMIT_BRANCH: "hotfix/1.2", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: undefined, CI_MERGE_REQUEST_IID: undefined,
};

// Run the gate and read back what it decided for each cell.
async function gate(api, { env = {}, fetchImpl = fetchFrom(api), cwd = repo } = {}) {
  calls = [];
  logged = [];
  rmSync(outFile, { force: true });
  await run({
    env: { ...TO_DEV, CI_PROJECT_ID: PROJECT, CI_API_V4_URL: API, CI_PIPELINE_ID: "1000", CI_COMMIT_SHA: head(), ORBIT_REUSE_TOKEN: TOKEN, ...slotEnv, ...env },
    argv: [outFile],
    fetchImpl,
    cwd,
    log: (line) => logged.push(String(line)),
  });
  const verdicts = new Map();
  for (const line of written().split("\n").filter(Boolean)) {
    const match = /^([A-Za-z0-9_-]+)=(run|skip) (\S.*)$/u.exec(line);
    if (match) {
      expect(verdicts.has(match[1]), `two verdicts for ${match[1]}`).toBe(false);
      verdicts.set(match[1], { verdict: match[2], rest: match[3].split(" ") });
    }
  }
  expect([...verdicts.keys()].sort(), "one verdict per cell").toEqual(CELLS.map(({ id }) => id).sort());
  return verdicts;
}

const skipped = (verdicts) => [...verdicts].filter(([, { verdict }]) => verdict === "skip").map(([id]) => id).sort();
const ids = (cells = CELLS) => cells.map(({ id }) => id).sort();

// The mail cell skips on these answers, then runs once `change` is made to them.
async function runsAfter(change, options = {}) {
  const api = passes({ cells: [MAIL] });
  expect(skipped(await gate(api)), "the unchanged world must skip").toEqual([MAIL.id]);
  change(api);
  const verdicts = await gate(api, options);
  expect(skipped(verdicts)).toEqual([]);
  return verdicts;
}
const edit = (path, change) => (api) => {
  const at = typeof path === "function" ? path() : path;
  const value = structuredClone(api.get(at));
  change(value);
  api.set(at, value);
};

describe("a pass with the same key", () => {
  it("is stood on: the line carries the key, job, pipeline, commit, URL and Docker version", async () => {
    const verdicts = await gate(passes({ cells: [MAIL] }));

    expect(verdicts.get(MAIL.id)).toEqual({
      verdict: "skip",
      rest: [keyFor(MAIL), String(jobOf(MAIL)), String(PIPELINE), head(), jobUrl(jobOf(MAIL)), DOCKER],
    });
  });

  it("covers only its own cell: the other seventeen run", async () => {
    expect(skipped(await gate(passes({ cells: [MAIL] })))).toEqual([MAIL.id]);
  });

  it("lets every cell skip on a merge request into dev", async () => {
    expect(skipped(await gate(passes()))).toEqual(ids());
  });

  it("has no age limit: a pass 200 days old with everything matching still skips (123c)", async () => {
    const api = passes({ cells: [MAIL] });
    const old = new Date(Date.now() - TWO_HUNDRED_DAYS_MS).toISOString();
    edit(jobPath(), (job) => Object.assign(job, { created_at: old, finished_at: old }))(api);
    edit(pointerPath, (record) => { record.time = old; })(api);
    edit(filePath("json"), (record) => { record.time = old; })(api);

    expect(skipped(await gate(api))).toEqual([MAIL.id]);
  });

  it("is found from a later commit that changed only denied paths", async () => {
    const api = passes({ cells: [MAIL] });
    const passed = head();
    commit({ "CHANGELOG.md": "two\n", "docs/releases/v0.0.0.md": "notes\n", "src/a.test.ts": "x\n" });

    expect((await gate(api)).get(MAIL.id).rest[3]).toBe(passed);
  });

  it("is found when its commit is not in the checkout but can be fetched", async () => {
    const passed = commit({ "docs/a.md": "on a branch since deleted\n" });
    const api = passes({ cells: [MAIL], sha: passed });
    const origin = join(directory, "origin.git");
    git("clone", "-q", "--bare", repo, origin);
    execFileSync("git", ["-C", origin, "config", "uploadpack.allowAnySHA1InWant", "true"]);
    git("remote", "add", "origin", origin);
    git("reset", "-q", "--hard", "HEAD~1");
    git("reflog", "expire", "--expire=now", "--all");
    git("gc", "-q", "--prune=now");
    expect(() => git("cat-file", "-e", passed), "the commit must be gone from the checkout").toThrow();

    expect(skipped(await gate(api))).toEqual([MAIL.id]);
  });
});

describe("the key it writes", () => {
  it("is written for a cell that runs, so its pass can be recorded", async () => {
    const verdicts = await gate(new Map());
    for (const cell of CELLS) expect(verdicts.get(cell.id), cell.id).toEqual({ verdict: "run", rest: [keyFor(cell)] });
  });

  it.each([
    ["Dockerfile", "FROM other\n"],
    ["scripts/backup.sh", "two\n"],
    ["launcher/pin.json", '{"tag":"x"}\n'],
    ["a/new/file", "x\n"],
  ])("reruns after a change to %s", async (path, content) => {
    const api = passes();
    expect(skipped(await gate(api))).toEqual(ids());
    commit({ [path]: content });

    expect(skipped(await gate(api))).toEqual([]);
  });

  it("reruns every cell when a slot's tag is moved to another commit", async () => {
    const api = passes();
    expect(skipped(await gate(api))).toEqual(ids());
    git("tag", "-f", "v0.3.11", "v0.3.9^{commit}");

    expect(skipped(await gate(api))).toEqual([]);
  });

  it("reruns every cell on a new stable release", async () => {
    const api = passes();
    expect(skipped(await gate(api))).toEqual(ids());
    git("tag", "v0.3.13");
    const env = { ORBIT_UPGRADE_SLOT_LATEST_1: "v0.3.13", ORBIT_UPGRADE_SLOT_LATEST_2: "v0.3.12", ORBIT_UPGRADE_SLOT_LATEST_3: "v0.3.11" };

    expect(skipped(await gate(api, { env }))).toEqual([]);
  });

  it("reruns every cell when only the release list differs, with the same three slots", async () => {
    const api = passes();
    expect(skipped(await gate(api))).toEqual(ids());
    git("tag", "-d", "v0.3.9");

    expect(skipped(await gate(api))).toEqual([]);
  });
});

describe("anything that does not check out runs the cell", () => {
  it("runs with no record", () => runsAfter((api) => api.delete(pointerPath())));
  it("runs when the record is not JSON", () => runsAfter((api) => api.set(pointerPath(), "not json {")));
  it.each([["null", null], ["a list", []], ["an empty object", {}]])("runs when the record is %s", (_name, value) => runsAfter((api) => api.set(pointerPath(), JSON.stringify(value))));
  it.each([["text", "900; rm"], ["a path", "../900"], ["negative", -1], ["missing", undefined]])("runs when the record's job id is %s", (_name, value) => runsAfter(edit(pointerPath, (record) => { record.job = value; })));

  it("runs when the job does not exist in this project", () => runsAfter((api) => api.delete(jobPath())));
  it.each(["failed", "canceled", "running", "skipped"])("runs when the job is %s", (status) => runsAfter(edit(jobPath(), (job) => { job.status = status; })));
  it.each(["upgrade_cell: [latest-1, plain]", "upgrade_cell", "upgrade_cell: [latest-1, mail] ", "fast_checks"])("runs when the job is named %j", (name) => runsAfter(edit(jobPath(), (job) => { job.name = name; })));

  it.each(["push", "web", "schedule", "api", "trigger", "parent_pipeline"])("runs when the pass came from a %s pipeline, where a caller may set variables", (source) =>
    runsAfter((api) => {
      edit(`pipelines/${PIPELINE}`, (pipeline) => { pipeline.source = source; })(api);
      edit(jobPath(), (job) => { job.pipeline.source = source; })(api);
    }));

  it("runs when the proof line has gone", () => runsAfter((api) => api.delete(filePath("line"))));
  it("runs when the proof file has gone", () => runsAfter((api) => api.delete(filePath("json"))));
  it.each([
    ["FAIL", 'upgrade-cell FAIL version=v0.3.12 shape=mail step=seed assertion=x detail="upgrade-cell PASS version=v0.3.12 shape=mail"'],
    ["SKIP, so a skip never stands on a skip", 'upgrade-cell SKIP version=v0.3.12 shape=mail reason="x"'],
    ["PASS for another version", "upgrade-cell PASS version=v0.3.11 shape=mail seconds=1"],
    ["PASS for a version that only starts the same", "upgrade-cell PASS version=v0.3.123 shape=mail seconds=1"],
    ["PASS for another shape", "upgrade-cell PASS version=v0.3.12 shape=mailbox seconds=1"],
    ["empty", ""],
  ])("runs when the proof line is %s", (_name, line) => runsAfter((api) => api.set(filePath("line"), `${line}\n`)));

  it.each([["missing", undefined], ["empty", ""], ["null", null], ["not a version", "unknown version"], ["two lines", "29.6.2\nupgrade_cell-latest-1-oidc=skip"]])(
    "runs when the proof's Docker version is %s",
    async (_name, value) => {
      await runsAfter(edit(filePath("json"), (proof) => { proof.docker = value; }));
    },
  );

  it.each([401, 403, 404, 500])("runs when the API answers %i", (status) => runsAfter((api) => { for (const path of api.keys()) api.set(path, status); }));
  it("runs when a request throws", () => runsAfter((api) => { for (const path of api.keys()) api.set(path, new Error("socket hang up")); }));

  it("runs when the job's commit cannot be found or fetched", () => runsAfter(edit(jobPath(), (job) => { job.commit.id = "f".repeat(40); })));
  it.each(["--upload-pack=x", "HEAD", ""])("runs when the job's commit is %j, not a commit id", (id) => runsAfter(edit(jobPath(), (job) => { job.commit.id = id; })));

  it("runs, with no key, when there are no tags", async () => {
    const api = passes({ cells: [MAIL] });
    expect(skipped(await gate(api))).toEqual([MAIL.id]);
    for (const tag of git("tag").split("\n")) git("tag", "-d", tag);
    const env = { ORBIT_UPGRADE_SLOT_LATEST_1: "", ORBIT_UPGRADE_SLOT_LATEST_2: "", ORBIT_UPGRADE_SLOT_LATEST_3: "" };

    for (const [id, value] of await gate(api, { env })) expect(value, id).toEqual({ verdict: "run", rest: ["-"] });
  });

  it("runs, with no key, when the checkout is not a git repository", async () => {
    const bare = join(directory, "not-a-repository");
    mkdirSync(bare);
    for (const [id, value] of await gate(passes(), { cwd: bare })) expect(value, id).toEqual({ verdict: "run", rest: ["-"] });
  });
});

/*
 * Any job of any pipeline may write a record. A wrong one may cost a run; it
 * may never cause a skip that the job API and the job's own files do not bear out.
 */
describe("a forged record", () => {
  it("runs when it names a real pass of a commit with other inputs", async () => {
    const other = head();
    commit({ "scripts/backup.sh": "broken\n" });
    const api = passes({ cells: [MAIL], sha: other });
    // The old pass, filed under the new commit's key, in both places.
    api.set(pointerPath(), { ...api.get(pointerPath(MAIL, other)), key: keyFor(MAIL), commit: head() });
    api.set(filePath("json"), { ...api.get(filePath("json")), key: keyFor(MAIL), commit: head() });

    expect(skipped(await gate(api))).toEqual([]);
  });

  it("runs when it names a real pass from before a slot's tag was moved", async () => {
    // Recomputing from the job's commit cannot see this: the current tags give
    // the current key. Only the key the job itself kept shows what it ran on.
    const api = passes({ cells: [MAIL] });
    const before = api.get(pointerPath());
    git("tag", "-f", "v0.3.11", "v0.3.9^{commit}");
    api.set(pointerPath(), { ...before, key: keyFor(MAIL) });

    expect(skipped(await gate(api))).toEqual([]);
  });

  it("runs when it names another cell's pass", () =>
    runsAfter((api) => {
      for (const [path, answer] of passes({ cells: [CELLS[0]] })) if (path.startsWith("jobs/")) api.set(path, answer);
      edit(pointerPath, (record) => { record.job = jobOf(CELLS[0]); })(api);
    }));

  it("cannot supply the pipeline, commit or Docker version: those come from the job", async () => {
    const api = passes({ cells: [MAIL] });
    edit(pointerPath, (record) => Object.assign(record, { pipeline: 666, commit: "e".repeat(40), docker: "6.6.6", line: "forged" }))(api);

    const { verdict, rest } = (await gate(api)).get(MAIL.id);
    if (verdict === "skip") expect(rest).toEqual([keyFor(MAIL), String(jobOf(MAIL)), String(PIPELINE), head(), jobUrl(jobOf(MAIL)), DOCKER]);
    // As whole words: a key is a hash, new on each run, and may hold 666 by chance.
    expect(written()).not.toMatch(/\b(?:666|6\.6\.6|e{40}|forged)\b/u);
  });
});

describe("the four that always run on the promotion", () => {
  it("run on a merge request into preview when the pass is from a merge request into dev; the other fourteen skip", async () => {
    const verdicts = await gate(passes({ target: "dev" }), { env: TO_PREVIEW });

    expect(skipped(verdicts)).toEqual(ids().filter((id) => !ALWAYS.includes(id)));
  });

  it("skip on a pass from a merge request into preview (60a)", async () => {
    expect(skipped(await gate(passes({ target: "preview" }), { env: TO_PREVIEW }))).toEqual(ids());
  });

  it("run when the pass's merge request cannot be read", async () => {
    const api = passes({ target: "preview" });
    api.delete(`merge_requests/${EARLIER_MR}`);

    const verdicts = await gate(api, { env: TO_PREVIEW });
    for (const id of ALWAYS) expect(verdicts.get(id).verdict, id).toBe("run");
  });
});

describe("the pipelines and switches that never skip", () => {
  const packageCalls = () => calls.filter(({ url }) => url.includes("upgrade-cell-pass"));

  it.each([
    ["a push to hotfix/*", HOTFIX_PUSH],
    ["no token", { ORBIT_REUSE_TOKEN: undefined }],
    ["an empty token", { ORBIT_REUSE_TOKEN: "" }],
    ["the label ci: rerun", { CI_MERGE_REQUEST_LABELS: "bug,ci: rerun" }],
    ["ORBIT_REUSE=off", { ORBIT_REUSE: "off" }],
  ])("%s: every cell runs and no record is asked for", async (_name, env) => {
    const api = passes({ target: "preview" });
    expect(skipped(await gate(api))).toEqual(ids());
    expect(packageCalls().length).toBeGreaterThan(0);

    expect(skipped(await gate(api, { env }))).toEqual([]);
    expect(packageCalls()).toEqual([]);
  });

  it("another label turns nothing off", async () => {
    expect(skipped(await gate(passes(), { env: { CI_MERGE_REQUEST_LABELS: "ci: acceptance" } }))).toEqual(ids());
  });
});

describe("what it prints", () => {
  it("is one line per cell, with run or skip and the reason", async () => {
    await gate(passes({ cells: [MAIL] }));

    for (const cell of CELLS) {
      const own = logged.flatMap((text) => text.split("\n")).filter((text) => text.includes(cell.name));
      expect(own, cell.name).toHaveLength(1);
      const [, verdict, reason] = /\b(run|skip)\b(.*)$/u.exec(own[0].replace(cell.name, "")) ?? [];
      expect(verdict, own[0]).toBe(cell === MAIL ? "skip" : "run");
      expect(reason, own[0]).toMatch(/[a-z0-9]{3}/iu);
      if (cell === MAIL) expect(own[0]).toContain(String(jobOf(MAIL)));
    }
  });

  it("makes the directory of the file it writes", async () => {
    outFile = join(directory, ".orbit-upgrade", "gate.env");
    expect(skipped(await gate(passes()))).toEqual(ids());
  });
});

describe("the token", () => {
  it("is sent as PRIVATE-TOKEN on every request, only to the configured API", async () => {
    await gate(passes());
    expect(calls.length).toBeGreaterThan(0);
    for (const { url, headers } of calls) {
      expect(url.startsWith(`${API}/projects/${PROJECT}/`), url).toBe(true);
      expect(headers["PRIVATE-TOKEN"]).toBe(TOKEN);
    }
  });

  it("appears in no URL, logged line or written file, even when an error quotes it", async () => {
    await gate(passes());
    const quiet = () => {
      expect(lines()).not.toContain(TOKEN);
      expect(written()).not.toContain(TOKEN);
      expect(calls.map(({ url }) => url).join("\n")).not.toContain(TOKEN);
    };
    quiet();
    await gate(new Map(), { fetchImpl: async () => { throw new Error(`refused for ${TOKEN}`); } });
    quiet();
  });

  it("masks CI_JOB_TOKEN when git quotes it in a failed fetch", async () => {
    const jobToken = "TEST-JOB-TOKEN-NOT-REAL";
    git("remote", "add", "origin", join(directory, `missing-${jobToken}`));
    const api = passes({ cells: [MAIL] });
    edit(jobPath(), (job) => { job.commit.id = "f".repeat(40); })(api);

    expect(skipped(await gate(api, { env: { CI_JOB_TOKEN: jobToken } }))).toEqual([]);
    expect(lines()).not.toContain(jobToken);
  });
});

/*
 * The path list is no longer proof of anything. It stays as the trigger that
 * starts the cells on a merge request into dev (126a), and gitlab-ci-lanes
 * holds .upgrade_cell_paths to it through updateRelevant.
 *
 * D-F4 (#1722): it must cover every path upgrade-versions.mjs lists.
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
});
