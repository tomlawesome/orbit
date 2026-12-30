import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { getDb } from "@/db";
import { auditLog, householdInvitations, households, memberships, sessions, users } from "@/db/schema";
import { AppError } from "@/lib/app-error";
import { householdOwnerLockKey } from "@/lib/auth/authority-locks";
import { requireUuid } from "@/lib/uuid";
import { acquireActiveHouseholdLock, requireHouseholdAccess } from "@/server/workspace-access";
import {
  openMetadataReader,
  requireMetadataWriter,
  type MetadataCipher,
} from "@/server/metadata/fields";
import { sendInvitationMail, invitationLink, type InvitationMailer, type InvitationSendError } from "@/server/invitations/send";
import {
  createInvitationToken,
  invitationEmailDigest,
  invitationExpiry,
  invitationTokenDigest,
  normaliseInvitationEmail,
} from "@/server/invitations/token";

/**
 * EMAIL INVITATIONS (#481) — inviting somebody who has no account yet.
 *
 * A join request is a person who already signed in choosing a household off
 * their own sky. An invitation runs the other way: an owner naming an address,
 * and Orbit sending the only thing that address has ever received from this
 * instance. Everything that makes that safe is here.
 *
 *   · Owners send and withdraw; members see the list and cannot touch it.
 *   · The signed-in identity's address MUST match the invited one (Q43). Without
 *     that, whoever holds the link joins — a forwarded mail would put a
 *     stranger in the household.
 *   · One open invitation per household and address, enforced by a partial
 *     unique index; a resend REPLACES the row, so the earlier link dies with no
 *     second row to reason about.
 *   · The token never appears in a response, a log line or an audit row. Audit
 *     `changes` carries the address's digest, never the address.
 *
 * Nothing here discloses whether an address already has an account. The owner
 * types an address and gets the same answer either way, because the alternative
 * is an account-enumeration oracle wearing a household screen.
 */

export { INVITATION_ADDRESS_MAX, INVITATION_ADDRESS_MIN, INVITATION_LIFETIME_DAYS } from "@/server/invitations/token";
export type { InvitationSendError } from "@/server/invitations/send";

/** Past this many open invitations a household is asked to tidy up first. */
export const MAX_OPEN_INVITATIONS = 20;

/**
 * How often one household may send invitation mail to one address (#2151): the
 * numbers sign-in approval mail keeps (ADR-0027 §8).
 */
const INVITATION_RESEND_INTERVAL_MS = 60 * 1000;
const INVITATION_SEND_WINDOW_MS = 60 * 60 * 1000;
const INVITATION_SENDS_PER_HOUR = 5;

/**
 * Longer than `sendBoundedMail`'s own bounded connect/greeting/socket
 * timeouts could ever leave a send unresolved (#1151 SR1-R5): a row still
 * showing neither `sentAt` nor `sendError` past this age was never going to
 * get an outcome on its own -- the process that owed it one crashed between
 * committing the row and recording what the send did. Reading the list is
 * what notices this, and reconciling it to the one bounded word already used
 * for "we don't know what happened" is what turns a silently stuck
 * invitation back into one the owner can see failed and resend.
 */
const INVITATION_SEND_RECONCILE_MS = 2 * 60 * 1000;

/** What the household screen is told about one invitation. No token, ever. */
export interface HouseholdInvitation {
  id: string;
  householdId: string;
  email: string;
  createdAt: string;
  sentAt: string | null;
  sendError: InvitationSendError | null;
  expiresAt: string;
}

/** What a link is worth, to somebody holding it and nothing else. */
export type InvitationState = "open" | "used" | "expired" | "withdrawn" | "unknown";

export interface InvitationView {
  state: InvitationState;
  /** "ask Sam for a new one" — a chosen display name, never an address. */
  inviterName: string | null;
}

export type RedemptionState = InvitationState | "joined" | "already_member" | "mismatch";

export interface Redemption {
  state: RedemptionState;
  inviterName: string | null;
  householdId: string | null;
  householdName: string | null;
}

const emailSchema = z.email();

type InvitationRow = {
  id: string;
  emailEnc: string | null;
  householdId: string;
  createdAt: Date;
  sentAt: Date | null;
  sendError: string | null;
  expiresAt: Date;
};

/**
 * The invited address, decrypted (#963). An address that will not decrypt is
 * reported as the damaged-value marker rather than as an empty address or an
 * invented one, and a marker never matches anybody at redemption.
 */
function invitationEmail(cipher: MetadataCipher, row: { id: string; emailEnc: string | null }): string | null {
  return cipher.text("household_invitations.email", row.id, { encrypted: row.emailEnc }).value;
}

function summarise(row: InvitationRow, cipher: MetadataCipher): HouseholdInvitation {
  return {
    id: row.id,
    householdId: row.householdId,
    email: invitationEmail(cipher, row) ?? "",
    createdAt: row.createdAt.toISOString(),
    sentAt: row.sentAt ? row.sentAt.toISOString() : null,
    sendError: (row.sendError as InvitationSendError | null) ?? null,
    expiresAt: row.expiresAt.toISOString(),
  };
}

const summaryColumns = {
  id: householdInvitations.id,
  householdId: householdInvitations.householdId,
  emailEnc: householdInvitations.emailEnc,
  createdAt: householdInvitations.createdAt,
  sentAt: householdInvitations.sentAt,
  sendError: householdInvitations.sendError,
  expiresAt: householdInvitations.expiresAt,
};

/** Open means neither redeemed nor withdrawn. Expiry is a date, not a state. */
const stillOpen = and(isNull(householdInvitations.redeemedAt), isNull(householdInvitations.revokedAt));

/**
 * Marks an invitation stuck with neither outcome as a send Orbit cannot
 * account for, the same word an unreadable provider failure already uses
 * (#1151 SR1-R5). The conditional `where` guards against reconciling a row a
 * real send has since resolved out from under this read.
 */
async function reconcileUnresolvedSends(rows: InvitationRow[], now: Date): Promise<InvitationRow[]> {
  const stale = rows.filter((row) => (
    row.sentAt === null
    && row.sendError === null
    && now.getTime() - row.createdAt.getTime() > INVITATION_SEND_RECONCILE_MS
  ));
  if (stale.length === 0) return rows;

  const db = getDb();
  await Promise.all(stale.map((row) => db.update(householdInvitations)
    .set({ sendError: "unknown" })
    .where(and(
      eq(householdInvitations.id, row.id),
      isNull(householdInvitations.sentAt),
      isNull(householdInvitations.sendError),
    ))));

  const staleIds = new Set(stale.map((row) => row.id));
  return rows.map((row) => (staleIds.has(row.id) ? { ...row, sendError: "unknown" } : row));
}

/**
 * The household's open invitations, for anyone who may see that household.
 *
 * Members get the same list an owner does. They typed none of it and can
 * change none of it, but a household where an owner can quietly add people by
 * mail and nobody else can see it happening is not the household this product
 * describes (§11's "who sees what").
 */
/**
 * `listHouseholdInvitations`'s own body, given a cipher already open for
 * this household (#1151 A1-Q2). A caller that just wrote under this
 * household's lock -- `sendHouseholdInvitation` -- already holds both the
 * access check and the key unwrap this would otherwise repeat; asking
 * again inside the same request bought nothing a second time.
 */
async function householdInvitationsList(
  householdId: string,
  cipher: MetadataCipher,
  now: Date,
): Promise<HouseholdInvitation[]> {
  const rows = await getDb().select(summaryColumns)
    .from(householdInvitations)
    .where(and(eq(householdInvitations.householdId, householdId), stillOpen))
    .orderBy(asc(householdInvitations.createdAt));
  const reconciled = await reconcileUnresolvedSends(rows, now);
  return reconciled.map((row) => summarise(row, cipher));
}

export async function listHouseholdInvitations(
  actorUserId: string,
  householdId: string,
  now: Date = new Date(),
): Promise<HouseholdInvitation[]> {
  await requireHouseholdAccess(actorUserId, householdId);
  // One DEK unwrap for the whole list (ADR-0024 decision 1), not one per row.
  const cipher = await openMetadataReader(householdId);
  return householdInvitationsList(householdId, cipher, now);
}

/** The owner check, made again inside the lock the write is taken under. */
async function assertOwnerUnderLock(
  transaction: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0],
  actorUserId: string,
  householdId: string,
): Promise<void> {
  const [actor] = await transaction.select({
    role: memberships.role,
    administrator: users.isInstanceAdmin,
    disabledAt: users.disabledAt,
  }).from(users).leftJoin(
    memberships,
    and(eq(memberships.userId, users.id), eq(memberships.householdId, householdId)),
  ).where(eq(users.id, actorUserId)).limit(1);
  if (!actor || actor.disabledAt) {
    throw new AppError("household_not_found", "That household is not available", 404);
  }
  if (!actor.administrator && actor.role !== "owner") {
    throw new AppError("owner_required", "Only a household owner can invite someone", 403);
  }
}

/**
 * Refuses a send that comes too soon after the household's last one to the same
 * address. Every send writes an audit row carrying the address's digest, so
 * those rows are the count: it survives a restart, and withdrawing changes
 * nothing. A send whose mail provably never left has an `invitation_not_sent`
 * row beside it, with the same entity, digest and time, and is not counted; one
 * that may have arrived is. The lock for the household and address is held until
 * the caller's own audit row commits, so of two sends at one moment the second
 * counts the first. It is always taken after the household's own lock.
 */
async function assertInvitationMailSpaced(
  transaction: Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0],
  householdId: string,
  digest: string,
  now: Date,
): Promise<void> {
  await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`orbit:invitation-mail:${householdId}:${digest}`}, 0))`);
  const notSent = alias(auditLog, "not_sent");
  const recent = await transaction.select({ createdAt: auditLog.createdAt }).from(auditLog)
    .where(and(
      eq(auditLog.householdId, householdId),
      eq(auditLog.entityType, "household_invitation"),
      inArray(auditLog.action, ["invitation_sent", "invitation_resent"]),
      sql`${auditLog.changes}->>'emailSha256' = ${digest}`,
      gt(auditLog.createdAt, new Date(now.getTime() - INVITATION_SEND_WINDOW_MS)),
      notExists(transaction.select({ id: notSent.id }).from(notSent).where(and(
        eq(notSent.householdId, householdId),
        eq(notSent.entityType, "household_invitation"),
        eq(notSent.entityId, auditLog.entityId),
        eq(notSent.action, "invitation_not_sent"),
        sql`${notSent.changes}->>'emailSha256' = ${digest}`,
        eq(notSent.createdAt, auditLog.createdAt),
      ))),
    ))
    .orderBy(desc(auditLog.createdAt))
    .limit(INVITATION_SENDS_PER_HOUR);
  if (recent.length >= INVITATION_SENDS_PER_HOUR) {
    throw new AppError(
      "invitation_mail_limited",
      "Several invitations have been sent to this address in the last hour. Try again later.",
      429,
    );
  }
  const [last] = recent;
  if (last && now.getTime() - last.createdAt.getTime() < INVITATION_RESEND_INTERVAL_MS) {
    throw new AppError(
      "invitation_mail_limited",
      "An invitation was sent to this address a moment ago. Try again in a minute.",
      429,
    );
  }
}

export interface SendInvitationResult {
  invitation: HouseholdInvitation;
  invitations: HouseholdInvitation[];
}

/**
 * Sends — or resends, which is the same act — one invitation.
 *
 * The row is committed BEFORE the mail is attempted, and the outcome of the
 * attempt is written back afterwards. That order is deliberate: a send held
 * inside the transaction would keep the household's advisory lock for as long
 * as a blackholed SMTP host takes to time out, and every ordinary write for
 * that household would queue behind an invitation.
 */
export async function sendHouseholdInvitation(
  actorUserId: string,
  householdId: string,
  rawEmail: string,
  options: { mailer?: InvitationMailer | null; now?: Date } = {},
): Promise<SendInvitationResult> {
  requireUuid(householdId, "Household");
  await requireHouseholdAccess(actorUserId, householdId, true);

  const email = normaliseInvitationEmail(rawEmail);
  if (!emailSchema.safeParse(email).success) {
    throw new AppError("invalid_email", "That does not look like an email address", 422);
  }

  const now = options.now ?? new Date();
  const token = createInvitationToken();
  const expiresAt = invitationExpiry(now);
  /* The row id has to exist before the address is encrypted: the content AAD
     binds the ciphertext to its row, so a value cannot be replayed into
     another invitation (ADR-0024 decision 3). A resend reuses the row it
     replaces, and this id is discarded. */
  const invitationRowId = randomUUID();

  const prepared = await getDb().transaction(async (transaction) => {
    await acquireActiveHouseholdLock(transaction, householdId);
    await assertOwnerUnderLock(transaction, actorUserId, householdId);

    // Tier 2 (#963): the address is ciphertext, so "is there already one for
    // this address" is answered by the per-household blind index rather than
    // by comparing stored bytes. The index is what carries the database's
    // "one open invitation per address" rule across the encryption, and the
    // resend below still REPLACES the row it finds.
    const metadata = await requireMetadataWriter(householdId, transaction);
    const emailIndex = metadata.blindIndex("household_invitations.email", email);
    const open = await transaction.select({ id: householdInvitations.id, emailIndex: householdInvitations.emailIndex })
      .from(householdInvitations)
      .where(and(eq(householdInvitations.householdId, householdId), stillOpen));
    const existing = emailIndex === null ? undefined : open.find((row) => row.emailIndex === emailIndex);
    if (!existing && open.length >= MAX_OPEN_INVITATIONS) {
      throw new AppError(
        "invitation_limit",
        `This household already has ${MAX_OPEN_INVITATIONS} invitations waiting — withdraw one before sending another`,
        409,
      );
    }
    const emailDigest = invitationEmailDigest(email);
    await assertInvitationMailSpaced(transaction, householdId, emailDigest, now);

    const values = {
      emailEnc: metadata.encryptText("household_invitations.email", existing?.id ?? invitationRowId, email),
      emailIndex,
      tokenDigest: invitationTokenDigest(token),
      expiresAt,
      invitedByUserId: actorUserId,
      /* Cleared, not carried: this is a new link and its send has not happened
         yet, so a stale success or failure must not be read as this one's. */
      sentAt: null,
      sendError: null,
      /* Reset on a resend, not just on first insert (#1151 F11): this send's
         own staleness clock (`reconcileUnresolvedSends`, `createdAt` below)
         has to start now, or a resend of any invitation over two minutes old
         reads as already stuck before its mail has even been attempted. */
      createdAt: now,
    };
    const [row] = existing
      ? await transaction.update(householdInvitations).set(values)
        .where(eq(householdInvitations.id, existing.id))
        .returning(summaryColumns)
      : await transaction.insert(householdInvitations)
        .values({ id: invitationRowId, householdId, role: "member", ...values })
        .returning(summaryColumns);
    if (!row) throw new AppError("unexpected_failure", "The invitation could not be recorded", 500);

    await transaction.insert(auditLog).values({
      householdId,
      actorUserId,
      entityType: "household_invitation",
      entityId: row.id,
      action: existing ? "invitation_resent" : "invitation_sent",
      changes: { emailSha256: emailDigest },
      // The clock the spacing above is measured on.
      createdAt: now,
    });

    const [household] = await transaction.select({ name: households.name })
      .from(households).where(eq(households.id, householdId)).limit(1);
    const [inviter] = await transaction.select({ displayName: users.displayName })
      .from(users).where(eq(users.id, actorUserId)).limit(1);
    return {
      row,
      householdName: household?.name ?? "",
      inviterName: inviter?.displayName ?? "",
      emailDigest,
      metadata,
    };
  });

  const outcome = await sendInvitationMail({
    inviterName: prepared.inviterName,
    householdName: prepared.householdName,
    email,
    link: invitationLink(token),
    expiresAt,
  }, options.mailer, now);

  const recorded = await getDb().transaction(async (transaction) => {
    /* The note below needs a share of the household's row, so that is taken
       before the invitation's: a withdrawal takes them in that order, and the
       other way round each could hold what the other waits for. */
    if (!outcome.maybeDelivered) {
      await transaction.select({ id: households.id }).from(households)
        .where(eq(households.id, householdId)).for("key share");
    }
    const [updated] = await transaction.update(householdInvitations)
      .set({ sentAt: outcome.sentAt, sendError: outcome.sendError })
      .where(eq(householdInvitations.id, prepared.row.id))
      .returning(summaryColumns);
    /* The mail provably never left, so its send is not counted
       (`assertInvitationMailSpaced`): the same time names which send this
       answers. No row to update means the household itself is gone. */
    if (updated && !outcome.maybeDelivered) {
      await transaction.insert(auditLog).values({
        householdId,
        actorUserId,
        entityType: "household_invitation",
        entityId: updated.id,
        action: "invitation_not_sent",
        changes: { emailSha256: prepared.emailDigest },
        createdAt: now,
      });
    }
    return updated;
  });

  // #1151 A1-Q2: the same writer the transaction above already unwrapped to
  // encrypt the address decrypts it back here too, a `MetadataCipher` being
  // both directions on the one key -- a second `openMetadataReader` call
  // would unwrap the identical household key a second time in one request
  // for nothing a fresh unwrap could tell this one hadn't already.
  return {
    invitation: summarise(recorded ?? { ...prepared.row, ...outcome }, prepared.metadata),
    // Access to this household was already proven twice over by the write
    // above (the early check and, again, under its lock); building the
    // fresh list reuses that same proof and the same unwrapped key rather
    // than asking `listHouseholdInvitations` to re-ask both.
    invitations: await householdInvitationsList(householdId, prepared.metadata, now),
  };
}

/** Withdraws an open invitation; the link then fails as "withdrawn". */
export async function withdrawHouseholdInvitation(
  actorUserId: string,
  householdId: string,
  invitationId: string,
): Promise<HouseholdInvitation[]> {
  requireUuid(householdId, "Household");
  requireUuid(invitationId, "Invitation");
  await requireHouseholdAccess(actorUserId, householdId, true);

  await getDb().transaction(async (transaction) => {
    await acquireActiveHouseholdLock(transaction, householdId);
    await assertOwnerUnderLock(transaction, actorUserId, householdId);
    const [revoked] = await transaction.update(householdInvitations)
      .set({ revokedAt: new Date(), revokedByUserId: actorUserId })
      .where(and(
        eq(householdInvitations.id, invitationId),
        eq(householdInvitations.householdId, householdId),
        stillOpen,
      ))
      .returning({ id: householdInvitations.id, emailEnc: householdInvitations.emailEnc });
    if (!revoked) throw new AppError("invitation_not_found", "That invitation is no longer open", 404);
    /* The audit line records a digest of the address, never the address, and
       that is unchanged (#963). What changed is where the address comes from:
       an unreadable one is recorded as no address rather than as an invented
       digest, because a digest of "" would look exactly like a real record. */
    const withdrawnEmail = invitationEmail(await openMetadataReader(householdId, transaction), revoked);
    await transaction.insert(auditLog).values({
      householdId,
      actorUserId,
      entityType: "household_invitation",
      entityId: revoked.id,
      action: "invitation_withdrawn",
      changes: withdrawnEmail ? { emailSha256: invitationEmailDigest(withdrawnEmail) } : {},
    });
  });

  return listHouseholdInvitations(actorUserId, householdId);
}

const lookupColumns = {
  id: householdInvitations.id,
  householdId: householdInvitations.householdId,
  emailEnc: householdInvitations.emailEnc,
  expiresAt: householdInvitations.expiresAt,
  redeemedAt: householdInvitations.redeemedAt,
  revokedAt: householdInvitations.revokedAt,
};

/**
 * What a link is worth, without signing anybody in.
 *
 * Deliberately says nothing a stranger could use: no household name unless the
 * invitation is still open, no address, no token detail. The inviter's chosen
 * name is disclosed, because "ask Sam for a new one" is the whole of what a
 * spent link has left to offer, and it is a name they publish to every
 * household they are in.
 */
export async function inspectInvitation(token: string): Promise<InvitationView> {
  const [row] = await getDb().select({
    ...lookupColumns,
    inviterName: users.displayName,
    householdDeletionRequestedAt: households.deletionRequestedAt,
  })
    .from(householdInvitations)
    .innerJoin(households, eq(households.id, householdInvitations.householdId))
    .leftJoin(users, eq(users.id, householdInvitations.invitedByUserId))
    .where(eq(householdInvitations.tokenDigest, invitationTokenDigest(token)))
    .limit(1);
  if (!row || row.householdDeletionRequestedAt) return { state: "unknown", inviterName: null };
  return { state: stateOf(row, new Date()), inviterName: row.inviterName ?? null };
}

function stateOf(
  row: { expiresAt: Date; redeemedAt: Date | null; revokedAt: Date | null },
  now: Date,
): InvitationState {
  if (row.revokedAt) return "withdrawn";
  if (row.redeemedAt) return "used";
  if (row.expiresAt.getTime() <= now.getTime()) return "expired";
  return "open";
}

export interface RedeemingUser {
  userId: string;
  /**
   * Null when the instance cannot read the signed-in account's own address
   * (#969). The match below then has nothing to compare, and the redemption
   * fails as a mismatch — the invitation stays open for whoever it was
   * addressed to, which is the safe way for this to fail.
   */
  email: string | null;
  /** The session whose active household is set on success. */
  sessionId: string;
}

/**
 * Redeems a link for the person now signed in (#481, step 4).
 *
 * One transaction takes the household's own advisory lock, so a redemption and
 * an owner's withdrawal of the same invitation cannot both believe they won.
 * Failure states are RETURNED, not thrown: every one of them has a calm page
 * to draw, and a thrown 404 would send the reader to the error screen instead.
 */
export async function redeemInvitation(token: string, user: RedeemingUser): Promise<Redemption> {
  const digest = invitationTokenDigest(token);
  const nothing: Redemption = { state: "unknown", inviterName: null, householdId: null, householdName: null };

  return getDb().transaction(async (transaction) => {
    const [found] = await transaction.select({
      ...lookupColumns,
      householdName: households.name,
      householdDeletionRequestedAt: households.deletionRequestedAt,
      inviterName: users.displayName,
    })
      .from(householdInvitations)
      .innerJoin(households, eq(households.id, householdInvitations.householdId))
      .leftJoin(users, eq(users.id, householdInvitations.invitedByUserId))
      .where(eq(householdInvitations.tokenDigest, digest))
      .limit(1);
    if (!found || found.householdDeletionRequestedAt) return nothing;

    await transaction.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${householdOwnerLockKey(found.householdId)}, 0))`,
    );
    /* Read again under the lock: everything decided below is decided on this
       row, not on the one read a moment before the lock was taken. */
    const [row] = await transaction.select(lookupColumns)
      .from(householdInvitations)
      .where(eq(householdInvitations.id, found.id))
      .for("update")
      .limit(1);
    if (!row) return nothing;

    const inviterName = found.inviterName ?? null;
    const now = new Date();
    const state = stateOf(row, now);
    if (state !== "open") return { state, inviterName, householdId: null, householdName: null };

    /* THE MATCH (Q43). A mismatch changes nothing at all: the invitation stays
       open for the person it was addressed to, and the reader is told to sign
       out rather than quietly handed somebody else's household. */
    /* Tier 2 (#963): the stored address decrypts under the household's own key
       before the comparison, which is otherwise exactly the comparison it was.
       An address that will not decrypt is null, and null matches nobody — the
       invitation stays open and the reader is told to sign out, which is the
       right way for this to fail. */
    /* Both halves can now be unreadable: the invitation under the household's
       key (#963), and the reader's own account address under the instance key
       (#969). Either one missing is a mismatch, never a match — a comparison
       that cannot be made must not pass. */
    const invitedAddress = invitationEmail(await openMetadataReader(row.householdId, transaction), row);
    if (!invitedAddress || user.email === null || normaliseInvitationEmail(user.email) !== invitedAddress) {
      return { state: "mismatch", inviterName, householdId: null, householdName: null };
    }

    const [membership] = await transaction.select({ userId: memberships.userId })
      .from(memberships)
      .where(and(eq(memberships.householdId, row.householdId), eq(memberships.userId, user.userId)))
      .limit(1);

    await transaction.update(householdInvitations)
      .set({ redeemedAt: now, redeemedByUserId: user.userId })
      .where(eq(householdInvitations.id, row.id));

    if (!membership) {
      await transaction.insert(memberships)
        .values({ householdId: row.householdId, userId: user.userId, role: "member" })
        .onConflictDoNothing();
      /* The membership trail, alongside the invitation's own: reading the
         household's audit must show somebody joining, not only a link being
         spent. */
      await transaction.insert(auditLog).values({
        householdId: row.householdId,
        actorUserId: user.userId,
        entityType: "membership",
        entityId: user.userId,
        action: "member_added",
        changes: {},
      });
    }

    await transaction.insert(auditLog).values({
      householdId: row.householdId,
      actorUserId: user.userId,
      entityType: "household_invitation",
      entityId: row.id,
      action: "invitation_redeemed",
      /* The address that was just matched, which is the decrypted one (#963);
         a digest is recorded, never the address itself. */
      changes: { emailSha256: invitationEmailDigest(invitedAddress) },
    });

    /* The arrival's household CHOICE never appears because there is nothing
       left to choose (#871: the sky moves to this household instead, once
       the newcomer's own count has had its moment) — but the arrival itself
       still plays, because `/invite/[token]/+page.server.js` redirects to
       `/`, not `/home`, and the redeem route sets the one-shot cookie that
       tells this landing apart from an ordinary return visit. */
    await transaction.update(sessions)
      .set({ activeHouseholdId: row.householdId })
      .where(eq(sessions.id, user.sessionId));

    return {
      state: membership ? "already_member" : "joined",
      inviterName,
      householdId: row.householdId,
      householdName: found.householdName,
    };
  });
}
