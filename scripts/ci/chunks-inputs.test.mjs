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
  git("add", "-A"); // the generators read `git ls-files`; a commit is not needed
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

// ---------------------------------------------------------------------------
// Step 4 additions (#2128): rules 9 to 12 of the step-4 specification.
// ---------------------------------------------------------------------------

const CONFIG_WITH_LITERALS = `import { defineConfig } from "vitest/config";
import path from "node:path";
export default defineConfig({
  resolve: { alias: { "@alias": path.resolve(__dirname, "src/aliased") } },
  test: {
    reporters: ["default", "./scripts/my-reporter.mjs"],
    globalSetup: "tests/global-setup.ts",
    setupFiles: ["tests/setup.ts"],
    snapshotSerializers: ["tests/serializer.ts"],
    pool: "forks",
  },
});
`;

describe("9. files the test config names", () => {
  const files = {
    "vitest.config.ts": CONFIG_WITH_LITERALS,
    "scripts/my-reporter.mjs": 'import { rhelp } from "./reporter-helper.mjs";\nexport default rhelp;\n',
    "scripts/reporter-helper.mjs": "export const rhelp = 1;\n",
    "tests/global-setup.ts": 'import "./gs-dep";\n',
    "tests/gs-dep.ts": "export const g = 1;\n",
    "tests/serializer.ts": "export default {};\n",
  };
  it("lists a reporter path written in vitest.config.ts, with its import closure", () => {
    const i = generate(fixture(files));
    expect(i).toContain("scripts/my-reporter.mjs");
    expect(i).toContain("scripts/reporter-helper.mjs");
  });
  it("lists globalSetup and any other option's repository path, with closures", () => {
    const i = generate(fixture(files));
    expect(i).toContain("tests/global-setup.ts");
    expect(i).toContain("tests/gs-dep.ts");
    expect(i).toContain("tests/serializer.ts");
  });
  it("makes them inputs of every chunk", () => {
    const root = fixture(files);
    generate(root);
    for (const chunk of ["chunk-a", "chunk-b"]) {
      const i = inputsOf(root, chunk);
      expect(i, chunk).toContain("scripts/my-reporter.mjs");
      expect(i, chunk).toContain("scripts/reporter-helper.mjs");
      expect(i, chunk).toContain("tests/global-setup.ts");
    }
  });
  it("does not fail on literals that are not repository paths", () => {
    const root = fixture(files);
    expect(run(root).code).toBe(0);
    expect(inputsOf(root, "chunk-a")).not.toContain("forks");
    expect(inputsOf(root, "chunk-a")).not.toContain("default");
  });
  it("--check fails, naming the path, when the reporter is missing from the manifest", () => {
    const root = fixture(files);
    const good = generate(root);
    writeFileSync(
      join(root, "ci/chunks-manifest.yml"),
      manifest({
        "chunk-a": good.filter((p) => p !== "scripts/my-reporter.mjs"),
        "chunk-b": inputsOf(root, "chunk-b"),
      }),
    );
    const r = run(root, "--check");
    expect(r.code).not.toBe(0);
    expect(r.both).toContain("scripts/my-reporter.mjs");
  });
});

describe("10. declared inputs (// chunk-inputs:)", () => {
  const DECL = (line) => ({
    "src/helpers/h2.ts": `${line}\nexport const h2 = 1;\n`,
  });
  const extra = {
    "fixtures/extra/one.txt": "1\n",
    "fixtures/extra/sub/two.txt": "2\n",
    "fixtures/extra/tool.ts": 'import { dep } from "../../src/extra-dep";\nexport const t = dep;\n',
    "src/extra-dep.ts": "export const dep = 1;\n",
    "docs/note.md": "note\n",
    "fixtures/glob/top.txt": "t\n",
    "fixtures/glob/deeper/nested.txt": "n\n",
  };
  it("lists every tracked file a ** pattern matches, for a chunk reaching the declaring file", () => {
    const i = generate(fixture({ ...extra, ...DECL("// chunk-inputs: fixtures/extra/**") }));
    expect(i).toContain("fixtures/extra/one.txt");
    expect(i).toContain("fixtures/extra/sub/two.txt");
    expect(i).toContain("fixtures/extra/tool.ts");
  });
  it("lists the import closure of each matched JavaScript or TypeScript file", () => {
    const i = generate(fixture({ ...extra, ...DECL("// chunk-inputs: fixtures/extra/**") }));
    expect(i).toContain("src/extra-dep.ts");
  });
  it("accepts several space-separated patterns on one line", () => {
    const i = generate(fixture({ ...extra, ...DECL("// chunk-inputs: docs/note.md fixtures/extra/one.txt") }));
    expect(i).toContain("docs/note.md");
    expect(i).toContain("fixtures/extra/one.txt");
  });
  it("a single * does not cross a directory boundary", () => {
    const i = generate(fixture({ ...extra, ...DECL("// chunk-inputs: fixtures/glob/*.txt") }));
    expect(i).toContain("fixtures/glob/top.txt");
    expect(i).not.toContain("fixtures/glob/deeper/nested.txt");
  });
  it("works in a .mjs file and in a test file itself", () => {
    const root = fixture({
      ...extra,
      "src/b.test.ts": BASE["src/b.test.ts"] + "// chunk-inputs: docs/note.md\n",
    });
    generate(root);
    expect(inputsOf(root, "chunk-b")).toContain("docs/note.md");
  });
  it("only chunks that reach the declaring file list the matches", () => {
    const root = fixture({ ...extra, ...DECL("// chunk-inputs: docs/note.md") });
    generate(root);
    expect(inputsOf(root, "chunk-a")).toContain("docs/note.md");
    expect(inputsOf(root, "chunk-b")).not.toContain("docs/note.md");
  });
  it("a declaration in a file no chunk reaches adds nothing", () => {
    const root = fixture({
      ...extra,
      "src/unused.ts": "// chunk-inputs: docs/note.md\nexport const unused = 1;\n",
    });
    generate(root);
    expect(inputsOf(root, "chunk-a")).not.toContain("docs/note.md");
    expect(inputsOf(root, "chunk-b")).not.toContain("docs/note.md");
  });
  it("a pattern that matches no tracked file is an error naming the declaring file and the pattern", () => {
    const root = fixture({ ...extra, ...DECL("// chunk-inputs: docs/note.md nothing/here/**") });
    const before = readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8");
    const r = run(root);
    expect(r.code).not.toBe(0);
    expect(r.both).toContain("src/helpers/h2.ts");
    expect(r.both).toContain("nothing/here/**");
    expect(readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8")).toBe(before);
    const c = run(root, "--check");
    expect(c.code).not.toBe(0);
    expect(c.both).toContain("src/helpers/h2.ts");
    expect(c.both).toContain("nothing/here/**");
  });
  it("--check fails, naming the path, when a declared file is missing from the manifest", () => {
    const root = fixture({ ...extra, ...DECL("// chunk-inputs: docs/note.md") });
    const good = generate(root);
    writeFileSync(
      join(root, "ci/chunks-manifest.yml"),
      manifest({ "chunk-a": good.filter((p) => p !== "docs/note.md"), "chunk-b": inputsOf(root, "chunk-b") }),
    );
    const r = run(root, "--check");
    expect(r.code).not.toBe(0);
    expect(r.both).toContain("docs/note.md");
  });
  it("is deterministic and sorted with declared inputs", () => {
    const root = fixture({ ...extra, ...DECL("// chunk-inputs: fixtures/extra/**") });
    const i = generate(root);
    expect(i).toEqual([...i].sort());
    expect(new Set(i).size).toBe(i.length);
    const first = readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8");
    expect(run(root).code).toBe(0);
    expect(readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8")).toBe(first);
  });
});

describe("11. fail closed on untraceable code loading", () => {
  const cases = {
    "a computed import()": 'const n = "x";\nvoid import(n);\n',
    "a computed require()": 'const n = "x";\nrequire(n);\n',
    "a concatenated import()": 'void import("./p" + "q");\n',
    "a template import() with a substitution": "const n = 1;\nvoid import(`./m${n}`);\n",
  };
  for (const [name, code] of Object.entries(cases)) {
    it(`errors on ${name} in a reached file, naming file and line`, () => {
      const body = "export const h2 = 1;\n" + code;
      const root = fixture({ "src/helpers/h2.ts": body });
      const line = body.split("\n").findIndex((l) => /import\(|require\(/.test(l)) + 1;
      const before = readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8");
      for (const args of [[], ["--check"]]) {
        const r = run(root, ...args);
        expect(r.code, args.join(" ")).not.toBe(0);
        expect(r.both).toContain("src/helpers/h2.ts");
        expect(r.both).toMatch(new RegExp(`(src/helpers/h2\\.ts:${line}\\b|line ${line}\\b)`));
      }
      expect(readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8")).toBe(before);
    });
  }
  it("is not an error in a file that carries a chunk-inputs line", () => {
    const root = fixture({
      "src/helpers/h2.ts": '// chunk-inputs: docs/note.md\nconst n = "x";\nvoid import(n);\nexport const h2 = 1;\n',
      "docs/note.md": "note\n",
    });
    const r = run(root);
    expect(r.code, r.both).toBe(0);
  });
  it("is not an error in a file no chunk reaches", () => {
    const root = fixture({ "src/unused.ts": 'const n = "x";\nvoid import(n);\n' });
    const r = run(root);
    expect(r.code, r.both).toBe(0);
  });
  it("literal import() and require() stay fine", () => {
    const r = run(fixture());
    expect(r.code, r.both).toBe(0);
  });
});

describe("12. --why names the declaring file", () => {
  const files = {
    "docs/note.md": "note\n",
    "fixtures/extra/tool.ts": 'import { dep } from "../../src/extra-dep";\nexport const t = dep;\n',
    "src/extra-dep.ts": "export const dep = 1;\n",
    "src/helpers/h2.ts": "// chunk-inputs: docs/note.md fixtures/extra/tool.ts\nexport const h2 = 1;\n",
  };
  it("names the declaring file, the chunk and the chain for a declared path", () => {
    const root = fixture(files);
    generate(root);
    const r = run(root, "--why", "docs/note.md");
    expect(r.code, r.both).toBe(0);
    expect(r.both).toContain("chunk-a");
    expect(r.both).not.toContain("chunk-b");
    expect(r.out).toContain("src/helpers/h2.ts");
    expect(r.out.indexOf("src/a.test.ts")).toBeLessThan(r.out.indexOf("src/helpers/h2.ts"));
  });
  it("names the declaring file for a file reached through a declared file's closure", () => {
    const root = fixture(files);
    generate(root);
    const r = run(root, "--why", "src/extra-dep.ts");
    expect(r.code, r.both).toBe(0);
    expect(r.out).toContain("src/helpers/h2.ts");
    expect(r.out).toContain("fixtures/extra/tool.ts");
  });
});

describe("13. rule numbers in the script's comments", () => {
  const text = readFileSync(SCRIPT, "utf8");
  const lines = text.split("\n");
  const firstImport = lines.findIndex((l) => l.startsWith("import "));
  const header = lines.slice(0, firstImport);
  const body = lines.slice(firstImport).join("\n");

  // A definition is `//  6. text` or `// 10. text`.
  const defs = [];
  for (const line of header) {
    const m = /^\/\/\s*(\d+)\.\s+/.exec(line);
    if (m) defs.push({ n: Number(m[1]) });
  }
  // The text of each definition, kept apart from the next.
  const defText = new Map();
  {
    let cur = null;
    for (const line of header) {
      const m = /^\/\/\s*(\d+)\.\s+(.*)$/.exec(line);
      if (m) {
        cur = Number(m[1]);
        defText.set(cur, `${defText.get(cur) ?? ""} ${m[2]}`);
      } else if (cur !== null && /^\/\/\s+\S/.test(line)) {
        defText.set(cur, `${defText.get(cur)} ${line.slice(2).trim()}`);
      } else cur = null;
    }
  }

  const cited = (src) => {
    const out = [];
    for (const m of src.matchAll(/\b[Rr]ules?\s+(\d+(?:\s*(?:,|and|to)\s*\d+)*)/g)) {
      const nums = m[1].split(/\s*(?:,|and|to)\s*/).map(Number);
      if (/\bto\b/.test(m[1])) {
        for (let n = nums[0]; n <= nums[1]; n++) out.push(n);
      } else out.push(...nums);
    }
    return out;
  };

  it("finds the header and its definitions", () => {
    expect(firstImport).toBeGreaterThan(0);
    expect(defs.length).toBeGreaterThan(0);
  });
  it("defines every rule number that a comment cites", () => {
    const defined = new Set(defs.map((d) => d.n));
    const missing = [...new Set(cited(text))].filter((n) => !defined.has(n));
    expect(missing).toEqual([]);
  });
  it("finds at least five rule citations in the body", () => {
    expect(cited(body).length).toBeGreaterThanOrEqual(5);
  });
  it("defines no number twice, and the numbers rise", () => {
    const nums = defs.map((d) => d.n);
    expect(new Set(nums).size).toBe(nums.length);
    for (let i = 1; i < nums.length; i++) expect(nums[i]).toBeGreaterThan(nums[i - 1]);
  });
  it("defines exactly the expected numbers", () => {
    expect(defs.map((d) => d.n)).toEqual([1, 2, 3, 4, 5, 10, 11, 13, 14, 15, 16, 17, 18, 19, 20]);
  });
  it.each([
    [10, "chunk-inputs:"],
    [11, "import()"],
    [15, "pnpm run"],
    [18, "chunks-jobs.yml"],
    [19, "pnpm install"],
    [20, "CLI bundle"],
  ])("rule %i mentions %s", (n, word) => {
    expect(defText.get(n) ?? "").toContain(word);
  });
});

// #2181: every coverage chunk carries `max_record_age_days` in the manifest, a hand-kept key like `tools`
// and `release`. Regenerating the inputs must leave it exactly where it is, wherever the author put it,
// and `--check` must not call a manifest with it out of date.
describe("#2181: max_record_age_days survives a regeneration", () => {
  const KEY = "    max_record_age_days: 25\n";
  const withKey = (where) => {
    const root = fixture();
    const file = join(root, "ci/chunks-manifest.yml");
    let text = readFileSync(file, "utf8");
    const chunkA = text.indexOf('  "chunk-a":');
    const chunkB = text.indexOf('  "chunk-b":');
    const a = text.slice(chunkA, chunkB);
    const patched = {
      "before inputs": a.replace("    inputs:\n", `${KEY}    inputs:\n`),
      "right after inputs": a.replace("    tools: [node]\n", `${KEY}    tools: [node]\n`),
      "last in the chunk": a.replace("    release: true\n", `    release: true\n${KEY}`),
    }[where];
    expect(patched, where).not.toBe(a);
    text = text.slice(0, chunkA) + patched + text.slice(chunkB);
    writeFileSync(file, text);
    return { root, file };
  };

  for (const where of ["before inputs", "right after inputs", "last in the chunk"]) {
    it(`a key ${where} is kept, once, and the inputs are still written`, () => {
      const { root, file } = withKey(where);
      const before = readFileSync(file, "utf8");
      expect(run(root).code).toBe(0);
      const after = readFileSync(file, "utf8");
      expect(after.split("max_record_age_days: 25").length - 1).toBe(1);
      // chunk-a keeps its key; chunk-b never got one
      const a = after.slice(after.indexOf('  "chunk-a":'), after.indexOf('  "chunk-b":'));
      expect(a).toContain(KEY);
      expect(after.slice(after.indexOf('  "chunk-b":'))).not.toContain("max_record_age_days");
      // everything that is not an inputs block is byte for byte what it was
      const strip = (t) => t.replace(/ {4}inputs:\n {6}paths:.*\n(?: {8}- .*\n)*/g, "");
      expect(strip(after)).toBe(strip(before));
      expect(inputsOf(root, "chunk-a").length).toBeGreaterThan(0);
    });
    it(`--check is green on a regenerated manifest with the key ${where}, `, () => {
      const { root } = withKey(where);
      expect(run(root).code).toBe(0);
      const r = run(root, "--check");
      expect(r.code, r.both).toBe(0);
    });
  }
});
