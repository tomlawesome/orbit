// #2028 (update dead ends), the forward run with consent: in each no-way-back
// state, ORBIT_UPDATE_FORWARD=yes (or `forward` typed at the question) installs
// X fresh over it and ends healthy, every earlier file kept, one new backup
// taken with Orbit stopped. Also the setting where it is not needed. Written
// from the design note (sections 2 "Decided here", 4 "Checks" and "The steps",
// 5 F2, F5 and the setting's line, and 6 "Forward") alone, before the change;
// expected to fail until it is built.
//
// Fixtures: update-forward-2028-fixture.mjs.
//
// Choices made here, where the note gives no exact form:
// - With the setting and no terminal the screen (F2) is printed and no
//   question is asked; on a terminal the question follows the screen.
// - "Each step writes its step= first" is read from the call log: the record
//   write of `stop` before the stack's stop, `set-aside` before the first move
//   into a set-aside/, `files` before the apply run, `backup` before backup.sh,
//   `start` before the first app start. The guard's own making is not in the
//   call log, so only its write's place between `stop` and `set-aside` is read.
// - A step=done write after `start` is allowed, not required (step 7 names no
//   record write).
// - `.orbit-secrets` "in place after step 3" is the move of its one staged
//   copy onto `.orbit-secrets` after the set-aside write and before the files
//   write; the run ends with `.orbit-secrets` holding the copy's content. That
//   copy is the one earlier path not kept at its path or under a set-aside/.
// - "Today's refusal, unchanged" with the setting is read as the same exit
//   status, the same Orbit installer lines (the folder's own path written as
//   <dir>), and the folder unchanged, as the same run without the setting.
//   The folders are #1988's interrupted update with its copy of the previous
//   files removed (#2021 offers set aside) and #2021's R5 shape (a usable
//   record beside a committed staging folder holding rollback/original).

import { chmodSync, cpSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { treeSnapshot } from "./install-test-support.mjs";
import { installed } from "./install-update-1987-fixture.mjs";
import { stagingFolder, stoppedFolder } from "./install-update-1988-fixture.mjs";
import {
  F2,
  FOLDERS,
  NEW_IMAGE,
  NOT_NEEDED,
  PROMPT_TAIL,
  QUESTION,
  REPRESENTATIVE,
  STEPS,
  applyRuns,
  buildTemplates,
  callLines,
  envImage,
  expectForwardDone,
  expectScreen,
  forward,
  forwardRecords,
  forwardSteps,
  forwardWrites,
  isAppStart,
  isStackStop,
  onTerminal,
  planRuns,
  said,
  saidOnTerminal,
  unattended,
  unchangedView,
} from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

beforeAll(buildTemplates);

const byFolder = FOLDERS.map((folder) => [folder.id, folder.label, folder]);
const stepsSeen = (result) => forwardSteps(result).filter((step) => step !== "done");
const writeAt = (result, step) => forwardWrites(result).find(({ fields }) => fields.step === step)?.at ?? -1;
const firstCall = (result, test, from = 0) => callLines(result).findIndex((line, index) => index >= from && test(line));

describe("install.sh --update with ORBIT_UPDATE_FORWARD=yes, a no-way-back state: installs X fresh and ends healthy (#2028 forward)", () => {
  it.each(byFolder)("%s: %s: the screen, no question, the six steps in order, healthy on X, nothing lost, one backup with Orbit stopped", (_id, _label, folder) => {
    const built = folder.build();
    const before = treeSnapshot(built.dir);
    const result = forward(built.dir);
    expectScreen(said(result), [folder.code]);
    expect(result.stderr + result.stdout, "no question without a terminal").not.toContain(PROMPT_TAIL);
    expectForwardDone(result, built.dir, before);
    expect(stepsSeen(result), "each step recorded, in order").toEqual(STEPS);
    expect(planRuns(result).length, "a plan run").toBeGreaterThan(0);
    expect(applyRuns(result), "one apply run").toHaveLength(1);
    expect([...planRuns(result), ...applyRuns(result)].map((run) => run.env.ORBIT_INSTALL_FORWARD), "the engine is told it is a forward run").toEqual(
      [...planRuns(result), ...applyRuns(result)].map(() => "1"),
    );
  });

  it("each step's record write comes before its action", () => {
    const built = REPRESENTATIVE.build();
    const result = forward(built.dir);
    expect(result.status, result.stderr).toBe(0);
    const at = Object.fromEntries(STEPS.map((step) => [step, writeAt(result, step)]));
    expect(Object.values(at).every((index) => index >= 0), JSON.stringify(at)).toBe(true);
    expect(firstCall(result, isStackStop, at.stop), "stop: written, then the stack stopped").toBeGreaterThan(at.stop);
    expect(at.guard, "guard: after stop's write").toBeGreaterThan(at.stop);
    expect(at["set-aside"], "set-aside: after guard's write").toBeGreaterThan(at.guard);
    const firstSetAside = firstCall(result, (line) => /^mv .*\/set-aside(\/|$| )/u.test(line));
    expect(firstSetAside, "set-aside: written, then the first move into set-aside/").toBeGreaterThan(at["set-aside"]);
    expect(firstCall(result, (line) => line.includes("--planned")), "files: written, then the apply run").toBeGreaterThan(at.files);
    expect(firstCall(result, (line) => line.trim() === "backup.sh"), "backup: written, then backup.sh").toBeGreaterThan(at.backup);
    expect(firstCall(result, isAppStart, at.stop), "start: written, then the app started").toBeGreaterThan(at.start);
  });

  it("on a terminal, `forward` typed at the question: the screen, then the question once, then healthy on X", async () => {
    const built = REPRESENTATIVE.build();
    const before = treeSnapshot(built.dir);
    const result = await onTerminal(built.dir, "forward\r");
    const lines = saidOnTerminal(result);
    const at = expectScreen(lines, [REPRESENTATIVE.code]);
    expect(result.stdout, "the question").toContain(QUESTION());
    expect(result.stdout.indexOf(QUESTION()), "after the screen").toBeGreaterThan(result.stdout.indexOf(lines[at + 2]));
    expect(result.promptedInteractions).toBe(1);
    expectForwardDone(result, built.dir, before, { lines });
  });

  it(".orbit-secrets missing with exactly one staged copy: the copy is moved into place in step 3, before the files step, and the run ends healthy", () => {
    const built = REPRESENTATIVE.build();
    const secrets = join(built.dir, ".orbit-secrets");
    if (!existsSync(secrets)) {
      mkdirSync(secrets, { mode: 0o700 });
      writeFileSync(join(secrets, "document-kek"), "fake-kek-for-tests\n", { mode: 0o600 });
    }
    const copy = `${secrets}.orbit-rollback.424242`;
    cpSync(secrets, copy, { recursive: true, preserveTimestamps: true });
    // cpSync makes the new folder with the default mode; a staged copy keeps the original's (as a rename would).
    chmodSync(copy, statSync(secrets).mode & 0o7777);
    rmSync(secrets, { recursive: true });
    const before = treeSnapshot(built.dir);
    const copyEntries = Object.entries(before).filter(([path]) => path.startsWith(".orbit-secrets.orbit-rollback.424242"));
    const result = forward(built.dir);
    const into = firstCall(result, (line) => /^mv .*\.orbit-secrets\.orbit-rollback\.424242 .*\.orbit-secrets\/?$/u.test(line));
    expect(into, `the copy moved into place\n${callLines(result).filter((line) => line.startsWith("mv ")).join("\n")}`).toBeGreaterThanOrEqual(0);
    expect(into, "in step 3").toBeGreaterThan(writeAt(result, "set-aside"));
    expect(into, "before step 4").toBeLessThan(writeAt(result, "files"));
    const kept = Object.fromEntries(Object.entries(before).filter(([path]) => !path.startsWith(".orbit-secrets.orbit-rollback.424242")));
    expectForwardDone(result, built.dir, kept);
    const after = treeSnapshot(built.dir);
    for (const [path, value] of copyEntries) {
      const live = path.replace(".orbit-secrets.orbit-rollback.424242", ".orbit-secrets");
      expect(after[live], `${live} holds the copy's content`).toBe(value);
    }
  });
});

describe("ORBIT_UPDATE_FORWARD=yes where no forward is needed (#2028 forward)", () => {
  it("a healthy folder: the one line, then an ordinary update to X", () => {
    const dir = installed();
    const result = forward(dir);
    expect(result.status, result.stderr).toBe(0);
    expect(said(result), "the one line").toContain(NOT_NEEDED);
    expect(said(result).filter((line) => F2([REPRESENTATIVE.code])[0].test(line) || / installs \S+ fresh: /u.test(line)), "no screen").toEqual([]);
    expect(forwardWrites(result), "no forward record").toEqual([]);
    expect(forwardRecords(dir)).toEqual([]);
    expect(envImage(dir)).toBe(NEW_IMAGE);
  });

  const sameAsWithout = (build) => {
    const plain = build();
    const withSetting = build();
    const before = unchangedView(withSetting.dir);
    const without = unattended(plain.dir);
    const result = forward(withSetting.dir);
    const norm = (run, dir) => said(run).filter((line) => line !== NOT_NEEDED).map((line) => line.replaceAll(dir, "<dir>"));
    expect(without.status, "today's run refuses").not.toBe(0);
    expect(result.status).toBe(without.status);
    expect(norm(result, withSetting.dir)).toEqual(norm(without, plain.dir));
    expect(unchangedView(withSetting.dir), "nothing touched").toEqual(before);
    expect(forwardWrites(result)).toEqual([]);
  };

  it("an interrupted update whose copy of the previous files is gone (#2021 offers set aside): today's refusal, unchanged", () => {
    sameAsWithout(() => {
      const folder = stoppedFolder();
      rmSync(folder.filesDir, { recursive: true, force: true });
      return folder;
    });
  });

  it("R5's shape (a usable record beside a committed staging folder holding rollback/original, a hand move): today's refusal, unchanged", () => {
    sameAsWithout(() => {
      const folder = stoppedFolder();
      stagingFolder(folder, { marker: true, original: true });
      return folder;
    });
  });
});
