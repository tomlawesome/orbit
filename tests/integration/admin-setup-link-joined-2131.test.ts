import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { getDb } from "@/db";
import { auditLog, externalIdentities, localCredentials, users } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { listInstanceUsers } from "@/server/admin-repository";
import { createLocalUserAndSendSetupLink } from "@/server/local-credentials/setup-mail";
import { linkWithLiveSession } from "./support/auth";
import { cleanupIntegrationEnvironment, createIntegrationFixture, type IntegrationFixture } from "./support/fixtures";

/*
 * Somebody whose way in has been taken away has still joined (#2131, build
 * notes, "People"): `setupLinkEndsAt` is left out for them, so the screen never
 * says "hasn't joined yet" of a person who used Orbit for years. The rest of
 * the field is admin-setup-link-ends-2131.test.ts.
 */
let fixture: IntegrationFixture;
beforeEach(async () => { fixture = await createIntegrationFixture("admin-setup-link-joined-2131"); });
afterEach(async () => { await fixture.cleanup(); });
afterAll(async () => { await cleanupIntegrationEnvironment(); });

const ISSUER = "https://oidc.invalid.example";
const personAt = async (userId: string) => (await listInstanceUsers(fixture.users.admin.id)).users.find((one) => one.id === userId);
/** What removing a retired provider's links does to a member's own rows. */
const removeLinks = (userId: string) => getDb().delete(externalIdentities).where(eq(externalIdentities.userId, userId));

async function invited(): Promise<string> {
  const { user } = await createLocalUserAndSendSetupLink(
    fixture.users.admin.id,
    { email: `joined-${crypto.randomUUID()}@example.test`, displayName: "Invited Person" },
    { mailer: { async sendEmail() {} } },
  );
  return user.id;
}

it("is absent for somebody who only ever signed in through a provider since removed", async () => {
  const userId = fixture.users.member.id;
  await getDb().delete(localCredentials).where(eq(localCredentials.userId, userId));
  await removeLinks(userId);
  expect(await personAt(userId)).not.toHaveProperty("setupLinkEndsAt");
});

it("is absent for somebody invited, who moved to a provider that has since been removed", async () => {
  const userId = await invited();
  await getDb().insert(localCredentials).values({ userId, passwordHash: await hashPassword("a-password-they-chose") });
  await linkWithLiveSession(userId, { issuer: ISSUER, subject: `linked-${userId}` } as Parameters<typeof linkWithLiveSession>[1]);
  await getDb().delete(localCredentials).where(eq(localCredentials.userId, userId));
  await removeLinks(userId);
  expect(await personAt(userId)).not.toHaveProperty("setupLinkEndsAt");
});

it("is absent when nothing records that they were ever invited", async () => {
  const userId = await invited();
  expect(await personAt(userId)).toHaveProperty("setupLinkEndsAt");
  await getDb().delete(auditLog).where(eq(auditLog.entityId, userId));
  expect((await getDb().select().from(users).where(eq(users.id, userId))).length).toBe(1);
  expect(await personAt(userId)).not.toHaveProperty("setupLinkEndsAt");
});
