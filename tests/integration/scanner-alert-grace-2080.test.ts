/**
 * #2080: the scanner-down alert waits until the scanner has failed every check
 * for 5 minutes (a "pending" period before "firing"), and an alerted outage
 * that ends sends one "back" mail. Real PostgreSQL; the scanner and the mail
 * wire are stubbed. The clock is faked (Date only, so the database driver is
 * untouched): the health check takes `now`, and the held-upload path and the
 * alert claim read `new Date()`, so both are driven by the same fake clock.
 *
 * Assumed, since the issue gives no wording: the "back" mail is a second mail
 * to the administrator whose subject differs from the alert's and mentions
 * "back" (subject or text, any case). Its exact text is not asserted.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { auditLog, users } from "@/db/schema";
import { log } from "@/lib/logger";
import { pingClamAv, scanFileWithClamAv } from "@/server/documents/scanner";
import { accountAddressColumns, cleanupIntegrationEnvironment, createIntegrationFixture, withRequiredScanMode as withRequiredScanModeKeepingConfig } from "./support/fixtures";
import { callRouteForSession, loadRoute } from "./support/request-event";
import { syntheticPdf as createSyntheticPdf } from "../support/synthetic-documents";

const mocks = vi.hoisted(() => ({ sendBoundedMail: vi.fn() }));

vi.mock("@/server/invitations/send", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/invitations/send")>()),
  sendBoundedMail: mocks.sendBoundedMail,
}));

vi.mock("@/server/documents/scanner", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/documents/scanner")>(),
  scanFileWithClamAv: vi.fn(),
  pingClamAv: vi.fn(),
}));

const { POST: uploadDocument } = await loadRoute("households/[householdId]/items/[itemId]/documents");

const syntheticPdf = createSyntheticPdf("synthetic held document");
const namespace = `scanner-grace-${randomUUID()}`;
const adminAddress = `${namespace}-admin@harlow.example`;
let adminId = "";
let start = new Date();

type Mail = { subject: string; text: string };
const mails = () => (mocks.sendBoundedMail.mock.calls as Array<[string, Mail]>)
  .filter(([to]) => to === adminAddress).map(([, mail]) => mail);

/** The fake clock: minutes after the test's start. */
const at = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
const down = async () => false;
const up = async () => true;
async function check(ping: () => Promise<boolean>, minutes: number) {
  vi.setSystemTime(at(minutes));
  const { runScannerHealthCheck } = await import("@/server/document-maintenance/scanner-health");
  return runScannerHealthCheck({ ping }, { now: at(minutes) });
}

const withRequiredScanMode = <T>(work: () => Promise<T>) => withRequiredScanModeKeepingConfig(work, () => {
  vi.mocked(scanFileWithClamAv).mockReset();
  vi.mocked(pingClamAv).mockReset();
});
async function heldUpload(fixture: Awaited<ReturnType<typeof createIntegrationFixture>>, minutes: number) {
  vi.setSystemTime(at(minutes));
  vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "unavailable" });
  vi.mocked(pingClamAv).mockResolvedValue(false);
  const session = await fixture.session("member");
  return callRouteForSession(uploadDocument, session, {
    url: `http://127.0.0.1:3000/api/households/${fixture.household.id}/items/${fixture.item.id}/documents`,
    method: "POST",
    headers: {
      "content-length": String(syntheticPdf.length),
      "content-type": "application/pdf",
      "x-orbit-filename": encodeURIComponent("policy.pdf"),
      "x-orbit-document-id": randomUUID(),
    },
    body: syntheticPdf,
    params: { householdId: fixture.household.id, itemId: fixture.item.id },
  });
}

beforeEach(async () => {
  mocks.sendBoundedMail.mockReset();
  mocks.sendBoundedMail.mockResolvedValue({ sentAt: new Date(), sendError: null });
  vi.stubEnv("APP_URL", "https://orbit.harlow.example");
  vi.stubEnv("SMTP_URL", "smtp://smtp.harlow.example:587");
  vi.spyOn(log, "info").mockImplementation(() => undefined);
  vi.spyOn(log, "warn").mockImplementation(() => undefined);
  vi.spyOn(log, "error").mockImplementation(() => undefined);
  adminId = randomUUID();
  await getDb().insert(users).values({
    id: adminId,
    ...(await accountAddressColumns(adminId, adminAddress)),
    emailVerified: true,
    displayName: "Harlow grace admin",
    isInstanceAdmin: true,
  });
  start = new Date();
  vi.useFakeTimers({ toFake: ["Date"], now: start });
});

afterEach(async () => {
  vi.useRealTimers();
  // A healthy ping clears any pending or open outage this process remembers.
  const { runScannerHealthCheck } = await import("@/server/document-maintenance/scanner-health");
  await runScannerHealthCheck({ ping: up }, { now: new Date() });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(scanFileWithClamAv).mockReset();
  vi.mocked(pingClamAv).mockReset();
  await getDb().delete(auditLog).where(and(eq(auditLog.action, "admin_alert_sent"), eq(auditLog.entityType, "instance_authority")));
  await getDb().delete(users).where(inArray(users.id, [adminId]));
});

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

describe("#2080 the alert waits for the outage to last 5 minutes", () => {
  it("one failed ping followed by a healthy one sends no mail, alert or back", async () => {
    await check(down, 0);
    await check(up, 5);
    await check(up, 10);
    expect(mails()).toHaveLength(0);
  });

  it("a failed ping sends nothing at once or at 4 minutes, and one alert at 5 minutes", async () => {
    await check(down, 0);
    expect(mails(), "nothing on the first failed ping").toHaveLength(0);
    await check(down, 4);
    expect(mails(), "nothing before the outage has lasted 5 minutes").toHaveLength(0);
    await check(down, 5);
    expect(mails(), "one alert once it has").toHaveLength(1);
  });

  it("a scanner that stays down sends one alert, not one per check", async () => {
    for (const minutes of [0, 5, 10, 15, 60]) await check(down, minutes);
    expect(mails()).toHaveLength(1);
  });

  it("a ping that throws counts as a failure for the 5 minutes", async () => {
    const throwing = async () => { throw new Error("connect ECONNREFUSED"); };
    await check(throwing, 0);
    expect(mails()).toHaveLength(0);
    await check(throwing, 5);
    expect(mails()).toHaveLength(1);
  });

  it("a healthy ping inside the 5 minutes restarts the count", async () => {
    await check(down, 0);
    await check(up, 3);
    await check(down, 6);
    await check(down, 9);
    expect(mails(), "6 to 9 is only 3 minutes down").toHaveLength(0);
    await check(down, 11);
    expect(mails(), "6 to 11 is 5 minutes down").toHaveLength(1);
  });
});

describe("#2080 the all-clear", () => {
  it("recovery after an alert sends one back mail, and a later healthy ping sends no more", async () => {
    await check(down, 0);
    await check(down, 5);
    expect(mails()).toHaveLength(1);
    const [alert] = mails();

    await check(up, 10);
    const sent = mails();
    expect(sent, "the alert and one back mail").toHaveLength(2);
    expect(sent[1]!.subject, "a different mail from the alert").not.toBe(alert!.subject);
    expect(`${sent[1]!.subject} ${sent[1]!.text}`).toMatch(/back/i);

    await check(up, 15);
    await check(up, 20);
    expect(mails(), "the all-clear is sent once").toHaveLength(2);
  });

  it("a recovery with no alert sent sends no back mail", async () => {
    await check(down, 0);
    await check(down, 4);
    await check(up, 6);
    expect(mails()).toHaveLength(0);
  });
});

describe("#2080 the held-upload path follows the health check", () => {
  it("an upload held because the scanner is down does not alert before the check has seen 5 minutes", async () => {
    const fixture = await createIntegrationFixture("scanner-grace-upload");
    await withRequiredScanMode(async () => {
      await check(down, 0);
      expect((await heldUpload(fixture, 1)).status).toBe(202);
      // The next failing check shares the alert's fault lock, so any alert the
      // upload started in the background has settled by the time it returns.
      await check(down, 2);
      expect(mails(), "the held upload alerted early").toHaveLength(0);

      await check(down, 5);
      expect(mails(), "the check alerts at 5 minutes, and the upload adds no second mail").toHaveLength(1);
    });
  });
});

describe("#2080 the existing repeat limits still hold", () => {
  it("one alert per outage within 24 hours, and another after 24 hours", async () => {
    await check(down, 0);
    await check(down, 5);
    await check(down, 10);
    await check(down, 23 * 60);
    expect(mails()).toHaveLength(1);

    const rows = await getDb().select().from(auditLog).where(eq(auditLog.action, "admin_alert_sent"));
    for (const row of rows.filter((candidate) => (candidate.changes as { userId?: string }).userId === adminId)) {
      await getDb().update(auditLog).set({ createdAt: new Date(row.createdAt.getTime() - 25 * 3_600_000) }).where(eq(auditLog.id, row.id));
    }
    await check(down, 25 * 60);
    expect(mails()).toHaveLength(2);
  });

  it("an outage that recurs within an hour of the last alert is not alerted again", async () => {
    await check(down, 0);
    await check(down, 5);
    const [alert] = mails();
    expect(mails()).toHaveLength(1);

    await check(up, 6);
    await check(down, 10);
    await check(down, 15);
    await check(down, 20);
    const alerts = mails().filter((mail) => mail.subject === alert!.subject);
    expect(alerts, "still one alert: it is within the hour").toHaveLength(1);
  });
});
