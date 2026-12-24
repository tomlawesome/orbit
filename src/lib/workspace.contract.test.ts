import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { reminderPreferenceSchema } from "./preferences";
import { workspaceSchema } from "./workspace";

/*
 * Contract fixtures (#1357, ADR-0039 section 2): every canned engine answer in
 * web/src/lib/data/fixtures/ must stand for what the engine route sends, so a
 * fixture can never describe a field, a value or a shape the engine would not
 * send. The fidelity gate serves these as JSON; if they drift from the engine,
 * the gate proves a parallel path, not the live one.
 *
 * Two checks, one `it` per fixture export, named "<file>.<export>":
 *  - a route with a zod schema: the value parses with it (workspace answers);
 *  - every engine answer: the export DECLARES its type from the contract file
 *    (src/lib/contract.ts), by a JSDoc `@type` that imports from
 *    "orbit/lib/contract", with no cast in its initialiser; and no key of the
 *    real value is missing from that type (the web type check cannot see an
 *    extra field that arrives through a spread, a variable or a .map()).
 *
 * A fixture that is no route's answer, or a sign-in answer (#2145), is skipped
 * by name (`it.skip`) with its reason, so the gap is visible in the report. A
 * new fixture export that is in neither list fails the last test here.
 */

const FIXTURES_DIR = fileURLToPath(new URL("../../web/src/lib/data/fixtures", import.meta.url));
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const CONTRACT_MODULE = "orbit/lib/contract";

type Problems = string[];
type Check = { check: (value: unknown) => Problems };
type Contract = Check | { skip: string };

const formatIssues = (error: z.ZodError): Problems =>
  error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);

/* The fields a schema (looked through its optional, nullable and default
   wrappers) declares, walked alongside the value. zod strips unknown keys on
   parse, so without this a fixture field the schema lacks would pass silently. */
function unknownFields(schema: unknown, value: unknown, path: string[] = []): Problems {
  let current = schema as { def?: { innerType?: unknown; type?: string }; shape?: Record<string, unknown>; element?: unknown };
  while (current?.def?.innerType) current = current.def.innerType as typeof current;
  if (value === null || typeof value !== "object") return [];
  if (current?.def?.type === "array" && Array.isArray(value)) {
    return value.flatMap((entry, index) => unknownFields(current.element, entry, [...path, String(index)]));
  }
  if (current?.def?.type === "object" && current.shape && !Array.isArray(value)) {
    const shape = current.shape;
    return Object.entries(value).flatMap(([key, entry]) =>
      key in shape
        ? unknownFields(shape[key], entry, [...path, key])
        : [`${[...path, key].join(".")}: the schema has no such field`],
    );
  }
  return [];
}

/** Parse with the engine's schema and also refuse fields it does not declare. */
const parsesWith = (schema: z.ZodType): Check => ({
  check: (value) => {
    const parsed = schema.safeParse(value);
    return [...(parsed.success ? [] : formatIssues(parsed.error)), ...unknownFields(schema, value)];
  },
});

/** The same, for a fixture that is a map of answers (one per key). */
const parsesEachWith = (schema: z.ZodType): Check => ({
  check: (value) =>
    Object.entries(value as Record<string, unknown>).flatMap(([name, entry]) =>
      parsesWith(schema).check(entry).map((problem) => `${name}.${problem}`),
    ),
});

/** An engine answer whose route has no schema: only its declaration is checked. */
const declaredOnly: Check = { check: () => [] };

const noSchema = (what: string): Contract => ({ skip: what });

/* ---- The declaration: a JSDoc @type from the contract file, and no cast ---- */

const parseJs = (text: string, fileName = "fixture.js") =>
  ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

const exportedStatement = (sourceFile: ts.SourceFile, name: string) =>
  sourceFile.statements.find(
    (statement): statement is ts.VariableStatement =>
      ts.isVariableStatement(statement) &&
      !!statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) &&
      statement.declarationList.declarations.some((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name),
  );

/** The `@type` of the JSDoc block directly above the export. */
function declaredTypeNode(statement: ts.VariableStatement): ts.TypeNode | undefined {
  const blocks = (statement as unknown as { jsDoc?: ts.JSDoc[] }).jsDoc;
  const tag = blocks?.at(-1)?.tags?.find(ts.isJSDocTypeTag);
  return tag?.typeExpression?.type;
}

const mentionsContract = (node: ts.Node): boolean => {
  if (ts.isImportTypeNode(node)) {
    const argument = node.argument;
    return ts.isLiteralTypeNode(argument) && ts.isStringLiteral(argument.literal) && argument.literal.text === CONTRACT_MODULE;
  }
  return ts.forEachChild(node, (child) => (mentionsContract(child) ? true : undefined)) ?? false;
};

const isNullType = (node: ts.TypeNode) => ts.isLiteralTypeNode(node) && node.literal.kind === ts.SyntaxKind.NullKeyword;

/**
 * Why a declared type is not the plain contract type, or null when it is.
 * The plain forms allowed, and no others: the contract type itself
 * (`import("orbit/lib/contract").X`, no type arguments), `Record<string, P>`,
 * `P[]` / `Array<P>` and `P | null`, each over a plain P, and parentheses. Any
 * other wrapper (Omit, Partial, Pick, an intersection, another union, any) is
 * an alteration, and only the two known gaps may carry one.
 */
function alteration(node: ts.TypeNode): string | null {
  if (ts.isParenthesizedTypeNode(node)) return alteration(node.type);
  if (ts.isImportTypeNode(node)) {
    if (!mentionsContract(node)) return "it imports from a path other than the contract";
    return node.typeArguments?.length ? "it applies type arguments to the contract type" : null;
  }
  if (ts.isArrayTypeNode(node)) return alteration(node.elementType);
  if (ts.isTypeReferenceNode(node)) {
    const name = node.typeName.getText();
    const args = node.typeArguments ?? [];
    if (name === "Record" && args.length === 2 && args[0].kind === ts.SyntaxKind.StringKeyword) return alteration(args[1]);
    if (name === "Array" && args.length === 1) return alteration(args[0]);
    return `${name} changes the contract type`;
  }
  if (ts.isUnionTypeNode(node)) {
    const rest = node.types.filter((one) => !isNullType(one));
    return node.types.length === 2 && rest.length === 1 ? alteration(rest[0]) : "a union with something other than null";
  }
  if (ts.isIntersectionTypeNode(node)) return "an intersection changes the contract type";
  return `${node.getText()} is not a contract type`;
}

/** Casts in an initialiser: a parenthesised value with a JSDoc @type, or a TS assertion. */
function castsIn(node: ts.Node): ts.Node[] {
  const found: ts.Node[] = [];
  const visit = (child: ts.Node) => {
    const blocks = (child as unknown as { jsDoc?: ts.JSDoc[] }).jsDoc;
    const typed = blocks?.some((block) => block.tags?.some((tag) => ts.isJSDocTypeTag(tag)));
    if ((ts.isParenthesizedExpression(child) && typed) || ts.isAsExpression(child) || ts.isTypeAssertionExpression(child) || ts.isSatisfiesExpression(child)) found.push(child);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

/** What is wrong with how `exportName` declares its type, in the source text of its file. */
function declarationProblems(text: string, exportName: string, { gap }: { gap: boolean }): Problems {
  const sourceFile = parseJs(text);
  const statement = exportedStatement(sourceFile, exportName);
  if (!statement) return [`${exportName}: no such export`];
  const typeNode = declaredTypeNode(statement);
  if (!typeNode) return [`${exportName}: no JSDoc @type right above the export; declare its type with import("${CONTRACT_MODULE}")`];
  if (!mentionsContract(typeNode)) return [`${exportName}: its @type does not import from "${CONTRACT_MODULE}" (${typeNode.getText().replace(/\s+/g, " ")})`];
  const problems: Problems = [];
  const changed = alteration(typeNode);
  if (changed && !gap) problems.push(`${exportName}: its declared type is not the plain contract type (${changed}); only the known gaps may alter it`);
  if (!changed && gap) problems.push(`${exportName}: it is listed in KNOWN_GAPS but declares the plain contract type; the gap is fixed, delete the entry`);
  const initialiser = statement.declarationList.declarations.find((one) => ts.isIdentifier(one.name) && one.name.text === exportName)?.initializer;
  for (const cast of initialiser ? castsIn(initialiser) : []) {
    const where = sourceFile.getLineAndCharacterOfPosition(cast.getStart()).line + 1;
    problems.push(`${exportName}: a cast hides a value at line ${where}; remove it so the declared type checks it`);
  }
  return problems;
}

/* ---- The type walker: no key of the real value outside its declared type ---- */

function makeProgram(roots: string[], virtual: Record<string, string> = {}) {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.dom.d.ts", "lib.esnext.d.ts"],
    types: ["node"],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    allowJs: true,
    checkJs: false,
    esModuleInterop: true,
    resolveJsonModule: true,
    baseUrl: REPO,
    paths: { "orbit/*": ["src/*"], "@/*": ["src/*"], "$lib/*": ["web/src/lib/*"] },
  };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (file) => file in virtual || fileExists.call(host, file);
  host.readFile = (file) => virtual[file] ?? readFile.call(host, file);
  host.getSourceFile = (file, languageVersionOrOptions, onError, shouldCreate) =>
    file in virtual
      ? ts.createSourceFile(file, virtual[file], languageVersionOrOptions)
      : getSourceFile.call(host, file, languageVersionOrOptions, onError, shouldCreate);
  return ts.createProgram([...roots, ...Object.keys(virtual)], options, host);
}

const OBJECTISH = ts.TypeFlags.Object | ts.TypeFlags.Intersection | ts.TypeFlags.NonPrimitive;

/**
 * Keys of `value` that `type` does not have, with their paths. Looks through
 * unions (the member with fewest extras wins), null, arrays and tuples, string
 * index signatures (Record) and intersections. `any` and `unknown` allow
 * anything, so a declared type that resolves to them is reported elsewhere.
 */
function extraFields(checker: ts.TypeChecker, type: ts.Type, value: unknown, path: string[] = []): Problems {
  if (value === null || typeof value !== "object") return [];
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return [];
  const members = (type.isUnion() ? type.types : [type]).filter((member) => member.flags & OBJECTISH);
  if (members.length === 0) return [];
  const attempts = members.map((member) => {
    if (Array.isArray(value)) {
      const element = checker.getIndexTypeOfType(member, ts.IndexKind.Number);
      return element ? value.flatMap((entry, index) => extraFields(checker, element, entry, [...path, `[${index}]`])) : [];
    }
    const properties = new Map(checker.getPropertiesOfType(member).map((property) => [property.name, property]));
    const indexed = checker.getIndexTypeOfType(member, ts.IndexKind.String);
    return Object.entries(value).flatMap(([key, entry]): Problems => {
      const property = properties.get(key);
      const child = property ? checker.getTypeOfSymbol(property) : indexed;
      return child ? extraFields(checker, child, entry, [...path, key]) : [`${[...path, key].join(".")}: the declared type has no such field`];
    });
  });
  return attempts.reduce((best, next) => (next.length < best.length ? next : best));
}

const declaredTypeOf = (program: ts.Program, file: string, name: string): ts.Type | undefined => {
  const sourceFile = program.getSourceFile(file);
  const statement = sourceFile && exportedStatement(sourceFile, name);
  const declaration = statement?.declarationList.declarations.find((one) => ts.isIdentifier(one.name) && one.name.text === name);
  return declaration && program.getTypeChecker().getTypeAtLocation(declaration.name);
};

/* A fixture that departs from the contract in a way its picture shows, named
   so the departure stays visible (owner, #1357). Exactly two. Each entry holds
   a test that the gap is still there; when the fixture is fixed, delete the
   entry (and the Omit or intersection in the fixture's declaration). */
const KNOWN_GAPS: Record<string, { why: string; stillThere: (value: unknown) => boolean }> = {
  "relay.RELAY_FIXTURE": {
    why: "sends lastReceivedLabel, which the engine does not send and the relay screen reads (the picture shows it)",
    stillThere: (value) => "lastReceivedLabel" in (value as { relay: object }).relay,
  },
  "admin.ADMIN_DOCUMENT_HEALTH_FIXTURE": {
    why: "lacks previewBytes and previewsPending, which the engine sends and which would add a row to administration",
    stillThere: (value) => {
      const health = (value as { health: object }).health;
      return !("previewBytes" in health) && !("previewsPending" in health);
    },
  },
};

const CONTRACTS: Record<string, Contract> = {
  /* GET /api/workspace answers { workspace }, parsed here as workspaceSchema. */
  "workspace.WORKSPACE_FIXTURE": parsesWith(workspaceSchema),
  /* The archived scene's item (#1609) sits in Harlow Home beside the sample's own, as a browser that asks for the scene is sent it. */
  "workspace.ARCHIVED_ITEM_FIXTURE": {
    check: (value) => {
      const sample = modules.workspace.WORKSPACE_FIXTURE as { households: { items: unknown[] }[] };
      const [harlow, ...others] = sample.households;
      return parsesWith(workspaceSchema).check({ ...sample, households: [{ ...harlow, items: [...harlow.items, value] }, ...others] });
    },
  },
  /* The import-closed scene (#1611) stands in Harlow Home's place, as a browser that asks for the scene is sent it. */
  "workspace.IMPORT_CLOSED_HOUSEHOLD_FIXTURE": {
    check: (value) => {
      const sample = modules.workspace.WORKSPACE_FIXTURE as { households: { id: string }[] };
      return parsesWith(workspaceSchema).check({ ...sample, households: sample.households.map((one) => (one.id === (value as { id: string }).id ? value : one)) });
    },
  },
  "workspace.WORKSPACE_FIXTURE_TODAY": noSchema("not an API field: the chart's date pin, sent beside the workspace by the fixture routes (#1357)"),
  "arrival.NEWCOMER_ARRIVAL_FIXTURE": parsesWith(workspaceSchema),
  "arrival.ARRIVAL_FIXTURES": parsesEachWith(workspaceSchema),

  /* GET /api/settings/reminders: only the preference pair has a schema
     (reminderPreferenceSchema, the PUT body); the rendered labels and
     outboundMail have none, so the pair is parsed and the rest is declared. */
  "settings.REMINDERS_FIXTURE": {
    check: (value) => {
      const { emailEnabled, firstWarningDays, finalWarningDays } = (value as { reminders: Record<string, unknown> }).reminders;
      const parsed = reminderPreferenceSchema.safeParse({ emailEnabled, firstWarningDays, finalWarningDays });
      return parsed.success ? [] : formatIssues(parsed.error).map((problem) => `reminders.${problem}`);
    },
  },

  /* Sign-in answers: #2145 (v0.3.15), after #1326. */
  "workspace.SESSION_FIXTURE": noSchema("a sign-in answer (GET /api/auth/session): #2145, after #1326"),
  "admin.SIGN_IN_METHODS_FIXTURES": noSchema("a sign-in answer (GET /api/auth/methods): #2145, after #1326"),
  "admin.SETUP_LINK_FIXTURES": noSchema("a sign-in answer (POST /api/admin/users/{userId}/setup-link): #2145, after #1326"),

  /* Routes whose answer is a TypeScript type of the engine: declared from the contract. */
  "workspace.DOCUMENTS_FIXTURE": declaredOnly,
  "workspace.ARCHIVED_DOCUMENTS_FIXTURE": declaredOnly,
  "workspace.PROVING_DOCUMENTS_FIXTURE": declaredOnly,
  "workspace.PROVING_PAGE_COUNTS": noSchema("not an API field: the rig's page count per proving document, read by the reader and the card"),
  "about.ABOUT_FIXTURE": declaredOnly,
  "about.LIBRARIES_FIXTURE": noSchema("not a route's answer: the page builds it from the image's bill of materials"),
  "admin.ADMIN_USERS_FIXTURE": declaredOnly,
  "admin.ADMIN_HEALTH_FIXTURE": declaredOnly,
  "admin.ADMIN_DOCUMENT_HEALTH_FIXTURE": declaredOnly,
  "admin.ADMIN_ROTATION_FIXTURE": declaredOnly,
  "admin.ADMIN_RECOVERY_BUNDLE_FIXTURE": declaredOnly,
  "household.MEMBERS_FIXTURE": declaredOnly,
  "household.INVITATIONS_FIXTURE": declaredOnly,
  "inbox.INBOX_FIXTURE": declaredOnly,
  "relay.RELAY_FIXTURE": declaredOnly,
  "relay.SENDER_SCENES": declaredOnly,
  "system-status.SYSTEM_STATUS_FIXTURE": declaredOnly,
  "settings.SENT_LATELY_FIXTURE": declaredOnly,

  /* Page data and display values, not an engine route's answer. */
  "admin.adminFixture": noSchema("display values for rows no route answers; no schema"),
  "relay.relayFixture": noSchema("the mockup's display values, not a route answer; no schema"),
  "settings.settingsFixture": noSchema("the mockup's display values, not a route answer; no schema"),
  "maintenance.MAINTENANCE_FIXTURE": noSchema("maintenance page data built by the server from MaintenanceState, not a route answer"),
  "maintenance.MAINTENANCE_FIXTURE_ONE": noSchema("maintenance page data built by the server from MaintenanceState, not a route answer"),
  "maintenance.MAINTENANCE_KEY_FIXTURE": noSchema("maintenance page data built by the server from MaintenanceState, not a route answer"),
  "maintenance.MAINTENANCE_KEY_FIXTURE_CONTACT": noSchema("maintenance page data built by the server from MaintenanceState, not a route answer"),
};

const modules: Record<string, Record<string, unknown>> = {};
const fixtureFiles: string[] = [];
for (const file of readdirSync(FIXTURES_DIR).filter((name) => name.endsWith(".js")).sort()) {
  // chunk-inputs: web/src/lib/data/fixtures/*.js
  modules[basename(file, ".js")] = await import(/* @vite-ignore */ join(FIXTURES_DIR, file));
  fixtureFiles.push(join(FIXTURES_DIR, file));
}

/* One program over every fixture file, its declared types read up front. */
const fixtureProgram = makeProgram(fixtureFiles);
const declaredTypes = new Map<string, ts.Type>();
for (const [file, exports] of Object.entries(modules)) {
  for (const exportName of Object.keys(exports)) {
    const type = declaredTypeOf(fixtureProgram, join(FIXTURES_DIR, `${file}.js`), exportName);
    if (type) declaredTypes.set(`${file}.${exportName}`, type);
  }
}
const fixtureChecker = fixtureProgram.getTypeChecker();

const failWith = (name: string, problems: Problems, what = "does not match the engine") => {
  if (problems.length > 0) {
    expect.fail(`${name} ${what} (${problems.length} problem${problems.length === 1 ? "" : "s"}):\n  ${problems.join("\n  ")}`);
  }
};

/** Everything wrong with one fixture export: schema, declaration, then the walk. */
function fixtureProblems(name: string, contract: Check, value: unknown): Problems {
  const [file, exportName] = [name.slice(0, name.indexOf(".")), name.slice(name.indexOf(".") + 1)];
  const text = readFileSync(join(FIXTURES_DIR, `${file}.js`), "utf8");
  const declaration = declarationProblems(text, exportName, { gap: name in KNOWN_GAPS });
  const schema = contract.check(value);
  if (declaration.length > 0) return [...schema, ...declaration];
  const type = declaredTypes.get(name);
  if (!type || type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) {
    return [...schema, `${name}: the declared type does not resolve to a contract type (it reads as any); check the import path and the type name`];
  }
  return [...schema, ...extraFields(fixtureChecker, type, value).map((problem) => `${name}.${problem}`)];
}

describe("contract fixtures follow the engine's types (#1357)", () => {
  for (const [file, exports] of Object.entries(modules)) {
    for (const [exportName, value] of Object.entries(exports)) {
      const name = `${file}.${exportName}`;
      const contract = CONTRACTS[name];
      if (contract && "skip" in contract) {
        it.skip(`${name}: ${contract.skip}`, () => {});
      } else if (contract) {
        it(name, () => failWith(name, fixtureProblems(name, contract, value)));
      }
    }
  }

  it("every fixture export is covered by this table, and every entry names a real export", () => {
    const real = Object.entries(modules).flatMap(([file, exports]) => Object.keys(exports).map((exportName) => `${file}.${exportName}`));
    failWith("the contract table", [
      ...real.filter((name) => !(name in CONTRACTS)).map((name) => `${name}: a fixture export with no entry in CONTRACTS`),
      ...Object.keys(CONTRACTS).filter((name) => !real.includes(name)).map((name) => `${name}: an entry for an export that does not exist`),
    ]);
  });
});

describe("the workspace fixtures carry what the schema's defaults hide (#1357)", () => {
  const workspaces = [
    ["workspace.WORKSPACE_FIXTURE", modules.workspace.WORKSPACE_FIXTURE],
    ["arrival.NEWCOMER_ARRIVAL_FIXTURE", modules.arrival.NEWCOMER_ARRIVAL_FIXTURE],
    ...Object.entries(modules.arrival.ARRIVAL_FIXTURES as Record<string, unknown>).map(([scene, one]) => [`arrival.ARRIVAL_FIXTURES.${scene}`, one]),
  ] as [string, { households: Record<string, unknown>[] }][];
  const households: [string, Record<string, unknown>][] = [
    ...workspaces.flatMap(([name, one]) => one.households.map((household, index): [string, Record<string, unknown>] => [`${name}.households[${index}] (${household.id})`, household])),
    ["workspace.IMPORT_CLOSED_HOUSEHOLD_FIXTURE", modules.workspace.IMPORT_CLOSED_HOUSEHOLD_FIXTURE as Record<string, unknown>],
  ];

  it("there are households to check", () => {
    expect(households.length).toBeGreaterThan(1);
  });

  it("every household has importInProgress, readNotificationIds and dismissedNotificationIds itself, not through the schema's defaults", () => {
    failWith(
      "the workspace fixtures",
      households.flatMap(([name, household]) =>
        ["importInProgress", "readNotificationIds", "dismissedNotificationIds"]
          .filter((field) => !Object.hasOwn(household, field))
          .map((field) => `${name}: lacks ${field}, which the engine always sends`),
      ),
      "hide fields behind the schema's defaults",
    );
  });
});

describe("the known gaps are named, not silent (#1357)", () => {
  it("there are exactly two", () => {
    expect(Object.keys(KNOWN_GAPS).sort()).toEqual(["admin.ADMIN_DOCUMENT_HEALTH_FIXTURE", "relay.RELAY_FIXTURE"]);
  });

  for (const [name, gap] of Object.entries(KNOWN_GAPS)) {
    it(`${name} still ${gap.why}`, () => {
      const [file, exportName] = [name.slice(0, name.indexOf(".")), name.slice(name.indexOf(".") + 1)];
      if (!gap.stillThere(modules[file][exportName])) {
        expect.fail(`${name} no longer ${gap.why}: the gap is fixed. Delete its entry from KNOWN_GAPS and the Omit or intersection from the fixture's declared type.`);
      }
    });
  }
});

describe("the scanners, proved on small samples (#1357)", () => {
  const sample = (type: string, init = "{}") => `/** @type {${type}} */\nexport const NAME = ${init};`;
  const problemsOf = (text: string, gap = false) => declarationProblems(text, "NAME", { gap });

  it.each([
    ["a single-quoted import", sample("import('orbit/lib/contract').Answer")],
    ["a double-quoted import", sample('import("orbit/lib/contract").Answer')],
    ["a wrapped Record of an array", sample('Record<string,\n  import("orbit/lib/contract").Row[]>')],
    ["a nullable answer", sample('import("orbit/lib/contract").Row | null')],
    ["an Array<> of the type", sample('Array<import("orbit/lib/contract").Row>')],
  ])("accepts %s", (_label, text) => {
    expect(problemsOf(text)).toEqual([]);
  });

  it.each([
    ["no declaration", "export const NAME = {};"],
    ["a web typedef", sample("import('../workspace.js').Row")],
    ["another engine path", sample('import("orbit/server/about").AboutFacts')],
    ["a comment that is not right above", `/** @type {import("orbit/lib/contract").Row} */\n\n/** Notes. */\nexport const NAME = {};`],
    ["a cast in the initialiser", sample('import("orbit/lib/contract").Row', '{ a: /** @type {never} */ (null) }')],
    ["an Omit", sample('Omit<import("orbit/lib/contract").Row, "a">')],
    ["an intersection", sample('import("orbit/lib/contract").Row & { extra: string }')],
    ["any", sample("any")],
    ["a union with something else", sample('import("orbit/lib/contract").Row | string')],
  ])("refuses %s", (_label, text) => {
    expect(problemsOf(text).length).toBeGreaterThan(0);
  });

  it("allows an alteration only for a known gap, and requires one there", () => {
    const altered = sample('Omit<import("orbit/lib/contract").Row, "a">');
    expect(problemsOf(altered, true)).toEqual([]);
    expect(problemsOf(sample('import("orbit/lib/contract").Row'), true).join()).toContain("delete the entry");
  });

  describe("the type walker", () => {
    const file = join(REPO, "tests/unit/__walker-sample-1357.ts");
    const program = makeProgram([], {
      [file]: [
        "type Row = { id: string; note?: string | null };",
        "type Answer = { rows: Row[]; byName: Record<string, Row>; maybe: Row | null; either: { a: string } | { b: number } };",
        "export const NAME: Answer = null as never;",
      ].join("\n"),
    });
    const type = declaredTypeOf(program, file, "NAME") as ts.Type;
    const walk = (value: unknown) => extraFields(program.getTypeChecker(), type, value);
    const clean = () => ({ rows: [{ id: "a", note: null }], byName: { x: { id: "b" } }, maybe: null, either: { b: 1 } });

    it("passes a clean value", () => {
      expect(walk(clean())).toEqual([]);
    });
    it("catches an extra field added directly", () => {
      expect(walk({ ...clean(), rows: [{ id: "a", extra: 1 }] })).toEqual(["rows.[0].extra: the declared type has no such field"]);
    });
    it("catches an extra field that arrives by spread", () => {
      const base = { id: "a" };
      expect(walk({ ...clean(), byName: { x: { ...base, extra: 1 } } })).toEqual(["byName.x.extra: the declared type has no such field"]);
    });
    it("catches an extra field made in a .map() callback", () => {
      const rows = ["a", "b"].map((id) => ({ id, extra: id }));
      expect(walk({ ...clean(), rows })).toHaveLength(2);
    });
    it("catches an extra field beside a null-able or union member", () => {
      expect(walk({ ...clean(), maybe: { id: "a", extra: 1 } })).toHaveLength(1);
      expect(walk({ ...clean(), either: { a: "x", b: 1 } })).toHaveLength(1);
    });
  });
});
