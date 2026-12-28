// #2034 (ruling U): a run restores without asking only a backup it took itself.
// A resumed update (one that carries on an update an earlier run left unfinished)
// whose rollback would restore the backup the earlier run took (the record has
// reached `started`) first needs a yes: a typed `yes` on a terminal, or
// ORBIT_FINISH_ROLLBACK=yes set beforehand. A stop by signal never asks. On a
// no nothing is put back and nothing is restored, and the next run carries on.
// Written from the specification alone (issue #2034, "What the code must do"
// points 1 to 6 and "Tests"), before the change; expected to fail until it is
// built. Fixture: install-update-1988-fixture.mjs (a real update killed while
// the new build starts; each test shapes a copy of that folder).
//
// Choices made here, where the specification gives no exact form:
// - `<time>` is the backup's own time, as ruling S's lines write it: TZ=UTC and
//   the backup's mtime set to TAKEN. The record's own time is different (now), so
//   the two cannot be mistaken for each other.
// - The failure's own line is the first Orbit line that carries the failure's
//   words, apart from the two asked lines. The two "on a no" lines are checked
//   to follow it, one right after the other. For a stop by signal or by the
//   engine's `stopped` outcome the failure's own line is the stopped-after-its-
//   commit text, which the specification does not word here: only the pair, in
//   order, is checked.
// - With no terminal and no setting the two asked lines are not printed: the
//   specification prints them "before the question, and alone when
//   ORBIT_FINISH_ROLLBACK=yes is set", and there is no question there.
// - "The record is unchanged" is: still `started`, the same backup, the same
//   from and to image, its files/ copy as it was; the pid line names the run
//   that ended.
// - A pty is `script` (runInstallOnTerminal); a signal with a terminal is sent
//   to the installer's own process by pid, as the terminal's driver would.
//
// Not covered (the fixture cannot produce it, or the specification does not
// say what to expect): the engine's `repair` outcome (exit 3) as a failed
// apply; the engine's `stopped` outcome with exit status 1 or 2 (not a signal's
// status; the specification only says `stopped` is a stop); the unreadable-
// terminal branches (a /dev/tty that cannot be opened with -t 2 true).

import { existsSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { terminalFailure, treeSnapshot } from "./install-test-support.mjs";
import { restoreRuns } from "./install-update-1987-fixture.mjs";
import { buildInterruptedTemplate, readRecord } from "./install-update-1988-fixture.mjs";
import { PROMPT, NO_FIRST, resumable, run, output, said, fields, SCENARIOS, expectNo, expectNoLines, expectRolledBack, expectAsked, expectNotAsked, expectNextRunCarriesOn, NOT_HEALTHY } from "./install-update-2034-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 3 });

beforeAll(buildInterruptedTemplate);

// --- no yes: no terminal, no setting ----------------------------------------------------------

describe("a resumed run that fails or is stopped with no yes puts nothing back (#2034, points 1 to 5)", () => {
  it.each(SCENARIOS)("%s: nothing restored, the record still `started`, the two no lines, exit non-zero; the next run carries on to healthy", async (_label, cause, before) => {
    const folder = resumable(before);
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, cause);
    if (cause.signal !== undefined) expect(result.signalSent, "the run was signalled").toBe(true);
    expectNo(result, folder, cause, { filesBefore, backupBytes });
    expectNoLines(result, folder, cause);
    expectNotAsked(result);
    expectNextRunCarriesOn(folder);
  });

  it.each(SCENARIOS)("%s: no yes, then a run that fails again with ORBIT_FINISH_ROLLBACK=yes finishes the rollback as today", async (_label, cause, before) => {
    const folder = resumable(before);
    const first = await run(folder, cause);
    const asked = terminalFailure(first.stdout);
    expect(existsSync(folder.recordPath), "the first run left the record").toBe(true);
    expect(readRecord(folder).state).toBe("started");
    expect(restoreRuns(first)).toEqual([]);
    const second = await run(folder, cause, { setting: true });
    expectAsked(second, folder, cause);
    expect(output(second)).not.toContain(PROMPT);
    expectRolledBack(second, folder, cause);
    // The same step and reason as the first run reported (a no does not change how the failure is named).
    if (cause.stopped === undefined) {
      expect(fields(terminalFailure(second.stdout)).reason).toBe(fields(asked).reason);
      expect(fields(terminalFailure(second.stdout)).phase).toBe(fields(asked).phase);
    }
  });
});

// --- only exactly `yes` is a yes ----------------------------------------------------------------

describe("a setting that is not exactly `yes` is not a yes (#2034, point 2.1)", () => {
  it.each(["YES", "1"])("ORBIT_FINISH_ROLLBACK=%s, no terminal, not healthy in time: nothing restored, the no lines", async (value) => {
    const folder = resumable("started");
    const filesBefore = treeSnapshot(folder.filesDir);
    const backupBytes = readFileSync(folder.backup);
    const result = await run(folder, NOT_HEALTHY, { extra: { ORBIT_FINISH_ROLLBACK: value } });
    expectNotAsked(result);
    expectNo(result, folder, NOT_HEALTHY, { filesBefore, backupBytes });
    expectNoLines(result, folder, NOT_HEALTHY);
  });
});

// --- ORBIT_FINISH_ROLLBACK=yes with no terminal --------------------------------------------------

describe("ORBIT_FINISH_ROLLBACK=yes on a resumed run, no terminal: the two lines, no question, the rollback as today (#2034, point 2.1)", () => {
  it.each(SCENARIOS)("%s", async (_label, cause, before) => {
    const folder = resumable(before);
    const result = await run(folder, cause, { setting: true });
    if (cause.signal !== undefined) expect(result.signalSent, "the run was signalled").toBe(true);
    expectAsked(result, folder, cause);
    expect(output(result)).not.toContain(PROMPT);
    expect(said(result)).not.toContain(NO_FIRST());
    expectRolledBack(result, folder, cause);
  });
});

