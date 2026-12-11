import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Window } from "happy-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTurn } from "../../scripts/test-wait.mjs";

import { svelteCompile } from "../support/svelte-compiled.mjs";

/*
 * #2086: the desk Inbox is one 760-wide centred column -- the relay drawer
 * first, then what is waiting, then Filed -- and the phone gets the same
 * drawer. Written from the build spec before the code exists; harness as
 * inbox-relay-address-copy.test.mjs (the page, with the pocket in the same
 * tree, mounted for real; the data layer stubbed).
 * Not testable here: the drawer's opening animation as drawn (the stylesheet
 * is checked for it instead), and mail arriving later in the visit with no
 * action (nothing in the page re-reads on its own; a removal's re-read is
 * used).
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
const web = createRequire(path.join(ROOT, "web/package.json"));
const compile = await svelteCompile({ compiler: true });
const url = (/** @type {string} */ file) => pathToFileURL(file).href;
const nativeImport = (/** @type {string} */ specifier) => import(/* @vite-ignore */ specifier);

const DOM_GLOBALS = [
  "window", "document", "Node", "Element", "HTMLElement", "SVGElement", "DocumentFragment", "Text", "Comment",
  "HTMLTemplateElement", "HTMLInputElement", "HTMLButtonElement", "HTMLAnchorElement", "Event", "CustomEvent",
  "MouseEvent", "KeyboardEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
  "MutationObserver", "navigator", "location", "history", "sessionStorage", "localStorage", "customElements", "NodeFilter", "Range", "ShadowRoot",
  "matchMedia", "ResizeObserver", "IntersectionObserver", "PointerEvent", "FocusEvent", "AbortController",
];
const win = new Window({ url: "http://orbit.invalid/inbox" });
for (const key of Object.getOwnPropertyNames(win)) if (/^(HTML|SVG)\w*Element$/u.test(key)) DOM_GLOBALS.push(key);
for (const key of DOM_GLOBALS) {
  const value = /** @type {any} */ (win)[key];
  if (value === undefined) continue;
  Object.defineProperty(globalThis, key, { value: typeof value === "function" && !/^[A-Z]/u.test(key) ? value.bind(win) : value, configurable: true, writable: true });
}
Object.defineProperty(globalThis, "window", { value: globalThis, configurable: true, writable: true });
for (const key of ["addEventListener", "removeEventListener", "dispatchEvent"]) {
  Object.defineProperty(globalThis, key, { value: /** @type {any} */ (win)[key].bind(win), configurable: true, writable: true });
}

const SRC = path.join(ROOT, "web/src");

/** @type {string} */
let dir;
/** @type {typeof import("svelte").mount} */
let mount;
/** @type {typeof import("svelte").flushSync} */
let flushSync;
/** @type {typeof import("svelte").unmount} */
let unmount;
/** @type {any} */
let Page;

/** The stand-ins, by the module the sources import ("$lib/..." from web/src/lib). */
const STUBS = {
  "$lib/data/workspace.js": `
    export const readInboxScreen = () => globalThis.__readInbox();
    export const dismissReceipt = (id) => globalThis.__dismissReceipt(id);
    export const approveWithOperation = () => { throw new Error("not under test"); };
    export const wordsOf = (error, fallback) => (error instanceof Error ? error.message : fallback);`,
  "$lib/Chrome.svelte": `<script>let { user = null, current = "", household = null } = $props();</script>`,
  "$lib/sky.js": `export const fillStarTiles = () => {}; export const seededRng = () => () => 0.5; export const TILED_LAYERS = []; export const TILED_SEED = 1;`,
  "$lib/motion.js": `export const prefersReducedMotion = () => true; export const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";`,
  "$lib/pocket/wake.js": `export const wake = (...args) => { globalThis.__wakes.push(args); };`,
  "$lib/pocket/ReviewSheet.svelte": `<script>let { open = $bindable(false) } = $props();</script>`,
  "$lib/pocket/Sheet.svelte": `<script>let { open = $bindable(false) } = $props();</script>`,
  "$lib/pocket/StagedPage.svelte": `<script>let { href = "" } = $props();</script>`,
  "$lib/pocket/Sky.svelte": `<script></script>`,
  "$app/paths": `export const resolve = (p) => p;`,
};

/** @type {Map<string, string>} source file -> compiled copy */
const built = new Map();
/** @param {string} spec @param {string} from */
function resolveSource(spec, from) {
  if (spec.startsWith("$lib/")) return path.join(SRC, "lib", spec.slice(5));
  return path.resolve(path.dirname(from), spec);
}
/** The stand-in's name for a source the stubs replace, whichever way it was imported. @param {string} resolved */
function stubNameOf(resolved) {
  const name = "$lib/" + path.relative(path.join(SRC, "lib"), resolved).split(path.sep).join("/");
  return name in STUBS ? name : null;
}
const CLIENT = () => url(web.resolve("svelte").replace(/index-server\.js$/u, "index-client.js"));
const SVELTE_SRC = () => path.dirname(web.resolve("svelte"));
const RUNTIME = () => ({
  svelte: CLIENT(),
  "svelte/internal/client": url(web.resolve("svelte/internal/client")),
  "svelte/internal/disclose-version": url(web.resolve("svelte/internal/disclose-version")),
  "svelte/internal/flags/legacy": url(web.resolve("svelte/internal/flags/legacy")),
  "svelte/internal/flags/async": url(web.resolve("svelte/internal/flags/async")),
  /* the browser build: the server build's SvelteMap is not reactive */
  "svelte/reactivity": url(path.join(SVELTE_SRC(), "reactivity/index-client.js")),
  "svelte/animate": url(web.resolve("svelte/animate")),
  "svelte/easing": url(web.resolve("svelte/easing")),
  "svelte/transition": url(web.resolve("svelte/transition")),
});

/** Copy (compiling .svelte) a source file and, recursively, what it imports. @param {string} file */
function load(file) {
  const known = built.get(file);
  if (known) return known;
  const out = path.join(dir, String(built.size) + "-" + path.basename(file).replace(/\.svelte$/u, "") + ".mjs");
  built.set(file, out);
  let code = readFileSync(file, "utf8");
  if (file.endsWith(".svelte")) code = compile(code, { generate: "client", filename: file, dev: false }).js.code;
  const runtime = /** @type {Record<string, string>} */ (RUNTIME());
  code = code.replace(/((?:from|import)\s*\(?\s*)(["'])([^"'\n]+)\2/gu, (whole, lead, quote, spec) => {
    if (spec in runtime) return `${lead}${quote}${runtime[spec]}${quote}`;
    if (spec.endsWith(".css")) return `${lead}${quote}${url(stub("css"))}${quote}`;
    if (spec in STUBS) return `${lead}${quote}${url(stub(spec))}${quote}`;
    if (spec.startsWith("$lib/") || spec.startsWith(".")) {
      const resolved = resolveSource(spec, file);
      const stubbed = stubNameOf(resolved);
      if (stubbed) return `${lead}${quote}${url(stub(stubbed))}${quote}`;
      return `${lead}${quote}${url(load(resolved))}${quote}`;
    }
    return whole;
  });
  writeFileSync(out, code);
  return out;
}
/** @param {string} spec */
function stub(spec) {
  const out = path.join(dir, "stub-" + spec.replace(/[^a-z]+/giu, "-") + (spec.endsWith(".svelte") ? ".svelte.mjs" : ".mjs"));
  const body = /** @type {Record<string, string>} */ (STUBS)[spec] ?? "export {};";
  if (spec.endsWith(".svelte")) {
    writeFileSync(out, compile(body, { generate: "client", filename: "stub.svelte" }).js.code.replace(/(["'])(svelte[^"'\n]*)\1/gu, (w, q, s) => (/** @type {any} */ (RUNTIME())[s] ? JSON.stringify(/** @type {any} */ (RUNTIME())[s]) : w)));
  } else writeFileSync(out, body);
  return out;
}

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "orbit-inbox-copy-"));
  mkdirSync(dir, { recursive: true });
  ({ mount, unmount, flushSync } = await nativeImport(CLIENT()));
  Page = (await nativeImport(url(load(path.join(SRC, "routes/inbox/+page.svelte"))))).default;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** @type {Array<() => void>} */
let cleanups = [];
beforeEach(() => {
  /** @type {any} */ (globalThis).__wakes = [];
});
afterEach(() => {
  for (const undo of cleanups.splice(0)) undo();
  for (const hook of ["__readInbox", "__dismissReceipt", "__wakes"]) delete (/** @type {any} */ (globalThis))[hook];
  document.body.innerHTML = "";
});


const ADDRESS = "ned-k7f2m@in.orbit.harlow.example";
const STATUS = "connected · listening";
const CAUGHT = "2026-10-31T11:56:00Z";

const REVIEW = {
  id: "r1", status: "pending_review", classification: "ready", canApprove: true, canDiscard: true, householdId: "h1",
  receivedAt: "2026-10-20T09:00:00Z", expiresAt: "2026-12-01T00:00:00Z", attachmentCount: 0, attachments: [],
  message: "Ready for your review.",
  proposal: { title: "Mailed renewal", provider: "Synthetic Cover", costMinor: 9900, currency: "GBP", dueDate: "2031-03-01", scheduleKind: "renewal", recurrenceMonths: 12 },
  fieldEvidence: {},
};
const READING = {
  id: "r2", status: "reading", classification: "reading", canApprove: false, canDiscard: false, householdId: "h1",
  receivedAt: "2026-10-31T11:50:00Z", attachmentCount: 0, attachments: [],
  message: "Orbit is reading its document — it will appear for review when it’s done", metadataStatus: null,
};
const FAILURE = {
  id: "f1", status: "failed", canDiscard: true, reason: "no_document", receivedAt: "2026-10-18T09:00:00Z",
  message: "It carried no document Orbit can read. Nothing was kept.", metadataStatus: null,
};
const FILED = { itemId: "i-mot", title: "Car MOT", documentName: "mot-reminder.pdf", documentCount: 1, filedAt: "2026-08-30", band: 3 };

/** The screen as readInboxScreen answers it. @param {{ review?: any[], reading?: any[], failed?: any[], filed?: any[], relay?: any }} [lanes] */
function screen({ review = [], reading = [], failed = [], filed = [], relay = { address: ADDRESS, status: STATUS } } = {}) {
  return {
    filed,
    user: { id: "u1", displayName: "Ned", email: "ned@example.invalid" },
    household: null,
    households: [{ id: "h1", name: "Home", sections: [], items: [] }],
    primary: "h1",
    today: "2026-10-31",
    now: "2026-10-31T12:00:00Z",
    relay,
    retention: { receiptDays: 45 },
    lastCaught: CAUGHT,
    review,
    reading,
    failed,
    suggestions: review.map((receipt) => ({ id: receipt.id, receiptId: receipt.id, title: receipt.proposal?.title })),
  };
}

const FLUSH = async () => { for (let i = 0; i < 8; i += 1) await nextTurn(); };
const settle = async () => { flushSync(); await FLUSH(); };
const click = async (/** @type {Element | null | undefined} */ element) => {
  /** @type {HTMLElement} */ (element).click();
  await settle();
};

/** Mount the page; the first read answers `first`, each later read the next of `later` (the last repeats). */
async function mountWith(/** @type {any} */ first, /** @type {any[]} */ later = []) {
  const answers = [first, ...later];
  let reads = 0;
  /** @type {any} */ (globalThis).__readInbox = async () => answers[Math.min(reads++, answers.length - 1)];
  /** @type {any} */ (globalThis).__dismissReceipt = async () => {};
  const target = document.body.appendChild(document.createElement("div"));
  const mounted = mount(Page, { target, props: {} });
  cleanups.push(() => unmount(mounted));
  await settle();
}

const text = (/** @type {Element | null | undefined} */ element) => (element?.textContent ?? "").replace(/\s+/gu, " ").trim();
const desk = () => /** @type {HTMLElement} */ (document.querySelector(".inbox-page > .page"));
const phone = () => /** @type {HTMLElement} */ (document.querySelector(".pk-inbox"));

/** The desk's headings, in drawing order, by the words they start with. */
const KINDS = [
  ["relay", /^your relay/iu], ["review", /^for your review/iu], ["reading", /^still reading/iu],
  ["failed", /^failed to process/iu], ["filed", /^filed/iu],
];
const headings = (/** @type {Element} */ root) => [...root.querySelectorAll("h2")].map((one) => ({ one, kind: KINDS.find(([, re]) => re.test(text(one)))?.[0] ?? text(one) }));
const order = (/** @type {Element} */ root) => headings(root).map((entry) => entry.kind);
const headingOf = (/** @type {string} */ kind) => headings(desk()).find((entry) => entry.kind === kind)?.one ?? null;
/** The box a heading heads: its nearest .group / section. */
const boxOf = (/** @type {Element | null} */ heading) => heading?.closest(".group, section") ?? null;

const deskHandle = () => /** @type {HTMLButtonElement | null} */ (desk().querySelector("h2 > button[aria-expanded][aria-controls]"));
const drawerOf = (/** @type {Element | null} */ handle) => {
  const id = handle?.getAttribute("aria-controls") ?? "";
  return handle ? handle.closest(".pk-inbox, .page")?.querySelector(`[id="${id}"]`) ?? null : null;
};
/** What the handle's section says outside its drawer: the heading's own line. */
function lineOutsideDrawer(/** @type {Element | null} */ handle) {
  const drawer = drawerOf(handle);
  for (let up = handle?.parentElement ?? null; up && !/** @type {Element} */ (up).matches(".pk-inbox, .page"); up = up.parentElement) {
    if (!up.contains(drawer)) continue;
    const copy = /** @type {Element} */ (up.cloneNode(true));
    copy.querySelector(`[id="${drawer?.id}"]`)?.remove();
    return text(copy);
  }
  return "";
}
/** Inert as the keyboard sees it: the drawer, something inside it, or something around it is `inert`. */
const inertDrawer = (/** @type {Element | null} */ drawer) => !!drawer && (drawer.matches("[inert]") || !!drawer.querySelector("[inert]") || !!drawer.closest("[inert]"));
const seen = (/** @type {Element | null | undefined} */ element) => !!element && !element.closest("[hidden]");
const closedLine = () => desk().querySelector(".relay .closedline");

const MAIL = [
  ["For your review", () => screen({ review: [REVIEW] })],
  ["Still reading", () => screen({ reading: [READING] })],
  ["Failed to process", () => screen({ failed: [FAILURE] })],
];

let writeText = vi.fn();
beforeEach(() => {
  writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  localStorage.clear();
  sessionStorage.clear();
});

describe("#2086 desk: one column, in order, empty sections not drawn", () => {
  it("draws the relay, the waiting sections in their order, then Filed", async () => {
    await mountWith(screen({ review: [REVIEW], reading: [READING], failed: [FAILURE], filed: [FILED] }));
    expect(order(desk())).toEqual(["relay", "review", "reading", "failed", "filed"]);
    const retention = desk().querySelector(".retention");
    expect(retention, "the burn-up line").not.toBeNull();
    const after = (/** @type {Node} */ a, /** @type {Node} */ b) => !!(a.compareDocumentPosition(b) & 4);
    expect(after(/** @type {Node} */ (headingOf("failed")), /** @type {Node} */ (retention)), "burn-up line after Failed to process").toBe(true);
    expect(after(/** @type {Node} */ (retention), /** @type {Node} */ (headingOf("filed"))), "burn-up line before Filed").toBe(true);
  });

  it("does not draw a waiting section with nothing in it", async () => {
    await mountWith(screen({ failed: [FAILURE], filed: [FILED] }));
    expect(order(desk())).toEqual(["relay", "failed", "filed"]);
    await mountWith(screen({ reading: [READING] }));
    expect(order(document.querySelectorAll(".inbox-page > .page")[1])).toEqual(["relay", "reading", "filed"]);
  });

  it("has no three-lane grid in the page or its stylesheet, and no 1080 breakpoint on the page", async () => {
    await mountWith(screen({ review: [REVIEW], filed: [FILED] }));
    expect(desk().querySelector(".lanes"), "the .lanes grid").toBeNull();
    expect(desk().querySelector(".lane"), "a .lane").toBeNull();
    const css = readFileSync(path.join(SRC, "routes/inbox/inbox.css"), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
    expect(css).not.toMatch(/\.lanes\s*\{/u);
    expect(css).not.toMatch(/max-width:\s*1080px/u);
  });

  it("sets the column 760 wide and centred at every desk width (stylesheet)", () => {
    const css = readFileSync(path.join(SRC, "routes/inbox/inbox.css"), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map((one) => ({ head: one[1].trim(), body: one[2] }));
    const column = rules.filter((rule) => /760px/u.test(rule.body));
    expect(column.length, "a rule sets 760px").toBeGreaterThan(0);
    expect(column.some((rule) => /max-width:\s*760px|width:\s*760px/u.test(rule.body) && /margin(-inline)?:\s*[^;]*auto/u.test(rule.body)), "760 wide with auto margins").toBe(true);
    expect(css, "36px between sections").toMatch(/36px/u);
    expect(css, "Filed set off by 44px").toMatch(/44px/u);
  });
});

describe("#2086 desk: the slots", () => {
  it("with nothing waiting, For your review is one dashed slot with the listening words, and the old note is gone", async () => {
    await mountWith(screen({ filed: [FILED] }));
    expect(order(desk())).toEqual(["relay", "review", "filed"]);
    const box = boxOf(headingOf("review"));
    expect(text(box?.querySelector(".slot"))).toBe("the dish is listening — nothing waiting · forward a document to your relay address and it lands here");
    expect(box?.querySelectorAll(".receipt").length).toBe(0);
    expect(desk().querySelector(".quietnote"), "the old quiet note").toBeNull();
    expect(text(desk()).match(/nothing waiting/gu)?.length, "said once").toBe(1);
  });

  it("does not draw the slot when mail waits", async () => {
    await mountWith(screen({ failed: [FAILURE] }));
    expect(text(desk())).not.toContain("the dish is listening — nothing waiting");
    expect(order(desk())).not.toContain("review");
  });

  it("Filed with nothing filed is one dashed slot with its own words", async () => {
    await mountWith(screen({ review: [REVIEW] }));
    const box = boxOf(headingOf("filed"));
    expect(text(box?.querySelector(".slot"))).toBe("nothing filed yet — approve an arrival and it lands here, its documents riding with it");
  });

  it("Filed with entries shows them and no slot", async () => {
    await mountWith(screen({ review: [REVIEW], filed: [FILED] }));
    const box = boxOf(headingOf("filed"));
    expect(box?.querySelector(".slot")).toBeNull();
    expect(text(box)).toContain("Car MOT");
  });
});

describe("#2086 desk: the relay drawer", () => {
  it("the heading is an h2 holding a button with aria-expanded and aria-controls, naming a drawer that exists", async () => {
    await mountWith(screen({ review: [REVIEW] }));
    const handle = deskHandle();
    expect(handle, "h2 > button[aria-expanded][aria-controls]").not.toBeNull();
    expect(handle?.parentElement?.tagName).toBe("H2");
    expect(text(handle?.parentElement)).toMatch(/^Your relay/u);
    expect(handle?.querySelector("svg"), "the chevron").not.toBeNull();
    expect(drawerOf(handle), "the element aria-controls names").not.toBeNull();
    expect(["true", "false"]).toContain(handle?.getAttribute("aria-expanded"));
  });

  it("is drawn first in every state", async () => {
    for (const make of [() => screen(), () => screen({ filed: [FILED] }), ...MAIL.map(([, make]) => make)]) {
      document.body.innerHTML = "";
      await mountWith(make());
      expect(order(desk())[0]).toBe("relay");
    }
  });

  it("starts open when nothing waits, with or without Filed items", async () => {
    await mountWith(screen());
    expect(deskHandle()?.getAttribute("aria-expanded")).toBe("true");
    document.body.innerHTML = "";
    await mountWith(screen({ filed: [FILED] }));
    expect(deskHandle()?.getAttribute("aria-expanded"), "Filed alone does not count as mail waiting").toBe("true");
  });

  for (const [name, make] of MAIL) {
    it(`starts closed when ${name} has an item`, async () => {
      await mountWith(make());
      expect(deskHandle()?.getAttribute("aria-expanded")).toBe("false");
    });
  }

  it("a press toggles it, and again", async () => {
    await mountWith(screen({ review: [REVIEW] }));
    await click(deskHandle());
    expect(deskHandle()?.getAttribute("aria-expanded")).toBe("true");
    await click(deskHandle());
    expect(deskHandle()?.getAttribute("aria-expanded")).toBe("false");
  });

  it("closed, the drawer's content is inert; open, it is not", async () => {
    await mountWith(screen({ review: [REVIEW] }));
    expect(inertDrawer(drawerOf(deskHandle()))).toBe(true);
    await click(deskHandle());
    expect(inertDrawer(drawerOf(deskHandle()))).toBe(false);
    await click(deskHandle());
    expect(inertDrawer(drawerOf(deskHandle()))).toBe(true);
  });

  it("holds today's relay card unchanged: dish, address button, status, last caught, link to settings", async () => {
    await mountWith(screen({ review: [REVIEW] }));
    const drawer = drawerOf(deskHandle());
    const bar = drawer?.querySelector(".relaybar");
    expect(bar, "the relay card inside the drawer").not.toBeNull();
    expect(bar?.querySelector(".dish")).not.toBeNull();
    const copy = bar?.querySelector("button.copy");
    expect(copy?.getAttribute("aria-label")).toBe(`Copy your relay address, ${ADDRESS}`);
    expect(text(copy?.querySelector("b"))).toBe(ADDRESS);
    expect(text(copy?.querySelector("small"))).toBe("click to copy");
    expect(text(bar?.querySelector(".live"))).toBe(STATUS);
    expect(text(bar)).toMatch(/last caught/u);
    expect(bar?.querySelector("a")?.getAttribute("href")).toMatch(/\/settings#mail$/u);
    await click(/** @type {Element} */ (copy));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(ADDRESS);
  });

  it("closed, the heading's line shows the address, a copy button and the listening status; open, it does not", async () => {
    await mountWith(screen({ review: [REVIEW] }));
    const head = /** @type {Element} */ (deskHandle()?.closest(".relayhead"));
    expect(head, "the heading's line").not.toBeNull();
    const line = closedLine();
    expect(seen(line), "closed line shown").toBe(true);
    expect(text(line)).toContain(ADDRESS);
    expect(text(line.querySelector("button.copy small"))).toBe("copy");
    expect(text(line)).toContain("listening");
    expect(text(line)).toMatch(/last caught/u);
    expect(text(line)).toContain(text(drawerOf(deskHandle())?.querySelector(".relaybar .alias > span")).replace(/^connected · /u, ""));
    await click(line.querySelector("button.copy"));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(ADDRESS);

    await click(deskHandle());
    expect(seen(closedLine()), "open: the line is the heading and chevron alone").toBe(false);
    expect(text(head)).toBe("Your relay");
  });

  it("starts open with the heading and chevron alone on its line", async () => {
    await mountWith(screen());
    expect(seen(closedLine())).toBe(false);
    expect(text(deskHandle()?.closest(".relayhead"))).toBe("Your relay");
  });

  it("writes nothing: no local storage, session storage or cookie, however it is toggled", async () => {
    await mountWith(screen({ review: [REVIEW] }));
    await click(deskHandle());
    await click(deskHandle());
    await click(deskHandle());
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).toBe("");
  });

  it("a later change in the queue does not move it: a closed drawer stays closed when the queue empties", async () => {
    await mountWith(screen({ failed: [FAILURE] }), [screen()]);
    expect(deskHandle()?.getAttribute("aria-expanded")).toBe("false");
    const remove = () => desk().querySelector(".failed button");
    await click(remove());
    await click(remove());
    await FLUSH();
    expect(desk().querySelector(".failed"), "the queue did empty").toBeNull();
    expect(order(desk())).toEqual(["relay", "review", "filed"]);
    expect(deskHandle()?.getAttribute("aria-expanded")).toBe("false");
  });

  it("a later change in the queue does not move it: an opened drawer stays as the reader left it", async () => {
    await mountWith(screen({ failed: [FAILURE] }), [screen({ failed: [FAILURE], review: [REVIEW] })]);
    await click(deskHandle());
    expect(deskHandle()?.getAttribute("aria-expanded")).toBe("true");
    const remove = () => desk().querySelector(".failed button");
    await click(remove());
    await click(remove());
    await FLUSH();
    expect(deskHandle()?.getAttribute("aria-expanded")).toBe("true");
  });

  it("animates as the new-system drawer does and drops it under reduced motion (stylesheet)", () => {
    const css = readFileSync(path.join(SRC, "routes/inbox/inbox.css"), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
    expect(css).toMatch(/grid-template-rows:\s*0fr/u);
    expect(css).toMatch(/grid-template-rows:\s*1fr/u);
    expect(css).toMatch(/transition:\s*grid-template-rows\s+\.3s/u);
    expect(css).toMatch(/rotate\(180deg\)/u);
    expect(css).toMatch(/\.22s/u);
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/u);
  });
});

describe("#2086 phone: the same drawer, the same start rule", () => {
  const pocketHandle = () => /** @type {HTMLButtonElement | null} */ (
    [...phone().querySelectorAll("button[aria-expanded][aria-controls]")].find((one) => /your relay/iu.test(text(one))) ?? null
  );

  it("has a Your relay handle that starts open when nothing waits", async () => {
    await mountWith(screen());
    expect(pocketHandle(), "a button named Your relay with aria-expanded and aria-controls").not.toBeNull();
    expect(pocketHandle()?.getAttribute("aria-expanded")).toBe("true");
    expect(drawerOf(pocketHandle())).not.toBeNull();
    expect(inertDrawer(drawerOf(pocketHandle()))).toBe(false);
  });

  it("Filed alone does not close it", async () => {
    await mountWith(screen({ filed: [FILED] }));
    expect(pocketHandle()?.getAttribute("aria-expanded")).toBe("true");
  });

  for (const [name, make] of MAIL) {
    it(`starts closed when ${name} has an item, with its content inert`, async () => {
      await mountWith(make());
      expect(pocketHandle()?.getAttribute("aria-expanded")).toBe("false");
      expect(inertDrawer(drawerOf(pocketHandle()))).toBe(true);
    });
  }

  it("a press toggles it, and closed shows the address and listening status on its line", async () => {
    await mountWith(screen({ review: [REVIEW] }));
    expect(lineOutsideDrawer(pocketHandle())).toContain(ADDRESS);
    expect(lineOutsideDrawer(pocketHandle())).toContain("listening");
    await click(pocketHandle());
    expect(lineOutsideDrawer(pocketHandle()), "open: the line is the heading alone").not.toContain(ADDRESS);
    expect(pocketHandle()?.getAttribute("aria-expanded")).toBe("true");
    expect(inertDrawer(drawerOf(pocketHandle()))).toBe(false);
    expect(text(drawerOf(pocketHandle()))).toContain(ADDRESS);
    await click(pocketHandle());
    expect(pocketHandle()?.getAttribute("aria-expanded")).toBe("false");
  });

  it("is the top of the pocket inbox, ahead of what is waiting", async () => {
    await mountWith(screen({ review: [REVIEW] }));
    const review = [...phone().querySelectorAll("h2")].find((one) => /for your review/iu.test(text(one)));
    expect(review, "the review heading").toBeDefined();
    expect(!!(/** @type {Node} */ (pocketHandle()).compareDocumentPosition(/** @type {Node} */ (review)) & 4)).toBe(true);
  });

  it("replaces the old relay card that showed only when nothing waited", async () => {
    await mountWith(screen());
    expect(phone().querySelector(".pki-quiet"), "the old empty-only card").toBeNull();
    const card = drawerOf(pocketHandle());
    expect(text(card), "the heading is back, inside the open drawer's card, when the queue is empty").toContain("relay listening · nothing waiting");
    expect(text(phone()).split("relay listening · nothing waiting").length - 1, "drawn once, and only inside the drawer").toBe(1);
    document.body.innerHTML = "";
    await mountWith(screen({ review: [REVIEW] }));
    expect(text(phone()), "absent when mail waits").not.toContain("relay listening · nothing waiting");
    const drawer = drawerOf(pocketHandle());
    const outside = [...phone().querySelectorAll("a")].filter((one) => /open the relay/iu.test(text(one)) && !drawer?.contains(one));
    expect(outside.length, "no relay card outside the drawer").toBe(0);
  });

  it("writes nothing, and a later change does not move it", async () => {
    await mountWith(screen({ failed: [FAILURE] }), [screen()]);
    expect(pocketHandle()?.getAttribute("aria-expanded")).toBe("false");
    await click(phone().querySelector('[data-row-key="f1"] [data-row-face]'));
    const pill = () => phone().querySelector('[data-row-key="f1"] button.arm');
    await click(pill());
    await click(pill());
    await FLUSH();
    expect(phone().querySelector('[data-row-key="f1"]'), "the queue did empty").toBeNull();
    expect(pocketHandle()?.getAttribute("aria-expanded")).toBe("false");
    expect(localStorage.length + sessionStorage.length).toBe(0);
    expect(document.cookie).toBe("");
  });

  it("keeps the 44px tap floor on its controls (the pocket's own styles)", () => {
    const source = readFileSync(path.join(SRC, "routes/inbox/pocket.svelte"), "utf8");
    const style = source.slice(source.indexOf("<style"));
    const rules = [...style.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map((one) => ({ head: one[1], body: one[2] }));
    const relay = rules.filter((rule) => /relay/iu.test(rule.head) && /(handle|copy|button|toggle|pill)/iu.test(rule.head));
    expect(relay.length, "pocket styles for the relay drawer's controls").toBeGreaterThan(0);
    expect(relay.some((rule) => /(min-)?height:\s*44px/u.test(rule.body)), "a 44px floor on them").toBe(true);
  });
});

const WORDS = "the dish is listening — nothing waiting · forward a document to your relay address and it lands here";

describe("#2086 phone: the nothing-waiting slot (74a, same as the desk)", () => {
  const handle = () => /** @type {HTMLButtonElement} */ ([...phone().querySelectorAll("button[aria-expanded][aria-controls]")].find((one) => /your relay/iu.test(text(one))));
  /** The smallest element whose whole text is the words. */
  const slot = () => [...phone().querySelectorAll("*")].find((one) => text(one) === WORDS && ![...one.children].some((child) => text(child) === WORDS)) ?? null;
  const heading = () => [...phone().querySelectorAll("h2")].find((one) => /^for your review/iu.test(text(one))) ?? null;
  const after = (/** @type {Node | null} */ a, /** @type {Node | null} */ b) => !!a && !!b && !!(a.compareDocumentPosition(b) & 4);

  it("the desk's words are the ones the test pins (source check)", () => {
    expect(readFileSync(path.join(SRC, "routes/inbox/+page.svelte"), "utf8").replace(/\s+/gu, " ")).toContain(WORDS.replace(" · ", " · "));
  });

  for (const [state, open] of [["open", true], ["closed", false]]) {
    it(`with nothing waiting, a For your review heading below the drawer holds one slot with the desk's words (drawer ${state})`, async () => {
      await mountWith(screen({ filed: [FILED] }));
      if (!open) await click(handle());
      expect(handle().getAttribute("aria-expanded")).toBe(String(open));
      expect(heading(), "a For your review heading").not.toBeNull();
      expect(after(drawerOf(handle()), heading()), "below the relay drawer").toBe(true);
      expect(slot(), "the slot's words").not.toBeNull();
      expect(after(heading(), slot()), "under the heading").toBe(true);
      expect([...phone().querySelectorAll("*")].filter((one) => text(one) === WORDS && ![...one.children].some((child) => text(child) === WORDS)).length).toBe(1);
    });
  }

  it("the slot is dashed (the pocket's styles)", () => {
    const source = readFileSync(path.join(SRC, "routes/inbox/pocket.svelte"), "utf8");
    expect(source.slice(source.indexOf("<style"))).toMatch(/dashed/u);
  });

  for (const [name, make] of MAIL) {
    it(`with ${name} waiting, no such slot appears`, async () => {
      await mountWith(make());
      expect(text(phone())).not.toContain("the dish is listening — nothing waiting");
    });
  }
});

describe("#2086 phone and desk: no line starts with a separator, and every dot has a space either side", () => {
  const phoneHandle = () => /** @type {HTMLButtonElement} */ ([...phone().querySelectorAll("button[aria-expanded][aria-controls]")].find((one) => /your relay/iu.test(text(one))));
  const leaves = (/** @type {Element | null} */ root) => [...(root?.querySelectorAll("*") ?? [])].filter((one) => !one.children.length && text(one) !== "");

  it("the open phone card puts 'last caught' on its own line, with no separator before it and the status on another", async () => {
    await mountWith(screen());
    const card = drawerOf(phoneHandle());
    const caught = [...(card?.querySelectorAll("*") ?? [])].filter((one) => /last caught/u.test(text(one)) && ![...one.children].some((child) => /last caught/u.test(text(child))));
    expect(caught.length, "one element carries the last-caught words").toBe(1);
    expect(text(caught[0])).toMatch(/^last caught \S/u);
    const status = [...(card?.querySelectorAll("*") ?? [])].find((one) => text(one) === STATUS);
    expect(status, "the status alone in its own element").toBeDefined();
    expect(status === caught[0] || status?.contains(caught[0]) || caught[0].contains(/** @type {Node} */ (status)), "two separate lines, not one inside the other").toBe(false);
    for (const leaf of leaves(card)) expect(text(leaf), `a line starting with a separator: ${text(leaf)}`).not.toMatch(/^·/u);
  });

  it("no line on the phone's relay section starts with a separator, drawer open or closed", async () => {
    await mountWith(screen({ review: [REVIEW] }));
    for (const open of [false, true]) {
      if (open) await click(phoneHandle());
      for (const leaf of leaves(phone().querySelector(".pki-relay") ?? phoneHandle().closest("section"))) {
        expect(text(leaf), `a line starting with a separator: ${text(leaf)}`).not.toMatch(/^·/u);
      }
    }
  });

  it("the phone's closed line has a space on both sides of every dot", async () => {
    await mountWith(screen({ review: [REVIEW] }));
    const drawer = drawerOf(phoneHandle());
    const copy = /** @type {Element} */ (phoneHandle().closest("section")?.cloneNode(true) ?? phone().cloneNode(true));
    copy.querySelector(`[id="${drawer?.id}"]`)?.remove();
    const line = text(copy);
    expect(line, "the line says it is listening").toContain("listening");
    expect(line).not.toMatch(/\S·|·\S/u);
  });

  it("the desk's closed line has a space on both sides of every dot", async () => {
    await mountWith(screen({ review: [REVIEW] }));
    const line = text(closedLine());
    expect(line).toContain("listening");
    expect(line).not.toMatch(/\S·|·\S/u);
    expect(line).not.toMatch(/^·/u);
  });
});

describe("#2086 records", () => {
  const decisions = readFileSync(path.join(ROOT, "design/owner-decisions.md"), "utf8");
  const entry = (/** @type {RegExp} */ start) => {
    const at = decisions.search(start);
    if (at < 0) return "";
    const rest = decisions.slice(at + 1);
    const next = rest.search(/\n- \*\*/u);
    return decisions.slice(at, next < 0 ? undefined : at + 1 + next);
  };

  it("the three-lanes entry is amended to the verdicts and cites #2086", () => {
    const body = entry(/- \*\*The inbox is three lanes/u);
    expect(body, "the entry is still there").not.toBe("");
    expect(body).toMatch(/#2086/u);
    expect(body).toMatch(/68a|one column/iu);
  });

  it("the relay-bar entry no longer says ONLY when the queue is empty unamended, and cites #2086", () => {
    const body = entry(/- \*\*Relay lives in one place/u);
    expect(body, "the entry is still there").not.toBe("");
    expect(body).toMatch(/#2086/u);
    expect(body).toMatch(/drawer|always/iu);
  });
});
