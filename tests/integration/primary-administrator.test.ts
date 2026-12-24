import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { getDb } from "@/db";
import {
  auditLog,
  credentialSetupTokens,
  externalIdentities,
  instanceAuthority,
  localCredentials,
  sessions,
  signInApprovals,
  users,
} from "@/db/schema";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { setUserAddress } from "@/server/local-credentials/address";
import { createLocalUserAndSendSetupLink, sendSetupLink } from "@/server/local-credentials/setup-mail";
import type { SmtpNotification } from "@/server/notification-worker";
import {
  setInstanceAdministrator,
  setInstanceUserDisabled,
  listInstanceUsers,
} from "@/server/admin-repository";
import { sealStepUpProof, stepUpProofCookieName } from "@/lib/auth/recent-auth";
import { getAuthConfig } from "@/lib/env";
import { ORIGIN } from "./support/auth";
import {
  cleanupIntegrationEnvironment,
  createIntegrationFixture,
  type IntegrationFixture,
  type IntegrationSession,
} from "./support/fixtures";
import { callRouteForSession, loadRoute } from "./support/request-event";

const { PUT: updateAdministrator, PATCH: updateUser } = await loadRoute("admin/users");

const { PUT: setAddress } = await loadRoute("admin/users/[userId]/email");
const { POST: sendLink } = await loadRoute("admin/users/[userId]/setup-link");

const ADDRESS_REFUSAL = "Only the primary administrator can change the address on their own account.";
const SETUP_LINK_REFUSAL =
  "Only the primary administrator can send a setup link to their own account. Their way back in is the recovery link on the deployment host.";
const PRIMARY_PROTECTED_MESSAGE = "The primary administrator's account cannot be demoted or disabled.";

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

/* The authority row is a database-wide singleton, so every test seats and
   clears it explicitly rather than leaking a primary into sibling suites. */
afterEach(async () => {
  await getDb().delete(instanceAuthority);
});

async function seatPrimary(userId: string): Promise<void> {
  await getDb().insert(instanceAuthority).values({ primaryUserId: userId });
}

describe("primary administrator authority (#263)", () => {
  it("rejects disable and demotion of the primary regardless of actor, and stays deletable-proof at the database", async () => {
    const fixture = await createIntegrationFixture("primary-protect");
    const primary = fixture.users.admin;
    await seatPrimary(primary.id);
    // A second, ordinary administrator attempts both mutations.
    await setInstanceAdministrator(primary.id, fixture.users.owner.id, true);

    await expect(
      setInstanceUserDisabled(fixture.users.owner.id, primary.id, true),
    ).rejects.toMatchObject({
      code: "primary_administrator_protected",
      message: "The primary administrator's account cannot be demoted or disabled.",
    });
    await expect(
      setInstanceAdministrator(fixture.users.owner.id, primary.id, false),
    ).rejects.toMatchObject({
      code: "primary_administrator_protected",
      message: "The primary administrator's account cannot be demoted or disabled.",
    });

    // The database itself refuses to delete the seated primary (RESTRICT),
    // so a missed application check cannot orphan the instance. The audit
    // trail's own foreign key guards this user too; it is cleared for this
    // user alone so the assertion proves the authority constraint itself.
    await getDb().delete(auditLog).where(eq(auditLog.entityId, primary.id));
    await getDb().execute(sql`delete from audit_log where actor_user_id = ${primary.id}`);
    // 23001 is restrict_violation. PostgreSQL 18 separated it from plain
    // foreign_key_violation (23503), which 17 raised for both RESTRICT and
    // NO ACTION; the constraint and the refusal are unchanged. Pinned rather
    // than loosened because the database image is pinned by digest, so a
    // future change to this code should stop and be looked at.
    await expect(
      getDb().delete(users).where(eq(users.id, primary.id)),
    ).rejects.toMatchObject({
      cause: { code: "23001", constraint_name: "instance_authority_primary_user_id_users_id_fk" },
    });

    // The singleton check refuses a second seat of authority.
    await expect(
      getDb().insert(instanceAuthority).values({ singleton: false, primaryUserId: fixture.users.owner.id }),
    ).rejects.toMatchObject({ cause: { code: "23514" } });

    await fixture.cleanup();
  });

  it("lists the primary flag only for administrators and changes nothing for instances without a seated primary", async () => {
    const fixture = await createIntegrationFixture("primary-absent");
    // No seat: legacy pre-bootstrap state. Existing admin flows are unchanged.
    const listed = await listInstanceUsers(fixture.users.admin.id);
    expect(listed.users.every((user) => user.isPrimaryAdministrator === false)).toBe(true);
    await setInstanceAdministrator(fixture.users.admin.id, fixture.users.owner.id, true);
    await setInstanceAdministrator(fixture.users.admin.id, fixture.users.owner.id, false);
    await expect(getDb().execute(sql`select 1`)).resolves.toBeDefined();
    await fixture.cleanup();
  });

  it("answers the admin users route with 409 and the same refusal words when an administrator disables or demotes the primary", async () => {
    const fixture = await createIntegrationFixture("primary-route");
    const primary = fixture.users.admin;
    await seatPrimary(primary.id);
    await setInstanceAdministrator(primary.id, fixture.users.owner.id, true);
    const actor = await fixture.session("owner");
    const headers = { "content-type": "application/json" };

    const disabled = await callRouteForSession(updateUser, actor, {
      url: "http://127.0.0.1:3000/api/admin/users",
      method: "PATCH",
      headers,
      body: JSON.stringify({ userId: primary.id, disabled: true }),
    });
    expect(disabled.status).toBe(409);
    const disabledBody = await disabled.json() as { error?: { code?: string; message?: string } };
    expect(disabledBody.error?.code).toBe("primary_administrator_protected");
    expect(disabledBody.error?.message).toBe(PRIMARY_PROTECTED_MESSAGE);

    /* The PUT is re-challenged (#1633): the OIDC-only actor brings an
       administrator_set step-up proof, so the refusal is the primary's. */
    const config = getAuthConfig();
    const proof = await sealStepUpProof(actor.sessionId, "administrator_set", config);
    const demoted = await callRouteForSession(updateAdministrator, actor, {
      url: "http://127.0.0.1:3000/api/admin/users",
      method: "PUT",
      headers: { ...headers, cookie: `${actor.headers.cookie}; ${stepUpProofCookieName(config)}=${proof}` },
      body: JSON.stringify({ userId: primary.id, administrator: false }),
    });
    expect(demoted.status).toBe(409);
    const demotedBody = await demoted.json() as { error?: { code?: string; message?: string } };
    expect(demotedBody.error?.code).toBe("primary_administrator_protected");
    expect(demotedBody.error?.message).toBe(PRIMARY_PROTECTED_MESSAGE);

    await fixture.cleanup();
  });
});

/* The primary's address and setup link are theirs alone. */
const PASSWORD = "the-primarys-own-password";
const passwordHash = await hashPassword(PASSWORD);
const REFUSED = { code: "primary_administrator_protected", status: 409 };

describe("a second administrator and the primary's address and setup link", () => {
  let fixture: IntegrationFixture;

  afterEach(async () => {
    await fixture.cleanup();
  });

  /** The primary: a password and no provider identity. The second admin: an ordinary
      administrator with a password of their own. `seated` false leaves the instance with no authority row. */
  async function arrange(label: string, seated = true) {
    fixture = await createIntegrationFixture(label);
    const db = getDb();
    const primary = fixture.users.admin;
    await db.delete(externalIdentities).where(eq(externalIdentities.userId, primary.id));
    await db.insert(localCredentials).values({ userId: primary.id, passwordHash });
    if (seated) await seatPrimary(primary.id);
    const second = fixture.users.owner;
    await setInstanceAdministrator(primary.id, second.id, true);
    await db.insert(localCredentials).values({ userId: second.id, passwordHash });
    const secondSession = await fixture.session("owner");
    const sent: SmtpNotification[] = [];
    const mailer = { async sendEmail(notification: SmtpNotification) { sent.push(notification); } };
    return { primary, second, secondSession, sent, mailer };
  }

  const stored = async (userId: string) => {
    const [row] = await getDb().select({ enc: users.emailEnc, index: users.emailIndex }).from(users).where(eq(users.id, userId));
    return row;
  };

  const liveTokens = async (userId: string) =>
    (await getDb().select({ id: credentialSetupTokens.id }).from(credentialSetupTokens)
      .where(and(eq(credentialSetupTokens.userId, userId), isNull(credentialSetupTokens.consumedAt)))).map((row) => row.id).sort();

  const auditAbout = async (userId: string) =>
    (await getDb().select().from(auditLog)
      .where(inArray(auditLog.action, ["email_address_set", "setup_link_sent", "setup_link_issued"])))
      .filter((row) => JSON.stringify(row).includes(userId)).length;

  async function hold(userId: string) {
    const [token] = await getDb().insert(credentialSetupTokens).values({
      userId, tokenHash: crypto.randomUUID(), purpose: "recovery", expiresAt: new Date(Date.now() + 3_600_000),
    }).returning({ id: credentialSetupTokens.id });
    const [approval] = await getDb().insert(signInApprovals).values({
      userId, tokenHash: crypto.randomUUID(), claimHash: crypto.randomUUID(), expiresAt: new Date(Date.now() + 3_600_000),
    }).returning({ id: signInApprovals.id });
    return { tokenId: token.id, approvalId: approval.id };
  }

  async function routeCall(session: IntegrationSession, userId: string, kind: "email" | "setup-link", body: unknown) {
    const response = await callRouteForSession(kind === "email" ? setAddress : sendLink, session, {
      url: `${ORIGIN}/api/admin/users/${userId}/${kind}`,
      params: { userId },
      method: kind === "email" ? "PUT" : "POST",
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as { error?: { code?: string; message?: string } } };
  }

  it("refuses to change the primary's address or send them a setup link, ahead of every other check, and writes and sends nothing", async () => {
    const { primary, second, mailer, sent } = await arrange("primary-address-link");
    const held = await hold(primary.id);
    const addressBefore = await stored(primary.id);
    const tokensBefore = await liveTokens(primary.id);
    const auditBefore = await auditAbout(primary.id);

    await expect(setUserAddress(second.id, primary.id, "taken-over@example.invalid", { mailer }))
      .rejects.toMatchObject(REFUSED);
    // An address another account already holds: the refusal about the primary comes first.
    await expect(setUserAddress(second.id, primary.id, fixture.users.member.email, { mailer }))
      .rejects.toMatchObject(REFUSED);
    await expect(sendSetupLink(second.id, primary.id, { mailer })).rejects.toMatchObject(REFUSED);

    expect(await stored(primary.id)).toEqual(addressBefore);
    expect(await liveTokens(primary.id)).toEqual(tokensBefore);
    expect(tokensBefore).toContain(held.tokenId);
    expect(await auditAbout(primary.id)).toBe(auditBefore);
    const [approval] = await getDb().select().from(signInApprovals).where(eq(signInApprovals.id, held.approvalId));
    expect(approval.consumedAt).toBeNull();
    expect(sent).toEqual([]);
  });

  it("answers 409 with the same code and a plain sentence on both routes, and leaves the primary able to sign in with no session held for them", async () => {
    const { primary, second, secondSession } = await arrange("primary-routes");

    const address = await routeCall(secondSession, primary.id, "email", { email: "taken-over@example.invalid", currentPassword: PASSWORD });
    expect(address.status).toBe(409);
    expect(address.body.error?.code).toBe("primary_administrator_protected");
    expect(address.body.error?.message).toBe(ADDRESS_REFUSAL);

    const link = await routeCall(secondSession, primary.id, "setup-link", { currentPassword: PASSWORD });
    expect(link.status).toBe(409);
    expect(link.body.error?.code).toBe("primary_administrator_protected");
    expect(link.body.error?.message).toBe(SETUP_LINK_REFUSAL);

    const [credential] = await getDb().select().from(localCredentials).where(eq(localCredentials.userId, primary.id));
    expect((await verifyPassword(credential.passwordHash, PASSWORD)).verified).toBe(true);
    expect(await getDb().select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, primary.id))).toEqual([]);
    expect(await liveTokens(primary.id)).toEqual([]);
    expect((await stored(primary.id)).index).not.toBeNull();
    expect(second.id).not.toBe(primary.id);
  });

  it("lets the primary change their own address with a matching confirmation and send themself a setup link", async () => {
    const { primary, mailer } = await arrange("primary-own");
    const before = await stored(primary.id);

    await setUserAddress(primary.id, primary.id, "primary-new@example.invalid", {
      mailer,
      confirmEmail: "primary-new@example.invalid",
    });
    expect((await stored(primary.id)).index).not.toBe(before.index);

    const delivery = await sendSetupLink(primary.id, primary.id, { mailer });
    expect(delivery.sendError).toBeNull();
    expect(delivery.sentTo).toBe("primary-new@example.invalid");
    expect(await liveTokens(primary.id)).toHaveLength(1);
  });

  it("still lets a second administrator change the address of, and send a setup link to, a password-only member", async () => {
    const { second, mailer } = await arrange("primary-third-member");
    const member = await createLocalUserAndSendSetupLink(
      second.id, { email: "third-member@example.invalid", displayName: "Third Member" }, { mailer },
    );
    await getDb().insert(localCredentials).values({ userId: member.user.id, passwordHash });
    const before = await stored(member.user.id);

    await setUserAddress(second.id, member.user.id, "third-member-new@example.invalid", { mailer });
    expect((await stored(member.user.id)).index).not.toBe(before.index);

    const delivery = await sendSetupLink(second.id, member.user.id, { mailer });
    expect(delivery.sendError).toBeNull();
    expect(delivery.sentTo).toBe("third-member-new@example.invalid");
  });

  it("behaves as before for every target when the instance has no seated primary", async () => {
    const { primary, second, mailer } = await arrange("primary-unseated", false);
    expect(await getDb().select().from(instanceAuthority)).toEqual([]);
    const before = await stored(primary.id);

    await setUserAddress(second.id, primary.id, "unseated-new@example.invalid", { mailer });
    expect((await stored(primary.id)).index).not.toBe(before.index);
    const delivery = await sendSetupLink(second.id, primary.id, { mailer });
    expect(delivery.sendError).toBeNull();
    expect(delivery.sentTo).toBe("unseated-new@example.invalid");
  });
});
