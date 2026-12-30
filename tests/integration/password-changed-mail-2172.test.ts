import { createHash, randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { credentialSetupTokens, instanceAuthority, localCredentials, users } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { createLocalUser, verifyCredential } from "@/server/local-credentials";
import { nextTurn, until } from "../../scripts/test-wait.mjs";
import { ORIGIN } from "./support/auth";
import { useCheapPasswordHashing } from "./support/cheap-password-hashing";
import { cleanupIntegrationEnvironment, createIntegrationFixture } from "./support/fixtures";
import { clearMailState, fakeTransporter, setUpSending } from "./support/mail-sending-1629";
import { callRoute, loadRoute } from "./support/request-event";

/**
 * THE NOTICE THAT A PASSWORD WAS CHANGED (#2172, ADR-0055 section 8, build
 * step 5).
 *
 * Using a `reset` or `recovery` link replaces an existing password, and the
 * account is told, after the answer and on a best-effort basis. A first
 * password (a `setup` link) is not a change and sends nothing. The words of
 * the mail are tested in `reset-mail.test.ts`; here the mail must exist, go to
 * the account, and never change the answer or the new password.
 *
 * Mail goes through the real sending path with only nodemailer's transport
 * stood in, the way `admin-set-address-1869` does it.
 */

const mocks = vi.hoisted(() => ({ createTransport: vi.fn() }));
vi.mock("nodemailer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("nodemailer")>();
  const replaced = { ...actual, createTransport: mocks.createTransport };
  return { ...replaced, default: { ...actual.default, createTransport: mocks.createTransport } };
});

useCheapPasswordHashing();

const { POST: consumeSetup } = await loadRoute("auth/local/setup");

const OLD_PASSWORD = "a-password-set-earlier";
const NEW_PASSWORD = "a-freshly-chosen-password";
const HOUR_MS = 60 * 60 * 1000;
const SUBJECT = "Your Orbit password was changed";

let adminId: string;
let cleanupFixture: () => Promise<void>;
let sendMail: ReturnType<typeof vi.fn>;
let messages: Array<{ to: unknown; subject: unknown; text: unknown }>;

beforeAll(async () => {
  const fixture = await createIntegrationFixture("password-changed-mail");
  adminId = (await fixture.session("admin")).userId;
  cleanupFixture = () => fixture.cleanup();
});

beforeEach(async () => {
  messages = [];
  sendMail = vi.fn(async (message: { to: unknown; subject: unknown; text: unknown }) => {
    messages.push({ to: message.to, subject: message.subject, text: message.text });
    return { messageId: "<fake@orbit-test.example>" };
  });
  mocks.createTransport.mockReset();
  mocks.createTransport.mockImplementation(() => ({ ...fakeTransporter(), sendMail }));
  await setUpSending(adminId);
});

afterEach(async () => {
  await clearMailState();
  await getDb().delete(instanceAuthority);
});

afterAll(async () => {
  await cleanupFixture();
  await cleanupIntegrationEnvironment();
});

async function account(options: { password: boolean }): Promise<{ id: string; email: string }> {
  const email = `changed-${randomUUID().slice(0, 8)}@example.org`;
  const user = await createLocalUser({ email, displayName: "Changed Tester" }, { createdByUserId: adminId });
  if (options.password) {
    await getDb().insert(localCredentials).values({ userId: user.id, passwordHash: await hashPassword(OLD_PASSWORD) });
  }
  return { id: user.id, email };
}

/** A live link written straight to the table; the token is what a browser would carry. */
async function link(userId: string, purpose: "setup" | "recovery" | "reset"): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await getDb().delete(credentialSetupTokens).where(eq(credentialSetupTokens.userId, userId));
  await getDb().insert(credentialSetupTokens).values({
    userId,
    tokenHash: createHash("sha256").update(token, "utf8").digest("hex"),
    purpose,
    expiresAt: new Date(Date.now() + HOUR_MS),
    createdByUserId: purpose === "reset" ? null : adminId,
  });
  return token;
}

async function use(token: string) {
  const response = await callRoute(consumeSetup, {
    url: `${ORIGIN}/api/auth/local/setup`,
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ token, password: NEW_PASSWORD }),
  });
  return { status: response.status, cookie: response.headers.get("set-cookie") };
}

describe("the notice that a password was changed", () => {
  it.each(["reset", "recovery"] as const)("is sent once to the account after a %s link replaces its password", async (purpose) => {
    const who = await account({ password: true });

    const answer = await use(await link(who.id, purpose));

    expect(answer.status).toBe(200);
    await until("the notice went", () => messages.length >= 1);
    await nextTurn();
    expect(messages).toHaveLength(1);
    expect(messages[0].to).toBe(who.email);
    expect(messages[0].subject).toBe(SUBJECT);
    /* A notice must never be a way to set a password. */
    expect(String(messages[0].text)).not.toMatch(/\/setup\//u);
  }, 20_000);

  /* Who can get them in again decides the last paragraph (ADR-0055 section 8). */
  it.each([
    ["a member", "none", /from the\s+sign-in page now/u],
    ["an administrator", "flag", /Ask another administrator for a\s+new\s+link now/u],
    ["the primary administrator", "primary", /Make a recovery link on the\s+server now/u],
  ] as const)("tells %s the way back that works for them", async (_who, standing, words) => {
    const who = await account({ password: true });
    if (standing !== "none") await getDb().update(users).set({ isInstanceAdmin: true }).where(eq(users.id, who.id));
    if (standing === "primary") {
      await getDb().delete(instanceAuthority);
      await getDb().insert(instanceAuthority).values({ primaryUserId: who.id });
    }

    expect((await use(await link(who.id, "recovery"))).status).toBe(200);

    await until("the notice went", () => messages.length >= 1);
    expect(String(messages[0].text)).toMatch(words);
  }, 20_000);

  it("is not sent for a first password: nothing went for the setup link, and the next change is the only mail", async () => {
    const first = await account({ password: false });
    const later = await account({ password: true });

    expect((await use(await link(first.id, "setup"))).status).toBe(200);
    expect((await use(await link(later.id, "recovery"))).status).toBe(200);

    await until("the notice for the later account went", () => messages.length >= 1);
    await nextTurn();
    expect(messages.map((message) => message.to)).toEqual([later.email]);
  }, 20_000);

  it("does not change the 200 answer or the new password when the mail cannot be sent", async () => {
    const who = await account({ password: true });
    sendMail.mockReset();
    sendMail.mockRejectedValue(Object.assign(new Error("connect refused relay.example"), { code: "ECONNREFUSED" }));

    const answer = await use(await link(who.id, "reset"));

    expect(answer.status).toBe(200);
    expect(answer.cookie).not.toBeNull();
    /* The notice was tried, and its failure changed nothing. */
    await until("the notice was tried", () => sendMail.mock.calls.length >= 1);
    expect(await verifyCredential(who.email, NEW_PASSWORD)).toEqual({ outcome: "verified", userId: who.id, credentialVersion: expect.any(Date) });
  }, 20_000);
});
