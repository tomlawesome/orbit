import {
  clearPendingSignInCookie,
  sessionCookieName,
  setPendingSignInCookie,
  setSessionCookie,
} from "@/lib/auth/cookies";
import { AuthError, CredentialSupersededError, PasswordChangeRequiredError } from "@/lib/auth/errors";
import { authErrorResponse } from "@/lib/auth/http";
import { assertSameOrigin, createSession, deleteSessionToken } from "@/lib/auth/session";
import { getAuthConfig } from "@/lib/env";
import { recordSupersededSignIn, verifyCredential } from "@/server/local-credentials";
import {
  SIGN_IN_APPROVAL_TTL_MS,
  secondFactorConfigured,
  startSignInApproval,
} from "@/server/sign-in-approvals";
import { readLenientJson } from "@/server/http/body";
import { signInAttempts } from "@/server/http/sign-in-attempts";
import { api } from "@/server/http/wrap";

/**
 * Signs a local user in with an email address and a password (ADR-0023 §4).
 *
 * Signed out by design, so it takes the bare wrapper and asserts same-origin;
 * there is no session yet for a CSRF token to be derived from.
 *
 * There are exactly two failures. `credentials_invalid` answers an unknown
 * address, a wrong password, a locked or disabled account and one with no
 * password — one status, one body, one derivation's worth of time, so nobody
 * can ask this route whether an address has an Orbit account.
 * `too_many_attempts` answers a saturated verification gate and a visitor's
 * network address with too many failures (ADR-0054 §5), in the same words,
 * whatever the account. Neither carries a field name, a count or a
 * remaining-time hint, because each of those would be the same question asked
 * more politely.
 *
 * A successful sign-in replaces the browser's previous session exactly as the
 * OIDC callback does -- when there is one to replace it with. Since #1033 the
 * ordinary answer to a correct password is a PENDING sign-in rather than a
 * session (ADR-0027 §1): the reader is mailed an approval link and this tab
 * waits. The session is minted by `login/pending` once somebody has pressed
 * Approve, so the only way past this route is through a mailbox.
 *
 * The factor is off as a whole, and only as a whole, when the instance has no
 * mail relay configured (ADR-0027 §2) -- an instance that cannot send has no
 * way to ask, and locking every password out of it would be worse than the
 * door it already has. A setting the instance cannot read is not "no relay":
 * that sign-in is refused with 503 (`sign_in_unavailable`), because the
 * password is not the whole of it. There is no per-user switch and no
 * remembered browser.
 */
const INVALID_MESSAGE = "That email address and password do not match an Orbit account";

const invalidCredentials = () => new AuthError("credentials_invalid", INVALID_MESSAGE, 401);

const tooManyAttempts = () => new AuthError("too_many_attempts", "Too many sign-in attempts; try again shortly", 429);

/**
 * Checks the password, counted against the visitor's network address (ADR-0054
 * §5). A refusal comes before any account is looked up. The place is taken
 * before the check starts and settled whatever happens, so one address never
 * has more than five checks under way; only a rejected password counts.
 */
async function checkPassword(limitKey: string | null, email: string, password: string) {
  const place = signInAttempts.begin(limitKey);
  if (place === null) throw tooManyAttempts();
  try {
    const verdict = await verifyCredential(email, password);
    if (verdict.outcome === "throttled") throw tooManyAttempts();
    if (verdict.outcome !== "verified") {
      place.failed();
      throw invalidCredentials();
    }
    return verdict;
  } finally {
    /* Does nothing after `failed()`: the first call settles the place. */
    place.release();
  }
}

/**
 * Runs the half of a sign-in that follows the password check. A password saved
 * since then makes the one that was checked wrong, so it is answered and
 * counted exactly like one.
 */
async function withCheckedPassword<T>(limitKey: string | null, userId: string, mint: () => Promise<T>): Promise<T> {
  try {
    return await mint();
  } catch (error) {
    if (!(error instanceof CredentialSupersededError)) throw error;
    signInAttempts.begin(limitKey)?.failed();
    await recordSupersededSignIn(userId);
    throw invalidCredentials();
  }
}

export const POST = api(
  async (event) => {
    const config = getAuthConfig();
    assertSameOrigin(event.request.headers, config);

    /* A malformed body is a failed sign-in, answered exactly like one: the
       empty strings below still cost the decoy derivation, so a probe cannot
       be told apart from a genuine attempt by how long it took. */
    const body = await readLenientJson(event.request);
    const field = (name: string) => (typeof body[name] === "string" ? String(body[name]) : "");

    const limitKey = event.addressLimitKey();
    const verdict = await checkPassword(limitKey, field("email"), field("password"));

    await deleteSessionToken(event.cookies.get(sessionCookieName(config)));

    if (await secondFactorConfigured()) {
      /* The address the approval is judged on: the visitor's own when the
         proxy is named in ORBIT_TRUSTED_PROXIES (ADR-0054 §2), and otherwise
         the address that connected, which behind a proxy is the proxy's. */
      let clientAddress = null;
      try {
        clientAddress = event.getClientAddress();
      } catch {
        /* An adapter that cannot say is answered by the page's own wording for
           an address it could not read, never by a guess. */
        clientAddress = null;
      }
      const pending = await withCheckedPassword(limitKey, verdict.userId, () => startSignInApproval(
        verdict.userId,
        { userAgent: event.request.headers.get("user-agent"), clientAddress },
        { credentialVersion: verdict.credentialVersion },
      ));
      setPendingSignInCookie(event.cookies, pending.claim, config, Math.floor(SIGN_IN_APPROVAL_TTL_MS / 1000));

      /* Deliberately bounded: whether a link is waiting, when it lapses, and
         when this tab may ask for another. Never the address it went to, and
         never the link. `limited` is ADR-0027 §8's "check the mail we already
         sent" and is the one thing the card says differently. */
      return new Response(
        JSON.stringify({
          authenticated: false,
          pending: {
            expiresAt: pending.expiresAt.toISOString(),
            canResendAt: pending.canResendAt.toISOString(),
            limited: pending.limited,
          },
        }),
        { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } },
      );
    }

    /* No relay, so no factor: the password is the whole of the sign-in, and
       this is the route as it stood before #1033. */
    let session;
    try {
      session = await withCheckedPassword(limitKey, verdict.userId, () => createSession(
        verdict.userId,
        config,
        event.request.headers.get("user-agent"),
        { credentialVersion: verdict.credentialVersion },
      ));
    } catch (error) {
      /* The account was disabled between the verification and this insert.
         `verifyCredential` already answers a disabled account generically, so
         the race must answer the same way rather than reveal what happened. */
      if (error instanceof AuthError && error.code === "account_disabled") {
        throw invalidCredentials();
      }
      /* A refused sign-in marked this password (#1881): somebody else knows
         it. With no relay there is no second factor (ADR-0027 §2), so the
         password would be the whole of the way to a new one, and the person
         who knew it could take the account through the hold. Refused instead,
         with no hold and no session; the way back is a setup link from an
         administrator (owner's coordinator decision on the #1881 review:
         OWASP/NIST, a known-compromised password is reset only through a
         verified channel). Only a VERIFIED password gets here, so this tells
         nobody anything a wrong password could. */
      if (error instanceof PasswordChangeRequiredError) {
        throw new AuthError(
          "password_recovery_required",
          "This password can no longer sign in; ask an administrator for a new setup link",
          403,
        );
      }
      throw error;
    }
    /* Only now: a refused sign-in writes no cookie, whatever refused it. */
    clearPendingSignInCookie(event.cookies, config);
    setSessionCookie(event.cookies, session.token, config);

    return new Response(
      JSON.stringify({ authenticated: true }),
      { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } },
    );
  },
  { errorResponse: authErrorResponse },
);
