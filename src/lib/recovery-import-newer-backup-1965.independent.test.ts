import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runBackup, runExportRecoveryBundle, runImportRecoveryBundle } from "./backup-restore-cli";
import { createTar, extractTar } from "./recovery-bundle";
import { CORRESPONDENCE_QUERIES, type CorrespondenceReports, type RestoreDockerAdapter, deriveRestorePaths } from "./restore-engine";

// Independent test for #1965's recovery-import rule, written from the spec
// only: a backup made by a newer Orbit is refused (reason
// backup-newer-than-orbit) in the full run, before Orbit is stopped or the
// document key is swapped. Ruling A-S2 on #1965 (2026-11-30): the --preflight
// run has no key, cannot verify the backup first, and so does not check the
// backup's migrations; the full run checks them after the passphrase, the
// backup's HMAC and the dump's checksum pass.

const DOC_ID = "11111111-1111-4111-8111-111111111111";
const LIVE_KEK = "a".repeat(64);
const BACKUP_KEK = "d".repeat(64);
const LIVE_KEY = "c".repeat(64);
const BACKUP_KEY = "e".repeat(64);
const PASSPHRASE = "correct horse battery staple";
const IMAGE = ["m1", "m2", "m3"];

const NEWER_LINE =
  "preflight/migrations failed; this backup was made by a newer Orbit than this one. Update Orbit to the release that made the backup, or newer, then restore again. Nothing was changed.";
const MISMATCH_LINE =
  "preflight/migrations failed; this backup's database history doesn't match this Orbit's. Restore it with the Orbit release that made it. Nothing was changed.";

function reports(key: string, len: number): CorrespondenceReports {
  return {
    crypto: `${DOC_ID}|${key}|${len}|available\n`,
    visible: `${DOC_ID}|available|${key}|${len}\n`,
    attachments: "",
    staging: "",
    documentStaging: "",
    transientCount: "0",
  };
}

function field(query: string): keyof CorrespondenceReports {
  const hit = Object.entries(CORRESPONDENCE_QUERIES).find(([, text]) => text === query);
  if (!hit) throw new Error("unknown query");
  return hit[0] as keyof CorrespondenceReports;
}

function tree(root: string, key: string, len: number): void {
  rmSync(root, { recursive: true, force: true });
  const dir = join(root, "objects", key.slice(0, 2), key.slice(2, 4));
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, "staging"), { recursive: true });
  writeFileSync(join(dir, `${key}.bin`), Buffer.alloc(len, 5));
}

/** In-memory adapter; every call is logged so tests can assert on stop and key-swap ordering. */
class Fake implements RestoreDockerAdapter {
  calls: string[] = [];
  /** What the staged backup's migration journal reads as. */
  journal: string[] | null = [...IMAGE];
  journalThrows = false;
  private live: CorrespondenceReports;
  private stages = new Map<string, CorrespondenceReports>();
  constructor(
    private root: string,
    key: string,
    len: number,
  ) {
    this.live = reports(key, len);
  }
  private log(name: string): void {
    this.calls.push(name);
  }
  stopApp(): boolean {
    this.log("stopApp");
    return true;
  }
  startApp(): boolean {
    this.log("startApp");
    return true;
  }
  dumpDatabase(out: string): void {
    writeFileSync(out, JSON.stringify(this.live));
  }
  pgRestoreListOk(p: string): boolean {
    try {
      JSON.parse(readFileSync(p, "utf8"));
      return true;
    } catch {
      return false;
    }
  }
  collectDocumentsArchive(out: string): void {
    createTar(this.root, out, ["."]);
  }
  recordRecoveryBundleExported(): void {}
  listStageDatabases(): string[] {
    return [...this.stages.keys()];
  }
  createStageDatabase(name: string): void {
    this.log("createStage");
    this.stages.set(name, reports("0".repeat(64), 0));
  }
  dropStageDatabase(name: string): void {
    this.log("dropStage");
    this.stages.delete(name);
  }
  restoreDumpToDatabase(name: string, dump: string): boolean {
    this.stages.set(name, JSON.parse(readFileSync(dump, "utf8")));
    return true;
  }
  restoreMigrationJournalToDatabase(): boolean {
    return true;
  }
  queryAppliedMigrations(): string[] | null {
    if (this.journalThrows) throw new Error("boom");
    return this.journal;
  }
  restoreActiveDatabase(dump: string): boolean {
    this.log("restoreActiveDatabase");
    this.live = JSON.parse(readFileSync(dump, "utf8"));
    return true;
  }
  replaceDocumentsFromArchive(archive: string): boolean {
    this.log("replaceDocuments");
    rmSync(this.root, { recursive: true, force: true });
    mkdirSync(this.root, { recursive: true });
    extractTar(archive, this.root);
    return true;
  }
  resetScanRecoveryLeases(): boolean {
    return true;
  }
  queryReport(name: string, query: string): string {
    const r = this.stages.get(name);
    if (!r) throw new Error("no stage");
    return r[field(query)];
  }
  queryActiveReport(query: string): string {
    return this.live[field(query)];
  }
  waitForHealth(): boolean {
    return true;
  }
  measureLiveDatabaseSizeBytes(): number {
    return 1024;
  }
  measureLiveDocumentTreeKib(): number {
    return 1;
  }
  measureDocumentVolumeAvailableKib(): number {
    return 1_000_000;
  }
}

let box: string;
beforeEach(() => {
  box = mkdtempSync(join(tmpdir(), "orbit-1965-indep-"));
});
afterEach(() => {
  rmSync(box, { recursive: true, force: true });
});

function recoveryBundle(): string {
  const src = join(box, "src-docs");
  tree(src, BACKUP_KEY, 22);
  const adapter = new Fake(src, BACKUP_KEY, 22);
  const { finalTarPath } = runBackup({ backupDirectory: join(box, "src-backups"), documentKekHex: BACKUP_KEK, adapter, now: new Date("2026-01-01T00:00:00Z") });
  return runExportRecoveryBundle({
    sourceBundlePath: finalTarPath,
    documentKekHex: BACKUP_KEK,
    passphrase: PASSPHRASE,
    passphraseConfirmation: PASSPHRASE,
    backupDirectory: join(box, "recovery-backups"),
    adapter,
    now: new Date(),
  }).finalPath;
}

function setup(journal: string[] | null) {
  const recoveryBundlePath = recoveryBundle();
  const docs = join(box, "live-docs");
  tree(docs, LIVE_KEY, 10);
  const adapter = new Fake(docs, LIVE_KEY, 10);
  adapter.journal = journal;
  const kekFile = join(box, "live-kek");
  writeFileSync(kekFile, `${LIVE_KEK}\n`, { mode: 0o600 });
  const backupDirectory = join(box, "target-backups");
  mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });
  const run = (preflightOnly: boolean) =>
    runImportRecoveryBundle({
      recoveryBundlePath,
      passphrase: PASSPHRASE,
      liveDocumentKekFile: kekFile,
      backupDirectory,
      adapter,
      imageMigrationHashes: IMAGE,
      importConfirmed: true,
      confirmRestore: () => true,
      preflightOnly,
    });
  return { adapter, kekFile, backupDirectory, run };
}

function refusal(fn: () => unknown): { code?: string; message: string } {
  try {
    fn();
  } catch (e) {
    return e as { code?: string; message: string };
  }
  throw new Error("expected a refusal, but the run returned");
}

describe("recovery import: backup newer than this Orbit (#1965)", () => {
  const newer = [...IMAGE, "m4"];

  it("refuses in the full run with backup-newer-than-orbit and the exact line", () => {
    const { run } = setup(newer);
    const e = refusal(() => run(false));
    expect(e.code).toBe("backup-newer-than-orbit");
    expect(e.message).toContain(NEWER_LINE);
  });

  it("--preflight run: returns without refusing and leaves everything untouched (the backup's migrations are not checked there)", () => {
    const { adapter, kekFile, backupDirectory, run } = setup(newer);
    expect(run(true)).toEqual({ outcome: "preflight-passed" });
    expect(adapter.calls).not.toContain("stopApp");
    expect(adapter.calls).not.toContain("restoreActiveDatabase");
    expect(adapter.calls).not.toContain("replaceDocuments");
    expect(readFileSync(kekFile, "utf8").trim()).toBe(LIVE_KEK);
    expect(existsSync(`${kekFile}.import-rollback`)).toBe(false);
    expect(existsSync(deriveRestorePaths(backupDirectory, kekFile).journalPath)).toBe(false);
    expect(adapter.listStageDatabases()).toEqual([]);
  });

  it("full run: at the refusal Orbit is not stopped, the key is not swapped, nothing is restored", () => {
    const { adapter, kekFile, backupDirectory, run } = setup(newer);
    refusal(() => run(false));
    expect(adapter.calls).not.toContain("stopApp");
    expect(adapter.calls).not.toContain("restoreActiveDatabase");
    expect(adapter.calls).not.toContain("replaceDocuments");
    expect(readFileSync(kekFile, "utf8").trim()).toBe(LIVE_KEK);
    expect(existsSync(`${kekFile}.import-rollback`)).toBe(false);
    expect(existsSync(deriveRestorePaths(backupDirectory, kekFile).journalPath)).toBe(false);
    // Whatever stage database was created is dropped again.
    expect(adapter.listStageDatabases()).toEqual([]);
  });

  it("a newer backup with several extra entries is refused the same way", () => {
    const { run } = setup([...IMAGE, "m4", "m5"]);
    expect(refusal(() => run(false)).code).toBe("backup-newer-than-orbit");
  });
});

describe("recovery import: different history (#1965)", () => {
  it("full run: an entry that differs at the same position is refused with backup-migrations-mismatch, before any change", () => {
    const { adapter, kekFile, run } = setup(["m1", "other", "m3"]);
    const e = refusal(() => run(false));
    expect(e.code).toBe("backup-migrations-mismatch");
    expect(e.message).toContain(MISMATCH_LINE);
    expect(adapter.calls).not.toContain("stopApp");
    expect(adapter.calls).not.toContain("restoreActiveDatabase");
    expect(adapter.calls).not.toContain("replaceDocuments");
    expect(readFileSync(kekFile, "utf8").trim()).toBe(LIVE_KEK);
    expect(existsSync(`${kekFile}.import-rollback`)).toBe(false);
  });

  it("--preflight run: a different history is not checked, the run returns and changes nothing", () => {
    const { adapter, kekFile, run } = setup(["m1", "other", "m3"]);
    expect(run(true)).toEqual({ outcome: "preflight-passed" });
    expect(adapter.calls).not.toContain("stopApp");
    expect(readFileSync(kekFile, "utf8").trim()).toBe(LIVE_KEK);
  });

  it("a differing entry plus extra entries is still a mismatch, not newer", () => {
    const { run } = setup(["m1", "other", "m3", "m4"]);
    expect(refusal(() => run(false)).code).toBe("backup-migrations-mismatch");
  });
});

describe("recovery import: older or empty journal goes through (#1965)", () => {
  it.each([
    ["older (strict prefix)", ["m1", "m2"]],
    ["equal", [...IMAGE]],
    ["empty but readable", []],
  ])("%s: --preflight passes and stops nothing", (_name, journal) => {
    const { adapter, run } = setup(journal);
    expect(run(true)).toEqual({ outcome: "preflight-passed" });
    expect(adapter.calls).not.toContain("stopApp");
  });

  it.each([
    ["older (strict prefix)", ["m1", "m2"]],
    ["empty but readable", []],
  ])("%s: the full run completes the normal import and swaps the key", (_name, journal) => {
    const { adapter, kekFile, run } = setup(journal);
    expect(run(false)).toEqual({ outcome: "completed" });
    expect(adapter.calls).toContain("stopApp");
    expect(readFileSync(kekFile, "utf8").trim()).toBe(BACKUP_KEK);
  });
});

describe("recovery import: unreadable journal (spec: refuse, backup-migrations-unreadable)", () => {
  it("full run: refuses a missing journal before Orbit is touched", () => {
    const { adapter, kekFile, run } = setup(null);
    expect(refusal(() => run(false)).code).toBe("backup-migrations-unreadable");
    expect(adapter.calls).not.toContain("stopApp");
    expect(adapter.calls).not.toContain("restoreActiveDatabase");
    expect(adapter.calls).not.toContain("replaceDocuments");
    expect(readFileSync(kekFile, "utf8").trim()).toBe(LIVE_KEK);
  });

  it("--preflight run: a missing journal is not checked, the run returns and stops nothing", () => {
    const { adapter, run } = setup(null);
    expect(run(true)).toEqual({ outcome: "preflight-passed" });
    expect(adapter.calls).not.toContain("stopApp");
  });
});
