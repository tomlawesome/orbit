// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { holds, until } from "../../scripts/test-wait.mjs";
import { createPageLoader, settle } from "../support/svelte-page.mjs";
import { svelteCompile } from "../support/svelte-compiled.mjs";
import { SESSION_FIXTURE } from "../../web/src/lib/data/fixtures/workspace.js";
import { _resetTourRestartForTests, onRestartInPlace, tourMayBegin } from "../../web/src/lib/tour/relaunch.js";

/*
 * #1254, "Turn the welcome tour off". The tour ships dark behind one switch,
 * web/src/lib/tour/switch.js's `tourOn()`: true only when its own constant is
 * on (it ships off) or `window.__orbitTourOn === true`, read afresh on each
 * call. While it is false: Tour.svelte starts nothing and nothing under
 * web/src/lib/tour touches `tourSeenAt`; watchTour() does nothing; none of the
 * four "↻ watch the tour" buttons is drawn. While it is true everything works
 * as before (the guards below, which pass on today's code, hold that).
 *
 * Mounted for real where the repo mounts it (createPageLoader): Tour.svelte,
 * Chrome.svelte (whose desk menu is AccountCard), Hatch.svelte, the settings
 * page (its desk card and its phone layout are both in the DOM). Home's own
 * copy of the menu is the same AccountCard inside a 2,000-line page that cannot
 * be mounted here (see desk-menu-administration.test.mjs), so home is
 * compile-checked and its use of the shared card is read from source instead.
 */

const spies = vi.hoisted(() => ({
  readTour: vi.fn(),
  writeTourSeen: vi.fn(async () => ({ tourSeenAt: "2026-01-01T00:00:00.000Z" })),
  clearTourSeen: vi.fn(async () => ({ tourSeenAt: null })),
  createFilm: vi.fn(),
  record: /** @type {{ tourSeenAt: string | null }} */ ({ tourSeenAt: null }),
}));

const never = () => new Promise(() => {});
vi.mock("$lib/data/workspace.js", async (importOriginal) => ({
  .../** @type {object} */ (await importOriginal()),
  readTour: spies.readTour,
  writeTourSeen: spies.writeTourSeen,
  clearTourSeen: spies.clearTourSeen,
  signOut: () => never(),
  readAuthMethodsOffered: async () => ({ oidc: false, secondFactor: true }),
  readSentLately: async () => [],
  readSessions: async () => [],
  readSettingsScreen: async () => ({
    user: { id: "u1", displayName: "Reader", email: "reader@example.test" },
    household: null,
    primary: null,
    memberships: [],
    relay: { status: "unavailable" },
    waiting: 0,
    reminders: { emailEnabled: false },
  }),
  readSignInMethods: async () => ({ local: { set: true }, identities: [] }),
}));
vi.mock("$lib/push/alerts.js", () => ({
  alertsSupported: () => false,
  disableAlerts: never,
  enableAlerts: never,
  syncAlerts: never,
}));
vi.mock("$lib/tour/film.js", () => ({ createFilm: spies.createFilm }));
vi.mock("../../web/src/lib/tour/film.js", () => ({ createFilm: spies.createFilm }));
/* watch.js is the real one, but it imports $app/state, which nothing outside SvelteKit resolves: loadWatch() below gives it stubs. */
vi.mock("$lib/tour/watch.js", () => /** @type {any} */ (globalThis).__tourOffWatch());
vi.mock("orbit/server/documents/tika", () => ({ documentReadingEnabled: () => false }));

const root = resolve(import.meta.dirname, "../..");
const WATCH = /watch the tour/i;
const PATHS = "export const resolve = (p) => p; export const base = \"\";\n";
const HOME = "http://localhost/home";

/** @type {string} */
let scratch = "";
/** @type {Promise<any> | null} */
let watched = null;
/** The real watch.js, its sibling imports pointed at the real files and its three $app modules at stubs that read the test's own state. */
function loadWatch() {
  watched ??= (async () => {
    mkdirSync(join(root, "tmp"), { recursive: true });
    scratch = mkdtempSync(join(root, "tmp", "tour-off-watch-"));
    const dir = join(root, "web/src/lib/tour");
    const state = join(scratch, "state.mjs");
    const navigation = join(scratch, "navigation.mjs");
    writeFileSync(state, "export const page = { get url() { return new URL(globalThis.__tourOffUrl ?? 'http://localhost/settings'); } };\n");
    writeFileSync(navigation, "export const goto = (...args) => globalThis.__tourOffGoto(...args);\n");
    const source = readFileSync(join(dir, "watch.js"), "utf8")
      .replace(/"\.\/([^"]+)"/g, (_all, name) => JSON.stringify(join(dir, name)))
      .replace('"$app/state"', JSON.stringify(state))
      .replace('"$app/navigation"', JSON.stringify(navigation));
    const out = join(scratch, "watch.mjs");
    writeFileSync(out, source);
    // chunk-inputs: web/src/lib/tour/watch.js web/src/lib/tour/relaunch.js web/src/lib/tour/switch.js
    return import(/* @vite-ignore */ out);
  })();
  return watched;
}
/** @type {any} */ (globalThis).__tourOffWatch = loadWatch;
/** @type {any} */ (globalThis).__tourOffGoto = vi.fn(async () => {});

/** @type {any} */ (globalThis).__orbitPage = { url: new URL("http://localhost/settings"), params: {}, data: {}, state: {} };

const tourLoader = createPageLoader("tour-off-tour", { stubs: { "$app/paths": PATHS } });
const chromeLoader = createPageLoader("tour-off-chrome", {
  stubs: {
    "$app/state": "export const page = globalThis.__orbitPage;\n",
    "lib/flight/Leave.svelte": "export default function Leave() {}\n",
    "lib/pocket/Sheet.svelte": "export default function Sheet() {}\n",
  },
});
const hatchLoader = createPageLoader("tour-off-hatch", { stubs: { "$app/paths": PATHS } });
const settingsLoader = createPageLoader("tour-off-settings", {
  stub: (file) => /\/lib\/(Chrome|pocket\/Sheet)\.svelte$/.test(file),
  page: { url: "http://localhost/settings" },
});
const loaders = [tourLoader, chromeLoader, hatchLoader, settingsLoader];

const json = (/** @type {unknown} */ body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const asked = /** @type {string[]} */ ([]);
const whatsNew = { answer: /** @type {unknown} */ ({ version: "v0.3.8", releases: [] }) };
const fetchSpy = vi.fn(async (/** @type {string} */ href) => {
  const url = new URL(String(href), "http://localhost");
  asked.push(url.pathname);
  if (url.pathname === "/api/auth/session") return json(SESSION_FIXTURE);
  if (url.pathname === "/api/whats-new") return json(whatsNew.answer);
  return json({}, 404);
});

/** @param {boolean} phone */
function viewport(phone) {
  vi.stubGlobal("matchMedia", (/** @type {string} */ query) => ({
    matches: phone, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }));
}
const flag = (/** @type {unknown} */ value) => { /** @type {any} */ (window).__orbitTourOn = value; };

beforeEach(() => {
  spies.readTour.mockReset().mockImplementation(async () => ({ ...spies.record }));
  spies.writeTourSeen.mockClear();
  spies.clearTourSeen.mockClear();
  spies.createFilm.mockReset().mockImplementation(() => ({
    player: { onEnd: () => () => true },
    start: vi.fn(async () => {}),
    destroy() {},
  }));
  spies.record = { tourSeenAt: null };
  asked.length = 0;
  whatsNew.answer = { version: "v0.3.8", releases: [] };
  fetchSpy.mockClear();
  vi.stubGlobal("fetch", fetchSpy);
  viewport(false);
  _resetTourRestartForTests();
});
afterEach(() => {
  for (const loader of loaders) loader.unmount();
  vi.unstubAllGlobals();
  delete (/** @type {any} */ (window)).__orbitTourOn;
  window.localStorage.clear();
  window.sessionStorage.clear();
});
afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  delete (/** @type {any} */ (globalThis)).__tourOffWatch;
  delete (/** @type {any} */ (globalThis)).__tourOffGoto;
  delete (/** @type {any} */ (globalThis)).__tourOffUrl;
  for (const loader of loaders) loader.teardown();
  delete (/** @type {any} */ (globalThis)).__orbitPage;
});

const switchModule = () => import("../../web/src/lib/tour/switch.js");

describe("tourOn(): the one switch (#1254)", () => {
  it("is off as shipped: no flag, no window.__orbitTourOn", async () => {
    const { tourOn } = await switchModule();
    expect(tourOn()).toBe(false);
  });

  it("is on when window.__orbitTourOn is true, and read afresh on every call", async () => {
    const { tourOn } = await switchModule();
    flag(true);
    expect(tourOn()).toBe(true);
    flag(false);
    expect(tourOn(), "turned off again, it reads off again").toBe(false);
    delete (/** @type {any} */ (window)).__orbitTourOn;
    expect(tourOn()).toBe(false);
    flag(true);
    expect(tourOn()).toBe(true);
  });

  it.each([1, "true", "1", "yes", {}, [], [true], "on"])("is not on for a truthy value that is not true: %j", async (value) => {
    const { tourOn } = await switchModule();
    flag(value);
    expect(tourOn()).toBe(false);
  });

  it("is not on by address: query, hash, or both", async () => {
    const { tourOn } = await switchModule();
    for (const address of [
      "/home?__orbitTourOn=true", "/home?orbitTourOn=1&tour=on&tourOn=true", "/home#__orbitTourOn=true", "/home#tour", "/home?tour=1#tour=1",
    ]) {
      window.history.replaceState({}, "", address);
      expect(tourOn(), address).toBe(false);
    }
    window.history.replaceState({}, "", "/");
  });

  it("is not on by anything stored: localStorage, sessionStorage, a cookie", async () => {
    const { tourOn } = await switchModule();
    for (const key of ["__orbitTourOn", "orbitTourOn", "orbit-tour", "tour", "tourOn"]) {
      window.localStorage.setItem(key, "true");
      window.sessionStorage.setItem(key, "true");
      document.cookie = `${key}=true`;
    }
    expect(tourOn()).toBe(false);
    for (const key of ["__orbitTourOn", "orbitTourOn", "orbit-tour", "tour", "tourOn"]) document.cookie = `${key}=; expires=Thu, 01 Jan 1970 00:00:00 GMT`;
  });

  it("lasts for the page load only: turning it on stores nothing", async () => {
    const { tourOn } = await switchModule();
    flag(true);
    expect(tourOn()).toBe(true);
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(document.cookie).toBe("");
    expect(window.location.search + window.location.hash).toBe("");
    delete (/** @type {any} */ (window)).__orbitTourOn;
    expect(tourOn(), "a fresh load without the flag is off again").toBe(false);
  });

  it("is off, and does not throw, where there is no window", async () => {
    const { tourOn } = await switchModule();
    flag(true);
    vi.stubGlobal("window", undefined);
    expect(tourOn()).toBe(false);
  });

  it("reads no storage, address, cookie or network by its own source", () => {
    const source = readFileSync(join(root, "web/src/lib/tour/switch.js"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    expect(source).not.toMatch(/localStorage|sessionStorage|cookie|location|fetch|URLSearchParams|indexedDB|\/api\//);
  });
});

describe.each([["desk", false], ["phone", true]])("Tour.svelte on /home, %s", (_name, phone) => {
  /** Mounts the layout's Tour on /home and lets it run its course. */
  async function mountTour() {
    viewport(phone);
    const { flushSync } = await tourLoader.mount("lib/tour/Tour.svelte", {}, { url: HOME });
    await settle(20);
    flushSync();
  }
  const tourRequests = () => asked.filter((path) => path === "/api/settings/tour");

  it.each([["never seen", null], ["already seen", "2026-01-01T00:00:00.000Z"]])("flag unset, record %s: starts nothing and touches no record", async (_label, seenAt) => {
    spies.record = { tourSeenAt: seenAt };
    await mountTour();
    expect(spies.createFilm, "no film built").not.toHaveBeenCalled();
    expect(spies.readTour, "the record is not read").not.toHaveBeenCalled();
    expect(spies.writeTourSeen, "nothing written").not.toHaveBeenCalled();
    expect(spies.clearTourSeen).not.toHaveBeenCalled();
    expect(tourRequests(), "no request to /api/settings/tour").toEqual([]);
    expect(document.getElementById("orbit-tour-transport")).toBeNull();
  });

  it("guard, flag set, record null: the record is read and the film is built and started", async () => {
    flag(true);
    await mountTour();
    await until("expect(spies.createFilm).toHaveBeenCalledTimes(1)", holds(() => expect(spies.createFilm).toHaveBeenCalledTimes(1)));
    expect(spies.readTour).toHaveBeenCalledTimes(1);
    expect(spies.createFilm.mock.calls[0][0].pocket, "the film gets this viewport's dialect").toBe(phone);
    const film = spies.createFilm.mock.results[0].value;
    await until("expect(film.start).toHaveBeenCalledTimes(1)", holds(() => expect(film.start).toHaveBeenCalledTimes(1)));
  });

  it("guard, flag set, record already set: the record is read and no film is built", async () => {
    flag(true);
    spies.record = { tourSeenAt: "2026-01-01T00:00:00.000Z" };
    await mountTour();
    await until("expect(spies.readTour).toHaveBeenCalledTimes(1)", holds(() => expect(spies.readTour).toHaveBeenCalledTimes(1)));
    await settle(20);
    expect(spies.createFilm).not.toHaveBeenCalled();
  });
});

describe("watchTour() (#1254)", () => {
  /** @type {ReturnType<typeof vi.fn>} */
  let restarted;
  /** @type {() => Promise<unknown>} */
  let watchTour;
  const goto = /** @type {ReturnType<typeof vi.fn>} */ (/** @type {any} */ (globalThis).__tourOffGoto);
  beforeEach(async () => {
    goto.mockClear();
    restarted = vi.fn();
    onRestartInPlace(restarted);
    ({ watchTour } = await loadWatch());
  });
  const at = (/** @type {string} */ pathname) => { /** @type {any} */ (globalThis).__tourOffUrl = `http://localhost${pathname}`; };

  it.each([["away from home", "/settings"], ["on home", "/home"]])("flag unset, %s: no write, no navigation, no restart request", async (_label, pathname) => {
    at(pathname);
    await watchTour();
    expect(spies.clearTourSeen).not.toHaveBeenCalled();
    expect(goto).not.toHaveBeenCalled();
    expect(restarted).not.toHaveBeenCalled();
    expect(tourMayBegin(true), "no restart was requested for a later arrival").toBe(false);
  });

  it("flag set, away from home: clears the record, requests a restart and goes home", async () => {
    flag(true);
    at("/settings");
    await watchTour();
    expect(spies.clearTourSeen).toHaveBeenCalledTimes(1);
    expect(goto).toHaveBeenCalledWith("/home");
    expect(tourMayBegin(true)).toBe(true);
  });

  it("flag set, already on home: clears the record and restarts in place without navigating", async () => {
    flag(true);
    at("/home");
    await watchTour();
    expect(spies.clearTourSeen).toHaveBeenCalledTimes(1);
    expect(restarted).toHaveBeenCalledTimes(1);
    expect(goto).not.toHaveBeenCalled();
  });
});

describe("the four \"↻ watch the tour\" buttons (#1254)", () => {
  const buttons = (/** @type {ParentNode} */ scope) => [...scope.querySelectorAll("button")].filter((b) => WATCH.test(b.textContent ?? ""));

  /** The desk account menu (AccountCard) as Chrome draws it. */
  async function accountCard() {
    const { target } = await chromeLoader.mount("lib/Chrome.svelte", {
      user: { displayName: "Ned Harlow" },
      household: { name: "Harlow home", canManage: true },
      current: "settings",
    });
    expect(target.querySelector("#account nav"), "the menu is drawn (the absence below means something)").not.toBeNull();
    expect(target.querySelector("#account .signout"), "its sign out is drawn").not.toBeNull();
    return target;
  }
  async function hatch() {
    const { target } = await hatchLoader.mount("lib/pocket/Hatch.svelte", { open: true, name: "Emma Harlow", roleLine: "owner", current: "" });
    await settle();
    expect([...document.querySelectorAll("button")].some((b) => /sign out/.test(b.textContent ?? "")), "the hatch is drawn").toBe(true);
    return document.body ?? target;
  }
  async function settings() {
    const { flushSync } = await settingsLoader.mount("routes/settings/+page.svelte", { data: { fixtures: false } });
    await settle(20);
    flushSync();
    expect(document.querySelector(".everywhere-says"), "the desk card is drawn").not.toBeNull();
    expect(document.querySelector(".st-everywhere"), "the phone layout is drawn").not.toBeNull();
    return document.body;
  }

  describe("flag unset: none is drawn", () => {
    it("AccountCard (Chrome's desk menu; home's menu is the same card)", async () => {
      expect(buttons(await accountCard())).toHaveLength(0);
    });
    it("pocket/Hatch.svelte", async () => {
      expect(buttons(await hatch())).toHaveLength(0);
    });
    it("settings (desk card) and settings/pocket.svelte (phone layout)", async () => {
      const body = await settings();
      expect(body.querySelector(".relaunch")).toBeNull();
      expect(body.querySelector(".st-watch")).toBeNull();
      expect(buttons(body)).toHaveLength(0);
    });
  });

  describe("flag set: all four are drawn and work as today", () => {
    it("AccountCard offers it and pressing it runs watchTour", async () => {
      flag(true);
      const found = buttons(await accountCard());
      expect(found).toHaveLength(1);
      found[0].click();
      await until("expect(spies.clearTourSeen).toHaveBeenCalledTimes(1)", holds(() => expect(spies.clearTourSeen).toHaveBeenCalledTimes(1)));
    });
    it("pocket/Hatch.svelte offers it and pressing it runs watchTour", async () => {
      flag(true);
      const found = buttons(await hatch());
      expect(found).toHaveLength(1);
      found[0].click();
      await until("expect(spies.clearTourSeen).toHaveBeenCalledTimes(1)", holds(() => expect(spies.clearTourSeen).toHaveBeenCalledTimes(1)));
    });
    it("settings: the desk card's and the phone layout's, each runs watchTour", async () => {
      flag(true);
      const body = await settings();
      const desk = /** @type {HTMLElement | null} */ (body.querySelector(".relaunch"));
      const phone = /** @type {HTMLElement | null} */ (body.querySelector(".st-watch"));
      expect(desk, "desk").not.toBeNull();
      expect(phone, "phone").not.toBeNull();
      desk?.click();
      await until("expect(spies.clearTourSeen).toHaveBeenCalledTimes(1)", holds(() => expect(spies.clearTourSeen).toHaveBeenCalledTimes(1)));
      phone?.click();
      await until("expect(spies.clearTourSeen).toHaveBeenCalledTimes(2)", holds(() => expect(spies.clearTourSeen).toHaveBeenCalledTimes(2)));
    });
  });

  describe("home and Chrome draw no copy of their own", () => {
    it("only the four known files carry the button; home and Chrome use AccountCard", () => {
      /** @type {string[]} */
      const withButton = [];
      const walk = (/** @type {string} */ dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          if (entry.isDirectory()) walk(path);
          else if (entry.name.endsWith(".svelte") && />\s*↻ watch the tour\s*</iu.test(readFileSync(path, "utf8"))) withButton.push(path.slice(join(root, "web/src/").length));
        }
      };
      walk(join(root, "web/src"));
      expect(withButton.sort()).toEqual([
        "lib/AccountCard.svelte", "lib/pocket/Hatch.svelte", "routes/settings/+page.svelte", "routes/settings/pocket.svelte",
      ]);
      for (const file of ["routes/home/+page.svelte", "lib/Chrome.svelte"]) {
        expect(readFileSync(join(root, "web/src", file), "utf8"), file).toMatch(/import AccountCard from/);
      }
    });

    it("home's page still compiles (its screen cannot be mounted here: 2,000 lines of layout and data)", async () => {
      const compile = await svelteCompile();
      const file = join(root, "web/src/routes/home/+page.svelte");
      expect(() => compile(readFileSync(file, "utf8"), { filename: file, generate: "client", dev: false })).not.toThrow();
    });
  });
});

describe("What's new still opens on /home, with the tour mounted beside it and off (#1254)", () => {
  it("opens its card, and the tour starts nothing", async () => {
    whatsNew.answer = {
      version: "v0.3.8",
      releases: [{ version: "v0.3.7", forEveryone: [{ lead: "Planets wear your section’s colour.", text: "Each section has a colour you choose." }] }],
    };
    spies.record = { tourSeenAt: null };
    const stubs = { "$app/paths": PATHS };
    const loader = createPageLoader("tour-off-beside", { stubs });
    try {
      await loader.mount("lib/tour/Tour.svelte", {}, { url: HOME });
      await loader.mount("lib/whats-new/WhatsNew.svelte", {}, { url: HOME });
      await until("expect(document.querySelector(roledialog), the Whats new car", holds(() => expect(document.querySelector('[role="dialog"]'), "the What's new card is up").not.toBeNull()));
      await settle(20);
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      expect(spies.readTour).not.toHaveBeenCalled();
      expect(spies.createFilm).not.toHaveBeenCalled();
      expect(asked).not.toContain("/api/settings/tour");
      expect(document.getElementById("orbit-tour-transport")).toBeNull();
    } finally {
      loader.unmount();
      loader.teardown();
    }
  });
});

describe("the documents no longer offer the tour (#1254)", () => {
  it.each(["docs/using-orbit.md", "docs/overview.md"])("%s says nothing of watching the tour", (file) => {
    expect(readFileSync(join(root, file), "utf8")).not.toMatch(/watch\s+the\s+tour/i);
  });
});
