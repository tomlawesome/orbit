// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { blankEntry } from "../../web/src/routes/create/entry.js";
import { readingsOf } from "../../web/src/lib/pocket/review.js";
import { chooserAskOf } from "../../web/src/lib/editing/item-draft.js";
import { createPageLoader, settle } from "../support/svelte-page.mjs";

/*
 * #2087 (owner verdict 61a, 2026-12-09): the item's one date is labelled
 * "key date" on every screen -- review card and suggestion rows (both read
 * review.js), the pocket drawer, the desk item view, the edit rows at both
 * widths, the chooser card's heading, and the phone Add form (the desk Add
 * form already says it). Items carry no type (ADR-0044), so the label is the
 * same for a renewal, a service and an expiry. Past dates keep the overdue
 * treatment (not changed here).
 */
const KINDS = /** @type {const} */ (["renewal", "service", "expiry"]);
const LABEL = "key date";

const match = (/** @type {string} */ query) => ({
  matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
});

/** The words of each key/value row's label span under `root`. */
const labels = (/** @type {ParentNode} */ root) =>
  [...root.querySelectorAll(".kv > span, .p-kv > span")].map((one) => one.textContent?.trim());

describe("#2087 key date: review card and suggestion rows (review.js readingsOf)", () => {
  it.each(KINDS)("labels a %s item's date 'key date'", (scheduleKind) => {
    const reading = readingsOf(/** @type {any} */ ({ proposal: { dueDate: "2027-12-07", scheduleKind }, metadataStatus: null }))
      .find((one) => one.field === "dueDate");
    expect(reading?.label).toBe(LABEL);
  });
});

describe("#2087 key date: the chooser card's heading", () => {
  it("heads the date calendar 'key date', whichever label the row passes", () => {
    const ask = chooserAskOf({ key: "due", label: LABEL }, /** @type {any} */ ({ dueDate: "2027-12-07" }), [], "2026-12-09");
    expect(ask?.heading).toBe(LABEL);
  });
});

/** An item as the drawer and the item view are handed it. */
const itemOf = (/** @type {string} */ scheduleKind) => ({
  id: `it-${scheduleKind}`, title: `Thing ${scheduleKind}`, band: "soon", dueDate: "2027-12-07", days: 363, section: "Home",
  recurrenceMonths: 12, costMinor: 12000, currency: "GBP", costIsEstimate: false, scheduleKind,
  today: "2026-12-09", sectionId: "s-1", notes: "", reference: "", documents: [], metadataStatus: null,
});

/** The drawer-modes shape the rows read, in read mode or editing `id`. */
const modesOf = (/** @type {string | null} */ editing, /** @type {string} */ dueDate) => ({
  id: editing, foot: null, preview: null, discardArmed: false, completing: null, choosingKey: null,
  edit: { id: editing, draft: editing ? { dueDate, sectionId: "s-1", recurrence: 12, importance: null, costMajor: "", notes: "", reference: "" } : null, refused: null, choose() {} },
});
const actsOf = (/** @type {string | null} */ editing, /** @type {string} */ dueDate) => ({
  modes: modesOf(editing, dueDate), sections: [{ id: "s-1", name: "Home", icon: "home", accent: "a", visible: true }],
  busy: null, problem: null,
});

describe("#2087 key date: pocket drawer, desk item view, edit rows", () => {
  const loader = createPageLoader("key-date-2087", {
    stub: (file) => /\/(FootRow|CorridorRow)\.svelte$/.test(file),
  });
  beforeAll(() => { vi.stubGlobal("matchMedia", match); return loader.setup("routes/home/ItemDrawer.svelte"); });
  afterAll(() => loader.teardown());
  afterEach(() => loader.unmount());

  describe.each(KINDS)("a %s item", (kind) => {
    it("pocket drawer (ItemDrawer) reads 'key date'", async () => {
      const { target } = await loader.mount("routes/home/ItemDrawer.svelte", { one: itemOf(kind), papers: [] });
      await settle();
      expect(labels(target)).toContain(LABEL);
    });

    it("desk item view (ItemView) reads 'key date'", async () => {
      const { target } = await loader.mount("routes/home/ItemView.svelte", {
        row: { id: `it-${kind}`, title: `Thing ${kind}`, band: "soon" }, detail: itemOf(kind), detailBusy: false,
        detailProblem: null, showingDoc: null, onOpenDoc() {}, acts: actsOf(null, "2027-12-07"),
      });
      await settle();
      expect(labels(target)).toContain(LABEL);
    });

    it.each([false, true])("edit rows (pocket=%s) read 'key date' and name it for assistive tech", async (pocket) => {
      const { target } = await loader.mount("routes/home/EditRows.svelte", {
        modes: modesOf(`it-${kind}`, "2027-12-07"), sections: actsOf(null, "").sections, pocket,
      });
      await settle();
      expect(labels(target)).toContain(LABEL);
      expect(target.querySelector("[data-pick]")?.getAttribute("aria-label")).toMatch(/^key date:/u);
    });
  });
});

describe("#2087 key date: phone Add form (EntryForm)", () => {
  const loader = createPageLoader("key-date-2087-phone", { stub: (file) => /\/lib\/pocket\/(Sheet|Sky)\.svelte$/.test(file) });
  beforeAll(() => { vi.stubGlobal("matchMedia", match); return loader.setup("routes/create/EntryForm.svelte"); });
  afterAll(() => loader.teardown());
  afterEach(() => loader.unmount());

  it("labels the date 'key date', not 'due date'", async () => {
    const entry = blankEntry({ name: "Boiler service", householdId: "hh-1" });
    Object.assign(entry, { sectionId: "s-1", dueDate: "2027-12-07" });
    const households = [{ id: "hh-1", name: "Home", currency: "GBP",
      sections: [{ id: "s-1", name: "Home", icon: "home", accent: "a", visible: true }] }];
    const { target } = await loader.mount("routes/create/EntryForm.svelte", { entry, households });
    await settle();
    const words = [...target.querySelectorAll("label")].map((one) => one.textContent?.replace(/\s*◆ from document/u, "").trim());
    expect(words).toContain(LABEL);
    expect(words).not.toContain("due date");
  });
});
