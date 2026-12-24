import type { MaintenanceNotice } from "@/lib/contract";
import { json } from "@/server/http/json";
import { api } from "@/server/http/wrap";
import { readPublicContactAddress } from "@/server/instance-contact";
import { getKeyState } from "@/server/key-state";
import { readMaintenanceState, type MaintenanceState } from "@/server/maintenance";

/**
 * What the maintenance screen shows a reader it has turned away (#526, #1405;
 * #1326). Public, and open in maintenance and while the key is unusable: those
 * are the two states it describes.
 *
 * The key is decided first, because it is the more basic fault. It carries the
 * instance's public contact address, the one address Orbit can still read. A
 * window carries its public timeline and expected end. `none` sends the reader
 * home, so a read that fails is an error instead: `none` would send them into
 * a closed instance.
 */
export const GET = api(
  async () => json(await notice(), { headers: { "cache-control": "no-store" } }),
  { openWhileKeyUnusable: true },
);

async function notice(): Promise<MaintenanceNotice> {
  if (getKeyState().verdict !== "usable") return { kind: "key", contactAddress: await contactAddressOrNull() };
  const state = await readMaintenanceState();
  return state.effectivelyActive ? { kind: "window", ...publicWindow(state) } : { kind: "none" };
}

async function contactAddressOrNull(): Promise<string | null> {
  try {
    return await readPublicContactAddress();
  } catch {
    return null;
  }
}

/**
 * The open window's timeline, newest first, and the expected return: each
 * field named, so nothing else of the administrator's state can cross
 * (ADR-0013 decision 8). The engine stores entries oldest first.
 */
/* Stands beside web/src/lib/server/maintenance-view.js until slice 6b of #1326 removes that one. */
function publicWindow({ openWindow, expectedEndAt }: MaintenanceState) {
  return {
    entries: (openWindow?.updates ?? [])
      .map(({ id, kind, body, publishedAt }) => ({ id, kind, body, publishedAt: publishedAt.toISOString() }))
      .reverse(),
    expectedEndAt: (openWindow?.expectedEndAt ?? expectedEndAt)?.toISOString() ?? null,
  };
}
