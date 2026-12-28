import { openDocumentDownload } from "@/server/document-repository";
import { contentDisposition } from "@/server/http/content-disposition";
import { read } from "@/server/http/wrap";

/**
 * Streams a document's decrypted bytes to an authorized reader (#735 port):
 * verified in one pass, decrypted into the response in the next; never held
 * whole (#1571).
 *
 * Returns a bare `Response`, not `json()` — the body is the file — carrying
 * every header the Next route set, especially the sandboxed CSP and
 * `no-store`: this is the one route serving a caller-controlled filename and
 * fixed content type as a direct download.
 */
export const GET = read(
  async (event, session) => {
    const documentId = event.params.documentId;
    const download = await openDocumentDownload(session.user.id, documentId);
    return new Response(download.body, {
      status: 200,
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Disposition": contentDisposition(download.displayName),
        "Content-Length": String(download.sizeBytes),
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Content-Type": "application/octet-stream",
        "X-Content-Type-Options": "nosniff",
      },
    });
  },
);
