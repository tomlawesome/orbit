// #2028 (update dead ends), the forward run's checks before anything changes:
// with consent given (ORBIT_UPDATE_FORWARD=yes), a no-way-back folder that
// fails a check is refused and nothing is touched: a live record, an
// unfinished restore, `.orbit-secrets` in doubt, X older than a version the
// folder names, an update path check_update_path refuses. Written from the
// design note (section 4 "Checks before anything changes", 5 F6, 6 "Forward")
// alone, before the change.
//
// Fixtures: update-forward-2028-fixture.mjs, its representative folder
// (record-unusable), and its rollback-stopped folder where a record's
// to-version is needed.
//
// Choices made here, where the note gives no exact form:
// - Each refusal is read as: exit not 0, nothing touched (the fixture's
//   "unchanged"), no screen, no F5, no forward record written. Where the note
//   gives the line (F6; the restore's own command) it is pinned too. The live
//   record's, the older version's and the path's refusals have no line of
//   their own in the note, so those three tests also hold today (today's
//   interim refusal touches nothing either); they pin that forward does not
//   pass these checks.
// - A live record is a `started` record in a dated folder of its own whose
//   pid and pid-start are a running process's (as the #1988 resume suite
//   builds one).
// - An unfinished restore is `.orbit-restore-pending` in the folder; its
//   command is `bash scripts/restore.sh --recover`, given as the recovery
//   command.
// - "X older than a named version" is the rollback-stopped folder whose record
//   says to-version=v9.0.0.
// - "An update path check_update_path refuses" is the live .env-orbit saying
//   ORBIT_CONFIG_APPLIED_VERSION=v0.9.0, which the test release's manifest
//   does not list as a version it updates from.

import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { RECOVER_LINE } from "./install-update-1987-fixture.mjs";
import { addRecord, liveProcess, setLiveImage } from "./install-update-1988-fixture.mjs";
import {
  F2,
  F5,
  F6_DIFFER,
  F6_MISSING,
  FOLDERS,
  REPRESENTATIVE,
  buildTemplates,
  envImage,
  expectUnchanged,
  forward,
  forwardWrites,
  recoveryCommands,
  said,
  unchangedView,
  writeRecord,
} from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

beforeAll(buildTemplates);

const ROLLBACK_STOPPED = FOLDERS.find((folder) => folder.id === "rollback-stopped");

/** Refused with consent given: unchanged, no screen, no F5, no forward record written. */
function expectCheckRefused(result, dir, before) {
  expectUnchanged(result, dir, before, { pulled: true });
  const lines = said(result);
  expect(lines.filter((line) => F2([REPRESENTATIVE.code])[1].test(line) || / installs \S+ fresh: /u.test(line)), "no screen").toEqual([]);
  expect(lines.filter((line) => line === F5()[0]), "no F5").toEqual([]);
  expect(forwardWrites(result), "no forward record written").toEqual([]);
}

/** The representative folder with `.orbit-secrets` present (a folder holding one key file). */
function withSecrets() {
  const built = REPRESENTATIVE.build();
  const secrets = join(built.dir, ".orbit-secrets");
  if (!existsSync(secrets)) {
    mkdirSync(secrets, { mode: 0o700 });
    writeFileSync(join(secrets, "document-kek"), "fake-kek-for-tests\n", { mode: 0o600 });
  }
  return { ...built, secrets };
}
const copyOf = (secrets, n) => {
  const copy = `${secrets}.orbit-rollback.${n}`;
  cpSync(secrets, copy, { recursive: true, preserveTimestamps: true });
  return copy;
};

describe("install.sh --update with ORBIT_UPDATE_FORWARD=yes: the checks before anything changes (#2028 forward)", () => {
  it("a live record (another update running): refused, nothing touched", () => {
    const built = REPRESENTATIVE.build();
    const owner = liveProcess();
    addRecord(built.dir, "20261201T090000Z", { state: "started", pid: String(owner.pid), "pid-start": owner.start, "to-version": "v1.2.0" });
    const before = unchangedView(built.dir);
    expectCheckRefused(forward(built.dir), built.dir, before);
  });

  it("an unfinished restore (.orbit-restore-pending): refused with the restore's own command, nothing touched", () => {
    const built = REPRESENTATIVE.build();
    writeFileSync(join(built.dir, ".orbit-restore-pending"), "restore in progress\n");
    const before = unchangedView(built.dir);
    const result = forward(built.dir);
    expectCheckRefused(result, built.dir, before);
    expect(recoveryCommands(result.stdout), "the restore's command").toEqual([`recovery-command: ${RECOVER_LINE}`]);
  });

  it(".orbit-secrets and its staged copy differ: F6, nothing touched", () => {
    const built = withSecrets();
    const copy = copyOf(built.secrets, 424242);
    writeFileSync(join(copy, "document-kek"), "a different key\n", { mode: 0o600 });
    const before = unchangedView(built.dir);
    const result = forward(built.dir);
    expectCheckRefused(result, built.dir, before);
    const line = said(result).find((text) => F6_DIFFER.test(text));
    expect(line, said(result).join("\n")).toBeDefined();
    expect(line).toContain(".orbit-secrets.orbit-rollback.424242");
  });

  it.each([
    ["two staged copies", 2],
    ["no staged copy", 0],
  ])(".orbit-secrets missing with %s: F6, nothing touched", (_label, copies) => {
    const built = withSecrets();
    for (let n = 1; n <= copies; n += 1) copyOf(built.secrets, 424240 + n);
    rmSync(built.secrets, { recursive: true });
    const before = unchangedView(built.dir);
    const result = forward(built.dir);
    expectCheckRefused(result, built.dir, before);
    expect(said(result).filter((text) => F6_MISSING.test(text) && text.includes(".orbit-secrets")), said(result).join("\n")).toHaveLength(1);
  });

  it("X older than a version the folder names (a record's to-version v9.0.0): refused, nothing touched", () => {
    const built = ROLLBACK_STOPPED.build();
    writeRecord(built, { "to-version": "v9.0.0" });
    const before = unchangedView(built.dir);
    expectCheckRefused(forward(built.dir), built.dir, before);
  });

  it("an update path check_update_path refuses (the folder applied v0.9.0): refused, nothing touched", () => {
    const built = REPRESENTATIVE.build();
    setLiveImage(built.dir, envImage(built.dir), { ORBIT_CONFIG_APPLIED_VERSION: "v0.9.0" });
    const before = unchangedView(built.dir);
    expectCheckRefused(forward(built.dir), built.dir, before);
  });
});
