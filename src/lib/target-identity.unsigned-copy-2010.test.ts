import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { TargetValidationRefusal, validateTarget } from "./target-identity";

// #2010: the engine's own refusal of a leftover staging folder in an existing
// deployment (reached by an install or configuration run, which install.sh
// does not screen). For a folder it names that is unmarked, holds
// rollback/original and has no rollback/original.whole, the Repair sentence is
// replaced; for a signed, unmarked folder it is unchanged. Written from the
// decision note on #2010 alone, before the change.

let targetDir: string;
beforeEach(() => {
  targetDir = mkdtempSync(join(tmpdir(), "orbit-target-identity-2010-"));
  writeFileSync(join(targetDir, ".env-orbit"), "APP_URL=https://example.invalid\n", { mode: 0o600 });
  writeFileSync(join(targetDir, "docker-compose.yml"), "services: {}\n");
  mkdirSync(join(targetDir, ".orbit-secrets"), { mode: 0o700 });
});
afterEach(() => {
  rmSync(targetDir, { recursive: true, force: true });
});

const STAGING = ".orbit-install-staging.abc123";
const HEAD = `A previous update was interrupted and left ${STAGING} behind in this deployment. If it holds a "committed" marker the update finished: remove it once you have confirmed the deployment is working.`;
const OLD_SENTENCE = `If it does not, run "bash scripts/repair.sh" to put the previous files back, then rerun.`;
const NEW_SENTENCE =
  "If it does not, and it holds no rollback/original.whole file, its copy of the previous files is not marked as whole and may be incomplete (an older release made such copies, and so does a run stopped just before the mark): do not run Repair on it. Move it out of this folder and rerun; to get a file back as it was, copy it by hand from its rollback/original.";

function staging({ original = true, sign = false, marker = false } = {}): string {
  const dir = join(targetDir, STAGING);
  mkdirSync(join(dir, "rollback"), { recursive: true, mode: 0o700 });
  if (original) {
    mkdirSync(join(dir, "rollback", "original"), { mode: 0o700 });
    writeFileSync(join(dir, "rollback", "original", ".env-orbit"), "APP_URL=https://example.invalid\n", { mode: 0o600 });
  }
  if (sign) writeFileSync(join(dir, "rollback", "original.whole"), "", { mode: 0o600 });
  if (marker) writeFileSync(join(dir, "committed"), "");
  return dir;
}
function refusal(): string {
  try {
    validateTarget(targetDir);
  } catch (error) {
    expect(error).toBeInstanceOf(TargetValidationRefusal);
    return (error as Error).message;
  }
  throw new Error("validateTarget did not refuse");
}

describe("the engine's refusal of a leftover staging folder names an unsigned copy (#2010)", () => {
  it("an unmarked folder holding rollback/original and no sign: the new sentence, not the Repair one", () => {
    staging();
    const message = refusal();
    expect(message).toBe(`${HEAD} ${NEW_SENTENCE}`);
    expect(message).not.toContain("scripts/repair.sh");
  });

  it("a signed, unmarked folder: the sentence is unchanged", () => {
    staging({ sign: true });
    expect(refusal()).toBe(`${HEAD} ${OLD_SENTENCE}`);
  });

  it("the refusal leaves the folder as it was", () => {
    const dir = staging();
    refusal();
    expect(readdirSync(join(dir, "rollback"))).toEqual(["original"]);
    expect(readdirSync(join(dir, "rollback", "original"))).toEqual([".env-orbit"]);
  });
});
