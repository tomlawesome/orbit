import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

/*
 * #2168: pocket_measure is two CI chunks (`parallel: 2`), and the chunks must be
 * the single job's tests, split evenly: none lost, none run twice, for the main
 * run and for the quarantine run (points 2 and 3).
 *
 * Real data, as web-screens-chunks.test.mjs: `playwright test --list` with the
 * variables GitLab sets for a chunk (CI_NODE_INDEX, CI_NODE_TOTAL) lists the
 * tests that chunk would run, with no browser and no web server. Every listing is
 * made once, one after another, while the file is collected.
 *
 * The main run and the quarantine run list through the same flags the package
 * scripts use (`--grep-invert @quarantine`, `--grep @quarantine`).
 */
const web = fileURLToPath(new URL("../web/", import.meta.url));
const playwright = fileURLToPath(new URL("../web/node_modules/.bin/playwright", import.meta.url));
const run = promisify(execFile);

// Nothing from the caller's environment may change what is listed.
const CLEAN = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^(CI|CI_NODE_INDEX|CI_NODE_TOTAL|POCKET_SCREEN|POCKET_SHOTS|TOUR_CLASH)$/u.test(key)),
);

async function list(grep, env = {}) {
  try {
    const { stdout } = await run(playwright, ["test", "--project=pocket-measure", "--list", "--reporter=list", "--pass-with-no-tests", ...grep], {
      cwd: web,
      env: { ...CLEAN, ...env },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 180_000,
    });
    const tests = stdout
      .split("\n")
      .filter((line) => /^\s+\[pocket-measure\] › /u.test(line))
      // Without the line number: a listing made beside another can print the compiled
      // file's lines, and Playwright refuses two tests of one title in a file.
      .map((line) => line.replace(/^\s+\[pocket-measure\] › /u, "").replace(/^([^:›]+):\d+:\d+ › /u, "$1 › ").trim());
    const total = /^Total: (\d+) tests? in (\d+) files?/mu.exec(stdout);
    return { tests, total: total ? Number(total[1]) : undefined };
  } catch (error) {
    return { error: `${error.message}\n${error.stderr ?? ""}` };
  }
}

const MAIN = ["--grep-invert", "@quarantine"];
const QUARANTINE = ["--grep", "@quarantine"];
const chunkEnv = (index) => ({ CI: "true", CI_NODE_TOTAL: "2", CI_NODE_INDEX: String(index) });
// One after another, not at once: Playwright keeps its compiled-spec cache in one shared
// folder (PWTEST_CACHE_DIR, else the temp directory), and listings started together on a cold
// cache read each other's half-written entries and sometimes return a wrong list (seen as a
// union that differed from the whole, #2168). Real chunks are separate jobs, each with its own
// temp directory, so CI does not meet this.
const mainWhole = await list(MAIN);
const main1 = await list(MAIN, chunkEnv(1));
const main2 = await list(MAIN, chunkEnv(2));
const quarantineWhole = await list(QUARANTINE);
const quarantine1 = await list(QUARANTINE, chunkEnv(1));
const quarantine2 = await list(QUARANTINE, chunkEnv(2));
const everything = await list([]);

const ok = (listing, name) => {
  expect(listing.error, `${name}: playwright --list failed`).toBeUndefined();
  expect(listing.tests, `${name}: lists tests`).toBeDefined();
  expect(listing.total, `${name}: Playwright's own total`).toBe(listing.tests.length);
  return listing;
};

describe("the two pocket_measure chunks, main run (#2168 points 2 and 3, 14)", () => {
  it("the single job's list is the 528 tests the job ran (point 14: by hand it still runs all of them)", () => {
    ok(mainWhole, "unsharded main run");
    expect(mainWhole.tests).toHaveLength(528);
    expect(new Set(mainWhole.tests).size, "no title listed twice").toBe(528);
  });

  it("together run exactly the tests the single job ran: none lost, none run twice", () => {
    ok(mainWhole, "unsharded main run");
    ok(main1, "main run, chunk 1/2");
    ok(main2, "main run, chunk 2/2");
    expect(main1.tests.length, "chunk 1 has tests").toBeGreaterThan(0);
    expect(main2.tests.length, "chunk 2 has tests").toBeGreaterThan(0);
    expect([...main1.tests, ...main2.tests].sort()).toEqual([...mainWhole.tests].sort());
  });

  it("share no test between the two chunks", () => {
    ok(main1, "main run, chunk 1/2");
    ok(main2, "main run, chunk 2/2");
    expect(main1.tests.length + main2.tests.length, "the chunks list something").toBeGreaterThan(0);
    const other = new Set(main2.tests);
    expect(main1.tests.filter((test) => other.has(test))).toEqual([]);
  });

  it("are balanced: each chunk holds half of them, give or take one", () => {
    ok(mainWhole, "unsharded main run");
    ok(main1, "main run, chunk 1/2");
    ok(main2, "main run, chunk 2/2");
    expect(Math.abs(main1.tests.length - main2.tests.length)).toBeLessThanOrEqual(1);
    expect(main1.tests.length + main2.tests.length).toBe(mainWhole.tests.length);
  });
});

describe("the two pocket_measure chunks, quarantine run (#2168 point 2)", () => {
  it("together run exactly the tests the single quarantine run ran: none lost, none run twice", () => {
    ok(quarantineWhole, "unsharded quarantine run");
    ok(quarantine1, "quarantine run, chunk 1/2");
    ok(quarantine2, "quarantine run, chunk 2/2");
    expect([...quarantine1.tests, ...quarantine2.tests].sort()).toEqual([...quarantineWhole.tests].sort());
    const other = new Set(quarantine2.tests);
    expect(quarantine1.tests.filter((test) => other.has(test))).toEqual([]);
  });

  // The quarantine list is empty today, so the test above proves little by itself. This
  // one ties the two runs to the whole project: nothing is in neither run, and
  // nothing is in both, so a test tagged @quarantine later is split the same way.
  it("main run and quarantine run together are the whole project, each test in exactly one of them", () => {
    ok(everything, "the whole project");
    ok(mainWhole, "unsharded main run");
    ok(quarantineWhole, "unsharded quarantine run");
    expect(everything.tests.length, "the project lists tests").toBeGreaterThan(0);
    expect([...mainWhole.tests, ...quarantineWhole.tests].sort()).toEqual([...everything.tests].sort());
  });
});
