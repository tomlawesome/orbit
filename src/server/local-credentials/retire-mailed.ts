import { and, eq, gt, isNull } from "drizzle-orm";
import type { getDb } from "@/db";
import { credentialSetupTokens, signInApprovals } from "@/db/schema";

type Transaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

/**
 * Retires everything mailed to an account's old address, in the transaction
 * that stores the new one (#1869, #2151). Both writers of an existing
 * account's address call it: an administrator, and a provider sign-in that
 * brings a different one.
 *
 * The caller holds `userAddressLockKey(userId)`, so no link or approval can be
 * written between this and the new address.
 */
export async function retireMailedToOldAddress(transaction: Transaction, userId: string, now: Date): Promise<void> {
  /* Links, retired the way `persistSetupToken` supersedes them: expired,
     never marked consumed. */
  await transaction
    .update(credentialSetupTokens)
    .set({ expiresAt: now })
    .where(and(
      eq(credentialSetupTokens.userId, userId),
      isNull(credentialSetupTokens.consumedAt),
      gt(credentialSetupTokens.expiresAt, now),
    ));
  /* Unspent sign-in approvals, open or approved but not yet collected:
     expired (consumed, no new outcome). Not `denied`, so no backoff count
     and no "wasn't me" notice; the waiting tab sees it lapse, and an
     approval pressed from the old mailbox cannot be collected into a
     session. An approved row keeps the outcome it was given: that press
     happened. */
  await transaction
    .update(signInApprovals)
    .set({ consumedAt: now, expiresAt: now })
    .where(and(
      eq(signInApprovals.userId, userId),
      isNull(signInApprovals.consumedAt),
      gt(signInApprovals.expiresAt, now),
    ));
}
