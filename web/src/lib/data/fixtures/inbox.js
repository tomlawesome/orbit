/**
 * The review inbox's fixture receipts (#463, ORBIT_FIXTURES only) — the same
 * mail the #452 mockups drew, in the shape `GET /api/imap-inbox` answers.
 *
 * One truth, two screens (#454 closed by this): home's "Suggested from your
 * documents" group and its dial ring derive from the approvable receipt here,
 * not from a parallel synthetic suggestion — so the sky and the inbox can
 * never disagree about what the relay caught.
 *
 * `attachments` names every held file since #467, in the shape
 * `GET /api/imap-inbox` actually answers (id, ordinal, displayName,
 * mediaType, sizeBytes, scanState); a receipt with none yet named degrades
 * to the count-based wording — the relay.js precedent (#410).
 *
 * Times are pinned against the fixture's noon (2026-08-13T12:00:00Z): caught
 * 11 Aug = 2d ago, burns up 25 Sep = in 43d, the waiting arrival = 4m ago.
 *
 * `metadataStatus` is undefined on every receipt, as the engine leaves it for
 * a draft it could read: JSON drops the key.
 * @type {import("orbit/lib/contract").InboxAnswer}
 */
export const INBOX_FIXTURE = {
  receipts: [
    {
      id: "r-insurance",
      status: "pending_review",
      householdId: null,
      draftVersion: 1,
      receivedAt: "2026-08-11T09:24:00.000Z",
      expiresAt: "2026-09-25T12:00:00.000Z",
      attachmentCount: 1,
      classification: "ready",
      canApprove: true,
      canDiscard: true,
      message: "Ready for your review.",
      reason: "unknown",
      needsSenderCheck: false,
      senderDaysLeft: null,
      metadataStatus: undefined,
      proposal: {
        title: "Home insurance renewal",
        provider: "Harbour Mutual",
        costMinor: 40000,
        currency: "GBP",
        dueDate: "2026-10-03",
        scheduleKind: "renewal",
        recurrenceMonths: 12,
      },
      fieldEvidence: {
        title: { source: "parser", confidence: "high" },
        provider: { source: "parser", confidence: "high" },
        dueDate: { source: "parser", confidence: "high" },
        costMinor: { source: "parser", confidence: "low" },
      },
      attachments: [{
        id: "a-insurance-1", ordinal: 1, displayName: "policy-schedule.pdf",
        mediaType: "application/pdf", sizeBytes: 831488, scanState: "clean",
      }],
    },
    {
      id: "r-reading",
      status: "processing",
      householdId: null,
      draftVersion: 1,
      receivedAt: "2026-08-13T11:56:00.000Z",
      expiresAt: "2026-09-27T12:00:00.000Z",
      attachmentCount: 1,
      classification: "waiting",
      canApprove: false,
      canDiscard: false,
      message: "Orbit is reading its document — it will appear for review when it’s done",
      reason: "unknown",
      needsSenderCheck: false,
      senderDaysLeft: null,
      metadataStatus: undefined,
      attachments: [],
      proposal: {},
      fieldEvidence: {},
    },
    /* Its reason and message are the approved picture's: the engine never sends
       "too_large" without a failureCode, nor these words (#2147). */
    {
      id: "r-scan-only",
      status: "failed",
      householdId: null,
      draftVersion: 1,
      receivedAt: "2026-08-09T16:02:00.000Z",
      expiresAt: "2026-09-23T12:00:00.000Z",
      attachmentCount: 1,
      classification: "unavailable",
      canApprove: false,
      canDiscard: false,
      message:
        "Its attachment was larger than Orbit can store. You can add the item yourself and attach the file from Documents.",
      reason: "too_large",
      needsSenderCheck: false,
      senderDaysLeft: null,
      metadataStatus: undefined,
      attachments: [],
      proposal: {},
      fieldEvidence: {},
    },
    {
      id: "r-no-document",
      status: "failed",
      householdId: null,
      draftVersion: 1,
      receivedAt: "2026-08-06T08:41:00.000Z",
      expiresAt: "2026-09-20T12:00:00.000Z",
      attachmentCount: 0,
      classification: "unavailable",
      canApprove: false,
      canDiscard: true,
      message: "no PDF attached",
      failureCode: "no_supported_pdf",
      reason: "no_document",
      needsSenderCheck: false,
      senderDaysLeft: null,
      metadataStatus: undefined,
      attachments: [],
      proposal: {},
      fieldEvidence: {},
    },
  ],
  households: [],
  /**
   * The Filed lane (§14, #472): every item the relay has ever fed into the
   * orbit, in the engine's own shape (MailFiledItem in
   * src/server/mail-in/imap-inbox.ts). The source document may since have
   * been renamed or removed from the item — the filed row remembers the mail,
   * the item carries today's documents.
   * `itemId` points at real workspace-fixture items so a tap opens them.
   */
  filed: [
    {
      itemId: "i-mot", householdId: "hh-harlow-1", title: "Car MOT — Volvo V60", itemStatus: "active",
      documentName: "mot-reminder.pdf", documentCount: 1, filedAt: "2025-08-30T12:00:00.000Z",
    },
    {
      itemId: "i-svc", householdId: "hh-harlow-1", title: "Car full service", itemStatus: "active",
      documentName: "service-invoice-2026.pdf", documentCount: 1, filedAt: "2026-06-12T12:00:00.000Z",
    },
  ],
};
