import { passwordHelpOf } from "$lib/flight/door-state.js";
import { askEngine } from "$lib/server/ask-engine.js";

const VIEW = "/api/auth/local/setup/view";

/**
 * THE SETUP LINK (#914, plan §2.7; ADR-0022 §5, ADR-0023 §3, ADR-0055 §11).
 *
 * The address an administrator hands a new local user, the address the
 * `orbit auth recovery-link` CLI prints for a locked-out primary
 * administrator, and the address a forgotten-password mail carries. Open to a
 * signed-out stranger for the same reason `/invite/[token]` is: a signed-out
 * stranger is exactly who it is written for (`web/src/hooks.server.js`'s
 * OPEN_ROUTES).
 *
 * IT ASKS WHETHER THE LINK STILL WORKS, and only asks (#2172): a dead link is
 * said on opening, not after somebody has chosen a password. The check writes
 * nothing, so a mail scanner that opens the link leaves it as it was.
 *
 * That is no use to somebody guessing: a token is 32 random bytes, the answer
 * is one bit, and it is the same for a link that is unknown, used, expired or
 * whose account changed.
 *
 * NOTHING HERE DECIDES. `POST /api/auth/local/setup` checks the link again when
 * the form is sent, so a check that got no answer draws the form.
 *
 * Dynamic, never prerendered: a screen written for a one-use secret must not
 * be baked into a static file.
 */
export const ssr = true;
export const prerender = false;

/** @type {import("./$types").PageServerLoad} */
export async function load({ params, fetch }) {
  const { token } = params;
  /* A POST that writes nothing: the token travels in its body, not in an address. */
  const { answer } = await askEngine(fetch, VIEW, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  const view = /** @type {import("orbit/lib/contract").SetupLinkView | null} */ (answer);
  if (view?.live !== false) return { token, live: true, canReset: false };

  /* A dead link: whether this Orbit can mail a new one. */
  const availability = await askEngine(fetch, "/api/auth/availability");
  return { token, live: false, canReset: passwordHelpOf(availability.answer) === "mail" };
}
