// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { fixtureApi } from "../support/fixture-api.mjs";
import { SESSION_FIXTURE, WORKSPACE_FIXTURE, WORKSPACE_FIXTURE_TODAY } from "../../web/src/lib/data/fixtures/workspace.js";
import { createPageLoader, runtime } from "../support/svelte-page.mjs";
// eslint-disable-next-line no-restricted-syntax -- the real timers, to pass on every timer but the limit's
const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
import { holds, nextTurn, until } from "../../scripts/test-wait.mjs";

/*
 * #2084 (reminders row in the item edit drawer; owner verdict 58a, direction X;
 * design/v19/reminders-row/round-1/x-settings-days-lit.html and its README).
 * Written from the specification alone, before the build.
 *
 * The real home page is mounted in happy-dom over the fixtures instance (the
 * desk, with the item opened by the address; the phone, with the row pressed),
 * so the row, the chooser card the screen seats, the save and the read view
 * are all the real ones. What is checked is what a person or the DOM can see:
 * rendered words, aria-pressed / data-from / aria-expanded / disabled, and what
 * save sends. The member's Settings pair is the stubbed
 * GET /api/settings/reminders; the item is the mock-up's Car MOT, due
 * 2026-08-29, with the pair 14/3 and the custom days 21/7.
 *
 * Not reachable here: the scrim (the rig), and the 44px floors (no layout in
 * happy-dom).
 */

vi.mock("$lib/tour/watch.js", () => ({ watchTour: () => () => {} }));
vi.mock("../../web/src/routes/home/home.behaviour.js", () => ({
  mountHome: () => () => {}, mountAccount: () => () => {}, mountEmptySky: () => () => {},
}));

const PAGE = "routes/home/+page.svelte";
const ITEM = "i-mot";
const SETTINGS = "from Settings";
/** @typedef {{ first: number | null, final: number | null } | "down" | "hold"} Pair  "hold" waits for `release()`, then answers 14 and 3 */

const loader = createPageLoader("edit-reminders-2084", {
  stub: (file) => /\/lib\/(Chrome|pocket\/Sky|pocket\/NorthStar|flight\/Leave|flight\/Dawn|sun\/Sun|NorthStarMark)\.svelte$/.test(file),
  /* the address's state is what opens a desk row; the stub lets a test set it */
  stubs: { "$app/state": 'export const page = { get url() { return new URL(globalThis.__svelteTestUrl ?? "http://localhost/home"); }, params: {}, data: {}, get state() { return globalThis.__svelteTestState ?? {}; }, status: 200, error: null, route: { id: null } };' },
});
beforeAll(() => loader.setup(PAGE));
afterAll(() => loader.teardown());
afterEach(() => {
  loader.unmount();
  vi.unstubAllGlobals();
  /** @type {any} */ (globalThis).__svelteTestState = undefined;
  /** @type {any} */ (globalThis).__orbitHeld?.clear();
});

const norm = (/** @type {string | null | undefined} */ text) => (text ?? "").replace(/\s+/gu, " ").trim();
/*
 * The 3 s limit tests (#2119) run on a fake clock: `clock` is true while one
 * does, and then setTimeout, clearTimeout and Date are the fake ones, so a
 * test's own waits cannot use them. Its turns are the clock's own async advance, and
 * fake time moves only when the test says so.
 */
let clock = false;
/** One real macrotask, which the fake clock does not own (a message on a channel, not a timer). */
const realTurn = () => new Promise((resolve) => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => { port1.close(); resolve(undefined); };
  port2.postMessage(0);
});
/** Lets queued work run without moving the fake clock. */
const settleClock = async () => {
  const { flushSync } = await runtime();
  for (let turn = 0; turn < 4; turn += 1) { await vi.advanceTimersByTimeAsync(0); await realTurn(); flushSync(); }
};
/** Moves the fake clock by `ms`, then lets the work it woke finish. @param {number} ms */
const advance = async (ms) => { await vi.advanceTimersByTimeAsync(ms); await settleClock(); };
const flushed = async () => {
  if (clock) return settleClock();
  const { flushSync } = await runtime();
  for (let turn = 0; turn < 4; turn += 1) { await nextTurn(); flushSync(); }
};
/** `until`, or on the fake clock a count of turns (fake time does not move) that names the wait when it runs out. */
async function wait(/** @type {string} */ label, /** @type {any} */ condition) {
  if (!clock) return until(label, condition);
  for (let turn = 0; turn < 500; turn += 1) {
    if (await condition()) return true;
    await settleClock();
  }
  throw new Error(`gave up waiting for ${label}${condition.lastError ? `\n  last assertion failure: ${condition.lastError.message ?? condition.lastError}` : ""}`);
}

/**
 * Home mounted over the fixtures, the Car MOT carrying `days`, and the member's
 * Settings pair answered from `pairs`, one answer per request, the last one
 * repeated.
 * @param {{ surface: "desk" | "phone", days?: number[], pairs?: Pair[], due?: string }} how
 */
async function mountHome({ surface, days = [], pairs = [{ first: 14, final: 3 }], due, user = "u-fixture", also = [], sessionMode = "ok" }) {
  let asked = 0;
  /** @type {(() => void)[]} */
  const waiting = [];
  /** How the session lookup answers now: a test sets it. @type {{ mode: "ok" | "hang" | "down" | "hangPair" }} */
  const session = { mode: sessionMode };
  /* "hangPair": the page's own session lookup is answered; only the member pair's (asked from member-pair.svelte.js) hangs */
  const api = fixtureApi({
    "GET /api/workspace": () => {
      const workspace = structuredClone(WORKSPACE_FIXTURE);
      for (const household of workspace.households) {
        for (const item of household.items ?? []) {
          if (item.id === ITEM) { item.reminderDays = [...days]; if (due) item.dueDate = due; }
          if (also.includes(item.id)) item.reminderDays = [];
        }
      }
      return { workspace, fixtureToday: WORKSPACE_FIXTURE_TODAY };
    },
    "GET /api/auth/session": () => session.mode === "hang" || (session.mode === "hangPair" && /member-pair/u.test(new Error().stack ?? "")) ? new Promise(() => {})
      : session.mode === "down" ? new Response(JSON.stringify({ error: { message: "down" } }), { status: 500 })
        : ({ ...structuredClone(SESSION_FIXTURE), user: { ...SESSION_FIXTURE.user, id: user } }),
    "GET /api/households/*/items/*/documents": () => ({ documents: [] }),
    "POST /api/workspace/commands": () => ({ ok: true }),
    "GET /api/settings/reminders": () => {
      const pair = pairs[Math.min(asked, pairs.length - 1)];
      asked += 1;
      if (pair === "hold") {
        return new Promise((done) => waiting.push(() => done({ reminders: {
          emailEnabled: true, firstWarningDays: 14, finalWarningDays: 3, firstWarning: "", finalWarning: "", outboundMail: "configured" } })));
      }
      if (pair === "down") return new Response(JSON.stringify({ error: { message: "down" } }), { status: 500 });
      return { reminders: {
        emailEnabled: true, firstWarningDays: pair.first, finalWarningDays: pair.final,
        firstWarning: "", finalWarning: "", outboundMail: "configured",
      } };
    },
  });
  vi.stubGlobal("fetch", api.fetch);
  vi.stubGlobal("matchMedia", (/** @type {string} */ query) => ({
    matches: surface === "phone" ? !query.includes("840") : /min-width/u.test(query) && !/max-/u.test(query),
    media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }));
  /** @type {any} */ (globalThis).__svelteTestState = surface === "desk" ? { orbitItem: ITEM } : {};
  await loader.mount(PAGE, { data: { view: null, fixtures: true } }, { url: "http://localhost/home" });
  await flushed();
  await flushed();
  /** The element holding this item's open drawer. @type {() => HTMLElement} */
  const scope = () => /** @type {HTMLElement} */ (surface === "desk"
    ? document.getElementById(`${ITEM}-view`)
    : document.querySelector(`[data-row-key="${ITEM}"]`));
  if (surface === "phone") {
    /** @type {HTMLElement} */ (scope().querySelector("[data-row-face]")).click();
    await flushed();
  }
  await wait("the item's drawer to stand", holds(() => expect(scope()).not.toBeNull()));
  await wait("its read view to stand", holds(() => expect(scope().querySelector('[aria-label="Edit this item"]')).not.toBeNull()));
  await flushed();
  const release = async () => { for (const answer of waiting.splice(0)) answer(); await flushed(); };
  return { api, scope, release, session, reminderReads: () => api.calls.filter((c) => c.path === "/api/settings/reminders").length };
}

/** The reminders row of a drawer, or null. @param {HTMLElement} scope */
const remRow = (scope) => [...scope.querySelectorAll(".kv, .p-kv")]
  .find((one) => norm(one.querySelector("span")?.textContent) === "reminders") ?? null;
/** What the reminders row says, without its label. @param {HTMLElement} scope */
function rowValue(scope) {
  const row = remRow(scope);
  expect(row, "the reminders row is drawn").not.toBeNull();
  const control = /** @type {Element} */ (row).querySelector("button, [data-ed], b");
  expect(control, "the row has a value").not.toBeNull();
  return norm(/** @type {Element} */ (control).textContent);
}
/** The row's own control when it is a pressed value. @param {HTMLElement} scope */
function rowButton(scope) {
  const button = remRow(scope)?.querySelector("button") ?? null;
  expect(button, "the reminders row is a chosen-value button").not.toBeNull();
  return /** @type {HTMLButtonElement} */ (button);
}
async function edit(/** @type {HTMLElement} */ scope) {
  /** @type {HTMLElement} */ (scope.querySelector('[aria-label="Edit this item"]')).click();
  await flushed();
  await wait("the rows to be editable", holds(() => expect(scope.querySelector("[data-edit-rows]")).not.toBeNull()));
}
async function press(/** @type {Element | null} */ el) {
  expect(el, "the control to press is drawn").not.toBeNull();
  /** @type {HTMLElement} */ (el).click();
  await flushed();
}
/** Opens the chooser from the row. @param {HTMLElement} scope */
async function openChooser(scope) {
  await press(rowButton(scope));
  expect(chooser(), "the reminders chooser stands").not.toBeNull();
  return chooser();
}

const chooser = () => [...document.querySelectorAll('[role="dialog"]')]
  .find((one) => /^Choose reminders/iu.test(one.getAttribute("aria-label") ?? "")) ?? null;
const dayOf = (/** @type {Element} */ el) => { const m = /^\s*(\d+)\s*d\b/iu.exec(el.textContent ?? ""); return m ? Number(m[1]) : null; };
/** Every day chip in the card, in drawn order. @param {Element | null} root */
const chips = (root) => /** @type {HTMLButtonElement[]} */ ([...root?.querySelectorAll("button") ?? []].filter((one) => dayOf(one) !== null));
const chipFor = (/** @type {Element | null} */ root, /** @type {number} */ day) => chips(root).find((one) => dayOf(one) === day) ?? null;
/** The days lit as the item's own: filled (aria-pressed) or a typed chip, never a Settings day (data-from, which is also aria-pressed). @param {Element | null} root */
const own = (root) => chips(root)
  .filter((one) => !one.hasAttribute("data-from") && (one.getAttribute("aria-pressed") === "true" || one.hasAttribute("data-extra")))
  .map((one) => /** @type {number} */ (dayOf(one))).sort((a, b) => a - b);
/** The days wearing the Settings edge. @param {Element | null} root */
const edged = (root) => chips(root).filter((one) => one.hasAttribute("data-from")).map((one) => /** @type {number} */ (dayOf(one))).sort((a, b) => a - b);
const field = (/** @type {Element | null} */ root) => /** @type {HTMLInputElement | null} */ (root?.querySelector('input[inputmode="numeric"]') ?? null);
const cardWords = () => norm(chooser()?.textContent);
const buttonNamed = (/** @type {Element | null} */ root, /** @type {RegExp} */ name) =>
  [...root?.querySelectorAll("button") ?? []].find((one) => name.test(norm(`${one.textContent} ${one.getAttribute("aria-label") ?? ""}`))) ?? null;

async function typeDay(/** @type {string} */ text) {
  const input = field(chooser());
  expect(input, "the card has the field for another number of days").not.toBeNull();
  const el = /** @type {HTMLInputElement} */ (input);
  el.value = text;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  await flushed();
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await flushed();
}

/** Every command a save sent (not the dry runs), and the reminder days in each. @param {{ calls: any[] }} api */
function savedDays(api) {
  /** @param {any} node @returns {number[] | undefined} */
  const find = (node) => {
    if (!node || typeof node !== "object") return undefined;
    if (Array.isArray(node.reminderDays)) return node.reminderDays;
    for (const value of Object.values(node)) { const hit = find(value); if (hit) return hit; }
    return undefined;
  };
  return api.calls
    .filter((c) => c.method === "POST" && c.path === "/api/workspace/commands" && !JSON.stringify(c.body).includes('"dryRun":true'))
    .map((c) => find(c.body));
}
/** Presses save once the engine has answered, and waits for the command to go. @param {HTMLElement} scope @param {{ calls: any[] }} api */
async function save(scope, api) {
  const button = () => /** @type {HTMLButtonElement | null} */ ([...scope.querySelectorAll("button")].find((one) => norm(one.textContent) === "save") ?? null);
  await until("save to be drawn", holds(() => expect(button()).not.toBeNull()));
  await until("save to be allowed", holds(() => expect(button()?.disabled || button()?.getAttribute("aria-disabled") === "true").toBeFalsy()));
  await press(button());
  await until("the save to be sent", holds(() => expect(savedDays(api).length).toBeGreaterThan(0)));
  await flushed();
}

describe.each(/** @type {const} */ (["desk", "phone"]))("the reminders row, on the %s", (surface) => {
  /** @param {Parameters<typeof mountHome>[0] extends infer H ? Omit<H, "surface"> : never} [how] */
  const mount = (how = {}) => mountHome({ surface, ...how });

  /* ── the read view (12) ─────────────────────────────────────────────── */
  describe("the read view always shows the row (12)", () => {
    it("a blank item reads the quiet line `from Settings · 14d · 3d`", async () => {
      const { scope } = await mount();
      expect(rowValue(scope())).toBe("from Settings · 14d · 3d");
      const row = /** @type {Element} */ (remRow(scope()));
      const quiet = [row, ...row.querySelectorAll("*")].some((one) => /\b(quiet|unset)\b/u.test(one.getAttribute("class") ?? ""));
      expect(quiet, "the line wears the quiet 'not set' ink").toBe(true);
    });

    it("an item with its own days reads `21d before · 7d before`", async () => {
      const { scope } = await mount({ days: [21, 7] });
      expect(rowValue(scope())).toBe("21d before · 7d before");
    });

    it("when the pair cannot be read, a blank item reads `from Settings`", async () => {
      const { scope } = await mount({ pairs: ["down"] });
      expect(rowValue(scope())).toBe(SETTINGS);
    });
  });

  /* ── the blank row's words (2, pair rules) ──────────────────────────── */
  describe("the blank row's words (2)", () => {
    it.each([
      ["both set, 30 and 7", { first: 30, final: 7 }, "from Settings · 30d · 7d"],
      ["the first unset takes 14", { first: null, final: 7 }, "from Settings · 14d · 7d"],
      ["the final unset takes 3", { first: 30, final: null }, "from Settings · 30d · 3d"],
      ["both unset take 14 and 3", { first: null, final: null }, "from Settings · 14d · 3d"],
      ["equal halves are one day", { first: 7, final: 7 }, "from Settings · 7d"],
      ["a final of 0 is on the day", { first: 14, final: 0 }, "from Settings · 14d · on the day"],
    ])("%s", async (_name, pair, words) => {
      const { scope } = await mount({ pairs: [pair] });
      await edit(scope());
      expect(rowValue(scope())).toBe(words);
    });

    it("furthest first, whichever slot holds it", async () => {
      const { scope } = await mount({ pairs: [{ first: 3, final: 30 }] });
      await edit(scope());
      expect(rowValue(scope())).toBe("from Settings · 30d · 3d");
    });

    it("when the pair cannot be read the row reads `from Settings` with no days (13)", async () => {
      const { scope } = await mount({ pairs: ["down"] });
      await edit(scope());
      expect(rowValue(scope())).toBe(SETTINGS);
    });

    it("with its own days the row reads as today (3)", async () => {
      const { scope } = await mount({ days: [21, 7] });
      await edit(scope());
      expect(rowValue(scope())).toBe("21d before · 7d before");
    });
  });

  /* ── the row is a chosen value (1) ──────────────────────────────────── */
  describe("the row is a chosen value (1)", () => {
    it("is a button with a chevron that opens a dialog, and free text is gone", async () => {
      const { scope } = await mount();
      await edit(scope());
      const button = rowButton(scope());
      expect(button.getAttribute("aria-haspopup")).toBe("dialog");
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(button.querySelector("svg"), "the chevron").not.toBeNull();
      expect(remRow(scope())?.querySelector('[contenteditable], [data-ed="reminders"]'), "no free text").toBeNull();
    });

    it("pressing it opens the reminders chooser and lights the row; Escape closes it", async () => {
      const { scope } = await mount();
      await edit(scope());
      await openChooser(scope());
      expect(rowButton(scope()).getAttribute("aria-expanded")).toBe("true");
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await flushed();
      expect(chooser(), "Escape closes the card").toBeNull();
      expect(rowButton(scope()).getAttribute("aria-expanded")).toBe("false");
    });

    it("the card's close button closes it (10)", async () => {
      const { scope } = await mount();
      await edit(scope());
      const card = await openChooser(scope());
      await press(buttonNamed(card, /^close\b/iu));
      expect(chooser()).toBeNull();
    });

    it("Enter in the reference line still moves on to the reminders row", async () => {
      const { scope } = await mount();
      await edit(scope());
      const reference = /** @type {HTMLElement} */ (scope().querySelector('[data-ed="reference"]'));
      reference.focus();
      reference.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await flushed();
      expect(remRow(scope())?.contains(document.activeElement)).toBe(true);
    });
  });

  /* ── the chooser on a blank item (4, 5, 6, 7) ───────────────────────── */
  describe("the chooser on a blank item", () => {
    it("lights the pair 14 and 3: aria-pressed plus data-from, not the item's own (4)", async () => {
      const { scope } = await mount();
      await edit(scope());
      const card = await openChooser(scope());
      expect(edged(card)).toEqual([3, 14]);
      for (const day of [3, 14]) expect(chipFor(card, day)?.getAttribute("aria-pressed"), `${day}d is on`).toBe("true");
      expect(own(card), "none is the item's own yet").toEqual([]);
    });

    it("a pair day that is no preset (10) stands on the scale as a typed day: data-extra with its cross (4)", async () => {
      const { scope } = await mount({ pairs: [{ first: 10, final: 3 }] });
      await edit(scope());
      const card = await openChooser(scope());
      expect(chips(card).map((one) => dayOf(one))).toEqual([1, 3, 7, 10, 14, 30, 60, 90]);
      expect(edged(card), "the typed 10 wears the Settings edge too (#1990 G/W-F3)").toEqual([3, 10]);
      expect(chipFor(card, 3)?.getAttribute("aria-pressed")).toBe("true");
      const ten = chipFor(card, 10);
      expect(ten?.hasAttribute("data-extra"), "drawn as a typed day").toBe(true);
      expect(ten?.textContent).toContain("×");
    });

    /* #1990 (G/W-F3): an extra chip that comes from the Settings pair carries data-from, like its siblings, and keeps its cross. */
    it("a pair day that is no preset carries data-from, as the preset chips do, and keeps its cross (#1990 G/W-F3)", async () => {
      const { scope } = await mount({ pairs: [{ first: 10, final: 3 }] });
      await edit(scope());
      const card = await openChooser(scope());
      const ten = chipFor(card, 10);
      expect(ten?.hasAttribute("data-extra")).toBe(true);
      expect(ten?.hasAttribute("data-from"), "the extra chip is the default's, not the item's own").toBe(true);
      expect(ten?.getAttribute("data-from")).toBe("");
      expect(ten?.textContent).toContain("×");
      expect(edged(card)).toEqual([3, 10]);
      expect(own(card), "neither is the item's own yet").toEqual([]);
    });

    it("an item's own typed day carries no data-from (#1990 G/W-F3)", async () => {
      const { scope } = await mount({ days: [21, 7] });
      await edit(scope());
      const card = await openChooser(scope());
      const typed = chipFor(card, 21);
      expect(typed?.hasAttribute("data-extra")).toBe(true);
      expect(typed?.hasAttribute("data-from")).toBe(false);
      expect(edged(card)).toEqual([]);
    });

    it("equal halves light one day edged (4)", async () => {
      const { scope } = await mount({ pairs: [{ first: 7, final: 7 }] });
      await edit(scope());
      expect(edged(await openChooser(scope()))).toEqual([7]);
    });

    it("says `from your Settings · press to change` at rest (5)", async () => {
      const { scope } = await mount();
      await edit(scope());
      await openChooser(scope());
      expect(cardWords()).toContain("from your Settings · press to change");
    });

    it("the foot gives the pair's days and the dates they land on, as for chosen days (5)", async () => {
      const { scope } = await mount();
      await edit(scope());
      await openChooser(scope());
      expect(cardWords()).toContain("3 d and 14 d before");
      expect(cardWords()).toContain("15 Aug");
      expect(cardWords()).toContain("26 Aug");
    });

    it("has no `use Settings warnings` button while blank (9)", async () => {
      const { scope } = await mount();
      await edit(scope());
      const card = await openChooser(scope());
      expect(buttonNamed(card, /use Settings warnings/iu)).toBeNull();
    });

    it("pressing 30 toggles from what is lit: 30, 14 and 3, filled, now the item's own (6)", async () => {
      const { scope } = await mount();
      await edit(scope());
      const card = await openChooser(scope());
      await press(chipFor(card, 30));
      expect(chooser(), "a chip press does not close the card (10)").not.toBeNull();
      expect(own(chooser())).toEqual([3, 14, 30]);
      expect(edged(chooser()), "no chip is edged any more").toEqual([]);
      expect(chipFor(chooser(), 30)?.getAttribute("aria-pressed")).toBe("true");
      expect(cardWords()).not.toContain("from your Settings");
      expect(rowValue(scope())).toBe("30d before · 14d before · 3d before");
    });

    it("pressing 14 leaves 3 alone, filled (6)", async () => {
      const { scope } = await mount();
      await edit(scope());
      const card = await openChooser(scope());
      await press(chipFor(card, 14));
      expect(own(chooser())).toEqual([3]);
      expect(edged(chooser())).toEqual([]);
      expect(rowValue(scope())).toBe("3d before");
    });

    it("the other field works the same way: 21 gives 21, 14 and 3 (6)", async () => {
      const { scope } = await mount();
      await edit(scope());
      await openChooser(scope());
      await typeDay("21");
      expect(own(chooser())).toEqual([3, 14, 21]);
      expect(edged(chooser())).toEqual([]);
      expect(rowValue(scope())).toBe("21d before · 14d before · 3d before");
    });

    it("typing a lit pair day says `14 d is already chosen` and keeps the item blank (6)", async () => {
      const { scope } = await mount();
      await edit(scope());
      await openChooser(scope());
      await typeDay("14");
      expect(cardWords()).toContain("14 d is already chosen");
      expect(edged(chooser()), "the Settings days stay edged").toEqual([3, 14]);
      expect(own(chooser())).toEqual([]);
      expect(rowValue(scope())).toBe("from Settings · 14d · 3d");
    });

    it("the cap of 8 counts what is lit, the pair's days included (6)", async () => {
      const { scope } = await mount();
      await edit(scope());
      await openChooser(scope());
      for (const day of [1, 7, 30, 60, 90]) await press(chipFor(chooser(), day));
      expect(own(chooser())).toEqual([1, 3, 7, 14, 30, 60, 90]);
      expect(field(chooser())?.disabled, "seven lit: one more fits").toBe(false);
      await typeDay("21");
      expect(own(chooser()).length, "14 and 3 from Settings and six pressed").toBe(8);
      expect(field(chooser())?.disabled, "eight lit: the field closes").toBe(true);
      expect(cardWords()).toMatch(/8 at most/u);
    });

    it("a 0 in the pair has no chip, is named in words, and carries over once the item has days of its own (7)", async () => {
      const { scope } = await mount({ pairs: [{ first: 14, final: 0 }] });
      await edit(scope());
      const card = await openChooser(scope());
      expect(chips(card).map((one) => dayOf(one))).toEqual([1, 3, 7, 14, 30, 60, 90]);
      expect(edged(card)).toEqual([14]);
      expect(cardWords()).toContain("on the day");
      await press(chipFor(chooser(), 30));
      expect(own(chooser())).toEqual([14, 30]);
      expect(cardWords(), "the on-the-day warning carries over (#2102)").toContain("on the day");
      expect(rowValue(scope())).toBe("30d before · 14d before · on the day");
    });
  });

  /* ── the chooser with days of its own (8, 9) ────────────────────────── */
  describe("the chooser with days of its own", () => {
    it("is the Add form's chooser: filled chips, nothing edged, the foot, no Settings line (8)", async () => {
      const { scope } = await mount({ days: [21, 7] });
      await edit(scope());
      const card = await openChooser(scope());
      expect(own(card)).toEqual([7, 21]);
      expect(edged(card)).toEqual([]);
      expect(chipFor(card, 7)?.getAttribute("aria-pressed")).toBe("true");
      expect(cardWords()).not.toContain("from your Settings");
      expect(cardWords()).toContain("7 d and 21 d before");
      expect(cardWords()).toContain("8 Aug");
      expect(cardWords()).toContain("22 Aug");
    });

    it("a press toggles one off, and a typed day is added (8)", async () => {
      const { scope } = await mount({ days: [21, 7] });
      await edit(scope());
      await openChooser(scope());
      await press(chipFor(chooser(), 7));
      expect(own(chooser())).toEqual([21]);
      await typeDay("14");
      expect(own(chooser())).toEqual([14, 21]);
      expect(rowValue(scope())).toBe("21d before · 14d before");
    });

    it("shows `use Settings warnings` under the foot as a button (9)", async () => {
      const { scope } = await mount({ days: [21, 7] });
      await edit(scope());
      const card = await openChooser(scope());
      const button = buttonNamed(card, /use Settings warnings/iu);
      expect(button, "the button stands").not.toBeNull();
      const foot = /** @type {Element} */ (card).querySelector(".foot");
      if (foot) expect(foot.compareDocumentPosition(/** @type {Node} */ (button)) & Node.DOCUMENT_POSITION_FOLLOWING, "after the foot").toBeTruthy();
    });

    it("shows it after the first press made a blank item's days its own, and not before (9)", async () => {
      const { scope } = await mount();
      await edit(scope());
      await openChooser(scope());
      expect(buttonNamed(chooser(), /use Settings warnings/iu)).toBeNull();
      await press(chipFor(chooser(), 30));
      expect(buttonNamed(chooser(), /use Settings warnings/iu)).not.toBeNull();
    });

    it("pressing it makes the item blank: the pair edged again, the line back, the button gone, the card open (9)", async () => {
      const { scope } = await mount({ days: [21, 7] });
      await edit(scope());
      await openChooser(scope());
      await press(buttonNamed(chooser(), /use Settings warnings/iu));
      expect(chooser(), "the card stays open").not.toBeNull();
      expect(edged(chooser())).toEqual([3, 14]);
      expect(own(chooser())).toEqual([]);
      expect(cardWords()).toContain("from your Settings · press to change");
      expect(buttonNamed(chooser(), /use Settings warnings/iu), "the button goes").toBeNull();
      expect(rowValue(scope())).toBe("from Settings · 14d · 3d");
    });
  });

  /* ── closing (10) ───────────────────────────────────────────────────── */
  it("Escape closes the card with days of its own too (10)", async () => {
    const { scope } = await mount({ days: [21, 7] });
    await edit(scope());
    await openChooser(scope());
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await flushed();
    expect(chooser()).toBeNull();
  });

  /* ── saving (11) ────────────────────────────────────────────────────── */
  describe("saving (11)", () => {
    it("a blank item left alone sends [] so the member's Settings apply", async () => {
      const { scope, api } = await mount();
      await edit(scope());
      await save(scope(), api);
      const sent = savedDays(api);
      expect(sent.length, "a save was sent").toBeGreaterThan(0);
      for (const days of sent) expect(days).toEqual([]);
    });

    it("a blank item opened in the chooser and never pressed still sends []", async () => {
      const { scope, api } = await mount();
      await edit(scope());
      await openChooser(scope());
      await save(scope(), api);
      const sent = savedDays(api);
      expect(sent.length).toBeGreaterThan(0);
      for (const days of sent) expect(days).toEqual([]);
    });

    it("after 30 is pressed on 14/3, sends the item's own days 30, 14 and 3", async () => {
      const { scope, api } = await mount();
      await edit(scope());
      await openChooser(scope());
      await press(chipFor(chooser(), 30));
      await save(scope(), api);
      const sent = savedDays(api).map((days) => [...(days ?? [])].sort((a, b) => a - b));
      expect(sent).toEqual([[3, 14, 30]]);
    });

    it("an item with days of its own, untouched, sends them", async () => {
      const { scope, api } = await mount({ days: [21, 7] });
      await edit(scope());
      await save(scope(), api);
      expect(savedDays(api).map((days) => [...(days ?? [])].sort((a, b) => a - b))).toEqual([[7, 21]]);
    });

    it("`use Settings warnings` then save sends []", async () => {
      const { scope, api } = await mount({ days: [21, 7] });
      await edit(scope());
      await openChooser(scope());
      await press(buttonNamed(chooser(), /use Settings warnings/iu));
      await save(scope(), api);
      expect(savedDays(api)).toEqual([[]]);
    });

    it("cancel discards: nothing is sent and the read view is as it was", async () => {
      const { scope, api } = await mount();
      await edit(scope());
      await openChooser(scope());
      await press(chipFor(chooser(), 30));
      for (let tries = 0; tries < 2 && scope().querySelector("[data-edit-rows]"); tries += 1) {
        await press([...scope().querySelectorAll("button")].find((one) => /^(cancel|discard changes\?)$/u.test(norm(one.textContent))) ?? null);
      }
      expect(scope().querySelector("[data-edit-rows]"), "back to reading").toBeNull();
      expect(savedDays(api)).toEqual([]);
      expect(rowValue(scope())).toBe("from Settings · 14d · 3d");
    });
  });

  /* ── the pair cannot be read (13, 14) ───────────────────────────────── */
  describe("when the Settings request fails (13, 14)", () => {
    it("the chooser on a blank item lights nothing, disables chips and the field, and says why with `try again`", async () => {
      const { scope } = await mount({ pairs: ["down"] });
      await edit(scope());
      const card = await openChooser(scope());
      expect(edged(card)).toEqual([]);
      expect(own(card)).toEqual([]);
      expect(chips(card).length, "the scale is still drawn").toBeGreaterThan(0);
      expect(chips(card).every((one) => one.disabled), "every chip is disabled").toBe(true);
      expect(field(card)?.disabled, "the field is disabled").toBe(true);
      expect(cardWords()).toContain("your Settings warnings could not be read · try again");
      const again = buttonNamed(card, /^try again$/iu);
      expect(again, "`try again` is a button").not.toBeNull();
    });

    it("a press on a disabled chip changes nothing", async () => {
      const { scope } = await mount({ pairs: ["down"] });
      await edit(scope());
      const card = await openChooser(scope());
      await press(chipFor(card, 30));
      expect(own(chooser())).toEqual([]);
      expect(rowValue(scope())).toBe(SETTINGS);
    });

    it("`try again` asks again, and once the pair loads the chooser is as for a readable pair (4-7)", async () => {
      const { scope, reminderReads } = await mount({ pairs: ["down", { first: 14, final: 3 }] });
      await edit(scope());
      const card = await openChooser(scope());
      const before = reminderReads();
      await press(buttonNamed(card, /^try again$/iu));
      await until("the request to have been made again", holds(() => expect(reminderReads()).toBeGreaterThan(before)));
      await flushed();
      expect(edged(chooser())).toEqual([3, 14]);
      expect(chips(chooser()).every((one) => !one.disabled), "chips enabled").toBe(true);
      expect(field(chooser())?.disabled).toBe(false);
      expect(cardWords()).toContain("from your Settings · press to change");
      expect(cardWords()).not.toContain("could not be read");
      expect(rowValue(scope())).toBe("from Settings · 14d · 3d");
      await press(chipFor(chooser(), 30));
      expect(own(chooser())).toEqual([3, 14, 30]);
    });

    it("`try again` that fails again leaves the card as it was", async () => {
      const { scope } = await mount({ pairs: ["down"] });
      await edit(scope());
      const card = await openChooser(scope());
      await press(buttonNamed(card, /^try again$/iu));
      await flushed();
      expect(cardWords()).toContain("your Settings warnings could not be read · try again");
      expect(edged(chooser())).toEqual([]);
    });

    it("an item with days of its own is not affected (8)", async () => {
      const { scope } = await mount({ days: [21, 7], pairs: ["down"] });
      await edit(scope());
      const card = await openChooser(scope());
      expect(own(card)).toEqual([7, 21]);
      expect(chips(card).every((one) => !one.disabled)).toBe(true);
      expect(field(card)?.disabled).toBe(false);
      expect(cardWords()).not.toContain("could not be read");
      expect(buttonNamed(card, /^try again$/iu)).toBeNull();
      expect(buttonNamed(card, /use Settings warnings/iu)).not.toBeNull();
    });
  });
});

/* ══ the review fixes (15-17) ══════════════════════════════════════════════ */
describe.each(/** @type {const} */ (["desk", "phone"]))("the review fixes, on the %s", (surface) => {
  /** @param {Parameters<typeof mountHome>[0] extends infer H ? Omit<H, "surface"> : never} [how] */
  const mount = (how = {}) => mountHome({ surface, ...how });
  const A_MINUTE = 61_000;
  const focusedChip = () => chips(chooser()).find((one) => one === document.activeElement) ?? null;
  const firstChip = () => chips(chooser()).find((one) => !one.disabled) ?? null;
  const cancelEdit = async (/** @type {HTMLElement} */ scope) => {
    await press([...scope.querySelectorAll("button")].find((one) => norm(one.textContent) === "cancel") ?? null);
    await until("back to reading", holds(() => expect(scope.querySelector("[data-edit-rows]")).toBeNull()));
  };
  /** Reads the pair once, leaves editing, and lets the minute pass: the next edit reads again. */
  async function aged(/** @type {Pair[]} */ pairs) {
    vi.useFakeTimers({ toFake: ["Date"] });
    const mounted = await mount({ pairs });
    await edit(mounted.scope());
    expect(rowValue(mounted.scope())).toBe("from Settings · 14d · 3d");
    await cancelEdit(mounted.scope());
    vi.setSystemTime(Date.now() + A_MINUTE);
    return mounted;
  }
  afterEach(() => { vi.useRealTimers(); });

  describe("a re-read keeps a good pair (15)", () => {
    it("while the re-read is on its way the row keeps its days and the chooser stays usable", async () => {
      const { scope, reminderReads } = await aged([{ first: 14, final: 3 }, "hold"]);
      const before = reminderReads();
      await edit(scope());
      await until("the re-read to be asked", holds(() => expect(reminderReads()).toBeGreaterThan(before)));
      expect(rowValue(scope()), "no flicker to bare `from Settings`").toBe("from Settings · 14d · 3d");
      const card = await openChooser(scope());
      expect(edged(card)).toEqual([3, 14]);
      expect(chips(card).every((one) => !one.disabled), "chips are not disabled").toBe(true);
      expect(field(card)?.disabled).toBe(false);
      expect(cardWords()).toContain("from your Settings · press to change");
    });

    it("a failed re-read keeps the good pair, with no `could not be read` and no `try again`", async () => {
      const { scope, reminderReads } = await aged([{ first: 14, final: 3 }, "down"]);
      const before = reminderReads();
      await edit(scope());
      await until("the re-read to be asked", holds(() => expect(reminderReads()).toBeGreaterThan(before)));
      await flushed();
      expect(rowValue(scope())).toBe("from Settings · 14d · 3d");
      const card = await openChooser(scope());
      expect(edged(card)).toEqual([3, 14]);
      expect(chips(card).every((one) => !one.disabled)).toBe(true);
      expect(cardWords()).not.toContain("could not be read");
      expect(buttonNamed(card, /^try again$/iu)).toBeNull();
    });

    it("a re-read that answers a changed pair shows the new days", async () => {
      const { scope } = await aged([{ first: 14, final: 3 }, { first: 30, final: 7 }]);
      await edit(scope());
      await until("the new pair to show", holds(() => expect(rowValue(scope())).toBe("from Settings · 30d · 7d")));
    });
  });

  describe("the pair belongs to the signed-in member (16)", () => {
    it("one drawer, one read: the pair is asked of Settings once however many drawers the screen holds", async () => {
      const { scope, reminderReads } = await mount();
      await edit(scope());
      await openChooser(scope());
      expect(edged(chooser())).toEqual([3, 14]);
      expect(reminderReads()).toBe(1);
    });

    it("opening a second item's drawer keeps the pair and asks again for nothing", async () => {
      const { scope, reminderReads } = await mount({ also: ["i-boiler"] });
      await edit(scope());
      expect(rowValue(scope())).toBe("from Settings · 14d · 3d");
      const other = /** @type {HTMLElement} */ (surface === "phone"
        ? document.querySelector('[data-row-key="i-boiler"]')
        : null);
      if (surface === "phone") {
        /** @type {HTMLElement} */ (other.querySelector("[data-row-face]")).click();
        await flushed();
        await edit(other);
        expect(rowValue(other), "the second drawer says the pair at once").toBe("from Settings · 14d · 3d");
        await openChooser(other);
        expect(edged(chooser())).toEqual([3, 14]);
      }
      expect(rowValue(scope()), "the first still has it").toBe("from Settings · 14d · 3d");
      expect(reminderReads()).toBe(1);
    });

    it("a different member never sees the previous member's days", async () => {
      const first = await mount({ user: "u-first", pairs: [{ first: 30, final: 7 }] });
      await edit(first.scope());
      expect(rowValue(first.scope())).toBe("from Settings · 30d · 7d");
      loader.unmount();
      const second = await mount({ user: "u-second", pairs: ["hold"] });
      expect(remRow(second.scope())?.textContent ?? "", "while the second member's pair is on its way").not.toMatch(/30d|7d/u);
      await edit(second.scope());
      expect(rowValue(second.scope())).not.toMatch(/30d|7d/u);
      const card = await openChooser(second.scope());
      expect(own(card)).toEqual([]);
      expect(edged(card), "nothing of the first member's is lit").toEqual([]);
      await second.release();
      await until("the second member's own pair", holds(() => expect(rowValue(second.scope())).toBe("from Settings · 14d · 3d")));
    });
  });

  describe("focus (17)", () => {
    it("after `use Settings warnings`, focus is on the first enabled chip", async () => {
      const { scope } = await mount({ days: [21, 7] });
      await edit(scope());
      await openChooser(scope());
      await press(buttonNamed(chooser(), /use Settings warnings/iu));
      await until("focus on the first chip", holds(() => expect(document.activeElement).toBe(firstChip())));
      expect(focusedChip(), "a chip holds focus").not.toBeNull();
      expect(dayOf(/** @type {Element} */ (focusedChip()))).toBe(1);
    });

    it("a card opened while the pair loads takes focus on the first enabled chip once it is ready", async () => {
      const { scope, release } = await mount({ pairs: ["hold"] });
      await edit(scope());
      await openChooser(scope());
      expect(chips(chooser()).every((one) => one.disabled), "nothing to focus yet").toBe(true);
      await release();
      await until("the pair to be ready", holds(() => expect(edged(chooser())).toEqual([3, 14])));
      await until("focus on the first chip", holds(() => expect(document.activeElement).toBe(firstChip())));
      expect(dayOf(/** @type {Element} */ (document.activeElement))).toBe(1);
    });

    /* #1990 (note 83982): the ready move only takes focus from where it was left (that element, or the page body). */
    it("a card opened while the pair loads leaves focus where the person put it when the pair is ready", async () => {
      const { scope, release } = await mount({ pairs: ["hold"] });
      await edit(scope());
      await openChooser(scope());
      /* where focus was when the grid first drew not ready, then the card's own close button: a place focus is really moved to */
      const wasOn = document.activeElement;
      const other = /** @type {HTMLElement | null} */ (chooser()?.querySelector(".close") ?? null);
      expect(other, "the card's own close button to move to").not.toBeNull();
      /** @type {HTMLElement} */ (other).focus();
      expect(document.activeElement, "focus really moved away from where it was").not.toBe(wasOn);
      expect(document.activeElement).toBe(other);
      await release();
      await until("the pair to be ready", holds(() => expect(edged(chooser())).toEqual([3, 14])));
      await flushed();
      await flushed();
      expect(document.activeElement, "focus stayed where the person put it").toBe(other);
    });

    it("a card opened while the pair loads, with focus untouched, still moves it to the first chip on ready (control)", async () => {
      const { scope, release } = await mount({ pairs: ["hold"] });
      await edit(scope());
      await openChooser(scope());
      await release();
      await until("focus on the first chip", holds(() => expect(document.activeElement).toBe(firstChip())));
    });

    it("a card opened after a failed read takes focus on the first enabled chip once `try again` loads the pair", async () => {
      const { scope } = await mount({ pairs: ["down", { first: 14, final: 3 }] });
      await edit(scope());
      const card = await openChooser(scope());
      await press(buttonNamed(card, /^try again$/iu));
      await until("the pair to be ready", holds(() => expect(edged(chooser())).toEqual([3, 14])));
      await until("focus on the first chip", holds(() => expect(document.activeElement).toBe(firstChip())));
      expect(dayOf(/** @type {Element} */ (document.activeElement))).toBe(1);
    });
  });
});

/* ══ a session lookup that hangs or fails (20) ════════════════════════════ */
/*
 * The limit is the product's real 3 s, driven by a fake clock (#2119): no wall
 * time is allowed for mounting or drawing, so a slow host cannot move a result.
 * `startClock` fakes setTimeout, clearTimeout and Date from where it is called
 * (after the mount, for a read the test starts itself); `fakeOnlyTheLimit`
 * sends just the product's 3000 ms timer to the fake clock, so a read that
 * starts inside the mount is on it too while the page still draws on real
 * timers. Fake time moves only by `advance`.
 */
describe.each(/** @type {const} */ (["desk", "phone"]))("the Settings read's 3 s limit covers the session lookup, on the %s", (surface) => {
  const LIMIT = 3000;
  const FAILED = "your Settings warnings could not be read · try again";
  /** From here the limit's timers are fake. After the mount, which needs real ones to draw the page. */
  const startClock = () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    clock = true;
  };
  /**
   * For a read that starts inside the mount (the desk's drawer asks as it is
   * drawn): the page needs real timers to draw, so only the timer armed from
   * member-pair.svelte.js (the product's limit, whatever its delay) is taken
   * over, by a hand-kept clock that `tickLimit` moves; every other timer stays
   * real. A limit other than 3 s then fires at the wrong tick, not late in real time.
   * @type {{ at: number, run: () => void }[]}
   */
  const limitTimers = [];
  let limitNow = 0;
  const takeOverTheLimit = () => {
    limitTimers.length = 0;
    limitNow = 0;
    vi.stubGlobal("setTimeout", (/** @type {(...a: any[]) => void} */ fn, /** @type {number | undefined} */ ms, /** @type {any[]} */ ...rest) => {
      if (!/member-pair/u.test(new Error().stack ?? "")) return realSetTimeout(fn, ms, ...rest);
      const timer = { at: limitNow + ms, run: () => fn(...rest) };
      limitTimers.push(timer);
      return timer;
    });
    vi.stubGlobal("clearTimeout", (/** @type {any} */ timer) => {
      const at = limitTimers.indexOf(timer);
      if (at >= 0) limitTimers.splice(at, 1); else realClearTimeout(timer);
    });
  };
  /** Moves the hand-kept clock by `ms`, runs what falls due, and lets the page draw. @param {number} ms */
  const tickLimit = async (ms) => {
    limitNow += ms;
    for (const due of limitTimers.filter((one) => one.at <= limitNow)) { limitTimers.splice(limitTimers.indexOf(due), 1); due.run(); }
    await flushed();
  };
  afterEach(() => {
    clock = false;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const sessionCalls = (/** @type {{ calls: any[] }} */ api) => api.calls.filter((c) => c.path === "/api/auth/session").length;

  it("with no pair read yet, a session call that hangs from the start is still loading just before the limit and ends `failed` at it, and `try again` works", async () => {
    /* the read starts as the page mounts, so the limit's timer is on the fake clock from there */
    takeOverTheLimit();
    const { scope, session } = await mountHome({ surface, sessionMode: "hangPair" });
    await edit(scope());
    await openChooser(scope());
    expect(limitTimers.length, "the hand clock holds the limit's timer, so the limit is not timed on the real clock").toBeGreaterThan(0);
    await tickLimit(LIMIT - 1);
    expect(cardWords(), "one tick before the limit the card is still loading").not.toContain("could not be read");
    expect(chips(chooser()).every((one) => one.disabled)).toBe(true);
    await tickLimit(1);
    await wait("the card to say the Settings warnings could not be read", holds(() => expect(cardWords()).toContain(FAILED)));
    expect(rowValue(scope())).toBe(SETTINGS);
    expect(chips(chooser()).every((one) => one.disabled)).toBe(true);
    session.mode = "ok";
    await press(buttonNamed(chooser(), /^try again$/iu));
    await wait("the pair to load on try again", holds(() => expect(edged(chooser())).toEqual([3, 14])));
    expect(rowValue(scope())).toBe("from Settings · 14d · 3d");
  });

  it("with no pair read yet, a session call that hangs on `try again` is still loading just before the limit and ends `failed` at it, and `try again` works", async () => {
    /* the first read fails at once, so no pair is read; the hang starts at `try again`, on the fake clock */
    const { scope, session } = await mountHome({ surface, sessionMode: "down" });
    await edit(scope());
    await openChooser(scope());
    await wait("the first read to fail", holds(() => expect(cardWords()).toContain(FAILED)));
    startClock();
    session.mode = "hang";
    await press(buttonNamed(chooser(), /^try again$/iu));
    await advance(LIMIT - 1);
    expect(cardWords(), "one tick before the limit the card is still loading").not.toContain("could not be read");
    expect(chips(chooser()).every((one) => one.disabled)).toBe(true);
    await advance(1);
    await wait("the card to say the Settings warnings could not be read", holds(() => expect(cardWords()).toContain(FAILED)));
    expect(rowValue(scope())).toBe(SETTINGS);
    expect(chips(chooser()).every((one) => one.disabled)).toBe(true);
    session.mode = "ok";
    await press(buttonNamed(chooser(), /^try again$/iu));
    await wait("the pair to load on try again", holds(() => expect(edged(chooser())).toEqual([3, 14])));
    expect(rowValue(scope())).toBe("from Settings · 14d · 3d");
  });

  it("with no pair read yet, a session call that fails from the start ends `failed` without waiting for the limit, and `try again` works", async () => {
    const { scope, session, api } = await mountHome({ surface, sessionMode: "down" });
    await edit(scope());
    const card = await openChooser(scope());
    await wait("the card to say the Settings warnings could not be read", holds(() => expect(cardWords()).toContain(FAILED)));
    expect(rowValue(scope())).toBe(SETTINGS);
    expect(chips(card).every((one) => one.disabled)).toBe(true);
    expect(api.calls.filter((c) => c.path === "/api/settings/reminders"), "the Settings read is never reached").toEqual([]);
    session.mode = "ok";
    await press(buttonNamed(chooser(), /^try again$/iu));
    await wait("the pair to load on try again", holds(() => expect(edged(chooser())).toEqual([3, 14])));
    expect(rowValue(scope())).toBe("from Settings · 14d · 3d");
  });

  it.each(/** @type {const} */ ([["hangs", "hang"], ["fails", "down"]]))("with a good pair already read, a session call that then %s leaves the row and chooser as they were (15)", async (_what, mode) => {
    const { scope, session, api } = await mountHome({ surface });
    await edit(scope());
    expect(rowValue(scope())).toBe("from Settings · 14d · 3d");
    startClock();
    await press([...scope().querySelectorAll("button")].find((one) => norm(one.textContent) === "cancel") ?? null);
    await wait("back to reading", holds(() => expect(scope().querySelector("[data-edit-rows]")).toBeNull()));
    session.mode = mode;
    const before = sessionCalls(api);
    await advance(61_000);
    await edit(scope());
    expect(sessionCalls(api), "the stale pair is read again, so the session is asked").toBe(before + 1);
    await advance(LIMIT - 1);
    expect(rowValue(scope())).toBe("from Settings · 14d · 3d");
    if (mode === "hang") {
      /* just before the limit the read is still on its way, so a new edit does not ask again: a limit under 3 s would fail here */
      await press([...scope().querySelectorAll("button")].find((one) => norm(one.textContent) === "cancel") ?? null);
      await wait("back to reading", holds(() => expect(scope().querySelector("[data-edit-rows]")).toBeNull()));
      await edit(scope());
      expect(sessionCalls(api), "one tick before the limit the read is still on its way").toBe(before + 1);
    }
    await advance(1);
    expect(rowValue(scope())).toBe("from Settings · 14d · 3d");
    const card = await openChooser(scope());
    expect(edged(card)).toEqual([3, 14]);
    expect(chips(card).every((one) => !one.disabled)).toBe(true);
    expect(cardWords()).not.toContain("could not be read");
    /* the limit has ended the read: another edit asks again (a read still on its way would be left alone) */
    await press(/** @type {Element | null} */ (document.querySelector('[role="dialog"] [aria-label="Close"]')) ?? document.body);
    await press([...scope().querySelectorAll("button")].find((one) => norm(one.textContent) === "cancel") ?? null);
    await wait("back to reading", holds(() => expect(scope().querySelector("[data-edit-rows]")).toBeNull()));
    await edit(scope());
    expect(sessionCalls(api), "once the limit passed the read was over, so a new edit asks again").toBeGreaterThan(before + 1);
  });
});
