import { ZodError } from "zod";
import { appErrorResponse, KeyUnavailableError, MaintenanceActiveError, MalformedJsonError, reportUnexpectedError } from "@/lib/app-error";
import { AuthError, asAuthError } from "@/lib/auth/errors";
import {
  reportAuthConfiguration,
  reportAuthProviderDiscoveryFailure,
  reportAuthTokenExchangeFailure,
} from "@/lib/auth/observability";

export function authErrorResponse(error: unknown): Response {
  // The guard's block is not an authentication failure: it must keep its
  // bounded 503 contract (#523) rather than collapse into provider_error.
  if (error instanceof MaintenanceActiveError) return appErrorResponse(error);
  /* Nor is a locked instance (#1405): the same bounded 503 every API gives. */
  if (error instanceof KeyUnavailableError) return appErrorResponse(error);
  /* Nor is a body that is not JSON (#1688): the client's 400, as everywhere. */
  if (error instanceof MalformedJsonError) return appErrorResponse(error);
  /* The answer below hides an unexpected fault as provider_error, so the log
     has to say it (#1326). */
  if (!(error instanceof AuthError) && !(error instanceof ZodError)) reportUnexpectedError(error);
  const authError = error instanceof ZodError
    ? new AuthError("auth_not_configured", "Authentication runtime configuration is incomplete", 503, { cause: error })
    : asAuthError(error);

  if (authError.code === "auth_not_configured") reportAuthConfiguration("invalid");
  if (authError.code === "discovery_failed") reportAuthProviderDiscoveryFailure();
  if (authError.code === "token_exchange_failed") reportAuthTokenExchangeFailure(authError.tokenExchangeReason ?? "provider_rejected");

  return Response.json(
    { error: { code: authError.code, message: authError.message } },
    { status: authError.status, headers: { "Cache-Control": "no-store" } },
  );
}
