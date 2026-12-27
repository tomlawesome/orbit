import { relaySendersOf } from "@/server/mail-in/relay-settings";
import { addSenderAddress, listSenderAddresses } from "@/server/mail-in/sender-addresses";
import { json } from "@/server/http/json";
import { read, write } from "@/server/http/wrap";

/**
 * The signed-in member's own sending addresses (#1326), in the shape and order
 * the POST below answers. A pure read, unlike `GET /api/settings/mail-relay`,
 * which makes the member's relay address: the page a mailed check link lands on
 * asks this one, so following a link makes nothing. The session alone names the
 * member. `no-store`: addresses are personal data.
 */
export const GET = read(async (_event, session) =>
  json({ senders: relaySendersOf(await listSenderAddresses(session.user.id)) }, { headers: { "cache-control": "no-store" } }));

/**
 * Adds a further sending address to the signed-in member's own list (#1650,
 * ADR-0017 amendment). Body `{ address }`; any other field, a user id
 * included, is ignored: the session names the member. A new row's check mail
 * is sent by the add (#2076), through the same path as "send check".
 *
 * 201 with the list when a row was added, and `checkSent: true` when the
 * check went out, or `checkSent: false` with `checkRefusal { code, message }`
 * when it was refused or failed (the row is still added, unchecked); 200 with
 * the list, unchanged and with neither field, for an address already on the list. A body that is not JSON, or has no address,
 * is refused as an address Orbit cannot use. `no-store`: addresses are
 * personal data.
 */
export const POST = write(async (event, session) => {
  let address: unknown;
  try {
    const body = JSON.parse(await event.request.text());
    address = body && typeof body === "object" ? (body as { address?: unknown }).address : undefined;
  } catch {
    address = undefined;
  }
  const { added, senders, checkSent, checkRefusal } = await addSenderAddress(session.user.id, address);
  return json({ senders: relaySendersOf(senders), ...(checkSent === undefined ? {} : { checkSent }), ...(checkRefusal ? { checkRefusal } : {}) }, { status: added ? 201 : 200, headers: { "cache-control": "no-store" } });
});
