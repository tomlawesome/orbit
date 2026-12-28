import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ESLint } from "eslint";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { climbsIntoEngine, engineTypePaths } from "../support/engine-type-paths.mjs";

/*
 * #1326 slice 6b, part 4 (ADR-0035): the web shell reaches the engine over
 * its API. One file imports it, the hook, and only its mount; the fixture
 * files load engine modules when ORBIT_FIXTURES is on. Slice 7: types cross
 * from `orbit/lib/contract` alone, in every file, the hook and the fixture
 * files included (the scan is tests/support/engine-type-paths.mjs, shared with
 * contract-types-1357); and no +server file may stand under web/src/routes.
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;
// chunk-inputs: web/src/**
const SHELL = new URL("../../web/src/", import.meta.url);
const HOOK = "web/src/hooks.server.js";
const MOUNT = "orbit/server/http/mount";
const FIXTURE_FILES = ["document-content-fixture", "fixture-routes", "fixture-scenes", "preview-response"].map((name) => `web/src/lib/server/${name}.js`);

/** Every module a file loads at run time; `null` for an import whose name is worked out as it runs. */
function loadedBy(file, source) {
  const found = [];
  const named = (node) => found.push(node && ts.isStringLiteralLike(node) ? node.text : null);
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const names = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : null;
      const typesOnly = clause && (clause.isTypeOnly || (!clause.name && names?.length > 0 && names.every((one) => one.isTypeOnly)));
      if (!typesOnly) named(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && !node.isTypeOnly) named(node.moduleSpecifier);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === "require")) {
      named(node.arguments[0]);
    } else if (ts.isCallExpression(node) && /^import\.meta\.glob/u.test(node.expression.getText())) {
      const globs = node.arguments[0];
      for (const one of globs && ts.isArrayLiteralExpression(globs) ? globs.elements : [globs]) named(one);
    }
    ts.forEachChild(node, visit);
  };
  const parse = (code) => visit(ts.createSourceFile("file.ts", code, ts.ScriptTarget.Latest, true));
  if (file.endsWith(".svelte")) {
    const markup = source.replace(/<script[^>]*>([\s\S]*?)<\/script>/gu, (_all, code) => { parse(code); return ""; });
    for (const [call] of markup.replace(/<!--[\s\S]*?-->/gu, "").matchAll(/\bimport\s*\([^)]*\)/gu)) parse(call);
  } else parse(source);
  return found;
}

/** The engine by its package name, by the root alias, or by a path out of web/. */
const isEngine = (file, name) => name === null || /^(?:orbit|@)(?:\/|$)/u.test(name) || climbsIntoEngine(name, file);

/** What the boundary refuses in one file. */
function refused(file, source) {
  const types = engineTypePaths(source, file);
  const engine = loadedBy(file, source).filter((name) => isEngine(file, name));
  if (file === HOOK) return [...types, ...engine.filter((name) => name !== MOUNT)];
  return [...types, ...(FIXTURE_FILES.includes(file) ? engine.filter((name) => name === MOUNT) : engine)];
}

const LOAD = "web/src/routes/home/+page.server.js";

describe("no file of web/src loads the engine, but the hook its mount (#1326)", () => {
  it("holds for every file", () => {
    const files = readdirSync(SHELL, { recursive: true }).filter((file) => /\.(?:[cm]?[jt]s|svelte)$/u.test(file)).map((file) => `web/src/${file}`);
    expect(files.length).toBeGreaterThan(100);
    expect(files).toEqual(expect.arrayContaining([HOOK, ...FIXTURE_FILES]));
    const found = files.flatMap((file) => refused(file, readFileSync(new URL(file.slice("web/src/".length), SHELL), "utf8")).map((name) => `${file}: ${name}`));
    expect(found).toEqual([]);
  }, COLD_IMPORT_TIMEOUT_MS);

  it.each([
    ["a static import", LOAD, 'import { readSession } from "orbit/lib/auth/session";'],
    ["a path through $lib", LOAD, 'import { x } from "$lib/../../../src/server/x";'],
    ["a type through $lib", LOAD, '/** @type {import("$lib/../../../src/server/x").X} */ let x;'],
    ["a glob", LOAD, 'const all = import.meta.glob("../../../../src/server/*.ts");'],
    ["a list of globs", LOAD, 'const all = import.meta.glob(["./*.js", "../../../../src/server/*.ts"]);'],
    ["a bare import", LOAD, 'import "orbit/server/boot";'],
    ["an import on demand", LOAD, 'export async function load() { const { x } = await import("orbit/server/whats-new"); }'],
    ["a template for a name", LOAD, "const m = import(`orbit/server/whats-new`);"],
    ["a name worked out as it runs", LOAD, 'const m = import("orb" + "it/server/whats-new");'],
    ["a re-export", LOAD, 'export { readSession } from "orbit/lib/auth/session";'],
    ["a value beside a type", LOAD, 'import { type A, readSession } from "orbit/lib/auth/session";'],
    ["the root alias", LOAD, 'import { getDb } from "@/db";'],
    ["a path out of web/", LOAD, 'import { getDb } from "../../../../src/db/index";'],
    ["a screen's script", "web/src/routes/home/+page.svelte", '<script>import { x } from "orbit/lib/x";</script>\n<h1>Home</h1>'],
    ["a screen's markup", "web/src/routes/home/+page.svelte", '<h1>Home</h1>{#await import("orbit/lib/x") then m}{m}{/await}'],
    ["another folder of server code", "web/src/lib/server/new-helper.js", 'import { x } from "orbit/server/x";'],
    ["another engine module in the hook", HOOK, 'const { x } = await import("orbit/server/key-state");'],
    ["a second import of the mount, in a load", LOAD, `const { log } = await import("${MOUNT}");`],
    ["a second import of the mount, in a fixture file", FIXTURE_FILES[0], `import { handle } from "${MOUNT}";`],
    ["a type import", LOAD, 'import type { A } from "orbit/lib/a";'],
    ["a type specifier import", LOAD, 'import { type B } from "orbit/lib/b";'],
    ["a type re-export", LOAD, 'export type { C } from "orbit/lib/c";'],
    ["an inline import type", LOAD, '/** @type {import("orbit/lib/c").C} */ let c;'],
    ["a JSDoc @import", LOAD, '/** @import { D } from "orbit/lib/d" */'],
    ["a type in a screen's script", "web/src/routes/home/+page.svelte", '<script lang="ts">import type { A } from "orbit/lib/a";</script>'],
    ["a type in the hook", HOOK, 'import type { A } from "orbit/server/a";'],
    ["a type in app.d.ts", "web/src/app.d.ts", 'type A = import("orbit/server/a").A;'],
    ["a type in a server helper", "web/src/lib/server/new-helper.js", '/** @type {import("orbit/server/a").A} */ let a;'],
    ["a type in a fixture file", FIXTURE_FILES[0], 'import type { A } from "orbit/lib/a";'],
    ["a type from the root alias", LOAD, 'import type { A } from "@/db";'],
    ["a type from a path out of web/", LOAD, 'import type { A } from "../../../../src/db/index";'],
  ])("refuses %s", (_name, file, source) => {
    expect(refused(file, source)).toHaveLength(1);
  });

  it.each([
    ["the hook's mount", HOOK, `const mount = await import("${MOUNT}");`],
    ["a fixture file's engine module", FIXTURE_FILES[0], 'import { AppError } from "orbit/lib/app-error";'],
    ["types, from the contract, in every form", LOAD, 'import type { A } from "orbit/lib/contract";\nimport { type B } from "orbit/lib/contract";\nexport type { C } from "orbit/lib/contract";\n/** @type {import("orbit/lib/contract").D} */ let d;\n/** @import { E } from "orbit/lib/contract" */'],
    ["types from the contract, in the hook and a fixture file", HOOK, 'import type { A } from "orbit/lib/contract";'],
    ["types from the contract, in a screen", "web/src/routes/home/+page.svelte", '<script lang="ts">import type { A } from "orbit/lib/contract";</script>'],
    ["a comment", LOAD, '/* import { x } from "orbit/lib/x"; */ // import("orbit/lib/x")\nexport const x = "/** orbit/lib/x";'],
    ["the shell's own modules", LOAD, 'import { x } from "$lib/x.js";\nimport y from "../../lib/y.js";'],
  ])("allows %s", (_name, file, source) => {
    expect(refused(file, source)).toEqual([]);
  });
});

describe("the lint says so as it is written (#1326)", () => {
  const eslint = new ESLint();
  const complaints = async (file, code) => (await eslint.lintText(code, { filePath: file }))[0].messages.filter(({ ruleId }) => /no-restricted-/u.test(ruleId ?? "")).length;
  beforeAll(() => complaints("web/src/lib/format.js", ""), COLD_IMPORT_TIMEOUT_MS);

  it.each([
    [LOAD, "orbit/lib/auth/session", 1],
    ["web/src/routes/home/+page.svelte", "orbit/lib/auth/session", 1],
    ["web/src/lib/server/new-helper.js", "orbit/lib/auth/session", 1],
    ["web/src/lib/server/new-helper.js", MOUNT, 1],
    [HOOK, "orbit/server/key-state", 1],
    [HOOK, MOUNT, 0],
    [FIXTURE_FILES[0], "orbit/lib/app-error", 0],
  ])("%s importing %s: %i", async (file, name, count) => {
    const code = `import { x } from "${name}";\nexport const y = x;\n`;
    expect(await complaints(file, file.endsWith(".svelte") ? `<script>\n${code}</script>\n` : code)).toBe(count);
  });
});

/* No Svelte case: web/'s pages are JavaScript, where `import type` does not parse. */
describe("the lint refuses a type import but from the contract (#1326)", () => {
  const eslint = new ESLint();
  const complaints = async (file, code) => (await eslint.lintText(code, { filePath: file }))[0].messages.filter(({ ruleId }) => /no-restricted-/u.test(ruleId ?? "")).length;
  beforeAll(() => complaints("web/src/lib/format.js", ""), COLD_IMPORT_TIMEOUT_MS);

  it.each([
    [LOAD, "import type { x } from", "orbit/server/x", 1],
    [LOAD, "import { type x } from", "orbit/server/x", 1],
    [LOAD, "import type { x } from", "orbit/lib/contract", 0],
    ["web/src/lib/server/new-helper.js", "import type { x } from", "orbit/lib/x", 1],
    [HOOK, "import type { x } from", "orbit/server/key-state", 1],
    [HOOK, "import type { x } from", "orbit/lib/contract", 0],
    [FIXTURE_FILES[0], "import type { x } from", "orbit/lib/app-error", 1],
    [FIXTURE_FILES[0], "import type { x } from", "orbit/lib/contract", 0],
  ])("%s: %s %s: %i", async (file, head, name, count) => {
    const code = `${head} "${name}";\nexport const y = null;\n`;
    expect(await complaints(file, code)).toBe(count);
  });
});

describe("no +server file under web/src/routes (#1326)", () => {
  /** Every `+server.js` or `+server.ts` under a folder, as a path from it. */
  const serverFilesUnder = (folder) => readdirSync(folder, { recursive: true }).map(String).filter((path) => /^\+server\.[jt]s$/u.test(basename(path)));
  const planted = mkdtempSync(join(tmpdir(), "routes-1326-"));
  afterAll(() => rmSync(planted, { recursive: true, force: true }));

  it("holds today", () => {
    expect(serverFilesUnder(new URL("routes/", SHELL).pathname)).toEqual([]);
  });

  it("finds a planted one, nested and in a (group) or [param] folder, and only that", () => {
    const names = ["+server.js", "api/a/+server.ts", "(group)/b/+server.js", "[param]/+server.ts", "c/[id]/(g)/+server.js"];
    for (const name of [...names, "+page.server.js", "d/+layout.server.ts", "e/server.js"]) {
      mkdirSync(join(planted, dirname(name)), { recursive: true });
      writeFileSync(join(planted, name), "export {};\n");
    }
    expect(serverFilesUnder(planted).sort()).toEqual([...names].sort());
  });
});
