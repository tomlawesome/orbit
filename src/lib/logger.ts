import { z } from "zod";

/**
 * Orbit's ordinary operational log is deliberately a small protocol.  The
 * same record is rendered as operator-friendly text or machine-readable JSON;
 * callers cannot add arbitrary fields, private values, or provider text.
 */
export const logLevels = ["error", "warn", "info", "debug"] as const;
export type LogLevel = typeof logLevels[number];

export const logFormats = ["text", "json"] as const;
export type LogFormat = typeof logFormats[number];

export const operationalStates = [
  "starting",
  "ready",
  "degraded",
  "retrying",
  "recovered",
  "exhausted",
  "stopping",
  "disabled",
  "invalid",
  "blocked",
  "completed",
  /* #2055: the VAPID_PUBLIC_KEY line in .env-orbit names another key than the
     one Orbit works out from the private key. Normal between configure.sh and
     the update; the line is only a record. */
  "record_differs",
] as const;
export type OperationalState = typeof operationalStates[number];

export const operationalReasons = [
  "configuration_invalid",
  "configuration_optional",
  "configuration_version",
  "dependency_unavailable",
  "dependency_timeout",
  "migration_failed",
  "migration_integrity",
  "provider_unavailable",
  "provider_rejected",
  "provider_invalid_response",
  "unreachable",
  "invalid_response",
  "rejected",
  "unexpected_content_type",
  "oversized_response",
  "undecodable_response",
  "discovery_failed",
  "token_exchange_failed",
  "invalid_request",
  "invalid_state",
  "account_disabled",
  "provider_error",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "server_error",
  "temporarily_unavailable",
  "scan_mode_disabled",
  "scanner_unavailable",
  "scanner_timeout",
  "scanner_protocol",
  "scanner_failed",
  "malware_detected",
  "supported_structure",
  "unsupported_structure",
  "password_required",
  /* The open check's sandbox reached no verdict; a staged copy is retried, an
     upload or check answers "please try again" (503). */
  "structure_check_unavailable",
  "infected",
  "parser_disabled",
  "parser_output_invalid",
  "processing_interrupted",
  "crypto_metadata_missing",
  "storage_object_invalid",
  "storage_object_missing",
  "storage_object_damaged",
  "key_unavailable",
  "purge_failed",
  "stage_purge_failed",
  "rewrap_failed",
  "scan_recovery_expired",
  "staging_object_invalid",
  "smtp_unconfigured",
  "smtp_unavailable",
  "smtp_rejected",
  "push_unconfigured",
  "push_unsubscribed",
  "push_unavailable",
  // Log-only (#1929): a push endpoint whose hostname resolved to a blocked
  // address. Never a lastError category; categorizeProviderError returns
  // push_unavailable for it, a transient failure (#1943 A-R4).
  "push_endpoint_blocked",
  "recipient_preferences_disabled",
  "household_pending_deletion",
  "worker_cycle_failed",
  "unexpected_failure",
  "server_notice",
  "signal_received",
  "shutdown_requested",
  "retry_scheduled",
  "retry_exhausted",
  "not_configured",
  "disabled",
  "invalid_event",
  /* A startup refusal that a restart cannot fix (#437). Named separately from
     the generic migration_integrity so an operator - and repair.sh - can tell
     "this database belongs to a different build" from a general failure. */
  "database_mismatch",
  /* The claim (ADR-0022, ADR-0023 §8). `bootstrap_unclaimed` is the state an
     instance boots into before anyone has claimed it; `bootstrap_rejected` is
     a claim attempt that did not match. Neither record ever carries the code
     itself — the notice is printed outside this protocol on purpose, and is
     the only place in Orbit that prints a secret. */
  "bootstrap_unclaimed",
  "bootstrap_rejected",
  /* Local sign-in (ADR-0023 §8). `credentials_rejected` is a password that did
     not match — or an address that has no account, which is deliberately the
     same record; `attempts_exhausted` is the verification gate turning a
     caller away. Neither ever carries the address, the password or a count. */
  "credentials_rejected",
  "attempts_exhausted",
  /* Recent authentication (ADR-0023 §5, §8): a step-up came back without a
     usable re-authentication — no `auth_time`, a stale one, or an identity
     that is not the one holding the session. The operator needs to know,
     because a provider that ignores `max_age` blocks every sensitive action;
     the record names no person and no provider text. */
  "step_up_rejected",
  /* A new provider identity refused because its email already belongs to an
     Orbit account (ADR-0023 §3, #1242): Orbit's rule, not a provider fault,
     and the person's remedy is to sign in to that account and link. */
  "link_required",
  /* The claim's two provider refusals (ADR-0022, ADR-0023 §8, #1242): a
     provider sign-in before the instance is claimed, and one after a local
     administrator holds it. Orbit's rule, not a provider fault. */
  "bootstrap_required",
  "bootstrap_claimed",
  /* Tier 1 metadata (ADR-0024 decision 5): one stored value would not
     authenticate. The record names the table, column and row so an
     administrator can find it; it never carries the value, the ciphertext or
     any key material, and the rest of the row keeps working. */
  "metadata_integrity_failed",
  /* A mail send that failed in a way the transport could not classify
     (`sendBoundedMail`'s own word, #1405 alert). */
  "unknown",
  /* A failed outgoing or incoming mail provider check (#1626): the class of
     failure, never the provider's own text, host or credential. */
  "dns_failed",
  "connection_refused",
  "timeout",
  "tls_certificate",
  "tls_hostname",
  "auth_rejected",
  "starttls_unavailable",
  "other",
  /* #2055: see the record_differs state. */
  "vapid_public_key_record_differs",
] as const;
export type OperationalReason = typeof operationalReasons[number];

/**
 * A free-form failure code as a loggable reason: a listed reason passes
 * through, anything else is `unexpected_failure` rather than a dropped field.
 * The one place a stored code is narrowed to the schema, so a caller does not
 * hand-write the membership test.
 */
export function asOperationalReason(value: string): OperationalReason {
  return (operationalReasons as readonly string[]).includes(value)
    ? value as OperationalReason
    : "unexpected_failure";
}

export const operationalActions = [
  "none",
  "check_configuration",
  "repair_configuration",
  "check_database",
  "check_migrations",
  "check_scanner",
  "check_parser",
  /* The optional local model of ADR-0025: reachable, loaded and answering
     inside its deadline. Distinct from check_parser because the parser being
     down blocks processing, while the model being down only costs suggestions. */
  "check_model",
  "check_provider",
  "retry",
  "retry_job",
  "discard_job",
  "inspect_admin_diagnostics",
  "restore_backup",
  "run_recovery",
  "contact_operator",
  /* Not "restart": both sides of the disagreement survive a restart, so
     restarting loops forever (#437). */
  "attach_matching_database",
  /* Scanning was turned off by choice (#1170): allowed, but the recommended
     state is on, and the detail names the command that turns it back on. */
  "enable_scanner",
] as const;
export type OperationalAction = typeof operationalActions[number];

export const operationalImpacts = [
  "none",
  "sign_in_blocked",
  "application_unavailable",
  "application_degraded",
  "database_unavailable",
  "migration_blocked",
  "document_upload_blocked",
  "document_processing_blocked",
  /* ADR-0025 section 5: the model path failed, so an upload gets the heuristic
     proposal alone. Nothing is blocked and no user sees an error. */
  "heuristic_suggestions_only",
  "notification_delivery_delayed",
  "mail_receipt_delayed",
  "mail_delivery_delayed",
  "backup_unavailable",
  "recovery_blocked",
  "worker_degraded",
  /* One field is unreadable, not the row and not the application. */
  "metadata_field_unreadable",
  /* A member's sending address must be checked again before their forwarded
     mail is attributed to them. */
  "sender_check_required",
] as const;
export type OperationalImpact = typeof operationalImpacts[number];

export const configurationSettings = [
  "ORBIT_CONFIG_SCHEMA_VERSION",
  "authentication",
  "database",
  "documents",
  /* The fixture harness, refused in a production build (#773). */
  "fixtures",
  "logging",
  "mail",
  "imap",
  "push",
  "processing",
  "ai",
  /* OPERATOR_ALERT_ADDRESS (#1405): where Orbit writes when it cannot run safely. */
  "alerts",
  /* ORBIT_TRUSTED_PROXIES (ADR-0054): the proxies Orbit takes a client's address from. */
  "trusted-proxies",
] as const;
export type ConfigurationSetting = typeof configurationSettings[number];

/* `configuration_key` (#1405): the document key settings hold no usable key.
   Reported, but it does not stop the start: the instance comes up locked so
   it can say so to members and to the operator. */
export const configurationProblemCodes = ["configuration_version", "configuration_core", "configuration_optional", "configuration_key"] as const;
export type ConfigurationProblemCode = typeof configurationProblemCodes[number];

export const configurationFallbacks = ["startup_blocked", "feature_disabled"] as const;
export type ConfigurationFallback = typeof configurationFallbacks[number];

export const operationalEvents = {
  "application.startup": "application",
  "application.error": "application",
  "shutdown.signal": "shutdown",
  "startup.configuration": "configuration",
  "startup.migration": "migrations",
  "database.connection": "database",
  "database.notice": "database",
  "database.migration": "migrations",
  "auth.configuration": "authentication",
  "auth.provider": "authentication",
  /* Local sign-in (M7). Neither of the two authentication events above fits a
     password attempt — nothing about the configuration changed and no provider
     was involved — and an operator reading the log should be able to tell the
     three apart at a glance. */
  "auth.local": "authentication",
  /* What became of one forgotten-password request (ADR-0053 §9), as one word
     in the detail. Never an address or a user id. */
  "auth.reset": "authentication",
  /* The limits on wrong passwords by visitor address (ADR-0054 section 7), as
     one word in the detail: `ban_started` or `store_full`. Never an address. */
  "auth.address_limit": "authentication",
  "notification.worker": "notification",
  "document.worker": "document",
  "document.job": "document",
  "document.lifecycle": "document",
  "document.scanner": "scanner",
  "document.scan": "scanner",
  "document.inspection": "document",
  "document.preview": "document",
  "document.parse": "parser",
  /* The optional local-model proposer (ADR-0025). It reports beside the
     document events rather than the parser's, because a failure here degrades
     suggestions instead of stopping processing. */
  "document.model_extraction": "document",
  "imap.ingestion": "ingestion",
  "imap.receipt": "mail",
  /* One failed provider check at preflight (#1626): the outgoing (SMTP) and
     incoming (IMAP) halves report apart so the log says which half failed. */
  "mail.smtp.verify": "mail",
  "imap.verify": "mail",
  /* A member's stored sending address (the mail relay's sender check). */
  "mail-relay.sender": "mail",
  "delivery.smtp": "delivery",
  "delivery.push": "delivery",
  "backup.operation": "backup",
  "recovery.operation": "recovery",
  "maintenance.worker": "maintenance",
  "configuration.problem": "configuration",
  /* Tier 1 metadata encryption (ADR-0024): a value that failed its integrity
     check. */
  "metadata.integrity": "metadata",
  /* The document KEK rewrap worker (#932, ADR-0017): reports beside
     "document.job" rather than reusing it, because this is a whole rotation's
     outcome across all three key populations, not one job's. */
  "document.kek_rotation": "document",
  /* Portable-archive import rollback (#1151 RANGE-R2): a crash-recovery sweep
     or an aborted document restore that could not fully clean up. Reports
     beside the document events because what it names is document ciphertext
     left behind, not a portable-archive export file. */
  "portable_archive.import": "document",
  /* Whether Orbit holds a usable encryption key (#1405): the startup verdict,
     sign-ins refused while it does not, and the operator alert. */
  "encryption.key": "encryption",
  /* Push keys at start-up (#2055): the VAPID_PUBLIC_KEY record differs from the
     key worked out from the private key. Carries no key material. */
  "configuration.push": "configuration",
} as const;
export type OperationalEventName = keyof typeof operationalEvents;
export type OperationalComponent = typeof operationalEvents[OperationalEventName];

declare const operationalDetailBrand: unique symbol;

/**
 * The one pass-through field the closed schema allows (#718): a short,
 * bounded description of what happened, for cases the enums cannot express
 * ("applied 17 of 18 does not match 0018_x").
 *
 * It is a branded string with exactly one constructor, the `operationalDetail`
 * tagged template below, so a plain string never typechecks as a detail. The
 * words therefore always come from a source literal - a reviewable act -
 * while interpolated values are restricted to numbers and bounded tokens.
 * That is what keeps the log free of SQL, credentials and provider text
 * without relying on every future caller remembering the rule.
 */
export type OperationalDetail = string & { readonly [operationalDetailBrand]: true };

/** Migration tags, setting names, counts: identifiers, never values. */
const detailTokenPattern = /^[0-9A-Za-z_.-]{1,64}$/u;
const detailMaxLength = 256;
const detailRedaction = "[unavailable]";

/** One line, printable characters only: a log record is not a place a caller
 *  gets to forge extra records from, so control and formatting characters go. */
function boundedDetailText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, detailMaxLength);
}

function renderDetailValue(value: unknown): string {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : detailRedaction;
  if (typeof value === "string" && detailTokenPattern.test(value)) return value;
  return detailRedaction;
}

/**
 * The only way to build an `OperationalDetail`:
 * `` operationalDetail`applied ${applied} of ${expected} from ${tag}` ``.
 * Anything interpolated that is not a finite number or a bounded token is
 * rendered `[unavailable]` rather than dropped, so the operator can see that
 * something was withheld instead of reading a sentence with a hole in it.
 */
export function operationalDetail(literals: TemplateStringsArray, ...values: unknown[]): OperationalDetail {
  const text = literals.reduce(
    (accumulator, literal, index) => accumulator + literal + (index < values.length ? renderDetailValue(values[index]) : ""),
    "",
  );
  return boundedDetailText(text) as OperationalDetail;
}

/**
 * The second, narrower way to build an `OperationalDetail` (#717): a startup
 * configuration validator's own message, when that message is a fixed string
 * the validator's author wrote to name the rule it enforces ("OIDC_SCOPES
 * must include openid", the session secret's own remedy) rather than data
 * derived from the value under test. Bounded and sanitised exactly like
 * `operationalDetail`'s output, so the safety property (one printable line,
 * no control characters, 256 characters) is identical either way.
 *
 * This is deliberately NOT a general escape hatch: `operationalDetail`
 * still refuses to interpolate free text because most callers cannot promise
 * their string is safe. A caller reaching for this one is promising it — do
 * not pass it a message that might carry a secret, a raw exception dump from
 * an untrusted source, or provider text.
 */
export function operationalDetailFromValidatorMessage(message: string): OperationalDetail {
  return boundedDetailText(message) as OperationalDetail;
}

/**
 * The detail for a caught error (#1288): its class, an HTTP status where it
 * has one, and a short code where it has one - `error_class=PostgresError
 * code=ECONNREFUSED`. The message is deliberately never included: driver and
 * provider messages carry connection strings, SQL and personal data, and
 * there is no redaction helper that can promise otherwise. Class and code are
 * held to the same bounded-token rule as `operationalDetail` interpolations;
 * one that fails it (or a status outside 100-599) is left out rather than
 * logged, so a hostile `name`, `code` or `status` cannot smuggle text in.
 */
export function operationalErrorDetail(error: unknown): OperationalDetail {
  const fields = error !== null && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const rawClass = error === null
    ? "null"
    : typeof error === "object"
      ? (error as object).constructor?.name
      : typeof error;
  const errorClass = typeof rawClass === "string" && detailTokenPattern.test(rawClass) ? rawClass : "unknown";
  const status = fields.status ?? fields.statusCode;
  const code = fields.code;
  const parts = [`error_class=${errorClass}`];
  if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) {
    parts.push(`status=${status}`);
  }
  if (typeof code === "string" && detailTokenPattern.test(code)) parts.push(`code=${code}`);
  return boundedDetailText(parts.join(" ")) as OperationalDetail;
}

export type OperationalEvent = {
  event: OperationalEventName;
  state: OperationalState;
  reason?: OperationalReason;
  action?: OperationalAction;
  impact?: OperationalImpact;
  durationMs?: number;
  setting?: ConfigurationSetting;
  problemCode?: ConfigurationProblemCode;
  fallback?: ConfigurationFallback;
  detail?: OperationalDetail;
};

/* The runtime half of the closed schema. Written as a full record of the
   event type so that adding a field to `OperationalEvent` without deciding
   what happens to it here is a compilation error, not a silent drop (#718). */
const operationalEventKeys: Record<keyof Required<OperationalEvent>, true> = {
  event: true,
  state: true,
  reason: true,
  action: true,
  impact: true,
  durationMs: true,
  setting: true,
  problemCode: true,
  fallback: true,
  detail: true,
};
const knownEventKeys = new Set<string>(Object.keys(operationalEventKeys));

export type OperationalRecord = {
  timestamp: string;
  level: LogLevel;
  component: OperationalComponent;
  event: OperationalEventName;
  state: OperationalState;
  reason: OperationalReason | null;
  action: OperationalAction | null;
  impact: OperationalImpact | null;
  duration_ms: number | null;
  setting: ConfigurationSetting | null;
  problem_code: ConfigurationProblemCode | null;
  fallback: ConfigurationFallback | null;
  detail: string | null;
};

const levelRank: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };
let cachedLevel: LogLevel | undefined;
let cachedFormat: LogFormat | undefined;
const LOG_DEDUP_COOLDOWN_MS = 60_000;
let loggerClock = (): number => Date.now();
const repeatableFailureStates = new Set<OperationalState>(["degraded", "retrying", "exhausted", "blocked", "invalid"]);
const lastTransitions = new Map<string, { inputState: string; emittedAt: number }>();

export function getLogLevel(environment: NodeJS.ProcessEnv = process.env): LogLevel {
  if (environment === process.env && cachedLevel) return cachedLevel;
  const parsed = z.enum(logLevels).safeParse(environment.ORBIT_LOG_LEVEL);
  const level = parsed.success ? parsed.data : "info";
  if (environment === process.env) cachedLevel = level;
  return level;
}

export function getLogFormat(environment: NodeJS.ProcessEnv = process.env): LogFormat {
  if (environment === process.env && cachedFormat) return cachedFormat;
  const parsed = z.enum(logFormats).safeParse(environment.ORBIT_LOG_FORMAT);
  const format = parsed.success ? parsed.data : "text";
  if (environment === process.env) cachedFormat = format;
  return format;
}

export function resetLogLevelForTests(): void {
  cachedLevel = undefined;
  cachedFormat = undefined;
  lastTransitions.clear();
}

export function resetLoggerForTests(): void {
  resetLogLevelForTests();
  loggerClock = () => Date.now();
}

export function setLoggerClockForTests(clock: (() => number) | undefined): void {
  loggerClock = clock ?? (() => Date.now());
}

function boundedDuration(durationMs: number | undefined): number | null {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return null;
  return Math.min(Math.floor(durationMs), 86_400_000);
}

/**
 * A field that is not in the schema used to be dropped between the call site
 * and the output, so a green test could sit on top of a log line that never
 * carried it (#718). Outside production that is now a crash: the type system
 * already refuses it, so reaching here means something bypassed the types and
 * the next person deserves to find out at their desk rather than in an
 * incident. Production keeps serving - `normalizeEvent` rebuilds the record
 * from the allowlist below, so the unknown key is stripped either way.
 */
function rejectUnknownKeys(event: OperationalEvent): void {
  const unknown = Object.keys(event).filter((key) => !knownEventKeys.has(key));
  if (unknown.length === 0 || process.env.NODE_ENV === "production") return;
  throw new Error(`operational log event carries fields outside its schema: ${boundedDetailText(unknown.join(", "))}`);
}

function normalizeEvent(event: OperationalEvent): OperationalEvent {
  rejectUnknownKeys(event);
  const safeEvent = event.event in operationalEvents ? event.event : "application.error";
  const safeState = operationalStates.includes(event.state) ? event.state : "degraded";
  const safeReason = event.reason && operationalReasons.includes(event.reason) ? event.reason : undefined;
  const safeAction = event.action && operationalActions.includes(event.action) ? event.action : undefined;
  const safeImpact = event.impact && operationalImpacts.includes(event.impact) ? event.impact : undefined;
  const safeSetting = event.setting && configurationSettings.includes(event.setting) ? event.setting : undefined;
  const safeProblemCode = event.problemCode && configurationProblemCodes.includes(event.problemCode) ? event.problemCode : undefined;
  const safeFallback = event.fallback && configurationFallbacks.includes(event.fallback) ? event.fallback : undefined;
  /* Re-bounded here as well as in the tagged template: the brand is a
     compile-time guarantee, and a record must stay one printable line even
     when a caller has cast its way past the types. */
  const detailText = typeof event.detail === "string" ? boundedDetailText(event.detail) : "";
  const safeDetail = detailText.length > 0 ? (detailText as OperationalDetail) : undefined;
  return {
    event: safeEvent,
    state: safeState,
    ...(safeReason ? { reason: safeReason } : {}),
    ...(safeAction ? { action: safeAction } : {}),
    ...(safeImpact ? { impact: safeImpact } : {}),
    durationMs: boundedDuration(event.durationMs) ?? undefined,
    ...(safeSetting ? { setting: safeSetting } : {}),
    ...(safeProblemCode ? { problemCode: safeProblemCode } : {}),
    ...(safeFallback ? { fallback: safeFallback } : {}),
    ...(safeDetail ? { detail: safeDetail } : {}),
  };
}

function createRecord(level: LogLevel, event: OperationalEvent, timestamp = new Date().toISOString()): OperationalRecord {
  const normalized = normalizeEvent(event);
  return {
    timestamp,
    level,
    component: operationalEvents[normalized.event],
    event: normalized.event,
    state: normalized.state,
    reason: normalized.reason ?? null,
    action: normalized.action ?? null,
    impact: normalized.impact ?? null,
    duration_ms: normalized.durationMs ?? null,
    setting: normalized.setting ?? null,
    problem_code: normalized.problemCode ?? null,
    fallback: normalized.fallback ?? null,
    detail: normalized.detail ?? null,
  };
}

function renderText(record: OperationalRecord, color = shouldUseColor()): string {
  const level = record.level.toUpperCase();
  const levelText = color ? `\u001b[${record.level === "error" ? 31 : record.level === "warn" ? 33 : 36}m${level}\u001b[0m` : level;
  return [
    record.timestamp,
    levelText,
    "orbit",
    record.component,
    record.event,
    `state=${record.state}`,
    `reason=${record.reason ?? "-"}`,
    `action=${record.action ?? "-"}`,
    `impact=${record.impact ?? "-"}`,
    `duration_ms=${record.duration_ms ?? "-"}`,
    `setting=${record.setting ?? "-"}`,
    `problem_code=${record.problem_code ?? "-"}`,
    `fallback=${record.fallback ?? "-"}`,
    /* Last, and the only quoted column: it is the one field that may contain
       spaces, so quoting keeps the stable columns ahead of it parseable. */
    `detail=${record.detail === null ? "-" : JSON.stringify(record.detail)}`,
  ].join(" ");
}

export function shouldUseColor(environment: NodeJS.ProcessEnv = process.env, stream: NodeJS.WriteStream = process.stdout): boolean {
  return environment.NO_COLOR === undefined && stream.isTTY === true;
}

export function formatRecord(level: LogLevel, event: OperationalEvent, timestamp?: string): string {
  const record = createRecord(level, event, timestamp);
  return getLogFormat() === "json" ? JSON.stringify(record) : renderText(record);
}

export function formatJsonRecord(level: LogLevel, event: OperationalEvent, timestamp?: string): string {
  return JSON.stringify(createRecord(level, event, timestamp));
}

function transitionSource(record: OperationalRecord): string {
  return [record.component, record.event, record.setting, record.problem_code, record.fallback].join("|");
}

function transitionState(record: OperationalRecord): string {
  return [record.state, record.reason, record.action, record.impact].join("|");
}

function recoveryRecord(record: OperationalRecord, previous: { inputState: string } | undefined): OperationalRecord {
  if (record.state !== "ready" || previous === undefined) return record;
  const previousState = previous.inputState.split("|", 1)[0] as OperationalState;
  if (!repeatableFailureStates.has(previousState)) return record;
  return { ...record, state: "recovered" };
}

function emit(level: LogLevel, event: OperationalEvent): void {
  if (levelRank[level] > levelRank[getLogLevel()]) return;
  const inputRecord = createRecord(level, event);
  const source = transitionSource(inputRecord);
  const previous = lastTransitions.get(source);
  const record = recoveryRecord(inputRecord, previous);
  const inputState = transitionState(inputRecord);
  const now = loggerClock();
  if (previous?.inputState === inputState) {
    if (!repeatableFailureStates.has(inputRecord.state)) return;
    if (now >= previous.emittedAt && now - previous.emittedAt < LOG_DEDUP_COOLDOWN_MS) return;
  }
  lastTransitions.set(source, { inputState, emittedAt: now });
  const outputStream = level === "error" || level === "warn" ? process.stderr : process.stdout;
  const rendered = getLogFormat() === "json"
    ? JSON.stringify(record)
    : renderText(record, shouldUseColor(process.env, outputStream));
  if (level === "error") console.error(rendered);
  else if (level === "warn") console.warn(rendered);
  else console.log(rendered);
}

/**
 * An object literal's excess-property check does not survive a spread, so
 * `{ ...verdict, detail: x }` used to compile and then lose `detail` at
 * runtime (#718). Requiring every key outside the schema to be `never` closes
 * that: the extra key is part of the inferred type however it got there, and
 * nothing is assignable to `never`.
 */
type ExactOperationalEvent<T extends OperationalEvent> = T & Record<Exclude<keyof T, keyof OperationalEvent>, never>;

export const log = {
  error: <T extends OperationalEvent>(event: ExactOperationalEvent<T>) => emit("error", event),
  warn: <T extends OperationalEvent>(event: ExactOperationalEvent<T>) => emit("warn", event),
  info: <T extends OperationalEvent>(event: ExactOperationalEvent<T>) => emit("info", event),
  debug: <T extends OperationalEvent>(event: ExactOperationalEvent<T>) => emit("debug", event),
};
