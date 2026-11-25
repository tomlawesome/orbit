The rig: browser specs for the fixture app, run by the rig-* projects in
../../playwright.config.js (ADR-0039, #1614). `pnpm --filter orbit-web rig`.

## Waits: on events, never on time (#1964)

The rig waits for what the page shows. It never sleeps or guesses a limit:
`web/playwright.config.js` holds one guard for every rig project (15 s an
assertion, 60 s a test), and specs with a long product hold use the paused
clock in `clock-support.js`. `eslint.config.mjs` enforces this here with core
rules only:

- `no-restricted-properties`: no `page.waitForTimeout(...)`, no `test.setTimeout(...)`.
- `no-restricted-syntax`: no bare `setTimeout(...)`, and no `timeout:` set to a
  number. A limit a spec must state comes from a named constant, such as
  `RIG_EXPECT_MS` or `RIG_TEST_MS` in `a11y-support.js`.

Today's offenders are counted per file and rule in `eslint-suppressions.json`
at the repo root (ESLint's bulk suppressions). `eslint .` fails if a count
goes up, including a first offender in a file not listed. Never raise a count
or add a file to the list by hand, and never run `--suppress-all`.

When you remove an offender, the count no longer matches and `eslint .` fails
until you prune the list from the repo root, then commit the smaller file:

    npx eslint . --prune-suppressions
