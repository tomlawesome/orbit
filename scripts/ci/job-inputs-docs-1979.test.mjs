import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { denyGlobs, jobNames, readConfig, selects } from "./job-inputs.mjs";

/*
 * #1979: `fast` and `fast_coverage` deny `docs/**` (the @source_only group), so
 * a docs file one of the fast tests reads must be taken back with a `!docs/<file>`
 * entry, or an edit to it leaves the reuse key unchanged and a stale pass stands.
 *
 * The files `fast` runs are not listed by hand. They are what Vitest's default
 * project collects with ORBIT_TEST_SKIP_DOCKER=true (the variable the CI `fast`
 * job sets; `vitest list` reads vitest.config.ts), plus the node:test files
 * scripts/test-backend.sh runs with `node --test` in the same `tests` phase.
 * A docs path is a literal `docs/<name>.<ext>` in the file's text, or the split
 * form `"docs", "<name>.<ext>"`, that names a file that exists in the repo.
 */
const root = new URL("../../", import.meta.url);
const repoPath = (path) => new URL(path, root);

function fastTestFiles() {
  const listed = execFileSync("npx", ["vitest", "list", "--filesOnly", "--project", "default"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ORBIT_TEST_SKIP_DOCKER: "true", FORCE_COLOR: "0", NO_COLOR: "1" },
  });
  const files = new Set();
  for (const line of listed.split("\n")) {
    const match = /^\[default\]\s+(\S+)\s*$/u.exec(line);
    if (match) files.add(match[1]);
  }
  const backend = readFileSync(repoPath("scripts/test-backend.sh"), "utf8");
  for (const match of backend.matchAll(/^\s*node --test\s+(\S+\.test\.mjs)\s*$/gmu)) files.add(match[1]);
  return [...files].sort();
}

function docsPathsRead(text) {
  const found = new Set();
  for (const match of text.matchAll(/(?<![\w./-])docs\/([\w.-]+(?:\/[\w.-]+)*\.[A-Za-z0-9]+)/gu)) {
    found.add(`docs/${match[1]}`);
  }
  for (const match of text.matchAll(/["'`]docs["'`]\s*,\s*["'`]([\w.-]+(?:\/[\w.-]+)*\.[A-Za-z0-9]+)["'`]/gu)) {
    found.add(`docs/${match[1]}`);
  }
  return [...found].filter((path) => existsSync(repoPath(path)));
}

describe("fast's reuse key and the docs its tests read (#1979)", () => {
  const config = readConfig();
  const files = fastTestFiles();
  /** @type {Map<string, string[]>} docs path -> test files that read it */
  const readers = new Map();
  for (const file of files) {
    // This file names docs paths in its own expectations; it reads none.
    if (file === "scripts/ci/job-inputs-docs-1979.test.mjs") continue;
    for (const path of docsPathsRead(readFileSync(repoPath(file), "utf8"))) {
      readers.set(path, [...(readers.get(path) ?? []), file]);
    }
  }

  it("finds the fast test files and some docs paths they read, so it cannot pass by scanning nothing", () => {
    expect(files.length).toBeGreaterThan(100);
    expect(readers.size).toBeGreaterThan(0);
  });

  it("finds the five docs reads the issue lists", () => {
    const expected = [
      ["docs/releasing.md", "scripts/get-orbit.test.mjs"],
      ["docs/releasing.md", "scripts/ci/handoff-job.test.mjs"],
      ["docs/upgrades-and-backups.md", "scripts/backup-restore-shell.test.mjs"],
      ["docs/quality-strategy.md", "scripts/gitlab-ci-lanes.test.mjs"],
      ["docs/administrator-operations.md", "scripts/keep-alive-timeout.test.mjs"],
    ];
    for (const [doc, test] of expected) {
      expect(readers.get(doc) ?? [], `${test} reading ${doc}`).toContain(test);
    }
  });

  it("denies none of the docs files a fast test reads, in fast's or fast_coverage's inputs", () => {
    const jobs = ["fast", "fast_coverage"].filter((job) => jobNames(config).includes(job));
    expect(jobs).toContain("fast");
    const denied = [];
    for (const job of jobs) {
      const globs = denyGlobs(config, job);
      for (const [path, by] of readers) {
        if (selects(globs, path)) denied.push(`${job} denies ${path} (read by ${by.join(", ")})`);
      }
    }
    expect(denied).toEqual([]);
  });
});
