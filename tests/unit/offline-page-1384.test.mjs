import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * #1384 row 1 (ruling, note 72326): web/static/offline.html says only what the
 * page knows. With navigator.onLine === false it says "You're offline"; any
 * other time it says Orbit could not reach its server and does not know why,
 * and "try again" unregisters every service worker registration before it
 * reloads, so the browser can show its own message. The page's own script
 * picks the text; the real file is loaded here with scripts running.
 */

const FILE = join(import.meta.dirname, "../../web/static/offline.html");
const SOURCE = readFileSync(FILE, "utf8");
const SOURCE_PLAIN = SOURCE.replace(/[’‘]|&rsquo;|&#39;|&#x27;/gu, "'");

/** @type {Window[]} */
const windows = [];
afterEach(() => { for (const win of windows.splice(0)) win.happyDOM.abort(); });

/**
 * Loads the real file with scripts enabled, after the environment is set.
 * @param {{ onLine: boolean, serviceWorker?: { getRegistrations: () => Promise<{ unregister: () => Promise<boolean> }[]> } }} env
 */
async function load(env, log = /** @type {string[]} */ ([])) {
  const win = new Window({ url: "http://orbit.test/offline.html", settings: { enableJavaScriptEvaluation: true } });
  windows.push(win);
  const errors = /** @type {unknown[]} */ ([]);
  win.addEventListener("error", (event) => errors.push(event.error ?? event.message));
  /* the page's script sees the page's own navigator and location, so the stubs are installed from inside the page, ahead of its own script */
  Object.assign(win, { __env: { onLine: env.onLine, serviceWorker: env.serviceWorker, reload: () => { log.push("reload"); } } });
  const stubs = `<script>
    Object.defineProperty(navigator, "onLine", { value: window.__env.onLine, configurable: true });
    Object.defineProperty(navigator, "serviceWorker", { value: window.__env.serviceWorker, configurable: true });
    Object.defineProperty(location, "reload", { value: window.__env.reload, configurable: true });
  </script>`;
  win.document.write(SOURCE.replace(/<head>/iu, `<head>${stubs}`));
  await win.happyDOM.waitUntilComplete();
  return { win, log, errors };
}

/** What a reader can see: text of every element not hidden by attribute or inline style, scripts and styles aside. @param {Window} win */
function visibleText(win) {
  /** @param {any} node @returns {string} */
  const walk = (node) => {
    if (node.nodeType === 3) return node.textContent ?? "";
    if (node.nodeType !== 1) return "";
    const tag = node.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "title" || tag === "head") return "";
    if (node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true") return "";
    const display = (node.style?.display ?? "") || win.window.getComputedStyle(node).display;
    if (display === "none") return "";
    return [...node.childNodes].map(walk).join(" ");
  };
  return walk(win.document.body).replace(/[’‘]/gu, "'").replace(/\s+/gu, " ").trim();
}

/** The one visible "try again" button. @param {Window} win */
const tryAgain = (win) => {
  const shown = [...win.document.querySelectorAll("button")].filter((b) =>
    /try again/iu.test(b.textContent ?? "") && !b.hasAttribute("hidden") && b.style.display !== "none"
    && !b.closest("[hidden]") && win.window.getComputedStyle(b).display !== "none");
  expect(shown.length, "one visible 'try again' button").toBe(1);
  return shown[0];
};

/** @param {() => boolean} done */
const until = (done) => vi.waitFor(() => expect(done()).toBe(true));

describe("the offline page, when the browser says it is offline (#1384 assertion 1)", () => {
  it("says 'You're offline', never 'doesn't know why', and reloads without touching the worker registrations", async () => {
    const getRegistrations = vi.fn(async () => []);
    const { win, log, errors } = await load({ onLine: false, serviceWorker: { getRegistrations } });
    const text = visibleText(win);
    expect(text).toContain("You're offline");
    expect(text).not.toContain("doesn't know why");
    tryAgain(win).click();
    await until(() => log.includes("reload"));
    expect(getRegistrations).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });
});

describe("the offline page, when the browser does not say offline (#1384 assertion 2)", () => {
  it("says Orbit couldn't reach its server and doesn't know why, with no 'offline' or 'connection'", async () => {
    const { win } = await load({ onLine: true, serviceWorker: { getRegistrations: async () => [] } });
    const text = visibleText(win);
    expect(text).toContain("couldn't reach its server");
    expect(text).toContain("doesn't know why");
    expect(text).not.toMatch(/offline/iu);
    expect(text).not.toMatch(/connection/iu);
  });

  it("try again unregisters every registration, then reloads, in that order", async () => {
    const log = /** @type {string[]} */ ([]);
    const registration = (name) => ({ unregister: vi.fn(async () => { log.push(`unregister ${name}`); return true; }) });
    const first = registration("a");
    const second = registration("b");
    const getRegistrations = vi.fn(async () => { log.push("getRegistrations"); return [first, second]; });
    const loaded = await load({ onLine: true, serviceWorker: { getRegistrations } }, log);
    tryAgain(loaded.win).click();
    await until(() => log.includes("reload"));
    expect(first.unregister).toHaveBeenCalledTimes(1);
    expect(second.unregister).toHaveBeenCalledTimes(1);
    expect(log[0]).toBe("getRegistrations");
    expect(log.at(-1)).toBe("reload");
    expect(log.slice(1, -1).sort()).toEqual(["unregister a", "unregister b"]);
    expect(loaded.errors).toEqual([]);
  });
});

describe("the offline page, with no service worker API (#1384 assertion 3)", () => {
  it("still reloads on try again, and nothing throws", async () => {
    const { win, log, errors } = await load({ onLine: true, serviceWorker: undefined });
    expect(visibleText(win)).toContain("doesn't know why");
    tryAgain(win).click();
    await until(() => log.includes("reload"));
    expect(errors).toEqual([]);
  });
});

describe("the offline page is self-contained (#1384 assertion 4)", () => {
  it("has no <script src>, no fetch( and no XMLHttpRequest; its only image is /icon.svg", () => {
    expect(SOURCE).not.toMatch(/<script\b[^>]*\bsrc\s*=/iu);
    expect(SOURCE).not.toMatch(/\bfetch\s*\(/u);
    expect(SOURCE).not.toMatch(/XMLHttpRequest/u);
    const images = [...SOURCE.matchAll(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/giu)].map((m) => m[1]);
    expect(images).toEqual(["/icon.svg"]);
  });

  it("carries both texts in the one file, and picks between them by script", () => {
    expect(SOURCE).toMatch(/<script\b/iu);
    expect(SOURCE_PLAIN).toContain("You're offline");
    expect(SOURCE_PLAIN).toContain("doesn't know why");
    expect(SOURCE_PLAIN).toContain("Trying again asks the browser directly, so it can show its own message if it has one.");
  });
});
