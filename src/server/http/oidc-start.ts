import { setTransactionCookie } from "@/lib/auth/cookies";
import { type LoginTransaction, randomUrlSafe, sealLoginTransaction } from "@/lib/auth/crypto";
import { createAuthorizationUrl, discoverProvider } from "@/lib/auth/oidc";
import type { AuthConfig } from "@/lib/env";
import type { ApiEvent } from "@/server/http/types";

/**
 * Starts one trip to the provider: seals the transaction into its cookie and
 * gives the address to send the browser to.
 *
 * `own` is what the route alone knows and vouches for. It is sealed as given;
 * nothing here works out or checks any of it. The route has already made its
 * own refusals, a missing provider among them.
 */
export async function startOidc(
  event: Pick<ApiEvent, "cookies">,
  config: AuthConfig,
  own: Omit<LoginTransaction, "state" | "nonce" | "codeVerifier">,
): Promise<string> {
  const oidc = config.oidc!;
  const metadata = await discoverProvider(oidc);
  /* State, nonce and verifier are generated per attempt and sealed into the
     transaction cookie, so a replayed callback cannot be matched against a
     transaction the browser never started. */
  const transaction = { state: randomUrlSafe(), nonce: randomUrlSafe(), codeVerifier: randomUrlSafe(), ...own };
  setTransactionCookie(event.cookies, await sealLoginTransaction(transaction, config), config);
  return createAuthorizationUrl(oidc, metadata, transaction).href;
}
