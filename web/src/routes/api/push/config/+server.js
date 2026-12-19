import { json } from "@sveltejs/kit";

import { pushPublicKey } from "orbit/server/push-keys";

import { read } from "$lib/server/api.js";

/**
 * The VAPID public key a browser needs before it can subscribe (#735 port).
 *
 * Signed-in only, and no-store: the key is not secret, but which instance a
 * reader is on is, and a cached copy would outlive a key rotation.
 *
 * The key is worked out from the VAPID private key each time it is asked for
 * (#2055), the same way the notification worker gets it, so the browser and
 * the worker always hold the same pair. The VAPID_PUBLIC_KEY line in
 * .env-orbit is only a record configure.sh keeps; this route does not read it.
 *
 * Nothing in v19 calls this yet — the subscribe control is #763. The route is
 * carried across the cut rather than deleted because the back end behind it
 * works, and the owner's call was to keep it whole rather than rebuild it.
 */
export const GET = read(() =>
  json({ publicKey: pushPublicKey() }, { headers: { "cache-control": "no-store" } }),
);
