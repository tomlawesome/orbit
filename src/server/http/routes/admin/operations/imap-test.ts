import { verifyImapIngestionProvider } from "@/server/admin-operations";
import { json } from "@/server/http/json";
import { write } from "@/server/http/wrap";

/**
 * Runs a live IMAP connectivity check against the configured mailbox
 * ingestion provider (#735 port). No request body: the provider settings
 * come from the engine's own configuration, not the caller.
 */
export const POST = write(async (_event, session) => {
  const result = await verifyImapIngestionProvider(session.user.id);
  return json(result, { headers: { "cache-control": "no-store" } });
});
