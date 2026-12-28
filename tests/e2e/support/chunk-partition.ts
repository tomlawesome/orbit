/**
 * Which spec files each chunk of `smoke` runs (#2166). Standard pattern: test
 * splitting by recorded timings, longest first into the lightest chunk.
 * Playwright's own `--shard` cannot do it here: it divides only projects that
 * nothing depends on, and this suite's projects are one chain
 * (tests/e2e/playwright.config.ts).
 */

/** Seconds per spec file, desktop and mobile added together (tests/e2e/chunk-weights.json). */
export type SpecWeights = Readonly<Record<string, number>>;

/** Chunk 1 alone runs these, so its total starts at their weight. */
const CHUNK_ONE_ONLY = ["bootstrap-protection.spec.ts", "maintenance.spec.ts"];

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 1;
}

/**
 * Gives every file in `files` to exactly one of `n` chunks: heaviest first, ties
 * by name, each to the chunk whose total is lowest so far (the lowest index on
 * a tie). A file with no weight counts as the median, so a new spec needs no
 * edit to the weights. Element i of the result is chunk i + 1.
 */
export function partitionSpecFiles(files: readonly string[], weights: SpecWeights, n: number): string[][] {
  const unknown = median(Object.values(weights));
  const weightOf = (file: string) => weights[file] ?? unknown;
  const chunks: string[][] = Array.from({ length: n }, () => []);
  const totals = chunks.map(() => 0);
  totals[0] = CHUNK_ONE_ONLY.reduce((sum, file) => sum + weightOf(file), 0);
  // Names compare by code unit, not by locale, so every machine agrees.
  const ordered = [...files].sort((a, b) => weightOf(b) - weightOf(a) || (a < b ? -1 : a > b ? 1 : 0));
  for (const file of ordered) {
    const lightest = totals.indexOf(Math.min(...totals));
    chunks[lightest].push(file);
    totals[lightest] += weightOf(file);
  }
  return chunks;
}
