import { getAuthConfig } from "@/lib/env";
import { requireSession } from "@/lib/auth/session";
import type { ApiEvent } from "@/server/http/types";
import { assertKeyUsable } from "@/server/key-state";
import { assertOutsideMaintenance } from "@/server/maintenance";
import { verifySenderAddress } from "@/server/mail-in/sender-addresses";

/**
 * The one-use link Orbit mails to a sending address (ADR-0017 decision 3,
 * slice 4, #745).
 *
 * A mail program can only issue a GET, so this is one — and that is exactly
 * why the link is worth nothing on its own. Consuming it needs the SESSION
 * too: the token must match a row belonging to the member who is signed in,
 * so somebody who can read the mail but is not that member gains nothing from
 * it. The token is one-use, it expires, and only its digest was ever stored.
 *
 * Every outcome is a redirect to the check's own landing (#2077) rather than
 * a JSON body, because a person opened this from their mail program and an
 * error envelope is not an answer to them. Signed out redirects to sign in and
 * comes back. A checked link lands with the row's id and the number of held
 * messages the check released; the landing reads that row back from the
 * member's own rows only. A bad, spent, expired or someone-else's link all
 * land identically, on the bare landing, byte for byte: this page must not
 * become a way of asking whether a token is real.
 *
 * Written without the shared `api()` wrapper on purpose — that wrapper turns
 * anything thrown into the error envelope, which would swallow a redirect.
 */
const LANDING = "/settings/mail/checked";

function seeOther(location: string) {
  return new Response(null, { status: 303, headers: { location, "cache-control": "no-store" } });
}

export async function GET(event: ApiEvent) {
  /* Not wrapped, so the encryption key gate is here, first (#1405): with no
     usable key this reads no session and no encrypted address, and the
     reader is sent to the screen that says why. */
  try {
    assertKeyUsable();
  } catch {
    return seeOther("/maintenance");
  }
  /* The same maintenance gate `read` and `write` apply (SEC-P1/1): a link
     opened during a window verifies nothing, and the one-use token stays
     good for after it. An administrator passes, as everywhere else. */
  try {
    await assertOutsideMaintenance(event.cookies);
  } catch {
    return seeOther("/maintenance");
  }
  const token = event.url.searchParams.get("token") ?? "";

  let session;
  try {
    session = await requireSession(event.cookies, getAuthConfig());
  } catch {
    // returnTo is the only parameter the login page reads to come back here.
    const back = encodeURIComponent(`${event.url.pathname}${event.url.search}`);
    return seeOther(`/login?returnTo=${back}`);
  }

  let checked;
  try {
    checked = await verifySenderAddress(session.user.id, token);
  } catch {
    return seeOther(LANDING);
  }
  const query = new URLSearchParams({ id: checked.id, released: String(checked.released) });
  return seeOther(`${LANDING}?${query}`);
}
