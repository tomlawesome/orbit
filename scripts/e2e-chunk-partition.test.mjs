import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/*
 * #2166 points 4 to 6 and 10: the pure function that divides the stack suite's
 * spec files between the chunks of `smoke`, and the committed weights it reads.
 *
 * The function is `partitionSpecFiles` in tests/e2e/support/chunk-partition.ts
 * (the specification names no file or name; this is the choice the build follows):
 *
 *   partitionSpecFiles(files, weights, n) -> string[][]
 *
 *   files    spec file names (`v19-entry.spec.ts`) that the device projects run;
 *            `bootstrap-protection.spec.ts` and `maintenance.spec.ts` are not among them
 *   weights  { [spec file name]: seconds }, as tests/e2e/chunk-weights.json
 *   n        the number of chunks, a whole number of at least 1
 *   returns  n arrays; element i is chunk i + 1, holding the file names in the
 *            order they were assigned (heaviest first, ties by name)
 *
 * Rule (spec point 4): sort by weight, heaviest first, ties by name; give each
 * file to the chunk whose total is lowest so far, the lowest index on a tie.
 * Chunk 1's total starts at the weight of bootstrap-protection.spec.ts plus
 * maintenance.spec.ts. A file with no entry weighs the median of the entries
 * (for an odd number of entries, the middle one).
 *
 * The expected values below are worked by hand from that rule.
 */
const BOOT = "bootstrap-protection.spec.ts";
const MAINT = "maintenance.spec.ts";
const support = new URL("../tests/e2e/support/chunk-partition.ts", import.meta.url);
const partition = async () => (await import("../tests/e2e/support/chunk-partition.ts")).partitionSpecFiles;

describe("partitionSpecFiles (#2166 point 4)", () => {
  it("is exported from tests/e2e/support/chunk-partition.ts", async () => {
    expect(existsSync(fileURLToPath(support)), "the support file exists").toBe(true);
    expect(typeof (await partition())).toBe("function");
  });

  it("puts heaviest first, each file in the chunk with the lowest total, the lowest index on a tie; chunk 1 starts with bootstrap + maintenance", async () => {
    // Chunk 1 starts at 10 + 20 = 30, chunk 2 at 0. a100 -> 2 (100); b60 -> 1 (90); c50 -> 1 (140);
    // d40 -> 2 (140); e30 -> tie at 140, so chunk 1 (170); f30 -> 2 (170).
    const weights = { [BOOT]: 10, [MAINT]: 20, "a.spec.ts": 100, "b.spec.ts": 60, "c.spec.ts": 50, "d.spec.ts": 40, "e.spec.ts": 30, "f.spec.ts": 30 };
    const files = ["f.spec.ts", "d.spec.ts", "a.spec.ts", "e.spec.ts", "c.spec.ts", "b.spec.ts"];
    expect((await partition())(files, weights, 2)).toEqual([
      ["b.spec.ts", "c.spec.ts", "e.spec.ts"],
      ["a.spec.ts", "d.spec.ts", "f.spec.ts"],
    ]);
  });

  it("breaks equal weights by name, whatever order the files arrive in", async () => {
    // All 10, bootstrap and maintenance 0: sorted by name a, b, c, d; a -> 1, b -> 2, c -> tie at 10 so 1, d -> 2.
    const weights = { [BOOT]: 0, [MAINT]: 0, "a.spec.ts": 10, "b.spec.ts": 10, "c.spec.ts": 10, "d.spec.ts": 10 };
    const forward = ["a.spec.ts", "b.spec.ts", "c.spec.ts", "d.spec.ts"];
    const expected = [["a.spec.ts", "c.spec.ts"], ["b.spec.ts", "d.spec.ts"]];
    expect((await partition())(forward, weights, 2)).toEqual(expected);
    expect((await partition())([...forward].reverse(), weights, 2)).toEqual(expected);
  });

  it("gives one chunk everything for n = 1, heaviest first", async () => {
    const weights = { [BOOT]: 5, [MAINT]: 5, "a.spec.ts": 1, "b.spec.ts": 9, "c.spec.ts": 4 };
    expect((await partition())(["a.spec.ts", "b.spec.ts", "c.spec.ts"], weights, 1)).toEqual([["b.spec.ts", "c.spec.ts", "a.spec.ts"]]);
  });

  it("fills three chunks the same way (n = 3)", async () => {
    // Chunk totals start 30, 0, 0. a90 -> 2 (90); b80 -> 3 (80); c70 -> 1 (100);
    // totals are then 100, 90, 80, so d40 -> 3 (120); e35 -> 2 (125); f20 -> 1 (120).
    const weights = { [BOOT]: 10, [MAINT]: 20, "a.spec.ts": 90, "b.spec.ts": 80, "c.spec.ts": 70, "d.spec.ts": 40, "e.spec.ts": 35, "f.spec.ts": 20 };
    const files = Object.keys(weights).filter((name) => ![BOOT, MAINT].includes(name));
    expect((await partition())(files, weights, 3)).toEqual([
      ["c.spec.ts", "f.spec.ts"],
      ["a.spec.ts", "e.spec.ts"],
      ["b.spec.ts", "d.spec.ts"],
    ]);
  });

  it("weighs a file with no entry at the median of the entries, not at zero (point 5)", async () => {
    // Entries 5, 10, 20, 60, 100: the median is 20. Chunk 1 starts at 30.
    // a100 -> 2 (100); b60 -> 1 (90); new 20 -> 1 (110, since 90 < 100); z5 -> 2 (105).
    // At weight 0 the new file would sort after z and z would join chunk 1 instead.
    const weights = { [BOOT]: 10, [MAINT]: 20, "a.spec.ts": 100, "b.spec.ts": 60, "z.spec.ts": 5 };
    expect((await partition())(["a.spec.ts", "b.spec.ts", "new.spec.ts", "z.spec.ts"], weights, 2)).toEqual([
      ["b.spec.ts", "new.spec.ts"],
      ["a.spec.ts", "z.spec.ts"],
    ]);
  });

  it("weighs a file with no entry at the median, not the mean or the largest (point 5)", async () => {
    // Entries 10, 20, 30, 40, 300: median 30, mean 80. Chunk 1 starts at 30.
    // Sorted: a300, b40, then c30 before new30 (by name). a -> 2; b -> 1 (70); c -> 1 (100); new -> 1 (130).
    const weights = { [BOOT]: 10, [MAINT]: 20, "a.spec.ts": 300, "b.spec.ts": 40, "c.spec.ts": 30 };
    expect((await partition())(["c.spec.ts", "new.spec.ts", "b.spec.ts", "a.spec.ts"], weights, 2)).toEqual([
      ["b.spec.ts", "c.spec.ts", "new.spec.ts"],
      ["a.spec.ts"],
    ]);
  });

  it("does not change its inputs", async () => {
    const weights = { [BOOT]: 10, [MAINT]: 20, "a.spec.ts": 100, "b.spec.ts": 60 };
    const files = ["b.spec.ts", "a.spec.ts"];
    const before = JSON.stringify([files, weights]);
    (await partition())(files, weights, 2);
    expect(JSON.stringify([files, weights])).toBe(before);
  });
});

describe("tests/e2e/chunk-weights.json (#2166 point 5)", () => {
  const dir = fileURLToPath(new URL("../tests/e2e/", import.meta.url));
  const weights = () => JSON.parse(readFileSync(`${dir}chunk-weights.json`, "utf8"));

  it("is a map from spec file names to positive seconds", () => {
    const entries = Object.entries(weights());
    expect(entries.length, "entries").toBeGreaterThan(10);
    for (const [name, seconds] of entries) {
      expect(name, name).toMatch(/\.spec\.ts$/u);
      expect(Number.isFinite(seconds) && seconds > 0, `${name}: ${seconds}`).toBe(true);
    }
  });

  it("names only files that exist (an entry for a file that is gone fails this check)", () => {
    for (const name of Object.keys(weights())) expect(existsSync(`${dir}${name}`), name).toBe(true);
  });

  it("weighs the two files chunk 1 starts with", () => {
    for (const name of [BOOT, MAINT]) expect(weights()[name], name).toBeGreaterThan(0);
  });
});

describe("the committed weights divide the real spec files (#2166 points 4, 6 and 10)", () => {
  const dir = fileURLToPath(new URL("../tests/e2e/", import.meta.url));
  const weights = () => JSON.parse(readFileSync(`${dir}chunk-weights.json`, "utf8"));
  // The device projects run every *.spec.ts in the directory except these two (BULK_IGNORE).
  const specs = () => readdirSync(dir).filter((name) => name.endsWith(".spec.ts") && ![BOOT, MAINT].includes(name));
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const weightOf = (name, table) => table[name] ?? median(Object.values(table));

  it.each([1, 2, 3, 4])("puts every spec file in exactly one of %i chunks", async (n) => {
    const files = specs();
    expect(files.length, "the real spec files").toBeGreaterThan(15);
    const chunks = (await partition())(files, weights(), n);
    expect(chunks).toHaveLength(n);
    expect(chunks.flat().sort()).toEqual([...files].sort());
    for (const [index, chunk] of chunks.entries()) expect(chunk.length, `chunk ${index + 1} is not empty`).toBeGreaterThan(0);
  });

  it("with n = 2, leaves the heavier chunk with no more than 55% of the total weight (point 10)", async () => {
    const table = weights();
    const files = specs();
    const [first, second] = (await partition())(files, table, 2);
    const total = (names) => names.reduce((sum, name) => sum + weightOf(name, table), 0);
    const lead = weightOf(BOOT, table) + weightOf(MAINT, table);
    const loads = [lead + total(first), total(second)];
    const all = loads[0] + loads[1];
    expect(all, "total weight").toBeCloseTo(total(files) + lead, 6);
    expect(Math.max(...loads) / all).toBeLessThanOrEqual(0.55);
  });
});
