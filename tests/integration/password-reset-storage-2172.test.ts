import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { getDb } from "@/db";
import { credentialSetupTokens, localCredentials, sessions, users } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { useCheapPasswordHashing } from "./support/cheap-password-hashing";
import { ORIGIN } from "./support/auth";
import { cleanupIntegrationEnvironment, createIntegrationFixture } from "./support/fixtures";
import { callRoute, loadRoute } from "./support/request-event";

/**
 * THE STORE UNDER A FORGOTTEN-PASSWORD LINK (#2172, ADR-0053, build steps 1
 * and 2 of the database part).
 *
 * A reset link is a third kind of one-use link beside setup and recovery. It
 * has no administrator behind it, so its row names no creator. Using any link
 * of any kind is refused for a disabled account, and a reset link is refused
 * once the account has no local password to reset.
 */

useCheapPasswordHashing();

const { POST: consumeSetup } = await loadRoute("auth/local/setup");

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

const OLD_PASSWORD = "a-password-set-earlier";
const NEW_PASSWORD = "a-freshly-chosen-password";
const HOUR_MS = 60 * 60 * 1000;

type Purpose = "setup" | "recovery" | "reset";

async function seedLocalCredential(userId: string, password: string): Promise<void> {
  await getDb().insert(localCredentials).values({ userId, passwordHash: await hashPassword(password) });
}

/** Writes a live link straight to the table and returns the token a browser would carry. */
async function storeLink(userId: string, purpose: Purpose): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await getDb().insert(credentialSetupTokens).values({
    userId,
    tokenHash: createHash("sha256").update(token, "utf8").digest("hex"),
    purpose,
    expiresAt: new Date(Date.now() + HOUR_MS),
    createdByUserId: null,
  });
  return token;
}

async function useLink(token: string): Promise<{ status: number; code: string | undefined }> {
  const response = await callRoute(consumeSetup, {
    url: `${ORIGIN}/api/auth/local/setup`,
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ token, password: NEW_PASSWORD }),
  });
  const body = (await response.clone().json()) as { error?: { code?: string } };
  return { status: response.status, code: body.error?.code };
}

async function storedHash(userId: string): Promise<string | undefined> {
  const [row] = await getDb().select({ hash: localCredentials.passwordHash })
    .from(localCredentials).where(eq(localCredentials.userId, userId));
  return row?.hash;
}

async function consumedAt(userId: string): Promise<Date | null> {
  const [row] = await getDb().select({ at: credentialSetupTokens.consumedAt })
    .from(credentialSetupTokens).where(eq(credentialSetupTokens.userId, userId));
  return row.at;
}

async function sessionCount(userId: string): Promise<number> {
  return (await getDb().select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId))).length;
}

describe("a link to reset a forgotten password (#2172)", () => {
  it("can be stored with the purpose reset and no creator", async () => {
    const fixture = await createIntegrationFixture("reset-store");
    try {
      const member = await fixture.session("member");
      await seedLocalCredential(member.userId, OLD_PASSWORD);

      await storeLink(member.userId, "reset");

      const [row] = await getDb().select({
        purpose: credentialSetupTokens.purpose,
        createdByUserId: credentialSetupTokens.createdByUserId,
        consumedAt: credentialSetupTokens.consumedAt,
      }).from(credentialSetupTokens).where(eq(credentialSetupTokens.userId, member.userId));
      expect(row).toEqual({ purpose: "reset", createdByUserId: null, consumedAt: null });
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it.each(["setup", "recovery", "reset"] as const)(
    "is refused as setup_token_invalid on a disabled account for the purpose %s, leaving everything as it was",
    async (purpose) => {
      const fixture = await createIntegrationFixture(`reset-disabled-${purpose}`);
      try {
        const member = await fixture.session("member");
        await seedLocalCredential(member.userId, OLD_PASSWORD);
        const token = await storeLink(member.userId, purpose);
        await getDb().update(users).set({ disabledAt: new Date() }).where(eq(users.id, member.userId));
        const hashBefore = await storedHash(member.userId);
        const sessionsBefore = await sessionCount(member.userId);
        expect(sessionsBefore).toBeGreaterThan(0);

        const answer = await useLink(token);

        expect(answer).toEqual({ status: 400, code: "setup_token_invalid" });
        expect(await storedHash(member.userId)).toBe(hashBefore);
        // A refused use is not a use: the link is not marked spent and no session ends.
        expect(await consumedAt(member.userId)).toBeNull();
        expect(await sessionCount(member.userId)).toBe(sessionsBefore);
      } finally {
        await fixture.cleanup();
      }
    },
    30_000,
  );

  it("is refused as setup_token_invalid for a reset link once the local password has been removed", async () => {
    const fixture = await createIntegrationFixture("reset-no-credential");
    try {
      const member = await fixture.session("member");
      await seedLocalCredential(member.userId, OLD_PASSWORD);
      const token = await storeLink(member.userId, "reset");
      await getDb().delete(localCredentials).where(eq(localCredentials.userId, member.userId));
      const sessionsBefore = await sessionCount(member.userId);

      const answer = await useLink(token);

      expect(answer).toEqual({ status: 400, code: "setup_token_invalid" });
      expect(await storedHash(member.userId)).toBeUndefined();
      expect(await consumedAt(member.userId)).toBeNull();
      expect(await sessionCount(member.userId)).toBe(sessionsBefore);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("still lets an ordinary recovery link on an active account set a new password", async () => {
    const fixture = await createIntegrationFixture("reset-recovery-active");
    try {
      const member = await fixture.session("member");
      await seedLocalCredential(member.userId, OLD_PASSWORD);
      const hashBefore = await storedHash(member.userId);
      const token = await storeLink(member.userId, "recovery");

      const answer = await useLink(token);

      expect(answer.status).toBe(200);
      expect(await storedHash(member.userId)).not.toBe(hashBefore);
      expect(await consumedAt(member.userId)).not.toBeNull();
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);
});
