import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fdatasyncSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { firstMigrationDivergence } from "../db/migration-integrity";
import { applyHostOwnership } from "./host-ownership";
import { displayHostPaths } from "./host-paths";
import {
  type BackupDockerAdapter,
  SECURE_DIRECTORY_MODE,
  SECURE_FILE_MODE,
  extractTar,
  isRegularNonSymlinkFile,
  isValidDocumentKekHex,
  listTarEntriesVerbose,
  sha256File,
  validateDocumentArchiveEntries,
  writeSecretFile,
} from "./recovery-bundle";

// The transactional restore engine (issue #296 slice 3), ported from
// scripts/restore.sh's checkpoint/journal/rollback state machine
// (create_checkpoint, write_journal, rollback_checkpoint, recover_restore,
// the `cleanup` EXIT trap) and validate_correspondence's database-row-to-
// document-blob referential integrity checks — the single highest-blast-
// radius piece of issue #296 ("the only flow that mutates the live database
// and document volume"), per docs/adr-notes/296-backup-port-plan.md.
//
// This is the direct analogue of src/lib/install-transaction.ts
// (InstallTransaction), but with a durable, crash-recoverable journal on
// top: restore.sh already survives a hard SIGKILL via its own `--recover`
// path (verified by scripts/test-backup-restore.sh's
// test_hard_interruption_recovery), and this module preserves that exactly
// — RestoreRun.dispose() is the `cleanup` EXIT-trap equivalent, and
// recoverRestore() is the `--recover` entry point equivalent. Every
// guarantee number cited below is from docs/installer-guarantees.md, Part
// 2 / restore.sh, and is re-asserted by name in the *.test.ts files
// alongside this module.
//
// Pure filesystem/crypto logic except where RestoreDockerAdapter is
// injected for the operations that genuinely need a live Docker/Postgres
// deployment, mirroring recovery-bundle.ts's BackupDockerAdapter shape.
//
// Slice 4 (issue #296) adds check_capacity (restore.sh #11-12,
// checkRestoreCapacity below) — deliberately deferred by slice 3 — and is
// now wired into the orchestrated forward-restore flow in
// src/lib/backup-restore-cli.ts, which a real `orbit restore` CLI entry
// point drives (src/cli/orbit.ts). See docs/adr-notes/296-backup-port-plan.md.

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

export type RestoreEngineRefusalCode =
  | "journal-path-unsafe"
  | "journal-missing"
  | "journal-invalid"
  | "journal-durability-failed"
  | "checkpoint-missing"
  | "checkpoint-incomplete"
  | "checkpoint-integrity-failed"
  | "checkpoint-key-invalid"
  | "checkpoint-database-invalid"
  | "checkpoint-verification-failed"
  | "stage-database-failed"
  | "app-stop-failed"
  | "cutover-documents-failed"
  | "cutover-database-failed"
  | "cutover-recovery-jobs-failed"
  | "active-correspondence-failed"
  | "health-check-failed"
  | "preflight-correspondence-failed"
  | "backup-newer-than-orbit"
  | "backup-migrations-mismatch"
  | "backup-migrations-unreadable"
  | "query-report-failed"
  | "recovery-restore-failed"
  | "recovery-health-failed"
  | "capacity-measurement-invalid"
  | "capacity-insufficient"
  | "kek-rotation-open"
  | "checkpoint-orphan-mismatch"
  | "correspondence-incomplete"
  | "postgres-client-mismatch"
  | "database-connection-failed"
  | "journal-other-install"
  | "journal-owner-unknown"
  | "install-id-unreadable"
  | "install-id-unwritable";

/**
 * Thrown for every fail-closed refusal this module makes. Never carries
 * secret material (document KEK, passphrases) or attacker-controlled
 * member/path names — mirroring restore.sh's own stable, category-only
 * diagnostic strings (`checkpoint/journal failed`, `recovery/integrity
 * failed`, etc.) and RecoveryBundleRefusal's existing discipline.
 */
export class RestoreEngineRefusal extends Error {
  readonly code: RestoreEngineRefusalCode;

  constructor(message: string, code: RestoreEngineRefusalCode, options?: ErrorOptions) {
    super(message, options);
    this.name = "RestoreEngineRefusal";
    this.code = code;
  }
}

function refuse(code: RestoreEngineRefusalCode, message: string): never {
  throw new RestoreEngineRefusal(message, code);
}

// ---------------------------------------------------------------------------
// Shared filesystem helpers
// ---------------------------------------------------------------------------

function diskErrorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

/** #2134: what an admin can do about a failed write to the backups folder; undefined unless the disk (or its quota) is full. */
function fullBackupsDiskAdvice(error: unknown): string | undefined {
  const code = diskErrorCode(error);
  return code === "ENOSPC" || code === "EDQUOT" ? "The disk holding the backups folder is full; free some space on it before trying again." : undefined;
}

/**
 * Writes one line to standard error; a failure to write it never changes how
 * the run ends. Node reports such a failure as an `error` event after this
 * returns, which would end the process with status 1 if nothing listened.
 */
function sayOnStandardError(line: string): void {
  try {
    process.stderr.once("error", () => undefined);
    process.stderr.write(`${line}\n`);
  } catch {
    // Nowhere left to say it.
  }
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

function isSymlinkPath(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function isRealNonSymlinkDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function rmSafely(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Best-effort, matches restore.sh's own `rm -f -- "$path" >/dev/null 2>&1 || true`.
  }
}

/**
 * Opens `path` with a single O_NOFOLLOW descriptor and reads it whole — no
 * separate stat-then-open/read pair, so there is no window between checking
 * the path is not a symlink and reading its content (CodeQL
 * js/file-system-race), matching recovery-bundle.ts's own
 * readRegularFileNoFollow discipline.
 */
function readFileNoFollow(path: string): Buffer {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Reads a secret key file through one O_NOFOLLOW descriptor, refusing unless
 * that descriptor is a regular file with mode exactly 0600 — the rule
 * `.env-orbit` gets in deployment-readiness.ts (#1351). The mode is checked
 * with fstat on the descriptor that is then read, so no file swap can slip
 * between the check and the read. O_NONBLOCK keeps a FIFO planted at the
 * path from blocking the open; it is then refused as not a regular file.
 * Returns undefined when the file is not a 0600 regular file.
 */
function readOwnerOnlyRegularFileNoFollow(path: string): Buffer | undefined {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) return undefined;
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** Single-descriptor regular-file-size check (open O_NOFOLLOW + fstat), never a separate lstat-then-stat pair. */
function regularFileSizeNoFollow(path: string): number | undefined {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(descriptor);
    return stat.isFile() ? stat.size : undefined;
  } finally {
    closeSync(descriptor);
  }
}

/** `sync -d <path> || sync <path>` — data-sync a file/directory's fd, falling back to a full sync (restore.sh:415-428,442-452). */
export function fsyncPath(path: string, hook?: () => void): void {
  if (hook) hook();
  const descriptor = openSync(path, constants.O_RDONLY);
  try {
    try {
      fdatasyncSync(descriptor);
    } catch {
      fsyncSync(descriptor);
    }
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Publishes a secret file so its path never holds a partial copy: the content
 * is written to a sibling temp file at its final mode, fsynced, renamed over
 * the path, and the directory fsynced (writeRestoreJournal's shape). A kill or
 * power loss mid-write leaves the path as it was and at most the temp, which
 * the next write replaces.
 */
export function writeSecretFileDurably(path: string, content: string | Buffer, mode: number = SECURE_FILE_MODE): void {
  const temporaryPath = `${path}.tmp`;
  rmSync(temporaryPath, { force: true }); // a leftover (or a planted link) never becomes the key
  try {
    // Inside the try: a write that fails after the temp was created (disk full) removes it too.
    writeSecretFile(temporaryPath, content, mode);
    fsyncPath(temporaryPath);
    renameSync(temporaryPath, path);
  } catch (error) {
    rmSafely(temporaryPath);
    throw error;
  }
  fsyncPath(dirname(path));
}

// ---------------------------------------------------------------------------
// Restore journal (restore.sh:467-506 write_journal / :772-796 load_recovery_journal)
// ---------------------------------------------------------------------------

export const RESTORE_JOURNAL_FORMAT_VERSION = "1";

/**
 * #2024: `removing` is the journal's last record (write-ahead): the restore is
 * over and only the removal of its checkpoint, then of the journal, is left.
 */
export type RestoreJournalState = "checkpointed" | "documents-replaced" | "database-restored" | "rollback-failed" | "removing";

const RESTORE_JOURNAL_STATES: readonly RestoreJournalState[] = [
  "checkpointed",
  "documents-replaced",
  "database-restored",
  "rollback-failed",
  "removing",
];

function isRestoreJournalState(value: string): value is RestoreJournalState {
  return (RESTORE_JOURNAL_STATES as readonly string[]).includes(value);
}

/** #2024: how a restore in state `removing` ended: Orbit serves the restored data (`completed`) or the data from before it (`rolled-back`). */
export type RestoreEnding = "completed" | "rolled-back";

const RESTORE_ENDINGS: readonly RestoreEnding[] = ["completed", "rolled-back"];

function isRestoreEnding(value: string | undefined): value is RestoreEnding {
  return (RESTORE_ENDINGS as readonly (string | undefined)[]).includes(value);
}

const RESTORE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface RestorePaths {
  backupDirectory: string;
  restoreRoot: string;
  journalPath: string;
  documentKekFile: string;
  /**
   * #2014: the deployment folder, which holds this install's id file and
   * restore marker. Without it no owner is checked or recorded (the engine's
   * own unit tests); the CLI always passes it.
   */
  deploymentDirectory?: string;
}

/** restore.sh:8-12's path derivation: `$backup_directory/.orbit-restore/restore.journal`. */
export function deriveRestorePaths(backupDirectory: string, documentKekFile: string, deploymentDirectory?: string): RestorePaths {
  const restoreRoot = join(backupDirectory, ".orbit-restore");
  const paths: RestorePaths = { backupDirectory, restoreRoot, journalPath: join(restoreRoot, "restore.journal"), documentKekFile };
  if (deploymentDirectory !== undefined) paths.deploymentDirectory = deploymentDirectory;
  return paths;
}

/**
 * The sibling file an online document-KEK rotation's compose overlay
 * (docker-compose.kek-rotation.yml's `DOCUMENT_KEK_NEXT_FILE`) binds to:
 * `.orbit-secrets/document-kek-next`, next to the live document-kek file
 * itself. A purely filesystem-visible marker — this module never touches
 * Docker or the database — so it is the one signal restore-engine.ts can
 * check for an open rotation without reaching outside its own layer.
 */
function documentKekNextFilePath(documentKekFile: string): string {
  return join(dirname(documentKekFile), "document-kek-next");
}

/**
 * SS1-S3: a restore must never run while a second document-KEK is active in
 * the running app. Overwriting the database/document tree underneath an
 * open rotation would leave the rotation's own audit trail and bookkeeping
 * permanently out of sync with the data it is supposed to be migrating.
 */
export function refuseIfDocumentKekRotationOpen(documentKekFile: string): void {
  const nextKeyPath = documentKekNextFilePath(documentKekFile);
  if (isRegularNonSymlinkFile(nextKeyPath)) {
    refuse(
      "kek-rotation-open",
      `preflight/rotation failed; a document-KEK rotation is open (${nextKeyPath} exists). Finish the rotation (complete the rewrap and remove the compose kek-rotation overlay) or abort it before restoring.`,
    );
  }
}

export interface RestoreCheckpointDigests {
  databaseSha256: string;
  documentsSha256: string;
  documentKekSha256: string;
}

export interface RestoreJournalFields extends RestoreCheckpointDigests {
  restoreId: string;
  state: RestoreJournalState;
  /** #2014: the install that wrote the journal; absent in an older release's journal, or when the writer had no readable id. */
  installId?: string;
  /** #2024: present exactly when `state` is `removing`. */
  ended?: RestoreEnding;
}

/**
 * Fault-injection seam for the durability-write tests: each hook is called
 * immediately before the corresponding real fsync attempt and may throw to
 * simulate that sync failing, without any environment variable or modified
 * Bash — the TS analogue of restore.sh's `ORBIT_RESTORE_TEST_SYNC_FAILURE_STAGE`.
 */
export interface RestoreDurabilityHooks {
  beforeJournalFileSync?: (state: RestoreJournalState) => void;
  beforeJournalDirectorySync?: (state: RestoreJournalState) => void;
  beforeCheckpointArtifactSync?: () => void;
  beforeCheckpointDirectorySync?: () => void;
  /**
   * Called before a verified checkpoint is reapplied onto live state (a
   * rollback, or `--recover`); throwing makes that reapplication fail. The
   * analogue of restore.sh's `ORBIT_RESTORE_TEST_FAILURE_STAGE=checkpoint-restore`
   * / `ORBIT_RESTORE_TEST_CHECKPOINT_FAILURE=true`, which the real-stack drill
   * still drives through `orbit restore` (#1211).
   */
  beforeCheckpointRestore?: () => void;
}

/** #2134: every step of a journal write that fails is this one refusal; it carries the disk's error as `cause`. */
function refuseJournalWrite(cause: unknown): never {
  const sentence = "checkpoint/journal failed; the recovery journal could not be durably published.";
  const advice = fullBackupsDiskAdvice(cause);
  throw new RestoreEngineRefusal(advice === undefined ? sentence : `${sentence} ${advice}`, "journal-durability-failed", { cause });
}

/**
 * write_journal (restore.sh:467-506): writes the journal to a pid-suffixed
 * temp file, fsyncs its data (#15's symlink refusal, #16's digest-format
 * gate, part of #17), backs up any existing journal, renames atomically into
 * place, then fsyncs the containing directory — restoring the previous
 * journal (or removing the just-published one, if none existed) on a late
 * directory-sync failure rather than leaving a torn journal (#17). Never
 * partially publishes: every failure path removes its own temp evidence.
 */
export function writeRestoreJournal(
  paths: Pick<RestorePaths, "journalPath" | "restoreRoot">,
  fields: RestoreJournalFields,
  hooks: RestoreDurabilityHooks = {},
): void {
  if (isSymlinkPath(paths.journalPath)) {
    refuse("journal-path-unsafe", "checkpoint/journal failed; the recovery journal could not be durably published.");
  }
  const digests = [fields.databaseSha256, fields.documentsSha256, fields.documentKekSha256];
  if (!digests.every((value) => SHA256_HEX_PATTERN.test(value))) {
    refuse("checkpoint-integrity-failed", "checkpoint/integrity failed; checkpoint digests were not available for the recovery journal.");
  }
  if (fields.state === "removing" && !isRestoreEnding(fields.ended)) {
    refuse("journal-invalid", "checkpoint/journal failed; the recovery journal could not be durably published.");
  }

  const pid = process.pid;
  const journalTemp = join(paths.restoreRoot, `.restore.journal.${pid}`);
  const content =
    `format_version=${RESTORE_JOURNAL_FORMAT_VERSION}\n` +
    `restore_id=${fields.restoreId}\n` +
    `state=${fields.state}\n` +
    (fields.state === "removing" ? `ended=${fields.ended}\n` : "") +
    (fields.installId !== undefined && INSTALL_ID_PATTERN.test(fields.installId) ? `install_id=${fields.installId}\n` : "") +
    `database_sha256=${fields.databaseSha256}\n` +
    `documents_sha256=${fields.documentsSha256}\n` +
    `document_kek_sha256=${fields.documentKekSha256}\n`;
  try {
    // Inside the try: a write that fails after the temp was created (disk full) removes it too.
    writeSecretFile(journalTemp, content, SECURE_FILE_MODE);
    fsyncPath(journalTemp, () => hooks.beforeJournalFileSync?.(fields.state));
  } catch (error) {
    rmSafely(journalTemp);
    refuseJournalWrite(error);
  }

  let previousJournal: string | undefined;
  if (isRegularNonSymlinkFile(paths.journalPath)) {
    previousJournal = join(paths.restoreRoot, `.restore.journal.previous.${pid}`);
    try {
      copyFileSync(paths.journalPath, previousJournal);
      chmodSync(previousJournal, SECURE_FILE_MODE);
      applyHostOwnership(previousJournal);
    } catch (error) {
      rmSafely(journalTemp);
      rmSafely(previousJournal);
      refuseJournalWrite(error);
    }
  }

  try {
    renameSync(journalTemp, paths.journalPath);
  } catch (error) {
    rmSafely(journalTemp);
    if (previousJournal) rmSafely(previousJournal);
    refuseJournalWrite(error);
  }

  try {
    fsyncPath(paths.restoreRoot, () => hooks.beforeJournalDirectorySync?.(fields.state));
  } catch (error) {
    if (previousJournal) {
      try {
        renameSync(previousJournal, paths.journalPath);
      } catch {
        try {
          copyFileSync(previousJournal, paths.journalPath);
          applyHostOwnership(paths.journalPath);
        } catch {
          // Best-effort restoration, matches restore.sh:497-498's own `|| true` fallback chain.
        }
      }
    } else {
      rmSafely(paths.journalPath);
    }
    if (previousJournal) rmSafely(previousJournal);
    refuseJournalWrite(error);
  }

  if (previousJournal) rmSafely(previousJournal);
}

function readJournalField(content: string, key: string): string | undefined {
  const prefix = `${key}=`;
  for (const line of content.split("\n")) {
    if (line.startsWith(prefix)) return line.slice(prefix.length);
  }
  return undefined;
}

/**
 * The journal's own fields, the first half of load_recovery_journal
 * (restore.sh:772-796): requires the journal to be a regular, non-symlink,
 * mode-600 file (single O_NOFOLLOW descriptor — no stat-then-open race,
 * unlike Bash's own separate `[[ -f ]]`+`stat` pair); `restore_id`/`state`
 * are strictly format/enum validated (#32); an `install_id` line (#2014) must
 * be 32 lowercase hex and appear at most once; and the three checkpoint
 * digests must already be valid 64-hex values (#33). Nothing in the
 * checkpoint area is read, so the owner can be decided first.
 */
export function readRestoreJournalFields(journalPath: string): RestoreJournalFields {
  let descriptor: number;
  try {
    descriptor = openSync(journalPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    refuse("journal-missing", "recovery/journal failed; no unfinished restore evidence was found.");
  }
  let content: string;
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || (stat.mode & 0o777) !== SECURE_FILE_MODE) {
      refuse("journal-invalid", "recovery/journal failed; the restore journal permissions are unsafe.");
    }
    content = readFileSync(descriptor, "utf8");
  } finally {
    closeSync(descriptor);
  }

  const restoreId = readJournalField(content, "restore_id") ?? "";
  const state = readJournalField(content, "state") ?? "";
  const installIdLines = content.split("\n").filter((line) => line.startsWith("install_id="));
  const installId = installIdLines[0]?.slice("install_id=".length);
  // #2024: `removing` needs exactly one valid `ended` line; any other state ignores the line.
  const endedLines = content.split("\n").filter((line) => line.startsWith("ended="));
  const ended = endedLines[0]?.slice("ended=".length);
  if (
    !RESTORE_ID_PATTERN.test(restoreId) ||
    !isRestoreJournalState(state) ||
    installIdLines.length > 1 ||
    (installId !== undefined && !INSTALL_ID_PATTERN.test(installId)) ||
    (state === "removing" && (endedLines.length !== 1 || !isRestoreEnding(ended)))
  ) {
    refuse("journal-invalid", "recovery/journal failed; the restore journal is invalid and must be reviewed by an operator.");
  }

  const databaseSha256 = readJournalField(content, "database_sha256") ?? "";
  const documentsSha256 = readJournalField(content, "documents_sha256") ?? "";
  const documentKekSha256 = readJournalField(content, "document_kek_sha256") ?? "";
  if (![databaseSha256, documentsSha256, documentKekSha256].every((value) => SHA256_HEX_PATTERN.test(value))) {
    refuse(
      "checkpoint-integrity-failed",
      "recovery/integrity failed; the checkpoint journal digests are invalid; keep Orbit stopped and preserve the recovery evidence.",
    );
  }

  const fields: RestoreJournalFields = { restoreId, state, databaseSha256, documentsSha256, documentKekSha256 };
  if (installId !== undefined) fields.installId = installId;
  if (state === "removing" && isRestoreEnding(ended)) fields.ended = ended;
  return fields;
}

/** The second half of load_recovery_journal (#33): the referenced checkpoint directory and all three of its artifacts exist as regular, non-symlink files. */
export function requireRestoreCheckpoint(fields: RestoreJournalFields, restoreRoot: string): string {
  const checkpointDirectory = join(restoreRoot, `checkpoint-${fields.restoreId}`);
  if (!isRealNonSymlinkDirectory(checkpointDirectory)) {
    refuse("checkpoint-missing", "recovery/checkpoint failed; the durable rollback checkpoint is missing.");
  }
  for (const member of ["database.dump", "documents.tar", "document-kek"]) {
    if (!isRegularNonSymlinkFile(join(checkpointDirectory, member))) {
      refuse("checkpoint-incomplete", "recovery/checkpoint failed; the durable rollback checkpoint is incomplete.");
    }
  }
  return checkpointDirectory;
}

/**
 * load_recovery_journal (restore.sh:772-796): readRestoreJournalFields, then
 * requireRestoreCheckpoint — every check runs before any of the journal's
 * claims are trusted.
 */
export function loadRestoreJournal(
  journalPath: string,
  restoreRoot: string,
): { fields: RestoreJournalFields; checkpointDirectory: string } {
  const fields = readRestoreJournalFields(journalPath);
  return { fields, checkpointDirectory: requireRestoreCheckpoint(fields, restoreRoot) };
}

// ---------------------------------------------------------------------------
// Whose restore is it (#2014, decision note sections 2 and 3). The journal is
// a lease that records its owner: each install has a name in
// `<deployment>/.orbit-install-id`, every journal the engine writes carries
// it, and every reader compares it before acting. A lease with no recorded
// owner (an older release's) is refused until a person claims it.
// ---------------------------------------------------------------------------

export const INSTALL_ID_FILE_NAME = ".orbit-install-id";
const INSTALL_ID_PATTERN = /^[0-9a-f]{32}$/;
/** restore.sh's write-ahead marker naming the journal (#1823), in the deployment folder. */
const RESTORE_MARKER_FILE_NAME = ".orbit-restore-pending";

export type InstallIdReading = { kind: "absent" } | { kind: "named"; id: string } | { kind: "unreadable" };

const OWNER_UNREADABLE_LINE =
  "preflight/owner failed; .orbit-install-id in this folder is not a readable install id, so Orbit cannot tell whether the unfinished restore is this install's. Nothing was changed. Check that file; do not delete it while a restore is unfinished.";
const OWNER_UNKNOWN_LINE =
  "preflight/owner failed; the unfinished restore in this backup folder was started by an older version of Orbit and does not say which install it belongs to, so nothing was changed. If this is the only install that uses this backup folder, run ORBIT_RESTORE_CLAIM=yes bash scripts/restore.sh --recover to roll that restore back, or ORBIT_RESTORE_CLAIM=yes bash scripts/restore.sh --finish if Orbit is running the restored data. If another install uses the folder too, run the command from the install that started the restore.";
const OWNER_UNWRITABLE_LINE = "preflight/owner failed; could not write .orbit-install-id in this folder, so the restore was not started and nothing was changed.";
/**
 * The link call's codes for a file system that cannot make hard links, which a
 * restore needs here and for its marker (#2022, #2025). EPERM is not one: a
 * folder's own settings or a security rule answer with it too, so its line
 * says what was seen (#1990).
 */
const NO_HARD_LINK_CODES = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);
const ownerNoHardLinksLine = (code: string) =>
  `preflight/owner failed; could not make .orbit-install-id in this folder, because this folder's file system cannot make hard links (${code}), which a restore needs. The restore was not started and nothing was changed.`;
const OWNER_HARD_LINK_REFUSED_LINE =
  "preflight/owner failed; could not make .orbit-install-id in this folder: the system refused to make a hard link here (EPERM), which a restore needs. A disk that cannot make hard links answers this way, and so can a folder's own settings or a security rule. The restore was not started and nothing was changed.";

function refuseOtherInstallsJournal(theirs: string, ours: InstallIdReading): never {
  const named = ours.kind === "named" ? ours.id : "not named yet";
  refuse(
    "journal-other-install",
    `preflight/owner failed; the unfinished restore in this backup folder belongs to another Orbit install (${theirs}; this one is ${named}), so nothing was changed. Finish it from that install's folder. Each install needs its own backup folder: set ORBIT_BACKUP_DIR to one that only this install uses.`,
  );
}

/** The id file and the marker are one short line; anything longer is never read whole (#2014 review). */
const SMALL_FILE_MAX_BYTES = 4096;

/**
 * Reads a regular, non-link file of at most 4096 bytes through one
 * O_NOFOLLOW|O_NONBLOCK descriptor, reading no more than 4097 bytes;
 * undefined for anything longer, anything else, or any error.
 */
function readRegularFileText(path: string): string | undefined {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    if (!fstatSync(descriptor).isFile()) return undefined;
    const buffer = Buffer.alloc(SMALL_FILE_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(descriptor, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    return length > SMALL_FILE_MAX_BYTES ? undefined : buffer.toString("utf8", 0, length);
  } catch {
    return undefined;
  } finally {
    closeSync(descriptor);
  }
}

/** This install's id: absent only when nothing at all is at the path; anything there that is not exactly 32 lowercase hex and a newline in a regular file is unreadable. */
export function readInstallId(deploymentDirectory: string): InstallIdReading {
  const path = join(deploymentDirectory, INSTALL_ID_FILE_NAME);
  try {
    lstatSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unreadable" };
  }
  const match = /^([0-9a-f]{32})\n$/.exec(readRegularFileText(path) ?? "");
  return match ? { kind: "named", id: match[1] } : { kind: "unreadable" };
}

/**
 * The id a fresh restore records: the existing one, or a new one published
 * whole by temp file and link, never over an existing file, and never
 * rewritten (#2014 L3, L4). Called only by a restore about to write its first
 * journal, before anything is changed.
 */
export function ensureInstallId(deploymentDirectory: string): string {
  const existing = readInstallId(deploymentDirectory);
  if (existing.kind === "named") return existing.id;
  if (existing.kind === "unreadable") refuse("install-id-unreadable", OWNER_UNREADABLE_LINE);
  const path = join(deploymentDirectory, INSTALL_ID_FILE_NAME);
  const temporaryPath = join(deploymentDirectory, `${INSTALL_ID_FILE_NAME}.${process.pid}.${randomBytes(4).toString("hex")}`);
  // Only the link call's own failure can mean "no hard links here" (#2022).
  let refusalLine = OWNER_UNWRITABLE_LINE;
  try {
    writeFileSync(temporaryPath, `${randomBytes(16).toString("hex")}\n`, { flag: "wx", mode: 0o644 });
    applyHostOwnership(temporaryPath);
    fsyncPath(temporaryPath);
    try {
      linkSync(temporaryPath, path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Another run published one first: that one stands, read below.
      if (code !== "EEXIST") {
        if (code === "EPERM") refusalLine = OWNER_HARD_LINK_REFUSED_LINE;
        else if (code !== undefined && NO_HARD_LINK_CODES.has(code)) refusalLine = ownerNoHardLinksLine(code);
        throw error;
      }
    }
  } catch {
    rmSafely(temporaryPath);
    refuse("install-id-unwritable", refusalLine);
  }
  rmSafely(temporaryPath);
  try {
    fsyncPath(deploymentDirectory);
  } catch {
    // The file is published; a directory sync that fails cannot unpublish it.
  }
  const published = readInstallId(deploymentDirectory);
  if (published.kind === "named") return published.id;
  if (published.kind === "unreadable") refuse("install-id-unreadable", OWNER_UNREADABLE_LINE);
  refuse("install-id-unwritable", OWNER_UNWRITABLE_LINE);
}

/** Rule 3's marker: a regular, non-link `.orbit-restore-pending` here whose first line is the journal's path, as the engine or the host sees it. */
function markerNamesJournal(deploymentDirectory: string, journalPath: string): boolean {
  const content = readRegularFileText(join(deploymentDirectory, RESTORE_MARKER_FILE_NAME));
  if (content === undefined) return false;
  const named = content.split("\n")[0];
  return named === journalPath || named === displayHostPaths(journalPath);
}

export type RestoreJournalOwner = "mine" | "other" | "unknown" | "undecidable";

/** Decision note section 3, the one rule every reader uses. */
export function restoreJournalOwner(deploymentDirectory: string, journalPath: string, journalInstallId: string | undefined): { owner: RestoreJournalOwner; ours: InstallIdReading } {
  const ours = readInstallId(deploymentDirectory);
  if (journalInstallId !== undefined) {
    if (ours.kind === "unreadable") return { owner: "undecidable", ours };
    return { owner: ours.kind === "named" && ours.id === journalInstallId ? "mine" : "other", ours };
  }
  return { owner: markerNamesJournal(deploymentDirectory, journalPath) ? "mine" : "unknown", ours };
}

/**
 * `--recover` and `--finish`: refuses unless the journal is this install's
 * (L1, L3), or names no install and is neither this folder's by its marker
 * nor claimed with ORBIT_RESTORE_CLAIM exactly `yes` (L2). Returns the id
 * every rewrite of the journal carries, when this install has one.
 */
export function refuseUnlessThisInstallsJournal(paths: RestorePaths, fields: RestoreJournalFields, restoreClaim: string | undefined): string | undefined {
  if (paths.deploymentDirectory === undefined) return undefined;
  const { owner, ours } = restoreJournalOwner(paths.deploymentDirectory, paths.journalPath, fields.installId);
  if (owner === "other" && fields.installId !== undefined) refuseOtherInstallsJournal(fields.installId, ours);
  if (owner === "undecidable") refuse("install-id-unreadable", OWNER_UNREADABLE_LINE);
  if (owner === "unknown" && restoreClaim !== "yes") refuse("journal-owner-unknown", OWNER_UNKNOWN_LINE);
  return ours.kind === "named" ? ours.id : undefined;
}

/**
 * Backup, export and a fresh restore refuse while any journal is present;
 * this says L1 in place of their own line when the journal is shown to be
 * another install's (rule 2). Anything less certain is left to their line.
 */
export function refuseIfAnotherInstallsJournal(paths: RestorePaths): void {
  if (paths.deploymentDirectory === undefined) return;
  let fields: RestoreJournalFields;
  try {
    fields = readRestoreJournalFields(paths.journalPath);
  } catch {
    return;
  }
  if (fields.installId === undefined) return;
  const { owner, ours } = restoreJournalOwner(paths.deploymentDirectory, paths.journalPath, fields.installId);
  if (owner === "other") refuseOtherInstallsJournal(fields.installId, ours);
}

/**
 * `orbit restore --owner-check [--recover|--finish]`: the question
 * restore.sh asks before it writes its marker or stops Orbit. Changes
 * nothing, except that for a fresh restore with no journal it makes the id
 * file the restore will record (L4 when it cannot). A fresh restore never
 * takes the claim, and with a journal it cannot read, or one that is this
 * install's, it says nothing here: the restore's own journal refusal follows.
 */
export function answerRestoreOwnerCheck(paths: RestorePaths, mode: "restore" | "recover" | "finish", restoreClaim: string | undefined): void {
  if (paths.deploymentDirectory === undefined) return;
  const journalPresent = existsAsAnything(paths.journalPath);
  if (mode === "restore") {
    if (!journalPresent) {
      ensureInstallId(paths.deploymentDirectory);
      return;
    }
    let fields: RestoreJournalFields;
    try {
      fields = readRestoreJournalFields(paths.journalPath);
    } catch {
      return;
    }
    refuseUnlessThisInstallsJournal(paths, fields, undefined);
    return;
  }
  if (!journalPresent) return;
  let fields: RestoreJournalFields;
  try {
    fields = readRestoreJournalFields(paths.journalPath);
  } catch (error) {
    // A link (or a journal gone since): the run itself answers as today.
    if (error instanceof RestoreEngineRefusal && error.code === "journal-missing") return;
    throw error;
  }
  refuseUnlessThisInstallsJournal(paths, fields, restoreClaim);
}

function existsAsAnything(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Checkpoint digests (restore.sh:399-413,454-465)
// ---------------------------------------------------------------------------

export function computeCheckpointDigests(checkpointDirectory: string): RestoreCheckpointDigests {
  return {
    databaseSha256: sha256File(join(checkpointDirectory, "database.dump")),
    documentsSha256: sha256File(join(checkpointDirectory, "documents.tar")),
    documentKekSha256: sha256File(join(checkpointDirectory, "document-kek")),
  };
}

/** validate_checkpoint_integrity (restore.sh:454-465): recomputes and compares all three digests. */
export function validateCheckpointIntegrity(checkpointDirectory: string, digests: RestoreCheckpointDigests): boolean {
  try {
    const current = computeCheckpointDigests(checkpointDirectory);
    return (
      current.databaseSha256 === digests.databaseSha256 &&
      current.documentsSha256 === digests.documentsSha256 &&
      current.documentKekSha256 === digests.documentKekSha256
    );
  } catch {
    return false;
  }
}

/** sync_checkpoint_artifacts (restore.sh:415-428): durably syncs the three artifacts, then the checkpoint directory itself. */
export function syncCheckpointArtifacts(checkpointDirectory: string, hooks: RestoreDurabilityHooks = {}): void {
  try {
    for (const member of ["database.dump", "documents.tar", "document-kek"]) {
      fsyncPath(join(checkpointDirectory, member), hooks.beforeCheckpointArtifactSync);
    }
    fsyncPath(checkpointDirectory, hooks.beforeCheckpointDirectorySync);
  } catch {
    refuse("checkpoint-integrity-failed", "checkpoint/integrity failed; checkpoint artifacts could not be durably synchronized.");
  }
}

/**
 * #1536 A-R1: the durable intent marker a key-less recovery import (#1420)
 * writes beside the live key file before it writes the recovered key there.
 * Its existence says "the key at the live path was put there by an
 * interrupted key-less import; the deployment had none". The checkpoint
 * clears it once the journal durably records "no previous key"
 * (RestoreRunOptions.noKeyImportMarkerFile); a rerun that finds it removes
 * that key instead of treating it as the deployment's previous one.
 */
export function noKeyImportMarkerPath(documentKekFile: string): string {
  return `${documentKekFile}.import-no-key`;
}

/**
 * Removes the key-less import marker and syncs its directory, so the removal is
 * as durable as its creation. Returns false when the marker is still there;
 * createCheckpoint refuses on that, every other caller is clearing a spent
 * marker and carries on.
 */
export function clearNoKeyImportMarker(markerFile: string): boolean {
  try {
    rmSync(markerFile, { force: true });
  } catch {
    return false;
  }
  try {
    fsyncPath(dirname(markerFile));
  } catch {
    // The marker is already gone from the namespace; only its durability is in doubt.
  }
  return true;
}

/**
 * What a checkpoint's `document-kek` holds when the deployment had no live
 * key file before the run (#1420: a recovery import into an install that lost
 * it). Deliberately not a valid key, so it can never be installed as one;
 * putting the checkpoint back removes the live key instead.
 */
export const CHECKPOINT_NO_DOCUMENT_KEK = "no-live-document-kek";

/** The checkpoint's key: a valid document key, CHECKPOINT_NO_DOCUMENT_KEK, or undefined for anything else. */
function readCheckpointKey(checkpointDirectory: string): string | undefined {
  const keyPath = join(checkpointDirectory, "document-kek");
  if (!isRegularNonSymlinkFile(keyPath)) return undefined;
  try {
    const content = readFileNoFollow(keyPath)
      .toString("utf8")
      .replace(/[\r\n]+$/, "");
    return content === CHECKPOINT_NO_DOCUMENT_KEK || isValidDocumentKekHex(content) ? content : undefined;
  } catch {
    return undefined;
  }
}

function isValidCheckpointKeyFile(checkpointDirectory: string): boolean {
  return readCheckpointKey(checkpointDirectory) !== undefined;
}

// ---------------------------------------------------------------------------
// validate_correspondence / validate_correspondence_reports (restore.sh:
// 205-332, 658-736) — database-row-to-document-blob referential integrity.
// The two Bash functions are near-duplicates of the same logic run against a
// private stage database vs. the live database (restore.sh's own internal
// duplication); consolidated here into one canonical function, the same
// simplification #296 slice 1 already made for backup.sh/restore.sh's
// duplicated bundle validators (see Flags, docs/adr-notes/296-backup-port-plan.md).
// ---------------------------------------------------------------------------

/** The exact `psql --tuples-only --no-align --field-separator="|"` queries restore.sh runs (:219-236,623-652), byte-for-byte. */
export const CORRESPONDENCE_QUERIES = {
  crypto:
    "SELECT c.document_id::text, c.storage_key, c.ciphertext_size::text, COALESCE(d.lifecycle::text, '<missing-document>') FROM document_crypto c LEFT JOIN documents d ON d.id = c.document_id ORDER BY c.storage_key;",
  visible:
    "SELECT d.id::text, d.lifecycle::text, COALESCE(c.storage_key, ''), COALESCE(c.ciphertext_size::text, '') FROM documents d LEFT JOIN document_crypto c ON c.document_id = d.id WHERE d.lifecycle IN ('available', 'pending_deletion') ORDER BY d.id;",
  attachments:
    "SELECT a.id::text, a.storage_key, a.ciphertext_size::text, a.key_id FROM imap_ingestion_attachments a WHERE a.status = 'stored' OR (a.status = 'assigned' AND a.purge_pending = true) ORDER BY a.storage_key;",
  staging: "SELECT s.storage_key, s.status FROM imap_ingestion_staging_objects s WHERE s.status IN ('pending', 'purge_pending') ORDER BY s.storage_key;",
  documentStaging:
    "SELECT s.document_id::text, s.storage_key, s.status, s.ciphertext_size::text FROM document_staging_objects s WHERE s.status IN ('pending', 'purge_pending') ORDER BY s.storage_key;",
  transientCount:
    "SELECT count(*)::text FROM documents d WHERE d.lifecycle IN ('receiving', 'validating', 'quarantined', 'encrypting') OR (d.lifecycle = 'scanning' AND NOT EXISTS (SELECT 1 FROM document_staging_objects s WHERE s.document_id = d.id));",
} as const;

/** reset_scan_recovery_leases's literal SQL (restore.sh:587), unmodified: the statement psql runs, without the `sh -c` wrapper bash needed to reach orbit-db. */
export const SCAN_RECOVERY_LEASES_STATEMENT =
  "BEGIN; UPDATE document_jobs AS job SET status = 'failed', completed_at = NULL, locked_at = NULL, lease_expires_at = NULL, lease_token = NULL, last_error = COALESCE(job.last_error, 'scanner_failed'), updated_at = now() FROM documents document WHERE job.document_id = document.id AND job.kind = 'scan' AND job.status IN ('pending', 'retry', 'processing') AND job.attempts >= 5 AND document.lifecycle = 'scanning' AND EXISTS (SELECT 1 FROM document_staging_objects stage WHERE stage.document_id = document.id AND stage.status = 'pending'); UPDATE document_jobs AS job SET status = 'pending', next_attempt_at = now(), locked_at = NULL, lease_expires_at = NULL, lease_token = NULL, completed_at = NULL, updated_at = now() FROM documents document WHERE job.document_id = document.id AND job.kind = 'scan' AND job.status IN ('pending', 'retry', 'processing') AND job.attempts < 5 AND document.lifecycle = 'scanning' AND EXISTS (SELECT 1 FROM document_staging_objects stage WHERE stage.document_id = document.id AND stage.status = 'pending'); COMMIT;";

export interface CorrespondenceReports {
  crypto: string;
  visible: string;
  attachments: string;
  staging: string;
  documentStaging: string;
  transientCount: string;
}

const STORAGE_KEY_PATTERN = /^[a-f0-9]{64}$/;
const POSITIVE_INT_PATTERN = /^[1-9][0-9]*$/;
const DOCUMENT_ID36_PATTERN = /^[0-9a-f-]{36}$/;
const PENDING_STATUS_PATTERN = /^(pending|purge_pending)$/;
const OBJECT_RELATIVE_PATTERN = /^([a-f0-9]{2})\/([a-f0-9]{2})\/([a-f0-9]{64})\.bin$/;
const STAGING_RELATIVE_PATTERN = /^([a-f0-9]{64})\.bin$/;

function splitReportLines(report: string): string[] {
  return report.split("\n").filter((line) => line.length > 0);
}

function objectPath(documentsRoot: string, storageKey: string): string {
  return join(documentsRoot, "objects", storageKey.slice(0, 2), storageKey.slice(2, 4), `${storageKey}.bin`);
}

function walkFiles(documentsRoot: string, subdirectory: string): Array<{ relativePath: string; size: number }> {
  const results: Array<{ relativePath: string; size: number }> = [];
  function recurse(directory: string, prefix: string): void {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        recurse(absolute, relative);
        continue;
      }
      const size = regularFileSizeNoFollow(absolute);
      if (size !== undefined) results.push({ relativePath: relative, size });
    }
  }
  recurse(join(documentsRoot, subdirectory), "");
  return results;
}

/**
 * validate_correspondence / validate_correspondence_reports (restore.sh:
 * 205-332,658-736): cross-checks every document/attachment/staging-object
 * database row against the actual on-disk blob (existence, non-symlink,
 * exact byte size, no duplicate storage-key reuse): every referenced object
 * is present and intact (guarantee #9). In-flight ("transient") document
 * rows and on-disk objects no row references are accepted: a backup of a
 * running system can hold both after an interrupted upload, the running
 * app accepts them too, and the maintenance worker sweeps them after the
 * restore. Returns false (never throws) on any mismatch, mirroring the Bash
 * function's own `return 1` — the caller supplies the fail-closed message
 * appropriate to its context (preflight/checkpoint/active all report
 * differently for the same underlying check).
 */
export function checkCorrespondence(reports: CorrespondenceReports, documentsRoot: string): boolean {
  const referencedObjects = new Set<string>();
  const storedCounts = new Map<string, number>();

  for (const line of splitReportLines(reports.crypto)) {
    const [documentId, storageKey, ciphertextSize, lifecycle] = line.split("|");
    if (!documentId) continue;
    if (!STORAGE_KEY_PATTERN.test(storageKey) || !POSITIVE_INT_PATTERN.test(ciphertextSize) || lifecycle === "<missing-document>") {
      return false;
    }
    if (referencedObjects.has(storageKey)) return false;
    const size = regularFileSizeNoFollow(objectPath(documentsRoot, storageKey));
    if (size === undefined || String(size) !== ciphertextSize) return false;
    referencedObjects.add(storageKey);
  }

  for (const line of splitReportLines(reports.attachments)) {
    const [attachmentId, storageKey, ciphertextSize, keyId] = line.split("|");
    if (!attachmentId) continue;
    if (!STORAGE_KEY_PATTERN.test(storageKey) || !POSITIVE_INT_PATTERN.test(ciphertextSize) || !keyId) return false;
    if (referencedObjects.has(storageKey)) return false;
    const size = regularFileSizeNoFollow(objectPath(documentsRoot, storageKey));
    if (size === undefined || String(size) !== ciphertextSize) return false;
    referencedObjects.add(storageKey);
  }

  // Pending ledger rows are the bounded recovery reference for a ciphertext
  // written before its attachment row committed (restore.sh:272-275
  // comment). A missing object is safe (the write may have failed); an
  // existing one is held to the referenced-object checks (stored once only).
  for (const line of splitReportLines(reports.staging)) {
    const [storageKey, lifecycle] = line.split("|");
    if (!storageKey) continue;
    if (!STORAGE_KEY_PATTERN.test(storageKey) || !PENDING_STATUS_PATTERN.test(lifecycle)) return false;
    if (regularFileSizeNoFollow(objectPath(documentsRoot, storageKey)) !== undefined) {
      referencedObjects.add(storageKey);
    }
  }

  for (const line of splitReportLines(reports.documentStaging)) {
    const [documentId, storageKey, lifecycle, ciphertextSize] = line.split("|");
    if (!documentId) continue;
    if (
      !DOCUMENT_ID36_PATTERN.test(documentId) ||
      !STORAGE_KEY_PATTERN.test(storageKey) ||
      !POSITIVE_INT_PATTERN.test(ciphertextSize) ||
      !PENDING_STATUS_PATTERN.test(lifecycle)
    ) {
      return false;
    }
    if (referencedObjects.has(storageKey)) return false;
    const size = regularFileSizeNoFollow(join(documentsRoot, "staging", `${storageKey}.bin`));
    if (size === undefined || String(size) !== ciphertextSize) return false;
    referencedObjects.add(storageKey);
  }

  for (const line of splitReportLines(reports.visible)) {
    const [documentId, , storageKey, ciphertextSize] = line.split("|");
    if (!documentId) continue;
    if (!STORAGE_KEY_PATTERN.test(storageKey) || !POSITIVE_INT_PATTERN.test(ciphertextSize)) return false;
  }

  for (const entry of walkFiles(documentsRoot, "objects")) {
    // A kill between the temp write and the rename leaves a .tmp; it was never a stored object.
    if (entry.relativePath.endsWith(".tmp")) continue;
    const match = OBJECT_RELATIVE_PATTERN.exec(entry.relativePath);
    if (!match) return false;
    const [, dirA, dirB, objectKey] = match;
    if (`${dirA}${dirB}` !== objectKey.slice(0, 4)) return false;
    // An unreferenced object is residue of an interrupted upload, not damage.
    const count = (storedCounts.get(objectKey) ?? 0) + 1;
    storedCounts.set(objectKey, count);
    if (count !== 1) return false;
  }
  for (const entry of walkFiles(documentsRoot, "staging")) {
    if (entry.relativePath.endsWith(".tmp")) continue;
    const match = STAGING_RELATIVE_PATTERN.exec(entry.relativePath);
    if (!match) return false;
    const objectKey = match[1];
    const count = (storedCounts.get(objectKey) ?? 0) + 1;
    storedCounts.set(objectKey, count);
    if (count !== 1) return false;
  }

  for (const storageKey of referencedObjects) {
    if ((storedCounts.get(storageKey) ?? 0) !== 1) return false;
  }

  return true;
}

// ---------------------------------------------------------------------------
// RestoreDockerAdapter — the thin, injectable edge over the Docker/Postgres
// operations restore.sh needs beyond what BackupDockerAdapter already
// covers (pg_dump/pg_restore --list/document-tar collection are reused
// as-is: restore.sh's checkpoint capture uses the identical command shapes
// backup.sh's create_bundle does).
// ---------------------------------------------------------------------------

export interface RestoreDockerAdapter extends Pick<BackupDockerAdapter, "dumpDatabase" | "pgRestoreListOk" | "collectDocumentsArchive"> {
  /** restore.sh:525,752,766,822 — `compose stop orbit-app`. Returns success; callers decide checked vs. best-effort. */
  stopApp(): boolean;
  /** restore.sh:747,769,825 — `compose start orbit-app`. */
  startApp(): boolean;
  /** restore.sh:161-167 — `CREATE DATABASE "<name>"`; throws on failure. */
  createStageDatabase(name: string): void;
  /** restore.sh:170-176 — `DROP DATABASE IF EXISTS "<name>"`; best-effort, never throws (`|| true`). */
  dropStageDatabase(name: string): void;
  /** Every database named like one of the private stage databases above, whichever run created it. */
  listStageDatabases(): string[];
  /** restore.sh:178-185 — `pg_restore --single-transaction --exit-on-error` into a private stage database. */
  restoreDumpToDatabase(databaseName: string, dumpPath: string): boolean;
  /** restore.sh:578-583 — `pg_restore --single-transaction --clean --if-exists --exit-on-error` into the live database. */
  restoreActiveDatabase(dumpPath: string): boolean;
  /** restore.sh:568-576 — removes the live document tree and extracts the given archive in one container invocation. */
  replaceDocumentsFromArchive(archivePath: string): boolean;
  /** restore.sh:585-589 — requeues or fails stuck scan jobs after a restore. */
  resetScanRecoveryLeases(): boolean;
  /** restore.sh:187-194 — a `psql --tuples-only --no-align --field-separator="|"` report against a named (private stage) database; throws on failure. */
  queryReport(databaseName: string, query: string): string;
  /** #1965: a named (private stage) database's applied migration journal hashes, in order; null, or a throw, when the journal cannot be read. */
  queryAppliedMigrations(databaseName: string): string[] | null;
  /** #1965: restores only the dump's migration journal (the drizzle schema) into a private stage database; false when it cannot. */
  restoreMigrationJournalToDatabase(databaseName: string, dumpPath: string): boolean;
  /** restore.sh:196-203 — the same report shape against the live database; throws on failure. */
  queryActiveReport(query: string): string;
  /** restore.sh:738-750 — polls the app's health endpoint for up to 45s. */
  waitForHealth(): boolean;
  /** restore.sh:368-373 (check_capacity, #11-12) — `pg_database_size(current_database())`; throws on failure or non-numeric output. */
  measureLiveDatabaseSizeBytes(): number;
  /** restore.sh:375-379 (check_capacity, #11-12) — `du -sk /var/lib/orbit/documents` inside a one-off app container; throws on failure or non-numeric output. `onEntries` hears the running entry count (the update's measuring step, #1986). */
  measureLiveDocumentTreeKib(onEntries?: (entries: number) => void): number;
  /** restore.sh:390-394 (check_capacity, #11-12) — `df -Pk /var/lib/orbit/documents`'s Avail column inside a one-off app container; throws on failure or non-numeric output. */
  measureDocumentVolumeAvailableKib(): number;
}

/** The name each report goes by in an operator message, as restore.sh's query_report call sites named them (#678). */
const CORRESPONDENCE_CHECK_NAMES: Record<keyof CorrespondenceReports, string> = {
  crypto: "crypto",
  visible: "visible",
  attachments: "attachments",
  staging: "staging",
  documentStaging: "document-stage",
  transientCount: "transient",
};

/** Where in a restore a correspondence check runs; the prefix of its refusal. */
export type CorrespondenceStage = "preflight" | "checkpoint" | "recovery" | "cutover";

/**
 * fail_correspondence's status 2 (restore.sh, #678): a report that could not
 * be run to completion says nothing about the operator's bundle, so it is
 * refused as an incomplete check naming itself, never as a correspondence
 * violation ("use a complete backup and retry").
 */
function refuseIncompleteCorrespondence(stage: CorrespondenceStage, report: keyof CorrespondenceReports): never {
  refuse(
    "correspondence-incomplete",
    `${stage}/correspondence-incomplete failed; the ${CORRESPONDENCE_CHECK_NAMES[report]} check did not run to completion, so correspondence could not be verified. This is not a verdict on the backup; retry, and capture the restore output if it recurs.`,
  );
}

function isIncompleteCorrespondence(error: unknown): boolean {
  return error instanceof RestoreEngineRefusal && error.code === "correspondence-incomplete";
}

function fetchReports(stage: CorrespondenceStage, query: (sql: string) => string): CorrespondenceReports {
  const reports = {} as CorrespondenceReports;
  for (const report of Object.keys(CORRESPONDENCE_QUERIES) as (keyof CorrespondenceReports)[]) {
    try {
      reports[report] = query(CORRESPONDENCE_QUERIES[report]);
    } catch {
      refuseIncompleteCorrespondence(stage, report);
    }
  }
  return reports;
}

function fetchCorrespondenceReports(adapter: Pick<RestoreDockerAdapter, "queryReport">, databaseName: string, stage: CorrespondenceStage): CorrespondenceReports {
  return fetchReports(stage, (query) => adapter.queryReport(databaseName, query));
}

function fetchActiveCorrespondenceReports(adapter: Pick<RestoreDockerAdapter, "queryActiveReport">, stage: CorrespondenceStage): CorrespondenceReports {
  return fetchReports(stage, (query) => adapter.queryActiveReport(query));
}

function installCheckpointKey(checkpointDirectory: string, documentKekFile: string): boolean {
  const content = readCheckpointKey(checkpointDirectory);
  if (content === undefined) return false;
  try {
    // #1420: the deployment had no key before the run, so putting it back removes the one written since.
    if (content === CHECKPOINT_NO_DOCUMENT_KEK) rmSync(documentKekFile, { force: true });
    else writeSecretFile(documentKekFile, `${content}\n`, SECURE_FILE_MODE);
    return true;
  } catch {
    return false;
  }
}

/** Throws on a capture failure or an incomplete report; returns the correspondence verdict otherwise. */
function checkActiveCorrespondence(adapter: RestoreDockerAdapter, workDir: string, stage: CorrespondenceStage): boolean {
  const archivePath = join(workDir, "active-documents.tar");
  adapter.collectDocumentsArchive(archivePath);
  validateDocumentArchiveEntries(listTarEntriesVerbose(archivePath));
  const extractedDir = join(workDir, "active-documents");
  rmSync(extractedDir, { recursive: true, force: true });
  mkdirSync(extractedDir, { recursive: true });
  extractTar(archivePath, extractedDir);
  const reports = fetchActiveCorrespondenceReports(adapter, stage);
  return checkCorrespondence(reports, extractedDir);
}

function captureAndCheckActiveCorrespondence(adapter: RestoreDockerAdapter, workDir: string): boolean {
  try {
    return checkActiveCorrespondence(adapter, workDir, "cutover");
  } catch {
    return false;
  }
}

/**
 * restore_checkpoint_state (restore.sh:752-762): reapplies a verified
 * checkpoint's database, documents, and key onto live state, then
 * re-validates correspondence — used identically by both rollback_checkpoint
 * (automatic, mid-run) and recover_restore (`--recover`, a fresh process).
 */
function applyCheckpointState(
  adapter: RestoreDockerAdapter,
  checkpointDirectory: string,
  documentKekFile: string,
  workDir: string,
  hooks: RestoreDurabilityHooks = {},
): boolean {
  try {
    hooks.beforeCheckpointRestore?.();
  } catch {
    return false;
  }
  if (!adapter.restoreActiveDatabase(join(checkpointDirectory, "database.dump"))) return false;
  if (!adapter.replaceDocumentsFromArchive(join(checkpointDirectory, "documents.tar"))) return false;
  if (!installCheckpointKey(checkpointDirectory, documentKekFile)) return false;
  return captureAndCheckActiveCorrespondence(adapter, workDir);
}

// ---------------------------------------------------------------------------
// check_capacity (restore.sh:355-397, guarantees #11-12) — deferred by
// slice 3, in scope for slice 4 (docs/adr-notes/296-backup-port-plan.md):
// refuses a driven restore unless there is provably enough free space in
// the private backup directory, the temporary staging filesystem, and the
// live document volume simultaneously to hold the working set, checkpoint,
// current data, and staged tree at once, with fixed headroom reserves.
//
// `directoryUsageKib`/`filesystemAvailableKib` are host-side
// reimplementations of `du -sk`/`df -Pk`'s "Avail" column (not
// `stat -f`/`f_bfree`, which includes root-reserved space `df` itself
// excludes) — the same "reimplement in Node rather than shell out"
// discipline `sha256File` already established over `sha256sum`
// (docs/adr-notes/296-backup-port-plan.md Flags), since neither is a
// Docker-only operation and the exact byte-for-byte output of the `du`/`df`
// binaries themselves is not a format this module needs to match (unlike
// `tar`/`openssl`): the value is an inherently host/filesystem-dependent
// measurement fed into a `>=` comparison, not a fixed artifact.
// ---------------------------------------------------------------------------

/**
 * `du -sk` equivalent (restore.sh:359-362,375-379): recursively sums each
 * entry's allocated disk usage (`st_blocks`, 512-byte units, matching
 * POSIX/GNU `du`'s own block-based accounting rather than logical byte
 * size) under `root`, including `root` itself. Symlinks are not followed —
 * counted at their own (small) allocation, never descended into — matching
 * `du`'s default (non-`-L`) behavior.
 *
 * A folder or entry it cannot read is skipped, as restore has always done;
 * with `failOnUnreadable` (the update's measuring step, #1986) it throws instead,
 * so a short count never passes for the real size. An entry removed during
 * the walk is skipped either way: it no longer needs room. `onEntries`, when
 * given, is told after each entry how many it has counted so far (the
 * update's measuring step prints progress from it, #1986).
 */
export function directoryUsageKib(root: string, options: { failOnUnreadable?: boolean; onEntries?: (entries: number) => void } = {}): number {
  let blocks = 0;
  let counted = 0;
  const skip = (error: unknown): void => {
    if (options.failOnUnreadable && (error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
  };
  const walk = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      skip(error);
      return;
    }
    for (const entry of entries) {
      const entryPath = join(directory, entry.name);
      let stat;
      try {
        stat = lstatSync(entryPath);
      } catch (error) {
        skip(error);
        continue;
      }
      blocks += stat.blocks ?? 0;
      counted += 1;
      options.onEntries?.(counted);
      if (stat.isDirectory()) walk(entryPath);
    }
  };
  const rootStat = lstatSync(root);
  blocks += rootStat.blocks ?? 0;
  if (rootStat.isDirectory()) walk(root);
  return Math.ceil((blocks * 512) / 1024);
}

/**
 * `df -Pk`'s "Avail" column equivalent (restore.sh:381-385,390-394):
 * space available to an unprivileged caller (`f_bavail`), not raw free
 * space (`f_bfree`, which includes filesystem-reserved blocks `df` itself
 * excludes from "Avail").
 */
export function filesystemAvailableKib(path: string): number {
  const stats = statfsSync(path);
  return Math.floor((stats.bavail * stats.bsize) / 1024);
}

/** restore.sh:358's `working_headroom_kib`/`checkpoint_headroom_kib` (64 MiB each, used identically twice per :380,387). */
export const RESTORE_CAPACITY_HEADROOM_KIB = 65_536;

export interface RestoreCapacityFacts {
  /** `du -sk` of the privately staged document tree (restore.sh:359-362). */
  stagedDocumentsKib: number;
  /** `stat -c '%s'` of the backup bundle file (restore.sh:363-367). */
  backupBytes: number;
  /** `pg_database_size(current_database())` (restore.sh:368-374). */
  currentDatabaseBytes: number;
  /** `du -sk` inside the app container of `/var/lib/orbit/documents` (restore.sh:375-379). */
  currentDocumentKib: number;
  /** `df -Pk`'s Avail column for the private backup directory (restore.sh:381-384). */
  hostAvailableKib: number;
  /** `df -Pk`'s Avail column for the temporary staging filesystem (restore.sh:385-386). */
  tempAvailableKib: number;
  /** `df -Pk`'s Avail column inside the app container for `/var/lib/orbit/documents` (restore.sh:390-394). */
  volumeAvailableKib: number;
}

function requireNonNegativeIntegerMeasurement(value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    refuse("capacity-measurement-invalid", "preflight/capacity failed; a capacity measurement was not numeric.");
  }
}

/**
 * check_capacity (restore.sh:355-397): every measurement is validated as a
 * non-negative integer first (#12, matching restore.sh's own
 * `[[ "$x" =~ ^[0-9]+$ ]]` guards against a corrupted/hostile
 * `du`/`df`/`psql` response silently becoming `0` or a shell-injection
 * vector — moot for injection here since these are TypeScript numbers, not
 * shell text, but the same fail-closed numeric gate is kept for parity and
 * defense-in-depth against a malformed adapter implementation), then the
 * three space requirements (#11) are checked in the same order restore.sh
 * checks them: the private backup directory (working + checkpoint +
 * database + document + rollback headroom), the temporary staging
 * filesystem (checkpoint extraction), and the live document volume (room
 * for the staged tree once current contents are removed).
 */
export function checkRestoreCapacity(facts: RestoreCapacityFacts): void {
  for (const value of Object.values(facts)) requireNonNegativeIntegerMeasurement(value);

  const backupKib = Math.ceil(facts.backupBytes / 1024);
  const currentDatabaseKib = Math.ceil(facts.currentDatabaseBytes / 1024);
  const requiredBackupKib =
    backupKib +
    currentDatabaseKib +
    facts.currentDocumentKib +
    facts.stagedDocumentsKib * 2 +
    RESTORE_CAPACITY_HEADROOM_KIB +
    RESTORE_CAPACITY_HEADROOM_KIB;
  if (facts.hostAvailableKib < requiredBackupKib) {
    refuse(
      "capacity-insufficient",
      "preflight/capacity failed; reserve working, checkpoint, database, document, and rollback space in the private backup location.",
    );
  }

  const tempRequiredKib = facts.stagedDocumentsKib + facts.currentDocumentKib + RESTORE_CAPACITY_HEADROOM_KIB;
  if (facts.tempAvailableKib < tempRequiredKib) {
    refuse("capacity-insufficient", "preflight/capacity failed; reserve temporary filesystem space for checkpoint extraction.");
  }

  if (facts.volumeAvailableKib + facts.currentDocumentKib < facts.stagedDocumentsKib) {
    refuse("capacity-insufficient", "preflight/capacity failed; reserve document-volume space for the staged tree after current contents are removed.");
  }
}

// ---------------------------------------------------------------------------
// Private staging preflight (restore.sh:334-353's prepare_staged_bundle,
// guarantees #7-10): validates a newly staged bundle's database dump and
// document tree correspond, entirely in a throwaway private database — never
// touching live state — before a checkpoint is ever created.
// ---------------------------------------------------------------------------

export interface PreflightValidateBundleOptions {
  adapter: Pick<RestoreDockerAdapter, "createStageDatabase" | "dropStageDatabase" | "restoreDumpToDatabase" | "queryReport" | "queryAppliedMigrations">;
  databaseDumpPath: string;
  /** Already-extracted document tar (caller's responsibility, matching recovery-bundle.ts's extractedDir convention). */
  stagedDocumentsRoot: string;
  /** A caller-generated, non-attacker-controlled identifier (e.g. a timestamp+pid), used only to namespace the private database. */
  stagingId: string;
  /** #1965: this image's migration hashes, in order, read by the caller with migration-integrity.ts's own reader (the list boot checks against). */
  imageMigrationHashes: readonly string[];
}

const MIGRATIONS_UNREADABLE = "preflight/migrations failed; the backup's migration record couldn't be read. Nothing was changed.";

/**
 * #1965: a backup whose applied migrations this image cannot account for
 * would restore, then fail at boot's integrity check with only a generic
 * recovery line. Refuse it here instead, before Orbit is touched, using boot's
 * own comparison. A prefix (an older backup) passes: boot applies the rest.
 * The database's own error text never reaches the line.
 */
function refuseUnaccountedMigrations(adapter: Pick<RestoreDockerAdapter, "queryAppliedMigrations">, stage: string, imageHashes: readonly string[]): void {
  let applied: string[] | null;
  try {
    applied = adapter.queryAppliedMigrations(stage);
  } catch {
    applied = null;
  }
  // An empty journal was read: it is a prefix of any image's list, so it passes.
  if (applied === null) {
    refuse("backup-migrations-unreadable", MIGRATIONS_UNREADABLE);
  }
  const divergence = firstMigrationDivergence(applied, imageHashes);
  if (divergence < 0) return;
  if (divergence < imageHashes.length) {
    refuse("backup-migrations-mismatch", "preflight/migrations failed; this backup's database history doesn't match this Orbit's. Restore it with the Orbit release that made it. Nothing was changed.");
  }
  refuse(
    "backup-newer-than-orbit",
    "preflight/migrations failed; this backup was made by a newer Orbit than this one. Update Orbit to the release that made the backup, or newer, then restore again. Nothing was changed.",
  );
}

export function preflightValidateBundle(options: PreflightValidateBundleOptions): void {
  const stage = `orbit_restore_stage_${options.stagingId}`;
  // #383: createStageDatabase moved inside the try (it previously ran
  // before it, so a refusal/throw from the create call itself skipped the
  // finally below entirely) so the drop always runs, matching
  // verifyCheckpointArtifactsCorrespond's equivalent fix.
  try {
    options.adapter.createStageDatabase(stage);
    if (!options.adapter.restoreDumpToDatabase(stage, options.databaseDumpPath)) {
      refuse("checkpoint-verification-failed", "preflight/database-stage failed; the PostgreSQL archive could not be restored transactionally.");
    }
    // Before correspondence: a newer schema could make those reports fail
    // and be refused under the wrong name.
    refuseUnaccountedMigrations(options.adapter, stage, options.imageMigrationHashes);
    const reports = fetchCorrespondenceReports(options.adapter, stage, "preflight");
    if (!checkCorrespondence(reports, options.stagedDocumentsRoot)) {
      refuse("preflight-correspondence-failed", "preflight/correspondence failed; the staged database and document tree do not correspond; use a complete backup and retry.");
    }
  } finally {
    options.adapter.dropStageDatabase(stage);
  }
}

export interface PreflightMigrationJournalOptions {
  adapter: Pick<RestoreDockerAdapter, "createStageDatabase" | "dropStageDatabase" | "restoreMigrationJournalToDatabase" | "queryAppliedMigrations">;
  databaseDumpPath: string;
  /** As PreflightValidateBundleOptions.stagingId. */
  stagingId: string;
  imageMigrationHashes: readonly string[];
}

/**
 * #1965: the migration check alone, restoring only the dump's journal into a
 * small private stage database. A recovery import's full run makes it on a
 * dump it has already authenticated with the recovered key, before it stops
 * Orbit or swaps the key (A-S2 (#2027)); preflightValidateBundle repeats it on
 * the whole database inside the restore.
 */
export function preflightMigrationJournal(options: PreflightMigrationJournalOptions): void {
  const stage = `orbit_restore_stage_${options.stagingId}`;
  try {
    options.adapter.createStageDatabase(stage);
    if (!options.adapter.restoreMigrationJournalToDatabase(stage, options.databaseDumpPath)) {
      refuse("backup-migrations-unreadable", MIGRATIONS_UNREADABLE);
    }
    refuseUnaccountedMigrations(options.adapter, stage, options.imageMigrationHashes);
  } finally {
    options.adapter.dropStageDatabase(stage);
  }
}

// ---------------------------------------------------------------------------
// RestoreRun — the checkpoint/journal/rollback state machine itself.
// ---------------------------------------------------------------------------

export interface RestoreRunOptions {
  adapter: RestoreDockerAdapter;
  paths: RestorePaths;
  /** Caller-managed scratch directory for this run, matching recovery-bundle.ts's extractedDir convention. */
  workDir: string;
  /** ORBIT_RESTORE_ROLLBACK_KEK_FILE equivalent (import-recovery-bundle.sh's key-swap safety net, restore.sh:509). */
  rollbackDocumentKekFile?: string;
  /** #1420: the deployment had no live key file before this run (the recovery import decides it once); the checkpoint records that, and putting it back removes the key. */
  noPreviousDocumentKek?: boolean;
  /** #1536 A-R1: the key-less import's intent marker (noKeyImportMarkerPath); createCheckpoint clears it right after the journal durably records the "no key" checkpoint. */
  noKeyImportMarkerFile?: string;
  /** #2014: the id of the install this run belongs to; every journal it writes carries it. */
  installId?: string;
  hooks?: RestoreDurabilityHooks;
}

/**
 * O2-R10: written into a checkpoint directory by prepare(), before any
 * capture work begins, and removed by createCheckpoint() the moment the
 * checkpoint is durably journaled. A checkpoint directory that still
 * carries this marker was never referenced by any journal — nothing
 * durable was ever promised from it, so it is always safe to remove.
 */
const CHECKPOINT_PREPARING_MARKER = ".preparing";

export interface OrphanedCheckpoint {
  restoreId: string;
  checkpointDirectory: string;
}

/**
 * Scans restoreRoot for `checkpoint-*` directories still carrying
 * CHECKPOINT_PREPARING_MARKER — i.e. left behind by a prepare() whose
 * createCheckpoint() never reached writeRestoreJournal (a crash, a kill, or
 * a capture-step refusal) — so --recover (or an operator, or a later
 * restore's own preflight) can list and remove them instead of leaving them
 * on disk forever (O2-R10). A checkpoint once journaled has its marker
 * removed, so this never reports the live journal's own checkpoint, even
 * while a recovery is still using it.
 */
export function listOrphanedCheckpoints(restoreRoot: string): OrphanedCheckpoint[] {
  let entries: string[];
  try {
    entries = readdirSync(restoreRoot);
  } catch {
    return [];
  }
  const orphans: OrphanedCheckpoint[] = [];
  for (const entry of entries) {
    if (!entry.startsWith("checkpoint-")) continue;
    const checkpointDirectory = join(restoreRoot, entry);
    if (!isRealNonSymlinkDirectory(checkpointDirectory)) continue;
    if (!isRegularNonSymlinkFile(join(checkpointDirectory, CHECKPOINT_PREPARING_MARKER))) continue;
    orphans.push({ restoreId: entry.slice("checkpoint-".length), checkpointDirectory });
  }
  return orphans;
}

/** Removes one directory listOrphanedCheckpoints reported — never an arbitrary caller-supplied path, so a recursive rmSync can never be pointed somewhere else by mistake. */
export function removeOrphanedCheckpoint(restoreRoot: string, orphan: OrphanedCheckpoint): void {
  if (
    dirname(orphan.checkpointDirectory) !== restoreRoot ||
    !isRegularNonSymlinkFile(join(orphan.checkpointDirectory, CHECKPOINT_PREPARING_MARKER))
  ) {
    refuse("checkpoint-orphan-mismatch", "recovery/cleanup failed; the orphaned checkpoint directory no longer matches what was listed.");
  }
  rmSync(orphan.checkpointDirectory, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// The end of a restore (#2024): a write-ahead journal with a last record.
// `state=removing` (with `ended=`) is written while the checkpoint is whole;
// then the checkpoint goes, then the journal. A run with the lock that meets
// this install's `removing` journal redoes the removal (every step is safe to
// repeat) and then carries on as with no journal.
// ---------------------------------------------------------------------------

function syncDirectoryBestEffort(directory: string): void {
  try {
    fsyncPath(directory);
  } catch {
    // The entry is already gone from the namespace; only its durability is in doubt.
  }
}

/**
 * Removes a restore's checkpoint folder. Only a real folder directly under
 * `.orbit-restore` is removed: anything else at that name (a link) is left as
 * it is, never followed.
 */
function removeCheckpointFolder(restoreRoot: string, restoreId: string): void {
  const checkpointDirectory = join(restoreRoot, `checkpoint-${restoreId}`);
  if (RESTORE_ID_PATTERN.test(restoreId) && isRealNonSymlinkDirectory(checkpointDirectory)) {
    rmSync(checkpointDirectory, { recursive: true, force: true });
  }
  syncDirectoryBestEffort(restoreRoot);
}

/** Removes the checkpoint folder the journal names, then the journal. */
function removeEndedRestore(paths: Pick<RestorePaths, "journalPath" | "restoreRoot">, restoreId: string): void {
  removeCheckpointFolder(paths.restoreRoot, restoreId);
  rmSync(paths.journalPath, { force: true });
  syncDirectoryBestEffort(paths.restoreRoot);
}

/** Writes `state=removing` with how the restore ended, by the same atomic journal write as every other state. */
function writeRemovingJournal(
  paths: Pick<RestorePaths, "journalPath" | "restoreRoot">,
  fields: Omit<RestoreJournalFields, "state" | "ended">,
  ended: RestoreEnding,
  hooks: RestoreDurabilityHooks,
): void {
  const { restoreId, databaseSha256, documentsSha256, documentKekSha256, installId } = fields;
  const removing: RestoreJournalFields = { restoreId, state: "removing", ended, databaseSha256, documentsSha256, documentKekSha256 };
  if (installId !== undefined) removing.installId = installId;
  writeRestoreJournal(paths, removing, hooks);
}

/**
 * The normal end of every restore (`--finish`, a successful `--recover`, a
 * successful automatic rollback): writes `state=removing`, then removes the
 * checkpoint and then the journal.
 */
export function endRestore(
  paths: Pick<RestorePaths, "journalPath" | "restoreRoot">,
  fields: Omit<RestoreJournalFields, "state" | "ended">,
  ended: RestoreEnding,
  hooks: RestoreDurabilityHooks = {},
): void {
  writeRemovingJournal(paths, fields, ended, hooks);
  removeEndedRestore(paths, fields.restoreId);
}

/**
 * endRestore for a restore whose old data is back and healthy; never called
 * otherwise. #2134: when `state=removing` cannot be written (a full backups
 * disk), the checkpoint is no longer needed, so the restore still ends: the
 * journal goes first, then the checkpoint, and one warning says why. A stop
 * between the two leaves what sweepStoppedFinishLeftovers handles. A journal
 * that cannot be removed keeps the checkpoint too, and the failed write is
 * thrown. Once `removing` is written there is no fallback: a removal that
 * fails after it is finished by the next run.
 */
function endRestoreWithOldDataBack(
  paths: Pick<RestorePaths, "journalPath" | "restoreRoot">,
  fields: Omit<RestoreJournalFields, "state" | "ended">,
  hooks: RestoreDurabilityHooks,
): void {
  try {
    writeRemovingJournal(paths, fields, "rolled-back", hooks);
  } catch (error) {
    if (!(error instanceof RestoreEngineRefusal) || error.code !== "journal-durability-failed") throw error;
    try {
      rmSync(paths.journalPath, { force: true });
    } catch {
      throw error;
    }
    syncDirectoryBestEffort(paths.restoreRoot);
    let folderLeft: string | undefined;
    try {
      removeCheckpointFolder(paths.restoreRoot, fields.restoreId);
    } catch {
      folderLeft = join(paths.restoreRoot, `checkpoint-${fields.restoreId}`);
    }
    warnEndedWithoutRemovingJournal(error.cause, folderLeft);
    return;
  }
  removeEndedRestore(paths, fields.restoreId);
}

function warnEndedWithoutRemovingJournal(cause: unknown, folderLeft: string | undefined): void {
  const advice = fullBackupsDiskAdvice(cause);
  const code = diskErrorCode(cause);
  const sentences = [
    "Orbit restore: the restore failed and the data from before it is back, so there is nothing to recover.",
    `Orbit could not write to the backups folder to mark the restore as ended${advice === undefined && code !== undefined ? ` (${code})` : ""}.`,
  ];
  if (advice !== undefined) sentences.push(advice);
  if (folderLeft !== undefined) sentences.push(`The folder ${displayHostPaths(folderLeft)} could not be removed; delete it. It holds ${LEFTOVER_CONTENTS}.`);
  sayOnStandardError(sentences.join(" "));
}

/** A run with the lock met this install's journal in state `removing`: finishes the removal and says so in one line. */
export function finishStoppedRestoreRemoval(paths: Pick<RestorePaths, "journalPath" | "restoreRoot">, fields: RestoreJournalFields): void {
  removeEndedRestore(paths, fields.restoreId);
  const how = fields.ended === "rolled-back" ? "had been rolled back" : "had completed";
  sayOnStandardError(`Orbit restore: an earlier restore ${how} and was stopped while removing its checkpoint; the removal was finished.`);
}

/**
 * This install's own journal in state `removing` (#2014's owner rule; with no
 * deployment folder no owner is checked), or undefined for anything else: no
 * journal, one that cannot be read, another state, another install's.
 */
export function thisInstallsRemovingJournal(paths: RestorePaths): RestoreJournalFields | undefined {
  let fields: RestoreJournalFields;
  try {
    fields = readRestoreJournalFields(paths.journalPath);
  } catch {
    return undefined;
  }
  if (fields.state !== "removing") return undefined;
  if (paths.deploymentDirectory === undefined) return fields;
  return restoreJournalOwner(paths.deploymentDirectory, paths.journalPath, fields.installId).owner === "mine" ? fields : undefined;
}

/**
 * Whether the backups folder is inside this install's folder, judged by the
 * host paths the shell passes (ORBIT_HOST_DEPLOY_DIR, ORBIT_HOST_BACKUP_DIR)
 * or, where unset, the paths given. A backups folder elsewhere may be shared
 * by other installs.
 */
function backupsFolderIsThisInstalls(paths: RestorePaths): boolean {
  if (paths.deploymentDirectory === undefined) return false;
  const deployment = displayHostPaths(paths.deploymentDirectory);
  const backups = displayHostPaths(paths.backupDirectory);
  if (!isAbsolute(deployment) || !isAbsolute(backups)) return false;
  const inside = relative(resolve(deployment), resolve(backups));
  return inside === "" || (inside !== ".." && !inside.startsWith("../") && !isAbsolute(inside));
}

const LEFTOVER_CONTENTS = "a database dump, a documents archive and an unprotected copy of the document key";

/**
 * #2024 point 9: with the lock held and no journal, a real `checkpoint-*`
 * folder with no `.preparing` marker can only be what a finish of the old
 * order (journal first) left when it was stopped. Removed when the backups
 * folder is provably this install's; otherwise named and kept. Links are
 * never followed; a folder still marked `.preparing` is left to the orphan
 * sweep above.
 */
export function sweepStoppedFinishLeftovers(paths: RestorePaths): void {
  if (existsAsAnything(paths.journalPath)) return;
  let entries: string[];
  try {
    entries = readdirSync(paths.restoreRoot).sort();
  } catch {
    return;
  }
  const ours = backupsFolderIsThisInstalls(paths);
  for (const entry of entries) {
    if (!entry.startsWith("checkpoint-")) continue;
    const folder = join(paths.restoreRoot, entry);
    if (!isRealNonSymlinkDirectory(folder) || existsAsAnything(join(folder, CHECKPOINT_PREPARING_MARKER))) continue;
    const shown = displayHostPaths(folder);
    if (ours) {
      rmSync(folder, { recursive: true, force: true });
      syncDirectoryBestEffort(paths.restoreRoot);
      process.stderr.write(`Orbit restore: removed ${shown}, a checkpoint an earlier restore left behind when it was stopped while finishing. It held ${LEFTOVER_CONTENTS}.\n`);
    } else {
      process.stderr.write(
        `Orbit restore: ${shown} is a checkpoint an earlier restore left behind. It holds ${LEFTOVER_CONTENTS}. It could not be shown to belong to this install, so it was kept; if no restore is under way for any install that uses this backups folder, delete it.\n`,
      );
    }
  }
}

export type RestoreDisposeOutcome = "rolled-back" | "rollback-failed" | "manual-recovery-required" | "completed" | "no-checkpoint";

export interface RestoreDisposeResult {
  outcome: RestoreDisposeOutcome;
  checkpointDirectory?: string;
}

export class RestoreRun {
  readonly restoreId: string;
  readonly checkpointDirectory: string;

  private checkpointVerified = false;
  private appStopped = false;
  private completed = false;
  private manualRecoveryRequired = false;
  private disposed = false;
  /** True only for a run reconstructed via resume() — restore.sh's `recover_mode` global, guarding dispose()'s final checkpoint-removal cleanup (restore.sh:855). */
  private recoverMode = false;
  private stageDatabase: string | undefined;
  private checkpointDigests: RestoreCheckpointDigests | undefined;
  /** #2014: recorded on every journal write; undefined only for a run with no readable install id. */
  private installId: string | undefined;

  private constructor(
    private readonly adapter: RestoreDockerAdapter,
    private readonly paths: RestorePaths,
    private readonly workDir: string,
    private readonly rollbackDocumentKekFile: string | undefined,
    private readonly noPreviousDocumentKek: boolean,
    private readonly noKeyImportMarkerFile: string | undefined,
    private readonly hooks: RestoreDurabilityHooks,
    checkpointDirectory: string,
    restoreId: string,
  ) {
    this.checkpointDirectory = checkpointDirectory;
    this.restoreId = restoreId;
  }

  /** create_checkpoint's directory setup (restore.sh:516-524), before any capture begins. */
  static prepare(options: RestoreRunOptions): RestoreRun {
    refuseIfDocumentKekRotationOpen(options.paths.documentKekFile);

    mkdirSync(options.paths.restoreRoot, { recursive: true });
    chmodSync(options.paths.restoreRoot, SECURE_DIRECTORY_MODE);
    // #1211 E6: the restore evidence belongs to the operator on the host, so
    // they can read the journal and act on it without root.
    applyHostOwnership(options.paths.restoreRoot);
    const checkpointDirectory = mkdtempSync(join(options.paths.restoreRoot, "checkpoint-"));
    // O2-R10: this directory (and the dump/tar/key-copy createCheckpoint is
    // about to put in it) exists before any journal references it. Without
    // this marker, a crash before writeRestoreJournal's first call leaves it
    // orphaned forever — neither --recover (which only ever looks at the
    // journal's own restoreId) nor any later restore's own fresh
    // mkdtempSync ever finds or removes it. createCheckpoint() removes the
    // marker the moment the checkpoint is durably journaled.
    try {
      chmodSync(checkpointDirectory, SECURE_DIRECTORY_MODE);
      applyHostOwnership(checkpointDirectory);
      writeFileSync(join(checkpointDirectory, CHECKPOINT_PREPARING_MARKER), "");
      applyHostOwnership(join(checkpointDirectory, CHECKPOINT_PREPARING_MARKER));
    } catch (error) {
      // #2134: no run exists yet to dispose of it, and with no marker the orphan sweep would not find it.
      try {
        rmSync(checkpointDirectory, { recursive: true, force: true });
      } catch {
        // The failure that stopped the restore is the one to report.
      }
      throw error;
    }
    const marker = "checkpoint-";
    const restoreId = checkpointDirectory.slice(checkpointDirectory.lastIndexOf(marker) + marker.length);
    const run = new RestoreRun(
      options.adapter,
      options.paths,
      options.workDir,
      options.rollbackDocumentKekFile,
      options.noPreviousDocumentKek ?? false,
      options.noKeyImportMarkerFile,
      options.hooks ?? {},
      checkpointDirectory,
      restoreId,
    );
    run.installId = options.installId;
    return run;
  }

  /**
   * Reconstructs a RestoreRun over an already-loaded, already-integrity-
   * verified checkpoint (recoverRestore's `--recover` path). Deliberately
   * leaves `checkpointVerified` false: digest integrity alone (already
   * checked by the caller before calling resume()) is not the same as this
   * process's own re-verification against a stage database, and
   * checkpointVerified is what governs dispose()'s rollback-vs-preserve
   * branching (#35/issue #383) — only reverifyCheckpointForRecovery()
   * succeeding earns that trust, via markCheckpointVerified(). `recoverMode`
   * is set instead, so dispose() preserves (never deletes) this durable
   * checkpoint even while unverified, mirroring restore.sh:855's
   * `recover_mode != true` cleanup guard.
   */
  static resume(
    options: Omit<RestoreRunOptions, "rollbackDocumentKekFile" | "noPreviousDocumentKek" | "noKeyImportMarkerFile">,
    checkpointDirectory: string,
    restoreId: string,
    digests: RestoreCheckpointDigests,
  ): RestoreRun {
    const run = new RestoreRun(options.adapter, options.paths, options.workDir, undefined, false, undefined, options.hooks ?? {}, checkpointDirectory, restoreId);
    run.recoverMode = true;
    run.checkpointDigests = digests;
    run.installId = options.installId;
    return run;
  }

  isCheckpointVerified(): boolean {
    return this.checkpointVerified;
  }

  isCompleted(): boolean {
    return this.completed;
  }

  markManualRecoveryRequired(): void {
    this.manualRecoveryRequired = true;
  }

  /**
   * recover_restore's own `checkpoint_verified=true` (restore.sh:817), set
   * only once this process's own reverifyCheckpointForRecovery() has
   * actually passed — never eagerly on resume() (issue #383). Trusting the
   * checkpoint's durable digests alone is not sufficient here: the whole
   * point of re-verification is to catch a checkpoint that passed integrity
   * but no longer restores cleanly (e.g. a stage-database name collision).
   */
  markCheckpointVerified(): void {
    this.checkpointVerified = true;
  }

  /**
   * create_checkpoint (restore.sh:516-566): stops the app for a consistent
   * recovery point (#19), captures and validates the database dump (#20) and
   * document archive, checkpoints the current document key (#18), self-
   * verifies the whole checkpoint end-to-end against a private stage
   * database before trusting it (#22), computes and durably syncs its
   * digests (#13-14), and only then durably journals `checkpointed` (#15-17)
   * — `checkpointVerified` (governing every later rollback/cleanup decision)
   * is set true only after all of that succeeds (#23), establishing the
   * strict "point of no return" ordering.
   */
  createCheckpoint(): void {
    if (!this.adapter.stopApp()) {
      refuse("app-stop-failed", "checkpoint/stop failed; Orbit was not stopped for a consistent recovery point.");
    }
    this.appStopped = true;

    const checkpointDump = join(this.checkpointDirectory, "database.dump");
    const checkpointDocuments = join(this.checkpointDirectory, "documents.tar");

    this.adapter.dumpDatabase(checkpointDump);
    if (!this.adapter.pgRestoreListOk(checkpointDump)) {
      refuse("checkpoint-database-invalid", "checkpoint/database failed; the captured PostgreSQL archive is invalid.");
    }

    this.adapter.collectDocumentsArchive(checkpointDocuments);
    // O2-Q12: not validated here — verifyCheckpointArtifactsCorrespond
    // (below) already validates this same documents.tar before extracting
    // it, so a second validateDocumentArchiveEntries(listTarEntriesVerbose())
    // pass here would read the whole archive twice for nothing.

    this.copyCheckpointKey();
    this.verifyCheckpointArtifactsCorrespond("orbit_restore_checkpoint_stage_", "checkpoint");

    this.checkpointDigests = computeCheckpointDigests(this.checkpointDirectory);
    syncCheckpointArtifacts(this.checkpointDirectory, this.hooks);
    writeRestoreJournal(this.paths, this.journalFields("checkpointed", this.checkpointDigests), this.hooks);
    // The journal now durably references this checkpoint directory by its
    // restoreId — it is no longer an orphan (O2-R10).
    rmSafely(join(this.checkpointDirectory, CHECKPOINT_PREPARING_MARKER));
    // Set before the marker is cleared, so a refusal there rolls back from
    // this checkpoint and removes the journal rather than orphaning it.
    this.checkpointVerified = true;

    // #1536 A-R1: the journal now records "no previous key", so a rollback
    // removes the imported key; the marker's job is done.
    if (this.noKeyImportMarkerFile && !clearNoKeyImportMarker(this.noKeyImportMarkerFile)) {
      // Left beside the key this run installs, the marker would tell the next
      // import that key is an interrupted run's and remove it.
      refuse(
        "checkpoint-key-invalid",
        `checkpoint/key failed; the key-less import marker at ${this.noKeyImportMarkerFile} could not be removed; remove it by hand and run the import again.`,
      );
    }
  }

  private copyCheckpointKey(): void {
    if (this.noPreviousDocumentKek) {
      writeSecretFile(join(this.checkpointDirectory, "document-kek"), `${CHECKPOINT_NO_DOCUMENT_KEK}\n`, SECURE_FILE_MODE);
      return;
    }
    const source = this.rollbackDocumentKekFile ?? this.paths.documentKekFile;
    // #1990 A-F1 (replaces #1943 A-S1): name the file actually rejected. During
    // a recovery import that is the rollback copy, so say what it is: the
    // previous document key left for this import, not the live key.
    const notOwnerOnly =
      this.rollbackDocumentKekFile === undefined
        ? `checkpoint/key failed; the document key file ${this.paths.documentKekFile} must be a regular file with mode 0600 (owner read/write only); fix it and run the import again.`
        : `checkpoint/key failed; ${this.rollbackDocumentKekFile}, the rollback copy of the document key left for this import (not the live key), must be a regular file with mode 0600 (owner read/write only); fix it and run the import again.`;
    const unsafe =
      this.rollbackDocumentKekFile === undefined
        ? "checkpoint/key failed; the current document key could not be checkpointed safely."
        : `checkpoint/key failed; ${this.rollbackDocumentKekFile}, the rollback copy of the document key left for this import (not the live key), could not be checkpointed safely.`;
    if (!isRegularNonSymlinkFile(source)) {
      refuse("checkpoint-key-invalid", notOwnerOnly);
    }
    let raw: Buffer | undefined;
    try {
      raw = readOwnerOnlyRegularFileNoFollow(source);
    } catch {
      refuse("checkpoint-key-invalid", unsafe);
    }
    if (raw === undefined) {
      refuse("checkpoint-key-invalid", notOwnerOnly);
    }
    const content = raw.toString("utf8").replace(/[\r\n]+$/, "");
    if (!isValidDocumentKekHex(content)) {
      refuse("checkpoint-key-invalid", unsafe);
    }
    writeSecretFile(join(this.checkpointDirectory, "document-kek"), `${content}\n`, SECURE_FILE_MODE);
  }

  /**
   * Shared by createCheckpoint's self-verification (restore.sh:544-556) and
   * reverifyCheckpointForRecovery's re-verification (restore.sh:806-820) —
   * both restore checkpointDirectory's database.dump into a private stage
   * database, extract its documents.tar, and run checkCorrespondence; they
   * differ only in the stage-database name prefix Bash uses for operator log
   * clarity.
   */
  private verifyCheckpointArtifactsCorrespond(stageNamePrefix: string, stage: CorrespondenceStage): void {
    const stageDatabase = `${stageNamePrefix}${this.restoreId}`;
    const databaseDumpPath = join(this.checkpointDirectory, "database.dump");
    const documentsTarPath = join(this.checkpointDirectory, "documents.tar");
    try {
      // #383: recorded before createStageDatabase is called (not after it
      // returns), matching restore.sh:545-546/811-812's own
      // `stage_database=... ; create_stage_database` ordering — so a
      // createStageDatabase that refuses or partially succeeds server-side
      // still leaves this.stageDatabase set, and the finally below (and
      // dispose()'s cleanup) always attempts the (idempotent, DROP-IF-
      // EXISTS) drop instead of leaking the stage database forever.
      this.stageDatabase = stageDatabase;
      this.adapter.createStageDatabase(stageDatabase);
      if (!this.adapter.restoreDumpToDatabase(stageDatabase, databaseDumpPath)) {
        refuse("checkpoint-verification-failed", "checkpoint/verification failed; the durable database checkpoint is invalid.");
      }
      const extractedDocuments = join(this.workDir, "checkpoint-documents");
      rmSync(extractedDocuments, { recursive: true, force: true });
      mkdirSync(extractedDocuments, { recursive: true });
      validateDocumentArchiveEntries(listTarEntriesVerbose(documentsTarPath));
      extractTar(documentsTarPath, extractedDocuments);
      const reports = fetchCorrespondenceReports(this.adapter, stageDatabase, stage);
      if (!checkCorrespondence(reports, extractedDocuments)) {
        refuse("checkpoint-verification-failed", "checkpoint/verification failed; the durable rollback database and document tree do not correspond.");
      }
    } finally {
      if (this.stageDatabase) {
        this.adapter.dropStageDatabase(this.stageDatabase);
        this.stageDatabase = undefined;
      }
    }
  }

  /** cutover step 1 (restore.sh:919-920): the first live mutation, immediately journaled once it completes. */
  cutoverDocuments(newDocumentsArchivePath: string): void {
    if (!this.adapter.replaceDocumentsFromArchive(newDocumentsArchivePath)) {
      refuse("cutover-documents-failed", "cutover/documents failed; the staged document tree could not replace active state.");
    }
    writeRestoreJournal(this.paths, this.journalFields("documents-replaced", this.checkpointDigests!), this.hooks);
  }

  /** cutover step 2 (restore.sh:924-926): the second live mutation, immediately journaled once it and the lease reset complete. */
  cutoverDatabase(newDatabaseDumpPath: string): void {
    if (!this.adapter.restoreActiveDatabase(newDatabaseDumpPath)) {
      refuse("cutover-database-failed", "cutover/database failed; the staged PostgreSQL archive was rejected transactionally.");
    }
    if (!this.adapter.resetScanRecoveryLeases()) {
      refuse("cutover-recovery-jobs-failed", "cutover/recovery-jobs failed; recoverable scanner jobs could not be safely requeued.");
    }
    writeRestoreJournal(this.paths, this.journalFields("database-restored", this.checkpointDigests!), this.hooks);
  }

  /** restore.sh:927-932: re-validates active correspondence, waits for health, and marks the restore complete; the journal/checkpoint stay for `restore --finish`. */
  finalize(): void {
    let corresponds: boolean;
    try {
      corresponds = checkActiveCorrespondence(this.adapter, this.workDir, "cutover");
    } catch (error) {
      if (isIncompleteCorrespondence(error)) throw error;
      corresponds = false;
    }
    if (!corresponds) {
      refuse("active-correspondence-failed", "cutover/correspondence failed; active database and documents do not correspond.");
    }
    if (!this.adapter.startApp() || !this.adapter.waitForHealth()) {
      refuse("health-check-failed", "cutover/health failed; Orbit did not become healthy after restore.");
    }
    this.appStopped = false;
    this.completed = true;
    // The adapter's start and health wait are no-ops inside the engine's
    // container: the shell starts Orbit and confirms health afterwards, so
    // the evidence stays until it runs `restore --finish`.
  }

  /** rollback_checkpoint (restore.sh:764-770): reapplies the verified checkpoint. Never throws — returns whether it succeeded. */
  rollback(): boolean {
    if (!this.checkpointDigests || !validateCheckpointIntegrity(this.checkpointDirectory, this.checkpointDigests)) {
      return false;
    }
    // O2-R8: a failed stop must abort before pg_restore --clean and the
    // document-tree replace run underneath a still-running app — the
    // previous code ignored stopApp()'s result and ran both mutations
    // regardless.
    if (!this.adapter.stopApp()) {
      return false;
    }
    this.appStopped = true;
    if (!applyCheckpointState(this.adapter, this.checkpointDirectory, this.paths.documentKekFile, this.workDir, this.hooks)) {
      return false;
    }
    if (!this.adapter.startApp() || !this.adapter.waitForHealth()) {
      return false;
    }
    this.appStopped = false;
    return true;
  }

  /** recover_restore's own re-verification of the checkpoint before trusting it (restore.sh:802-820). */
  reverifyCheckpointForRecovery(): void {
    this.verifyCheckpointArtifactsCorrespond("orbit_recover_checkpoint_stage_", "recovery");
  }

  /** recover_restore's application step (restore.sh:822-826), once re-verification has already passed. */
  recoverFromCheckpoint(): void {
    if (!this.adapter.stopApp()) {
      refuse("app-stop-failed", "recovery/stop failed; keep Orbit stopped and retry recovery.");
    }
    this.appStopped = true;
    if (!applyCheckpointState(this.adapter, this.checkpointDirectory, this.paths.documentKekFile, this.workDir, this.hooks)) {
      refuse("recovery-restore-failed", "recovery/restore failed; Orbit remains stopped and the checkpoint is preserved for another explicit recovery attempt.");
    }
    if (!this.adapter.startApp() || !this.adapter.waitForHealth()) {
      refuse("recovery-health-failed", "recovery/health failed; Orbit remains stopped and the checkpoint is preserved for another explicit recovery attempt.");
    }
    this.appStopped = false;
  }

  /** A successful `--recover`: Orbit serves the data from before the restore (#2024: ended=rolled-back). */
  markCompleted(): void {
    this.completed = true;
    this.endRolledBack();
  }

  /** #2024, #2134: called only once the old data is back and healthy (rollback() returned true, or recoverFromCheckpoint() returned). */
  private endRolledBack(): void {
    endRestoreWithOldDataBack(this.paths, this.journalFields("removing", this.checkpointDigests!), this.hooks);
  }

  /**
   * cleanup (restore.sh:833-860, the `EXIT` trap): if a checkpoint was
   * verified but the restore did not complete, either preserves recovery
   * evidence (`manualRecoveryRequired`, i.e. mid-`--recover`) or attempts an
   * automatic rollback — on rollback failure it durably records
   * `rollback-failed` and leaves Orbit stopped rather than guessing further
   * (#38-39); on rollback success it purges the journal/checkpoint (#40).
   * Otherwise, if the app was stopped, it is restarted best-effort. Any
   * leftover stage database is always dropped, an unverified checkpoint is
   * always removed (#42), and the caller-owned scratch directory is always
   * removed. Idempotent, like InstallTransaction.dispose().
   */
  dispose(): RestoreDisposeResult {
    if (this.disposed) {
      return { outcome: this.completed ? "completed" : "no-checkpoint" };
    }
    this.disposed = true;

    let result: RestoreDisposeResult;
    if (this.checkpointVerified && !this.completed) {
      if (this.manualRecoveryRequired) {
        this.adapter.stopApp();
        this.appStopped = true;
        this.writeRollbackFailedJournalBestEffort();
        result = { outcome: "manual-recovery-required", checkpointDirectory: this.checkpointDirectory };
      } else if (this.rollback()) {
        try {
          this.endRolledBack();
        } catch {
          // The rollback stands and the run's own error is what is reported. A journal still at its
          // earlier state is rolled back again by --recover; one at `removing` is finished by the next run.
        }
        result = { outcome: "rolled-back" };
      } else {
        this.adapter.stopApp();
        this.appStopped = true;
        this.writeRollbackFailedJournalBestEffort();
        result = { outcome: "rollback-failed", checkpointDirectory: this.checkpointDirectory };
      }
    } else {
      if (this.appStopped) this.adapter.startApp();
      result = { outcome: this.completed ? "completed" : "no-checkpoint" };
    }

    if (this.stageDatabase) {
      this.adapter.dropStageDatabase(this.stageDatabase);
      this.stageDatabase = undefined;
    }
    // Matches restore.sh:855's `checkpoint_verified != true && recover_mode
    // != true` guard: an unverified checkpoint from a *fresh* run (this
    // run's own self-verification never passed) is scratch and safe to
    // discard, but a resumed run's checkpoint is durable recovery evidence
    // from a *previous* run and must survive this process's re-verification
    // failing, so a later --recover can still find it (issue #383).
    if (!this.checkpointVerified && !this.recoverMode) {
      rmSync(this.checkpointDirectory, { recursive: true, force: true });
    }
    rmSync(this.workDir, { recursive: true, force: true });
    return result;
  }

  private journalFields(state: RestoreJournalState, digests: RestoreCheckpointDigests): RestoreJournalFields {
    const fields: RestoreJournalFields = { restoreId: this.restoreId, state, ...digests };
    if (this.installId !== undefined) fields.installId = this.installId;
    return fields;
  }

  private writeRollbackFailedJournalBestEffort(): void {
    if (!this.checkpointDigests) return;
    try {
      writeRestoreJournal(this.paths, this.journalFields("rollback-failed", this.checkpointDigests), this.hooks);
    } catch {
      // Best-effort, matches restore.sh:840,845's own `write_journal rollback-failed >/dev/null 2>&1 || true`.
    }
  }
}

// ---------------------------------------------------------------------------
// recoverRestore — the `bash scripts/restore.sh --recover` entry point
// equivalent (restore.sh:798-831).
// ---------------------------------------------------------------------------

export interface RecoverRestoreOptions {
  adapter: RestoreDockerAdapter;
  paths: RestorePaths;
  workDir: string;
  hooks?: RestoreDurabilityHooks;
  /** #2014: ORBIT_RESTORE_CLAIM as given; only exactly `yes` claims a journal that names no install. */
  restoreClaim?: string;
}

/**
 * recover_restore (restore.sh:798-831): loads and validates the journal
 * (which already re-checks checkpoint-artifact presence), re-verifies
 * checkpoint digest integrity and key validity from scratch (never trusting
 * the journal's claims alone, #34), re-runs the full checkpoint self-
 * verification (#35), and only then reapplies it. `checkpointVerified` and
 * `manualRecoveryRequired` are both set only once reverifyCheckpointForRecovery()
 * has actually returned successfully (mirroring restore.sh:817-818's
 * ordering) — a re-verification failure therefore reaches
 * RestoreRun.dispose() with checkpointVerified still false, so dispose()
 * neither reapplies the unverified checkpoint nor deletes it as recovery
 * evidence (issue #383); it is `recoverMode`, not `checkpointVerified`, that
 * keeps that evidence on disk in that case. Once re-verification passes,
 * a failure applying it routes dispose() into the "preserve evidence, try
 * `--recover` again" branch rather than a fresh automatic rollback attempt —
 * recovery is safely retriable from any partial failure (#36).
 */
export function recoverRestore(options: RecoverRestoreOptions): RestoreDisposeResult {
  let fields: RestoreJournalFields;
  try {
    fields = readRestoreJournalFields(options.paths.journalPath);
  } catch (error) {
    // O2-R10: "no journal" is also exactly the shape a checkpoint directory
    // orphaned before its first journal entry leaves behind — createCheckpoint
    // crashed, was killed, or refused after prepare() created the directory
    // but before writeRestoreJournal ever ran. Before this, --recover (like
    // every later restore's own fresh mkdtempSync) had no way to find such a
    // directory at all, so it stayed on disk forever. Nothing was ever
    // journaled for it, so nothing durable was ever promised — removing it
    // is always safe. A genuinely empty restoreRoot (no journal, no orphan)
    // still refuses exactly as before.
    if (error instanceof RestoreEngineRefusal && error.code === "journal-missing") return recoverWithNoJournal(options.paths.restoreRoot);
    throw error;
  }
  // #2014: whose restore it is, before anything is read from the checkpoint or changed.
  const installId = refuseUnlessThisInstallsJournal(options.paths, fields, options.restoreClaim);
  // #2024: a restore stopped while removing its checkpoint is over; nothing is put back from
  // that checkpoint, whole or not. The removal is finished. #2134: with the old data already
  // back, that is a successful recovery; with the restored data live, it is as with no journal.
  if (fields.state === "removing") {
    finishStoppedRestoreRemoval(options.paths, fields);
    if (fields.ended === "rolled-back") {
      removeOrphanedCheckpoints(options.paths.restoreRoot);
      return { outcome: "completed" };
    }
    return recoverWithNoJournal(options.paths.restoreRoot);
  }
  const checkpointDirectory = requireRestoreCheckpoint(fields, options.paths.restoreRoot);
  // Recovery writes the checkpoint's document-kek back over the live one,
  // so it must refuse during an open rotation for the same reason prepare()
  // does: otherwise the rewrap worker reads two unrelated keys.
  refuseIfDocumentKekRotationOpen(options.paths.documentKekFile);
  const digests: RestoreCheckpointDigests = {
    databaseSha256: fields.databaseSha256,
    documentsSha256: fields.documentsSha256,
    documentKekSha256: fields.documentKekSha256,
  };
  if (!validateCheckpointIntegrity(checkpointDirectory, digests)) {
    refuse("checkpoint-integrity-failed", "recovery/integrity failed; a durable checkpoint artifact changed; keep Orbit stopped and preserve the recovery evidence.");
  }
  if (!isValidCheckpointKeyFile(checkpointDirectory)) {
    refuse("checkpoint-key-invalid", "recovery/key failed; the durable checkpoint key is invalid; keep Orbit stopped and preserve the recovery evidence.");
  }

  const run = RestoreRun.resume(
    { adapter: options.adapter, paths: options.paths, workDir: options.workDir, hooks: options.hooks, installId: installId ?? fields.installId },
    checkpointDirectory,
    fields.restoreId,
    digests,
  );

  let succeeded = false;
  try {
    run.reverifyCheckpointForRecovery();
    // Only reached once re-verification itself has passed — mirrors
    // restore.sh:817-818's `checkpoint_verified=true; manual_recovery_required=true`
    // ordering, so a re-verification failure never reaches dispose() with
    // checkpointVerified true (issue #383).
    run.markCheckpointVerified();
    run.markManualRecoveryRequired();
    run.recoverFromCheckpoint();
    succeeded = true;
  } finally {
    try {
      if (succeeded) run.markCompleted();
    } finally {
      run.dispose();
    }
  }
  return { outcome: "completed" };
}

/** `--recover` with no journal: removes checkpoints never journaled (O2-R10), else refuses as journal-missing. */
function recoverWithNoJournal(restoreRoot: string): RestoreDisposeResult {
  if (removeOrphanedCheckpoints(restoreRoot) === 0) refuse("journal-missing", "recovery/journal failed; no unfinished restore evidence was found.");
  return { outcome: "no-checkpoint" };
}

/** Removes the checkpoints never journaled (O2-R10); returns how many there were. */
function removeOrphanedCheckpoints(restoreRoot: string): number {
  const orphans = listOrphanedCheckpoints(restoreRoot);
  for (const orphan of orphans) removeOrphanedCheckpoint(restoreRoot, orphan);
  return orphans.length;
}

// Re-exported for tests that need to assert on raw filesystem/predicate
// facts without duplicating the logic above.
export const internal = {
  isSymlinkPath,
  isRealNonSymlinkDirectory,
  regularFileSizeNoFollow,
  walkFiles,
  isValidCheckpointKeyFile,
  applyCheckpointState,
  captureAndCheckActiveCorrespondence,
};
