/**
 * ONE REQUEST TO RESET A FORGOTTEN PASSWORD (#2172, ADR-0053 §2 to §4, §7, §9).
 *
 * Anybody can type any address, and the form answers before any of this runs.
 * So nothing here tells the asker anything: the outcome is one bounded word
 * for the log, which never holds an address, a user id or a token.
 */

import { and, eq, gt, isNull, or } from "drizzle-orm";
import { getDb } from "@/db";
import { credentialSetupTokens } from "@/db/schema";
import { AppError } from "@/lib/app-error";
import { log, operationalDetail } from "@/lib/logger";
import { outgoingMailReady, sendBoundedMail } from "@/server/invitations/send";
import {
  findAccountByEmail,
  mintSetupToken,
  persistSetupToken,
  RESET_TOKEN_REPEATED_TTL_MS,
  RESET_TOKEN_TTL_MS,
  type CredentialAccount,
} from "@/server/local-credentials";
import { renderResetMail } from "@/server/local-credentials/mail";
import { readRecipient, setupLink, type SetupMailer } from "@/server/local-credentials/setup-mail";

export type PasswordResetOutcome =
  | "sent"
  | "link_live"
  | "not_eligible"
  | "mail_not_configured"
  | "send_failed"
  | "send_paused";

export interface PasswordResetWorkerOptions {
  /** Supplied by tests; unset means the instance's configured SMTP transport, null means no mail. */
  mailer?: SetupMailer | null;
  /** Milliseconds on any steady clock, for the pause after a failed send and nothing else. */
  now?: () => number;
}

export interface PasswordResetWorker {
  /** Never rejects: whatever happens is one outcome and one log line. */
  handle(typedAddress: string): Promise<PasswordResetOutcome>;
}

/** ADR-0053 §2: how long an account is left alone after a send that came to nothing. */
const FAILED_SEND_PAUSE_MS = 60_000;
/** ADR-0053 §4: this many short links in the window, then the longer ones. */
const SHORT_LINKS_PER_WINDOW = 3;
const LINK_WINDOW_MS = 24 * 60 * 60 * 1000;

type AddressedRecipient = Awaited<ReturnType<typeof readRecipient>>["recipient"] & { email: string };

/** Who may be mailed a reset link; null for everybody else. The whole rule is here (ADR-0053 §2, §7). */
function eligibleRecipient(
  account: CredentialAccount,
  { recipient, hasCredential }: Awaited<ReturnType<typeof readRecipient>>,
): AddressedRecipient | null {
  if (account.disabledAt || !hasCredential || !recipient.email) return null;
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

/**
 * The one line a request leaves. The three ordinary words share a state and a
 * reason, so the logger drops a repeat whichever of them it is. The failures
 * name the `mail` setting, which the logger follows as a source of its own:
 * ordinary words in between do not make a repeated failure look new, and it is
 * said again only after the logger's cooldown.
 */
function record(outcome: PasswordResetOutcome): void {
  const detail = operationalDetail`${outcome}`;
  switch (outcome) {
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
    default:
      outcome satisfies never;
  }
}

/** Whether the account went, or took another address, while its request was being dealt with. */
function accountMoved(error: unknown): boolean {
  return error instanceof AppError && (error.code === "address_changed" || error.code === "user_not_found");
}

/**
 * Handles typed addresses for the forgotten-password form, one at a time.
 *
 * Send first, write second, as `issueAndSend` does (#1151 A1-S1), but a live
 * link is never replaced: a stranger asking again must not be able to retire
 * the link its owner already has (ADR-0053 §4). `persistSetupToken` has the
 * last word on that under its per-user lock, so a link an administrator writes
 * while this mail is on its way stays the live one.
 *
 * The pauses are the worker's own memory, by account; a restart forgets them.
 */
export function createPasswordResetWorker(options: PasswordResetWorkerOptions = {}): PasswordResetWorker {
  const { mailer, now = () => performance.now() } = options;
  const pausedUntil = new Map<string, number>();

  function isPaused(userId: string): boolean {
    const at = now();
    for (const [id, until] of pausedUntil) {
      if (until <= at) pausedUntil.delete(id);
    }
    return pausedUntil.has(userId);
  }

  function pause(userId: string): void {
    pausedUntil.set(userId, now() + FAILED_SEND_PAUSE_MS);
  }

  async function dealWith(typedAddress: string): Promise<PasswordResetOutcome> {
    if (!await outgoingMailReady(mailer)) return "mail_not_configured";

    const account = await findAccountByEmail(typedAddress);
    if (!account) return "not_eligible";
    const recipient = eligibleRecipient(account, await readRecipient(account.userId));
    if (!recipient) return "not_eligible";

    if (isPaused(recipient.id)) return "send_paused";
    const links = await readLinks(recipient.id);
    if (links.live) return "link_live";

    const lifetimeMs = links.recentResets < SHORT_LINKS_PER_WINDOW ? RESET_TOKEN_TTL_MS : RESET_TOKEN_REPEATED_TTL_MS;
    const minted = mintSetupToken("reset", undefined, lifetimeMs);
    const delivery = await sendBoundedMail(
      recipient.email,
      renderResetMail({
        displayName: recipient.displayName,
        link: setupLink(minted.token),
        expiresInMs: lifetimeMs,
      }),
      mailer,
    );
    if (!delivery.maybeDelivered) {
      pause(recipient.id);
      return "send_failed";
    }

    try {
      const written = await persistSetupToken(recipient.id, minted, null, {
        onlyIfNoLiveLink: true,
        sentToAddressIndex: recipient.emailIndex,
      });
      return written ? "sent" : "link_live";
    } catch (error) {
      /* The mail went and no row says so. Without the pause, every further
         request would send this account another mail whose link never works. */
      if (!accountMoved(error)) pause(recipient.id);
      throw error;
    }
  }

  return {
    async handle(typedAddress) {
      let outcome: PasswordResetOutcome;
      try {
        outcome = await dealWith(typedAddress);
      } catch (error) {
        /* Nobody is left to mail at that address, and a link already mailed
           to it never works. */
        outcome = accountMoved(error) ? "not_eligible" : "send_failed";
      }
      record(outcome);
      return outcome;
    },
  };
}
