import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { runOwner } from "./repair-owner-fixtures.mjs";
import { privShims } from "./repair-priv-shims.mjs";
import { makeFixture, treeSnapshot } from "./repair-test-harness.mjs";

// #2023 (Repair side): a tombstone the installer left (`.orbit-repair-discard.<x>`,
// whole or part removed) is never read as an interrupted install, and the next
// confirmed --execute removes it, saying "an earlier run" (not "an earlier
// repair run": the installer can now leave one). Written from the specification
// alone, before the change. Only the removal line's wording is new; the rest is
// Repair's unchanged behaviour (#1876).

vi.setConfig({ testTimeout: 90_000 });

const DISCARD = ".orbit-repair-discard.abc123";
const DONE = "execute action=restore-transaction resolves=staging-evidence-present result=done";
const RUNNING = { db: "running", app: "running" };
const discarded = (dir) => readdirSync(dir).filter((name) => name.startsWith(".orbit-repair-discard."));
const run = (targetDir, args = ["--execute", "--safe-only"]) => runOwner(targetDir, { shims: privShims(targetDir, { root: false }), state: { ...RUNNING }, args, input: "y\n", capSeconds: 60 });

/** What the installer's stopped removal leaves: a whole tombstone whose saved files differ from the live ones (so a restore from it would show), or one part removed. */
function leftBy(targetDir, shape) {
  const original = join(targetDir, DISCARD, "rollback", "original");
  mkdirSync(original, { recursive: true, mode: 0o700 });
  for (const dir of [join(targetDir, DISCARD), join(targetDir, DISCARD, "rollback"), original]) chmodSync(dir, 0o700);
  if (shape === "whole") {
    writeFileSync(join(targetDir, DISCARD, "committed"), "");
    writeFileSync(join(targetDir, DISCARD, "rollback", "original.whole"), "", { mode: 0o600 });
    writeFileSync(join(original, ".env-orbit"), "APP_URL=https://orbit.old-good-state.internal\nCOMPOSE_PROJECT_NAME=repairtest\n", { mode: 0o600 });
    writeFileSync(join(original, "docker-compose.yml"), "services:\n  orbit-app:\n    image: old-good\n");
  } else {
    writeFileSync(join(original, "docker-compose.mail.yml"), "services: {}\n");
  }
}

describe.each(["whole", "part removed"])("a %s tombstone the installer left (#2023)", (shape) => {
  it("--check reads no staging evidence and leaves it exactly as it was", () => {
    const targetDir = makeFixture();
    leftBy(targetDir, shape);
    const before = treeSnapshot(targetDir);
    const result = run(targetDir, ["--check"]);
    expect(result.stdout + result.stderr).not.toContain("staging-evidence-present");
    expect(discarded(targetDir)).toEqual([DISCARD]);
    expect(treeSnapshot(targetDir)).toBe(before);
  });

  it("--execute restores nothing from it, removes it, and says `an earlier run` left it", () => {
    const targetDir = makeFixture();
    leftBy(targetDir, shape);
    const compose = readFileSync(join(targetDir, "docker-compose.yml"));
    const env = readFileSync(join(targetDir, ".env-orbit"));
    const result = run(targetDir);
    expect(result.stdout + result.stderr).not.toContain(DONE);
    expect(readFileSync(join(targetDir, "docker-compose.yml"))).toEqual(compose);
    expect(readFileSync(join(targetDir, ".env-orbit"))).toEqual(env);
    expect(discarded(targetDir)).toEqual([]);
    expect(result.stderr).toMatch(new RegExp(`removed (\\./)?${DISCARD.replaceAll(".", "\\.")}, which an earlier run left part removed`, "u"));
    expect(result.stderr).not.toContain("an earlier repair run");
  });
});
