// #2034 (ruling U), second half of the file install.update-resume-consent-2034.test.mjs (cut in two for #2177 so
// the chunk's workers run the halves side by side): a resumed run on a terminal, a signal, a rollback that restores
// nothing, a fresh update, and the line after `Continuing the update to ...`. The first half holds the runs with no
// terminal. The fixtures, helpers and the lines the specification gives are in install-update-2034-fixture.mjs.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { runInstallOnTerminal, scratchDir, treeSnapshot } from "./install-test-support.mjs";
import { NEW_BUILD_STOPPED, NOT_READY, OLD_IMAGE, TO, envImage, folderState, installed, orbitLines, restoreRuns, updateEnv } from "./install-update-1987-fixture.mjs";
import { RESUME_LINE, buildInterruptedTemplate, restoreCalls, stateBeforeUpdate, updateDetached } from "./install-update-1988-fixture.mjs";
import { PROMPT, ASKED_SECOND, NO_FIRST, CONTINUING_WITHOUT, CONTINUING_WITH, failedLine, env, FAILED_OUTCOME, STOPPED_OUTCOME, resumable, run, output, said, expectNo, expectNoLines, expectRolledBack, expectAsked, expectNotAsked, expectNextRunCarriesOn, NOT_HEALTHY, SIGNAL } from "./install-update-2034-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

beforeAll(buildInterruptedTemplate);

// --- a terminal --------------------------------------------------------------------------------

describe("a resumed run on a terminal asks once, after the two lines (#2034, point 2.3)", () => {
  it.each(["started", "committed"])("record `%s` before the run, a typed `yes`: the two lines, then the question, then the rollback as today", async (before) => {
    const folder = resumable(before);
    const result = await run(folder, NOT_HEALTHY, { input: "yes\r" });
    expect(result.promptedInteractions, "the question was asked").toBe(1);
    const text = output(result);
    const lines = said(result);
    const first = expectAsked(result, folder, NOT_HEALTHY);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(text.indexOf(ASKED_SECOND(folder.backup))).toBeLessThan(text.indexOf(PROMPT));
    expect(text.split(PROMPT)).toHaveLength(2);
    expect(lines).not.toContain(NO_FIRST());
    expectRolledBack(result, folder, NOT_HEALTHY);
  });

  it.each([
    ["no", "no\r"],
    ["an empty line", "\r"],
    ["y", "y\r"],
    ["YES", "YES\r"],
  ])("a typed %s: a no: the lines, the question, then the no lines; nothing put back, the record `started`", async (_label, input) => {
    const folder = resumable("started");
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, NOT_HEALTHY, { input });
    expect(result.promptedInteractions, "the question was asked").toBe(1);
    const text = output(result);
    expectAsked(result, folder, NOT_HEALTHY);
    expect(text.indexOf(ASKED_SECOND(folder.backup))).toBeLessThan(text.indexOf(PROMPT));
    expect(text.indexOf(PROMPT)).toBeLessThan(text.indexOf(NO_FIRST()));
    expectNo(result, folder, NOT_HEALTHY, { filesBefore, backupBytes });
    expectNoLines(result, folder, NOT_HEALTHY);
    expectNextRunCarriesOn(folder);
  });

  it("a typed `no` on a record that reaches `started` during the run: a no", async () => {
    const folder = resumable("committed");
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, NOT_HEALTHY, { input: "no\r" });
    expect(result.promptedInteractions).toBe(1);
    expectNo(result, folder, NOT_HEALTHY, { filesBefore, backupBytes });
    expectNoLines(result, folder, NOT_HEALTHY);
  });

  it("ORBIT_FINISH_ROLLBACK=yes with a terminal: the two lines, no question, the rollback as today", async () => {
    const folder = resumable("started");
    const result = await run(folder, NOT_HEALTHY, { terminal: true, setting: true });
    expectAsked(result, folder, NOT_HEALTHY);
    expect(output(result)).not.toContain(PROMPT);
    expectRolledBack(result, folder, NOT_HEALTHY);
  });

  it("ORBIT_CONFIGURE_PROMPTS=machine with a terminal and no setting: no question, a no", async () => {
    const folder = resumable("started");
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, NOT_HEALTHY, { terminal: true, extra: { ORBIT_CONFIGURE_PROMPTS: "machine" } });
    expectNotAsked(result);
    expectNo(result, folder, NOT_HEALTHY, { filesBefore, backupBytes });
    expectNoLines(result, folder, NOT_HEALTHY);
  });

  it("ORBIT_CONFIGURE_PROMPTS=machine with a terminal and the setting: no question, rolled back as today", async () => {
    const folder = resumable("started");
    const result = await run(folder, NOT_HEALTHY, { terminal: true, setting: true, extra: { ORBIT_CONFIGURE_PROMPTS: "machine" } });
    expectAsked(result, folder, NOT_HEALTHY);
    expect(output(result)).not.toContain(PROMPT);
    expectRolledBack(result, folder, NOT_HEALTHY);
  });

  it.each(["started", "committed"])("a signal with a terminal and no setting, record `%s` before the run: no question, nothing restored, the signal's exit status", async (before) => {
    const folder = resumable(before);
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, SIGNAL, { terminal: true });
    expect(result.signalSent, "the run was signalled").toBe(true);
    expectNotAsked(result);
    expectNo(result, folder, SIGNAL, { filesBefore, backupBytes });
    expectNoLines(result, folder, SIGNAL);
  });

  // Point 2: the engine's `stopped` outcome is a stop whatever its exit status, so it never asks.
  it.each([1, 2])("the engine's `stopped` outcome with exit %i, on a terminal, no setting: no question, nothing restored, the no lines", async (code) => {
    const cause = { id: `stopped, exit ${code}`, env: { FAKE_ENGINE_EXIT: String(code), FAKE_ENGINE_OUTCOME: STOPPED_OUTCOME }, what: "it was interrupted", before: ["started"], stopped: code };
    const folder = resumable("started");
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, cause, { terminal: true });
    expectNotAsked(result);
    expectNo(result, folder, cause, { filesBefore, backupBytes });
    expectNoLines(result, folder, cause);
  });

  it("a signal with a terminal and the setting: rolled back, the signal's exit status", async () => {
    const folder = resumable("started");
    const result = await run(folder, SIGNAL, { terminal: true, setting: true });
    expect(result.signalSent, "the run was signalled").toBe(true);
    expect(output(result)).not.toContain(PROMPT);
    expectAsked(result, folder, SIGNAL);
    expectRolledBack(result, folder, SIGNAL);
  });
});

// --- signals without a terminal, with the other signals ----------------------------------------------

describe("a signal on a resumed run never asks (#2034, point 2.2)", () => {
  it.each(["SIGINT", "SIGHUP"])("%s, no terminal, no setting: a no; with the setting: rolled back", async (signal) => {
    const cause = { ...SIGNAL, signal, stopped: signal === "SIGINT" ? 130 : 129 };
    const folder = resumable("started");
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, cause);
    expect(result.signalSent).toBe(true);
    expectNo(result, folder, cause, { filesBefore, backupBytes });
    expectNoLines(result, folder, cause);
    const again = await run(folder, cause, { setting: true });
    expectAsked(again, folder, cause);
    expectRolledBack(again, folder, cause);
  });
});

// --- a rollback that restores nothing, and a fresh update: unchanged ----------------------------------

describe("a rollback that restores nothing, and a fresh update, are as they were (#2034, point 1)", () => {
  const PLAIN_FAILURES = [
    ["a failed apply", { FAKE_ENGINE_EXIT: "1", FAKE_ENGINE_OUTCOME: FAILED_OUTCOME }, "The configuration could not be applied; nothing was changed"],
    ["the engine ending with no outcome", { FAKE_ENGINE_EXIT: "1" }, "The install engine stopped without reporting a result (docker run exit status 1); see the lines above"],
    ["an invalid Compose configuration (before the start)", { FAKE_COMPOSE_CONFIG_FAIL: "1" }, "Docker Compose configuration is invalid; review the named configuration fields and rerun"],
  ];

  it.each(PLAIN_FAILURES)("a resumed run whose record never reaches `started`, %s, with a terminal and no setting: no question, files put back as today, no restore", async (_label, extra, what) => {
    const folder = resumable("committed");
    const result = await runInstallOnTerminal(folder.dir, updateEnv(env({ FAKE_MV_LOG: join(scratchDir("mvlog-2034"), "mv.jsonl"), ...extra })), [], ["--plain", "--update"]);
    expect(result.status, output(result)).toBe(1);
    expect(output(result)).not.toContain(PROMPT);
    expect(said(result).filter((line) => line.startsWith(`Orbit installer: the update to ${TO} did not finish`) || line.includes("nothing was put back"))).toEqual([]);
    expect(restoreRuns(result)).toEqual([]);
    expect(restoreCalls(result)).toEqual([]);
    expect(output(result)).toContain(`update rollback result=complete files=restored containers=previous data=unchanged backup=${folder.backup}`);
    expect(said(result).some((line) => line.startsWith(failedLine(what).slice(0, -1)))).toBe(true);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
    expect(folderState(folder.dir)).toEqual(stateBeforeUpdate());
  });

  it("the same with no terminal and the setting set: no question, no asked lines, files put back as today", async () => {
    const folder = resumable("committed");
    const result = await run(folder, { env: { FAKE_COMPOSE_CONFIG_FAIL: "1" }, what: "Docker Compose configuration is invalid; review the named configuration fields and rerun" }, { setting: true });
    expect(result.status).toBe(1);
    expect(restoreRuns(result)).toEqual([]);
    expectNotAsked(result);
    expect(output(result)).toContain(`update rollback result=complete files=restored containers=previous data=unchanged backup=${folder.backup}`);
    expect(envImage(folder.dir)).toBe(OLD_IMAGE);
  });

  it("a fresh update that fails after its own `up`, on a terminal with no setting: rolled back as today from its own backup, no question, no new lines", async () => {
    const dir = installed();
    const before = folderState(dir);
    // Kept NOT_READY: asserts the health-timeout message, `Orbit did not report ready within 5 s` (#2045).
    const result = await runInstallOnTerminal(dir, updateEnv(env({ FAKE_MV_LOG: join(scratchDir("mvlog-2034"), "mv.jsonl"), ...NOT_READY })), [], ["--plain", "--update"]);
    expect(result.status, output(result)).toBe(1);
    expect(output(result)).not.toContain(PROMPT);
    expect(said(result).filter((line) => line.includes("did not finish") || line.includes("nothing was put back") || line.includes("which an earlier run"))).toEqual([]);
    expect(restoreRuns(result)).toHaveLength(1);
    expect(output(result)).toMatch(/^update rollback result=complete files=restored containers=previous data=restored backup=/mu);
    expect(said(result)).toContain(failedLine("Orbit did not report ready within 5 s"));
    expect(folderState(dir)).toEqual(before);
    expect(envImage(dir)).toBe(OLD_IMAGE);
  });

  it("a fresh update that fails after its own `up`, no terminal, no setting: the same, unasked", () => {
    const dir = installed();
    const before = folderState(dir);
    const result = updateDetached(dir, env(NEW_BUILD_STOPPED));
    expect(result.status).toBe(1);
    expect(restoreRuns(result)).toHaveLength(1);
    expectNotAsked(result);
    expect(said(result)).not.toContain(NO_FIRST());
    expect(folderState(dir)).toEqual(before);
    expect(envImage(dir)).toBe(OLD_IMAGE);
  });
});

// --- what the person is told before the run (point 6) -----------------------------------------------------

describe("the line after `Continuing the update to ...` (#2034, point 6)", () => {
  const afterContinuing = (result) => {
    const lines = orbitLines(result.stderr);
    const at = lines.findIndex((line) => line.includes(RESUME_LINE(TO)));
    expect(at, `the continuing line in\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
    return { lines, at };
  };

  it("without the setting: the line says the backup is restored only after a yes, with the backup's time", () => {
    const folder = resumable("started");
    const result = updateDetached(folder.dir, env());
    expect(result.status, result.stderr).toBe(0);
    const { lines, at } = afterContinuing(result);
    expect(lines[at + 1]).toBe(CONTINUING_WITHOUT);
    expect(lines).not.toContain(CONTINUING_WITH);
  });

  it("with ORBIT_FINISH_ROLLBACK=yes: the line says it is restored without asking, with the backup's time", () => {
    const folder = resumable("started");
    const result = updateDetached(folder.dir, env({ ORBIT_FINISH_ROLLBACK: "yes" }));
    expect(result.status, result.stderr).toBe(0);
    const { lines, at } = afterContinuing(result);
    expect(lines[at + 1]).toBe(CONTINUING_WITH);
    expect(lines).not.toContain(CONTINUING_WITHOUT);
  });

  it.each(["committed", "backed-up"])("a `%s` record, resumed: the same line (every resumed run that is not plan-only)", (state) => {
    const folder = resumable(state);
    const result = updateDetached(folder.dir, env());
    expect(result.status, result.stderr).toBe(0);
    const { lines, at } = afterContinuing(result);
    expect(lines[at + 1]).toBe(CONTINUING_WITHOUT);
  });

  it.each([{}, { ORBIT_FINISH_ROLLBACK: "yes" }])("a plan-only run (--plan) says neither line (%j)", (extra) => {
    const folder = resumable("started");
    const result = updateDetached(folder.dir, env(extra), ["--plan"]);
    expect(result.status, result.stderr).toBe(0);
    const lines = orbitLines(result.stderr);
    expect(lines).not.toContain(CONTINUING_WITHOUT);
    expect(lines).not.toContain(CONTINUING_WITH);
    expect(lines.some((line) => line.includes("restored only after a yes") || line.includes("restored without asking"))).toBe(false);
  });

  it("a fresh update (no record) says neither line", () => {
    const result = updateDetached(installed(), env());
    expect(result.status, result.stderr).toBe(0);
    const lines = orbitLines(result.stderr);
    expect(lines).not.toContain(CONTINUING_WITHOUT);
    expect(lines).not.toContain(CONTINUING_WITH);
  });
});
