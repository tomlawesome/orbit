import { readHeldImapAttachmentPreview } from "@/server/mail-in/imap-attachment-preview";
import { parseDocumentPreviewPage } from "@/server/documents/preview-page";
import { previewResponse } from "@/server/http/preview-response";
import { read } from "@/server/http/wrap";

/**
 * A picture of one page of an attachment still staged inside a waiting mail
 * receipt (#1155); `?page=N` and `X-Orbit-Page-Count` as the accepted
 * document's preview route has them (#1300) — the same reading card and reader an accepted document's
 * preview draws into, before the member has decided whether to accept it.
 *
 * Answered only to the mail's own recipient, and only while the message is
 * still `pending_review` and the attachment still `stored`; every other case
 * answers the same 404 an unknown or already-decided receipt does (never a
 * 403 — see `readHeldImapAttachmentPreview`). No `documents` row is read or
 * created; acceptance is unchanged.
 */
export const GET = read(
  async (event, session) => {
    const receiptId = event.params.receiptId;
    const attachmentId = event.params.attachmentId;
    const page = parseDocumentPreviewPage(event.url.searchParams);
    const preview = await readHeldImapAttachmentPreview(session.user.id, receiptId, attachmentId, page);
    return previewResponse(preview);
  },
);
