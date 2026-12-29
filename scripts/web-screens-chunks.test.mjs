import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

/*
 * #2163: screens_chromium is three CI chunks (`parallel: 3`), each one test at a
 * time, and the chunks must be the single job's tests, split evenly.
 *
 * These tests use real data, not the text of the config: `playwright test
 * --project=fidelity --list` with the variables GitLab sets for a chunk
 * (CI_NODE_INDEX, CI_NODE_TOTAL) lists the tests that chunk would run, without
 * starting a browser or the web server.
 *
 * Listing takes about ten seconds, so every listing is made once, all at the
 * same time, while this file is collected; each test then reads the result and
 * takes no time of its own. No time limit is raised.
 */
const web = fileURLToPath(new URL("../web/", import.meta.url));
const playwright = fileURLToPath(new URL("../web/node_modules/.bin/playwright", import.meta.url));
const run = promisify(execFile);

// Nothing from the caller's environment may change what is listed.
const CLEAN = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^(CI|CI_NODE_INDEX|CI_NODE_TOTAL|POCKET_SHOTS|TOUR_CLASH|FIDELITY_REUSE)$/u.test(key)),
);

async function list(env = {}) {
  try {
    const { stdout } = await run(playwright, ["test", "--project=fidelity", "--list", "--reporter=list"], {
      cwd: web,
      env: { ...CLEAN, ...env },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 180_000,
    });
    const tests = stdout
      .split("\n")
      .filter((line) => /^\s+\[fidelity\] › /u.test(line))
      // No line numbers: listings made at the same time share Playwright's compile
      // cache, and one can print the compiled file's lines. Playwright refuses two
      // tests of one title in a file, so file and title name each test exactly.
      .map((line) => line.replace(/^\s+\[fidelity\] › /u, "").replace(/^(\S+?):\d+:\d+ › /u, "$1 › ").trim());
    const total = /^Total: (\d+) tests? in (\d+) files?/mu.exec(stdout);
    return { tests, files: new Set(tests.map((test) => test.split(" › ")[0])), total: total ? Number(total[1]) : undefined };
  } catch (error) {
    return { error: `${error.message}\n${error.stderr ?? ""}` };
  }
}

const chunkEnv = (index) => ({ CI: "true", CI_NODE_TOTAL: "3", CI_NODE_INDEX: String(index) });
const [whole, chunk1, chunk2, chunk3, withShots, withClash] = await Promise.all([
  list(),
  list(chunkEnv(1)),
  list(chunkEnv(2)),
  list(chunkEnv(3)),
  list({ POCKET_SHOTS: "1" }),
  list({ TOUR_CLASH: "1" }),
]);
const chunks = [chunk1, chunk2, chunk3];
const REVIEW = "pocket-review-shots.spec.js";
const CLASH = "tour-pocket-clash.spec.js";

const ok = (listing, name) => {
  expect(listing.error, `${name}: playwright --list failed`).toBeUndefined();
  expect(listing.tests, `${name}: lists tests`).toBeDefined();
  return listing;
};

describe("the fidelity project's list of tests (#2163 point 4)", () => {
  it("leaves out the two opt-in files by default", () => {
    ok(whole, "unsharded");
    expect(whole.files.has(REVIEW), `${REVIEW} is listed`).toBe(false);
    expect(whole.files.has(CLASH), `${CLASH} is listed`).toBe(false);
    expect(whole.tests.length, "the screens that always run").toBeGreaterThan(100);
    expect(whole.tests.length, "the 771 always-skipped tests are gone").toBeLessThan(300);
    expect(whole.total, "Playwright's own total").toBe(whole.tests.length);
  });

  it("lists pocket-review-shots.spec.js when POCKET_SHOTS is set, and not the other file", () => {
    ok(withShots, "POCKET_SHOTS=1");
    expect(withShots.files.has(REVIEW)).toBe(true);
    expect(withShots.files.has(CLASH)).toBe(false);
  });

  it("lists tour-pocket-clash.spec.js when TOUR_CLASH is set, and not the other file", () => {
    ok(withClash, "TOUR_CLASH=1");
    expect(withClash.files.has(CLASH)).toBe(true);
    expect(withClash.files.has(REVIEW)).toBe(false);
  });

  it("changes nothing else when a switch is set: the same tests plus the file's own", () => {
    ok(whole, "unsharded");
    for (const [listing, file] of [[withShots, REVIEW], [withClash, CLASH]]) {
      ok(listing, file);
      expect(listing.tests.filter((test) => !test.startsWith(`${file} › `))).toEqual(whole.tests);
    }
  });
});

describe("the three screens_chromium chunks (#2163 points 3 and 4)", () => {
  it("run exactly the tests the single job ran: none lost, none run twice", () => {
    ok(whole, "unsharded");
    chunks.forEach((chunk, i) => ok(chunk, `chunk ${i + 1}/3`));
    const together = chunks.flatMap((chunk) => chunk.tests);
    expect([...together].sort()).toEqual([...whole.tests].sort());
  });

  it("share no test between two chunks", () => {
    chunks.forEach((chunk, i) => ok(chunk, `chunk ${i + 1}/3`));
    for (const [a, b] of [[0, 1], [0, 2], [1, 2]]) {
      const other = new Set(chunks[b].tests);
      expect(chunks[a].tests.filter((test) => other.has(test)), `chunks ${a + 1} and ${b + 1}`).toEqual([]);
    }
  });

  it("never divide a test file between two chunks (fullyParallel stays off)", () => {
    chunks.forEach((chunk, i) => ok(chunk, `chunk ${i + 1}/3`));
    for (const [a, b] of [[0, 1], [0, 2], [1, 2]]) {
      const shared = [...chunks[a].files].filter((file) => chunks[b].files.has(file));
      expect(shared, `files in both chunk ${a + 1} and chunk ${b + 1}`).toEqual([]);
    }
  });

  it("are balanced: every chunk has tests and none holds more than two fifths of them", () => {
    ok(whole, "unsharded");
    chunks.forEach((chunk, i) => ok(chunk, `chunk ${i + 1}/3`));
    // An even split is a third. Whole files stay together, so a little over is fine; half would be a two-way split.
    chunks.forEach((chunk, i) => {
      expect(chunk.tests.length, `chunk ${i + 1}/3 has tests`).toBeGreaterThan(0);
      expect(chunk.tests.length, `chunk ${i + 1}/3 of ${whole.tests.length}`).toBeLessThanOrEqual(whole.tests.length * 0.4);
    });
  });

  it("leave the two opt-in files out too, unless their switch is set", () => {
    for (const chunk of chunks) {
      ok(chunk, "a chunk");
      expect(chunk.files.has(REVIEW)).toBe(false);
      expect(chunk.files.has(CLASH)).toBe(false);
    }
  });
});
