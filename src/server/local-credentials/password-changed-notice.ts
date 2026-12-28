/**
 * TELLING AN ACCOUNT THAT A LINK REPLACED ITS PASSWORD (#2172, ADR-0055 §8).
 *
 * Best effort: by the time this runs the password is changed and the answer
 * has been given, so nothing here can alter either. It is tried once.
 */

import { log, operationalDetail } from "@/lib/logger";
import { wayBackFor } from "@/server/local-credentials";
import { renderPasswordChangedMail } from "@/server/local-credentials/mail";
import { CUT_OFF, databaseStep, sendWithinLimit, steadyClock } from "@/server/local-credentials/reset-request";
import { readRecipient } from "@/server/local-credentials/setup-mail";

/** Whether the mail server took the notice. */
async function sendNotice(userId: string): Promise<boolean> {
  const [{ recipient }, wayBack] = await databaseStep(
    steadyClock,
    Promise.all([readRecipient(userId), wayBackFor(userId)]),
  );
  if (!recipient.email || !wayBack) return false;
  const mail = renderPasswordChangedMail({
    displayName: recipient.displayName,
    appUrl: process.env.APP_URL,
    wayBack,
  });
  const delivery = await sendWithinLimit(
    steadyClock,
    recipient.email,
    { ...mail, what: "a password change notice" },
  );
  return delivery !== CUT_OFF && delivery.sentAt !== null;
}

/**
 * Starts the notice once the caller has answered, and returns at once. It ends
 * by itself: five seconds at most to read the account and a minute at most to
 * send, after which the connection is closed.
 *
 * Shutdown does not wait for it. A notice in progress when Orbit stops is lost,
 * is not tried again and may leave no line in the log; the new password stands.
 */
export function announcePasswordChange(userId: string): void {
  setImmediate(() => {
    void sendNotice(userId).catch(() => false).then((sent) => {
      if (sent) return;
      /* One bounded word: never the address, the account or the provider's own
         message. It names the `mail` setting so that the logger follows it as
         a source of its own and no other sign-in failure hides it. */
      log.warn({
        event: "auth.local",
        state: "degraded",
        reason: "unexpected_failure",
        action: "check_configuration",
        impact: "none",
        setting: "mail",
        detail: operationalDetail`${"password_notice_failed"}`,
      });
    });
  });
}
