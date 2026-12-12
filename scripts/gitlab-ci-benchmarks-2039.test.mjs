import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { jobBlocks, readCi } from "./test-support/gitlab-ci.mjs";

// #2039 section 5 (owner answer 46): speed benchmarks never run in CI. They
// live under tests/benchmarks/, no Vitest project in a default or CI run
// collects them, and one by-hand script runs them on a quiet host.
// `pocket_measure` measures sizes, not time, and the memory tests measure
// bytes, so both stay.

const root = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const ci = readCi();
const blocks = jobBlocks(ci);
const SPEED_TESTS = [
  "document-kek-rotation-measure.test.ts",
  "document-kept-previews-measure.test.ts",
  "metadata-tier2-measure.test.ts",
];
const SCRIPT = "scripts/dev/run-benchmarks.sh";

// A block's text with comment lines dropped, so prose about the move is not read as a command.
const code = (text) =>
  text
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n");

describe("benchmarks leave CI (#2039 section 5)", () => {
  it("has no launch_timing job", () => {
    expect(blocks.has("launch_timing")).toBe(false);
  });

  it("no job's commands reach tests/benchmarks/, a moved file, or the by-hand script", () => {
    const reached = [];
    for (const [name, text] of blocks) {
      const body = code(text);
      for (const needle of ["tests/benchmarks", "run-benchmarks", "launch-timing", ...SPEED_TESTS]) {
        if (body.includes(needle)) reached.push(`${name}: ${needle}`);
      }
    }
    expect(reached).toEqual([]);
  });

  it("keeps pocket_measure, which measures sizes", () => {
    expect(blocks.has("pocket_measure")).toBe(true);
  });

  it("keeps the memory tests where they are", () => {
    expect(existsSync(root("tests/integration/document-read-memory.test.ts"))).toBe(true);
  });

  for (const file of SPEED_TESTS) {
    it(`${file} lives under tests/benchmarks/ and not under tests/integration/`, () => {
      expect(existsSync(root(`tests/benchmarks/${file}`))).toBe(true);
      expect(existsSync(root(`tests/integration/${file}`))).toBe(false);
    });
  }

  it("the launch-timing Playwright spec is not part of the CI fidelity run's reach", () => {
    expect(existsSync(root("scripts/ci/launch-timing-report.mjs"))).toBe(true);
    expect(code(ci)).not.toContain("pnpm --filter orbit-web launch-timing");
  });
});

describe("Vitest projects leave the benchmarks out", () => {
  const config = readFileSync(root("vitest.config.ts"), "utf8");
  const defaultProject = config.slice(config.indexOf('name: "default"'), config.indexOf('name: "integration"'));
  const integrationProject = config.slice(config.indexOf('name: "integration"'));

  it("the default project excludes tests/benchmarks/", () => {
    const exclude = defaultProject.slice(defaultProject.indexOf("exclude: ["));
    expect(exclude.slice(0, exclude.indexOf("]"))).toMatch(/"tests\/benchmarks\/\*\*"/u);
  });

  it("the integration project's include does not reach tests/benchmarks/", () => {
    const include = integrationProject.match(/include: \[([^\]]*)\]/u);
    expect(include).not.toBeNull();
    expect(include[1]).not.toContain("benchmarks");
    expect(include[1]).toContain("tests/integration/**/*.test.ts");
  });
});

describe("the by-hand entry point", () => {
  it(`${SCRIPT} exists and starts with a shebang`, () => {
    expect(existsSync(root(SCRIPT))).toBe(true);
    const mode = readFileSync(root(SCRIPT), "utf8");
    expect(mode.startsWith("#!")).toBe(true);
  });

  it("runs the launch-timing project, the three files and the report", () => {
    const text = readFileSync(root(SCRIPT), "utf8");
    expect(text).toContain("launch-timing");
    expect(text).toContain("tests/benchmarks");
    expect(text).toContain("launch-timing-report.mjs");
  });

  it("is documented in docs/launch-animation-timings.md as a by-hand, quiet-host run", () => {
    const doc = readFileSync(root("docs/launch-animation-timings.md"), "utf8");
    expect(doc).toContain("scripts/dev/run-benchmarks.sh");
    expect(doc).toMatch(/quiet host/iu);
  });
});
