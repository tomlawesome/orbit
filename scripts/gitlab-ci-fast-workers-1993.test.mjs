import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { testWorkers } from "./test-workers.mjs";
import { jobBlocks } from "./test-support/gitlab-ci.mjs";

// #1993: the `fast` job took every CPU its runner gave it, so timing-sensitive
// tests timed out. The job must set ORBIT_TEST_WORKERS once, in its own
// `variables:`, strictly below the CPU count of the lane it runs on, and pass
// it to every test-backend.sh call (`su` is not relied on to carry exported
// variables). The value is never hard-coded here: the bound is derived from
// the job's tags and the runners table in docs/quality-strategy.md.
//
// Textual parsing, as the other gitlab-ci tests do: no YAML library is a
// dependency. The job's own keys sit at two spaces.
const gitlabCi = readFileSync(new URL("../.gitlab-ci.yml", import.meta.url), "utf8");
const qualityStrategy = readFileSync(new URL("../docs/quality-strategy.md", import.meta.url), "utf8");
const testingDoc = readFileSync(new URL("../docs/testing.md", import.meta.url), "utf8");

// #2128: `fast` is the node chunk jobs, and the docker half of the old `fast_docker` run is
// the docker chunk, in ci/chunks-jobs.yml. The kinds share `.orbit_chunk` (stage, tags, timeout,
// variables) and set one cap, CHUNK_TEST_WORKERS, in the file's own top-level `variables:`.
const chunksCi = readFileSync(new URL("../ci/chunks-jobs.yml", import.meta.url), "utf8");
const blocks = jobBlocks(`${gitlabCi}\n${chunksCi}`);
const fast = blocks.get(".orbit_chunk");
const chunkVariables = blocks.get("variables");
// The chunk kinds that run Vitest workers, and their runner-script anchors. A node
// chunk on the light lane (#1741) has fewer CPUs under the same worker cap.
const capped = [
  { kind: ".chunk_node", runner: "node_run" },
  { kind: ".chunk_node_light", runner: "node_run" },
  { kind: ".chunk_docker", runner: "docker_run" },
];
// The lines of a chunk script anchor (`  node_run: &chunk_node_run`) as written.
function runnerLines(anchor) {
  const lines = blocks.get(".chunk_scripts").split("\n");
  const start = lines.findIndex((line) => new RegExp(`^ {2}${anchor}:`, "u").test(line));
  expect(start, `no ${anchor} in .chunk_scripts`).toBeGreaterThan(-1);
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/u.test(line)) break;
    body.push(line);
  }
  return body;
}

// The lines of a section of a block: those after a `  key:` line at two
// spaces, up to the next two-space key (or the end of the block).
function section(block, key) {
  const lines = block.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^ {2}${key}:(\\s|$)`, "u").test(line));
  if (start < 0) return null;
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/u.test(line) && !line.startsWith("  #")) break;
    body.push(line);
  }
  return { head: lines[start], body };
}

// The tag names in a block's own `tags:`, inline `[a, b]` or a block list.
function tagsOf(block) {
  const found = section(block, "tags");
  if (!found) return null;
  const inline = /^ {2}tags:\s*\[([^\]]*)\]/u.exec(found.head);
  if (inline) return inline[1].split(",").map((tag) => tag.trim().replace(/^["']|["']$/gu, "")).filter(Boolean);
  return found.body.map((line) => /^ {4}- (\S+)/u.exec(line)?.[1]).filter(Boolean);
}

// The names a block `extends:`, inline name, inline list or block list.
function extendsOf(block) {
  const found = section(block, "extends");
  if (!found) return [];
  const list = /^ {2}extends:\s*\[([^\]]*)\]/u.exec(found.head);
  if (list) return list[1].split(",").map((name) => name.trim()).filter(Boolean);
  const one = /^ {2}extends:\s*(\S+)/u.exec(found.head);
  if (one) return [one[1]];
  return found.body.map((line) => /^ {4}- (\S+)/u.exec(line)?.[1]).filter(Boolean);
}

// The tags a job runs with: its own, else its `extends:` chain's, else the
// `default:` block's (how GitLab resolves them for this file).
function laneTags(name, seen = new Set()) {
  const block = blocks.get(name);
  if (block === undefined || seen.has(name)) return null;
  seen.add(name);
  const own = tagsOf(block);
  if (own?.length) return own;
  for (const parent of extendsOf(block)) {
    const inherited = laneTags(parent, seen);
    if (inherited?.length) return inherited;
  }
  return null;
}

function jobLaneTags(kind) {
  const tags = laneTags(kind) ?? tagsOf(blocks.get("default") ?? "");
  expect(tags?.length, `${kind} has no tags of its own and no \`default:\` tags`).toBeGreaterThan(0);
  return tags;
}

// CPU count of a lane from the runners table in docs/quality-strategy.md: the
// row whose first cell starts with the tag in backticks, and the first
// "<n> CPUs" figure in the cells after it.
function laneCpus(tag) {
  const row = qualityStrategy.split("\n").find((line) => line.startsWith("|") && new RegExp(`^\\|\\s*\`${tag}\``, "u").test(line));
  expect(row, `docs/quality-strategy.md runners table has no row for lane tag \`${tag}\``).toBeDefined();
  const cells = row.split("|").slice(2);
  const figure = cells.map((cell) => /(\d+)\s*CPUs?\b/u.exec(cell)?.[1]).find((n) => n !== undefined);
  expect(figure, `docs/quality-strategy.md runners table row for lane \`${tag}\` has no "N CPUs" figure`).toBeDefined();
  return Number(figure);
}

// The `CHUNK_TEST_WORKERS:` lines of the chunk file's top-level `variables:` section.
function workerVariableLines() {
  expect(chunkVariables, "ci/chunks-jobs.yml has no top-level `variables:` block").toBeDefined();
  return chunkVariables.split("\n").filter((line) => /^ {2}CHUNK_TEST_WORKERS:/u.test(line));
}

// The value as the quoted digit string it must be.
function workersValue() {
  const lines = workerVariableLines();
  expect(lines.length, "the chunk file's `variables:` block does not set CHUNK_TEST_WORKERS").toBeGreaterThan(0);
  const match = /^ {2}CHUNK_TEST_WORKERS:\s*(?:"(\d+)"|'(\d+)')\s*(?:#.*)?$/u.exec(lines[0]);
  expect(match, `CHUNK_TEST_WORKERS must be a quoted string of digits; got: ${lines[0].trim()}`).not.toBeNull();
  return match[1] ?? match[2];
}

// The cap a job really gets: its own `variables:`, else its `extends:` chain's, else the file's top-level value.
function capOwn(name) {
  const block = blocks.get(name);
  const found = block && section(block, "variables");
  const line = found?.body.find((l) => /^ {4}CHUNK_TEST_WORKERS:/u.test(l));
  if (!line) return null;
  const m = /^ {4}CHUNK_TEST_WORKERS:\s*(?:"(\d+)"|'(\d+)')\s*(?:#.*)?$/u.exec(line);
  expect(m, `${name}: CHUNK_TEST_WORKERS must be a quoted string of digits; got: ${line.trim()}`).not.toBeNull();
  return m[1] ?? m[2];
}
function chainCap(name, seen = new Set()) {
  if (seen.has(name) || !blocks.has(name)) return null;
  seen.add(name);
  const own = capOwn(name);
  if (own !== null) return own;
  for (const parent of [...extendsOf(blocks.get(name))].reverse()) {
    const inherited = chainCap(parent, seen);
    if (inherited !== null) return inherited;
  }
  return null;
}
const effectiveCap = (name) => chainCap(name) ?? workersValue();
const cappedKinds = [".chunk_node", ".chunk_node_light", ".chunk_docker"];

describe("the node and docker chunks cap their test workers below their lane's CPUs (#1993, #2128)", () => {
  it("the chunk template exists (#1993)", () => {
    expect(fast).toBeDefined();
    expect(blocks.get(".chunk_node")).toBeDefined();
    expect(blocks.get(".chunk_docker")).toBeDefined();
  });

  it("sets CHUNK_TEST_WORKERS in two places only: the chunk file's variables, and `.chunk_node_light`; and nowhere as a literal in a script (#1993, #1741)", () => {
    expect(workerVariableLines()).toHaveLength(1);
    for (const { runner } of capped) {
      const code = runnerLines(runner).filter((line) => !/^\s*#/u.test(line)).join("\n");
      // A number written beside the name would be a second place for the value:
      // the scripts only pass `$CHUNK_TEST_WORKERS` through.
      expect(code, runner).not.toMatch(/ORBIT_TEST_WORKERS=["']?\d/u);
      expect(code, runner).not.toMatch(/CHUNK_TEST_WORKERS=["']?\d/u);
    }
    // And no chunk job or template sets it again under its own variables, but the one override of the light lane.
    const light = blocks.get(".chunk_node_light") ?? "";
    const isSetting = (line) => !/^\s*#/u.test(line) && /CHUNK_TEST_WORKERS:/u.test(line);
    const elsewhere = chunksCi.replace(chunkVariables, "").replace(light, "").split("\n").filter(isSetting);
    expect(elsewhere).toEqual([]);
    expect(light.split("\n").filter(isSetting), ".chunk_node_light sets it exactly once").toHaveLength(1);
  });

  it("the file's value is a quoted whole number of at least 1, and each kind's own cap is too (#1993)", () => {
    expect(Number(workersValue())).toBeGreaterThanOrEqual(1);
    for (const kind of cappedKinds) expect(Number(effectiveCap(kind)), kind).toBeGreaterThanOrEqual(1);
  });

  for (const kind of cappedKinds) {
    it(`the cap ${kind} really gets is strictly below the CPU count of the lane it runs on (#1993, #1741)`, () => {
      const value = Number(effectiveCap(kind));
      const tags = jobLaneTags(kind);
      const cpus = tags.map((tag) => laneCpus(tag));
      // A job needs every tag its runner carries; the smallest lane is the bound.
      const bound = Math.min(...cpus);
      expect(value, `${kind}: CHUNK_TEST_WORKERS ${value} must be below ${bound} CPUs (lane ${tags.join(", ")})`).toBeLessThan(bound);
    });
  }

  it("a chunk on the light lane stays below 4 workers: the lane may shrink to 4 CPUs (ai/agent-infra#170)", () => {
    expect(jobLaneTags(".chunk_node_light")).toEqual(["light"]);
    expect(Number(effectiveCap(".chunk_node_light"))).toBeLessThan(4);
  });

  it("every Vitest command of a node or docker chunk passes the value on its command line (#1993)", () => {
    for (const { runner } of capped) {
      const lines = runnerLines(runner).filter((line) => !/^\s*#/u.test(line));
      const calls = lines.filter((line) => line.includes("pnpm exec vitest run"));
      expect(calls.length, `no command in ${runner} runs Vitest`).toBeGreaterThan(0);
      for (const call of calls) {
        // The node chunk builds its environment in `chunk_env` on the line before; the docker chunk spells it out.
        const direct = call.indexOf("ORBIT_TEST_WORKERS='$CHUNK_TEST_WORKERS'");
        if (direct >= 0) {
          expect(direct, `ORBIT_TEST_WORKERS must come before vitest: ${call.trim()}`).toBeLessThan(call.indexOf("pnpm exec vitest run"));
          continue;
        }
        expect(call, `this call does not pass the cap: ${call.trim()}`).toMatch(/\$chunk_env pnpm exec vitest run/u);
        const defined = lines.find((line) => /^\s*chunk_env="/u.test(line));
        expect(defined, `${runner} defines chunk_env`).toContain("ORBIT_TEST_WORKERS='$CHUNK_TEST_WORKERS'");
      }
    }
  });

  it("scripts/test-workers.mjs accepts the job's value and returns exactly that many workers (#1993)", () => {
    const value = workersValue();
    expect(testWorkers({ env: { CI: "true", ORBIT_TEST_WORKERS: value } })).toEqual({ maxWorkers: Number(value) });
  });

  it("the node chunks' timeout is still 30m (#1993)", () => {
    expect(fast).toMatch(/^ {2}timeout: 30m\s*(?:#.*)?$/mu);
  });
});

describe("docs/testing.md says the chunk jobs set the worker cap (#1993, #2128)", () => {
  const paragraph = testingDoc.split(/\n\s*\n/u).find((text) => text.includes("ORBIT_TEST_WORKERS"));

  it("no longer says CI sets no cap (#1993)", () => {
    expect(testingDoc).not.toMatch(/CI sets no cap/iu);
  });

  it("names ORBIT_TEST_WORKERS together with the chunk jobs in one paragraph (#1993, #2128)", () => {
    expect(paragraph, "docs/testing.md has no paragraph naming ORBIT_TEST_WORKERS").toBeDefined();
    expect(paragraph).toMatch(/\bchunk jobs?\b/iu);
    expect(paragraph).toMatch(/\bCHUNK_TEST_WORKERS\b/u);
  });
});
