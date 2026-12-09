import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { corridorOf, dialBodiesOf, manifestRowOf } from "../../web/src/lib/data/chart.js";
import { money } from "../../web/src/lib/format.js";
import { costLabel } from "../../web/src/routes/home/pocket-search.js";

/*
 * #1619: a stored item has no cost-estimate mark. No engine route sends
 * `costIsEstimate`, so the "~" on a stored item was fixture-only. The field
 * leaves the fixtures and the item readers; the "~" stays on mail
 * suggestions, whose extracted amount is a guess (chart.js hard-sets it).
 */
const TODAY = "2026-11-05";
// A stale fixture or payload may still carry the field; it must change nothing.
const staleItem = { id: "i-1", title: "Boiler", status: "active", dueDate: "2026-12-01", costMinor: 12000, currency: "GBP", recurrenceMonths: 12, costIsEstimate: true };
const household = { id: "h-1", name: "Home", sections: [], items: [staleItem] };
const corridorRows = (options) => {
  const c = corridorOf({ households: [household] }, TODAY, options);
  return [...c.overdue, ...c.current, ...c.months.flatMap((m) => m.rows), ...c.undated];
};
const suggestion = { id: "s-1", title: "Streaming renewal", renewsOn: "2026-12-10", costMinor: 999, currency: "GBP" };

describe("a stored item never wears the estimate mark", () => {
  it("dialBodiesOf: the item body's cost renders with no ~", () => {
    const body = dialBodiesOf(household, { today: TODAY }).find((b) => b.id === "i-1");
    expect(body).toBeDefined();
    expect(body.costIsEstimate ?? false).toBe(false);
    expect(money(body.costMinor, body.currency, body.costIsEstimate)).toBe("£120.00");
  });

  it("manifestRowOf: the row's cost renders with no ~", () => {
    const row = manifestRowOf(household, staleItem, TODAY);
    expect(row.costIsEstimate ?? false).toBe(false);
    expect(money(row.costMinor, row.currency, row.costIsEstimate)).toBe("£120.00");
  });

  it("corridorOf: the item row's cost renders with no ~", () => {
    const row = corridorRows().find((r) => r.id === "i-1");
    expect(row).toBeDefined();
    expect(row.costIsEstimate ?? false).toBe(false);
    expect(money(row.costMinor, row.currency, row.costIsEstimate)).toBe("£120.00");
  });

  it("search results ignore a stale flag on the item", () => {
    expect(costLabel(staleItem)).toBe("£120.00");
  });
});

describe("a mail suggestion keeps the estimate mark", () => {
  it("dialBodiesOf: the suggestion body is an estimate and money draws ~", () => {
    const body = dialBodiesOf({ items: [] }, { today: TODAY, suggestions: [suggestion] }).find((b) => b.id === "s-1");
    expect(body.costIsEstimate).toBe(true);
    expect(money(body.costMinor, body.currency, body.costIsEstimate)).toBe("~£9.99");
  });

  it("corridorOf: the suggestion row is an estimate and money draws ~", () => {
    const row = corridorRows({ suggestions: [suggestion] }).find((r) => r.id === "s-1");
    expect(row.costIsEstimate).toBe(true);
    expect(money(row.costMinor, row.currency, row.costIsEstimate)).toBe("~£9.99");
  });
});

describe("source scan: costIsEstimate lives only on the suggestion paths", () => {
  const webSrc = fileURLToPath(new URL("../../web/src/", import.meta.url));
  /* chart.js sets it on suggestion bodies and rows; the dial page, the pocket
     and CorridorRow pass a body or row (a suggestion may be one) to `money`. */
  const ALLOWED = [
    "lib/data/chart.js",
    "routes/home/+page.svelte",
    "routes/home/pocket.svelte",
    "routes/home/CorridorRow.svelte",
  ];
  const walk = (dir) =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? walk(full) : [full];
    });
  const carrying = walk(webSrc)
    .filter((file) => /\.(js|ts|svelte|json)$/.test(file) && readFileSync(file, "utf8").includes("costIsEstimate"))
    .map((file) => relative(webSrc, file));

  it("names it in no file outside the allowed list", () => {
    expect(carrying.filter((file) => !ALLOWED.includes(file))).toEqual([]);
  });

  it("names it nowhere in the item fixtures", () => {
    expect(carrying.filter((file) => file.startsWith("lib/data/fixtures/"))).toEqual([]);
  });

  it("chart.js names it only where a suggestion is hard-set as an estimate", () => {
    const lines = readFileSync(join(webSrc, "lib/data/chart.js"), "utf8").split("\n").filter((l) => l.includes("costIsEstimate"));
    expect(lines.filter((l) => /Boolean\(item\.costIsEstimate\)/.test(l))).toEqual([]);
  });
});
