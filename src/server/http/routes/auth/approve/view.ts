import { authErrorResponse } from "@/lib/auth/http";
import { assertSameOrigin } from "@/lib/auth/session";
import type { ApprovalView } from "@/server/http/types";
import { getAuthConfig } from "@/lib/env";
import { json } from "@/server/http/json";
import { tokenFrom } from "@/server/http/token-body";
import { api } from "@/server/http/wrap";
import { readSignInApproval } from "@/server/sign-in-approvals";
import { formatApprovalMoment } from "@/server/sign-in-approvals/mail";

/**
 * What an approval link asks somebody to approve (ADR-0027 §4; #1326, ADR-0035
 * C). It reads and never decides: only `POST /api/auth/approve` writes an
 * outcome. Signed out by design, like that route. An unknown token is `null`.
 *
 * A POST although it only reads, so that the token travels in the body and not
 * in an address that servers and browsers keep.
 *
 * The moments are worded here by the function the mail words them with, so the
 * screen and the mail say the same thing.
 */
export const POST = api(
  async (event) => {
    assertSameOrigin(event.request.headers, getAuthConfig());

    const seen = await readSignInApproval(await tokenFrom(event.request));
    const answer: ApprovalView = {
      request: seen && {
        instance: seen.instance,
        device: seen.device,
        where: seen.where,
        requestedAt: formatApprovalMoment(seen.requestedAt),
        expiresAt: formatApprovalMoment(seen.expiresAt),
        state: seen.state,
      },
    };
    return json(answer, { headers: { "cache-control": "no-store" } });
  },
  { errorResponse: authErrorResponse },
);
