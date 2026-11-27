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

const blocks = jobBlocks(gitlabCi);
const fast = blocks.get("fast");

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

function jobLaneTags() {
  const tags = laneTags("fast") ?? tagsOf(blocks.get("default") ?? "");
  expect(tags?.length, "the fast job has no tags of its own and .gitlab-ci.yml has no `default:` tags").toBeGreaterThan(0);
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

// The `ORBIT_TEST_WORKERS:` lines of the job's own `variables:` section.
function workerVariableLines() {
  const variables = section(fast, "variables");
  expect(variables, "the fast job has no `variables:` block").not.toBeNull();
  return variables.body.filter((line) => /^ {4}ORBIT_TEST_WORKERS:/u.test(line));
}

// The job's value as the quoted digit string it must be.
function workersValue() {
  const lines = workerVariableLines();
  expect(lines.length, "the fast job's `variables:` block does not set ORBIT_TEST_WORKERS").toBeGreaterThan(0);
  const match = /^ {4}ORBIT_TEST_WORKERS:\s*(?:"(\d+)"|'(\d+)')\s*(?:#.*)?$/u.exec(lines[0]);
  expect(match, `ORBIT_TEST_WORKERS must be a quoted string of digits; got: ${lines[0].trim()}`).not.toBeNull();
  return match[1] ?? match[2];
}

describe("the fast job caps its test workers below its lane's CPUs (#1993)", () => {
  it("the fast job exists (#1993)", () => {
    expect(fast).toBeDefined();
  });

  it("sets ORBIT_TEST_WORKERS once, in the job's own variables, and nowhere as a literal in its script (#1993)", () => {
    expect(workerVariableLines()).toHaveLength(1);
    const script = section(fast, "script");
    expect(script, "the fast job has no script").not.toBeNull();
    const code = script.body.filter((line) => !/^\s*#/u.test(line)).join("\n");
    // A number written beside the name in the script would be a second place
    // for the value: the script only passes `$ORBIT_TEST_WORKERS` through.
    expect(code).not.toMatch(/ORBIT_TEST_WORKERS=["']?\d/u);
    // And one mention of the variable name in the whole job's non-script
    // sections: the definition, not a copy under another key.
    const outsideScript = fast
      .replace(script.body.join("\n"), "")
      .split("\n")
      .filter((line) => !/^\s*#/u.test(line))
      .join("\n");
    expect(outsideScript.match(/ORBIT_TEST_WORKERS/gu) ?? []).toHaveLength(1);
  });

  it("the value is a quoted whole number of at least 1 (#1993)", () => {
    expect(Number(workersValue())).toBeGreaterThanOrEqual(1);
  });

  it("the value is strictly below the CPU count of the lane the job runs on (#1993)", () => {
    const value = Number(workersValue());
    const tags = jobLaneTags();
    const cpus = tags.map((tag) => laneCpus(tag));
    // A job needs every tag its runner carries; the smallest lane is the bound.
    const bound = Math.min(...cpus);
    expect(value, `ORBIT_TEST_WORKERS ${value} must be below ${bound} CPUs (lane ${tags.join(", ")})`).toBeLessThan(bound);
  });

  it("every test-backend.sh command passes the job's value on its command line (#1993)", () => {
    const script = section(fast, "script");
    expect(script, "the fast job has no script").not.toBeNull();
    const calls = script.body.filter((line) => !/^\s*#/u.test(line) && line.includes("scripts/test-backend.sh"));
    expect(calls.length, "no command in the fast job's script runs scripts/test-backend.sh").toBeGreaterThan(0);
    for (const call of calls) {
      const passed = call.indexOf("ORBIT_TEST_WORKERS='$ORBIT_TEST_WORKERS'");
      expect(passed, `this call does not pass ORBIT_TEST_WORKERS='$ORBIT_TEST_WORKERS': ${call.trim()}`).toBeGreaterThanOrEqual(0);
      expect(passed, `ORBIT_TEST_WORKERS must come before the script name: ${call.trim()}`).toBeLessThan(call.indexOf("scripts/test-backend.sh"));
    }
  });

  it("scripts/test-workers.mjs accepts the job's value and returns exactly that many workers (#1993)", () => {
    const value = workersValue();
    expect(testWorkers({ env: { CI: "true", ORBIT_TEST_WORKERS: value } })).toEqual({ maxWorkers: Number(value) });
  });

  it("the fast job's timeout is still 30m (#1993)", () => {
    expect(fast).toMatch(/^ {2}timeout: 30m\s*(?:#.*)?$/mu);
  });
});

describe("docs/testing.md says the fast job sets the worker cap (#1993)", () => {
  const paragraph = testingDoc.split(/\n\s*\n/u).find((text) => text.includes("ORBIT_TEST_WORKERS"));

  it("no longer says CI sets no cap (#1993)", () => {
    expect(testingDoc).not.toMatch(/CI sets no cap/iu);
  });

  it("names ORBIT_TEST_WORKERS together with the fast job in one paragraph (#1993)", () => {
    expect(paragraph, "docs/testing.md has no paragraph naming ORBIT_TEST_WORKERS").toBeDefined();
    expect(paragraph).toMatch(/\bfast\b/u);
    expect(paragraph).toMatch(/\bjob\b/iu);
  });
});
