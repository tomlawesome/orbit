import { restoreDocument } from "@/server/document-repository";
import { json } from "@/server/http/json";
import { write } from "@/server/http/wrap";

/** Undoes a soft delete requested via `requestDocumentDeletion` (#735 port). */
export const POST = write(async (event, session) => {
  const documentId = event.params.documentId;
  const document = await restoreDocument(session.user.id, documentId);
  return json({ document }, { headers: { "Cache-Control": "no-store" } });
});
