import { describe, expect, it } from "vitest";

import { dialBodiesOf } from "../../web/src/lib/data/chart.js";
import { skyLabelsOf } from "../../web/src/lib/data/sky-labels.js";
import { pocketBodiesOf } from "../../web/src/routes/home/pocket-dial.js";
import { EXAMPLE_SKY, exampleHouseholdOf as exampleHousehold } from "../../web/src/lib/data/example-sky.js";

/*
 * #2078: Settings > Planets draws an example sky of seven planets, the same for
 * every member, instead of the member's household. The list is the issue's
 * table; the rig spec web/tests/rig/v19-sky-names.spec.js draws it in a browser.
 *
 * Names this file fixes for the build (the spec leaves them open):
 *  - web/src/lib/data/example-sky.js exports EXAMPLE_SKY, an array in the
 *    table's order of items in the shape of a stored item, placed by days from
 *    today (there is no `dueDate`): { id, title, section, days, costMinor,
 *    currency, recurrenceMonths, importance, reminderDays }, where `section` is
 *    "Home" | "Vehicles" | "Devices", `importance` is "high" | "normal" |
 *    "low" or null for not set, and `reminderDays` is [] for none;
 *  - the ids are the sample household's own: i-gutter, i-mot, i-boiler,
 *    i-roof, i-chimney, i-smoke, i-svc, so the other sky specs keep finding
 *    them by id.
 */

/* Title, section, due in (days), cost in minor units, recurrence in months (null: one-off), importance, own reminders. */
const TABLE = [
  ["i-gutter", "Gutter clearing", "Home", -16, 15000, null, "high", []],
  ["i-mot", "Car MOT — Volvo V60", "Vehicles", 16, 5485, null, "high", []],
  ["i-boiler", "Boiler service", "Home", 35, 12000, null, "normal", []],
  ["i-roof", "Roof replacement", "Home", 100, 5000000, null, "high", [30, 60]],
  ["i-chimney", "Chimney sweep", "Home", 150, 9000, null, "low", []],
  ["i-smoke", "Smoke alarm batteries", "Devices", 195, 1200, 6, "low", []],
  ["i-svc", "Car full service", "Vehicles", 330, 30000, null, null, []],
];

const TODAY = "2026-08-13";
const bodiesAt = (/** @type {object} */ options, today = TODAY) => dialBodiesOf(exampleHousehold(today), { today, ...options });
const byId = (/** @type {{ id: string }[]} */ bodies, /** @type {string} */ id) => bodies.find((b) => b.id === id);

describe("the example list (#2078)", () => {
  it("is the seven planets of the table, in order, with their names, sections, days, costs, importance and own reminders", () => {
    expect(EXAMPLE_SKY.map((one) => [
      one.id, one.title, one.section, one.days, one.costMinor, one.recurrenceMonths ?? null, one.importance ?? null, one.reminderDays ?? [],
    ])).toEqual(TABLE);
  });

  it("costs everything in pounds", () => {
    expect(EXAMPLE_SKY.map((one) => one.currency)).toEqual(Array(7).fill("GBP"));
  });

  it("is placed by days from today, never by fixed dates", () => {
    for (const one of EXAMPLE_SKY) {
      expect(one, one.title).not.toHaveProperty("dueDate");
      expect(Number.isInteger(one.days), one.title).toBe(true);
    }
  });

  it("lands on the same days from any today", () => {
    for (const today of ["2026-08-13", "2027-03-02", "2028-02-20"]) {
      expect(bodiesAt({}, today).map((b) => [b.id, b.days]), today).toEqual(TABLE.map(([id, , , days]) => [id, days]));
    }
  });

  it("draws seven planets through dialBodiesOf, and all seven for the phone too: the pocket's filter is not applied", () => {
    const bodies = bodiesAt({});
    expect(bodies).toHaveLength(7);
    expect(bodies.map((b) => b.id).sort()).toEqual(TABLE.map(([id]) => id).sort());
    /* the pocket dial's subset would drop some of them; the preview must not use it */
    expect(pocketBodiesOf(bodies).length).toBeLessThan(7);
  });
});

describe("exampleHouseholdOf, the shipped helper (#2078)", () => {
  const dueOf = (/** @type {string} */ today) => Object.fromEntries(exampleHousehold(today).items.map((i) => [i.id, i.dueDate]));

  it("dates each item its days from the given today", () => {
    expect(dueOf("2026-08-13")).toEqual({
      "i-gutter": "2026-07-28", "i-mot": "2026-08-29", "i-boiler": "2026-09-17", "i-roof": "2026-11-21",
      "i-chimney": "2027-01-10", "i-smoke": "2027-02-24", "i-svc": "2027-07-09",
    });
  });

  it("rolls over a month and a year: today 2026-12-20, +16 is 2027-01-05, -16 is 2026-12-04", () => {
    const due = dueOf("2026-12-20");
    expect(due["i-mot"]).toBe("2027-01-05");
    expect(due["i-gutter"]).toBe("2026-12-04");
    expect(due["i-svc"]).toBe("2027-11-15");
  });

  it("puts each item in its section by id, all active", () => {
    const { items, sections } = exampleHousehold(TODAY);
    expect(Object.fromEntries(items.map((i) => [i.id, i.sectionId]))).toEqual({
      "i-gutter": "s-home", "i-mot": "s-vehicles", "i-boiler": "s-home", "i-roof": "s-home", "i-chimney": "s-home", "i-smoke": "s-devices", "i-svc": "s-vehicles",
    });
    expect(sections.map((s) => s.id)).toEqual(["s-home", "s-vehicles", "s-devices"]);
    expect(items.every((i) => i.status === "active")).toBe(true);
  });

  it("fed to dialBodiesOf gives the seven bodies", () => {
    expect(bodiesAt({}, "2026-12-20").map((b) => [b.id, b.days]).sort()).toEqual(TABLE.map(([id, , , days]) => [id, days]).sort());
  });
});

describe("what each of the member's three settings does to the example", () => {
  it("planets sit by the key date: every planet sits at its own days", () => {
    for (const body of bodiesAt({ skyDriver: "due", firstWarningDays: 14 })) expect(body.drivingDays, body.title).toBe(body.days);
  });

  it("planets sit by my warning date: six move by the member's first warning days, Roof replacement by its own 60", () => {
    const bodies = bodiesAt({ skyDriver: "warning", firstWarningDays: 14 });
    for (const [id, , , days] of TABLE) {
      expect(byId(bodies, id)?.drivingDays, id).toBe(id === "i-roof" ? days - 60 : days - 14);
    }
  });

  it("a member with no first warning days set sees the six unmoved", () => {
    const bodies = bodiesAt({ skyDriver: "warning", firstWarningDays: null });
    for (const [id, , , days] of TABLE) if (id !== "i-roof") expect(byId(bodies, id)?.drivingDays, id).toBe(days);
  });

  it("planet size shows cost: the roof is the biggest planet, the £12 smoke alarms among the smallest", () => {
    const bodies = bodiesAt({ planetSize: "cost" });
    const sizes = Object.fromEntries(bodies.map((b) => [b.id, b.pocketSize]));
    expect(sizes["i-roof"]).toBe(Math.max(...Object.values(sizes)));
    expect(sizes["i-smoke"]).toBeLessThan(sizes["i-boiler"]);
  });

  it("planet size shows importance: high is bigger than normal, bigger than low, and not set is hollow", () => {
    const bodies = bodiesAt({ planetSize: "importance" });
    expect(byId(bodies, "i-gutter").pocketSize).toBeGreaterThan(byId(bodies, "i-boiler").pocketSize);
    expect(byId(bodies, "i-boiler").pocketSize).toBeGreaterThan(byId(bodies, "i-chimney").pocketSize);
    expect(byId(bodies, "i-svc").hollow).toBe(true);
    expect(bodies.filter((b) => b.hollow).map((b) => b.id)).toEqual(["i-svc"]);
  });

  it("each planet wears its section's colour", () => {
    const bodies = bodiesAt({});
    expect(Object.fromEntries(bodies.map((b) => [b.id, b.sectionColour]))).toEqual({
      "i-gutter": "home", "i-boiler": "home", "i-roof": "home", "i-chimney": "home",
      "i-mot": "vehicles", "i-svc": "vehicles", "i-smoke": "devices",
    });
  });

  describe("names up close", () => {
    const measure = (/** @type {string} */ text, /** @type {number} */ size) => text.length * size * 0.5;
    const named = (/** @type {number} */ labelDays) => {
      const bodies = bodiesAt({});
      return skyLabelsOf(
        bodies.map((b) => ({ id: b.id, title: b.title, days: b.days, drivingDays: b.drivingDays, place: b.pocketPlacement, radius: b.pocketSize })),
        { scene: "pocket", labelDays, name: "Example home", nameAt: { y: 212, size: 15 }, measure, px: true },
      ).labels.map((l) => l.id).sort();
    };

    it("0 (none) names no planet", () => {
      expect(named(0)).toEqual([]);
    });

    it("30 days names the overdue gutter and the MOT; 90 adds the boiler; every planet (365) names all seven", () => {
      expect(named(30)).toEqual(["i-gutter", "i-mot"]);
      expect(named(90)).toEqual(["i-boiler", "i-gutter", "i-mot"]);
      expect(named(365)).toEqual(TABLE.map(([id]) => id).sort());
    });
  });
});
