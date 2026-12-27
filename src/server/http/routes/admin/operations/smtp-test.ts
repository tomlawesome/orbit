import { verifySmtpProvider } from "@/server/admin-operations";
import { json } from "@/server/http/json";
import { write } from "@/server/http/wrap";

/**
 * Runs a live send-path check against the configured SMTP provider (#735
 * port). No request body: the provider settings come from the engine's own
 * configuration, not the caller.
 */
export const POST = write(async (_event, session) => {
  const result = await verifySmtpProvider(session.user.id);
  return json(result, { headers: { "cache-control": "no-store" } });
});
