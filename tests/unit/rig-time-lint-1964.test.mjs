import { ESLint } from "eslint";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * #1964 step 2: a lint ratchet on time waits in the rig specs. Fixed sleeps
 * and literal timeouts in web/tests/rig/** are reported. Since #2039 chunk 15b
 * there is no suppressions file: the rules are absolute and a line that needs
 * one says why in an inline disable.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ESLINT_BIN = join(ROOT, "node_modules/eslint/bin/eslint.js");
const RIG = "web/tests/rig";
const PROPS = "no-restricted-properties";
const SYNTAX = "no-restricted-syntax";

const eslint = new ESLint({ cwd: ROOT });

async function ruleIds(code, relPath) {
  const [result] = await eslint.lintText(code, { filePath: join(ROOT, relPath) });
  return result.messages.map((m) => m.ruleId).filter((id) => id === PROPS || id === SYNTAX);
}

describe("rig time-wait rules (spec 1-3)", () => {
  beforeAll(async () => {
    await eslint.isPathIgnored("src/lib/install-orchestrator.ts");
  }, 30_000);

  const inRig = `${RIG}/example.spec.js`;

  it("reports page.waitForTimeout in the rig", async () => {
    expect(await ruleIds("export async function f(page) { await page.waitForTimeout(100); }\n", inRig)).toEqual([PROPS]);
  });

  it("reports test.setTimeout in the rig", async () => {
    expect(await ruleIds("import { test } from '@playwright/test';\ntest.setTimeout(60000);\n", inRig)).toEqual([PROPS]);
  });

  it("reports a bare setTimeout call in the rig", async () => {
    expect(await ruleIds("export const f = () => setTimeout(() => {}, 10);\n", inRig)).toEqual([SYNTAX]);
  });

  it("reports a timeout: number literal in the rig", async () => {
    expect(await ruleIds("export async function f(x) { await x.toBeVisible({ timeout: 5000 }); }\n", inRig)).toEqual([SYNTAX]);
  });

  it("allows a timeout: from a named constant", async () => {
    const code = "import { RIG_EXPECT_MS } from './a11y-support.js';\nexport async function f(x) { await x.toBeVisible({ timeout: RIG_EXPECT_MS }); }\n";
    expect(await ruleIds(code, inRig)).toEqual([]);
  });

  it("reports a timeout: set by arithmetic or sign of number literals", async () => {
    for (const value of ["1_000 * 60", "-1"]) {
      const code = `export async function f(x) { await x.go({ timeout: ${value} }); }\n`;
      expect(await ruleIds(code, inRig), value).toEqual([SYNTAX]);
    }
  });

  it("reports a quoted 'timeout' key with a number literal", async () => {
    expect(await ruleIds("export async function f(x) { await x.go({ 'timeout': 5000 }); }\n", inRig)).toEqual([SYNTAX]);
  });

  it("reports testInfo.setTimeout", async () => {
    expect(await ruleIds("export async function f(testInfo) { testInfo.setTimeout(90_000); }\n", inRig)).toEqual([PROPS]);
  });

  it("allows arithmetic on a named constant", async () => {
    const code = "import { RIG_TEST_MS } from './a11y-support.js';\nexport async function f(x) { await x.go({ timeout: RIG_TEST_MS * 2 }); }\n";
    expect(await ruleIds(code, inRig)).toEqual([]);
  });

  it("leaves files outside web/tests/rig alone", async () => {
    const code = [
      "import { test } from '@playwright/test';",
      "test.setTimeout(60000);",
      "export async function f(page, x) { await page.waitForTimeout(100); setTimeout(() => {}, 10); await x.go({ timeout: 5000 }); }",
      "",
    ].join("\n");
    // #2039: web/tests/other and tests/ are now guarded by the wall-clock
    // block, so this list is the folders still outside every guard.
    for (const path of ["web/src/lib/example.js", "scripts/example.mjs", "src/lib/example.ts"]) {
      expect(await ruleIds(code, path), path).toEqual([]);
    }
  });
});

describe("no suppressions (#2039 chunk 15b)", () => {
  it("passes on today's rig code with no suppressions file", () => {
    expect(existsSync(join(ROOT, "eslint-suppressions.json"))).toBe(false);
    const r = spawnSync(process.execPath, [ESLINT_BIN, RIG], { cwd: ROOT, encoding: "utf8", timeout: 110_000 });
    expect(`${r.stdout}${r.stderr}`).toBe("");
    expect(r.status).toBe(0);
  }, 120_000);

  it("documents the rules and the inline escape in the rig README", () => {
    const text = readFileSync(join(ROOT, RIG, "README.md"), "utf8");
    expect(text).toContain(PROPS);
    expect(text).toContain(SYNTAX);
    expect(text).toContain("eslint-disable-next-line");
    expect(text).not.toContain("--prune-suppressions");
  });
});
