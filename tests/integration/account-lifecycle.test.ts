import { and, eq, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { getDb } from "@/db";
import { auditLog, externalIdentities, memberships, sessions, users } from "@/db/schema";
import { AuthError } from "@/lib/auth/errors";
import { getAuthConfig } from "@/lib/env";
import { createSession } from "@/lib/auth/session";
import { ACCOUNT_LIFECYCLE_LOCK_KEY } from "@/lib/auth/authority-locks";
import { provisionIdentity } from "@/lib/auth/provision";
import { setInstanceAdministrator, setInstanceUserDisabled } from "@/server/admin-repository";
import { transferHouseholdOwnership } from "@/server/workspace-repository";
import { expectApiError } from "./support/auth";
import { until } from "../../scripts/test-wait.mjs";
import { deferred, waitForAdvisoryLockWaiters } from "./support/concurrency";
import {
  cleanupIntegrationEnvironment,
  createIntegrationFixture,
} from "./support/fixtures";
import { callRouteForSession, loadRoute } from "./support/request-event";

const { PATCH: updateMembers, DELETE: removeMember } = await loadRoute("households/[householdId]/members");
const { PATCH: updateUser } = await loadRoute("admin/users");
const { GET: readWorkspace } = await loadRoute("workspace");

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

function householdParams(householdId: string) {
  return { householdId };
}

/** Advisory locks that sessions of this test database are queued behind. */
async function advisoryLockWaiters(): Promise<number> {
  const rows = await getDb().execute(sql`select count(*)::int as waiting from pg_locks where not granted and locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())`);
  return Number((rows[0] as { waiting: number }).waiting);
}

async function auditRows(entityId: string, action?: string) {
  return getDb().select({ id: auditLog.id }).from(auditLog).where(and(
    eq(auditLog.entityId, entityId),
    ...(action ? [eq(auditLog.action, action)] : []),
  ));
}

async function activeAdministratorCount(): Promise<number> {
  const [result] = await getDb().select({ count: sql<number>`count(*)::int` }).from(users)
    .where(and(eq(users.isInstanceAdmin, true), sql`${users.disabledAt} is null`));
  return result?.count ?? 0;
}

async function ownerRows(householdId: string) {
  return getDb().select({ userId: memberships.userId, disabledAt: users.disabledAt })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.householdId, householdId), eq(memberships.role, "owner")));
}

describe("account disable, session and ownership invariants", () => {
  it("revokes every session, supports safe re-enable, and audits state changes once", async () => {
    const fixture = await createIntegrationFixture("account-revocation");
    const admin = await fixture.session("admin");
    const firstSession = await fixture.session("member");
    const secondSession = await fixture.session("member");
    const beforeAudit = (await auditRows(fixture.users.member.id, "account_disabled")).length;

    const disabled = await callRouteForSession(updateUser, admin, {
      url: "http://127.0.0.1:3000/api/admin/users",
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: fixture.users.member.id, disabled: true }),
    });
    expect(disabled.status).toBe(200);
    expect((await getDb().select({ disabledAt: users.disabledAt }).from(users).where(eq(users.id, fixture.users.member.id)))[0]?.disabledAt).not.toBeNull();
    expect((await getDb().select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, fixture.users.member.id)))).toHaveLength(0);
    expect((await auditRows(fixture.users.member.id, "account_disabled"))).toHaveLength(beforeAudit + 1);

    await expectApiError(await callRouteForSession(readWorkspace, firstSession, { url: "http://127.0.0.1:3000/api/workspace" }), 401, "session_required");
    await expectApiError(await callRouteForSession(readWorkspace, secondSession, { url: "http://127.0.0.1:3000/api/workspace" }), 401, "session_required");

    const repeatedDisable = await callRouteForSession(updateUser, admin, {
      url: "http://127.0.0.1:3000/api/admin/users",
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: fixture.users.member.id, disabled: true }),
    });
    expect(repeatedDisable.status).toBe(200);
    expect((await auditRows(fixture.users.member.id, "account_disabled"))).toHaveLength(beforeAudit + 1);

    const enabled = await callRouteForSession(updateUser, admin, {
      url: "http://127.0.0.1:3000/api/admin/users",
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: fixture.users.member.id, disabled: false }),
    });
    expect(enabled.status).toBe(200);
    expect((await getDb().select({ disabledAt: users.disabledAt }).from(users).where(eq(users.id, fixture.users.member.id)))[0]?.disabledAt).toBeNull();
    expect((await auditRows(fixture.users.member.id, "account_enabled"))).toHaveLength(1);

    const freshSession = await fixture.session("member");
    expect((await callRouteForSession(readWorkspace, freshSession, { url: "http://127.0.0.1:3000/api/workspace" })).status).toBe(200);
    await expectApiError(await callRouteForSession(readWorkspace, firstSession, { url: "http://127.0.0.1:3000/api/workspace" }), 401, "session_required");
  });

  it("rejects disabled OIDC provisioning and session creation without profile mutation", async () => {
    const fixture = await createIntegrationFixture("disabled-provisioning");
    const admin = await fixture.session("admin");
    const [identity] = await getDb().select().from(externalIdentities).where(eq(externalIdentities.userId, fixture.users.member.id));

    await callRouteForSession(updateUser, admin, {
      url: "http://127.0.0.1:3000/api/admin/users",
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: fixture.users.member.id, disabled: true }),
    });
    const [beforeUser] = await getDb().select({ emailEnc: users.emailEnc, displayName: users.displayName, avatarUrl: users.avatarUrl, emailVerified: users.emailVerified, updatedAt: users.updatedAt })
      .from(users).where(eq(users.id, fixture.users.member.id));
    const beforeIdentity = identity?.lastLoginAt?.getTime();
    const sessionsBeforeRejectedSignIn = await getDb().select({ id: sessions.id }).from(sessions)
      .where(eq(sessions.userId, fixture.users.member.id));

    await expect(provisionIdentity({
      issuer: identity!.issuer,
      subject: identity!.subject,
      email: "changed@example.test",
      emailVerified: false,
      displayName: "Changed display name",
      avatarUrl: "https://example.test/avatar.png",
    })).rejects.toMatchObject({ code: "account_disabled", status: 403 });
    await expect(createSession(fixture.users.member.id, getAuthConfig())).rejects.toBeInstanceOf(AuthError);

    const [afterUser] = await getDb().select({ emailEnc: users.emailEnc, displayName: users.displayName, avatarUrl: users.avatarUrl, emailVerified: users.emailVerified, updatedAt: users.updatedAt })
      .from(users).where(eq(users.id, fixture.users.member.id));
    const [afterIdentity] = await getDb().select({ lastLoginAt: externalIdentities.lastLoginAt }).from(externalIdentities).where(eq(externalIdentities.userId, fixture.users.member.id));
    expect(afterUser).toEqual(beforeUser);
    expect(afterIdentity?.lastLoginAt.getTime()).toBe(beforeIdentity);
    expect(await getDb().select({ id: sessions.id }).from(sessions)
      .where(eq(sessions.userId, fixture.users.member.id))).toEqual(sessionsBeforeRejectedSignIn);
  });

  it("protects owners and disabled ownership targets without mutation or audit", async () => {
    const fixture = await createIntegrationFixture("owner-protection");
    const admin = await fixture.session("admin");
    const owner = await fixture.session("owner");
    const beforeAudit = (await auditRows(fixture.household.id)).length;
    const ownerAudit = (await auditRows(fixture.users.owner.id)).length;

    const disableOwner = await callRouteForSession(updateUser, admin, {
      url: "http://127.0.0.1:3000/api/admin/users",
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: fixture.users.owner.id, disabled: true }),
    });
    const ownerError = await expectApiError(disableOwner, 409, "owner_protected");
    expect(ownerError.message).toContain("Transfer ownership");

    const removeOwner = await callRouteForSession(removeMember, owner, {
      url: "http://127.0.0.1:3000/api/households/members",
      method: "DELETE",
      body: JSON.stringify({ userId: fixture.users.owner.id }),
      params: householdParams(fixture.household.id),
    });
    await expectApiError(removeOwner, 409, "owner_protected");
    expect((await getDb().select({ disabledAt: users.disabledAt }).from(users).where(eq(users.id, fixture.users.owner.id)))[0]?.disabledAt).toBeNull();
    expect((await ownerRows(fixture.household.id))).toEqual([{ userId: fixture.users.owner.id, disabledAt: null }]);
    expect(await getDb().select({ id: sessions.id }).from(sessions).where(eq(sessions.id, owner.sessionId)))
      .toEqual([{ id: owner.sessionId }]);
    expect((await auditRows(fixture.household.id))).toHaveLength(beforeAudit);
    expect((await auditRows(fixture.users.owner.id))).toHaveLength(ownerAudit);

    await callRouteForSession(updateUser, admin, {
      url: "http://127.0.0.1:3000/api/admin/users",
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: fixture.users.member.id, disabled: true }),
    });
    const transfer = await callRouteForSession(updateMembers, admin, {
      url: "http://127.0.0.1:3000/api/households/members",
      method: "PATCH",
      body: JSON.stringify({ userId: fixture.users.member.id }),
      params: householdParams(fixture.household.id),
    });
    await expectApiError(transfer, 409, "account_disabled");
    expect((await ownerRows(fixture.household.id))).toEqual([{ userId: fixture.users.owner.id, disabledAt: null }]);
    expect((await auditRows(fixture.household.id, "ownership_transferred"))).toHaveLength(0);
  });

  it("serializes ownership transfer and disable so the final owner is enabled", async () => {
    const fixture = await createIntegrationFixture("concurrent-owner-disable");
    const admin = await fixture.session("admin");
    const owner = await fixture.session("owner");
    const member = await fixture.session("member");

    const results = await Promise.allSettled([
      setInstanceUserDisabled(admin.userId, fixture.users.member.id, true),
      transferHouseholdOwnership(owner.userId, fixture.household.id, fixture.users.member.id),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected && rejected.status === "rejected" ? rejected.reason : undefined).toMatchObject({
      code: expect.stringMatching(/^(account_disabled|owner_protected)$/),
      status: 409,
    });

    const owners = await ownerRows(fixture.household.id);
    const [memberState] = await getDb().select({ disabledAt: users.disabledAt }).from(users)
      .where(eq(users.id, fixture.users.member.id));
    const memberSessions = await getDb().select({ id: sessions.id }).from(sessions)
      .where(eq(sessions.userId, fixture.users.member.id));
    const transferAudits = await auditRows(fixture.household.id, "ownership_transferred");
    const disableAudits = await auditRows(fixture.users.member.id, "account_disabled");
    expect(owners).toHaveLength(1);
    expect(owners[0]?.disabledAt).toBeNull();
    expect(transferAudits.length + disableAudits.length).toBe(1);
    if (memberState?.disabledAt) {
      expect(owners[0]?.userId).toBe(fixture.users.owner.id);
      expect(disableAudits).toHaveLength(1);
      expect(memberSessions).toHaveLength(0);
    } else {
      expect(owners[0]?.userId).toBe(fixture.users.member.id);
      expect(transferAudits).toHaveLength(1);
      expect(memberSessions).toEqual([{ id: member.sessionId }]);
    }
  });

  it("serializes administrator disable and demotion under the administrator lock", async () => {
    const fixture = await createIntegrationFixture("concurrent-admin-invariant");
    await getDb().update(users).set({ isInstanceAdmin: true }).where(eq(users.id, fixture.users.outsider.id));

    const held = deferred<void>();
    const release = deferred<void>();
    const lock = getDb().transaction(async (transaction) => {
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended('orbit:administrators', 0))`);
      held.resolve();
      await release.promise;
    });
    try {
      await held.promise;
      const disable = setInstanceUserDisabled(fixture.users.outsider.id, fixture.users.admin.id, true);
      const demote = setInstanceAdministrator(fixture.users.admin.id, fixture.users.outsider.id, false);
      let completedBeforeRelease = false;
      const settled = Promise.allSettled([disable, demote]).then(() => { completedBeforeRelease = true; });
      // Both writes queue on the held lock; if either gets through without queuing, `settled` ends the wait and the check below fails.
      await until("both writes are queued behind the administrators lock", async () => await advisoryLockWaiters() >= 2, { unless: settled }).then(() => undefined, () => undefined);
      expect(completedBeforeRelease).toBe(false);
      release.resolve();
      const results = await Promise.allSettled([disable, demote]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(await activeAdministratorCount()).toBeGreaterThanOrEqual(1);
      expect((await auditRows(fixture.users.outsider.id, "administrator_revoked")).length + (await auditRows(fixture.users.admin.id, "account_disabled")).length).toBe(1);
    } finally {
      release.resolve();
      await lock;
    }
  });
});

describe("a provider sign-in that waits for the account lock (#2151 API-R9)", () => {
  /** Holds the account lock in a transaction of the test's own, runs `whileHeld` in it, and lets go. */
  async function signInBehindTheLock(
    memberId: string,
    sameIdentity: { issuer: string; subject: string },
    whileHeld: (transaction: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0]) => Promise<void>,
  ) {
    const locked = deferred<void>();
    const gate = deferred<void>();
    const holder = getDb().transaction(async (transaction) => {
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ACCOUNT_LIFECYCLE_LOCK_KEY}, 0))`);
      locked.resolve();
      await gate.promise;
      await whileHeld(transaction);
    });
    holder.catch(() => locked.resolve());
    await locked.promise;
    const signIn = provisionIdentity({
      ...sameIdentity,
      email: "changed-by-sign-in@example.test",
      emailVerified: false,
      displayName: "Changed by the sign-in",
      avatarUrl: "https://example.test/avatar.png",
    });
    const outcome = signIn.then((user) => ({ user, error: null as unknown }), (error: unknown) => ({ user: null, error }));
    await waitForAdvisoryLockWaiters(1);
    gate.resolve();
    await holder;
    return { outcome, memberId };
  }

  async function profile(userId: string) {
    const [row] = await getDb().select({ displayName: users.displayName, avatarUrl: users.avatarUrl, emailEnc: users.emailEnc, updatedAt: users.updatedAt })
      .from(users).where(eq(users.id, userId));
    return row;
  }

  it("is refused, and changes nothing on the account, when its link was removed while it waited", async () => {
    const fixture = await createIntegrationFixture("provider-sign-in-link-removed");
    const memberId = fixture.users.member.id;
    const [link] = await getDb().select().from(externalIdentities).where(eq(externalIdentities.userId, memberId));
    const before = await profile(memberId);
    const usersBefore = await getDb().select({ id: users.id }).from(users);

    const { outcome } = await signInBehindTheLock(memberId, { issuer: link.issuer, subject: link.subject }, async (transaction) => {
      await transaction.delete(externalIdentities).where(eq(externalIdentities.id, link.id));
    });

    const settled = await outcome;
    expect(settled.error).toBeInstanceOf(AuthError);
    expect(await profile(memberId)).toEqual(before);
    expect(await getDb().select({ id: users.id }).from(users)).toHaveLength(usersBefore.length);
    expect(await getDb().select().from(externalIdentities).where(eq(externalIdentities.userId, memberId))).toEqual([]);
  }, 120_000);

  it("completes, and records the sign-in, when its link is still there once it holds the lock", async () => {
    const fixture = await createIntegrationFixture("provider-sign-in-link-kept");
    const memberId = fixture.users.member.id;
    const [link] = await getDb().select().from(externalIdentities).where(eq(externalIdentities.userId, memberId));

    const { outcome } = await signInBehindTheLock(memberId, { issuer: link.issuer, subject: link.subject }, async () => undefined);

    const settled = await outcome;
    expect(settled.error).toBeNull();
    expect(settled.user).toMatchObject({ id: memberId, displayName: "Changed by the sign-in" });
    expect((await profile(memberId)).displayName).toBe("Changed by the sign-in");
  }, 120_000);
});
