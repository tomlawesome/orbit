/*
 * The sign-in door, mounted for real in happy-dom, for the tests of #2172
 * (forgot password). Use inside a test file that starts with
 * `// @vitest-environment happy-dom`.
 *
 * SignIn.svelte, Identity.svelte and RingCard.svelte are the real files.
 * Stood in for: the dawn (it draws the gate's slot and does nothing else), the
 * grain, the door's pictures, the flight's fetch-ahead and `$app/paths`.
 * `fetch` is a plain function the test hands answers to; nothing else is
 * touched. Found by role and visible text, never by id or class.
 */
import { expect, vi } from "vitest";

import { createPageLoader, settle } from "./svelte-page.mjs";

export const SIGN_IN = "lib/flight/SignIn.svelte";
export { settle };

export const loader = createPageLoader("sign-in-door-2172", {
  stubs: {
    "$app/paths": "export const resolve = (path) => path; export const base = '';\n",
    "$lib/door-host.js": "export const image = (path) => '/img/' + path; export const door = {}; export const flightPictures = () => [];\n",
    "./fetch-ahead.js": "export const fetchFlightAhead = () => {};\n",
    "lib/Grain.svelte": "export default function Grain() {}\n",
    "lib/flight/Dawn.svelte": "export default function Dawn(anchor, props) { if (props.children) props.children(anchor); return { light() {} }; }\n",
  },
});

/** The availability answer of a claimed instance, with every method the test names. */
export function availability(more = {}) {
  const { oidc = false, localAccounts = true, passwordReset = true, claimed = true, contactAddress = null, methods, ...rest } = more;
  return {
    configured: true,
    claimed,
    methods: methods ?? { local: true, oidc, localAccounts, secondFactor: false, passwordReset },
    phase: "running",
    encryptionKey: "usable",
    contactAddress,
    ...rest,
  };
}

/**
 * Stands in for `fetch`. `answers` maps a path to a function of the request that returns a Response
 * (or a promise of one); the door's own two reads are answered unless the test overrides them.
 * @param {{ avail?: object, answers?: Record<string, (request: { path: string, method: string, body: any, init: RequestInit }) => any> }} [options]
 */
export function serve(options = {}) {
  /** @type {{ path: string, method: string, body: any, init: RequestInit, search: string, addressBar: string }[]} */
  const requests = [];
  const answers = options.answers ?? {};
  const avail = options.avail ?? availability();
  vi.stubGlobal("fetch", async (/** @type {any} */ url, /** @type {RequestInit} */ init = {}) => {
    const parsed = new URL(String(url?.url ?? url), "http://localhost");
    const path = parsed.pathname;
    let body = null;
    if (typeof init.body === "string") {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    const request = { path, method: (init.method ?? "GET").toUpperCase(), body, init, search: parsed.search, addressBar: location.search };
    requests.push(request);
    if (path in answers) return answers[path](request);
    if (path === "/api/auth/availability") return Response.json(avail);
    if (path === "/api/health") return Response.json({ status: "ready" });
    return Response.json({}, { status: 404 });
  });
  return {
    requests,
    to: (/** @type {string} */ path) => requests.filter((request) => request.path === path),
  };
}

/** Opens the door at `url` (path and query) and lets its two reads finish. */
export async function openDoor(url = "/login") {
  /** @type {any} */ (globalThis).happyDOM.setURL(`http://localhost${url}`);
  const mounted = await loader.mount(SIGN_IN, {}, { url: `http://localhost${url}` });
  await settle(20);
  return mounted;
}

const clean = (/** @type {string | null | undefined} */ text) => (text ?? "").replace(/\s+/gu, " ").trim();
export const textOf = (/** @type {Element} */ node) => clean(node.textContent);

/** Every element a reader could press or read, by role, with its visible text. */
function roleOf(/** @type {Element} */ node) {
  const tag = node.tagName.toLowerCase();
  const given = node.getAttribute("role");
  if (given) return given;
  if (tag === "button") return "button";
  if (tag === "a" && node.hasAttribute("href")) return "link";
  if (/^h[1-6]$/u.test(tag)) return "heading";
  if (tag === "input") {
    const type = (node.getAttribute("type") ?? "text").toLowerCase();
    return type === "password" ? "password" : type === "submit" || type === "button" ? "button" : "textbox";
  }
  return "";
}

/** The accessible name: aria-label, else visible text, else placeholder. */
export function nameOf(/** @type {Element} */ node) {
  return clean(node.getAttribute("aria-label")) || textOf(node) || clean(node.getAttribute("placeholder"));
}

/** All elements with `role` whose name is exactly `name` (a string) or matches it (a RegExp). */
export function all(role, name) {
  return [...document.body.querySelectorAll("*")].filter(
    (node) => roleOf(node) === role && (name === undefined || (name instanceof RegExp ? name.test(nameOf(node)) : nameOf(node) === name)),
  );
}

export function one(role, name) {
  const found = all(role, name);
  expect(found.length, `exactly one ${role} named ${String(name)} (found ${found.length}; the page says: ${textOf(document.body).slice(0, 400)})`).toBe(1);
  return /** @type {HTMLElement} */ (found[0]);
}

export const maybe = (role, name) => all(role, name)[0] ?? null;

/** The page's words, whitespace folded. */
export const words = () => textOf(document.body);

export async function press(/** @type {Element} */ node) {
  /** @type {HTMLElement} */ (node).click();
  await settle(20);
}

/** Types into a field the way a keyboard does: value, then an input event. */
export async function type(/** @type {Element} */ field, value) {
  const input = /** @type {HTMLInputElement} */ (field);
  input.focus();
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settle(4);
}

/** Submits the card's form by pressing its act, as a person pressing Enter or the button would. */
export async function submit(/** @type {Element} */ button) {
  await press(button);
}

/** Pulls `Response`s out of a plain description. */
export const answer = (status, body) =>
  body === undefined ? new Response(null, { status }) : Response.json(body, { status });

/** A pressable of either kind: a quiet line is a button on a card and a link on a page. */
export function control(name) {
  const found = [...all("button", name), ...all("link", name)];
  expect(found.length, `exactly one control named ${String(name)} (found ${found.length}; the page says: ${words().slice(0, 400)})`).toBe(1);
  return /** @type {HTMLElement} */ (found[0]);
}

/** A promise a test settles by hand, so a request can be held in flight. */
export function deferred() {
  /** @type {(value: Response) => void} */
  let resolve = () => {};
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
