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
 *
 * #2134 D-R5 adds, for a commit that is not the head but has the head's tree
 * (N = ORBIT_IMAGE, H = head sha, C = ORBIT_CHANNEL; a fake `crane` stands beside `gh`):
 *   1. `crane digest N:sha-H` is asked first. Not found: both tags (sha-<commit> and C);
 *      the channel is not asked about.
 *   2. A digest: `crane digest N:C` is asked, once. The same digest: sha-<commit> only and
 *      one ::warning:: naming both commits. A different digest, or C not found: both tags.
 *   3. "Not found" is a non-zero exit whose stderr has, on one line, `/manifests/<the tag
 *      asked for>` then MANIFEST_UNKNOWN or `404 Not Found` (GET or HEAD wording). A 404 from
 *      another address (the token endpoint) or a line about another tag, a longer one the
 *      asked tag is a prefix of included, is a failure.
 *   4. Any other failure (401, 500, network, empty, non-digest answer) to either question:
 *      exit non-zero, no `list=` line.
 *   5. Head commit, or different trees: crane is never called.
 * The fake crane answers per reference and exits 2 loudly for one a test did not set up.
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
const DIGEST = `sha256:${"e".repeat(64)}`;
// What a fake `crane digest` does, with the message shapes crane and GHCR really give.
const IMAGE = "ghcr.io/owner/orbit";
const url = (tag) => `https://ghcr.io/v2/owner/orbit/manifests/${tag}`;
const fail = (err) => ({ code: 1, out: "", err: `${err}\n` });
const CRANE = {
  present: { code: 0, out: `${DIGEST}\n`, err: "" },
  other: { code: 0, out: `sha256:${"f".repeat(64)}\n`, err: "" },
  unknown: (tag) => fail(`Error: GET ${url(tag)}: MANIFEST_UNKNOWN: manifest unknown`),
  notFound404: (tag) => fail(`Error: GET ${url(tag)}: unexpected status code 404 Not Found`),
  headNotFound: (tag) =>
    fail(`Error: HEAD ${url(tag)}: unexpected status code 404 Not Found (HEAD responses have no body, use GET for details)`),
  unauthorized: fail("Error: GET https://ghcr.io/v2/token: UNAUTHORIZED: authentication required"),
  serverError: fail(`Error: GET ${url("sha-x")}: unexpected status code 500 Internal Server Error`),
  network: fail('Error: Get "https://ghcr.io/v2/": dial tcp: lookup ghcr.io: no such host'),
  empty: { code: 0, out: "", err: "" },
  garbage: { code: 0, out: "not-a-digest\n", err: "" },
};
// A 404 that is not about the tag asked for is a failure, not "not found".
const misread = (tag) => [
  ["a 404 from the token endpoint", fail("Error: GET https://ghcr.io/token?scope=repository:owner/orbit:pull: unexpected status code 404 Not Found")],
  ["a line about a different tag", CRANE.unknown("other-tag")],
  ["a line about a longer tag the asked one is a prefix of", CRANE.notFound404(`${tag}-old`)],
];
const headRef = `${IMAGE}:sha-${HEAD}`;
const chanRef = (channel = "preview") => `${IMAGE}:${channel}`;

/** `crane` maps a reference to its answer; any other reference makes the fake exit 2. */
function run({ ref = "preview", responses, channel = "preview", crane = {}, image = IMAGE }) {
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
  const craneCalls = join(dir, "crane.log");
  writeFileSync(craneCalls, "");
  const craneTable = join(dir, "crane.json");
  const craneUnset = join(dir, "crane-unset.log");
  writeFileSync(craneTable, JSON.stringify(crane));
  writeFileSync(craneUnset, "");
  writeFileSync(
    join(bin, "crane"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(craneCalls)}
[[ "$1" == "digest" ]] || { echo "fake crane: only digest is supported" >&2; exit 2; }
entry="$(jq -c --arg r "$2" '.[$r] // empty' ${JSON.stringify(craneTable)})"
[[ -n "$entry" ]] || { echo "fake crane: no answer set up for $2" >&2; printf '%s\\n' "$2" >> ${JSON.stringify(craneUnset)}; exit 2; }
jq -j '.out' <<<"$entry"
jq -j '.err' <<<"$entry" >&2
exit "$(jq -r '.code' <<<"$entry")"
`,
  );
  chmodSync(join(bin, "crane"), 0o755);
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
      ...(image === null ? {} : { ORBIT_IMAGE: image }),
    },
  });
  const unset = readFileSync(craneUnset, "utf8");
  if (unset) throw new Error(`fake crane was asked an unset reference: ${unset}`);
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    output: readFileSync(output, "utf8"),
    calls: readFileSync(calls, "utf8"),
    craneCalls: readFileSync(craneCalls, "utf8"),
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
      crane: { [headRef]: CRANE.unknown(`sha-${HEAD}`) },
      responses: {
        [branchPath("preview")]: branchBody(HEAD, TREE_A),
        [commitPath(COMMIT)]: commitBody(COMMIT, TREE_A),
      },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(list(r)).toBe(`sha-${COMMIT} preview`);
    expect(r.stdout).not.toContain("::warning::");
    expect(r.craneCalls.trim()).toBe(`digest ${headRef}`);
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
    expect(r.craneCalls).toBe("");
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
      crane: { [headRef]: CRANE.unknown(`sha-${HEAD}`) },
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

  it("gives both tags when this commit is the head, and never asks GHCR (#2134)", () => {
    const r = run({
      responses: {
        [branchPath("preview")]: branchBody(COMMIT, TREE_A),
        [commitPath(COMMIT)]: commitBody(COMMIT, TREE_A),
      },
    });
    expect(list(r)).toBe(`sha-${COMMIT} preview`);
    expect(r.craneCalls).toBe("");
  });

  it("fails when ORBIT_IMAGE is not set (#2134)", () => {
    const r = run({
      image: null,
      responses: {
        [branchPath("preview")]: branchBody(COMMIT, TREE_A),
        [commitPath(COMMIT)]: commitBody(COMMIT, TREE_A),
      },
    });
    expect(r.status).not.toBe(0);
    expect(r.output).not.toContain("list=");
  });

  describe("an older commit with the head's tree asks GHCR about the head's image, then the channel tag (#2134 D-R5)", () => {
    const sameTree = (ref = "preview") => ({
      [branchPath(ref)]: branchBody(HEAD, TREE_A),
      [commitPath(COMMIT)]: commitBody(COMMIT, TREE_A),
    });
    const asked = (r) => r.craneCalls.trim().split("\n");
    const headTag = `sha-${HEAD}`;

    it.each([
      ["MANIFEST_UNKNOWN", CRANE.unknown(headTag)],
      ["404 Not Found", CRANE.notFound404(headTag)],
      ["a HEAD 404", CRANE.headNotFound(headTag)],
    ])("takes both tags without asking about the channel when the head has no image (%s)", (_name, answer) => {
      const r = run({ crane: { [headRef]: answer }, responses: sameTree() });
      expect(r.status, r.stderr).toBe(0);
      expect(list(r)).toBe(`sha-${COMMIT} preview`);
      expect(r.stdout).not.toContain("::warning::");
      expect(asked(r)).toEqual([`digest ${headRef}`]);
    });

    it("publishes the sha- tag only, with one ::warning:: naming both commits, when the channel tag has the head's digest", () => {
      const r = run({ crane: { [headRef]: CRANE.present, [chanRef()]: CRANE.present }, responses: sameTree() });
      expect(r.status, r.stderr).toBe(0);
      expect(list(r)).toBe(`sha-${COMMIT}`);
      const warnings = r.stdout.split("\n").filter((line) => line.startsWith("::warning::"));
      expect(warnings, r.stdout).toHaveLength(1);
      expect(warnings[0]).toContain(COMMIT);
      expect(warnings[0]).toContain(HEAD);
      expect(asked(r)).toEqual([`digest ${headRef}`, `digest ${chanRef()}`]);
    });

    it("takes both tags when the channel tag has a different digest", () => {
      const r = run({ crane: { [headRef]: CRANE.present, [chanRef()]: CRANE.other }, responses: sameTree() });
      expect(r.status, r.stderr).toBe(0);
      expect(list(r)).toBe(`sha-${COMMIT} preview`);
      expect(r.stdout).not.toContain("::warning::");
      expect(asked(r)).toEqual([`digest ${headRef}`, `digest ${chanRef()}`]);
    });

    it.each([
      ["MANIFEST_UNKNOWN", CRANE.unknown("preview")],
      ["404 Not Found", CRANE.notFound404("preview")],
      ["a HEAD 404", CRANE.headNotFound("preview")],
    ])("takes both tags when the channel tag does not exist (%s)", (_name, answer) => {
      const r = run({ crane: { [headRef]: CRANE.present, [chanRef()]: answer }, responses: sameTree() });
      expect(r.status, r.stderr).toBe(0);
      expect(list(r)).toBe(`sha-${COMMIT} preview`);
      expect(r.stdout).not.toContain("::warning::");
      expect(asked(r)).toEqual([`digest ${headRef}`, `digest ${chanRef()}`]);
    });

    it("applies the same on a hotfix branch", () => {
      const ref = "hotfix/2.1";
      const same = run({ ref, crane: { [headRef]: CRANE.present, [chanRef()]: CRANE.present }, responses: sameTree(ref) });
      expect(same.status, same.stderr).toBe(0);
      expect(list(same)).toBe(`sha-${COMMIT}`);
      const differs = run({ ref, crane: { [headRef]: CRANE.present, [chanRef()]: CRANE.other }, responses: sameTree(ref) });
      expect(list(differs)).toBe(`sha-${COMMIT} preview`);
      const none = run({ ref, crane: { [headRef]: CRANE.unknown(headTag) }, responses: sameTree(ref) });
      expect(list(none)).toBe(`sha-${COMMIT} preview`);
    });

    it("asks about the channel it was given", () => {
      const crane = { [headRef]: CRANE.present, [chanRef("nightly")]: CRANE.present };
      const r = run({ channel: "nightly", crane, responses: sameTree() });
      expect(r.status, r.stderr).toBe(0);
      expect(list(r)).toBe(`sha-${COMMIT}`);
      expect(asked(r)).toEqual([`digest ${headRef}`, `digest ${chanRef("nightly")}`]);
      const other = run({ channel: "nightly", crane: { ...crane, [chanRef("nightly")]: CRANE.other }, responses: sameTree() });
      expect(list(other)).toBe(`sha-${COMMIT} nightly`);
    });

    const failures = [
      ["a 401", CRANE.unauthorized],
      ["a 500", CRANE.serverError],
      ["a network error", CRANE.network],
      ["an empty answer", CRANE.empty],
      ["an answer that is not a digest", CRANE.garbage],
    ];
    it.each([...failures, ...misread(headTag)])("fails and writes no tag list on %s to the head question", (_name, answer) => {
      const r = run({ crane: { [headRef]: answer }, responses: sameTree() });
      expect(r.status).not.toBe(0);
      expect(r.output).not.toContain("list=");
      expect(asked(r)).toEqual([`digest ${headRef}`]);
    });

    it.each([...failures, ...misread("preview")])("fails and writes no tag list on %s to the channel question", (_name, answer) => {
      const r = run({ crane: { [headRef]: CRANE.present, [chanRef()]: answer }, responses: sameTree() });
      expect(r.status).not.toBe(0);
      expect(r.output).not.toContain("list=");
      expect(asked(r)).toEqual([`digest ${headRef}`, `digest ${chanRef()}`]);
    });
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
