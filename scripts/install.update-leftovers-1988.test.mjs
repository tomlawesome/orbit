import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { runInstall } from "./install-test-support.mjs";
import { installed, updateEnv } from "./install-update-1987-fixture.mjs";
import { NEW_IMAGE, datedFolders } from "./install-update-1988-fixture.mjs";

// #1988 ruling R (note 74905): leftovers in a set-aside folder are offered with
// the other old undo copies, never removed unasked.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

// --- ruling R: leftovers in a folder that is only set aside --------------------------

describe("leftovers in a stopped folder are offered with the other old undo copies (#1988, R)", () => {
  const RECORD = `from-image=x\nto-image=${NEW_IMAGE}\nstate=started\n`;
  const root = (dir) => join(dir, "orbit-install-backups");
  const NAME = "20250203T040506Z";
  const MINUTE = 60 * 1000;
  const lines = (text) => text.replaceAll("\r", "").split("\n");
  const mentioning = (text, name = NAME) => lines(text).filter((line) => line.includes(`orbit-install-backups/${name}`));
  const notRemoved = (text, name = NAME) => mentioning(text, name).some((line) => /not removed/iu.test(line));
  const offered = (text, name = NAME) => mentioning(text, name).length > 0 && !notRemoved(text, name);

  /** A stopped folder with files/ and (optionally) more; returns its path. */
  function folderWith(dir, { stopped = true, files = true } = {}) {
    const path = join(root(dir), NAME);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (stopped) writeFileSync(join(path, "update-record.stopped"), RECORD, { mode: 0o600 });
    if (files) {
      mkdirSync(join(path, "files"), { recursive: true });
      writeFileSync(join(path, "files", ".env-orbit"), "APP_URL=https://orbit.example.test\n", { mode: 0o600 });
    }
    const when = new Date(Date.UTC(2025, 1, 3, 4, 5, 6));
    if (stopped) utimesSync(join(path, "update-record.stopped"), when, when);
    return path;
  }
  const aged = (file, ageMs) => {
    // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
    const when = new Date(Date.now() - ageMs);
    utimesSync(file, when, when);
  };
  const run = (dir, args = []) => runInstall(dir, updateEnv(), ["--plain", "--update", ...args]);

  it("an eleven-minute-old update-record.<six> beside files/: listed with the others; removed with the removal flag; kept without it", () => {
    const dir = installed();
    const path = folderWith(dir);
    writeFileSync(join(path, "update-record.Ab12Cd"), RECORD, { mode: 0o600 });
    aged(join(path, "update-record.Ab12Cd"), 11 * MINUTE);
    const listed = run(dir);
    expect(listed.status, listed.stderr).toBe(0);
    expect(offered(listed.stderr), mentioning(listed.stderr).join(" | ")).toBe(true);
    expect(existsSync(path)).toBe(true);
    const removed = run(dir, ["--remove-old-undo-copies"]);
    expect(removed.status, removed.stderr).toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  it.each([
    ["written just now", (file) => aged(file, 0)],
    ["with a time in the future", (file) => aged(file, -60 * MINUTE)],
  ])("the same file %s: the `not removed` line, nothing removed", (_label, setTime) => {
    const dir = installed();
    const path = folderWith(dir);
    writeFileSync(join(path, "update-record.Ab12Cd"), RECORD, { mode: 0o600 });
    setTime(join(path, "update-record.Ab12Cd"));
    const result = run(dir, ["--remove-old-undo-copies"]);
    expect(notRemoved(result.stderr), mentioning(result.stderr).join(" | ")).toBe(true);
    expect(existsSync(join(path, "update-record.Ab12Cd"))).toBe(true);
  });

  it("the same file as a link: the `not removed` line, nothing removed", () => {
    const dir = installed();
    const path = folderWith(dir);
    symlinkSync(join(dir, ".env-orbit"), join(path, "update-record.Ab12Cd"));
    const result = run(dir, ["--remove-old-undo-copies"]);
    expect(notRemoved(result.stderr)).toBe(true);
    expect(existsSync(path)).toBe(true);
  });

  it("a dated folder holding only an old temporary record file: offered, removed on yes", () => {
    const dir = installed();
    const path = join(root(dir), NAME);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    writeFileSync(join(path, "update-record.Ab12Cd"), RECORD, { mode: 0o600 });
    aged(join(path, "update-record.Ab12Cd"), 11 * MINUTE);
    aged(path, 11 * MINUTE);
    expect(offered(run(dir).stderr)).toBe(true);
    expect(run(dir, ["--remove-old-undo-copies"]).status).toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  it.each(["update-record.abc", "update-record.ABCDEFG", "update-record.stopped.x"])("the name %s is not a temporary record file: the `not removed` line", (name) => {
    const dir = installed();
    const path = folderWith(dir);
    writeFileSync(join(path, name), RECORD, { mode: 0o600 });
    aged(join(path, name), 11 * MINUTE);
    const result = run(dir, ["--remove-old-undo-copies"]);
    expect(notRemoved(result.stderr), mentioning(result.stderr).join(" | ")).toBe(true);
    expect(existsSync(path)).toBe(true);
  });

  it("files/ with resume-files/: offered, the size includes resume-files, removed on yes", () => {
    const dir = installed();
    const path = folderWith(dir);
    mkdirSync(join(path, "resume-files"));
    writeFileSync(join(path, "resume-files", "big.bin"), Buffer.alloc(3 * 1024 * 1024));
    const listed = run(dir);
    expect(offered(listed.stderr), mentioning(listed.stderr).join(" | ")).toBe(true);
    expect(mentioning(listed.stderr).some((line) => /\b[3-4](?:[.,]\d+)?\s?(?:M|MB|MiB)\b/u.test(line))).toBe(true);
    run(dir, ["--remove-old-undo-copies"]);
    expect(existsSync(path)).toBe(false);
  });

  it("a link inside resume-files: the `not removed` line", () => {
    const dir = installed();
    const path = folderWith(dir);
    mkdirSync(join(path, "resume-files"));
    symlinkSync(join(dir, ".env-orbit"), join(path, "resume-files", "link"));
    const result = run(dir, ["--remove-old-undo-copies"]);
    expect(notRemoved(result.stderr)).toBe(true);
    expect(existsSync(path)).toBe(true);
  });

  it("resume-files with no .stopped record beside it: not offered, not removed", () => {
    const dir = installed();
    const path = folderWith(dir, { stopped: false, files: false });
    mkdirSync(join(path, "resume-files"));
    writeFileSync(join(path, "resume-files", ".env-orbit"), "x\n");
    const result = run(dir, ["--remove-old-undo-copies"]);
    expect(offered(result.stderr)).toBe(false);
    expect(existsSync(join(path, "resume-files", ".env-orbit"))).toBe(true);
  });

  it.each([
    ["a file", (path) => writeFileSync(path, "x")],
    ["a link", (path) => symlinkSync(".", path)],
  ])("resume-files that is %s: the `not removed` line", (_label, make) => {
    const dir = installed();
    const path = folderWith(dir);
    make(join(path, "resume-files"));
    const result = run(dir, ["--remove-old-undo-copies"]);
    expect(notRemoved(result.stderr), mentioning(result.stderr).join(" | ")).toBe(true);
    expect(existsSync(path)).toBe(true);
  });

  it("the step that sets a record aside leaves a temporary record file and resume-files in that folder byte for byte", () => {
    const dir = installed();
    const stamp = "20261127T101500Z";
    const path = join(root(dir), stamp);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    writeFileSync(join(path, "update-record"), `from-image=x\nto-image=${NEW_IMAGE}\nstate=backing-up\n`, { mode: 0o600 });
    writeFileSync(join(path, "update-record.Ab12Cd"), RECORD, { mode: 0o600 });
    aged(join(path, "update-record.Ab12Cd"), 11 * MINUTE);
    mkdirSync(join(path, "resume-files"));
    writeFileSync(join(path, "resume-files", ".env-orbit"), "kept\n", { mode: 0o600 });
    const before = { temp: readFileSync(join(path, "update-record.Ab12Cd")), kept: readFileSync(join(path, "resume-files", ".env-orbit")) };
    const result = run(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(datedFolders(dir)).toContain(stamp);
    expect(readFileSync(join(path, "update-record.Ab12Cd")).equals(before.temp)).toBe(true);
    expect(readFileSync(join(path, "resume-files", ".env-orbit")).equals(before.kept)).toBe(true);
  });
});
