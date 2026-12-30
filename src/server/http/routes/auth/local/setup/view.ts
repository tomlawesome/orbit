import { AuthError } from "@/lib/auth/errors";
import { authErrorResponse } from "@/lib/auth/http";
import { assertSameOrigin } from "@/lib/auth/session";
import { getAuthConfig } from "@/lib/env";
import { json } from "@/server/http/json";
import { tokenFrom } from "@/server/http/token-body";
import type { SetupLinkView } from "@/server/http/types";
import { api } from "@/server/http/wrap";
import { setupTokenOwner } from "@/server/local-credentials";

/**
 * Whether a setup, recovery or reset link still works (#2172, ADR-0055 §11).
 * `/setup/<token>` asks before it draws a form. Signed out by design, like the
 * route that spends the link, and only that route decides: this one writes
 * nothing, so looking at a link never uses it up.
 *
 * It is no use to somebody guessing. A token is 32 random bytes, the answer is
 * one bit, and every dead kind (unknown, used, expired, account disabled or
 * changed) gets the same one. Anything else that goes wrong is an error, never
 * `live: false`.
 *
 * A POST although it only reads, so that the token travels in the body and not
 * in an address that servers and browsers keep.
 */
export const POST = api(
  async (event) => {
    assertSameOrigin(event.request.headers, getAuthConfig());

    const answer: SetupLinkView = { live: await isLive(await tokenFrom(event.request)) };
    return json(answer, { headers: { "cache-control": "no-store" } });
  },
  { errorResponse: authErrorResponse },
);

async function isLive(token: string): Promise<boolean> {
  try {
    await setupTokenOwner(token);
    return true;
  } catch (error) {
    if (error instanceof AuthError && error.code === "setup_token_invalid") return false;
    throw error;
  }
}
