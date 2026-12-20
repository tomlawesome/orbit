/**
 * The example sky under Settings > Your sky > Planets (#2078, round 8): seven
 * made-up planets, the same for every member, placed by days from today (no
 * dates, so it never ages). The preview reads no household; it feeds this list
 * to the same `dialBodiesOf` the real sky uses, with the member's own settings.
 */

/**
 * @typedef {object} ExampleItem
 * @property {string} id
 * @property {string} title
 * @property {"Home" | "Vehicles" | "Devices"} section
 * @property {number} days  due this many days from today (negative: overdue)
 * @property {number} costMinor
 * @property {string} currency
 * @property {?number} recurrenceMonths
 * @property {?("high" | "normal" | "low")} importance
 * @property {number[]} reminderDays  the item's own reminders; [] for none
 */

/** @type {ExampleItem[]} */
export const EXAMPLE_SKY = [
  { id: "i-gutter", title: "Gutter clearing", section: "Home", days: -16, costMinor: 15000, currency: "GBP", recurrenceMonths: null, importance: "high", reminderDays: [] },
  { id: "i-mot", title: "Car MOT — Volvo V60", section: "Vehicles", days: 16, costMinor: 5485, currency: "GBP", recurrenceMonths: null, importance: "high", reminderDays: [] },
  { id: "i-boiler", title: "Boiler service", section: "Home", days: 35, costMinor: 12000, currency: "GBP", recurrenceMonths: null, importance: "normal", reminderDays: [] },
  { id: "i-roof", title: "Roof replacement", section: "Home", days: 100, costMinor: 5000000, currency: "GBP", recurrenceMonths: null, importance: "high", reminderDays: [30, 60] },
  { id: "i-chimney", title: "Chimney sweep", section: "Home", days: 150, costMinor: 9000, currency: "GBP", recurrenceMonths: null, importance: "low", reminderDays: [] },
  { id: "i-smoke", title: "Smoke alarm batteries", section: "Devices", days: 195, costMinor: 1200, currency: "GBP", recurrenceMonths: 6, importance: "low", reminderDays: [] },
  { id: "i-svc", title: "Car full service", section: "Vehicles", days: 330, costMinor: 30000, currency: "GBP", recurrenceMonths: null, importance: null, reminderDays: [] },
];

const SECTIONS = [
  { id: "s-home", name: "Home", icon: "home", accent: "sage", visible: true },
  { id: "s-vehicles", name: "Vehicles", icon: "vehicle", accent: "blue", visible: true },
  { id: "s-devices", name: "Devices", icon: "device", accent: "sand", visible: true },
];

/**
 * The example as a household `dialBodiesOf` can take: each item due `days` from `today` (YYYY-MM-DD).
 * @param {string} today
 */
export function exampleHouseholdOf(today) {
  /* A view without a usable `today` must not take the whole settings page down with it. Today is the engine's, never
     the browser clock's (#1337), so with none the example has nothing to place and draws only its sun. */
  const usable = typeof today === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(today);
  const [y, m, d] = usable ? today.split("-").map(Number) : [0, 0, 0];
  return {
    id: "example", name: "Example home", sections: SECTIONS,
    items: usable ? EXAMPLE_SKY.map((one) => ({
      id: one.id, title: one.title, sectionId: SECTIONS.find((s) => s.name === one.section)?.id, status: "active",
      dueDate: new Date(Date.UTC(y, m - 1, d + one.days)).toISOString().slice(0, 10),
      costMinor: one.costMinor, currency: one.currency, recurrenceMonths: one.recurrenceMonths,
      importance: one.importance, reminderDays: one.reminderDays,
    })) : [],
  };
}
