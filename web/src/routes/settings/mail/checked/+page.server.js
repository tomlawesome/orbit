import { askEngine, unanswered } from "$lib/server/ask-engine.js";

const SENDERS = "/api/settings/mail-relay/senders";

/**
 * THE CHECK'S LANDING (#2077).
 *
 * Where the link in a sending-address check mail ends up: the verify route
 * (`/api/settings/mail-relay/verify`) checks the link, then sends the member
 * here with the checked row's id and the number of held messages the check
 * released, or with nothing at all for a link that is not valid.
 *
 * The id in the address is only a pointer, never proof: the row is read back
 * from the signed-in member's OWN rows, and only a row that is checked counts.
 * Another member's id, a missing one or one that is not checked yet all
 * answer the one not-valid screen, which names no address. The count is the
 * route's to say and only shapes a sentence, so anything that is not a whole
 * number reads as 0.
 *
 * The member's name is said on the not-valid screen ("signed in as …"), so a
 * reader signed in as somebody else can see it for themselves.
 */
export const ssr = true;
export const prerender = false;

/** @param {string | null} raw */
function countOf(raw) {
  return raw !== null && /^\d{1,6}$/u.test(raw) ? Number(raw) : 0;
}

/** @type {import("./$types").PageServerLoad} */
export async function load({ url, locals, fetch }) {
  const user = locals.session?.user;
  const displayName = user?.displayName ?? "";
  const invalid = { state: /** @type {const} */ ("invalid"), address: null, released: 0, displayName };
  const id = url.searchParams.get("id");
  if (!user || !id) return invalid;
  const { status, answer } = await askEngine(fetch, SENDERS);
  /* The session ended in between: nobody's rows, so the not-valid screen. */
  if (status === 401) return invalid;
  if (!answer) throw unanswered(SENDERS);
  /** @type {{ id: string, address: string | null, verified: boolean }[]} */
  const senders = answer.senders;
  const row = senders.find((one) => one.id === id && one.verified && one.address);
  if (!row) return invalid;
  return {
    state: /** @type {const} */ ("checked"),
    address: row.address,
    released: countOf(url.searchParams.get("released")),
    displayName,
  };
}
