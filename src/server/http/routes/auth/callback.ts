import {
  clearTransactionCookie,
  sessionCookieName,
  setSessionCookie,
  transactionCookieName,
} from "@/lib/auth/cookies";
import { clearClaimCookie } from "@/lib/auth/bootstrap";
import { constantTimeEqual, openLoginTransaction, transactionKind } from "@/lib/auth/crypto";
import { AuthError, PasswordChangeRequiredError, asAuthError } from "@/lib/auth/errors";
import { authErrorResponse } from "@/lib/auth/http";
import { reportAuthCallbackFailure } from "@/lib/auth/observability";
import { completeAuthorization, discoverProvider } from "@/lib/auth/oidc";
import { provisionIdentity } from "@/lib/auth/provision";
import { completeStepUp, isStepUpIntent, setStepUpProofCookie } from "@/lib/auth/recent-auth";
import { issuePasswordChangeHold } from "@/lib/auth/password-change-hold";
import { createSession, deleteSessionToken } from "@/lib/auth/session";
import type { ApiEvent } from "@/server/http/types";
import { getAuthConfig, type AuthConfig } from "@/lib/env";
import { readInvitationCookie } from "@/server/invitations/cookie";
import { assertKeyUsable, KeyUnavailableError, noteRefusedSignIn } from "@/server/key-state";
import { linkIdentity } from "@/server/local-credentials";

/**
 * Where the identity provider sends the browser back (#735 port).
 *
 * Not wrapped by `api()`: a failure here must land the person on Orbit's own
 * error screen with the transaction cookie cleared, not on a JSON envelope.
 * That is what `callbackFailure` does, and it is why this file handles its
 * own errors.
 *
 * This is also the route nothing in `web/` fetches — the provider calls it,
 * so a scan of what the front end requests does not see it. It is the
 * operator-registered redirect URI, it is `OIDC_CALLBACK_PATH` in the config
 * contract. The transaction cookie is read here and nowhere else.
 */
function callbackFailure(error: unknown, config: AuthConfig, event: ApiEvent): Response {
  /* No usable encryption key (#1405): a refused sign-in, logged as one, not
     a provider failure. The error screen it lands on is answered with the
     locked screen by the page gate in hooks.server.js. */
  if (error instanceof KeyUnavailableError) {
    noteRefusedSignIn();
    clearTransactionCookie(event.cookies, config);
    const locked = new URL("/auth/error", config.appUrl);
    locked.searchParams.set("code", "encryption_key_unavailable");
    return new Response(null, {
      status: 303,
      headers: { location: locked.href, "cache-control": "no-store" },
    });
  }
  const authError = asAuthError(error);
  reportAuthCallbackFailure(authError.code, authError.tokenExchangeReason);
  const target = new URL("/auth/error", config.appUrl);
  target.searchParams.set("code", authError.code);
  clearTransactionCookie(event.cookies, config);
  return new Response(null, {
    status: 303,
    headers: { location: target.href, "cache-control": "no-store" },
  });
}

export async function GET(event: ApiEvent): Promise<Response> {
  let config: AuthConfig;
  try {
    config = getAuthConfig();
  } catch (error) {
    /* No config means no error screen to redirect to, so this one case
       answers in the JSON envelope instead. */
    return authErrorResponse(error);
  }

  try {
    /* Not wrapped by `api()`, so the encryption key gate is here, first
       (#1405): no exchange with the provider and no session without a key,
       even for a sign-in that started while the key was fine. */
    assertKeyUsable();
    if (!config.oidc) {
      throw new AuthError("auth_not_configured", "OpenID Connect sign-in is not configured on this instance", 503);
    }

    const providerError = event.url.searchParams.get("error");
    if (providerError) {
      throw new AuthError("provider_error", "The identity provider declined the sign-in request", 401);
    }

    const code = event.url.searchParams.get("code");
    const returnedState = event.url.searchParams.get("state");
    const transactionCookie = event.cookies.get(transactionCookieName(config));
    if (!code || !returnedState || !transactionCookie) {
      throw new AuthError("invalid_request", "The authorization response is incomplete", 400);
    }

    const transaction = await openLoginTransaction(transactionCookie, config);
    /* Constant-time, because a timing-distinguishable state comparison is how
       an attacker searches for a valid one. */
    if (!constantTimeEqual(returnedState, transaction.state)) {
      throw new AuthError("invalid_state", "The authorization state does not match", 400);
    }

    const metadata = await discoverProvider(config.oidc);
    /* The ID token travels on only to a new session (#1316 decision 26a):
       sign-out sends it back to the provider as `id_token_hint`. A step-up and
       a link create no session, so they drop it. */
    const { identity, idToken } = await completeAuthorization(config.oidc, metadata, code, transaction);

    /* What the provider's answer is FOR is decided by the transaction this
       process sealed, never by anything on the request (ADR-0022 §2). Four
       kinds now: the ordinary login and the claim, the step-up (ADR-0023 §5),
       and the link (ADR-0023 §6). Each one's authorisation was decided before
       the browser left for the provider and travels in the sealed
       transaction, which is why the switch reads `transactionKind` rather
       than anything on this request. */
    const kind = transactionKind(transaction);
    let user;
    switch (kind) {
      case "step-up": {
        /* A step-up proves the person is still there. It signs nobody in,
           creates nothing and links nothing: it mints the two-minute proof the
           action will consume, and sends the browser back to the action
           (ADR-0023 §5). A stale or missing `auth_time` has already been
           refused by `completeAuthorization` as `step_up_failed`, and lands on
           the error screen with no proof and the action still blocked. */
        if (!isStepUpIntent(transaction.intent)) {
          throw new AuthError("invalid_state", "The sign-in transaction is invalid or has expired", 400);
        }
        const proof = await completeStepUp({
          identity,
          sessionId: transaction.stepUpSessionId as string,
          intent: transaction.intent,
          config,
        });
        clearTransactionCookie(event.cookies, config);
        setStepUpProofCookie(event.cookies, proof, config);
        return new Response(null, {
          status: 303,
          headers: {
            location: new URL(transaction.returnTo, config.appUrl).href,
            "cache-control": "no-store",
          },
        });
      }
      case "link": {
        /* Linking (ADR-0023 §6). Like the step-up, this signs nobody in: the
           person already has a session, and what they have just gained is a
           second way to start the next one. The account the identity attaches
           to is the one sealed into the transaction by `link/oidc/start`,
           after that route checked the session and re-challenged them — never
           anything on this request. A provider account that already belongs to
           an Orbit account is `link_exists` and lands on the error screen. */
        const linkUserId = transaction.linkUserId as string;
        /* Sealed before links carried their session: there is nothing to
           check it against, so it is refused and can be started again. */
        if (!transaction.linkSessionId) {
          throw new AuthError("invalid_state", "The sign-in transaction is invalid or has expired", 400);
        }
        await linkIdentity(linkUserId, identity, { sessionId: transaction.linkSessionId });
        clearTransactionCookie(event.cookies, config);
        return new Response(null, {
          status: 303,
          headers: {
            location: new URL(transaction.returnTo, config.appUrl).href,
            "cache-control": "no-store",
          },
        });
      }
      case "bootstrap":
        /* The claim: this sign-in creates the first administrator and seats
           the instance's primary administrator. A racing claimant that loses
           the lock is refused with `bootstrap_claimed` and creates nothing. */
        user = await provisionIdentity(identity, { bootstrap: true });
        clearClaimCookie(event.cookies, config);
        break;
      case "login":
        user = await provisionIdentity(identity);
        break;
      default:
        throw new AuthError("invalid_state", "The sign-in transaction is invalid or has expired", 400);
    }
    if (user.disabledAt) {
      throw new AuthError("account_disabled", "This Orbit account is disabled", 403);
    }

    /* A successful login always replaces the browser's previous session.
       Create the replacement first (#1151 A1-R6): if the old token were
       deleted first and createSession then failed -- a transient database
       error, say -- the reader would be left with neither session, signed
       out by a blip that had nothing to do with their sign-in. */
    const previousSessionToken = event.cookies.get(sessionCookieName(config));
    let session;
    try {
      session = await createSession(user.id, config, event.request.headers.get("user-agent"), { idToken });
    } catch (error) {
      /* A refused sign-in marked this account's password (#1881): the mark
         holds by every way in, the provider's included, so this sign-in gets
         the change-password hold and the door's new-password card, never a
         session. The ID token is not carried: a hold is not a session, and
         the session the save mints signs out of Orbit only. */
      if (!(error instanceof PasswordChangeRequiredError)) throw error;
      const hold = await issuePasswordChangeHold(event.cookies, error, config);
      clearTransactionCookie(event.cookies, config);
      const door = new URL("/login", config.appUrl);
      door.searchParams.set("password", "new");
      /* The moment only, for the card's sentence; the door takes both out of
         the address bar before it draws. */
      door.searchParams.set("refusedAt", hold.refusedAt);
      /* Where the save then lands, worked out as the success path below
         works it out (#1901 ruling 3): an invited reader goes back to the
         invitation. The invitation cookie stays for /invite/[token] to
         clear. */
      door.searchParams.set("returnTo", signedInDestination(event, config, transaction.returnTo));
      return new Response(null, {
        status: 303,
        headers: { location: door.href, "cache-control": "no-store" },
      });
    }
    await deleteSessionToken(previousSessionToken);

    clearTransactionCookie(event.cookies, config);
    setSessionCookie(event.cookies, session.token, config);

    /* #481: a sign-in that STARTED from an invitation goes back to the
       invitation, which is the one place redemption is written. The token is
       read from Orbit's own HTTP-only cookie rather than from `returnTo`,
       because returnTo comes off a query string a stranger can write and this
       cookie is only ever set after the invitation was found and found open.
       The invite screen clears it, whatever the outcome. */
    const destination = new URL(signedInDestination(event, config, transaction.returnTo), config.appUrl);

    return new Response(null, {
      status: 303,
      headers: {
        location: destination.href,
        "cache-control": "no-store",
      },
    });
  } catch (error) {
    return callbackFailure(error, config, event);
  }
}

/**
 * Where a signed-in reader goes next (#481): the invitation the sign-in
 * started from, read from Orbit's own cookie, else the transaction's sealed
 * returnTo. Shared by the success path and the change-password hold (#1901).
 */
function signedInDestination(event: ApiEvent, config: AuthConfig, returnTo: string): string {
  const pendingInvitation = readInvitationCookie(event.cookies, config);
  return pendingInvitation ? `/invite/${encodeURIComponent(pendingInvitation)}` : returnTo;
}
