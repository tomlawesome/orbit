// #2035: a bare `return` (no argument) takes the status of the last command run before a trap began when it runs
// inside a trap handler, not the status of the command just run. So a function that can run under a trap must pass a
// status on explicitly (`return $?`, `return 0`, `|| return $?`), never by a bare `return`.
//
// The rule. A "bare return" is a line whose only word is `return` (an optional `;` or comment after it). It is flagged
// wherever it stands: after a command, an assignment, a block line (`fi`, `done`, `esac`, `}`), as the first line of a
// branch or case, or as a function's first line. Under a trap each of those returns the pre-trap status (audit F L-F1,
// #2070: the earlier rule let a bare return after an assignment or a block line through).
// Also flagged, wherever it stands: `|| return` or `&& return` with no argument (the end of the line, or `;`, `}` or a
// comment after it): under a trap `false || return` takes the pre-trap status too. `|| return $?` or `|| return 1` is fine.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const BARE_RETURN = /^\s*return\s*(;\s*)?(#.*)?$/u;
const CONDITIONAL_BARE_RETURN = /(?:\|\||&&)\s*return\s*(?:;|\}|#.*|$)/u;
const BLANK_OR_COMMENT = /^\s*(#.*)?$/u;

/** [{ line, text, previous }] for every bare return, with the significant line before it (for the message). */
export function bareReturnsAfterCommands(source) {
  const rows = source.split("\n");
  const found = [];
  rows.forEach((text, index) => {
    if (CONDITIONAL_BARE_RETURN.test(text)) {
      found.push({ line: index + 1, text: text.trim(), previous: "(the same line)" });
      return;
    }
    if (!BARE_RETURN.test(text)) return;
    let at = index - 1;
    while (at >= 0 && BLANK_OR_COMMENT.test(rows[at])) at -= 1;
    found.push({ line: index + 1, text: text.trim(), previous: at < 0 ? "(the start of the file)" : rows[at].trim() });
  });
  return found;
}

describe("the guard's own rule", () => {
  it.each([
    ["a command", "f() {\n  true\n  return\n}\n", 1],
    ["a command inside an if", "f() {\n  if x; then\n    docker ps\n    return\n  fi\n}\n", 1],
    ["a command with a continued line", "f() {\n  run a \\\n    b\n  return\n}\n", 1],
    ["a command, a comment between", "f() {\n  true\n  # note\n\n  return\n}\n", 1],
    ["a reporting call", "f() {\n  add_finding a b fail\n  return\n}\n", 1],
    ["an assignment", "f() {\n  result=missing\n  return\n}\n", 1],
    ["a local assignment", "f() {\n  local x=1\n  return\n}\n", 1],
    ["the start of a branch", "f() {\n  if x; then\n    return\n  fi\n}\n", 1],
    ["a case label", "f() {\n  case $x in\n    a)\n      return\n      ;;\n  esac\n}\n", 1],
    ["`fi`", "f() {\n  if x; then\n    true\n  fi\n  return\n}\n", 1],
    ["`done`", "f() {\n  for i in a; do\n    true\n  done\n  return\n}\n", 1],
    ["`esac`", "f() {\n  case $x in\n    a) true ;;\n  esac\n  return\n}\n", 1],
    ["`else`", "f() {\n  if x; then\n    true\n  else\n    return\n  fi\n}\n", 1],
    ["a function's first line", "f() {\n  return\n}\n", 1],
    ["`return \"$rc\"` after a command", "f() {\n  true\n  return \"$rc\"\n}\n", 0],
    ["`returned=1` then `return 0`", "f() {\n  returned=1\n  return 0\n}\n", 0],
    ["`echo return`", "f() {\n  echo return\n}\n", 0],
    ["an explicit status", "f() {\n  true\n  return $?\n}\n", 0],
    ["an explicit zero", "f() {\n  true\n  return 0\n}\n", 0],
    ["`|| return $?` on the command's own line", "f() {\n  true || return $?\n}\n", 0],
    ["`|| return 1`", "f() {\n  true || return 1\n}\n", 0],
    ["`|| return` at the end of the line", "f() {\n  false || return\n}\n", 1],
    ["`&& return` at the end of the line", "f() {\n  true && return\n}\n", 1],
    ["`|| return;` before a semicolon", "f() {\n  false || return; x\n}\n", 1],
    ["`|| return` before a comment", "f() {\n  false || return # why\n}\n", 1],
  ])("%s: %i flagged", (_label, source, count) => {
    expect(bareReturnsAfterCommands(source)).toHaveLength(count);
  });
});

// chunk-inputs: scripts/**/*.sh
// Not the test fixtures: release-record.sh there is agent-infra's file, copied
// unchanged and never shipped (#2160); its bare returns are inside awk programs.
const shipped = execFileSync("/usr/bin/git", ["-C", ROOT, "ls-files", "scripts/*.sh"], { encoding: "utf8" })
  .split("\n")
  .filter((file) => file !== "" && !file.startsWith("scripts/test-support/fixtures/"));

describe("no shipped shell script passes a status on by a bare `return` (#2035)", () => {
  it("finds the shell scripts", () => {
    expect(shipped).toContain("scripts/install.sh");
    expect(shipped).toContain("scripts/repair.sh");
  });

  it.each(shipped)("%s", (file) => {
    const found = bareReturnsAfterCommands(readFileSync(join(ROOT, file), "utf8"));
    expect(
      found.map((row) => `${file}:${row.line}: \`${row.text}\` follows \`${row.previous}\`; write \`return $?\` (or \`|| return\`, or \`return 0\`)`),
      "a bare return in a trap handler takes the status from before the trap began",
    ).toEqual([]);
  });
});
