/**
 * scripts/ci/chunks-inputs.mjs (ai/orbit#2128): generates each chunk's
 * `inputs.paths` in ci/chunks-manifest.yml. Written from the specification
 * alone (numbered points 1 to 8 in the comments), before reading the script.
 *
 * A missing input is the dangerous error (a stale pass), so the `--check` and
 * unresolvable-import tests are the heart of this file.
 *
 * Drives the real script as a child process with the working directory set to
 * a throwaway fixture repository. The script has no documented way to be
 * pointed at another root, so the working directory is the only lever used.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "chunks-inputs.mjs");
const roots = [];

const BASE = {
  "package.json": '{"name":"fx","private":true}\n',
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "tsconfig.json": JSON.stringify({
    compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["src/lib/*"] } },
  }),
  "vitest.config.ts": `import { defineConfig } from "vitest/config";
import path from "node:path";
export default defineConfig({
  resolve: { alias: { "@alias": path.resolve(__dirname, "src/aliased") } },
  test: { setupFiles: ["tests/setup.ts"] },
});
`,
  "tests/setup.ts": 'import "./setup-helper";\n',
  "tests/setup-helper.ts": "export const s = 1;\n",
  "src/a.test.ts": `import { it } from "vitest";
import { h1 } from "./helpers/h1";
import { libThing } from "@lib/thing";
import { aliased } from "@alias/mod";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
export * from "./reexp";
const req = require("./req");
it("a", async () => {
  await import("./dyn");
  readFileSync("fixtures/data.json");
  spawnSync("node", ["scripts/tool.mjs"]);
  const dir = "fixtures/dir";
  readFileSync(dir + "/x");
  void [h1, libThing, aliased, req];
});
`,
  "src/helpers/h1.ts": 'import { h2 } from "./h2";\nexport const h1 = h2;\n',
  "src/helpers/h2.ts": 'import { readFileSync } from "node:fs";\nexport const h2 = () => readFileSync("fixtures/deep.txt");\n',
  "src/lib/thing.ts": "export const libThing = 1;\n",
  "src/aliased/mod.ts": "export const aliased = 1;\n",
  "src/reexp.ts": "export const r = 1;\n",
  "src/req.js": "module.exports = 1;\n",
  "src/dyn.ts": "export const d = 1;\n",
  "fixtures/data.json": "{}\n",
  "fixtures/deep.txt": "deep\n",
  "fixtures/dir/one.txt": "1\n",
  "fixtures/dir/two.txt": "2\n",
  "scripts/tool.mjs": "console.log(1);\n",
  "src/b.test.ts": `import { it } from "vitest";
import { bonly } from "./bonly";
it("b", () => void bonly);
`,
  "src/bonly.ts": "export const bonly = 1;\n",
  "src/unused.ts": "export const unused = 1;\n",
};

function manifest(inputsByChunk) {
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
${chunk("chunk-a", "src/a.test.ts")}${chunk("chunk-b", "src/b.test.ts")}`;
}

function fixture(files = {}, inputsByChunk) {
  const root = mkdtempSync(join(tmpdir(), "chunks-inputs-"));
  roots.push(root);
  const all = { ...BASE, ...files, "ci/chunks-manifest.yml": manifest(inputsByChunk) };
  for (const [p, c] of Object.entries(all)) {
    if (c === null) continue;
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  const git = (...a) => spawnSync("/usr/bin/git", a, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "fx");
  return root;
}

function run(root, ...args) {
  const r = spawnSync("node", [SCRIPT, ...args], { cwd: root, encoding: "utf8", timeout: 60000 });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "", both: (r.stdout ?? "") + (r.stderr ?? "") };
}

/** The `inputs.paths` list of a chunk read back from the manifest on disk. */
function inputsOf(root, chunk) {
  const text = readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8");
  const start = text.indexOf(`"${chunk}":`);
  const rest = text.slice(start);
  const m = /inputs:\s*\n\s*paths:([^\n]*)\n((?:\s+- .*\n?)*)/.exec(rest);
  if (!m) return [];
  return [...m[2].matchAll(/- "?([^"\n]+)"?/g)].map((x) => x[1]);
}

/** Generate in place and return a chunk's inputs. */
function generate(root, chunk = "chunk-a") {
  const r = run(root);
  expect(r.code, r.both).toBe(0);
  return inputsOf(root, chunk);
}

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("1. import closure", () => {
  it("lists the chunk's test files", () => {
    expect(generate(fixture())).toContain("src/a.test.ts");
  });
  it("follows relative static imports transitively", () => {
    const i = generate(fixture());
    expect(i).toContain("src/helpers/h1.ts");
    expect(i).toContain("src/helpers/h2.ts");
  });
  it("follows export ... from", () => {
    expect(generate(fixture())).toContain("src/reexp.ts");
  });
  it("follows require() with a literal string", () => {
    expect(generate(fixture())).toContain("src/req.js");
  });
  it("follows import() with a literal string", () => {
    expect(generate(fixture())).toContain("src/dyn.ts");
  });
  it("follows tsconfig paths aliases", () => {
    expect(generate(fixture())).toContain("src/lib/thing.ts");
  });
  it("follows vitest.config.ts resolve.alias entries", () => {
    expect(generate(fixture())).toContain("src/aliased/mod.ts");
  });
  it("does not list node_modules packages file by file", () => {
    const i = generate(fixture({ "node_modules/somepkg/index.js": "module.exports=1;\n" }));
    expect(i.some((p) => p.startsWith("node_modules/"))).toBe(false);
    expect(i).not.toContain("vitest");
  });
});

describe("2. files read or run", () => {
  it("lists a literal fixture path read by a test", () => {
    expect(generate(fixture())).toContain("fixtures/data.json");
  });
  it("lists a literal path read in a transitively imported module", () => {
    expect(generate(fixture())).toContain("fixtures/deep.txt");
  });
  it("lists a spawned script", () => {
    expect(generate(fixture())).toContain("scripts/tool.mjs");
  });
  it("lists a literal directory whole", () => {
    const i = generate(fixture());
    expect(i.some((p) => p === "fixtures/dir/" || p === "fixtures/dir" || p.startsWith("fixtures/dir/"))).toBe(true);
  });
});

describe("3. shared config", () => {
  for (const chunk of ["chunk-a", "chunk-b"]) {
    it(`${chunk} lists package.json, the lockfile, vitest.config.ts and tsconfig.json`, () => {
      const i = generate(fixture(), chunk);
      for (const p of ["package.json", "pnpm-lock.yaml", "vitest.config.ts", "tsconfig.json"]) {
        expect(i).toContain(p);
      }
    });
    it(`${chunk} lists the setup file and its import closure`, () => {
      const i = generate(fixture(), chunk);
      expect(i).toContain("tests/setup.ts");
      expect(i).toContain("tests/setup-helper.ts");
    });
  }
});

describe("4. only what a chunk uses", () => {
  it("a file reached only from chunk A is not an input of chunk B", () => {
    const root = fixture();
    expect(generate(root, "chunk-b")).not.toContain("src/helpers/h1.ts");
    const b = inputsOf(root, "chunk-b");
    expect(b).toContain("src/bonly.ts");
    for (const p of ["src/reexp.ts", "src/dyn.ts", "fixtures/data.json", "scripts/tool.mjs", "src/a.test.ts"]) {
      expect(b).not.toContain(p);
    }
    expect(inputsOf(root, "chunk-a")).not.toContain("src/bonly.ts");
  });
  it("a file nothing imports is in no chunk", () => {
    const root = fixture();
    generate(root);
    expect(inputsOf(root, "chunk-a")).not.toContain("src/unused.ts");
    expect(inputsOf(root, "chunk-b")).not.toContain("src/unused.ts");
  });
  it("changing a chunk-A-only file leaves chunk B's inputs unchanged", () => {
    const root = fixture();
    generate(root);
    const before = inputsOf(root, "chunk-b");
    writeFileSync(join(root, "src/helpers/h2.ts"), 'import "../lib/thing";\nexport const h2 = () => 2;\n');
    generate(root);
    expect(inputsOf(root, "chunk-b")).toEqual(before);
  });
});

describe("5. deterministic", () => {
  it("two runs give a byte-identical manifest", () => {
    const root = fixture();
    expect(run(root).code).toBe(0);
    const first = readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8");
    expect(run(root).code).toBe(0);
    expect(readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8")).toBe(first);
  });
  it("paths are repository-relative, sorted and without duplicates", () => {
    const root = fixture();
    const i = generate(root);
    expect(i.length).toBeGreaterThan(0);
    expect(i.every((p) => !p.startsWith("/") && !p.startsWith("./") && !p.includes(".."))).toBe(true);
    expect(new Set(i).size).toBe(i.length);
    expect(i).toEqual([...i].sort());
  });
  it("a path reached twice is listed once", () => {
    const root = fixture({
      "src/a.test.ts": BASE["src/a.test.ts"] + 'import "./helpers/h2";\nimport "./helpers/h2.ts";\n',
    });
    const i = generate(root);
    expect(i.filter((p) => p === "src/helpers/h2.ts")).toHaveLength(1);
  });
});

describe("6. --check", () => {
  it("exits 0 when the manifest matches what would be generated", () => {
    const root = fixture();
    generate(root);
    const r = run(root, "--check");
    expect(r.code, r.both).toBe(0);
  });
  it("exits non-zero naming chunk and path when an input is MISSING", () => {
    const root = fixture();
    const good = generate(root);
    const without = good.filter((p) => p !== "src/helpers/h2.ts");
    expect(without.length).toBe(good.length - 1);
    writeFileSync(
      join(root, "ci/chunks-manifest.yml"),
      manifest({ "chunk-a": without, "chunk-b": inputsOf(root, "chunk-b") }),
    );
    const r = run(root, "--check");
    expect(r.code).not.toBe(0);
    expect(r.both).toContain("chunk-a");
    expect(r.both).toContain("src/helpers/h2.ts");
  });
  it("fails when a whole chunk's inputs are empty (nothing generated yet)", () => {
    const root = fixture();
    const r = run(root, "--check");
    expect(r.code).not.toBe(0);
    expect(r.both).toContain("chunk-a");
  });
  it("fails when a dynamically imported file is dropped from the manifest", () => {
    const root = fixture();
    const good = generate(root);
    writeFileSync(
      join(root, "ci/chunks-manifest.yml"),
      manifest({ "chunk-a": good.filter((p) => p !== "src/dyn.ts"), "chunk-b": inputsOf(root, "chunk-b") }),
    );
    const r = run(root, "--check");
    expect(r.code).not.toBe(0);
    expect(r.both).toContain("src/dyn.ts");
  });
  it("fails when a read fixture is dropped from the manifest", () => {
    const root = fixture();
    const good = generate(root);
    writeFileSync(
      join(root, "ci/chunks-manifest.yml"),
      manifest({ "chunk-a": good.filter((p) => p !== "fixtures/data.json"), "chunk-b": inputsOf(root, "chunk-b") }),
    );
    const r = run(root, "--check");
    expect(r.code).not.toBe(0);
    expect(r.both).toContain("fixtures/data.json");
  });
  it("fails when the lockfile is dropped from the manifest", () => {
    const root = fixture();
    const good = generate(root);
    writeFileSync(
      join(root, "ci/chunks-manifest.yml"),
      manifest({ "chunk-a": good.filter((p) => p !== "pnpm-lock.yaml"), "chunk-b": inputsOf(root, "chunk-b") }),
    );
    const r = run(root, "--check");
    expect(r.code).not.toBe(0);
    expect(r.both).toContain("pnpm-lock.yaml");
  });
  it("exits non-zero naming chunk and path when an input is EXTRA", () => {
    const root = fixture();
    const good = generate(root);
    writeFileSync(
      join(root, "ci/chunks-manifest.yml"),
      manifest({ "chunk-a": [...good, "src/unused.ts"].sort(), "chunk-b": inputsOf(root, "chunk-b") }),
    );
    const r = run(root, "--check");
    expect(r.code).not.toBe(0);
    expect(r.both).toContain("chunk-a");
    expect(r.both).toContain("src/unused.ts");
  });
  it("fails when a source file gains an import after generation", () => {
    const root = fixture();
    generate(root);
    writeFileSync(join(root, "src/helpers/h2.ts"), BASE["src/helpers/h2.ts"] + 'import "../unused";\n');
    const r = run(root, "--check");
    expect(r.code).not.toBe(0);
    expect(r.both).toContain("src/unused.ts");
  });
  it("does not rewrite the manifest", () => {
    const root = fixture();
    const before = readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8");
    run(root, "--check");
    expect(readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8")).toBe(before);
  });
});

describe("7. fail closed on unresolvable imports", () => {
  const cases = {
    "a relative specifier to a missing file": 'import "./does-not-exist";\n',
    "a tsconfig alias to a missing file": 'import "@lib/missing";\n',
    "a vitest alias to a missing file": 'import "@alias/missing";\n',
    "a bare package that is not installed": 'import "no-such-package-xyz";\n',
    "a literal require() of a missing file": 'require("./nope");\n',
    "a literal import() of a missing file": 'void import("./nope");\n',
    "an export ... from a missing file": 'export * from "./nope";\n',
  };
  for (const [name, line] of Object.entries(cases)) {
    it(`exits non-zero for ${name}, naming importer and specifier`, () => {
      const root = fixture({ "src/b.test.ts": BASE["src/b.test.ts"] + line });
      const spec = /["'](.+?)["']/.exec(line)[1];
      const gen = run(root);
      expect(gen.code).not.toBe(0);
      expect(gen.both).toContain("src/b.test.ts");
      expect(gen.both).toContain(spec);
      const chk = run(root, "--check");
      expect(chk.code).not.toBe(0);
      expect(chk.both).toContain("src/b.test.ts");
      expect(chk.both).toContain(spec);
    });
  }
  it("fails when the unresolvable import is deep in the closure", () => {
    const root = fixture({ "src/helpers/h2.ts": 'import "./gone";\nexport const h2 = 1;\n' });
    const r = run(root);
    expect(r.code).not.toBe(0);
    expect(r.both).toContain("src/helpers/h2.ts");
    expect(r.both).toContain("./gone");
  });
  it("does not rewrite the manifest when it fails", () => {
    const root = fixture({ "src/b.test.ts": BASE["src/b.test.ts"] + 'import "./nope";\n' });
    const before = readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8");
    expect(run(root).code).not.toBe(0);
    expect(readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8")).toBe(before);
  });
});

describe("8. --why", () => {
  it("prints the chunk and the chain of files that led to the path", () => {
    const root = fixture();
    generate(root);
    const r = run(root, "--why", "src/helpers/h2.ts");
    expect(r.code, r.both).toBe(0);
    expect(r.both).toContain("chunk-a");
    expect(r.both).not.toContain("chunk-b");
    const out = r.out;
    expect(out).toContain("src/a.test.ts");
    expect(out).toContain("src/helpers/h1.ts");
    expect(out.indexOf("src/a.test.ts")).toBeLessThan(out.indexOf("src/helpers/h1.ts"));
    expect(out.indexOf("src/helpers/h1.ts")).toBeLessThan(out.lastIndexOf("src/helpers/h2.ts"));
  });
  it("names every chunk that lists a shared path", () => {
    const root = fixture();
    generate(root);
    const r = run(root, "--why", "package.json");
    expect(r.both).toContain("chunk-a");
    expect(r.both).toContain("chunk-b");
  });
});
