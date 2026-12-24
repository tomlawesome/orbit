import { listMethods } from "@/server/local-credentials";
import { json } from "@/server/http/json";
import type { SignInMethodsAnswer } from "@/server/http/types";
import { read } from "@/server/http/wrap";

/**
 * The caller's own sign-in methods (ADR-0023 §6).
 *
 * A session and nothing else: this reads the caller's row, never a user id
 * from the path or the query, so there is no way to ask it about somebody
 * else. It is what the settings "Sign-in methods" block renders — a password
 * with the date it last changed, and each linked provider with its issuer and
 * dates. The provider's opaque subject is not in the answer; it says nothing
 * a reader can use and everything a scraper would want.
 */
export const GET = read(async (event, session) => {
  const methods = await listMethods(session.user.id);
  /* The dates as JSON sends them: ISO text. */
  const answer: SignInMethodsAnswer = {
    local: { set: methods.local.set, changedAt: methods.local.changedAt?.toISOString() ?? null },
    oidc: methods.oidc.map((one) => ({ ...one, linkedAt: one.linkedAt.toISOString(), lastLoginAt: one.lastLoginAt.toISOString() })),
  };
  return json(answer, { headers: { "cache-control": "no-store" } });
});
