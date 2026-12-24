import { defineConfig, globalIgnores } from "eslint/config";
import svelte from "eslint-plugin-svelte";
import tseslint from "typescript-eslint";

// eslint-plugin-svelte's own `flat/recommended` config leaves some entries
// without a `files` glob (it is designed to be spread at the top of a config
// array so those entries apply to everything). Pin every entry to `.svelte`
// explicitly instead, so this addition can never touch the JS/TS rules above
// (#620).
const svelteRecommended = svelte.configs["flat/recommended"].map((config) => ({
  ...config,
  files: config.files ?? ["**/*.svelte"],
}));

/* #1964 step 2 lists, named so the #2039 block below can keep them in force
   for web/tests/rig (a later block's rule options replace an earlier one's). */
const rigRestrictedProperties = [
  { object: "page", property: "waitForTimeout", message: "The rig waits on an event, never on time (#1964): wait for what the page shows." },
  { object: "test", property: "setTimeout", message: "The rig config sets the test limit (#1964); a spec that needs more names a constant and says why." },
  { object: "testInfo", property: "setTimeout", message: "The rig config sets the test limit (#1964); a spec that needs more names a constant and says why." },
];
const rigRestrictedSyntax = [
  { selector: "CallExpression[callee.type='Identifier'][callee.name='setTimeout']", message: "The rig waits on an event, never on time (#1964): no sleeps." },
  // A number, however it is written: a literal, or a sum, sign or
  // template with no name in it. `RIG_TEST_MS * 2` names its constant.
  { selector: "Property:matches([key.name='timeout'], [key.value='timeout'])[value.type='Literal']", message: "A rig limit comes from a named constant (e.g. RIG_EXPECT_MS in a11y-support.js), not a number (#1964)." },
  { selector: "Property:matches([key.name='timeout'], [key.value='timeout']) > :matches(UnaryExpression, BinaryExpression, TemplateLiteral):not(:has(Identifier))", message: "A rig limit comes from a named constant (e.g. RIG_EXPECT_MS in a11y-support.js), not a number (#1964)." },
];

/* #2039 (ruling v2, section 6): the wall-clock guard. Tests wait on events or
   a fake clock, never on real time. ESLint core rules, absolute
   (no suppressions file, #2039 chunk 15b);
   scripts/ci/check-shell-sleep.mjs covers `sleep` written inside a string.
   No plugin package: the one local rule below lives in this file. */
const clockReads = (p = "") => [
  `[${p}type='CallExpression'][${p}callee.object.name='Date'][${p}callee.property.name='now']`,
  `[${p}type='CallExpression'][${p}callee.object.name='performance'][${p}callee.property.name='now']`,
  `[${p}type='CallExpression'][${p}callee.object.name='process'][${p}callee.property.name='hrtime']`,
  `[${p}type='CallExpression'][${p}callee.object.object.name='process'][${p}callee.object.property.name='hrtime'][${p}callee.property.name='bigint']`,
];
const CLOCK = `:matches(${clockReads().join(", ")})`;
const WAIT_HINT = "Wait on what the test is waiting for (an event, a poll of state, a fake clock), never on real time (#2039). One real wait may be allowed by `// eslint-disable-next-line <rule> -- <reason>`.";
const wallclockProperties = [
  { property: "waitForTimeout", message: `page.waitForTimeout is a sleep. ${WAIT_HINT}` },
  { object: "Atomics", property: "wait", message: `Atomics.wait blocks on real time. ${WAIT_HINT}` },
];
const TIMERS = ["setTimeout", "setInterval", "setImmediate"];
const TIMER_MODULES = String.raw`/^(node:)?timers(\/promises)?$/`;
const timerCall = (names) => ({ selector: `CallExpression[callee.type='Identifier']:matches(${names.map((n) => `[callee.name='${n}']`).join(", ")})`, message: `A timer call is a sleep. ${WAIT_HINT}` });
const wallclockSyntax = [
  timerCall(["setTimeout", "setInterval", "setImmediate"]),
  /* An alias gets past the call rule above: `globalThis.setTimeout(...)` (also window, self, global; dotted, quoted or in a template), an import from node:timers, or the bare name used as a value (`const wait = setTimeout`, passed on, assigned). `typeof setTimeout` only asks whether it exists. */
  { selector: `MemberExpression[object.name=/^(globalThis|window|self|global)$/]:matches(${TIMERS.map((n) => `[computed=false][property.name='${n}'], [property.value='${n}'], [property.quasis.0.value.cooked='${n}']`).join(", ")})`, message: `A timer reached through a global object is a sleep. ${WAIT_HINT}` },
  { selector: `:matches(VariableDeclarator[init.name=/^(globalThis|window|self|global)$/] > ObjectPattern.id, AssignmentExpression[right.name=/^(globalThis|window|self|global)$/] > ObjectPattern.left) > Property:matches(${TIMERS.map((n) => `[key.name='${n}'], [key.value='${n}']`).join(", ")})`, message: `A timer taken out of a global object (renamed or not) is a sleep. ${WAIT_HINT}` },
  { selector: `:matches(ImportDeclaration[source.value=${TIMER_MODULES}], ImportExpression[source.value=${TIMER_MODULES}], CallExpression[callee.name='require'][arguments.0.value=${TIMER_MODULES}])`, message: `node:timers (and timers/promises) hold the sleeps. ${WAIT_HINT}` },
  { selector: `Identifier:matches(${TIMERS.map((n) => `[name='${n}']`).join(", ")}):not(CallExpression > .callee):not(MemberExpression > .property):not(Property > .key):not(ImportSpecifier *):not(ExportSpecifier *):not(UnaryExpression[operator='typeof'] > .argument)`, message: `A timer function used as a value is an alias for a sleep. ${WAIT_HINT}` },
  { selector: "CallExpression:matches([callee.object.name='vi'][callee.property.name='waitFor'], [callee.object.name='vi'][callee.property.name='waitUntil'])", message: "vi.waitFor/vi.waitUntil end after their own 1 s default; wait with until() from scripts/test-wait.mjs, which has no limit of its own (#2039)" },
  { selector: `:matches(IfStatement, WhileStatement, DoWhileStatement, ForStatement) > .test:matches(${CLOCK}, :has(${CLOCK}))`, message: `A clock read in a loop or if test is a timed wait. ${WAIT_HINT}` },
  { selector: `CallExpression[callee.name='expect'] ${CLOCK}`, message: `A clock read inside expect() asserts on real time. ${WAIT_HINT}` },
  { selector: `BinaryExpression[operator='-']:matches(${clockReads("left.").join(", ")}):not([right.type='Literal']):not([right.name=/^[A-Z][A-Z0-9_]*$/])`, message: `A clock read minus a variable measures real time; subtract an UPPER_CASE constant or a number to look back. ${WAIT_HINT}` },
];

/* ESLint core cannot require the reason after `--`, so this small rule does
   (#2039): a single-line disable must say why. */
const wallclockPlugin = {
  rules: {
    "disable-needs-reason": {
      meta: { type: "problem", schema: [], messages: { missing: "An eslint-disable-next-line/-line comment needs a reason: `// eslint-disable-next-line <rule> -- <why>` (#2039)." } },
      create(context) {
        return {
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              if (comment.type !== "Line" && comment.type !== "Block") continue;
              if (!/^\s*eslint-disable(-next-line|-line)?(\s|$)/u.test(comment.value)) continue;
              if (!/\s--\s+\S/u.test(comment.value)) context.report({ loc: comment.loc, messageId: "missing" });
            }
          },
        };
      },
    },
  },
};
const wallclockScope = [
  "scripts/**/*.test.mjs", "scripts/test-support/**/*.{js,mjs,ts}", "scripts/*-test-support.mjs", "scripts/*test-harness.mjs",
  "scripts/process-budget.mjs", "scripts/test-wait.mjs",
  // #2039 chunk 5 review: the test-support modules the name patterns above miss (check-shell-sleep scans the same).
  "scripts/repair-priv-shims.mjs", "scripts/repair-owner-fixtures.mjs", "scripts/engine-docker-shim.mjs", "scripts/pty-deadline.mjs",
  "scripts/**/*.fixture.mjs",
  "src/**/*.test.ts", "tests/**/*.{js,mjs,cjs,ts,mts}", "web/tests/**/*.{js,mjs,cjs,ts,mts}",
];
const wallclockShared = ["scripts/process-budget.mjs", "scripts/test-wait.mjs", "tests/e2e/support/until.ts"];

/* The fixture files that load engine modules, and the import rule for the rest of web/src (ADR-0035). */
const engineFixtureFiles = ["document-content-fixture", "fixture-routes", "fixture-scenes", "preview-response"].map((name) => `web/src/lib/server/${name}.js`);
const overTheApi = "web/ reaches the engine over its API, never by import (ADR-0035): call the route with `fetch`, and take a type from orbit/lib/contract.";
const engineImports = (regex) => ["error", {
  patterns: [
    { regex, message: overTheApi },
    { regex: "^orbit/lib/contract$", allowTypeImports: true, message: overTheApi },
  ],
}];
/* A fixture file may load the engine, so only its types are held. (\\u002f is a slash: a selector cannot hold one.) */
const engineTypes = ["ImportDeclaration[importKind='type']", "ImportDeclaration:has(ImportSpecifier[importKind='type'])", "ExportNamedDeclaration[exportKind='type']", "ExportAllDeclaration[exportKind='type']"]
  .map((node) => ({ selector: `${node}[source.value=/^orbit(?!\\u002flib\\u002fcontract$)(\\u002f|$)/]`, message: overTheApi }));

export default defineConfig([
  /* Was `eslint-config-next`'s two configs until the cut (#735). Next brought
     the TypeScript rules along with its React ones, so dropping it wholesale
     would have quietly ended TypeScript linting; `typescript-eslint` is the
     same ruleset without the framework. The React-specific rules go, because
     there is no React left to lint. */
  ...tseslint.configs.recommended,
  /* `eslint-config-next` honoured the `_name` convention for deliberately
     unused bindings; `typescript-eslint`'s bare recommended set does not, so
     restoring it here keeps the same code passing rather than loosening the
     rule (#735). */
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", {
        argsIgnorePattern: "^_",
        caughtErrorsIgnorePattern: "^_",
        destructuredArrayIgnorePattern: "^_",
        varsIgnorePattern: "^_",
        ignoreRestSiblings: true,
      }],
    },
  },
  ...svelteRecommended,
  /* ADR-0034 decision 5 (#1325): the seam between the engine and the front
     end is enforced, not promised. Everything under web/src talks to the
     engine only over the JSON API (ADR-0035), so it may not import `orbit/*`.
     Two exceptions, by file name: the hook imports the mount and nothing
     else, and the fixture files load engine modules under ORBIT_FIXTURES.
     Types cross from one file, `orbit/lib/contract`, everywhere.
     tests/unit/shell-boundary-1326.test.mjs holds the same for the imports on
     demand and the JSDoc types that this rule cannot see. */
  {
    files: ["web/src/**/*.{js,ts,svelte}"],
    ignores: ["web/src/hooks.server.js", ...engineFixtureFiles],
    rules: { "@typescript-eslint/no-restricted-imports": engineImports("^orbit(?!/lib/contract$)(/|$)") },
  },
  {
    files: ["web/src/hooks.server.js"],
    rules: { "@typescript-eslint/no-restricted-imports": engineImports("^orbit(?!/(server/http/mount|lib/contract)$)(/|$)") },
  },
  {
    files: engineFixtureFiles,
    rules: { "no-restricted-syntax": ["error", ...engineTypes] },
  },
  /* #1964 step 2: the rig waits on events, never on time. Its specs may not
     sleep or set their own limits: the rig config holds one 15 s / 60 s
     guard. A limit a spec still states comes from a named constant (e.g.
     RIG_EXPECT_MS in web/tests/rig/a11y-support.js), so the number lives in
     one place. A spec that must state one says why in an inline
     disable. See web/tests/rig/README.md. */
  {
    files: ["web/tests/rig/**/*.{js,mjs,ts}"],
    rules: {
      "no-restricted-properties": ["error", ...rigRestrictedProperties],
      "no-restricted-syntax": ["error", ...rigRestrictedSyntax],
    },
  },
  /* #2039: the wall-clock guard (see wallclockProperties above). Not looked at:
     per-test timeouts, vi.setConfig, test.setTimeout. */
  {
    files: wallclockScope,
    ignores: ["tests/benchmarks/**", "web/tests/rig/**", ...wallclockShared],
    rules: {
      "no-restricted-properties": ["error", ...wallclockProperties],
      "no-restricted-syntax": ["error", ...wallclockSyntax],
    },
  },
  /* The rig keeps its #1964 entries (a later block's options replace an
     earlier one's), and clock-support.js, the rig's own clock, is exempt from
     the new ones. */
  {
    files: ["web/tests/rig/**/*.{js,mjs,ts}"],
    ignores: ["web/tests/rig/clock-support.js"],
    rules: {
      "no-restricted-properties": ["error", ...rigRestrictedProperties, ...wallclockProperties],
      "no-restricted-syntax": ["error", ...rigRestrictedSyntax, ...wallclockSyntax.filter((rule) => rule !== wallclockSyntax[0]), timerCall(["setInterval", "setImmediate"])],
    },
  },
  {
    files: wallclockScope,
    ignores: ["tests/benchmarks/**"],
    plugins: { wallclock: wallclockPlugin },
    rules: { "wallclock/disable-needs-reason": "error" },
  },
  globalIgnores([
  // Sibling worktrees: a second checkout of this codebase, plus its build
  // output. Linting it reports another branch's errors as this one's (#769)
  ".claude/worktrees/**",
  // opengrep's rule fixtures (#1592): deliberately unsafe snippets that each
  // rule must flag, not code anything runs or imports.
  ".opengrep/**",
  // web/ build artefacts: gitignored output, not source (#419)
  "web/build/**", "web/.svelte-kit/**", "web/.preview/**", "web/test-results/**", "coverage/**", "drizzle/**", "dist/**",
  // Scratch prototypes (#995). docs/extraction-method.md and the extraction
  // handoffs send agents here to prototype, and tmp/ is gitignored, so the files are both
  // expected to exist and expected to rot — they import modules that have
  // since been refactored. Checking them meant that following the
  // instructions broke the fast suite for the next session, which then read
  // a failure naming a scratch file and had to work out that nothing was
  // actually wrong. Nothing in tmp/ is built, shipped or imported by
  // anything that is.
  "tmp/**",
  // Design rounds (#1177): the render helpers beside each round's artwork
  // are one-off scripts that made the PNGs and panes the owner reviewed.
  // They are records of how the pictures were made, not shipped or imported
  // code, and they use require() like any throwaway Node script. Round 4 on
  // adds src/*.js and capture.mjs of the same kind.
  "design/**/*.{cjs,mjs,js}",
  // The shared door's folder (#1371): orbit-site's code, copied in unchanged
  // and held to its recorded tree hash (scripts/ci/check-door-unchanged.sh),
  // so a lint fix cannot be made here; the site's own lint holds it. Its
  // interface is what Orbit's code sees, through web/types/door/, which is
  // linted.
  "web/src/lib/door/**"]),
]);
