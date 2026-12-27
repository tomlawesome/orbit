import { ZodError } from "zod";
import { AppError, KeyUnavailableError, MaintenanceActiveError, MalformedJsonError, RateLimitedError, RetryLaterError } from "@/lib/errors";
import { AuthError } from "@/lib/auth/errors";
import { log, operationalErrorDetail } from "@/lib/logger";

/* The classes live in the framework-free `@/lib/errors` (ADR-0015 decision
   1) so operator artifacts can bundle domain code without linking Next.
   They are re-exported here because this is where the rest of the codebase
   already imports them from, and that should keep working. */
export { AppError, KeyUnavailableError, MaintenanceActiveError, MalformedJsonError, RateLimitedError, RetryLaterError };

function isPayloadTooLarge(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { status?: unknown }).status === 413;
}

/**
 * The one record of a fault Orbit did not raise on purpose, coded and never
 * the error's text. A refusal or an over-sized body is the request's fault
 * and is not logged.
 */
export function reportUnexpectedError(error: unknown): void {
  if (error instanceof AppError || isPayloadTooLarge(error)) return;
  log.error({
    event: "application.error",
    state: "degraded",
    reason: "unexpected_failure",
    action: "inspect_admin_diagnostics",
    impact: "application_degraded",
    detail: operationalErrorDetail(error),
  });
}

/** Converts expected API failures into a consistent, non-cacheable response. */
export function appErrorResponse(error: unknown): Response {
  /* #1405: no usable encryption key. No Retry-After: nothing says when the
     key will be back, and a guess would only send clients back too soon. */
  if (error instanceof KeyUnavailableError) {
    return Response.json({ error: "encryption_key_unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  if (error instanceof MaintenanceActiveError) {
    const headers: Record<string, string> = { "Cache-Control": "no-store" };
    const secondsRemaining = error.expectedEndAt
      ? Math.ceil((error.expectedEndAt.getTime() - Date.now()) / 1000)
      : 0;
    if (secondsRemaining > 0) headers["Retry-After"] = String(secondsRemaining);
    return Response.json({ error: "maintenance_active" }, { status: 503, headers });
  }
  if (error instanceof AuthError || error instanceof AppError) {
    const headers: Record<string, string> = { "Cache-Control": "no-store" };
    if (error instanceof RateLimitedError || error instanceof RetryLaterError) headers["Retry-After"] = String(error.retryAfterSeconds);
    return Response.json(
      { error: { code: error instanceof AuthError ? error.code : error.code, message: error.message } },
      { status: error.status, headers },
    );
  }
  if (error instanceof ZodError) {
    return Response.json(
      { error: { code: "validation_failed", message: "The submitted data is invalid", issues: error.issues } },
      { status: 422, headers: { "Cache-Control": "no-store" } },
    );
  }
  /* A body over a request size limit that is not an AppError: SvelteKit's
     own 413 when a body runs past the server-wide BODY_SIZE_LIMIT (#1285;
     the image sets it to Infinity since #1390, but a deployment may not).
     It is the client's request at fault, not Orbit, so it answers 413 and
     never the 500 below. */
  if (isPayloadTooLarge(error)) {
    return Response.json(
      { error: { code: "request_too_large", message: "That request is too large" } },
      { status: 413, headers: { "Cache-Control": "no-store" } },
    );
  }
  reportUnexpectedError(error);
  return Response.json(
    { error: { code: "internal_error", message: "Orbit could not complete the request" } },
    { status: 500, headers: { "Cache-Control": "no-store" } },
  );
}
