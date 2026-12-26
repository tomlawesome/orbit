/* The fixture answers for routes the engine serves (#1326, ADR-0035 D).
 *
 * The engine ships no fixture data. Under the test harness hooks.server.js
 * passes `harness` to the engine's mount, which asks it after matching the
 * route and before the key gate, and runs the real handler when it has no
 * answer.
 */
import { json } from "@sveltejs/kit";

import { ABOUT_FIXTURE } from "$lib/data/fixtures/about.js";
import {
  ADMIN_DOCUMENT_HEALTH_FIXTURE,
  ADMIN_HEALTH_FIXTURE,
  ADMIN_RECOVERY_BUNDLE_FIXTURE,
  ADMIN_ROTATION_FIXTURE,
  ADMIN_USERS_FIXTURE,
} from "$lib/data/fixtures/admin.js";
import { INVITATIONS_FIXTURE, MEMBERS_FIXTURE } from "$lib/data/fixtures/household.js";
import { INBOX_FIXTURE } from "$lib/data/fixtures/inbox.js";
import { RELAY_FIXTURE } from "$lib/data/fixtures/relay.js";
import { REMINDERS_FIXTURE, SENT_LATELY_FIXTURE } from "$lib/data/fixtures/settings.js";
import { SYSTEM_STATUS_FIXTURE } from "$lib/data/fixtures/system-status.js";
import { SESSION_FIXTURE, WORKSPACE_FIXTURE, WORKSPACE_FIXTURE_TODAY } from "$lib/data/fixtures/workspace.js";

/** @typedef {import("orbit/lib/contract").ApiEvent} ApiEvent */

const NO_STORE = { headers: { "cache-control": "no-store" } };

const MIB = 1_048_576;

/* The three limits answer "the defaults, never changed", with the engine's own
   bounds. Those modules are loaded when the fixture is asked for, never with
   this file: hooks.server.js loads it in every deployment. */
async function archiveStorage() {
  const {
    ARCHIVE_KEEP_PER_HOUSEHOLD_DEFAULT,
    ARCHIVE_KEEP_PER_HOUSEHOLD_MAX,
    ARCHIVE_KEEP_PER_HOUSEHOLD_MIN,
    ARCHIVE_RETENTION_HOURS_DEFAULT,
    ARCHIVE_RETENTION_HOURS_MAX,
    ARCHIVE_RETENTION_HOURS_MIN,
    ARCHIVE_TOTAL_GIB_MAX,
    ARCHIVE_TOTAL_GIB_MIN,
    archiveTotalBytesDefault,
  } = await import("orbit/server/archive-retention");
  const totalBytes = archiveTotalBytesDefault();
  const triple = { retentionHours: ARCHIVE_RETENTION_HOURS_DEFAULT, keepPerHousehold: ARCHIVE_KEEP_PER_HOUSEHOLD_DEFAULT, maxTotalBytes: totalBytes };
  return json(
    {
      archiveStorage: {
        ...triple,
        defaults: triple,
        overrides: { retentionHours: null, keepPerHousehold: null, maxTotalBytes: null },
        bounds: {
          retentionHours: [ARCHIVE_RETENTION_HOURS_MIN, ARCHIVE_RETENTION_HOURS_MAX],
          keepPerHousehold: [ARCHIVE_KEEP_PER_HOUSEHOLD_MIN, ARCHIVE_KEEP_PER_HOUSEHOLD_MAX],
          maxTotalGigabytes: [ARCHIVE_TOTAL_GIB_MIN, ARCHIVE_TOTAL_GIB_MAX],
        },
        version: 1,
        updatedAt: "2026-08-13T12:00:00.000Z",
      },
    },
    NO_STORE,
  );
}

async function mailLimit() {
  const { MAIL_LIMIT_MAX_MEGABYTES, MAIL_LIMIT_MIN_MEGABYTES } = await import("orbit/server/mail-limit");
  return json(
    {
      mailLimit: {
        maxBytes: 25 * MIB,
        defaultBytes: 25 * MIB,
        overrideBytes: null,
        minBytes: MAIL_LIMIT_MIN_MEGABYTES * MIB,
        ceilingBytes: MAIL_LIMIT_MAX_MEGABYTES * MIB,
        version: 1,
        updatedAt: "2026-08-13T12:00:00.000Z",
      },
    },
    NO_STORE,
  );
}

async function uploadLimit() {
  const { UPLOAD_LIMIT_MAX_MEGABYTES, UPLOAD_LIMIT_MIN_MEGABYTES } = await import("orbit/server/upload-limit");
  return json(
    {
      uploadLimit: {
        maxBytes: 50 * MIB,
        defaultBytes: 50 * MIB,
        overrideBytes: null,
        minBytes: UPLOAD_LIMIT_MIN_MEGABYTES * MIB,
        ceilingBytes: UPLOAD_LIMIT_MAX_MEGABYTES * MIB,
        version: 1,
        updatedAt: "2026-08-13T12:00:00.000Z",
      },
    },
    NO_STORE,
  );
}

/* The session, household-data and document fixtures below load what reaches
   the engine when they are asked for, for the same reason: fixture-scenes.js, preview-response.js and
   document-content-fixture.js import engine modules themselves. */

/** @param {ApiEvent} event */
async function session({ cookies }) {
  const { importanceOfferDismissedOf, labelDaysOf, planetSizeOf, recoveryBundleWarningDismissedAtOf, skyDriverOf } =
    await import("$lib/server/fixture-scenes.js");
  /* #1461, #1462, #1463: the planet-name days, sky driver, planet size and importance-offer dismissal a keep-saves browser last saved. */
  const labelDays = labelDaysOf(cookies);
  const skyDriver = skyDriverOf(cookies);
  const planetSize = planetSizeOf(cookies);
  const importanceOfferDismissed = importanceOfferDismissedOf(cookies);
  const recoveryBundleWarningDismissedAt = recoveryBundleWarningDismissedAtOf(cookies);
  const kept = {
    ...(labelDays == null ? {} : { labelDays }),
    ...(skyDriver == null ? {} : { skyDriver }),
    ...(planetSize == null ? {} : { planetSize }),
    ...(importanceOfferDismissed == null ? {} : { importanceOfferDismissed }),
    ...(recoveryBundleWarningDismissedAt == null ? {} : { recoveryBundleWarningDismissedAt }),
  };
  const answer = Object.keys(kept).length === 0
    ? SESSION_FIXTURE
    : { ...SESSION_FIXTURE, user: { ...SESSION_FIXTURE.user, ...kept } };
  return json(answer, NO_STORE);
}

/* One pending request, in the real route's shape. Caught 2 days before the
   fixture's noon, so a screen reading it says "2d ago" and holds still. */
const FIXTURE_REQUESTS = [
  {
    id: "jr-rob-seaside",
    householdId: "hh-seaside-4551",
    householdName: "Seaside Cottage",
    userId: "u-rob",
    displayName: "Rob Harlow",
    createdAt: "2026-08-11T12:00:00.000Z",
  },
];

/** @param {ApiEvent} event */
async function workspace({ cookies }) {
  const { withScenes } = await import("$lib/server/fixture-scenes.js");
  return json({ workspace: withScenes(WORKSPACE_FIXTURE, cookies), fixtureToday: WORKSPACE_FIXTURE_TODAY }, NO_STORE);
}

/**
 * Answers before the maintenance, session and CSRF checks, which all need a
 * database the fidelity gate does not have (as the pre-attachment document
 * routes do, #1245). A real command persists nothing and returns the fixture
 * workspace. A dry run still parses the command, so the gate sees the
 * engine's own refusals; what only a stored household can say (a snooze
 * against its today, a version) is left to the live engine. A browser that
 * asks by cookie (fixture-scenes.js, #1609) has its item saves held: its
 * own cookie carries them, so no state is shared between tests.
 *
 * @param {ApiEvent} event
 */
async function workspaceCommand(event) {
  const { dryRunOf, verdict, withoutDryRun } = await import("orbit/server/http/dry-run");
  const body = await event.request.json().catch(() => null);
  if (!dryRunOf(body)) {
    const { keepSave, withScenes } = await import("$lib/server/fixture-scenes.js");
    /* A browser that asked for `keep-saves` (fixture-scenes.js) has its item saves held. */
    keepSave(event.cookies, body);
    return json({ workspace: withScenes(WORKSPACE_FIXTURE, event.cookies), fixtureToday: WORKSPACE_FIXTURE_TODAY }, NO_STORE);
  }
  const { parseWorkspaceCommand } = await import("orbit/lib/workspace");
  return verdict(async () => {
    parseWorkspaceCommand(withoutDryRun(body));
  });
}

/**
 * The fixture harness has no database: the same parse, the same 422 for bad
 * input, and the planet-name days kept for a browser that asked for
 * keep-saves (fixture-scenes.js). Nothing is stored for any other.
 *
 * @param {ApiEvent} event
 */
async function savePreferences(event) {
  const { themePreferenceSchema } = await import("orbit/lib/preferences");
  const { keepImportanceOfferDismissed, keepLabelDays, keepPlanetSize, keepRecoveryBundleWarningDismissedAt, keepSkyDriver } =
    await import("$lib/server/fixture-scenes.js");
  const preference = themePreferenceSchema.parse(await event.request.json());
  keepLabelDays(event.cookies, preference.labelDays);
  keepSkyDriver(event.cookies, preference.skyDriver);
  keepPlanetSize(event.cookies, preference.planetSize);
  keepImportanceOfferDismissed(event.cookies, preference.importanceOfferDismissed);
  keepRecoveryBundleWarningDismissedAt(event.cookies, preference.recoveryBundleWarningDismissedAt);
  return json(
    { preference: { theme: preference.theme, textSize: preference.textSize, emailNotifications: preference.emailNotifications, pushNotifications: preference.pushNotifications, labelDays: preference.labelDays, skyDriver: preference.skyDriver, planetSize: preference.planetSize, importanceOfferDismissed: preference.importanceOfferDismissed } },
    NO_STORE,
  );
}

/** @param {ApiEvent} event */
async function stagedAttachmentPreview(event) {
  const { parseDocumentPreviewPage } = await import("orbit/server/documents/preview-page");
  const { placeholderPageSvg } = await import("$lib/server/document-content-fixture.js");
  const { placeholderResponse } = await import("$lib/server/preview-response.js");
  const page = parseDocumentPreviewPage(event.url.searchParams);
  const { receiptId, attachmentId } = event.params;
  const receipt = INBOX_FIXTURE.receipts.find((one) => one.id === receiptId);
  const attachment = receipt?.attachments?.find((one) => one.id === attachmentId);
  if (!attachment) return new Response(null, { status: 404 });
  return placeholderResponse(placeholderPageSvg(attachment.displayName), page);
}

/**
 * #1141: a small generated sample file, as an attachment under its own name,
 * rather than a reach into the (absent) engine.
 *
 * @param {ApiEvent} event
 */
async function documentDownload(event) {
  const { contentDisposition } = await import("orbit/server/http/content-disposition");
  const { placeholderDownloadBytes, requireFixtureDocument } = await import("$lib/server/document-content-fixture.js");
  const doc = requireFixtureDocument(event.params.documentId);
  const body = Uint8Array.from(placeholderDownloadBytes(doc));
  return new Response(body, {
    status: 200,
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Disposition": contentDisposition(doc.displayName),
      "Content-Length": String(body.length),
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type": "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * #1141: with no engine behind ORBIT_FIXTURES=1, this answered every
 * request with a 500 — the item page's reading card then said Orbit
 * could not draw a picture at all, whatever the document. A generated
 * placeholder page keeps the same headers the real route carries.
 *
 * @param {ApiEvent} event
 */
async function documentPreview(event) {
  const { parseDocumentPreviewPage } = await import("orbit/server/documents/preview-page");
  const { fixturePageCount, placeholderPageSvg, requireFixtureDocument } = await import("$lib/server/document-content-fixture.js");
  const { placeholderResponse } = await import("$lib/server/preview-response.js");
  const page = parseDocumentPreviewPage(event.url.searchParams);
  const doc = requireFixtureDocument(event.params.documentId);
  const count = fixturePageCount(doc.id);
  /* #1610: a document the fixture gives several pages says which one it
     drew, so the pages can be told apart. */
  const title = count > 1 ? `${doc.displayName} (page ${page} of ${count})` : doc.displayName;
  return placeholderResponse(placeholderPageSvg(title), page, count);
}

/**
 * #1437: the Add form stages its file at the pick, to learn whether the
 * household already holds it, so the fixture app answers the stage too
 * rather than bouncing a 401 into the login flow. Nothing is kept, and the
 * fixture household holds no file.
 *
 * @param {ApiEvent} event
 */
function stageDocument(event) {
  const filename = event.request.headers.get("x-orbit-filename") ?? "";
  let displayName = filename;
  try { displayName = decodeURIComponent(filename); } catch { /* the header as sent */ }
  return json({
    document: {
      id: event.request.headers.get("x-orbit-document-id") ?? "",
      itemId: event.request.headers.get("x-orbit-item-id"),
      displayName,
      mediaType: event.request.headers.get("content-type") ?? "application/octet-stream",
      sizeBytes: Number(event.request.headers.get("content-length") ?? 0),
      lifecycle: "available",
      scanStatus: "clean",
      availableAt: new Date().toISOString(),
      deleteAfter: null,
      ready: true,
      failureCode: null,
      recoverable: false,
      recoveryExpiresAt: null,
      recoveryStatus: null,
      alreadyHeld: null,
    },
  }, { status: 201, ...NO_STORE });
}

/**
 * No engine behind ORBIT_FIXTURES=1 (#1141's rule): the shape of the
 * answer the engine gives when document reading is off (#1459: no
 * message), so the create form's reading lane (#1245) settles in the
 * fixture harness rather than bouncing a 401 into the login flow. With
 * reading off the engine still offers the file name's title (#1789
 * G8-FR1), so a dropped file named here gets it too.
 *
 * @param {ApiEvent} event
 */
async function inspectDroppedFile(event) {
  return json({
    extracted: false,
    suggestions: await filenameSuggestions(event.request.headers.get("x-orbit-filename")),
    attachmentDisposition: "attachable",
    reason: "supported_structure",
  }, NO_STORE);
}

/**
 * The engine's filename-only answer: the title read from the file's name
 * (buildDocumentSuggestions' first line), none when no usable name was sent.
 * @param {string | null} encodedFilename
 */
async function filenameSuggestions(encodedFilename) {
  if (!encodedFilename) return [];
  const { safeDocumentFilenameTitle } = await import("orbit/server/documents/suggestions");
  try {
    return [{ field: "title", value: safeDocumentFilenameTitle(decodeURIComponent(encodedFilename)), source: "filename", confidence: "high" }];
  } catch {
    return [];
  }
}

/**
 * No engine behind ORBIT_FIXTURES=1 (#1141's rule for the sibling
 * preview routes): a placeholder page in the same NDJSON shape, so the
 * fixture harness's lane lands a sheet rather than a 500. Nothing was
 * scanned, so the first line says so.
 *
 * @param {ApiEvent} event
 */
async function previewDroppedFile(event) {
  const { documentPreviewPageNotFound, parseDocumentPreviewPage } = await import("orbit/server/documents/preview-page");
  const { PREVIEW_STREAM_HEADERS } = await import("orbit/server/http/preview-response");
  const { placeholderPageSvg } = await import("$lib/server/document-content-fixture.js");
  if (parseDocumentPreviewPage(event.url.searchParams) !== 1) throw documentPreviewPageNotFound();
  let name = "document";
  try {
    name = decodeURIComponent(event.request.headers.get("x-orbit-filename") ?? "document");
  } catch {
    /* an undecodable name is still a page */
  }
  const svg = Buffer.from(placeholderPageSvg(name), "utf8").toString("base64");
  const text = `${JSON.stringify({ stage: "scanned", scanned: false })}\n`
    + `${JSON.stringify({ stage: "preview", mediaType: "image/svg+xml", pageCount: 1, bytes: svg })}\n`;
  return new Response(text, { status: 200, headers: PREVIEW_STREAM_HEADERS });
}

/** @param {ApiEvent} event */
async function itemDocuments(event) {
  const { documentsOf } = await import("$lib/server/fixture-scenes.js");
  return json({ documents: documentsOf(event.params.itemId, event.cookies) }, NO_STORE);
}

/**
 * By route id, then by method. A route answers from the fixture or from the
 * engine, never half of each. Six writes have one (the workspace's commands,
 * the preferences, the invited landing, which stores nothing anywhere, and the
 * three that take a file before its item exists),
 * and none stores anything: only a browser that asked for keep-saves has its
 * save held, in its own cookie. No other write has one: the gate reads a screen, it never
 * saves it, and a proxy that pretended to write would make the gate agree
 * with a state nothing is holding.
 *
 * @type {Record<string, Record<string, (event: ApiEvent) => Response | Promise<Response>>>}
 */
export const fixtureRoutes = {
  "/api/about": { GET: () => json({ about: ABOUT_FIXTURE }, NO_STORE) },
  "/api/admin/archive-storage": { GET: archiveStorage },
  /* "A settable address, not yet set". Without it the read throws with no
     database, the screen renders the row without its one act, and the
     fidelity gate photographs a card the sheet does not draw. */
  "/api/admin/contact": { GET: () => json({ contact: { address: null, version: 1, updatedAt: "2026-08-13T12:00:00.000Z" } }, NO_STORE) },
  "/api/admin/documents/health": { GET: () => json(ADMIN_DOCUMENT_HEALTH_FIXTURE, NO_STORE) },
  "/api/admin/documents/rotation": { GET: () => json(ADMIN_ROTATION_FIXTURE, NO_STORE) },
  "/api/admin/health": { GET: () => json(ADMIN_HEALTH_FIXTURE, NO_STORE) },
  "/api/admin/mail-limit": { GET: mailLimit },
  /* "No mailbox". */
  "/api/admin/mailbox": { GET: () => json({ mailbox: null }, NO_STORE) },
  /* "No provider links", so the screen the fidelity gate photographs is
     unchanged. */
  "/api/admin/provider-links": {
    GET: () => json({ providers: [], primary: null, viewerIsPrimary: false, viewerHasPassword: false }, NO_STORE),
  },
  "/api/admin/recovery-bundle": { GET: () => json(ADMIN_RECOVERY_BUNDLE_FIXTURE, NO_STORE) },
  /* "Not set up". */
  "/api/admin/sending": { GET: () => json({ sending: null }, NO_STORE) },
  "/api/admin/upload-limit": { GET: uploadLimit },
  "/api/admin/users": { GET: () => json(ADMIN_USERS_FIXTURE, NO_STORE) },
  "/api/auth/session": { GET: session },
  "/api/auth/session/landed": { POST: () => new Response(null, { status: 204, ...NO_STORE }) },
  /* Two rows, one of them current: enough for the fidelity gate and a
     fixture-mode dev server to render a real list rather than an empty one. */
  "/api/auth/sessions": {
    GET: () => json({
      sessions: [
        { id: "s-fixture-current", current: true, createdAt: "2026-08-01T09:00:00.000Z", lastSeenAt: "2026-08-13T08:45:00.000Z", device: "Chrome · Linux", viaProvider: true },
        { id: "s-fixture-phone", current: false, createdAt: "2026-07-20T18:00:00.000Z", lastSeenAt: "2026-08-10T21:12:00.000Z", device: "Safari · iPhone", viaProvider: false },
      ],
    }, NO_STORE),
  },
  /* `null`: a refusal is a real event on a real account, and the fidelity gate
     must never photograph one. */
  "/api/auth/sign-in-notice": { GET: () => json({ notice: null }, NO_STORE) },
  "/api/documents/[documentId]/download": { GET: documentDownload },
  "/api/documents/[documentId]/preview": { GET: documentPreview },
  "/api/households/[householdId]/documents": { POST: stageDocument },
  "/api/households/[householdId]/invitations": {
    GET: (event) => json({ invitations: INVITATIONS_FIXTURE[/** @type {string} */ (event.params.householdId)] ?? [] }, NO_STORE),
  },
  "/api/households/[householdId]/item-document-inspection": { POST: inspectDroppedFile },
  "/api/households/[householdId]/item-document-preview": { POST: previewDroppedFile },
  "/api/households/[householdId]/items/[itemId]/documents": { GET: itemDocuments },
  /* A household with no entry answers an empty roster rather than 404: the
     real route 404s on a household the caller cannot see, and the fixture is
     not claiming that authorization decision. */
  "/api/households/[householdId]/members": {
    GET: (event) => json(MEMBERS_FIXTURE[/** @type {string} */ (event.params.householdId)] ?? { members: [], candidates: [] }, NO_STORE),
  },
  /* The #452 mockups' own mail: home's suggestion row, its dial ring and the
     whole inbox screen all derive from these receipts, so the two screens
     share one truth (#454). */
  "/api/imap-inbox": { GET: () => json(INBOX_FIXTURE, NO_STORE) },
  "/api/imap-inbox/[receiptId]/attachments/[attachmentId]/preview": { GET: stagedAttachmentPreview },
  "/api/join-requests": { GET: () => json({ requests: FIXTURE_REQUESTS }, NO_STORE) },
  "/api/preferences": { PUT: savePreferences },
  "/api/settings/mail-relay": { GET: () => json(RELAY_FIXTURE, NO_STORE) },
  "/api/settings/reminders": { GET: () => json(REMINDERS_FIXTURE, NO_STORE) },
  "/api/settings/sent": { GET: () => json({ sent: SENT_LATELY_FIXTURE }, NO_STORE) },
  /* "Already taken", deliberately. Under fixtures every screen in the gate is
     photographed as a returning reader, so the walk must not open itself over
     seventeen other screenshots. The two tour screens are the ones that want
     the other answer, and they say so where the rest of their setup is: by
     answering this route themselves (tests/fidelity/screens.spec.js,
     `tourDue`), which is how the goodbye already says it is signed out. */
  "/api/settings/tour": { GET: () => json({ tour: { tourSeenAt: "2026-08-13T09:00:00.000Z" } }, NO_STORE) },
  "/api/system-status": { GET: () => json({ status: SYSTEM_STATUS_FIXTURE }, NO_STORE) },
  /* The list is empty, as `/api/settings/tour` answers "already taken":
     screenshots stay still. */
  "/api/whats-new": { GET: () => json({ version: null, releases: [] }, NO_STORE) },
  "/api/workspace": { GET: workspace },
  "/api/workspace/commands": { POST: workspaceCommand },
};

/**
 * The interceptor: the fixture for a matched route, or undefined for "run the
 * real handler". Own properties only, so no route or method can name one that
 * every object has.
 *
 * @type {import("orbit/lib/contract").ApiHarness}
 */
export function harness({ id, method }, event) {
  const methods = Object.hasOwn(fixtureRoutes, id) ? fixtureRoutes[id] : {};
  return Object.hasOwn(methods, method) ? methods[method](event) : undefined;
}
