/* What every route handler of the engine is wrapped in (#735, #1326).
 *
 * There is deliberately very little here. The engine's seam already speaks
 * Web-standard `Headers` and `Response` and takes the event's cookies as-is,
 * so a route handler needs no translation — only the error envelope every
 * route shares, and the CSRF check every write shares.
 */
import { appErrorResponse, MalformedJsonError } from "@/lib/app-error";
import { assertCsrf, requireSession, type AuthenticatedSession } from "@/lib/auth/session";
import type { ApiEvent, ApiHarnessAnswer } from "@/server/http/types";
import { getAuthConfig } from "@/lib/env";
import { assertKeyUsable, noteRefusedSignIn } from "@/server/key-state";
import { assertOutsideMaintenance } from "@/server/maintenance";

/**
 * The sign-in routes (#1405 section 4): a refusal on one of these is a person
 * being turned away, so it is logged, boundedly. The provider's return,
 * `/api/auth/callback`, is not wrapped and logs its own.
 */
const SIGN_IN_ROUTES = new Set([
  "/api/auth/login",
  "/api/auth/local/login",
  "/api/auth/local/login/pending",
  "/api/auth/local/reset",
  "/api/auth/local/setup",
  "/api/auth/local/setup/view",
  "/api/auth/bootstrap/claim",
  "/api/auth/bootstrap/local",
  "/api/auth/approve",
]);

type Answer = Promise<Response> | Response;

export type WrapOptions = {
  errorResponse?: (error: unknown) => Response;
  openWhileKeyUnusable?: boolean;
};

/**
 * A wrapped handler. The second argument is the fixture harness, bound to the
 * matched route by the router.
 */
export type WrappedHandler = (event: ApiEvent, harness?: (event: ApiEvent) => ApiHarnessAnswer) => Promise<Response>;

/**
 * A body that does not parse as JSON is the client's fault (#1688): every
 * route's `request.json()` throws MalformedJsonError (400) instead of the bare
 * SyntaxError the envelope cannot tell from Orbit's own failure (500). Said
 * once here, as a body parser does at the boundary, rather than in each of
 * the routes that read a body. A route's own `.catch()` still sees it.
 */
function guardJsonBody(request: Request): void {
  const parse = request.json.bind(request);
  request.json = async () => {
    try {
      return await parse();
    } catch (error) {
      if (error instanceof SyntaxError) throw new MalformedJsonError();
      throw error;
    }
  };
}

/**
 * Wraps a read handler: engine failures become the shared error envelope.
 *
 * `errorResponse` exists because the auth routes answer in a different
 * envelope — `authErrorResponse` reports provider and configuration failures
 * that mean nothing on a workspace route, and it already delegates the
 * maintenance case back to `appErrorResponse` so the bounded 503 contract
 * (#523) holds either way.
 *
 * THE ENCRYPTION KEY GATE (#1405). With no usable key every wrapped route
 * answers `503 {"error":"encryption_key_unavailable"}` before anything else is
 * looked at: the maintenance guard, the session, a credential. A fail-closed
 * interceptor, like the maintenance guard (ADR-0013 §2-3): a route added
 * tomorrow is closed the day it exists. `openWhileKeyUnusable` is the one way
 * out, and exactly three routes take it: sign-out, so a member may still leave,
 * and the two public reads that tell a page the instance is closed,
 * `/api/instance/state` and `/api/maintenance` (#1326)
 * (tests/unit/api-key-gate-coverage.test.mjs holds that list). The fixture
 * harness never boots, so it never has a verdict, and is left alone: being
 * called with one, even one that has no answer, skips this gate and no other.
 * No environment variable is read here; only the caller can pass one.
 */
export function api(
  handler: (event: ApiEvent) => Answer,
  { errorResponse = appErrorResponse, openWhileKeyUnusable = false }: WrapOptions = {},
): WrappedHandler {
  return async (event, harness) => {
    try {
      guardJsonBody(event.request);
      const answer = await harness?.(event);
      if (answer) return answer;
      if (!openWhileKeyUnusable && !harness) {
        try {
          assertKeyUsable();
        } catch (error) {
          if (SIGN_IN_ROUTES.has(event.route?.id ?? "")) noteRefusedSignIn();
          throw error;
        }
      }
      return await handler(event);
    } catch (error) {
      /* The envelope owns the status, the code and the no-store header. */
      return errorResponse(error);
    }
  };
}

/**
 * Wraps a write handler: the maintenance guard, a session, and the CSRF pair.
 *
 * The order matters and is the same order the Next routes used. Maintenance
 * first, so a blocked instance answers 503 rather than leaking whether a
 * session is valid; then the session; then the synchronizer token, which is
 * derived from the session and so cannot be checked before it.
 *
 * The handler receives the session it already had to establish, so no route
 * reads it twice.
 *
 * A harness answers before any of that, exactly as `read`'s does. The
 * router passes it in, no route opts in: the create form's document routes
 * (#1245) read a file without an engine, or a session, behind them.
 */
export function write(
  handler: (event: ApiEvent, session: AuthenticatedSession) => Answer,
  options?: WrapOptions,
): WrappedHandler {
  return api(async (event) => {
    await assertOutsideMaintenance(event.cookies);
    const config = getAuthConfig();
    const session = await requireSession(event.cookies, config);
    assertCsrf(event.request.headers, session, config);
    return await handler(event, session);
  }, options);
}

/** Wraps a read handler that needs a session but writes nothing. */
export function read(
  handler: (event: ApiEvent, session: AuthenticatedSession) => Answer,
  options?: WrapOptions,
): WrappedHandler {
  return api(async (event) => {
    await assertOutsideMaintenance(event.cookies);
    const session = await requireSession(event.cookies, getAuthConfig());
    return await handler(event, session);
  }, options);
}
