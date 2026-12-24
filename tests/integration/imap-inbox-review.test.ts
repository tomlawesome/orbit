import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { getDb } from "@/db";
import { imapIngestionAttachments, imapIngestionMessages, items } from "@/db/schema";
import { eq } from "drizzle-orm";
import { assignImapReceiptHousehold, discardImapReviewItem, getImapReview, listImapInbox } from "@/server/mail-in/imap-inbox";
import { scanAndHoldImapAttachment, setImapHoldingPurgeImplementationForTests } from "@/server/mail-in/imap-attachment-holding";
import { approveReviewedIntake } from "@/server/reviewed-intake";
import { requestHouseholdDeletion } from "@/server/household-lifecycle";
import { requireMetadataWriter } from "@/server/metadata/fields";
import { cleanupIntegrationEnvironment, createIntegrationFixture, encryptedItemColumns, encryptedReceiptDraft } from "./support/fixtures";
import { callRoute, callRouteForSession, loadRoute } from "./support/request-event";
import { syntheticPdf } from "../support/synthetic-documents";
import { sealedHash } from "./support/imap-attachment-seed";

const { GET: getReceipt } = await loadRoute("imap-inbox/[receiptId]");
const { GET: getInbox } = await loadRoute("imap-inbox");

// The first two cases below never call fixture.cleanup() (#593); this
// backstop, matching the rest of the suite, deletes whatever they left
// behind at file end.
afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

describe("authenticated mailbox review read boundary", () => {
  it("bounds a malformed receipt id to 404 instead of a driver-error 500 (#383)", async () => {
    const fixture = await createIntegrationFixture("imap-review-malformed-id");
    const malformedId = "not-a-uuid";
    await expect(getImapReview(fixture.users.member.id, malformedId, fixture.household.id))
      .rejects.toMatchObject({ code: "inbox_receipt_not_found" });
    await expect(discardImapReviewItem(fixture.users.member.id, malformedId))
      .rejects.toMatchObject({ code: "inbox_receipt_not_found" });
    await expect(assignImapReceiptHousehold(fixture.users.member.id, malformedId, fixture.household.id))
      .rejects.toMatchObject({ code: "inbox_receipt_not_found" });
  });

  it("does not disclose a receipt to signed-out or cross-user callers", async () => {
    const fixture = await createIntegrationFixture("imap-review-route-auth");
    const member = await fixture.session("member");
    const outsider = await fixture.session("outsider");
    const reviewReceiptId = crypto.randomUUID();
    const [receipt] = await getDb().insert(imapIngestionMessages).values({
      id: reviewReceiptId, mailbox: "private", mailboxUidValidity: "review", mailboxUid: 101,
      recipientAliasSha256: "review-alias",
      userId: member.userId, status: "pending_review", householdId: fixture.household.id,
      ...await encryptedReceiptDraft(fixture.household.id, reviewReceiptId, { proposal: { title: "Private proposal", provider: "Private provider" } }),
      expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "pending",
    }).returning({ id: imapIngestionMessages.id });
    const privateAttachmentId = crypto.randomUUID();
    await getDb().insert(imapIngestionAttachments).values({
      id: privateAttachmentId, messageId: receipt.id, displayName: "private.pdf", mediaType: "application/pdf", sizeBytes: 12,
      ...await sealedHash(receipt.id, privateAttachmentId, crypto.randomUUID().replaceAll("-", "")), storageKey: `review/${crypto.randomUUID()}`,
      ciphertextSize: 20, envelopeVersion: 1, contentIv: "iv", contentAuthTag: "tag", wrappedDek: "dek",
      wrapIv: "wrap-iv", wrapAuthTag: "wrap-tag", keyId: "key", status: "stored",
    });
    const url = "http://127.0.0.1:3000/api/imap-inbox";
    expect((await callRoute(getInbox, { url })).status).toBe(401);
    const memberInbox = await callRouteForSession(getInbox, member, { url });
    expect((await memberInbox.json()).receipts).toHaveLength(1);
    const peerInbox = await callRouteForSession(getInbox, await fixture.session("owner"), { url });
    expect((await peerInbox.json()).receipts).toHaveLength(0);
    const adminInbox = await callRouteForSession(getInbox, await fixture.session("admin"), { url });
    expect((await adminInbox.json()).receipts).toHaveLength(0);
    const disabled = await fixture.session("disabled");
    await fixture.disableUser("disabled");
    expect((await callRouteForSession(getInbox, disabled, { url })).status).toBe(401);
    const hidden = await callRouteForSession(getReceipt, outsider, {
      url: `${url}/${receipt.id}?householdId=${fixture.household.id}`,
      params: { receiptId: receipt.id },
    });
    expect(hidden.status).toBe(404);
    await fixture.cleanup();
  });

  /*
   * Regression for the gap that let orbit#858's e2e run hang for two minutes:
   * mail-in-attribution.test.ts proves an unattributed or held message gets
   * that status, but nothing tied that status to what the review lane
   * actually shows. `v19-mail-collection.spec.ts` (#459) found the gap by
   * polling `/api/imap-inbox` against a message that could only ever reach
   * "unattributed" — and it never appeared, because `reviewLaneStatuses`
   * (src/server/mail-in/imap-inbox.ts:34) never included it. This is the
   * unit of behaviour an e2e timeout is a very expensive way to discover.
   */
  it("never lists an unattributed or held message, even though a receipt row exists (ADR-0017 slices 4-5)", async () => {
    const fixture = await createIntegrationFixture("imap-review-unlisted-statuses");
    const member = await fixture.session("member");
    const shared = {
      mailbox: "private",
      recipientAliasSha256: "unlisted-alias", userId: member.userId,
      expiresAt: new Date(Date.now() + 86_400_000),
    };
    await getDb().insert(imapIngestionMessages).values([
      { ...shared, mailboxUidValidity: "unlisted-1", mailboxUid: 201, status: "unattributed", failureCode: "sender_unverified", receiptStatus: "cancelled" },
      { ...shared, mailboxUidValidity: "unlisted-2", mailboxUid: 202, status: "held", receiptStatus: "cancelled" },
    ]);
    const visibleId = crypto.randomUUID();
    const [visible] = await getDb().insert(imapIngestionMessages).values({
      ...shared, id: visibleId, mailboxUidValidity: "unlisted-3", mailboxUid: 203, status: "pending_review",
      receiptStatus: "processing", householdId: fixture.household.id,
      ...await encryptedReceiptDraft(fixture.household.id, visibleId, { proposal: { title: "The one that should show" } }),
    }).returning({ id: imapIngestionMessages.id });

    const url = "http://127.0.0.1:3000/api/imap-inbox";
    const inbox = await callRouteForSession(getInbox, member, { url });
    const receipts = (await inbox.json()).receipts as Array<{ id: string; message: string; canApprove: boolean }>;
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ id: visible.id, canApprove: true, message: "Ready for your review." });
    await fixture.cleanup();
  });

  it("requires a selected household and redacts mail and storage metadata", async () => {
    const fixture = await createIntegrationFixture("imap-review-route-safe");
    const member = await fixture.session("member");
    await getDb().update(items).set({ providerEnc: (await requireMetadataWriter(fixture.secondHousehold.id)).encryptText("items.provider", fixture.secondItem.id, "Shared provider") }).where(eq(items.id, fixture.secondItem.id));
    const candidateId = randomUUID();
    const [selectedCandidate] = await getDb().insert(items).values({
      id: candidateId, householdId: fixture.household.id, sectionId: fixture.section.id,
      ...await encryptedItemColumns(fixture.household.id, candidateId, { title: "Other household record", provider: "Shared provider" }), currency: "GBP",
    }).returning({ id: items.id });
    const safeReceiptId = randomUUID();
    const [receipt] = await getDb().insert(imapIngestionMessages).values({
      id: safeReceiptId, mailbox: "private", mailboxUidValidity: "safe", mailboxUid: 102,
      recipientAliasSha256: "safe-alias",
      userId: member.userId, status: "pending_review", householdId: fixture.household.id,
      ...await encryptedReceiptDraft(fixture.household.id, safeReceiptId, {
        proposal: { title: "Safe title", provider: "Shared provider", sender: "must-not-appear", filename: "must-not-appear.pdf" },
        fieldEvidence: { title: { source: "parser", confidence: "medium" } },
      }),
      expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "pending",
    }).returning({ id: imapIngestionMessages.id });
    const firstAttachmentId = randomUUID();
    const secondAttachmentId = randomUUID();
    await getDb().insert(imapIngestionAttachments).values([
      {
        id: firstAttachmentId, messageId: receipt.id, displayName: "first.pdf", mediaType: "application/pdf", sizeBytes: 12,
        ...await sealedHash(receipt.id, firstAttachmentId, randomUUID().replaceAll("-", "")), storageKey: `review/${randomUUID()}`, ciphertextSize: 20, envelopeVersion: 1,
        contentIv: "iv", contentAuthTag: "tag", wrappedDek: "dek", wrapIv: "wrap-iv", wrapAuthTag: "wrap-tag", keyId: "key", status: "stored",
        createdAt: new Date("2030-01-02T00:00:02.000Z"),
      },
      {
        id: secondAttachmentId, messageId: receipt.id, displayName: "second.pdf", mediaType: "application/pdf", sizeBytes: 13,
        ...await sealedHash(receipt.id, secondAttachmentId, randomUUID().replaceAll("-", "")), storageKey: `review/${randomUUID()}`, ciphertextSize: 21, envelopeVersion: 1,
        contentIv: "iv", contentAuthTag: "tag", wrappedDek: "dek", wrapIv: "wrap-iv", wrapAuthTag: "wrap-tag", keyId: "key", status: "stored",
        createdAt: new Date("2030-01-01T00:00:01.000Z"),
      },
    ]);
    const response = await callRouteForSession(getReceipt, member, {
      url: `http://127.0.0.1:3000/api/imap-inbox/${receipt.id}?householdId=${fixture.household.id}`,
      params: { receiptId: receipt.id },
    });
    expect(response.status).toBe(200);
    const payload = await response.json() as Record<string, unknown>;
    expect(payload).toMatchObject({ receipt: { id: receipt.id }, sections: expect.any(Array), candidates: expect.any(Array) });
    expect(payload.candidates).toEqual([{ itemId: selectedCandidate.id, title: "Other household record", reason: "matching provider" }]);
    // #467: attachments now also carry displayName (re-normalized on the way
    // out, never trusted verbatim from the stored column) and scanState
    // (read off the holding state machine — "stored" is the clean verdict).
    expect(payload.attachments).toEqual([
      { id: secondAttachmentId, ordinal: 1, displayName: "second.pdf", mediaType: "application/pdf", sizeBytes: 13, scanState: "clean" },
      { id: firstAttachmentId, ordinal: 2, displayName: "first.pdf", mediaType: "application/pdf", sizeBytes: 12, scanState: "clean" },
    ]);
    expect(JSON.stringify(payload)).not.toContain("must-not-appear");
    expect(JSON.stringify(payload)).not.toContain("storageKey");
    expect(JSON.stringify(payload)).not.toContain("contentSha256");
    await fixture.removeMember();
    expect((await listImapInbox(member.userId)).receipts).toHaveLength(0);
    await fixture.cleanup();
  });

  /* #1346: the engine reads a proposal's kind (subtype and schedule) and puts it
     on the proposal, so the review form lights its type chip without the
     browser inferring it. A receipt with nothing to read keeps its empty
     proposal. */
  it("puts the engine's kind on a renewal receipt's proposal, and leaves an empty proposal empty (#1346)", async () => {
    const fixture = await createIntegrationFixture("imap-review-proposal-kind");
    try {
      const member = await fixture.session("member");
      const renewalId = randomUUID();
      const emptyId = randomUUID();
      const shared = { mailbox: "private", userId: member.userId, householdId: fixture.household.id, status: "pending_review" as const, receiptStatus: "pending" as const };
      await getDb().insert(imapIngestionMessages).values([
        {
          ...shared, id: renewalId, mailboxUidValidity: "proposal-kind-1", mailboxUid: 301,
          recipientAliasSha256: "proposal-kind-1",
          expiresAt: new Date(Date.now() + 86_400_000),
          ...await encryptedReceiptDraft(fixture.household.id, renewalId, {
            proposal: { title: "Home insurance", subtype: "renewal", scheduleKind: "renewal", dueDate: "2026-12-01", recurrenceMonths: 12 },
          }),
        },
        {
          ...shared, id: emptyId, mailboxUidValidity: "proposal-kind-2", mailboxUid: 302,
          recipientAliasSha256: "proposal-kind-2",
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      ]);

      const review = await getImapReview(member.userId, renewalId, fixture.household.id);
      expect(review.receipt.proposal).toMatchObject({ title: "Home insurance", subtype: "renewal" });
      expect(review.receipt.proposal).not.toHaveProperty("kind");

      const listed = (await listImapInbox(member.userId)).receipts as Array<{ id: string; proposal?: Record<string, unknown> }>;
      expect(listed.find((receipt) => receipt.id === renewalId)?.proposal).not.toHaveProperty("kind");

      const empty = await getImapReview(member.userId, emptyId, fixture.household.id);
      expect(empty.receipt.proposal).toEqual({});
      expect(listed.find((receipt) => receipt.id === emptyId)?.proposal ?? {}).toEqual({});
    } finally {
      await fixture.cleanup();
    }
  });

  it("conceals assigned receipts and household choices scheduled for deletion", async () => {
    const fixture = await createIntegrationFixture("imap-review-deletion-boundary");
    try {
      const member = await fixture.session("member");
      const deletionReceiptId = randomUUID();
      await getDb().insert(imapIngestionMessages).values({
        id: deletionReceiptId, mailbox: "private", mailboxUidValidity: "deletion", mailboxUid: 103,
        recipientAliasSha256: "deletion-alias",
        userId: member.userId, status: "pending_review", householdId: fixture.household.id,
        ...await encryptedReceiptDraft(fixture.household.id, deletionReceiptId, { proposal: { title: "Scheduled household receipt" } }), expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "pending",
      });
      await requestHouseholdDeletion(fixture.users.owner.id, fixture.household.id, fixture.household.name);
      const inbox = await listImapInbox(member.userId);
      expect(inbox.households).toEqual([]);
      expect(inbox.receipts).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it("does not present a failed discard cleanup as an approval retry", async () => {
    const fixture = await createIntegrationFixture("imap-review-discard-boundary");
    const receiptId = randomUUID();
    const held = await scanAndHoldImapAttachment({
      bytes: syntheticPdf("discard boundary"),
      filename: "discard-boundary.pdf",
      declaredMediaType: "application/pdf",
      recipientUserId: fixture.users.member.id,
      receiptId,
    });
    try {
      await getDb().insert(imapIngestionMessages).values({
        id: receiptId, mailbox: "private", mailboxUidValidity: "discard-boundary", mailboxUid: 104,
        recipientAliasSha256: "discard-boundary",
        userId: fixture.users.member.id, householdId: fixture.household.id, status: "pending_review",
        expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "pending",
      });
      await getDb().insert(imapIngestionAttachments).values({
        id: held.id, messageId: receiptId, displayName: held.displayName, mediaType: held.mediaType, sizeBytes: held.sizeBytes,
        ...await sealedHash(receiptId, held.id, held.contentSha256), storageKey: held.storageKey, ciphertextSize: held.ciphertextSize, ...held.envelope, status: "stored",
      });
      setImapHoldingPurgeImplementationForTests(async () => { throw new Error("synthetic discard purge failure"); });
      await expect(discardImapReviewItem(fixture.users.member.id, receiptId)).rejects.toMatchObject({ code: "staging_purge_failed" });
      expect((await getDb().select({
        status: imapIngestionMessages.status,
        failureCode: imapIngestionMessages.failureCode,
        approvalOperationId: imapIngestionMessages.approvalOperationId,
        approvedItemId: imapIngestionMessages.approvedItemId,
      }).from(imapIngestionMessages).where(eq(imapIngestionMessages.id, receiptId)))[0]).toMatchObject({
        status: "recoverable", failureCode: "discard_purge_failed", approvalOperationId: null, approvedItemId: null,
      });
      expect((await listImapInbox(fixture.users.member.id)).receipts[0]).toMatchObject({ classification: "retry", canApprove: false, canDiscard: true });
      await expect(getImapReview(fixture.users.member.id, receiptId, fixture.household.id)).resolves.toMatchObject({ receipt: { canApprove: false } });
      await expect(approveReviewedIntake(fixture.users.member.id, {
        operationId: randomUUID(),
        source: { kind: "mailbox_draft", receiptId, draftVersion: 1 },
        householdId: fixture.household.id,
        sectionId: fixture.section.id,
        action: "create_separate",
        item: { kind: "service", title: "Must remain private", currency: "GBP", status: "active" },
        attachmentIds: [],
      })).rejects.toMatchObject({ code: "reviewed_intake_not_approvable" });
    } finally {
      setImapHoldingPurgeImplementationForTests(undefined);
      await fixture.cleanup();
    }
  });
});

/*
 * `filedAt` is a raw coalesce of two timestamp columns. A raw `sql` value has
 * no column decoder, so unless it is mapped the driver hands back text and the
 * browser got "2026-06-12 12:00:00.123456+00" instead of an ISO date. Checked
 * after the JSON round trip the route performs. Fixed moments, never `now`.
 */
describe("filed lane date (filedAt)", () => {
  const filedAtOf = async (userId: string) => {
    const answer = JSON.parse(JSON.stringify(await listImapInbox(userId))) as { filed: Array<{ itemId: string; filedAt: string | null }> };
    return new Map(answer.filed.map((row) => [row.itemId, row.filedAt]));
  };

  const withFiled = async (label: string, run: (file: (title: string, dates: { approvedAt: Date | null; approvalStartedAt: Date | null }) => Promise<string>, member: string) => Promise<void>) => {
    const fixture = await createIntegrationFixture(label);
    try {
      const member = fixture.users.member.id;
      let uid = 9300;
      const file = async (title: string, dates: { approvedAt: Date | null; approvalStartedAt: Date | null }) => {
        const itemId = randomUUID();
        await getDb().insert(items).values({
          id: itemId, householdId: fixture.household.id, sectionId: fixture.section.id,
          ...await encryptedItemColumns(fixture.household.id, itemId, { title }), currency: "GBP",
        });
        uid += 1;
        await getDb().insert(imapIngestionMessages).values({
          mailbox: "private", mailboxUidValidity: "filed-at", mailboxUid: uid, recipientAliasSha256: `filed-at-${uid}`,
          userId: member, householdId: fixture.household.id, status: "completed", receiptStatus: "sent",
          expiresAt: new Date("2030-01-01T00:00:00.000Z"), receivedAt: new Date("2026-01-01T00:00:00.000Z"),
          approvedItemId: itemId, ...dates,
        });
        return itemId;
      };
      await run(file, member);
    } finally {
      await fixture.cleanup();
    }
  };

  it("answers an ISO 8601 text of the stored moment, approvedAt before approvalStartedAt, newest first", () => withFiled("imap-filed-at-dated", async (file, member) => {
    // approvedAt wins even though the started moment is later.
    const approved = await file("Approved", { approvedAt: new Date("2026-06-12T12:00:00.123Z"), approvalStartedAt: new Date("2026-07-01T00:00:00.000Z") });
    const startedOnly = await file("Started only", { approvedAt: null, approvalStartedAt: new Date("2026-06-20T08:30:00.000Z") });
    const oldest = await file("Oldest", { approvedAt: new Date("2026-03-05T23:59:59.000Z"), approvalStartedAt: null });
    const filedAt = await filedAtOf(member);
    expect(filedAt.get(approved)).toBe("2026-06-12T12:00:00.123Z");
    expect(filedAt.get(startedOnly)).toBe("2026-06-20T08:30:00.000Z");
    expect(filedAt.get(oldest)).toBe("2026-03-05T23:59:59.000Z");
    expect([...filedAt.keys()]).toEqual([startedOnly, approved, oldest]);
  }));

  it("answers null when neither moment is set", () => withFiled("imap-filed-at-undated", async (file, member) => {
    // The product always stamps one of the two, so this row is made by hand.
    const undated = await file("Undated", { approvedAt: null, approvalStartedAt: null });
    expect((await filedAtOf(member)).get(undated)).toBeNull();
  }));
});
