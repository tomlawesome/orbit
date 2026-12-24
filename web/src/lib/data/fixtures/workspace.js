/**
 * The sample workspace, in the exact shape `GET /api/workspace` answers
 * (src/lib/workspace.ts householdWorkspaceSchema) — plus the session and
 * per-item documents payloads their routes answer.
 *
 * This replaces the old per-screen view fixtures (#451): the fidelity gate's
 * fixture routes serve THESE as JSON and the very same transform code
 * (chart.js, the seam) renders them, so the gate proves the live path, not a
 * parallel one.
 *
 * Household ids are invented but not arbitrary: a household's sky bearing is
 * a pure function of its id (chart.js, CON-13), and these ids were chosen so
 * the sample sky matches the ratified design's scatter. Real households get
 * uniformly scattered bearings the same way — theirs simply aren't curated.
 *
 * Dates are relative to DESIGN_TODAY (2026-08-13), the date every mockup was
 * drawn against.
 */

/** @type {import("orbit/lib/contract").SessionAnswer} */
export const SESSION_FIXTURE = {
  authenticated: true,
  csrfToken: "fixture-csrf-token",
  /* The fields the engine always sends, at the schema's defaults (preferences.ts,
     the users table), which are also what the screens read a missing one as (#2145). */
  user: {
    id: "u-fixture", displayName: "Ned Harlow", email: "ned@harlow.example", firstWarningDays: 14,
    emailVerified: false, avatarUrl: null, isInstanceAdmin: false, themeId: "afterdark", textSize: "comfortable",
    emailNotifications: true, pushNotifications: true, labelDays: 30, skyDriver: "due", planetSize: "cost",
    importanceOfferDismissed: false, recoveryBundleWarningDismissedAt: null,
  },
  activeHouseholdId: null,
  expiresAt: "2026-09-12T12:00:00.000Z",
  hasHousehold: true,
  /* The engine's own numbers as the session payload carries them (#1336), at
     their default values: the archive file ceiling is the household quota
     (5 GiB) plus the manifest cap, sealed (maxArchiveFileBytes, #1390). */
  limits: { archiveFileBytes: 5_435_900_992, passphraseMin: 12, passphraseMax: 256 },
  retention: { documentDays: 30, recoveryDays: 30, receiptDays: 45 },
};

/**
 * The primary household's sections, in the engine's own shape
 * (workspaceSectionSchema: id, name, icon, accent, visible).
 *
 * Exactly the four approved defaults (`defaultSections`, src/lib/domain.ts),
 * each wearing its icon and accent: Home, Vehicles, Devices, Services (#1769).
 * A test that needs more (an empty, removable section, or two sections that
 * share a colour) adds it in its own setup, as a household that added one.
 * @type {import("orbit/lib/contract").WorkspaceSection[]}
 */
const HARLOW_SECTIONS = [
  { id: "s-home", name: "Home", icon: "home", accent: "sage", visible: true },
  { id: "s-vehicles", name: "Vehicles", icon: "vehicle", accent: "blue", visible: true },
  { id: "s-devices", name: "Devices", icon: "device", accent: "sand", visible: true },
  { id: "s-services", name: "Services", icon: "service", accent: "plum", visible: true },
];

/**
 * The primary household's items — the manifest and dial of the design.
 * @type {import("orbit/lib/contract").WorkspaceItem[]}
 */
const HARLOW_ITEMS = [
  {
    id: "i-gutter", title: "Gutter clearing", sectionId: "s-home", status: "active", importance: "high",
    subtype: "service", scheduleKind: "service",
    costMinor: 15000, currency: "GBP", dueDate: "2026-07-28",
    recurrenceMonths: 12, reminderDays: [14, 3],
    version: 3, updatedAt: "2026-07-01T09:00:00.000Z",
  },
  {
    id: "i-mot", title: "Car MOT — Volvo V60", sectionId: "s-vehicles", status: "active", importance: "high",
    subtype: "inspection", scheduleKind: "service",
    costMinor: 5485, currency: "GBP", dueDate: "2026-08-29", documentCount: 2,
    recurrenceMonths: 12, reminderDays: [21, 7],
    version: 5, updatedAt: "2026-06-12T10:30:00.000Z",
  },
  {
    id: "i-boiler", title: "Boiler service", sectionId: "s-home", status: "active", importance: "normal",
    subtype: "service", scheduleKind: "service", provider: "British Gas",
    costMinor: 12000, currency: "GBP", dueDate: "2026-09-04",
    recurrenceMonths: 12, reminderDays: [14],
    version: 2, updatedAt: "2026-05-20T16:00:00.000Z",
  },
  {
    id: "i-chimney", title: "Chimney sweep", sectionId: "s-home", status: "active", importance: "low",
    subtype: "service", scheduleKind: "service",
    costMinor: 9000, currency: "GBP", dueDate: "2026-10-13",
    recurrenceMonths: 12, reminderDays: [14],
    version: 1, updatedAt: "2026-04-02T11:00:00.000Z",
  },
  {
    id: "i-smoke", title: "Smoke alarm batteries", sectionId: "s-devices", status: "active", importance: "low",
    subtype: "service", scheduleKind: "service",
    costMinor: 1200, currency: "GBP", dueDate: "2026-12-13",
    recurrenceMonths: 6, reminderDays: [7],
    version: 4, updatedAt: "2026-06-13T08:00:00.000Z",
  },
  {
    id: "i-svc", title: "Car full service", sectionId: "s-vehicles", status: "active", importance: null,
    subtype: "service", scheduleKind: "service",
    costMinor: 30000, currency: "GBP", dueDate: "2027-01-21", documentCount: 2,
    recurrenceMonths: 12, reminderDays: [21],
    version: 2, updatedAt: "2026-06-12T10:35:00.000Z",
  },
  /* #1460: the dearest body the size curve draws (50,000 pounds a year, its
     ceiling). It carries a document, so it rides the pocket dial, and falls
     100 days out, well clear of the other pocket bodies. As one more star it
     moves Harlow Home's room layout slightly, as do the smaller halos. */
  {
    id: "i-roof", title: "Roof replacement", sectionId: "s-home", status: "active", importance: "high",
    subtype: "service", scheduleKind: "service",
    costMinor: 5000000, currency: "GBP", dueDate: "2026-11-21", documentCount: 1,
    recurrenceMonths: 12, reminderDays: [30],
    version: 1, updatedAt: "2026-06-14T09:00:00.000Z",
  },
];

/** Distant constellations, named: the id scheme and the due dates are
 * load-bearing (home's constellation dots hash the ids and band the dates),
 * so #461 gave these items their words without moving either. */
/**
 * @param {string} prefix
 * @param {[string, string, string, number, string?][]} specs  title, section, due date, cost, and a subtype other than "service"
 * @returns {import("orbit/lib/contract").WorkspaceItem[]}
 */
function distantItems(prefix, specs) {
  return specs.map(([title, sectionId, dueDate, costMinor, subtype = "service"], index) => ({
    id: `${prefix}-${index}`, title, sectionId,
    status: "active", subtype, scheduleKind: "service",
    costMinor, currency: "GBP",
    dueDate, recurrenceMonths: 12, reminderDays: [14],
    version: 1, updatedAt: "2026-06-01T00:00:00.000Z",
  }));
}

/** Not an API field, so not in WORKSPACE_FIXTURE: pins chart arithmetic to
 * the mockups' own date so the fidelity gate is deterministic. The fixture
 * routes send it beside the workspace in the answer's envelope, the seam
 * (readWorkspace) puts it back on the workspace it hands the screens, and it
 * ignores it on live data, which never has one (#1357). */
export const WORKSPACE_FIXTURE_TODAY = "2026-08-13";

/**
 * What the engine would send, checked against workspaceSchema by contract.test
 * (#1357), except each household's `today`, which the schema leaves optional:
 * WORKSPACE_FIXTURE_TODAY above stands in for it. Suggestions are no field of it: the suggestion row
 * and its dial ring derive from the review inbox's own receipts
 * (fixtures/inbox.js via /api/imap-inbox, #454).
 * @type {import("orbit/lib/contract").Workspace}
 */
export const WORKSPACE_FIXTURE = {
  /* The engine's WORKSPACE_VERSION (src/lib/workspace.ts). Written out, not
     imported: browser code may not import the engine (ADR-0034), and
     workspaceSchema's z.literal makes the contract test fail if they part. */
  version: 1,
  activeHouseholdId: "hh-harlow-1",
  householdLanding: "active",
  recoverableHouseholds: [],
  visibleHouseholds: [],
  households: [
    {
      id: "hh-harlow-1", name: "Harlow Home", timezone: "Europe/London",
      currency: "GBP", memberCount: 2, canManage: true, onboardingComplete: true,
      importInProgress: false, readNotificationIds: [], dismissedNotificationIds: [],
      sections: HARLOW_SECTIONS, items: HARLOW_ITEMS, activities: [],
    },
    {
      id: "hh-seaside-4551", name: "Seaside Cottage", timezone: "Europe/London",
      currency: "GBP", memberCount: 3, canManage: false, onboardingComplete: true,
      importInProgress: false, readNotificationIds: [], dismissedNotificationIds: [],
      sections: [
        { id: "s-home", name: "Home", icon: "home", accent: "sage", visible: true },
        { id: "s-outside", name: "Outside", icon: "service", accent: "plum", visible: true },
      ],
      items: distantItems("i-seaside", [
        ["Septic tank empty", "s-outside", "2026-08-20", 21000],
        ["Chimney sweep — Seaside", "s-home", "2027-03-01", 9000],
        ["Deck re-oiling", "s-outside", "2027-06-15", 13000],
      ]),
      activities: [],
    },
    {
      id: "hh-mumdad-2480", name: "Mum & Dad’s", timezone: "Europe/London",
      currency: "GBP", memberCount: 2, canManage: false, onboardingComplete: true,
      importInProgress: false, readNotificationIds: [], dismissedNotificationIds: [],
      sections: [
        { id: "s-home", name: "Home", icon: "home", accent: "sage", visible: true },
        { id: "s-devices", name: "Devices", icon: "device", accent: "sand", visible: true },
      ],
      items: distantItems("i-mumdad", [
        ["Stairlift service", "s-devices", "2027-01-10", 14000],
        ["Boiler service — Mum & Dad’s", "s-home", "2027-04-20", 11000],
      ]),
      activities: [],
    },
    {
      id: "hh-narrow-15033", name: "The Narrowboat", timezone: "Europe/London",
      currency: "GBP", memberCount: 1, canManage: false, onboardingComplete: true,
      importInProgress: false, readNotificationIds: [], dismissedNotificationIds: [],
      sections: [
        { id: "s-boat", name: "Boat", icon: "vehicle", accent: "blue", visible: true },
        { id: "s-cert", name: "Certification", icon: "calendar", accent: "coral", visible: true },
      ],
      items: distantItems("i-narrow", [
        ["Hull blacking", "s-boat", "2026-12-11", 55000],
        ["Boat Safety Scheme examination", "s-cert", "2026-09-27", 18000, "inspection"],
      ]),
      activities: [],
    },
    {
      id: "hh-grans-1307", name: "Gran’s Flat", timezone: "Europe/London",
      currency: "GBP", memberCount: 2, canManage: false, onboardingComplete: true,
      importInProgress: false, readNotificationIds: [], dismissedNotificationIds: [],
      sections: [{ id: "s-home", name: "Home", icon: "home", accent: "sage", visible: true }],
      items: distantItems("i-grans", [
        ["Boiler service — Gran’s", "s-home", "2026-08-23", 9500],
        ["Gas safety certificate", "s-home", "2027-05-30", 8500],
      ]),
      activities: [],
    },
  ],
};

/**
 * Harlow Home as a member who is not its importer sees it while its owner
 * brings an archive in (#1316, #1611): closed (`importInProgress`). The real
 * server sends such a member the household with no sections and no items
 * (tests/integration/household-access-gate.test.ts); this fixture DOES carry
 * the sample's, so that the rig's "shows none of it" check can fail: the screen
 * has to withhold what it was handed, and a screen that drew it anyway shows
 * the Car MOT and fails. Not in WORKSPACE_FIXTURE: the sample is what every
 * pixel screen is measured against. A browser that asks for the `import-closed`
 * scene (web/src/lib/server/fixture-scenes.js) has it in Harlow Home's place.
 * @type {import("orbit/lib/contract").Household}
 */
export const IMPORT_CLOSED_HOUSEHOLD_FIXTURE = {
  id: "hh-harlow-1", name: "Harlow Home", timezone: "Europe/London",
  currency: "GBP", memberCount: 2, canManage: false, onboardingComplete: true,
  importInProgress: true, readNotificationIds: [], dismissedNotificationIds: [],
  sections: HARLOW_SECTIONS, items: HARLOW_ITEMS, activities: [],
};

/**
 * An archived item and its one paper, for the rig's archived-drawer check
 * (#1609): opened by its address, `/home?item=i-archived`. Not in
 * WORKSPACE_FIXTURE: the unarchived sample is what every pixel screen, the
 * inbox's papers and the sections' counts are measured against. A browser that
 * asks for the `archived-item` scene (web/src/lib/server/fixture-scenes.js)
 * has them added to Harlow Home.
 * @type {import("orbit/lib/contract").WorkspaceItem}
 */
export const ARCHIVED_ITEM_FIXTURE = {
  id: "i-archived", title: "Washing machine warranty", sectionId: "s-devices", status: "archived",
  subtype: "document", currency: "GBP", documentCount: 1,
  version: 2, updatedAt: "2026-05-02T09:00:00.000Z",
};

/**
 * The archived item's paper, in the shape DOCUMENTS_FIXTURE holds.
 * @type {import("orbit/lib/contract").ItemDocumentSummary[]}
 */
export const ARCHIVED_DOCUMENTS_FIXTURE = [
  {
    id: "d-archived-proving", itemId: "i-archived", displayName: "archived-proving.pdf",
    mediaType: "application/pdf", sizeBytes: 61440, lifecycle: "available",
    scanStatus: "clean", availableAt: "2026-05-02T09:00:00.000Z",
    deleteAfter: null, ready: true, failureCode: null, recoverable: false,
    recoveryExpiresAt: null, recoveryStatus: null, pageCount: null, scanHeld: false,
  },
];

/**
 * Per-item documents, in the ItemDocumentSummary shape
 * `GET /api/households/{householdId}/items/{itemId}/documents` answers
 * (src/server/document-repository.ts). Sizes and dates are chosen so the
 * client-side meta formatting reproduces the design's strings exactly
 * ("added 12 Jun · 240 KB").
 * @type {Record<string, import("orbit/lib/contract").ItemDocumentSummary[]>}
 */
export const DOCUMENTS_FIXTURE = {
  "i-mot": [
    {
      id: "d-mot-cert", itemId: "i-mot", displayName: "MOT certificate 2025",
      mediaType: "application/pdf", sizeBytes: 245760, lifecycle: "available",
      scanStatus: "clean", availableAt: "2026-06-12T10:30:00.000Z",
      deleteAfter: null, ready: true, failureCode: null, recoverable: false,
      recoveryExpiresAt: null, recoveryStatus: null, pageCount: null, scanHeld: false,
    },
    {
      id: "d-mot-history", itemId: "i-mot", displayName: "Service history",
      mediaType: "application/pdf", sizeBytes: 90112, lifecycle: "available",
      scanStatus: "clean", availableAt: "2026-06-12T10:31:00.000Z",
      deleteAfter: null, ready: true, failureCode: null, recoverable: false,
      recoveryExpiresAt: null, recoveryStatus: null, pageCount: null, scanHeld: false,
    },
  ],
  "i-svc": [
    {
      id: "d-svc-invoice", itemId: "i-svc", displayName: "service-invoice-2026.pdf",
      mediaType: "application/pdf", sizeBytes: 245760, lifecycle: "available",
      scanStatus: "clean", availableAt: "2026-06-12T10:35:00.000Z",
      deleteAfter: null, ready: true, failureCode: null, recoverable: false,
      recoveryExpiresAt: null, recoveryStatus: null, pageCount: null, scanHeld: false,
    },
    {
      id: "d-svc-checklist", itemId: "i-svc", displayName: "service-checklist.pdf",
      mediaType: "application/pdf", sizeBytes: 90112, lifecycle: "available",
      scanStatus: "clean", availableAt: "2026-06-12T10:36:00.000Z",
      deleteAfter: null, ready: true, failureCode: null, recoverable: false,
      recoveryExpiresAt: null, recoveryStatus: null, pageCount: null, scanHeld: false,
    },
  ],
};

/**
 * More papers on item i-svc for the rig's document-preview tests (#1610),
 * kept apart from DOCUMENTS_FIXTURE so the archive's own tallies over that
 * list (tests/unit/v19-inbox.test.mjs) stay what they were. The documents
 * route lists them after the item's own, and the content routes find them by
 * id. Fake files with fake names, never real content.
 *
 *   d-svc-three-page  "three-page-proving.pdf": available, clean, ready, three
 *                     pages (PROVING_PAGE_COUNTS), so the reader and the card
 *                     have a page to turn to.
 *   d-svc-removed     "removed-proving.pdf": pending_deletion, kept 30 days
 *                     from the removal, so its card holds still with its
 *                     "Removed" line and Restore.
 *   d-svc-held        "held-proving.pdf" (#1419): scanning, not ready, and
 *                     held while the virus scanner is down (`scanHeld`), so
 *                     its row says `waiting` and its card the held line.
 * @type {Record<string, import("orbit/lib/contract").ItemDocumentSummary[]>}
 */
export const PROVING_DOCUMENTS_FIXTURE = {
  "i-svc": [
    {
      id: "d-svc-three-page", itemId: "i-svc", displayName: "three-page-proving.pdf",
      mediaType: "application/pdf", sizeBytes: 131072, lifecycle: "available",
      scanStatus: "clean", availableAt: "2026-06-12T10:37:00.000Z",
      deleteAfter: null, ready: true, failureCode: null, recoverable: false,
      recoveryExpiresAt: null, recoveryStatus: null, pageCount: 3, scanHeld: false,
    },
    {
      id: "d-svc-removed", itemId: "i-svc", displayName: "removed-proving.pdf",
      mediaType: "application/pdf", sizeBytes: 65536, lifecycle: "pending_deletion",
      scanStatus: "clean", availableAt: "2026-06-12T10:38:00.000Z",
      deleteAfter: "2026-09-11T09:00:00.000Z", ready: true, failureCode: null, recoverable: false,
      recoveryExpiresAt: null, recoveryStatus: null, pageCount: null, scanHeld: false,
    },
    {
      id: "d-svc-held", itemId: "i-svc", displayName: "held-proving.pdf",
      mediaType: "application/pdf", sizeBytes: 49152, lifecycle: "scanning",
      /* availableAt is null, as the server sends it until a paper is available. */
      scanStatus: "error", availableAt: null,
      deleteAfter: null, ready: false, scanHeld: true, failureCode: "scanner_unavailable", recoverable: true,
      recoveryExpiresAt: "2026-06-13T10:39:00.000Z", recoveryStatus: "retrying", pageCount: null,
    },
  ],
};

/**
 * How many pages the fixture preview route says a document has (its
 * `X-Orbit-Page-Count`); a document not named here is one page.
 * @type {Record<string, number>}
 */
export const PROVING_PAGE_COUNTS = { "d-svc-three-page": 3 };
