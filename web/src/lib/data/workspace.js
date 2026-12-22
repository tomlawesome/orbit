/**
 * The seam between the v19 front end and the server that already exists.
 *
 * Nothing here is new server work: `GET /api/workspace` returns the signed-in
 * user's whole workspace, `POST /api/workspace/commands` applies a command
 * from `workspaceCommandSchema`, and `GET /api/auth/session` hands out the
 * per-session CSRF token those commands must carry. This module is the only
 * place the front end knows those URLs, so the Next-to-adapter-node cut has
 * one file to touch rather than a screen's worth of scattered fetches.
 *
 * Same-origin throughout: the server asserts it (`assertSameOrigin`), and in
 * production one process serves both the pages and the API.
 */

/* ---------------------------------------------------------------------------
 * The shapes this seam speaks in (#624).
 *
 * Copies of the engine's own schemas in src/lib/workspace.ts, not imports of
 * them: web/ is a separate package that has to build without the server's
 * TypeScript — the same reason the URLs are written out here rather than
 * shared. Where the two can drift the schema is the truth and this is the
 * copy, so a field added there belongs here too.
 *
 * Nullable-and-optional where the schema says only optional: the fixtures
 * write `null` for absent text (`provider: null`), so both reach the screens
 * and a type that admitted only `undefined` would be describing a stricter
 * world than the one the code actually runs in.
 */

/*
 * The workspace's own types are the engine's, imported, never copied
 * (#1357): `GET /api/workspace` answers workspaceSchema, so these are what
 * z.infer makes of it in src/lib/workspace.ts. A hand-written copy drifted
 * (it listed fields the engine never sends).
 */

/** One entry in a household's manifest — workspaceItemSchema.
 * @typedef {import("orbit/lib/workspace").HouseholdWorkspace["items"][number]} WorkspaceItem */

/** A section of one household — workspaceSectionSchema.
 * @typedef {import("orbit/lib/workspace").HouseholdWorkspace["sections"][number]} WorkspaceSection */

/** One thing that happened to an item — itemActivitySchema. Carried, never
 * read here: the seam hands activities to the screens whole.
 * @typedef {import("orbit/lib/workspace").ItemActivity} ItemActivity */

/** One household as a member sees it — storedHouseholdSchema.
 * @typedef {import("orbit/lib/workspace").WorkspaceState["households"][number]} Household */

/** §11 (#453): the entire surface a non-member sees — an id, a name, and
 * whether they have already asked. visibleHouseholdSchema.
 * @typedef {import("orbit/lib/workspace").WorkspaceState["visibleHouseholds"][number]} VisibleHousehold */

/** A household waiting out its deletion countdown — recoverableHouseholdSchema.
 * @typedef {import("orbit/lib/workspace").WorkspaceState["recoverableHouseholds"][number]} RecoverableHousehold */

/**
 * What `GET /api/workspace` answers — workspaceSchema — plus the one thing the
 * fixture routes add beside it in the answer's envelope (never in the
 * workspace itself): `fixtureToday` pins chart arithmetic to the date the
 * mockups were drawn against so the fidelity gate is deterministic, and
 * readWorkspace puts it back on the workspace it hands the screens. Optional
 * because live data simply does not have it.
 *
 * @typedef {import("orbit/lib/workspace").WorkspaceState & { fixtureToday?: string }} Workspace
 */

/**
 * The signed-in user, as `GET /api/auth/session` reports them.
 *
 * @typedef {object} SessionUser
 * @property {string} id
 * @property {string} [displayName]
 * @property {string} [email]
 * @property {number} [labelDays]  days within which a planet shows its name (#1461); 30 when never set
 * @property {"due" | "warning"} [skyDriver]  what sets a planet's distance from the sun (#1462); "due" when never set
 * @property {"cost" | "importance"} [planetSize]  what a planet's size shows (#1463); "cost" when never set
 * @property {boolean} [importanceOfferDismissed]  "not now" on the one-time importance pass (#1463); false when never set
 * @property {?string} [recoveryBundleWarningDismissedAt]  when this administrator dismissed the "No recovery bundle exported" line (#1508), ISO; null when never
 * @property {?number} [firstWarningDays]  the reader's first-warning days (#1462); null with no preferences row
 */

/**
 * A session, with the CSRF token every mutating request must echo back.
 *
 * @typedef {object} Session
 * @property {string} csrfToken
 * @property {boolean} [authenticated]
 * @property {?SessionUser} [user]
 * @property {import('./engine-limits.js').EngineLimits} [limits]       the engine's archive limits (#1336)
 * @property {import('./engine-limits.js').EngineRetention} [retention] the engine's retention windows (#1336)
 */

/**
 * One piece of mail the relay caught, in the shape `GET /api/imap-inbox`
 * answers. `attachments` names every held file since #467; a receipt with
 * none yet named degrades to `attachmentCount` alone.
 *
 * @typedef {object} Receipt
 * @property {string} id
 * @property {boolean} canApprove
 * @property {string} classification   "ready" | "waiting" | "retry" | ...
 * @property {?string} [householdId]
 * @property {string} [status]
 * @property {number} [draftVersion]
 * @property {?string} [receivedAt]
 * @property {?string} [expiresAt]
 * @property {number} [attachmentCount]
 * @property {boolean} [canDiscard]
 * @property {string} [message]
 * @property {ItemProposal} [proposal]
 * @property {Record<string, { source: string, confidence: string }>} [fieldEvidence]
 * @property {?{proposal?: string, fieldEvidence?: string}} [metadataStatus]
 *   Read-only (ADR-0024, #941): why the extract is absent rather than empty --
 *   `metadata_integrity_failed` for a draft that would not decrypt,
 *   `metadata_locked` while the instance holds no usable encryption key.
 * @property {{ id: string, ordinal: number, displayName: string,
 *              mediaType: "application/pdf" | "application/octet-stream",
 *              sizeBytes: number, scanState: "clean" | "flagged" | "unknown", alreadyHeld?: AlreadyHeld }[]} [attachments]
 * @property {string} reason
 * @property {string} [failureCode] stable code of a terminal failure (#1670 G-W3)
 * @property {boolean} [needsSenderCheck] held until the address it came from is checked (#1650); not addable
 * @property {?number} [senderDaysLeft] whole days before that unchecked address, and this mail, is removed (#1650)
 */

/**
 * What the parser made of one piece of mail: an item, minus everything the
 * reader still has to decide. Every field is optional — a receipt nobody could
 * read proposes nothing at all (`proposal: {}`).
 *
 * @typedef {object} ItemProposal
 * @property {string} [title]
 * @property {string} [provider]
 * @property {string} [reference]
 * @property {string} [subtype]
 * @property {string} [notes]
 * @property {number} [costMinor]
 * @property {string} [currency]
 * @property {string} [dueDate]
 * @property {string} [scheduleKind]
 * @property {number} [recurrenceMonths]
 */

/**
 * An approvable receipt in suggestion shape — what receiptSuggestionsOf makes,
 * and what approveReceipt takes back. Named here rather than in inbox.js
 * because it crosses the seam in both directions.
 *
 * @typedef {object} ReceiptSuggestion
 * @property {string} id
 * @property {string} receiptId
 * @property {?string} householdId
 * @property {string} title
 * @property {string} currency
 * @property {string} sourceDocument
 * @property {?{ id: string, ordinal: number, displayName: string,
 *              mediaType: "application/pdf" | "application/octet-stream",
 *              sizeBytes: number, scanState: "clean" | "flagged" | "unknown", alreadyHeld?: AlreadyHeld }[]} [attachments]  named papers (#467)
 * @property {number} [draftVersion]
 * @property {?string} [renewsOn]
 * @property {?string} [scheduleKind]   renewal / service / expiry (#1005)
 * @property {?string} [provider]
 * @property {?string} [expiresAt]
 * @property {?string} [receivedAt]
 * @property {?number} [costMinor]
 * @property {string} [classification]
 * @property {string} [message]
 * @property {Record<string, { source: string, confidence: string }>} [fieldEvidence]
 * @property {?{proposal?: string, fieldEvidence?: string}} [metadataStatus]
 * @property {ItemProposal} [proposal]    what the review sheet pre-fills (round 3 §4)
 * @property {number} [attachmentCount]
 */

/**
 * One paper as home's item drawer lists it (#1319): the belt's own document
 * row (belt.js documentRowOf) — every field the preview card and the reader
 * need to open it, its honest state included — plus the drawer's one-line
 * `meta`: `added 12 Jun · 240 KB`, and the state word when it has one.
 *
 * @typedef {import('./belt.js').BeltDocumentRow & { meta: string }} DrawerDocument
 */

/**
 * What the item screen renders, whichever origin it came from: a real item
 * with its household, section and papers, or (#434) a mail-in suggestion in
 * that same view — amendable, with accept-into-orbit where the item actions
 * would be.
 *
 * One shape rather than two because the screen draws one thing. Everything an
 * origin cannot fill is optional, and `suggestion` is the flag that says which
 * origin this was.
 *
 * A field both origins carry takes the receipt suggestion's looser form (it
 * may be null, a plain string); the engine item's stricter one holds for the
 * fields only an item has. The two origins read a field's lock state in two
 * shapes (an item's per-field states, a receipt's proposal and evidence
 * states), so `metadataStatus` is either.
 *
 * @typedef {Omit<Partial<WorkspaceItem>, keyof ReceiptSuggestion | "metadataStatus"> & Partial<ReceiptSuggestion> & {
 *   id: string,
 *   today: string,
 *   metadataStatus?: WorkspaceItem["metadataStatus"] | ReceiptSuggestion["metadataStatus"],
 *   suggestion?: boolean,
 *   householdId?: ?string,
 *   section?: ?string,
 *   documents?: DrawerDocument[],
 *   proposal?: ItemProposal,
 *   attachmentCount?: number,
 * }} ItemView
 */

/**
 * A row of the Filed lane (§14, #472) — the mail event, not the item. Not an
 * API field yet either: the server forgets the mail-to-item link once a
 * receipt burns up, which #467 asks it to change.
 *
 * @typedef {object} FiledEntry
 * @property {string} itemId
 * @property {string} [title]
 * @property {?string} [documentName] first filed document, null when none
 * @property {number} [documentCount]
 * @property {string} [filedAt]
 */

/**
 * The mail-in inbox. `households` and `filed` are optional because the
 * degraded read below answers receipts alone — callers already write
 * `inbox.filed ?? []`, and a type that promised the field would make those
 * guards look like dead code they are not.
 *
 * @typedef {object} Inbox
 * @property {Receipt[]} receipts
 * @property {{ id: string, name: string }[]} [households]
 * @property {FiledEntry[]} [filed]
 */

/**
 * One stored file, as the per-item documents route reports it
 * (src/server/document-repository.ts, DocumentSummary).
 *
 * @typedef {object} DocumentSummary
 * @property {string} id
 * @property {string} itemId
 * @property {string} displayName
 * @property {string} availableAt
 * @property {number} sizeBytes
 * @property {string} [mediaType]
 * @property {string} [lifecycle]
 * @property {string} [scanStatus]
 * @property {boolean} [ready]
 * @property {boolean} [scanHeld]  held while the virus scanner is down (#1419):
 *   still `scanning`, and the last attempt found the scanner unreachable
 * @property {?string} [deleteAfter]
 * @property {?string} [failureCode]
 * @property {boolean} [recoverable]
 * @property {?AlreadyHeld} [alreadyHeld]  on a stage's first answer only (issue 1437)
 * @property {?number} [pageCount]  pages, from the upload's structure check (#1436); null before it
 */

/**
 * #1437: the household already holds these bytes, as the upload answer and
 * the mail-in reads report it (src/server/document-repository.ts).
 *
 * @typedef {{ documentId: string, displayName: string, addedAt: string, entry: { itemId: string, title: string } | null }} AlreadyHeld
 */

/**
 * One person on a household's roster, as the members route reports them.
 *
 * @typedef {object} Member
 * @property {string} id
 * @property {string} displayName
 * @property {string} role   "owner" | "member"
 */

/**
 * What the members route answers on every verb it serves: who is in the
 * household, and who could be added. `candidates` comes back empty to anyone
 * who may not add people, so a plain member's screen degrades by contract
 * rather than by a check invented on this side.
 *
 * @typedef {object} Roster
 * @property {Member[]} members
 * @property {Member[]} candidates
 */

/**
 * Someone waiting to be let in — PendingJoinRequest in
 * src/server/join-requests.ts. Requester display name only: deciding needs to
 * know who is asking and nothing more.
 *
 * @typedef {object} JoinRequest
 * @property {string} id
 * @property {string} householdId
 * @property {string} householdName
 * @property {string} userId
 * @property {string} displayName
 * @property {string} createdAt
 */

/**
 * One row of the sections editor — what sectionRowsOf makes. `count`,
 * `removed` and `shipped` are the interface's own arithmetic and state, not
 * the household's: they never travel to the server, they decide what may be
 * sent (and, for `shipped`, whether the mark is a button — #867).
 *
 * @typedef {object} SectionRow
 * @property {string} id
 * @property {string} name
 * @property {string} icon
 * @property {string} accent
 * @property {?string} [colour]     the member's pick of the four section colours, null follows the mark (#1466)
 * @property {boolean} shipped
 * @property {boolean} visible
 * @property {number} count        entries sitting in this section
 * @property {number} [incoming]   entries a not-yet-saved removal sends here
 * @property {boolean} [removable] goes without asking: nothing in it, nothing coming
 * @property {boolean} [removed]   struck out in the editor, not yet saved
 * @property {string} [moveTo]     where a struck-out section's entries go
 */

/**
 * The reader's own reminder timing (#468). The pair of offsets is null rather
 * than defaulted when the read degrades, which is what makes the toggle refuse
 * to write a timing nobody chose.
 *
 * @typedef {object} Reminders
 * @property {boolean} emailEnabled
 * @property {?number} firstWarningDays
 * @property {?number} finalWarningDays
 * @property {string} firstWarning
 * @property {string} finalWarning
 * @property {string} outboundMail
 */

/**
 * The mail-in relay as the screens say it (#432) — bounded words only, never
 * a host, a port or a credential.
 *
 * @typedef {object} Relay
 * @property {string} address
 * @property {string} status
 * @property {string} lastReceived
 * @property {string} ingest
 * @property {boolean} [adminPaused]  the administrator has paused ingest; the address is still the member's (#1654)
 * @property {RelaySender | null} [sender]  the address the member sends from, and whether it is checked (#1410); null for an administrator or when mail-in is off
 * @property {RelaySenderRow[]} [senders]  every sending address of the member's own, the sign-in row first (#1650); empty when there is none
 * @property {boolean} [unavailable]  true only on UNAVAILABLE_RELAY: the read failed, so nothing here is the relay's (#1810 W-R1)
 *
 * @typedef {object} RelaySender
 * @property {string} address
 * @property {boolean} verified
 * @property {boolean} verificationPending  a check email has gone and its link has not been used
 * @property {string | null} expiresAt      when that link lapses
 * @property {boolean | null} [lastForwardSigned]  false while the member's last forward was unsigned, so not kept; null when nothing has been checked yet (#1681)
 *
 * @typedef {RelaySender & { id: string, source: "account" | "sso" | "manual", daysLeft: number | null, heldMail?: number, metadataStatus?: { address?: string } }} RelaySenderRow
 *   one row of `senders` (#1650): `manual` is an extra address the member added; `daysLeft` is
 *   the whole days before an unchecked extra row is removed, null otherwise; `metadataStatus.address`
 *   says why the address cannot be read (#1810 item 4: such a row is kept and listed); `heldMail` counts the
 *   member's arrivals held for this address, lost if it is removed (#1810 W-S3)
 */

/** Thrown with the server's own error code so screens can react to specifics. */
export class WorkspaceError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, code?: string }} [details]
   */
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = "WorkspaceError";
    this.status = status;
    this.code = code;
  }
}

/**
 * What a failure says, for a screen to print: the error's own message (a
 * WorkspaceError carries the server's words), a thrown string as it is, or
 * the screen's own sentence when there is nothing to say (#1340).
 * @param {unknown} error
 * @param {string} [fallback]
 * @returns {string}
 */
export function wordsOf(error, fallback = "Something went wrong.") {
  const message = /** @type {{ message?: unknown } | null | undefined} */ (error)?.message;
  if (typeof message === "string" && message !== "") return message;
  if (typeof error === "string" && error !== "") return error;
  return fallback;
}

/** #1406, #1384: a create save that got no answer it could read. */
export const UNREACHED_WORDS = "not saved — Orbit didn't answer; try again";
/** #1406: a create save Orbit failed (5xx) without words of its own. */
export const SERVER_FAULT_WORDS = "not saved — Orbit had a problem; try again";

/**
 * A failure's words in the save vocabulary: the server's own, led by
 * "not saved —" unless they already say what did not happen ("not yet — …").
 * @param {unknown} error
 * @returns {string}
 */
export function notSavedWords(error) {
  const words = wordsOf(error);
  /* create r2 F2 (#1463): "already added, but without this file" says the item IS saved; no prefix. */
  if (error instanceof WorkspaceError && error.code === "item_already_saved") return words;
  return /^not [a-z]+ —/iu.test(words) ? words : `not saved — ${words}`;
}

/**
 * #1406: what a create save says when it got no verdict -- the send never
 * arrived, its answer was lost, or Orbit failed -- or null when the server
 * answered with a verdict (a 4xx), which the caller words -- except a refused
 * bind, whose words both forms show alike (see `bindRefused`). Nothing is half
 * saved in any of these: the item and its document land together or not at
 * all, so a retry under the same ids is always safe.
 * @param {unknown} error
 * @returns {string | null}
 */
export function unsavedWords(error) {
  if (!(error instanceof WorkspaceError)) return UNREACHED_WORDS;
  const status = error.status ?? 0;
  if (status >= 500) return error.code ? notSavedWords(error) : SERVER_FAULT_WORDS;
  if (status < 400) return UNREACHED_WORDS;
  /* One wording for the desk and the pocket: the server's own, which tells
     the member to pick the file again. */
  if (bindRefused(error)) return wordsOf(error);
  return null;
}

/**
 * #1406: whether the server refused a staged file because it is gone -- the
 * sweep retired it once its hold lapsed. The server answers both a re-stage
 * and a bind under that document id with `document_not_available`, so the
 * form stages the same file once more under a fresh id: within the same Add
 * when the re-stage is refused, on the next Add when the bind is
 * (create.behaviour.js).
 * @param {unknown} error
 * @returns {boolean}
 */
export function bindRefused(error) {
  return error instanceof WorkspaceError && error.code === "document_not_available";
}

/* The server's codes for a file it will never take, whoever sends it:
   too large or empty, a type it does not accept, a structure it cannot open
   (or a password), or malware found. */
const FILE_REFUSAL_CODES = new Set([
  "document_too_large",
  "document_empty",
  "document_type_unsupported",
  "document_password_required",
  "document_structure_invalid",
  "document_malware_detected",
]);

/**
 * #1406: whether a failed stage is the server refusing the file itself --
 * its type, size or structure, or malware -- rather than a failed send.
 * Decided by code, not status: the household's or the instance's storage
 * limit (`document_household_quota`, `document_instance_quota`) is also a
 * 413, but no replacement file helps there, so it reads as a plain
 * "not saved" and the file stays attached.
 * A refused file stays in the form, marked with these words, and holds Add
 * until it is replaced or removed (owner's answer 6a).
 * @param {unknown} error
 * @returns {boolean}
 */
export function refusesFile(error) {
  return error instanceof WorkspaceError && FILE_REFUSAL_CODES.has(error.code ?? "");
}

/**
 * #1520: set from the moment a sign-out of THIS browser's session begins, and
 * kept once it has succeeded. From then on a 401 is the sign-out's own doing,
 * not an expired session, and `json()` must not answer it by sending the
 * reader through the login flow: a screen read that was still in flight (or
 * was only issued afterwards, as settings' sequential reads are) would reach
 * the provider's sign-in and take the page from the goodbye, and where the
 * provider's sign-on is still live it would sign the reader straight back in.
 * A failed sign-out puts it back, so a real expiry still bounces.
 */
let sessionEnded = false;
/** Own sign-outs still in flight: two can overlap (a double press, or
    "everywhere" while "this device" is pending), and one failing must not
    lift the hold the other still needs (#1558). */
let endingsInFlight = 0;
const holdingBounce = () => sessionEnded || endingsInFlight > 0;
/* A page restored from the back/forward cache is the same document with the
   latch still on, and the reader is back on a screen of a session they ended:
   a real 401 there must reach the login flow (#1355). Only the kept latch is
   cleared; a sign-out still in flight keeps holding it. */
if (typeof window !== "undefined") {
  window.addEventListener?.("pageshow", (event) => {
    if (/** @type {PageTransitionEvent} */ (event).persisted) sessionEnded = false;
  });
}

/**
 * A 401 another read met while the bounce was held. If the sign-out then
 * fails, that 401 was a real expiry after all, so the bounce it was owed
 * happens then (#1558).
 */
let bounceHeld = false;

/** Into the login flow and back to this exact page (#451). */
function bounceToLogin() {
  window.location.assign(`/api/auth/login?returnTo=${encodeURIComponent(window.location.pathname)}`);
}

/**
 * Runs the request that ends this browser's session with the 401 bounce held.
 * @template T
 * @param {() => Promise<T>} request
 * @returns {Promise<T>}
 */
async function whileEndingThisSession(request) {
  if (!holdingBounce()) bounceHeld = false;
  endingsInFlight += 1;
  try {
    const result = await request();
    sessionEnded = true;
    return result;
  } finally {
    endingsInFlight -= 1;
    /* Failed, and no other sign-out still holds the bounce: a 401 held
       meanwhile was a real expiry, owed its bounce now. */
    if (!holdingBounce() && bounceHeld) {
      bounceHeld = false;
      if (typeof window !== "undefined") bounceToLogin();
    }
  }
}

/**
 * Ends this browser's own session through `revoke`, where a 401 means the
 * session had already expired: what the reader asked for is done, so it
 * resolves as an ended session with no provider logout URL, rather than
 * reading as "could not end the session" (#1558).
 * @param {() => Promise<?string>} revoke
 * @returns {Promise<?string>}
 */
function endOwnSession(revoke) {
  return whileEndingThisSession(async () => {
    try {
      return await revoke();
    } catch (error) {
      if (error instanceof WorkspaceError && error.status === 401) {
        sessionPromise = null;
        return null;
      }
      throw error;
    }
  });
}

/**
 * The decoded body, or a WorkspaceError carrying the server's own words.
 *
 * Generic because every route answers a different shape, and this module is
 * where each of those shapes is named. Callers annotate the variable they
 * decode into, so the shape is written down next to the URL that produces it
 * and TypeScript infers T from that annotation.
 *
 * Exported only so tests/unit/workspace-json.test.js can drive it directly
 * with a fake response, the way alerts.js's own helpers take fakes rather
 * than a mocked global — every real caller in this module already reached
 * it as a plain local function, and still does.
 *
 * @template T
 * @param {Response} response
 * @returns {Promise<T>}
 */
export async function json(response) {
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    /* Signed out is not an error state the screens handle — it is a journey:
       into the login flow and back to this exact page (#451), unless this is
       the sign-out's own 401 (#1520). The throw below still happens so pending
       callers settle while the navigation takes over. */
    if (response.status === 401 && typeof window !== "undefined") {
      if (holdingBounce()) bounceHeld = true;
      else bounceToLogin();
    }
    /* The household was closed by an import while this screen stood in it
       (#1316): its data is no longer served, so the screen has nothing truer
       to show than the notice a fresh read draws. Screens read nothing of a
       household the workspace already marks closed, so the reload settles. */
    if (body?.error?.code === "household_import_in_progress" && typeof window !== "undefined") {
      window.location.reload();
    }
    /* The server explains itself in its own words when it can. When it can't —
       an HTML error page, a proxy, a process that isn't there — say that
       plainly rather than surfacing a bare "Not Found" the reader cannot act
       on. */
    if (response.status === 413 && !body?.error?.message) {
      /* Reached, and refused for size by something in front of Orbit (nginx's
         1 MB default answers with a bare page): not "could not be reached"
         (#1284). Orbit's own limit answers 413 with this same code. */
      throw new WorkspaceError("That file is larger than this Orbit accepts", {
        status: 413,
        code: "document_too_large",
      });
    }
    const message =
      body?.error?.message ?? `Orbit answered ${response.status} but didn't say why`;
    throw new WorkspaceError(message, {
      status: response.status,
      code: body?.error?.code,
    });
  }
  if (body === null) {
    /* A 2xx whose body does not parse as JSON — a proxy restart, a cached
       offline page a service worker served with status 200, anything that
       answered but was never the real route — is exactly as unreachable as
       a non-2xx with no body. Every caller here already expects a decoded
       object back and dereferences it immediately, so without this they hit
       their own bare TypeError instead of the message above (#1151 W2-R3). */
    throw new WorkspaceError(`Orbit's answer couldn't be read (${response.status})`, {
      status: response.status,
    });
  }
  return body;
}

/**
 * The signed-in session, including the CSRF token every mutating request must
 * echo back. Cached for the life of the page: the token is derived from the
 * session, so it only changes when the session does — at which point the
 * command fails with 403 and the caller refreshes.
 */
/** @type {?Promise<Session>} */
let sessionPromise = null;
/** Counts the cached session reads started, so a slower older read can tell a newer one has been cached since. */
let sessionReads = 0;

/**
 * `fetch` is a parameter throughout this seam so a SvelteKit server `load` can
 * hand over its own (#842): that one resolves a relative URL against the app
 * and forwards the incoming request's cookies, which is what lets the same
 * read run on the server for the first render. Everywhere else it is the
 * browser's, exactly as before.
 *
 * @typedef {typeof globalThis.fetch} Fetch
 */

/**
 * @param {{ refresh?: boolean }} [options]
 * @param {Fetch} [fetchImpl]
 * @returns {Promise<Session>}
 */
export function readSession({ refresh = false } = {}, fetchImpl) {
  /* A caller that brings its own fetch is one request on a shared server
     process, and the cache below lives as long as that process — so it is
     neither read nor written here. Caching a session there would hand the
     next reader the previous reader's identity and CSRF token. */
  if (fetchImpl) {
    return /** @type {Promise<Session>} */ (
      fetchImpl("/api/auth/session", { credentials: "same-origin" }).then(json)
    );
  }
  if (refresh || !sessionPromise) {
    /* The route this chain asks is the one that answers a Session; `json` is
       generic and has nothing to infer that from when it is handed over
       point-free, so the shape is named here instead. */
    sessionReads += 1;
    sessionPromise = /** @type {Promise<Session>} */ (
      fetch("/api/auth/session", { credentials: "same-origin" })
        .then(json)
        .catch((error) => {
          sessionPromise = null;
          throw error;
        })
    );
  }
  return sessionPromise;
}

/**
 * What the workspace routes answer: `{ workspace }`, and under the fidelity
 * gate's fixture routes also `fixtureToday` beside it (the date pin is not
 * part of the engine's workspace, #1357).
 *
 * @typedef {{ workspace: Workspace, fixtureToday?: string }} WorkspaceAnswer
 */

/**
 * The workspace of an answer, with the fixture routes' date pin put back on
 * it for the screens that read `workspace.fixtureToday`. A live answer has no
 * pin and is returned as it came.
 *
 * @param {WorkspaceAnswer} body
 * @returns {Workspace}
 */
function workspaceOf(body) {
  return body.fixtureToday ? { ...body.workspace, fixtureToday: body.fixtureToday } : body.workspace;
}

/**
 * The whole workspace: households, their sections, items and activity.
 *
 * @param {Fetch} [fetchImpl]
 * @returns {Promise<Workspace>}
 */
export async function readWorkspace(fetchImpl = globalThis.fetch) {
  /** @type {WorkspaceAnswer} */
  const body = await json(
    await fetchImpl("/api/workspace", { credentials: "same-origin", signal: AbortSignal.timeout(STAGED_PAGE_TIMEOUT_MS) }),
  );
  return workspaceOf(body);
}

/**
 * Applies one command and returns the workspace as the server now sees it.
 * A stale CSRF token is retried once against a fresh session rather than
 * surfacing as a failure the user can do nothing about.
 *
 * @param {object} command  one `workspaceCommandSchema` command
 * @param {{ retryCsrf?: boolean }} [options]
 * @returns {Promise<Workspace>}
 */
export async function applyCommand(command, { retryCsrf = true } = {}) {
  const { csrfToken } = await readSession();
  const response = await fetch("/api/workspace/commands", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
    body: JSON.stringify(command),
  });

  if (response.status === 403 && retryCsrf) {
    await readSession({ refresh: true });
    return applyCommand(command, { retryCsrf: false });
  }

  /** @type {WorkspaceAnswer} */
  const body = await json(response);
  return workspaceOf(body);
}

/**
 * A dry run of a command (ADR-0034 decision 3, #1325), read whole: the engine
 * runs the same parse and checks the real call runs and writes nothing, and
 * answers 200 either way -- `{}`, `{ refusal: { code, message } }`, or for a
 * completion that would go through `{ preview: { nextDate } }` (#1337) -- so a
 * browser never logs an expected "not yet" as a failed request. `refusal` is
 * the engine's words, which the browser never rewords; `preview` is what the
 * command would do, when the engine says. Null when the dry run cannot be
 * heard (the network, the session, maintenance): nothing is known, and the
 * real save says what went wrong.
 *
 * @param {object} command
 * @param {{ retryCsrf?: boolean }} [options]
 * @returns {Promise<{ refusal: string | null, refusalCode: string | null, preview: { nextDate: string } | null } | null>}
 */
export async function askCommand(command, { retryCsrf = true } = {}) {
  try {
    const { csrfToken } = await readSession();
    const response = await fetch("/api/workspace/commands", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
      body: JSON.stringify({ ...command, dryRun: true }),
    });
    if (response.status === 403 && retryCsrf) {
      await readSession({ refresh: true });
      return askCommand(command, { retryCsrf: false });
    }
    /** @type {{ refusal?: { code: string, message: string }, preview?: { nextDate?: string } }} */
    const body = await json(response);
    const nextDate = body.preview?.nextDate;
    /* A malformed command is not a "not yet": the form holds what it can
       itself, and the generic line would only show before any submit. */
    const generic = body.refusal?.code === "validation_failed" && /submitted data is invalid/i.test(body.refusal.message);
    return {
      refusal: generic ? null : body.refusal?.message ?? null,
      refusalCode: body.refusal?.code ?? null,
      preview: nextDate ? { nextDate } : null,
    };
  } catch {
    return null;
  }
}

/**
 * Whether a command would be accepted: null when it would, otherwise the
 * engine's refusal in the words the member reads (askCommand's `refusal`).
 * A dry run that cannot be heard refuses nothing.
 *
 * @param {object} command
 * @returns {Promise<string | null>}
 */
export async function checkCommand(command) {
  return (await askCommand(command))?.refusal ?? null;
}

/**
 * Whether a send's outcome is unknown: no answer came (the network, or an
 * answer lost on the way back) or Orbit failed (5xx). Such a send may have
 * landed. A 4xx is a verdict: it did not.
 * @param {unknown} error
 */
function outcomeUnknown(error) {
  if (!(error instanceof WorkspaceError)) return true;
  const status = error.status ?? 0;
  return status < 400 || status >= 500;
}

/**
 * The catch of a create sent under a draft id (#1406, #1977). `sent` is the
 * JSON of the command just sent. `unknown` is the form's own list of sends
 * whose outcome it never learned, each with the version it would make; this
 * adds to it.
 *
 * version_required means the item exists, so one of those sends landed. The
 * item is read back (re-read on a failed precondition) to learn its version:
 * - every unknown send was this very send: saved, done, with no read;
 * - no unknown send of this form would make that version: another device
 *   changed it, so the save fails in the conflict words;
 * - every one that would is this very send: saved, done;
 * - otherwise the fields go again as an edit, at that version plus one.
 * Limit: another device writing the same version number as one of these
 * sends, in the same window, is taken as ours (#1977 note 72389).
 *
 * @param {unknown} error
 * @param {string} sent
 * @param {{ json: string, makes: number }[]} unknown
 */
export async function keepEditsAfterLostAnswer(error, sent, unknown) {
  if (!(error instanceof WorkspaceError && error.code === "version_required")) {
    if (outcomeUnknown(error)) unknown.push({ json: sent, makes: 1 });
    throw error;
  }
  /* No send of this form is unknown (a draft id kept over a reload), or every
     one was this very send: whichever landed holds these fields. Saved. */
  if (unknown.every((one) => one.json === sent)) return;
  const command = JSON.parse(sent);
  const workspace = await readWorkspace();
  const current = workspace.households
    .flatMap((household) => household.items ?? [])
    .find((one) => one.id === command.item.id)?.version;
  const ours = unknown.filter((one) => one.makes === current);
  if (current === undefined || ours.length === 0) {
    throw new WorkspaceError("This item changed on another device; refresh and try again", { status: 409, code: "version_conflict" });
  }
  if (ours.every((one) => one.json === sent)) return;
  try {
    await applyCommand({ ...command, item: { ...command.item, version: current + 1 } });
  } catch (failure) {
    if (outcomeUnknown(failure)) unknown.push({ json: sent, makes: current + 1 });
    throw failure;
  }
}

/**
 * checkCommand for a create under a draft id. A draft id new to the server
 * can only be answered version_required when an earlier send landed and its
 * answer was lost, so that refuses nothing: the save swallows it the same way
 * and carries on, and the entry can be retried.
 *
 * @param {object} command
 * @returns {Promise<string | null>}
 */
export async function checkDraftCommand(command) {
  const answer = await askCommand(command);
  if (answer?.refusalCode === "version_required") return null;
  return answer?.refusal ?? null;
}

/**
 * When an item is next due in a workspace the engine returned: after a
 * completion, the next date the engine worked out from its period (#1324);
 * null when the completion ended its schedule, or the item is not there.
 *
 * @param {Workspace} workspace
 * @param {string} householdId
 * @param {string} itemId
 * @returns {?string}
 */
export function dueDateIn(workspace, householdId, itemId) {
  const household = workspace.households.find((one) => one.id === householdId);
  return household?.items.find((one) => one.id === itemId)?.dueDate ?? null;
}

/**
 * The household the session is currently pointed at, with its sections.
 *
 * @returns {Promise<Household>}
 */
export async function activeHousehold() {
  const workspace = await readWorkspace();
  const household =
    workspace.households.find((one) => one.id === workspace.activeHouseholdId) ??
    workspace.households[0];
  if (!household) {
    throw new WorkspaceError("This account has no household yet", { code: "no_household" });
  }
  return household;
}

/* ---------------------------------------------------------------------------
 * Fixture-backed reads (#446).
 *
 * Every screen reads through these, never through a per-route fixture import,
 * so when the API becomes reachable the switch happens HERE — one module —
 * instead of rewiring nine screens. That is this file's founding promise
 * ("this module is the only place the front end knows those URLs"), which the
 * per-route fixtures had quietly broken.
 *
 * Async on purpose, though the fixtures resolve instantly: the live versions
 * are fetches, and making callers async NOW means flipping a body from
 * fixture to fetch changes no caller's shape later.
 */
import { uuid } from "$lib/uuid.js";
import { NO_ADDRESS } from "$lib/relay-address.js";
import { adminFixture } from "./fixtures/admin.js";
import { ago, bandOf, dayMonth, sizeLabel } from "$lib/format.js";
import { daysUntil, galaxyOf, labelledSkyOf } from "./chart.js";
import { approvalItemOf, heldForSenderCheck, receiptFailuresOf, receiptSuggestionsOf } from "./inbox.js";
import { engineNumbersOf } from "./engine-limits.js";
import { themeOrDefault } from "$lib/theme.js";
import { textSizeOrDefault } from "$lib/text-size.js";
import { householdScreenOf, householdUpdateCommandOf, sectionCommandsOf } from "./household.js";
import { documentRowOf } from "./belt.js";
import { STAGED_PAGE_TIMEOUT_MS } from "./staged-page.js";

/**
 * A mutating fetch with the session's CSRF token, like applyCommand's.
 *
 * @param {string} path
 * @param {{ method?: string, body?: unknown, signal?: AbortSignal, headers?: Record<string, string> }} [options]
 * @returns {Promise<Response>}
 */
async function csrfFetch(path, { method = "POST", body, signal, headers = {} } = {}) {
  const { csrfToken } = await readSession();
  /* A FormData goes as it is (#1566): the browser streams it, a File part
     straight from disk, and sets the multipart type with its boundary. */
  const form = body instanceof FormData;
  return fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      ...headers,
      ...(body !== undefined && !form ? { "content-type": "application/json" } : {}),
      "x-csrf-token": csrfToken,
    },
    ...(body !== undefined ? { body: form ? body : JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  });
}

/**
 * Saves a theme and/or a text size (#1180), PUT /api/preferences.
 *
 * The route writes only the fields the body carries (#1738) -- and cancels
 * pending deliveries for any channel sent as false -- yet the body is still
 * built whole here: the picked field(s), and everything else taken fresh from the
 * server's session (`refresh: true`), never from a cache that another tab or
 * the notifications panel may have outdated.
 *
 * Saves run one at a time (a promise chain), and each body is built from the
 * latest local picks merged over the fresh session, so two quick picks cannot
 * send the first one's old value.
 *
 * @param {{ theme?: string, textSize?: string, labelDays?: number, skyDriver?: "due" | "warning", planetSize?: "cost" | "importance", importanceOfferDismissed?: boolean, recoveryBundleWarningDismissedAt?: string }} change
 */
export function savePreferences(change) {
  Object.assign(picked, change);
  const run = saveChain.then(sendPicked);
  saveChain = run.catch(() => {});
  return run;
}

/** Picks not yet saved, merged over the fresh session when a save runs. */
const picked = /** @type {{ theme?: string, textSize?: string, labelDays?: number, skyDriver?: "due" | "warning", planetSize?: "cost" | "importance", importanceOfferDismissed?: boolean, recoveryBundleWarningDismissedAt?: string }} */ ({});
/** Saves run one at a time, so a later body never carries an older pick. */
let saveChain = /** @type {Promise<unknown>} */ (Promise.resolve());

async function sendPicked() {
  const session = await readSession({ refresh: true });
  const user = /** @type {any} */ (session.user ?? {});
  const sent = { ...picked };
  const dismissedAt = sent.recoveryBundleWarningDismissedAt ?? user.recoveryBundleWarningDismissedAt;
  const body = {
    theme: themeOrDefault(sent.theme ?? user.themeId),
    textSize: textSizeOrDefault(sent.textSize ?? user.textSize),
    labelDays: sent.labelDays ?? user.labelDays ?? 30,
    skyDriver: sent.skyDriver ?? user.skyDriver ?? "due",
    planetSize: sent.planetSize ?? user.planetSize ?? "cost",
    importanceOfferDismissed: sent.importanceOfferDismissed ?? user.importanceOfferDismissed ?? false,
    /* #1508: the stored dismissal rides along unchanged; a user who never dismissed sends none. */
    ...(dismissedAt ? { recoveryBundleWarningDismissedAt: dismissedAt } : {}),
  };
  const result = await json(await csrfFetch("/api/preferences", { method: "PUT", body }));
  for (const key of /** @type {Array<"theme" | "textSize" | "labelDays" | "skyDriver" | "planetSize" | "importanceOfferDismissed" | "recoveryBundleWarningDismissedAt">} */ (Object.keys(sent))) {
    if (picked[key] === sent[key]) delete picked[key];
  }
  /* The next read must show what was just saved. */
  await readSession({ refresh: true }).catch(() => null);
  return result;
}

/**
 * The signed-in user's private mail-in inbox (#434). Instance admins have no
 * private mailbox (the route answers empty for them), and a broken inbox must
 * never take home down with it — the caller treats this as additive.
 *
 * @param {Fetch} [fetchImpl]
 * @returns {Promise<Inbox>}
 */
export async function readInbox(fetchImpl = globalThis.fetch) {
  /** @type {Partial<Inbox>} */
  const body = await json(await fetchImpl("/api/imap-inbox", { credentials: "same-origin" }));
  return { receipts: body.receipts ?? [], households: body.households ?? [], filed: body.filed ?? [] };
}

/**
 * A pending approval the server holds for its owner (ADR-0005, #1396): the
 * key and the request it accepted, reported by the review read for a receipt
 * whose approval can be finished. Sent back verbatim it finishes the earlier
 * approval; the browser keeps neither (ADR-0006).
 *
 * @typedef {{ operationId: string, request: Record<string, unknown> }} PendingApproval
 */

/**
 * Read a receipt's review for approving: assign a household if the receipt
 * has none, then read the review (fresh draftVersion, sections, the staged
 * attachments, and any pending approval pair).
 *
 * @param {ReceiptSuggestion} suggestion
 * @param {?string} fallbackHouseholdId
 */
async function readApprovalReview(suggestion, fallbackHouseholdId) {
  const householdId = suggestion.householdId ?? fallbackHouseholdId;
  if (!householdId) throw new WorkspaceError("This account has no household yet", { code: "no_household" });
  if (!suggestion.householdId) {
    await json(await csrfFetch(`/api/imap-inbox/${suggestion.receiptId}`, { method: "PUT", body: { householdId } }));
  }
  /** @type {{ sections?: WorkspaceSection[], receipt?: Receipt, attachments?: { id: string }[], approval?: PendingApproval }} */
  const review = await json(
    await fetch(`/api/imap-inbox/${suggestion.receiptId}?householdId=${householdId}`, { credentials: "same-origin" }),
  );
  return { householdId, review };
}

/**
 * The approval body built from a review: built once per key, then pinned.
 *
 * @param {ReceiptSuggestion} suggestion
 * @param {string} householdId
 * @param {{ sections?: WorkspaceSection[], receipt?: Receipt, attachments?: { id: string }[] }} review
 * @param {string} operationId
 * @param {?ItemProposal} amendedItem
 * @param {?string} sectionId
 * @returns {Record<string, unknown> & { operationId: string }}
 */
function approvalBodyOf(suggestion, householdId, review, operationId, amendedItem, sectionId) {
  const section = review.sections?.find((one) => one.id === sectionId) ?? review.sections?.[0];
  if (!section) throw new WorkspaceError("This household has no section to file into", { code: "no_section" });
  return {
    operationId,
    source: {
      kind: "mailbox_draft",
      receiptId: suggestion.receiptId,
      draftVersion: review.receipt?.draftVersion ?? suggestion.draftVersion,
    },
    householdId,
    sectionId: section.id,
    action: "create_separate",
    item: amendedItem ?? approvalItemOf(review.receipt?.proposal ?? {}, suggestion.currency),
    attachmentIds: (review.attachments ?? []).map((attachment) => attachment.id),
  };
}

/** The pair the server reported, as the body that finishes it.
 *  @param {PendingApproval} approval */
const replayOf = (approval) => ({ ...approval.request, operationId: approval.operationId });

/**
 * @param {Record<string, unknown>} body
 * @returns {Promise<{ outcome: string, itemId?: string }>}
 */
async function sendApproval(body) {
  return await json(await csrfFetch("/api/reviewed-intake/approve", { body }));
}

/**
 * Approve a mail-in suggestion as proposed (#434): assign a household if the
 * receipt has none, read the review (fresh draftVersion, first section, the
 * staged attachments), then approve through the reviewed-intake protocol.
 * The operationId makes retries idempotent — a double-tap cannot create two
 * items — so callers keep ONE id per receipt across attempts. When the review
 * reports a pending approval pair (#1396), that pair is sent instead: the
 * item already exists with the values it carries.
 *
 * @param {ReceiptSuggestion} suggestion
 * @param {?string} fallbackHouseholdId  used when the receipt names no household
 * @param {string} operationId           kept across retries; that is the point
 * @param {?ItemProposal} [amendedItem]  what the reader edited, if they did
 * @param {?string} [sectionId]  the section the reader chose (the phone's
 *   review & amend, #1120); the household's first section when none was
 * @returns {Promise<{ outcome: string, itemId?: string }>}
 */
export async function approveReceipt(suggestion, fallbackHouseholdId, operationId, amendedItem = null, sectionId = null) {
  const { householdId, review } = await readApprovalReview(suggestion, fallbackHouseholdId);
  return sendApproval(review.approval
    ? replayOf(review.approval)
    : approvalBodyOf(suggestion, householdId, review, operationId, amendedItem, sectionId));
}

/* A stalled read must end in the sheet's "could not check" state, not a
   blank sheet. */
const PENDING_APPROVAL_READ_TIMEOUT_MS = 20_000;

/**
 * Whether the server holds a pending approval for this receipt (#1396): the
 * pair its review read reports, or null. The review sheet asks, so it can say
 * it is finishing the earlier approval rather than offer amendments that
 * would not apply (owner decision 7a).
 *
 * @param {string} receiptId
 * @param {string} householdId
 * @returns {Promise<?PendingApproval>}
 */
export async function readPendingApproval(receiptId, householdId) {
  /** @type {{ approval?: PendingApproval }} */
  const review = await json(await fetch(`/api/imap-inbox/${receiptId}?householdId=${householdId}`, {
    credentials: "same-origin", signal: AbortSignal.timeout(PENDING_APPROVAL_READ_TIMEOUT_MS),
  }));
  return review.approval ?? null;
}

/** The one sentence for a receipt that is recorded but whose documents failed. */
const PARTIAL_APPROVAL_MESSAGE = "The item is recorded, but its documents need another try — try once more to finish.";
/** The one sentence for an amendment the replay of an earlier approval dropped. */
const REPLAYED_APPROVAL_MESSAGE = "Added with the values from your earlier approval — the changes made here were not applied.";

/**
 * Approve a mail receipt's suggestion under its per-receipt operation id —
 * the one call every screen makes. The id is made on the first try and kept
 * in `operationIds` (keyed by receiptId; the map stays the screen's own) so a
 * retry sends the same one; it is dropped once the item is fully approved.
 * `partial_success` (the item is recorded, its documents failed) answers
 * `{ partial: true, message }`, the id kept; callers branch on that shape,
 * never on the words. A plain refusal throws, as approveReceipt does. An
 * amendment given beside a reported pair is not what went in, so that
 * approval answers `{ replayed: true, message }` instead of `{ ok: true }`.
 *
 * The server is the authority on what it accepted (ADR-0005, #1396): a pair
 * the review reports is sent verbatim, whatever this tab holds or was given.
 * Otherwise the body is built once and pinned whole, so an in-tab retry
 * resends it byte for byte rather than re-deriving it from a newer review.
 * A second call for the receipt while one is in flight joins it rather than
 * sending again: the engine binds the id to the first body, so a different
 * body under it could only be refused.
 *
 * @param {ReceiptSuggestion} suggestion
 * @param {Map<string, string>} operationIds  the screen's ids, by receiptId
 * @param {?string} fallbackHouseholdId
 * @param {?ItemProposal} [amendedItem]
 * @param {?string} [sectionId]
 * @returns {Promise<{ ok: true } | { partial: true, message: string } | { replayed: true, message: string }>}
 */
export function approveWithOperation(suggestion, operationIds, fallbackHouseholdId, amendedItem = null, sectionId = null) {
  const id = suggestion.receiptId;
  const flying = approvalsInFlight.get(id);
  if (flying) return flying;
  const run = approveOnce(suggestion, operationIds, fallbackHouseholdId, amendedItem, sectionId)
    .finally(() => approvalsInFlight.delete(id));
  approvalsInFlight.set(id, run);
  return run;
}

/**
 * One send of approveWithOperation, with its parameters.
 *
 * @param {ReceiptSuggestion} suggestion
 * @param {Map<string, string>} operationIds
 * @param {?string} fallbackHouseholdId
 * @param {?ItemProposal} amendedItem
 * @param {?string} sectionId
 * @returns {Promise<{ ok: true } | { partial: true, message: string } | { replayed: true, message: string }>}
 */
async function approveOnce(suggestion, operationIds, fallbackHouseholdId, amendedItem, sectionId) {
  const minted = operationIds.get(suggestion.receiptId) ?? uuid();
  operationIds.set(suggestion.receiptId, minted);
  const { householdId, review } = await readApprovalReview(suggestion, fallbackHouseholdId);
  /** @type {Record<string, unknown> & { operationId: string }} */
  let body;
  const replayed = Boolean(review.approval) && amendedItem !== null;
  if (review.approval) {
    body = replayOf(review.approval);
    if (minted !== body.operationId) pinnedApprovals.delete(minted);
  } else {
    const operationId = minted;
    // The engine binds an operation id to the body it first carried, so a
    // plain retry (no amendment given) re-sends the whole body sent first.
    const pinned = pinnedApprovals.get(operationId);
    body = pinned && !amendedItem
      ? pinned
      : approvalBodyOf(suggestion, householdId, review, operationId, amendedItem, sectionId);
  }
  operationIds.set(suggestion.receiptId, body.operationId);
  pinnedApprovals.set(body.operationId, body);
  let result;
  try {
    result = await sendApproval(body);
  } catch (error) {
    // A refusal (4xx) bound nothing, so it unpins and the next tap sends
    // afresh; a lost answer may have been accepted, so the pin stays.
    if (error instanceof WorkspaceError && typeof error.status === "number" && error.status >= 400 && error.status < 500) {
      pinnedApprovals.delete(body.operationId);
    }
    throw error;
  }
  if (result.outcome === "partial_success") return { partial: true, message: PARTIAL_APPROVAL_MESSAGE };
  operationIds.delete(suggestion.receiptId);
  pinnedApprovals.delete(body.operationId);
  if (replayed) return { replayed: true, message: REPLAYED_APPROVAL_MESSAGE };
  return { ok: true };
}

/** The whole body each kept operation id first sent, by operation id.
 *  @type {Map<string, Record<string, unknown> & { operationId: string }>} */
const pinnedApprovals = new Map();

/* One send per receipt at a time: a double tap, or the pocket's and the
 * desk's handlers firing together, must not race two bodies to the engine.
 * @type {Map<string, Promise<{ ok: true } | { partial: true, message: string }>>} */
const approvalsInFlight = new Map();

/**
 * Discard a mail-in receipt; its staged files are purged server-side.
 *
 * @param {string} receiptId
 * @returns {Promise<void>}
 */
export async function dismissReceipt(receiptId) {
  await json(await csrfFetch(`/api/imap-inbox/${receiptId}`, { method: "DELETE" }));
}

/** "Request to join X system?" (§11, #453) — idempotent server-side, so a
 * double-tap can never file twice.
 *
 * @param {string} householdId
 * @returns {Promise<{ request: JoinRequest }>}
 */
export async function requestToJoin(householdId) {
  return json(await csrfFetch(`/api/households/${householdId}/join-requests`, { body: {} }));
}

/* §15-2g: join requests live in HOUSEHOLD MANAGEMENT only — administration
   dropped its block, so this seam has no reader/decider today and the two
   helpers that served it (readJoinRequests, decideJoinRequest) are gone with
   it rather than left dangling. The server side is untouched and stays:
   GET /api/join-requests and POST /api/join-requests/{id} are live routes,
   and the household-management screen will call them when it is built. */

/**
 * Owner/admin direct add: membership without a request (§11).
 *
 * @param {string} householdId
 * @param {string} userId
 * @returns {Promise<Roster>}
 */
export async function addMember(householdId, userId) {
  return json(await csrfFetch(`/api/households/${householdId}/members`, { body: { userId } }));
}

/**
 * An administrator creates a system for somebody else —
 * POST /api/admin/systems (#1052, Fable's decision of 2026-09-19).
 *
 * A name and an owner, and nothing else: the household starts empty with the
 * named person as its owner, and the administrator is not put in it. The
 * administrator is re-challenged like every other admin action on that screen
 * (ADR-0023 §5), so `currentPassword` rides along where they have one and is
 * left out where a step-up proof cookie answers instead.
 *
 * @param {{ name: string, ownerId: string, currentPassword?: string }} draft
 * @returns {Promise<{ household: { id: string, name: string, ownerId: string } }>}
 */
export async function createSystem(draft) {
  return json(await csrfFetch("/api/admin/systems", { body: draft }));
}

/**
 * "Today": the household's calendar date as the engine reckons it (the
 * workspace read's `today`, in the household's own time zone, ADR-0034,
 * #1325), so a calendar greys exactly the days the engine refuses. The
 * workspace fixture pins it to the date the designs were drawn against so the
 * fidelity gate is deterministic. The browser has no clock fallback (#1337):
 * a household that came without one is the engine's fault, so it throws in
 * development; elsewhere (and with no household at all) the answer is "", and
 * every date count against it (daysUntil) is null, so the screen shows
 * nothing rather than a UTC date that may be a day off.
 *
 * @param {?Workspace} [workspace]
 * @param {?string} [householdId]  whose today; the active household's when omitted
 * @returns {string} a calendar date, YYYY-MM-DD
 */
function todayOf(workspace, householdId) {
  const households = workspace?.households ?? [];
  const id = householdId ?? workspace?.activeHouseholdId;
  const household = households.find((one) => one.id === id) ?? households[0];
  const today = workspace?.fixtureToday ?? household?.today;
  if (today) return today;
  if (household && import.meta.env.DEV) {
    throw new Error(`The workspace sent household ${household.id} without its "today" (the engine always sends it, #1337)`);
  }
  return "";
}

/**
 * #1437: the households and the date an "already held" alert reckons the
 * holding entry's due date against, for the Add form, which has no screen
 * read of its own to take them from.
 *
 * @returns {Promise<{ households: Workspace["households"], today: string }>}
 */
export async function readDueReckoning() {
  const workspace = await readWorkspace();
  return { households: workspace.households, today: todayOf(workspace) };
}

/**
 * Everything the home screen renders (#451): the fixed sky, the primary
 * household (dial and manifest), any document suggestions (none from the live
 * API yet — #454), the signed-in user, and the date the chart reckons from.
 */
/**
 * A piece of mail that arrived but cannot be acted on, as the relay shows it.
 *
 * @typedef {object} MailFailure
 * @property {string} id
 * @property {string} receivedAt
 * @property {string} classification
 * @property {string} message
 * @property {boolean} canDiscard
 * @property {?{proposal?: string, fieldEvidence?: string}} [metadataStatus]
 * @property {string} reason
 * @property {string} [failureCode]
 */

/**
 * Everything the home screen reads in one go.
 *
 * Two shapes, one type. When the viewer belongs to nothing (§11, #453) the
 * labelled sky is all there is: `emptySky` is set, `galaxy` carries names and
 * bearings only, and `primary` and `household` are null. Otherwise the dial,
 * manifest and mail surfaces all have something to draw.
 *
 * #624: this typedef exists so `home/+page.svelte` can annotate the state it
 * keeps this in. Without it that state infers as `null`, every property access
 * on it is an error, and everything derived from it becomes `never` -- one
 * missing annotation was costing 41 of the ledger's errors.
 *
 * @typedef {object} HomeView
 * @property {true} [emptySky]                 set only in the labelled sky
 * @property {Record<string, import('./chart.js').GalaxyEntry>} galaxy
 * @property {string | null} primary           the household in the middle
 * @property {Household | null} household
 * @property {Household[]} households        every one the reader is in: the
 *   review sheet offers the sections of the one a suggestion files into
 * @property {ReceiptSuggestion[]} suggestions
 * @property {MailFailure[]} mailFailures
 * @property {Receipt[]} mailReading           arrived, not yet readable
 * @property {SessionUser | null} user
 * @property {import('./engine-limits.js').EngineRetention | null} retention  the engine's retention windows (#1336)
 * @property {string} today                    YYYY-MM-DD
 * @property {string} now                      ISO instant, pinned under fixtures
 */

/**
 * @param {Fetch} [fetchImpl]  a server `load`'s fetch, for the first render (#842)
 * @returns {Promise<HomeView>}
 */
export async function readHome(fetchImpl) {
  const [workspace, session, inbox] = await Promise.all([
    readWorkspace(fetchImpl),
    /* Additive, the same way every other read in this Promise.all is
       (#1151 W2-R4): every caller below only ever reads `session?.user`,
       so a session-endpoint hiccup should cost the reader that one field,
       not the whole screen it arrives alongside — which had already
       loaded by the time Promise.all would otherwise have thrown. This
       was the one unguarded read standing out among guarded neighbours,
       repeated at every screen below that takes workspace and session
       together. */
    readSession({}, fetchImpl).catch(() => null),
    /* Additive: mail-in suggestions enrich home, they must never sink it. */
    readInbox(fetchImpl).catch(() => /** @type {Inbox} */ ({ receipts: [] })),
  ]);
  const primary = workspace.activeHouseholdId ?? workspace.households[0]?.id ?? null;
  const today = todayOf(workspace, primary);
  /* §11 (#453): no membership means the labelled sky — every visible
     household as a bearing and a name, nothing else. The dial, manifest and
     mail surfaces simply do not exist yet for this viewer. */
  if (workspace.householdLanding === "choose" || !workspace.households.length) {
    return {
      emptySky: true,
      galaxy: labelledSkyOf(workspace.visibleHouseholds),
      primary: null,
      household: null,
      households: [],
      suggestions: [],
      mailFailures: [],
      mailReading: [],
      user: session?.user ?? null,
      retention: engineNumbersOf(session).retention,
      today,
      now: workspace.fixtureToday ? `${workspace.fixtureToday}T12:00:00Z` : new Date().toISOString(),
    };
  }
  return {
    galaxy: galaxyOf(workspace, today),
    primary,
    household: workspace.households.find((one) => one.id === primary) ?? null,
    households: workspace.households,
    suggestions: receiptSuggestionsOf(inbox.receipts),
    mailFailures: receiptFailuresOf(inbox.receipts),
    mailReading: (inbox.receipts ?? []).filter(
      (receipt) => !receipt.canApprove && receipt.classification === "waiting",
    ),
    user: session?.user ?? null,
    retention: engineNumbersOf(session).retention,
    today,
    /* Pinned "now" for elapsed-time lines (the pocket's signals): fixture
       noon under the gate, the clock in production. */
    now: workspace.fixtureToday ? `${workspace.fixtureToday}T12:00:00Z` : new Date().toISOString(),
  };
}

/**
 * AN ITEM IN ANOTHER OF THE READER'S HOUSEHOLDS (#1319, decision
 * 2026-10-09): `/home?item=<id>` for an item that lives in another household
 * the reader belongs to switches home to that household and opens the drawer
 * there. This names that household: null when home already stands in the
 * item's own, or when no household of the reader's holds it (a suggestion,
 * or an id Orbit does not hold, which opens nothing as before).
 *
 * @param {HomeView | null | undefined} view
 * @param {string | null | undefined} itemId
 * @returns {string | null}
 */
export function householdElsewhereFor(view, itemId) {
  if (!itemId || !view?.household || (view.household.items ?? []).some((one) => one.id === itemId)) return null;
  return view.households.find((one) => one.id !== view.primary && (one.items ?? []).some((item) => item.id === itemId))?.id ?? null;
}

/**
 * Switches home to one of the reader's households and reads home again:
 * the engine's own `household.activate` (the session's active household,
 * which every screen reads), the command a household switch is.
 *
 * @param {string} householdId
 * @returns {Promise<HomeView>}
 */
export async function readHomeIn(householdId) {
  await applyCommand({ type: "household.activate", householdId });
  return readHome();
}

/**
 * Everything the inbox screen renders (#463): the raw receipts in their
 * bounded groups, the approvable ones ALSO in suggestion shape (the approve
 * protocol's input), the relay summary, and a pinned "now" so elapsed-time
 * lines hold still under the gate (fixture noon) yet stay live in production.
 */
export async function readInboxScreen() {
  const [workspace, session, inbox, relay] = await Promise.all([
    readWorkspace(),
    readSession().catch(() => null),
    readInbox().catch(() => /** @type {Inbox} */ ({ receipts: [] })),
    /* Additive: the relaybar is a summary line, not the screen's subject. */
    readRelay().catch(() => UNAVAILABLE_RELAY),
  ]);
  const receipts = inbox.receipts ?? [];
  const primary = workspace.activeHouseholdId ?? workspace.households[0]?.id ?? null;
  const caught = receipts
    .filter((receipt) => receipt.classification !== "waiting" && receipt.receivedAt)
    .map((receipt) => receipt.receivedAt)
    .sort()
    .pop() ?? null;
  /* The Filed lane (§14, #472): the server forgets the mail→item link once a
     receipt burns up, so `filed` only exists in the fixture until #467 gives
     it a route — live data degrades to the lane's honest empty words. The dot
     tells today's truth: it takes the item's CURRENT urgency band, not the
     band on the day it was filed. */
  const today = todayOf(workspace);
  const itemsById = new Map(
    workspace.households.flatMap((household) => (household.items ?? []).map((item) => [item.id, item])),
  );
  const filed = (inbox.filed ?? []).map((/** @type {FiledEntry} */ entry) => {
    const item = itemsById.get(entry.itemId);
    return { ...entry, band: bandOf(item?.dueDate ? daysUntil(item.dueDate, today) : null) };
  });
  return {
    filed,
    user: session?.user ?? null,
    household: workspace.households.find((one) => one.id === primary) ?? null,
    /* Every household the reader is in: the phone's review & amend (#1120)
       offers the sections of the one a receipt will file into. */
    households: workspace.households,
    primary,
    today,
    now: workspace.fixtureToday ? `${workspace.fixtureToday}T12:00:00Z` : new Date().toISOString(),
    relay,
    retention: engineNumbersOf(session).retention,
    lastCaught: caught,
    /* #1650: mail held for a sender check sits with the addable mail, shaded. */
    review: receipts.filter(awaitsReview),
    reading: receipts.filter((receipt) => !receipt.canApprove && receipt.classification === "waiting"),
    failed: receiptFailuresOf(receipts),
    suggestions: receiptSuggestionsOf(receipts),
  };
}

/** Whether a receipt waits in the review lane: addable, or held for a sender
 *  check (#1650). The inbox and Settings' waiting count use this one rule.
 *  @param {{ canApprove?: boolean, needsSenderCheck?: boolean, classification?: string }} receipt */
const awaitsReview = (receipt) => receipt.canApprove === true || heldForSenderCheck(receipt);

/**
 * Everything the helm renders (#464): who you are, your systems and roles,
 * the relay summary with how many arrivals wait, and the reminder timing —
 * the last live from #468's route.
 */
export async function readSettingsScreen() {
  const [workspace, session, inbox, relay, reminders] = await Promise.all([
    readWorkspace(),
    readSession().catch(() => null),
    readInbox().catch(() => /** @type {Inbox} */ ({ receipts: [] })),
    /* Additive: the helm's relay card is a summary, not the screen's subject. */
    readRelay().catch(() => UNAVAILABLE_RELAY),
    /* Additive too: reminder timing is one card of five. An endpoint that
       cannot answer costs the reader those four lines' values, not the helm. */
    readReminders().catch(() => UNAVAILABLE_REMINDERS),
  ]);
  const primary = workspace.activeHouseholdId ?? workspace.households[0]?.id ?? null;
  return {
    user: session?.user ?? null,
    household: workspace.households.find((one) => one.id === primary) ?? null,
    primary,
    /* The sky preview under Planets (#1461) places items by days from today. */
    today: todayOf(workspace, primary),
    memberships: workspace.households.map((household) => ({
      id: household.id,
      name: household.name,
      memberCount: household.memberCount ?? null,
      itemCount: (household.items ?? []).length,
      role: household.canManage ? "owner" : "member",
      primary: household.id === primary,
    })),
    relay,
    /* #1810 W-F6: the same count as the inbox's review lane, held mail included. */
    waiting: (inbox.receipts ?? []).filter(awaitsReview).length,
    /* #1509: the relay is the Mail card's tab now, and mail that arrived but
       could not be read is shown there (#434), as the old relay page did. */
    failures: receiptFailuresOf(inbox.receipts ?? []),
    reminders,
  };
}

/**
 * The instance's one mailbox, as an administrator sees it (#743).
 *
 * `null` means the route could not answer — under fixtures, or for a signed-in
 * user who is not an instance administrator. The screen falls back to the
 * mockup's relay rows in that case rather than showing an empty panel.
 *
 * Nothing in this object is a secret: the password and the alias key have no
 * read path at all, and `aliasPattern` is the SHAPE addresses take, never a
 * member's actual address.
 *
 * @typedef {object} MailboxSettings
 * @property {boolean} configured
 * @property {boolean} enabled
 * @property {string} host
 * @property {number} port
 * @property {string} accountUser
 * @property {string} mailbox
 * @property {string} tlsServerName
 * @property {string} providerProfile
 * @property {string} trustedRecipientHeader
 * @property {number} pollSeconds
 * @property {string} verificationState
 * @property {?string} verifiedAt
 * @property {?string} aliasPattern
 * @property {?string} credentialSetAt
 * @property {?string} credentialSetBy
 * @property {boolean} hasPassword
 * @property {?number} version
 * @property {boolean} [checkRunning] a mailbox check is running right now (#1651)
 * @property {{ status: string, smtp: string, imap: string, checkedAt: ?string, credentialLocked: boolean }} health
 *
 * @param {AdminTally} [tally]  counts the answer, when the caller is a screen read that wants it
 * @returns {Promise<?MailboxSettings>}
 */
export async function readMailboxSettings(tally) {
  try {
    /** @type {{ mailbox?: ?MailboxSettings }} */
    const body = await json(await adminRead("/api/admin/mailbox", tally));
    return body.mailbox ?? null;
  } catch {
    return null;
  }
}

/**
 * Runs one mailbox action and answers with the settings as they now stand.
 *
 * `set` and `rotate` carry the password. It is write-only in both directions:
 * it goes out once in this body and never comes back in any answer, so a
 * caller that wants to show "set" shows `hasPassword`, not a value.
 *
 * @param {object} command  `{ action, ... }` — see the route's schema
 * @returns {Promise<{ mailbox: ?MailboxSettings, outcome?: string, messagesRead?: number, receiptsRecorded?: number, reasons?: Record<string, number>, reason?: string | null }>}
 */
export async function commandMailbox(command) {
  return json(await csrfFetch("/api/admin/mailbox", { body: command }));
}

/**
 * How Orbit sends mail, as the Sending half of the Mail card shows it
 * (#1629). Never the password: `password` says only whose it is
 * (`"mailbox"`) or that one is stored (`"set"`).
 *
 * @typedef {object} SendingSettings
 * @property {boolean} configured
 * @property {"mailbox" | "account" | null} via
 * @property {string | null} host
 * @property {number | null} port
 * @property {"starttls" | "implicit_tls" | null} security
 * @property {string | null} user
 * @property {string | null} senderName
 * @property {string | null} senderAddress
 * @property {string | null} sendsAs
 * @property {"set" | "mailbox" | null} password
 * @property {string | null} credentialSetBy
 * @property {string | null} credentialSetAt
 * @property {"ui" | "imported" | null} source
 * @property {string | null} setBy
 * @property {string | null} setAt
 * @property {{ what: string, at: string } | null} lastSent
 * @property {number | null} version
 */

/**
 * The Sending half (#1629), from `GET /api/admin/sending`. Rejects when the
 * route cannot answer, so the screen can say so rather than draw "not set
 * up"; `null` under fixtures.
 *
 * @param {AdminTally} [tally]
 * @returns {Promise<?SendingSettings>}
 */
export async function fetchSendingSettings(tally) {
  /** @type {{ sending?: ?SendingSettings }} */
  const body = await json(await adminRead("/api/admin/sending", tally));
  return body.sending ?? null;
}

/**
 * Sets how Orbit sends. The server signs in to the mail server first and
 * stores nothing unless that works; `outcome` is `verified`,
 * `smtp_rejected` or `smtp_unavailable`. The password (another account only)
 * goes out once in this body and never comes back.
 *
 * @param {{ action: "set", expectedVersion: number | null } & ({ via: "mailbox", senderName: string, senderAddress: string } | { via: "account", host: string, port: number, security: "starttls" | "implicit_tls", user: string, password: string, senderName: string, senderAddress: string })} command
 * @returns {Promise<{ sending: SendingSettings, outcome: "verified" | "smtp_rejected" | "smtp_unavailable" }>}
 */
export async function commandSending(command) {
  return json(await csrfFetch("/api/admin/sending", { body: command }));
}

/**
 * The instance's one public contact address, as an administrator sees it
 * (#860). `null` means the route could not answer — under fixtures, or for a
 * signed-in user who is not an instance administrator.
 *
 * @typedef {object} ContactSettings
 * @property {?string} address
 * @property {number} version
 * @property {string} updatedAt
 *
 * @returns {Promise<?ContactSettings>}
 */
export async function readContactSettings() {
  try {
    return await fetchContactSettings();
  } catch {
    return null;
  }
}

/**
 * The same read, unguarded: it rejects where the route refuses, breaks or
 * never answers, so the administration screen can tell a failed read from an
 * address that is genuinely unset (#1442).
 *
 * @param {AdminTally} [tally]  counts the answer, when the caller is a screen read that wants it
 * @returns {Promise<?ContactSettings>}
 */
async function fetchContactSettings(tally) {
  /** @type {{ contact?: ?ContactSettings }} */
  const body = await json(await adminRead("/api/admin/contact", tally));
  return body.contact ?? null;
}

/**
 * Sets, changes or clears the address, and answers with it as it now stands.
 *
 * @param {{ action: "set", expectedVersion: number, address: string } | { action: "clear", expectedVersion: number }} command
 * @returns {Promise<{ contact: ContactSettings }>}
 */
export async function commandContact(command) {
  return json(await csrfFetch("/api/admin/contact", { body: command }));
}

/**
 * The document upload size limit, as an administrator sees it (#1285): a
 * stored override, falling back to the configured default. `null` means the
 * route could not answer — for a signed-in user who is not an instance
 * administrator, or an older server.
 *
 * @typedef {object} UploadLimitSettings
 * @property {number} maxBytes the limit every upload is held to right now
 * @property {number} defaultBytes the configured default (`DOCUMENT_MAX_BYTES`)
 * @property {?number} overrideBytes the administrator's own choice, or null
 * @property {number} minBytes
 * @property {number} ceilingBytes
 * @property {number} version
 * @property {?string} updatedAt
 *
 * @returns {Promise<?UploadLimitSettings>}
 */
export async function readUploadLimitSettings() {
  try {
    return await fetchUploadLimitSettings();
  } catch {
    return null;
  }
}

/**
 * The same read, but a refusal or a break rejects, so the administration
 * screen can tell "failed" from "answered with nothing" (#1443).
 *
 * @param {AdminTally} [tally]  counts the answer, when the caller is a screen read that wants it
 * @returns {Promise<?UploadLimitSettings>}
 */
async function fetchUploadLimitSettings(tally) {
  /** @type {{ uploadLimit?: ?UploadLimitSettings }} */
  const body = await json(await adminRead("/api/admin/upload-limit", tally));
  return body.uploadLimit ?? null;
}

/**
 * The mail size limit, as an administrator sees it (#1388): a stored
 * override, falling back to the 25 MB default, set apart from the upload
 * limit. Same shape as `UploadLimitSettings`.
 *
 * @typedef {object} MailLimitSettings
 * @property {number} maxBytes the limit the next collected message is held to
 * @property {number} defaultBytes the default (25 MB)
 * @property {?number} overrideBytes the administrator's own choice, or null
 * @property {number} minBytes
 * @property {number} ceilingBytes
 * @property {number} version
 * @property {?string} updatedAt
 */

/**
 * The mail limit read for the administration screen; a refusal or a break
 * rejects, so the screen can tell "failed" from "answered with nothing".
 *
 * @param {AdminTally} [tally]
 * @returns {Promise<?MailLimitSettings>}
 */
async function fetchMailLimitSettings(tally) {
  /** @type {{ mailLimit?: ?MailLimitSettings }} */
  const body = await json(await adminRead("/api/admin/mail-limit", tally));
  return body.mailLimit ?? null;
}

/**
 * The exports kept (#1792), as an administrator sees them: how long each
 * portable-archive export is kept, how many a household keeps and the space
 * for them all, each with its default and the administrator's override (null
 * for the default).
 *
 * @typedef {object} ArchiveStorageSettings
 * @property {number} retentionHours the hours each export is kept, in force
 * @property {number} keepPerHousehold the live exports a household keeps, in force
 * @property {number} maxTotalBytes the space for every household's exports, in force
 * @property {{ retentionHours: number, keepPerHousehold: number, maxTotalBytes: number }} defaults
 * @property {{ retentionHours: ?number, keepPerHousehold: ?number, maxTotalBytes: ?number }} overrides
 * @property {{ retentionHours: [number, number], keepPerHousehold: [number, number], maxTotalGigabytes: [number, number] }} bounds
 * @property {number} version
 * @property {?string} updatedAt
 */

/**
 * The export settings' read for the administration screen; a refusal or a
 * break rejects, so the screen can tell "failed" from "answered with nothing".
 *
 * @param {AdminTally} [tally]
 * @returns {Promise<?ArchiveStorageSettings>}
 */
export async function fetchArchiveStorageSettings(tally) {
  /** @type {{ archiveStorage?: ?ArchiveStorageSettings }} */
  const body = await json(await adminRead("/api/admin/archive-storage", tally));
  return body.archiveStorage ?? null;
}

/**
 * A fetch bounded by the same deadline the preview loader uses: the far end
 * may accept the connection and never answer, and an unbounded read would
 * leave the administration screen loading forever with no retry. The
 * deadline turns that into a rejected read, which each panel already answers
 * as failed. Handed to the shared workspace and session reads as well, so
 * the screen's own call is bounded without changing them for other screens.
 *
 * @param {Parameters<Fetch>[0]} input
 * @param {Parameters<Fetch>[1]} [init]
 * @returns {Promise<Response>}
 */
function adminFetch(input, init) {
  return fetch(input, { ...init, signal: AbortSignal.timeout(STAGED_PAGE_TIMEOUT_MS) });
}

/**
 * One administration-screen read, bounded as above.
 *
 * @param {string} href
 * @param {AdminTally} [tally]  counts the answer, when the caller is a screen read that wants it
 * @returns {Promise<Response>}
 */
function adminRead(href, tally) {
  return adminFetch(href, { credentials: "same-origin" }).then((response) => {
    if (tally && href.startsWith("/api/admin/")) {
      if (response.ok) tally.ok += 1;
      else if (response.status === 403) tally.forbidden += 1;
    }
    return response;
  });
}

/**
 * How the /api/admin reads of one readAdminScreen() call were answered: all
 * of them refused with 403 means the account is no longer an administrator
 * (#1355). Per call, so overlapping screen reads never share a count.
 * @typedef {{ ok: number, forbidden: number }} AdminTally
 */

/**
 * Settles a read into its answer and whether it failed (#1443, the shape
 * #1442 gave the contact read).
 *
 * @template T
 * @param {Promise<T>} read
 * @returns {Promise<{ answer: T | null, failed: boolean }>}
 */
function settle(read) {
  return read.then(
    (answer) => ({ answer, failed: false }),
    () => ({ answer: null, failed: true }),
  );
}

/**
 * A bare admin read, answered as JSON (bounded by the admin fetch's own
 * timeout). For a screen that names its route itself, as the Sign-in
 * providers card does (#1676).
 *
 * @param {string} href
 * @returns {Promise<any>}
 */
export async function readAdminJson(href) {
  return json(await adminRead(href));
}

/**
 * A bare admin command, posted as JSON with the CSRF token and answered as
 * JSON. The caller carries the re-challenge (`currentPassword`) in the body.
 *
 * @param {string} href
 * @param {object} body
 * @returns {Promise<any>}
 */
export async function postAdminJson(href, body) {
  return json(await csrfFetch(href, { body }));
}

/**
 * Sets the limit in whole MB, or goes back to the configured default, and
 * answers with the limit as it now stands.
 *
 * @param {{ action: "set", expectedVersion: number, megabytes: number } | { action: "default", expectedVersion: number }} command
 * @returns {Promise<{ uploadLimit: UploadLimitSettings }>}
 */
export async function commandUploadLimit(command) {
  return json(await csrfFetch("/api/admin/upload-limit", { body: command }));
}

/**
 * Sets the mail limit in whole MB, or goes back to the default (#1388).
 *
 * @param {{ action: "set", expectedVersion: number, megabytes: number } | { action: "default", expectedVersion: number }} command
 * @returns {Promise<{ mailLimit: MailLimitSettings }>}
 */
export async function commandMailLimit(command) {
  return json(await csrfFetch("/api/admin/mail-limit", { body: command }));
}

/**
 * Sets the three export settings, or goes back to every default (#1792).
 *
 * @param {{ action: "set", expectedVersion: number, retentionHours: number, keepPerHousehold: number, maxTotalGigabytes: number } | { action: "default", expectedVersion: number }} command
 * @returns {Promise<{ archiveStorage: ArchiveStorageSettings }>}
 */
export async function commandArchiveStorage(command) {
  return json(await csrfFetch("/api/admin/archive-storage", { body: command }));
}

/**
 * One row of `GET /api/admin/health`'s `services` array
 * (src/server/admin-health.ts, AdministratorServiceHealth) — states and
 * timestamps only, never a hostname, URL or error string.
 *
 * @typedef {object} AdminServiceHealth
 * @property {"database" | "notification-worker" | "mailbox-ingestion" | "virus-scanner" | "document-parser"} id
 * @property {"ok" | "warn" | "down" | "off"} state
 * @property {string} checkedAt
 * @property {?string} [lastSuccessAt]
 * @property {?string} [lastErrorAt]
 * @property {?string} [signaturesAt] virus scanner only: when its loaded signatures were built (#1296)
 */

/**
 * What `GET /api/admin/health` answers (#1000): the real Operations panel
 * rows and the running build's own version stamp, replacing the five
 * invented "healthy" rows `adminFixture.services` drew for the mockup.
 *
 * @typedef {object} AdminHealth
 * @property {{ version: ?string, channel: ?string, revision: ?string }} build
 * @property {AdminServiceHealth[]} services
 */

/**
 * Everything mission control renders (#465): the instance's people (real
 * route), its systems from the workspace (admins see everything, §11), the
 * live mailbox settings (#743), and the parts no route can answer yet —
 * ownership, membership counts — from the admin fixture until #453 makes
 * them real. Live data omits what it cannot know. No join requests: §15-2g
 * moved them to household management, so this screen never asks for them.
 *
 * The admin fixture is fixture mode's alone (the fixture workspace carries
 * `fixtureToday`; a live one never does). On a live instance a read that is
 * refused, breaks or never arrives gives its panel `null` and a true flag in
 * `failed`, never the mockup's values (#1442) — the people list and the
 * public contact included, so a failed read never reads as "nobody" or "not
 * set". Every panel's read is guarded so one that fails never sinks the rest
 * of the screen. The workspace read is the exception: without it there is no
 * screen to draw, so if it fails readAdminScreen() rejects, and both layouts
 * catch that and say Orbit could not load administration, with a retry.
 */
export async function readAdminScreen() {
  /** @type {AdminTally} */
  const tally = { ok: 0, forbidden: 0 };
  const readsBefore = sessionReads;
  const [workspace, session, users, mailbox, sending, contact, uploadLimit, mailLimit, rotation, metadata, recoveryBundle, health, operations, archiveStorage] =
    await Promise.all([
    readWorkspace(adminFetch),
    /* Its own fetch keeps a read that stalled and timed out out of the
       page-wide session cache, so the next retry asks again. A read that
       answers fills that cache, so the first command on this screen does not
       make its own unbounded session read. A failed read is null here and
       `failed.session` below: not knowing who is signed in is not "signed
       out". */
    readSession({}, adminFetch).then((answer) => {
      if (sessionReads === readsBefore) sessionPromise = Promise.resolve(answer);
      return answer;
    }, () => null),
    adminRead("/api/admin/users", tally).then((response) => json(response))
      .then(
        (/** @type {{ users?: { id: string, displayName: string, email?: string, isInstanceAdmin?: boolean, isPrimaryAdministrator?: boolean, disabledAt?: ?string, setupLinkEndsAt?: ?string, metadataStatus?: { email?: string } }[] }} */ body) =>
          body.users ?? [],
      )
      /* null, not []: a failed read is not an instance of nobody (#1442). */
      .catch(() => null),
    readMailboxSettings(tally),
    /* The Sending half of the Mail card (#1629). */
    settle(fetchSendingSettings(tally)),
    fetchContactSettings(tally).then(
      (answer) => ({ answer, failed: false }),
      () => ({ answer: null, failed: true }),
    ),
    settle(fetchUploadLimitSettings(tally)),
    settle(fetchMailLimitSettings(tally)),
    /* An open document-key rotation (#956). Additive: a route that cannot
       answer (fixture harness, older server) means no card, never a sunk
       screen — and "no rotation open" renders as nothing at all. */
    settle(adminRead("/api/admin/documents/rotation", tally).then((response) => json(response))
      .then(
        (/** @type {{ rotation?: { inProgress: boolean, startedAt: string | null, secondKeyLoaded: boolean } }} */ body) =>
          body.rotation ?? null,
      ),
    ),
    /* Locked and damaged Tier 1 metadata (#941), from the health route that
       already answers for the document subsystem rather than a surface of its
       own. Additive on the same terms as the rotation above: a route that
       cannot answer means no cards, never a sunk screen, and an instance with
       nothing wrong renders nothing at all. */
    settle(adminRead("/api/admin/documents/health", tally).then((response) => json(response))
      .then(
        (/** @type {{ health?: { metadata?: MetadataHealth, previewBytes?: ?number, previewsPending?: ?number } }} */ body) =>
          body.health ?? null,
      ),
    ),
    /* Whether a recovery bundle has been recorded for the current document
       KEK (#968, slice 1 of #966). Additive on the same terms as the two
       cards above: a route that cannot answer means no card, never a sunk
       screen. */
    settle(adminRead("/api/admin/recovery-bundle", tally).then((response) => json(response))
      .then(
        (/** @type {{ recoveryBundle?: { exported: boolean, exportedAt: string | null, rotationCompletedAt?: string | null } }} */ body) =>
          body.recoveryBundle ?? null,
      ),
    ),
    /* The real Operations panel and instance strip (#1000). A route that
       cannot answer keeps the fixture's rows under the fixture harness only,
       so the screen the fidelity gate photographs is unchanged; live, the
       panel says it failed (#1442). */
    adminRead("/api/admin/health", tally).then((response) => json(response))
      .then((/** @type {{ health?: AdminHealth }} */ body) => body.health ?? null)
      .catch(() => null),
    /* The document jobs (#1071). Additive on the same terms: a route that
       cannot answer means no jobs card, never a sunk screen. */
    settle(readAdminOperations(tally)),
    /* The exports kept (#1792): the same terms as the upload limit's card. */
    settle(fetchArchiveStorageSettings(tally)),
  ]);
  const primary = workspace.activeHouseholdId ?? workspace.households[0]?.id ?? null;
  const fixtureMode = Boolean(workspace.fixtureToday);
  /* Every admin read the screen made was refused with 403 and none answered:
     the server no longer counts this account an administrator (demoted while
     the screen was open). One panel's 403 among answered reads is just that panel. */
  const forbidden = !fixtureMode && tally.forbidden > 0 && tally.ok === 0;
  /* Real owner names where the members route answers (#453); the fixture's
     stay as the gate's fallback where it doesn't, in fixture mode only. */
  /** @type {Record<string, string>} */
  const owners = fixtureMode ? { ...adminFixture.owners } : {};
  /* Who is in each system, by system id: People says which ones a person is in. */
  /** @type {Record<string, Member[]>} */
  const rosters = {};
  let ownersFailed = false;
  await Promise.all(
    /* A household closed by an import (#1316) is not asked: it would refuse. */
    workspace.households.filter((household) => !household.importInProgress).map(async (household) => {
      try {
        /** @type {Partial<Roster>} */
        const body = await json(
          await adminRead(`/api/households/${household.id}/members`),
        );
        rosters[household.id] = body.members ?? [];
        const owner = (body.members ?? []).find((member) => member.role === "owner");
        if (owner?.displayName) owners[household.id] = owner.displayName;
      } catch {
        /* additive: a household that cannot answer keeps its label, and
           live, the Systems card says some owners could not be read */
        ownersFailed = true;
      }
    }),
  );
  /* Pinned under the fidelity gate exactly like the rest of this file's "ago"
     text (#1000); a real deployment has no fixtureToday and reads the clock. */
  const now = workspace.fixtureToday ? `${workspace.fixtureToday}T12:00:00Z` : new Date().toISOString();
  return {
    forbidden,
    user: session?.user ?? null,
    household: workspace.households.find((one) => one.id === primary) ?? null,
    primary,
    today: todayOf(workspace),
    /* `null` on a live instance whose users read failed (`failed.users`);
       the empty list under the fixture harness, as before. */
    users: users ?? (fixtureMode ? [] : null),
    households: workspace.households,
    /* The mockup's membership summaries: fixture mode only (#1442). */
    peopleMeta: fixtureMode ? adminFixture.peopleMeta : /** @type {Record<string, string>} */ ({}),
    /* Live where the route answers. Where it does not, the mockup's rows
       under the fixture harness only, so the screen the fidelity gate
       photographs is unchanged (#465, §15); on a live instance `null`, and
       the panel says it could not be read (#1442). */
    relay: mailbox ? relayRowsOf(mailbox) : fixtureMode ? adminFixture.relay : null,
    /* How Orbit sends (#1629). Null under fixtures and where the route did
       not answer; `failed.sending` tells the two apart on a live instance. */
    sending: sending.answer,
    /* Same contract, for the Operations panel and instance strip (#1000).
       Under the fixture harness the mockup's values win even where the
       routes now answer (#1697): the photographed screen does not move. */
    services: fixtureMode ? adminFixture.services : health ? serviceRowsOf(health, now) : null,
    instance: fixtureMode ? adminFixture.instance : health ? instanceLineOf(health.build) : null,
    /* Which panels' reads did not answer on a live instance. Always all
       false in fixture mode, whose fallbacks are the photographed screen. */
    failed: {
      /* The session read itself, so the screen can say it does not know who
         is signed in and offer a retry rather than draw them signed out. */
      session: !fixtureMode && session === null,
      relay: !fixtureMode && !mailbox,
      services: !fixtureMode && !health,
      instance: !fixtureMode && !health,
      owners: !fixtureMode && ownersFailed,
      users: !fixtureMode && users === null,
      /* A contact the route answers as unset is not a failure. */
      contact: !fixtureMode && contact.failed,
      /* The #1443 cards: a refused, broken or unanswered read, never an
         answered one with nothing in it (no rotation open, metadata fine). */
      uploadLimit: !fixtureMode && uploadLimit.failed,
      mailLimit: !fixtureMode && mailLimit.failed,
      archiveStorage: !fixtureMode && archiveStorage.failed,
      sending: !fixtureMode && sending.failed,
      operations: !fixtureMode && operations.failed,
      rotation: !fixtureMode && rotation.failed,
      metadata: !fixtureMode && metadata.failed,
      recoveryBundle: !fixtureMode && recoveryBundle.failed,
    },
    /* The answer itself, for the pocket's per-service callout (#1123): when
       each service was last checked, last succeeded and last failed. Null
       where the route cannot answer, and the callout then says only the row. */
    health: fixtureMode ? null : health,
    now,
    operations: operations.answer,
    /* Systems whose deletion is asked for and still inside its window
       (#1001, §19): an instance administrator's workspace lists every one. */
    recoverable: workspace.recoverableHouseholds ?? [],
    mailbox,
    contact: contact.answer,
    uploadLimit: uploadLimit.answer,
    mailLimit: mailLimit.answer,
    archiveStorage: archiveStorage.answer,
    rotation: rotation.answer,
    metadata: metadata.answer?.metadata ?? null,
    /* The kept page previews (#1433 D20), from the same health answer:
       Orbit's own derived data, outside every quota, so the administrator
       sees what it costs and how much is still being drawn. Null figures are
       a health read that could not reach the database: the rows say unknown;
       an absent field is an older server: no rows. */
    previews: metadata.answer && metadata.answer.previewBytes !== undefined
      ? { bytes: metadata.answer.previewBytes ?? null, pending: metadata.answer.previewsPending ?? null }
      : null,
    recoveryBundle: recoveryBundle.answer,
    owners,
    rosters,
  };
}

/**
 * One document job as `GET /api/admin/operations` reports it (#1071): its
 * kind only, never the document's name (owner, 2026-09-19), and a bounded
 * failure code rather than the raw error.
 *
 * @typedef {object} AdminDocumentJob
 * @property {string} id
 * @property {"scan" | "encrypt" | "purge" | "reconcile" | "rewrap" | "preview"} kind
 * @property {"pending" | "processing" | "retry" | "completed" | "failed" | "cancelled"} status
 * @property {number} attempts
 * @property {?string} lastErrorCode
 * @property {?string} nextAttemptAt
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * One mail test's stored last result (#1071): the server keeps it so the
 * pill survives a reload. `result` is the same bounded word the live test
 * answers with (`testVerdict` in ./words.js turns it into a pill).
 *
 * @typedef {object} MailProbeResult
 * @property {string} result
 * @property {string} at
 */

/**
 * The part of the operations snapshot the administration screen reads.
 *
 * @typedef {object} AdminOperations
 * @property {AdminDocumentJob[]} documentJobs      the 25 most recently touched
 * @property {Record<string, number>} documentJobCounts
 * @property {{ mailbox: MailProbeResult | null, relay: MailProbeResult | null }} mailProbes
 * @property {{ source: "ui" | "imported" | null, importSkipped: { reason: "key_unavailable" | "lines_unusable" } | null, importedFromEnvironment: boolean }} [mailSending]
 *   how Orbit sends (#1629): where the row came from, and why this start could not copy the SMTP_* lines
 */

/**
 * The operations snapshot (#735 port, #1071).
 *
 * @param {AdminTally} [tally]  counts the answer, when the caller is a screen read that wants it
 * @returns {Promise<AdminOperations>}
 */
export async function readAdminOperations(tally) {
  /** @type {{ operations?: AdminOperations }} */
  const body = await json(await adminRead("/api/admin/operations", tally));
  if (!body.operations) throw new Error("no operations snapshot");
  return body.operations;
}

/**
 * Retry one failed document job. The server refuses anything that is no
 * longer in the status the caller last saw (409 `operation_conflict`).
 *
 * @param {string} jobId
 * @param {AdminDocumentJob["status"]} expectedStatus
 */
export async function retryDocumentJob(jobId, expectedStatus) {
  return json(await csrfFetch(`/api/admin/operations/document-jobs/${encodeURIComponent(jobId)}`, {
    body: { action: "retry", expectedStatus },
  }));
}

/**
 * The two live mail tests (#1071): the incoming mailbox (the IMAP verify and
 * the relay half together) and the outbound relay. Each answers one bounded
 * word. The server does not keep the answer.
 *
 * @param {"mailbox" | "relay"} which
 * @returns {Promise<{ result: string }>}
 */
export async function testMail(which) {
  return json(await csrfFetch(`/api/admin/operations/${which === "mailbox" ? "imap-test" : "smtp-test"}`));
}

/**
 * Disable or enable a person's account (`PATCH /api/admin/users`).
 *
 * @param {string} userId
 * @param {boolean} disabled
 */
export async function setUserDisabled(userId, disabled) {
  return json(await csrfFetch("/api/admin/users", { method: "PATCH", body: { userId, disabled } }));
}

/**
 * Give or remove a person's administrator access (`PUT /api/admin/users`,
 * #1633). Challenged under ADR-0023 §5, intent `administrator_set`:
 * `currentPassword` is the acting administrator's own, absent for an
 * OIDC-only administrator who carries a step-up proof cookie instead.
 *
 * @param {string} userId
 * @param {boolean} administrator
 * @param {string} [currentPassword]
 */
export async function setUserAdministrator(userId, administrator, currentPassword) {
  return json(await csrfFetch("/api/admin/users", {
    method: "PUT",
    body: { userId, administrator, ...(currentPassword === undefined ? {} : { currentPassword }) },
  }));
}

/**
 * Turn a system's deletion back inside its window (#1001, §19). An instance
 * administrator's act, drawn on administration only ("57 admin only").
 *
 * @param {string} householdId
 */
export async function restoreHousehold(householdId) {
  return json(await csrfFetch(`/api/households/${householdId}/lifecycle`, { body: { action: "restore" } }));
}

/**
 * Delete a system for good now, skipping the rest of its window (#1001). The
 * typed name goes over as `confirmation` and the SERVER compares it.
 *
 * @param {string} householdId
 * @param {string} confirmation
 */
export async function hardDeleteHousehold(householdId, confirmation) {
  return json(await csrfFetch(`/api/households/${householdId}/lifecycle`, {
    body: { action: "hard_delete", confirmation },
  }));
}

/**
 * The Tier 1 metadata section of GET /api/admin/documents/health (#941).
 * Counts and one boolean: no table, column, row or household crosses this
 * boundary, because per-occurrence detail belongs in the administrator
 * diagnostics and this screen is the aggregate.
 *
 * @typedef {object} MetadataHealth
 * @property {boolean} locked
 * @property {number} lockedItems
 * @property {number} lockedReceipts
 * @property {number} damagedValues
 * @property {number} damagedItems
 * @property {number} damagedReceipts
 * @property {number} damagedDocuments
 */

/**
 * The Mailbox half's rows of the Mail card, as words rather than fields. Deliberately bounded:
 * the collection domain is the account's own domain, not any member's
 * address, and nothing here can carry a credential.
 *
 * @param {MailboxSettings} mailbox
 * @returns {[string, string, string | null][]}
 */
function relayRowsOf(mailbox) {
  const domain = mailbox.accountUser.split("@")[1] ?? "";
  const pollWords = `polling every ${mailbox.pollSeconds}s`;
  return [
    ["collection domain", domain || "not set", null],
    [
      "ingest",
      mailbox.enabled ? `enabled · ${pollWords}` : mailbox.configured ? "disabled" : "not set up",
      mailbox.enabled ? "on" : null,
    ],
    ["mailbox", mailbox.configured ? `${mailbox.accountUser} · ${mailbox.mailbox}` : "no mailbox set", null],
    ["credential", mailbox.hasPassword ? "stored, encrypted" : "not set", null],
    ["last check", mailbox.health.status.replaceAll("_", " "), null],
  ];
}

/** Plain-English names for the Operations panel rows (#1000). */
const SERVICE_NAMES = /** @type {Record<AdminServiceHealth["id"], string>} */ ({
  database: "database",
  "notification-worker": "notification worker",
  "mailbox-ingestion": "mailbox ingestion",
  "virus-scanner": "virus scanner",
  "document-parser": "document parser",
});

/**
 * The dot colour for each state, named for the CSS custom properties the
 * `.svc i` rule reads via `var(--{tone})` (administration.css) — this
 * palette's tone words, not a generic ok/warn/bad the theme has never
 * defined. `--ink-quiet` (a muted grey, used elsewhere as inactive text) doubles
 * as the "off" dot: deliberately disabled or unconfigured is not a fault.
 */
const SERVICE_TONES = /** @type {Record<AdminServiceHealth["state"], string>} */ ({
  ok: "ok",
  warn: "warm",
  down: "overdue",
  off: "ink-quiet",
});

/** The documented switch that turns the private scanner back on (#1170). */
const SCANNER_REMEDY = "scripts/configure.sh --set-scanner on";

/** Rows for the workers (notification, mailbox ingestion): last outcome, in words. */
const WORKER_IDS = /** @type {const} */ (["notification-worker", "mailbox-ingestion"]);

/** @param {AdminServiceHealth} service @param {string} now */
function serviceDetailOf(service, now) {
  const isWorker = /** @type {readonly string[]} */ (WORKER_IDS).includes(service.id);
  // #1170: the scanner off is the operator's choice, not a fault; the row
  // says so and how to turn it back on, quietly, and nowhere else.
  if (service.state === "off" && service.id === "virus-scanner") return `off by choice · recommended: ${SCANNER_REMEDY}`;
  if (service.state === "off") return "not enabled";
  if (service.state === "down") return isWorker ? "stopped" : "unreachable";
  if (service.state === "warn" && service.id === "virus-scanner") {
    // Old signatures, or a reply that gave no date at all (#1296).
    return service.signaturesAt ? `out of date · signatures ${ago(service.signaturesAt, now)}` : "signature age unknown";
  }
  if (service.state === "warn") {
    return service.lastErrorAt ? `retrying · last error ${ago(service.lastErrorAt, now)}` : "retrying";
  }
  if (isWorker && service.lastSuccessAt) return `running · last success ${ago(service.lastSuccessAt, now)}`;
  return "healthy";
}

/**
 * The Operations panel rows, from `GET /api/admin/health` (#1000). Same tuple
 * shape the fixture used (`[tone, name, detail]`), so the template that reads
 * `view.services` is unchanged either way.
 *
 * @param {AdminHealth} health
 * @param {string} now
 * @returns {[string, string, string][]}
 */
function serviceRowsOf(health, now) {
  return health.services.map((service) => [
    SERVICE_TONES[service.state] ?? "ink-quiet",
    SERVICE_NAMES[service.id] ?? service.id,
    serviceDetailOf(service, now),
  ]);
}

/**
 * The instance strip, from the running build's own version stamp rather than
 * the fixture's literal "ORBIT v1.3.0 · CHANNEL preview · REVISION fd6a7e6"
 * (#1000). Any part the build does not know is omitted, never invented.
 *
 * @param {{ version: ?string, channel: ?string, revision: ?string }} build
 * @returns {string}
 */
function instanceLineOf(build) {
  const parts = [];
  if (build.version) parts.push(`ORBIT ${build.version}`);
  if (build.channel) parts.push(`CHANNEL ${build.channel}`);
  if (build.revision) parts.push(`REVISION ${build.revision.slice(0, 7)}`);
  parts.push("self-hosted — nothing leaves this machine");
  return parts.join(" · ");
}

/**
 * The same three parts without their labels or the self-hosted line, for
 * the About page's Orbit row (#1256): "0.3.0 · preview · fd6a7e6". Empty
 * when the build knows none of them.
 *
 * @param {{ version: ?string, channel: ?string, revision: ?string }} build
 * @returns {string}
 */
export function buildLineOf(build) {
  return [build.version, build.channel, build.revision?.slice(0, 7)].filter(Boolean).join(" · ");
}

/**
 * @typedef {{
 *   build: { version: ?string, channel: ?string, revision: ?string, image: ?string },
 *   node: ?string,
 *   sidecars: { id: "postgres" | "tika" | "clamav" | "ollama", state: "running" | "off", version: ?string }[],
 * }} AboutFacts
 */

/**
 * What this Orbit runs on (#1256), from `GET /api/about`.
 *
 * @returns {Promise<AboutFacts>}
 */
export async function readAbout() {
  /** @type {{ about: AboutFacts }} */
  const body = await json(await fetch("/api/about", { credentials: "same-origin" }));
  return body.about;
}

/**
 * #1419 (design/v19/held-paper/round-1, P): a held paper's row word, last in
 * its meta; the rows draw it in the warm tone.
 */
export const HELD_WORD = "waiting";

/**
 * The word a paper's row adds when it cannot simply be read (#1319): the
 * preview card's own honest states (belt.js documentPreviewStateOf), said
 * in the drawer's meta so the row tells you before you press it.
 * @param {DocumentSummary} doc
 * @returns {?string}
 */
const stateWordOf = (doc) => {
  if (doc.lifecycle === "pending_deletion") return "removed";
  if (doc.lifecycle === "rejected") return "refused";
  /* #1419: held while the scanner is down is its own state, not a long scan. */
  if (!doc.ready && doc.scanHeld) return HELD_WORD;
  if (!doc.ready) return "scanning";
  return null;
};

/**
 * "added 12 Jun", or nothing for a paper not yet available (scanning or held,
 * #1419): the server sends no date then, and the drawer leaves out a part it
 * lacks rather than inventing one ("01 Jan" was the epoch).
 * @param {DocumentSummary} doc
 */
const addedWords = (doc) => (doc.availableAt ? `added ${dayMonth(doc.availableAt)}` : null);

/**
 * One paper as the desk's item drawer lists it (#1319, design/v19/
 * belt-purpose/round-3): `added 12 Jun · 240 KB`, the honest state word
 * after it, and underneath everything the preview and the reader need.
 * @param {DocumentSummary} doc
 * @returns {DrawerDocument}
 */
export function drawerDocumentOf(doc) {
  return {
    ...documentRowOf(doc),
    meta: [addedWords(doc), sizeLabel(doc.sizeBytes), stateWordOf(doc)]
      .filter(Boolean).join(" · "),
  };
}

/**
 * One item, or null. A membership test against data the session already sees
 * — never a request built from the URL — so an unknown id is a 404, not a
 * probe: there deliberately is no item-by-id route to widen (#451). The
 * documents join uses the household id the membership test just proved.
 * `version`/`updatedAt`/`snoozedUntil` ride along for #424's writes.
 *
 * @param {string} id  an item id, or (#434) a mail-in receipt id
 * @param {Workspace} [workspace]  a workspace the caller already holds, so
 *   it is not read a second time (#1151 W2-Q4)
 * @returns {Promise<?ItemView>}
 */
export async function readItem(id, workspace) {
  workspace ??= await readWorkspace();
  for (const household of workspace.households) {
    const item = (household.items ?? []).find((one) => one.id === id);
    if (!item) continue;
    const sections = new Map((household.sections ?? []).map((s) => [s.id, s.name]));
    /** @type {{ documents?: DocumentSummary[] }} */
    const body = await json(
      await fetch(`/api/households/${household.id}/items/${item.id}/documents`, {
        credentials: "same-origin",
      }),
    );
    return {
      ...item,
      householdId: household.id,
      today: todayOf(workspace, household.id),
      section: sections.get(item.sectionId) ?? null,
      documents: (body.documents ?? []).map(drawerDocumentOf),
    };
  }
  /* #434: the id may be a mail-in receipt — a suggestion opens in the same
     view, amendable, with accept-into-orbit instead of the item actions. */
  try {
    const inbox = await readInbox();
    const suggestion = receiptSuggestionsOf(inbox.receipts).find((one) => one.receiptId === id);
    if (suggestion) {
      const receipt = inbox.receipts.find((one) => one.id === id);
      return {
        ...suggestion,
        suggestion: true,
        /* #941: the amend-then-accept card has to know when Orbit cannot read
           the message it is offering to amend. */
        metadataStatus: receipt?.metadataStatus ?? null,
        proposal: receipt?.proposal ?? {},
        attachmentCount: receipt?.attachmentCount ?? 0,
        /* The workspace's date, pinned under fixtures: the pocket's review
           card counts the days to burn-up from it (round 3 §4). */
        today: todayOf(workspace),
      };
    }
  } catch {
    /* the inbox being unreachable must read as "no such item", not a crash */
  }
  return null;
}

/**
 * One item's papers, for the pocket home's item sheet and search (#1119,
 * #1057): the per-item documents route readItem already reads,
 * with each paper's id kept so a row can say which one it means. The
 * household id comes from the home view the caller already holds, which the
 * route's own membership check still guards. Each paper carries the belt's
 * own row too (#1319, belt.js documentRowOf), so the phone's drawer opens it
 * in the same preview card and reader the desk's does.
 *
 * @param {string} householdId
 * @param {string} itemId
 * @returns {Promise<(import('./belt.js').BeltDocumentRow & { itemId: string, meta: string })[]>}
 */
export async function readItemDocuments(householdId, itemId) {
  /** @type {{ documents?: DocumentSummary[] }} */
  const body = await json(
    await fetch(`/api/households/${encodeURIComponent(householdId)}/items/${encodeURIComponent(itemId)}/documents`, {
      credentials: "same-origin",
    }),
  );
  return (body.documents ?? []).map((doc) => ({
    /* #1319: the belt's own row first, so a paper in the phone's drawer
       opens the same preview and reader; the search's own words after. */
    ...documentRowOf(doc),
    id: doc.id,
    itemId,
    name: doc.displayName,
    meta: [
      sizeLabel(doc.sizeBytes),
      addedWords(doc),
      stateWordOf(doc),
    ].filter(Boolean).join(" · "),
  }));
}

/**
 * Attaches a file to an item the server already holds (#1245): the same
 * per-item documents route, as a raw-body upload — the filename travels
 * encoded in a header because the body is the file's own bytes.
 *
 * `documentId` is the caller's, minted once per file: a retry after a lost
 * answer sends the same id with the same bytes, and the route's idempotency
 * (document-repository.ts `uploadItemDocument`) hands back the document it
 * already holds instead of storing a second copy. A 202 (held for a scan
 * retry) is still an attached document, so only a refusal throws. A stale
 * CSRF token is retried once, as applyCommand does.
 *
 * @param {string} householdId
 * @param {string} itemId
 * @param {File} file
 * @param {string} documentId
 * @param {{ retryCsrf?: boolean }} [options]
 * @returns {Promise<DocumentSummary>}
 */
export async function attachItemDocument(householdId, itemId, file, documentId, { retryCsrf = true } = {}) {
  const response = await postDocumentBytes(
    `/api/households/${encodeURIComponent(householdId)}/items/${encodeURIComponent(itemId)}/documents`,
    file,
    { "x-orbit-document-id": documentId },
    { retryCsrf },
  );
  /** @type {{ document: DocumentSummary }} */
  const body = await json(response);
  return body.document;
}

/**
 * Stages a file for an item that is about to be created (#1406): the
 * household's documents route stores, scans and seals it with no item yet,
 * and the create form's one `item.upsert` names it in `documentIds`, so the
 * item and its document are saved together or not at all. The ciphertext is
 * sealed under the draft item's id (`x-orbit-item-id`), so only that item
 * can bind it.
 *
 * `documentId` is minted once per file picked and `itemId` once per draft, so
 * a retry sends both again and the route hands back what it already holds. A
 * 202 (held for a scan retry) is still staged; only a refusal or a failed
 * send throws, with the server's status so the form can tell a refused file
 * (413/415/422) from one that never got a verdict.
 *
 * @param {string} householdId
 * @param {File} file
 * @param {string} documentId
 * @param {string} itemId  the draft item's id
 * @param {{ retryCsrf?: boolean }} [options]
 * @returns {Promise<DocumentSummary>}
 */
export async function stageDocument(householdId, file, documentId, itemId, { retryCsrf = true } = {}) {
  const response = await postDocumentBytes(
    `/api/households/${encodeURIComponent(householdId)}/documents`,
    file,
    { "x-orbit-document-id": documentId, "x-orbit-item-id": itemId },
    { retryCsrf },
  );
  /** @type {{ document: DocumentSummary }} */
  const body = await json(response);
  return body.document;
}

/**
 * One raw-body file POST, the shape all four document routes take: the
 * bytes are the body, so the filename travels encoded in a header, with
 * the CSRF token and whatever else the route asks for. A stale CSRF token
 * is retried once, as applyCommand does. The caller reads the response —
 * one answers JSON, one an image.
 *
 * @param {string} url
 * @param {File} file
 * @param {Record<string, string>} headers
 * @param {{ retryCsrf?: boolean, signal?: AbortSignal }} [options]
 * @returns {Promise<Response>}
 */
async function postDocumentBytes(url, file, headers, { retryCsrf = true, signal } = {}) {
  const { csrfToken } = await readSession();
  const response = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "content-type": file.type || "application/octet-stream",
      "x-csrf-token": csrfToken,
      "x-orbit-filename": encodeURIComponent(file.name),
      ...headers,
    },
    body: file,
    signal,
  });
  if (response.status === 403 && retryCsrf) {
    await readSession({ refresh: true });
    return postDocumentBytes(url, file, headers, { retryCsrf: false, signal });
  }
  return response;
}

/**
 * Page one of a file the create form has just been given, before any item
 * exists for it (#1245): the household's pre-attachment preview route draws
 * it from the bytes and keeps nothing. The picture comes back as an object
 * URL for an `<img>`; the caller revokes it when the sheet is cleared.
 * `scanned` is false only where the instance has scanning switched off —
 * the lane says "scanned clean" only when something scanned it.
 *
 * The route answers NDJSON as each stage ends (ADR-0033 step 5): first the
 * virus check, which `onStage("scanned", { scanned })` reports the moment
 * its line arrives so the card can say Orbit has moved on to the preview,
 * then the picture itself, or the server's own words if it could not be
 * drawn. A refusal before the scan finished is an ordinary JSON error.
 *
 * @param {string} householdId
 * @param {File} file
 * @param {{ signal?: AbortSignal, onStage?: (stage: "scanned", detail: { scanned: boolean }) => void }} [options]
 * @returns {Promise<{ url: string, scanned: boolean }>}
 */
export async function previewPickedDocument(householdId, file, { signal, onStage } = {}) {
  const response = await postDocumentBytes(
    `/api/households/${encodeURIComponent(householdId)}/item-document-preview`,
    file,
    { "x-orbit-declared-bytes": String(file.size) },
    { signal },
  );
  if (!response.ok) await json(response); /* throws the server's own words */
  const unreachable = () => new WorkspaceError(`Orbit's answer couldn't be read (${response.status})`, { status: response.status });
  let scanned = false;
  for await (const event of ndjsonLines(response, unreachable)) {
    if (event.error) {
      throw new WorkspaceError(
        typeof event.error.message === "string" ? event.error.message : `Orbit answered ${response.status} but didn't say why`,
        { status: response.status, code: typeof event.error.code === "string" ? event.error.code : undefined },
      );
    }
    if (event.stage === "scanned") {
      scanned = event.scanned === true;
      onStage?.("scanned", { scanned });
    } else if (event.stage === "preview") {
      if (!PREVIEW_MEDIA_TYPES.has(event.mediaType) || typeof event.bytes !== "string") {
        throw new WorkspaceError("Orbit could not draw a picture of this document", { status: response.status, code: "document_preview_failed" });
      }
      let bytes;
      try {
        bytes = Uint8Array.from(atob(event.bytes), (char) => char.charCodeAt(0));
      } catch {
        throw unreachable();
      }
      return { url: URL.createObjectURL(new Blob([bytes], { type: event.mediaType })), scanned };
    }
  }
  /* The stream ended without a picture or an error: something answered
     that was never the whole route. */
  throw unreachable();
}

/** The only pictures the preview route draws; anything else is refused. */
const PREVIEW_MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/svg+xml"]);

/**
 * The JSON objects of an NDJSON body, one per line, as they arrive. A line
 * that is not a JSON object means whatever answered was not Orbit's route.
 *
 * @param {Response} response
 * @param {() => Error} unreachable
 * @returns {AsyncGenerator<Record<string, any>>}
 */
async function* ndjsonLines(response, unreachable) {
  if (!response.body) throw unreachable();
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  /** @param {string} text */
  const parse = (text) => {
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      throw unreachable();
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw unreachable();
    return value;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        const text = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (text) yield parse(text);
        newline = pending.indexOf("\n");
      }
    }
    if (pending.trim()) yield parse(pending.trim());
  } finally {
    /* Stopping early (a picture, an error) lets the rest of the body go. */
    reader.cancel().catch(() => undefined);
  }
}

/**
 * What the picked file says, read before any item exists for it (#1245):
 * the household's inspection route scans and extracts the bytes and keeps
 * nothing. Started from the same pick as `previewPickedDocument`, so the
 * page is on screen while this is still reading.
 *
 * @typedef {object} PickedDocumentSuggestion
 * @property {string} field      "title" | "subtype" | "provider" | "reference" | "cost" | "dueDate" | "scheduleKind" | "recurrenceMonths"
 * @property {string} value
 * @property {string} source
 * @property {string} confidence
 *
 * @typedef {object} PickedDocumentInspection
 * @property {boolean} extracted
 * @property {PickedDocumentSuggestion[]} suggestions
 * @property {string} [message]       the honest reason nothing (or less) was read
 * @property {"attachable" | "rejected"} attachmentDisposition
 *
 * @param {string} householdId
 * @param {File} file
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<PickedDocumentInspection>}
 */
export async function inspectPickedDocument(householdId, file, { signal } = {}) {
  const response = await postDocumentBytes(
    `/api/households/${encodeURIComponent(householdId)}/item-document-inspection`,
    file,
    { "x-orbit-declared-bytes": String(file.size) },
    { signal },
  );
  return json(response);
}

/**
 * The signed-in user's mail-in relay (#432), live from
 * `GET /api/settings/mail-relay`.
 *
 * The server speaks in bounded words — a fixed `listening` phrase, a bare
 * timestamp, an "enabled"/"paused" ingest flag — and never in hosts, ports,
 * mailboxes or config values. This maps that to the three sentences the
 * screens render, degrading honestly where the server cannot yet answer:
 * an arrival has no document name until #467, so live data shows the elapsed
 * time alone where the mockup showed "policy-schedule.pdf · 2d ago".
 *
 * The address is capability-bearing — anyone holding it can post into this
 * user's review queue — so it is never cached here, only rendered. What is
 * kept is the answer's `ETag` (#1848 W-R1): the generation the address came
 * from, a count that names no one, which the next rotate sends as `If-Match`.
 *
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<Relay>}
 */
export async function readRelay({ signal } = {}) {
  const response = await fetch("/api/settings/mail-relay", { credentials: "same-origin", ...(signal ? { signal } : {}) });
  /** @type {{ relay?: { address?: string, listening?: string, lastReceivedLabel?: string, lastReceived?: string, ingest?: string, adminPaused?: boolean, sender?: RelaySender | null, senders?: RelaySenderRow[] } }} */
  const body = await json(response);
  keepRelayTag(response);
  const relay = body.relay ?? {};
  return {
    /* No address is a real answer, not a gap: mail-in may be off. */
    address: relay.address ?? NO_ADDRESS,
    status: relay.listening ?? UNAVAILABLE_RELAY.status,
    lastReceived:
      relay.lastReceivedLabel
      ?? (relay.lastReceived ? ago(relay.lastReceived, new Date().toISOString()) : "nothing yet"),
    ingest: relay.ingest ?? UNAVAILABLE_RELAY.ingest,
    adminPaused: relay.adminPaused === true,
    sender: relay.sender ?? null,
    senders: relay.senders ?? [],
  };
}

/**
 * Rotates the signed-in member's own relay address (ADR-0017 slice 3, #744).
 *
 * The body carries an action and NOTHING ELSE — no user, no generation, no
 * address. The endpoint acts on the session's own member and cannot be asked
 * to act on anyone else, and the seam must not be the place that changes that.
 * A rotate or cut off sends the last read's `ETag` as `If-Match` (#1848 W-R1),
 * so a press made against an address that has since changed rotates nothing.
 *
 * `rotate` keeps the old address collecting for fourteen days so mail already
 * on its way still arrives; `cutOff` stops it immediately, which is what a
 * leaked address needs. The answer is the same shape `readRelay` returns,
 * carrying the NEW address for the member to save.
 *
 * `pause` and `resume` (ADR-0017 slice 5, #746) go through the same endpoint
 * and the same rule: the session names the member, the body names only what to
 * do. Paused, mail addressed to them is recorded and held; resuming stages all
 * of it exactly once.
 *
 * @param {"rotate" | "cut_off" | "pause" | "resume"} action
 * @returns {Promise<Relay>}
 */
export async function rotateRelay(action) {
  const conditional = action === "rotate" || action === "cut_off";
  const response = await csrfFetch("/api/settings/mail-relay", {
    method: "PUT",
    body: { action },
    ...(conditional && relayTag ? { headers: { "if-match": relayTag } } : {}),
    ...(action === "rotate" ? { signal: AbortSignal.timeout(STAGED_PAGE_TIMEOUT_MS) } : {}),
  });
  /** @type {{ relay?: { address?: string, listening?: string, lastReceived?: string, ingest?: string, adminPaused?: boolean, sender?: RelaySender | null, senders?: RelaySenderRow[] } }} */
  /* Pause and resume (#1991): an unworded refusal is shown as what Orbit saw, not json's stand-in. */
  const body = await (action === "pause" || action === "resume" ? jsonSpokenOnly(response) : json(response));
  keepRelayTag(response);
  const relay = body.relay ?? {};
  return {
    address: relay.address ?? NO_ADDRESS,
    status: relay.listening ?? UNAVAILABLE_RELAY.status,
    lastReceived: relay.lastReceived ? ago(relay.lastReceived, new Date().toISOString()) : "nothing yet",
    ingest: relay.ingest ?? UNAVAILABLE_RELAY.ingest,
    adminPaused: relay.adminPaused === true,
    sender: relay.sender ?? null,
    senders: relay.senders ?? [],
  };
}

/** The relay's last `ETag`, sent back as `If-Match` (#1848 W-R1); null until a read gives one. */
/** @type {string | null} */
let relayTag = null;

/** @param {Response} response */
function keepRelayTag(response) {
  const tag = response.headers?.get?.("etag");
  if (tag) relayTag = tag;
}

/**
 * Rotates the relay address, and when the outcome is unknown, finds it out
 * (#1810 W-R2). Standard pattern: re-read after an unknown-outcome write. A
 * refusal (4xx) is the server's answer and is thrown as it is; anything else
 * (no answer at all, a 5xx, a lost response) may have applied, so the relay
 * is read again and its address compared with the one held before. A 412
 * (#1848 W-R1) is a refusal: the relay moved on since this screen read it,
 * so the relay is read again to show its current address, but this press
 * did not rotate it and `rotated` is false whatever the address now is
 * (#1879 W-F1); another tab's rotate is not this one's. Answers the relay to
 * show and whether it rotated; `relay` is null when even the re-read could
 * not answer, or answered with no address, and nothing is known.
 *
 * @param {string} before the address shown before the rotate
 * @returns {Promise<{ relay: Relay | null, rotated: boolean | null }>}
 */
export async function rotateRelayReconciled(before) {
  let refused = false;
  try {
    return { relay: await rotateRelay("rotate"), rotated: true };
  } catch (error) {
    const status = error instanceof WorkspaceError ? error.status : undefined;
    if (status !== undefined && status >= 400 && status < 500 && status !== 412) throw error;
    refused = status === 412;
  }
  try {
    const relay = await readRelay({ signal: AbortSignal.timeout(STAGED_PAGE_TIMEOUT_MS) });
    /* A re-read naming no address confirms nothing: it is not a new one. */
    if (relay.address === NO_ADDRESS) return { relay: null, rotated: null };
    return { relay, rotated: refused ? false : relay.address !== before };
  } catch {
    return { relay: null, rotated: null };
  }
}

/** What a rotate says when the server refused it (#1151 W2-R6). */
export const ROTATE_UNCHANGED = "not rotated — your address is unchanged. try again";
/** What a rotate says when the member is over the rotation limits (#1848 W-R1). */
export const ROTATE_LIMITED = "not rotated — rotated too often lately. your address is unchanged; try again later";
/** What a rotate says when its outcome was unknown and the re-read shows the old address (#1848 W-R1). */
export const ROTATE_NOT_CONFIRMED = "rotate not confirmed — your address still reads the same. try again";
/** What a rotate says when this press did not rotate but the address shown now differs from the one before it (#1879). */
export const ROTATE_ALREADY_CHANGED = "not rotated — your address had already changed, so this is the new one. nothing more to do";
/** What a rotate says when neither it nor the re-read after it answered. */
export const ROTATE_UNKNOWN = "rotate not confirmed — Orbit didn't answer. reload to see your address";

/**
 * `json`, but a refusal the engine did not word carries an empty message (and
 * its status): `json` fills in a "didn't say why" sentence of its own when the
 * engine sent none, and that is not the engine's to show as if it were (#1991).
 * @template T
 * @param {Response} response
 * @returns {Promise<T>}
 */
async function jsonSpokenOnly(response) {
  const spoken = response.ok
    ? ""
    : await response.clone().json().then((body) => body?.error?.message, () => "");
  try {
    return await json(response);
  } catch (error) {
    if (error instanceof WorkspaceError && !(typeof spoken === "string" && spoken.trim())) {
      throw new WorkspaceError("", { status: error.status, code: error.code });
    }
    throw error;
  }
}

/**
 * Sends the check email to the signed-in member's registered address (#1410,
 * ADR-0017 decision 7c).
 *
 * NO BODY, and none to send: the address a member forwards from is the one
 * their account is registered with, so the session names the member and the
 * server names the address. Answers 202 with where the mail went and when its
 * link lapses; the refusals reach the caller as a WorkspaceError carrying the
 * server's status, code and the engine's own words (ADR-0034 decision 4), which
 * the screen shows as they arrive. A refusal the engine did not word (a proxy
 * page, a bare string) carries an empty message.
 *
 * An extra address (#1650) is named by its row's `id`, never by the address:
 * the server only sends to a row of the session's own member.
 *
 * @param {string} [id]  one of the member's own rows; absent, the sign-in row
 * @returns {Promise<{ address: string, expiresAt: string }>}
 */
export async function sendSenderCheck(id) {
  const response = await csrfFetch("/api/settings/mail-relay/verification", id === undefined ? {} : { body: { id } });
  return jsonSpokenOnly(response);
}

/**
 * Adds another address the signed-in member sends from (#1650). The body
 * carries the address and nothing else: the session names the member. The
 * add sends the new row's check mail at once (#2076). Answers the member's
 * whole list, the sign-in row first, and whether the check went out: `checkSent`,
 * or `checkRefusal` with the server's own words when it was refused or failed
 * (the row is then added and unchecked); neither when nothing was added. A
 * refusal of the add itself (not an address, five already, an address that
 * cannot be added) reaches the caller as a WorkspaceError carrying the
 * server's own words.
 *
 * @param {string} address
 * @returns {Promise<{ senders: RelaySenderRow[], checkSent?: boolean, checkRefusal?: { code: string, message: string } }>}
 */
export async function addSender(address) {
  /** @type {{ senders?: RelaySenderRow[], checkSent?: boolean, checkRefusal?: { code: string, message: string } }} */
  const body = await jsonSpokenOnly(await csrfFetch("/api/settings/mail-relay/senders", { body: { address } }));
  return { ...body, senders: body.senders ?? [] };
}

/**
 * Removes one of the member's extra sending addresses by its row's id
 * (#1650); the sign-in row is never removable, and the server refuses it.
 * Answers the member's whole list.
 *
 * @param {string} id
 * @returns {Promise<RelaySenderRow[]>}
 */
export async function removeSender(id) {
  /** @type {{ senders?: RelaySenderRow[] }} */
  const body = await jsonSpokenOnly(await csrfFetch(`/api/settings/mail-relay/senders/${encodeURIComponent(id)}`, { method: "DELETE" }));
  return body.senders ?? [];
}

/**
 * What the relay's CHROME says when the endpoint cannot be reached. The relay
 * screen itself lets the failure surface — its whole subject is the relay —
 * but the inbox's relaybar and the helm's card are summaries, and an
 * unreachable summary must not sink the screen around it (the readInbox
 * precedent). It says it does not know, which is deliberately not the same
 * word as "not listening". `unavailable` lets the relay tab say the read
 * failed instead of drawing "no address yet" (#1810 W-R1).
 */
/** @type {Relay} */
const UNAVAILABLE_RELAY = {
  address: NO_ADDRESS,
  status: "relay not read",
  lastReceived: "unknown",
  ingest: "unknown",
  unavailable: true,
};

/**
 * The signed-in user's own reminder timing (#468), live from
 * `GET /api/settings/reminders`.
 *
 * The server already speaks the screen's language: it renders the pair of
 * offsets into the two sentences the helm shows ("14 days before closest
 * approach", "3 days before"), so the port needs no phrasing of its own and
 * cannot drift from the numbers actually stored. It also carries the pair
 * itself, which is not decoration — `PUT` takes the whole preference, so the
 * toggle can only write by handing back the offsets it was given.
 *
 * `outboundMail` is the operator's state reported in bounded words
 * ("configured"/"not configured"), never a host, a port or a credential —
 * the same rule the relay follows.
 *
 * `within` bounds the wait (#1316): past that many milliseconds the fetch is
 * aborted and the read refused, so a caller holding a screen open on the
 * answer falls back instead of waiting on a server that never answers.
 *
 * @param {{ within?: number }} [options]
 * @returns {Promise<Reminders>}
 */
export async function readReminders({ within } = {}) {
  const abort = within ? new AbortController() : null;
  const read = (async () => {
    /** @type {{ reminders?: Partial<Reminders> }} */
    const body = await json(
      await fetch("/api/settings/reminders", abort
        ? { credentials: "same-origin", signal: abort.signal }
        : { credentials: "same-origin" }),
    );
    return remindersOf(body.reminders);
  })();
  if (!abort) return read;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {Promise<never>} */
  const late = new Promise((_, refuse) => {
    timer = setTimeout(() => {
      abort.abort();
      refuse(new WorkspaceError("Orbit could not read your reminder timing in time", {
        code: "reminders_timeout",
      }));
    }, within);
  });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Saves the reader's own reminder timing and answers what is now stored.
 *
 * The whole preference goes over, not a patch: `reminderPreferenceSchema`
 * requires both offsets alongside the flag so a half-sent pair can never
 * cross over. A caller that never learned the pair — the degraded read below
 * — therefore has nothing to write, and is refused HERE rather than being
 * bounced by the schema with a message written for a form that does not
 * exist on this screen.
 *
 * @param {{ emailEnabled: boolean, firstWarningDays: ?number, finalWarningDays: ?number }} preference
 * @returns {Promise<Reminders>}
 */
export async function writeReminders({ emailEnabled, firstWarningDays, finalWarningDays }) {
  if (!Number.isInteger(firstWarningDays) || !Number.isInteger(finalWarningDays)) {
    throw new WorkspaceError("Orbit does not know your reminder timing yet", {
      code: "reminders_unknown",
    });
  }
  /** @type {{ reminders?: Partial<Reminders> }} */
  const body = await json(
    await csrfFetch("/api/settings/reminders", {
      method: "PUT",
      body: { emailEnabled, firstWarningDays, finalWarningDays },
    }),
  );
  return remindersOf(body.reminders);
}

/**
 * The server's VAPID public key for browser push (#763), live from
 * `GET /api/push/config`. No CSRF token — a read, and the key alone grants
 * nothing; a browser still has to choose to subscribe with it.
 *
 * @returns {Promise<{ publicKey: ?string }>}
 */
export async function readPushConfig() {
  /** @type {{ publicKey?: string }} */
  const body = await json(await fetch("/api/push/config", { credentials: "same-origin" }));
  return { publicKey: body.publicKey ?? null };
}

/**
 * Registers this browser's push subscription (#763), through
 * `POST /api/push/subscriptions`. The whole `PushSubscription#toJSON()`
 * shape goes over unchanged — endpoint, expirationTime, the two keys the
 * push service handed out — because that is exactly what
 * src/server/notification-worker.ts needs to address a later delivery back
 * to this browser. 409 `subscription_conflict` (the endpoint belongs to
 * another user) surfaces as a WorkspaceError like any other failure here.
 *
 * @param {{ endpoint: string, expirationTime: ?number, keys: { p256dh: string, auth: string } }} subscription
 * @returns {Promise<{ subscribed: boolean }>}
 */
export async function writePushSubscription(subscription) {
  return json(await csrfFetch("/api/push/subscriptions", { body: subscription }));
}

/**
 * Removes this browser's push subscription (#763), through
 * `DELETE /api/push/subscriptions`. The endpoint alone identifies it;
 * unsubscribing on the browser side (`PushSubscription#unsubscribe()`) is
 * the caller's job and already happened by the time this is called.
 *
 * @param {string} endpoint
 * @returns {Promise<{ subscribed: boolean }>}
 */
export async function deletePushSubscription(endpoint) {
  return json(await csrfFetch("/api/push/subscriptions", { method: "DELETE", body: { endpoint } }));
}

/**
 * The signed-in reader's own first-run tour record (#751/#752), through
 * `GET /api/settings/tour` — the reminders pair above, for the walk.
 *
 * The route takes no user: the session is the only input on both verbs, so
 * there is nothing here to name and no way to read or rewrite somebody else's
 * record. Null means the walk has never been taken.
 *
 * @returns {Promise<{ tourSeenAt: string | null }>}
 */
export async function readTour() {
  const body = await json(
    await fetch("/api/settings/tour", { credentials: "same-origin" }),
  );
  return { tourSeenAt: body?.tour?.tourSeenAt ?? null };
}

/**
 * Records that the walk is over — the ONE write the tour makes, on skip and
 * on finish alike (#477: remembered on the server, so skipping on a phone
 * holds on the desk). Nothing else about the walk is sent anywhere: the
 * example body on stops 3-5 is drawn in the document and taken away again.
 *
 * @param {string} [seenAt] ISO timestamp; now, unless a caller says otherwise
 * @returns {Promise<{ tourSeenAt: string | null }>}
 */
export async function writeTourSeen(seenAt = new Date().toISOString()) {
  const body = await json(
    await csrfFetch("/api/settings/tour", { method: "PUT", body: { tourSeenAt: seenAt } }),
  );
  return { tourSeenAt: body?.tour?.tourSeenAt ?? null };
}

/**
 * "Take the walk again" (#753): puts the record back to null, on the same
 * route writeTourSeen uses, so the next arrival on `/home` reads no walk
 * ever taken and starts it at stop 1. The server already accepts this —
 * `tourPreferenceSchema` allows `tourSeenAt: null` and `writeTourSettings`
 * stores it as such (#751) — so there is no new route to add, only this
 * mirror of writeTourSeen's shape.
 *
 * @returns {Promise<{ tourSeenAt: string | null }>}
 */
export async function clearTourSeen() {
  const body = await json(
    await csrfFetch("/api/settings/tour", { method: "PUT", body: { tourSeenAt: null } }),
  );
  return { tourSeenAt: body?.tour?.tourSeenAt ?? null };
}

/**
 * @typedef {import("orbit/lib/whats-new").WhatsNewRelease} WhatsNewRelease
 */

/**
 * What the signed-in reader has not yet been told (#1618), through
 * `GET /api/whats-new`: the running version and every release newer than the
 * one they last saw, newest first, with `forAdministrators` for an instance
 * administrator only. An empty `releases` means there is nothing to show.
 * The session is the only input.
 *
 * @returns {Promise<{ version: string | null, releases: WhatsNewRelease[] }>}
 */
export async function readWhatsNew() {
  /** @type {any} */
  let body;
  try {
    body = await json(await fetch("/api/whats-new", {
      credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(STAGED_PAGE_TIMEOUT_MS),
    }));
  } catch (error) {
    /* A stalled server is "nothing to show", not an error (#1618 review). */
    const name = /** @type {{ name?: string }} */ (error)?.name;
    if (name !== "TimeoutError" && name !== "AbortError") throw error;
    body = null;
  }
  return {
    version: typeof body?.version === "string" ? body.version : null,
    releases: Array.isArray(body?.releases) ? body.releases : [],
  };
}

/**
 * Records that the reader has seen the notice (#1618): `version` is the one
 * `readWhatsNew` answered, never the newest release shown. The server keeps
 * the higher of what it has and this, capped at the running version.
 *
 * @param {string} version
 * @returns {Promise<{ ok: boolean }>}
 */
export async function dismissWhatsNew(version) {
  return json(await csrfFetch("/api/whats-new/dismiss", { body: { version } }));
}

/**
 * One mapping for both verbs: the route answers the same shape on each.
 *
 * @param {Partial<Reminders>} [reminders]
 * @returns {Reminders}
 */
function remindersOf(reminders) {
  const firstWarningDays = reminders?.firstWarningDays;
  const finalWarningDays = reminders?.finalWarningDays;
  return {
    emailEnabled: reminders?.emailEnabled ?? UNAVAILABLE_REMINDERS.emailEnabled,
    /* Null, not a guessed default: a number invented here would be written
       back as the reader's own choice the first time the toggle is tapped. */
    firstWarningDays: typeof firstWarningDays === "number" && Number.isInteger(firstWarningDays) ? firstWarningDays : null,
    finalWarningDays: typeof finalWarningDays === "number" && Number.isInteger(finalWarningDays) ? finalWarningDays : null,
    firstWarning: reminders?.firstWarning ?? UNAVAILABLE_REMINDERS.firstWarning,
    finalWarning: reminders?.finalWarning ?? UNAVAILABLE_REMINDERS.finalWarning,
    outboundMail: reminders?.outboundMail ?? UNAVAILABLE_REMINDERS.outboundMail,
  };
}

/**
 * What the Reminders card says when the endpoint cannot be reached — the
 * UNAVAILABLE_RELAY precedent, and additive for the same reason: reminder
 * timing is one card on a screen that is mostly about other things.
 *
 * "unknown" everywhere, deliberately: it is not "off", not "on the day" and
 * not "not configured", each of which would be a claim about state this
 * front end has not been told. The pair is null so the toggle refuses to
 * write rather than saving a timing nobody chose, and `emailEnabled` is
 * false only because the control has two positions — the null pair, not the
 * flag, is what makes the card inert until the read succeeds.
 */
/** @type {Reminders} */
const UNAVAILABLE_REMINDERS = {
  emailEnabled: false,
  firstWarningDays: null,
  finalWarningDays: null,
  firstWarning: "unknown",
  finalWarning: "unknown",
  outboundMail: "unknown",
};

/**
 * One row of "where you're signed in" (#482) — GET /api/auth/sessions.
 *
 * @typedef {object} SessionSummary
 * @property {string} id
 * @property {boolean} current
 * @property {string} createdAt   ISO-8601
 * @property {?string} lastSeenAt ISO-8601, or null if the session has never validated since #482 shipped
 * @property {string} device      a coarse two-word description ("Chrome · Linux"); never the raw user agent
 * @property {boolean} viaProvider  began at the sign-in provider, so signing out can reach it too (#1444)
 */

/**
 * Every session the caller holds, current session first and then most
 * recently seen first — exactly the order the settings screen draws them in.
 *
 * @returns {Promise<SessionSummary[]>}
 */
export async function readSessions() {
  /** @type {{ sessions?: SessionSummary[] }} */
  const body = await json(await fetch("/api/auth/sessions", { credentials: "same-origin" }));
  return body.sessions ?? [];
}

/**
 * "Sent to you lately" (#1003): the signed-in user's own last five attempted
 * reminder deliveries, newest first — `GET /api/settings/sent`.
 *
 * @returns {Promise<import('$lib/data/fixtures/settings.js').SentRow[]>}
 */
export async function readSentLately() {
  /** @type {{ sent?: import('$lib/data/fixtures/settings.js').SentRow[] }} */
  const body = await json(await fetch("/api/settings/sent", { credentials: "same-origin" }));
  return body.sent ?? [];
}

/**
 * Signs out of exactly one device (#482) — the single-session counterpart to
 * `signOutEverywhere`. If the ended session is this browser's own, the
 * server has already cleared the cookie by the time this resolves, so a
 * caller ending its own session should treat that the same way `signOut`
 * does: there is nothing left to be signed into on this page, and nothing
 * may call the API again (a 401 would send the reader through the provider's
 * still-live sign-on, straight back in).
 *
 * @param {string} sessionId
 * @param {{ own?: boolean }} [how]  `own`: this is the browser's own session, so
 *   the page is leaving and a 401 from now on is not a reason to sign in (#1520)
 * @returns {Promise<?string>}  the provider's own logout URL, when this
 *   browser's own provider session ended with it (#1439); always null for
 *   another device
 */
export async function revokeSession(sessionId, { own = false } = {}) {
  const revoke = async () => {
    /** @type {?{ redirectTo?: ?string }} */
    const body = await json(await csrfFetch(`/api/auth/sessions/${sessionId}/revoke`));
    return body?.redirectTo ?? null;
  };
  return own ? endOwnSession(revoke) : revoke();
}

/**
 * "Sign out of every device" (#468): ends every session this user holds and
 * answers how many that was.
 *
 * The caller's own session goes with them — that is the point, not a side
 * effect: a device the reader no longer trusts must lose access, and there is
 * no way to say which device that was. The route clears this browser's cookie
 * on the way out, so this page then plays the goodbye, as `signOut` does.
 *
 * CSRF-carrying, like every other mutation here: an action this destructive
 * must not be reachable from another origin's form post.
 *
 * @returns {Promise<?string>}  the provider's own logout URL for this
 *   browser, when it has one (#1439)
 */
export async function signOutEverywhere() {
  return endOwnSession(async () => {
    /** @type {?{ redirectTo?: ?string }} */
    const body = await json(await csrfFetch("/api/auth/sessions/revoke"));
    sessionPromise = null;              /* the cached session is a dead letter now */
    return body?.redirectTo ?? null;
  });
}

/**
 * Sign out of THIS device (#410, §15) — the ordinary end of a session, and
 * the thing the ratified descent is a farewell to.
 *
 * `Accept: application/json` matters: without it the engine's route answers a
 * 303 to the identity provider's end-session endpoint, which a fetch would
 * follow across origins for no one's benefit. With it, the session row is
 * deleted, this browser's cookie is cleared, and the provider's own logout URL
 * comes back as a string for the caller to use when it suits the journey.
 *
 * It resolves only once the server has actually ended the session, so a caller
 * can safely treat "this returned" as "there is nothing left to revoke".
 *
 * @returns {Promise<?string>}  the provider's own logout URL, when it has one
 */
export function signOut() {
  return whileEndingThisSession(endThisSession);
}

/** The requests of `signOut`, run with the 401 bounce held (#1520). */
async function endThisSession() {
  /* Read the session fresh, not from the cache: another tab may have replaced
     it, and its old CSRF token would be refused on every press. A 401 is not
     sent through `json()`, which would bounce into the login flow; with no
     session there is nothing to prove, and the route takes the same-origin
     check alone. */
  /** @type {?string} */
  let csrfToken = null;
  try {
    const sessionResponse = await fetch("/api/auth/session", { credentials: "same-origin" });
    if (sessionResponse.status !== 401) {
      ({ csrfToken } = /** @type {Session} */ (await json(sessionResponse)));
    }
  } catch {
    /* The session read failing (Orbit answering 5xx, or not reached at all)
       must not stop someone signing out. Send the token cached earlier on this
       page if there is one, and otherwise none: the route then takes the
       same-origin check, or refuses, and only that refusal is an error. */
    csrfToken = (await sessionPromise?.catch(() => null))?.csrfToken ?? null;
  }
  /** @type {Record<string, string>} */
  const headers = { accept: "application/json" };
  if (csrfToken) headers["x-csrf-token"] = csrfToken;
  const response = await fetch("/api/auth/logout", {
    method: "POST",
    credentials: "same-origin",
    headers,
  });
  if (!response.ok) {
    throw new WorkspaceError("The session could not be ended", { status: response.status });
  }
  const body = await response.json().catch(() => null);
  sessionPromise = null;              /* the cached session is a dead letter now */
  return body?.redirectTo ?? null;
}

/* ---------------------------------------------------------------------------
 * SIGN-IN METHODS AND ADMINISTRATOR-CREATED LOCAL USERS (#915, M7).
 *
 * ADR-0023 gives one account two optional ways in — a password and a provider
 * identity — and re-challenges the reader before every change to either. The
 * routes below are already built (slices 8 and 10); this is the seam the helm's
 * "Sign-in methods" block and administration's "add a local user" row call.
 *
 * THE CHALLENGE TRAVELS IN THE BODY. A reader who has a password answers with
 * `currentPassword` on the very request making the change; a reader who has
 * only a provider identity has to come back from a step-up first, and the
 * proof of that is an HTTP-only cookie the browser carries on its own. So
 * every function here takes an optional `currentPassword` and nothing else:
 * there is no second "prove it" round trip to sequence, and no proof value
 * this module could hold even if it wanted to.
 */

/**
 * The caller's own sign-in methods — GET /api/auth/methods (ADR-0023 §6).
 *
 * @typedef {object} SignInMethods
 * @property {{ set: boolean, changedAt: ?string }} local
 * @property {{ id: string, issuer: string, linkedAt: string, lastLoginAt: ?string }[]} oidc
 */

/**
 * @returns {Promise<SignInMethods>}
 */
export async function readSignInMethods() {
  /** @type {Partial<SignInMethods>} */
  const body = await json(await fetch("/api/auth/methods", { credentials: "same-origin" }));
  return { local: body.local ?? { set: false, changedAt: null }, oidc: body.oidc ?? [] };
}

/**
 * Whether this instance offers a provider at all — GET /api/auth/availability.
 *
 * The helm needs it to decide whether "link your identity provider" is an
 * offer worth making: `ORBIT_AUTH_OIDC=false` is a whole instance with no
 * provider, and an action pointing at one would be a dead end rather than a
 * choice. Unauthenticated by design (the sign-in door reads the same answer),
 * so this asks for no session and treats an unreadable answer as "no offer" —
 * the direction that shows the reader one fewer control rather than one that
 * cannot work.
 *
 * Since #1033 it carries one more instance-wide fact, for the same reason and
 * read the same way: whether a password sign-in here is finished by an emailed
 * approval (ADR-0027 §2).
 *
 * @returns {Promise<{ local: boolean, oidc: boolean, secondFactor: boolean }>}
 */
export async function readAuthMethodsOffered() {
  try {
    /** @type {{ methods?: { local?: boolean, oidc?: boolean, secondFactor?: boolean } }} */
    const body = await json(await fetch("/api/auth/availability", { credentials: "same-origin" }));
    return {
      local: body.methods?.local ?? true,
      oidc: body.methods?.oidc ?? false,
      /* #1033: whether a password sign-in here is finished by an emailed
         approval. False on a failed read, so a hiccup understates what the
         instance does rather than promising a factor it cannot apply. */
      secondFactor: body.methods?.secondFactor ?? false,
    };
  } catch {
    return { local: true, oidc: false, secondFactor: false };
  }
}

/**
 * Sets a first password, or replaces the one the caller has —
 * POST /api/auth/local/password (ADR-0023 §5, §7).
 *
 * Replacing one revokes every session including this browser's, and the route
 * re-issues this browser's own in the same response, so a caller does NOT have
 * to sign in again. The cached session is dropped all the same: the CSRF token
 * is derived from the session token, and the one held here belongs to the
 * session that just died.
 *
 * ONE EXCEPTION (#1881): a refusal that marks the account again between the
 * save and the re-issue leaves this browser with NO session, only the
 * change-password hold. Then `renew` carries the refusal's moment, and the
 * caller must take the reader to the door's renew step: the screen it is on
 * has nothing left to stand on.
 *
 * @param {{ password: string, currentPassword?: string }} change
 * @returns {Promise<{ changed: boolean, sessionsRevoked: number, renew: { refusedAt: string | null } | null }>}
 */
export async function writeLocalPassword({ password, currentPassword }) {
  /** @type {{ changed?: boolean, sessionsRevoked?: number, state?: string, refusedAt?: string }} */
  const body = await json(
    await csrfFetch("/api/auth/local/password", {
      body: currentPassword ? { password, currentPassword } : { password },
    }),
  );
  sessionPromise = null;
  return {
    changed: body.changed ?? false,
    sessionsRevoked: body.sessionsRevoked ?? 0,
    renew: body.state === "password_change_required"
      ? { refusedAt: typeof body.refusedAt === "string" ? body.refusedAt : null }
      : null,
  };
}

/**
 * Removes the caller's password — DELETE /api/auth/methods/local.
 *
 * Refused with `link_last_method` unless a usable provider identity survives
 * it, which is the rule that keeps a reader from removing their way back in.
 *
 * @param {{ currentPassword?: string }} [challenge]
 */
export async function removeLocalPassword({ currentPassword } = {}) {
  await json(
    await csrfFetch("/api/auth/methods/local", {
      method: "DELETE",
      body: currentPassword ? { currentPassword } : {},
    }),
  );
}

/**
 * Removes one linked provider identity — DELETE /api/auth/methods/oidc/{id}.
 *
 * @param {string} identityId
 * @param {{ currentPassword?: string }} [challenge]
 */
export async function unlinkProviderIdentity(identityId, { currentPassword } = {}) {
  await json(
    await csrfFetch(`/api/auth/methods/oidc/${encodeURIComponent(identityId)}`, {
      method: "DELETE",
      body: currentPassword ? { currentPassword } : {},
    }),
  );
}

/**
 * Hands the browser to the identity provider for a link or a step-up.
 *
 * KNOWN LIMIT, AND THE SHAPE OF ITS FIX (#915). Both routes answer a bare 302
 * to the provider, and both require the per-session CSRF header — which is a
 * pair a browser cannot complete. A header can only be set by `fetch`, and a
 * `fetch` cannot read a cross-origin redirect: `redirect: "manual"` gives an
 * opaque response with no Location, and `redirect: "follow"` walks into a
 * provider that answers no CORS headers. A form post could navigate but
 * cannot carry the header.
 *
 * `POST /api/auth/logout` already solves exactly this: asked with
 * `Accept: application/json` it answers the provider's URL as a string instead
 * of redirecting, and `signOut` above navigates to it. This function asks
 * these two routes the same question and follows the same answer, so the day
 * either grows that branch this seam needs no change. Until then an OIDC-only
 * reader gets the bounded refusal below rather than a control that silently
 * does nothing.
 *
 * @param {string} path
 * @param {Record<string, unknown>} body
 * @returns {Promise<never>}  navigates away, or throws
 */
async function handToProvider(path, body) {
  const { csrfToken } = await readSession();
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    redirect: "manual",
    headers: { "content-type": "application/json", "x-csrf-token": csrfToken, accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (response.ok) {
    /** @type {?{ location?: string }} */
    const answer = await response.json().catch(() => null);
    if (answer?.location) {
      window.location.assign(answer.location);
      /* The navigation is under way; nothing after this runs in this page. */
      return await new Promise(() => {});
    }
  }
  /* A refusal — a stale CSRF token, a provider that is not configured, a
     challenge that did not hold — comes back as the shared envelope, so let
     `json` raise it in the server's own words. */
  if (!response.ok && response.type !== "opaqueredirect") return json(response);
  throw new WorkspaceError(
    "Orbit could not hand you to your identity provider",
    { code: "provider_handover_unreadable" },
  );
}

/**
 * Starts an OIDC step-up — POST /api/auth/step-up/start (ADR-0023 §5). The
 * challenge for a reader with no password: the provider authenticates them
 * again, and the browser comes back to `returnTo` carrying the proof.
 *
 * @param {{ intent: string, returnTo: string }} request
 */
export function startStepUp({ intent, returnTo }) {
  return handToProvider("/api/auth/step-up/start", { intent, returnTo });
}

/**
 * Starts linking a provider identity — POST /api/auth/link/oidc/start
 * (ADR-0023 §6). Challenged like every other change to a sign-in method.
 *
 * @param {{ returnTo: string, currentPassword?: string }} request
 */
export function startProviderLink({ returnTo, currentPassword }) {
  return handToProvider(
    "/api/auth/link/oidc/start",
    currentPassword ? { returnTo, currentPassword } : { returnTo },
  );
}

/**
 * What an administrator is told after Orbit tries to mail a setup link
 * (ADR-0023 §3). Never the link and never the token: where it went, when it
 * lapses, and one bounded word if it did not go.
 *
 * @typedef {object} SetupLinkDelivery
 * @property {string} sentTo
 * @property {string} expiresAt   ISO-8601
 * @property {?string} sendError  smtp_unconfigured | smtp_unavailable | smtp_rejected | unknown
 */

/**
 * Creates a local user and mails them their setup link —
 * POST /api/admin/users (ADR-0023 §3).
 *
 * The account survives a failed send, which is why `sendError` is an answer
 * rather than a throw: the administrator sends again from the person's row
 * instead of losing the person they just typed in.
 *
 * @param {{ email: string, displayName: string, expiresInDays?: number, currentPassword?: string }} draft
 * @returns {Promise<SetupLinkDelivery & { user: { id: string, displayName: string, email: string } }>}
 */
export async function createLocalUser(draft) {
  return json(await csrfFetch("/api/admin/users", { body: draft }));
}

/**
 * Sends a fresh setup link to one existing user —
 * POST /api/admin/users/{id}/setup-link (ADR-0023 §3). Issuing it kills the
 * earlier link, so this is also how a used or lapsed one is replaced.
 *
 * @param {string} userId
 * @param {{ expiresInDays?: number, currentPassword?: string }} [options]
 * @returns {Promise<SetupLinkDelivery>}
 */
export async function sendSetupLink(userId, options = {}) {
  return json(
    await csrfFetch(`/api/admin/users/${encodeURIComponent(userId)}/setup-link`, { body: options }),
  );
}

/**
 * Sets one member's registered address — PUT /api/admin/users/{id}/email
 * (#1869). Answers the refreshed user row, as the list shapes it, and, when
 * the old address was readable and the notice to it did not go, the one
 * bounded word for why.
 *
 * @param {string} userId
 * @param {{ email: string, currentPassword?: string, confirmEmail?: string }} body
 * @returns {Promise<{ user: { id: string, displayName: string, email: ?string, metadataStatus?: { email?: string }, isInstanceAdmin: boolean, isPrimaryAdministrator: boolean, disabledAt: ?string }, noticeError: ?string }>}
 */
export async function setUserAddress(userId, body) {
  return json(
    await csrfFetch(`/api/admin/users/${encodeURIComponent(userId)}/email`, { method: "PUT", body }),
  );
}

/* ---------------------------------------------------------------------------
 * Household management (#410, §15) — ONE system, seen from inside.
 *
 * Every route below already exists in the engine; nothing here is new server
 * work. The screen is reached from the helm's memberships card, and an
 * instance admin needing owner powers over some household is handed this same
 * screen for it (§15-2i) — there is no admin variant.
 */

/**
 * Everything household management renders: the household and its sections
 * from the workspace, who is in it and who could be added from the members
 * route, and who is waiting from the join-requests route.
 *
 * The two extra reads are ADDITIVE in different ways, deliberately:
 *
 *  - the roster is the screen's subject, so a members route that cannot
 *    answer costs the reader the roster (and the workspace's own
 *    `memberCount` stands in for the header's count) rather than the screen;
 *  - joiners are one block of one card, and §15-2g made this the only place
 *    they are answered, so an unreachable list must not take the editor down
 *    with it.
 *
 * `candidates` rides along on the members payload — that is where the engine
 * serves listRegisteredUserCandidates from, and it answers an empty list to
 * anyone who may not add people, so a member's screen degrades by contract
 * rather than by a check invented here.
 *
 * @param {string} householdId
 */
export async function readHouseholdScreen(householdId) {
  const [workspace, session] = await Promise.all([readWorkspace(), readSession().catch(() => null)]);
  /* Closed by an import (#1316): the screen draws only the notice, and the
     household's own routes would refuse every read below. */
  const importInProgress = Boolean(workspace.households.find((one) => one.id === householdId)?.importInProgress);
  const [roster, joinRequests, invitations] = importInProgress ? [/** @type {Partial<Roster>} */ ({}), [], []] : await Promise.all([
    /** @type {Promise<Partial<Roster>>} */ (
      json(await fetch(`/api/households/${householdId}/members`, { credentials: "same-origin" }))
    ).catch(() => ({ members: [], candidates: [] })),
    /* Owners and instance admins only; anyone else gets a 403 the screen has
       no use for, and the block simply has nothing to show. */
    json(await fetch("/api/join-requests", { credentials: "same-origin" }))
      .then((/** @type {{ requests?: JoinRequest[] }} */ body) => body.requests ?? [])
      .catch(() => []),
    /* #481: additive, like the roster — an invitations route that cannot be
       reached must not take the household screen down with it. */
    readInvitations(householdId).catch(() => []),
  ]);
  /* household.js's householdScreenOf infers its parameter shape from its own
     defaults (e.g. `members = []` reads as `never[]`), so this call is cast
     rather than fought from the caller's side — the fix belongs with that
     function's own JSDoc, out of scope here. */
  const screen = householdScreenOf(/** @type {any} */ ({
    workspace,
    householdId,
    user: session?.user ?? null,
    members: roster.members ?? [],
    candidates: roster.candidates ?? [],
    joinRequests,
    invitations,
    today: todayOf(workspace, householdId),
    /* Pinned "now" so "2d ago" on a waiting joiner holds still under the gate
       and stays live in production — readHome's rule. */
    now: workspace.fixtureToday ? `${workspace.fixtureToday}T12:00:00Z` : new Date().toISOString(),
  }));
  /* The engine's archive limits and retention windows (#1336), for the
     archive card and the deletion words. */
  return screen && {
    ...screen,
    ...engineNumbersOf(session),
    importInProgress,
    /* Whether the reader belongs to any household besides this one, for the
       closed notice's "your other households are open" line. */
    hasOthers: workspace.households.length > 1,
  };
}

/**
 * Rename / re-zone / re-currency (2c). ONE bundled `household.update`, always:
 * the route accepts nothing smaller, so a per-field save submits the whole
 * bundle with the other two values as they stand.
 *
 * @param {string} householdId
 * @param {{ name: string, timezone: string, currency: string }} identity
 * @returns {Promise<Workspace>}
 */
export async function writeHouseholdIdentity(householdId, identity) {
  return applyCommand(householdUpdateCommandOf(householdId, identity));
}

/**
 * The sections editor, saved whole — `sections.replace` replaces the list.
 *
 * Whether a dropped section may go is the engine's rule (ADR-0034, #1332): it
 * refuses a removal while the section holds entries unless told where they
 * go, in its own words, and this sends what the editor asked so those words
 * reach the screen when a stale screen or another member's new entry got
 * there first. One command per section dropped with entries (each carrying
 * `moveItemsTo`), in removal order, as `sectionCommandsOf` decides.
 *
 * @param {string} householdId
 * @param {SectionRow[]} rows  every editor row, struck-out ones included
 * @returns {Promise<Workspace>}
 */
export async function writeSections(householdId, rows) {
  /** @type {Workspace | undefined} */
  let workspace;
  let saved = 0;
  for (const command of sectionCommandsOf(householdId, rows)) {
    try {
      workspace = await applyCommand(command);
      saved += 1;
    } catch (error) {
      /* Earlier commands of this save have already landed (#1332): the caller
         reloads to the true list rather than keep the editor's. */
      if (saved && error && typeof error === "object") /** @type {{ partial?: boolean }} */ (error).partial = true;
      throw error;
    }
  }
  return /** @type {Workspace} */ (workspace);
}

/**
 * Owner/admin removal, and — with the caller's own id — leaving (§11).
 *
 * @param {string} householdId
 * @param {string} userId
 * @returns {Promise<Roster>}
 */
export async function removeMember(householdId, userId) {
  return json(await csrfFetch(`/api/households/${householdId}/members`, {
    method: "DELETE",
    body: { userId },
  }));
}

/**
 * Hand the system over. An owner can never leave a system, so this is the way
 * out — and the route swaps the two roles in one transaction, which is why
 * there is no "demote yourself" call to make first.
 *
 * @param {string} householdId
 * @param {string} userId  the member who becomes owner
 * @returns {Promise<Roster>}
 */
export async function transferOwnership(householdId, userId) {
  return json(await csrfFetch(`/api/households/${householdId}/members`, {
    method: "PATCH",
    body: { userId },
  }));
}

/**
 * Approve or decline a joiner (§11, §15-2g — here and nowhere else).
 *
 * @param {string} requestId
 * @param {string} action  "approve" or "decline"
 * @returns {Promise<{ request: JoinRequest }>}
 */
export async function decideJoinRequest(requestId, action) {
  return json(await csrfFetch(`/api/join-requests/${requestId}`, { body: { action } }));
}

/**
 * Ask for the system to be deleted (2f).
 *
 * The typed name goes over as `confirmation` and the SERVER compares it
 * against the stored name — the client's own check only decides when to wake
 * the button. Asking is the whole of this screen's involvement: the countdown,
 * the restore and the final hard delete are instance-admin acts drawn on the
 * admin panel.
 *
 * @param {string} householdId
 * @param {string} confirmation  the name as typed; the SERVER compares it
 * @returns {Promise<{ deleteAfter: string }>}
 */
export async function requestHouseholdDeletion(householdId, confirmation) {
  return json(await csrfFetch(`/api/households/${householdId}/lifecycle`, {
    body: { action: "delete", confirmation },
  }));
}

/* ---------------------------------------------------------------------------
 * EMAIL INVITATIONS (#481) — the same block, for somebody with no account.
 */

/**
 * One open invitation, as its route reports it. There is no token in this
 * shape, and there never will be: the link exists in the mail and nowhere
 * else, and a screen that could show it could also leak it.
 *
 * @typedef {object} Invitation
 * @property {string} id
 * @property {string} householdId
 * @property {string} email
 * @property {string} createdAt
 * @property {?string} sentAt      null while a send has failed
 * @property {?string} sendError   a bounded class, never a provider message
 * @property {string} expiresAt
 */

/**
 * The household's open invitations. Every member may read them.
 *
 * @param {string} householdId
 * @returns {Promise<Invitation[]>}
 */
export async function readInvitations(householdId) {
  /** @type {{ invitations?: Invitation[] }} */
  const body = await json(await fetch(`/api/households/${householdId}/invitations`, {
    credentials: "same-origin",
  }));
  return body.invitations ?? [];
}

/**
 * Send — or resend, which is the same act to the protocol.
 *
 * There is one open invitation per address, so sending to an address that
 * already has one replaces it: new token, new expiry, and the earlier link
 * stops working. The screen offers the two under different words because they
 * are different intentions; the route has one.
 *
 * @param {string} householdId
 * @param {string} email
 * @returns {Promise<{ invitation: Invitation, invitations: Invitation[] }>}
 */
export async function sendInvitation(householdId, email) {
  return json(await csrfFetch(`/api/households/${householdId}/invitations`, { body: { email } }));
}

/**
 * Withdraw an open invitation; its link then fails as "withdrawn".
 *
 * @param {string} householdId
 * @param {string} invitationId
 * @returns {Promise<{ invitations: Invitation[] }>}
 */
export async function withdrawInvitation(householdId, invitationId) {
  return json(await csrfFetch(`/api/households/${householdId}/invitations`, {
    method: "DELETE",
    body: { invitationId },
  }));
}

/* ---------------------------------------------------------------------------
 * A document's own lifecycle: restore and remove.
 */

/**
 * Undoes a document's soft delete (#1054/#1088): `POST
 * /api/documents/{id}/restore`, the belt's own honest-state foot action for a
 * removed file. The caller re-reads the belt afterwards, same as every other
 * command here — a restored document's lifecycle has moved, so the card it
 * rides in has to be drawn again.
 *
 * @param {string} documentId
 * @returns {Promise<{ document: import('./workspace.js').DocumentSummary }>}
 */
export async function restoreDocument(documentId) {
  return json(await csrfFetch(`/api/documents/${encodeURIComponent(documentId)}/restore`));
}

/**
 * Removes a document (#1059's reader, owner-decisions.md §18): `DELETE
 * /api/documents/{id}`, a soft delete the server keeps on the clock, so
 * restoreDocument above puts it back. The caller re-reads the belt.
 *
 * @param {string} documentId
 * @returns {Promise<{ document: import('./workspace.js').DocumentSummary }>}
 */
export async function removeDocument(documentId) {
  return json(await csrfFetch(`/api/documents/${encodeURIComponent(documentId)}`, { method: "DELETE" }));
}

/**
 * #1437: lets go of a copy the Add form staged at a pick it then replaced,
 * turned down or left without saving: `DELETE /api/documents/{id}?staged=1`,
 * which takes only an upload no item has bound and queues its purge at once
 * rather than after the retention window (every other delete keeps it), so the copy stops counting toward the
 * quotas. Best effort and silent: `keepalive` lets it outlive a page that is
 * going, and the staged-upload sweep is the backstop for one that never
 * arrives.
 *
 * @param {string} documentId
 * @returns {Promise<void>}
 */
export async function discardStagedDocument(documentId) {
  try {
    const { csrfToken } = await readSession();
    await fetch(`/api/documents/${encodeURIComponent(documentId)}?staged=1`, {
      method: "DELETE",
      credentials: "same-origin",
      keepalive: true,
      headers: { "x-csrf-token": csrfToken },
    });
  } catch {
    /* the sweep retires it within the day */
  }
}

/* ── the portable archive (#1002, #1122) ─────────────────────────────────── */

/**
 * @typedef {{ id: string, expiresAt: string, includesDocuments: boolean, downloadUrl: string, keepPerHousehold?: number }} WrittenArchive
 * @typedef {{ householdName: string, sections: number, items: number, documents: number, conflicts: { id: string, title: string }[], documentsExcluded: boolean }} ArchivePreview
 */

/**
 * The export as a background job (#1774, ADR-0047): the job the card shows.
 * @typedef {{ id: string, status: "pending" | "processing" | "retry" | "completed" | "failed" | "cancelled", bytesDone: number | null, bytesTotal: number | null, createdAt: string, failureCode: string | null, failureMessage: string | null, canRetry: boolean }} ArchiveExportJob
 * @typedef {{ export: ArchiveExportJob | null, latest: WrittenArchive | null }} ArchiveExportState
 */

/**
 * Start writing this household into an encrypted archive, kept on the server
 * for the owner to download (POST /api/households/{id}/portable-archives).
 * The answer is the queued job (202), not the file: the document worker
 * writes it, and the card follows it with `fetchPortableArchiveState`.
 * Documents travel with it, as the ratified card says (#1002 round 2).
 *
 * `currentPassword` is the recent-authentication proof (§17) for a reader who
 * has a password (#1132).
 * @param {string} householdId
 * @param {{ passphrase: string, currentPassword?: string }} request
 * @returns {Promise<ArchiveExportJob>}
 */
export async function startPortableArchive(householdId, { passphrase, currentPassword }) {
  const body = await json(await csrfFetch(`/api/households/${householdId}/portable-archives`, {
    body: { passphrase, includeDocuments: true, ...(currentPassword ? { currentPassword } : {}) },
  }));
  return body.export;
}

/**
 * The household's export job (one under a day old, any status) and its
 * newest kept archive (GET /api/households/{id}/portable-archives).
 * @param {string} householdId
 * @returns {Promise<ArchiveExportState>}
 */
export async function fetchPortableArchiveState(householdId) {
  const body = await json(await fetch(`/api/households/${householdId}/portable-archives`, { credentials: "same-origin" }));
  return { export: body?.export ?? null, latest: body?.latest ?? null };
}

/**
 * Runs a failed export again with the key its start left on the job, within
 * the hour (POST .../portable-archives/{jobId}/retry): no second passphrase.
 * @param {string} householdId
 * @param {string} jobId
 * @param {{ currentPassword?: string }} [request]
 * @returns {Promise<ArchiveExportJob>}
 */
export async function retryPortableArchive(householdId, jobId, { currentPassword } = {}) {
  const body = await json(await csrfFetch(`/api/households/${householdId}/portable-archives/${jobId}/retry`, {
    body: { expectedStatus: "failed", ...(currentPassword ? { currentPassword } : {}) },
  }));
  return body.export;
}

/**
 * The archive upload (#1566): the small fields first, in the order the
 * routes read them, and the chosen file last, unread; the browser sends it
 * from disk as it streams the body.
 * @param {Blob} file
 * @param {Array<[string, string]>} fields
 */
function archiveUpload(file, fields) {
  const form = new FormData();
  for (const [name, value] of fields) form.append(name, value);
  form.append("archive", file);
  return form;
}

/**
 * What an archive would bring in, without writing anything
 * (POST /api/portable-archives/preview). `file` is the chosen file, or for a
 * v2 archive only its head (`previewSlice`, archive.js, #1390): the preview
 * reads the manifest alone, so the documents' bytes stay behind.
 * @param {string} householdId
 * @param {{ file: Blob, passphrase: string, currentPassword?: string }} request
 * @returns {Promise<ArchivePreview>}
 */
export async function previewPortableArchive(householdId, { file, passphrase, currentPassword }) {
  const body = await json(await csrfFetch("/api/portable-archives/preview", {
    body: archiveUpload(file, [
      ["householdId", householdId],
      ["passphrase", passphrase],
      ...(currentPassword ? [/** @type {[string, string]} */ (["currentPassword", currentPassword])] : []),
    ]),
  }));
  return body.preview;
}

/**
 * Bring an archive in (POST /api/portable-archives/import). Every entry the
 * preview found already here is named in `skip`, so it stays out; it goes
 * as one field holding a JSON array.
 * @param {string} householdId
 * @param {{ file: File, passphrase: string, skip: string[], currentPassword?: string }} request
 * @returns {Promise<{ importedItems: number, documentsExcluded: number }>}
 */
export async function importPortableArchive(householdId, { file, passphrase, skip, currentPassword }) {
  return json(await csrfFetch("/api/portable-archives/import", {
    body: archiveUpload(file, [
      ["householdId", householdId],
      ["passphrase", passphrase],
      ...(currentPassword ? [/** @type {[string, string]} */ (["currentPassword", currentPassword])] : []),
      ["conflictItemIds", JSON.stringify(skip)],
    ]),
  }));
}
