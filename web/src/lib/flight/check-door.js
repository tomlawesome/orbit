/**
 * The line the signed-out door shows when a sending-address check link sent
 * the reader there (#2077): only for a `returnTo` whose path is the check
 * link, only while the gate stands and no card is open. Pure, so the
 * condition is tested on its own (SignIn.svelte draws the result).
 */
export const CHECK_LINK = "/api/settings/mail-relay/verify";

/**
 * @param {string} returnTo where sign-in goes on to
 * @param {boolean} gate whether the door shows its gate
 * @param {string} card the card open in the ring, "" for none
 * @returns {string} the line, or "" for none
 */
export function checkDoorLine(returnTo, gate, card) {
  const forCheck = new URL(returnTo, "http://door.invalid").pathname === CHECK_LINK;
  return forCheck && gate && card === "" ? "Sign in to finish the check." : "";
}
