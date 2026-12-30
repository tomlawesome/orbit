import { ZodError, z } from "zod";
import { getAuthConfig } from "@/lib/env";
import { databaseConnectionString } from "@/db";
import { documentKeyProblem, getDocumentConfig } from "@/server/documents/config";
import { getNotificationWorkerSettings } from "@/server/notification-worker";
import { resolvePushKeys } from "@/server/push-keys";
import { setConfigurationProblems } from "@/lib/configuration-problems";
import { parseTrustedProxies } from "@/lib/trusted-proxies";
import {
  log,
  logFormats,
  logLevels,
  operationalDetail,
  operationalDetailFromValidatorMessage,
  type ConfigurationSetting,
  type OperationalDetail,
} from "@/lib/logger";

export type StartupConfigurationCode =
  | "configuration_version"
  | "configuration_core"
  | "configuration_optional"
  | "configuration_key";

export type StartupConfigurationIssue = {
  /*
   * The logger's list rather than a copy of it. This union was written out
   * twice, so adding a setting here compiled and then failed at
   * `setConfigurationProblems`, which types its argument against the logger —
   * one of the duplicated cross-layer contracts #447 collects.
   */
  field: ConfigurationSetting;
  code: StartupConfigurationCode;
  /*
   * The validator's own message, when it caught one (#717): what a fresh
   * `check_configuration` reading of the container log could not otherwise
   * tell an operator, because until now only `field`/`code` reached it. Never
   * set from anything other than `detailFromCaughtError` below — see its own
   * comment for why that is the only safe source.
   */
  detail?: OperationalDetail;
};

export class StartupConfigurationError extends Error {
  readonly issues: StartupConfigurationIssue[];

  constructor(issues: StartupConfigurationIssue[]) {
    super("Orbit startup configuration is invalid");
    this.name = "StartupConfigurationError";
    this.issues = issues;
  }
}

function selectedProfileConfiguration(environment: NodeJS.ProcessEnv): StartupConfigurationIssue[] {
  const profiles = new Set((environment.COMPOSE_PROFILES ?? "").split(",").map((profile) => profile.trim()).filter(Boolean));
  const issues: StartupConfigurationIssue[] = [];
  if (profiles.has("processing") && !environment.TIKA_URL) {
    issues.push({ field: "processing", code: "configuration_optional" });
  }
  if (profiles.has("ai") && !environment.OLLAMA_MODEL) {
    issues.push({ field: "ai", code: "configuration_optional" });
  }
  return issues;
}

function hasAny(environment: NodeJS.ProcessEnv, names: string[]): boolean {
  return names.some((name) => typeof environment[name] === "string" && environment[name] !== "");
}

/**
 * Recovers an operator-facing remedy from a validator's own thrown error
 * (#717), never the value it was validating. Every validator this is called
 * on throws a fixed, developer-authored message per rule — "OIDC_SCOPES must
 * include openid", the session secret's own rotation instructions — so its
 * text is safe to show verbatim. A `ZodError` is unwrapped to its first
 * issue's message rather than logged as its raw multi-issue JSON dump, which
 * is the only part of it meant to be read by anyone.
 *
 * This bottleneck is the reason a validator gains a detail line simply by
 * throwing a better message, rather than every call site needing its own
 * translation — do not read `error.message` anywhere else for this purpose.
 */
function detailFromCaughtError(error: unknown): OperationalDetail | undefined {
  if (error instanceof ZodError) {
    const message = error.issues[0]?.message;
    return message ? operationalDetailFromValidatorMessage(message) : undefined;
  }
  if (error instanceof Error && error.message) {
    return operationalDetailFromValidatorMessage(error.message);
  }
  return undefined;
}

/** A copy of the environment holding a placeholder key, for validating everything else. */
function withPlaceholderKey(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...environment,
    DOCUMENT_KEK: "00".repeat(32),
    DOCUMENT_KEK_FILE: undefined,
    DOCUMENT_KEK_NEXT: undefined,
    DOCUMENT_KEK_NEXT_FILE: undefined,
  };
}

/** Validates all startup prerequisites without opening a database connection. */
export function validateStartupConfiguration(environment: NodeJS.ProcessEnv = process.env): void {
  const issues: StartupConfigurationIssue[] = [];
  if (environment.ORBIT_CONFIG_SCHEMA_VERSION !== "1") {
    issues.push({ field: "ORBIT_CONFIG_SCHEMA_VERSION", code: "configuration_version" });
  }
  /*
   * The fixture harness has no business in a production Orbit (#773).
   *
   * ORBIT_FIXTURES makes the /api routes answer with stand-in data and, since
   * #789, bypasses the authentication gate as well. Until the cut (#735) two
   * things had to go wrong before either mattered: nothing production ran set
   * the variable, AND the composite entry kept /api on the engine whatever the
   * SvelteKit app believed. The cut deleted that second layer. This is its
   * replacement — a signed-in operator on a real deployment is now one
   * accident away from being shown fabricated data, and would have no way to
   * tell.
   *
   * Fail closed on the value: anything present and non-empty blocks, including
   * "0" and anything unparseable. A reader who put the variable there meant
   * something by it, and guessing "off" on their behalf is exactly the guess
   * this exists to refuse. An empty string is left alone — that is Compose
   * passing through an unset variable, not an instruction.
   */
  if (
    environment.NODE_ENV === "production" &&
    typeof environment.ORBIT_FIXTURES === "string" &&
    environment.ORBIT_FIXTURES !== ""
  ) {
    issues.push({ field: "fixtures", code: "configuration_core" });
  }
  try {
    getAuthConfig(environment);
  } catch (error) {
    issues.push({ field: "authentication", code: "configuration_core", detail: detailFromCaughtError(error) });
  }
  try {
    databaseConnectionString(environment);
  } catch (error) {
    issues.push({ field: "database", code: "configuration_core", detail: detailFromCaughtError(error) });
  }
  /*
   * #1405: a document key that is missing, unreadable, malformed or set in
   * both forms no longer stops the container. It is its own non-blocking
   * problem, and the process comes up locked so it can say so: the members'
   * screen, the log and the operator alert (src/server/key-state.ts). The
   * reason word names which fault, never the key or a path.
   *
   * The rest of the document settings are still checked, with the key fields
   * replaced by a syntactically valid placeholder in a COPY of the
   * environment (a non-`process.env` argument is never cached), so a missing
   * key cannot hide a bad DOCUMENTS_ROOT, which stays core and fatal.
   */
  const keyProblem = documentKeyProblem(environment);
  if (keyProblem) {
    issues.push({ field: "documents", code: "configuration_key", detail: operationalDetail`DOCUMENT_KEK is ${keyProblem}` });
  }
  try {
    getDocumentConfig(keyProblem ? withPlaceholderKey(environment) : environment);
  } catch (error) {
    issues.push({ field: "documents", code: "configuration_core", detail: detailFromCaughtError(error) });
  }
  /* OPERATOR_ALERT_ADDRESS (#1405) is optional; a value that is not an
     address is reported and otherwise ignored, so the fault stays in the log. */
  const alertAddress = environment.OPERATOR_ALERT_ADDRESS?.trim();
  if (alertAddress && !z.email().safeParse(alertAddress).success) {
    issues.push({ field: "alerts", code: "configuration_optional" });
  }
  /* ORBIT_TRUSTED_PROXIES (ADR-0054): a value that does not parse trusts no
     proxy and is reported without the value; it never stops the start. */
  if (parseTrustedProxies(environment.ORBIT_TRUSTED_PROXIES) === null) {
    issues.push({ field: "trusted-proxies", code: "configuration_optional" });
  }
  /* Outgoing mail is the Mail card's sending row (#1629); a leftover SMTP_*
     line is only read once, by the import, so it is not checked here. The
     worker's own settings (WORKER_POLL_SECONDS, NOTIFICATION_MAX_ATTEMPTS)
     still are (#1879 A-D1): getNotificationWorkerSettings blanks the SMTP_*
     lines, and VAPID is blanked because it has its own check below. */
  try {
    getNotificationWorkerSettings({
      ...environment,
      VAPID_SUBJECT: undefined,
      VAPID_PUBLIC_KEY: undefined,
      VAPID_PRIVATE_KEY: undefined,
      VAPID_PRIVATE_KEY_FILE: undefined,
    });
  } catch (error) {
    issues.push({ field: "mail", code: "configuration_optional", detail: detailFromCaughtError(error) });
  }
  if (environment.ORBIT_LOG_LEVEL !== undefined && !(logLevels as readonly string[]).includes(environment.ORBIT_LOG_LEVEL)) {
    issues.push({ field: "logging", code: "configuration_optional" });
  }
  if (environment.ORBIT_LOG_FORMAT !== undefined && !(logFormats as readonly string[]).includes(environment.ORBIT_LOG_FORMAT)) {
    issues.push({ field: "logging", code: "configuration_optional" });
  }
  if (hasAny(environment, ["VAPID_SUBJECT"])) {
    try {
      /* #2055: push is complete when the private key reads and derives; the
         public key is worked out from it, and VAPID_PUBLIC_KEY is only a
         record. A record of another pair is the normal state between
         configure.sh and the update, so it is one log line, not an issue. */
      const keys = resolvePushKeys(environment);
      if (!environment.VAPID_SUBJECT || !keys.privateKey || !keys.publicKey) {
        throw new Error("push configuration incomplete");
      }
      if (keys.recordDiffers) {
        log.info({ event: "configuration.push", state: "record_differs", reason: "vapid_public_key_record_differs", action: "none" });
      }
    } catch (error) {
      issues.push({ field: "push", code: "configuration_optional", detail: detailFromCaughtError(error) });
    }
  }
  issues.push(...selectedProfileConfiguration(environment));
  setConfigurationProblems(issues);
  const blockingIssues = issues.filter((issue) => issue.code !== "configuration_optional" && issue.code !== "configuration_key");
  if (blockingIssues.length > 0) throw new StartupConfigurationError(issues);
}
