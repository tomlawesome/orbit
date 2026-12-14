/*
 * #2077: where the check link's route (GET /api/settings/mail-relay/verify)
 * sends a signed-in member. The landing's path is the test author's decision
 * (the spec leaves it open): /settings/mail/checked.
 *
 *   checked:    /settings/mail/checked?id=<the checked row's id>&released=<n>
 *   not valid:  /settings/mail/checked          (no query at all, for every reason)
 */
export const LANDING_PATH = "/settings/mail/checked";

/** The not-valid redirect, byte for byte: the same for every invalid kind. */
export const NOT_VALID_LANDING = LANDING_PATH;

/** Any checked landing, whichever row and count. */
export const CHECKED_LANDING = /^\/settings\/mail\/checked\?id=[0-9A-Za-z-]+&released=\d+$/u;

/** The checked landing for one row and the number of held messages the check released. */
export const checkedLanding = (id: string, released = 0) => `${LANDING_PATH}?id=${encodeURIComponent(id)}&released=${released}`;
