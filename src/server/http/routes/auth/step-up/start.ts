import { setTransactionCookie } from "@/lib/auth/cookies";
import { randomUrlSafe, safeReturnPath, sealLoginTransaction } from "@/lib/auth/crypto";
import { AuthError } from "@/lib/auth/errors";
import { authErrorResponse } from "@/lib/auth/http";
import { createAuthorizationUrl, discoverProvider } from "@/lib/auth/oidc";
import { isStepUpIntent } from "@/lib/auth/recent-auth";
import { getAuthConfig } from "@/lib/env";
import { json } from "@/server/http/json";
import { write } from "@/server/http/wrap";

/**
 * Starts an OIDC step-up (ADR-0023 §5).
 *
 * This is the challenge for someone who has no password: the browser goes back
 * to the provider with `max_age=0` — authenticate this person again, now — and
 * the callback turns a fresh `auth_time` into the short-lived proof that
 * `requireRecentAuthentication` will accept once.
 *
 * Session and CSRF only: no recent-authentication guard, because this IS the
 * challenge. What it cannot be talked into is proving something else — the
 * intent is checked against the closed list here and sealed into the
 * transaction, so the proof that comes back is good for that action and that
 * session and nothing else.
 *
 * The 302 is built by hand for the same reason `GET /api/auth/login` builds
 * its own: a redirect that signals by throwing is one the wrapper would
 * render as an error. A plain form post still gets that 302; the front
 * end's own `handToProvider` (web/src/lib/data/workspace.js) calls this with
 * `redirect: "manual"` so it can drive the hand-off itself, which turns any
 * redirect response into an opaque one it cannot read a location from — so
 * it asks for JSON instead, the same way `POST /api/auth/logout` already
 * answers its own caller (#1151 SF1-F1).
 */
export const POST = write(
  async (event, session) => {
    const config = getAuthConfig();
    if (!config.oidc) {
      throw new AuthError("auth_not_configured", "OpenID Connect sign-in is not configured on this instance", 503);
    }

    let body: Record<string, unknown> = {};
    try {
      const parsed = await event.request.json();
      if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
    } catch {
      // A malformed body is answered by the intent check below.
    }
    const intent = body.intent;
    if (!isStepUpIntent(intent)) {
      throw new AuthError("invalid_request", "The step-up request names no known action", 400);
    }

    const metadata = await discoverProvider(config.oidc);

    const transaction = {
      state: randomUrlSafe(),
      nonce: randomUrlSafe(),
      codeVerifier: randomUrlSafe(),
      returnTo: safeReturnPath(typeof body.returnTo === "string" ? body.returnTo : null),
      stepUpSessionId: session.id,
      intent,
      maxAge: 0,
    };
    setTransactionCookie(event.cookies, await sealLoginTransaction(transaction, config), config);

    const location = createAuthorizationUrl(config.oidc, metadata, transaction).href;
    if (event.request.headers.get("accept")?.includes("application/json")) {
      return json({ location }, { headers: { "cache-control": "no-store" } });
    }
    return new Response(null, {
      status: 302,
      headers: { location, "cache-control": "no-store" },
    });
  },
  { errorResponse: authErrorResponse },
);
