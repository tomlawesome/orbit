import { log, operationalDetailFromValidatorMessage, operationalErrorDetail } from "@/lib/logger";

/**
 * Records that the boot module, or one it needs before its first log line,
 * could not be loaded, with the error underneath when it names one: its
 * class, its code and its message. A message is otherwise kept out of the log
 * (#1288), because a driver's or a provider's can carry private text. This one
 * is Node's module loader's or our own module's, thrown before anything has
 * been connected to, and without it nobody could tell which file is broken.
 */
export function logBootNotLoaded(error: unknown): void {
  const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
  const message = cause instanceof Error ? cause.message : "";
  log.error({
    event: "application.startup",
    state: "blocked",
    reason: "unexpected_failure",
    action: "contact_operator",
    impact: "application_unavailable",
    detail: operationalDetailFromValidatorMessage(`the start-up module could not be loaded: ${operationalErrorDetail(cause)} ${message}`),
  });
}
