import { relaySendersOf } from "@/server/mail-in/relay-settings";
import { removeSenderAddress } from "@/server/mail-in/sender-addresses";
import { json } from "@/server/http/json";
import { write } from "@/server/http/wrap";

/**
 * Removes one of the signed-in member's extra sending addresses (#1650). An
 * id that is not one of their rows is 404 `sender_address_unknown`, whoever's
 * it is; the seeded sign-in row is 409 `sender_address_seeded`. Answers the
 * list as it now stands.
 */
export const DELETE = write(async (event, session) => {
  const id = event.params.id;
  const senders = await removeSenderAddress(session.user.id, id);
  return json({ senders: relaySendersOf(senders) }, { headers: { "cache-control": "no-store" } });
});
