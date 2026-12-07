import { readRuntimeSecret } from "@/lib/runtime-secret";
import { deriveVapidPublicKey } from "@/lib/vapid-public-key";

/**
 * The app's push keys (#2055). The private key (VAPID_PRIVATE_KEY or
 * VAPID_PRIVATE_KEY_FILE) is the only stored half; the public key is worked out
 * from it every time, so the two always load together. VAPID_PUBLIC_KEY in
 * .env-orbit is a record configure.sh keeps equal to the private key, and is
 * read here only to say whether it differs (`recordDiffers`), never as the key.
 * A private key that does not derive gives an empty public key: push reads as
 * not configured everywhere, and web-push is never handed an unchecked pair.
 */
export interface PushKeys {
  privateKey: string;
  publicKey: string;
  recordDiffers: boolean;
}

/** Errors from reading the private key (both forms set, an unreadable or empty file) pass through. */
export function resolvePushKeys(environment: NodeJS.ProcessEnv = process.env): PushKeys {
  // The key derived from is the key handed to web-push: one trimmed value.
  const privateKey = (readRuntimeSecret(environment, "VAPID_PRIVATE_KEY") ?? "").trim();
  const publicKey = deriveVapidPublicKey(privateKey) ?? "";
  const record = environment.VAPID_PUBLIC_KEY ?? "";
  return { privateKey, publicKey, recordDiffers: record !== "" && publicKey !== "" && record !== publicKey };
}

/** The public key the browser subscribes with, or "" when there is none. Never throws. */
export function pushPublicKey(environment: NodeJS.ProcessEnv = process.env): string {
  try {
    return resolvePushKeys(environment).publicKey;
  } catch {
    return "";
  }
}
