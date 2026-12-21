import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { denyGlobs, jobNames, readConfig, selects } from "./job-inputs.mjs";
import { patternsSelect, readChunks } from "../test-support/chunks-manifest.mjs";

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
 * form `"docs", "<name>.<ext>"`, that names a file that exists in the repo. A path
 * built from a variable, such as `join(root, "docs", name)`, is not seen.
 */
/*
 * Paths a fast test names only as text: a sample string, a comment, a test title.
 * Checked by hand (#1979): none of these is opened by a test, so none belongs in
 * the key. Each lists every mention as file:line. The scan skips only those
 * mentions, so another test that reads the same path is still caught; the
 * a test below fails if a mention is gone, so a stale entry cannot hide a
 * path that later starts being read.
 */
const NAMED_NOT_READ = [
  {
    path: "docs/overview.md",
    mentions: [
      "src/lib/install-orchestrator.test.ts:2001",
    ],
    reason: "named in a code comment as background; never opened",
  },
  {
    path: "docs/adr/0007-dual-pipeline-agent-governance.md",
    mentions: [
      "scripts/classify-changed-paths.test.mjs:34",
    ],
    reason: "a sample path handed to pathRisk(); never opened",
  },
  {
    path: "docs/adr-notes/1210-bash-test-retirement.md",
    mentions: [
      "src/cli/orbit.check.test.ts:14",
      "src/cli/configure-sh-terminal.test.ts:12",
    ],
    reason: "named in a code comment as background; never opened",
  },
  {
    path: "docs/adr-notes/1211-bash-test-retirement.md",
    mentions: [
      "src/lib/backup-restore-cli.characterisation.test.ts:18",
    ],
    reason: "named in a code comment as background; never opened",
  },
  {
    path: "docs/adr-notes/1212-bash-test-retirement.md",
    mentions: [
      "scripts/install.bootstrap.test.mjs:1046",
    ],
    reason: "named in a code comment as background; never opened",
  },
  {
    path: "docs/adr-notes/295-install-port-plan.md",
    mentions: [
      "src/lib/target-identity.test.ts:18",
      "src/lib/install-transaction.test.ts:29",
      "src/lib/database-volume-safety.test.ts:19",
    ],
    reason: "named in a code comment as background; never opened",
  },
  {
    path: "docs/adr-notes/296-backup-port-plan.md",
    mentions: [
      "src/lib/backup-restore-cli.test.ts:84",
      "src/lib/backup-restore-cli.parity.test.ts:14",
      "src/lib/recovery-bundle.test.ts:63",
      "src/lib/restore-engine.capacity.test.ts:17",
    ],
    reason: "named in a code comment as background; never opened",
  },
  {
    path: "docs/architecture.md",
    mentions: [
      "scripts/classify-changed-paths.test.mjs:129",
      "scripts/classify-changed-paths.test.mjs:133",
      "scripts/classify-changed-paths.test.mjs:147",
      "scripts/classify-changed-paths.test.mjs:187",
      "scripts/classify-changed-paths.test.mjs:190",
      "scripts/classify-changed-paths.test.mjs:212",
      "scripts/classify-changed-paths.test.mjs:224",
      "scripts/classify-changed-paths.test.mjs:280",
      "scripts/classify-changed-paths.test.mjs:441",
      "scripts/classify-changed-paths.test.mjs:442",
      "scripts/ci/job-inputs.test.mjs:82",
      "scripts/ci/job-inputs.test.mjs:118",
      "scripts/ci/job-inputs.test.mjs:174",
      "scripts/ci/job-inputs.test.mjs:216",
      "scripts/ci/job-inputs.test.mjs:334",
      "tests/integration/document-read-memory.test.ts:14",
    ],
    reason: "a sample path string in classifier and key tests (job-inputs.test.mjs:174 asserts acceptance does NOT cover it); a comment elsewhere",
  },
  {
    path: "docs/extraction-method.md",
    mentions: [
      "scripts/scratch-dir-ignored.test.mjs:4",
    ],
    reason: "named in a comment; never opened",
  },
  {
    path: "docs/feature-register.md",
    mentions: [
      "scripts/classify-changed-paths.test.mjs:33",
      "scripts/classify-changed-paths.test.mjs:687",
    ],
    reason: "a sample path handed to pathRisk() and classifyCiRisk(); never opened",
  },
  {
    path: "docs/flakes.md",
    mentions: [
      "scripts/ci/write-test-manifest.test.mjs:239",
      "scripts/ci/backmerge-skip-adoption.test.mjs:173",
      "scripts/ci/rig-flaky-report.test.mjs:12",
      "scripts/ci/rig-flaky-report.test.mjs:157",
      "scripts/browser-reach-honesty-1953.test.mjs:255",
      "scripts/browser-reach-honesty-1953.test.mjs:257",
      "scripts/classify-browser-reach-1953.test.mjs:31",
      "scripts/release-readiness-lookups.test.mjs:1075",
      "scripts/release-readiness-lookups.test.mjs:1077",
      "scripts/release-readiness-lookups.test.mjs:1078",
      "scripts/release-readiness-lookups.test.mjs:1090",
      "scripts/release-readiness.test.mjs:715",
    ],
    reason: "named in comments and test titles, and used as a sample path in test input strings; the report writes sighting text for it but nothing opens it",
  },
  {
    path: "docs/plans/m7-local-accounts.md",
    mentions: [
      "tests/unit/door-state.test.mjs:206",
    ],
    reason: "named in a code comment; never opened",
  },
];

const root = new URL("../../", import.meta.url);
const repoPath = (path) => new URL(path, root);

// `vitest list` finds these files, so no literal names them (#2128).
// chunk-inputs: scripts/**/*.test.mjs scripts/**/*.test.ts src/**/*.test.ts tests/support/**/*.test.ts tests/unit/**/*.test.js tests/unit/**/*.test.mjs tests/unit/**/*.test.ts vitest.config.ts scripts/test-backend.sh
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

// Only the literal forms are seen: a path built from a variable, such as
// join(root, "docs", name), is not found.
const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const isCited = (path, file, line) =>
  NAMED_NOT_READ.some((entry) => entry.path === path && entry.mentions.includes(`${file}:${line}`));

// The docs paths `text` (the content of `file`) reads. A mention is skipped only
// at a file:line NAMED_NOT_READ cites; the same path anywhere else still counts.
function docsPathsRead(text, file) {
  const found = new Set();
  const note = (match, path) => {
    if (!isCited(path, file, lineOf(text, match.index))) found.add(path);
  };
  for (const match of text.matchAll(/(?<![\w-])docs\/([\w.-]+(?:\/[\w.-]+)*\.[A-Za-z0-9]+)/gu)) {
    note(match, `docs/${match[1]}`);
  }
  for (const match of text.matchAll(/["'`]docs["'`]\s*,\s*["'`]([\w.-]+(?:\/[\w.-]+)*\.[A-Za-z0-9]+)["'`]/gu)) {
    note(match, `docs/${match[1]}`);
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
    for (const path of docsPathsRead(readFileSync(repoPath(file), "utf8"), file)) {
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

  it("lists only paths that really are mentioned where NAMED_NOT_READ says", () => {
    for (const { path, mentions } of NAMED_NOT_READ) {
      expect(mentions.length, `${path} lists no mention`).toBeGreaterThan(0);
      for (const mention of mentions) {
        const [file, line] = mention.split(":");
        const text = readFileSync(repoPath(file), "utf8").split("\n")[Number(line) - 1] ?? "";
        expect(text, `${mention} no longer mentions ${path}`).toContain(path);
      }
    }
  });

  it("skips a listed path only at its cited file:line", () => {
    const cited = "scripts/classify-changed-paths.test.mjs";
    const path = "docs/adr/0007-dual-pipeline-agent-governance.md";
    const text = `${"\n".repeat(33)}  "${path}",`; // line 34, as cited
    expect(docsPathsRead(text, cited)).toEqual([]);
    // The same text in an uncited file, or at an uncited line, is a read.
    expect(docsPathsRead(text, "scripts/other.test.mjs")).toEqual([path]);
    expect(docsPathsRead(`\n${text}`, cited)).toEqual([path]);
    const arch = 'readFileSync("docs/architecture.md", "utf8")';
    expect(docsPathsRead(arch, "scripts/ci/job-inputs.test.mjs")).toEqual(["docs/architecture.md"]);
  });

  it("denies none of the docs files a fast test reads, in fast_coverage's inputs", () => {
    expect(jobNames(config)).toContain("fast_coverage");
    const denied = [];
    const globs = denyGlobs(config, "fast_coverage");
    for (const [path, by] of readers) {
      if (selects(globs, path)) denied.push(`fast_coverage denies ${path} (read by ${by.join(", ")})`);
    }
    expect(denied).toEqual([]);
  });

  // #2128: `fast` is the node chunks, whose inputs are `inputs.paths` in
  // ci/chunks-manifest.yml. The same property: a docs file a test reads is an
  // input of every chunk that runs that test.
  it("lists every docs file a test reads among the inputs of the chunk that runs the test", () => {
    const chunks = readChunks();
    // The heuristic above sees a path in a comment as a read; the chunk inputs
    // come from what a test imports, so these are comment-only mentions.
    const commentOnly = new Set(["src/server/documents/model-extraction.test.ts docs/administrator-operations.md"]);
    const missing = [];
    for (const [path, by] of readers) {
      for (const file of by) {
        if (commentOnly.has(`${file} ${path}`)) continue;
        const owners = [...chunks].filter(([, chunk]) => patternsSelect(chunk.tests, file));
        for (const [name, chunk] of owners) {
          if (!patternsSelect(chunk.inputs, path)) missing.push(`${name} runs ${file}, which reads ${path}, but does not list it`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
