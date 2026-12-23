import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db";
import { credentialSetupTokens, externalIdentities, localCredentials } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { createLocalUserAndSendSetupLink, sendSetupLink } from "@/server/local-credentials/setup-mail";
import type { SmtpNotification } from "@/server/notification-worker";
import { ORIGIN } from "./support/auth";
import { cleanupIntegrationEnvironment, createIntegrationFixture, type IntegrationFixture } from "./support/fixtures";
import { callRouteForSession, loadRoute } from "./support/request-event";

/**
 * WHEN SOMEBODY'S SETUP LINK STOPS WORKING: `setupLinkEndsAt` (#2131,
 * design/v19/administration/round-2/build-notes.md, "People").
 *
 * One read-only field on each person in `GET /api/admin/users`, which only an
 * administrator may read:
 *
 *   - the person can sign in (a password, or a linked identity): the key is ABSENT;
 *   - they cannot, and have an unused setup link: the ISO time their NEWEST one
 *     ends, also when that has passed (the screen then says it has run out);
 *   - they cannot, and have no unused setup link: `null`.
 *
 * The link itself is never in the answer: not its token, nor the digest of it.
 * Written before the field exists.
 */

const { GET: listUsers } = await loadRoute("admin/users");

const DAY_MS = 24 * 60 * 60 * 1000;
const FIVE_DAYS_MS = 5 * DAY_MS;

let fixture: IntegrationFixture;

beforeEach(async () => {
  fixture = await createIntegrationFixture("admin-setup-link-ends-2131");
});

afterEach(async () => {
  await fixture.cleanup();
});

afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

type Person = { id: string; setupLinkEndsAt?: string | null };

async function read(role: "admin" | "member" = "admin") {
  const response = await callRouteForSession(listUsers, await fixture.session(role), { url: `${ORIGIN}/api/admin/users`, method: "GET" });
  const text = await response.text();
  return { status: response.status, text, users: ((JSON.parse(text) as { users?: Person[] }).users ?? []) };
}

async function personAt(userId: string): Promise<Person> {
  const answer = await read();
  expect(answer.status).toBe(200);
  const person = answer.users.find((one) => one.id === userId);
  if (!person) throw new Error("The people answer does not have this person");
  return person;
}

const sent: SmtpNotification[] = [];
/** Keeps the mail instead of sending it; the only place a link can be read. */
const mailer = { async sendEmail(notification: SmtpNotification) { sent.push(notification); } };
function lastToken(): string {
  const link = /https?:\/\/\S*\/setup\/(\S+)/u.exec(sent.at(-1)?.text ?? "");
  if (!link) throw new Error("The setup mail carried no link");
  return decodeURIComponent(link[1]);
}

/** Somebody invited, who has not set up a way to sign in. */
async function invited(expiresInDays = 7): Promise<string> {
  const { user } = await createLocalUserAndSendSetupLink(
    fixture.users.admin.id,
    { email: `invited-${crypto.randomUUID()}@example.test`, displayName: "Invited Person" },
    { mailer, expiresInDays },
  );
  return user.id;
}

const linksOf = (userId: string) => getDb().select().from(credentialSetupTokens).where(eq(credentialSetupTokens.userId, userId));

describe("GET /api/admin/users: setupLinkEndsAt (#2131)", () => {
  it("is when the unused link of somebody who cannot sign in yet ends", async () => {
    const userId = await invited(3);
    const [link] = await linksOf(userId);
    expect(link.expiresAt.getTime()).toBeGreaterThan(Date.now() + 2 * DAY_MS);
    expect((await personAt(userId)).setupLinkEndsAt).toBe(link.expiresAt.toISOString());
  });

  it("is the newest link's end after a second one is sent, also when that one is the shorter", async () => {
    const userId = await invited(14);
    const [first] = await linksOf(userId);
    await sendSetupLink(fixture.users.admin.id, userId, { mailer, expiresInDays: 2 });
    const second = (await linksOf(userId)).find((link) => link.id !== first.id);
    if (!second) throw new Error("No second link was made");
    // The order they were made in decides, not which ends last: the first is put back to its full 14 days.
    await getDb().update(credentialSetupTokens).set({ expiresAt: first.expiresAt }).where(eq(credentialSetupTokens.id, first.id));
    expect((await personAt(userId)).setupLinkEndsAt).toBe(second.expiresAt.toISOString());
  });

  it("is a time already past when the link has run out", async () => {
    const userId = await invited();
    const ended = new Date(Date.now() - FIVE_DAYS_MS);
    await getDb().update(credentialSetupTokens)
      .set({ createdAt: new Date(ended.getTime() - 7 * DAY_MS), expiresAt: ended }).where(eq(credentialSetupTokens.userId, userId));
    expect((await personAt(userId)).setupLinkEndsAt).toBe(ended.toISOString());
  });

  it("is null when they were never sent a link", async () => {
    const userId = await invited();
    await getDb().delete(credentialSetupTokens).where(eq(credentialSetupTokens.userId, userId));
    expect((await personAt(userId)).setupLinkEndsAt).toBeNull();
  });

  it("is null when their only link has been used", async () => {
    const userId = await invited();
    await getDb().update(credentialSetupTokens).set({ consumedAt: new Date() }).where(eq(credentialSetupTokens.userId, userId));
    expect((await personAt(userId)).setupLinkEndsAt).toBeNull();
  });

  it("does not take a password-recovery link for a setup link", async () => {
    const userId = await invited();
    await getDb().update(credentialSetupTokens).set({ purpose: "recovery" }).where(eq(credentialSetupTokens.userId, userId));
    expect((await personAt(userId)).setupLinkEndsAt).toBeNull();
  });

  it("is absent once they have a password, though a link is still unused", async () => {
    const userId = await invited();
    expect(await personAt(userId)).toHaveProperty("setupLinkEndsAt");
    await getDb().insert(localCredentials).values({ userId, passwordHash: await hashPassword("a-password-they-chose") });
    expect(await personAt(userId)).not.toHaveProperty("setupLinkEndsAt");
  });

  it("is absent once they have a linked identity", async () => {
    const userId = await invited();
    expect(await personAt(userId)).toHaveProperty("setupLinkEndsAt");
    await getDb().insert(externalIdentities).values({ userId, issuer: "https://oidc.invalid.example", subject: `linked-${userId}` });
    expect(await personAt(userId)).not.toHaveProperty("setupLinkEndsAt");
  });

  it("each person has their own", async () => {
    const waiting = await invited(3), out = await invited(9);
    const [mine] = await linksOf(waiting), [theirs] = await linksOf(out);
    expect((await personAt(waiting)).setupLinkEndsAt).toBe(mine.expiresAt.toISOString());
    expect((await personAt(out)).setupLinkEndsAt).toBe(theirs.expiresAt.toISOString());
  });

  it("tells an administrator when the link ends, and never the link", async () => {
    const userId = await invited();
    const [link] = await linksOf(userId);
    const { text } = await read();
    expect(text).toContain(link.expiresAt.toISOString());
    for (const secret of [lastToken(), link.tokenHash, link.id, "/setup/", "tokenHash"]) expect(text).not.toContain(secret);
  });

  it("tells anybody else nothing", async () => {
    const userId = await invited();
    const [link] = await linksOf(userId);
    // The administrator's answer has it, so the refusal below is not passing on an answer that never held it.
    expect((await read()).text).toContain("setupLinkEndsAt");
    const refused = await read("member");
    expect(refused.status).toBe(403);
    expect(refused.users).toEqual([]);
    expect(refused.text).not.toContain("setupLinkEndsAt");
    expect(refused.text).not.toContain(link.expiresAt.toISOString());
  });
});
