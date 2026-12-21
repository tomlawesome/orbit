import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "../process-budget.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

/*
 * #2130: scripts/ci/github-channel-tags.sh decides which GHCR tags a publish
 * run may take. It runs inside the locked publish job, right before the channel
 * tag moves, so two runs cannot interleave the check.
 *
 * Interface (defined here, the script does not exist yet):
 *   env in   GITHUB_SHA         the commit this run publishes
 *            GITHUB_REF_NAME    the branch (preview, or hotfix/<name>, slash and all)
 *            GITHUB_REPOSITORY  owner/name
 *            GITHUB_OUTPUT      file the result is appended to
 *            GH_TOKEN           passed on to `gh` untouched
 *            ORBIT_CHANNEL      the channel tag to move (the workflow passes `preview`,
 *                               for hotfix branches as well)
 *   reads    `gh api repos/<repo>/branches/<branch>`   -> .commit.sha, .commit.commit.tree.sha
 *            `gh api repos/<repo>/commits/<sha>`       -> .commit.tree.sha
 *            (only `gh api <path> [--jq <expr>]` is used; the fake honours --jq)
 *   output   one line `list=<space-separated tags>` appended to GITHUB_OUTPUT:
 *            `sha-<GITHUB_SHA>` plus ORBIT_CHANNEL when the head is this commit or has
 *            the same tree as this commit; `sha-<GITHUB_SHA>` alone otherwise.
 *   stdout   a `::warning::` line naming this commit, the head and both trees when the
 *            channel tag is skipped for a different tree.
 *   failure  a failed or empty `gh` read exits non-zero and writes no `list=` line.
 */
const SCRIPT = new URL("./github-channel-tags.sh", import.meta.url).pathname;
const REPO = "owner/orbit";
const COMMIT = "c".repeat(40);
const HEAD = "d".repeat(40);
const TREE_A = "a".repeat(40);
const TREE_B = "b".repeat(40);

// GitHub's real shapes (trimmed): branches/<b> and commits/<sha>.
const branchBody = (sha, tree) => ({ name: "x", commit: { sha, commit: { tree: { sha: tree } } } });
const commitBody = (sha, tree) => ({ sha, commit: { tree: { sha: tree } } });

/** A `gh` that serves `responses` by API path; a value of "FAIL" exits 1 with an error. */
function run({ ref = "preview", responses, channel = "preview" }) {
  const dir = mkdtempSync(join(tmpdir(), "channel-tags-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const table = join(dir, "responses.json");
  const calls = join(dir, "calls.log");
  writeFileSync(table, JSON.stringify(responses));
  writeFileSync(calls, "");
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(calls)}
[[ "$1" == "api" ]] || { echo "fake gh: only api is supported" >&2; exit 2; }
path="$2"; jq_expr=""
[[ "$3" == "--jq" ]] && jq_expr="$4"
body="$(jq -c --arg p "$path" '.[$p] // "MISSING"' ${JSON.stringify(table)})"
if [[ "$body" == '"FAIL"' || "$body" == '"MISSING"' ]]; then
  echo "gh: HTTP 502 for $path" >&2; exit 1
fi
if [[ -n "$jq_expr" ]]; then printf '%s' "$body" | jq -r "$jq_expr"; else printf '%s\\n' "$body"; fi
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const output = join(dir, "github-output");
  writeFileSync(output, "");
  const result = spawnSync("bash", [SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_SHA: COMMIT,
      GITHUB_REF_NAME: ref,
      GITHUB_REPOSITORY: REPO,
      GITHUB_OUTPUT: output,
      GH_TOKEN: "fake-token-not-real",
      ORBIT_CHANNEL: channel,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    output: readFileSync(output, "utf8"),
    calls: readFileSync(calls, "utf8"),
  };
}

const list = (r) => /^list=(.*)$/mu.exec(r.output)?.[1];
const branchPath = (ref) => `repos/${REPO}/branches/${ref}`;
const commitPath = (sha) => `repos/${REPO}/commits/${sha}`;

describe("github-channel-tags.sh (#2130)", () => {
  it("exists", () => {
    expect(existsSync(SCRIPT)).toBe(true);
  });

  it("gives sha- and the channel tag when this commit is the head", () => {
    const r = run({
      responses: {
        [branchPath("preview")]: branchBody(COMMIT, TREE_A),
        [commitPath(COMMIT)]: commitBody(COMMIT, TREE_A),
      },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(list(r)).toBe(`sha-${COMMIT} preview`);
    expect(r.stdout).not.toContain("::warning::");
  });

  it("gives both tags when the head is another commit with the same tree (a back-merge that changed no file)", () => {
    const r = run({
      responses: {
        [branchPath("preview")]: branchBody(HEAD, TREE_A),
        [commitPath(COMMIT)]: commitBody(COMMIT, TREE_A),
      },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(list(r)).toBe(`sha-${COMMIT} preview`);
    expect(r.stdout).not.toContain("::warning::");
  });

  it("gives only the sha- tag, with a ::warning:: naming both commits and trees, when the head has a different tree", () => {
    const r = run({
      responses: {
        [branchPath("preview")]: branchBody(HEAD, TREE_B),
        [commitPath(COMMIT)]: commitBody(COMMIT, TREE_A),
      },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(list(r)).toBe(`sha-${COMMIT}`);
    const warning = r.stdout.split("\n").find((line) => line.startsWith("::warning::"));
    expect(warning, r.stdout).toBeDefined();
    for (const value of [COMMIT, HEAD, TREE_A, TREE_B]) expect(warning).toContain(value);
  });

  it("applies the same rules to a hotfix branch and reads the branch by its full name", () => {
    const ref = "hotfix/2.1";
    const responses = {
      [branchPath(ref)]: branchBody(HEAD, TREE_B),
      [commitPath(COMMIT)]: commitBody(COMMIT, TREE_A),
    };
    const skipped = run({ ref, responses });
    expect(skipped.status, skipped.stderr).toBe(0);
    expect(list(skipped)).toBe(`sha-${COMMIT}`);
    expect(skipped.calls).toContain(branchPath(ref));
    const same = run({
      ref,
      responses: { ...responses, [branchPath(ref)]: branchBody(HEAD, TREE_A) },
    });
    expect(list(same)).toBe(`sha-${COMMIT} preview`);
  });

  it("names the channel it was given", () => {
    const r = run({
      channel: "nightly",
      responses: {
        [branchPath("preview")]: branchBody(COMMIT, TREE_A),
        [commitPath(COMMIT)]: commitBody(COMMIT, TREE_A),
      },
    });
    expect(list(r)).toBe(`sha-${COMMIT} nightly`);
  });

  it("fails and writes no tag list when reading the branch fails", () => {
    const r = run({
      responses: { [branchPath("preview")]: "FAIL", [commitPath(COMMIT)]: commitBody(COMMIT, TREE_A) },
    });
    expect(r.status).not.toBe(0);
    expect(r.output).not.toContain("list=");
  });

  it("fails and writes no tag list when reading this commit fails", () => {
    const r = run({
      responses: { [branchPath("preview")]: branchBody(HEAD, TREE_A), [commitPath(COMMIT)]: "FAIL" },
    });
    expect(r.status).not.toBe(0);
    expect(r.output).not.toContain("list=");
  });

  it("fails and writes no tag list when the branch answer carries no tree", () => {
    const r = run({
      responses: {
        [branchPath("preview")]: { commit: { sha: HEAD } },
        [commitPath(COMMIT)]: commitBody(COMMIT, TREE_A),
      },
    });
    expect(r.status).not.toBe(0);
    expect(r.output).not.toContain("list=");
  });
});
