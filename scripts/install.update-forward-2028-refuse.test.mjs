// #2028 (update dead ends), the forward run, the installer's refusals: in a
// no-way-back state, a run without consent refuses before the pull with F1
// and the forward command, and changes nothing. Written from the design note
// (sections 2, 4 "Order in the run", 5 F1 to F3, and 6 "Forward", the
// without-consent and plan-only rows) alone, before the change; expected to
// fail until it is built (today these folders get case 6's interim line,
// with no command).
//
// Fixtures: update-forward-2028-fixture.mjs (one folder or more per code,
// each built from a real interrupted update, then damaged).
//
// Choices made here, where the note gives no exact form:
// - "No terminal" is the #1988 suites' detached run (setsid, no /dev/tty).
// - "A wrong word three ways" is `yes`, `no` and `FORWARD` (only the exact
//   word does, as ruling S's reader reads `yes`); each, and end of input, is
//   F3 with exit 130, as ruling S's no. A signal at the question is Ctrl-C on
//   the terminal: nothing changed and the run did not finish; its exit status
//   is only checked as not 0.
// - On a terminal the plan run comes before the question (section 4: the
//   checks, the plan run, the consent), so its pull is allowed there.
// - A plan-only run's plan line is `update plan`; "the plan with forward=yes"
//   is its forward=yes field, and both engine runs it makes are given
//   ORBIT_INSTALL_FORWARD=1.
// - The database down is the fake's FAKE_PROBE_FAIL=orbit-db (as the #1985
//   suite reads it); the refusal is F1, never the "Start Orbit from this
//   folder" line.

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { runInstall } from "./install-test-support.mjs";
import { updateEnv } from "./install-update-1987-fixture.mjs";
import { planFields, refusalMarkers } from "./install-update-1988-fixture.mjs";
import {
  F3,
  FOLDERS,
  PROMPT_TAIL,
  QUESTION,
  REPRESENTATIVE,
  buildTemplates,
  expectF1,
  expectScreen,
  expectUnchanged,
  forwardRecords,
  onTerminal,
  planRuns,
  said,
  saidOnTerminal,
  unattended,
  unchangedView,
} from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

beforeAll(buildTemplates);

const DATABASE_DOWN = "Start Orbit from this folder (or run Repair)";
const byFolder = FOLDERS.map((folder) => [folder.id, folder.label, folder]);

describe("install.sh --update, a no-way-back state, no consent (#2028 forward)", () => {
  it.each(byFolder)("%s: %s: no terminal, no setting: F1 and the command, refused before the pull and the plan run, nothing touched", (_id, _label, folder) => {
    const built = folder.build();
    const before = unchangedView(built.dir);
    const result = unattended(built.dir);
    expectUnchanged(result, built.dir, before);
    expectF1(result, [folder.code], { entry: folder.entry });
    expect(planRuns(result), "refused before the plan run").toEqual([]);
    expect(result.stderr, "no question").not.toContain(PROMPT_TAIL);
    expect(forwardRecords(built.dir), "no forward record").toEqual([]);
    // Where a usable record stands, #2021's marker is still written first.
    if (folder.usable) expect(refusalMarkers(built.dir), "#2021's marker beside the record").toHaveLength(1);
  });

  it.each(byFolder)("%s: %s: a plan-only run: the plan with forward=yes, its engine runs told ORBIT_INSTALL_FORWARD=1, then F1 and the command, nothing touched", (_id, _label, folder) => {
    const built = folder.build();
    const before = unchangedView(built.dir);
    const result = unattended(built.dir, {}, ["--plan"]);
    expectUnchanged(result, built.dir, before, { pulled: true });
    expect(planFields(result.stdout).fields.forward, "the plan says forward=yes").toBe("yes");
    expect(planRuns(result).length, "a plan run").toBeGreaterThan(0);
    expect(planRuns(result).map((run) => run.env.ORBIT_INSTALL_FORWARD), "every plan run is told it is a forward run").toEqual(planRuns(result).map(() => "1"));
    expectF1(result, [folder.code], { entry: folder.entry });
    expect(result.stderr, "the review asks nothing").not.toContain(PROMPT_TAIL);
    expect(forwardRecords(built.dir)).toEqual([]);
  });

  it("the database down: F1 and the command, not the line that says to start Orbit, nothing touched", () => {
    const built = REPRESENTATIVE.build();
    const before = unchangedView(built.dir);
    const result = unattended(built.dir, { FAKE_PROBE_FAIL: "orbit-db" });
    expectUnchanged(result, built.dir, before);
    expectF1(result, [REPRESENTATIVE.code]);
    expect(said(result).filter((line) => line.includes(DATABASE_DOWN))).toEqual([]);
  });
});

describe("a forward run meets #2007's check of orbit-install-backups, with or without --update", () => {
  it.each([
    ["with --update", ["--plain", "--update"]],
    ["without --update", ["--plain"]],
  ])("%s: a linked orbit-install-backups is refused before the pull, nothing made behind the link, nothing touched", (_label, args) => {
    const built = FOLDERS.find((folder) => folder.id === "staging-unknown-no-record").build();
    const backups = join(built.dir, "orbit-install-backups");
    expect(existsSync(backups), "the folder has no backups folder of its own").toBe(false);
    const destination = join(mkdtempSync(join(tmpdir(), "orbit-linked-backups-")), "backups");
    mkdirSync(destination, { mode: 0o700 });
    symlinkSync(destination, backups);
    const before = unchangedView(built.dir);
    const result = runInstall(built.dir, { ...updateEnv(), ORBIT_UPDATE_FORWARD: "yes" }, args);
    expect(said(result).filter((line) => line.includes("orbit-install-backups in ") && line.includes(" is a link, "))).toHaveLength(1);
    expectUnchanged(result, built.dir, before);
    expect(readdirSync(destination)).toEqual([]);
    expect(lstatSync(backups).isSymbolicLink()).toBe(true);
  });
});

describe("install.sh --update on a terminal, a no-way-back state: the screen, the question, and every answer but `forward` changes nothing (#2028 forward)", () => {
  it.each([
    ["`yes`", "yes\r"],
    ["`no`", "no\r"],
    ["`FORWARD`", "FORWARD\r"],
    ["end of input", "\x04"],
  ])("%s: F2, then the question, then F3, exit 130, nothing touched; the next run asks again", async (_label, input) => {
    const built = REPRESENTATIVE.build();
    const before = unchangedView(built.dir);
    const result = await onTerminal(built.dir, input);
    const lines = saidOnTerminal(result);
    const at = expectScreen(lines, [REPRESENTATIVE.code]);
    expect(result.stdout, "the question").toContain(QUESTION());
    expect(result.stdout.indexOf(QUESTION()), "after the screen").toBeGreaterThan(result.stdout.indexOf(lines[at + 2]));
    expect(result.promptedInteractions).toBe(1);
    expect(lines, "F3").toContain(F3);
    expectUnchanged(result, built.dir, before, { status: 130, pulled: true });
    expect(forwardRecords(built.dir)).toEqual([]);
    const again = await onTerminal(built.dir, "no\r");
    expect(again.stdout, "the next run asks again").toContain(QUESTION());
    expect(unchangedView(built.dir)).toEqual(before);
  });

  it("a signal at the question (Ctrl-C): nothing touched, the run does not finish", async () => {
    const built = REPRESENTATIVE.build();
    const before = unchangedView(built.dir);
    const result = await onTerminal(built.dir, "\x03");
    expect(result.promptedInteractions, "the question was asked").toBe(1);
    expectUnchanged(result, built.dir, before, { pulled: true });
    expect(saidOnTerminal(result).filter((line) => line.includes(" is running. The unfinished update is closed.")), "no F5").toEqual([]);
    expect(forwardRecords(built.dir)).toEqual([]);
  });
});
