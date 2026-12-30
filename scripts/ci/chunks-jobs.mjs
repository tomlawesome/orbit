#!/usr/bin/env node
// Writes ci/chunks-jobs.yml, one named job per chunk in ci/chunks-manifest.yml
// (ai/orbit#2128; agent-infra scripts/chunks/ADOPTING.md step 4): the
// configuration of the child pipeline `chunks:run` starts. Each job runs exactly its chunk's `tests`, named file by file:
//
//  - a file that imports node:test runs under `node --test` (vitest.config.ts
//    excludes them; scripts/test-backend.sh ran them the same way);
//  - every other file runs under Vitest, the integration project for an
//    integration chunk, with an explicit file list. Vitest reads a file
//    argument as a substring filter and drops a file its config excludes
//    without a word, so each job first lists what Vitest would collect and
//    fails unless it is exactly the list.
//
// The manifest's patterns are expanded over the tracked files here, so a new
// test file that a chunk's pattern claims changes this output: `--check`, run
// by `chunks_inputs_check` in every pipeline, then fails until the jobs file is
// written again. `--check` also fails when .gitlab-ci.yml and the jobs file
// include the chunks template at different commits, and refuses a file Vitest
// itself collects (`vitest list --filesOnly --json`, every project but
// `benchmarks`, which CI never runs, #2039) that no chunk's `tests` claims: it
// would run nowhere. If Vitest cannot give the list, `--check` exits 2.
//
// Both modes refuse a chunk job that uses a variable the jobs file does not
// set: in the child pipeline it gets none of the parent's global `variables`.
// They also hold fast_coverage's CHUNK_COVERAGE_BLOBS to the number of chunks
// that write a coverage blob, and refuse such a chunk that is `always: true`
// or `release: false`, or that an `always` chunk uses: the plan
// `fast_coverage` makes could then never call it green (ADR-0052).
//
// Usage: node scripts/ci/chunks-jobs.mjs [--check]
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { readJobs, scriptsNamed, unsetVariables } from "./chunk-job-text.mjs";

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) {
  console.error("usage: node scripts/ci/chunks-jobs.mjs [--check]");
  process.exit(2);
}
const check = args[0] === "--check";

const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const MANIFEST = "ci/chunks-manifest.yml";
const JOBS = "ci/chunks-jobs.yml";
const PIPELINE = ".gitlab-ci.yml";
const read = (f) => readFileSync(resolve(repo, f), "utf8");
const tracked = execFileSync("git", ["-C", repo, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);

// --- SPEC 4.1 patterns ---------------------------------------------------------
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
function patternRegExp(p) {
  if (p.endsWith("/")) return new RegExp(`^${esc(p)}.+$`);
  const segs = p.split("/");
  let out = "";
  segs.forEach((s, i) => {
    const last = i === segs.length - 1;
    if (s === "**") {
      out += last ? ".*" : "(?:[^/]+/)*";
      return;
    }
    out += [...s].map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : esc(c))).join("");
    if (!last) out += "/";
  });
  return new RegExp(`^${out}$`);
}
const matching = (patterns, files) => {
  const res = patterns.map(patternRegExp);
  return files.filter((f) => res.some((r) => r.test(f)));
};

// --- the manifest: test_files, and each chunk's tests.paths and settings ---------
// The subset of YAML scripts/ci/chunks-inputs.mjs writes and reads.
const scalar = (x) => {
  x = x.trim();
  return x.startsWith('"') ? JSON.parse(x) : x.replace(/^'(.*)'$/, "$1");
};
const flow = (x) => {
  const m = /^\[(.*)\]\s*(#.*)?$/.exec(x.trim());
  if (!m) return null;
  return m[1].trim() === "" ? [] : m[1].split(",").map(scalar);
};
function parseManifest(text) {
  const testFiles = [];
  const chunks = [];
  let section = null;
  let chunk = null;
  let sub = null;
  let inPaths = false;
  for (const line of text.split("\n")) {
    let m;
    if (/^[A-Za-z_]+:/.test(line)) {
      section = line.split(":")[0];
      continue;
    }
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (section === "test_files") {
      if ((m = /^ {2}- (.*?)\s*$/.exec(line))) testFiles.push(scalar(m[1]));
    } else if (section === "chunks") {
      if ((m = /^ {2}("(?:[^"\\]|\\.)*"|[^\s#"][^:]*):\s*$/.exec(line))) {
        chunk = { name: scalar(m[1]), tests: [], tools: [], uses: [], always: false, release: true };
        chunks.push(chunk);
        sub = null;
      } else if ((m = /^ {4}([a-z_]+):(.*)$/.exec(line))) {
        sub = m[1];
        inPaths = false;
        if (sub === "tools") chunk.tools = flow(m[2]) ?? [];
        if (sub === "uses") chunk.uses = flow(m[2]) ?? [];
        if (sub === "max_record_age_days") chunk.maxAge = m[2].replace(/\s+#.*$/, "").trim();
        if (sub === "always" || sub === "release") chunk[sub] = /^\s*true\s*(#.*)?$/.test(m[2]);
      } else if ((m = /^ {6}([a-z_]+):(.*)$/.exec(line))) {
        inPaths = sub === "tests" && m[1] === "paths";
        if (inPaths) chunk.tests.push(...(flow(m[2]) ?? []));
      } else if (inPaths && (m = /^ {8}- (.*?)\s*$/.exec(line))) {
        chunk.tests.push(scalar(m[1]));
      }
    }
  }
  return { testFiles, chunks };
}

const { testFiles, chunks } = parseManifest(read(MANIFEST));
const allTests = matching(testFiles, tracked);
const problems = [];

// The node chunks that run on the `light` lane, so the two `big` slots are not
// the only ones the node chunks queue for (#1741). Each was measured under the
// lane's limits first; a chunk not named here runs on `big`. One killed for
// memory on `light` comes off this list.
const LIGHT_NODE_CHUNKS = new Set(
  [
    "ci",
    "install-setup",
    "install-undo",
    "install-update-forward",
    "install-update-prepare",
    "lib-cli",
    "repair-main",
    "repair-owner",
    "repair-retire",
    "repair-steps",
    "repair-update",
    "whole-tree",
  ].map((name) => `test:node:${name}`),
);

const slug = (name) => name.replace(/[^a-z0-9]+/g, "-");
// An import statement at the start of a line, not the text inside a string.
const usesNodeTest = (f) => /^\s*import\b[^;]*?\bfrom\s+["']node:test["']/m.test(read(f));
const servesWebBuild = (f) => read(f).includes("web/build/index.js");
const runsCosign = (f) => read(f).includes("process.env.ORBIT_COSIGN");

const plans = chunks.map((c) => {
  const files = matching(c.tests, allTests).sort();
  // A build chunk (empty tests, tools: docker; #2128) has no job shape here yet.
  if (c.tests.length === 0) problems.push(`${c.name}: a chunk with no tests (a build chunk) is not generated yet`);
  else if (files.length === 0) problems.push(`${c.name}: its tests.paths match no test file`);
  for (const u of c.uses) if (!chunks.some((o) => o.name === u)) problems.push(`${c.name}: uses ${u}, which is not a chunk`);
  for (const f of files) if (/\s|'|"/.test(f)) problems.push(`${c.name}: ${f}: a test path with a blank or a quote cannot be passed on`);
  const kind = c.name.startsWith("test:integration:") ? "integration" : c.tools.includes("docker") ? "docker" : "node";
  const nodeTest = files.filter(usesNodeTest);
  const vitest = files.filter((f) => !nodeTest.includes(f));
  if (kind === "integration" && nodeTest.length) problems.push(`${c.name}: node:test files in an integration chunk: ${nodeTest.join(" ")}`);
  return {
    name: c.name,
    kind,
    uses: c.uses,
    always: c.always,
    release: c.release,
    maxAge: c.maxAge,
    files,
    nodeTest,
    vitest,
    coverage: kind === "node" && vitest.length > 0,
    cosign: kind === "node" && files.some(runsCosign),
    webBuild: kind === "integration" && vitest.some(servesWebBuild),
    greenmail: files.includes("scripts/greenmail-roots.test.mjs"),
  };
});

// Every test file is run by exactly one job (G5 says so of the manifest; this
// says so of what the jobs actually pass on).
const owner = new Map();
for (const p of plans) for (const f of p.files) owner.set(f, [...(owner.get(f) ?? []), p.name]);
for (const f of allTests) {
  const o = owner.get(f) ?? [];
  if (o.length !== 1) problems.push(`${f}: run by ${o.length ? o.join(", ") : "no chunk job"}, not exactly one`);
}

// --- rule 11: files Vitest collects that no chunk claims ------------------------
// Vitest's own list, per project, with no network. A list that cannot be read is
// an error (exit 2), never an empty list.
function vitestCollected() {
  if (!tracked.includes("vitest.config.ts")) return [];
  const bin = resolve(repo, "node_modules/vitest/vitest.mjs");
  if (!existsSync(bin)) throw new Error("node_modules/vitest is not installed");
  const out = execFileSync(process.execPath, [bin, "list", "--filesOnly", "--json", "--project", "*"], {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, VITE_CONFIG_NATIVE_IGNORE_WARNING: "true" },
  });
  const list = JSON.parse(out);
  if (!Array.isArray(list)) throw new Error("the list is not an array");
  const root = `${repo}/`;
  return [
    ...new Set(
      list
        .filter((e) => e.projectName !== "benchmarks")
        .map((e) => (typeof e.file === "string" ? e.file : ""))
        .map((f) => {
          if (!f.startsWith(root)) throw new Error(`a collected file outside the repository: ${f}`);
          return f.slice(root.length);
        }),
    ),
  ].sort();
}
if (check) {
  let collected;
  try {
    collected = vitestCollected();
  } catch (e) {
    console.error(`chunks-jobs: cannot read the files Vitest collects: ${String(e.stderr || e.message).trim().split("\n").slice(-3).join(" | ")}`);
    process.exit(2);
  }
  const claimed = new Set(plans.flatMap((p) => p.files)); // what a job runs: `tests` within `test_files`
  for (const f of collected) if (!claimed.has(f)) problems.push(`${f}: collected by Vitest, claimed by no chunk's tests (within test_files), so no job runs it`);
}

// --- the jobs file ---------------------------------------------------------------
const q = (s) => JSON.stringify(s);
const block = (lines, indent) => lines.map((l) => (l === "" ? "" : " ".repeat(indent) + l)).join("\n");
const heredoc = (file, list) => [`cat > ${file} <<'EOF'`, ...list, "EOF"];

function job(p) {
  const lane = p.kind === "node" && LIGHT_NODE_CHUNKS.has(p.name) ? "_light" : "";
  const out = [`${q(p.name)}:`, `  extends: .chunk_${p.kind}${lane}`];
  const vars = [`CHUNK_SLUG: ${q(slug(p.name))}`];
  if (p.kind === "node") vars.push(`CHUNK_COVERAGE: ${q(String(p.coverage))}`, `CHUNK_COSIGN: ${q(String(p.cosign))}`);
  if (p.kind === "integration") vars.push(`CHUNK_WEB_BUILD: ${q(String(p.webBuild))}`);
  if (p.kind === "docker") vars.push(`CHUNK_GREENMAIL: ${q(String(p.greenmail))}`);
  // A job's own `needs` replaces the template's, so `chunks:kit`, whose
  // artifact is the tool and the plan, is named again; from the chunks it uses
  // it takes nothing.
  if (p.uses.length) out.push("  needs:", `    - job: "chunks:kit"`, ...p.uses.map((u) => `    - job: ${q(u)}\n      artifacts: false`));
  out.push("  variables:", block(vars, 4));
  out.push("  script:", "    - |", block(heredoc(".chunk-vitest", p.vitest), 6));
  if (p.nodeTest.length) out.push("    - |", block(heredoc(".chunk-node-test", p.nodeTest), 6));
  out.push(`    - *chunk_${p.kind}_run`);
  // A later pipeline that skips this chunk fetches its blob from this job, and
  // the plan stands on a green run for as long as its record is kept.
  if (p.coverage) {
    out.push(
      "  artifacts:",
      `    name: ${q(`chunk-${slug(p.name)}`)}`,
      "    paths:",
      "      - .vitest/blob/",
      "    expire_in: 30 days",
      "    when: on_success",
    );
  }
  return out.join("\n");
}

const TEMPLATE = readFileSync(new URL("./chunks-jobs.template.yml", import.meta.url), "utf8");
const jobsText = `${TEMPLATE.trimEnd()}\n\n${plans.map(job).join("\n\n")}\n`;

// --- rule 12: variables a chunk job uses and nothing sets ------------------------
const jobTexts = readJobs(jobsText);
const parentVariables = readJobs(read(PIPELINE)).topVariables;
const isShell = (f) => f.endsWith(".sh") || (!/\.\w+$/.test(f) && /^#!.*\b(?:ba|da|z|k)?sh\b/.test(read(f)));
for (const { name } of plans) {
  const { lines, sets } = jobTexts.job(name);
  for (const v of unsetVariables(lines, sets, parentVariables)) problems.push(`${name}: uses $${v}, which ${JOBS} does not set`);
  for (const f of scriptsNamed(lines).filter((x) => tracked.includes(x) && isShell(x))) {
    for (const v of unsetVariables(read(f).split("\n"), sets, parentVariables))
      problems.push(`${name}: runs ${f}, which uses $${v}, which ${JOBS} does not set`);
  }
}

// --- the coverage chunks and .gitlab-ci.yml --------------------------------------
const coverageChunks = plans.filter((p) => p.coverage).map((p) => p.name);
const pipeline = read(PIPELINE);
const fc = /^fast_coverage:\n((?: .*\n|\n)*)/m.exec(pipeline);
if (!fc) problems.push(`${PIPELINE}: no fast_coverage job`);
else {
  const count = /CHUNK_COVERAGE_BLOBS: "(\d+)"/.exec(fc[1]);
  if (!count || Number(count[1]) !== coverageChunks.length)
    problems.push(`${PIPELINE}: fast_coverage's CHUNK_COVERAGE_BLOBS must be "${coverageChunks.length}"`);
}
for (const p of plans.filter((x) => x.coverage)) {
  const why = "fast_coverage could never find a green run of it";
  // The coverage files are kept 30 days; a record older than the key is not trusted (#2181).
  if (!/^[1-9][0-9]*$/.test(p.maxAge ?? "") || Number(p.maxAge) > 29)
    problems.push(`${p.name}: writes coverage, so max_record_age_days must be a whole number from 1 to 29 (its files are kept 30 days), not ${p.maxAge === undefined ? "missing" : p.maxAge}`);
  if (p.always) problems.push(`${p.name}: writes coverage and is \`always: true\`: ${why}`);
  if (!p.release) problems.push(`${p.name}: writes coverage and is \`release: false\`: ${why}`);
  for (const u of plans.filter((x) => x.always && x.uses.includes(p.name)))
    problems.push(`${p.name}: writes coverage and is used by ${u.name}, which is \`always: true\`: ${why}`);
}
if (check) {
  // One commit of the tool plans, runs and records: the two includes agree.
  // Keys in any order, quotes and trailing comments allowed; an include whose
  // commit cannot be read is a problem, not a match.
  const refOf = (name, text) => {
    const lines = text.split("\n").filter((l) => !/^\s*#/.test(l));
    const item = lines.join("\n").split(/^(?= *- )/m).find((i) => /^ *(?:- )?file: *["']?scripts\/chunks\/ci-template\.yml["']?\s*(?:#.*)?$/m.test(i));
    const ref = item && /^ *(?:- )?ref: *["']?([^\s"'#]+)/m.exec(item)?.[1];
    if (item && !ref) problems.push(`${name}: no commit (\`ref\`) can be read for its include of the chunks template`);
    return ref;
  };
  const [ours, theirs] = [refOf(PIPELINE, pipeline), refOf(JOBS, jobsText)];
  if (ours && theirs && ours !== theirs)
    problems.push(`${PIPELINE} includes the chunks template at commit ${ours} and ${JOBS} at ${theirs}: they must be the same`);
}

if (problems.length) {
  for (const p of problems) console.error(`chunks-jobs: ${p}`);
  process.exit(1);
}
if (check) {
  let current = "";
  try {
    current = read(JOBS);
  } catch {}
  if (current !== jobsText) {
    console.error(`chunks-jobs: ${JOBS} is not what ${MANIFEST} and the tracked test files give; run node scripts/ci/chunks-jobs.mjs and commit it`);
    process.exit(1);
  }
  console.log(`chunks-jobs: ${JOBS} is current (${plans.length} chunk jobs)`);
} else {
  writeFileSync(resolve(repo, JOBS), jobsText);
  console.log(`chunks-jobs: wrote ${JOBS} (${plans.length} chunk jobs, ${coverageChunks.length} with coverage)`);
}
