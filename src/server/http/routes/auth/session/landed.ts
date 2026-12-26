import { getAuthConfig } from "@/lib/env";
import { clearInvitedLandingCookie } from "@/server/invitations/cookie";
import { write } from "@/server/http/wrap";

/**
 * The arrival saying the invited welcome has started (#1326, ADR-0035 B): it
 * clears the marker `GET /api/auth/session` reports as `justJoined`. An
 * ordinary write, so neither a followed link nor another site can use the
 * welcome up. The same 204 with or without the marker.
 */
export const POST = write((event) => {
  clearInvitedLandingCookie(event.cookies, getAuthConfig());
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
});
