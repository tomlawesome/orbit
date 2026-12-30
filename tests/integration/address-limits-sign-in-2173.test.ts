import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDb } from "@/db";
import { auditLog, instanceAuthority, localCredentials, users } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { createRouter } from "@/server/http/router";
import { routes } from "@/server/http/routes";
import { createLocalUser } from "@/server/local-credentials";
import { ORIGIN } from "./support/auth";
import { cleanupIntegrationEnvironment } from "./support/fixtures";

/**
 * #2173, ADR-0054 build order 6: a sign-in refused by its address changes no
 * account's count. Real accounts, the real router and the real password
 * checking; the proxy is named the way the setting names it.
 */

const router = createRouter(routes);

const PASSWORD = "a-correct-local-password";
const WRONG_PASSWORD = "a-wrong-local-password";
const PROXY = "192.0.2.1";
const VISITOR = "203.0.113.201";
const FREE_ATTEMPTS = 5;

const saved = process.env.ORBIT_TRUSTED_PROXIES;
beforeEach(() => {
  process.env.ORBIT_TRUSTED_PROXIES = PROXY;
});
afterEach(async () => {
  if (saved === undefined) delete process.env.ORBIT_TRUSTED_PROXIES;
  else process.env.ORBIT_TRUSTED_PROXIES = saved;
  const db = getDb();
  await db.delete(instanceAuthority);
  await db.delete(auditLog);
  const existing = await db.select({ id: users.id }).from(users);
  if (existing.length > 0) await db.delete(users).where(inArray(users.id, existing.map((row) => row.id)));
});
afterAll(async () => {
  await cleanupIntegrationEnvironment();
});

/** A sign-in as the named proxy passes it on: the peer is the proxy, the visitor is in the header. */
async function signIn(email: string, password: string): Promise<Response> {
  const request = new Request(`${ORIGIN}/api/auth/local/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      "x-forwarded-for": VISITOR,
    },
    body: JSON.stringify({ email, password }),
  });
  const response = await router.handle(request, { clientAddress: () => PROXY });
  if (response === null) throw new Error("the engine has no route for sign-in");
  return response;
}

async function failedAttempts(userId: string): Promise<number> {
  const [row] = await getDb()
    .select({ count: localCredentials.failedAttemptCount })
    .from(localCredentials)
    .where(eq(localCredentials.userId, userId));
  return row.count;
}

describe("a sign-in refused by its address (ADR-0054 section 5)", () => {
  it("answers 429 too_many_attempts to the right password and leaves the account's failed_attempt_count where it was", async () => {
    const email = "harlow@local.invalid";
    const user = await createLocalUser({ email, displayName: "Local harlow", passwordHash: await hashPassword(PASSWORD) });

    for (let attempt = 0; attempt < FREE_ATTEMPTS; attempt += 1) {
      expect((await signIn(email, WRONG_PASSWORD)).status).toBe(401);
    }
    const before = await failedAttempts(user.id);
    expect(before).toBe(FREE_ATTEMPTS);

    const refused = await signIn(email, PASSWORD);
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("too_many_attempts");
    expect(await failedAttempts(user.id)).toBe(before);

    // Refused again, with another wrong password: still nothing is counted against the account.
    expect((await signIn(email, WRONG_PASSWORD)).status).toBe(429);
    expect(await failedAttempts(user.id)).toBe(before);
  });
});
