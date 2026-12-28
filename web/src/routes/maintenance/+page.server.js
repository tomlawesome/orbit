import { env } from "$env/dynamic/private";
import { redirect } from "@sveltejs/kit";

import {
  MAINTENANCE_FIXTURE,
  MAINTENANCE_FIXTURE_ONE,
  MAINTENANCE_KEY_FIXTURE,
  MAINTENANCE_KEY_FIXTURE_CONTACT,
} from "$lib/data/fixtures/maintenance.js";
import { askEngine, unanswered } from "$lib/server/ask-engine.js";

const NOTICE = "/api/maintenance";

/**
 * What the maintenance screen shows, from `GET /api/maintenance`: one route,
 * two kinds of closure.
 *
 * `kind: "key"` (#1405) is Orbit holding no usable encryption key, decided
 * first: no entries and no expected return (nothing says when the key will
 * be back), and the instance's public contact address when one is set,
 * because it is the one address Orbit can still read and the only one a
 * member can be pointed at while nobody can sign in. It never goes home: the
 * operator's window being closed says nothing about the key. A verdict not
 * yet taken counts as no key, as at every other gate.
 *
 * `kind: "window"` is the operator's open window's public timeline (#526).
 * This page used to be prerendered so it could be served with nothing behind
 * it. It now carries what the operator has published, which lives in the
 * database — and so does the fact of maintenance itself: the guard that puts
 * a reader here read the same database a moment ago. Nothing is lost by
 * reading it again.
 *
 * Off maintenance there is nothing to show, so the reader goes home: the
 * common way to arrive here is to reload the screen once the window has
 * closed, and being back in is the right answer to that. The 503 and
 * `no-store` on the answer while maintenance is on are the hook's (ADR-0013
 * decision 2); `no-store` is set here too so a direct visit is never cached
 * either.
 *
 * Unless the hook itself asked for this screen (`isSubRequest`): a gate has
 * closed the address the reader wanted, and a redirect would reach them as a
 * 503 with nothing in it. So "nothing to show", an answer from a moment after
 * the gate's, draws the plain screen instead: the key's when the hook could
 * not see a usable key, otherwise a window with no entries and no time.
 *
 * Under the fixture harness the screen renders a known window: three entries
 * by default, or `?entries=one` for the one-entry state; `?kind=key` draws the
 * key screen, and `?kind=key&contact=1` the same with a contact address.
 * Unreachable in production twice over (#773).
 *
 * @type {import("./$types").PageServerLoad}
 */
export async function load({ url, locals, setHeaders, fetch, isSubRequest }) {
  if (env.ORBIT_FIXTURES === "1") {
    if (url.searchParams.get("kind") === "key") {
      return { maintenance: url.searchParams.get("contact") === "1" ? MAINTENANCE_KEY_FIXTURE_CONTACT : MAINTENANCE_KEY_FIXTURE };
    }
    return { maintenance: url.searchParams.get("entries") === "one" ? MAINTENANCE_FIXTURE_ONE : MAINTENANCE_FIXTURE };
  }

  /** @type {import("orbit/lib/contract").MaintenanceNotice | null} */
  const notice = (await askEngine(fetch, NOTICE)).answer;
  if (!notice) throw unanswered(NOTICE);
  if (notice.kind === "none" && !isSubRequest) redirect(303, "/");

  setHeaders({ "cache-control": "no-store" });
  const screen = { entries: [], expectedEndAt: null, contactAddress: null };
  if (notice.kind === "none") {
    return { maintenance: { kind: locals.instance?.key === "usable" ? "window" : "key", ...screen } };
  }
  return { maintenance: { ...screen, ...notice } };
}
