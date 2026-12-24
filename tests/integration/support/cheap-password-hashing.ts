import { PASSWORD_POLICY } from "@/lib/auth/password";

/**
 * Hashes passwords at Argon2id's smallest cost for the rest of this test file
 * (#2127), as Django and Rails do in their test settings. A sign-in journey
 * makes up to 13 hashes, and at the production cost they were about 80% of the
 * time, enough to pass the 15 s limit on a crowded runner.
 *
 * Only the cost changes: hashing, verifying and the rehash check stay real, and
 * all three read this one policy. Vitest gives each file its own modules, so no
 * other file is touched. Not for a test about the cost itself:
 * local-sign-in.test.ts and password.test.ts keep the production policy.
 */
export function useCheapPasswordHashing(): void {
  Object.assign(PASSWORD_POLICY, { memoryCost: 8, timeCost: 1 });
}
