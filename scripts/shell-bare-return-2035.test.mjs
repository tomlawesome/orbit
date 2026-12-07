// #2035: a bare `return` (no argument) takes the status of the last command run before a trap began when it runs
// inside a trap handler, not the status of the command just run. So a function that can run under a trap must pass a
// status on explicitly (`return $?`, `|| return`), never by a bare `return` straight after a command.
//
// The rule, kept simple. A "bare return" is a line whose only word is `return` (an optional `;` or comment after it).
// It is flagged when the previous non-blank, non-comment line is a COMMAND, meaning anything that is not one of:
//   - an assignment-only line (`name=value`, `local name=value`, `declare|readonly|export name=value`, `name+=value`,
//     `name[i]=value`);
//   - a control line: one that opens or closes a block (`if`, `elif`, `else`, `then`, `for`, `while`, `until`, `do`,
//     `done`, `fi`, `case`, `esac`, `{`, `}`), ends in `then`, `do`, `else` or `{`, or is a case label (`pattern)`) or `;;`.
// A line continued with a trailing backslash is part of a command.
// Also flagged, wherever it stands: `|| return` or `&& return` with no argument (the end of the line, or `;`, `}` or a
// comment after it): under a trap `false || return` takes the pre-trap status too. `|| return $?` or `|| return 1` is fine.
//
// Flagged on purpose too: a bare return after a call that only reports (`add_finding ...`, `printf`, `note`): it is
// "safer explicit" (`return 0`), so the guard asks for it.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const BARE_RETURN = /^\s*return\s*(;\s*)?(#.*)?$/u;
const CONDITIONAL_BARE_RETURN = /(?:\|\||&&)\s*return\s*(?:;|\}|#.*|$)/u;
const BLANK_OR_COMMENT = /^\s*(#.*)?$/u;
const ASSIGNMENT_ONLY = /^\s*(?:(?:local|declare|readonly|export|typeset)(?:\s+-\w+)*\s+)?[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=.*$/u;
const CONTROL_LINE = /^\s*(?:if|elif|else|then|for|while|until|do|done|fi|case|esac|\{|\})\b.*$|^\s*(?:\{|\})\s*$|(?:\bthen|\bdo|\belse|\{)\s*(?:#.*)?$|^\s*[^\s()]+(?:\s*\|\s*[^\s()]+)*\)\s*(?:#.*)?$|;;\s*(?:#.*)?$/u;

/** [{ line, text, previous }] for every bare return whose previous significant line is a command. */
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
    if (at < 0) return;
    const previous = rows[at];
    if (ASSIGNMENT_ONLY.test(previous) || CONTROL_LINE.test(previous)) return;
    found.push({ line: index + 1, text: text.trim(), previous: previous.trim() });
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

const shipped = execFileSync("/usr/bin/git", ["-C", ROOT, "ls-files", "scripts/*.sh"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);

describe("no shipped shell script passes a status on by a bare `return` after a command (#2035)", () => {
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
