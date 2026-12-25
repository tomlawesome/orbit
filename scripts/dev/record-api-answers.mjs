#!/usr/bin/env node
/**
 * Records what the API answers today into tests/fixtures/api-answers-1326.json
 * (#1326). Run it before handlers move, never after to make a failing replay
 * pass: the file is the old stack's word.
 *
 *   pnpm --filter orbit-web build
 *   node scripts/dev/record-api-answers.mjs
 *
 * It runs tests/integration/api-answers-1326.test.ts in its recording mode
 * twice, each time against a new database and a new server, and writes the
 * file only when both runs agree byte for byte. A difference means an answer
 * holds something that varies and is not in that test's list of what varies.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const target = join(repo, "tests", "fixtures", "api-answers-1326.json");
const folder = mkdtempSync(join(tmpdir(), "orbit-record-api-answers-"));

function record(name) {
  const path = join(folder, name);
  /* CI is left out: the test refuses to record there, and a developer's shell may have it set. */
  const { CI: _ci, ...environment } = process.env;
  const run = spawnSync(process.execPath, ["scripts/test-integration.mjs", "tests/integration/api-answers-1326.test.ts"], {
    cwd: repo,
    stdio: "inherit",
    env: { ...environment, ORBIT_RECORD_API_ANSWERS: path },
  });
  if (run.status !== 0) throw new Error(`recording ${name} failed with exit code ${run.status}`);
  return path;
}

if (process.env.CI === "true") {
  console.error("record-api-answers: CI replays the committed file and never records one");
  process.exit(1);
}

try {
  const first = record("first.json");
  const second = record("second.json");
  if (!readFileSync(first).equals(readFileSync(second))) {
    const [a, b] = [first, second].map((path) => readFileSync(path, "utf8").split("\n"));
    const at = a.findIndex((line, index) => line !== b[index]);
    throw new Error(`the two recordings differ at line ${at + 1}:\n  ${a[at]}\n  ${b[at]}`);
  }
  copyFileSync(first, target);
  console.log(`record-api-answers: two runs agree; wrote ${target}`);
} catch (error) {
  console.error(`record-api-answers: ${error instanceof Error ? error.message : "failed"}`);
  process.exitCode = 1;
} finally {
  rmSync(folder, { recursive: true, force: true });
}
