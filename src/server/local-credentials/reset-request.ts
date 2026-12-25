/**
 * ONE ACCOUNT'S TURN TO BE MAILED A RESET LINK (#2172, ADR-0053 §2 to §4, §7, §9).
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
  mintSetupToken,
  persistSetupToken,
  RESET_TOKEN_REPEATED_TTL_MS,
  RESET_TOKEN_TTL_MS,
} from "@/server/local-credentials";
import { renderResetMail } from "@/server/local-credentials/mail";
import { readRecipient, setupLink, type SetupMailer } from "@/server/local-credentials/setup-mail";

export type PasswordResetOutcome =
  | "sent"
  | "link_live"
  | "not_eligible"
  | "send_failed"
  | "send_paused"
  | "database_slow"
  /** Orbit is stopping and nothing was sent; the pipeline logs this one, once for everything it drops. */
  | "dropped_at_shutdown";

/** Every word `auth.reset` may carry: a turn's outcomes, and what the intake says of its own. */
export type PasswordResetWord = PasswordResetOutcome | "queue_full" | "mail_not_configured";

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
  /**
   * For shutdown. Starts no further mail, and has each turn whose mail is on
   * its way write its row now instead of waiting for the send. `dropped` says
   * whether a turn ended with no mail; `written` settles once those rows are
   * dealt with, and never rejects.
   */
  cutShort(): { dropped: boolean; written: Promise<void> };
}

/** ADR-0053 §2: the longest wait for one database step. */
export const DATABASE_STEP_LIMIT_MS = 5_000;
/** ADR-0053 §2: the longest wait for one send, from start to finish. */
const SEND_LIMIT_MS = 60_000;
/** ADR-0053 §2: how long an account is left alone after a send that came to nothing. */
const FAILED_SEND_PAUSE_MS = 60_000;
/** ADR-0053 §4: this many short links in the window, then the longer ones. */
const SHORT_LINKS_PER_WINDOW = 3;
const LINK_WINDOW_MS = 24 * 60 * 60 * 1000;

type AddressedRecipient = Awaited<ReturnType<typeof readRecipient>>["recipient"] & { email: string };

/** Who may be mailed a reset link; null for everybody else. The whole rule is here (ADR-0053 §2, §7). */
function eligibleRecipient(
  { recipient, hasCredential, disabledAt }: Awaited<ReturnType<typeof readRecipient>>,
): AddressedRecipient | null {
  if (disabledAt || !hasCredential || !recipient.email) return null;
  return { ...recipient, email: recipient.email };
}

/** Whether any link of this account is live, whatever its purpose, and how many resets the window holds. */
async function readLinks(userId: string): Promise<{ live: boolean; recentResets: number }> {
  const at = new Date();
  const windowStart = new Date(at.getTime() - LINK_WINDOW_MS);
  const isLive = and(isNull(credentialSetupTokens.consumedAt), gt(credentialSetupTokens.expiresAt, at));
  const isRecentReset = and(
    eq(credentialSetupTokens.purpose, "reset"),
    gt(credentialSetupTokens.createdAt, windowStart),
  );
  const rows = await getDb()
    .select({
      purpose: credentialSetupTokens.purpose,
      createdAt: credentialSetupTokens.createdAt,
      expiresAt: credentialSetupTokens.expiresAt,
      consumedAt: credentialSetupTokens.consumedAt,
    })
    .from(credentialSetupTokens)
    .where(and(eq(credentialSetupTokens.userId, userId), or(isLive, isRecentReset)));
  return {
    live: rows.some((row) => !row.consumedAt && row.expiresAt > at),
    recentResets: rows.filter((row) => row.purpose === "reset" && row.createdAt > windowStart).length,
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
async function databaseStep<T>(clock: ResetClock, step: Promise<T>): Promise<T> {
  const answer = await waitAtMost(clock, DATABASE_STEP_LIMIT_MS, step).result;
  if (answer === CUT_OFF) throw new DatabaseSlowError();
  return answer;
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

/** Whether the account went, or took another address, while its request was being dealt with. */
function accountMoved(error: unknown): boolean {
  return error instanceof AppError && (error.code === "address_changed" || error.code === "user_not_found");
}

/** One account being dealt with. */
interface Turn {
  /** Set from the moment its mail starts: stops waiting for the send, so that the row is written. */
  cutSend?: () => void;
  ended: Promise<PasswordResetOutcome>;
}

/**
 * The send stage's work on one account. How many run at once, and that an
 * account has one turn at a time, is the pipeline's to see to.
 *
 * Send first, write second, as `issueAndSend` does (#1151 A1-S1), but a live
 * link is never replaced: a stranger asking again must not be able to retire
 * the link its owner already has (ADR-0053 §4). `persistSetupToken` has the
 * last word on that under its per-user lock, so a link an administrator writes
 * while this mail is on its way stays the live one.
 *
 * The pauses are the sender's own memory, by account; a restart forgets them.
 */
export function createPasswordResetSender(options: PasswordResetSenderOptions = {}): PasswordResetSender {
  const { mailer, clock = steadyClock } = options;
  const pausedUntil = new Map<string, number>();
  const turns = new Set<Turn>();
  let stopping = false;

  function isPaused(userId: string): boolean {
    const at = clock.now();
    for (const [id, until] of pausedUntil) {
      if (until <= at) pausedUntil.delete(id);
    }
    return pausedUntil.has(userId);
  }

  function pause(userId: string): void {
    pausedUntil.set(userId, clock.now() + FAILED_SEND_PAUSE_MS);
  }

  async function dealWith(accountId: string, turn: Turn): Promise<PasswordResetOutcome> {
    const recipient = eligibleRecipient(await databaseStep(clock, readRecipient(accountId)));
    if (!recipient) return "not_eligible";

    if (isPaused(recipient.id)) return "send_paused";
    const links = await databaseStep(clock, readLinks(recipient.id));
    if (links.live) return "link_live";
    if (stopping) return "dropped_at_shutdown";

    const lifetimeMs = links.recentResets < SHORT_LINKS_PER_WINDOW ? RESET_TOKEN_TTL_MS : RESET_TOKEN_REPEATED_TTL_MS;
    const minted = mintSetupToken("reset", undefined, lifetimeMs);
    const send = waitAtMost(clock, SEND_LIMIT_MS, sendBoundedMail(
      recipient.email,
      renderResetMail({
        displayName: recipient.displayName,
        link: setupLink(minted.token),
        expiresInMs: lifetimeMs,
      }),
      mailer,
    ));
    turn.cutSend = send.cut;
    const delivery = await send.result;
    /* A send cut off may still arrive, so its link must work: the row is written. */
    if (delivery !== CUT_OFF && !delivery.maybeDelivered) {
      pause(recipient.id);
      return "send_failed";
    }

    try {
      const written = await databaseStep(clock, persistSetupToken(recipient.id, minted, null, {
        onlyIfNoLiveLink: true,
        sentToAddressIndex: recipient.emailIndex,
      }));
      return written ? "sent" : "link_live";
    } catch (error) {
      /* The mail went and no row says so. Without the pause, every further
         request would send this account another mail whose link never works. */
      if (!accountMoved(error)) pause(recipient.id);
      throw error;
    }
  }

  function outcomeOf(error: unknown, turn: Turn): PasswordResetOutcome {
    /* Nobody is left to mail at that address, and a link already mailed to it
       never works. */
    if (accountMoved(error)) return "not_eligible";
    if (stopping && !turn.cutSend) return "dropped_at_shutdown";
    return error instanceof DatabaseSlowError ? "database_slow" : "send_failed";
  }

  return {
    async handle(accountId) {
      const turn = {} as Turn;
      turn.ended = dealWith(accountId, turn).catch((error: unknown) => outcomeOf(error, turn));
      turns.add(turn);
      const outcome = await turn.ended;
      turns.delete(turn);
      if (outcome !== "dropped_at_shutdown") recordPasswordReset(outcome);
      return outcome;
    },
    cutShort() {
      stopping = true;
      const mailing = [...turns].filter((turn) => turn.cutSend);
      for (const turn of mailing) turn.cutSend?.();
      return {
        dropped: turns.size > mailing.length,
        written: Promise.all(mailing.map((turn) => turn.ended)).then(() => {}),
      };
    },
  };
}
