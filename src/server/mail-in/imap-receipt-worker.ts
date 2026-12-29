import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { imapIngestionMessages, imapNotificationDeliveries, users } from "@/db/schema";
import { categorizeProviderError, createSmtpTransport, getNotificationWorkerSettings } from "@/server/notification-worker";
import { outgoingMailConfig } from "./sending-settings";
import { openInstanceMetadataReader } from "@/server/metadata/fields";
import { purgeExpiredImapStaging } from "./imap-inbox";
import { AppError } from "@/lib/app-error";
import { hostOf, householdLine, renderMail } from "@/server/invitations/mail";
import { log } from "@/lib/logger";
import { SENDER_UNSIGNED_NOTICE_WINDOW_MS } from "./sender-addresses";

type ImapNotificationKind = "receipt" | "review_ready";
export type ImapNotificationFailure = "smtp_unconfigured" | "smtp_unavailable" | "smtp_rejected" | "unknown";
interface ClaimedNotification { id: string; leaseToken: string }

const notificationLeaseDurationMs = 10 * 60_000;
const notificationBackoffCapMs = 60 * 60_000;

/** Bounded retry schedule shared by mailbox notification contract tests. */
export function imapNotificationRetryDelayMs(attempts: number): number {
  const boundedAttempts = Math.max(1, Math.min(Math.floor(attempts), 7));
  return Math.min(notificationBackoffCapMs, 60_000 * (2 ** (boundedAttempts - 1)));
}

export interface ImapNotification {
  subject: string;
  text: string;
  html: string;
}

/** Produces content-free mail with a non-mutating link into the authenticated inbox. */
export function buildImapNotification(kind: ImapNotificationKind, reviewUrl: string): ImapNotification {
  const host = hostOf(reviewUrl);
  const footer = ["This opens your own inbox and changes nothing.", householdLine(host)];
  const link = `Sign in to Orbit to open it: ${reviewUrl}\n\nThis link only opens your authenticated inbox; it does not change any data.`;
  if (kind === "receipt") {
    return renderMail({
      subject: "Orbit received your forwarded email",
      preheader: "Orbit is processing the email you forwarded.",
      headline: "We received your email",
      body: ["Orbit received the email you forwarded and is processing it."],
      button: { label: "open your inbox", href: reviewUrl },
      footer,
      text: `Orbit received the email you forwarded and is processing it.\n\n${link}`,
    });
  }
  return renderMail({
    subject: "Orbit review available",
    preheader: "Orbit has an update waiting in your private inbox.",
    headline: "Something’s waiting in your inbox",
    body: ["Orbit has an update waiting in your private inbox."],
    button: { label: "open your inbox", href: reviewUrl },
    footer,
    text: `Orbit has an update waiting in your private inbox.\n\nSign in to Orbit to review it: ${reviewUrl}\n\nThis link only opens your authenticated inbox; it does not change any data.`,
  });
}

export function authenticatedReviewUrl(environment: NodeJS.ProcessEnv = process.env): string {
  const configured = environment.APP_URL;
  if (!configured) throw new AppError("unsafe_input", "The mailbox notification application URL is unavailable", 503);
  try {
    const url = new URL(configured);
    if (!url.hostname || !["http:", "https:"].includes(url.protocol)) throw new Error("unsafe application origin");
    return new URL("/?open=inbox", url.origin).href;
  } catch {
    throw new AppError("unsafe_input", "The mailbox notification application URL is unavailable", 503);
  }
}

const notificationMaterializationBatchSize = 25;


/** Inserts only bounded, eligible durable operations at the database boundary. */
async function materializeNotifications(now = new Date(), requestedLimit = notificationMaterializationBatchSize, onlyUserId?: string): Promise<number> {
  const limit = Math.max(1, Math.min(Math.floor(requestedLimit), notificationMaterializationBatchSize));
  const nowIso = now.toISOString();
  const db = getDb();
  const userScope = onlyUserId ? sql`AND m.user_id = ${onlyUserId}` : sql``;
  /* #1681, design note 52496: a `sender_unsigned` or `sender_too_large`
     (#1722) row is filed on an unproven From, which a stranger can forge at
     will, so its receipt notification goes at most once per member per
     rolling 24 hours. Every row is kept and
     listed; only the delivery is withheld. A row that arrives inside the
     window is closed for notification here, so it is never sent late.
     The window counts the delivery records themselves: a member removing a
     notified row keeps both the delivery and the row's failure code
     (discardImapReviewItem, #1681 note 52594), so it does not reopen it. */
  const unsignedWindowStart = new Date(now.getTime() - SENDER_UNSIGNED_NOTICE_WINDOW_MS).toISOString();
  const recentUnsignedNotice = sql`EXISTS (
    SELECT 1
    FROM imap_notification_deliveries AS recent
    INNER JOIN imap_ingestion_messages AS notified ON notified.id = recent.message_id
    WHERE recent.user_id = m.user_id
      AND recent.kind = 'receipt'
      AND notified.failure_code IN ('sender_unsigned', 'sender_too_large')
      AND recent.created_at > ${unsignedWindowStart}
  )`;
  await db.execute(sql`
    UPDATE imap_ingestion_messages AS m
    SET receipt_status = 'cancelled', updated_at = ${nowIso}
    WHERE m.failure_code IN ('sender_unsigned', 'sender_too_large')
      AND m.user_id IS NOT NULL
      ${userScope}
      AND m.receipt_status IN ('pending', 'retry', 'processing')
      AND NOT EXISTS (
        SELECT 1 FROM imap_notification_deliveries AS d
        WHERE d.message_id = m.id AND d.kind = 'receipt'
      )
      AND ${recentUnsignedNotice}
  `);
  const [receiptRows, reviewRows] = await Promise.all([
    db.execute(sql`
      WITH eligible AS (
        SELECT m.id AS message_id, m.user_id
        FROM imap_ingestion_messages AS m
        INNER JOIN users AS u ON u.id = m.user_id
        WHERE m.user_id IS NOT NULL
          AND u.disabled_at IS NULL
          ${userScope}
          AND m.receipt_status IN ('pending', 'retry', 'processing')
          AND NOT EXISTS (
            SELECT 1
            FROM imap_notification_deliveries AS d
            WHERE d.message_id = m.id AND d.kind = 'receipt'
          )
          /* At most one sender_unsigned or sender_too_large notice per member
             in the window (the two share it): none while one is recent, and
             one of several waiting at once. */
          AND (COALESCE(m.failure_code, '') NOT IN ('sender_unsigned', 'sender_too_large') OR (
            NOT ${recentUnsignedNotice}
            AND NOT EXISTS (
              SELECT 1
              FROM imap_ingestion_messages AS sibling
              WHERE sibling.user_id = m.user_id
                AND sibling.failure_code IN ('sender_unsigned', 'sender_too_large')
                AND sibling.receipt_status IN ('pending', 'retry', 'processing')
                AND sibling.id < m.id
                AND NOT EXISTS (
                  SELECT 1 FROM imap_notification_deliveries AS sd
                  WHERE sd.message_id = sibling.id AND sd.kind = 'receipt'
                )
            )
          ))
        ORDER BY m.id
        LIMIT ${limit}
      )
      INSERT INTO imap_notification_deliveries (message_id, user_id, kind, next_attempt_at)
      SELECT message_id, user_id, 'receipt'::imap_notification_kind, ${nowIso}
      FROM eligible
      ON CONFLICT (message_id, kind) DO NOTHING
      RETURNING id
    `),
    db.execute(sql`
      WITH eligible AS (
        SELECT m.id AS message_id, m.user_id
        FROM imap_ingestion_messages AS m
        INNER JOIN users AS u ON u.id = m.user_id
        WHERE m.user_id IS NOT NULL
          AND u.disabled_at IS NULL
          ${userScope}
          AND m.status = 'pending_review'
          AND NOT EXISTS (
            SELECT 1
            FROM imap_notification_deliveries AS d
            WHERE d.message_id = m.id AND d.kind = 'review_ready'
          )
        ORDER BY m.id
        LIMIT ${limit}
      )
      INSERT INTO imap_notification_deliveries (message_id, user_id, kind, next_attempt_at)
      SELECT message_id, user_id, 'review_ready'::imap_notification_kind, ${nowIso}
      FROM eligible
      ON CONFLICT (message_id, kind) DO NOTHING
      RETURNING id
    `),
  ]);
  return receiptRows.length + reviewRows.length;
}

/** PostgreSQL contract seam for bounded materialization tests. */
export function materializeImapNotificationsForTests(now = new Date(), limit = notificationMaterializationBatchSize, userId?: string): Promise<number> {
  return materializeNotifications(now, limit, userId);
}

/** Atomically leases mailbox notifications with stale-token protection. */
async function claimNotifications(now = new Date(), limit = 25, onlyDeliveryIds?: string[]): Promise<ClaimedNotification[]> {
  const boundedLimit = Math.max(1, Math.min(Math.floor(limit), notificationMaterializationBatchSize));
  const nowIso = now.toISOString();
  const staleIso = new Date(now.getTime() - notificationLeaseDurationMs).toISOString();
  const idScope = onlyDeliveryIds?.length ? sql`AND id IN (${sql.join(onlyDeliveryIds.map((id) => sql`${id}`), sql`, `)})` : sql``;
  const rows = await getDb().execute(sql<ClaimedNotification>`
    with claimable as (
      select id
      from imap_notification_deliveries
      where ((status in ('pending', 'retry') and next_attempt_at <= ${nowIso})
         or (status = 'processing' and locked_at < ${staleIso}))
        ${idScope}
      order by next_attempt_at, id
      for update skip locked
      limit ${boundedLimit}
    )
    update imap_notification_deliveries as delivery
    set status = 'processing', locked_at = ${nowIso}, lease_token = gen_random_uuid(),
        attempts = delivery.attempts + 1, updated_at = ${nowIso}
    from claimable
    where delivery.id = claimable.id
    returning delivery.id, delivery.lease_token as "leaseToken"
  `);
  return rows as unknown as ClaimedNotification[];
}

/** PostgreSQL contract seam for concurrent lease tests. */
export function claimImapNotificationsForTests(now = new Date(), limit = notificationMaterializationBatchSize, deliveryIds?: string[]): Promise<ClaimedNotification[]> {
  return claimNotifications(now, limit, deliveryIds);
}

function failureState(category: ImapNotificationFailure, attempts: number, maxAttempts: number): "retry" | "failed" | "cancelled" {
  if (category === "smtp_unconfigured" || category === "smtp_rejected") return "cancelled";
  return attempts >= maxAttempts ? "failed" : "retry";
}

async function markNotificationFailure(
  id: string,
  leaseToken: string,
  attempts: number,
  maxAttempts: number,
  category: ImapNotificationFailure,
  now: Date,
): Promise<void> {
  const status = failureState(category, attempts, maxAttempts);
  const nextAttemptAt = status === "retry" ? new Date(now.getTime() + imapNotificationRetryDelayMs(attempts)) : now;
  const [updated] = await getDb().update(imapNotificationDeliveries).set({
    status,
    nextAttemptAt,
    lockedAt: null,
    leaseToken: null,
    failureCode: category,
    updatedAt: now,
  }).where(and(
    eq(imapNotificationDeliveries.id, id),
    eq(imapNotificationDeliveries.status, "processing"),
    eq(imapNotificationDeliveries.leaseToken, leaseToken),
  )).returning({ id: imapNotificationDeliveries.id, kind: imapNotificationDeliveries.kind, messageId: imapNotificationDeliveries.messageId });
  if (updated?.kind === "receipt") {
    await getDb().update(imapIngestionMessages).set({
      receiptStatus: status,
      receiptFailureCode: category,
      updatedAt: now,
    }).where(eq(imapIngestionMessages.id, updated.messageId));
  }
}

/** PostgreSQL contract seam for retry, exhaustion, and lease-fencing tests. */
export function markImapNotificationFailureForTests(input: {
  id: string;
  leaseToken: string;
  attempts: number;
  maxAttempts: number;
  category: ImapNotificationFailure;
  now: Date;
}): Promise<void> {
  return markNotificationFailure(input.id, input.leaseToken, input.attempts, input.maxAttempts, input.category, input.now);
}

/**
 * Hands a claimed delivery back unsent, with nothing decided about it (#969).
 *
 * Not a failure: the lease is released, the row returns to `retry` on the same
 * bounded backoff a transient send failure gets, and no failure code is
 * written — neither here nor on the message, whose receipt status is left
 * exactly as it was. A later cycle picks the delivery up and sends it, which
 * is what a locked instance needs: the key coming back is a repair, and
 * marking the notification failed meanwhile would throw it away over a
 * reversible condition.
 */
async function deferNotification(id: string, leaseToken: string, attempts: number, now: Date): Promise<void> {
  await getDb().update(imapNotificationDeliveries).set({
    status: "retry",
    nextAttemptAt: new Date(now.getTime() + imapNotificationRetryDelayMs(attempts)),
    lockedAt: null,
    leaseToken: null,
    updatedAt: now,
  }).where(and(
    eq(imapNotificationDeliveries.id, id),
    eq(imapNotificationDeliveries.status, "processing"),
    eq(imapNotificationDeliveries.leaseToken, leaseToken),
  ));
}

/**
 * Holds a delivery while outgoing mail cannot go (#1629): no sending row, or
 * a password the key cannot open. Back to `retry` with the attempt the claim
 * counted given back, so the wait spends nothing; the message's receipt
 * status is left as it was. It goes out on the first cycle after sending is
 * set, as a queued reminder does.
 */
async function holdNotification(id: string, leaseToken: string, claimedAttempts: number, now: Date): Promise<void> {
  await getDb().update(imapNotificationDeliveries).set({
    status: "retry",
    attempts: Math.max(0, claimedAttempts - 1),
    nextAttemptAt: new Date(now.getTime() + imapNotificationRetryDelayMs(1)),
    lockedAt: null,
    leaseToken: null,
    failureCode: "smtp_unconfigured",
    updatedAt: now,
  }).where(and(
    eq(imapNotificationDeliveries.id, id),
    eq(imapNotificationDeliveries.status, "processing"),
    eq(imapNotificationDeliveries.leaseToken, leaseToken),
  ));
}

async function markNotificationSent(
  id: string,
  leaseToken: string,
  now: Date,
): Promise<void> {
  const [updated] = await getDb().update(imapNotificationDeliveries).set({
    status: "sent",
    sentAt: now,
    lockedAt: null,
    leaseToken: null,
    failureCode: null,
    updatedAt: now,
  }).where(and(
    eq(imapNotificationDeliveries.id, id),
    eq(imapNotificationDeliveries.status, "processing"),
    eq(imapNotificationDeliveries.leaseToken, leaseToken),
  )).returning({ id: imapNotificationDeliveries.id, kind: imapNotificationDeliveries.kind, messageId: imapNotificationDeliveries.messageId });
  if (updated?.kind === "receipt") {
    await getDb().update(imapIngestionMessages).set({
      receiptStatus: "sent",
      receiptSentAt: now,
      receiptLockedAt: null,
      receiptLeaseToken: null,
      receiptFailureCode: null,
      updatedAt: now,
    }).where(eq(imapIngestionMessages.id, updated.messageId));
  }
}

async function cancelDisabledNotification(id: string, leaseToken: string, disabledAt: Date | null | undefined, now: Date): Promise<boolean> {
  if (!disabledAt) return false;
  const [cancelled] = await getDb().update(imapNotificationDeliveries).set({
    status: "cancelled", lockedAt: null, leaseToken: null, failureCode: null, updatedAt: now,
  }).where(and(
    eq(imapNotificationDeliveries.id, id),
    eq(imapNotificationDeliveries.status, "processing"),
    eq(imapNotificationDeliveries.leaseToken, leaseToken),
  )).returning({ id: imapNotificationDeliveries.id });
  return Boolean(cancelled);
}

/** PostgreSQL contract seam for disabled-user cancellation tests. */
export async function cancelDisabledImapNotificationForTests(id: string, leaseToken: string, now = new Date()): Promise<boolean> {
  const [delivery] = await getDb().select({ disabledAt: users.disabledAt }).from(imapNotificationDeliveries)
    .innerJoin(users, eq(users.id, imapNotificationDeliveries.userId))
    .where(and(eq(imapNotificationDeliveries.id, id), eq(imapNotificationDeliveries.status, "processing"), eq(imapNotificationDeliveries.leaseToken, leaseToken)));
  return cancelDisabledNotification(id, leaseToken, delivery?.disabledAt, now);
}

/**
 * #2081: closes a claimed receipt unsent when its message is already pending
 * review. One transaction, so both rows change or neither (#1990); the message
 * is locked first, as every other writer that goes on from it does.
 */
async function closeReceiptSupersededByReview(id: string, leaseToken: string, messageId: string, now: Date): Promise<boolean> {
  return getDb().transaction(async (transaction) => {
    const [message] = await transaction.select({ status: imapIngestionMessages.status }).from(imapIngestionMessages)
      .where(eq(imapIngestionMessages.id, messageId)).for("update");
    if (message?.status !== "pending_review") return false;
    const [closed] = await transaction.update(imapNotificationDeliveries).set({
      status: "cancelled", lockedAt: null, leaseToken: null, failureCode: null, updatedAt: now,
    }).where(and(
      eq(imapNotificationDeliveries.id, id),
      eq(imapNotificationDeliveries.status, "processing"),
      eq(imapNotificationDeliveries.leaseToken, leaseToken),
    )).returning({ id: imapNotificationDeliveries.id });
    if (!closed) return false;
    await transaction.update(imapIngestionMessages).set({ receiptStatus: "cancelled", updatedAt: now })
      .where(eq(imapIngestionMessages.id, messageId));
    return true;
  });
}

/** Sends only leased, content-free receipt/review-ready operations. */
export async function runImapReceiptCycle(): Promise<void> {
  const config = await outgoingMailConfig();
  const now = new Date();
  await purgeExpiredImapStaging();
  await materializeNotifications(now);
  const reviewUrl = authenticatedReviewUrl();
  const claimed = await claimNotifications(now);
  if (!claimed.length) return;
  const tokens = new Map(claimed.map((notification) => [notification.id, notification.leaseToken]));
  const deliveries = await getDb().select({
    id: imapNotificationDeliveries.id,
    messageId: imapNotificationDeliveries.messageId,
    kind: imapNotificationDeliveries.kind,
    leaseToken: imapNotificationDeliveries.leaseToken,
    attempts: imapNotificationDeliveries.attempts,
    userId: users.id,
    emailEnc: users.emailEnc,
    disabledAt: users.disabledAt,
  }).from(imapNotificationDeliveries)
    .innerJoin(users, eq(users.id, imapNotificationDeliveries.userId))
    .where(and(inArray(imapNotificationDeliveries.id, claimed.map((notification) => notification.id)), eq(imapNotificationDeliveries.status, "processing")));
  const transporter = config.smtpUrl ? createSmtpTransport(config) : undefined;
  // One key unwrap for the cycle: the recipient address is encrypted metadata
  // under the instance key since #969, and every delivery in the batch reads
  // through the same cipher.
  const metadata = await openInstanceMetadataReader();
  try {
    for (const delivery of deliveries) {
      const leaseToken = tokens.get(delivery.id);
      if (!leaseToken || delivery.leaseToken !== leaseToken) continue;
      try {
        if (await cancelDisabledNotification(delivery.id, leaseToken, delivery.disabledAt, now)) continue;
        /* An address that will not read — a locked instance, or a value that
           does not authenticate, which the cipher records for the
           administrator either way — is DEFERRED, not failed (#969). Nothing
           is sent to an empty or invented recipient, and the notification
           stays waiting for a cycle that can read it. */
        const recipient = metadata.text("users.email", delivery.userId, {
          encrypted: delivery.emailEnc,
        }).value;
        if (!recipient) {
          await deferNotification(delivery.id, leaseToken, delivery.attempts, now);
          continue;
        }
        if (!transporter) {
          await holdNotification(delivery.id, leaseToken, delivery.attempts, now);
          continue;
        }
        /* #2081: a receipt would go out when the review notice is due too.
           Say it once: close the receipt row unsent and let the review
           notice carry the news. */
        if (delivery.kind === "receipt") {
          let superseded: boolean;
          try {
            superseded = await closeReceiptSupersededByReview(delivery.id, leaseToken, delivery.messageId, now);
          } catch {
            /* A failed close is not a failed send (#1990): nothing changed, so
               the delivery keeps its lease and is claimed again once that expires. */
            log.error({
              event: "imap.receipt",
              state: "retrying",
              reason: "worker_cycle_failed",
              action: "inspect_admin_diagnostics",
              impact: "mail_delivery_delayed",
            });
            continue;
          }
          if (superseded) continue;
        }
        const notification = buildImapNotification(delivery.kind, reviewUrl);
        await transporter.sendMail({ from: config.smtpFrom, to: recipient, ...notification });
        await markNotificationSent(delivery.id, leaseToken, now);
      } catch (error) {
        const category: ImapNotificationFailure = (error as { code?: string }).code === "smtp_unconfigured"
          ? "smtp_unconfigured"
          : categorizeProviderError("email", error) === "smtp_rejected"
            ? "smtp_rejected"
            : categorizeProviderError("email", error) === "smtp_unavailable"
              ? "smtp_unavailable"
              : "unknown";
        await markNotificationFailure(delivery.id, leaseToken, delivery.attempts, config.maxAttempts, category, now);
      }
    }
  } finally {
    transporter?.close();
  }
}

const workerState = globalThis as typeof globalThis & { __orbitImapReceiptWorkerStarted?: boolean };
export function startImapReceiptWorker(): void {
  if (workerState.__orbitImapReceiptWorkerStarted) return;
  workerState.__orbitImapReceiptWorkerStarted = true;
  const poll = async () => {
    try {
      await runImapReceiptCycle();
      log.info({ event: "imap.receipt", state: "ready", action: "none" });
    } catch {
      log.error({
        event: "imap.receipt",
        state: "retrying",
        reason: "worker_cycle_failed",
        action: "inspect_admin_diagnostics",
        impact: "mail_delivery_delayed",
      });
    }
    finally {
      let pollMilliseconds = 60_000;
      try { pollMilliseconds = getNotificationWorkerSettings().pollMilliseconds; } catch { /* Unsafe configuration remains paused. */ }
      setTimeout(poll, pollMilliseconds).unref();
    }
  };
  void poll();
}
