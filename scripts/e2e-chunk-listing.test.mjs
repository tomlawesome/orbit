import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { inBatches, listStackSuite, listed } from "./test-support/e2e-list.mjs";

/*
 * #2166 points 6, 7, 8, 9 and 11, proved by listing: `playwright test --list`
 * with tests/e2e/playwright.config.ts and the variables `smoke` sets, once for no
 * chunk and once for every chunk of n = 1, 2, 3 and 4, for ORBIT_E2E_QUARANTINE
 * `exclude` (the gate) and `only` (the quarantine run after it). No browser and
 * no stack starts; each listing is the real producer's answer.
 *
 * All the listings are made once, a few at a time (the host is busy), while this
 * file is collected; each test then reads them and takes no time of its own.
 */
const SMOKE = { ORBIT_E2E_ENGINES: "chromium", ORBIT_ACCEPTANCE_OIDC: "true" };
const MODES = ["exclude", "only"];
const COUNTS = [1, 2, 3, 4];
const BOOT = "bootstrap-protection.spec.ts";
const MAINT = "maintenance.spec.ts";
const DEVICES = ["desktop-chromium", "mobile-chromium"];

const wanted = [];
for (const mode of MODES) {
  wanted.push({ mode, n: 0, i: 0 });
  for (const n of COUNTS) for (let i = 1; i <= n; i += 1) wanted.push({ mode, n, i });
}
const results = await inBatches(
  wanted.map(({ mode, n, i }) => () => listStackSuite({ ...SMOKE, ORBIT_E2E_QUARANTINE: mode, ...(n ? { ORBIT_E2E_CHUNK: `${i}/${n}` } : {}) })),
  4,
);
const listing = new Map(wanted.map((key, index) => [`${key.mode}:${key.n}:${key.i}`, results[index]]));
const get = (mode, n, i) => listed(listing.get(`${mode}:${n}:${i}`), `${mode} chunk ${i}/${n}`);
const whole = (mode) => listed(listing.get(`${mode}:0:0`), `${mode}, no chunk`);
const chunksOf = (mode, n) => Array.from({ length: n }, (_, index) => get(mode, n, index + 1));
const ids = (tests) => tests.map((test) => test.text);
const files = (tests, projects = DEVICES) => new Set(tests.filter((test) => projects.includes(test.project)).map((test) => test.file));

describe("the listing with no chunk set is the suite the single job ran", () => {
  it("is the real suite: setup, the unclaimed checks, both device projects, the maintenance chain", () => {
    const tests = whole("exclude");
    expect(tests.length, "tests listed").toBeGreaterThan(100);
    expect(new Set(tests.map((test) => test.project))).toEqual(new Set(["unclaimed", "setup", ...DEVICES, "maintenance-desktop", "maintenance-mobile"]));
    expect(tests.filter((test) => test.project === "setup")).toHaveLength(1);
  });
});

describe("every chunk's tests together are the single job's, each once, setup excepted (#2166 point 9)", () => {
  for (const mode of MODES) {
    for (const n of COUNTS) {
      it(`${mode}, n = ${n}`, () => {
        const baseline = whole(mode);
        const chunks = chunksOf(mode, n);
        const together = chunks.flat().filter((test) => test.project !== "setup");
        const expected = baseline.filter((test) => test.project !== "setup");
        // Each test once: the same multiset, no duplicate across or within chunks.
        expect(ids(together).sort()).toEqual(ids(expected).sort());
        expect(new Set(ids(together)).size, "no test listed twice").toBe(together.length);
        // The one setup test is in every chunk: each chunk claims its own stack.
        const setup = baseline.filter((test) => test.project === "setup");
        expect(setup).toHaveLength(1);
        for (const [index, chunk] of chunks.entries()) {
          expect(ids(chunk.filter((test) => test.project === "setup")), `chunk ${index + 1}/${n}`).toEqual(ids(setup));
        }
      });
    }
  }

  it("n = 1 lists exactly the single job's tests, in its order (point 1)", () => {
    for (const mode of MODES) expect(ids(get(mode, 1, 1))).toEqual(ids(whole(mode)));
  });

  it("is not trivial: the gate has tests to divide, and the setup test is what the quarantine run lists", () => {
    expect(whole("exclude").filter((test) => test.project !== "setup").length).toBeGreaterThan(100);
    expect(whole("only").filter((test) => test.project === "setup")).toHaveLength(1);
  });
});

describe("a spec file is never divided between chunks (#2166 point 6)", () => {
  for (const n of [2, 3, 4]) {
    it(`n = ${n}: no device spec file in two chunks, and both device projects run a file in the same chunk`, () => {
      const chunks = chunksOf("exclude", n);
      const seen = new Map();
      for (const [index, chunk] of chunks.entries()) {
        const desktop = files(chunk, ["desktop-chromium"]);
        const mobile = files(chunk, ["mobile-chromium"]);
        expect([...desktop].sort(), `chunk ${index + 1}/${n}: desktop and mobile run the same files`).toEqual([...mobile].sort());
        expect(desktop.size, `chunk ${index + 1}/${n} has files`).toBeGreaterThan(0);
        for (const file of desktop) {
          expect(seen.has(file), `${file} is in chunk ${seen.get(file)} and chunk ${index + 1} of ${n}`).toBe(false);
          seen.set(file, index + 1);
        }
      }
      expect([...seen.keys()].sort(), "every device spec file is somewhere").toEqual([...files(whole("exclude"))].sort());
    });

    it(`n = ${n}: every file's tests are all in one chunk`, () => {
      const chunks = chunksOf("exclude", n);
      for (const test of whole("exclude").filter((candidate) => DEVICES.includes(candidate.project))) {
        const holding = chunks.filter((chunk) => ids(chunk).includes(test.text));
        expect(holding, test.text).toHaveLength(1);
      }
    });
  }
});

describe("the unclaimed checks and the maintenance projects are in chunk 1 only (#2166 points 7 and 8)", () => {
  for (const n of [2, 3, 4]) {
    it(`n = ${n}, the gate: chunk 1 has all of them and the others none; setup in chunk 1 comes after unclaimed`, () => {
      const baseline = whole("exclude");
      const owned = baseline.filter((test) => test.file === BOOT || test.file === MAINT);
      expect(owned.some((test) => test.file === BOOT), "bootstrap-protection is in the suite").toBe(true);
      expect(owned.some((test) => test.file === MAINT), "maintenance is in the suite").toBe(true);
      const chunks = chunksOf("exclude", n);
      expect(ids(chunks[0].filter((test) => test.file === BOOT || test.file === MAINT))).toEqual(ids(owned));
      for (const [index, chunk] of chunks.slice(1).entries()) {
        expect(chunk.filter((test) => test.file === BOOT || test.file === MAINT), `chunk ${index + 2}/${n}`).toEqual([]);
        expect(chunk.some((test) => test.project === "unclaimed"), `chunk ${index + 2}/${n} has no unclaimed project`).toBe(false);
        expect(chunk.some((test) => /^maintenance-/u.test(test.project)), `chunk ${index + 2}/${n} has no maintenance project`).toBe(false);
      }
      const order = [...new Set(chunks[0].map((test) => test.project))];
      expect(order.indexOf("unclaimed")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("setup")).toBeGreaterThan(order.indexOf("unclaimed"));
      expect(order.indexOf("maintenance-desktop")).toBeGreaterThan(order.indexOf("desktop-chromium"));
      for (const [index, chunk] of chunks.slice(1).entries()) expect(chunk[0].project, `chunk ${index + 2}/${n} starts with its own claim`).toBe("setup");
    });
  }
});

describe("the chunks are the partition of the committed weights (#2166 points 4 and 5)", () => {
  const dir = fileURLToPath(new URL("../tests/e2e/", import.meta.url));
  for (const n of [2, 3, 4]) {
    it(`n = ${n}: the files each chunk lists are partitionSpecFiles' chunk`, async () => {
      const { partitionSpecFiles } = await import("../tests/e2e/support/chunk-partition.ts");
      const weights = JSON.parse(readFileSync(`${dir}chunk-weights.json`, "utf8"));
      const specs = readdirSync(dir).filter((name) => name.endsWith(".spec.ts") && ![BOOT, MAINT].includes(name));
      const expected = partitionSpecFiles(specs, weights, n);
      const chunks = chunksOf("exclude", n);
      chunks.forEach((chunk, index) => {
        expect([...files(chunk)].sort(), `chunk ${index + 1}/${n}`).toEqual([...expected[index]].sort());
      });
    });
  }
});

describe("the quarantine run after the gate is the same chunk as the gate (#2166 point 11)", () => {
  it("lists, for each chunk of n = 2 and 3, only files of that chunk and its own claim", () => {
    for (const n of [2, 3]) {
      const gate = chunksOf("exclude", n);
      const quarantine = chunksOf("only", n);
      quarantine.forEach((chunk, index) => {
        const gateFiles = new Set([...files(gate[index]), BOOT, MAINT]);
        for (const test of chunk.filter((candidate) => candidate.project !== "setup")) {
          expect(gateFiles.has(test.file), `${test.text} is not in the gate's chunk ${index + 1}/${n}`).toBe(true);
        }
        expect(chunk.some((test) => test.project === "unclaimed"), "the quarantine run drops unclaimed").toBe(false);
      });
    }
  });
});
