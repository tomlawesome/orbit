import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/*
 * The stack suite's own list of tests (#2165, #2166): `playwright test --list`
 * with tests/e2e/playwright.config.ts, which names every test each project
 * would run without starting a browser or the stack. It is the real producer;
 * the tests that use it never compare against a copy of the expected text.
 */
// Playwright loads every spec file to list it, so what they import from outside tests/e2e/ is an input too.
// chunk-inputs: tests/e2e/ tests/support/ src/lib/household-date.ts
const root = fileURLToPath(new URL("../../", import.meta.url));
const playwright = fileURLToPath(new URL("../../node_modules/.bin/playwright", import.meta.url));
const run = promisify(execFile);

// Nothing from the caller's environment may change what is listed.
const CLEAN = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(CI|CI_NODE_INDEX|CI_NODE_TOTAL|TEST_OIDC_PORT|ORBIT_ACCEPTANCE_OIDC|ORBIT_E2E_[A-Z_]+|PLAYWRIGHT_[A-Z_]+)$/u.test(key),
  ),
);

/**
 * Lists the tests the config would run under `env`. Returns `{ tests, error }`;
 * a test is `{ project, file, title, text }` in the order Playwright lists them
 * (project order first). `files` are positional file filters, as
 * scripts/test-frontend.sh gives the WebKit sliver.
 *
 * `text` has no line number: listings made at the same time share Playwright's
 * compile cache, and one can print the compiled file's lines. Playwright refuses
 * two tests of one title in a file, so the name is enough.
 */
export async function listStackSuite(env = {}, files = []) {
  try {
    const { stdout } = await run(playwright, ["test", "--config", "tests/e2e/playwright.config.ts", "--list", "--reporter=list", ...files], {
      cwd: root,
      env: { ...CLEAN, ...env },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 240_000,
    });
    const tests = stdout
      .split("\n")
      .map((line) => /^\s+\[([^\]]+)\] › (\S+?):\d+:\d+ › (.*)$/u.exec(line))
      .filter(Boolean)
      .map((match) => ({ project: match[1], file: match[2], title: match[3], text: `[${match[1]}] › ${match[2]} › ${match[3]}` }));
    return { tests, total: /^Total: (\d+) tests?/mu.exec(stdout)?.[1] };
  } catch (error) {
    return { tests: [], error: `${error.message}\n${error.stderr ?? ""}` };
  }
}

/** Runs the async `jobs` at most `width` at a time, keeping their order. */
export async function inBatches(jobs, width = 3) {
  const results = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const index = next++;
      results[index] = await jobs[index]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, jobs.length) }, worker));
  return results;
}

/** Throws when a listing failed, so a test fails on the listing and not on an empty list. */
export function listed(listing, name) {
  if (listing.error) throw new Error(`${name}: playwright --list failed: ${listing.error}`);
  if (listing.tests.length === 0) throw new Error(`${name}: playwright --list listed no tests`);
  return listing.tests;
}
