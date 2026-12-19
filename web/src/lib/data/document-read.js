import { inspectPickedDocument, previewPickedDocument } from "./workspace.js";
import { saveProblem } from "./metadata-status.js";

/**
 * READING A PICKED DOCUMENT, for both of /create's forms (#1245, #1279).
 *
 * The desk's form (create.behaviour.js) and the phone's (pocket.svelte with
 * EntryForm.svelte) start the same two requests from one pick, independent of
 * each other: the household's pre-attachment preview route draws page one,
 * and the inspection route scans and reads the same bytes alongside. Neither
 * keeps anything; the save attaches the file through the item's own
 * documents route. This module is that request-and-outcome half, so the two
 * dialects cannot drift apart: the desk writes the outcomes into its lane's
 * DOM, the pocket binds them as state.
 *
 * The words are the desk lane's, carried from design/v19/create-v3.html and
 * document-card/round-6, and the phone mockup (design/v19/
 * create-phone-reading.html, owner's "14a") carries them verbatim. A `WHY_*`
 * constant is two lines joined by `<br>`; `whyLines` splits it, and a
 * server's own words stay one line of text whatever they contain.
 */

export const READING_HEAD = "Reading your document";
export const PAGE_HEAD = "Page one";
/* ADR-0033 step 5 (owner, 2026-10-07): "Virus scan first before _anything_
   opens it. We keep the user informed, then tell them we've moved onto
   generating a preview." The focus line says which stage the page is in. */
export const FOCUS_SCANNING = "Checking this file for viruses…";
export const FOCUS_SCANNED = "No viruses found. Making a preview…";
export const FOCUS_PREVIEWING = "Making a preview…";
export const WHY_READING = "orbit is reading the pages it was given<br>nothing is saved, and nothing is assumed";
export const FOCUS_UNDRAWABLE = "Orbit could not draw a picture of this document.";
export const WHY_UNDRAWABLE = "it is still attached when you add this entry<br>orbit just could not turn it into a page to read here";
/* #1419: the virus scanner could not be reached, so nothing may open the file
   to draw it. The card's held line (design/v19/held-paper/round-1, P), said
   where the lane said "could not draw"; the entry still saves and the file is
   held until the scanner is back. */
export const FOCUS_HELD = "The scanner couldn't be reached. The file is held until it's back.";
/* #1810 W-F2: the scanner did not answer in time. One slow scan is load, not
   an outage, so nobody is told; the file is still attached and checked again
   when the entry is added. Never the held line, which says the file is held. */
export const FOCUS_SLOW = "The scanner didn’t answer in time.";
export const WHY_SLOW = "it is still attached when you add this entry<br>orbit checks it again then";
export const TOO_LARGE = "this file is too large to send — it is larger than this orbit accepts";
export const WHY_TOO_LARGE = `${TOO_LARGE}<br>choose a smaller document`;
export const FOCUS_REFUSED = "Orbit refused this file.";
export const WHY_REFUSED = "it did not pass what orbit checks before keeping a file<br>choose another document";
/* #1459: the lane's words when nothing is read, only checked and attached. */
export const CHECKING_HEAD = "Checking your document";
export const WHY_CHECKING = "orbit is checking the file for malware before attaching it";
export const CAP_READING = "orbit is reading the pages it was given";
export const CAP_CARRIED = "the fields marked ◆ from document are what orbit read across into the form";
export const CAP_NOTHING = "orbit read the pages and found nothing to carry across";
export const CAP_ATTACHED = "the file is attached as it is";
export const CAP_UNREAD = "orbit could not read the pages this time";

/* What both pickers offer: exactly the types the server keeps (PDF, JPEG,
   PNG; it refuses anything else, #1348). Extension and MIME both, because
   Android's picker filters by MIME while desktop and iOS honour extensions. */
export const DOCUMENT_ACCEPT = ".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png";

/** The suggestion fields both forms have a slot (and a "◆ from document"
    mark) for; the rest of the inspection's eight stay with the person's own
    choices (#1058c maps kind to schedule). */
export const SUGGESTION_FIELDS = /** @type {const} */ (["provider", "reference", "dueDate", "cost"]);

/**
 * @typedef {typeof SUGGESTION_FIELDS[number]} SuggestionField
 * @typedef {{ kind: "up", url: string, scanned: boolean }
 *   | { kind: "refused", why: string }
 *   | { kind: "undrawable", why: string }} PageOutcome
 * @typedef {{ kind: "refused", why: string }
 *   | { kind: "read", extracted: boolean, suggestions: { field: SuggestionField, value: string }[], message: string }
 *   | { kind: "unread", message: string }
 *   | { kind: "attached" }} ReadOutcome
 *
 * The phone form's state for one pick (pocket.svelte holds it, EntryForm.svelte
 * draws it): `page` is page one's object URL once drawn; `settled` stops the
 * focus block breathing on `line` / `why` (a refusal, or a page that could not
 * be drawn); `read` is the read being done, `caption` what it ended on, and
 * `message` the server's own words about the read (the desk's `#rc-honest`).
 * #1437: `held` is what the server said the household already holds while
 * the card asks about it, `renewal` the days until its entry is due when
 * that is inside the 30-day window, and `kept` the same once the person
 * kept the file anyway.
 * @typedef {{
 *   key: number, head?: string, name: string, size: number, page: string | null, scanned: boolean,
 *   refused: boolean, settled: boolean, line: string, why: string, read: boolean, caption: string,
 *   message: string, held?: import("./workspace.js").AlreadyHeld | null, renewal?: number | null,
 *   kept?: import("./workspace.js").AlreadyHeld | null,
 * }} PickedRead
 */

/**
 * The focus line once the virus check is done: "no viruses found" only when
 * something scanned the file, as "scanned clean" is.
 * @param {boolean} scanned
 */
export function focusAfterScan(scanned) {
  return scanned ? FOCUS_SCANNED : FOCUS_PREVIEWING;
}

/** @param {string} why */
export function whyLines(why) {
  return why === WHY_READING || why === WHY_UNDRAWABLE || why === WHY_TOO_LARGE || why === WHY_REFUSED || why === WHY_SLOW
    ? why.split("<br>")
    : [why];
}

/**
 * The lane's focus line and second line for a page that was not drawn. The
 * held line (#1419) is the whole message, said once; a timed-out scan (#1810)
 * has its own line over its own two.
 * @param {string} why  an `undrawable` outcome's why
 * @returns {{ line: string, why: string }}
 */
export function undrawnFocus(why) {
  if (why === FOCUS_HELD) return { line: FOCUS_HELD, why: "" };
  if (why === WHY_SLOW) return { line: FOCUS_SLOW, why };
  return { line: FOCUS_UNDRAWABLE, why };
}

/** @param {unknown} error */
const codeOf = (error) => /** @type {{ code?: string }} */ (error)?.code;

/**
 * A file refused for its size, by Orbit's own limit or by a proxy in front of
 * it (#1284): Orbit was reached, so it is not "could not be reached". A 413
 * that names another code (a storage quota) is not about this file's size.
 * @param {unknown} error
 */
const tooLarge = (error) =>
  codeOf(error) === "document_too_large" ||
  (/** @type {{ status?: number }} */ (error)?.status === 413 && codeOf(error) === undefined);

/**
 * Starts both requests from one pick. Each promise resolves with how its
 * half ended and never rejects; an aborted read resolves too, so the caller
 * decides by its own `current()` check whether the outcome is still wanted
 * (and revokes an `up` page's object URL when it is not). `onScanned` is
 * called once the preview route's virus check has passed (or was skipped),
 * before the picture is drawn, so the card can move its focus line on; the
 * same `current()` check applies.
 *
 * `readAfter` (#1437) holds the read back: the inspection is only asked for
 * once it resolves, so the fields are not filled from a file the household
 * already holds until the person keeps it. If it rejects (the file was
 * dropped), the read never starts and resolves `unread`, which the caller's
 * `current()` check discards. Page one does not wait: it is how the eye
 * confirms the match.
 *
 * @param {string} householdId
 * @param {File} file
 * @param {{ signal?: AbortSignal, onScanned?: (scanned: boolean) => void, documentReading?: boolean, readAfter?: Promise<unknown> }} [options]
 * @returns {{ page: Promise<PageOutcome>, read: Promise<ReadOutcome> }}
 */
export function readPickedDocument(householdId, file, { signal, onScanned, documentReading = true, readAfter = Promise.resolve() } = {}) {
  const onStage = onScanned
    ? (/** @type {"scanned"} */ _stage, /** @type {{ scanned: boolean }} */ detail) => onScanned(detail.scanned)
    : undefined;
  const page = previewPickedDocument(householdId, file, { signal, onStage }).then(
    (preview) => /** @type {PageOutcome} */ ({ kind: "up", url: preview.url, scanned: preview.scanned }),
    (error) => {
      const code = codeOf(error);
      if (code === "document_malware_detected") return /** @type {PageOutcome} */ ({ kind: "refused", why: WHY_REFUSED });
      if (tooLarge(error)) return /** @type {PageOutcome} */ ({ kind: "undrawable", why: WHY_TOO_LARGE });
      /* #1419: the scanner is down (a JSON 503 or the stream's own error
         event, both carried here as the code). The file is held, not refused. */
      if (code === "document_scanner_unreachable") return /** @type {PageOutcome} */ ({ kind: "undrawable", why: FOCUS_HELD });
      /* #1810 W-F2: the scan timed out; nobody was told, so not the held line. */
      if (code === "document_scanner_timeout") return /** @type {PageOutcome} */ ({ kind: "undrawable", why: WHY_SLOW });
      /* Unsupported or undrawable is the page's own fault and the file is
         fine; anything else (the scanner, the connection) is said in the
         server's own words, since the save will meet the same wall. */
      const ordinary = code === "document_preview_unsupported" || code === "document_preview_failed";
      return /** @type {PageOutcome} */ ({
        kind: "undrawable",
        why: ordinary ? WHY_UNDRAWABLE : saveProblem(/** @type {{ message?: string }} */ (error)),
      });
    },
  );

  /* #1459: reading is off (no TIKA_URL). The virus scan rides on the page-one
     request above, so nothing is lost by not asking; the file is attached as
     it is, and nothing here says a read failed. */
  if (!documentReading) return { page, read: Promise.resolve(/** @type {ReadOutcome} */ ({ kind: "attached" })) };

  const read = readAfter.then(() => inspectPickedDocument(householdId, file, { signal })).then(
    (result) => {
      /* The upload would refuse it too, so it leaves the entry now. */
      if (result.attachmentDisposition === "rejected") {
        return /** @type {ReadOutcome} */ ({ kind: "refused", why: result.message ?? WHY_REFUSED });
      }
      const fields = /** @type {readonly string[]} */ (SUGGESTION_FIELDS);
      return /** @type {ReadOutcome} */ ({
        kind: "read",
        extracted: Boolean(result.extracted),
        suggestions: (result.suggestions ?? [])
          .filter((one) => fields.includes(one.field))
          .map((one) => ({ field: /** @type {SuggestionField} */ (one.field), value: one.value })),
        message: result.message ?? "",
      });
    },
    (error) => /** @type {ReadOutcome} */ ({
      kind: "unread",
      message: tooLarge(error) ? TOO_LARGE : saveProblem(/** @type {{ message?: string }} */ (error)),
    }),
  );

  return { page, read };
}

/**
 * What a read carries into the form: each suggestion whose field is still
 * empty, never over what someone typed.
 *
 * @param {{ field: SuggestionField, value: string }[]} suggestions
 * @param {(field: SuggestionField) => string} valueOf  the field's current value
 */
export function suggestionsToCarry(suggestions, valueOf) {
  return suggestions.filter((one) => !String(valueOf(one.field) ?? "").trim());
}

/**
 * The caption's second line once the read is done.
 *
 * @param {Extract<ReadOutcome, { kind: "read" | "unread" | "attached" }>} read
 * @param {number} carried  how many fields it filled
 */
export function captionOf(read, carried) {
  if (read.kind === "attached") return CAP_ATTACHED;
  if (read.kind === "unread" || !read.extracted) return CAP_UNREAD;
  /* A message beside extracted text is the server saying what it could not
     do; its sentence sits beneath, so the caption keeps to what holds. */
  if (read.message) return CAP_ATTACHED;
  return carried ? CAP_CARRIED : CAP_NOTHING;
}
