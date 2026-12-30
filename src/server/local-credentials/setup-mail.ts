/**
 * MAILING A SETUP LINK (#911, ADR-0023 §3).
 *
 * The owner ruled on 2026-09-09 that an administrator who creates a local
 * user never sees that user's setup link: Orbit emails it to the address the
 * account is registered with, for as long as the administrator chose (1 to 14
 * days, default 7), single use. So the link exists in exactly two places —
 * the mail, and the recipient's browser — and this module is the only thing
 * that puts it in the first of them.
 *
 * Two consequences run through everything below.
 *
 *  - **The user survives a failed send.** Creating the account and sending
 *    the mail are separate acts, in that order, and a mail failure is
 *    reported rather than thrown. An administrator whose SMTP host is down
 *    gets an account they can send to again, not a 500 that loses the person
 *    they just typed in.
 *  - **A failure is one bounded word.** `smtp_unconfigured`,
 *    `smtp_unavailable`, `smtp_rejected` or `unknown`, exactly as the
 *    invitation mailer answers (`src/server/invitations/send.ts`, which this
 *    sends through). The provider's own message never reaches a response: it
 *    carries addresses, hosts and credentials.
 *
 * An instance with no outgoing mail configured therefore cannot add local
 * users. That is the limit ADR-0023 §3 accepts by name, and it is the same
 * limit invitations already carry.
 */

import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { auditLog, instanceAuthority, localCredentials, users } from "@/db/schema";
import { AppError } from "@/lib/app-error";
import {
  absoluteAppLink,
  sendBoundedMail,
  type InvitationMailer,
  type InvitationSendError,
} from "@/server/invitations/send";
import {
  assertSetupTokenLifetime,
  createLocalUser,
  mintSetupToken,
  persistSetupToken,
  type IssuedSetupTokenPurpose,
  type LocalUser,
} from "@/server/local-credentials";
import { renderSetupMail } from "@/server/local-credentials/mail";
import { openInstanceMetadataReader, type MetadataFieldState } from "@/server/metadata/fields";

/** The mail provider seam, so a test can hand this module a fake one. */
export type SetupMailer = InvitationMailer;

/** The only words a send failure is allowed to answer in. */
export type SetupSendError = InvitationSendError;

/**
 * One absolute link, from the instance's public base URL and nothing else —
 * `absoluteAppLink` (#1151 A1-Q4), the one builder `invitationLink` and
 * `approvalLink` also use.
 */
export function setupLink(token: string, environment: NodeJS.ProcessEnv = process.env): string {
  return absoluteAppLink("setup", token, "The setup link cannot be built", environment);
}

/** What an administrator is told about a send. Never the link, never the token. */
export interface SetupLinkDelivery {
  /** The registered address the link went to, so the administrator can see where. */
  sentTo: string;
  /** When the link lapses, whether or not the mail got out. */
  expiresAt: Date;
  /** Null when the mail was sent; otherwise the one bounded word for why not. */
  sendError: SetupSendError | null;
}

export interface SendSetupLinkOptions {
  /** Whole days a `setup` link lives, 1 to 14 (default 7). Recovery ignores it. */
  expiresInDays?: number;
  /** Supplied by tests; unset means the instance's configured SMTP transport. */
  mailer?: SetupMailer | null;
  now?: Date;
}

/**
 * The one user this module is allowed to know anything about.
 *
 * `email` is nullable since #969: the registered address is ciphertext, and a
 * locked instance or a damaged value means there is genuinely no address to
 * send to. `issueAndSend` refuses in that case rather than mailing nowhere.
 */
interface Recipient {
  id: string;
  email: string | null;
  displayName: string;
  /**
   * The stored blind index of `email`. The link is written only while the
   * account still holds this index (#1869): see `issueAndSend`.
   */
  emailIndex: string | null;
  /** When the password was last set, null for none. The link is written only while this holds: see `issueAndSend`. */
  passwordChangedAt: Date | null;
}

/**
 * The refusal when the address cannot be read (#969). Two causes, told apart
 * because only one of them mends itself: a locked instance is a 503 the
 * administrator retries after restoring the encryption key, and a damaged
 * stored address is a 409 that stays refused until the address is set again.
 * Neither ever sends to an empty or invented address.
 */
export function unreadableAddressError(state: MetadataFieldState | undefined): AppError {
  return state === "metadata_locked"
    ? new AppError(
      "metadata_locked",
      "The setup link cannot be sent until Orbit's encryption key is available",
      503,
    )
    : new AppError(
      "recipient_address_unreadable",
      "This account has no readable email address, so a setup link cannot be sent",
      409,
    );
}

/**
 * Mails a link for `recipient`, writes it as the account's live link, and
 * records `setup_link_sent` once the mail is confirmed sent.
 *
 * Send first, write second (#1151 A1-S1) — the same order
 * `resendSignInApproval` already uses for a sign-in approval's own token, and
 * for the same reason: writing the new link first would retire whatever link
 * the reader already had before the new one was proven to have gone out, so
 * a failed send would leave them with nothing valid at all. On a failed send
 * the earlier link, if there is one, stays the live one and can be sent
 * again. A reader with no live link — a just-created account, or one whose
 * link has lapsed — has nothing to protect, and gets the minted one written
 * anyway: that is what makes the administrator's "send again" possible, and
 * what ADR-0023 §3 means by an account that holds a link that can be sent
 * again. Either way `setup_link_issued` says it was written and
 * `setup_link_sent` is only ever recorded for a mail that went.
 *
 * The audit record is the instance's only durable answer to "did that link
 * reach them", because the token table deliberately stores nothing about
 * delivery. It names the user and the purpose and nothing else: no address,
 * and never the link.
 *
 * The address is read before the send and the link written after it, so an
 * administrator can set a new address in between (#1869). Holding the
 * per-user lock across an SMTP exchange is not an option, so the write is
 * optimistic instead: `persistSetupToken` writes only while the account still
 * holds the address index read here, and otherwise refuses 409
 * `address_changed`, leaving the link that went to the old mailbox dead. A
 * password set in between is refused the same way, 409 `password_changed`.
 */
async function issueAndSend(
  recipient: Recipient,
  purpose: IssuedSetupTokenPurpose,
  actorUserId: string,
  options: SendSetupLinkOptions,
  addressState?: MetadataFieldState,
): Promise<SetupLinkDelivery> {
  /* Before the token, not after it: a link minted for an address nobody can
     read would kill the previous link and replace it with one that cannot be
     delivered. */
  if (!recipient.email) throw unreadableAddressError(addressState);
  const email = recipient.email;
  const minted = mintSetupToken(purpose, options.expiresInDays);

  const outcome = await sendBoundedMail(
    email,
    renderSetupMail({
      displayName: recipient.displayName,
      email,
      link: setupLink(minted.token),
      expiresAt: minted.expiresAt,
      purpose,
    }),
    options.mailer,
    options.now ?? new Date(),
  );

  // Recorded now, before persistSetupToken, not after it (#1151 R1).
  // persistSetupToken runs its own locked transaction and can still fail --
  // a dropped connection, lock contention, anything that aborts it -- after
  // a mail has genuinely gone out, and that failure must not also be the
  // only thing standing between a real delivered link and any record that
  // it was ever sent. Recording it here means a mail that was sent is
  // always on the audit trail, whether or not the token behind it ends up
  // persisted; `setup_link_issued` still says whether the write itself
  // landed.
  if (!outcome.sendError) {
    await getDb().insert(auditLog).values({
      householdId: null,
      actorUserId,
      entityType: "user",
      entityId: recipient.id,
      action: "setup_link_sent",
      changes: { userId: recipient.id, purpose },
    });
  }
  /* "Nothing live to retire" is persistSetupToken's own decision, under its
     per-user lock, so a concurrent send that has just written its delivered
     link is never superseded by this one that went nowhere. */
  await persistSetupToken(recipient.id, minted, actorUserId, {
    onlyIfNoLiveLink: Boolean(outcome.sendError),
    sentToAddressIndex: recipient.emailIndex,
    passwordChangedAt: recipient.passwordChangedAt,
  });

  return { sentTo: email, expiresAt: minted.expiresAt, sendError: outcome.sendError };
}

export interface CreatedLocalUser extends SetupLinkDelivery {
  user: LocalUser;
}

/**
 * The administration screen's "add a local user": the account, the link, the
 * mail (ADR-0023 §3).
 *
 * The caller has already proved it is an administrator and re-challenged
 * them (`requireRecentAuthentication`); this is everything that happens
 * after that. The account is created first and committed, so the failure
 * modes are "no account and nothing sent" or "an account with a link that
 * can be sent again" — never an account nobody can be told about with no way
 * to try once more.
 */
export async function createLocalUserAndSendSetupLink(
  actorUserId: string,
  draft: { email: string; displayName: string },
  options: SendSetupLinkOptions = {},
): Promise<CreatedLocalUser> {
  /* Before the account, not after it: a lifetime the administrator mistyped
     must refuse the request rather than leave a user behind with no link. */
  assertSetupTokenLifetime(options.expiresInDays);
  const user = await createLocalUser(draft, { createdByUserId: actorUserId });
  /* Mailed to the address as stored, read back with its ciphertext, so the
     link is tied to it the same way a resend's is (#1869). */
  const stored = await readRecipient(user.id);
  const delivery = await issueAndSend(stored.recipient, "setup", actorUserId, options, stored.addressState);
  return { user, ...delivery };
}

/**
 * Sends a fresh link to an existing user, from their row on the
 * administration screen (ADR-0023 §3).
 *
 * The purpose follows the account rather than the button: a user who has no
 * password yet has never set one, so this is still their `setup` link and it
 * lives as long as the administrator chose; a user who has one has forgotten
 * it, so this is `recovery` and ADR-0022 §5's ratified five minutes applies —
 * an administrator doing that is doing it with the person in front of them.
 * Either way the earlier link dies as this one is issued.
 *
 * Nobody else can send one to the primary administrator, whose way back in is
 * the recovery link on the deployment host (ADR-0022 §5). Nobody can send one
 * to a disabled account (#2151): enabling it comes first.
 */
export async function sendSetupLink(
  actorUserId: string,
  userId: string,
  options: SendSetupLinkOptions = {},
): Promise<SetupLinkDelivery> {
  const { recipient, addressState, hasCredential, disabledAt } = await readRecipient(userId);
  const [authority] = await getDb()
    .select({ primaryUserId: instanceAuthority.primaryUserId })
    .from(instanceAuthority)
    .limit(1);
  if (actorUserId !== userId && authority?.primaryUserId === userId) {
    throw new AppError(
      "primary_administrator_protected",
      "Only the primary administrator can send a setup link to their own account. Their way back in is the recovery link on the deployment host.",
      409,
    );
  }
  if (disabledAt) {
    throw new AppError("account_disabled", "Enable this Orbit account before sending a setup link", 409);
  }
  return issueAndSend(recipient, hasCredential ? "recovery" : "setup", actorUserId, options, addressState);
}

/** The account as a link is sent to it: its address decrypted, with its blind index. */
export async function readRecipient(userId: string): Promise<{
  recipient: Recipient;
  addressState: MetadataFieldState | undefined;
  hasCredential: boolean;
  disabledAt: Date | null;
}> {
  const db = getDb();
  const [row] = await db
    .select({
      id: users.id,
      /* Read from `email_enc` only (#1403 Q3). */
      emailEnc: users.emailEnc,
      emailIndex: users.emailIndex,
      displayName: users.displayName,
      disabledAt: users.disabledAt,
      credential: localCredentials.userId,
      passwordChangedAt: localCredentials.passwordChangedAt,
    })
    .from(users)
    .leftJoin(localCredentials, eq(localCredentials.userId, users.id))
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) {
    throw new AppError("user_not_found", "That registered Orbit user is no longer available", 404);
  }

  const address = (await openInstanceMetadataReader(db))
    .text("users.email", row.id, { encrypted: row.emailEnc });
  return {
    recipient: {
      id: row.id,
      displayName: row.displayName,
      email: address.value,
      emailIndex: row.emailIndex,
      passwordChangedAt: row.passwordChangedAt,
    },
    addressState: address.state,
    hasCredential: Boolean(row.credential),
    disabledAt: row.disabledAt,
  };
}
