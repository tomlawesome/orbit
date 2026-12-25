import { describeDevice } from "@/lib/auth/device";
import { authErrorResponse } from "@/lib/auth/http";
import { listSessions } from "@/lib/auth/session";
import { json } from "@/server/http/json";
import { SESSION_LIST_LIMIT } from "@/server/http/session-limits";
import { read } from "@/server/http/wrap";

/**
 * "Where you're signed in" (#482): every session the caller holds, reduced
 * to what a reader is allowed to see.
 *
 * Bounded per-session facts only — never the token hash, and never the raw
 * user agent, which `describeDevice` (lib/auth/device.ts) turns into a
 * coarse two-word description before it leaves the server. No IPs either:
 * the sessions table does not record one, and this is not the place to
 * start.
 *
 * Sorted current session first, then by most recently seen: the device the
 * reader is looking at right now is the one they least need to hunt for, and
 * after that the list reads as "most active first". Capped at
 * SESSION_LIST_LIMIT after that sort, so the cap always keeps the current
 * session and the ones most worth acting on.
 *
 * `viaProvider` (#1444) says whether the session began at the sign-in
 * provider, so settings tells a reader the provider signs them out only when
 * it will. It is a yes/no; the sealed ID token is never read here.
 */
export const GET = read(async (_event, session) => {
  const rows = await listSessions(session.user.id);
  const list = rows
    .map((row) => ({
      id: row.id,
      current: row.id === session.id,
      createdAt: row.createdAt.toISOString(),
      lastSeenAt: row.lastSeenAt ? row.lastSeenAt.toISOString() : null,
      device: describeDevice(row.userAgent),
      viaProvider: row.viaProvider,
    }))
    .sort((left, right) => {
      if (left.current !== right.current) return left.current ? -1 : 1;
      const leftSeen = left.lastSeenAt ? Date.parse(left.lastSeenAt) : -Infinity;
      const rightSeen = right.lastSeenAt ? Date.parse(right.lastSeenAt) : -Infinity;
      return rightSeen - leftSeen;
    })
    .slice(0, SESSION_LIST_LIMIT);
  return json({ sessions: list }, { headers: { "cache-control": "no-store" } });
}, { errorResponse: authErrorResponse });
