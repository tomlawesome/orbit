/*
 * Sign-in methods, end to end (ADR-0023 §6).
 *
 * A reader sees how they sign in, adds a provider identity to the account they
 * are already signed in to, and removes either method — as long as one usable
 * one is left. The three properties this suite exists to hold:
 *
 *  - **A link binds to the session's user.** The account is the one sealed
 *    into the transaction by `link/oidc/start`, so the whole journey is driven
 *    here rather than a hand-sealed transaction: the route that seals and the
 *    callback that opens have to agree, and only the real pair proves that.
 *  - **A provider account belongs to one Orbit account.** `link_exists`, from
 *    the unique index, and nothing is moved.
 *  - **One usable method survives.** `link_last_method` — and an identity is
 *    not usable while `ORBIT_AUTH_OIDC` is false, which is the case a test can
 *    only reach by turning the key off, so it does.
 *
 * The provider itself is mocked at `discoverProvider`/`completeAuthorization`,
 * exactly as `auth-session-contracts.test.ts` mocks discovery: what is under
 * test is Orbit's half of the exchange, and `src/lib/auth/oidc.test.ts` owns
 * the token and claim rules.
 */

import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { auditLog, externalIdentities, localCredentials, sessions, users } from "@/db/schema";
import { sessionCookieName, transactionCookieName } from "@/lib/auth/cookies";
import { openLoginTransaction, sealLoginTransaction } from "@/lib/auth/crypto";
import * as oidc from "@/lib/auth/oidc";
import type { OidcMetadata, VerifiedIdentity } from "@/lib/auth/oidc";
import { provisionIdentity } from "@/lib/auth/provision";
import { sealStepUpProof, stepUpProofCookieName } from "@/lib/auth/recent-auth";
import { getAuthConfig, resetAuthConfigForTests } from "@/lib/env";
import { listMethods, verifyCredential } from "@/server/local-credentials";
import { actorFor, localUser as createTestLocalUser, oidcUser as createTestOidcUser, ORIGIN, type Actor, type TestUserNaming } from "./support/auth";
import { cleanupIntegrationEnvironment } from "./support/fixtures";
import { callRoute, loadRoute } from "./support/request-event";
import { readSetCookie } from "./support/set-cookie";

/* Linking needs the provider switched on (ADR-0023 §1), and the run's
   environment leaves it off. This file turns it on for itself, one test turns
   it back off to prove what "usable" means, and the key is restored at the
   end. */
const previousOidcKey = process.env.ORBIT_AUTH_OIDC;
process.env.ORBIT_AUTH_OIDC = "true";
resetAuthConfigForTests();

const { GET: readMethods } = await loadRoute("auth/methods");
const { DELETE: removeLocal } = await loadRoute("auth/methods/local");
const { DELETE: removeIdentity } = await loadRoute("auth/methods/oidc/[identityId]");
const { POST: startLink } = await loadRoute("auth/link/oidc/start");
const { POST: startStepUp } = await loadRoute("auth/step-up/start");
const { GET: callback } = await loadRoute("auth/callback");

/* As the configuration writes it, trailing slash included: sign-in stores that form. */
const ISSUER = "https://oidc.invalid.example/";
const PASSWORD = "a-correct-local-password";
const WRONG_PASSWORD = "a-wrong-local-password";

const METADATA: OidcMetadata = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}authorize`,
  token_endpoint: `${ISSUER}token`,
  jwks_uri: `${ISSUER}jwks`,
  code_challenge_methods_supported: ["S256"],
};

const created: string[] = [];
const naming: TestUserNaming = { domain: "methods.invalid", displayPrefix: "Methods", subjectPrefix: "methods-", issuer: ISSUER, password: PASSWORD, created };

/** A user with a password and, optionally, a provider identity already linked. */
const localUser = (label: string, options: { identity?: boolean } = {}) => createTestLocalUser(naming, label, options);

/** A user with a provider identity and no password. */
const oidcUser = (label: string) => createTestOidcUser(naming, label);

beforeEach(() => {
  vi.spyOn(oidc, "discoverProvider").mockResolvedValue(METADATA);
});

afterEach(async () => {
  vi.restoreAllMocks();
  const db = getDb();
  await db.delete(auditLog);
  if (created.length > 0) await db.delete(users).where(inArray(users.id, created));
  created.length = 0;
  if (process.env.ORBIT_AUTH_OIDC !== "true") {
    process.env.ORBIT_AUTH_OIDC = "true";
    resetAuthConfigForTests();
  }
});

afterAll(async () => {
  if (previousOidcKey === undefined) delete process.env.ORBIT_AUTH_OIDC;
  else process.env.ORBIT_AUTH_OIDC = previousOidcKey;
  await cleanupIntegrationEnvironment();
});

function identityOf(label: string): VerifiedIdentity {
  return {
    issuer: ISSUER,
    subject: `methods-${label}`,
    email: `${label}@methods.invalid`,
    emailVerified: true,
    displayName: `Methods ${label}`,
    avatarUrl: null,
  };
}

function writeHeaders(actor: Actor, extraCookies: string[] = []): Record<string, string> {
  return {
    "content-type": "application/json",
    origin: ORIGIN,
    "sec-fetch-site": "same-origin",
    "x-csrf-token": actor.csrfToken,
    cookie: [actor.cookie, ...extraCookies].join("; "),
  };
}

async function errorCode(response: Response): Promise<string> {
  const body = (await response.clone().json()) as { error?: { code?: string } };
  return body.error?.code ?? "";
}

/** The challenge a route carries: a password in the body, or a proof cookie. */
interface Challenge {
  currentPassword?: string;
  proof?: string;
}

function challengeCookies(challenge: Challenge): string[] {
  if (challenge.proof === undefined) return [];
  return [`${stepUpProofCookieName(getAuthConfig())}=${challenge.proof}`];
}

function challengeBody(challenge: Challenge, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ...extra,
    ...(challenge.currentPassword === undefined ? {} : { currentPassword: challenge.currentPassword }),
  });
}

async function linkStart(actor: Actor, challenge: Challenge = {}): Promise<Response> {
  return callRoute(startLink, {
    url: `${ORIGIN}/api/auth/link/oidc/start`,
    method: "POST",
    headers: writeHeaders(actor, challengeCookies(challenge)),
    body: challengeBody(challenge, { returnTo: "/settings" }),
  });
}

async function deleteLocal(actor: Actor, challenge: Challenge = {}): Promise<Response> {
  return callRoute(removeLocal, {
    url: `${ORIGIN}/api/auth/methods/local`,
    method: "DELETE",
    headers: writeHeaders(actor, challengeCookies(challenge)),
    body: challengeBody(challenge),
  });
}

async function deleteIdentity(actor: Actor, identityId: string, challenge: Challenge = {}): Promise<Response> {
  return callRoute(removeIdentity, {
    url: `${ORIGIN}/api/auth/methods/oidc/${identityId}`,
    method: "DELETE",
    params: { identityId },
    headers: writeHeaders(actor, challengeCookies(challenge)),
    body: challengeBody(challenge),
  });
}

/**
 * Walks the browser's half of a link: start the flow, take the transaction
 * cookie and the state the route actually sealed, and hand them back to the
 * callback with the identity the provider would have verified.
 */
async function completeLink(actor: Actor, identity: VerifiedIdentity, challenge: Challenge): Promise<Response> {
  const config = getAuthConfig();
  const started = await linkStart(actor, challenge);
  expect(started.status).toBe(302);
  const authorizationUrl = new URL(started.headers.get("location") ?? "");
  const transactionCookie = readSetCookie(started, transactionCookieName(config))?.value ?? "";

  vi.spyOn(oidc, "completeAuthorization").mockResolvedValue({ identity, idToken: "header.payload.signature-sentinel" });
  return callRoute(callback, {
    url: `${ORIGIN}/api/auth/callback?code=provider-code&state=${authorizationUrl.searchParams.get("state")}`,
    headers: { cookie: `${transactionCookieName(config)}=${transactionCookie}` },
  });
}

/** The browser's half of a link, with something happening between the start and the return. */
async function linkStartedAndReturnedAfter(actor: Actor, identity: VerifiedIdentity, between: () => Promise<void>): Promise<Response> {
  const config = getAuthConfig();
  const started = await linkStart(actor, { currentPassword: PASSWORD });
  expect(started.status).toBe(302);
  const authorizationUrl = new URL(started.headers.get("location") ?? "");
  const transactionCookie = readSetCookie(started, transactionCookieName(config))?.value ?? "";
  await between();
  vi.spyOn(oidc, "completeAuthorization").mockResolvedValue({ identity, idToken: "header.payload.signature-sentinel" });
  return callRoute(callback, {
    url: `${ORIGIN}/api/auth/callback?code=provider-code&state=${authorizationUrl.searchParams.get("state")}`,
    headers: { cookie: `${transactionCookieName(config)}=${transactionCookie}` },
  });
}

async function identityRows(userId: string) {
  return getDb().select({ id: externalIdentities.id, subject: externalIdentities.subject })
    .from(externalIdentities)
    .where(eq(externalIdentities.userId, userId));
}

async function auditActions(userId: string): Promise<string[]> {
  const rows = await getDb().select({ action: auditLog.action })
    .from(auditLog)
    .where(eq(auditLog.entityId, userId));
  return rows.map((row) => row.action);
}

describe("the sign-in methods list (ADR-0023 §6)", () => {
  it("lists the caller's own password and identities, and nobody else's", async () => {
    const actorId = await localUser("list-owner", { identity: true });
    const strangerId = await oidcUser("list-stranger");
    const actor = await actorFor(actorId);
    const [stranger] = await identityRows(strangerId);

    const response = await callRoute(readMethods, {
      url: `${ORIGIN}/api/auth/methods`,
      headers: { cookie: actor.cookie },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");

    const body = await response.json();
    expect(body.local).toEqual({ set: true, changedAt: expect.any(String) });
    expect(body.oidc).toHaveLength(1);
    expect(body.oidc[0]).toEqual({
      id: expect.any(String),
      issuer: ISSUER,
      linkedAt: expect.any(String),
      lastLoginAt: expect.any(String),
      current: true,
    });
    // The provider's opaque identifier for the person is not in the answer.
    expect(Object.keys(body.oidc[0]).sort()).toEqual(["current", "id", "issuer", "lastLoginAt", "linkedAt"]);
    expect(body.oidc.map((row: { id: string }) => row.id)).not.toContain(stranger.id);
  });

  it("says nothing at all to a caller with no session", async () => {
    const response = await callRoute(readMethods, { url: `${ORIGIN}/api/auth/methods` });
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});

describe("linking a provider identity (ADR-0023 §6)", () => {
  it("links the session's own user, signs nobody in, and leaves both methods working", async () => {
    const actorId = await localUser("link-local");
    const actor = await actorFor(actorId);
    const config = getAuthConfig();
    const identity = identityOf("link-local-provider");

    // Unchallenged, the flow does not even start: no transaction is sealed.
    const unchallenged = await linkStart(actor);
    expect(unchallenged.status).toBe(403);
    expect(await errorCode(unchallenged)).toBe("recent_authentication_required");
    expect(readSetCookie(unchallenged, transactionCookieName(config))).toBeUndefined();
    expect(await errorCode(await linkStart(actor, { currentPassword: WRONG_PASSWORD })))
      .toBe("recent_authentication_required");

    const started = await linkStart(actor, { currentPassword: PASSWORD });
    expect(started.status).toBe(302);
    const sealed = readSetCookie(started, transactionCookieName(config))?.value ?? "";
    // The account is decided here, sealed, before the browser ever leaves.
    expect(await openLoginTransaction(sealed, config)).toMatchObject({ linkUserId: actorId });

    const authorizationUrl = new URL(started.headers.get("location") ?? "");
    expect(authorizationUrl.origin).toBe(new URL(METADATA.authorization_endpoint).origin);
    // A link is not a re-authentication, so it asks for no `max_age`.
    expect(authorizationUrl.searchParams.get("max_age")).toBeNull();

    vi.spyOn(oidc, "completeAuthorization").mockResolvedValue({ identity, idToken: "header.payload.signature-sentinel" });
    const returned = await callRoute(callback, {
      url: `${ORIGIN}/api/auth/callback?code=provider-code&state=${authorizationUrl.searchParams.get("state")}`,
      headers: { cookie: `${transactionCookieName(config)}=${sealed}` },
    });
    expect(returned.status).toBe(303);
    expect(returned.headers.get("location")).toBe(`${ORIGIN}/settings`);
    // Nothing signed in and nothing replaced: the person already had a session.
    expect(readSetCookie(returned, sessionCookieName(config))).toBeUndefined();
    expect(readSetCookie(returned, transactionCookieName(config))).toMatchObject({ value: "", maxAge: 0 });

    const methods = await listMethods(actorId);
    expect(methods.local.set).toBe(true);
    expect(methods.oidc).toHaveLength(1);
    expect(await auditActions(actorId)).toEqual(["identity_linked"]);

    // Both methods now sign the same person in — the point of the whole slice.
    await expect(verifyCredential(actor.email, PASSWORD)).resolves.toEqual({
      outcome: "verified",
      userId: actorId,
      credentialVersion: expect.any(Date),
    });
    await expect(provisionIdentity(identity)).resolves.toMatchObject({ id: actorId });
  });

  it("answers 200 { location } instead of a redirect when the caller asks for JSON (#1151 SF1-F1)", async () => {
    // handToProvider (web/src/lib/data/workspace.js) fetches with
    // `redirect: "manual"` so it can drive the hand-off itself, which turns
    // any redirect response into an opaque one it cannot read a location
    // from — it sends `accept: application/json` and the route has to
    // answer in that shape instead of the 302 a plain form post still gets.
    const actorId = await localUser("link-json");
    const actor = await actorFor(actorId);
    const config = getAuthConfig();

    const started = await callRoute(startLink, {
      url: `${ORIGIN}/api/auth/link/oidc/start`,
      method: "POST",
      headers: { ...writeHeaders(actor), accept: "application/json" },
      body: challengeBody({ currentPassword: PASSWORD }, { returnTo: "/settings" }),
    });

    expect(started.status).toBe(200);
    expect(started.headers.get("cache-control")).toBe("no-store");
    // The transaction is sealed exactly as it is for the 302 case — only the
    // body's shape changes with Accept, nothing about what was started.
    const sealed = readSetCookie(started, transactionCookieName(config))?.value ?? "";
    expect(sealed).not.toBe("");
    expect(await openLoginTransaction(sealed, config)).toMatchObject({ linkUserId: actorId });

    const body = await started.json();
    const authorizationUrl = new URL(body.location);
    expect(authorizationUrl.origin).toBe(new URL(METADATA.authorization_endpoint).origin);
  });

  it("seals the id of the session that began the link beside the account", async () => {
    const actorId = await localUser("link-session");
    const actor = await actorFor(actorId);
    const config = getAuthConfig();

    const started = await linkStart(actor, { currentPassword: PASSWORD });

    expect(started.status).toBe(302);
    const sealed = readSetCookie(started, transactionCookieName(config))?.value ?? "";
    expect(await openLoginTransaction(sealed, config)).toMatchObject({ linkUserId: actorId, linkSessionId: actor.sessionId });
  });

  it("refuses the return when the session that began the link has ended, and links nothing", async () => {
    const actorId = await localUser("link-ended");
    const actor = await actorFor(actorId);

    const started = await linkStartedAndReturnedAfter(actor, identityOf("link-ended"), async () => {
      await getDb().delete(sessions).where(eq(sessions.id, actor.sessionId));
    });

    expect(started.status).toBe(303);
    expect(started.headers.get("location")).toBe(`${ORIGIN}/auth/error?code=invalid_state`);
    expect(await identityRows(actorId)).toHaveLength(0);
    expect(await auditActions(actorId)).toEqual([]);
  });

  it("refuses a link sealed before the update, with no session id, and links nothing", async () => {
    const actorId = await localUser("link-old");
    const config = getAuthConfig();
    const identity = identityOf("link-old");
    const sealed = await sealLoginTransaction({
      state: "old-state", nonce: "old-nonce", codeVerifier: "old-verifier", returnTo: "/settings", linkUserId: actorId,
    }, config);
    vi.spyOn(oidc, "completeAuthorization").mockResolvedValue({ identity, idToken: "header.payload.signature-sentinel" });

    const returned = await callRoute(callback, {
      url: `${ORIGIN}/api/auth/callback?code=provider-code&state=old-state`,
      headers: { cookie: `${transactionCookieName(config)}=${sealed}` },
    });

    expect(returned.status).toBe(303);
    expect(returned.headers.get("location")).toBe(`${ORIGIN}/auth/error?code=invalid_state`);
    expect(await identityRows(actorId)).toHaveLength(0);
    expect(await auditActions(actorId)).toEqual([]);
  });

  it("refuses a provider account that already belongs to somebody else, and moves nothing", async () => {
    const actorId = await localUser("link-contested");
    const holderId = await oidcUser("link-holder");
    const actor = await actorFor(actorId);

    const returned = await completeLink(actor, identityOf("link-holder"), { currentPassword: PASSWORD });
    expect(returned.status).toBe(303);
    expect(returned.headers.get("location")).toBe(`${ORIGIN}/auth/error?code=link_exists`);

    expect(await identityRows(actorId)).toHaveLength(0);
    expect(await identityRows(holderId)).toHaveLength(1);
    expect(await auditActions(actorId)).toEqual([]);
  });

  it("starts no link without a session, a CSRF token, or a same-origin post", async () => {
    const actorId = await localUser("link-refused");
    const actor = await actorFor(actorId);
    const config = getAuthConfig();

    const signedOut = await callRoute(startLink, {
      url: `${ORIGIN}/api/auth/link/oidc/start`,
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ currentPassword: PASSWORD }),
    });
    expect(signedOut.status).toBe(401);

    const noCsrf = await callRoute(startLink, {
      url: `${ORIGIN}/api/auth/link/oidc/start`,
      method: "POST",
      headers: { ...writeHeaders(actor), "x-csrf-token": "invalid-csrf" },
      body: JSON.stringify({ currentPassword: PASSWORD }),
    });
    expect(noCsrf.status).toBe(403);
    expect(await errorCode(noCsrf)).toBe("csrf_failed");

    const crossSite = await callRoute(startLink, {
      url: `${ORIGIN}/api/auth/link/oidc/start`,
      method: "POST",
      headers: { ...writeHeaders(actor), origin: "https://attacker.invalid" },
      body: JSON.stringify({ currentPassword: PASSWORD }),
    });
    expect(crossSite.status).toBe(403);

    expect(readSetCookie(crossSite, transactionCookieName(config))).toBeUndefined();
    expect(await identityRows(actorId)).toHaveLength(0);
  });
});

describe("starting a step-up re-challenge (ADR-0023 §5)", () => {
  it("answers 200 { location } instead of a redirect when the caller asks for JSON (#1151 SF1-F1)", async () => {
    // Same reason as the link-start test above: handToProvider drives the
    // hand-off itself with `redirect: "manual"`, which it can only do from a
    // JSON body naming where to go.
    const actorId = await localUser("stepup-json");
    const actor = await actorFor(actorId);
    const config = getAuthConfig();

    const started = await callRoute(startStepUp, {
      url: `${ORIGIN}/api/auth/step-up/start`,
      method: "POST",
      headers: { ...writeHeaders(actor), accept: "application/json" },
      body: JSON.stringify({ intent: "password_change", returnTo: "/settings" }),
    });

    expect(started.status).toBe(200);
    expect(started.headers.get("cache-control")).toBe("no-store");
    const sealed = readSetCookie(started, transactionCookieName(config))?.value ?? "";
    expect(sealed).not.toBe("");
    expect(await openLoginTransaction(sealed, config)).toMatchObject({
      stepUpSessionId: actor.sessionId,
      intent: "password_change",
    });

    const body = await started.json();
    const authorizationUrl = new URL(body.location);
    expect(authorizationUrl.origin).toBe(new URL(METADATA.authorization_endpoint).origin);
    // The re-challenge itself: a fresh authentication, not a remembered one.
    expect(authorizationUrl.searchParams.get("max_age")).toBe("0");
  });

  it("still answers a plain 302 for a form post with no Accept header", async () => {
    const actorId = await localUser("stepup-redirect");
    const actor = await actorFor(actorId);

    const started = await callRoute(startStepUp, {
      url: `${ORIGIN}/api/auth/step-up/start`,
      method: "POST",
      headers: writeHeaders(actor),
      body: JSON.stringify({ intent: "password_change", returnTo: "/settings" }),
    });

    expect(started.status).toBe(302);
    expect(typeof started.headers.get("location")).toBe("string");
  });
});

describe("removing a sign-in method (ADR-0023 §6)", () => {
  it("removes the password of someone who can still sign in with their provider", async () => {
    const actorId = await localUser("remove-password", { identity: true });
    const actor = await actorFor(actorId);

    const unchallenged = await deleteLocal(actor);
    expect(unchallenged.status).toBe(403);
    expect(await errorCode(unchallenged)).toBe("recent_authentication_required");

    const removed = await deleteLocal(actor, { currentPassword: PASSWORD });
    expect(removed.status).toBe(200);
    expect(removed.headers.get("cache-control")).toBe("no-store");
    expect(await removed.json()).toEqual({ removed: true });

    expect(await listMethods(actorId)).toMatchObject({ local: { set: false, changedAt: null } });
    expect(await auditActions(actorId)).toEqual(["password_removed"]);
    // The session survives: removing a method is not a password change.
    await expect(verifyCredential(actor.email, PASSWORD)).resolves.toEqual({ outcome: "rejected" });
  });

  it("removes an identity from someone who still has a password, and only their own", async () => {
    const actorId = await localUser("remove-identity", { identity: true });
    const strangerId = await oidcUser("remove-stranger");
    const actor = await actorFor(actorId);
    const [own] = await identityRows(actorId);
    const [stranger] = await identityRows(strangerId);

    /* Somebody else's identity id is not found rather than refused: the answer
       must not tell a caller which identities exist. */
    const wrongOwner = await deleteIdentity(actor, stranger.id, { currentPassword: PASSWORD });
    expect(wrongOwner.status).toBe(404);
    const missing = await deleteIdentity(actor, "00000000-0000-4000-8000-000000000000", {
      currentPassword: PASSWORD,
    });
    expect(missing.status).toBe(404);
    expect(await errorCode(missing)).toBe(await errorCode(wrongOwner));
    expect(await identityRows(strangerId)).toHaveLength(1);

    const removed = await deleteIdentity(actor, own.id, { currentPassword: PASSWORD });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ removed: true });
    expect(await identityRows(actorId)).toHaveLength(0);
    expect(await auditActions(actorId)).toEqual(["identity_unlinked"]);
  });

  it("keeps the last usable method, whichever one it is", async () => {
    const localOnlyId = await localUser("last-local");
    const localOnly = await actorFor(localOnlyId);
    const oidcOnlyId = await oidcUser("last-oidc");
    const oidcOnly = await actorFor(oidcOnlyId);
    const [onlyIdentity] = await identityRows(oidcOnlyId);
    const config = getAuthConfig();

    const lastPassword = await deleteLocal(localOnly, { currentPassword: PASSWORD });
    expect(lastPassword.status).toBe(409);
    expect(await errorCode(lastPassword)).toBe("link_last_method");
    expect(await listMethods(localOnlyId)).toMatchObject({ local: { set: true } });

    /* Someone with no password is challenged by a step-up, so the refusal has
       to survive a genuine proof rather than being an unchallenged request in
       disguise. */
    const lastIdentity = await deleteIdentity(oidcOnly, onlyIdentity.id, {
      proof: await sealStepUpProof(oidcOnly.sessionId, "unlink_method", config),
    });
    expect(lastIdentity.status).toBe(409);
    expect(await errorCode(lastIdentity)).toBe("link_last_method");
    expect(await identityRows(oidcOnlyId)).toHaveLength(1);
  });

  it("does not count an identity as usable while ORBIT_AUTH_OIDC is false", async () => {
    const actorId = await localUser("switched-off", { identity: true });
    const actor = await actorFor(actorId);

    process.env.ORBIT_AUTH_OIDC = "false";
    resetAuthConfigForTests();

    /* The identity is still linked and still listed — turning the provider off
       does not unlink anybody — but it is no longer a way in, so the password
       is now the only usable method and cannot be removed. */
    expect(await listMethods(actorId)).toMatchObject({ oidc: [{ issuer: ISSUER }] });
    const refused = await deleteLocal(actor, { currentPassword: PASSWORD });
    expect(refused.status).toBe(409);
    expect(await errorCode(refused)).toBe("link_last_method");
    expect(await getDb().select({ userId: localCredentials.userId })
      .from(localCredentials)
      .where(eq(localCredentials.userId, actorId))).toHaveLength(1);

    // The identity itself is still removable: the password remains usable.
    const [identity] = await identityRows(actorId);
    const removed = await deleteIdentity(actor, identity.id, { currentPassword: PASSWORD });
    expect(removed.status).toBe(200);
    expect(await identityRows(actorId)).toHaveLength(0);
  });

  it("refuses a proof earned for another action or another session", async () => {
    const actorId = await oidcUser("proof-bound");
    const secondId = await oidcUser("proof-other");
    const actor = await actorFor(actorId);
    const other = await actorFor(secondId);
    const config = getAuthConfig();
    // A second identity, so the removal would otherwise be allowed.
    await getDb().insert(externalIdentities).values({
      userId: actorId,
      issuer: ISSUER,
      subject: "methods-proof-bound-second",
    });
    const [target] = await getDb().select({ id: externalIdentities.id })
      .from(externalIdentities)
      .where(and(eq(externalIdentities.userId, actorId), eq(externalIdentities.subject, "methods-proof-bound")));

    for (const proof of [
      await sealStepUpProof(other.sessionId, "unlink_method", config),
      await sealStepUpProof(actor.sessionId, "password_change", config),
    ]) {
      const response = await deleteIdentity(actor, target.id, { proof });
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe("recent_authentication_required");
    }
    expect(await identityRows(actorId)).toHaveLength(2);

    const accepted = await deleteIdentity(actor, target.id, {
      proof: await sealStepUpProof(actor.sessionId, "unlink_method", config),
    });
    expect(accepted.status).toBe(200);
    expect(await identityRows(actorId)).toHaveLength(1);
    // Spent: the answer clears the cookie rather than leaving it to be reused.
    expect(readSetCookie(accepted, stepUpProofCookieName(config))).toMatchObject({ value: "", maxAge: 0 });
  });
});

describe("which identities count as a way in (ADR-0023 §6)", () => {
  const RETIRED_ISSUER = "https://retired.invalid.example";

  /** The issuer sign-in currently trusts; read while the provider is on. */
  function configuredIssuer(): string {
    const issuer = getAuthConfig().oidc?.issuer;
    if (issuer === undefined) throw new Error("provider sign-in is expected to be on");
    return issuer;
  }

  /** A member whose password (or lack of one) and identity issuers are exactly as named. */
  async function member(label: string, options: { password: boolean; issuers: string[] }): Promise<string> {
    const userId = await localUser(label);
    const db = getDb();
    if (!options.password) await db.delete(localCredentials).where(eq(localCredentials.userId, userId));
    for (const [index, issuer] of options.issuers.entries()) {
      await db.insert(externalIdentities).values({ userId, issuer, subject: `methods-${label}-${index}` });
    }
    return userId;
  }

  async function identityIdAt(userId: string, issuer: string): Promise<string> {
    const [row] = await getDb().select({ id: externalIdentities.id })
      .from(externalIdentities)
      .where(and(eq(externalIdentities.userId, userId), eq(externalIdentities.issuer, issuer)));
    return row.id;
  }

  async function unlinkProof(actor: Actor): Promise<Challenge> {
    return { proof: await sealStepUpProof(actor.sessionId, "unlink_method", getAuthConfig()) };
  }

  async function passwordRows(userId: string) {
    return getDb().select({ userId: localCredentials.userId })
      .from(localCredentials)
      .where(eq(localCredentials.userId, userId));
  }

  it("does not let an identity at a retired issuer stand in for the configured one", async () => {
    const current = configuredIssuer();
    const userId = await member("retired-pair", { password: false, issuers: [RETIRED_ISSUER, current] });
    const actor = await actorFor(userId);
    const retiredId = await identityIdAt(userId, RETIRED_ISSUER);
    const currentId = await identityIdAt(userId, current);

    const refused = await deleteIdentity(actor, currentId, await unlinkProof(actor));
    expect(refused.status).toBe(409);
    expect(await errorCode(refused)).toBe("link_last_method");
    expect((await identityRows(userId)).map((row) => row.id).sort()).toEqual([retiredId, currentId].sort());
    expect(await auditActions(userId)).not.toContain("identity_unlinked");

    const removed = await deleteIdentity(actor, retiredId, await unlinkProof(actor));
    expect(removed.status).toBe(200);
    expect((await identityRows(userId)).map((row) => row.id)).toEqual([currentId]);
  });

  it("keeps a password whose only identity is at a retired issuer", async () => {
    const userId = await member("retired-only", { password: true, issuers: [RETIRED_ISSUER] });
    const actor = await actorFor(userId);

    const refused = await deleteLocal(actor, { currentPassword: PASSWORD });
    expect(refused.status).toBe(409);
    expect(await errorCode(refused)).toBe("link_last_method");
    expect(await passwordRows(userId)).toHaveLength(1);
    expect(await auditActions(userId)).not.toContain("password_removed");
  });

  it("removes the password when an identity at the configured issuer remains", async () => {
    const userId = await member("current-remains", { password: true, issuers: [configuredIssuer()] });
    const actor = await actorFor(userId);

    const removed = await deleteLocal(actor, { currentPassword: PASSWORD });
    expect(removed.status).toBe(200);
    expect(await passwordRows(userId)).toHaveLength(0);
  });

  it("unlinks the configured identity while the password remains, whatever other identities exist", async () => {
    const current = configuredIssuer();
    const userId = await member("password-kept", { password: true, issuers: [RETIRED_ISSUER, current] });
    const actor = await actorFor(userId);

    const removed = await deleteIdentity(actor, await identityIdAt(userId, current), { currentPassword: PASSWORD });
    expect(removed.status).toBe(200);
    expect((await identityRows(userId)).map((row) => row.subject)).toEqual(["methods-password-kept-0"]);
    expect(await passwordRows(userId)).toHaveLength(1);
  });

  it("unlinks one of two identities at the configured issuer when there is no password", async () => {
    const current = configuredIssuer();
    const userId = await member("two-current", { password: false, issuers: [current, current] });
    const actor = await actorFor(userId);
    const [first] = await identityRows(userId);

    const removed = await deleteIdentity(actor, first.id, await unlinkProof(actor));
    expect(removed.status).toBe(200);
    expect(await identityRows(userId)).toHaveLength(1);
  });

  it("refuses to leave only identities, or remove a password beside identities, while the provider is off", async () => {
    const current = configuredIssuer();
    const noPasswordId = await member("off-no-password", { password: false, issuers: [current, current] });
    const withPasswordId = await member("off-with-password", { password: true, issuers: [RETIRED_ISSUER, current] });
    const noPassword = await actorFor(noPasswordId);
    const withPassword = await actorFor(withPasswordId);
    const [target] = await identityRows(noPasswordId);
    const proof = await unlinkProof(noPassword);

    process.env.ORBIT_AUTH_OIDC = "false";
    resetAuthConfigForTests();

    const unlink = await deleteIdentity(noPassword, target.id, proof);
    expect(unlink.status).toBe(409);
    expect(await errorCode(unlink)).toBe("link_last_method");
    expect(await identityRows(noPasswordId)).toHaveLength(2);

    const removePassword = await deleteLocal(withPassword, { currentPassword: PASSWORD });
    expect(removePassword.status).toBe(409);
    expect(await errorCode(removePassword)).toBe("link_last_method");
    expect(await passwordRows(withPasswordId)).toHaveLength(1);
  });
});
