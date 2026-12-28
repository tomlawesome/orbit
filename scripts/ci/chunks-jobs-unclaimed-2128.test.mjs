/**
 * scripts/ci/chunks-jobs.mjs, rule 11 of the #2128 addendum (note 90070):
 * `--check` asks Vitest itself which files it collects, in every project of
 * vitest.config.ts except `benchmarks`, and exits 1 naming each one that no
 * chunk's `tests` claims, whether or not `test_files` matches it. If Vitest
 * cannot give the list it exits 2. No vitest.config.ts collects nothing.
 *
 * Real Vitest runs in a throwaway git repository whose node_modules is a
 * symlink to this worktree's. Fixture helpers follow chunks-jobs.test.mjs.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "chunks-jobs.mjs");
const NODE_MODULES = resolve(HERE, "../../node_modules");
const roots = [];

// Each test starts real child processes on a busy shared host.
vi.setConfig({ testTimeout: 110000 });

const TEST = 'import { it } from "vitest";\nit("t", () => {});\n';

const CONFIG = `import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    projects: [
      { test: { name: "default", include: ["src/**/*.test.ts", "extra/**/*.test.ts"] } },
      { test: { name: "integration", include: ["tests/integration/**/*.test.ts"] } },
      { test: { name: "benchmarks", include: ["tests/benchmarks/**/*.test.ts"] } },
    ],
  },
});
`;

const MANIFEST = `version: 1
go_modules: []
test_files:
  - "src/**/*.test.ts"
  - "tests/integration/**/*.test.ts"
chunks:
  "test:node:a":
    tests:
      paths: ["src/a/**/*.test.ts"]
    inputs:
      paths: []
    tools: [node]
    release: true
    max_record_age_days: 25
  "test:integration:x":
    tests:
      paths: ["tests/integration/**/*.test.ts"]
    inputs:
      paths: []
    tools: [node]
    release: true
`;

const CI = `stages: [fast]
fast_coverage:
  stage: fast
  needs:
    - job: "test:node:a"
  variables:
    CHUNK_COVERAGE_BLOBS: "1"
  script:
    - echo coverage
`;

const FILES = {
  "package.json": '{"name":"fx","private":true}\n',
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "vitest.config.ts": CONFIG,
  "src/a/one.test.ts": TEST,
  "tests/integration/db.test.ts": TEST,
  "tests/benchmarks/speed.test.ts": TEST,
};

function fixture({ files = {}, modules = true, manifest = MANIFEST } = {}) {
  const root = mkdtempSync(join(tmpdir(), "chunks-jobs-unclaimed-"));
  roots.push(root);
  const all = { ...FILES, ...files, "ci/chunks-manifest.yml": manifest, ".gitlab-ci.yml": CI };
  for (const [p, c] of Object.entries(all)) {
    if (c === null) continue;
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  if (modules) symlinkSync(NODE_MODULES, join(root, "node_modules"));
  const git = (...a) => spawnSync("/usr/bin/git", a, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("add", "-A", "--", ".", ":!node_modules"); // the generator reads `git ls-files`
  return root;
}

function run(root, ...args) {
  const r = spawnSync("node", [SCRIPT, ...args], { cwd: root, encoding: "utf8", timeout: 110000 });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "", both: (r.stdout ?? "") + (r.stderr ?? "") };
}

/**
 * Write the jobs file from the clean fixture, then add `late` files (a stray
 * test file, a broken config) and run --check, as happens when someone adds
 * a file after the jobs file was generated.
 */
function check({ late = {}, ...opts } = {}) {
  const root = fixture(opts);
  const w = run(root);
  expect(w.code, w.both).toBe(0);
  for (const [p, c] of Object.entries(late)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  spawnSync("/usr/bin/git", ["add", "-A", "--", ".", ":!node_modules"], { cwd: root });
  return run(root, "--check");
}

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("11. Vitest-collected files that no chunk claims", () => {
  it("exits 0 when every collected file is claimed (benchmarks excepted)", () => {
    const r = check();
    expect(r.code, r.both).toBe(0);
  });
  it("exits 1 naming a collected file outside test_files that no chunk claims", () => {
    const r = check({ late: { "extra/lost.test.ts": TEST } });
    expect(r.code, r.both).toBe(1);
    expect(r.both).toContain("extra/lost.test.ts");
  });
  it("exits 1 naming a collected file inside test_files that no chunk claims", () => {
    const r = check({ late: { "src/other/unowned.test.ts": TEST } });
    expect(r.code, r.both).toBe(1);
    expect(r.both).toContain("src/other/unowned.test.ts");
  });
  it("exits 1 naming an unclaimed file of the integration project", () => {
    const late = {
      "vitest.config.ts": CONFIG.replace('"tests/integration/**/*.test.ts"', '"tests/integration/**/*.test.ts", "tests/db-extra/**/*.test.ts"'),
      "tests/db-extra/orphan.test.ts": TEST,
    };
    const r = check({ late });
    expect(r.code, r.both).toBe(1);
    expect(r.both).toContain("tests/db-extra/orphan.test.ts");
  });
  it("exits 1 naming a collected file that matches a chunk's tests but not test_files", () => {
    // `extra/**` is in the chunk's `tests` but not in `test_files`, so no job runs it.
    const manifest = MANIFEST.replace('paths: ["src/a/**/*.test.ts"]', 'paths: ["src/a/**/*.test.ts", "extra/**/*.test.ts"]');
    const r = check({ manifest, late: { "extra/claimed-only.test.ts": TEST } });
    expect(r.code, r.both).toBe(1);
    expect(r.both).toContain("extra/claimed-only.test.ts");
  });
  it("names every unclaimed file, not only the first", () => {
    const r = check({ late: { "extra/lost.test.ts": TEST, "extra/lost2.test.ts": TEST } });
    expect(r.code, r.both).toBe(1);
    expect(r.both).toContain("extra/lost.test.ts");
    expect(r.both).toContain("extra/lost2.test.ts");
  });
  it("ignores files only the benchmarks project collects", () => {
    const r = check({ late: { "tests/benchmarks/more.test.ts": TEST } });
    expect(r.code, r.both).toBe(0);
    expect(r.both).not.toContain("benchmarks");
  });
  it("exits 2 when Vitest cannot load its config (an unread list is not an empty one)", () => {
    const r = check({ late: { "vitest.config.ts": 'throw new Error("config boom");\n' } });
    expect(r.code, r.both).toBe(2);
  });
  it("a repository without vitest.config.ts collects nothing and exits 0", () => {
    const r = check({ files: { "vitest.config.ts": null }, modules: false });
    expect(r.code, r.both).toBe(0);
  });
});
