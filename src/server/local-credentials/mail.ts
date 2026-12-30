/**
 * THE MAILS ABOUT A LOCAL PASSWORD AND ITS ADDRESS, AND NOTHING ELSE (#911,
 * ADR-0023 §3; #2172, ADR-0055 §1 and §8).
 *
 * The link an administrator issues is emailed to the address the account is
 * registered with and is never shown to the administrator (owner ruling,
 * 2026-09-09), so this mail is the only place the link exists. Every word of
 * it lives in this file, the way `src/server/invitations/mail.ts` owns the
 * invitation's words, and for the same reason: the wording is one file's
 * diff, pinned by a unit test rather than discovered in a mailbox.
 *
 * The text part stands alone for a text-only reader; the html part is the
 * ratified card (#1648, round 4), saying the same things.
 *
 * Nothing here reaches a database, a clock or the environment: it is a pure
 * function of what it is handed.
 */

import { firstName, formatInvitationDate, hostOf, householdLine, isMailLink, renderMail } from "@/server/invitations/mail";
import { formatApprovalMoment } from "@/server/sign-in-approvals/mail";
import type { IssuedSetupTokenPurpose, WayBack } from "@/server/local-credentials";

export interface SetupMailContext {
  /** The recipient's chosen display name; only its first word is used. */
  displayName: string;
  /** The registered address, as it appears in the mail's own "sent to" line. */
  email: string;
  /** One absolute link, built from the instance's public base URL. */
  link: string;
  expiresAt: Date;
  /** `setup` is a first password; `recovery` is a forgotten one. A `reset` has its own mail. */
  purpose: IssuedSetupTokenPurpose;
}

export interface SetupMail {
  subject: string;
  text: string;
  html: string;
}

/** Two digits, so a time reads 09:05 rather than 9:5. */
function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * When the link lapses, in UTC.
 *
 * A setup link lives whole days, so a date says everything a reader needs. A
 * recovery link lives five minutes, where a bare date would read as "good
 * until today" and mislead, so that one carries the time as well.
 */
export function formatSetupExpiry(when: Date, purpose: IssuedSetupTokenPurpose): string {
  const date = formatInvitationDate(when);
  if (purpose !== "recovery") return date;
  return `${date} at ${pad(when.getUTCHours())}:${pad(when.getUTCMinutes())} UTC`;
}

/**
 * The whole mail, from the five things it is allowed to know.
 *
 * It names no administrator and no other account: an administrator's own
 * name is not this reader's business, and the address this went to is the
 * only address it mentions. The typography is deliberately plain ASCII —
 * hyphens, straight quotes, hard wraps at a readable width — because that is
 * what survives every client.
 */
export function renderSetupMail(context: SetupMailContext): SetupMail {
  const given = firstName(context.displayName);
  const host = hostOf(context.link);
  const expires = formatSetupExpiry(context.expiresAt, context.purpose);
  const recovery = context.purpose === "recovery";

  const subject = recovery ? "Reset your Orbit password" : "Set your Orbit password";

  const text = [
    `Hello ${given},`,
    "",
    ...(recovery
      ? [
        "An administrator has sent you a new link for your Orbit account at",
        `${host}. Choose a new password and you are back in:`,
      ]
      : [
        `An administrator has created an Orbit account for you at ${host}.`,
        "Choose a password and you are in:",
      ]),
    "",
    `  ${context.link}`,
    "",
    `Sent to ${context.email}. Good until ${expires}.`,
    "The link works once. If it lapses, ask your administrator for another.",
    "Not expecting this? There is nothing to do - the link simply lapses.",
    "",
    `Orbit at ${host}, run by a household, not a company.`,
    "",
  ].join("\n");

  /* The card (#1648). The html shows the expiry with its time, as the
     ratified mock-up does; the text keeps its date for a setup link. */
  const when = formatApprovalMoment(context.expiresAt);
  return renderMail({
    subject,
    preheader: recovery ? "Choose a new password and you’re back in." : "Choose a password and you’re in.",
    headline: subject,
    body: [
      `Hello ${given},`,
      recovery
        ? `An administrator has sent you a new link for your Orbit account at ${host}. Choose a new password and you’re back in.`
        : `An administrator has created an Orbit account for you at ${host}. Choose a password and you’re in.`,
    ],
    /* A link that is not a usable address is left off the card rather than
       thrown at the sender; the text part still carries what it was given. */
    ...(isMailLink(context.link) ? { button: { label: recovery ? "choose a new password" : "choose a password", href: context.link } } : {}),
    facts: [
      { label: "sent to", value: context.email },
      { label: "good until", value: when },
    ],
    footer: [
      "The button works once. If it lapses, ask your administrator for another.",
      "Not expecting this? There’s nothing to do — the link simply lapses.",
      householdLine(host),
    ],
    text,
  });
}

export interface AddressChangedMailContext {
  /** The recipient's chosen display name; only its first word is used. */
  displayName: string;
  /** The instance's own `APP_URL`, for the host line; unreadable leaves it out. */
  appUrl?: string;
}

/**
 * The notice to the OLD address when an administrator changes the account's
 * address (#1869). It says that it happened and whom to tell; it never names
 * the new address, so a mailbox that is no longer the member's learns nothing
 * about where the account went.
 */
export function renderAddressChangedMail(context: AddressChangedMailContext): SetupMail {
  const given = firstName(context.displayName);
  const host = hostOf(context.appUrl ?? "");
  const where = host ? ` at ${host}` : "";
  const subject = "Your Orbit email address was changed";
  const lines = [
    `An administrator has changed the email address on your Orbit account${where}.`,
    "This address will no longer be used for the account.",
  ];
  const unexpected = "Not expecting this? Tell your administrator.";

  const text = [`Hello ${given},`, "", ...lines, "", unexpected, "", householdLine(host), ""].join("\n");
  return renderMail({
    subject,
    preheader: "An administrator changed the address on your account.",
    headline: subject,
    body: [`Hello ${given},`, ...lines],
    footer: [unexpected, householdLine(host)],
    text,
  });
}

export interface ResetMailContext {
  /** The recipient's chosen display name; only its first word is used. */
  displayName: string;
  /** One absolute link, built from the instance's public base URL. */
  link: string;
  /** How long the link works from now: 20 minutes, or 4 hours after repeated requests (ADR-0055 §4). */
  expiresInMs: number;
}

/** A lifetime in words: whole hours as hours, anything else as whole minutes. */
function lifetimeWords(milliseconds: number): string {
  const minutes = Math.floor(milliseconds / 60_000);
  const [count, unit] = minutes >= 60 && minutes % 60 === 0 ? [minutes / 60, "hour"] : [minutes, "minute"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/**
 * The mail a forgotten-password request sends (#2172, ADR-0055 §1). Anybody who
 * types the address can cause it, so it says so, and it speaks for nobody
 * else: no administrator sent it.
 */
export function renderResetMail(context: ResetMailContext): SetupMail {
  const given = firstName(context.displayName);
  const host = hostOf(context.link);
  const subject = "Reset your Orbit password";
  const asked = [
    "Somebody asked to reset your Orbit password, most likely you. Choose a new",
    "one and you are back in.",
  ];
  const lasts = `The link works once, and for ${lifetimeWords(context.expiresInMs)} only.`;
  const unasked = "Not you? There is nothing to do - your password stays as it is.";

  const text = [
    `Hello ${given},`,
    "",
    ...asked,
    "",
    `  ${context.link}`,
    "",
    lasts,
    "",
    unasked,
    "",
    householdLine(host),
    "",
  ].join("\n");

  return renderMail({
    subject,
    preheader: "Here is your link to choose a new password.",
    headline: subject,
    body: [`Hello ${given},`, asked.join(" ")],
    ...(isMailLink(context.link) ? { button: { label: "choose a new password", href: context.link } } : {}),
    footer: [lasts, unasked, householdLine(host)],
    text,
  });
}

export interface PasswordChangedMailContext {
  /** The recipient's chosen display name; only its first word is used. */
  displayName: string;
  /** The instance's own `APP_URL`, for the host line; unreadable leaves it out. */
  appUrl?: string;
  /** Which way back works for this account (`wayBackFor`). */
  wayBack: WayBack;
}

/** What the notice tells somebody to do whose password was changed by another (ADR-0055 §8). */
const WAY_BACK_LINES: Record<WayBack, string[]> = {
  sign_in_page: [
    "Was that not you? Reset your password from the sign-in page now, then tell",
    "your administrator.",
  ],
  another_administrator: ["Was that not you? Ask another administrator for a new link now."],
  server: ["Was that not you? Make a recovery link on the server now."],
};

/**
 * The notice that a link replaced an account's password (#2172, ADR-0055 §8).
 * It says what happened and what to do if it was somebody else, and holds no
 * link at all: a notice must never be a way to set a password.
 */
export function renderPasswordChangedMail(context: PasswordChangedMailContext): SetupMail {
  const given = firstName(context.displayName);
  const host = hostOf(context.appUrl ?? "");
  const where = host ? ` at ${host}` : "";
  const subject = "Your Orbit password was changed";
  const changed = `Your Orbit password${where} has just been changed.`;
  const signedOut = [
    "The device that changed it is still signed in. Every other one has been",
    "signed out.",
  ];
  const unexpected = WAY_BACK_LINES[context.wayBack];

  const text = [
    `Hello ${given},`, "", changed, "", ...signedOut, "", ...unexpected, "", householdLine(host), "",
  ].join("\n");
  return renderMail({
    subject,
    preheader: "If that was you, there is nothing to do.",
    headline: subject,
    body: [`Hello ${given},`, changed, signedOut.join(" ")],
    footer: [unexpected.join(" "), householdLine(host)],
    text,
  });
}
