import { z } from "zod";
import { MAX_SECTIONS_PER_HOUSEHOLD, sectionAccents, sectionIcons } from "./domain";

export const textSizes = ["standard", "comfortable", "large", "extra-large"] as const;
export type TextSize = (typeof textSizes)[number];

/** THE THEME ROSTER, owned here (#1331): every pack the product offers, each
 *  with its dark/light flag. Token values for each pack live in
 *  web/src/lib/packs.css; the browser keeps a table of the same five in
 *  web/src/lib/theme.js (titles, colours, tour and sun choices), and
 *  tests/unit/theme-roster-parity.test.mjs fails if the two disagree. Atlas
 *  was here until #865 removed it along with its tokens. */
const themePackFlags = {
  starchart: { dark: true },
  afterdark: { dark: true },
  clouds: { dark: false },
  dawn: { dark: false },
  retrograde: { dark: true },
} as const;

export const themePacks = ["starchart", "afterdark", "clouds", "dawn", "retrograde"] as const;
export type ThemePack = (typeof themePacks)[number];

/** True for a dark pack, false for a light one (or an id that is no pack). */
export function themePackIsDark(id: string): boolean {
  return (themePacks as readonly string[]).includes(id) && themePackFlags[id as ThemePack].dark;
}

/** After dark is the default everywhere (owner, 2026-09-06, #865): a stored
 *  preference or session value naming a theme outside `themePacks` — a
 *  removed pack, atlas being the first, or anything else — resolves here. */
export const DEFAULT_THEME_PACK: ThemePack = "afterdark";

export const themePackInfo: Record<ThemePack, { name: string; description: string; swatches: readonly [string, string, string] }> = {
  starchart: { name: "Star-chart", description: "Deep indigo sky, warm gold wayfinding", swatches: ["#060b1c", "#d8b45a", "#4ade80"] },
  afterdark: { name: "After Dark", description: "Near-black, cool electric blue", swatches: ["#05070d", "#7dd3fc", "#4ade80"] },
  clouds: { name: "Clouds", description: "Cool white of a cloud crest, clear sky blue", swatches: ["#eef2f9", "#1f7ac2", "#178a4c"] },
  dawn: { name: "Dawn", description: "Cool paper white, clear sky blue", swatches: ["#eef1f6", "#1f7ac2", "#178a4c"] },
  retrograde: { name: "Retrograde", description: "Eighties night, hot magenta and cyan", swatches: ["#080a14", "#ff4fd8", "#3ef2a0"] },
};

/**
 * A theme id stored somewhere this schema does not gate — today, only
 * `userPreferences.themeId` read back by `readSession` (#865) — made safe to
 * hand to a client: itself when it is still a valid pack, the default
 * otherwise. An upgraded instance holding a stale value (atlas, or the
 * column's own pre-#325 default) is not broken by it.
 */
export function themePackOrDefault(id: string | null | undefined): ThemePack {
  return (themePacks as readonly string[]).includes(id ?? "") ? (id as ThemePack) : DEFAULT_THEME_PACK;
}

/**
 * Maps a legacy (pre-#325) colourway id + display mode to the nearest of
 * the current v19 theme packs. Documented mapping:
 *  - "after-dark"               -> afterdark  (name match, cool accent, dark)
 *  - "coast"   + light/system   -> dawn        (cool blue accent, light)
 *  - "coast"   + dark           -> afterdark   (cool blue accent, dark)
 *  - "verdant" (either mode)    -> starchart   (warm accent; atlas, the
 *                                  light-mode nearest match, left the
 *                                  roster at #865)
 *  - "ember"   (either mode)    -> starchart   (warm accent, same reason)
 *  - "berry"   + light/system   -> dawn        (cool-leaning accent, light)
 *  - "berry"   + dark           -> afterdark   (cool-leaning accent, dark)
 *  - anything unrecognised      -> afterdark   (the default pack, #865)
 */
export function legacyToThemePack(colourway: string, mode: string): ThemePack {
  const dark = mode === "dark";
  switch (colourway) {
    case "after-dark":
      return "afterdark";
    case "coast":
      return dark ? "afterdark" : "dawn";
    case "verdant":
      return "starchart";
    case "ember":
      return "starchart";
    case "berry":
      return dark ? "afterdark" : "dawn";
    default:
      return DEFAULT_THEME_PACK;
  }
}

export const DEFAULT_LABEL_DAYS = 30;

/** #1462: what sets a planet's distance from the sun. */
export const skyDrivers = ["due", "warning"] as const;
export type SkyDriver = (typeof skyDrivers)[number];

/** #1463: what a planet's size shows. */
export const planetSizes = ["cost", "importance"] as const;
export type PlanetSize = (typeof planetSizes)[number];

export const themePreferenceSchema = z.object({
  theme: z.enum(themePacks),
  textSize: z.enum(textSizes).default("comfortable"),
  emailNotifications: z.boolean().default(true),
  pushNotifications: z.boolean().default(true),
  /** #1461: a planet shows its name when due within this many days; 365 is every name, 0 none. */
  labelDays: z.number().int().min(0).max(365).default(DEFAULT_LABEL_DAYS),
  /** #1462: planets sit by the due date or the user's warning date; the due date unless chosen. */
  skyDriver: z.enum(skyDrivers).default("due"),
  /** #1463: planet size shows the cost or the importance; the cost unless chosen. */
  planetSize: z.enum(planetSizes).default("cost"),
  /** #1463: "not now" on the one-time importance pass; for good, on every device. */
  importanceOfferDismissed: z.boolean().default(false),
  /** #1508: when an administrator dismissed the "No recovery bundle exported" line, as an ISO time. */
  recoveryBundleWarningDismissedAt: z.iso.datetime().optional(),
});

export type ThemePreference = z.infer<typeof themePreferenceSchema>;

/**
 * What a preferences PUT may carry (#1738 A-S1, W-S2): the theme, and any
 * other setting it means to change. A setting left out has no value here --
 * not its default -- so the route writes only what the request names and
 * every other stored setting stays as it was.
 */
export const themePreferenceUpdateSchema = z.object({
  theme: z.enum(themePacks),
  textSize: z.enum(textSizes).optional(),
  emailNotifications: z.boolean().optional(),
  pushNotifications: z.boolean().optional(),
  labelDays: z.number().int().min(0).max(365).optional(),
  skyDriver: z.enum(skyDrivers).optional(),
  planetSize: z.enum(planetSizes).optional(),
  importanceOfferDismissed: z.boolean().optional(),
  recoveryBundleWarningDismissedAt: z.iso.datetime().optional(),
});

/**
 * The reader's own reminder timing (#468, settings §13). Two offsets, both in
 * days before the date: the first warning is the far one, the final warning
 * the near one, so the final must always be the smaller number — a pair that
 * crossed over would mean an item's last word arrived before its first.
 *
 * The bounds mirror the reminder offsets an item already accepts
 * (workspace.ts: 0-365 days) and the CHECK constraints on user_preferences,
 * so an out-of-range pair is refused by the schema, by the route, and by the
 * database rather than by any one of them alone.
 */
export const DEFAULT_FIRST_WARNING_DAYS = 14;
export const DEFAULT_FINAL_WARNING_DAYS = 3;

export const reminderPreferenceSchema = z.object({
  emailEnabled: z.boolean(),
  firstWarningDays: z.number().int().min(1).max(365),
  finalWarningDays: z.number().int().min(0).max(365),
}).superRefine((preference, context) => {
  if (preference.finalWarningDays >= preference.firstWarningDays) {
    context.addIssue({
      code: "custom",
      path: ["finalWarningDays"],
      message: "The final warning must be closer to the date than the first warning",
    });
  }
});

export type ReminderPreference = z.infer<typeof reminderPreferenceSchema>;

/** One warning: how many days before the date it fires, and which channels it may use. */
export interface ReminderOffset {
  daysBefore: number;
  emailEnabled: boolean;
  pushEnabled: boolean;
}

/**
 * Both channels, on (#1151 A4-Q5): what an offset gets when nothing --
 * neither an item's own reminder rule nor a stored column -- says otherwise.
 * Shared by `effectiveReminderOffsets`'s fallback pair below and
 * `notification-worker.ts`'s own candidate offsets, which used to each carry
 * their own copy of this same default.
 */
export const DEFAULT_ENABLED_CHANNELS: { emailEnabled: true; pushEnabled: true } = {
  emailEnabled: true,
  pushEnabled: true,
};

/** The recipient's own stored pair, as read from `user_preferences` (#468). */
export interface RecipientWarningDays {
  firstWarningDays: number | null;
  finalWarningDays: number | null;
}

/**
 * A stored offset that is missing, fractional, or outside the range the
 * settings screen and the CHECK constraints allow falls back to the
 * documented default for its own slot rather than scheduling a date nobody
 * asked for. Unreachable through the route or the database today; this is the
 * behaviour if a row ever arrives by another path.
 */
export function warningDaysOrDefault(stored: number | null, fallback: number, floor: number): number {
  if (stored === null || !Number.isInteger(stored) || stored < floor || stored > 365) return fallback;
  return stored;
}

/**
 * The offsets a single recipient's reminders for one item actually fire at
 * (#479). Pure and dependency-free by design (#487): it is the one truth
 * the dispatch worker (src/server/notification-worker.ts, which re-exports
 * this exact function) computes reminder timing from, and it lives somewhere
 * a browser bundle can import safely.
 *
 * Precedence, as scoped in #479: an item that carries its own reminder
 * rules keeps them exactly: the reader set those per item, and the settings
 * screen never claimed to overrule them. The user-level pair is the default
 * for every item that says nothing.
 *
 * The pair is per recipient, not per household: two people in one household
 * therefore each hear about (or see) the same item on their own schedule.
 * Nothing here reads another user's row.
 *
 * The two warnings are returned as a set of offsets, not an ordered pair: the
 * first/final ordering is a promise the *labels* make ("14 days before closest
 * approach", then "3 days before"), and each offset is scheduled
 * independently, so a pair that somehow crossed over still raises two warnings
 * rather than none. A pair whose halves are equal is one warning, not a
 * duplicate. Both channels are open at this level because the item said
 * nothing about channels; the recipient's own toggles still gate them in
 * `enabledDeliveryChannels`.
 *
 * Sorted furthest-out first on BOTH branches (#1151 A4-F1): item rules come
 * from a plain `SELECT` with no `ORDER BY`, so returning them as-is handed
 * back whatever order the database felt like that day. A reader that then
 * calls index 0 "first" and anything else "final" (`warningFor` in
 * notification-history.ts, which is the only reason order matters here at
 * all) could label them backwards. Sorting once, at the source, is simpler
 * than asking every reader to sort for itself and safer than asking none of
 * them to.
 */
export function effectiveReminderOffsets(
  itemRules: readonly ReminderOffset[],
  recipient: RecipientWarningDays,
): ReminderOffset[] {
  if (itemRules.length) return [...itemRules].sort((left, right) => right.daysBefore - left.daysBefore);
  const first = warningDaysOrDefault(recipient.firstWarningDays, DEFAULT_FIRST_WARNING_DAYS, 1);
  const final = warningDaysOrDefault(recipient.finalWarningDays, DEFAULT_FINAL_WARNING_DAYS, 0);
  return [...new Set([first, final])]
    .sort((left, right) => right - left)
    .map((daysBefore) => ({ daysBefore, ...DEFAULT_ENABLED_CHANNELS }));
}

/**
 * The first-run tour's own record (#751, slice 1 of #477): whether the walk
 * has been taken. `null` means never seen (or seen again after "Take the
 * walk again"); any other value must be a real ISO timestamp — a client
 * cannot write a boolean, a number, or a string that only looks like a date.
 */
export const tourPreferenceSchema = z.object({
  tourSeenAt: z.union([z.iso.datetime(), z.null()]),
});

export type TourPreference = z.infer<typeof tourPreferenceSchema>;

export const sectionPreferenceSchema = z.array(z.object({
  id: z.string().min(1).max(80),
  name: z.string().max(30),
  icon: z.enum(sectionIcons),
  accent: z.enum(sectionAccents),
  visible: z.boolean(),
})).max(MAX_SECTIONS_PER_HOUSEHOLD).superRefine((sections, context) => {
  if (new Set(sections.map((section) => section.id)).size !== sections.length) {
    context.addIssue({ code: "custom", message: "Section identifiers must be unique" });
  }
});
