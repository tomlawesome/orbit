#!/usr/bin/env node
/**
 * #2039 (wall-clock guard, ruling v2 section 6): ESLint cannot see shell
 * written inside a string, so this check does. In the guarded test files a
 * `sleep` followed by anything but `infinity` is refused, except in
 * scripts/test-wait.sh (the wait_for_path helper, which is a shell file and so
 * is never scanned).
 *
 * Usage: node scripts/ci/check-shell-sleep.mjs [--root <dir>] [--update-baseline]
 * Prints `file:line: reason` per problem and exits 1, or exits 0 silently.
 *
 * Escape: a comment line directly above the sleep, `// shell-sleep-ok -- <reason>` (`#` inside shell text),
 * lets that one line through; the reason is required.
 *
 * Ratchet, as eslint-suppressions.json does for the JS rules: today's
 * offenders are counted per file in scripts/ci/check-shell-sleep-baseline.json
 * (under the root). A file may only go down; a file over its count reports all
 * its sleeps, and a count that could fall must be lowered with
 * --update-baseline. No baseline file means a count of zero everywhere.
 *
 * The guarded files match eslint.config.mjs (wallclockScope, which names the
 * test-support modules in TEST_SUPPORT too); keep the two in step. Exempt: scripts/test-wait.sh, the one poll, and the
 * timeout shim scripts/test-support/timeout-shim.sh (shell files, never scanned).
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const BASELINE = "scripts/ci/check-shell-sleep-baseline.json";
const CODE = /\.(?:[cm]?js|[cm]?ts)$/u;
// `sleep` as a command word with a number, variable or quoted value after it.
// Prose such as "the sleeper" or "sleep until ready" is not a command.
const SLEEP_SHELL = /(?:(?<![\w$./-])|(?<=\/bin\/))sleep[ \t]+(?!infinity\b)[\d.$"'`(]/u;
// argv form: spawn("sleep", ["1"]), execFile("sleep", ...), ["sleep", "1"].
const SLEEP_ARGV = /["'`]sleep["'`]\s*,\s*(?!\[?\s*["'`]infinity["'`])\S/u;
// The inline escape, for a sleep that is not a wait (a fixture timer, a real lapse the product must see): the line
// above it is a JS or shell comment `shell-sleep-ok -- <reason>`. Covers the next line only; no reason, no escape.
const ESCAPE = /^\s*(?:\/\/|#)\s*shell-sleep-ok\s+--\s+\S/u;
const SLEEP = { test: (line) => SLEEP_SHELL.test(line) || SLEEP_ARGV.test(line) };

// Test-only modules outside wallclockScope's name patterns.
const TEST_SUPPORT = new Set(["scripts/repair-owner-fixtures.mjs", "scripts/repair-priv-shims.mjs", "scripts/engine-docker-shim.mjs", "scripts/pty-deadline.mjs"]);

function guarded(rel) {
  if (!CODE.test(rel) || rel.startsWith("tests/benchmarks/")) return false;
  if (rel.startsWith("tests/") || rel.startsWith("web/tests/")) return true;
  if (rel.startsWith("src/")) return rel.endsWith(".test.ts");
  if (rel.startsWith("scripts/")) {
    return /\.test\.mjs$/u.test(rel) || rel.startsWith("scripts/test-support/") || TEST_SUPPORT.has(rel) || /\.fixture\.mjs$/u.test(rel) ||
      /(?:^|\/)[^/]*test-(?:support|harness)\.mjs$/u.test(rel) || rel === "scripts/test-wait.mjs" || rel === "scripts/process-budget.mjs";
  }
  return false;
}

function* walk(root, dir) {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) yield* walk(root, rel);
    else if (entry.isFile() && guarded(rel)) yield rel;
  }
}

function findings(root) {
  const found = new Map();
  for (const top of ["scripts", "src", "tests", "web/tests"]) {
    if (!existsSync(join(root, top))) continue;
    for (const rel of walk(root, top)) {
      const lines = readFileSync(join(root, rel), "utf8").split("\n");
      lines.forEach((line, i) => {
        if (/^\s*(?:\/\/|\/\*|\*)/u.test(line)) return;
        if (SLEEP.test(line) && !(i > 0 && ESCAPE.test(lines[i - 1]))) {
          if (!found.has(rel)) found.set(rel, []);
          found.get(rel).push(i + 1);
        }
      });
    }
  }
  return found;
}

const args = process.argv.slice(2);
const rootAt = args.indexOf("--root");
const root = resolve(rootAt >= 0 ? args[rootAt + 1] : ".");
const found = findings(root);
const baselinePath = join(root, BASELINE);

if (args.includes("--update-baseline")) {
  const counts = {};
  for (const [file, lines] of [...found].sort(([a], [b]) => a.localeCompare(b))) counts[file] = lines.length;
  writeFileSync(baselinePath, `${JSON.stringify(counts, null, 2)}\n`);
  process.exit(0);
}

const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : {};
const out = [];
const reason = "`sleep` followed by anything but `infinity` waits on real time (#2039): wait for the thing itself (a file, a port, a log line)";
for (const [file, lines] of found) {
  const allowed = baseline[file] ?? 0;
  if (lines.length > allowed) for (const n of lines) out.push(`${file.split(sep).join("/")}:${n}: ${reason}`);
}
for (const [file, allowed] of Object.entries(baseline)) {
  const now = found.get(file)?.length ?? 0;
  if (now < allowed) out.push(`${relative(root, join(root, file))}:1: baseline lists ${allowed} sleeps but ${now} remain; lower it with --update-baseline`);
}
if (out.length) {
  console.log(out.join("\n"));
  process.exit(1);
}
