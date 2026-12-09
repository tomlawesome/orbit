import { randomUUID } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { Agent as HttpsAgent } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import nodemailer from "nodemailer";
import webPush from "web-push";
import { and, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import {
  auditLog,
  dueEvents,
  households,
  items,
  memberships,
  notificationDeliveries,
  pushSubscriptions,
  reminderRules,
  userPreferences,
  users,
} from "@/db/schema";
import { householdOwnerLockKey } from "@/lib/auth/authority-locks";
import { asOperationalReason, log, operationalDetail, type OperationalReason } from "@/lib/logger";
import {
  DEFAULT_ENABLED_CHANNELS,
  DEFAULT_FINAL_WARNING_DAYS,
  DEFAULT_FIRST_WARNING_DAYS,
  effectiveReminderOffsets,
  type ReminderOffset,
  type RecipientWarningDays,
} from "@/lib/preferences";
import { readRuntimeSecret } from "@/lib/runtime-secret";
import { resolvePushKeys } from "@/server/push-keys";
import { openInstanceMetadataReader, openMetadataReaders } from "@/server/metadata/fields";
import { appHost, formatInvitationDate, householdLine, renderMail } from "@/server/invitations/mail";
import { deliverApprovalNotices } from "@/server/mail-in/approval-notice";

// Re-exported so every existing import of these from this module (the
// dispatch worker) keeps working: the pure logic itself lives in
// src/lib/preferences.ts, free of this module's server-only dependencies
// (nodemailer, web-push, the database) (#487).
export { effectiveReminderOffsets };
export type { ReminderOffset, RecipientWarningDays };

const notificationEnvironmentSchema = z.object({
  SMTP_HOST: z.string().trim().max(253).optional().default(""),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  /* The install-time contract accepts "" as "not set" for every one of these
     fields (#1151 SF2-F2): every other field here is a plain, unconstrained
     string so an empty one parses fine on its own, but an enum has no empty
     member to land on, so "" failed `.parse()` outright and crashed the
     running app at boot instead of falling back to the default the way
     every other unset field does. The preprocess step treats "" as "not
     provided" before the enum ever sees it; anything else that is not a
     real member still fails, exactly as it always has. */
  SMTP_SECURITY: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.enum(["starttls", "implicit_tls"]).optional().default("starttls"),
  ),
  SMTP_USER: z.string().trim().max(320).optional().default(""),
  SMTP_PASSWORD: z.string().optional().default(""),
  SMTP_FROM: z.string().min(1).default("Orbit <orbit@localhost>"),
  VAPID_SUBJECT: z.string().optional().default(""),
  VAPID_PUBLIC_KEY: z.string().optional().default(""),
  VAPID_PRIVATE_KEY: z.string().optional().default(""),
  WORKER_POLL_SECONDS: z.coerce.number().int().min(10).max(3_600).default(60),
  NOTIFICATION_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
});

export interface NotificationWorkerConfig {
  smtpUrl: string;
  smtpSecurity: "starttls" | "implicit_tls";
  smtpFrom: string;
  vapidSubject: string;
  vapidPublicKey: string;
  vapidPrivateKey: string;
  pollMilliseconds: number;
  maxAttempts: number;
}

export type SmtpProviderVerification = "ready" | "smtp_unconfigured" | "smtp_unavailable" | "smtp_rejected" | "unsafe_input";

export const notificationFailureCategories = [
  "smtp_unconfigured",
  "smtp_unavailable",
  "smtp_rejected",
  "push_unconfigured",
  "push_unsubscribed",
  "push_unavailable",
  "recipient_preferences_disabled",
  "household_pending_deletion",
  "membership_removed",
  /* #1151 A4-S5: a delivery that went stale while it sat retrying -- its
     scheduled instant older than the catch-up window honours -- used to be
     cancelled with a bare `null` reason, the same as the row had going in.
     An admin reading the Operations panel could not tell that one apart
     from the several other conditions already cancelling it with no
     diagnostic at all; this one at least now names itself. */
  "reminder_stale",
  /* #963: the item's name is Tier 2 ciphertext and would not decrypt — a
     locked instance or a damaged value. Retried like any transient fault,
     because both causes are repairable and neither justifies a nameless
     reminder. */
  "item_title_unreadable",
  /* #969: the recipient's own address is Tier 2 ciphertext under the instance
     key, and would not decrypt — the same two causes, and the same answer.
     The reminder is left for a later run rather than sent to nowhere or
     cancelled: neither cause is the recipient's doing. */
  "recipient_address_unreadable",
  "unknown",
] as const;

export type NotificationFailureCategory = typeof notificationFailureCategories[number];

function operationalNotificationReason(category: NotificationFailureCategory): OperationalReason {
  if (category === "unknown") return "provider_error";
  return asOperationalReason(category);
}

export interface NotificationWorkerHealth {
  started: boolean;
  running: boolean;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastErrorCategory: NotificationFailureCategory | null;
}

export interface SmtpNotification {
  from: string;
  to: string;
  subject: string;
  text: string;
  /**
   * The HTML alternative, when the message has one (#481).
   *
   * Optional: every Orbit mail carries it now (#1648), drawn as the ratified
   * card, and the client picks. The text part is still written to stand alone
   * rather than as a fallback.
   */
  html?: string;
  tlsMode: NotificationWorkerConfig["smtpSecurity"];
}

export interface PushNotification {
  target: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  };
  payload: {
    title: string;
    body: string;
    url: "/";
  };
}

export interface NotificationProviders {
  sendEmail(notification: SmtpNotification): Promise<void>;
  sendPush(notification: PushNotification): Promise<void>;
}

type NotificationDatabase = ReturnType<typeof getDb>;
type NotificationTransaction = Parameters<Parameters<NotificationDatabase["transaction"]>[0]>[0];

export interface NotificationWorkerDependencies {
  /** A separate Drizzle client may be supplied for concurrency tests. */
  db?: NotificationDatabase;
  /** Supplies one stable instant for a complete worker cycle. */
  now?: () => Date;
  /** Supplies a lease identity per claimed row. */
  nextLeaseToken?: () => string;
  /** Explicit provider fakes keep tests off the network. */
  providers?: NotificationProviders;
  /** Deterministic barrier used to model a lease handoff before dispatch. */
  beforeProviderDispatch?: (delivery: { id: string; channel: "email" | "web_push" }) => Promise<void>;
  leaseDurationMs?: number;
  retryDelayMs?: (attempts: number) => number;
  claimLimit?: number;
}

const notificationLeaseDurationMs = 10 * 60_000;
const notificationCatchUpWindowMs = 24 * 60 * 60_000;
const notificationRetryBackoffCapMs = 60 * 60_000;

type ProviderErrorDetails = {
  code?: unknown;
  responseCode?: unknown;
  statusCode?: unknown;
};

function isRevokedPushStatus(statusCode: number | undefined): boolean {
  return statusCode === 401 || statusCode === 403 || statusCode === 404 || statusCode === 410;
}

/**
 * The push connection's resolved address fell in a blocked range (#1929 part
 * 2). Fixed text on purpose: it never carries the hostname, the address or
 * the endpoint URL, so it is safe wherever an error ends up.
 */
export class BlockedPushEndpointError extends Error {
  readonly code = "EPUSH_ENDPOINT_BLOCKED" as const;

  constructor() {
    super("push endpoint resolved to a blocked address");
    this.name = "BlockedPushEndpointError";
  }
}

function isBlockedPushEndpointError(error: unknown): boolean {
  return (error as ProviderErrorDetails | undefined)?.code === "EPUSH_ENDPOINT_BLOCKED";
}

/**
 * The one revocation rule for both `sendPush` callers (#1929 part 2, #1943
 * A-R4): only the push service saying the subscription is gone revokes it --
 * 404 or 410, or 401/403 for a VAPID key mismatch (RFC 8030 §7.3). An
 * endpoint whose lookup answered a blocked address is not revoked: that
 * answer reflects the resolver and the network, not the push service, so it
 * is a transient failure under the existing bounded retry. The SSRF guard
 * still never makes the connection. A blocked address logs one warn line
 * naming only the subscription id.
 */
export function isRevokedPushFailure(error: unknown, subscriptionId: string): boolean {
  if (isBlockedPushEndpointError(error)) {
    log.warn({
      event: "delivery.push",
      state: "blocked",
      reason: "push_endpoint_blocked",
      action: "none",
      detail: operationalDetail`subscription=${subscriptionId}`,
    });
    return false;
  }
  const statusCode = (error as ProviderErrorDetails | undefined)?.statusCode;
  return isRevokedPushStatus(typeof statusCode === "number" ? statusCode : undefined);
}

/**
 * Maps provider failures to the administrator-safe vocabulary before they are
 * persisted. Provider messages can contain addresses, hosts, or credentials.
 */
export function categorizeProviderError(channel: "email" | "web_push", error: unknown): NotificationFailureCategory {
  const details = error as ProviderErrorDetails | undefined;
  // nodemailer wraps a system error (ESOCKET, ECONNECTION, EDNS) and keeps the
  // system code in `originalCode`, as invitations/send.ts reads it.
  const rawCode = typeof details?.code === "string" ? details.code : "";
  const originalCode = (error as { originalCode?: unknown } | undefined)?.originalCode;
  const code = ["ESOCKET", "ECONNECTION", "EDNS"].includes(rawCode) && typeof originalCode === "string" ? originalCode : rawCode;
  const responseCode = typeof details?.responseCode === "number" ? details.responseCode : undefined;
  const statusCode = typeof details?.statusCode === "number" ? details.statusCode : undefined;

  if (channel === "email") {
    if (["EAUTH", "EENVELOPE", "EMESSAGE"].includes(code)
      || (responseCode !== undefined && responseCode >= 500 && responseCode < 600)) return "smtp_rejected";
    if (["ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "ENOTFOUND", "ETIMEDOUT", "EHOSTUNREACH"].includes(code)) {
      return "smtp_unavailable";
    }
    if (responseCode !== undefined && responseCode >= 400 && responseCode < 500) return "smtp_unavailable";
    return "unknown";
  }

  // 401/403 is what a push service answers for a subscription made with a
  // different VAPID key (a recovered host generates a new pair): it will never
  // succeed, so it is gone, not transient. A blocked lookup answer is the
  // network's, not the push service's, so it is unavailable (#1943 A-R4).
  if (isRevokedPushStatus(statusCode)) return "push_unsubscribed";
  if (code === "EPUSH_ENDPOINT_BLOCKED") return "push_unavailable";
  if (["ECONNREFUSED", "ECONNRESET", "ENETUNREACH", "ENOTFOUND", "ETIMEDOUT", "EHOSTUNREACH"].includes(code)
    || (statusCode !== undefined && statusCode >= 500)) {
    return "push_unavailable";
  }
  return "unknown";
}

/** Returns the terminal or retry state without exposing provider error details. */
export function deliveryFailureState(
  category: NotificationFailureCategory,
  attempts: number,
  maxAttempts: number,
): "cancelled" | "failed" | "retry" {
  if ([
    "smtp_unconfigured",
    "smtp_rejected",
    "push_unconfigured",
    "push_unsubscribed",
    "recipient_preferences_disabled",
    "household_pending_deletion",
    "membership_removed",
  ].includes(category)) return "cancelled";
  return attempts >= maxAttempts ? "failed" : "retry";
}

/** Returns a bounded exponential delay for a transient notification failure. */
export function notificationRetryDelayMs(attempts: number): number {
  const boundedAttempts = Math.max(1, Math.min(Math.floor(attempts), 7));
  return Math.min(notificationRetryBackoffCapMs, 60_000 * (2 ** (boundedAttempts - 1)));
}

export function getNotificationWorkerConfig(environment: NodeJS.ProcessEnv = process.env): NotificationWorkerConfig {
  const smtpPassword = readRuntimeSecret(environment, "SMTP_PASSWORD");
  /* #2055: both push keys come from the private key; the VAPID_PUBLIC_KEY line
     is only a record and is never used as the key. */
  const pushKeys = resolvePushKeys(environment);
  const parsed = notificationEnvironmentSchema.parse({
    ...environment,
    SMTP_PASSWORD: smtpPassword,
    VAPID_PRIVATE_KEY: pushKeys.privateKey,
  });
  const smtpRequested = Boolean(parsed.SMTP_HOST || parsed.SMTP_USER || parsed.SMTP_PASSWORD);
  if (smtpRequested && !(parsed.SMTP_HOST && parsed.SMTP_USER && parsed.SMTP_PASSWORD)) throw new Error("SMTP_HOST, SMTP_USER, and SMTP_PASSWORD must be configured together");
  const smtpSecurity = parsed.SMTP_SECURITY;
  const smtpPort = parsed.SMTP_PORT ?? (smtpSecurity === "implicit_tls" ? 465 : 587);
  const smtpUrl = smtpRequested
    ? `${smtpSecurity === "implicit_tls" ? "smtps" : "smtp"}://${encodeURIComponent(parsed.SMTP_USER)}:${encodeURIComponent(parsed.SMTP_PASSWORD)}@${parsed.SMTP_HOST}:${smtpPort}`
    : "";
  return {
    smtpUrl,
    smtpSecurity,
    smtpFrom: parsed.SMTP_FROM,
    vapidSubject: parsed.VAPID_SUBJECT,
    vapidPublicKey: pushKeys.publicKey,
    vapidPrivateKey: parsed.VAPID_PRIVATE_KEY,
    pollMilliseconds: parsed.WORKER_POLL_SECONDS * 1_000,
    maxAttempts: parsed.NOTIFICATION_MAX_ATTEMPTS,
  };
}

/**
 * The worker's own settings with no outgoing mail in them (#1629): polling,
 * attempts and push, read from the environment as before. Outgoing mail is
 * the sending row's (`src/server/mail-in/sending-settings.ts`,
 * `outgoingMailConfig`), so the deprecated `SMTP_*` lines are blanked here
 * and an incomplete set of them can no longer stop the worker loading.
 */
export function getNotificationWorkerSettings(environment: NodeJS.ProcessEnv = process.env): NotificationWorkerConfig {
  return getNotificationWorkerConfig({
    ...environment,
    SMTP_HOST: "",
    SMTP_PORT: undefined,
    SMTP_SECURITY: undefined,
    SMTP_USER: "",
    SMTP_PASSWORD: "",
    SMTP_PASSWORD_FILE: undefined,
    SMTP_FROM: undefined,
  });
}

/** The worker's settings plus outgoing mail from the sending row, never `SMTP_*` (#1629). */
async function loadWorkerConfig(): Promise<NotificationWorkerConfig> {
  const { outgoingMailConfig } = await import("@/server/mail-in/sending-settings");
  return outgoingMailConfig();
}

/**
 * Every outbound provider request's bound (#1151 SR2-R4, A4-R3): both
 * channels' dispatch runs inside the household's own DB advisory lock
 * (`dispatchUnderHouseholdLifecycleLock`), so an unbounded request to a
 * blackholed provider holds that lock -- and therefore every ordinary
 * workspace write for the household -- for as long as the provider never
 * answers, rather than for this many seconds.
 */
export const NOTIFICATION_PROVIDER_TIMEOUT_MS = 5_000;

/**
 * Builds a TLS-pinned Nodemailer transport without exposing provider details.
 *
 * nodemailer's `createTransport(urlString, secondArgument)` only ever reads
 * `secondArgument` as *mail* defaults (e.g. a default `from`) — never as
 * connection/transport options — whenever the first argument is a URL
 * string (see `nodemailer/lib/nodemailer.js` and `Mailer`'s constructor).
 * Passing `requireTLS`, `tls`, or the timeout bounds there is silently
 * discarded (#383 finding 1's fix depends on the timeouts actually taking
 * effect, which surfaced this). nodemailer's own URL parser does read
 * connection options from the URL's query string
 * (`shared.parseConnectionUrl`, including a `tls.<key>` nested form), so
 * that is the supported way to carry them through a URL-shaped transporter.
 */
export function createSmtpTransport(config: NotificationWorkerConfig, timeouts = true): ReturnType<typeof nodemailer.createTransport> {
  let url: URL;
  try { url = new URL(config.smtpUrl); } catch { return nodemailer.createTransport(config.smtpUrl); }
  url.searchParams.set("requireTLS", String(config.smtpSecurity === "starttls"));
  url.searchParams.set("tls.minVersion", "TLSv1.2");
  url.searchParams.set("tls.rejectUnauthorized", "true");
  if (url.hostname) url.searchParams.set("tls.servername", url.hostname);
  if (timeouts) {
    url.searchParams.set("connectionTimeout", String(NOTIFICATION_PROVIDER_TIMEOUT_MS));
    url.searchParams.set("greetingTimeout", String(NOTIFICATION_PROVIDER_TIMEOUT_MS));
    url.searchParams.set("socketTimeout", String(NOTIFICATION_PROVIDER_TIMEOUT_MS));
  }
  return nodemailer.createTransport(url.toString());
}

/** Verifies SMTP TLS and authentication only; it never sends a message. */
export async function verifySmtpProviderConnection(
  candidate?: NotificationWorkerConfig,
  onFailure?: (error: unknown) => void,
): Promise<SmtpProviderVerification> {
  const config = candidate ?? await loadWorkerConfig();
  if (!config.smtpUrl) return "smtp_unconfigured";
  let transporter: ReturnType<typeof nodemailer.createTransport> | undefined;
  try {
    transporter = createSmtpTransport(config);
    await transporter.verify();
    return "ready";
  } catch (error) {
    onFailure?.(error);
    const message = error instanceof Error ? error.message.toLowerCase() : "";
    if (message.includes("url") || message.includes("protocol")) return "unsafe_input";
    const category = categorizeProviderError("email", error);
    return category === "smtp_rejected" ? "smtp_rejected" : "smtp_unavailable";
  } finally {
    transporter?.close();
  }
}

/**
 * Converts a household-local 09:00 calendar date to UTC without allowing the
 * host machine's timezone to influence reminder delivery.
 */
export function householdReminderTime(dueDate: string, daysBefore: number, timeZone: string): Date {
  const [year, month, day] = dueDate.split("-").map(Number);
  const target = new Date(Date.UTC(year, month - 1, day - daysBefore, 9));
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(target);
  const values = Object.fromEntries(parts.map((part) => [part.type, Number(part.value)]));
  const representedAsUtc = Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute, values.second);
  return new Date(target.getTime() - (representedAsUtc - target.getTime()));
}

/** Returns true when a scheduled reminder falls before the household-local resume date. */
export function reminderIsSnoozed(
  scheduledFor: Date,
  snoozedUntil: string | null,
  timeZone: string,
): boolean {
  return Boolean(
    snoozedUntil
    && scheduledFor < householdReminderTime(snoozedUntil, 0, timeZone),
  );
}

/** Applies both the item reminder rule and the recipient's personal channels. */
export function enabledDeliveryChannels(input: {
  emailEnabled: boolean;
  pushEnabled: boolean;
  userEmailEnabled: boolean;
  userPushEnabled: boolean;
}): Array<"email" | "web_push"> {
  const channels: Array<"email" | "web_push"> = [];
  if (input.emailEnabled && input.userEmailEnabled) channels.push("email");
  if (input.pushEnabled && input.userPushEnabled) channels.push("web_push");
  return channels;
}

/**
 * The offsets for one materialization candidate row. The left join against
 * `reminder_rules` yields one row per rule for an item that has any, and a
 * single row with a null offset for an item that has none — which is exactly
 * the "no explicit rules" case the recipient's pair answers.
 */
function candidateReminderOffsets(candidate: {
  daysBefore: number | null;
  emailEnabled: boolean | null;
  pushEnabled: boolean | null;
  firstWarningDays: number | null;
  finalWarningDays: number | null;
}): ReminderOffset[] {
  return effectiveReminderOffsets(
    candidate.daysBefore === null
      ? []
      : [{
        daysBefore: candidate.daysBefore,
        emailEnabled: candidate.emailEnabled ?? DEFAULT_ENABLED_CHANNELS.emailEnabled,
        pushEnabled: candidate.pushEnabled ?? DEFAULT_ENABLED_CHANNELS.pushEnabled,
      }],
    candidate,
  );
}

/** True for IPv4 addresses reserved for loopback, link-local, or private use. */
function isPrivateOrReservedIPv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && parts[2] === 0) return true;
  // RFC 5737 documentation ranges (TEST-NET-1, -2, -3).
  if (a === 192 && b === 0 && parts[2] === 2) return true;
  if (a === 198 && b === 51 && parts[2] === 100) return true;
  if (a === 203 && b === 0 && parts[2] === 113) return true;
  return false;
}

/**
 * Parses a textual IPv6 address (optionally with a trailing dotted IPv4
 * part, no zone id) into its 16 bytes, or undefined when it is not one
 * node:net accepts. Parse-then-range-check is the OWASP SSRF-prevention
 * pattern: every spelling of an address (hex or dotted mapped forms,
 * compressed or not) reduces to the same bytes before any range test.
 */
function parseIPv6Bytes(address: string): Uint8Array | undefined {
  if (isIP(address) !== 6 || address.includes("%")) return undefined;
  let text = address.toLowerCase();
  const tail: number[] = [];
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    if (isIP(dotted[2]) !== 4) return undefined;
    tail.push(...dotted[2].split(".").map(Number));
    // Keep a trailing "::" intact; otherwise drop the separator before the IPv4 part.
    text = dotted[1].endsWith("::") ? dotted[1] : dotted[1].slice(0, -1);
  }
  const groupsNeeded = 8 - tail.length / 2;
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const toGroups = (part: string): string[] => (part === "" ? [] : part.split(":"));
  const head = toGroups(halves[0]);
  const rest = halves.length === 2 ? toGroups(halves[1]) : [];
  const fill = groupsNeeded - head.length - rest.length;
  if (halves.length === 2 ? fill < 0 : fill !== 0) return undefined;
  const groups = [...head, ...Array<string>(fill).fill("0"), ...rest];
  const bytes = new Uint8Array(16);
  for (const [index, group] of groups.entries()) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
    const value = Number.parseInt(group, 16);
    bytes[index * 2] = value >> 8;
    bytes[index * 2 + 1] = value & 0xff;
  }
  bytes.set(tail, 12);
  return bytes;
}

function embeddedIPv4(bytes: Uint8Array, offset: number): string {
  return Array.from(bytes.subarray(offset, offset + 4)).join(".");
}

/**
 * True for IPv6 bytes that are not plain global unicast, or that embed an
 * IPv4 address which is itself private or reserved (#1929 part 1).
 */
function isBlockedIPv6Bytes(bytes: Uint8Array): boolean {
  const word = (index: number): number => (bytes[index * 2] << 8) | bytes[index * 2 + 1];
  const zeroUpTo = (byteCount: number): boolean => bytes.subarray(0, byteCount).every((byte) => byte === 0);
  // ::/96 covers unspecified ::, loopback ::1 and IPv4-compatible ::a.b.c.d.
  if (zeroUpTo(12)) return true;
  // IPv4-mapped ::ffff:0:0/96.
  if (zeroUpTo(10) && word(5) === 0xffff) return isPrivateOrReservedIPv4(embeddedIPv4(bytes, 12));
  // NAT64 well-known prefix 64:ff9b::/96.
  if (word(0) === 0x64 && word(1) === 0xff9b && word(2) === 0 && word(3) === 0 && word(4) === 0 && word(5) === 0) {
    return isPrivateOrReservedIPv4(embeddedIPv4(bytes, 12));
  }
  // NAT64 local-use 64:ff9b:1::/48.
  if (word(0) === 0x64 && word(1) === 0xff9b && word(2) === 1) return true;
  // 6to4 2002::/16 embeds an IPv4 address in bytes 2-5.
  if (word(0) === 0x2002) return isPrivateOrReservedIPv4(embeddedIPv4(bytes, 2));
  // Teredo 2001::/32 and documentation 2001:db8::/32.
  if (word(0) === 0x2001 && (word(1) === 0 || word(1) === 0xdb8)) return true;
  // Discard-only 100::/64.
  if (word(0) === 0x100 && word(1) === 0 && word(2) === 0 && word(3) === 0) return true;
  // Unique-local fc00::/7.
  if ((bytes[0] & 0xfe) === 0xfc) return true;
  // Link-local fe80::/10 and deprecated site-local fec0::/10.
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true;
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true;
  // Multicast ff00::/8.
  if (bytes[0] === 0xff) return true;
  return false;
}

/**
 * True when an IP address string (IPv4 or IPv6, no brackets) must not be the
 * target of an outbound push request: private, reserved, loopback,
 * link-local, multicast, documentation, or an IPv6 form embedding such an
 * IPv4 address. Anything that does not parse as an address fails closed.
 * Exported so the outbound DNS lookup hook can check resolved addresses with
 * the same predicate.
 */
export function isBlockedPushAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPrivateOrReservedIPv4(address);
  if (version !== 6) return true;
  const bytes = parseIPv6Bytes(address);
  return bytes === undefined || isBlockedIPv6Bytes(bytes);
}

/**
 * Web-push subscription endpoints are supplied by authenticated members
 * (`/api/push/subscriptions`, validated there only as a well-formed URL)
 * and are handed straight to `web-push`, which issues an outbound HTTPS
 * POST built from the endpoint's own host and port (#383 finding 2). This
 * mirrors the outbound-boundary discipline the Tika adapter applies before
 * every fetch (src/server/documents/tika.ts): never let externally
 * influenced input reach an outbound request unconstrained. Real push
 * services are always `https:` on the default port, so this rejects
 * exactly the shapes a legitimate subscription never has.
 */
export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.port && url.port !== "443") return false;
  // The WHATWG URL parser keeps IPv6 hosts bracketed (`[::1]`); node:net's
  // isIP does not recognise the brackets, so they are stripped only for
  // the address-family checks below.
  const hostname = url.hostname.toLowerCase();
  const addressCandidate = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return false;
  if (isIP(addressCandidate) !== 0) return !isBlockedPushAddress(addressCandidate);
  return true;
}

/** One materialization candidate's own facts: a due event joined to one offset-eligible recipient. */
export interface MaterializationCandidate {
  householdId: string;
  eventId: string;
  /** When the due event came to exist: nothing was pending before it. */
  createdAt: Date;
  dueDate: string;
  timezone: string;
  userId: string;
  daysBefore: number | null;
  emailEnabled: boolean | null;
  pushEnabled: boolean | null;
  userEmailEnabled: boolean;
  userPushEnabled: boolean;
  firstWarningDays: number | null;
  finalWarningDays: number | null;
  snoozedUntil: string | null;
}

/** One row {@link materializeDeliveriesForCandidate} is ready to insert into `notification_deliveries`. */
export interface MaterializedDelivery {
  householdId: string;
  eventId: string;
  userId: string;
  channel: "email" | "web_push";
  scheduledFor: Date;
}

/**
 * Every delivery one candidate's reminders are due for, right now (#1151
 * A4-S3). Pure and dependency-free of the database by design, so the catch-up
 * rule is checkable without a fake query for every join this module's one
 * caller needs.
 *
 * An offset whose computed time already fell due is normally sent as its own
 * delivery. Past `catchUpBoundary` (`notificationCatchUpWindowMs`, 24h) it
 * used to be dropped outright -- nothing written, nothing logged -- so an
 * instance down for longer than that lost every reminder due in the gap with
 * no trace. It is now collapsed, per channel, into the single most recent of
 * the missed offsets: a real offset's own computed time, so the dispatch
 * worker's own re-check (`effectiveReminderOffsets` matched against
 * `delivery.scheduledFor`, in `deliverClaimed`) still finds it, and the
 * recipient gets one "you missed this" rather than a pile of redundant stale
 * ones or silence.
 *
 * Only a reminder that was actually pending can have been missed. An offset
 * whose moment passed before the due event existed -- a ninety-day warning on
 * an item entered nine days before it is due -- was never due to anyone, and
 * #479 settled that it is not back-fired; the catch-up window used to drop it
 * as a side effect, so catching up had to say so itself. An outage swallows
 * only what was already waiting when it began.
 */
/**
 * A delivery is stale when it has sat past the catch-up window since it was
 * meant to go. The one overdue catch-up row materializeDeliveriesForCandidate
 * writes keeps its real (old) scheduledFor, so it is judged from when it was
 * written instead: created just now, it is the reminder the outage swallowed,
 * not a stale one, and cancelling it as stale sent nothing at all.
 */
export function deliveryIsStale(delivery: { scheduledFor: Date; createdAt: Date }, now: Date): boolean {
  const staleBoundary = new Date(now.getTime() - notificationCatchUpWindowMs);
  return delivery.scheduledFor < staleBoundary && delivery.createdAt < staleBoundary;
}

export function materializeDeliveriesForCandidate(
  candidate: MaterializationCandidate,
  now: Date,
  catchUpBoundary: Date,
): MaterializedDelivery[] {
  return materializeDeliveriesForCandidates([candidate], now, catchUpBoundary);
}

/**
 * The deliveries for every candidate row of one item and member (one row per
 * reminder rule). The catch-up collapse is per item, member and channel, not
 * per rule: two rules that both fell in an outage are one missed mail, not two
 * (RANGE-F14). Candidates of different items or members are kept apart.
 */
export function materializeDeliveriesForCandidates(
  candidates: readonly MaterializationCandidate[],
  now: Date,
  catchUpBoundary: Date,
): MaterializedDelivery[] {
  const groups = new Map<string, MaterializationCandidate[]>();
  for (const candidate of candidates) {
    const key = `${candidate.eventId}:${candidate.userId}`;
    const group = groups.get(key);
    if (group) group.push(candidate); else groups.set(key, [candidate]);
  }
  return [...groups.values()].flatMap((group) => {
    // Every offset this member's reminder actually fires at, already due
    // (not scheduled for the future) and not snoozed away. Resolved once per
    // candidate: the instant costs a date-formatter call.
    const due = group.flatMap((candidate) => candidateReminderOffsets(candidate)
      .map((offset) => ({ candidate, offset, scheduledFor: householdReminderTime(candidate.dueDate, offset.daysBefore, candidate.timezone) }))
      .filter(({ scheduledFor }) => scheduledFor <= now)
      .filter(({ scheduledFor }) => !reminderIsSnoozed(scheduledFor, candidate.snoozedUntil, candidate.timezone)));
    return (["email", "web_push"] as const).flatMap((channel) => {
      const eligible = due.filter(({ candidate, offset }) => enabledDeliveryChannels({ ...candidate, ...offset }).includes(channel));
      const onTime = eligible.filter(({ scheduledFor }) => scheduledFor >= catchUpBoundary);
      const overdue = eligible.filter(({ candidate, scheduledFor }) => scheduledFor < catchUpBoundary && scheduledFor >= candidate.createdAt);
      const chosen = [...onTime];
      if (overdue.length > 0) {
        chosen.push(overdue.reduce((latest, missed) => (missed.scheduledFor > latest.scheduledFor ? missed : latest)));
      }
      const seen = new Set<number>();
      return chosen.filter(({ scheduledFor }) => !seen.has(scheduledFor.getTime()) && seen.add(scheduledFor.getTime()))
        .map(({ candidate, scheduledFor }) => ({
          householdId: candidate.householdId,
          eventId: candidate.eventId,
          userId: candidate.userId,
          channel,
          scheduledFor,
        }));
    });
  });
}

async function materializeDueDeliveries(db: NotificationDatabase, now: Date): Promise<void> {
  // #383 finding 1: without a date predicate this join is instance-wide and
  // time-unbounded, so every open due_event × reminder_rule × membership row
  // pays a per-row householdReminderTime() call (a fresh Intl.DateTimeFormat
  // construction, ~150µs) below even though almost all of them are nowhere
  // near firing. Push a generous calendar-date window into SQL first — the
  // exact instant is still resolved and checked precisely afterwards, this
  // predicate only bounds *which rows* pay that cost. The slop on both sides
  // covers the full catch-up window plus the +/-1 day a household timezone
  // can shift the UTC reminder instant off the naive calendar date.
  const windowFloor = new Date(now.getTime() - notificationCatchUpWindowMs - 24 * 60 * 60_000);
  const windowCeiling = new Date(now.getTime() + 24 * 60 * 60_000);
  const windowFloorDate = windowFloor.toISOString().slice(0, 10);
  const windowCeilingDate = windowCeiling.toISOString().slice(0, 10);

  const candidates = await db
    .select({
      eventId: dueEvents.id,
      householdId: dueEvents.householdId,
      createdAt: dueEvents.createdAt,
      dueDate: dueEvents.dueDate,
      timezone: households.timezone,
      userId: memberships.userId,
      daysBefore: reminderRules.daysBefore,
      emailEnabled: reminderRules.emailEnabled,
      pushEnabled: reminderRules.pushEnabled,
      userEmailEnabled: sql<boolean>`coalesce(${userPreferences.emailNotifications}, true)`,
      userPushEnabled: sql<boolean>`coalesce(${userPreferences.pushNotifications}, true)`,
      firstWarningDays: userPreferences.firstWarningDays,
      finalWarningDays: userPreferences.finalWarningDays,
      snoozedUntil: items.snoozedUntil,
    })
    .from(dueEvents)
    .innerJoin(items, eq(items.id, dueEvents.itemId))
    .innerJoin(households, eq(households.id, dueEvents.householdId))
    // #479: a left join, so an item that carries no reminder rule of its own
    // still yields one candidate row per member — with a null offset, which
    // `candidateReminderOffsets` answers from that member's stored pair.
    // Under the old inner join such an item produced no reminder at all.
    .leftJoin(reminderRules, eq(reminderRules.itemId, dueEvents.itemId))
    .innerJoin(memberships, eq(memberships.householdId, dueEvents.householdId))
    .innerJoin(users, eq(users.id, memberships.userId))
    .leftJoin(userPreferences, eq(userPreferences.userId, memberships.userId))
    .where(and(
      isNull(dueEvents.completedAt),
      eq(items.status, "active"),
      isNull(users.disabledAt),
      isNull(households.deletionRequestedAt),
      // The same bounded-window predicate as before, now branching on which
      // offsets the row will actually use. An item with rules is still judged
      // rule by rule (a rule out of the window drops its own row and cannot
      // fall through to the pair, because the left join only nulls the offset
      // when the item has no rule at all); an item without them is judged
      // against the recipient's own two offsets, defaults included.
      sql`case when ${reminderRules.daysBefore} is not null
            then (${dueEvents.dueDate}::date - ${reminderRules.daysBefore}) between ${windowFloorDate}::date and ${windowCeilingDate}::date
            else (${dueEvents.dueDate}::date - coalesce(${userPreferences.firstWarningDays}, ${DEFAULT_FIRST_WARNING_DAYS})) between ${windowFloorDate}::date and ${windowCeilingDate}::date
              or (${dueEvents.dueDate}::date - coalesce(${userPreferences.finalWarningDays}, ${DEFAULT_FINAL_WARNING_DAYS})) between ${windowFloorDate}::date and ${windowCeilingDate}::date
          end`,
    ));

  const catchUpBoundary = new Date(now.getTime() - notificationCatchUpWindowMs);
  const deliveries = materializeDeliveriesForCandidates(candidates, now, catchUpBoundary);

  if (deliveries.length) {
    await db.insert(notificationDeliveries).values(deliveries).onConflictDoNothing();
  }
}

interface ClaimedDelivery {
  id: string;
  leaseToken: string;
}

async function claimDeliveries(
  db: NotificationDatabase,
  now: Date,
  nextLeaseToken: () => string,
  leaseDurationMs: number,
  limit = 25,
): Promise<ClaimedDelivery[]> {
  const nowIso = now.toISOString();
  const leaseExpiredBeforeIso = new Date(now.getTime() - leaseDurationMs).toISOString();
  return db.transaction(async (transaction) => {
    const rows = await transaction.execute(sql<{ id: string }>`
      select id
      from notification_deliveries
      where (
          (status = 'pending' and scheduled_for <= ${nowIso})
          or (status = 'retry' and scheduled_for <= ${nowIso} and (locked_at is null or locked_at <= ${nowIso}))
          or (status = 'processing' and locked_at < ${leaseExpiredBeforeIso})
        )
      -- Claims go in order of when a row became eligible: its scheduled_for,
      -- or the retry instant (or expired claim) written into locked_at -- the
      -- job-queue run_at order. A row just deferred or retried queues behind
      -- rows already waiting at that instant, so #1629's deferred email rows
      -- (and rows waiting on a locked key) rotate behind push rows and newer
      -- reminders instead of re-claiming the same 25 every cycle (#1784 A-R5).
      order by coalesce(locked_at, scheduled_for), id
      for update skip locked
      limit ${limit}
    `) as unknown as Array<{ id: string }>;
    const claimed: ClaimedDelivery[] = [];
    for (const row of rows) {
      const leaseToken = nextLeaseToken();
      const [updated] = await transaction.update(notificationDeliveries).set({
        status: "processing",
        lockedAt: now,
        leaseToken,
        attempts: sql`${notificationDeliveries.attempts} + 1`,
        updatedAt: now,
      }).where(eq(notificationDeliveries.id, row.id)).returning({
        id: notificationDeliveries.id,
        leaseToken: notificationDeliveries.leaseToken,
      });
      if (updated?.leaseToken) claimed.push({ id: updated.id, leaseToken: updated.leaseToken });
    }
    return claimed;
  });
}

/**
 * The connect-time address check for push (#1929 part 2, OWASP SSRF second
 * layer): the socket's own lookup, so the addresses checked are the addresses
 * connected to, with no rebinding window. Node's options (`all`, `hints`,
 * `family`) pass through unchanged. One blocked address refuses the whole
 * connection; Orbit never connects to the "good" subset.
 */
const blockedAddressFilteringLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, options, (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => {
    if (error) {
      callback(error, undefined as never);
      return;
    }
    const addresses = Array.isArray(address) ? address : [{ address, family: family ?? 0 }];
    if (addresses.some((entry) => isBlockedPushAddress(entry.address))) {
      callback(new BlockedPushEndpointError(), undefined as never);
      return;
    }
    if (Array.isArray(address)) callback(null, address);
    else callback(null, address, family);
  });
};

/** Exported for the fast suite (#1151 SR2-R4): the one place real `nodemailer`
 *  and `web-push` calls are built, and therefore the one place their
 *  outbound timeout can be pinned without a live provider. */
export function createDefaultNotificationProviders(config: NotificationWorkerConfig): NotificationProviders {
  /* One agent per providers object, default keepAlive (off), so every
     connection goes through the lookup again. No servername,
     rejectUnauthorized or checkServerIdentity: TLS still verifies against
     the endpoint's hostname. */
  const pushAgent = new HttpsAgent({ lookup: blockedAddressFilteringLookup });
  let transporter: ReturnType<typeof nodemailer.createTransport> | undefined;
  if (config.vapidSubject && config.vapidPublicKey && config.vapidPrivateKey) {
    webPush.setVapidDetails(config.vapidSubject, config.vapidPublicKey, config.vapidPrivateKey);
  }
  return {
    async sendEmail(notification) {
      if (!transporter) {
        // Bounded to the same 5s connect/greeting/socket timeouts as the
        // verification path (#383 finding 1): this send runs inside the
        // household lifecycle advisory lock (dispatchUnderHouseholdLifecycleLock),
        // so an unbounded transporter lets a blackholed SMTP provider hold
        // that lock — and therefore every ordinary workspace write for the
        // household — for nodemailer's default minutes instead of seconds.
        transporter = createSmtpTransport(config);
      }
      await transporter.sendMail({
        from: notification.from,
        to: notification.to,
        subject: notification.subject,
        text: notification.text,
        /* Only when there is one: nodemailer sends a multipart/alternative
           body for the pair and a plain text/plain body without it, so an
           undefined html must not become an empty HTML part. */
        ...(notification.html ? { html: notification.html } : {}),
      });
    },
    async sendPush(notification) {
      // Bounded to the same NOTIFICATION_PROVIDER_TIMEOUT_MS the email
      // transport uses, for the identical reason (#1151 SR2-R4, A4-R3): this
      // send runs inside the household lifecycle advisory lock, one
      // subscription at a time, so an endpoint that never answers used to
      // hold that lock -- and every ordinary workspace write for the
      // household -- open indefinitely rather than for a bounded few
      // seconds per device. `web-push` turns its own timeout into a plain
      // `Error` with no `.code` or `.statusCode`, which `categorizeProviderError`
      // already answers as the generic `unknown` category -- a real failure,
      // counted against this delivery's retry schedule, not a hang nothing
      // ever resolves.
      await webPush.sendNotification(notification.target, JSON.stringify(notification.payload), {
        timeout: NOTIFICATION_PROVIDER_TIMEOUT_MS,
        agent: pushAgent,
      });
    },
  };
}

async function dispatchUnderHouseholdLifecycleLock(
  db: NotificationDatabase,
  delivery: { id: string; householdId: string; channel: "email" | "web_push" },
  leaseToken: string,
  currentTime: () => Date,
  leaseDurationMs: number,
  dispatch: (transaction: NotificationTransaction) => Promise<void>,
  beforeProviderDispatch?: NotificationWorkerDependencies["beforeProviderDispatch"],
): Promise<boolean> {
  await beforeProviderDispatch?.(delivery);
  const dispatchNow = new Date(currentTime().getTime());
  return db.transaction(async (transaction) => {
    await transaction.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${householdOwnerLockKey(delivery.householdId)}, 0))`,
    );
    const [current] = await transaction.select({
      id: notificationDeliveries.id,
      deletionRequestedAt: households.deletionRequestedAt,
    })
      .from(notificationDeliveries)
      .innerJoin(households, eq(households.id, notificationDeliveries.householdId))
      .where(and(
        eq(notificationDeliveries.id, delivery.id),
        eq(notificationDeliveries.householdId, delivery.householdId),
        eq(notificationDeliveries.status, "processing"),
        eq(notificationDeliveries.leaseToken, leaseToken),
        gte(notificationDeliveries.lockedAt, new Date(dispatchNow.getTime() - leaseDurationMs)),
      ))
      .for("update")
      .limit(1);
    if (!current) return false;
    if (current.deletionRequestedAt) {
      await transaction.update(notificationDeliveries).set({
        status: "cancelled",
        lockedAt: null,
        leaseToken: null,
        lastError: "household_pending_deletion",
        updatedAt: dispatchNow,
      }).where(and(
        eq(notificationDeliveries.id, delivery.id),
        eq(notificationDeliveries.status, "processing"),
        eq(notificationDeliveries.leaseToken, leaseToken),
      ));
      return false;
    }

    await transaction.update(notificationDeliveries).set({
      lockedAt: dispatchNow,
      updatedAt: dispatchNow,
    }).where(and(
      eq(notificationDeliveries.id, delivery.id),
      eq(notificationDeliveries.status, "processing"),
      eq(notificationDeliveries.leaseToken, leaseToken),
    ));
    await dispatch(transaction);
    const [sent] = await transaction.update(notificationDeliveries).set({
      status: "sent",
      sentAt: dispatchNow,
      lockedAt: null,
      leaseToken: null,
      lastError: null,
      updatedAt: dispatchNow,
    }).where(and(
      eq(notificationDeliveries.id, delivery.id),
      eq(notificationDeliveries.status, "processing"),
      eq(notificationDeliveries.leaseToken, leaseToken),
    )).returning({ id: notificationDeliveries.id });
    return Boolean(sent);
  });
}

async function cancelDelivery(
  db: NotificationDatabase,
  id: string,
  leaseToken: string,
  now: Date,
  lastError: NotificationFailureCategory | null,
): Promise<void> {
  await db.update(notificationDeliveries).set({
    status: "cancelled",
    lockedAt: null,
    leaseToken: null,
    lastError,
    updatedAt: now,
  }).where(and(
    eq(notificationDeliveries.id, id),
    eq(notificationDeliveries.status, "processing"),
    eq(notificationDeliveries.leaseToken, leaseToken),
  ));
}

/**
 * What one reminder says. A renewal and a service are things that fall due; an
 * expiry (#1005) is a thing running out, so it is worded as an ending and
 * never as something owed. Lead times and rules are the same for all three.
 */
export function reminderWords(
  title: string,
  dueDate: string,
  kind: "renewal" | "service" | "expiry",
): { subject: string; body: string; text: string } {
  const body = (kind === "expiry"
    ? `${title} ends on ${dueDate}.`
    : `${title} is due on ${dueDate}.`).slice(0, 320);
  const subject = (kind === "expiry"
    ? `${title} is running out`
    : `${title} is coming up`).slice(0, 180);
  return { subject, body, text: `Reminder: ${body}\nOpen Orbit to review it.`.slice(0, 500) };
}

/**
 * A reminder as the ratified card (#1648 mails 4 and 5): the subject is the
 * headline, the button opens the instance, and the dates read "20 Nov 2026".
 * A due date that is not a date, or an `APP_URL` that is not a link, leaves
 * that part out rather than inventing it.
 */
export function reminderHtml(
  title: string,
  dueDate: string,
  kind: "renewal" | "service" | "expiry",
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const { subject, text } = reminderWords(title, dueDate, kind);
  const due = new Date(`${dueDate}T00:00:00Z`);
  const shownDue = Number.isNaN(due.getTime()) ? dueDate : formatInvitationDate(due);
  const sentence = kind === "expiry" ? `It ends on ${shownDue}.` : `It’s due on ${shownDue}.`;
  const host = appHost(environment);
  let href: string | null = null;
  try {
    const url = new URL(environment.APP_URL ?? "");
    if (["http:", "https:"].includes(url.protocol) && url.hostname) href = `${url.origin}/`;
  } catch {
    href = null;
  }
  return renderMail({
    subject,
    preheader: sentence,
    headline: subject,
    body: [sentence],
    ...(href ? { button: { label: "open Orbit", href } } : {}),
    facts: [
      { label: "due", value: shownDue },
      { label: "kind", value: kind },
    ],
    footer: ["You set this reminder in Orbit; change it there.", householdLine(host)],
    text,
  }).html;
}

async function deliverClaimed(
  db: NotificationDatabase,
  claimed: ClaimedDelivery[],
  config: NotificationWorkerConfig,
  now: Date,
  currentTime: () => Date,
  providers: NotificationProviders,
  leaseDurationMs: number,
  retryDelay: (attempts: number) => number,
  beforeProviderDispatch?: NotificationWorkerDependencies["beforeProviderDispatch"],
  recordSends = false,
): Promise<void> {
  if (!claimed.length) return;
  const leaseTokens = new Map(claimed.map((delivery) => [delivery.id, delivery.leaseToken]));
  const deliveries = await db
    .select({
      id: notificationDeliveries.id,
      leaseToken: notificationDeliveries.leaseToken,
      channel: notificationDeliveries.channel,
      scheduledFor: notificationDeliveries.scheduledFor,
      createdAt: notificationDeliveries.createdAt,
      attempts: notificationDeliveries.attempts,
      userId: notificationDeliveries.userId,
      householdId: notificationDeliveries.householdId,
      emailEnc: users.emailEnc,
      titleEnc: items.titleEnc,
      dueDate: dueEvents.dueDate,
      kind: dueEvents.kind,
      itemId: items.id,
      itemStatus: items.status,
      snoozedUntil: items.snoozedUntil,
      timezone: households.timezone,
      householdDeletionRequestedAt: households.deletionRequestedAt,
      completedAt: dueEvents.completedAt,
      userDisabledAt: users.disabledAt,
      // #383 finding 4: a delivery already queued (pending/retry/reclaimed
      // after a lease expiry) is not cancelled when the recipient is
      // removed from the household, so this is re-checked at send time
      // instead of trusting the membership that was true when the row was
      // materialized.
      isMember: sql<boolean>`${memberships.userId} is not null`,
      userEmailEnabled: sql<boolean>`coalesce(${userPreferences.emailNotifications}, true)`,
      userPushEnabled: sql<boolean>`coalesce(${userPreferences.pushNotifications}, true)`,
      // #479: re-read at send time for the same reason the membership is —
      // a queued delivery must still match a warning the recipient currently
      // asks for, so retiming the pair retires the reminders it no longer
      // justifies instead of sending them on the old schedule.
      firstWarningDays: userPreferences.firstWarningDays,
      finalWarningDays: userPreferences.finalWarningDays,
    })
    .from(notificationDeliveries)
    .innerJoin(users, eq(users.id, notificationDeliveries.userId))
    .innerJoin(dueEvents, eq(dueEvents.id, notificationDeliveries.eventId))
    .innerJoin(items, eq(items.id, dueEvents.itemId))
    .innerJoin(households, eq(households.id, notificationDeliveries.householdId))
    .leftJoin(userPreferences, eq(userPreferences.userId, notificationDeliveries.userId))
    .leftJoin(memberships, and(
      eq(memberships.householdId, notificationDeliveries.householdId),
      eq(memberships.userId, notificationDeliveries.userId),
    ))
    .where(and(
      inArray(notificationDeliveries.id, claimed.map((delivery) => delivery.id)),
      eq(notificationDeliveries.status, "processing"),
    ));

  const rules = await db.select({
    itemId: reminderRules.itemId,
    daysBefore: reminderRules.daysBefore,
    emailEnabled: reminderRules.emailEnabled,
    pushEnabled: reminderRules.pushEnabled,
  }).from(reminderRules).where(inArray(reminderRules.itemId, [...new Set(deliveries.map((delivery) => delivery.itemId))]));
  const rulesByItem = new Map<string, typeof rules>();
  for (const rule of rules) rulesByItem.set(rule.itemId, [...(rulesByItem.get(rule.itemId) ?? []), rule]);

  // Tier 2 (#963): one DEK unwrap per household in this batch, not one per
  // delivery. The worker already runs with key access, which is what the
  // tiering decision relied on.
  const titleReaders = await openMetadataReaders(deliveries.map((delivery) => delivery.householdId));
  // #969: addresses are instance-scope, not a household's — one unwrap for the
  // batch, and only when something in it actually goes by mail.
  const addressReader = deliveries.some((delivery) => delivery.channel === "email")
    ? await openInstanceMetadataReader()
    : null;
  for (const delivery of deliveries) {
    const leaseToken = leaseTokens.get(delivery.id);
    if (!leaseToken || delivery.leaseToken !== leaseToken) continue;
    try {
      const isStale = deliveryIsStale(delivery, now);
      const matchingRule = effectiveReminderOffsets(rulesByItem.get(delivery.itemId) ?? [], delivery).find((offset) => (
        householdReminderTime(delivery.dueDate, offset.daysBefore, delivery.timezone).getTime() === delivery.scheduledFor.getTime()
        && (delivery.channel === "email" ? offset.emailEnabled : offset.pushEnabled)
      ));
      const preferenceEnabled = delivery.channel === "email"
        ? delivery.userEmailEnabled
        : delivery.userPushEnabled;
      if (delivery.householdDeletionRequestedAt || delivery.userDisabledAt || delivery.completedAt || delivery.itemStatus !== "active" || isStale || reminderIsSnoozed(delivery.scheduledFor, delivery.snoozedUntil, delivery.timezone) || !matchingRule || !delivery.isMember) {
        await cancelDelivery(
          db,
          delivery.id,
          leaseToken,
          now,
          // #1151 A4-S5: every branch of the OR above used to report `null`
          // here except the first two, leaving an admin looking at
          // "cancelled" with nothing to say why. This names the stale case
          // the finding points at; the other untitled branches above
          // (disabled account, completed item, inactive item, snoozed,
          // no matching rule) are unchanged.
          delivery.householdDeletionRequestedAt
            ? "household_pending_deletion"
            : !delivery.isMember
              ? "membership_removed"
              : isStale
                ? "reminder_stale"
                : null,
        );
        continue;
      }
      if (!preferenceEnabled) {
        await cancelDelivery(db, delivery.id, leaseToken, now, "recipient_preferences_disabled");
        continue;
      }
      // Tier 2 (#963): the reminder worker holds key access, exactly as the
      // tiering decision assumed, so the item's name decrypts here. A name it
      // cannot read is not sent as an empty or invented one: the delivery is
      // deferred without spending an attempt, so it goes out once the key or
      // the value is repaired rather than mailing a nameless reminder.
      const decryptedTitle = titleReaders.get(delivery.householdId)!
        .text("items.title", delivery.itemId, { encrypted: delivery.titleEnc });
      if (!decryptedTitle.value) {
        await deferDelivery(db, delivery.id, leaseToken, delivery.attempts, "item_title_unreadable", now, retryDelay);
        continue;
      }
      const title = decryptedTitle.value.trim().slice(0, 160);
      const { subject, body, text } = reminderWords(title, delivery.dueDate, delivery.kind);
      if (delivery.channel === "email") {
        if (!config.smtpUrl) {
          /* #1629: no sending row (or one whose password the key cannot open
             right now) is a state an administrator ends on the Mail card,
             not a fault of this reminder: it waits, without spending an
             attempt, and goes out on the first cycle after sending is set.
             Staleness above still ends the wait. */
          await deferDelivery(db, delivery.id, leaseToken, delivery.attempts, "smtp_unconfigured", now, retryDelay);
          continue;
        }
        /* Tier 2 (#969): the address decrypts here, exactly as the item's name
           does above. An address this run cannot read leaves the reminder for
           a later one — the row goes back to `retry` without spending an
           attempt, so it is neither consumed nor cancelled, because a locked
           key and a damaged value are both repairable and neither is a reason
           to drop somebody's reminder. A reminder whose window passes while it
           waits is still cancelled as stale above. */
        const address = addressReader!
          .text("users.email", delivery.userId, { encrypted: delivery.emailEnc });
        if (!address.value) {
          await deferDelivery(db, delivery.id, leaseToken, delivery.attempts, "recipient_address_unreadable", now, retryDelay);
          continue;
        }
        const recipientAddress = address.value;
        if (!await dispatchUnderHouseholdLifecycleLock(
          db,
          {
            id: delivery.id,
            householdId: delivery.householdId,
            channel: delivery.channel,
          },
          leaseToken,
          currentTime,
          leaseDurationMs,
          async () => providers.sendEmail({
            from: config.smtpFrom,
            to: recipientAddress,
            subject,
            text,
            html: reminderHtml(title, delivery.dueDate, delivery.kind),
            tlsMode: config.smtpSecurity,
          }),
          beforeProviderDispatch,
        )) continue;
        if (recordSends) await noteSent("a reminder", now);
      } else {
        if (!config.vapidSubject || !config.vapidPublicKey || !config.vapidPrivateKey) {
          await failDelivery(db, delivery.id, leaseToken, delivery.attempts, config.maxAttempts, "push_unconfigured", now, retryDelay);
          continue;
        }
        const subscriptions = await db.select().from(pushSubscriptions).where(and(
          eq(pushSubscriptions.userId, delivery.userId),
          isNull(pushSubscriptions.revokedAt),
          or(isNull(pushSubscriptions.expiresAt), gte(pushSubscriptions.expiresAt, now)),
        ));
        if (!subscriptions.length) {
          await failDelivery(db, delivery.id, leaseToken, delivery.attempts, config.maxAttempts, "push_unsubscribed", now, retryDelay);
          continue;
        }
        // #383 finding 3: a send to one subscription cannot be undone once
        // it succeeds. Previously, any other subscription's transient
        // failure threw out of this closure, rolling back the whole
        // dispatch transaction and leaving the delivery in `retry` — so the
        // next attempt resent to every still-active subscription, including
        // the one that had already received it. The whole delivery is now
        // only retried (which necessarily means resending to everyone
        // still active) when nothing got through at all; once at least one
        // device has genuinely received the reminder, the delivery
        // completes and any subscription that failed transiently is simply
        // not retried for this reminder, rather than risking a duplicate
        // send to a device that already got it.
        let transientPushFailure: unknown = null;
        if (!await dispatchUnderHouseholdLifecycleLock(
          db,
          {
            id: delivery.id,
            householdId: delivery.householdId,
            channel: delivery.channel,
          },
          leaseToken,
          currentTime,
          leaseDurationMs,
          async (transaction) => {
            let delivered = false;
            for (const subscription of subscriptions) {
              if (!isAllowedPushEndpoint(subscription.endpoint)) {
                // #383 finding 2: never make the outbound request at all for
                // an endpoint that fails the boundary check; treat it like a
                // permanently dead subscription instead of attempting delivery.
                await transaction.update(pushSubscriptions).set({ revokedAt: now })
                  .where(and(eq(pushSubscriptions.id, subscription.id), isNull(pushSubscriptions.revokedAt)));
                continue;
              }
              try {
                await providers.sendPush({
                  target: {
                    endpoint: subscription.endpoint,
                    keys: { p256dh: subscription.p256dh, auth: subscription.auth },
                  },
                  payload: {
                    title: subject,
                    body,
                    url: "/",
                  },
                });
                delivered = true;
              } catch (error) {
                if (isRevokedPushFailure(error, subscription.id)) {
                  await transaction.update(pushSubscriptions).set({ revokedAt: now })
                    .where(and(eq(pushSubscriptions.id, subscription.id), isNull(pushSubscriptions.revokedAt)));
                  continue;
                }
                transientPushFailure = error;
              }
            }
            if (!delivered && transientPushFailure) throw transientPushFailure;
          },
          beforeProviderDispatch,
        )) continue;
        if (transientPushFailure) {
          // The delivery already committed as "sent" above (at least one
          // subscription received it); this only records, for admin
          // diagnostics, that another subscription did not — never the
          // provider error itself (`failDelivery`'s bounded-vocabulary rule).
          await db.update(notificationDeliveries)
            .set({ lastError: categorizeProviderError("web_push", transientPushFailure) })
            .where(eq(notificationDeliveries.id, delivery.id));
        }
      }
    } catch (error) {
      const status = await failDelivery(
        db,
        delivery.id,
        leaseToken,
        delivery.attempts,
        config.maxAttempts,
        categorizeProviderError(delivery.channel, error),
        now,
        retryDelay,
      );
      /* #1151 A4-Q4: this used to re-derive its own threshold
         (`delivery.attempts + 1 >= config.maxAttempts`) instead of reading
         `failDelivery`'s own answer -- `delivery.attempts` is already the
         post-claim count (`claimDeliveries` increments it when it claims the
         row), so the extra `+ 1` double-counted and declared "exhausted" one
         attempt before `deliveryFailureState` actually set the row to
         `failed`. Reading the real status also means a `cancelled` outcome
         (a category that never retries at all, whatever `attempts` says) is
         "exhausted" too, rather than mislabelled "retrying". */
      const exhausted = status !== "retry";
      log.warn({
        event: delivery.channel === "email" ? "delivery.smtp" : "delivery.push",
        state: exhausted ? "exhausted" : "retrying",
        reason: operationalNotificationReason(categorizeProviderError(delivery.channel, error)),
        action: exhausted ? "inspect_admin_diagnostics" : "retry",
        impact: "notification_delivery_delayed",
      });
    }
  }
}

/** Persists only a bounded failure code, never an untrusted provider message. */
/** Exported for the fast suite (#1151 A4-Q4): the one place a failed
 *  attempt's real outcome is decided, so a caller logging "exhausted" can
 *  read it back instead of re-deriving its own copy of the threshold. */
export async function failDelivery(
  db: NotificationDatabase,
  id: string,
  leaseToken: string,
  attempts: number,
  maxAttempts: number,
  category: NotificationFailureCategory,
  now: Date,
  retryDelay: (attempts: number) => number,
): Promise<"cancelled" | "failed" | "retry"> {
  const status = deliveryFailureState(category, attempts, maxAttempts);
  const retryAt = status === "retry" ? new Date(now.getTime() + retryDelay(attempts)) : null;
  await db.update(notificationDeliveries).set({
    status,
    lockedAt: retryAt,
    leaseToken: null,
    lastError: category,
    updatedAt: now,
  }).where(and(
    eq(notificationDeliveries.id, id),
    eq(notificationDeliveries.status, "processing"),
    eq(notificationDeliveries.leaseToken, leaseToken),
  ));
  return status;
}

/**
 * Puts a delivery back to `retry` over a reversible condition (an unreadable
 * key or value) and hands back the attempt the claim took, so waiting for a
 * repair never exhausts the attempt bound. Staleness still ends the wait.
 */
async function deferDelivery(
  db: NotificationDatabase,
  id: string,
  leaseToken: string,
  attempts: number,
  category: NotificationFailureCategory,
  now: Date,
  retryDelay: (attempts: number) => number,
): Promise<void> {
  await db.update(notificationDeliveries).set({
    status: "retry",
    lockedAt: new Date(now.getTime() + retryDelay(attempts)),
    leaseToken: null,
    attempts: Math.max(0, attempts - 1),
    lastError: category,
    updatedAt: now,
  }).where(and(
    eq(notificationDeliveries.id, id),
    eq(notificationDeliveries.status, "processing"),
    eq(notificationDeliveries.leaseToken, leaseToken),
  ));
}

/**
 * How long an ended one-off lingers before it leaves the sky (#1005). Nothing
 * is owed once a warranty runs out, so it is never chased -- it simply stays
 * visible for a fortnight and then becomes an ended thing.
 */
export const EXPIRY_LINGER_DAYS = 14;

/**
 * The first date still inside the linger. Anything that ended before this has
 * had its fortnight and is swept.
 *
 * Calendar days in UTC rather than each household's own zone: the boundary is
 * already a fortnight old by the time it bites, so an hours-wide difference
 * cannot change which side of it a date falls on, and one boundary for the
 * instance keeps the sweep a single statement.
 */
export function expirySweepBoundary(now: Date): string {
  return new Date(now.getTime() - EXPIRY_LINGER_DAYS * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Whether today's sweep has already run. The flip is a stored status, not a
 * read-time derivation, so it has to happen once a day whatever the poll
 * interval is -- otherwise every tick would rewrite the same rows.
 */
export function expirySweepIsDue(today: string, lastSweptOn: string | undefined): boolean {
  return today !== lastSweptOn;
}

/**
 * The daily sweep (#1005): every active item whose open due event is an expiry
 * that ended more than `EXPIRY_LINGER_DAYS` ago becomes `expired`. The event is
 * completed with no successor, the item's reminder rules go with it, and an
 * activity row records the flip the way a retire does.
 *
 * Returns how many items it ended.
 */
export async function sweepEndedExpiries(db: NotificationDatabase, now: Date): Promise<number> {
  const boundary = expirySweepBoundary(now);
  const ended = await db.select({
    eventId: dueEvents.id,
    itemId: items.id,
    householdId: items.householdId,
    dueDate: dueEvents.dueDate,
  })
    .from(dueEvents)
    .innerJoin(items, eq(items.id, dueEvents.itemId))
    .where(and(
      eq(dueEvents.kind, "expiry"),
      isNull(dueEvents.completedAt),
      eq(items.status, "active"),
      lt(dueEvents.dueDate, boundary),
    ));
  let swept = 0;
  for (const row of ended) {
    const activityId = randomUUID();
    await db.transaction(async (transaction) => {
      // Compare-and-set against everything that justified expiring this item
      // (#1151 A4-S2): the earlier guard only re-checked `items.status`, so
      // an item RESCHEDULED between the select above and this write -- which
      // updates the same `due_events` row's `due_date` in place
      // (`workspace-repository.ts`) -- still looked active and still got
      // flipped to expired, taking its brand-new reminder rules with it.
      // `for("update")` locks both joined rows, so a reschedule racing this
      // transaction waits for it rather than landing invisibly in between.
      //
      // Driven from `items`, not `due_events` (#1151 R3): `item.reschedule`
      // locks `items` first and `due_events` second, so this recheck filters
      // on `items.id` -- already in hand as `row.itemId` -- and joins into
      // `due_events`, rather than the other way round, so a reschedule
      // racing this transaction cannot take the two locks in the opposite
      // order and deadlock against it.
      const [current] = await transaction.select({
        itemStatus: items.status,
        dueDate: dueEvents.dueDate,
        completedAt: dueEvents.completedAt,
      })
        .from(items)
        .innerJoin(dueEvents, eq(dueEvents.itemId, items.id))
        .where(and(eq(items.id, row.itemId), eq(dueEvents.id, row.eventId)))
        .for("update")
        .limit(1);
      if (!current || current.itemStatus !== "active" || current.completedAt || current.dueDate !== row.dueDate) return;

      await transaction.update(items).set({
        status: "expired",
        version: sql`${items.version} + 1`,
        updatedAt: now,
      }).where(eq(items.id, row.itemId));
      await transaction.update(dueEvents).set({ completedAt: now })
        .where(eq(dueEvents.id, row.eventId));
      await transaction.delete(reminderRules).where(eq(reminderRules.itemId, row.itemId));
      await transaction.insert(auditLog).values({
        id: activityId,
        householdId: row.householdId,
        /* Nobody did this: the instance did, once the date was a fortnight old. */
        actorUserId: null,
        entityType: "item",
        entityId: row.itemId,
        action: "expired",
        changes: {
          activity: {
            id: activityId,
            itemId: row.itemId,
            kind: "expired",
            occurredAt: now.toISOString(),
            effectiveDate: row.dueDate,
          },
        },
        createdAt: now,
      }).onConflictDoNothing();
      swept += 1;
    });
  }
  return swept;
}

/** "last sent" on the Mail card (#1629): best effort, never a reason a send fails. */
async function noteSent(what: string, at: Date): Promise<void> {
  try {
    const { noteMailSent } = await import("@/server/mail-in/sending-settings");
    await noteMailSent(what, at);
  } catch { /* the reminder went; only the card's "last sent" is behind */ }
}

/**
 * One cycle. With no `config`, outgoing mail is read from the sending row
 * each cycle (#1629), so sending set on the Mail card applies on the next one.
 */
export async function runNotificationCycle(
  config?: NotificationWorkerConfig,
  dependencies: NotificationWorkerDependencies = {},
): Promise<void> {
  config ??= await loadWorkerConfig();
  const db = dependencies.db ?? getDb();
  const currentTime = dependencies.now ?? (() => new Date());
  const now = new Date(currentTime().getTime());
  const leaseDurationMs = dependencies.leaseDurationMs ?? notificationLeaseDurationMs;
  const retryDelay = dependencies.retryDelayMs ?? notificationRetryDelayMs;
  const nextLeaseToken = dependencies.nextLeaseToken ?? randomUUID;
  const providers = dependencies.providers ?? createDefaultNotificationProviders(config);
  /* Once a day, not every tick (#1005): the worker has no other daily job, so
     the last swept date sits beside its other process-local state. */
  const today = now.toISOString().slice(0, 10);
  if (expirySweepIsDue(today, workerState.__orbitExpirySweptOn)) {
    workerState.__orbitExpirySweptOn = today;
    await sweepEndedExpiries(db, now);
  }
  await materializeDueDeliveries(db, now);
  const claimed = await claimDeliveries(db, now, nextLeaseToken, leaseDurationMs, dependencies.claimLimit ?? 25);
  await deliverClaimed(
    db,
    claimed,
    config,
    now,
    currentTime,
    providers,
    leaseDurationMs,
    retryDelay,
    dependencies.beforeProviderDispatch,
    /* Only the real wire counts as "last sent"; a supplied provider is a test's. */
    dependencies.providers === undefined,
  );
  /* #1398: a mail approval Orbit could not add is told once, by mail and push. */
  await deliverApprovalNotices(db, config, now, providers, retryDelay);
}

const workerState = globalThis as typeof globalThis & {
  /** The UTC day the expiry sweep last ran (#1005). */
  __orbitExpirySweptOn?: string;
  __orbitWorkerStarted?: boolean;
  __orbitWorkerRunning?: boolean;
  __orbitWorkerLastSuccessAt?: string;
  __orbitWorkerLastErrorAt?: string;
  __orbitWorkerLastErrorCategory?: NotificationFailureCategory;
};

/** Returns only bounded, process-local notification worker diagnostics. */
export function getNotificationWorkerHealth(): NotificationWorkerHealth {
  return {
    started: workerState.__orbitWorkerStarted ?? false,
    running: workerState.__orbitWorkerRunning ?? false,
    lastSuccessAt: workerState.__orbitWorkerLastSuccessAt ?? null,
    lastErrorAt: workerState.__orbitWorkerLastErrorAt ?? null,
    lastErrorCategory: workerState.__orbitWorkerLastErrorCategory ?? null,
  };
}

/** Starts one resilient scheduler per application process. PostgreSQL locking prevents duplicate sends. */
export function startNotificationWorker(config?: NotificationWorkerConfig): void {
  if (workerState.__orbitWorkerStarted) return;
  workerState.__orbitWorkerStarted = true;
  /* The interval is the environment's; outgoing mail is re-read from the
     sending row every cycle unless a test supplied a whole config (#1629). */
  let pollMilliseconds = 60_000;
  try { pollMilliseconds = (config ?? getNotificationWorkerSettings()).pollMilliseconds; } catch { /* the default interval */ }

  const poll = async () => {
    workerState.__orbitWorkerRunning = true;
    try {
      await runNotificationCycle(config);
      workerState.__orbitWorkerLastSuccessAt = new Date().toISOString();
      /* #1151 A4-F2: the category was already cleared here on a success, but
         the timestamp it belongs to was not -- so the admin Operations panel
         kept showing the moment of the FIRST failure, forever, with no code
         beside it, however many clean cycles ran since. The two travel
         together; both clear together. */
      workerState.__orbitWorkerLastErrorAt = undefined;
      workerState.__orbitWorkerLastErrorCategory = undefined;
      log.info({ event: "notification.worker", state: "ready", action: "none" });
    } catch {
      workerState.__orbitWorkerLastErrorAt = new Date().toISOString();
      workerState.__orbitWorkerLastErrorCategory = "unknown";
      log.error({
        event: "notification.worker",
        state: "retrying",
        reason: "worker_cycle_failed",
        action: "inspect_admin_diagnostics",
        impact: "worker_degraded",
      });
    } finally {
      workerState.__orbitWorkerRunning = false;
      setTimeout(poll, pollMilliseconds).unref();
    }
  };
  void poll();
}
