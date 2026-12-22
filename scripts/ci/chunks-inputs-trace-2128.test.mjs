/**
 * scripts/ci/chunks-inputs.mjs, rules 13 to 18 of the #2128 addendum (notes
 * 90070 and 90116): the cases where the generator under-declared. Written from
 * the specification alone. A missing input is the dangerous error (a stale
 * pass), so most groups end with a `--check` test that drops the newly found
 * path from the manifest and expects exit 1 naming it.
 *
 * Drives the real script as a child process in a throwaway git repository
 * (`git init` and `git add` only). Fixture helpers follow chunks-inputs.test.mjs.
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

const HEAD = `import { it } from "vitest";
import { readFileSync } from "node:fs";
import { execSync, spawnSync, spawn } from "node:child_process";
`;
/** A chunk-a test file: the usual imports, then `body`. */
const aTest = (body) => `${HEAD}${body}\nit("a", () => {});\n`;

const BASE = {
  "package.json": '{"name":"fx","private":true}\n',
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "tsconfig.json": "{}\n",
  "vitest.config.ts": 'import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: {} });\n',
  "src/a.test.ts": aTest(""),
  "src/b.test.ts": 'import { it } from "vitest";\nit("b", () => {});\n',
  "scripts/x.mjs": 'import "./y.mjs";\n',
  "scripts/y.mjs": "export const y = 1;\n",
  "fixtures/q.txt": "q\n",
  "fixtures/m.txt": "m\n",
  "fixtures/long.txt": "l\n",
  "fixtures/d.json": "{}\n",
  "cfg/app.json": "{}\n",
  "docs/note.md": "note\n",
  "docs/orphan.md": "named by nothing\n",
};

function manifest(inputsByChunk, testsByChunk = {}) {
  const chunk = (name, test) => {
    const ins = inputsByChunk?.[name];
    const block = ins ? ins.map((p) => `        - "${p}"`).join("\n") : "";
    return `  "${name}":
    tests:
      paths: [${(testsByChunk[name] ?? [test]).map((t) => `"${t}"`).join(", ")}]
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
  const root = mkdtempSync(join(tmpdir(), "chunks-inputs-trace-"));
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

/** Fixture with chunk-a's test body replaced; returns chunk-a's generated inputs. */
const inputsFor = (body, files = {}, chunk = "chunk-a") => generate(fixture({ "src/a.test.ts": aTest(body), ...files }), chunk);

/** Generate, drop `path` from chunk-a's manifest entry, and check that `--check` exits 1 naming it. */
function expectCheckCatches(files, path) {
  const root = fixture(files);
  const good = generate(root);
  expect(good).toContain(path);
  writeFileSync(
    join(root, "ci/chunks-manifest.yml"),
    manifest({ "chunk-a": good.filter((p) => p !== path), "chunk-b": inputsOf(root, "chunk-b") }),
  );
  const r = run(root, "--check");
  expect(r.code, r.both).toBe(1);
  expect(r.both).toContain("chunk-a");
  expect(r.both).toContain(path);
}

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("13. literals with spaces", () => {
  it("follows a script named inside a command string (exec)", () => {
    const i = inputsFor('execSync("node scripts/x.mjs --flag");');
    expect(i).toContain("scripts/x.mjs");
    expect(i).toContain("scripts/y.mjs");
  });
  it("takes in the part after = of a --name=path word", () => {
    expect(inputsFor('execSync("node scripts/x.mjs --config=cfg/app.json");')).toContain("cfg/app.json");
  });
  it("takes in the part after = of a NAME=path word", () => {
    expect(inputsFor('execSync("DATA=fixtures/d.json node scripts/x.mjs");')).toContain("fixtures/d.json");
  });
  it("drops quotes around a word", () => {
    const i = inputsFor(`execSync("cat 'fixtures/q.txt' \\"fixtures/m.txt\\"");`);
    expect(i).toContain("fixtures/q.txt");
    expect(i).toContain("fixtures/m.txt");
  });
  it("handles a literal that spans several lines", () => {
    const i = inputsFor("execSync(`echo hi\n  node scripts/x.mjs\n  fixtures/m.txt\n`);");
    expect(i).toContain("scripts/x.mjs");
    expect(i).toContain("fixtures/m.txt");
  });
  it("handles a literal longer than 200 characters", () => {
    const filler = "word ".repeat(60);
    const lit = `echo ${filler}fixtures/long.txt`;
    expect(lit.length).toBeGreaterThan(200);
    expect(inputsFor(`execSync("${lit}");`)).toContain("fixtures/long.txt");
  });
  it("lists nothing for words that name no tracked file", () => {
    const i = inputsFor('execSync("echo hello world nothing/here.txt");');
    expect(i).not.toContain("docs/orphan.md");
    expect(i).not.toContain("nothing/here.txt");
  });
  it("--check exits 1 naming a path found only by this rule when it is dropped", () => {
    expectCheckCatches({ "src/a.test.ts": aTest('execSync("node scripts/x.mjs --config=cfg/app.json");') }, "cfg/app.json");
  });
});

describe("13 (added). a path with a line number", () => {
  const code = { "libl/t.ts": 'import "./t-dep";\n', "libl/t-dep.ts": "export {};\n" };
  it("lists a tracked file named as path.ext:14", () => {
    expect(inputsFor('readFileSync("docs/ln1.md:14");', { "docs/ln1.md": "x\n" })).toContain("docs/ln1.md");
  });
  it("lists a tracked file named as path.ts:14:3", () => {
    expect(inputsFor('readFileSync("docs/ln2.txt:14:3");', { "docs/ln2.txt": "x\n" })).toContain("docs/ln2.txt");
  });
  it("follows a code file named with a line number", () => {
    const i = inputsFor('readFileSync("libl/t.ts:14");', code);
    expect(i).toContain("libl/t.ts");
    expect(i).toContain("libl/t-dep.ts");
  });
  it("lists it inside a longer literal with spaces and closing punctuation", () => {
    const i = inputsFor('execSync("see docs/ln3.md:14, then stop");', { "docs/ln3.md": "x\n" });
    expect(i).toContain("docs/ln3.md");
  });
  it("lists it after = in a --name=path:N word", () => {
    expect(inputsFor('execSync("tool --file=docs/ln4.md:14");', { "docs/ln4.md": "x\n" })).toContain("docs/ln4.md");
  });
  it("a line-numbered word whose path is not tracked lists nothing extra and is no error", () => {
    const i = inputsFor('execSync("see nothing/here.ts:14 and nothing/there.md:9:2");');
    expect(i).not.toContain("nothing/here.ts");
    expect(i).not.toContain("docs/orphan.md");
  });
  it("a tracked file whose own name ends in :<digits> is still listed", () => {
    expect(inputsFor('readFileSync("docs/odd:14");', { "docs/odd:14": "x\n" })).toContain("docs/odd:14");
  });
  it("--check exits 1 naming a path found only by its line-number form when it is dropped", () => {
    expectCheckCatches({ "src/a.test.ts": aTest('readFileSync("docs/ln5.md:14");'), "docs/ln5.md": "x\n" }, "docs/ln5.md");
  });
});

describe("14. templates with ${...}", () => {
  const web = { "web/x.js": 'import "./dep.js";\n', "web/dep.js": "export const d = 1;\n" };
  it("leading ${root}web/x.js (no slash) stands for the repository root", () => {
    const i = inputsFor("const root = process.cwd() + '/';\nreadFileSync(`${root}web/x.js`);", web);
    expect(i).toContain("web/x.js");
    expect(i).toContain("web/dep.js");
  });
  it("leading ${root}/web/x.js (with a slash)", () => {
    expect(inputsFor("const root = process.cwd();\nreadFileSync(`${root}/web/x.js`);", web)).toContain("web/x.js");
  });
  it("leading ${process.cwd()}/web/x.js", () => {
    expect(inputsFor("readFileSync(`${process.cwd()}/web/x.js`);", web)).toContain("web/x.js");
  });
  it("a call with a space inside the substitution does not split the word", () => {
    expect(inputsFor("readFileSync(`${resolve(a, b)}/web/x.js`);", web)).toContain("web/x.js");
  });
  it("a later substitution takes every tracked file below the directory, slashes included", () => {
    const i = inputsFor("const PAGE = 'p';\nreadFileSync(`${process.cwd()}/web/src/${PAGE}`);", {
      "web/src/page.svelte": "p\n",
      "web/src/deep/er/q.js": 'import "../../../lib/z.js";\n',
      "web/lib/z.js": "export const z = 1;\n",
      "web/other/r.txt": "r\n",
    });
    expect(i).toContain("web/src/page.svelte");
    expect(i).toContain("web/src/deep/er/q.js");
    expect(i).not.toContain("web/other/r.txt");
    // the word does not end in a code extension: listed only, not followed
    expect(i).not.toContain("web/lib/z.js");
  });
  it("prefix and suffix: a-${n}.json takes every such .json and nothing else", () => {
    const i = inputsFor("const n = 1;\nreadFileSync(`tests/fixtures/a-${n}.json`);", {
      "tests/fixtures/a-1.json": "{}\n",
      "tests/fixtures/a-two.json": "{}\n",
      "tests/fixtures/a-sub/z.json": "{}\n",
      "tests/fixtures/a-1.txt": "x\n",
      "tests/fixtures/b-1.json": "{}\n",
    });
    expect(i).toContain("tests/fixtures/a-1.json");
    expect(i).toContain("tests/fixtures/a-two.json");
    expect(i).toContain("tests/fixtures/a-sub/z.json");
    expect(i).not.toContain("tests/fixtures/a-1.txt");
    expect(i).not.toContain("tests/fixtures/b-1.json");
  });
  it("a match is followed when the word ends in a code extension", () => {
    const i = inputsFor("const n = 1;\nspawnSync('node', [`gen/run-${n}.mjs`]);", {
      "gen/run-a.mjs": 'import "../lib/dep.mjs";\n',
      "gen/run-b.mjs": "export {};\n",
      "gen/run-a.txt": "t\n",
      "lib/dep.mjs": "export const dep = 1;\n",
    });
    expect(i).toContain("gen/run-a.mjs");
    expect(i).toContain("gen/run-b.mjs");
    expect(i).toContain("lib/dep.mjs");
    expect(i).not.toContain("gen/run-a.txt");
  });
  it("a match is followed when the word ends in .sh", () => {
    const i = inputsFor("const n = 1;\nexecSync(`sh gen/step-${n}.sh`);", {
      "gen/step-a.sh": "#!/bin/sh\nnode lib/viash.mjs\n",
      "lib/viash.mjs": "export {};\n",
    });
    expect(i).toContain("gen/step-a.sh");
    expect(i).toContain("lib/viash.mjs");
  });
  it("no constant text (${a}/${b}) is a computed read: ignored, not an error", () => {
    const root = fixture({ "src/a.test.ts": aTest("const a = 1, b = 2;\nreadFileSync(`${a}/${b}`);") });
    const clean = fixture();
    expect(generate(root)).toEqual(generate(clean));
  });
  it("text before the substitution without a slash is ignored", () => {
    const i = inputsFor("const n = 1;\nreadFileSync(`fixtures${n}.json`);");
    expect(i).not.toContain("fixtures/d.json");
  });
  it("text before the substitution that names no tracked directory is ignored", () => {
    const i = inputsFor("const n = 1;\nreadFileSync(`nodir/${n}.json`);");
    expect(i.some((p) => p.startsWith("nodir/"))).toBe(false);
  });
  it("--check exits 1 naming a path found only through a template when it is dropped", () => {
    expectCheckCatches({ "src/a.test.ts": aTest("readFileSync(`${process.cwd()}/web/x.js`);"), ...web }, "web/x.js");
  });
});

describe("15. package scripts", () => {
  const pkg = JSON.stringify({
    name: "fx",
    private: true,
    scripts: {
      build: "node scripts/build.mjs",
      prebuild: "node scripts/pre.mjs",
      postbuild: "node scripts/post.mjs",
      chain: "pnpm run build",
      test: "node scripts/t.mjs",
      lintall: "eslint .",
      typecheck: "tsc --noEmit",
    },
  });
  const webPkg = JSON.stringify({ name: "web", scripts: { wbuild: "vite build", wnode: "node build/w.mjs" } });
  const FILES = {
    "package.json": pkg,
    "scripts/build.mjs": 'import "../lib/build-dep.mjs";\n',
    "scripts/pre.mjs": "export {};\n",
    "scripts/post.mjs": "export {};\n",
    "scripts/t.mjs": "export {};\n",
    "lib/build-dep.mjs": "export const bd = 1;\n",
    "web/package.json": webPkg,
    "web/build/w.mjs": 'import "./w2.mjs";\n',
    "web/build/w2.mjs": "export {};\n",
    "web/src/app.css": "a{}\n",
    "web/other.txt": "o\n",
  };
  const withFiles = (body, extra = {}) => ({ ...FILES, "src/a.test.ts": aTest(body), ...extra });
  const ownFiles = (i) => [i.includes("scripts/build.mjs"), i.includes("lib/build-dep.mjs")];

  describe("each spelling, as one string", () => {
    for (const cmd of ["pnpm run build", "pnpm build", "npm run build"]) {
      it(`"${cmd}" follows the script's files`, () => {
        const i = generate(fixture(withFiles(`execSync("${cmd}");`)));
        expect(ownFiles(i)).toEqual([true, true]);
      });
    }
    it('"npm test" runs the script named test', () => {
      expect(generate(fixture(withFiles('execSync("npm test");')))).toContain("scripts/t.mjs");
    });
  });
  describe("argv form", () => {
    const argv = {
      'spawnSync("pnpm", ["run", "build"])': "pnpm run",
      'spawn("pnpm", ["build"])': "pnpm bare",
      'spawnSync("npm", ["run", "build"])': "npm run",
    };
    for (const call of Object.keys(argv)) {
      it(`${call} follows the script's files`, () => {
        expect(ownFiles(generate(fixture(withFiles(`${call};`))))).toEqual([true, true]);
      });
    }
    it('spawnSync("npm", ["test"]) runs the script named test', () => {
      expect(generate(fixture(withFiles('spawnSync("npm", ["test"]);')))).toContain("scripts/t.mjs");
    });
    it("options between the tool and the verb in argv form", () => {
      const i = generate(fixture(withFiles('spawnSync("pnpm", ["--dir", "web", "run", "wnode"]);')));
      expect(i).toContain("web/build/w.mjs");
    });
  });
  describe("options in between", () => {
    for (const cmd of ["pnpm --silent run build", "pnpm --filter p run build", "npm --silent run build"]) {
      it(`"${cmd}"`, () => {
        expect(ownFiles(generate(fixture(withFiles(`execSync("${cmd}");`))))).toEqual([true, true]);
      });
    }
    for (const cmd of ["pnpm --dir web run wnode", "pnpm -C web wnode", "npm --prefix web run wnode"]) {
      it(`"${cmd}" finds the web package's script`, () => {
        expect(generate(fixture(withFiles(`execSync("${cmd}");`)))).toContain("web/build/w.mjs");
      });
    }
  });
  describe("a shell script's line", () => {
    it("follows a script run by `pnpm run X` on a line of a shell script", () => {
      const i = generate(fixture(withFiles('execSync("sh ci/go.sh");', { "ci/go.sh": "#!/bin/sh\nset -e\npnpm run build\n" })));
      expect(ownFiles(i)).toEqual([true, true]);
    });
    it("follows `npm test` on a shell line", () => {
      const i = generate(fixture(withFiles('execSync("sh ci/go.sh");', { "ci/go.sh": "npm test\n" })));
      expect(i).toContain("scripts/t.mjs");
    });
  });
  describe("what a script pulls in", () => {
    it("lists package.json (guard: the root one is a shared input anyway)", () => {
      expect(generate(fixture(withFiles('execSync("pnpm run build");')))).toContain("package.json");
    });
    it("follows preX and postX", () => {
      const i = generate(fixture(withFiles('execSync("pnpm run build");')));
      expect(i).toContain("scripts/pre.mjs");
      expect(i).toContain("scripts/post.mjs");
    });
    it("follows nested scripts (a script that runs another)", () => {
      const i = generate(fixture(withFiles('execSync("pnpm run chain");')));
      expect(ownFiles(i)).toEqual([true, true]);
      expect(i).toContain("scripts/pre.mjs");
    });
    it("a non-root package's script lists that package.json, its named files relative to its directory and its whole directory", () => {
      const i = generate(fixture(withFiles('execSync("pnpm --dir web run wnode");')));
      expect(i).toContain("web/package.json");
      expect(i).toContain("web/build/w.mjs");
      expect(i).toContain("web/build/w2.mjs");
      expect(i).toContain("web/src/app.css");
      expect(i).toContain("web/other.txt");
    });
    it("a script of a non-root package that names no file still lists the package directory", () => {
      const i = generate(fixture(withFiles('execSync("pnpm --dir web run wbuild");')));
      expect(i).toContain("web/src/app.css");
      expect(i).toContain("web/other.txt");
    });
    it("a root script does not list unrelated directories", () => {
      const i = generate(fixture(withFiles('execSync("pnpm run build");')));
      expect(i).not.toContain("web/other.txt");
      expect(i).not.toContain("docs/orphan.md");
    });
  });
  describe("a name no package.json defines is ignored", () => {
    for (const cmd of ["pnpm run nonexistent", "pnpm install", "pnpm add left-pad", "npm run nope"]) {
      it(`"${cmd}" is not an error and adds nothing`, () => {
        const root = fixture(withFiles(`execSync("${cmd}");`));
        const base = fixture(withFiles(""));
        expect(generate(root)).toEqual(generate(base));
      });
    }
  });
  describe("the two errors (exit 2, naming file and line)", () => {
    const callLine = (text) => text.split("\n").findIndex((l) => /pnpm|npm/.test(l) && !l.startsWith("import")) + 1;
    const expectError = (root, file, line) => {
      const before = readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8");
      for (const args of [[], ["--check"]]) {
        const r = run(root, ...args);
        expect(r.code, `${args.join(" ")}: ${r.both}`).toBe(2);
        expect(r.both).toContain(file);
        expect(r.both).toMatch(new RegExp(`(${file.replace(/[.]/g, "\\.")}:${line}\\b|line ${line}\\b)`));
      }
      expect(readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8")).toBe(before);
    };
    it("a computed script name in a command call", () => {
      const body = aTest("const x = 'build';\nexecSync(`pnpm run ${x}`);");
      expectError(fixture(withFiles("", { "src/a.test.ts": body })), "src/a.test.ts", callLine(body));
    });
    it("a computed script name on a shell script's line", () => {
      const sh = "#!/bin/sh\nX=build\npnpm run $X\n";
      expectError(fixture(withFiles('execSync("sh ci/go.sh");', { "ci/go.sh": sh })), "ci/go.sh", 3);
    });
    for (const [script, name] of [["lintall", "eslint ."], ["typecheck", "tsc --noEmit"]]) {
      it(`a root script that names no tracked file (${name}) in a command call`, () => {
        const body = aTest(`execSync("pnpm run ${script}");`);
        expectError(fixture(withFiles("", { "src/a.test.ts": body })), "src/a.test.ts", callLine(body));
      });
    }
    it("a root script that names no tracked file, on a shell script's line", () => {
      expectError(fixture(withFiles('execSync("sh ci/go.sh");', { "ci/go.sh": "#!/bin/sh\npnpm run lintall\n" })), "ci/go.sh", 2);
    });
    it("a script that runs another script naming a tracked file is not an error", () => {
      const r = run(fixture(withFiles('execSync("pnpm run chain");')));
      expect(r.code, r.both).toBe(0);
    });
    it("is cleared by a chunk-inputs line in the file (command call)", () => {
      const body = aTest('// chunk-inputs: docs/note.md\nexecSync("pnpm run lintall");\nconst x = "b";\nexecSync(`pnpm run ${x}`);');
      const root = fixture(withFiles("", { "src/a.test.ts": body }));
      expect(generate(root)).toContain("docs/note.md");
    });
    it("is cleared by a chunk-inputs line in the shell script", () => {
      const sh = "#!/bin/sh\n# chunk-inputs: docs/note.md\npnpm run lintall\nX=b\npnpm run $X\n";
      const root = fixture(withFiles('execSync("sh ci/go.sh");', { "ci/go.sh": sh }));
      expect(generate(root)).toContain("docs/note.md");
    });
    it("plain text mentioning a root or computed script is not an error", () => {
      const body = aTest(
        '// run pnpm run lintall by hand\nconst note = "pnpm run lintall";\nconst x = "q";\nconsole.log(`use pnpm run ${x}`);\nconsole.log("or npm run lintall");',
      );
      const r = run(fixture(withFiles("", { "src/a.test.ts": body })));
      expect(r.code, r.both).toBe(0);
    });
  });
  it("--check exits 1 naming a script file found only through a package script when it is dropped", () => {
    expectCheckCatches(withFiles('execSync("pnpm run build");'), "scripts/build.mjs");
  });
  it("--check exits 1 naming a file of a non-root package's directory when it is dropped", () => {
    expectCheckCatches(withFiles('execSync("pnpm --dir web run wbuild");'), "web/other.txt");
  });
});

describe("16. test files named as data", () => {
  const files = {
    "src/other.test.ts": 'import { dep } from "./other-dep";\nimport { it } from "vitest";\nit("o", () => void dep);\n',
    "src/other-dep.ts": "export const dep = 1;\n",
    "scripts/nested.test.mjs": 'import "./nested-dep.mjs";\n',
    "scripts/nested-dep.mjs": "export {};\n",
  };
  it("follows a test file read by path, not only lists it", () => {
    const i = inputsFor('readFileSync("src/other.test.ts");', files);
    expect(i).toContain("src/other.test.ts");
    expect(i).toContain("src/other-dep.ts");
  });
  it("follows a test file passed to a spawned runner", () => {
    const i = inputsFor('spawnSync("node", ["--test", "scripts/nested.test.mjs"]);', files);
    expect(i).toContain("scripts/nested.test.mjs");
    expect(i).toContain("scripts/nested-dep.mjs");
  });
  it("a test file nothing names is not listed", () => {
    expect(inputsFor('execSync("node scripts/x.mjs");', files)).not.toContain("src/other-dep.ts");
  });
  it("--check exits 1 naming what the named test file imports when it is dropped", () => {
    expectCheckCatches({ ...files, "src/a.test.ts": aTest('readFileSync("src/other.test.ts");') }, "src/other-dep.ts");
  });
});

describe("17. code anywhere", () => {
  it("follows a named .mjs file outside scripts, tests, src and web", () => {
    const i = inputsFor('execSync("node tools/run.mjs");', {
      "tools/run.mjs": 'import "./dep.mjs";\n',
      "tools/dep.mjs": "export {};\n",
    });
    expect(i).toContain("tools/run.mjs");
    expect(i).toContain("tools/dep.mjs");
  });
  it("follows a named .ts file in a top-level folder of any name", () => {
    const i = inputsFor('readFileSync("libx/thing.ts");', { "libx/thing.ts": 'import "./inner";\n', "libx/inner.ts": "export {};\n" });
    expect(i).toContain("libx/inner.ts");
  });
  it("follows a named .sh file anywhere and what it runs", () => {
    const i = inputsFor('execSync("sh ops/go.sh");', {
      "ops/go.sh": "#!/bin/sh\nnode ops/helper.mjs\n",
      "ops/helper.mjs": 'import "./helper-dep.mjs";\n',
      "ops/helper-dep.mjs": "export {};\n",
    });
    expect(i).toContain("ops/helper.mjs");
    expect(i).toContain("ops/helper-dep.mjs");
  });
  it("follows an extensionless #!/bin/sh file as shell", () => {
    const i = inputsFor('execSync("bin/runner");', {
      "bin/runner": "#!/bin/sh\nnode extra/via-shell.mjs\n",
      "extra/via-shell.mjs": "export {};\n",
    });
    expect(i).toContain("bin/runner");
    expect(i).toContain("extra/via-shell.mjs");
  });
  it("follows an extensionless #!/bin/bash file as shell", () => {
    const i = inputsFor('execSync("bin/runner");', {
      "bin/runner": "#!/bin/bash\nnode extra/via-bash.mjs\n",
      "extra/via-bash.mjs": "export {};\n",
    });
    expect(i).toContain("extra/via-bash.mjs");
  });
  it("follows an extensionless #!/usr/bin/env node file as code", () => {
    const i = inputsFor('execSync("bin/runner");', {
      "bin/runner": '#!/usr/bin/env node\nimport "./runner-dep.mjs";\n',
      "bin/runner-dep.mjs": "export {};\n",
    });
    expect(i).toContain("bin/runner-dep.mjs");
  });
  it("does not follow an extensionless file without a #! line", () => {
    const i = inputsFor('readFileSync("bin/plain");', {
      "bin/plain": 'import "./plain-dep.mjs";\n',
      "bin/plain-dep.mjs": "export {};\n",
    });
    expect(i).toContain("bin/plain");
    expect(i).not.toContain("bin/plain-dep.mjs");
  });
  it("a code file nothing names is not listed", () => {
    const i = inputsFor('execSync("node tools/run.mjs");', { "tools/run.mjs": "export {};\n", "tools/unnamed.mjs": "export {};\n" });
    expect(i).not.toContain("tools/unnamed.mjs");
  });
  it("--check exits 1 naming what an outside-folder script imports when it is dropped", () => {
    expectCheckCatches(
      { "src/a.test.ts": aTest('execSync("node tools/run.mjs");'), "tools/run.mjs": 'import "./dep.mjs";\n', "tools/dep.mjs": "export {};\n" },
      "tools/dep.mjs",
    );
  });
});

describe("18. scripts a chunk's job runs", () => {
  const script = (n, dep = `lib/${n}-lib.mjs`) => ({
    [`scripts/ci/${n}.mjs`]: `import "../../${dep}";\n`,
    [dep]: "export {};\n",
  });
  const SCRIPTS = Object.assign({}, ...["own", "t1", "t2", "l1", "l2", "anch", "ref", "dflt", "var", "only-b", "ycomment", "scomment"].map((n) => script(n)));
  const job = (n) => `bash scripts/ci/${n}.mjs`.replace("bash", "node");
  /** A jobs file: `top` first, then one entry per chunk. */
  const jobs = (aEntry, bEntry = '  script:\n    - node scripts/ci/only-b.mjs\n', top = "") =>
    `# generated\n${top}\n"chunk-a":\n${aEntry}\n"chunk-b":\n${bEntry}`;
  const withJobs = (text, extra = {}) => ({ ...SCRIPTS, "ci/chunks-jobs.yml": text, ...extra });
  const own = `  script:\n    - ${job("own")}\n`;

  const FOLLOWED = [
    ["a script named in the chunk's own script:", jobs(own), "own"],
    [
      "a script from a template named by extends (string)",
      jobs("  extends: .t1\n", undefined, `.t1:\n  script:\n    - ${job("t1")}\n`),
      "t1",
    ],
    [
      "a script from a template two levels up through extends",
      jobs("  extends: .mid\n", undefined, `.mid:\n  extends: .base\n.base:\n  script:\n    - ${job("t2")}\n`),
      "t2",
    ],
    [
      "scripts from templates named by an extends list",
      jobs("  extends: [.p, .q]\n", undefined, `.p:\n  script:\n    - ${job("l1")}\n.q:\n  before_script:\n    - ${job("l2")}\n`),
      "l1",
      "l2",
    ],
    [
      "a script from an extends list of two levels, written as a block list",
      jobs("  extends:\n    - .p\n", undefined, `.p:\n  extends:\n    - .q\n.q:\n  script:\n    - ${job("t2")}\n`),
      "t2",
    ],
    [
      "a script from a YAML anchor and its alias",
      jobs("  script: *anch\n", undefined, `.defs:\n  steps: &anch\n    - ${job("anch")}\n`),
      "anch",
    ],
    [
      "a script from !reference",
      jobs("  script:\n    - !reference [.shared, script]\n", undefined, `.shared:\n  script:\n    - ${job("ref")}\n`),
      "ref",
    ],
    [
      "a script from default: before_script",
      jobs(own, undefined, `default:\n  before_script:\n    - ${job("dflt")}\n`),
      "dflt",
    ],
    [
      "a script from top-level variables",
      jobs(own, undefined, `variables:\n  SETUP_CMD: "${job("var")}"\n`),
      "var",
    ],
  ];
  for (const [title, text, ...names] of FOLLOWED) {
    it(`lists ${title}, followed through its imports`, () => {
      const i = generate(fixture(withJobs(text)));
      for (const n of names) {
        expect(i, n).toContain(`scripts/ci/${n}.mjs`);
        expect(i, n).toContain(`lib/${n}-lib.mjs`);
      }
    });
  }
  it("a script only chunk-b's job names is not in chunk-a's inputs, and is in chunk-b's", () => {
    const root = fixture(withJobs(jobs(own)));
    expect(generate(root, "chunk-a")).not.toContain("scripts/ci/only-b.mjs");
    expect(generate(root, "chunk-a")).not.toContain("lib/only-b-lib.mjs");
    expect(inputsOf(root, "chunk-b")).toContain("scripts/ci/only-b.mjs");
    expect(inputsOf(root, "chunk-b")).not.toContain("scripts/ci/own.mjs");
  });
  it("a script named only on a YAML comment line is not listed", () => {
    const text = jobs(`  script:\n    - ${job("own")}\n    # ${job("ycomment")}\n`);
    const i = generate(fixture(withJobs(text)));
    expect(i).toContain("scripts/ci/own.mjs");
    expect(i).not.toContain("scripts/ci/ycomment.mjs");
  });
  it("a script named only on a shell comment line inside a block is not listed", () => {
    const text = jobs(`  script:\n    - |\n      # ${job("scomment")}\n      ${job("own")}\n`);
    const i = generate(fixture(withJobs(text)));
    expect(i).toContain("scripts/ci/own.mjs");
    expect(i).not.toContain("scripts/ci/scomment.mjs");
  });
  const FOUR = {
    ".gitlab-ci.yml": "stages: [fast]\n",
    "ci/chunks-jobs.yml": jobs(own),
    "scripts/ci/chunks-jobs.template.yml": "script:\n  - echo hi\n",
    "scripts/ci/chunks-jobs.mjs": "export {};\n",
  };
  it("lists none of .gitlab-ci.yml, the jobs file, the template or the generator by default", () => {
    for (const chunk of ["chunk-a", "chunk-b"]) {
      const i = generate(fixture({ ...SCRIPTS, ...FOUR }), chunk);
      for (const p of Object.keys(FOUR)) expect(i, `${chunk} ${p}`).not.toContain(p);
    }
  });
  for (const p of Object.keys(FOUR)) {
    it(`a chunk whose test reads ${p} lists it, the other chunk does not`, () => {
      const root = fixture({ ...SCRIPTS, ...FOUR, "src/a.test.ts": aTest(`readFileSync("${p}");`) });
      expect(generate(root, "chunk-a")).toContain(p);
      expect(inputsOf(root, "chunk-b")).not.toContain(p);
    });
  }
  it("a repository without a jobs file adds nothing and is not an error", () => {
    const i = generate(fixture(SCRIPTS));
    expect(i.filter((p) => p.startsWith("scripts/ci/") || p.startsWith("lib/"))).toEqual([]);
  });
  it("a jobs file with no entry for the chunk adds nothing for it and is not an error", () => {
    const root = fixture(withJobs(`# generated\n"chunk-b":\n  script:\n    - ${job("only-b")}\n`));
    const i = generate(root, "chunk-a");
    expect(i.filter((p) => p.startsWith("scripts/ci/") || p.startsWith("lib/"))).toEqual([]);
    expect(inputsOf(root, "chunk-b")).toContain("scripts/ci/only-b.mjs");
  });
  it("a script the job names that is not tracked is not an error and is not listed", () => {
    const i = generate(fixture(withJobs(jobs(`  script:\n    - ${job("own")}\n    - node scripts/ci/gone.mjs\n`))));
    expect(i).toContain("scripts/ci/own.mjs");
    expect(i).not.toContain("scripts/ci/gone.mjs");
  });
  it("adding a test file to chunk-a leaves chunk-b's inputs identical", () => {
    const files = withJobs(jobs(`  script:\n    - ${job("own")}\n    - npx vitest run src/a.test.ts\n`));
    const root = fixture(files);
    generate(root);
    const before = inputsOf(root, "chunk-b");
    expect(before).toContain("scripts/ci/only-b.mjs");
    writeFileSync(join(root, "src/c.test.ts"), 'import { it } from "vitest";\nit("c", () => {});\n');
    writeFileSync(join(root, "ci/chunks-manifest.yml"), manifest({}, { "chunk-a": ["src/a.test.ts", "src/c.test.ts"] }));
    writeFileSync(join(root, "ci/chunks-jobs.yml"), jobs(`  script:\n    - ${job("own")}\n    - npx vitest run src/a.test.ts src/c.test.ts\n`));
    spawnSync("/usr/bin/git", ["add", "-A"], { cwd: root });
    generate(root);
    expect(inputsOf(root, "chunk-b")).toEqual(before);
  });
  it("--why names the chain for a job script", () => {
    const root = fixture(withJobs(jobs(own)));
    generate(root);
    const r = run(root, "--why", "lib/own-lib.mjs");
    expect(r.code, r.both).toBe(0);
    expect(r.out).toContain("chunk-a");
    expect(r.out).toContain("scripts/ci/own.mjs -> lib/own-lib.mjs");
    expect(r.out).not.toContain("chunk-b");
  });
  it("--check exits 1 naming a job script dropped from the manifest", () => {
    expectCheckCatches(withJobs(jobs(own)), "scripts/ci/own.mjs");
  });
  it("--check exits 1 naming what a job script imports when it is dropped", () => {
    expectCheckCatches(withJobs(jobs(own)), "lib/own-lib.mjs");
  });
});

describe("chunk-inputs lines in shell scripts", () => {
  const sh = (line) => `#!/bin/sh\n${line}\necho run\n`;
  it("reads `# chunk-inputs: <patterns>` from a shell script a chunk reaches", () => {
    const i = inputsFor('execSync("sh ops/go.sh");', {
      "ops/go.sh": sh("# chunk-inputs: docs/note.md data/**"),
      "data/one.txt": "1\n",
      "data/sub/two.txt": "2\n",
    });
    expect(i).toContain("docs/note.md");
    expect(i).toContain("data/one.txt");
    expect(i).toContain("data/sub/two.txt");
  });
  it("only chunks that reach the shell script list the matches", () => {
    const root = fixture({ "src/a.test.ts": aTest('execSync("sh ops/go.sh");'), "ops/go.sh": sh("# chunk-inputs: docs/note.md") });
    generate(root);
    expect(inputsOf(root, "chunk-a")).toContain("docs/note.md");
    expect(inputsOf(root, "chunk-b")).not.toContain("docs/note.md");
  });
  it("a pattern that matches no tracked file is an error naming the shell script and the pattern", () => {
    const root = fixture({ "src/a.test.ts": aTest('execSync("sh ops/go.sh");'), "ops/go.sh": sh("# chunk-inputs: nothing/here/**") });
    const r = run(root);
    expect(r.code, r.both).not.toBe(0);
    expect(r.both).toContain("ops/go.sh");
    expect(r.both).toContain("nothing/here/**");
  });
  it("--check exits 1 naming a path declared only in a shell script when it is dropped", () => {
    expectCheckCatches({ "src/a.test.ts": aTest('execSync("sh ops/go.sh");'), "ops/go.sh": sh("# chunk-inputs: docs/note.md") }, "docs/note.md");
  });
});

describe("--why for a path each rule adds", () => {
  const why = (files, path, expectIn) => {
    const root = fixture(files);
    generate(root);
    const r = run(root, "--why", path);
    expect(r.code, r.both).toBe(0);
    expect(r.out).toContain("chunk-a");
    expect(r.out).toContain(path);
    for (const p of expectIn) expect(r.out, p).toContain(p);
    return r;
  };
  it("rule 13 (word in a literal with spaces)", () => {
    why({ "src/a.test.ts": aTest('execSync("node scripts/x.mjs --config=cfg/app.json");') }, "cfg/app.json", ["src/a.test.ts"]);
  });
  it("rule 14 (a later substitution)", () => {
    why({ "src/a.test.ts": aTest("const n = 1;\nreadFileSync(`tests/fixtures/a-${n}.json`);"), "tests/fixtures/a-1.json": "{}\n" }, "tests/fixtures/a-1.json", ["src/a.test.ts"]);
  });
  it("rule 15 (a package script's file)", () => {
    why(
      {
        "src/a.test.ts": aTest('execSync("pnpm run build");'),
        "package.json": JSON.stringify({ name: "fx", scripts: { build: "node scripts/build.mjs" } }),
        "scripts/build.mjs": "export {};\n",
      },
      "scripts/build.mjs",
      ["src/a.test.ts"],
    );
  });
  it("rule 16 (what a named test file imports)", () => {
    why(
      {
        "src/a.test.ts": aTest('readFileSync("src/other.test.ts");'),
        "src/other.test.ts": 'import "./other-dep";\n',
        "src/other-dep.ts": "export {};\n",
      },
      "src/other-dep.ts",
      ["src/a.test.ts", "src/other.test.ts"],
    );
  });
  it("rule 17 (what a script outside the four folders imports)", () => {
    why(
      { "src/a.test.ts": aTest('execSync("node tools/run.mjs");'), "tools/run.mjs": 'import "./dep.mjs";\n', "tools/dep.mjs": "export {};\n" },
      "tools/dep.mjs",
      ["src/a.test.ts", "tools/run.mjs"],
    );
  });
  it("rule 18 (a script a job runs)", () => {
    const root = fixture({
      "ci/chunks-jobs.yml": '"chunk-a":\n  script:\n    - node scripts/ci/own.mjs\n',
      "scripts/ci/own.mjs": "export {};\n",
    });
    generate(root);
    const r = run(root, "--why", "scripts/ci/own.mjs");
    expect(r.code, r.both).toBe(0);
    expect(r.out).toContain("chunk-a");
    expect(r.out).not.toContain("chunk-b");
  });});

describe("10 (added). `chunk-inputs: **` declares the whole repository", () => {
  const WHOLE = "// chunk-inputs: **\n";
  const bReads = 'import { it } from "vitest";\nimport { readFileSync } from "node:fs";\nreadFileSync("docs/note.md");\nit("b", () => {});\n';
  it("a test file with the line lists exactly [**] for its chunk", () => {
    expect(inputsFor(`${WHOLE}readFileSync("docs/note.md");`)).toEqual(["**"]);
  });
  it("the line in a helper module lists exactly [**] for every chunk that reaches it", () => {
    const root = fixture({
      "src/a.test.ts": aTest('import "../lib/whole.mjs";'),
      "src/b.test.ts": `import "../lib/whole.mjs";\n${bReads}`,
      "lib/whole.mjs": `${WHOLE}export const w = 1;\n`,
    });
    generate(root);
    expect(inputsOf(root, "chunk-a")).toEqual(["**"]);
    expect(inputsOf(root, "chunk-b")).toEqual(["**"]);
  });
  it("the line in a shell script lists exactly [**] for every chunk that reaches it", () => {
    const root = fixture({
      "src/a.test.ts": aTest('execSync("sh ops/whole.sh");'),
      "src/b.test.ts": `${bReads}execSync("sh ops/whole.sh");\n`,
      "ops/whole.sh": "#!/bin/sh\n# chunk-inputs: **\necho run\n",
    });
    generate(root);
    expect(inputsOf(root, "chunk-a")).toEqual(["**"]);
    expect(inputsOf(root, "chunk-b")).toEqual(["**"]);
  });
  it("a chunk that does not reach the declaring file keeps its real list, with no **", () => {
    const root = fixture({ "src/a.test.ts": aTest(`${WHOLE}`), "src/b.test.ts": bReads });
    generate(root);
    const b = inputsOf(root, "chunk-b");
    expect(b).toContain("docs/note.md");
    expect(b).not.toContain("**");
  });
  it("a chunk whose test only names another chunk's ** test file as a string keeps a real list", () => {
    const root = fixture({
      "src/a.test.ts": aTest(WHOLE),
      "src/b.test.ts": `${bReads}readFileSync("src/a.test.ts");\n`,
    });
    generate(root);
    expect(inputsOf(root, "chunk-a")).toEqual(["**"]);
    const b = inputsOf(root, "chunk-b");
    expect(b).toContain("docs/note.md");
    expect(b).not.toContain("**");
  });
  it("a tracked .mjs no chunk reaches, importing a package that is not installed, is no error", () => {
    const root = fixture({ "src/a.test.ts": aTest(WHOLE), "tools/lonely.mjs": 'import "no-such-package-xyz-2128";\n' });
    const r = run(root);
    expect(r.code, r.both).toBe(0);
    expect(inputsOf(root, "chunk-a")).toEqual(["**"]);
  });
  it("a file added after generating leaves --check at exit 0 when only the ** chunk is affected", () => {
    const root = fixture({ "src/a.test.ts": aTest(WHOLE) });
    generate(root);
    writeFileSync(join(root, "docs/added-later.md"), "new\n");
    spawnSync("/usr/bin/git", ["add", "-A"], { cwd: root });
    const r = run(root, "--check");
    expect(r.code, r.both).toBe(0);
  });
  it("another pattern (docs/**) is still expanded to files, not kept as a pattern", () => {
    const i = inputsFor("// chunk-inputs: docs/**\n");
    expect(i).toContain("docs/note.md");
    expect(i).toContain("docs/orphan.md");
    expect(i).not.toContain("docs/**");
    expect(i).not.toContain("**");
  });
  it("--why for a tracked path lists the chunk and names the declaring file", () => {
    const root = fixture({ "src/a.test.ts": aTest(WHOLE) });
    generate(root);
    const r = run(root, "--why", "docs/orphan.md");
    expect(r.code, r.both).toBe(0);
    expect(r.out).toContain("chunk-a");
    expect(r.out).toContain("src/a.test.ts");
    expect(r.out).not.toContain("chunk-b");
  });
  it("--check exits 1 when the manifest holds a real list where ** is wanted", () => {
    const root = fixture({ "src/a.test.ts": aTest(WHOLE) });
    generate(root);
    writeFileSync(
      join(root, "ci/chunks-manifest.yml"),
      manifest({ "chunk-a": ["docs/note.md", "scripts/x.mjs"], "chunk-b": inputsOf(root, "chunk-b") }),
    );
    const r = run(root, "--check");
    expect(r.code, r.both).toBe(1);
    expect(r.both).toContain("chunk-a");
  });
});

describe("no over-reach", () => {
  const KITCHEN = {
    "src/a.test.ts": aTest(
      [
        'execSync("node scripts/x.mjs --config=cfg/app.json");',
        "readFileSync(`${process.cwd()}/web/src/${PAGE}`);",
        'execSync("pnpm run build");',
        'readFileSync("src/other.test.ts");',
        'execSync("node tools/run.mjs");',
      ].join("\n"),
    ),
    "package.json": JSON.stringify({ name: "fx", scripts: { build: "node scripts/build.mjs" } }),
    "scripts/build.mjs": "export {};\n",
    "web/src/page.svelte": "p\n",
    "src/other.test.ts": 'import "./other-dep";\n',
    "src/other-dep.ts": "export {};\n",
    "tools/run.mjs": 'import "./dep.mjs";\n',
    "tools/dep.mjs": "export {};\n",
    "tools/unnamed.mjs": "export {};\n",
    "scripts/unnamed.mjs": "export {};\n",
    "web/unrelated.txt": "u\n",
  };
  it("a file named by nothing is listed by no chunk", () => {
    const root = fixture(KITCHEN);
    generate(root);
    for (const chunk of ["chunk-a", "chunk-b"]) {
      const i = inputsOf(root, chunk);
      for (const p of ["docs/orphan.md", "tools/unnamed.mjs", "scripts/unnamed.mjs", "web/unrelated.txt"]) expect(i, `${chunk} ${p}`).not.toContain(p);
    }
  });
  it("a chunk that does not reach the naming file does not list what that file names (rule 4)", () => {
    const root = fixture(KITCHEN);
    generate(root);
    const a = inputsOf(root, "chunk-a");
    for (const p of ["cfg/app.json", "web/src/page.svelte", "scripts/build.mjs", "src/other-dep.ts", "tools/dep.mjs"]) expect(a, p).toContain(p);
    const b = inputsOf(root, "chunk-b");
    for (const p of ["cfg/app.json", "web/src/page.svelte", "scripts/build.mjs", "src/other.test.ts", "src/other-dep.ts", "tools/run.mjs", "tools/dep.mjs"]) {
      expect(b, p).not.toContain(p);
    }
  });
  it("two runs on the new rules give a byte-identical manifest", () => {
    const root = fixture({ ...KITCHEN, "ci/chunks-jobs.yml": '"chunk-a":\n  script:\n    - node scripts/x.mjs\n' });
    generate(root);
    const first = readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8");
    generate(root);
    expect(readFileSync(join(root, "ci/chunks-manifest.yml"), "utf8")).toBe(first);
  });
});

describe("SEC-1 (#2134): comments are what the parser says", () => {
  const docs = Object.fromEntries(["one", "two", "three", "re", "tpl", "hid", "blk"].map((n) => [`docs/${n}.md`, `${n}\n`]));
  // The body sits in a followed helper (not the test file) so only the literal scan sees its paths.
  const scan = (body, files = {}) => inputsFor('import "./h.mjs";', { "src/h.mjs": body + "\n", ...docs, ...files });
  it("a `/*` in a string, a `//` comment, or a `//` in a string hides no later path", () => {
    const i = scan(
      [
        'const a = "x/*"; read("docs/one.md");',
        "// see scripts/*.sh",
        'read("docs/two.md");',
        'const u = "https://x.test/ "; read("docs/three.md");',
        'const end = "*/";',
      ].join("\n"),
    );
    for (const p of ["docs/one.md", "docs/two.md", "docs/three.md"]) expect(i, p).toContain(p);
  });
  it("a `/*` in a regular expression or a template hides no later path", () => {
    const i = scan(
      ["const r = /a\\/*b/;", 'read("docs/re.md");', "const t = `x/*y`;", 'read("docs/tpl.md");', 'const end = "*/";'].join("\n"),
    );
    expect(i).toContain("docs/re.md");
    expect(i).toContain("docs/tpl.md");
  });
  it("a path only in a real `//` or `/* */` comment is not listed", () => {
    const i = scan(
      ['// read("docs/hid.md");', '/* read("docs/blk.md"); */', 'read("docs/one.md");'].join("\n"),
    );
    expect(i).toContain("docs/one.md");
    expect(i).not.toContain("docs/hid.md");
    expect(i).not.toContain("docs/blk.md");
  });
  it("the same holds in the script block of a .svelte file", () => {
    const page = [
      "<script>",
      'const a = "x/*"; read("docs/one.md");',
      "// see scripts/*.sh",
      'read("docs/two.md");',
      'const u = "https://x.test/ "; read("docs/three.md");',
      'const end = "*/";',
      '// read("docs/hid.md");',
      '/* read("docs/blk.md"); */',
      "</script>",
      "<p>hi</p>",
      "",
    ].join("\n");
    const i = scan('import "../web/src/page.svelte";', { "web/src/page.svelte": page });
    for (const p of ["docs/one.md", "docs/two.md", "docs/three.md"]) expect(i, p).toContain(p);
    expect(i).not.toContain("docs/hid.md");
    expect(i).not.toContain("docs/blk.md");
  });
});
