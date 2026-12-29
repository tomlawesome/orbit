/**
 * #2081: one forwarded email must not send two identical "review available"
 * mails. Written from the issue's "Done when" list before the fix.
 *
 * The message rows are seeded in the state ingestion leaves them in on
 * success (`pending_review`, `receiptStatus: "pending"`, no delivery rows:
 * imap-ingestion.ts finishes with exactly that update), then
 * `runImapReceiptCycle` runs once against a stubbed nodemailer transport.
 * Only nodemailer's `createTransport` is stood in for.
 */
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { imapIngestionMessages, imapNotificationDeliveries } from "@/db/schema";
import { cleanupIntegrationEnvironment, createIntegrationFixture, type IntegrationFixture } from "./support/fixtures";
import { clearMailState, fakeTransporter, setUpSending } from "./support/mail-sending-1629";

const mocks = vi.hoisted(() => ({ createTransport: vi.fn() }));
vi.mock("nodemailer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("nodemailer")>();
  const replaced = { ...actual, createTransport: mocks.createTransport };
  return { ...replaced, default: { ...actual.default, createTransport: mocks.createTransport } };
});

const { runImapReceiptCycle } = await import("@/server/mail-in/imap-receipt-worker");

let fixture: IntegrationFixture;
let sendMail: ReturnType<typeof vi.fn>;

interface SentMail { to: string; subject: string; text: string; html: string }
const mailsSent = (): SentMail[] => sendMail.mock.calls.map(([message]) => message as SentMail);

async function seedMessage(status: "processing" | "pending_review", uid: number): Promise<string> {
  const [message] = await getDb().insert(imapIngestionMessages).values({
    mailbox: "private", mailboxUidValidity: "double-2081", mailboxUid: uid,
    recipientAliasSha256: `double-2081-${uid}`,
    userId: fixture.users.member.id, householdId: fixture.household.id, status,
    expiresAt: new Date(Date.now() + 86_400_000),
    receiptStatus: status === "pending_review" ? "pending" : "processing",
  }).returning({ id: imapIngestionMessages.id });
  return message.id;
}

async function markReadyForReview(messageId: string): Promise<void> {
  // What ingestion's final update does (imap-ingestion.ts "finished").
  await getDb().update(imapIngestionMessages).set({ status: "pending_review", updatedAt: new Date() })
    .where(eq(imapIngestionMessages.id, messageId));
}

beforeEach(async () => {
  fixture = await createIntegrationFixture("imap-double-review-2081");
  await getDb().delete(imapNotificationDeliveries);
  vi.stubEnv("APP_URL", "https://orbit.invalid.example");
  sendMail = vi.fn(async () => ({ messageId: "<fake@orbit-test.example>" }));
  mocks.createTransport.mockReset();
  mocks.createTransport.mockImplementation(() => ({ ...fakeTransporter(), sendMail }));
  await setUpSending(fixture.users.admin.id);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await getDb().delete(imapNotificationDeliveries);
  await getDb().delete(imapIngestionMessages);
  await clearMailState();
  await fixture.cleanup();
});

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

describe("one forwarded email sends the member one notice for the same news (#2081)", () => {
  it("sends exactly one mail when the message is already pending_review before the receipt cycle runs", async () => {
    await seedMessage("pending_review", 2081);

    await runImapReceiptCycle();

    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it("closes the receipt row without a send, and does not send it later, when the review is ready first", async () => {
    const messageId = await seedMessage("pending_review", 2082);

    await runImapReceiptCycle();
    await runImapReceiptCycle();

    expect(sendMail).toHaveBeenCalledTimes(1);
    const rows = await getDb().select({ kind: imapNotificationDeliveries.kind, status: imapNotificationDeliveries.status })
      .from(imapNotificationDeliveries).where(eq(imapNotificationDeliveries.messageId, messageId));
    expect(rows.filter((row) => row.kind === "review_ready" && row.status === "sent")).toHaveLength(1);
    expect(rows.filter((row) => row.kind === "receipt" && row.status === "sent")).toHaveLength(0);
  });

  it("sends a receipt while the message is still processing, then one review notice when it is ready", async () => {
    const messageId = await seedMessage("processing", 2083);

    await runImapReceiptCycle();
    expect(sendMail).toHaveBeenCalledTimes(1);

    await markReadyForReview(messageId);
    await runImapReceiptCycle();
    await runImapReceiptCycle();

    expect(sendMail).toHaveBeenCalledTimes(2);
    const sent = await getDb().select({ kind: imapNotificationDeliveries.kind }).from(imapNotificationDeliveries)
      .where(and(eq(imapNotificationDeliveries.messageId, messageId), eq(imapNotificationDeliveries.status, "sent")));
    expect(sent.map((row) => row.kind).sort()).toEqual(["receipt", "review_ready"]);
  });

  it("words each mail by its kind when a receipt and a review notice both send", async () => {
    const messageId = await seedMessage("processing", 2084);

    await runImapReceiptCycle();
    await markReadyForReview(messageId);
    await runImapReceiptCycle();

    const [receipt, review] = mailsSent();
    expect(receipt).toBeDefined();
    expect(review).toBeDefined();
    expect(review.subject).not.toBe(receipt.subject);
    expect(review.text).not.toBe(receipt.text);
    expect(review.subject).toMatch(/review/i);
    expect(receipt.subject).not.toMatch(/review/i);
  });
});

/*
 * #1990 (G/A-R2): the receipt's close is one transaction: the read of the
 * message's status, the delivery's close and the message's
 * `receiptStatus = "cancelled"` change together or not at all. The second write is
 * made to fail with a trigger that refuses that one update, so no seam in the
 * worker is needed. The delivery must then still be `processing` with its lease, so
 * the next cycle retries it. Needs a real database: not run when written.
 */
describe("a receipt superseded by the review is closed in one transaction (#1990)", () => {
  const TRIGGER = "orbit_test_refuse_receipt_cancel_1990";

  async function refuseCancelledReceiptStatus(): Promise<void> {
    await getDb().execute(sql.raw(`create or replace function ${TRIGGER}() returns trigger language plpgsql as $$ begin raise exception 'test: receipt_status cancelled refused'; end $$`));
    await getDb().execute(sql.raw(`create trigger ${TRIGGER} before update on imap_ingestion_messages for each row when (new.receipt_status = 'cancelled') execute function ${TRIGGER}()`));
  }
  async function allowAgain(): Promise<void> {
    await getDb().execute(sql.raw(`drop trigger if exists ${TRIGGER} on imap_ingestion_messages`));
    await getDb().execute(sql.raw(`drop function if exists ${TRIGGER}()`));
  }
  afterEach(allowAgain);

  it("leaves the delivery processing with its lease when the message's status write fails, so the next cycle retries it", async () => {
    const messageId = await seedMessage("pending_review", 2090);
    await refuseCancelledReceiptStatus();

    await runImapReceiptCycle().catch(() => undefined);

    const receipts = await getDb().select({ status: imapNotificationDeliveries.status, leaseToken: imapNotificationDeliveries.leaseToken })
      .from(imapNotificationDeliveries)
      .where(and(eq(imapNotificationDeliveries.messageId, messageId), eq(imapNotificationDeliveries.kind, "receipt")));
    expect(receipts).toHaveLength(1);
    expect(receipts[0].status).toBe("processing");
    expect(receipts[0].leaseToken).not.toBeNull();
    const [message] = await getDb().select({ receiptStatus: imapIngestionMessages.receiptStatus }).from(imapIngestionMessages)
      .where(eq(imapIngestionMessages.id, messageId));
    expect(message.receiptStatus).not.toBe("cancelled");
  });

  it("closes both rows together when nothing fails (control)", async () => {
    const messageId = await seedMessage("pending_review", 2091);

    await runImapReceiptCycle();

    const receipts = await getDb().select({ status: imapNotificationDeliveries.status })
      .from(imapNotificationDeliveries)
      .where(and(eq(imapNotificationDeliveries.messageId, messageId), eq(imapNotificationDeliveries.kind, "receipt")));
    expect(receipts.map((row) => row.status)).toEqual(["cancelled"]);
    const [message] = await getDb().select({ receiptStatus: imapIngestionMessages.receiptStatus }).from(imapIngestionMessages)
      .where(eq(imapIngestionMessages.id, messageId));
    expect(message.receiptStatus).toBe("cancelled");
  });
});
