import { AppError } from "@/lib/app-error";
import { authErrorResponse } from "@/lib/auth/http";
import { assertSameOrigin } from "@/lib/auth/session";
import { getAuthConfig } from "@/lib/env";
import { passwordResetPipeline } from "@/server/local-credentials/reset-pipeline";
import { resetRequestSource } from "@/server/local-credentials/reset-source";
import { readLenientJson } from "@/server/http/body";
import { SMALL_BODY_LIMIT, tooLarge } from "@/server/http/body-limit";
import type { ApiEvent } from "@/server/http/types";
import { api } from "@/server/http/wrap";

/**
 * The body's bytes, or null for one over the limit. The router refuses one
 * that declares its length; one that does not breaks off at the limit here.
 */
async function readBody(request: Request): Promise<ArrayBuffer | null> {
  try {
    const body = await request.arrayBuffer();
    return body.byteLength > SMALL_BODY_LIMIT ? null : body;
  } catch (error) {
    if (error instanceof AppError && error.status === 413) return null;
    return new ArrayBuffer(0);
  }
}

/** The network address the shell knows, if it knows one. */
function peerAddress(event: ApiEvent): string | null {
  try {
    return event.getClientAddress();
  } catch {
    return null;
  }
}

/**
 * Takes a request to reset a forgotten password (#2172, ADR-0053 §2).
 *
 * Signed out by design, so it takes the bare wrapper and asserts same-origin.
 *
 * One answer for every address: one with an account, one without, text that is
 * no address, no text at all, one that was dropped because too many wait.
 * Nothing that depends on the address happens before it, so neither the answer
 * nor the time it takes says whether an account exists. Keep it so: no
 * database read, no mail and no waiting on the pipeline belongs here.
 */
export const POST = api(
  async (event) => {
    assertSameOrigin(event.request.headers, getAuthConfig());

    const body = await readBody(event.request);
    if (body === null) return tooLarge({ code: "request_too_large", message: "That request is too large" });
    const { email } = await readLenientJson(new Response(body));
    passwordResetPipeline.offer(
      typeof email === "string" ? email : "",
      resetRequestSource(
        peerAddress(event),
        event.request.headers.get("x-forwarded-for"),
        process.env.ORBIT_TRUSTED_PROXIES,
      ),
    );

    return new Response(
      JSON.stringify({ accepted: true }),
      { status: 202, headers: { "content-type": "application/json", "cache-control": "no-store" } },
    );
  },
  { errorResponse: authErrorResponse },
);
