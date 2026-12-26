import { inspectItemDocument } from "@/server/item-document-inspection";
import { declaredBytes, documentFilename } from "@/server/http/document-headers";
import { json } from "@/server/http/json";
import { write } from "@/server/http/wrap";

/**
 * Sniffs an in-progress upload's media type before it is attached to an item
 * (#735 port).
 *
 * The body streams straight through to `inspectItemDocument` — filename and
 * declared size travel as headers, not JSON, because the body itself is the
 * raw file bytes.
 */
export const POST = write(
  async (event, session) => {
    const householdId = event.params.householdId;
    const filename = documentFilename(event.request.headers);
    const size = declaredBytes(event.request.headers, "x-orbit-declared-bytes");
    return json(
      await inspectItemDocument({ userId: session.user.id, householdId, filename, body: event.request.body, declaredBytes: size }),
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);
