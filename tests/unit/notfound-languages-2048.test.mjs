// @vitest-environment happy-dom
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createPageLoader, settle } from "../support/svelte-page.mjs";

/*
 * #2048: the app's 404 gains the site's language row. Written from the
 * specification alone, before the feature exists.
 *
 * Covers 1.1, 1.2, 1.5 and 2.1-2.6, 2.10 (and the CSS-text parts of 2.3, 2.7
 * and 2.9). The page is mounted for real (happy-dom) with its sky, raster and
 * routing modules stubbed; `resolve` is stubbed to a recognisable prefix so
 * "the link goes to the app's home" is checkable in every language.
 *
 * Seam assumed for the one test that feeds the page a different words file
 * (2.2, "nothing is hard-coded to nine"): the page imports the file as
 * "$lib/notfound/words.json". If it reaches it another way that test fails
 * and needs that seam changed, not the page.
 *
 * Not testable here (no browser; see web/tests/fidelity/notfound-languages-2048.spec.js):
 * computed colours, the 44px hit, layout and overlap (2.7, 2.8), real
 * keyboard activation by Enter and Space (2.10: a native <button> does it, so
 * only the tab order, the focus-ring rule and the button type are checked),
 * and 2.9's reduced-motion rendering (only the absence of motion rules).
 */

const ROOT = path.resolve(import.meta.dirname, "../..");
const WEB = path.join(ROOT, "web");
const WORDS_FILE = path.join(WEB, "src/lib/notfound/words.json");
const RECORD_FILE = path.join(WEB, "src/lib/notfound.upstream.json");
const PAGE = "routes/+error.svelte";
const HOME = "/__resolved__/";

const wordsOnDisk = () => {
  expect(existsSync(WORDS_FILE), "web/src/lib/notfound/words.json is imported (1.1)").toBe(true);
  return JSON.parse(readFileSync(WORDS_FILE, "utf8"));
};

/* ------------------------------------------------------------------ the page */

const stubs = {
  "$app/state": `export const page = { get status() { return globalThis.__nfStatus ?? 404; }, url: new URL("http://localhost/nowhere"), params: {}, error: null };`,
  "$app/paths": `export const resolve = (p) => "/__resolved__" + p; export const base = "";`,
  "./gravity-well.js": `export const createSky = () => ({ first: { far: { 1: [], 2: [] }, near: { 1: [], 2: [] } }, mountArcs() {} });
    export const paintCopy = () => {}; export const renewCopy = () => {};`,
  "$lib/raster.js": `export const rasteriseSvg = async () => "data:image/png;base64,";`,
  "$lib/resize.js": `export const onResizeSettled = () => () => {};`,
};
const stubComponents = (/** @type {string} */ file) => /\/(Grain|Stumble)\.svelte$/.test(file);

const loader = createPageLoader("notfound-2048", { stub: stubComponents, stubs });
const smallLoader = createPageLoader("notfound-2048-small", {
  stub: stubComponents,
  stubs: {
    ...stubs,
    "$lib/notfound/words.json": `export default ${JSON.stringify({
      en: { name: "English", line: "Lost.", link: "go home" },
      ko: { name: "한국어", line: "이 페이지는 사라졌습니다.", link: "집으로 가는 길" },
      ar: { name: "العربية", line: "ضاعت.", link: "عد إلى الرئيسية", dir: "rtl" },
    })};`,
  },
});

beforeAll(async () => {
  await loader.setup();
});
afterEach(() => {
  loader.unmount();
  smallLoader.unmount();
  delete (/** @type {any} */ (globalThis)).__nfStatus;
});
afterAll(() => {
  loader.teardown();
  smallLoader.teardown();
});

/** @param {import("../support/svelte-page.mjs")["createPageLoader"] extends (...a: any) => infer L ? L : never} l */
async function open(l = loader, status = 404) {
  /** @type {any} */ (globalThis).__nfStatus = status;
  const mounted = await l.mount(PAGE);
  await settle(2);
  return mounted;
}

const row = (/** @type {Element} */ t) => t.querySelector('[aria-label="Languages"]');
const items = (/** @type {Element} */ t) => [...(row(t)?.querySelectorAll("li") ?? [])];
const itemLang = (/** @type {Element} */ li) => li.getAttribute("lang") ?? li.querySelector("[lang]")?.getAttribute("lang") ?? null;
const buttonOf = (/** @type {Element} */ t, /** @type {string} */ key) => {
  const li = items(t).find((i) => itemLang(i) === key);
  return /** @type {HTMLButtonElement | null} */ (li?.matches("button") ? li : (li?.querySelector("button") ?? null));
};
const home = (/** @type {Element} */ t) => /** @type {HTMLAnchorElement | null} */ (t.querySelector(`a[href="${HOME}"]`));
const textOf = (/** @type {Element | null} */ e) => (e?.textContent ?? "").replace(/\s+/g, " ").trim();
const elementWithText = (/** @type {Element} */ t, /** @type {string} */ s) =>
  [...t.querySelectorAll("*")].find((e) => e.children.length === 0 && textOf(e) === s) ?? null;
async function choose(/** @type {any} */ mounted, /** @type {string} */ key) {
  const b = buttonOf(mounted.target, key);
  expect(b, `a button for ${key}`).not.toBeNull();
  b?.click();
  mounted.flushSync();
  await settle(2);
}

/* ------------------------------------------------------------------ 1 words file */

describe("the words file and its record (1.1, 1.2, 1.5)", () => {
  it("1.1 web/src/lib/notfound/words.json is the upstream blob, byte for byte", () => {
    expect(existsSync(WORDS_FILE), "the copy exists").toBe(true);
    const r = spawnSync("git", ["hash-object", WORDS_FILE], { encoding: "utf8", cwd: ROOT });
    expect(r.stdout.trim()).toBe("3fcf9b3715ba3e69a0c8d619a27c3abe5a9853d0");
  });

  it("1.2 notfound.upstream.json records it the way door.upstream.json records the door", () => {
    expect(existsSync(RECORD_FILE), "the record exists").toBe(true);
    const record = JSON.parse(readFileSync(RECORD_FILE, "utf8"));
    const door = JSON.parse(readFileSync(path.join(WEB, "src/lib/door.upstream.json"), "utf8"));
    expect(Object.keys(record).sort()).toEqual(Object.keys(door).sort());
    expect(record.project).toBe("ai/orbit-site");
    expect(record.ref).toBe("main");
    expect(record.path).toBe("assets/notfound");
    expect(record.commit).toBe("b7e53d2c635bc9d91ecc5b5e6f19f6a455405a62");
    expect(record.tree).toMatch(/^[0-9a-f]{64}$/);
  });

  it("1.2 the record's tree is what the door's check computes over the copy", () => {
    expect(existsSync(RECORD_FILE), "the record exists").toBe(true);
    const record = JSON.parse(readFileSync(RECORD_FILE, "utf8"));
    const r = spawnSync("bash", ["-c", 'source scripts/ci/door-tree-hash.sh && door_tree_hash web/src/lib/notfound'], { cwd: ROOT, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(record.tree);
  });

  it("1.5 no other file in the app holds any language's words", () => {
    const words = wordsOnDisk();
    const probes = Object.entries(words)
      .filter(([key]) => key !== "en")
      .flatMap(([, v]) => [v.line, v.link]);
    expect(probes.length).toBeGreaterThanOrEqual(16);
    /** @type {string[]} */
    const hits = [];
    const walk = (/** @type {string} */ dir) => {
      for (const name of readdirSync(dir)) {
        if (["node_modules", ".svelte-kit", "build", "dist", "tmp", "tests", "baselines"].includes(name)) continue;
        const file = path.join(dir, name);
        if (file.startsWith(path.join(WEB, "src/lib/notfound") + path.sep)) continue;
        const info = statSync(file);
        if (info.isDirectory()) walk(file);
        else if (info.size < 2_000_000 && !/\.(webp|png|jpe?g|woff2?|ico|gif)$/i.test(name)) {
          const text = readFileSync(file, "utf8");
          for (const p of probes) if (text.includes(p)) hits.push(`${path.relative(ROOT, file)}: ${p}`);
        }
      }
    };
    for (const dir of [path.join(WEB, "src"), path.join(WEB, "static"), path.join(ROOT, "src")]) if (existsSync(dir)) walk(dir);
    expect(hits).toEqual([]);
  });

  it("1.5 the page reads the words from the file, not from literals", () => {
    const source = readFileSync(path.join(WEB, "src", PAGE), "utf8");
    expect(source).toMatch(/notfound\/words\.json/);
  });
});

/* ------------------------------------------------------------------ 2 the page */

describe("the 404 opens in English as today (2.1)", () => {
  it("shows the line and the link to the app's home, the link ending in an arrow the app adds", async () => {
    const { target } = await open();
    expect(elementWithText(target, "This page fell into a gravity well.")).not.toBeNull();
    const link = home(target);
    expect(link, "a link to resolve('/')").not.toBeNull();
    expect(textOf(link)).toBe("plot a course home →");
  });

  it("takes both strings from the file's en entry", async () => {
    const en = wordsOnDisk().en;
    const { target } = await open();
    expect(elementWithText(target, en.line)).not.toBeNull();
    expect(textOf(home(target))).toBe(`${en.link} →`);
  });

  it("keeps the page's one heading and the well", async () => {
    const { target } = await open();
    expect(textOf(target.querySelector("h1"))).toBe("off the chart");
    expect(target.querySelector(".world svg")).not.toBeNull();
  });
});

describe("the language row (2.2)", () => {
  it("is a list labelled Languages under the link, with a thin rule between (the row's own border)", async () => {
    const { target } = await open();
    const list = row(target);
    expect(list, "a [aria-label=Languages] list").not.toBeNull();
    expect(list?.matches("ul, ol, [role=list]")).toBe(true);
    const link = home(target);
    expect(link && list && link.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("holds every language in the file's order, English first, each name in its own script, each item carrying lang", async () => {
    const words = wordsOnDisk();
    const { target } = await open();
    expect(items(target).map(itemLang)).toEqual(Object.keys(words));
    expect(itemLang(items(target)[0])).toBe("en");
    items(target).forEach((li, i) => {
      const [key, entry] = Object.entries(words)[i];
      expect(textOf(li), key).toBe(entry.name);
    });
    expect(items(target).map((li) => textOf(li))).toContain("العربية");
    expect(items(target).map((li) => textOf(li))).toContain("日本語");
  });

  it("a language absent from the file is absent from the row, one added shows: nothing is hard-coded to nine", async () => {
    const { target } = await open(smallLoader);
    expect(items(target).map(itemLang)).toEqual(["en", "ko", "ar"]);
    expect(items(target).map((li) => textOf(li))).toEqual(["English", "한국어", "العربية"]);
    expect(elementWithText(target, "Lost.")).not.toBeNull();
  });
});

describe("choosing a language swaps the words in place (2.3)", () => {
  it("each name is a button of type button with aria-pressed, not a link; English is pressed first", async () => {
    const words = wordsOnDisk();
    const { target } = await open();
    for (const key of Object.keys(words)) {
      const b = buttonOf(target, key);
      expect(b, key).not.toBeNull();
      expect(b?.getAttribute("type")).toBe("button");
      expect(b?.getAttribute("aria-pressed"), key).toBe(key === "en" ? "true" : "false");
    }
    expect(row(target)?.querySelectorAll("a")).toHaveLength(0);
  });

  it("swaps the line and the link text to the chosen language, and lights only that name", async () => {
    const words = wordsOnDisk();
    const m = await open();
    await choose(m, "de");
    expect(elementWithText(m.target, words.de.line)).not.toBeNull();
    expect(elementWithText(m.target, words.en.line)).toBeNull();
    expect(textOf(home(m.target))).toBe(`${words.de.link} →`);
    for (const key of Object.keys(words)) expect(buttonOf(m.target, key)?.getAttribute("aria-pressed"), key).toBe(key === "de" ? "true" : "false");
    await choose(m, "ja");
    expect(textOf(home(m.target))).toBe(`${words.ja.link} →`);
    await choose(m, "en");
    expect(elementWithText(m.target, words.en.line)).not.toBeNull();
    expect(textOf(home(m.target))).toBe(`${words.en.link} →`);
  });

  it("does not navigate or touch the address", async () => {
    const before = window.location.href;
    const m = await open();
    await choose(m, "fr");
    await choose(m, "ar");
    expect(loader.navigation.goto).not.toHaveBeenCalled();
    expect(window.location.href).toBe(before);
    expect(window.location.hash).toBe("");
  });

  it("leaves the well's and the sky's DOM nodes the very same nodes after a switch", async () => {
    const m = await open();
    const world = /** @type {Element} */ (m.target.querySelector(".world"));
    const infall = /** @type {Element} */ (m.target.querySelector(".infall"));
    const nodes = [...world.querySelectorAll("*"), ...infall.querySelectorAll("*")];
    expect(nodes.length).toBeGreaterThan(50);
    await choose(m, "es");
    await choose(m, "zh-Hans");
    expect(m.target.querySelector(".world")).toBe(world);
    expect(m.target.querySelector(".infall")).toBe(infall);
    const after = [...world.querySelectorAll("*"), ...infall.querySelectorAll("*")];
    expect(after.length).toBe(nodes.length);
    nodes.forEach((n, i) => expect(after[i] === n && n.isConnected).toBe(true));
  });

  it("lights the chosen name in #e9edf8 and the rest in the faint ink, in the stylesheet", () => {
    const css = squashed();
    expect(css).toContain("#e9edf8");
    expect(css).toMatch(/\[aria-pressed=true\][^{}]*\{[^}]*color:#e9edf8/);
    expect(css).toMatch(/color:var\(--ink-faint\)/);
    expect(css).toMatch(/--ink-faint:#737e9e/);
    expect(css).toMatch(/button[^{}]*:hover[^{}]*\{[^}]*color:var\(--accent\)/);
  });
});

describe("direction and language on the words block (2.4)", () => {
  it("the block carries lang for the language shown, in every language", async () => {
    const words = wordsOnDisk();
    const m = await open();
    for (const key of Object.keys(words)) {
      await choose(m, key);
      const line = elementWithText(m.target, words[key].line);
      expect(line, key).not.toBeNull();
      expect(line?.closest("[lang]")?.getAttribute("lang"), key).toBe(key);
      expect(home(m.target)?.closest("[lang]")?.getAttribute("lang"), key).toBe(key);
    }
  });

  it("only an rtl entry sets dir=rtl on the block, and the arrow comes after the words as ←", async () => {
    const words = wordsOnDisk();
    const m = await open();
    await choose(m, "ar");
    expect(elementWithText(m.target, "سقطت هذه الصفحة في بئر جاذبية.")).not.toBeNull();
    const line = elementWithText(m.target, words.ar.line);
    expect(line?.closest("[dir]")?.getAttribute("dir")).toBe("rtl");
    expect(home(m.target)?.closest("[dir]")?.getAttribute("dir")).toBe("rtl");
    expect(textOf(home(m.target))).toBe("ارسم مسار العودة إلى الصفحة الرئيسية ←");
    await choose(m, "de");
    const de = elementWithText(m.target, words.de.line);
    expect(de?.closest("[dir=rtl]")).toBeNull();
    expect(home(m.target)?.closest("[dir=rtl]")).toBeNull();
    expect(textOf(home(m.target)).endsWith("→")).toBe(true);
    await choose(m, "en");
    expect(m.target.querySelector("[dir=rtl]")).toBeNull();
  });

  it("never changes the document's lang or dir", async () => {
    document.documentElement.setAttribute("lang", "en-GB");
    document.documentElement.setAttribute("dir", "ltr");
    const m = await open();
    await choose(m, "ar");
    await choose(m, "ja");
    expect(document.documentElement.getAttribute("lang")).toBe("en-GB");
    expect(document.documentElement.getAttribute("dir")).toBe("ltr");
    document.documentElement.removeAttribute("lang");
    document.documentElement.removeAttribute("dir");
  });
});

describe("the link goes home whatever language is shown (2.5)", () => {
  it("is always the app's home, never the site's per-language page", async () => {
    const words = wordsOnDisk();
    const m = await open();
    for (const key of Object.keys(words)) {
      await choose(m, key);
      const link = home(m.target);
      expect(link, key).not.toBeNull();
      expect(link?.getAttribute("href")).toBe(HOME);
      expect(m.target.innerHTML).not.toMatch(/orbit-site|\/de\/|href="[^"]*#/);
    }
  });
});

describe("the choice is not remembered (2.6)", () => {
  it("a second visit opens in English with English pressed, whatever was chosen before", async () => {
    const words = wordsOnDisk();
    const first = await open();
    await choose(first, "ja");
    loader.unmount();
    const second = await open();
    expect(elementWithText(second.target, words.en.line)).not.toBeNull();
    expect(buttonOf(second.target, "en")?.getAttribute("aria-pressed")).toBe("true");
    expect(buttonOf(second.target, "ja")?.getAttribute("aria-pressed")).toBe("false");
  });

  it("writes nothing to storage or cookies, and reads no browser language", async () => {
    const set = vi.spyOn(Storage.prototype, "setItem");
    const cookie = document.cookie;
    const m = await open();
    await choose(m, "pt");
    expect(set).not.toHaveBeenCalled();
    expect(document.cookie).toBe(cookie);
    set.mockRestore();
    const source = readFileSync(path.join(WEB, "src", PAGE), "utf8");
    expect(source).not.toMatch(/localStorage|sessionStorage|document\.cookie|navigator\.language|location\.hash|replaceState|pushState/);
  });
});

describe("the swap is announced (R3)", () => {
  it("the words block (line and link) is a polite live region, in every language", async () => {
    const words = wordsOnDisk();
    const m = await open();
    for (const key of Object.keys(words)) {
      await choose(m, key);
      const line = elementWithText(m.target, words[key].line);
      const live = line?.closest("[aria-live]");
      expect(live, `a live region around the line (${key})`).not.toBeNull();
      expect(live?.getAttribute("aria-live")).toBe("polite");
      expect(live?.contains(home(m.target)), "the link is inside the same region").toBe(true);
    }
  });

  it("the language row is not inside the live region", async () => {
    const m = await open();
    const live = elementWithText(m.target, wordsOnDisk().en.line)?.closest("[aria-live]");
    expect(live).not.toBeNull();
    expect(live?.contains(row(m.target))).toBe(false);
  });
});

describe("the English-only heading (R4)", () => {
  const state = (/** @type {Element} */ h) => JSON.stringify([...h.attributes].map((a) => [a.name, a.value]).filter(([n]) => n !== "lang").sort());

  it("always carries lang=en and stays in the page, whatever language is shown", async () => {
    const m = await open();
    const h1 = /** @type {Element} */ (m.target.querySelector("h1"));
    for (const key of Object.keys(wordsOnDisk())) {
      await choose(m, key);
      expect(m.target.querySelector("h1"), key).toBe(h1);
      expect(h1.getAttribute("lang"), key).toBe("en");
      expect(textOf(h1)).toBe("off the chart");
    }
  });

  it("gains a visually-hidden state once a non-English language is chosen, and loses it back in English", async () => {
    const m = await open();
    const h1 = /** @type {Element} */ (m.target.querySelector("h1"));
    const english = state(h1);
    await choose(m, "de");
    expect(state(h1), "a class or attribute marks it hidden").not.toBe(english);
    await choose(m, "ar");
    expect(state(h1)).not.toBe(english);
    await choose(m, "en");
    expect(state(h1)).toBe(english);
  });
});

describe("only the 404 changes", () => {
  it("a stumble (status >= 500) has no language row", async () => {
    const { target } = await open(loader, 503);
    expect(row(target)).toBeNull();
    expect(target.querySelector("button[aria-pressed]")).toBeNull();
  });

  it("any other status keeps its bare fact and no language row", async () => {
    const { target } = await open(loader, 403);
    expect(row(target)).toBeNull();
    expect(textOf(target)).toContain("Orbit couldn’t answer that · 403");
    expect(textOf(target.querySelector("a"))).toBe("return home");
  });
});

describe("keyboard (2.10) and motion (2.9), as far as source and DOM show", () => {
  it("the row follows the link in tab order and no button is taken out of it", async () => {
    const { target } = await open();
    const link = /** @type {Element} */ (home(target));
    const buttons = [...(row(target)?.querySelectorAll("button") ?? [])];
    expect(buttons.length).toBe(Object.keys(wordsOnDisk()).length);
    for (const b of buttons) {
      expect(link.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(b.hasAttribute("disabled")).toBe(false);
      expect(Number(b.getAttribute("tabindex") ?? 0)).toBeGreaterThanOrEqual(0);
    }
    expect(buttons.map((b) => b.tagName)).toEqual(buttons.map(() => "BUTTON"));
  });

  it("each row button has the page's focus ring (outline 2px accent) in the stylesheet", () => {
    expect(squashed()).toMatch(/button[^{}]*:focus-visible[^{}]*\{[^}]*outline:2pxsolidvar\(--accent\)/);
  });

  it("the line, the link and the row stand in one block that holds neither the heading nor the well", async () => {
    const { target } = await open();
    const line = elementWithText(target, wordsOnDisk().en.line);
    const a = [line, home(target), row(target)];
    expect(a.every(Boolean)).toBe(true);
    let block = /** @type {Element | null} */ (line);
    while (block && !a.every((e) => block?.contains(e))) block = block.parentElement;
    expect(block, "a common block").not.toBeNull();
    expect(block?.contains(target.querySelector("h1"))).toBe(false);
    expect(block?.contains(target.querySelector(".world"))).toBe(false);
  });

  it("the switch has no animation or transition of its own", () => {
    const svelte = readFileSync(path.join(WEB, "src", PAGE), "utf8");
    expect(svelte).not.toMatch(/\b(transition|in|out|animate):[a-z]/);
    const css = squashed();
    const rules = css.match(/[^{}]*(\[aria-pressed|aria-label=Languages)[^{}]*\{[^}]*\}/g) ?? [];
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule).not.toMatch(/transition|animation/);
  });
});

describe("type and spacing port the site's round-3 CSS (2.7, text only)", () => {
  const phone = () => {
    const css = squashed();
    const at = css.indexOf("@media(max-width:839.98px),(max-height:479.98px)");
    return at < 0 ? "" : css.slice(at);
  };

  it("the row: margin-top 26px, padding-top 14px, 1px rule at rgba(135,145,179,.2), gaps 6px 18px, max-width 680px", () => {
    const css = squashed();
    for (const d of ["margin-top:26px", "padding-top:14px", "border-top:1pxsolidrgba(135,145,179,.2)", "gap:6px18px", "max-width:680px", "flex-wrap:wrap"]) {
      expect(css, d).toContain(d);
    }
  });

  it("the items: 400 12px/1.3 Inter stack", () => {
    expect(squashed()).toMatch(/font:40012px\/1\.3Inter,system-ui,sans-serif/);
  });

  it("Arabic names and words use the site's Arabic stack and sizes; CJK its CJK stack", () => {
    const css = squashed();
    expect(css).toMatch(/:lang\(ar\)[^{}]*\{[^}]*font-family:system-ui,SegoeUI,NotoSansArabic,sans-serif/);
    expect(css).toMatch(/:lang\(ar\)[^{}]*\{[^}]*font-size:14px/);
    expect(css).toMatch(/:lang\(zh-Hans\)[^{}]*\{[^}]*font-family:system-ui,NotoSansCJKSC,NotoSansCJKJP/);
    expect(css).toMatch(/:lang\(ja\)/);
  });

  it("on the phone: margin 22px, gap 2px 16px, max-width 340px, items padding 7px 0, 44px (--p-hit) hit", () => {
    const p = phone();
    expect(p, "the phone block").not.toBe("");
    for (const d of ["margin-top:22px", "gap:2px16px", "max-width:340px", "padding:7px0"]) expect(p, d).toContain(d);
    expect(p).toMatch(/button[^{}]*\{[^}]*min-height:var\(--p-hit\)/);
  });
});

/** notfound.css with whitespace and quotes removed, so declarations compare as the site writes them. */
function squashed() {
  return readFileSync(path.join(WEB, "static/screens/notfound.css"), "utf8").replace(/\/\*[^]*?\*\//g, "").replace(/["']/g, "").replace(/\s+/g, "");
}
