// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { blankEntry } from "../../web/src/routes/create/entry.js";
import { createPageLoader, settle } from "../support/svelte-page.mjs";

/*
 * #2102 (reminder day 0 reads "on the day"), create form. Written from the
 * specification alone, before the build. The real EntryForm is mounted in
 * happy-dom and the reminders button's rendered words and aria-label are read.
 *
 * Days of 1 or more read "<n>d"; 0 reads "on the day", never "0d". The word
 * "before" (.pc-before) shows only when some day is 1 or more, and "on the
 * day" comes last. The aria-label never says "0 days".
 */

const match = (/** @type {string} */ query) => ({
  matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
});

describe("create form reminders button: day 0 (#2102)", () => {
  const loader = createPageLoader("create-reminders-day0-2102", {
    stub: (file) => /\/lib\/pocket\/(Sheet|Sky)\.svelte$/.test(file),
  });
  beforeAll(() => loader.setup("routes/create/EntryForm.svelte"));
  afterAll(() => loader.teardown());
  afterEach(() => { loader.unmount(); vi.unstubAllGlobals(); });

  async function mountWith(/** @type {number[]} */ reminderDays) {
    vi.stubGlobal("matchMedia", match);
    const entry = blankEntry({ name: "Car MOT", householdId: "hh-1" });
    Object.assign(entry, { sectionId: "s-1", dueDate: "2026-09-02", reminderDays });
    const households = [{ id: "hh-1", name: "Home", currency: "GBP",
      sections: [{ id: "s-1", name: "Vehicles", icon: "car", accent: "a", visible: true }] }];
    await loader.mount("routes/create/EntryForm.svelte", { entry, households });
    await settle(6);
    const button = /** @type {HTMLElement} */ (document.querySelector("button.pc-remind"));
    return {
      label: button.getAttribute("aria-label"),
      /** Visible tags and the "before" word, in document order. */
      words: [...button.querySelectorAll(".pc-tag, .pc-before")].map((one) => one.textContent?.trim()),
      before: button.querySelector(".pc-before"),
      text: button.textContent ?? "",
    };
  }

  it("[14,7] is unchanged: 14d, 7d, before", async () => {
    const got = await mountWith([14, 7]);
    expect(got.words).toEqual(["14d", "7d", "before"]);
    expect(got.label).toBe("Reminders: 14 days, 7 days before. Change");
  });

  it("[] reads none", async () => {
    const got = await mountWith([]);
    expect(got.words).toContain("none");
    expect(got.label).toBe("Reminders: none. Change");
  });

  it("[0] reads just 'on the day', with no 'before' and no 0d", async () => {
    const got = await mountWith([0]);
    expect(got.words).toEqual(["on the day"]);
    expect(got.before).toBeNull();
    expect(got.text).not.toMatch(/0d/u);
    expect(got.label).toBe("Reminders: on the day. Change");
  });

  it("[14,0] reads 14d, before, on the day", async () => {
    const got = await mountWith([14, 0]);
    expect(got.words).toEqual(["14d", "before", "on the day"]);
    expect(got.text).not.toMatch(/\b0d/u);
  });

  it("[0,14] puts 'on the day' last too", async () => {
    const got = await mountWith([0, 14]);
    expect(got.words).toEqual(["14d", "before", "on the day"]);
  });

  it("[14,7,0] label reads '14 days, 7 days before, on the day'", async () => {
    const got = await mountWith([14, 7, 0]);
    expect(got.words).toEqual(["14d", "7d", "before", "on the day"]);
    expect(got.label).toBe("Reminders: 14 days, 7 days before, on the day. Change");
    expect(got.label).not.toMatch(/0 days/u);
  });
});
