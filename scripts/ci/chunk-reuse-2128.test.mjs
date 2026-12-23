import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { patternsSelect, readChunks } from "../test-support/chunks-manifest.mjs";
import { inputsVariable, variableSuffix } from "./job-inputs.mjs";
import { evidenceSlug, run as lookup } from "./reuse-lookup.mjs";

/*
 * Chunk jobs take the merge-request reuse gate until step 3 (#2128, gate 2).
 * Written from the specification alone, before the code exists.
 *
 * Until the step-3 plan job decides which chunks run, each job in
 * ci/chunks-jobs.yml stands on an earlier pass exactly as `fast`, `fast_docker`
 * and `integration` did (ADR-0028): same machinery, key = the whole tracked
 * tree, own job name only, merge requests only, and nothing can fail the job.
 *
 * Everything is tested through what already exists: the keys `job-inputs.mjs
 * keys` prints, reuse-lookup's `run` against a fake GitLab, the reuse gate and
 * evidence scripts, and the YAML chunks-jobs.mjs generates.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../..");
const TOKEN = "TEST-REUSE-TOKEN-NOT-REAL";
const KEY = "a".repeat(64);
const OTHER_KEY = "b".repeat(64);
const NOW = Date.parse("2026-12-01T12:00:00Z");
const RECENT = new Date(NOW - 60_000).toISOString();

const chunks = readChunks();
const CHUNK_NAMES = [...chunks.keys()];
const CHUNK = "test:node:scripts";
const OTHER_CHUNK = "test:node:docker";

const scratch = [];
const temp = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/* ---- 1. a fake GitLab, and the lookup run against it ---------------------- */

let server;
let base;
let seen;
// pipelines: [{ id, jobs: [{ id, name, status, finished_at }] }], newest first.
// evidence: { <job id>: { <evidence file slug>: object } }
function start({ pipelines = [], evidence = {} } = {}) {
  seen = [];
  return new Promise((resolve) => {
    server = createServer((request, response) => {
      seen.push(request.url);
      const send = (status, body) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (request.url.startsWith("/api/v4/projects/49/pipelines?")) {
        return send(200, pipelines.map(({ id }) => ({ id, ref: "dev" })));
      }
      const jobs = request.url.match(/^\/api\/v4\/projects\/49\/pipelines\/(\d+)\/jobs\?per_page=100$/u);
      if (jobs) return send(200, pipelines.find((entry) => entry.id === Number(jobs[1]))?.jobs ?? []);
      const file = request.url.match(/^\/api\/v4\/projects\/49\/jobs\/(\d+)\/artifacts\/ci-evidence\/(.+)\.json$/u);
      if (file) {
        const found = evidence[file[1]]?.[file[2]];
        return found ? send(200, found) : send(404, { message: "404 Not Found" });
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
const logged = [];
const log = (line) => logged.push(String(line));
const lines = () => logged.join("\n");
const emitted = () => readFileSync(envFile, "utf8");

/* classify's file: every chunk's finished key, as `job-inputs.mjs keys` prints them. */
function writeKeys(names = CHUNK_NAMES, key = KEY) {
  writeFileSync(envFile, `${names.map((name) => `${inputsVariable(name)}=${key}`).join("\n")}\n`);
}
beforeEach(() => {
  directory = temp("orbit-chunk-reuse-");
  envFile = join(directory, "reuse.env");
  logged.length = 0;
  writeKeys();
});

const environment = (overrides = {}) => ({
  CI_PIPELINE_SOURCE: "merge_request_event",
  CI_PROJECT_ID: "49",
  CI_MERGE_REQUEST_IID: "7",
  CI_PIPELINE_ID: "300",
  ORBIT_REUSE_TOKEN: TOKEN,
  ORBIT_REUSE_API_URL: base,
  ...overrides,
});
const passed = (id, name) => ({ id, name, status: "success", finished_at: RECENT });
const evidenceOf = (name, id, inputs = KEY) => ({ [evidenceSlug(name)]: { job: name, inputs, pipeline: 299, job_id: id, stands_on: null } });
const reuseVariable = (name) => `ORBIT_REUSE_${variableSuffix(name)}`;

describe("a chunk job stands only on its own earlier pass, on the same key", () => {
  it("is reused when an earlier pipeline holds a successful run of that job with the same key", async () => {
    await start({ pipelines: [{ id: 299, jobs: [passed(9001, CHUNK)] }], evidence: { 9001: evidenceOf(CHUNK, 9001) } });

    await lookup({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).toContain(`${reuseVariable(CHUNK)}=9001`);
    expect(emitted()).toContain(`${reuseVariable(CHUNK)}_PIPELINE=299`);
    expect(lines()).toContain(`${CHUNK}: stands on job 9001 from pipeline 299`);
  });

  it("does not reuse the same job name on a different key", async () => {
    await start({ pipelines: [{ id: 299, jobs: [passed(9001, CHUNK)] }], evidence: { 9001: evidenceOf(CHUNK, 9001, OTHER_KEY) } });

    await lookup({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toContain(reuseVariable(CHUNK));
    expect(lines()).toContain(`${CHUNK}: job 9001 in pipeline 299 ran on a different key`);
  });

  it("does not reuse a chunk on the pass of a successful `fast` with the same key", async () => {
    await start({
      pipelines: [{ id: 299, jobs: [passed(9002, "fast"), passed(9003, "fast_docker"), passed(9004, "integration"), passed(9005, OTHER_CHUNK)] }],
      evidence: { 9002: evidenceOf("fast", 9002), 9003: evidenceOf("fast_docker", 9003), 9004: evidenceOf("integration", 9004), 9005: evidenceOf(OTHER_CHUNK, 9005) },
    });

    await lookup({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toContain(`${reuseVariable(CHUNK)}=`);
    // Positive control: the other chunk did pass on this key, so it is reused.
    expect(emitted()).toContain(`${reuseVariable(OTHER_CHUNK)}=9005`);
  });

  it("does not reuse a chunk on another chunk's pass, and each stands on its own run", async () => {
    await start({
      pipelines: [{ id: 299, jobs: [passed(9005, OTHER_CHUNK), passed(9001, CHUNK)] }],
      evidence: { 9005: evidenceOf(OTHER_CHUNK, 9005), 9001: evidenceOf(CHUNK, 9001, OTHER_KEY) },
    });

    await lookup({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).toContain(`${reuseVariable(OTHER_CHUNK)}=9005`);
    expect(emitted()).not.toContain(`${reuseVariable(CHUNK)}=`);
  });
});

describe("every chunk in the manifest is a reuse candidate", () => {
  it("reads the manifest, which holds the chunks this test expects", () => {
    expect(CHUNK_NAMES).toContain(CHUNK);
    expect(CHUNK_NAMES).toContain(OTHER_CHUNK);
    expect(CHUNK_NAMES.length).toBeGreaterThan(20);
  });

  it("stands each chunk on its own earlier run, with no list of names kept by hand", async () => {
    const jobs = CHUNK_NAMES.map((name, index) => passed(9100 + index, name));
    const evidence = Object.fromEntries(CHUNK_NAMES.map((name, index) => [9100 + index, evidenceOf(name, 9100 + index)]));
    await start({ pipelines: [{ id: 299, jobs }], evidence });

    await lookup({ env: environment(), envFile, now: NOW, log });

    CHUNK_NAMES.forEach((name, index) => {
      expect(emitted(), name).toContain(`${reuseVariable(name)}=${9100 + index}`);
    });
  });

  it("gives every chunk a key, from `job-inputs.mjs keys`", () => {
    const { keys } = keyed();
    for (const name of CHUNK_NAMES) expect(keys.get(inputsVariable(name)), name).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("makes a chunk added to the manifest a candidate with no other edit", () => {
    const added = "test:node:zz-added-2128";
    const manifest = `${readFileSync(join(ROOT, "ci/chunks-manifest.yml"), "utf8")}  "${added}":
    tests:
      paths:
        - "scripts/zz-added-2128.test.mjs"
    inputs:
      paths:
        - "scripts/zz-added-2128.test.mjs"
    tools: [node]
    release: true
    always: false
`;
    const { keys } = keyed({ manifest });
    expect(keys.get(inputsVariable(added))).toMatch(/^[0-9a-f]{64}$/u);
    for (const name of CHUNK_NAMES) expect(keys.has(inputsVariable(name)), name).toBe(true);
  });
});

/* ---- 2. the key: the whole tracked tree ----------------------------------- */

const sha = (seed) => seed.repeat(40).slice(0, 40);
const BASE_TREE = [
  [".gitlab-ci.yml", "1"],
  ["package.json", "2"],
  ["README.md", "3"],
  [".opengrep/zz-outside-every-chunk.md", "4"],
  ["web/tests/zz-outside.spec.ts", "5"],
  ["scripts/ci/zz-helper.sh", "6"],
  ["scripts/ci/job-inputs.mjs", "7"],
  ["src/zz-in-no-chunk.ts", "8"],
];

/*
 * `job-inputs.mjs keys` in a throwaway working directory holding copies of the
 * pipeline, the manifest and the jobs file (the CLI reads these relative to
 * where it runs), with the tree given as a listing file, so no commit is made.
 */
function keyed({ tree = BASE_TREE, manifest } = {}) {
  const cwd = temp("orbit-chunk-keys-");
  mkdirSync(join(cwd, "ci"), { recursive: true });
  cpSync(join(ROOT, ".gitlab-ci.yml"), join(cwd, ".gitlab-ci.yml"));
  cpSync(join(ROOT, "ci/chunks-jobs.yml"), join(cwd, "ci/chunks-jobs.yml"));
  writeFileSync(join(cwd, "ci/chunks-manifest.yml"), manifest ?? readFileSync(join(ROOT, "ci/chunks-manifest.yml"), "utf8"));
  const listing = join(cwd, "tree.txt");
  writeFileSync(listing, tree.map(([path, seed]) => `100644 blob ${sha(seed)}\t${path}\0`).join(""));
  const result = spawnSync(process.execPath, [join(HERE, "job-inputs.mjs"), "keys", "--tree", listing], { cwd, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  const keys = new Map(result.stdout.split("\n").filter((line) => line.includes("=")).map((line) => line.split("=")));
  return { keys, output: result.stdout };
}
const changed = (tree, path, seed) => tree.map(([file, was]) => (file === path ? [file, seed] : [file, was]));

describe("a chunk's key is the whole tracked tree", () => {
  // test:node:whole-tree's one input is `**`: every file is inside it.
  const realLists = [...chunks].filter(([, chunk]) => chunk.inputs.join() !== "**");

  const before = () => keyed().keys;

  it("is stable for an identical tree, and differs from chunk to chunk", () => {
    const first = before();
    const second = before();
    for (const name of CHUNK_NAMES) expect(second.get(inputsVariable(name)), name).toBe(first.get(inputsVariable(name)));
    const values = CHUNK_NAMES.map((name) => first.get(inputsVariable(name)));
    expect(new Set(values).size).toBe(CHUNK_NAMES.length);
    expect(values.every(Boolean)).toBe(true);
  });

  it("holds a file outside every chunk's inputs.paths, so the test below proves the whole tree", () => {
    for (const path of [".opengrep/zz-outside-every-chunk.md", ".agents/reviews/zz-new-file.md"]) {
      for (const [name, chunk] of realLists) expect(patternsSelect(chunk.inputs, path), `${name} ${path}`).toBe(false);
    }
  });

  for (const [path, why] of [
    [".opengrep/zz-outside-every-chunk.md", "a file outside every chunk's inputs.paths"],
    ["README.md", "a markdown file at the root"],
    ["web/tests/zz-outside.spec.ts", "a file under a tree a source-only job denies"],
    ["scripts/ci/zz-helper.sh", "a script under scripts/ci, which stays in the checkout axis"],
    [".gitlab-ci.yml", "the pipeline file, which stays in the checkout axis"],
    ["package.json", "a file every chunk reads"],
  ]) {
    it(`changes every chunk's key when ${why} changes (${path})`, () => {
      const was = before();
      const now = keyed({ tree: changed(BASE_TREE, path, "e") }).keys;
      for (const name of CHUNK_NAMES) expect(now.get(inputsVariable(name)), name).not.toBe(was.get(inputsVariable(name)));
    });
  }

  it("changes every chunk's key when a tracked file is added", () => {
    const was = before();
    const now = keyed({ tree: [...BASE_TREE, [".agents/reviews/zz-new-file.md", "f"]] }).keys;
    for (const name of CHUNK_NAMES) expect(now.get(inputsVariable(name)), name).not.toBe(was.get(inputsVariable(name)));
  });
});

/* ---- 3. delivery pipelines consume no reuse ------------------------------- */

describe("a delivery pipeline consumes no reuse for a chunk", () => {
  for (const source of ["push", "schedule", "web"]) {
    it(`asks nothing and stands on nothing on a ${source} pipeline`, async () => {
      await start({ pipelines: [{ id: 299, jobs: [passed(9001, CHUNK)] }], evidence: { 9001: evidenceOf(CHUNK, 9001) } });

      await lookup({ env: environment({ CI_PIPELINE_SOURCE: source }), envFile, now: NOW, log });

      expect(emitted()).not.toContain("ORBIT_REUSE_");
      expect(seen).toEqual([]);
      expect(lines()).toContain("merge-request economy");
    });
  }
});

/* ---- 4. fail safe --------------------------------------------------------- */

describe("any fault means the chunk runs, and nothing throws", () => {
  it("runs a chunk whose key is missing from reuse.env", async () => {
    writeKeys(CHUNK_NAMES.filter((name) => name !== CHUNK));
    await start({ pipelines: [{ id: 299, jobs: [passed(9001, CHUNK)] }], evidence: { 9001: evidenceOf(CHUNK, 9001) } });

    await lookup({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toContain(`${reuseVariable(CHUNK)}=`);
    expect(lines()).toContain(`${CHUNK}: runs`);
  });

  it("runs every chunk when the API cannot be reached", async () => {
    await start();
    const unreachable = `http://127.0.0.1:${server.address().port + 1}/api/v4`;

    await expect(lookup({ env: environment({ ORBIT_REUSE_API_URL: unreachable }), envFile, now: NOW, log })).resolves.toBeDefined();

    expect(emitted()).not.toContain("ORBIT_REUSE_");
    for (const name of CHUNK_NAMES) expect(lines(), name).toContain(`${name}: runs`);
  });

  it("runs every chunk when there is no reuse.env at all", async () => {
    await start({ pipelines: [{ id: 299, jobs: [passed(9001, CHUNK)] }], evidence: { 9001: evidenceOf(CHUNK, 9001) } });
    writeFileSync(envFile, "");

    await lookup({ env: environment(), envFile, now: NOW, log });

    expect(emitted()).not.toContain("ORBIT_REUSE_");
    expect(lines()).toContain(`${CHUNK}: runs`);
  });
});

/* ---- 5. the job-side scripts, for a chunk's name ------------------------- */

describe("the gate and the evidence, for a chunk's own name", () => {
  const SLUG = evidenceSlug(CHUNK);
  function sandbox(reuseLines) {
    const root = temp("orbit-chunk-gate-");
    mkdirSync(join(root, "scripts/ci"), { recursive: true });
    for (const script of ["reuse-gate.sh", "reuse-evidence.sh", "reuse-env.sh"]) cpSync(join(HERE, script), join(root, "scripts/ci", script));
    mkdirSync(join(root, ".orbit-reuse"));
    writeFileSync(join(root, ".orbit-reuse/reuse.env"), `${reuseLines.join("\n")}\n`);
    const call = (script) => spawnSync("bash", [join(root, "scripts/ci", script), CHUNK], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: root, CI_PIPELINE_ID: "300", CI_JOB_ID: "9500", CI_JOB_NAME_SLUG: SLUG },
    });
    return { root, call };
  }

  it("stops the job on its own verdict and records that it stood on that run", () => {
    const { root, call } = sandbox([`${inputsVariable(CHUNK)}=${KEY}`, `${reuseVariable(CHUNK)}=8000`, `${reuseVariable(CHUNK)}_PIPELINE=250`]);
    const result = call("reuse-gate.sh");
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(root, "ci-evidence", `${SLUG}.json`), "utf8"))).toMatchObject({ job: CHUNK, inputs: KEY, stands_on: 8000, stands_on_pipeline: 250 });
  });

  it("runs the job for real, writing no evidence, when there is no verdict", () => {
    const { root, call } = sandbox([`${inputsVariable(CHUNK)}=${KEY}`]);
    const result = call("reuse-gate.sh");
    expect(result.status).toBe(10);
    expect(() => readFileSync(join(root, "ci-evidence", `${SLUG}.json`), "utf8")).toThrow();
  });

  it("does not let another chunk's verdict stop this one", () => {
    const { call } = sandbox([`${inputsVariable(CHUNK)}=${KEY}`, `${reuseVariable(OTHER_CHUNK)}=8000`, `${reuseVariable(OTHER_CHUNK)}_PIPELINE=250`]);
    expect(call("reuse-gate.sh").status).toBe(10);
  });

  it("records the evidence of a job that did the work, under the key it ran on", () => {
    const { root, call } = sandbox([`${inputsVariable(CHUNK)}=${KEY}`]);
    const result = call("reuse-evidence.sh");
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(root, "ci-evidence", `${SLUG}.json`), "utf8"))).toMatchObject({ job: CHUNK, inputs: KEY, stands_on: null });
  });
});

/* ---- 6. the generated jobs: gate before install, evidence last ------------ */

const SCRIPT = join(HERE, "chunks-jobs.mjs");
const VITEST_TEST = 'import { it } from "vitest";\nit("t", () => {});\n';
const NODE_TEST = 'import { test } from "node:test";\ntest("t", () => {});\n';
const GEN_CHUNKS = [
  { name: "test:node:a", tests: ["src/a/**/*.test.ts"], tools: ["node"] },
  { name: "test:node:b", tests: ["scripts/tool.test.mjs"], tools: ["node"] },
  { name: "test:node:dock", tests: ["scripts/dock.test.mjs"], tools: ["node", "docker"] },
  { name: "test:integration:x", tests: ["tests/integration/**/*.test.ts"], tools: ["node"], uses: ["test:node:a"] },
];
const manifestFor = (list) => `version: 1
go_modules: []
test_files:
  - "src/**/*.test.ts"
  - "scripts/**/*.test.mjs"
  - "tests/integration/**/*.test.ts"
chunks:
${list.map((c) => `  "${c.name}":
    tests:
      paths: [${c.tests.map((t) => `"${t}"`).join(", ")}]
    inputs:
      paths: []
${c.uses ? `    uses: [${c.uses.map((u) => `"${u}"`).join(", ")}]\n` : ""}    tools: [${c.tools.join(", ")}]
    release: true
`).join("")}`;

function fixtureRoot() {
  const root = temp("orbit-chunk-jobs-");
  const files = {
    "package.json": '{"name":"fx","private":true}\n',
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "src/a/one.test.ts": VITEST_TEST,
    "scripts/tool.test.mjs": NODE_TEST,
    "scripts/dock.test.mjs": NODE_TEST,
    "tests/integration/db.test.ts": VITEST_TEST,
    "ci/chunks-manifest.yml": manifestFor(GEN_CHUNKS),
    ".gitlab-ci.yml": 'stages: [fast]\nfast_coverage:\n  stage: fast\n  needs:\n    - job: "test:node:a"\n  variables:\n    CHUNK_COVERAGE_BLOBS: "1"\n  script:\n    - echo coverage\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const git = (...args) => spawnSync("/usr/bin/git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  const result = spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: "utf8" });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return root;
}
const generated = () => readFileSync(join(fixtureRoot(), "ci/chunks-jobs.yml"), "utf8");

const indentOf = (line) => line.length - line.trimStart().length;
/* The lines under `header` (a line that ends with the key), deeper than it. */
function bodyOf(allLines, startIndex) {
  const base = indentOf(allLines[startIndex]);
  const body = [];
  for (let index = startIndex + 1; index < allLines.length; index += 1) {
    const line = allLines[index];
    if (line.trim() !== "" && indentOf(line) <= base) break;
    body.push(line);
  }
  return body;
}
/* Every `- *alias` replaced, recursively, by the body the alias names. */
function expand(allLines, body, depth = 0) {
  if (depth > 8) throw new Error("alias loop");
  return body.flatMap((line) => {
    const alias = /^\s*-\s+\*([A-Za-z0-9_]+)\s*$/u.exec(line);
    if (!alias) return [line];
    const at = allLines.findIndex((candidate) => new RegExp(`:\\s+&${alias[1]}(?:\\s|$)`, "u").test(candidate));
    if (at < 0) throw new Error(`no anchor ${alias[1]}`);
    return expand(allLines, bodyOf(allLines, at), depth + 1);
  });
}
/* A job's before_script then script, as the runner executes them, following extends. */
function executed(text, name) {
  const allLines = text.split("\n");
  const section = (jobName, key) => {
    const header = allLines.findIndex((line) => line === `"${jobName}":` || line === `${jobName}:`);
    if (header < 0) return null;
    const own = bodyOf(allLines, header);
    const at = own.findIndex((line) => line.trim() === `${key}:`);
    if (at < 0) return null;
    return expand(allLines, bodyOf(own, at));
  };
  const parent = (jobName) => {
    const header = allLines.findIndex((line) => line === `"${jobName}":` || line === `${jobName}:`);
    return bodyOf(allLines, header).map((line) => /^\s+extends:\s*(\S+)\s*$/u.exec(line)).find(Boolean)?.[1] ?? null;
  };
  const inherited = (key) => {
    for (let at = name; at; at = parent(at)) {
      const found = section(at, key);
      if (found) return found;
    }
    return [];
  };
  return { before: inherited("before_script"), script: section(name, "script") ?? [] };
}
const code = (list) => list.filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));
const firstAt = (list, pattern) => list.findIndex((line) => pattern.test(line));

describe("every generated chunk job has the gate before its install and the evidence last", () => {
  const text = generated();
  const names = GEN_CHUNKS.map((c) => c.name);

  it("generates one job per fixture chunk, node, docker and integration", () => {
    for (const name of names) expect(text).toContain(`"${name}":`);
    expect(text).toContain("extends: .chunk_docker");
    expect(text).toContain("extends: .chunk_integration");
  });

  for (const name of names) {
    describe(name, () => {
      const { before, script } = executed(text, name);
      const everything = code([...before, ...script]);

      it("runs the reuse gate on its own exact name", () => {
        expect(firstAt(everything, /reuse-gate\.sh\s+"\$CI_JOB_NAME"/u), "no gate line").toBeGreaterThanOrEqual(0);
        expect(everything.filter((line) => /reuse-gate\.sh/u.test(line))).toHaveLength(1);
      });

      it("runs the gate after the hotfix skip and the lane gate, and before any install or test work", () => {
        const hotfix = firstAt(everything, /HOTFIX_PROMOTED/u);
        const lane = firstAt(everything, /ORBIT_LANE/u);
        const gate = firstAt(everything, /reuse-gate\.sh/u);
        const work = [/apt-get/u, /corepack/u, /pnpm\s+install/u, /pnpm exec/u, /node --test/u, /docker build/u]
          .map((pattern) => firstAt(everything, pattern))
          .filter((index) => index >= 0);
        expect(hotfix, "hotfix skip").toBeGreaterThanOrEqual(0);
        expect(lane, "lane gate").toBeGreaterThan(hotfix);
        expect(gate, "reuse gate").toBeGreaterThan(lane);
        expect(work.length).toBeGreaterThan(0);
        expect(gate).toBeLessThan(Math.min(...work));
      });

      it("ends the job successfully when the gate says it stands on an earlier run", () => {
        const gate = firstAt(everything, /reuse-gate\.sh/u);
        expect(everything.slice(gate, gate + 3).join("\n")).toMatch(/\bexit 0\b/u);
      });

      it("writes the evidence as the last line of script:, once, and not in after_script", () => {
        expect(script.length).toBeGreaterThan(0);
        expect(code(script).at(-1)).toMatch(/reuse-evidence\.sh\s+"\$CI_JOB_NAME"\s*$/u);
        expect(everything.filter((line) => /reuse-evidence\.sh/u.test(line))).toHaveLength(1);
        const job = text.split("\n");
        const after = bodyOf(job, job.findIndex((line) => line === `"${name}":`)).join("\n");
        expect(after).not.toMatch(/after_script/u);
      });
    });
  }

  it("carries a comment saying the gate and the evidence go when the step-3 plan job decides (#2128)", () => {
    const comments = text.split("\n").filter((line) => line.trim().startsWith("#"));
    for (const target of [/reuse-gate\.sh/u, /reuse-evidence\.sh/u]) {
      const at = text.split("\n").findIndex((line) => target.test(line) && !line.trim().startsWith("#"));
      expect(at, `${target}`).toBeGreaterThanOrEqual(0);
      const near = text.split("\n").slice(Math.max(0, at - 10), at + 1).filter((line) => line.trim().startsWith("#")).join("\n");
      expect(near, `${target}`).toMatch(/removed/iu);
      expect(near, `${target}`).toMatch(/step[ -]?3/iu);
      expect(near, `${target}`).toContain("#2128");
    }
    expect(comments.length).toBeGreaterThan(0);
  });
});

/* ---- 7. step-3 markers in the keying and lookup --------------------------- */

describe("each place the reuse rule is added says it is removed when step 3 decides (#2128)", () => {
  const read = (path) => readFileSync(join(ROOT, path), "utf8");
  const marked = (text) => /removed[^\n]*step[ -]?3|step[ -]?3[^\n]*removed|removed[^\n]*plan job|plan job[^\n]*removed/iu.test(text.replaceAll(/\n\s*(?:\*|\/\/|#)\s*/gu, " "));

  it("in reuse-lookup.mjs, where the candidate rule is", () => {
    const text = read("scripts/ci/reuse-lookup.mjs");
    expect(marked(text)).toBe(true);
    expect(text).toContain("#2128");
  });

  it("in job-inputs.json or job-inputs.mjs, where the chunk entry or rule is", () => {
    const joined = `${JSON.parse(read("scripts/ci/job-inputs.json")).note.join("\n")}\n${read("scripts/ci/job-inputs.mjs")}`;
    expect(marked(joined)).toBe(true);
  });

  it("no longer says in job-inputs.json that the chunk jobs have no entry", () => {
    const note = JSON.parse(read("scripts/ci/job-inputs.json")).note.join(" ");
    expect(note).not.toMatch(/have no entry/iu);
  });

  it("no longer says in the jobs template that the chunk jobs have no reuse gate", () => {
    expect(read("scripts/ci/chunks-jobs.template.yml")).not.toMatch(/No reuse gate/u);
  });
});

/* ---- 8. the generator stays checkable and deterministic ------------------- */

describe("chunks-jobs.mjs, on a fixture tree, still checks clean and writes the same bytes", () => {
  it("--check exits 0 right after generating, and a second generation is byte-identical", () => {
    const root = fixtureRoot();
    const first = readFileSync(join(root, "ci/chunks-jobs.yml"), "utf8");
    const check = spawnSync(process.execPath, [SCRIPT, "--check"], { cwd: root, encoding: "utf8" });
    expect(check.status, check.stdout + check.stderr).toBe(0);
    const again = spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: "utf8" });
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(readFileSync(join(root, "ci/chunks-jobs.yml"), "utf8")).toBe(first);
  });
});
