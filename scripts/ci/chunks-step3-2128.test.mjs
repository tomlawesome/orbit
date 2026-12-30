import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { BATCH_EVENTS, OTHER_EVENTS, pipelineOf, verdictOf } from "../test-support/ci-simulate.mjs";
import { chunkJobsText, effectiveRules, includesOf, jobBlocks, jobNamesOf, readCi, stagesOf } from "../test-support/gitlab-ci.mjs";
import { patternsSelect, readChunks } from "../test-support/chunks-manifest.mjs";
import { inputsVariable, variableSuffix } from "./job-inputs.mjs";
import { evidenceSlug, run as lookup } from "./reuse-lookup.mjs";

/*
 * #2128 step 3 (skipping unchanged chunks), the CI definition: the points of
 * the step-3 specification that are about what the files say or do. Written
 * from the specification alone. The agent-infra template is not in this
 * repository and is not fetched: what is held here is what Orbit's own files
 * say about it (the include, the commit, the !reference) and what its rules do.
 * The chunks guard (point 10) needs the downloaded tool and is not tested here.
 *
 * Point numbers are those of the specification and its amendment (11, 17, 23).
 * Point 24, the generator's CHUNK_COSIGN, is held in chunks-jobs.test.mjs. A test whose name starts with
 * "guard:" holds behaviour that already holds and must stay.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../..");
const PIN = "c89ae490e70c1bcece719aefd8714dbdbdfeb9aa";
const TEMPLATE_FILE = "scripts/chunks/ci-template.yml";

// Quoted job names unquoted, as the shared readers expect them.
const unquoted = (text) => text.replaceAll(/^"([^"\n]+)":[ \t]*$/gmu, "$1:");
const ciText = unquoted(readCi());
const jobsText = chunkJobsText();
const ciBlocks = jobBlocks(ciText);
const jobBlocksOf = jobBlocks(jobsText);
const fixtureTemplates = ["backmerge-skip-v3-ci-template.yml", "dev-landing-v1-ci-template.yml"].map((file) =>
  readFileSync(new URL(`../test-support/fixtures/${file}`, import.meta.url), "utf8"),
);

const isComment = (line) => /^\s*#/u.test(line);
const codeOf = (text) => text.split("\n").filter((line) => !isComment(line)).join("\n");
const ciCode = codeOf(ciText);
const jobsCode = codeOf(jobsText);
const clean = (value) => value.trim().replace(/^["']|["']$/gu, "");
const indentOf = (line) => line.length - line.trimStart().length;
const CHUNK_NAMES = [...readChunks().keys()];

// The value of `key:` at two spaces in a block, or null.
const topValue = (block, key) => new RegExp(`^ {2}${key}:[ \\t]*(.*?)[ \\t]*(?:#.*)?$`, "mu").exec(block)?.[1] ?? null;
// The two-space keys of a block.
const keysOf = (block) => [...block.split("\n").slice(1).join("\n").matchAll(/^ {2}([A-Za-z_][\w-]*):/gmu)].map((m) => m[1]);
// The names a block extends: inline name, inline list or block list.
function extendsOf(block) {
  const lines = block.split("\n");
  const at = lines.findIndex((line) => /^ {2}extends:/u.test(line));
  if (at < 0) return [];
  const head = lines[at].replace(/^ {2}extends:\s*/u, "").replace(/\s+#.*$/u, "").trim();
  if (head.startsWith("[")) return head.slice(1, -1).split(",").map(clean).filter(Boolean);
  if (head !== "") return [clean(head)];
  const names = [];
  for (const line of lines.slice(at + 1)) {
    const item = /^ {4}- (\S+)/u.exec(line);
    if (!item) break;
    names.push(clean(item[1]));
  }
  return names;
}

// `needs:` entries: { job, artifacts, optional } as strings, from block style or flow style.
function needsOf(name, blocks = ciBlocks) {
  const lines = blocks.get(name)?.split("\n");
  if (!lines) throw new Error(`no ${name}`);
  let region;
  if (name.startsWith(".")) region = lines.slice(1);
  else {
    const at = lines.findIndex((line) => /^ {2}needs:/u.test(line));
    if (at < 0) return [];
    region = [];
    for (const line of lines.slice(at + 1)) {
      if (/^ {2}[^\s#]/u.test(line)) break;
      region.push(line);
    }
  }
  const items = [];
  for (const line of region) {
    if (/^\s*(#.*)?$/u.test(line)) continue;
    let m;
    if ((m = /^\s*-\s*\{(.*)\}/u.exec(line))) {
      const entry = {};
      for (const pair of m[1].split(",")) {
        const [key, value] = pair.split(":").map((part) => clean(part));
        entry[key] = value;
      }
      items.push(entry);
    } else if ((m = /^\s*-\s*job:\s*"?([^"\s#]+)"?/u.exec(line))) items.push({ job: m[1] });
    else if ((m = /^\s+(artifacts|optional):\s*(\w+)/u.exec(line)) && items.length) items.at(-1)[m[1]] = m[2];
  }
  return items;
}

/* ---- A. files and includes (points 1 to 3) ---------------------------------- */

describe("A. the includes (points 1 to 3)", () => {
  const pick = (text) => includesOf(text).map((entry) => ({ ...entry, file: entry.file && clean(entry.file), project: entry.project && clean(entry.project), ref: entry.ref && clean(entry.ref), local: entry.local && clean(entry.local) }));

  it("1: .gitlab-ci.yml includes the chunks template from ai/agent-infra at the pinned commit, once", () => {
    const hits = pick(ciText).filter((entry) => entry.file === TEMPLATE_FILE);
    expect(hits).toHaveLength(1);
    expect(hits[0].project).toBe("ai/agent-infra");
    expect(hits[0].ref).toBe(PIN);
  });

  it("1: .gitlab-ci.yml no longer includes ci/chunks-jobs.yml", () => {
    expect(pick(ciText).filter((entry) => /chunks-jobs/u.test(entry.local ?? ""))).toEqual([]);
  });

  it("2: ci/chunks-jobs.yml includes the same file at the same commit", () => {
    const hits = pick(jobsText).filter((entry) => entry.file === TEMPLATE_FILE);
    expect(hits).toHaveLength(1);
    expect(hits[0].project).toBe("ai/agent-infra");
    expect(hits[0].ref).toBe(PIN);
  });

  it("2: ci/chunks-jobs.yml drops the dev-landing and back-merge-skip includes", () => {
    const files = pick(jobsText).map((entry) => entry.file ?? entry.local);
    expect(files.filter((file) => /dev-landing|backmerge-skip/u.test(file ?? ""))).toEqual([]);
  });

  it("2: the two includes name the same commit", () => {
    const refOf = (text) => pick(text).find((entry) => entry.file === TEMPLATE_FILE)?.ref;
    expect(refOf(jobsText)).toBeDefined();
    expect(refOf(jobsText)).toBe(refOf(ciText));
  });

  it("3: no job in .gitlab-ci.yml names a chunk, in `needs` or anywhere else GitLab reads", () => {
    expect(CHUNK_NAMES.length).toBeGreaterThan(20);
    const named = CHUNK_NAMES.filter((name) => {
      const escaped = name.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const stripped = ciCode.split("\n").map((line) => line.replace(/\s+#\s.*$/u, "")).join("\n");
      return new RegExp(`(?<![\\w:.-])${escaped}(?![\\w:.-])`, "u").test(stripped);
    });
    expect(named).toEqual([]);
  });
});

/* ---- B. the chunk jobs (points 4 to 7) -------------------------------------- */

describe("B. the chunk jobs in ci/chunks-jobs.yml (points 4 to 7)", () => {
  it("4: the local base is `.orbit_chunk`, extending the template's `.chunk`; the file defines no `.chunk`", () => {
    const base = jobBlocksOf.get(".orbit_chunk");
    expect(base, ".orbit_chunk").toBeDefined();
    expect(extendsOf(base)).toContain(".chunk");
    expect(jobBlocksOf.has(".chunk")).toBe(false);
  });

  it("4: .chunk_node, .chunk_docker and .chunk_integration extend .orbit_chunk", () => {
    for (const kind of [".chunk_node", ".chunk_docker", ".chunk_integration"]) {
      const block = jobBlocksOf.get(kind);
      expect(block, kind).toBeDefined();
      expect(extendsOf(block), kind).toContain(".orbit_chunk");
    }
  });

  it("5: every before_script in the jobs file starts with `!reference [.chunk, before_script]`", () => {
    const withBefore = [...jobBlocksOf].filter(([, block]) => /^ {2}before_script:/mu.test(block));
    expect(withBefore.length, "no block has a before_script").toBeGreaterThan(0);
    for (const [name, block] of withBefore) {
      const lines = block.split("\n");
      const at = lines.findIndex((line) => /^ {2}before_script:/u.test(line));
      const first = lines.slice(at + 1).find((line) => !/^\s*(#.*)?$/u.test(line));
      expect(first, name).toMatch(/^\s*-\s*!reference\s*\[\s*\.chunk\s*,\s*before_script\s*\]\s*(#.*)?$/u);
    }
  });

  it("5: no chunk sets after_script, so the template's stays", () => {
    expect(jobsCode).not.toMatch(/^\s*after_script:/mu);
  });

  it("6: no `rules`, no `.chunk_rules`, no lane or hotfix gate, no reuse gate or evidence line in the jobs file", () => {
    expect(jobsCode).not.toMatch(/^\s*rules:/mu);
    expect(jobBlocksOf.has(".chunk_rules")).toBe(false);
    // A chunk's file list names test files such as reuse-gate.test.mjs: those lines run no gate.
    const commands = jobsCode.split("\n").filter((line) => !/^\s*[\w./-]+\.test\.(?:mjs|js|ts)$/u.test(line)).join("\n");
    expect(commands).toMatch(/pnpm exec vitest run/u);
    expect(commands).not.toMatch(/chunk_rules|chunk_gate|reuse_gate|reuse_evidence|reuse-gate|reuse-evidence/u);
  });

  it.each(["ORBIT_LANE", "HOTFIX_PROMOTED", "ORBIT_SYSTEM", "ORBIT_INTEGRATION", "ORBIT_REUSE"])("6: no chunk job reads %s", (variable) => {
    // ORBIT_INTEGRATION_RUN_ID is another variable; ORBIT_REUSE_* is a family.
    const pattern = variable === "ORBIT_REUSE" ? /\bORBIT_REUSE\w*/u : new RegExp(`\\b${variable}\\b`, "u");
    expect(pattern.exec(jobsCode)?.[0] ?? null).toBeNull();
  });

  it("7: chunks:kit gets `tags: [orbit-build]` and nothing else (#1741)", () => {
    const kit = jobBlocksOf.get("chunks:kit");
    expect(kit, "chunks:kit").toBeDefined();
    expect(keysOf(kit)).toEqual(["tags"]);
    expect(topValue(kit, "tags")?.replaceAll(/\s/gu, "")).toBe("[orbit-build]");
  });

  it("7: guard: the file's own default still puts a job on the big runner", () => {
    expect(jobBlocksOf.get("default")).toMatch(/tags:\s*\[big\]/u);
  });
});

/* ---- C. chunks:plan and chunks:run (points 11 to 15) ------------------------ */

const WEEKLY = { CI_PIPELINE_SOURCE: "schedule", CI_COMMIT_BRANCH: "dev", CHUNKS_RUN_ALL: "1" };
const EVENTS = {
  "a merge request into dev": OTHER_EVENTS.mrIntoDev,
  "a merge request into batch-a": BATCH_EVENTS.mrIntoBatchA,
  "a merge request into preview": OTHER_EVENTS.mrIntoPreview,
  "a hotfix merge request into preview": { CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "hotfix/1.2.4", CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "preview" },
  "a push to main": OTHER_EVENTS.pushMain,
  "a push to preview": OTHER_EVENTS.pushPreview,
  "the nightly schedule": OTHER_EVENTS.scheduleNightlyBrowsers,
  "another schedule (renovate)": OTHER_EVENTS.scheduleRenovate,
  "a schedule with no variable": OTHER_EVENTS.scheduleWithoutVariable,
};
const verdictFor = (event, job) => {
  const pipeline = pipelineOf(event, ciText, fixtureTemplates);
  return pipeline.pipeline ? (pipeline.jobs[job] ?? "never") : "never";
};

describe("C. chunks:plan and chunks:run (points 11 to 14)", () => {
  it("11: chunks:plan runs on the orbit-build runner, as classify does (#1741)", () => {
    const plan = ciBlocks.get("chunks:plan");
    expect(plan, "chunks:plan in .gitlab-ci.yml").toBeDefined();
    expect(topValue(plan, "tags")?.replaceAll(/\s/gu, "")).toBe("[orbit-build]");
  });

  it("11: chunks:plan changes only its tag: it sets stage, tags and rules, and the rules are *chunks_rules (#1741)", () => {
    const plan = ciBlocks.get("chunks:plan");
    expect(keysOf(plan)).toEqual(["stage", "tags", "rules"]);
    expect(topValue(plan, "stage")).toBe("classify");
    expect(topValue(plan, "rules")).toBe("*chunks_rules");
  });

  // Amended: by stage, so that on a promotion nothing long starts before release_readiness has passed (#1860).
  it("11: chunks:plan is in the `classify` stage, after release_readiness's, and no `needs` lets it start sooner", () => {
    const stages = stagesOf(ciText);
    expect(topValue(ciBlocks.get("chunks:plan"), "stage")).toBe("classify");
    const readiness = ciBlocks.get("release_readiness");
    expect(stages.indexOf(topValue(readiness, "stage"))).toBeGreaterThan(-1);
    expect(stages.indexOf(topValue(readiness, "stage"))).toBeLessThan(stages.indexOf("classify"));
    // A job that may fail, or that waits for a person, would hold nothing back.
    expect(codeOf(readiness)).not.toMatch(/allow_failure:\s*(true|\{)|^ {4}\s*exit_codes:/mu);
    expect(verdictFor(OTHER_EVENTS.mrIntoPreview, "release_readiness")).toBe("run");
    expect(keysOf(ciBlocks.get("chunks:plan"))).not.toContain("needs");
  });

  it("11: chunks:run keeps the template's `needs`, so it waits for chunks:plan and not for classify", () => {
    const run = ciBlocks.get("chunks:run");
    expect(keysOf(run)).not.toContain("needs");
    expect(stagesOf(ciText).indexOf(topValue(run, "stage"))).toBeGreaterThanOrEqual(stagesOf(ciText).indexOf("classify"));
  });

  it("12: both jobs carry rules of their own in .gitlab-ci.yml", () => {
    for (const name of ["chunks:plan", "chunks:run"]) {
      expect(ciBlocks.get(name), name).toBeDefined();
      expect(effectiveRules(name, ciText, fixtureTemplates).length, `${name} rules`).toBeGreaterThan(0);
    }
  });

  for (const [label, event] of Object.entries(EVENTS)) {
    it(`12: ${label}: chunks:plan and chunks:run are created exactly where fast_coverage is`, () => {
      const wanted = verdictFor(event, "fast_coverage");
      expect(verdictFor(event, "chunks:plan"), "chunks:plan").toBe(wanted);
      expect(verdictFor(event, "chunks:run"), "chunks:run").toBe(wanted);
    });
  }

  it("12: guard: fast_coverage itself is created for a merge request into dev, batch-a and preview", () => {
    for (const event of [OTHER_EVENTS.mrIntoDev, BATCH_EVENTS.mrIntoBatchA, OTHER_EVENTS.mrIntoPreview]) expect(verdictFor(event, "fast_coverage")).toBe("run");
  });

  it("12: they never run in a child pipeline", () => {
    for (const name of ["chunks:plan", "chunks:run"]) {
      const rules = effectiveRules(name, ciText, fixtureTemplates);
      for (const source of ["parent_pipeline"]) {
        for (const branch of ["dev", "feature/x", "preview"]) {
          expect(verdictOf(rules, { CI_PIPELINE_SOURCE: source, CI_COMMIT_BRANCH: branch }), `${name} ${source} ${branch}`).toBe("never");
          expect(verdictOf(rules, { CI_PIPELINE_SOURCE: source, CI_COMMIT_BRANCH: branch, CHUNKS_RUN_ALL: "1" }), `${name} ${source} ${branch} with CHUNKS_RUN_ALL`).toBe("never");
        }
      }
    }
  });

  it("13: a schedule with CHUNKS_RUN_ALL=1 creates a pipeline of chunks:plan and chunks:run only", () => {
    const pipeline = pipelineOf(WEEKLY, ciText, fixtureTemplates);
    expect(pipeline.pipeline).toBe(true);
    expect(Object.keys(pipeline.jobs).sort()).toEqual(["chunks:plan", "chunks:run"]);
    expect(pipeline.jobs["chunks:plan"]).toBe("run");
    expect(pipeline.jobs["chunks:run"]).toBe("run");
  });

  for (const value of ["true", "0", "yes", "2", "1 "]) {
    it(`13: a schedule with CHUNKS_RUN_ALL=${JSON.stringify(value)} admits nothing`, () => {
      const pipeline = pipelineOf({ ...WEEKLY, CHUNKS_RUN_ALL: value }, ciText, fixtureTemplates);
      expect(pipeline.pipeline ? Object.keys(pipeline.jobs) : []).toEqual([]);
    });
  }

  it("13: CHUNKS_RUN_ALL=1 on anything but a schedule changes nothing for chunks:plan and chunks:run", () => {
    for (const event of [OTHER_EVENTS.mrIntoDev, OTHER_EVENTS.pushMain]) {
      for (const name of ["chunks:plan", "chunks:run"]) {
        expect(verdictFor({ ...event, CHUNKS_RUN_ALL: "1" }, name), `${name} ${event.CI_PIPELINE_SOURCE}`).toBe(verdictFor(event, name));
      }
    }
  });

  it("14: chunks:run is not allow_failure, and does not weaken the template's strategy or forward block", () => {
    const run = ciBlocks.get("chunks:run");
    expect(run, "chunks:run in .gitlab-ci.yml").toBeDefined();
    const code = codeOf(run);
    expect(code).not.toMatch(/allow_failure:\s*(true|\{)/u);
    for (const m of code.matchAll(/^\s*strategy:\s*(\S+)/gmu)) expect(m[1]).toBe("depend");
    expect(code).not.toMatch(/yaml_variables:\s*true|pipeline_variables:\s*true/u);
  });

  it("14: the template's pin is the commit the specification names (the forward block and strategy come with it)", () => {
    const hit = includesOf(ciText).find((entry) => clean(entry.file ?? "") === TEMPLATE_FILE);
    expect(clean(hit?.ref ?? "")).toBe(PIN);
  });
});

describe("C. parent variables stay out (point 15)", () => {
  it("15: .gitlab-ci.yml sets a global CHUNKS_PARENT_MARKER: \"set\"", () => {
    expect(ciBlocks.get("variables")).toMatch(/^ {2}CHUNKS_PARENT_MARKER:\s*"set"\s*(#.*)?$/mu);
  });

  it("15: the jobs file does not set it", () => {
    expect(jobsCode).not.toMatch(/CHUNKS_PARENT_MARKER\s*(:\s|=)/u);
  });

  // The unit of script text a line belongs to: its block scalar, else the line.
  function unitOf(lines, at) {
    const here = indentOf(lines[at]);
    for (let up = at - 1; up >= 0; up -= 1) {
      const line = lines[up];
      if (/^\s*(#.*)?$/u.test(line) || indentOf(line) >= here) continue;
      if (/(^|\s)[|>][-+]?\s*(#.*)?$/u.test(line)) {
        const body = [];
        for (const next of lines.slice(up + 1)) {
          if (next.trim() !== "" && indentOf(next) <= indentOf(line)) break;
          body.push(next);
        }
        return { header: up, body };
      }
      break;
    }
    return { header: at, body: [lines[at].replace(/^\s*-\s*/u, "").replace(/^(['"])(.*)\1$/u, "$2")] };
  }
  const dedent = (body) => {
    const least = Math.min(...body.filter((line) => line.trim() !== "").map(indentOf));
    return body.map((line) => line.slice(least)).join("\n");
  };
  const lines = jobsText.split("\n");
  const units = [];
  lines.forEach((line, at) => {
    if (isComment(line) || !/CHUNKS_PARENT_MARKER|no parent variables reach this job/u.test(line)) return;
    const unit = unitOf(lines, at);
    if (!units.some((u) => u.header === unit.header)) units.push(unit);
  });
  const check = units.map((unit) => dedent(unit.body)).join("\n");
  const runCheck = (env) => spawnSync("bash", ["-c", check], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });

  it("15: the jobs file holds a check of the marker", () => {
    expect(units.length, "no script in ci/chunks-jobs.yml reads CHUNKS_PARENT_MARKER").toBeGreaterThan(0);
  });

  it("15: the check fails when the variable is in the environment", () => {
    expect(units.length).toBeGreaterThan(0);
    const result = runCheck({ CHUNKS_PARENT_MARKER: "set" });
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stdout + result.stderr).toContain("CHUNKS_PARENT_MARKER");
  });

  it("15: the check passes and prints `chunk: no parent variables reach this job` when it is not", () => {
    expect(units.length).toBeGreaterThan(0);
    const result = runCheck({});
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout + result.stderr).toContain("chunk: no parent variables reach this job");
  });

  it("15: the check does not print that line when it fails", () => {
    expect(units.length).toBeGreaterThan(0);
    const result = runCheck({ CHUNKS_PARENT_MARKER: "set" });
    expect(result.stdout + result.stderr).not.toContain("chunk: no parent variables reach this job");
  });

  // The script a chunk job runs first: the nearest before_script up its extends chain, aliases followed.
  function expandedBefore(name) {
    const chain = [];
    for (let current = name; current && chain.length < 8; ) {
      chain.push(current);
      current = extendsOf(jobBlocksOf.get(current) ?? "")[0];
    }
    for (const link of chain) {
      const block = jobBlocksOf.get(link);
      const all = block?.split("\n") ?? [];
      const at = all.findIndex((line) => /^ {2}before_script:/u.test(line));
      if (at < 0) continue;
      const section = [];
      for (const line of all.slice(at + 1)) {
        if (/^ {2}[^\s#]/u.test(line)) break;
        section.push(line);
      }
      let text = section.join("\n");
      for (let depth = 0; depth < 4; depth += 1) {
        for (const alias of [...text.matchAll(/^\s*-\s*\*(\w+)/gmu)].map((m) => m[1])) {
          const defAt = lines.findIndex((line) => new RegExp(`&${alias}(\\s|$)`, "u").test(line));
          if (defAt < 0) continue;
          const unit = unitOf(lines, defAt + 1);
          text += `\n${lines[defAt]}\n${unit.header === defAt ? unit.body.join("\n") : lines.slice(defAt + 1, defAt + 40).join("\n")}`;
        }
      }
      return text;
    }
    return "";
  }

  it("15: every chunk job runs the check (it is in the before_script each one inherits)", () => {
    const chunkJobs = jobNamesOf(jobsText).filter((name) => name.startsWith("test:"));
    expect(chunkJobs.length).toBeGreaterThan(20);
    for (const name of chunkJobs) expect(expandedBefore(name), name).toMatch(/CHUNKS_PARENT_MARKER/u);
  });
});

/* ---- D. fast_coverage (points 16 and 17) ------------------------------------ */

describe("D. fast_coverage (points 16 and 17)", () => {
  const block = ciBlocks.get("fast_coverage");
  const code = codeOf(block).replaceAll(/\\\n\s*/gu, " ");

  it("16: needs classify and hotfix_promotion_gate as today, and chunks:run and chunks_inputs_check, neither optional, neither with artefacts", () => {
    const needs = needsOf("fast_coverage");
    const find = (job) => needs.find((entry) => entry.job === job);
    expect(find("classify"), "classify").toMatchObject({ artifacts: "true" });
    expect(find("hotfix_promotion_gate"), "hotfix_promotion_gate").toMatchObject({ artifacts: "true", optional: "true" });
    const run = find("chunks:run");
    expect(run, "chunks:run").toBeDefined();
    expect(run.optional ?? "false").toBe("false");
    expect(run.artifacts).toBe("false");
    const inputsCheck = find("chunks_inputs_check");
    expect(inputsCheck, "chunks_inputs_check").toBeDefined();
    expect(inputsCheck.optional ?? "false").toBe("false");
    expect(inputsCheck.artifacts).toBe("false");
  });

  it("16: needs nothing else: no chunk, and nothing but those four", () => {
    expect(needsOf("fast_coverage").map((entry) => entry.job).sort()).toEqual(["chunks:run", "chunks_inputs_check", "classify", "hotfix_promotion_gate"]);
  });

  // A need that is not optional on a job absent from the pipeline makes GitLab refuse the whole pipeline.
  const NEED_EVENTS = {
    ...EVENTS,
    "the nightly schedule": OTHER_EVENTS.scheduleNightlyBrowsers,
    "a push to a hotfix branch": OTHER_EVENTS.pushHotfix,
  };
  for (const [label, event] of Object.entries(NEED_EVENTS)) {
    it(`16: ${label}: chunks_inputs_check is created wherever fast_coverage is`, () => {
      const wanted = verdictFor(event, "fast_coverage");
      expect(verdictFor(event, "chunks_inputs_check"), "chunks_inputs_check").toBe(wanted);
    });
  }

  it("16: guard: it keeps its lane gate and reuse gate, its merge command, its floor check and the count of 21", () => {
    expect(code).toContain("orbit_lane_admits fast_coverage || exit 0");
    expect(code).toContain("*reuse_gate");
    expect(code).toContain("--merge-reports .vitest/blob");
    expect(code).toContain("scripts/ci/coverage-floor-check.mjs");
    expect(code).toMatch(/CHUNK_COVERAGE_BLOBS: "21"/u);
    expect(code).toContain('[ "$found" -ne "$CHUNK_COVERAGE_BLOBS" ]');
  });

  const PLAN = /CHUNKS_RUN_ALL=0\s+(\S*)chunks plan\b([^\n]*)/u;

  it("17: runs `CHUNKS_RUN_ALL=0 chunks plan --plan ci-evidence/chunks-plan.json --child <a temporary file>`", () => {
    const m = PLAN.exec(code);
    expect(m, "no `CHUNKS_RUN_ALL=0 chunks plan` command").not.toBeNull();
    expect(m[2]).toMatch(/--plan\s+ci-evidence\/chunks-plan\.json(\s|$)/u);
    const child = /--child\s+(\S+)/u.exec(m[2])?.[1];
    expect(child, "no --child file").toBeDefined();
    expect(child).toMatch(/mktemp|\/tmp\/|TMPDIR/u);
  });

  it("17: a non-zero exit of the plan fails the job (no `||`, no `;` after it)", () => {
    const line = PLAN.exec(code)?.[0] ?? "";
    expect(line).not.toBe("");
    expect(line).not.toMatch(/\|\||;|\|\s*true/u);
  });

  // Every line that gives the tool a version or a hash other than by `!reference` to the
  // template's own value, and every bare 64-hex string (an image digest follows a colon).
  const literalPins = (text) =>
    text.split("\n").filter((line) => {
      const pin = /\b(CHUNKS_VERSION|CHUNKS_SHA256)["']?(?::\s|=)/u.exec(line)?.[1];
      const reference = new RegExp(`^\\s*${pin}: !reference \\[\\.chunks-tool, variables, ${pin}\\]\\s*$`, "u");
      return (pin !== undefined && !reference.test(line)) || /(?<![\w:])[0-9a-f]{64}(?!\w)/u.test(line);
    });

  it("17: the tool comes from the template's own download steps, by !reference or extends, and its version and hash are not written a second time", () => {
    expect(code).toMatch(/\.chunks-tool/u);
    expect(literalPins(ciCode)).toEqual([]);
    expect(literalPins(jobsCode)).toEqual([]);
    // The `!reference` form is allowed in fast_coverage, which runs the tool, and nowhere else.
    expect(`${ciCode.replace(codeOf(block), "")}\n${jobsCode}`).not.toMatch(/CHUNKS_(VERSION|SHA256)\b/u);
  });

  it.each([
    '    CHUNKS_VERSION: "0.1.0"',
    "    CHUNKS_VERSION: 0.1.0",
    `    CHUNKS_SHA256: "${"ab".repeat(32)}"`,
    `    SOME_OTHER_NAME: ${"ab".repeat(32)}`,
    "    - export CHUNKS_VERSION=0.1.0",
    "    CHUNKS_VERSION: !reference [.somewhere-else, variables, CHUNKS_VERSION]",
    "    CHUNKS_VERSION: !reference [.chunks-tool, variables, CHUNKS_SHA256]",
  ])("17: a value written a second time is refused: %s", (line) => {
    expect(literalPins(`job:\n  variables:\n${line}\n`)).toEqual([line]);
  });

  it("17: after its gates, it plans, then checks the blobs, and only then installs, merges and checks the floors", () => {
    const at = (pattern) => code.search(pattern);
    const order = [
      at(/orbit_lane_admits fast_coverage/u),
      at(/\*reuse_gate/u),
      at(/CHUNKS_RUN_ALL=0\s+\S*chunks plan\b/u),
      at(/bash scripts\/ci\/chunk-coverage-blobs\.sh ci-evidence\/chunks-plan\.json(\s|$)/u),
      at(/pnpm install/u),
      at(/--merge-reports/u),
      at(/coverage-floor-check/u),
    ];
    expect(order.every((index) => index >= 0), `a step is missing (positions ${order.join(", ")})`).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("18: the blob script is called with the plan as its argument, and no failure of it is ignored", () => {
    const line = /bash scripts\/ci\/chunk-coverage-blobs\.sh[^\n]*/u.exec(code)?.[0] ?? "";
    expect(line).toMatch(/chunk-coverage-blobs\.sh\s+ci-evidence\/chunks-plan\.json\s*$/u);
  });
});

/* ---- E. jobs that wait for tests (point 20) --------------------------------- */

describe("E. waits for tests go through fast_coverage and fast_checks only (point 20)", () => {
  // Today's flags: whether each wait is optional stays as it is.
  const WAITS = {
    ".needs_gated": { fast_coverage: "true", fast_checks: "true" },
    ".needs_gated_with_fast_artifacts": { fast_coverage: "false", fast_checks: "false" },
    ".needs_rig": { fast_coverage: "false", fast_checks: "false" },
    ".needs_gated_image": { fast_coverage: "true", fast_checks: "true" },
    ".needs_gated_image_checked": { fast_coverage: "true", fast_checks: "true" },
    launcher_install_compat: { fast_coverage: "true", fast_checks: "true" },
    record_image: { fast_coverage: "false", fast_checks: "false" },
  };
  for (const [name, flags] of Object.entries(WAITS)) {
    it(`${name} waits for the tests through fast_coverage and fast_checks only`, () => {
      const needs = needsOf(name);
      const tests = needs.filter((entry) => /^(fast_|test:)/u.test(entry.job)).map((entry) => entry.job).sort();
      expect(tests).toEqual(["fast_checks", "fast_coverage"]);
      expect(needs.filter((entry) => entry.job.startsWith("test:"))).toEqual([]);
    });

    it(`guard: ${name} keeps each of those waits as optional as it was`, () => {
      const needs = needsOf(name);
      for (const [job, optional] of Object.entries(flags)) {
        expect((needs.find((entry) => entry.job === job)?.optional ?? "false"), `${name} ${job}`).toBe(optional);
      }
    });
  }
});

/* ---- Tool versions and the pinned tools (point 23) --------------------------- */

describe("23: no tool version is read from the repository; the pins are covered as files", () => {
  const manifestText = readFileSync(join(ROOT, "ci/chunks-manifest.yml"), "utf8");
  const manifestChunks = readChunks(manifestText);
  // `tool_commands:` as [tool, command] pairs.
  const toolCommands = (text) =>
    (/^tool_commands:[ \t]*(?:#.*)?\n((?:[ \t]+.*\n|\n)*)/mu.exec(text)?.[1] ?? "")
      .split("\n")
      .filter((line) => line.trim() !== "" && !isComment(line))
      .map((line) => {
        const entry = /^ {2}"?([^":\s]+)"?:\s+(\S.*)$/u.exec(line);
        if (!entry) throw new Error(`tool_commands: cannot read ${line}`);
        return [entry[1], entry[2]];
      });
  const listed = spawnSync("git", ["-C", ROOT, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const tracked = listed.stdout.split("\0").filter(Boolean);
  // The names a command may reach a tracked file by: its path, or its own name after a `cd`.
  const names = new Set(tracked.flatMap((file) => [file, ...(/\w\.\w+$/u.test(file) ? [file.split("/").at(-1)] : [])]));
  const filesNamed = (command) => (command.match(/[\w@.+/-]+/gu) ?? []).filter((word) => names.has(word) || names.has(word.replace(/^(\.?\/)+/u, "")));

  it("no tool command names a tracked file or package.json", () => {
    expect(listed.status, listed.stderr).toBe(0);
    expect(tracked).toContain("package.json");
    const commands = toolCommands(manifestText);
    expect(commands.length).toBeGreaterThan(0);
    for (const [tool, command] of commands) {
      expect(filesNamed(command), `${tool}: ${command}`).toEqual([]);
      expect(command, tool).not.toContain("package.json");
    }
  });

  it.each([
    `node -p "require('./package.json').packageManager"`,
    "sed -n 's/^VERSION=//p' scripts/ci/ensure-cosign.sh",
    "cd scripts/ci && bash ensure-cosign.sh --version",
  ])("a command that reads the checkout is seen: %s", (command) => {
    expect(filesNamed(command)).toHaveLength(1);
  });

  it("every chunk lists package.json, or `**`", () => {
    expect(manifestChunks.size).toBeGreaterThan(20);
    const without = [...manifestChunks].filter(([, { inputs }]) => !inputs.includes("package.json") && !inputs.includes("**")).map(([name]) => name);
    expect(without).toEqual([]);
  });

  it("every chunk that runs the real cosign lists scripts/ci/ensure-cosign.sh, itself or through a folder", () => {
    const users = [...jobBlocksOf].filter(([, block]) => /^ {4}CHUNK_COSIGN: "true"$/mu.test(block)).map(([name]) => name);
    expect(users.length).toBeGreaterThan(0);
    for (const name of users) expect(patternsSelect(manifestChunks.get(name)?.inputs ?? [], "scripts/ci/ensure-cosign.sh"), name).toBe(true);
  });
});

/* ---- G. #2181: max_record_age_days on every coverage chunk ----------------- */

describe("#2181: every chunk that hands on coverage files has max_record_age_days, below their expire_in", () => {
  // The coverage chunks are the ones the jobs file marks CHUNK_COVERAGE "true": the same marking
  // scripts/ci/chunk-coverage-blobs.sh reads, so no list is copied here.
  const coverageJobs = [...jobBlocksOf].filter(([name, block]) => name.startsWith("test:") && /^ {4}CHUNK_COVERAGE: "true"$/mu.test(block));
  // Each chunk's own text of the manifest, by name (a chunk starts at a two-space name line).
  const manifest = readFileSync(join(ROOT, "ci/chunks-manifest.yml"), "utf8");
  const chunkText = new Map();
  let current = null;
  for (const line of manifest.slice(manifest.search(/^chunks:/mu)).split("\n").slice(1)) {
    const head = /^ {2}"([^"]+)":\s*$/u.exec(line);
    if (head) {
      current = head[1];
      chunkText.set(current, []);
    } else if (current) chunkText.get(current).push(line);
  }
  const keyOf = (name) => {
    const hits = (chunkText.get(name) ?? []).filter((line) => /^ {4}max_record_age_days:/u.test(line));
    return { count: hits.length, raw: hits[0]?.replace(/^ {4}max_record_age_days:\s*/u, "").replace(/\s+#.*$/u, "").trim() };
  };

  it("there are coverage chunks to hold (the set is read from the jobs file, 21 today)", () => {
    expect(coverageJobs.length).toBe(21);
    for (const [name] of coverageJobs) expect(chunkText.has(name), `${name} is in the manifest`).toBe(true);
  });

  it("each coverage chunk sets it once, as a whole number from 1 to 29", () => {
    const bad = [];
    for (const [name] of coverageJobs) {
      const { count, raw } = keyOf(name);
      if (count !== 1 || !/^[0-9]+$/u.test(raw ?? "") || Number(raw) < 1 || Number(raw) > 29) bad.push(`${name}: ${count} key(s), value ${raw}`);
    }
    expect(bad).toEqual([]);
  });

  it("each coverage chunk's value is below the days its job keeps the files (expire_in)", () => {
    for (const [name, block] of coverageJobs) {
      const days = Number(/^ {4}expire_in: (\d+) days$/mu.exec(block)?.[1]);
      expect(days, `${name} expire_in`).toBe(30);
      expect(Number(keyOf(name).raw), name).toBeLessThan(days);
    }
  });

  it("the key is not copied onto chunks that hand on no coverage (an integration chunk is not a coverage chunk)", () => {
    const names = new Set(coverageJobs.map(([name]) => name));
    const integration = [...chunkText.keys()].filter((name) => name.startsWith("test:integration:") && !names.has(name));
    expect(integration.length).toBeGreaterThan(0);
    for (const name of integration) expect(keyOf(name).count, name).toBe(0);
  });

  it("the jobs file carries no max_record_age_days: it feeds no chunk's record", () => {
    expect(jobsText).not.toContain("max_record_age_days");
  });
});

/* ---- F. the old reuse lookup (point 22) ------------------------------------- */

const scratch = [];
const temp = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const sha = (seed) => seed.repeat(40).slice(0, 40);
const TREE = [
  [".gitlab-ci.yml", "1"],
  ["package.json", "2"],
  ["README.md", "3"],
  ["scripts/ci/job-inputs.mjs", "7"],
  ["src/zz-in-no-chunk.ts", "8"],
];
// `job-inputs.mjs keys` in a throwaway directory holding the pipeline, and the manifest and jobs file when asked.
function keyed({ withManifest }) {
  const cwd = temp("orbit-step3-keys-");
  cpSync(join(ROOT, ".gitlab-ci.yml"), join(cwd, ".gitlab-ci.yml"));
  if (withManifest) {
    mkdirSync(join(cwd, "ci"), { recursive: true });
    cpSync(join(ROOT, "ci/chunks-manifest.yml"), join(cwd, "ci/chunks-manifest.yml"));
    cpSync(join(ROOT, "ci/chunks-jobs.yml"), join(cwd, "ci/chunks-jobs.yml"));
  }
  const listing = join(cwd, "tree.txt");
  writeFileSync(listing, TREE.map(([path, seed]) => `100644 blob ${sha(seed)}\t${path}\0`).join(""));
  const result = spawnSync(process.execPath, [join(HERE, "job-inputs.mjs"), "keys", "--tree", listing], { cwd, encoding: "utf8" });
  return result;
}

describe("F. job-inputs.mjs and reuse-lookup.mjs know no chunk (point 22)", () => {
  const withManifest = keyed({ withManifest: true });
  const withoutManifest = keyed({ withManifest: false });
  const chunkVariables = (output) => CHUNK_NAMES.filter((name) => output.includes(`_${variableSuffix(name)}=`));

  it("job-inputs.mjs keys gives no chunk a key", () => {
    expect(withManifest.status, withManifest.stderr).toBe(0);
    expect(chunkVariables(withManifest.stdout)).toEqual([]);
  });

  it("job-inputs.mjs keys does not read the chunk manifest: the same output with none, and nothing said about it", () => {
    expect(withoutManifest.status, withoutManifest.stderr).toBe(0);
    expect(withoutManifest.stderr).not.toMatch(/chunk manifest|chunks-manifest/iu);
    expect(withoutManifest.stdout).toBe(withManifest.stdout);
  });

  it("guard: job-inputs.mjs keys still keys the other jobs", () => {
    const keys = withManifest.stdout.split("\n").filter((line) => /^ORBIT_(SOURCE|INPUTS)_\w+=[0-9a-f]{64}$/u.test(line));
    expect(keys.length).toBeGreaterThan(10);
  });

  const KEY = "a".repeat(64);
  const NOW = Date.parse("2026-12-01T12:00:00Z");
  const TOKEN = "TEST-REUSE-TOKEN-NOT-REAL";
  const CHUNK = "test:node:scripts";
  const PLAIN = "fast_checks";
  let server;
  afterEach(() => new Promise((resolve) => (server ? server.close(resolve) : resolve())));
  const passed = (id, name) => ({ id, name, status: "success", finished_at: new Date(NOW - 60_000).toISOString() });
  const evidence = (name, id) => ({ [evidenceSlug(name)]: { job: name, inputs: KEY, pipeline: 299, job_id: id, stands_on: null } });
  async function lookupWith(extra = {}) {
    const jobs = [passed(9001, CHUNK), passed(9002, PLAIN)];
    const files = { 9001: evidence(CHUNK, 9001), 9002: evidence(PLAIN, 9002) };
    server = createServer((request, response) => {
      const send = (status, body) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (request.url.startsWith("/api/v4/projects/49/pipelines?")) return send(200, [{ id: 299, ref: "dev" }]);
      if (/^\/api\/v4\/projects\/49\/pipelines\/299\/jobs/u.test(request.url)) return send(200, jobs);
      const file = request.url.match(/^\/api\/v4\/projects\/49\/jobs\/(\d+)\/artifacts\/ci-evidence\/(.+)\.json$/u);
      const found = file && files[file[1]]?.[file[2]];
      return found ? send(200, found) : send(404, { message: "404 Not Found" });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const directory = temp("orbit-step3-lookup-");
    const envFile = join(directory, "reuse.env");
    writeFileSync(envFile, `${[CHUNK, PLAIN].map((name) => `${inputsVariable(name)}=${KEY}`).join("\n")}\n`);
    const logged = [];
    await lookup({
      env: { CI_PIPELINE_SOURCE: "merge_request_event", CI_PROJECT_ID: "49", CI_MERGE_REQUEST_IID: "7", CI_PIPELINE_ID: "300", ORBIT_REUSE_TOKEN: TOKEN, ORBIT_REUSE_API_URL: `http://127.0.0.1:${server.address().port}/api/v4` },
      envFile,
      now: NOW,
      log: (line) => logged.push(String(line)),
      ...extra,
    });
    return { emitted: readFileSync(envFile, "utf8"), logged: logged.join("\n") };
  }

  it("reuse-lookup.mjs gives a chunk no verdict, even with a key in reuse.env and an earlier pass", async () => {
    const { emitted } = await lookupWith();
    expect(emitted).not.toContain(`ORBIT_REUSE_${variableSuffix(CHUNK)}`);
  });

  it("reuse-lookup.mjs does not read the chunk manifest: an unreadable one is not mentioned", async () => {
    const { logged } = await lookupWith({ manifest: join(tmpdir(), "no-such-dir-2128", "chunks-manifest.yml") });
    expect(logged).not.toMatch(/chunk manifest|chunks-manifest/iu);
  });

  it("guard: reuse-lookup.mjs still gives another job its verdict", async () => {
    const { emitted } = await lookupWith();
    expect(emitted).toContain(`ORBIT_REUSE_${variableSuffix(PLAIN)}=9002`);
  });
});

/* ---- G (gate 2). The job token stays out of the chunks' install and tests ---- */

const TOKEN_VARIABLES = ["CI_JOB_TOKEN", "CI_BUILD_TOKEN", "CI_REGISTRY_PASSWORD", "CI_DEPENDENCY_PROXY_PASSWORD", "CI_REPOSITORY_URL"];
const mentionsAllTokens = (line) => TOKEN_VARIABLES.every((name) => new RegExp(`\\b${name}\\b`, "u").test(line));
const mentionsAnyToken = (line) => TOKEN_VARIABLES.some((name) => new RegExp(`\\b${name}\\b`, "u").test(line));

// A small reader of the two files' `script` lists: literal blocks (`- |`), aliases
// (`- *name`, to a literal or to a list), `!reference` and plain items. The
// `!reference [.chunk, before_script]` step is the shared template's `enter`.
function readAnchors(text) {
  const lines = text.split("\n");
  const anchors = new Map();
  lines.forEach((line, at) => {
    const m = /^(\s*)[\w.:-]+:\s*&(\w+)\s*(\|)?\s*(?:#.*)?$/u.exec(line);
    const inline = /^(\s*)[\w.:-]+:\s*&(\w+)\s+([^|#\s][^#]*?)\s*$/u.exec(line);
    if (inline) anchors.set(inline[2], { literal: true, body: [inline[3]] });
    if (!m) return;
    const body = [];
    for (const next of lines.slice(at + 1)) {
      if (next.trim() !== "" && indentOf(next) <= m[1].length && !/^\s*#/u.test(next)) break;
      body.push(next);
    }
    anchors.set(m[2], { literal: m[3] === "|", body });
  });
  return anchors;
}
const dedented = (body) => {
  const real = body.filter((line) => line.trim() !== "");
  const cut = real.length ? Math.min(...real.map(indentOf)) : 0;
  return body.map((line) => line.slice(cut)).join("\n");
};
function itemsOf(body, anchors) {
  const items = [];
  const real = body.filter((line) => line.trim() !== "" && !isComment(line));
  if (!real.length) return items;
  const dash = indentOf(real[0]);
  for (let at = 0; at < body.length; at++) {
    const line = body[at];
    if (line.trim() === "" || isComment(line) || indentOf(line) !== dash || !line.trimStart().startsWith("- ")) continue;
    const rest = line.trimStart().slice(2).trim();
    if (rest === "|" || rest === "|-") {
      const lit = [];
      for (const next of body.slice(at + 1)) {
        if (next.trim() !== "" && indentOf(next) <= dash) break;
        lit.push(next);
      }
      items.push(dedented(lit));
    } else if (rest.startsWith("*")) {
      const anchor = anchors.get(rest.slice(1).replace(/\s+#.*$/u, ""));
      if (!anchor) throw new Error(`no anchor ${rest}`);
      if (anchor.literal) items.push(dedented(anchor.body));
      else items.push(...itemsOf(anchor.body, anchors));
    } else if (rest.startsWith("!reference")) {
      const ref = /\[\s*([^,\s]+)\s*,\s*([^\]\s]+)\s*\]/u.exec(rest);
      items.push({ reference: `${ref[1]} ${ref[2]}` });
    } else items.push(rest.replace(/\s+#.*$/u, ""));
  }
  return items;
}
// The lines under a job's two-space `key:`.
function keyBody(block, key) {
  const lines = block.split("\n");
  const at = lines.findIndex((line) => new RegExp(`^ {2}${key}:`, "u").test(line));
  if (at < 0) return null;
  const body = [];
  for (const next of lines.slice(at + 1)) {
    if (next.trim() !== "" && !isComment(next) && indentOf(next) <= 2) break;
    body.push(next);
  }
  return body;
}
const jobAnchors = readAnchors(jobsText);
const ciAnchors = readAnchors(ciText);
const jobItems = (name, key) => {
  const body = keyBody(jobBlocksOf.get(name), key);
  return body ? itemsOf(body, jobAnchors) : null;
};
// A job's before_script as GitLab resolves it: its own, else its parent's.
const beforeOf = (name) => {
  const own = jobItems(name, "before_script");
  if (own) return own;
  const [parent] = extendsOf(jobBlocksOf.get(name));
  return beforeOf(parent);
};
const kindOf = (name) => {
  for (let at = name; at && jobBlocksOf.has(at); at = extendsOf(jobBlocksOf.get(at))[0]) if ([".chunk_node", ".chunk_docker", ".chunk_integration"].includes(at)) return at;
  return null;
};
const chunkJobNames = [...jobBlocksOf.keys()].filter((name) => !name.startsWith(".") && kindOf(name) !== null);
const variablesOf = (name) => {
  const out = {};
  for (let at = name; at && jobBlocksOf.has(at); at = extendsOf(jobBlocksOf.get(at))[0]) {
    for (const line of keyBody(jobBlocksOf.get(at), "variables") ?? []) {
      const m = /^ {4}([A-Z_]+):\s*"?([^"#\n]*?)"?\s*(?:#.*)?$/u.exec(line);
      if (m && !(m[1] in out)) out[m[1]] = m[2];
    }
  }
  return out;
};

const STUBBED = ["corepack", "pnpm", "node", "npx", "apt-get", "docker", "curl", "jq", "pdftoppm", "su", "chown", "git", "enter-step"];
const stubText = (name) => `#!/bin/sh
s=""
for v in ${TOKEN_VARIABLES.join(" ")}; do
  if eval "[ -n \\"\\\${$v+x}\\" ]"; then s="$s $v"; fi
done
printf '%s|%s\\n' '${name}' "$s" >> "$STUB_LOG"
exit 0
`;

describe("G (gate 2). the job token is unset in every chunk before the install and the tests", () => {
  const scratchDirs = [];
  afterAll(() => {
    for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
  });

  it("finds the three kinds and the chunk jobs", () => {
    expect(new Set(chunkJobNames.map(kindOf))).toEqual(new Set([".chunk_node", ".chunk_docker", ".chunk_integration"]));
    expect(chunkJobNames.length).toBeGreaterThan(20);
  });

  it.each([".chunk_node", ".chunk_docker", ".chunk_integration"])("%s: the template's enter step comes first in the resolved before_script", (kind) => {
    expect(beforeOf(kind)[0]).toEqual({ reference: ".chunk before_script" });
  });

  it.each(chunkJobNames)("%s: all five variables are unset after the enter step and before corepack, pnpm, node, npx or orbit_as_node", (name) => {
    const dir = mkdtempSync(join(tmpdir(), "chunk-token-2128-"));
    scratchDirs.push(dir);
    const bin = join(dir, "bin");
    const work = join(dir, "work");
    mkdirSync(bin);
    mkdirSync(work);
    for (const stub of STUBBED) {
      writeFileSync(join(bin, stub), stubText(stub), { mode: 0o755 });
    }
    const log = join(dir, "log");
    writeFileSync(log, "");
    const items = [...beforeOf(name), ...jobItems(name, "script")];
    // The enter step is the template's, which is not here: a stub that records what it sees.
    const text = items.map((item) => (typeof item === "string" ? item : "enter-step")).join("\n");
    writeFileSync(join(work, "job.sh"), text);
    const env = {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: dir,
      TMPDIR: dir,
      STUB_LOG: log,
      CI_PROJECT_DIR: work,
      COREPACK_HOME: join(dir, ".corepack"),
      CI_JOB_NAME: name,
      CI_JOB_ID: "1",
      CHUNK_PROJECT: "default",
      CHUNK_TEST_IMAGE_BUILT: "true",
      CHUNK_TEST_WORKERS: "2",
      DOCKER_HOST: "tcp://docker:2375",
      POSTGRES_DB: "d",
      POSTGRES_USER: "u",
      POSTGRES_PASSWORD: "p",
      ...variablesOf(name),
      CHUNK_COVERAGE: "false",
      CHUNK_COSIGN: "false",
      CHUNK_WEB_BUILD: "false",
      ...Object.fromEntries(TOKEN_VARIABLES.map((v) => [v, `fake-${v.toLowerCase()}-value`])),
    };
    const result = spawnSync("bash", ["-eo", "pipefail", "job.sh"], { cwd: work, env, encoding: "utf8", timeout: 60_000 });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const seen = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => {
      const [cmd, set] = line.split("|");
      return { cmd, set: set.trim().split(/\s+/u).filter(Boolean) };
    });
    // The enter step ran first and still saw every one of the five.
    expect(seen[0]?.cmd).toBe("enter-step");
    expect(seen[0].set.sort()).toEqual([...TOKEN_VARIABLES].sort());
    const first = seen.findIndex((entry) => ["corepack", "pnpm", "node", "npx", "su"].includes(entry.cmd));
    expect(first, "no install or test command ran").toBeGreaterThan(0);
    // Every command after the enter step, the install and the tests with them, has none.
    for (const entry of seen.slice(1)) expect(entry.set, `${entry.cmd} still has the token`).toEqual([]);
    // The integration chunks run their tests without orbit_as_node.
    const runner = kindOf(name) === ".chunk_integration" ? "pnpm" : "su";
    expect(seen.some((entry) => entry.cmd === runner), `the tests ran through ${runner}`).toBe(true);
  });

  it("no chunk job of ours has an after_script, and none of ours touches the token", () => {
    expect(jobsCode).not.toMatch(/^\s*after_script:/mu);
    for (const name of chunkJobNames) expect(keyBody(jobBlocksOf.get(name), "after_script"), name).toBeNull();
    // Nothing in the jobs file's commands unsets, changes or reads the token.
    const commands = jobsCode.split("\n").filter((line) => mentionsAnyToken(line));
    for (const line of commands) expect(line, "only the one unset line may name the token").toMatch(/^\s*unset\b/u);
  });

  it("the unset is one line in a before_script item, naming all five variables", () => {
    for (const kind of [".chunk_node", ".chunk_docker", ".chunk_integration"]) {
      const lines = beforeOf(kind).filter((item) => typeof item === "string").flatMap((item) => item.split("\n"));
      expect(lines.filter((line) => /^\s*unset\b/u.test(line) && mentionsAllTokens(line)), kind).toHaveLength(1);
    }
  });
});

describe("G (gate 2). fast_coverage unsets the token after the plan and the blob download and before the install", () => {
  const items = itemsOf(keyBody(ciBlocks.get("fast_coverage"), "script"), ciAnchors);
  const lines = items.flatMap((item) => (typeof item === "string" ? item.split("\n") : [`!reference ${item.reference}`])).filter((line) => !isComment(line));
  const at = (pattern) => lines.findIndex((line) => pattern.test(line));
  const unset = lines.findIndex((line) => /^\s*unset\b/u.test(line) && mentionsAllTokens(line));

  it("has one unset line naming all five variables", () => {
    expect(unset).toBeGreaterThanOrEqual(0);
    expect(lines.filter((line) => /^\s*unset\b/u.test(line) && mentionsAnyToken(line))).toHaveLength(1);
  });

  it("the plan and chunk-coverage-blobs.sh come before it", () => {
    const plan = at(/chunks plan --plan/u);
    const blobs = at(/scripts\/ci\/chunk-coverage-blobs\.sh/u);
    expect(plan).toBeGreaterThanOrEqual(0);
    expect(blobs).toBeGreaterThanOrEqual(0);
    expect(unset).toBeGreaterThan(plan);
    expect(unset).toBeGreaterThan(blobs);
  });

  it("it comes before `pnpm install`", () => {
    const install = at(/\bpnpm install\b/u);
    expect(install).toBeGreaterThanOrEqual(0);
    expect(unset).toBeGreaterThanOrEqual(0);
    expect(unset).toBeLessThan(install);
  });

  it("nothing after it names the token", () => {
    expect(unset).toBeGreaterThanOrEqual(0);
    for (const line of lines.slice(unset + 1)) expect(line).not.toMatch(new RegExp(`\\b(?:${TOKEN_VARIABLES.join("|")})\\b`, "u"));
  });
});
