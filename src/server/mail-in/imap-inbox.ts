import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, lt, or, sql } from "drizzle-orm";
import { AppError } from "@/lib/app-error";
import { getDb } from "@/db";
import { households, imapIngestionAttachments, imapIngestionMessages, imapIngestionStagingObjects, items, mailInSenderAddresses, memberships, metadataKeyOutages, sections, users } from "@/db/schema";
import { clearMetadataDamageForColumn } from "@/server/metadata/damage-sightings";
import { metadataCryptoAvailable } from "@/server/metadata/keys";
import { flagStagingPurgeFailed, flaggedAttachment, purgeFlaggedCopies, purgeHeldImapAttachment } from "./imap-attachment-holding";
import { findHeldDuplicates, requestDocumentDeletion, type AlreadyHeld } from "@/server/document-repository";
import { clearedReviewDraftMetadata, reclaimAbandonedMailboxApproval, sanitizeReviewDraftMetadata } from "@/server/reviewed-intake";
import { openMetadataReader, openMetadataReaders, openReceiptMetadataReaders, requireReceiptMetadataWriter, type MetadataCipher, type MetadataExecutor, type MetadataFieldState } from "@/server/metadata/fields";
import { validUuid } from "@/lib/uuid";
import { ATTACHMENT_CONTENT_HASH_COLUMN, openContentHash, sealContentHash } from "@/server/documents/content-hash";
import { SENDER_ADDRESS_WORDS, senderClockAt, senderClockStoppedAt, senderDaysLeft, sweepUncheckedSenderAddresses } from "./sender-addresses";
import { endApprovalNotices } from "./approval-notice";
import {
  reviewInboxState,
  failureReasonOf,
  isRemovableTerminalFailure,
  findReviewedIntakeCandidateReason,
  reviewAttachmentDisplayName,
  reviewAttachmentMediaType,
  reviewAttachmentScanState,
  type FailureReason,
  type ReviewAttachmentMediaType,
  type ReviewInboxClassification,
  type ReviewInboxStateContext,
} from "./core/review-state";

// Re-exported so importers of this module keep one import path. See
// src/server/mail-in/core/review-state.ts for the implementations.
export { reviewInboxState, failureReasonOf, findReviewedIntakeCandidateReason, reviewAttachmentDisplayName, reviewAttachmentMediaType, reviewAttachmentScanState };
export type { FailureReason, ReviewAttachmentMediaType, ReviewInboxClassification, ReviewInboxStateContext };

/**
 * Decrypts one receipt's Tier 1 draft (ADR-0024). A value that will not
 * authenticate yields an empty object and a `metadata_integrity_failed`
 * marker rather than a fabricated draft, and the receipt's structural fields
 * — status, dates, attachments — render normally beside it.
 */
function readReceiptDraft(metadata: MetadataCipher, receipt: {
  id: string;
  proposalEnc: string | null;
  fieldEvidenceEnc: string | null;
}): {
  proposal: Record<string, unknown>;
  fieldEvidence: Record<string, unknown>;
  metadataStatus?: { proposal?: MetadataFieldState; fieldEvidence?: MetadataFieldState };
} {
  const proposal = metadata.json("imap_ingestion_messages.proposal", receipt.id, { encrypted: receipt.proposalEnc });
  const fieldEvidence = metadata.json("imap_ingestion_messages.field_evidence", receipt.id, { encrypted: receipt.fieldEvidenceEnc });
  return {
    proposal: proposal.value,
    fieldEvidence: fieldEvidence.value,
    metadataStatus: proposal.state || fieldEvidence.state
      ? { proposal: proposal.state, fieldEvidence: fieldEvidence.state }
      : undefined,
  };
}

/**
 * Re-encrypts a receipt's Tier 1 draft under a new scope's DEK. Returns only
 * the columns that actually change, so a receipt with nothing encrypted yet
 * (or nothing readable) is left alone.
 */
async function rekeyReceiptDraft(
  current: { id: string; householdId: string | null; proposalEnc: string | null; fieldEvidenceEnc: string | null },
  nextHouseholdId: string,
  executor: MetadataExecutor,
): Promise<Record<string, unknown>> {
  if (current.householdId === nextHouseholdId) return {};
  if (current.proposalEnc === null && current.fieldEvidenceEnc === null) return {};
  const source = await openMetadataReader(current.householdId, executor);
  const target = await requireReceiptMetadataWriter(nextHouseholdId, executor);
  const changes: Record<string, unknown> = {};

  if (current.proposalEnc !== null) {
    const proposal = source.json("imap_ingestion_messages.proposal", current.id, { encrypted: current.proposalEnc });
    if (!proposal.state) {
      changes.proposalEnc = target.encryptJson("imap_ingestion_messages.proposal", current.id, proposal.value);
      // The value just re-encrypted cleanly, so whatever sighting this column
      // carried is resolved (#971) — cleared here rather than left to the
      // damaged-value repair, which never runs for this table.
      await clearMetadataDamageForColumn("imap_ingestion_messages.proposal", current.id, executor);
    }
  }
  if (current.fieldEvidenceEnc !== null) {
    const evidence = source.json("imap_ingestion_messages.field_evidence", current.id, { encrypted: current.fieldEvidenceEnc });
    if (!evidence.state) {
      changes.fieldEvidenceEnc = target.encryptJson("imap_ingestion_messages.field_evidence", current.id, evidence.value);
      await clearMetadataDamageForColumn("imap_ingestion_messages.field_evidence", current.id, executor);
    }
  }
  return changes;
}

/**
 * #1778: re-seals the receipt's held attachment hashes under the new scope's
 * DEK, bound to each attachment id, in the transaction that moves the receipt
 * -- the same rule as `rekeyReceiptDraft`. A value that will not open under
 * the source key is left exactly as it is (it stays "cannot verify", never a
 * match), and a row with only a plain hash is the backfill's to convert. The
 * dedupe index (`content_index`) is under the instance key and does not move.
 * A locked target refuses the move (`requireReceiptMetadataWriter`, 503).
 */
async function rekeyReceiptAttachmentHashes(
  current: { id: string; householdId: string | null },
  nextHouseholdId: string,
  executor: MetadataExecutor,
): Promise<void> {
  if (current.householdId === nextHouseholdId) return;
  const sealedRows = await executor.select({ id: imapIngestionAttachments.id, sealed: imapIngestionAttachments.contentSha256Sealed })
    .from(imapIngestionAttachments)
    .where(and(eq(imapIngestionAttachments.messageId, current.id), isNotNull(imapIngestionAttachments.contentSha256Sealed)))
    .for("update");
  if (sealedRows.length === 0) return;
  const source = await openMetadataReader(current.householdId, executor);
  const target = await requireReceiptMetadataWriter(nextHouseholdId, executor);
  for (const row of sealedRows) {
    const opened = openContentHash(source, row.id, { plain: null, sealed: row.sealed }, ATTACHMENT_CONTENT_HASH_COLUMN);
    if (!opened.ok) continue;
    await executor.update(imapIngestionAttachments)
      .set({ contentSha256Sealed: sealContentHash(target, row.id, opened.sha256, ATTACHMENT_CONTENT_HASH_COLUMN), updatedAt: new Date() })
      .where(and(eq(imapIngestionAttachments.id, row.id), eq(imapIngestionAttachments.contentSha256Sealed, row.sealed!)));
    await clearMetadataDamageForColumn(ATTACHMENT_CONTENT_HASH_COLUMN, row.id, executor);
  }
}

const IMAP_STAGING_PURGE_RETRY_DELAY_MS = 60_000;
/** Bounds every read on this endpoint: 50 receipts and 50 filed items, each
 * carrying at most IMAP_ATTACHMENT_LIMITS.attachmentCount (10) attachments. */
const REVIEW_INBOX_PAGE = 50;
const REVIEW_INBOX_ATTACHMENT_PAGE = 1_000;

/** Statuses a receipt can hold while it is still somewhere in the review journey. */
const reviewLaneStatuses = ["processing", "pending_review", "approving", "recoverable", "failed", "quarantined"] as const;

/** A staged attachment named for its recipient, and nobody else (#467). */
export type ReviewInboxAttachment = {
  id: string;
  ordinal: number;
  displayName: string;
  mediaType: ReviewAttachmentMediaType;
  sizeBytes: number;
  /** #1398: "flagged" when the scanner flagged it while the member added the mail. */
  scanState: "clean" | "flagged" | "unknown";
  /** #1437: the household the receipt is for already holds these bytes. Absent when it does not. */
  alreadyHeld?: AlreadyHeld;
};

/** One item the relay fed into the reader's orbit, and the document it rode in on. */
export type MailFiledItem = {
  itemId: string;
  householdId: string;
  title: string;
  itemStatus: string;
  documentName: string | null;
  documentCount: number;
  filedAt: Date | null;
};

function orderedAttachments(
  rows: Array<{ id: string; displayName: string; mediaType: string; sizeBytes: number; status: string; purgeFailureCode?: string | null }>,
  held: ReadonlyMap<string, AlreadyHeld> = new Map(),
): ReviewInboxAttachment[] {
  return rows.map((row, index) => {
    const alreadyHeld = held.get(row.id);
    return {
      id: row.id,
      ordinal: index + 1,
      displayName: reviewAttachmentDisplayName(row.displayName, row.mediaType),
      mediaType: reviewAttachmentMediaType(row.mediaType),
      sizeBytes: row.sizeBytes,
      scanState: reviewAttachmentScanState(row.status, row.purgeFailureCode),
      ...(alreadyHeld ? { alreadyHeld } : {}),
    };
  });
}

/**
 * #1437: which of a reviewable receipt's held attachments the household it is
 * for already holds, under that household's own key, in one query for the
 * receipt (`findHeldDuplicates`). Only attachments still waiting (`stored`)
 * are asked about; one already filed is the household's copy. The digest
 * never leaves the server.
 *
 * #1778: the hash is the sealed one, opened under the receipt's household
 * key (a row the backfill has not reached falls back to its plain hash). One
 * that will not open is "cannot verify", never a match, and is not asked
 * about. Matches map back by row id, not by hash.
 */
async function heldAttachmentsOf(
  householdId: string,
  rows: Array<{ id: string; status: string; contentSha256: string | null; contentSha256Sealed: string | null }>,
  metadata?: MetadataCipher,
): Promise<Map<string, AlreadyHeld>> {
  const held = new Map<string, AlreadyHeld>();
  const waiting = rows.filter((row) => row.status === "stored");
  if (waiting.length === 0) return held;
  const cipher = metadata ?? await openMetadataReader(householdId);
  const opened: Array<{ id: string; sha256: string }> = [];
  for (const row of waiting) {
    const hash = openContentHash(cipher, row.id, { plain: row.contentSha256, sealed: row.contentSha256Sealed }, ATTACHMENT_CONTENT_HASH_COLUMN);
    if (hash.ok) opened.push({ id: row.id, sha256: hash.sha256 });
  }
  const bySha = await findHeldDuplicates(householdId, opened.map((row) => row.sha256), null, cipher);
  for (const row of opened) {
    const match = bySha.get(row.sha256);
    if (match) held.set(row.id, match);
  }
  return held;
}

/** Exported for `imap-attachment-preview.ts` (#1155). Answers "active user, or
 * 403" and nothing more: a queue is reached by the user id that owns it, and a
 * role adds no reach either way (#1632). */
export async function privateMailboxUser(userId: string): Promise<{ id: string }> {
  const [user] = await getDb().select({ id: users.id }).from(users)
    .where(and(eq(users.id, userId), isNull(users.disabledAt))).limit(1);
  if (!user) throw new AppError("account_disabled", "This Orbit account cannot read reviewed intake", 403);
  return user;
}

async function hasHouseholdMembership(userId: string, householdId: string): Promise<boolean> {
  const [membership] = await getDb().select({ householdId: memberships.householdId }).from(memberships)
    .innerJoin(households, eq(households.id, memberships.householdId))
    .where(and(eq(memberships.userId, userId), eq(memberships.householdId, householdId), isNull(households.deletionRequestedAt))).limit(1);
  return Boolean(membership);
}

/**
 * Returns only the caller's receipt states; subjects and headers stay
 * private. Since #467 each held attachment is also named — the sanitized
 * original filename, its size and its scanned-clean state — because the
 * sender was the reader themself and the count alone cannot say which
 * document is waiting.
 *
 * The `filed` lane answers the other half: which items this reader's relay
 * has already fed into their orbit. It is keyed on `approvedItemId` and
 * never on the receipt's status, so it survives the receipt's own burn-up —
 * the 45-day expiry sweeper only ever claims a receipt still in review, and
 * an approved one keeps its item link, its approval timestamp and its
 * assigned attachment rows for good.
 */
export async function listImapInbox(userId: string) {
  await privateMailboxUser(userId);
  // The owner's inbox read applies the approval's reclaim rule as the review
  // read does: an `approving` receipt is in the "still reading" lane, which
  // never opens the card, so nothing else would reach an abandoned one.
  await reclaimAbandonedMailboxApproval(getDb(), { userId });
  const filedAt = sql<Date | null>`coalesce(${imapIngestionMessages.approvedAt}, ${imapIngestionMessages.approvalStartedAt})`.mapWith(imapIngestionMessages.approvedAt);
  const [receipts, choices, attachmentRows, filedRows] = await Promise.all([
    getDb().select({
      id: imapIngestionMessages.id,
      status: imapIngestionMessages.status,
      householdId: imapIngestionMessages.householdId,
      draftVersion: imapIngestionMessages.draftVersion,
      proposalEnc: imapIngestionMessages.proposalEnc,
      fieldEvidenceEnc: imapIngestionMessages.fieldEvidenceEnc,
      expiresAt: imapIngestionMessages.expiresAt,
      receivedAt: imapIngestionMessages.receivedAt,
      failureCode: imapIngestionMessages.failureCode,
      hasApprovalOperation: isNotNull(imapIngestionMessages.approvalOperationId),
      hasApprovedItem: isNotNull(imapIngestionMessages.approvedItemId),
      hasApprovalRequest: isNotNull(imapIngestionMessages.approvalRequestEnc),
      heldSenderAddressId: imapIngestionMessages.heldSenderAddressId,
      heldSenderSource: mailInSenderAddresses.source,
      heldSenderVerifiedAt: mailInSenderAddresses.verifiedAt,
      heldSenderCreatedAt: mailInSenderAddresses.createdAt,
      heldSenderExpiresAt: mailInSenderAddresses.verificationExpiresAt,
      attachmentCount: sql<number>`count(${imapIngestionAttachments.id})::int`,
    }).from(imapIngestionMessages)
      .leftJoin(imapIngestionAttachments, eq(imapIngestionAttachments.messageId, imapIngestionMessages.id))
      .leftJoin(mailInSenderAddresses, and(
        eq(mailInSenderAddresses.id, imapIngestionMessages.heldSenderAddressId),
        eq(mailInSenderAddresses.userId, userId),
      ))
      .where(and(eq(imapIngestionMessages.userId, userId), or(inArray(imapIngestionMessages.status, [...reviewLaneStatuses]), heldForSenderOnly)))
      .groupBy(imapIngestionMessages.id, mailInSenderAddresses.id)
      .orderBy(desc(imapIngestionMessages.receivedAt))
      .limit(REVIEW_INBOX_PAGE),
    getDb().select({ id: households.id, name: households.name, currency: households.defaultCurrency })
      .from(memberships).innerJoin(households, eq(households.id, memberships.householdId))
      .where(and(eq(memberships.userId, userId), isNull(households.deletionRequestedAt))).orderBy(asc(households.name)),
    // Named attachments for both lanes in one bounded, user-scoped read: the
    // ones still held for review, and the ones already filed into an item.
    getDb().select({
      id: imapIngestionAttachments.id,
      messageId: imapIngestionAttachments.messageId,
      displayName: imapIngestionAttachments.displayName,
      mediaType: imapIngestionAttachments.mediaType,
      sizeBytes: imapIngestionAttachments.sizeBytes,
      status: imapIngestionAttachments.status,
      purgeFailureCode: imapIngestionAttachments.purgeFailureCode,
      contentSha256: imapIngestionAttachments.contentSha256,
      contentSha256Sealed: imapIngestionAttachments.contentSha256Sealed,
    }).from(imapIngestionAttachments)
      .innerJoin(imapIngestionMessages, eq(imapIngestionMessages.id, imapIngestionAttachments.messageId))
      .where(and(
        eq(imapIngestionMessages.userId, userId),
        or(inArray(imapIngestionMessages.status, [...reviewLaneStatuses]), heldForSenderOnly, isNotNull(imapIngestionMessages.approvedItemId)),
        or(
          inArray(imapIngestionAttachments.status, ["stored", "assigned"]),
          // #1398: a flagged file is named on its card only while the mail is in review.
          and(flaggedAttachment, inArray(imapIngestionMessages.status, [...reviewLaneStatuses])),
        ),
      ))
      // Newest first so that if a very long-lived mailbox ever reaches the
      // bound it is the oldest names that fall off — the same end the
      // receipt and filed pages drop. Each message's own rows are put back
      // into arrival order below, which is what the ordinal counts.
      .orderBy(desc(imapIngestionAttachments.createdAt), desc(imapIngestionAttachments.id))
      .limit(REVIEW_INBOX_ATTACHMENT_PAGE),
    getDb().select({
      itemId: items.id,
      householdId: items.householdId,
      titleEnc: items.titleEnc,
      itemStatus: items.status,
      messageId: imapIngestionMessages.id,
      filedAt,
    }).from(imapIngestionMessages)
      // The item is the authority on which household this belongs to; a
      // receipt whose household no longer matches its item is not filed
      // anywhere the reader can open, so it is simply absent.
      .innerJoin(items, and(eq(items.id, imapIngestionMessages.approvedItemId), eq(items.householdId, imapIngestionMessages.householdId)))
      .where(and(
        eq(imapIngestionMessages.userId, userId),
        isNotNull(imapIngestionMessages.approvedItemId),
        inArray(items.status, ["active", "expired", "cancelled"]),
      ))
      .orderBy(desc(filedAt), desc(imapIngestionMessages.receivedAt))
      .limit(REVIEW_INBOX_PAGE),
  ]);
  const visibleHouseholdIds = new Set(choices.map((choice) => choice.id));
  const attachmentsByMessage = new Map<string, typeof attachmentRows>();
  for (const row of attachmentRows) {
    const existing = attachmentsByMessage.get(row.messageId);
    if (existing) existing.push(row); else attachmentsByMessage.set(row.messageId, [row]);
  }
  for (const rows of attachmentsByMessage.values()) rows.reverse();
  // Tier 1 (ADR-0024): a receipt still without a household reads under the
  // instance key, which is the whole reason that scope exists.
  const metadataReaders = await openReceiptMetadataReaders(receipts.map((receipt) => receipt.householdId));
  const filedReaders = await openMetadataReaders(filedRows.map((row) => row.householdId));
  const now = new Date();
  const senderClockStopped = receipts.some((receipt) => receipt.heldSenderAddressId !== null) ? await senderClockStoppedAt() : null;
  const visibleReceipts = receipts.filter((receipt) => !receipt.householdId || visibleHouseholdIds.has(receipt.householdId)).map((receipt) => ({
    receipt,
    state: heldForSenderCheck(reviewInboxState(inboxStatusOf(receipt), receipt.failureCode, {
      hasApprovalOperation: Boolean(receipt.hasApprovalOperation),
      hasApprovedItem: Boolean(receipt.hasApprovedItem),
      hasApprovalRequest: Boolean(receipt.hasApprovalRequest),
      expiresAt: receipt.expiresAt,
    }), receipt.heldSenderAddressId !== null),
    /* #1650: days before the unchecked address, and the mail held under it,
       goes; null for the sign-in row, which time never removes. */
    senderDaysLeft: receipt.heldSenderAddressId !== null && receipt.heldSenderSource && receipt.heldSenderCreatedAt
      ? senderDaysLeft({ source: receipt.heldSenderSource, verifiedAt: receipt.heldSenderVerifiedAt, createdAt: receipt.heldSenderCreatedAt, verificationExpiresAt: receipt.heldSenderExpiresAt }, senderClockAt(receipt.heldSenderCreatedAt, now, senderClockStopped))
      : null,
  }));
  /* #1437: the inbox draws the review card from this read, so the mark rides
     here as well as on the review read -- only for a receipt the reader can
     approve, under the key of the household it is for. */
  const heldByReceipt = new Map<string, Map<string, AlreadyHeld>>();
  for (const { receipt, state } of visibleReceipts) {
    if (!state.canApprove || !receipt.householdId) continue;
    heldByReceipt.set(receipt.id, await heldAttachmentsOf(
      receipt.householdId, attachmentsByMessage.get(receipt.id) ?? [], metadataReaders.get(receipt.householdId),
    ));
  }
  return {
    receipts: visibleReceipts.map(({ receipt, state, senderDaysLeft: daysLeft }) => {
      const decrypted = readReceiptDraft(metadataReaders.get(receipt.householdId)!, receipt);
      const metadata = state.classification === "ready" || state.classification === "retry"
        ? { ...sanitizeReviewDraftMetadata(decrypted), metadataStatus: decrypted.metadataStatus }
        : { proposal: {}, fieldEvidence: {}, metadataStatus: decrypted.metadataStatus };
      return {
        id: receipt.id,
        status: receipt.status,
        householdId: receipt.householdId,
        draftVersion: receipt.draftVersion,
        expiresAt: receipt.expiresAt,
        receivedAt: receipt.receivedAt,
        attachmentCount: receipt.attachmentCount,
        attachments: orderedAttachments(attachmentsByMessage.get(receipt.id) ?? [], heldByReceipt.get(receipt.id)),
        ...state,
        ...metadata,
        needsSenderCheck: receipt.heldSenderAddressId !== null,
        senderDaysLeft: daysLeft,
      };
    }),
    households: choices,
    // Same household boundary as the receipts above: an item in a household
    // the reader has left, or one scheduled for deletion, is not theirs to
    // see even though their own mail created it.
    filed: filedRows.filter((row) => visibleHouseholdIds.has(row.householdId)).map((row): MailFiledItem => {
      const filedDocuments = (attachmentsByMessage.get(row.messageId) ?? []).filter((attachment) => attachment.status === "assigned");
      // Tier 2 (#963): the item's household owns the title, so it decrypts
      // under that household's key rather than the receipt's, which may be the
      // instance scope. `filedReaders` holds one per household, not one per row.
      const filedTitle = filedReaders.get(row.householdId)!
        .text("items.title", row.itemId, { encrypted: row.titleEnc });
      return {
        itemId: row.itemId,
        householdId: row.householdId,
        title: filedTitle.value ?? "",
        itemStatus: row.itemStatus,
        documentName: filedDocuments.length ? reviewAttachmentDisplayName(filedDocuments[0].displayName, filedDocuments[0].mediaType) : null,
        documentCount: filedDocuments.length,
        filedAt: row.filedAt,
      };
    }),
  };
}

/**
 * Mail held for an unchecked sending address (#1650, owner decision 51) sits
 * where addable mail sits, but cannot be added: its state keeps its lane and
 * loses `canApprove` until the address is checked.
 */
function heldForSenderCheck<T extends { canApprove: boolean }>(state: T, held: boolean): T {
  return held ? { ...state, canApprove: false } : state;
}

/**
 * Mail held for an unchecked address is an envelope-only hold (#1810 item 1,
 * owner answer 22a): filed `held` like a paused member's, nothing fetched. Its
 * card is still the held card where addable mail sits (#1650), so the inbox
 * reads it in that lane, with no draft and no attachments because none exist.
 */
const heldForSenderOnly = and(eq(imapIngestionMessages.status, "held"), isNotNull(imapIngestionMessages.heldSenderAddressId));

function inboxStatusOf(receipt: { status: string; heldSenderAddressId: string | null }): string {
  return receipt.status === "held" && receipt.heldSenderAddressId !== null ? "pending_review" : receipt.status;
}

/** Reads one owned draft only after the selected household has been authorized. */
export async function getImapReview(userId: string, receiptId: string, householdId: string) {
  await privateMailboxUser(userId);
  if (!(await hasHouseholdMembership(userId, householdId))) throw new AppError("inbox_receipt_not_found", "That incoming document is not available", 404);
  // A malformed id must fail the same bounded way an unknown one does,
  // rather than reach the uuid column as text and 500 (#383).
  if (!validUuid(receiptId)) throw new AppError("inbox_receipt_not_found", "That incoming document is not available", 404);
  const readOwned = async () => (await getDb().select({
    id: imapIngestionMessages.id,
    status: imapIngestionMessages.status,
    householdId: imapIngestionMessages.householdId,
    draftVersion: imapIngestionMessages.draftVersion,
    proposalEnc: imapIngestionMessages.proposalEnc,
    fieldEvidenceEnc: imapIngestionMessages.fieldEvidenceEnc,
    expiresAt: imapIngestionMessages.expiresAt,
    receivedAt: imapIngestionMessages.receivedAt,
    failureCode: imapIngestionMessages.failureCode,
    approvalOperationId: imapIngestionMessages.approvalOperationId,
    approvalRequestEnc: imapIngestionMessages.approvalRequestEnc,
    approvalStartedAt: imapIngestionMessages.approvalStartedAt,
    hasApprovedItem: isNotNull(imapIngestionMessages.approvedItemId),
    heldSenderAddressId: imapIngestionMessages.heldSenderAddressId,
  }).from(imapIngestionMessages).where(and(
    eq(imapIngestionMessages.id, receiptId),
    eq(imapIngestionMessages.userId, userId),
    eq(imapIngestionMessages.householdId, householdId),
  )).limit(1))[0];
  let receipt = await readOwned();
  if (!receipt) throw new AppError("inbox_receipt_not_found", "That incoming document is not available", 404);
  // The owner's read applies the approval's reclaim rule too (ADR-0005,
  // #1396), so an abandoned approval that made its item is offered back here.
  if (receipt.status === "approving" && receipt.approvalStartedAt
    && (await reclaimAbandonedMailboxApproval(getDb(), { receiptId: receipt.id })).length > 0) {
    receipt = await readOwned();
    if (!receipt) throw new AppError("inbox_receipt_not_found", "That incoming document is not available", 404);
  }
  const state = heldForSenderCheck(reviewInboxState(inboxStatusOf(receipt), receipt.failureCode, {
    hasApprovalOperation: Boolean(receipt.approvalOperationId),
    hasApprovedItem: Boolean(receipt.hasApprovedItem),
    hasApprovalRequest: receipt.approvalRequestEnc !== null,
    expiresAt: receipt.expiresAt,
  }), receipt.heldSenderAddressId !== null);
  const reader = await openMetadataReader(receipt.householdId);
  const decrypted = readReceiptDraft(reader, receipt);
  const metadata = state.classification === "ready" || state.classification === "retry"
    ? { ...sanitizeReviewDraftMetadata(decrypted), metadataStatus: decrypted.metadataStatus }
    : { proposal: {}, fieldEvidence: {}, metadataStatus: decrypted.metadataStatus };
  if (!state.canApprove) return { receipt: { id: receipt.id, status: receipt.status, householdId, draftVersion: receipt.draftVersion, expiresAt: receipt.expiresAt, receivedAt: receipt.receivedAt, ...state, ...metadata }, sections: [], candidates: [], attachments: [] };

  const [householdSections, householdItems, attachments] = await Promise.all([
    getDb().select({ id: sections.id, name: sections.name }).from(sections)
      .where(and(eq(sections.householdId, householdId), eq(sections.visible, true), isNull(sections.archivedAt))).orderBy(asc(sections.position)),
    // Tier 2 (#963) moved the ordering out of SQL: `items.title` is ciphertext,
    // so ordering by it in the database would order by nothing meaningful. The
    // rows come back in a stable creation order, are decrypted, and are sorted
    // by title in the application — the decrypt-and-scan the tiering decision
    // traded for. The 200 cap stands as the same safety bound it always was;
    // at household scale it is never the thing that decides what is returned.
    getDb().select({ id: items.id, titleEnc: items.titleEnc, providerEnc: items.providerEnc, referenceEnc: items.referenceEnc, subtype: items.subtype })
      .from(items).where(and(eq(items.householdId, householdId), inArray(items.status, ["active", "expired", "cancelled"]))).orderBy(asc(items.createdAt), asc(items.id)).limit(200),
    getDb().select({
      id: imapIngestionAttachments.id,
      displayName: imapIngestionAttachments.displayName,
      mediaType: imapIngestionAttachments.mediaType,
      sizeBytes: imapIngestionAttachments.sizeBytes,
      status: imapIngestionAttachments.status,
      purgeFailureCode: imapIngestionAttachments.purgeFailureCode,
      contentSha256: imapIngestionAttachments.contentSha256,
      contentSha256Sealed: imapIngestionAttachments.contentSha256Sealed,
    })
      .from(imapIngestionAttachments).where(and(eq(imapIngestionAttachments.messageId, receiptId), or(inArray(imapIngestionAttachments.status, ["stored", "assigned"]), flaggedAttachment)))
      .orderBy(asc(imapIngestionAttachments.createdAt), asc(imapIngestionAttachments.id)),
  ]);
  // Candidate matching stays an application-side comparison over decrypted
  // values at household scale (ADR-0024 decision 2): it already reads every
  // item in the household, so the blind index would buy it nothing.
  const householdMetadata = await openMetadataReader(householdId);
  const decryptedItems = householdItems
    .map((item) => ({
      ...item,
      title: householdMetadata.text("items.title", item.id, { encrypted: item.titleEnc }).value ?? "",
      provider: householdMetadata.text("items.provider", item.id, { encrypted: item.providerEnc }).value,
      reference: householdMetadata.text("items.reference", item.id, { encrypted: item.referenceEnc }).value,
    }))
    .sort((left, right) => left.title.localeCompare(right.title));
  const candidates = decryptedItems.flatMap((item) => {
    const reason = findReviewedIntakeCandidateReason(metadata.proposal, item);
    return reason ? [{ itemId: item.id, title: item.title, reason }] : [];
  }).slice(0, 10);
  const approval = pendingApprovalOf(reader, receipt, state.canApprove);
  return {
    receipt: { id: receipt.id, status: receipt.status, householdId, draftVersion: receipt.draftVersion, expiresAt: receipt.expiresAt, receivedAt: receipt.receivedAt, ...state, ...metadata },
    sections: householdSections,
    candidates,
    /* #1437: past the canApprove return above, so a receipt that cannot be approved never carries it. */
    attachments: orderedAttachments(attachments, await heldAttachmentsOf(householdId, attachments, householdMetadata)),
    ...(approval ? { approval } : {}),
  };
}

/**
 * The pending approval pair (ADR-0005, #1396): the key and the request the
 * claim accepted, handed back to the receipt's owner because the browser may
 * not keep them (ADR-0006). Only for a `recoverable` receipt the owner may
 * retry -- the approval-retry branch of `reviewInboxState` -- and only when the
 * stored request reads cleanly; a locked or damaged value is not reported.
 */
function pendingApprovalOf(
  metadata: MetadataCipher,
  receipt: { id: string; status: string; approvalOperationId: string | null; approvalRequestEnc: string | null },
  canApprove: boolean,
): { operationId: string; request: Record<string, unknown> } | undefined {
  if (receipt.status !== "recoverable" || !canApprove || !receipt.approvalOperationId || receipt.approvalRequestEnc === null) return undefined;
  const request = metadata.json("imap_ingestion_messages.approval_request", receipt.id, { encrypted: receipt.approvalRequestEnc });
  if (request.state) return undefined;
  return { operationId: receipt.approvalOperationId, request: request.value };
}

/** Discards a private draft and purges unassigned holding ciphertext idempotently. */
export async function discardImapReviewItem(userId: string, receiptId: string): Promise<void> {
  return discardOnce(userId, receiptId, false);
}

async function discardOnce(userId: string, receiptId: string, reread: boolean): Promise<void> {
  await privateMailboxUser(userId);
  // A malformed id must fail the same bounded way an unknown one does,
  // rather than reach the uuid column as text and 500 (#383).
  if (!validUuid(receiptId)) throw new AppError("inbox_receipt_not_found", "That incoming document is not available", 404);
  const [receipt] = await getDb().select().from(imapIngestionMessages)
    .where(and(eq(imapIngestionMessages.id, receiptId), eq(imapIngestionMessages.userId, userId))).limit(1);
  if (!receipt) throw new AppError("inbox_receipt_not_found", "That incoming document is not available", 404);
  if (receipt.householdId && !(await hasHouseholdMembership(userId, receipt.householdId))) throw new AppError("inbox_receipt_not_found", "That incoming document is not available", 404);
  if (["discarded", "expired"].includes(receipt.status)) return;
  // #1652: a terminal failure holds no staged bytes; removing it just retires the row.
  /* #1681 note 52594: a sender_unsigned, sender_too_large (#1722) or
     sender_dkim_unavailable row keeps its failure code when removed. The
     ingestion cycle keeps deleting its message from the mailbox until the
     delete lands, and the once-a-day notice shared by sender_unsigned and
     sender_too_large still counts the notice it sent for it. */
  /* #1810 item 1: mail held for an unchecked address holds no staged bytes,
     only the envelope; dismissing it retires the row, and proving the address
     afterwards releases nothing. A verify (or verify and resume) may release
     it between the read above and this write: then nothing matches, and the
     row is read once more and handled as it now stands, rather than answered
     as dismissed while it comes back addable a cycle later.
     #1810 L-new-1: a verify while the member is paused leaves the same
     envelope-only hold, held for the pause instead (ADR-0017 decision 2), so
     the dismiss is honoured on any of this member's `held` rows, marker or
     not; only a verify that released it to `processing` reaches the reread. */
  if (receipt.status === "held") {
    const dismissed = await getDb().update(imapIngestionMessages)
      .set({ status: "discarded", receiptStatus: "cancelled", discardedAt: new Date(), updatedAt: new Date(), ...clearedReviewDraftMetadata })
      .where(and(eq(imapIngestionMessages.id, receipt.id), eq(imapIngestionMessages.userId, userId), eq(imapIngestionMessages.status, "held")))
      .returning({ id: imapIngestionMessages.id });
    if (dismissed.length > 0) return;
    if (reread) throw new AppError("staging_cleanup_busy", "The incoming document is already being cleaned up; retry discard", 409);
    return discardOnce(userId, receiptId, true);
  }
  if (isRemovableTerminalFailure(receipt.status, receipt.failureCode)) {
    const keptCode = receipt.failureCode === "sender_unsigned" || receipt.failureCode === "sender_too_large" || receipt.failureCode === "sender_dkim_unavailable" ? receipt.failureCode : null;
    await getDb().update(imapIngestionMessages)
      .set({ status: "discarded", receiptStatus: "cancelled", failureCode: keptCode, discardedAt: new Date(), updatedAt: new Date(), ...clearedReviewDraftMetadata })
      .where(and(eq(imapIngestionMessages.id, receipt.id), eq(imapIngestionMessages.userId, userId), eq(imapIngestionMessages.status, "failed")));
    return;
  }

  const cleanupToken = randomUUID();
  const now = new Date();
  const claimed = await getDb().transaction(async (transaction) => {
    const [current] = await transaction.select({ id: imapIngestionMessages.id, status: imapIngestionMessages.status, lockedAt: imapIngestionMessages.attachmentProcessingLockedAt }).from(imapIngestionMessages)
      .where(and(
        eq(imapIngestionMessages.id, receipt.id),
        eq(imapIngestionMessages.userId, userId),
        inArray(imapIngestionMessages.status, ["pending_review", "recoverable"]),
      )).for("update").limit(1);
    if (!current || (current.lockedAt && current.lockedAt.getTime() > now.getTime() - 10 * 60_000)) return false;
    const [changed] = await transaction.update(imapIngestionMessages).set({ status: "recoverable", receiptStatus: "pending", failureCode: "staging_purge_pending", attachmentProcessingLockedAt: now, attachmentProcessingLeaseToken: cleanupToken, attachmentProcessingNextAttemptAt: null, updatedAt: now })
      .where(and(eq(imapIngestionMessages.id, receipt.id), eq(imapIngestionMessages.status, current.status))).returning({ id: imapIngestionMessages.id });
    if (!changed) return false;
    await transaction.update(imapIngestionAttachments).set({ purgePending: true, purgeFailureCode: null, updatedAt: now }).where(and(
      eq(imapIngestionAttachments.messageId, receipt.id),
      or(eq(imapIngestionAttachments.status, "stored"), eq(imapIngestionAttachments.status, "assigned")),
    ));
    await transaction.update(imapIngestionStagingObjects).set({ status: "purge_pending", purgeFailureCode: null, updatedAt: now }).where(eq(imapIngestionStagingObjects.messageId, receipt.id));
    return true;
  });
  if (!claimed) {
    const [latest] = await getDb().select({ status: imapIngestionMessages.status }).from(imapIngestionMessages).where(eq(imapIngestionMessages.id, receipt.id)).limit(1);
    if (latest && ["discarded", "expired"].includes(latest.status)) return;
    throw new AppError("staging_cleanup_busy", "The incoming document is already being cleaned up; retry discard", 409);
  }

  // #1398: a flagged file's copy goes as the mail leaves review; if this
  // fails, storage reconciliation's orphan sweep takes it (the row is rejected).
  await purgeFlaggedCopies(getDb(), receipt.id).catch(() => undefined);

  const assigned =await getDb().select({ documentId: imapIngestionAttachments.assignedDocumentId }).from(imapIngestionAttachments).where(and(
    eq(imapIngestionAttachments.messageId, receipt.id),
    eq(imapIngestionAttachments.status, "assigned"),
  ));
  for (const attachment of assigned) if (attachment.documentId) await requestDocumentDeletion(userId, attachment.documentId).catch((error: unknown) => {
    if (error instanceof AppError && error.code === "document_not_found") return;
    throw error;
  });

  const held = await getDb().select().from(imapIngestionAttachments).where(and(
    eq(imapIngestionAttachments.messageId, receipt.id),
    inArray(imapIngestionAttachments.status, ["stored", "assigned"]),
    eq(imapIngestionAttachments.purgePending, true),
  ));
  const stagingObjects = await getDb().select({ storageKey: imapIngestionStagingObjects.storageKey }).from(imapIngestionStagingObjects).where(and(eq(imapIngestionStagingObjects.messageId, receipt.id), eq(imapIngestionStagingObjects.status, "purge_pending")));
  const keys = [...new Set([...held.map((attachment) => attachment.storageKey), ...stagingObjects.map((object) => object.storageKey)])];
  let fenced = false;
  for (const storageKey of keys) {
    try {
      await purgeHeldImapAttachment(storageKey);
      const applied = await getDb().transaction(async (transaction) => {
        const [current] = await transaction.select({ id: imapIngestionMessages.id }).from(imapIngestionMessages)
          .where(and(eq(imapIngestionMessages.id, receipt.id), eq(imapIngestionMessages.status, "recoverable"), eq(imapIngestionMessages.attachmentProcessingLeaseToken, cleanupToken))).for("update").limit(1);
        if (!current) return false;
        await transaction.update(imapIngestionAttachments).set({ status: "rejected", purgePending: false, purgeFailureCode: null, updatedAt: now })
          .where(and(eq(imapIngestionAttachments.messageId, receipt.id), eq(imapIngestionAttachments.storageKey, storageKey), inArray(imapIngestionAttachments.status, ["stored", "assigned"]), eq(imapIngestionAttachments.purgePending, true)));
        await transaction.delete(imapIngestionStagingObjects).where(and(eq(imapIngestionStagingObjects.messageId, receipt.id), eq(imapIngestionStagingObjects.storageKey, storageKey), eq(imapIngestionStagingObjects.status, "purge_pending")));
        return true;
      });
      if (!applied) { fenced = true; break; }
    } catch {
      await getDb().transaction(async (transaction) => {
        const [current] = await transaction.select({ id: imapIngestionMessages.id }).from(imapIngestionMessages)
          .where(and(eq(imapIngestionMessages.id, receipt.id), eq(imapIngestionMessages.status, "recoverable"), eq(imapIngestionMessages.attachmentProcessingLeaseToken, cleanupToken))).for("update").limit(1);
        if (!current) return;
        await flagStagingPurgeFailed(transaction, and(eq(imapIngestionAttachments.messageId, receipt.id), eq(imapIngestionAttachments.storageKey, storageKey), eq(imapIngestionAttachments.purgePending, true)), now);
        await transaction.update(imapIngestionStagingObjects).set({ status: "purge_pending", purgeAttempts: sql`${imapIngestionStagingObjects.purgeAttempts} + 1`, purgeFailureCode: "staging_purge_failed", updatedAt: now })
          .where(and(eq(imapIngestionStagingObjects.messageId, receipt.id), eq(imapIngestionStagingObjects.storageKey, storageKey), eq(imapIngestionStagingObjects.status, "purge_pending")));
        await transaction.update(imapIngestionMessages).set({ status: "recoverable", failureCode: "discard_purge_failed", attachmentProcessingLockedAt: null, attachmentProcessingLeaseToken: null, updatedAt: now })
          .where(and(eq(imapIngestionMessages.id, receipt.id), eq(imapIngestionMessages.attachmentProcessingLeaseToken, cleanupToken)));
      });
      throw new AppError("staging_purge_failed", "The private staged file could not be purged; retry discard", 503);
    }
  }
  if (fenced) return;
  const completed = await getDb().transaction(async (transaction) => {
    const [current] = await transaction.select({ id: imapIngestionMessages.id, householdId: imapIngestionMessages.householdId }).from(imapIngestionMessages)
      .where(and(eq(imapIngestionMessages.id, receipt.id), eq(imapIngestionMessages.status, "recoverable"), eq(imapIngestionMessages.attachmentProcessingLeaseToken, cleanupToken))).for("update").limit(1);
    if (!current) return false;
    await transaction.update(imapIngestionMessages).set({ status: "discarded", receiptStatus: "cancelled", failureCode: null, discardedAt: now, attachmentProcessingLockedAt: null, attachmentProcessingLeaseToken: null, updatedAt: now, ...clearedReviewDraftMetadata })
      .where(and(eq(imapIngestionMessages.id, receipt.id), eq(imapIngestionMessages.attachmentProcessingLeaseToken, cleanupToken)));
    // #1398: the review ended here, so its "could not add" notice ends with it.
    await endApprovalNotices(transaction, current);
    return true;
  });
  if (!completed) throw new AppError("staging_cleanup_busy", "The incoming document changed while it was being discarded; retry discard", 409);
}

/** Every status the retention sweep still considers live, i.e. not yet expired, discarded or approved. */
const RETENTION_LIVE_STATUSES = ["pending_review", "recoverable", "processing", "held"] as const;

/**
 * Keeps `metadata_key_outages` in step with `metadataCryptoAvailable()` and
 * reports whether the key is available right now. Called once at the top of
 * every purge cycle, before anything is expired (#964, owner ruling
 * 2026-09-10): a locked receipt was never available to be ignored, so the
 * 45-day retention clock must not run while the key is away. The caller
 * (`purgeExpiredImapStaging`) uses the return value to drop the clock arm
 * from its sweep, not to skip the sweep outright -- purging a disabled
 * member's mail and giving up on an exhausted attachment pipeline are both
 * unconditional obligations, not clock-based, and neither reads the
 * metadata key, so neither needs to wait for it.
 *
 * - Key down, no open window: opens one and reports unavailable.
 * - Key down, window already open: reports unavailable; nothing else to do.
 * - Key up, window open: closes it, then credits every still-live receipt's
 *   `expires_at` by the slice of the outage it actually existed for --
 *   `ended_at - GREATEST(outage started_at, its own received_at)` -- so a
 *   receipt that arrived mid-outage is credited only from its own arrival,
 *   never from before it existed. Receipts that arrived after the outage
 *   closed are excluded outright (`received_at < ended_at`), which also
 *   keeps the credit from ever going negative. A receipt whose `expires_at`
 *   had already passed *before* the outage even began is still credited the
 *   full outage, which can push a deadline that had already run out back
 *   into the future -- left deliberately: erring toward keeping a receipt
 *   alive is the right way to err here.
 * - Key up, no open window: today's behaviour, unchanged.
 *
 * `started_at`/`ended_at` are only as precise as this polling cycle -- a few
 * minutes of slack against the member is accepted (owner ruling, #964).
 */
async function syncMetadataKeyOutageWindow(now: Date): Promise<boolean> {
  const available = metadataCryptoAvailable();
  const db = getDb();
  if (!available) {
    await db.insert(metadataKeyOutages).values({ status: "open", startedAt: now }).onConflictDoNothing();
    return false;
  }
  await db.transaction(async (transaction) => {
    const [open] = await transaction.select({ id: metadataKeyOutages.id, startedAt: metadataKeyOutages.startedAt })
      .from(metadataKeyOutages).where(eq(metadataKeyOutages.status, "open")).for("update").limit(1);
    if (!open) return;
    const endedAt = now;
    const [closed] = await transaction.update(metadataKeyOutages).set({ status: "closed", endedAt, updatedAt: now })
      .where(and(eq(metadataKeyOutages.id, open.id), eq(metadataKeyOutages.status, "open")))
      .returning({ id: metadataKeyOutages.id, startedAt: metadataKeyOutages.startedAt });
    if (!closed) return;
    // Bound as ISO strings, not raw Date objects: the driver's text-format
    // bind path does not accept a bare Date the way a plain query parameter
    // does, so every other date-bearing raw `sql` fragment in this module
    // (materializeNotifications in imap-receipt-worker.ts) does the same.
    const endedAtIso = endedAt.toISOString();
    const outageStartedAtIso = closed.startedAt.toISOString();
    await transaction.update(imapIngestionMessages).set({
      expiresAt: sql`${imapIngestionMessages.expiresAt} + (${endedAtIso}::timestamptz - GREATEST(${outageStartedAtIso}::timestamptz, ${imapIngestionMessages.receivedAt}))`,
      updatedAt: now,
    }).where(and(
      inArray(imapIngestionMessages.status, RETENTION_LIVE_STATUSES),
      lt(imapIngestionMessages.receivedAt, endedAt),
    ));
    /* #1823 A-S2: an unchecked extra sending address's 14 days (and its 15-day
       cap) run from `created_at`, so the same credit moves that column
       forward by the slice of the outage the row existed for. */
    await transaction.update(mailInSenderAddresses).set({
      createdAt: sql`${mailInSenderAddresses.createdAt} + (${endedAtIso}::timestamptz - GREATEST(${outageStartedAtIso}::timestamptz, ${mailInSenderAddresses.createdAt}))`,
      updatedAt: now,
    }).where(and(
      eq(mailInSenderAddresses.source, "manual"),
      isNull(mailInSenderAddresses.verifiedAt),
      lt(mailInSenderAddresses.createdAt, endedAt),
    ));
  });
  return true;
}

/** Expires bounded batches of private drafts only after their ciphertext is purged. */
export async function purgeExpiredImapStaging(now = new Date(), limit = 25): Promise<void> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("IMAP staging purge limit is invalid");
  const metadataKeyAvailable = await syncMetadataKeyOutageWindow(now);
  /* Unchecked extra sending addresses past their 14 days go first (#1650,
     owner decision 51), so the mail held under them is purged in this pass.
     Not while the metadata key is away: the clock stops then (#964, #1823 A-S2). */
  if (metadataKeyAvailable) await sweepUncheckedSenderAddresses(now);
  for (let processed = 0; processed < limit; processed += 1) {
    const claim = await getDb().transaction(async (transaction) => {
      const [candidate] = await transaction.select({
        id: imapIngestionMessages.id,
        status: imapIngestionMessages.status,
        failureCode: imapIngestionMessages.failureCode,
        disabledAt: users.disabledAt,
      }).from(imapIngestionMessages).leftJoin(users, eq(users.id, imapIngestionMessages.userId)).where(and(
        /* `held` expires on the ordinary schedule like anything else that
           arrived (ADR-0017 slice 5): a member who pauses and never comes back
           does not accumulate mail forever, and after it expires the message
           lives only in the provider mailbox. */
        inArray(imapIngestionMessages.status, RETENTION_LIVE_STATUSES),
        /* The clock arm (#964) drops out while the metadata key is away: a
           locked receipt's 45-day countdown does not run, so it must not be
           part of why a row is picked up here. The other two arms purge
           ciphertext without ever reading it, so a key outage does not
           suspend them: a disabled member's staged mail is a standing
           retention obligation, not a countdown, and an exhausted attachment
           pipeline has already given up regardless of age. */
        or(
          ...(metadataKeyAvailable ? [lt(imapIngestionMessages.expiresAt, now)] : []),
          isNotNull(users.disabledAt),
          and(eq(imapIngestionMessages.status, "recoverable"), eq(imapIngestionMessages.failureCode, "attachment_processing_exhausted")),
        ),
        or(isNull(imapIngestionMessages.attachmentProcessingLockedAt), lt(imapIngestionMessages.attachmentProcessingLockedAt, new Date(now.getTime() - 10 * 60_000))),
        or(isNull(imapIngestionMessages.attachmentProcessingNextAttemptAt), lte(imapIngestionMessages.attachmentProcessingNextAttemptAt, now)),
      )).orderBy(asc(imapIngestionMessages.expiresAt)).limit(1);
      if (!candidate) return undefined;
      const token = randomUUID();
      const [claimed] = await transaction.update(imapIngestionMessages).set({
        status: "recoverable",
        receiptStatus: "pending",
        failureCode: "staging_expiry_pending",
        attachmentProcessingLockedAt: now,
        attachmentProcessingLeaseToken: token,
        attachmentProcessingNextAttemptAt: null,
        updatedAt: now,
      }).where(and(eq(imapIngestionMessages.id, candidate.id), inArray(imapIngestionMessages.status, RETENTION_LIVE_STATUSES), or(isNull(imapIngestionMessages.attachmentProcessingLockedAt), lt(imapIngestionMessages.attachmentProcessingLockedAt, new Date(now.getTime() - 10 * 60_000))), or(isNull(imapIngestionMessages.attachmentProcessingNextAttemptAt), lte(imapIngestionMessages.attachmentProcessingNextAttemptAt, now)))).returning({ id: imapIngestionMessages.id, token: imapIngestionMessages.attachmentProcessingLeaseToken });
      if (!claimed?.token) return undefined;
      await transaction.update(imapIngestionAttachments).set({ purgePending: true, purgeFailureCode: null, updatedAt: now }).where(and(
        eq(imapIngestionAttachments.messageId, candidate.id),
        or(
          eq(imapIngestionAttachments.status, "stored"),
          and(eq(imapIngestionAttachments.status, "assigned"), eq(imapIngestionAttachments.purgePending, true)),
        ),
      ));
      await transaction.update(imapIngestionStagingObjects).set({ status: "purge_pending", purgeFailureCode: null, updatedAt: now })
        .where(eq(imapIngestionStagingObjects.messageId, candidate.id));
      return { id: claimed.id, token: claimed.token, terminalFailure: candidate.failureCode === "attachment_processing_exhausted", disabled: Boolean(candidate.disabledAt) };
    });
    if (!claim) break;
    // #1398: a flagged file's copy goes as the mail leaves review; the orphan sweep takes any this misses.
    await purgeFlaggedCopies(getDb(), claim.id).catch(() => undefined);
    const attachments = await getDb().select({ id: imapIngestionAttachments.id, storageKey: imapIngestionAttachments.storageKey, status: imapIngestionAttachments.status })
      .from(imapIngestionAttachments).where(and(
        eq(imapIngestionAttachments.messageId, claim.id),
        or(
          eq(imapIngestionAttachments.status, "stored"),
          and(eq(imapIngestionAttachments.status, "assigned"), eq(imapIngestionAttachments.purgePending, true)),
        ),
      ));
    const stagingObjects = await getDb().select({ storageKey: imapIngestionStagingObjects.storageKey })
      .from(imapIngestionStagingObjects).where(eq(imapIngestionStagingObjects.messageId, claim.id));
    const attachmentKeys = new Set(attachments.map((attachment) => attachment.storageKey));
    let failed = false;
    let fenced = false;
    for (const attachment of attachments) {
      try {
        await purgeHeldImapAttachment(attachment.storageKey);
        const applied = await getDb().transaction(async (transaction) => {
          const [current] = await transaction.select({ id: imapIngestionMessages.id }).from(imapIngestionMessages)
            .where(and(eq(imapIngestionMessages.id, claim.id), eq(imapIngestionMessages.status, "recoverable"), eq(imapIngestionMessages.attachmentProcessingLeaseToken, claim.token))).for("update").limit(1);
          if (!current) return false;
          if (attachment.status === "stored") {
            await transaction.update(imapIngestionAttachments).set({ status: "rejected", purgePending: false, purgeFailureCode: null, updatedAt: now })
              .where(and(eq(imapIngestionAttachments.id, attachment.id), eq(imapIngestionAttachments.status, "stored"), eq(imapIngestionAttachments.purgePending, true)));
          } else {
            await transaction.update(imapIngestionAttachments).set({ purgePending: false, purgeFailureCode: null, updatedAt: now })
              .where(and(eq(imapIngestionAttachments.id, attachment.id), eq(imapIngestionAttachments.status, "assigned"), eq(imapIngestionAttachments.purgePending, true)));
          }
          await transaction.delete(imapIngestionStagingObjects).where(and(eq(imapIngestionStagingObjects.messageId, claim.id), eq(imapIngestionStagingObjects.storageKey, attachment.storageKey), eq(imapIngestionStagingObjects.status, "purge_pending")));
          return true;
        });
        if (!applied) { fenced = true; break; }
      } catch {
        failed = true;
        await getDb().transaction(async (transaction) => {
          const [current] = await transaction.select({ id: imapIngestionMessages.id }).from(imapIngestionMessages)
            .where(and(eq(imapIngestionMessages.id, claim.id), eq(imapIngestionMessages.status, "recoverable"), eq(imapIngestionMessages.attachmentProcessingLeaseToken, claim.token))).for("update").limit(1);
          if (!current) return;
          await flagStagingPurgeFailed(transaction, and(eq(imapIngestionAttachments.id, attachment.id), eq(imapIngestionAttachments.purgePending, true)), now);
          await transaction.update(imapIngestionStagingObjects).set({ purgeAttempts: sql`${imapIngestionStagingObjects.purgeAttempts} + 1`, purgeFailureCode: "staging_purge_failed", updatedAt: now })
            .where(and(eq(imapIngestionStagingObjects.messageId, claim.id), eq(imapIngestionStagingObjects.storageKey, attachment.storageKey), eq(imapIngestionStagingObjects.status, "purge_pending")));
        });
      }
    }
    for (const object of stagingObjects) {
      if (fenced) break;
      if (attachmentKeys.has(object.storageKey)) continue;
      try {
        await purgeHeldImapAttachment(object.storageKey);
        const applied = await getDb().transaction(async (transaction) => {
          const [current] = await transaction.select({ id: imapIngestionMessages.id }).from(imapIngestionMessages)
            .where(and(eq(imapIngestionMessages.id, claim.id), eq(imapIngestionMessages.status, "recoverable"), eq(imapIngestionMessages.attachmentProcessingLeaseToken, claim.token))).for("update").limit(1);
          if (!current) return false;
          await transaction.delete(imapIngestionStagingObjects).where(and(eq(imapIngestionStagingObjects.messageId, claim.id), eq(imapIngestionStagingObjects.storageKey, object.storageKey), eq(imapIngestionStagingObjects.status, "purge_pending")));
          return true;
        });
        if (!applied) { fenced = true; break; }
      } catch {
        failed = true;
        await getDb().transaction(async (transaction) => {
          const [current] = await transaction.select({ id: imapIngestionMessages.id }).from(imapIngestionMessages)
            .where(and(eq(imapIngestionMessages.id, claim.id), eq(imapIngestionMessages.status, "recoverable"), eq(imapIngestionMessages.attachmentProcessingLeaseToken, claim.token))).for("update").limit(1);
          if (!current) return;
          await transaction.update(imapIngestionStagingObjects).set({ purgeAttempts: sql`${imapIngestionStagingObjects.purgeAttempts} + 1`, purgeFailureCode: "staging_purge_failed", updatedAt: now })
            .where(and(eq(imapIngestionStagingObjects.messageId, claim.id), eq(imapIngestionStagingObjects.storageKey, object.storageKey), eq(imapIngestionStagingObjects.status, "purge_pending")));
        });
      }
    }
    if (fenced) continue;
    await getDb().transaction(async (transaction) => {
      const [ended] = await transaction.update(imapIngestionMessages).set({
        status: failed ? "recoverable" : claim.terminalFailure ? "failed" : "expired",
        receiptStatus: failed ? "pending" : claim.terminalFailure || claim.disabled ? "cancelled" : "pending",
        expiredAt: failed ? null : now,
        failureCode: failed ? (claim.terminalFailure ? "attachment_processing_exhausted" : "staging_purge_failed") : claim.terminalFailure ? "attachment_processing_exhausted" : claim.disabled ? "account_disabled" : null,
        attachmentProcessingLockedAt: null,
        attachmentProcessingLeaseToken: null,
        attachmentProcessingNextAttemptAt: failed ? new Date(now.getTime() + IMAP_STAGING_PURGE_RETRY_DELAY_MS) : null,
        updatedAt: now,
        // This attempt at purging is itself still retryable when `failed`: the
        // review has not actually ended yet, so its draft stays put. Reaching
        // "expired" or the terminal "failed" state is the review ending.
        ...(failed ? {} : clearedReviewDraftMetadata),
      }).where(and(eq(imapIngestionMessages.id, claim.id), eq(imapIngestionMessages.attachmentProcessingLeaseToken, claim.token)))
        .returning({ id: imapIngestionMessages.id, householdId: imapIngestionMessages.householdId });
      // #1398: expiry ends the review, so its "could not add" notice ends with it.
      if (ended && !failed) await endApprovalNotices(transaction, ended);
    });
  }
}

export async function assignImapReceiptHousehold(userId: string, receiptId: string, householdId: string): Promise<{ receiptId: string }> {
  await privateMailboxUser(userId);
  // A malformed id must fail the same bounded way an unknown one does,
  // rather than reach the uuid column as text and 500 (#383).
  if (!validUuid(receiptId)) throw new AppError("inbox_receipt_not_found", "That incoming document is not available", 404);
  const changed = await getDb().transaction(async (transaction) => {
    const [membership] = await transaction.select({ householdId: memberships.householdId }).from(memberships).innerJoin(households, eq(households.id, memberships.householdId))
      .where(and(eq(memberships.userId, userId), eq(memberships.householdId, householdId), isNull(households.deletionRequestedAt))).limit(1);
    if (!membership) throw new AppError("household_not_found", "That household is not available", 404);
    /* Held for an unchecked sending address (#1650): nothing is added to
       Orbit until the address is checked, whatever state the receipt is in. */
    const [held] = await transaction.select({ id: imapIngestionMessages.id }).from(imapIngestionMessages).where(and(
      eq(imapIngestionMessages.id, receiptId),
      eq(imapIngestionMessages.userId, userId),
      isNotNull(imapIngestionMessages.heldSenderAddressId),
    )).limit(1);
    if (held) throw new AppError("sender_unchecked", SENDER_ADDRESS_WORDS.unchecked, 409);
    const owned = and(
      eq(imapIngestionMessages.id, receiptId),
      eq(imapIngestionMessages.userId, userId),
      eq(imapIngestionMessages.status, "pending_review"),
      isNull(imapIngestionMessages.heldSenderAddressId),
    );
    const [current] = await transaction.select({
      id: imapIngestionMessages.id,
      householdId: imapIngestionMessages.householdId,
      proposalEnc: imapIngestionMessages.proposalEnc,
      fieldEvidenceEnc: imapIngestionMessages.fieldEvidenceEnc,
    }).from(imapIngestionMessages).where(owned).for("update").limit(1);
    if (!current) return undefined;
    /* Tier 1 (ADR-0024 decision 1): which DEK encrypted a receipt's draft is
       decided by its household, and this statement is what changes that
       household. So the values move keys in the same transaction — from the
       instance DEK, or from a previous household's — or they would become
       unreadable the instant the column changed. A field that will not
       decrypt is left exactly as it is: rewriting it would erase the evidence
       of damage and put an empty draft in its place. The held attachments'
       sealed hashes move with it (#1778). The row lock above orders this
       against the attachment-hash backfill, which seals under the household
       it reads. */
    await rekeyReceiptAttachmentHashes(current, householdId, transaction);
    const [row] = await transaction.update(imapIngestionMessages).set({
      householdId,
      ...await rekeyReceiptDraft(current, householdId, transaction),
      updatedAt: new Date(),
    }).where(owned).returning({ id: imapIngestionMessages.id });
    /* #1398: a notice is keyed and filed under the household it was queued in;
       moving the receipt ends it (the member has the receipt open in review). */
    if (row && current.householdId !== householdId) await endApprovalNotices(transaction, current);
    return row;
  });
  if (!changed) throw new AppError("inbox_receipt_not_found", "That incoming document is not available", 404);
  return { receiptId: changed.id };
}
