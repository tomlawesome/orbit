import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { DEPLOY_LOCK_FILE_NAME } from "./deploy-lock";

// Target and identity validation (issue #295 slice 2), ported from
// scripts/install.sh's `validate_target`, `is_preprovisioned_input`, and
// `derive_compose_project_name` (install.sh:262-304,410-462). Guarantee
// numbers below cite docs/installer-guarantees.md, Part 1 / install.sh, and
// are re-asserted by name in src/lib/target-identity.test.ts.
//
// This module is pure filesystem logic over a caller-supplied target
// directory, mirroring the direct node:fs approach
// src/lib/install-transaction.ts (slice 1) already established: install.sh
// itself makes these decisions with plain `[[ -f/-d/-L ]]` and `stat`
// checks against its own cwd, never Docker or the network, so there is no
// injected-facts boundary to draw here the way config-contract.ts's OIDC
// secret facts do for something genuinely async/environment-dependent.
// `deriveComposeProjectName`'s two external inputs that are *not*
// filesystem facts (the `COMPOSE_PROJECT_NAME` environment override, and
// the working-directory basename used as a last-resort fallback) are
// accepted as plain parameters so the function itself stays pure and
// testable without process/env coupling.
//
// Database-volume identity (`volume_belongs_to_deployment`,
// `verify_database_volume_safety`) is a distinct module
// (src/lib/database-volume-safety.ts) because those functions' decisions
// genuinely depend on sequential `docker` calls; this module has none.

const ENVIRONMENT_FILE = ".env-orbit";

/** #2010: a staging folder with no `committed` marker, holding `rollback/original` and no `rollback/original.whole` sign. */
function isUnsignedUnmarkedCopy(stagingDir: string): boolean {
  return (
    !existsAsAnyType(join(stagingDir, "committed")) &&
    existsAsAnyType(join(stagingDir, "rollback", "original")) &&
    !existsAsAnyType(join(stagingDir, "rollback", "original.whole"))
  );
}
/** The deployment asset whose own top-level `name:` names the Compose project (#999). */
export const COMPOSE_FILE = "docker-compose.yml";
const SECRETS_DIRECTORY = ".orbit-secrets";
export const DATABASE_VOLUME_KEY = "orbit-db-data";

const PROJECT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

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

function existsAsAnyType(absolutePath: string): boolean {
  try {
    lstatSync(absolutePath);
    return true;
  } catch {
    return false;
  }
}

// has_mode (install.sh:278-280): `stat -c '%a'` compared as a literal
// three-octal-digit string; lstat's mode bitmask compared against the same
// octal literal is equivalent for the 600/700 checks this module makes.
function hasMode(absolutePath: string, expectedMode: number): boolean {
  try {
    return (lstatSync(absolutePath).mode & 0o777) === expectedMode;
  } catch {
    return false;
  }
}

/**
 * install.sh's own folder inside the Orbit folder (redesign r5): the dated
 * backups of a rolled-back install. A real, non-symlink directory of this
 * name is ignored when deciding whether a folder is fresh; a symlink or a
 * file of this name is not, so the folder is refused and the name given.
 */
export const INSTALL_BACKUPS_DIRECTORY = "orbit-install-backups";

function ignorableBackupDirectory(targetDir: string, entry: string): boolean {
  return entry === INSTALL_BACKUPS_DIRECTORY && isRealNonSymlinkDirectory(join(targetDir, entry));
}

/**
 * #1901 O-R1: the rename-aside a rollback's restore_original_aside leaves
 * only if it was interrupted (".<name>.orbit-restore.<pid>.aside"), which
 * install.sh's snapshot_fresh_target ignores as the installer's own -- but
 * only while its original is in the folder (#1943 O-S1). A lone aside means
 * a killed restore, so it counts as an entry and the folder is not fresh,
 * as install.sh stops the run for it.
 */
const ROLLBACK_ASIDE = /^\.(\.(?:env-orbit|orbit-secrets))\.orbit-restore\.\d+\.aside$/u;

function ignorableRollbackAside(entries: readonly string[], entry: string): boolean {
  const original = ROLLBACK_ASIDE.exec(entry)?.[1];
  return original !== undefined && entries.includes(original);
}

/** Every entry of the target but an ignorable orbit-install-backups directory or a rollback aside beside its original. */
function targetEntries(targetDir: string): string[] {
  const entries = readdirSync(targetDir);
  return entries.filter((entry) => !ignorableBackupDirectory(targetDir, entry) && !ignorableRollbackAside(entries, entry));
}

// target_is_empty (install.sh:270-276): `shopt -s nullglob dotglob; entries=(*)`
// enumerates every directory entry including dotfiles, never "." or "..".
// readdirSync has the same contract without needing the glob dance.
function targetIsEmpty(targetDir: string): boolean {
  return targetEntries(targetDir).length === 0;
}

/**
 * Guarantee #6 (once install.sh's is_preprovisioned_input, now gone): the strict
 * unattended pre-provisioning contract — `.env-orbit` must be exactly mode
 * 600 and a regular non-symlink file, `.orbit-secrets/` must be exactly
 * mode 700 and a real non-symlink directory containing *only* non-empty,
 * mode-600, regular non-symlink files, the target directory must contain
 * *exactly* those two entries and nothing else, and an
 * `oidc-client-secret` file inside it must itself be non-empty.
 *
 * #1451, a deliberate change from the bash: `.orbit-secrets/` and its
 * `oidc-client-secret` are required only when `.env-orbit` sets
 * `ORBIT_AUTH_OIDC` to exactly `true` (guarantee #24's rule, read with
 * readEnvironmentValue like the orchestrator's own OIDC decision). With
 * local accounts a lone `.env-orbit` is accepted, as the launcher's guided
 * configuration leaves it; configure then creates `.orbit-secrets/` and
 * generates the secrets. A `.orbit-secrets/` that is present still has to
 * meet every rule above.
 */
export function isPreprovisionedInput(targetDir: string): boolean {
  const environmentFile = join(targetDir, ENVIRONMENT_FILE);
  const secretsDirectory = join(targetDir, SECRETS_DIRECTORY);

  if (!(isRegularNonSymlinkFile(environmentFile) && hasMode(environmentFile, 0o600))) return false;
  // Read only after the check above: a symlinked .env-orbit never gets here.
  const ssoOn = readEnvironmentValue(targetDir, "ORBIT_AUTH_OIDC") === "true";

  let entries: string[];
  try {
    entries = targetEntries(targetDir);
  } catch {
    return false;
  }
  if (!ssoOn && entries.length === 1) return entries[0] === ENVIRONMENT_FILE;

  if (!(isRealNonSymlinkDirectory(secretsDirectory) && hasMode(secretsDirectory, 0o700))) return false;

  let children: string[];
  try {
    children = readdirSync(secretsDirectory);
  } catch {
    return false;
  }
  if (entries.length !== 2) return false;
  if (!(existsAsAnyType(environmentFile) && existsAsAnyType(secretsDirectory))) return false;

  for (const child of children) {
    const childPath = join(secretsDirectory, child);
    if (!isRegularNonSymlinkFile(childPath)) return false;
    let size: number;
    try {
      size = lstatSync(childPath).size;
    } catch {
      return false;
    }
    if (size === 0) return false;
    if (!hasMode(childPath, 0o600)) return false;
  }

  if (!ssoOn) return true;

  const oidcSecretFile = join(secretsDirectory, "oidc-client-secret");
  if (!isRegularNonSymlinkFile(oidcSecretFile)) return false;
  try {
    if (lstatSync(oidcSecretFile).size === 0) return false;
  } catch {
    return false;
  }

  return true;
}

export type TargetValidationRefusalCode = "not-recognizable";

/** The rollback's and the forward run's "do not start" guard (install.sh's update_guard_name). */
const FORWARD_GUARD_NAME = ".orbit-install-staging.rollback";

/** Thrown by validateTarget when a non-empty target is neither a recognized deployment nor safe pre-provisioned input. */
export class TargetValidationRefusal extends Error {
  readonly code: TargetValidationRefusalCode = "not-recognizable";

  constructor(message: string) {
    super(message);
    this.name = "TargetValidationRefusal";
  }
}

export interface ValidateTargetResult {
  /** Mirrors install.sh's `target_was_empty`: true for a genuinely empty target or one that only holds safe pre-provisioned input. */
  targetWasEmpty: boolean;
  /**
   * #2028: the folder, inside the target, this run reads the secrets from:
   * `.orbit-secrets`, or in a forward plan-only run whose `.orbit-secrets`
   * is missing, the one `.orbit-secrets.orbit-rollback.<digits>` copy that
   * stands beside it (install.sh moves it into place in step 3). Given
   * only then: absent means `.orbit-secrets`.
   */
  secretsDirectoryName?: string;
}

/** #2028: a rollback's copy of `.orbit-secrets` (install.sh's update_forward_set_aside_step moves it back in step 3). */
const SECRETS_ROLLBACK_COPY = /^\.orbit-secrets\.orbit-rollback\.\d+$/u;

/**
 * #2028: in a forward plan-only run, the name of the one rollback copy of
 * `.orbit-secrets` to read in its place, when `.orbit-secrets` is missing
 * (no entry of any type) and exactly one copy stands beside it, a real
 * non-symlink folder. Any other shape gives undefined: refused as before.
 */
export function forwardPlanSecretsCopy(targetDir: string): string | undefined {
  if (existsAsAnyType(join(targetDir, SECRETS_DIRECTORY))) return undefined;
  const copies = readdirSync(targetDir).filter((entry) => SECRETS_ROLLBACK_COPY.test(entry));
  if (copies.length !== 1) return undefined;
  return isRealNonSymlinkDirectory(join(targetDir, copies[0])) ? copies[0] : undefined;
}

/**
 * validate_target (install.sh:410-429, guarantee #7): a non-empty target
 * directory must already be a recognizable Orbit deployment (regular
 * `.env-orbit` + regular `docker-compose.yml` + real `.orbit-secrets/`,
 * all non-symlinks) or pass the strict pre-provisioned-input contract
 * above; any other non-empty directory is refused before any pull or
 * download happens. Runs before any mutation — see
 * src/lib/install-transaction.ts for the transaction this gates.
 */
export function validateTarget(targetDir: string, options: { resumedStaging?: string; forward?: "plan" | "apply" } = {}): ValidateTargetResult {
  if (targetIsEmpty(targetDir)) {
    return { targetWasEmpty: true };
  }

  const environmentFile = join(targetDir, ENVIRONMENT_FILE);
  const composeFile = join(targetDir, COMPOSE_FILE);
  // #2028: a forward plan-only run changes nothing, so a rollback's copy of
  // `.orbit-secrets` is read where it stands; the apply run finds it moved in.
  const secretsCopy = options.forward === "plan" ? forwardPlanSecretsCopy(targetDir) : undefined;
  const secretsDirectory = join(targetDir, secretsCopy ?? SECRETS_DIRECTORY);
  if (
    isRegularNonSymlinkFile(environmentFile) &&
    isRegularNonSymlinkFile(composeFile) &&
    isRealNonSymlinkDirectory(secretsDirectory)
  ) {
    // A staging directory left by a hard-killed update holds the real
    // originals; a second transaction would snapshot the half-updated tree
    // as its "original" and bury the first. The lone deploy lock is not
    // checked here: it has its own stale-lock handling.
    // #1988: a plan-only run (and only one: the orchestrator passes the name
    // only then) leaves the staging folder install.sh has read, and the full
    // run finishes or removes, as it is: a resumed update's own, or ruling
    // Q's unfinished copy before a fresh run. That one folder is not a
    // refusal here.
    // #2028: a forward run (ORBIT_INSTALL_FORWARD=1, install.sh's install of
    // the new release fresh over an unfinished update) passes over every
    // staging entry in its plan-only run, which changes nothing, and over the
    // "do not start" guard's exact name in its apply run: install.sh has set
    // every other entry aside by then, and keeps the guard until Orbit starts.
    const passedOver = (entry: string) =>
      entry === options.resumedStaging || options.forward === "plan" || (options.forward === "apply" && entry === FORWARD_GUARD_NAME);
    const staging = readdirSync(targetDir)
      .filter((entry) => entry.startsWith(".orbit-install-staging.") && !passedOver(entry))
      .sort();
    if (staging.length > 0) {
      // #2010: an unmarked folder holding rollback/original with no sign
      // beside it is not marked as whole: an older release made it, or a run
      // stopped just before the mark (#1990). Its copy may be incomplete, and
      // an older release's Repair takes away what the copy lacks, so the
      // refusal does not send the person there.
      const unsigned = staging.some((entry) => isUnsignedUnmarkedCopy(join(targetDir, entry)));
      const next = unsigned
        ? "If it does not, and it holds no rollback/original.whole file, its copy of the previous files is not marked as whole and may be incomplete (an older release made such copies, and so does a run stopped just before the mark): do not run Repair on it. Move it out of this folder and rerun; to get a file back as it was, copy it by hand from its rollback/original."
        : 'If it does not, run "bash scripts/repair.sh" to put the previous files back, then rerun.';
      throw new TargetValidationRefusal(
        `A previous update was interrupted and left ${staging.join(" ")} behind in this deployment. If it holds a "committed" marker the update finished: remove it once you have confirmed the deployment is working. ${next}`,
      );
    }
    return secretsCopy === undefined ? { targetWasEmpty: false } : { targetWasEmpty: false, secretsDirectoryName: secretsCopy };
  }

  if (isPreprovisionedInput(targetDir)) {
    return { targetWasEmpty: true };
  }

  // A leftover `.orbit-install-staging.*` means an earlier attempt was
  // killed hard enough (SIGKILL, OOM, power loss) that its own cleanup never
  // ran. Named explicitly rather than folded into the generic refusal, and
  // never removed here: only a person can confirm no other install is still
  // running (#383).
  // The engine's deploy lock goes with it (#1212): a hard kill inside the
  // transaction leaves both, and the lock alone would otherwise turn a
  // pre-provisioned target into an unrecognisable one with no word why.
  // A-R1: a lock reclaimed by a run that was then killed is left as
  // `.orbit-engine.lock.stale-<pid>` (deploy-lock.ts), and is named too.
  const leftovers = readdirSync(targetDir)
    .filter(
      (entry) =>
        entry.startsWith(".orbit-install-staging.") ||
        entry === DEPLOY_LOCK_FILE_NAME ||
        entry.startsWith(`${DEPLOY_LOCK_FILE_NAME}.stale-`),
    )
    .sort();
  const backupsPath = join(targetDir, INSTALL_BACKUPS_DIRECTORY);
  const backupsNotFolder = existsAsAnyType(backupsPath) && !isRealNonSymlinkDirectory(backupsPath);
  // A-S1: both problems are reported together, so fixing one does not reveal the other only on the next try.
  const backupsProblem = `${INSTALL_BACKUPS_DIRECTORY} is not a folder, and the installer keeps its backups under that name. Rename it, then install again.`;
  if (leftovers.length > 0) {
    throw new TargetValidationRefusal(
      `A previous install attempt was interrupted and left ${leftovers.join(" ")} behind in this directory. Review its contents, then remove ${leftovers.length === 1 ? "it" : "them"} (safe once you have confirmed no install is still in progress) and retry.${backupsNotFolder ? ` Also, ${backupsProblem}` : ""}`,
    );
  }

  if (backupsNotFolder) {
    throw new TargetValidationRefusal(
      `The installation directory is not empty and is not a recognizable Orbit deployment or safe pre-provisioned bootstrap: ${backupsProblem}`,
    );
  }
  throw new TargetValidationRefusal(
    "The installation directory is not empty and is not a recognizable Orbit deployment or safe pre-provisioned bootstrap. Refusing to install here.",
  );
}

/**
 * read_environment_value (install.sh:605-615): install.sh's own minimal
 * line-scanner for a single `.env-orbit` key — distinct from, and simpler
 * than, scripts/configuration.sh's full grammar (src/lib/env-orbit-file.ts
 * ports that one instead). Later matches win, exactly like the bash
 * `while read` loop that never `break`s. Returns undefined (bash: non-zero
 * exit, no stdout) when the key is not assigned anywhere in the file, and
 * when the file cannot be read at all.
 */
export function readEnvironmentValue(targetDir: string, key: string): string | undefined {
  let content: string;
  try {
    content = readFileSync(join(targetDir, ENVIRONMENT_FILE), "utf8");
  } catch {
    return undefined;
  }
  const prefix = `${key}=`;
  let found = false;
  let value = "";
  for (const line of content.split("\n")) {
    if (line.startsWith(prefix)) {
      // The engine writes CRLF lines into a CRLF file; drop the CR.
      value = line.slice(prefix.length).replace(/\r$/, "");
      found = true;
    }
  }
  return found ? value : undefined;
}

/**
 * read_compose_project_name (install.sh:479-496, brought there from
 * end-maintenance.sh / engine-check.sh / repair.sh by #999): the target's
 * own `docker-compose.yml` declares `name: orbit` on its first line, and
 * until #999 neither implementation ever read it. Returns undefined
 * wherever bash returns 1 with nothing printed — no such line, an empty
 * value, or a file that cannot be read — so the caller falls through to
 * the working-directory basename exactly as before.
 *
 * Deliberately a top-level-key line read, not a YAML parse, matching the
 * bash byte for byte: `name:` is Compose's own top-level scalar key, so a
 * line anchored at column 0 is enough. An inline `#` comment is cut, the
 * remainder trimmed, and one layer of surrounding double then single
 * quotes stripped — the same four `${var%...}`/`${var#...}` steps, in the
 * same order.
 */
function readComposeProjectName(composeManifestPath: string): string | undefined {
  let content: string;
  try {
    content = readFileSync(composeManifestPath, "utf8");
  } catch {
    return undefined;
  }
  // bash's `while IFS= read -r line` over the file: a line is whatever sits
  // between newlines, and a trailing \r survives into the value the way it
  // does in bash — where the [[:space:]] trim below then removes it.
  for (const line of content.split("\n")) {
    const match = /^name:[ \t\r\f\v]*(.*)$/.exec(line);
    if (match === null) continue;
    let value = match[1];
    const commentIndex = value.indexOf("#");
    if (commentIndex !== -1) value = value.slice(0, commentIndex);
    value = value.replace(/^[ \t\r\f\v]+/, "").replace(/[ \t\r\f\v]+$/, "");
    if (value.endsWith('"')) value = value.slice(0, -1);
    if (value.startsWith('"')) value = value.slice(1);
    if (value.endsWith("'")) value = value.slice(0, -1);
    if (value.startsWith("'")) value = value.slice(1);
    return value === "" ? undefined : value;
  }
  return undefined;
}

/** Thrown by deriveComposeProjectName wherever install.sh's derive_compose_project_name calls `fail`. */
export class ComposeProjectNameRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComposeProjectNameRefusal";
  }
}

export interface DeriveComposeProjectNameResult {
  composeProjectName: string;
  /** Mirrors install.sh's `compose_project_name_explicit`. */
  explicit: boolean;
  /**
   * Mirrors install.sh's `compose_project_name_provisional` (#999): true only
   * when the working-directory basename was the last resort, so a caller that
   * later puts the bundled `docker-compose.yml` into the target can derive
   * again and improve on it. False for every name with a real source — a
   * configured `.env-orbit` value, an explicit request, or the compose file's
   * own `name:`.
   */
  provisional: boolean;
}

/**
 * derive_compose_project_name (install.sh:504-554, guarantee #12): the
 * Compose project name — whether read from an existing `.env-orbit`,
 * supplied via the `COMPOSE_PROJECT_NAME` override, read from the target's
 * own `docker-compose.yml` `name:`, or derived from the working-directory
 * basename — must match `^[a-z0-9][a-z0-9_-]*$`; a configured file value
 * and an explicitly requested value that disagree refuse rather than
 * silently pick one.
 *
 * The compose-file step is #999's fix, ported here by #1043: the repository
 * declares `name: orbit` on docker-compose.yml's first line and nothing
 * reached it, so installing into ~/apps/household created and persisted the
 * Compose project "household". It sits below both explicit sources and
 * above the basename, is read only through the same regular-file,
 * no-symlink gate as every other target read, and a `name:` Compose itself
 * would not accept falls through to the basename rather than aborting a
 * healthy run — exactly what the bash does.
 *
 * `composeManifestPath` mirrors install.sh's own optional argument to
 * derive_compose_project_name: it defaults to the target's own
 * docker-compose.yml, and a caller deriving again once the bundled file has
 * been staged but not yet installed passes that staged copy instead.
 *
 * `requestedName` mirrors `${COMPOSE_PROJECT_NAME:-}` (undefined or ""
 * both mean "not requested", matching bash's `-n` test); `fallbackBasename`
 * mirrors `basename -- "$(pwd -P)"` — both are the caller's responsibility
 * to resolve so this function itself never touches `process.env` or `cwd`.
 *
 * install.sh's derive_compose_project_name reads and writes
 * `compose_project_name`/`compose_project_name_explicit` as globals that
 * persist across calls within one script run (an `elif
 * "$compose_project_name_explicit" == 1: return` early-exit exists for
 * exactly that case). #999 gave install.sh a second call site — the
 * re-derivation from the staged copy of the bundled compose file, before
 * anything persists a name (install.sh:1663-1665) — so the "exactly one
 * call site, that branch is dead code" simplification this port was built
 * on no longer holds, and
 * docs/adr-notes/295-install-port-plan.md records which way it went: this
 * function still models a single, self-contained call (`explicit` always
 * starts false) rather than accepting prior-call state, and the caller
 * decides whether to call it again by reading `provisional`. The state bash
 * carries in globals between the two calls is exactly what `provisional`
 * reports, so nothing is lost; install-orchestrator.ts drives the second
 * call, and the early-exit branch stays unreachable here by construction.
 */
export function deriveComposeProjectName(
  targetDir: string,
  requestedName: string | undefined,
  fallbackBasename: string,
  composeManifestPath: string = join(targetDir, COMPOSE_FILE),
): DeriveComposeProjectNameResult {
  let composeProjectName = "";
  let explicit = false;

  if (isRegularNonSymlinkFile(join(targetDir, ENVIRONMENT_FILE))) {
    const configuredName = readEnvironmentValue(targetDir, "COMPOSE_PROJECT_NAME");
    if (configuredName !== undefined) {
      if (!PROJECT_NAME_PATTERN.test(configuredName)) {
        throw new ComposeProjectNameRefusal(
          "Could not verify the configured Docker Compose project name; refusing to start Compose.",
        );
      }
      composeProjectName = configuredName;
      explicit = true;
    }
  }

  if (requestedName !== undefined && requestedName !== "") {
    if (!PROJECT_NAME_PATTERN.test(requestedName)) {
      throw new ComposeProjectNameRefusal(
        "Could not determine a safe Docker Compose project name; refusing to start Compose.",
      );
    }
    if (explicit && composeProjectName !== requestedName) {
      throw new ComposeProjectNameRefusal(
        "The configured Docker Compose project name does not match the requested project; refusing to start Compose.",
      );
    }
    return { composeProjectName: requestedName, explicit: true, provisional: false };
  }

  if (explicit) {
    return { composeProjectName, explicit, provisional: false };
  }

  // docker-compose.yml's own `name: orbit` (#999, ported by #1043). On a
  // fresh install the bundled compose file has not been staged yet when this
  // first runs, so nothing is found here and the basename below stands in
  // provisionally; install-orchestrator.ts derives again once the staged copy
  // exists, which is what makes `orbit` reachable at all.
  if (isRegularNonSymlinkFile(composeManifestPath)) {
    const declaredName = readComposeProjectName(composeManifestPath);
    if (declaredName !== undefined && PROJECT_NAME_PATTERN.test(declaredName)) {
      return { composeProjectName: declaredName, explicit: false, provisional: false };
    }
  }

  let sanitized = fallbackBasename.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
  while (sanitized.startsWith("-") || sanitized.startsWith("_")) {
    sanitized = sanitized.slice(1);
  }
  if (sanitized === "" || !PROJECT_NAME_PATTERN.test(sanitized)) {
    throw new ComposeProjectNameRefusal(
      "Could not determine a safe Docker Compose project name; refusing to start Compose.",
    );
  }
  return { composeProjectName: sanitized, explicit: false, provisional: true };
}

// Re-exported for tests that need to assert on raw filesystem facts without
// duplicating the predicate logic above (mirrors install-transaction.ts's
// own `internal` export).
export const internal = {
  readComposeProjectName,
  isRegularNonSymlinkFile,
  isRealNonSymlinkDirectory,
  hasMode,
  targetIsEmpty,
};
