/**
 * ai/orbit#1741: twelve node chunks move to the `light` runner tag. Written from the
 * specification only, through the generated file (ci/chunks-jobs.yml) and the generator
 * (scripts/ci/chunks-jobs.mjs, run in a throwaway repository):
 *   - exactly the twelve chunks in LIGHT are on `light`; every other node chunk, and any new
 *     one the generator has no lane for, stays on `big`; the docker chunk stays on
 *     `orbit-build`; the integration chunks stay on `light`;
 *   - a light chunk extends `.chunk_node_light`, the others `.chunk_node`; `.chunk_node_light`
 *     extends `.chunk_node` and sets only `tags: [light]`;
 *   - the lane changes nothing else (script anchor, variables, artefact, workers, image,
 *     timeout, retries).
 * The tag of a job is resolved through `extends` (then the file's `default:`), as GitLab does.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "chunks-jobs.mjs");
const REAL_JOBS = readFileSync(join(HERE, "../../ci/chunks-jobs.yml"), "utf8");

const LIGHT = [
  "whole-tree",
  "ci",
  "lib-cli",
  "install-setup",
  "install-undo",
  "install-update-prepare",
  "install-update-forward",
  "repair-steps",
  "repair-update",
  "repair-owner",
  "repair-retire",
  "repair-main",
].map((n) => `test:node:${n}`);

// Top-level keys of a jobs file with the text of each block.
function blocksOf(text) {
  const map = new Map();
  let cur = null;
  for (const line of text.split("\n")) {
    const m = /^("(?:[^"\\]|\\.)*"|[^\s#"][^:]*?):(?=\s|$)/u.exec(line);
    if (m) {
      const name = m[1].startsWith('"') ? JSON.parse(m[1]) : m[1];
      cur = { name, lines: [line] };
      map.set(name, cur);
    } else if (cur) cur.lines.push(line);
  }
  return new Map([...map].map(([k, v]) => [k, v.lines.join("\n")]));
}

const ownTags = (block) => {
  const m = /^ {2}tags:\s*\[([^\]]*)\]/mu.exec(block ?? "");
  return m ? m[1].split(",").map((t) => t.trim().replace(/^["']|["']$/gu, "")).filter(Boolean) : null;
};
const extendsOf = (block) => {
  const inline = /^ {2}extends:\s*\[([^\]]*)\]/mu.exec(block ?? "");
  if (inline) return inline[1].split(",").map((t) => t.trim()).filter(Boolean);
  const one = /^ {2}extends:\s*(\S+)/mu.exec(block ?? "");
  if (one) return [one[1]];
  const list = /^ {2}extends:\s*\n((?: {4}- \S+\n?)+)/mu.exec(block ?? "");
  return list ? [...list[1].matchAll(/- (\S+)/gu)].map((x) => x[1]) : [];
};

/** The tags GitLab gives a job: its own, else the nearest in its `extends` chain, else `default:`. */
function effectiveTags(blocks, name, seen = new Set()) {
  const block = blocks.get(name);
  if (block === undefined || seen.has(name)) return null;
  seen.add(name);
  const own = ownTags(block);
  if (own?.length) return own;
  for (const parent of [...extendsOf(block)].reverse()) {
    const t = effectiveTags(blocks, parent, seen);
    if (t?.length) return t;
  }
  return null;
}
const laneOf = (blocks, name) => effectiveTags(blocks, name) ?? ownTags(blocks.get("default"));

const jobNames = (blocks) => [...blocks.keys()].filter((n) => n.startsWith("test:"));
const nodeNames = (blocks) => jobNames(blocks).filter((n) => n.startsWith("test:node:") && n !== "test:node:docker");
const kindsOf = (blocks, name) => extendsOf(blocks.get(name));

describe("the repository's ci/chunks-jobs.yml (#1741)", () => {
  const blocks = blocksOf(REAL_JOBS);

  it("lists all twelve light chunks as jobs", () => {
    for (const name of LIGHT) expect(blocks.has(name), name).toBe(true);
  });

  it.each(LIGHT)("%s runs on `light` and extends .chunk_node_light", (name) => {
    expect(laneOf(blocks, name)).toEqual(["light"]);
    expect(kindsOf(blocks, name)).toEqual([".chunk_node_light"]);
  });

  it("every other node chunk runs on `big` and extends .chunk_node", () => {
    const others = nodeNames(blocks).filter((n) => !LIGHT.includes(n));
    expect(others.length).toBeGreaterThan(0);
    for (const name of others) {
      expect(laneOf(blocks, name), name).toEqual(["big"]);
      expect(kindsOf(blocks, name), name).toEqual([".chunk_node"]);
    }
  });

  it("exactly the twelve node chunks are on `light`", () => {
    expect(nodeNames(blocks).filter((n) => laneOf(blocks, n)?.[0] === "light").sort()).toEqual([...LIGHT].sort());
  });

  it("test:node:docker stays on orbit-build", () => {
    expect(laneOf(blocks, "test:node:docker")).toEqual(["orbit-build"]);
  });

  it("the integration chunks stay on light", () => {
    const integration = jobNames(blocks).filter((n) => n.startsWith("test:integration:"));
    expect(integration.length).toBeGreaterThan(0);
    for (const name of integration) expect(laneOf(blocks, name), name).toEqual(["light"]);
  });

  it(".chunk_node_light extends .chunk_node and sets only extends, tags and the worker cap 3", () => {
    const block = blocks.get(".chunk_node_light");
    expect(block, ".chunk_node_light").toBeDefined();
    expect(extendsOf(block)).toEqual([".chunk_node"]);
    expect(ownTags(block)).toEqual(["light"]);
    const keys = block.split("\n").filter((l) => /^ {2}[A-Za-z_]+:/u.test(l)).map((l) => /^ {2}([A-Za-z_]+):/u.exec(l)[1]);
    expect(keys.sort()).toEqual(["extends", "tags", "variables"]);
    // The variables hold the cap and nothing else: "3" here, "4" for everything else in the file's top-level variables.
    const vars = (/^ {2}variables:\n((?: {4}\S.*\n?)+)/mu.exec(block)?.[1] ?? "").split("\n").filter(Boolean);
    expect(vars.map((l) => l.trim())).toEqual(['CHUNK_TEST_WORKERS: "3"']);
    const top = (/^variables:\n((?: {2}\S.*\n?)+)/mu.exec(REAL_JOBS)?.[1] ?? "").split("\n");
    expect(top.filter((l) => /^ {2}CHUNK_TEST_WORKERS:/u.test(l)).map((l) => l.trim())).toEqual(['CHUNK_TEST_WORKERS: "4"']);
    // .chunk_node itself still puts nothing on a runner: it takes the base's `big`.
    expect(ownTags(blocks.get(".chunk_node"))).toBeNull();
    expect(laneOf(blocks, ".chunk_node")).toEqual(["big"]);
  });

  it("the lane changes nothing else: every node chunk shares the script anchor and sets no tags, image, timeout or retry of its own", () => {
    for (const name of nodeNames(blocks)) {
      const block = blocks.get(name);
      expect(block, name).toContain("- *chunk_node_run");
      expect(block, name).toMatch(/CHUNK_COVERAGE: "(true|false)"/u);
      expect(block, name).toMatch(/CHUNK_COSIGN: "(true|false)"/u);
      expect(block, `${name} sets the worker cap itself`).not.toContain("CHUNK_TEST_WORKERS");
      for (const key of ["tags", "image", "timeout", "retry", "parallel", "services"]) {
        expect(block, `${name} sets ${key}`).not.toMatch(new RegExp(`^ {2}${key}:`, "mu"));
      }
    }
  });

  it("a light chunk that writes coverage still uploads the coverage artefact, as on big", () => {
    for (const name of LIGHT) {
      const block = blocks.get(name);
      if (/CHUNK_COVERAGE: "true"/u.test(block)) expect(block, name).toMatch(/^ {6}- \.vitest\/blob\/$/mu);
    }
  });
});

describe("the generator (#1741)", () => {
  const roots = [];
  afterAll(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  });

  const VITEST_TEST = 'import { it } from "vitest";\nit("t", () => {});\n';
  const manifest = `version: 1
go_modules: []
test_files:
  - "src/**/*.test.ts"
chunks:
${["ci", "brand-new-1741"]
  .map(
    (n, i) => `  "test:node:${n}":
    tests:
      paths: ["src/c${i}/**/*.test.ts"]
    inputs:
      paths: []
    tools: [node]
    release: true
    max_record_age_days: 25
`,
  )
  .join("")}`;
  const ci = `include:
  - project: ai/agent-infra
    ref: c89ae490e70c1bcece719aefd8714dbdbdfeb9aa
    file: scripts/chunks/ci-template.yml
stages: [fast]
fast_coverage:
  stage: fast
  needs:
    - job: "chunks:run"
      artifacts: false
  variables:
    CHUNK_COVERAGE_BLOBS: "2"
  script:
    - echo coverage
`;

  function generate() {
    const root = mkdtempSync(join(tmpdir(), "chunks-lanes-1741-"));
    roots.push(root);
    const files = {
      "package.json": '{"name":"fx","private":true}\n',
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "src/c0/a.test.ts": VITEST_TEST,
      "src/c1/b.test.ts": VITEST_TEST,
      "ci/chunks-manifest.yml": manifest,
      ".gitlab-ci.yml": ci,
    };
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), c);
    }
    spawnSync("/usr/bin/git", ["init", "-q"], { cwd: root });
    spawnSync("/usr/bin/git", ["add", "-A"], { cwd: root });
    const r = spawnSync("node", [SCRIPT], { cwd: root, encoding: "utf8", timeout: 60000 });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    return blocksOf(readFileSync(join(root, "ci/chunks-jobs.yml"), "utf8"));
  }

  it("puts a listed chunk on light via .chunk_node_light, and an unlisted node chunk on big via .chunk_node", () => {
    const blocks = generate();
    expect(kindsOf(blocks, "test:node:ci")).toEqual([".chunk_node_light"]);
    expect(laneOf(blocks, "test:node:ci")).toEqual(["light"]);
    expect(kindsOf(blocks, "test:node:brand-new-1741")).toEqual([".chunk_node"]);
    expect(laneOf(blocks, "test:node:brand-new-1741")).toEqual(["big"]);
  });

  it("a light chunk differs from a big one only in its `extends:` line, its slug and its tests", () => {
    const blocks = generate();
    const strip = (name) =>
      blocks
        .get(name)
        .split("\n")
        .filter((l, i) => i > 0 && !/^ {2}extends:/u.test(l) && !/CHUNK_SLUG:|^ {6}\S|chunk-test-/u.test(l))
        .join("\n");
    expect(strip("test:node:ci")).toBe(strip("test:node:brand-new-1741"));
  });
});
