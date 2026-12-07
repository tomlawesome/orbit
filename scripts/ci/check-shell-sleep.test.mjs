/**
 * The shell-sleep checker, scripts/ci/check-shell-sleep.mjs (#2039 ruling v2,
 * section 6: the second half of the wall-clock guard).
 *
 * ESLint cannot see shell written inside a string, so this check does. In the
 * guarded test files (scripts/**\/*.test.mjs and test-support modules,
 * src/**\/*.test.ts, tests/**, web/tests/**, except tests/benchmarks/**) a
 * `sleep` command followed by anything but `infinity` is refused, except
 * inside the wait_for_path helper (scripts/test-wait.sh).
 *
 * Interface (from the spec's shape, like check-cosign-calls.mjs): `node
 * check-shell-sleep.mjs --root <dir>` (default the working directory) scans
 * the guarded files under the root, prints `file:line: reason` per problem
 * and exits 1, or exits 0 with nothing to print.
 *
 * Written from the specification before the checker existed. Drives the real
 * script with spawnSync against fixture repos in a scratch directory.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const checker = fileURLToPath(new URL("./check-shell-sleep.mjs", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "check-shell-sleep-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
function fixture(files) {
  const root = join(scratch, `repo-${counter++}`);
  mkdirSync(root, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  return root;
}
const run = (root) => spawnSync(process.execPath, [checker, "--root", root], { encoding: "utf8" });

function passes(files) {
  const r = run(fixture(files));
  expect(`${r.stdout}${r.stderr}`).toBe("");
  expect(r.status).toBe(0);
}
/** Exit 1 and a `file:line: reason` line for `file` (and `line` when given). */
function fails(files, file, line) {
  const r = run(fixture(files));
  const out = `${r.stdout}${r.stderr}`;
  expect(r.status, out).toBe(1);
  const esc = file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  expect(out).toMatch(new RegExp(`^${esc}:${line ?? "\\d+"}: \\S`, "m"));
}

const T = "tests/unit/example.test.mjs";

describe("the checker exists", () => {
  it("is a script file", () => {
    expect(existsSync(checker)).toBe(true);
  });
});

describe("refuses sleep followed by anything but infinity", () => {
  it("a whole number", () => {
    fails({ [T]: 'import { execSync } from "node:child_process";\nexecSync("sleep 1");\n' }, T, 2);
  });
  it("a fraction", () => {
    fails({ [T]: 'export const c = "sleep 0.2";\n' }, T, 1);
  });
  it("a variable or a suffix", () => {
    fails({ [T]: 'export const a = "sleep $n";\n' }, T, 1);
    fails({ [T]: 'export const b = "sleep 2s";\n' }, T, 1);
    fails({ [T]: 'export const c = "sleep ${secs}";\n' }, T, 1);
  });
  it("inside a longer shell script, with the right line", () => {
    const body = [
      "export const script = `",
      "  while true; do",
      "    test -e /tmp/x && break",
      "    sleep 1",
      "  done",
      "`;",
      "",
    ].join("\n");
    fails({ [T]: body }, T, 4);
  });
  it("after && ; or | in a one-line command, and inside bash -c", () => {
    fails({ [T]: 'export const a = "touch x && sleep 5";\n' }, T, 1);
    fails({ [T]: 'export const b = "echo hi; sleep 5; echo bye";\n' }, T, 1);
    fails({ [T]: "export const c = ['bash', '-c', 'echo ready; sleep 30'];\n" }, T, 1);
  });
  it("the argv form spawn/execFile", () => {
    fails({ [T]: 'spawn("sleep", ["1"]);\n' }, T, 1);
    fails({ [T]: "execFile('sleep', [String(n)]);\n" }, T, 1);
  });
  it("an absolute path to sleep", () => {
    fails({ [T]: 'export const a = "/bin/sleep 1";\n' }, T, 1);
    fails({ [T]: 'export const b = "/usr/bin/sleep 2";\n' }, T, 1);
  });
  it("command sleep", () => {
    fails({ [T]: 'export const a = "command sleep 1";\n' }, T, 1);
  });
  it("in .ts, .js and .mjs files under every guarded folder", () => {
    const code = 'export const c = "sleep 3";\n';
    fails({ "src/lib/example.test.ts": code }, "src/lib/example.test.ts", 1);
    fails({ "scripts/example.test.mjs": code }, "scripts/example.test.mjs", 1);
    fails({ "tests/support/helper.ts": code }, "tests/support/helper.ts", 1);
    fails({ "web/tests/rig/example.spec.js": code }, "web/tests/rig/example.spec.js", 1);
    fails({ "web/tests/other/example.spec.ts": code }, "web/tests/other/example.spec.ts", 1);
  });
  it("reports every offender, one line each", () => {
    const r = run(fixture({ [T]: 'export const a = "sleep 1";\nexport const b = "sleep 2";\n' }));
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toMatch(/:1: /);
    expect(r.stdout + r.stderr).toMatch(/:2: /);
  });
});

describe("allows what is not a wait", () => {
  it("sleep infinity", () => {
    passes({ [T]: 'export const a = "sleep infinity";\nexport const b = ["sh", "-c", "trap : TERM; sleep infinity"];\n' });
  });
  it("the argv form with infinity", () => {
    passes({ [T]: 'spawn("sleep", ["infinity"]);\nexport const a = "/bin/sleep infinity";\n' });
  });
  it("words that merely contain sleep", () => {
    passes({ [T]: 'export const a = "the sleeper asleep in sleepy hollow";\nexport const sleepMs = 5;\nexport const fn = () => sleepless();\nfunction sleepless() {}\n' });
  });
  it("files outside the guarded scope", () => {
    const code = 'export const c = "sleep 3";\n';
    passes({ "src/lib/example.ts": code, "web/src/lib/example.js": code, "docs/example.mjs": code });
  });
  it("tests/benchmarks", () => {
    passes({ "tests/benchmarks/example.mjs": 'export const c = "sleep 3";\n', "tests/benchmarks/deep/b.test.ts": 'export const c = "sleep 3";\n' });
  });
  it("the wait_for_path helper, scripts/test-wait.sh", () => {
    passes({ "scripts/test-wait.sh": "wait_for_path() {\n  while [ ! -e \"$1\" ]; do\n    sleep 0.05\n  done\n}\n" });
  });
  it("an empty tree", () => {
    passes({ "README.md": "nothing here\n" });
  });
});

describe("a quoted file path with a sleep is still scanned (no exemptions by name alone)", () => {
  it("an ordinary test-support file is not exempt just for being near the helper", () => {
    fails({ "scripts/test-wait.test.mjs": 'export const c = "sleep 1";\n' }, "scripts/test-wait.test.mjs", 1);
  });
});
