import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { type DeployLockRelease, acquireDeployLock as acquireSharedDeployLock } from "./deploy-lock";
import { applyHostOwnership } from "./host-ownership";

// The staged, atomic .env-orbit + secrets-directory commit/rollback
// transaction (issue #295 slice 1), ported from scripts/install.sh's
// `preflight_final_paths`, `prepare_rollback_area`, `rollback_transaction`,
// and `cleanup` (the EXIT trap). Guarantee numbers below cite
// docs/installer-guarantees.md, Part 1 / install.sh, and are re-asserted by
// name in src/lib/install-transaction.test.ts.
//
// This module is pure filesystem logic: no Docker, no network, no
// interactive prompts, and no knowledge of *what* content belongs at a
// managed path — the caller supplies staged content and decides when to
// commit. Asset fetching, image/digest resolution, OIDC discovery and
// configure.sh invocation are later slices (see
// docs/adr-notes/295-install-port-plan.md).
//
// Crash semantics are intentionally unchanged from Bash: SIGKILL cannot be
// trapped by either implementation, so a hard kill leaves the staging and
// rollback-backup evidence on disk for operator-driven recovery rather than
// an automatic resume. This module does not attempt to resume a
// transaction from a preserved staging directory; neither does install.sh.

/** Mode installer-guarantee #47/#48 requires for staging and rollback directories. */
export const SECURE_DIRECTORY_MODE = 0o700;

/** Mode installer-guarantee #53/#54 requires for staged secret-bearing files. */
export const SECURE_FILE_MODE = 0o600;

/** mktemp -d "./.orbit-install-staging.XXXXXX" prefix (install.sh:1398). */
export const STAGING_DIRECTORY_PREFIX = ".orbit-install-staging.";

/**
 * #1988 ruling Q: the copy of the originals is made under this name inside
 * `rollback/` and renamed `original` only once whole, so `rollback/original`,
 * where it exists, is whole. Nothing reads a folder under this name.
 */
export const PARTIAL_ORIGINAL_DIRECTORY = "original.partial";

/**
 * #2010: the completion sign, an empty file written in `rollback/` after the
 * rename of `original.partial` to `original` and before the first managed
 * path is written. A `rollback/original` with no sign beside it was made by
 * an older release (or stopped before the sign) and may be incomplete, so it
 * is never restored from.
 */
export const ORIGINAL_WHOLE_SIGN = "original.whole";

/**
 * #1990 L9a: the undo's own names in `rollback/`: the copy about to be renamed
 * onto a live path, and a live folder moved out of its way. Nothing reads them;
 * one left by a killed undo goes with the staging folder.
 */
const UNDO_COPY = "undo.copy";
const UNDO_REPLACED = "undo.replaced";

export interface BeginOptions {
  /** Test hook (#1988 ruling Q): runs after each managed path is copied, with the count copied so far. */
  afterPathCopied?: (copied: number) => void;
  /** Test hook (#2010): runs after the rename to rollback/original and the flush of rollback/, before the sign is written. */
  beforeSign?: () => void;
}

export type ManagedPathType = "file" | "directory";

export interface ManagedPath {
  /** POSIX-style path relative to the target directory, e.g. ".env-orbit". */
  path: string;
  type: ManagedPathType;
}

export type InstallTransactionRefusalCode =
  | "unsafe-final-type"
  | "unsafe-backup-source"
  | "staging-directory-unavailable"
  | "unsafe-keep-destination"
  | "locked";

/**
 * Thrown for every fail-closed refusal this module makes: a managed path
 * (or the parent of one being restored) is not the safe, non-symlink type
 * install.sh requires before it will touch the path.
 */
export class InstallTransactionRefusal extends Error {
  readonly code: InstallTransactionRefusalCode;
  readonly path?: string;

  constructor(message: string, code: InstallTransactionRefusalCode, path?: string) {
    super(message);
    this.name = "InstallTransactionRefusal";
    this.code = code;
    this.path = path;
  }
}

// --- cross-process lock (O1-R7/O1-R8) ---------------------------------------
//
// The one deploy lock (src/lib/deploy-lock.ts, #1210 D9), shared with
// `orbit configure` and the configuration migration: a concurrent
// install/update must fail fast rather than revert another writer's
// committed changes.
function acquireDeployLock(targetDir: string, operationLabel: string): DeployLockRelease {
  return acquireSharedDeployLock(targetDir, operationLabel, (message) => new InstallTransactionRefusal(message, "locked"));
}

export interface RollbackFailure {
  path: string;
  reason: "symlinked-parent" | "unsafe-parent" | "remove-failed" | "restore-failed" | "unsupported-type";
}

export interface RollbackResult {
  ok: boolean;
  failures: RollbackFailure[];
}

export interface DisposeResult {
  rollbackAttempted: boolean;
  rollbackSucceeded: boolean;
  stagingDirectoryRemoved: boolean;
  /** Set only when rollback or staging removal failed — the evidence path an operator must inspect. */
  preservedStagingDirectory?: string;
}

function existsAsAnyType(absolutePath: string): boolean {
  try {
    lstatSync(absolutePath);
    return true;
  } catch {
    return false;
  }
}

function isRegularNonSymlinkFile(absolutePath: string): boolean {
  try {
    return lstatSync(absolutePath).isFile();
  } catch {
    return false;
  }
}

function isRealNonSymlinkDirectory(absolutePath: string): boolean {
  try {
    return lstatSync(absolutePath).isDirectory();
  } catch {
    return false;
  }
}

function isSymlink(absolutePath: string): boolean {
  try {
    return lstatSync(absolutePath).isSymbolicLink();
  } catch {
    return false;
  }
}

function isSafeFinalType(absolutePath: string, type: ManagedPathType): boolean {
  return type === "file" ? isRegularNonSymlinkFile(absolutePath) : isRealNonSymlinkDirectory(absolutePath);
}

function describeType(type: ManagedPathType): string {
  return type === "file" ? "a regular file" : "a real directory";
}

// remove_target_path (install.sh:306-316): symlink or regular file -> rm -f;
// directory -> rm -rf; anything else that still exists -> rm -f.
function removeTargetPath(absolutePath: string): void {
  let stat;
  try {
    stat = lstatSync(absolutePath);
  } catch {
    return;
  }
  if (stat.isDirectory()) {
    rmSync(absolutePath, { recursive: true, force: true });
  } else {
    rmSync(absolutePath, { force: true });
  }
}

// cp -a equivalent for a single managed path: recursive, preserves mode and
// content exactly, and refuses (rather than silently dereferencing) any
// symlink or non-regular entry found underneath — install.sh's cp -a would
// otherwise happily copy through a symlink, but preflight has already
// guaranteed the managed path itself is safe, and this module makes the
// same guarantee recursively for defence in depth.
function copyPreservingMode(sourceAbsolute: string, destinationAbsolute: string): void {
  const stat = lstatSync(sourceAbsolute);
  if (stat.isSymbolicLink()) {
    throw new InstallTransactionRefusal(
      `Refusing to back up ${sourceAbsolute} because it is a symlink.`,
      "unsafe-backup-source",
      sourceAbsolute,
    );
  }
  if (stat.isDirectory()) {
    mkdirSync(destinationAbsolute);
    applyHostOwnership(destinationAbsolute);
    chmodSync(destinationAbsolute, stat.mode & 0o777);
    for (const entry of readdirSync(sourceAbsolute)) {
      copyPreservingMode(join(sourceAbsolute, entry), join(destinationAbsolute, entry));
    }
    return;
  }
  if (stat.isFile()) {
    copyFileSync(sourceAbsolute, destinationAbsolute);
    applyHostOwnership(destinationAbsolute);
    chmodSync(destinationAbsolute, stat.mode & 0o777);
    return;
  }
  throw new InstallTransactionRefusal(
    `Refusing to back up ${sourceAbsolute} because it is not a regular file or directory.`,
    "unsafe-backup-source",
    sourceAbsolute,
  );
}

/** fsync one file or folder (opened read-only; a folder's entries are flushed by its own fsync). */
function flushPath(absolutePath: string): void {
  const descriptor = openSync(absolutePath, constants.O_RDONLY);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** fsync every file and folder under `root`, `root` itself last. Links are never followed (the copy holds none). */
function flushTree(root: string): void {
  for (const entry of readdirSync(root)) {
    const absolute = join(root, entry);
    const stat = lstatSync(absolute);
    if (stat.isDirectory()) flushTree(absolute);
    else if (stat.isFile()) flushPath(absolute);
  }
  flushPath(root);
}

/**
 * Takes the sign off a staging folder's saved copy, flushed, so nothing is
 * restored from it any more (#1990 L9). Throws when it cannot.
 */
function removeSign(stagingDir: string): void {
  const rollbackDir = join(stagingDir, "rollback");
  if (!existsAsAnyType(rollbackDir)) return;
  rmSync(join(rollbackDir, ORIGINAL_WHOLE_SIGN), { force: true });
  flushPath(rollbackDir);
}

/**
 * #1990 L9c: the sign goes first, so a removal cut short never leaves a signed
 * copy with files missing. A sign that cannot be removed leaves the folder whole.
 */
function removeStagingDirectory(stagingDir: string): void {
  removeSign(stagingDir);
  rmSync(stagingDir, { recursive: true, force: true });
}

/** mkdir -p below `root`, handing each directory it creates to the host operator. */
function makeParentDirectories(root: string, directory: string): void {
  if (directory === root || existsAsAnyType(directory)) return;
  makeParentDirectories(root, dirname(directory));
  mkdirSync(directory);
  applyHostOwnership(directory);
}

/**
 * preflight_final_paths (install.sh:1345-1370): refuse before any mutation
 * if an existing final destination is not of its expected safe type.
 * Guarantee #46.
 */
export function preflightManagedPaths(targetDir: string, managedPaths: readonly ManagedPath[]): void {
  for (const managed of managedPaths) {
    const absolute = join(targetDir, managed.path);
    if (!existsAsAnyType(absolute)) continue;
    if (!isSafeFinalType(absolute, managed.type)) {
      throw new InstallTransactionRefusal(
        `Refusing to use ${managed.path} because it is not ${describeType(managed.type)}.`,
        "unsafe-final-type",
        managed.path,
      );
    }
  }
}

export class InstallTransaction {
  readonly targetDir: string;
  readonly stagingDir: string;
  readonly rollbackDir: string;
  readonly originalDir: string;

  private readonly managedPaths: readonly ManagedPath[];
  private readonly managedWasPresent = new Map<string, boolean>();
  private readonly createdDirectories: string[] = [];
  private active = false;
  private committed = false;
  private disposed = false;
  private releaseLock: DeployLockRelease = Object.assign(() => {}, { share: <T>(work: () => T): T => work() });

  private constructor(targetDir: string, stagingDir: string, managedPaths: readonly ManagedPath[]) {
    this.targetDir = targetDir;
    this.stagingDir = stagingDir;
    this.rollbackDir = join(stagingDir, "rollback");
    this.originalDir = join(this.rollbackDir, "original");
    this.managedPaths = managedPaths;
  }

  /**
   * Takes the deployment lock (O1-R7: a concurrent install/update must fail
   * fast rather than silently revert this run's committed changes, or have
   * its own reverted), then preflights every managed path (#46), creates
   * the private 0700 staging directory under the target (#48), and backs up
   * every currently-existing managed path into the rollback area (#47)
   * before marking the transaction active (#49) — mirrors
   * install.sh:1395-1439 in order, with the lock as the new first step.
   */
  static begin(targetDir: string, managedPaths: readonly ManagedPath[], options: BeginOptions = {}): InstallTransaction {
    const releaseLock = acquireDeployLock(targetDir, "orbit install/update");
    let stagingDir: string | undefined;
    try {
      preflightManagedPaths(targetDir, managedPaths);

      try {
        stagingDir = mkdtempSync(join(targetDir, STAGING_DIRECTORY_PREFIX));
      } catch (error) {
        throw new InstallTransactionRefusal(
          `Could not create a private staging directory: ${(error as Error).message}`,
          "staging-directory-unavailable",
        );
      }
      applyHostOwnership(stagingDir);
      chmodSync(stagingDir, SECURE_DIRECTORY_MODE);

      const transaction = new InstallTransaction(targetDir, stagingDir, managedPaths);
      transaction.releaseLock = releaseLock;
      transaction.prepareRollbackArea(options.afterPathCopied, options.beforeSign);
      transaction.active = true;
      return transaction;
    } catch (error) {
      // #1988 ruling Q: nothing was written to a managed path yet, so a
      // failure inside the start (a refused copy source, any error) removes
      // the staging folder it made before the lock is released; left
      // behind, it would read as an interrupted copy.
      if (stagingDir !== undefined) {
        try {
          removeStagingDirectory(stagingDir);
        } catch {
          /* the refusal below still names the cause */
        }
      }
      releaseLock();
      throw error;
    }
  }

  // prepare_rollback_area (install.sh:1372-1393). #1988 ruling Q: the copy
  // is made in rollback/original.partial; after the last managed path every
  // file and folder copied is flushed, the folder is renamed
  // rollback/original by one rename, and rollback/ is flushed. Only then is
  // the transaction active and the first file written, so a path missing
  // from rollback/original was missing before. #2010: then the sign
  // rollback/original.whole is created (empty, mode 600, owned as the folder
  // beside it), flushed, and rollback/ flushed again, so a copy is trusted
  // only with its sign.
  private prepareRollbackArea(afterPathCopied?: (copied: number) => void, beforeSign?: () => void): void {
    const partialDir = join(this.rollbackDir, PARTIAL_ORIGINAL_DIRECTORY);
    mkdirSync(this.rollbackDir);
    applyHostOwnership(this.rollbackDir);
    chmodSync(this.rollbackDir, SECURE_DIRECTORY_MODE);
    mkdirSync(partialDir);
    applyHostOwnership(partialDir);
    chmodSync(partialDir, SECURE_DIRECTORY_MODE);

    let copied = 0;
    for (const managed of this.managedPaths) {
      const absolute = join(this.targetDir, managed.path);
      const present = existsAsAnyType(absolute);
      this.managedWasPresent.set(managed.path, present);
      if (!present) continue;

      const backupPath = join(partialDir, managed.path);
      const backupParent = dirname(backupPath);
      makeParentDirectories(partialDir, backupParent);
      chmodSync(backupParent, SECURE_DIRECTORY_MODE);
      copyPreservingMode(absolute, backupPath);
      copied += 1;
      afterPathCopied?.(copied);
    }

    flushTree(partialDir);
    renameSync(partialDir, this.originalDir);
    flushPath(this.rollbackDir);

    beforeSign?.();
    const sign = join(this.rollbackDir, ORIGINAL_WHOLE_SIGN);
    const descriptor = openSync(sign, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, SECURE_FILE_MODE);
    try {
      fchmodSync(descriptor, SECURE_FILE_MODE);
    } finally {
      closeSync(descriptor);
    }
    applyHostOwnership(sign);
    flushPath(sign);
    flushPath(this.rollbackDir);
  }

  private requireActive(): void {
    if (!this.active || this.committed) {
      throw new Error("InstallTransaction: no active, uncommitted transaction.");
    }
  }

  /** Absolute path for staged content, creating parent directories as needed. */
  stagingPathFor(relativePath: string): string {
    const absolute = join(this.stagingDir, relativePath);
    makeParentDirectories(this.stagingDir, dirname(absolute));
    return absolute;
  }

  /**
   * Runs work done on this transaction's own behalf -- the configure engine
   * and the configuration migration, in this process (#1212) -- under the
   * deploy lock this transaction already holds, so their own acquire of it
   * does not refuse.
   */
  shareLock<T>(work: () => T): T {
    return this.releaseLock.share(work);
  }

  /**
   * Writes staged content with its permissions forced before any byte is
   * written (guarantee #53/#54's "never briefly world-readable" discipline,
   * ported from configure.sh/install.sh's mktemp+chmod-before-write+mv
   * pattern) — the caller commits it into place with commitMove.
   */
  writeStagedFile(relativePath: string, content: string | Buffer, mode: number = SECURE_FILE_MODE): string {
    this.requireActive();
    const absolute = this.stagingPathFor(relativePath);
    const descriptor = openSync(absolute, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, mode);
    try {
      applyHostOwnership(absolute);
      fchmodSync(descriptor, mode);
      writeSync(descriptor, typeof content === "string" ? Buffer.from(content, "utf8") : content);
    } finally {
      closeSync(descriptor);
    }
    return absolute;
  }

  /**
   * Moves a staged path onto its final destination via rename — never
   * copy (#52/#54) — after a TOCTOU re-check of the final destination's
   * type immediately before mutation (#51).
   */
  commitMove(relativePath: string, type: ManagedPathType): void {
    this.requireActive();
    const finalAbsolute = join(this.targetDir, relativePath);
    const stagedAbsolute = join(this.stagingDir, relativePath);

    if (existsAsAnyType(finalAbsolute) && !isSafeFinalType(finalAbsolute, type)) {
      throw new InstallTransactionRefusal(
        `Refusing to overwrite ${relativePath} because it is not ${describeType(type)}.`,
        "unsafe-final-type",
        relativePath,
      );
    }
    renameSync(stagedAbsolute, finalAbsolute);
  }

  /**
   * Ensures a managed directory exists at the final destination, creating
   * it (and recording it as newly created, so only this invocation's own
   * directories are ever removed on rollback — #10) if absent.
   */
  ensureManagedDirectory(relativePath: string): void {
    this.requireActive();
    const absolute = join(this.targetDir, relativePath);
    if (existsAsAnyType(absolute)) {
      if (!isRealNonSymlinkDirectory(absolute)) {
        throw new InstallTransactionRefusal(
          `Refusing to install into ${relativePath} because it is not a real directory.`,
          "unsafe-final-type",
          relativePath,
        );
      }
      return;
    }
    mkdirSync(absolute);
    this.createdDirectories.push(relativePath);
    applyHostOwnership(absolute);
  }

  /**
   * Marks the transaction committed: dispose() will no longer roll back
   * (#56). Also records the commit in the staging directory itself
   * (install.sh:1569-1582, issue #383 finding 2): if the host dies during
   * the post-commit image-pull/health-wait phase, the surviving staging
   * directory would otherwise be indistinguishable from an interrupted
   * transaction, and repair.sh's restore-transaction would silently revert
   * a successful install. repair.sh refuses when this marker is present.
   */
  commit(options: { keepOriginalsAt?: string; afterMarkerWritten?: () => void } = {}): void {
    this.requireActive();
    const keepAt = options.keepOriginalsAt;
    const keptAbsolute = keepAt === undefined ? undefined : this.checkKeepDestination(keepAt);
    // #1985 decision 4: on an update the previous managed files are kept,
    // by one rename within the folder, as part of the commit. The commit
    // point comes first: the marker is written, then the copy is moved. So
    // every kill point leaves either an uncommitted transaction with its
    // rollback copy still in staging, or a committed one (marker written;
    // the copy in staging or already at its destination). A refusal before
    // the marker, or a failed rename (the marker removed again), throws with
    // nothing marked committed, so dispose() rolls back once, from the copy
    // still in place, and nothing has changed.
    const marker = join(this.stagingDir, "committed");
    try {
      writeFileSync(marker, "");
      applyHostOwnership(marker);
    } catch (error) {
      rmSync(marker, { force: true });
      throw error;
    }
    // #1988 (note 73076): the test stop point inside the commit, after the
    // commit point and before the copy is moved.
    options.afterMarkerWritten?.();
    if (keptAbsolute !== undefined) {
      try {
        renameSync(this.originalDir, keptAbsolute);
      } catch (error) {
        rmSync(marker, { force: true });
        // EXDEV: the destination is on another filesystem or mount, one that
        // appeared after install.sh's host check refused such a folder (#2007).
        // Any other cause keeps the plain wording.
        const crossDevice = (error as NodeJS.ErrnoException | null)?.code === "EXDEV";
        const cause = crossDevice ? " because it is on a different disk or mount from the folder" : "";
        throw new InstallTransactionRefusal(
          `The previous files could not be kept at ${keepAt}${cause}; nothing was changed.`,
          "unsafe-keep-destination",
          keepAt,
        );
      }
    }
    this.committed = true;
  }

  /**
   * The destination for the kept files: relative to the folder, no `..`,
   * not existing, and every directory from the folder down to its parent a
   * real directory (no symlink can carry the copy out of the folder). The
   * parent is never created here.
   */
  private checkKeepDestination(keepAt: string): string {
    const refuse = (why: string): never => {
      throw new InstallTransactionRefusal(`The previous files cannot be kept at ${keepAt}: ${why}; nothing was changed.`, "unsafe-keep-destination", keepAt);
    };
    if (keepAt === "" || keepAt.startsWith("/") || /[\u0000-\u001f\u007f\\]/u.test(keepAt)) refuse("it must be a path inside the folder");
    const parts = keepAt.split("/");
    if (parts.some((part) => part === "" || part === "." || part === "..")) refuse("it must be a plain path inside the folder");
    let current = this.targetDir;
    for (const part of parts.slice(0, -1)) {
      current = join(current, part);
      if (!isRealNonSymlinkDirectory(current)) refuse("its parent is not a real directory inside the folder");
    }
    const absolute = join(this.targetDir, keepAt);
    if (existsAsAnyType(absolute)) refuse("it already exists");
    if (!isRealNonSymlinkDirectory(this.originalDir)) refuse("the rollback copy is missing");
    return absolute;
  }

  /**
   * #1990 L9a/L9b: copy, flush, atomic rename. `saved` is copied beside
   * rollback/original and the copy renamed onto `live`, so the signed copy
   * keeps every path until the staging folder goes. When it cannot be copied
   * (a full disk) `saved` itself is moved, once the sign is off. A file is
   * replaced by the one rename; a folder cannot be, so the live one is moved
   * aside first. A run killed between those two renames leaves `live` missing,
   * with the ready copy in rollback/. Returns why it failed, if it did.
   */
  private putBack(saved: string, live: string): "remove-failed" | "restore-failed" | undefined {
    const copy = join(this.rollbackDir, UNDO_COPY);
    const replaced = join(this.rollbackDir, UNDO_REPLACED);
    const clear = (path: string): void => {
      try {
        removeTargetPath(path);
      } catch {
        /* it goes with the staging folder */
      }
    };

    let ready = copy;
    try {
      removeTargetPath(copy);
      copyPreservingMode(saved, copy);
      if (isRealNonSymlinkDirectory(copy)) flushTree(copy);
      else flushPath(copy);
      flushPath(this.rollbackDir);
    } catch {
      clear(copy);
      try {
        removeSign(this.stagingDir);
      } catch {
        return "restore-failed";
      }
      // Already moved by an earlier undo of this run: the live path stays.
      if (!existsAsAnyType(saved)) return "restore-failed";
      ready = saved;
    }

    const moveAside = existsAsAnyType(live) && (isRealNonSymlinkDirectory(live) || isRealNonSymlinkDirectory(ready));
    if (moveAside) {
      try {
        removeTargetPath(replaced);
        renameSync(live, replaced);
      } catch {
        clear(copy);
        return "remove-failed";
      }
    }
    try {
      renameSync(ready, live);
      flushPath(dirname(live));
    } catch {
      if (moveAside && !existsAsAnyType(live)) {
        try {
          renameSync(replaced, live);
        } catch {
          /* it stays in rollback/ */
        }
      }
      clear(copy);
      return "restore-failed";
    }
    clear(replaced);
    return undefined;
  }

  /**
   * rollback_transaction (install.sh:318-386): remove paths that did not
   * exist before the transaction (reverse order, refusing to follow a
   * symlinked parent — #8), put every backed-up path back from a copy of the
   * saved one, by a same-filesystem rename (forward order — #9), then remove only the
   * directories this invocation created, and only if now empty (#10).
   * Never throws; failures are reported so the caller can decide whether to
   * preserve staging evidence, mirroring cleanup()'s own handling.
   */
  rollback(): RollbackResult {
    const failures: RollbackFailure[] = [];

    for (let index = this.managedPaths.length - 1; index >= 0; index -= 1) {
      const managed = this.managedPaths[index];
      if (this.managedWasPresent.get(managed.path)) continue;
      const parent = dirname(managed.path);
      if (parent !== "." && isSymlink(join(this.targetDir, parent))) {
        failures.push({ path: managed.path, reason: "symlinked-parent" });
        continue;
      }
      try {
        removeTargetPath(join(this.targetDir, managed.path));
      } catch {
        failures.push({ path: managed.path, reason: "remove-failed" });
      }
    }

    for (const managed of this.managedPaths) {
      if (!this.managedWasPresent.get(managed.path)) continue;
      const absolute = join(this.targetDir, managed.path);
      const parent = dirname(managed.path);
      if (parent !== "." && !isRealNonSymlinkDirectory(join(this.targetDir, parent))) {
        failures.push({ path: managed.path, reason: "unsafe-parent" });
        continue;
      }
      const reason = this.putBack(join(this.originalDir, managed.path), absolute);
      if (reason !== undefined) failures.push({ path: managed.path, reason });
    }

    for (let index = this.createdDirectories.length - 1; index >= 0; index -= 1) {
      const relativePath = this.createdDirectories[index];
      const absolute = join(this.targetDir, relativePath);
      if (!existsAsAnyType(absolute)) continue;
      const stat = lstatSync(absolute);
      if (stat.isDirectory()) {
        try {
          rmdirSync(absolute);
        } catch {
          failures.push({ path: relativePath, reason: "remove-failed" });
        }
      } else if (stat.isSymbolicLink() || stat.isFile()) {
        try {
          rmSync(absolute, { force: true });
        } catch {
          failures.push({ path: relativePath, reason: "remove-failed" });
        }
      } else {
        failures.push({ path: relativePath, reason: "unsupported-type" });
      }
    }

    const ok = failures.length === 0;
    if (ok) this.active = false;
    return { ok, failures };
  }

  /**
   * cleanup (install.sh:388-406, the EXIT trap): rolls back an uncommitted
   * active transaction; if rollback fails, preserves the staging directory
   * and reports its path instead of deleting recovery evidence. Idempotent.
   */
  dispose(): DisposeResult {
    if (this.disposed) {
      return { rollbackAttempted: false, rollbackSucceeded: true, stagingDirectoryRemoved: true };
    }
    this.disposed = true;

    try {
      let rollbackAttempted = false;
      let rollbackSucceeded = true;
      if (this.active && !this.committed) {
        rollbackAttempted = true;
        rollbackSucceeded = this.rollback().ok;
      }

      if (!rollbackSucceeded) {
        return {
          rollbackAttempted,
          rollbackSucceeded,
          stagingDirectoryRemoved: false,
          preservedStagingDirectory: this.stagingDir,
        };
      }

      try {
        removeStagingDirectory(this.stagingDir);
        return { rollbackAttempted, rollbackSucceeded, stagingDirectoryRemoved: true };
      } catch {
        return {
          rollbackAttempted,
          rollbackSucceeded,
          stagingDirectoryRemoved: false,
          preservedStagingDirectory: this.stagingDir,
        };
      }
    } finally {
      // Always releases, success or failure (O1-R7) — the lock taken in
      // begin() must never outlive this transaction, or every later
      // install/update against this deployment fails until someone notices
      // and removes the lock file by hand.
      this.releaseLock();
    }
  }

  /** True once begin() has run and neither commit() nor a successful rollback() has. */
  isActive(): boolean {
    return this.active && !this.committed;
  }

  /** True after commit(). */
  isCommitted(): boolean {
    return this.committed;
  }
}

// Re-exported for tests that need to assert on raw filesystem facts without
// duplicating the predicate logic above.
export const internal = {
  existsAsAnyType,
  isRegularNonSymlinkFile,
  isRealNonSymlinkDirectory,
  isSymlink,
  isSafeFinalType,
  removeTargetPath,
};
