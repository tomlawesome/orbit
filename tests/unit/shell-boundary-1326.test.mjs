import { readFileSync, readdirSync } from "node:fs";
import { posix } from "node:path";
import { ESLint } from "eslint";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";

/*
 * #1326 slice 6b, part 4 (ADR-0035): the web shell reaches the engine over
 * its API. One file imports it, the hook, and only its mount; the fixture
 * files load engine modules when ORBIT_FIXTURES is on. Types leave nothing
 * behind at run time, so they stay allowed until slice 7.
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
const isEngine = (file, name) => name === null || /^(?:orbit|@)(?:\/|$)/u.test(name) || (name.startsWith(".") && /^src\//u.test(posix.join(posix.dirname(file), name)));

/** What the boundary refuses in one file. */
function refused(file, source) {
  const engine = loadedBy(file, source).filter((name) => isEngine(file, name));
  if (file === HOOK) return engine.filter((name) => name !== MOUNT);
  return FIXTURE_FILES.includes(file) ? engine.filter((name) => name === MOUNT) : engine;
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
  ])("refuses %s", (_name, file, source) => {
    expect(refused(file, source)).toHaveLength(1);
  });

  it.each([
    ["the hook's mount", HOOK, `const mount = await import("${MOUNT}");`],
    ["a fixture file's engine module", FIXTURE_FILES[0], 'import { AppError } from "orbit/lib/app-error";'],
    ["types, in every form", LOAD, 'import type { A } from "orbit/lib/a";\nimport { type B } from "orbit/lib/b";\n/** @type {import("orbit/lib/c").C} */ let c;'],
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
