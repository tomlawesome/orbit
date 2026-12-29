import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import {
  REPRESENTATIVE,
  buildTemplates,
  expectAppNotRunningAtEnd,
  forward,
  killedForward,
  listAll,
  said,
  unattended,
} from "./update-forward-2028-fixture.mjs";

// #1990 L4 (the forward run's closing words): a run that already moved something, or was carried on from the
// set-aside step, and then fails at the stop, guard or set-aside step says "Nothing was deleted." and not "or
// moved". The code is there; these tests pass today and guard it.
//
// Choices made here:
// - "Already moved something" is a set-aside step that moved one file out of another record's dated folder (a
//   resume-files/) into that folder's own set-aside/ and then found every free name for the next file taken. This
//   run's own set-aside/ stays empty, so the closing line is the short one.
// - "Carried on from the set-aside step" is a run killed with its set-aside step recorded, then run again with the same
//   names taken; nothing is moved by that second run itself.

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 4, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

beforeAll(buildTemplates);

const STOPPED_LINE = /^Orbit installer: Orbit is stopped and should stay stopped\. (Nothing was deleted[^.]*\.)$/u;

function otherDatedFolder(dir) {
  const list = listAll(join(dir, "orbit-install-backups")).find((path) => /^[^/]+\/update-added\.list$/u.test(path));
  expect(list, "the representative folder holds update-added.list").toBeDefined();
  return join(dir, "orbit-install-backups", dirname(list));
}
/** Every free name for update-added.list under the other record's set-aside/ is taken. */
function takeNames(dir) {
  const setAside = join(otherDatedFolder(dir), "set-aside");
  mkdirSync(setAside, { recursive: true });
  for (const name of ["update-added.list", ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `update-added.list.${n}`)]) {
    writeFileSync(join(setAside, name), "taken\n", { mode: 0o600 });
  }
  return setAside;
}
const closing = (result) => said(result).map((line) => line.match(STOPPED_LINE)).filter(Boolean).map((match) => match[1]);

describe("install.sh --update, a forward run that fails at its set-aside step (#1990 L4)", () => {
  it("one that already moved a file: Nothing was deleted. (not `or moved`), this run's own set-aside/ being empty", () => {
    const built = REPRESENTATIVE.build();
    mkdirSync(join(otherDatedFolder(built.dir), "resume-files"), { recursive: true, mode: 0o700 });
    writeFileSync(join(otherDatedFolder(built.dir), "resume-files", "docker-compose.yml"), "services: {}\n", { mode: 0o600 });
    takeNames(built.dir);
    const failed = forward(built.dir);
    expect(failed.status, failed.stderr).not.toBe(0);
    expect(failed.stdout).toMatch(/^update forward result=incomplete step=set-aside /mu);
    expect(closing(failed), said(failed).join("\n")).toEqual(["Nothing was deleted."]);
    expect(listAll(join(otherDatedFolder(built.dir), "set-aside")), "the first file was moved").toContain("resume-files/docker-compose.yml");
  });

  it("one that moved nothing: Nothing was deleted or moved. (the control)", () => {
    const built = REPRESENTATIVE.build();
    takeNames(built.dir);
    const failed = forward(built.dir);
    expect(failed.stdout).toMatch(/^update forward result=incomplete step=set-aside /mu);
    expect(closing(failed), said(failed).join("\n")).toEqual(["Nothing was deleted or moved."]);
  });

  it("one carried on from the set-aside step, which fails there again: Nothing was deleted.", async () => {
    const built = REPRESENTATIVE.build();
    const killed = await killedForward(built.dir, { FAKE_MV_HANG_RECORD_STEP: "set-aside" }, "hung-record-step");
    expect(killed.signalSent, `the first run reached the set-aside step\n${killed.stderr}`).toBe(true);
    expectAppNotRunningAtEnd(killed);
    takeNames(built.dir);
    const again = unattended(built.dir);
    expect(again.status, again.stderr).not.toBe(0);
    expect(again.stdout).toMatch(/^update forward result=incomplete step=set-aside /mu);
    expect(closing(again), said(again).join("\n")).toEqual(["Nothing was deleted."]);
  });
});
