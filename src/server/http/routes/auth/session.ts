import { authErrorResponse } from "@/lib/auth/http";
import { csrfTokenForSession, readSession, type AuthenticatedSession } from "@/lib/auth/session";
import type { SessionAnswer, SignedOutAnswer } from "@/server/http/types";
import { getAuthConfig } from "@/lib/env";
import { documentHouseholdQuotaBytes, documentRetentionDays } from "@/server/documents/config";
import { listVisibleHouseholds } from "@/server/join-requests";
import { readInvitedLandingCookie } from "@/server/invitations/cookie";
import {
  ARCHIVE_PASSPHRASE_MAX,
  ARCHIVE_PASSPHRASE_MIN,
  maxArchiveFileBytes,
} from "@/server/portable-archive-limits";
import { RECEIPT_RETENTION_MS, RECOVERY_WINDOW_MS, wholeDays } from "@/server/retention-windows";
import { hasOnwardHousehold } from "@/server/workspace-repository";
import { json } from "@/server/http/json";
import { api } from "@/server/http/wrap";

/**
 * Whether this session has a household to go to: its active one, with no
 * query, or else any that `hasOnwardHousehold` finds. A failed read answers
 * null, "not known", and the rest of the session answer stands. It must not
 * answer false: a page would send a member of a household to `/`, and the
 * arrival there would send them straight back.
 */
async function belongsSomewhere(session: AuthenticatedSession): Promise<boolean | null> {
  if (session.activeHouseholdId) return true;
  try {
    return await hasOnwardHousehold(session.user.id, session.user.isInstanceAdmin);
  } catch {
    return null;
  }
}

/**
 * Who the caller is, and the token their writes must carry (#735 port).
 *
 * Deliberately not built on `read()`: an absent session is a normal answer
 * here, not a failure. Every other route wants 401-and-stop; this one is how
 * the front end asks whether it is signed in at all, so it reports
 * `authenticated: false` rather than throwing.
 *
 * The CSRF token is derived from the session token rather than stored, so it
 * cannot be handed out to a caller who did not already present the session it
 * belongs to.
 *
 * `limits` and `retention` (#1336) are the engine's own numbers: the archive
 * file ceiling and passphrase bounds, and how many days Orbit keeps a
 * document it was asked to remove, a household whose deletion was requested,
 * and an unreviewed mail-in receipt. The browser prints and checks against
 * these rather than holding copies. `documentDays` is read per request, so it
 * follows the operator's `DOCUMENT_RETENTION_DAYS`.
 *
 * `justJoined` and `visibleHouseholds` (#871) answer for a reader who has just
 * redeemed an invitation: they are here on every read while the
 * invited-landing cookie is, and absent otherwise. The extra
 * `listVisibleHouseholds` read (the query the newcomer's own count runs off,
 * per #453's labelled sky) happens only then. This read never sets or clears a
 * cookie (#1326, ADR-0035 B); `POST /api/auth/session/landed` clears that one.
 *
 * `hasHousehold` is always here: whether this reader has a household to go to,
 * which `activeHouseholdId` alone cannot say, or null when that is not known
 * (see `belongsSomewhere`).
 */
export const GET = api(
  async (event) => {
    const config = getAuthConfig();
    const session = await readSession(event.cookies, config);
    if (!session) {
      return json({ authenticated: false } satisfies SignedOutAnswer, { status: 401, headers: { "cache-control": "no-store" } });
    }
    const justJoined = session.activeHouseholdId
      ? readInvitedLandingCookie(event.cookies, config)
      : false;
    return json(
      {
        authenticated: true,
        user: session.user,
        activeHouseholdId: session.activeHouseholdId,
        hasHousehold: await belongsSomewhere(session),
        expiresAt: session.expiresAt.toISOString(),
        csrfToken: csrfTokenForSession(session, config),
        limits: {
          archiveFileBytes: maxArchiveFileBytes({ householdQuotaBytes: documentHouseholdQuotaBytes() }),
          passphraseMin: ARCHIVE_PASSPHRASE_MIN,
          passphraseMax: ARCHIVE_PASSPHRASE_MAX,
        },
        retention: {
          documentDays: documentRetentionDays(),
          recoveryDays: wholeDays(RECOVERY_WINDOW_MS),
          receiptDays: wholeDays(RECEIPT_RETENTION_MS),
        },
        ...(justJoined
          ? { justJoined: true, visibleHouseholds: await listVisibleHouseholds(session.user.id) }
          : {}),
      } satisfies SessionAnswer,
      { headers: { "cache-control": "no-store" } },
    );
  },
  { errorResponse: authErrorResponse },
);
