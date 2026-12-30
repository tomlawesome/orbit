import { z } from "zod";

import { setSessionCookie } from "@/lib/auth/cookies";
import { CredentialSupersededError, PasswordChangeRequiredError } from "@/lib/auth/errors";
import { authErrorResponse } from "@/lib/auth/http";
import { issuePasswordChangeHold } from "@/lib/auth/password-change-hold";
import { assertPasswordBounds, hashNewPassword } from "@/lib/auth/password";
import { requireRecentAuthentication, unproven } from "@/lib/auth/recent-auth";
import { createSession } from "@/lib/auth/session";
import { getAuthConfig } from "@/lib/env";
import {
  assertNotRefusedPassword,
  hasLocalCredential,
  recordSupersededSignIn,
  setPassword,
  type PasswordChangeOutcome,
} from "@/server/local-credentials";
import { json } from "@/server/http/json";
import { write } from "@/server/http/wrap";

const bodySchema = z.object({
  password: z.string(),
  currentPassword: z.string().optional(),
});

function changed(outcome: PasswordChangeOutcome): Response {
  return json(
    { changed: outcome.replaced, sessionsRevoked: outcome.sessionsRevoked },
    { headers: { "cache-control": "no-store" } },
  );
}

/**
 * Sets or changes the signed-in caller's own password (ADR-0023 §5-§7).
 *
 * "Always challenge" (ADR-0023 §5), via the shared
 * `requireRecentAuthentication`: a caller who already has a password is
 * challenged with `currentPassword`, intent `password_change` — verified
 * exactly as a sign-in is, same backoff, same gate, same generic failure. A
 * caller with no password yet is OIDC-only, adding local sign-in for the
 * first time, intent `password_set`, and goes through a step-up proof cookie
 * instead.
 *
 * `setPassword` decides, and enforces, the rest of §7: a first password
 * revokes nothing; a replacement revokes every session — this caller's
 * included — so this re-issues the caller's own session in the same response
 * exactly as the ADR requires.
 */
export const POST = write(async (event, session) => {
  const submitted = bodySchema.parse(await event.request.json());
  const alreadySet = await hasLocalCredential(session.user.id);

  const confirmed = await requireRecentAuthentication(event, session, submitted, alreadySet ? "password_change" : "password_set");

  assertPasswordBounds(submitted.password);

  /* A signed-in change clears a refused sign-in's mark too (#1881), so it is
     held to the same rule: not the refused password. */
  await assertNotRefusedPassword(session.user.id, submitted.password);

  const passwordHash = await hashNewPassword(submitted.password);

  let outcome;
  try {
    outcome = await setPassword(session.user.id, passwordHash, session.user.id, {
      credentialVersion: confirmed.credentialVersion,
    });
  } catch (error) {
    if (!(error instanceof CredentialSupersededError)) throw error;
    /* The password that was confirmed has been replaced, so it is a wrong
       `currentPassword` by now: the same answer, counted the same. */
    await recordSupersededSignIn(session.user.id);
    throw unproven();
  }

  if (outcome.replaced) {
    /* Every session this account held, this one included, just died inside
       `setPassword`. A fresh one for this browser is the "re-issues the
       caller's own" half of ADR-0023 §7 — not a sign-in, so no CSRF or
       origin check beyond the one `write()` already made for this request. */
    const config = getAuthConfig();
    let reissued;
    try {
      reissued = await createSession(session.user.id, config, event.request.headers.get("user-agent"), {
        credentialVersion: outcome.credentialVersion,
      });
    } catch (error) {
      /* Another password was saved since: this change is reported, and this
         browser signs in again with whatever the password is now. */
      if (error instanceof CredentialSupersededError) return changed(outcome);
      /* Saved, but a refusal re-marked the account in between (#1881): no
         session, and the change-password hold instead of a raw 403
         (errors.ts). The change itself stands and is reported. */
      if (error instanceof PasswordChangeRequiredError) {
        const hold = await issuePasswordChangeHold(event.cookies, error, config);
        return json(
          {
            changed: outcome.replaced,
            sessionsRevoked: outcome.sessionsRevoked,
            state: "password_change_required",
            refusedAt: hold.refusedAt,
          },
          { headers: { "cache-control": "no-store" } },
        );
      }
      throw error;
    }
    setSessionCookie(event.cookies, reissued.token, config);
  }

  return changed(outcome);
}, { errorResponse: authErrorResponse });
