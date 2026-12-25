/*
 * The engine's HTTP modules (#1326), reached by a computed path: their tests
 * were written before them, and a literal import of a file that is not there
 * stops every other test of the file, and the CI input list, instead of
 * failing one test with a reason.
 */

/** `src/server/http/<name>.ts`, e.g. `router`, `routes/about`. */
export function engineHttp(name) {
  // chunk-inputs: src/**
  return import(/* @vite-ignore */ new URL(`../../src/server/http/${name}.ts`, import.meta.url).href);
}

/** `web/src/lib/server/<name>.js`. */
export function shellServer(name) {
  // chunk-inputs: web/src/lib/server/*.js
  return import(/* @vite-ignore */ new URL(`../../web/src/lib/server/${name}.js`, import.meta.url).href);
}

export const ORIGIN = "http://127.0.0.1:3000";

/** A route of the table: the module is what the handler's file would export. */
export const route = (id, module) => ({ id, load: async () => module });

/** What the shell passes with every request. */
export const context = (over = {}) => ({ clientAddress: () => "192.0.2.7", ...over });

/** @param {string} path @param {RequestInit & { json?: unknown }} [init] */
export function ask(path, { json, ...init } = {}) {
  const headers = new Headers(init.headers);
  if (json !== undefined) headers.set("content-type", "application/json");
  return new Request(`${ORIGIN}${path}`, {
    ...init,
    method: init.method ?? (json === undefined ? "GET" : "POST"),
    headers,
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    ...(init.body instanceof ReadableStream ? { duplex: "half" } : {}),
  });
}

/**
 * A body that is made only as it is read. `read` counts its bytes, `ended`
 * says it was read to its end, `cancelled` holds the reason it was cut short.
 */
export function countedBody(total, { chunk = 64 * 1024 } = {}) {
  const state = { read: 0, ended: false, cancelled: undefined };
  const stream = new ReadableStream({
    pull(controller) {
      if (state.read < total) {
        const size = Math.min(chunk, total - state.read);
        state.read += size;
        controller.enqueue(new Uint8Array(size));
      } else {
        state.ended = true;
        controller.close();
      }
    },
    cancel(reason) {
      state.cancelled = reason ?? "no reason";
    },
  }, { highWaterMark: 0 });
  return { stream, state };
}
