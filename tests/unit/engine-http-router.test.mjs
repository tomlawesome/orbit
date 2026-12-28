import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { until } from "../../scripts/test-wait.mjs";
import { ask, context, countedBody, engineHttp, ORIGIN, route } from "../support/engine-http.mjs";

/*
 * #1326, ADR-0035 F: the engine's router. A static table of Kit's own route
 * ids, matched the way Kit matched them, and for every matched request the
 * same steps in the same order: 308, body limit, method, handler, drain,
 * cookies. What the wire showed before the move is held by
 * tests/integration/api-answers-1326.test.ts; this holds the rules.
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;
const MIB = 1_048_576;

const mocks = vi.hoisted(() => ({ uploadLimit: 50 * 1_048_576 }));
vi.mock("orbit/server/upload-limit", () => ({ readEffectiveUploadLimit: async () => mocks.uploadLimit }));

let createRouter;
beforeAll(async () => {
  ({ createRouter } = await engineHttp("router"));
}, COLD_IMPORT_TIMEOUT_MS);
beforeEach(() => {
  mocks.uploadLimit = 50 * MIB;
});

const text = (value) => () => new Response(value);
/** The event a request reached, or null when no route has its path. */
async function eventOf(ids, path) {
  let seen;
  const GET = (event) => {
    seen = event;
    return new Response("ok");
  };
  const answer = await createRouter(ids.map((id) => route(id, { GET }))).handle(ask(path), context());
  return answer === null ? null : seen;
}

describe("the table", () => {
  it.each([
    ["a rest part", "/api/files/[...path]"],
    ["an optional part", "/api/files/[[path]]"],
    ["a matcher", "/api/files/[id=uuid]"],
    ["text before a name", "/api/files/v[id]"],
    ["text after a name", "/api/files/[id].json"],
    ["two names in one part", "/api/files/[a]-[b]"],
    ["a name with nothing in it", "/api/files/[]"],
  ])("refuses %s: %s", (_what, id) => {
    expect(() => createRouter([route(id, { GET: text("x") })])).toThrow();
  });

  it.each([
    ["the same pattern twice", "/api/a", "/api/a"],
    ["two names in one place", "/api/a/[x]", "/api/a/[y]"],
    ["fixed text and a name in one place", "/api/a/new", "/api/a/[x]"],
    ["patterns that cross", "/api/[x]/one", "/api/two/[y]"],
  ])("refuses two patterns one path can match: %s", (_what, one, other) => {
    expect(() => createRouter([route(one, {}), route(other, {})])).toThrow();
    expect(() => createRouter([route(other, {}), route(one, {})])).toThrow();
  });

  it("takes patterns that only look alike", () => {
    expect(() => createRouter([
      route("/api/a", {}),
      route("/api/a/[x]", {}),
      route("/api/a/[x]/one", {}),
      route("/api/a/[x]/two", {}),
      route("/api/a/fixed/three", {}),
    ])).not.toThrow();
  });

  it("takes every route id of today, all in one table", () => {
    const contract = readFileSync(new URL("./api-route-set-contract.test.mjs", import.meta.url), "utf8");
    const list = /^const EXPECTED_ROUTES = \[\n([\s\S]*?)^\]\.sort\(\);$/mu.exec(contract)?.[1] ?? "";
    const ids = [...list.matchAll(/^ {2}"([^"]+)",$/gmu)].map((match) => match[1]);
    expect(ids.length).toBeGreaterThan(50);
    expect(() => createRouter(ids.map((id) => route(id, {})))).not.toThrow();
  });

  it("loads nothing when it is built", () => {
    const load = vi.fn(async () => ({}));
    createRouter([{ id: "/api/a", load }]);
    expect(load).not.toHaveBeenCalled();
  });
});

describe("matching a path", () => {
  it("gives the handler the pattern as its route id, the URL and the request", async () => {
    const event = await eventOf(["/api/documents/[documentId]/download"], "/api/documents/d1/download?as=file");
    expect(event.route.id).toBe("/api/documents/[documentId]/download");
    expect(event.params).toEqual({ documentId: "d1" });
    expect(event.url).toBeInstanceOf(URL);
    expect(event.url.href).toBe(`${ORIGIN}/api/documents/d1/download?as=file`);
    expect(event.request.url).toBe(event.url.href);
  });

  it("fills several names", async () => {
    const event = await eventOf(["/api/households/[householdId]/items/[itemId]/documents"], "/api/households/h1/items/i2/documents");
    expect(event.params).toEqual({ householdId: "h1", itemId: "i2" });
  });

  it("finds a route past a neighbour that shares its first parts", async () => {
    const ids = ["/api/a/fixed/two", "/api/a/[x]/one"];
    expect((await eventOf(ids, "/api/a/fixed/one")).route.id).toBe("/api/a/[x]/one");
    expect((await eventOf(ids, "/api/a/fixed/two")).route.id).toBe("/api/a/fixed/two");
  });

  it.each([
    ["%2F stays inside the value", "a%2Fb", "a/b"],
    ["%3F and %23 too", "a%3Fb%23c", "a?b#c"],
    ["%25 is a percent sign", "100%25", "100%"],
    ["and is decoded once only", "%2525", "%25"],
    ["%252F is not a slash", "a%252Fb", "a%2Fb"],
    ["UTF-8", "caf%C3%A9", "café"],
    ["a space", "a%20b", "a b"],
    ["a plus is a plus", "a+b", "a+b"],
  ])("decodes a value as Kit does: %s", async (_what, sent, value) => {
    const event = await eventOf(["/api/documents/[documentId]/download"], `/api/documents/${sent}/download`);
    expect(event.params).toEqual({ documentId: value });
    expect(event.url.pathname, "the URL is left as it was sent").toBe(`/api/documents/${sent}/download`);
  });

  it("decodes fixed text before it compares it", async () => {
    expect((await eventOf(["/api/about"], "/api/%61bout")).route.id).toBe("/api/about");
  });

  it.each([
    ["an unknown path", "/api/nothing-here"],
    ["more than the pattern has", "/api/about/more"],
    ["less than the pattern has", "/api"],
    ["another case", "/api/About"],
    ["%2F where a slash belongs", "/api%2Fabout"],
    ["%2F at the end", "/api/about%2F"],
    ["an empty value", "/api/documents//download"],
    ["a real slash in a value", "/api/documents/a/b/download"],
    ["two trailing slashes", "/api/about//"],
    ["a trailing slash on an unknown path", "/api/nothing-here/"],
    ["an undecodable path", "/api/%E0%A4%A"],
    ["an undecodable value", "/api/documents/%E0%A4%A/download"],
    ["a page", "/home"],
  ])("answers null for %s, for the shell to answer", async (_what, path) => {
    expect(await eventOf(["/api/about", "/api/documents/[documentId]/download"], path)).toBeNull();
  });

  it("leaves a request it does not answer alone: body unread, nothing loaded, harness not asked", async () => {
    const load = vi.fn(async () => ({ POST: text("x") }));
    const harness = vi.fn();
    const { stream, state } = countedBody(2 * MIB);
    const request = ask("/api/nothing-here", { method: "POST", body: stream });

    expect(await createRouter([{ id: "/api/about", load }]).handle(request, context({ harness }))).toBeNull();
    expect(request.bodyUsed).toBe(false);
    expect(request.body.locked).toBe(false);
    expect(state).toMatchObject({ read: 0, cancelled: undefined });
    expect(load).not.toHaveBeenCalled();
    expect(harness).not.toHaveBeenCalled();
  });
});

describe("a trailing slash", () => {
  const router = () => createRouter([
    route("/api/about", { GET: text("about") }),
    route("/api/documents/[documentId]/download", { GET: text("file") }),
  ]);

  /* The headers are Kit's, to the letter: relative, so a path prefix the app
     cannot see is kept (kit:src/runtime/server/respond.js:414-425). */
  it.each([
    ["/api/about/", "../about", "/api/about"],
    ["/api/about/?", "../about", "/api/about"],
    ["/api/about/?a=1&b=%2F%20x", "../about?a=1&b=%2F%20x", "/api/about?a=1&b=%2F%20x"],
    ["/api/documents/a%2Fb/download/", "../download", "/api/documents/a%2Fb/download"],
  ])("%s is a 308 to %s", async (from, location, to) => {
    const request = ask(from);
    const answer = await router().handle(request, context());
    expect(answer.status).toBe(308);
    expect(Object.fromEntries(answer.headers)).toEqual({ location, "x-sveltekit-normalize": "1" });
    expect(new URL(location, request.url).href).toBe(`${ORIGIN}${to}`);
    expect(await answer.text()).toBe("");
  });

  it("comes before the method, whatever it is", async () => {
    for (const method of ["DELETE", "OPTIONS", "POST"]) {
      expect((await router().handle(ask("/api/about/", { method }), context())).status, method).toBe(308);
    }
  });
});

describe("the method", () => {
  const every = Object.fromEntries(["DELETE", "PATCH", "PUT", "POST", "GET"].map((name) => [name, text(name)]));

  it.each([
    ["GET alone", { GET: text("x") }, "POST", "GET, HEAD"],
    ["POST alone", { POST: text("x") }, "GET", "POST"],
    ["four, exported in another order", { DELETE: text("x"), PATCH: text("x"), POST: text("x"), GET: text("x") }, "PUT", "GET, POST, PATCH, DELETE, HEAD"],
    ["OPTIONS, which nothing exports", every, "OPTIONS", "GET, POST, PUT, PATCH, DELETE, HEAD"],
    ["HEAD with no GET", { POST: text("x") }, "HEAD", "POST"],
  ])("answers 405 with Allow: %s", async (_what, module, method, allow) => {
    const answer = await createRouter([route("/api/a", module)]).handle(ask("/api/a", { method }), context());
    expect(answer.status).toBe(405);
    expect(answer.headers.get("allow")).toBe(allow);
    if (method !== "HEAD") {
      const said = `${method} method not allowed`;
      expect(await answer.text()).toBe(said);
      expect(answer.headers.get("content-length")).toBe(String(said.length));
      expect(answer.headers.get("content-type"), "Kit sends none").toBeNull();
    }
    expect([...answer.headers.keys()].filter((name) => name.startsWith("access-control-")), "one origin: no CORS").toEqual([]);
  });

  it("runs the handler of each method", async () => {
    const router = createRouter([route("/api/a", every)]);
    for (const method of Object.keys(every)) {
      expect(await (await router.handle(ask("/api/a", { method }), context())).text()).toBe(method);
    }
  });

  it("HEAD runs GET, keeps its status and headers, and cancels its body", async () => {
    const { stream, state } = countedBody(4 * MIB);
    const GET = vi.fn((event) => {
      event.cookies.set("seen", "1", { path: "/", maxAge: 60 });
      return new Response(stream, { status: 203, headers: { "content-length": String(4 * MIB), "x-kept": "yes" } });
    });
    const answer = await createRouter([route("/api/a", { GET })]).handle(ask("/api/a", { method: "HEAD" }), context());

    expect(GET).toHaveBeenCalledTimes(1);
    expect(GET.mock.calls[0][0].request.method).toBe("HEAD");
    expect(answer.status).toBe(203);
    expect(answer.headers.get("content-length")).toBe(String(4 * MIB));
    expect(answer.headers.get("x-kept")).toBe("yes");
    expect(answer.headers.getSetCookie()).toEqual(["seen=1; Max-Age=60; Path=/"]);
    expect(answer.body).toBeNull();
    await until("the body nobody will read is cancelled", () => state.cancelled !== undefined);
    expect(state.ended).toBe(false);
  });

  it("HEAD runs a route's own HEAD when it has one", async () => {
    const GET = vi.fn(text("get"));
    const HEAD = vi.fn(() => new Response(null, { headers: { "x-own": "1" } }));
    const answer = await createRouter([route("/api/a", { GET, HEAD })]).handle(ask("/api/a", { method: "HEAD" }), context());
    expect(answer.headers.get("x-own")).toBe("1");
    expect(GET).not.toHaveBeenCalled();
  });
});

describe("the body limit, by route id", () => {
  const PREVIEW = "/api/households/[householdId]/item-document-preview";
  const previewPath = "/api/households/h1/item-document-preview";
  const size = async ({ request }) => new Response(String((await request.arrayBuffer()).byteLength));
  const router = () => createRouter([route("/api/a", { POST: size }), route(PREVIEW, { POST: size })]);
  const declared = (path, bytes, method = "POST") => ask(path, { method, body: new Uint8Array(bytes), headers: { "content-length": String(bytes) } });

  it("gives an upload route its own larger limit, and every other route the small one", async () => {
    expect(await (await router().handle(declared(previewPath, 2 * MIB), context())).text()).toBe(String(2 * MIB));

    const refused = await router().handle(declared("/api/a", 2 * MIB), context());
    expect(refused.status).toBe(413);
    expect(await refused.json()).toMatchObject({ error: { code: "request_too_large" } });
  });

  it("gives an archive route room for a whole household", async () => {
    const IMPORT = "/api/portable-archives/import";
    const POST = vi.fn(text("taken"));
    const answer = await createRouter([route(IMPORT, { POST })]).handle(
      ask(IMPORT, { method: "POST", body: countedBody(1024).stream, headers: { "content-length": String(1024 * MIB) } }), context());
    expect(answer.status).toBe(200);
  });

  it("holds an upload to the administrator's limit", async () => {
    mocks.uploadLimit = MIB;
    const refused = await router().handle(declared(previewPath, 2 * MIB), context());
    expect(refused.status).toBe(413);
    expect(await refused.json()).toMatchObject({ error: { code: "document_too_large" } });
  });

  it("a route takes exactly its limit", async () => {
    expect((await router().handle(declared("/api/a", MIB), context())).status).toBe(200);
  });

  it("refuses before the handler runs, and then reads the body away", async () => {
    const POST = vi.fn(text("ran"));
    const { stream, state } = countedBody(2 * MIB);
    const request = ask("/api/a", { method: "POST", body: stream, headers: { "content-length": String(2 * MIB) } });

    const answer = await createRouter([route("/api/a", { POST })]).handle(request, context());

    expect(answer.status).toBe(413);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(POST).not.toHaveBeenCalled();
    await until("the refused body is read to its end", () => state.ended);
    expect(state.cancelled).toBeUndefined();
  });

  it("passes a body with no declared length on as it comes, and fails it at the limit", async () => {
    const { stream, state } = countedBody(4 * MIB);
    let failure;
    const POST = async ({ request }) => {
      failure = await request.arrayBuffer().then(() => null, (error) => error);
      return new Response("handled");
    };
    await createRouter([route("/api/a", { POST })]).handle(ask("/api/a", { method: "POST", body: stream }), context());
    expect(failure).toMatchObject({ code: "request_too_large", status: 413 });
    expect(state.read, "it stopped at the limit").toBeLessThan(2 * MIB);
  });

  it("comes after the trailing slash and before the method", async () => {
    expect((await router().handle(declared("/api/a/", 2 * MIB), context())).status).toBe(308);
    expect((await router().handle(declared("/api/a", 2 * MIB, "PUT"), context())).status).toBe(413);
    expect((await router().handle(declared("/api/a", 10, "PUT"), context())).status).toBe(405);
  });
});

describe("the request body", () => {
  it("reaches the handler as the same Request, unread", async () => {
    const { stream, state } = countedBody(MIB);
    const request = ask("/api/a", { method: "POST", body: stream, headers: { "content-length": String(MIB) } });
    let before;
    const POST = async (event) => {
      before = { same: event.request === request, used: event.request.bodyUsed, read: state.read };
      await event.request.arrayBuffer();
      return new Response("ok");
    };
    await createRouter([route("/api/a", { POST })]).handle(request, context());
    expect(before).toEqual({ same: true, used: false, read: 0 });
  });

  it("streams in: the handler has the first piece while the sender still holds the last", async () => {
    let finish;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("first"));
        finish = () => {
          controller.enqueue(new TextEncoder().encode("last"));
          controller.close();
        };
      },
    });
    const POST = async ({ request }) => {
      const reader = request.body.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      finish();
      const last = new TextDecoder().decode((await reader.read()).value);
      return new Response(`${first} ${last}`);
    };
    const answer = await createRouter([route("/api/a", { POST })]).handle(ask("/api/a", { method: "POST", body }), context());
    expect(await answer.text()).toBe("first last");
  });

  it.each([["declared", { "content-length": "1024" }], ["not declared", {}]])("keeps the reader's signal, length %s", async (_what, headers) => {
    const gone = new AbortController();
    let signal;
    const POST = ({ request }) => {
      signal = request.signal;
      return new Response("ok");
    };
    await createRouter([route("/api/a", { POST })]).handle(
      ask("/api/a", { method: "POST", body: countedBody(1024).stream, headers, signal: gone.signal }), context());
    expect(signal.aborted).toBe(false);
    gone.abort();
    expect(signal.aborted).toBe(true);
  });

  it.each([
    ["the handler answered without reading it", { POST: () => new Response("no", { status: 401 }) }],
    ["the route has no such method", { GET: () => new Response("x") }],
    ["the handler threw", { POST: () => { throw new Error("planted"); } }],
  ])("is read away when %s", async (_what, module) => {
    const { stream, state } = countedBody(MIB);
    /* What a throw becomes is the wrapper's business; the drain happens either way. */
    await createRouter([route("/api/a", module)]).handle(ask("/api/a", { method: "POST", body: stream, headers: { "content-length": String(MIB) } }), context()).catch(() => undefined);
    await until("the unread body is read to its end", () => state.ended);
    expect(state.cancelled, "cancelling it would drop the connection before the answer").toBeUndefined();
  });

  it("does not make the answer wait for the drain", async () => {
    let release;
    let ended = false;
    const body = new ReadableStream({
      async pull(controller) {
        await new Promise((resolve) => { release = resolve; });
        ended = true;
        controller.close();
      },
    }, { highWaterMark: 0 });
    const answer = await createRouter([route("/api/a", { POST: () => new Response("no", { status: 401 }) })])
      .handle(ask("/api/a", { method: "POST", body, headers: { "content-length": "10" } }), context());
    expect(answer.status).toBe(401);
    expect(ended).toBe(false);
    await until("the drain has asked for the body", () => release !== undefined);
    release();
    await until("the body ends", () => ended);
  });

  it("is left alone while a handler is still reading it after its answer", async () => {
    const { stream, state } = countedBody(256 * 1024);
    let reader;
    const POST = ({ request }) => {
      reader = request.body.getReader();
      return new Response("started", { status: 202 });
    };
    const answer = await createRouter([route("/api/a", { POST })]).handle(
      ask("/api/a", { method: "POST", body: stream, headers: { "content-length": String(256 * 1024) } }), context());
    expect(answer.status).toBe(202);
    let bytes = 0;
    for (let part = await reader.read(); !part.done; part = await reader.read()) bytes += part.value.byteLength;
    expect(bytes).toBe(256 * 1024);
    expect(state.ended).toBe(true);
  });
});

describe("the answer", () => {
  const get = (GET, over) => createRouter([route("/api/a", { GET })]).handle(ask("/api/a"), context(over));

  it("streams out: its first piece is read while the rest does not exist yet", async () => {
    let more;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("first"));
        more = () => {
          controller.enqueue(new TextEncoder().encode("second"));
          controller.close();
        };
      },
    });
    const answer = await get((event) => {
      event.cookies.set("a", "1", { path: "/" });
      return new Response(stream);
    });
    const reader = answer.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
    more();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("second");
  });

  it.each([["with a cookie", true], ["without one", false]])("a reader that leaves cancels the stream, %s", async (_what, cookie) => {
    const { stream, state } = countedBody(64 * MIB);
    const answer = await get((event) => {
      if (cookie) event.cookies.set("a", "1", { path: "/" });
      return new Response(stream);
    });
    const reader = answer.body.getReader();
    await reader.read();
    await reader.cancel("the reader left");
    await until("the source hears of it", () => state.cancelled !== undefined);
    expect(state.cancelled).toBe("the reader left");
    expect(state.read, "nothing was read ahead into memory").toBeLessThan(MIB);
  });

  it("carries one Set-Cookie line for each cookie, after the ones the handler wrote itself", async () => {
    const answer = await get((event) => {
      event.cookies.set("one", "1", { path: "/", httpOnly: true });
      event.cookies.set("two", "2", { path: "/" });
      return new Response("x", { headers: { "set-cookie": "own=0; Path=/" } });
    });
    expect(answer.headers.getSetCookie()).toEqual(["own=0; Path=/", "one=1; Path=/; HttpOnly", "two=2; Path=/"]);
  });

  it("carries its cookies when its own headers cannot be changed", async () => {
    const answer = await get((event) => {
      event.cookies.set("one", "1", { path: "/" });
      return Response.redirect(`${ORIGIN}/home`, 303);
    });
    expect(answer.status).toBe(303);
    expect(answer.headers.get("location")).toBe(`${ORIGIN}/home`);
    expect(answer.headers.getSetCookie()).toEqual(["one=1; Path=/"]);
  });

  it("carries none when none was set, and one request's never reach another", async () => {
    const router = createRouter([route("/api/a", {
      GET: ({ url, cookies }) => {
        if (url.search) cookies.set("one", "1", { path: "/" });
        return new Response("x");
      },
    })]);
    expect((await router.handle(ask("/api/a?set"), context())).headers.getSetCookie()).toHaveLength(1);
    expect((await router.handle(ask("/api/a"), context())).headers.getSetCookie()).toEqual([]);
  });

  it("gives the handler the request's cookies", async () => {
    const router = createRouter([route("/api/a", { GET: ({ cookies }) => new Response(cookies.get("orbit-session")) })]);
    expect(await (await router.handle(ask("/api/a", { headers: { cookie: "x=1; orbit-session=token" } }), context())).text()).toBe("token");
  });
});

describe("the reader's address", () => {
  const forwarded = { headers: { "x-forwarded-for": "198.51.100.9", "x-real-ip": "198.51.100.9", forwarded: "for=198.51.100.9" } };
  const address = (clientAddress) => createRouter([route("/api/a", {
    GET: (event) => {
      try {
        return new Response(JSON.stringify(event.getClientAddress()));
      } catch (error) {
        return new Response(`threw ${error.message}`);
      }
    },
  })]).handle(ask("/api/a", forwarded), context({ clientAddress })).then((answer) => answer.text());

  it("is the one the shell gives, and no forwarded-for header changes it", async () => {
    expect(await address(() => "192.0.2.7")).toBe('"192.0.2.7"');
  });

  it("may be null, or a throw, which the handler sees", async () => {
    expect(await address(() => null)).toBe("null");
    expect(await address(() => { throw new Error("no address"); })).toBe("threw no address");
  });

  it("is asked for only by a handler that wants it", async () => {
    const clientAddress = vi.fn(() => { throw new Error("no address"); });
    const answer = await createRouter([route("/api/a", { GET: text("fine") })]).handle(ask("/api/a"), context({ clientAddress }));
    expect(await answer.text()).toBe("fine");
    expect(clientAddress).not.toHaveBeenCalled();
  });
});

describe("loading on demand", () => {
  it("loads the matched route's module only, on its first request", async () => {
    const loads = [];
    const table = ["/api/a", "/api/b", "/api/c/[id]"].map((id) => ({
      id,
      load: async () => {
        loads.push(id);
        return { GET: text(id) };
      },
    }));
    const router = createRouter(table);
    expect(loads).toEqual([]);
    await router.handle(ask("/api/nothing-here"), context());
    expect(loads).toEqual([]);
    expect(await (await router.handle(ask("/api/c/1"), context())).text()).toBe("/api/c/[id]");
    expect(new Set(loads)).toEqual(new Set(["/api/c/[id]"]));
  });
});

/*
 * #1326 slice 1: Kit strips `/__data.json` (and turns `.html__data.json` into
 * `.html`) before it looks for a route, and a route with no page then answers
 * an empty 404 without its handler. The suffix is read from the raw path, so
 * an escaped spelling is no suffix. What the wire shows is held by the
 * page-data cases of tests/integration/api-answers-1326.test.ts.
 */
describe("SvelteKit's page-data suffix", () => {
  const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
  const every = () => Object.fromEntries(["GET", "POST", "PUT", "PATCH", "DELETE"].map((name) => [name, vi.fn(text(name))]));
  const empty404 = async (answer) => {
    expect(answer).not.toBeNull();
    expect(answer.status).toBe(404);
    expect(answer.headers.get("content-type"), "Kit sends none").toBeNull();
    expect(answer.headers.get("location")).toBeNull();
    expect(answer.headers.get("allow")).toBeNull();
    expect(await answer.text()).toBe("");
  };

  it.each(METHODS)("answers an empty 404 to %s on a route, and runs no handler", async (method) => {
    const module = every();
    const answer = await createRouter([route("/api/about", module)]).handle(ask("/api/about/__data.json", { method }), context());
    await empty404(answer);
    for (const handler of Object.values(module)) expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    ["/__data.json after the path", "/api/about/__data.json"],
    ["/__data.json after the path, with a query", "/api/about/__data.json?a=1&b=%2F"],
    [".html__data.json becomes .html: a route that has it", "/api/page.html__data.json"],
    ["one trailing slash left by the strip", "/api/about//__data.json"],
    ["/__data.json after an id", "/api/a/i1/__data.json"],
    [".html__data.json after an id", "/api/a/i1.html__data.json"],
    ["an id that is itself fixed text", "/api/a/about/__data.json"],
  ])("matches the stripped path: %s", async (_what, path) => {
    const module = every();
    const ids = ["/api/about", "/api/page.html", "/api/a/[id]"];
    await empty404(await createRouter(ids.map((id) => route(id, module))).handle(ask(path), context()));
    for (const handler of Object.values(module)) expect(handler).not.toHaveBeenCalled();
  });

  it("never runs a [id] route with the id __data.json, and gives the parent path no route of its own", async () => {
    const GET = vi.fn(text("ran"));
    expect(await createRouter([route("/api/a/[id]", { GET })]).handle(ask("/api/a/__data.json"), context())).toBeNull();
    expect(GET).not.toHaveBeenCalled();
    /* With a route at the parent path the same request has a page-less route to answer. */
    await empty404(await createRouter([route("/api/a", { GET }), route("/api/a/[id]", { GET })]).handle(ask("/api/a/__data.json"), context()));
    expect(GET).not.toHaveBeenCalled();
  });

  it.each([
    ["no route has the stripped path", "/api/nothing-here/__data.json"],
    ["no route has it after .html is put back", "/api/nothing.html__data.json"],
    ["more than the pattern has", "/api/about/more/__data.json"],
    ["the suffix alone", "/__data.json"],
    ["the suffix stripped once only", "/api/about/__data.json/__data.json"],
  ])("answers null, as for any path the engine does not have: %s", async (_what, path) => {
    const GET = vi.fn(text("ran"));
    expect(await createRouter([route("/api/about", { GET })]).handle(ask(path), context())).toBeNull();
    expect(GET).not.toHaveBeenCalled();
  });

  it.each([
    ["/__data.json spelled with %5F", "/api/a/%5F_data.json", "__data.json"],
    ["/__data.json spelled with %5f", "/api/a/%5f_data.json", "__data.json"],
  ])("takes an escaped spelling as an ordinary part of the path: %s", async (_what, path, id) => {
    const GET = vi.fn(() => new Response("ran"));
    const router = createRouter([route("/api/a/[id]", { GET })]);
    const answer = await router.handle(ask(path), context());
    expect(await answer.text()).toBe("ran");
    expect(GET.mock.calls[0][0].params).toEqual({ id });
  });

  it("takes an escaped spelling in the fixed text of a route as ordinary too", async () => {
    expect(await createRouter([route("/api/about", { GET: text("x") })]).handle(ask("/api/about/%5F_data.json"), context())).toBeNull();
  });

  it("reads the suffix from the raw path: a query that looks like one is no suffix", async () => {
    const GET = vi.fn(text("ran"));
    const answer = await createRouter([route("/api/about", { GET })]).handle(ask("/api/about?next=/__data.json"), context());
    expect(await answer.text()).toBe("ran");
  });

  it.each([
    ["x-sveltekit-invalidated", "/api/about/__data.json?x-sveltekit-invalidated=1"],
    ["x-sveltekit-trailing-slash", "/api/about/__data.json?x-sveltekit-trailing-slash=1"],
    ["both", "/api/about/__data.json?x-sveltekit-trailing-slash=1&x-sveltekit-invalidated=01"],
  ])("gives the same 404 with %s in the query", async (_what, path) => {
    const GET = vi.fn(text("ran"));
    await empty404(await createRouter([route("/api/about", { GET })]).handle(ask(path), context()));
    expect(GET).not.toHaveBeenCalled();
  });

  it("holds the route's body limit first: a body over it is refused with 413 and the handler does not run", async () => {
    const POST = vi.fn(text("ran"));
    const { stream, state } = countedBody(2 * MIB);
    const request = ask("/api/a/__data.json", { method: "POST", body: stream, headers: { "content-length": String(2 * MIB) } });
    const answer = await createRouter([route("/api/a", { POST })]).handle(request, context());
    expect(answer.status).toBe(413);
    expect(await answer.json()).toMatchObject({ error: { code: "request_too_large" } });
    expect(POST).not.toHaveBeenCalled();
    await until("the refused body is read to its end", () => state.ended);
    expect(state.cancelled).toBeUndefined();
  });

  it("holds an upload route to its own larger limit, and to the administrator's", async () => {
    const PREVIEW = "/api/households/[householdId]/item-document-preview";
    const path = "/api/households/h1/item-document-preview/__data.json";
    const body = () => ask(path, { method: "POST", body: countedBody(2 * MIB).stream, headers: { "content-length": String(2 * MIB) } });
    await empty404(await createRouter([route(PREVIEW, { POST: text("x") })]).handle(body(), context()));
    mocks.uploadLimit = MIB;
    const refused = await createRouter([route(PREVIEW, { POST: text("x") })]).handle(body(), context());
    expect(refused.status).toBe(413);
    expect(await refused.json()).toMatchObject({ error: { code: "document_too_large" } });
  });

  it.each([
    ["a method the route has", "POST", { POST: () => new Response("no", { status: 401 }) }],
    ["a method the route lacks", "PUT", { GET: text("x") }],
  ])("reads an unread body away, as on every other answer: %s", async (_what, method, module) => {
    const { stream, state } = countedBody(MIB);
    const answer = await createRouter([route("/api/a", module)]).handle(ask("/api/a/__data.json", { method, body: stream, headers: { "content-length": String(MIB) } }), context());
    await empty404(answer);
    await until("the unread body is read to its end", () => state.ended);
    expect(state.cancelled, "cancelling it would drop the connection before the answer").toBeUndefined();
  });

  it("leaves a body it does not answer for unread", async () => {
    const { stream, state } = countedBody(MIB);
    const request = ask("/api/nothing-here/__data.json", { method: "POST", body: stream });
    expect(await createRouter([route("/api/about", {})]).handle(request, context())).toBeNull();
    expect(request.bodyUsed).toBe(false);
    expect(state.read).toBe(0);
  });
});
