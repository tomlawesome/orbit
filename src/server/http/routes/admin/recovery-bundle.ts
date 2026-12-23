import { requireInstanceAdministrator } from "@/server/authorization";
import { getRecoveryBundleStatus } from "@/server/recovery-bundle-status";
import { json } from "@/server/http/json";
import { read } from "@/server/http/wrap";

/**
 * Whether a recovery bundle has been recorded for the currently active
 * document KEK (#968, slice 1 of #966) — for the administration screen's
 * persistent "no recovery bundle exported" card. Bounded like its #956 and
 * #941 siblings: a boolean and a timestamp, never the bundle or the
 * passphrase, which this route never touches either.
 */
export const GET = read(
  async (_event, session) => {
    await requireInstanceAdministrator(session.user.id);
    return json(
      { recoveryBundle: await getRecoveryBundleStatus() },
      { headers: { "cache-control": "no-store" } },
    );
  },
);
