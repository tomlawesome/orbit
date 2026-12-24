import { requireRecentAuthentication } from "@/lib/auth/recent-auth";
import { unlinkIdentity } from "@/server/local-credentials";
import { readLenientJson } from "@/server/http/body";
import { json } from "@/server/http/json";
import { write } from "@/server/http/wrap";

/**
 * Removes one linked provider identity (ADR-0023 §6).
 *
 * The identity id comes off the path, but it is only ever matched against the
 * caller's own rows: somebody else's id is not found rather than refused, so
 * the answer cannot be used to discover which identities exist.
 *
 * `unlinkIdentity` refuses with `link_last_method` unless a password, or
 * another identity while the provider is switched on, survives it.
 */
export const DELETE = write(async (event, session) => {
  const body = await readLenientJson(event.request);

  const recentAuthentication = await requireRecentAuthentication(event, session, body, "unlink_method");
  const identityId = event.params.identityId;
  const result = await unlinkIdentity(session.user.id, identityId, recentAuthentication);
  return json(result, { headers: { "cache-control": "no-store" } });
});
