import { redirect } from "@sveltejs/kit";

import { askEngine, unanswered } from "$lib/server/ask-engine.js";

const SESSION = "/api/auth/session";
const REDEEM = "/api/invitations/redeem";
const BEGIN = "/api/invitations/begin";

/**
 * THE LINK IN THE MAIL (#481, steps 3 to 5).
 *
 * The one screen in `web/` that runs on the server on purpose. It has to: the
 * token arrives in the URL, the decision needs the session cookie, and the
 * remembered-invitation cookie is HTTP-only, so none of it can happen in the
 * browser. It is also why this route is open in `hooks.server.js` — a signed
 * out stranger is exactly who this address is written for.
 *
 * Two ways in, one path:
 *
 *   SIGNED OUT and the invitation is open — the token is parked in a
 *   short-lived HTTP-only cookie and the reader goes to the identity provider.
 *   The callback sends them back HERE, now with a session, and the branch
 *   below does the work. So redemption is written once, not twice.
 *
 *   SIGNED IN — redeem, and on success go to `/`, not `/home` (#871). The
 *   session's active household is already set by then, but the arrival still
 *   plays: the same climb, the same labelled sky, the same discovered count
 *   every newcomer gets. What never appears is the household CHOICE — there
 *   is nothing left to choose — so at the point that choice would stand, the
 *   sky moves to the household the invitation named instead, and the dial
 *   arrives exactly as it does for anyone. The invited-landing cookie is how
 *   the arrival tells this first landing apart from an ordinary return visit,
 *   both of which carry the same `activeHouseholdId` by then; the first-run
 *   tour shows exactly as it would for anyone whose `tour_seen_at` is null.
 *
 * Every other outcome renders this screen with one line and one action. None
 * of them names the household: a spent, withdrawn or misaddressed link tells
 * whoever holds it nothing it did not already know.
 *
 * The one place a page view becomes an API write (#1326, ADR-0035 C). The
 * engine's two routes set and clear the cookies; `fetch` copies them onto this
 * page's answer.
 */
export const ssr = true;
export const prerender = false;

/** @type {import("./$types").PageServerLoad} */
export async function load({ params, fetch }) {
  /** @param {string} path @param {Record<string, string>} [headers] */
  const post = (path, headers) => askEngine(fetch, path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ token: params.token }),
  });

  const session = await askEngine(fetch, SESSION);
  if (!session.answer && session.status !== 401) throw unanswered(SESSION);

  if (session.answer) {
    const { status, answer } = await post(REDEEM, { "x-csrf-token": session.answer.csrfToken });
    if (answer) {
      if (answer.state === "joined" || answer.state === "already_member") redirect(303, "/");
      return drawn(answer);
    }
    /* The session ended in between: this reader is signed out, as below. */
    if (status !== 401) throw unanswered(REDEEM);
  }

  const { answer } = await post(BEGIN);
  if (!answer) throw unanswered(BEGIN);
  /* No returnTo: the cookie is what carries the invitation, and it was set
     by Orbit after checking the token rather than read off a query string. */
  if (answer.state === "open") redirect(303, "/api/auth/login");
  return drawn(answer);
}

/** @param {import("orbit/lib/contract").InvitationAnswer} answer */
function drawn({ state, inviterName }) {
  return { state, inviterName };
}
