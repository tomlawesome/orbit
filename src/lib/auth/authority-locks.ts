export const ADMINISTRATOR_LOCK_KEY = "orbit:administrators";
export const ACCOUNT_LIFECYCLE_LOCK_KEY = "orbit:account-lifecycle";
export const INSTANCE_BOOTSTRAP_LOCK_KEY = "orbit:first-administrator";

export function householdOwnerLockKey(householdId: string): string {
  return `orbit:household-owner:${householdId}`;
}

/**
 * The per-user lock over a member's registered address, everything sent to it
 * and what those change: setup, recovery and reset links (#1151 A1-R4),
 * sign-in approvals and the decision on one, the password, and the address
 * change itself, by an administrator (#1869) or by a provider sign-in (#2151).
 * The key keeps its original name so a running instance and
 * an upgraded one agree on it.
 *
 * LOCK ORDER: `ACCOUNT_LIFECYCLE_LOCK_KEY` first, then this one, and only then
 * the account's own rows. These write the same rows (the account's, its
 * password, its approvals) in different orders, and an audit entry locks the
 * account's row too, so without this lock first two of them can stop each
 * other as a deadlock (#2151).
 *
 *  - Both, in that order: `setUserAddress`, `provisionIdentity` (an existing
 *    account), `consumeSetupToken`, `linkIdentity`, `unlinkLocal` and
 *    `createSession` (when given a version).
 *  - This one alone, never going on to ask for the lifecycle lock while it is
 *    held: `persistSetupToken`, `settleResetToken`, `setPassword`,
 *    `completePasswordRenewal` and `sign-in-approvals.ts`.
 *  - Everything else that takes the lifecycle lock takes no per-user lock.
 */
export function userAddressLockKey(userId: string): string {
  return `orbit:setup-token:${userId}`;
}
