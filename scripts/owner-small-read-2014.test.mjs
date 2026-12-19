import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// #2014 review: install.sh's update_read_small and repair.sh's read_small_file
// (`<file> <max>`) say they are false when the file is longer than <max>, holds a
// NUL, or cannot be read. Each function is sourced out of its script, as the
// #2010 Repair test does with awk, and run alone in bash. It prints the text it
// read on success.

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const MAX = 4096;
const HELPERS = [
  ["install.sh", "update_read_small", "update_small_text"],
  ["repair.sh", "read_small_file", "small_file_text"],
];

const dirs = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
});
function fileWith(content, mode = 0o600) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-small-read-2014-"));
  dirs.push(dir);
  const path = join(dir, "file");
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
  return path;
}

function call(script, name, variable, path) {
  const source = [
    "set -u",
    `eval "$(awk '/^${name}\\(\\) \\{/{p=1} p{print} p&&/^\\}/{exit}' "$SCRIPT")"`,
    `declare -F ${name} >/dev/null || { echo "${name} was not sourced" >&2; exit 99; }`,
    `${name} "$TARGET" ${MAX} || exit $?`,
    `printf '%s' "$${variable}"`,
  ].join("\n");
  return spawnSync("bash", ["-c", source], { env: { ...process.env, SCRIPT: join(scriptsDir, script), TARGET: path }, encoding: "utf8" });
}

describe.each(HELPERS)("#2014 review: %s %s <file> <max>", (script, name, variable) => {
  it.skipIf(process.getuid?.() === 0)("is false for a file it cannot read (mode 000)", () => {
    const path = fileWith("short text\n", 0o000);
    const result = call(script, name, variable, path);
    expect(result.status, `an unreadable file was read as ${JSON.stringify(result.stdout)}\n${result.stderr}`).not.toBe(0);
    expect(result.status).not.toBe(99);
  });

  it("is false for a file of max+1 bytes", () => {
    const result = call(script, name, variable, fileWith("x".repeat(MAX + 1)));
    expect(result.status, result.stderr).not.toBe(0);
    expect(result.status).not.toBe(99);
  });

  it("is true for a file of exactly max bytes, with its exact text", () => {
    const text = `${"a".repeat(MAX - 1)}\n`;
    const result = call(script, name, variable, fileWith(text));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(text);
  });
});
