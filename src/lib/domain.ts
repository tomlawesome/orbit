/*
 * The five shipped glyphs (home..calendar) plus the seven asterisms #867
 * ratified — hook, kite, ladle, cross, bow, wedge, belt — twelve marks, the
 * cap. The shipped five never change meaning; the seven are assigned to a
 * user-named section on arrival and may be swapped from the Sections card.
 * The frontend's own figure table (web/src/lib/marks.js) draws these by the
 * same ids — keep the two lists in the same order if either ever changes.
 */
export const sectionIcons = [
  "home", "vehicle", "device", "service", "calendar",
  "hook", "kite", "ladle", "cross", "bow", "wedge", "belt",
] as const;
export type SectionIcon = (typeof sectionIcons)[number];
/*
 * Four shipped plus eight of the household's own. The marks (eleven distinct) and
 * the home key's one line are sized for it; raising it is a sky-design change (#1391).
 */
export const MAX_SECTIONS_PER_HOUSEHOLD = 12;
export const sectionAccents = ["sage", "blue", "sand", "plum", "coral"] as const;
export type SectionAccent = (typeof sectionAccents)[number];
/** The colours a member may give a section (#1466); web/src/lib/option-colour.js SECTION_COLOURS, in step. */
export const sectionColours = ["home", "vehicles", "devices", "services"] as const;
export type SectionColour = (typeof sectionColours)[number];

export interface HouseholdSection {
  id: string;
  name: string;
  icon: SectionIcon;
  accent: SectionAccent;
  /** #1466: the member's pick; null or absent follows the mark. */
  colour?: SectionColour | null;
  visible: boolean;
}

export const defaultSections: HouseholdSection[] = [
  { id: "home", name: "Home", icon: "home", accent: "sage", visible: true },
  { id: "vehicle", name: "Vehicles", icon: "vehicle", accent: "blue", visible: true },
  { id: "device", name: "Devices", icon: "device", accent: "sand", visible: true },
  { id: "service", name: "Services", icon: "service", accent: "plum", visible: true },
];

export const itemStatuses = ["active", "expired", "cancelled", "archived"] as const;
export type ItemStatus = (typeof itemStatuses)[number];
/**
 * The three kinds of dated event an item can carry (#1005). `expiry` is the
 * one-off: it never recurs, a completion never takes a next date, and once its
 * day is past nothing is owed, so it is never counted as overdue.
 */
export const scheduleKinds = ["renewal", "service", "expiry"] as const;
export type ScheduleKind = (typeof scheduleKinds)[number];

/**
 * The bounds on what an item may hold (#1333), named once. The command
 * schema, the archive import, reviewed intake and the document suggestions
 * all build from these, so an item one door lets in is never one another
 * refuses on the way out.
 */
export const TITLE_MAX = 100;
export const SUBTYPE_MAX = 80;
export const PROVIDER_MAX = 100;
export const REFERENCE_MAX = 80;
/** An item's notes. */
export const NOTES_MAX = 2_000;
/** The notes on one entry of an item's history, or on a completion. */
export const ACTIVITY_NOTES_MAX = 1_000;
/** A cost in pence: a million pounds. */
export const COST_MINOR_MAX = 100_000_000;
/** A repeat is "every N months", at most ten years. */
export const RECURRENCE_MAX = 120;
/** The model's own ceiling on reminders per item. */
export const REMINDER_MAX = 8;
/** The model's own ceiling on how far ahead a reminder may be. */
export const REMINDER_DAYS_MAX = 365;

export interface HomeItem {
  id: string;
  sectionId: string;
  title: string;
  subtype?: string;
  provider?: string;
  reference?: string;
  costMinor?: number;
  currency: string;
  dueDate?: string;
  scheduleKind?: ScheduleKind;
  recurrenceMonths?: number;
  reminderDays?: number[];
  snoozedUntil?: string;
  notes?: string;
  /** #1463: null is "not set" (items from before the field, imports). */
  importance?: "low" | "normal" | "high" | null;
  status: ItemStatus;
  version?: number;
  updatedAt?: string;
}
