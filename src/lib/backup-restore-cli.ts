import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  ftruncateSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import { applyHostOwnership } from "./host-ownership";
import {
  type BackupDockerAdapter,
  type BackupManifestFields,
  RecoveryBundleRefusal,
  authenticateBackupManifest,
  type CreateBackupBundleResult,
  RECOVERY_BUNDLE_MEMBERS,
  SECURE_DIRECTORY_MODE,
  SECURE_FILE_MODE,
  buildRecoveryManifest,
  createBackupBundle,
  createTar,
  decryptDocumentKek,
  encryptDocumentKek,
  extractTar,
  extractTarMember,
  isValidDocumentKekHex,
  publishBundleAtomically,
  requireMatchingPassphrase,
  requireRegularNonSymlinkFile,
  requireValidPassphrase,
  sha256File,
  validateBackupBundleContents,
  validateBackupBundleLayout,
  validateRecoveryBundleLayout,
  validateRecoveryManifestFormatVersion,
  verifyChecksumsFileMember,
  verifyRecoveryBundleChecksums,
  writeSecretFile,
} from "./recovery-bundle";
import {
  type RestoreDisposeResult,
  type RestoreDockerAdapter,
  type RestoreDurabilityHooks,
  type RestoreJournalFields,
  type RestorePaths,
  RestoreRun,
  checkRestoreCapacity,
  deriveRestorePaths,
  directoryUsageKib,
  clearNoKeyImportMarker,
  ensureInstallId,
  fsyncPath,
  noKeyImportMarkerPath,
  readRestoreJournalFields,
  refuseIfAnotherInstallsJournal,
  refuseUnlessThisInstallsJournal,
  requireRestoreCheckpoint,
  type RecoverRestoreOptions,
  filesystemAvailableKib,
  listOrphanedCheckpoints,
  preflightMigrationJournal,
  preflightValidateBundle,
  recoverRestore,
  refuseIfDocumentKekRotationOpen,
  removeOrphanedCheckpoint,
  endRestore,
  finishStoppedRestoreRemoval,
  sweepStoppedFinishLeftovers,
  thisInstallsRemovingJournal,
  writeSecretFileDurably,
} from "./restore-engine";

// Orchestration tying slices 1-3 (src/lib/recovery-bundle.ts's bundle-format
// crypto/packaging and src/lib/restore-engine.ts's transactional restore
// engine) into the backup/restore/export/import flows themselves — issue
// #296 slice 4 (docs/adr-notes/296-backup-port-plan.md). Every function here
// composes existing, already-characterized building blocks; no new crypto or
// mutation primitive is introduced. Every live mutation still goes through
// RestoreRun's journal/checkpoint machinery — nothing here bypasses it.
//
// Pure orchestration logic, injected-adapter style like both modules it
// composes: no direct process/stdio access (that belongs to src/cli/orbit.ts,
// which is the only caller of the functions below in a shipped path).

export type BackupRestoreCliRefusalCode =
  | "restore-journal-exists"
  | "restore-not-confirmed"
  | "import-not-confirmed"
  | "live-key-invalid"
  | "restore-unfinished"
  | "staging-failed"
  | "backup-directory-unsafe"
  | "restore-locked"
  | "backup-busy"
  | "app-stop-failed"
  | "rollback-conflict"
  | "test-failure-requested"
  | "import-preflight-failed"
  | "database-url-unsupported";

/**
 * Thrown for every fail-closed refusal this orchestration layer itself
 * makes (as opposed to a refusal surfaced unchanged from recovery-bundle.ts
 * or restore-engine.ts). Never carries secret material or attacker-
 * controlled path/member names, matching both modules' existing discipline.
 */
export class BackupRestoreCliRefusal extends Error {
  readonly code: BackupRestoreCliRefusalCode;

  constructor(message: string, code: BackupRestoreCliRefusalCode) {
    super(message);
    this.name = "BackupRestoreCliRefusal";
    this.code = code;
  }
}

function refuse(code: BackupRestoreCliRefusalCode, message: string): never {
  throw new BackupRestoreCliRefusal(message, code);
}

/**
 * The engine reaches only the bundled orbit-db (POSTGRES_* settings), so with
 * an external DATABASE_URL a backup would dump, and a restore overwrite, the
 * wrong database while reporting success. Refuse before anything is stopped.
 */
function refuseExternalDatabase(): void {
  for (const name of ["DATABASE_URL", "DATABASE_URL_FILE"]) {
    if (process.env[name]) {
      refuse("database-url-unsupported", `preflight/configuration failed; ${name} is set in .env-orbit, but backup, restore and recovery export cover only the bundled orbit-db database. Back up an external database with its own tools.`);
    }
  }
}

function rmSafely(path: string): void {
  try {
    // recursive: callers hand this directories, and a non-recursive rmSync
    // of one throws, which the catch below would hide.
    rmSync(path, { force: true, recursive: true });
  } catch {
    // Best-effort, matching restore.sh/import-recovery-bundle.sh's own `|| true` cleanup.
  }
}

function isSymlinkPath(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Nothing at all at the path: not a file, a directory, or a link (even a dangling one). */
function isAbsentPath(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

// --- cross-process backup/restore lock (O2-R7, #1151 RANGE-R6/S3/S4) -------
//
// Before O2-R7, two concurrent `orbit restore` runs were only ever
// distinguished by the journal restore.sh/writeRestoreJournal writes at the
// *end* of checkpointing — so both could pass the "no journal yet" check,
// stage, capacity-check and confirm concurrently, and both reach the
// checkpoint/cutover machinery at once. Taking this lock as the very first
// step closes that window; a second run against the same backup directory
// fails fast instead of racing.
//
// `runBackup` originally took no lock at all, reopening the identical O2-R3
// hazard (a backup's stopApp/startApp racing a restore's cutover) inside the
// new code, and did so under a different file name than the Bash scripts'
// shared lock (scripts/backup.sh / scripts/restore.sh / scripts/
// import-recovery-bundle.sh's `.orbit-backup-restore.lock`). `--dir`'s backup
// directory matches the Bash scripts' default `ORBIT_BACKUP_DIR` (both
// `<root>/backups`), so by default both sides contend for the same file.
//
// The lock is the same flock(2) the Bash scripts hold (#1151 RANGE-R6/S3/S4):
// `exec {fd}>file; flock -n $fd`, held on the open file description until
// the process closes it or exits. An earlier version here created the file
// with O_EXCL, wrote an owner marker and closed it. That gave no mutual
// exclusion against the Bash scripts at all: their `exec {fd}>file`
// truncated the marker and `flock -n` succeeded at once, since nobody held a
// flock, so a Bash backup/restore ran its own stop/start and cutover
// alongside a TS one. Here the fd stays open for the whole run and the
// `flock` utility locks it through inheritance (the child's fd 3 is our open
// file description, which is what flock(2) locks belong to), so the lock
// outlives the child. The kernel drops it on close, exit or crash, so there
// is no stale state to reclaim. The file is never removed: a Bash run
// blocked in `flock` on the old inode would wake holding a lock nobody else
// can see. Since #1211 the CLI runs inside the deployment (a compose one-off
// on orbit-app) with the backups directory bind-mounted from the host: same
// kernel, so the flock still excludes a second run, and BusyBox in the
// image provides the `flock` command.
const BACKUP_RESTORE_LOCK_FILE_NAME = ".orbit-backup-restore.lock";

function ensurePrivateBackupDirectory(backupDirectory: string): void {
  mkdirSync(backupDirectory, { recursive: true });
  chmodSync(backupDirectory, SECURE_DIRECTORY_MODE);
  // #1211 E6: the engine runs as root inside the deployment; what it creates
  // on the host belongs to the operator.
  applyHostOwnership(backupDirectory);
}

// Who holds the lock, written into the lock file once the flock is taken so a
// contender can tell whether the holder stopped orbit-app. The shells read
// exit 75 ("restore-locked") as "the holder stopped orbit-app and will start
// it again", and skip their own restart; a holder that never stops the app
// (an export) must not produce that status, or the app stays down.
interface BackupRestoreLockHolder {
  operation: "backup" | "restore" | "recover" | "finish" | "export" | "import";
  ownsApp: boolean;
}

function lockHolderOwnsApp(lockPath: string): boolean {
  try {
    const record: unknown = JSON.parse(readFileSync(lockPath, "utf8"));
    // Anything but an explicit `false` (empty, unreadable, a run killed before
    // writing its record) is treated as owning the app: the conservative side.
    return !(typeof record === "object" && record !== null && (record as { ownsApp?: unknown }).ownsApp === false);
  } catch {
    return true;
  }
}

function acquireBackupRestoreLock(backupDirectory: string, holder: BackupRestoreLockHolder): () => void {
  ensurePrivateBackupDirectory(backupDirectory);
  const lockPath = join(backupDirectory, BACKUP_RESTORE_LOCK_FILE_NAME);

  let fd: number;
  try {
    fd = openSync(lockPath, constants.O_CREAT | constants.O_WRONLY, 0o600);
    applyHostOwnership(lockPath);
  } catch {
    refuse("restore-locked", `Could not open the orbit backup/restore lock at ${lockPath}.`);
  }
  const result = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "pipe", "pipe", fd], encoding: "utf8" });
  if (result.status !== 0) {
    closeSync(fd);
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      refuse(
        "restore-locked",
        "The `flock` command (util-linux) is required to take the orbit backup/restore lock, as scripts/backup.sh and scripts/restore.sh already require. Install util-linux and retry.",
      );
    }
    if (result.status === 1) {
      if (!lockHolderOwnsApp(lockPath)) {
        refuse(
          "backup-busy",
          `An orbit recovery-bundle export is in progress against this backup directory (lock held at ${lockPath}); retry when it finishes.`,
        );
      }
      refuse(
        "restore-locked",
        `Another orbit backup or restore is already running against this backup directory (lock held at ${lockPath}). Wait for it to finish.`,
      );
    }
    const detail = result.error ? result.error.message : (result.stderr ?? "").trim();
    refuse("restore-locked", `Could not take the orbit backup/restore lock at ${lockPath}: ${detail || `flock exited with status ${String(result.status)}`}.`);
  }

  try {
    ftruncateSync(fd, 0);
    writeSync(fd, `${JSON.stringify({ pid: process.pid, ...holder })}\n`, 0);
  } catch {
    // A missing record reads as owning the app, the conservative side.
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    // Cleared so the next holder's contenders never read this record in the
    // moment between that holder's flock and its own write.
    try {
      ftruncateSync(fd, 0);
    } catch {
      // Best effort: the flock itself is released by the close below.
    }
    closeSync(fd);
  };
}

// No signal handlers here: the engine is crash-only. Its docker/pg work runs
// in spawnSync, so a JS listener could only run after the step finished, and
// one removed in a `finally` drops the pending signal, turning Ctrl-C into
// exit 0. A signal therefore ends the process by the signal (in the one-off
// container Node is PID 1, so `docker stop` ends in SIGKILL anyway). Scratch
// is swept by the next locked run (sweepKilledBackupScratch) and state is
// recovered from the journal and checkpoint by `restore --recover`.

/**
 * restore.sh:886-889 (guarantee #44): both the private backup directory and
 * the restore-evidence directory must not be symlinks, checked before any
 * restore state is written; the backup directory is then created (if
 * missing) at the private 0700 mode, matching restore.sh's own `mkdir -p`+
 * `chmod 700` before any preflight work begins.
 */
function ensureBackupDirectorySafe(paths: RestorePaths): void {
  if (isSymlinkPath(paths.backupDirectory)) {
    refuse("backup-directory-unsafe", "preflight/configuration failed; the private backup directory must not be a symbolic link.");
  }
  ensurePrivateBackupDirectory(paths.backupDirectory);
  if (isSymlinkPath(paths.restoreRoot)) {
    refuse("backup-directory-unsafe", "preflight/configuration failed; the restore evidence directory must not be a symbolic link.");
  }
}

/** `date -u +%Y%m%d-%H%M%S` (backup.sh:12, export-recovery-bundle.sh:11) — the timestamp embedded in both bundles' file names. */
function formatBundleTimestamp(now: Date): string {
  const iso = now.toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

/** `date -u +%Y-%m-%dT%H:%M:%SZ` (backup.sh:162) — the manifest's own `created_at`, a separate `date` call in Bash and so intentionally computed independently here too (may differ from the filename timestamp by up to a second, matching the original). */
function formatManifestTimestamp(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, "Z");
}

// ---------------------------------------------------------------------------
// backup.sh's validate_bundle (:102-133) end-to-end, composing recovery-
// bundle.ts's layer-1 layout/manifest/HMAC/checksum checks with its own
// pg_restore/document-archive completion — the single pipeline
// `orbit backup --verify`, restore.sh's own inline bundle load, and
// export-recovery-bundle.sh's source-bundle preflight (guarantee #4) all
// three call identically in Bash.
// ---------------------------------------------------------------------------

export interface VerifiedBackupBundle {
  extractedDir: string;
  manifestFields: BackupManifestFields;
}

/** `workDir` is caller-owned scratch space (not yet containing `extracted/`), matching this module's existing extractedDir convention. */
export function verifyBackupBundle(
  bundlePath: string,
  documentKekHex: string,
  workDir: string,
  adapter: Pick<BackupDockerAdapter, "pgRestoreListOk">,
): VerifiedBackupBundle {
  requireRegularNonSymlinkFile(bundlePath, "The bundle must be a regular, non-symbolic-link file.");
  validateBackupBundleLayout(bundlePath);
  const extractedDir = join(workDir, "extracted");
  mkdirSync(extractedDir, { recursive: true });
  extractTar(bundlePath, extractedDir);
  const manifestFields = validateBackupBundleContents(extractedDir, documentKekHex, adapter);
  return { extractedDir, manifestFields };
}

// ---------------------------------------------------------------------------
// orbit backup — create_bundle's outer wrapper (backup.sh:135-179): timestamp
// and private-work-directory setup around createBackupBundle, which already
// ports create_bundle's own body end-to-end (slice 2).
// ---------------------------------------------------------------------------

export interface RunBackupOptions {
  backupDirectory: string;
  /** The live key, or how to read it: a reader is called only once the lock is held (#1151 RANGE-R7, backup.sh's lock-then-read order). */
  documentKekHex: string | (() => string);
  /** The live key file; the CLI always passes it so an open rotation is refused. */
  documentKekFile?: string;
  /** #2014: the deployment folder, so a journal another install left says so. */
  deploymentDirectory?: string;
  adapter: BackupDockerAdapter;
  now: Date;
}

/**
 * A restore that exited 0 keeps its journal until restore.sh has seen Orbit
 * healthy and run `restore --finish`, and the lock is free during that wait.
 * A backup or export taking the lock then would make --finish fail, so both
 * refuse while any journal exists. Called under the lock: a restore still
 * running holds it and writes the journal, and must be answered as
 * restore-locked (75, it owns orbit-app); only a journal with no holder is
 * restore-unfinished. A journal shown to be another install's says so
 * (#2014 L1): --finish and --recover here could not help.
 */
function refuseWhileRestoreUnfinished(backupDirectory: string, deploymentDirectory: string | undefined): void {
  const paths = deriveRestorePaths(backupDirectory, "", deploymentDirectory); // the key file plays no part in the journal path
  const { journalPath } = paths;
  if (existsSync(journalPath) || isSymlinkPath(journalPath)) {
    refuseIfAnotherInstallsJournal(paths);
    refuse(
      "restore-unfinished",
      "A restore has not been finished; run bash scripts/restore.sh --finish once Orbit is healthy, or --recover to roll it back.",
    );
  }
}

export function runBackup(options: RunBackupOptions): CreateBackupBundleResult {
  refuseExternalDatabase();
  // While a rotation is open, new rows are wrapped under document-kek-next,
  // which a bundle does not carry: it could not bring them back.
  if (options.documentKekFile) refuseIfDocumentKekRotationOpen(options.documentKekFile);
  // #1151 RANGE-R6/RANGE-S3: taken before anything else, same as runRestore
  // — otherwise a backup's own stopApp/startApp (inside createBackupBundle)
  // can race a concurrent restore's document-tree/database cutover.
  const releaseLock = acquireBackupRestoreLock(options.backupDirectory, { operation: "backup", ownsApp: true });
  try {
    refuseWhileRestoreUnfinished(options.backupDirectory, options.deploymentDirectory);
    // #1151 RANGE-R7: read only now, under the lock — an import's two-rename
    // key swap (taken under the same lock) can leave the live key file
    // briefly absent.
    const documentKekHex = typeof options.documentKekHex === "function" ? options.documentKekHex() : options.documentKekHex;
    const finalTarPath = join(options.backupDirectory, `orbit-${formatBundleTimestamp(options.now)}.tar`);
    sweepKilledBackupScratch(options.backupDirectory);
    return createBackupBundle(options.backupDirectory, finalTarPath, documentKekHex, options.adapter, formatManifestTimestamp(options.now));
  } finally {
    releaseLock();
  }
}

/**
 * Removes the scratch directories of createBackupBundle (`.orbit-backup.*`,
 * holding a plaintext database dump) and of a recovery export
 * (`.orbit-recovery.*`, holding a copy of the source bundle), and any
 * unpublished `<bundle>.tar.installing`, left by a killed run whose own
 * `finally` never got to them. Backup and export both call it with the lock
 * held, so nothing live can match.
 */
function sweepKilledBackupScratch(backupDirectory: string): void {
  let names: string[];
  try {
    names = readdirSync(backupDirectory);
  } catch {
    return;
  }
  for (const name of names) {
    const isScratch = name.startsWith(".orbit-backup.") || name.startsWith(".orbit-recovery.");
    if (isScratch || name.endsWith(".tar.installing")) rmSafely(join(backupDirectory, name));
  }
}

// ---------------------------------------------------------------------------
// restore.sh's prepare_staged_bundle (:334-353, guarantees #7-10): the
// private-staging preflight, entirely before capacity/confirmation/cutover.
// ---------------------------------------------------------------------------

export interface StagedRestoreBundle {
  extractedDir: string;
  stagedDocumentsRoot: string;
  manifestFields: BackupManifestFields;
}

export function stageAndPreflightRestoreBundle(
  backupTarPath: string,
  documentKekHex: string,
  workDir: string,
  adapter: Pick<RestoreDockerAdapter, "pgRestoreListOk" | "createStageDatabase" | "dropStageDatabase" | "listStageDatabases" | "restoreDumpToDatabase" | "queryReport" | "queryAppliedMigrations">,
  stagingId: string,
  /** #1965: this image's migration hashes, in order (PreflightValidateBundleOptions.imageMigrationHashes). */
  imageMigrationHashes: readonly string[],
  /** Only under the lock: a preflight holds none. */
  dropLeftovers = false,
): StagedRestoreBundle {
  const { extractedDir, manifestFields } = verifyBackupBundle(backupTarPath, documentKekHex, workDir, adapter);
  const stagedDocumentsRoot = join(workDir, "staged-documents");
  mkdirSync(stagedDocumentsRoot, { recursive: true });
  try {
    extractTar(join(extractedDir, "documents.tar"), stagedDocumentsRoot);
  } catch (error) {
    if (error instanceof RecoveryBundleRefusal && error.code === "insufficient-space") {
      refuse("staging-failed", "preflight/staging failed; not enough space to stage the document tree.");
    }
    refuse("staging-failed", "preflight/staging failed; the document tree could not be staged privately.");
  }
  if (dropLeftovers) dropLeftoverStageDatabases(adapter);
  preflightValidateBundle({ adapter, databaseDumpPath: join(extractedDir, "database.dump"), stagedDocumentsRoot, stagingId, imageMigrationHashes });
  return { extractedDir, stagedDocumentsRoot, manifestFields };
}

// ---------------------------------------------------------------------------
// orbit restore — restore.sh's main flow (:897-933): staged preflight ->
// check_capacity (slice 4, guarantees #11-12) -> confirmation gate
// (guarantee #46, invoked at exactly restore.sh's own confirmation point —
// the CLI layer owns the actual prompt/machine-prompt/--yes mechanism) ->
// RestoreRun's checkpoint/cutover/finalize, with dispose() always run (the
// `cleanup` EXIT-trap equivalent), matching restore.sh's own
// trap-always-fires discipline.
// ---------------------------------------------------------------------------

export interface RestoreOrchestrationTestHooks {
  /** Fires immediately after createCheckpoint() completes — the rehearsal harness's SIGKILL point, matching restore.sh's own `ORBIT_RESTORE_TEST_HARD_INTERRUPT_STAGE=after-checkpoint`. */
  afterCheckpoint?: () => void;
  afterDocumentsReplaced?: () => void;
  afterDatabaseRestored?: () => void;
}

export interface RunRestoreOptions {
  backupTarPath: string;
  documentKekHex: string;
  paths: RestorePaths;
  adapter: RestoreDockerAdapter;
  /** #1965: this image's migration hashes, in order, from migration-integrity.ts's reader; the staged backup's journal must be a prefix of them. */
  imageMigrationHashes: readonly string[];
  /** Caller-owned scratch directory for this whole run (staging, capacity probing, and RestoreRun's own workDir all live under it); removed by the caller after this function returns or throws. */
  workDir: string;
  /**
   * guarantee #46: destructive restore requires explicit operator opt-in.
   * Invoked exactly once, at the same point restore.sh itself prompts
   * (:903-910) — after the staged-bundle preflight and capacity check both
   * pass, immediately before the checkpoint (the first live mutation) is
   * taken — never before, so an operator is never asked to confirm a
   * restore that preflight/capacity would have refused anyway, and never
   * after any live state has changed.
   */
  confirm: () => boolean;
  /** The confirmer is `--yes`, which confirms only with ORBIT_NONINTERACTIVE_RESTORE=true: a refusal names that switch. */
  confirmedByYesFlag?: boolean;
  /** ORBIT_RESTORE_ROLLBACK_KEK_FILE equivalent (import-recovery-bundle.sh's key-swap safety net). */
  rollbackDocumentKekFile?: string;
  /** #1420: the recovery import found no live key file; the checkpoint records "no key" (RestoreRunOptions.noPreviousDocumentKek). */
  noPreviousDocumentKek?: boolean;
  /** #1536 A-R1: the key-less import's intent marker, cleared by the checkpoint (RestoreRunOptions.noKeyImportMarkerFile). */
  noKeyImportMarkerFile?: string;
  hooks?: RestoreDurabilityHooks;
  testHooks?: RestoreOrchestrationTestHooks;
  /** The caller already holds the backup/restore lock (runImportRecoveryBundle takes it before swapping the key, as import-recovery-bundle.sh did). */
  lockHeld?: boolean;
  /**
   * `orbit restore --preflight` (#1211 amendment E3a): stage, validate and
   * capacity-check the bundle, then return before confirm(). restore.sh runs
   * this while Orbit is still up, so it stops nothing and leaves no journal
   * or checkpoint; its stage database is dropped and its scratch lives in
   * the caller's workDir. The full run repeats every check: this is a gate,
   * never an input.
   */
  preflightOnly?: boolean;
  /** #2014: ORBIT_RESTORE_CLAIM as given. A fresh restore never takes it: a journal that names no install refuses as any journal does. */
  restoreClaim?: string;
}

export type RunRestoreResult = RestoreDisposeResult | { outcome: "completed" } | { outcome: "preflight-passed" };

export function runRestore(options: RunRestoreOptions): RunRestoreResult {
  refuseExternalDatabase();
  // O2-R7: taken before anything else, including the journal-exists check
  // below — the journal written at the end of checkpointing was the only
  // thing stopping two concurrent restores, and both could pass that check
  // before either got far enough to write it. A preflight stops nothing, so
  // it must not hold the lock the shells treat as owning orbit-app: a backup
  // that met it would leave the app stopped for a run that never restarts it.
  const takeLock = !options.lockHeld && !options.preflightOnly;
  const releaseLock = takeLock ? acquireBackupRestoreLock(options.paths.backupDirectory, { operation: "restore", ownsApp: true }) : () => undefined;
  try {
    return runRestoreLocked(options);
  } finally {
    releaseLock();
  }
}

function runRestoreLocked(options: RunRestoreOptions): RunRestoreResult {
  ensureBackupDirectorySafe(options.paths);
  // A link at the journal's path counts as an unfinished restore too, as it
  // did for restore.sh: only nothing at all means no restore is open.
  // #2024: this install's journal in state `removing` is a restore already over. With the lock
  // its removal is finished here; the preflight holds none, so it removes nothing and goes on.
  if (existsSync(options.paths.journalPath) || isSymlinkPath(options.paths.journalPath)) {
    const removing = thisInstallsRemovingJournal(options.paths);
    if (removing === undefined) {
      refuseIfAnotherInstallsJournal(options.paths);
      refuse("restore-journal-exists", "preflight/journal failed; an unfinished restore exists; run bash scripts/restore.sh --recover before starting a new restore.");
    }
    if (!options.preflightOnly) finishStoppedRestoreRemoval(options.paths, removing);
  }
  // restore.sh checked for an open document-KEK rotation before reading the
  // key or staging anything; RestoreRun.prepare() checks again, after the
  // confirmation, before the checkpoint.
  refuseIfDocumentKekRotationOpen(options.paths.documentKekFile);
  // #1151 O2-R6/O2-R10: with the lock held and no journal, a checkpoint
  // directory still marked as being prepared can only be a killed run's
  // leftover; remove it rather than leave a full dump on disk forever. A
  // preflight holds no lock, so to it the marker could be a live run's.
  // #2024: one with no marker can only be a stopped finish's of the old order.
  if (!options.preflightOnly) {
    for (const orphan of listOrphanedCheckpoints(options.paths.restoreRoot)) removeOrphanedCheckpoint(options.paths.restoreRoot, orphan);
    sweepStoppedFinishLeftovers(options.paths);
  }

  const stagingWorkDir = join(options.workDir, "staging");
  mkdirSync(stagingWorkDir, { recursive: true });
  const stagingId = `${Date.now()}_${process.pid}`;
  const staged = stageAndPreflightRestoreBundle(options.backupTarPath, options.documentKekHex, stagingWorkDir, options.adapter, stagingId, options.imageMigrationHashes, !options.preflightOnly);

  checkRestoreCapacity({
    stagedDocumentsKib: directoryUsageKib(staged.stagedDocumentsRoot),
    backupBytes: statSync(options.backupTarPath).size,
    currentDatabaseBytes: options.adapter.measureLiveDatabaseSizeBytes(),
    currentDocumentKib: options.adapter.measureLiveDocumentTreeKib(),
    hostAvailableKib: filesystemAvailableKib(options.paths.backupDirectory),
    tempAvailableKib: filesystemAvailableKib(stagingWorkDir),
    volumeAvailableKib: options.adapter.measureDocumentVolumeAvailableKib(),
  });
  if (options.preflightOnly) return { outcome: "preflight-passed" };

  if (!options.confirm()) {
    refuse("restore-not-confirmed", options.confirmedByYesFlag ? "--yes needs ORBIT_NONINTERACTIVE_RESTORE=true; restore cancelled." : "confirmation failed; restore cancelled.");
  }

  // #2014: the id this restore's journal records, made now if absent; L4 when it cannot be, before anything is changed.
  const installId = options.paths.deploymentDirectory === undefined ? undefined : ensureInstallId(options.paths.deploymentDirectory);
  const runWorkDir = join(options.workDir, "run");
  mkdirSync(runWorkDir, { recursive: true });
  const run = RestoreRun.prepare({
    adapter: options.adapter,
    paths: options.paths,
    workDir: runWorkDir,
    rollbackDocumentKekFile: options.rollbackDocumentKekFile,
    noPreviousDocumentKek: options.noPreviousDocumentKek,
    noKeyImportMarkerFile: options.noKeyImportMarkerFile,
    installId,
    hooks: options.hooks,
  });

  try {
    run.createCheckpoint();
    options.testHooks?.afterCheckpoint?.();

    run.cutoverDocuments(join(staged.extractedDir, "documents.tar"));
    options.testHooks?.afterDocumentsReplaced?.();

    run.cutoverDatabase(join(staged.extractedDir, "database.dump"));
    options.testHooks?.afterDatabaseRestored?.();

    run.finalize();
    return { outcome: "completed" };
  } finally {
    // dispose() is the `cleanup` EXIT-trap equivalent: always runs, success or
    // failure (restore.sh's `trap cleanup EXIT` fires unconditionally); safe
    // to call after a successful finalize() too (RestoreRun.dispose() is
    // idempotent and, once completed=true, only removes runWorkDir).
    run.dispose();
  }
}

const LEFTOVER_STAGE_DATABASE_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * A run drops its stage databases only in a finally of the same process, so
 * a killed run leaves a full copy of the live data in Postgres. Called with
 * the lock held, before this run creates its own: a checkpoint stage database
 * (only ever made under the lock) can then only be a killed run's. A
 * preflight holds no lock, so its orbit_restore_stage_<ms>_<pid>, and the
 * `_journal` one a recovery bundle's check makes (#1990), is dropped
 * only once a day old, by which time it can only be a killed run's too.
 */
function dropLeftoverStageDatabases(adapter: Pick<RestoreDockerAdapter, "listStageDatabases" | "dropStageDatabase">): void {
  for (const name of adapter.listStageDatabases()) {
    if (name.startsWith("orbit_restore_stage_")) {
      const createdAt = /^orbit_restore_stage_(\d+)_\d+(?:_journal)?$/.exec(name)?.[1];
      if (createdAt === undefined || Date.now() - Number(createdAt) <= LEFTOVER_STAGE_DATABASE_AGE_MS) continue;
    }
    adapter.dropStageDatabase(name);
  }
}

/**
 * `restore --recover` under the same backup/restore lock as every other run,
 * as restore.sh held it for both paths (#1151 O2-R3): a backup must not stop
 * and start orbit-app while a recovery is reapplying a checkpoint.
 */
export function runRecoverRestore(options: RecoverRestoreOptions): RestoreDisposeResult {
  const releaseLock = acquireBackupRestoreLock(options.paths.backupDirectory, { operation: "recover", ownsApp: true });
  try {
    // #2014: another install's (or an unclaimed) journal is refused before anything is dropped.
    const fields = readJournalFieldsIfReadable(options.paths.journalPath);
    if (fields !== undefined) refuseUnlessThisInstallsJournal(options.paths, fields, options.restoreClaim);
    dropLeftoverStageDatabases(options.adapter);
    const result = recoverRestore(options);
    if (result.outcome === "completed") {
      removeSpentImportRollbackKey(options.paths.documentKekFile);
      // #1536 A-R1: recovery has put "no key" back; a marker left by a kill between the journal and its clearing is spent.
      clearNoKeyImportMarker(noKeyImportMarkerPath(options.paths.documentKekFile));
    }
    return result;
  } finally {
    releaseLock();
  }
}

/** The journal's fields, or undefined for any journal that cannot be read: recoverRestore then refuses it as before. */
function readJournalFieldsIfReadable(journalPath: string): RestoreJournalFields | undefined {
  try {
    return readRestoreJournalFields(journalPath);
  } catch {
    return undefined;
  }
}

/**
 * A recovery import killed after its checkpoint leaves the original key in
 * `<key>.import-rollback`; recovery has just put that same key back live, so
 * the copy is spent and would make the next import refuse. Removed only when
 * it matches the live key: any other key there is the operator's to resolve.
 */
function removeSpentImportRollbackKey(documentKekFile: string): void {
  const rollbackPath = `${documentKekFile}.import-rollback`;
  if (isSymlinkPath(rollbackPath) || !existsSync(rollbackPath)) return;
  const keyOf = (path: string): string => readFileSync(path, "utf8").replace(/[\r\n]+$/, "");
  try {
    if (keyOf(rollbackPath) === keyOf(documentKekFile)) rmSync(rollbackPath, { force: true });
  } catch {
    // Unreadable: leave it for the operator, as the import's refusal says.
  }
}

/**
 * `restore --finish`: the shell runs it once Orbit has started and passed
 * its health check on the restored data, which is only then known to be
 * servable. Until it does, the journal and checkpoint stay, so a restore
 * the running image cannot serve can still be undone with `restore --recover`.
 * No journal means nothing to finish. Only a completed restore's evidence is
 * removed: any other state is an unfinished restore or failed rollback.
 * #2014: only this install's own restore (or one it claims) is finished;
 * another install's journal and checkpoint are that install's only way back.
 * #2024: it ends through endRestore (state `removing`, ended=completed, then
 * the checkpoint, then the journal); a journal already at `removing` has its
 * removal finished. Then, with no journal, a checkpoint the old order left
 * is looked for.
 */
export function runFinishRestore(options: { paths: RestorePaths; restoreClaim?: string }): void {
  const releaseLock = acquireBackupRestoreLock(options.paths.backupDirectory, { operation: "finish", ownsApp: true });
  try {
    if (existsSync(options.paths.journalPath)) {
      const fields = readRestoreJournalFields(options.paths.journalPath);
      const installId = refuseUnlessThisInstallsJournal(options.paths, fields, options.restoreClaim);
      if (fields.state === "removing") {
        finishStoppedRestoreRemoval(options.paths, fields);
      } else {
        requireRestoreCheckpoint(fields, options.paths.restoreRoot);
        if (fields.state !== "database-restored") {
          refuse(
            "restore-unfinished",
            "finish failed; the restore journal does not record a completed restore; keep Orbit stopped and run bash scripts/restore.sh --recover.",
          );
        }
        endRestore(options.paths, { ...fields, installId: installId ?? fields.installId }, "completed");
      }
    }
    sweepStoppedFinishLeftovers(options.paths);
  } finally {
    releaseLock();
  }
}

// ---------------------------------------------------------------------------
// orbit export-recovery-bundle — export-recovery-bundle.sh's orchestration
// (:1-70): verify the source bundle passes full backup.sh --verify
// (guarantee #4), wrap the document KEK in a passphrase envelope, and
// package/publish the four-member recovery bundle.
// ---------------------------------------------------------------------------

export interface RunExportRecoveryBundleOptions {
  sourceBundlePath: string;
  documentKekHex: string;
  /** The live key file; the CLI always passes it so an open rotation is refused. */
  documentKekFile?: string;
  /** Both entries, already collected; or `collectPassphrase` instead, called only once the source bundle has passed verification (export-recovery-bundle.sh's order). */
  passphrase?: string;
  passphraseConfirmation?: string;
  /** Returns a passphrase it has already had confirmed. */
  collectPassphrase?: () => string;
  backupDirectory: string;
  /** #2014: the deployment folder, so a journal another install left says so. */
  deploymentDirectory?: string;
  adapter: Pick<BackupDockerAdapter, "pgRestoreListOk" | "recordRecoveryBundleExported">;
  now: Date;
}

export function runExportRecoveryBundle(options: RunExportRecoveryBundleOptions): { finalPath: string } {
  refuseExternalDatabase();
  // Same reason as runBackup: the recovery bundle carries only the current key.
  if (options.documentKekFile) refuseIfDocumentKekRotationOpen(options.documentKekFile);
  requireRegularNonSymlinkFile(options.sourceBundlePath, "Usage: orbit export-recovery-bundle <backup.tar>");
  // Held for the whole run so that scratch left by a killed export can be
  // told from a live one's and swept here (or by the next backup). An export
  // never stops orbit-app, so a backup or restore it turns away restarts it.
  const releaseLock = acquireBackupRestoreLock(options.backupDirectory, { operation: "export", ownsApp: false });
  try {
    refuseWhileRestoreUnfinished(options.backupDirectory, options.deploymentDirectory);
    sweepKilledBackupScratch(options.backupDirectory);
    return exportRecoveryBundleLocked(options);
  } finally {
    releaseLock();
  }
}

function exportRecoveryBundleLocked(options: RunExportRecoveryBundleOptions): { finalPath: string } {
  const workDir = mkdtempSync(join(options.backupDirectory, ".orbit-recovery."));
  applyHostOwnership(workDir);
  try {
    // guarantee #4: the source backup bundle must pass full verification
    // before a recovery bundle is produced from it.
    verifyBackupBundle(options.sourceBundlePath, options.documentKekHex, join(workDir, "verify"), options.adapter);

    const passphrase = options.collectPassphrase ? options.collectPassphrase() : (options.passphrase ?? "");
    requireValidPassphrase(passphrase);
    requireMatchingPassphrase(passphrase, options.collectPassphrase ? passphrase : (options.passphraseConfirmation ?? ""));

    const innerBundlePath = join(workDir, "orbit-backup.tar");
    copyFileSync(options.sourceBundlePath, innerBundlePath);

    const envelope = encryptDocumentKek(options.documentKekHex, passphrase);
    const envelopePath = join(workDir, "document-kek.enc");
    writeSecretFile(envelopePath, envelope, SECURE_FILE_MODE);

    const manifestPath = join(workDir, "manifest");
    writeSecretFile(manifestPath, buildRecoveryManifest(), SECURE_FILE_MODE);

    const checksums = `${sha256File(innerBundlePath)}  orbit-backup.tar\n${sha256File(envelopePath)}  document-kek.enc\n`;
    writeSecretFile(join(workDir, "checksums.sha256"), checksums, SECURE_FILE_MODE);

    const finalPath = join(options.backupDirectory, `orbit-recovery-${formatBundleTimestamp(options.now)}.tar`);
    const temporaryPath = `${finalPath}.installing`;
    try {
      createTar(workDir, temporaryPath, [...RECOVERY_BUNDLE_MEMBERS]);
      publishBundleAtomically(temporaryPath, finalPath);
    } catch (error) {
      // A refused publish (the name is taken) or a failed tar must not leave
      // a full-size bundle copy behind.
      rmSafely(temporaryPath);
      throw error;
    }
    // #968: the bundle is on disk before the administration card can clear,
    // never the other way round — a failed record here still leaves a
    // usable bundle at finalPath, so this throws rather than swallowing the
    // failure (RunExportRecoveryBundleOptions.adapter's own doc comment).
    options.adapter.recordRecoveryBundleExported();
    return { finalPath };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// orbit import-recovery-bundle — import-recovery-bundle.sh's orchestration
// (:1-121): validate the recovery bundle, decrypt the wrapped document KEK,
// swap the live key with an automatic-rollback safety net, and drive the
// inner backup bundle through the same runRestore() every direct `orbit
// restore` invocation uses (ORBIT_RESTORE_ROLLBACK_KEK_FILE's callee-side
// seam, restore-engine.ts's `rollbackDocumentKekFile` option, wired to its
// real caller for the first time in this slice).
// ---------------------------------------------------------------------------

export interface RunImportRecoveryBundleOptions {
  recoveryBundlePath: string;
  /** The passphrase, or how to ask for it: a collector is called only once the archive, manifest and checksums have passed (import-recovery-bundle.sh's order). */
  passphrase: string | (() => string);
  liveDocumentKekFile: string;
  backupDirectory: string;
  /** #2014: the deployment folder, whose install id the inner restore's journal records. */
  deploymentDirectory?: string;
  adapter: RestoreDockerAdapter;
  /** #1965: passed to the inner restore's preflight (RunRestoreOptions.imageMigrationHashes). */
  imageMigrationHashes: readonly string[];
  /** import-recovery-bundle.sh guarantee #19: "Type IMPORT RECOVERY to continue". A callback is asked only once the recovered key has decrypted. */
  importConfirmed: boolean | (() => boolean);
  /** Runs once confirmed, before anything is changed (the CLI's PostgreSQL client check). */
  beforeRestore?: () => void;
  /** #1965, A-S2 (#2027): the CLI's PostgreSQL client check, before Orbit is stopped: the --preflight run's only database-side check, and in the full run made after beforeRestore, before the migration check reads the authenticated dump. */
  checkPostgresClient?: () => void;
  /** restore.sh guarantee #46, re-prompted by the inner restore.sh invocation (import-recovery-bundle.sh's `run_engine`, in its shared block, passes no `--yes`; it forwards `ORBIT_NONINTERACTIVE_RESTORE` only when the caller exported it, and one flag alone is never enough, so the inner script always re-confirms interactively) — a genuinely separate gate from `importConfirmed`, not a duplicate of it; see runRestore's `confirm` for why this is a callback, not a precomputed boolean. */
  confirmRestore: () => boolean;
  hooks?: RestoreDurabilityHooks;
  testHooks?: RestoreOrchestrationTestHooks;
  /**
   * `orbit import-recovery-bundle --preflight` (#1211 amendment E3a): the
   * journal, rotation and rollback-file checks and the archive preflight,
   * under the backup/restore lock, then return before the passphrase is
   * asked for. import-recovery-bundle.sh runs this while Orbit is still up;
   * it asks nothing and changes nothing.
   */
  preflightOnly?: boolean;
}

/**
 * `renameSync`, falling back to copy+fsync+unlink on EXDEV. The live
 * document KEK lives under the deployment directory while `workDir` is
 * `mkdtempSync(join(tmpdir(), ...))` — on Debian 13, Ubuntu 24.04+ and
 * Fedora, /tmp is tmpfs by default, a different filesystem from the
 * deployment directory, so a plain `renameSync` throws EXDEV
 * (issue #383). Mirrors writeRestoreJournal's (restore-engine.ts)
 * temp-then-publish durability shape: write the copy at its final secure
 * mode before any byte lands (writeSecretFile), fsync its data, then remove
 * the source — never leaving two live copies of key material if a step
 * after the copy throws.
 */
function renameSecretFileAcrossDevices(sourcePath: string, destinationPath: string): void {
  try {
    renameSync(sourcePath, destinationPath);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") {
      throw error;
    }
  }
  const descriptor = openSync(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  let content: Buffer;
  try {
    content = readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  writeSecretFile(destinationPath, content, SECURE_FILE_MODE);
  const destinationDescriptor = openSync(destinationPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    fsyncSync(destinationDescriptor);
  } finally {
    closeSync(destinationDescriptor);
  }
  unlinkSync(sourcePath);
}

/**
 * Mirrors import-recovery-bundle.sh's own binary outside view: either the
 * whole import completed, or it failed and threw — there is no partial
 * "resolved but not completed" return value, matching the Bash script's own
 * always-exit-1-on-any-inner-failure shape (rolled-back vs. rollback-failed
 * vs. manual-recovery-required are RestoreRun.dispose()'s internal
 * distinctions, already fully handled inside runRestore()).
 */
export function runImportRecoveryBundle(options: RunImportRecoveryBundleOptions): { outcome: "completed" } | { outcome: "preflight-passed" } {
  // A preflight takes no lock: it stops nothing, and the shells treat the
  // lock's holder as owning orbit-app. The full run takes it before the unpack.
  return importRecoveryBundleUnlocked(options);
}

function importRecoveryBundleUnlocked(options: RunImportRecoveryBundleOptions): { outcome: "completed" } | { outcome: "preflight-passed" } {
  requireRegularNonSymlinkFile(options.recoveryBundlePath, "Usage: bash scripts/import-recovery-bundle.sh <recovery.tar>");
  const paths = deriveRestorePaths(options.backupDirectory, options.liveDocumentKekFile, options.deploymentDirectory);
  if (existsSync(paths.journalPath)) {
    refuseIfAnotherInstallsJournal(paths);
    refuse(
      "restore-journal-exists",
      "preflight/journal failed; an unfinished restore exists; run bash scripts/restore.sh --recover before importing another recovery bundle.",
    );
  }
  // SS1-S3: never swap DOCUMENT_KEK under an open rotation. Checked here and
  // again after the prompts (which can sit open for as long as the operator
  // takes), as import-recovery-bundle.sh did.
  refuseIfDocumentKekRotationOpen(options.liveDocumentKekFile);

  // O2-S3: staged inside the install's own directory (a sibling of the live
  // document KEK file itself), not under workDir/tmpdir() — guaranteed same
  // filesystem as options.liveDocumentKekFile, and never removed by
  // workDir's own cleanup below. A previous failed import that could not
  // revert leaves this file *here*, where the next run (and an operator)
  // will find it, rather than it vanishing with a deleted scratch
  // directory. A leftover from an earlier failed import is refused rather
  // than silently reused or overwritten.
  const previousKekPath = `${options.liveDocumentKekFile}.import-rollback`;
  if (existsSync(previousKekPath)) {
    refuse(
      "rollback-conflict",
      `${previousKekPath} already exists, left over from a previous import that could not fully revert. Resolve it by hand (confirm whether it is the document KEK Orbit should be using, then move or remove it) before importing another recovery bundle.`,
    );
  }

  // Taken before the unpack and checksum check, not just before the swap: the
  // shell stopped the app before this started, and a backup landing during
  // that (possibly long) preflight or while the operator answers the prompts
  // would restart it and encrypt a bundle with the swapped key. Taken after
  // the refusals above, so those leave nothing behind. A preflight-only run
  // takes no lock.
  const releaseLock = options.preflightOnly
    ? () => {}
    : acquireBackupRestoreLock(options.backupDirectory, { operation: "import", ownsApp: true });
  try {
    const workDir = mkdtempSync(join(tmpdir(), "orbit-recovery-import-"));
    try {
      const extractedDir = join(workDir, "extracted");
      preflightRecoveryBundle(options.recoveryBundlePath, extractedDir);
      const innerBundlePath = join(extractedDir, "orbit-backup.tar");
      if (options.preflightOnly) {
        // The shell's --preflight run, made while Orbit is still up and asking
        // nothing. It has no key, so it does nothing with the inner backup
        // (#1965, A-S2 (#2027): its dump is read only once authenticated); the
        // client check reads nothing from the bundle and names a missing or
        // mismatched pg_restore before Orbit is stopped.
        options.checkPostgresClient?.();
        return { outcome: "preflight-passed" as const };
      }

      const passphrase = typeof options.passphrase === "function" ? options.passphrase() : options.passphrase;
      const envelope = readFileSync(join(extractedDir, "document-kek.enc"));
      // decryptDocumentKek already refuses (invalid-recovered-key) a plaintext
      // that isn't a well-formed 64-hex document key, so no separate re-check
      // is needed here.
      let recoveredKekHex: string;
      try {
        recoveredKekHex = decryptDocumentKek(envelope, passphrase)
          .toString("utf8")
          .replace(/[\r\n]+$/, "");
      } catch (error) {
        if (error instanceof RecoveryBundleRefusal && error.code === "invalid-recovered-key") {
          refuse("import-preflight-failed", "Recovery passphrase did not decrypt a valid document KEK.");
        }
        refuse("import-preflight-failed", "preflight/decryption failed; the recovery key could not be decrypted.");
      }

      const confirmed = typeof options.importConfirmed === "function" ? options.importConfirmed() : options.importConfirmed;
      if (!confirmed) {
        refuse("import-not-confirmed", "Recovery import cancelled.");
      }
      refuseIfDocumentKekRotationOpen(options.liveDocumentKekFile);
      // #1420: no live key file at all is accepted (the bundle brings one); anything else there must be a regular file.
      if (!isAbsentPath(options.liveDocumentKekFile)) {
        requireRegularNonSymlinkFile(options.liveDocumentKekFile, "The current document KEK must be a regular file.");
      }
      options.beforeRestore?.();
      // #1965, A-S2 (#2027): the client check, then the inner backup is
      // authenticated with the recovered key and only then is its dump's
      // migration journal checked, before this run stops Orbit or swaps the key.
      options.checkPostgresClient?.();
      preflightRecoveryBackupMigrations(options, innerBundlePath, workDir, recoveredKekHex);
      // #2014: the id the inner restore's journal records, made before the key swap changes anything.
      if (paths.deploymentDirectory !== undefined) ensureInstallId(paths.deploymentDirectory);
      return swapKeyAndRestore(options, paths, previousKekPath, recoveredKekHex, innerBundlePath, workDir);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  } finally {
    releaseLock();
  }
}

/**
 * #1536 A-R1: with the lock held, Orbit stopped and no journal, an intent marker beside the
 * live key means a key-less import (#1420) was killed after it began writing
 * its recovered key and before its checkpoint recorded "no previous key". The
 * marker holds the sha256 of the key that run was about to write (write-ahead
 * intent): the live key is removed only when it is that key. A different key
 * is the operator's (put back by hand after the kill) and is kept; only the
 * marker goes. A file there that is not a key at all (empty, or cut short by a
 * kill or power loss) is removed as that run's too. The key is removed before
 * the marker, so a failure here leaves the marker to try again.
 */
function removeInterruptedKeylessImportKey(liveDocumentKekFile: string): void {
  const markerFile = noKeyImportMarkerPath(liveDocumentKekFile);
  if (!existsSync(markerFile) && !isSymlinkPath(markerFile)) return;
  if (!isAbsentPath(liveDocumentKekFile)) {
    const intended = readNoKeyImportMarkerDigest(markerFile);
    const content = readKeyFileContent(liveDocumentKekFile);
    if (intended !== undefined && intended === sha256OfFile(liveDocumentKekFile)) {
      rmSync(liveDocumentKekFile, { force: true });
      fsyncPath(dirname(liveDocumentKekFile));
    } else if (content !== undefined && !isValidDocumentKekHex(content)) {
      // A marker beside a file that is not a key (empty, or cut short) can only
      // be the interrupted import's write; a key nobody can use is not kept.
      rmSync(liveDocumentKekFile, { force: true });
      fsyncPath(dirname(liveDocumentKekFile));
      process.stderr.write(`Orbit recovery import: the key file at ${liveDocumentKekFile} was left incomplete by an interrupted import; it was removed.\n`);
    } else {
      process.stderr.write(`Orbit recovery import: the key at ${liveDocumentKekFile} is not the one an interrupted import wrote; it was kept.\n`);
    }
  }
  clearNoKeyImportMarker(markerFile);
}

const NO_KEY_IMPORT_MARKER_PREFIX = "key_sha256=";

function readNoKeyImportMarkerDigest(markerFile: string): string | undefined {
  try {
    if (isSymlinkPath(markerFile)) return undefined;
    const match = new RegExp(`^${NO_KEY_IMPORT_MARKER_PREFIX}([0-9a-f]{64})\\n$`).exec(readFileSync(markerFile, "utf8"));
    return match?.[1];
  } catch {
    return undefined;
  }
}

/** sha256 (hex) of a regular file's bytes, or undefined when it cannot be read as one. */
function sha256OfFile(path: string): string | undefined {
  try {
    if (isSymlinkPath(path)) return undefined;
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return undefined;
  }
}

/** A key file's text with trailing CR/LF removed, or undefined when it cannot be read as a regular file. */
function readKeyFileContent(path: string): string | undefined {
  try {
    if (isSymlinkPath(path)) return undefined;
    return readFileSync(path, "utf8").replace(/[\r\n]+$/, "");
  } catch {
    return undefined;
  }
}

/**
 * Durably records, before the recovered key is written, that this run is
 * installing a key where there was none, and which key (its sha256, never the
 * key): published by rename, fsynced with its directory.
 */
function writeNoKeyImportMarker(markerFile: string, keyFileContent: string): void {
  const digest = createHash("sha256").update(keyFileContent).digest("hex");
  writeSecretFileDurably(markerFile, `${NO_KEY_IMPORT_MARKER_PREFIX}${digest}\n`, SECURE_FILE_MODE);
}

/**
 * import-recovery-bundle.sh's archive preflight (guarantees #5-9), with its
 * stable categories: nothing from tar or the checksum file, and no member
 * name, reaches the operator (test_recovery_bundle_diagnostics).
 */
function preflightRecoveryBundle(recoveryBundlePath: string, extractedDir: string): void {
  const archiveMessages: Partial<Record<string, string>> = {
    "archive-invalid": "preflight/archive failed; the recovery bundle archive is invalid.",
    "unexpected-members": "preflight/archive failed; the recovery bundle does not contain the expected files.",
    "link-or-special-entry": "preflight/archive failed; the recovery bundle contains a link or special file.",
  };
  const asImportRefusal = (step: () => void, messages: Partial<Record<string, string>>, fallback: string): void => {
    try {
      step();
    } catch (error) {
      const code = error instanceof RecoveryBundleRefusal ? error.code : "";
      refuse("import-preflight-failed", messages[code] ?? fallback);
    }
  };
  asImportRefusal(() => validateRecoveryBundleLayout(recoveryBundlePath), archiveMessages, "preflight/archive failed; the recovery bundle archive is invalid.");
  asImportRefusal(
    () => {
      mkdirSync(extractedDir, { recursive: true });
      extractTar(recoveryBundlePath, extractedDir);
    },
    { "insufficient-space": "preflight/archive failed; not enough space to stage the recovery bundle." },
    "preflight/archive failed; the recovery bundle could not be extracted.",
  );
  asImportRefusal(() => validateRecoveryManifestFormatVersion(extractedDir), {}, "preflight/manifest failed; the recovery bundle format is unsupported.");
  asImportRefusal(() => verifyRecoveryBundleChecksums(extractedDir), {}, "preflight/checksum failed; a recovery bundle member is corrupt.");
}

/**
 * #1965: the inner backup's migration journal alone, checked against this
 * image in the full run before it stops Orbit or swaps the key. Verify, then
 * use (A-S2 (#2027)): only the manifest, checksums, HMAC and database dump are
 * unpacked; the manifest's format version, the key fingerprint and the HMAC
 * are checked with the recovered key, and the dump against its entry in the
 * now-authenticated checksum list, refused as the inner restore refuses them.
 * Only then is the dump's journal restored, into a private stage database.
 * The document archive is left to the inner restore, which verifies the whole
 * backup and repeats the migration check on the whole database before its
 * checkpoint.
 */
function preflightRecoveryBackupMigrations(options: RunImportRecoveryBundleOptions, innerBundlePath: string, workDir: string, recoveredKekHex: string): void {
  validateBackupBundleLayout(innerBundlePath);
  const innerDir = join(workDir, "inner-backup");
  mkdirSync(innerDir, { recursive: true });
  try {
    extractTarMember(innerBundlePath, ["manifest", "checksums.sha256", "manifest.hmac", "database.dump"], innerDir);
    authenticateBackupManifest(innerDir, recoveredKekHex);
    verifyChecksumsFileMember(innerDir, join(innerDir, "checksums.sha256"), "database.dump");
    preflightMigrationJournal({
      adapter: options.adapter,
      databaseDumpPath: join(innerDir, "database.dump"),
      stagingId: `${Date.now()}_${process.pid}_journal`,
      imageMigrationHashes: options.imageMigrationHashes,
    });
  } finally {
    rmSync(innerDir, { recursive: true, force: true });
  }
}

function swapKeyAndRestore(
  options: RunImportRecoveryBundleOptions,
  paths: RestorePaths,
  previousKekPath: string,
  recoveredKekHex: string,
  innerBundlePath: string,
  workDir: string,
): { outcome: "completed" } {
  // O2-F3: a failed stop must abort before the key swap. Proceeding
  // would swap the live document KEK while the app may still be
  // reading documents under the old one.
  if (!options.adapter.stopApp()) {
    refuse("app-stop-failed", "The Orbit application could not be stopped; the document KEK was not changed.");
  }
  // Orbit is stopped and every check and prompt has passed: only now is a key
  // an interrupted key-less import left behind removed, so a refusal, a wrong
  // passphrase or a "no" before this point leaves the deployment as it found it.
  try {
    removeInterruptedKeylessImportKey(options.liveDocumentKekFile);
  } catch (error) {
    options.adapter.startApp();
    throw error;
  }
  // #1420: decided once, here, and passed on: with no live key file there is
  // nothing to set aside, and a rollback removes the key this import writes.
  const noPreviousKek = isAbsentPath(options.liveDocumentKekFile);
  const markerFile = noKeyImportMarkerPath(options.liveDocumentKekFile);
  const restoreWorkDir = mkdtempSync(join(workDir, "restore-"));
  try {
    if (!noPreviousKek) renameSecretFileAcrossDevices(options.liveDocumentKekFile, previousKekPath);
    else writeNoKeyImportMarker(markerFile, `${recoveredKekHex}\n`);
    // Published by rename: a kill or power cut here leaves no key file, never an empty one the marker cannot account for.
    writeSecretFileDurably(options.liveDocumentKekFile, `${recoveredKekHex}\n`, SECURE_FILE_MODE);

    runRestore({
      backupTarPath: innerBundlePath,
      documentKekHex: recoveredKekHex,
      paths,
      adapter: options.adapter,
      imageMigrationHashes: options.imageMigrationHashes,
      workDir: restoreWorkDir,
      confirm: options.confirmRestore,
      ...(noPreviousKek ? { noPreviousDocumentKek: true, noKeyImportMarkerFile: markerFile } : { rollbackDocumentKekFile: previousKekPath }),
      hooks: options.hooks,
      testHooks: options.testHooks,
      lockHeld: true,
    });
    // Success: the previous key is no longer needed.
    if (!noPreviousKek) rmSafely(previousKekPath);
    return { outcome: "completed" };
  } catch (error) {
    if (existsSync(paths.journalPath)) {
      // The inner restore left durable recovery evidence (a verified
      // checkpoint survived, per RestoreRun.dispose()'s own
      // manual-recovery-required/rollback-failed branches) — do not touch
      // the key further; the operator must run `restore.sh --recover`.
      refuse("restore-unfinished", "Inner backup restore left durable recovery evidence; run bash scripts/restore.sh --recover.");
    }
    // No journal: the inner restore never got far enough to leave
    // evidence (e.g. capacity/correspondence preflight failed) — revert
    // the key swap and restart the app, keeping the prior deployment usable.
    let revertFailed = false;
    try {
      if (noPreviousKek) rmSync(options.liveDocumentKekFile, { force: true });
      else renameSecretFileAcrossDevices(previousKekPath, options.liveDocumentKekFile);
    } catch {
      revertFailed = true;
    }
    options.adapter.startApp();
    // The key is gone (or was never written), so the marker's claim is spent; kept if the removal failed, for the rerun.
    if (noPreviousKek && !revertFailed) clearNoKeyImportMarker(markerFile);
    if (revertFailed && noPreviousKek) {
      const originalMessage = error instanceof Error ? error.message : String(error);
      refuse(
        "live-key-invalid",
        `Import failed (${originalMessage}) and the document KEK it wrote to ${options.liveDocumentKekFile} could not be removed; there was no key there before. Remove it by hand before using Orbit again.`,
      );
    }
    if (revertFailed) {
      // O2-S3: never silently lose the old key — it is still sitting at
      // previousKekPath (outside workDir, so the `finally` below never
      // touches it), and the operator is told exactly where.
      const originalMessage = error instanceof Error ? error.message : String(error);
      refuse(
        "live-key-invalid",
        `Import failed (${originalMessage}) and the previous document KEK could not be restored to ${options.liveDocumentKekFile}; it is preserved at ${previousKekPath}. Restore it by hand before using Orbit again.`,
      );
    }
    throw error;
  }
}
