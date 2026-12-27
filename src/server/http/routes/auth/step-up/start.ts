import { safeReturnPath } from "@/lib/auth/crypto";
import { AuthError } from "@/lib/auth/errors";
import { authErrorResponse } from "@/lib/auth/http";
import { isStepUpIntent } from "@/lib/auth/recent-auth";
import { getAuthConfig } from "@/lib/env";
import { readLenientJson } from "@/server/http/body";
import { json } from "@/server/http/json";
import { startOidc } from "@/server/http/oidc-start";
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

    const body = await readLenientJson(event.request);
    const intent = body.intent;
    if (!isStepUpIntent(intent)) {
      throw new AuthError("invalid_request", "The step-up request names no known action", 400);
    }

    const location = await startOidc(event, config, {
      returnTo: safeReturnPath(typeof body.returnTo === "string" ? body.returnTo : null),
      stepUpSessionId: session.id,
      intent,
      maxAge: 0,
    });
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
