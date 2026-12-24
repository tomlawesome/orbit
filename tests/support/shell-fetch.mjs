/*
 * SvelteKit's `event.fetch`, for tests of the web shell's hook and page loads
 * (#1326 slice 6b). A path under /api/ is answered by the engine's own router
 * and route table, with whatever the test has mocked behind them; any other
 * path goes to the `fetch` the event already had, a page the test stands in
 * for, so that spy counts pages alone.
 *
 * What it does as SvelteKit 3.1 does (src/runtime/server/fetch.js): resolves
 * the address against the page's, sends the browser's cookies, gives a POST
 * the page's origin and a GET none, and copies each Set-Cookie to the event.
 */
export const CSRF = "csrf-token";
const COOKIES = ["orbit-session", "orbit-invite", "orbit-invited"].flatMap((name) => [name, `__Host-${name}`]);
const calls = new WeakMap();

/** Every request the event has sent the engine, oldest first: `{ line: "GET /api/…", request, body }`. */
export const asked = (event) => calls.get(event);
export const linesAsked = (event) => asked(event).map(({ line }) => line);

/** @param {string} line one Set-Cookie line, as the engine writes it */
function toJar(jar, line) {
  const [pair, ...rest] = line.split("; ");
  const at = pair.indexOf("=");
  const options = {};
  for (const part of rest) {
    const [name, value] = part.split("=");
    if (name === "Max-Age") options.maxAge = Number(value);
    else if (name === "SameSite") options.sameSite = value.toLowerCase();
    else options[name[0].toLowerCase() + name.slice(1)] = value ?? true;
  }
  jar.set(pair.slice(0, at), decodeURIComponent(pair.slice(at + 1)), options);
}

/**
 * The event, with SvelteKit's `fetch`. `answers` stands in for the engine by
 * path: a function of the request that returns a response or throws.
 */
export function withEngine(event, answers = {}) {
  const sent = [];
  calls.set(event, sent);
  event.isSubRequest ??= false;
  event.fetch = new Proxy(event.fetch ?? (() => { throw new Error("no page was expected to be fetched"); }), {
    async apply(page, self, args) {
      const [input, init] = args;
      const here = event.url ?? new URL("http://orbit.invalid/");
      const request = input instanceof Request ? new Request(input, init) : new Request(new URL(input, here), init);
      const { pathname, search } = new URL(request.url);
      if (!pathname.startsWith("/api/")) return Reflect.apply(page, self, args);

      const reads = request.method === "GET" || request.method === "HEAD";
      if (reads) request.headers.delete("origin");
      else if (!request.headers.has("origin")) request.headers.set("origin", here.origin);
      const cookie = COOKIES.map((name) => [name, event.cookies?.get?.(name)]).filter(([, value]) => value).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("; ");
      if (cookie) request.headers.set("cookie", cookie);
      sent.push({ line: `${request.method} ${pathname}${search}`, request, body: reads ? "" : await request.clone().text() });

      const response = answers[pathname] ? await answers[pathname](request) : await fromEngine(request, event);
      for (const line of response.headers.getSetCookie()) toJar(event.cookies, line);
      return response;
    },
  });
  return event;
}

/** The event SvelteKit makes for a page that `event.fetch` asks for: marked as nested, with `locals` of its own and the same `fetch`. */
export function subRequest(event, id) {
  const url = new URL(id, event.url);
  return { ...event, isSubRequest: true, route: { id }, url, request: new Request(url), locals: {} };
}

async function fromEngine(request, event) {
  /* Loaded here and one after the other: a test may have reset the modules,
     and first imports together can load a real module where a mock belongs. */
  const { createRouter } = await import("../../src/server/http/router");
  const { routes } = await import("../../src/server/http/routes");
  const response = await createRouter(routes).handle(request, { clientAddress: () => event.getClientAddress?.() ?? "192.0.2.7" });
  if (response === null) throw new Error(`the engine has no route for ${request.url}`);
  return response;
}

/**
 * `orbit/lib/auth/session` with the test's own `readSession` behind it: the
 * other reads and checks the routes make, by the same rule as the real ones.
 */
export function sessionModule(readSession) {
  const read = async (...args) => {
    const session = await readSession(...args);
    /* Every real session has an end; the same object, so a test can still tell it apart. */
    return session ? Object.assign(session, { expiresAt: session.expiresAt ?? new Date("2030-01-01T00:00:00.000Z") }) : session;
  };
  /* These two throw at once, as the real ones do, but a plain error: a refusal here is a 500, not a 403. */
  const assertSameOrigin = (headers) => { if (!headers.get("origin")) throw new Error("no origin"); };
  return {
    readSession: read,
    requireSession: async (...args) => {
      const session = await read(...args);
      if (session) return session;
      /* Asked for now, so it is the class the route compares with after a test has reset the modules. */
      const { AuthError } = await import("../../src/lib/auth/errors");
      throw new AuthError("session_required", "Sign in to continue", 401);
    },
    csrfTokenForSession: () => CSRF,
    assertSameOrigin,
    assertCsrf: (headers) => {
      assertSameOrigin(headers);
      if (headers.get("x-csrf-token") !== CSRF) throw new Error("no CSRF token");
    },
  };
}

/** The three ways a call to the engine fails, as `answers` for `withEngine`. The texts must reach no page and no log. */
export const PRIVATE_TEXT = "connect ECONNREFUSED database.invalid";
export const FAILURES = [
  ["is answered with a 500", () => Response.json({ error: { code: "internal_error", message: PRIVATE_TEXT } }, { status: 500 })],
  ["is answered with a 200 nobody can read", () => new Response(`<!doctype html>${PRIVATE_TEXT}`, { status: 200 })],
  ["is thrown", () => { throw new Error(PRIVATE_TEXT); }],
];

/** SvelteKit's redirect, by its shape: `@sveltejs/kit` does not resolve from tests/. */
export const isRedirect = (thrown) => typeof thrown?.location === "string" && thrown.status >= 300 && thrown.status < 400;
