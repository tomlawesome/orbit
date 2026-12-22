import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// #2024: node:fs is passed through unchanged, except that two things are
// recorded for the order tests. (1) Every rename onto a file named
// restore.journal: its content and which checkpoint folders (with their
// members) exist at that moment. (2) Every removal of an existing file named
// restore.journal: which checkpoint folders still exist at that moment. The
// recording does not depend on which durability hook a caller can pass.
const seen = vi.hoisted(() => ({
  events: [] as Array<{ kind: "state"; text: string; members: string[][] } | { kind: "journal-removed"; checkpointFolders: string[] }>,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const path = await import("node:path");
  const renameSync = ((from: unknown, to: unknown) => {
    try {
      if (path.basename(String(to)) === "restore.journal") {
        const text = actual.readFileSync(String(from), "utf8");
        const root = path.dirname(String(to));
        const members = actual
          .readdirSync(root)
          .filter((name) => name.startsWith("checkpoint-"))
          .map((name) => actual.readdirSync(path.join(root, name)).filter((member) => !member.startsWith(".")).sort());
        seen.events.push({ kind: "state", text, members });
      }
    } catch {
      // Not a file this record is about.
    }
    return (actual.renameSync as (...args: unknown[]) => unknown)(from, to);
  }) as typeof actual.renameSync;
  const noteRemoval = (target: unknown): void => {
    try {
      const file = String(target);
      if (path.basename(file) === "restore.journal" && actual.existsSync(file)) {
        const root = path.dirname(file);
        seen.events.push({ kind: "journal-removed", checkpointFolders: actual.readdirSync(root).filter((name) => name.startsWith("checkpoint-")) });
      }
    } catch {
      // Not a file this record is about.
    }
  };
  const rmSync = ((target: unknown, ...rest: unknown[]) => {
    noteRemoval(target);
    return (actual.rmSync as (...args: unknown[]) => unknown)(target, ...rest);
  }) as typeof actual.rmSync;
  const unlinkSync = ((target: unknown) => {
    noteRemoval(target);
    return (actual.unlinkSync as (...args: unknown[]) => unknown)(target);
  }) as typeof actual.unlinkSync;
  const patched = { ...actual, renameSync, rmSync, unlinkSync };
  return { ...patched, default: patched };
});

import { runBackup, runFinishRestore, runRecoverRestore, runRestore } from "./backup-restore-cli";
import { RecoveryBundleRefusal, createTar, extractTar } from "./recovery-bundle";
import { CORRESPONDENCE_QUERIES, type CorrespondenceReports, type RestoreDockerAdapter, type RestorePaths, deriveRestorePaths } from "./restore-engine";

// #2024 (specification: "What the code must do" and "Tests"): the restore's
// last journal record is state=removing with an `ended=` line, written before
// the checkpoint is touched; whoever meets it finishes the removal. Written
// from the specification alone, before the fix.
//
// Choices made here, where the specification gives no form:
// - The line the operator sees is read from process.stderr.write, as
//   backup-restore-cli.test.ts does for "Orbit recovery import:" lines; today's
//   functions have no other way to say a line that is not a refusal.
// - The checkpoint of a stopped restore is built on disk by the test: a journal
//   in state `removing` with its `ended` line and this install's id, and a
//   checkpoint folder holding some of database.dump, documents.tar and
//   document-kek (or an empty folder, or none).
// - "The backups folder is inside this install's folder" is the backups folder
//   being deployDir/backups; the other case is a folder beside the install. In
//   both, ORBIT_HOST_DEPLOY_DIR is the install folder and ORBIT_HOST_BACKUP_DIR
//   is set only for the outside folder (as restore.sh's run_engine does), so the
//   host paths and the paths the functions are given say the same thing.
// - A link is "not followed" when what it points at is left whole.

const DOCUMENT_ID = "11111111-1111-4111-8111-111111111111";
const LIVE_KEK = "a".repeat(64);
const OLD_KEK = "9".repeat(64);
const LIVE_KEY = "c".repeat(64);
const OLD_KEY = "d".repeat(64);
const BUNDLE_KEY = "e".repeat(64);
const ID_A = "0123456789abcdef0123456789abcdef";
const ID_B = "fedcba9876543210fedcba9876543210";
const RESTORE_ID = "stopped1";
const MEMBERS = ["database.dump", "documents.tar", "document-kek"] as const;
const JOURNAL_INVALID = "recovery/journal failed; the restore journal is invalid and must be reviewed by an operator.";
const NO_JOURNAL = "recovery/journal failed; no unfinished restore evidence was found.";
const BACKUP_UNFINISHED = "A restore has not been finished; run bash scripts/restore.sh --finish once Orbit is healthy, or --recover to roll it back.";

type Ended = "completed" | "rolled-back";
const ENDINGS: Ended[] = ["completed", "rolled-back"];
const PHRASE: Record<Ended, string> = { completed: "had completed", "rolled-back": "had been rolled back" };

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
/** #1965: this image's migration hashes, as backup-restore-cli.test.ts sets them. */
const TEST_IMAGE_MIGRATIONS: readonly string[] = ["test-migration"];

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
  /** #1965: the staged backup's migration journal matches this image's. */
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

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "orbit-restore-removing-"));
  seen.events.length = 0;
  for (const name of HOST_VARIABLES) {
    savedEnvironment[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of HOST_VARIABLES) {
    if (savedEnvironment[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnvironment[name];
  }
  rmSync(sandbox, { recursive: true, force: true });
});

interface Install {
  deployDir: string;
  kekFile: string;
  docsRoot: string;
  adapter: FakeAdapter;
  paths: RestorePaths;
  backupDir: string;
  restoreRoot: string;
}

/** One install (id `id`, or none) with the backups folder inside its own folder, or beside it. */
function install(location: "inside" | "elsewhere" = "inside", id: string | null = ID_A): Install {
  const deployDir = join(sandbox, "install");
  mkdirSync(join(deployDir, ".orbit-secrets"), { recursive: true, mode: 0o700 });
  const kekFile = join(deployDir, ".orbit-secrets", "document-kek");
  writeFileSync(kekFile, `${LIVE_KEK}\n`, { mode: 0o600 });
  if (id !== null) writeFileSync(join(deployDir, ".orbit-install-id"), `${id}\n`);
  const docsRoot = join(sandbox, "live-docs");
  buildDocumentTree(docsRoot, LIVE_KEY, 10);
  const adapter = new FakeAdapter(docsRoot, LIVE_KEY, 10);
  const backupDir = location === "inside" ? join(deployDir, "backups") : join(sandbox, "outside-backups");
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  process.env.ORBIT_HOST_DEPLOY_DIR = deployDir;
  if (location === "elsewhere") process.env.ORBIT_HOST_BACKUP_DIR = backupDir;
  const paths = deriveRestorePaths(backupDir, kekFile, deployDir);
  return { deployDir, kekFile, docsRoot, adapter, paths, backupDir, restoreRoot: paths.restoreRoot };
}

let bundleCount = 0;
/** A real backup bundle (documents under BUNDLE_KEY), made in a folder of its own. */
function bundle(): string {
  bundleCount += 1;
  const root = join(sandbox, `bundle-source-${bundleCount}`);
  buildDocumentTree(root, BUNDLE_KEY, 22);
  const adapter = new FakeAdapter(root, BUNDLE_KEY, 22);
  return runBackup({ backupDirectory: join(sandbox, `bundle-backups-${bundleCount}`), documentKekHex: LIVE_KEK, adapter, now: new Date("2026-01-01T00:00:00Z") }).finalTarPath;
}

const sha256 = (content: Buffer): string => createHash("sha256").update(content).digest("hex");

/** What a whole checkpoint holds: a dump, a documents archive and a key copy of the state BEFORE the restore (OLD_KEY, OLD_KEK), unlike the live data. */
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

function journalText(options: { id?: string; state: string; ended?: string; installId?: string | null }): string {
  const content = checkpointContent();
  return (
    "format_version=1\n" +
    `restore_id=${options.id ?? RESTORE_ID}\n` +
    `state=${options.state}\n` +
    (options.ended === undefined ? "" : `ended=${options.ended}\n`) +
    (options.installId === null ? "" : `install_id=${options.installId ?? ID_A}\n`) +
    `database_sha256=${sha256(content["database.dump"])}\n` +
    `documents_sha256=${sha256(content["documents.tar"])}\n` +
    `document_kek_sha256=${sha256(content["document-kek"])}\n`
  );
}

/** A checkpoint folder holding `members` (a real folder, mode 0700); `preparing` adds the marker a checkpoint not yet journaled carries. */
function writeCheckpointFolder(restoreRoot: string, id: string, members: readonly string[], preparing = false): string {
  const folder = join(restoreRoot, `checkpoint-${id}`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  const content = checkpointContent();
  for (const member of members) writeFileSync(join(folder, member), content[member as (typeof MEMBERS)[number]], { mode: 0o600 });
  if (preparing) writeFileSync(join(folder, ".preparing"), "");
  return folder;
}

function writeJournal(restoreRoot: string, text: string): string {
  mkdirSync(restoreRoot, { recursive: true, mode: 0o700 });
  chmodSync(restoreRoot, 0o700);
  const journal = join(restoreRoot, "restore.journal");
  writeFileSync(journal, text, { mode: 0o600 });
  chmodSync(journal, 0o600);
  return journal;
}

/** A restore stopped while removing its checkpoint: the journal at `removing`, and the checkpoint as far as the stop left it (members null: no folder). */
function stoppedWhileRemoving(who: Install, options: { ended: Ended; members: readonly string[] | null; installId?: string | null; state?: string }): { journal: string; folder: string } {
  const folder = join(who.restoreRoot, `checkpoint-${RESTORE_ID}`);
  mkdirSync(who.restoreRoot, { recursive: true, mode: 0o700 });
  if (options.members !== null) writeCheckpointFolder(who.restoreRoot, RESTORE_ID, options.members);
  const journal = writeJournal(who.restoreRoot, journalText({ state: options.state ?? "removing", ended: options.ended, installId: options.installId }));
  return { journal, folder };
}

const SHAPES: Array<[string, readonly string[] | null]> = [
  ["all three files", MEMBERS],
  ["two files", ["database.dump", "documents.tar"]],
  ["one file", ["document-kek"]],
  ["an empty folder", []],
  ["no folder", null],
];

/** Every file under `root`, relative, to compare before and after. */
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

/** Any dump, archive or key copy left anywhere in the restore folder. */
const secretsLeft = (who: Install): string[] => Object.keys(filesUnder(who.restoreRoot)).filter((path) => MEMBERS.some((member) => path.endsWith(`/${member}`)));
const checkpointFolders = (who: Install): string[] => (existsSync(who.restoreRoot) ? readdirSync(who.restoreRoot).filter((name) => name.startsWith("checkpoint-")) : []);

/** What a run that must not touch live data leaves: the key file, the database, the document tree. */
function liveState(who: Install): Record<string, string> {
  return { kek: readFileSync(who.kekFile, "utf8"), database: who.adapter.queryActiveReport(CORRESPONDENCE_QUERIES.crypto), ...filesUnder(who.docsRoot) };
}

/** Runs `action`, collecting everything written to stderr, and what it threw (if anything). */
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

const count = (text: string, needle: string): number => text.split(needle).length - 1;

/** The specification's line, by its stable parts. */
function expectRemovalSaid(said: string, ended: Ended): void {
  expect(said).toContain("Orbit restore: an earlier restore");
  expect(said).toContain(PHRASE[ended]);
  expect(said).not.toContain(PHRASE[ended === "completed" ? "rolled-back" : "completed"]);
  expect(said).toContain("stopped while removing its checkpoint");
  expect(said).toContain("the removal was finished");
  expect(count(said, "stopped while removing its checkpoint"), "said once").toBe(1);
}

const finish = (who: Install, restoreClaim?: string) => runFinishRestore({ paths: who.paths, restoreClaim });
const recover = (who: Install) => runRecoverRestore({ adapter: who.adapter, paths: who.paths, workDir: mkdtempSync(join(sandbox, "recover-work-")) });
const restore = (who: Install, options: { preflightOnly?: boolean } = {}) =>
  runRestore({
    backupTarPath: bundle(),
    documentKekHex: LIVE_KEK,
    paths: who.paths,
    adapter: who.adapter,
    imageMigrationHashes: TEST_IMAGE_MIGRATIONS,
    workDir: mkdtempSync(join(sandbox, "restore-work-")),
    confirm: () => true,
    ...options,
  });

describe("#2024 order: the removing state is written while the checkpoint is whole, the journal goes when the checkpoint is gone", () => {
  const WHOLE = [...MEMBERS].sort();

  function expectOrder(ended: Ended, who: Install): void {
    const states = seen.events.filter((event) => event.kind === "state");
    const removing = states.filter((event) => event.kind === "state" && /^state=removing$/mu.test(event.text));
    expect(removing, "the removing state is written once").toHaveLength(1);
    const [written] = removing;
    if (written.kind !== "state") throw new Error("unreachable");
    expect(written.members, "the checkpoint is whole when the removing state is written").toEqual([WHOLE]);
    expect(written.text).toMatch(new RegExp(`^ended=${ended}$`, "mu"));
    expect(written.text, "the install id and the other fields stay").toContain(`install_id=${ID_A}\n`);
    expect(written.text).toMatch(/^restore_id=\S+$/mu);
    expect(written.text).toMatch(/^database_sha256=[0-9a-f]{64}$/mu);
    expect(states.at(-1), "removing is the last state written").toBe(written);

    const removed = seen.events.filter((event) => event.kind === "journal-removed");
    expect(removed, "the journal is removed once").toHaveLength(1);
    expect(removed[0]).toEqual({ kind: "journal-removed", checkpointFolders: [] });
    const at = (event: (typeof seen.events)[number]): number => seen.events.indexOf(event);
    expect(at(written), "removing is written before the journal goes").toBeLessThan(at(removed[0]));
    expect(existsSync(who.paths.journalPath)).toBe(false);
    expect(checkpointFolders(who)).toEqual([]);
  }

  it("--finish writes ended=completed", () => {
    const who = install();
    restore(who);
    expect(readFileSync(who.paths.journalPath, "utf8")).toContain("state=database-restored\n");
    seen.events.length = 0;
    finish(who);
    expectOrder("completed", who);
  });

  it("a successful --recover writes ended=rolled-back", () => {
    const who = install();
    restore(who);
    seen.events.length = 0;
    expect(recover(who).outcome).toBe("completed");
    expectOrder("rolled-back", who);
  });

  it("the automatic rollback of a failed restore writes ended=rolled-back", () => {
    const who = install();
    const failure = attempt(() =>
      runRestore({
        backupTarPath: bundle(),
        documentKekHex: LIVE_KEK,
        paths: who.paths,
        adapter: who.adapter,
        imageMigrationHashes: TEST_IMAGE_MIGRATIONS,
        workDir: mkdtempSync(join(sandbox, "restore-work-")),
        confirm: () => true,
        testHooks: {
          afterDatabaseRestored: () => {
            throw new Error("stopped after the database was restored");
          },
        },
      }),
    );
    expect(failure.error?.message).toContain("stopped after the database was restored");
    expect(who.adapter.queryActiveReport(CORRESPONDENCE_QUERIES.crypto), "rolled back to the data from before").toBe(reportsFor(LIVE_KEY, 10).crypto);
    expectOrder("rolled-back", who);
  });
});

describe("#2024 a stop at each point of the removal, then --finish, a new restore and --recover", () => {
  describe.each(ENDINGS)("ended=%s", (ended) => {
    it.each(SHAPES)("--finish with %s left: the removal is finished, the line says so, and --finish returns well", (_label, members) => {
      const who = install();
      const stop = stoppedWhileRemoving(who, { ended, members });
      const result = attempt(() => finish(who));
      expect(result.error, JSON.stringify(result.error)).toBeUndefined();
      expectRemovalSaid(result.said, ended);
      expect(existsSync(stop.journal)).toBe(false);
      expect(checkpointFolders(who)).toEqual([]);
      expect(secretsLeft(who)).toEqual([]);
      expect(who.adapter.stopCalls).toBe(0);
    });

    it.each(SHAPES)("a new restore with %s left: the removal is finished, the line says so, and the restore goes on", (_label, members) => {
      const who = install();
      const stop = stoppedWhileRemoving(who, { ended, members });
      const result = attempt(() => restore(who));
      expect(result.error, JSON.stringify(result.error)).toBeUndefined();
      expectRemovalSaid(result.said, ended);
      expect(result.value).toMatchObject({ outcome: "completed" });
      expect(existsSync(stop.folder), "the old checkpoint is gone").toBe(false);
      expect(who.adapter.queryActiveReport(CORRESPONDENCE_QUERIES.crypto), "the restore replaced the data").toBe(reportsFor(BUNDLE_KEY, 22).crypto);
      expect(readFileSync(who.paths.journalPath, "utf8"), "its own journal, not the old one").toContain("state=database-restored\n");
    });

    it.each(SHAPES)("--recover with %s left: the removal is finished, the line says so, and it then refuses as with no journal (completed) or succeeds (rolled-back, #2134), restoring nothing", (_label, members) => {
      const who = install();
      const stop = stoppedWhileRemoving(who, { ended, members });
      const before = liveState(who);
      const result = attempt(() => recover(who));
      if (ended === "completed") {
        expect(result.error).toMatchObject({ code: "journal-missing", message: NO_JOURNAL });
      } else {
        expect(result.error, JSON.stringify(result.error)).toBeUndefined();
        expect(result.value).toMatchObject({ outcome: "completed" });
      }
      expectRemovalSaid(result.said, ended);
      expect(existsSync(stop.journal)).toBe(false);
      expect(checkpointFolders(who)).toEqual([]);
      expect(secretsLeft(who)).toEqual([]);
      expect(liveState(who), "nothing was restored").toEqual(before);
      expect(who.adapter.stopCalls).toBe(0);
    });
  });

  it("--recover with state=removing and a whole checkpoint restores nothing from it: not the key, the database or the documents", () => {
    const who = install();
    stoppedWhileRemoving(who, { ended: "completed", members: MEMBERS });
    const before = liveState(who);
    const result = attempt(() => recover(who));
    expect(result.value, "no recovery outcome").toBeUndefined();
    expect(liveState(who)).toEqual(before);
    expect(readFileSync(who.kekFile, "utf8")).toBe(`${LIVE_KEK}\n`);
    expect(who.adapter.queryActiveReport(CORRESPONDENCE_QUERIES.crypto)).toBe(reportsFor(LIVE_KEY, 10).crypto);
    expect(who.adapter.stopCalls).toBe(0);
  });

  it("the same stop completes the same way when the backups folder is not inside the install's folder", () => {
    const who = install("elsewhere");
    const stop = stoppedWhileRemoving(who, { ended: "completed", members: ["document-kek"] });
    const result = attempt(() => finish(who));
    expect(result.error, JSON.stringify(result.error)).toBeUndefined();
    expectRemovalSaid(result.said, "completed");
    expect(existsSync(stop.journal)).toBe(false);
    expect(existsSync(stop.folder)).toBe(false);
  });

  it("a run after the finished removal behaves as with no journal and says nothing more", () => {
    const who = install();
    stoppedWhileRemoving(who, { ended: "completed", members: MEMBERS });
    attempt(() => finish(who));
    const again = attempt(() => finish(who));
    expect(again.error).toBeUndefined();
    expect(again.said).not.toContain("stopped while removing its checkpoint");
  });
});

describe("#2024 another install's journal is never touched, whatever its state", () => {
  const OTHER_STATES = ["removing", "database-restored"];

  it.each(OTHER_STATES)("%s from another install: --finish, a new restore and --recover refuse (journal-other-install) and remove nothing", (state) => {
    const who = install("inside", ID_A);
    stoppedWhileRemoving(who, { ended: "completed", members: MEMBERS, installId: ID_B, state });
    const before = filesUnder(who.restoreRoot);
    for (const [label, act] of [
      ["--finish", () => finish(who)],
      ["a new restore", () => restore(who)],
      ["--recover", () => recover(who)],
    ] as const) {
      const result = attempt(act);
      expect(result.error, label).toMatchObject({ code: "journal-other-install" });
      expect(result.said, label).not.toContain("stopped while removing its checkpoint");
    }
    expect(filesUnder(who.restoreRoot)).toEqual(before);
    expect(who.adapter.stopCalls).toBe(0);
  });

  it("a backup refuses the same way, and removes nothing", () => {
    const who = install("inside", ID_A);
    stoppedWhileRemoving(who, { ended: "rolled-back", members: ["document-kek"], installId: ID_B });
    const before = filesUnder(who.restoreRoot);
    const result = attempt(() => runBackup({ backupDirectory: who.backupDir, deploymentDirectory: who.deployDir, documentKekHex: LIVE_KEK, adapter: who.adapter, now: new Date() }));
    expect(result.error).toMatchObject({ code: "journal-other-install" });
    expect(filesUnder(who.restoreRoot)).toEqual(before);
  });

  it("a backup from this install keeps refusing on its own removing journal, pointing at --finish, and removes nothing (spec 8)", () => {
    const who = install("inside", ID_A);
    stoppedWhileRemoving(who, { ended: "completed", members: ["database.dump"] });
    const before = filesUnder(who.restoreRoot);
    const result = attempt(() => runBackup({ backupDirectory: who.backupDir, deploymentDirectory: who.deployDir, documentKekHex: LIVE_KEK, adapter: who.adapter, now: new Date() }));
    expect(result.error).toMatchObject({ code: "restore-unfinished", message: BACKUP_UNFINISHED });
    expect(filesUnder(who.restoreRoot)).toEqual(before);
  });
});

describe("#2024 a run without the lock (the restore's preflight) removes nothing and does not refuse on a removing journal", () => {
  it.each(SHAPES)("preflight with %s left", (_label, members) => {
    const who = install();
    stoppedWhileRemoving(who, { ended: "completed", members });
    const before = filesUnder(who.restoreRoot);
    const result = attempt(() => restore(who, { preflightOnly: true }));
    expect(result.error, JSON.stringify(result.error)).toBeUndefined();
    expect(result.value).toEqual({ outcome: "preflight-passed" });
    expect(filesUnder(who.restoreRoot), "nothing removed").toEqual(before);
    expect(existsSync(who.paths.journalPath)).toBe(true);
    expect(result.said).not.toContain("stopped while removing its checkpoint");
    expect(who.adapter.stopCalls).toBe(0);
  });

  it("preflight with another install's removing journal still refuses, and removes nothing", () => {
    const who = install("inside", ID_A);
    stoppedWhileRemoving(who, { ended: "completed", members: MEMBERS, installId: ID_B });
    const before = filesUnder(who.restoreRoot);
    const result = attempt(() => restore(who, { preflightOnly: true }));
    expect(result.error).toMatchObject({ code: "journal-other-install" });
    expect(filesUnder(who.restoreRoot)).toEqual(before);
  });
});

describe("#2024 an unknown state is still an invalid journal", () => {
  it.each([
    ["--finish", (who: Install) => finish(who)],
    ["--recover", (who: Install) => recover(who)],
  ] as const)("%s with state=removed (not removing) refuses as invalid and removes nothing", (_mode, act) => {
    const who = install();
    stoppedWhileRemoving(who, { ended: "completed", members: MEMBERS, state: "removed" });
    const before = filesUnder(who.restoreRoot);
    const result = attempt(() => act(who));
    expect(result.error).toMatchObject({ code: "journal-invalid", message: JOURNAL_INVALID });
    expect(filesUnder(who.restoreRoot)).toEqual(before);
  });
});

describe("#2024 a leftover of the old order: no journal, a checkpoint-* folder with no .preparing marker", () => {
  const SUBSETS: Array<[string, readonly string[]]> = [
    ["all three files", MEMBERS],
    ["the dump only", ["database.dump"]],
    ["the key copy only", ["document-kek"]],
    ["no files", []],
  ];
  const REMOVED = "a checkpoint an earlier restore left behind when it was stopped while finishing";
  const KEY_WARNING = "unprotected copy of the document key";
  const KEPT = "could not be shown to belong to this install";

  const acts = [
    ["a new restore", (who: Install) => restore(who)],
    ["--finish", (who: Install) => finish(who)],
  ] as const;

  describe.each(acts)("%s", (_name, act) => {
    it.each(SUBSETS)("inside this install's folder, with %s: removed, and the line says so", (_label, members) => {
      const who = install("inside");
      const folder = writeCheckpointFolder(who.restoreRoot, "leftover1", members);
      const result = attempt(() => act(who));
      expect(result.error, JSON.stringify(result.error)).toBeUndefined();
      expect(existsSync(folder)).toBe(false);
      expect(result.said).toContain("Orbit restore: removed ");
      expect(result.said).toContain("checkpoint-leftover1");
      expect(result.said).toContain(REMOVED);
      expect(result.said).toContain("It held a database dump, a documents archive and an unprotected copy of the document key.");
      expect(result.said).not.toContain(KEPT);
    });

    it.each(SUBSETS)("in a backups folder elsewhere, with %s: named and kept, with the line that says why", (_label, members) => {
      const who = install("elsewhere");
      const folder = writeCheckpointFolder(who.restoreRoot, "leftover1", members);
      const before = filesUnder(folder);
      const result = attempt(() => act(who));
      expect(result.error, JSON.stringify(result.error)).toBeUndefined();
      expect(existsSync(folder), "kept").toBe(true);
      expect(filesUnder(folder)).toEqual(before);
      expect(result.said).toContain("checkpoint-leftover1");
      expect(result.said).toContain("is a checkpoint an earlier restore left behind");
      expect(result.said).toContain(KEY_WARNING);
      expect(result.said).toContain(KEPT);
      expect(result.said).toContain("if no restore is under way for any install that uses this backups folder, delete it");
      expect(result.said).not.toContain("Orbit restore: removed ");
    });

    it("a link at a checkpoint-* name is never followed", () => {
      const who = install("inside");
      const target = join(sandbox, "link-target");
      mkdirSync(target);
      for (const member of MEMBERS) writeFileSync(join(target, member), "keep me");
      mkdirSync(who.restoreRoot, { recursive: true, mode: 0o700 });
      symlinkSync(target, join(who.restoreRoot, "checkpoint-linked"));
      attempt(() => act(who));
      expect(lstatSync(target).isDirectory()).toBe(true);
      for (const member of MEMBERS) expect(readFileSync(join(target, member), "utf8")).toBe("keep me");
    });

    it("a folder still marked .preparing is handled as today: removed quietly, never called a leftover of a stopped finish", () => {
      const who = install("inside");
      const folder = writeCheckpointFolder(who.restoreRoot, "preparing1", ["database.dump"], true);
      const result = attempt(() => act(who));
      expect(result.error, JSON.stringify(result.error)).toBeUndefined();
      if (_name === "a new restore") expect(existsSync(folder)).toBe(false);
      expect(result.said).not.toContain(REMOVED);
      expect(result.said).not.toContain(KEPT);
    });
  });

  it("--finish that just finished a removal also removes a leftover of the old order beside it, and says both", () => {
    const who = install("inside");
    const stop = stoppedWhileRemoving(who, { ended: "completed", members: ["document-kek"] });
    const leftover = writeCheckpointFolder(who.restoreRoot, "leftover1", MEMBERS);
    const result = attempt(() => finish(who));
    expect(result.error, JSON.stringify(result.error)).toBeUndefined();
    expect(existsSync(stop.journal)).toBe(false);
    expect(existsSync(stop.folder)).toBe(false);
    expect(existsSync(leftover)).toBe(false);
    expectRemovalSaid(result.said, "completed");
    expect(result.said).toContain(REMOVED);
  });

  it("a removing journal's checkpoint folder that is a link is not followed, whatever the run then does", () => {
    const who = install("inside");
    const target = join(sandbox, "link-target");
    mkdirSync(target);
    for (const member of MEMBERS) writeFileSync(join(target, member), "keep me");
    mkdirSync(who.restoreRoot, { recursive: true, mode: 0o700 });
    symlinkSync(target, join(who.restoreRoot, `checkpoint-${RESTORE_ID}`));
    writeJournal(who.restoreRoot, journalText({ state: "removing", ended: "completed" }));
    attempt(() => finish(who));
    for (const member of MEMBERS) expect(readFileSync(join(target, member), "utf8")).toBe("keep me");
  });
});
