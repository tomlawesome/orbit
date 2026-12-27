import type { InvitationAnswer } from "@/server/http/types";
import { getAuthConfig } from "@/lib/env";
import { json } from "@/server/http/json";
import { tokenFrom } from "@/server/http/token-body";
import { write } from "@/server/http/wrap";
import { redeemInvitation } from "@/server/invitations";
import { clearInvitationCookie, setInvitedLandingCookie } from "@/server/invitations/cookie";

/**
 * The signed-in reader taking up an invitation (#481; #1326, ADR-0035 C). Who
 * joins is the session's user and nobody the body names.
 *
 * Every outcome is a 200 with its state; a spent, withdrawn or misaddressed
 * link is an answer, not a failure. The household is never named: the two
 * fields are picked by name.
 */
export const POST = write(async (event, session) => {
  const config = getAuthConfig();
  /* Spent on arrival, whatever follows, a failure included: a token that
     survived a failed attempt would be tried again by every later sign-in on
     this browser. */
  clearInvitationCookie(event.cookies, config);

  const { state, inviterName } = await redeemInvitation(await tokenFrom(event.request), {
    userId: session.user.id,
    email: session.user.email,
    sessionId: session.id,
  });
  if (state === "joined" || state === "already_member") setInvitedLandingCookie(event.cookies, config);

  const answer: InvitationAnswer = { state, inviterName };
  return json(answer, { headers: { "cache-control": "no-store" } });
});
