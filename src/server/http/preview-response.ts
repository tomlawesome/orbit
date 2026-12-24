import { DOCUMENT_PREVIEW_PAGE_COUNT_HEADER } from "@/server/documents/preview-page";

/**
 * The headers of the dropped file's preview, which is streamed as NDJSON
 * (src/server/http/routes/households/[householdId]/item-document-preview.ts).
 * Its fixture sends the same ones (#1326).
 */
export const PREVIEW_STREAM_HEADERS = {
  "Cache-Control": "private, no-store",
  "Content-Type": "application/x-ndjson; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
};

/**
 * The page preview response, shared by every route that answers one
 * (#1155): the accepted-document route
 * (`/api/documents/[documentId]/preview`) and the staged-attachment route
 * (`/api/imap-inbox/[receiptId]/attachments/[attachmentId]/preview`). Kept in
 * one place so the two routes' headers can never drift apart.
 *
 * `X-Orbit-Page-Count` (#1300) is the document's page count, pdf.js's own
 * `numPages` read after the structure check (1 for an image), so the reader
 * can say "page N of M" and turn pages without Orbit storing a count.
 *
 * Private and non-cacheable, sniff-proof, and served under a null CSP,
 * because the bytes are derived from private document content even though
 * they are only an image.
 */
export function previewResponse(preview: { bytes: Buffer; mediaType: string; pageCount: number }): Response {
  const responseBody = Uint8Array.from(preview.bytes);
  preview.bytes.fill(0);
  return new Response(responseBody, {
    status: 200,
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Disposition": "inline",
      "Content-Length": String(responseBody.length),
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type": preview.mediaType,
      "X-Content-Type-Options": "nosniff",
      [DOCUMENT_PREVIEW_PAGE_COUNT_HEADER]: String(preview.pageCount),
    },
  });
}
