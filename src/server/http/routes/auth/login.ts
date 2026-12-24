import { hasClaimProof, isClaimed } from "@/lib/auth/bootstrap";
import { AuthError } from "@/lib/auth/errors";
import { authErrorResponse } from "@/lib/auth/http";
import { safeReturnPath } from "@/lib/auth/crypto";
import { getAuthConfig } from "@/lib/env";
import { startOidc } from "@/server/http/oidc-start";
import { api } from "@/server/http/wrap";

/**
 * Starts the OIDC authorization-code flow (#735 port).
 *
 * Signed out by design — this is what a caller with no session hits — so it
 * takes the bare wrapper rather than `read()`.
 *
 * The redirect is a Response built by hand, never a throw: the wrapper would
 * catch one and render it as an error. It also keeps the status exact, and 302
 * here is not interchangeable with 303.
 *
 * `event.cookies.set` still reaches this response — the router applies cookie
 * writes to whatever the handler returns.
 */
export const GET = api(
  async (event) => {
    const config = getAuthConfig();
    if (!config.oidc) {
      throw new AuthError("auth_not_configured", "OpenID Connect sign-in is not configured on this instance", 503);
    }
    /* While the instance is unclaimed the provider is unreachable without the
       claim cookie (ADR-0022 §2): the first sign-in is what creates the first
       administrator, so anyone who can start it can seize the instance. The
       claim travels on into the sealed transaction, which is how the callback
       learns it from a value the browser cannot forge. */
    const claimed = await isClaimed();
    if (!claimed && !(await hasClaimProof(event.cookies, config))) {
      throw new AuthError("bootstrap_required", "This Orbit instance has not been claimed yet", 403);
    }

    const location = await startOidc(event, config, {
      returnTo: safeReturnPath(event.url.searchParams.get("returnTo")),
      ...(claimed ? {} : { bootstrap: true }),
    });

    return new Response(null, {
      status: 302,
      headers: { location, "cache-control": "no-store" },
    });
  },
  { errorResponse: authErrorResponse },
);
