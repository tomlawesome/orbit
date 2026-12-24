import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * #1326: while handlers are still in web/, web/src/lib/server/api.js wraps
 * them, on its own or as an adapter onto the engine's wrapper. Either way
 * fixture mode means what it means today: the key gate is skipped for every
 * wrapped route, one with no fixture included, and a fixture may answer with
 * a promise. The real key-state module is used. Held for a moved route in
 * engine-http-mount.test.mjs.
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;
const REVOKE = "/api/auth/sessions/revoke";

const mocks = vi.hoisted(() => ({
  steps: [],
  revokeUserSessionsTakingOwn: vi.fn(),
  assertOutsideMaintenance: vi.fn(),
  requireSession: vi.fn(),
  assertCsrf: vi.fn(),
}));
vi.mock("orbit/server/maintenance", () => ({ assertOutsideMaintenance: mocks.assertOutsideMaintenance }));
vi.mock("orbit/lib/auth/session", () => ({ requireSession: mocks.requireSession, assertCsrf: mocks.assertCsrf, revokeUserSessionsTakingOwn: mocks.revokeUserSessionsTakingOwn }));
vi.mock("orbit/lib/auth/provider-logout", () => ({ providerLogoutFor: async () => null }));
vi.mock("orbit/lib/env", () => ({ getAuthConfig: () => ({ secureCookies: false, appUrl: "http://orbit.invalid" }) }));

let setKeyStateForTests;
let wrappers;
let revoke;
beforeAll(async () => {
  ({ setKeyStateForTests } = await import("../../src/server/key-state"));
  wrappers = await import("../../web/src/lib/server/api.js");
  ({ POST: revoke } = await import("../../web/src/routes/api/auth/sessions/revoke/+server.js"));
}, COLD_IMPORT_TIMEOUT_MS);

beforeEach(() => {
  process.env.ORBIT_FIXTURES = "1";
  mocks.steps.length = 0;
  mocks.revokeUserSessionsTakingOwn.mockReset().mockResolvedValue({ revoked: 1, taken: null });
  mocks.assertOutsideMaintenance.mockReset().mockImplementation(async () => { mocks.steps.push("maintenance"); });
  mocks.requireSession.mockReset().mockImplementation(async () => { mocks.steps.push("session"); return { user: { id: "u1" } }; });
  mocks.assertCsrf.mockReset().mockImplementation(() => { mocks.steps.push("csrf"); });
  setKeyStateForTests({ verdict: "unusable", reason: "missing" });
});
afterEach(() => {
  delete process.env.ORBIT_FIXTURES;
  setKeyStateForTests(undefined);
});

const event = (id = "/api/a") => ({
  route: { id },
  params: {},
  url: new URL("http://orbit.invalid/api/a"),
  request: new Request("http://orbit.invalid/api/a", { method: "POST" }),
  cookies: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
  getClientAddress: () => "192.0.2.7",
});
const ok = () => Response.json({ from: "handler" });
const teapot = (error) => new Response(error.message, { status: 418 });

describe("a route still in web/, with no usable key", () => {
  it("that has no fixture runs its handler under ORBIT_FIXTURES=1: only the key gate is skipped", async () => {
    const answer = await revoke(event(REVOKE));
    expect(answer.status).toBe(200);
    expect(mocks.revokeUserSessionsTakingOwn).toHaveBeenCalledTimes(1);
    expect(mocks.steps).toEqual(["maintenance", "session", "csrf"]);
  });

  it.each([undefined, "", "0", "true"])("is closed when ORBIT_FIXTURES is %j", async (value) => {
    if (value === undefined) delete process.env.ORBIT_FIXTURES;
    else process.env.ORBIT_FIXTURES = value;
    const answer = await revoke(event(REVOKE));
    expect(answer.status).toBe(503);
    expect(await answer.json()).toEqual({ error: "encryption_key_unavailable" });
    expect(mocks.revokeUserSessionsTakingOwn).not.toHaveBeenCalled();
    expect(mocks.steps).toEqual([]);
  });
});

describe.each(["api", "read", "write"])("%s() with a fixture", (name) => {
  it.each([
    ["an answer", () => Response.json({ from: "fixture" })],
    ["a promise of one", async () => Response.json({ from: "fixture" })],
  ])("gives %s before the key gate and everything after it", async (_what, fixture) => {
    const handler = vi.fn(ok);
    expect(await (await wrappers[name](handler, { fixture })(event())).json()).toEqual({ from: "fixture" });
    expect(handler).not.toHaveBeenCalled();
    expect(mocks.steps).toEqual([]);
  });

  it.each([
    ["throws", () => { throw new Error("planted"); }],
    ["rejects", async () => { throw new Error("planted"); }],
  ])("that %s gets the route's own error envelope", async (_what, fixture) => {
    const handler = vi.fn(ok);
    const answer = await wrappers[name](handler, { fixture, errorResponse: teapot })(event());
    expect(answer.status).toBe(418);
    expect(await answer.text()).toBe("planted");
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not use it unless ORBIT_FIXTURES is 1", async () => {
    delete process.env.ORBIT_FIXTURES;
    setKeyStateForTests({ verdict: "usable", heldKeyId: "a".repeat(24) });
    const fixture = vi.fn();
    expect(await (await wrappers[name](ok, { fixture })(event())).json()).toEqual({ from: "handler" });
    expect(fixture).not.toHaveBeenCalled();
  });
});
