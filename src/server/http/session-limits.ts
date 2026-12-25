/**
 * The most devices "where you're signed in" ever names (#1151 A1-R7).
 * `listSessions` (src/lib/auth/session.ts) has no limit of its own, so an
 * account that quietly accumulated a long tail of old sessions (a token
 * nothing ever revoked, a device nobody signed out of) sent the whole tail
 * down every time that screen was read. Its own sort already puts the
 * current session first and the rest newest-seen first, so the cap drops the
 * stalest ones, never the current or the recently active.
 *
 * Its own module, not an export of the route: a route module exports its
 * methods and nothing else.
 */
export const SESSION_LIST_LIMIT = 20;
