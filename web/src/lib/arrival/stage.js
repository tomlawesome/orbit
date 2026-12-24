/**
 * THE ARRIVAL, as logic (#410, §15 — "first-run is a launch, not a form").
 *
 * Everything the arrival decides, decided in one pure file so it can be read
 * and tested without a browser: WHICH surface an authenticated reader lands
 * on, what the create drawer may ask, what the create command looks like, and
 * how the newcomer's count reads.
 *
 * THE LAW THIS FILE SERVES (owner, 2026-08-16, sealed): "the first-run screen
 * doesn't get its own page — it sits ON TOP of the login screen". So there is
 * no /first-run and no /welcome: the front door is one surface with stages,
 * and this is the switch. See Arrival.svelte for the surfaces themselves.
 */

/**
 * @typedef {object} VisibleHousehold
 * @property {string} id
 * @property {string} name
 * @property {boolean} [requested]
 * @property {Array<[number, number, number, string]>} [planets]
 */

/**
 * @typedef {object} Workspace
 * @property {object[]} [households]
 * @property {VisibleHousehold[]} [visibleHouseholds]
 */

import { uuid } from "../uuid.js";
import { CURRENCY_FAVOURITES, REGION_CURRENCIES, ZONE_FAVOURITES, zoneLabel } from "../pick-lists.js";

/** The reader is signed out, or we have not asked yet: the door is the door. */
export const DOOR = "door";
/** Asked, not answered. The dawn is up and the login chrome is held back, so
 *  a reader who is already through the door never sees it flash past. */
export const ASKING = "asking";
/** Zero households: the newcomer's arrival — one climb, the labelled sky and
 *  the question, whose "name your own system" drawer holds the three create
 *  questions (#1263). An empty instance lands here too, on a sky with nothing
 *  in it, and gets the card with the drawer already open. There is no create
 *  stage any more: the arrival flies once, and never again on /home. */
export const NEWCOMER = "newcomer";
/** A member. Home is theirs; the door hands them on to it. */
export const ONWARD = "onward";
/** An invited reader's first landing (#871): the newcomer's own climb, sky
 *  and count, and then the household the invitation named rather than a
 *  choice among any. See `isInvitedLanding` for how this is told apart from
 *  ONWARD, which the same session answers the same way ever after. */
export const INVITED = "invited";

/**
 * Which stage a signed-in reader's workspace puts them on.
 *
 * The whole decision is already in `GET /api/workspace`: `households` is what
 * this reader belongs to, and `visibleHouseholds` — populated by the server
 * only on the choose branch (§11, #453) — is every live system on the
 * instance. An instance administrator is never a newcomer, because the server
 * hands them every household as a member would see it, so they leave here
 * through ONWARD as soon as one system exists.
 * @param {Workspace | null} [workspace]
 */
export function arrivalStageOf(workspace) {
  if (!workspace) return ASKING;
  if ((workspace.households ?? []).length > 0) return ONWARD;
  /* #1263: an empty instance is a newcomer's arrival too, on an empty sky —
     the first administrator names their system in the belong card's drawer. */
  return NEWCOMER;
}

/**
 * INVITED, told apart from ONWARD (#871).
 *
 * Both carry `session.activeHouseholdId` — a member of ten years and a reader
 * who redeemed an invitation ninety seconds ago answer that question
 * identically, because #481's redemption sets it the same way ONWARD already
 * reads. `justJoined` is the whole of the difference: `GET /api/auth/session`
 * answers it on every read while the invited-landing cookie is there, which
 * `/invite/[token]/+page.server.js` set in the same response as its redirect.
 * Arrival.svelte clears that cookie with `POST /api/auth/session/landed` as
 * the welcome starts (#1326). So this can never fire for an ordinary returning
 * member, who was never issued that cookie in the first place, and for the
 * reader who was, a refresh, a bookmark or a Back afterwards lands ONWARD like
 * anyone else who belongs there. Only when that POST fails can the welcome
 * play again, until the cookie lapses after two minutes.
 *
 * Deliberately not folded into `arrivalStageOf`: that function decides off
 * `GET /api/workspace` alone, and a reader who is INVITED already has a
 * household there too (redemption grants the membership before the arrival
 * ever asks) — so the workspace read cannot tell this apart from ONWARD
 * either. The session is the only place the answer still exists to be read.
 * @param {{ activeHouseholdId?: string | null, justJoined?: boolean } | null} [session]
 */
export function isInvitedLanding(session) {
  return Boolean(session?.activeHouseholdId) && Boolean(session?.justJoined);
}

/**
 * "N SYSTEMS DISCOVERED IN THIS UNIVERSE" — the newcomer's boxless beat.
 *
 * The count is READ off the households and never written (owner: "the number
 * real"), and it is the newcomer's, not the first admin's: "a first admin
 * always signs in to zero households, so counting them here was counting
 * nothing."
 * @param {VisibleHousehold[]} [visibleHouseholds]
 */
export function discoveredCountOf(visibleHouseholds) {
  const count = (visibleHouseholds ?? []).length;
  return { count, word: count === 1 ? "system" : "systems" };
}

/**
 * THE SEALED REJECTION, and where its truth comes from.
 *
 * The sheet's error is one warm line — «"Harlow Home" already exists here —
 * ask to join it →» — and it calls that line the server's refusal. The server
 * has no instance-wide unique name to refuse on (no owner ruling asks for
 * one, and imposing one would change every existing caller of
 * `household.create`), but it does hand this exact reader the whole list of
 * systems they could ask to join instead: `visibleHouseholds`, straight out
 * of `GET /api/workspace`. So the name is checked against server-supplied
 * truth rather than against a guess, and the line can offer the road it
 * promises — the ask-to-join it names is a household this reader can really
 * ask to join.
 *
 * Case- and space-insensitive, because "harlow home" and "Harlow  Home" are
 * the same answer to the reader and the refusal has to read as one.
 * @param {string} name
 * @param {VisibleHousehold[]} [visibleHouseholds]
 */
export function collidingHouseholdOf(name, visibleHouseholds) {
  const wanted = normaliseName(name);
  if (!wanted) return null;
  return (visibleHouseholds ?? []).find((/** @type {VisibleHousehold} */ household) => normaliseName(household.name) === wanted) ?? null;
}

/** @param {string} [name] */
function normaliseName(name) {
  return String(name ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * The three questions, and only the three (§15, "first-run asks three things
 * only"). The card offers the six favourites of the shared pick-lists
 * (`$lib/pick-lists.js`, #1338), in their order, because the card is ported
 * pixel for pixel and a select's first option is what the frame shows. The
 * full lists live on the household screen, where the card says every one of
 * these answers moves to.
 *
 * `label` is what the sheet prints; `value` is what a server can act on. They
 * differ in exactly one place — an underscore in a zone reads as a space
 * (New York is shown with a space where the zone database has an underscore).
 */
export const TIME_ZONES = ZONE_FAVOURITES.map((value) => ({ value, label: zoneLabel(value) }));

export const CURRENCIES = CURRENCY_FAVOURITES;

/** The name the field will take, bounded the way the server bounds it. */
export const NAME_LIMIT = 60;

/**
 * "Read off your browser" (the sheet's own title attribute), and only when the
 * browser's answer is one of the six the card offers — otherwise the card's
 * first option stands. A reader whose zone is not on this short list changes
 * it on the household screen afterwards, which is where the sheet says every
 * one of these answers moves to.
 * @param {string | null} [detected]
 */
export function preferredTimeZone(detected) {
  /* Whenever the `some` matches, `detected` is one of TIME_ZONES' own string
     values -- not null or undefined -- but `.some` is opaque to the type
     checker, so the branch needs a cast rather than a narrowed type. */
  return TIME_ZONES.some((zone) => zone.value === detected)
    ? /** @type {string} */ (detected)
    : TIME_ZONES[0].value;
}

/**
 * The browser's currency, by its language's region, or null when the region
 * is absent or not one Orbit maps. One copy for the card and its host, so the
 * helper's claim and the chosen value cannot disagree (#1316).
 * @returns {string | null}
 */
export function browserCurrency() {
  try {
    const region = new Intl.Locale(navigator.language).region;
    if (!region) return null;
    return REGION_CURRENCIES[region] ?? null;
  } catch {
    return null;
  }
}

/** @param {string | null} [detected] */
export function preferredCurrency(detected) {
  return detected != null && CURRENCIES.includes(detected) ? detected : CURRENCIES[0];
}

/**
 * THE COMMAND (§11: any user may create a household and becomes its owner).
 *
 * `household.create` on `POST /api/workspace/commands`, which is the road the
 * sheet gives this exact case: "a second system from an empty sky uses
 * household.create down the same road". The first admin travels it too,
 * because this engine leaves no household shell behind to complete — see the
 * note on `householdCreateSchema` in src/lib/workspace.ts.
 *
 * THREE FIELDS AND NOTHING ELSE: no sections. The server applies the default
 * set (`cloneSections()`), so there is one place that decides what a new
 * system starts with, exactly as the sealed sheet requires.
 * @param {{ name?: string, timezone?: string, currency?: string }} answers
 * @param {{ uuid: () => string }} [ids]
 */
export function createSystemCommand({ name, timezone, currency }, ids = { uuid: () => uuid() }) {
  return {
    type: "household.create",
    household: {
      id: ids.uuid(),
      name: String(name ?? "").trim().slice(0, NAME_LIMIT),
      timezone,
      currency,
      onboardingComplete: true,
    },
  };
}

/**
 * The one line that survives the strip, read off the real default set rather
 * than a typed number: "4 sections to start · change them later".
 *
 * The names live on the server (src/lib/domain.ts's `defaultSections`) because
 * the server is what applies them; this is the count the card admits to, and
 * it is stated here so the sentence cannot drift from the list without
 * somebody having to edit both.
 */
export const DEFAULT_SECTIONS = ["Home", "Vehicles", "Devices", "Services"];

export function sectionNote(sections = DEFAULT_SECTIONS) {
  return `${sections.length} sections to start · change them later`;
}

export function sectionNoteTitle(sections = DEFAULT_SECTIONS) {
  return `${sections.join(", ")} are set up for you — rename, add or remove them on the household screen.`;
}

/**
 * The card's list of systems to ask to join, and the sky behind it, in ONE
 * order (the sheet: "the card's list is the same households, in the same
 * order, as words"). The sky is placed by id — `placeGalaxy` sorts them — so
 * the card sorts by id too and the two agree row for constellation.
 * @param {Record<string, { name: string, requested?: boolean }>} [galaxy]
 */
export function belongRowsOf(galaxy) {
  const systems = galaxy ?? {};
  return Object.keys(systems)
    .sort()
    .map((id) => ({ id, name: systems[id].name, requested: Boolean(systems[id].requested) }));
}

/**
 * THE WAITING NOTE (owner-decisions §23, 2026-09-20): the "waiting" word on a
 * row a reader has already asked to join is a marker, not an explanation --
 * "that is not the same as telling them what is happening". This is the
 * sentence that is: it says the request is waiting AND names who acts on it,
 * in the owner's own words ("the owner or an administrator has to approve it
 * first"). It promises nothing else -- no notification, no email, no ETA,
 * because none of those exist.
 *
 * Plain text rather than a name-bearing template: a household's own name can
 * already end in a possessive ("Mum & Dad’s"), so appending another "'s"
 * would read as broken grammar. The row it sits in already names the
 * household (`.nm`), so the generic "the household's" loses nothing.
 */
export const WAITING_APPROVAL_NOTE =
  "waiting — the household's owner or an administrator has to approve it first";
