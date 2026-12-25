import { authErrorResponse } from "@/lib/auth/http";
import { assertSameOrigin } from "@/lib/auth/session";
import { getAuthConfig } from "@/lib/env";
import { decideSignInApproval } from "@/server/sign-in-approvals";
import { api } from "@/server/http/wrap";

/**
 * The one press that decides a pending sign-in (#1033, ADR-0027 §4).
 *
 * Signed out by design -- the whole point is that the person reading the mail
 * need not be signed in, and is not signed in by answering -- so this takes
 * the bare wrapper and asserts same-origin. The token in the body is the whole
 * authorisation, exactly as the setup route's token is.
 *
 * IT IS A POST, AND THAT IS THE DESIGN. Opening the link approves nothing:
 * mail scanners follow links, and a factor that a scanner could satisfy is not
 * a factor (build ruling, 2026-09-18). The approval page reads the request
 * with a plain load and nothing changes until somebody presses one of its two
 * buttons.
 *
 * One generic answer for an unknown, lapsed, spent or already-decided token:
 * whoever is holding a guess learns nothing from it, the same rule a setup
 * link follows.
 */
export const POST = api(
  async (event) => {
    const config = getAuthConfig();
    assertSameOrigin(event.request.headers, config);

    let body: Record<string, unknown> = {};
    try {
      const parsed = await event.request.json();
      if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
    } catch {
      // A malformed body is answered by the checks below.
    }
    const token = typeof body.token === "string" ? body.token : "";
    const decision = body.decision === "denied" ? "denied" : "approved";

    const { recorded } = await decideSignInApproval(token, decision);

    return new Response(
      JSON.stringify({ recorded, decision }),
      { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } },
    );
  },
  { errorResponse: authErrorResponse },
);
