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
     end is enforced, not promised. Browser code under web/src talks to the
     engine only over the JSON API, so it may not import `orbit/*`; the
     server side of the front end (the API routes, lib/server, *.server
     modules and hooks.server) is where the engine is called. Types may
     still cross, since they leave nothing behind at run time. */
  {
    files: ["web/src/**/*.{js,ts,svelte}"],
    ignores: [
      "web/src/routes/api/**",
      "web/src/lib/server/**",
      "web/src/**/*.server.{js,ts}",
      "web/src/hooks.server.{js,ts}",
    ],
    rules: {
      "@typescript-eslint/no-restricted-imports": ["error", {
        patterns: [{
          group: ["orbit", "orbit/*"],
          allowTypeImports: true,
          message: "Browser code reaches the engine over the API, never by import (ADR-0034); move the call to a server route.",
        }],
      }],
    },
  },
  /* #1964 step 2: the rig waits on events, never on time. Its specs may not
     sleep or set their own limits: the rig config holds one 15 s / 60 s
     guard. A limit a spec still states comes from a named constant (e.g.
     RIG_EXPECT_MS in web/tests/rig/a11y-support.js), so the number lives in
     one place. Today's offenders are counted in eslint-suppressions.json
     (ESLint's bulk suppressions); a count may only fall. See
     web/tests/rig/README.md. */
  {
    files: ["web/tests/rig/**/*.{js,mjs,ts}"],
    rules: {
      "no-restricted-properties": ["error",
        { object: "page", property: "waitForTimeout", message: "The rig waits on an event, never on time (#1964): wait for what the page shows." },
        { object: "test", property: "setTimeout", message: "The rig config sets the test limit (#1964); a spec that needs more names a constant and says why." },
        { object: "testInfo", property: "setTimeout", message: "The rig config sets the test limit (#1964); a spec that needs more names a constant and says why." },
      ],
      "no-restricted-syntax": ["error",
        { selector: "CallExpression[callee.type='Identifier'][callee.name='setTimeout']", message: "The rig waits on an event, never on time (#1964): no sleeps." },
        // A number, however it is written: a literal, or a sum, sign or
        // template with no name in it. `RIG_TEST_MS * 2` names its constant.
        { selector: "Property:matches([key.name='timeout'], [key.value='timeout'])[value.type='Literal']", message: "A rig limit comes from a named constant (e.g. RIG_EXPECT_MS in a11y-support.js), not a number (#1964)." },
        { selector: "Property:matches([key.name='timeout'], [key.value='timeout']) > :matches(UnaryExpression, BinaryExpression, TemplateLiteral):not(:has(Identifier))", message: "A rig limit comes from a named constant (e.g. RIG_EXPECT_MS in a11y-support.js), not a number (#1964)." },
      ],
    },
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
