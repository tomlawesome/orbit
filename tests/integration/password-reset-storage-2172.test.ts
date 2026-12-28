import { createHash, randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { getDb } from "@/db";
import { credentialSetupTokens, instanceAuthority, localCredentials, sessions, users } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { completePasswordRenewal, persistSetupToken, mintSetupToken, setPassword, setupTokenOwner } from "@/server/local-credentials";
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
 *
 * ADR-0053 build step 1, as revised 2026-12-26: a row says whether the mail
 * for it was accepted (`send_confirmed`, true for everything written before and
 * for every administrator's link), and a reset link no longer works for an
 * account that has become an administrator since it was mailed, whether by
 * `users.is_instance_admin` or by being named in `instance_authority`. The
 * column has no entry in the schema file until it is built, so it is read with
 * plain SQL.
 */

useCheapPasswordHashing();

const { POST: consumeSetup } = await loadRoute("auth/local/setup");

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

afterEach(async () => {
  await getDb().delete(instanceAuthority);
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
  const { status, code } = await useLinkFully(token);
  return { status, code };
}

async function useLinkFully(
  token: string,
): Promise<{ status: number; code: string | undefined; cookie: string | null }> {
  const response = await callRoute(consumeSetup, {
    url: `${ORIGIN}/api/auth/local/setup`,
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ token, password: NEW_PASSWORD }),
  });
  const body = (await response.clone().json()) as { error?: { code?: string } };
  return { status: response.status, code: body.error?.code, cookie: response.headers.get("set-cookie") };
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

async function sendConfirmed(userId: string): Promise<boolean[]> {
  const rows = await getDb().execute(sql`
    select send_confirmed from credential_setup_tokens where user_id = ${userId} order by created_at, id`);
  return rows.map((row) => Boolean((row as { send_confirmed: boolean }).send_confirmed));
}

describe("whether the mail for a link was accepted (send_confirmed, ADR-0053 §3)", () => {
  it("is true for a row written the way every row was written before, and for a reset row nobody marked", async () => {
    const fixture = await createIntegrationFixture("reset-confirmed-default");
    try {
      const member = await fixture.session("member");
      await seedLocalCredential(member.userId, OLD_PASSWORD);
      await storeLink(member.userId, "reset");
      await storeLink(member.userId, "recovery");

      expect(await sendConfirmed(member.userId)).toEqual([true, true]);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("is true for a link an administrator sends", async () => {
    const fixture = await createIntegrationFixture("reset-confirmed-admin");
    try {
      const member = await fixture.session("member");
      const admin = await fixture.session("admin");
      await seedLocalCredential(member.userId, OLD_PASSWORD);

      expect(await persistSetupToken(member.userId, mintSetupToken("recovery"), admin.userId)).toBe(true);

      expect(await sendConfirmed(member.userId)).toEqual([true]);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("can be false: a row can be stored unconfirmed", async () => {
    const fixture = await createIntegrationFixture("reset-confirmed-false");
    try {
      const member = await fixture.session("member");
      await seedLocalCredential(member.userId, OLD_PASSWORD);
      await storeLink(member.userId, "reset");

      await getDb().execute(sql`update credential_setup_tokens set send_confirmed = false where user_id = ${member.userId}`);

      expect(await sendConfirmed(member.userId)).toEqual([false]);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);
});

describe("a reset link for an account that has become an administrator since (ADR-0053 §5, §7)", () => {
  async function makeAdministrator(userId: string, how: "flag" | "primary"): Promise<void> {
    if (how === "flag") {
      await getDb().update(users).set({ isInstanceAdmin: true }).where(eq(users.id, userId));
    } else {
      await getDb().delete(instanceAuthority);
      await getDb().insert(instanceAuthority).values({ primaryUserId: userId });
    }
  }

  it.each(["flag", "primary"] as const)(
    "is refused as setup_token_invalid when made an administrator by %s, with the password, the sessions and the link untouched and no cookie",
    async (how) => {
      const fixture = await createIntegrationFixture(`reset-made-admin-${how}`);
      try {
        const member = await fixture.session("member");
        await seedLocalCredential(member.userId, OLD_PASSWORD);
        const token = await storeLink(member.userId, "reset");
        await makeAdministrator(member.userId, how);
        const hashBefore = await storedHash(member.userId);
        const sessionsBefore = await sessionCount(member.userId);
        expect(sessionsBefore).toBeGreaterThan(0);

        const answer = await useLinkFully(token);

        expect(answer).toEqual({ status: 400, code: "setup_token_invalid", cookie: null });
        expect(await storedHash(member.userId)).toBe(hashBefore);
        expect(await consumedAt(member.userId)).toBeNull();
        expect(await sessionCount(member.userId)).toBe(sessionsBefore);
      } finally {
        await fixture.cleanup();
      }
    },
    30_000,
  );

  it.each(["flag", "primary"] as const)(
    "is refused by the read-only check the page opens with when made an administrator by %s, and the link is not spent",
    async (how) => {
      const fixture = await createIntegrationFixture(`reset-owner-admin-${how}`);
      try {
        const member = await fixture.session("member");
        await seedLocalCredential(member.userId, OLD_PASSWORD);
        const token = await storeLink(member.userId, "reset");
        await expect(setupTokenOwner(token)).resolves.toBe(member.userId);

        await makeAdministrator(member.userId, how);

        await expect(setupTokenOwner(token)).rejects.toMatchObject({ code: "setup_token_invalid" });
        expect(await consumedAt(member.userId)).toBeNull();
      } finally {
        await fixture.cleanup();
      }
    },
    30_000,
  );

  it.each(["flag", "primary"] as const)(
    "does not stop a recovery link for an administrator made by %s: it sets the password as before",
    async (how) => {
      const fixture = await createIntegrationFixture(`reset-admin-recovery-${how}`);
      try {
        const member = await fixture.session("member");
        await seedLocalCredential(member.userId, OLD_PASSWORD);
        await makeAdministrator(member.userId, how);
        const hashBefore = await storedHash(member.userId);
        const token = await storeLink(member.userId, "recovery");

        await expect(setupTokenOwner(token)).resolves.toBe(member.userId);
        const answer = await useLink(token);

        expect(answer.status).toBe(200);
        expect(await storedHash(member.userId)).not.toBe(hashBefore);
        expect(await consumedAt(member.userId)).not.toBeNull();
      } finally {
        await fixture.cleanup();
      }
    },
    30_000,
  );

  it("does not stop a setup link for an administrator either", async () => {
    const fixture = await createIntegrationFixture("reset-admin-setup");
    try {
      const member = await fixture.session("member");
      await makeAdministrator(member.userId, "flag");
      const token = await storeLink(member.userId, "setup");

      await expect(setupTokenOwner(token)).resolves.toBe(member.userId);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it.each(["flag", "primary"] as const)(
    "works again with a fresh reset link once administration (%s) is taken away: 200",
    async (how) => {
      const fixture = await createIntegrationFixture(`reset-admin-removed-${how}`);
      try {
        const member = await fixture.session("member");
        await seedLocalCredential(member.userId, OLD_PASSWORD);
        await makeAdministrator(member.userId, how);
        const refused = await storeLink(member.userId, "reset");
        expect((await useLink(refused)).code).toBe("setup_token_invalid");

        if (how === "flag") await getDb().update(users).set({ isInstanceAdmin: false }).where(eq(users.id, member.userId));
        else await getDb().delete(instanceAuthority);
        const hashBefore = await storedHash(member.userId);
        const fresh = await storeLink(member.userId, "reset");
        const answer = await useLinkFully(fresh);

        expect(answer.status).toBe(200);
        expect(await storedHash(member.userId)).not.toBe(hashBefore);
        expect(answer.cookie).not.toBeNull();
      } finally {
        await fixture.cleanup();
      }
    },
    30_000,
  );

  it("does not stretch to the owner of a household who is not an administrator: the link works", async () => {
    const fixture = await createIntegrationFixture("reset-household-owner");
    try {
      const owner = await fixture.session("owner");
      const [flags] = await getDb().select({ admin: users.isInstanceAdmin }).from(users).where(eq(users.id, owner.userId));
      expect(flags.admin).toBe(false);
      await seedLocalCredential(owner.userId, OLD_PASSWORD);
      const token = await storeLink(owner.userId, "reset");

      expect((await useLink(token)).status).toBe(200);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);
});

describe("a new password retires every other live link (ADR-0053 §5, \"A new password retires every other live link\")", () => {
  const MEMBERS_OWN_PASSWORD = "a-password-from-settings";

  async function newHash(password = MEMBERS_OWN_PASSWORD): Promise<string> {
    return hashPassword(password);
  }

  /** What the table says of each of an account's links, by purpose. */
  async function linkRows(userId: string): Promise<Record<string, { consumedAt: Date | null; live: boolean }>> {
    const rows = await getDb().select({
      purpose: credentialSetupTokens.purpose,
      consumedAt: credentialSetupTokens.consumedAt,
      expiresAt: credentialSetupTokens.expiresAt,
    }).from(credentialSetupTokens).where(eq(credentialSetupTokens.userId, userId));
    return Object.fromEntries(rows.map((row) => [row.purpose, {
      consumedAt: row.consumedAt,
      live: row.consumedAt === null && row.expiresAt.getTime() > Date.now(),
    }]));
  }

  /** The link is dead when the page opens it and when it is used, and the used attempt changes nothing. */
  async function expectDead(token: string, userId: string): Promise<void> {
    await expect(setupTokenOwner(token)).rejects.toMatchObject({ code: "setup_token_invalid" });
    const hashBefore = await storedHash(userId);
    expect(await useLink(token)).toEqual({ status: 400, code: "setup_token_invalid" });
    expect(await storedHash(userId)).toBe(hashBefore);
  }

  it("a live reset link is dead after the member changes the password in Settings, and the password stays the member's own", async () => {
    const fixture = await createIntegrationFixture("reset-retired-settings");
    try {
      const member = await fixture.session("member");
      await seedLocalCredential(member.userId, OLD_PASSWORD);
      const token = await storeLink(member.userId, "reset");
      await expect(setupTokenOwner(token)).resolves.toBe(member.userId);

      const chosen = await newHash();
      await setPassword(member.userId, chosen, member.userId);

      await expectDead(token, member.userId);
      expect(await storedHash(member.userId)).toBe(chosen);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("a live reset link is dead after a required change at sign-in (completePasswordRenewal), and the password stays the member's own", async () => {
    const fixture = await createIntegrationFixture("reset-retired-renewal");
    try {
      const member = await fixture.session("member");
      await seedLocalCredential(member.userId, OLD_PASSWORD);
      const marked = new Date(Math.floor(Date.now() / 1000) * 1000);
      await getDb().update(localCredentials).set({ passwordChangeRequiredAt: marked }).where(eq(localCredentials.userId, member.userId));
      const token = await storeLink(member.userId, "reset");

      const chosen = await newHash();
      await completePasswordRenewal(member.userId, marked, chosen, "unused");

      await expectDead(token, member.userId);
      expect(await storedHash(member.userId)).toBe(chosen);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("a FIRST password set in Settings ends a live setup, recovery and reset link of an account that had none, expired and never marked used", async () => {
    const fixture = await createIntegrationFixture("reset-retired-first");
    try {
      const member = await fixture.session("member");
      expect(await storedHash(member.userId)).toBeUndefined();
      const tokens = {
        setup: await storeLink(member.userId, "setup"),
        recovery: await storeLink(member.userId, "recovery"),
        reset: await storeLink(member.userId, "reset"),
      };
      expect(Object.values(await linkRows(member.userId)).every((row) => row.live)).toBe(true);

      const chosen = await newHash();
      await setPassword(member.userId, chosen, member.userId);

      expect(await linkRows(member.userId)).toEqual({
        setup: { consumedAt: null, live: false },
        recovery: { consumedAt: null, live: false },
        reset: { consumedAt: null, live: false },
      });
      for (const token of Object.values(tokens)) await expectDead(token, member.userId);
      expect(await storedHash(member.userId)).toBe(chosen);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("using one link ends another live link of the same account: the used one is the only one marked used, the other is expired", async () => {
    const fixture = await createIntegrationFixture("reset-retired-by-use");
    try {
      const member = await fixture.session("member");
      await seedLocalCredential(member.userId, OLD_PASSWORD);
      const used = await storeLink(member.userId, "recovery");
      const other = await storeLink(member.userId, "reset");

      expect((await useLink(used)).status).toBe(200);

      const rows = await linkRows(member.userId);
      expect(rows.recovery.consumedAt).not.toBeNull();
      expect(rows.reset).toEqual({ consumedAt: null, live: false });
      const afterUse = await storedHash(member.userId);
      await expect(setupTokenOwner(other)).rejects.toMatchObject({ code: "setup_token_invalid" });
      expect(await useLink(other)).toEqual({ status: 400, code: "setup_token_invalid" });
      expect(await storedHash(member.userId)).toBe(afterUse);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("another account's live link is untouched, and still works", async () => {
    const fixture = await createIntegrationFixture("reset-retired-other-account");
    try {
      const member = await fixture.session("member");
      const owner = await fixture.session("owner");
      await seedLocalCredential(member.userId, OLD_PASSWORD);
      await seedLocalCredential(owner.userId, OLD_PASSWORD);
      const ownersToken = await storeLink(owner.userId, "reset");

      await setPassword(member.userId, await newHash(), member.userId);

      expect(await linkRows(owner.userId)).toEqual({ reset: { consumedAt: null, live: true } });
      await expect(setupTokenOwner(ownersToken)).resolves.toBe(owner.userId);
      expect((await useLink(ownersToken)).status).toBe(200);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);

  it("a change that is refused and rolled back leaves the link live and the password as it was", async () => {
    const fixture = await createIntegrationFixture("reset-retired-rollback");
    try {
      const member = await fixture.session("member");
      await seedLocalCredential(member.userId, OLD_PASSWORD);
      const hashBefore = await storedHash(member.userId);
      const token = await storeLink(member.userId, "reset");
      const noSuchActor = "00000000-0000-4000-8000-000000000000";

      /* The change's own audit row names an actor that does not exist, so the transaction fails at its last step, after the password and any link retirement were written. */
      await expect(setPassword(member.userId, await newHash(), noSuchActor)).rejects.toThrow();

      expect(await storedHash(member.userId)).toBe(hashBefore);
      expect(await linkRows(member.userId)).toEqual({ reset: { consumedAt: null, live: true } });
      await expect(setupTokenOwner(token)).resolves.toBe(member.userId);
    } finally {
      await fixture.cleanup();
    }
  }, 30_000);
});
