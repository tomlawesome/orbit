import { requireRecentAuthentication } from "@/lib/auth/recent-auth";
import { unlinkIdentity } from "@/server/local-credentials";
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
  let body: Record<string, unknown> = {};
  try {
    const parsed = await event.request.json();
    if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
  } catch {
    // No body, or an unparseable one: the guard below refuses it either way.
  }

  const recentAuthentication = await requireRecentAuthentication(event, session, body, "unlink_method");
  const identityId = event.params.identityId;
  const result = await unlinkIdentity(session.user.id, identityId, recentAuthentication);
  return json(result, { headers: { "cache-control": "no-store" } });
});
