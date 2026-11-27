import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { describe, expect, it } from "vitest";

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
