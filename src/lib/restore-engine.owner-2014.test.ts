import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// #2014 review (size cap): the id file and the marker are never read whole when
// over 4096 bytes. node:fs is passed through unchanged, except that every
// readFileSync of a file named .orbit-install-id or .orbit-restore-pending that
// is over 4096 bytes is recorded here, whether it is given a path or a
// descriptor. Only the size-cap tests look at the record.
const oversizeReads = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((file: unknown, ...rest: unknown[]) => {
    try {
      const path = typeof file === "number" ? actual.readlinkSync(`/proc/self/fd/${file}`) : String(file);
      const size = typeof file === "number" ? actual.fstatSync(file).size : actual.statSync(path).size;
      if (size > 4096 && /\/\.orbit-(install-id|restore-pending)$/u.test(path)) oversizeReads.paths.push(path);
    } catch {
      // Not a file this record is about.
    }
    return (actual.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});

import { runBackup, runExportRecoveryBundle, runFinishRestore, runImportRecoveryBundle, runRecoverRestore, runRestore } from "./backup-restore-cli";
import { RecoveryBundleRefusal, createTar, extractTar } from "./recovery-bundle";
import { CORRESPONDENCE_QUERIES, type CorrespondenceReports, type RestoreDockerAdapter, type RestorePaths, deriveRestorePaths, recoverRestore } from "./restore-engine";

// #2014 (decision note, sections 2 to 5): a restore journal records which
// install wrote it, and every reader compares that owner before acting.
// Written from the specification alone, before the change; the fake adapter
// and helpers are copied from backup-restore-cli.test.ts.
//
// Two installs, A and B, share one backup folder (unsupported, but guarded).
// Each has its own deployment folder, document key and live data.
//
// Names chosen here, where the note gives none:
// - The engine learns the deployment folder from a third argument:
//   deriveRestorePaths(backupDirectory, documentKekFile, deploymentDirectory),
//   kept on the paths (paths.deploymentDirectory).
// - runBackup, runExportRecoveryBundle and runImportRecoveryBundle take a
//   `deploymentDirectory` option.
// - ORBIT_RESTORE_CLAIM's raw value reaches the engine as a `restoreClaim`
//   option on recoverRestore, runRecoverRestore, runFinishRestore and runRestore.
// - L4's code is `install-id-unwritable`.
// Refusals are matched on { code, message }, not on the error class.

const DOCUMENT_ID = "11111111-1111-4111-8111-111111111111";
const LIVE_KEK_A = "a".repeat(64);
const LIVE_KEK_B = "b".repeat(64);
const KEY_A = "c".repeat(64);
const KEY_B = "d".repeat(64);
const BUNDLE_KEY = "e".repeat(64);
const ID_A = "0123456789abcdef0123456789abcdef";
const ID_B = "fedcba9876543210fedcba9876543210";
const ID_PATTERN = /^[0-9a-f]{32}\n$/u;

const TEST_IMAGE_MIGRATIONS: readonly string[] = ["test-migration"];

const L1 = (theirs: string, ours: string): string =>
  `preflight/owner failed; the unfinished restore in this backup folder belongs to another Orbit install (${theirs}; this one is ${ours}), so nothing was changed. Finish it from that install's folder. Each install needs its own backup folder: set ORBIT_BACKUP_DIR to one that only this install uses.`;
const L2 =
  "preflight/owner failed; the unfinished restore in this backup folder was started by an older version of Orbit and does not say which install it belongs to, so nothing was changed. If this is the only install that uses this backup folder, run ORBIT_RESTORE_CLAIM=yes bash scripts/restore.sh --recover to roll that restore back, or ORBIT_RESTORE_CLAIM=yes bash scripts/restore.sh --finish if Orbit is running the restored data. If another install uses the folder too, run the command from the install that started the restore.";
const L3 =
  "preflight/owner failed; .orbit-install-id in this folder is not a readable install id, so Orbit cannot tell whether the unfinished restore is this install's. Nothing was changed. Check that file; do not delete it while a restore is unfinished.";
const L4 = "preflight/owner failed; could not write .orbit-install-id in this folder, so the restore was not started and nothing was changed.";
const JOURNAL_INVALID = "recovery/journal failed; the restore journal is invalid and must be reviewed by an operator.";
const BACKUP_UNFINISHED = "A restore has not been finished; run bash scripts/restore.sh --finish once Orbit is healthy, or --recover to roll it back.";
const RESTORE_JOURNAL_EXISTS = "preflight/journal failed; an unfinished restore exists; run bash scripts/restore.sh --recover before starting a new restore.";

function reportsFor(storageKey: string, contentLength: number): CorrespondenceReports {
  return {
    crypto: `${DOCUMENT_ID}|${storageKey}|${contentLength}|available\n`,
    visible: `${DOCUMENT_ID}|available|${storageKey}|${contentLength}\n`,
    attachments: "",
    staging: "",
    documentStaging: "",
    transientCount: "0",
  };
}

function lookupReportField(reports: CorrespondenceReports, query: string): string {
  const entry = (Object.entries(CORRESPONDENCE_QUERIES) as Array<[keyof CorrespondenceReports, string]>).find(([, text]) => text === query);
  if (!entry) throw new Error(`unrecognised correspondence query: ${query}`);
  return reports[entry[0]];
}

function buildDocumentTree(root: string, storageKey: string, contentLength: number, fillByte = 5): void {
  rmSync(root, { recursive: true, force: true });
  const objectDir = join(root, "objects", storageKey.slice(0, 2), storageKey.slice(2, 4));
  mkdirSync(objectDir, { recursive: true });
  mkdirSync(join(root, "staging"), { recursive: true });
  writeFileSync(join(objectDir, `${storageKey}.bin`), Buffer.alloc(contentLength, fillByte));
}

/** As backup-restore-cli.test.ts's FakeAdapter: a real document tree and an in-memory database. */
class FakeAdapter implements RestoreDockerAdapter {
  appRunning = true;
  stopCalls = 0;
  healthOk = true;
  restoreActiveDatabaseOk = true;
  readonly openStageDatabases = new Set<string>();
  private liveReports: CorrespondenceReports;
  private readonly stageContents = new Map<string, CorrespondenceReports>();

  constructor(
    private liveDocumentsRoot: string,
    initialStorageKey: string,
    initialContentLength: number,
  ) {
    this.liveReports = reportsFor(initialStorageKey, initialContentLength);
  }

  stopApp(): boolean {
    this.stopCalls += 1;
    this.appRunning = false;
    return true;
  }
  startApp(): boolean {
    this.appRunning = true;
    return true;
  }
  dumpDatabase(outputPath: string): void {
    writeFileSync(outputPath, JSON.stringify(this.liveReports));
  }
  pgRestoreListOk(dumpPath: string): boolean {
    try {
      JSON.parse(readFileSync(dumpPath, "utf8"));
      return true;
    } catch {
      return false;
    }
  }
  collectDocumentsArchive(outputPath: string): void {
    createTar(this.liveDocumentsRoot, outputPath, ["."]);
  }
  recordRecoveryBundleExported(): void {
    if (this.liveDocumentsRoot === "") throw new RecoveryBundleRefusal("record failed", "recovery-bundle-record-failed");
  }
  listStageDatabases(): string[] {
    return [...this.openStageDatabases].filter((name) => name.startsWith("orbit_restore_stage_"));
  }
  createStageDatabase(name: string): void {
    this.openStageDatabases.add(name);
  }
  /** #1965: the stage database's migration journal reads as this image's own. */
  queryAppliedMigrations(): string[] | null {
    return [...TEST_IMAGE_MIGRATIONS];
  }
  restoreMigrationJournalToDatabase(): boolean {
    return true;
  }
  dropStageDatabase(name: string): void {
    this.openStageDatabases.delete(name);
    this.stageContents.delete(name);
  }
  restoreDumpToDatabase(name: string, dumpPath: string): boolean {
    this.stageContents.set(name, JSON.parse(readFileSync(dumpPath, "utf8")) as CorrespondenceReports);
    return true;
  }
  restoreActiveDatabase(dumpPath: string): boolean {
    if (!this.restoreActiveDatabaseOk) return false;
    this.liveReports = JSON.parse(readFileSync(dumpPath, "utf8")) as CorrespondenceReports;
    return true;
  }
  replaceDocumentsFromArchive(archivePath: string): boolean {
    rmSync(this.liveDocumentsRoot, { recursive: true, force: true });
    mkdirSync(this.liveDocumentsRoot, { recursive: true });
    extractTar(archivePath, this.liveDocumentsRoot);
    return true;
  }
  resetScanRecoveryLeases(): boolean {
    return true;
  }
  queryReport(name: string, query: string): string {
    const reports = this.stageContents.get(name);
    if (!reports) throw new Error(`no staged content for ${name}`);
    return lookupReportField(reports, query);
  }
  queryActiveReport(query: string): string {
    return lookupReportField(this.liveReports, query);
  }
  waitForHealth(): boolean {
    return this.healthOk && this.appRunning;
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

let sandbox: string;
let shared: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "orbit-restore-owner-"));
  shared = join(sandbox, "shared-backups");
  mkdirSync(shared, { recursive: true, mode: 0o700 });
});

afterEach(() => {
  for (const dir of [sandbox]) {
    try {
      chmodSync(join(dir, "install-a"), 0o700);
      chmodSync(join(dir, "install-b"), 0o700);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Install {
  deployDir: string;
  kekFile: string;
  liveKek: string;
  docsRoot: string;
  liveKey: string;
  adapter: FakeAdapter;
  paths: RestorePaths;
  idFile: string;
  marker: string;
}

/** One install: its own deployment folder (with `id` in .orbit-install-id, or none), key and live data, using the shared backup folder. */
function install(name: "a" | "b", id: string | null): Install {
  const deployDir = join(sandbox, `install-${name}`);
  mkdirSync(join(deployDir, ".orbit-secrets"), { recursive: true, mode: 0o700 });
  const kekFile = join(deployDir, ".orbit-secrets", "document-kek");
  const liveKek = name === "a" ? LIVE_KEK_A : LIVE_KEK_B;
  writeFileSync(kekFile, `${liveKek}\n`, { mode: 0o600 });
  const liveKey = name === "a" ? KEY_A : KEY_B;
  const docsRoot = join(sandbox, `live-docs-${name}`);
  buildDocumentTree(docsRoot, liveKey, name === "a" ? 10 : 12);
  const adapter = new FakeAdapter(docsRoot, liveKey, name === "a" ? 10 : 12);
  const idFile = join(deployDir, ".orbit-install-id");
  if (id !== null) writeFileSync(idFile, `${id}\n`);
  const paths = (deriveRestorePaths as (...args: string[]) => RestorePaths)(shared, kekFile, deployDir);
  return { deployDir, kekFile, liveKek, docsRoot, liveKey, adapter, paths, idFile, marker: join(deployDir, ".orbit-restore-pending") };
}

let bundleCount = 0;
/** A real backup bundle, made in a folder of its own, encrypted with `documentKekHex` (A's live key unless told otherwise). */
function bundle(documentKekHex = LIVE_KEK_A): string {
  bundleCount += 1;
  const root = join(sandbox, `bundle-source-${bundleCount}`);
  buildDocumentTree(root, BUNDLE_KEY, 22);
  const adapter = new FakeAdapter(root, BUNDLE_KEY, 22);
  return runBackup({ backupDirectory: join(sandbox, `bundle-backups-${bundleCount}`), documentKekHex, adapter, now: new Date("2026-01-01T00:00:00Z") }).finalTarPath;
}

/**
 * Install `who` restores a backup over its data and has not yet run --finish: the journal and checkpoint are left in the shared folder.
 * The backup is made with the same key the restore uses, so the restore can open it whichever install runs it.
 */
function unfinishedRestoreBy(who: Install, documentKekHex = who.liveKek): void {
  const result = runRestore({
    imageMigrationHashes: TEST_IMAGE_MIGRATIONS,
    backupTarPath: bundle(documentKekHex),
    documentKekHex,
    paths: who.paths,
    adapter: who.adapter,
    workDir: mkdtempSync(join(sandbox, "restore-work-")),
    confirm: () => true,
  });
  expect(result.outcome).toBe("completed");
  expect(existsSync(who.paths.journalPath)).toBe(true);
}

const journalOf = (i: Install): string => readFileSync(i.paths.journalPath, "utf8");
/** A journal as an older release writes it: no install_id line. The file keeps its mode. */
function asOlderRelease(i: Install): void {
  writeFileSync(i.paths.journalPath, journalOf(i).replace(/^install_id=.*\n/gmu, ""));
}

/** Everything a refusal must leave as it was, for install `who` and the shared folder. */
function snapshot(who: Install): Record<string, string> {
  const restoreRoot = who.paths.restoreRoot;
  const files: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files[path] = readFileSync(path).toString("base64");
    }
  };
  if (existsSync(restoreRoot)) walk(restoreRoot);
  walk(who.docsRoot);
  files.kek = readFileSync(who.kekFile, "utf8");
  files.database = who.adapter.queryActiveReport(CORRESPONDENCE_QUERIES.crypto);
  files.idFile = existsSync(who.idFile) ? readFileSync(who.idFile, "utf8") : "absent";
  files.marker = existsSync(who.marker) ? readFileSync(who.marker, "utf8") : "absent";
  return files;
}

function refusalOf(action: () => unknown): { code?: string; message?: string } | "no refusal" {
  try {
    action();
  } catch (error) {
    return error as { code?: string; message?: string };
  }
  return "no refusal";
}

const recover = (who: Install, restoreClaim?: string) =>
  runRecoverRestore({ adapter: who.adapter, paths: who.paths, workDir: mkdtempSync(join(sandbox, "recover-work-")), restoreClaim } as Parameters<typeof runRecoverRestore>[0]);
const finish = (who: Install, restoreClaim?: string) => runFinishRestore({ paths: who.paths, restoreClaim } as Parameters<typeof runFinishRestore>[0]);
const MODES: Array<[string, (who: Install, claim?: string) => unknown]> = [
  ["--recover", recover],
  ["--finish", finish],
];

describe("#2014 the install id file and the journal's install_id line", () => {
  it("a fresh restore in a folder with no id file makes one: 32 lowercase hex and a newline, and the journal names it", () => {
    const a = install("a", null);
    unfinishedRestoreBy(a);
    const id = readFileSync(a.idFile, "utf8");
    expect(id).toMatch(ID_PATTERN);
    expect(lstatSync(a.idFile).isFile()).toBe(true);
    expect(journalOf(a).split("\n")).toContain(`install_id=${id.trim()}`);
    expect(journalOf(a)).toContain("format_version=1\n");
  });

  it("a fresh restore never rewrites an existing id file, and its journal carries that id once", () => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    expect(readFileSync(a.idFile, "utf8")).toBe(`${ID_A}\n`);
    expect(journalOf(a).split("\n").filter((line) => line.startsWith("install_id="))).toEqual([`install_id=${ID_A}`]);
  });

  it("two installs that each make their id get different ids", () => {
    const a = install("a", null);
    unfinishedRestoreBy(a);
    runFinishRestore({ paths: a.paths });
    const b = install("b", null);
    unfinishedRestoreBy(b);
    expect(readFileSync(b.idFile, "utf8")).toMatch(ID_PATTERN);
    expect(readFileSync(b.idFile, "utf8")).not.toBe(readFileSync(a.idFile, "utf8"));
  });

  it.skipIf(process.getuid?.() === 0)("a fresh restore that cannot write the id file refuses with L4 (install-id-unwritable) before anything is changed", () => {
    const a = install("a", null);
    chmodSync(a.deployDir, 0o555);
    const before = snapshot(a);
    const refusal = refusalOf(() =>
      runRestore({ imageMigrationHashes: TEST_IMAGE_MIGRATIONS, backupTarPath: bundle(), documentKekHex: a.liveKek, paths: a.paths, adapter: a.adapter, workDir: mkdtempSync(join(sandbox, "restore-work-")), confirm: () => true }),
    );
    chmodSync(a.deployDir, 0o700);
    expect(refusal).toMatchObject({ code: "install-id-unwritable", message: L4 });
    expect(existsSync(a.paths.journalPath)).toBe(false);
    expect(a.adapter.stopCalls).toBe(0);
    expect(snapshot(a)).toEqual(before);
  });

  it("the recovery import's inner restore makes the id file, and its journal names it", () => {
    const passphrase = "correct horse battery staple";
    const sourceRoot = join(sandbox, "import-source");
    buildDocumentTree(sourceRoot, BUNDLE_KEY, 22);
    const sourceAdapter = new FakeAdapter(sourceRoot, BUNDLE_KEY, 22);
    const sourceBundlePath = runBackup({ backupDirectory: join(sandbox, "import-source-backups"), documentKekHex: BUNDLE_KEY, adapter: sourceAdapter, now: new Date() }).finalTarPath;
    const { finalPath } = runExportRecoveryBundle({
      sourceBundlePath,
      documentKekHex: BUNDLE_KEY,
      passphrase,
      passphraseConfirmation: passphrase,
      backupDirectory: join(sandbox, "import-recovery-backups"),
      adapter: sourceAdapter,
      now: new Date(),
    });
    const a = install("a", null);
    const result = runImportRecoveryBundle({
      imageMigrationHashes: TEST_IMAGE_MIGRATIONS,
      recoveryBundlePath: finalPath,
      passphrase,
      liveDocumentKekFile: a.kekFile,
      backupDirectory: shared,
      deploymentDirectory: a.deployDir,
      adapter: a.adapter,
      importConfirmed: true,
      confirmRestore: () => true,
    } as Parameters<typeof runImportRecoveryBundle>[0]);
    expect(result.outcome).toBe("completed");
    const id = readFileSync(a.idFile, "utf8");
    expect(id).toMatch(ID_PATTERN);
    expect(journalOf(a).split("\n")).toContain(`install_id=${id.trim()}`);
  });

  it("backup and export never make the id file (passes today)", () => {
    const a = install("a", null);
    const sourceBundlePath = runBackup({ backupDirectory: shared, documentKekHex: a.liveKek, deploymentDirectory: a.deployDir, adapter: a.adapter, now: new Date("2026-03-03T00:00:00Z") } as Parameters<
      typeof runBackup
    >[0]).finalTarPath;
    const passphrase = "correct horse battery staple";
    runExportRecoveryBundle({
      sourceBundlePath,
      documentKekHex: a.liveKek,
      passphrase,
      passphraseConfirmation: passphrase,
      backupDirectory: shared,
      deploymentDirectory: a.deployDir,
      adapter: a.adapter,
      now: new Date("2026-03-03T00:00:01Z"),
    } as Parameters<typeof runExportRecoveryBundle>[0]);
    expect(existsSync(a.idFile)).toBe(false);
  });
});

describe("#2014 --recover and --finish: another install's journal (rule 2, L1, journal-other-install)", () => {
  it.each(MODES)("%s from B refuses with L1 and changes nothing of B's or the shared folder's", (_mode, act) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    const b = install("b", ID_B);
    const before = snapshot(b);
    expect(refusalOf(() => act(b))).toMatchObject({ code: "journal-other-install", message: L1(ID_A, ID_B) });
    expect(snapshot(b)).toEqual(before);
    expect(b.adapter.stopCalls).toBe(0);
  });

  it.each(MODES)("%s from B with no id file says `not named yet`, and makes no id file", (_mode, act) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    const b = install("b", null);
    const before = snapshot(b);
    expect(refusalOf(() => act(b))).toMatchObject({ code: "journal-other-install", message: L1(ID_A, "not named yet") });
    expect(snapshot(b)).toEqual(before);
    expect(existsSync(b.idFile)).toBe(false);
  });

  it.each(MODES)("%s from B with ORBIT_RESTORE_CLAIM=yes still refuses with L1", (_mode, act) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    const b = install("b", ID_B);
    const before = snapshot(b);
    expect(refusalOf(() => act(b, "yes"))).toMatchObject({ code: "journal-other-install", message: L1(ID_A, ID_B) });
    expect(snapshot(b)).toEqual(before);
  });

  it.each(MODES)("%s from B still refuses with L1 when B has a marker naming the journal", (_mode, act) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    const b = install("b", ID_B);
    writeFileSync(b.marker, `${b.paths.journalPath}\n`);
    const before = snapshot(b);
    expect(refusalOf(() => act(b))).toMatchObject({ code: "journal-other-install", message: L1(ID_A, ID_B) });
    expect(snapshot(b)).toEqual(before);
  });

  it("recoverRestore itself (not only the CLI wrapper) refuses with L1", () => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    const b = install("b", ID_B);
    const before = snapshot(b);
    const refusal = refusalOf(() =>
      recoverRestore({ adapter: b.adapter, paths: b.paths, workDir: mkdtempSync(join(sandbox, "recover-work-")), restoreClaim: "yes" } as Parameters<typeof recoverRestore>[0]),
    );
    expect(refusal).toMatchObject({ code: "journal-other-install", message: L1(ID_A, ID_B) });
    expect(snapshot(b)).toEqual(before);
  });

  it("--recover from B decides before it drops a leftover stage database", () => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    const b = install("b", ID_B);
    b.adapter.openStageDatabases.add("orbit_restore_stage_leftover");
    expect(refusalOf(() => recover(b))).toMatchObject({ code: "journal-other-install" });
    expect(b.adapter.openStageDatabases.has("orbit_restore_stage_leftover")).toBe(true);
  });

  it("an install whose id file was deleted while its own restore was unfinished is refused with L1 (known limit, section 7)", () => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    rmSync(a.idFile);
    expect(refusalOf(() => recover(a))).toMatchObject({ code: "journal-other-install", message: L1(ID_A, "not named yet") });
  });
});

describe("#2014 --recover and --finish: this install's own journal (rule 1) goes on as today", () => {
  it("--recover from A completes and puts A's data back (passes today)", () => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    expect(recover(a).outcome).toBe("completed");
    expect(a.adapter.queryActiveReport(CORRESPONDENCE_QUERIES.crypto)).toBe(reportsFor(KEY_A, 10).crypto);
    expect(existsSync(a.paths.journalPath)).toBe(false);
  });

  it("--finish from A removes the journal (passes today)", () => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    finish(a);
    expect(existsSync(a.paths.journalPath)).toBe(false);
  });
});

describe("#2014 --recover and --finish: a journal with no install_id (rules 3 and 4)", () => {
  it.each(MODES.flatMap(([mode, act]) => [undefined, "", "no", "YES", "yes ", " yes", "true"].map((claim) => [mode, String(JSON.stringify(claim)), act, claim] as const)))(
    "%s with no marker and ORBIT_RESTORE_CLAIM=%s refuses with L2 (journal-owner-unknown) and changes nothing",
    (_mode, _shown, act, claim) => {
      const a = install("a", ID_A);
      unfinishedRestoreBy(a);
      asOlderRelease(a);
      const before = snapshot(a);
      const stopsBefore = a.adapter.stopCalls;
      expect(refusalOf(() => act(a, claim))).toMatchObject({ code: "journal-owner-unknown", message: L2 });
      expect(snapshot(a)).toEqual(before);
      expect(a.adapter.stopCalls).toBe(stopsBefore);
    },
  );

  it.each(MODES)("%s with ORBIT_RESTORE_CLAIM=yes goes on as for this install's journal (passes today)", (_mode, act) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    asOlderRelease(a);
    act(a, "yes");
    expect(existsSync(a.paths.journalPath)).toBe(false);
  });

  it.each(MODES)("%s goes on when this folder's marker, there before the run, names the journal (rule 3; passes today)", (_mode, act) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    asOlderRelease(a);
    writeFileSync(a.marker, `${a.paths.journalPath}\n`);
    act(a);
    expect(existsSync(a.paths.journalPath)).toBe(false);
  });

  it.each(MODES)("%s with a marker naming another path refuses with L2", (_mode, act) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    asOlderRelease(a);
    writeFileSync(a.marker, `${join(sandbox, "elsewhere", "restore.journal")}\n`);
    const before = snapshot(a);
    expect(refusalOf(() => act(a))).toMatchObject({ code: "journal-owner-unknown", message: L2 });
    expect(snapshot(a)).toEqual(before);
  });

  it("--recover with no marker and no id file refuses with L2, and makes no id file", () => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    asOlderRelease(a);
    rmSync(a.idFile);
    expect(refusalOf(() => recover(a))).toMatchObject({ code: "journal-owner-unknown", message: L2 });
    expect(existsSync(a.idFile)).toBe(false);
  });

  it("a claimed recovery whose reapply fails rewrites the journal with this install's install_id", () => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    asOlderRelease(a);
    a.adapter.restoreActiveDatabaseOk = false;
    refusalOf(() => recover(a, "yes"));
    expect(existsSync(a.paths.journalPath), "the journal stays for another --recover").toBe(true);
    expect(journalOf(a).split("\n").filter((line) => line.startsWith("install_id="))).toEqual([`install_id=${ID_A}`]);
    expect(journalOf(a)).toContain("format_version=1\n");
  });

  it("a recovery under the marker rule whose reapply fails also rewrites the journal with this install's install_id", () => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    asOlderRelease(a);
    writeFileSync(a.marker, `${a.paths.journalPath}\n`);
    a.adapter.restoreActiveDatabaseOk = false;
    refusalOf(() => recover(a));
    expect(journalOf(a).split("\n").filter((line) => line.startsWith("install_id="))).toEqual([`install_id=${ID_A}`]);
  });
});

describe("#2014 an unreadable id file with a journal that names an install (rule 5, L3, install-id-unreadable)", () => {
  const BAD: Array<[string, (i: Install) => void]> = [
    ["a directory", (i) => mkdirSync(i.idFile)],
    ["a link to a good id file", (i) => {
      const real = join(sandbox, "real-id");
      writeFileSync(real, `${ID_B}\n`);
      symlinkSync(real, i.idFile);
    }],
    ["other content", (i) => writeFileSync(i.idFile, "not an id\n")],
    ["uppercase hex", (i) => writeFileSync(i.idFile, `${ID_B.toUpperCase()}\n`)],
    ["no newline", (i) => writeFileSync(i.idFile, ID_B)],
    ["a second line", (i) => writeFileSync(i.idFile, `${ID_B}\n${ID_B}\n`)],
    ["31 characters", (i) => writeFileSync(i.idFile, `${ID_B.slice(1)}\n`)],
    ["empty", (i) => writeFileSync(i.idFile, "")],
    // #2014 review: a NUL and more after the id's newline.
    ["a good line, then a NUL and junk", (i) => writeFileSync(i.idFile, `${ID_B}\n\0junk`)],
    // #2014 review (size cap): a good line, then sparse zeros up to 8 MiB.
    ["over 4096 bytes", (i) => {
      writeFileSync(i.idFile, `${ID_B}\n`);
      truncateSync(i.idFile, 8 * 1024 * 1024);
    }],
  ];

  it.each(MODES.flatMap(([mode, act]) => BAD.map(([label, plant]) => [mode, label, act, plant] as const)))("%s with an id file that is %s refuses with L3 and leaves the file alone", (_mode, _label, act, plant) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    const b = install("b", null);
    plant(b);
    const typeBefore = lstatSync(b.idFile).mode;
    const contentBefore = lstatSync(b.idFile).isFile() ? readFileSync(b.idFile, "utf8") : null;
    const journalBefore = journalOf(a);
    expect(refusalOf(() => act(b))).toMatchObject({ code: "install-id-unreadable", message: L3 });
    expect(lstatSync(b.idFile).mode).toBe(typeBefore);
    if (contentBefore !== null) expect(readFileSync(b.idFile, "utf8")).toBe(contentBefore);
    expect(journalOf(a)).toBe(journalBefore);
    expect(b.adapter.stopCalls).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)("--recover with an id file it may not read refuses with L3", () => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    const b = install("b", ID_B);
    chmodSync(b.idFile, 0o000);
    const refusal = refusalOf(() => recover(b));
    chmodSync(b.idFile, 0o600);
    expect(refusal).toMatchObject({ code: "install-id-unreadable", message: L3 });
    expect(readFileSync(b.idFile, "utf8")).toBe(`${ID_B}\n`);
  });
});

describe("#2014 review: an id file or a marker over 4096 bytes is not read whole", () => {
  it.each(MODES)("%s with an id file over 4096 bytes refuses with L3 and never reads it whole", (_mode, act) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    const b = install("b", null);
    writeFileSync(b.idFile, `${ID_B}\n`);
    truncateSync(b.idFile, 8 * 1024 * 1024);
    oversizeReads.paths.length = 0;
    const refusal = refusalOf(() => act(b));
    const reads = [...oversizeReads.paths];
    expect(refusal).toMatchObject({ code: "install-id-unreadable", message: L3 });
    expect(reads, "the id file was read whole").toEqual([]);
    expect(statSync(b.idFile).size).toBe(8 * 1024 * 1024);
  });

  it("a fresh restore with an id file over 4096 bytes refuses with L3, never reads it whole, and changes nothing", () => {
    const a = install("a", null);
    writeFileSync(a.idFile, `${ID_A}\n`);
    truncateSync(a.idFile, 8 * 1024 * 1024);
    oversizeReads.paths.length = 0;
    const refusal = refusalOf(() =>
      runRestore({ imageMigrationHashes: TEST_IMAGE_MIGRATIONS, backupTarPath: bundle(), documentKekHex: a.liveKek, paths: a.paths, adapter: a.adapter, workDir: mkdtempSync(join(sandbox, "restore-work-")), confirm: () => true }),
    );
    const reads = [...oversizeReads.paths];
    expect(refusal).toMatchObject({ code: "install-id-unreadable", message: L3 });
    expect(reads, "the id file was read whole").toEqual([]);
    expect(existsSync(a.paths.journalPath)).toBe(false);
    expect(a.adapter.stopCalls).toBe(0);
  });

  it.each(MODES)("%s with an older journal and a marker over 4096 bytes whose first line names it: not a readable marker, so L2, and never read whole", (_mode, act) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    asOlderRelease(a);
    const first = `${a.paths.journalPath}\n`;
    writeFileSync(a.marker, `${first}${"x".repeat(4097 - Buffer.byteLength(first))}`);
    expect(statSync(a.marker).size).toBe(4097);
    const journalBefore = journalOf(a);
    oversizeReads.paths.length = 0;
    const refusal = refusalOf(() => act(a));
    const reads = [...oversizeReads.paths];
    expect(refusal).toMatchObject({ code: "journal-owner-unknown", message: L2 });
    expect(reads, "the marker was read whole").toEqual([]);
    expect(journalOf(a)).toBe(journalBefore);
  });

  it.each(MODES)("%s with an older journal and a marker of exactly 4096 bytes whose first line names it: rule 3 still holds (passes today)", (_mode, act) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    asOlderRelease(a);
    const first = `${a.paths.journalPath}\n`;
    writeFileSync(a.marker, `${first}${"x".repeat(4096 - Buffer.byteLength(first))}`);
    expect(statSync(a.marker).size).toBe(4096);
    act(a);
    expect(existsSync(a.paths.journalPath)).toBe(false);
  });
});

describe("#2014 a malformed or repeated install_id line is an invalid journal", () => {
  const LINES: Array<[string, (journal: string) => string]> = [
    ["uppercase", (j) => j.replace(/^install_id=.*$/mu, `install_id=${ID_A.toUpperCase()}`)],
    ["too short", (j) => j.replace(/^install_id=.*$/mu, `install_id=${ID_A.slice(2)}`)],
    ["empty", (j) => j.replace(/^install_id=.*$/mu, "install_id=")],
    ["repeated", (j) => `${j}install_id=${ID_A}\n`],
    ["repeated with another id", (j) => `${j}install_id=${ID_B}\n`],
    // #2014 review: the shells must treat this as the engine does (not another install's).
    ["containing a NUL", (j) => j.replace(/^install_id=.*$/mu, `install_id=${ID_A.slice(0, 16)}\0${ID_A.slice(16)}`)],
  ];
  it.each(MODES.flatMap(([mode, act]) => LINES.map(([label, edit]) => [mode, label, act, edit] as const)))("%s with an install_id line %s refuses with journal-invalid and its existing line", (_mode, _label, act, edit) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    // Today's journal has no such line yet; put one in, so the edit has something to change.
    if (!/^install_id=/mu.test(journalOf(a))) writeFileSync(a.paths.journalPath, `${journalOf(a)}install_id=${ID_A}\n`);
    writeFileSync(a.paths.journalPath, edit(journalOf(a)));
    const before = snapshot(a);
    expect(refusalOf(() => act(a))).toMatchObject({ code: "journal-invalid", message: JOURNAL_INVALID });
    expect(snapshot(a)).toEqual(before);
  });
});

describe("#2014 backup, export and a fresh restore with a journal present", () => {
  const backupBy = (who: Install) =>
    runBackup({ backupDirectory: shared, documentKekHex: who.liveKek, deploymentDirectory: who.deployDir, adapter: who.adapter, now: new Date("2026-04-04T00:00:00Z") } as Parameters<typeof runBackup>[0]);
  const exportBy = (who: Install) => {
    const sourceBundlePath = bundle();
    const passphrase = "correct horse battery staple";
    return runExportRecoveryBundle({
      sourceBundlePath,
      documentKekHex: LIVE_KEK_A,
      passphrase,
      passphraseConfirmation: passphrase,
      backupDirectory: shared,
      deploymentDirectory: who.deployDir,
      adapter: who.adapter,
      now: new Date("2026-04-04T00:00:01Z"),
    } as Parameters<typeof runExportRecoveryBundle>[0]);
  };
  const restoreBy = (who: Install, restoreClaim?: string) => {
    let confirmed = false;
    // The bundle is made with the restoring install's own key, so a refusal is never the key's.
    const refusal = refusalOf(() =>
      runRestore({
        imageMigrationHashes: TEST_IMAGE_MIGRATIONS,
        backupTarPath: bundle(who.liveKek),
        documentKekHex: who.liveKek,
        paths: who.paths,
        adapter: who.adapter,
        workDir: mkdtempSync(join(sandbox, "restore-work-")),
        confirm: () => {
          confirmed = true;
          return true;
        },
        restoreClaim,
      } as Parameters<typeof runRestore>[0]),
    );
    return { refusal, confirmed };
  };

  it.each([
    ["backup", backupBy],
    ["export", exportBy],
  ] as const)("%s from B with A's journal refuses with L1 (journal-other-install) in place of the --finish/--recover advice", (_op, act) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    const b = install("b", ID_B);
    expect(refusalOf(() => act(b))).toMatchObject({ code: "journal-other-install", message: L1(ID_A, ID_B) });
    expect(existsSync(b.idFile)).toBe(true);
  });

  it.each([
    ["backup", backupBy],
    ["export", exportBy],
  ] as const)("%s from B with no id file says `not named yet` and makes none", (_op, act) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    const b = install("b", null);
    expect(refusalOf(() => act(b))).toMatchObject({ code: "journal-other-install", message: L1(ID_A, "not named yet") });
    expect(existsSync(b.idFile)).toBe(false);
  });

  it.each([
    ["backup", backupBy],
    ["export", exportBy],
  ] as const)("%s from A with A's own journal keeps today's refusal (passes today)", (_op, act) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    expect(refusalOf(() => act(a))).toMatchObject({ code: "restore-unfinished", message: BACKUP_UNFINISHED });
  });

  it.each([
    ["backup", backupBy],
    ["export", exportBy],
  ] as const)("%s with a journal that names no install keeps today's refusal (passes today)", (_op, act) => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    asOlderRelease(a);
    const b = install("b", ID_B);
    expect(refusalOf(() => act(b))).toMatchObject({ code: "restore-unfinished", message: BACKUP_UNFINISHED });
  });

  it("a fresh restore from B with A's journal refuses with L1 before confirm, and changes nothing of B's", () => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    const b = install("b", ID_B);
    const before = snapshot(b);
    const { refusal, confirmed } = restoreBy(b, "yes");
    expect(refusal).toMatchObject({ code: "journal-other-install", message: L1(ID_A, ID_B) });
    expect(confirmed).toBe(false);
    expect(snapshot(b)).toEqual(before);
  });

  it("a fresh restore from A with A's own journal keeps today's refusal (passes today)", () => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    const { refusal, confirmed } = restoreBy(a);
    expect(refusal).toMatchObject({ code: "restore-journal-exists", message: RESTORE_JOURNAL_EXISTS });
    expect(confirmed).toBe(false);
  });

  it("a fresh restore with a journal that names no install refuses even when claimed, with today's journal refusal, and changes nothing (passes today)", () => {
    const a = install("a", ID_A);
    unfinishedRestoreBy(a);
    asOlderRelease(a);
    const b = install("b", ID_B);
    const before = snapshot(b);
    const { refusal, confirmed } = restoreBy(b, "yes");
    // Note section 4: a fresh restore still refuses while any journal is present, as today; only another install's says L1.
    expect(refusal).toMatchObject({ code: "restore-journal-exists", message: RESTORE_JOURNAL_EXISTS });
    expect(confirmed).toBe(false);
    expect(snapshot(b)).toEqual(before);
  });
});
