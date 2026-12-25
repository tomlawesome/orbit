import { authErrorResponse } from "@/lib/auth/http";
import { assertSameOrigin } from "@/lib/auth/session";
import { getAuthConfig } from "@/lib/env";
import { passwordResetQueue } from "@/server/local-credentials/reset-queue";
import { readLenientJson } from "@/server/http/body";
import { api } from "@/server/http/wrap";

/**
 * Takes a request to reset a forgotten password (#2172, ADR-0053 §2).
 *
 * Signed out by design, so it takes the bare wrapper and asserts same-origin.
 *
 * One answer for every body: an address with an account, one without, text
 * that is no address, no text at all. Nothing that depends on the address
 * happens before it, so neither the answer nor the time it takes says whether
 * an account exists. Keep it so: no database read, no mail and no waiting on
 * the queue belongs here.
 */
export const POST = api(
  async (event) => {
    assertSameOrigin(event.request.headers, getAuthConfig());

    const { email } = await readLenientJson(event.request);
    passwordResetQueue.add(typeof email === "string" ? email : "");

    return new Response(
      JSON.stringify({ accepted: true }),
      { status: 202, headers: { "content-type": "application/json", "cache-control": "no-store" } },
    );
  },
  { errorResponse: authErrorResponse },
);
