/*
 * The administration screen of #2131, mounted in happy-dom over the in-memory
 * Orbit of ./administration-answers.mjs, on the desk or on the phone. Written
 * before the screen was built; it finds things by role and by the words the
 * ratified mock-up shows (design/v19/administration/round-2), never by class.
 *
 * What it needs from the page, and nothing more:
 *   data-administration="desk" / "phone"  on each layout's own outer element
 *     (both may be in the document, with CSS choosing, or only one);
 *   data-severity="bad" / "warn"          on each row of the "Needs you" region.
 *
 *   const screen = administrationScreen("people");
 *   const s = await screen.open({ phone: true, scene: SCENES.trouble });
 *   await s.section("People"); await s.press("invite someone");
 *
 * Words are compared without their white space: a title and the explanation
 * under it are two elements, and happy-dom draws no line between them.
 */
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, vi } from "vitest";

import { subscribeWake } from "$lib/pocket/wake.js";
import { NOW, administrationOrbit } from "./administration-answers.mjs";
import { jsonResponse } from "./fixture-api.mjs";
import { createPageLoader, runtime, settle, web } from "./svelte-page.mjs";

const PAGE = "routes/administration/+page.svelte";
const REACTIVITY = JSON.stringify(join(web, "node_modules/svelte/src/reactivity/index-client.js"));

/* `$app/state` and `$app/navigation` that move: however the page remembers its
   open section (the address, a pushed state, its own variable), a press here
   opens it. What the browser's back button and a reload do is the rig's. */
const APP_STATE = `import { createSubscriber } from ${REACTIVITY};
const seen = createSubscriber((update) => { const at = globalThis.__adminPlace; at.listeners.add(update); return () => at.listeners.delete(update); });
export const page = { get url() { seen(); return new URL(globalThis.__adminPlace.url); }, get state() { seen(); return globalThis.__adminPlace.state; },
  params: {}, data: {}, status: 200, error: null, route: { id: "/administration" } };`;
const APP_NAVIGATION = `const go = (url, state) => { const at = globalThis.__adminPlace; at.url = new URL(url || at.url, at.url).href; at.state = state ?? {};
  history.replaceState(null, "", at.url); for (const update of at.listeners) update(); };
export const pushState = go, replaceState = go;
export const goto = async (url, options) => { globalThis.__svelteTestNavigation.goto(url, options); go(url, options?.state); };
export const beforeNavigate = () => {}, afterNavigate = () => {}, onNavigate = () => {};
export const invalidate = async (...a) => { globalThis.__adminPlace.refreshed.push(a); }, invalidateAll = invalidate;`;

export const LAYOUTS = /** @type {const} */ (["desk", "phone"]);

const squash = (/** @type {string | null | undefined} */ words) => (words ?? "").replace(/\s+/gu, "");
const shown = (/** @type {Element} */ el) => !el.closest("[hidden], [inert], [aria-hidden='true']");
/** What an element is called: as announced, and as seen (a mark hidden from the announcement still counts for the eye). @param {Element} el */
function namesOf(el) {
  const label = el.getAttribute("aria-label");
  if (label) return [squash(label)];
  const copy = /** @type {Element} */ (el.cloneNode(true));
  for (const mark of copy.querySelectorAll("[aria-hidden='true']")) mark.remove();
  return [squash(copy.textContent), squash(el.textContent)];
}
/** A label's own words, without what is typed in or offered by the control inside it. @param {Element} label */
function labelWords(label) {
  const copy = /** @type {Element} */ (label.cloneNode(true));
  for (const control of copy.querySelectorAll("select, input, textarea, button, [aria-hidden='true']")) control.remove();
  return copy.textContent ?? "";
}

/** @param {string} name the test's, for its scratch folder */
export function administrationScreen(name) {
  const loader = createPageLoader(`administration-${name}`, {
    stub: (file) => /\/lib\/Chrome\.svelte$/.test(file),
    stubs: { "$app/state": APP_STATE, "$app/navigation": APP_NAVIGATION },
  });
  beforeAll(() => loader.setup(PAGE));
  afterAll(() => loader.teardown());
  /** @type {(() => void) | null} */
  let quiet = null;
  afterEach(() => {
    loader.unmount();
    quiet?.();
    quiet = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    sessionStorage.clear();
    history.replaceState(null, "", "/");
  });

  return {
    /**
     * @param {{ phone?: boolean, scene?: Parameters<typeof administrationOrbit>[0], at?: string, draft?: Record<string, any>,
     *   before?: (orbit: ReturnType<typeof administrationOrbit>) => void }} [options]
     *   `at`: what follows /administration in the address; `draft`: the form kept in
     *   session storage while its owner was away proving who they are (its own `at` is now unless given); `before`: the Orbit, before the page asks it anything
     */
    async open({ phone = false, scene = {}, at = "", draft, before } = {}) {
      const orbit = administrationOrbit(scene);
      before?.(orbit);
      vi.useFakeTimers({ now: new Date(NOW), toFake: ["Date"] });
      vi.stubGlobal("matchMedia", (/** @type {string} */ query) => ({
        matches: phone, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
      }));
      vi.stubGlobal("fetch", async (/** @type {string | URL | Request} */ input, /** @type {RequestInit} */ init = {}) => {
        const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
        const body = typeof init.body === "string" && init.body ? JSON.parse(init.body) : undefined;
        const answer = await orbit.answer((init.method ?? "GET").toUpperCase(), url.pathname, body);
        return answer ? jsonResponse(answer.json, answer.status)
          : jsonResponse({ error: { code: "not_found", message: `no answer for ${init.method ?? "GET"} ${url.pathname}` } }, 404);
      });
      if (draft) sessionStorage.setItem("orbit-local-user-draft", JSON.stringify({ at: Date.parse(NOW), ...draft }));
      const place = { url: `${location.origin}/administration${at}`, state: {}, listeners: new Set(), refreshed: /** @type {any[]} */ ([]) };
      /** @type {any} */ (globalThis).__adminPlace = place;
      history.replaceState(null, "", `/administration${at}`);
      /** @type {string[]} */
      const wakes = [];
      let standing = true;
      quiet = subscribeWake((entry) => { if (!standing && entry) wakes.push(entry.message); });
      standing = false;

      await loader.mount(PAGE, { data: { fixtures: false } }, { url: place.url });
      const { flushSync } = await runtime();
      const turn = async () => { for (let i = 0; i < 10; i += 1) { await settle(2); flushSync(); } };
      await turn();

      /** The layout's own part of the page. */
      const root = () => {
        const found = document.querySelector(`[data-administration="${phone ? "phone" : "desk"}"]`);
        if (!found) throw new Error(`#2131 is not built: the page has no [data-administration="${phone ? "phone" : "desk"}"]`);
        return /** @type {HTMLElement} */ (found);
      };
      const all = (/** @type {string} */ selector, /** @type {ParentNode} */ scope = root()) =>
        /** @type {HTMLElement[]} */ ([...scope.querySelectorAll(selector)].filter(shown));
      /** The buttons and links whose name is, or else begins with, these words. @param {string} words @param {ParentNode} [scope] */
      const buttons = (words, scope) => {
        const every = all("button, a[href], [role=button]", scope);
        const same = every.filter((el) => namesOf(el).includes(squash(words)));
        return /** @type {HTMLButtonElement[]} */ (same.length ? same : every.filter((el) => namesOf(el).some((name) => name.startsWith(squash(words)))));
      };
      const only = (/** @type {HTMLElement[]} */ found, /** @type {string} */ what) => {
        if (found.length !== 1) throw new Error(`${found.length} of ${what}, not one, in: ${root().textContent?.replace(/\s+/gu, " ").trim()}`);
        return found[0];
      };
      const text = (/** @type {Element} */ el = root()) => (el.textContent ?? "").replace(/\s+/gu, " ").trim();

      const s = {
        orbit, place, wakes, phone, turn, close: () => loader.unmount(), root, all, text, buttons,
        /** Whether these words are on show (in `el`, or the whole layout). @param {string} words @param {Element} [el] */
        has: (words, el = root()) => squash(el.textContent).includes(squash(words)),
        /** What the reader is told after an act: the layout's own words, and the phone's line at the foot. */
        told: () => `${text()} ${wakes.join(" ")}`,
        /** @param {string} words @param {ParentNode} [scope] */
        button: (words, scope) => /** @type {HTMLButtonElement} */ (only(buttons(words, scope), `the button “${words}”`)),
        /** @param {string} words @param {ParentNode} [scope] */
        async press(words, scope) { s.button(words, scope).click(); await turn(); },
        /** Two presses in the same turn, before anything can be redrawn. @param {string} words @param {ParentNode} [scope] */
        async pressTwice(words, scope) { const one = s.button(words, scope); one.click(); one.click(); await turn(); },
        /** @param {string} label @param {ParentNode} [scope] */
        fields: (label, scope) => {
          const labelled = all("label", scope).filter((el) => squash(labelWords(el)) === squash(label))
            .map((el) => (el.getAttribute("for") ? document.getElementById(/** @type {string} */ (el.getAttribute("for"))) : el.querySelector("input, select, textarea")));
          const named = all("input[aria-label], select[aria-label]", scope).filter((el) => squash(el.getAttribute("aria-label")) === squash(label));
          return /** @type {HTMLInputElement[]} */ ([...labelled, ...named].filter(Boolean));
        },
        /** @param {string} label @param {ParentNode} [scope] */
        field: (label, scope) => /** @type {HTMLInputElement} */ (only(s.fields(label, scope), `the field “${label}”`)),
        /** @param {string} label @param {string} value @param {ParentNode} [scope] */
        async fill(label, value, scope) {
          const field = s.field(label, scope);
          field.value = value;
          field.dispatchEvent(new Event("input", { bubbles: true }));
          field.dispatchEvent(new Event("change", { bubbles: true }));
          await turn();
        },
        /** Picks an option of a select by its words. @param {string} label @param {string} words */
        async choose(label, words) {
          const select = /** @type {HTMLSelectElement} */ (/** @type {unknown} */ (s.field(label)));
          const option = [...select.options].find((one) => squash(one.textContent) === squash(words));
          if (!option) throw new Error(`“${label}” offers no “${words}”: ${[...select.options].map((one) => one.textContent).join(", ")}`);
          await s.fill(label, option.value);
        },
        /** What a select offers. @param {string} label */
        options: (label) => [...(/** @type {HTMLSelectElement} */ (/** @type {unknown} */ (s.field(label)))).options].filter((one) => !one.disabled).map((one) => text(one)),
        /** The confirming question. @param {string} title */
        confirms: (title) => all("[role=alertdialog]").filter((el) => squash(el.getAttribute("aria-label")) === squash(title)),
        /** @param {string} title */
        confirm: (title) => only(s.confirms(title), `the question “${title}”`),
        /** The "Needs you" block, or null when nothing does. */
        needs: () => all("section[aria-label='Needs you'], [role=region][aria-label='Needs you']")[0] ?? null,
        /** Its rows, in order. */
        problems: () => { const block = s.needs(); return block ? all("[data-severity]", block) : []; },
        /** The one row that begins so. @param {string} title */
        problem: (title) => only(s.problems().filter((row) => squash(row.textContent).startsWith(squash(title))), `the row “${title}”`),
        /** The nav's button for a section. @param {string} title */
        navButton: (title) => only(all("nav").flatMap((nav) => all("button, a", nav)).filter((el) => squash(nameOf(el)).startsWith(squash(title))), `the section “${title}”`),
        /** Opens a section; on a phone, from the list. @param {string} title */
        async section(title) {
          if (phone && buttons("‹ People").length) await s.press("‹ People");
          if (phone && buttons("‹ Administration").length) await s.press("‹ Administration");
          s.navButton(title).click();
          await turn();
        },
        /** A person's row in the list. @param {string} who */
        row: (who) => only(buttons(who).filter((el) => !el.closest("aside, [role=complementary]")), `the row of ${who}`),
        /** The opened person's card. @param {string} who */
        cards: (who) => all("aside, [role=complementary]").filter((el) => el.getAttribute("aria-label") === who),
        /** @param {string} who */
        card: (who) => only(s.cards(who), `the card of ${who}`),
        /** Opens People and one person in it; answers their card. @param {string} who */
        async person(who) {
          if (phone) await s.section("People");
          s.row(who).click();
          await turn();
          return s.card(who);
        },
        /** Presses the submit button of the form that holds `label`, twice in one turn, with its answer held back. @param {string} words @param {string} key */
        async submitTwice(words, key) {
          const release = orbit.hold(key);
          await s.pressTwice(words);
          const once = orbit.wrote(key).length;
          release();
          await turn();
          return { once, after: orbit.wrote(key).length };
        },
      };
      return s;
    },
  };
}
