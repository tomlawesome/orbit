import { randomUUID } from "node:crypto";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OidcAuthConfig } from "../env";
import type { TokenExchangeReason } from "./errors";
import {
  createAuthorizationUrl,
  completeAuthorization,
  createProviderLogoutUrl,
  discoverProvider,
  profileFromClaims,
  StaleAuthenticationError,
  STEP_UP_MAX_AUTH_AGE_SECONDS,
  validateIdTokenClaims,
  verifyIdToken,
  type OidcMetadata,
} from "./oidc";

const config: OidcAuthConfig = {
  issuer: "https://auth.example/application/o/orbit/",
  clientId: "orbit",
  clientSecret: "secret",
  callbackUrl: "https://orbit.example/api/auth/callback",
  scopes: "openid profile email",
  claims: { email: "email", emailVerified: "email_verified", name: "name", avatar: "picture" },
};

const metadata: OidcMetadata = {
  issuer: config.issuer,
  authorization_endpoint: "https://auth.example/authorize",
  token_endpoint: "https://auth.example/token",
  jwks_uri: "https://auth.example/jwks",
  code_challenge_methods_supported: ["S256"],
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("OIDC validation", () => {
  it("creates an authorization-code request with state, nonce, and S256 PKCE", () => {
    const url = createAuthorizationUrl(config, metadata, {
      state: "state-value",
      nonce: "nonce-value",
      codeVerifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
      returnTo: "/",
    });
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBe("state-value");
    expect(url.searchParams.get("nonce")).toBe("nonce-value");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("rejects an invalid nonce or authorized party", () => {
    expect(() => validateIdTokenClaims({ sub: "subject", aud: "orbit", nonce: "wrong" }, "expected", "orbit")).toThrow();
    expect(() => validateIdTokenClaims({ sub: "subject", aud: ["orbit", "other"], nonce: "expected", azp: "other" }, "expected", "orbit")).toThrow();
  });

  it("rejects invalid issuer, audience, signature, and expiry", async () => {
    const trusted = await generateKeyPair("RS256");
    const attacker = await generateKeyPair("RS256");
    const publicJwk = { ...await exportJWK(trusted.publicKey), alg: "RS256", kid: "primary", use: "sig" };
    const trustedKeys = createLocalJWKSet({ keys: [publicJwk] });
    const now = Math.floor(Date.now() / 1000);

    const sign = (
      privateKey: CryptoKey,
      issuer = config.issuer,
      audience = config.clientId,
      expiration = now + 300,
    ) => new SignJWT({ nonce: "expected-nonce" })
      .setProtectedHeader({ alg: "RS256", kid: "primary" })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject("immutable-subject")
      .setIssuedAt(now)
      .setExpirationTime(expiration)
      .sign(privateKey);

    await expect(verifyIdToken(
      config,
      metadata,
      await sign(trusted.privateKey),
      undefined,
      "expected-nonce",
      trustedKeys,
    )).resolves.toMatchObject({ sub: "immutable-subject" });

    const invalidTokens = await Promise.all([
      sign(trusted.privateKey, "https://attacker.example/"),
      sign(trusted.privateKey, config.issuer, "another-client"),
      sign(attacker.privateKey),
      sign(trusted.privateKey, config.issuer, config.clientId, now - 60),
    ]);
    for (const token of invalidTokens) {
      await expect(verifyIdToken(
        config,
        metadata,
        token,
        undefined,
        "expected-nonce",
        trustedKeys,
      )).rejects.toMatchObject({ code: "invalid_id_token" });
    }
  });

  it("asks for max_age only when the transaction does, and a step-up asks for zero", () => {
    const transaction = {
      state: "state-value",
      nonce: "nonce-value",
      codeVerifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
      returnTo: "/",
    };
    expect(createAuthorizationUrl(config, metadata, transaction).searchParams.has("max_age")).toBe(false);
    const stepUp = createAuthorizationUrl(config, metadata, {
      ...transaction,
      stepUpSessionId: "11111111-1111-4111-8111-111111111111",
      intent: "system_create",
      maxAge: 0,
    });
    expect(stepUp.searchParams.get("max_age")).toBe("0");
  });

  it("holds a step-up to a fresh auth_time, and an ordinary login to none", () => {
    const now = Math.floor(Date.now() / 1000);
    const claims = (authTime?: number) => ({
      sub: "subject",
      aud: "orbit",
      nonce: "expected",
      ...(authTime === undefined ? {} : { auth_time: authTime }),
    });

    // No step-up asked for: auth_time is nobody's business.
    expect(() => validateIdTokenClaims(claims(), "expected", "orbit")).not.toThrow();
    expect(() => validateIdTokenClaims(claims(now - 86_400), "expected", "orbit")).not.toThrow();

    const stepUp = { maxAuthAgeSeconds: STEP_UP_MAX_AUTH_AGE_SECONDS };
    expect(() => validateIdTokenClaims(claims(now), "expected", "orbit", stepUp)).not.toThrow();
    // 90 seconds old: the plan's case, and past the 60 s window plus tolerance.
    expect(() => validateIdTokenClaims(claims(now - 90), "expected", "orbit", stepUp))
      .toThrow(StaleAuthenticationError);
    // A provider that answers max_age with no auth_time has re-authenticated
    // nobody, so it fails the same way rather than being trusted.
    expect(() => validateIdTokenClaims(claims(), "expected", "orbit", stepUp))
      .toThrow(StaleAuthenticationError);
    expect(() => validateIdTokenClaims({ ...claims(), auth_time: "now" }, "expected", "orbit", stepUp))
      .toThrow(StaleAuthenticationError);
    // Far in the future is a wrong clock or a forged claim, not evidence.
    expect(() => validateIdTokenClaims(claims(now + 600), "expected", "orbit", stepUp))
      .toThrow(StaleAuthenticationError);
  });

  it("answers a stale step-up with step_up_failed rather than invalid_id_token", async () => {
    const trusted = await generateKeyPair("RS256");
    const publicJwk = { ...await exportJWK(trusted.publicKey), alg: "RS256", kid: "primary", use: "sig" };
    const trustedKeys = createLocalJWKSet({ keys: [publicJwk] });
    const now = Math.floor(Date.now() / 1000);

    const sign = (authTime: number | undefined) => {
      const token = new SignJWT({
        nonce: "expected-nonce",
        ...(authTime === undefined ? {} : { auth_time: authTime }),
      })
        .setProtectedHeader({ alg: "RS256", kid: "primary" })
        .setIssuer(config.issuer)
        .setAudience(config.clientId)
        .setSubject("immutable-subject")
        .setIssuedAt(now)
        .setExpirationTime(now + 300);
      return token.sign(trusted.privateKey);
    };

    const stepUp = { maxAuthAgeSeconds: STEP_UP_MAX_AUTH_AGE_SECONDS };
    await expect(verifyIdToken(config, metadata, await sign(now), undefined, "expected-nonce", trustedKeys, stepUp))
      .resolves.toMatchObject({ sub: "immutable-subject" });
    for (const authTime of [now - 90, undefined]) {
      await expect(verifyIdToken(config, metadata, await sign(authTime), undefined, "expected-nonce", trustedKeys, stepUp))
        .rejects.toMatchObject({ code: "step_up_failed", status: 401 });
    }
    // The same token is fine for an ordinary sign-in: the rule is the
    // transaction's, not the provider's.
    await expect(verifyIdToken(config, metadata, await sign(now - 90), undefined, "expected-nonce", trustedKeys))
      .resolves.toMatchObject({ sub: "immutable-subject" });
  });

  it("maps mutable profile claims without changing issuer/subject identity", () => {
    expect(profileFromClaims(config, {
      sub: "immutable-subject",
      email: "USER@example.com",
      email_verified: true,
      name: "Updated Name",
      picture: "https://images.example/avatar.png",
    })).toEqual({
      issuer: config.issuer,
      subject: "immutable-subject",
      email: "user@example.com",
      emailVerified: true,
      displayName: "Updated Name",
      avatarUrl: "https://images.example/avatar.png",
    });
  });

  it("reads the address as verified only when the claim is the boolean true", () => {
    const verifiedFor = (claim: Record<string, unknown>) =>
      profileFromClaims(config, { sub: "immutable-subject", email: "user@example.com", name: "Name", ...claim }).emailVerified;

    expect(verifiedFor({})).toBe(false);
    for (const value of ["true", 1, false]) expect(verifiedFor({ email_verified: value })).toBe(false);
    expect(verifiedFor({ email_verified: true })).toBe(true);
  });
});

function uniqueIssuer(): string {
  return `https://issuer-${randomUUID()}.example.invalid/`;
}

function discoveryDocument(issuer: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    issuer,
    authorization_endpoint: `${issuer}authorize`,
    token_endpoint: `${issuer}token`,
    jwks_uri: `${issuer}jwks`,
    code_challenge_methods_supported: ["S256"],
    ...overrides,
  };
}

async function expectDiscoveryFailure(document: unknown, issuer = uniqueIssuer()): Promise<void> {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(document), {
    headers: { "content-type": "application/json" },
  })));
  await expect(discoverProvider({ ...config, issuer })).rejects.toMatchObject({
    code: "discovery_failed",
    status: 502,
  });
}

describe("OIDC discovery and provider failure contracts", () => {
  it("rejects issuer mismatch, insecure endpoints, and missing or unsupported S256", async () => {
    const issuer = uniqueIssuer();
    await expectDiscoveryFailure(discoveryDocument("https://different.example.invalid/"));
    await expectDiscoveryFailure(discoveryDocument(issuer, { authorization_endpoint: "http://insecure.example.invalid/authorize" }), issuer);
    await expectDiscoveryFailure(discoveryDocument(issuer, { code_challenge_methods_supported: undefined }), issuer);
    await expectDiscoveryFailure(discoveryDocument(issuer, { code_challenge_methods_supported: ["plain"] }), issuer);
  });

  // SR2-R5: an otherwise-valid document larger than the response-size cap
  // must be refused rather than fully parsed and trusted — matching the
  // install-time discovery path's own OIDC_DISCOVERY_MAX_BYTES ceiling.
  it("rejects an otherwise-valid discovery document larger than the response-size cap", async () => {
    const issuer = uniqueIssuer();
    await expectDiscoveryFailure(discoveryDocument(issuer, { padding: "x".repeat(2_000_000) }), issuer);
  });

  it.each([
    ["HTTP failure", () => new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })],
    ["network failure", () => Promise.reject(new Error("discovery-network-sentinel"))],
    ["timeout", () => Promise.reject(new DOMException("The operation was aborted", "TimeoutError"))],
    ["invalid JSON", () => new Response("{", { status: 200 })],
  ])("maps discovery %s to a bounded error", async (_label, responseFactory) => {
    const issuer = uniqueIssuer();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(responseFactory));
    await expect(discoverProvider({ ...config, issuer })).rejects.toMatchObject({
      code: "discovery_failed",
      status: 502,
      message: "The OpenID provider configuration could not be validated",
    });
  });

  it.each([
    ["HTTP failure", () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }), "invalid_grant"],
    ["timeout", () => Promise.reject(new DOMException("The operation was aborted", "TimeoutError")), "unreachable"],
    ["invalid body", () => new Response(JSON.stringify({ access_token: "opaque-token-sentinel" }), { status: 200 }), "invalid_response"],
  ])("maps token endpoint %s to a bounded error with reason %s", async (_label, responseFactory, reason) => {
    const issuer = uniqueIssuer();
    const providerMetadata = {
      ...metadata,
      issuer,
      token_endpoint: `${issuer}token`,
    };
    vi.stubGlobal("fetch", vi.fn().mockImplementation(responseFactory));
    await expect(completeAuthorization({ ...config, issuer }, providerMetadata, "authorization-code-sentinel", {
      state: "state",
      nonce: "nonce",
      codeVerifier: "verifier",
      returnTo: "/",
    })).rejects.toMatchObject({
      code: "token_exchange_failed",
      status: 502,
      message: "The authorization code could not be exchanged",
      tokenExchangeReason: reason,
    });
  });

  async function signedProviderFixture() {
    const issuer = uniqueIssuer();
    const providerMetadata: OidcMetadata = {
      ...metadata,
      issuer,
      jwks_uri: `${issuer}jwks`,
      token_endpoint: `${issuer}token`,
      userinfo_endpoint: `${issuer}userinfo`,
    };
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const publicJwk = { ...await exportJWK(publicKey), alg: "RS256", kid: "primary", use: "sig" };
    const idToken = await new SignJWT({
      nonce: "nonce",
      email: "user@example.invalid",
      email_verified: true,
    })
      .setProtectedHeader({ alg: "RS256", kid: "primary" })
      .setIssuer(issuer)
      .setAudience(config.clientId)
      .setSubject("immutable-subject")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    return { providerMetadata, idToken, jwks: { keys: [publicJwk] } };
  }

  // SR2-R5: the token endpoint's response also has no size cap today — an
  // otherwise-valid, fully-parseable token payload padded past the cap must
  // be refused rather than accepted whole.
  it("rejects an otherwise-valid token response larger than the response-size cap", async () => {
    const { providerMetadata, idToken, jwks } = await signedProviderFixture();
    const fetchMock = vi.fn().mockImplementation((input: string | URL) => {
      const url = String(input);
      if (url === providerMetadata.token_endpoint) {
        return Promise.resolve(new Response(JSON.stringify({
          id_token: idToken,
          padding: "x".repeat(2_000_000),
        }), { headers: { "content-type": "application/json" } }));
      }
      if (url === providerMetadata.jwks_uri) {
        return Promise.resolve(new Response(JSON.stringify(jwks), { headers: { "content-type": "application/json" } }));
      }
      return Promise.reject(new Error("unexpected endpoint"));
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(completeAuthorization({ ...config, issuer: providerMetadata.issuer }, providerMetadata, "authorization-code-sentinel", {
      state: "state",
      nonce: "nonce",
      codeVerifier: "verifier",
      returnTo: "/",
    })).rejects.toMatchObject({
      code: "token_exchange_failed",
      status: 502,
      tokenExchangeReason: "invalid_response",
    });
  });

  it.each([
    ["HTTP failure", () => new Response(JSON.stringify({ error: "invalid_token" }), { status: 401 })],
    ["invalid body", () => new Response("{", { status: 200 })],
    ["subject mismatch", () => new Response(JSON.stringify({ sub: "different-subject" }), { status: 200 })],
    // SR2-R5: an otherwise-valid UserInfo response larger than the cap.
    ["oversized body", () => new Response(JSON.stringify({ sub: "immutable-subject", padding: "x".repeat(2_000_000) }), { status: 200 })],
  ])("maps UserInfo %s to a bounded error without provider values", async (_label, userInfoResponse) => {
    const { providerMetadata, idToken, jwks } = await signedProviderFixture();
    const fetchMock = vi.fn().mockImplementation((input: string | URL) => {
      const url = String(input);
      if (url === providerMetadata.token_endpoint) {
        return Promise.resolve(new Response(JSON.stringify({
          access_token: "opaque-token-sentinel",
          token_type: "Bearer",
          id_token: idToken,
        }), { headers: { "content-type": "application/json" } }));
      }
      if (url === providerMetadata.jwks_uri) {
        return Promise.resolve(new Response(JSON.stringify(jwks), { headers: { "content-type": "application/json" } }));
      }
      if (url === providerMetadata.userinfo_endpoint) return Promise.resolve(userInfoResponse());
      return Promise.reject(new Error("unexpected endpoint"));
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(completeAuthorization({ ...config, issuer: providerMetadata.issuer }, providerMetadata, "authorization-code-sentinel", {
      state: "state",
      nonce: "nonce",
      codeVerifier: "verifier",
      returnTo: "/",
    })).rejects.toMatchObject({
      code: "provider_error",
      status: 502,
      message: "The OpenID profile could not be validated",
    });
  });
});

const standardTokenExchangeReasons: TokenExchangeReason[] = [
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "server_error",
  "temporarily_unavailable",
];

async function expectTokenExchangeReason(
  responseFactory: () => Response | Promise<Response>,
  reason: TokenExchangeReason,
): Promise<void> {
  const issuer = uniqueIssuer();
  const providerMetadata = { ...metadata, issuer, token_endpoint: `${issuer}token` };
  vi.stubGlobal("fetch", vi.fn().mockImplementation(responseFactory));
  await expect(completeAuthorization({ ...config, issuer }, providerMetadata, "authorization-code-sentinel", {
    state: "state",
    nonce: "nonce",
    codeVerifier: "verifier",
    returnTo: "/",
  })).rejects.toMatchObject({
    code: "token_exchange_failed",
    status: 502,
    message: "The authorization code could not be exchanged",
    tokenExchangeReason: reason,
  });
}

describe("token exchange internal reason classification", () => {
  it.each(standardTokenExchangeReasons)("maps a non-2xx allowlisted %s error to its typed reason", async (reason) => {
    await expectTokenExchangeReason(
      () => new Response(JSON.stringify({ error: reason, error_description: "hostile-description-sentinel" }), { status: 400 }),
      reason,
    );
  });

  it.each([
    ["an unknown string", { error: "totally_unexpected_error_value" }],
    ["an object", { error: { message: "nested-error-sentinel" } }],
    ["an array", { error: ["invalid_grant"] }],
    ["null", { error: null }],
    ["a number", { error: 400 }],
    ["absent", {}],
    ["hostile keys alongside it", {
      error: "invalid_grant\r\nSet-Cookie: session=stolen-sentinel",
      error_description: "hostile-description-sentinel",
      error_uri: "https://attacker.example.invalid/hostile-sentinel",
      client_secret: "leaked-secret-sentinel",
    }],
    ["padded whitespace", { error: " invalid_grant " }],
  ])("maps a non-2xx response with %s error to provider_rejected", async (_label, body) => {
    await expectTokenExchangeReason(() => new Response(JSON.stringify(body), { status: 400 }), "provider_rejected");
  });

  it("never places hostile provider content into the thrown error's message or cause", async () => {
    const hostileBody = {
      error: "invalid_grant\r\nSet-Cookie: session=stolen-sentinel",
      error_description: "hostile-description-sentinel",
      error_uri: "https://attacker.example.invalid/hostile-sentinel",
      access_token: "leaked-access-token-sentinel",
    };
    const issuer = uniqueIssuer();
    const providerMetadata = { ...metadata, issuer, token_endpoint: `${issuer}token` };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(hostileBody), { status: 400 })));

    let thrown: unknown;
    try {
      await completeAuthorization({ ...config, issuer }, providerMetadata, "authorization-code-sentinel", {
        state: "state",
        nonce: "nonce",
        codeVerifier: "verifier",
        returnTo: "/",
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({ code: "token_exchange_failed", tokenExchangeReason: "provider_rejected" });
    const serialized = JSON.stringify(thrown, Object.getOwnPropertyNames(thrown as object));
    expect(serialized).not.toContain("stolen-sentinel");
    expect(serialized).not.toContain("hostile-description-sentinel");
    expect(serialized).not.toContain("hostile-sentinel");
    expect(serialized).not.toContain("leaked-access-token-sentinel");
  });

  it.each([
    ["network rejection", () => Promise.reject(new Error("token-network-sentinel"))],
    ["timeout", () => Promise.reject(new DOMException("The operation was aborted", "TimeoutError"))],
  ])("maps a %s to unreachable", async (_label, responseFactory) => {
    await expectTokenExchangeReason(responseFactory, "unreachable");
  });

  it("maps an invalid JSON body to invalid_response", async () => {
    await expectTokenExchangeReason(() => new Response("{", { status: 400 }), "invalid_response");
  });

  it("maps an invalid successful token payload to invalid_response", async () => {
    await expectTokenExchangeReason(
      () => new Response(JSON.stringify({ access_token: "opaque-token-sentinel" }), { status: 200 }),
      "invalid_response",
    );
  });
});

/*
 * #1316 decision 26a: the provider sign-out carries `id_token_hint`
 * (OpenID Connect RP-Initiated Logout 1.0 section 2), and the token is
 * handed on from the code exchange untouched.
 */
describe("provider sign-out carries the ID token (#1316)", () => {
  const withEndSession: OidcMetadata = { ...metadata, end_session_endpoint: "https://auth.example/application/o/orbit/end-session/" };
  const returnTo = new URL("https://orbit.example/logout");
  const hint = "header.payload.signature-sentinel";

  it("sends the exact ID token, the client id and the way back to the end-session endpoint", () => {
    const url = createProviderLogoutUrl(config, withEndSession, returnTo, hint);
    expect(url).not.toBeNull();
    expect(url!.origin + url!.pathname).toBe("https://auth.example/application/o/orbit/end-session/");
    expect(url!.searchParams.get("id_token_hint")).toBe(hint);
    expect(url!.searchParams.get("post_logout_redirect_uri")).toBe(returnTo.href);
    expect(url!.searchParams.get("client_id")).toBe(config.clientId);
  });

  it("has nowhere to send the browser without an end-session endpoint", () => {
    expect(createProviderLogoutUrl(config, metadata, returnTo, hint)).toBeNull();
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an empty string", ""],
  ])("has nothing to hand over without an ID token (%s): no hint, no hand-off", (_label, missing) => {
    expect(createProviderLogoutUrl(config, withEndSession, returnTo, missing as never)).toBeNull();
  });

  it("resolves the identity and the byte-identical ID token the provider answered", async () => {
    const issuer = uniqueIssuer();
    const providerMetadata: OidcMetadata = {
      ...metadata,
      issuer,
      jwks_uri: `${issuer}jwks`,
      token_endpoint: `${issuer}token`,
    };
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const publicJwk = { ...await exportJWK(publicKey), alg: "RS256", kid: "primary", use: "sig" };
    const idToken = await new SignJWT({ nonce: "nonce", email: "user@example.invalid", email_verified: true })
      .setProtectedHeader({ alg: "RS256", kid: "primary" })
      .setIssuer(issuer)
      .setAudience(config.clientId)
      .setSubject("immutable-subject")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    vi.stubGlobal("fetch", vi.fn().mockImplementation((input: string | URL) => {
      const url = String(input);
      if (url === providerMetadata.token_endpoint) {
        return Promise.resolve(new Response(JSON.stringify({ id_token: idToken }), { headers: { "content-type": "application/json" } }));
      }
      if (url === providerMetadata.jwks_uri) {
        return Promise.resolve(new Response(JSON.stringify({ keys: [publicJwk] }), { headers: { "content-type": "application/json" } }));
      }
      return Promise.reject(new Error("unexpected endpoint"));
    }));

    const completed = await completeAuthorization({ ...config, issuer }, providerMetadata, "authorization-code-sentinel", {
      state: "state",
      nonce: "nonce",
      codeVerifier: "verifier",
      returnTo: "/",
    }) as unknown as { identity: { issuer: string; subject: string; email: string }; idToken: string };

    expect(completed.idToken).toBe(idToken);
    expect(completed.identity).toMatchObject({ issuer, subject: "immutable-subject", email: "user@example.invalid" });
  });
});
