import { redirect } from "@sveltejs/kit";

/**
 * The relay's old page (#1509): the relay lives in Settings now, as the
 * `your relay` tab of the Mail card, so this address only redirects there.
 * A `?sender=` from a check email sent by an older server is dropped: the
 * check's link has its own landing now (#2077, ./checked), and Settings says
 * nothing about a check.
 */
export function load() {
  redirect(308, "/settings#mail");
}
