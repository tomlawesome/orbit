import { createECDH } from "node:crypto";

// #2055: the public push key is worked out from the private key, never stored
// as a second fact the app trusts. Its own module, with no engine imports, so
// the server can use it without pulling in configure-engine (vapid-keys.ts and
// configure-engine.ts import each other).

/** The public key of a stored private key, or undefined when it is not a 32-byte P-256 scalar in base64url. */
export function deriveVapidPublicKey(privateKey: string): string | undefined {
  if (!/^[A-Za-z0-9_-]{43}$/.test(privateKey)) return undefined;
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(Buffer.from(privateKey, "base64url"));
    return ecdh.getPublicKey().toString("base64url");
  } catch {
    return undefined;
  }
}
