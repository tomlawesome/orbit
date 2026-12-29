import { chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { type ConfigurationMigrationTarget, MIGRATION_MANAGED_KEYS, runConfigurationMigration, runConfigurationPreflight } from "./configuration-migration";
import {
  ConfigureEngineRefusal,
  type GuidedInitInput,
  applyGuidedInit,
  applySetOidcSecret,
  environmentHasAppliedStamp,
  runConfigureApply,
  setDeploymentProfile,
  readScannerMemoryLimit,
  readScannerMode,
  setScannerMode,
  syncScannerOverlay,
} from "./configure-engine";
import {
  DEPLOYMENT_ASSETS,
  DEPLOYMENT_ASSET_FILE_MODE,
  DEPLOYMENT_FILE_LIST,
  ENVIRONMENT_FILE,
  SECRETS_DIRECTORY,
  buildManagedPaths,
  deploymentAssetFileMode,
  deriveAssetDirectories,
  renderDeploymentFileList,
} from "./deployment-assets";
import {
  type DeploymentProfile,
  type LocalAiCapacity,
  type ProfileWizardResult,
  type ScannerChoice,
  chooseConfiguration,
  chooseDeploymentProfile,
  checkLocalAiCapacity,
  configureServicesName,
  currentDeploymentProfile,
  prepareLocalAiModel,
  resolveNonInteractiveProfileSelection,
  droppedProfileServices,
  installedIdentity,
  resolveNonInteractiveScannerSelection,
  updateIdentityLines,
} from "./deployment-profile";
import { readinessReport } from "./deployment-readiness";
import {
  type DatabaseVolumeSafetyState,
  DatabaseVolumeSafetyRefusal,
  type PostgresPasswordFacts,
  verifyDatabaseVolumeSafety,
} from "./database-volume-safety";
import { type EngineEvent, defaultFailureAction, defaultFailureReason } from "./engine-event";
import { missingConfigurationFields, missingGuidedFields, missingRequiredFields, noninteractiveConfigurationGuidance } from "./guided-configuration";
import { type HostFacts, hostFactsVolumeAdapter } from "./host-facts";
import { type InstallTerminal, InstallPromptStop, declined, selectChoice } from "./install-terminal";
import { InstallTransaction, InstallTransactionRefusal } from "./install-transaction";
import { LAUNCHER_CONFIG_TREE_ENV, takeHandedInConfiguration, treeHoldsConfiguration, treeHoldsOnlySecrets } from "./launcher-config-tree";
import { verifyOidcDiscovery } from "./oidc-discovery";
import {
  COMPOSE_FILE,
  ComposeProjectNameRefusal,
  TargetValidationRefusal,
  deriveComposeProjectName,
  readEnvironmentValue,
  validateTarget,
} from "./target-identity";

// The install/update engine (#1212): the one TypeScript implementation of
// install.sh's file transaction, run as a disposable one-off from the image
// the bootstrap shell just resolved and verified.
//
// Three phases, two owners (build note F1). scripts/install.sh does what
// touches Docker or the network before an image exists -- tool checks, the
// release manifest and its signatures, the pull, the label reads, the Docker
// facts this engine needs (F3) -- then runs this engine once, then starts
// Compose and waits for readiness. This module does everything between:
// target validation, the install/update choice and the profile wizard on the
// operator's terminal (F4), database-volume safety from the shell's facts,
// copying the deployment assets out of its own image (F2), guided
// configuration, the configuration migration, OIDC discovery (F5), and the
// two-phase stage-then-switch file transaction whose commit marker is the
// switch (F8). It never touches Docker (#295): everything it needs from
// Docker arrives as data, and everything Docker must do afterwards it hands
// back to the shell as an outcome (src/cli/orbit.ts writes it for
// install.sh to read).
//
// Before the commit every failure, and SIGINT/SIGTERM (runInterruptCleanups
// below), rolls the transaction back; a configuration-failure first hands
// the launcher its config tree (onConfigurationFailure, #1225). A failure's
// own terminal `failed` event is the shell's to emit (docs/engine-events.md);
// this module emits the progress events only. A leftover staging directory
// from a hard kill is never rolled back by a later run: validateTarget
// refuses it, beside an otherwise empty target for the operator to remove
// (#383) and beside a deployment for repair.sh to restore or the operator to
// remove, so a rerun never stages over a half-updated tree.

export interface InstallContext {
  /** The deployment directory, as the engine sees it (/orbit-deploy). */
  targetDir: string;
  /** `--install`/`--update`, or undefined to choose (the menu on a terminal, else from the target). */
  requestedAction: "install" | "update" | undefined;
  /** install.sh --plain: no menu, no profile wizard and no staged guided install. */
  plainMode: boolean;
  /** install.sh had a controlling terminal and passed it through (`docker run -t`). */
  interactive: boolean;
  /** The digest-pinned reference the shell resolved and verified (ORBIT_IMAGE). */
  resolvedReference: string;
  /** ORBIT_CHANNEL, shown on an update's identity line. */
  channel: string;
  /** COMPOSE_PROJECT_NAME from the shell's environment, if any. */
  requestedComposeProjectName?: string;
  /** ORBIT_INSTALL_PROFILE from the launcher (#1504); read whenever the profile wizard is not shown (no terminal, --plain, or an action named on the command line). On a fresh install it picks the profile (standard when unset). On an update, unset keeps the existing profile; a requestable value changes a standard or processing deployment and is refused over a local-model one (resolveNonInteractiveProfileSelection). */
  requestedProfile?: string;
  /** ORBIT_INSTALL_SCANNER (#1170): `on` or `off`, read on the same terms as requestedProfile (no wizard) but only acted on for a fresh install; on an update it is ignored with a notice and the existing scanner setting is kept. */
  requestedScanner?: string;
  /** ORBIT_INSTALL_FOLDER_MOVED (#1576): `recreate` accepts making the containers again from this folder when they were made in a folder that is gone; ignored with no finding. */
  requestedFolderMoved?: string;
  facts: HostFacts;
  /** Where this image keeps its deployment assets (/opt/orbit/deploy, ADR-0019). */
  assetsRoot: string;
  /** ORBIT_LAUNCHER_CONFIG_TREE as mounted: the launcher's tree, which may hand in a configuration (#1519). */
  launcherConfigTree?: string;
  /**
   * `--plan` (#1984): an update's plan stage. Every check before the first
   * write runs as on a full run, the review screen included on a terminal,
   * then the run ends with an InstallOutcomePlan and stages nothing. Handed
   * configureProfile or configureScanner (#2001), it is a Configure's plan.
   */
  planOnly?: boolean;
  /**
   * `--choose` (#2001): the first run of an action the menu or auto-detect
   * chooses. An update chosen (Configure included) ends just before the
   * review with an InstallOutcomeChoice: the menu, the read-only checks and
   * Configure's questions run, nothing is reviewed, asked or staged. An
   * install chosen carries on in this run.
   */
  chooseOnly?: boolean;
  /**
   * `--planned` (#1984): the apply run after a passed plan. The review was
   * answered in the plan run, so it is not shown again; the plan's other
   * choices come in the requests above.
   */
  planned?: boolean;
  /** Where the update's backup goes, as a host path (ORBIT_INSTALL_BACKUP_DIR from install.sh); `backups/` in the folder when unset. */
  backupDir?: string;
  /** The backup's room, as install.sh measured it before the plan run (#1986): shown on the review screen's backup row. */
  backupRoom?: BackupRoom;
  /** The launcher's machine-prompt run (ORBIT_CONFIGURE_PROMPTS=machine). A plan run has no pipe, but the update's apply run is then given one to ask over (#1984 review). */
  machinePrompts?: boolean;
  /** With `planned`: what the plan run saw (#1984 review). The apply run refuses before its first write when any of it differs now. */
  plannedFacts?: { fromVersion: string; fromDigest: string; toDigest: string; folder: string; fromProfile: DeploymentProfile; fromScanner: ScannerChoice };
  /**
   * With `planned` (#1985 decision 4): ORBIT_INSTALL_UPDATE_FILES_DIR, where
   * the commit keeps the previous managed files, relative to the folder
   * (`orbit-install-backups/<stamp>/files`). Unset, the commit releases them.
   */
  updateFilesDir?: string;
  /**
   * #1988 (note 72943): the plan run of an update that resumes an
   * interrupted one (ORBIT_INSTALL_RESUME_*, from install.sh's reading of the
   * update record). The review is the resume's: the release that update was
   * leaving, the backup it took and when, and "Carry on with the update?".
   */
  resume?: { fromVersion: string; fromDigest: string; backupPath: string; backupTakenAt: Date; backupZone?: string };
  /**
   * #2028: ORBIT_INSTALL_FORWARD=1, install.sh's forward run (the new release
   * installed fresh over an unfinished update with no way back). The plan
   * run passes over every staging entry and its review shows the forward
   * lines and asks nothing (install.sh asks, once); the apply run passes over
   * the "do not start" guard. Nothing else changes.
   */
  forward?: boolean;
  /** #1988: with `planOnly`, the staging folder install.sh read (a resume's own, or ruling Q's unfinished copy): left as it is, not refused. */
  planStaging?: string;
  /**
   * With `planOnly` or `planned` (#1998, #2001): ORBIT_INSTALL_CONFIGURE_PROFILE,
   * the profile a Configure chose in the choosing run. Selects the profile on
   * the update, a local-model deployment included (the person chose it at the
   * terminal); written by the existing profile change. src/cli/orbit.ts
   * refuses it anywhere else.
   */
  configureProfile?: "standard" | "processing";
  /** With `planOnly` or `planned` (#1998, #2001): ORBIT_INSTALL_CONFIGURE_SCANNER, applied as an install's scanner answer is. */
  configureScanner?: ScannerChoice;
  /**
   * ORBIT_INSTALL_DATABASE_DOWN=1 (#1998): install.sh found the database not
   * running before this run. An update chosen at the menu is refused for it
   * by install.sh right after the choosing run; Configure is refused here,
   * right after it is chosen and before any question.
   */
  databaseDown?: boolean;
}

/** What a guided configuration step needs answered: the configure engine's own sources, in its own order (src/cli/orbit.ts). */
export interface ConfigurationAnswers {
  /** `configure.sh --init`'s answers; the hint is the deployment's existing sign-in mode. Throws to refuse or cancel. */
  guidedInit(authModeHint: "local" | "oidc" | undefined): GuidedInitInput;
  /** `configure.sh --set-oidc-secret`'s secret. Throws to refuse or cancel. */
  oidcSecret(): string;
}

export interface InstallDependencies {
  /** Required when context.interactive. */
  terminal?: InstallTerminal;
  answers: ConfigurationAnswers;
  /** The OIDC discovery transport (the global fetch in production). */
  fetchImpl?: typeof fetch;
  capacity?: (deployDir: string) => LocalAiCapacity;
  /** The configure engine's own advisory lines, printed as configure.sh printed them. */
  say?: (line: string) => void;
  /** One-line notices for stderr (a handed-in configuration ignored, #1519). */
  notice?: (line: string) => void;
  /**
   * Called once on a failure whose reason is configuration-failure, before
   * anything is rolled back: the launcher's configure tree is handed over
   * here (#1225, launcher-config-tree.ts).
   */
  onConfigurationFailure?: () => void;
  /** Test hook: runs right after InstallTransaction.begin, before the first write (ORBIT_INSTALL_TEST_HARD_INTERRUPT_STAGE). */
  afterTransactionBegun?: () => void;
  /** Test hook: runs right after the transaction commits, before the outcome is returned (ORBIT_INSTALL_TEST_HARD_INTERRUPT_STAGE=transaction-committed). */
  afterTransactionCommitted?: () => void;
  /** Test hook (#1988 ruling Q): runs inside the copy of the originals, after each managed path is copied (ORBIT_INSTALL_TEST_STOP_IN_COPY). */
  afterPathCopied?: (copied: number) => void;
  /** Test hook (#2010): runs between the rename to rollback/original and its sign (ORBIT_INSTALL_TEST_STOP_BEFORE_SIGN). */
  beforeSign?: () => void;
  /** Test hook (#1988, note 73076): runs inside the commit, after its `committed` marker is written and before the previous files are moved (ORBIT_INSTALL_TEST_HARD_INTERRUPT_STAGE=commit-marker-written). */
  afterCommitMarkerWritten?: () => void;
}

export type OnEvent = (event: EngineEvent) => void;

export interface InstallOutcomeOk {
  status: "ok";
  plan?: false;
  choice?: false;
  /** install.sh's target_was_empty: a fresh install, whose failed first start is torn down. */
  fresh: boolean;
  selectedProfile: DeploymentProfile;
  /** Guarantee #20: the separately confirmed model download. */
  modelPullRequested: boolean;
  /** The private scanner as the committed .env-orbit sets it (#1170): off only for DOCUMENT_SCAN_MODE=disabled. */
  scanner: ScannerChoice;
  /** The pre-existing database volume this update attached to, for the shell's re-check before Compose (#17). */
  databaseVolume: string | undefined;
  /** #1576: the update makes the containers again from this folder (they were made in a folder that is gone). */
  recreate: boolean;
  /** Optional services a profile change dropped, which install.sh stops and removes after `up` (#1542); absent when none. */
  droppedServices?: string[];
}

export interface InstallOutcomeFailed {
  status: "failed";
  phase: string;
  component: string;
  reason: string;
  action: string;
  message: string;
  /** Remediation lines printed before the refusal (guarantee #24), and the rollback-incomplete line. */
  guidance?: string[];
}

/** The operator stopped (130), the terminal closed (1), or an answer was refused (2); nothing was changed. */
export interface InstallOutcomeStopped {
  status: "stopped";
  exitCode: 130 | 1 | 2;
  message: string;
}

/** The Repair choice: signposted, never run (#533); exit 3. */
export interface InstallOutcomeRepair {
  status: "repair";
}

/** A passed plan (#1984): what the update would act on, and the choices made at the review; nothing was changed. */
export interface InstallOutcomePlan {
  status: "ok";
  plan: true;
  choice?: false;
  action: "update";
  /** #1998: the plan of a Configure chosen at the menu; profile and scanner hold its answers. */
  configure?: true;
  profile: DeploymentProfile;
  scanner: ScannerChoice;
  /** The installed release (`none` for a value .env-orbit does not record). */
  fromVersion: string;
  fromDigest: string;
  /** The deployment's profile and scanner as the plan saw them, before any Configure answer (#1998 review). */
  fromProfile: DeploymentProfile;
  fromScanner: ScannerChoice;
  /** The release this update installs. */
  toVersion: string;
  toDigest: string;
  /** The deployment folder's physical host path: the one folder the update acts on. */
  folder: string;
  backupDir: string;
  databaseVolume: string | undefined;
  /** The folder-moved choice (#1576), for the apply run's ORBIT_INSTALL_FOLDER_MOVED. */
  recreate: boolean;
  /**
   * The required settings the apply run will ask for (names only, never
   * values): the guided fields and OIDC_CLIENT_SECRET the live folder's
   * readiness report names as missing. install.sh gives the apply run the
   * terminal only when this is not empty.
   */
  missingConfig: string[];
}

/**
 * A choosing run's update (#2001): what the menu or auto-detect chose, before
 * any review; no plan and no plan facts, nothing was changed. install.sh goes
 * on as for `--update` (measure, room check, plan run) with these.
 */
export interface InstallOutcomeChoice {
  status: "ok";
  choice: true;
  plan?: false;
  action: "update";
  /** The folder-moved choice (#1576), for the plan run's ORBIT_INSTALL_FOLDER_MOVED. */
  recreate: boolean;
  /** #1998: Configure was chosen; profile and scanner hold its answers, for the plan and apply runs. */
  configure?: true;
  profile?: DeploymentProfile;
  scanner?: ScannerChoice;
}

export type InstallOutcome = InstallOutcomeOk | InstallOutcomePlan | InstallOutcomeChoice | InstallOutcomeFailed | InstallOutcomeStopped | InstallOutcomeRepair;

/**
 * The scanner choice applied to a deployment (#1170): `off` writes
 * DOCUMENT_SCAN_MODE=disabled and the overlay; `on` writes required only when
 * the file says disabled (a handed-in or earlier choice being reversed), so a
 * default install gains no new line; no choice keeps the file's own mode.
 * Every path ends with the overlay in step with the mode.
 */
function applyScannerChoice(targetDir: string, choice: ScannerChoice | undefined): void {
  if (choice === "off" || (choice === "on" && readScannerMode(targetDir) === "off")) {
    setScannerMode(targetDir, choice);
    return;
  }
  syncScannerOverlay(targetDir);
}

/** #1998: the one line Configure writes before its questions. */
export const CONFIGURE_INTRO =
  "Configure changes this Orbit's optional services and document scanner. It runs as an update: Orbit stops for a few minutes and a backup is taken first.";
const CONFIGURE_NOTHING_TO_CHANGE = "Nothing to change: this Orbit already has these choices. Nothing was changed.";
const CONFIGURE_NOT_A_PLAN_RUN =
  "Configure runs through scripts/install.sh, which takes the backup first; run it at a terminal and choose Configure. Nothing was changed.";
/** #1985 decision 2: the same words as install.sh's refuse_update_database_down. */
const UPDATE_DATABASE_DOWN =
  "Orbit's database is not running, so the update cannot take its backup. Start Orbit from this folder (or run Repair), then run the update again.";

export const REPAIR_SIGNPOST =
  'Orbit installer: repair_unavailable; this installer does not perform repair. Run "bash scripts/repair.sh --check" from this directory to diagnose, then "--plan" to see what it would do. No deployment files or services were changed.';

// --- interruption -----------------------------------------------------------

const interruptCleanups = new Set<() => void>();

/**
 * Rolls back whatever this process has in flight -- the transaction, the
 * scratch directory -- for a SIGINT/SIGTERM handler that is about to exit.
 * A signal does not unwind try/finally, so the CLI calls this first.
 */
export function runInterruptCleanups(): void {
  for (const cleanup of [...interruptCleanups].reverse()) {
    try {
      cleanup();
    } catch {
      /* best effort: the next cleanup still runs */
    }
  }
  interruptCleanups.clear();
}

// --- helpers ------------------------------------------------------------------

function isRegularNonSymlinkFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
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

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function readPostgresPasswordFacts(targetDir: string, secretsDirectoryName: string): PostgresPasswordFacts {
  const path = join(targetDir, secretsDirectoryName, "postgres-password");
  return { isRegularNonSymlinkFile: isRegularNonSymlinkFile(path), mode: isRegularNonSymlinkFile(path) ? lstatSync(path).mode & 0o777 : null };
}

/**
 * verify_database_password_preserved (guarantee #19): once this run has
 * attached to a proven pre-existing volume, the live `postgres-password`
 * must still be mode 600 and byte-identical to the transaction's backup.
 */
function verifyDatabasePasswordPreserved(transaction: InstallTransaction, targetDir: string, databaseVolumeSeen: boolean): boolean {
  if (!databaseVolumeSeen) return true;
  const live = join(targetDir, SECRETS_DIRECTORY, "postgres-password");
  const backup = join(transaction.originalDir, SECRETS_DIRECTORY, "postgres-password");
  // One O_NOFOLLOW descriptor: the mode check and the read see the same file.
  let descriptor: number;
  try {
    descriptor = openSync(live, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return false;
  }
  try {
    if ((fstatSync(descriptor).mode & 0o777) !== 0o600) return false;
    return readFileSync(descriptor).equals(readFileSync(backup));
  } catch {
    return false;
  } finally {
    closeSync(descriptor);
  }
}

function stageSecretsDirectoryTree(transaction: InstallTransaction, sourceDir: string, relativeDir: string): void {
  for (const entry of readdirSync(sourceDir)) {
    const sourcePath = join(sourceDir, entry);
    // One O_NOFOLLOW descriptor per entry: the type probe and the read see the same file.
    let descriptor: number;
    try {
      descriptor = openSync(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      continue;
    }
    try {
      const stat = fstatSync(descriptor);
      if (!stat.isFile()) continue;
      transaction.writeStagedFile(join(relativeDir, entry), readFileSync(descriptor), stat.mode & 0o777);
    } finally {
      closeSync(descriptor);
    }
  }
  chmodSync(join(transaction.stagingDir, relativeDir), 0o700);
}

/**
 * The persisted image lines (guarantees #53-54): the resolved digest at the
 * first ORBIT_IMAGE line, every later duplicate dropped, appended when
 * absent; and the same for ORBIT_PREVIOUS_IMAGE when a previous image is
 * given, every occurrence dropped when it is not. Written through the
 * transaction, never in place.
 */
function withResolvedImage(
  content: string,
  resolvedReference: string,
  // The image orbit-app runs now, kept beside the new one so the next run can tell a committed update that stopped before compose up from a foreign deployment.
  previousImage: string | undefined,
): string {
  const replacements: [prefix: string, line: string | undefined][] = [
    ["ORBIT_IMAGE=", `ORBIT_IMAGE=${resolvedReference}`],
    ["ORBIT_PREVIOUS_IMAGE=", previousImage === undefined ? undefined : `ORBIT_PREVIOUS_IMAGE=${previousImage}`],
  ];
  const lines = content.split("\n");
  const trailingNewline = content.endsWith("\n");
  if (trailingNewline) lines.pop();
  const written = new Set<string>();
  const rewritten: string[] = [];
  for (const existing of lines) {
    const replacement = replacements.find(([prefix]) => existing.startsWith(prefix));
    if (replacement === undefined) {
      rewritten.push(existing);
      continue;
    }
    const [prefix, line] = replacement;
    if (line !== undefined && !written.has(prefix)) rewritten.push(line);
    written.add(prefix);
  }
  for (const [prefix, line] of replacements) {
    if (line !== undefined && !written.has(prefix)) rewritten.push(line);
  }
  return `${rewritten.join("\n")}\n`;
}

function readinessText(deployDir: string): { ok: boolean; text: string } {
  const outcome = readinessReport(deployDir);
  if (outcome.status === "refused") return { ok: false, text: "" };
  return { ok: outcome.ok, text: outcome.lines.join("\n") };
}

/** The plan's missing required settings (#1984), read from the live folder with the same tests as the questions below: `asked`, the names the apply run asks for at a terminal; `required`, what its refusal without one names. */
function plannedMissingSettings(deployDir: string): { asked: string[]; required: string[] } {
  const readiness = readinessText(deployDir);
  // The live file is read before the apply run's migration, which writes its
  // managed values (ORBIT_IMAGE and the stamps) itself: a file lacking one
  // of those is not missing it.
  const unmanaged = (names: string[]) => names.filter((name) => !MIGRATION_MANAGED_KEYS.includes(name));
  const required = readiness.ok ? [] : unmanaged(missingRequiredFields(readiness.text));
  if (required.length === 0) return { asked: [], required };
  const asked = unmanaged(missingGuidedFields(readiness.text));
  if (readiness.text.split("\n").includes("missing OIDC_CLIENT_SECRET")) asked.push("OIDC_CLIENT_SECRET");
  return { asked, required };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function say(dependencies: InstallDependencies, messages: readonly string[]): void {
  for (const message of messages) dependencies.say?.(message);
}

// --- the run --------------------------------------------------------------------

/**
 * One install or update. Never throws for an expected refusal: every
 * failure is an outcome, and only a programming error propagates.
 */
/**
 * The backup's room (#1986): `needsBytes` is twice the data's size,
 * `freeBytes` the backup folder's filesystem's free space, and
 * `rollbackNeedsBytes` the free space below which a rollback would run out,
 * as install.sh worked it out (the engine never derives it from `needsBytes`).
 */
export interface BackupRoom {
  needsBytes: number;
  freeBytes: number;
  rollbackNeedsBytes: number;
}

const MIB = 1024 * 1024;

/**
 * A size as a person reads it (#1986, note 72693): binary units labelled MB
 * and GB, to one decimal, GB from 1024.0 MB; rounded up, or down for free
 * space, so needs and free never read the same when free is short.
 * install.sh's human_size gives the same words.
 */
export function formatBackupSize(bytes: number, rounding: "up" | "down" = "up"): string {
  const round = rounding === "up" ? Math.ceil : Math.floor;
  const tenthsOf = (unit: number) => Math.floor(bytes / unit) * 10 + round(((bytes % unit) * 10) / unit);
  const megabytes = tenthsOf(MIB);
  const [tenths, label] = megabytes >= 10240 ? [tenthsOf(1024 * MIB), "GB"] : [megabytes, "MB"];
  return `${Math.floor(tenths / 10)}.${tenths % 10} ${label}`;
}

/**
 * The update's review rows and paragraph (#1984, the #1573 design's exact
 * words), each line ending in a newline, then a blank line. With the room
 * figures (#1986) the backup row names them, and a line follows when a
 * rollback would not have room (free below the rollback figure it was handed),
 * saying by how much (that figure less free).
 */
export function updateReviewText(folder: string, installed: { version: string; digest: string }, target: { version: string; digest: string }, backupDir: string, room?: BackupRoom): string {
  const row = (label: string, value: string) => `  ${label.padEnd(12)}${value}\n`;
  return [
    "Update Orbit\n\n",
    row("Folder", folder),
    row("Installed", `${installed.version}  (build ${installed.digest})`),
    row("Update to", `${target.version}  (build ${target.digest})`),
    backupRows(backupDir, room),
    "\n",
    "Orbit stops for a few minutes while a backup is taken and checked, then starts\n",
    "on the new version. If the new version is not healthy within five minutes, the\n",
    "update puts the old version back, with your settings and data as they were.\n\n",
  ].join("");
}

/**
 * #2028: the forward run's review: the update's rows, then the consent lines
 * install.sh prints (its F2 screen), as a paragraph. It asks nothing.
 */
export function forwardReviewText(folder: string, installed: { version: string; digest: string }, target: { version: string; digest: string }, backupDir: string, room?: BackupRoom): string {
  const row = (label: string, value: string) => `  ${label.padEnd(12)}${value}\n`;
  return [
    "Install Orbit fresh over an unfinished update\n\n",
    row("Folder", folder),
    row("Installed", `${installed.version}  (build ${installed.digest})`),
    row("Install", `${target.version}  (build ${target.digest})`),
    backupRows(backupDir, room),
    "\n",
    "An earlier update in this folder did not finish. It can be neither carried on\n",
    `nor undone. This run installs ${target.version} fresh: it stops Orbit, moves what the\n`,
    "earlier update left into a set-aside folder, writes every release file again,\n",
    "backs up your data as it stands, then starts Orbit. The previous version cannot\n",
    "be put back, by this run or a later one. No earlier backup is restored or removed.\n\n",
  ].join("");
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/**
 * #1988 (note 72943): the review when an interrupted update is resumed. The
 * `Backup` row names the file the update record names and when it was taken,
 * in the host's zone when `backup.zone` (`+HHMM` or `-HHMM`) gives it, else
 * the engine's own (#1990); the epoch itself is install.sh's "the time could
 * not be read". A rollback after the resume returns to that
 * moment, so it is done only after a yes (#2034, ruling U). `installed` is the release the interrupted update was leaving,
 * `target` the one it was going to. No room figures on the row; the
 * short-rollback-room line follows it as on a fresh update.
 */
export function resumeReviewText(
  folder: string,
  installed: { version: string; digest: string },
  target: { version: string; digest: string },
  backup: { path: string; takenAt: Date; zone?: string },
  room?: BackupRoom,
): string {
  const row = (label: string, value: string) => `  ${label.padEnd(12)}${value}\n`;
  const unknown = backup.takenAt.getTime() === 0;
  const two = (value: number) => String(value).padStart(2, "0");
  const wall = (taken: Date) => `${taken.getUTCDate()} ${MONTHS[taken.getUTCMonth()]} ${taken.getUTCFullYear()}, ${two(taken.getUTCHours())}:${two(taken.getUTCMinutes())}`;
  const zone = /^([+-])([0-9]{2})([0-9]{2})$/u.exec(backup.zone ?? "");
  // Minutes ahead of UTC: the host's offset, or the engine's own for that moment.
  const ahead = zone ? Number(`${zone[1]}1`) * (Number(zone[2]) * 60 + Number(zone[3])) : -backup.takenAt.getTimezoneOffset();
  const when = wall(new Date(backup.takenAt.getTime() + ahead * 60_000));
  const rollbackShort = room !== undefined && room.freeBytes < room.rollbackNeedsBytes;
  return [
    "Update Orbit\n\n",
    row("Folder", folder),
    row("Installed", `${installed.version}  (build ${installed.digest})`),
    row("Update to", `${target.version}  (build ${target.digest})`),
    row("Backup", `${backup.path}  (taken ${unknown ? "at an unknown time" : when})`),
    rollbackShort
      ? `  If the update had to be rolled back, about ${formatBackupSize(room.rollbackNeedsBytes - room.freeBytes)} more would be needed here; the rollback would then stop and say what to do instead.\n`
      : "",
    "\n",
    `An earlier update to ${target.version} was interrupted. This carries on from where it\n`,
    "stopped. No new backup is taken: the one above was taken and checked before\n",
    "that update changed anything. If this run fails or is stopped, it asks before\n",
    "it restores that backup, because anything Orbit stored after\n",
    `${unknown ? "that backup was taken" : when} would be lost.\n\n`,
  ].join("");
}

/**
 * The review's "Backup to" row (#1984) and, with the room figures (#1986),
 * what the backup needs and what is free, then the line saying how much more
 * a rollback would need when free is below the rollback figure it was handed.
 */
function backupRows(backupDir: string, room?: BackupRoom): string {
  const rollbackShort = room !== undefined && room.freeBytes < room.rollbackNeedsBytes;
  return [
    `  ${"Backup to".padEnd(12)}${room ? `${backupDir} (needs about ${formatBackupSize(room.needsBytes)}; ${formatBackupSize(room.freeBytes, "down")} free)` : backupDir}\n`,
    rollbackShort
      ? `  If the update had to be rolled back, about ${formatBackupSize(room.rollbackNeedsBytes - room.freeBytes)} more would be needed here; the rollback would then stop and say what to do instead.\n`
      : "",
  ].join("");
}

/** #1998: the update's review with Configure's title, its Services and Scanner rows and its own paragraph; the backup row as the update's (#1986). */
export function configureReviewText(
  folder: string,
  installed: { version: string; digest: string },
  target: { version: string; digest: string },
  rows: { services: string; scanner: string },
  backupDir: string,
  room?: BackupRoom,
): string {
  const row = (label: string, value: string) => `  ${label.padEnd(12)}${value}\n`;
  return [
    "Configure Orbit\n\n",
    row("Folder", folder),
    row("Installed", `${installed.version}  (build ${installed.digest})`),
    row("Update to", `${target.version}  (build ${target.digest})`),
    row("Services", rows.services),
    row("Scanner", rows.scanner),
    backupRows(backupDir, room),
    "\n",
    "Orbit stops for a few minutes while a backup is taken and checked, then starts\n",
    "with these choices on the version shown. If it is not healthy within five\n",
    "minutes, the update puts the old version back, with your settings and data as\n",
    "they were.\n\n",
  ].join("");
}

export async function runInstall(context: InstallContext, dependencies: InstallDependencies, onEvent: OnEvent): Promise<InstallOutcome> {
  const cancel: PromptCancel = { restored: false };
  const outcome = await runInstallSteps(context, dependencies, onEvent, cancel);
  // #1984: the person stopped (Ctrl-C) at a question for a missing setting
  // after the transaction began. Once it is rolled back, nothing was changed,
  // so the run ends as any other stop (130), not as a configuration failure.
  if (outcome.status === "failed" && cancel.stop && cancel.restored) return { status: "stopped", exitCode: cancel.stop.exitCode, message: cancel.stop.message };
  return outcome;
}

/** A stop at a missing-setting question inside the transaction, and whether the rollback then succeeded. */
interface PromptCancel {
  stop?: InstallPromptStop;
  restored: boolean;
}

async function runInstallSteps(context: InstallContext, dependencies: InstallDependencies, onEvent: OnEvent, cancel: PromptCancel): Promise<InstallOutcome> {
  let lastFailure: InstallOutcomeFailed | undefined;
  const terminal = context.interactive ? dependencies.terminal : undefined;

  let launcherTreeOffered = false;
  function fail(phase: string, component: string, message: string, reason?: string, action?: string, guidance?: string[]): InstallOutcomeFailed {
    lastFailure = {
      status: "failed",
      phase,
      component,
      reason: reason ?? defaultFailureReason(phase),
      action: action ?? defaultFailureAction(phase),
      message,
      guidance,
    };
    // Before the caller returns and the transaction rolls back (#1225).
    if (lastFailure.reason === "configuration-failure" && !launcherTreeOffered && !cancel.stop) {
      launcherTreeOffered = true;
      dependencies.onConfigurationFailure?.();
    }
    return lastFailure;
  }

  function stopped(stop: InstallPromptStop): InstallOutcomeStopped {
    return { status: "stopped", exitCode: stop.exitCode, message: stop.message };
  }

  // #1576: the folder-moved request is refused when it is not the one word it takes, before anything is written.
  if (context.requestedFolderMoved !== undefined && context.requestedFolderMoved !== "" && context.requestedFolderMoved !== "recreate") {
    return fail("host", "host", "ORBIT_INSTALL_FOLDER_MOVED must be recreate.");
  }

  // validate_target (guarantee #7).
  let targetWasEmpty: boolean;
  // #2028: a forward plan-only run reads a rollback's copy of .orbit-secrets where it stands (validateTarget).
  let secretsDirectoryName: string | undefined;
  try {
    // #1988: a plan-only run reads the staging folder install.sh named, never changes it.
    const resumedStaging = context.planOnly === true ? context.planStaging : undefined;
    const forward = context.forward !== true ? undefined : context.planOnly === true ? "plan" : context.planned === true ? "apply" : undefined;
    ({ targetWasEmpty, secretsDirectoryName } = validateTarget(context.targetDir, { resumedStaging, forward }));
  } catch (error) {
    if (!(error instanceof TargetValidationRefusal)) throw error;
    return fail("host", "host", error.message);
  }

  // resolve_installer_action (guarantees #21-22): the menu only for an
  // operator at a terminal who named no action.
  let action = context.requestedAction;
  let menuShown = false;
  // #1998: Configure, chosen at the menu, is an update whose choosing run asks two more questions (#2001).
  let configure = false;
  if (action === undefined) {
    const defaultAction = targetWasEmpty ? "install" : "update";
    if (!context.plainMode && terminal) {
      let choice: string;
      try {
        // Configure is listed only when the folder holds something: the test that makes Update the default.
        choice = selectChoice(terminal, "Greetings, what can we do for you today?", defaultAction, [
          ["install", "Install"],
          ["update", "Update"],
          ...(targetWasEmpty ? [] : [["configure", "Configure"] as const]),
          ["repair", "Repair"],
          ["exit", "Exit"],
        ]);
      } catch (error) {
        if (error instanceof InstallPromptStop) return stopped(error);
        throw error;
      }
      if (choice === "repair") {
        // Signposts repair, never dispatches into it: the two scripts'
        // exit codes collide (#533, docs/engine-events.md "Repair stream").
        onEvent({ phase: "rollback", component: "installer", state: "blocked", reason: "repair-unavailable", action: "repair" });
        return { status: "repair" };
      }
      if (choice === "exit") return stopped(declined());
      if (choice === "configure") {
        // Applied only through install.sh's choosing run, plan, verified backup and apply run (#1985, #2001).
        if (context.chooseOnly !== true) return fail("host", "host", CONFIGURE_NOT_A_PLAN_RUN);
        if (context.databaseDown === true) return fail("backup", "backup", UPDATE_DATABASE_DOWN, "backup-failure", "retry");
        configure = true;
        action = "update";
      } else {
        action = choice as "install" | "update";
      }
      menuShown = true;
    } else {
      action = defaultAction;
    }
  }
  if (action === "install" && !targetWasEmpty) {
    return fail("host", "host", "Install requires an empty target or safe pre-provisioned bootstrap; use Update for a recognized deployment.");
  }
  if (action === "update" && targetWasEmpty) {
    return fail("host", "host", "Update requires a recognized existing Orbit deployment.");
  }
  // An open document-key rotation runs orbit-app through the kek-rotation
  // overlay; recreating it here would bring it back without the next key,
  // locking every row already rewrapped. Same refusal as restore's.
  const documentKekNext = join(context.targetDir, secretsDirectoryName ?? SECRETS_DIRECTORY, "document-kek-next");
  if (isRegularNonSymlinkFile(documentKekNext)) {
    return fail(
      "host",
      "host",
      `A document-key rotation is open (${documentKekNext} exists). Finish the rotation (complete the rewrap and remove the compose kek-rotation overlay) or abort it before updating.`,
    );
  }

  // verify_database_volume_safety, from the shell's Docker facts (#13-18, F3).
  let volumeState: DatabaseVolumeSafetyState = {
    databaseVolumeChecked: false,
    databaseVolumeSeen: false,
    databaseVolumeName: "",
    targetWasEmpty,
    composeProjectNameExplicit: false,
    composeProjectName: "",
    composeProjectNameProvisional: false,
  };
  try {
    volumeState = verifyDatabaseVolumeSafety(
      context.targetDir,
      context.requestedComposeProjectName,
      context.facts.targetBasename,
      volumeState,
      readPostgresPasswordFacts(context.targetDir, secretsDirectoryName ?? SECRETS_DIRECTORY),
      hostFactsVolumeAdapter(context.facts),
      [context.facts.targetFolder, context.facts.targetFolderLogical].filter((folder): folder is string => folder !== undefined),
    );
  } catch (error) {
    if (!(error instanceof DatabaseVolumeSafetyRefusal) && !(error instanceof ComposeProjectNameRefusal)) throw error;
    // #1570: a refusal whose cause no retry can change carries its own next action.
    return fail("host", "host", error.message, undefined, error instanceof DatabaseVolumeSafetyRefusal ? error.action : undefined);
  }

  // #1576: the containers were made in a folder that no longer exists. Never moves the folder:
  // the operator runs from here (containers made again, data kept) or puts it back.
  let recreate = false;
  const movedFrom = volumeState.folderMovedFrom;
  if (movedFrom !== undefined) {
    if (context.requestedFolderMoved === "recreate") {
      recreate = true;
    } else if (!context.plainMode && terminal) {
      let choice: string;
      try {
        choice = selectChoice(
          terminal,
          `This deployment's containers were made in ${movedFrom}, which no longer exists.`,
          "recreate",
          [
            ["recreate", "Run from this folder (containers made again; data kept)"],
            ["back", `Move it back to ${movedFrom} first`],
          ],
        );
      } catch (error) {
        if (error instanceof InstallPromptStop) return stopped(error);
        throw error;
      }
      if (choice === "back") {
        return stopped(new InstallPromptStop(130, `Nothing was changed. The folder must be back at ${movedFrom} before the update is run again.`));
      }
      recreate = true;
    } else {
      return fail(
        "host",
        "host",
        `This deployment's containers were made in ${movedFrom}, which no longer exists; this folder looks like that deployment moved or renamed. To make the containers again from this folder (your data is kept), run the update again with ORBIT_INSTALL_FOLDER_MOVED=recreate. Or put the folder back at ${movedFrom} and run the update from there.`,
        "folder-moved",
        "abort",
      );
    }
  }

  // The existing optional-service profile (guarantee #23), then the wizard
  // when the operator chose at the menu (F4), else the non-interactive rule.
  const profileResult = currentDeploymentProfile(context.targetDir, existsSync(join(context.targetDir, ENVIRONMENT_FILE)));
  if (!profileResult.ok) {
    return fail("host", "host", "The existing optional-service configuration is unsupported or ambiguous.");
  }
  let profile: ProfileWizardResult;
  const capacity = () => (dependencies.capacity ?? checkLocalAiCapacity)(context.targetDir);
  // #1998: an update never asks about optional services, from the menu or
  // not, in a plan run or not: the wizard is the install's. Configure asks
  // its own two questions in the menu's choosing run (#2001); its plan run
  // and apply run take the answers in configureProfile and configureScanner.
  const configureAnswered = context.configureProfile !== undefined || context.configureScanner !== undefined;
  if (configureAnswered && ((context.planned !== true && context.planOnly !== true) || action !== "update")) {
    return fail("host", "host", "ORBIT_INSTALL_CONFIGURE_PROFILE and ORBIT_INSTALL_CONFIGURE_SCANNER are read only by an update's plan or apply run (--plan or --planned).");
  }
  if (configure && terminal) {
    for (const [name, value] of [
      ["ORBIT_INSTALL_PROFILE", context.requestedProfile],
      ["ORBIT_INSTALL_SCANNER", context.requestedScanner],
    ] as const) {
      if (value !== undefined) say(dependencies, [`${name} is ignored: Configure asks instead.`]);
    }
    const existingScanner = readScannerMode(context.targetDir);
    terminal.write(`\n${CONFIGURE_INTRO}\n`);
    let chosen: { profile: DeploymentProfile; scanner: ScannerChoice };
    try {
      chosen = chooseConfiguration(terminal, profileResult.profile, existingScanner, readScannerMemoryLimit(context.targetDir));
    } catch (error) {
      if (error instanceof InstallPromptStop) return stopped(error);
      throw error;
    }
    if (chosen.profile === profileResult.profile && chosen.scanner === existingScanner) {
      // Ends as Exit does: no review, no backup, no update.
      terminal.write(`\n${CONFIGURE_NOTHING_TO_CHANGE}\n`);
      return stopped(declined());
    }
    profile = { selectedProfile: chosen.profile, profileChange: chosen.profile !== profileResult.profile, selectedModel: undefined, modelPullRequested: false, scanner: chosen.scanner };
  } else if (menuShown && terminal && action === "install") {
    try {
      profile = chooseDeploymentProfile(terminal, {
        installerAction: action,
        existingProfile: profileResult.profile,
        existingScanner: readScannerMode(context.targetDir),
        scannerMemoryLimit: readScannerMemoryLimit(context.targetDir),
        capacity,
      });
    } catch (error) {
      if (error instanceof InstallPromptStop) return stopped(error);
      throw error;
    }
  } else {
    if (context.configureProfile !== undefined) {
      // The person chose it at the terminal, so a local-model deployment may be moved off its profile here.
      profile = { selectedProfile: context.configureProfile, profileChange: context.configureProfile !== profileResult.profile, selectedModel: undefined, modelPullRequested: false };
    } else {
      const selection = resolveNonInteractiveProfileSelection(action, profileResult.profile, context.requestedProfile);
      if ("refused" in selection) return fail("host", "host", selection.message);
      profile = { ...selection, selectedModel: undefined, modelPullRequested: false };
    }
    // #1170: the scanner request, on the same terms as the profile one.
    const scannerSelection = resolveNonInteractiveScannerSelection(action, context.requestedScanner);
    if ("refused" in scannerSelection) return fail("host", "host", scannerSelection.message);
    profile = { ...profile, scanner: context.configureScanner ?? scannerSelection.scanner };
    if (action === "update" && context.requestedScanner !== undefined && context.configureScanner === undefined) {
      say(dependencies, ["ORBIT_INSTALL_SCANNER is ignored on an update; the existing scanner setting is kept (scripts/configure.sh --set-scanner changes it)."]);
    }
  }

  // The update's review screen and plan (#1984): after every check that
  // changes nothing, before the first write. A terminal run shows the
  // folder, both releases and the backup folder, and asks; No changes nothing.
  // #2001: a choosing run ends just before the review once the menu or
  // auto-detect has chosen an update; a chosen install carries on in this
  // run. A plan is always an explicit update's.
  if (action !== "update" && context.planOnly) {
    return fail("host", "host", "A plan is made only for an update.");
  }
  // #2001: a plan run handed a Configure's answers is a Configure's plan: its
  // review has the (was ...) rows and asks "Apply these choices?".
  const configurePlan = configure || (context.planOnly === true && configureAnswered);
  if (action === "update") {
    const folder = context.facts.targetFolder ?? context.targetDir;
    const backupDir = context.backupDir ?? join(folder, "backups");
    const installed = installedIdentity(context.targetDir);
    if (context.planned && context.plannedFacts) {
      // An optimistic check: the plan was made without a lock, so what it
      // reviewed is compared with what is here now, and a mismatch (another
      // update ran in between, say) refuses before anything is staged. The
      // profile and scanner too (#1998 review): a configure.sh change made
      // during the backup is never silently undone by the apply run.
      const now = {
        fromVersion: installed.version,
        fromDigest: installed.digest,
        toDigest: context.facts.appliedDigest,
        folder,
        fromProfile: profileResult.profile,
        fromScanner: readScannerMode(context.targetDir),
      };
      const labels = {
        fromVersion: "from-version",
        fromDigest: "from-digest",
        toDigest: "to-digest",
        folder: "folder",
        fromProfile: "from-profile",
        fromScanner: "from-scanner",
      } as const;
      const changed = (Object.keys(labels) as Array<keyof typeof labels>)
        .filter((key) => context.plannedFacts?.[key] !== now[key])
        .map((key) => `${labels[key]} was ${context.plannedFacts?.[key]}, is now ${now[key]}`);
      if (changed.length > 0) {
        return fail(
          "host",
          "host",
          `The deployment changed after this update was planned (${changed.join("; ")}); nothing was changed. Run the update again to plan it afresh.`,
        );
      }
    }
    if (!context.planned) {
      // The read-only refusals the apply run would make before its first
      // migration (#1984 review): a .env-orbit the preflight refuses, and the
      // project name the bundled compose file would give a provisional guess.
      // Same messages and phases as the apply run's own checks below.
      if (volumeState.composeProjectNameProvisional) {
        try {
          deriveComposeProjectName(context.targetDir, context.requestedComposeProjectName, context.facts.targetBasename, join(context.assetsRoot, COMPOSE_FILE));
        } catch (error) {
          if (!(error instanceof ComposeProjectNameRefusal)) throw error;
          return fail("compose", "compose", error.message);
        }
      }
      const environmentFile = join(context.targetDir, ENVIRONMENT_FILE);
      if (existsSync(environmentFile)) {
        const preflight = runConfigurationPreflight(environmentFile);
        if (!preflight.ok) return fail("configuration", "configuration", preflight.message);
      }
    }
    if (context.chooseOnly) {
      // #2001: the choosing run ends here, before the review: what was chosen,
      // and nothing reviewed, asked or staged. The plan run comes after
      // install.sh has measured the backup and checked its room.
      return {
        status: "ok",
        choice: true,
        action: "update",
        recreate,
        ...(configure ? { configure: true as const, profile: profile.selectedProfile, scanner: profile.scanner ?? readScannerMode(context.targetDir) } : {}),
      };
    }
    if (!context.plainMode && terminal && !context.planned) {
      const target = { version: context.facts.imageVersion, digest: context.facts.appliedDigest };
      if (context.forward === true) {
        terminal.write(`\n${forwardReviewText(folder, installed, target, backupDir, context.backupRoom)}`);
      } else if (context.resume !== undefined) {
        const resumed = { version: context.resume.fromVersion, digest: context.resume.fromDigest };
        terminal.write(`\n${resumeReviewText(folder, resumed, target, { path: context.resume.backupPath, takenAt: context.resume.backupTakenAt, zone: context.resume.backupZone }, context.backupRoom)}`);
      } else if (configurePlan) {
        const was = (now: string, before: string) => (now === before ? `${now}  (unchanged)` : `${now}  (was ${before})`);
        const scannerName = (choice: ScannerChoice | undefined) => (choice === "off" ? "ClamAV off" : "ClamAV on");
        const rows = {
          services: was(configureServicesName(profile.selectedProfile), configureServicesName(profileResult.profile)),
          scanner: was(scannerName(profile.scanner), scannerName(readScannerMode(context.targetDir))),
        };
        terminal.write(`\n${configureReviewText(folder, installed, target, rows, backupDir, context.backupRoom)}`);
      } else {
        terminal.write(`\n${updateReviewText(folder, installed, target, backupDir, context.backupRoom)}`);
      }
      terminal.write(
        `${updateIdentityLines(context.targetDir, profileResult.profile, {
          version: context.facts.imageVersion,
          digest: context.facts.appliedDigest,
          channel: context.channel,
        }).join("\n")}\n`,
      );
      // #2028: a forward run's consent is asked once, by install.sh, after this plan.
      if (context.forward !== true) try {
        const question = context.resume !== undefined ? "Carry on with the update?" : configurePlan ? "Apply these choices?" : "Start the update?";
        const start = selectChoice(terminal, question, "yes", [
          ["yes", "Yes"],
          ["no", "No"],
        ]);
        if (start !== "yes") return stopped(declined());
      } catch (error) {
        if (error instanceof InstallPromptStop) return stopped(error);
        throw error;
      }
    }
    if (context.planOnly) {
      const missingConfig = plannedMissingSettings(context.targetDir);
      // The apply run can ask over a terminal (install.sh gives it the same
      // one this run has) or over the launcher's machine prompts. With
      // neither, the plan ends with the refusal the apply run would give,
      // before any change (#1984 review).
      if (missingConfig.required.length > 0 && !context.interactive && !context.machinePrompts) {
        return fail(
          "configuration",
          "configuration",
          "Required configuration fields require attention; refusing to start Compose.",
          "configuration-failure",
          "retry",
          noninteractiveConfigurationGuidance(missingConfig.required),
        );
      }
      return {
        status: "ok",
        plan: true,
        action: "update",
        ...(configurePlan ? { configure: true as const } : {}),
        profile: profile.selectedProfile,
        scanner: profile.scanner ?? readScannerMode(context.targetDir),
        fromVersion: installed.version,
        fromDigest: installed.digest,
        fromProfile: profileResult.profile,
        fromScanner: readScannerMode(context.targetDir),
        toVersion: context.facts.imageVersion,
        toDigest: context.facts.appliedDigest,
        folder,
        backupDir,
        databaseVolume: volumeState.databaseVolumeSeen ? volumeState.databaseVolumeName : undefined,
        recreate,
        missingConfig: missingConfig.asked,
      };
    }
  }

  // A private scratch directory inside the engine's own container: the
  // assets copied out of the image and a staged guided install live here
  // until the transaction moves them in, so nothing of it can be left in
  // the deployment by a hard kill.
  const scratchDir = mkdtempSync(join(tmpdir(), "orbit-install-scratch-"));
  chmodSync(scratchDir, 0o700);
  const removeScratch = () => rmSync(scratchDir, { recursive: true, force: true });
  interruptCleanups.add(removeScratch);

  try {
    onEvent({ phase: "assets", component: "assets", state: "starting", reason: "assets-verified", action: "fetch" });
    // The deployment assets, copied from this image's own bundle (F2,
    // guarantees #42, #45): only the fixed allowlist, each a non-empty
    // regular file, staged at the deployment's asset mode (0644, update.sh
    // 0755 so `./update.sh` runs, #1770). Every bundled
    // script is held `bash -n`-clean where the image is built from
    // (deployment-assets.test.ts), and install.sh checks installer-ui.sh
    // again before it sources it.
    for (const asset of DEPLOYMENT_ASSETS) {
      const source = join(context.assetsRoot, asset);
      const staged = join(scratchDir, asset);
      if (!isRegularNonSymlinkFile(source)) return fail("assets", "assets", `Bundled ${asset} is not a regular file.`);
      if (lstatSync(source).size === 0) return fail("assets", "assets", `Bundled ${asset} is empty.`);
      try {
        mkdirSync(dirname(staged), { recursive: true });
        copyFileSync(source, staged);
        chmodSync(staged, deploymentAssetFileMode(asset));
      } catch {
        return fail("assets", "assets", `Could not stage ${asset} from the published image.`);
      }
    }
    onEvent({ phase: "assets", component: "assets", state: "completed", reason: "assets-verified", action: "fetch" });

    // The launcher's configuration, handed in through its tree (#1519): taken
    // in on a fresh install, with or without a terminal, and staged as a
    // guided configuration is, so the transaction is the only writer in the
    // folder and both rollbacks remove it. A folder that has a configuration
    // keeps its own.
    let guidedStaged = false;
    const targetConfigured = pathExists(join(context.targetDir, ENVIRONMENT_FILE)) || pathExists(join(context.targetDir, SECRETS_DIRECTORY));
    if (treeHoldsOnlySecrets(context.launcherConfigTree)) {
      dependencies.notice?.(
        `Orbit installer: the .orbit-secrets in ${LAUNCHER_CONFIG_TREE_ENV} was ignored: there is no .env-orbit beside it, so no handed-in configuration was used.`,
      );
    }
    if (treeHoldsConfiguration(context.launcherConfigTree) && (targetConfigured || action !== "install")) {
      dependencies.notice?.(`Orbit installer: the configuration in ${LAUNCHER_CONFIG_TREE_ENV} was ignored: this folder already has one, and it is used.`);
    } else if (action === "install") {
      const unchanged = (message: string, guidance?: string[]) =>
        fail("configuration", "configuration", `${message}; the target remains unchanged.`, "configuration-failure", "retry", guidance);
      const handedIn = takeHandedInConfiguration(context.launcherConfigTree, scratchDir);
      if (handedIn.kind === "refused") return unchanged(`The configuration in ${LAUNCHER_CONFIG_TREE_ENV} was refused: ${handedIn.problem}`);
      if (handedIn.kind === "taken") {
        onEvent({ phase: "configuration", component: "configuration", state: "starting", reason: "configuration-migration", action: "configure" });
        // The launcher's file is a pre-provisioned one: bring it to the current
        // schema, with the project name the transaction will use (the compose
        // file's own `name:` replaces a provisional guess, as below), before
        // configure will accept it.
        let projectName = volumeState.composeProjectName || context.facts.targetBasename;
        if (volumeState.composeProjectNameProvisional) {
          try {
            projectName = deriveComposeProjectName(context.targetDir, context.requestedComposeProjectName, context.facts.targetBasename, join(scratchDir, COMPOSE_FILE)).composeProjectName;
          } catch (error) {
            if (!(error instanceof ComposeProjectNameRefusal)) throw error;
            return fail("compose", "compose", error.message);
          }
        }
        const migration = runConfigurationMigration({
          environmentFile: join(scratchDir, ENVIRONMENT_FILE),
          orbitImage: context.resolvedReference,
          appliedVersion: context.facts.imageVersion,
          appliedDigest: context.facts.appliedDigest,
          composeProjectName: projectName,
        });
        if (!migration.ok) return unchanged(`The configuration in ${LAUNCHER_CONFIG_TREE_ENV} was refused: ${migration.message}`);
        try {
          say(dependencies, runConfigureApply(scratchDir, context.resolvedReference, { trustOrbitImage: true, stampAbsentBeforeMigration: true }).messages);
        } catch {
          return unchanged("Secret generation failed");
        }
        // The launcher's file carries the profile it was configured with, so
        // without a wizard choice an unset ORBIT_INSTALL_PROFILE keeps it
        // rather than resetting it to standard; a set one wins, and says so.
        if (!(menuShown && terminal)) {
          const handedInProfile = currentDeploymentProfile(scratchDir, true);
          if (context.requestedProfile === undefined) {
            // Running the same command again reads the same file, so no retry
            // can clear this: abort, and name the edit (#1536 RG-R5).
            if (!handedInProfile.ok) {
              return fail(
                "configuration",
                "configuration",
                `The configuration in ${LAUNCHER_CONFIG_TREE_ENV} was refused: its optional-service configuration is unsupported or ambiguous; the target remains unchanged.`,
                "configuration-failure",
                "abort",
                [
                  "Orbit installer: edit COMPOSE_PROFILES, TIKA_URL and OLLAMA_MODEL in the handed-in .env-orbit so together they name one supported profile, as .env-orbit.example describes, or set ORBIT_INSTALL_PROFILE to replace them.",
                ],
              );
            }
            // A kept local-AI profile is a chosen one all the same: the
            // wizard's capacity advisory and download step (#1536 G2-R2),
            // the download asked only where a terminal can answer it.
            let modelPullRequested: boolean;
            try {
              modelPullRequested = prepareLocalAiModel(handedInProfile.profile, capacity, (line) => say(dependencies, [line]), context.plainMode ? undefined : terminal);
            } catch (error) {
              if (error instanceof InstallPromptStop) return stopped(error);
              throw error;
            }
            profile = { ...profile, selectedProfile: handedInProfile.profile, profileChange: false, modelPullRequested };
          } else if (handedInProfile.ok && handedInProfile.profile !== profile.selectedProfile) {
            say(dependencies, [`ORBIT_INSTALL_PROFILE=${profile.selectedProfile} replaces the ${handedInProfile.profile} profile in the handed-in configuration`]);
          }
        }
        if (profile.profileChange) {
          try {
            say(dependencies, [setDeploymentProfile(scratchDir, profile.selectedProfile, profile.selectedModel)]);
          } catch {
            return unchanged("Deployment profile configuration failed");
          }
        }
        const readiness = readinessText(scratchDir);
        if (!readiness.ok) {
          const missing = missingConfigurationFields(readiness.text);
          return unchanged(
            `The configuration in ${LAUNCHER_CONFIG_TREE_ENV} is incomplete${missing.length > 0 ? ` (${missing.join(" ")})` : ""}`,
            missing.length > 0 ? noninteractiveConfigurationGuidance(missing) : undefined,
          );
        }
        guidedStaged = true;
        profile = { ...profile, profileChange: false };
        onEvent({ phase: "configuration", component: "configuration", state: "running", reason: "configuration-migration", action: "verify" });
      }
    }

    // stage_guided_install_configuration (guarantees #30-32).
    if (
      !guidedStaged &&
      action === "install" &&
      !context.plainMode &&
      terminal &&
      !pathExists(join(context.targetDir, ENVIRONMENT_FILE)) &&
      !pathExists(join(context.targetDir, SECRETS_DIRECTORY))
    ) {
      onEvent({ phase: "configuration", component: "configuration", state: "starting", reason: "configuration-migration", action: "configure" });
      const unchanged = (message: string) => fail("configuration", "configuration", `${message}; the target remains unchanged.`, "configuration-failure", "retry");
      try {
        say(dependencies, [applyGuidedInit(scratchDir, dependencies.answers.guidedInit(undefined))]);
      } catch {
        return unchanged("Guided configuration was cancelled or invalid");
      }
      try {
        say(dependencies, runConfigureApply(scratchDir, context.resolvedReference, { trustOrbitImage: true }).messages);
      } catch {
        return unchanged("Secret generation failed");
      }
      // --init just asked the sign-in mode (ADR-0023 section 1); anything
      // but the literal "false" is OIDC, guided_init's own fail-safe default.
      if (readEnvironmentValue(scratchDir, "ORBIT_AUTH_OIDC") !== "false") {
        try {
          say(dependencies, [applySetOidcSecret(scratchDir, dependencies.answers.oidcSecret())]);
        } catch {
          return unchanged("OIDC client secret collection was cancelled or invalid");
        }
      }
      if (profile.profileChange) {
        try {
          say(dependencies, [setDeploymentProfile(scratchDir, profile.selectedProfile, profile.selectedModel)]);
        } catch {
          return unchanged("Deployment profile configuration failed");
        }
      }
      const readiness = readinessText(scratchDir);
      if (!readiness.ok) return unchanged("Guided configuration is incomplete");
      if (readiness.text === "") return unchanged("Guided configuration did not return a readiness summary");
      try {
        const choice = selectChoice(terminal, `Final review: apply the collected core settings and selected ${profile.selectedProfile} profile.`, "apply", [
          ["apply", "Install the reviewed configuration"],
          ["cancel", "Cancel without changing files or services"],
        ]);
        if (choice !== "apply") return stopped(declined());
      } catch (error) {
        if (error instanceof InstallPromptStop) return stopped(error);
        throw error;
      }
      guidedStaged = true;
      profile = { ...profile, profileChange: false };
      onEvent({ phase: "configuration", component: "configuration", state: "running", reason: "configuration-migration", action: "verify" });
    }

    // preflight_final_paths + prepare_rollback_area (#46-49), with the deploy lock.
    let transaction: InstallTransaction;
    try {
      transaction = InstallTransaction.begin(context.targetDir, buildManagedPaths(DEPLOYMENT_ASSETS), { afterPathCopied: dependencies.afterPathCopied, beforeSign: dependencies.beforeSign });
    } catch (error) {
      if (!(error instanceof InstallTransactionRefusal) && !(error instanceof Error && error.name === "HostOwnershipError")) throw error;
      return fail("compose", "compose", messageOf(error));
    }
    const disposeTransaction = () => {
      transaction.dispose();
    };
    interruptCleanups.add(disposeTransaction);
    dependencies.afterTransactionBegun?.();

    let committed = false;
    try {
      // The bundled compose file's own `name:` (#999), read from the staged
      // copy before anything writes a project name down. Only a provisional
      // (directory-name) guess is replaced.
      if (volumeState.composeProjectNameProvisional) {
        try {
          const rederived = deriveComposeProjectName(context.targetDir, context.requestedComposeProjectName, context.facts.targetBasename, join(scratchDir, COMPOSE_FILE));
          volumeState = {
            ...volumeState,
            composeProjectName: rederived.composeProjectName,
            composeProjectNameExplicit: rederived.explicit,
            composeProjectNameProvisional: rederived.provisional,
          };
        } catch (error) {
          if (!(error instanceof ComposeProjectNameRefusal)) throw error;
          return fail("compose", "compose", error.message);
        }
      }

      const environmentFile = join(context.targetDir, ENVIRONMENT_FILE);
      const migrationTarget: ConfigurationMigrationTarget = {
        environmentFile,
        orbitImage: context.resolvedReference,
        appliedVersion: context.facts.imageVersion,
        appliedDigest: context.facts.appliedDigest,
        composeProjectName: volumeState.composeProjectName || context.facts.targetBasename,
      };

      // An existing .env-orbit is preflighted and migrated before anything
      // else is installed (#50).
      let configurationMigrationCompleted = false;
      // No file means a fresh install, so the stamp is absent.
      let stampAbsentBeforeMigration = true;
      if (existsSync(environmentFile)) {
        const preflight = transaction.shareLock(() => runConfigurationPreflight(environmentFile));
        if (!preflight.ok) return fail("configuration", "configuration", preflight.message);
        // Read only once the preflight has accepted the file, and before the
        // migration below writes the stamp, so configure can tell a
        // pre-provisioned first install from one that lost its secrets.
        stampAbsentBeforeMigration = !environmentHasAppliedStamp(context.targetDir);
        const migration = transaction.shareLock(() => runConfigurationMigration(migrationTarget));
        if (!migration.ok) return fail("configuration", "configuration", migration.message);
        say(dependencies, [migration.message]);
        configurationMigrationCompleted = true;
      }

      // Asset directories (#51), the reviewed guided configuration (#52,
      // secrets before the file that names them), then every asset.
      try {
        for (const directory of deriveAssetDirectories(DEPLOYMENT_ASSETS)) transaction.ensureManagedDirectory(directory);
        if (guidedStaged) {
          stageSecretsDirectoryTree(transaction, join(scratchDir, SECRETS_DIRECTORY), SECRETS_DIRECTORY);
          transaction.commitMove(SECRETS_DIRECTORY, "directory");
          transaction.writeStagedFile(ENVIRONMENT_FILE, readFileSync(join(scratchDir, ENVIRONMENT_FILE)));
          transaction.commitMove(ENVIRONMENT_FILE, "file");
        }
        for (const asset of DEPLOYMENT_ASSETS) {
          transaction.writeStagedFile(asset, readFileSync(join(scratchDir, asset)), deploymentAssetFileMode(asset));
          transaction.commitMove(asset, "file");
        }
        // #1496: the list of what was just installed, rewritten on every update.
        transaction.writeStagedFile(DEPLOYMENT_FILE_LIST, renderDeploymentFileList(DEPLOYMENT_ASSETS), DEPLOYMENT_ASSET_FILE_MODE);
        transaction.commitMove(DEPLOYMENT_FILE_LIST, "file");
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return fail("compose", "compose", error.message);
      }

      // prepare_configuration (guarantees #24, #28).
      onEvent({ phase: "configuration", component: "configuration", state: "starting", reason: "configuration-migration", action: "configure" });
      const configurationFailure = (message: string, guidance?: string[]) =>
        fail("configuration", "configuration", message, "configuration-failure", "retry", guidance);
      const leftSafeShape = () => {
        if (!isRegularNonSymlinkFile(environmentFile)) return `Configuration did not leave a regular, non-symlink ${ENVIRONMENT_FILE}.`;
        if (!isRealNonSymlinkDirectory(join(context.targetDir, SECRETS_DIRECTORY))) return `Configuration did not leave a real, non-symlink ${SECRETS_DIRECTORY} directory.`;
        return undefined;
      };
      try {
        say(dependencies, transaction.shareLock(() => runConfigureApply(context.targetDir, context.resolvedReference, { trustOrbitImage: true, stampAbsentBeforeMigration })).messages);
      } catch (error) {
        // A refusal says what the operator must fix (and never carries a secret), so pass it on.
        if (error instanceof ConfigureEngineRefusal) return configurationFailure(`Configuration failed, restoring the previous deployment: ${error.message}`);
        return configurationFailure("Configuration failed; restoring the previous deployment.");
      }
      let shapeProblem = leftSafeShape();
      if (shapeProblem) return configurationFailure(shapeProblem);
      if (profile.profileChange) {
        try {
          say(dependencies, [transaction.shareLock(() => setDeploymentProfile(context.targetDir, profile.selectedProfile, profile.selectedModel))]);
        } catch {
          return configurationFailure("Deployment profile configuration failed; restoring the previous deployment.");
        }
        shapeProblem = leftSafeShape();
        if (shapeProblem) return configurationFailure(shapeProblem);
      }
      // #1170: DOCUMENT_SCAN_MODE is the source of truth; a choice made now
      // writes it, and the scanner-off overlay in COMPOSE_FILE is brought in
      // step with it on every install and update. A deployment that never
      // chose (no mode, no overlay) is left byte for byte as it was.
      try {
        transaction.shareLock(() => applyScannerChoice(context.targetDir, profile.scanner));
      } catch {
        return configurationFailure("Scanner configuration failed; restoring the previous deployment.");
      }
      shapeProblem = leftSafeShape();
      if (shapeProblem) return configurationFailure(shapeProblem);

      let readiness = readinessText(context.targetDir);
      if (!readiness.ok) {
        const missing = missingRequiredFields(readiness.text);
        if (missing.length > 0 && context.interactive) {
          if (missingGuidedFields(readiness.text).length > 0) {
            // An existing deployment already chose its sign-in mode (#918).
            const existingMode = readEnvironmentValue(context.targetDir, "ORBIT_AUTH_OIDC");
            const hint = existingMode === "true" ? "oidc" : existingMode === "false" ? "local" : undefined;
            try {
              say(dependencies, [transaction.shareLock(() => applyGuidedInit(context.targetDir, dependencies.answers.guidedInit(hint)))]);
            } catch (error) {
              if (error instanceof InstallPromptStop && error.exitCode === 130) cancel.stop = error;
              return configurationFailure("Guided configuration was cancelled or invalid; restoring the previous deployment.");
            }
            readiness = readinessText(context.targetDir);
          }
          if (readiness.text.split("\n").includes("missing OIDC_CLIENT_SECRET")) {
            try {
              say(dependencies, [transaction.shareLock(() => applySetOidcSecret(context.targetDir, dependencies.answers.oidcSecret()))]);
            } catch (error) {
              if (error instanceof InstallPromptStop && error.exitCode === 130) cancel.stop = error;
              return configurationFailure("OIDC client secret collection was cancelled or invalid; restoring the previous deployment.");
            }
            readiness = readinessText(context.targetDir);
          }
        } else if (missing.length > 0) {
          return configurationFailure("Required configuration fields require attention; refusing to start Compose.", noninteractiveConfigurationGuidance(missing));
        }
      }
      if (!readiness.ok) {
        let missing = missingConfigurationFields(readiness.text);
        if (missing.length === 0) missing = ["APP_URL", "ORBIT_IMAGE", "OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_CALLBACK_URL"];
        return configurationFailure(`Configuration fields require attention (${missing.join(" ")}); refusing to start Compose.`);
      }
      // Readiness warnings (a memory limit below the import peak) do not stop
      // the run, but the operator should see them in the installer window.
      say(dependencies, readiness.text.split("\n").filter((line) => line.startsWith("warning ")));
      onEvent({ phase: "configuration", component: "configuration", state: "running", reason: "configuration-migration", action: "verify" });

      if (!verifyDatabasePasswordPreserved(transaction, context.targetDir, volumeState.databaseVolumeSeen)) {
        return configurationFailure("The existing POSTGRES_PASSWORD_FILE changed during configuration; refusing to start Compose.");
      }

      if (!configurationMigrationCompleted) {
        const migration = transaction.shareLock(() => runConfigurationMigration(migrationTarget));
        if (!migration.ok) return fail("configuration", "configuration", migration.message);
        say(dependencies, [migration.message]);
      }
      onEvent({ phase: "configuration", component: "configuration", state: "completed", reason: "configuration-migration", action: "verify" });

      // OIDC discovery (#25-27, F5): only for a deployment that turned an
      // identity provider on (ADR-0023 section 1).
      if (readEnvironmentValue(context.targetDir, "ORBIT_AUTH_OIDC") === "true") {
        onEvent({ phase: "oidc", component: "oidc", state: "starting", reason: "provider-discovery", action: "verify" });
        const discovery = await verifyOidcDiscovery(context.targetDir, { fetchImpl: dependencies.fetchImpl });
        if (discovery.status === "failed") return fail("oidc", "oidc", discovery.message, discovery.reason, discovery.action);
        onEvent({ phase: "oidc", component: "oidc", state: "completed", reason: "provider-discovery", action: "verify" });
      } else {
        onEvent({ phase: "oidc", component: "oidc", state: "skipped", reason: "provider-discovery", action: "skip" });
      }

      shapeProblem = leftSafeShape();
      if (shapeProblem) return fail("compose", "compose", shapeProblem);

      // The resolved digest, persisted through the transaction (#53-54).
      try {
        transaction.writeStagedFile(
          ENVIRONMENT_FILE,
          withResolvedImage(
            readFileSync(environmentFile, "utf8"),
            context.resolvedReference,
            volumeState.databaseVolumeSeen ? volumeState.attachedAppImage : undefined,
          ),
          0o600,
        );
        transaction.commitMove(ENVIRONMENT_FILE, "file");
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return fail("compose", "compose", error.message);
      }

      // The switch (F1, F8): from here a failure no longer restores files.
      try {
        // #1985 decision 4: an update's apply run keeps the previous files.
        transaction.commit({
          ...(action === "update" && context.updateFilesDir ? { keepOriginalsAt: context.updateFilesDir } : {}),
          afterMarkerWritten: dependencies.afterCommitMarkerWritten,
        });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return fail("compose", "compose", error.message);
      }
      committed = true;
      dependencies.afterTransactionCommitted?.();
    } finally {
      interruptCleanups.delete(disposeTransaction);
      const disposal = transaction.dispose();
      cancel.restored = !committed && disposal.rollbackSucceeded;
      if (!committed && !disposal.rollbackSucceeded) {
        onEvent({ phase: "rollback", component: "installer", state: "blocked", reason: "rollback", action: "repair" });
        if (disposal.preservedStagingDirectory && lastFailure) {
          const relative = disposal.preservedStagingDirectory.slice(context.targetDir.length).replace(/^\/+/, "");
          lastFailure.guidance = [...(lastFailure.guidance ?? []), `Orbit installer: rollback incomplete; recovery staging preserved at ./${relative}.`];
        }
      }
    }

    // #1542, #1803: on an update, every optional service outside the selected
    // profile, so a profile change an earlier run did not finish stopping is
    // put right now. A fresh install has no containers of its own to stop.
    const droppedServices = targetWasEmpty ? [] : droppedProfileServices(profileResult.profile, profile.selectedProfile);
    return {
      status: "ok",
      fresh: targetWasEmpty,
      selectedProfile: profile.selectedProfile,
      modelPullRequested: profile.modelPullRequested,
      scanner: readScannerMode(context.targetDir),
      databaseVolume: volumeState.databaseVolumeSeen ? volumeState.databaseVolumeName : undefined,
      recreate,
      ...(droppedServices.length > 0 ? { droppedServices } : {}),
    };
  } finally {
    interruptCleanups.delete(removeScratch);
    removeScratch();
  }
}
