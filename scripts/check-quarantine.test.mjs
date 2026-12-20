import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_DEADLINE_MS, PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

/*
 * scripts/check-quarantine.mjs [root]: every `@quarantine` in a test file
 * under tests/e2e/ or web/tests/ must be on the reviewed list
 * tests/quarantine.txt, with the right count and an issue ref, because a
 * quarantined test is dropped from every merge gate.
 *
 * Playwright's own filter is the substring /@quarantine/ over titles and tags,
 * and its default testMatch is /\.(spec|test)\.(m|c)?[jt]sx?$/. So the check
 * counts every occurrence of the substring (comments, `@quarantined`,
 * `@quarantine-x` included) in every file that testMatch would run: it must
 * count at least what Playwright excludes.
 *
 * Each test builds its own fixture tree and runs the script as a black box.
 */
const script = fileURLToPath(new URL("./check-quarantine.mjs", import.meta.url));
const fixtures = [];

afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// files: { "relative/path": "contents" }. `list` is the contents of
// tests/quarantine.txt, or null for no list file at all.
function fixture(files, list) {
  const root = mkdtempSync(join(tmpdir(), "check-quarantine-"));
  fixtures.push(root);
  const put = (rel, body) => {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  };
  for (const [rel, body] of Object.entries(files)) put(rel, body);
  if (list !== null) put("tests/quarantine.txt", list);
  return root;
}

function run(root, extraEnv = {}) {
  const r = spawnSync("node", [script, root], {
    encoding: "utf8",
    timeout: PROCESS_DEADLINE_MS,
    killSignal: "SIGKILL",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...extraEnv },
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error };
}

const A = "tests/e2e/a.spec.ts";
const B = "web/tests/b.spec.ts";

const specA = `import { test } from "@playwright/test";
test("one", { tag: ["@quarantine"] }, async () => {});
test.describe("group", { tag: "@quarantine" }, () => {});
`;
const specB = `test("x @quarantine", async () => {});
`;

function expectFails(result, ...needles) {
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  for (const n of needles) expect(result.stderr).toContain(n);
}

describe("check-quarantine", () => {
  it("passes a clean tree and prints the summary", () => {
    const root = fixture(
      { [A]: specA, [B]: specB },
      `${A} 2 #1085 2099-01-01\n${B} 1 #1415 2099-01-01\n`,
    );
    const r = run(root);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 3 tags in 2 files, all listed");
    expect(r.stderr).toBe("");
  });

  it("counts tags on // comment lines", () => {
    const root = fixture(
      {
        [A]: `// test("x", { tag: "@quarantine" })\n    // @quarantine again\ntest("y", { tag: "@quarantine" }, () => {});\n`,
      },
      `${A} 3 #1 2099-01-01\n`,
    );
    const r = run(root);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 3 tags in 1 files, all listed");
  });

  it("counts tags on block-comment lines", () => {
    const root = fixture(
      {
        [A]: `/* @quarantine opens a block\n * @quarantine inside it\n   * @quarantine indented\n */\ntest("y", { tag: "@quarantine" }, () => {});\n`,
      },
      `${A} 4 #1 2099-01-01\n`,
    );
    const r = run(root);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 4 tags in 1 files, all listed");
  });

  it("counts @quarantine as a substring, not a whole word", () => {
    const root = fixture(
      {
        [A]: [
          `test("a", { tag: "@quarantined" }, () => {});`,
          `test("b", { tag: "@quarantine-x" }, () => {});`,
          `test("c", { tag: "@quarantine_y" }, () => {});`,
          `test("d", { tag: "@quarantine9" }, () => {});`,
          `test("e", { tag: "@quarantine" }, () => {});`,
          ``,
        ].join("\n"),
      },
      `${A} 5 #1 2099-01-01\n`,
    );
    const r = run(root);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 5 tags in 1 files, all listed");
  });

  it("counts each of @quarantined, @quarantine-x and @quarantine_y as one", () => {
    for (const word of ["@quarantined", "@quarantine-x", "@quarantine_y", "@quarantine9"]) {
      const root = fixture({ [A]: `test("a", { tag: "${word}" }, () => {});\n` }, `${A} 1 #1 2099-01-01\n`);
      const r = run(root);
      expect(r.status, word).toBe(0);
      expect(r.stdout.trim(), word).toBe("quarantine list: 1 tags in 1 files, all listed");
    }
  });

  it("counts every occurrence on one line", () => {
    const root = fixture({ [A]: `test("@quarantine a @quarantine", { tag: "@quarantine" }, () => {});\n` }, `${A} 3 #1 2099-01-01\n`);
    const r = run(root);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 3 tags in 1 files, all listed");
  });

  it("fails a file whose only tags are near-misses when it is not listed", () => {
    const root = fixture({ [A]: `test("a", { tag: "@quarantined" }, () => {});\n` }, `# nothing listed\n`);
    expectFails(run(root), A);
  });

  it("treats a file with only near-miss tags as having some", () => {
    const root = fixture(
      { [A]: `test("a", { tag: "@quarantined" }, () => {});\ntest("b", { tag: "@quarantine-x" }, () => {});\n` },
      `${A} 2 #1 2099-01-01\n`,
    );
    const r = run(root);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 2 tags in 1 files, all listed");
  });

  it("fails a tagged file that is not on the list", () => {
    const root = fixture({ [A]: specA, [B]: specB }, `${A} 2 #1085 2099-01-01\n`);
    const r = run(root);
    expectFails(r, B);
    expect(r.stderr).not.toContain(`${A}`);
  });

  it("fails when the listed count is too low, naming both numbers", () => {
    const root = fixture({ [A]: specA }, `${A} 1 #1085 2099-01-01\n`);
    const r = run(root);
    expectFails(r, A);
    expect(r.stderr).toMatch(/\b1\b/);
    expect(r.stderr).toMatch(/\b2\b/);
  });

  it("fails when the listed count is too high, naming both numbers", () => {
    const root = fixture({ [A]: specA }, `${A} 5 #1085 2099-01-01\n`);
    const r = run(root);
    expectFails(r, A);
    expect(r.stderr).toMatch(/\b5\b/);
    expect(r.stderr).toMatch(/\b2\b/);
  });

  it("fails a stale entry for a path that does not exist", () => {
    const root = fixture({ [A]: specA }, `${A} 2 #1085 2099-01-01\ntests/e2e/gone.spec.ts 1 #2 2099-01-01\n`);
    const r = run(root);
    expectFails(r, "tests/e2e/gone.spec.ts");
  });

  it("fails a stale entry for a listed file with zero tags", () => {
    const root = fixture(
      { [A]: specA, [B]: `test("clean", async () => {});\n` },
      `${A} 2 #1085 2099-01-01\n${B} 1 #2 2099-01-01\n`,
    );
    const r = run(root);
    expectFails(r, B);
  });

  it("fails an entry with no issue ref", () => {
    const root = fixture({ [A]: specA }, `${A} 2 2099-01-01\n`);
    expectFails(run(root), A, "needs an issue ref");
  });

  it("fails an entry whose issue ref is not of the form #123", () => {
    const root = fixture({ [A]: specA }, `${A} 2 issue-1085 2099-01-01\n`);
    expectFails(run(root), A, "needs an issue ref", "issue-1085");
  });

  it("fails a non-numeric count", () => {
    const root = fixture({ [A]: specA }, `${A} two #1085\n`);
    expectFails(run(root), A, "must be a positive whole number");
  });

  it("fails a missing count", () => {
    const root = fixture({ [A]: specA }, `${A} #1085 2099-01-01\n`);
    expectFails(run(root), A, "must be a positive whole number");
  });

  it("fails a zero count", () => {
    const root = fixture({ [A]: specA }, `${A} 0 #1085 2099-01-01\n`);
    expectFails(run(root), A, "must be a positive whole number");
  });

  it("fails the same path listed twice", () => {
    const root = fixture({ [A]: specA }, `${A} 2 #1085 2099-01-01\n${A} 2 #1415 2099-01-01\n`);
    expectFails(run(root), A);
  });

  it("fails when the list file is missing, naming tests/quarantine.txt", () => {
    const root = fixture({ [A]: specA }, null);
    expectFails(run(root), "tests/quarantine.txt");
  });

  it("ignores comment and blank lines in the list", () => {
    const root = fixture(
      { [A]: specA },
      `# reviewed list\n\n   \n# ${A} 99 #9 2099-01-01\n${A} 2 #1085 2099-01-01\n\n# end\n`,
    );
    const r = run(root);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 2 tags in 1 files, all listed");
  });

  it("ignores spec files outside tests/e2e and web/tests", () => {
    const root = fixture(
      {
        [A]: specA,
        "src/other.spec.ts": specA,
        "tests/unit/x.spec.ts": specA,
        "web/src/y.spec.ts": specA,
      },
      `${A} 2 #1085 2099-01-01\n`,
    );
    const r = run(root);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 2 tags in 1 files, all listed");
  });

  it("ignores non-code files, even inside tests/e2e and web/tests", () => {
    const root = fixture(
      {
        [A]: specA,
        "tests/e2e/notes.md": specA,
        "tests/e2e/data.json": specA,
        "tests/e2e/a.spec.json": specA,
        "tests/e2e/a.spec.ts.snap": specA,
        "web/tests/readme.txt": specA,
      },
      `${A} 2 #1085 2099-01-01\n`,
    );
    const r = run(root);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 2 tags in 1 files, all listed");
  });

  it("counts a helper that is not a spec or test file (helper.ts is now scanned)", () => {
    const root = fixture(
      { [A]: specA, "tests/e2e/helper.ts": specA, "web/tests/support.js": specA },
      `${A} 2 #1085 2099-01-01\ntests/e2e/helper.ts 2 #1086 2099-01-01\nweb/tests/support.js 2 #1087 2099-01-01\n`,
    );
    const r = run(root);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 6 tags in 3 files, all listed");
  });

  it("fails an unlisted helper exporting the tag, naming its path", () => {
    const helper = "tests/e2e/support/tags.ts";
    const root = fixture(
      { [A]: specA, [helper]: `export const QUARANTINE = "@quarantine";\n` },
      `${A} 2 #1085 2099-01-01\n`,
    );
    const r = run(root);
    expectFails(r, helper);
    expect(r.stderr).not.toContain(`${A}`);
  });

  it("passes a listed helper exporting the tag", () => {
    const helper = "tests/e2e/support/tags.ts";
    const root = fixture({ [helper]: `export const QUARANTINE = "@quarantine";\n` }, `${helper} 1 #1 2099-01-01\n`);
    const r = run(root);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 1 tags in 1 files, all listed");
  });

  it("scans every code extension, not only spec and test files", () => {
    const exts = ["js", "ts", "mjs", "cjs", "jsx", "tsx", "mts", "cts"];
    const files = Object.fromEntries(exts.map((e) => [`web/tests/support/h.${e}`, specB]));
    const root = fixture(files, exts.map((e, i) => `web/tests/support/h.${e} 1 #${i + 1} 2099-01-01`).join("\n") + "\n");
    const r = run(root);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(`quarantine list: ${exts.length} tags in ${exts.length} files, all listed`);
  });

  it("counts @quarantine case-insensitively", () => {
    const root = fixture(
      { [A]: `test("a", { tag: "@QUARANTINE" }, () => {});\ntest("b", { tag: "@Quarantine" }, () => {});\n` },
      `${A} 2 #1 2099-01-01\n`,
    );
    const r = run(root);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 2 tags in 1 files, all listed");
  });

  it("fails an unlisted file whose only tag is in capitals", () => {
    expectFails(run(fixture({ [A]: `test("a", { tag: "@QUARANTINE" }, () => {});\n` }, `# empty\n`)), A);
  });

  it("scans every file Playwright's default testMatch runs", () => {
    const names = [
      "a.test.ts",
      "a.spec.mts",
      "a.spec.cjs",
      "a.spec.tsx",
      "a.test.jsx",
      "a.test.cts",
      "a.spec.mjs",
      "a.test.js",
    ];
    const files = Object.fromEntries(names.map((n) => [`tests/e2e/${n}`, specB]));
    const root = fixture(files, names.map((n, i) => `tests/e2e/${n} 1 #${i + 1} 2099-01-01`).join("\n") + "\n");
    const r = run(root);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(`quarantine list: ${names.length} tags in ${names.length} files, all listed`);
  });

  it("fails an unlisted a.test.ts carrying a tag", () => {
    const f = "web/tests/a.test.ts";
    expectFails(run(fixture({ [f]: specB }, `# empty\n`)), f);
  });

  it("scans .spec.js and .spec.mjs files", () => {
    const js = "tests/e2e/c.spec.js";
    const mjs = "web/tests/d.spec.mjs";
    const root = fixture({ [js]: specB, [mjs]: specB }, `${js} 1 #1 2099-01-01\n${mjs} 1 #2 2099-01-01\n`);
    const r = run(root);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 2 tags in 2 files, all listed");
  });

  it("scans nested directories", () => {
    const deep = "tests/e2e/one/two/three/deep.spec.ts";
    const deepWeb = "web/tests/a/b/deep.spec.ts";
    const root = fixture({ [deep]: specB, [deepWeb]: specB }, `${deep} 1 #1 2099-01-01\n${deepWeb} 1 #2 2099-01-01\n`);
    const r = run(root);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 2 tags in 2 files, all listed");
  });

  it("fails a nested tagged file that is not listed", () => {
    const deep = "tests/e2e/one/two/deep.spec.ts";
    const root = fixture({ [deep]: specB }, `# empty\n`);
    expectFails(run(root), deep);
  });

  it("accepts several comma-separated issue refs and trailing free text", () => {
    const root = fixture(
      { [A]: specA },
      `${A} 2 #1085,#1415 2099-01-01 flaky on the shared runner, see thread\n`,
    );
    const r = run(root);
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 2 tags in 1 files, all listed");
  });

  it("reports one stderr line per problem", () => {
    // Four problems: A and B tagged but unlisted, one stale entry, one bad count.
    const root = fixture(
      { [A]: specA, [B]: specB },
      `tests/e2e/gone.spec.ts 1 #2 2099-01-01\ntests/e2e/c.spec.ts two #3\n`,
    );
    const r = run(root);
    expectFails(r, A, B, "tests/e2e/gone.spec.ts", "tests/e2e/c.spec.ts");
    const lines = r.stderr.split("\n").filter((l) => l.trim() !== "");
    expect(lines).toHaveLength(4);
    for (const p of [A, B, "tests/e2e/gone.spec.ts", "tests/e2e/c.spec.ts"]) {
      expect(lines.filter((l) => l.includes(p))).toHaveLength(1);
    }
  });
});

/*
 * #1744: an entry is `<path> <tag count> <#issue> <review YYYY-MM-DD> [note]`.
 * The check refuses an entry with no review date, a malformed one, or one
 * before today (UTC). A date equal to today is still in date.
 *
 * Contract for the builder: the script reads today's UTC date from the env var
 * QUARANTINE_TODAY (YYYY-MM-DD) when set, and from the clock otherwise. The
 * cases below that use a fixed past or future year need no env var.
 */
describe("check-quarantine review dates (#1744)", () => {
  const entry = (date) => `${A} 2 #1085${date === undefined ? "" : ` ${date}`}\n`;

  it("refuses an entry with no review date, naming the path", () => {
    expectFails(run(fixture({ [A]: specA }, entry())), A, "review");
  });

  // Impossible days use a future year, so only calendar validation can refuse
  // them: a past date would be refused as past whether or not the day exists.
  it.each(["2099-13-01", "2099-02-30", "2099-04-31", "26-11-21", "2026/11/21", "21-11-2026", "soon", "2026-1-5"])(
    "refuses the malformed review date %s",
    (date) => {
      expectFails(run(fixture({ [A]: specA }, entry(date))), A, date);
    },
  );

  it("refuses a past review date, naming the path and the date", () => {
    expectFails(run(fixture({ [A]: specA }, entry("2000-01-01"))), A, "2000-01-01");
  });

  it("accepts a future review date", () => {
    const r = run(fixture({ [A]: specA }, entry("2099-12-31")));
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("quarantine list: 2 tags in 1 files, all listed");
  });

  it("accepts several issue refs and a trailing note after the date", () => {
    const r = run(fixture({ [A]: specA }, `${A} 2 #1085,#1415 2099-12-31 flaky on webkit\n`));
    expect(r.status).toBe(0);
  });

  it("accepts a date equal to today or after it, and refuses one before it (QUARANTINE_TODAY)", () => {
    const root = fixture({ [A]: specA }, entry("2030-06-15"));
    expect(run(root, { QUARANTINE_TODAY: "2030-06-15" }).status).toBe(0);
    expect(run(root, { QUARANTINE_TODAY: "2030-06-14" }).status).toBe(0);
    expectFails(run(root, { QUARANTINE_TODAY: "2030-06-16" }), A, "2030-06-15");
  });

  it("refuses a missing date even when the count and issue are right", () => {
    const r = run(fixture({ [A]: specA }, entry()), { QUARANTINE_TODAY: "2030-06-15" });
    expectFails(r, A);
  });

  it.each(["soon", "2030-13-01", "2030-02-30", "2030-04-31", "2030-6-5"])("exits 2 with a message on QUARANTINE_TODAY=%j", (today) => {
    const r = run(fixture({ [A]: specA }, entry("2099-01-01")), { QUARANTINE_TODAY: today });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("QUARANTINE_TODAY");
  });
});
