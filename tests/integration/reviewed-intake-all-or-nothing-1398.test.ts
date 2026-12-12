/**
 * #1398: approving a mailbox draft is all or nothing (stage every attachment,
 * scan again, then create the item and bind the documents in one transaction).
 * A failure leaves no item and no bound document, keeps the mail and its held
 * files in the inbox, and tells the member once by mail (the card) and push.
 *
 * Failure is injected the way reviewed-intake.test.ts does it: a spy on
 * LocalDocumentStorage.sealQuarantine. The scanner is the same
 * `scanFileWithClamAv` mock as imap-attachment-processing.test.ts.
 */
import { randomUUID } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { auditLog, documents, memberships, metadataKeys, imapIngestionAttachments, imapIngestionMessages, items, pushSubscriptions, userPreferences, users } from "@/db/schema";
import { queueApprovalNotice, APPROVAL_NOTICE_ENTITY } from "@/server/mail-in/approval-notice";
import { uploadItemDocument } from "@/server/document-repository";
import { setImapHoldingPurgeImplementationForTests } from "@/server/mail-in/imap-attachment-holding";
import { requireReceiptMetadataWriter } from "@/server/metadata/fields";
import { sql } from "drizzle-orm";
import { readDocumentDownload } from "@/server/document-repository";
import { getDocumentConfig } from "@/server/documents/config";
import { LocalDocumentStorage, openDocumentStorage } from "@/server/documents/storage";
import { scanFileWithClamAv } from "@/server/documents/scanner";
import { scanAndHoldImapAttachment } from "@/server/mail-in/imap-attachment-holding";
import { assignImapReceiptHousehold, listImapInbox, discardImapReviewItem, purgeExpiredImapStaging } from "@/server/mail-in/imap-inbox";
import { resetDocumentConfigForTests } from "@/server/documents/config";
import { getDocumentHealth } from "@/server/document-health";
import { hardDeleteHousehold, purgeExpiredHouseholds, requestHouseholdDeletion } from "@/server/household-lifecycle";
import { openMetadataReader } from "@/server/metadata/fields";
import { getNotificationWorkerConfig, runNotificationCycle, type PushNotification, type SmtpNotification } from "@/server/notification-worker";
import { approveReviewedIntake, canonicalReviewedIntakeHash } from "@/server/reviewed-intake";
import { cleanupIntegrationEnvironment, createIntegrationFixture, withRequiredScanMode, type IntegrationFixture } from "./support/fixtures";
import { until } from "../../scripts/test-wait.mjs";
import { syntheticPdf } from "../support/synthetic-documents";
import { visibleText } from "../support/mail-card";
import { sealedHash } from "./support/imap-attachment-seed";

/** Faults the review-findings tests switch on; off unless a test sets them. */
const faults = vi.hoisted(() => ({ refuseUploadBeforeReading: false, openedStreams: [] as Array<{ destroyed: boolean }>, throwAfterBind: false, throwBeforeBind: false, readsBroken: false, documentReadsBroken: false, failBindLock: false, reads: [] as string[], flaggedCleanupReadFails: false,
  /* #1832: holds the first matching call so a test can reclaim the claim while that attempt is still running. */
  holdUpsert: null as null | { reached: () => void; release: Promise<void> },
  holdAfterUpload: null as null | { documentId: string; reached: () => void; release: Promise<void> } }));

vi.mock("@/server/workspace-repository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/workspace-repository")>();
  return {
    ...actual,
    applyWorkspaceCommand: async (...args: Parameters<typeof actual.applyWorkspaceCommand>) => {
      if (faults.throwBeforeBind) {
        // The bind rolls back (nothing commits), and the check that would tell is broken too.
        faults.throwBeforeBind = false;
        faults.readsBroken = true;
        throw new Error("synthetic failure before the bind committed");
      }
      if (faults.holdUpsert && (args[2] as { type?: string }).type === "item.upsert") {
        const hold = faults.holdUpsert;
        faults.holdUpsert = null;
        hold.reached();
        await hold.release;
      }
      const result = await actual.applyWorkspaceCommand(...args);
      if (faults.throwAfterBind) {
        // The command committed; what the caller then sees is a failure, and so are its reads after it.
        faults.throwAfterBind = false;
        faults.readsBroken = true;
        throw new Error("synthetic failure after the bind committed");
      }
      return result;
    },
  };
});

/*
 * A-S6 (attach_existing): the bind transaction fails when it locks the item, and from then on reads of the
 * documents table fail too, so "did the bind commit?" cannot be answered. Off unless a test arms it.
 */
vi.mock("@/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/db")>();
  const guarded = <T extends object>(builder: T, onFrom: (table: unknown) => void): T => new Proxy(builder, {
    get(inner, property, receiver) {
      const member = Reflect.get(inner, property, receiver);
      if (typeof member !== "function") return member;
      if (property !== "from") return member.bind(inner);
      return (table: unknown, ...rest: unknown[]) => { onFrom(table); return (member as (...a: unknown[]) => unknown).call(inner, table, ...rest); };
    },
  });
  return {
    ...actual,
    getDb: (...args: Parameters<typeof actual.getDb>) => {
      const db = actual.getDb(...args);
      return new Proxy(db, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (typeof value !== "function") return value;
          if (property === "select") {
            return (...selectArgs: unknown[]) => guarded((value as (...a: unknown[]) => object).apply(target, selectArgs), (table) => {
              if (faults.documentReadsBroken && table === documents) throw new Error("synthetic documents read failure");
            });
          }
          if (property === "transaction") {
            return (callback: (tx: object) => unknown, ...rest: unknown[]) => (value as (...a: unknown[]) => unknown).call(target, (tx: Record<string, unknown>) => {
              if (!faults.failBindLock) return callback(tx);
              return callback(new Proxy(tx, {
                get(inner, innerProperty, innerReceiver) {
                  const member = Reflect.get(inner, innerProperty, innerReceiver);
                  if (typeof member !== "function") return member;
                  if (innerProperty !== "select") return member.bind(inner);
                  return (...selectArgs: unknown[]) => guarded((member as (...a: unknown[]) => object).apply(inner, selectArgs), (table) => {
                    if (faults.failBindLock && table === items) {
                      faults.failBindLock = false;
                      faults.documentReadsBroken = true;
                      throw new Error("synthetic failure locking the item to bind");
                    }
                  });
                },
              }));
            }, ...rest);
          }
          return value.bind(target);
        },
      });
    },
  };
});

vi.mock("@/server/metadata/fields", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/metadata/fields")>();
  return {
    ...actual,
    openMetadataReader: async (...args: Parameters<typeof actual.openMetadataReader>) => {
      faults.reads.push(String(args[0]));
      if (faults.readsBroken) throw new Error("synthetic read failure");
      return actual.openMetadataReader(...args);
    },
  };
});

/* The flagged-copy cleanup's database read, failing on demand (it is the select inside purgeFlaggedCopies). */
vi.mock("@/server/mail-in/imap-attachment-holding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/mail-in/imap-attachment-holding")>();
  return {
    ...actual,
    purgeFlaggedCopies: async (...args: Parameters<typeof actual.purgeFlaggedCopies>) => {
      if (faults.flaggedCleanupReadFails) throw new Error("synthetic read failure in the flagged-copy cleanup");
      return actual.purgeFlaggedCopies(...args);
    },
  };
});

/* #1832: the upload of one named attachment parks after it is staged, before the approval binds it. */
vi.mock("@/server/document-repository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/document-repository")>();
  return {
    ...actual,
    uploadItemDocument: async (...args: Parameters<typeof actual.uploadItemDocument>) => {
      /* X-F1: refused (the approver lost access) before a byte of the body is read. */
      if (faults.refuseUploadBeforeReading) throw new Error("synthetic refusal before the body is read");
      const result = await actual.uploadItemDocument(...args);
      const hold = faults.holdAfterUpload;
      if (hold && args[0].documentId === hold.documentId) {
        faults.holdAfterUpload = null;
        hold.reached();
        await hold.release;
      }
      return result;
    },
  };
});

/* X-F1: every read stream the approval opens, so a test can see which were closed. */
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    createReadStream: (...args: Parameters<typeof actual.createReadStream>) => {
      const stream = actual.createReadStream(...args);
      faults.openedStreams.push(stream);
      return stream;
    },
  };
});

vi.mock("@/server/documents/scanner", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/documents/scanner")>(),
  scanFileWithClamAv: vi.fn(async () => ({ status: "clean" as const })),
}));

const scan = vi.mocked(scanFileWithClamAv);
const TITLE = "Held attachment value";
/* The rework spec (#1398 notes 56204, 56230, 56245): one wording for every failure, no title in it. */
const HEADLINE = "Orbit couldn't add your email — please login and try again";
const BODY = "A server error occurred and your mail couldn't be added. The email and attachments are waiting for review in your inbox";
const SCANNER_AWAY = "not added — the virus scanner is away; your mail is kept, try again later.";

beforeEach(() => { scan.mockReset(); scan.mockResolvedValue({ status: "clean" }); });
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { await cleanupIntegrationEnvironment(); });

async function seedMail(fixture: IntegrationFixture, labels: string[], padBytes = 0) {
  const receiptId = randomUUID();
  await getDb().insert(imapIngestionMessages).values({
    id: receiptId, mailbox: "private", mailboxUidValidity: `aon-${receiptId.slice(0, 8)}`, mailboxUid: 1,
    recipientAliasSha256: `aon-${receiptId.slice(0, 8)}`,
    userId: fixture.users.member.id, householdId: fixture.household.id, draftVersion: 1, status: "pending_review",
    expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "pending",
  });
  const attachments: Array<{ id: string; storageKey: string; bytes: Uint8Array }> = [];
  for (const label of labels) {
    const base = syntheticPdf(label);
    /* A trailing PDF comment: a larger file, so a stream over it is not read to its end by the first pull. */
    const bytes = padBytes > 0 ? Buffer.concat([base, Buffer.from(`\n%${"x".repeat(padBytes)}\n`)]) : base;
    const held = await scanAndHoldImapAttachment({
      bytes, filename: `${label}.pdf`, declaredMediaType: "application/pdf",
      recipientUserId: fixture.users.member.id, receiptId,
    });
    await getDb().insert(imapIngestionAttachments).values({
      id: held.id, messageId: receiptId, displayName: held.displayName, mediaType: held.mediaType, sizeBytes: held.sizeBytes,
      ...await sealedHash(receiptId, held.id, held.contentSha256), storageKey: held.storageKey, ciphertextSize: held.ciphertextSize, ...held.envelope, status: "stored",
    });
    attachments.push({ id: held.id, storageKey: held.storageKey, bytes });
  }
  return { receiptId, attachments };
}

const requestFor = (fixture: IntegrationFixture, receiptId: string, attachmentIds: string[], operationId = randomUUID()) => ({
  operationId,
  source: { kind: "mailbox_draft" as const, receiptId, draftVersion: 1 },
  householdId: fixture.household.id,
  sectionId: fixture.section.id,
  action: "create_separate" as const,
  item: { title: TITLE, currency: "GBP", status: "active" as const },
  attachmentIds,
});

/** Runs the approval and returns what it gave back or threw, never rejecting. */
const attempt = (userId: string, input: Parameters<typeof approveReviewedIntake>[1]) =>
  approveReviewedIntake(userId, input).then((result) => ({ result, error: undefined as unknown }), (error: unknown) => ({ result: undefined, error }));

const itemIds = async (fixture: IntegrationFixture) =>
  (await getDb().select({ id: items.id }).from(items).where(eq(items.householdId, fixture.household.id))).map((row) => row.id).sort();

/** Documents of the household that belong to an item (staged, unbound ones have none). */
const boundDocuments = async (fixture: IntegrationFixture) =>
  (await getDb().select({ id: documents.id, itemId: documents.itemId, sealedItemId: documents.sealedItemId }).from(documents)
    .where(eq(documents.householdId, fixture.household.id))).filter((row) => row.itemId !== null || row.sealedItemId !== null);

const receiptOf = async (receiptId: string) => (await getDb().select({
  status: imapIngestionMessages.status, failureCode: imapIngestionMessages.failureCode,
  approvalOperationId: imapIngestionMessages.approvalOperationId, approvedItemId: imapIngestionMessages.approvedItemId,
}).from(imapIngestionMessages).where(eq(imapIngestionMessages.id, receiptId)))[0]!;

const heldRows = async (receiptId: string) => (await getDb().select({
  id: imapIngestionAttachments.id, status: imapIngestionAttachments.status, assignedDocumentId: imapIngestionAttachments.assignedDocumentId,
}).from(imapIngestionAttachments).where(eq(imapIngestionAttachments.messageId, receiptId))).sort((a, b) => a.id.localeCompare(b.id));

async function expectHeldFileKept(storageKey: string) {
  await expect(access(join(getDocumentConfig().storageRoot, "objects", storageKey.slice(0, 2), storageKey.slice(2, 4), `${storageKey}.bin`))).resolves.toBeUndefined();
}

/** The second upload's ciphertext write fails; the first goes through. */
function failSecondUpload() {
  const original = LocalDocumentStorage.prototype.sealQuarantine;
  let calls = 0;
  return vi.spyOn(LocalDocumentStorage.prototype, "sealQuarantine").mockImplementation(function (this: LocalDocumentStorage, ...args: Parameters<typeof original>) {
    calls += 1;
    if (calls === 2) return Promise.reject(new Error("synthetic document store outage"));
    return original.apply(this, args);
  });
}

async function expectNothingChanged(fixture: IntegrationFixture, receiptId: string, held: Array<{ id: string; storageKey: string }>, before: { items: string[]; bound: number }) {
  expect(await itemIds(fixture), "no item exists").toEqual(before.items);
  expect(await boundDocuments(fixture), "no document is bound").toHaveLength(before.bound);
  expect(await receiptOf(receiptId)).toMatchObject({ status: "pending_review", failureCode: null, approvalOperationId: null, approvedItemId: null });
  expect(await heldRows(receiptId)).toEqual(held.map(({ id }) => ({ id, status: "stored", assignedDocumentId: null })).sort((a, b) => a.id.localeCompare(b.id)));
  for (const { storageKey } of held) await expectHeldFileKept(storageKey);
  const listed = (await listImapInbox(fixture.users.member.id)).receipts.find((row) => row.id === receiptId);
  expect(listed, "the mail is still in the inbox").toBeDefined();
}

describe("mail approval is all or nothing (#1398)", () => {
  it("a failing document store on the 2nd attachment leaves no item, the mail intact with its held files, still approvable", async () => {
    const fixture = await createIntegrationFixture("aon-store-failure");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["aon-one", "aon-two"]);
      const before = { items: await itemIds(fixture), bound: (await boundDocuments(fixture)).length };
      failSecondUpload();

      const outcome = await attempt(fixture.users.member.id, requestFor(fixture, receiptId, attachments.map(({ id }) => id)));

      expect(outcome.error ?? outcome.result, "the approval did not report success").not.toMatchObject({ outcome: expect.stringMatching(/^(approved|partial_success)$/u) });
      await expectNothingChanged(fixture, receiptId, attachments, before);
    });
  }, 60_000);

  it("X-F1: an upload refused before its body is read closes the held attachment's file stream", async () => {
    const fixture = await createIntegrationFixture("aon-stream-closed");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["aon-stream"], 2 * 1024 * 1024);
      faults.openedStreams.length = 0;
      faults.refuseUploadBeforeReading = true;
      try {
        await attempt(fixture.users.member.id, requestFor(fixture, receiptId, attachments.map(({ id }) => id)));
      } finally {
        faults.refuseUploadBeforeReading = false;
      }
      await until("the held file's streams are closed", () => faults.openedStreams.length > 0 && faults.openedStreams.every((stream) => stream.destroyed));

      expect(faults.openedStreams.length, "the approval opened the held file").toBeGreaterThan(0);
      expect(faults.openedStreams.filter((stream) => !stream.destroyed), "streams left open").toHaveLength(0);
    });
  }, 60_000);

  it("scanner unreachable at approval refuses up front with the member's wording and creates nothing", async () => {
    const fixture = await createIntegrationFixture("aon-scanner-away");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["aon-away"]);
      const before = { items: await itemIds(fixture), bound: (await boundDocuments(fixture)).length };
      scan.mockClear();
      scan.mockResolvedValue({ status: "error", reason: "unavailable" });

      const outcome = await attempt(fixture.users.member.id, requestFor(fixture, receiptId, attachments.map(({ id }) => id)));

      expect(scan, "approval scanned the attachment again").toHaveBeenCalled();
      expect(outcome.error, "refused, not returned").toBeInstanceOf(Error);
      expect((outcome.error as Error).message).toBe(SCANNER_AWAY);
      await expectNothingChanged(fixture, receiptId, attachments, before);
    });
  }, 60_000);

  it("an attachment that now scans as infected refuses the approval and creates nothing", async () => {
    const fixture = await createIntegrationFixture("aon-infected");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["aon-clean", "aon-now-infected"]);
      const before = { items: await itemIds(fixture), bound: (await boundDocuments(fixture)).length };
      scan.mockClear();
      scan.mockResolvedValue({ status: "infected", signature: "Synthetic.Test.Signature" });

      const outcome = await attempt(fixture.users.member.id, requestFor(fixture, receiptId, attachments.map(({ id }) => id)));

      expect(scan, "approval scanned the attachments again").toHaveBeenCalled();
      expect(outcome.error ?? outcome.result, "the approval did not report success").not.toMatchObject({ outcome: expect.stringMatching(/^(approved|partial_success)$/u) });
      expect(await itemIds(fixture), "no item exists").toEqual(before.items);
      expect(await boundDocuments(fixture), "no document is bound").toHaveLength(before.bound);
      expect(await receiptOf(receiptId)).toMatchObject({ approvedItemId: null });
      expect((await receiptOf(receiptId)).status).not.toMatch(/^(completed|recoverable)$/u);
    });
  }, 60_000);

  it("a second approval after a failure succeeds: exactly one item with every attachment bound", async () => {
    const fixture = await createIntegrationFixture("aon-second-approval");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["aon-again-one", "aon-again-two"]);
      const ids = attachments.map(({ id }) => id);
      const before = await itemIds(fixture);
      const spy = failSecondUpload();
      expect((await attempt(fixture.users.member.id, requestFor(fixture, receiptId, ids))).result).toBeUndefined();
      spy.mockRestore();

      const second = await attempt(fixture.users.member.id, requestFor(fixture, receiptId, ids));

      expect(second.error).toBeUndefined();
      expect(second.result).toMatchObject({ outcome: "approved", attachmentState: "attached" });
      expect([...second.result!.attachedAttachmentIds].sort()).toEqual([...ids].sort());
      const after = await itemIds(fixture);
      expect(after).toHaveLength(before.length + 1);
      expect(after).toContain(second.result!.itemId);
      const rows = await heldRows(receiptId);
      expect(rows.every((row) => row.status === "assigned" && row.assignedDocumentId !== null)).toBe(true);
      for (const row of rows) {
        expect((await readDocumentDownload(fixture.users.member.id, row.assignedDocumentId!)).bytes.length).toBeGreaterThan(0);
      }
      expect(await receiptOf(receiptId)).toMatchObject({ status: "completed", approvedItemId: second.result!.itemId });
    });
  }, 60_000);

  /* #1823 A-F10: a staged attachment whose row settled as rejected with no malware code is "no longer available" (409), like the discard replay, not a 404. */
  it("A-F10: retrying an attachment whose row settled rejected without a malware code answers 409 no longer available, not 404", async () => {
    const fixture = await createIntegrationFixture("aon-a-f10-rejected");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["a-f10-one", "a-f10-two"]);
      await getDb().update(imapIngestionAttachments).set({ status: "rejected", purgeFailureCode: null }).where(eq(imapIngestionAttachments.id, attachments[0]!.id));
      const before = await itemIds(fixture);

      const outcome = await attempt(fixture.users.member.id, requestFor(fixture, receiptId, attachments.map(({ id }) => id)));

      expect(outcome.result).toBeUndefined();
      expect(outcome.error).toMatchObject({ status: 409 });
      expect((outcome.error as Error).message).toMatch(/no longer available/u);
      expect((outcome.error as { code?: string }).code).not.toBe("attachment_not_found");
      expect(await itemIds(fixture)).toEqual(before);
    });
  }, 60_000);

  /* #1823 A-R3: a copy left by a restart mid-staging, sealed under another key, is dead whatever its lifecycle. */
  it.each(["scanning", "quarantined"] as const)("A-R3: an unbound %s copy sealed under another key does not stop the retry: it is removed and the approval succeeds", async (lifecycle) => {
    const fixture = await createIntegrationFixture(`aon-a-r3-${lifecycle}`);
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, [`a-r3-${lifecycle}`]);
      const attachment = attachments[0]!;
      const staleSealedItemId = randomUUID();
      const staleContentSha256 = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
      await getDb().insert(documents).values({
        id: attachment.id, householdId: fixture.household.id, itemId: null, sealedItemId: staleSealedItemId,
        uploadedByUserId: fixture.users.member.id, displayName: "left-by-a-restart.pdf", mediaType: "application/pdf",
        sizeBytes: attachment.bytes.length, contentSha256: staleContentSha256,
        lifecycle, scanStatus: "pending",
      });
      const before = await itemIds(fixture);

      const outcome = await attempt(fixture.users.member.id, requestFor(fixture, receiptId, [attachment.id]));

      expect(outcome.error).toBeUndefined();
      expect(outcome.result).toMatchObject({ outcome: "approved", attachmentState: "attached" });
      expect(await itemIds(fixture)).toHaveLength(before.length + 1);
      expect([...outcome.result!.attachedAttachmentIds]).toEqual([attachment.id]);
      const doc = (await getDb().select({ itemId: documents.itemId, sealedItemId: documents.sealedItemId, contentSha256: documents.contentSha256 }).from(documents).where(eq(documents.id, attachment.id)))[0];
      expect(doc?.itemId, "bound to the new item").toBe(outcome.result!.itemId);
      // The test's name says the dead copy is removed: a row that kept its
      // stale key and only gained an item id would be bound but unreadable,
      // because reads open a document under sealedItemId before itemId.
      expect(doc?.sealedItemId, "the dead copy's stale key is gone").not.toBe(staleSealedItemId);
      expect(doc?.contentSha256, "the dead copy's stale hash is gone").not.toBe(staleContentSha256);
      expect(doc?.sealedItemId ?? doc?.itemId, "sealed under the new item").toBe(outcome.result!.itemId);
      const [held] = await heldRows(receiptId);
      expect(held?.assignedDocumentId, "the held attachment points at the document").toBe(attachment.id);
      const download = await readDocumentDownload(fixture.users.member.id, attachment.id);
      expect(Buffer.from(download.bytes).equals(Buffer.from(attachment.bytes)), "the attached document opens and holds the mail's bytes").toBe(true);
    });
  }, 60_000);

  describe("telling the member", () => {
    const cycleTime = new Date("2026-03-29T08:00:00.000Z");

    async function cycle(mail: SmtpNotification[], push: PushNotification[]) {
      await runNotificationCycle({
        ...getNotificationWorkerConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv),
        smtpUrl: "smtp://smtp.invalid.example:587", smtpSecurity: "starttls", smtpFrom: "Orbit <orbit@example.invalid>",
        vapidSubject: "mailto:orbit@example.invalid", vapidPublicKey: "test-vapid-public-key", vapidPrivateKey: "fake-vapid-key",
        pollMilliseconds: 60_000, maxAttempts: 3,
      }, {
        now: () => cycleTime,
        providers: { async sendEmail(n) { mail.push(n); }, async sendPush(n) { push.push(n); } },
      });
    }

    async function failedApproval(label: string, switches: { email: boolean; push: boolean }) {
      const fixture = await createIntegrationFixture(label);
      await getDb().update(userPreferences).set({ emailNotifications: switches.email, pushNotifications: switches.push })
        .where(eq(userPreferences.userId, fixture.users.member.id));
      await getDb().insert(pushSubscriptions).values({
        userId: fixture.users.member.id, endpoint: `https://push.invalid.example/${fixture.users.member.id}`, p256dh: "fixture-p256dh", auth: "fixture-auth",
      });
      const { receiptId, attachments } = await seedMail(fixture, ["aon-note-one", "aon-note-two"]);
      const input = requestFor(fixture, receiptId, attachments.map(({ id }) => id));
      const spy = failSecondUpload();
      await attempt(fixture.users.member.id, input);
      return { fixture, input, spy };
    }

    const told = (mail: SmtpNotification[], fixture: IntegrationFixture) =>
      mail.filter((m) => m.to === fixture.users.member.email && m.subject === HEADLINE);
    const pushed = (push: PushNotification[]) =>
      push.filter((p) => p.payload.body === BODY);

    it("sends one card mail and one web push, and no more on later cycles or on the sender's retry of the same request", async () => {
      await withRequiredScanMode(async () => {
        const { fixture, input } = await failedApproval("aon-notify-on", { email: true, push: true });
        const mail: SmtpNotification[] = [];
        const push: PushNotification[] = [];

        await cycle(mail, push);
        await cycle(mail, push);
        await attempt(fixture.users.member.id, input); // the sender retries the same request; the store still fails
        await cycle(mail, push);

        const sent = told(mail, fixture);
        expect(sent).toHaveLength(1);
        expect(sent[0]!.subject).toBe(HEADLINE);
        const html = sent[0]!.html ?? "";
        expect(visibleText(html)).toContain(HEADLINE);
        expect(html, "the ratified card, no images").not.toMatch(/<img|<svg|<link/iu);
        expect(pushed(push)).toHaveLength(1);
      });
    }, 60_000);

    it("sends neither when the member's switches are off", async () => {
      await withRequiredScanMode(async () => {
        const { fixture } = await failedApproval("aon-notify-off", { email: false, push: false });
        const mail: SmtpNotification[] = [];
        const push: PushNotification[] = [];

        await cycle(mail, push);

        expect(told(mail, fixture)).toHaveLength(0);
        expect(pushed(push)).toHaveLength(0);
      });
    }, 60_000);

    it("obeys each switch on its own: mail only when push is off", async () => {
      await withRequiredScanMode(async () => {
        const { fixture } = await failedApproval("aon-notify-mail-only", { email: true, push: false });
        const mail: SmtpNotification[] = [];
        const push: PushNotification[] = [];

        await cycle(mail, push);

        expect(told(mail, fixture)).toHaveLength(1);
        expect(pushed(push)).toHaveLength(0);
      });
    }, 60_000);
  });

  it("a receipt left recoverable before the upgrade still retries by today's path and finishes with one item", async () => {
    const fixture = await createIntegrationFixture("aon-legacy-recoverable");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["aon-legacy"]);
      const input = requestFor(fixture, receiptId, attachments.map(({ id }) => id));
      // What the old code left behind: the item exists (its id is the operation id), the receipt is recoverable.
      await approveReviewedIntake(fixture.users.member.id, { ...input, source: { kind: "direct_upload" as const }, attachmentIds: [] });
      const [made] = await getDb().select({ id: items.id }).from(items).where(and(eq(items.householdId, fixture.household.id), eq(items.id, input.operationId)));
      expect(made, "the item the old code had already made").toBeDefined();
      const metadata = await openMetadataReader(fixture.household.id);
      expect(metadata).toBeDefined();
      await getDb().update(imapIngestionMessages).set({
        status: "recoverable", failureCode: "attachment_transfer_failed", approvalOperationId: input.operationId,
        approvalResultId: randomUUID(), approvalRequestSha256: canonicalReviewedIntakeHash(input), approvedItemId: input.operationId,
        approvalStartedAt: new Date(Date.now() - 60_000),
      }).where(eq(imapIngestionMessages.id, receiptId));
      const before = await itemIds(fixture);

      const retry = await attempt(fixture.users.member.id, input);

      expect(retry.error).toBeUndefined();
      expect(retry.result).toMatchObject({ outcome: "approved", itemId: input.operationId, attachmentState: "attached" });
      expect(await itemIds(fixture)).toEqual(before);
      expect(await receiptOf(receiptId)).toMatchObject({ status: "completed", approvedItemId: input.operationId });
      expect((await heldRows(receiptId))[0]).toMatchObject({ status: "assigned" });
    });
  }, 60_000);
});

/* ---- Review findings on #1398 ---- */

describe("review findings on mail approval (#1398)", () => {
  const cycleTime = new Date("2026-03-29T08:00:00.000Z");
  const workerConfig = () => ({
    ...getNotificationWorkerConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv),
    smtpUrl: "smtp://smtp.invalid.example:587", smtpSecurity: "starttls" as const, smtpFrom: "Orbit <orbit@example.invalid>",
    vapidSubject: "mailto:orbit@example.invalid", vapidPublicKey: "test-vapid-public-key", vapidPrivateKey: "fake-vapid-key",
    pollMilliseconds: 60_000, maxAttempts: 3,
  });
  const runCycle = (providers: { sendEmail(n: SmtpNotification): Promise<void>; sendPush(n: PushNotification): Promise<void> }) =>
    runNotificationCycle(workerConfig(), { now: () => cycleTime, providers });

  /** A pending_review receipt with a queued "could not add" notice, as a failed approval leaves it. */
  async function queuedNotice(fixture: IntegrationFixture, title: string) {
    const receiptId = randomUUID();
    await getDb().insert(imapIngestionMessages).values({
      id: receiptId, mailbox: "private", mailboxUidValidity: `nt-${receiptId.slice(0, 8)}`, mailboxUid: 1,
      recipientAliasSha256: `nt-${receiptId.slice(0, 8)}`,
      userId: fixture.users.member.id, householdId: fixture.household.id, draftVersion: 1, status: "pending_review",
      expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "pending",
    });
    const operationId = randomUUID();
    const cipher = await requireReceiptMetadataWriter(fixture.household.id);
    await queueApprovalNotice(getDb(), cipher, {
      operationId, userId: fixture.users.member.id, householdId: fixture.household.id, receiptId, title, reason: "approval_failed",
    });
    return { receiptId, operationId };
  }
  const noticeRow = async (receiptId: string) => (await getDb().select({ id: auditLog.id, changes: auditLog.changes }).from(auditLog)
    .where(and(eq(auditLog.entityType, APPROVAL_NOTICE_ENTITY), eq(auditLog.entityId, receiptId))))[0]!;

  it("notice starvation: more than 25 notices that can never send do not block a newer deliverable one; they reach a final state", async () => {
    const stuck = await createIntegrationFixture("aon-starve-stuck");
    const good = await createIntegrationFixture("aon-starve-good");
    for (const fixture of [stuck, good]) {
      await getDb().update(userPreferences).set({ emailNotifications: true, pushNotifications: false }).where(eq(userPreferences.userId, fixture.users.member.id));
    }
    await getDb().update(users).set({ emailEnc: "unreadable-ciphertext" }).where(eq(users.id, stuck.users.member.id));
    const stuckReceipts: string[] = [];
    for (let index = 0; index < 26; index += 1) stuckReceipts.push((await queuedNotice(stuck, `Stuck ${index}`)).receiptId);
    const { receiptId: goodReceipt } = await queuedNotice(good, "Deliverable newer notice");
    const mail: SmtpNotification[] = [];
    const providers = { async sendEmail(n: SmtpNotification) { mail.push(n); }, async sendPush() {} };

    // Each cycle's clock moves two hours on, past the longest backoff delay (1 minute doubling, capped at 1 hour).
    const cycleAt = (step: number) => runNotificationCycle(workerConfig(), { now: () => new Date(cycleTime.getTime() + step * 2 * 3_600_000), providers });

    await cycleAt(0);

    expect(mail.filter((m) => m.to === good.users.member.email), "the newer deliverable notice was sent").toHaveLength(1);
    expect(mail.filter((m) => m.to === stuck.users.member.email)).toHaveLength(0);
    // Undeliverable notices end, after the maximum attempts, rather than being picked first, forever.
    for (let step = 1; step <= 8; step += 1) await cycleAt(step);
    for (const receiptId of stuckReceipts) {
      const changes = (await noticeRow(receiptId)).changes as { email: string; titleEnc: string | null };
      expect(changes.email, "an unsendable notice ends failed").toBe("failed");
      expect(changes.titleEnc, "its title is cleared").toBeNull();
    }
    expect(((await noticeRow(goodReceipt)).changes as { email: string }).email).toBe("sent");
  }, 120_000);

  // "completed" is covered by the real-path test below (a member's own successful retry).
  it.each(["discarded", "expired"] as const)("a notice whose receipt is %s through the real path sends nothing and is finalised with its title cleared", async (status) => {
    const fixture = await createIntegrationFixture(`aon-notice-gone-${status}`);
    await getDb().insert(pushSubscriptions).values({
      userId: fixture.users.member.id, endpoint: `https://push.invalid.example/${fixture.users.member.id}`, p256dh: "fixture-p256dh", auth: "fixture-auth",
    });
    const { receiptId } = await queuedNotice(fixture, "Title that must not be sent");
    if (status === "discarded") {
      await discardImapReviewItem(fixture.users.member.id, receiptId);
    } else {
      await getDb().update(imapIngestionMessages).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(imapIngestionMessages.id, receiptId));
      await attempt(fixture.users.member.id, requestFor(fixture, receiptId, []));
    }
    expect((await receiptOf(receiptId)).status).toBe(status);
    const mail: SmtpNotification[] = [];
    const push: PushNotification[] = [];

    await runCycle({ async sendEmail(n) { mail.push(n); }, async sendPush(n) { push.push(n); } });

    expect(mail.filter((m) => m.to === fixture.users.member.email)).toHaveLength(0);
    expect(push.filter((p) => `${p.payload.title} ${p.payload.body}`.includes("Title that must not be sent"))).toHaveLength(0);
    const changes = (await noticeRow(receiptId)).changes as { email: string; push: string; titleEnc: string | null };
    expect(changes.email).not.toMatch(/^(pending|sending)$/u);
    expect(changes.push).not.toMatch(/^(pending|sending)$/u);
    expect(changes.titleEnc, "the encrypted title is cleared").toBeNull();
  }, 60_000);

  it("a member's own successful retry after a failure sends no notice and finalises it", async () => {
    await withRequiredScanMode(async () => {
      const fixture = await createIntegrationFixture("aon-notice-retried");
      const { receiptId, attachments } = await seedMail(fixture, ["aon-r1", "aon-r2"]);
      const input = requestFor(fixture, receiptId, attachments.map(({ id }) => id));
      const spy = failSecondUpload();
      await attempt(fixture.users.member.id, input);
      spy.mockRestore();
      const retry = await attempt(fixture.users.member.id, requestFor(fixture, receiptId, attachments.map(({ id }) => id)));
      expect(retry.result).toMatchObject({ outcome: "approved" });
      const mail: SmtpNotification[] = [];

      await runCycle({ async sendEmail(n) { mail.push(n); }, async sendPush() {} });

      expect(mail.filter((m) => m.to === fixture.users.member.email && m.subject === HEADLINE)).toHaveLength(0);
      const changes = (await noticeRow(receiptId)).changes as { email: string; titleEnc: string | null };
      expect(changes.email).not.toBe("pending");
      expect(changes.titleEnc).toBeNull();
    });
  }, 60_000);

  it("the scanner dropping between the rescan and the upload refuses with the scanner wording, creates nothing and keeps the mail", async () => {
    const fixture = await createIntegrationFixture("aon-scanner-drops-late");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["aon-late"]);
      const before = { items: await itemIds(fixture), bound: (await boundDocuments(fixture)).length };
      const documentsBefore = (await getDb().select({ id: documents.id }).from(documents).where(eq(documents.householdId, fixture.household.id))).length;
      scan.mockReset();
      scan.mockResolvedValueOnce({ status: "clean" }); // the rescan
      scan.mockResolvedValue({ status: "error", reason: "unavailable" }); // the upload's own scan

      const outcome = await attempt(fixture.users.member.id, requestFor(fixture, receiptId, attachments.map(({ id }) => id)));

      expect(scan.mock.calls.length, "the upload scanned again after the rescan").toBeGreaterThanOrEqual(2);
      expect(outcome.error, "refused, not returned").toBeInstanceOf(Error);
      expect((outcome.error as Error).message).toBe(SCANNER_AWAY);
      await expectNothingChanged(fixture, receiptId, attachments, before);
      expect((await getDb().select({ id: documents.id }).from(documents).where(eq(documents.householdId, fixture.household.id))).length, "no staged copy is left").toBe(documentsBefore);
    });
  }, 60_000);

  it("a legacy recoverable receipt whose document is in scanner recovery never has its held copy purged (#383 finding 4)", async () => {
    const fixture = await createIntegrationFixture("aon-legacy-recovery");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["aon-legacy-recovery"]);
      const held = attachments[0]!;
      const input = requestFor(fixture, receiptId, [held.id]);
      // What the old code left behind: the item exists, the document was uploaded
      // while the scanner was away (so it is in scanner recovery), the attachment
      // is assigned to it with its purge pending, and the receipt is recoverable.
      await approveReviewedIntake(fixture.users.member.id, { ...input, source: { kind: "direct_upload" as const }, attachmentIds: [] });
      scan.mockReset();
      scan.mockResolvedValue({ status: "error", reason: "unavailable" });
      const document = await uploadItemDocument({
        userId: fixture.users.member.id, householdId: fixture.household.id, itemId: input.operationId,
        filename: "aon-legacy-recovery.pdf", body: new Blob([held.bytes as BlobPart]).stream() as ReadableStream<Uint8Array>,
        declaredBytes: held.bytes.byteLength, documentId: held.id, detectDuplicates: false,
      });
      expect(document.recoverable, "the document is in scanner recovery").toBe(true);
      await getDb().update(imapIngestionAttachments).set({ status: "assigned", assignedDocumentId: document.id, purgePending: true })
        .where(eq(imapIngestionAttachments.id, held.id));
      await getDb().update(imapIngestionMessages).set({
        status: "recoverable", failureCode: "scanner_unavailable",
        approvalOperationId: input.operationId, approvalResultId: randomUUID(), approvalRequestSha256: canonicalReviewedIntakeHash(input),
        approvedItemId: input.operationId, approvalStartedAt: new Date(Date.now() - 60_000),
      }).where(eq(imapIngestionMessages.id, receiptId));
      let purgeCalls = 0;
      setImapHoldingPurgeImplementationForTests(async () => { purgeCalls += 1; });
      try {
        const retry = await attempt(fixture.users.member.id, input);

        expect(purgeCalls, "the held copy is never purged while the document is in recovery").toBe(0);
        expect(retry.result).toMatchObject({ outcome: "partial_success", attachmentState: "pending", pendingAttachmentIds: [held.id] });
        expect(await receiptOf(receiptId)).toMatchObject({ status: "recoverable", failureCode: "scanner_unavailable" });
        await expectHeldFileKept(held.storageKey);
      } finally {
        setImapHoldingPurgeImplementationForTests(undefined);
      }
    });
  }, 60_000);

  it("a second request for an operation still staging waits, then gets 409 reviewed_intake_in_progress", async () => {
    const fixture = await createIntegrationFixture("aon-in-progress");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["aon-wait"]);
      const input = requestFor(fixture, receiptId, attachments.map(({ id }) => id));
      const itemsBefore = (await itemIds(fixture)).length;
      const original = LocalDocumentStorage.prototype.sealQuarantine;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let staging = false;
      vi.spyOn(LocalDocumentStorage.prototype, "sealQuarantine").mockImplementation(async function (this: LocalDocumentStorage, ...args: Parameters<typeof original>) {
        staging = true;
        await gate;
        return original.apply(this, args);
      });
      const first = attempt(fixture.users.member.id, input);
      await until("the first request is staging", () => staging);

      // `inProgressWaitMs` is the option the builder adds to keep this wait short; until then the default wait applies.
      const second = await (approveReviewedIntake as unknown as (userId: string, input: unknown, options?: { inProgressWaitMs?: number }) => Promise<unknown>)(
        fixture.users.member.id, input, { inProgressWaitMs: 200 },
      ).then((result) => ({ result, error: undefined as unknown }), (error: unknown) => ({ result: undefined, error }));

      expect(second.error).toMatchObject({ code: "reviewed_intake_in_progress", status: 409 });
      release();
      expect((await first).result).toMatchObject({ outcome: "approved" });
      expect(await itemIds(fixture)).toHaveLength(itemsBefore + 1);
    });
  }, 90_000);

  it("when the bind committed but checking it throws, the receipt is not released, and a later approval with a fresh key makes no second item", async () => {
    const fixture = await createIntegrationFixture("aon-bind-committed");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["aon-bound"]);
      const ids = attachments.map(({ id }) => id);
      const itemsBefore = (await itemIds(fixture)).length;
      faults.throwAfterBind = true;

      await attempt(fixture.users.member.id, requestFor(fixture, receiptId, ids));
      faults.throwAfterBind = false;
      faults.readsBroken = false;

      expect(await itemIds(fixture), "the bind did commit").toHaveLength(itemsBefore + 1);
      const receipt = await receiptOf(receiptId);
      expect(receipt.status === "pending_review" && receipt.approvedItemId === null, "released to review with no item recorded").toBe(false);

      await attempt(fixture.users.member.id, requestFor(fixture, receiptId, ids, randomUUID()));

      expect(await itemIds(fixture), "no second item").toHaveLength(itemsBefore + 1);
    });
  }, 60_000);

  it("a notice is claimed before it is sent: sending does not hold the row lock, and a failed send is not repeated in the same cycle", async () => {
    const fixture = await createIntegrationFixture("aon-notice-lock");
    await getDb().update(userPreferences).set({ emailNotifications: true, pushNotifications: false }).where(eq(userPreferences.userId, fixture.users.member.id));
    const { receiptId } = await queuedNotice(fixture, "Lock probe");
    const row = await noticeRow(receiptId);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let sends = 0;
    let started!: () => void;
    const sending = new Promise<void>((resolve) => { started = resolve; });
    const slowFailing = { async sendEmail() { sends += 1; started(); await gate; throw new Error("synthetic send failure"); }, async sendPush() {} };
    const other = { async sendEmail() { sends += 1; }, async sendPush() {} };

    const first = runCycle(slowFailing);
    await sending;
    const probe = await getDb().transaction((transaction) => transaction.execute(sql`select id from audit_log where id = ${row.id} for update nowait`))
      .then(() => "free", () => "locked");
    // A concurrent cycle neither blocks on the row nor sends it a second time.
    await runCycle(other);
    release();
    await first;

    expect(probe, "no database row lock is held while the mail is sent").toBe("free");
    expect(sends, "one send in the cycle, failed or not").toBe(1);
  }, 60_000);

  /* ---- Second review findings ---- */

  function lockKey() {
    const original = process.env.DOCUMENT_KEK;
    delete process.env.DOCUMENT_KEK;
    resetDocumentConfigForTests();
    return () => {
      if (original !== undefined) process.env.DOCUMENT_KEK = original;
      resetDocumentConfigForTests();
    };
  }
  const mailOnly = (fixture: IntegrationFixture) =>
    getDb().update(userPreferences).set({ emailNotifications: true, pushNotifications: false }).where(eq(userPreferences.userId, fixture.users.member.id));
  const collecting = (mail: SmtpNotification[]) => ({ async sendEmail(n: SmtpNotification) { mail.push(n); }, async sendPush() {} });
  const toMember = (mail: SmtpNotification[], fixture: IntegrationFixture) => mail.filter((m) => m.to === fixture.users.member.email);

  it("key locked: a notice stays pending (not failed, title kept, still counted) and is sent once the key is back", async () => {
    const fixture = await createIntegrationFixture("aon-notice-key-locked");
    await mailOnly(fixture);
    const { receiptId } = await queuedNotice(fixture, "Locked key title");
    const mail: SmtpNotification[] = [];
    const restore = lockKey();
    try {
      await runCycle(collecting(mail));
      await runCycle(collecting(mail));
      const changes = (await noticeRow(receiptId)).changes as { email: string; push: string; titleEnc: string | null };
      expect(changes.email, "retried like any transient fault, not failed").toBe("pending");
      expect(changes.titleEnc, "the title is kept").not.toBeNull();
      expect(toMember(mail, fixture)).toHaveLength(0);
      expect((await getDocumentHealth()).metadata?.lockedReceipts, "still counted while locked").toBeGreaterThan(0);
    } finally {
      restore();
    }
    await runCycle(collecting(mail));
    expect(toMember(mail, fixture).filter((m) => m.subject === HEADLINE), "sent once the key is back").toHaveLength(1);
    expect(((await noticeRow(receiptId)).changes as { email: string }).email).toBe("sent");
  }, 60_000);

  it("a receipt still approving (a same-key replay under way) does not end the notice; after the replay fails and releases the member is told once", async () => {
    const fixture = await createIntegrationFixture("aon-notice-replaying");
    await mailOnly(fixture);
    const { receiptId, operationId } = await queuedNotice(fixture, "Replay title");
    await getDb().update(imapIngestionMessages).set({ status: "approving", approvalOperationId: operationId, approvalStartedAt: new Date() })
      .where(eq(imapIngestionMessages.id, receiptId));
    const mail: SmtpNotification[] = [];

    await runCycle(collecting(mail));

    const during = (await noticeRow(receiptId)).changes as { email: string; push: string; titleEnc: string | null };
    expect(toMember(mail, fixture)).toHaveLength(0);
    expect(during.email, "not ended while the replay runs").toBe("pending");
    expect(during.titleEnc).not.toBeNull();
    // The replay fails and releases the claim.
    await getDb().update(imapIngestionMessages).set({ status: "pending_review", approvalOperationId: null, approvalStartedAt: null })
      .where(eq(imapIngestionMessages.id, receiptId));
    await runCycle(collecting(mail));
    await runCycle(collecting(mail));

    expect(toMember(mail, fixture).filter((m) => m.subject === HEADLINE), "told exactly once in total").toHaveLength(1);
  }, 60_000);

  it("lease: a claim older than 10 minutes ends failed and is not resent", async () => {
    const fixture = await createIntegrationFixture("aon-notice-lease");
    await mailOnly(fixture);
    const { receiptId } = await queuedNotice(fixture, "Lease title");
    const row = await noticeRow(receiptId);
    const stale = new Date(cycleTime.getTime() - 11 * 60_000).toISOString();
    await getDb().update(auditLog).set({ changes: { ...(row.changes as object), email: "sending", emailClaimedAt: stale } }).where(eq(auditLog.id, row.id));
    const mail: SmtpNotification[] = [];

    await runCycle(collecting(mail));
    await runCycle(collecting(mail));

    expect(toMember(mail, fixture)).toHaveLength(0);
    expect(((await noticeRow(receiptId)).changes as { email: string }).email).toBe("failed");
  }, 60_000);

  it("lease: a late result after the claim was taken over is ignored", async () => {
    const fixture = await createIntegrationFixture("aon-notice-late-result");
    await mailOnly(fixture);
    const { receiptId } = await queuedNotice(fixture, "Late result title");
    const row = await noticeRow(receiptId);
    const takenOver = new Date(cycleTime.getTime() + 5 * 60_000).toISOString();
    const slow = {
      async sendEmail() {
        // While this send is on the wire, another worker takes the claim over.
        await getDb().update(auditLog).set({ changes: sql`jsonb_set(${auditLog.changes}, '{emailClaimedAt}', to_jsonb(${takenOver}::text))` }).where(eq(auditLog.id, row.id));
      },
      async sendPush() {},
    };

    await runCycle(slow);

    const changes = (await noticeRow(receiptId)).changes as { email: string; emailClaimedAt: string | null };
    expect(changes.email, "the late result did not overwrite the newer claim").toBe("sending");
    expect(changes.emailClaimedAt).toBe(takenOver);
  }, 60_000);

  it("a receipt removed by retention has its notice finalised by the purge itself", async () => {
    const fixture = await createIntegrationFixture("aon-notice-purged");
    const { receiptId } = await queuedNotice(fixture, "Purged title");
    await getDb().update(imapIngestionMessages).set({ expiresAt: new Date("2020-01-01T00:00:00.000Z") }).where(eq(imapIngestionMessages.id, receiptId));

    await purgeExpiredImapStaging(new Date(), 100);

    expect((await receiptOf(receiptId)).status).toBe("expired");
    const changes = (await noticeRow(receiptId)).changes as { email: string; push: string; titleEnc: string | null };
    expect(changes.email).not.toMatch(/^(pending|sending)$/u);
    expect(changes.push).not.toMatch(/^(pending|sending)$/u);
    expect(changes.titleEnc, "the encrypted title is cleared by the purge").toBeNull();
  }, 60_000);

  it("a discarded receipt has its notice finalised by the discard itself", async () => {
    const fixture = await createIntegrationFixture("aon-notice-discarded");
    const { receiptId } = await queuedNotice(fixture, "Discarded title");

    await discardImapReviewItem(fixture.users.member.id, receiptId);

    expect((await receiptOf(receiptId)).status).toBe("discarded");
    const changes = (await noticeRow(receiptId)).changes as { email: string; push: string; titleEnc: string | null };
    expect(changes.email).not.toMatch(/^(pending|sending)$/u);
    expect(changes.push).not.toMatch(/^(pending|sending)$/u);
    expect(changes.titleEnc, "the encrypted title is cleared by the discard").toBeNull();
  }, 60_000);

  it("bind rolled back but the commit check throws: a same-key replay leaves one item, each attachment once, and no orphan staged document", async () => {
    const fixture = await createIntegrationFixture("aon-bind-rolled-back");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["aon-rb-one", "aon-rb-two"]);
      const ids = attachments.map(({ id }) => id);
      const input = requestFor(fixture, receiptId, ids);
      const itemsBefore = (await itemIds(fixture)).length;
      faults.throwBeforeBind = true;

      await attempt(fixture.users.member.id, input);
      faults.throwBeforeBind = false;
      faults.readsBroken = false;
      const replay = await attempt(fixture.users.member.id, input);

      expect(replay.error).toBeUndefined();
      expect(await itemIds(fixture), "exactly one item").toHaveLength(itemsBefore + 1);
      const all = await getDb().select({ id: documents.id, itemId: documents.itemId, sealedItemId: documents.sealedItemId }).from(documents)
        .where(eq(documents.householdId, fixture.household.id));
      const mine = all.filter((row) => row.itemId === input.operationId || row.sealedItemId === input.operationId);
      expect(mine, "each attachment once").toHaveLength(ids.length);
      expect(all.filter((row) => row.itemId === null && row.sealedItemId === null), "no staged document without an item").toHaveLength(0);
      expect(mine.map((row) => row.itemId), "every attachment's document is bound to the item").toEqual(ids.map(() => input.operationId));
    });
  }, 60_000);

  /* ---- A-S6: the retry binds the staged copies before any held copy goes ---- */

  const documentRows = async (fixture: IntegrationFixture, ids: string[]) => (await getDb().select({ id: documents.id, itemId: documents.itemId, deleteAfter: documents.deleteAfter })
    .from(documents).where(eq(documents.householdId, fixture.household.id))).filter((row) => ids.includes(row.id));
  const heldFileGone = (storageKey: string) =>
    expect(access(join(getDocumentConfig().storageRoot, "objects", storageKey.slice(0, 2), storageKey.slice(2, 4), `${storageKey}.bin`))).rejects.toBeDefined();
  const expectAssigned = async (receiptId: string, ids: string[]) =>
    expect(await heldRows(receiptId)).toEqual(ids.map((id) => ({ id, status: "assigned", assignedDocumentId: id })).sort((a, b) => a.id.localeCompare(b.id)));

  /* An existing item to attach to, and the approval that fails to bind to it with the check unanswerable (the receipt ends recoverable). */
  async function interruptedAttach(fixture: IntegrationFixture, labels: string[]) {
    const { receiptId, attachments } = await seedMail(fixture, labels);
    const ids = attachments.map(({ id }) => id);
    const targetItemId = randomUUID();
    await approveReviewedIntake(fixture.users.member.id, { ...requestFor(fixture, receiptId, []), operationId: targetItemId, source: { kind: "direct_upload" as const } });
    const input = { ...requestFor(fixture, receiptId, ids), action: "attach_existing" as const, targetItemId };
    faults.failBindLock = true;
    await attempt(fixture.users.member.id, input);
    faults.failBindLock = false;
    faults.documentReadsBroken = false;
    expect(await receiptOf(receiptId), "setup: interrupted, item recorded").toMatchObject({ status: "recoverable", failureCode: "approval_interrupted", approvedItemId: targetItemId });
    expect((await documentRows(fixture, ids)).map((row) => row.itemId), "setup: the staged documents are unbound").toEqual(ids.map(() => null));
    return { receiptId, attachments, ids, input, targetItemId };
  }

  it("A-S6: attach_existing: bind fails and the commit check throws: the same-key retry binds the staged documents before any held copy goes", async () => {
    const fixture = await createIntegrationFixture("aon-a-s6-retry-binds");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments, ids, input, targetItemId } = await interruptedAttach(fixture, ["a-s6-one", "a-s6-two"]);
      const replay = await attempt(fixture.users.member.id, input);

      expect(replay.error).toBeUndefined();
      expect(replay.result).toMatchObject({ outcome: "approved" });
      const rows = await documentRows(fixture, ids);
      expect(rows).toHaveLength(ids.length);
      for (const row of rows) expect(row, "the document is bound to the item and no longer held for deletion").toMatchObject({ itemId: targetItemId, deleteAfter: null });
      await expectAssigned(receiptId, ids);
      expect((await receiptOf(receiptId)).status).toBe("completed");
      for (const { storageKey } of attachments) await heldFileGone(storageKey);
    });
  }, 60_000);

  it("A-S6: a clean approval binds every staged document and purges each held copy exactly once", async () => {
    const fixture = await createIntegrationFixture("aon-a-s6-clean");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["a-s6-clean-one", "a-s6-clean-two"]);
      const ids = attachments.map(({ id }) => id);
      const input = requestFor(fixture, receiptId, ids);
      const itemsBefore = (await itemIds(fixture)).length;
      const purged: string[] = [];
      setImapHoldingPurgeImplementationForTests(async (storageKey) => { purged.push(storageKey); await openDocumentStorage().deleteCiphertext(storageKey); });
      try {
        const outcome = await attempt(fixture.users.member.id, input);

        expect(outcome.error).toBeUndefined();
        expect(outcome.result).toMatchObject({ outcome: "approved" });
        for (const row of await documentRows(fixture, ids)) expect(row).toMatchObject({ itemId: input.operationId, deleteAfter: null });
        expect([...purged].sort(), "each held copy purged once").toEqual(attachments.map(({ storageKey }) => storageKey).sort());
        await expectAssigned(receiptId, ids);
        expect((await receiptOf(receiptId)).status).toBe("completed");
        expect(await itemIds(fixture)).toHaveLength(itemsBefore + 1);
      } finally {
        setImapHoldingPurgeImplementationForTests(undefined);
      }
    });
  }, 60_000);

  it("A-S6: an attachment assigned to an unbound document whose purge failed is bound on the next retry before the held copy goes", async () => {
    const fixture = await createIntegrationFixture("aon-a-s6-purge-failed");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments, ids, input, targetItemId } = await interruptedAttach(fixture, ["a-s6-pf-one", "a-s6-pf-two"]);

      setImapHoldingPurgeImplementationForTests(async () => { throw new Error("synthetic purge failure"); });
      try {
        await attempt(fixture.users.member.id, input);
      } finally {
        setImapHoldingPurgeImplementationForTests(undefined);
      }
      expect(await receiptOf(receiptId)).toMatchObject({ status: "recoverable", failureCode: "staging_purge_failed" });
      expect((await heldRows(receiptId)).map((row) => row.status), "setup: assigned with the purge pending").toEqual(ids.map(() => "assigned"));
      for (const { storageKey } of attachments) await expectHeldFileKept(storageKey);

      const third = await attempt(fixture.users.member.id, input);

      expect(third.error).toBeUndefined();
      expect(third.result).toMatchObject({ outcome: "approved" });
      for (const row of await documentRows(fixture, ids)) expect(row).toMatchObject({ itemId: targetItemId, deleteAfter: null });
      for (const { storageKey } of attachments) await heldFileGone(storageKey);
      expect((await receiptOf(receiptId)).status).toBe("completed");
    });
  }, 60_000);

  /* ---- Third review findings ---- */

  const DAY = 86_400_000;
  const runAt = (at: Date, providers: { sendEmail(n: SmtpNotification): Promise<void>; sendPush(n: PushNotification): Promise<void> }) =>
    runNotificationCycle(workerConfig(), { now: () => at, providers });
  /* Notices a test leaves blocked would occupy the worker's candidate slots for the tests after it. */
  const toClear: string[] = [];
  afterEach(async () => {
    for (const householdId of toClear.splice(0)) {
      await getDb().delete(auditLog).where(and(eq(auditLog.householdId, householdId), eq(auditLog.entityType, APPROVAL_NOTICE_ENTITY)));
    }
  });
  const readsFor = (householdId: string) => faults.reads.filter((id) => id === householdId).length;

  it("blocked notices do not block others: 26 notices on receipts stuck in approving leave a newer deliverable one in another household sent in the next cycle", async () => {
    const blocked = await createIntegrationFixture("aon-blocked-approving");
    const good = await createIntegrationFixture("aon-blocked-good");
    for (const fixture of [blocked, good]) await mailOnly(fixture);
    toClear.push(blocked.household.id, good.household.id);
    for (let index = 0; index < 26; index += 1) {
      const { receiptId, operationId } = await queuedNotice(blocked, `Blocked ${index}`);
      await getDb().update(imapIngestionMessages).set({ status: "approving", approvalOperationId: operationId, approvalStartedAt: new Date() })
        .where(eq(imapIngestionMessages.id, receiptId));
    }
    await queuedNotice(good, "Deliverable behind blocked ones");
    const mail: SmtpNotification[] = [];

    await runAt(cycleTime, collecting(mail));

    expect(toMember(mail, good), "the newer deliverable notice is sent in the next cycle").toHaveLength(1);
    expect(toMember(mail, blocked)).toHaveLength(0);
  }, 120_000);

  it("blocked notices do not block others: 26 notices of a household whose key row is gone leave a newer deliverable one in another household sent in the next cycle", async () => {
    const blocked = await createIntegrationFixture("aon-blocked-keyless");
    const good = await createIntegrationFixture("aon-blocked-keyless-good");
    for (const fixture of [blocked, good]) await mailOnly(fixture);
    toClear.push(blocked.household.id, good.household.id);
    for (let index = 0; index < 26; index += 1) await queuedNotice(blocked, `Keyless ${index}`);
    await queuedNotice(good, "Deliverable behind keyless ones");
    await getDb().delete(metadataKeys).where(eq(metadataKeys.householdId, blocked.household.id));
    const mail: SmtpNotification[] = [];

    await runAt(cycleTime, collecting(mail));

    expect(toMember(mail, good), "the newer deliverable notice is sent in the next cycle").toHaveLength(1);
    expect(toMember(mail, blocked)).toHaveLength(0);
  }, 120_000);

  it("a blocked notice is retried with a delay, not every cycle: not attempted straight after, attempted once the delay has passed", async () => {
    const fixture = await createIntegrationFixture("aon-blocked-backoff");
    toClear.push(fixture.household.id);
    await mailOnly(fixture);
    await queuedNotice(fixture, "Backoff title");
    await getDb().delete(metadataKeys).where(eq(metadataKeys.householdId, fixture.household.id));
    const mail: SmtpNotification[] = [];
    faults.reads.length = 0;

    await runAt(cycleTime, collecting(mail));
    const first = readsFor(fixture.household.id);
    await runAt(new Date(cycleTime.getTime() + 1_000), collecting(mail));
    const second = readsFor(fixture.household.id);
    await runAt(new Date(cycleTime.getTime() + DAY), collecting(mail));
    const third = readsFor(fixture.household.id);

    expect(first, "attempted in the first cycle").toBeGreaterThan(0);
    expect(second, "not re-attempted in the cycle straight after").toBe(first);
    expect(third, "attempted again once its delay has passed").toBeGreaterThan(second);
  }, 60_000);

  it("a damaged title with the key present is deferred with a delay, then ends failed with the title cleared after the maximum attempts", async () => {
    const fixture = await createIntegrationFixture("aon-damaged-title");
    toClear.push(fixture.household.id);
    await mailOnly(fixture);
    const { receiptId } = await queuedNotice(fixture, "Damaged title");
    const row = await noticeRow(receiptId);
    await getDb().update(auditLog).set({ changes: sql`jsonb_set(${auditLog.changes}, '{titleEnc}', to_jsonb(${randomUUID().replaceAll("-", "")}::text))` }).where(eq(auditLog.id, row.id));
    const mail: SmtpNotification[] = [];

    await runAt(cycleTime, collecting(mail));
    const afterFirst = (await noticeRow(receiptId)).changes as { email: string; titleEnc: string | null };
    expect(afterFirst.email, "deferred, not failed at once").toBe("pending");
    expect(afterFirst.titleEnc).not.toBeNull();

    for (let step = 1; step <= 6; step += 1) await runAt(new Date(cycleTime.getTime() + step * 3 * DAY), collecting(mail));

    const last = (await noticeRow(receiptId)).changes as { email: string; push: string; titleEnc: string | null };
    expect(last.email, "failed after the maximum attempts").toBe("failed");
    expect(last.titleEnc, "the title is cleared").toBeNull();
    expect(toMember(mail, fixture)).toHaveLength(0);
  }, 60_000);

  it("deleting a household ends its notices: none pending, the encrypted title cleared or the row removed", async () => {
    const fixture = await createIntegrationFixture("aon-household-deleted");
    const { receiptId } = await queuedNotice(fixture, "Household deleted title");
    await requestHouseholdDeletion(fixture.users.owner.id, fixture.household.id, fixture.household.name);
    await getDb().execute(sql`update households set delete_after = now() - interval '1 minute' where id = ${fixture.household.id}`);

    await purgeExpiredHouseholds(100);

    const [row] = await getDb().select({ changes: auditLog.changes }).from(auditLog)
      .where(and(eq(auditLog.entityType, APPROVAL_NOTICE_ENTITY), eq(auditLog.entityId, receiptId)));
    if (row) {
      const changes = row.changes as { email: string; push: string; titleEnc: string | null };
      expect(changes.email).not.toMatch(/^(pending|sending)$/u);
      expect(changes.push).not.toMatch(/^(pending|sending)$/u);
      expect(changes.titleEnc, "the encrypted title is cleared").toBeNull();
    }
    expect((await getDb().select({ id: metadataKeys.id }).from(metadataKeys).where(eq(metadataKeys.householdId, fixture.household.id))).length, "the household's key row").toBe(0);
  }, 60_000);

  it("a discard while a channel is sending leaves it sending; the in-flight result is recorded as it happened", async () => {
    const fixture = await createIntegrationFixture("aon-discard-in-flight");
    await mailOnly(fixture);
    const { receiptId } = await queuedNotice(fixture, "In-flight discard");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const sending = new Promise<void>((resolve) => { started = resolve; });
    const mail: SmtpNotification[] = [];
    const slow = { async sendEmail(n: SmtpNotification) { started(); await gate; mail.push(n); }, async sendPush() {} };

    const cycle = runAt(cycleTime, slow);
    await sending;
    await discardImapReviewItem(fixture.users.member.id, receiptId);
    expect(((await noticeRow(receiptId)).changes as { email: string }).email, "not rewritten while in flight").toBe("sending");
    release();
    await cycle;

    expect(toMember(mail, fixture)).toHaveLength(1);
    const changes = (await noticeRow(receiptId)).changes as { email: string; titleEnc: string | null };
    expect(changes.email, "the real outcome").toBe("sent");
    expect(changes.titleEnc).toBeNull();
  }, 60_000);

  it("a completed approval while a channel is sending leaves it sending; the in-flight result is recorded as it happened", async () => {
    await withRequiredScanMode(async () => {
      const fixture = await createIntegrationFixture("aon-completed-in-flight");
      await mailOnly(fixture);
      const { receiptId, attachments } = await seedMail(fixture, ["aon-if1", "aon-if2"]);
      const ids = attachments.map(({ id }) => id);
      const spy = failSecondUpload();
      await attempt(fixture.users.member.id, requestFor(fixture, receiptId, ids));
      spy.mockRestore();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let started!: () => void;
      const sending = new Promise<void>((resolve) => { started = resolve; });
      const mail: SmtpNotification[] = [];
      const slow = { async sendEmail(n: SmtpNotification) { started(); await gate; mail.push(n); }, async sendPush() {} };

      const cycle = runAt(cycleTime, slow);
      await sending;
      const retry = await attempt(fixture.users.member.id, requestFor(fixture, receiptId, ids));
      expect(retry.result).toMatchObject({ outcome: "approved" });
      expect(((await noticeRow(receiptId)).changes as { email: string }).email, "not rewritten while in flight").toBe("sending");
      release();
      await cycle;

      expect(((await noticeRow(receiptId)).changes as { email: string }).email, "the real outcome").toBe("sent");
    });
  }, 90_000);

  /* ---- Fourth review findings ---- */

  it("a receipt moved to another household while its email is sending, then a transient send failure: the notice ends, never pending under the old household", async () => {
    const fixture = await createIntegrationFixture("aon-moved-in-flight");
    await mailOnly(fixture);
    toClear.push(fixture.household.id);
    await getDb().insert(memberships).values({ householdId: fixture.secondHousehold.id, userId: fixture.users.member.id, role: "member" }).onConflictDoNothing();
    const { receiptId } = await queuedNotice(fixture, "Moved in flight");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const sending = new Promise<void>((resolve) => { started = resolve; });
    const failing = { async sendEmail() { started(); await gate; throw new Error("synthetic transient failure"); }, async sendPush() {} };

    const cycle = runAt(cycleTime, failing);
    await sending;
    await assignImapReceiptHousehold(fixture.users.member.id, receiptId, fixture.secondHousehold.id);
    release();
    await cycle;

    const changes = (await noticeRow(receiptId)).changes as { email: string; push: string; titleEnc: string | null };
    expect(changes.email, "not left pending under the old household").not.toMatch(/^(pending|sending)$/u);
    expect(changes.push).not.toMatch(/^(pending|sending)$/u);
    expect(changes.titleEnc, "the encrypted title is cleared").toBeNull();
  }, 60_000);

  it("a notice waiting on its receipt, back in review, whose claim throws is not retried in the cycle straight after", async () => {
    const fixture = await createIntegrationFixture("aon-waiting-claim-throws");
    await mailOnly(fixture);
    toClear.push(fixture.household.id);
    const { receiptId } = await queuedNotice(fixture, "Waiting claim throws");
    const row = await noticeRow(receiptId);
    await getDb().update(auditLog).set({ changes: sql`jsonb_set(${auditLog.changes}, '{waitingOn}', '"receipt"'::jsonb)` }).where(eq(auditLog.id, row.id));
    const mail: SmtpNotification[] = [];
    faults.reads.length = 0;
    faults.readsBroken = true;
    try {
      await runAt(cycleTime, collecting(mail));
      const first = readsFor(fixture.household.id);
      await runAt(new Date(cycleTime.getTime() + 1_000), collecting(mail));
      expect(first, "the claim was attempted and threw").toBeGreaterThan(0);
      expect(readsFor(fixture.household.id), "not retried in the cycle straight after").toBe(first);
    } finally {
      faults.readsBroken = false;
    }
  }, 60_000);

  it("hardDeleteHousehold ends the household's notices: none pending, the encrypted title cleared or the row removed", async () => {
    const fixture = await createIntegrationFixture("aon-household-hard-deleted");
    const { receiptId } = await queuedNotice(fixture, "Hard deleted title");
    await requestHouseholdDeletion(fixture.users.owner.id, fixture.household.id, fixture.household.name);

    await hardDeleteHousehold(fixture.users.admin.id, fixture.household.id, fixture.household.name);

    const [row] = await getDb().select({ changes: auditLog.changes }).from(auditLog)
      .where(and(eq(auditLog.entityType, APPROVAL_NOTICE_ENTITY), eq(auditLog.entityId, receiptId)));
    if (row) {
      const changes = row.changes as { email: string; push: string; titleEnc: string | null };
      expect(changes.email).not.toMatch(/^(pending|sending)$/u);
      expect(changes.push).not.toMatch(/^(pending|sending)$/u);
      expect(changes.titleEnc, "the encrypted title is cleared").toBeNull();
    }
  }, 60_000);
});

/**
 * The rework (#1398 notes 56204, 56230, 56245): a flagged attachment is marked,
 * left out of "Add without it", and its stored copy is deleted once the mail
 * leaves review; the failure mail for every other error says the spec's words.
 */
describe("a flagged attachment and the failure mail (#1398 rework)", () => {
  const FLAG = "aon-flagged-file";
  const CLEAN_ONE = "aon-clean-one";
  const CLEAN_TWO = "aon-clean-two";
  const cycleTime = new Date("2026-03-29T08:00:00.000Z");

  /** The scanner flags the held file whose text carries `label`, whichever order it is asked in. */
  function flagFilesWith(...labels: string[]) {
    scan.mockImplementation(async (path: string) => {
      const text = await readFile(path, "latin1");
      return labels.some((label) => text.includes(label)) ? { status: "infected" as const, signature: "Synthetic.Test.Signature" } : { status: "clean" as const };
    });
  }

  const heldFileGone = async (storageKey: string) =>
    expect(access(join(getDocumentConfig().storageRoot, "objects", storageKey.slice(0, 2), storageKey.slice(2, 4), `${storageKey}.bin`)), "the stored copy is deleted").rejects.toBeDefined();

  const listedAttachments = async (fixture: IntegrationFixture, receiptId: string) =>
    (await listImapInbox(fixture.users.member.id)).receipts.find((row) => row.id === receiptId)?.attachments ?? [];

  /** A three-file mail whose middle file the scanner flags, after the add that finds it. */
  async function flaggedMail(label: string) {
    const fixture = await createIntegrationFixture(label);
    const { receiptId, attachments } = await seedMail(fixture, [CLEAN_ONE, FLAG, CLEAN_TWO]);
    const [one, flagged, two] = attachments as [typeof attachments[number], typeof attachments[number], typeof attachments[number]];
    flagFilesWith(FLAG);
    const itemsBefore = await itemIds(fixture);
    const refused = await attempt(fixture.users.member.id, requestFor(fixture, receiptId, attachments.map(({ id }) => id)));
    return { fixture, receiptId, attachments, one, flagged, two, refused, itemsBefore };
  }

  async function runCycleFor(userEmail: string) {
    const mail: SmtpNotification[] = [];
    const push: PushNotification[] = [];
    await runNotificationCycle({
      ...getNotificationWorkerConfig({ NODE_ENV: "test" } as NodeJS.ProcessEnv),
      smtpUrl: "smtp://smtp.invalid.example:587", smtpSecurity: "starttls", smtpFrom: "Orbit <orbit@example.invalid>",
      vapidSubject: "mailto:orbit@example.invalid", vapidPublicKey: "test-vapid-public-key", vapidPrivateKey: "fake-vapid-key",
      pollMilliseconds: 60_000, maxAttempts: 3,
    }, { now: () => cycleTime, providers: { async sendEmail(n) { mail.push(n); }, async sendPush(n) { push.push(n); } } });
    return { mail: mail.filter((m) => m.to === userEmail), push };
  }

  async function switchOnNotices(fixture: IntegrationFixture) {
    await getDb().update(userPreferences).set({ emailNotifications: true, pushNotifications: true }).where(eq(userPreferences.userId, fixture.users.member.id));
    await getDb().insert(pushSubscriptions).values({
      userId: fixture.users.member.id, endpoint: `https://push.invalid.example/${fixture.users.member.id}`, p256dh: "fixture-p256dh", auth: "fixture-auth",
    });
  }

  it("a refused add marks only the flagged attachment flagged, and the mail stays in review with nothing added", async () => {
    await withRequiredScanMode(async () => {
      const { fixture, receiptId, one, flagged, two, refused, itemsBefore } = await flaggedMail("aon-flag-mark");

      expect(refused.error, "the add is refused").toBeInstanceOf(Error);
      expect(await itemIds(fixture)).toEqual(itemsBefore);
      expect(await receiptOf(receiptId)).toMatchObject({ status: "pending_review", approvedItemId: null });
      const listed = await listedAttachments(fixture, receiptId);
      expect(listed.find((row) => row.id === flagged.id)?.scanState, "the flagged file").toBe("flagged");
      expect(listed.find((row) => row.id === one.id)?.scanState, "an untouched file").toBe("clean");
      expect(listed.find((row) => row.id === two.id)?.scanState, "an untouched file").toBe("clean");
      await expectHeldFileKept(one.storageKey);
      await expectHeldFileKept(two.storageKey);
    });
  }, 60_000);

  it("Add without it adds the mail and its other attachments, never the flagged file, and deletes the flagged file's stored copy", async () => {
    await withRequiredScanMode(async () => {
      const { fixture, receiptId, attachments, one, flagged, two, itemsBefore } = await flaggedMail("aon-flag-add-without");

      const again = await attempt(fixture.users.member.id, requestFor(fixture, receiptId, attachments.map(({ id }) => id)));

      expect(again.error).toBeUndefined();
      expect(again.result).toMatchObject({ outcome: "approved" });
      expect(await itemIds(fixture)).toHaveLength(itemsBefore.length + 1);
      expect([...again.result!.attachedAttachmentIds].sort()).toEqual([one.id, two.id].sort());
      /* The fixture household already holds its own bound document; besides it, only the two clean files. */
      expect((await boundDocuments(fixture)).map((row) => row.id).filter((id) => id !== fixture.document.id).sort(), "only the two clean files became documents").toEqual([one.id, two.id].sort());
      const rows = await heldRows(receiptId);
      expect(rows.find((row) => row.id === flagged.id)?.assignedDocumentId, "the flagged file is bound to nothing").toBeNull();
      expect(await receiptOf(receiptId)).toMatchObject({ status: "completed", approvedItemId: again.result!.itemId });
      await heldFileGone(flagged.storageKey);
    });
  }, 60_000);

  it("the flagged file is never added by the other add path either: attaching to an existing item leaves it out and deletes its copy", async () => {
    await withRequiredScanMode(async () => {
      const { fixture, receiptId, attachments, one, flagged, two } = await flaggedMail("aon-flag-attach-existing");

      const again = await attempt(fixture.users.member.id, {
        ...requestFor(fixture, receiptId, attachments.map(({ id }) => id)),
        action: "attach_existing" as const,
        targetItemId: fixture.item.id,
      });

      expect(again.error).toBeUndefined();
      const onItem = (await getDb().select({ id: documents.id }).from(documents).where(eq(documents.itemId, fixture.item.id))).map((row) => row.id);
      expect(onItem).toEqual(expect.arrayContaining([one.id, two.id]));
      expect(onItem, "the flagged file is not on the item").not.toContain(flagged.id);
      expect([...again.result!.attachedAttachmentIds]).not.toContain(flagged.id);
      await heldFileGone(flagged.storageKey);
    });
  }, 60_000);

  it("Discard everything drops the mail and every attachment, the flagged file's stored copy included", async () => {
    await withRequiredScanMode(async () => {
      const { fixture, receiptId, attachments, flagged, itemsBefore } = await flaggedMail("aon-flag-discard");
      expect((await listedAttachments(fixture, receiptId)).find((row) => row.id === flagged.id)?.scanState, "flagged before the discard").toBe("flagged");

      await discardImapReviewItem(fixture.users.member.id, receiptId);

      expect((await receiptOf(receiptId)).status).toBe("discarded");
      expect(await itemIds(fixture), "nothing was added").toEqual(itemsBefore);
      for (const { storageKey } of attachments) await heldFileGone(storageKey);
    });
  }, 60_000);

  it("Add without it sent with the SAME operation id as the refused approve adds the mail with only the clean files", async () => {
    await withRequiredScanMode(async () => {
      const fixture = await createIntegrationFixture("aon-flag-same-op");
      const { receiptId, attachments } = await seedMail(fixture, [CLEAN_ONE, FLAG, CLEAN_TWO]);
      const [one, flagged, two] = attachments as [typeof attachments[number], typeof attachments[number], typeof attachments[number]];
      flagFilesWith(FLAG);
      const request = requestFor(fixture, receiptId, attachments.map(({ id }) => id));
      const refused = await attempt(fixture.users.member.id, request);
      expect(refused.error).toBeInstanceOf(Error);

      /* The client reuses the id after a 4xx (workspace.js approveOnce); "Add without it" is that same call. */
      const again = await attempt(fixture.users.member.id, { ...request });

      expect(again.error).toBeUndefined();
      expect([...again.result!.attachedAttachmentIds].sort()).toEqual([one.id, two.id].sort());
      expect([...again.result!.attachedAttachmentIds]).not.toContain(flagged.id);
      expect(await receiptOf(receiptId)).toMatchObject({ status: "completed" });
    });
  }, 60_000);

  it("a failing cleanup read still answers the refused add with 422 document_malware_detected", async () => {
    await withRequiredScanMode(async () => {
      const fixture = await createIntegrationFixture("aon-flag-cleanup-add");
      const { receiptId, attachments } = await seedMail(fixture, [CLEAN_ONE, FLAG]);
      flagFilesWith(FLAG);
      faults.flaggedCleanupReadFails = true;
      try {
        const refused = await attempt(fixture.users.member.id, requestFor(fixture, receiptId, attachments.map(({ id }) => id)));
        expect(refused.error).toMatchObject({ code: "document_malware_detected", status: 422 });
      } finally { faults.flaggedCleanupReadFails = false; }
    });
  }, 60_000);

  it("a failing cleanup read does not stop a discard: it succeeds, no 409 staging_cleanup_busy, the flagged copy is left for the orphan sweep", async () => {
    await withRequiredScanMode(async () => {
      const { fixture, receiptId, flagged } = await flaggedMail("aon-flag-cleanup-discard");
      faults.flaggedCleanupReadFails = true;
      let discarded: unknown;
      try {
        discarded = await discardImapReviewItem(fixture.users.member.id, receiptId).then(() => undefined, (error: unknown) => error);
      } finally { faults.flaggedCleanupReadFails = false; }
      expect(discarded, "the discard succeeds").toBeUndefined();
      expect((await receiptOf(receiptId)).status).toBe("discarded");
      await expectHeldFileKept(flagged.storageKey);
    });
  }, 60_000);

  it("the member is not sent the failure email or push for a flagged file (the card is where they decide)", async () => {
    await withRequiredScanMode(async () => {
      const fixture = await createIntegrationFixture("aon-flag-no-mail");
      await switchOnNotices(fixture);
      const { receiptId, attachments } = await seedMail(fixture, [CLEAN_ONE, FLAG]);
      flagFilesWith(FLAG);
      await attempt(fixture.users.member.id, requestFor(fixture, receiptId, attachments.map(({ id }) => id)));

      const { mail, push } = await runCycleFor(fixture.users.member.email);

      expect(mail.filter((m) => m.subject === HEADLINE)).toHaveLength(0);
      expect(push.filter((p) => p.payload.body === BODY)).toHaveLength(0);
    });
  }, 60_000);

  it("the failure email for any other error says the spec's subject, headline, body, button, preheader and push text, and no 'You asked Orbit' line", async () => {
    await withRequiredScanMode(async () => {
      const fixture = await createIntegrationFixture("aon-wording");
      await switchOnNotices(fixture);
      const { receiptId, attachments } = await seedMail(fixture, ["aon-wording-one", "aon-wording-two"]);
      failSecondUpload();
      await attempt(fixture.users.member.id, requestFor(fixture, receiptId, attachments.map(({ id }) => id)));

      const { mail, push } = await runCycleFor(fixture.users.member.email);

      const decode = (value: string) => value.replace(/&#39;/gu, "'").replace(/&quot;/gu, '"').replace(/&amp;/gu, "&").replace(/&lt;/gu, "<").replace(/&gt;/gu, ">");
      expect(mail, "one failure mail").toHaveLength(1);
      const sent = mail[0]!;
      expect(sent.subject).toBe(HEADLINE);
      const html = sent.html ?? "";
      const seen = visibleText(html);
      expect(seen, "the headline").toContain(HEADLINE);
      expect(seen, "the body").toContain(BODY);
      expect(seen, "the footer line is gone").not.toContain("You asked Orbit");
      expect(sent.text, "the text part has the body").toContain(BODY);
      expect(sent.text).not.toContain("You asked Orbit");
      expect(seen, "only the household line stays in the footer").toMatch(/run by a household/u);
      const preheader = /display:none[^>]*>([^<]*)</u.exec(html)?.[1] ?? "";
      /* The hidden preheader is the body text, then the zero-width filler
         that keeps clients from pulling body text into the preview
         (src/server/invitations/mail.ts, #2082). */
      expect(decode(preheader), "the preheader is the body text").toBe(BODY + "&#847;&zwnj;&nbsp;".repeat(60));
      const button = /<a\s[^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/u.exec(html);
      expect(button && decode(button[2]!).trim(), "the button").toBe("Open your inbox");
      expect(button && decode(button[1]!), "the button links to the inbox").toMatch(/^http:\/\/127\.0\.0\.1:3000\/(?:inbox\b|\?open=inbox$)/u);
      expect(sent.text, "the text part carries the same link").toContain(button ? decode(button[1]!) : "no link");

      const pushed = push.filter((p) => p.payload.body === BODY);
      expect(pushed, "one push with the body text").toHaveLength(1);
      expect(pushed[0]!.payload.title).toBe(HEADLINE);
    });
  }, 60_000);
});

describe("a reclaimed approval writes nothing more (#1832)", () => {
  // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
  const MINUTES_AGO = (minutes: number) => new Date(Date.now() - minutes * 60_000);

  /** A latch: `reached` resolves when the held call arrives, `open` lets it go. */
  function latch() {
    let open!: () => void;
    let reach!: () => void;
    const release = new Promise<void>((resolve) => { open = resolve; });
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    return { release, open, reached, reach };
  }

  /** The claim goes stale: the same state ten minutes of silence leaves, so the next request reclaims it. */
  const makeClaimStale = (receiptId: string) => getDb().update(imapIngestionMessages)
    .set({ approvalStartedAt: MINUTES_AGO(11), updatedAt: MINUTES_AGO(11) }).where(eq(imapIngestionMessages.id, receiptId));

  const documentsOf = async (fixture: IntegrationFixture, ids: string[]) => (await getDb().select({ id: documents.id, itemId: documents.itemId })
    .from(documents).where(eq(documents.householdId, fixture.household.id))).filter((row) => ids.includes(row.id));

  it("#1832 (a): an attempt reclaimed before it creates its item creates no item", async () => {
    const fixture = await createIntegrationFixture("aon-1832-a");
    await withRequiredScanMode(async () => {
      const { receiptId } = await seedMail(fixture, []);
      const before = await itemIds(fixture);
      const oldInput = requestFor(fixture, receiptId, []);
      const newInput = requestFor(fixture, receiptId, []);
      const hold = latch();
      faults.holdUpsert = { reached: hold.reach, release: hold.release };

      // The old attempt claims the receipt and parks just before it makes its item.
      const oldAttempt = attempt(fixture.users.member.id, oldInput);
      await hold.reached;
      expect(await receiptOf(receiptId), "setup: the old attempt holds the claim").toMatchObject({ status: "approving", approvalOperationId: oldInput.operationId });
      await makeClaimStale(receiptId);

      // Another request reclaims the claim and finishes.
      const fresh = await attempt(fixture.users.member.id, newInput);
      expect(fresh.error).toBeUndefined();
      expect(fresh.result).toMatchObject({ outcome: "approved", itemId: newInput.operationId });

      hold.open();
      await oldAttempt;

      expect(await itemIds(fixture), "only the new attempt's item exists").toEqual([...before, newInput.operationId].sort());
      expect(await itemIds(fixture)).not.toContain(oldInput.operationId);
      expect(await receiptOf(receiptId)).toMatchObject({ status: "completed", approvalOperationId: newInput.operationId, approvedItemId: newInput.operationId });
    });
  }, 60_000);

  it("#1832 (b): an attempt reclaimed after its documents are staged, before it binds, binds no document and transfers no attachment", async () => {
    const fixture = await createIntegrationFixture("aon-1832-b");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["1832-b-old", "1832-b-new"]);
      const [oldFile, newFile] = [attachments[0]!, attachments[1]!];
      const targetItemId = randomUUID();
      await approveReviewedIntake(fixture.users.member.id, { ...requestFor(fixture, receiptId, []), operationId: targetItemId, source: { kind: "direct_upload" as const } });
      const attach = (attachmentId: string) => ({ ...requestFor(fixture, receiptId, [attachmentId]), action: "attach_existing" as const, targetItemId });
      const oldInput = attach(oldFile.id);
      const newInput = attach(newFile.id);
      const itemsBefore = await itemIds(fixture);
      const hold = latch();
      faults.holdAfterUpload = { documentId: oldFile.id, reached: hold.reach, release: hold.release };

      // The item exists. The old attempt stages its file, then parks before it binds that document.
      const oldAttempt = attempt(fixture.users.member.id, oldInput);
      await hold.reached;
      expect((await documentsOf(fixture, [oldFile.id])).map((row) => row.itemId), "setup: staged, not yet bound").toEqual([null]);
      await makeClaimStale(receiptId);

      // Another request reclaims the claim and attaches its own file.
      const fresh = await attempt(fixture.users.member.id, newInput);
      expect(fresh.error).toBeUndefined();
      expect(fresh.result).toMatchObject({ outcome: "approved", itemId: targetItemId });

      hold.open();
      await oldAttempt;

      expect((await documentsOf(fixture, [oldFile.id])).filter((row) => row.itemId !== null), "the old attempt bound no document").toEqual([]);
      expect((await documentsOf(fixture, [newFile.id])).map((row) => row.itemId), "the new attempt's document is bound").toEqual([targetItemId]);
      const rows = await heldRows(receiptId);
      expect(rows.find((row) => row.id === oldFile.id), "the old attempt's attachment was not transferred").toMatchObject({ status: "stored", assignedDocumentId: null });
      expect(rows.find((row) => row.id === newFile.id)).toMatchObject({ status: "assigned", assignedDocumentId: newFile.id });
      expect(await itemIds(fixture), "no item beyond the target").toEqual(itemsBefore);
      expect(await receiptOf(receiptId)).toMatchObject({ status: "completed", approvalOperationId: newInput.operationId, approvedItemId: targetItemId });
    });
  }, 60_000);

  it("#1832 (c): the new attempt completes and the receipt shows only its item, even when the old one then finishes", async () => {
    const fixture = await createIntegrationFixture("aon-1832-c");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["1832-c-one"]);
      const ids = attachments.map(({ id }) => id);
      const before = await itemIds(fixture);
      const oldInput = requestFor(fixture, receiptId, ids);
      const newInput = requestFor(fixture, receiptId, ids);
      const hold = latch();
      faults.holdUpsert = { reached: hold.reach, release: hold.release };

      // The old attempt has staged the file and parks as it is about to make its item and bind.
      const oldAttempt = attempt(fixture.users.member.id, oldInput);
      await hold.reached;
      await makeClaimStale(receiptId);

      const fresh = await attempt(fixture.users.member.id, newInput);
      expect(fresh.error).toBeUndefined();
      expect(fresh.result).toMatchObject({ outcome: "approved", itemId: newInput.operationId });
      expect(fresh.result!.attachedAttachmentIds).toEqual(ids);

      hold.open();
      await oldAttempt;

      expect(await itemIds(fixture), "the receipt's one item, and nothing from the old attempt").toEqual([...before, newInput.operationId].sort());
      expect(await receiptOf(receiptId)).toMatchObject({ status: "completed", approvalOperationId: newInput.operationId, approvedItemId: newInput.operationId });
      // The fixture's own document is bound to its own item, as at :1298.
      const bound = (await boundDocuments(fixture)).filter((row) => row.id !== fixture.document.id);
      expect(bound.map((row) => row.itemId), "every bound document belongs to the new item").toEqual(ids.map(() => newInput.operationId));
      expect(bound.filter((row) => row.sealedItemId === oldInput.operationId), "nothing is sealed under the old item").toEqual([]);
      expect(await heldRows(receiptId)).toEqual(ids.map((id) => ({ id, status: "assigned", assignedDocumentId: id })));
    });
  }, 60_000);

  it("#1832 (d): an attempt reclaimed in the scan that then fails on the scanner deletes none of the later attempt's staged documents", async () => {
    const fixture = await createIntegrationFixture("aon-1832-d");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["1832-d-one"]);
      const file = attachments[0]!;
      const targetItemId = randomUUID();
      await approveReviewedIntake(fixture.users.member.id, { ...requestFor(fixture, receiptId, []), operationId: targetItemId, source: { kind: "direct_upload" as const } });
      const attach = () => ({ ...requestFor(fixture, receiptId, [file.id]), action: "attach_existing" as const, targetItemId });
      const oldInput = attach();
      const newInput = attach();
      const itemsBefore = await itemIds(fixture);

      // The old attempt parks in the scanner, before it stages anything.
      const scanHold = latch();
      scan.mockImplementationOnce(async () => { scanHold.reach(); await scanHold.release; return { status: "error" as const, reason: "unavailable" as const }; });
      const oldAttempt = attempt(fixture.users.member.id, oldInput);
      await scanHold.reached;
      expect(await documentsOf(fixture, [file.id]), "setup: nothing staged yet").toEqual([]);
      await makeClaimStale(receiptId);

      // The new attempt claims, stages its copy and parks before it binds.
      const bindHold = latch();
      faults.holdAfterUpload = { documentId: file.id, reached: bindHold.reach, release: bindHold.release };
      const newAttempt = attempt(fixture.users.member.id, newInput);
      await bindHold.reached;
      const staged = await documentsOf(fixture, [file.id]);
      expect(staged.map((row) => row.itemId), "setup: the new attempt's copy is staged, not bound").toEqual([null]);

      // The old attempt gets "scanner away" and runs its failure clean-up while the new one is mid-run.
      scanHold.open();
      const old = await oldAttempt;
      expect(old.result, "the old attempt is refused").toBeUndefined();
      expect(old.error).toBeDefined();
      expect(await documentsOf(fixture, [file.id]), "the old attempt's clean-up deleted none of the new attempt's documents").toEqual(staged);
      expect(await receiptOf(receiptId), "the old attempt did not release the new attempt's claim").toMatchObject({ status: "approving", approvalOperationId: newInput.operationId });

      bindHold.open();
      const fresh = await newAttempt;
      expect(fresh.error).toBeUndefined();
      expect(fresh.result).toMatchObject({ outcome: "approved", itemId: targetItemId });
      expect((await documentsOf(fixture, [file.id])).map((row) => row.itemId), "the new attempt's document is bound to the target").toEqual([targetItemId]);
      expect(await heldRows(receiptId)).toEqual([{ id: file.id, status: "assigned", assignedDocumentId: file.id }]);
      expect(await itemIds(fixture), "no item beyond the target").toEqual(itemsBefore);
      expect(await receiptOf(receiptId)).toMatchObject({ status: "completed", approvalOperationId: newInput.operationId, approvedItemId: targetItemId });
    });
  }, 60_000);

  it("#1832 (e): a retry under the same key reclaims; the first attempt's scanner failure then leaves the retry's claim and documents alone", async () => {
    const fixture = await createIntegrationFixture("aon-1832-e");
    await withRequiredScanMode(async () => {
      const { receiptId, attachments } = await seedMail(fixture, ["1832-e-one"]);
      const ids = attachments.map(({ id }) => id);
      const before = await itemIds(fixture);
      const input = requestFor(fixture, receiptId, ids);

      // The first attempt parks in the scanner.
      const scanHold = latch();
      scan.mockImplementationOnce(async () => { scanHold.reach(); await scanHold.release; return { status: "error" as const, reason: "unavailable" as const }; });
      const firstAttempt = attempt(fixture.users.member.id, input);
      await scanHold.reached;
      await makeClaimStale(receiptId);

      // The same key again: it reclaims, claims afresh, stages and parks before it binds.
      const bindHold = latch();
      faults.holdAfterUpload = { documentId: ids[0]!, reached: bindHold.reach, release: bindHold.release };
      const secondAttempt = attempt(fixture.users.member.id, { ...input });
      await bindHold.reached;
      const staged = await documentsOf(fixture, ids);
      expect(staged.map((row) => row.itemId), "setup: the second attempt's copy is staged, not bound").toEqual([null]);

      // The first attempt gets "scanner away" and runs its failure clean-up.
      scanHold.open();
      const first = await firstAttempt;
      expect(first.result, "the first attempt is refused").toBeUndefined();
      expect(first.error).toBeDefined();
      expect(await documentsOf(fixture, ids), "the first attempt's clean-up deleted none of the second attempt's documents").toEqual(staged);
      expect(await receiptOf(receiptId), "the first attempt did not reset the second attempt's claim").toMatchObject({ status: "approving", approvalOperationId: input.operationId });

      bindHold.open();
      const second = await secondAttempt;
      expect(second.error).toBeUndefined();
      expect(second.result).toMatchObject({ outcome: "approved", itemId: input.operationId });
      expect(await receiptOf(receiptId)).toMatchObject({ status: "completed", approvalOperationId: input.operationId, approvedItemId: input.operationId });
      expect(await itemIds(fixture), "one new item").toEqual([...before, input.operationId].sort());
      const bound = (await boundDocuments(fixture)).filter((row) => row.id !== fixture.document.id);
      expect(bound.map((row) => [row.id, row.itemId])).toEqual(ids.map((id) => [id, input.operationId]));
      expect(await heldRows(receiptId)).toEqual(ids.map((id) => ({ id, status: "assigned", assignedDocumentId: id })));
    });
  }, 60_000);
});
