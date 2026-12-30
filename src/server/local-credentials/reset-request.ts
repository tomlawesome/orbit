/**
 * ONE ACCOUNT'S TURN TO BE MAILED A RESET LINK (#2172, ADR-0055 §2 to §4, §7, §9).
 *
 * Anybody can type any address, and the form answers before any of this runs.
 * So nothing here tells the asker anything: the outcome is one bounded word
 * for the log, which never holds an address, a user id or a token. Which
 * account a typed address belongs to is `reset-pipeline.ts`'s work.
 */

import { and, eq, gt, isNull, or } from "drizzle-orm";
import { getDb } from "@/db";
import { credentialSetupTokens } from "@/db/schema";
import { AppError } from "@/lib/app-error";
import { log, operationalDetail } from "@/lib/logger";
import { sendBoundedMail } from "@/server/invitations/send";
import {
  discardUnsentResetToken,
  mayResetByMail,
  mintSetupToken,
  persistSetupToken,
  RESET_TOKEN_REPEATED_TTL_MS,
  RESET_TOKEN_TTL_MS,
  settleResetToken,
} from "@/server/local-credentials";
import { renderResetMail } from "@/server/local-credentials/mail";
import { readRecipient, setupLink, type SetupMailer } from "@/server/local-credentials/setup-mail";

export type PasswordResetOutcome =
  | "sent"
  | "link_live"
  | "not_eligible"
  /** The mail did not go. */
  | "send_failed"
  /** Nobody knows whether the mail went, so its link works in case it did. */
  | "send_unconfirmed"
  | "send_paused"
  | "database_slow";

/** Every word `auth.reset` may carry: a turn's outcomes, and what the pipeline says of its own. */
export type PasswordResetWord = PasswordResetOutcome | "queue_full" | "mail_not_configured" | "dropped_at_shutdown";

/** The time limits' clock; a test hands in one it moves itself. */
export interface ResetClock {
  /** Milliseconds on any steady clock. */
  now(): number;
  /** Runs `run` once after that long, and returns what cancels it. */
  after(milliseconds: number, run: () => void): () => void;
}

export const steadyClock: ResetClock = {
  now: () => performance.now(),
  after(milliseconds, run) {
    /* A limit must never be what keeps the process alive. */
    const timer = setTimeout(run, milliseconds).unref();
    return () => clearTimeout(timer);
  },
};

export interface PasswordResetSenderOptions {
  /** Supplied by tests; unset means the instance's configured SMTP transport, null means no mail. */
  mailer?: SetupMailer | null;
  clock?: ResetClock;
}

export interface PasswordResetSender {
  /** Never rejects: whatever happens is one outcome. */
  handle(accountId: string): Promise<PasswordResetOutcome>;
}

/** ADR-0055 §2: the longest wait for one database step. */
export const DATABASE_STEP_LIMIT_MS = 5_000;
/** ADR-0055 §2: the longest one send may take, from start to finish. */
const SEND_LIMIT_MS = 60_000;
/** ADR-0055 §2: how long an account is left alone after a send that provably failed. */
const FAILED_SEND_PAUSE_MS = 60_000;
/** ADR-0055 §4: this many short links in the window, then the longer ones. */
const SHORT_LINKS_PER_WINDOW = 3;
const LINK_WINDOW_MS = 24 * 60 * 60 * 1000;

type AddressedRecipient = Awaited<ReturnType<typeof readRecipient>>["recipient"] & { email: string };

/** Who may be mailed a reset link; null for everybody else. The whole rule is here (ADR-0055 §2, §7). */
async function readEligible(accountId: string): Promise<AddressedRecipient | null> {
  const { recipient, hasCredential, disabledAt } = await readRecipient(accountId);
  if (disabledAt || !hasCredential || !recipient.email) return null;
  if (!await mayResetByMail(accountId)) return null;
  return { ...recipient, email: recipient.email };
}

/**
 * Whether any link of this account is live, whatever its purpose, and how many
 * resets the window holds. Only those whose mail the server took are counted:
 * an outage must not move an account to the longer lifetime (ADR-0055 §4).
 */
async function readLinks(userId: string): Promise<{ live: boolean; recentResets: number }> {
  const at = new Date();
  const windowStart = new Date(at.getTime() - LINK_WINDOW_MS);
  const isLive = and(isNull(credentialSetupTokens.consumedAt), gt(credentialSetupTokens.expiresAt, at));
  const isRecentReset = and(
    eq(credentialSetupTokens.purpose, "reset"),
    eq(credentialSetupTokens.sendConfirmed, true),
    gt(credentialSetupTokens.createdAt, windowStart),
  );
  const rows = await getDb()
    .select({
      purpose: credentialSetupTokens.purpose,
      createdAt: credentialSetupTokens.createdAt,
      expiresAt: credentialSetupTokens.expiresAt,
      consumedAt: credentialSetupTokens.consumedAt,
      sendConfirmed: credentialSetupTokens.sendConfirmed,
    })
    .from(credentialSetupTokens)
    .where(and(eq(credentialSetupTokens.userId, userId), or(isLive, isRecentReset)));
  return {
    live: rows.some((row) => !row.consumedAt && row.expiresAt > at),
    recentResets: rows
      .filter((row) => row.purpose === "reset" && row.sendConfirmed && row.createdAt > windowStart).length,
  };
}

/** What `waitAtMost` answers when the work had not. */
export const CUT_OFF = Symbol("cut off");

/**
 * Waits for `work` until it settles, the time is up or `cut` is called,
 * whichever comes first. The work itself cannot be stopped: it goes on, and
 * what it answers after that is ignored, a failure too.
 */
export function waitAtMost<T>(
  clock: ResetClock,
  milliseconds: number,
  work: Promise<T>,
): { result: Promise<T | typeof CUT_OFF>; cut: () => void } {
  let cut = () => {};
  const result = new Promise<T | typeof CUT_OFF>((resolve, reject) => {
    const cancel = clock.after(milliseconds, () => resolve(CUT_OFF));
    cut = () => { cancel(); resolve(CUT_OFF); };
    work.then(
      (value) => { cancel(); resolve(value); },
      (error: unknown) => { cancel(); reject(error); },
    );
  });
  return { result, cut };
}

class DatabaseSlowError extends Error {}

/** One database step, given up after its limit. A write given up may still land, and is let. */
export async function databaseStep<T>(clock: ResetClock, step: Promise<T>): Promise<T> {
  const answer = await waitAtMost(clock, DATABASE_STEP_LIMIT_MS, step).result;
  if (answer === CUT_OFF) throw new DatabaseSlowError();
  return answer;
}

/** One send, given up at its limit with its connection closed. */
export async function sendWithinLimit(
  clock: ResetClock,
  to: string,
  mail: Parameters<typeof sendBoundedMail>[1],
  mailer?: SetupMailer | null,
): Promise<Awaited<ReturnType<typeof sendBoundedMail>> | typeof CUT_OFF> {
  const cutOff = new AbortController();
  const delivery = await waitAtMost(
    clock,
    SEND_LIMIT_MS,
    sendBoundedMail(to, mail, mailer, new Date(), cutOff.signal),
  ).result;
  if (delivery === CUT_OFF) cutOff.abort();
  return delivery;
}

/**
 * The one line a request leaves. The three ordinary words share a state and a
 * reason, so the logger drops a repeat whichever of them it is. The rest each
 * name a setting, which the logger follows as a source of its own: mail that
 * fails, a slow database and a full intake are each said once per cooldown,
 * and none of them hides another.
 */
export function recordPasswordReset(word: PasswordResetWord): void {
  const detail = operationalDetail`${word}`;
  switch (word) {
    case "sent":
    case "link_live":
    case "not_eligible":
      log.info({ event: "auth.reset", state: "completed", detail });
      return;
    case "mail_not_configured":
    case "send_failed":
    case "send_unconfirmed":
    case "send_paused":
      log.warn({
        event: "auth.reset",
        state: "degraded",
        reason: "unexpected_failure",
        action: "check_configuration",
        impact: "mail_delivery_delayed",
        setting: "mail",
        detail,
      });
      return;
    case "database_slow":
      log.warn({
        event: "auth.reset",
        state: "degraded",
        reason: "unexpected_failure",
        action: "check_database",
        impact: "mail_delivery_delayed",
        setting: "database",
        detail,
      });
      return;
    case "queue_full":
      log.warn({
        event: "auth.reset",
        state: "degraded",
        reason: "unexpected_failure",
        action: "none",
        impact: "application_degraded",
        setting: "authentication",
        detail,
      });
      return;
    case "dropped_at_shutdown":
      log.info({ event: "auth.reset", state: "stopping", reason: "shutdown_requested", detail });
      return;
    default:
      word satisfies never;
  }
}

/** Whether the account went, or took another address or password, while its request was being dealt with. */
function accountMoved(error: unknown): boolean {
  return error instanceof AppError
    && (error.code === "address_changed" || error.code === "password_changed" || error.code === "user_not_found");
}

/**
 * The send stage's work on one account. How many run at once, and that an
 * account has one turn at a time, is the pipeline's to see to.
 *
 * Record the intent, act, then mark it done: the link is written before its
 * mail is sent, so a mail that arrives carries a link that works however the
 * process ends. Until the mail server has taken the mail the link lasts the
 * short lifetime and counts for nothing. `issueAndSend` sends first instead,
 * because an administrator's link replaces the one before it; this one never
 * does, or a stranger asking again could retire the link its owner already
 * has (ADR-0055 §2, §4). `persistSetupToken` and `settleResetToken` have the
 * last word on that, each under the per-user lock.
 *
 * The pauses are the sender's own memory, by account; a restart forgets them.
 */
export function createPasswordResetSender(options: PasswordResetSenderOptions = {}): PasswordResetSender {
  const { mailer, clock = steadyClock } = options;
  const pausedUntil = new Map<string, number>();

  function isPaused(userId: string): boolean {
    const at = clock.now();
    for (const [id, until] of pausedUntil) {
      if (until <= at) pausedUntil.delete(id);
    }
    return pausedUntil.has(userId);
  }

  async function send(
    recipient: AddressedRecipient,
    mail: ReturnType<typeof renderResetMail>,
  ): Promise<"accepted" | "failed" | "unknown"> {
    const delivery = await sendWithinLimit(clock, recipient.email, mail, mailer);
    if (delivery === CUT_OFF) return "unknown";
    if (!delivery.maybeDelivered) return "failed";
    return delivery.sentAt ? "accepted" : "unknown";
  }

  async function dealWith(accountId: string): Promise<PasswordResetOutcome> {
    const recipient = await databaseStep(clock, readEligible(accountId));
    if (!recipient) return "not_eligible";

    if (isPaused(recipient.id)) return "send_paused";
    const links = await databaseStep(clock, readLinks(recipient.id));
    if (links.live) return "link_live";

    const lifetimeMs = links.recentResets < SHORT_LINKS_PER_WINDOW ? RESET_TOKEN_TTL_MS : RESET_TOKEN_REPEATED_TTL_MS;
    const minted = mintSetupToken("reset", undefined, lifetimeMs);
    const unconfirmed = { ...minted, expiresAt: new Date(minted.expiresAt.getTime() - lifetimeMs + RESET_TOKEN_TTL_MS) };
    const mail = renderResetMail({
      displayName: recipient.displayName,
      link: setupLink(minted.token),
      expiresInMs: lifetimeMs,
    });
    const written = await databaseStep(clock, persistSetupToken(recipient.id, unconfirmed, null, {
      onlyIfNoLiveLink: true,
      sentToAddressIndex: recipient.emailIndex,
      passwordChangedAt: recipient.passwordChangedAt,
      sendConfirmed: false,
    }));
    if (!written) return "link_live";

    const sent = await send(recipient, mail);
    if (sent === "failed") {
      /* First, so that it holds even if the delete below does not. */
      pausedUntil.set(recipient.id, clock.now() + FAILED_SEND_PAUSE_MS);
      await databaseStep(clock, discardUnsentResetToken(minted.tokenHash));
      return "send_failed";
    }

    try {
      const settled = await databaseStep(clock, settleResetToken(recipient.id, minted.tokenHash, {
        acceptedUntil: sent === "accepted" ? minted.expiresAt : null,
        sentToAddressIndex: recipient.emailIndex,
      }));
      if (settled === "address_changed") return "not_eligible";
      if (settled === "not_live") return "link_live";
    } catch (error) {
      if (error instanceof DatabaseSlowError) throw error;
      /* The link stays as it was written, which is what this word says. */
      return "send_unconfirmed";
    }
    return sent === "accepted" ? "sent" : "send_unconfirmed";
  }

  function outcomeOf(error: unknown): PasswordResetOutcome {
    /* Nobody is left to mail at that address, or no link is needed any more. */
    if (accountMoved(error)) return "not_eligible";
    return error instanceof DatabaseSlowError ? "database_slow" : "send_failed";
  }

  return {
    async handle(accountId) {
      const outcome = await dealWith(accountId).catch(outcomeOf);
      recordPasswordReset(outcome);
      return outcome;
    },
  };
}
