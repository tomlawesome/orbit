import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { until } from "../../scripts/test-wait.mjs";
import { countedBody } from "../support/engine-http.mjs";
import { withEngine } from "../support/shell-fetch.mjs";

/*
 * #1326 slice 1: the shell asks the engine's front door first for a path under
 * /api/. A null answer means the engine has no such route, and the request
 * goes on as it did before, held to its body limit by Kit's own route id. The
 * mount is stood in for; same shape as hooks-server-archive-slot.test.mjs.
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;

const mocks = vi.hoisted(() => ({
  handle: vi.fn(),
  holdBody: vi.fn(),
  drainUnread: vi.fn(),
  readSession: vi.fn(),
  readEffectiveUploadLimit: vi.fn(),
}));
vi.mock("orbit/server/http/mount", () => ({
  handle: mocks.handle,
  holdBody: mocks.holdBody,
  drainUnread: mocks.drainUnread,
  start: vi.fn(),
  stop: vi.fn(),
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));
vi.mock("orbit/lib/auth/session", async () => (await import("../support/shell-fetch.mjs")).sessionModule(mocks.readSession));
vi.mock("orbit/lib/env", () => ({ getAuthConfig: () => ({ secureCookies: false }) }));
vi.mock("orbit/server/workspace-repository", () => ({ hasOnwardHousehold: async () => true }));
vi.mock("orbit/server/maintenance", () => ({ readEffectiveMaintenance: async () => ({ effectivelyActive: false, expectedEndAt: null }) }));
vi.mock("orbit/server/key-state", () => ({ getKeyState: () => ({ verdict: "usable", heldKeyId: "a".repeat(24) }), assertKeyUsable: () => {} }));
vi.mock("orbit/server/upload-limit", () => ({ readEffectiveUploadLimit: mocks.readEffectiveUploadLimit }));
vi.mock("orbit/lib/logger", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

let handle;
beforeAll(async () => {
  ({ handle } = await import("../../web/src/hooks.server.js"));
}, COLD_IMPORT_TIMEOUT_MS);

beforeEach(() => {
  delete process.env.ORBIT_FIXTURES;
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.handle.mockResolvedValue(null);
  mocks.holdBody.mockImplementation(async (request) => request);
  mocks.drainUnread.mockImplementation((request) => { if (request.body && !request.body.locked && !request.bodyUsed) void request.arrayBuffer(); });
  mocks.readSession.mockResolvedValue({ user: { id: "u1", isInstanceAdmin: false }, activeHouseholdId: "h1" });
  mocks.readEffectiveUploadLimit.mockResolvedValue(1);
});
afterEach(() => {
  delete process.env.ORBIT_FIXTURES;
});

/** @param {string} path @param {{ id?: string | null, body?: BodyInit, address?: () => string }} [options] */
function eventFor(path, { id = path, body, address = () => "192.0.2.7" } = {}) {
  return withEngine({
    route: { id },
    url: new URL(`http://orbit.invalid${path}`),
    request: new Request(`http://orbit.invalid${path}`, body === undefined ? {} : { method: "POST", body, duplex: "half" }),
    isDataRequest: false,
    locals: {},
    getClientAddress: vi.fn(address),
    fetch: vi.fn(async () => new Response("screen")),
    cookies: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
  });
}
const kit = () => vi.fn(async () => new Response("kit"));

describe("a path under /api/", () => {
  it("is the engine's when it answers: that answer, and Kit is not asked", async () => {
    const answer = new Response("engine", { status: 418 });
    mocks.handle.mockResolvedValue(answer);
    const event = eventFor("/api/about");
    const { request } = event;
    const resolve = kit();
    expect(await handle({ event, resolve })).toBe(answer);
    expect(mocks.handle).toHaveBeenCalledTimes(1);
    expect(mocks.handle.mock.calls[0][0]).toBe(request);
    expect(resolve).not.toHaveBeenCalled();
    expect(mocks.holdBody, "the engine held it to its limit itself").not.toHaveBeenCalled();
  });

  it("is asked about although Kit has no route for it", async () => {
    mocks.handle.mockResolvedValue(new Response("engine"));
    expect(await (await handle({ event: eventFor("/api/about", { id: null }), resolve: kit() })).text()).toBe("engine");
  });

  it.each([["one Kit serves", "/api/stand-in"], ["one nobody has", null]])("goes on to Kit when the engine answers null: %s", async (_what, id) => {
    const event = eventFor("/api/stand-in", { id });
    const resolve = kit();
    expect(await (await handle({ event, resolve })).text()).toBe("kit");
    expect(mocks.handle).toHaveBeenCalledTimes(1);
    expect(resolve.mock.calls[0][0]).toBe(event);
  });

  it("with a body, is then held to its limit by Kit's route id, and Kit gets the request that comes back", async () => {
    const held = new Request("http://orbit.invalid/held", { method: "POST", body: "held" });
    mocks.holdBody.mockResolvedValue(held);
    const event = eventFor("/api/households/h1/documents", { id: "/api/households/[householdId]/documents", body: "body" });
    const { request } = event;
    let given;
    await handle({ event, resolve: async (seen) => { given = seen.request; return new Response(await seen.request.text()); } });
    expect(mocks.holdBody.mock.calls.map((call) => call.slice(0, 2))).toEqual([[request, "/api/households/[householdId]/documents"]]);
    expect(mocks.handle.mock.invocationCallOrder[0]).toBeLessThan(mocks.holdBody.mock.invocationCallOrder[0]);
    expect(given).toBe(held);
  });

  it("with a body for an unmoved upload route, passes holdBody the harness under ORBIT_FIXTURES=1 and none otherwise", async () => {
    const upload = () => handle({ event: eventFor("/api/households/h1/documents", { id: "/api/households/[householdId]/documents", body: "body" }), resolve: kit() });
    await upload();
    process.env.ORBIT_FIXTURES = "1";
    await upload();
    const [real, fixtures] = mocks.holdBody.mock.calls;
    expect(real[2]?.harness).toBeUndefined();
    expect(fixtures[2]?.harness).toBeTypeOf("function");
    expect(mocks.readEffectiveUploadLimit, "the hook reads no limit of its own").not.toHaveBeenCalled();
  });

  it("answers holdBody's 413 and does not run the route", async () => {
    const refusal = new Response("large", { status: 413 });
    mocks.holdBody.mockResolvedValue(refusal);
    const resolve = kit();
    expect(await handle({ event: eventFor("/api/workspace", { body: "body" }), resolve })).toBe(refusal);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("still has a body Kit's route left unread read away", async () => {
    const { stream, state } = countedBody(256 * 1024);
    await handle({ event: eventFor("/api/workspace", { body: stream }), resolve: kit() });
    await until("the unread body is read to its end", () => state.ended);
  });
});

describe("the context it passes", () => {
  const passed = async (options) => {
    mocks.handle.mockResolvedValue(new Response("engine"));
    await handle({ event: eventFor("/api/about", options), resolve: kit() });
    return mocks.handle.mock.calls[0][1];
  };

  it("has the reader's address as Kit knows it, a throw included", async () => {
    expect((await passed()).clientAddress()).toBe("192.0.2.7");
    mocks.handle.mockClear();
    /* The engine's caller handles a null and a throw alike; either is the shell's to give. */
    const { clientAddress } = await passed({ address: () => { throw new Error("no address"); } });
    let given;
    try { given = clientAddress(); } catch { given = null; }
    expect(given).toBeNull();
  });

  it.each([undefined, "", "0", "true"])("has no harness when ORBIT_FIXTURES is %j", async (value) => {
    if (value !== undefined) process.env.ORBIT_FIXTURES = value;
    expect((await passed()).harness).toBeUndefined();
  });

  it("has the fixture table's harness when ORBIT_FIXTURES is 1", async () => {
    process.env.ORBIT_FIXTURES = "1";
    const { harness } = await passed();
    expect(harness).toBeTypeOf("function");
    const answer = await harness({ id: "/api/whats-new", method: "GET" }, {});
    expect(await answer.json()).toEqual({ version: null, releases: [] });
    expect(await harness({ id: "/api/health", method: "GET" }, {})).toBeUndefined();
  });
});

describe("a page", () => {
  it.each(["/home", "/apiary"])("%s is not the engine's to answer", async (path) => {
    expect(await (await handle({ event: eventFor(path), resolve: kit() })).text()).toBe("kit");
    expect(mocks.handle).not.toHaveBeenCalled();
  });

  it("with a body is held to its limit by its route id", async () => {
    const event = eventFor("/home", { body: "body" });
    const { request } = event;
    await handle({ event, resolve: kit() });
    expect(mocks.handle).not.toHaveBeenCalled();
    expect(mocks.holdBody.mock.calls.map((call) => call.slice(0, 2))).toEqual([[request, "/home"]]);
  });
});
