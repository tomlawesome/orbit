import { z } from "zod";
import { HOUSEHOLD_NAME_LIMIT } from "@/server/admin-repository";
import { hardDeleteHousehold, requestHouseholdDeletion, restoreHousehold } from "@/server/household-lifecycle";
import { json } from "@/server/http/json";
import { write } from "@/server/http/wrap";

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("delete"), confirmation: z.string().min(1).max(HOUSEHOLD_NAME_LIMIT) }),
  z.object({ action: z.literal("restore") }),
  z.object({ action: z.literal("hard_delete"), confirmation: z.string().min(1).max(HOUSEHOLD_NAME_LIMIT) }),
]);

/** A household's deletion, restoration and permanent removal, all one
 * action-tagged body so the three share one confirmation flow (#735 port). */
export const POST = write(async (event, session) => {
  const householdId = event.params.householdId;
  const body = bodySchema.parse(await event.request.json());
  if (body.action === "delete") {
    return json(await requestHouseholdDeletion(session.user.id, householdId, body.confirmation), {
      headers: { "cache-control": "no-store" },
    });
  }
  if (body.action === "hard_delete") {
    await hardDeleteHousehold(session.user.id, householdId, body.confirmation);
    return json({ deleted: true }, { headers: { "cache-control": "no-store" } });
  }
  await restoreHousehold(session.user.id, householdId, session.id);
  return json({ restored: true }, { headers: { "cache-control": "no-store" } });
});
