import { ESLint } from "eslint";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

/**
 * #1964 step 2: a lint ratchet on time waits in the rig specs. Fixed sleeps
 * and literal timeouts in web/tests/rig/** are reported; today's offenders are
 * recorded in eslint-suppressions.json (ESLint bulk suppressions) so the
 * count can only go down. These tests never touch the real suppressions file:
 * the ratchet runs use a temp copy and a probe file that is always removed.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ESLINT_BIN = join(ROOT, "node_modules/eslint/bin/eslint.js");
const RIG = "web/tests/rig";
const REAL_SUPPRESSIONS = join(ROOT, "eslint-suppressions.json");
const PROBE_REL = `${RIG}/zz-lint-probe-1964.js`;
const PROBE_ABS = join(ROOT, PROBE_REL);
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

describe("the suppressions ratchet (spec 4-7)", () => {
  let dir;

  const cleanup = () => {
    rmSync(PROBE_ABS, { force: true });
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  };
  afterEach(cleanup);

  function eslintCli(args) {
    const r = spawnSync(process.execPath, [ESLINT_BIN, ...args], { cwd: ROOT, encoding: "utf8", timeout: 110_000 });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  }

  /** Writes a probe with `n` page.waitForTimeout calls and a temp suppressions file listing `listed` of them. */
  function setup(n, listed) {
    dir = mkdtempSync(join(tmpdir(), "rig-lint-1964-"));
    const body = Array.from({ length: n }, () => "  await page.waitForTimeout(100);").join("\n");
    writeFileSync(PROBE_ABS, `export async function probe(page) {\n${body}\n}\n`);
    const loc = join(dir, "suppressions.json");
    const base = existsSync(REAL_SUPPRESSIONS) ? JSON.parse(readFileSync(REAL_SUPPRESSIONS, "utf8")) : {};
    if (listed > 0) base[PROBE_REL] = { [PROPS]: { count: listed } };
    writeFileSync(loc, JSON.stringify(base, null, 2));
    return loc;
  }

  it("names every current offender by file, rule and count in eslint-suppressions.json", () => {
    expect(existsSync(REAL_SUPPRESSIONS), "eslint-suppressions.json exists").toBe(true);
    const data = JSON.parse(readFileSync(REAL_SUPPRESSIONS, "utf8"));
    // #2039 widened the file to the other guarded test folders; this test
    // still holds the rig's own entries to the same shape.
    const files = Object.keys(data).filter((f) => f.startsWith(`${RIG}/`));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      for (const [rule, v] of Object.entries(data[f])) {
        expect([PROPS, SYNTAX], `${f} ${rule}`).toContain(rule);
        expect(v.count, `${f} ${rule}`).toBeGreaterThan(0);
      }
    }
  });

  it("passes on today's rig code", () => {
    const r = eslintCli([RIG]);
    expect(r.out).toBe("");
    expect(r.status).toBe(0);
  }, 120_000);

  it("fails on the first offender in an unlisted file", () => {
    const loc = setup(1, 0);
    const r = eslintCli([PROBE_REL, "--suppressions-location", loc]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(PROPS);
  }, 120_000);

  it("fails when a listed file gains one more offender", () => {
    const loc = setup(2, 1);
    const r = eslintCli([PROBE_REL, "--suppressions-location", loc]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(PROPS);
  }, 120_000);

  it("fails when a count goes down, until pruned", () => {
    const loc = setup(1, 2);
    const before = eslintCli([PROBE_REL, "--suppressions-location", loc]);
    expect(before.status).not.toBe(0);
    const prune = eslintCli([PROBE_REL, "--suppressions-location", loc, "--prune-suppressions"]);
    expect(prune.status).toBe(0);
    expect(JSON.parse(readFileSync(loc, "utf8"))[PROBE_REL]?.[PROPS]?.count).toBe(1);
    const after = eslintCli([PROBE_REL, "--suppressions-location", loc]);
    expect(after.status).toBe(0);
  }, 120_000);

  it("documents the rule, why and how to prune in the rig README", () => {
    const text = readFileSync(join(ROOT, RIG, "README.md"), "utf8");
    expect(text).toContain(PROPS);
    expect(text).toContain(SYNTAX);
    expect(text).toContain("--prune-suppressions");
    expect(text).toContain("eslint-suppressions.json");
  });
});
