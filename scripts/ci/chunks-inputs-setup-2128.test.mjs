/**
 * scripts/ci/chunks-inputs.mjs, #2128 amendments: rule 13 (test titles name
 * nothing), rule 19 (what `pnpm install` reads) and rule 20 (the CLI bundle
 * the default project's globalSetup builds). Written from the specification
 * alone. Drives the real script as a child process in a throwaway git
 * repository (`git init` and `git add` only), as chunks-inputs-trace-2128.test.mjs.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "chunks-inputs.mjs");
const roots = [];

// Each test starts real child processes on a busy shared host.
vi.setConfig({ testTimeout: 110000 });

const HEAD = `import { it, test, describe, suite } from "vitest";
import { readFileSync } from "node:fs";
`;
const aTest = (body) => `${HEAD}${body}\nit("a", () => {});\n`;

const BASE = {
  "package.json": '{"name":"fx","private":true}\n',
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "tsconfig.json": "{}\n",
  "vitest.config.ts": 'import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: {} });\n',
  "src/a.test.ts": aTest(""),
  "src/b.test.ts": 'import { it } from "vitest";\nit("b", () => {});\n',
  "fixtures/q.txt": "q\n",
  "fixtures/m.txt": "m\n",
  "fixtures/long.txt": "l\n",
  "fixtures/d.json": "{}\n",
  "fixtures/e.json": "{}\n",
};

function manifest(inputsByChunk, names = ["chunk-a", "chunk-b"]) {
  const tests = ["src/a.test.ts", "src/b.test.ts"];
  const chunk = (name, test) => {
    const ins = inputsByChunk?.[name];
    const block = ins ? ins.map((p) => `        - "${p}"`).join("\n") : "";
    return `  "${name}":
    tests:
      paths: ["${test}"]
    inputs:
      paths:${ins && ins.length ? "\n" + block : " []"}
    tools: [node]
    release: true
`;
  };
  return `version: 1
go_modules: []
test_files:
  - "src/**/*.test.ts"
chunks:
${names.map((n, i) => chunk(n, tests[i])).join("")}`;
}

function fixture(files = {}, inputsByChunk, names) {
  const root = mkdtempSync(join(tmpdir(), "chunks-inputs-setup-"));
  roots.push(root);
  const all = { ...BASE, ...files, "ci/chunks-manifest.yml": manifest(inputsByChunk, names) };
  for (const [p, c] of Object.entries(all)) {
    if (c === null) continue;
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  const git = (...a) => spawnSync("/usr/bin/git", a, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  return root;
}

function run(root, ...args) {
  const r = spawnSync("node", [SCRIPT, ...args], { cwd: root, encoding: "utf8", timeout: 60000 });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "", both: (r.stdout ?? "") + (r.stderr ?? "") };
}

function inputsOf(root, chunk) {
  const text = readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8");
  const rest = text.slice(text.indexOf(`"${chunk}":`));
  const m = /inputs:\s*\n\s*paths:([^\n]*)\n((?:\s+- .*\n?)*)/.exec(rest);
  if (!m) return [];
  return [...m[2].matchAll(/- "?([^"\n]+)"?/g)].map((x) => x[1]);
}

function generate(root, chunk = "chunk-a") {
  const r = run(root);
  expect(r.code, r.both).toBe(0);
  return inputsOf(root, chunk);
}

const inputsFor = (body, files = {}) => generate(fixture({ "src/a.test.ts": aTest(body), ...files }));

/** Generate, drop `path` from `chunk`'s manifest entry, and check that `--check` exits 1 naming it. */
function expectCheckCatches(files, path, chunk = "chunk-a", names) {
  const root = fixture(files, undefined, names);
  const all = names ?? ["chunk-a", "chunk-b"];
  const good = generate(root, chunk);
  expect(good).toContain(path);
  const ins = Object.fromEntries(all.map((n) => [n, inputsOf(root, n)]));
  ins[chunk] = good.filter((p) => p !== path);
  writeFileSync(join(root, "ci/chunks-manifest.yml"), manifest(ins, all));
  const r = run(root, "--check");
  expect(r.code, r.both).toBe(1);
  expect(r.both).toContain(chunk);
  expect(r.both).toContain(path);
}

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("13 (amended). test titles are not paths", () => {
  const TITLED = { "fixtures/q.txt": "q\n" };
  for (const block of ["it", "test", "describe", "suite"]) {
    it(`${block}: a title with a path in it is not an input`, () => {
      expect(inputsFor(`${block}("reads fixtures/q.txt here", () => {});`, TITLED)).not.toContain("fixtures/q.txt");
    });
  }
  it("a title that is only a path is not an input", () => {
    expect(inputsFor('it("fixtures/q.txt", () => {});')).not.toContain("fixtures/q.txt");
  });
  it("a template literal title is not an input", () => {
    const i = inputsFor("const n = 1;\nit(`reads fixtures/q.txt for ${n}`, () => {});");
    expect(i).not.toContain("fixtures/q.txt");
  });
  for (const mod of ["it.skip", "it.only", "it.todo", "describe.skip", "test.concurrent"]) {
    it(`${mod}: a title is not an input`, () => {
      expect(inputsFor(`${mod}("reads fixtures/q.txt here", () => {});`)).not.toContain("fixtures/q.txt");
    });
  }
  it("describe.each(table)(title): the title is not an input", () => {
    expect(inputsFor('describe.each([1, 2])("reads fixtures/q.txt %s", () => {});')).not.toContain("fixtures/q.txt");
  });
  it("it.runIf(cond)(title): the title is not an input", () => {
    expect(inputsFor('it.runIf(true)("reads fixtures/q.txt here", () => {});')).not.toContain("fixtures/q.txt");
  });
  it("a path in the block body is still found", () => {
    const i = inputsFor('it("title", () => { readFileSync("fixtures/m.txt"); });');
    expect(i).toContain("fixtures/m.txt");
  });
  it("a path in the body of describe.each(table)(title) is still found", () => {
    const i = inputsFor('describe.each([1])("title %s", () => { readFileSync("fixtures/m.txt"); });');
    expect(i).toContain("fixtures/m.txt");
  });
  it("a path in the each table is still found", () => {
    const i = inputsFor('it.each([["fixtures/d.json"]])("reads fixtures/q.txt %s", (f) => {});');
    expect(i).toContain("fixtures/d.json");
    expect(i).not.toContain("fixtures/q.txt");
  });
  it("a path in a string passed to some other function is still found", () => {
    const i = inputsFor('function load(p) { return p; }\nload("fixtures/long.txt");\nit("title", () => {});');
    expect(i).toContain("fixtures/long.txt");
  });
  it("a path in a command string passed to another function in the body is still found", () => {
    const i = inputsFor('function sh(p) { return p; }\nit("title", () => { sh("cat fixtures/m.txt now"); });');
    expect(i).toContain("fixtures/m.txt");
  });
  it("a second argument is still read", () => {
    const i = inputsFor('it("title fixtures/q.txt", { timeout: 5, tag: "fixtures/e.json" }, () => {});');
    expect(i).toContain("fixtures/e.json");
    expect(i).not.toContain("fixtures/q.txt");
  });
  it("a string that is not a block title is still read when it has spaces", () => {
    expect(inputsFor('console.log("see fixtures/q.txt now");')).toContain("fixtures/q.txt");
  });
});

const WS = "packages:\n  - 'packages/*'\n";
const INSTALL = {
  "pnpm-workspace.yaml": WS,
  "package.json": JSON.stringify({
    name: "fx",
    private: true,
    scripts: { preinstall: "node scripts/guard-install.mjs", build: "node scripts/not-install.mjs" },
  }),
  "scripts/guard-install.mjs": 'import "./guard-lib.mjs";\n',
  "scripts/guard-lib.mjs": "export const g = 1;\n",
  "scripts/not-install.mjs": "export const n = 1;\n",
  "packages/p1/package.json": JSON.stringify({ name: "p1", scripts: { postinstall: "node setup.mjs" } }),
  "packages/p1/setup.mjs": "export const s = 1;\n",
  "packages/p2/package.json": JSON.stringify({ name: "p2" }),
  "other/package.json": JSON.stringify({ name: "other", scripts: { postinstall: "node hook.mjs" } }),
  "other/hook.mjs": "export const h = 1;\n",
};

describe("19. install inputs", () => {
  it("lists the root preinstall script", () => {
    expect(generate(fixture(INSTALL))).toContain("scripts/guard-install.mjs");
  });
  it("follows the preinstall script through its own import", () => {
    expect(generate(fixture(INSTALL))).toContain("scripts/guard-lib.mjs");
  });
  it("lists a workspace package's package.json and its install-time script", () => {
    const i = generate(fixture(INSTALL));
    expect(i).toContain("packages/p1/package.json");
    expect(i).toContain("packages/p1/setup.mjs");
  });
  it("lists a workspace package that has no install script", () => {
    expect(generate(fixture(INSTALL))).toContain("packages/p2/package.json");
  });
  it("does not list a script that is not install-time", () => {
    expect(generate(fixture(INSTALL))).not.toContain("scripts/not-install.mjs");
  });
  it("lists every chunk's install inputs, not only chunk-a's", () => {
    expect(generate(fixture(INSTALL), "chunk-b")).toContain("scripts/guard-install.mjs");
  });
  it("does not list a package.json outside the workspace, nor its script", () => {
    const i = generate(fixture(INSTALL));
    expect(i).not.toContain("other/package.json");
    expect(i).not.toContain("other/hook.mjs");
  });
  for (const f of ["prepare", "preprepare", "postprepare", "install"]) {
    it(`reads a workspace package's ${f} script`, () => {
      const files = { ...INSTALL, "packages/p2/package.json": JSON.stringify({ name: "p2", scripts: { [f]: "node run.mjs" } }), "packages/p2/run.mjs": "export const r = 1;\n" };
      expect(generate(fixture(files))).toContain("packages/p2/run.mjs");
    });
  }
  it("lists .npmrc, .pnpmfile.cjs and .pnpmfile.mjs when tracked", () => {
    const i = generate(fixture({ ...INSTALL, ".npmrc": "a=b\n", ".pnpmfile.cjs": "module.exports = {};\n", ".pnpmfile.mjs": "export default {};\n" }));
    for (const p of [".npmrc", ".pnpmfile.cjs", ".pnpmfile.mjs"]) expect(i).toContain(p);
  });
  it("lists a patch file named under patchedDependencies when tracked", () => {
    const pkg = JSON.stringify({ name: "fx", private: true, pnpm: { patchedDependencies: { "left-pad-1.0.0": "patches/left-pad-1.0.0.patch" } } });
    const i = generate(fixture({ "package.json": pkg, "patches/left-pad-1.0.0.patch": "diff\n" }));
    expect(i).toContain("patches/left-pad-1.0.0.patch");
  });
  it("lists a patch file named under patchedDependencies in pnpm-workspace.yaml when tracked", () => {
    const ws = 'packages:\n  - "."\npatchedDependencies:\n  "left-pad@1.0.0": patches/left-pad-1.0.0.patch\n';
    const i = generate(fixture({ "pnpm-workspace.yaml": ws, "patches/left-pad-1.0.0.patch": "diff\n" }));
    expect(i).toContain("patches/left-pad-1.0.0.patch");
  });
  it("is not an error when .npmrc, the pnpmfiles and a named patch file are absent", () => {
    const pkg = JSON.stringify({ name: "fx", private: true, pnpm: { patchedDependencies: { "left-pad-1.0.0": "patches/missing.patch" } } });
    const root = fixture({ ...INSTALL, "package.json": pkg });
    const r = run(root);
    expect(r.code, r.both).toBe(0);
    const i = inputsOf(root, "chunk-a");
    expect(i).not.toContain(".npmrc");
    expect(i).not.toContain("patches/missing.patch");
  });
  it("--why names the package.json that led to the preinstall script", () => {
    const root = fixture(INSTALL);
    generate(root);
    const r = run(root, "--why", "scripts/guard-install.mjs");
    expect(r.code, r.both).toBe(0);
    expect(r.out).toContain("chunk-a");
    expect(r.out).toContain("package.json -> scripts/guard-install.mjs");
  });
  it("--why names a workspace package's package.json for its install script", () => {
    const root = fixture(INSTALL);
    generate(root);
    const r = run(root, "--why", "packages/p1/setup.mjs");
    expect(r.code, r.both).toBe(0);
    expect(r.out).toContain("packages/p1/package.json");
  });
  it("--check exits 1 naming the preinstall script when the manifest lacks it", () => {
    expectCheckCatches(INSTALL, "scripts/guard-install.mjs");
  });
  it("--check exits 1 naming a workspace install script when the manifest lacks it", () => {
    expectCheckCatches(INSTALL, "packages/p1/setup.mjs");
  });
});

const BUNDLE = {
  "scripts/bundle-orbit-cli.mjs": 'import "./bundle-helper.mjs";\n',
  "scripts/bundle-helper.mjs": "export const bh = 1;\n",
  "src/cli/orbit.ts": 'import { h } from "./helper.ts";\nexport const o = h;\n',
  "src/cli/helper.ts": "export const h = 1;\n",
};
const NODE_AND_INTEGRATION = ["test:node:server", "test:integration:x"];

describe("20. CLI bundle", () => {
  it("a node chunk that never names the bundle lists the bundle files and what orbit.ts imports", () => {
    const i = generate(fixture(BUNDLE, undefined, NODE_AND_INTEGRATION), "test:node:server");
    for (const p of ["scripts/bundle-orbit-cli.mjs", "scripts/bundle-helper.mjs", "src/cli/orbit.ts", "src/cli/helper.ts"]) {
      expect(i).toContain(p);
    }
  });
  it("an integration chunk does not list them", () => {
    const i = generate(fixture(BUNDLE, undefined, NODE_AND_INTEGRATION), "test:integration:x");
    for (const p of ["scripts/bundle-orbit-cli.mjs", "src/cli/orbit.ts", "src/cli/helper.ts"]) {
      expect(i).not.toContain(p);
    }
  });
  it("a repository without the files is fine and lists none", () => {
    const root = fixture({}, undefined, NODE_AND_INTEGRATION);
    const r = run(root);
    expect(r.code, r.both).toBe(0);
    const i = inputsOf(root, "test:node:server");
    expect(i).not.toContain("scripts/bundle-orbit-cli.mjs");
    expect(i).not.toContain("src/cli/orbit.ts");
  });
  it("a repository with only one of the two files is fine", () => {
    const root = fixture({ "src/cli/orbit.ts": "export const o = 1;\n" }, undefined, NODE_AND_INTEGRATION);
    expect(run(root).code).toBe(0);
  });
  it("--check exits 1 naming the bundle script when a node chunk's manifest lacks it", () => {
    expectCheckCatches(BUNDLE, "scripts/bundle-orbit-cli.mjs", "test:node:server", NODE_AND_INTEGRATION);
  });
});
