import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ask, context, engineHttp } from "../support/engine-http.mjs";

/*
 * #1326, slice 5: the sign-in routes behind the engine's own router and table.
 * Only what the live recording (tests/integration/api-answers-1326.test.ts)
 * cannot reach is here: a server with no usable key, maintenance, a failure
 * between two cookies, and the client's address.
 *
 * Real: the router, the table, the wrapper, the key gate, both error
 * envelopes, the cookies and what is sealed in them, the origin and token
 * checks. Stood in for: whatever asks the database, the mail or the provider.
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;

const mocks = vi.hoisted(() => {
  const by = {
    session: ["readSession", "requireSession", "createSession", "deleteSessionToken", "takeSessionIdToken", "listSessions", "revokeSession", "revokeUserSessionsTakingOwn"],
    bootstrap: ["isClaimed", "hasActiveClaim", "verifyClaim"],
    oidc: ["discoverProvider", "completeAuthorization"],
    provision: ["provisionIdentity"],
    recentAuth: ["completeStepUp", "requireRecentAuthentication"],
    password: ["hashNewPassword"],
    logout: ["providerLogoutFor"],
    credentials: ["verifyCredential", "assertNotRefusedPassword", "completePasswordRenewal", "consumeSetupToken", "setupTokenOwner", "createLocalUser",
      "listMethods", "unlinkLocal", "unlinkIdentity", "hasLocalCredential", "setPassword", "hasAnyLocalCredential", "linkIdentity", "recordSupersededSignIn"],
    approvals: ["secondFactorConfigured", "startSignInApproval", "decideSignInApproval", "collectSignInApproval", "resendSignInApproval", "readDeniedSignInNotice"],
    mail: ["outgoingMailReady"],
    maintenance: ["assertOutsideMaintenance"],
    boot: ["getBootPhase"],
    contact: ["readPublicContactAddress"],
    db: ["getDb"],
  };
  const groups = Object.fromEntries(Object.entries(by).map(([group, names]) => [group, Object.fromEntries(names.map((name) => [name, vi.fn()]))]));
  return {
    groups,
    ...Object.assign({}, ...Object.values(groups)),
    getAuthConfig: vi.fn(),
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
});
vi.mock("orbit/lib/auth/session", async (original) => ({ ...(await original()), ...mocks.groups.session }));
vi.mock("orbit/lib/auth/bootstrap", async (original) => ({ ...(await original()), ...mocks.groups.bootstrap }));
vi.mock("orbit/lib/auth/oidc", async (original) => ({ ...(await original()), ...mocks.groups.oidc }));
vi.mock("orbit/lib/auth/provision", async (original) => ({ ...(await original()), ...mocks.groups.provision }));
vi.mock("orbit/lib/auth/recent-auth", async (original) => ({ ...(await original()), ...mocks.groups.recentAuth }));
vi.mock("orbit/lib/auth/password", async (original) => ({ ...(await original()), ...mocks.groups.password }));
vi.mock("orbit/lib/auth/provider-logout", async (original) => ({ ...(await original()), ...mocks.groups.logout }));
vi.mock("orbit/server/local-credentials", async (original) => ({ ...(await original()), ...mocks.groups.credentials }));
vi.mock("orbit/server/sign-in-approvals", async (original) => ({ ...(await original()), ...mocks.groups.approvals }));
vi.mock("orbit/server/invitations/send", async (original) => ({ ...(await original()), ...mocks.groups.mail }));
vi.mock("orbit/server/maintenance", async (original) => ({ ...(await original()), ...mocks.groups.maintenance }));
vi.mock("orbit/server/boot", async (original) => ({ ...(await original()), ...mocks.groups.boot }));
vi.mock("orbit/server/instance-contact", async (original) => ({ ...(await original()), ...mocks.groups.contact }));
vi.mock("orbit/db", async (original) => ({ ...(await original()), ...mocks.groups.db }));
vi.mock("orbit/lib/env", async (original) => ({ ...(await original()), getAuthConfig: mocks.getAuthConfig }));
vi.mock("orbit/lib/logger", async (original) => ({ ...(await original()), log: mocks.log }));

const APP = "https://orbit.example";
/** As a deployment behind HTTPS has it, so the cookies are the real ones' names and paths. */
const CONFIG = {
  appUrl: new URL(APP),
  sessionSecret: "placeholder-placeholder-placeholder-placeholder",
  sessionTtlSeconds: 3600,
  secureCookies: true,
  oidc: {
    issuer: "https://provider.example", clientId: "orbit", clientSecret: "placeholder", callbackUrl: `${APP}/api/auth/callback`, scopes: "openid",
    claims: { email: "email", emailVerified: "email_verified", name: "name", avatar: "picture" },
  },
};
const USABLE = { verdict: "usable", heldKeyId: "a".repeat(24) };
const UNUSABLE = { verdict: "unusable", reason: "mismatch", heldKeyId: "a".repeat(24), storedKeyId: "b".repeat(24) };
const PASSWORD = "a long enough password";
const TOKEN = "this-browsers-own-session";
const EXPIRES = new Date("2030-01-01T00:10:00.000Z");
const RESEND = new Date("2030-01-01T00:01:00.000Z");
const REFUSED = new Date("2026-11-17T09:00:00.000Z");
/** The credential versions a password check and a save hand out. */
const VERSION = new Date("2026-12-01T10:00:00.000Z");
const SAVED_VERSION = new Date("2026-12-01T10:05:00.000Z");

const SESSION = "__Host-orbit-session";
const PENDING = "__Host-orbit-pending";
const HOLD = "__Host-orbit-password-change";
const TRANSACTION = "__Host-orbit-oidc";
const CLAIM = "__Host-orbit-claim";
const NEW_SESSION_LINE = `${SESSION}=new-session; Max-Age=3600; Path=/; HttpOnly; Secure; Priority=High; SameSite=Lax`;
const NO_SESSION_LINE = `${SESSION}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;
const NO_PENDING_LINE = `${PENDING}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;
const NO_TRANSACTION_LINE = `${TRANSACTION}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;
const NO_CLAIM_LINE = `${CLAIM}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;

let router;
let errors;
let crypto;
let seals;
let setKeyStateForTests;
let holdCookie;
beforeAll(async () => {
  /* One first import at a time: several started together can load a real module where its stand-in belongs. */
  const { createRouter } = await engineHttp("router");
  router = createRouter((await engineHttp("routes")).routes);
  ({ setKeyStateForTests } = await import("../../src/server/key-state"));
  errors = { ...(await import("../../src/lib/errors")), ...(await import("../../src/lib/auth/errors")) };
  crypto = await import("../../src/lib/auth/crypto");
  seals = await import("../../src/lib/auth/bootstrap");
  const { issuePasswordChangeHold } = await import("../../src/lib/auth/password-change-hold");
  await issuePasswordChangeHold({ get: () => undefined, set: (_name, value) => { holdCookie = value; } }, new errors.PasswordChangeRequiredError("u1", REFUSED), CONFIG);
}, COLD_IMPORT_TIMEOUT_MS);

const signedIn = { id: "s1", token: TOKEN, activeHouseholdId: null, expiresAt: EXPIRES, user: { id: "u1", displayName: "Ned Harlow" } };

beforeEach(() => {
  setKeyStateForTests(USABLE);
  for (const mock of [mocks.getAuthConfig, ...Object.values(mocks.log), ...Object.values(mocks.groups).flatMap((group) => Object.values(group))]) mock.mockReset();
  mocks.getAuthConfig.mockReturnValue(CONFIG);
  mocks.getDb.mockImplementation(() => { throw new Error("the database was reached"); });
  mocks.readSession.mockResolvedValue(signedIn);
  mocks.requireSession.mockResolvedValue(signedIn);
  mocks.createSession.mockResolvedValue({ token: "new-session" });
  mocks.takeSessionIdToken.mockResolvedValue({ id: "s1", encrypted: null });
  mocks.providerLogoutFor.mockResolvedValue(null);
  mocks.isClaimed.mockResolvedValue(true);
  mocks.hasActiveClaim.mockReturnValue(true);
  mocks.verifyClaim.mockResolvedValue({ accepted: true });
  mocks.discoverProvider.mockResolvedValue({ issuer: "https://provider.example", authorization_endpoint: "https://provider.example/authorize" });
  mocks.completeAuthorization.mockResolvedValue({ identity: { subject: "sub" }, idToken: "id-token" });
  mocks.provisionIdentity.mockResolvedValue({ id: "u1", disabledAt: null });
  mocks.hashNewPassword.mockResolvedValue("a hash");
  mocks.verifyCredential.mockResolvedValue({ outcome: "verified", userId: "u1", credentialVersion: VERSION });
  mocks.secondFactorConfigured.mockResolvedValue(true);
  mocks.startSignInApproval.mockResolvedValue({ claim: "the-claim", expiresAt: EXPIRES, canResendAt: RESEND, limited: false });
  mocks.completePasswordRenewal.mockResolvedValue({ replaced: true, sessionsRevoked: 0, credentialVersion: SAVED_VERSION });
  mocks.setupTokenOwner.mockResolvedValue("u1");
  mocks.consumeSetupToken.mockResolvedValue({ userId: "u1" });
  mocks.createLocalUser.mockResolvedValue({ id: "u1" });
  mocks.decideSignInApproval.mockResolvedValue({ recorded: true });
  mocks.collectSignInApproval.mockResolvedValue({ state: "waiting" });
  mocks.resendSignInApproval.mockResolvedValue({ state: "unknown" });
  mocks.hasAnyLocalCredential.mockResolvedValue(true);
  // Mail is not set up here, so the reset link is not offered even though a password account exists.
  mocks.outgoingMailReady.mockResolvedValue(false);
  mocks.readPublicContactAddress.mockResolvedValue(null);
  mocks.getBootPhase.mockReturnValue("running");
});

/** A request as a browser on Orbit's own page sends it, through the router. */
async function send(path, { method = "GET", json, headers = {}, cookies = {} } = {}, over = {}) {
  const cookie = Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join("; ");
  const request = ask(path, { method, json, headers: { origin: APP, ...(cookie ? { cookie } : {}), ...headers } });
  const response = await router.handle(request, context(over));
  expect(response, `the engine has no route for ${path}`).not.toBeNull();
  return response;
}
const post = (path, json = {}, rest = {}, over = {}) => send(path, { method: "POST", json, ...rest }, over);

const TRANSACTION_FIELDS = { state: "the-state", nonce: "the-nonce", codeVerifier: "the-verifier", returnTo: "/orbit" };
/** The browser coming back from the provider with a transaction this server sealed. */
async function comeBack(more = {}, cookies = {}) {
  const sealed = await crypto.sealLoginTransaction({ ...TRANSACTION_FIELDS, ...more }, CONFIG);
  return send("/api/auth/callback?code=the-code&state=the-state", { cookies: { [TRANSACTION]: sealed, ...cookies } });
}
const logIn = (rest, over) => post("/api/auth/local/login", { email: "ned@harlow.example", password: PASSWORD }, rest, over);
const setUp = () => post("/api/auth/local/setup", { token: "a-token", password: PASSWORD });

/** The seven that sign somebody in (#1405 section 4), each with a request that would. */
const SIGN_IN = {
  "/api/auth/approve": () => post("/api/auth/approve", { token: "a-token", decision: "approved" }),
  "/api/auth/bootstrap/claim": () => { mocks.isClaimed.mockResolvedValue(false); return post("/api/auth/bootstrap/claim", { claim: "a-code" }); },
  "/api/auth/bootstrap/local": async () => {
    mocks.isClaimed.mockResolvedValue(false);
    return post("/api/auth/bootstrap/local", { email: "ned@harlow.example", displayName: "Ned", password: PASSWORD }, { cookies: { [CLAIM]: await seals.sealClaimProof(CONFIG) } });
  },
  "/api/auth/local/login": () => logIn(),
  "/api/auth/local/login/pending": () => post("/api/auth/local/login/pending", {}, { cookies: { [PENDING]: "the-claim" } }),
  "/api/auth/local/setup": () => setUp(),
  "/api/auth/login": () => send("/api/auth/login?returnTo=/orbit"),
};
/** The other three that `api()` wraps and that ask for no session, sign-out apart. */
const SIGNED_OUT = {
  "/api/auth/local/login/new-password": () => post("/api/auth/local/login/new-password", { password: PASSWORD, passwordAgain: PASSWORD }, { cookies: { [HOLD]: holdCookie } }),
  "/api/auth/local/login/resend": () => post("/api/auth/local/login/resend", {}, { cookies: { [PENDING]: "the-claim" } }),
  "/api/auth/session": () => send("/api/auth/session"),
};
/** The ten that need a session. */
const WITH_SESSION = {
  "/api/auth/link/oidc/start": () => post("/api/auth/link/oidc/start"),
  "/api/auth/local/password": () => post("/api/auth/local/password", { password: PASSWORD }),
  "/api/auth/methods": () => send("/api/auth/methods"),
  "/api/auth/methods/local": () => send("/api/auth/methods/local", { method: "DELETE", json: {} }),
  "/api/auth/methods/oidc/[identityId]": () => send("/api/auth/methods/oidc/an-identity", { method: "DELETE", json: {} }),
  "/api/auth/sessions": () => send("/api/auth/sessions"),
  "/api/auth/sessions/[sessionId]/revoke": () => post("/api/auth/sessions/s1/revoke"),
  "/api/auth/sessions/revoke": () => post("/api/auth/sessions/revoke"),
  "/api/auth/sign-in-notice": () => send("/api/auth/sign-in-notice"),
  "/api/auth/step-up/start": () => post("/api/auth/step-up/start", { intent: "archive_export" }),
};
const names = (table) => Object.keys(table);
const signOut = (headers = {}) =>
  post("/api/auth/logout", {}, { headers: { "x-csrf-token": crypto.createCsrfToken(TOKEN, CONFIG.sessionSecret), ...headers }, cookies: { [SESSION]: TOKEN } });

/** Every collaborator somebody called. Nothing behind the gate may be, not even the configuration. */
const touched = () => Object.values(mocks.groups).flatMap((group) => Object.entries(group)).filter(([, mock]) => mock.mock.calls.length > 0).map(([name]) => name);
const refusals = () => mocks.log.warn.mock.calls.map(([line]) => line).filter((line) => line.event === "encryption.key");
const REFUSAL = { event: "encryption.key", state: "blocked", reason: "key_unavailable", action: "check_configuration", impact: "sign_in_blocked" };
const maintenanceOn = () => mocks.assertOutsideMaintenance.mockImplementation(async () => { throw new errors.MaintenanceActiveError(new Date(Date.now() + 3_600_000)); });

async function expectLocked(response) {
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "encryption_key_unavailable" });
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("retry-after")).toBeNull();
  expect(response.headers.getSetCookie()).toEqual([]);
}
async function expectError(response, status, code) {
  expect(response.status).toBe(status);
  expect((await response.json()).error.code).toBe(code);
  expect(response.headers.get("cache-control")).toBe("no-store");
}

describe("the sign-in routes while the encryption key is unusable (#1405), through the router (#1326)", () => {
  beforeEach(() => { setKeyStateForTests(UNUSABLE); });

  it.each(names(SIGN_IN))("%s answers 503 before anything is looked at, and the refusal is logged once", async (id) => {
    maintenanceOn();
    await expectLocked(await SIGN_IN[id]());
    expect(touched()).toEqual([]);
    expect(refusals()).toEqual([REFUSAL]);
  });

  it.each([...names(SIGNED_OUT), ...names(WITH_SESSION)])("%s answers the same 503, ahead of maintenance and the session; nobody was signing in, so nothing is logged", async (id) => {
    maintenanceOn();
    await expectLocked(await { ...SIGNED_OUT, ...WITH_SESSION }[id]());
    expect(touched()).toEqual([]);
    expect(refusals()).toEqual([]);
  });

  it("callback goes to the locked page, clears its transaction cookie, is logged as a refused sign-in, and never asks the provider", async () => {
    const response = await comeBack();
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${APP}/auth/error?code=encryption_key_unavailable`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.getSetCookie()).toEqual([NO_TRANSACTION_LINE]);
    expect(touched()).toEqual([]);
    expect(mocks.log.warn.mock.calls.map(([line]) => line)).toEqual([REFUSAL]);
  });

  it("sign-out still ends the session and clears its cookie, for a script and for a form", async () => {
    const script = await signOut({ accept: "application/json" });
    expect(script.status).toBe(200);
    expect(await script.json()).toEqual({ redirectTo: null });
    expect(script.headers.getSetCookie()).toEqual([NO_SESSION_LINE]);
    expect(mocks.takeSessionIdToken).toHaveBeenCalledExactlyOnceWith(TOKEN);

    const form = await signOut();
    expect(form.status).toBe(303);
    expect(form.headers.get("location")).toBe(`${APP}/`);
    expect(form.headers.getSetCookie()).toEqual([NO_SESSION_LINE]);
    expect(refusals()).toEqual([]);
  });

  it("sign-out still checks the token", async () => {
    await expectError(await signOut({ "x-csrf-token": "another" }), 403, "csrf_failed");
    expect(mocks.takeSessionIdToken).not.toHaveBeenCalled();
  });

  it("availability says so, and says usable when the key is", async () => {
    const locked = await send("/api/auth/availability");
    expect(locked.status).toBe(200);
    expect(await locked.json()).toEqual({
      configured: true,
      claimed: true,
      methods: { local: true, oidc: true, localAccounts: true, secondFactor: true, passwordReset: false },
      phase: "running",
      encryptionKey: "unusable",
      contactAddress: null,
    });
    setKeyStateForTests(USABLE);
    expect(await (await send("/api/auth/availability")).json()).toMatchObject({ encryptionKey: "usable" });
  });
});

describe("the sign-in routes while maintenance is on, through the router (#1326)", () => {
  beforeEach(() => { maintenanceOn(); });

  it.each(names(WITH_SESSION))("%s answers 503 maintenance_active, and never asks for the session", async (id) => {
    const response = await WITH_SESSION[id]();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "maintenance_active" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(touched()).toEqual(["assertOutsideMaintenance"]);
  });

  /** What each of the other thirteen answers, and the cookies it writes, by name. */
  const AS_USUAL = [
    ["/api/auth/approve", SIGN_IN["/api/auth/approve"], 200, { recorded: true, decision: "approved" }, []],
    ["/api/auth/availability", () => send("/api/auth/availability"), 200, { configured: true, encryptionKey: "usable" }, []],
    ["/api/auth/bootstrap/claim", SIGN_IN["/api/auth/bootstrap/claim"], 200, { claimed: false, methods: { local: true, oidc: true } }, [CLAIM]],
    ["/api/auth/bootstrap/local", SIGN_IN["/api/auth/bootstrap/local"], 201, { claimed: true }, [CLAIM, SESSION]],
    ["/api/auth/callback", () => comeBack(), 303, `${APP}/orbit`, [TRANSACTION, SESSION]],
    // own-answer: what the login route is expected to answer, not an answer a test plants
    ["/api/auth/local/login", SIGN_IN["/api/auth/local/login"], 200, { authenticated: false, pending: { limited: false } }, [PENDING]],
    // own-answer: what the login route is expected to answer, not an answer a test plants
    ["/api/auth/local/login/new-password", SIGNED_OUT["/api/auth/local/login/new-password"], 200, { authenticated: true }, [HOLD, SESSION]],
    ["/api/auth/local/login/pending", SIGN_IN["/api/auth/local/login/pending"], 200, { state: "waiting" }, []],
    ["/api/auth/local/login/resend", SIGNED_OUT["/api/auth/local/login/resend"], 200, { state: "unknown" }, []],
    // own-answer: what the login route is expected to answer, not an answer a test plants
    ["/api/auth/local/setup", SIGN_IN["/api/auth/local/setup"], 200, { authenticated: true }, [SESSION]],
    ["/api/auth/login", SIGN_IN["/api/auth/login"], 302, "https://provider.example/authorize?", [TRANSACTION]],
    ["/api/auth/logout", () => signOut({ accept: "application/json" }), 200, { redirectTo: null }, [SESSION]],
    // own-answer: what the login route is expected to answer, not an answer a test plants
    ["/api/auth/session", SIGNED_OUT["/api/auth/session"], 200, { authenticated: true, user: { id: "u1" } }, []],
  ];

  it("the two tables here are the 23 routes", () => {
    expect(new Set([...names(WITH_SESSION), ...AS_USUAL.map(([id]) => id)]).size).toBe(23);
  });

  it.each(AS_USUAL)("%s answers as on any other day: it has never asked", async (_id, request, status, expected, cookies) => {
    const response = await request();
    expect(response.status).toBe(status);
    if (typeof expected === "string") expect(response.headers.get("location").startsWith(expected)).toBe(true);
    else expect(await response.json()).toMatchObject(expected);
    expect(response.headers.getSetCookie().map((line) => line.split("=")[0])).toEqual(cookies);
    expect(mocks.assertOutsideMaintenance).not.toHaveBeenCalled();
  });
});

describe("cookies already written when a sign-in fails, through the router (#1326)", () => {
  /** Where a provider sign-in that failed lands. */
  function expectErrorScreen(response, code) {
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${APP}/auth/error?code=${code}`);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }

  describe("GET /api/auth/callback", () => {
    it("a claim whose session cannot be made: both the claim and the transaction are cleared, and no session is set", async () => {
      mocks.createSession.mockRejectedValue(new Error("the database went away"));
      const response = await comeBack({ bootstrap: true }, { [SESSION]: TOKEN });
      expectErrorScreen(response, "provider_error");
      expect(response.headers.getSetCookie()).toEqual([NO_CLAIM_LINE, NO_TRANSACTION_LINE]);
      expect(mocks.provisionIdentity).toHaveBeenCalledExactlyOnceWith({ subject: "sub" }, { bootstrap: true });
      expect(mocks.deleteSessionToken, "the reader keeps the session they had").not.toHaveBeenCalled();
    });

    it("a claim somebody else won: the transaction is cleared, and the claim cookie is left alone", async () => {
      mocks.provisionIdentity.mockRejectedValue(new errors.AuthError("bootstrap_claimed", "already claimed", 409));
      const response = await comeBack({ bootstrap: true });
      expectErrorScreen(response, "bootstrap_claimed");
      expect(response.headers.getSetCookie()).toEqual([NO_TRANSACTION_LINE]);
    });

    it("a sealed transaction under the name it had before it was host-bound is not read: the incomplete-response screen, no session (#2151 API-R5)", async () => {
      const sealed = await crypto.sealLoginTransaction(TRANSACTION_FIELDS, CONFIG);
      const response = await send("/api/auth/callback?code=the-code&state=the-state", { cookies: { "__Secure-orbit-oidc": sealed } });
      expectErrorScreen(response, "invalid_request");
      expect(response.headers.getSetCookie()).toEqual([NO_TRANSACTION_LINE]);
      expect(mocks.completeAuthorization).not.toHaveBeenCalled();
      expect(mocks.createSession).not.toHaveBeenCalled();
    });

    it("a bootstrap claim carried under the name its cookie had before it was host-bound is refused (#2151 API-R5)", async () => {
      mocks.isClaimed.mockResolvedValue(false);
      const response = await post("/api/auth/bootstrap/local", { email: "ned@harlow.example", displayName: "Ned", password: PASSWORD }, { cookies: { "__Secure-orbit-claim": await seals.sealClaimProof(CONFIG) } });
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(mocks.createLocalUser).not.toHaveBeenCalled();
      expect(mocks.createSession).not.toHaveBeenCalled();
    });

    it("an old session that cannot be deleted: the new one was made, and is not handed out", async () => {
      mocks.deleteSessionToken.mockRejectedValue(new Error("the database went away"));
      const response = await comeBack({}, { [SESSION]: TOKEN });
      expectErrorScreen(response, "provider_error");
      expect(mocks.createSession).toHaveBeenCalledTimes(1);
      expect(response.headers.getSetCookie()).toEqual([NO_TRANSACTION_LINE]);
    });

    it.each([
      ["the provider cannot be reached", () => mocks.discoverProvider.mockRejectedValue(new errors.AuthError("discovery_failed", "no answer", 502)), {}, "discovery_failed"],
      ["the account is disabled", () => mocks.provisionIdentity.mockResolvedValue({ id: "u1", disabledAt: REFUSED }), {}, "account_disabled"],
      ["a step-up is refused", () => mocks.completeStepUp.mockRejectedValue(new errors.AuthError("step_up_failed", "too old", 401)), { stepUpSessionId: "s1", intent: "archive_export" }, "step_up_failed"],
      ["the identity is somebody else's", () => mocks.linkIdentity.mockRejectedValue(new errors.AuthError("link_exists", "taken", 409)), { linkUserId: "u1", linkSessionId: "s1" }, "link_exists"],
    ])("%s: the transaction is cleared, and nothing else is written", async (_why, fail, more, code) => {
      fail();
      const response = await comeBack(more);
      expectErrorScreen(response, code);
      expect(response.headers.getSetCookie()).toEqual([NO_TRANSACTION_LINE]);
      expect(mocks.createSession).not.toHaveBeenCalled();
    });

    it("a server whose settings cannot be read answers in JSON and leaves the transaction cookie: it cannot know its name", async () => {
      const sealed = await crypto.sealLoginTransaction(TRANSACTION_FIELDS, CONFIG);
      mocks.getAuthConfig.mockImplementation(() => { throw new errors.AuthError("auth_not_configured", "not configured", 503); });
      const response = await send("/api/auth/callback?code=the-code&state=the-state", { cookies: { [TRANSACTION]: sealed } });
      await expectError(response, 503, "auth_not_configured");
      expect(response.headers.getSetCookie()).toEqual([]);
    });
  });

  describe("POST /api/auth/local/login", () => {
    it.each([
      ["the account was disabled meanwhile", () => new errors.AuthError("account_disabled", "disabled", 403), 401, "credentials_invalid"],
      ["the password was refused once", () => new errors.PasswordChangeRequiredError("u1", REFUSED), 403, "password_recovery_required"],
      ["the session cannot be made", () => new Error("the database went away"), 502, "provider_error"],
    ])("with no second factor, %s: no session is set, and the old wait is left until a session exists", async (_why, error, status, code) => {
      mocks.secondFactorConfigured.mockResolvedValue(false);
      mocks.createSession.mockRejectedValue(error());
      const response = await logIn({ cookies: { [PENDING]: "an-old-claim", [SESSION]: TOKEN } });
      await expectError(response, status, code);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(mocks.deleteSessionToken).toHaveBeenCalledExactlyOnceWith(TOKEN);
    });

    it("with no second factor and nothing wrong, the old wait is cleared and the session is set", async () => {
      mocks.secondFactorConfigured.mockResolvedValue(false);
      const response = await logIn();
      expect(response.status).toBe(200);
      expect(response.headers.getSetCookie()).toEqual([NO_PENDING_LINE, NEW_SESSION_LINE]);
    });

    it("a mail that cannot be sent writes no cookie", async () => {
      mocks.startSignInApproval.mockRejectedValue(new Error("the relay is down"));
      const response = await logIn({ cookies: { [PENDING]: "an-old-claim" } });
      await expectError(response, 502, "provider_error");
      expect(response.headers.getSetCookie()).toEqual([]);
    });

    it.each([
      ["throttled", 429, "too_many_attempts"],
      ["invalid", 401, "credentials_invalid"],
    ])("a password that is %s writes no cookie, and leaves the session this browser had", async (outcome, status, code) => {
      mocks.verifyCredential.mockResolvedValue({ outcome });
      const response = await logIn({ cookies: { [PENDING]: "an-old-claim", [SESSION]: TOKEN } });
      await expectError(response, status, code);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(mocks.deleteSessionToken).not.toHaveBeenCalled();
    });
  });

  describe("POST /api/auth/local/setup", () => {
    it("a session that cannot be made writes no cookie, though the password is saved", async () => {
      mocks.createSession.mockRejectedValue(new Error("the database went away"));
      const response = await setUp();
      await expectError(response, 502, "provider_error");
      expect(mocks.consumeSetupToken).toHaveBeenCalledExactlyOnceWith("a-token", "a hash");
      expect(response.headers.getSetCookie()).toEqual([]);
    });

    it("a password refused in between gets the change-password hold, and no session", async () => {
      mocks.createSession.mockRejectedValue(new errors.PasswordChangeRequiredError("u1", REFUSED));
      const response = await setUp();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ state: "password_change_required", refusedAt: REFUSED.toISOString() });
      const lines = response.headers.getSetCookie();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^__Host-orbit-password-change=[\w.-]+; Max-Age=(?:599|600); Path=\/; HttpOnly; Secure; SameSite=Lax$/u);
    });

    it("a link that is spent writes no cookie", async () => {
      mocks.consumeSetupToken.mockRejectedValue(new errors.AuthError("setup_token_invalid", "no longer valid", 400));
      const response = await setUp();
      await expectError(response, 400, "setup_token_invalid");
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(mocks.createSession).not.toHaveBeenCalled();
    });
  });
});

describe("the client's address an approval is judged on (#1033), through the router (#1326)", () => {
  /** The answer of a password that waits for its mail, whatever the address. */
  async function expectWaiting(response) {
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      authenticated: false,
      pending: { expiresAt: EXPIRES.toISOString(), canResendAt: RESEND.toISOString(), limited: false },
    });
    expect(response.headers.getSetCookie()).toEqual([`${PENDING}=the-claim; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax`]);
  }

  it("is the one the shell passes, and never one a header claims", async () => {
    await expectWaiting(await logIn({ headers: { "user-agent": "a browser", "x-forwarded-for": "198.51.100.9" } }, { clientAddress: () => "203.0.113.5" }));
    expect(mocks.startSignInApproval).toHaveBeenCalledExactlyOnceWith("u1", { userAgent: "a browser", clientAddress: "203.0.113.5" }, { credentialVersion: VERSION });
  });

  it("is null when the shell cannot say, and the sign-in goes on", async () => {
    await expectWaiting(await logIn({ headers: { "user-agent": "a browser" } }, { clientAddress: () => { throw new Error("no address"); } }));
    expect(mocks.startSignInApproval).toHaveBeenCalledExactlyOnceWith("u1", { userAgent: "a browser", clientAddress: null }, { credentialVersion: VERSION });
  });
});

describe("a password saved while a sign-in or a save was under way, through the router", () => {
  /** The error the mint throws; a missing class fails the test that needs it, not the file. */
  function superseded() {
    expect(errors.CredentialSupersededError, "CredentialSupersededError is not exported from the auth errors").toBeTypeOf("function");
    return new errors.CredentialSupersededError();
  }
  /** Everything a caller can see of an answer. */
  async function shape(response) {
    return { status: response.status, headers: [...response.headers].sort(), body: await response.text() };
  }
  const signedInRequest = (json) => post("/api/auth/local/password", json, {
    headers: { "x-csrf-token": crypto.createCsrfToken(TOKEN, CONFIG.sessionSecret) },
    cookies: { [SESSION]: TOKEN },
  });

  describe("POST /api/auth/local/login", () => {
    it("a session refused for a password saved meanwhile answers as a wrong password and leaves the old wait and session cookies alone", async () => {
      mocks.secondFactorConfigured.mockResolvedValue(false);
      mocks.createSession.mockRejectedValue(superseded());
      const response = await logIn({ cookies: { [PENDING]: "an-old-claim", [SESSION]: TOKEN } });
      await expectError(response, 401, "credentials_invalid");
      expect(response.headers.getSetCookie()).toEqual([]);
    });
  });

  describe("POST /api/auth/local/setup", () => {
    const consumed = { userId: "u1", purpose: "setup", replaced: false, sessionsRevoked: 0, credentialVersion: SAVED_VERSION };

    it("the version the save returned goes to the session", async () => {
      mocks.consumeSetupToken.mockResolvedValue(consumed);
      expect((await setUp()).status).toBe(200);
      expect(mocks.createSession).toHaveBeenCalledTimes(1);
      expect(mocks.createSession.mock.calls[0][3]).toMatchObject({ credentialVersion: SAVED_VERSION });
    });

    it("a session refused for a password saved since answers setup_token_invalid and writes no cookie", async () => {
      mocks.consumeSetupToken.mockResolvedValue(consumed);
      mocks.createSession.mockRejectedValue(superseded());
      const response = await setUp();
      await expectError(response, 400, "setup_token_invalid");
      expect(response.headers.getSetCookie()).toEqual([]);
    });
  });

  describe("POST /api/auth/local/password", () => {
    const outcome = { replaced: true, sessionsRevoked: 2, credentialVersion: SAVED_VERSION };
    const receipt = { userId: "u1", intent: "password_change", method: "password", credentialVersion: VERSION };
    const body = { password: PASSWORD, currentPassword: "the old password" };

    beforeEach(() => {
      mocks.hasLocalCredential.mockResolvedValue(true);
      mocks.requireRecentAuthentication.mockResolvedValue(receipt);
      mocks.assertNotRefusedPassword.mockResolvedValue(undefined);
      mocks.setPassword.mockResolvedValue(outcome);
    });

    it("the version of the confirmation goes to the save", async () => {
      expect((await signedInRequest(body)).status).toBe(200);
      expect(mocks.setPassword).toHaveBeenCalledTimes(1);
      expect(mocks.setPassword.mock.calls[0].slice(0, 3)).toEqual(["u1", "a hash", "u1"]);
      expect(mocks.setPassword.mock.calls[0][3]).toMatchObject({ credentialVersion: VERSION });
    });

    it("a save refused because the password was replaced answers as a wrong current password does, with no cookie, and is counted once", async () => {
      mocks.requireRecentAuthentication.mockRejectedValue(new errors.AuthError("recent_authentication_required", "Confirm it is you before making this change", 403));
      const wrong = await shape(await signedInRequest(body));
      mocks.requireRecentAuthentication.mockResolvedValue(receipt);
      mocks.setPassword.mockRejectedValue(superseded());

      const late = await signedInRequest(body);
      const answer = await shape(late.clone());

      expect(answer.status).toBe(403);
      expect(answer).toEqual(wrong);
      expect(late.headers.getSetCookie()).toEqual([]);
      expect(mocks.recordSupersededSignIn).toHaveBeenCalledExactlyOnceWith("u1");
      expect(mocks.createSession).not.toHaveBeenCalled();
    });

    it("the version the save returned goes to the new session", async () => {
      expect((await signedInRequest(body)).status).toBe(200);
      expect(mocks.createSession).toHaveBeenCalledTimes(1);
      expect(mocks.createSession.mock.calls[0][3]).toMatchObject({ credentialVersion: SAVED_VERSION });
    });

    it("a new session refused for a password saved since still reports the change, and sets no cookie", async () => {
      mocks.createSession.mockRejectedValue(superseded());
      const response = await signedInRequest(body);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ changed: true, sessionsRevoked: 2 });
      expect(response.headers.getSetCookie()).toEqual([]);
    });
  });
});
