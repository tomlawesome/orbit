export const ADMINISTRATOR_LOCK_KEY = "orbit:administrators";
export const ACCOUNT_LIFECYCLE_LOCK_KEY = "orbit:account-lifecycle";
export const INSTANCE_BOOTSTRAP_LOCK_KEY = "orbit:first-administrator";

export function householdOwnerLockKey(householdId: string): string {
  return `orbit:household-owner:${householdId}`;
}

/**
 * The per-user lock over a member's registered address and everything sent
 * to it: setup, recovery and reset links (#1151 A1-R4), sign-in approvals and
 * the address change itself, by an administrator (#1869) or by a provider
 * sign-in (#2151). The key keeps its original name so a running instance and
 * an upgraded one agree on it.
 *
 * LOCK ORDER: `ACCOUNT_LIFECYCLE_LOCK_KEY` first, then this one, and only then
 * the account's own rows. The two that change the address of an existing
 * account, `setUserAddress` and `provisionIdentity`, take both, in that order.
 * What writes a link or an approval (`persistSetupToken`, `settleResetToken`,
 * `sign-in-approvals.ts`) takes this one alone, and must never go on to ask
 * for the lifecycle lock while it holds it. Everything else that takes the
 * lifecycle lock takes no per-user lock.
 */
export function userAddressLockKey(userId: string): string {
  return `orbit:setup-token:${userId}`;
}
