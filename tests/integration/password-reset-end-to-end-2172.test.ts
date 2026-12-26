import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { credentialSetupTokens, instanceAuthority, localCredentials, sessions, users } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { createSession } from "@/lib/auth/session";
import { VERIFICATION_MAX_CONCURRENT, VERIFICATION_MAX_QUEUED, verificationGate } from "@/lib/auth/verification-gate";
import { getAuthConfig } from "@/lib/env";
import { createLocalUser, verifyCredential } from "@/server/local-credentials";
import { sendSetupLink } from "@/server/local-credentials/setup-mail";
import type { SmtpNotification } from "@/server/notification-worker";
import { until } from "../../scripts/test-wait.mjs";
import { ORIGIN } from "./support/auth";
import { useCheapPasswordHashing } from "./support/cheap-password-hashing";
import { cleanupIntegrationEnvironment, createIntegrationFixture } from "./support/fixtures";
import { clearMailState, fakeTransporter, setUpSending } from "./support/mail-sending-1629";
import { callRoute, loadRoute } from "./support/request-event";

/**
 * THE REQUIREMENT, END TO END (#2172, ADR-0053 section 6, build step 6).
 *
 * A member who has forgotten the password must get back in while sign-in is
 * flooded and while their account is locked, and an administrator must not
 * get in by mail at all. Everything here goes through the real routes and
 * the real database; only the mail transport is stood in.
 */

const mocks = vi.hoisted(() => ({
  createTransport: vi.fn(),
  /** Where the forgotten-password pipeline's own mail goes. */
  resetMailer: null as null | { sendEmail(notification: SmtpNotification): Promise<void> },
}));
vi.mock("nodemailer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("nodemailer")>();
  const replaced = { ...actual, createTransport: mocks.createTransport };
  return { ...replaced, default: { ...actual.default, createTransport: mocks.createTransport } };
});
vi.mock("@/server/local-credentials/reset-pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/local-credentials/reset-pipeline")>();
  const pipeline = actual.createPasswordResetPipeline({
    mailer: { sendEmail: (notification) => mocks.resetMailer!.sendEmail(notification) },
  });
  return { ...actual, passwordResetPipeline: pipeline };
});

useCheapPasswordHashing();

const { POST: askForReset } = await loadRoute("auth/local/reset");
const { POST: consumeSetup } = await loadRoute("auth/local/setup");

const OLD_PASSWORD = "a-password-set-earlier";
const NEW_PASSWORD = "a-freshly-chosen-password";
const SATURATING = VERIFICATION_MAX_CONCURRENT + VERIFICATION_MAX_QUEUED;
const SAME_ORIGIN = { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin" };

let adminId: string;
let cleanupFixture: () => Promise<void>;
let resetMail: SmtpNotification[];
let otherMail: Array<{ to: unknown; subject: unknown }>;
let held: { releaseOne(): void; releaseAll(): Promise<void> } | undefined;

beforeAll(async () => {
  const fixture = await createIntegrationFixture("reset-end-to-end");
  adminId = (await fixture.session("admin")).userId;
  cleanupFixture = () => fixture.cleanup();
});

beforeEach(async () => {
  resetMail = [];
  otherMail = [];
  mocks.resetMailer = { async sendEmail(notification) { resetMail.push(notification); } };
  mocks.createTransport.mockReset();
  mocks.createTransport.mockImplementation(() => ({
    ...fakeTransporter(),
    sendMail: async (message: { to: unknown; subject: unknown }) => {
      otherMail.push({ to: message.to, subject: message.subject });
      return { messageId: "<fake@orbit-test.example>" };
    },
  }));
  await setUpSending(adminId);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await held?.releaseAll();
  held = undefined;
  await clearMailState();
  await getDb().delete(instanceAuthority);
});

afterAll(async () => {
  await cleanupFixture();
  await cleanupIntegrationEnvironment();
});

async function memberWithPassword(): Promise<{ id: string; email: string }> {
  const email = `e2e-${randomUUID().slice(0, 8)}@example.org`;
  const user = await createLocalUser({ email, displayName: "End To End" }, { createdByUserId: adminId });
  await getDb().insert(localCredentials).values({ userId: user.id, passwordHash: await hashPassword(OLD_PASSWORD) });
  return { id: user.id, email };
}

/** Fills the application gate: 2 running and 16 waiting sign-in verifications, held on promises of the test's own. */
function saturateGate(): { releaseOne(): void; releaseAll(): Promise<void> } {
  const releases: Array<() => void> = [];
  const runs = Array.from({ length: SATURATING }, () => {
    const release = new Promise<void>((resolve) => releases.push(resolve));
    return verificationGate.run(async () => release, "open");
  });
  for (const run of runs) run.catch(() => undefined);
  return {
    releaseOne: () => releases[0](),
    async releaseAll() {
      for (const release of releases) release();
      await Promise.allSettled(runs);
    },
  };
}

async function post(handler: typeof askForReset, path: string, body: unknown) {
  return callRoute(handler, { url: `${ORIGIN}${path}`, method: "POST", headers: SAME_ORIGIN, body: JSON.stringify(body) });
}

const tokenIn = (mail: SmtpNotification) => decodeURIComponent(/https?:\/\/\S*\/setup\/([^\s<>"]+)/u.exec(mail.text)![1]);

async function settled(): Promise<void> {
  const { passwordResetPipeline } = await import("@/server/local-credentials/reset-pipeline");
  await until("the pipeline is empty", () => passwordResetPipeline.intake === 0 && passwordResetPipeline.sends === 0);
}

async function lockedUntil(userId: string): Promise<Date | null> {
  const [row] = await getDb().select({ at: localCredentials.lockedUntil }).from(localCredentials).where(eq(localCredentials.userId, userId));
  return row.at;
}

describe("a member who forgot the password, while sign-in is flooded and the account is locked", () => {
  it("gets a mail, uses its link, is signed in with the lock cleared and old sessions gone; the link then dies", async () => {
    const who = await memberWithPassword();
    const before = await createSession(who.id, getAuthConfig());
    expect(before.token).toBeTruthy();

    /* Lock the account by wrong passwords, then fill the gate. */
    for (let attempt = 0; attempt < 8; attempt += 1) await verifyCredential(who.email, `wrong-${attempt}`);
    expect(await lockedUntil(who.id)).not.toBeNull();
    held = saturateGate();
    expect(verificationGate.running).toBe(VERIFICATION_MAX_CONCURRENT);
    expect(verificationGate.waiting).toBe(VERIFICATION_MAX_QUEUED);

    const asked = await post(askForReset, "/api/auth/local/reset", { email: who.email });
    expect(asked.status).toBe(202);
    await until("the reset mail was sent", () => resetMail.length === 1);
    await settled();
    expect(resetMail[0].to).toBe(who.email);

    const token = tokenIn(resetMail[0]);
    /* The link's hash runs ahead of every waiting sign-in: it needs only one
       running slot to free, however many sign-ins are waiting. */
    const run = vi.spyOn(verificationGate, "run");
    const using = post(consumeSetup, "/api/auth/local/setup", { token, password: NEW_PASSWORD });
    await until("the link's hash reached the gate", () => run.mock.calls.length > 0);
    held!.releaseOne();
    const used = await using;

    expect(used.status).toBe(200);
    expect(used.headers.get("set-cookie")).not.toBeNull();
    expect(await lockedUntil(who.id)).toBeNull();
    const remaining = await getDb().select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, who.id));
    expect(remaining).toHaveLength(1);
    /* No approval mail went: whatever mail went by the real sending path is only the notice of the change. */
    expect(otherMail.filter((mail) => mail.subject !== "Your Orbit password was changed")).toEqual([]);

    const again = await post(consumeSetup, "/api/auth/local/setup", { token, password: "another-new-password-here" });
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe("setup_token_invalid");
  }, 60_000);

  it("gives the primary administrator no mail and no row, and a second administrator cannot send them a link either", async () => {
    const primary = await memberWithPassword();
    await getDb().insert(instanceAuthority).values({ primaryUserId: primary.id });
    held = saturateGate();

    const asked = await post(askForReset, "/api/auth/local/reset", { email: primary.email });
    expect(asked.status).toBe(202);
    await settled();
    expect(resetMail).toEqual([]);
    expect(await getDb().select({ id: credentialSetupTokens.id }).from(credentialSetupTokens)
      .where(eq(credentialSetupTokens.userId, primary.id))).toEqual([]);

    /* ADR-0053 build step 6 says a second administrator's recovery link lets
       the primary administrator in; `sendSetupLink` refuses that by design
       (ADR-0022 section 5): their way back is the recovery link on the server. */
    await expect(sendSetupLink(adminId, primary.id, { mailer: { async sendEmail() {} } }))
      .rejects.toMatchObject({ code: "primary_administrator_protected", status: 409 });
  }, 60_000);

  it("gives an administrator no mail and no row, and a recovery link sent by a second administrator lets them in", async () => {
    const administrator = await memberWithPassword();
    await getDb().update(users).set({ isInstanceAdmin: true }).where(eq(users.id, administrator.id));
    held = saturateGate();

    const asked = await post(askForReset, "/api/auth/local/reset", { email: administrator.email });
    expect(asked.status).toBe(202);
    await settled();
    expect(resetMail).toEqual([]);
    expect(await getDb().select({ id: credentialSetupTokens.id }).from(credentialSetupTokens)
      .where(eq(credentialSetupTokens.userId, administrator.id))).toEqual([]);

    const sent: SmtpNotification[] = [];
    await sendSetupLink(adminId, administrator.id, { mailer: { async sendEmail(notification: SmtpNotification) { sent.push(notification); } } });
    expect(sent).toHaveLength(1);
    const run = vi.spyOn(verificationGate, "run");
    const using = post(consumeSetup, "/api/auth/local/setup", { token: tokenIn(sent[0]), password: NEW_PASSWORD });
    await until("the link's hash reached the gate", () => run.mock.calls.length > 0);
    held.releaseOne();
    const used = await using;
    expect(used.status).toBe(200);
    expect(used.headers.get("set-cookie")).not.toBeNull();
  }, 60_000);
});
