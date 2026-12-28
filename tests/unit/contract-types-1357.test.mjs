import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * #1357: the web app's types follow the engine's, through one types-only file,
 * src/lib/contract.ts. This file holds the checks the fixture contract test
 * (src/lib/workspace.contract.test.ts) does not:
 *   1. the contract file exists and compiles to nothing;
 *   2. it writes no answer shape out by hand;
 *   3. no browser code takes a type from an engine path but the contract file;
 *   4. the type check really refuses a broken fixture;
 *   5. the four settings answers written inside routes carry a date.
 */

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const CONTRACT_FILE = join(REPO, "src/lib/contract.ts");
const CONTRACT_MODULE = "orbit/lib/contract";
const WEB_SRC = join(REPO, "web/src");

const parse = (text, name, kind = ts.ScriptKind.TS) => ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, kind);
const readContract = () => {
  try {
    return readFileSync(CONTRACT_FILE, "utf8");
  } catch {
    return null;
  }
};

/* ---- 1 and 2: the contract file ---- */

/** The names a file imports (type or not), for the "built from imported types" rule. */
const importedNames = (sourceFile) =>
  sourceFile.statements.filter(ts.isImportDeclaration).flatMap((statement) => {
    const clause = statement.importClause;
    if (!clause) return [];
    const bindings = clause.namedBindings;
    return [
      ...(clause.name ? [clause.name.text] : []),
      ...(bindings && ts.isNamespaceImport(bindings) ? [bindings.name.text] : []),
      ...(bindings && ts.isNamedImports(bindings) ? bindings.elements.map((one) => one.name.text) : []),
    ];
  });

const isExported = (statement) => !!statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);

/**
 * Whether the file writes an answer shape by hand. The rule, which is syntax
 * only: (a) no object type with property signatures (a `{ field: T }` literal
 * or an interface with fields) inside any type alias or interface, unless that
 * declaration is a generic helper (has type parameters), such as a wire-form
 * conversion; (b) every exported type reaches an imported name, an
 * `import("...")` type or a `typeof` query, directly or through the other types
 * of the file, so no exported type is made of nothing but keywords; (c) the two
 * known fixture gaps (#1357) do not live here: no name or string in the file
 * says lastReceivedLabel, previewBytes or previewsPending.
 */
function handWrittenShapes(text) {
  const sourceFile = parse(text, "contract.ts");
  const problems = [];
  const imports = new Set(importedNames(sourceFile));
  const declared = new Map();
  for (const statement of sourceFile.statements) {
    if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) declared.set(statement.name.text, statement);
  }
  const touches = new Map();
  for (const [name, statement] of declared) {
    const reaches = new Set();
    let fromImport = false;
    const generic = !!statement.typeParameters?.length;
    const visit = (node) => {
      if (ts.isPropertySignature(node) && !generic) {
        problems.push(`${name}: writes the field "${node.name.getText()}" out by hand (line ${sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1}); take it from an engine type`);
      }
      if (ts.isImportTypeNode(node) || ts.isTypeQueryNode(node)) fromImport = true;
      if (ts.isIdentifier(node)) {
        if (imports.has(node.text)) fromImport = true;
        if (declared.has(node.text) && node.text !== name) reaches.add(node.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(statement);
    touches.set(name, { reaches, fromImport });
  }
  const reachesImport = (name, seen = new Set()) => {
    if (seen.has(name)) return false;
    seen.add(name);
    const entry = touches.get(name);
    return !!entry && (entry.fromImport || [...entry.reaches].some((next) => reachesImport(next, seen)));
  };
  for (const [name, statement] of declared) {
    if (isExported(statement) && !reachesImport(name)) problems.push(`${name}: an exported type that is built from no imported type`);
  }
  for (const gap of ["lastReceivedLabel", "previewBytes", "previewsPending"]) {
    if (text.includes(gap)) problems.push(`${gap}: a known fixture gap lives in the fixture's declaration, not in the contract`);
  }
  return problems;
}

describe("src/lib/contract.ts (#1357)", () => {
  it("exists", () => {
    expect(readContract(), `${relative(REPO, CONTRACT_FILE)} does not exist`).not.toBeNull();
  });

  it("has no run-time code: TypeScript compiles it to an empty `export {}`", () => {
    const text = readContract();
    expect(text, "the contract file does not exist").not.toBeNull();
    const { outputText } = ts.transpileModule(text, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, isolatedModules: true },
    });
    expect(outputText.trim()).toBe("export {};");
  });

  it("writes no answer shape out by hand: every exported type is built from imported types", () => {
    const text = readContract();
    expect(text, "the contract file does not exist").not.toBeNull();
    expect(handWrittenShapes(text)).toEqual([]);
  });

  describe("the hand-written-shape rule, proved on samples", () => {
    it("accepts types built from imports, typeof an imported function and a generic helper", () => {
      expect(
        handWrittenShapes(
          [
            'import type { AboutFacts } from "orbit/server/about";',
            'import type { listImapInbox } from "orbit/server/imap-inbox";',
            "type Wire<T> = { [K in keyof T]: T[K] extends Date ? string : Wire<T[K]> } & { __wire?: never };",
            "export type About = Wire<AboutFacts>;",
            "export type Inbox = Awaited<ReturnType<typeof listImapInbox>>;",
            'export type Row = import("orbit/server/x").Row;',
          ].join("\n"),
        ),
      ).toEqual([]);
    });
    it("refuses a field written out, in a literal or an interface, and a type made of nothing imported", () => {
      expect(handWrittenShapes('import type { A } from "x";\nexport type B = A & { extra: string };')).toHaveLength(1);
      expect(handWrittenShapes("export interface C { id: string }")).toHaveLength(2);
      expect(handWrittenShapes("export type D = string;")).toHaveLength(1);
    });
    it("refuses a known gap named in the file", () => {
      expect(handWrittenShapes('import type { A } from "x";\nexport type B = Omit<A, "previewBytes">;')).toHaveLength(1);
    });
  });
});

/* ---- 3: no browser type from an engine path but the contract ---- */

const EXEMPT = [join(WEB_SRC, "hooks.server.js"), join(WEB_SRC, "lib/server") + "/"];
const isExempt = (file) => EXEMPT.some((entry) => (entry.endsWith("/") ? file.startsWith(entry) : file === entry));

/**
 * The `orbit/...` paths a file takes TYPES from (anything but the contract
 * file): TypeScript `import type` (whole or all-`type` specifiers), `export
 * type ... from`, `import("orbit/...")` types in code or JSDoc (typedefs,
 * @type, casts), and the JSDoc `@import` tag. A run-time `await import(...)`
 * or an `import x from` is not a type and is not reported. A `.svelte` file
 * is read through its `<script>` blocks, and its markup for JSDoc casts.
 */
function engineTypePaths(text, fileName) {
  const scripts = fileName.endsWith(".svelte")
    ? [...text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].map((match) => ({ code: match[2], ts: /lang\s*=\s*["']ts["']/.test(match[1]) }))
    : [{ code: text, ts: fileName.endsWith(".ts") }];
  const found = [];
  const note = (specifier) => {
    if (typeof specifier === "string" && specifier.startsWith("orbit/") && specifier !== CONTRACT_MODULE) found.push(specifier);
  };
  const allTypeSpecifiers = (clause) => {
    if (!clause) return false;
    if (clause.isTypeOnly) return true;
    const named = clause.namedBindings;
    return !clause.name && !!named && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((one) => one.isTypeOnly);
  };
  if (fileName.endsWith(".svelte")) {
    /* Markup holds no parseable script, but it can hold a JSDoc cast. Read only
       the JSDoc comments outside the script blocks for import("orbit/...") types. */
    const markup = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
    for (const comment of markup.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
      for (const match of comment[0].matchAll(/\bimport\(\s*(["'])([^"']*)\1\s*\)/g)) note(match[2]);
    }
  }
  for (const script of scripts) {
    const sourceFile = parse(script.code, fileName, script.ts ? ts.ScriptKind.TS : ts.ScriptKind.JS);
    const visit = (node) => {
      if (ts.isImportDeclaration(node) && allTypeSpecifiers(node.importClause)) note(node.moduleSpecifier.text);
      else if (ts.isExportDeclaration(node) && node.isTypeOnly && node.moduleSpecifier) note(node.moduleSpecifier.text);
      else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) note(node.argument.literal.text);
      else if (ts.isJSDocImportTag?.(node)) note(node.moduleSpecifier.text);
      ts.forEachChild(node, visit);
      for (const block of node.jsDoc ?? []) visit(block);
    };
    visit(sourceFile);
  }
  return found;
}

/**
 * The cheap test before parsing: every spelling the scanner catches writes the
 * specifier "orbit/..." as one literal, so a file without that text cannot name
 * an engine path and is not parsed. (A specifier built from escapes or pieces
 * is not caught by the scanner either.)
 */
const mayNameEnginePath = (/** @type {string} */ text) => text.includes("orbit/");

function* walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") yield* walk(path);
    } else if (/\.(js|ts|svelte)$/.test(entry.name)) {
      yield path;
    }
  }
}

describe("no type under web/src comes from an engine path but the contract (#1357)", () => {
  it("holds for every .js, .ts and .svelte file outside hooks.server.js and lib/server/", () => {
    const problems = [];
    for (const file of walk(WEB_SRC)) {
      if (isExempt(file)) continue;
      const text = readFileSync(file, "utf8");
      if (!mayNameEnginePath(text)) continue;
      const paths = engineTypePaths(text, file);
      for (const path of new Set(paths)) problems.push(`${relative(REPO, file)}: takes a type from "${path}" (x${paths.filter((one) => one === path).length})`);
    }
    expect(problems, `use "${CONTRACT_MODULE}" instead:\n  ${problems.join("\n  ")}`).toEqual([]);
  });

  describe("the scanner, proved on samples", () => {
    const CAUGHT = [
      ["a JSDoc typedef import", "/** @typedef {import('orbit/server/about').AboutFacts} About */\nexport {};", "a.js"],
      ["a JSDoc @type import in double quotes", '/** @type {Record<string, import("orbit/lib/workspace").Row>} */\nexport const x = {};', "a.js"],
      ["a JSDoc @import tag", '/** @import { Row } from "orbit/server/rows" */\nexport {};', "a.js"],
      ["a TypeScript import type", 'import type { Row } from "orbit/server/rows";\nexport const x: Row | null = null;', "a.ts"],
      ["a TypeScript import with only type specifiers", 'import { type Row } from "orbit/server/rows";\nexport const x: Row | null = null;', "a.ts"],
      ["a TypeScript export type from", 'export type { Row } from "orbit/server/rows";', "a.ts"],
      ["a TypeScript inline import type", 'export type X = import("orbit/server/rows").Row;', "a.ts"],
      ["a Svelte script block's JSDoc", '<script>\n  /** @type {import("orbit/server/rows").Row} */\n  let row;\n</script>\n<p>{row}</p>', "a.svelte"],
      ["a cast in Svelte markup, single quotes", "<script>let a;</script>\n<p>{f(/** @type {import('orbit/server/rows').Row} */ (a))}</p>", "a.svelte"],
      ["a cast in Svelte markup, double quotes", '<script>let a;</script>\n<p>{f(/** @type {import("orbit/server/rows").Row} */ (a))}</p>', "a.svelte"],
      ["an {@const} with a cast in Svelte markup", '<script>let a;</script>\n{@const row = /** @type {import("orbit/server/rows").Row} */ (a)}\n<p>{row}</p>', "a.svelte"],
      ["a Svelte lang=ts block", '<script lang="ts">\n  import type { Row } from "orbit/server/rows";\n  let row: Row;\n</script>', "a.svelte"],
    ];
    it.each(CAUGHT)("catches %s", (_label, text, name) => {
      expect(engineTypePaths(text, name).length).toBeGreaterThan(0);
    });

    it("the pre-check never skips a file the scanner would catch", () => {
      for (const [, text, name] of CAUGHT) expect(mayNameEnginePath(text), name).toBe(true);
    });

    it.each([
      ["a run-time dynamic import", 'export const load = async () => (await import("orbit/server/rows")).read();', "a.js"],
      ["a run-time default import", 'import rows from "orbit/server/rows";\nexport default rows;', "a.js"],
      ["a run-time named import", 'import { read } from "orbit/server/rows";\nexport const x = read();', "a.ts"],
      ["a type from the contract", '/** @type {import("orbit/lib/contract").Row} */\nexport const x = {};', "a.js"],
      ["an import type from the contract", 'import type { Row } from "orbit/lib/contract";\nexport const x: Row | null = null;', "a.ts"],
      ["a type from a web path", "/** @type {import('../workspace.js').Row} */\nexport const x = {};", "a.js"],
      ["a run-time import in Svelte markup", '<script>let a;</script>\n{#await import("orbit/server/rows") then rows}<p>{rows.x}</p>{/await}', "a.svelte"],
      ["a cast to a contract type in Svelte markup", '<script>let a;</script>\n<p>{f(/** @type {import("orbit/lib/contract").Row} */ (a))}</p>', "a.svelte"],
      ["a run-time import inside a Svelte script", '<script>\n  const rows = await import("orbit/server/rows");\n</script>', "a.svelte"],
    ])("leaves %s alone", (_label, text, name) => {
      expect(engineTypePaths(text, name)).toEqual([]);
    });
  });
});

/* ---- 4: the type check really catches a broken fixture ---- */

/** The type text of the JSDoc @type right above `export const NAME`, in the fixture file. */
function declaredTypeText(file, name) {
  const sourceFile = parse(readFileSync(file, "utf8"), file, ts.ScriptKind.JS);
  const statement = sourceFile.statements.find(
    (one) => ts.isVariableStatement(one) && one.declarationList.declarations.some((declaration) => declaration.name.getText() === name),
  );
  const tag = statement?.jsDoc?.at(-1)?.tags?.find(ts.isJSDocTypeTag);
  return tag?.typeExpression?.type.getText();
}

/** The semantic errors of one in-memory module, by line, against the repository's own sources. */
function errorLines(source) {
  const virtualFile = join(REPO, "tests/unit/__contract-types-virtual-1357.ts");
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.dom.d.ts", "lib.esnext.d.ts"],
    types: ["node"],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    baseUrl: REPO,
    paths: { "orbit/*": ["src/*"], "@/*": ["src/*"] },
  };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (file) => file === virtualFile || fileExists.call(host, file);
  host.readFile = (file) => (file === virtualFile ? source : readFile.call(host, file));
  host.getSourceFile = (file, languageVersion, onError, shouldCreate) =>
    file === virtualFile ? ts.createSourceFile(file, source, languageVersion) : getSourceFile.call(host, file, languageVersion, onError, shouldCreate);
  const program = ts.createProgram([virtualFile], options, host);
  const sourceFile = program.getSourceFile(virtualFile);
  const lines = program.getSemanticDiagnostics(sourceFile).map((one) => sourceFile.getLineAndCharacterOfPosition(one.start).line + 1);
  return { lines, program, sourceFile };
}

/** A property of the row type that is optional but does not allow null, found through the checker. */
function optionalWithoutNull(program, sourceFile) {
  const checker = program.getTypeChecker();
  const alias = sourceFile.statements.find((one) => ts.isTypeAliasDeclaration(one) && one.name.text === "Row");
  const properties = alias ? checker.getPropertiesOfType(checker.getTypeAtLocation(alias.name)) : [];
  return properties.find((property) => {
    if (!(property.flags & ts.SymbolFlags.Optional)) return false;
    const type = checker.getTypeOfSymbol(property);
    return !(type.isUnion() ? type.types : [type]).some((member) => member.flags & ts.TypeFlags.Null);
  })?.name;
}

describe("the type check catches a broken fixture (#1357)", () => {
  // Building one program over the engine's sources measures about 5 s before the
  // contract file adds its own imports, above the 5 s default; so an explicit
  // limit here, for this test only.
  it("refuses a missing field, an extra field, a wrong type, lifecycle \"stored\" and null for an optional field; accepts the good value", { timeout: 90_000 } /* 90 s is about four times the slowest seen: 6.7 to 10.2 s alone, 21 to 24 s on a busy host */, async () => {
    const file = join(REPO, "web/src/lib/data/fixtures/workspace.js");
    const typeText = declaredTypeText(file, "DOCUMENTS_FIXTURE");
    expect(typeText, "DOCUMENTS_FIXTURE declares no JSDoc @type").toBeTruthy();
    expect(typeText, `DOCUMENTS_FIXTURE's @type must import from "${CONTRACT_MODULE}"`).toContain(CONTRACT_MODULE);

    const { DOCUMENTS_FIXTURE } = await import("../../web/src/lib/data/fixtures/workspace.js");
    const firstKey = Object.keys(DOCUMENTS_FIXTURE)[0];
    const withRow = (change) => {
      const answer = structuredClone(DOCUMENTS_FIXTURE);
      change(answer[firstKey][0], answer);
      return JSON.stringify(answer);
    };

    /* The row type is read off the answer type, so it needs no name of its own. */
    const baseLines = [`type Answer = ${typeText};`, "type Row = Answer[string][number];"];
    const cases = [
      { label: "the good value", bad: false, value: withRow(() => {}) },
      { label: "a missing field", bad: true, value: withRow((row) => delete row.displayName) },
      { label: "an extra field", bad: true, value: withRow((row) => (row.notAnEngineField = 1)) },
      { label: "a wrong type", bad: true, value: withRow((row) => (row.sizeBytes = "large")) },
      { label: 'lifecycle "stored"', bad: true, value: withRow((row) => (row.lifecycle = "stored")) },
    ];
    /* A property that is optional but not nullable, if the row type has one;
       otherwise a small sample of the same form (an optional field, null given). */
    const probe = errorLines([...baseLines, "export {};"].join("\n"));
    const optional = optionalWithoutNull(probe.program, probe.sourceFile);
    const sample = optional === undefined;
    if (sample) {
      cases.push({ label: "null for an optional field (sample type)", bad: true, sample: "type S = { id: string; note?: string };", value: '{"id":"a","note":null}' });
      cases.push({ label: "the sample without the optional field", bad: false, sample: "type S = { id: string; note?: string };", value: '{"id":"a"}' });
    } else {
      cases.push({ label: `null for the optional field ${optional}`, bad: true, value: withRow((row) => (row[optional] = null)) });
    }

    const lines = [...baseLines, ...(sample ? ["type S = { id: string; note?: string };"] : [])];
    const lineOf = new Map();
    cases.forEach((one, index) => {
      lines.push(`const c${index}: ${one.sample ? "S" : "Answer"} = ${one.value};`);
      lineOf.set(one, lines.length);
    });
    lines.push("export {};");

    const { lines: errors } = errorLines(lines.join("\n"));
    const problems = [];
    if (errors.some((line) => line <= baseLines.length)) problems.push("the answer type itself does not compile (is the contract type resolvable?)");
    for (const one of cases) {
      const flagged = errors.includes(lineOf.get(one));
      if (one.bad && !flagged) problems.push(`${one.label}: accepted, but it should be an error`);
      if (!one.bad && flagged) problems.push(`${one.label}: refused, but it is good`);
    }
    expect(problems).toEqual([]);
  });
});

/* ---- 5: the four settings answers inside routes send a date ---- */

const mocks = vi.hoisted(() => ({
  getAuthConfig: vi.fn(),
  requireSession: vi.fn(),
  assertOutsideMaintenance: vi.fn(),
  assertKeyUsable: vi.fn(),
  readInstanceContactSettings: vi.fn(),
  setPublicContactAddress: vi.fn(),
  readUploadLimitSettings: vi.fn(),
  setUploadLimit: vi.fn(),
  readMailLimitSettings: vi.fn(),
  setMailLimit: vi.fn(),
  readArchiveRetentionSettings: vi.fn(),
  setArchiveRetention: vi.fn(),
}));

vi.mock("orbit/lib/env", () => ({ getAuthConfig: mocks.getAuthConfig }));
vi.mock("orbit/lib/auth/session", async (importOriginal) => ({ ...(await importOriginal()), requireSession: mocks.requireSession }));
vi.mock("orbit/server/maintenance", () => ({ assertOutsideMaintenance: mocks.assertOutsideMaintenance }));
vi.mock("orbit/server/key-state", () => ({ assertKeyUsable: mocks.assertKeyUsable, noteRefusedSignIn: vi.fn() }));
vi.mock("orbit/server/instance-contact", () => ({
  readInstanceContactSettings: mocks.readInstanceContactSettings,
  setPublicContactAddress: mocks.setPublicContactAddress,
}));
vi.mock("orbit/server/upload-limit", async (importOriginal) => ({
  ...(await importOriginal()),
  readUploadLimitSettings: mocks.readUploadLimitSettings,
  setUploadLimit: mocks.setUploadLimit,
}));
vi.mock("orbit/server/mail-limit", async (importOriginal) => ({
  ...(await importOriginal()),
  readMailLimitSettings: mocks.readMailLimitSettings,
  setMailLimit: mocks.setMailLimit,
}));
vi.mock("orbit/server/archive-retention", async (importOriginal) => ({
  ...(await importOriginal()),
  readArchiveRetentionSettings: mocks.readArchiveRetentionSettings,
  setArchiveRetention: mocks.setArchiveRetention,
}));

const routes = {
  contact: await import("../../src/server/http/routes/admin/contact.ts"),
  "upload-limit": await import("../../src/server/http/routes/admin/upload-limit.ts"),
  "mail-limit": await import("../../src/server/http/routes/admin/mail-limit.ts"),
  "archive-storage": await import("../../src/server/http/routes/admin/archive-storage.ts"),
};
const { harness } = await import("../../web/src/lib/server/fixture-routes.js");
const answerKey = { contact: "contact", "upload-limit": "uploadLimit", "mail-limit": "mailLimit", "archive-storage": "archiveStorage" };

describe("the settings answers inside routes send a date for updatedAt, as the engine always does (#1357)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(Object.keys(routes))("/api/admin/%s, in fixture mode", async (name) => {
    vi.stubEnv("ORBIT_FIXTURES", "1");
    const response = await routes[name].GET({ cookies: {}, request: new Request(`https://orbit.example/api/admin/${name}`) }, (seen) => harness({ id: `/api/admin/${name}`, method: "GET" }, seen));
    expect(response.status).toBe(200);
    const { updatedAt } = (await response.json())[answerKey[name]];
    expect(typeof updatedAt, "updatedAt must be an ISO date string, not null").toBe("string");
    expect(new Date(updatedAt).toISOString()).toBe(updatedAt);
  });
});
