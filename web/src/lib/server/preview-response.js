import { DOCUMENT_PREVIEW_PAGE_COUNT_HEADER, documentPreviewPageNotFound } from "orbit/server/documents/preview-page";

/* The real answer is the engine's (#1326). The document preview route, still in
   web/, takes both from here. */
export { previewResponse } from "orbit/server/http/preview-response";

/**
 * The fixture harness's placeholder page, under the same headers as a real
 * preview (#1141: a route that answered differently under fixtures once made
 * every staged paper look broken rather than merely faked). A placeholder is
 * one page unless a fixture document says more (`pageCount`, #1610), so any
 * page past the last is the real routes' own 404 (#1300).
 * @param {string} svgString
 * @param {number} [page]
 * @param {number} [pageCount]
 * @returns {Response}
 */
export function placeholderResponse(svgString, page = 1, pageCount = 1) {
  if (page > pageCount) throw documentPreviewPageNotFound();
  return new Response(svgString, {
    status: 200,
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Disposition": "inline",
      "Content-Length": String(Buffer.byteLength(svgString)),
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type": "image/svg+xml",
      "X-Content-Type-Options": "nosniff",
      [DOCUMENT_PREVIEW_PAGE_COUNT_HEADER]: String(pageCount),
    },
  });
}
