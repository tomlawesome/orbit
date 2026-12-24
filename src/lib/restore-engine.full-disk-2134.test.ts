import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// #2134 (specification: note-2134-ar1): a restore that ends on a full backups
// disk. node:fs is passed through, except that (1) renames onto and removals of
// restore.journal are recorded (as in the #2024 tests), and (2) one named write
// on the backups disk can be made to fail with a real-looking error (code,
// errno, syscall). With `sticky` the disk then stays full: every later create,
// write, mkdir or copy under the backups folder fails too; removals, renames
// and syncs still work, as on a real full disk.
const seen = vi.hoisted(() => ({
  events: [] as Array<{ kind: "state"; text: string } | { kind: "journal-removed"; checkpointFolders: string[] }>,
}));
const inject = vi.hoisted(() => ({
  step: "",
  nth: 1,
  sticky: true,
  code: "ENOSPC",
  root: "",
  journals: 0,
  armedJournal: false,
  renamed: false,
  journalDir: "",
  syncLeft: 0,
  fired: false,
  full: false,
  removeJournalFails: false,
  removeCheckpointFails: false,
  onFire: undefined as (() => void) | undefined,
  fds: new Map<number, string>(),
  hit: (_step: string | undefined, _syscall: string, _path: string): void => undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const path = await import("node:path");
  const real = actual as unknown as Record<string, (...args: unknown[]) => unknown>;
  const ERRNO: Record<string, [number, string]> = {
    ENOSPC: [-28, "no space left on device"],
    EDQUOT: [-122, "disk quota exceeded"],
    EIO: [-5, "input/output error"],
    EROFS: [-30, "read-only file system"],
    EACCES: [-13, "permission denied"],
  };
  const fault = (code: string, syscall: string, file: string): Error =>
    Object.assign(new Error(`${code}: ${ERRNO[code][1]}, ${syscall} '${file}'`), { errno: ERRNO[code][0], code, syscall, path: file });
  const CREATING = new Set(["open", "write", "mkdir", "mkdtemp", "copyfile"]);
  inject.hit = (step, syscall, file) => {
    if (inject.step === "") return;
    if (step !== undefined && step === inject.step) {
      const syncing = syscall === "fsync";
      if (syncing ? inject.syncLeft > 0 : !inject.fired) {
        if (syncing) inject.syncLeft -= 1;
        if (!inject.fired) {
          inject.fired = true;
          inject.onFire?.();
          if (inject.sticky) inject.full = true;
        }
        throw fault(inject.code, syscall, file);
      }
    }
    if (inject.full && CREATING.has(syscall) && inject.root !== "" && file.startsWith(inject.root)) throw fault(inject.code, syscall, file);
  };
  const isJournalTemp = (file: string): boolean => /^\.restore\.journal\.\d+$/u.test(path.basename(file));
  const inCheckpoint = (file: string): boolean => path.basename(path.dirname(file)).startsWith("checkpoint-");
  const openSync = (...args: unknown[]): unknown => {
    const file = String(args[0]);
    const flags = args[1];
    const creating = typeof flags === "number" ? (flags & actual.constants.O_CREAT) !== 0 : /[wa]/u.test(String(flags ?? "r"));
    let step: string | undefined;
    if (creating && isJournalTemp(file)) {
      inject.journals += 1;
      inject.armedJournal = inject.journals === inject.nth;
      inject.renamed = false;
      inject.journalDir = path.dirname(file);
      if (inject.armedJournal) step = "journal-create";
    } else if (creating && path.basename(file) === "document-kek" && inCheckpoint(file)) step = "key-copy";
    if (creating) inject.hit(step, "open", file);
    const fd = real.openSync(...args) as number;
    inject.fds.set(fd, file);
    return fd;
  };
  const writeSync = (...args: unknown[]): unknown => {
    const file = inject.fds.get(args[0] as number);
    if (file !== undefined) inject.hit(inject.armedJournal && isJournalTemp(file) ? "journal-write" : undefined, "write", file);
    return real.writeSync(...args);
  };
  const syncOf = (name: string) => (...args: unknown[]): unknown => {
    const file = inject.fds.get(args[0] as number);
    if (file !== undefined && inject.armedJournal) {
      if (isJournalTemp(file)) inject.hit("journal-sync", "fsync", file);
      else if (inject.renamed && file === inject.journalDir) inject.hit("folder-sync", "fsync", file);
    }
    return real[name](...args);
  };
  const closeSync = (...args: unknown[]): unknown => {
    inject.fds.delete(args[0] as number);
    return real.closeSync(...args);
  };
  const copyFileSync = (...args: unknown[]): unknown => {
    const to = String(args[1]);
    inject.hit(inject.armedJournal && path.basename(to).startsWith(".restore.journal.previous.") ? "journal-copy" : undefined, "copyfile", to);
    return real.copyFileSync(...args);
  };
  const writeFileSync = (...args: unknown[]): unknown => {
    if (typeof args[0] !== "number") {
      const file = String(args[0]);
      const base = path.basename(file);
      const step = base === ".preparing" ? "preparing-marker" : base === "database.dump" && inCheckpoint(file) ? "dump" : undefined;
      inject.hit(step, "write", file);
    }
    return real.writeFileSync(...args);
  };
  const mkdtempSync = (...args: unknown[]): unknown => {
    const prefix = String(args[0]);
    inject.hit(path.basename(prefix).startsWith("checkpoint-") ? "checkpoint-folder" : undefined, "mkdtemp", prefix);
    return real.mkdtempSync(...args);
  };
  const mkdirSync = (...args: unknown[]): unknown => {
    if (!actual.existsSync(String(args[0]))) inject.hit(undefined, "mkdir", String(args[0]));
    return real.mkdirSync(...args);
  };
  const renameSync = (...args: unknown[]): unknown => {
    const from = String(args[0]);
    const to = String(args[1]);
    const journalRename = path.basename(to) === "restore.journal" && isJournalTemp(from) && inject.armedJournal;
    if (journalRename) inject.hit("journal-rename", "rename", to);
    try {
      if (path.basename(to) === "restore.journal") seen.events.push({ kind: "state", text: actual.readFileSync(from, "utf8") });
    } catch {
      // Not a file this record is about.
    }
    const result = real.renameSync(...args);
    if (journalRename) inject.renamed = true;
    return result;
  };
  const removal = (name: string) => (...args: unknown[]): unknown => {
    const file = String(args[0]);
    const base = path.basename(file);
    if (actual.existsSync(file)) {
      if (base === "restore.journal" && inject.removeJournalFails) throw fault("EROFS", "unlink", file);
      if (base.startsWith("checkpoint-") && inject.removeCheckpointFails) throw fault("EACCES", "rmdir", file);
      if (base === "restore.journal") seen.events.push({ kind: "journal-removed", checkpointFolders: actual.readdirSync(path.dirname(file)).filter((entry) => entry.startsWith("checkpoint-")) });
    }
    return real[name](...args);
  };
  const patched = {
    ...actual,
    openSync,
    writeSync,
    closeSync,
    copyFileSync,
    writeFileSync,
    mkdtempSync,
    mkdirSync,
    renameSync,
    fsyncSync: syncOf("fsyncSync"),
    fdatasyncSync: syncOf("fdatasyncSync"),
    rmSync: removal("rmSync"),
    unlinkSync: removal("unlinkSync"),
  };
  return { ...patched, default: patched };
});
// The slow key derivations are most of this file's run time. The same inputs
// always give the same key, so each is derived once, for real, and the document
// archive's salt (the only 8 random bytes this code asks for) is the same for
// every backup here. Callers wipe the key they get: hand out a copy.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const once = <A extends unknown[]>(derive: (...args: A) => Buffer) => {
    const known = new Map<string, Buffer>();
    return (...args: A): Buffer => {
      const inputs = JSON.stringify(args);
      const key = known.get(inputs) ?? derive(...args);
      if (!known.has(inputs)) known.set(inputs, Buffer.from(key));
      return Buffer.from(key);
    };
  };
  const patched = {
    ...actual,
    pbkdf2Sync: once(actual.pbkdf2Sync),
    scryptSync: once(actual.scryptSync as (...args: unknown[]) => Buffer),
    randomBytes: (size: number): Buffer => (size === 8 ? Buffer.alloc(8, 0x5a) : actual.randomBytes(size)),
  };
  return { ...patched, default: patched };
});

import { runBackup, runExportRecoveryBundle, runFinishRestore, runImportRecoveryBundle, runRecoverRestore, runRestore } from "./backup-restore-cli";
import { RecoveryBundleRefusal, createTar, extractTar } from "./recovery-bundle";
import {
  CORRESPONDENCE_QUERIES,
  type CorrespondenceReports,
  type RestoreDockerAdapter,
  type RestorePaths,
  deriveRestorePaths,
  noKeyImportMarkerPath,
  writeRestoreJournal,
} from "./restore-engine";

const DOCUMENT_ID = "11111111-1111-4111-8111-111111111111";
const LIVE_KEK = "a".repeat(64);
const OLD_KEK = "9".repeat(64);
const OTHER_KEK = "7".repeat(64);
const LIVE_KEY = "c".repeat(64);
const OLD_KEY = "d".repeat(64);
const BUNDLE_KEY = "e".repeat(64);
const ID_A = "0123456789abcdef0123456789abcdef";
const RESTORE_ID = "stopped1";
const MEMBERS = ["database.dump", "documents.tar", "document-kek"] as const;
const STOPPED = "stopped after the database was restored";
const TODAYS_SENTENCE = "checkpoint/journal failed; the recovery journal could not be durably published.";
const TEST_IMAGE_MIGRATIONS: readonly string[] = ["test-migration"];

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

function buildDocumentTree(root: string, storageKey: string, contentLength: number): void {
  rmSync(root, { recursive: true, force: true });
  const objectDir = join(root, "objects", storageKey.slice(0, 2), storageKey.slice(2, 4));
  mkdirSync(objectDir, { recursive: true });
  mkdirSync(join(root, "staging"), { recursive: true });
  writeFileSync(join(objectDir, `${storageKey}.bin`), Buffer.alloc(contentLength, 5));
}

/** As the #2024 test's FakeAdapter, plus the fault point for the documents archive written into a checkpoint. */
class FakeAdapter implements RestoreDockerAdapter {
  appRunning = true;
  stopCalls = 0;
  private liveReports: CorrespondenceReports;
  private readonly stageContents = new Map<string, CorrespondenceReports>();
  readonly openStageDatabases = new Set<string>();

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
    inject.hit(basename(dirname(outputPath)).startsWith("checkpoint-") && basename(outputPath) === "documents.tar" ? "archive" : undefined, "write", outputPath);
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
  dropStageDatabase(name: string): void {
    this.openStageDatabases.delete(name);
    this.stageContents.delete(name);
  }
  restoreDumpToDatabase(name: string, dumpPath: string): boolean {
    this.stageContents.set(name, JSON.parse(readFileSync(dumpPath, "utf8")) as CorrespondenceReports);
    return true;
  }
  restoreActiveDatabase(dumpPath: string): boolean {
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
  queryAppliedMigrations(): string[] | null {
    return [...TEST_IMAGE_MIGRATIONS];
  }
  restoreMigrationJournalToDatabase(): boolean {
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
    return this.appRunning;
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
const HOST_VARIABLES = ["ORBIT_HOST_DEPLOY_DIR", "ORBIT_HOST_BACKUP_DIR"] as const;
const savedEnvironment: Record<string, string | undefined> = {};

function disarm(): void {
  Object.assign(inject, { step: "", full: false, fired: false, removeJournalFails: false, removeCheckpointFails: false, onFire: undefined, syncLeft: 0, armedJournal: false, root: "" });
}

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "orbit-restore-full-disk-"));
  seen.events.length = 0;
  disarm();
  for (const name of HOST_VARIABLES) {
    savedEnvironment[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(() => {
  disarm();
  for (const name of HOST_VARIABLES) {
    if (savedEnvironment[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnvironment[name];
  }
  rmSync(sandbox, { recursive: true, force: true });
});

interface Arm {
  /** journal-create | journal-write | journal-sync | journal-copy | journal-rename | folder-sync | checkpoint-folder | preparing-marker | dump | archive | key-copy */
  step: string;
  /** Which journal write of this run (1 = the first). Only for the journal steps. */
  nth?: number;
  /** The disk stays full after the first failure. */
  sticky?: boolean;
  code?: string;
  root?: string;
  onFire?: () => void;
}

function arm(options: Arm): void {
  Object.assign(inject, {
    step: options.step,
    nth: options.nth ?? 1,
    sticky: options.sticky ?? true,
    code: options.code ?? "ENOSPC",
    root: options.root ?? "",
    onFire: options.onFire,
    journals: 0,
    armedJournal: false,
    renamed: false,
    syncLeft: 2,
    fired: false,
    full: false,
  });
}

interface Install {
  deployDir: string;
  kekFile: string;
  docsRoot: string;
  adapter: FakeAdapter;
  paths: RestorePaths;
  backupDir: string;
  restoreRoot: string;
}

function install(): Install {
  const deployDir = join(sandbox, "install");
  mkdirSync(join(deployDir, ".orbit-secrets"), { recursive: true, mode: 0o700 });
  const kekFile = join(deployDir, ".orbit-secrets", "document-kek");
  writeFileSync(kekFile, `${LIVE_KEK}\n`, { mode: 0o600 });
  writeFileSync(join(deployDir, ".orbit-install-id"), `${ID_A}\n`);
  const docsRoot = join(sandbox, "live-docs");
  buildDocumentTree(docsRoot, LIVE_KEY, 10);
  const adapter = new FakeAdapter(docsRoot, LIVE_KEY, 10);
  const backupDir = join(deployDir, "backups");
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  process.env.ORBIT_HOST_DEPLOY_DIR = deployDir;
  const paths = deriveRestorePaths(backupDir, kekFile, deployDir);
  return { deployDir, kekFile, docsRoot, adapter, paths, backupDir, restoreRoot: paths.restoreRoot };
}

let bundleFolder: string;
let madeBundle: string;
beforeAll(() => {
  bundleFolder = mkdtempSync(join(tmpdir(), "orbit-restore-full-disk-bundle-"));
  const root = join(bundleFolder, "source");
  buildDocumentTree(root, BUNDLE_KEY, 22);
  const adapter = new FakeAdapter(root, BUNDLE_KEY, 22);
  madeBundle = runBackup({ backupDirectory: join(bundleFolder, "backups"), documentKekHex: LIVE_KEK, adapter, now: new Date("2026-01-01T00:00:00Z") }).finalTarPath;
});
afterAll(() => rmSync(bundleFolder, { recursive: true, force: true }));

let bundleCount = 0;
/** This test's own copy of a real backup bundle (documents under BUNDLE_KEY), made once for the file. Taken before a fault is armed. */
function bundle(): string {
  bundleCount += 1;
  const folder = join(sandbox, `bundle-backups-${bundleCount}`);
  mkdirSync(folder, { mode: 0o700 });
  const copy = join(folder, basename(madeBundle));
  copyFileSync(madeBundle, copy);
  return copy;
}

const sha256 = (content: Buffer): string => createHash("sha256").update(content).digest("hex");

function checkpointContent(): Record<(typeof MEMBERS)[number], Buffer> {
  const root = join(sandbox, "checkpoint-source");
  buildDocumentTree(root, OLD_KEY, 7);
  const archive = join(sandbox, "checkpoint-source.tar");
  createTar(root, archive, ["."]);
  return {
    "database.dump": Buffer.from(JSON.stringify(reportsFor(OLD_KEY, 7))),
    "documents.tar": readFileSync(archive),
    "document-kek": Buffer.from(`${OLD_KEK}\n`),
  };
}

function removingJournalText(ended: "completed" | "rolled-back"): string {
  const content = checkpointContent();
  return (
    "format_version=1\n" +
    `restore_id=${RESTORE_ID}\nstate=removing\nended=${ended}\ninstall_id=${ID_A}\n` +
    `database_sha256=${sha256(content["database.dump"])}\n` +
    `documents_sha256=${sha256(content["documents.tar"])}\n` +
    `document_kek_sha256=${sha256(content["document-kek"])}\n`
  );
}

/** A restore stopped while removing its checkpoint (members null: no folder). */
function stoppedWhileRemoving(who: Install, ended: "completed" | "rolled-back", members: readonly string[] | null): string {
  mkdirSync(who.restoreRoot, { recursive: true, mode: 0o700 });
  chmodSync(who.restoreRoot, 0o700);
  if (members !== null) {
    const folder = join(who.restoreRoot, `checkpoint-${RESTORE_ID}`);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const content = checkpointContent();
    for (const member of members) writeFileSync(join(folder, member), content[member as (typeof MEMBERS)[number]], { mode: 0o600 });
  }
  const journal = join(who.restoreRoot, "restore.journal");
  writeFileSync(journal, removingJournalText(ended), { mode: 0o600 });
  return journal;
}

const SHAPES: Array<[string, readonly string[] | null]> = [
  ["all three files", MEMBERS],
  ["two files", ["database.dump", "documents.tar"]],
  ["one file", ["document-kek"]],
  ["an empty folder", []],
  ["no folder", null],
];

function filesUnder(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isSymbolicLink()) files[path] = "link";
      else files[path] = readFileSync(path).toString("base64");
    }
  };
  walk(root);
  return files;
}

const checkpointFolders = (who: Install): string[] => (existsSync(who.restoreRoot) ? readdirSync(who.restoreRoot).filter((name) => name.startsWith("checkpoint-")) : []);
const journalTemps = (root: string): string[] => (existsSync(root) ? readdirSync(root).filter((name) => name.startsWith(".restore.journal.")) : []);
const liveState = (who: Install): Record<string, string> => ({ kek: readFileSync(who.kekFile, "utf8"), database: who.adapter.queryActiveReport(CORRESPONDENCE_QUERIES.crypto), ...filesUnder(who.docsRoot) });

function attempt<T>(action: () => T): { value?: T; error?: { code?: string; message?: string }; said: string } {
  const written: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  try {
    return { value: action(), said: written.join("") };
  } catch (error) {
    return { error: error as { code?: string; message?: string }, said: written.join("") };
  } finally {
    spy.mockRestore();
  }
}

const recover = (who: Install) => runRecoverRestore({ adapter: who.adapter, paths: who.paths, workDir: mkdtempSync(join(sandbox, "recover-work-")) });
const restoreWith = (who: Install, extra: Partial<Parameters<typeof runRestore>[0]> = {}) =>
  runRestore({
    backupTarPath: bundle(),
    documentKekHex: LIVE_KEK,
    paths: who.paths,
    adapter: who.adapter,
    imageMigrationHashes: TEST_IMAGE_MIGRATIONS,
    workDir: mkdtempSync(join(sandbox, "restore-work-")),
    confirm: () => true,
    ...extra,
  });
const stopAfterDatabase = { afterDatabaseRestored: () => { throw new Error(STOPPED); } };

/** Once the disk has room again: a backup and a new restore are both accepted. */
function expectBackupAndRestoreAccepted(who: Install): void {
  disarm();
  expect(() => runBackup({ backupDirectory: who.backupDir, deploymentDirectory: who.deployDir, documentKekHex: LIVE_KEK, adapter: who.adapter, now: new Date() })).not.toThrow();
  const again = attempt(() => restoreWith(who));
  expect(again.error, JSON.stringify(again.error)).toBeUndefined();
  expect(again.value).toMatchObject({ outcome: "completed" });
}

/** The data from before is live, nothing of the restore is left, and Orbit may run. */
function expectEndedClean(who: Install, before: Record<string, string>): void {
  expect(existsSync(who.paths.journalPath), "no journal").toBe(false);
  expect(checkpointFolders(who), "no checkpoint folder").toEqual([]);
  expect(journalTemps(who.restoreRoot), "no temporary journal file").toEqual([]);
  expect(liveState(who), "data and key from before").toEqual(before);
  expect(who.adapter.appRunning, "Orbit may start").toBe(true);
}

/** The one warning: the restore failed, the data from before is back, and why; no recovery command. */
function expectWarning(said: string, full: boolean): void {
  expect(said).toMatch(/fail/iu);
  expect(said.split("\n").filter((line) => /from before/iu.test(line)), "one warning").toHaveLength(1);
  expect(said).not.toMatch(/--recover|--finish|restore\.sh/u);
  if (full) {
    expect(said).toMatch(/full/iu);
    expect(said).toMatch(/free (up )?some space/iu);
  } else {
    expect(said).not.toMatch(/full|free (up )?some space/iu);
  }
}

type Mode = "rollback" | "recover";
const MODES: Mode[] = ["rollback", "recover"];

/** A restore ends (an automatic rollback after a failure, or a --recover) with the removing record, which is the fourth journal write of the first or the first of the second. */
function endingWith(mode: Mode, who: Install, fault: Omit<Arm, "nth" | "root">, extra: Partial<Parameters<typeof runRestore>[0]> = {}) {
  if (mode === "rollback") {
    const backupTarPath = bundle();
    arm({ ...fault, nth: 4, root: who.backupDir });
    const result = attempt(() => restoreWith(who, { backupTarPath, testHooks: stopAfterDatabase, ...extra }));
    return result;
  }
  restoreWith(who);
  seen.events.length = 0;
  arm({ ...fault, nth: 1, root: who.backupDir });
  return attempt(() => recover(who));
}

function expectRunsOwnEnding(mode: Mode, result: ReturnType<typeof endingWith>): void {
  if (mode === "rollback") {
    expect(result.error?.message, "the run's own error").toContain(STOPPED);
  } else {
    expect(result.error, JSON.stringify(result.error)).toBeUndefined();
    expect(result.value).toMatchObject({ outcome: "completed" });
  }
}

const REMOVING_WRITE_STEPS = ["journal-create", "journal-write", "journal-sync", "journal-copy", "journal-rename", "folder-sync"];

// ---------------------------------------------------------------------------
describe("#2134 1-4: the removing record cannot be written after the old data is back", () => {
  const CASES: Array<[string, string, string]> = [
    ...REMOVING_WRITE_STEPS.map((step): [string, string, string] => [`${step} (ENOSPC)`, step, "ENOSPC"]),
    ["journal-create (EDQUOT)", "journal-create", "EDQUOT"],
    ["journal-write (EDQUOT)", "journal-write", "EDQUOT"],
  ];
  describe.each(MODES)("%s", (mode) => {
    it.each(CASES)("%s: journal removed first, old data back, one warning, own ending, then backup and restore work", (_label, step, code) => {
      const who = install();
      const before = liveState(who);
      const result = endingWith(mode, who, { step, code });
      disarm();
      expectRunsOwnEnding(mode, result);
      const removed = seen.events.flatMap((event) => (event.kind === "journal-removed" ? [event.checkpointFolders] : []));
      expect(removed, "the journal is removed once").toHaveLength(1);
      expect(removed[0], "while the checkpoint folder is still there").toHaveLength(1);
      expectEndedClean(who, before);
      expectWarning(result.said, true);
      expectBackupAndRestoreAccepted(who);
    });

    it("a failure that is not a full disk (EIO) warns without saying the disk is full", () => {
      const who = install();
      const before = liveState(who);
      const result = endingWith(mode, who, { step: "journal-create", code: "EIO", sticky: false });
      disarm();
      expectRunsOwnEnding(mode, result);
      expectEndedClean(who, before);
      expectWarning(result.said, false);
    });
  });

  it("--recover also does the clearing-up of a successful recovery: a spent rollback copy and a no-key marker go", () => {
    const who = install();
    restoreWith(who);
    writeFileSync(`${who.kekFile}.import-rollback`, `${LIVE_KEK}\n`, { mode: 0o600 });
    const marker = noKeyImportMarkerPath(who.kekFile);
    writeFileSync(marker, `key_sha256=${"0".repeat(64)}\n`, { mode: 0o600 });
    arm({ step: "journal-create", nth: 1, root: who.backupDir });
    const result = attempt(() => recover(who));
    disarm();
    expect(result.value).toMatchObject({ outcome: "completed" });
    expect(existsSync(`${who.kekFile}.import-rollback`)).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("#2134 5-7: the journal or the checkpoint cannot be removed, or its name is a link", () => {
  describe.each(MODES)("%s", (mode) => {
    it("5: the journal cannot be removed: nothing else is removed, evidence kept, no 'old data is back' warning (guard: as today)", () => {
      const who = install();
      const tar = bundle();
      if (mode === "recover") restoreWith(who);
      arm({ step: "journal-create", nth: mode === "rollback" ? 4 : 1, root: who.backupDir });
      inject.removeJournalFails = true;
      const result = attempt(() => (mode === "rollback" ? restoreWith(who, { backupTarPath: tar, testHooks: stopAfterDatabase }) : recover(who)));
      disarm();
      expect(result.error, "the run still fails").toBeDefined();
      if (mode === "rollback") expect(result.error?.message).toContain(STOPPED);
      expect(readFileSync(who.paths.journalPath, "utf8")).toMatch(/^state=(database-restored|documents-replaced|checkpointed)$/mu);
      const [folder] = checkpointFolders(who);
      expect(readdirSync(join(who.restoreRoot, folder)).sort()).toEqual([...MEMBERS].sort());
      expect(result.said).not.toMatch(/from before/iu);
    });

    it("6: the checkpoint folder cannot be removed: the journal still goes, the run ends as usual, the warning names the folder, a later restore clears it", () => {
      const who = install();
      const before = liveState(who);
      const tar = bundle();
      if (mode === "recover") restoreWith(who);
      seen.events.length = 0;
      arm({ step: "journal-create", nth: mode === "rollback" ? 4 : 1, root: who.backupDir });
      inject.removeCheckpointFails = true;
      const result = attempt(() => (mode === "rollback" ? restoreWith(who, { backupTarPath: tar, testHooks: stopAfterDatabase }) : recover(who)));
      inject.removeCheckpointFails = false;
      expectRunsOwnEnding(mode, result);
      const [folder] = checkpointFolders(who);
      expect(folder, "the folder is still there").toBeDefined();
      expect(existsSync(who.paths.journalPath)).toBe(false);
      expect(result.said).toContain(folder);
      expectWarning(result.said, true);
      expect(liveState(who)).toEqual(before);
      expectBackupAndRestoreAccepted(who);
      expect(existsSync(join(who.restoreRoot, folder))).toBe(false);
    });

    it("7: a link at the checkpoint's name is never followed", () => {
      const who = install();
      const target = join(sandbox, "link-target");
      mkdirSync(target);
      for (const member of MEMBERS) writeFileSync(join(target, member), "keep me");
      const result = endingWith(mode, who, {
        step: "journal-create",
        onFire: () => {
          const folder = join(who.restoreRoot, checkpointFolders(who)[0]);
          renameSync(folder, join(sandbox, "moved-checkpoint"));
          symlinkSync(target, folder);
        },
      });
      disarm();
      expectRunsOwnEnding(mode, result);
      for (const member of MEMBERS) expect(readFileSync(join(target, member), "utf8")).toBe("keep me");
      expect(existsSync(who.paths.journalPath), "the journal still goes").toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
describe("#2134 8-9: a journal write that fails says why and leaves nothing behind", () => {
  const fields = { restoreId: "r1", state: "checkpointed" as const, databaseSha256: "a".repeat(64), documentsSha256: "b".repeat(64), documentKekSha256: "c".repeat(64) };
  const setup = (replacement: boolean) => {
    const restoreRoot = join(sandbox, "journal-root");
    mkdirSync(restoreRoot, { mode: 0o700 });
    const paths = { journalPath: join(restoreRoot, "restore.journal"), restoreRoot };
    if (replacement) writeRestoreJournal(paths, fields);
    return { paths, restoreRoot, previous: replacement ? readFileSync(paths.journalPath, "utf8") : undefined };
  };

  describe.each([
    ["first journal", false],
    ["replacement journal", true],
  ] as const)("%s", (_name, replacement) => {
    const steps = REMOVING_WRITE_STEPS.filter((step) => replacement || step !== "journal-copy");
    it.each(steps.flatMap((step) => ["ENOSPC", "EDQUOT"].map((code): [string, string, string] => [`${step} ${code}`, step, code])))(
      "%s: journal-durability-failed with today's sentence and the advice to free space; no temp file; previous journal unchanged",
      (_label, step, code) => {
        const { paths, restoreRoot, previous } = setup(replacement);
        arm({ step, code, root: restoreRoot });
        const result = attempt(() => writeRestoreJournal(paths, { ...fields, state: "documents-replaced" }));
        disarm();
        expect(result.error).toMatchObject({ code: "journal-durability-failed" });
        expect(result.error?.message).toContain(TODAYS_SENTENCE);
        expect(result.error?.message).toMatch(/full/iu);
        expect(result.error?.message).toMatch(/free (up )?some space/iu);
        expect(journalTemps(restoreRoot)).toEqual([]);
        if (previous === undefined) expect(existsSync(paths.journalPath)).toBe(false);
        else expect(readFileSync(paths.journalPath, "utf8")).toBe(previous);
      },
    );

    // Guards: these steps already refuse today; the write and create steps raise a raw error today, so EIO there is not tested.
    it.each(steps.filter((step) => !["journal-create", "journal-write"].includes(step)))("%s EIO (guard): today's sentence only, no advice", (step) => {
      const { paths, restoreRoot, previous } = setup(replacement);
      arm({ step, code: "EIO", sticky: false, root: restoreRoot });
      const result = attempt(() => writeRestoreJournal(paths, { ...fields, state: "documents-replaced" }));
      disarm();
      expect(result.error).toMatchObject({ code: "journal-durability-failed", message: TODAYS_SENTENCE });
      expect(journalTemps(restoreRoot)).toEqual([]);
      if (previous !== undefined) expect(readFileSync(paths.journalPath, "utf8")).toBe(previous);
    });
  });
});

// ---------------------------------------------------------------------------
describe("#2134 10-11: a full backups disk at each earlier write of a restore", () => {
  const EARLY: Array<[string, string, number]> = [
    ["the checkpoint folder", "checkpoint-folder", 1],
    ["the .preparing marker", "preparing-marker", 1],
    ["the dump", "dump", 1],
    ["the documents archive", "archive", 1],
    ["the key copy", "key-copy", 1],
    ["the first journal", "journal-write", 1],
  ];
  describe.each([
    ["stays full", true],
    ["only that write fails", false],
  ] as const)("the disk %s", (_name, sticky) => {
    it.each(EARLY)("10: at %s the restore fails, live data and key are untouched, nothing is left, Orbit may start", (_label, step, nth) => {
      const who = install();
      const before = liveState(who);
      const tar = bundle();
      arm({ step, nth, sticky, root: who.backupDir });
      const result = attempt(() => restoreWith(who, { backupTarPath: tar }));
      disarm();
      expect(result.error).toBeDefined();
      expectEndedClean(who, before);
      expectBackupAndRestoreAccepted(who);
    });

    it.each([
      ["the documents-replaced journal", 2],
      ["the database-restored journal", 3],
    ] as const)("11: at %s the restore is rolled back, then %s", (_label, nth) => {
      const who = install();
      const before = liveState(who);
      const tar = bundle();
      arm({ step: "journal-write", nth, sticky, root: who.backupDir });
      const result = attempt(() => restoreWith(who, { backupTarPath: tar }));
      disarm();
      expect(result.error).toBeDefined();
      expectEndedClean(who, before);
      if (sticky) expectWarning(result.said, true);
      else expect(result.said, "the normal ending says nothing (guard)").not.toMatch(/from before|free (up )?some space/iu);
      expectBackupAndRestoreAccepted(who);
    });
  });
});

describe("#2134 12: the rollback fails and the disk is full", () => {
  it.each(["journal-create", "journal-write"])("%s: the evidence is kept, nothing changes", (step) => {
    const who = install();
    const tar = bundle();
    arm({ step, nth: 4, root: who.backupDir });
    const result = attempt(() =>
      restoreWith(who, {
        backupTarPath: tar,
        testHooks: stopAfterDatabase,
        hooks: {
          beforeCheckpointRestore: () => {
            throw new Error("the rollback cannot start");
          },
        },
      }),
    );
    disarm();
    expect(result.error?.message).toContain(STOPPED);
    expect(readFileSync(who.paths.journalPath, "utf8")).toContain("state=database-restored\n");
    const [folder] = checkpointFolders(who);
    expect(readdirSync(join(who.restoreRoot, folder)).sort()).toEqual([...MEMBERS].sort());
    expect(journalTemps(who.restoreRoot)).toEqual([]);
    expect(result.said).not.toMatch(/from before/iu);
    expect(who.adapter.appRunning, "Orbit stays stopped").toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe("#2134 13-14: --recover on a journal stopped at removing", () => {
  it.each(SHAPES)("13: ended=rolled-back with %s left: the removal is finished, the line is printed, --recover succeeds and clears up, nothing is reapplied", (_label, members) => {
    const who = install();
    const journal = stoppedWhileRemoving(who, "rolled-back", members);
    writeFileSync(`${who.kekFile}.import-rollback`, `${LIVE_KEK}\n`, { mode: 0o600 });
    const marker = noKeyImportMarkerPath(who.kekFile);
    writeFileSync(marker, `key_sha256=${"0".repeat(64)}\n`, { mode: 0o600 });
    const before = liveState(who);
    const result = attempt(() => recover(who));
    expect(result.error, JSON.stringify(result.error)).toBeUndefined();
    expect(result.value).toMatchObject({ outcome: "completed" });
    expect(result.said).toContain("an earlier restore had been rolled back and was stopped while removing its checkpoint; the removal was finished.");
    expect(existsSync(journal)).toBe(false);
    expect(checkpointFolders(who)).toEqual([]);
    expect(existsSync(`${who.kekFile}.import-rollback`), "spent rollback copy").toBe(false);
    expect(existsSync(marker), "no-key marker").toBe(false);
    expect(liveState(who), "nothing was restored").toEqual(before);
    expect(who.adapter.stopCalls).toBe(0);
  });

  it("13: it still removes a checkpoint folder a killed run left marked .preparing", () => {
    const who = install();
    stoppedWhileRemoving(who, "rolled-back", MEMBERS);
    const orphan = join(who.paths.restoreRoot, "checkpoint-killed1");
    mkdirSync(orphan, { mode: 0o700 });
    writeFileSync(join(orphan, ".preparing"), "");
    writeFileSync(join(orphan, "database.dump"), "{}");
    expect(attempt(() => recover(who)).value).toMatchObject({ outcome: "completed" });
    expect(checkpointFolders(who)).toEqual([]);
  });

  it("14 (guard): ended=completed still finishes the removal and then refuses, as with no journal", () => {
    const who = install();
    const journal = stoppedWhileRemoving(who, "completed", MEMBERS);
    const result = attempt(() => recover(who));
    expect(result.error).toMatchObject({ code: "journal-missing" });
    expect(result.said).toContain("had completed and was stopped while removing its checkpoint");
    expect(existsSync(journal)).toBe(false);
    expect(checkpointFolders(who)).toEqual([]);
  });

  it("--finish on a rolled-back journal is as today (guard)", () => {
    const who = install();
    const journal = stoppedWhileRemoving(who, "rolled-back", MEMBERS);
    expect(attempt(() => runFinishRestore({ paths: who.paths })).error).toBeUndefined();
    expect(existsSync(journal)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe("#2134 recovery import: its inner restore ends with the removing record unwritten", () => {
  it.each([
    ["a previous key", true],
    ["no previous key", false],
  ] as const)("with %s: the previous state is live again and no rollback copy or marker is left", (_label, hadKey) => {
    const who = install();
    if (hadKey) writeFileSync(who.kekFile, `${OTHER_KEK}\n`, { mode: 0o600 });
    else rmSync(who.kekFile);
    const database = who.adapter.queryActiveReport(CORRESPONDENCE_QUERIES.crypto);
    const passphrase = "correct horse battery staple";
    const bundlePath = runExportRecoveryBundle({
      sourceBundlePath: bundle(),
      documentKekHex: LIVE_KEK,
      passphrase,
      passphraseConfirmation: passphrase,
      backupDirectory: join(sandbox, "export-backups"),
      adapter: { pgRestoreListOk: () => true, recordRecoveryBundleExported: () => undefined },
      now: new Date(),
    }).finalPath;
    arm({ step: "journal-create", nth: 4, root: who.backupDir });
    const result = attempt(() =>
      runImportRecoveryBundle({
        recoveryBundlePath: bundlePath,
        passphrase,
        liveDocumentKekFile: who.kekFile,
        backupDirectory: who.backupDir,
        deploymentDirectory: who.deployDir,
        adapter: who.adapter,
        imageMigrationHashes: TEST_IMAGE_MIGRATIONS,
        importConfirmed: true,
        confirmRestore: () => true,
        testHooks: stopAfterDatabase,
      }),
    );
    disarm();
    expect(result.error?.message, "the inner restore's own error").toContain(STOPPED);
    expect(existsSync(who.paths.journalPath)).toBe(false);
    expect(checkpointFolders(who)).toEqual([]);
    expect(existsSync(`${who.kekFile}.import-rollback`), "no rollback copy").toBe(false);
    expect(existsSync(noKeyImportMarkerPath(who.kekFile)), "no marker").toBe(false);
    if (hadKey) expect(readFileSync(who.kekFile, "utf8"), "the previous key is live again").toBe(`${OTHER_KEK}\n`);
    else expect(existsSync(who.kekFile), "no key, as before").toBe(false);
    expect(who.adapter.queryActiveReport(CORRESPONDENCE_QUERIES.crypto)).toBe(database);
    expect(who.adapter.appRunning).toBe(true);
  });
});
