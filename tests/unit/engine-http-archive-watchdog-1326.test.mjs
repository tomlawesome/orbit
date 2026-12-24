import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { until } from "../../scripts/test-wait.mjs";
import { ask, context, countedBody, engineHttp, route } from "../support/engine-http.mjs";

/*
 * #1326 slice 4, ADR-0035 F: the archive body's stall watchdog is a step of
 * the engine's router, after the trailing slash and before the body limit. It
 * is on for one of the three archive routes, a POST, with a body, from a
 * caller with a session, and no session is read for anything else. A session
 * read that fails counts as no session: the route then gives its own answer.
 *
 * Seen from outside. A request whose length is declared goes through the body
 * limit as the same Request, so a handler that is given another one was given
 * the watched copy. Mocked are only the session and the configuration the
 * read asks for, and the upload limit, which has a database behind it.
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;
const MIB = 1_048_576;
const STALL = "ORBIT_ARCHIVE_BODY_STALL_MS";

const mocks = vi.hoisted(() => ({ readSession: vi.fn(), getAuthConfig: vi.fn() }));
vi.mock("orbit/lib/auth/session", () => ({ readSession: mocks.readSession, requireSession: vi.fn(), assertCsrf: vi.fn() }));
vi.mock("orbit/lib/env", () => ({ getAuthConfig: mocks.getAuthConfig }));
vi.mock("orbit/server/upload-limit", () => ({ readEffectiveUploadLimit: async () => 50 * 1_048_576 }));

const PREVIEW = "/api/portable-archives/preview";
const IMPORT = "/api/portable-archives/import";
const EXPORT = "/api/households/[householdId]/portable-archives";
const WATCHED = [PREVIEW, IMPORT, EXPORT];
const pathOf = (id) => id.replace(/\[\w+\]/gu, "x1");
const CONFIG = { secureCookies: false };

let createRouter;
let api;
let archiveBodyLimit;
let savedStall;
beforeAll(async () => {
  // First, alone: Vitest registers the vi.mock calls during the first import, and
  // another started at the same moment can load the real modules instead.
  await import("orbit/lib/app-error");
  ({ createRouter } = await engineHttp("router"));
  ({ api } = await engineHttp("wrap"));
  ({ archiveBodyLimit } = await engineHttp("body-limit"));
}, COLD_IMPORT_TIMEOUT_MS);

beforeEach(() => {
  savedStall = process.env[STALL];
  delete process.env[STALL];
  mocks.readSession.mockReset().mockResolvedValue({ user: { id: "u1" } });
  mocks.getAuthConfig.mockReset().mockReturnValue(CONFIG);
});
afterEach(() => {
  vi.useRealTimers();
  if (savedStall === undefined) delete process.env[STALL];
  else process.env[STALL] = savedStall;
});

/** A small body whose length is declared, so the limit hands the same Request on. */
const small = (id, { method = "POST", path = pathOf(id) } = {}) =>
  ask(path, { method, body: new Uint8Array(8), headers: { "content-length": "8", cookie: "orbit-session=token", "x-kept": "yes" } });

/** Sends `request` to a table of the one route, and answers what its handler was given. */
async function given(id, request) {
  let seen;
  const handler = async (event) => {
    seen = event.request;
    return new Response(String((await event.request.arrayBuffer()).byteLength));
  };
  const answer = await createRouter([route(id, { GET: handler, POST: handler, PUT: handler, DELETE: handler })]).handle(request, context());
  return { answer, seen, watched: seen !== undefined && seen !== request };
}

/** A route that takes its body in whole, wrapped as the engine wraps it, so a body that fails is answered in its envelope. */
const taking = (id) => createRouter([route(id, { POST: api(async ({ request }) => new Response(String((await request.arrayBuffer()).byteLength))) })]);
/** The harness is on with nothing to say, so no encryption key is asked for. */
const noKey = () => context({ harness: () => undefined });

/** A body the test feeds: what it queues is sent, and it ends only when told to. */
function fedBody() {
  const state = { cancelled: undefined };
  let controller;
  const stream = new ReadableStream({
    start(one) { controller = one; },
    cancel(reason) { state.cancelled = reason ?? "no reason"; },
  }, { highWaterMark: 0 });
  return {
    stream,
    state,
    send: (bytes) => controller.enqueue(new Uint8Array(bytes)),
    end: () => controller.close(),
    /** Whether everything sent has been taken. */
    taken: () => controller.desiredSize === 0,
  };
}

describe("the watchdog is on", () => {
  it.each(WATCHED)("POST %s with a body and a session: the handler gets the body whole, through a watched copy", async (id) => {
    const { answer, seen, watched } = await given(id, small(id));
    expect(watched).toBe(true);
    expect(await answer.text()).toBe("8");
    expect(seen.method).toBe("POST");
    expect(seen.headers.get("x-kept")).toBe("yes");
    expect(new URL(seen.url).pathname).toBe(pathOf(id));
    expect(mocks.readSession).toHaveBeenCalledTimes(1);
  });

  it("asks for the session by the request's own cookies and the auth configuration", async () => {
    await given(IMPORT, small(IMPORT));
    const [cookies, config] = mocks.readSession.mock.calls[0];
    expect(cookies.get("orbit-session")).toBe("token");
    expect(config).toBe(CONFIG);
  });

  it("goes by the engine's route, not by the words of the path", async () => {
    const { watched } = await given(IMPORT, small(IMPORT, { path: "/api/portable%2Darchives/import" }));
    expect(watched).toBe(true);
  });
});

describe("the watchdog is off", () => {
  it.each([
    ["there is no session", () => mocks.readSession.mockResolvedValue(null)],
    ["the session read fails", () => mocks.readSession.mockRejectedValue(new Error("no database"))],
    ["the session read throws", () => mocks.readSession.mockImplementation(() => { throw new Error("no database"); })],
    ["the auth configuration cannot be read", () => mocks.getAuthConfig.mockImplementation(() => { throw new Error("not configured"); })],
  ])("when %s: the route still runs, on the request as it came, and gives its own answer", async (_what, arrange) => {
    for (const id of WATCHED) {
      arrange();
      const { answer, watched } = await given(id, small(id));
      expect(watched, id).toBe(false);
      expect(answer.status).toBe(200);
      expect(await answer.text()).toBe("8");
    }
  });

  it.each(WATCHED.flatMap((id) => ["PUT", "DELETE"].map((method) => [method, id])))("%s %s, with a body: no session is read", async (method, id) => {
    const { answer, watched } = await given(id, small(id, { method }));
    expect(answer.status).toBe(200);
    expect(watched).toBe(false);
    expect(mocks.readSession).not.toHaveBeenCalled();
  });

  it.each(WATCHED.flatMap((id) => ["POST", "GET"].map((method) => [method, id])))("%s %s, with no body: no session is read", async (method, id) => {
    const { answer, watched } = await given(id, ask(pathOf(id), { method }));
    expect(answer.status).toBe(200);
    expect(watched).toBe(false);
    expect(mocks.readSession).not.toHaveBeenCalled();
  });

  it("POST with a body to every other route of the engine's own table: no session is read", async () => {
    const { routes } = await engineHttp("routes");
    const others = routes.map(({ id }) => id).filter((id) => !WATCHED.includes(id));
    expect(others.length).toBeGreaterThan(40);
    expect(routes.map(({ id }) => id), "the table has the three").toEqual(expect.arrayContaining(WATCHED));
    for (const id of others) {
      const { answer, watched } = await given(id, small(id));
      expect(answer.status, id).toBe(200);
      expect(watched, id).toBe(false);
    }
    expect(mocks.readSession).not.toHaveBeenCalled();
    expect(mocks.getAuthConfig).not.toHaveBeenCalled();
  });

  it("a path the engine has no route for: no session is read", async () => {
    expect(await createRouter([route("/api/a", {})]).handle(small(IMPORT), context())).toBeNull();
    expect(mocks.readSession).not.toHaveBeenCalled();
  });
});

describe("its place among the router's steps", () => {
  it.each(WATCHED)("comes after the trailing slash: POST %s/ is a 308 that reads no session, and the body is read away", async (id) => {
    const { stream, state } = countedBody(MIB);
    const POST = vi.fn();
    const answer = await createRouter([route(id, { POST })]).handle(ask(`${pathOf(id)}/`, { method: "POST", body: stream }), context());
    expect(answer.status).toBe(308);
    expect(mocks.readSession).not.toHaveBeenCalled();
    expect(POST).not.toHaveBeenCalled();
    await until("the body is read to its end", () => state.ended);
  });

  it.each(WATCHED)("comes before the body limit: a declared length over the limit of %s has had its session read when the 413 is given", async (id) => {
    const { stream, state } = countedBody(MIB);
    const POST = vi.fn();
    const headers = { "content-length": String(archiveBodyLimit() + 1) };
    const answer = await createRouter([route(id, { POST })]).handle(ask(pathOf(id), { method: "POST", body: stream, headers }), context());
    expect(answer.status).toBe(413);
    expect((await answer.json()).error.code).toBe("request_too_large");
    expect(POST).not.toHaveBeenCalled();
    expect(mocks.readSession).toHaveBeenCalledTimes(1);
    await until("the refused body is read to its end", () => state.ended);
    expect(state.cancelled).toBeUndefined();
  });

  it("wraps the body before the limit does: one with no declared length is a 413 at the limit, and what is left of it is read away, not cut", async () => {
    /* The export's own body is small JSON, so its limit is one a test can pass. Were the limit the inner of the two, it would cancel the source. */
    const { stream, state } = countedBody(4 * MIB);
    const answer = await taking(EXPORT).handle(ask(pathOf(EXPORT), { method: "POST", body: stream }), noKey());
    expect(answer.status).toBe(413);
    expect(await answer.json()).toMatchObject({ error: { code: "request_too_large" } });
    await until("what is left is read to its end", () => state.ended);
    expect(state.cancelled).toBeUndefined();
  });
});

describe("a body that stalls", () => {
  /* Asked for first, so that without the watchdog these fail at once for that reason, and not one by one at their time limit. */
  beforeAll(async () => { await engineHttp("archive-slot"); }, COLD_IMPORT_TIMEOUT_MS);

  const LENGTHS = [["a declared length", { "content-length": "16" }], ["no declared length", {}]];

  it.each(WATCHED.flatMap((id) => LENGTHS.map(([what, headers]) => [id, what, headers])))(
    "%s, with %s: is answered 408 after the configured stall, and what comes later is read away",
    async (id, _what, headers) => {
      process.env[STALL] = "20";
      const body = fedBody();
      body.send(8);
      /* Nothing more comes, so an answer at all is the watchdog's. */
      const answer = await taking(id).handle(ask(pathOf(id), { method: "POST", body: body.stream, headers }), noKey());
      expect(answer.status).toBe(408);
      expect(answer.headers.get("cache-control")).toContain("no-store");
      expect(await answer.json()).toEqual({ error: { code: "request_timeout", message: "The archive failed to upload, please try again." } });

      expect(body.state.cancelled, "the sender is not cut off").toBeUndefined();
      body.send(8);
      await until("the late bytes are taken", () => body.taken());
      body.end();
    },
  );

  it.each([undefined, "", "0", "-5", "1.5", "soon"])("allows 30 s when the setting is %j", async (value) => {
    if (value !== undefined) process.env[STALL] = value;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const body = fedBody();
    let reading;
    const started = new Promise((resolve) => { reading = resolve; });
    let failure;
    const POST = async ({ request }) => {
      const read = request.arrayBuffer().then(() => "read", (error) => { failure = error; return "failed"; });
      reading();
      return new Response(await read);
    };
    const answer = createRouter([route(IMPORT, { POST })]).handle(ask(IMPORT, { method: "POST", body: body.stream, headers: { "content-length": "8" } }), context());
    await started;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(await (await answer).text()).toBe("failed");
    expect(failure).toMatchObject({ code: "request_timeout", status: 408 });
    body.end();
  });

  it("with no session is not put under the watchdog: the stall time passes and the route is still waiting for its byte", async () => {
    mocks.readSession.mockResolvedValue(null);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const body = fedBody();
    let reading;
    const started = new Promise((resolve) => { reading = resolve; });
    const POST = async ({ request }) => {
      const read = request.arrayBuffer();
      reading();
      return new Response(String((await read).byteLength));
    };
    const answer = createRouter([route(IMPORT, { POST })]).handle(ask(IMPORT, { method: "POST", body: body.stream, headers: { "content-length": "8" } }), context());
    await started;
    await vi.advanceTimersByTimeAsync(120_000);
    body.send(8);
    body.end();
    expect(await (await answer).text()).toBe("8");
  });
});

/*
 * The upload lanes and the claimed requests are kept in memory, so a second
 * copy of the module that holds them would be a second set of lanes: two
 * uploads of one account at a time, and a slot nobody can see is taken.
 */
describe("one copy of what the archive routes keep in memory", () => {
  const ROOT = fileURLToPath(new URL("../../", import.meta.url));
  // chunk-inputs: src/** web/src/**
  const sources = ["src", "web/src"].flatMap((folder) => readdirSync(`${ROOT}${folder}`, { recursive: true })
    .map((name) => `${folder}/${String(name)}`)
    .filter((name) => /\.(?:js|mjs|ts|svelte)$/u.test(name) && !/\.test\.\w+$/u.test(name)));
  /** The file's code, its comments taken out. */
  const code = (name) => readFileSync(`${ROOT}${name}`, "utf8").replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|\s)\/\/.*$/gmu, "$1");
  const holding = (pattern) => sources.filter((name) => pattern.test(code(name)));

  it("exactly one module holds the upload lanes, and it is the engine's", () => {
    expect(sources.length).toBeGreaterThan(500);
    expect(holding(/\blanes\s*(?::[^=;]+)?=\s*new Map\b/u)).toEqual(["src/server/http/archive-slot.ts"]);
    expect(holding(/\bfunction claimUploadLane\b|\bclaimUploadLane\s*=/u)).toEqual(["src/server/http/archive-slot.ts"]);
  });

  it("exactly one module holds the claimed requests, and it is the engine's", () => {
    expect(holding(/\bheldRequests\s*(?::[^=;]+)?=\s*new WeakMap\b/u)).toEqual(["src/server/http/archive-slot.ts"]);
    expect(holding(/\bfunction holdArchiveSlot\b|\bholdArchiveSlot\s*=/u)).toEqual(["src/server/http/archive-slot.ts"]);
  });

  it("nothing under web/src names the archive slot or the upload helper in its code", () => {
    const naming = holding(/["'`][^"'`\n]*\/archive-(?:slot|upload)(?:\.\w+)?["'`]/u);
    expect(naming.filter((name) => name.startsWith("web/"))).toEqual([]);
    expect(naming.some((name) => name.startsWith("src/server/http/")), "the search finds the engine's own").toBe(true);
  });

  it.each(["archive-slot.js", "archive-upload.js", "body-limit.js"])("web/src/lib/server/%s is gone", (name) => {
    expect(existsSync(`${ROOT}web/src/lib/server/${name}`)).toBe(false);
  });

  it("the 13 route files are gone from web/src/routes/api", () => {
    const left = [
      "documents/[documentId]", "documents/[documentId]/download", "documents/[documentId]/preview", "documents/[documentId]/restore",
      "households/[householdId]/documents", "households/[householdId]/item-document-inspection", "households/[householdId]/item-document-preview",
      "households/[householdId]/items/[itemId]/documents", "households/[householdId]/portable-archives", "households/[householdId]/portable-archives/[jobId]/retry",
      "portable-archives/[archiveId]/download", "portable-archives/import", "portable-archives/preview",
    ].filter((name) => existsSync(`${ROOT}web/src/routes/api/${name}/+server.js`));
    expect(left).toEqual([]);
  });

  it("the shell's preview-response.js keeps the placeholder alone", async () => {
    const shell = await import("../../web/src/lib/server/preview-response.js");
    expect(Object.keys(shell)).toEqual(["placeholderResponse"]);
  });
});
