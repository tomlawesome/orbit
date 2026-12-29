import { sessionCookieName, setSessionCookie } from "@/lib/auth/cookies";
import { AuthError, CredentialSupersededError, PasswordChangeRequiredError } from "@/lib/auth/errors";
import { authErrorResponse } from "@/lib/auth/http";
import { issuePasswordChangeHold } from "@/lib/auth/password-change-hold";
import { assertPasswordBounds, hashNewPassword } from "@/lib/auth/password";
import { assertSameOrigin, createSession, deleteSessionToken } from "@/lib/auth/session";
import { getAuthConfig } from "@/lib/env";
import { assertNotRefusedPassword, consumeSetupToken, setupTokenOwner } from "@/server/local-credentials";
import { announcePasswordChange } from "@/server/local-credentials/password-changed-notice";
import { readLenientJson } from "@/server/http/body";
import type { ApiEvent } from "@/server/http/types";
import { api } from "@/server/http/wrap";

const linkInvalid = () => new AuthError("setup_token_invalid", "This setup link is no longer valid", 400);

/**
 * Spends a setup, recovery or reset link and signs the new password's owner in
 * (ADR-0023 §3). Signed out by design — the token in the body is the whole
 * authorisation, exactly as the invitation redemption route works — so this
 * takes the bare wrapper and asserts same-origin.
 *
 * A token that is unknown, already consumed or expired, one whose account is
 * disabled, and a reset link whose account has no password left are the one
 * generic `setup_token_invalid`: nothing here tells a caller which it was,
 * for the same reason a sign-in failure names no field.
 *
 * A `recovery` or `reset` token replaces an existing password, so
 * `consumeSetupToken` has already revoked every session that account held by the time this
 * creates the new one (ADR-0023 §7) — the same rule a signed-in password
 * change follows, because setting a new password after losing the old one is
 * a password change. A `setup` token has no prior credential and ordinarily
 * no prior session to revoke.
 *
 * A replaced password is told to the account by mail, after this answers and
 * whatever it answers (ADR-0055 §8).
 */
export const POST = api(
  async (event) => {
    const config = getAuthConfig();
    assertSameOrigin(event.request.headers, config);

    const body = await readLenientJson(event.request);
    const field = (name: string) => (typeof body[name] === "string" ? String(body[name]) : "");
    const token = field("token");
    const password = field("password");

    if (token.length === 0) {
      throw linkInvalid();
    }
    assertPasswordBounds(password);

    /* A recovery link is one of the ways out of a refused sign-in's mark
       (#1881), and the new password it sets must not be the refused one. An
       unknown or spent token is refused here, before anything is hashed. */
    await assertNotRefusedPassword(await setupTokenOwner(token), password);

    const passwordHash = await hashNewPassword(password);

    const consumed = await consumeSetupToken(token, passwordHash);

    try {
      return await signInOwner(event, config, consumed);
    } finally {
      if (consumed.replaced && consumed.purpose !== "setup") announcePasswordChange(consumed.userId);
    }
  },
  { errorResponse: authErrorResponse },
);

/** Signs the browser in as the account whose password the link has just set. */
async function signInOwner(
  event: ApiEvent,
  config: ReturnType<typeof getAuthConfig>,
  { userId, credentialVersion }: { userId: string; credentialVersion: Date },
): Promise<Response> {
  /* Kills whatever session THIS browser held, which may belong to a
     different account than the one the token names; `consumeSetupToken`
     already revoked every session the token's own owner held. */
  await deleteSessionToken(event.cookies.get(sessionCookieName(config)));
  let session;
  try {
    session = await createSession(userId, config, event.request.headers.get("user-agent"), { credentialVersion });
  } catch (error) {
    /* Another password has been saved since this link's own: the link no longer
       decides who gets in, and it is spent. */
    if (error instanceof CredentialSupersededError) throw linkInvalid();
    /* The password is saved, and the mark it cleared is already back: a
       refusal landed in between (#1881). As every sign-in route does, the
       answer is the change-password hold, never a raw 403 (errors.ts). */
    if (error instanceof PasswordChangeRequiredError) {
      const hold = await issuePasswordChangeHold(event.cookies, error, config);
      return new Response(
        JSON.stringify({ state: "password_change_required", refusedAt: hold.refusedAt }),
        { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } },
      );
    }
    throw error;
  }
  setSessionCookie(event.cookies, session.token, config);

  return new Response(
    JSON.stringify({ authenticated: true }),
    { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } },
  );
}
