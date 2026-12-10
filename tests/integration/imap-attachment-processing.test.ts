import { randomUUID } from "node:crypto";
import { utimes } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, isNull, lte, lt, or, sql } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { documents, imapIngestionAttachments, imapIngestionMessages, imapIngestionStagingObjects } from "@/db/schema";
import { reconcileDocumentStorage } from "@/server/document-maintenance/storage-reconciliation";
import { getDocumentConfig, resetDocumentConfigForTests } from "@/server/documents/config";
import { setPdfStructureSandboxLimitsForTests } from "@/server/documents/pdf-structure-sandbox";
import { LocalDocumentStorage } from "@/server/documents/storage";
import {
  cleanupImapStagingAttempt,
  commitStagedAttachment,
  imapRecipientAlias,
  runImapIngestionCycle,
  setImapClientFactoryForTests,
} from "@/server/mail-in/imap-ingestion";
import { testImapConfig } from "../support/imap-config";
import { approveReviewedIntake } from "@/server/reviewed-intake";
import { readHeldImapAttachment, setImapHoldingPurgeImplementationForTests } from "@/server/mail-in/imap-attachment-holding";
import { holdAttachmentBytes } from "../support/imap-holding";
import { discardImapReviewItem, purgeExpiredImapStaging } from "@/server/mail-in/imap-inbox";
import { cleanupIntegrationEnvironment, createIntegrationFixture } from "./support/fixtures";
import { attributedHeaders, verifiedSenderFor, fakeImapMailbox, type FakeImapMessage } from "./support/mail-in";
import { signedSource } from "./support/dkim-fixture";
import { syntheticPdf } from "../support/synthetic-documents";
import { sealedHash } from "./support/imap-attachment-seed";

/* #1681: a forward is attributed only on its own DKIM signature, so the
   attributed sources below are signed with the fixture key this stub
   publishes. */
vi.mock("node:dns/promises", async () => (await import("./support/dkim-fixture")).fixtureDnsModule());

// The mailbox path only runs with the scanner required; the verdict is not
// what these tests are about, so it answers clean.
vi.mock("@/server/documents/scanner", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/documents/scanner")>(),
  scanFileWithClamAv: vi.fn(async () => ({ status: "clean" as const })),
}));

afterAll(async () => {
  setImapClientFactoryForTests(undefined);
  await cleanupIntegrationEnvironment();
});

async function claimForEvidence(receiptId: string) {
  const now = new Date();
  const token = randomUUID();
  return getDb().update(imapIngestionMessages).set({
    attachmentProcessingAttempts: sql`${imapIngestionMessages.attachmentProcessingAttempts} + 1`,
    attachmentProcessingLockedAt: now,
    attachmentProcessingLeaseToken: token,
    updatedAt: now,
  }).where(and(
    eq(imapIngestionMessages.id, receiptId),
    eq(imapIngestionMessages.status, "processing"),
    lt(imapIngestionMessages.attachmentProcessingAttempts, 5),
    or(isNull(imapIngestionMessages.attachmentProcessingLockedAt), lt(imapIngestionMessages.attachmentProcessingLockedAt, new Date(now.getTime() - 10 * 60_000))),
    or(isNull(imapIngestionMessages.attachmentProcessingNextAttemptAt), lte(imapIngestionMessages.attachmentProcessingNextAttemptAt, now)),
  )).returning({ id: imapIngestionMessages.id, token: imapIngestionMessages.attachmentProcessingLeaseToken, attempts: imapIngestionMessages.attachmentProcessingAttempts });
}

function mailboxConfig() {
  return testImapConfig({
    host: "imap.example.invalid",
    user: "orbit-test",
    password: "test-only-password",
    recipientDomain: "ingest.example.invalid",
    currentAliasSecret: "test-only-current-alias-secret-is-long-enough",
  });
}

/* Attribution is by verified sender since ADR-0017 slice 4 (orbit#745), so a
   fixture message has to say who it is from and carry a DKIM signature that
   backs it (#1681: `signedSource`); the configuration needs nothing more. */
function attributedConfig() {
  return mailboxConfig();
}

function pdfBodyStructure() {
  return {
    part: "1", type: "application", subtype: "pdf", disposition: "attachment",
    dispositionParameters: { filename: "receipt.pdf" }, size: 64,
  } as never;
}

const fakeClient = (messages: FakeImapMessage[]) => fakeImapMailbox({ uidValidity: 77, messages, download: () => syntheticPdf("mailbox attachment") });

describe("IMAP attachment processing PostgreSQL boundaries", () => {
  it("atomically fences concurrent claims, expired leases, stale completion, and the sixth attempt", async () => {
    const fixture = await createIntegrationFixture("imap-claim-boundaries");
    try {
      const [receipt] = await getDb().insert(imapIngestionMessages).values({
        mailbox: "claim", mailboxUidValidity: "77", mailboxUid: 700,
        recipientAliasSha256: "claim", userId: fixture.users.member.id, status: "processing",
        expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "processing",
      }).returning({ id: imapIngestionMessages.id });
      const [first, second] = await Promise.all([claimForEvidence(receipt.id), claimForEvidence(receipt.id)]);
      expect(first.length + second.length).toBe(1);
      const winner = first[0] ?? second[0];
      expect(winner.attempts).toBe(1);

      // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
      await getDb().update(imapIngestionMessages).set({ attachmentProcessingLockedAt: new Date(Date.now() - 11 * 60_000) }).where(eq(imapIngestionMessages.id, receipt.id));
      const [expiredLeaseClaim] = await claimForEvidence(receipt.id);
      expect(expiredLeaseClaim?.attempts).toBe(2);
      const staleCompletion = await getDb().update(imapIngestionMessages).set({ status: "pending_review" })
        .where(and(eq(imapIngestionMessages.id, receipt.id), eq(imapIngestionMessages.attachmentProcessingLeaseToken, winner.token!))).returning({ id: imapIngestionMessages.id });
      expect(staleCompletion).toHaveLength(0);

      // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
      await getDb().update(imapIngestionMessages).set({ status: "processing", attachmentProcessingAttempts: 5, attachmentProcessingLockedAt: new Date(Date.now() - 11 * 60_000), attachmentProcessingNextAttemptAt: null }).where(eq(imapIngestionMessages.id, receipt.id));
      expect(await claimForEvidence(receipt.id)).toHaveLength(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps poison retries bounded, continues with later UIDs, and fences a changed recipient", async () => {
    const fixture = await createIntegrationFixture("imap-provider-bounds");
    try {
      const config = attributedConfig();
      const memberSender = await verifiedSenderFor(fixture.users.member.id);
      const alias = imapRecipientAlias(fixture.users.member.id, config);
      const header = attributedHeaders(memberSender, alias);
      await getDb().insert(imapIngestionMessages).values({
        mailbox: config.mailbox, mailboxUidValidity: "77", mailboxUid: 800,
        recipientAliasSha256: "retry", userId: fixture.users.member.id, status: "processing",
        expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "processing", attachmentProcessingNextAttemptAt: new Date(0),
      });
      const provider = fakeClient([
        { uid: 800, headers: header, bodyStructure: pdfBodyStructure(), source: await signedSource(memberSender, "poison"), size: 6, downloadError: "attachment_download_failed" },
        { uid: 801, headers: header, bodyStructure: { part: "1", type: "image", subtype: "png", disposition: "inline", dispositionParameters: { filename: "logo.png" } }, source: await signedSource(memberSender, "logo"), size: 4 },
      ]);
      setImapClientFactoryForTests(() => provider.client as never);
      await runImapIngestionCycle(config);
      expect(provider.fetchedUids).toEqual(["800", "801"]);
      expect(provider.searches).toEqual(["801:*"]);
      expect(provider.downloads).toEqual(["800:1"]);
      const [retry] = await getDb().select().from(imapIngestionMessages).where(and(eq(imapIngestionMessages.mailboxUid, 800), eq(imapIngestionMessages.mailboxUidValidity, "77")));
      const [ignored] = await getDb().select().from(imapIngestionMessages).where(and(eq(imapIngestionMessages.mailboxUid, 801), eq(imapIngestionMessages.mailboxUidValidity, "77")));
      expect(retry).toMatchObject({ status: "processing", attachmentProcessingAttempts: 1 });
      expect(ignored).toMatchObject({ status: "failed", failureCode: "no_supported_pdf" });
      expect(await getDb().select({ id: imapIngestionAttachments.id }).from(imapIngestionAttachments).where(eq(imapIngestionAttachments.messageId, ignored.id))).toHaveLength(0);

      await getDb().update(imapIngestionMessages).set({ attachmentProcessingNextAttemptAt: new Date(0) }).where(eq(imapIngestionMessages.mailboxUid, 800));
      provider.fetchedUids.length = 0;
      provider.searches.length = 0;
      await runImapIngestionCycle(config);
      // Poison retry is still bounded to its own UID (800), and the search
      // for new mail now starts past 801 (already durably recorded above)
      // and finds nothing.
      expect(provider.fetchedUids).toEqual(["800"]);
      expect(provider.searches).toEqual(["802:*"]);

      const changedRecipient = fixture.users.owner.id;
      const changedAlias = imapRecipientAlias(changedRecipient, config);
      const changedSender = await verifiedSenderFor(changedRecipient);
      const mismatchProvider = fakeClient([{ uid: 900, headers: attributedHeaders(changedSender, changedAlias), bodyStructure: pdfBodyStructure(), source: await signedSource(changedSender, "changed"), size: 7 }]);
      await getDb().insert(imapIngestionMessages).values({
        mailbox: config.mailbox, mailboxUidValidity: "77", mailboxUid: 900,
        recipientAliasSha256: "durable", userId: fixture.users.member.id, status: "processing",
        expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "processing",
      });
      setImapClientFactoryForTests(() => mismatchProvider.client as never);
      await runImapIngestionCycle(config);
      const [mismatch] = await getDb().select().from(imapIngestionMessages).where(eq(imapIngestionMessages.mailboxUid, 900));
      expect(mismatch).toMatchObject({ status: "quarantined", failureCode: "recipient_mismatch" });
      expect(mismatchProvider.downloads).toEqual([]);
    } finally {
      setImapClientFactoryForTests(undefined);
      await fixture.cleanup();
    }
  });

  it("reschedules, not fails, a receipt whose attachment's structure check could not run (D-S1)", async () => {
    const fixture = await createIntegrationFixture("imap-structure-check-unavailable");
    const previousScanMode = process.env.DOCUMENT_SCAN_MODE;
    try {
      const config = attributedConfig();
      const memberSender = await verifiedSenderFor(fixture.users.member.id);
      const alias = imapRecipientAlias(fixture.users.member.id, config);
      const header = attributedHeaders(memberSender, alias);
      await getDb().insert(imapIngestionMessages).values({
        mailbox: config.mailbox, mailboxUidValidity: "77", mailboxUid: 820,
        recipientAliasSha256: "check-unavailable", userId: fixture.users.member.id, status: "processing",
        expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "processing", attachmentProcessingNextAttemptAt: new Date(0),
      });
      const provider = fakeClient([{ uid: 820, headers: header, bodyStructure: pdfBodyStructure(), source: await signedSource(memberSender, "check unavailable"), size: 17 }]);
      setImapClientFactoryForTests(() => provider.client as never);
      process.env.DOCUMENT_SCAN_MODE = "required";
      resetDocumentConfigForTests();
      // The sandbox cannot start its parser: a stop, which gives no verdict on the file.
      setPdfStructureSandboxLimitsForTests({ pdfinfoPath: "/nonexistent/orbit-missing-pdfinfo" });

      await runImapIngestionCycle(config);

      const [receipt] = await getDb().select().from(imapIngestionMessages).where(and(eq(imapIngestionMessages.mailboxUid, 820), eq(imapIngestionMessages.mailboxUidValidity, "77")));
      expect(provider.downloads, "the attachment was downloaded and checked").toEqual(["820:1"]);
      expect(receipt).toMatchObject({ status: "processing", attachmentProcessingAttempts: 1, attachmentProcessingFailureCode: "structure_check_unavailable" });
      expect(receipt!.attachmentProcessingNextAttemptAt, "a retry is scheduled").not.toBeNull();
      expect(receipt!.attachmentProcessingNextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
      expect(await getDb().select({ id: imapIngestionAttachments.id }).from(imapIngestionAttachments).where(eq(imapIngestionAttachments.messageId, receipt!.id))).toHaveLength(0);
    } finally {
      setPdfStructureSandboxLimitsForTests(undefined);
      if (previousScanMode === undefined) delete process.env.DOCUMENT_SCAN_MODE;
      else process.env.DOCUMENT_SCAN_MODE = previousScanMode;
      resetDocumentConfigForTests();
      setImapClientFactoryForTests(undefined);
      await fixture.cleanup();
    }
  });

  it("rolls back attachment metadata when the exact staging ledger transition is absent", async () => {
    const fixture = await createIntegrationFixture("imap-ledger-transition-fencing");
    try {
      const insertedReceiptId = randomUUID();
      const insertedToken = randomUUID();
      const insertedHeld = await holdAttachmentBytes({ bytes: Buffer.from("missing inserted ledger"), displayName: "inserted.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId: insertedReceiptId });
      await getDb().insert(imapIngestionMessages).values({ id: insertedReceiptId, mailbox: "ledger-transition", mailboxUidValidity: "77", mailboxUid: 912, recipientAliasSha256: "inserted", userId: fixture.users.member.id, status: "processing", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "processing", attachmentProcessingLeaseToken: insertedToken, attachmentProcessingLockedAt: new Date() });
      await expect(commitStagedAttachment(insertedReceiptId, insertedToken, insertedHeld)).rejects.toThrow("staging_lease_lost");
      expect(await getDb().select({ id: imapIngestionAttachments.id }).from(imapIngestionAttachments).where(eq(imapIngestionAttachments.storageKey, insertedHeld.storageKey))).toHaveLength(0);

      const duplicateReceiptId = randomUUID();
      const duplicateToken = randomUUID();
      const duplicateHeld = await holdAttachmentBytes({ bytes: Buffer.from("missing duplicate ledger"), displayName: "duplicate.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId: duplicateReceiptId });
      await getDb().insert(imapIngestionMessages).values({ id: duplicateReceiptId, mailbox: "ledger-transition", mailboxUidValidity: "77", mailboxUid: 913, recipientAliasSha256: "duplicate", userId: fixture.users.member.id, status: "processing", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "processing", attachmentProcessingLeaseToken: duplicateToken, attachmentProcessingLockedAt: new Date() });
      await getDb().insert(imapIngestionAttachments).values({ id: duplicateHeld.id, messageId: duplicateReceiptId, displayName: duplicateHeld.displayName, mediaType: duplicateHeld.mediaType, sizeBytes: duplicateHeld.sizeBytes, ...await sealedHash(duplicateReceiptId, duplicateHeld.id, duplicateHeld.contentSha256), storageKey: "a".repeat(64), ciphertextSize: duplicateHeld.ciphertextSize, ...duplicateHeld.envelope, status: "stored" });
      await expect(commitStagedAttachment(duplicateReceiptId, duplicateToken, duplicateHeld)).rejects.toThrow("staging_lease_lost");
      expect(await getDb().select({ id: imapIngestionAttachments.id }).from(imapIngestionAttachments).where(eq(imapIngestionAttachments.messageId, duplicateReceiptId))).toHaveLength(1);
      expect(await getDb().select({ id: imapIngestionStagingObjects.id }).from(imapIngestionStagingObjects).where(eq(imapIngestionStagingObjects.messageId, duplicateReceiptId))).toHaveLength(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects a commit after lease expiry and reconciliation removes its ledger", async () => {
    const fixture = await createIntegrationFixture("imap-ledger-expired-before-commit");
    try {
      const receiptId = randomUUID();
      const leaseToken = randomUUID();
      const held = await holdAttachmentBytes({ bytes: Buffer.from("expired worker ciphertext"), displayName: "expired.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId });
      const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
      await storage.deleteCiphertext(held.storageKey);
      // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
      await getDb().insert(imapIngestionMessages).values({ id: receiptId, mailbox: "ledger-expired", mailboxUidValidity: "77", mailboxUid: 914, recipientAliasSha256: "expired", userId: fixture.users.member.id, status: "processing", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "processing", attachmentProcessingLeaseToken: leaseToken, attachmentProcessingLockedAt: new Date(Date.now() - 11 * 60_000) });
      await getDb().insert(imapIngestionStagingObjects).values({ messageId: receiptId, leaseToken, storageKey: held.storageKey, status: "pending" });
      const { reconcileImapStagingObjects } = await import("@/server/mail-in/imap-ingestion");
      await reconcileImapStagingObjects();
      await storage.writeCiphertext(held.storageKey, Buffer.from("late worker ciphertext"));
      await expect(commitStagedAttachment(receiptId, leaseToken, held)).rejects.toThrow("staging_lease_lost");
      expect(await getDb().select({ id: imapIngestionAttachments.id }).from(imapIngestionAttachments).where(eq(imapIngestionAttachments.storageKey, held.storageKey))).toHaveLength(0);
      expect(await storage.ciphertextExists(held.storageKey)).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it("retains an exact purge ledger when late commit cleanup storage deletion fails", async () => {
    const fixture = await createIntegrationFixture("imap-ledger-late-write-purge-failure");
    try {
      const receiptId = randomUUID();
      const leaseToken = randomUUID();
      const held = await holdAttachmentBytes({ bytes: Buffer.from("paused worker ciphertext"), displayName: "paused.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId });
      const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
      await storage.deleteCiphertext(held.storageKey);
      // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
      await getDb().insert(imapIngestionMessages).values({ id: receiptId, mailbox: "ledger-late-failure", mailboxUidValidity: "77", mailboxUid: 916, recipientAliasSha256: "late-failure", userId: fixture.users.member.id, status: "processing", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "processing", attachmentProcessingLeaseToken: leaseToken, attachmentProcessingLockedAt: new Date(Date.now() - 11 * 60_000) });
      await getDb().insert(imapIngestionStagingObjects).values({ messageId: receiptId, leaseToken, storageKey: held.storageKey, status: "pending" });
      const { reconcileImapStagingObjects } = await import("@/server/mail-in/imap-ingestion");
      await reconcileImapStagingObjects();
      await storage.writeCiphertext(held.storageKey, Buffer.from("late worker ciphertext"));
      setImapHoldingPurgeImplementationForTests(async () => { throw new Error("injected late purge failure"); });
      await expect(commitStagedAttachment(receiptId, leaseToken, held)).rejects.toThrow("staging_lease_lost");
      expect(await storage.ciphertextExists(held.storageKey)).toBe(true);
      expect((await getDb().select({ messageId: imapIngestionStagingObjects.messageId, leaseToken: imapIngestionStagingObjects.leaseToken, storageKey: imapIngestionStagingObjects.storageKey, status: imapIngestionStagingObjects.status }).from(imapIngestionStagingObjects).where(eq(imapIngestionStagingObjects.storageKey, held.storageKey)))[0]).toMatchObject({ messageId: receiptId, leaseToken, storageKey: held.storageKey, status: "purge_pending" });

      setImapHoldingPurgeImplementationForTests(undefined);
      await reconcileImapStagingObjects();
      expect(await storage.ciphertextExists(held.storageKey)).toBe(false);
      expect(await getDb().select({ id: imapIngestionStagingObjects.id }).from(imapIngestionStagingObjects).where(eq(imapIngestionStagingObjects.storageKey, held.storageKey))).toHaveLength(0);
    } finally {
      setImapHoldingPurgeImplementationForTests(undefined);
      await fixture.cleanup();
    }
  });

  it("does not discard a completed receipt or schedule deletion of its assigned document", async () => {
    const fixture = await createIntegrationFixture("imap-discard-completed-state");
    try {
      const receiptId = randomUUID();
      const held = await holdAttachmentBytes({ bytes: Buffer.from("published attachment"), displayName: "published.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId });
      const documentId = randomUUID();
      await getDb().insert(documents).values({ id: documentId, householdId: fixture.household.id, uploadedByUserId: fixture.users.member.id, displayName: "published.pdf", mediaType: "application/pdf", sizeBytes: held.sizeBytes, contentSha256: held.contentSha256, lifecycle: "available", scanStatus: "skipped", availableAt: new Date() });
      await getDb().insert(imapIngestionMessages).values({ id: receiptId, mailbox: "discard-completed", mailboxUidValidity: "77", mailboxUid: 915, recipientAliasSha256: "completed", userId: fixture.users.member.id, householdId: fixture.household.id, status: "completed", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "sent", approvedAt: new Date() });
      await getDb().insert(imapIngestionAttachments).values({ id: held.id, messageId: receiptId, displayName: held.displayName, mediaType: held.mediaType, sizeBytes: held.sizeBytes, ...await sealedHash(receiptId, held.id, held.contentSha256), storageKey: held.storageKey, ciphertextSize: held.ciphertextSize, ...held.envelope, status: "assigned", assignedDocumentId: documentId });

      await expect(discardImapReviewItem(fixture.users.member.id, receiptId)).rejects.toMatchObject({ code: "staging_cleanup_busy" });
      expect((await getDb().select({ lifecycle: documents.lifecycle }).from(documents).where(eq(documents.id, documentId)))[0].lifecycle).toBe("available");
    } finally {
      await fixture.cleanup();
    }
  });

  it("reconciles only ledger-known staging objects and preserves an ordinary ciphertext", async () => {
    const fixture = await createIntegrationFixture("imap-reconcile-ledger");
    try {
      const config = getDocumentConfig();
      const storage = new LocalDocumentStorage(config.storageRoot, config.quarantineRoot);
      const ordinaryKey = storage.createStorageKey();
      await storage.writeCiphertext(ordinaryKey, Buffer.from("ordinary document ciphertext"));
      const receiptId = randomUUID();
      const leaseToken = randomUUID();
      const held = await holdAttachmentBytes({ bytes: Buffer.from("staging orphan"), displayName: "orphan.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId });
      await getDb().insert(imapIngestionMessages).values({ id: receiptId, mailbox: "reconcile", mailboxUidValidity: "77", mailboxUid: 901, recipientAliasSha256: "reconcile", userId: fixture.users.member.id, status: "processing", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "processing", attachmentProcessingLeaseToken: leaseToken });
      await getDb().insert(imapIngestionStagingObjects).values({ messageId: receiptId, leaseToken, storageKey: held.storageKey, status: "pending" });
      const { reconcileImapStagingObjects } = await import("@/server/mail-in/imap-ingestion");
      await reconcileImapStagingObjects();
      expect(await storage.ciphertextExists(ordinaryKey)).toBe(true);
      expect(await storage.ciphertextExists(held.storageKey)).toBe(false);
      expect(await getDb().select({ id: imapIngestionStagingObjects.id }).from(imapIngestionStagingObjects).where(eq(imapIngestionStagingObjects.storageKey, held.storageKey))).toHaveLength(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it("preserves staging rows during a live lease but reconciles stale rows", async () => {
    const fixture = await createIntegrationFixture("imap-reconcile-live-lease");
    try {
      const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
      const liveReceiptId = randomUUID();
      const liveLeaseToken = randomUUID();
      const liveHeld = await holdAttachmentBytes({ bytes: Buffer.from("live staged"), displayName: "live.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId: liveReceiptId });
      await getDb().insert(imapIngestionMessages).values({ id: liveReceiptId, mailbox: "reconcile-live", mailboxUidValidity: "77", mailboxUid: 906, recipientAliasSha256: "live", userId: fixture.users.member.id, status: "processing", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "processing", attachmentProcessingLockedAt: new Date(), attachmentProcessingLeaseToken: liveLeaseToken });
      await getDb().insert(imapIngestionStagingObjects).values({ messageId: liveReceiptId, leaseToken: liveLeaseToken, storageKey: liveHeld.storageKey, status: "pending" });
      const liveCommittedHeld = await holdAttachmentBytes({ bytes: Buffer.from("live committed"), displayName: "committed.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId: liveReceiptId });
      await getDb().insert(imapIngestionAttachments).values({ id: liveCommittedHeld.id, messageId: liveReceiptId, displayName: liveCommittedHeld.displayName, mediaType: liveCommittedHeld.mediaType, sizeBytes: liveCommittedHeld.sizeBytes, ...await sealedHash(liveReceiptId, liveCommittedHeld.id, liveCommittedHeld.contentSha256), storageKey: liveCommittedHeld.storageKey, ciphertextSize: liveCommittedHeld.ciphertextSize, ...liveCommittedHeld.envelope, status: "stored" });
      await getDb().insert(imapIngestionStagingObjects).values({ messageId: liveReceiptId, leaseToken: liveLeaseToken, storageKey: liveCommittedHeld.storageKey, status: "committed" });

      const staleReceiptId = randomUUID();
      const staleLeaseToken = randomUUID();
      const staleHeld = await holdAttachmentBytes({ bytes: Buffer.from("stale staged"), displayName: "stale.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId: staleReceiptId });
      // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
      await getDb().insert(imapIngestionMessages).values({ id: staleReceiptId, mailbox: "reconcile-stale", mailboxUidValidity: "77", mailboxUid: 907, recipientAliasSha256: "stale", userId: fixture.users.member.id, status: "processing", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "processing", attachmentProcessingLockedAt: new Date(Date.now() - 11 * 60_000), attachmentProcessingLeaseToken: staleLeaseToken });
      await getDb().insert(imapIngestionStagingObjects).values({ messageId: staleReceiptId, leaseToken: staleLeaseToken, storageKey: staleHeld.storageKey, status: "pending" });

      const { reconcileImapStagingObjects } = await import("@/server/mail-in/imap-ingestion");
      await reconcileImapStagingObjects();
      expect(await storage.ciphertextExists(liveHeld.storageKey)).toBe(true);
      expect(await getDb().select({ id: imapIngestionStagingObjects.id }).from(imapIngestionStagingObjects).where(eq(imapIngestionStagingObjects.storageKey, liveHeld.storageKey))).toHaveLength(1);
      expect(await storage.ciphertextExists(liveCommittedHeld.storageKey)).toBe(true);
      expect(await getDb().select({ id: imapIngestionStagingObjects.id }).from(imapIngestionStagingObjects).where(eq(imapIngestionStagingObjects.storageKey, liveCommittedHeld.storageKey))).toHaveLength(1);
      expect(await storage.ciphertextExists(staleHeld.storageKey)).toBe(false);
      expect(await getDb().select({ id: imapIngestionStagingObjects.id }).from(imapIngestionStagingObjects).where(eq(imapIngestionStagingObjects.storageKey, staleHeld.storageKey))).toHaveLength(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it("fences stale cleanup after a successor owns the attachment lease", async () => {
    const fixture = await createIntegrationFixture("imap-stale-cleanup-race");
    try {
      const receiptId = randomUUID();
      const successorToken = randomUUID();
      const staleToken = randomUUID();
      const held = await holdAttachmentBytes({ bytes: Buffer.from("successor ciphertext"), displayName: "successor.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId });
      await getDb().insert(imapIngestionMessages).values({ id: receiptId, mailbox: "cleanup-race", mailboxUidValidity: "77", mailboxUid: 908, recipientAliasSha256: "cleanup", userId: fixture.users.member.id, status: "processing", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "processing", attachmentProcessingLockedAt: new Date(), attachmentProcessingLeaseToken: successorToken });
      await getDb().insert(imapIngestionAttachments).values({ id: held.id, messageId: receiptId, displayName: held.displayName, mediaType: held.mediaType, sizeBytes: held.sizeBytes, ...await sealedHash(receiptId, held.id, held.contentSha256), storageKey: held.storageKey, ciphertextSize: held.ciphertextSize, ...held.envelope, status: "stored" });
      await getDb().insert(imapIngestionStagingObjects).values({ messageId: receiptId, leaseToken: successorToken, storageKey: held.storageKey, status: "committed" });

      await cleanupImapStagingAttempt(receiptId, staleToken, [{ id: held.id, storageKey: held.storageKey }]);
      expect(await new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot).ciphertextExists(held.storageKey)).toBe(true);
      expect((await getDb().select({ status: imapIngestionAttachments.status, purgePending: imapIngestionAttachments.purgePending }).from(imapIngestionAttachments).where(eq(imapIngestionAttachments.id, held.id)))[0]).toMatchObject({ status: "stored", purgePending: false });
      expect((await getDb().select({ status: imapIngestionStagingObjects.status }).from(imapIngestionStagingObjects).where(eq(imapIngestionStagingObjects.storageKey, held.storageKey)))[0].status).toBe("committed");
    } finally {
      await fixture.cleanup();
    }
  });

  it("skips live expiry leases, cleans stale and disabled-user staging, and retries purge failures", async () => {
    const fixture = await createIntegrationFixture("imap-expiry-fencing");
    try {
      const future = new Date(Date.now() - 2_000);
      const liveReceiptId = randomUUID();
      await getDb().insert(imapIngestionMessages).values({ id: liveReceiptId, mailbox: "expiry", mailboxUidValidity: "77", mailboxUid: 902, recipientAliasSha256: "live", userId: fixture.users.member.id, status: "processing", expiresAt: future, receiptStatus: "processing", attachmentProcessingLockedAt: new Date(), attachmentProcessingLeaseToken: randomUUID() });
      await purgeExpiredImapStaging(new Date());
      expect((await getDb().select({ status: imapIngestionMessages.status }).from(imapIngestionMessages).where(eq(imapIngestionMessages.id, liveReceiptId)))[0].status).toBe("processing");

      const liveRecoverableReceiptId = randomUUID();
      const liveRecoverableHeld = await holdAttachmentBytes({ bytes: Buffer.from("live recoverable"), displayName: "recoverable.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId: liveRecoverableReceiptId });
      await getDb().insert(imapIngestionMessages).values({ id: liveRecoverableReceiptId, mailbox: "expiry", mailboxUidValidity: "77", mailboxUid: 909, recipientAliasSha256: "recoverable-live", userId: fixture.users.member.id, status: "recoverable", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "pending", attachmentProcessingLockedAt: new Date(), attachmentProcessingLeaseToken: randomUUID() });
      await getDb().insert(imapIngestionAttachments).values({ id: liveRecoverableHeld.id, messageId: liveRecoverableReceiptId, displayName: liveRecoverableHeld.displayName, mediaType: liveRecoverableHeld.mediaType, sizeBytes: liveRecoverableHeld.sizeBytes, ...await sealedHash(liveRecoverableReceiptId, liveRecoverableHeld.id, liveRecoverableHeld.contentSha256), storageKey: liveRecoverableHeld.storageKey, ciphertextSize: liveRecoverableHeld.ciphertextSize, ...liveRecoverableHeld.envelope, status: "stored" });
      await purgeExpiredImapStaging(new Date());
      expect((await getDb().select({ status: imapIngestionMessages.status }).from(imapIngestionMessages).where(eq(imapIngestionMessages.id, liveRecoverableReceiptId)))[0].status).toBe("recoverable");
      expect(await new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot).ciphertextExists(liveRecoverableHeld.storageKey)).toBe(true);

      const staleReceiptId = randomUUID();
      const held = await holdAttachmentBytes({ bytes: Buffer.from("stale staged"), displayName: "stale.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId: staleReceiptId });
      // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
      await getDb().insert(imapIngestionMessages).values({ id: staleReceiptId, mailbox: "expiry", mailboxUidValidity: "77", mailboxUid: 903, recipientAliasSha256: "stale", userId: fixture.users.member.id, status: "processing", expiresAt: future, receiptStatus: "processing", attachmentProcessingLockedAt: new Date(Date.now() - 11 * 60_000), attachmentProcessingLeaseToken: randomUUID() });
      await getDb().insert(imapIngestionAttachments).values({ id: held.id, messageId: staleReceiptId, displayName: held.displayName, mediaType: held.mediaType, sizeBytes: held.sizeBytes, ...await sealedHash(staleReceiptId, held.id, held.contentSha256), storageKey: held.storageKey, ciphertextSize: held.ciphertextSize, ...held.envelope, status: "stored" });
      await purgeExpiredImapStaging(new Date());
      expect((await getDb().select({ status: imapIngestionMessages.status }).from(imapIngestionMessages).where(eq(imapIngestionMessages.id, staleReceiptId)))[0].status).toBe("expired");
      expect(await new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot).ciphertextExists(held.storageKey)).toBe(false);

      await fixture.disableUser("disabled");
      const disabledReceiptId = randomUUID();
      const disabledHeld = await holdAttachmentBytes({ bytes: Buffer.from("disabled staged"), displayName: "disabled.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.disabled.id, receiptId: disabledReceiptId });
      await getDb().insert(imapIngestionMessages).values({ id: disabledReceiptId, mailbox: "expiry", mailboxUidValidity: "77", mailboxUid: 904, recipientAliasSha256: "disabled", userId: fixture.users.disabled.id, status: "pending_review", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "pending" });
      await getDb().insert(imapIngestionAttachments).values({ id: disabledHeld.id, messageId: disabledReceiptId, displayName: disabledHeld.displayName, mediaType: disabledHeld.mediaType, sizeBytes: disabledHeld.sizeBytes, ...await sealedHash(disabledReceiptId, disabledHeld.id, disabledHeld.contentSha256), storageKey: disabledHeld.storageKey, ciphertextSize: disabledHeld.ciphertextSize, ...disabledHeld.envelope, status: "stored" });
      await purgeExpiredImapStaging(new Date());
      expect(await new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot).ciphertextExists(disabledHeld.storageKey)).toBe(false);
      expect((await getDb().select({ failureCode: imapIngestionMessages.failureCode }).from(imapIngestionMessages).where(eq(imapIngestionMessages.id, disabledReceiptId)))[0].failureCode).toBe("account_disabled");

      const retryReceiptId = randomUUID();
      const retryHeld = await holdAttachmentBytes({ bytes: Buffer.from("retry staged"), displayName: "retry.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId: retryReceiptId });
      await getDb().insert(imapIngestionMessages).values({ id: retryReceiptId, mailbox: "expiry", mailboxUidValidity: "77", mailboxUid: 905, recipientAliasSha256: "retry", userId: fixture.users.member.id, status: "pending_review", expiresAt: future, receiptStatus: "pending" });
      await getDb().insert(imapIngestionAttachments).values({ id: retryHeld.id, messageId: retryReceiptId, displayName: retryHeld.displayName, mediaType: retryHeld.mediaType, sizeBytes: retryHeld.sizeBytes, ...await sealedHash(retryReceiptId, retryHeld.id, retryHeld.contentSha256), storageKey: retryHeld.storageKey, ciphertextSize: retryHeld.ciphertextSize, ...retryHeld.envelope, status: "stored" });
      let purgeFailures = 1;
      setImapHoldingPurgeImplementationForTests(async (storageKey) => {
        if (storageKey === retryHeld.storageKey && purgeFailures > 0) { purgeFailures -= 1; throw new Error("synthetic storage failure"); }
        await new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot).deleteCiphertext(storageKey);
      });
      const firstPurgeAt = new Date();
      await purgeExpiredImapStaging(firstPurgeAt, 100);
      const [failedRetry] = await getDb().select({ status: imapIngestionMessages.status, failureCode: imapIngestionMessages.failureCode, nextAttemptAt: imapIngestionMessages.attachmentProcessingNextAttemptAt })
        .from(imapIngestionMessages).where(eq(imapIngestionMessages.id, retryReceiptId));
      expect(failedRetry).toMatchObject({ status: "recoverable", failureCode: "staging_purge_failed" });
      expect(failedRetry.nextAttemptAt).toBeInstanceOf(Date);
      expect(failedRetry.nextAttemptAt!.getTime()).toBeGreaterThan(firstPurgeAt.getTime());

      const beforeRetry = new Date(failedRetry.nextAttemptAt!.getTime() - 1);
      await purgeExpiredImapStaging(beforeRetry, 100);
      expect((await getDb().select({ status: imapIngestionMessages.status, failureCode: imapIngestionMessages.failureCode }).from(imapIngestionMessages).where(eq(imapIngestionMessages.id, retryReceiptId)))[0]).toEqual({ status: "recoverable", failureCode: "staging_purge_failed" });

      await purgeExpiredImapStaging(failedRetry.nextAttemptAt!, 100);
      expect((await getDb().select({ status: imapIngestionMessages.status, failureCode: imapIngestionMessages.failureCode, nextAttemptAt: imapIngestionMessages.attachmentProcessingNextAttemptAt }).from(imapIngestionMessages).where(eq(imapIngestionMessages.id, retryReceiptId)))[0]).toEqual({ status: "expired", failureCode: null, nextAttemptAt: null });
    } finally {
      setImapHoldingPurgeImplementationForTests(undefined);
      await fixture.cleanup();
    }
  });

  it("holds terminal exhaustion in recoverable cleanup until all staged bytes are purged", async () => {
    const fixture = await createIntegrationFixture("imap-terminal-staging-cleanup");
    try {
      const config = attributedConfig();
      const memberSender = await verifiedSenderFor(fixture.users.member.id);
      const alias = imapRecipientAlias(fixture.users.member.id, config);
      const receiptId = randomUUID();
      const leaseToken = randomUUID();
      const held = await holdAttachmentBytes({ bytes: Buffer.from("prior attempt ciphertext"), displayName: "prior.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId });
      // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
      await getDb().insert(imapIngestionMessages).values({ id: receiptId, mailbox: config.mailbox, mailboxUidValidity: "77", mailboxUid: 910, recipientAliasSha256: "terminal", userId: fixture.users.member.id, status: "processing", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "processing", attachmentProcessingAttempts: 5, attachmentProcessingLockedAt: new Date(Date.now() - 11 * 60_000), attachmentProcessingLeaseToken: leaseToken, attachmentProcessingNextAttemptAt: new Date(0) });
      await getDb().insert(imapIngestionAttachments).values({ id: held.id, messageId: receiptId, displayName: held.displayName, mediaType: held.mediaType, sizeBytes: held.sizeBytes, ...await sealedHash(receiptId, held.id, held.contentSha256), storageKey: held.storageKey, ciphertextSize: held.ciphertextSize, ...held.envelope, status: "stored" });
      await getDb().insert(imapIngestionStagingObjects).values({ messageId: receiptId, leaseToken, storageKey: held.storageKey, status: "committed" });
      const provider = fakeClient([{ uid: 910, headers: attributedHeaders(memberSender, alias), bodyStructure: pdfBodyStructure(), source: await signedSource(memberSender, "later retry") }]);
      setImapClientFactoryForTests(() => provider.client as never);

      await runImapIngestionCycle(config);
      const [recoverable] = await getDb().select().from(imapIngestionMessages).where(eq(imapIngestionMessages.id, receiptId));
      expect(recoverable).toMatchObject({ status: "recoverable", attachmentProcessingAttempts: 5, failureCode: "attachment_processing_exhausted" });
      expect(provider.downloads).toEqual([]);
      expect(await new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot).ciphertextExists(held.storageKey)).toBe(true);

      await purgeExpiredImapStaging(new Date());
      const [failed] = await getDb().select().from(imapIngestionMessages).where(eq(imapIngestionMessages.id, receiptId));
      expect(failed).toMatchObject({ status: "failed", attachmentProcessingAttempts: 5, failureCode: "attachment_processing_exhausted" });
      expect(await new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot).ciphertextExists(held.storageKey)).toBe(false);
      expect((await getDb().select({ status: imapIngestionAttachments.status, purgePending: imapIngestionAttachments.purgePending }).from(imapIngestionAttachments).where(eq(imapIngestionAttachments.messageId, receiptId)))[0]).toMatchObject({ status: "rejected", purgePending: false });
      expect(await getDb().select({ id: imapIngestionStagingObjects.id }).from(imapIngestionStagingObjects).where(eq(imapIngestionStagingObjects.messageId, receiptId))).toHaveLength(0);
    } finally {
      setImapClientFactoryForTests(undefined);
      await fixture.cleanup();
    }
  });

  it("records discard purge intent before an injected storage failure and retries safely", async () => {
    const fixture = await createIntegrationFixture("imap-discard-purge-intent");
    try {
      const receiptId = randomUUID();
      const leaseToken = randomUUID();
      const held = await holdAttachmentBytes({ bytes: Buffer.from("discard ciphertext"), displayName: "discard.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId });
      await getDb().insert(imapIngestionMessages).values({ id: receiptId, mailbox: "discard", mailboxUidValidity: "77", mailboxUid: 911, recipientAliasSha256: "discard", userId: fixture.users.member.id, status: "pending_review", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "pending" });
      await getDb().insert(imapIngestionAttachments).values({ id: held.id, messageId: receiptId, displayName: held.displayName, mediaType: held.mediaType, sizeBytes: held.sizeBytes, ...await sealedHash(receiptId, held.id, held.contentSha256), storageKey: held.storageKey, ciphertextSize: held.ciphertextSize, ...held.envelope, status: "stored" });
      await getDb().insert(imapIngestionStagingObjects).values({ messageId: receiptId, leaseToken, storageKey: held.storageKey, status: "committed" });
      setImapHoldingPurgeImplementationForTests(async () => { throw new Error("injected discard purge failure"); });

      await expect(discardImapReviewItem(fixture.users.member.id, receiptId)).rejects.toMatchObject({ code: "staging_purge_failed" });
      const [pendingPurge] = await getDb().select({ status: imapIngestionAttachments.status, purgePending: imapIngestionAttachments.purgePending }).from(imapIngestionAttachments).where(eq(imapIngestionAttachments.id, held.id));
      expect(pendingPurge).toMatchObject({ status: "stored", purgePending: true });
      expect(await new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot).ciphertextExists(held.storageKey)).toBe(true);

      setImapHoldingPurgeImplementationForTests(undefined);
      await discardImapReviewItem(fixture.users.member.id, receiptId);
      expect((await getDb().select({ status: imapIngestionMessages.status }).from(imapIngestionMessages).where(eq(imapIngestionMessages.id, receiptId)))[0].status).toBe("discarded");
      expect((await getDb().select({ status: imapIngestionAttachments.status, purgePending: imapIngestionAttachments.purgePending }).from(imapIngestionAttachments).where(eq(imapIngestionAttachments.messageId, receiptId)))[0]).toMatchObject({ status: "rejected", purgePending: false });
      expect(await new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot).ciphertextExists(held.storageKey)).toBe(false);
    } finally {
      setImapHoldingPurgeImplementationForTests(undefined);
      await fixture.cleanup();
    }
  });

  /* Release audit #1316: the document-storage sweep deletes any object older
     than a day that no document row references. A mail attachment held for
     review is referenced only by imap_ingestion_attachments, so a review that
     waits past 24 hours must not lose its bytes to that sweep, while a
     genuinely unreferenced object of the same age is still collected. */
  it("keeps a held mail attachment older than a day through the document-storage sweep but still deletes an unreferenced object", async () => {
    const fixture = await createIntegrationFixture("imap-held-survives-storage-sweep");
    try {
      const config = getDocumentConfig();
      const storage = new LocalDocumentStorage(config.storageRoot, config.quarantineRoot);
      const objectFile = (storageKey: string) => join(config.storageRoot, "objects", storageKey.slice(0, 2), storageKey.slice(2, 4), `${storageKey}.bin`);
      // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
      const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1_000);

      const plaintext = Buffer.from("held attachment awaiting review for more than a day");
      const receiptId = randomUUID();
      const held = await holdAttachmentBytes({ bytes: plaintext, displayName: "held.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId });
      await getDb().insert(imapIngestionMessages).values({ id: receiptId, mailbox: "held-sweep", mailboxUidValidity: "77", mailboxUid: 960, recipientAliasSha256: "held-sweep", userId: fixture.users.member.id, status: "pending_review", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "sent" });
      await getDb().insert(imapIngestionAttachments).values({ id: held.id, messageId: receiptId, displayName: held.displayName, mediaType: held.mediaType, sizeBytes: held.sizeBytes, ...await sealedHash(receiptId, held.id, held.contentSha256), storageKey: held.storageKey, ciphertextSize: held.ciphertextSize, ...held.envelope, status: "stored" });

      const orphanKey = storage.createStorageKey();
      await storage.writeCiphertext(orphanKey, Buffer.from("unreferenced ciphertext"));

      await utimes(objectFile(held.storageKey), twentyFiveHoursAgo, twentyFiveHoursAgo);
      await utimes(objectFile(orphanKey), twentyFiveHoursAgo, twentyFiveHoursAgo);

      await reconcileDocumentStorage();

      expect(await storage.ciphertextExists(held.storageKey)).toBe(true);
      const bytes = await readHeldImapAttachment(held, { recipientUserId: fixture.users.member.id, receiptId });
      expect(bytes.equals(plaintext)).toBe(true);
      expect(await storage.ciphertextExists(orphanKey)).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it("attaches a mailbox attachment on the next approval when its first transfer failed writing ciphertext (#1316)", async () => {
    const fixture = await createIntegrationFixture("imap-attachment-retry-after-transfer-failure");
    try {
      const receiptId = randomUUID();
      const held = await holdAttachmentBytes({ bytes: syntheticPdf("mailbox transfer retry"), displayName: "retry.pdf", mediaType: "application/pdf", recipientUserId: fixture.users.member.id, receiptId });
      await getDb().insert(imapIngestionMessages).values({
        id: receiptId, mailbox: "private", mailboxUidValidity: "transfer-retry", mailboxUid: 970,
        recipientAliasSha256: "transfer-retry", userId: fixture.users.member.id, householdId: fixture.household.id,
        status: "pending_review", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "pending",
      });
      await getDb().insert(imapIngestionAttachments).values({
        id: held.id, messageId: receiptId, displayName: held.displayName, mediaType: held.mediaType, sizeBytes: held.sizeBytes,
        ...await sealedHash(receiptId, held.id, held.contentSha256), storageKey: held.storageKey, ciphertextSize: held.ciphertextSize, ...held.envelope, status: "stored",
      });
      const input = {
        operationId: randomUUID(),
        source: { kind: "mailbox_draft" as const, receiptId, draftVersion: 1 },
        householdId: fixture.household.id,
        sectionId: fixture.section.id,
        action: "create_separate" as const,
        item: { title: "Mailbox transfer retry value", currency: "GBP", status: "active" },
        attachmentIds: [held.id],
      };

      // The held copy is already written; only the transfer into a document
      // fails, so the next seal into an object is the document's. (This spied
      // on writeCiphertext until #1567 moved the upload to sealQuarantine, after
      // which the spy never fired and the test failed on its own count.)
      const writeFailure = vi.spyOn(LocalDocumentStorage.prototype, "sealQuarantine")
        .mockRejectedValueOnce(new Error("synthetic ciphertext write outage"));
      try {
        const first = await approveReviewedIntake(fixture.users.member.id, input).then((result) => result, (error: unknown) => error);
        expect(writeFailure).toHaveBeenCalledTimes(1);
        if (!(first instanceof Error)) {
          expect((first as { attachedAttachmentIds?: string[] }).attachedAttachmentIds ?? []).not.toContain(held.id);
        }
      } finally {
        writeFailure.mockRestore();
      }

      const second = await approveReviewedIntake(fixture.users.member.id, input);
      expect(second.outcome).toBe("approved");
      expect(second.attachmentState).toBe("attached");
      expect(second.attachedAttachmentIds).toContain(held.id);
      const [staged] = await getDb().select({ assignedDocumentId: imapIngestionAttachments.assignedDocumentId }).from(imapIngestionAttachments).where(eq(imapIngestionAttachments.id, held.id));
      expect(staged?.assignedDocumentId).toBeTruthy();
      const [document] = await getDb().select({ lifecycle: documents.lifecycle }).from(documents).where(eq(documents.id, staged!.assignedDocumentId!));
      expect(document?.lifecycle).toBe("available");
    } finally {
      await fixture.cleanup();
    }
  });
});
