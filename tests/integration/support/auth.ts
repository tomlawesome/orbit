/**
 * Shared sign-in scaffolding for the integration suites: the request origin,
 * a signed-in actor, local and provider-only accounts, and the error-response
 * check. Each suite names its own accounts through `TestUserNaming`, so the
 * addresses and subjects a suite asserts on stay the suite's own.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import { getDb } from "@/db";
import { externalIdentities, localCredentials, sessions, userPreferences, users } from "@/db/schema";
import { sessionCookieName } from "@/lib/auth/cookies";
import { hashPassword } from "@/lib/auth/password";
import { createSession, csrfTokenForSession, readSession } from "@/lib/auth/session";
import { getAuthConfig } from "@/lib/env";
import { createLocalUser, linkIdentity } from "@/server/local-credentials";
import { accountAddressColumns } from "./fixtures";

export const ORIGIN = "http://127.0.0.1:3000";

export interface Actor {
  id: string;
  email: string;
  sessionId: string;
  cookie: string;
  csrfToken: string;
}

/** How a suite names the accounts it creates, and where it records them for cleanup. */
export interface TestUserNaming {
  /** The address domain: `${label}@${domain}`. */
  domain: string;
  /** The display name is `${displayPrefix} ${label}`. */
  displayPrefix: string;
  /** The provider subject is `${subjectPrefix}${label}`. */
  subjectPrefix: string;
  issuer: string;
  password: string;
  /** Receives every created user id so the suite can delete them afterwards. */
  created: string[];
}

/** A user with a password and, optionally, a linked provider identity and/or the instance-administrator flag. */
export async function localUser(
  naming: TestUserNaming,
  label: string,
  options: { identity?: boolean; administrator?: boolean } = {},
): Promise<string> {
  const user = await createLocalUser({
    email: `${label}@${naming.domain}`,
    displayName: `${naming.displayPrefix} ${label}`,
    passwordHash: await hashPassword(naming.password),
  });
  naming.created.push(user.id);
  if (options.identity) {
    await getDb().insert(externalIdentities).values({
      userId: user.id,
      issuer: naming.issuer,
      subject: `${naming.subjectPrefix}${label}`,
    });
  }
  if (options.administrator) {
    await getDb().update(users).set({ isInstanceAdmin: true }).where(eq(users.id, user.id));
  }
  return user.id;
}

/** A user with a provider identity and no password. */
export async function oidcUser(
  naming: TestUserNaming,
  label: string,
  options: { administrator?: boolean } = {},
): Promise<string> {
  const id = randomUUID();
  const [user] = await getDb().insert(users).values({
    id,
    ...(await accountAddressColumns(id, `${label}@${naming.domain}`)),
    emailVerified: true,
    displayName: `${naming.displayPrefix} ${label}`,
    isInstanceAdmin: options.administrator === true,
  }).returning({ id: users.id });
  naming.created.push(user.id);
  await getDb().insert(userPreferences).values({ userId: user.id });
  await getDb().insert(externalIdentities).values({
    userId: user.id,
    issuer: naming.issuer,
    subject: `${naming.subjectPrefix}${label}`,
  });
  return user.id;
}

/** Stores a password nobody types, for an account that must have one to open a sign-in approval. */
export async function storePassword(userId: string): Promise<void> {
  await getDb().insert(localCredentials).values({ userId, passwordHash: "a-hash-no-test-verifies" });
}

/** The version of the stored password, as a sign-in that has just checked it holds it. */
export async function credentialVersionOf(userId: string): Promise<Date> {
  const [row] = await getDb().select({ version: localCredentials.passwordChangedAt })
    .from(localCredentials).where(eq(localCredentials.userId, userId));
  if (!row) throw new Error("The account has no password");
  return row.version;
}

/**
 * Links a provider identity the way the callback does: with the live session
 * that began the link. The row exists only for the call, so a test that counts
 * sessions afterwards sees what it did before.
 */
export async function linkWithLiveSession(userId: string, identity: Parameters<typeof linkIdentity>[1]): Promise<void> {
  const [row] = await getDb().insert(sessions)
    .values({ userId, tokenHash: `test-${randomUUID()}`, expiresAt: new Date(Date.now() + 3_600_000) })
    .returning({ id: sessions.id });
  try {
    await linkIdentity(userId, identity, { sessionId: row.id });
  } finally {
    await getDb().delete(sessions).where(eq(sessions.id, row.id));
  }
}

export async function actorFor(userId: string): Promise<Actor> {
  const config = getAuthConfig();
  const { token } = await createSession(userId, config);
  const session = await readSession(
    { get: (name) => (name === sessionCookieName(config) ? token : undefined) },
    config,
  );
  if (!session) throw new Error("The session was not persisted");
  /* Readable here by construction: these journeys run with a working key, and
     the address is encrypted now (#969), so a null would mean the fixture lost
     the key rather than that the account has no address. Fail loudly. */
  if (session.user.email === null) throw new Error("The account address could not be read");
  return {
    id: userId,
    email: session.user.email,
    sessionId: session.id,
    cookie: `${sessionCookieName(config)}=${token}`,
    csrfToken: csrfTokenForSession(session, config),
  };
}

/** The response is the given status with the given error code and is not cacheable; returns the error body. */
export async function expectApiError(response: Response, status: number, code: string): Promise<{ message?: string }> {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json() as { error?: { code?: string; message?: string } };
  expect(body.error?.code).toBe(code);
  return body.error ?? {};
}
