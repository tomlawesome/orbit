import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// #1994: a veil fade timer left pending when a unit-test file ends fires after
// the file's window is gone. One shared setup file, listed in the `default`
// project's setupFiles, drops the veil after every test, so no test file needs
// its own call. These are text checks on the repository; the behaviour itself
// is pinned by tests/unit/v19-tour-veil-shared-teardown-1994.test.mjs.

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (path) => readFileSync(join(ROOT, path), "utf8");

/** The paths named in the `default` project's `setupFiles` array. */
function defaultSetupFiles() {
  const config = read("vitest.config.ts");
  const start = config.search(/name:\s*["']default["']/u);
  expect(start, "the default project is in vitest.config.ts").toBeGreaterThanOrEqual(0);
  const rest = config.slice(start);
  const found = /setupFiles:\s*\[([^\]]*)\]/u.exec(rest);
  expect(found, "the default project lists setupFiles").not.toBeNull();
  return [...found[1].matchAll(/["']([^"']+)["']/gu)].map((m) => m[1].replace(/^\.\//u, ""));
}

/** Every text source file under a directory, as repository-relative paths. */
function sourcesUnder(dir) {
  const out = [];
  for (const name of readdirSync(join(ROOT, dir))) {
    const rel = `${dir}/${name}`;
    if (statSync(join(ROOT, rel)).isDirectory()) out.push(...sourcesUnder(rel));
    else if (/\.(?:mjs|js|ts|cjs|mts|svelte)$/u.test(name)) out.push(rel);
  }
  return out;
}

describe("one shared teardown drops the veil after every test (#1994)", () => {
  it("exactly one default-project setup file drops the veil, from tests/support, after each test and only where there is a window", () => {
    const setup = defaultSetupFiles();
    const droppers = setup.filter((path) => existsSync(join(ROOT, path)) && read(path).includes("dropVeil"));
    expect(droppers).toHaveLength(1);
    const [path] = droppers;
    expect(path.split(sep).join("/").startsWith("tests/support/")).toBe(true);
    const text = read(path);
    expect(text).toContain("afterEach");
    expect(text).toMatch(/typeof\s+window/u);
  });

  it("the vocabulary test no longer drops the veil itself", () => {
    expect(read("tests/unit/v19-tour-vocabulary.test.mjs")).not.toContain("dropVeil");
  });

  it("no unit test but the veil's own calls dropVeil( directly", () => {
    const own = "tests/unit/v19-tour-veil.test.mjs";
    const callers = sourcesUnder("tests/unit")
      .filter((path) => path !== own)
      .filter((path) => read(path).includes("dropVeil("));
    expect(callers).toEqual([]);
  });

  it("the veil still exports dropVeil and hideVeil, and the fade is still 450ms", () => {
    const veil = read("web/src/lib/tour/veil.js");
    expect(veil).toMatch(/export\s+function\s+dropVeil\s*\(/u);
    expect(veil).toMatch(/export\s+function\s+hideVeil\s*\(/u);
    expect(veil).toMatch(/\bFADE_MS\s*=\s*450\b/u);
  });
});
