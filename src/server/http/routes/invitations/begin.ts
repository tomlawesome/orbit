import { authErrorResponse } from "@/lib/auth/http";
import { assertSameOrigin } from "@/lib/auth/session";
import type { InvitationAnswer } from "@/server/http/types";
import { getAuthConfig } from "@/lib/env";
import { json } from "@/server/http/json";
import { tokenFrom } from "@/server/http/token-body";
import { api } from "@/server/http/wrap";
import { inspectInvitation } from "@/server/invitations";
import { setInvitationCookie } from "@/server/invitations/cookie";

/**
 * A signed-out reader opening the link in an invitation mail (#481; #1326,
 * ADR-0035 C): what the link is worth and, when it is open, the invitation
 * remembered in the one-hour cookie, so that it survives the trip to the
 * identity provider.
 *
 * Signed out by design, so it takes the bare wrapper and asserts same-origin.
 * It never redeems, whoever is signed in, and never names the household: the
 * two fields are picked by name.
 */
export const POST = api(
  async (event) => {
    const config = getAuthConfig();
    assertSameOrigin(event.request.headers, config);

    const token = await tokenFrom(event.request);
    const { state, inviterName } = await inspectInvitation(token);
    if (state === "open") setInvitationCookie(event.cookies, token, config);

    const answer: InvitationAnswer = { state, inviterName };
    return json(answer, { headers: { "cache-control": "no-store" } });
  },
  { errorResponse: authErrorResponse },
);
