import { requireInstanceAdministrator } from "@/server/authorization";
import { getAdministratorHealth } from "@/server/admin-health";
import { json } from "@/server/http/json";
import { read } from "@/server/http/wrap";

/**
 * The real service rows and build stamp for the administration screen's
 * Operations panel (#1000), replacing the five invented "healthy" rows
 * `adminFixture.services` used to stand in for on every deployment. Bounded
 * like the sibling `documents/health` and `documents/rotation` routes:
 * `read()` covers the maintenance guard and the session, the administrator
 * check runs first inside the handler, and `getAdministratorHealth()` never
 * throws — a down sidecar is a row, not a failed request. The administrator
 * check can throw on a database fault, which `read()` answers as an error.
 */
export const GET = read(
  async (_event, session) => {
    await requireInstanceAdministrator(session.user.id);
    return json(
      { health: await getAdministratorHealth() },
      { headers: { "cache-control": "no-store" } },
    );
  },
);
