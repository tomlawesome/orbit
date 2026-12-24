// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createPageLoader, settle } from "../support/svelte-page.mjs";
import { SIGNED_OUT_FIXTURE } from "../../web/src/lib/data/fixtures/sign-in.js";

/*
 * #1326, slice 6a, from its specification alone. The session read no longer
 * uses up the invited landing, so the arrival says it was seen: one POST to
 * /api/auth/session/landed as the welcome starts, with the token of the
 * session answer it just read, `keepalive` so a page being left still sends
 * it, and nothing on screen waiting on it.
 *
 * Arrival.svelte is mounted for real over a stubbed fetch. The flight, the
 * sign-in door and the newcomer's sky are stood in for: the flight only tells
 * the test that it was asked to climb and which landing it was given.
 */
const ARRIVAL = "lib/arrival/Arrival.svelte";
const LANDED = "/api/auth/session/landed";
const loader = createPageLoader("arrival-landed", {
  stubs: {
    "$app/env": "export const browser = true;\n",
    "lib/flight/Flight.svelte": "export default function Flight(_anchor, props) { globalThis.__arrivalFlight = { props, climbs: 0 }; return { ascend() { globalThis.__arrivalFlight.climbs += 1; }, readyWorld() {} }; }\n",
    "lib/flight/SignIn.svelte": "export default function SignIn() {}\n",
    "lib/arrival/Newcomer.svelte": "export default function Newcomer() {}\n",
  },
});
vi.mock("../../web/src/lib/flight/fetch-ahead.js", () => ({ fetchFlightAhead: () => {} }));

const HOUSEHOLDS = [{ id: "h1", name: "Harlow", requested: false }];
// own-answer: the first answer after an invitation, with justJoined and visibleHouseholds, which the stored answer never has
const INVITED = { authenticated: true, user: { id: "u1" }, csrfToken: "the-token-of-this-answer", activeHouseholdId: "h1", hasHousehold: true, justJoined: true, visibleHouseholds: HOUSEHOLDS };
// own-answer: answers with and without justJoined, which the stored answer never has
const signedIn = (more) => ({ authenticated: true, user: { id: "u1" }, csrfToken: "the-token-of-this-answer", activeHouseholdId: null, hasHousehold: false, ...more });

/** Every request but the pictures and pages of the door, in order. @type {{ path: string, method: string, init: RequestInit }[]} */
let requests = [];
const landed = () => requests.filter(({ path }) => path === LANDED);
const reads = () => requests.filter(({ path, method }) => path === "/api/auth/session" && method === "GET");

/** @param {{ session: object | null, onLanded?: () => Promise<Response> }} server */
function serve({ session, onLanded = async () => new Response(null, { status: 204 }) }) {
  requests = [];
  /* A plain function: vi.fn() watches the promises it returns, which would hide one nobody handles. */
  vi.stubGlobal("fetch", async (/** @type {any} */ url, /** @type {RequestInit} */ init = {}) => {
    const path = new URL(String(url?.url ?? url), "http://localhost").pathname;
    requests.push({ path, method: (init.method ?? "GET").toUpperCase(), init });
    if (path === LANDED) return onLanded();
    if (path === "/api/auth/session") return session ? Response.json(session) : Response.json(SIGNED_OUT_FIXTURE, { status: 401 });
    if (path === "/api/workspace") return Response.json({ workspace: { households: [], visibleHouseholds: HOUSEHOLDS } });
    return Response.json({}, { status: 404 });
  });
}
async function arrive(props = {}) {
  await loader.mount(ARRIVAL, { data: {}, ...props });
  await settle(20);
}
const flight = () => /** @type {any} */ (globalThis).__arrivalFlight;
let assign;
let replace;
/** The welcome is on: the flight climbs once, to the invited landing, and its end goes home. */
function expectWelcome() {
  expect(flight()?.climbs, "the flight climbs once").toBe(1);
  expect(flight().props.landing).toBe("invited");
  expect(document.body.classList.contains("launching")).toBe(true);
  expect(assign).not.toHaveBeenCalled();
  flight().props.onbelong();
  expect(assign.mock.calls).toEqual([["/home"]]);
}

describe("the arrival says the invited landing was seen (#1326 slice 6a)", () => {
  const rejections = [];
  const noteRejection = (reason) => { rejections.push(String(reason)); };
  beforeAll(() => loader.setup(ARRIVAL));
  beforeEach(() => {
    document.body.className = "";
    sessionStorage.clear();
    delete /** @type {any} */ (globalThis).__arrivalFlight;
    assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
    replace = vi.spyOn(window.location, "replace").mockImplementation(() => {});
    rejections.length = 0;
    process.on("unhandledRejection", noteRejection);
  });
  afterEach(() => {
    process.off("unhandledRejection", noteRejection);
    loader.unmount();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  afterAll(() => loader.teardown());

  it("sends it once for the invited stage, with the token of the answer it read, kept alive, and plays the welcome", async () => {
    serve({ session: INVITED });
    await arrive();
    expect(landed()).toHaveLength(1);
    const [{ method, init }] = landed();
    expect(method).toBe("POST");
    expect(new Headers(init.headers).get("x-csrf-token")).toBe("the-token-of-this-answer");
    expect(init.keepalive, "a page being left still sends it").toBe(true);
    expect(init.credentials, "the session cookie goes with it").not.toBe("omit");
    expect(reads(), "the token is the first answer's own: the session is not read again").toHaveLength(1);
    expectWelcome();
    await settle(20);
    expect(landed(), "and never again").toHaveLength(1);
  });

  it.each([
    ["is refused", async () => Response.json({ error: { code: "csrf_failed", message: "placeholder" } }, { status: 403 })],
    ["fails at the server", async () => new Response("", { status: 503 })],
    ["gets no answer", async () => { throw new TypeError("Failed to fetch"); }],
    ["is never answered", () => new Promise(() => {})],
  ])("the welcome plays just the same when it %s, and it is not sent again", async (_what, onLanded) => {
    serve({ session: INVITED, onLanded });
    await arrive();
    expect(landed()).toHaveLength(1);
    expectWelcome();
    await settle(20);
    expect(landed()).toHaveLength(1);
    expect(rejections, "nothing is left unhandled").toEqual([]);
  });

  it.each([
    ["a member coming back, who goes home", signedIn({ activeHouseholdId: "h1", hasHousehold: true }), "home"],
    ["a newcomer with no household", signedIn({}), "newcomer"],
    ["an answer that says justJoined with no household active", signedIn({ justJoined: true, visibleHouseholds: HOUSEHOLDS }), "newcomer"],
    ["somebody signed out", null, "door"],
  ])("sends nothing for %s", async (_who, session, ends) => {
    serve({ session });
    await arrive();
    expect(reads()).toHaveLength(1);
    expect(replace.mock.calls).toEqual(ends === "home" ? [["/home"]] : []);
    expect(document.body.classList.contains("shownew")).toBe(ends === "newcomer");
    expect(landed()).toEqual([]);
  });

  it("sends nothing for a drawn fixture", async () => {
    serve({ session: INVITED });
    /** @type {any} */ (globalThis).__svelteTestUrl = "http://localhost/?arrival=newcomer";
    await arrive({ data: { fixtures: true } });
    expect(document.body.classList.contains("shownew"), "the fixture is drawn").toBe(true);
    expect(landed()).toEqual([]);
  });
});
