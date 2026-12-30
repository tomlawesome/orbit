/* The engine's router (#1326, ADR-0035 F): a static table of route ids, each
 * with a handler module loaded on its first request, and for every matched
 * request the same steps in the same order: the trailing slash, the archive
 * body's watchdog, the body limit, the method, the handler, a drain of what
 * was not read, the cookies.
 *
 * It answers as SvelteKit did, to the header, because no answer may change by
 * a handler moving (tests/integration/api-answers-1326.test.ts holds that).
 */
import type { ApiContext, ApiEvent, ApiHarnessAnswer } from "@/server/http/types";
import { DOCUMENT_MAX_BYTES_CEILING } from "@/server/documents/config";
import { isArchiveSlotRequest, watchArchiveBody } from "@/server/http/archive-slot";
import { bodyLimitFor, discardBody, limitRequestBody } from "@/server/http/body-limit";
import { noteRequestKind } from "@/server/http/address-limits";
import { requestAddress } from "@/server/http/client-address";
import { cookieJar } from "@/server/http/cookies";

/** What a handler module exports under each method. A wrapped handler takes the harness; an unwrapped one ignores it. */
type RouteHandler = (event: ApiEvent, harness?: (event: ApiEvent) => ApiHarnessAnswer) => Response | Promise<Response>;

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"] as const;
type RouteModule = Partial<Record<(typeof METHODS)[number], RouteHandler>>;

export type ApiRoute = { id: string; load: () => Promise<RouteModule> };

/** One part of a pattern: fixed text, or a whole `[name]`. */
type Part = { text: string } | { name: string };

const encoder = new TextEncoder();

/**
 * The parts of a route id. Anything but fixed text or a whole `[name]` is
 * refused when the table is built: a pattern this router does not understand
 * must stop the start, not match the wrong thing.
 */
function partsOf(id: string): Part[] {
  if (!id.startsWith("/")) throw new Error(`route ${id}: a pattern starts with a slash`);
  return id.slice(1).split("/").map((part) => {
    const name = /^\[([A-Za-z_][A-Za-z0-9_]*)\]$/u.exec(part)?.[1];
    if (name !== undefined) return { name };
    if (part === "" || /[[\]()]/u.test(part)) throw new Error(`route ${id}: "${part}" is not a pattern this router takes`);
    return { text: part };
  });
}

/** Whether some path would match both patterns. */
function overlap(one: Part[], other: Part[]): boolean {
  return one.length === other.length && one.every((part, index) => {
    const against = other[index];
    return !("text" in part) || !("text" in against) || part.text === against.text;
  });
}

/**
 * The path's parts, decoded the way SvelteKit decodes them: `decodeURI` first,
 * leaving `%25` alone, so an escaped slash stays inside its part and nothing
 * is decoded twice. Null when it does not decode.
 */
function pathParts(pathname: string): string[] | null {
  try {
    return pathname.split("%25").map(decodeURI).join("%25").slice(1).split("/");
  } catch {
    return null;
  }
}

/**
 * The path a page-data request asks about, or null when the path is no such
 * request: SvelteKit takes `/__data.json` off, and turns `.html__data.json`
 * into `.html`, before it looks for a route. Read from the raw path, so an
 * escaped spelling is an ordinary part of it, there and here.
 */
function pageDataPath(pathname: string): string | null {
  if (pathname.endsWith(".html__data.json")) return pathname.slice(0, -"__data.json".length);
  return pathname.endsWith("/__data.json") ? pathname.slice(0, -"/__data.json".length) : null;
}

/** The values of a pattern's names in a path, or null when the path is another's. */
function match(pattern: Part[], parts: string[]): Record<string, string> | null {
  if (pattern.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (const [index, part] of pattern.entries()) {
    const given = parts[index];
    if ("text" in part) {
      if (part.text !== given) return null;
    } else {
      if (given === "") return null;
      try {
        params[part.name] = decodeURIComponent(given);
      } catch {
        return null;
      }
    }
  }
  return params;
}

/** SvelteKit's own redirect to the path without its slash. Relative, so a path prefix the app cannot see is kept. */
function withoutSlash({ pathname, search }: URL): Response {
  const last = pathname.slice(0, -1).split("/").at(-1);
  return new Response(null, { status: 308, headers: { location: `../${last}${search}`, "x-sveltekit-normalize": "1" } });
}

function methodNotAllowed(module: RouteModule, method: string): Response {
  const allowed: string[] = METHODS.filter((name) => module[name]);
  if (module.GET && !module.HEAD) allowed.push("HEAD");
  /* Bytes, not text: text would add a content-type, and SvelteKit sends none. */
  const body = encoder.encode(`${method} method not allowed`);
  return new Response(body, { status: 405, headers: { allow: allowed.join(", "), "content-length": String(body.byteLength) } });
}

/**
 * The administrator's upload size limit (#1285), read only for an upload
 * route's request; imported on demand, so a request that is not an upload
 * never loads the database client here.
 */
async function readUploadLimit(): Promise<number> {
  const { readEffectiveUploadLimit } = await import("@/server/upload-limit");
  return readEffectiveUploadLimit();
}

/**
 * Whether the caller has a session, for the watchdog below. `readSession`
 * rather than `requireSession`, and any failure (no auth configured, no
 * database) counts as none: the route then gives its own answer.
 */
async function hasSession(request: Request): Promise<boolean> {
  try {
    const { readSession } = await import("@/lib/auth/session");
    const { getAuthConfig } = await import("@/lib/env");
    return Boolean(await readSession(cookieJar(request.headers), getAuthConfig()));
  } catch {
    return false;
  }
}

/**
 * ONE ARCHIVE AT A TIME (#1316). The slot itself is claimed by the preview
 * or import route, once its household role check has passed (#1390
 * review, ruling 4), and by the document worker's export job, never by the
 * export POST, which only records the job (#1774, ADR-0047); so a
 * signed-in person with no right to the household never holds it; a
 * preview or import claims it only once its file is spooled to disk
 * (#1792), so the watchdog here now bounds the spool phase, not a held
 * slot. Here a signed-in caller's archive body is only put under the stall
 * watchdog, before the body limit; without a session the route's
 * own write() answers 401 unread. ./archive-slot.ts has the routes and the
 * reasons. No session is read for any other route or method.
 */
async function watchUpload(request: Request, pattern: string): Promise<Request> {
  return isArchiveSlotRequest(pattern, request) && (await hasSession(request)) ? watchArchiveBody(request) : request;
}

/**
 * Per-route request body limits (#1285), ahead of every later step: the image
 * turns adapter-node's own limit off (BODY_SIZE_LIMIT=Infinity, #1390), so
 * this is the one gate and holds each route to its own. ./body-limit.ts has
 * the routes and limits. A Response is the refusal; a Request is the one to
 * carry on with. A null pattern is a path no route has.
 */
export async function holdBody(request: Request, pattern: string | null, context?: Partial<ApiContext>): Promise<Request | Response> {
  if (request.body === null) return request;
  /* The fixture harness has no database, so the read could only fail, and
     bodyLimitFor falls back to the ceiling. It fails slowly, though: each
     try waits out the driver's reconnect back-off, seconds at a time once a
     run has sent a few uploads, and the Add form's stage at the pick (#1437)
     waits behind it. So the harness takes the ceiling without asking. */
  const uploadLimit = context?.harness ? async () => DOCUMENT_MAX_BYTES_CEILING : readUploadLimit;
  return limitRequestBody(request, await bodyLimitFor(pattern, uploadLimit));
}

/**
 * Reads away an upload the route answered without reading (#1316).
 *
 * A route may refuse before it reads: a stale CSRF token, maintenance, the
 * key gate, a signed-out redirect. Node would read such a body away itself
 * once the answer is sent, but adapter-node's early data listener stops it,
 * so the upload sits paused and a browser still sending it never sees the
 * answer -- Firefox reports a network error instead. So the answer goes first
 * and the rest is read and thrown away after it, the same as the 413 and 429.
 *
 * Kit 3's own `setResponse` also drains an unread body after the answer, for
 * every response, including its CSRF 403, which runs before the shell's hook.
 * Neither drain has a byte cap, on purpose: a cap could only stop by
 * cancelling the body, and cancelling destroys the request before the answer
 * is written, which is the Firefox failure this exists to prevent. This one is
 * bounded in time instead: `discardBody` cancels a body that sends no byte for
 * 30 s (#1390). Node's `requestTimeout` no longer bounds either, because the
 * shim turns it off so a slow archive upload can finish
 * (scripts/web-server.mjs); kit's own drain has no stall cut of its own
 * (#1411, U34.5 of #1565).
 *
 * Call it in a `finally`, because a redirect or an error is thrown, not
 * returned. A locked body is left alone: a route is still reading it, in the
 * background or through a clone. A used one has been read to its end. The
 * response is not touched; a route must not hand the unread body on without
 * reading or locking it first (an answer built from `request.body`, or a
 * reader started on a later tick, would find it drained).
 */
export function drainUnread(request: Request): void {
  const { body, bodyUsed } = request;
  if (body !== null && !body.locked && !bodyUsed) void discardBody(request);
}

/** The answer with the jar's lines after any the handler wrote itself. Rebuilt, because a redirect's headers cannot be changed. */
function withCookies(response: Response, lines: string[]): Response {
  if (lines.length === 0) return response;
  const headers = new Headers(response.headers);
  for (const line of lines) headers.append("set-cookie", line);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** The answer to a HEAD: the same status and headers, and the body nobody will read cancelled. */
function withoutBody(response: Response): Response {
  if (response.body !== null && !response.body.locked) response.body.cancel().catch(() => undefined);
  return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function createRouter(routes: readonly ApiRoute[]) {
  const table = routes.map((route) => ({ ...route, parts: partsOf(route.id) }));
  table.forEach((route, index) => {
    const twin = table.slice(0, index).find((earlier) => overlap(earlier.parts, route.parts));
    if (twin) throw new Error(`routes ${twin.id} and ${route.id} can match the same path`);
  });

  /** The steps after the limit; `request` is the one the limit handed back. */
  async function run(route: ApiRoute, params: Record<string, string>, request: Request, url: URL, context: ApiContext): Promise<Response> {
    const module = await route.load();
    const asked = METHODS.find((name) => name === request.method);
    const method = asked === "HEAD" && !module.HEAD ? "GET" : asked;
    const handler = method && module[method];
    if (!method || !handler) return methodNotAllowed(module, request.method);

    const cookies = cookieJar(request.headers);
    const from = () => {
      const found = requestAddress(context.clientAddress(), request.headers.get("x-forwarded-for"));
      noteRequestKind(found.kind);
      return found;
    };
    const event: ApiEvent = {
      request,
      url,
      params,
      cookies,
      route: { id: route.id },
      getClientAddress: () => from().address,
      addressLimitKey: () => {
        try {
          return from().limitKey;
        } catch {
          return null;
        }
      },
    };
    const { harness } = context;
    const answer = await handler(event, harness && ((given) => harness({ id: route.id, method }, given)));
    return withCookies(answer, cookies.setCookieHeaders());
  }

  return {
    /** The answer, or null when no route has the path: then it is the caller's, untouched. */
    async handle(request: Request, context: ApiContext): Promise<Response | null> {
      const url = new URL(request.url);
      const pageData = pageDataPath(url.pathname);
      const parts = pathParts(pageData ?? url.pathname);
      if (parts === null) return null;
      /* One trailing slash still finds its route, and is sent to the path without it. */
      const slash = parts.length > 1 && parts.at(-1) === "";
      if (slash) parts.pop();
      for (const route of table) {
        const params = match(route.parts, parts);
        if (params === null) continue;
        let held: Request | Response = request;
        try {
          if (slash && pageData === null) return withoutSlash(url);
          const watched = await watchUpload(request, route.id);
          held = watched;
          held = await holdBody(watched, route.id, context);
          if (held instanceof Response) return request.method === "HEAD" ? withoutBody(held) : held;
          /* A route with no page has no page data, whatever the method: empty, as SvelteKit's. */
          if (pageData !== null) return new Response(null, { status: 404 });
          const answer = await run(route, params, held, url, context);
          return request.method === "HEAD" ? withoutBody(answer) : answer;
        } finally {
          drainUnread(held instanceof Request ? held : request);
        }
      }
      return null;
    },
  };
}
