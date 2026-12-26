import type { CookieReader, CookieSink } from "@/lib/http";
import type { AuthConfig } from "@/lib/env";

/**
 * THE REMEMBERED INVITATION (#481, step 3).
 *
 * A signed-out visitor who opens `/invite/<token>` has to go through the
 * identity provider and come back, and the provider's redirect knows nothing
 * about which invitation started it. So the token is parked here: HTTP-only,
 * same-site lax so it survives the top-level navigation back from the
 * provider, and one hour — long enough to create an account with the provider,
 * short enough that a shared computer does not carry it into next week.
 *
 * Deliberately NOT the login transaction's `returnTo`. That value comes off a
 * query string a stranger can write; this one is set by Orbit, after it has
 * confirmed the invitation exists and is open.
 */

export function invitationCookieName(config: AuthConfig): string {
  return config.secureCookies ? "__Host-orbit-invite" : "orbit-invite";
}

/** One hour, and no renewal: a stalled sign-in starts again from the mail. */
export const INVITATION_COOKIE_MAX_AGE_SECONDS = 3600;

export function setInvitationCookie(cookies: CookieSink, token: string, config: AuthConfig): void {
  cookies.set(invitationCookieName(config), token, {
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: "lax",
    path: "/",
    maxAge: INVITATION_COOKIE_MAX_AGE_SECONDS,
  });
}

export function clearInvitationCookie(cookies: CookieSink, config: AuthConfig): void {
  cookies.set(invitationCookieName(config), "", {
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
}

/** What the callback reads to decide where a fresh session should land. */
export function readInvitationCookie(cookies: CookieReader, config: AuthConfig): string | null {
  const value = cookies.get(invitationCookieName(config));
  return value ? value : null;
}

/**
 * THE INVITED LANDING (#871) — a marker carried across the redirect a
 * redemption ends with.
 *
 * `redeemInvitation` sets the session's active household directly, so by the
 * time `/invite/[token]` redirects to `/` the session already answers "which
 * household" the way it would for a member of ten years — there is nothing
 * left there to tell an invited reader's FIRST landing apart from their
 * hundredth. This cookie is that difference: `POST /api/invitations/redeem`
 * sets it, the page passes it on with the redirect, and `GET /api/auth/session`
 * reports it on every read while it is there, changing nothing (#1326,
 * ADR-0035 B). The arrival clears it, with `POST /api/auth/session/landed`,
 * once it has started the welcome, so another tab's read cannot use the
 * welcome up, and a refresh of `/`, a bookmark or a Back afterwards does not
 * play it again. If that call fails the welcome can play again until the
 * marker expires.
 *
 * Two minutes is generous for a redirect and a page load, and nowhere near
 * long enough to matter if a reader's tab sits open unattended.
 */

export function invitedLandingCookieName(config: AuthConfig): string {
  return config.secureCookies ? "__Host-orbit-invited" : "orbit-invited";
}

export const INVITED_LANDING_COOKIE_MAX_AGE_SECONDS = 120;

export function setInvitedLandingCookie(cookies: CookieSink, config: AuthConfig): void {
  cookies.set(invitedLandingCookieName(config), "1", {
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: "lax",
    path: "/",
    maxAge: INVITED_LANDING_COOKIE_MAX_AGE_SECONDS,
  });
}

/** Whether the marker is there. Reads only: see the note above. */
export function readInvitedLandingCookie(cookies: CookieReader, config: AuthConfig): boolean {
  return Boolean(cookies.get(invitedLandingCookieName(config)));
}

export function clearInvitedLandingCookie(cookies: CookieSink, config: AuthConfig): void {
  cookies.set(invitedLandingCookieName(config), "", {
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
}
