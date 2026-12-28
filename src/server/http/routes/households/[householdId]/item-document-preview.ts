import { AppError, appErrorResponse } from "@/lib/app-error";
import { previewItemDocument } from "@/server/item-document-preview";
import { parseDocumentPreviewPage } from "@/server/documents/preview-page";
import { PREVIEW_STREAM_HEADERS } from "@/server/http/preview-response";
import { write } from "@/server/http/wrap";

const encoder = new TextEncoder();

const line = (value: unknown) => encoder.encode(`${JSON.stringify(value)}\n`);

/**
 * A failure after the stream has started, as its last line: an AppError's
 * own code and words, anything else the shared envelope's generic ones
 * (which also logs it), never internal error text.
 */
async function errorLine(error: unknown) {
  if (error instanceof AppError) return { error: { code: error.code, message: error.message } };
  const body = await appErrorResponse(error).json().catch(() => null);
  const envelope = body?.error;
  if (envelope && typeof envelope.code === "string" && typeof envelope.message === "string") {
    return { error: { code: envelope.code, message: envelope.message } };
  }
  return { error: { code: "internal_error", message: "Orbit could not complete the request" } };
}

const base64 = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");

/**
 * One page of a file the create form has just been given, before it belongs
 * to any item (#1245; the render is #476's): page one, or page N for
 * `?page=N` (#1300), refused as the other preview routes refuse it.
 *
 * The body streams straight through to `previewItemDocument`, exactly as
 * the sibling inspection route streams to `inspectItemDocument` — filename
 * and declared size travel as headers because the body is the raw file.
 * Nothing is kept: the form uploads the file again onto the item it saves.
 *
 * ADR-0033 step 5: the virus check comes first and the reader is told when
 * it is done, then that Orbit has moved on to the preview. So the answer is
 * NDJSON, one JSON object per line, written as each stage ends:
 *
 *   {"stage":"scanned","scanned":true}   the scan passed ("false" where the
 *                                        instance has scanning off, so the
 *                                        lane says "scanned clean" only
 *                                        when something scanned it)
 *   {"stage":"preview","mediaType":"image/png","pageCount":3,"bytes":"<base64>"}
 *   or {"error":{"code":"...","message":"..."}}   if drawing failed
 *
 * Anything refused before the scan has finished — the session, the name,
 * the size, the type, malware, a scanner that is down — is still the
 * ordinary JSON error with its own status, because no line has been written
 * yet. The stream is private, never cached and never sniffed, since the
 * bytes on its last line are derived from private document content.
 */
export const POST = write(
  async (event, session) => {
    const householdId = event.params.householdId;
    const page = parseDocumentPreviewPage(event.url.searchParams);
    const encodedFilename = event.request.headers.get("x-orbit-filename");
    if (!encodedFilename) throw new AppError("document_filename_required", "The document filename is required", 422);
    try {
      decodeURIComponent(encodedFilename);
    } catch {
      throw new AppError("document_filename_invalid", "The document filename is invalid", 422);
    }
    const declaredHeader = event.request.headers.get("x-orbit-declared-bytes");
    const declaredBytes = declaredHeader ? Number(declaredHeader) : undefined;
    if (declaredBytes !== undefined && (!Number.isSafeInteger(declaredBytes) || declaredBytes < 0)) {
      throw new AppError("document_size_invalid", "The document size is invalid", 422);
    }

    let markScanned: (scanned: boolean) => void = () => {};
    const scannedOnce = new Promise<boolean>((resolve) => {
      markScanned = resolve;
    });
    const preview = previewItemDocument({
      userId: session.user.id,
      householdId,
      body: event.request.body,
      declaredBytes,
      page,
      onScanned: (scanned) => markScanned(scanned),
    });
    /* Whichever comes first. A refusal before the scan has passed rejects
       here, and `write` answers it as the ordinary JSON error. onScanned
       always fires before the preview can resolve, so the second branch is
       only a guard. */
    const scanned = await Promise.race([scannedOnce, preview.then((drawn) => drawn.scanned)]);

    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {
        const send = (value: unknown) => {
          if (!cancelled) controller.enqueue(line(value));
        };
        send({ stage: "scanned", scanned });
        preview
          .then(
            (drawn) => {
              try {
                send({ stage: "preview", mediaType: drawn.mediaType, pageCount: drawn.pageCount, bytes: base64(drawn.bytes) });
              } finally {
                drawn.bytes.fill(0);
              }
            },
            async (error) => send(await errorLine(error)),
          )
          .catch(() => undefined)
          .finally(() => {
            if (!cancelled) controller.close();
          });
      },
      cancel() {
        /* The reader went away (a new pick, "not this one"); the preview
           still settles, and its bytes are still zeroed above. */
        cancelled = true;
      },
    });
    return new Response(body, { status: 200, headers: PREVIEW_STREAM_HEADERS });
  },
);
