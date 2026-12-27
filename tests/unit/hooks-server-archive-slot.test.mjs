import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { holds, until } from "../../scripts/test-wait.mjs";
import { withEngine } from "../support/shell-fetch.mjs";

/*
 * #1316 (DATA3): hooks.server.js's `handle` and the one-archive-at-a-time
 * slot. A signed-in caller who POSTs to an archive route while another archive
 * request is in progress is refused at once with a 429, and the route never
 * runs (so their upload is never read). The slot is freed however the first
 * request ends. Since #1390 ruling 4 the route claims and releases the slot,
 * so how it is freed, and that a caller who is not signed in never claims it,
 * are tested against the real routes in archive-slot-role-check.test.mjs.
 * Other routes are unaffected.
 *
 * Same shape as tests/unit/hooks-server-key-gate.test.mjs, whose mocks, cold
 * import handling and request double this copies.
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;
const MIB = 1_048_576;

const mocks = vi.hoisted(() => ({
  readSession: vi.fn(),
  getAuthConfig: vi.fn(),
  hasOnwardHousehold: vi.fn(),
  readEffectiveMaintenance: vi.fn(),
  getKeyState: vi.fn(),
}));
/** The stand-ins for the archive routes, by the number a request carries in `x-test-stand-in`. */
const standIns = vi.hoisted(() => new Map());

vi.mock("orbit/lib/auth/session", async () => (await import("../support/shell-fetch.mjs")).sessionModule(mocks.readSession));
vi.mock("orbit/lib/env", () => ({ getAuthConfig: mocks.getAuthConfig }));
vi.mock("orbit/server/workspace-repository", () => ({ hasOnwardHousehold: mocks.hasOnwardHousehold }));
vi.mock("orbit/server/maintenance", () => ({ readEffectiveMaintenance: mocks.readEffectiveMaintenance }));
vi.mock("orbit/server/key-state", () => ({ getKeyState: mocks.getKeyState, assertKeyUsable: () => {} }));
vi.mock("orbit/server/upload-limit", () => ({ readEffectiveUploadLimit: async () => 50 * MIB }));
/* The engine answers the archive routes (#1326), so a stand-in for one goes behind
   its entry in the engine's own route table; every other entry stays real. */
vi.mock("orbit/server/http/routes", async (importOriginal) => {
  const { routes } = await importOriginal();
  const archive = ["/api/portable-archives/preview", "/api/portable-archives/import", "/api/households/[householdId]/portable-archives"];
  const POST = (event) => standIns.get(event.request.headers.get("x-test-stand-in"))(event);
  return { routes: routes.map((route) => (archive.includes(route.id) ? { ...route, load: async () => ({ POST }) } : route)) };
});
vi.mock("orbit/lib/logger", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

const PREVIEW = "/api/portable-archives/preview";
const IMPORT = "/api/portable-archives/import";
const EXPORT = "/api/households/[householdId]/portable-archives";
const SLOT_ROUTES = [PREVIEW, IMPORT, EXPORT];
/** A stand-in for a route Kit answers itself: the engine has none of that name (#1326). */
const ORDINARY = "/api/stand-in";

const administrator = { user: { id: "admin-1", isInstanceAdmin: true }, activeHouseholdId: "household-1" };

/** @type {typeof import("../../src/server/http/archive-slot.ts")} */
let slot;
/** kit's own `redirect`, which throws a Redirect; kit is web's dependency, not the root's, so by its path under web/. */
let redirect;
/** @type {import("@sveltejs/kit").Handle} */
let handle;

/** @type {Array<() => void>} */
let gates = [];
/** @type {Array<Promise<unknown>>} */
let started = [];

/**
 * An archive-style request: a POST with a JSON body, as the cookie-carrying
 * browser would send it.
 * @param {string} id
 * @param {{ body?: BodyInit | null, headers?: Record<string, string>, method?: string }} [options]
 */
function eventFor(id, { body = JSON.stringify({ passphrase: "p" }), headers = {}, method = "POST" } = {}) {
  const path = id.replace("[householdId]", "household-1");
  const cookies = { "orbit-session": "token" };
  return withEngine({
    route: { id },
    url: new URL(`http://orbit.invalid${path}`),
    request: new Request(`http://orbit.invalid${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body,
      duplex: "half",
    }),
    isDataRequest: false,
    locals: {},
    fetch: vi.fn(async () => new Response("<h1>screen</h1>", { status: 200, headers: { "content-type": "text/html" } })),
    cookies: {
      get: vi.fn((name) => cookies[name]),
      set: vi.fn(),
      delete: vi.fn(),
    },
  });
}

/** A resolve that reads the body and answers only when its gate is opened. */
function gatedResolver(status = 200) {
  let open = () => {};
  const gate = new Promise((resolve) => { open = () => resolve(undefined); });
  gates.push(open);
  const resolve = vi.fn(async (event) => {
    await event.request.json();
    await gate;
    return new Response("done", { status });
  });
  return { resolve, open };
}

/**
 * An upload of `total` bytes that counts what has been pulled from it: nothing
 * is pulled until something reads, so `pulled` is the bytes the server has read
 * and `closed` says it was read to the end.
 * @param {number} total
 */
function countingUpload(total, chunkSize = 64 * 1024) {
  const stats = { pulled: 0, closed: false };
  const body = new ReadableStream({
    pull(controller) {
      if (stats.pulled < total) {
        const size = Math.min(chunkSize, total - stats.pulled);
        stats.pulled += size;
        controller.enqueue(new Uint8Array(size));
      } else {
        stats.closed = true;
        controller.close();
      }
    },
  }, { highWaterMark: 0 });
  return { body, stats };
}

/**
 * A stand-in for an archive route as it is since #1390's review (ruling 4):
 * after its role check (assumed passed here) it claims the slot itself, answers
 * archive_busy unread when it is taken, and otherwise reads the body and
 * answers. `work.ran` says whether the route's own work was reached;
 * `gate`, when given, holds the work open.
 * The real routes are run against this in archive-slot-role-check.test.mjs.
 * @param {{ gate?: Promise<unknown> }} [options]
 */
function claimingResolver({ gate } = {}) {
  const work = { ran: false };
  const resolve = vi.fn(async (event) => {
    const claim = slot.claimArchiveSlot(event.request);
    if (claim === null) return slot.archiveBusy();
    try {
      work.ran = true;
      await event.request.json();
      if (gate) await gate;
      return new Response("done", { status: 200 });
    } finally {
      claim.release();
    }
  });
  return { resolve, work };
}

/** A claiming route held open until `open()`. */
function gatedClaimingResolver() {
  let open = () => {};
  const gate = new Promise((resolve) => { open = () => resolve(undefined); });
  gates.push(open);
  return { ...claimingResolver({ gate }), open };
}

/** A resolve that reads the body and answers at once. */
function readingResolver(status = 200) {
  return vi.fn(async (event) => {
    await event.request.json();
    return new Response("done", { status });
  });
}

/**
 * The hook, with `resolve` where the route answers: behind the engine's route
 * for an archive route, Kit's own `resolve` for any other. The number travels
 * as a header, because the request is replaced on its way and several run at once.
 */
function drive({ event, resolve }) {
  if (!SLOT_ROUTES.includes(event.route.id)) return handle({ event, resolve });
  const number = String(standIns.size + 1);
  standIns.set(number, resolve);
  event.request.headers.set("x-test-stand-in", number);
  return handle({ event, resolve: () => { throw new Error("the engine answers this path, not Kit"); } });
}

/** Starts a handle and tracks it so a failing test cannot leave it hanging. */
function begin(event, resolve) {
  const promise = drive({ event, resolve });
  started.push(promise.catch(() => {}));
  return promise;
}

/** Waits until a gated resolve has been entered, i.e. the slot has been claimed. */
const entered = (resolve) => until("resolve to have been called", holds(() => expect(resolve).toHaveBeenCalled()));

/** The slot is free: an archive request now runs its route and is not refused. */
async function expectSlotFree(route = PREVIEW) {
  const resolve = readingResolver();
  const response = await drive({ event: eventFor(route), resolve });
  expect(response.status).toBe(200);
  expect(resolve).toHaveBeenCalledTimes(1);
}

/** @param {Response} response */
async function expectBusy(response) {
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("60");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("connection")).toBeNull();
  const { error } = await response.json();
  expect(error.code).toBe("archive_busy");
  expect(error.message).toEqual(expect.stringMatching(/\S/));
}

describe("hooks.server handle and the one-archive-at-a-time slot (#1316)", () => {
  beforeAll(async () => {
    ({ handle } = await import("../../web/src/hooks.server.js"));
    await import("orbit/server/http/mount");
    slot = await import("../../src/server/http/archive-slot.ts");
    ({ redirect } = await import("../../web/node_modules/@sveltejs/kit/src/exports/index.js"));
  }, COLD_IMPORT_TIMEOUT_MS);

  beforeEach(() => {
    delete process.env.ORBIT_FIXTURES;
    gates = [];
    started = [];
    standIns.clear();
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.getKeyState.mockReturnValue({ verdict: "usable", heldKeyId: "a".repeat(24) });
    mocks.readEffectiveMaintenance.mockResolvedValue({ effectivelyActive: false, expectedEndAt: null });
    mocks.getAuthConfig.mockReturnValue({ secureCookies: false });
    mocks.readSession.mockResolvedValue(administrator);
  });

  afterEach(async () => {
    for (const open of gates) open();
    await Promise.allSettled(started);
  });

  describe("a signed-in caller", () => {
    it("is refused at once with a 429 by the route while another archive request is in progress, and the route's work never runs", async () => {
      const first = gatedClaimingResolver();
      const running = begin(eventFor(PREVIEW), first.resolve);
      await until("slot.archiveSlotHeld() to be true", holds(() => expect(slot.archiveSlotHeld()).toBe(true)));

      for (const route of SLOT_ROUTES) {
        const second = claimingResolver();
        const refused = await drive({ event: eventFor(route), resolve: second.resolve });
        await expectBusy(refused);
        expect(second.work.ran).toBe(false);
      }

      first.open();
      expect((await running).status).toBe(200);
    });

    it("never buffers the refused caller's upload: it is answered, then read to its end and thrown away", async () => {
      const first = gatedClaimingResolver();
      begin(eventFor(IMPORT), first.resolve);
      await until("slot.archiveSlotHeld() to be true", holds(() => expect(slot.archiveSlotHeld()).toBe(true)));

      const chunks = 4;
      let pulled = 0;
      let closed = false;
      const body = new ReadableStream({
        pull(controller) {
          if (pulled < chunks) {
            pulled += 1;
            controller.enqueue(new Uint8Array(1024));
          } else {
            closed = true;
            controller.close();
          }
        },
      }, { highWaterMark: 0 });
      const event = eventFor(PREVIEW, { body });
      const second = claimingResolver();
      const refused = await drive({ event, resolve: second.resolve });

      await expectBusy(refused);
      expect(second.work.ran).toBe(false);
      await until("the refused body is drained", () => closed);
      expect(pulled).toBe(chunks);
      expect(closed).toBe(true);
    });

    it("gets in again once the first request has settled", async () => {
      const first = gatedResolver();
      const running = begin(eventFor(EXPORT), first.resolve);
      await entered(first.resolve);
      first.open();
      await running;

      await expectSlotFree(IMPORT);
      expect(slot.archiveSlotHeld()).toBe(false);
    });
  });

  /* Whether the route frees the slot when it fails, throws or loses its
     client is tested against the real routes, which claim and release it
     (archive-slot-role-check.test.mjs; #1792 T-F10). */
  describe("the body-limit step in front of an archive route", () => {
    it.each(SLOT_ROUTES)("when the body-limit step refuses a declared body one byte over the archive limit to %s with a 413", async (route) => {
      const { archiveBodyLimit } = await import("../../src/server/http/body-limit.ts");
      const resolve = readingResolver();
      const event = eventFor(route, { headers: { "content-length": String(archiveBodyLimit() + 1) } });
      const response = await drive({ event, resolve });
      expect(response.status).toBe(413);
      expect(resolve).not.toHaveBeenCalled();
      expect(slot.archiveSlotHeld()).toBe(false);
      await expectSlotFree(route);
    });
  });

  describe("a route that answers without reading its body", () => {
    /* An archive route takes up to the instance's upload limit; an ordinary route's own limit is far lower, so its body stays under it. */
    const ARCHIVE_BYTES = 3 * MIB;
    const ORDINARY_BYTES = 512 * 1024;
    const bytesFor = (route) => (SLOT_ROUTES.includes(route) ? ARCHIVE_BYTES : ORDINARY_BYTES);
    const drained = (stats, total) =>
      until("the upload is drained and closed", () => stats.pulled === total && stats.closed);

    it("an ordinary route answering 403 untouched: the browser's whole upload is still read away and thrown out", async () => {
      const { body, stats } = countingUpload(ORDINARY_BYTES);
      const resolve = vi.fn(async () => new Response("no", { status: 403 }));

      const response = await drive({ event: eventFor(ORDINARY, { body }), resolve });

      expect(response.status).toBe(403);
      expect(resolve).toHaveBeenCalledTimes(1);
      await drained(stats, ORDINARY_BYTES);
    });

    it("an archive route answering 503 untouched: the upload is read away and the slot is free", async () => {
      const { body, stats } = countingUpload(ARCHIVE_BYTES);
      const resolve = vi.fn(async () => new Response("down", { status: 503 }));

      const response = await drive({ event: eventFor(PREVIEW, { body }), resolve });

      expect(response.status).toBe(503);
      expect(resolve).toHaveBeenCalledTimes(1);
      await drained(stats, ARCHIVE_BYTES);
      expect(slot.archiveSlotHeld()).toBe(false);
      await expectSlotFree();
    });

    /* #1411 (U34.6, #1565's hooks Lows): a route that ENDS by throwing, without
       having read the body. A redirect is how a page or form route answers (kit's
       `redirect()` throws); an Error is a route that fell over. The upload is
       still read away and thrown out within a second, as it is for a response
       that was returned, and the slot is free after. */
    const THROWERS = [
      ["a thrown redirect", () => { redirect(303, "/home"); }],
      ["a thrown error", () => { throw new Error("the route fell over before it read anything"); }],
    ];

    it.each(THROWERS.flatMap(([name, thrower]) => [ORDINARY, PREVIEW].map((route) => [name, route, thrower])))(
      "%s on %s, body unread: the whole upload is read away and thrown out",
      async (_name, route, thrower) => {
        const total = bytesFor(route);
        const { body, stats } = countingUpload(total);
        const resolve = vi.fn(async () => { thrower(); });

        const outcome = await drive({ event: eventFor(route, { body }), resolve }).then(() => null, (error) => ({ error }));

        expect(resolve).toHaveBeenCalledTimes(1);
        expect(outcome, "the throw reaches the caller (kit turns it into the response)").not.toBeNull();
        await drained(stats, total);
        expect(slot.archiveSlotHeld()).toBe(false);
      },
    );

    it.each([ORDINARY, PREVIEW])("%s: a route that reads the body itself gets no error and its own response back", async (route) => {
      const total = bytesFor(route);
      const { body, stats } = countingUpload(total);
      const resolve = vi.fn(async (event) => {
        await event.request.arrayBuffer();
        return new Response("done", { status: 200 });
      });

      const response = await drive({ event: eventFor(route, { body }), resolve });

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("done");
      expect(stats.pulled).toBe(total);
      expect(stats.closed).toBe(true);
      expect(slot.archiveSlotHeld()).toBe(false);
    });

    it("a route that returns while still reading in the background keeps every byte it is reading", async () => {
      const { body, stats } = countingUpload(ORDINARY_BYTES);
      let received = 0;
      let finished = false;
      const resolve = vi.fn(async (event) => {
        const reader = event.request.body.getReader();
        void (async () => {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            received += value.byteLength;
          }
          finished = true;
        })();
        return new Response("accepted", { status: 202 });
      });

      const response = await drive({ event: eventFor(ORDINARY, { body }), resolve });

      expect(response.status).toBe(202);
      await until("the request finished", () => finished);
      expect(received).toBe(ORDINARY_BYTES);
      expect(stats.pulled).toBe(ORDINARY_BYTES);
    });

    it("a GET has no body to drain: nothing happens and the response comes back as it was", async () => {
      const resolve = vi.fn(async () => new Response("fine", { status: 200 }));
      const event = eventFor("/home", { body: null, method: "GET" });
      expect(event.request.body).toBeNull();

      const response = await drive({ event, resolve });

      expect(response.status).toBe(200);
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(await response.text()).toBe("fine");
    });
  });

  describe("every other route", () => {
    it.each([ORDINARY, "/home"])("%s is unaffected while the slot is held", async (route) => {
      const first = gatedResolver();
      begin(eventFor(PREVIEW), first.resolve);
      await entered(first.resolve);

      const other = vi.fn(async () => new Response("fine", { status: 200 }));
      const response = await drive({ event: eventFor(route), resolve: other });

      expect(response.status).toBe(200);
      expect(other).toHaveBeenCalledTimes(1);
      first.open();
    });
  });

  /* #1566: the archive routes take a multipart upload. The slot and the body
     limit sit in front of the route unchanged, so the client's real upload
     meets them exactly as the JSON body did. */
  describe("the client's multipart upload (#1566)", () => {
    const MULTIPART = "multipart/form-data; boundary=----orbit-1566-hooks";

    it("is refused at once with 429 archive_busy by the route while another archive request is in progress", async () => {
      const first = gatedClaimingResolver();
      const running = begin(eventFor(PREVIEW), first.resolve);
      await until("slot.archiveSlotHeld() to be true", holds(() => expect(slot.archiveSlotHeld()).toBe(true)));

      for (const route of [PREVIEW, IMPORT]) {
        const { body } = countingUpload(256 * 1024);
        const second = claimingResolver();
        const refused = await drive({ event: eventFor(route, { body, headers: { "content-type": MULTIPART } }), resolve: second.resolve });
        await expectBusy(refused);
        expect(second.work.ran).toBe(false);
      }
      first.open();
      await running;
    });

    it.each([PREVIEW, IMPORT])("answers 413 request_too_large to a declared Content-Length over archiveBodyLimit() on %s", async (route) => {
      const { archiveBodyLimit } = await import("../../src/server/http/body-limit.ts");
      const resolve = vi.fn(async () => new Response("ran"));
      const event = eventFor(route, { headers: { "content-type": MULTIPART, "content-length": String(archiveBodyLimit() + 1) } });
      const response = await drive({ event, resolve });
      expect(response.status).toBe(413);
      expect((await response.json()).error.code).toBe("request_too_large");
      expect(resolve).not.toHaveBeenCalled();
      expect(slot.archiveSlotHeld()).toBe(false);
    });
  });
});
