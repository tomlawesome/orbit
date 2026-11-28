import { isValidLocalModel, memoryLimitBytes } from "./config-contract";
import { readFileSync, statfsSync } from "node:fs";
import { availableParallelism } from "node:os";

import { type InstallChoice, type InstallTerminal, declined, selectChoice } from "./install-terminal";
import { readEnvironmentValue } from "./target-identity";

// Deployment profiles for install/update, ported from scripts/install.sh's
// `current_deployment_profile` (issue #295 slice 5) and, since #1212 (build
// note F4), its `choose_deployment_profile`, `check_local_ai_capacity` and
// `show_update_identity`: the wizard is asked by the engine on the operator's
// terminal (src/lib/install-terminal.ts). Guarantee numbers cite
// docs/installer-guarantees.md, Part 1 / install.sh, and are re-asserted in
// src/lib/deployment-profile.test.ts. A run with no terminal (the launcher's
// `--plain` engine run, automation) keeps the non-interactive selection:
// ORBIT_INSTALL_PROFILE when the launcher sets it (#1504, #1542), else
// preserve the existing profile on update, "standard" on a fresh install.

// is_valid_local_model (install.sh:617-621): the single rule now lives in
// config-contract.ts (O1-Q6), shared with configure-engine.ts's own
// --set-deployment-profile restatement of the identical check.
export { isValidLocalModel } from "./config-contract";

export type DeploymentProfile = "standard" | "processing" | "ai" | "full";

export type CurrentDeploymentProfileResult =
  | { ok: true; profile: DeploymentProfile }
  | { ok: false };

/**
 * current_deployment_profile (install.sh:632-661, guarantee #23): requires
 * the existing `COMPOSE_PROFILES`/`TIKA_URL`/`OLLAMA_MODEL` triple to exactly
 * match one of exactly four known-good combinations; any other combination —
 * including a missing `.env-orbit` (bash: `printf 'standard'` unconditionally
 * when the file doesn't exist) is handled below, but any other malformed
 * triple — is reported as `{ ok: false }` (bash: `return 1`), the same
 * "unsupported or ambiguous" signal `resolve_installer_action` fails closed
 * on (install.sh:826-829).
 */
export function currentDeploymentProfile(targetDir: string, environmentFileExists: boolean): CurrentDeploymentProfileResult {
  if (!environmentFileExists) return { ok: true, profile: "standard" };

  const profiles = readEnvironmentValue(targetDir, "COMPOSE_PROFILES") ?? "";
  const tikaUrl = readEnvironmentValue(targetDir, "TIKA_URL") ?? "";
  const model = readEnvironmentValue(targetDir, "OLLAMA_MODEL") ?? "";

  switch (profiles) {
    case "":
      return tikaUrl === "" && model === "" ? { ok: true, profile: "standard" } : { ok: false };
    case "processing":
      return tikaUrl === "http://orbit-tika:9998" && model === "" ? { ok: true, profile: "processing" } : { ok: false };
    case "ai":
      return tikaUrl === "" && isValidLocalModel(model) ? { ok: true, profile: "ai" } : { ok: false };
    case "processing,ai":
      return tikaUrl === "http://orbit-tika:9998" && isValidLocalModel(model) ? { ok: true, profile: "full" } : { ok: false };
    default:
      return { ok: false };
  }
}

export interface ProfileSelection {
  selectedProfile: DeploymentProfile;
  profileChange: boolean;
}

export interface ProfileRequestRefusal {
  refused: true;
  message: string;
}

/** The profiles a launcher may request on a fresh install (#1504); local AI stays a terminal choice. */
const REQUESTABLE_INSTALL_PROFILES: readonly DeploymentProfile[] = ["standard", "processing"];

/**
 * The non-interactive branch of resolve_installer_action (install.sh:826-841,
 * the only branch reached when `terminal_fd` was never opened). On `install`
 * (`profile_change=1`): the launcher's ORBIT_INSTALL_PROFILE if it names one
 * of REQUESTABLE_INSTALL_PROFILES, a refusal for any other value, and
 * "standard" when unset (#1504). On `update` (#1542): unset keeps the existing
 * profile; a requestable value changes a standard or processing deployment
 * (`profileChange` only when it differs) and is refused over a local-model
 * deployment, whose model choice needs the terminal; any other value is
 * refused as on install. See the module comment above for why this is the
 * only branch install-orchestrator.ts drives.
 */
export function resolveNonInteractiveProfileSelection(
  installerAction: "install" | "update",
  existingProfile: DeploymentProfile,
  requestedProfile?: string,
): ProfileSelection | ProfileRequestRefusal {
  if (installerAction === "update" && requestedProfile === undefined) {
    return { selectedProfile: existingProfile, profileChange: false };
  }
  if (requestedProfile === undefined) {
    return { selectedProfile: "standard", profileChange: true };
  }
  const requested = REQUESTABLE_INSTALL_PROFILES.find((profile) => profile === requestedProfile);
  if (requested === undefined) {
    return { refused: true, message: `ORBIT_INSTALL_PROFILE must be ${REQUESTABLE_INSTALL_PROFILES.join(" or ")}.` };
  }
  if (installerAction === "install") return { selectedProfile: requested, profileChange: true };
  if (existingProfile === "ai" || existingProfile === "full") {
    return { refused: true, message: "ORBIT_INSTALL_PROFILE cannot change a deployment that uses a local model; use the installer at a terminal." };
  }
  return { selectedProfile: requested, profileChange: requested !== existingProfile };
}

/** The optional Compose services each profile runs (docker-compose.yml `profiles:`). */
const PROFILE_SERVICES: Record<DeploymentProfile, readonly string[]> = {
  standard: [],
  processing: ["orbit-tika"],
  ai: ["orbit-ollama"],
  full: ["orbit-tika", "orbit-ollama"],
};

/**
 * The optional services the selected profile does not run (#1542). Compose
 * does not treat a service behind an inactive profile as an orphan, so
 * `up -d --remove-orphans` leaves it running (checked with Compose v5.7.0);
 * install.sh stops and removes each one named here explicitly.
 *
 * Reconciled to the desired state on every run, not worked out from the
 * change (#1803): a run interrupted after a profile change is put right by
 * the next one. Stopping a missing container is a no-op. `previous` is kept
 * for the callers' shape and no longer decides anything.
 */
export function droppedProfileServices(_previous: DeploymentProfile, selected: DeploymentProfile): string[] {
  return PROFILE_SERVICES.full.filter((service) => !PROFILE_SERVICES[selected].includes(service));
}

/** ClamAV on or off (#1170); on is the default and the recommendation. */
export type ScannerChoice = "on" | "off";

export interface ScannerSelection {
  /** undefined: keep what the deployment's DOCUMENT_SCAN_MODE says (an update, or nothing requested). */
  scanner: ScannerChoice | undefined;
}

/**
 * ORBIT_INSTALL_SCANNER, read exactly as ORBIT_INSTALL_PROFILE is (#1170):
 * ignored on an update, `on` or `off` on a fresh install, any other value
 * refused. Unset leaves the choice to the deployment's own DOCUMENT_SCAN_MODE,
 * which is unset (scanning on) on a fresh target and respected in a
 * handed-in .env-orbit.
 */
export function resolveNonInteractiveScannerSelection(
  installerAction: "install" | "update",
  requestedScanner?: string,
): ScannerSelection | ProfileRequestRefusal {
  if (installerAction === "update" || requestedScanner === undefined) return { scanner: undefined };
  if (requestedScanner === "on" || requestedScanner === "off") return { scanner: requestedScanner };
  return { refused: true, message: "ORBIT_INSTALL_SCANNER must be on or off." };
}

/** check_local_ai_capacity's three answers: 0, 1 and 2 in install.sh. */
export type LocalAiCapacity = "sufficient" | "below" | "unknown";

/**
 * check_local_ai_capacity: at least 2 CPUs, 6 GiB of memory and some free
 * space where the deployment lives. Read inside the engine container, which
 * a one-off runs with no cgroup limit, so these are the host's numbers.
 */
export function checkLocalAiCapacity(deployDir: string): LocalAiCapacity {
  try {
    const cpuCount = availableParallelism();
    const memoryMatch = /^MemTotal:\s+([0-9]+)/m.exec(readFileSync("/proc/meminfo", "utf8"));
    const stats = statfsSync(deployDir);
    if (!memoryMatch) return "unknown";
    const memoryKib = Number(memoryMatch[1]);
    const availableKib = (stats.bavail * stats.bsize) / 1024;
    return cpuCount >= 2 && memoryKib >= 6_291_456 && availableKib > 0 ? "sufficient" : "below";
  } catch {
    return "unknown";
  }
}

export interface UpdateTarget {
  version: string;
  digest: string;
  channel: string;
}

/** The installed release as .env-orbit records it (`none` for a value not recorded): the applied version, and the applied digest or else ORBIT_IMAGE's. */
export function installedIdentity(targetDir: string): { version: string; digest: string } {
  const appliedVersion = readEnvironmentValue(targetDir, "ORBIT_CONFIG_APPLIED_VERSION") ?? "";
  const version = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(appliedVersion) ? appliedVersion : "none";
  const appliedDigest = readEnvironmentValue(targetDir, "ORBIT_CONFIG_APPLIED_DIGEST") ?? "";
  let digest = "none";
  if (/^sha256:[0-9a-f]{64}$/.test(appliedDigest)) {
    digest = appliedDigest;
  } else {
    const imageDigest = /@(sha256:[0-9a-f]{64})$/.exec(readEnvironmentValue(targetDir, "ORBIT_IMAGE") ?? "");
    if (imageDigest) digest = imageDigest[1];
  }
  return { version, digest };
}

/** show_update_identity: what is deployed now and what this update installs, from recorded values only. */
export function updateIdentityLines(targetDir: string, existingProfile: DeploymentProfile, target: UpdateTarget): string[] {
  const schema = readEnvironmentValue(targetDir, "ORBIT_CONFIG_SCHEMA_VERSION") === "1" ? "v1" : "none";
  const { version, digest } = installedIdentity(targetDir);
  return [
    `Current: schema=${schema} version=${version} digest=${digest} optional-profile=${existingProfile}`,
    `Target: schema=v1 version=${target.version} digest=${target.digest} channel=${target.channel}`,
  ];
}

export interface ProfileWizardContext {
  /** The install wizard only (#1998): an update never asks about optional services; Configure asks its own questions (chooseConfiguration). */
  installerAction: "install";
  existingProfile: DeploymentProfile;
  /** The deployment's current scanner choice (#1170); unset means on. The scanner step's default keeps it. */
  existingScanner?: ScannerChoice;
  /** The raw CLAMAV_MEMORY_LIMIT from the deployment's environment file (#2004); unset or empty means the Compose default. */
  scannerMemoryLimit?: string;
  capacity: () => LocalAiCapacity;
}

export interface ProfileWizardResult extends ProfileSelection {
  selectedModel: string | undefined;
  /** The scanner step's answer (#1170); undefined when no question was asked (no terminal, or an update). */
  scanner?: ScannerChoice;
  /** Guarantee #20: true only after the separate download confirmation. */
  modelPullRequested: boolean;
}

const CAPACITY_LINES: Record<LocalAiCapacity, string> = {
  sufficient: "Host capacity check: the configured local-service CPU and memory envelope is available; model storage remains model-dependent.",
  below: "Host capacity check: this host is below the configured local-service CPU or memory envelope; model preparation may fail.",
  unknown: "Host capacity check: CPU, memory or available storage could not be verified; model preparation remains operator-controlled.",
};

/**
 * The local-AI step of a handed-in ai or full profile that is kept (#1536
 * G2-R2): the host capacity advisory, then the separate download
 * confirmation (guarantee #20) where a terminal can answer it. With no
 * terminal nothing confirms a download, so none is requested. Any other
 * profile has no local-AI step. Cancel declines. No wizard offers a local
 * model since #1999; only a configuration that already names one gets here.
 */
export function prepareLocalAiModel(
  profile: DeploymentProfile,
  capacity: () => LocalAiCapacity,
  write: (line: string) => void,
  terminal: InstallTerminal | undefined,
): boolean {
  if (profile !== "ai" && profile !== "full") return false;
  write(CAPACITY_LINES[capacity()]);
  if (!terminal) return false;
  const download = selectChoice(terminal, "Prepare the selected local model after Ollama becomes healthy? This can be a large download.", "skip", [
    ["skip", "Save the model choice without downloading it now"],
    ["pull", "Confirm the separate model download step"],
    ["cancel", "Cancel without changing files or services"],
  ]);
  if (download === "cancel") throw declined();
  return download === "pull";
}

/** The scanner container's memory limit when CLAMAV_MEMORY_LIMIT is unset: the `:-4g` fallback in docker-compose.yml (#2004). */
export const DEFAULT_CLAMAV_MEMORY_LIMIT = "4g";

/**
 * The bracket of the scanner question (#2004): the limit Orbit gives the
 * scanner, written as a size, or a plain note naming the setting when the value
 * is not one Compose's grammar reads.
 */
export function scannerMemoryWords(rawLimit: string | undefined): string {
  const bytes = memoryLimitBytes(rawLimit || DEFAULT_CLAMAV_MEMORY_LIMIT);
  if (bytes === null || bytes <= 0) return "its memory limit, CLAMAV_MEMORY_LIMIT, is not a size Orbit can read";
  const gib = 1024 ** 3;
  if (bytes >= gib) return `it may use up to ${String(Math.round((bytes / gib) * 10) / 10)} GB of memory`;
  return `it may use up to ${Math.round(bytes / 1024 ** 2)} MB of memory`;
}

/**
 * The scanner question (#1170), as the install wizard and Configure (#1998)
 * both ask it: the default keeps the deployment's current choice -- on for a
 * new install, and off for one already running without ClamAV, which is
 * never turned back on by Enter ("never forced").
 */
export function chooseScanner(terminal: InstallTerminal, existingScanner: ScannerChoice | undefined, memoryLimit?: string): ScannerChoice {
  if (existingScanner === "off") {
    return selectChoice(terminal, "Private document scanner (ClamAV)", "keep", [
      ["keep", "Keep running without ClamAV (current): documents are not virus-scanned"],
      ["on", `Turn ClamAV on (recommended): uploaded and mailed documents are virus-scanned (${scannerMemoryWords(memoryLimit)})`],
    ]) === "on"
      ? "on"
      : "off";
  }
  return selectChoice(terminal, "Private document scanner (ClamAV)", "keep", [
    ["keep", `Keep ClamAV (recommended): uploaded and mailed documents are virus-scanned (${scannerMemoryWords(memoryLimit)})`],
    ["off", "Run without ClamAV: documents are not virus-scanned. Turn it back on later with scripts/configure.sh --set-scanner on"],
  ]) === "off"
    ? "off"
    : "on";
}

const STANDARD_ENTRY = "Standard Orbit - required core and private scanning; standard relative resources";
const PROCESSING_ENTRY = "Document processing - optional local Tika; medium relative resources";

/**
 * choose_deployment_profile, the install wizard: Standard or Document
 * processing (#1999: no local-model profile is offered), the scanner step,
 * then a review. Back, Cancel and Ctrl-C decline (exit 130); end of input is
 * an input failure (exit 1).
 */
export function chooseDeploymentProfile(terminal: InstallTerminal, context: ProfileWizardContext): ProfileWizardResult {
  terminal.write("\nProfiles keep data inside the private Compose network. Resource classes are fixed relative labels: standard, medium, and high; they are not hardware guarantees.\n");
  terminal.write("Required Orbit core stays enabled; private scanning (ClamAV) is on by default and optional; document processing is an optional service.\n");
  terminal.write("Sign-in is chosen separately: local accounts always work, and an identity provider (OIDC) is optional (configure.sh --init).\n");
  const choice = selectChoice(terminal, "Choose a deployment profile", "standard", [
    ["standard", STANDARD_ENTRY],
    ["processing", PROCESSING_ENTRY],
    ["back", "Back"],
  ]);
  if (choice === "back") throw declined();
  const selectedProfile = choice as DeploymentProfile;

  const scanner = chooseScanner(terminal, context.existingScanner, context.scannerMemoryLimit);

  const review = selectChoice(
    terminal,
    "Review: profile only; sign-in mode is unchanged, and provider discovery (when OIDC is on) does not prove client authentication or a completed sign-in.",
    "apply",
    [
      ["apply", `Continue with the selected ${selectedProfile} profile${scanner === "off" ? ", without ClamAV" : ""}`],
      ["cancel", "Cancel without changing files or services"],
    ],
  );
  if (review !== "apply") throw declined();
  return { selectedProfile, selectedModel: undefined, profileChange: true, modelPullRequested: false, scanner };
}

/** What Configure's two questions chose (#1998). */
export interface ConfigureChoice {
  profile: DeploymentProfile;
  scanner: ScannerChoice;
}

/** The name the Configure review gives a profile (#1998). */
export function configureServicesName(profile: DeploymentProfile): string {
  if (profile === "standard") return "Standard";
  if (profile === "processing") return "Document processing";
  return "Local model services";
}

/**
 * Configure's two questions (#1998): Optional services, then the install
 * wizard's own scanner question. Question 1 offers Standard and Document
 * processing, the current one marked and the default; a local-model
 * deployment gets `keep` first, as the default. No local-model profile, model
 * name or download is ever offered. Back and Ctrl-C decline (130); end of
 * input is an input failure (1).
 */
export function chooseConfiguration(terminal: InstallTerminal, existingProfile: DeploymentProfile, existingScanner: ScannerChoice, scannerMemoryLimit?: string): ConfigureChoice {
  const localModel = existingProfile === "ai" || existingProfile === "full";
  const mark = (profile: DeploymentProfile, label: string) => (profile === existingProfile ? `${label} (current)` : label);
  const choices: InstallChoice[] = [
    ...(localModel ? [["keep", "Keep the current services, including the local model server (current)"] as const] : []),
    ["standard", mark("standard", STANDARD_ENTRY)],
    ["processing", mark("processing", PROCESSING_ENTRY)],
    ["back", "Back"],
  ];
  const choice = selectChoice(terminal, "Optional services", localModel ? "keep" : existingProfile, choices);
  if (choice === "back") throw declined();
  const profile = choice === "keep" ? existingProfile : (choice as DeploymentProfile);
  return { profile, scanner: chooseScanner(terminal, existingScanner, scannerMemoryLimit) };
}
