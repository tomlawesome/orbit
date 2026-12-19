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

There is no suppressions file and no count: the rules are absolute (#2039).
A line that truly needs a timer or a limit says why, on the line above:
`// eslint-disable-next-line no-restricted-properties -- <reason>`.

To wait: a Playwright `expect(...)` or locator wait, or `waitFor`/`playWhile`
in `clock-support.js` for a paused clock; never a sleep. See "Waiting in
tests" in `docs/testing.md`.
