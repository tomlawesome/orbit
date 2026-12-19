import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { runInstall } from "./install-test-support.mjs";
import { installed, updateEnv } from "./install-update-1987-fixture.mjs";

// #2000: a completed rollback leaves a dated folder holding only update-added/
// (the files the update had added, moved aside). It is offered with the other old
// undo copies, never removed unasked, and no longer sits on the "not removed" line.
// The pattern is #1988 ruling H/R; the set-up is that of
// install.update-leftovers-1988.test.mjs (a healthy update run over a hand-made
// dated folder; the removal flag stands for a "yes", no flag for a "no").

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

describe("a folder left by a completed rollback is offered with the other old undo copies (#2000)", () => {
  const root = (dir) => join(dir, "orbit-install-backups");
  const NAME = "20250203T040506Z";
  const lines = (text) => text.replaceAll("\r", "").split("\n");
  const mentioning = (text, name = NAME) => lines(text).filter((line) => line.includes(`orbit-install-backups/${name}`));
  const notRemoved = (text, name = NAME) => mentioning(text, name).some((line) => /not removed/iu.test(line));
  const offered = (text, name = NAME) => mentioning(text, name).length > 0 && !notRemoved(text, name);
  const run = (dir, args = []) => runInstall(dir, updateEnv(), ["--plain", "--update", ...args]);

  /** What a completed rollback leaves: only update-added/ holding a moved-aside added file at a nested path. */
  function rolledBackFolder(dir, bytes = "an added file\n") {
    const path = join(root(dir), NAME);
    mkdirSync(join(path, "update-added", "docs"), { recursive: true, mode: 0o700 });
    writeFileSync(join(path, "update-added", "docs", "new.txt"), bytes, { mode: 0o600 });
    const when = new Date(Date.UTC(2025, 1, 3, 4, 5, 6));
    utimesSync(path, when, when);
    return path;
  }

  it("is listed with the others, not on the `not removed` line", () => {
    const dir = installed();
    const path = rolledBackFolder(dir);
    const result = run(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(offered(result.stderr), mentioning(result.stderr).join(" | ")).toBe(true);
    expect(existsSync(join(path, "update-added", "docs", "new.txt"))).toBe(true);
  });

  it("is listed with a size that counts the bytes inside update-added/", () => {
    const dir = installed();
    const path = rolledBackFolder(dir);
    writeFileSync(join(path, "update-added", "docs", "big.bin"), Buffer.alloc(3 * 1024 * 1024));
    const result = run(dir);
    expect(offered(result.stderr), mentioning(result.stderr).join(" | ")).toBe(true);
    expect(mentioning(result.stderr).some((line) => /\b[3-4](?:[.,]\d+)?\s?(?:M|MB|MiB)\b/u.test(line)), mentioning(result.stderr).join(" | ")).toBe(true);
  });

  it("is removed on yes (the removal flag)", () => {
    const dir = installed();
    const path = rolledBackFolder(dir);
    const result = run(dir, ["--remove-old-undo-copies"]);
    expect(result.status, result.stderr).toBe(0);
    expect(offered(result.stderr), mentioning(result.stderr).join(" | ")).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it("is kept on no (no flag, no terminal): listed, every file as it was", () => {
    const dir = installed();
    const path = rolledBackFolder(dir, "kept\n");
    const result = run(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(offered(result.stderr), mentioning(result.stderr).join(" | ")).toBe(true);
    expect(readFileSync(join(path, "update-added", "docs", "new.txt"), "utf8")).toBe("kept\n");
  });

  it("with a link inside update-added/: the `not removed` line, nothing removed", () => {
    const dir = installed();
    const path = rolledBackFolder(dir);
    symlinkSync(join(dir, ".env-orbit"), join(path, "update-added", "docs", "link"));
    const result = run(dir, ["--remove-old-undo-copies"]);
    expect(notRemoved(result.stderr), mentioning(result.stderr).join(" | ")).toBe(true);
    expect(existsSync(join(path, "update-added", "docs", "new.txt"))).toBe(true);
  });

  it("holding files/ and no record: still the `not removed` line, nothing removed", () => {
    const dir = installed();
    const path = join(root(dir), NAME);
    mkdirSync(join(path, "files"), { recursive: true, mode: 0o700 });
    writeFileSync(join(path, "files", ".env-orbit"), "APP_URL=https://orbit.example.test\n", { mode: 0o600 });
    const result = run(dir, ["--remove-old-undo-copies"]);
    expect(notRemoved(result.stderr), mentioning(result.stderr).join(" | ")).toBe(true);
    expect(existsSync(join(path, "files", ".env-orbit"))).toBe(true);
  });
});
