// #2028 (update dead ends), specification behaviour 2.9: an unfinished restore in the backup folder a record names,
// when that is not this run's own, stops a forward run. Written from the specification alone, before the change. The
// refusals are expected to fail until it is built; another install's journal must not stop the run, as today.
//
// "The same refusal as when the journal is in this run's backup folder" is read from such a run: the same folder,
// started with ORBIT_BACKUP_DIR set to the folder that holds the journal. That folder's path needs no quoting, so it
// is matched as it is.
//
// Not repeated here: the restore-pending marker (install.update-forward-2028-checks.test.mjs and
// install.update-forward-review-2028.test.mjs).

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS } from "./process-budget.mjs";
import { scratchDir, terminalFailure, treeSnapshot } from "./install-test-support.mjs";
import { RECOVER_LINE } from "./install-update-1987-fixture.mjs";
import { stoppedFolder } from "./install-update-1988-fixture.mjs";
import {
  FOLDERS,
  buildTemplates,
  expectForwardDone,
  expectUnchanged,
  forward,
  forwardRecords,
  recoveryCommands,
  said,
  unchangedView,
  writeRecord,
} from "./update-forward-2028-fixture.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 3, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 6 });

const OURS = "fedcba9876543210fedcba9876543210";
const THEIRS = "0123456789abcdef0123456789abcdef";
/** A restore's journal; `owner` is the install it belongs to, null for one an older restore wrote, which names none. */
const journalText = (owner) =>
  `format_version=1\nrestore_id=abc123\nstate=documents-replaced\n${owner === null ? "" : `install_id=${owner}\n`}database_sha256=${"1".repeat(64)}\ndocuments_sha256=${"2".repeat(64)}\ndocument_kek_sha256=${"3".repeat(64)}\n`;

/** `built`, its record naming a backup in another folder, which holds the unfinished restore's journal. */
function journalElsewhere(built, owner) {
  const elsewhere = scratchDir("backups-2028j");
  const backup = join(elsewhere, "orbit-20261127-101500.tar");
  writeFileSync(backup, "fake Orbit backup bundle\n", { mode: 0o600 });
  writeRecord(built, { backup });
  mkdirSync(join(elsewhere, ".orbit-restore"), { mode: 0o700 });
  writeFileSync(join(elsewhere, ".orbit-restore", "restore.journal"), journalText(owner), { mode: 0o600 });
  writeFileSync(join(built.dir, ".orbit-install-id"), `${OURS}\n`);
  return { dir: built.dir, elsewhere, backup };
}
const rollbackStopped = (owner) => journalElsewhere(FOLDERS.find((folder) => folder.id === "rollback-stopped").build(), owner);
/** The new version may have started, and the backup its record names is gone. */
function backupGone(owner) {
  const folder = journalElsewhere(stoppedFolder(), owner);
  rmSync(folder.backup);
  return folder;
}

beforeAll(async () => {
  await buildTemplates();
});

describe("install.sh --update, a forward run with an unfinished restore in the backup folder its record names (#2028)", () => {
  it.each([
    ["a stopped rollback, the journal this install's", () => rollbackStopped(OURS)],
    ["a stopped rollback, the journal naming no install", () => rollbackStopped(null)],
    ["the record's backup gone, the journal this install's", () => backupGone(OURS)],
  ])("%s: refused as for this run's own backup folder, the command names the folder, nothing touched", (_label, build) => {
    const { dir, elsewhere } = build();
    const before = unchangedView(dir);
    const backups = treeSnapshot(elsewhere);
    const own = forward(dir, { ORBIT_BACKUP_DIR: elsewhere });
    const result = forward(dir);
    expect(treeSnapshot(elsewhere), "the journal and the backup, byte for byte").toEqual(backups);
    expect(forwardRecords(dir), "no forward record").toEqual([]);
    expectUnchanged(result, dir, before, { pulled: true });
    const command = `ORBIT_BACKUP_DIR=${elsewhere} ${RECOVER_LINE}`;
    expect(recoveryCommands(result.stdout)).toEqual([`recovery-command: ${command}`]);
    expect(said(result)).toContain(`Orbit installer:   ${command}`);
    expect(said(result), "the same words").toEqual(said(own));
    expect(terminalFailure(result.stdout)).toMatch(/ action=repair( |$)/u);
  });

  it("the journal another install's: the forward run ends healthy, the journal and the backup untouched", () => {
    const { dir, elsewhere } = rollbackStopped(THEIRS);
    const before = treeSnapshot(dir);
    const backups = treeSnapshot(elsewhere);
    const result = forward(dir);
    expectForwardDone(result, dir, before);
    expect(treeSnapshot(elsewhere)).toEqual(backups);
  });
});
