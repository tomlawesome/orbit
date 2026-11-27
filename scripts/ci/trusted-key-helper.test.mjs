import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { repoRoot, sourcedFiles } from "../test-support/sourced-files.mjs";

/*
 * #1231, amendment C: the rule "which public key is trusted" lives in one
 * sourced helper under scripts/ci/, used by verify-validation-evidence.sh,
 * verify-release-manifest.sh and carry-previous-release.sh. The rule itself is
 * driven through each of the three (their own test files); this file states
 * only that it is one place. The helper's file name is not fixed here: it is
 * the file all three source that holds the rehearsal key rule.
 */
const USERS = ["verify-validation-evidence.sh", "verify-release-manifest.sh", "carry-previous-release.sh"].map((name) =>
  join(repoRoot, "scripts", "ci", name),
);
const text = (file) => readFileSync(file, "utf8");
const common = () => {
  const lists = USERS.map((script) => new Set(sourcedFiles(script)));
  return [...lists[0]].filter((file) => lists.every((list) => list.has(file)) && text(file).includes("ORBIT_REHEARSAL_PUBLIC_KEY"));
};

describe("the one helper that decides the trusted key (#1231)", () => {
  it("is a single file under scripts/ci/ that all three scripts source", () => {
    const found = common();
    expect(found, "no file sourced by all three holds the rehearsal key rule").toHaveLength(1);
    expect(dirname(found[0])).toBe(join(repoRoot, "scripts", "ci"));
  });

  it("holds the whole rule: the refused COSIGN_PUBLIC_KEY, the flag, the push refusal and the doc it points at", () => {
    const helper = text(common()[0]);
    for (const needle of ["COSIGN_PUBLIC_KEY", "ORBIT_PUBLISH_REHEARSAL", "ORBIT_REHEARSAL_PUBLIC_KEY", "CI_PIPELINE_SOURCE", "docs/releasing.md"]) {
      expect(helper, needle).toContain(needle);
    }
  });

  it("is not copied into the three scripts: none decides the rehearsal rule itself", () => {
    for (const script of USERS) {
      expect(text(script), relative(repoRoot, script)).not.toContain("ORBIT_REHEARSAL_PUBLIC_KEY=");
      expect(text(script), relative(repoRoot, script)).not.toContain('CI_PIPELINE_SOURCE:-}" == "push"');
    }
  });

  it("is reached by carry-previous-release.sh's verifier call as an argument: --retired-key, and no COSIGN_PUBLIC_KEY", () => {
    const carry = text(join(repoRoot, "scripts", "ci", "carry-previous-release.sh"));
    expect(carry).toContain("--retired-key");
    expect(carry).not.toContain("COSIGN_PUBLIC_KEY");
  });

  it("is also what promote-stable.sh's verifier call goes through, not a rule of its own", () => {
    const promote = text(join(repoRoot, "scripts", "ci", "promote-stable.sh"));
    expect(promote).not.toContain("ORBIT_REHEARSAL_PUBLIC_KEY");
    expect(promote).not.toContain("COSIGN_PUBLIC_KEY");
  });
});

/*
 * #1231 amendment 2, F: the rehearsal key is trusted in merge request pipelines
 * only. The helper is an allow-list: the flag with a rehearsal key is honoured
 * only when CI_PIPELINE_SOURCE is exactly `merge_request_event`. With the flag
 * set, an unset or empty source, `push`, `schedule`, `web` and `api` (and any
 * other value) are refused. Driven directly: bash sources the helper, calls
 * resolve_trusted_key once, and what it set is read back.
 */
describe("the rehearsal key is trusted in merge request pipelines only (#1231 amendment 2 F)", () => {
  const roots = [];
  afterEach(() => {
    while (roots.length > 0) rmSync(roots.pop(), { recursive: true, force: true });
  });

  // A repository root with a committed cosign.pub, and a rehearsal key outside it.
  // `source` undefined leaves CI_PIPELINE_SOURCE unset; `flag` and `rehearsalKey` say what the rehearsal variables are.
  const resolve = (options = {}) => {
    const { source, rehearsalKey = true } = options;
    // An explicit `flag: undefined` means the flag is unset. A default in the parameter list would turn it back into "true".
    const flag = "flag" in options ? options.flag : "true";
    const root = mkdtempSync(join(tmpdir(), "trusted-key-"));
    roots.push(root);
    mkdirSync(join(root, "repo"));
    mkdirSync(join(root, "rehearsal"));
    const committed = join(root, "repo", "cosign.pub");
    const rehearsal = join(root, "rehearsal", "cosign.pub");
    writeFileSync(committed, "committed-placeholder-key\n");
    writeFileSync(rehearsal, "rehearsal-placeholder-key\n");
    const script = [
      `source '${common()[0]}'`,
      `if resolve_trusted_key '${join(root, "repo")}'; then echo "result=trusted"; else echo "result=refused"; fi`,
      'printf "key=%s\\n" "$trusted_key"',
      'printf "refusal=%s\\n" "$trusted_key_refusal"',
    ].join("\n");
    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      timeout: 30_000,
      env: {
        PATH: process.env.PATH,
        ...(flag === undefined ? {} : { ORBIT_PUBLISH_REHEARSAL: flag }),
        ...(rehearsalKey ? { ORBIT_REHEARSAL_PUBLIC_KEY: rehearsal } : {}),
        ...(source === undefined ? {} : { CI_PIPELINE_SOURCE: source }),
      },
    });
    expect(result.error, result.stderr).toBeUndefined();
    const read = (name) => new RegExp(`^${name}=(.*)$`, "mu").exec(result.stdout)?.[1];
    return { trusted: read("result") === "trusted", key: read("key"), refusal: read("refusal"), committed, rehearsal };
  };

  it("honours the flag with a rehearsal key in a merge request pipeline: that key is the trusted one", () => {
    const r = resolve({ source: "merge_request_event" });
    expect(r.trusted, r.refusal).toBe(true);
    expect(r.key).toBe(r.rehearsal);
  });

  // `undefined` is the pipeline source GitHub's workflows have: none at all.
  for (const source of [undefined, "", "push", "schedule", "web", "api", "trigger", "pipeline", "external", "merge_request_event2", "Merge_Request_Event"]) {
    it(`refuses the flag with a rehearsal key when CI_PIPELINE_SOURCE is ${source === undefined ? "unset" : JSON.stringify(source)}`, () => {
      const r = resolve({ source });
      expect(r.trusted).toBe(false);
      expect(r.key).toBe("");
      expect(r.refusal).toContain("ORBIT_PUBLISH_REHEARSAL");
    });
  }

  it("still trusts the committed cosign.pub with no flag and no rehearsal key, whatever the pipeline source", () => {
    for (const source of [undefined, "", "push", "schedule", "web", "api", "merge_request_event"]) {
      const r = resolve({ source, flag: undefined, rehearsalKey: false });
      expect(r.trusted, `source ${JSON.stringify(source)}: ${r.refusal}`).toBe(true);
      expect(r.key).toBe(r.committed);
    }
  });

  it("still refuses the flag without a rehearsal key, and a rehearsal key without the flag, in a merge request pipeline", () => {
    expect(resolve({ source: "merge_request_event", rehearsalKey: false }).trusted).toBe(false);
    for (const flag of [undefined, "", "false", "1"]) expect(resolve({ source: "merge_request_event", flag }).trusted, `flag ${flag}`).toBe(false);
  });
});
