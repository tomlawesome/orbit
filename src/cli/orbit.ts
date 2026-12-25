import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  writeSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isatty } from "node:tty";
import { dirname, join, resolve } from "node:path";

import {
  BackupRestoreCliRefusal,
  type RestoreOrchestrationTestHooks,
  runBackup,
  runExportRecoveryBundle,
  runFinishRestore,
  runImportRecoveryBundle,
  runRecoverRestore,
  runRestore,
  verifyBackupBundle,
} from "../lib/backup-restore-cli";
import { isValidClientId, isValidOidcIssuer, normalizePublicOrigin } from "../lib/config-contract";
import { runConfigurationCommand } from "../lib/configuration-migration";
import { readinessReport } from "../lib/deployment-readiness";
import { InstallTransaction, type ManagedPath } from "../lib/install-transaction";
import { createInContainerAdapter, createReadOnlyQuery, preflightPostgresClient } from "../lib/in-container-adapter";
import { runUpdateMeasure, runUpdatePreflight } from "../db/contract-preconditions";
import { MigrationIntegrityError, readExpectedMigrationHashesSync } from "../db/migration-integrity";
import {
  type BackupDockerAdapter,
  RecoveryBundleRefusal,
  createTar,
  extractTar,
  isValidDocumentKekHex,
  requireMatchingPassphrase,
  requireValidPassphrase,
} from "../lib/recovery-bundle";
import {
  IMPORT_CONFIRMATION_PHRASE,
  type MachinePromptDriver,
  RESTORE_CONFIRMATION_PHRASE,
  RecoveryPromptAbortedError,
  collectMachineImportConfirmation,
  collectMachineRecoveryPassphrase,
  collectMachineRecoveryPassphraseNoConfirm,
  collectMachineRestoreConfirmation,
} from "../lib/recovery-prompts";
import {
  CORRESPONDENCE_QUERIES,
  RestoreEngineRefusal,
  type CorrespondenceReports,
  type RestoreDockerAdapter,
  type RestoreDurabilityHooks,
  answerRestoreOwnerCheck,
  deriveRestorePaths,
  recoverRestore,
} from "../lib/restore-engine";
import { formatEngineEventLine } from "../lib/engine-event";
import { displayHostPaths } from "../lib/host-paths";
import { type BackupRoom, type InstallOutcome, REPAIR_SIGNPOST, runInstall, runInterruptCleanups } from "../lib/install-orchestrator";
import { type HostFacts, HostFactsRefusal, parseHostFacts } from "../lib/host-facts";
import { HostOwnershipError, applyHostOwnership } from "../lib/host-ownership";
import { type InstallTerminal, declined } from "../lib/install-terminal";
import { DEPLOYMENT_ASSETS, DEPLOYMENT_ASSETS_ROOT, buildManagedPaths } from "../lib/deployment-assets";
import { SET_DEPLOYMENT_PROFILE_USAGE, setDeploymentProfileUsage } from "./configure-usage";
import type { DeploymentProfile, ScannerChoice } from "../lib/deployment-profile";
import { LAUNCHER_CONFIG_TREE_ENV, LAUNCHER_CONFIG_TREE_UNAVAILABLE_ENV, handOverLauncherConfigTree } from "../lib/launcher-config-tree";
import {
  ConfigureEngineRefusal,
  ConfigureMachinePromptAbortedError,
  applyGuidedInit,
  applySetOidcSecret,
  collectMachineGuidedInit,
  collectMachineOidcSecret,
  runConfigureApply,
  setDeploymentProfile,
  setScannerMode,
  type ConfigureMachinePromptDriver,
  type GuidedInitInput,
} from "../lib/configure-engine";

// The orbit engine CLI (ADR-0011, issue #294). Flows: `check` — the
// value-free readiness report, output-identical to `configure.sh --check`
// (proven by src/lib/config-contract.parity.test.ts); `install`/`update` —
// the install transaction scripts/install.sh runs as a one-off from the
// image it has verified (src/lib/install-orchestrator.ts, #1212), which
// asks its questions on the terminal install.sh passes through.

function fail(message: string): never {
  process.stderr.write(`${displayHostPaths(message)}\n`);
  process.exit(1);
}

function writeResult(line: string): void {
  process.stdout.write(`${displayHostPaths(line)}\n`);
}

// ---------------------------------------------------------------------------
// In-container fail-closed guard (engine-delivery slice, owner decision
// 2026-08-13 recorded on issue #295: "the engine can never manage the Docker
// socket. Ever." / "host scripts remain the only Docker-touching layer").
//
// This exact bundle (dist/cli/orbit.js, built by scripts/bundle-orbit-cli.mjs)
// ships inside the app image at /opt/orbit/cli/orbit.js and is invoked by
// host scripts as a disposable `docker compose run --rm --no-deps` one-off
// (docs/engine-events.md, "In-container engine invocation") — never handed
// the Docker socket, never running with Node on a bare host. `ORBIT_ENGINE_
// CONTEXT=container` is baked into the image with a Dockerfile `ENV`
// instruction, which — unlike CMD/ENTRYPOINT — is part of the image's own
// config and is therefore present in every container started from it
// regardless of `--entrypoint`/`--user` overrides; a container run any other
// way (a plain host checkout driven by `pnpm run orbit`/`tsx`) never has it
// set. This is the single fact the engine trusts about where it runs.
//
// No command spawns `docker` any more. backup, restore and the
// recovery-bundle commands stopped in #1211: they run only here, inside the
// deployment, through the in-container adapter
// (src/lib/in-container-adapter.ts), and refuse anywhere else
// (requireDeploymentContext below). install/update stopped in #1212 (build
// note F7): they refuse the other way round, outside the engine container.
// With nothing left to refuse, the exit-9 refuseDockerInContainer guard went
// too; a command that needed `docker` would be a host-side shell, never
// engine code (docs/engine-events.md, "Fail-closed guard").
const ENGINE_CONTAINER_ENV_VAR = "ORBIT_ENGINE_CONTEXT";
const ENGINE_CONTAINER_CONTEXT_VALUE = "container";

function isRunningAsEngineContainer(): boolean {
  return process.env[ENGINE_CONTAINER_ENV_VAR] === ENGINE_CONTAINER_CONTEXT_VALUE;
}

/**
 * `orbit check [--rollback]`: the value-free readiness report configure.sh
 * --check (and, with --rollback, --check-rollback) prints. --rollback reads
 * the configuration migration's rollback copy, `.env-orbit.orbit-config.
 * rollback`, under the same rules (#1210 D6, ADR-0014 decision 7); the
 * secrets directory is still the live one. No file at all reports every
 * field missing, as configure.sh --check did; a file that is not a regular,
 * owner-only file, or does not parse, fails with its configuration_* code.
 */
function commandCheck(deployDir: string, rollback = false): never {
  const outcome = readinessReport(deployDir, { rollback });
  if (outcome.status === "refused") fail(outcome.code);
  process.stdout.write(outcome.lines.join("\n") + "\n");
  process.exit(outcome.ok ? 0 : 1);
}

// ---------------------------------------------------------------------------
// orbit backup / orbit restore / orbit export-recovery-bundle /
// orbit import-recovery-bundle (issue #296 slice 4): real, explicit-
// invocation-only CLI entry points wired onto src/lib/recovery-bundle.ts
// (slices 1-2) and src/lib/restore-engine.ts (slice 3) via the orchestration
// in src/lib/backup-restore-cli.ts. None of these is reachable except by
// typing the command name — no default/implied execution from `main()`'s
// dispatch, no bootstrap wiring, and scripts/backup.sh / scripts/restore.sh
// / scripts/export-recovery-bundle.sh / scripts/import-recovery-bundle.sh
// remain entirely unmodified and are not invoked by anything here (see
// docs/adr-notes/296-backup-port-plan.md, Slice 4, "Non-goals").
// ---------------------------------------------------------------------------

interface BackupRestorePaths {
  backupDirectory: string;
  documentKekFile: string;
}

/** `--backup-dir`: where the shell mounted ORBIT_BACKUP_DIR when it lies outside the deployment (#1211 E5). */
interface BackupRestoreDirectories {
  backupDir?: string;
}

// Everything is derived from `--dir` (matching `check`'s convention above),
// except the backups directory an operator may keep elsewhere: the shells map
// ORBIT_BACKUP_DIR onto a mount and pass it as `--backup-dir` (#1211 build
// note E5). The secrets always live in the deployment's own .orbit-secrets.
function resolveBackupRestorePaths(deployDir: string, directories: BackupRestoreDirectories): BackupRestorePaths {
  return {
    backupDirectory: directories.backupDir !== undefined ? resolve(directories.backupDir) : join(deployDir, "backups"),
    documentKekFile: join(deployDir, ".orbit-secrets", "document-kek"),
  };
}

/** EX_TEMPFAIL: another backup or restore holds the backup/restore lock; try again once it finishes. */
const BACKUP_RESTORE_LOCKED_EXIT_CODE = 75;

const DEPLOYMENT_SHELLS: Record<string, string> = {
  backup: "backup.sh",
  restore: "restore.sh",
  "export-recovery-bundle": "export-recovery-bundle.sh",
  "import-recovery-bundle": "import-recovery-bundle.sh",
};

/**
 * backup, restore and the recovery-bundle commands reach orbit-db, the
 * mounted secrets and the document volume directly, so they run only inside
 * the deployment, as the one-off scripts/backup.sh and its siblings start
 * (#1211 build note E1). Anywhere else there is nothing for them to reach.
 */
function requireDeploymentContext(command: string): void {
  if (isRunningAsEngineContainer()) return;
  fail(`orbit: ${command} runs inside the deployment; use bash scripts/${DEPLOYMENT_SHELLS[command]}.`);
}

/**
 * Reads the document KEK straight off the host filesystem (the slice 1
 * divergence docs/adr-notes/296-backup-port-plan.md's Flags already
 * flagged: every Bash script reads it the same way for its own format
 * checks). Single O_NOFOLLOW descriptor, mirroring commandCheck's own
 * discipline above and recovery-bundle.ts's readRegularFileNoFollow.
 */
function readDocumentKekHex(path: string): string {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    fail(`orbit: missing regular document KEK file at ${path}`);
  }
  let content: string;
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) fail(`orbit: missing regular document KEK file at ${path}`);
    content = readFileSync(descriptor, "utf8");
  } finally {
    closeSync(descriptor);
  }
  const trimmed = content.replace(/[\r\n]+$/, "");
  if (!isValidDocumentKekHex(trimmed)) fail("orbit: the document KEK must be a 32-byte hexadecimal value");
  return trimmed;
}

// --- synchronous line I/O ---------------------------------------------------
//
// Everything else in this CLI is synchronous (no Promises anywhere in this
// file); prompt collection follows the same style rather than introducing
// async purely for stdin. fs.readSync on fd 0 performs a real blocking read
// syscall regardless of whether fd 0 is a TTY or a pipe — the same technique
// widely-used synchronous-stdin CLI libraries use — so this works both for a
// real terminal and for a spawned test harness's piped stdin.

function readSyncLine(fd: number): string | undefined {
  const bytes: number[] = [];
  const buffer = Buffer.alloc(1);
  for (;;) {
    const bytesRead = readSync(fd, buffer, 0, 1, null);
    if (bytesRead === 0) return bytes.length > 0 ? Buffer.from(bytes).toString("utf8") : undefined;
    const byte = buffer[0];
    if (byte === 10) return Buffer.from(bytes).toString("utf8");
    if (byte !== 13) bytes.push(byte);
  }
}

/**
 * A masked (no-echo) synchronous line read directly off fd 0 in raw mode —
 * the Node equivalent of `read -s`. Requires a real controlling terminal on
 * both stdin and stdout, matching export-recovery-bundle.sh/import-recovery-
 * bundle.sh's own `</dev/tty` requirement ("An interactive terminal is
 * required."), simplified to require stdin itself be that terminal (this
 * CLI never pipes a secret to a subprocess's stdin the way the Bash scripts
 * pipe the passphrase into `recovery-crypto.mjs`'s container invocation, so
 * — unlike Bash — nothing here needs stdin kept free for that; flagged in
 * docs/adr-notes/296-backup-port-plan.md).
 */
function readTtyMaskedLine(promptText: string): string {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    fail("orbit: an interactive terminal is required.");
  }
  process.stdout.write(promptText);
  process.stdin.setRawMode(true);
  const bytes: number[] = [];
  const buffer = Buffer.alloc(1);
  try {
    for (;;) {
      const bytesRead = readSync(0, buffer, 0, 1, null);
      if (bytesRead === 0) break;
      const byte = buffer[0];
      if (byte === 3) {
        // Ctrl-C: restore the terminal before exiting so the shell isn't left echo-less.
        process.stdin.setRawMode(false);
        process.stdout.write("\n");
        process.exit(130);
      }
      if (byte === 13 || byte === 10) break;
      if (byte === 127 || byte === 8) {
        if (bytes.length > 0) bytes.pop();
        continue;
      }
      bytes.push(byte);
    }
  } finally {
    process.stdin.setRawMode(false);
  }
  process.stdout.write("\n");
  return Buffer.from(bytes).toString("utf8");
}

function readTtyLine(promptText: string): string {
  if (!process.stdin.isTTY) fail("orbit: an interactive terminal is required.");
  process.stdout.write(promptText);
  const line = readSyncLine(0);
  if (line === undefined) fail("orbit: an interactive terminal is required.");
  return line;
}

function isMachinePromptMode(): boolean {
  return process.env.ORBIT_RECOVERY_PROMPTS === "machine";
}

function stdoutMachineDriver(): MachinePromptDriver {
  return {
    write(line: string): void {
      process.stdout.write(`${line}\n`);
    },
    readLine(): string | undefined {
      return readSyncLine(0);
    },
  };
}

/**
 * ORBIT_RECOVERY_TEST_MODE=true: the recovery-bundle scripts' own test mode,
 * which scripts/test-backup-restore.sh drives — each answer is one line on
 * standard input, with no prompt text, exactly as the bash scripts read it
 * (`read -r -s -p ''`). The shell forwards the variable (#1211 build note E4).
 */
function isStdinLinePromptMode(): boolean {
  return process.env.ORBIT_RECOVERY_TEST_MODE === "true";
}

function readStdinAnswer(missing: string): string {
  const line = readSyncLine(0);
  if (line === undefined) fail(`orbit: ${missing}`);
  return line;
}

/** The original export-recovery-bundle.sh prompt (guarantees #6-7): passphrase, then its confirmation, entered twice with no retry loop in TTY mode (matching the Bash original's single-attempt fail-closed behavior exactly); machine mode gets the bounded-3-attempt retry protocol docs/engine-events.md now documents. */
function collectRecoveryPassphraseWithConfirmation(): string {
  if (isMachinePromptMode()) return collectMachineRecoveryPassphrase(stdoutMachineDriver());
  if (isStdinLinePromptMode()) {
    const passphrase = readStdinAnswer("A recovery passphrase is required on standard input.");
    requireValidPassphrase(passphrase);
    requireMatchingPassphrase(passphrase, readStdinAnswer("A recovery passphrase confirmation is required on standard input."));
    return passphrase;
  }
  const passphrase = readTtyMaskedLine("Recovery passphrase: ");
  requireValidPassphrase(passphrase);
  const confirmation = readTtyMaskedLine("Confirm recovery passphrase: ");
  requireMatchingPassphrase(passphrase, confirmation);
  return passphrase;
}

/** The original import-recovery-bundle.sh prompt: a single passphrase entry, no confirmation (only IMPORT_CONFIRMATION below is a typed phrase). */
function collectImportPassphrase(): string {
  if (isMachinePromptMode()) return collectMachineRecoveryPassphraseNoConfirm(stdoutMachineDriver());
  const passphrase = isStdinLinePromptMode()
    ? readStdinAnswer("A recovery passphrase is required on standard input.")
    : readTtyMaskedLine("Recovery passphrase: ");
  // Only an empty answer is refused here: the length floor applies when a
  // bundle is made, never when one is opened (password-length.ts), so a
  // bundle made under an older count must still reach decryption.
  if (passphrase.length === 0) fail("orbit: A recovery passphrase is required.");
  return passphrase;
}

/** The original import-recovery-bundle.sh confirmation (guarantee #19): the literal "IMPORT RECOVERY" phrase, single attempt in TTY mode. */
function collectImportConfirmation(bundlePath: string): boolean {
  if (isMachinePromptMode()) {
    try {
      collectMachineImportConfirmation(stdoutMachineDriver());
      return true;
    } catch (error) {
      if (error instanceof RecoveryPromptAbortedError) return false;
      throw error;
    }
  }
  writeResult(`This will replace the local document KEK and restore:\n  ${bundlePath}`);
  const answer = isStdinLinePromptMode()
    ? readStdinAnswer("A recovery confirmation is required on standard input.")
    : readTtyLine("Type IMPORT RECOVERY to continue: ");
  return answer === IMPORT_CONFIRMATION_PHRASE;
}

/** restore.sh guarantee #46: either `--yes` with `ORBIT_NONINTERACTIVE_RESTORE=true` (unattended automation — a single flag alone is never sufficient), or the literal "RESTORE" phrase (interactive/machine). Returns a callback: runRestore() calls it exactly once, at restore.sh's own confirmation point (after preflight/capacity, before the checkpoint), never eagerly. */
function makeRestoreConfirmer(useYesFlag: boolean): () => boolean {
  if (useYesFlag) {
    return () => process.env.ORBIT_NONINTERACTIVE_RESTORE === "true";
  }
  return () => {
    if (isMachinePromptMode()) {
      try {
        collectMachineRestoreConfirmation(stdoutMachineDriver());
        return true;
      } catch (error) {
        if (error instanceof RecoveryPromptAbortedError) return false;
        throw error;
      }
    }
    process.stdout.write("This will replace Orbit database contents and encrypted document bytes after a verified recovery checkpoint.\n");
    const answer = isStdinLinePromptMode()
      ? readStdinAnswer("A restore confirmation is required on standard input.")
      : readTtyLine("Type RESTORE to continue: ");
    return answer === RESTORE_CONFIRMATION_PHRASE;
  };
}

// ---------------------------------------------------------------------------
// orbit configure / --init / --set-oidc-secret / --set-deployment-profile /
// --set-scanner / --preflight / --migrate: everything scripts/configure.sh does (#294,
// #1210). File work only, no `docker`. scripts/configure.sh is
// now only the shell that runs this command as a `docker run --rm` one-off
// with the deployment directory mounted at /orbit-deploy (docs/
// engine-events.md, "In-container engine invocation").
//
// Answers for --init and --set-oidc-secret come, in order of precedence,
// from the ORBIT_CONFIGURE_* environment set, the #297
// `ORBIT_CONFIGURE_PROMPTS=machine` line grammar, the operator's terminal
// (the shell passes one through with `docker run -t`), or for the secret a
// single piped line.
// ---------------------------------------------------------------------------

function isConfigureMachinePromptMode(): boolean {
  return process.env.ORBIT_CONFIGURE_PROMPTS === "machine";
}

function stdoutConfigureMachineDriver(): ConfigureMachinePromptDriver {
  return {
    write(line: string): void {
      process.stdout.write(`${line}\n`);
    },
    readLine(): string | undefined {
      return readSyncLine(0);
    },
  };
}

function usageExit(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

function commandConfigureApply(deployDir: string): never {
  try {
    const result = runConfigureApply(deployDir, process.env.ORBIT_IMAGE, {
      trustOrbitImage: process.env.ORBIT_CONFIGURE_TRUST_ORBIT_IMAGE === "1",
    });
    for (const message of result.messages) {
      // The one advisory line goes to stderr, where configure.sh printed it.
      if (message.startsWith("Orbit configure: ignoring")) process.stderr.write(`${message}\n`);
      else process.stdout.write(`${message}\n`);
    }
    process.stdout.write("Orbit configuration is ready. Existing values were preserved.\n");
    process.exit(0);
  } catch (error) {
    if (error instanceof ConfigureEngineRefusal) fail(`orbit: ${error.message}`);
    throw error;
  }
}

/** O1-F1: ORBIT_CONFIGURE_AUTH_MODE, read the same way guided_init reads it in configure.sh (unset means "let the rest of commandConfigureInit decide"). */
function readConfigureAuthMode(): "local" | "oidc" | undefined {
  const raw = process.env.ORBIT_CONFIGURE_AUTH_MODE;
  if (raw === undefined || raw === "") return undefined;
  if (raw === "local" || raw === "oidc") return raw;
  fail("orbit: ORBIT_CONFIGURE_AUTH_MODE must be 'local' or 'oidc'.");
}

// --- terminal prompting for --init / --set-oidc-secret (#1210 D3) ----------
//
// scripts/configure.sh gives the one-off container the operator's terminal
// (`docker run -t`) when there is one, and this engine prompts on it itself,
// as git and ssh do: the questions, validators, wording and retry rules of
// configure.sh's own guided_init / set_oidc_secret, which are deleted.

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

/** One byte from fd 0, blocking; retries EAGAIN, which a TTY stream Node has opened in non-blocking mode returns. undefined at end of input. */
function readTerminalByte(): number | undefined {
  const buffer = Buffer.alloc(1);
  for (;;) {
    try {
      return readSync(0, buffer, 0, 1, null) === 0 ? undefined : buffer[0];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
      Atomics.wait(sleepBuffer, 0, 0, 20);
    }
  }
}

/** A visible line from the terminal; undefined on end of input (Ctrl-D on an empty line). */
function readTerminalLine(promptText: string): string | undefined {
  process.stdout.write(promptText);
  const bytes: number[] = [];
  for (;;) {
    const byte = readTerminalByte();
    if (byte === undefined) return bytes.length > 0 ? Buffer.from(bytes).toString("utf8") : undefined;
    if (byte === 10) return Buffer.from(bytes).toString("utf8");
    if (byte !== 13) bytes.push(byte);
  }
}

/** A hidden line (no echo); undefined on end of input. Ctrl-C restores the terminal and exits 130. */
function readTerminalSecret(promptText: string): string | undefined {
  // Echo goes off before the prompt appears, so nothing typed early is echoed or lost.
  process.stdin.setRawMode(true);
  process.stdout.write(promptText);
  const bytes: number[] = [];
  let ended = false;
  try {
    for (;;) {
      const byte = readTerminalByte();
      if (byte === undefined || (byte === 4 && bytes.length === 0)) {
        ended = true;
        break;
      }
      if (byte === 3) {
        process.stdin.setRawMode(false);
        process.stdout.write("\n");
        process.exit(130);
      }
      if (byte === 13 || byte === 10) break;
      if (byte === 127 || byte === 8) {
        bytes.pop();
        continue;
      }
      bytes.push(byte);
    }
  } finally {
    process.stdin.setRawMode(false);
  }
  process.stdout.write("\n");
  return ended ? undefined : Buffer.from(bytes).toString("utf8");
}

function hasTerminal(): boolean {
  return isatty(0) && isatty(1);
}

/** Why a guided answer could not be collected; commandConfigureInit/SetOidcSecret print it and exit 1, install fails the step. */
class GuidedAnswerStop extends Error {}

/** Where guided questions are asked: the configure command's own terminal, or the install engine's (src/lib/install-terminal.ts). */
interface GuidedPromptIo {
  line(promptText: string): string | undefined;
  secret(promptText: string): string | undefined;
  /** A rejection or advice line. */
  notice(text: string): void;
}

const configureTerminalIo: GuidedPromptIo = {
  line: readTerminalLine,
  secret: readTerminalSecret,
  notice: (text) => process.stderr.write(`${text}\n`),
};

/** Asks until a valid answer or end of input (configure.sh's prompt_* loops). */
function promptUntilValid<T>(io: GuidedPromptIo, promptText: string, validate: (input: string) => T | undefined, rejection: string): T {
  for (;;) {
    const input = io.line(promptText);
    if (input === undefined) throw new GuidedAnswerStop("orbit: Guided configuration was cancelled.");
    const value = validate(input);
    if (value !== undefined) return value;
    io.notice(rejection);
  }
}

/** prompt_auth_mode (ADR-0023 section 1): local accounts by default. */
function promptAuthMode(io: GuidedPromptIo): "local" | "oidc" {
  return promptUntilValid(
    io,
    "Sign in with local accounts only, or also with an identity provider? OIDC can be added later with configure.sh. [local/oidc] (default: local): ",
    (input) => {
      const answer = input.toLowerCase();
      if (answer === "" || answer === "local") return "local" as const;
      if (answer === "oidc") return "oidc" as const;
      return undefined;
    },
    'Enter "local" for local accounts only, or "oidc" to also enable an identity provider.',
  );
}

/**
 * guided_init's answers, from the first source that has them: the
 * ORBIT_CONFIGURE_* environment, the machine-prompt grammar on stdio, or the
 * operator's terminal (`io`, absent when there is none). `authMode` is
 * ORBIT_CONFIGURE_AUTH_MODE, else what the caller already knows. Throws
 * GuidedAnswerStop with configure's own message on anything else.
 */
function collectGuidedInitInput(authMode: "local" | "oidc" | undefined, io: GuidedPromptIo | undefined): GuidedInitInput {
  const envAppUrl = process.env.ORBIT_CONFIGURE_APP_URL;
  const envIssuer = process.env.ORBIT_CONFIGURE_OIDC_ISSUER;
  const envClientId = process.env.ORBIT_CONFIGURE_OIDC_CLIENT_ID;
  const providedCount = [envAppUrl, envIssuer, envClientId].filter((value) => !!value).length;

  if (authMode === "local" && envAppUrl) {
    // guided_init's local-only environment form: APP_URL alone.
    if (envIssuer || envClientId) {
      throw new GuidedAnswerStop("orbit: ORBIT_CONFIGURE_AUTH_MODE=local conflicts with a supplied OIDC issuer/client ID environment set.");
    }
    return { appUrl: envAppUrl, authMode: "local" };
  }
  if (providedCount === 3) {
    if (authMode === "local") {
      throw new GuidedAnswerStop("orbit: ORBIT_CONFIGURE_AUTH_MODE=local conflicts with a supplied OIDC issuer/client ID environment set.");
    }
    return { appUrl: envAppUrl as string, authMode: "oidc", issuer: envIssuer as string, clientId: envClientId as string };
  }
  if (providedCount > 0) {
    throw new GuidedAnswerStop(
      "orbit: Guided configuration requires all of ORBIT_CONFIGURE_APP_URL, ORBIT_CONFIGURE_OIDC_ISSUER and ORBIT_CONFIGURE_OIDC_CLIENT_ID together, not a partial set.",
    );
  }
  if (isConfigureMachinePromptMode()) {
    // O1-F1: a local-only machine-prompt init only ever needs APP_URL.
    const resolvedAuthMode = authMode ?? "oidc";
    try {
      return { ...collectMachineGuidedInit(stdoutConfigureMachineDriver(), resolvedAuthMode), authMode: resolvedAuthMode };
    } catch (error) {
      if (error instanceof ConfigureMachinePromptAbortedError) throw new GuidedAnswerStop("orbit: Guided configuration was cancelled.");
      throw error;
    }
  }
  if (io) {
    const resolvedAuthMode = authMode ?? promptAuthMode(io);
    const appUrl = promptUntilValid(
      io,
      "Public Orbit origin (e.g. https://orbit.your-domain.tld): ",
      (input) => normalizePublicOrigin(input) ?? undefined,
      "Enter a complete https:// public origin with no credentials, path, query, fragment, loopback address or example.com placeholder.",
    );
    if (resolvedAuthMode === "local") return { appUrl, authMode: "local" };
    const issuer = promptUntilValid(
      io,
      "OIDC issuer URL (e.g. https://sso.your-domain.tld/application/o/orbit/): ",
      (input) => (isValidOidcIssuer(input) ? input : undefined),
      "Enter a complete https:// issuer URL with no credentials, query, fragment, loopback address or example.com placeholder.",
    );
    const clientId = promptUntilValid(
      io,
      "OIDC client ID: ",
      (input) => (isValidClientId(input) ? input : undefined),
      "Enter a non-empty OIDC client ID with no whitespace or control characters.",
    );
    return { appUrl, authMode: "oidc", issuer, clientId };
  }
  throw new GuidedAnswerStop(
    "orbit: Guided configuration needs a controlling terminal, or the complete ORBIT_CONFIGURE_APP_URL, ORBIT_CONFIGURE_OIDC_ISSUER and ORBIT_CONFIGURE_OIDC_CLIENT_ID environment set for non-interactive use.",
  );
}

/** set_oidc_secret's answer: machine prompts, one hidden entry on the terminal (no retry), or one raw line piped in. */
function collectOidcSecret(io: GuidedPromptIo | undefined): string {
  if (isConfigureMachinePromptMode()) {
    try {
      return collectMachineOidcSecret(stdoutConfigureMachineDriver());
    } catch (error) {
      if (error instanceof ConfigureMachinePromptAbortedError) {
        throw new GuidedAnswerStop("orbit: could not read a complete OIDC client secret from standard input.");
      }
      throw error;
    }
  }
  if (io) {
    // An empty or oversized answer is refused by applySetOidcSecret.
    const line = io.secret("OIDC client secret (input hidden): ");
    if (line === undefined) throw new GuidedAnswerStop("orbit: Could not read a complete OIDC client secret from the controlling terminal.");
    return line;
  }
  // A single raw line piped in (configure.sh's `read -r` fallback).
  const line = readSyncLine(0);
  if (line === undefined) throw new GuidedAnswerStop("orbit: could not read a complete OIDC client secret from standard input.");
  return line;
}

function commandConfigureInit(deployDir: string): never {
  let input: GuidedInitInput;
  try {
    input = collectGuidedInitInput(readConfigureAuthMode(), hasTerminal() ? configureTerminalIo : undefined);
  } catch (error) {
    if (error instanceof GuidedAnswerStop) fail(error.message);
    throw error;
  }
  try {
    const message = applyGuidedInit(deployDir, input);
    process.stdout.write(`${message}\n`);
    process.exit(0);
  } catch (error) {
    if (error instanceof ConfigureEngineRefusal) fail(`orbit: ${error.message}`);
    throw error;
  }
}

function commandConfigureSetOidcSecret(deployDir: string): never {
  let secret: string;
  try {
    secret = collectOidcSecret(hasTerminal() && !isConfigureMachinePromptMode() ? configureTerminalIo : undefined);
  } catch (error) {
    if (error instanceof GuidedAnswerStop) fail(error.message);
    throw error;
  }
  try {
    const message = applySetOidcSecret(deployDir, secret);
    process.stdout.write(`${message}\n`);
    process.exit(0);
  } catch (error) {
    if (error instanceof ConfigureEngineRefusal) fail(`orbit: ${error.message}`);
    throw error;
  }
}

/**
 * `orbit configure --set-deployment-profile`: standard or processing. #1999
 * (note 73480): a local-model profile is refused here, before its model is
 * looked at, and not in setDeploymentProfile, which the install engine still
 * calls for a deployment already on one.
 */
function commandConfigureSetDeploymentProfile(deployDir: string, preset: string, model: string | undefined): never {
  if (preset === "ai" || preset === "full") fail("orbit: local-model profiles are not offered yet; choose standard or processing.");
  try {
    const message = setDeploymentProfile(deployDir, preset, model);
    process.stdout.write(`${message}\n`);
    process.exit(0);
  } catch (error) {
    if (error instanceof ConfigureEngineRefusal) {
      // Mirrors configure.sh's own `return 2` (usage error) for an invalid
      // preset/model shape, distinct from every other refusal's exit 1.
      if (error.code === "deployment-profile-invalid") {
        usageExit(SET_DEPLOYMENT_PROFILE_USAGE);
      }
      fail(`orbit: ${error.message}`);
    }
    throw error;
  }
}

const SET_SCANNER_USAGE = "orbit: usage: orbit configure --set-scanner <on|off>";

/** `orbit configure --set-scanner on|off` (#1170): DOCUMENT_SCAN_MODE and the scanner-off overlay in one write. */
function commandConfigureSetScanner(deployDir: string, mode: string): never {
  if (mode !== "on" && mode !== "off") usageExit(SET_SCANNER_USAGE);
  try {
    const message = setScannerMode(deployDir, mode);
    process.stdout.write(`${message}\n`);
    process.exit(0);
  } catch (error) {
    if (error instanceof ConfigureEngineRefusal) {
      if (error.code === "scanner-mode-invalid") usageExit(SET_SCANNER_USAGE);
      fail(`orbit: ${error.message}`);
    }
    throw error;
  }
}

/** `orbit configure --preflight|--migrate ...`: the retired scripts/configuration.sh's grammar over the port (#1210 D8). */
function commandConfigureMigration(deployDir: string, args: string[]): never {
  const result = runConfigurationCommand(args, join(deployDir, ".env-orbit"));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exit(result.status);
}

function commandConfigure(deployDir: string, args: string[]): never {
  if (args.length === 0) {
    commandConfigureApply(deployDir);
  }
  const [first, ...rest] = args;
  if (first === "--preflight" || first === "--migrate") commandConfigureMigration(deployDir, args);
  switch (first) {
    case "--init":
      if (rest.length > 0) usageExit("orbit: usage: orbit configure --init");
      commandConfigureInit(deployDir);
      break;
    case "--set-oidc-secret":
      if (rest.length > 0) usageExit("orbit: usage: orbit configure --set-oidc-secret");
      commandConfigureSetOidcSecret(deployDir);
      break;
    case "--set-deployment-profile": {
      const wrongCount = setDeploymentProfileUsage(rest);
      if (wrongCount !== undefined) usageExit(wrongCount);
      const [preset, model] = rest;
      commandConfigureSetDeploymentProfile(deployDir, preset, model);
      break;
    }
    case "--set-scanner":
      if (rest.length !== 1) usageExit(SET_SCANNER_USAGE);
      commandConfigureSetScanner(deployDir, rest[0]);
      break;
    default:
      usageExit(
        `orbit: unknown option ${first} (usage: orbit configure [--init|--set-oidc-secret|--set-deployment-profile PRESET|--set-scanner on|off|--preflight ...|--migrate ...])`,
      );
  }
}

// ---------------------------------------------------------------------------
// Scratch-directory cleanup for backup/restore (#1151 O1-R1). Each of
// commandBackup's --verify branch and commandRestore's --recover and
// <backup.tar> branches creates a private mkdtempSync workDir under
// os.tmpdir() that can hold decrypted document bytes and database dumps
// while the command runs. The success path in each branch calls
// `process.exit(0)`, which terminates immediately without running a pending
// `finally`, so callers never call process.exit() from inside the wrapped
// callback. No signal handler: the engine is crash-only, and a listener
// could only run once the synchronous docker step returned, turning Ctrl-C
// into exit 0. A signal ends the process by the signal.
function removeScratchDirectory(workDir: string): void {
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // Best effort: nothing more useful to do if removal itself fails.
  }
}

/** Runs `run`, always removing `workDir` afterward, on normal return or a thrown error. `run` must never call process.exit() itself; callers call it, with the result of `run`, only after this returns. */
function withScratchDirectory<T>(workDir: string, run: () => T): T {
  try {
    return run();
  } finally {
    removeScratchDirectory(workDir);
  }
}

// Hidden/experimental, mirroring __install-transaction-rehearse and
// __restore-engine-rehearse above: exercises how a backup/restore command
// ends on SIGINT/SIGTERM, end-to-end for src/cli/orbit.test.ts, without
// needing a real docker backup/restore run to create a window to signal
// during.
//
// Blocks the same way the real docker-compose adapters block (a
// synchronous spawnSync call), rather than a pure-JS wait. On a real Ctrl-C
// the terminal's SIGINT reaches the whole foreground process group, so the
// blocked `docker` child and this process both receive it. Spawning a real
// `sleep` child here, signalled as a process group, reproduces that
// sequence; with no handler installed, the signal ends this process.
function commandScratchDirectorySignalRehearse(sleepSeconds: string): never {
  const workDir = mkdtempSync(join(tmpdir(), "orbit-scratch-signal-rehearse-"));
  withScratchDirectory(workDir, () => {
    process.stdout.write(`workDir=${workDir}\n`);
    spawnSync("sleep", [sleepSeconds]);
  });
  process.exit(0);
}

/**
 * restore.sh's test switches, which scripts/test-backup-restore.sh still sets
 * on `bash scripts/restore.sh` and the shell forwards (#1211 build step 5).
 * Inert unless ORBIT_RESTORE_TEST_MODE=true. Each maps onto a seam the
 * engine already had: the durability hooks (journal sync failures), the
 * orchestration hooks (a cutover failure, a hard kill) and
 * beforeCheckpointRestore (a checkpoint that will not reapply).
 */
function restoreTestHooksFromEnvironment(): { hooks: RestoreDurabilityHooks; testHooks: RestoreOrchestrationTestHooks } {
  const env = process.env;
  if (env.ORBIT_RESTORE_TEST_MODE !== "true") return { hooks: {}, testHooks: {} };
  const syncStage = env.ORBIT_RESTORE_TEST_SYNC_FAILURE_STAGE ?? "";
  const failureStage = env.ORBIT_RESTORE_TEST_FAILURE_STAGE ?? "";
  const requested = (): never => {
    throw new Error("A restore test failure was requested.");
  };
  return {
    hooks: {
      beforeJournalFileSync: (state) => {
        if (syncStage === "journal-file" || (syncStage === "journal-replacement" && state !== "checkpointed")) requested();
      },
      beforeJournalDirectorySync: (state) => {
        if (syncStage === "journal-directory" || (syncStage === "journal-replacement-directory" && state !== "checkpointed")) requested();
      },
      beforeCheckpointRestore: () => {
        if (failureStage === "checkpoint-restore" || env.ORBIT_RESTORE_TEST_CHECKPOINT_FAILURE === "true") requested();
      },
    },
    testHooks: {
      afterCheckpoint: () => {
        if (env.ORBIT_RESTORE_TEST_HARD_INTERRUPT_STAGE !== "after-checkpoint") return;
        // As abrupt as restore.sh's `kill -KILL "$$"`: no finally block, no
        // dispose(). Inside the one-off, node is PID 1, which ignores a
        // SIGKILL sent from inside its own namespace, so exit straight
        // after with the status a SIGKILL would have left.
        process.kill(process.pid, "SIGKILL");
        process.exit(137);
      },
      afterDocumentsReplaced: () => {
        if (failureStage === "after-document-replacement") {
          throw new BackupRestoreCliRefusal("cutover/test-failure requested; prior state will be restored.", "test-failure-requested");
        }
      },
    },
  };
}

function commandBackup(deployDir: string, args: string[], directories: BackupRestoreDirectories): never {
  requireDeploymentContext("backup");
  const paths = resolveBackupRestorePaths(deployDir, directories);
  const adapter = createInContainerAdapter();

  if (args[0] === "--verify") {
    if (args.length !== 2 || !args[1]) fail("orbit: usage: orbit backup --verify <backup.tar>");
    const documentKekHex = readDocumentKekHex(paths.documentKekFile);
    const target = resolve(args[1]);
    const workDir = mkdtempSync(join(tmpdir(), "orbit-backup-verify-"));
    withScratchDirectory(workDir, () => {
      verifyBackupBundle(target, documentKekHex, workDir, adapter);
      writeResult(`Orbit backup is valid: ${target}`);
    });
    process.exit(0);
  }

  if (args.length !== 0) fail("orbit: usage: orbit backup [--verify <backup.tar>]");
  preflightPostgresClient();
  const result = runBackup({
    backupDirectory: paths.backupDirectory,
    documentKekHex: () => readDocumentKekHex(paths.documentKekFile),
    documentKekFile: paths.documentKekFile,
    deploymentDirectory: deployDir,
    adapter,
    now: new Date(),
  });
  writeResult(`Orbit backup created: ${result.finalTarPath}`);
  process.exit(0);
}

/** Where this image's migrations live: boot's resolveMigrationsFolder (src/server/boot.ts), resolved against the image's working directory. */
function imageMigrationsFolder(): string {
  return resolve(process.env.DRIZZLE_MIGRATIONS_PATH ?? "drizzle");
}

/**
 * #1965: this image's own migration hashes, read with the reader boot's
 * integrity check uses, so the restore preflight and boot compare a backup's
 * journal against the same list. An image whose list cannot be read refuses
 * before anything is staged.
 */
function readImageMigrationHashes(): string[] {
  try {
    return readExpectedMigrationHashesSync(imageMigrationsFolder()).map((entry) => entry.hash);
  } catch {
    fail("orbit: preflight/migrations failed; this Orbit's own migration list couldn't be read. Nothing was changed.");
  }
}

function commandRestore(deployDir: string, args: string[], directories: BackupRestoreDirectories): never {
  requireDeploymentContext("restore");
  const paths = resolveBackupRestorePaths(deployDir, directories);
  const restorePaths = deriveRestorePaths(paths.backupDirectory, paths.documentKekFile, deployDir);
  const adapter = createInContainerAdapter();
  const { hooks, testHooks } = restoreTestHooksFromEnvironment();
  // #2014: only exactly `yes` claims a journal that names no install; the engine decides that.
  const restoreClaim = process.env.ORBIT_RESTORE_CLAIM;

  const usage =
    "orbit: usage: orbit restore [--yes] <backup.tar> | orbit restore [--owner-check] --preflight <backup.tar> | orbit restore [--owner-check] --recover | orbit restore [--owner-check] --finish | orbit restore --owner-check";
  let yesFlag = false;
  let recoverMode = false;
  let finishMode = false;
  let preflightOnly = false;
  let ownerCheck = false;
  let backupFile: string | undefined;
  for (const arg of args) {
    if (arg === "--owner-check") {
      ownerCheck = true;
      continue;
    }
    if (arg === "--yes") {
      yesFlag = true;
      continue;
    }
    if (arg === "--recover") {
      recoverMode = true;
      continue;
    }
    if (arg === "--preflight") {
      preflightOnly = true;
      continue;
    }
    if (arg === "--finish") {
      finishMode = true;
      continue;
    }
    if (backupFile === undefined) {
      backupFile = arg;
      continue;
    }
    fail(usage);
  }
  // --preflight only validates (amendment E3a): it never asks, so --yes has
  // nothing to answer, and it never recovers.
  if (preflightOnly && (yesFlag || recoverMode)) fail("orbit: usage: --preflight accepts neither --yes nor --recover");
  // #2014: restore.sh asks whose restore it is before it writes its marker or
  // stops Orbit. Exit 0 is "go on"; a refusal is printed like any other. With
  // --preflight the bundle check follows in the same run.
  if (ownerCheck && yesFlag) fail("orbit: usage: --owner-check does not accept --yes");
  if (ownerCheck && !preflightOnly && backupFile !== undefined) fail("orbit: usage: --owner-check takes a backup only with --preflight");

  // The shell runs --finish once Orbit is healthy on the restored data.
  if (finishMode) {
    if (backupFile !== undefined || yesFlag || recoverMode || preflightOnly) fail("orbit: usage: --finish accepts no other arguments");
    if (ownerCheck) {
      answerRestoreOwnerCheck(restorePaths, "finish", restoreClaim);
      process.exit(0);
    }
    runFinishRestore({ paths: restorePaths, restoreClaim });
    process.exit(0);
  }

  if (recoverMode) {
    if (backupFile !== undefined || yesFlag) fail("orbit: usage: --recover accepts no other arguments");
    if (ownerCheck) {
      answerRestoreOwnerCheck(restorePaths, "recover", restoreClaim);
      process.exit(0);
    }
    const workDir = mkdtempSync(join(tmpdir(), "orbit-restore-recover-"));
    withScratchDirectory(workDir, () => {
      runRecoverRestore({ adapter, paths: restorePaths, workDir, hooks, restoreClaim });
      writeResult("Orbit recovery completed; the prior database, document tree, and key state were restored.");
    });
    process.exit(0);
  }

  if (ownerCheck) {
    answerRestoreOwnerCheck(restorePaths, "restore", restoreClaim);
    if (!preflightOnly) process.exit(0);
  }
  if (backupFile === undefined) fail(usage);
  const imageMigrationHashes = readImageMigrationHashes();
  const documentKekHex = readDocumentKekHex(paths.documentKekFile);
  preflightPostgresClient();
  const workDir = mkdtempSync(join(tmpdir(), "orbit-restore-"));
  withScratchDirectory(workDir, () => {
    runRestore({
      backupTarPath: resolve(backupFile),
      documentKekHex,
      paths: restorePaths,
      adapter,
      imageMigrationHashes,
      workDir,
      confirm: makeRestoreConfirmer(yesFlag),
      confirmedByYesFlag: yesFlag,
      hooks,
      testHooks,
      preflightOnly,
      restoreClaim,
    });
    // A passed preflight prints nothing: restore.sh goes on to stop Orbit.
    if (!preflightOnly) writeResult("Orbit restore completed successfully.");
  });
  process.exit(0);
}

function commandExportRecoveryBundle(deployDir: string, args: string[], directories: BackupRestoreDirectories): never {
  requireDeploymentContext("export-recovery-bundle");
  if (args.length !== 1 || !args[0]) fail("orbit: usage: orbit export-recovery-bundle <backup.tar>");
  const paths = resolveBackupRestorePaths(deployDir, directories);
  const documentKekHex = readDocumentKekHex(paths.documentKekFile);
  const adapter = createInContainerAdapter();
  const result = runExportRecoveryBundle({
    sourceBundlePath: resolve(args[0]),
    documentKekHex,
    documentKekFile: paths.documentKekFile,
    // export-recovery-bundle.sh asked only once the source bundle had passed --verify.
    collectPassphrase: collectRecoveryPassphraseWithConfirmation,
    backupDirectory: paths.backupDirectory,
    deploymentDirectory: deployDir,
    adapter,
    now: new Date(),
  });
  writeResult(`Orbit recovery bundle created: ${result.finalPath}`);
  process.exit(0);
}

function commandImportRecoveryBundle(deployDir: string, args: string[], directories: BackupRestoreDirectories): never {
  requireDeploymentContext("import-recovery-bundle");
  // --preflight (amendment E3a): check the bundle while Orbit still runs, asking nothing.
  const preflightOnly = args[0] === "--preflight";
  const bundleArgs = preflightOnly ? args.slice(1) : args;
  if (bundleArgs.length !== 1 || !bundleArgs[0]) fail("orbit: usage: orbit import-recovery-bundle [--preflight] <recovery.tar>");
  const recoveryBundlePath = resolve(bundleArgs[0]);
  const paths = resolveBackupRestorePaths(deployDir, directories);
  const adapter = createInContainerAdapter();
  const { hooks, testHooks } = restoreTestHooksFromEnvironment();
  // import-recovery-bundle.sh's order: the archive is checked before the
  // passphrase is asked for, and the key is decrypted before IMPORT RECOVERY.
  runImportRecoveryBundle({
    recoveryBundlePath,
    passphrase: collectImportPassphrase,
    liveDocumentKekFile: paths.documentKekFile,
    backupDirectory: paths.backupDirectory,
    deploymentDirectory: deployDir,
    adapter,
    imageMigrationHashes: readImageMigrationHashes(),
    importConfirmed: () => collectImportConfirmation(recoveryBundlePath),
    confirmRestore: makeRestoreConfirmer(false),
    beforeRestore: preflightPostgresClient,
    checkPostgresClient: preflightPostgresClient,
    hooks,
    testHooks,
    preflightOnly,
  });
  if (!preflightOnly) writeResult("Orbit recovery import completed successfully.");
  process.exit(0);
}

// Scenario shape for the hidden __install-transaction-rehearse subcommand
// below: JSON-serialisable so it can be handed to a child process for the
// SIGKILL interruption characterization test in
// src/lib/install-transaction.test.ts. Not a documented interface.
interface RehearsalScenario {
  targetDir: string;
  managedPaths: ManagedPath[];
  steps: RehearsalStep[];
}

type RehearsalStep =
  | { kind: "write"; path: string; contentBase64: string; mode?: number }
  | { kind: "commitMove"; path: string; type: "file" | "directory" }
  | { kind: "mkdir"; path: string }
  | { kind: "pause"; resumeSignalPath: string }
  | { kind: "commit" };

// Blocks the event loop synchronously (Node has no sync sleep primitive
// otherwise) so a test harness has a stable window to SIGKILL this process
// mid-transaction, mirroring how scripts/test-install-acceptance.sh waits
// for a known installer log line before its own kill -9.
function blockUntil(predicate: () => boolean, pollMs = 25): void {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  while (!predicate()) {
    Atomics.wait(signal, 0, 0, pollMs);
  }
}

// Hidden/experimental: exercises InstallTransaction end-to-end for issue
// #295 slice 1's interruption characterization test. Never invoked by any
// shipped install/update/check flow, and deliberately undocumented in the
// usage message below.
// #1988 ruling Q: the test stop point inside the engine's copy of the
// originals, ORBIT_INSTALL_TEST_STOP_IN_COPY=<n>:<marker file>, read from the
// environment as the other ORBIT_INSTALL_TEST_* kill points are (production
// install.sh passes none of them). Once <n> managed paths are copied it
// writes its pid to the marker file and waits for a signal to kill it (two
// minutes at most, as the fake docker's own hang; then the start fails).
function stopInCopyHook(): ((copied: number) => void) | undefined {
  const match = /^([1-9][0-9]{0,3}):(\/.+)$/u.exec(process.env.ORBIT_INSTALL_TEST_STOP_IN_COPY ?? "");
  if (!match) return undefined;
  const stopAt = Number(match[1]);
  const marker = match[2];
  return (copied) => {
    if (copied !== stopAt) return;
    writeFileSync(marker, String(process.pid));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
    throw new Error("The test stop point inside the copy was never killed.");
  };
}

// #2010: the test stop point between the rename of the copy to
// rollback/original and its sign, ORBIT_INSTALL_TEST_STOP_BEFORE_SIGN=<marker
// file>. It writes its pid to the marker file and waits for a signal to kill
// it, as the stop point inside the copy does.
function stopBeforeSignHook(): (() => void) | undefined {
  const marker = process.env.ORBIT_INSTALL_TEST_STOP_BEFORE_SIGN ?? "";
  if (!marker.startsWith("/")) return undefined;
  return () => {
    writeFileSync(marker, String(process.pid));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
    throw new Error("The test stop point before the sign was never killed.");
  };
}

function commandInstallTransactionRehearse(scenarioPath: string): never {
  const scenario = JSON.parse(readFileSync(scenarioPath, "utf8")) as RehearsalScenario;
  const transaction = InstallTransaction.begin(scenario.targetDir, scenario.managedPaths, { afterPathCopied: stopInCopyHook(), beforeSign: stopBeforeSignHook() });
  try {
    for (const step of scenario.steps) {
      switch (step.kind) {
        case "write":
          transaction.writeStagedFile(step.path, Buffer.from(step.contentBase64, "base64"), step.mode);
          break;
        case "commitMove":
          transaction.commitMove(step.path, step.type);
          break;
        case "mkdir":
          transaction.ensureManagedDirectory(step.path);
          break;
        case "pause":
          process.stdout.write("phase=paused\n");
          blockUntil(() => existsSync(step.resumeSignalPath));
          break;
        case "commit":
          transaction.commit();
          break;
      }
    }
  } finally {
    transaction.dispose();
  }
  process.exit(0);
}

// Scenario shape and fake adapter for the hidden __restore-engine-rehearse
// subcommand below: exercises RestoreRun/recoverRestore (issue #296 slice 3)
// end-to-end, including a real, self-delivered SIGKILL at a chosen mutating
// step, for the interruption characterization test in
// src/lib/restore-engine.interruption.test.ts. Not a documented interface,
// and — unlike the install-transaction rehearsal, which pauses for an
// external kill — this mirrors restore.sh's own test harness
// (ORBIT_RESTORE_TEST_HARD_INTERRUPT_STAGE) by having the process signal
// itself once the target step completes: deterministic, no race window.
// The "Docker/Postgres" this fake adapter stands in for are a real
// on-disk document tree and a JSON file (never a live daemon) — restore.sh
// itself is not invoked or modified.
interface RestoreRehearsalDocumentSpec {
  storageKey: string;
  contentLength: number;
  fillByte: number;
}

interface RestoreRehearsalScenario {
  backupDirectory: string;
  documentKekFile: string;
  liveDocumentsRoot: string;
  liveDatabaseFile: string;
  original: RestoreRehearsalDocumentSpec;
  updated: RestoreRehearsalDocumentSpec;
  mode: "forward" | "recover";
  hardKillAfter?: "checkpoint" | "documents-replaced" | "database-restored";
}

const REHEARSAL_DOCUMENT_ID = "11111111-1111-4111-8111-111111111111";

function buildCorrespondenceReports(spec: RestoreRehearsalDocumentSpec): CorrespondenceReports {
  return {
    crypto: `${REHEARSAL_DOCUMENT_ID}|${spec.storageKey}|${spec.contentLength}|available\n`,
    visible: `${REHEARSAL_DOCUMENT_ID}|available|${spec.storageKey}|${spec.contentLength}\n`,
    attachments: "",
    staging: "",
    documentStaging: "",
    transientCount: "0",
  };
}

function buildDocumentTree(root: string, spec: RestoreRehearsalDocumentSpec): void {
  rmSync(root, { recursive: true, force: true });
  const objectDir = join(root, "objects", spec.storageKey.slice(0, 2), spec.storageKey.slice(2, 4));
  mkdirSync(objectDir, { recursive: true });
  mkdirSync(join(root, "staging"), { recursive: true });
  writeFileSync(join(objectDir, `${spec.storageKey}.bin`), Buffer.alloc(spec.contentLength, spec.fillByte));
}

function writeFakeDatabaseBlob(path: string, spec: RestoreRehearsalDocumentSpec): void {
  writeFileSync(path, JSON.stringify({ reports: buildCorrespondenceReports(spec) }), { mode: 0o600 });
}

function lookupReportField(reports: CorrespondenceReports, query: string): string {
  const entry = (Object.entries(CORRESPONDENCE_QUERIES) as Array<[keyof CorrespondenceReports, string]>).find(([, text]) => text === query);
  if (!entry) throw new Error("orbit: rehearsal fake adapter received an unrecognised correspondence query");
  return reports[entry[0]];
}

/** The rehearsal's fake database has no journal of its own: it reports, and the rehearsal's image expects, this one list (#1965). */
const REHEARSAL_MIGRATION_HASHES: readonly string[] = ["rehearsal-migration"];

class RestoreRehearsalFakeAdapter implements RestoreDockerAdapter {
  private readonly stageContents = new Map<string, CorrespondenceReports>();
  private appRunning = true;

  constructor(
    private readonly liveDocumentsRoot: string,
    private readonly liveDatabaseFile: string,
  ) {}

  dumpDatabase(outputPath: string): void {
    copyFileSync(this.liveDatabaseFile, outputPath);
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
  stopApp(): boolean {
    this.appRunning = false;
    return true;
  }
  startApp(): boolean {
    this.appRunning = true;
    return true;
  }
  createStageDatabase(): void {
    // No real database in this fake: restoreDumpToDatabase records content
    // keyed by name, which is all queryReport needs.
  }
  dropStageDatabase(name: string): void {
    this.stageContents.delete(name);
  }
  listStageDatabases(): string[] {
    return [...this.stageContents.keys()];
  }
  restoreDumpToDatabase(name: string, dumpPath: string): boolean {
    const blob = JSON.parse(readFileSync(dumpPath, "utf8")) as { reports: CorrespondenceReports };
    this.stageContents.set(name, blob.reports);
    return true;
  }
  restoreActiveDatabase(dumpPath: string): boolean {
    copyFileSync(dumpPath, this.liveDatabaseFile);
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
    if (!reports) throw new Error("orbit: rehearsal fake adapter has no staged content for this database name");
    return lookupReportField(reports, query);
  }
  queryAppliedMigrations(): string[] {
    return [...REHEARSAL_MIGRATION_HASHES];
  }
  restoreMigrationJournalToDatabase(): boolean {
    return true;
  }
  queryActiveReport(query: string): string {
    const blob = JSON.parse(readFileSync(this.liveDatabaseFile, "utf8")) as { reports: CorrespondenceReports };
    return lookupReportField(blob.reports, query);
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

/**
 * Builds a real, fully-valid backup bundle (five members, HMAC-signed,
 * encrypted document archive — everything verifyBackupBundle/runRestore
 * themselves require) from a document tree + fake database JSON blob, using
 * a throwaway BackupDockerAdapter pointed at that content — not the
 * scenario's own "live" adapter/state, which must stay untouched until
 * runRestore's real cutover mutates it. This is what makes the rehearsal
 * below exercise the true orchestrated flow (issue #296 slice 4): the
 * "updated" bundle runRestore() consumes is produced exactly the way
 * `orbit backup` would produce one, via the same createBackupBundle
 * (slice 2) the real command calls.
 */
function buildRehearsalUpdateBundle(spec: RestoreRehearsalDocumentSpec, documentKekHex: string, scratchRoot: string): string {
  const sourceRoot = join(scratchRoot, "source");
  const documentsRoot = join(sourceRoot, "documents");
  mkdirSync(documentsRoot, { recursive: true });
  buildDocumentTree(documentsRoot, spec);
  const databaseFile = join(sourceRoot, "database.json");
  writeFakeDatabaseBlob(databaseFile, spec);

  const sourceAdapter: BackupDockerAdapter = {
    stopApp(): void {},
    startApp(): void {},
    dumpDatabase(outputPath: string): void {
      copyFileSync(databaseFile, outputPath);
    },
    pgRestoreListOk(dumpPath: string): boolean {
      try {
        JSON.parse(readFileSync(dumpPath, "utf8"));
        return true;
      } catch {
        return false;
      }
    },
    collectDocumentsArchive(outputPath: string): void {
      createTar(documentsRoot, outputPath, ["."]);
    },
    // This rehearsal only exercises runBackup, never runExportRecoveryBundle,
    // so there is nothing for this throwaway adapter to record.
    recordRecoveryBundleExported(): void {},
  };

  const bundleDirectory = join(scratchRoot, "bundle-source");
  const result = runBackup({ backupDirectory: bundleDirectory, documentKekHex, adapter: sourceAdapter, now: new Date() });
  return result.finalTarPath;
}

function commandRestoreEngineRehearse(scenarioPath: string): never {
  const scenario = JSON.parse(readFileSync(scenarioPath, "utf8")) as RestoreRehearsalScenario;
  const adapter = new RestoreRehearsalFakeAdapter(scenario.liveDocumentsRoot, scenario.liveDatabaseFile);
  const paths = deriveRestorePaths(scenario.backupDirectory, scenario.documentKekFile);

  if (scenario.mode === "recover") {
    const workDir = mkdtempSync(join(scenario.backupDirectory, ".rehearsal-recover-work."));
    try {
      recoverRestore({ adapter, paths, workDir });
      process.stdout.write("outcome=recovered\n");
      process.exit(0);
    } catch (error) {
      process.stdout.write(`outcome=failed message=${(error as Error).message}\n`);
      process.exit(1);
    }
  }

  buildDocumentTree(scenario.liveDocumentsRoot, scenario.original);
  writeFakeDatabaseBlob(scenario.liveDatabaseFile, scenario.original);

  const documentKekHex = readFileSync(scenario.documentKekFile, "utf8").replace(/[\r\n]+$/, "");
  const bundleScratchDir = mkdtempSync(join(scenario.backupDirectory, ".rehearsal-updated-bundle."));
  const updatedBundlePath = buildRehearsalUpdateBundle(scenario.updated, documentKekHex, bundleScratchDir);

  // Drives the real orchestrated flow (src/lib/backup-restore-cli.ts's
  // runRestore — the same function `orbit restore` itself calls), not a
  // hand-assembled sequence of RestoreRun calls: this is what "extends the
  // SIGKILL rehearsal matrix to cover the orchestrated flow" means in
  // practice — the staged-bundle preflight and check_capacity (#11-12) now
  // run for real ahead of the checkpoint, and the SIGKILL points below are
  // the same testHooks the orchestration itself exposes, not steps
  // duplicated here.
  const workDir = mkdtempSync(join(scenario.backupDirectory, ".rehearsal-work."));
  try {
    const result = runRestore({
      backupTarPath: updatedBundlePath,
      documentKekHex,
      paths,
      adapter,
      imageMigrationHashes: REHEARSAL_MIGRATION_HASHES,
      workDir,
      confirm: () => true,
      testHooks: {
        afterCheckpoint: () => {
          if (scenario.hardKillAfter === "checkpoint") process.kill(process.pid, "SIGKILL");
        },
        afterDocumentsReplaced: () => {
          if (scenario.hardKillAfter === "documents-replaced") process.kill(process.pid, "SIGKILL");
        },
        afterDatabaseRestored: () => {
          if (scenario.hardKillAfter === "database-restored") process.kill(process.pid, "SIGKILL");
        },
      },
    });
    process.stdout.write(`outcome=${result.outcome}\n`);
    process.exit(0);
  } catch (error) {
    process.stdout.write(`outcome=failed message=${(error as Error).message}\n`);
    process.exit(1);
  }
}

// `orbit install|update --dir /orbit-deploy [--action install|update|auto]
// [--outcome FILE]` (#1212): the install engine, run only by
// scripts/install.sh as a disposable one-off from the image it has just
// resolved and verified (build note F1). The shell hands over what it knows
// as environment: ORBIT_IMAGE (the verified digest reference),
// ORBIT_INSTALL_HOST_FACTS (its Docker facts, F3), ORBIT_CHANNEL,
// COMPOSE_PROJECT_NAME, ORBIT_INSTALLER_PLAIN, ORBIT_INSTALL_INTERACTIVE (it
// had a terminal and passed it through), ORBIT_INSTALLER_ELAPSED (seconds
// already spent, so event times continue), the ORBIT_CONFIGURE_* answers,
// and ORBIT_LAUNCHER_CONFIG_TREE (the launcher's directory, mounted) or
// ORBIT_LAUNCHER_CONFIG_TREE_UNAVAILABLE (why it could not be). It reads the
// result back from FILE: what to start and how the run ended
// (docs/engine-events.md, "In-container engine invocation").

const IMMUTABLE_REFERENCE = /^[A-Za-z0-9._:/-]+@sha256:[0-9a-f]{64}$/;
/** install.sh:148-151 (ORBIT_CHANNEL). */
const CHANNEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The install engine's terminal: raw mode, so Ctrl-C arrives as a byte the
 * engine handles (rolling back) rather than a signal it could not act on
 * while blocked reading, with the line echoed by hand.
 */
function installTerminal(): InstallTerminal {
  const read = (promptText: string, echo: boolean): string | undefined => {
    process.stdout.write(promptText);
    process.stdin.setRawMode(true);
    const bytes: number[] = [];
    try {
      for (;;) {
        const byte = readTerminalByte();
        if (byte === undefined || (byte === 4 && bytes.length === 0)) {
          process.stdout.write("\r\n");
          return undefined;
        }
        if (byte === 3) {
          process.stdout.write("\r\n");
          throw declined();
        }
        if (byte === 13 || byte === 10) {
          process.stdout.write("\r\n");
          return Buffer.from(bytes).toString("utf8");
        }
        if (byte === 127 || byte === 8) {
          if (bytes.length > 0) {
            bytes.pop();
            if (echo) process.stdout.write("\b \b");
          }
          continue;
        }
        if (byte < 32) continue;
        bytes.push(byte);
        if (echo) process.stdout.write(Buffer.from([byte]));
      }
    } finally {
      process.stdin.setRawMode(false);
    }
  };
  return {
    write: (text) => process.stdout.write(text),
    readLine: (promptText) => read(promptText, true),
    readSecret: (promptText) => read(promptText, false),
  };
}

function guidedIoFor(terminal: InstallTerminal | undefined): GuidedPromptIo | undefined {
  if (!terminal) return undefined;
  return {
    line: (promptText) => terminal.readLine(promptText),
    secret: (promptText) => terminal.readSecret(promptText),
    notice: (text) => terminal.write(`${text}\n`),
  };
}

/**
 * A plan value as install.sh prints it on the plan line (#1984): UTF-8,
 * every byte outside A-Z a-z 0-9 and `/ . _ ~ -` as %XX, so a value has no
 * space, `=`, `%` or control character of its own; decodeURIComponent
 * gives it back.
 */
function percentEncodePlanValue(value: string): string {
  let encoded = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const char = String.fromCharCode(byte);
    encoded += /^[A-Za-z0-9/._~-]$/u.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return encoded;
}

function outcomeLines(outcome: InstallOutcome): string[] {
  const clean = (value: string) => value.replace(/[\r\n]+/g, " ");
  switch (outcome.status) {
    case "ok":
      if (outcome.choice) {
        // #2001: a choosing run's update: what was chosen, no plan and no plan facts.
        return [
          "status=ok",
          "choice=1",
          `action=${outcome.action}`,
          `recreate=${outcome.recreate ? 1 : 0}`,
          ...(outcome.configure ? ["configure=1", `profile=${outcome.profile}`, `scanner=${outcome.scanner}`] : []),
        ];
      }
      if (outcome.plan) {
        return [
          "status=ok",
          "plan=1",
          `action=${outcome.action}`,
          `profile=${outcome.profile}`,
          `scanner=${outcome.scanner}`,
          // #1998: a Configure's plan; profile and scanner are its answers.
          ...(outcome.configure ? ["configure=1"] : []),
          `from-version=${outcome.fromVersion}`,
          `from-digest=${outcome.fromDigest}`,
          `from-profile=${outcome.fromProfile}`,
          `from-scanner=${outcome.fromScanner}`,
          `to-version=${outcome.toVersion}`,
          `to-digest=${outcome.toDigest}`,
          `folder=${percentEncodePlanValue(outcome.folder)}`,
          `backup-dir=${percentEncodePlanValue(outcome.backupDir)}`,
          `database-volume=${outcome.databaseVolume ?? ""}`,
          `recreate=${outcome.recreate ? 1 : 0}`,
          `missing-config=${outcome.missingConfig.join(" ")}`,
        ];
      }
      return [
        "status=ok",
        `fresh=${outcome.fresh ? 1 : 0}`,
        `profile=${outcome.selectedProfile}`,
        `scanner=${outcome.scanner}`,
        `model-pull=${outcome.modelPullRequested ? 1 : 0}`,
        `database-volume=${outcome.databaseVolume ?? ""}`,
        `recreate=${outcome.recreate ? 1 : 0}`,
        // #1542: only when a profile change dropped an optional service.
        ...(outcome.droppedServices?.length ? [`drop-services=${outcome.droppedServices.join(" ")}`] : []),
      ];
    case "failed":
      return [
        "status=failed",
        `phase=${outcome.phase}`,
        `component=${outcome.component}`,
        `reason=${outcome.reason}`,
        `action=${outcome.action}`,
        `message=${clean(outcome.message)}`,
      ];
    case "stopped":
      return ["status=stopped", `message=${clean(outcome.message)}`];
    case "repair":
      return ["status=repair"];
  }
}

/** The result install.sh reads: key=value lines, owner-only, the operator's. */
function writeInstallOutcome(path: string | undefined, outcome: InstallOutcome): void {
  if (!path) return;
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try {
    applyHostOwnership(path);
    writeSync(descriptor, `${outcomeLines(outcome).join("\n")}\n`);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * The write-ahead journal install.sh's rollback reads: one line per managed
 * path the engine may create in the target, a file as its relative path and
 * a directory it owns whole with a trailing slash, written beside the outcome
 * before the first write. The shell removes only these and moves anything
 * else new aside, a file the person put inside a directory the engine created
 * included, rather than deleting it (redesign r5 section 2).
 */
function writeInstallJournal(outcomePath: string | undefined): void {
  if (!outcomePath) return;
  const names = buildManagedPaths(DEPLOYMENT_ASSETS).map((entry) => (entry.type === "directory" ? `${entry.path}/` : entry.path));
  const path = join(dirname(outcomePath), "written");
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try {
    applyHostOwnership(path);
    writeSync(descriptor, `${names.join("\n")}\n`);
  } finally {
    closeSync(descriptor);
  }
}

const UPDATE_PREFLIGHT_USAGE = "orbit: usage: orbit update --preflight --dir <deployment>";

/**
 * `orbit update --preflight --dir <deployment>` (#1779, note 58520 A): run by
 * install.sh as a compose one-off on orbit-app, from the new image, while the
 * old version still runs. Asks the live database whether this release's
 * contract migrations would refuse. stdout: `update-preflight: ready` (exit 0),
 * or a blocked line per precondition and its remedy (exit 1). Anything else is
 * exit 2 with a bounded reason: no SQL, no connection string. Sends only
 * reads. Readiness only: the backup's sizes come from `--measure` (#1986).
 */
function commandUpdatePreflight(deployDirArg: string | undefined, args: string[]): void {
  if (!isRunningAsEngineContainer()) fail("orbit: update runs only inside the Orbit image, started by scripts/install.sh.");
  if (args.length !== 0) usageExit(UPDATE_PREFLIGHT_USAGE);
  if (!deployDirArg) usageExit(`orbit: update --preflight requires --dir <deployment> (${UPDATE_PREFLIGHT_USAGE.slice("orbit: ".length)})`);
  const targetDir = resolve(deployDirArg);
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) usageExit("orbit: update --preflight: the deployment directory is not a directory.");
  const unchecked = (reason: string): never => usageExit(`orbit: the database's readiness for this release could not be checked; ${reason}`);
  runUpdatePreflight({
    query: createReadOnlyQuery(),
    migrationsFolder: imageMigrationsFolder(),
    emit: (line) => process.stdout.write(`${line}\n`),
  }).then(
    (result) => process.exit(result.exitCode),
    (error: unknown) => {
      if (error instanceof RestoreEngineRefusal) unchecked(error.message);
      if (error instanceof MigrationIntegrityError) unchecked("this image's migrations could not be read.");
      unchecked("a query did not return the expected answer.");
    },
  );
}

const UPDATE_MEASURE_USAGE = "orbit: usage: orbit update --measure --dir <deployment>";

/** One measurement of `orbit update --measure`, any failure of it refused with `reason` (#1986). */
function measuredOrRefused(measurement: () => number, reason: string): number {
  try {
    return measurement();
  } catch {
    throw new RestoreEngineRefusal(reason, "capacity-measurement-invalid");
  }
}

/**
 * `orbit update --measure --dir <deployment>` (#1986, the note "measuring
 * becomes its own step"): run by install.sh as a second compose one-off on
 * orbit-app, from the new image, after a ready preflight; no total time
 * limit (the installer stops it after its stall time without a new line). Measures what the update's backup needs room for, as the restore
 * capacity check measures it, in a read-only session; a document folder it
 * cannot read fails the measurement, never shortens it. stdout, each line as
 * it is decided (a pipe write is synchronous on Linux, so progress is out
 * while the walk runs): `update-measure: database`, `update-measure: documents
 * entries=0` once the database size is read (#2033), `update-measure:
 * documents entries=<n>` as the walk moves, then `update-measure: sizes database=<bytes>
 * documents=<bytes>` (exit 0). A failed measurement exits 1 with a bounded
 * reason and no sizes line.
 */
function commandUpdateMeasure(deployDirArg: string | undefined, args: string[]): void {
  if (!isRunningAsEngineContainer()) fail("orbit: update runs only inside the Orbit image, started by scripts/install.sh.");
  if (args.length !== 0) usageExit(UPDATE_MEASURE_USAGE);
  if (!deployDirArg) usageExit(`orbit: update --measure requires --dir <deployment> (${UPDATE_MEASURE_USAGE.slice("orbit: ".length)})`);
  const targetDir = resolve(deployDirArg);
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) usageExit("orbit: update --measure: the deployment directory is not a directory.");
  const adapter = createInContainerAdapter({ env: { ...process.env, PGOPTIONS: "-c default_transaction_read_only=on" }, strictDocumentWalk: true });
  runUpdateMeasure({
    // The measuring run's own words: the adapter's refusals are the restore capacity check's ("preflight/capacity failed; ...").
    capacity: {
      measureLiveDatabaseSizeBytes: () => measuredOrRefused(() => adapter.measureLiveDatabaseSizeBytes(), "the database's size could not be read."),
      measureLiveDocumentTreeKib: (onEntries) => measuredOrRefused(() => adapter.measureLiveDocumentTreeKib(onEntries), "the documents could not be measured."),
    },
    emit: (line) => process.stdout.write(`${line}\n`),
  }).then(
    (result) => process.exit(result.exitCode),
    (error: unknown) =>
      fail(`orbit: update --measure: the database and documents could not be measured; ${error instanceof RestoreEngineRefusal ? error.message : "a measurement did not return a whole number."}`),
  );
}

function commandInstallOrUpdate(command: "install" | "update", deployDirArg: string | undefined, args: string[]): void {
  // F7: the engine runs inside its own image, never on a host.
  if (!isRunningAsEngineContainer()) {
    fail(`orbit: ${command} runs only inside the Orbit image, started by scripts/install.sh.`);
  }
  if (!deployDirArg) fail(`orbit: ${command} requires --dir <deployment>`);
  let requestedAction: "install" | "update" | undefined = command === "update" ? "update" : "install";
  let outcomePath: string | undefined;
  let planOnly = false;
  let planned = false;
  let chooseOnly = false;
  const usage = `orbit: usage: orbit ${command} --dir <deployment> [--action install|update|auto] [--plan|--planned|--choose] [--outcome FILE]`;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    const value = args[index + 1];
    if (flag === "--action" && command === "install" && (value === "install" || value === "update" || value === "auto")) {
      requestedAction = value === "auto" ? undefined : value;
      index += 1;
    } else if (flag === "--outcome" && value) {
      outcomePath = value;
      index += 1;
    } else if (flag === "--plan") {
      planOnly = true;
    } else if (flag === "--planned") {
      planned = true;
    } else if (flag === "--choose") {
      chooseOnly = true;
    } else {
      usageExit(usage);
    }
  }
  // #1984: a plan is an update's plan stage only, always `--action update`
  // (#2001). #2001 (replacing #1985 decision 1): the first run of an action
  // the menu or auto-detect chooses is `--action auto --choose`, and nothing else.
  if (planOnly && planned) usageExit(usage);
  if (planOnly && requestedAction !== "update") usageExit(usage);
  if (planned && requestedAction !== "update") usageExit(usage);
  if (chooseOnly && (planOnly || planned || requestedAction !== undefined)) usageExit(usage);
  // #1985 decision 4: the apply run is told where to keep the previous files.
  const updateFilesDir = process.env.ORBIT_INSTALL_UPDATE_FILES_DIR;
  if (planned && (updateFilesDir === undefined || updateFilesDir === "")) usageExit(usage);
  // #1998: Configure's answers, which install.sh sets only for the plan run
  // and the apply run of a Configure (#2001). Anywhere else (a choosing run
  // included), or with another value, a usage error.
  const configureProfile = process.env.ORBIT_INSTALL_CONFIGURE_PROFILE;
  const configureScanner = process.env.ORBIT_INSTALL_CONFIGURE_SCANNER;
  for (const [name, value, allowed] of [
    ["ORBIT_INSTALL_CONFIGURE_PROFILE", configureProfile, ["standard", "processing"]],
    ["ORBIT_INSTALL_CONFIGURE_SCANNER", configureScanner, ["on", "off"]],
  ] as const) {
    if (value === undefined) continue;
    if (!planned && !planOnly) usageExit(`orbit: ${name} is set only by scripts/install.sh, for the plan or apply run of a Configure (--plan or --planned).\n${usage}`);
    if (!(allowed as readonly string[]).includes(value)) usageExit(`orbit: ${name} must be ${allowed.join(" or ")}.`);
  }
  if (configureProfile !== undefined && process.env.ORBIT_INSTALL_PROFILE !== undefined) {
    usageExit("orbit: ORBIT_INSTALL_CONFIGURE_PROFILE and ORBIT_INSTALL_PROFILE cannot both be set.");
  }
  // The update's backup folder as a host path, which install.sh resolved; shown, never opened here.
  const backupDir = process.env.ORBIT_INSTALL_BACKUP_DIR;
  if (backupDir !== undefined && backupDir !== "" && (!backupDir.startsWith("/") || /[\u0000-\u001f\u007f]/u.test(backupDir))) {
    fail("orbit: ORBIT_INSTALL_BACKUP_DIR must be an absolute path.");
  }
  // The backup's room figures (#1986), which install.sh measured and worked
  // out, for the review screen: all three or none, each a plain decimal byte
  // count. The rollback figure is install.sh's; the engine never derives it.
  const roomFigures = [process.env.ORBIT_INSTALL_BACKUP_NEEDS, process.env.ORBIT_INSTALL_BACKUP_FREE, process.env.ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS];
  let backupRoom: BackupRoom | undefined;
  if (roomFigures.some((figure) => figure !== undefined && figure !== "")) {
    const decimal = /^(0|[1-9][0-9]{0,17})$/u;
    if (!roomFigures.every((figure) => figure !== undefined && decimal.test(figure))) {
      fail("orbit: ORBIT_INSTALL_BACKUP_NEEDS, ORBIT_INSTALL_BACKUP_FREE and ORBIT_INSTALL_BACKUP_ROLLBACK_NEEDS must all be byte counts.");
    }
    const [needsBytes, freeBytes, rollbackNeedsBytes] = roomFigures.map(Number);
    backupRoom = { needsBytes, freeBytes, rollbackNeedsBytes };
  }
  // The plan's facts, which the apply run checks are still true (#1984 review); the folder comes percent-encoded, as the plan wrote it.
  let plannedFacts:
    | { fromVersion: string; fromDigest: string; toDigest: string; folder: string; fromProfile: DeploymentProfile; fromScanner: ScannerChoice }
    | undefined;
  if (planned) {
    const fromVersion = process.env.ORBIT_INSTALL_PLANNED_FROM_VERSION;
    const fromDigest = process.env.ORBIT_INSTALL_PLANNED_FROM_DIGEST;
    const toDigest = process.env.ORBIT_INSTALL_PLANNED_TO_DIGEST;
    const encodedFolder = process.env.ORBIT_INSTALL_PLANNED_FOLDER;
    const fromProfile = process.env.ORBIT_INSTALL_PLANNED_FROM_PROFILE;
    const fromScanner = process.env.ORBIT_INSTALL_PLANNED_FROM_SCANNER;
    let folder: string | undefined;
    try {
      folder = encodedFolder ? decodeURIComponent(encodedFolder) : undefined;
    } catch {
      folder = undefined;
    }
    if (
      !fromVersion ||
      !fromDigest ||
      !toDigest ||
      folder === undefined ||
      !folder.startsWith("/") ||
      (fromProfile !== "standard" && fromProfile !== "processing" && fromProfile !== "ai" && fromProfile !== "full") ||
      (fromScanner !== "on" && fromScanner !== "off")
    ) {
      fail("orbit: --planned needs the plan's facts (ORBIT_INSTALL_PLANNED_FROM_VERSION, _FROM_DIGEST, _TO_DIGEST, _FOLDER, _FROM_PROFILE and _FROM_SCANNER).");
    }
    plannedFacts = { fromVersion, fromDigest, toDigest, folder, fromProfile, fromScanner };
  }
  // #1988 (note 72943): a plan run that resumes an interrupted update, from
  // install.sh's reading of its record. All four or none; the review only.
  const resumeValues = [
    process.env.ORBIT_INSTALL_RESUME_FROM_VERSION,
    process.env.ORBIT_INSTALL_RESUME_FROM_DIGEST,
    process.env.ORBIT_INSTALL_RESUME_BACKUP,
    process.env.ORBIT_INSTALL_RESUME_BACKUP_TAKEN,
  ];
  // #1990: the backup's zone on the host, so the review shows the host's wall
  // time. Optional: absent or empty, the time is shown in the engine's own zone.
  const backupZone = process.env.ORBIT_INSTALL_RESUME_BACKUP_ZONE || undefined;
  if (backupZone !== undefined && !/^[+-][0-9]{4}$/u.test(backupZone)) {
    fail("orbit: ORBIT_INSTALL_RESUME_BACKUP_ZONE is set only by scripts/install.sh, as +HHMM or -HHMM, for the plan run of a resumed update.");
  }
  let resume: { fromVersion: string; fromDigest: string; backupPath: string; backupTakenAt: Date; backupZone?: string } | undefined;
  if (resumeValues.some((value) => value !== undefined && value !== "")) {
    const [fromVersion, fromDigest, backupPath, taken] = resumeValues;
    if (
      !planOnly ||
      fromVersion === undefined ||
      !/^(none|v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*))$/u.test(fromVersion) ||
      fromDigest === undefined ||
      !/^(none|sha256:[0-9a-f]{64})$/u.test(fromDigest) ||
      backupPath === undefined ||
      !backupPath.startsWith("/") ||
      /[\u0000-\u001f\u007f]/u.test(backupPath) ||
      taken === undefined ||
      !/^[0-9]{1,12}$/u.test(taken)
    ) {
      fail("orbit: ORBIT_INSTALL_RESUME_FROM_VERSION, _FROM_DIGEST, _BACKUP and _BACKUP_TAKEN are set only by scripts/install.sh, all four, for the plan run of a resumed update.");
    }
    resume = { fromVersion, fromDigest, backupPath, backupTakenAt: new Date(Number(taken) * 1000), backupZone };
  }
  // #1988: an earlier update's staging folder install.sh has read, named only
  // for a plan-only run (--plan), which leaves it as it is: the record's own
  // folder on a resume, or (ruling Q) an unfinished copy the full run would
  // remove before a fresh one. Honoured only on a plan-only run; a name not of
  // the engine's shape is not taken, and the folder is refused as any other.
  // Ruling T: or the rollback's "do not start" guard with no record beside
  // it, which the full run removes.
  const planStagingName = process.env.ORBIT_INSTALL_RESUME_STAGING;
  const planStaging =
    planOnly && planStagingName !== undefined && /^\.orbit-install-staging\.(?:[A-Za-z0-9]{6}|rollback)$/u.test(planStagingName) ? planStagingName : undefined;
  const targetDir = resolve(deployDirArg);
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) fail(`orbit: ${targetDir} is not a directory.`);

  const resolvedReference = process.env.ORBIT_IMAGE ?? "";
  if (!IMMUTABLE_REFERENCE.test(resolvedReference)) fail("orbit: ORBIT_IMAGE must be the immutable digest reference install.sh resolved.");
  const channel = process.env.ORBIT_CHANNEL ?? "latest";
  if (!CHANNEL_PATTERN.test(channel)) fail("orbit: ORBIT_CHANNEL is invalid.");
  let facts: HostFacts;
  try {
    facts = parseHostFacts(process.env.ORBIT_INSTALL_HOST_FACTS);
  } catch (error) {
    if (error instanceof HostFactsRefusal) fail(`orbit: ${error.message}`);
    throw error;
  }
  const elapsedOffset = /^[0-9]{1,6}$/.test(process.env.ORBIT_INSTALLER_ELAPSED ?? "") ? Number(process.env.ORBIT_INSTALLER_ELAPSED) : 0;
  // install.sh had an operator to ask: on a terminal it passed through, or,
  // under ORBIT_CONFIGURE_PROMPTS=machine, over the machine-prompt grammar
  // on stdin (the launcher). Only a real terminal gets the menus.
  const machinePrompts = isConfigureMachinePromptMode();
  const interactive = process.env.ORBIT_INSTALL_INTERACTIVE === "1" && (hasTerminal() || machinePrompts);
  const terminal = interactive && !machinePrompts && hasTerminal() ? installTerminal() : undefined;
  const guidedIo = guidedIoFor(terminal);
  const configureAuthMode = readConfigureAuthMode();
  const assetsRoot = process.env.ORBIT_INSTALL_TEST_ASSETS_ROOT || DEPLOYMENT_ASSETS_ROOT;

  // A signal does not unwind try/finally: roll back first, then leave with
  // the signal's status (F8). Registered before anything else listens.
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    process.on(signal, () => {
      runInterruptCleanups();
      try {
        writeInstallOutcome(outcomePath, { status: "stopped", exitCode: 130, message: "Interrupted; the previous file state was restored." });
      } catch {
        /* the shell treats a missing outcome as a failure */
      }
      process.exit(code);
    });
  }

  writeInstallJournal(outcomePath);
  const startedAt = Date.now();
  runInstall(
    {
      targetDir,
      requestedAction,
      plainMode: process.env.ORBIT_INSTALLER_PLAIN === "1",
      interactive,
      resolvedReference,
      channel,
      requestedComposeProjectName: process.env.COMPOSE_PROJECT_NAME || undefined,
      // Passed as set, empty included: an empty request is refused, not read as standard (#1504).
      requestedProfile: process.env.ORBIT_INSTALL_PROFILE,
      // Likewise as set (#1170): an empty or unknown value is refused, not read as on.
      requestedScanner: process.env.ORBIT_INSTALL_SCANNER,
      requestedFolderMoved: process.env.ORBIT_INSTALL_FOLDER_MOVED,
      facts,
      assetsRoot,
      launcherConfigTree: process.env[LAUNCHER_CONFIG_TREE_ENV] || undefined,
      planOnly,
      chooseOnly,
      planned,
      plannedFacts,
      updateFilesDir: planned ? updateFilesDir : undefined,
      resume,
      planStaging,
      // #2028: install.sh's forward run; honoured only on an update's plan or apply run.
      forward: process.env.ORBIT_INSTALL_FORWARD === "1" && (planOnly || planned),
      configureProfile: configureProfile as "standard" | "processing" | undefined,
      configureScanner: configureScanner as "on" | "off" | undefined,
      // #1998: install.sh's own finding, given to the choosing run of an action the menu chooses (#2001).
      databaseDown: process.env.ORBIT_INSTALL_DATABASE_DOWN === "1",
      machinePrompts,
      backupDir: backupDir || undefined,
      backupRoom,
    },
    {
      terminal,
      answers: {
        guidedInit: (hint) => collectGuidedInitInput(configureAuthMode ?? hint, guidedIo),
        oidcSecret: () => collectOidcSecret(guidedIo),
      },
      say: (line) => process.stdout.write(`${line}\n`),
      notice: (line) => process.stderr.write(`${line}\n`),
      onConfigurationFailure: () => {
        handOverLauncherConfigTree({
          tree: process.env[LAUNCHER_CONFIG_TREE_ENV] || undefined,
          unavailableReason: process.env[LAUNCHER_CONFIG_TREE_UNAVAILABLE_ENV],
          assetsRoot,
          imageReference: resolvedReference,
          notice: (line) => process.stderr.write(`${line}\n`),
        });
      },
      // The interruption drill's kill point (scripts/test-install-acceptance.sh,
      // guarantee #31), as restore.sh's ORBIT_RESTORE_TEST_HARD_INTERRUPT_STAGE:
      // the staging and rollback areas exist and nothing has been written yet.
      afterTransactionBegun:
        process.env.ORBIT_INSTALL_TEST_HARD_INTERRUPT_STAGE === "transaction-begun"
          ? () => {
              process.kill(process.pid, "SIGKILL");
            }
          : undefined,
      // The drill's second kill point (redesign r5): the transaction has
      // committed and no outcome is written, so install.sh's rollback must
      // put a committed folder back.
      afterTransactionCommitted:
        process.env.ORBIT_INSTALL_TEST_HARD_INTERRUPT_STAGE === "transaction-committed"
          ? () => {
              process.kill(process.pid, "SIGKILL");
            }
          : undefined,
      // #1988 ruling Q: inside the copy of the originals, after <n> paths.
      afterPathCopied: stopInCopyHook(),
      // #2010: between the rename to rollback/original and the sign.
      beforeSign: stopBeforeSignHook(),
      // #1988 (note 73076): inside the commit, the marker written and the
      // previous files not yet moved to the update's files/ copy.
      afterCommitMarkerWritten:
        process.env.ORBIT_INSTALL_TEST_HARD_INTERRUPT_STAGE === "commit-marker-written"
          ? () => {
              process.kill(process.pid, "SIGKILL");
            }
          : undefined,
    },
    (event) => {
      const elapsedSeconds = elapsedOffset + Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      process.stdout.write(`${formatEngineEventLine(event, elapsedSeconds)}\n`);
    },
  )
    .then((outcome) => {
      if (outcome.status === "failed") {
        for (const line of outcome.guidance ?? []) process.stderr.write(`${line}\n`);
      } else if (outcome.status === "stopped") {
        process.stderr.write(`Orbit installer: ${outcome.message}\n`);
      } else if (outcome.status === "repair") {
        process.stderr.write(`${REPAIR_SIGNPOST}\n`);
      }
      writeInstallOutcome(outcomePath, outcome);
      // Without an outcome file there is no shell to emit the terminal event.
      if (outcome.status === "failed" && !outcomePath) {
        process.stdout.write(`${formatEngineEventLine({ ...outcome, state: "failed" }, elapsedOffset)}\n`);
        process.stderr.write(`Orbit installer: ${outcome.message}\n`);
      }
      const exitCodes = { ok: 0, failed: 1, repair: 3 } as const;
      process.exit(outcome.status === "stopped" ? outcome.exitCode : exitCodes[outcome.status]);
    })
    .catch((error: unknown) => {
      runInterruptCleanups();
      process.stderr.write(`orbit: unexpected error during ${command}: ${(error as Error).message}\n`);
      process.exit(1);
    });
}

/**
 * `orbit end-maintenance` — the emergency recovery path of ADR-0013 decision
 * 4, packaged here per ADR-0015 decision 2 (#524).
 *
 * It calls the application's own domain function rather than touching the
 * database directly, so the write is versioned and audited exactly as an
 * administrator's would be, with a null actor and `origin: operator_shell`.
 * It spawns no `docker`, so the in-container guard above does not apply —
 * this is pure logic against the database, like `check`.
 *
 * The domain module is imported lazily. Every other command here runs on a
 * bare host with no database in sight, and loading the driver and schema for
 * `install` or `backup` would be pointless weight on paths that never use it.
 *
 * Idempotent: exits 0 whether or not anything changed, so an operator who is
 * unsure whether it worked may simply run it again.
 */
function commandEndMaintenance(args: string[]): void {
  if (args.length > 0) usageExit(`orbit: unknown option ${args[0]} (usage: orbit end-maintenance)`);
  exitOnInterrupt();
  const eventLine = (result: string, cancelled: number, reason?: string): void => {
    process.stdout.write(
      `maintenance action=end result=${result}${reason ? ` reason=${reason}` : ""} cancelled=${cancelled}\n`,
    );
  };
  void (async () => {
    try {
      const [{ endMaintenanceFromOperatorShell }, { closeDatabase }] = await Promise.all([
        import("../server/maintenance"),
        import("../db"),
      ]);
      try {
        const { changed, cancelledWindows } = await endMaintenanceFromOperatorShell();
        if (!changed) {
          process.stdout.write("orbit: maintenance was not active; nothing to change\n");
          eventLine("not-active", 0);
        } else {
          if (cancelledWindows > 0) {
            const plural = cancelledWindows === 1 ? "window" : "windows";
            process.stdout.write(
              `orbit: maintenance ended; cancelled ${cancelledWindows} due scheduled ${plural}\n`,
            );
          } else {
            process.stdout.write("orbit: maintenance ended\n");
          }
          eventLine("ended", cancelledWindows);
        }
      } catch {
        // Category only, like every other refusal this CLI surfaces: a
        // connection failure's own message can carry the connection string,
        // and this command runs in the one place an operator is most likely to
        // be pasting output to someone else. The container's logs hold the
        // detail if it is needed.
        process.stderr.write("orbit: end-maintenance failed; the database could not be updated\n");
        eventLine("failed", 0, "database-unavailable");
        await closeDatabase().catch(() => {});
        process.exit(1);
      }
      // One event line per run: a failed close after a finished write is not a
      // second outcome.
      await closeDatabase().catch(() => {
        process.stderr.write("orbit: end-maintenance: closing the database connection failed\n");
      });
    } catch {
      // #1151 O1-R6: the dynamic import() above used to run outside any
      // try/catch, so a module-load failure (a broken image, a missing
      // file) became an unhandled promise rejection instead of this
      // command's own clean, bounded failure message. There is no
      // closeDatabase to call here -- a failed import never produced one.
      process.stderr.write("orbit: end-maintenance failed; the database could not be updated\n");
      eventLine("failed", 0, "database-unavailable");
      process.exit(1);
    }
  })();
}

/** Ctrl-C ends a one-off maintenance command with the shell's own 130. */
function exitOnInterrupt(): void {
  process.once("SIGINT", () => process.exit(130));
}

const DEFAULT_MAINTENANCE_NOTICE = "Orbit is closed for maintenance and will be back soon.";
const RFC3339_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))$/u;

/** An RFC 3339 timestamp whose fields are real: no 02-30, no T24:00:00, no leap second, no offset past 23:59. */
function parseRfc3339(text: string): Date | null {
  const match = RFC3339_TIMESTAMP.exec(text);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (match[7] !== undefined && (Number(match[7]) > 23 || Number(match[8]) > 59)) return null;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * `orbit start-maintenance [--notice <text>] [--until <RFC 3339>]` (#1387):
 * the host-side counterpart of end-maintenance, through the application's own
 * `startMaintenanceFromOperatorShell` (null actor, `origin: operator_shell`).
 *
 * Arguments are checked before the database is touched. The last stdout line
 * is the machine-readable `maintenance action=start ...` line (see
 * docs/engine-events.md); `until=` names the end time of the window this
 * command opened and is `none` otherwise. Idempotent: an instance already in
 * maintenance exits 0 with `result=already-active`.
 */
function commandStartMaintenance(args: string[]): void {
  let notice: string | undefined;
  let untilText: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if ((flag === "--notice" || flag === "--until") && index + 1 < args.length) {
      if (flag === "--notice") notice = args[index + 1];
      else untilText = args[index + 1];
      index += 1;
    } else {
      usageExit(
        `orbit: unknown or incomplete option ${flag} (usage: orbit start-maintenance [--notice <text>] [--until <RFC 3339 timestamp>])`,
      );
    }
  }
  exitOnInterrupt();
  const eventLine = (result: string, until: Date | null, reason?: string): void => {
    process.stdout.write(
      `maintenance action=start result=${result}${reason ? ` reason=${reason}` : ""} until=${until ? until.toISOString() : "none"}\n`,
    );
  };
  const refuse: (reason: string, message: string) => never = (reason, message) => {
    process.stderr.write(`orbit: start-maintenance failed; ${message}\n`);
    eventLine("failed", null, reason);
    process.exit(1);
  };

  let until: Date | null = null;
  if (untilText !== undefined) {
    const parsed = parseRfc3339(untilText);
    if (!parsed) {
      refuse("until-invalid", "--until must be an RFC 3339 timestamp with an offset or Z");
    } else if (parsed.getTime() <= Date.now()) {
      refuse("until-in-past", "--until is in the past");
    } else {
      until = parsed;
    }
  }

  void (async () => {
    try {
      const [{ startMaintenanceFromOperatorShell, requireMaintenanceBody }, { closeDatabase }] = await Promise.all([
        import("../server/maintenance"),
        import("../db"),
      ]);
      // The domain's own notice rules (length, lines, control characters),
      // checked before the database is opened: nothing connects until the
      // first query.
      let body: string;
      try {
        body = requireMaintenanceBody(notice ?? DEFAULT_MAINTENANCE_NOTICE);
      } catch {
        refuse("notice-invalid", "the notice must be 1 to 500 characters, at most 8 lines, with no control characters");
      }
      try {
        const { changed } = await startMaintenanceFromOperatorShell({ body, expectedEndAt: until });
        if (changed) {
          process.stdout.write("orbit: maintenance started\n");
          eventLine("started", until);
        } else {
          process.stdout.write("orbit: maintenance was already active; nothing to change\n");
          eventLine("already-active", null);
        }
      } catch (error) {
        // Category only, as end-maintenance: a driver error can carry the
        // connection string.
        const code = (error as { code?: unknown } | null)?.code;
        if (code === "maintenance_message_invalid") {
          process.stderr.write("orbit: start-maintenance failed; the notice is not acceptable\n");
          eventLine("failed", null, "notice-invalid");
        } else {
          process.stderr.write("orbit: start-maintenance failed; the database could not be updated\n");
          eventLine("failed", null, "database-unavailable");
        }
        await closeDatabase().catch(() => {});
        process.exit(1);
      }
      // One event line per run: a failed close after a finished write is not a
      // second outcome.
      await closeDatabase().catch(() => {
        process.stderr.write("orbit: start-maintenance: closing the database connection failed\n");
      });
    } catch {
      process.stderr.write("orbit: start-maintenance failed; the database could not be updated\n");
      eventLine("failed", null, "database-unavailable");
      process.exit(1);
    }
  })();
}

/**
 * `orbit auth recovery-link` (#912, ADR-0022 §5): the primary administrator's
 * own lost-access path, run from the deployment host —
 * `docker compose --env-file .env-orbit exec orbit-app node /opt/orbit/cli/orbit.js auth recovery-link`.
 *
 * Reads `instance_authority`, mints a `recovery` setup token through the same
 * `issueSetupToken` every setup/recovery link uses (five minute expiry,
 * sha256 digest at rest, single use — nothing new here), revokes every
 * session the primary administrator held with the existing sign-out-of-every-
 * device helper, writes the `recovery_link_issued` audit record the ADR
 * names, and prints the one resulting URL. The command's whole contract is
 * that one line: nothing else reaches stdout, and nothing reaches the
 * operational logger either — the only thing on this path that otherwise
 * would is `@/db`'s own connect/disconnect notice, so the log level is
 * raised past it before the database is touched. Neither `issueSetupToken`
 * nor `revokeUserSessions` logs anything themselves.
 */
function commandAuthRecoveryLink(): void {
  process.env.ORBIT_LOG_LEVEL = "error";
  void (async () => {
    try {
      const [{ getDb, closeDatabase }, { instanceAuthority, auditLog }, { issueSetupToken }, { revokeUserSessions }, { getAuthConfig }] =
        await Promise.all([
          import("../db"),
          import("../db/schema"),
          import("../server/local-credentials"),
          import("../lib/auth/session"),
          import("../lib/env"),
        ]);
      try {
        const db = getDb();
        const [authority] = await db.select({ primaryUserId: instanceAuthority.primaryUserId }).from(instanceAuthority).limit(1);
        const primaryUserId = authority?.primaryUserId ?? null;
        if (!primaryUserId) {
          process.stderr.write("orbit: this Orbit instance has no primary administrator to recover\n");
          await closeDatabase().catch(() => {});
          process.exit(1);
          return;
        }

        const { token } = await issueSetupToken(primaryUserId, "recovery", { createdByUserId: null });
        await revokeUserSessions(primaryUserId);
        await db.insert(auditLog).values({
          householdId: null,
          actorUserId: primaryUserId,
          entityType: "user",
          entityId: primaryUserId,
          action: "recovery_link_issued",
          changes: {},
        });

        const config = getAuthConfig();
        const url = new URL(`/setup/${token}`, config.appUrl).toString();
        process.stdout.write(`${url}\n`);
      } catch {
        // Category only, like every other refusal this CLI surfaces (see
        // commandEndMaintenance's own comment): a connection or driver failure
        // can carry the connection string, and this command's output is the
        // one thing an operator recovering access is most likely to paste
        // somewhere else.
        process.stderr.write("orbit: recovery-link failed; the database could not be updated\n");
        await closeDatabase().catch(() => {});
        process.exit(1);
        return;
      }
      await closeDatabase();
    } catch {
      // #1151 O1-R6: see commandEndMaintenance's matching comment -- the
      // dynamic imports above used to run outside any try/catch, turning a
      // module-load failure into an unhandled promise rejection instead of
      // this command's own clean, bounded failure message.
      process.stderr.write("orbit: recovery-link failed; the database could not be updated\n");
      process.exit(1);
    }
  })();
}

function commandAuth(args: string[]): void {
  // There is deliberately no command that clears what a lost key made
  // unreadable: with the key and the recovery bundle both gone, the answer is
  // to restore a backup or reinstall (docs/administrator-operations.md).
  if (args.length !== 1 || args[0] !== "recovery-link") {
    usageExit("orbit: unknown auth subcommand (usage: orbit auth recovery-link)");
  }
  commandAuthRecoveryLink();
}

/**
 * `orbit mail-sending-status` (#1817): the done-marker `install.sh --update`
 * and `repair.sh` read before retiring the `SMTP_*` lines, run in the app
 * container through `compose exec -T orbit-app node /opt/orbit/cli/orbit.js
 * mail-sending-status`. Prints exactly one line from a closed vocabulary:
 *
 *   mail-sending source=<imported|ui|none> imported-from-environment=<true|false>
 *
 * Exit 0 on an answer, 2 on usage, 1 when the database could not be asked.
 * Like end-maintenance, the failure message is category only: a driver error
 * can carry the host, user or address, and nothing of the mail setup beyond
 * the two values above leaves the container.
 */
function commandMailSendingStatus(args: string[]): void {
  if (args.length > 0) {
    usageExit("orbit: unknown option for mail-sending-status (usage: orbit mail-sending-status)");
    return;
  }
  process.env.ORBIT_LOG_LEVEL = "error";
  void (async () => {
    let close: (() => Promise<void>) | undefined;
    try {
      const [{ sendingSource, sendingImportedFromEnvironment }, { closeDatabase }] = await Promise.all([
        import("../server/mail-in/sending-settings"),
        import("../db"),
      ]);
      close = closeDatabase;
      const [source, imported] = await Promise.all([sendingSource({ usable: true }), sendingImportedFromEnvironment()]);
      await closeDatabase();
      process.stdout.write(`mail-sending source=${source ?? "none"} imported-from-environment=${imported ? "true" : "false"}\n`);
      process.exit(0);
    } catch {
      process.stderr.write("orbit: mail-sending-status failed; the database could not be asked\n");
      if (close) await close().catch(() => {});
      process.exit(1);
    }
  })();
}

/**
 * `orbit rewrap-kek --next-key-file <path>` (#1635): step 3 of "Rotating the
 * document key-encryption key" (docs/administrator-operations.md), run in the
 * app container through `compose exec orbit-app node /opt/orbit/cli/orbit.js
 * rewrap-kek --next-key-file /run/orbit-secrets/orbit-document-kek-next`, so
 * it inherits the container's database settings and current key. It is the
 * same function `pnpm rewrap-kek` runs (src/db/rewrap-kek-run.ts): same
 * checks, output lines, audit entries and exit codes (1 on any refusal or
 * failure, 0 on completion). Loaded only when called, so no other command
 * pulls in the rewrap worker.
 */
function commandRewrapKek(args: string[]): void {
  void import("../db/rewrap-kek-run").then(({ runRewrapKek }) => runRewrapKek(args)).catch((error: unknown) => {
    process.stderr.write(`orbit rewrap-kek: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

function main(): void {
  const [, , command, ...rest] = process.argv;

  if (command === "__install-transaction-rehearse") {
    const scenarioPath = rest[0];
    if (!scenarioPath) fail("orbit: __install-transaction-rehearse requires a scenario file path");
    commandInstallTransactionRehearse(scenarioPath);
    return;
  }

  if (command === "__restore-engine-rehearse") {
    const scenarioPath = rest[0];
    if (!scenarioPath) fail("orbit: __restore-engine-rehearse requires a scenario file path");
    commandRestoreEngineRehearse(scenarioPath);
    return;
  }

  if (command === "__scratch-directory-signal-rehearse") {
    commandScratchDirectorySignalRehearse(rest[0] ?? "5");
    return;
  }

  let deployDirArg: string | undefined;
  const directories: BackupRestoreDirectories = {};
  const commandArgs: string[] = [];
  const takesDirectories = command !== undefined && command in DEPLOYMENT_SHELLS;
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index] === "--dir" && rest[index + 1]) {
      deployDirArg = rest[index + 1];
      index += 1;
    } else if (takesDirectories && rest[index] === "--backup-dir" && rest[index + 1]) {
      directories.backupDir = rest[index + 1];
      index += 1;
    } else {
      commandArgs.push(rest[index]);
    }
  }
  // check/backup/restore/bundle commands operate on an existing deployment,
  // so an omitted --dir defaults to cwd; install/update mutate a real
  // target and require --dir explicitly — see commandInstallOrUpdate's own
  // header comment for why that deliberately does not default to cwd.
  const deployDir = deployDirArg !== undefined ? resolve(deployDirArg) : process.cwd();

  try {
    switch (command) {
      case "check":
        if (commandArgs.length > 1 || (commandArgs.length === 1 && commandArgs[0] !== "--rollback")) {
          usageExit(`orbit: unknown option ${commandArgs.at(-1)} (usage: orbit check [--rollback])`);
        }
        commandCheck(deployDir, commandArgs[0] === "--rollback");
        break;
      case "configure":
        commandConfigure(deployDir, commandArgs);
        break;
      case "update":
        if (commandArgs.includes("--preflight")) {
          commandUpdatePreflight(deployDirArg, commandArgs.filter((arg, index) => index !== commandArgs.indexOf("--preflight")));
          break;
        }
        if (commandArgs.includes("--measure")) {
          commandUpdateMeasure(deployDirArg, commandArgs.filter((arg, index) => index !== commandArgs.indexOf("--measure")));
          break;
        }
        commandInstallOrUpdate(command, deployDirArg, commandArgs);
        break;
      case "install":
        commandInstallOrUpdate(command, deployDirArg, commandArgs);
        break;
      case "backup":
        commandBackup(deployDir, commandArgs, directories);
        break;
      case "restore":
        commandRestore(deployDir, commandArgs, directories);
        break;
      case "export-recovery-bundle":
        commandExportRecoveryBundle(deployDir, commandArgs, directories);
        break;
      case "import-recovery-bundle":
        commandImportRecoveryBundle(deployDir, commandArgs, directories);
        break;
      case "end-maintenance":
        commandEndMaintenance(commandArgs);
        break;
      case "start-maintenance":
        commandStartMaintenance(commandArgs);
        break;
      case "auth":
        commandAuth(commandArgs);
        break;
      case "mail-sending-status":
        commandMailSendingStatus(commandArgs);
        break;
      case "rewrap-kek":
        commandRewrapKek(rest);
        break;
      default:
        failUsage();
    }
  } catch (error) {
    // Every refusal class in the modules this CLI wires together throws a
    // stable, category-only message (no secret material, no
    // attacker-controlled path/member names — asserted by each module's own
    // no-leak sweep), so surfacing `error.message` directly here is safe;
    // anything else is a genuine bug and should keep its stack trace.
    // Another backup or restore holds the lock: a status of its own, so the
    // shell leaves orbit-app to the run that owns it (#1211 E3). A
    // "backup-busy" refusal (an export holds the lock and never stopped the
    // app) takes the ordinary failure path, so the shell restarts orbit-app.
    if (error instanceof BackupRestoreCliRefusal && error.code === "restore-locked") {
      process.stderr.write(`${displayHostPaths(`orbit: ${error.message}`)}\n`);
      process.exit(BACKUP_RESTORE_LOCKED_EXIT_CODE);
    }
    if (
      error instanceof RecoveryBundleRefusal ||
      error instanceof RestoreEngineRefusal ||
      error instanceof BackupRestoreCliRefusal ||
      error instanceof HostOwnershipError
    ) {
      fail(`orbit: ${error.message}`);
    }
    throw error;
  }
}

function failUsage(): never {
  fail(
    "orbit: supported commands: check, configure [--init|--set-oidc-secret|--set-deployment-profile PRESET|--set-scanner on|off], backup, restore, export-recovery-bundle, import-recovery-bundle, start-maintenance [--notice <text>] [--until <RFC 3339>], end-maintenance, mail-sending-status, rewrap-kek --next-key-file <path>, auth recovery-link [--dir <deployment>] | install --dir <deployment> | update --dir <deployment> | update --preflight --dir <deployment> | update --measure --dir <deployment>",
  );
}

main();
