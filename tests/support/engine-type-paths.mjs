import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/* The one scanner for types that reach the engine from web/src: used by
   contract-types-1357 (the whole tree) and shell-boundary-1326 (#1326 slice 7). */
const REPO = fileURLToPath(new URL("../..", import.meta.url));
const CONTRACT_MODULE = "orbit/lib/contract";
const parse = (text, name, kind = ts.ScriptKind.TS) => ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, kind);

/** Whether a path climbs out of web/ into src/: a relative one, or one through SvelteKit's `$lib`. `fileName` is from the repository's root, or whole. */
export const climbsIntoEngine = (specifier, fileName) => {
  const path = /^\$lib(?=\/|$)/u.test(specifier) ? specifier.replace("$lib", join(REPO, "web/src/lib")) : specifier.startsWith(".") ? join(dirname(fileName), specifier) : null;
  return path !== null && resolve(REPO, path).startsWith(join(REPO, "src") + "/");
};

/** An engine path: `orbit/...`, the root alias `@/...`, or a path out of web/ into src/. The contract is the one way in. */
const isEnginePath = (specifier, fileName) =>
  typeof specifier === "string" && specifier !== CONTRACT_MODULE &&
  (specifier.startsWith("orbit/") || specifier.startsWith("@/") || climbsIntoEngine(specifier, fileName));

/**
 * The `orbit/...` paths a file takes TYPES from (anything but the contract
 * file): TypeScript `import type` (whole or all-`type` specifiers), `export
 * type ... from`, `import("orbit/...")` types in code or JSDoc (typedefs,
 * @type, casts), and the JSDoc `@import` tag. A run-time `await import(...)`
 * or an `import x from` is not a type and is not reported. A `.svelte` file
 * is read through its `<script>` blocks, and its markup for JSDoc casts.
 */
export function engineTypePaths(text, fileName) {
  const scripts = fileName.endsWith(".svelte")
    ? [...text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].map((match) => ({ code: match[2], ts: /lang\s*=\s*["']ts["']/.test(match[1]) }))
    : [{ code: text, ts: fileName.endsWith(".ts") }];
  const found = [];
  const note = (specifier) => {
    if (isEnginePath(specifier, fileName)) found.push(specifier);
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
