/*
 * Local credentials: the repository behind password sign-in (ADR-0023 §2, §4).
 *
 * A user has a credential, an identity, or both. This module owns the
 * credential half — creating the local half of an account, and verifying a
 * password against it under the persisted backoff that makes guessing
 * expensive.
 *
 * Two properties are load-bearing and easy to lose in a later edit:
 *
 *  - **Every failed sign-in looks the same.** Unknown address, wrong password,
 *    disabled or locked account and an account with no credential all return the
 *    same verdict, and all spend the same Argon2id derivation — the decoy hash of
 *    ADR-0021 §5 stands in where there is no stored hash. Nothing here returns
 *    a reason a caller could turn into "that address exists".
 *  - **The counter is a row, not a variable.** `local_credentials` carries
 *    `failed_attempt_count` and `locked_until`, so a restart does not hand an
 *    attacker five fresh attempts. (The claim's backoff is deliberately the
 *    other way round — see `src/lib/auth/bootstrap.ts`, which explains why.)
 *
 * Password plaintext is never logged, audited, returned or stored; only the
 * PHC string `src/lib/auth/password.ts` produces reaches the table.
 *
 * This slice (#911) adds `issueSetupToken`, `consumeSetupToken` and
 * `setPassword`. A later M7 slice (#913) adds `listMethods` and the unlink
 * pair here (the plan's module map). Keep the exported surface to what a
 * route actually calls.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { base64url } from "jose";
import { z } from "zod";
import { getDb } from "@/db";
import {
  auditLog,
  credentialSetupTokens,
  externalIdentities,
  instanceAuthority,
  localCredentials,
  sessions,
  signInApprovals,
  userPreferences,
  users,
} from "@/db/schema";
import {
  ACCOUNT_LIFECYCLE_LOCK_KEY,
  ADMINISTRATOR_LOCK_KEY,
  INSTANCE_BOOTSTRAP_LOCK_KEY,
  userAddressLockKey,
} from "@/lib/auth/authority-locks";
import { AuthError } from "@/lib/auth/errors";
import type { VerifiedIdentity } from "@/lib/auth/oidc";
import { hashPassword, verifyAgainstDecoy, verifyPassword } from "@/lib/auth/password";
import type { RecentAuthentication } from "@/lib/auth/recent-auth";
import { assertCredentialCurrent } from "@/lib/auth/session";
import { VerificationGateRefusedError, type VerificationLane } from "@/lib/auth/verification-gate";
import { getAuthConfig } from "@/lib/env";
import { AppError } from "@/lib/errors";
import { log } from "@/lib/logger";
import { validUuid } from "@/lib/uuid";
import { requireActiveAdministrator } from "@/server/authorization";
import { outgoingMailReady } from "@/server/invitations/send";
import { retireLiveLinks } from "@/server/local-credentials/retire-mailed";
import type { SetupMailer } from "@/server/local-credentials/setup-mail";
import { recordNewAccountSeenVersion } from "@/server/whats-new";
import { openInstanceMetadataReader, requireInstanceMetadataWriter } from "@/server/metadata/fields";

/** The executor a caller already holds a transaction on, or `getDb()` itself. */
type Executor = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

/** Failures allowed before a credential starts locking (ADR-0023 §4). */
export const LOCAL_SIGN_IN_FREE_ATTEMPTS = 5;

/** The sixth failure's penalty; each further failure doubles it. */
export const LOCAL_LOCKOUT_FLOOR_MS = 1_000;

/** The doubling stops here: 15 minutes, never permanent (ADR-0023 §4). */
export const LOCAL_LOCKOUT_CEILING_MS = 900_000;

/** Longer than any real address; bounds what a hostile body can ask us to parse. */
const MAX_EMAIL_LENGTH = 320;

/** Bounds the one free-text field a local account carries. */
const MAX_DISPLAY_NAME_LENGTH = 128;

/**
 * How long a credential is locked after `failures` consecutive failures.
 * Zero while the free attempts last, then 1 s doubling to the 15 minute
 * ceiling — so the sixth failure costs a second and the tenth costs sixteen.
 *
 * Exported for `bootstrap.ts`'s claim backoff (#1151 A1-Q3), which is the
 * same shape for the same reason and used to carry its own copy of this
 * formula and these three constants under different names.
 */
export function lockoutMs(failures: number): number {
  const overrun = failures - LOCAL_SIGN_IN_FREE_ATTEMPTS;
  if (overrun <= 0) return 0;
  return Math.min(LOCAL_LOCKOUT_FLOOR_MS * 2 ** (overrun - 1), LOCAL_LOCKOUT_CEILING_MS);
}

export interface LocalUserDraft {
  email: string;
  displayName: string;
  /**
   * The PHC string to store (ADR-0021 §2). Omitted for an administrator-created
   * user who has not chosen a password yet: that account exists with no
   * credential row until it consumes a setup token, and cannot sign in
   * meanwhile.
   */
  passwordHash?: string;
}

export interface LocalUser {
  id: string;
  email: string;
  displayName: string;
}

export interface CreateLocalUserOptions {
  /**
   * True only for the claim (ADR-0022 §2): the caller presented the claim
   * cookie, so this user is seated as the instance's first administrator and
   * its primary administrator, atomically, under the bootstrap lock.
   */
  bootstrap?: boolean;
  /**
   * The administrator who created this user from the administration screen
   * (ADR-0023 §3). Ignored when `bootstrap` is true — the claim has no actor
   * but itself. Present, this writes the `local_user_created` audit record
   * in the same transaction as the insert.
   */
  createdByUserId?: string;
}

/** The refusal for an address another account already holds (ADR-0023 §3). */
function linkRequiredRefusal(): AuthError {
  return new AuthError(
    "link_required",
    "An Orbit account already uses this email address. Sign in to it and link this provider from settings.",
    403,
  );
}

/** True for a Postgres unique-constraint violation (SQLSTATE 23505), bare or wrapped by the driver layer. */
function isUniqueViolation(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 3; depth += 1) {
    if ((current as { code?: unknown }).code === "23505") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** The one check an address passes, for creation and for an administrator setting it (#1869). */
export const emailSchema = z.email().max(MAX_EMAIL_LENGTH);

/**
 * Creates a local user, and — when this is the claim — the whole first-run
 * state with it, in one transaction (ADR-0022 §2): the user as instance
 * administrator, their credential, their preferences, the `instance_authority`
 * row and the `instance_claimed` audit record.
 *
 * The claim path reads the authority table under `INSTANCE_BOOTSTRAP_LOCK_KEY`,
 * so two claimants racing with valid cookies leave exactly one authority row
 * and the loser is told the instance is claimed. That is the same lock, and
 * the same outcome, as the OIDC claim in `provisionIdentity`.
 */
export async function createLocalUser(
  draft: LocalUserDraft,
  options: CreateLocalUserOptions = {},
): Promise<LocalUser> {
  const email = draft.email.trim();
  const displayName = draft.displayName.trim();
  if (!emailSchema.safeParse(email).success) {
    throw new AuthError("invalid_request", "Enter a valid email address", 400);
  }
  if (displayName.length < 1 || displayName.length > MAX_DISPLAY_NAME_LENGTH) {
    throw new AuthError("invalid_request", "Enter a name of up to 128 characters", 400);
  }

  return getDb().transaction(async (transaction) => {
    if (options.bootstrap === true) {
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${INSTANCE_BOOTSTRAP_LOCK_KEY}, 0))`);
      const [authority] = await transaction
        .select({ seats: sql<number>`count(*)::int` })
        .from(instanceAuthority);
      if ((authority?.seats ?? 0) > 0) {
        throw new AuthError("bootstrap_claimed", "This Orbit instance has already been claimed", 409);
      }
    }

    /* Creating an account writes an address, so it needs the key (#969); an
       instance without one is in maintenance and never gets here (#1405). */
    const cipher = await requireInstanceMetadataWriter(transaction);

    /* Checked rather than left to the unique blind index, so the answer is
       Orbit's own bounded refusal instead of a driver error. The wording is
       ADR-0023 §3's collision refusal: an address belongs to one account, and
       the way to add a second sign-in method is to link it. The blind index
       folds case, so this is case-insensitive (#969, #1403 Q3). */
    const emailIndex = cipher.emailIndex(email);
    const [taken] = emailIndex === null
      ? []
      : await transaction
        .select({ id: users.id })
        .from(users)
        .where(eq(users.emailIndex, emailIndex))
        .limit(1);
    if (taken) throw linkRequiredRefusal();

    /* Minted here rather than by the database, because the envelope binds the
       address to its own row id: the ciphertext cannot be written before the
       id it belongs to is known. */
    const userId = randomUUID();
    let created: { id: string; displayName: string };
    try {
      [created] = await transaction
        .insert(users)
        .values({
          id: userId,
          emailEnc: cipher.encryptText("users.email", userId, email),
          emailIndex,
          /* Nothing has verified this address: no provider asserted it and Orbit
             sends no confirmation mail (ADR-0023 rejects email-based flows). */
          emailVerified: false,
          displayName,
          isInstanceAdmin: options.bootstrap === true,
        })
        .returning({ id: users.id, displayName: users.displayName });
    } catch (error) {
      /* Two creations racing for one address both pass the check above; the
         unique blind index lets one through and refuses the other, which gets
         the same answer as the check (#1604 ST-16). */
      if (isUniqueViolation(error)) throw linkRequiredRefusal();
      throw error;
    }

    await transaction.insert(userPreferences).values({ userId: created.id }).onConflictDoNothing();
    await recordNewAccountSeenVersion(created.id, process.env.ORBIT_VERSION, transaction);
    if (draft.passwordHash) {
      await transaction.insert(localCredentials).values({
        userId: created.id,
        passwordHash: draft.passwordHash,
      });
    }

    if (options.bootstrap === true) {
      await transaction.insert(instanceAuthority).values({ primaryUserId: created.id });
      await transaction.insert(auditLog).values({
        householdId: null,
        actorUserId: created.id,
        entityType: "user",
        entityId: created.id,
        action: "instance_claimed",
        changes: { method: "local" },
      });
    } else if (options.createdByUserId) {
      await transaction.insert(auditLog).values({
        householdId: null,
        actorUserId: options.createdByUserId,
        entityType: "user",
        entityId: created.id,
        action: "local_user_created",
        changes: { userId: created.id },
      });
    }

    /* The caller is handed the address it just supplied, not a re-read of the
       column: the row now holds ciphertext, and decrypting it again to answer
       with the same string would be work for nothing. */
    return { ...created, email };
  });
}

/**
 * What an attempt was worth. `rejected` is deliberately one word for every way
 * a sign-in fails, a locked account included. `throttled` is a verification
 * gate that is already saturated (ADR-0021 §4) or, for a signed-in user's
 * confirmation only, the persisted lock.
 *
 * `credentialVersion` is `password_changed_at`, read with the hash that was
 * checked. Whoever acts on the proof passes it on and is refused if another
 * password has been saved since; the verdict itself does not say so.
 */
export type CredentialVerdict =
  | { outcome: "verified"; userId: string; credentialVersion: Date }
  | { outcome: "rejected" }
  | { outcome: "throttled" };

/**
 * Verifies an email and password against `local_credentials` (ADR-0023 §4).
 *
 * On success the failure counter is cleared in the same statement that records
 * the verification, and a hash made below the current policy is replaced with
 * one made at it (ADR-0021 §3) — so raising the policy upgrades people as they
 * sign in, with no migration.
 */
export async function verifyCredential(email: string, password: string): Promise<CredentialVerdict> {
  /* No stored address is this long (emailSchema), so there is nothing to look
     up: skip the blind-index hash and the query, and take the same no-account
     path as an unknown address (#1604 PR-6/P-26). */
  if (email.trim().length > MAX_EMAIL_LENGTH) return verifyWithLookup(async () => undefined, password, "sign_in");
  return verifyWithLookup(() => findAccountByEmail(email), password, "sign_in");
}

/**
 * The same check for an account already identified by id — a recent-
 * authentication challenge, where the session names the principal. Looking the
 * account up by id rather than by its stored address means a member whose
 * address no longer decrypts can still prove they hold the password.
 */
export async function verifyCredentialForUser(userId: string, password: string): Promise<CredentialVerdict> {
  return verifyWithLookup(() => findAccountById(userId), password, "confirmation");
}

/** Who is asking: anybody at the sign-in form, or a signed-in user confirming an action. */
type VerificationPurpose = "sign_in" | "confirmation";

/**
 * A signed-in user has shown proof and goes ahead at the verification gate. A
 * sign-in never does, whatever the address: the lane must not depend on the
 * account, or a busy gate would answer known and unknown ones differently.
 */
const VERIFICATION_LANES = { sign_in: "open", confirmation: "proven" } as const satisfies Record<VerificationPurpose, VerificationLane>;

async function verifyWithLookup(
  lookup: () => Promise<CredentialAccount | undefined>,
  password: string,
  purpose: VerificationPurpose,
): Promise<CredentialVerdict> {
  try {
    return await attemptVerification(await lookup(), password, purpose);
  } catch (error) {
    if (error instanceof VerificationGateRefusedError) {
      /* The gate refused before any derivation ran, so this costs an attacker
         a request and tells them nothing about the address they named. */
      log.warn({
        event: "auth.local",
        state: "degraded",
        reason: "attempts_exhausted",
        action: "retry",
        impact: "sign_in_blocked",
      });
      return { outcome: "throttled" };
    }
    throw error;
  }
}

export interface CredentialAccount {
  userId: string;
  disabledAt: Date | null;
  passwordHash: string | null;
  lockedUntil: Date | null;
  passwordChangedAt: Date | null;
}

const credentialAccountColumns = {
  userId: users.id,
  disabledAt: users.disabledAt,
  passwordHash: localCredentials.passwordHash,
  lockedUntil: localCredentials.lockedUntil,
  passwordChangedAt: localCredentials.passwordChangedAt,
};

async function findAccountById(userId: string): Promise<CredentialAccount | undefined> {
  const [account] = await getDb()
    .select(credentialAccountColumns)
    .from(users)
    .leftJoin(localCredentials, eq(localCredentials.userId, users.id))
    .where(eq(users.id, userId))
    .limit(1);
  return account;
}

/** The account an address typed by somebody signed out belongs to, if any. */
export async function findAccountByEmail(email: string): Promise<CredentialAccount | undefined> {
  /* The address is behind the key now (#969), so the lookup is the blind
     index. An instance with no usable key is in maintenance and nobody signs
     in (#1405), so the only locked cipher here is a fresh, unclaimed
     instance's whose key row does not exist yet: it has never written an
     address, so no account can match. */
  const cipher = await openInstanceMetadataReader();

  const trimmed = email.trim();
  /* Null on an instance whose key row does not exist yet, where asking the
     cipher for one would throw; nothing can match then. */
  const emailIndex = cipher.locked ? null : cipher.emailIndex(trimmed);
  if (emailIndex === null) return undefined;
  const [account] = await getDb()
    .select(credentialAccountColumns)
    .from(users)
    .leftJoin(localCredentials, eq(localCredentials.userId, users.id))
    .where(eq(users.emailIndex, emailIndex))
    .limit(1);
  return account;
}

async function attemptVerification(
  account: CredentialAccount | undefined,
  password: string,
  purpose: VerificationPurpose,
): Promise<CredentialVerdict> {
  const db = getDb();
  const lane = VERIFICATION_LANES[purpose];

  /* No such address, a disabled account, or an account that has no password
     yet: all three spend the decoy derivation and answer identically, so the
     three are indistinguishable from a wrong password by body, status or
     clock (ADR-0021 §5). */
  if (!account || account.disabledAt || !account.passwordHash || !account.passwordChangedAt) {
    await verifyAgainstDecoy(password, lane);
    rejected();
    return { outcome: "rejected" };
  }

  const now = new Date();
  if (account.lockedUntil && account.lockedUntil > now) {
    /* A signed-in user is asking about their own account, so they are told to
       wait. At sign-in only an account that exists can be locked, so saying so
       would give it away: it gets the answer and the cost of any other failure,
       with the decoy, so that the right password cannot pass either. */
    if (purpose === "confirmation") return { outcome: "throttled" };
    await verifyAgainstDecoy(password, lane);
    rejected();
    return { outcome: "rejected" };
  }

  const { verified, needsRehash } = await verifyPassword(account.passwordHash, password, lane);
  if (!verified) {
    await recordFailure(account.userId);
    rejected();
    return { outcome: "rejected" };
  }

  /* Re-hashed before the write so the upgraded string lands in the same
     statement that clears the counter, and outside the transaction so a 64 MiB
     derivation never holds a row lock. A gate refusal here is not the user's
     problem: the password was right, so the sign-in proceeds on the old hash
     and the next one tries again. */
  let upgradedHash: string | undefined;
  if (needsRehash) {
    try {
      upgradedHash = await hashPassword(password);
    } catch {
      upgradedHash = undefined;
    }
  }

  await db
    .update(localCredentials)
    .set({
      failedAttemptCount: 0,
      lockedUntil: null,
      lastVerifiedAt: new Date(),
      updatedAt: new Date(),
      ...(upgradedHash ? { passwordHash: upgradedHash } : {}),
    })
    .where(and(
      eq(localCredentials.userId, account.userId),
      /* Only over the hash that was checked: a password set meanwhile stays,
         and so does its failure count. No row matching is not a refusal: a
         second sign-in that lost the race to upgrade the hash matches none. */
      eq(localCredentials.passwordHash, account.passwordHash),
    ));

  return { outcome: "verified", userId: account.userId, credentialVersion: account.passwordChangedAt };
}

/**
 * Counts one failure and applies the schedule, under an executor the caller
 * already holds a transaction on (a refused sign-in approval, ADR-0027 §8) or
 * `getDb()` on its own (an ordinary wrong password). Read and write happen
 * under the same row lock either way, so two simultaneous failures -- a wrong
 * password and a refused approval landing together -- count as two rather
 * than racing to write the same number twice.
 *
 * This is the one place the lockout schedule is applied: a wrong password and
 * a refused approval both reach it, so the two cannot drift into two
 * backoffs the way a second, hand-rolled increment once did (#1151 A1-F1).
 */
export async function recordLocalCredentialFailure(
  executor: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0],
  userId: string,
): Promise<void> {
  const [current] = await executor
    .select({ failedAttemptCount: localCredentials.failedAttemptCount })
    .from(localCredentials)
    .where(eq(localCredentials.userId, userId))
    .for("update")
    .limit(1);
  if (!current) return;

  const failures = current.failedAttemptCount + 1;
  const penaltyMs = lockoutMs(failures);
  await executor
    .update(localCredentials)
    .set({
      failedAttemptCount: failures,
      lockedUntil: penaltyMs > 0 ? new Date(Date.now() + penaltyMs) : null,
      updatedAt: new Date(),
    })
    .where(eq(localCredentials.userId, userId));
}

async function recordFailure(userId: string): Promise<void> {
  await getDb().transaction((transaction) => recordLocalCredentialFailure(transaction, userId));
}

/**
 * One bounded record per rejection. It names no address and no count: the
 * operator needs to know that sign-ins are being refused, and the logger's own
 * deduplication keeps a guessing run from filling the log.
 */
function rejected(): void {
  log.warn({
    event: "auth.local",
    state: "invalid",
    reason: "credentials_rejected",
    action: "none",
    impact: "sign_in_blocked",
  });
}

/**
 * Counts and logs a proof whose password was replaced before it was used as
 * the wrong password it is by now, or whoever holds the old one could try it
 * for free.
 */
export async function recordSupersededSignIn(userId: string): Promise<void> {
  await recordFailure(userId);
  rejected();
}

/*
 * Setup and recovery tokens (ADR-0022 §5, ADR-0023 §2–§3): a one-use link
 * that lets someone who cannot yet sign in choose a password. `purpose`
 * `setup` is an administrator-created user's first password; `recovery` is a
 * forgotten one, re-issued by an administrator or minted by the CLI for the
 * primary administrator (#912). The token itself exists in exactly two
 * places — the URL handed to whoever is meant to open it, and never Orbit's
 * own storage — copying the shape of `src/server/invitations/token.ts`: 32
 * random bytes, base64url so it survives a URL and a copy-paste, sha256 at
 * rest.
 */

/** Same strength as an invitation token, and for the same reason. */
const SETUP_TOKEN_BYTES = 32;

function createSetupToken(): string {
  return base64url.encode(randomBytes(SETUP_TOKEN_BYTES));
}

function setupTokenDigest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * What a one-use link is for: a first password (`setup`), a forgotten one an
 * administrator or the CLI answers (`recovery`), or a forgotten one its owner
 * asked for (`reset`, ADR-0055).
 */
export type CredentialSetupTokenPurpose = "setup" | "recovery" | "reset";

/**
 * The purposes somebody else issues. The mail and the issuing path that speak
 * for an administrator take only these, so a `reset` cannot be sent in an
 * administrator's words or replace a live link.
 */
export type IssuedSetupTokenPurpose = Exclude<CredentialSetupTokenPurpose, "reset">;

/**
 * ADR-0022 §5: the owner's ruling — "an administrator doing this should be
 * doing it instantly" — five minutes, for a `recovery` token however it is
 * issued (the CLI, or an administrator re-issuing one for someone else).
 */
export const RECOVERY_TOKEN_TTL_MS = 5 * 60 * 1000;

/** ADR-0055 §4: how long a link its owner asked for lasts, before any lengthening for repeated requests. */
export const RESET_TOKEN_TTL_MS = 20 * 60 * 1000;

/** ADR-0055 §4: how long one lasts after repeated requests in a day. */
export const RESET_TOKEN_REPEATED_TTL_MS = 4 * 60 * 60 * 1000;

/**
 * A `setup` link's lifetime is the administrator's to choose: whole days, 1
 * to 14, defaulting to 7 (owner ruling 2026-09-09, ADR-0023 §3). It is a
 * different question from `recovery`'s five minutes because it is a
 * different journey — the administrator opens a recovery link's story
 * instantly with the person in front of them, while a setup link is emailed
 * to somebody who may not read their mail today.
 */
export const SETUP_TOKEN_MIN_DAYS = 1;
export const SETUP_TOKEN_MAX_DAYS = 14;
export const SETUP_TOKEN_DEFAULT_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface IssueSetupTokenOptions {
  /** The administrator who issued it; omitted (null) when the CLI did (#912). */
  createdByUserId?: string | null;
  /**
   * Whole days a `setup` link lives for, 1 to 14 (default 7). Ignored for
   * `recovery` and `reset`, whose lifetimes are ratified and not an
   * administrator's to lengthen.
   */
  expiresInDays?: number;
}

/**
 * Refuses a lifetime outside 1 to 14 whole days.
 *
 * Exported because a caller that creates an account before issuing its link
 * must be able to refuse the request BEFORE the account exists: an
 * administrator who mistypes the number gets a refusal, not a spare user.
 */
export function assertSetupTokenLifetime(expiresInDays?: number): void {
  const days = expiresInDays ?? SETUP_TOKEN_DEFAULT_DAYS;
  if (!Number.isInteger(days) || days < SETUP_TOKEN_MIN_DAYS || days > SETUP_TOKEN_MAX_DAYS) {
    throw new AuthError(
      "invalid_request",
      `Choose how long the setup link lasts: ${SETUP_TOKEN_MIN_DAYS} to ${SETUP_TOKEN_MAX_DAYS} whole days`,
      400,
    );
  }
}

/** How long a link of this purpose lasts, with the choice validated here. */
function setupTokenTtlMs(
  purpose: CredentialSetupTokenPurpose,
  expiresInDays?: number,
  resetLifetimeMs: number = RESET_TOKEN_TTL_MS,
): number {
  switch (purpose) {
    case "recovery":
      return RECOVERY_TOKEN_TTL_MS;
    case "reset":
      return resetLifetimeMs;
    case "setup":
      assertSetupTokenLifetime(expiresInDays);
      return (expiresInDays ?? SETUP_TOKEN_DEFAULT_DAYS) * DAY_MS;
    default:
      throw new Error(`No lifetime for a link of purpose ${String(purpose satisfies never)}`);
  }
}

/** A freshly minted setup, recovery or reset token, not yet written anywhere (#1151 A1-S1). */
export interface MintedSetupToken {
  token: string;
  tokenHash: string;
  purpose: CredentialSetupTokenPurpose;
  expiresAt: Date;
}

/**
 * Builds a one-use setup, recovery or reset token and its expiry. Pure:
 * touches no storage, so a caller can hold the result, try to send it, and only ask for
 * it to be written once the send is known to have gone out — the way
 * `resendSignInApproval` already treats a sign-in approval's own token
 * (#1151 A1-S1). `resetLifetimeMs` is for a `reset` alone: which of its two
 * lifetimes this one has.
 */
export function mintSetupToken(
  purpose: CredentialSetupTokenPurpose,
  expiresInDays?: number,
  resetLifetimeMs?: number,
): MintedSetupToken {
  const token = createSetupToken();
  return {
    token,
    tokenHash: setupTokenDigest(token),
    purpose,
    expiresAt: new Date(Date.now() + setupTokenTtlMs(purpose, expiresInDays, resetLifetimeMs)),
  };
}

/**
 * Writes a token `mintSetupToken` built, and records `setup_link_issued` in
 * the same transaction (ADR-0023 §8). The token itself is not retrievable
 * afterwards — only its digest is stored, so a caller that fails to hand it
 * to its recipient has lost it for good, exactly like an invitation.
 *
 * Writing it invalidates every earlier unspent link this user holds, whatever
 * its purpose (ADR-0023 §3: "sends a new one ... which invalidates any
 * earlier link"). They are invalidated by expiring them — `expires_at` moved
 * to now — rather than by marking them consumed, because `consumed_at` means
 * somebody redeemed the link, and a table that cannot tell a spent link from
 * a superseded one is a table that cannot answer whether a link was used.
 *
 * Call this only once the mail (or whatever else carries the token) is
 * confirmed sent, or with `onlyIfNoLiveLink` so that nothing live is ever
 * retired by it: a link that replaces another must be known to have gone out.
 * With that option it answers whether it wrote.
 *
 * `sendConfirmed: false` is for a `reset`, whose row is written before its
 * mail is sent (ADR-0055 §2). It records no `setup_link_issued`:
 * `settleResetToken` does, once the send has ended.
 *
 * Locked per user (#1151 A1-R4): the "supersede, then insert" pair below
 * reads the table before it writes it, so two calls for the same user with
 * no lock between them both see "nothing to supersede" and both insert,
 * leaving two live links to the same mailbox instead of one — a double
 * click on "resend", or two administrators issuing at once. The advisory
 * lock serializes them, same as `acquireActiveHouseholdLock` does for a
 * household.
 *
 * `sentToAddressIndex`, when given, is the blind index of the address the
 * link was mailed to, read before the send. The link is written only if the
 * account still holds that index under the lock (optimistic concurrency,
 * #1869): whoever set a new address meanwhile, an administrator or a
 * provider sign-in, has already retired the account's links under this same
 * lock, and a link written now would be live in the OLD mailbox. The index, not the ciphertext: a
 * provider sign-in re-encrypts an unchanged address, which is no change. That refuses 409
 * `address_changed` and writes nothing; the mail that went carries a link
 * that never works.
 *
 * `passwordChangedAt`, when given, is when the account's password was last set,
 * null for none, read before the send. A password set since then ended the
 * account's links under this same lock (ADR-0055 section 5), so this one is
 * refused the same way: 409 `password_changed`, nothing written.
 */
export async function persistSetupToken(
  userId: string,
  minted: MintedSetupToken,
  createdByUserId: string | null,
  options: {
    onlyIfNoLiveLink?: boolean;
    sentToAddressIndex?: string | null;
    passwordChangedAt?: Date | null;
    sendConfirmed?: boolean;
  } = {},
): Promise<boolean> {
  const { sendConfirmed = true } = options;
  return await getDb().transaction(async (transaction) => {
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userAddressLockKey(userId)}, 0))`);
    const [target] = await transaction.select({ id: users.id, emailIndex: users.emailIndex })
      .from(users).where(eq(users.id, userId)).limit(1);
    if (!target) throw new AppError("user_not_found", "That registered Orbit user is no longer available", 404);
    if (options.sentToAddressIndex !== undefined && target.emailIndex !== options.sentToAddressIndex) {
      throw new AppError(
        "address_changed",
        "This account's address changed while the link was being sent, so that link will not work; send a new one",
        409,
      );
    }

    if (options.passwordChangedAt !== undefined) {
      const [credential] = await transaction.select({ changedAt: localCredentials.passwordChangedAt })
        .from(localCredentials).where(eq(localCredentials.userId, userId)).limit(1);
      if (credential && credential.changedAt.getTime() !== options.passwordChangedAt?.getTime()) {
        throw new AppError(
          "password_changed",
          "This account's password changed while the link was being sent, so that link will not work; send a new one if it is still needed",
          409,
        );
      }
    }

    const supersededAt = new Date();
    // Decided under the same lock as the supersede below, not read first
    // and acted on after (#1151 A1-S1): a plain read racing a concurrent
    // send's own persist saw "no link" a moment before that send wrote the
    // one it had actually delivered, then superseded it with one nobody
    // received -- a lockout the audit log could not explain.
    if (options.onlyIfNoLiveLink) {
      const [live] = await transaction
        .select({ id: credentialSetupTokens.id })
        .from(credentialSetupTokens)
        .where(and(
          eq(credentialSetupTokens.userId, userId),
          isNull(credentialSetupTokens.consumedAt),
          gt(credentialSetupTokens.expiresAt, supersededAt),
        ))
        .limit(1);
      if (live) return false;
    }
    await retireLiveLinks(transaction, userId, supersededAt);

    await transaction.insert(credentialSetupTokens).values({
      userId,
      tokenHash: minted.tokenHash,
      purpose: minted.purpose,
      expiresAt: minted.expiresAt,
      createdByUserId,
      ...(sendConfirmed ? {} : { sendConfirmed }),
    });
    if (sendConfirmed) await recordSetupLinkIssued(transaction, userId, minted.purpose, createdByUserId);
    return true;
  });
}

async function recordSetupLinkIssued(
  executor: Executor,
  userId: string,
  purpose: CredentialSetupTokenPurpose,
  actorUserId: string | null,
): Promise<void> {
  await executor.insert(auditLog).values({
    householdId: null,
    actorUserId,
    entityType: "user",
    entityId: userId,
    action: "setup_link_issued",
    changes: { userId, purpose },
  });
}

/**
 * Settles a `reset` link once its mail went, or may have (ADR-0055 §2). With
 * `acceptedUntil` the mail server took the mail: the link is confirmed and
 * lasts until then. With null nobody knows: it stays as it was written. Either
 * way `setup_link_issued` is recorded in the same transaction.
 *
 * Only a link that is still live is settled, and only while the account holds
 * the address the mail went to: a send that ends late must never bring a
 * retired or spent link back. Both are decided by the one statement that
 * writes, under the per-user lock. A new address, an administrator's link and
 * using a link all take that same lock, so whichever of them came first is
 * seen here. When the link is no longer live nothing at all is written.
 */
export async function settleResetToken(
  userId: string,
  tokenHash: string,
  { acceptedUntil, sentToAddressIndex }: { acceptedUntil: Date | null; sentToAddressIndex: string | null },
): Promise<"settled" | "address_changed" | "not_live"> {
  return await getDb().transaction(async (transaction) => {
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userAddressLockKey(userId)}, 0))`);
    const settled = await transaction
      .update(credentialSetupTokens)
      .set(acceptedUntil ? { sendConfirmed: true, expiresAt: acceptedUntil } : { sendConfirmed: false })
      .where(and(
        eq(credentialSetupTokens.tokenHash, tokenHash),
        eq(credentialSetupTokens.userId, userId),
        eq(credentialSetupTokens.purpose, "reset"),
        isNull(credentialSetupTokens.consumedAt),
        gt(credentialSetupTokens.expiresAt, new Date()),
        sql`exists (
          select 1 from users owner
          where owner.id = ${userId} and owner.email_index is not distinct from ${sentToAddressIndex}
        )`,
      ))
      .returning({ id: credentialSetupTokens.id });
    if (settled.length > 0) {
      await recordSetupLinkIssued(transaction, userId, "reset", null);
      return "settled";
    }
    const [owner] = await transaction.select({ emailIndex: users.emailIndex })
      .from(users).where(eq(users.id, userId)).limit(1);
    return owner?.emailIndex === sentToAddressIndex ? "not_live" : "address_changed";
  });
}

/**
 * Deletes a `reset` link whose mail provably did not go (ADR-0055 §2), so that
 * it holds nobody up. A confirmed link is never deleted.
 */
export async function discardUnsentResetToken(tokenHash: string): Promise<void> {
  await getDb().delete(credentialSetupTokens).where(and(
    eq(credentialSetupTokens.tokenHash, tokenHash),
    eq(credentialSetupTokens.purpose, "reset"),
    eq(credentialSetupTokens.sendConfirmed, false),
  ));
}

/**
 * How an account whose password is lost gets in again: the reset form on the
 * sign-in page, a link from another administrator, or, for the primary
 * administrator, to whom no other can send one, a link made on the server.
 */
export type WayBack = "sign_in_page" | "another_administrator" | "server";

/**
 * Which way back works for this account (ADR-0055 §7, §8), null when there is
 * no such account. Both places that say who administers the instance are read
 * directly, disabled or not. Owning a household is not administering it.
 */
export async function wayBackFor(
  userId: string,
  executor: ReturnType<typeof getDb> | Executor = getDb(),
): Promise<WayBack | null> {
  const [user] = await executor
    .select({ isInstanceAdmin: users.isInstanceAdmin, primaryUserId: instanceAuthority.primaryUserId })
    .from(users)
    .leftJoin(instanceAuthority, eq(instanceAuthority.primaryUserId, users.id))
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) return null;
  if (user.primaryUserId !== null) return "server";
  return user.isInstanceAdmin ? "another_administrator" : "sign_in_page";
}

/**
 * Whether this account may set a new password through a mailed reset link
 * (ADR-0055 §7). An administrator may not: a mailbox alone must not be enough
 * to take over the instance.
 */
export async function mayResetByMail(
  userId: string,
  executor: ReturnType<typeof getDb> | Executor = getDb(),
): Promise<boolean> {
  return await wayBackFor(userId, executor) === "sign_in_page";
}

/**
 * Mints a one-use setup or recovery link for `userId` and writes it
 * immediately (ADR-0023 §8). For a caller that does not itself send the
 * link -- the CLI and the administration screen's direct callers -- there is
 * no send to wait on, so minting and writing stay one step; `setup-mail.ts`
 * uses `mintSetupToken`/`persistSetupToken` directly instead, because it does
 * have a send to wait on.
 */
export async function issueSetupToken(
  userId: string,
  purpose: IssuedSetupTokenPurpose,
  options: IssueSetupTokenOptions = {},
): Promise<{ token: string; expiresAt: Date }> {
  const minted = mintSetupToken(purpose, options.expiresInDays);
  await persistSetupToken(userId, minted, options.createdByUserId ?? null);
  return { token: minted.token, expiresAt: minted.expiresAt };
}

/**
 * Sets `userId`'s password hash inside whatever transaction the caller holds,
 * under the per-user lock, and hands back the version it stamped.
 *
 * Each version of a row is at least a millisecond later than the one before,
 * even in the same millisecond or after the clock stepped back. A `Date` drops
 * the column's microseconds, so two closer ones could read as the same.
 */
async function writePasswordHash(
  executor: Executor,
  userId: string,
  passwordHash: string,
): Promise<{ replaced: boolean; credentialVersion: Date }> {
  const [existing] = await executor
    .select({ passwordChangedAt: localCredentials.passwordChangedAt })
    .from(localCredentials)
    .where(eq(localCredentials.userId, userId))
    .limit(1);

  const credentialVersion = new Date(existing ? Math.max(Date.now(), existing.passwordChangedAt.getTime() + 1) : Date.now());
  if (existing) {
    await executor
      .update(localCredentials)
      .set({
        passwordHash,
        failedAttemptCount: 0,
        lockedUntil: null,
        passwordChangedAt: credentialVersion,
        /* A saved password is the only thing that clears the mark a refused
           sign-in left (#1881), and it does so in this same statement: setup
           and recovery links, a signed-in change and the forced step alike. */
        passwordChangeRequiredAt: null,
        updatedAt: new Date(),
      })
      .where(eq(localCredentials.userId, userId));
  } else {
    await executor.insert(localCredentials).values({ userId, passwordHash, passwordChangedAt: credentialVersion });
  }

  return { replaced: Boolean(existing), credentialVersion };
}

export interface PasswordChangeOutcome {
  /** False for a first password (ADR-0023 §6); true for a replacement. */
  replaced: boolean;
  /** Only non-zero when `replaced` is true (ADR-0023 §7). */
  sessionsRevoked: number;
  /** The version this save stored, for the session minted after it. */
  credentialVersion: Date;
}

/**
 * Ends every sign-in approval of an account that has not lapsed (#1898): each
 * was asked for a password that is being replaced or removed. They are expired
 * the way an approval lapses by time, so a late Approve is the existing
 * "expired" answer and the waiting tab polls "unknown". Rows are kept, as
 * expired ones already are, until the retention sweep.
 *
 * Spent ones too: a session that then fails to be made undoes the spend, and
 * must find the approval ended. The caller holds `userAddressLockKey(userId)`.
 */
async function endSignInApprovals(executor: Executor, userId: string, now: Date): Promise<void> {
  await executor
    .update(signInApprovals)
    .set({ expiresAt: now })
    .where(and(eq(signInApprovals.userId, userId), gt(signInApprovals.expiresAt, now)));
}

/**
 * The one place ADR-0023 §7's rule lives: setting a first password revokes
 * nothing, but replacing one revokes every session that account held —
 * including, when this runs for a signed-in caller, the one making the
 * request — and records `password_set` or `password_changed` with it, all
 * inside `executor`'s transaction. A caller that needs the browser signed
 * back in (a password change) or in for the first time (a setup token) mints
 * a fresh session afterwards; nothing here does that, because only the route
 * knows whether there is a browser to hand a cookie to.
 */
async function applyPasswordChange(
  executor: Executor,
  userId: string,
  passwordHash: string,
  actorUserId: string,
): Promise<PasswordChangeOutcome> {
  const { replaced, credentialVersion } = await writePasswordHash(executor, userId, passwordHash);
  const now = new Date();
  /* A first password too: a link sent before it could replace it (ADR-0055
     section 5). The link that brought this password is already consumed. */
  await retireLiveLinks(executor, userId, now);
  let sessionsRevoked = 0;
  if (replaced) {
    const removed = await executor.delete(sessions).where(eq(sessions.userId, userId)).returning({ id: sessions.id });
    sessionsRevoked = removed.length;
  }
  /* A first password too: an approval may have been asked for a password
     that was removed before this one was saved. */
  await endSignInApprovals(executor, userId, now);
  await executor.insert(auditLog).values({
    householdId: null,
    actorUserId,
    entityType: "user",
    entityId: userId,
    action: replaced ? "password_changed" : "password_set",
    changes: replaced ? { sessionsRevoked } : {},
  });
  return { replaced, sessionsRevoked, credentialVersion };
}

/**
 * Sets a signed-in user's own password: the first one (an OIDC-only account
 * adding local sign-in) or a replacement (ADR-0023 §6). The caller is
 * responsible for the recent-authentication challenge before calling this —
 * see the `currentPassword` check in `src/server/http/routes/auth/local/password.ts`
 * — and, when `replaced` comes back true, for re-issuing its own session.
 *
 * `credentialVersion` is the version that challenge confirmed. Given, a
 * password saved since then is not overwritten: `CredentialSupersededError`,
 * and nothing is written or revoked.
 */
export async function setPassword(
  userId: string,
  passwordHash: string,
  actorUserId: string,
  options: { credentialVersion?: Date } = {},
): Promise<PasswordChangeOutcome> {
  return getDb().transaction(async (transaction) => {
    /* Before any of the account's rows, as `userAddressLockKey` states (#2151). */
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userAddressLockKey(userId)}, 0))`);
    if (options.credentialVersion) await assertCredentialCurrent(transaction, userId, options.credentialVersion);
    return applyPasswordChange(transaction, userId, passwordHash, actorUserId);
  });
}

/** True when `userId` already has a password to challenge for recent authentication (ADR-0023 §5). */
export async function hasLocalCredential(userId: string): Promise<boolean> {
  const [existing] = await getDb()
    .select({ userId: localCredentials.userId })
    .from(localCredentials)
    .where(eq(localCredentials.userId, userId))
    .limit(1);
  return Boolean(existing);
}

/**
 * Whether any account on this instance has a password at all: the one fact
 * the signed-out door needs to decide whether to draw its "local login" line
 * in mixed mode (plan §2.7, `availability.methods.localAccounts`). Says
 * nothing about which account, and is never keyed by anything the visitor
 * supplied.
 */
export async function hasAnyLocalCredential(): Promise<boolean> {
  const [existing] = await getDb()
    .select({ userId: localCredentials.userId })
    .from(localCredentials)
    .limit(1);
  return Boolean(existing);
}

/**
 * When a refused sign-in marked `userId`'s password (#1881), or null when it
 * is not marked or there is no password. A pure read.
 */
export async function passwordChangeRequiredAt(userId: string): Promise<Date | null> {
  const [row] = await getDb()
    .select({ requiredAt: localCredentials.passwordChangeRequiredAt })
    .from(localCredentials)
    .where(eq(localCredentials.userId, userId))
    .limit(1);
  return row?.requiredAt ?? null;
}

/**
 * Refuses a new password that IS the one a refused sign-in showed somebody
 * else knew (#1881: "the new password must differ from the old one"). Only a
 * marked password is compared -- an unmarked account changing to the same
 * password is ADR-0023's business, not this rule's -- so the derivation it
 * costs is spent only on the few accounts that carry the mark. Run before any
 * transaction is opened, so a 64 MiB derivation never holds a row lock.
 *
 * No backoff applies, and none is needed (#1881 fix review): through a setup
 * or recovery link, any guess that is NOT the refused password is saved as
 * the new one and spends the link, so the link answers one question at most.
 * And the sign-in backoff must not apply either, or anybody who knows the
 * address could lock the owner out of their recovery link with wrong
 * passwords at the door.
 */
export async function assertNotRefusedPassword(userId: string, password: string): Promise<void> {
  const [row] = await getDb()
    .select({ passwordHash: localCredentials.passwordHash, requiredAt: localCredentials.passwordChangeRequiredAt })
    .from(localCredentials)
    .where(eq(localCredentials.userId, userId))
    .limit(1);
  if (!row?.requiredAt) return;
  let verified: boolean;
  try {
    ({ verified } = await verifyPassword(row.passwordHash, password, "proven"));
  } catch (error) {
    if (error instanceof VerificationGateRefusedError) {
      throw new AuthError("too_many_attempts", "Too many attempts at once; try again shortly", 429);
    }
    throw error;
  }
  if (verified) {
    throw new AuthError("password_unchanged", "Choose a password different from the one that was refused", 400);
  }
}

/** The one answer for a link that cannot be used, whatever the reason. */
function setupTokenInvalid(): AuthError {
  return new AuthError("setup_token_invalid", "This setup link is no longer valid", 400);
}

/**
 * What decides whether a link can be used. The account's own state is read as
 * subqueries, so a row lock on the token does not lock the account's row. The
 * names are written out: drizzle leaves a column unqualified in a one-table
 * select, where `user_id` would be the subquery's own.
 */
const setupTokenState = {
  userId: credentialSetupTokens.userId,
  purpose: credentialSetupTokens.purpose,
  expiresAt: credentialSetupTokens.expiresAt,
  consumedAt: credentialSetupTokens.consumedAt,
  accountDisabled: sql<boolean>`exists (
    select 1 from users owner
    where owner.id = credential_setup_tokens.user_id and owner.disabled_at is not null
  )`,
  hasPassword: sql<boolean>`exists (
    select 1 from local_credentials password
    where password.user_id = credential_setup_tokens.user_id
  )`,
};

/**
 * Refuses a link that is unknown, spent or expired, or whose account is
 * disabled, and a `reset` whose account has no password left to replace
 * (ADR-0055 §5): one answer for all of them.
 */
function assertSetupTokenUsable<Row extends {
  purpose: string;
  expiresAt: Date;
  consumedAt: Date | null;
  accountDisabled: boolean;
  hasPassword: boolean;
}>(row: Row | undefined): asserts row is Row {
  if (!row || row.consumedAt || row.expiresAt.getTime() <= Date.now()) throw setupTokenInvalid();
  if (row.accountDisabled) throw setupTokenInvalid();
  if (row.purpose === "reset" && !row.hasPassword) throw setupTokenInvalid();
}

/** Refuses a `reset` link of somebody who is an administrator by now, as any dead link (ADR-0055 §5, §7). */
async function assertResetAllowed(
  row: { userId: string; purpose: string },
  executor: ReturnType<typeof getDb> | Executor,
): Promise<void> {
  if (row.purpose === "reset" && !await mayResetByMail(row.userId, executor)) throw setupTokenInvalid();
}

/**
 * Whose account a usable link names. One that cannot be used is refused here,
 * before the setup route hashes anything, so only somebody holding a live link reaches the gate's proven lane. A pure
 * read, so the route can also hold a new password to the refused-password rule
 * before it spends anything; `consumeSetupToken` still decides the token under
 * its own locks.
 */
export async function setupTokenOwner(token: string): Promise<string> {
  if (token.length === 0) throw setupTokenInvalid();
  const [row] = await getDb()
    .select(setupTokenState)
    .from(credentialSetupTokens)
    .where(eq(credentialSetupTokens.tokenHash, setupTokenDigest(token)))
    .limit(1);
  assertSetupTokenUsable(row);
  await assertResetAllowed(row, getDb());
  return row.userId;
}

/**
 * Saves the new password a change-password hold was issued for (#1881).
 *
 * The hold is bound to the exact mark it was issued against, and the mark is
 * read under the credential's row lock in the same transaction that writes
 * the new hash and clears it, so a hold spends once and a stale one buys
 * nothing. A hold whose mark a later refusal replaced, or whose account is
 * disabled, is `password_change_lapsed`. So is a hold whose mark has been
 * cleared, whoever cleared it (#1943 SEC-H3, reversing #1901): the hold was
 * proof bound to that mark, and it is void once the mark changes. No password
 * is checked on that path and no failure counted -- a password is only ever
 * checked at the throttled, recorded sign-in door (OWASP Authentication Cheat
 * Sheet) -- so the retry after this hold's own save whose answer was lost
 * reads "sign in again", with the same outcome. `_typedPassword` is kept for
 * the callers' shape and not read. Neither refusal writes anything. A save is
 * ADR-0023 §7's change like any other: every session the account held is
 * revoked and `password_changed` recorded.
 */
export async function completePasswordRenewal(
  userId: string,
  requiredAt: Date,
  passwordHash: string,
  _typedPassword: string,
): Promise<PasswordChangeOutcome> {
  const lapsed = () => new AuthError("password_change_lapsed", "This sign-in has lapsed; sign in again", 400);
  return getDb().transaction(async (transaction) => {
    /* Before any of the account's rows, as `userAddressLockKey` states (#2151). */
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userAddressLockKey(userId)}, 0))`);
    const [row] = await transaction
      .select({
        requiredAt: localCredentials.passwordChangeRequiredAt,
        disabledAt: users.disabledAt,
      })
      .from(localCredentials)
      .innerJoin(users, eq(users.id, localCredentials.userId))
      .where(eq(localCredentials.userId, userId))
      .for("update", { of: localCredentials })
      .limit(1);
    /* A disabled account's hold changes nothing (#1881 review): disabling
       is an administrator's decision and outranks the reader's renewal. It
       answers as lapsed, the one word every dead hold gets. A cleared mark
       is lapsed too (#1943 SEC-H3), and so is one a later refusal replaced. */
    if (!row || row.disabledAt || !row.requiredAt) throw lapsed();
    if (row.requiredAt.getTime() !== requiredAt.getTime()) throw lapsed();
    return applyPasswordChange(transaction, userId, passwordHash, userId);
  });
}

export interface ConsumedSetupToken extends PasswordChangeOutcome {
  userId: string;
  purpose: CredentialSetupTokenPurpose;
}

/**
 * Spends a setup, recovery or reset token: verified, locked and consumed, and
 * the password set, in one transaction — `SELECT ... FOR UPDATE` on the token row
 * serialises two concurrent redemptions rather than racing them, so the
 * loser sees the row already consumed instead of setting a password nobody
 * will use. A link that cannot be used (`assertSetupTokenUsable`,
 * `assertResetAllowed`) is the one
 * generic `setup_token_invalid`, exactly as an unrecognised invitation link
 * answers one generic state, and a refusal writes nothing.
 *
 * The account-lifecycle lock comes first, before the token's row: disabling
 * an account and removing its password take the same lock, so neither can land
 * between the check here and the new password's commit. The per-user lock is
 * second, as `userAddressLockKey` states (#2151).
 *
 * The actor of the resulting `password_set` / `password_changed` record is
 * the token's own owner: whoever redeemed it is
 * choosing their own password, administrator-issued link or not.
 */
export async function consumeSetupToken(token: string, passwordHash: string): Promise<ConsumedSetupToken> {
  const tokenHash = setupTokenDigest(token);

  return getDb().transaction(async (transaction) => {
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ACCOUNT_LIFECYCLE_LOCK_KEY}, 0))`);
    /* Whose link it is, read without a lock because it never changes, so the
       account's lock can be taken before the row's. The link itself is read
       and judged below, under all three. */
    const [owner] = await transaction
      .select({ userId: credentialSetupTokens.userId })
      .from(credentialSetupTokens)
      .where(eq(credentialSetupTokens.tokenHash, tokenHash))
      .limit(1);
    if (owner) {
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userAddressLockKey(owner.userId)}, 0))`);
    }
    const [row] = await transaction
      .select({ id: credentialSetupTokens.id, ...setupTokenState })
      .from(credentialSetupTokens)
      .where(eq(credentialSetupTokens.tokenHash, tokenHash))
      .for("update")
      .limit(1);

    assertSetupTokenUsable(row);
    await assertResetAllowed(row, transaction);

    await transaction
      .update(credentialSetupTokens)
      .set({ consumedAt: new Date() })
      .where(eq(credentialSetupTokens.id, row.id));

    const outcome = await applyPasswordChange(transaction, row.userId, passwordHash, row.userId);

    return {
      userId: row.userId,
      purpose: row.purpose as CredentialSetupTokenPurpose,
      ...outcome,
    };
  });
}

/* ===========================================================================
 * Sign-in methods (slice 10)
 *
 * What a reader can see and change about how they sign in (ADR-0023 §6): the
 * list, the link, and the two removals. Three rules hold this together, and
 * each of them is a way somebody could otherwise be locked out or let in:
 *
 *  - **A link binds to the session's user, never to a request parameter.**
 *    `linkIdentity` is called by the callback with the user id and session id
 *    that were sealed into the transaction by the route that checked the
 *    session and re-challenged the person. Nothing a browser writes reaches it.
 *  - **A provider account belongs to one Orbit account.** The unique index on
 *    `(issuer, subject)` is the authority; `link_exists` is that index
 *    speaking, and an identity is never moved from one user to another.
 *  - **One usable method always survives.** A credential is usable. An
 *    identity is usable only while `ORBIT_AUTH_OIDC` is true — turning the
 *    provider off does not lock its users out of the instance, but it does
 *    stop them removing the password that is now their only way in. Both
 *    removals count what would remain, under the account-lifecycle lock, in
 *    the same transaction that removes it.
 * ========================================================================= */

/** One linked provider account, as its owner sees it. Never another user's. */
export interface LinkedIdentity {
  id: string;
  issuer: string;
  linkedAt: Date;
  lastLoginAt: Date;
  /** At the provider the instance uses now, so it signs its owner in. */
  current: boolean;
}

/** The caller's own sign-in methods (ADR-0023 §6). */
export interface SignInMethods {
  local: { set: boolean; changedAt: Date | null };
  oidc: LinkedIdentity[];
}


/**
 * The issuer whose identities the instance accepts as a way in (ADR-0023 §1,
 * §3), or null while the provider is off. An identity at any other issuer,
 * left from a provider since replaced (ADR-0041), signs nobody in. Read at the
 * moment of the decision rather than cached: an operator who has just turned
 * the provider off has changed what "usable" means for the next request.
 */
function usableIssuer(): string | null {
  return getAuthConfig().oidc?.issuer ?? null;
}

/**
 * The receipt check every removal makes for itself (ADR-0023 §5). The route
 * has already called `requireRecentAuthentication`; this refuses a receipt
 * earned by somebody else or for a different action, so the repository cannot
 * be reached with the wrong challenge.
 */
function assertUnlinkChallenge(recentAuthentication: RecentAuthentication, userId: string): void {
  if (recentAuthentication.userId !== userId || recentAuthentication.intent !== "unlink_method") {
    throw new AuthError(
      "recent_authentication_required",
      "Confirm it is you before removing a sign-in method",
      403,
    );
  }
}

/** The one refusal that keeps a reader from removing their way back in. */
function lastMethod(): AuthError {
  return new AuthError(
    "link_last_method",
    "Keep at least one way to sign in: add another method before removing this one",
    409,
  );
}

/** Lists the caller's own methods. Takes a user id, so it can never list another's. */
export async function listMethods(userId: string): Promise<SignInMethods> {
  const db = getDb();
  const [credential] = await db
    .select({ changedAt: localCredentials.passwordChangedAt })
    .from(localCredentials)
    .where(eq(localCredentials.userId, userId))
    .limit(1);
  const identities = await db
    .select({
      id: externalIdentities.id,
      issuer: externalIdentities.issuer,
      linkedAt: externalIdentities.createdAt,
      lastLoginAt: externalIdentities.lastLoginAt,
    })
    .from(externalIdentities)
    .where(eq(externalIdentities.userId, userId))
    .orderBy(asc(externalIdentities.createdAt));
  const issuer = usableIssuer();

  /* The subject is deliberately absent: it is the provider's opaque
     identifier for the person, it is of no use on the screen, and the issuer
     plus the dates are what a reader needs to recognise the account. */
  return {
    local: { set: Boolean(credential), changedAt: credential?.changedAt ?? null },
    oidc: identities.map((identity) => ({ ...identity, current: identity.issuer === issuer })),
  };
}

/** The callback's own answer for a transaction that can no longer be used. */
function linkTransactionInvalid(): AuthError {
  return new AuthError("invalid_state", "The sign-in transaction is invalid or has expired", 400);
}

/**
 * Links a verified provider identity to a user (ADR-0023 §6).
 *
 * Called only by the callback's `link` branch, with the user id it opened out
 * of the sealed transaction. There is no recent-authentication receipt here
 * because the challenge happened before the browser left for the provider:
 * the sealed transaction IS the carried authorisation, and it is the only
 * thing that says which account the returning identity belongs to.
 *
 * The session that began the link must still be live. One ended since, by a
 * password change, a sign-out or a revocation, links nothing.
 *
 * An identity that already has a row is refused rather than moved or
 * duplicated — including one already on this same account, where the link
 * being asked for simply already exists.
 */
export async function linkIdentity(
  userId: string,
  identity: VerifiedIdentity,
  options: { sessionId: string },
): Promise<{ identityId: string }> {
  if (!options.sessionId) throw linkTransactionInvalid();
  return getDb().transaction(async (transaction) => {
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ACCOUNT_LIFECYCLE_LOCK_KEY}, 0))`);
    /* The lock a password save takes, so one under way has ended the session
       before it is read here. */
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userAddressLockKey(userId)}, 0))`);

    const [began] = await transaction
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(
        eq(sessions.id, options.sessionId),
        eq(sessions.userId, userId),
        gt(sessions.expiresAt, new Date()),
      ))
      .limit(1);
    if (!began) throw linkTransactionInvalid();

    const [existing] = await transaction
      .select({ id: externalIdentities.id })
      .from(externalIdentities)
      .where(and(
        eq(externalIdentities.issuer, identity.issuer),
        eq(externalIdentities.subject, identity.subject),
      ))
      .limit(1);
    if (existing) {
      throw new AuthError(
        "link_exists",
        "That provider account is already linked to an Orbit account",
        409,
      );
    }

    const [owner] = await transaction
      .select({ id: users.id, disabledAt: users.disabledAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!owner) throw new AppError("user_not_found", "That account is not available", 404);
    if (owner.disabledAt) throw new AuthError("account_disabled", "This Orbit account is disabled", 403);

    const [linked] = await transaction
      .insert(externalIdentities)
      .values({ userId, issuer: identity.issuer, subject: identity.subject })
      .returning({ id: externalIdentities.id });

    await transaction.insert(auditLog).values({
      householdId: null,
      actorUserId: userId,
      entityType: "user",
      entityId: userId,
      action: "identity_linked",
      changes: { identityId: linked.id },
    });

    /* Linking revokes nothing (ADR-0023 §7): the person has gained a way in,
       not changed the secret behind an existing one. */
    return { identityId: linked.id };
  });
}

/**
 * Removes the caller's password (ADR-0023 §6), leaving the account signed in
 * by its provider identity alone — which is only allowed while that identity
 * is at the provider that is switched on.
 */
export async function unlinkLocal(
  userId: string,
  recentAuthentication: RecentAuthentication,
): Promise<{ removed: boolean }> {
  assertUnlinkChallenge(recentAuthentication, userId);
  const issuer = usableIssuer();

  return getDb().transaction(async (transaction) => {
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ACCOUNT_LIFECYCLE_LOCK_KEY}, 0))`);
    /* Second, and before any of the account's rows (`userAddressLockKey`). */
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${userAddressLockKey(userId)}, 0))`);

    const [credential] = await transaction
      .select({ userId: localCredentials.userId })
      .from(localCredentials)
      .where(eq(localCredentials.userId, userId))
      .limit(1);
    if (!credential) throw new AppError("credential_not_found", "That sign-in method is not available", 404);

    const identities = await transaction
      .select({ issuer: externalIdentities.issuer })
      .from(externalIdentities)
      .where(eq(externalIdentities.userId, userId));
    if (!identities.some((identity) => identity.issuer === issuer)) throw lastMethod();

    await transaction.delete(localCredentials).where(eq(localCredentials.userId, userId));
    await endSignInApprovals(transaction, userId, new Date());
    await transaction.insert(auditLog).values({
      householdId: null,
      actorUserId: userId,
      entityType: "user",
      entityId: userId,
      action: "password_removed",
      changes: {},
    });
    return { removed: true };
  });
}

/**
 * Removes one linked provider identity (ADR-0023 §6). Scoped to the caller's
 * own rows, so an identity id belonging to somebody else is simply not found
 * — the answer must not distinguish "not yours" from "does not exist".
 */
export async function unlinkIdentity(
  userId: string,
  identityId: string,
  recentAuthentication: RecentAuthentication,
): Promise<{ removed: boolean }> {
  assertUnlinkChallenge(recentAuthentication, userId);
  if (!validUuid(identityId)) {
    throw new AppError("identity_not_found", "That sign-in method is not available", 404);
  }
  const issuer = usableIssuer();

  return getDb().transaction(async (transaction) => {
    await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ACCOUNT_LIFECYCLE_LOCK_KEY}, 0))`);

    const [identity] = await transaction
      .select({ id: externalIdentities.id })
      .from(externalIdentities)
      .where(and(eq(externalIdentities.id, identityId), eq(externalIdentities.userId, userId)))
      .limit(1);
    if (!identity) throw new AppError("identity_not_found", "That sign-in method is not available", 404);

    const [credential] = await transaction
      .select({ userId: localCredentials.userId })
      .from(localCredentials)
      .where(eq(localCredentials.userId, userId))
      .limit(1);
    const remaining = await transaction
      .select({ issuer: externalIdentities.issuer })
      .from(externalIdentities)
      .where(and(eq(externalIdentities.userId, userId), ne(externalIdentities.id, identityId)));
    /* A password always counts. Another identity counts only at the provider
       that is switched on, so unlinking down to identities nobody can sign in
       with is refused rather than silently locking the account. */
    if (!credential && !remaining.some((other) => other.issuer === issuer)) throw lastMethod();

    await transaction.delete(externalIdentities).where(eq(externalIdentities.id, identityId));
    await transaction.insert(auditLog).values({
      householdId: null,
      actorUserId: userId,
      entityType: "user",
      entityId: userId,
      action: "identity_unlinked",
      changes: { identityId },
    });
    return { removed: true };
  });
}

/** Options for `removeProviderLinks`; none of them means the bare mode. */
export interface RemoveProviderLinksOptions {
  /**
   * Mail the existing setup link to every member the removal leaves with no
   * way in, instead of refusing because of them (owner answer 45b).
   */
  mailStranded?: boolean;
  /** Whole days each mailed setup link lives, 1 to 14 (default 7). */
  expiresInDays?: number;
  /**
   * The mail provider seam. Unset means the instance's SMTP transport; a
   * supplied mailer counts as outgoing mail being ready, `null` as not.
   */
  mailer?: SetupMailer | null;
}

/** One stranded member in the result: whether their setup link went, and if not why. */
export interface ProviderLinkRecipient {
  userId: string;
  mailed: boolean;
  /** Null when mailed; otherwise one bounded word, never an address or a provider message. */
  reason: string | null;
}

/** What a removal did. The same counts go into the audit entry; the recipients do not. */
export interface ProviderLinkRemoval {
  /** Link rows deleted. */
  removed: number;
  /** Distinct members who had a link. */
  members: number;
  mailed: number;
  mailFailed: number;
  /** Provider sessions (those carrying an ID token) ended for members who had a link. */
  sessionsEnded: number;
  recipients: ProviderLinkRecipient[];
}

/** A member a removal would leave with no way in, and whether an administrator disabled them. */
interface StrandedMember {
  userId: string;
  disabled: boolean;
}

/**
 * The members a removal of `issuer` would leave with no way in: a link at
 * that issuer, no password, and no link at the configured issuer (the only
 * identity that counts, and only while provider sign-in is on). Disabled
 * members are included, flagged, so the ledger can record them as
 * `member_disabled`; `needingLink` is what counts as stranded.
 */
async function strandedByRemoval(
  executor: Executor | ReturnType<typeof getDb>,
  issuer: string,
  usableIssuer: string | null,
): Promise<StrandedMember[]> {
  const rows = await executor
    .selectDistinct({ userId: externalIdentities.userId, disabledAt: users.disabledAt })
    .from(externalIdentities)
    .innerJoin(users, eq(users.id, externalIdentities.userId))
    .where(and(
      eq(externalIdentities.issuer, issuer),
      sql`not exists (select 1 from ${localCredentials} where ${localCredentials.userId} = ${externalIdentities.userId})`,
      usableIssuer === null
        ? undefined
        : sql`not exists (select 1 from external_identities other where other.user_id = ${externalIdentities.userId} and other.issuer = ${usableIssuer})`,
    ));
  return rows.map((row) => ({ userId: row.userId, disabled: row.disabledAt !== null }));
}

/**
 * The one shared definition of stranded, used by the providers preview and
 * by both removal modes (ADR-0041 section 3): a stranded member is one who
 * needs a link -- no password, no usable identity, and not disabled. A
 * disabled member keeps a row only so the ledger can say `member_disabled`.
 */
const needingLink = (rows: StrandedMember[]): StrandedMember[] => rows.filter((row) => !row.disabled);

/**
 * Only the primary administrator removes a provider, and only once they have
 * a local password (owner, 2026-11-04, #1676): the provider is off by then,
 * so a password is the one way they can confirm it is them, and the one way
 * back in. Called after the administrator check, so a non-administrator
 * never learns either answer.
 */
export async function requirePrimaryAdministratorWithPassword(actorUserId: string, executor: Executor | ReturnType<typeof getDb> = getDb()): Promise<void> {
  const [authority] = await executor.select({ primaryUserId: instanceAuthority.primaryUserId }).from(instanceAuthority).limit(1);
  if (authority?.primaryUserId !== actorUserId) {
    throw new AppError("primary_administrator_only", "Only the primary administrator can remove a sign-in provider", 403);
  }
  const [credential] = await executor.select({ userId: localCredentials.userId }).from(localCredentials)
    .where(eq(localCredentials.userId, actorUserId)).limit(1);
  if (!credential) {
    throw new AppError(
      "primary_administrator_needs_password",
      "Not removed: set a password in Settings first, so you can still sign in once the provider is gone",
      409,
    );
  }
}

/** A person in the providers preview: an id and a name, never an address. */
export interface ProviderLinkPerson {
  userId: string;
  displayName: string;
}

/** One linked issuer in the providers preview. */
export interface ProviderLinkPreviewProvider {
  issuer: string;
  /** True while this is the configured provider: removal is refused. */
  configured: boolean;
  /** Everyone with a link to it, disabled members included. */
  members: ProviderLinkPerson[];
  /** Who removal would leave with no other way in: no password, not disabled. */
  stranded: ProviderLinkPerson[];
}

/** What the Administration "Sign-in providers" card shows before anything is removed. */
export interface ProviderLinksPreview {
  providers: ProviderLinkPreviewProvider[];
  primary: ProviderLinkPerson | null;
  viewerIsPrimary: boolean;
  viewerHasPassword: boolean;
}

/**
 * The read-only preview behind the Sign-in providers card (#1676, ADR-0041):
 * each issuer members are linked to, who they are, who removal would strand
 * (the same definition the removal itself uses, which leaves out disabled
 * members, who are never mailed), who the primary administrator is, and whether the viewer is
 * them and has a password. Names only; an administrator already sees them.
 * Instance administrators only.
 */
export async function previewProviderLinks(actorUserId: string): Promise<ProviderLinksPreview> {
  await requireActiveAdministrator(actorUserId);
  const db = getDb();
  const configuredIssuer = getAuthConfig().oidc?.issuer ?? null;

  const links = await db
    .select({
      issuer: externalIdentities.issuer,
      userId: users.id,
      displayName: users.displayName,
      disabledAt: users.disabledAt,
    })
    .from(externalIdentities)
    .innerJoin(users, eq(users.id, externalIdentities.userId))
    .orderBy(asc(externalIdentities.issuer), asc(users.displayName), asc(users.id));

  const byIssuer = new Map<string, Map<string, ProviderLinkPerson>>();
  for (const link of links) {
    const members = byIssuer.get(link.issuer) ?? new Map<string, ProviderLinkPerson>();
    members.set(link.userId, { userId: link.userId, displayName: link.displayName });
    byIssuer.set(link.issuer, members);
  }

  const providers: ProviderLinkPreviewProvider[] = [];
  for (const [issuer, members] of byIssuer) {
    const configured = issuer === configuredIssuer;
    const strandedIds = new Set(
      needingLink(await strandedByRemoval(db, issuer, configured ? null : configuredIssuer)).map((row) => row.userId),
    );
    providers.push({
      issuer,
      configured,
      members: [...members.values()],
      stranded: [...members.values()].filter((member) => strandedIds.has(member.userId)),
    });
  }

  const [authority] = await db
    .select({ userId: users.id, displayName: users.displayName })
    .from(instanceAuthority)
    .innerJoin(users, eq(users.id, instanceAuthority.primaryUserId))
    .limit(1);
  const [credential] = await db.select({ userId: localCredentials.userId }).from(localCredentials)
    .where(eq(localCredentials.userId, actorUserId)).limit(1);

  return {
    providers,
    primary: authority ?? null,
    viewerIsPrimary: authority?.userId === actorUserId,
    viewerHasPassword: Boolean(credential),
  };
}

/**
 * The administrator lock, then the account-lifecycle lock, in the order
 * `admin-repository` takes them, then the administrator check under both.
 */
async function lockForProviderRemoval(transaction: Executor, actorUserId: string): Promise<void> {
  await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ADMINISTRATOR_LOCK_KEY}, 0))`);
  await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ACCOUNT_LIFECYCLE_LOCK_KEY}, 0))`);
  await requireActiveAdministrator(actorUserId, transaction);
  await requirePrimaryAdministratorWithPassword(actorUserId, transaction);
}

/**
 * The commit step: delete the links, end the provider sessions of everyone
 * who had one, and write the audit, inside the caller's locked transaction.
 * A provider session is one holding an ID token (`id_token_enc`); a password
 * session of the same member survives, since the password still works.
 */
async function commitProviderLinkRemoval(
  transaction: Executor,
  actorUserId: string,
  issuer: string,
  recipients: ProviderLinkRecipient[],
): Promise<ProviderLinkRemoval> {
  const removed = await transaction
    .delete(externalIdentities)
    .where(eq(externalIdentities.issuer, issuer))
    .returning({ userId: externalIdentities.userId });
  const members = [...new Set(removed.map((row) => row.userId))];
  const ended = members.length === 0
    ? []
    : await transaction
      .delete(sessions)
      .where(and(inArray(sessions.userId, members), isNotNull(sessions.idTokenEnc)))
      .returning({ id: sessions.id });

  const mailed = recipients.filter((entry) => entry.mailed).length;
  const counts = {
    removed: removed.length,
    members: members.length,
    mailed,
    mailFailed: recipients.length - mailed,
    sessionsEnded: ended.length,
  };
  /* Counts only: the issuer names a provider and its host, and the
     recipients are people, neither of which the audit log needs to keep.
     Each mailed member already has their own `setup_link_sent`. */
  await transaction.insert(auditLog).values({
    householdId: null,
    actorUserId,
    entityType: "user",
    entityId: actorUserId,
    action: "provider_links_removed",
    changes: counts,
  });
  return { ...counts, recipients };
}

/**
 * The bounded word for a member whose send threw rather than answered. A
 * member disabled since the pre-flight is refused by `sendSetupLink`, and
 * ends as one disabled before it does.
 */
function failureReason(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "account_disabled") return "member_disabled";
  return typeof code === "string" && /^[a-z_]+$/u.test(code) ? code : "unknown";
}

/**
 * Removes every member's link to one provider (#1676), for an administrator
 * retiring that provider. Rows are deleted, not hidden, and every member who
 * had a link loses their provider sessions in the same transaction.
 *
 * Refused while `issuer` is still the configured provider
 * (`provider_still_configured`): its next sign-in would simply re-create the
 * links. The administrator turns it off and restarts first.
 *
 * A member is stranded when the removal leaves them no password and no
 * usable identity, and is not disabled: a disabled member's links go and they
 * are recorded as `member_disabled`, also when they are disabled between the
 * pre-flight and their mail, but nobody is mailed and nothing waits on them. An identity is usable only while provider sign-in is on and only
 * at the configured issuer; an identity at any other issuer, or any identity
 * while `ORBIT_AUTH_OIDC` is false, does not count.
 *
 *  - **Bare mode** (no options): refused outright, before anything is
 *    deleted, when anyone would be stranded. The refusal names how many
 *    members, never who by address or subject. Check and delete share one
 *    locked transaction, since there is nothing slow between them.
 *  - **Mail mode** (`mailStranded`): pre-flight, commit, then a best-effort
 *    fan-out with a per-recipient ledger -- except that the fan-out comes
 *    before the commit, because the mail is what makes the removal safe.
 *     1. Pre-flight, changing nothing: the lifetime is 1 to 14 days, outgoing
 *        mail is ready when anyone needs a link (`mail_not_ready`), and
 *        every stranded member's address can be read
 *        (`recipient_address_unreadable`, or `metadata_locked` while the
 *        key is missing). Read under the locks,
 *        which are released before any mail goes.
 *     2. Send each stranded member the existing setup link through
 *        `sendSetupLink`, one at a time and holding no advisory lock, the
 *        way `createLocalUserAndSendSetupLink` commits its account, releases
 *        its locks and only then sends. No new email type; each mail keeps
 *        its own `setup_link_sent`/`setup_link_issued` audit.
 *     3. Retake the locks, re-read the stranded set, and commit. A failed
 *        mail does not undo the removal; the member is in the result with
 *        the bounded reason, for the administrator to send again. A member
 *        stranded only since the pre-flight is not refused either: they are
 *        added to the ledger as not mailed (`stranded_after_check`). Their
 *        link at this issuer was already unusable -- the provider is off --
 *        so deleting it takes away no way in they still had.
 *
 * The audit entry carries only counts.
 */
export async function removeProviderLinks(
  actorUserId: string,
  issuer: string,
  options: RemoveProviderLinksOptions = {},
): Promise<ProviderLinkRemoval> {
  await requireActiveAdministrator(actorUserId);
  await requirePrimaryAdministratorWithPassword(actorUserId);
  const configuredIssuer = getAuthConfig().oidc?.issuer ?? null;
  if (configuredIssuer === issuer) {
    throw new AppError(
      "provider_still_configured",
      "Not removed: this provider is still the one in Orbit's configuration. Turn it off and restart first, or its next sign-in links members again",
      409,
    );
  }
  /* Never `issuer` from here on, so the configured one is the only link that counts. */
  const usableIssuer = configuredIssuer;

  if (options.mailStranded !== true) {
    return getDb().transaction(async (transaction) => {
      await lockForProviderRemoval(transaction, actorUserId);
      const stranded = needingLink(await strandedByRemoval(transaction, issuer, usableIssuer));
      if (stranded.length > 0) {
        const members = stranded.length === 1 ? "1 member" : `${stranded.length} members`;
        throw new AppError(
          "provider_removal_strands_members",
          `Not removed: ${members} would be left with no way to sign in. Give them another method first`,
          409,
        );
      }
      return commitProviderLinkRemoval(transaction, actorUserId, issuer, []);
    });
  }

  /* 1. Pre-flight. */
  assertSetupTokenLifetime(options.expiresInDays);
  /* Loaded here rather than at the top: setup-mail.ts imports this module. */
  const { sendSetupLink, unreadableAddressError } = await import("@/server/local-credentials/setup-mail");
  const planned = await getDb().transaction(async (transaction) => {
    await lockForProviderRemoval(transaction, actorUserId);
    const stranded = await strandedByRemoval(transaction, issuer, usableIssuer);
    const planned = stranded.map((row) => ({ userId: row.userId, disabled: row.disabled }));
    const needing = needingLink(stranded);
    if (needing.length === 0) return planned;
    /* Mail is needed only when someone needs a link. (The link's address,
       APP_URL, cannot be unusable here: Orbit does not start without an
       https one, src/lib/env.ts.) */
    if (!(await outgoingMailReady(options.mailer))) {
      /* Sending can be set up while its password cannot be read (key missing
         or wrong): that is not "not set up", and the fix is different. */
      const { sendingConfigured } = await import("@/server/mail-in/sending-settings");
      const locked = await sendingConfigured().catch(() => false);
      throw new AppError(
        "mail_not_ready",
        locked
          ? "Not removed: outgoing mail is set up but its password cannot be read right now, so members left without a password could not be sent a setup link"
          : "Not removed: outgoing mail is not set up, so members left without a password could not be sent a setup link",
        409,
      );
    }
    const addresses = await transaction
      .select({ id: users.id, emailEnc: users.emailEnc })
      .from(users)
      .where(inArray(users.id, needing.map((row) => row.userId)));
    const reader = await openInstanceMetadataReader(transaction);
    for (const row of addresses) {
      const address = reader.text("users.email", row.id, { encrypted: row.emailEnc });
      if (!address.value) throw unreadableAddressError(address.state);
    }
    return planned;
  });

  /* 2. Fan-out, no locks held. */
  const recipients: ProviderLinkRecipient[] = [];
  for (const { userId, disabled } of planned) {
    /* An administrator disabled this member: a link would invite them back. */
    if (disabled) {
      recipients.push({ userId, mailed: false, reason: "member_disabled" });
      continue;
    }
    try {
      const delivery = await sendSetupLink(actorUserId, userId, {
        expiresInDays: options.expiresInDays,
        mailer: options.mailer,
      });
      recipients.push({ userId, mailed: delivery.sendError === null, reason: delivery.sendError });
    } catch (error) {
      recipients.push({ userId, mailed: false, reason: failureReason(error) });
    }
  }

  /* 3. Commit, after re-reading the stranded set under the locks. */
  return getDb().transaction(async (transaction) => {
    await lockForProviderRemoval(transaction, actorUserId);
    const strandedNow = await strandedByRemoval(transaction, issuer, usableIssuer);
    const ledgered = new Set(planned.map((entry) => entry.userId));
    for (const row of strandedNow) {
      if (!ledgered.has(row.userId)) {
        recipients.push({ userId: row.userId, mailed: false, reason: row.disabled ? "member_disabled" : "stranded_after_check" });
      }
    }
    return commitProviderLinkRemoval(transaction, actorUserId, issuer, recipients);
  });
}
