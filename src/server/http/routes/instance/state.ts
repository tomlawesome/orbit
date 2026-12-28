import type { InstanceState } from "@/server/http/types";
import { log } from "@/lib/logger";
import { documentReadingEnabled } from "@/server/documents/tika";
import { json } from "@/server/http/json";
import { api } from "@/server/http/wrap";
import { getKeyState } from "@/server/key-state";
import { readEffectiveMaintenance } from "@/server/maintenance";

/**
 * What the page gates ask before they know who is reading (#1326, ADR-0035 A):
 * whether the encryption key is usable, whether a maintenance window is in
 * effect, and whether this instance reads documents.
 *
 * Public, and open in maintenance and while the key is unusable, because
 * telling a page so is what it is for. A key verdict not yet taken is
 * "unusable", as at every other gate. With no usable key the database is not
 * read, so `maintenance` is null.
 */
export const GET = api(
  async () => {
    const usable = getKeyState().verdict === "usable";
    const state: InstanceState = {
      key: usable ? "usable" : "unusable",
      maintenance: usable ? await maintenanceNow() : null,
      documentReading: documentReading(),
    };
    return json(state, { headers: { "cache-control": "no-store" } });
  },
  { openWhileKeyUnusable: true },
);

/**
 * A failed read answers "open", and is logged: maintenance is a state an
 * operator declared, and an unreachable database is an outage, which ADR-0013
 * decision 6 keeps distinct. Logged, because a gate that cannot tell whether
 * the instance is closed is worth knowing about even when it answers "open".
 */
async function maintenanceNow(): Promise<InstanceState["maintenance"]> {
  try {
    const { effectivelyActive, expectedEndAt } = await readEffectiveMaintenance();
    return { active: effectivelyActive, expectedEndAt: expectedEndAt?.toISOString() ?? null };
  } catch {
    log.warn({
      event: "application.error",
      state: "degraded",
      reason: "unexpected_failure",
      action: "check_database",
      impact: "application_degraded",
    });
    return { active: false, expectedEndAt: null };
  }
}

/** Whether TIKA_URL is set (#1459). A configuration that cannot be read means nothing is read. */
function documentReading(): boolean {
  try {
    return documentReadingEnabled();
  } catch {
    return false;
  }
}
