import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { RateLimitedError } from "@/lib/errors";
import { operationalErrorDetail } from "@/lib/logger";
import { AuthError } from "./errors";
import { authErrorResponse } from "./http";
import { resetAuthObservabilityForTests } from "./observability";

const mocks = vi.hoisted(() => ({
  log: {
    error: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock("@/lib/logger", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/logger")>()), log: mocks.log }));

describe("authentication HTTP diagnostics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAuthObservabilityForTests();
  });

  it("reports a configuration failure once while preserving the fail-closed response", async () => {
    const secret = "http-client-secret-sentinel";
    const error = new z.ZodError([
      { code: "custom", path: ["OIDC_CLIENT_SECRET"], message: secret },
    ]);

    const first = authErrorResponse(error);
    const second = authErrorResponse(error);

    expect(first.status).toBe(503);
    expect(second.status).toBe(503);
    await expect(first.json()).resolves.toEqual({
      error: {
        code: "auth_not_configured",
        message: "Authentication runtime configuration is incomplete",
      },
    });
    expect(mocks.log.error).toHaveBeenCalledWith({
      event: "auth.configuration",
      state: "invalid",
      reason: "configuration_invalid",
      action: "check_configuration",
      impact: "sign_in_blocked",
    });
    expect(mocks.log.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.log.error.mock.calls)).not.toContain(secret);
  });

  it("reports provider discovery failures without exposing provider or exception details", () => {
    const providerUrl = "https://provider.example.invalid/tenant/discovery-sensitive";
    const error = new AuthError(
      "discovery_failed",
      "The OpenID provider configuration could not be validated",
      502,
      { cause: new Error(`provider response contained ${providerUrl}`) },
    );

    const first = authErrorResponse(error);
    const second = authErrorResponse(error);

    expect(first.status).toBe(502);
    expect(second.status).toBe(502);
    expect(mocks.log.error).toHaveBeenCalledWith({
      event: "auth.provider",
      state: "invalid",
      reason: "discovery_failed",
      action: "check_provider",
      impact: "sign_in_blocked",
    });
    expect(mocks.log.error).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(mocks.log.error.mock.calls)).not.toContain(providerUrl);
  });

  it("reports token exchange failure using its closed internal reason without exposing exchange details", () => {
    const sensitiveDetails = [
      "https://provider.example.invalid/token",
      "client-id-sentinel",
      "client-secret-sentinel",
      "authorization-code-sentinel",
      "code-verifier-sentinel",
      "https://orbit.example.invalid/api/auth/callback",
      "provider response contained access_token=token-sentinel",
    ];
    const error = new AuthError(
      "token_exchange_failed",
      "The authorization code could not be exchanged",
      502,
      { cause: new Error(sensitiveDetails.join(" ")), tokenExchangeReason: "invalid_grant" },
    );

    const first = authErrorResponse(error);
    const second = authErrorResponse(error);

    expect(first.status).toBe(502);
    expect(second.status).toBe(502);
    expect(mocks.log.error).toHaveBeenCalledWith({
      event: "auth.provider",
      state: "invalid",
      reason: "invalid_grant",
      action: "check_provider",
      impact: "sign_in_blocked",
    });
    expect(mocks.log.error).toHaveBeenCalledTimes(2);
    const records = JSON.stringify(mocks.log.error.mock.calls);
    for (const value of sensitiveDetails) expect(records).not.toContain(value);
  });

  it("falls back to provider_rejected when a token exchange failure lacks a typed reason", () => {
    const error = new AuthError(
      "token_exchange_failed",
      "The authorization code could not be exchanged",
      502,
    );

    authErrorResponse(error);

    expect(mocks.log.error).toHaveBeenCalledWith({
      event: "auth.provider",
      state: "invalid",
      reason: "provider_rejected",
      action: "check_provider",
      impact: "sign_in_blocked",
    });
    expect(mocks.log.error).toHaveBeenCalledTimes(1);
  });

  it("does not report an ordinary signed-out 401", () => {
    const response = authErrorResponse(new AuthError("session_required", "Authentication is required", 401));

    expect(response.status).toBe(401);
    expect(mocks.log.error).not.toHaveBeenCalled();
    expect(mocks.log.info).not.toHaveBeenCalled();
  });

  it("passes a missing encryption key through as the same bare 503 the other APIs give, not as a provider failure (#1405)", async () => {
    /* imported here, not at the top, so the file's other cases do not depend on the module */
    const { KeyUnavailableError } = await import("@/server/key-state");
    const response = authErrorResponse(new KeyUnavailableError());
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("retry-after")).toBeNull();
    await expect(response.json()).resolves.toEqual({ error: "encryption_key_unavailable" });
    expect(mocks.log.error).not.toHaveBeenCalled();
  });

  describe("an unexpected fault (#1326)", () => {
    const answerOf = async (error: unknown) => {
      const response = authErrorResponse(error);
      return { status: response.status, cache: response.headers.get("cache-control"), body: await response.json() };
    };
    const provider = { status: 502, cache: "no-store", body: { error: { code: "provider_error", message: "Authentication could not be completed" } } };

    it("answers as before and logs the application.error record once, never the error's text", async () => {
      const secret = "unexpected-fault-secret-sentinel";
      const error = new Error(`database said ${secret}`);

      await expect(answerOf(error)).resolves.toEqual(provider);

      expect(mocks.log.error).toHaveBeenCalledTimes(1);
      expect(mocks.log.error).toHaveBeenCalledWith({
        event: "application.error",
        state: "degraded",
        reason: "unexpected_failure",
        action: "inspect_admin_diagnostics",
        impact: "application_degraded",
        detail: operationalErrorDetail(error),
      });
      expect(JSON.stringify(mocks.log.error.mock.calls)).not.toContain(secret);
    });

    it.each([
      ["an AuthError", () => new AuthError("session_required", "Authentication is required", 401), { status: 401, cache: "no-store", body: { error: { code: "session_required", message: "Authentication is required" } } }],
      ["an AppError", () => new RateLimitedError("slow_down", "Too often", 7), provider],
      ["a body over a size limit", () => Object.assign(new Error("too big"), { status: 413 }), provider],
    ])("logs nothing for %s", async (_name, make, answer) => {
      await expect(answerOf(make())).resolves.toEqual(answer);
      expect(mocks.log.error).not.toHaveBeenCalled();
    });

    it("logs only the configuration record for a ZodError", () => {
      authErrorResponse(new z.ZodError([{ code: "custom", path: ["X"], message: "bad" }]));
      expect(mocks.log.error).toHaveBeenCalledTimes(1);
      expect(mocks.log.error).toHaveBeenCalledWith(expect.objectContaining({ event: "auth.configuration" }));
    });
  });
});
