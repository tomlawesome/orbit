import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { auditLog, instanceAuthority, signInApprovals, users } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { createRouter } from "@/server/http/router";
import { routes } from "@/server/http/routes";
import { createLocalUser } from "@/server/local-credentials";
import { ORIGIN } from "./support/auth";
import { useCheapPasswordHashing } from "./support/cheap-password-hashing";
import { cleanupIntegrationEnvironment } from "./support/fixtures";
import { clearSending, setUpSending } from "./support/mail-sending-1629";

/**
 * #2173, ADR-0054 section 2: a right password from an unknown browser opens a
 * sign-in approval that records the visitor's network address, and the
 * approval screen's data shows it. Real accounts and the real router, through
 * POST /api/auth/local/login and POST /api/auth/approve/view; the proxy is
 * named the way the setting names it.
 */

/* Mail is captured at the transport library, as the other sign-in suites do. */
const mail = vi.hoisted(() => ({ sent: [] as Array<{ text: string }> }));
vi.mock("nodemailer", () => {
  const createTransport = () => ({
    async sendMail(message: { text: string }) {
      mail.sent.push({ text: message.text });
      return { messageId: "fixture" };
    },
    async verify() { return true; },
    close() {},
  });
  return { default: { createTransport }, createTransport };
});

useCheapPasswordHashing();

const router = createRouter(routes);

const PASSWORD = "a-correct-local-password";
const PROXY = "192.0.2.1";
const OTHER_PROXY = "192.0.2.2";
const VISITOR = "198.51.100.7";
const FORGED = "203.0.113.99";
const UNREADABLE = "an address Orbit could not read";

const saved = process.env.ORBIT_TRUSTED_PROXIES;
const created: string[] = [];

beforeEach(async () => {
  mail.sent.length = 0;
  process.env.ORBIT_TRUSTED_PROXIES = `${PROXY},${OTHER_PROXY}`;
  /* A relay is configured: that is what turns the approval on. */
  const administrator = await seedAccount("sending-admin");
  await getDb().update(users).set({ isInstanceAdmin: true }).where(eq(users.id, administrator.id));
  await setUpSending(administrator.id);
});
afterEach(async () => {
  if (saved === undefined) delete process.env.ORBIT_TRUSTED_PROXIES;
  else process.env.ORBIT_TRUSTED_PROXIES = saved;
  await clearSending();
  const db = getDb();
  await db.delete(signInApprovals);
  await db.delete(instanceAuthority);
  await db.delete(auditLog);
  if (created.length > 0) await db.delete(users).where(inArray(users.id, created));
  created.length = 0;
});
afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

async function seedAccount(label: string): Promise<{ id: string; email: string }> {
  const email = `${label}@address.invalid`;
  const user = await createLocalUser({ email, displayName: `Address ${label}`, passwordHash: await hashPassword(PASSWORD) });
  created.push(user.id);
  return { id: user.id, email };
}

async function ask(path: string, peer: string, body: unknown, forwarded?: string): Promise<Response> {
  const request = new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      ...(forwarded === undefined ? {} : { "x-forwarded-for": forwarded }),
    },
    body: JSON.stringify(body),
  });
  const response = await router.handle(request, { clientAddress: () => peer });
  if (response === null) throw new Error(`the engine has no route for ${path}`);
  return response;
}

/** Signs in with the right password from `peer`, then reads the approval screen's data from the mailed link. */
async function whereTheScreenSays(label: string, peer: string, forwarded?: string): Promise<string> {
  const { email } = await seedAccount(label);
  const typed = await ask("/api/auth/local/login", peer, { email, password: PASSWORD }, forwarded);
  expect(typed.status).toBe(200);
  expect(((await typed.json()) as { authenticated: boolean }).authenticated).toBe(false);

  const message = mail.sent.at(-1);
  if (!message) throw new Error("no approval mail was sent");
  const match = /\/approve\/([^\s"'<>]+)/u.exec(message.text);
  if (!match) throw new Error("the mail carries no approval link");

  const viewed = await ask("/api/auth/approve/view", peer, { token: decodeURIComponent(match[1]) });
  expect(viewed.status).toBe(200);
  const answer = (await viewed.json()) as { request: { where: string; state: string } | null };
  expect(answer.request?.state).toBe("open");
  return answer.request?.where ?? "";
}

describe("the address on a sign-in approval (ADR-0054 section 2)", () => {
  it("shows the visitor's forwarded address, not the named proxy's, when the proxy passes one on", async () => {
    const where = await whereTheScreenSays("forwarded", PROXY, VISITOR);

    expect(where).toBe(VISITOR);
    expect(where).not.toContain(PROXY);
    const [row] = await getDb().select({ address: signInApprovals.clientAddress }).from(signInApprovals);
    expect(row.address).toBe(VISITOR);
  });

  it("shows the rightmost entry that is not on the list, never a forged entry further left", async () => {
    const where = await whereTheScreenSays("forged", PROXY, `${FORGED}, ${VISITOR}, ${OTHER_PROXY}`);

    expect(where).toBe(VISITOR);
    expect(where).not.toContain(FORGED);
  });

  it("ignores the header and shows the peer's own address when the peer is not named", async () => {
    const where = await whereTheScreenSays("direct", FORGED, VISITOR);

    expect(where).toBe(FORGED);
    expect(where).not.toContain(VISITOR);
  });

  it("shows no address, not the proxy's and not the header text, when the named proxy sends no usable one", async () => {
    const missing = await whereTheScreenSays("missing", PROXY);
    expect(missing).toBe(UNREADABLE);
    expect(missing).not.toContain(PROXY);

    const junk = await whereTheScreenSays("junk", PROXY, "not-an-address, unknown");
    expect(junk).toBe(UNREADABLE);
    expect(junk).not.toContain(PROXY);
    expect(junk).not.toContain("not-an-address");
  });
});
