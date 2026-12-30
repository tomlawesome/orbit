import { bigint, boolean, check, customType, date, foreignKey, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/** Raw encrypted bytes; postgres.js already maps `bytea` to/from `Buffer`. */
const bytea = customType<{ data: Buffer }>({
  dataType() {
    return "bytea";
  },
});

export const membershipRole = pgEnum("membership_role", ["owner", "member"]);
export const itemStatus = pgEnum("item_status", ["active", "expired", "cancelled", "archived"]);
/** #1005: `expiry` is the one-off -- an end date that never comes round. */
export const eventKind = pgEnum("event_kind", ["renewal", "service", "expiry"]);
export const deliveryChannel = pgEnum("delivery_channel", ["email", "web_push"]);
export const deliveryStatus = pgEnum("delivery_status", ["pending", "processing", "sent", "retry", "failed", "cancelled"]);
export const documentLifecycle = pgEnum("document_lifecycle", [
  "receiving",
  "validating",
  "quarantined",
  "scanning",
  "encrypting",
  "available",
  "pending_deletion",
  "deleted",
  "rejected",
]);
export const documentScanStatus = pgEnum("document_scan_status", ["pending", "clean", "infected", "error", "skipped"]);
export const documentJobKind = pgEnum("document_job_kind", ["scan", "encrypt", "purge", "reconcile", "rewrap", "preview"]);
export const documentJobStatus = pgEnum("document_job_status", [
  "pending",
  "processing",
  "retry",
  "completed",
  "failed",
  "cancelled",
]);
/** Which Tier 1 metadata key a row holds (ADR-0024 decision 1). */
export const metadataKeyScope = pgEnum("metadata_key_scope", ["household", "instance"]);
export const imapIngestionStatus = pgEnum("imap_ingestion_status", [
  "processing",
  "pending_review",
  "approving",
  "recoverable",
  "completed",
  "discarded",
  "expired",
  "quarantined",
  "failed",
  /* ADR-0017 slice 4 (orbit#745): matched no verified sender, so nothing was
     downloaded, staged or notified — the message was answered once, where the
     reply conditions allowed it, and deleted from the provider mailbox. */
  "unattributed",
  /* ADR-0017 slice 5 (orbit#746): the member it belongs to has collection
     paused, so the receipt records that it arrived and nothing else —
     content-free, nothing downloaded, nothing staged, nobody notified. Resume
     turns it back into `processing` and the ordinary retry pass fetches it. */
  "held",
]);
export const imapAttachmentStatus = pgEnum("imap_attachment_status", ["stored", "rejected", "assigned"]);
export const imapRecipientAliasStatus = pgEnum("imap_recipient_alias_status", ["active", "legacy_inactive"]);
export const imapNotificationKind = pgEnum("imap_notification_kind", ["receipt", "review_ready"]);
export const reviewedIntakeOperationStatus = pgEnum("reviewed_intake_operation_status", ["processing", "pending_attachment", "completed", "recoverable", "failed"]);
export const reviewedIntakeOperationSource = pgEnum("reviewed_intake_operation_source", ["direct_upload", "mailbox_draft"]);
export const reviewedIntakeAttachmentState = pgEnum("reviewed_intake_attachment_state", ["not_requested", "pending", "attached"]);
/* `oauth_refresh_token`: unused since #1780 (Outlook dropped); kept, no migration. */
export const mailInSecretKind = pgEnum("mail_in_secret_kind", ["imap_password", "alias_key", "oauth_refresh_token", "smtp_password"]);
export const mailSendingVia = pgEnum("mail_sending_via", ["mailbox", "account"]);
export const mailSendingSecurity = pgEnum("mail_sending_security", ["starttls", "implicit_tls"]);
export const mailSendingSource = pgEnum("mail_sending_source", ["ui", "imported"]);
/* `outlook`: unused since #1780; a stored row reads as `other`. Kept, no migration. */
export const mailInProviderProfile = pgEnum("mail_in_provider_profile", ["mailcow", "gmail", "outlook", "other"]);
export const mailInSenderSource = pgEnum("mail_in_sender_source", ["account", "sso", "manual"]);
/* `xoauth2`: unused since #1780; kept, no migration. */
export const mailInAuthMethod = pgEnum("mail_in_auth_method", ["password", "xoauth2"]);

const auditColumns = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  /**
   * Tier 2 metadata (ADR-0024, #969). `email_enc` holds the `mdv1.` envelope
   * and `email_index` the blind index.
   *
   * Under the INSTANCE key, not a household one: a user belongs to several
   * households, so no household owns their address.
   */
  emailEnc: text("email_enc"),
  emailIndex: text("email_index"),
  emailVerified: boolean("email_verified").notNull().default(false),
  displayName: text("display_name").notNull(),
  avatarUrl: text("avatar_url"),
  isInstanceAdmin: boolean("is_instance_admin").notNull().default(false),
  disabledAt: timestamp("disabled_at", { withTimezone: true }),
  ...auditColumns,
}, (table) => [
  // The blind index carries "one account per address" (#969). The address is
  // normalised (trimmed, lower-cased) before it is indexed, so sign-in and
  // provisioning treat email as the same identity regardless of case
  // (ADR-0023 §2).
  uniqueIndex("user_email_unique_index").on(table.emailIndex),
]);

export const userPreferences = pgTable("user_preferences", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  themeId: text("theme_id").notNull().default("afterdark"),
  textSize: text("text_size").notNull().default("comfortable"),
  emailNotifications: boolean("email_notifications").notNull().default(true),
  pushNotifications: boolean("push_notifications").notNull().default(true),
  // The reader's own reminder timing (#468, settings §13): how far ahead the
  // first warning is raised, and how close in the final one lands. Stored per
  // user because the settings screen presents them as the reader's own
  // choice; per-item overrides remain in reminder_rules.
  firstWarningDays: integer("first_warning_days").notNull().default(14),
  finalWarningDays: integer("final_warning_days").notNull().default(3),
  // The first-run tour's own record (#751, slice 1 of #477): null until the
  // reader skips or finishes the walk, set then, cleared by "Take the walk
  // again". No default — a never-seen row is null, not now().
  tourSeenAt: timestamp("tour_seen_at", { withTimezone: true }),
  // The newest release whose what's-new notes this reader has seen or
  // dismissed (#1618), as vX.Y.Z. Nullable with no default: null means a new
  // account, which records the running version on first read and is shown
  // nothing. Migration 0002 gives everyone who existed before v0.0.0.
  whatsNewSeenVersion: text("whats_new_seen_version"),
  // Planet names on the sky (#1461): a planet shows its name when due in this
  // many days or fewer; 365 is every name, 0 none. Default 30.
  labelDays: integer("label_days").notNull().default(30),
  // What sets a planet's distance from the sun (#1462): the due date, or the
  // user's warning date. Default the due date.
  skyDriver: text("sky_driver").notNull().default("due"),
  // What a planet's size shows (#1463): the cost, or the importance.
  planetSize: text("planet_size").notNull().default("cost"),
  // "not now" on the one-time importance pass (#1463): dismissed for good, on every device.
  importanceOfferDismissed: boolean("importance_offer_dismissed").notNull().default(false),
  // When this administrator dismissed the "No recovery bundle exported" line (#1508).
  // Nullable with no default: null is never dismissed. A dismissal older than the
  // last completed key rotation no longer counts.
  recoveryBundleWarningDismissedAt: timestamp("recovery_bundle_warning_dismissed_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("user_preference_warning_days_bounded", sql`${table.firstWarningDays} BETWEEN 1 AND 365 AND ${table.finalWarningDays} BETWEEN 0 AND 365`),
  check("user_preference_label_days_bounded", sql`${table.labelDays} BETWEEN 0 AND 365`),
  check("user_preference_sky_driver_known", sql`${table.skyDriver} IN ('due', 'warning')`),
  check("user_preference_planet_size_known", sql`${table.planetSize} IN ('cost', 'importance')`),
  // The final warning is the closer one, so it is always the smaller offset.
  check("user_preference_final_warning_last", sql`${table.finalWarningDays} < ${table.firstWarningDays}`),
]);

/**
 * The instance's one primary administrator (#263): a single-row table whose
 * check constraint forbids a second row and whose ON DELETE RESTRICT foreign
 * key makes the database itself refuse to delete the current primary user —
 * a missed application check cannot orphan the instance. Empty only before
 * the first administrator exists: a fresh database has no seeded row; the #259
 * bootstrap writes it.
 */
export const instanceAuthority = pgTable("instance_authority", {
  singleton: boolean("singleton").primaryKey().default(true),
  primaryUserId: uuid("primary_user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("instance_authority_singleton", sql`${table.singleton}`),
]);

/**
 * One maintenance episode (#585, ADR-0013 decision 1 as amended 2026-08-23).
 * A window covers all three tenses at once: `scheduled` before it starts,
 * `open` while the instance is closed, then `resolved`, or `cancelled` if it
 * never opened, or `absorbed` if it came due while another was already open
 * (decision 5). Rows are retained indefinitely and never deleted.
 *
 * Two partial indexes carry the invariants that matter. The unique one is
 * what actually permits at most one `open` window — application logic never
 * decides it. The scheduled one serves the effective-state probe the guard
 * pays on every request, exactly as the retired notice index did.
 */
export const maintenanceWindows = pgTable("maintenance_windows", {
  id: uuid("id").primaryKey().defaultRandom(),
  status: text("status").notNull(),
  scheduledStartAt: timestamp("scheduled_start_at", { withTimezone: true }),
  startedAt: timestamp("started_at", { withTimezone: true }),
  expectedEndAt: timestamp("expected_end_at", { withTimezone: true }),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  absorbedIntoId: uuid("absorbed_into_id"),
  ...auditColumns,
}, (table) => [
  foreignKey({
    name: "maintenance_window_absorbed_into_id_fk",
    columns: [table.absorbedIntoId],
    foreignColumns: [table.id],
  }),
  check("maintenance_window_status_valid", sql`${table.status} IN ('scheduled', 'open', 'resolved', 'cancelled', 'absorbed')`),
  uniqueIndex("maintenance_window_open_unique").on(table.status).where(sql`${table.status} = 'open'`),
  index("maintenance_window_scheduled_start_idx").on(table.scheduledStartAt).where(sql`${table.status} = 'scheduled'`),
]);

/**
 * The ordered narrative entries within a window (#585, ADR-0013 decisions 1
 * and 8). Display order is `published_at ASC, id ASC` — the same
 * deterministic tiebreak the retired notice index used.
 *
 * `body` carries the same 500-character database bound the retired singleton
 * message had; the 8-line and no-control-character bounds stay in
 * src/server/maintenance.ts, where a single writer path already enforces
 * them and a function-based constraint would buy nothing. `kind`,
 * `window_id` and `published_at` are immutable by decision 8; `body` is
 * editable and stamps `edited_at`, with the prior text written to audit.
 */
export const maintenanceUpdates = pgTable("maintenance_updates", {
  id: uuid("id").primaryKey().defaultRandom(),
  windowId: uuid("window_id").notNull(),
  kind: text("kind").notNull(),
  body: text("body").notNull(),
  publishedAt: timestamp("published_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  editedAt: timestamp("edited_at", { withTimezone: true }),
}, (table) => [
  foreignKey({
    name: "maintenance_updates_window_id_fk",
    columns: [table.windowId],
    foreignColumns: [maintenanceWindows.id],
  }).onDelete("cascade"),
  check("maintenance_update_kind_valid", sql`${table.kind} IN ('scheduled', 'started', 'update', 'resolved')`),
  check("maintenance_update_body_length", sql`char_length(${table.body}) <= 500`),
  index("maintenance_update_window_published_idx").on(table.windowId, table.publishedAt, table.id),
]);

/**
 * The instance's one maintenance configuration (#235, ADR-0013 decision 1):
 * the `instance_authority` singleton shape, but with no foreign key of its
 * own, so unlike that table the baseline migration (0000) seeds the inactive row
 * unconditionally and the guard read is always a plain primary-key lookup.
 * `id` exists solely to give `audit_log.entity_id` something stable to
 * point at.
 *
 * Slimmed to the guard's closure record and concurrency token by #585: the
 * narrative moved to `maintenanceUpdates` and `started_at` to the window.
 * `expected_end_at` is denormalised from the open window and written in the
 * same transaction as any change to it, so the per-request guard read stays
 * one primary-key lookup plus one partial-index probe; the window row is the
 * source of truth. `version` versions the *whole* maintenance configuration
 * — this row, windows and updates together — and every administrator
 * mutation is a single transaction gated on it (src/server/maintenance.ts).
 */
export const instanceMaintenance = pgTable("instance_maintenance", {
  singleton: boolean("singleton").primaryKey().default(true),
  id: uuid("id").notNull().defaultRandom(),
  active: boolean("active").notNull().default(false),
  currentWindowId: uuid("current_window_id"),
  expectedEndAt: timestamp("expected_end_at", { withTimezone: true }),
  version: bigint("version", { mode: "number" }).notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({
    name: "instance_maintenance_current_window_id_fk",
    columns: [table.currentWindowId],
    foreignColumns: [maintenanceWindows.id],
  }),
  check("instance_maintenance_singleton", sql`${table.singleton}`),
]);

/**
 * The instance's one public contact address (#860): an address an
 * administrator deliberately sets for the signed-out sign-in door's "could
 * not open safely" state (#788). Follows `instance_maintenance`'s shape
 * (singleton PK, `id` for `audit_log.entity_id`, `version`) and — like that
 * table, unlike `mail_in_mailbox` — its migration seeds the row
 * unconditionally, so an upgrade always finds a working row with no address
 * rather than an absent one. Never populated from any user account's own
 * email; `public_address` is nullable, and null is the normal, supported
 * "not set" state, not an error.
 */
export const instanceContact = pgTable("instance_contact", {
  singleton: boolean("singleton").primaryKey().default(true),
  id: uuid("id").notNull().defaultRandom(),
  publicAddress: text("public_address"),
  version: bigint("version", { mode: "number" }).notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("instance_contact_singleton", sql`${table.singleton}`),
]);

/**
 * The administrator's document size limit (#1285): "stored override, falling
 * back to configured default". `max_bytes` null is the normal state and
 * means "use `DOCUMENT_MAX_BYTES`"; a value is the administrator's own
 * choice, held inside the same hard bounds the configuration has (1 MiB to
 * 100 MiB, src/server/documents/config.ts), which the CHECK repeats so no
 * writer can store anything past them. Follows `instance_contact`'s shape
 * (baseline migration 0000): singleton primary key, `id` for `audit_log.entity_id`, `version`
 * gating every administrator write, and a row the baseline migration seeds
 * unconditionally.
 */
export const instanceUploadLimit = pgTable("instance_upload_limit", {
  singleton: boolean("singleton").primaryKey().default(true),
  id: uuid("id").notNull().defaultRandom(),
  maxBytes: integer("max_bytes"),
  version: bigint("version", { mode: "number" }).notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("instance_upload_limit_singleton", sql`${table.singleton}`),
  check("instance_upload_limit_max_bytes_bounds", sql`${table.maxBytes} IS NULL OR ${table.maxBytes} BETWEEN 1048576 AND 104857600`),
]);

/**
 * The administrator's mail size limit (#1388, design note 54592), set apart
 * from the upload limit. `max_bytes` null means the 25 MiB default
 * (`MAIL_LIMIT_DEFAULT`, src/server/mail-limit.ts); a value is the
 * administrator's own choice, held inside 1 MiB to 50 MiB, which the CHECK
 * repeats. The cap bounds the memory each collected message takes. Same
 * singleton shape as `instance_upload_limit`; the 0008 migration seeds the
 * one row unconditionally, carrying an upload override set below 25 MiB.
 */
export const instanceMailLimit = pgTable("instance_mail_limit", {
  singleton: boolean("singleton").primaryKey().default(true),
  id: uuid("id").notNull().defaultRandom(),
  maxBytes: integer("max_bytes"),
  version: bigint("version", { mode: "number" }).notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("instance_mail_limit_singleton", sql`${table.singleton}`),
  check("instance_mail_limit_max_bytes_bounds", sql`${table.maxBytes} IS NULL OR ${table.maxBytes} BETWEEN 1048576 AND 52428800`),
]);

/**
 * How long, how many and how much portable-archive exports are kept (#1792):
 * the retention in whole hours (default 6), the live exports per household
 * (default 2) and the space for every household's exports together (default
 * twice the household quota, rounded up to whole GiB). Each null means the default
 * (src/server/archive-retention.ts), so a default that follows the quota
 * keeps following it; a value is the administrator's own choice inside the
 * ranges the CHECKs repeat. Same singleton shape as `instance_mail_limit`;
 * the 0013 migration seeds the one row unconditionally, all three null.
 */
export const instanceArchiveRetention = pgTable("instance_archive_retention", {
  singleton: boolean("singleton").primaryKey().default(true),
  id: uuid("id").notNull().defaultRandom(),
  retentionHours: integer("retention_hours"),
  maxPerHousehold: integer("max_per_household"),
  maxTotalBytes: bigint("max_total_bytes", { mode: "number" }),
  version: bigint("version", { mode: "number" }).notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("instance_archive_retention_singleton", sql`${table.singleton}`),
  check("instance_archive_retention_hours_bounds", sql`${table.retentionHours} IS NULL OR ${table.retentionHours} BETWEEN 1 AND 720`),
  check("instance_archive_retention_per_household_bounds", sql`${table.maxPerHousehold} IS NULL OR ${table.maxPerHousehold} BETWEEN 1 AND 10`),
  check("instance_archive_retention_total_bounds", sql`${table.maxTotalBytes} IS NULL OR ${table.maxTotalBytes} BETWEEN 1073741824 AND 109951162777600`),
]);

/**
 * The last answer of each of the two live mail tests (#1071): "test this
 * mailbox" (the IMAP verify and the relay half together) and "test the
 * relay". Follows `instance_contact`'s singleton shape (0000) — the baseline
 * migration seeds the one row unconditionally, no version column, since a
 * test result is only ever overwritten by the next run of the same test,
 * never edited by two people at once.
 */
export const mailProbeResults = pgTable("mail_probe_results", {
  singleton: boolean("singleton").primaryKey().default(true),
  id: uuid("id").notNull().defaultRandom(),
  mailboxResult: text("mailbox_result"),
  mailboxCheckedAt: timestamp("mailbox_checked_at", { withTimezone: true }),
  relayResult: text("relay_result"),
  relayCheckedAt: timestamp("relay_checked_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("mail_probe_results_singleton", sql`${table.singleton}`),
]);

export const externalIdentities = pgTable("external_identities", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  issuer: text("issuer").notNull(),
  subject: text("subject").notNull(),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }).notNull().defaultNow(),
  ...auditColumns,
}, (table) => [uniqueIndex("external_identity_issuer_subject").on(table.issuer, table.subject)]);

export const sessions = pgTable("sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  activeHouseholdId: uuid("active_household_id"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  rotatedAt: timestamp("rotated_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  // #482: bounded per-session facts for "where you're signed in" — a coarse
  // user-agent string (never shown raw; see lib/auth/device.ts) and when the
  // session was last validated, so the reader can tell a live device from a
  // stale one.
  userAgent: text("user_agent"),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  // #1316 decision 26a: the provider's ID token, sealed under the instance
  // metadata key and bound to this row, so sign-out can send it as
  // id_token_hint. Null for a password sign-in. Never selected by a read that
  // answers the browser; it goes with the row on every session-ending path.
  idTokenEnc: text("id_token_enc"),
});

/**
 * A user's local password credential (ADR-0021, ADR-0023 §2): at most one
 * per user, an optional 1:1 child of `users`. `failedAttemptCount` and
 * `lockedUntil` are the persisted sign-in backoff (5 free attempts, then
 * doubling up to a 15 minute ceiling); `lastVerifiedAt` is the last
 * successful verification; `passwordChangedAt` is distinct from the row's
 * own audit `updatedAt` because a rehash on login touches the hash without
 * the password changing.
 *
 * `passwordChangeRequiredAt` is the "must change password" mark (#1881,
 * ADR-0027 amendment of 2026-11-17): set to the moment somebody pressed
 * "This wasn't me" on an approval for this password, because a refused
 * sign-in means somebody else knew it (NIST SP 800-63B section 5.1.1 (memorized secret verifiers)). While it is
 * set, no sign-in path mints a session for this account, only the narrow
 * change-password hold. Only a saved password clears it, in the same
 * statement that writes the hash; it has no time limit.
 */
export const localCredentials = pgTable("local_credentials", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  passwordHash: text("password_hash").notNull(),
  failedAttemptCount: integer("failed_attempt_count").notNull().default(0),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
  lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
  passwordChangedAt: timestamp("password_changed_at", { withTimezone: true }).notNull().defaultNow(),
  passwordChangeRequiredAt: timestamp("password_change_required_at", { withTimezone: true }),
  ...auditColumns,
});

/**
 * A one-use token for setting or resetting a local password (ADR-0023 §2):
 * `purpose` is `setup` (an administrator-created user's first password),
 * `recovery` (a forgotten one, including the primary administrator's CLI
 * path, ADR-0022 §5) or `reset` (a forgotten one, asked for by its owner,
 * ADR-0055). `tokenHash` is the sha256 digest of a 32-byte token;
 * the token itself is never stored. `createdByUserId` is null when the CLI
 * issued it, and for every `reset`: nobody signed in asked for that one.
 * `sendConfirmed` is false only for a `reset` whose mail the mail server has
 * not said it took (ADR-0055 §3); whether a link works never depends on it.
 */
export const credentialSetupTokens = pgTable("credential_setup_tokens", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  purpose: text("purpose").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  sendConfirmed: boolean("send_confirmed").notNull().default(true),
}, (table) => [
  index("credential_setup_tokens_user_idx").on(table.userId),
  check("credential_setup_tokens_purpose", sql`${table.purpose} IN ('setup','recovery','reset')`),
]);

/**
 * One pending password sign-in, waiting on its emailed approval (ADR-0027).
 *
 * Every password sign-in makes one of these instead of a session: the browser
 * that typed the password waits, and the link mailed to the account's own
 * address is what lets it through. Two secrets, never one, and each column
 * here holds only the digest of its own:
 *
 *  - `tokenHash` is the approval link — 32 random bytes, sha256 at rest, the
 *    same shape as `credential_setup_tokens` — and it travels by email. It
 *    says *whether* this sign-in is allowed.
 *  - `claimHash` is the waiting tab's own cookie, minted in the same breath
 *    and never leaving that browser. It says *which browser* may collect the
 *    session. Without it, anyone who watched the approval happen could poll
 *    for the session the approval unlocked, and a forwarded link would hand
 *    the reader the account rather than the choice ADR-0027 §4 gives them.
 *
 * `outcome` is null while nobody has pressed anything: opening the link
 * changes nothing at all, because mail scanners follow links (build ruling,
 * 2026-09-18). `consumedAt` is stamped when the waiting tab collects its
 * session, so an approval spends exactly once.
 *
 * `userAgent` and `clientAddress` are what the approval page and the mail
 * show about the request being approved. The address is stored as the server
 * read it; the wording a reader sees ("from your home network" for a private
 * address) is decided at render time, never here.
 *
 * The other half of a refusal is not kept here: a recorded "this wasn't me"
 * marks the password itself (`local_credentials.password_change_required_at`,
 * #1881).
 */
export const signInApprovals = pgTable("sign_in_approvals", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  /* The link of the newest resend until that send is confirmed or proven not
     to have left (#1896, ADR-0027 §8 amendment of 2026-11-18). Written under
     the lock before the mail goes, so the row resolves both this digest and
     `tokenHash` while the outcome is unknown: at most two links. A confirmed
     send moves it into `tokenHash`; a send the mailer proves never left
     clears it; a maybe-delivered one keeps it. */
  stagedTokenHash: text("staged_token_hash").unique(),
  claimHash: text("claim_hash").notNull().unique(),
  userAgent: text("user_agent"),
  clientAddress: text("client_address"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  /* When this approval's spend minted a session, written in the session's own
     transaction (#1943 SEC-H1), so a session exists exactly when this is set.
     A spent approval that carries it never becomes a change-password hold on
     replay, whenever a refusal's mark commits. */
  sessionMintedAt: timestamp("session_minted_at", { withTimezone: true }),
  outcome: text("outcome"),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  /* The send limits of ADR-0027 §8, counted where they cannot be forgotten by
     a restart: how many links this pending sign-in has put in the post, and
     when the last one went. "Resend after 60 s" is this timestamp; "five per
     account per hour" is counted from sign_in_approval_sends, one row per
     mail sent or reserved to send (#1604 P-20, #1882). */
  sendCount: integer("send_count").notNull().default(0),
  lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("sign_in_approvals_user_idx").on(table.userId),
  check("sign_in_approvals_outcome", sql`${table.outcome} IS NULL OR ${table.outcome} IN ('approved','denied')`),
]);

/**
 * One row per approval mail sent or about to be sent, so "five per account
 * per hour" counts the sends inside the hour and nothing older (#1604 P-20).
 * A row is written under the per-user lock as a reservation before its mail
 * goes (#1882), and kept whether or not the mail goes: the limit counts
 * attempts, not successes (#1879 ruling, note 64435). Only a mail that never
 * reached the mailer gives its row back (#1915 A-F1). The
 * approval's own send_count and last_sent_at stay what they were; this table
 * is only the hour's tally, swept with the approvals it belongs to.
 */
export const signInApprovalSends = pgTable("sign_in_approval_sends", {
  id: uuid("id").primaryKey().defaultRandom(),
  approvalId: uuid("approval_id").notNull().references(() => signInApprovals.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
}, (table) => [
  index("sign_in_approval_sends_user_sent_idx").on(table.userId, table.sentAt),
  index("sign_in_approval_sends_approval_idx").on(table.approvalId),
]);

/**
 * One row per OIDC step-up proof, so a proof can be spent once and only once
 * (ADR-0023 §5, owner ruling 2026-09-09).
 *
 * The sealed cookie already binds a proof to a session, an action and a two
 * minute expiry, but clearing the cookie only stops the browser that holds it:
 * anyone who copied the cookie value could present it again inside those two
 * minutes. `id` is the `jti` sealed inside the proof, and the guard spends it
 * with a single conditional UPDATE, so the second attempt finds nothing to
 * update and is refused.
 *
 * The cascade on `sessionId` is what makes revocation reach these rows:
 * signing a session out deletes the `sessions` row, and any proof earned by
 * that session has to die with it rather than outlive the session it proves.
 *
 * Rows are swept on insert, so the table holds only live proofs and never
 * needs a background job.
 */
export const stepUpProofs = pgTable("step_up_proofs", {
  id: uuid("id").primaryKey(),
  sessionId: uuid("session_id").notNull().references(() => sessions.id, { onDelete: "cascade" }),
  intent: text("intent").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("step_up_proofs_session_idx").on(table.sessionId),
]);

export const households = pgTable("households", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  timezone: text("timezone").notNull().default("Europe/London"),
  defaultCurrency: text("default_currency").notNull().default("GBP"),
  setupCompleted: boolean("setup_completed").notNull().default(false),
  deletionRequestedAt: timestamp("deletion_requested_at", { withTimezone: true }),
  deleteAfter: timestamp("delete_after", { withTimezone: true }),
  deletionRequestedByUserId: uuid("deletion_requested_by_user_id").references(() => users.id, { onDelete: "set null" }),
  ...auditColumns,
});

export const sections = pgTable("sections", {
  id: uuid("id").primaryKey().defaultRandom(),
  householdId: uuid("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  icon: text("icon").notNull().default("home"),
  accent: text("accent").notNull().default("sage"),
  /** #1466: the colour the member chose; null follows the mark (option-colour.js). */
  colour: text("colour"),
  position: integer("position").notNull().default(0),
  visible: boolean("visible").notNull().default(true),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  ...auditColumns,
}, (table) => [
  uniqueIndex("section_household_slug").on(table.householdId, table.slug),
  check("section_colour_known", sql`${table.colour} IN ('home', 'vehicles', 'devices', 'services')`),
  index("section_household_position").on(table.householdId, table.position),
]);

export const memberships = pgTable("memberships", {
  householdId: uuid("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  role: membershipRole("role").notNull().default("member"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [primaryKey({ columns: [table.householdId, table.userId] }), index("membership_user_idx").on(table.userId)]);

export const joinRequestStatus = pgEnum("join_request_status", ["pending", "approved", "declined"]);

/** §11 (#453): a no-household user's signal to a household's owners. One
 * pending request per (household, user) — enforced by a partial unique index
 * — makes creation idempotent; decisions keep the row as an audit trail. */
export const householdJoinRequests = pgTable("household_join_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  householdId: uuid("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  status: joinRequestStatus("status").notNull().default("pending"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  decidedByUserId: uuid("decided_by_user_id").references(() => users.id, { onDelete: "set null" }),
}, (table) => [
  uniqueIndex("join_request_pending_once").on(table.householdId, table.userId).where(sql`${table.status} = 'pending'`),
  index("join_request_household_idx").on(table.householdId, table.status),
  index("join_request_user_idx").on(table.userId, table.status),
]);

export const items = pgTable("items", {
  id: uuid("id").primaryKey().defaultRandom(),
  householdId: uuid("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  sectionId: uuid("section_id").notNull().references(() => sections.id, { onDelete: "restrict" }),
  subtype: text("subtype"),
  /**
   * Tier 1 metadata (ADR-0024). `reference_enc` holds the `mdv1.` envelope and
   * `reference_index` the blind index.
   */
  referenceEnc: text("reference_enc"),
  referenceIndex: text("reference_index"),
  /**
   * Tier 2 metadata (ADR-0024, #963): the item's own name and the provider's
   * name. No blind index sits beside either — nothing looks them up by exact
   * match, so there is nothing for an index to serve and no equality to leak.
   */
  titleEnc: text("title_enc"),
  providerEnc: text("provider_enc"),
  /**
   * Tier 2 metadata (ADR-0024, #963): the cost, held as the decimal minor-unit
   * integer rendered into the same `mdv1.` envelope every other value uses.
   * Totals are summed application-side over decrypted values; nothing sums
   * this column in SQL.
   */
  costMinorEnc: text("cost_minor_enc"),
  currency: text("currency").notNull(),
  startDate: date("start_date"),
  expiryDate: date("expiry_date"),
  renewalDate: date("renewal_date"),
  serviceDate: date("service_date"),
  recurrenceMonths: integer("recurrence_months"),
  snoozedUntil: date("snoozed_until"),
  /** Tier 1 metadata (ADR-0024); see `referenceEnc`. */
  notesEnc: text("notes_enc"),
  externalDocumentUrl: text("external_document_url"),
  status: itemStatus("status").notNull().default("active"),
  /** #1463: low, normal or high; null is "not set" (items from before, imports). */
  importance: text("importance"),
  /** Inbound documents are deliberately invisible until a member reviews them. */
  requiresReview: boolean("requires_review").notNull().default(false),
  version: integer("version").notNull().default(1),
  ...auditColumns,
}, (table) => [
  index("item_household_status_idx").on(table.householdId, table.status),
  check("item_importance_known", sql`${table.importance} IN ('low', 'normal', 'high')`),
  index("item_household_section_idx").on(table.householdId, table.sectionId),
  /** Serves blind-index duplicate detection (ADR-0024 decision 2). */
  index("item_household_reference_index_idx").on(table.householdId, table.referenceIndex),
]);

/** Metadata for an encrypted document; ciphertext and key material live in documentCrypto. */
export const documents = pgTable("documents", {
  id: uuid("id").primaryKey().defaultRandom(),
  householdId: uuid("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  itemId: uuid("item_id").references(() => items.id, { onDelete: "set null" }),
  /**
   * The item id the ciphertext was sealed under. A staged upload has no item
   * yet, so this is what binding checks; null on rows from before it existed,
   * which read under `item_id` (`documentSealedItemId`).
   */
  sealedItemId: uuid("sealed_item_id"),
  uploadedByUserId: uuid("uploaded_by_user_id").references(() => users.id, { onDelete: "set null" }),
  displayName: text("display_name").notNull(),
  mediaType: text("media_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  /**
   * The plaintext SHA-256 of a row stored before #1771, or uploaded while its
   * household key was locked. The maintenance backfill seals it into
   * `content_sha256_sealed` and empties it row by row, and a later release
   * drops it (#1779).
   */
  contentSha256: text("content_sha256"),
  /**
   * The lowercase hex SHA-256 of the document's plaintext, sealed under the
   * household metadata key (column key `documents.content_sha256`, bound to
   * the row id; ADR-0024, #1771). Null only on a row the backfill has not
   * reached yet, which still has `content_sha256`.
   */
  contentSha256Sealed: text("content_sha256_sealed"),
  /**
   * Blind index of the content hash under the household key (ADR-0024 §2,
   * #1437): what "you already hold this document" is looked up by. Null until
   * the maintenance backfill reaches the row.
   */
  contentIndex: text("content_index"),
  lifecycle: documentLifecycle("lifecycle").notNull().default("receiving"),
  scanStatus: documentScanStatus("scan_status").notNull().default("pending"),
  failureCode: text("failure_code"),
  deleteAfter: timestamp("delete_after", { withTimezone: true }),
  /**
   * When an item claimed the document (#1871). Null means a staged upload no
   * item has claimed yet; it is what tells a kept document whose item is gone
   * from an unclaimed upload once both are deleted.
   */
  boundAt: timestamp("bound_at", { withTimezone: true }),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  availableAt: timestamp("available_at", { withTimezone: true }),
  /**
   * Pages, from the structure check's answer (#1436): `pdfinfo`'s count for a
   * PDF, 1 for an image. Null on rows from before it existed, until a preview
   * reads the count.
   */
  pageCount: integer("page_count"),
  version: integer("version").notNull().default(1),
  ...auditColumns,
}, (table) => [
  index("document_household_item_created_idx").on(table.householdId, table.itemId, table.createdAt),
  index("document_household_lifecycle_created_idx").on(table.householdId, table.lifecycle, table.createdAt),
  index("document_household_content_index_idx").on(table.householdId, table.contentIndex),
  check("document_openable_scan_status_valid", sql`${table.lifecycle} NOT IN ('available', 'pending_deletion') OR ${table.scanStatus} IN ('clean', 'skipped')`),
]);

/** Envelope-encryption metadata for one document; no plaintext key is persisted. */
export const documentCrypto = pgTable("document_crypto", {
  documentId: uuid("document_id").primaryKey().references(() => documents.id, { onDelete: "cascade" }),
  storageKey: text("storage_key").notNull(),
  ciphertextSize: integer("ciphertext_size").notNull(),
  envelopeVersion: integer("envelope_version").notNull(),
  contentIv: text("content_iv").notNull(),
  contentAuthTag: text("content_auth_tag").notNull(),
  wrappedDek: text("wrapped_dek").notNull(),
  wrapIv: text("wrap_iv").notNull(),
  wrapAuthTag: text("wrap_auth_tag").notNull(),
  keyId: text("key_id").notNull(),
  ...auditColumns,
}, (table) => [uniqueIndex("document_crypto_storage_key_unique").on(table.storageKey)]);

/**
 * One wrapped 32-byte Tier 1 metadata DEK per household (ADR-0024 decision 1),
 * plus exactly one `instance`-scope row covering mail-in receipts that have no
 * household yet. The envelope columns are deliberately identical to
 * `document_crypto`'s so the rewrap worker (#932) can treat both the same way,
 * and the wrapping KEK is the same `DOCUMENT_KEK` for the reasons ADR-0017
 * recorded. Dropping a household drops its key, which crypto-shreds any stray
 * copy of that household's ciphertext.
 */
export const metadataKeys = pgTable("metadata_keys", {
  id: uuid("id").primaryKey().defaultRandom(),
  scope: metadataKeyScope("scope").notNull(),
  householdId: uuid("household_id").references(() => households.id, { onDelete: "cascade" }),
  envelopeVersion: integer("envelope_version").notNull(),
  wrappedDek: text("wrapped_dek").notNull(),
  wrapIv: text("wrap_iv").notNull(),
  wrapAuthTag: text("wrap_auth_tag").notNull(),
  keyId: text("key_id").notNull(),
  version: integer("version").notNull().default(1),
  ...auditColumns,
}, (table) => [
  uniqueIndex("metadata_keys_household_unique").on(table.householdId),
  /**
   * A plain unique index would not constrain the instance row: PostgreSQL
   * treats every NULL `household_id` as distinct, so nothing above stops a
   * second instance key existing. This partial index is what makes it a
   * singleton.
   */
  uniqueIndex("metadata_keys_instance_unique").on(table.scope).where(sql`${table.householdId} IS NULL`),
  index("metadata_keys_key_id_idx").on(table.keyId),
  check(
    "metadata_keys_scope_household_valid",
    sql`(${table.scope} = 'household' AND ${table.householdId} IS NOT NULL) OR (${table.scope} = 'instance' AND ${table.householdId} IS NULL)`,
  ),
]);

/**
 * One Tier 1 value that failed its integrity check, the first time anything
 * saw it fail (#941, ADR-0024 decision 5). Damage is only discoverable by
 * decrypting, so without this record there is nothing for an administrator to
 * count: a damaged note is found when somebody opens the item, and is then
 * forgotten again as soon as the response is sent.
 *
 * Keyed exactly like the value's own content AAD — table, column, row — so a
 * sighting names one value and never the row's other encrypted column. The row
 * is deleted when that value is written over, which is the repair.
 *
 * Deliberately no foreign key: `row_id` addresses two different tables, so no
 * single reference could cover it. The counts join the owning table instead,
 * which is also what stops a receipt that has since burned up inflating them.
 */
export const metadataDamageSightings = pgTable("metadata_damage_sightings", {
  id: uuid("id").primaryKey().defaultRandom(),
  tableName: text("table_name").notNull(),
  columnName: text("column_name").notNull(),
  rowId: uuid("row_id").notNull(),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("metadata_damage_sighting_value_unique").on(table.tableName, table.columnName, table.rowId),
]);

/**
 * One row per interval in which `metadataCryptoAvailable()`
 * (src/server/metadata/keys.ts) was false — the instance KEK absent, so
 * every Tier 1 field reads locked rather than blank. Modelled on
 * `maintenanceWindows` above: same shape, and the same partial-unique-index
 * trick for "at most one open at a time" (`status` filtered to `'open'`,
 * since a plain unique index cannot constrain a nullable `ended_at` — every
 * NULL is distinct to PostgreSQL).
 *
 * This is what lets the mail-in retention reaper (#964,
 * src/server/mail-in/imap-inbox.ts) credit a still-pending receipt's
 * `expires_at` for the part of an outage it existed for, per the owner's
 * 2026-09-10 ruling: the 45-day clock counts elapsed time the receipt was
 * *available and ignored*, not wall-clock time, so a locked receipt's clock
 * does not run for the outage and resumes when the key returns.
 *
 * `started_at` is only as precise as the reaper's own poll cycle — it can
 * lag the real outage by a few minutes either way, which errs in the
 * member's favour and is accepted (owner ruling, #964).
 */
export const metadataKeyOutages = pgTable("metadata_key_outages", {
  id: uuid("id").primaryKey().defaultRandom(),
  status: text("status").notNull().default("open"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  ...auditColumns,
}, (table) => [
  check("metadata_key_outage_status_valid", sql`${table.status} IN ('open', 'closed')`),
  uniqueIndex("metadata_key_outage_open_unique").on(table.status).where(sql`${table.status} = 'open'`),
]);

/** Durable, idempotent worker jobs for document lifecycle operations. */
export const documentJobs = pgTable("document_jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  documentId: uuid("document_id").notNull().references(() => documents.id, { onDelete: "cascade" }),
  kind: documentJobKind("kind").notNull(),
  generation: integer("generation").notNull().default(1),
  status: documentJobStatus("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  lockedAt: timestamp("locked_at", { withTimezone: true }),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  leaseToken: uuid("lease_token"),
  lastError: text("last_error"),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  ...auditColumns,
}, (table) => [
  uniqueIndex("document_job_once").on(table.documentId, table.kind, table.generation),
  index("document_job_claim_idx").on(table.status, table.nextAttemptAt, table.createdAt),
  index("document_job_lease_idx").on(table.status, table.leaseExpiresAt),
]);

/**
 * One kept page preview per (document, page) (#1433 D16): `drawn` rows name an
 * envelope-encrypted object under `previews/` sealed with the document's
 * hierarchy and purpose "preview" (the page is in the AAD); `refused` rows
 * remember a drawing the sandbox stopped, so a hostile page costs one bounded
 * drawing, ever. Derived data: rebuilt by the preview worker when missing.
 */
export const documentPreviews = pgTable("document_previews", {
  documentId: uuid("document_id").notNull().references(() => documents.id, { onDelete: "cascade" }),
  page: integer("page").notNull(),
  status: text("status").notNull(),
  refusal: text("refusal"),
  attempts: integer("attempts").notNull().default(1),
  renderer: text("renderer").notNull(),
  mediaType: text("media_type"),
  width: integer("width"),
  height: integer("height"),
  plaintextSize: integer("plaintext_size"),
  ciphertextSize: integer("ciphertext_size"),
  storageKey: text("storage_key").unique("document_preview_storage_key_unique"),
  envelopeVersion: integer("envelope_version"),
  contentIv: text("content_iv"),
  contentAuthTag: text("content_auth_tag"),
  wrappedDek: text("wrapped_dek"),
  wrapIv: text("wrap_iv"),
  wrapAuthTag: text("wrap_auth_tag"),
  keyId: text("key_id"),
  ...auditColumns,
}, (table) => [
  primaryKey({ columns: [table.documentId, table.page] }),
  index("document_preview_key_idx").on(table.keyId),
  index("document_preview_status_idx").on(table.status),
  check("document_preview_page_positive", sql`${table.page} >= 1`),
  check("document_preview_status_valid", sql`${table.status} IN ('drawn', 'refused')`),
  check("document_preview_refusal_valid", sql`${table.refusal} IS NULL OR ${table.refusal} IN ('memory', 'timeout', 'crash', 'parser', 'unsupported')`),
  check("document_preview_shape", sql`(${table.status} = 'drawn' AND ${table.refusal} IS NULL AND ${table.storageKey} IS NOT NULL AND ${table.mediaType} IS NOT NULL AND ${table.plaintextSize} IS NOT NULL AND ${table.ciphertextSize} IS NOT NULL AND ${table.envelopeVersion} IS NOT NULL AND ${table.contentIv} IS NOT NULL AND ${table.contentAuthTag} IS NOT NULL AND ${table.wrappedDek} IS NOT NULL AND ${table.wrapIv} IS NOT NULL AND ${table.wrapAuthTag} IS NOT NULL AND ${table.keyId} IS NOT NULL) OR (${table.status} = 'refused' AND ${table.refusal} IS NOT NULL AND ${table.storageKey} IS NULL)`),
]);

/** Encrypted, non-downloadable bytes held only while a retryable scanner
 * outage is recoverable. This is deliberately separate from document_crypto. */
export const documentStagingObjects = pgTable("document_staging_objects", {
  documentId: uuid("document_id").primaryKey().references(() => documents.id, { onDelete: "cascade" }),
  storageKey: text("storage_key").notNull().unique(),
  purpose: text("purpose").notNull().default("scanner_recovery"),
  ciphertextSize: integer("ciphertext_size").notNull(),
  envelopeVersion: integer("envelope_version").notNull(),
  contentIv: text("content_iv").notNull(),
  contentAuthTag: text("content_auth_tag").notNull(),
  wrappedDek: text("wrapped_dek").notNull(),
  wrapIv: text("wrap_iv").notNull(),
  wrapAuthTag: text("wrap_auth_tag").notNull(),
  keyId: text("key_id").notNull(),
  status: text("status").notNull().default("pending"),
  recoveryExpiresAt: timestamp("recovery_expires_at", { withTimezone: true }).notNull(),
  purgeAttempts: integer("purge_attempts").notNull().default(0),
  purgeFailureCode: text("purge_failure_code"),
  ...auditColumns,
}, (table) => [
  check("document_staging_purpose_valid", sql`${table.purpose} = 'scanner_recovery'`),
  check("document_staging_status_valid", sql`${table.status} IN ('pending', 'purge_pending')`),
  index("document_staging_expiry_idx").on(table.status, table.recoveryExpiresAt),
]);

export const dueEvents = pgTable("due_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  householdId: uuid("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  itemId: uuid("item_id").notNull().references(() => items.id, { onDelete: "cascade" }),
  kind: eventKind("kind").notNull(),
  dueDate: date("due_date").notNull(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  completedByUserId: uuid("completed_by_user_id").references(() => users.id),
  completionKey: text("completion_key"),
  nextEventId: uuid("next_event_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("due_event_household_date_idx").on(table.householdId, table.dueDate),
  uniqueIndex("due_event_completion_key").on(table.householdId, table.completionKey),
]);

export const reminderRules = pgTable("reminder_rules", {
  id: uuid("id").primaryKey().defaultRandom(),
  itemId: uuid("item_id").notNull().references(() => items.id, { onDelete: "cascade" }),
  daysBefore: integer("days_before").notNull(),
  emailEnabled: boolean("email_enabled").notNull().default(true),
  pushEnabled: boolean("push_enabled").notNull().default(true),
}, (table) => [uniqueIndex("reminder_item_offset").on(table.itemId, table.daysBefore)]);

export const pushSubscriptions = pgTable("push_subscriptions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  userAgent: text("user_agent"),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const notificationStates = pgTable("notification_states", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  householdId: uuid("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  notificationId: text("notification_id").notNull(),
  readAt: timestamp("read_at", { withTimezone: true }),
  dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.householdId, table.notificationId] }),
  index("notification_state_household_idx").on(table.householdId, table.userId),
]);

export const notificationDeliveries = pgTable("notification_deliveries", {
  id: uuid("id").primaryKey().defaultRandom(),
  householdId: uuid("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  eventId: uuid("event_id").notNull().references(() => dueEvents.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  channel: deliveryChannel("channel").notNull(),
  scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
  status: deliveryStatus("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  lockedAt: timestamp("locked_at", { withTimezone: true }),
  leaseToken: uuid("lease_token"),
  lastError: text("last_error"),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  ...auditColumns,
}, (table) => [
  uniqueIndex("notification_delivery_once").on(table.eventId, table.userId, table.channel, table.scheduledFor),
  index("notification_claim_idx").on(table.status, table.scheduledFor),
]);

export const auditLog = pgTable("audit_log", {
  id: uuid("id").primaryKey().defaultRandom(),
  householdId: uuid("household_id").references(() => households.id, { onDelete: "set null" }),
  actorUserId: uuid("actor_user_id").references(() => users.id),
  entityType: text("entity_type").notNull(),
  entityId: uuid("entity_id").notNull(),
  action: text("action").notNull(),
  changes: jsonb("changes").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  // Also how #1398's approval notices are reached, from their receipts.
  index("audit_household_entity_idx").on(table.householdId, table.entityType, table.entityId),
  // Supports readWorkspace's item-activity feed query (entityType filter +
  // createdAt-descending scan), the only remaining unbounded audit_log read.
  index("audit_household_activity_idx").on(table.householdId, table.entityType, table.createdAt),
  // The relay rotation limits' count (#1848 W-R1): one member's rotations in a window.
  index("audit_relay_rotation_idx").on(table.actorUserId, table.action, table.createdAt)
    .where(sql`${table.entityType} = 'mail_in_relay'`),
]);

/** A private, passphrase-encrypted household portability export. */
export const portableArchives = pgTable("portable_archives", {
  id: uuid("id").primaryKey().defaultRandom(),
  householdId: uuid("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  requestedByUserId: uuid("requested_by_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  storageKey: text("storage_key").notNull().unique(),
  contentSha256: text("content_sha256").notNull(),
  // bigint since 0012 (#1390): a v2 archive follows the household quota, past int4's 2 GiB.
  sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
  includesDocuments: boolean("includes_documents").notNull().default(false),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  downloadedAt: timestamp("downloaded_at", { withTimezone: true }),
  purgedAt: timestamp("purged_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("portable_archive_expiry_idx").on(table.expiresAt),
  index("portable_archive_household_created_idx").on(table.householdId, table.createdAt),
]);

/**
 * The household export as a leased background job (#1774, ADR-0047): one row
 * per export, in `document_jobs`' shape (ADR-0010), claimed by the document
 * worker's export seam. The export key is derived in the request and kept
 * here only wrapped under the instance KEK (AAD "portable-archive-export:" +
 * id): nulled when the job completes, kept one hour after a failure for a
 * one-tap retry. `portable_archive_exports_one_live` is "one export per
 * household at a time", true across a restart.
 */
export const portableArchiveExports = pgTable("portable_archive_exports", {
  id: uuid("id").primaryKey().defaultRandom(),
  householdId: uuid("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  requestedByUserId: uuid("requested_by_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  includeDocuments: boolean("include_documents").notNull().default(false),
  status: documentJobStatus("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  lockedAt: timestamp("locked_at", { withTimezone: true }),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  leaseToken: uuid("lease_token"),
  lastError: text("last_error"),
  failureCode: text("failure_code"),
  failureMessage: text("failure_message"),
  bytesTotal: bigint("bytes_total", { mode: "number" }),
  bytesDone: bigint("bytes_done", { mode: "number" }).notNull().default(0),
  salt: bytea("salt"),
  keyWrapped: jsonb("key_wrapped").$type<{ wrappedDek: string; wrapIv: string; wrapAuthTag: string }>(),
  keyId: text("key_id"),
  archiveId: uuid("archive_id").references(() => portableArchives.id, { onDelete: "set null" }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  ...auditColumns,
}, (table) => [
  uniqueIndex("portable_archive_exports_one_live").on(table.householdId).where(sql`${table.status} in ('pending', 'processing', 'retry')`),
  index("portable_archive_exports_claim_idx").on(table.status, table.nextAttemptAt),
]);

/**
 * One row per portable-archive import attempt, open from the moment its
 * metadata transaction commits until the document-restore phase finishes or
 * is rolled back (#1151 RANGE-R2). The import is all-or-nothing: a row left
 * with `finished_at` null past a boot or an hour is a crash mid-restore, and
 * `rollBackUnfinishedPortableImports`/the next import for the same household
 * undoes exactly what it recorded here rather than leaving it stranded.
 */
export const portableArchiveImports = pgTable("portable_archive_imports", {
  id: uuid("id").primaryKey().defaultRandom(),
  householdId: uuid("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  actorUserId: uuid("actor_user_id").references(() => users.id),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  outcome: text("outcome"),
  createdSectionIds: uuid("created_section_ids").array().notNull().default([]),
  createdItemIds: uuid("created_item_ids").array().notNull().default([]),
  /** The lease's heartbeat (#1390): renewed after each document is staged; null on rows written before 0012. */
  leaseRenewedAt: timestamp("lease_renewed_at", { withTimezone: true }),
}, (table) => [
  index("portable_archive_import_household_idx").on(table.householdId, table.finishedAt),
  check("portable_archive_imports_outcome", sql`${table.outcome} IS NULL OR ${table.outcome} IN ('completed','rolled_back')`),
]);

/** Durable, content-free receipts for messages observed in the dedicated IMAP mailbox. */
export const imapIngestionMessages = pgTable("imap_ingestion_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  mailbox: text("mailbox").notNull(),
  mailboxUidValidity: text("mailbox_uid_validity").notNull(),
  mailboxUid: integer("mailbox_uid").notNull(),
  recipientAliasSha256: text("recipient_alias_sha256").notNull(),
  recipientAliasGeneration: integer("recipient_alias_generation"),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  householdId: uuid("household_id").references(() => households.id, { onDelete: "set null" }),
  /** Legacy prototype link. New receipt and approval code must never use it. */
  reviewItemId: uuid("review_item_id").references(() => items.id, { onDelete: "set null" }),
  draftVersion: integer("draft_version").notNull().default(1),
  /**
   * Tier 1 metadata (ADR-0024): the serialised JSON of the proposal and its
   * field evidence, encrypted under the receipt's household DEK, or under the
   * instance DEK while the receipt is still unattributed.
   */
  proposalEnc: text("proposal_enc"),
  fieldEvidenceEnc: text("field_evidence_enc"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  approvalOperationId: uuid("approval_operation_id"),
  approvalResultId: uuid("approval_result_id"),
  approvalRequestSha256: text("approval_request_sha256"),
  /**
   * Tier 1 metadata (ADR-0024), keyed as `proposalEnc` is: the approval
   * request the claim accepted, beside its hash, so the review read can hand
   * the pending pair back to its owner (ADR-0005, #1396). Cleared wherever
   * the pending review ends (`clearedReviewDraftMetadata`); the key and hash
   * stay so a replay still answers.
   */
  approvalRequestEnc: text("approval_request_enc"),
  approvedItemId: uuid("approved_item_id").references(() => items.id, { onDelete: "set null" }),
  approvalStartedAt: timestamp("approval_started_at", { withTimezone: true }),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  discardedAt: timestamp("discarded_at", { withTimezone: true }),
  expiredAt: timestamp("expired_at", { withTimezone: true }),
  status: imapIngestionStatus("status").notNull(),
  /**
   * How the message reached its owner (ADR-0017 decision 3, slice 4): the
   * verified sender alone, or the sender with the member's own alias
   * corroborating it. Null for everything that was never attributed.
   */
  attributedBy: text("attributed_by"),
  attempts: integer("attempts").notNull().default(1),
  failureCode: text("failure_code"),
  attachmentProcessingAttempts: integer("attachment_processing_attempts").notNull().default(0),
  attachmentProcessingLockedAt: timestamp("attachment_processing_locked_at", { withTimezone: true }),
  attachmentProcessingLeaseToken: uuid("attachment_processing_lease_token"),
  attachmentProcessingNextAttemptAt: timestamp("attachment_processing_next_attempt_at", { withTimezone: true }),
  attachmentProcessingFailureCode: text("attachment_processing_failure_code"),
  receiptStatus: deliveryStatus("receipt_status").notNull().default("processing"),
  receiptAttempts: integer("receipt_attempts").notNull().default(0),
  receiptLockedAt: timestamp("receipt_locked_at", { withTimezone: true }),
  receiptLeaseToken: uuid("receipt_lease_token"),
  receiptSentAt: timestamp("receipt_sent_at", { withTimezone: true }),
  receiptFailureCode: text("receipt_failure_code"),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  /**
   * #1650 (owner decision 51): set when the message came from an address on
   * the member's list that is not yet checked. The mail is kept in their
   * inbox but cannot be added to Orbit until that address is checked, which
   * clears this. Deliberately no foreign key: a sender row that goes away
   * without its held mail being detached leaves this pointing at nothing,
   * and the mail stays held (fails closed) rather than becoming addable.
   */
  heldSenderAddressId: uuid("held_sender_address_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("imap_message_held_sender_idx").on(table.heldSenderAddressId).where(sql`${table.heldSenderAddressId} IS NOT NULL`),
  uniqueIndex("imap_message_mailbox_uid_unique").on(table.mailbox, table.mailboxUidValidity, table.mailboxUid),
  uniqueIndex("imap_message_approval_operation_unique").on(table.approvalOperationId),
  uniqueIndex("imap_message_approval_result_unique").on(table.approvalResultId),
  index("imap_message_user_status_idx").on(table.userId, table.status, table.receivedAt),
  index("imap_message_household_status_idx").on(table.householdId, table.status, table.receivedAt),
  index("imap_message_expiry_idx").on(table.status, table.expiresAt),
  index("imap_message_approved_item_idx").on(table.approvedItemId),
  index("imap_receipt_claim_idx").on(table.receiptStatus, table.receiptLockedAt, table.createdAt),
  index("imap_attachment_processing_claim_idx").on(table.status, table.attachmentProcessingLockedAt, table.createdAt),
  check("imap_message_attributed_by_valid", sql`${table.attributedBy} IS NULL OR ${table.attributedBy} IN ('sender', 'sender_and_alias')`),
]);

/** Content-free, leased notification operations for private mailbox receipts. */
export const imapNotificationDeliveries = pgTable("imap_notification_deliveries", {
  id: uuid("id").primaryKey().defaultRandom(),
  messageId: uuid("message_id").notNull().references(() => imapIngestionMessages.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  kind: imapNotificationKind("kind").notNull(),
  status: deliveryStatus("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  lockedAt: timestamp("locked_at", { withTimezone: true }),
  leaseToken: uuid("lease_token"),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  failureCode: text("failure_code"),
  ...auditColumns,
}, (table) => [
  uniqueIndex("imap_notification_message_kind_unique").on(table.messageId, table.kind),
  index("imap_notification_claim_idx").on(table.status, table.nextAttemptAt, table.lockedAt),
]);

/** Generation-aware per-user aliases. Legacy prototype digests are retained
 * only as explicitly inactive rows and are never eligible for lookup.
 *
 * Since ADR-0017 slice 3 (orbit#744) `generation` is the owning user's own
 * counter, not the instance's, and this table is the whole lookup authority:
 * `alias_key_secret_id` records which `mail_in_secrets` row of kind
 * `alias_key` derived the digest, so a row still verifies after the
 * administrator's emergency key rotation replaces the instance key. */
export const imapRecipientAliases = pgTable("imap_recipient_aliases", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  generation: integer("generation").notNull(),
  aliasSha256: text("alias_sha256").notNull(),
  aliasKeySecretId: uuid("alias_key_secret_id").references(() => mailInSecrets.id, { onDelete: "set null" }),
  status: imapRecipientAliasStatus("status").notNull().default("active"),
  activeUntil: timestamp("active_until", { withTimezone: true }),
  ...auditColumns,
}, (table) => [
  uniqueIndex("imap_recipient_alias_user_generation_unique").on(table.userId, table.generation),
  uniqueIndex("imap_recipient_alias_active_digest_unique").on(table.generation, table.aliasSha256).where(sql`${table.status} = 'active'`),
  index("imap_recipient_alias_user_status_idx").on(table.userId, table.status),
  check("imap_recipient_alias_generation_valid", sql`${table.generation} > 0 OR ${table.status} = 'legacy_inactive'`),
]);

/**
 * One relay per user (ADR-0017 decision 2, slice 3, orbit#744), replacing the
 * instance-wide `imap_recipient_rotation_state` singleton it retires.
 *
 * Generations are this user's own monotonic counter: exactly one current, at
 * most one previous with an explicit expiry, never lowered and never reused.
 * `version` carries the same optimistic-concurrency discipline as
 * `instance_maintenance`, and every user-initiated transition is an UPDATE
 * predicated on `user_id = $self AND version = $expected` — the sibling
 * invariant is that no statement on that path has a wider predicate.
 */
export const mailInRelays = pgTable("mail_in_relays", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  currentGeneration: integer("current_generation").notNull().default(1),
  previousGeneration: integer("previous_generation"),
  previousExpiresAt: timestamp("previous_expires_at", { withTimezone: true }),
  /** Set here in slice 3, given its receipt-time behaviour in slice 5 (#746). */
  ingestPausedAt: timestamp("ingest_paused_at", { withTimezone: true }),
  rotatedAt: timestamp("rotated_at", { withTimezone: true }),
  version: bigint("version", { mode: "number" }).notNull().default(1),
  ...auditColumns,
}, (table) => [
  check("mail_in_relay_current_valid", sql`${table.currentGeneration} > 0`),
  check("mail_in_relay_previous_valid", sql`${table.previousGeneration} IS NULL OR (${table.previousGeneration} > 0 AND ${table.previousGeneration} < ${table.currentGeneration})`),
  check("mail_in_relay_previous_pair", sql`(${table.previousGeneration} IS NULL) = (${table.previousExpiresAt} IS NULL)`),
]);

/**
 * The addresses a member may send from (ADR-0017 decision 3, slice 4,
 * orbit#745).
 *
 * A sender address is a CLAIM, not a credential: no row here attributes
 * anything until `verified_at` is set, because one member claiming another's
 * address would otherwise be enough to receive their forwarded documents. A
 * VERIFIED address is unique across the instance for the same reason: one
 * address attributes to exactly one member, so attribution is never a guess.
 * Unverified rows are not exclusive (#1650): several members may list one
 * address unchecked, and the first to verify holds it.
 *
 * A member has up to five rows (#1650): the seeded sign-in row (`account` or
 * `sso`), which follows the registered address and is never removable, and
 * the extra ones they add (`manual`), removed 14 days after they were added
 * if still unchecked.
 */
export const mailInSenderAddresses = pgTable("mail_in_sender_addresses", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  /**
   * Normalised on the way in: trimmed, unwrapped, case-folded.
   *
   * Tier 2 metadata (ADR-0024, #969), under the INSTANCE key: attribution
   * matches a sender before any household is known. `address_enc` holds the
   * envelope, `address_index` the blind index that exact-match attribution
   * looks up.
   */
  addressEnc: text("address_enc"),
  addressIndex: text("address_index"),
  source: mailInSenderSource("source").notNull().default("manual"),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  /** The one-use link's token, digested. The token itself is never stored. */
  verificationTokenDigest: text("verification_token_digest"),
  verificationExpiresAt: timestamp("verification_expires_at", { withTimezone: true }),
  /**
   * When the check email for this row was last handed to the mailer, newest
   * last, at most five entries (#1403 D2). Since #1650 the member's rate limit
   * reads `mail_in_sender_check_sends` as well, which removing a row does not
   * empty; these times are kept for the row's own history.
   */
  checkSentAt: timestamp("check_sent_at", { withTimezone: true }).array().notNull().default(sql`'{}'::timestamptz[]`),
  /**
   * When a forward from this address last arrived unsigned (#1681, design
   * note 52496): set when a `sender_unsigned` failure row is filed for it
   * (claimed first, so at most one row per address per rolling 24 hours,
   * #1727), cleared when a forward from it attributes. Null means nothing unsigned
   * since the last signed forward (or nothing seen at all); the relay page's
   * `sender check` row reads it as `lastForwardSigned`.
   */
  lastForwardUnsignedAt: timestamp("last_forward_unsigned_at", { withTimezone: true }),
  ...auditColumns,
}, (table) => [
  // Carries "one account per sender address" (#969), narrowed by #1650 to the
  // VERIFIED row: an unverified row is a claim that holds nothing, so several
  // members may list one address unchecked, and verifying is first come.
  uniqueIndex("mail_in_sender_address_unique_index").on(table.addressIndex).where(sql`${table.verifiedAt} IS NOT NULL`),
  // ...and one member cannot list the same address twice (#1650).
  uniqueIndex("mail_in_sender_address_user_unique_index").on(table.userId, table.addressIndex),
  index("mail_in_sender_address_user_idx").on(table.userId, table.verifiedAt),
  check("mail_in_sender_address_verification_pair", sql`(${table.verificationTokenDigest} IS NULL) = (${table.verificationExpiresAt} IS NULL)`),
]);

/**
 * Every check email handed to the mailer, per member (#1650 review): the rate
 * limit (one a minute, five in a rolling day; #1403 D2) is the MEMBER'S, so it
 * is kept where removing a sending-address row, or the 14-day sweep, cannot
 * erase it. No address, only who and when. Rows older than a day are pruned
 * when the member next sends.
 */
export const mailInSenderCheckSends = pgTable("mail_in_sender_check_sends", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
}, (table) => [
  index("mail_in_sender_check_send_user_idx").on(table.userId, table.sentAt),
]);

/**
 * When each unknown sender was last answered (ADR-0017 decision 3, slice 4).
 *
 * At most one reply per sender address per day, so the reply cannot be turned
 * into a flood against the household mailbox or a stranger's. The address is
 * held as a DIGEST: an unattributed sender is not a member and Orbit keeps
 * nothing readable about them, which is the same rule
 * `imap_recipient_aliases` follows for relay addresses.
 */
export const mailInUnattributedReplies = pgTable("mail_in_unattributed_replies", {
  addressSha256: text("address_sha256").primaryKey(),
  lastRepliedAt: timestamp("last_replied_at", { withTimezone: true }).notNull(),
  ...auditColumns,
});

/** Durable idempotency/result state for an explicit reviewed approval. This is
 * an operation ledger, not a private mailbox draft aggregate. */
export const reviewedIntakeOperations = pgTable("reviewed_intake_operations", {
  id: uuid("id").primaryKey(),
  actorUserId: uuid("actor_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  source: reviewedIntakeOperationSource("source").notNull(),
  householdId: uuid("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  // Retained reviewed section UUID is audit metadata; section lifecycle must
  // remain independently replaceable after an operation completes.
  sectionId: uuid("section_id").notNull(),
  action: text("action").notNull(),
  targetItemId: uuid("target_item_id").references(() => items.id, { onDelete: "set null" }),
  itemId: uuid("item_id").notNull(),
  requestSha256: text("request_sha256").notNull(),
  resultId: uuid("result_id").notNull(),
  expectedDocument: boolean("expected_document").notNull().default(false),
  attachmentState: reviewedIntakeAttachmentState("attachment_state").notNull().default("not_requested"),
  documentId: uuid("document_id").references(() => documents.id, { onDelete: "set null" }),
  status: reviewedIntakeOperationStatus("status").notNull(),
  failureCode: text("failure_code"),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("reviewed_intake_operation_result_unique").on(table.resultId),
  index("reviewed_intake_operation_actor_idx").on(table.actorUserId, table.createdAt),
  index("reviewed_intake_operation_item_idx").on(table.itemId),
]);

/** Encrypted attachment bytes held until the recipient chooses a household, if needed. */
export const imapIngestionAttachments = pgTable("imap_ingestion_attachments", {
  id: uuid("id").primaryKey().defaultRandom(),
  messageId: uuid("message_id").notNull().references(() => imapIngestionMessages.id, { onDelete: "cascade" }),
  displayName: text("display_name").notNull(),
  mediaType: text("media_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  /**
   * The plaintext SHA-256 of an attachment held before #1778. The maintenance
   * backfill seals it into `content_sha256_sealed`, indexes it into
   * `content_index` and empties it row by row, and a later release drops it
   * (#1835). New rows never set it.
   */
  contentSha256: text("content_sha256"),
  /**
   * The lowercase hex SHA-256 of the attachment, sealed under the receipt's
   * scope key (column key `imap_ingestion_attachments.content_sha256`, bound
   * to the row id; ADR-0024, #1778): the instance key while the receipt has
   * no household, re-keyed to the household when it is attributed. Null only
   * on a row the backfill has not reached yet, which still has `content_sha256`.
   */
  contentSha256Sealed: text("content_sha256_sealed"),
  /**
   * Blind index of `<messageId>:<sha256>` under the INSTANCE key, never
   * re-keyed (#1778). Its one reader is the per-mail unique below.
   */
  contentIndex: text("content_index"),
  storageKey: text("storage_key").notNull().unique(),
  ciphertextSize: integer("ciphertext_size").notNull(),
  envelopeVersion: integer("envelope_version").notNull(),
  contentIv: text("content_iv").notNull(),
  contentAuthTag: text("content_auth_tag").notNull(),
  wrappedDek: text("wrapped_dek").notNull(),
  wrapIv: text("wrap_iv").notNull(),
  wrapAuthTag: text("wrap_auth_tag").notNull(),
  keyId: text("key_id").notNull(),
  status: imapAttachmentStatus("status").notNull().default("stored"),
  assignedDocumentId: uuid("assigned_document_id").references(() => documents.id, { onDelete: "set null" }),
  transferClaimToken: uuid("transfer_claim_token"),
  transferClaimedAt: timestamp("transfer_claimed_at", { withTimezone: true }),
  transferLeaseExpiresAt: timestamp("transfer_lease_expires_at", { withTimezone: true }),
  purgePending: boolean("purge_pending").notNull().default(false),
  purgeAttempts: integer("purge_attempts").notNull().default(0),
  purgeFailureCode: text("purge_failure_code"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  /* #1778: one copy of a file a mail carries twice. A UNIQUE constraint, as
     the one it replaces was (0000_baseline); NULLs (rows the backfill has not
     reached) never collide, so `commitStagedAttachment` also dedupes against
     the plain hash until the backfill reaches the row. */
  unique("imap_attachment_message_index_unique").on(table.messageId, table.contentIndex),
  index("imap_attachment_message_status_idx").on(table.messageId, table.status),
]);

/** Durable bridge for the crash window after ciphertext is durable and before
 * its attachment metadata row commits. It contains no plaintext or mail. */
export const imapIngestionStagingObjects = pgTable("imap_ingestion_staging_objects", {
  id: uuid("id").primaryKey().defaultRandom(),
  messageId: uuid("message_id").notNull(),
  leaseToken: uuid("lease_token").notNull(),
  storageKey: text("storage_key").notNull().unique(),
  status: text("status").notNull().default("pending"),
  purgeAttempts: integer("purge_attempts").notNull().default(0),
  purgeFailureCode: text("purge_failure_code"),
  ...auditColumns,
}, (table) => [
  foreignKey({
    name: "imap_staging_objects_message_id_fk",
    columns: [table.messageId],
    foreignColumns: [imapIngestionMessages.id],
  }).onDelete("cascade"),
  index("imap_staging_object_message_status_idx").on(table.messageId, table.status),
  index("imap_staging_object_created_idx").on(table.status, table.createdAt),
  check("imap_staging_object_status_valid", sql`${table.status} IN ('pending', 'committed', 'purge_pending')`),
]);

/**
 * One row per app-managed mail-in secret (ADR-0017 decision 1, slice 1):
 * the mailbox password and the instance's alias-derivation key, envelope-
 * encrypted under the document KEK exactly as `documentCrypto` is. A
 * superseded secret is deleted, not kept — rotation and removal both take
 * the old row out in the same transaction that stops referencing it.
 */
export const mailInSecrets = pgTable("mail_in_secrets", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: mailInSecretKind("kind").notNull(),
  ciphertext: bytea("ciphertext").notNull(),
  envelopeVersion: integer("envelope_version").notNull(),
  contentIv: text("content_iv").notNull(),
  contentAuthTag: text("content_auth_tag").notNull(),
  wrappedDek: text("wrapped_dek").notNull(),
  wrapIv: text("wrap_iv").notNull(),
  wrapAuthTag: text("wrap_auth_tag").notNull(),
  keyId: text("key_id").notNull(),
  createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
  ...auditColumns,
});

/**
 * The instance's one admin-managed mailbox (ADR-0017 decision 1, slice 1):
 * non-secret provider configuration only, following the `instance_maintenance`
 * shape (singleton PK, `id` for `audit_log.entity_id`, `version`). The
 * recipient domain and alias base local part are derived from `accountUser`,
 * not configured separately. No row means mail-in has never been set up —
 * there is no environment fallback (decision 6, as rescoped: no upgrade path,
 * nothing to import).
 */
export const mailInMailbox = pgTable("mail_in_mailbox", {
  singleton: boolean("singleton").primaryKey().default(true),
  id: uuid("id").notNull().defaultRandom(),
  host: text("host").notNull().default(""),
  port: integer("port").notNull().default(993),
  accountUser: text("account_user").notNull().default(""),
  mailbox: text("mailbox").notNull().default("INBOX"),
  tlsServerName: text("tls_server_name").notNull().default(""),
  providerProfile: mailInProviderProfile("provider_profile").notNull().default("other"),
  authMethod: mailInAuthMethod("auth_method").notNull().default("password"),
  trustedRecipientHeader: text("trusted_recipient_header").notNull().default(""),
  /**
   * RETIRED (#1681): no `Authentication-Results` header is evidence any more,
   * so nothing reads or writes this. Kept this release so a rollback still
   * finds it; drop it in a later migration once the release has settled.
   */
  trustedAuthservId: text("trusted_authserv_id").notNull().default(""),
  pollSeconds: integer("poll_seconds").notNull().default(300),
  enabled: boolean("enabled").notNull().default(false),
  verificationState: text("verification_state").notNull().default("unverified"),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  passwordSecretId: uuid("password_secret_id").references(() => mailInSecrets.id, { onDelete: "set null" }),
  aliasKeySecretId: uuid("alias_key_secret_id").references(() => mailInSecrets.id, { onDelete: "set null" }),
  version: bigint("version", { mode: "number" }).notNull().default(1),
  ...auditColumns,
}, (table) => [
  check("mail_in_mailbox_singleton", sql`${table.singleton}`),
  check("mail_in_mailbox_verification_state_valid", sql`${table.verificationState} IN ('unverified', 'verified', 'failed')`),
]);

/**
 * How Orbit sends mail (#1629, ADR-0017 amendment "outgoing mail is
 * app-managed too"): application-owned integration settings, the same shape
 * as `mail_in_mailbox`. Non-secret values only; the password of "another
 * account" is a `mail_in_secrets` row of kind `smtp_password`, envelope-
 * encrypted under the document KEK and written only after a live SMTP
 * sign-in passed. "The mailbox account" (`via = 'mailbox'`) stores no
 * password: it reads the mailbox credential at send time and works the
 * submission server out from the mailbox's provider profile, so host, port,
 * security and user stay empty here. No row means sending was never set up:
 * mail stays queued. `source = 'imported'` is the one-time copy of the old
 * `SMTP_*` lines on first start; the launcher reads it to retire them.
 */
export const mailSending = pgTable("mail_sending", {
  singleton: boolean("singleton").primaryKey().default(true),
  id: uuid("id").notNull().defaultRandom(),
  via: mailSendingVia("via").notNull(),
  host: text("host").notNull().default(""),
  port: integer("port").notNull().default(587),
  security: mailSendingSecurity("security").notNull().default("starttls"),
  accountUser: text("account_user").notNull().default(""),
  senderName: text("sender_name").notNull(),
  senderAddress: text("sender_address").notNull(),
  passwordSecretId: uuid("password_secret_id").references(() => mailInSecrets.id, { onDelete: "set null" }),
  source: mailSendingSource("source").notNull(),
  setByUserId: uuid("set_by_user_id").references(() => users.id, { onDelete: "set null" }),
  setAt: timestamp("set_at", { withTimezone: true }).notNull().defaultNow(),
  lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
  lastSentWhat: text("last_sent_what"),
  version: bigint("version", { mode: "number" }).notNull().default(1),
  ...auditColumns,
}, (table) => [
  check("mail_sending_singleton", sql`${table.singleton}`),
  check("mail_sending_port_range", sql`${table.port} BETWEEN 1 AND 65535`),
]);

/* ── EMAIL INVITATIONS (#481) ─────────────────────────────────────────────
   Appended as its own block rather than filed beside `householdJoinRequests`
   so parallel schema work on the same file does not collide.

   A join request is somebody who already has an account asking to come in; an
   invitation is an owner asking somebody who may have no account at all. The
   token itself is never stored — only its SHA-256 digest — so the row can
   confirm a link without being able to reconstruct one, and the link exists in
   exactly two places: the mail, and the browser's own short-lived cookie.

   "Open" means neither redeemed nor withdrawn; expiry is a date, not a state,
   so a lapsed invitation still blocks a second open one for the same address
   until it is replaced by a resend. That is deliberate: resend REPLACES the
   row (new digest, new expiry), which is what makes the earlier link stop
   working with no second row to reason about. */
export const householdInvitations = pgTable("household_invitations", {
  id: uuid("id").primaryKey().defaultRandom(),
  householdId: uuid("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
  /* Normalised at the seam (trimmed, lower-cased): the address the signed-in
     identity must match, so the comparison is made on stored bytes. */
  /* Tier 2 metadata (ADR-0024, #963): `email_enc` carries the address and
     `email_index` the per-household blind index that keeps "one open
     invitation per address" a database rule rather than an application hope. */
  emailEnc: text("email_enc"),
  emailIndex: text("email_index"),
  role: membershipRole("role").notNull().default("member"),
  invitedByUserId: uuid("invited_by_user_id").references(() => users.id, { onDelete: "set null" }),
  tokenDigest: text("token_digest").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  /* A bounded class from the notification worker's own vocabulary, never a
     provider message: those carry addresses, hosts and credentials. */
  sendError: text("send_error"),
  redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
  redeemedByUserId: uuid("redeemed_by_user_id").references(() => users.id, { onDelete: "set null" }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  revokedByUserId: uuid("revoked_by_user_id").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  /* At most one open invitation per household and address (ADR-0024
     decision 2). */
  uniqueIndex("household_invitation_open_once_index").on(table.householdId, table.emailIndex)
    .where(sql`${table.redeemedAt} IS NULL AND ${table.revokedAt} IS NULL`),
  /* Not partial: a spent token must still find its row, or a second visit to
     a used link would read as "no such invitation" instead of "already used". */
  uniqueIndex("household_invitation_token_digest_unique").on(table.tokenDigest),
  index("household_invitation_household_idx").on(table.householdId, table.createdAt),
  check(
    "household_invitation_send_error_valid",
    sql`${table.sendError} IS NULL OR ${table.sendError} IN ('smtp_unconfigured', 'smtp_unavailable', 'smtp_rejected', 'unknown')`,
  ),
]);
