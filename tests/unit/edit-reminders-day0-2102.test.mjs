// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { fixtureApi } from "../support/fixture-api.mjs";
import { SESSION_FIXTURE, WORKSPACE_FIXTURE, WORKSPACE_FIXTURE_TODAY } from "../../web/src/lib/data/fixtures/workspace.js";
import { createPageLoader, runtime } from "../support/svelte-page.mjs";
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

const loader = createPageLoader("edit-reminders-day0-2102", {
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
const flushed = async () => {
  const { flushSync } = await runtime();
  for (let turn = 0; turn < 4; turn += 1) { await nextTurn(); flushSync(); }
};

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
  /** How the session lookup answers now: a test sets it. @type {{ mode: "ok" | "hang" | "down" }} */
  const session = { mode: sessionMode };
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
    "GET /api/auth/session": () => session.mode === "hang" ? new Promise(() => {})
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
  await until("the item's drawer to stand", holds(() => expect(scope()).not.toBeNull()));
  await until("its read view to stand", holds(() => expect(scope().querySelector('[aria-label="Edit this item"]')).not.toBeNull()));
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
  await until("the rows to be editable", holds(() => expect(scope.querySelector("[data-edit-rows]")).not.toBeNull()));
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


/*
 * #2102 (audit G, W-F1): a final warning of "on the day" (0) is lost the first
 * time a chip is pressed on a blank item, because the web starts from the Settings
 * days 1 and up. Ruling: the pair carries over whole, an item's own 0 stands on the
 * scale as its own cell reading "on the day" with a cross, and the words say so.
 * Written from the ruling alone; the 2084 file's "0 is dropped" case describes the
 * behaviour being reversed.
 */
describe.each(/** @type {const} */ (["desk", "phone"]))("an on-the-day reminder, on the %s", (surface) => {
  const mount = (/** @type {any} */ how = {}) => mountHome({ surface, ...how });
  const sorted = (/** @type {(number[] | undefined)[]} */ all) => all.map((days) => [...(days ?? [])].sort((a, b) => a - b));

  it("a blank item's first press starts from the whole Settings pair: the saved days hold 0, 14 and 7", async () => {
    const { scope, api } = await mount({ pairs: [{ first: 14, final: 0 }] });
    await edit(scope());
    await openChooser(scope());
    await press(chipFor(chooser(), 7));
    await save(scope(), api);
    expect(sorted(savedDays(api))).toEqual([[0, 7, 14]]);
  });

  it("an item's own 0 stands as a cell reading on the day, lit, with a cross", async () => {
    const { scope } = await mount({ days: [14, 0] });
    await edit(scope());
    const card = await openChooser(scope());
    const cell = buttonNamed(card, /on the day/iu);
    expect(cell, "a cell reading on the day").not.toBeNull();
    expect(cell?.textContent).toContain("×");
    expect(cell?.getAttribute("aria-pressed") === "true" || cell?.hasAttribute("data-extra"), "lit as the item's own").toBe(true);
  });

  it("the cross on the on the day cell removes it: the saved days no longer hold 0", async () => {
    const { scope, api } = await mount({ days: [14, 0] });
    await edit(scope());
    const card = await openChooser(scope());
    await press(buttonNamed(card, /on the day/iu));
    expect(buttonNamed(chooser(), /on the day/iu), "the cell is gone").toBeNull();
    await save(scope(), api);
    expect(sorted(savedDays(api))).toEqual([[14]]);
  });

  it("the row reads on the day for an item's own 0, in the read view and when editing", async () => {
    const { scope } = await mount({ days: [14, 0] });
    expect(rowValue(scope())).toBe("14d before · on the day");
    await edit(scope());
    expect(rowValue(scope())).toBe("14d before · on the day");
  });
});

describe("the reminder words round trip an own 0", () => {
  it("remindersWords says on the day for 0 and remindersOf reads it back", async () => {
    const { remindersOf, remindersWords } = await import("../../web/src/lib/editing/item-draft.js");
    const words = remindersWords([14, 0]);
    expect(words).toBe("14d before · on the day");
    expect(remindersOf(words)).toEqual([14, 0]);
    expect(remindersOf(remindersWords([0]))).toEqual([0]);
  });
});
