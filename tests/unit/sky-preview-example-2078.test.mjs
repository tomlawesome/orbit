// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { createPageLoader } from "../support/svelte-page.mjs";

/*
 * #2078: SkyPreview mounted for real. It reads no household: whatever
 * household-like props a caller passes, it draws the seven example planets.
 */

const loader = createPageLoader("sky-preview-2078");
const IDS = ["i-gutter", "i-mot", "i-boiler", "i-roof", "i-chimney", "i-smoke", "i-svc"];
const base = { today: "2026-08-13", labelDays: 365, dialect: "desk" };

beforeAll(() => loader.setup("lib/SkyPreview.svelte"));
afterEach(() => loader.unmount());
afterAll(() => loader.teardown());

const drawn = (/** @type {Element} */ target) => [...target.querySelectorAll("[data-pl]")].map((g) => g.getAttribute("data-pl")).sort();

describe("SkyPreview draws the example sky (#2078)", () => {
  it.each(["desk", "pocket"])("draws all seven example planets on the %s dialect", async (dialect) => {
    const { target } = await loader.mount("lib/SkyPreview.svelte", { ...base, dialect });
    expect(drawn(target)).toEqual([...IDS].sort());
  });

  it("ignores a household passed to it: the same seven planets, never the member's", async () => {
    const household = { id: "h", name: "Mine", sections: [], items: [{ id: "x-1", title: "Mine only", status: "active", dueDate: "2026-09-01", costMinor: 1, currency: "GBP", reminderDays: [] }] };
    const { target } = await loader.mount("lib/SkyPreview.svelte", { ...base, household, items: household.items });
    expect(drawn(target)).toEqual([...IDS].sort());
    expect(target.innerHTML).not.toContain("x-1");
  });

  it("draws the sun's name as Example home", async () => {
    const { target } = await loader.mount("lib/SkyPreview.svelte", base);
    expect(target.textContent).toContain("Example home");
  });
});
