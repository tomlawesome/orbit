import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "../../scripts/process-budget.mjs";
import * as preconditions from "../db/contract-preconditions";

// `orbit update --measure --dir <deployment>` (#1986, the note "measuring
// becomes its own step", section 1), written from that note alone, before the
// change. In the same image as `--preflight`, on stdout and in this order:
//   update-measure: database                      (before the database is asked its size)
//   update-measure: documents entries=<n>         (while the document tree is walked: at most one
//                                                  line every 2 seconds, only when the count has
//                                                  grown since the last line)
//   update-measure: sizes database=<bytes> documents=<bytes>   (last; exit 0)
// A measurement that fails (the database size cannot be read, a document
// folder cannot be read) exits non-zero with no sizes line: it never counts short.
// `orbit update --preflight` no longer measures (src/cli/orbit.update-preflight.test.ts).
//
// Seam the issue names no TypeScript API for, chosen here to sit beside
// `runUpdatePreflight` in src/db/contract-preconditions.ts:
//
//   runUpdateMeasure({ capacity, emit, now? }): Promise<{ exitCode: number; lines: string[] }>
//
//  - `capacity` has the adapter's own two methods: measureLiveDatabaseSizeBytes()
//    (bytes) and measureLiveDocumentTreeKib(onEntries) (KiB, printed as bytes, x 1024),
//    where the walk calls `onEntries(entriesSoFar)` as it goes. (The fake below also
//    accepts `{ onEntries }` or `{ onProgress }` as the argument, in case the walk's
//    callback is handed over in an options object.)
//  - `emit` receives each stdout line as it is decided, without a newline.
//  - `now` is an optional clock in milliseconds, beside `emit`: the 2-second
//    throttle reads it, so these tests run on a fake clock and never wait.
//    Left out, the engine uses Date.now.
// A failed measurement rejects (or throws), as runUpdatePreflight does, and
// the command turns that into the non-zero exit.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

type Capacity = {
  measureLiveDatabaseSizeBytes: () => number;
  measureLiveDocumentTreeKib: (arg?: unknown) => number;
};
type MeasureResult = { exitCode: number; lines: string[] };
const runUpdateMeasure = (preconditions as unknown as { runUpdateMeasure: (options: { capacity: Capacity; emit: (line: string) => void; now?: () => number }) => Promise<MeasureResult> | MeasureResult }).runUpdateMeasure;

const DATABASE = "update-measure: database";
const DOCUMENTS = /^update-measure: documents entries=([0-9]+)$/u;
// #2033: `update-measure: documents entries=0` marks the start of the walk; it is not a progress count.
const DOCUMENTS_START = "update-measure: documents entries=0";
const sizes = (database: number, documents: number) => `update-measure: sizes database=${database} documents=${documents}`;

/** A document walk that reports `count` entries at fake time `at` (ms), in order, then answers `kib`. */
type Step = [at: number, count: number];
function harness(options: { databaseBytes?: number | Error; documentKib?: number | Error; walk?: Step[]; throwAfterWalk?: boolean } = {}) {
  const clock = { t: 0 };
  const emitted: Array<{ line: string; at: number; reported: number }> = [];
  let reported = 0;
  const seenWhenDatabaseAsked: string[][] = [];
  const order: string[] = [];
  const capacity: Capacity = {
    measureLiveDatabaseSizeBytes: () => {
      order.push("database");
      seenWhenDatabaseAsked.push(emitted.map((entry) => entry.line));
      const value = options.databaseBytes ?? 123456;
      if (value instanceof Error) throw value;
      return value;
    },
    measureLiveDocumentTreeKib: (arg?: unknown) => {
      order.push("documents");
      const callback = (typeof arg === "function" ? arg : (arg as { onEntries?: (n: number) => void; onProgress?: (n: number) => void } | undefined)?.onEntries ?? (arg as { onProgress?: (n: number) => void } | undefined)?.onProgress) as ((n: number) => void) | undefined;
      for (const [at, count] of options.walk ?? []) {
        clock.t = at;
        reported = count;
        callback?.(count);
      }
      const value = options.documentKib ?? 2048;
      if (value instanceof Error) throw value;
      return value;
    },
  };
  const run = async () => {
    // Outside the try below: a missing export is the build's gap, not "the measurement failed".
    if (typeof runUpdateMeasure !== "function") throw new Error("runUpdateMeasure is not exported from src/db/contract-preconditions.ts");
    try {
      const result = await runUpdateMeasure({ capacity, emit: (line) => emitted.push({ line, at: clock.t, reported }), now: () => clock.t });
      return { result, error: undefined as unknown };
    } catch (error) {
      return { result: undefined, error };
    }
  };
  // The growing counts only: #2033's start line (entries=0) is not one of them.
  const documentLines = () => emitted.filter((entry) => DOCUMENTS.test(entry.line) && entry.line !== DOCUMENTS_START);
  // What had been emitted when the document walk was asked for (#2033).
  const seenWhenWalkAsked: string[][] = [];
  const walkAsk = capacity.measureLiveDocumentTreeKib;
  capacity.measureLiveDocumentTreeKib = (arg?: unknown) => {
    seenWhenWalkAsked.push(emitted.map((entry) => entry.line));
    return walkAsk(arg);
  };
  return { run, emitted, documentLines, seenWhenWalkAsked, seenWhenDatabaseAsked, order };
}

describe("runUpdateMeasure, the function `orbit update --measure` calls (#1986)", () => {
  it("prints the database line before it asks for the database size, then the sizes line last, documents in bytes, exit 0", async () => {
    const h = harness({ databaseBytes: 123456, documentKib: 2048, walk: [[0, 10], [500, 20]] });
    const { result, error } = await h.run();
    expect(error).toBeUndefined();
    expect(result?.exitCode).toBe(0);
    expect(h.seenWhenDatabaseAsked).toEqual([[DATABASE]]);
    const lines = h.emitted.map((entry) => entry.line);
    expect(lines[0]).toBe(DATABASE);
    expect(lines.at(-1)).toBe(sizes(123456, 2048 * 1024));
    expect(lines.filter((line) => line.startsWith("update-measure: sizes "))).toHaveLength(1);
    expect(lines.filter((line) => line === DATABASE)).toHaveLength(1);
    // Everything between the database line and the sizes line is a documents line (the start line of #2033, then progress).
    for (const line of lines.slice(1, -1)) expect(line).toMatch(DOCUMENTS);
    expect(result?.lines.at(-1)).toBe(sizes(123456, 2048 * 1024));
  });

  it("prints zero sizes as 0, not as a missing line", async () => {
    const h = harness({ databaseBytes: 0, documentKib: 0 });
    const { result } = await h.run();
    expect(result?.exitCode).toBe(0);
    expect(h.emitted.at(-1)?.line).toBe("update-measure: sizes database=0 documents=0");
  });

  it("with the walk reporting steadily over several seconds, progress is at most one line every 2 seconds, each count real, never repeating", async () => {
    const h = harness({
      walk: [[0, 10], [500, 20], [1500, 30], [1999, 35], [2100, 40], [2600, 50], [4200, 60], [4300, 70], [6500, 80], [8600, 90], [8700, 100]],
    });
    const { error } = await h.run();
    expect(error).toBeUndefined();
    const progress = h.documentLines();
    // A throttle that never printed would pass "at most"; over 8.7 s of steady growth some must have.
    expect(progress.length).toBeGreaterThanOrEqual(3);
    for (let index = 1; index < progress.length; index += 1) {
      expect(progress[index].at - progress[index - 1].at, `lines ${index - 1} and ${index} are 2 s apart or more`).toBeGreaterThanOrEqual(2000);
    }
    const counts = progress.map((entry) => Number(DOCUMENTS.exec(entry.line)?.[1]));
    for (let index = 0; index < counts.length; index += 1) {
      expect(counts[index], "the count is one the walk had reached by then").toBeLessThanOrEqual(progress[index].reported);
      if (index > 0) expect(counts[index], "only when the count has grown").toBeGreaterThan(counts[index - 1]);
    }
  });

  it("a walk that stands still prints nothing more: the same count reported again and again is never printed twice", async () => {
    const h = harness({ walk: [[0, 5], [2000, 5], [4000, 5], [6000, 5], [8000, 5], [10000, 5]] });
    await h.run();
    const counts = h.documentLines().map((entry) => Number(DOCUMENTS.exec(entry.line)?.[1]));
    expect(counts.length, "one line at most for a count that never grew").toBeLessThanOrEqual(1);
    expect(new Set(counts).size).toBe(counts.length);
  });

  it("a walk that moves again after standing still prints the new count once the 2 seconds are up", async () => {
    const h = harness({ walk: [[0, 5], [2500, 5], [3000, 5], [5000, 9]] });
    await h.run();
    const counts = h.documentLines().map((entry) => Number(DOCUMENTS.exec(entry.line)?.[1]));
    expect(counts.at(-1)).toBe(9);
    expect(new Set(counts).size, "no count twice").toBe(counts.length);
  });

  it("a walk that reports nothing at all (an empty tree) prints no progress line, only the database and sizes lines", async () => {
    const h = harness({ walk: [], documentKib: 4 });
    const { result } = await h.run();
    // #2033: the start line now stands between them (it used to be absent).
    expect(h.emitted.map((entry) => entry.line)).toEqual([DATABASE, DOCUMENTS_START, sizes(123456, 4 * 1024)]);
    expect(result?.exitCode).toBe(0);
  });

  it("#2033: prints `documents entries=0` after the database size is read and before the document walk is asked for", async () => {
    const h = harness({ walk: [[0, 10]] });
    const { error } = await h.run();
    expect(error).toBeUndefined();
    expect(h.seenWhenDatabaseAsked, "not yet when the database size is asked").toEqual([[DATABASE]]);
    expect(h.seenWhenWalkAsked, "out before the walk is asked for").toEqual([[DATABASE, DOCUMENTS_START]]);
    expect(h.order).toEqual(["database", "documents"]);
    expect(h.emitted.map((entry) => entry.line)).toEqual([DATABASE, DOCUMENTS_START, "update-measure: documents entries=10", sizes(123456, 2048 * 1024)]);
  });

  it("#2033: a first growing count still prints at once, at the walk's first report, after the start line", async () => {
    const h = harness({ walk: [[40, 7]] });
    await h.run();
    const progress = h.emitted.filter((entry) => entry.line === "update-measure: documents entries=7");
    expect(progress).toHaveLength(1);
    expect(progress[0].at, "at the time of the report, not held back").toBe(40);
    const lines = h.emitted.map((entry) => entry.line);
    expect(lines.indexOf(DOCUMENTS_START), "the start line is there").toBeGreaterThanOrEqual(0);
    expect(lines.indexOf(DOCUMENTS_START)).toBeLessThan(lines.indexOf("update-measure: documents entries=7"));
  });

  it("#2033: the start line is not printed when the database size cannot be read", async () => {
    const h = harness({ databaseBytes: new Error("capacity-measurement-invalid") });
    await h.run();
    expect(h.emitted.map((entry) => entry.line)).not.toContain(DOCUMENTS_START);
    expect(h.seenWhenWalkAsked).toEqual([]);
  });

  it("a database size that cannot be read fails with no sizes line and no document walk counted short", async () => {
    const h = harness({ databaseBytes: new Error("capacity-measurement-invalid"), walk: [[0, 10]] });
    const { result, error } = await h.run();
    expect(error, "the measurement fails").toBeInstanceOf(Error);
    expect(result).toBeUndefined();
    expect(h.emitted.map((entry) => entry.line)).toContain(DATABASE);
    expect(h.emitted.map((entry) => entry.line).some((line) => line.startsWith("update-measure: sizes "))).toBe(false);
  });

  it("a document folder that cannot be read fails with no sizes line, even after some progress", async () => {
    const h = harness({ documentKib: new Error("EACCES"), walk: [[0, 10], [2500, 20]] });
    const { result, error } = await h.run();
    expect(error, "the measurement fails").toBeInstanceOf(Error);
    expect(result).toBeUndefined();
    expect(h.emitted.map((entry) => entry.line).some((line) => line.startsWith("update-measure: sizes "))).toBe(false);
    // The failure came from the walk, not before it: the database line was already out.
    expect(h.emitted[0].line).toBe(DATABASE);
  });

  it.each([
    ["a negative database size", -1, 10],
    ["a fractional database size", 1.5, 10],
    ["a non-numeric database size", Number.NaN, 10],
    ["a negative document usage", 10, -1],
    ["a fractional document usage", 10, 0.5],
  ])("%s is a failed measurement, not a sizes line", async (_label, databaseBytes, documentKib) => {
    const h = harness({ databaseBytes, documentKib });
    const { error } = await h.run();
    expect(error).toBeInstanceOf(Error);
    expect(h.emitted.map((entry) => entry.line).some((line) => line.startsWith("update-measure: sizes "))).toBe(false);
  });
});

// The command, as a process. Like `--preflight`'s tests, these need no database:
// each refusal happens before a query; the sizes themselves are proven on
// runUpdateMeasure above (the password secret's path is fixed, so a process
// test cannot get as far as a measurement).
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const cli = fileURLToPath(new URL("./orbit.ts", import.meta.url));
const tsx = join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");

const sandboxes: string[] = [];
afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) rmSync(sandbox, { recursive: true, force: true });
});

function sandbox(): string {
  const root = mkdtempSync(join(tmpdir(), "orbit-cli-update-measure-"));
  sandboxes.push(root);
  return root;
}

/** A `psql` that records that it ran and fails. */
function fakePsql(root: string): { bin: string; calls: string } {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const calls = join(root, "calls.log");
  writeFileSync(join(bin, "psql"), `#!/bin/sh\necho "$@" >> "${calls}"\nexit 2\n`);
  chmodSync(join(bin, "psql"), 0o755);
  return { bin, calls };
}

function runCli(args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = failOnProcessDeadline(
    spawnSync("node", [tsx, cli, ...args], {
      encoding: "utf8",
      env: { ...process.env, ORBIT_ENGINE_CONTEXT: "container", ...env },
      ...processGuard(),
    }),
    { label: `orbit ${args[0]}` },
  );
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

describe("orbit update --measure, as a command (#1986)", () => {
  it.each([
    ["an unknown flag", ["--bogus"]],
    ["--outcome", ["--outcome", "result.json"]],
    ["--action", ["--action", "update"]],
    ["--yes", ["--yes"]],
    ["a stray argument", ["backup.tar"]],
  ])("accepts no other flags: %s is a usage refusal, exit 2, nothing on stdout, nothing asked of the database", (_label, extra) => {
    const root = sandbox();
    const { bin, calls } = fakePsql(root);
    const result = runCli(["update", "--measure", "--dir", root, ...extra], { PATH: `${bin}:${process.env.PATH}` });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/usage: orbit update --measure --dir/u);
    expect(readdirSync(root).sort(), "nothing written").toEqual(["bin"]);
    expect(existsSync(calls), "psql was never started").toBe(false);
  });

  it("requires --dir", () => {
    const result = runCli(["update", "--measure"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/--dir/u);
  });

  it("is only for the engine container, like the other update commands", () => {
    const root = sandbox();
    const result = runCli(["update", "--measure", "--dir", root], { ORBIT_ENGINE_CONTEXT: "" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("update runs only inside the Orbit image");
    expect(result.stdout).not.toMatch(/update-measure: sizes/u);
  });

  it("when the database cannot be reached: non-zero, no sizes line, a bounded reason, no SQL, no connection string", () => {
    const root = sandbox();
    const { bin } = fakePsql(root);
    const result = runCli(["update", "--measure", "--dir", root], {
      PATH: `${bin}:${process.env.PATH}`,
      POSTGRES_HOST: "database.invalid",
      POSTGRES_PASSWORD_FILE: join(root, "missing"),
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toMatch(/update-measure: sizes/u);
    expect(result.stdout).not.toMatch(/update-preflight/u);
    const output = `${result.stdout}${result.stderr}`;
    expect(output).not.toMatch(/\b(SELECT|FROM|WHERE)\b/u);
    expect(output).not.toMatch(/postgres(ql)?:\/\//u);
    expect(output).not.toMatch(/at \S+ \(.*:\d+:\d+\)/u);
    expect(output.length).toBeLessThan(1000);
  });
});
