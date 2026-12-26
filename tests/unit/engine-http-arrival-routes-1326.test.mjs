import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ask, context, engineHttp } from "../support/engine-http.mjs";
import { withEngine } from "../support/shell-fetch.mjs";

/*
 * #1326, slice 6a, from its specification alone: the routes the arrival, the
 * invitation, the approval and the maintenance pages will read once no page is
 * drawn by a server. Every call goes through the engine's own router and table.
 *
 * Real: the router, the table, the wrapper, the key gate, both error
 * envelopes, the cookies, the origin and token checks, and the two pages
 * (`/invite/[token]`, `/approve/[token]`) the answers are compared with.
 * Stood in for: whatever asks the database. The same routes against real rows
 * are in tests/integration (household-invitations, sign-in-second-factor,
 * auth-session-contracts, maintenance-guard, mail-relay-sender-addresses-1650,
 * about-release-notes).
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;

const mocks = vi.hoisted(() => {
  const by = {
    session: ["readSession", "requireSession"],
    maintenance: ["assertOutsideMaintenance", "readEffectiveMaintenance", "readMaintenanceState"],
    workspace: ["hasOnwardHousehold"],
    requests: ["listVisibleHouseholds"],
    invitations: ["inspectInvitation", "redeemInvitation"],
    approvals: ["readSignInApproval"],
    contact: ["readPublicContactAddress"],
    reading: ["documentReadingEnabled"],
    senders: ["listSenderAddresses"],
    notes: ["readReleaseNotes", "readWhatsNew"],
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
vi.mock("orbit/server/maintenance", async (original) => ({ ...(await original()), ...mocks.groups.maintenance }));
vi.mock("orbit/server/workspace-repository", async (original) => ({ ...(await original()), ...mocks.groups.workspace }));
vi.mock("orbit/server/join-requests", async (original) => ({ ...(await original()), ...mocks.groups.requests }));
vi.mock("orbit/server/invitations", async (original) => ({ ...(await original()), ...mocks.groups.invitations }));
vi.mock("orbit/server/sign-in-approvals", async (original) => ({ ...(await original()), ...mocks.groups.approvals }));
vi.mock("orbit/server/instance-contact", async (original) => ({ ...(await original()), ...mocks.groups.contact }));
vi.mock("orbit/server/documents/tika", async (original) => ({ ...(await original()), ...mocks.groups.reading }));
vi.mock("orbit/server/mail-in/sender-addresses", async (original) => ({ ...(await original()), ...mocks.groups.senders }));
vi.mock("orbit/server/whats-new", async (original) => ({ ...(await original()), ...mocks.groups.notes }));
vi.mock("orbit/db", async (original) => ({ ...(await original()), ...mocks.groups.db }));
vi.mock("orbit/lib/env", async (original) => ({ ...(await original()), getAuthConfig: mocks.getAuthConfig }));
vi.mock("orbit/lib/logger", async (original) => ({ ...(await original()), log: mocks.log }));

const APP = "https://orbit.example";
/** As a deployment behind HTTPS has it, and as one on plain HTTP: the cookies' names and lines differ. */
const config = (secureCookies) => ({
  appUrl: new URL(APP),
  sessionSecret: "placeholder-placeholder-placeholder-placeholder",
  sessionTtlSeconds: 3600,
  secureCookies,
  oidc: null,
});
const USABLE = { verdict: "usable", heldKeyId: "a".repeat(24) };
const UNUSABLE = { verdict: "unusable", reason: "mismatch", heldKeyId: "a".repeat(24), storedKeyId: "b".repeat(24) };

const SESSION_TOKEN = "this-browsers-own-session";
const LINK_TOKEN = "placeholder-link-token-1326";
const signedIn = { id: "s1", token: SESSION_TOKEN, activeHouseholdId: null, expiresAt: new Date("2030-01-01T00:10:00.000Z"), user: { id: "u1", email: "ned@harlow.example", displayName: "Ned Harlow", isInstanceAdmin: false } };
const atHome = { ...signedIn, activeHouseholdId: "h1" };

const INVITED = "__Host-orbit-invited";
const REMEMBERED = "__Host-orbit-invite";
const HERE = { [INVITED]: "1" };
const NO_INVITED_LINE = `${INVITED}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;
const INVITED_LINE = `${INVITED}=1; Max-Age=120; Path=/; HttpOnly; Secure; SameSite=Lax`;
const NO_REMEMBERED_LINE = `${REMEMBERED}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;
const REMEMBERED_LINE = `${REMEMBERED}=${LINK_TOKEN}; Max-Age=3600; Path=/; HttpOnly; Secure; SameSite=Lax`;

const SESSION_ID = "/api/auth/session";
const LANDED = "/api/auth/session/landed";
const STATE = "/api/instance/state";
const MAINTENANCE = "/api/maintenance";
const BEGIN = "/api/invitations/begin";
const REDEEM = "/api/invitations/redeem";
const VIEW = "/api/auth/approve/view";
const SENDERS = "/api/settings/mail-relay/senders";
const NOTES = "/api/release-notes";

let router;
let errors;
let setKeyStateForTests;
let csrf;
let cookieJar;
beforeAll(async () => {
  /* One first import at a time: several started together can load a real module where its stand-in belongs. */
  const { createRouter } = await engineHttp("router");
  router = createRouter((await engineHttp("routes")).routes);
  ({ cookieJar } = await engineHttp("cookies"));
  ({ setKeyStateForTests } = await import("../../src/server/key-state"));
  errors = { ...(await import("../../src/lib/errors")), ...(await import("../../src/lib/auth/errors")) };
  const { createCsrfToken } = await import("../../src/lib/auth/crypto");
  csrf = { "x-csrf-token": createCsrfToken(SESSION_TOKEN, config(true).sessionSecret) };
}, COLD_IMPORT_TIMEOUT_MS);

const notSignedIn = () => new errors.AuthError("session_required", "Sign in to continue", 401);
beforeEach(() => {
  setKeyStateForTests(USABLE);
  for (const mock of [mocks.getAuthConfig, ...Object.values(mocks.log), ...Object.values(mocks.groups).flatMap((group) => Object.values(group))]) mock.mockReset();
  mocks.getAuthConfig.mockReturnValue(config(true));
  mocks.getDb.mockImplementation(() => { throw new Error("the database was reached"); });
  mocks.readSession.mockResolvedValue(signedIn);
  mocks.requireSession.mockResolvedValue(signedIn);
  mocks.hasOnwardHousehold.mockResolvedValue(false);
  mocks.listVisibleHouseholds.mockResolvedValue([{ id: "h1", name: "Harlow", requested: false }]);
  mocks.readEffectiveMaintenance.mockResolvedValue({ effectivelyActive: false, expectedEndAt: null });
  mocks.readMaintenanceState.mockResolvedValue({ effectivelyActive: false, openWindow: null, expectedEndAt: null });
  mocks.readPublicContactAddress.mockResolvedValue(null);
  mocks.documentReadingEnabled.mockReturnValue(false);
  mocks.listSenderAddresses.mockResolvedValue([]);
  /* As the engine answers a token nobody was sent, the empty one included. */
  mocks.inspectInvitation.mockImplementation(async (token) => (token === LINK_TOKEN ? { state: "open", inviterName: "Sam" } : { state: "unknown", inviterName: null }));
  mocks.redeemInvitation.mockImplementation(async (token) => (token === LINK_TOKEN
    ? { state: "joined", inviterName: "Sam", householdId: "h1", householdName: "Harlow HQ" }
    : { state: "unknown", inviterName: null, householdId: null, householdName: null }));
  mocks.readSignInApproval.mockResolvedValue(null);
});
const signedOut = () => {
  mocks.readSession.mockResolvedValue(null);
  mocks.requireSession.mockImplementation(async () => { throw notSignedIn(); });
};
const maintenanceOn = () => mocks.assertOutsideMaintenance.mockImplementation(async () => { throw new errors.MaintenanceActiveError(new Date(Date.now() + 3_600_000)); });

/** A request as a browser on Orbit's own page sends it, through the router. `text` is a body sent as it is, labelled JSON. */
async function send(path, { method = "GET", json, text, headers = {}, cookies = {} } = {}) {
  const cookie = Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join("; ");
  const all = { origin: APP, ...(cookie ? { cookie } : {}), ...(text === undefined ? {} : { "content-type": "application/json" }), ...headers };
  for (const name of Object.keys(all)) if (all[name] === undefined) delete all[name];
  const response = await router.handle(ask(path, { method, json, headers: all, ...(text === undefined ? {} : { body: text }) }), context());
  expect(response, `the engine has no route for ${path}`).not.toBeNull();
  return response;
}
const post = (path, json, rest = {}) => send(path, { method: "POST", json, ...rest });
const redeem = (body = { token: LINK_TOKEN }, { headers = {}, ...rest } = {}) => post(REDEEM, body, { headers: { ...csrf, ...headers }, ...rest });

const linesOf = (response) => response.headers.getSetCookie();
async function expectAnswer(response, body, lines = []) {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual(body);
  expect(linesOf(response)).toEqual(lines);
}
async function expectEmpty(response, lines) {
  expect(response.status).toBe(204);
  expect(await response.text()).toBe("");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(linesOf(response)).toEqual(lines);
}
/** A refusal: the code, `no-store`, and no cookie set or cleared. */
async function expectRefused(response, status, code) {
  expect(response.status).toBe(status);
  const { error } = await response.json();
  expect(typeof error === "string" ? error : error.code).toBe(code);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(linesOf(response)).toEqual([]);
}
/** Everything the server wrote to its log, as text. */
const logged = () => JSON.stringify(Object.values(mocks.log).flatMap((mock) => mock.mock.calls));

describe("GET /api/auth/session no longer uses up the invited landing (#1326 slice 6a)", () => {
  const read = async (cookies) => {
    const response = await send(SESSION_ID, { cookies });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(linesOf(response), "the read sets no cookie").toEqual([]);
    return response.json();
  };

  it("two reads in a row with the cookie both say justJoined, name the households, and set nothing", async () => {
    mocks.readSession.mockResolvedValue(atHome);
    for (const which of ["first", "second"]) {
      const body = await read(HERE);
      expect(body.justJoined, `the ${which} read`).toBe(true);
      expect(body.visibleHouseholds, `the ${which} read`).toEqual([{ id: "h1", name: "Harlow", requested: false }]);
    }
  });

  it.each([
    ["there is no cookie", atHome, {}],
    ["no household is active", signedIn, HERE],
  ])("answers neither field, and still sets nothing, when %s", async (_what, session, cookies) => {
    mocks.readSession.mockResolvedValue(session);
    const body = await read(cookies);
    expect(body.authenticated).toBe(true);
    expect(body).not.toHaveProperty("justJoined");
    expect(body).not.toHaveProperty("visibleHouseholds");
    expect(mocks.listVisibleHouseholds).not.toHaveBeenCalled();
  });

  it("signed out it is the same 401 as ever, cookie or not: no new field, nothing set", async () => {
    signedOut();
    const response = await send(SESSION_ID, { cookies: HERE });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ authenticated: false });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(linesOf(response)).toEqual([]);
    expect(mocks.hasOnwardHousehold).not.toHaveBeenCalled();
  });
});

describe("hasHousehold on the session answer (#1326 slice 6a)", () => {
  const read = async () => {
    const response = await send(SESSION_ID);
    expect(response.status).toBe(200);
    return response.json();
  };

  it("is true with a household active, and nothing is asked", async () => {
    mocks.readSession.mockResolvedValue(atHome);
    expect((await read()).hasHousehold).toBe(true);
    expect(mocks.hasOnwardHousehold).not.toHaveBeenCalled();
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it.each([
    ["a member", false, true],
    ["nobody's member", false, false],
    ["an administrator, a household on the instance", true, true],
    ["an administrator, no household on the instance", true, false],
  ])("with none active it is what the engine answers for this user: %s", async (_who, isInstanceAdmin, answer) => {
    mocks.readSession.mockResolvedValue({ ...signedIn, user: { ...signedIn.user, isInstanceAdmin } });
    /* Only the right question gets the true answer. */
    mocks.hasOnwardHousehold.mockImplementation(async (userId, admin) => answer && userId === "u1" && admin === isInstanceAdmin);
    expect((await read()).hasHousehold).toBe(answer);
  });

  it("is null when the question fails, which is not \"no household\", and the rest of the answer stands", async () => {
    mocks.hasOnwardHousehold.mockRejectedValue(new Error("the database is away"));
    const body = await read();
    expect(body.hasHousehold).toBeNull();
    expect(body).toMatchObject({ authenticated: true, user: { id: "u1" }, activeHouseholdId: null, csrfToken: csrf["x-csrf-token"], limits: {}, retention: {} });
  });
});

describe("POST /api/auth/session/landed (#1326 slice 6a)", () => {
  const land = (rest = {}) => send(LANDED, { method: "POST", headers: { ...csrf, ...rest.headers }, cookies: rest.cookies ?? HERE });

  it("clears the cookie, whole and as it was set, and answers 204 with nothing in it", async () => {
    await expectEmpty(await land(), [NO_INVITED_LINE]);
  });

  it("on plain HTTP clears the cookie of that name, without Secure", async () => {
    mocks.getAuthConfig.mockReturnValue(config(false));
    await expectEmpty(await land({ cookies: { "orbit-invited": "1" } }), ["orbit-invited=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax"]);
  });

  it("answers 204 without the cookie too: a second press, or one that lapsed", async () => {
    const response = await land({ cookies: {} });
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(linesOf(response).filter((line) => line !== NO_INVITED_LINE), "at most the clearing line").toEqual([]);
  });

  it("is refused without the CSRF token, or with another one, and the cookie stays", async () => {
    await expectRefused(await send(LANDED, { method: "POST", cookies: HERE }), 403, "csrf_failed");
    await expectRefused(await land({ headers: { "x-csrf-token": "another" } }), 403, "csrf_failed");
  });

  it("is refused from another site, token or not, and the cookie stays", async () => {
    await expectRefused(await land({ headers: { origin: "https://elsewhere.example" } }), 403, "csrf_failed");
  });

  it("is refused without a session, and the cookie stays", async () => {
    signedOut();
    await expectRefused(await land(), 401, "session_required");
  });

  it("is refused in maintenance, and the cookie stays", async () => {
    maintenanceOn();
    await expectRefused(await land(), 503, "maintenance_active");
  });

  it("answers a GET 405: following a link never uses the landing up", async () => {
    const response = await send(LANDED, { cookies: HERE });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    expect(linesOf(response)).toEqual([]);
  });
});

describe("GET /api/instance/state (#1326 slice 6a)", () => {
  const END = new Date("2026-12-24T18:00:00.000Z");

  it("answers a usable key, no maintenance and no reading, to somebody signed out", async () => {
    signedOut();
    await expectAnswer(await send(STATE), { key: "usable", maintenance: { active: false, expectedEndAt: null }, documentReading: false });
  });

  it.each([
    ["with an expected end", END, END.toISOString()],
    ["with none", null, null],
  ])("answers in maintenance, %s, and lets nobody be stopped by it", async (_what, expectedEndAt, answered) => {
    signedOut();
    maintenanceOn();
    mocks.readEffectiveMaintenance.mockResolvedValue({ effectivelyActive: true, expectedEndAt });
    await expectAnswer(await send(STATE), { key: "usable", maintenance: { active: true, expectedEndAt: answered }, documentReading: false });
  });

  it("says when this instance reads documents", async () => {
    mocks.documentReadingEnabled.mockReturnValue(true);
    expect((await (await send(STATE)).json()).documentReading).toBe(true);
  });

  it("says it reads none when the configuration cannot be read", async () => {
    mocks.documentReadingEnabled.mockImplementation(() => { throw new Error("the configuration is not readable"); });
    await expectAnswer(await send(STATE), { key: "usable", maintenance: { active: false, expectedEndAt: null }, documentReading: false });
  });

  it.each([["unusable", UNUSABLE], ["one with no verdict yet", null]])("with a key that is %s says so, names no maintenance, and reads no database", async (_what, verdict) => {
    signedOut();
    setKeyStateForTests(verdict);
    mocks.documentReadingEnabled.mockReturnValue(true);
    await expectAnswer(await send(STATE), { key: "unusable", maintenance: null, documentReading: true });
    expect(mocks.readEffectiveMaintenance).not.toHaveBeenCalled();
    expect(mocks.readMaintenanceState).not.toHaveBeenCalled();
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("answers no maintenance when it cannot be read, and logs the hook's own line once", async () => {
    mocks.readEffectiveMaintenance.mockRejectedValue(new Error("the database is away"));
    await expectAnswer(await send(STATE), { key: "usable", maintenance: { active: false, expectedEndAt: null }, documentReading: false });
    expect(mocks.log.warn.mock.calls).toEqual([[{
      event: "application.error", state: "degraded", reason: "unexpected_failure", action: "check_database", impact: "application_degraded",
    }]]);
  });
});

describe("GET /api/maintenance (#1326 slice 6a)", () => {
  const at = (iso) => new Date(iso);
  const update = (id, kind, body, iso) => ({ id, windowId: "w1", kind, body, publishedAt: at(iso), createdAt: at(iso), editedAt: null });
  /** The administrator's whole view, of which a stranger may see the timeline and the expected end. */
  const OPEN = {
    id: 1, active: true, currentWindowId: "w1", version: 7, updatedAt: at("2026-09-04T21:48:00.000Z"), effectivelyActive: true,
    expectedEndAt: at("2026-09-04T22:00:00.000Z"),
    openWindow: {
      id: "w1", status: "active", scheduledStartAt: at("2026-09-04T21:00:00.000Z"), expectedEndAt: at("2026-09-04T22:30:00.000Z"),
      startedAt: at("2026-09-04T21:00:00.000Z"), endedAt: null, createdBy: "u-admin", createdAt: at("2026-09-04T20:00:00.000Z"), updatedAt: at("2026-09-04T21:48:00.000Z"),
      updates: [
        update("e1", "started", "We are moving Orbit to new storage.", "2026-09-04T21:00:00.000Z"),
        update("e2", "update", "About halfway.", "2026-09-04T21:25:00.000Z"),
      ],
    },
    scheduledWindows: [{ id: "should-not-cross" }],
  };
  const ENTRIES = [
    { id: "e2", kind: "update", body: "About halfway.", publishedAt: "2026-09-04T21:25:00.000Z" },
    { id: "e1", kind: "started", body: "We are moving Orbit to new storage.", publishedAt: "2026-09-04T21:00:00.000Z" },
  ];

  it("in a window answers its timeline newest first and the window's own end, and nothing else, signed out", async () => {
    signedOut();
    maintenanceOn();
    mocks.readMaintenanceState.mockResolvedValue(OPEN);
    await expectAnswer(await send(MAINTENANCE), { kind: "window", entries: ENTRIES, expectedEndAt: "2026-09-04T22:30:00.000Z" });
  });

  it.each([
    ["the state's end when the window has none", { ...OPEN, openWindow: { ...OPEN.openWindow, expectedEndAt: null } }, ENTRIES, "2026-09-04T22:00:00.000Z"],
    ["no end when neither has one", { ...OPEN, expectedEndAt: null, openWindow: { ...OPEN.openWindow, expectedEndAt: null } }, ENTRIES, null],
    ["no entries when no window is open", { ...OPEN, openWindow: null }, [], "2026-09-04T22:00:00.000Z"],
  ])("answers %s", async (_what, state, entries, expectedEndAt) => {
    mocks.readMaintenanceState.mockResolvedValue(state);
    await expectAnswer(await send(MAINTENANCE), { kind: "window", entries, expectedEndAt });
  });

  it("answers none outside a window, and names no scheduled one", async () => {
    signedOut();
    mocks.readMaintenanceState.mockResolvedValue({ ...OPEN, active: false, effectivelyActive: false, openWindow: null });
    await expectAnswer(await send(MAINTENANCE), { kind: "none" });
  });

  it("a read that fails is an error, never `none`, which would send the reader home into a closed instance", async () => {
    mocks.readMaintenanceState.mockRejectedValue(new Error("the database is away"));
    const response = await send(MAINTENANCE);
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).not.toContain("none");
    expect(text).not.toContain("the database is away");
  });

  it.each([["unusable", UNUSABLE], ["one with no verdict yet", null]])("with a key that is %s that is the answer, even in a window, with the public address", async (_what, verdict) => {
    signedOut();
    maintenanceOn();
    setKeyStateForTests(verdict);
    mocks.readMaintenanceState.mockResolvedValue(OPEN);
    mocks.readPublicContactAddress.mockResolvedValue("help@orbit.example");
    await expectAnswer(await send(MAINTENANCE), { kind: "key", contactAddress: "help@orbit.example" });
    expect(mocks.readMaintenanceState).not.toHaveBeenCalled();
  });

  it("answers no address when none is set, and when it cannot be read", async () => {
    setKeyStateForTests(UNUSABLE);
    await expectAnswer(await send(MAINTENANCE), { kind: "key", contactAddress: null });
    mocks.readPublicContactAddress.mockRejectedValue(new Error("the database is away"));
    await expectAnswer(await send(MAINTENANCE), { kind: "key", contactAddress: null });
  });
});

/** What `/invite/[token]` answers and sets today, for the same token, session and engine answer. */
async function invitePage(token, { cookies = {}, secure = true } = {}) {
  const { load } = await import("../../web/src/routes/invite/[token]/+page.server.js");
  mocks.getAuthConfig.mockReturnValue(config(secure));
  const jar = cookieJar(new Headers({ cookie: Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join("; ") }));
  let data = null;
  try {
    data = await load(withEngine({ url: new URL(`${APP}/invite/${token}`), params: { token }, cookies: jar }));
  } catch (thrown) {
    expect(thrown.status, String(thrown)).toBe(303);
  }
  return { data, lines: jar.setCookieHeaders() };
}

/** Bodies that hold no token: each counts as an empty one. */
const NO_TOKEN = [
  ["malformed JSON", { text: "{" }],
  ["an empty body", { text: "" }],
  ["null", { text: "null" }],
  ["a list", { text: "[]" }],
  ["a bare string", { text: JSON.stringify(LINK_TOKEN) }],
  ["no token", { json: {} }],
  ["a number for a token", { json: { token: 7 } }],
  ["a list holding the token", { json: { token: [LINK_TOKEN] } }],
  ["null for a token", { json: { token: null } }],
];
const FOREIGN = [
  ["another site's Origin", { origin: "https://elsewhere.example" }],
  ["no Origin", { origin: undefined }],
  ["another site by its fetch metadata", { "sec-fetch-site": "cross-site" }],
];

describe("POST /api/invitations/begin (#1326 slice 6a)", () => {
  beforeEach(signedOut);

  it("an open invitation is remembered in the cookie, whole, as the page writes it today", async () => {
    await expectAnswer(await post(BEGIN, { token: LINK_TOKEN }), { state: "open", inviterName: "Sam" }, [REMEMBERED_LINE]);
    expect((await invitePage(LINK_TOKEN)).lines).toEqual([REMEMBERED_LINE]);
  });

  it("on plain HTTP writes the same line as the page too", async () => {
    mocks.getAuthConfig.mockReturnValue(config(false));
    const lines = linesOf(await post(BEGIN, { token: LINK_TOKEN }));
    expect(lines).toEqual([`orbit-invite=${LINK_TOKEN}; Max-Age=3600; Path=/; HttpOnly; SameSite=Lax`]);
    expect((await invitePage(LINK_TOKEN, { secure: false })).lines).toEqual(lines);
  });

  it.each([
    ["used", "Sam"], ["expired", "Sam"], ["withdrawn", null], ["unknown", null],
  ])("%s: answers what the engine says, sets nothing, as the page does", async (state, inviterName) => {
    mocks.inspectInvitation.mockResolvedValue({ state, inviterName });
    await expectAnswer(await post(BEGIN, { token: LINK_TOKEN }), { state, inviterName });
    expect(await invitePage(LINK_TOKEN)).toEqual({ data: { state, inviterName }, lines: [] });
  });

  it.each(NO_TOKEN)("%s is an unknown invitation: 200, and nothing remembered", async (_what, body) => {
    await expectAnswer(await send(BEGIN, { method: "POST", ...body }), { state: "unknown", inviterName: null });
  });

  it.each(FOREIGN)("%s is refused before the invitation is looked at", async (_what, headers) => {
    await expectRefused(await post(BEGIN, { token: LINK_TOKEN }, { headers }), 403, "csrf_failed");
    expect(mocks.inspectInvitation).not.toHaveBeenCalled();
  });

  it("never redeems, whoever is signed in", async () => {
    mocks.readSession.mockResolvedValue(signedIn);
    mocks.requireSession.mockResolvedValue(signedIn);
    await post(BEGIN, { token: LINK_TOKEN });
    expect(mocks.redeemInvitation).not.toHaveBeenCalled();
  });
});

describe("POST /api/invitations/redeem (#1326 slice 6a)", () => {
  const COOKIES = { [REMEMBERED]: LINK_TOKEN };
  const outcome = (state) => ({ state, inviterName: "Sam", householdId: "h1", householdName: "Harlow HQ" });

  it.each(["joined", "already_member"])("%s: spends the remembered invitation, then marks the landing, as the page does", async (state) => {
    mocks.redeemInvitation.mockResolvedValue(outcome(state));
    await expectAnswer(await redeem(undefined, { cookies: COOKIES }), { state, inviterName: "Sam" }, [NO_REMEMBERED_LINE, INVITED_LINE]);
    expect((await invitePage(LINK_TOKEN, { cookies: COOKIES })).lines).toEqual([NO_REMEMBERED_LINE, INVITED_LINE]);
  });

  it("on plain HTTP writes the same lines as the page too", async () => {
    mocks.getAuthConfig.mockReturnValue(config(false));
    const lines = linesOf(await redeem());
    expect(lines).toEqual(["orbit-invite=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax", "orbit-invited=1; Max-Age=120; Path=/; HttpOnly; SameSite=Lax"]);
    expect((await invitePage(LINK_TOKEN, { secure: false })).lines).toEqual(lines);
  });

  it.each(["used", "expired", "withdrawn", "unknown", "mismatch", "open"])("%s: answers it, never the household, spends the remembered invitation and marks no landing", async (state) => {
    mocks.redeemInvitation.mockResolvedValue(outcome(state));
    await expectAnswer(await redeem(undefined, { cookies: COOKIES }), { state, inviterName: "Sam" }, [NO_REMEMBERED_LINE]);
    expect(await invitePage(LINK_TOKEN, { cookies: COOKIES })).toEqual({ data: { state, inviterName: "Sam" }, lines: [NO_REMEMBERED_LINE] });
  });

  it("redeems for the person and the session that are signed in, whatever the body says", async () => {
    let asked;
    mocks.redeemInvitation.mockImplementation(async (...args) => { asked = args; return outcome("joined"); });
    await redeem({ token: LINK_TOKEN, userId: "u2", email: "other@example.test", sessionId: "s2" });
    expect(asked).toEqual([LINK_TOKEN, { userId: "u1", email: "ned@harlow.example", sessionId: "s1" }]);
  });

  it("spends the remembered invitation when the redemption itself fails, so no later sign-in tries it again", async () => {
    mocks.redeemInvitation.mockRejectedValue(new Error("the database is away"));
    const response = await redeem(undefined, { cookies: COOKIES });
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(linesOf(response)).toEqual([NO_REMEMBERED_LINE]);
    expect(await response.text()).not.toContain(LINK_TOKEN);
    expect(logged()).not.toContain(LINK_TOKEN);
  });

  it.each(NO_TOKEN)("%s is an unknown invitation: 200, and only the remembered one is spent", async (_what, body) => {
    await expectAnswer(await send(REDEEM, { method: "POST", headers: csrf, ...body }), { state: "unknown", inviterName: null }, [NO_REMEMBERED_LINE]);
  });

  it.each([
    ["without a session", 401, "session_required", signedOut, {}],
    ["without the CSRF token", 403, "csrf_failed", () => {}, { "x-csrf-token": undefined }],
    ["with another CSRF token", 403, "csrf_failed", () => {}, { "x-csrf-token": "another" }],
    ["from another site", 403, "csrf_failed", () => {}, { origin: "https://elsewhere.example" }],
    ["in maintenance", 503, "maintenance_active", () => maintenanceOn(), {}],
  ])("is refused %s: nothing redeemed, no cookie touched", async (_what, status, code, given, headers) => {
    given();
    await expectRefused(await redeem(undefined, { headers, cookies: COOKIES }), status, code);
    expect(mocks.redeemInvitation).not.toHaveBeenCalled();
  });
});

describe("POST /api/auth/approve/view (#1326 slice 6a)", () => {
  beforeEach(signedOut);
  const WAITING = {
    instance: "orbit.example", device: "Firefox on Linux", where: "192.0.2.7",
    requestedAt: new Date("2026-09-18T09:05:00.000Z"), expiresAt: new Date("2026-09-18T09:20:00.000Z"),
  };

  it.each(["open", "approved", "denied", "lapsed"])("%s: answers the request in the words of the mail, as the page does today, and sets nothing", async (state) => {
    mocks.readSignInApproval.mockImplementation(async (token) => (token === LINK_TOKEN ? { ...WAITING, state } : null));
    const request = { instance: "orbit.example", device: "Firefox on Linux", where: "192.0.2.7", requestedAt: "18 Sep 2026 at 09:05 UTC", expiresAt: "18 Sep 2026 at 09:20 UTC", state };
    await expectAnswer(await post(VIEW, { token: LINK_TOKEN }), { request });
    const { load } = await import("../../web/src/routes/approve/[token]/+page.server.js");
    expect((await load(withEngine({ url: new URL(`${APP}/approve/${LINK_TOKEN}`), params: { token: LINK_TOKEN } }))).request).toEqual(request);
  });

  it("carries no field the page does not show, whatever the engine hands it", async () => {
    mocks.readSignInApproval.mockResolvedValue({ ...WAITING, state: "open", userId: "u1", email: "ned@harlow.example" });
    const { request } = await (await post(VIEW, { token: LINK_TOKEN })).json();
    expect(Object.keys(request).sort()).toEqual(["device", "expiresAt", "instance", "requestedAt", "state", "where"]);
  });

  it("a token nobody was sent is null", async () => {
    await expectAnswer(await post(VIEW, { token: "not-one" }), { request: null });
  });

  it.each(NO_TOKEN)("%s is an unknown request: 200 and null", async (_what, body) => {
    mocks.readSignInApproval.mockImplementation(async (token) => (token === "" ? null : { ...WAITING, state: "open" }));
    await expectAnswer(await send(VIEW, { method: "POST", ...body }), { request: null });
  });

  it.each(FOREIGN)("%s is refused before the request is read", async (_what, headers) => {
    await expectRefused(await post(VIEW, { token: LINK_TOKEN }, { headers }), 403, "csrf_failed");
    expect(mocks.readSignInApproval).not.toHaveBeenCalled();
  });
});

describe("the three that take a token (#1326 slice 6a)", () => {
  const CALLS = { [BEGIN]: () => post(BEGIN, { token: LINK_TOKEN }), [REDEEM]: () => redeem(), [VIEW]: () => post(VIEW, { token: LINK_TOKEN }) };

  it.each(Object.keys(CALLS))("%s with an unusable key answers 503 before anything is looked at, and is not logged as a refused sign-in", async (id) => {
    setKeyStateForTests(UNUSABLE);
    maintenanceOn();
    await expectRefused(await CALLS[id](), 503, "encryption_key_unavailable");
    for (const mock of [mocks.readSession, mocks.requireSession, mocks.inspectInvitation, mocks.redeemInvitation, mocks.readSignInApproval]) expect(mock).not.toHaveBeenCalled();
    expect(mocks.log.warn.mock.calls.filter(([line]) => line.event === "encryption.key")).toEqual([]);
  });

  it.each(Object.keys(CALLS))("%s logs no token, answered or failed", async (id) => {
    expect((await CALLS[id]()).status).toBe(200);
    for (const mock of [mocks.inspectInvitation, mocks.redeemInvitation, mocks.readSignInApproval]) mock.mockRejectedValue(new Error("the database is away"));
    const failed = await CALLS[id]();
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(failed.headers.get("cache-control")).toBe("no-store");
    expect(await failed.text()).not.toContain(LINK_TOKEN);
    expect(logged()).not.toContain(LINK_TOKEN);
  });

  it.each(Object.keys(CALLS))("%s answers a GET 405: a scanner that follows a link does nothing", async (id) => {
    const response = await send(`${id}?token=${LINK_TOKEN}`, { headers: csrf });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    expect(linesOf(response)).toEqual([]);
    for (const mock of [mocks.inspectInvitation, mocks.redeemInvitation, mocks.readSignInApproval]) expect(mock).not.toHaveBeenCalled();
  });
});

describe("GET /api/settings/mail-relay/senders (#1326 slice 6a, note 92638)", () => {
  const view = (id, more = {}) => ({
    id, address: `${id}@example.test`, source: "manual", verified: false, verificationPending: true, expiresAt: "2026-12-25T09:00:00.000Z", lastForwardSigned: null, daysLeft: 14, heldMail: 0, ...more,
  });

  it("answers the member's own rows, in the shape and order the POST answers, with no token, and no ETag", async () => {
    const mine = [view("first", { source: "account", verified: true, verificationPending: false, expiresAt: null, daysLeft: null }), view("second")];
    /* A user id in the query must change nothing: only u1's question has rows. */
    mocks.listSenderAddresses.mockImplementation(async (userId) => (userId === "u1" ? mine : [view("somebody-elses")]));
    const response = await send(`${SENDERS}?userId=u2&user=u2`);
    expect(response.headers.get("etag")).toBeNull();
    const { relaySendersOf } = await import("../../src/server/mail-in/relay-settings");
    await expectAnswer(response, { senders: relaySendersOf(mine) });
    expect(relaySendersOf(mine).map(({ id }) => id)).toEqual(["first", "second"]);
  });

  it("answers an empty list 200", async () => {
    await expectAnswer(await send(SENDERS), { senders: [] });
  });

  it("shows a row whose address is damaged by its id, and leaves out one that is only locked for now, as the POST does", async () => {
    mocks.listSenderAddresses.mockResolvedValue([
      view("damaged", { address: null, metadataStatus: { address: "metadata_integrity_failed" } }),
      view("locked", { address: null, metadataStatus: { address: "metadata_locked" } }),
    ]);
    const { senders } = await (await send(SENDERS)).json();
    expect(senders.map(({ id, address, metadataStatus }) => [id, address, metadataStatus])).toEqual([["damaged", null, { address: "metadata_integrity_failed" }]]);
  });

  it.each([
    ["signed out", 401, "session_required", signedOut],
    ["in maintenance", 503, "maintenance_active", () => maintenanceOn()],
    ["with an unusable key", 503, "encryption_key_unavailable", () => setKeyStateForTests(UNUSABLE)],
  ])("is refused %s, no-store, and nothing is read", async (_what, status, code, given) => {
    given();
    await expectRefused(await send(SENDERS), status, code);
    expect(mocks.listSenderAddresses).not.toHaveBeenCalled();
  });

  it("names GET, POST and HEAD to a method it has not got", async () => {
    const response = await send(SENDERS, { method: "PUT", json: {} });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, POST, HEAD");
  });
});

describe("GET /api/release-notes (#1326 slice 6a)", () => {
  const ANSWER = { version: "v9.9.9", releases: [{ version: "v9.9.9", forEveryone: [{ lead: "E9", text: "E9 text." }] }, { version: "v0.0.1", forEveryone: [{ lead: "E1", text: "E1 text." }] }] };
  afterEach(() => { vi.unstubAllEnvs(); });

  it("answers what the engine reads for the session's own user and the running version, whatever the query says, with no ETag", async () => {
    vi.stubEnv("ORBIT_VERSION", "v9.9.9");
    mocks.readReleaseNotes.mockResolvedValue(ANSWER);
    const response = await send(`${NOTES}?userId=u2&runningVersion=v0.0.1`);
    expect(response.headers.get("etag")).toBeNull();
    await expectAnswer(response, ANSWER);
    expect(mocks.readReleaseNotes.mock.calls).toEqual([["u1", { runningVersion: "v9.9.9" }]]);
    expect(mocks.readWhatsNew, "the what's-new read stores a version").not.toHaveBeenCalled();
  });

  it("passes no version on a build that has none, and still answers", async () => {
    vi.stubEnv("ORBIT_VERSION", undefined);
    mocks.readReleaseNotes.mockResolvedValue({ ...ANSWER, version: null });
    await expectAnswer(await send(NOTES), { ...ANSWER, version: null });
    expect(mocks.readReleaseNotes.mock.calls[0][1].runningVersion ?? null).toBeNull();
  });

  it.each([
    ["signed out", 401, "session_required", signedOut],
    ["in maintenance", 503, "maintenance_active", () => maintenanceOn()],
    ["with an unusable key", 503, "encryption_key_unavailable", () => setKeyStateForTests(UNUSABLE)],
  ])("is refused %s, no-store, and nothing is read", async (_what, status, code, given) => {
    given();
    await expectRefused(await send(NOTES), status, code);
    expect(mocks.readReleaseNotes).not.toHaveBeenCalled();
  });

  it("a failed read is an error answer that does not carry the error's text", async () => {
    mocks.readReleaseNotes.mockRejectedValue(new Error("no route to database-host.example"));
    const response = await send(NOTES);
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).not.toContain("database-host");
  });
});
