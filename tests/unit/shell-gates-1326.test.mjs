import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CSRF, FAILURES, PRIVATE_TEXT, isRedirect, linesAsked, subRequest, withEngine } from "../support/shell-fetch.mjs";
import { SESSION_FIXTURE } from "../../web/src/lib/data/fixtures/workspace.js";
import { answerWith } from "../../web/src/lib/data/answer-with.js";
import { SIGNED_OUT_FIXTURE } from "../../web/src/lib/data/fixtures/sign-in.js";

/*
 * #1326 slice 6b: `handle` asks the engine over its own API. The answers are
 * planted here; tests/unit/hooks-server-*.test.mjs hold every gate with the
 * real routes behind it. What `handle` puts on `locals` is read through the
 * loads that use it, since its names are nobody's contract.
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;
const STATE = "/api/instance/state";
const SESSION = "/api/auth/session";

/* What the engine would say if it were asked by function: a closed door everywhere, so nothing passes by the old way. */
const mocks = vi.hoisted(() => ({ verdict: "usable", maintenance: vi.fn(), readSession: vi.fn(), warn: vi.fn() }));
vi.mock("orbit/lib/auth/session", async () => (await import("../support/shell-fetch.mjs")).sessionModule(mocks.readSession));
vi.mock("orbit/lib/env", () => ({ getAuthConfig: () => ({ secureCookies: false }) }));
vi.mock("orbit/server/workspace-repository", () => ({ hasOnwardHousehold: async () => false }));
vi.mock("orbit/server/maintenance", () => ({ readEffectiveMaintenance: mocks.maintenance }));
vi.mock("orbit/server/key-state", () => ({ getKeyState: () => ({ verdict: mocks.verdict }), assertKeyUsable: () => {} }));
vi.mock("orbit/lib/logger", () => ({ log: { warn: mocks.warn, info: vi.fn(), error: vi.fn() } }));

const open = { key: "usable", maintenance: { active: false, expectedEndAt: null }, documentReading: false };
const closed = { ...open, maintenance: { active: true, expectedEndAt: null } };
const member = answerWith(SESSION_FIXTURE, { user: { id: "user-1", isInstanceAdmin: false }, activeHouseholdId: "household-1", csrfToken: CSRF });
const adrift = (hasHousehold) => ({ ...member, activeHouseholdId: null, hasHousehold });
const says = (body) => () => Response.json(body);
const engine = (state = open, session = member) => ({ [STATE]: says(state), [SESSION]: says(session) });

function eventFor(id, answers) {
  const url = new URL(`http://orbit.invalid${id.replace("[token]", "token-1")}`);
  return withEngine({
    route: { id },
    url,
    params: {},
    request: new Request(url),
    isDataRequest: false,
    locals: {},
    fetch: vi.fn(async () => new Response("the maintenance screen")),
    cookies: { get: (name) => (name === "orbit-session" ? "not-a-real-session" : undefined), set: vi.fn(), delete: vi.fn() },
    setHeaders: vi.fn(),
  }, answers);
}

/** What the browser gets: a response, or what was thrown at SvelteKit. */
async function visit(event, page = async () => new Response("the page", { headers: { etag: 'W/"1"' } })) {
  const { handle } = await import("../../web/src/hooks.server.js");
  const resolve = vi.fn(page);
  const response = await handle({ event, resolve }).catch((thrown) => ({ thrown }));
  const { thrown } = response;
  return {
    response,
    resolve,
    location: thrown && isRedirect(thrown) ? thrown.location : (response.headers?.get("location") ?? null),
    failed: thrown ? !isRedirect(thrown) : response.status >= 500,
  };
}

beforeAll(async () => {
  await import("../../web/src/hooks.server.js");
}, COLD_IMPORT_TIMEOUT_MS);

beforeEach(() => {
  vi.stubEnv("ORBIT_FIXTURES", "");
  mocks.verdict = "usable";
  mocks.maintenance.mockReset().mockResolvedValue({ effectivelyActive: false, expectedEndAt: null });
  mocks.readSession.mockReset().mockResolvedValue(null);
  mocks.warn.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe.each(FAILURES)("the state call %s: no usable key (#1326)", (_how, fail) => {
  it.each(["/", "/home", "/login", "/invite/[token]", "/approve/[token]", "/setup/[token]", "/auth/error", "/maintenance"])("closes %s", async (id) => {
    const event = eventFor(id, { ...engine(), [STATE]: fail });
    const { response, resolve } = await visit(event);

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("etag")).toBeNull();
    expect(response.headers.get("retry-after")).toBeNull();
    /* The locked screen is the maintenance page: its own render, or fetched for any other address. */
    expect(resolve).toHaveBeenCalledTimes(id === "/maintenance" ? 1 : 0);
    expect(event.fetch).toHaveBeenCalledTimes(id === "/maintenance" ? 0 : 1);
    expect(linesAsked(event)).toEqual([`GET ${STATE}`]);
  });

  it("leaves the goodbye alone", async () => {
    const { response } = await visit(eventFor("/logout", { ...engine(), [STATE]: fail }));
    expect(await response.text()).toBe("the page");
  });
});

describe.each([["missing", undefined], ["null", null]])("a readable state with a usable key and maintenance %s: no usable key (#1326)", (_how, maintenance) => {
  it.each(["/", "/home", "/login", "/maintenance"])("closes %s, and the session is never read", async (id) => {
    const { maintenance: _dropped, ...rest } = open;
    const event = eventFor(id, engine(maintenance === undefined ? rest : { ...rest, maintenance }));
    const { response, resolve } = await visit(event);

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("etag")).toBeNull();
    expect(response.headers.get("retry-after")).toBeNull();
    expect(resolve).toHaveBeenCalledTimes(id === "/maintenance" ? 1 : 0);
    expect(event.fetch).toHaveBeenCalledTimes(id === "/maintenance" ? 0 : 1);
    expect(linesAsked(event)).toEqual([`GET ${STATE}`]);
    expect(mocks.readSession).not.toHaveBeenCalled();
  });
});

describe.each([...FAILURES, ["is refused with a 401", () => Response.json(SIGNED_OUT_FIXTURE, { status: 401 })]])("the session call %s: no session (#1326)", (_how, fail) => {
  const answers = (state) => ({ ...engine(state), [SESSION]: fail });

  it("sends a gated screen to the sign-in", async () => {
    const { location, resolve } = await visit(eventFor("/home", answers()));
    expect(location).toBe("/login?returnTo=%2Fhome");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("serves the arrival at the front door", async () => {
    const { response } = await visit(eventFor("/", answers()));
    expect(await response.text()).toBe("the page");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("lets nobody past an open maintenance window", async () => {
    const { response, resolve } = await visit(eventFor("/home", answers(closed)));
    expect(response.status).toBe(503);
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("where a reader with no active household goes (#1326)", () => {
  it.each([
    ["true", adrift(true), "/home"],
    ["false", adrift(false), null],
    ["null", adrift(null), null],
    ["true, just joined", { ...member, justJoined: true }, null],
  ])("the front door, hasHousehold %s", async (_name, session, to) => {
    const { response, location, resolve } = await visit(eventFor("/", engine(open, session)));
    expect(location).toBe(to);
    expect(response.status).toBe(to ? 303 : 200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(resolve).toHaveBeenCalledTimes(to ? 0 : 1);
  });

  it("a gated screen is served when hasHousehold is true", async () => {
    const { response } = await visit(eventFor("/settings", engine(open, adrift(true))));
    expect(await response.text()).toBe("the page");
  });

  it("a gated screen goes to the arrival when it is false", async () => {
    const { location, resolve } = await visit(eventFor("/settings", engine(open, adrift(false))));
    expect(location).toBe("/");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("a gated screen is the error page, and NO redirect, when it is null", async () => {
    const event = eventFor("/settings", engine(open, adrift(null)));
    const { location, failed, resolve } = await visit(event);
    expect(linesAsked(event)).toContain(`GET ${SESSION}`);
    expect(location).toBeNull();
    expect(failed).toBe(true);
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("what a page costs the engine (#1326)", () => {
  const administrator = { ...member, user: { id: "admin-1", isInstanceAdmin: true } };
  const both = [`GET ${STATE}`, `GET ${SESSION}`];
  it.each([
    ["/", open, member, both],
    ["/home", open, member, both],
    ["/home", closed, administrator, both],
    ["/", closed, administrator, both],
    ["/home", closed, member, both],
    ["/home", { ...open, key: "unusable", maintenance: null }, member, both.slice(0, 1)],
    ["/login", closed, member, both.slice(0, 1)],
    ["/approve/[token]", closed, member, both.slice(0, 1)],
    ["/setup/[token]", closed, member, both.slice(0, 1)],
    ["/invite/[token]", open, member, both.slice(0, 1)],
  ])("%s with %j asks each thing once, and only what it needs", async (id, state, session, lines) => {
    const event = eventFor(id, engine(state, session));
    await visit(event);
    expect(linesAsked(event)).toEqual(lines);
  });

  it.each(["/approve/[token]", "/setup/[token]"])("%s stays open when the engine cannot read maintenance", async (id) => {
    mocks.maintenance.mockRejectedValue(new Error(PRIVATE_TEXT));
    const event = eventFor(id);
    const { response } = await visit(event);
    expect(await response.text()).toBe("the page");
    expect(linesAsked(event)).toEqual([`GET ${STATE}`]);
  });

  it.each([["in maintenance", "usable"], ["with no usable key", "unusable"]])("never gates the gate's own reads, %s", async (_name, verdict) => {
    mocks.verdict = verdict;
    mocks.maintenance.mockResolvedValue({ effectivelyActive: true, expectedEndAt: null });
    const { handle } = await import("../../web/src/hooks.server.js");
    const inner = vi.fn(async () => new Response("a page"));
    const seen = [];
    /* As SvelteKit does: the page's own request for an /api/ path goes through `handle` again. */
    const again = async (request) => {
      const { pathname } = new URL(request.url);
      const answer = await handle({ event: { ...eventFor("/home"), route: { id: null }, url: new URL(request.url), request }, resolve: inner });
      seen.push([pathname, answer.status]);
      return answer;
    };
    const { response } = await visit(eventFor("/home", { [STATE]: again, [SESSION]: again }));

    expect(response.status).toBe(503);
    expect(seen).toEqual(verdict === "usable" ? [[STATE, 200], [SESSION, 401]] : [[STATE, 200]]);
    expect(inner).not.toHaveBeenCalled();
  });
});

describe("a closed gate and a notice that says none (#1326)", () => {
  const screen = (kind) => ({ maintenance: { kind, entries: [], expectedEndAt: null, contactAddress: null } });
  const ended = () => vi.fn(says(open)).mockImplementationOnce(says(closed));
  const answers = (state) => ({ ...engine(), [STATE]: state, "/api/maintenance": says({ kind: "none" }) });
  /* As SvelteKit renders the page: a load's redirect is a response with no body. */
  const page = async (event) => {
    const { load } = await import("../../web/src/routes/maintenance/+page.server.js");
    return load(event).then((data) => Response.json(data), (thrown) => {
      if (!isRedirect(thrown)) throw thrown;
      return new Response(null, { status: thrown.status, headers: { location: thrown.location } });
    });
  };
  const cases = [
    ...FAILURES.map(([how, fail]) => [`the state call ${how}`, () => fail, "key"]),
    ["the key is usable again", () => says({ ...open, key: "unusable", maintenance: null }), "key"],
    ["the window has ended", ended, "window"],
  ];

  it.each(cases)("%s: the reader gets a drawn screen", async (_name, state, kind) => {
    const event = eventFor("/home", answers(state()));
    event.fetch.mockImplementation(async (path) => (await visit(subRequest(event, path), page)).response);
    const { response } = await visit(event, page);
    expect(response.status).toBe(503);
    expect(response.headers.get("location")).toBeNull();
    expect(await response.json()).toEqual(screen(kind));
  });

  it.each(cases)("%s: a direct visit is no empty 503 either", async (_name, state) => {
    const event = eventFor("/maintenance", answers(state === ended ? says(closed) : state()));
    const { response, location } = await visit(event, page);
    expect(linesAsked(event)).toContain("GET /api/maintenance");
    if (response.status === 503) {
      expect(location).toBeNull();
      expect(await response.text()).not.toBe("");
    } else expect([response.status, location]).toEqual([303, "/"]);
  });

  it("a direct visit goes home when nothing is closed", async () => {
    const { response, location } = await visit(eventFor("/maintenance", answers(says(open))), page);
    expect([response.status, location]).toEqual([303, "/"]);
  });
});

describe("what `handle` hands the loads (#1326)", () => {
  const layout = async (event) => Response.json(await (await import("../../web/src/routes/+layout.server.js")).load(event));
  const about = async (event) => Response.json(await (await import("../../web/src/routes/about/+page.server.js")).load(event));

  it.each([true, false])("the layout says documentReading %s from the state already read, and nothing of the session", async (documentReading) => {
    /* The engine by function would say the opposite. */
    vi.stubEnv("TIKA_URL", documentReading ? "" : "http://tika.invalid:9998");
    const event = eventFor("/home", engine({ ...open, documentReading }));
    const { response } = await visit(event, layout);
    expect(await response.json()).toEqual({ fixtures: false, documentReading, signedIn: true, isAdmin: false });
    expect(linesAsked(event)).toEqual([`GET ${STATE}`, `GET ${SESSION}`]);
  });

  it.each(FAILURES)("About has no release notes and one line in the log when its call %s", async (_how, fail) => {
    const event = eventFor("/about", { ...engine(), "/api/release-notes": fail });
    const { response } = await visit(event, about);
    const data = await response.json();
    expect(data.releaseNotes).toEqual({ version: null, releases: [] });
    expect(linesAsked(event)).toContain("GET /api/release-notes");
    /* The whole call: the code, and never the error's own text. */
    expect(mocks.warn.mock.calls).toEqual([[{
      event: "application.error",
      state: "degraded",
      reason: "unexpected_failure",
      action: "check_database",
      impact: "application_degraded",
    }]]);
    expect(JSON.stringify(data)).not.toContain(CSRF);
  });
});
