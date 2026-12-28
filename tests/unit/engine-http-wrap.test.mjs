import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { until } from "../../scripts/test-wait.mjs";
import { ask, context, countedBody, engineHttp, route } from "../support/engine-http.mjs";

/*
 * #1326, ADR-0035 D and F: the engine's wrapper, run the way a request runs
 * it, through the router. The order is:
 * JSON-body guard, the harness, the key gate, then maintenance, session and
 * CSRF. The real key-state module is used, as in api-key-gate.test.mjs.
 */
const mocks = vi.hoisted(() => ({
  steps: [],
  assertOutsideMaintenance: vi.fn(),
  requireSession: vi.fn(),
  assertCsrf: vi.fn(),
  getAuthConfig: vi.fn(),
  readEffectiveUploadLimit: vi.fn(),
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));
vi.mock("orbit/server/maintenance", () => ({ assertOutsideMaintenance: mocks.assertOutsideMaintenance }));
vi.mock("orbit/server/upload-limit", () => ({ readEffectiveUploadLimit: mocks.readEffectiveUploadLimit }));
vi.mock("orbit/lib/auth/session", () => ({ requireSession: mocks.requireSession, assertCsrf: mocks.assertCsrf }));
vi.mock("orbit/lib/env", () => ({ getAuthConfig: mocks.getAuthConfig }));
vi.mock("orbit/lib/logger", async (importOriginal) => ({ ...(await importOriginal()), log: mocks.log }));

const COLD_IMPORT_TIMEOUT_MS = 30_000;
const MIB = 1_048_576;
const USABLE = { verdict: "usable", heldKeyId: "a".repeat(24) };
const UNUSABLE = { verdict: "unusable", reason: "mismatch", heldKeyId: "a".repeat(24), storedKeyId: "b".repeat(24) };
const session = { user: { id: "u1" } };
const config = { secureCookies: false };

let setKeyStateForTests;
let createRouter;
let api;
let read;
let write;

beforeEach(async () => {
  vi.resetModules();
  delete process.env.ORBIT_FIXTURES;
  mocks.steps.length = 0;
  for (const mock of [mocks.assertOutsideMaintenance, mocks.requireSession, mocks.assertCsrf, mocks.getAuthConfig, mocks.readEffectiveUploadLimit]) mock.mockReset();
  for (const mock of Object.values(mocks.log)) mock.mockReset();
  mocks.assertOutsideMaintenance.mockImplementation(async () => { mocks.steps.push("maintenance"); });
  mocks.requireSession.mockImplementation(async () => { mocks.steps.push("session"); return session; });
  mocks.assertCsrf.mockImplementation(() => { mocks.steps.push("csrf"); });
  mocks.getAuthConfig.mockReturnValue(config);
  mocks.readEffectiveUploadLimit.mockResolvedValue(50 * MIB);
  ({ setKeyStateForTests } = await import("../../src/server/key-state"));
  ({ createRouter } = await engineHttp("router"));
  ({ api, read, write } = await engineHttp("wrap"));
  setKeyStateForTests(USABLE);
}, COLD_IMPORT_TIMEOUT_MS);

afterEach(() => {
  setKeyStateForTests?.(undefined);
  delete process.env.ORBIT_FIXTURES;
});

const ok = () => Response.json({ from: "handler" });
const send = (id, module, request, over) => createRouter([route(id, module)]).handle(request, context(over));
const post = (json = {}, path = "/api/a") => ask(path, { json });

describe("the order", () => {
  it("write(): maintenance, session, CSRF, then the handler with that session", async () => {
    const handler = vi.fn(() => { mocks.steps.push("handler"); return ok(); });
    const request = post();
    expect((await send("/api/a", { POST: write(handler) }, request)).status).toBe(200);
    expect(mocks.steps).toEqual(["maintenance", "session", "csrf", "handler"]);
    const [event, given] = handler.mock.calls[0];
    expect(given).toBe(session);
    expect(event.route.id).toBe("/api/a");
    expect(mocks.requireSession).toHaveBeenCalledWith(event.cookies, config);
    expect(mocks.assertCsrf).toHaveBeenCalledWith(request.headers, session, config);
  });

  it("read(): maintenance and session, no CSRF", async () => {
    const handler = vi.fn(() => { mocks.steps.push("handler"); return ok(); });
    await send("/api/a", { GET: read(handler) }, ask("/api/a"));
    expect(mocks.steps).toEqual(["maintenance", "session", "handler"]);
    expect(handler.mock.calls[0][1]).toBe(session);
  });

  it("api(): none of them", async () => {
    expect((await send("/api/a", { GET: api(ok) }, ask("/api/a"))).status).toBe(200);
    expect(mocks.steps).toEqual([]);
  });

  it("the key gate comes before all three", async () => {
    setKeyStateForTests(UNUSABLE);
    for (const [wrapper, method] of [[api, "GET"], [read, "GET"], [write, "POST"]]) {
      const handler = vi.fn(ok);
      const answer = await send("/api/a", { [method]: wrapper(handler) }, ask("/api/a", { method }));
      expect(answer.status).toBe(503);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(await answer.json()).toEqual({ error: "encryption_key_unavailable" });
      expect(handler).not.toHaveBeenCalled();
    }
    expect(mocks.steps).toEqual([]);
  });

  it("no verdict yet is no usable key", async () => {
    setKeyStateForTests(undefined);
    expect((await send("/api/a", { GET: api(ok) }, ask("/api/a"))).status).toBe(503);
  });

  it("openWhileKeyUnusable lets that one route through", async () => {
    setKeyStateForTests(UNUSABLE);
    expect((await send("/api/a", { GET: api(ok, { openWhileKeyUnusable: true }) }, ask("/api/a"))).status).toBe(200);
  });

  it("the method and the body limit come before the key gate", async () => {
    setKeyStateForTests(UNUSABLE);
    const module = { POST: api(ok) };
    expect((await send("/api/a", module, ask("/api/a", { method: "PUT" }))).status).toBe(405);
    const large = ask("/api/a", { method: "POST", body: countedBody(2 * MIB).stream, headers: { "content-length": String(2 * MIB) } });
    expect((await send("/api/a", module, large)).status).toBe(413);
  });
});

describe("failures", () => {
  it("a body that is not JSON is the client's fault: 400 invalid_json", async () => {
    const POST = api(async ({ request }) => Response.json(await request.json()));
    const answer = await send("/api/a", { POST }, ask("/api/a", { method: "POST", body: "{nope", headers: { "content-type": "application/json" } }));
    expect(answer.status).toBe(400);
    expect(await answer.json()).toMatchObject({ error: { code: "invalid_json" } });
  });

  it("and the same for a body with no declared length, which the limit wrapped", async () => {
    const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("{nope")); controller.close(); } });
    const POST = api(async ({ request }) => Response.json(await request.json()));
    expect((await send("/api/a", { POST }, ask("/api/a", { method: "POST", body }))).status).toBe(400);
  });

  it("an over-limit body read by the handler is a 413 in the envelope, not a 500", async () => {
    const POST = api(async ({ request }) => Response.json((await request.arrayBuffer()).byteLength));
    const answer = await send("/api/a", { POST }, ask("/api/a", { method: "POST", body: countedBody(2 * MIB).stream }));
    expect(answer.status).toBe(413);
    expect(await answer.json()).toMatchObject({ error: { code: "request_too_large" } });
  });

  it("a route's own errorResponse is used when it has one", async () => {
    const GET = api(() => { throw new Error("planted"); }, { errorResponse: (error) => new Response(error.message, { status: 418 }) });
    const answer = await send("/api/a", { GET }, ask("/api/a"));
    expect(answer.status).toBe(418);
    expect(await answer.text()).toBe("planted");
  });

  it("a refusal keeps the cookies set before it, and the unread body is read away", async () => {
    mocks.assertCsrf.mockImplementation(() => { throw new Error("planted"); });
    mocks.requireSession.mockImplementation(async (cookies) => { cookies.set("seen", "1", { path: "/" }); return session; });
    const { stream, state } = countedBody(MIB);
    const answer = await send("/api/a", { POST: write(ok) }, ask("/api/a", { method: "POST", body: stream, headers: { "content-length": String(MIB) } }));
    expect(answer.status).toBe(500);
    expect(answer.headers.getSetCookie()).toEqual(["seen=1; Path=/"]);
    await until("the unread body is read to its end", () => state.ended);
  });
});

describe("the harness", () => {
  const fixture = () => Response.json({ from: "harness" });

  it("answers before the key gate and everything after it", async () => {
    setKeyStateForTests(undefined);
    const handler = vi.fn(ok);
    const harness = vi.fn(fixture);
    const answer = await send("/api/a/[x]", { POST: write(handler) }, post({}, "/api/a/1"), { harness });
    expect(await answer.json()).toEqual({ from: "harness" });
    expect(harness).toHaveBeenCalledTimes(1);
    const [match, event] = harness.mock.calls[0];
    expect(match).toEqual({ id: "/api/a/[x]", method: "POST" });
    expect(event.params).toEqual({ x: "1" });
    expect(handler).not.toHaveBeenCalled();
    expect(mocks.steps).toEqual([]);
  });

  it("comes after the JSON guard, and what it throws gets the envelope", async () => {
    let failure;
    const harness = (_match, event) => {
      failure = event.request.json().then(() => null, (error) => error);
      throw new Error("planted");
    };
    const answer = await send("/api/a", { POST: api(ok) }, ask("/api/a", { method: "POST", body: "{nope" }), { harness });
    expect(answer.status).toBe(500);
    expect(await failure).toMatchObject({ code: "invalid_json", status: 400 });
  });

  it("with no answer, the real handler runs: the key gate is skipped, the other guards are not", async () => {
    setKeyStateForTests(undefined);
    const harness = vi.fn(() => undefined);
    const answer = await send("/api/a", { POST: write(ok) }, post(), { harness });
    expect(await answer.json()).toEqual({ from: "handler" });
    expect(harness).toHaveBeenCalledTimes(1);
    expect(mocks.steps).toEqual(["maintenance", "session", "csrf"]);
  });

  it("may answer with a promise, of an answer or of none", async () => {
    setKeyStateForTests(undefined);
    const handler = vi.fn(ok);
    const module = { POST: write(handler) };
    expect(await (await send("/api/a", module, post(), { harness: async () => fixture() })).json()).toEqual({ from: "harness" });
    expect(handler).not.toHaveBeenCalled();
    expect(await (await send("/api/a", module, post(), { harness: async () => undefined })).json()).toEqual({ from: "handler" });
    expect(mocks.steps, "a promise of nothing is no answer: the guards after the key gate run").toEqual(["maintenance", "session", "csrf"]);
  });

  it.each([
    ["throws", () => { throw new Error("planted"); }],
    ["rejects", async () => { throw new Error("planted"); }],
  ])("one that %s gets the route's own error envelope, and the handler does not run", async (_what, harness) => {
    const handler = vi.fn(ok);
    const errorResponse = (error) => new Response(error.message, { status: 418 });
    const answer = await send("/api/a", { POST: api(handler, { errorResponse }) }, post(), { harness });
    expect(answer.status).toBe(418);
    expect(await answer.text()).toBe("planted");
    expect((await send("/api/a", { POST: api(handler) }, post(), { harness })).status, "the shared one otherwise").toBe(500);
    expect(handler).not.toHaveBeenCalled();
  });

  /* Each of the three wrappers by name; held for the shell's own wrapper in
     api-fixture-adapter.test.mjs until the last route left web/ (#1326). */
  describe.each(["api", "read", "write"])("over %s()", (name) => {
    const wrapped = (...args) => ({ api, read, write })[name](...args);

    it.each([
      ["an answer", fixture],
      ["a promise of one", async () => fixture()],
    ])("gives %s before the key gate and everything after it", async (_what, harness) => {
      setKeyStateForTests(UNUSABLE);
      const handler = vi.fn(ok);
      expect(await (await send("/api/a", { POST: wrapped(handler) }, post(), { harness })).json()).toEqual({ from: "harness" });
      expect(handler).not.toHaveBeenCalled();
      expect(mocks.steps).toEqual([]);
    });

    it.each([
      ["throws", () => { throw new Error("planted"); }],
      ["rejects", async () => { throw new Error("planted"); }],
    ])("one that %s gets the route's own error envelope", async (_what, harness) => {
      const handler = vi.fn(ok);
      const errorResponse = (error) => new Response(error.message, { status: 418 });
      const answer = await send("/api/a", { POST: wrapped(handler, { errorResponse }) }, post(), { harness });
      expect(answer.status).toBe(418);
      expect(await answer.text()).toBe("planted");
      expect(handler).not.toHaveBeenCalled();
    });
  });

  it("is asked for a HEAD as for a GET", async () => {
    setKeyStateForTests(undefined);
    const harness = (match) => (match.id === "/api/a" && match.method === "GET" ? fixture() : undefined);
    const handler = vi.fn(ok);
    const answer = await send("/api/a", { GET: read(handler) }, ask("/api/a", { method: "HEAD" }), { harness });
    expect(answer.status).toBe(200);
    expect(answer.body).toBeNull();
    expect(handler).not.toHaveBeenCalled();
  });

  it("is not asked about a path, slash, size or method that never reaches a handler", async () => {
    const harness = vi.fn(fixture);
    const module = { POST: api(ok) };
    const large = ask("/api/a", { method: "POST", body: countedBody(2 * MIB).stream, headers: { "content-length": String(2 * MIB) } });
    const statuses = [];
    for (const request of [ask("/api/b"), ask("/api/a/"), large, ask("/api/a")]) statuses.push((await send("/api/a", module, request, { harness }))?.status ?? null);
    expect(statuses).toEqual([null, 308, 413, 405]);
    expect(harness).not.toHaveBeenCalled();
  });

  it("is the only fixture mode: ORBIT_FIXTURES alone changes nothing in the engine", async () => {
    process.env.ORBIT_FIXTURES = "1";
    setKeyStateForTests(UNUSABLE);
    expect((await send("/api/a", { GET: api(ok) }, ask("/api/a"))).status).toBe(503);
  });

  it("one request's harness is not another's, even at the same moment", async () => {
    setKeyStateForTests(UNUSABLE);
    const router = createRouter([route("/api/a", { GET: api(ok) })]);
    const [withOne, without] = await Promise.all([
      router.handle(ask("/api/a"), context({ harness: fixture })),
      router.handle(ask("/api/a"), context()),
    ]);
    expect([withOne.status, without.status]).toEqual([200, 503]);
  });

  /* web/src/hooks.server.js readUploadLimit: with no database behind the
     harness the read fails slowly, and the Add form waits behind it. */
  it("an upload under it takes the ceiling without asking the database", async () => {
    const id = "/api/households/[householdId]/documents";
    const answer = await send(id, { POST: write(ok) }, ask("/api/households/h1/documents", { method: "POST", body: countedBody(2 * MIB).stream, headers: { "content-length": String(2 * MIB) } }), { harness: fixture });
    expect(answer.status).toBe(200);
    expect(mocks.readEffectiveUploadLimit).not.toHaveBeenCalled();
  });
});

describe("what the log says about a refused sign-in", () => {
  const signIns = () => mocks.log.warn.mock.calls.map(([entry]) => entry).filter((entry) => entry.event === "encryption.key");

  it.each([
    "/api/auth/login",
    "/api/auth/local/login",
    "/api/auth/local/login/pending",
    "/api/auth/local/setup",
    "/api/auth/bootstrap/claim",
    "/api/auth/bootstrap/local",
    "/api/auth/approve",
  ])("one line for %s", async (id) => {
    setKeyStateForTests(UNUSABLE);
    await send(id, { POST: api(ok) }, post({}, id));
    expect(signIns()).toHaveLength(1);
    expect(signIns()[0]).toMatchObject({ state: "blocked", reason: "key_unavailable", action: "check_configuration", impact: "sign_in_blocked" });
  });

  it("goes by the route id, however the path was spelled", async () => {
    setKeyStateForTests(UNUSABLE);
    await send("/api/auth/login", { POST: api(ok) }, post({}, "/api/auth/%6Cogin"));
    expect(signIns()).toHaveLength(1);
  });

  it.each(["/api/workspace", "/api/admin/health", "/api/auth/session", "/api/auth/callback", "/api/settings/reminders"])("none for %s", async (id) => {
    setKeyStateForTests(UNUSABLE);
    expect((await send(id, { POST: api(ok) }, post({}, id))).status).toBe(503);
    expect(signIns()).toEqual([]);
  });

  it("none when the key is usable", async () => {
    await send("/api/auth/login", { POST: api(ok) }, post({}, "/api/auth/login"));
    expect(signIns()).toEqual([]);
  });
});
