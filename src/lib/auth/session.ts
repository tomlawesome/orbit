import { randomUUID } from "node:crypto";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import type { CookieReader } from "@/lib/http";
import { getDb } from "@/db";
import { auditLog, localCredentials, sessions, userPreferences, users } from "@/db/schema";
import type { AuthConfig } from "@/lib/env";
import { ACCOUNT_LIFECYCLE_LOCK_KEY, userAddressLockKey } from "@/lib/auth/authority-locks";
import { sessionCookieName } from "@/lib/auth/cookies";
import { constantTimeEqual, createCsrfToken, hashSessionToken, randomUrlSafe } from "@/lib/auth/crypto";
import { AuthError, CredentialSupersededError, PasswordChangeRequiredError } from "@/lib/auth/errors";
import type { PlanetSize, SkyDriver, TextSize } from "@/lib/preferences";
import { log, operationalDetail } from "@/lib/logger";
import { assertKeyUsable } from "@/server/key-state";
import { openInstanceMetadataReader, requireInstanceMetadataWriter } from "@/server/metadata/fields";
import { themePackOrDefault } from "@/lib/preferences";

export interface AuthenticatedSession {
  id: string;
  token: string;
  user: {
    id: string;
    /**
     * Null when the instance has no usable encryption key, or when the stored
     * value will not authenticate (#969). Never an empty string: a surface
     * that shows an address must be able to tell "cannot be read" from
     * "blank".
     */
    email: string | null;
    emailVerified: boolean;
    displayName: string;
    avatarUrl: string | null;
    isInstanceAdmin: boolean;
    themeId: string;
    textSize: TextSize;
    emailNotifications: boolean;
    pushNotifications: boolean;
    labelDays: number;
    skyDriver: SkyDriver;
    planetSize: PlanetSize;
    importanceOfferDismissed: boolean;
    /** When this user dismissed the "No recovery bundle exported" line (#1508), as an ISO time; null when never. */
    recoveryBundleWarningDismissedAt?: string | null;
    /** The first-warning days from the reader's own preferences row; null with no row (#1462). */
    firstWarningDays?: number | null;
  };
  activeHouseholdId: string | null;
  expiresAt: Date;
}

/**
 * `userAgent` is the request's own `User-Agent` header, truncated to a bound
 * that comfortably holds any real browser string while capping what a
 * hostile caller could stuff into the column. It is stored for the "where
 * you're signed in" list (#482) and never returned as-is — see
 * `lib/auth/device.ts` for the coarse word pair that list actually shows.
 */
const USER_AGENT_MAX_LENGTH = 256;

/**
 * The largest provider ID token a session keeps, in UTF-8 bytes, before
 * encryption (#1316 decision 26a, owner answer 4a). Real tokens with group
 * claims run to a few KiB; this is the per-row cap, in the style of
 * `USER_AGENT_MAX_LENGTH`, on top of the 1 MiB cap on the whole token
 * response. A larger token is not kept, and that session signs out of Orbit
 * only.
 */
export const ID_TOKEN_MAX_BYTES = 16 * 1024;

export interface CreateSessionOptions {
  /**
   * The provider's ID token, exactly as issued, for a session that began at
   * the provider. Sealed on the row so sign-out can send it as
   * `id_token_hint`; never returned by any read.
   */
  idToken?: string | null;
  /**
   * Work that must commit exactly when the session does, run in the
   * session's own transaction after its row is written: a spent sign-in
   * approval records here that it minted this session (#1943 SEC-H1).
   */
  alsoInTransaction?: (transaction: SessionTransaction) => Promise<void>;
  /**
   * The version of the password this session is minted from. Given, the session
   * is refused with `CredentialSupersededError` once another password is saved.
   */
  credentialVersion?: Date;
}

/** The transaction `createSession` writes the session row in. */
export type SessionTransaction = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

/**
 * Refuses a proof whose password has been replaced or removed since: the
 * version is `password_changed_at`, read again under the lock every save
 * takes, so no save can land between this check and the caller's commit.
 *
 * Compared here and never in SQL: the column keeps microseconds and a `Date`
 * does not, so a stored value need not equal the one read from it.
 */
export async function assertCredentialCurrent(
  transaction: SessionTransaction,
  userId: string,
  version: Date,
): Promise<void> {
  await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userAddressLockKey(userId)}, 0))`);
  const [credential] = await transaction
    .select({ version: localCredentials.passwordChangedAt })
    .from(localCredentials)
    .where(eq(localCredentials.userId, userId))
    .limit(1);
  if (credential?.version.getTime() !== version.getTime()) throw new CredentialSupersededError();
}

export async function createSession(
  userId: string,
  config: AuthConfig,
  userAgent?: string | null,
  options: CreateSessionOptions = {},
): Promise<{ token: string; expiresAt: Date }> {
  /* Belt and braces (#1405): no usable encryption key, no session, whatever
     wrapper a future route forgot. Every route that reaches here is behind
     the API key gate, or (the provider callback) calls it first. */
  assertKeyUsable();
  const token = randomUrlSafe(32);
  const expiresAt = new Date(Date.now() + config.sessionTtlSeconds * 1000);
  /* Generated here rather than by the column default, because the ID token
     is sealed to the row id (the AAD) before the row exists. */
  const id = randomUUID();
  const idToken = keepableIdToken(options.idToken, id);
  await getDb().transaction(async (transaction) => {
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ACCOUNT_LIFECYCLE_LOCK_KEY}, 0))`);
    /* Before any row: a password save holds this lock while it waits for the
       account's rows, so taking it after them could be a deadlock. */
    if (options.credentialVersion) await assertCredentialCurrent(transaction, userId, options.credentialVersion);
    /* Sweep on insert (#1316): nothing else deletes a session whose cookie is
       never shown again, and such a row now holds an ID token. Sessions are
       created rarely enough that one statement here costs nothing; it is the
       shape `sealStepUpProof` already uses. */
    await transaction.delete(sessions).where(lt(sessions.expiresAt, new Date()));
    const [user] = await transaction
      .select({ disabledAt: users.disabledAt, passwordChangeRequiredAt: localCredentials.passwordChangeRequiredAt })
      .from(users)
      .leftJoin(localCredentials, eq(localCredentials.userId, users.id))
      .where(eq(users.id, userId)).limit(1);
    if (!user || user.disabledAt) {
      throw new AuthError("account_disabled", "This Orbit account is disabled", 403);
    }
    /* A refused sign-in marked this password (#1881, NIST SP 800-63B
       section 5.1.1 (memorized secret verifiers)): no session for this account, by any way in, until a new
       one is saved. Checked here, the one place every sign-in path mints a
       session, so a route that forgets the mark still cannot let anyone in;
       the routes turn this into the narrow change-password hold. */
    if (user.passwordChangeRequiredAt) {
      throw new PasswordChangeRequiredError(userId, user.passwordChangeRequiredAt);
    }
    let idTokenEnc: string | null = null;
    if (idToken) {
      const cipher = await requireInstanceMetadataWriter(transaction);
      idTokenEnc = cipher.encryptText("sessions.id_token", id, idToken);
    }
    await transaction.insert(sessions).values({
      id,
      userId,
      tokenHash: hashSessionToken(token),
      expiresAt,
      userAgent: userAgent ? userAgent.slice(0, USER_AGENT_MAX_LENGTH) : null,
      idTokenEnc,
    });
    await options.alsoInTransaction?.(transaction);
  });
  return { token, expiresAt };
}

/** The token to seal, or null for none or one over the bound; never logs the value. */
function keepableIdToken(idToken: string | null | undefined, sessionId: string): string | null {
  if (!idToken) return null;
  if (Buffer.byteLength(idToken, "utf8") <= ID_TOKEN_MAX_BYTES) return idToken;
  log.warn({
    event: "auth.provider",
    state: "degraded",
    reason: "oversized_response",
    action: "none",
    impact: "none",
    detail: operationalDetail`ID token over ${ID_TOKEN_MAX_BYTES} bytes not kept for session ${sessionId}; its sign-out ends the Orbit session only`,
  });
  return null;
}

export async function deleteSessionToken(token: string | undefined): Promise<void> {
  if (!token) return;
  await getDb().delete(sessions).where(eq(sessions.tokenHash, hashSessionToken(token)));
}

/**
 * Ends one session and hands back what sign-out needs to tell the provider
 * (#1316 decision 26a): delete-and-return, so the row and its sealed ID token
 * are gone in the same statement that yields the ciphertext, before anything
 * that could fail. No token, or no such row, answers nulls.
 */
export async function takeSessionIdToken(
  token: string | undefined,
): Promise<{ id: string | null; encrypted: string | null }> {
  if (!token) return { id: null, encrypted: null };
  const [removed] = await getDb().delete(sessions)
    .where(eq(sessions.tokenHash, hashSessionToken(token)))
    .returning({ id: sessions.id, encrypted: sessions.idTokenEnc });
  return removed ?? { id: null, encrypted: null };
}

/**
 * Opens the ID token `takeSessionIdToken` returned, or null. Never throws for
 * a bad value: a damaged or moved ciphertext reads as damaged (and records a
 * sighting), a locked instance as locked, and either way sign-out carries on
 * as Orbit-only.
 */
export async function openSessionIdToken(taken: { id: string | null; encrypted: string | null }): Promise<string | null> {
  if (!taken.id || !taken.encrypted) return null;
  const cipher = await openInstanceMetadataReader();
  return cipher.text("sessions.id_token", taken.id, { encrypted: taken.encrypted }).value;
}

/**
 * Signs one user out of every device (#468).
 *
 * The scope is the user, not the session: the caller's own cookie dies with
 * all the others, because the point of the action is that a device the reader
 * no longer trusts loses access. Nothing caches a session — `readSession`
 * reads the row on every request — so the next request from any of those
 * devices finds no row and is refused, with no revocation list, token version
 * or invalidated-before timestamp needed to make that true.
 *
 * The audit entry records only ids and a count: session tokens are hashed
 * secrets and never appear in it, or anywhere else.
 */
export async function revokeUserSessions(userId: string): Promise<number> {
  return (await revokeUserSessionsTakingOwn(userId, null)).revoked;
}

/**
 * `revokeUserSessions` for "sign out of every device" in settings (#1439):
 * the same purge and audit entry, and in the same delete statement it hands
 * back the caller's own row and its sealed ID token (decision 26a), so the
 * route can end this browser's provider session too. Every other row's token
 * is dropped here, never returned: another device's token is never this
 * browser's hint.
 */
export async function revokeUserSessionsTakingOwn(
  userId: string,
  ownSessionId: string | null,
): Promise<{ revoked: number; taken: { id: string | null; encrypted: string | null } }> {
  return getDb().transaction(async (transaction) => {
    const removed = await transaction.delete(sessions)
      .where(eq(sessions.userId, userId))
      .returning({ id: sessions.id, encrypted: sessions.idTokenEnc });
    await transaction.insert(auditLog).values({
      householdId: null,
      actorUserId: userId,
      entityType: "user",
      entityId: userId,
      action: "sessions_revoked",
      changes: { sessions: removed.length },
    });
    const own = ownSessionId === null ? undefined : removed.find((row) => row.id === ownSessionId);
    return { revoked: removed.length, taken: own ?? { id: null, encrypted: null } };
  });
}

/** How long a stale `last_seen_at` is left alone before a validating request
 *  refreshes it — see `touchLastSeen` below. */
const LAST_SEEN_THROTTLE_MS = 5 * 60 * 1000;

/**
 * Records that a session just proved itself, throttled so an ordinary
 * request does not write on every hit (#482).
 *
 * Every `readSession` call is a validation, and a busy reader validates many
 * times a minute; writing `last_seen_at` on each one would turn a read path
 * into a write storm for no benefit the "where you're signed in" list needs.
 * Skipping the write below the throttle window is the whole of that
 * trade-off — the list only needs to be accurate to within a few minutes.
 */
async function touchLastSeen(sessionId: string, lastSeenAt: Date | null): Promise<void> {
  if (lastSeenAt && Date.now() - lastSeenAt.getTime() < LAST_SEEN_THROTTLE_MS) return;
  await getDb().update(sessions).set({ lastSeenAt: new Date() }).where(eq(sessions.id, sessionId));
}

export interface SessionSummary {
  id: string;
  createdAt: Date;
  lastSeenAt: Date | null;
  userAgent: string | null;
  /**
   * Whether this session began at the sign-in provider and holds its ID token
   * (#1444): the only sessions a sign-out can hand on to the provider. A
   * password session, or one whose token was too large to keep, has none.
   * The token itself is never selected.
   */
  viaProvider: boolean;
}

/**
 * Every session the caller holds, for the "where you're signed in" list
 * (#482). Bounded facts only — never the token hash, and the raw
 * `userAgent` returned here is reduced to a coarse word pair by the route,
 * not by this function, so every other caller of `listSessions` (there are
 * none yet, but the boundary is deliberate) gets the same choice to make
 * rather than inheriting an already-lossy answer.
 */
export async function listSessions(userId: string): Promise<SessionSummary[]> {
  return getDb()
    .select({
      id: sessions.id,
      createdAt: sessions.createdAt,
      lastSeenAt: sessions.lastSeenAt,
      userAgent: sessions.userAgent,
      viaProvider: sql<boolean>`${sessions.idTokenEnc} is not null`,
    })
    .from(sessions)
    .where(eq(sessions.userId, userId));
}

/**
 * Ends exactly one of the caller's own sessions (#482) — the single-device
 * counterpart to `revokeUserSessions`'s sign-out-everywhere.
 *
 * Scoped by `userId` in the same query as `id`, so a session id that exists
 * but belongs to someone else fails exactly like one that does not exist at
 * all: `session_not_found`, never a distinguishable error. The audit entry
 * lives on the session as its own entity, unlike the user-scoped
 * `sessions_revoked` count `revokeUserSessions` writes, because this action
 * names one row rather than summarising a purge.
 *
 * Answers the ended row's id and sealed ID token from the same delete
 * (decision 26a). The route uses the token only when the row was the
 * caller's own session (#1439).
 */
export async function revokeSession(
  userId: string,
  sessionId: string,
): Promise<{ id: string; encrypted: string | null }> {
  return getDb().transaction(async (transaction) => {
    const [removed] = await transaction.delete(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)))
      .returning({ id: sessions.id, encrypted: sessions.idTokenEnc });
    if (!removed) throw new AuthError("session_not_found", "That session is not available", 404);
    await transaction.insert(auditLog).values({
      householdId: null,
      actorUserId: userId,
      entityType: "session",
      entityId: sessionId,
      action: "session_revoked",
      changes: {},
    });
    return removed;
  });
}

export async function readSession(cookies: CookieReader, config: AuthConfig): Promise<AuthenticatedSession | null> {
  const token = cookies.get(sessionCookieName(config));
  if (!token) return null;
  const tokenHash = hashSessionToken(token);
  const [record] = await getDb()
    .select({
      id: sessions.id,
      activeHouseholdId: sessions.activeHouseholdId,
      expiresAt: sessions.expiresAt,
      lastSeenAt: sessions.lastSeenAt,
      userId: users.id,
      emailEnc: users.emailEnc,
      emailVerified: users.emailVerified,
      displayName: users.displayName,
      avatarUrl: users.avatarUrl,
      isInstanceAdmin: users.isInstanceAdmin,
      disabledAt: users.disabledAt,
      themeId: userPreferences.themeId,
      textSize: userPreferences.textSize,
      emailNotifications: userPreferences.emailNotifications,
      pushNotifications: userPreferences.pushNotifications,
      labelDays: userPreferences.labelDays,
      skyDriver: userPreferences.skyDriver,
      planetSize: userPreferences.planetSize,
      importanceOfferDismissed: userPreferences.importanceOfferDismissed,
      recoveryBundleWarningDismissedAt: userPreferences.recoveryBundleWarningDismissedAt,
      firstWarningDays: userPreferences.firstWarningDays,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .leftJoin(userPreferences, eq(userPreferences.userId, users.id))
    .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, new Date())))
    .limit(1);

  if (!record || record.disabledAt) {
    await getDb().delete(sessions).where(eq(sessions.tokenHash, tokenHash));
    return null;
  }
  await touchLastSeen(record.id, record.lastSeenAt);
  /* The address is Tier 2 metadata now (#969). With no usable key, Orbit is in
     maintenance (#1405) and new sessions cannot be created. This reader is
     tolerant so existing sessions created before the key became unusable can
     still be read for sign-out and other operations. It reads null for the
     address rather than refusing, and surfaces that need an address say so. */
  const cipher = await openInstanceMetadataReader();
  return {
    id: record.id,
    token,
    activeHouseholdId: record.activeHouseholdId,
    expiresAt: record.expiresAt,
    user: {
      id: record.userId,
      email: cipher.text("users.email", record.userId, {
        encrypted: record.emailEnc,
      }).value,
      emailVerified: record.emailVerified,
      displayName: record.displayName,
      avatarUrl: record.avatarUrl,
      isInstanceAdmin: record.isInstanceAdmin,
      /* #865: a stale stored value — a removed pack (atlas), or the column's
         own pre-#325 legacy default ("after-dark", with the hyphen, which
         was never a v19 pack id either) — resolves to the current default
         rather than reaching the client unfiltered. */
      themeId: themePackOrDefault(record.themeId),
      textSize: record.textSize === "standard" || record.textSize === "large" || record.textSize === "extra-large"
        ? record.textSize
        : "comfortable",
      emailNotifications: record.emailNotifications ?? true,
      pushNotifications: record.pushNotifications ?? true,
      labelDays: record.labelDays ?? 30,
      skyDriver: record.skyDriver === "warning" ? "warning" : "due",
      planetSize: record.planetSize === "importance" ? "importance" : "cost",
      importanceOfferDismissed: record.importanceOfferDismissed === true,
      recoveryBundleWarningDismissedAt: record.recoveryBundleWarningDismissedAt
        ? new Date(record.recoveryBundleWarningDismissedAt).toISOString()
        : null,
      firstWarningDays: record.firstWarningDays ?? null,
    },
  };
}

export async function requireSession(cookies: CookieReader, config: AuthConfig): Promise<AuthenticatedSession> {
  const session = await readSession(cookies, config);
  if (!session) throw new AuthError("session_required", "A valid session is required", 401);
  return session;
}

export function assertSameOrigin(headers: Headers, config: AuthConfig): void {
  const origin = headers.get("origin");
  const fetchSite = headers.get("sec-fetch-site");
  let requestOrigin: string | undefined;
  try {
    requestOrigin = origin ? new URL(origin).origin : undefined;
  } catch {
    requestOrigin = undefined;
  }
  if (!requestOrigin || requestOrigin !== config.appUrl.origin || fetchSite === "cross-site") {
    throw new AuthError("csrf_failed", "The request origin could not be verified", 403);
  }
}

export function assertCsrf(headers: Headers, session: AuthenticatedSession, config: AuthConfig): void {
  assertSameOrigin(headers, config);
  const supplied = headers.get("x-csrf-token");
  const expected = createCsrfToken(session.token, config.sessionSecret);
  if (!supplied || !constantTimeEqual(supplied, expected)) {
    throw new AuthError("csrf_failed", "The CSRF token is missing or invalid", 403);
  }
}

export function csrfTokenForSession(session: AuthenticatedSession, config: AuthConfig): string {
  return createCsrfToken(session.token, config.sessionSecret);
}
