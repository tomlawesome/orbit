import { requireInstanceAdministrator } from "@/server/authorization";
import { getKekRotationStatus } from "@/server/documents/rotation-status";
import { json } from "@/server/http/json";
import { read } from "@/server/http/wrap";

/**
 * Whether a document-KEK rotation is open, since when, and whether this
 * process is holding the second key (#956) — for the administration screen's
 * rotation card. Bounded like the sibling documents/health route: states and
 * a timestamp, never key ids or key material.
 */
export const GET = read(
  async (_event, session) => {
    await requireInstanceAdministrator(session.user.id);
    return json(
      { rotation: await getKekRotationStatus() },
      { headers: { "cache-control": "no-store" } },
    );
  },
);
