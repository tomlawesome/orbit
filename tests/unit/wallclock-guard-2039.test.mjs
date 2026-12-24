import { ESLint } from "eslint";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * #2039 (ruling v2, section 6): the wall-clock regression guard. ESLint core
 * rules (no-restricted-syntax / no-restricted-properties), absolute: no
 * suppressions file and no shell-check baseline (chunk 15b). Written from the spec before the rules existed.
 *
 * The rules are exercised through ESLint's API on small inline samples with
 * the project config (never by reading the config text), the way
 * rig-time-lint-1964.test.mjs does it. Which of the two core rules reports a
 * pattern is the builder's choice, so a sample is judged by "any problem
 * reported" (or none), not by rule id.
 *
 * Scope: scripts/**\/*.test.mjs and test-support modules, src/**\/*.test.ts,
 * tests/**, web/tests/**, except tests/benchmarks/**. Not looked at: per-test
 * timeouts, vi.setConfig, `timeout:` properties elsewhere, test.setTimeout.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ESLINT_BIN = join(ROOT, "node_modules/eslint/bin/eslint.js");
const eslint = new ESLint({ cwd: ROOT });

async function problems(code, relPath) {
  const [result] = await eslint.lintText(code, { filePath: join(ROOT, relPath) });
  return result.messages;
}

/* The first lint loads ESLint's plugins and the project config. Done here, so no test's own limit pays for it (#2146). */
await problems("export {};\n", "tests/support/example-support.ts");

const IN_SCOPE = [
  "tests/unit/example.test.mjs",
  "tests/support/example-support.ts",
  "web/tests/other/example.spec.ts",
  "src/lib/example.test.ts",
  "scripts/example.test.mjs",
];

/** A snippet wrapped so nothing in it trips an unrelated rule. */
const fn = (body) => `export async function probe(page, vi, expect, started, end, x) {\n${body}\n  return [page, vi, expect, started, end, x];\n}\n`;

async function refused(body, paths = IN_SCOPE) {
  for (const p of paths) {
    const messages = await problems(fn(body), p);
    expect(messages.length, `${p}: ${body}`).toBeGreaterThan(0);
  }
}
async function allowed(body, paths = IN_SCOPE) {
  for (const p of paths) {
    const messages = await problems(fn(body), p);
    expect(messages.map((m) => `${m.ruleId}: ${m.message}`), `${p}: ${body}`).toEqual([]);
  }
}

describe("sleeps by name (spec 1, 2)", () => {
  it("refuses page.waitForTimeout", async () => {
    await refused("await page.waitForTimeout(100);");
  });
  it("refuses Atomics.wait", async () => {
    await refused("Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);");
  });
  it("refuses a call to setTimeout, setInterval or setImmediate by name", async () => {
    await refused("setTimeout(() => {}, 10);");
    await refused("setInterval(() => {}, 10);");
    await refused("setImmediate(() => {});");
    await refused("await new Promise((r) => setTimeout(r, 10));");
  });
  it("refuses a timer reached through globalThis", async () => {
    await refused("globalThis.setTimeout(() => {}, 10);");
    await refused("globalThis.setInterval(() => {}, 10);");
    await refused("await new Promise((r) => globalThis.setImmediate(r));");
  });
  it("refuses a timer function aliased or used as a value", async () => {
    await refused("const realSetTimeout = setTimeout; realSetTimeout(() => {}, 10);");
    await refused("const realSetTimeout = globalThis.setTimeout;");
    await refused("const later = (f) => schedule(f, setImmediate);");
    await refused("x(setInterval);");
    await refused("globalThis.setTimeout = x;");
  });
  it("refuses a timer reached through a quoted or template key", async () => {
    await refused('globalThis["setTimeout"](() => {}, 10);');
    await refused("globalThis['setInterval'](() => {}, 10);");
    await refused("globalThis[`setImmediate`](() => {});");
  });
  it("refuses a timer reached through window, self or global", async () => {
    for (const g of ["window", "self", "global"]) {
      await refused(`${g}.setTimeout(() => {}, 10);`);
      await refused(`${g}.setInterval(() => {}, 10);`);
      await refused(`${g}["setTimeout"](() => {}, 10);`);
      await refused(`const wait = ${g}.setTimeout;`);
    }
  });
  it("refuses a timer destructured out of a global object, renamed or not", async () => {
    await refused("const { setTimeout: wait } = globalThis; wait(() => {}, 10);");
    await refused("const { setInterval } = window;");
    await refused("const { a, setImmediate: later } = global;");
    await refused("let wait; ({ setTimeout: wait } = self);");
    await refused("const { 'setTimeout': wait } = globalThis;");
    await allowed("const { length } = globalThis; x(length);");
  });
  it("refuses an import of the node timers modules, named, aliased, namespace, dynamic or required", async () => {
    for (const code of [
      'import { setTimeout } from "node:timers/promises";\nexport const x = 1;\n',
      'import { setTimeout as sleep } from "timers/promises";\nexport const x = 1;\n',
      'import * as timers from "node:timers";\nexport const x = timers;\n',
      'import { scheduler } from "node:timers/promises";\nexport const x = scheduler;\n',
      'export const x = await import("node:timers/promises");\n',
      'const t = require("node:timers/promises");\nexport const x = t;\n',
    ]) {
      for (const p of IN_SCOPE) {
        expect((await problems(code, p)).length, `${p}: ${code}`).toBeGreaterThan(0);
      }
    }
  });
  it("does not refuse `typeof setTimeout`, which only asks whether it exists", async () => {
    await allowed('const has = typeof setTimeout === "function" && typeof setInterval !== "undefined"; x(has);');
  });
  it("allows the fake-timer APIs that name a timer as a string", async () => {
    await allowed("vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] }); vi.spyOn(globalThis, 'setTimeout'); await vi.advanceTimersByTimeAsync(10);");
  });
  it("refuses a sleep in a test-support module and under web/tests/rig", async () => {
    await refused("setTimeout(() => {}, 10);", ["tests/helpers/wait-support.mjs", "web/tests/rig/example.spec.js"]);
  });
});

describe("vi.waitFor / vi.waitUntil (spec 3)", () => {
  it("refuses a timeout option on vi.waitFor", async () => {
    await refused("await vi.waitFor(() => x(), { timeout: 2000 });");
  });
  it("refuses a timeout option on vi.waitUntil, even from a name", async () => {
    await refused("await vi.waitUntil(() => x(), { timeout: 2000 });");
    await refused("await vi.waitFor(() => x(), { interval: 10, timeout: WAIT_MS });");
  });
  it("refuses vi.waitFor and vi.waitUntil without a timeout: their own 1 s default is a limit", async () => {
    await refused("await vi.waitFor(() => x());");
    await refused("await vi.waitFor(() => x(), { interval: 10 });");
    await refused("await vi.waitUntil(() => x());");
  });
  it("names until() in the message", async () => {
    const messages = await problems(fn("await vi.waitFor(() => x());"), "src/lib/example.test.ts");
    expect(messages.map((m) => m.message)).toContain("vi.waitFor/vi.waitUntil end after their own 1 s default; wait with until() from scripts/test-wait.mjs, which has no limit of its own (#2039)");
  });
});

describe("clock reads that measure or wait (spec 4)", () => {
  const clocks = ["Date.now()", "performance.now()", "process.hrtime()"];

  it("refuses a clock read in the test of while, for, do-while and if", async () => {
    for (const c of clocks) {
      await refused(`while (${c} < end) { x(); }`);
      await refused(`for (let i = 0; ${c} < end; i++) { x(i); }`);
      await refused(`do { x(); } while (${c} < end);`);
      await refused(`if (${c} > end) { x(); }`);
    }
  });
  it("refuses process.hrtime.bigint() in a loop test", async () => {
    await refused("while (process.hrtime.bigint() < end) { x(); }");
  });
  it("refuses a clock read inside an expect(...) chain", async () => {
    for (const c of clocks) {
      await refused(`expect(${c}).toBeGreaterThan(end);`);
      await refused(`expect(${c} < end).toBe(true);`);
    }
  });
  it("refuses a clock read minus a variable, however it is read", async () => {
    await refused("const took = Date.now() - started; x(took);");
    await refused("const took = performance.now() - started; x(took);");
    await refused("const took = process.hrtime.bigint() - started; x(took);");
  });
  it("still refuses a subtraction of a variable inside an if body", async () => {
    await refused("if (x) { const took = Date.now() - started; x(took); }");
  });
  it("allows a subtraction of an UPPER_CASE constant or a number", async () => {
    await allowed("const since = Date.now() - HOUR_MS; x(since);");
    await allowed("const since = Date.now() - 5; x(since);");
    await allowed("const since = Date.now() - 86_400_000; x(since);");
  });
  it("allows a clock read that only makes data", async () => {
    await allowed("const at = Date.now(); x({ at, made: Date.now() });");
    await allowed("x({ createdAt: Date.now() });");
  });
  it("allows a clock read inside an if body (not its test)", async () => {
    await allowed("if (x) { const at = Date.now(); x(at); }");
    await allowed("while (x()) { const at = Date.now(); x(at); }");
  });
});

describe("what the guard leaves alone (spec: not looked at, allowed)", () => {
  it("does not look at per-test timeouts, vi.setConfig or other timeout: properties", async () => {
    const code = [
      "import { test, vi } from 'vitest';",
      "vi.setConfig({ testTimeout: 5000 });",
      "test.setTimeout(60000);",
      "export const options = { timeout: 5000 };",
      "export const t = () => test('slow', { timeout: 30_000 }, () => {});",
      "export const e = async (loc) => loc.click({ timeout: 5000 });",
      "",
    ].join("\n");
    for (const p of ["tests/unit/example.test.mjs", "scripts/example.test.mjs"]) {
      const messages = await problems(code, p);
      expect(messages.map((m) => `${m.ruleId}: ${m.message}`), p).toEqual([]);
    }
  });
  it("allows fake-clock calls", async () => {
    await allowed("vi.useFakeTimers(); vi.advanceTimersByTime(1000); await vi.runAllTimersAsync(); vi.useRealTimers();");
    await allowed("await page.clock.install(); await page.clock.fastForward(1000); await page.clock.runFor(10);");
  });
  it("leaves benchmarks alone", async () => {
    const code = fn("const t0 = performance.now(); x(); x(performance.now() - t0); await new Promise((r) => setTimeout(r, 10)); await page.waitForTimeout(5);");
    expect(await problems(code, "tests/benchmarks/example.bench.mjs")).toEqual([]);
    expect(await problems(code, "tests/benchmarks/deep/example.test.ts")).toEqual([]);
  });
  it("leaves files outside the scope alone", async () => {
    const code = fn("await page.waitForTimeout(5); setTimeout(() => {}, 5); while (Date.now() < end) { x(); }");
    for (const p of ["src/lib/example.ts", "web/src/lib/example.js", "scripts/example.mjs"]) {
      expect(await problems(code, p), p).toEqual([]);
    }
  });
  it("allows the shared wait modules", async () => {
    const code = fn("await new Promise((r) => setTimeout(r, 10)); while (Date.now() - started < end) { x(); } Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);");
    for (const p of ["scripts/process-budget.mjs", "scripts/test-wait.mjs"]) {
      const messages = await problems(code, p);
      expect(messages.map((m) => `${m.ruleId}: ${m.message}`), p).toEqual([]);
    }
  });
  it("allows clock-support.js (the rig's own #1964 block is separate and stays)", async () => {
    // No bare setTimeout here: that one stays with the rig's #1964 block.
    const code = fn("while (Date.now() - started < end) { x(); } if (performance.now() > end) { x(); } Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1); await vi.waitFor(() => x(), { timeout: 5 });");
    const messages = await problems(code, "web/tests/rig/clock-support.js");
    expect(messages.filter((m) => !/#1964/.test(m.message)).map((m) => `${m.ruleId}: ${m.message}`)).toEqual([]);
  });
});

describe("a single line switched off with a written reason (spec)", () => {
  it("accepts eslint-disable-next-line with a reason", async () => {
    await allowed("// eslint-disable-next-line no-restricted-syntax -- waits for a real child process to exit\nsetTimeout(() => {}, 10);");
    await allowed("// eslint-disable-next-line no-restricted-properties -- the page runs a real video\nawait page.waitForTimeout(100);");
    await allowed("// eslint-disable-next-line -- timing is the thing under test\nconst took = Date.now() - started; x(took);");
  });
  it("refuses eslint-disable-next-line with no reason", async () => {
    await refused("// eslint-disable-next-line no-restricted-syntax\nsetTimeout(() => {}, 10);");
    await refused("// eslint-disable-next-line no-restricted-properties\nawait page.waitForTimeout(100);");
    await refused("// eslint-disable-next-line\nconst took = Date.now() - started; x(took);");
  });
  it("refuses a directive whose reason is empty", async () => {
    await refused("// eslint-disable-next-line no-restricted-syntax --\nsetTimeout(() => {}, 10);");
    await refused("// eslint-disable-next-line no-restricted-syntax --   \nsetTimeout(() => {}, 10);");
  });
  it("covers only the next line", async () => {
    const body = "// eslint-disable-next-line no-restricted-syntax -- one real wait\nsetTimeout(() => {}, 10);\nsetTimeout(() => {}, 20);";
    for (const p of IN_SCOPE) {
      const messages = await problems(fn(body), p);
      expect(messages.length, p).toBe(1);
      expect(messages[0].line, p).toBe(4);
    }
  });
});

describe("no ratchet: no suppressions and no baseline (chunk 15b)", () => {
  function eslintCli(args) {
    const r = spawnSync(process.execPath, [ESLINT_BIN, ...args], { cwd: ROOT, encoding: "utf8", timeout: 280_000 });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  }

  it("has no eslint suppressions file and no shell-sleep baseline", () => {
    expect(existsSync(join(ROOT, "eslint-suppressions.json"))).toBe(false);
    expect(existsSync(join(ROOT, "scripts/ci/check-shell-sleep-baseline.json"))).toBe(false);
  });

  it("names no suppression anywhere: lint config, package scripts, CI or the shell check", () => {
    for (const rel of ["eslint.config.mjs", "package.json", "scripts/ci/check-shell-sleep.mjs"]) {
      const text = readFileSync(join(ROOT, rel), "utf8");
      expect(text, rel).not.toMatch(/eslint-suppressions|--suppress-all|--prune-suppressions|--update-baseline|check-shell-sleep-baseline/u);
    }
  });

  it("fails on a first offender in any file, with no count to hide behind", () => {
    const dir = mkdtempSync(join(tmpdir(), "wallclock-2039-"));
    try {
      const rel = "tests/unit/zz-wallclock-probe-2039.mjs";
      writeFileSync(join(ROOT, rel), "export async function probe(page) {\n  await page.waitForTimeout(100);\n}\n");
      const r = eslintCli([rel]);
      expect(r.status).toBe(1);
      expect(r.out).toContain("no-restricted-properties");
    } finally {
      rmSync(join(ROOT, "tests/unit/zz-wallclock-probe-2039.mjs"), { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);

  // The whole tree is linted by the checks job's `pnpm lint` (eslint .); this is a small fixed sample of it.
  it("passes on today's code in a sample of the guarded folders", () => {
    const r = eslintCli(["tests/unit", "scripts/ci"]);
    expect(r.out).toBe("");
    expect(r.status).toBe(0);
  }, 300_000);
});
