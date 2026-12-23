/* The fixture answers for routes the engine serves (#1326, ADR-0035 D).
 *
 * The engine ships no fixture data. Under the test harness hooks.server.js
 * passes `harness` to the engine's mount, which asks it after matching the
 * route and before the key gate, and runs the real handler when it has no
 * answer. A route still in web/ keeps its own `fixture` option (api.js).
 */
import { json } from "@sveltejs/kit";

import { ABOUT_FIXTURE } from "$lib/data/fixtures/about.js";
import { SYSTEM_STATUS_FIXTURE } from "$lib/data/fixtures/system-status.js";

/** @typedef {import("orbit/lib/contract").ApiEvent} ApiEvent */

const NO_STORE = { headers: { "cache-control": "no-store" } };

/**
 * By route id, then by method.
 *
 * @type {Record<string, Record<string, (event: ApiEvent) => Response | Promise<Response>>>}
 */
export const fixtureRoutes = {
  "/api/about": { GET: () => json({ about: ABOUT_FIXTURE }, NO_STORE) },
  "/api/system-status": { GET: () => json({ status: SYSTEM_STATUS_FIXTURE }, NO_STORE) },
  /* The list is empty, as `/api/settings/tour` answers "already taken":
     screenshots stay still. */
  "/api/whats-new": { GET: () => json({ version: null, releases: [] }, NO_STORE) },
};

/**
 * The interceptor: the fixture for a matched route, or undefined for "run the
 * real handler". Own properties only, so no route or method can name one that
 * every object has.
 *
 * @type {import("orbit/lib/contract").ApiHarness}
 */
export function harness({ id, method }, event) {
  const methods = Object.hasOwn(fixtureRoutes, id) ? fixtureRoutes[id] : {};
  return Object.hasOwn(methods, method) ? methods[method](event) : undefined;
}
