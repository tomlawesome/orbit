/**
 * Member's held view (#1419), read model: the field is `scanHeld` on each
 * document the item's documents route lists (GET .../items/:itemId/documents),
 * a boolean separate from `ready`; the existing read model has no such field.
 *
 * #1419: when the virus scanner is down, hold new documents and email the
 * administrators. Real PostgreSQL; the scanner (`scanFileWithClamAv` and
 * `pingClamAv`) and the mail wire (`sendBoundedMail`) are stubbed.
 *
 * Names the build must provide (chosen by these tests from the spec):
 *   - `AdminAlertKind` gains "scanner_unavailable" (src/server/admin-alert.ts).
 *   - `runScannerHealthCheck(deps, { now })` exported from
 *     src/server/document-maintenance/scanner-health.ts, where
 *     `deps = { ping: () => Promise<boolean> }`. It calls `raiseAdminAlert`
 *     with kind "scanner_unavailable" when `ping` answers false or throws, and
 *     does nothing when it answers true.
 *   - One fault key for the scanner, shared by the health check and the upload
 *     path, so the 24 h dedupe covers both.
 *   - The alert needs no household: callers here pass none.
 *   - `runDocumentMaintenanceCycle` and the retry worker treat the scanner as
 *     down when `pingClamAv` answers false / `scanFileWithClamAv` reports
 *     "unavailable", and must not reject a held stage for age while it is down.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { auditLog, documentJobs, documentStagingObjects, documents, users } from "@/db/schema";
import { log } from "@/lib/logger";
import { runDocumentMaintenanceCycle } from "@/server/document-worker";
import { pingClamAv, scanFileWithClamAv } from "@/server/documents/scanner";
import { accountAddressColumns, cleanupIntegrationEnvironment, createIntegrationFixture, withRequiredScanMode as withRequiredScanModeKeepingConfig } from "./support/fixtures";
import { until } from "../../scripts/test-wait.mjs";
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

/* Every outage alert an upload starts (it never waits on the mail, #1421), so a test can wait for the alerts to settle instead of for a stretch of time.
   The upload reaches the alert through `alertScannerUnavailableFromUpload`, imported across the module
   boundary, so that is the export wrapped here; `alertScannerUnavailable` is called inside its own module,
   where a mock never sees it. The health check awaits its own alert, so it needs no tracking. */
const alerts = vi.hoisted(() => ({ started: [] as Array<Promise<void>> }));
vi.mock("@/server/document-maintenance/scanner-health", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/document-maintenance/scanner-health")>();
  return {
    ...original,
    alertScannerUnavailableFromUpload: (now: Date) => {
      const run = original.alertScannerUnavailableFromUpload(now);
      alerts.started.push(run);
      return run;
    },
  };
});
/** Resolves once every alert started so far has finished (the alert never throws). */
const alertsSettled = async () => { await Promise.all(alerts.started); };

const { POST: uploadDocument, GET: listDocuments } = await loadRoute("households/[householdId]/items/[itemId]/documents");

/* Loaded when a case runs, so a missing module fails that case with that reason. */
const healthCheck = async (ping: () => Promise<boolean>, now: Date) =>
  (await import("@/server/document-maintenance/scanner-health")).runScannerHealthCheck({ ping }, { now });

/* #2080: the alert fires only once the scanner has failed every check for 5
   minutes, so a test that expects an alert fails a check at `start` and again
   5 minutes later. */
const GRACE_MS = 5 * 60_000;
const failFor5Minutes = async (start: Date) => {
  await healthCheck(async () => false, start);
  await healthCheck(async () => false, new Date(start.getTime() + GRACE_MS));
};

const syntheticPdf = createSyntheticPdf("synthetic held document");
const namespace = `scanner-hold-${randomUUID()}`;
const adminAddress = `${namespace}-admin@harlow.example`;
let adminId = "";

function scannerDown(): void {
  vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "unavailable" });
  vi.mocked(pingClamAv).mockResolvedValue(false);
}
function scannerUp(verdict: { status: "clean" } | { status: "infected"; signature: string } = { status: "clean" }): void {
  vi.mocked(scanFileWithClamAv).mockResolvedValue(verdict);
  vi.mocked(pingClamAv).mockResolvedValue(true);
}

const withRequiredScanMode = <T>(work: () => Promise<T>) => withRequiredScanModeKeepingConfig(work, () => {
  vi.mocked(scanFileWithClamAv).mockReset();
  vi.mocked(pingClamAv).mockReset();
});

/** Mails to this test's administrator that are about the scanner. */
const scannerMails = () => (mocks.sendBoundedMail.mock.calls as Array<[string, { subject: string; text: string }]>)
  .filter(([to]) => to === adminAddress);

async function upload(fixture: Awaited<ReturnType<typeof createIntegrationFixture>>, documentId: string) {
  const session = await fixture.session("member");
  return callRouteForSession(uploadDocument, session, {
    url: `http://127.0.0.1:3000/api/households/${fixture.household.id}/items/${fixture.item.id}/documents`,
    method: "POST",
    headers: {
      "content-length": String(syntheticPdf.length),
      "content-type": "application/pdf",
      "x-orbit-filename": encodeURIComponent("policy.pdf"),
      "x-orbit-document-id": documentId,
    },
    body: syntheticPdf,
    params: { householdId: fixture.household.id, itemId: fixture.item.id },
  });
}

const stateOf = async (documentId: string) => (await getDb().select({ lifecycle: documents.lifecycle, failureCode: documents.failureCode })
  .from(documents).where(eq(documents.id, documentId)))[0];
const makeJobDue = (documentId: string) => getDb().update(documentJobs).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
  .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
// eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
const expireWindow = (documentId: string) => getDb().update(documentStagingObjects).set({ recoveryExpiresAt: new Date(Date.now() - 60 * 60_000) })
  .where(eq(documentStagingObjects.documentId, documentId));
const stagesOf = async (documentId: string) => getDb().select({ status: documentStagingObjects.status })
  .from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId));

beforeEach(async () => {
  alerts.started.length = 0;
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
    displayName: "Harlow scanner admin",
    isInstanceAdmin: true,
  });
});

afterEach(async () => {
  // A healthy ping clears the failed-check run this process remembers (#2080).
  await healthCheck(async () => true, new Date());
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

describe("a held document does not expire while the scanner is down", () => {
  it("stays scanning past the recovery window, then is scanned and becomes available when the scanner returns", async () => {
    const fixture = await createIntegrationFixture("scanner-hold-window");
    const documentId = randomUUID();
    scannerDown();
    await withRequiredScanMode(async () => {
      expect((await upload(fixture, documentId)).status).toBe(202);

      await expireWindow(documentId);
      await runDocumentMaintenanceCycle();
      expect(await stateOf(documentId)).toMatchObject({ lifecycle: "scanning" });
      expect(await stagesOf(documentId)).toEqual([{ status: "pending" }]);

      // The retry runs while the scanner is still down: still held, not rejected.
      await makeJobDue(documentId);
      await runDocumentMaintenanceCycle();
      expect(await stateOf(documentId)).toMatchObject({ lifecycle: "scanning" });
      expect(await stagesOf(documentId)).toEqual([{ status: "pending" }]);

      scannerUp();
      await makeJobDue(documentId);
      await runDocumentMaintenanceCycle();
      expect(await stateOf(documentId)).toEqual({ lifecycle: "available", failureCode: null });
      expect(await stagesOf(documentId)).toHaveLength(0);
    });
  });

  it("still rejects on a malware verdict once the scanner is back, even past the window", async () => {
    const fixture = await createIntegrationFixture("scanner-hold-malware");
    const documentId = randomUUID();
    scannerDown();
    await withRequiredScanMode(async () => {
      expect((await upload(fixture, documentId)).status).toBe(202);
      await expireWindow(documentId);
      await runDocumentMaintenanceCycle();
      expect(await stateOf(documentId)).toMatchObject({ lifecycle: "scanning" });

      scannerUp({ status: "infected", signature: "synthetic-signature" });
      await makeJobDue(documentId);
      await runDocumentMaintenanceCycle();
      expect(await stateOf(documentId)).toEqual({ lifecycle: "rejected", failureCode: "malware_detected" });
      expect(await stagesOf(documentId)).toHaveLength(0);
    });
  });
});

describe("a held document is never given up on while the scanner is down", () => {
  it("survives more than five unavailable retries, then is scanned and becomes available with no administrator action", async () => {
    const fixture = await createIntegrationFixture("scanner-hold-many-retries");
    const documentId = randomUUID();
    scannerDown();
    await withRequiredScanMode(async () => {
      expect((await upload(fixture, documentId)).status).toBe(202);
      for (let retry = 0; retry < 7; retry += 1) {
        await makeJobDue(documentId);
        await runDocumentMaintenanceCycle();
        expect(await stateOf(documentId)).toMatchObject({ lifecycle: "scanning" });
        const [job] = await getDb().select({ status: documentJobs.status }).from(documentJobs)
          .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
        expect(job!.status).not.toBe("failed");
      }
      expect(await stagesOf(documentId)).toEqual([{ status: "pending" }]);

      scannerUp();
      await makeJobDue(documentId);
      await runDocumentMaintenanceCycle();
      expect(await stateOf(documentId)).toEqual({ lifecycle: "available", failureCode: null });
      expect(await stagesOf(documentId)).toHaveLength(0);
    });
  });
});

describe("the scanner health check and the administrator alert", () => {
  const NOW = new Date();

  it("raises one scanner_unavailable alert, mailed once to the administrator, when the check has failed for 5 minutes", async () => {
    await healthCheck(async () => false, NOW);
    expect(scannerMails(), "not on the first failed check (#2080)").toHaveLength(0);
    await healthCheck(async () => false, new Date(NOW.getTime() + GRACE_MS));

    const mails = scannerMails();
    expect(mails).toHaveLength(1);
    const rows = await getDb().select().from(auditLog).where(eq(auditLog.action, "admin_alert_sent"));
    expect(rows.filter((row) => (row.changes as { userId?: string }).userId === adminId)
      .map((row) => (row.changes as { kind?: string }).kind)).toEqual(["scanner_unavailable"]);
  });

  it("counts a ping that throws as a failure", async () => {
    const throwing = async () => { throw new Error("connect ECONNREFUSED"); };
    await healthCheck(throwing, NOW);
    await healthCheck(throwing, new Date(NOW.getTime() + GRACE_MS));
    expect(scannerMails()).toHaveLength(1);
  });

  it("sends nothing when the scanner answers", async () => {
    await healthCheck(async () => true, NOW);
    expect(scannerMails()).toHaveLength(0);
  });

  it("sends nothing for a second failure within 24 hours, and mails again after 24 hours", async () => {
    await healthCheck(async () => false, NOW);
    await healthCheck(async () => false, new Date(NOW.getTime() + 5 * 60_000));
    await healthCheck(async () => false, new Date(NOW.getTime() + 23 * 3_600_000));
    expect(scannerMails()).toHaveLength(1);

    const rows = await getDb().select().from(auditLog).where(eq(auditLog.action, "admin_alert_sent"));
    for (const row of rows.filter((candidate) => (candidate.changes as { userId?: string }).userId === adminId)) {
      await getDb().update(auditLog).set({ createdAt: new Date(row.createdAt.getTime() - 25 * 3_600_000) }).where(eq(auditLog.id, row.id));
    }
    await healthCheck(async () => false, new Date(NOW.getTime() + 25 * 3_600_000));
    expect(scannerMails()).toHaveLength(2);
  });

  it("raises the alert for an upload held because the scanner is down, and the health check then adds no second mail", async () => {
    const fixture = await createIntegrationFixture("scanner-hold-upload-alert");
    scannerDown();
    // The health check has seen the scanner fail for 5 minutes (#2080): only then may an upload alert.
    await healthCheck(async () => false, new Date(Date.now() - GRACE_MS));
    await withRequiredScanMode(async () => {
      expect((await upload(fixture, randomUUID())).status).toBe(202);
      // The upload never waits on the mail (#1421): poll for it after the answer.
      await until("the administrator is mailed", () => scannerMails().length >= 1);
      expect(alerts.started, "the wait sees the held upload's alert").toHaveLength(1);
      await alertsSettled();

      await healthCheck(async () => false, new Date());
      expect(scannerMails()).toHaveLength(1);
    });
  });

  it("an upload after a failed health check adds no second mail, and a second held upload adds none either", async () => {
    const fixture = await createIntegrationFixture("scanner-hold-upload-dedupe");
    await failFor5Minutes(new Date(Date.now() - GRACE_MS));
    expect(scannerMails()).toHaveLength(1);
    scannerDown();
    await withRequiredScanMode(async () => {
      expect((await upload(fixture, randomUUID())).status).toBe(202);
      expect((await upload(fixture, randomUUID())).status).toBe(202);
      // Every alert the uploads started has finished, so a (wrong) second mail would be in by now.
      expect(alerts.started, "the wait sees each held upload's alert").toHaveLength(2);
      await alertsSettled();
      expect(scannerMails()).toHaveLength(1);
    });
  });
});

/* Review fixes (#1419). */
const jobOf = async (documentId: string) => (await getDb().select({ status: documentJobs.status, attempts: documentJobs.attempts, nextAttemptAt: documentJobs.nextAttemptAt })
  .from(documentJobs).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan"))))[0]!;

describe("an unavailable retry keeps its attempt only while the ping also fails", () => {
  it("uses an attempt each time when the ping succeeds, and fails the job after five", async () => {
    const fixture = await createIntegrationFixture("scanner-hold-ping-ok");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "unavailable" });
    vi.mocked(pingClamAv).mockResolvedValue(true);
    await withRequiredScanMode(async () => {
      expect((await upload(fixture, documentId)).status).toBe(202);
      for (let retry = 0; retry < 7; retry += 1) {
        await makeJobDue(documentId);
        await runDocumentMaintenanceCycle();
      }
      expect((await jobOf(documentId)).status).toBe("failed");
    });
  });
});

describe("the retry delay grows while the scanner is unreachable", () => {
  it("never shortens, and reaches the 15-minute cap after a long outage", async () => {
    const fixture = await createIntegrationFixture("scanner-hold-delay");
    const documentId = randomUUID();
    scannerDown();
    await withRequiredScanMode(async () => {
      expect((await upload(fixture, documentId)).status).toBe(202);
      let previous = 0;
      let last = 0;
      for (let retry = 0; retry < 8; retry += 1) {
        await makeJobDue(documentId);
        await runDocumentMaintenanceCycle();
        last = (await jobOf(documentId)).nextAttemptAt.getTime() - Date.now();
        expect(last).toBeGreaterThanOrEqual(previous - 5_000);
        previous = last;
      }
      expect(last).toBeGreaterThan(14 * 60_000);
      expect(last).toBeLessThanOrEqual(15 * 60_000);
    });
  });
});

describe("what raises the scanner alert", () => {
  it("does not mail administrators for an upload held on a scanner timeout", async () => {
    const fixture = await createIntegrationFixture("scanner-hold-timeout");
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "timeout" });
    vi.mocked(pingClamAv).mockResolvedValue(true);
    // The health check has seen the scanner fail for 5 minutes, so an alert the upload wrongly raised would mail.
    await healthCheck(async () => false, new Date(Date.now() - GRACE_MS));
    await withRequiredScanMode(async () => {
      expect((await upload(fixture, randomUUID())).status).toBe(202);
      expect(alerts.started, "a timeout hold starts no alert").toHaveLength(0);
      await alertsSettled();
      expect(scannerMails()).toHaveLength(0);
    });
  });

  it("mails each administrator once when five uploads are held at once and a health check runs alongside", async () => {
    const fixture = await createIntegrationFixture("scanner-hold-concurrent");
    scannerDown();
    await healthCheck(async () => false, new Date(Date.now() - GRACE_MS));
    await withRequiredScanMode(async () => {
      const results = await Promise.all([
        ...Array.from({ length: 5 }, () => upload(fixture, randomUUID())),
        healthCheck(async () => false, new Date()),
      ]);
      expect(results.slice(0, 5).map((response) => (response as Response).status)).toEqual([202, 202, 202, 202, 202]);
      await until("the administrator is mailed", () => scannerMails().length >= 1);
      expect(alerts.started, "the wait sees each held upload's alert").toHaveLength(5);
      await alertsSettled();
      expect(scannerMails()).toHaveLength(1);
    });
  });
});

describe("the scanner mail wording", () => {
  it("a repeat mail after 25 hours still gives the time the scanner first stopped answering", async () => {
    const first = new Date("2026-11-01T09:40:00Z");
    await failFor5Minutes(first);
    for (const row of await getDb().select().from(auditLog).where(eq(auditLog.action, "admin_alert_sent"))) {
      if ((row.changes as { userId?: string }).userId === adminId) await getDb().update(auditLog).set({ createdAt: first }).where(eq(auditLog.id, row.id));
    }
    await healthCheck(async () => false, new Date(first.getTime() + 25 * 3_600_000));

    const mails = scannerMails();
    expect(mails).toHaveLength(2);
    expect(mails[0]![1].text).toContain("1 Nov 2026 at 09:40 UTC");
    expect(mails[1]![1].text).toContain("1 Nov 2026 at 09:40 UTC");
    expect(mails[1]![1].text).not.toContain("2 Nov 2026 at 10:40 UTC");
  });

  it("with no pending stages the mail says exactly the ratified sentence and no variant", async () => {
    await getDb().delete(documentStagingObjects).where(eq(documentStagingObjects.status, "pending"));
    await failFor5Minutes(new Date());

    const text = scannerMails()[0]![1].text;
    expect(text).toContain("New documents are being held, not refused, until it is back.");
    expect(text).not.toContain("holds new documents until it is back");
  });

  it("an import-undo mail with no household omits the household line", async () => {
    const { raiseAdminAlert } = await import("@/server/admin-alert");
    await raiseAdminAlert({ kind: "import_undo_failed", faultKey: `import-${randomUUID()}`, occurredAt: new Date("2026-11-07T14:05:00Z") });

    const text = scannerMails()[0]![1].text;
    expect(text).not.toMatch(/^household:/im);
    expect(text).not.toContain("unknown");
  });
});

describe("staging purge while the scanner is down", () => {
  it("still expires an operator-discarded stage on time", async () => {
    const fixture = await createIntegrationFixture("scanner-hold-discard");
    const documentId = randomUUID();
    scannerDown();
    await withRequiredScanMode(async () => {
      expect((await upload(fixture, documentId)).status).toBe(202);
      await getDb().update(documentStagingObjects)
        // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
        .set({ purgeFailureCode: "operator_discard_requested", recoveryExpiresAt: new Date(Date.now() - 60 * 60_000) })
        .where(eq(documentStagingObjects.documentId, documentId));
      await runDocumentMaintenanceCycle();
      expect(await stateOf(documentId)).toEqual({ lifecycle: "rejected", failureCode: "scan_recovery_expired" });
    });
  });
});

describe("held retries during an outage (#1419)", () => {
  it("add at most one audit row for the document, and the delay goes 1, 2, 4, 8, then 15 minutes", async () => {
    const fixture = await createIntegrationFixture("scanner-hold-no-audit-per-retry");
    const documentId = randomUUID();
    scannerDown();
    await withRequiredScanMode(async () => {
      expect((await upload(fixture, documentId)).status).toBe(202);
      const delays: number[] = [];
      for (let retry = 0; retry < 8; retry += 1) {
        await makeJobDue(documentId);
        await runDocumentMaintenanceCycle();
        delays.push(Math.round(((await jobOf(documentId)).nextAttemptAt.getTime() - Date.now()) / 60_000));
      }
      expect(delays).toEqual([1, 2, 4, 8, 15, 15, 15, 15]);

      const heldRows = await getDb().select({ id: auditLog.id }).from(auditLog)
        .where(and(eq(auditLog.entityType, "document"), eq(auditLog.entityId, documentId), eq(auditLog.action, "document_scan_retry_held")));
      expect(heldRows.length).toBeLessThanOrEqual(1);
    });
  });
});

describe("a successful health check ends an outage (#1419)", () => {
  it("counts a later outage the same day as new: its start is 14:00, not 09:40", async () => {
    const first = new Date("2026-11-01T09:40:00Z");
    await failFor5Minutes(first);
    const ownRows = async () => (await getDb().select().from(auditLog).where(eq(auditLog.action, "admin_alert_sent")))
      .filter((row) => (row.changes as { userId?: string }).userId === adminId);
    for (const row of await ownRows()) await getDb().update(auditLog).set({ createdAt: first }).where(eq(auditLog.id, row.id));
    expect(scannerMails()).toHaveLength(1);

    await healthCheck(async () => true, new Date("2026-11-01T12:00:00Z"));
    expect(scannerMails(), "the alert and one back mail (#2080)").toHaveLength(2);
    await failFor5Minutes(new Date("2026-11-01T14:00:00Z"));

    // The 24-hour repeat limit may hold the second mail back, so judge the stored
    // record: the newest alert row for this administrator must give 14:00 as the start.
    const rows = (await ownRows()).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    expect((rows[0]!.changes as { since?: string }).since).toBe("2026-11-01T14:00:00.000Z");
    // And any mail that did go out must not carry the first outage's start time.
    const alertSubject = scannerMails()[0]![1].subject;
    for (const [, mail] of scannerMails().filter(([, candidate]) => candidate.subject === alertSubject).slice(1)) {
      expect(mail.text).toContain("1 Nov 2026 at 14:00 UTC");
      expect(mail.text).not.toContain("09:40");
    }
  });
});

/* The member's held view (#1419): what the document read model says. */
async function readModel(fixture: Awaited<ReturnType<typeof createIntegrationFixture>>, documentId: string) {
  const session = await fixture.session("member");
  const response = await callRouteForSession(listDocuments, session, {
    url: `http://127.0.0.1:3000/api/households/${fixture.household.id}/items/${fixture.item.id}/documents`,
    params: { householdId: fixture.household.id, itemId: fixture.item.id },
  });
  expect(response.status).toBe(200);
  const found = ((await response.json()).documents as Array<Record<string, unknown>>).find((doc) => doc.id === documentId);
  expect(found).toBeDefined();
  return found!;
}

describe("the document read model's held flag, scanHeld (#1419)", () => {
  it("is true after an upload held for scanner_unavailable, apart from ready", async () => {
    const fixture = await createIntegrationFixture("scanner-hold-flag-upload");
    const documentId = randomUUID();
    scannerDown();
    await withRequiredScanMode(async () => {
      expect((await upload(fixture, documentId)).status).toBe(202);
      expect(await readModel(fixture, documentId)).toMatchObject({ lifecycle: "scanning", ready: false, scanHeld: true });
    });
  });

  it("stays true after a held retry", async () => {
    const fixture = await createIntegrationFixture("scanner-hold-flag-retry");
    const documentId = randomUUID();
    scannerDown();
    await withRequiredScanMode(async () => {
      expect((await upload(fixture, documentId)).status).toBe(202);
      await makeJobDue(documentId);
      await runDocumentMaintenanceCycle();
      expect(await readModel(fixture, documentId)).toMatchObject({ lifecycle: "scanning", scanHeld: true });
    });
  });

  it("is false once a retry reaches the scanner, whether it then scans clean or is still scanning", async () => {
    const fixture = await createIntegrationFixture("scanner-hold-flag-back");
    const documentId = randomUUID();
    scannerDown();
    await withRequiredScanMode(async () => {
      expect((await upload(fixture, documentId)).status).toBe(202);

      // Reached, but the scan did not finish clean (a protocol error is retried, not blamed on reach).
      vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "protocol" });
      vi.mocked(pingClamAv).mockResolvedValue(true);
      await makeJobDue(documentId);
      await runDocumentMaintenanceCycle();
      expect(await readModel(fixture, documentId)).toMatchObject({ lifecycle: "scanning", scanHeld: false });

      scannerUp();
      await makeJobDue(documentId);
      await runDocumentMaintenanceCycle();
      expect(await readModel(fixture, documentId)).toMatchObject({ lifecycle: "available", ready: true, scanHeld: false });
    });
  });

  it("is false for an ordinary scan", async () => {
    const fixture = await createIntegrationFixture("scanner-hold-flag-ordinary");
    const documentId = randomUUID();
    scannerUp();
    await withRequiredScanMode(async () => {
      expect((await upload(fixture, documentId)).status).toBe(201);
      expect(await readModel(fixture, documentId)).toMatchObject({ scanHeld: false });
    });
  });
});

describe("the scanner mail tells the administrator members were told (#1419)", () => {
  it("says members have been told an administrator has been notified", async () => {
    await failFor5Minutes(new Date());
    expect(scannerMails()[0]![1].text).toContain("Members have been told an administrator has been notified");
  });
});
