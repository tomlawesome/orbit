import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ask, context, countedBody, engineHttp } from "../support/engine-http.mjs";

/*
 * #2172 step 8, section A (A1 to A5): `POST /api/auth/local/setup/view`, the
 * read-only check of a setup, recovery or reset link that the link's page asks
 * before it draws a form. Written from the specification alone, through the
 * engine's own router and table.
 *
 * Real: the router, the table, the wrapper, the key gate, the error envelope,
 * the origin check, the body limit. Stood in for: whatever asks the database
 * (`setupTokenOwner` answers as the real one does: an account id for a live
 * link, `setup_token_invalid` for a dead one). The same route against real
 * rows is in tests/integration/setup-link-view-2172.test.ts.
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;
const MIB = 1024 * 1024;

const mocks = vi.hoisted(() => {
  const by = {
    session: ["readSession", "requireSession", "createSession", "deleteSessionToken"],
    password: ["hashNewPassword"],
    credentials: ["setupTokenOwner", "consumeSetupToken", "assertNotRefusedPassword"],
    maintenance: ["assertOutsideMaintenance"],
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
vi.mock("orbit/lib/auth/password", async (original) => ({ ...(await original()), ...mocks.groups.password }));
vi.mock("orbit/server/local-credentials", async (original) => ({ ...(await original()), ...mocks.groups.credentials }));
vi.mock("orbit/server/maintenance", async (original) => ({ ...(await original()), ...mocks.groups.maintenance }));
vi.mock("orbit/db", async (original) => ({ ...(await original()), ...mocks.groups.db }));
vi.mock("orbit/lib/env", async (original) => ({ ...(await original()), getAuthConfig: mocks.getAuthConfig }));
vi.mock("orbit/lib/logger", async (original) => ({ ...(await original()), log: mocks.log }));

const APP = "https://orbit.example";
const VIEW = "/api/auth/local/setup/view";
const TOKEN = "placeholder-setup-token-2172-view";
const CONFIG = {
  appUrl: new URL(APP),
  sessionSecret: "placeholder-placeholder-placeholder-placeholder",
  sessionTtlSeconds: 3600,
  secureCookies: true,
  oidc: null,
};
const USABLE = { verdict: "usable", heldKeyId: "a".repeat(24) };
const UNUSABLE = { verdict: "unusable", reason: "mismatch", heldKeyId: "a".repeat(24), storedKeyId: "b".repeat(24) };

let router;
let errors;
let setKeyStateForTests;
beforeAll(async () => {
  const { createRouter } = await engineHttp("router");
  router = createRouter((await engineHttp("routes")).routes);
  ({ setKeyStateForTests } = await import("../../src/server/key-state"));
  errors = { ...(await import("../../src/lib/errors")), ...(await import("../../src/lib/auth/errors")) };
}, COLD_IMPORT_TIMEOUT_MS);

const dead = () => new errors.AuthError("setup_token_invalid", "This setup link is no longer valid", 400);

beforeEach(() => {
  setKeyStateForTests(USABLE);
  for (const mock of [mocks.getAuthConfig, ...Object.values(mocks.log), ...Object.values(mocks.groups).flatMap((group) => Object.values(group))]) mock.mockReset();
  mocks.getAuthConfig.mockReturnValue(CONFIG);
  /* Nothing here may reach the database itself: a write would have to. */
  mocks.getDb.mockImplementation(() => { throw new Error("the database was reached"); });
  /* As the store answers: an account for the one live link, the one refusal for anything else, the empty token included. */
  mocks.setupTokenOwner.mockImplementation(async (token) => {
    if (token === TOKEN) return "u1";
    throw dead();
  });
  mocks.createSession.mockResolvedValue({ token: "a-session" });
  mocks.hashNewPassword.mockResolvedValue("a hash");
});

/** A request as a browser on Orbit's own page sends it, through the router. `text` is a body sent as it is, labelled JSON. */
async function send(path, { method = "GET", json, text, headers = {}, body } = {}) {
  const all = { origin: APP, ...(text === undefined && body === undefined ? {} : { "content-type": "application/json" }), ...headers };
  for (const name of Object.keys(all)) if (all[name] === undefined) delete all[name];
  const response = await router.handle(
    ask(path, { method, json, headers: all, ...(text === undefined ? {} : { body: text }), ...(body === undefined ? {} : { body }) }),
    context(),
  );
  expect(response, `the engine has no route for ${path}`).not.toBeNull();
  return response;
}
const view = (json = { token: TOKEN }, rest = {}) => send(VIEW, { method: "POST", json, ...rest });

/** Everything the server wrote to its log, as text. */
const logged = () => JSON.stringify(Object.values(mocks.log).flatMap((mock) => mock.mock.calls));

/** What a caller can see of an answer, all of it. */
async function seen(response) {
  return {
    status: response.status,
    body: await response.text(),
    headers: Object.fromEntries([...response.headers.entries()].filter(([name]) => name !== "date")),
    cookies: response.headers.getSetCookie(),
  };
}

const NO_TOKEN = [
  ["malformed JSON", { text: "{" }],
  ["an empty body", { text: "" }],
  ["null", { text: "null" }],
  ["a list", { text: "[]" }],
  ["a bare string", { text: JSON.stringify(TOKEN) }],
  ["no token", { json: {} }],
  ["an empty token", { json: { token: "" } }],
  ["a number for a token", { json: { token: 7 } }],
  ["a list holding the token", { json: { token: [TOKEN] } }],
  ["an object holding the token", { json: { token: { value: TOKEN } } }],
  ["null for a token", { json: { token: null } }],
];
const FOREIGN = [
  ["another site's Origin", { origin: "https://elsewhere.example" }],
  ["no Origin", { origin: undefined }],
  ["another site by its fetch metadata", { "sec-fetch-site": "cross-site" }],
];

describe("POST /api/auth/local/setup/view: what it answers (A1, A2)", () => {
  it("a live link is 200 {live:true}, uncached JSON, and nothing else is said", async () => {
    const response = await view();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toMatch(/^application\/json/u);
    expect(await response.json()).toEqual({ live: true });
    expect(mocks.setupTokenOwner).toHaveBeenCalledExactlyOnceWith(TOKEN);
  });

  it("a link the store calls setup_token_invalid is 200 {live:false}, not an error, and nothing else is said", async () => {
    const response = await view({ token: "a-token-nobody-was-sent" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toMatch(/^application\/json/u);
    expect(await response.json()).toEqual({ live: false });
  });

  it("a dead link says nothing a live one does not: same status, same header names and values, same body shape", async () => {
    const live = await seen(await view());
    const spent = await seen(await view({ token: "spent" }));
    expect(spent.status).toBe(live.status);
    expect(Object.keys(spent.headers).sort()).toEqual(Object.keys(live.headers).sort());
    for (const name of ["cache-control", "content-type"]) expect(spent.headers[name]).toBe(live.headers[name]);
    expect(Object.keys(JSON.parse(spent.body))).toEqual(Object.keys(JSON.parse(live.body)));
  });

  it.each(NO_TOKEN)("%s is a dead link: 200 {live:false}, the same as any other, and never a non-string handed to the store", async (_what, body) => {
    const response = await send(VIEW, { method: "POST", ...body });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ live: false });
    for (const [token] of mocks.setupTokenOwner.mock.calls) expect(typeof token).toBe("string");
  });

  it("answers every dead kind with the byte-identical answer", async () => {
    const answers = [];
    for (const [, body] of NO_TOKEN) answers.push(await seen(await send(VIEW, { method: "POST", ...body })));
    answers.push(await seen(await view({ token: "unknown" })));
    for (const answer of answers) expect(answer).toEqual(answers[0]);
  });

  it("a GET is 405 with Allow: POST, and the store is not asked: a scanner that follows a link does nothing", async () => {
    const response = await send(`${VIEW}?token=${TOKEN}`);
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    expect(mocks.setupTokenOwner).not.toHaveBeenCalled();
  });
});

describe("POST /api/auth/local/setup/view: a fault is not a dead link (A3)", () => {
  it("the database failing is a server error through the envelope, with no live field and no token in the answer", async () => {
    mocks.setupTokenOwner.mockRejectedValue(new Error("the database went away"));
    const response = await view();
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).not.toContain("live");
    expect(text).not.toContain(TOKEN);
    expect(JSON.parse(text).error).toBeDefined();
  });

  it("the verification gate being full is 429 too_many_attempts, as the envelope gives it, not {live:false}", async () => {
    mocks.setupTokenOwner.mockRejectedValue(new errors.AuthError("too_many_attempts", "Too many attempts", 429));
    const response = await view();
    expect(response.status).toBe(429);
    const { error } = await response.json();
    expect(typeof error === "string" ? error : error.code).toBe("too_many_attempts");
  });

  it("an AuthError of any other code is that error, not {live:false}", async () => {
    mocks.setupTokenOwner.mockRejectedValue(new errors.AuthError("sign_in_unavailable", "Sign-in is briefly unavailable", 503));
    const response = await view();
    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).not.toContain("live");
  });

  it("an unusable encryption key is 503 before the link is looked at, as the sibling token routes answer", async () => {
    setKeyStateForTests(UNUSABLE);
    const response = await view();
    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).not.toContain("live");
    expect(mocks.setupTokenOwner).not.toHaveBeenCalled();
  });
});

describe("POST /api/auth/local/setup/view: it changes nothing (A4)", () => {
  it.each([
    ["live", { token: TOKEN }],
    ["dead", { token: "dead" }],
  ])("a %s link sets no cookie, makes no session, spends nothing, counts no password attempt", async (_what, body) => {
    const response = await view(body);
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.deleteSessionToken).not.toHaveBeenCalled();
    expect(mocks.consumeSetupToken).not.toHaveBeenCalled();
    expect(mocks.assertNotRefusedPassword).not.toHaveBeenCalled();
    expect(mocks.hashNewPassword).not.toHaveBeenCalled();
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("a request that carries a session cookie leaves that session alone", async () => {
    const response = await view({ token: TOKEN }, { headers: { cookie: "__Host-orbit-session=this-browsers-own-session" } });
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(mocks.deleteSessionToken).not.toHaveBeenCalled();
  });

  it("two views of one live link ask the store twice and leave it live: the answer is the same both times", async () => {
    expect(await (await view()).json()).toEqual({ live: true });
    expect(await (await view()).json()).toEqual({ live: true });
    expect(mocks.setupTokenOwner).toHaveBeenCalledTimes(2);
    expect(mocks.consumeSetupToken).not.toHaveBeenCalled();
  });
});

describe("POST /api/auth/local/setup/view: signed out, same origin, bounded, and silent about the token (A5)", () => {
  it.each(FOREIGN)("%s is refused 403 csrf_failed before the link is looked at", async (_what, headers) => {
    const response = await view({ token: TOKEN }, { headers });
    expect(response.status).toBe(403);
    const { error } = await response.json();
    expect(typeof error === "string" ? error : error.code).toBe("csrf_failed");
    expect(mocks.setupTokenOwner).not.toHaveBeenCalled();
  });

  it("needs no session and no CSRF token: it answers with none", async () => {
    mocks.readSession.mockResolvedValue(null);
    mocks.requireSession.mockRejectedValue(new errors.AuthError("session_required", "Sign in to continue", 401));
    const response = await view();
    expect(response.status).toBe(200);
    expect(mocks.requireSession).not.toHaveBeenCalled();
  });

  it("a body that declares more than 1 MiB is refused 413 request_too_large, as every sibling route's is, and the store is not asked", async () => {
    const { stream } = countedBody(2 * MIB);
    const response = await send(VIEW, { method: "POST", body: stream, headers: { "content-length": String(2 * MIB) } });
    expect(response.status).toBe(413);
    const { error } = await response.json();
    expect(typeof error === "string" ? error : error.code).toBe("request_too_large");
    expect(mocks.setupTokenOwner).not.toHaveBeenCalled();
  });

  it.each([
    ["a live link", () => view()],
    ["a dead link", () => view({ token: "dead" })],
    ["a failed read", () => { mocks.setupTokenOwner.mockRejectedValue(new Error("the database went away")); return view(); }],
    ["a refusal", () => { mocks.setupTokenOwner.mockRejectedValue(new errors.AuthError("too_many_attempts", "Too many attempts", 429)); return view(); }],
  ])("%s writes the token to no log line and to no answer", async (_what, call) => {
    const response = await call();
    expect(await response.text()).not.toContain(TOKEN);
    expect(logged()).not.toContain(TOKEN);
  });
});
