import { createHash, randomUUID } from "node:crypto";
import { readFile, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { and, desc, eq, notInArray, sql } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import * as database from "@/db";
import { auditLog, documentCrypto, documentJobs, documentStagingObjects, documents, imapIngestionAttachments, imapIngestionMessages, items, reviewedIntakeOperations } from "@/db/schema";
import { updateDocumentJob } from "@/server/admin-operations";
import { openDocumentDownload, readDocumentDownload, uploadItemDocument } from "@/server/document-repository";
import { reconcileDocumentStorage, runDocumentMaintenanceCycle } from "@/server/document-worker";
import { getDocumentConfig, resetDocumentConfigForTests } from "@/server/documents/config";
import { pingClamAv, scanFileWithClamAv } from "@/server/documents/scanner";
import { LocalDocumentStorage } from "@/server/documents/storage";
import { approveReviewedIntake, canonicalReviewedIntakeHash } from "@/server/reviewed-intake";
import { PDF_STORED_MAX_PAGES } from "@/server/documents/validation";
import { discardImapReviewItem } from "@/server/mail-in/imap-inbox";
import { reviewInboxState } from "@/server/mail-in/core/review-state";
import { AppError } from "@/lib/errors";
import { classifyDocumentStructure } from "@/server/documents/validation";
import { openMetadataReader } from "@/server/metadata/fields";
import { resetLoggerForTests } from "@/lib/logger";
import { purgeHeldImapAttachment, scanAndHoldImapAttachment, setImapHoldingPurgeImplementationForTests } from "@/server/mail-in/imap-attachment-holding";
import { until } from "../../scripts/test-wait.mjs";
import { cleanupIntegrationEnvironment, createIntegrationFixture, withRequiredScanMode as withRequiredScanModeKeepingConfig } from "./support/fixtures";
import { callRoute, callRouteForSession, loadRoute } from "./support/request-event";
import { syntheticJpeg, syntheticPdf as createSyntheticPdf } from "../support/synthetic-documents";
import { setPdfStructureSandboxLimitsForTests } from "@/server/documents/pdf-structure-sandbox";
import { largeFixtureDirectory, paddedPdfOfSize, removeFixtureDirectory, writeFixtureFile } from "../support/large-pdf";
import { PREVIEW_WIDTH_SLACK_PX, syntheticNumberedPageWidthMiss, syntheticPdfWithNumberedPages } from "../support/generated-pdf-documents";
import { NEEDS_POPPLER, jpegFrameSize, popplerIt } from "../support/poppler-sandbox";
import { textPagesPdf } from "../support/pdf-measure/fixtures";
import { sealedHash } from "./support/imap-attachment-seed";

const { GET: downloadDocument } = await loadRoute("documents/[documentId]/download");
const { DELETE: deleteDocument } = await loadRoute("documents/[documentId]");
const { POST: restoreDocumentRoute } = await loadRoute("documents/[documentId]/restore");
const { GET: listDocuments, POST: uploadDocument } = await loadRoute("households/[householdId]/items/[itemId]/documents");
const { GET: previewDocument } = await loadRoute("documents/[documentId]/preview");

vi.mock("@/server/documents/scanner", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/documents/scanner")>(),
  scanFileWithClamAv: vi.fn(),
  // #1419: the maintenance cycle pings the scanner; here it answers.
  pingClamAv: vi.fn(async () => true),
}));

vi.mock("@/server/documents/validation", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/documents/validation")>();
  return { ...original, classifyDocumentStructure: vi.fn(original.classifyDocumentStructure) };
});

// This file never cleans up its own fixtures per-test; without this backstop
// its ~30 fixtures (#593) leak users, households and everything cascaded
// from them for the rest of the run.
afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

afterEach(() => {
  vi.mocked(scanFileWithClamAv).mockReset();
  vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
  vi.mocked(classifyDocumentStructure).mockReset();
});

const syntheticPdf = createSyntheticPdf("synthetic authenticated document");

/**
 * The #383 finding 4 start state (#1802): a held mailbox attachment approved
 * while the scanner is down, so its document is staged `scanning` and the
 * attachment is `assigned`/`purgePending`. This is the state the code before
 * #1398 left; it is seeded directly because #1398 refuses approval during an
 * outage. Counts held-copy purges; call `finish()` to restore the purge
 * implementation.
 */
async function startStagedMailApproval(label: string, options: { purgeThrows?: boolean } = {}) {
  const fixture = await createIntegrationFixture(label);
  const receiptId = randomUUID();
  const heldBytes = createSyntheticPdf(`staged mail ${label}`);
  const held = await scanAndHoldImapAttachment({
    bytes: heldBytes,
    filename: "staged-mail.pdf",
    declaredMediaType: "application/pdf",
    recipientUserId: fixture.users.member.id,
    receiptId,
  });
  const receiptExpiresAt = new Date(Date.now() + 86_400_000);
  await getDb().insert(imapIngestionMessages).values({
    id: receiptId,
    mailbox: "private", mailboxUidValidity: label, mailboxUid: 7,
    recipientAliasSha256: label, userId: fixture.users.member.id, householdId: fixture.household.id,
    status: "pending_review", expiresAt: receiptExpiresAt, receiptStatus: "pending",
  });
  await getDb().insert(imapIngestionAttachments).values({
    id: held.id, messageId: receiptId, displayName: held.displayName, mediaType: held.mediaType,
    sizeBytes: held.sizeBytes, ...await sealedHash(receiptId, held.id, held.contentSha256), storageKey: held.storageKey,
    ciphertextSize: held.ciphertextSize, ...held.envelope, status: "stored",
  });
  const input = {
    operationId: randomUUID(),
    source: { kind: "mailbox_draft" as const, receiptId, draftVersion: 1 },
    householdId: fixture.household.id,
    sectionId: fixture.section.id,
    action: "create_separate" as const,
    item: { title: `Staged mail ${label}`, currency: "GBP", status: "active" },
    attachmentIds: [held.id],
  };
  const counter = { purgeCalls: 0 };
  setImapHoldingPurgeImplementationForTests(async (storageKey) => {
    counter.purgeCalls += 1;
    if (options.purgeThrows) throw new Error("synthetic held-copy purge outage");
    setImapHoldingPurgeImplementationForTests(undefined);
    await purgeHeldImapAttachment(storageKey);
  });
  vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "unavailable" });
  const uploaded = await withRequiredScanMode(() => uploadItemDocument({
    userId: fixture.users.member.id,
    householdId: fixture.household.id,
    itemId: input.operationId,
    staged: true,
    filename: held.displayName,
    body: new Blob([new Uint8Array(heldBytes)]).stream() as ReadableStream<Uint8Array>,
    declaredBytes: held.sizeBytes,
    maxBytes: held.sizeBytes,
    maxPages: PDF_STORED_MAX_PAGES,
    documentId: held.id,
    detectDuplicates: false,
  }));
  expect(uploaded.recoverable).toBe(true);
  const [seeded] = await getDb().select({ lifecycle: documents.lifecycle, scanStatus: documents.scanStatus, failureCode: documents.failureCode })
    .from(documents).where(eq(documents.id, held.id));
  expect(seeded).toEqual({ lifecycle: "scanning", scanStatus: "error", failureCode: "scanner_unavailable" });
  const [seededStage] = await getDb().select({ status: documentStagingObjects.status }).from(documentStagingObjects).where(eq(documentStagingObjects.documentId, held.id));
  expect(seededStage).toEqual({ status: "pending" });
  expect(await getDb().select({ id: documentJobs.id }).from(documentJobs).where(and(eq(documentJobs.documentId, held.id), eq(documentJobs.kind, "scan")))).toHaveLength(1);
  await getDb().update(imapIngestionAttachments).set({
    status: "assigned", assignedDocumentId: held.id, purgePending: true, purgeFailureCode: null,
    transferClaimToken: null, transferClaimedAt: null, transferLeaseExpiresAt: null,
  }).where(eq(imapIngestionAttachments.id, held.id));
  await getDb().update(imapIngestionMessages).set({
    status: "recoverable", failureCode: "scanner_unavailable",
    approvalOperationId: input.operationId, approvalResultId: randomUUID(),
    approvalRequestSha256: canonicalReviewedIntakeHash(input), approvalStartedAt: new Date(),
  }).where(eq(imapIngestionMessages.id, receiptId));
  const attachment = async () => (await getDb().select({
    status: imapIngestionAttachments.status, assignedDocumentId: imapIngestionAttachments.assignedDocumentId,
    purgePending: imapIngestionAttachments.purgePending, purgeFailureCode: imapIngestionAttachments.purgeFailureCode,
  }).from(imapIngestionAttachments).where(eq(imapIngestionAttachments.id, held.id)))[0]!;
  const receipt = async () => (await getDb().select({ status: imapIngestionMessages.status, failureCode: imapIngestionMessages.failureCode })
    .from(imapIngestionMessages).where(eq(imapIngestionMessages.id, receiptId)))[0]!;
  const documentRow = async (id: string) => (await getDb().select({ lifecycle: documents.lifecycle, scanStatus: documents.scanStatus, failureCode: documents.failureCode })
    .from(documents).where(eq(documents.id, id)))[0]!;
  const staged = await attachment();
  expect(staged.status).toBe("assigned");
  const documentId = staged.assignedDocumentId!;
  expect(documentId).toBeTruthy();
  const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
  const stateOf = (failureCode: string) => reviewInboxState("recoverable", failureCode, {
    hasApprovalOperation: true, hasApprovedItem: true, hasApprovalRequest: true, expiresAt: receiptExpiresAt,
  });
  return { fixture, receiptId, held, input, counter, documentId, attachment, receipt, documentRow, storage, stateOf, finish: () => setImapHoldingPurgeImplementationForTests(undefined) };
}

/** Pulls the staged document's scan job due so the next maintenance cycle runs its recovery scan. */
async function makeRecoveryScanDue(documentId: string) {
  await getDb().update(documentJobs).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
    .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
}

/** Captures rendered `orbit`-prefixed log lines without disturbing other console output shape. */
function captureLogLines() {
  const lines: string[] = [];
  const record = (line: unknown) => { lines.push(String(line)); };
  const logSpy = vi.spyOn(console, "log").mockImplementation(record);
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(record);
  return {
    lines,
    restore: () => {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    },
  };
}

function parseLogLine(line: string): { level: string; component: string; event: string; fields: Record<string, string> } {
  const [, level, , component, event, ...rest] = line.split(" ");
  const fields: Record<string, string> = {};
  for (const token of rest) {
    const separatorIndex = token.indexOf("=");
    if (separatorIndex === -1) continue;
    fields[token.slice(0, separatorIndex)] = token.slice(separatorIndex + 1);
  }
  return { level, component, event, fields };
}

async function uploadWithFilename(fixture: Awaited<ReturnType<typeof createIntegrationFixture>>, filename: string, documentId?: string, body = syntheticPdf) {
  const session = await fixture.session("member");
  const url = `http://127.0.0.1:3000/api/households/${fixture.household.id}/items/${fixture.item.id}/documents`;
  const response = await callRouteForSession(uploadDocument, session, {
    url,
    method: "POST",
    headers: {
      "content-length": String(body.length),
      "content-type": "application/pdf",
      "x-orbit-filename": encodeURIComponent(filename),
      ...(documentId ? { "x-orbit-document-id": documentId } : {}),
    },
    body,
    params: itemDocumentsContext(fixture.household.id, fixture.item.id),
  });
  return { session, response };
}

/** Runs `work` with scanning required, restoring the scanner mock and config afterward. */
const withRequiredScanMode = <T>(work: () => Promise<T>) => withRequiredScanModeKeepingConfig(work, () => {
  vi.mocked(scanFileWithClamAv).mockReset();
  vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
});

function itemDocumentsContext(householdId: string, itemId: string) {
  return { householdId, itemId };
}

function documentContext(documentId: string) {
  return { documentId };
}

async function uploadSyntheticDocument(
  fixture: Awaited<ReturnType<typeof createIntegrationFixture>>,
  bytes: Buffer = syntheticPdf,
) {
  const session = await fixture.session("member");
  const url = `http://127.0.0.1:3000/api/households/${fixture.household.id}/items/${fixture.item.id}/documents`;
  const response = await callRouteForSession(uploadDocument, session, {
    url,
    method: "POST",
    headers: {
      "content-length": String(bytes.length),
      "content-type": "application/pdf",
      "x-orbit-filename": encodeURIComponent("synthetic-policy.pdf"),
    },
    body: new Uint8Array(bytes),
    params: itemDocumentsContext(fixture.household.id, fixture.item.id),
  });
  expect(response.status).toBe(201);
  const payload = await response.json() as { document: { id: string; lifecycle: string; displayName: string } };
  expect(payload.document).toMatchObject({ lifecycle: "available", displayName: "synthetic-policy.pdf" });
  return { session, documentId: payload.document.id };
}

describe("authenticated encrypted document lifecycle", () => {
  it("uploads, downloads, soft-deletes, restores, and irreversibly purges ciphertext", async () => {
    const fixture = await createIntegrationFixture("document-lifecycle");
    const { session, documentId } = await uploadSyntheticDocument(fixture);
    const downloadUrl = `http://127.0.0.1:3000/api/documents/${documentId}/download`;

    const downloaded = await callRouteForSession(downloadDocument, session, { url: downloadUrl, params: documentContext(documentId) });
    expect(downloaded.status).toBe(200);
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(syntheticPdf);
    expect(downloaded.headers.get("cache-control")).toBe("private, no-store");
    expect(downloaded.headers.get("content-disposition")).toContain("attachment;");
    expect(downloaded.headers.get("content-disposition")).toContain("synthetic-policy.pdf");
    expect(downloaded.headers.get("content-type")).toBe("application/octet-stream");
    expect(downloaded.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(downloaded.headers.get("x-content-type-options")).toBe("nosniff");

    const deletion = await callRouteForSession(deleteDocument, session, {
      url: downloadUrl,
      method: "DELETE",
      params: documentContext(documentId),
    });
    expect(deletion.status).toBe(200);
    expect((await deletion.json()).document).toMatchObject({ lifecycle: "pending_deletion" });

    const [pending] = await getDb().select({ version: documents.version, lifecycle: documents.lifecycle })
      .from(documents).where(eq(documents.id, documentId));
    expect(pending).toMatchObject({ lifecycle: "pending_deletion" });

    const restored = await callRouteForSession(restoreDocumentRoute, session, {
      url: downloadUrl + "/restore",
      method: "POST",
      params: documentContext(documentId),
    });
    expect(restored.status).toBe(200);
    expect((await restored.json()).document).toMatchObject({ lifecycle: "available" });

    const restoredDownload = await callRouteForSession(downloadDocument, session, { url: downloadUrl, params: documentContext(documentId) });
    expect(Buffer.from(await restoredDownload.arrayBuffer())).toEqual(syntheticPdf);

    const secondDeletion = await callRouteForSession(deleteDocument, session, {
      url: downloadUrl,
      method: "DELETE",
      params: documentContext(documentId),
    });
    expect(secondDeletion.status).toBe(200);
    await getDb().update(documents).set({ deleteAfter: new Date(Date.now() - 1_000) }).where(eq(documents.id, documentId));

    const [cryptoBeforePurge] = await getDb().select({ storageKey: documentCrypto.storageKey })
      .from(documentCrypto).where(eq(documentCrypto.documentId, documentId));
    expect(cryptoBeforePurge?.storageKey).toMatch(/^[a-f0-9]{64}$/u);
    const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
    expect(await storage.ciphertextExists(cryptoBeforePurge!.storageKey)).toBe(true);

    await runDocumentMaintenanceCycle();

    const [terminal] = await getDb().select({ version: documents.version, lifecycle: documents.lifecycle })
      .from(documents).where(eq(documents.id, documentId));
    expect(terminal?.lifecycle).toBe("deleted");
    expect(await getDb().select().from(documentCrypto).where(eq(documentCrypto.documentId, documentId))).toHaveLength(0);
    expect(await storage.ciphertextExists(cryptoBeforePurge!.storageKey)).toBe(false);

    const [job] = await getDb().select({ status: documentJobs.status, generation: documentJobs.generation })
      .from(documentJobs)
      .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "purge")))
      .orderBy(desc(documentJobs.generation))
      .limit(1);
    expect(job?.status).toBe("completed");
    expect(job?.generation).toBe(terminal!.version! - 1);
    const purgeAudits = await getDb().select({ id: auditLog.id }).from(auditLog)
      .where(and(eq(auditLog.entityId, documentId), eq(auditLog.action, "document_purged")));
    expect(purgeAudits).toHaveLength(1);

    const unavailable = await callRouteForSession(downloadDocument, session, { url: downloadUrl, params: documentContext(documentId) });
    expect(unavailable.status).toBe(404);
  });

  it("still lists a deleted document as pending deletion, so Restore stays reachable (G-B4-2, #1671)", async () => {
    const fixture = await createIntegrationFixture("document-list-pending-deletion");
    const { session, documentId } = await uploadSyntheticDocument(fixture);
    const listUrl = `http://127.0.0.1:3000/api/households/${fixture.household.id}/items/${fixture.item.id}/documents`;
    const downloadUrl = `http://127.0.0.1:3000/api/documents/${documentId}/download`;
    const list = async () => {
      const response = await callRouteForSession(listDocuments, session, {
        url: listUrl,
        params: itemDocumentsContext(fixture.household.id, fixture.item.id),
      });
      expect(response.status).toBe(200);
      const documents = (await response.json()).documents as { id: string; lifecycle: string }[];
      return documents.filter((one) => one.id === documentId);
    };

    expect(await list()).toEqual([expect.objectContaining({ id: documentId, lifecycle: "available" })]);

    const deletion = await callRouteForSession(deleteDocument, session, {
      url: downloadUrl,
      method: "DELETE",
      params: documentContext(documentId),
    });
    expect(deletion.status).toBe(200);

    // Deleted but within retention: the list still carries it, marked, so the screen can offer Restore.
    expect(await list()).toEqual([expect.objectContaining({ id: documentId, lifecycle: "pending_deletion" })]);

    const restored = await callRouteForSession(restoreDocumentRoute, session, {
      url: downloadUrl + "/restore",
      method: "POST",
      params: documentContext(documentId),
    });
    expect(restored.status).toBe(200);
    expect(await list()).toEqual([expect.objectContaining({ id: documentId, lifecycle: "available" })]);
  });

  it("denies cross-household list, download, delete, and restore without side effects", async () => {
    const fixture = await createIntegrationFixture("document-cross-household");
    const { documentId } = await uploadSyntheticDocument(fixture);
    const outsider = await fixture.session("secondOwner");
    const listUrl = `http://127.0.0.1:3000/api/households/${fixture.household.id}/items/${fixture.item.id}/documents`;
    const downloadUrl = `http://127.0.0.1:3000/api/documents/${documentId}/download`;
    const beforeAudits = await fixture.auditCount(documentId);

    const list = await callRouteForSession(listDocuments, outsider, {
      url: listUrl,
      params: itemDocumentsContext(fixture.household.id, fixture.item.id),
    });
    expect(list.status).toBe(404);
    expect((await list.json()).error).toEqual({ code: "item_not_found", message: "That item is not available" });

    for (const response of [
      await callRouteForSession(downloadDocument, outsider, { url: downloadUrl, params: documentContext(documentId) }),
      await callRouteForSession(deleteDocument, outsider, { url: downloadUrl, method: "DELETE", params: documentContext(documentId) }),
      await callRouteForSession(restoreDocumentRoute, outsider, { url: downloadUrl + "/restore", method: "POST", params: documentContext(documentId) }),
    ]) {
      expect(response.status).toBe(404);
    }

    const [unchanged] = await getDb().select({ lifecycle: documents.lifecycle }).from(documents).where(eq(documents.id, documentId));
    expect(unchanged?.lifecycle).toBe("available");
    expect(await fixture.auditCount(documentId)).toBe(beforeAudits);
  });

  it("bounds a malformed document id to 404 instead of a driver-error 500 (#383)", async () => {
    const fixture = await createIntegrationFixture("document-malformed-id");
    const session = await fixture.session("member");
    const malformedId = "not-a-uuid";
    const downloadUrl = `http://127.0.0.1:3000/api/documents/${malformedId}/download`;

    for (const response of [
      await callRouteForSession(downloadDocument, session, { url: downloadUrl, params: documentContext(malformedId) }),
      await callRouteForSession(deleteDocument, session, { url: downloadUrl, method: "DELETE", params: documentContext(malformedId) }),
      await callRouteForSession(restoreDocumentRoute, session, { url: `${downloadUrl}/restore`, method: "POST", params: documentContext(malformedId) }),
    ]) {
      expect(response.status).toBe(404);
      expect((await response.json()).error).toMatchObject({ code: "document_not_found" });
    }
  });

  it("finalizes a purge when ciphertext was already removed by an interrupted attempt", async () => {
    const fixture = await createIntegrationFixture("document-interrupted-purge");
    const { session, documentId } = await uploadSyntheticDocument(fixture);
    const downloadUrl = `http://127.0.0.1:3000/api/documents/${documentId}/download`;
    await callRouteForSession(deleteDocument, session, { url: downloadUrl, method: "DELETE", params: documentContext(documentId) });
    await getDb().update(documents).set({ deleteAfter: new Date(Date.now() - 1_000) }).where(eq(documents.id, documentId));
    const [crypto] = await getDb().select({ storageKey: documentCrypto.storageKey }).from(documentCrypto).where(eq(documentCrypto.documentId, documentId));
    const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
    await storage.deleteCiphertext(crypto!.storageKey);

    await runDocumentMaintenanceCycle();

    const [document] = await getDb().select({ lifecycle: documents.lifecycle }).from(documents).where(eq(documents.id, documentId));
    expect(document?.lifecycle).toBe("deleted");
    expect(await getDb().select().from(documentCrypto).where(eq(documentCrypto.documentId, documentId))).toHaveLength(0);
  });

  it("fails closed and retries when purge metadata is missing", async () => {
    const fixture = await createIntegrationFixture("document-metadata-failure");
    const { session, documentId } = await uploadSyntheticDocument(fixture);
    const downloadUrl = `http://127.0.0.1:3000/api/documents/${documentId}/download`;
    await callRouteForSession(deleteDocument, session, { url: downloadUrl, method: "DELETE", params: documentContext(documentId) });
    await getDb().update(documents).set({ deleteAfter: new Date(Date.now() - 1_000) }).where(eq(documents.id, documentId));
    await getDb().delete(documentCrypto).where(eq(documentCrypto.documentId, documentId));

    await runDocumentMaintenanceCycle();

    const [document] = await getDb().select({ lifecycle: documents.lifecycle }).from(documents).where(eq(documents.id, documentId));
    const [job] = await getDb().select({ status: documentJobs.status, lastError: documentJobs.lastError })
      .from(documentJobs).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "purge"))).orderBy(desc(documentJobs.generation)).limit(1);
    expect(document?.lifecycle).toBe("pending_deletion");
    expect(job).toMatchObject({ status: "retry", lastError: "purge_failed" });
  });

  it("rejects structurally invalid supported uploads after the scan and before durable metadata (ADR-0033)", async () => {
    const fixture = await createIntegrationFixture("document-invalid-structure");
    const session = await fixture.session("member");
    const beforeDocuments = await getDb().select({ id: documents.id })
      .from(documents).where(eq(documents.householdId, fixture.household.id));
    const beforeAudits = await getDb().select({ id: auditLog.id })
      .from(auditLog).where(eq(auditLog.householdId, fixture.household.id));
    const malformed = [
      { name: "truncated.pdf", type: "application/pdf", bytes: Buffer.from("%PDF-1.7\ntruncated") },
      { name: "truncated.jpg", type: "image/jpeg", bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]) },
      { name: "truncated.png", type: "image/png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
    ];

    for (const fixtureDocument of malformed) {
      const response = await callRouteForSession(uploadDocument, session, {
        url: `http://127.0.0.1:3000/api/households/${fixture.household.id}/items/${fixture.item.id}/documents`,
        method: "POST",
        headers: {
          "content-length": String(fixtureDocument.bytes.length),
          "content-type": fixtureDocument.type,
          "x-orbit-filename": encodeURIComponent(fixtureDocument.name),
        },
        body: fixtureDocument.bytes,
        params: itemDocumentsContext(fixture.household.id, fixture.item.id),
      });
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({
        error: {
          code: "document_structure_invalid",
          message: "Orbit could not open this document. Choose another PDF, JPEG, or PNG.",
        },
      });
    }

    expect(await getDb().select({ id: documents.id })
      .from(documents).where(eq(documents.householdId, fixture.household.id))).toEqual(beforeDocuments);
    expect(await getDb().select({ id: auditLog.id })
      .from(auditLog).where(eq(auditLog.householdId, fixture.household.id))).toEqual(beforeAudits);
  });

  it("keeps a failed ciphertext purge recoverable through bounded administrator retry", async () => {
    const fixture = await createIntegrationFixture("document-storage-delete-failure");
    const { session, documentId } = await uploadSyntheticDocument(fixture);
    const downloadUrl = `http://127.0.0.1:3000/api/documents/${documentId}/download`;
    await callRouteForSession(deleteDocument, session, { url: downloadUrl, method: "DELETE", params: documentContext(documentId) });
    await getDb().update(documents).set({ deleteAfter: new Date(Date.now() - 1_000) })
      .where(eq(documents.id, documentId));

    const [crypto] = await getDb().select({ storageKey: documentCrypto.storageKey })
      .from(documentCrypto).where(eq(documentCrypto.documentId, documentId));
    const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
    const deleteFailure = vi.spyOn(LocalDocumentStorage.prototype, "deleteCiphertext")
      .mockRejectedValue(new Error("injected ciphertext delete outage"));
    const capture = captureLogLines();
    try {
      await runDocumentMaintenanceCycle();

      expect(await storage.ciphertextExists(crypto!.storageKey)).toBe(true);
      expect(await getDb().select({ documentId: documentCrypto.documentId }).from(documentCrypto)
        .where(eq(documentCrypto.documentId, documentId))).toEqual([{ documentId }]);
      expect(await getDb().select({ lifecycle: documents.lifecycle }).from(documents)
        .where(eq(documents.id, documentId))).toEqual([{ lifecycle: "pending_deletion" }]);
      // Only the purge job: every upload also enqueues a preview job (#1433).
      expect(await getDb().select({ status: documentJobs.status, attempts: documentJobs.attempts, lastError: documentJobs.lastError })
        .from(documentJobs).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "purge"))))
        .toEqual([expect.objectContaining({ status: "retry", attempts: 1, lastError: "purge_failed" })]);
      expect(await getDb().select({ id: auditLog.id }).from(auditLog).where(and(
        eq(auditLog.entityId, documentId),
        eq(auditLog.action, "document_purged"),
      ))).toHaveLength(0);
      expect(capture.lines.join("\n")).not.toContain("injected ciphertext delete outage");

      for (let attempt = 1; attempt < 5; attempt += 1) await runDocumentMaintenanceCycle();
    } finally {
      deleteFailure.mockRestore();
      capture.restore();
    }

    const [failedJob] = await getDb().select({
      id: documentJobs.id,
      status: documentJobs.status,
      attempts: documentJobs.attempts,
      lastError: documentJobs.lastError,
    }).from(documentJobs).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "purge")));
    expect(failedJob).toMatchObject({ status: "failed", attempts: 5, lastError: "purge_failed" });
    const jobRecords = capture.lines.map(parseLogLine).filter((entry) => entry.event === "document.job");
    expect(jobRecords.some((entry) => entry.fields.state === "retrying" && entry.fields.reason === "purge_failed")).toBe(true);
    expect(jobRecords.some((entry) => entry.fields.state === "exhausted" && entry.fields.reason === "purge_failed")).toBe(true);
    expect(await storage.ciphertextExists(crypto!.storageKey)).toBe(true);

    await updateDocumentJob(fixture.users.admin.id, failedJob!.id, "retry", "failed");
    const completionCapture = captureLogLines();
    try {
      await runDocumentMaintenanceCycle();
    } finally {
      completionCapture.restore();
    }
    const completed = completionCapture.lines.map(parseLogLine).find((entry) =>
      entry.event === "document.job" && entry.fields.state === "ready",
    );
    expect(completed?.fields.state).toBe("ready");

    expect(await storage.ciphertextExists(crypto!.storageKey)).toBe(false);
    expect(await getDb().select({ lifecycle: documents.lifecycle }).from(documents)
      .where(eq(documents.id, documentId))).toEqual([{ lifecycle: "deleted" }]);
    expect(await getDb().select({ id: documentCrypto.documentId }).from(documentCrypto)
      .where(eq(documentCrypto.documentId, documentId))).toHaveLength(0);
    expect(await getDb().select({ status: documentJobs.status, attempts: documentJobs.attempts })
      .from(documentJobs).where(eq(documentJobs.id, failedJob!.id)))
      .toEqual([{ status: "completed", attempts: 1 }]);
    expect(await getDb().select({ id: auditLog.id }).from(auditLog).where(and(
      eq(auditLog.entityId, documentId),
      eq(auditLog.action, "document_purged"),
    ))).toHaveLength(1);
  });

  it("serializes concurrent uploads at the instance quota boundary", async () => {
    const fixture = await createIntegrationFixture("document-instance-quota-race");
    const filler = await createIntegrationFixture("document-instance-quota-filler");
    const quotaBytes = 25 * 1_048_576;
    const previousHouseholdQuota = process.env.DOCUMENT_HOUSEHOLD_QUOTA_BYTES;
    const previousInstanceQuota = process.env.DOCUMENT_INSTANCE_QUOTA_BYTES;
    process.env.DOCUMENT_HOUSEHOLD_QUOTA_BYTES = String(quotaBytes);
    process.env.DOCUMENT_INSTANCE_QUOTA_BYTES = String(quotaBytes);
    resetDocumentConfigForTests();
    try {
      const [usage] = await getDb().select({
        total: sql<number>`coalesce(sum(${documents.sizeBytes}), 0)`,
      }).from(documents).where(notInArray(documents.lifecycle, ["deleted", "rejected"]));
      const fillerBytes = quotaBytes - Number(usage.total) - syntheticPdf.length;
      expect(fillerBytes).toBeGreaterThan(0);
      await getDb().insert(documents).values({
        id: randomUUID(),
        householdId: filler.household.id,
        itemId: filler.item.id,
        uploadedByUserId: filler.users.member.id,
        displayName: "quota-boundary-reservation.pdf",
        mediaType: "application/pdf",
        sizeBytes: fillerBytes,
        contentSha256: createHash("sha256").update("quota-boundary-reservation").digest("hex"),
        lifecycle: "quarantined",
        scanStatus: "skipped",
      });

      const member = await fixture.session("member");
      const secondOwner = await fixture.session("secondOwner");
      const uploadAtBoundary = (
        currentSession: Awaited<ReturnType<typeof fixture.session>>,
        householdId: string,
        itemId: string,
        filename: string,
      ) => callRouteForSession(uploadDocument, currentSession, {
        url: `http://127.0.0.1:3000/api/households/${householdId}/items/${itemId}/documents`,
        method: "POST",
        headers: {
          "content-length": String(syntheticPdf.length),
          "content-type": "application/pdf",
          "x-orbit-filename": encodeURIComponent(filename),
        },
        body: syntheticPdf,
        params: itemDocumentsContext(householdId, itemId),
      });

      const responses = await Promise.all([
        uploadAtBoundary(member, fixture.household.id, fixture.item.id, "quota-primary.pdf"),
        uploadAtBoundary(secondOwner, fixture.secondHousehold.id, fixture.secondItem.id, "quota-secondary.pdf"),
      ]);
      expect(responses.map((response) => response.status).sort()).toEqual([201, 413]);
      const denied = responses.find((response) => response.status === 413)!;
      expect((await denied.json()).error).toEqual({
        code: "document_instance_quota",
        message: "Orbit document storage has reached its configured limit",
      });
      const [finalUsage] = await getDb().select({
        total: sql<number>`coalesce(sum(${documents.sizeBytes}), 0)`,
      }).from(documents).where(notInArray(documents.lifecycle, ["deleted", "rejected"]));
      expect(Number(finalUsage.total)).toBe(quotaBytes);
    } finally {
      if (previousHouseholdQuota === undefined) delete process.env.DOCUMENT_HOUSEHOLD_QUOTA_BYTES;
      else process.env.DOCUMENT_HOUSEHOLD_QUOTA_BYTES = previousHouseholdQuota;
      if (previousInstanceQuota === undefined) delete process.env.DOCUMENT_INSTANCE_QUOTA_BYTES;
      else process.env.DOCUMENT_INSTANCE_QUOTA_BYTES = previousInstanceQuota;
      resetDocumentConfigForTests();
    }
  });

  it("uses a synthetic content hash without exposing fixture bytes in metadata", async () => {
    const fixture = await createIntegrationFixture("document-metadata");
    const { documentId } = await uploadSyntheticDocument(fixture);
    const [record] = await getDb().select({ contentSha256: documents.contentSha256, sealed: documents.contentSha256Sealed, householdId: documents.householdId })
      .from(documents).where(eq(documents.id, documentId));
    /* #1771: the hash is stored sealed under the household key, never in plain. */
    expect(record?.contentSha256).toBeNull();
    const opened = (await openMetadataReader(record!.householdId)).text("documents.content_sha256", documentId, { encrypted: record!.sealed });
    expect(opened.value).toBe(createHash("sha256").update(syntheticPdf).digest("hex"));
    expect(record?.sealed).not.toContain(syntheticPdf.toString("utf8"));
  });

  it("emits bounded scan and lifecycle diagnostics for a clean required-mode upload without filenames, host or port", async () => {
    const fixture = await createIntegrationFixture("document-scan-clean-diagnostics");
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
    const capture = captureLogLines();
    try {
      await withRequiredScanMode(async () => {
        const hostileFilename = "<script>alert(1)</script> confidential-report.pdf";
        const { response } = await uploadWithFilename(fixture, hostileFilename);
        expect(response.status).toBe(201);
        await response.json();

        const records = capture.lines.map(parseLogLine);
        const scanAttempt = records.find((entry) => entry.event === "document.scan" && entry.fields.state === "starting");
        const scanClean = records.find((entry) => entry.event === "document.scan" && entry.fields.state === "ready");
        expect(scanAttempt).toBeDefined();
        expect(scanClean?.fields.duration_ms).toMatch(/^\d+$/u);
        expect(scanClean?.fields).not.toHaveProperty("host");
        expect(scanClean?.fields).not.toHaveProperty("port");

        const lifecycleStates = records
          .filter((entry) => entry.event === "document.lifecycle")
          .map((entry) => entry.fields.state);
        expect(lifecycleStates).toEqual(["starting", "starting", "starting", "ready"]);

        const combined = capture.lines.join("\n");
        expect(combined).not.toContain("script");
        expect(combined).not.toContain("confidential-report");
        expect(combined).not.toContain(fixture.household.name);
      });
    } finally {
      capture.restore();
    }
  });

  it("stages retryable scanner outages without exposing bytes, paths or provider text", async () => {
    const fixture = await createIntegrationFixture("document-scan-error-diagnostics");
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "unavailable" });
    const capture = captureLogLines();
    try {
      await withRequiredScanMode(async () => {
        const { session, response } = await uploadWithFilename(fixture, "policy.pdf");
        expect(response.status).toBe(202);
        expect(response.headers.get("cache-control")).toBe("no-store");
        const payload = await response.json() as { document: { id: string; lifecycle: string; scanStatus: string; recoverable: boolean; recoveryStatus: string; ready: boolean } };
        const documentId = payload.document.id;
        expect(payload.document).toMatchObject({ lifecycle: "scanning", scanStatus: "error", recoverable: true, recoveryStatus: "retrying", ready: false });

        const records = capture.lines.map(parseLogLine);
        const scanError = records.find((entry) => entry.event === "document.scan" && entry.fields.state === "degraded");
        expect(scanError?.fields.reason).toBe("scanner_unavailable");
        expect(scanError?.fields.duration_ms).toMatch(/^\d+$/u);
        expect(scanError?.fields).not.toHaveProperty("host");
        expect(scanError?.fields).not.toHaveProperty("port");

        const recoverable = records.find((entry) => entry.event === "document.scan" && entry.fields.state === "retrying");
        expect(recoverable?.fields.reason).toBe("scanner_unavailable");

        const [stored] = await getDb().select({ lifecycle: documents.lifecycle, scanStatus: documents.scanStatus, failureCode: documents.failureCode })
          .from(documents).where(eq(documents.id, documentId));
        expect(stored).toMatchObject({ lifecycle: "scanning", scanStatus: "error", failureCode: "scanner_unavailable" });
        const [stage] = await getDb().select({ storageKey: documentStagingObjects.storageKey, status: documentStagingObjects.status })
          .from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId));
        expect(stage).toMatchObject({ status: "pending" });
        expect(stage?.storageKey).toMatch(/^[a-f0-9]{64}$/u);
        expect(await getDb().select({ id: documentCrypto.documentId }).from(documentCrypto).where(eq(documentCrypto.documentId, documentId))).toHaveLength(0);
        const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
        expect(await storage.stagingExists(stage!.storageKey)).toBe(true);
        expect(await storage.listQuarantineFiles()).toHaveLength(0);
        const documentUrl = `http://127.0.0.1:3000/api/documents/${documentId}`;
        expect((await callRouteForSession(downloadDocument, session, { url: `${documentUrl}/download`, params: documentContext(documentId) })).status).toBe(404);
      });
    } finally {
      capture.restore();
    }
  });

  it("rejects the scanner-reported error without creating a recovery stage", async () => {
    const fixture = await createIntegrationFixture("document-scan-terminal-error");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "scanner" });
    await withRequiredScanMode(async () => {
      const { response } = await uploadWithFilename(fixture, "policy.pdf", documentId);
      expect(response.status).toBe(503);
      expect((await response.json() as { error: { code: string } }).error.code).toBe("document_scanner_failed");
      const [stored] = await getDb().select({ lifecycle: documents.lifecycle, failureCode: documents.failureCode })
        .from(documents).where(eq(documents.id, documentId));
      expect(stored).toMatchObject({ lifecycle: "rejected", failureCode: "scanner_failed" });
      expect(await getDb().select({ documentId: documentStagingObjects.documentId }).from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId))).toHaveLength(0);
    });
  });

  it("never makes a document available on a scan outcome it does not recognise", async () => {
    const fixture = await createIntegrationFixture("document-scan-unknown-outcome");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "quarantined" } as never);
    await withRequiredScanMode(async () => {
      const { response } = await uploadWithFilename(fixture, "policy.pdf", documentId);
      expect(response.status).toBe(503);
      expect((await response.json() as { error: { code: string } }).error.code).toBe("document_scanner_failed");
      const [stored] = await getDb().select({ lifecycle: documents.lifecycle, scanStatus: documents.scanStatus, failureCode: documents.failureCode })
        .from(documents).where(eq(documents.id, documentId));
      expect(stored).toEqual({ lifecycle: "rejected", scanStatus: "error", failureCode: "scanner_failed" });
      expect(await getDb().select({ id: documentCrypto.documentId }).from(documentCrypto).where(eq(documentCrypto.documentId, documentId))).toHaveLength(0);
      expect(await getDb().select({ documentId: documentStagingObjects.documentId }).from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId))).toHaveLength(0);
    });
  });

  it("keeps a staged upload unavailable while its recovery scan keeps meeting a protocol error or an unknown outcome", async () => {
    const fixture = await createIntegrationFixture("document-scan-recovery-never-clean");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "protocol" });
    await withRequiredScanMode(async () => {
      expect((await uploadWithFilename(fixture, "policy.pdf", documentId)).response.status).toBe(202);
      const makeDue = () => getDb().update(documentJobs).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      const state = async () => {
        const [document] = await getDb().select({ lifecycle: documents.lifecycle, scanStatus: documents.scanStatus, failureCode: documents.failureCode })
          .from(documents).where(eq(documents.id, documentId));
        const [job] = await getDb().select({ status: documentJobs.status, lastError: documentJobs.lastError })
          .from(documentJobs).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
        const crypto = await getDb().select({ id: documentCrypto.documentId }).from(documentCrypto).where(eq(documentCrypto.documentId, documentId));
        return { document, job, crypto: crypto.length };
      };

      // A protocol error on the recovery scan is retried, never cleared.
      await makeDue();
      await runDocumentMaintenanceCycle();
      expect(await state()).toEqual({
        document: { lifecycle: "scanning", scanStatus: "error", failureCode: "scanner_protocol" },
        job: { status: "retry", lastError: "scanner_protocol" },
        crypto: 0,
      });

      // An outcome nobody recognises ends the recovery as a scanner failure.
      vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "quarantined" } as never);
      await makeDue();
      await runDocumentMaintenanceCycle();
      expect(await state()).toMatchObject({
        document: { lifecycle: "rejected", scanStatus: "error", failureCode: "scanner_failed" },
        crypto: 0,
      });
      expect(await getDb().select({ documentId: documentStagingObjects.documentId }).from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId))).toHaveLength(0);
    });
  });

  it("replays a recovery response for the same identity and rejects content reuse", async () => {
    const fixture = await createIntegrationFixture("document-idempotency");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockClear();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "timeout" });
    await withRequiredScanMode(async () => {
      const first = await uploadWithFilename(fixture, "policy.pdf", documentId);
      expect(first.response.status).toBe(202);
      const second = await uploadWithFilename(fixture, "renamed-policy.pdf", documentId);
      expect(second.response.status).toBe(202);
      expect((await second.response.json() as { document: { id: string; recoverable: boolean } }).document)
        .toMatchObject({ id: documentId, recoverable: true });
      expect(scanFileWithClamAv).toHaveBeenCalledTimes(1);

      const mismatch = await uploadWithFilename(fixture, "policy.pdf", documentId, Buffer.concat([syntheticPdf, Buffer.from("changed content")]));
      expect(mismatch.response.status).toBe(409);
      expect((await mismatch.response.json() as { error: { code: string } }).error.code).toBe("document_conflict");
    });
  });

  it("recovers an outage-staged upload after the bounded retry delay without re-upload", async () => {
    const fixture = await createIntegrationFixture("document-scan-recovery");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "protocol" });
    await withRequiredScanMode(async () => {
      const first = await uploadWithFilename(fixture, "policy.pdf", documentId);
      expect(first.response.status).toBe(202);
      await getDb().update(documentJobs).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
      await runDocumentMaintenanceCycle();
      const [document] = await getDb().select({ lifecycle: documents.lifecycle, scanStatus: documents.scanStatus })
        .from(documents).where(eq(documents.id, documentId));
      expect(document).toEqual({ lifecycle: "available", scanStatus: "clean" });
      expect(await getDb().select({ documentId: documentStagingObjects.documentId }).from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId))).toHaveLength(0);
      const [job] = await getDb().select({ status: documentJobs.status, attempts: documentJobs.attempts })
        .from(documentJobs).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      expect(job).toEqual({ status: "completed", attempts: 1 });
      const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
      expect(await storage.listQuarantineFiles()).toHaveLength(0);
    });
  });

  it("opens an outage-staged upload only after its recovery scan, and rejects one the renderer cannot open (ADR-0033)", async () => {
    const fixture = await createIntegrationFixture("document-scan-recovery-structure");
    const documentId = randomUUID();
    const unopenable = Buffer.from("%PDF-1.7\ntruncated");
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "unavailable" });
    await withRequiredScanMode(async () => {
      // Nothing opens the file while the scanner is away, so it is held for
      // recovery like any other upload rather than refused unscanned.
      const first = await uploadWithFilename(fixture, "policy.pdf", documentId, unopenable);
      expect(first.response.status).toBe(202);
      await getDb().update(documentJobs).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
      await runDocumentMaintenanceCycle();
      const [document] = await getDb().select({ lifecycle: documents.lifecycle, scanStatus: documents.scanStatus, failureCode: documents.failureCode })
        .from(documents).where(eq(documents.id, documentId));
      expect(document).toEqual({ lifecycle: "rejected", scanStatus: "clean", failureCode: "unsupported_structure" });
      expect(await getDb().select({ id: documentCrypto.documentId }).from(documentCrypto).where(eq(documentCrypto.documentId, documentId))).toHaveLength(0);
      const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
      expect(await storage.listQuarantineFiles()).toHaveLength(0);
    });
  });

  popplerIt(`#1803 L5: a fresh 101-page upload staged during a scanner outage is rejected at recovery under the 100-page cap ${NEEDS_POPPLER}`, async () => {
    const fixture = await createIntegrationFixture("document-scan-recovery-101-pages");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "unavailable" });
    await withRequiredScanMode(async () => {
      const first = await uploadWithFilename(fixture, "long.pdf", documentId, Buffer.from(textPagesPdf(101)));
      expect(first.response.status).toBe(202);
      await getDb().update(documentJobs).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
      await runDocumentMaintenanceCycle();
      const [document] = await getDb().select({ lifecycle: documents.lifecycle, scanStatus: documents.scanStatus, failureCode: documents.failureCode })
        .from(documents).where(eq(documents.id, documentId));
      expect(document).toEqual({ lifecycle: "rejected", scanStatus: "clean", failureCode: "unsupported_structure" });
      expect(await getDb().select({ id: documentCrypto.documentId }).from(documentCrypto).where(eq(documentCrypto.documentId, documentId))).toHaveLength(0);
    });
  }, 120_000);

  it("keeps an outage-staged image for another recovery scan when the structure check could not run, then opens it (D-S1)", async () => {
    const fixture = await createIntegrationFixture("document-scan-recovery-no-verdict");
    const documentId = randomUUID();
    const jpeg = syntheticJpeg();
    const session = await fixture.session("member");
    const makeDue = () => getDb().update(documentJobs).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
      .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
    const directory = largeFixtureDirectory();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "unavailable" });
    try {
      await withRequiredScanMode(async () => {
        const first = await callRouteForSession(uploadDocument, session, {
          url: `http://127.0.0.1:3000/api/households/${fixture.household.id}/items/${fixture.item.id}/documents`,
          method: "POST",
          headers: {
            "content-length": String(jpeg.length),
            "content-type": "image/jpeg",
            "x-orbit-filename": encodeURIComponent("photo.jpg"),
            "x-orbit-document-id": documentId,
          },
          body: new Uint8Array(jpeg),
          params: itemDocumentsContext(fixture.household.id, fixture.item.id),
        });
        expect(first.status).toBe(202);

        // The image decoder cannot start: a stop, which is no verdict on the file.
        const throwingCanvas = pathToFileURL(writeFixtureFile(directory, "throwing-canvas.mjs", Buffer.from('throw new Error("no addon");\n'))).href;
        setPdfStructureSandboxLimitsForTests({ canvasUrl: throwingCanvas });
        vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
        await makeDue();
        await runDocumentMaintenanceCycle();

        const [held] = await getDb().select({ lifecycle: documents.lifecycle, failureCode: documents.failureCode }).from(documents).where(eq(documents.id, documentId));
        expect(held, "the member's only copy is not rejected").toMatchObject({ lifecycle: "scanning" });
        expect(await getDb().select({ status: documentStagingObjects.status }).from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId)))
          .toEqual([{ status: "pending" }]);
        const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
        const [stage] = await getDb().select({ storageKey: documentStagingObjects.storageKey }).from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId));
        expect(await storage.stagingExists(stage!.storageKey), "the staged ciphertext still exists").toBe(true);
        expect(await getDb().select({ status: documentJobs.status, lastError: documentJobs.lastError })
          .from(documentJobs).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan"))))
          .toEqual([{ status: "retry", lastError: "structure_check_unavailable" }]);
        expect(await getDb().select({ id: documentCrypto.documentId }).from(documentCrypto).where(eq(documentCrypto.documentId, documentId))).toHaveLength(0);
        expect(await storage.listQuarantineFiles(), "no quarantine file left").toHaveLength(0);

        // The decoder is back: the next scan opens the same staged copy.
        setPdfStructureSandboxLimitsForTests(undefined);
        await makeDue();
        await runDocumentMaintenanceCycle();
        const [opened] = await getDb().select({ lifecycle: documents.lifecycle }).from(documents).where(eq(documents.id, documentId));
        expect(opened).toEqual({ lifecycle: "available" });
        expect(await getDb().select({ id: documentCrypto.documentId }).from(documentCrypto).where(eq(documentCrypto.documentId, documentId))).toHaveLength(1);
      });
    } finally {
      setPdfStructureSandboxLimitsForTests(undefined);
      removeFixtureDirectory(directory);
    }
  });

  it("retains available ciphertext when post-finalization stage cleanup bookkeeping fails", async () => {
    const fixture = await createIntegrationFixture("document-scan-post-finalization-cleanup");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "unavailable" });
    await withRequiredScanMode(async () => {
      const { session, response } = await uploadWithFilename(fixture, "policy.pdf", documentId);
      expect(response.status).toBe(202);
      await getDb().update(documentJobs).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });

      const originalGetDb = database.getDb;
      let cleanupStarted = false;
      let bookkeepingFailureInjected = false;
      const databaseFailure = vi.spyOn(database, "getDb").mockImplementation(() => {
        if (cleanupStarted && !bookkeepingFailureInjected) {
          bookkeepingFailureInjected = true;
          throw new Error("synthetic cleanup bookkeeping outage");
        }
        return originalGetDb();
      });
      const purgeFailure = vi.spyOn(LocalDocumentStorage.prototype, "deleteStagingCiphertext")
        .mockImplementation(async () => {
          cleanupStarted = true;
          throw new Error("synthetic staging deletion outage");
        });
      try {
        await expect(runDocumentMaintenanceCycle()).resolves.toBeUndefined();
      } finally {
        purgeFailure.mockRestore();
        databaseFailure.mockRestore();
      }
      expect(bookkeepingFailureInjected).toBe(true);

      const [document] = await getDb().select({ lifecycle: documents.lifecycle, scanStatus: documents.scanStatus })
        .from(documents).where(eq(documents.id, documentId));
      expect(document).toEqual({ lifecycle: "available", scanStatus: "clean" });
      const [crypto] = await getDb().select({ storageKey: documentCrypto.storageKey })
        .from(documentCrypto).where(eq(documentCrypto.documentId, documentId));
      const [stage] = await getDb().select({ storageKey: documentStagingObjects.storageKey, status: documentStagingObjects.status })
        .from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId));
      expect(crypto?.storageKey).toMatch(/^[a-f0-9]{64}$/u);
      expect(stage?.status).toBe("purge_pending");
      expect(stage?.storageKey).toMatch(/^[a-f0-9]{64}$/u);
      const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
      expect(await storage.stagingExists(stage!.storageKey)).toBe(true);
      const downloaded = await callRouteForSession(downloadDocument, session, {
        url: "http://127.0.0.1:3000/api/documents/" + documentId + "/download",
        params: documentContext(documentId),
      });
      expect(downloaded.status).toBe(200);
      expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(syntheticPdf);
      expect(scanFileWithClamAv).toHaveBeenCalledTimes(2);

      await runDocumentMaintenanceCycle();
      expect(await getDb().select({ documentId: documentStagingObjects.documentId })
        .from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId))).toHaveLength(0);
      expect(await storage.stagingExists(stage!.storageKey)).toBe(false);
      expect(scanFileWithClamAv).toHaveBeenCalledTimes(2);
      const downloadedAfterPurge = await callRouteForSession(downloadDocument, session, {
        url: "http://127.0.0.1:3000/api/documents/" + documentId + "/download",
        params: documentContext(documentId),
      });
      expect(downloadedAfterPurge.status).toBe(200);
      expect(Buffer.from(await downloadedAfterPurge.arrayBuffer())).toEqual(syntheticPdf);
    });
  });

  it("reclaims an expired scanner lease and fences a stale worker before recovery", async () => {
    const fixture = await createIntegrationFixture("document-scan-lease-fencing");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockClear();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "protocol" });
    await withRequiredScanMode(async () => {
      expect((await uploadWithFilename(fixture, "policy.pdf", documentId)).response.status).toBe(202);
      let releaseFirstScan!: () => void;
      const firstScanReleased = new Promise<void>((resolve) => { releaseFirstScan = resolve; });
      vi.mocked(scanFileWithClamAv).mockImplementationOnce(async () => {
        await firstScanReleased;
        return { status: "clean" };
      });
      await getDb().update(documentJobs).set({
        status: "processing",
        nextAttemptAt: new Date(Date.now() - 1_000),
        // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
        lockedAt: new Date(Date.now() - 20 * 60 * 1_000),
        leaseExpiresAt: new Date(Date.now() - 1_000),
        leaseToken: randomUUID(),
      }).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));

      const firstWorker = runDocumentMaintenanceCycle();
      await until("the first worker has scanned twice", () => vi.mocked(scanFileWithClamAv).mock.calls.length === 2);
      const duplicateWorker = runDocumentMaintenanceCycle();
      await duplicateWorker;
      expect(vi.mocked(scanFileWithClamAv)).toHaveBeenCalledTimes(2);
      await getDb().update(documentJobs).set({
        leaseToken: randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 10 * 60 * 1_000),
      }).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan"), eq(documentJobs.status, "processing")));
      releaseFirstScan();
      await firstWorker;

      expect(await getDb().select({ documentId: documentStagingObjects.documentId }).from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId))).toHaveLength(1);
      expect(await getDb().select({ documentId: documentCrypto.documentId }).from(documentCrypto).where(eq(documentCrypto.documentId, documentId))).toHaveLength(0);

      await getDb().update(documentJobs).set({
        nextAttemptAt: new Date(Date.now() - 1_000),
        leaseExpiresAt: new Date(Date.now() - 1_000),
      }).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
      await runDocumentMaintenanceCycle();
      expect(await getDb().select({ lifecycle: documents.lifecycle }).from(documents).where(eq(documents.id, documentId)))
        .toEqual([{ lifecycle: "available" }]);
      expect(vi.mocked(scanFileWithClamAv)).toHaveBeenCalledTimes(3);
    });
  });

  it("keeps its attempt count when a retry finds the scanner unavailable, and never marks the job failed", async () => {
    const fixture = await createIntegrationFixture("document-scan-attempt-exhaustion");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockClear();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "unavailable" });
    // #1419: the scanner is down at the moment of the retry, so the attempt is kept.
    vi.mocked(pingClamAv).mockResolvedValue(false);
    try {
    await withRequiredScanMode(async () => {
      expect((await uploadWithFilename(fixture, "policy.pdf", documentId)).response.status).toBe(202);
      await getDb().update(documentJobs).set({
        attempts: 4,
        nextAttemptAt: new Date(Date.now() - 1_000),
      }).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      await runDocumentMaintenanceCycle();
      const [document] = await getDb().select({ lifecycle: documents.lifecycle, failureCode: documents.failureCode })
        .from(documents).where(eq(documents.id, documentId));
      const [job] = await getDb().select({ status: documentJobs.status, attempts: documentJobs.attempts, lastError: documentJobs.lastError })
        .from(documentJobs).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      expect(document).toEqual({ lifecycle: "scanning", failureCode: "scanner_unavailable" });
      expect(job).toEqual({ status: "retry", attempts: 4, lastError: "scanner_unavailable" });
      const [timing] = await getDb().select({ nextAttemptAt: documentJobs.nextAttemptAt })
        .from(documentJobs).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      expect(timing!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
      expect(await getDb().select({ status: documentStagingObjects.status }).from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId)))
        .toEqual([{ status: "pending" }]);
      expect(vi.mocked(scanFileWithClamAv)).toHaveBeenCalledTimes(2);
    });
    } finally {
      vi.mocked(pingClamAv).mockResolvedValue(true);
    }
  });

  it("exhausts five automatic recovery attempts on scan errors while the scanner answers, without rejecting the staged document", async () => {
    const fixture = await createIntegrationFixture("document-scan-attempt-exhaustion");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockClear();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "timeout" });
    await withRequiredScanMode(async () => {
      expect((await uploadWithFilename(fixture, "policy.pdf", documentId)).response.status).toBe(202);
      await getDb().update(documentJobs).set({
        attempts: 4,
        nextAttemptAt: new Date(Date.now() - 1_000),
      }).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      await runDocumentMaintenanceCycle();
      const [document] = await getDb().select({ lifecycle: documents.lifecycle, failureCode: documents.failureCode })
        .from(documents).where(eq(documents.id, documentId));
      const [job] = await getDb().select({ status: documentJobs.status, attempts: documentJobs.attempts, lastError: documentJobs.lastError })
        .from(documentJobs).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      expect(document).toEqual({ lifecycle: "scanning", failureCode: "scanner_timeout" });
      expect(job).toEqual({ status: "failed", attempts: 5, lastError: "scanner_timeout" });
      expect(await getDb().select({ status: documentStagingObjects.status }).from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId)))
        .toEqual([{ status: "pending" }]);
      expect(vi.mocked(scanFileWithClamAv)).toHaveBeenCalledTimes(2);
    });
  });

  it("keeps terminal staged bytes inaccessible when purge fails, then retries purge without rescanning", async () => {
    const fixture = await createIntegrationFixture("document-scan-purge-failure");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockClear();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "unavailable" });
    await withRequiredScanMode(async () => {
      expect((await uploadWithFilename(fixture, "policy.pdf", documentId)).response.status).toBe(202);
      await getDb().update(documentJobs).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "infected", signature: "synthetic-signature" });
      const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
      const purgeFailure = vi.spyOn(LocalDocumentStorage.prototype, "deleteStagingCiphertext")
        .mockRejectedValue(new Error("synthetic purge outage"));
      try {
        await runDocumentMaintenanceCycle();
      } finally {
        purgeFailure.mockRestore();
      }
      const [rejected] = await getDb().select({ lifecycle: documents.lifecycle, failureCode: documents.failureCode })
        .from(documents).where(eq(documents.id, documentId));
      const [stage] = await getDb().select({ status: documentStagingObjects.status })
        .from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId));
      expect(rejected).toEqual({ lifecycle: "rejected", failureCode: "malware_detected" });
      expect(stage).toEqual({ status: "purge_pending" });
      expect(await storage.stagingExists((await getDb().select({ storageKey: documentStagingObjects.storageKey }).from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId)))[0]!.storageKey)).toBe(true);
      expect(scanFileWithClamAv).toHaveBeenCalledTimes(2);

      await runDocumentMaintenanceCycle();
      expect(await getDb().select({ documentId: documentStagingObjects.documentId }).from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId))).toHaveLength(0);
      const [completed] = await getDb().select({ status: documentJobs.status }).from(documentJobs).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      expect(completed).toEqual({ status: "completed" });
      expect(scanFileWithClamAv).toHaveBeenCalledTimes(2);
    });
  });

  it("keeps recovery expiry immutable across manual retry and rejects at expiry", async () => {
    const fixture = await createIntegrationFixture("document-scan-recovery-expiry");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "timeout" });
    await withRequiredScanMode(async () => {
      expect((await uploadWithFilename(fixture, "policy.pdf", documentId)).response.status).toBe(202);
      const [stageBefore] = await getDb().select({ storageKey: documentStagingObjects.storageKey, recoveryExpiresAt: documentStagingObjects.recoveryExpiresAt })
        .from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId));
      const [job] = await getDb().select({ id: documentJobs.id }).from(documentJobs)
        .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      await getDb().update(documentJobs).set({ status: "failed", attempts: 5, lastError: "scanner_timeout" })
        .where(eq(documentJobs.id, job!.id));
      await updateDocumentJob(fixture.users.admin.id, job!.id, "retry", "failed");
      const [stageAfterRetry] = await getDb().select({ recoveryExpiresAt: documentStagingObjects.recoveryExpiresAt })
        .from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId));
      expect(stageAfterRetry?.recoveryExpiresAt?.toISOString()).toBe(stageBefore?.recoveryExpiresAt.toISOString());

      await getDb().update(documentStagingObjects).set({ recoveryExpiresAt: new Date(Date.now() - 1_000) })
        .where(eq(documentStagingObjects.documentId, documentId));
      await runDocumentMaintenanceCycle();
      expect(await getDb().select({ documentId: documentStagingObjects.documentId }).from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId))).toHaveLength(0);
      expect(await getDb().select({ lifecycle: documents.lifecycle, failureCode: documents.failureCode }).from(documents).where(eq(documents.id, documentId)))
        .toEqual([{ lifecycle: "rejected", failureCode: "scan_recovery_expired" }]);
      expect(await getDb().select({ status: documentJobs.status }).from(documentJobs).where(eq(documentJobs.id, job!.id)))
        .toEqual([{ status: "cancelled" }]);
    });
  });

  it("treats a corrupt recovery envelope as terminal and purges it", async () => {
    const fixture = await createIntegrationFixture("document-scan-corrupt-stage");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "protocol" });
    await withRequiredScanMode(async () => {
      expect((await uploadWithFilename(fixture, "policy.pdf", documentId)).response.status).toBe(202);
      const [stage] = await getDb().select({ storageKey: documentStagingObjects.storageKey })
        .from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId));
      const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
      await storage.writeStagingCiphertext(stage!.storageKey, Buffer.from("corrupt envelope"));
      await getDb().update(documentJobs).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      await runDocumentMaintenanceCycle();
      expect(await getDb().select({ documentId: documentStagingObjects.documentId }).from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId))).toHaveLength(0);
      expect(await getDb().select({ lifecycle: documents.lifecycle, failureCode: documents.failureCode }).from(documents).where(eq(documents.id, documentId)))
        .toEqual([{ lifecycle: "rejected", failureCode: "staging_object_invalid" }]);
    });
  });

  it("keeps a staged object under a key this instance does not hold recoverable until its recovery expiry, then rejects it (#1316 A2-S1)", async () => {
    const fixture = await createIntegrationFixture("document-scan-unheld-key-stage");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "unavailable" });
    await withRequiredScanMode(async () => {
      expect((await uploadWithFilename(fixture, "policy.pdf", documentId)).response.status).toBe(202);
      const [stageBefore] = await getDb().select({ storageKey: documentStagingObjects.storageKey, recoveryExpiresAt: documentStagingObjects.recoveryExpiresAt })
        .from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId));
      // The backup drill's fixture: a stage wrapped under a key id that is
      // neither the current nor the next key here. The key may simply not be
      // loaded yet, so the stage must survive until its recovery window ends.
      await getDb().update(documentStagingObjects).set({ keyId: "key-this-instance-never-held" })
        .where(eq(documentStagingObjects.documentId, documentId));
      const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
      await getDb().update(documentJobs).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      await runDocumentMaintenanceCycle();

      expect(await getDb().select({ lifecycle: documents.lifecycle }).from(documents).where(eq(documents.id, documentId)))
        .toEqual([{ lifecycle: "scanning" }]);
      expect(await getDb().select({ status: documentStagingObjects.status, recoveryExpiresAt: documentStagingObjects.recoveryExpiresAt })
        .from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId)))
        .toEqual([{ status: "pending", recoveryExpiresAt: stageBefore!.recoveryExpiresAt }]);
      expect(await storage.stagingExists(stageBefore!.storageKey)).toBe(true);
      expect(await getDb().select({ status: documentJobs.status, lastError: documentJobs.lastError }).from(documentJobs)
        .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan"))))
        .toEqual([{ status: "retry", lastError: "key_unavailable" }]);

      // Once the recovery window has ended the unreadable stage is given up on.
      await getDb().update(documentStagingObjects).set({ recoveryExpiresAt: new Date(Date.now() - 1_000) })
        .where(eq(documentStagingObjects.documentId, documentId));
      await getDb().update(documentJobs).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      await runDocumentMaintenanceCycle();

      expect(await getDb().select({ lifecycle: documents.lifecycle, failureCode: documents.failureCode }).from(documents).where(eq(documents.id, documentId)))
        .toEqual([{ lifecycle: "rejected", failureCode: "scan_recovery_expired" }]);
      expect(await getDb().select({ documentId: documentStagingObjects.documentId }).from(documentStagingObjects).where(eq(documentStagingObjects.documentId, documentId))).toHaveLength(0);
      expect(await storage.stagingExists(stageBefore!.storageKey)).toBe(false);
    });
  });

  it("keeps reviewed direct intake pending until a recovery worker makes the document available", async () => {
    const fixture = await createIntegrationFixture("reviewed-document-recovery");
    const member = await fixture.session("member");
    const operationId = randomUUID();
    const approval = await approveReviewedIntake(member.userId, {
      operationId,
      source: { kind: "direct_upload", expectedDocument: true },
      householdId: fixture.household.id,
      sectionId: fixture.section.id,
      action: "create_separate",
      item: { title: "Reviewed recovery item", currency: "GBP", status: "active" },
      attachmentIds: [],
    });
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "unavailable" });
    await withRequiredScanMode(async () => {
      const url = `http://127.0.0.1:3000/api/households/${fixture.household.id}/items/${approval.itemId}/documents`;
      const response = await callRouteForSession(uploadDocument, member, {
        url,
        method: "POST",
        headers: {
          "content-length": String(syntheticPdf.length),
          "content-type": "application/pdf",
          "x-orbit-filename": encodeURIComponent("reviewed-policy.pdf"),
          "x-orbit-review-operation": operationId,
          "x-orbit-document-id": documentId,
        },
        body: syntheticPdf,
        params: itemDocumentsContext(fixture.household.id, approval.itemId),
      });
      expect(response.status).toBe(202);
      const [pending] = await getDb().select({ status: reviewedIntakeOperations.status, attachmentState: reviewedIntakeOperations.attachmentState, documentId: reviewedIntakeOperations.documentId })
        .from(reviewedIntakeOperations).where(eq(reviewedIntakeOperations.id, operationId));
      expect(pending).toEqual({ status: "recoverable", attachmentState: "pending", documentId });

      await getDb().update(documentJobs).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
      await runDocumentMaintenanceCycle();
      const [completed] = await getDb().select({ status: reviewedIntakeOperations.status, attachmentState: reviewedIntakeOperations.attachmentState })
        .from(reviewedIntakeOperations).where(eq(reviewedIntakeOperations.id, operationId));
      expect(completed).toEqual({ status: "completed", attachmentState: "attached" });
    });
  });

  it("#383 finding 4, #1398: refuses a mailbox approval while the scanner is away, and never destroys the held attachment copy", async () => {
    const fixture = await createIntegrationFixture("reviewed-mailbox-scan-recovery");
    const receiptId = randomUUID();
    const held = await scanAndHoldImapAttachment({
      bytes: createSyntheticPdf("mailbox scan recovery"),
      filename: "mailbox-recovery.pdf",
      declaredMediaType: "application/pdf",
      recipientUserId: fixture.users.member.id,
      receiptId,
    });
    const [receipt] = await getDb().insert(imapIngestionMessages).values({
      id: receiptId,
      mailbox: "private", mailboxUidValidity: "recovery", mailboxUid: 6,
      recipientAliasSha256: "recovery", userId: fixture.users.member.id, householdId: fixture.household.id,
      status: "pending_review", expiresAt: new Date(Date.now() + 86_400_000), receiptStatus: "pending",
    }).returning({ id: imapIngestionMessages.id });
    await getDb().insert(imapIngestionAttachments).values({
      id: held.id, messageId: receipt.id, displayName: held.displayName, mediaType: held.mediaType,
      sizeBytes: held.sizeBytes, ...await sealedHash(receipt.id, held.id, held.contentSha256), storageKey: held.storageKey,
      ciphertextSize: held.ciphertextSize, ...held.envelope, status: "stored",
    });
    const input = {
      operationId: randomUUID(),
      source: { kind: "mailbox_draft" as const, receiptId: receipt.id, draftVersion: 1 },
      householdId: fixture.household.id,
      sectionId: fixture.section.id,
      action: "create_separate" as const,
      item: { title: "Mailbox recovery value", currency: "GBP", status: "active" },
      attachmentIds: [held.id],
    };

    let purgeCalls = 0;
    setImapHoldingPurgeImplementationForTests(async (storageKey) => {
      purgeCalls += 1;
      // Reset to the real implementation before delegating: leaving the
      // override installed would make this call recurse into itself.
      setImapHoldingPurgeImplementationForTests(undefined);
      await purgeHeldImapAttachment(storageKey);
    });
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "unavailable" });
    try {
      await withRequiredScanMode(async () => {
        // #1398: clamd is down at approval, so the approval is refused up
        // front with nothing made. The held mailbox ciphertext is still the
        // only durable copy, so it is never purged, and the mail stays in
        // review exactly as it was.
        await expect(approveReviewedIntake(fixture.users.member.id, input)).rejects.toMatchObject({
          code: "reviewed_intake_scanner_away",
          message: "not added — the virus scanner is away; your mail is kept, try again later.",
        });
        expect(purgeCalls).toBe(0);

        const [keptReceipt] = await getDb().select({ status: imapIngestionMessages.status, failureCode: imapIngestionMessages.failureCode, approvalOperationId: imapIngestionMessages.approvalOperationId })
          .from(imapIngestionMessages).where(eq(imapIngestionMessages.id, receipt.id));
        expect(keptReceipt).toMatchObject({ status: "pending_review", failureCode: null, approvalOperationId: null });

        const [kept] = await getDb().select({ status: imapIngestionAttachments.status, assignedDocumentId: imapIngestionAttachments.assignedDocumentId })
          .from(imapIngestionAttachments).where(eq(imapIngestionAttachments.id, held.id));
        expect(kept).toEqual({ status: "stored", assignedDocumentId: null });
        expect(await getDb().select({ id: documents.id }).from(documents).where(eq(documents.id, held.id))).toHaveLength(0);
        expect(await getDb().select({ id: items.id }).from(items).where(eq(items.id, input.operationId))).toHaveLength(0);

        // Once the scanner is back, the same approval adds the item with its
        // document, and only then is the held copy purged.
        vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
        const completed = await approveReviewedIntake(fixture.users.member.id, input);
        expect(completed.outcome).toBe("approved");
        expect(completed.attachmentState).toBe("attached");
        expect(completed.attachedAttachmentIds).toContain(held.id);
        expect(purgeCalls).toBe(1);

        const [completedReceipt] = await getDb().select({ status: imapIngestionMessages.status, failureCode: imapIngestionMessages.failureCode })
          .from(imapIngestionMessages).where(eq(imapIngestionMessages.id, receipt.id));
        expect(completedReceipt).toMatchObject({ status: "completed", failureCode: null });
        const [bound] = await getDb().select({ itemId: documents.itemId, lifecycle: documents.lifecycle }).from(documents).where(eq(documents.id, held.id));
        expect(bound).toEqual({ itemId: input.operationId, lifecycle: "available" });
      });
    } finally {
      setImapHoldingPurgeImplementationForTests(undefined);
    }
  });

  it("#1802 T1: a staged mailbox transfer whose document expires in recovery is released, and the same approval then files from the held copy", async () => {
    const start = await startStagedMailApproval("staged-mail-expired");
    try {
      await withRequiredScanMode(async () => {
        await getDb().update(documentStagingObjects).set({ recoveryExpiresAt: new Date(Date.now() - 1_000) })
          .where(eq(documentStagingObjects.documentId, start.documentId));
        await runDocumentMaintenanceCycle();
        const settledState = async () => {
          expect(await start.documentRow(start.documentId)).toMatchObject({ lifecycle: "rejected", failureCode: "scan_recovery_expired" });
          expect(await start.attachment()).toMatchObject({ status: "stored", assignedDocumentId: null, purgePending: false });
          expect(await start.receipt()).toEqual({ status: "recoverable", failureCode: "scan_recovery_expired" });
          expect(start.stateOf("scan_recovery_expired")).toMatchObject({ classification: "retry", canApprove: true });
          expect(start.counter.purgeCalls).toBe(0);
          expect(await start.storage.ciphertextExists(start.held.storageKey)).toBe(true);
        };
        await settledState();
        await runDocumentMaintenanceCycle();
        await settledState();

        vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
        const completed = await approveReviewedIntake(start.fixture.users.member.id, start.input);
        expect(completed.outcome).toBe("approved");
        expect(completed.attachedAttachmentIds).toContain(start.held.id);
        expect(start.counter.purgeCalls).toBe(1);
        expect(await start.documentRow(start.held.id)).toMatchObject({ lifecycle: "available", scanStatus: "clean" });
        expect(await start.receipt()).toMatchObject({ status: "completed" });
      });
    } finally {
      start.finish();
    }
  });

  it("#1802 T2: a staged mailbox transfer whose document is found infected at recovery ends: attachment rejected, held copy purged, terminal message", async () => {
    const start = await startStagedMailApproval("staged-mail-malware");
    try {
      await withRequiredScanMode(async () => {
        await makeRecoveryScanDue(start.documentId);
        vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "infected", signature: "synthetic-signature" });
        await runDocumentMaintenanceCycle();
        expect(await start.documentRow(start.documentId)).toMatchObject({ lifecycle: "rejected", failureCode: "malware_detected" });
        expect(await start.attachment()).toMatchObject({ status: "rejected", purgePending: false });
        expect(start.counter.purgeCalls).toBe(1);
        expect(await start.receipt()).toEqual({ status: "recoverable", failureCode: "attachment_rejected_malware" });
        const state = start.stateOf("attachment_rejected_malware");
        expect(state).toMatchObject({ classification: "unavailable", canApprove: false, canDiscard: true, reason: "malware" });
        expect(state.message).toBe("The item was added, but the attached document failed a malware check and was not kept. Remove the message to clear it.");

        vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
        const retry = await approveReviewedIntake(start.fixture.users.member.id, start.input).catch((error: unknown) => error);
        expect(retry).toBeInstanceOf(AppError);
        expect((retry as AppError).code).toBe("reviewed_intake_not_approvable"); // 409 since #1823 A-F10

        await discardImapReviewItem(start.fixture.users.member.id, start.receiptId);
        expect((await start.receipt()).status).toBe("discarded");
      });
    } finally {
      start.finish();
    }
  });

  popplerIt(`#1802 T3: a staged mailbox transfer whose document fails the structure check at recovery ends with the structure message ${NEEDS_POPPLER}`, async () => {
    const start = await startStagedMailApproval("staged-mail-structure");
    try {
      await withRequiredScanMode(async () => {
        await makeRecoveryScanDue(start.documentId);
        vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
        // The hold's own structure check ran before this is armed; only the recovery call is failed.
        vi.mocked(classifyDocumentStructure).mockResolvedValueOnce({ reason: "unsupported_structure" });
        await runDocumentMaintenanceCycle();
        expect(await start.documentRow(start.documentId)).toMatchObject({ lifecycle: "rejected", failureCode: "unsupported_structure" });
        expect(await start.attachment()).toMatchObject({ status: "rejected", purgePending: false });
        expect(start.counter.purgeCalls).toBe(1);
        expect(await start.receipt()).toEqual({ status: "recoverable", failureCode: "attachment_rejected_structure" });
        const state = start.stateOf("attachment_rejected_structure");
        expect(state).toMatchObject({ classification: "unavailable", canApprove: false, canDiscard: true, reason: "no_document" });
        expect(state.message).toBe("The item was added, but Orbit could not open the attached document, so it was not kept. Remove the message to clear it.");

        const retry = await approveReviewedIntake(start.fixture.users.member.id, start.input).catch((error: unknown) => error);
        expect(retry).toBeInstanceOf(AppError);
        expect((retry as AppError).code).toBe("reviewed_intake_not_approvable"); // 409 since #1823 A-F10
        await discardImapReviewItem(start.fixture.users.member.id, start.receiptId);
        expect((await start.receipt()).status).toBe("discarded");
      });
    } finally {
      start.finish();
    }
  }, 120_000);

  it("#1802 T4: when the held-copy purge fails on the ended path the attachment keeps purgePending, and the orphan sweep removes the object after a day", async () => {
    const start = await startStagedMailApproval("staged-mail-purge-fails", { purgeThrows: true });
    try {
      await withRequiredScanMode(async () => {
        await makeRecoveryScanDue(start.documentId);
        vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "infected", signature: "synthetic-signature" });
        await runDocumentMaintenanceCycle();
        const endedState = async () => {
          expect(await start.documentRow(start.documentId)).toMatchObject({ lifecycle: "rejected", failureCode: "malware_detected" });
          expect(await start.attachment()).toMatchObject({ status: "rejected", purgePending: true, purgeFailureCode: "staging_purge_failed" });
          expect(await start.receipt()).toEqual({ status: "recoverable", failureCode: "attachment_rejected_malware" });
        };
        await endedState();
        expect(start.counter.purgeCalls).toBe(1);
        await runDocumentMaintenanceCycle();
        await endedState();
        expect(start.counter.purgeCalls).toBe(1);

        expect(await start.storage.ciphertextExists(start.held.storageKey)).toBe(true);
        const config = getDocumentConfig();
        const objectFile = join(config.storageRoot, "objects", start.held.storageKey.slice(0, 2), start.held.storageKey.slice(2, 4), `${start.held.storageKey}.bin`);
        // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
        const old = new Date(Date.now() - 25 * 60 * 60 * 1_000);
        await utimes(objectFile, old, old);
        await reconcileDocumentStorage();
        expect(await start.storage.ciphertextExists(start.held.storageKey)).toBe(false);
      });
    } finally {
      start.finish();
    }
  });

  it("#1802 T6: a transfer stuck before the fix (document rejected, stage and job gone, attachment still assigned) is settled by the next approval", async () => {
    const start = await startStagedMailApproval("staged-mail-stuck");
    try {
      await withRequiredScanMode(async () => {
        await getDb().update(documents).set({ lifecycle: "rejected", scanStatus: "error", failureCode: "scan_recovery_expired" })
          .where(eq(documents.id, start.documentId));
        await getDb().delete(documentStagingObjects).where(eq(documentStagingObjects.documentId, start.documentId));
        await getDb().delete(documentJobs).where(eq(documentJobs.documentId, start.documentId));
        expect(await start.attachment()).toMatchObject({ status: "assigned" });

        vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
        const completed = await approveReviewedIntake(start.fixture.users.member.id, start.input);
        expect(completed.outcome).toBe("approved");
        expect(completed.attachedAttachmentIds).toContain(start.held.id);
        expect(start.counter.purgeCalls).toBe(1);
        expect(await start.documentRow(start.held.id)).toMatchObject({ lifecycle: "available", scanStatus: "clean" });
      });
    } finally {
      start.finish();
    }
  });

  it("terminalizes linked reviewed intake while retaining only purge failure recovery", async () => {
    const fixture = await createIntegrationFixture("reviewed-document-terminal-recovery");
    const member = await fixture.session("member");
    const operationId = randomUUID();
    const approval = await approveReviewedIntake(member.userId, {
      operationId,
      source: { kind: "direct_upload", expectedDocument: true },
      householdId: fixture.household.id,
      sectionId: fixture.section.id,
      action: "create_separate",
      item: { title: "Reviewed terminal recovery", currency: "GBP", status: "active" },
      attachmentIds: [],
    });
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "error", reason: "unavailable" });
    await withRequiredScanMode(async () => {
      const url = `http://127.0.0.1:3000/api/households/${fixture.household.id}/items/${approval.itemId}/documents`;
      const response = await callRouteForSession(uploadDocument, member, {
        url,
        method: "POST",
        headers: {
          "content-length": String(syntheticPdf.length),
          "content-type": "application/pdf",
          "x-orbit-filename": encodeURIComponent("reviewed-terminal.pdf"),
          "x-orbit-review-operation": operationId,
          "x-orbit-document-id": documentId,
        },
        body: syntheticPdf,
        params: itemDocumentsContext(fixture.household.id, approval.itemId),
      });
      expect(response.status).toBe(202);
      await getDb().update(documentJobs).set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan")));
      vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "infected", signature: "synthetic-signature" });
      const purgeFailure = vi.spyOn(LocalDocumentStorage.prototype, "deleteStagingCiphertext")
        .mockRejectedValue(new Error("synthetic purge outage"));
      try {
        await runDocumentMaintenanceCycle();
      } finally {
        purgeFailure.mockRestore();
      }
      expect(await getDb().select({ lifecycle: documents.lifecycle, failureCode: documents.failureCode })
        .from(documents).where(eq(documents.id, documentId)))
        .toEqual([{ lifecycle: "rejected", failureCode: "malware_detected" }]);
      expect(await getDb().select({ status: reviewedIntakeOperations.status, attachmentState: reviewedIntakeOperations.attachmentState })
        .from(reviewedIntakeOperations).where(eq(reviewedIntakeOperations.id, operationId)))
        .toEqual([{ status: "failed", attachmentState: "pending" }]);
      expect(await getDb().select({ status: documentStagingObjects.status }).from(documentStagingObjects)
        .where(eq(documentStagingObjects.documentId, documentId)))
        .toEqual([{ status: "purge_pending" }]);
      expect(await getDb().select({ status: documentJobs.status, lastError: documentJobs.lastError })
        .from(documentJobs).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "scan"))))
        .toEqual([{ status: "failed", lastError: "stage_purge_failed" }]);

      await runDocumentMaintenanceCycle();
      expect(await getDb().select({ documentId: documentStagingObjects.documentId }).from(documentStagingObjects)
        .where(eq(documentStagingObjects.documentId, documentId))).toHaveLength(0);
      expect(await getDb().select({ status: reviewedIntakeOperations.status, attachmentState: reviewedIntakeOperations.attachmentState })
        .from(reviewedIntakeOperations).where(eq(reviewedIntakeOperations.id, operationId)))
        .toEqual([{ status: "failed", attachmentState: "pending" }]);
      expect(scanFileWithClamAv).toHaveBeenCalledTimes(2);
    });
  });

  it("preserves synchronous clean reviewed completion and its 201 response", async () => {
    const fixture = await createIntegrationFixture("reviewed-document-clean-unchanged");
    const member = await fixture.session("member");
    const operationId = randomUUID();
    const approval = await approveReviewedIntake(member.userId, {
      operationId,
      source: { kind: "direct_upload", expectedDocument: true },
      householdId: fixture.household.id,
      sectionId: fixture.section.id,
      action: "create_separate",
      item: { title: "Reviewed clean unchanged", currency: "GBP", status: "active" },
      attachmentIds: [],
    });
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
    await withRequiredScanMode(async () => {
      const url = `http://127.0.0.1:3000/api/households/${fixture.household.id}/items/${approval.itemId}/documents`;
      const response = await callRouteForSession(uploadDocument, member, {
        url,
        method: "POST",
        headers: {
          "content-length": String(syntheticPdf.length),
          "content-type": "application/pdf",
          "x-orbit-filename": encodeURIComponent("reviewed-clean.pdf"),
          "x-orbit-review-operation": operationId,
          "x-orbit-document-id": documentId,
        },
        body: syntheticPdf,
        params: itemDocumentsContext(fixture.household.id, approval.itemId),
      });
      expect(response.status).toBe(201);
      const [operation] = await getDb().select({ status: reviewedIntakeOperations.status, attachmentState: reviewedIntakeOperations.attachmentState, documentId: reviewedIntakeOperations.documentId })
        .from(reviewedIntakeOperations).where(eq(reviewedIntakeOperations.id, operationId));
      expect(operation).toEqual({ status: "completed", attachmentState: "attached", documentId });
    });
  });

  it("keeps the scanner's virus signature out of every emitted record for an infected upload", async () => {
    const fixture = await createIntegrationFixture("document-scan-infected-diagnostics");
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "infected", signature: "Eicar-Test-Signature" });
    const capture = captureLogLines();
    try {
      await withRequiredScanMode(async () => {
        const { response } = await uploadWithFilename(fixture, "malware.pdf");
        expect(response.status).toBe(422);
        expect((await response.json() as { error: { code: string } }).error.code).toBe("document_malware_detected");

        const combined = capture.lines.join("\n");
        expect(combined).not.toContain("Eicar");

        const records = capture.lines.map(parseLogLine);
        const infectedScan = records.find((entry) => entry.event === "document.scan" && entry.fields.state === "exhausted");
        expect(infectedScan?.fields.reason).toBe("malware_detected");
        const rejectedLifecycle = records.find((entry) => entry.event === "document.lifecycle" && entry.fields.state === "exhausted");
        expect(rejectedLifecycle?.fields.reason).toBe("malware_detected");
      });
    } finally {
      capture.restore();
    }
  });

  it("lets the same bytes be uploaded again under the same id after the first attempt failed writing ciphertext (#1316)", async () => {
    const fixture = await createIntegrationFixture("document-upload-retry-after-write-failure");
    const documentId = randomUUID();
    const writeFailure = vi.spyOn(LocalDocumentStorage.prototype, "sealQuarantine")
      .mockRejectedValueOnce(new Error("synthetic ciphertext write outage"));
    try {
      const { response: failed } = await uploadWithFilename(fixture, "policy.pdf", documentId);
      expect(failed.status).toBeGreaterThanOrEqual(400);
      expect(writeFailure).toHaveBeenCalledTimes(1);
      const [rejected] = await getDb().select({ lifecycle: documents.lifecycle }).from(documents).where(eq(documents.id, documentId));
      expect(rejected?.lifecycle).toBe("rejected");
    } finally {
      writeFailure.mockRestore();
    }

    // The failure was ours (storage), not a verdict on the file, so the same
    // bytes under the same id must now go through rather than hit the
    // "already been rejected" refusal.
    const { session, response: retried } = await uploadWithFilename(fixture, "policy.pdf", documentId);
    expect(retried.status).toBe(201);
    const [available] = await getDb().select({ lifecycle: documents.lifecycle, failureCode: documents.failureCode }).from(documents).where(eq(documents.id, documentId));
    expect(available).toEqual({ lifecycle: "available", failureCode: null });
    const downloaded = await callRouteForSession(downloadDocument, session, {
      url: "http://127.0.0.1:3000/api/documents/" + documentId + "/download",
      params: documentContext(documentId),
    });
    expect(downloaded.status).toBe(200);
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(syntheticPdf);
  });

  it("still refuses a retry of the same id and bytes once the first attempt was rejected as malware (#1316)", async () => {
    const fixture = await createIntegrationFixture("document-upload-retry-after-malware");
    const documentId = randomUUID();
    vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "infected", signature: "Eicar-Test-Signature" });
    await withRequiredScanMode(async () => {
      const { response: first } = await uploadWithFilename(fixture, "policy.pdf", documentId);
      expect(first.status).toBe(422);
      expect((await first.json() as { error: { code: string } }).error.code).toBe("document_malware_detected");

      // Even if the scanner would now say clean, a malware verdict is final.
      vi.mocked(scanFileWithClamAv).mockResolvedValue({ status: "clean" });
      const { response: retried } = await uploadWithFilename(fixture, "policy.pdf", documentId);
      expect(retried.status).toBe(422);
      expect((await retried.json() as { error: { code: string } }).error.code).toBe("document_malware_detected");
      const [stored] = await getDb().select({ lifecycle: documents.lifecycle, failureCode: documents.failureCode }).from(documents).where(eq(documents.id, documentId));
      expect(stored).toEqual({ lifecycle: "rejected", failureCode: "malware_detected" });
      expect(await getDb().select({ id: documentCrypto.documentId }).from(documentCrypto).where(eq(documentCrypto.documentId, documentId))).toHaveLength(0);
    });
  });

  it("records bounded lifecycle and job diagnostics across delete, restore and purge", async () => {
    const fixture = await createIntegrationFixture("document-worker-diagnostics");
    const { session, documentId } = await uploadSyntheticDocument(fixture);
    const downloadUrl = `http://127.0.0.1:3000/api/documents/${documentId}/download`;

    const capture = captureLogLines();
    try {
      await callRouteForSession(deleteDocument, session, { url: downloadUrl, method: "DELETE", params: documentContext(documentId) });
      expect(capture.lines.map(parseLogLine).some((entry) =>
        entry.event === "document.lifecycle" && entry.fields.state === "stopping",
      )).toBe(true);

      await callRouteForSession(restoreDocumentRoute, session, { url: downloadUrl + "/restore", method: "POST", params: documentContext(documentId) });
      expect(capture.lines.map(parseLogLine).some((entry) =>
        entry.event === "document.lifecycle" && entry.fields.state === "recovered",
      )).toBe(true);

      await callRouteForSession(deleteDocument, session, { url: downloadUrl, method: "DELETE", params: documentContext(documentId) });
      await getDb().update(documents).set({ deleteAfter: new Date(Date.now() - 1_000) }).where(eq(documents.id, documentId));

      capture.lines.length = 0;
      await runDocumentMaintenanceCycle();
      const cycleRecords = capture.lines.map(parseLogLine);
      const claimed = cycleRecords.find((entry) => entry.event === "document.job" && entry.fields.state === "starting");
      const completed = cycleRecords.find((entry) => entry.event === "document.job" && entry.fields.state === "ready");
      expect(claimed?.fields.state).toBe("starting");
      expect(completed?.fields.state).toBe("ready");
      expect(cycleRecords.some((entry) =>
        entry.event === "document.lifecycle" && entry.fields.state === "completed",
      )).toBe(true);
    } finally {
      capture.restore();
    }
  });

  it("reclaims a job whose processing lease already expired, distinct from a fresh claim", async () => {
    const fixture = await createIntegrationFixture("document-worker-reclaim-diagnostics");
    const { session, documentId } = await uploadSyntheticDocument(fixture);
    const downloadUrl = `http://127.0.0.1:3000/api/documents/${documentId}/download`;
    await callRouteForSession(deleteDocument, session, { url: downloadUrl, method: "DELETE", params: documentContext(documentId) });
    await getDb().update(documents).set({ deleteAfter: new Date(Date.now() - 1_000) }).where(eq(documents.id, documentId));
    await getDb().update(documentJobs).set({
      status: "processing",
      // eslint-disable-next-line no-restricted-syntax -- makes data: a timestamp this far in the past, not a measurement of time passing
      lockedAt: new Date(Date.now() - 20 * 60 * 1_000),
      leaseExpiresAt: new Date(Date.now() - 60_000),
      leaseToken: randomUUID(),
    }).where(and(eq(documentJobs.documentId, documentId), eq(documentJobs.kind, "purge")));

    const capture = captureLogLines();
    try {
      await runDocumentMaintenanceCycle();
      const records = capture.lines.map(parseLogLine);
      const reclaimed = records.find((entry) => entry.event === "document.job" && entry.fields.state === "starting");
      expect(reclaimed?.fields.state).toBe("starting");
    } finally {
      capture.restore();
    }
  });

  it("emits a bounded rejected lifecycle record when reconciliation finds an available document's ciphertext missing", async () => {
    const fixture = await createIntegrationFixture("document-reconciliation-diagnostics");
    const { documentId } = await uploadSyntheticDocument(fixture);
    /* Reconciliation sweeps every household, and every fixture -- this one
       included -- leaves two placeholder documents that are available with no
       crypto row. Swept together with this document, they log
       `crypto_metadata_missing` in whatever order the planner returns the rows:
       a hash right join puts them last, a nested loop (chosen once the shared
       suite database has grown) first, and the record asserted here used to be
       simply the first one (#1404). Settle them in a sweep of their own while
       this document's ciphertext is still present, and forget the logger's
       transition history, so the sweep under test can log only this
       document's outcome. */
    await reconcileDocumentStorage();
    resetLoggerForTests();
    const [crypto] = await getDb().select({ storageKey: documentCrypto.storageKey })
      .from(documentCrypto).where(eq(documentCrypto.documentId, documentId));
    const storage = new LocalDocumentStorage(getDocumentConfig().storageRoot, getDocumentConfig().quarantineRoot);
    await storage.deleteCiphertext(crypto!.storageKey);

    const capture = captureLogLines();
    try {
      await reconcileDocumentStorage();
      const records = capture.lines.map(parseLogLine);
      const rejected = records.filter((entry) =>
        entry.event === "document.lifecycle" && entry.fields.state === "exhausted",
      );
      expect(rejected.map((entry) => entry.fields.reason)).toEqual(["storage_object_missing"]);
    } finally {
      capture.restore();
    }

    const [stored] = await getDb().select({ lifecycle: documents.lifecycle }).from(documents).where(eq(documents.id, documentId));
    expect(stored?.lifecycle).toBe("rejected");
  });
});

/**
 * The page-one preview's HTTP contract (#476), which lived only in
 * `tests/e2e/document-preview.spec.ts` until #735.
 *
 * That spec asserted the right things but reached them through the retiring
 * Next pages — it signed in, uploaded through the old document manager, then
 * called the endpoint — so it goes with `src/app/`. `src/server/document-preview.test.ts`
 * survives and proves the renderer, but never over HTTP, so without this the
 * cut would have deleted the only proof that the route answers a picture with
 * the right headers and refuses an unknown id in words.
 *
 * The headers are the reason this is worth its own block. They are a security
 * contract, not decoration: private and uncacheable because the bytes derive
 * from a private document, sniff-proof, and served under a null CSP so a
 * rendered page cannot become an execution surface.
 */
describe("document page-one preview over HTTP", () => {
  it("answers a real rendered image under the download endpoint's headers", async () => {
    const fixture = await createIntegrationFixture("document-preview-http");
    const { session, documentId } = await uploadSyntheticDocument(fixture);

    const response = await callRouteForSession(previewDocument, session, {
      url: `http://127.0.0.1:3000/api/documents/${documentId}/preview`,
      params: documentContext(documentId),
    });

    expect(response.status).toBe(200);
    expect(["image/png", "image/jpeg"]).toContain(response.headers.get("content-type"));
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-disposition")).toBe("inline");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");

    /* A trivial body would be a decode failure wearing a 200. The declared
       length has to agree with what actually arrived, too — the route sets
       Content-Length by hand after copying the bytes out. */
    const body = Buffer.from(await response.arrayBuffer());
    expect(body.length).toBeGreaterThan(500);
    expect(response.headers.get("content-length")).toBe(String(body.length));
  });

  it("words an unknown document id as not found, never as a picture", async () => {
    const fixture = await createIntegrationFixture("document-preview-unknown");
    const session = await fixture.session("member");
    const unknownDocumentId = randomUUID();

    const response = await callRouteForSession(previewDocument, session, {
      url: `http://127.0.0.1:3000/api/documents/${unknownDocumentId}/preview`,
      params: documentContext(unknownDocumentId),
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({
      error: { code: "document_not_found", message: "That document is not available" },
    });
  });

  it("refuses a reader outside the household, and tells them nothing else", async () => {
    const fixture = await createIntegrationFixture("document-preview-outsider");
    const { documentId } = await uploadSyntheticDocument(fixture);
    const outsider = await fixture.session("outsider");

    const response = await callRouteForSession(previewDocument, outsider, {
      url: `http://127.0.0.1:3000/api/documents/${documentId}/preview`,
      params: documentContext(documentId),
    });

    /* Same answer as an id that does not exist: a reader who cannot see the
       document must not be able to tell the two apart. */
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: "document_not_found", message: "That document is not available" },
    });
  });

  /* #1300: page turning. The same route, the same checks, any page. */
  it("draws the page asked for and carries the page count, page one when none is asked for", async () => {
    const fixture = await createIntegrationFixture("document-preview-pages");
    const { session, documentId } = await uploadSyntheticDocument(fixture, syntheticPdfWithNumberedPages(3));
    const ask = (query: string) => callRouteForSession(previewDocument, session, {
      url: `http://127.0.0.1:3000/api/documents/${documentId}/preview${query}`,
      params: documentContext(documentId),
    });
    /* Each page of the fixture is its own width, so the JPEG's own frame
       header says which page was drawn: 1200px tall, width scaled to match,
       within a pixel of rounding (#1436, #1816). */
    const drawnWidth = async (response: Response) => jpegFrameSize(Buffer.from(await response.arrayBuffer()))?.width ?? Number.NaN;

    const first = await ask("");
    expect(first.status).toBe(200);
    expect(first.headers.get("x-orbit-page-count")).toBe("3");
    expect(syntheticNumberedPageWidthMiss(1, await drawnWidth(first))).toBeLessThanOrEqual(PREVIEW_WIDTH_SLACK_PX);

    const last = await ask("?page=3");
    expect(last.status).toBe(200);
    expect(last.headers.get("x-orbit-page-count")).toBe("3");
    expect(last.headers.get("cache-control")).toBe("private, no-store");
    expect(syntheticNumberedPageWidthMiss(3, await drawnWidth(last))).toBeLessThanOrEqual(PREVIEW_WIDTH_SLACK_PX);
  });

  it("refuses a page past the end, page 0 and a non-number in words, never as a picture", async () => {
    const fixture = await createIntegrationFixture("document-preview-bad-pages");
    const { session, documentId } = await uploadSyntheticDocument(fixture, syntheticPdfWithNumberedPages(3));
    const ask = (query: string) => callRouteForSession(previewDocument, session, {
      url: `http://127.0.0.1:3000/api/documents/${documentId}/preview${query}`,
      params: documentContext(documentId),
    });

    const pastEnd = await ask("?page=4");
    expect(pastEnd.status).toBe(404);
    expect(await pastEnd.json()).toEqual({
      error: { code: "document_preview_page_not_found", message: "That page is past the end of this document" },
    });
    for (const query of ["?page=0", "?page=-2", "?page=two", "?page=1.5"]) {
      const refused = await ask(query);
      expect(refused.status).toBe(400);
      expect(refused.headers.get("cache-control")).toContain("no-store");
      expect((await refused.json()).error.code).toBe("document_preview_page_invalid");
    }
  });

  it("answers nothing without a session", async () => {
    const fixture = await createIntegrationFixture("document-preview-anonymous");
    const { documentId } = await uploadSyntheticDocument(fixture);

    const response = await callRoute(previewDocument, {
      url: `http://127.0.0.1:3000/api/documents/${documentId}/preview`,
      params: documentContext(documentId),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});

describe("document download and preview over HTTP verify the stored object (#1571)", () => {
  const downloadUrlOf = (documentId: string) => `http://127.0.0.1:3000/api/documents/${documentId}/download`;

  async function objectFileOf(documentId: string): Promise<string> {
    const [crypto] = await getDb().select({ storageKey: documentCrypto.storageKey }).from(documentCrypto).where(eq(documentCrypto.documentId, documentId));
    const key = crypto!.storageKey;
    return join(getDocumentConfig().storageRoot, "objects", key.slice(0, 2), key.slice(2, 4), `${key}.bin`);
  }

  async function flipStoredByte(documentId: string, position: number | "last"): Promise<void> {
    const path = await objectFileOf(documentId);
    const bytes = await readFile(path);
    bytes[position === "last" ? bytes.length - 1 : position] ^= 0xff;
    await writeFile(path, bytes);
  }

  async function downloadAudits(documentId: string): Promise<number> {
    return (await getDb().select({ id: auditLog.id }).from(auditLog)
      .where(and(eq(auditLog.entityId, documentId), eq(auditLog.action, "document_downloaded")))).length;
  }

  it("downloads a PDF at the size limit byte for byte, with today's headers and Content-Length, auditing it once before the body is read", async () => {
    const fixture = await createIntegrationFixture("document-download-limit");
    const bytes = paddedPdfOfSize(getDocumentConfig().maxBytes);
    const { session, documentId } = await uploadSyntheticDocument(fixture, bytes);

    const response = await callRouteForSession(downloadDocument, session, { url: downloadUrlOf(documentId), params: documentContext(documentId) });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe(String(bytes.length));
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-disposition")).toContain("attachment;");
    expect(response.headers.get("content-disposition")).toContain("synthetic-policy.pdf");
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await downloadAudits(documentId), "audited after the check, before the body is read").toBe(1);

    expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
    expect(await downloadAudits(documentId)).toBe(1);
  }, 120_000);

  it("serves the download through the two-pass stream, never unsealing the plaintext into one buffer, and still delivers it whole", async () => {
    const fixture = await createIntegrationFixture("document-download-streamed");
    const { session, documentId } = await uploadSyntheticDocument(fixture, paddedPdfOfSize(3 * 1_048_576 + 5));
    const streamed = vi.spyOn(LocalDocumentStorage.prototype, "streamVerifiedPlaintext");
    const whole = vi.spyOn(LocalDocumentStorage.prototype, "unsealIntoBuffer");
    try {
      const response = await callRouteForSession(downloadDocument, session, { url: downloadUrlOf(documentId), params: documentContext(documentId) });

      expect(response.status).toBe(200);
      expect(Buffer.from(await response.arrayBuffer()).equals(paddedPdfOfSize(3 * 1_048_576 + 5))).toBe(true);
      expect(streamed).toHaveBeenCalledTimes(1);
      expect(whole).not.toHaveBeenCalled();
    } finally {
      streamed.mockRestore();
      whole.mockRestore();
    }
  });

  it.each([["the first byte", 0], ["the last byte", "last"]] as const)("answers a tampered object (%s) with 503 document_integrity_failed, an error body that carries none of the document, and no download audit", async (_label, position) => {
    const fixture = await createIntegrationFixture("document-download-tampered");
    const { session, documentId } = await uploadSyntheticDocument(fixture);
    await flipStoredByte(documentId, position);

    const response = await callRouteForSession(downloadDocument, session, { url: downloadUrlOf(documentId), params: documentContext(documentId) });

    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("content-disposition")).toBeNull();
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({ error: { code: "document_integrity_failed" } });
    expect(text).not.toContain("%PDF");
    expect(text.length).toBeLessThan(500);
    expect(await downloadAudits(documentId)).toBe(0);
  });

  it("answers a tampered stored object's page-one preview with 503 document_integrity_failed, not a picture, and still previews an intact one", async () => {
    const fixture = await createIntegrationFixture("document-preview-tampered");
    const intact = await uploadSyntheticDocument(fixture);
    const tampered = await uploadSyntheticDocument(fixture);
    await flipStoredByte(tampered.documentId, 5);
    const preview = (documentId: string) => callRouteForSession(previewDocument, intact.session, {
      url: `http://127.0.0.1:3000/api/documents/${documentId}/preview`,
      params: documentContext(documentId),
    });

    const refused = await preview(tampered.documentId);
    expect(refused.status).toBe(503);
    expect(JSON.parse(await refused.text())).toMatchObject({ error: { code: "document_integrity_failed" } });
    expect((await preview(intact.documentId)).status).toBe(200);
  });

  describe("every way a stored document fails to open under its key is an integrity failure; a missing object is unavailable (A-F1, X-F2)", () => {
    async function contentAudits(documentId: string): Promise<number> {
      const rows = await getDb().select({ action: auditLog.action }).from(auditLog).where(eq(auditLog.entityId, documentId));
      return rows.filter((row) => row.action === "document_downloaded" || row.action === "document_previewed").length;
    }

    async function downloadError(session: Awaited<ReturnType<typeof uploadSyntheticDocument>>["session"], documentId: string) {
      const response = await callRouteForSession(downloadDocument, session, { url: downloadUrlOf(documentId), params: documentContext(documentId) });
      return { status: response.status, body: await response.json() as { error?: { code?: string } } };
    }

    it("answers a flipped byte in the wrapped data key with 503 document_integrity_failed and no audit row", async () => {
      const fixture = await createIntegrationFixture("document-download-wrapped-dek");
      const { session, documentId } = await uploadSyntheticDocument(fixture);
      const [row] = await getDb().select({ wrappedDek: documentCrypto.wrappedDek }).from(documentCrypto).where(eq(documentCrypto.documentId, documentId));
      const wrapped = Buffer.from(row!.wrappedDek, "base64url");
      wrapped[0] ^= 0x01;
      await getDb().update(documentCrypto).set({ wrappedDek: wrapped.toString("base64url") }).where(eq(documentCrypto.documentId, documentId));

      const answer = await downloadError(session, documentId);

      expect(answer.status).toBe(503);
      expect(answer.body.error?.code).toBe("document_integrity_failed");
      expect(await contentAudits(documentId)).toBe(0);
    });

    it("answers a content IV of the wrong length with 503 document_integrity_failed and no audit row", async () => {
      const fixture = await createIntegrationFixture("document-download-content-iv");
      const { session, documentId } = await uploadSyntheticDocument(fixture);
      await getDb().update(documentCrypto).set({ contentIv: Buffer.alloc(13, 7).toString("base64url") }).where(eq(documentCrypto.documentId, documentId));

      const answer = await downloadError(session, documentId);

      expect(answer.status).toBe(503);
      expect(answer.body.error?.code).toBe("document_integrity_failed");
      expect(await contentAudits(documentId)).toBe(0);
    });

    it("answers a truncated object with 503 document_integrity_failed from the streamed download and from the page preview read, and audits neither", async () => {
      const fixture = await createIntegrationFixture("document-download-truncated");
      const { documentId } = await uploadSyntheticDocument(fixture);
      const path = await objectFileOf(documentId);
      await truncate(path, (await readFile(path)).length - 7);

      await expect(openDocumentDownload(fixture.users.member.id, documentId)).rejects.toMatchObject({ code: "document_integrity_failed", status: 503 });
      await expect(readDocumentDownload(fixture.users.member.id, documentId, "document_previewed")).rejects.toMatchObject({ code: "document_integrity_failed", status: 503 });
      expect(await contentAudits(documentId)).toBe(0);
    });

    it("answers a deleted object with 503 document_unavailable (a real I/O fault stays unavailable) and no audit row", async () => {
      const fixture = await createIntegrationFixture("document-download-object-missing");
      const { session, documentId } = await uploadSyntheticDocument(fixture);
      await rm(await objectFileOf(documentId));

      const answer = await downloadError(session, documentId);

      expect(answer.status).toBe(503);
      expect(answer.body.error?.code).toBe("document_unavailable");
      expect(await contentAudits(documentId)).toBe(0);
    });
  });
});
