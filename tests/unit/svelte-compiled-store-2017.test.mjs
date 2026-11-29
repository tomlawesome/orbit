// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, inject, vi } from "vitest";

/*
 * #2017 (move the other Svelte-compiling test files onto the compile-once
 * store): recipes, the entry point in the key, the compiler option, svelteStored
 * and the single door. Written from the decision note (sections 1-3) alone.
 * Test names start with the note's behaviour number ("B1" ... "B13").
 *
 * Interface assumptions (the note leaves the exact shape open; most literal reading):
 *   fillStore({ root, store, recipes })  recipes: array of "screen" | "page" | "named", default ["screen"].
 *   fillStore({ ..., named: [{ file, entry, options }] })  A: the named list is passable as `named`
 *       (absolute `file`, `entry` "compile" | "compileModule"); with no `named` the built-in list is used.
 *   svelteKey({ source, options, entry })  entry defaults to "compile".
 *   svelteCompile({ root, store, recipes, compiler })  the function gets a `.compileModule` property.
 *   svelteStored({ entry, source, options, store })  A: takes `store` like svelteCompile (default: injected); entry defaults to "compile".
 *   A: the page recipe's source is the JSDoc-stripped text, with the expression below.
 */

const repo = resolve(import.meta.dirname, "../..");
const webSrc = join(repo, "web/src");
const compilerPath = join(repo, "web/node_modules/svelte/src/compiler/index.js");
const compilerHref = pathToFileURL(compilerPath).href;

const seen = vi.hoisted(() => ({ loads: 0 }));
vi.mock("../../web/node_modules/svelte/src/compiler/index.js", async () => {
  seen.loads += 1;
  return await vi.importActual("../../web/node_modules/svelte/src/compiler/index.js");
});

const helper = () => import(pathToFileURL(join(repo, "tests/support/svelte-compiled.mjs")).href);
const realCompiler = async () => vi.importActual(compilerHref);
const strip = (s) => s.replace(/\/\*\*(?:(?!\*\/)[^])*\*\//g, "");

const SOURCES = {
  "Card.svelte": "<script>\n  /** @type {number} */\n  let n = $state(1);\n  /** @param {number} x */\n  const f = (x) => x + 1;\n</script>\n<button onclick={() => (n = f(n))}>{n}</button>\n",
  "Plain.svelte": "<h1>plain</h1>\n",
  "counter.svelte.js": "/** @type {{ n: number }} */\nexport const c = $state({ n: 0 });\n/** bump */\nexport function bump() { c.n += 1; }\n",
};

let dir;
let root;
let store;
const abs = (name) => join(root, name);
const lay = (files) => { for (const [name, text] of Object.entries(files)) { mkdirSync(join(root, name, ".."), { recursive: true }); writeFileSync(abs(name), text); } };
const entries = () => (existsSync(store) ? readdirSync(store).filter((f) => f.endsWith(".js")).sort() : []);
const opts = (file, extra = {}) => ({ filename: file, generate: "client", dev: false, ...extra });
const read = (key) => readFileSync(join(store, `${key}.js`), "utf8");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "svelte-store-2017-"));
  root = join(dir, "src");
  store = join(dir, "store");
  mkdirSync(root, { recursive: true });
  lay(SOURCES);
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

async function pageExpected(name) {
  const c = await realCompiler();
  const src = strip(SOURCES[name]);
  return (name.endsWith(".svelte.js") ? c.compileModule(src, opts(abs(name))) : c.compile(src, opts(abs(name)))).js.code;
}

describe("#2017 the page recipe and the key", () => {
  it("B1. the page recipe writes one entry per .svelte and .svelte.js, byte for byte Svelte's own output for the JSDoc-stripped source", async () => {
    const { fillStore, svelteKey } = await helper();
    await fillStore({ root, store, recipes: ["page"] });
    expect(entries()).toHaveLength(3);
    for (const name of Object.keys(SOURCES)) {
      const entry = name.endsWith(".svelte.js") ? "compileModule" : "compile";
      const key = svelteKey({ source: strip(SOURCES[name]), options: opts(abs(name)), entry });
      expect(read(key), name).toBe(await pageExpected(name));
    }
    // the strip matters: the stripped and unstripped outputs differ
    const c = await realCompiler();
    expect(c.compile(SOURCES["Card.svelte"], opts(abs("Card.svelte"))).js.code).not.toBe(await pageExpected("Card.svelte"));
  });

  it("B2. the key changes when only the entry point changes; no entry equals compile", async () => {
    const { svelteKey } = await helper();
    const base = { source: "export const a = 1;", options: opts("/a/x.svelte.js") };
    expect(svelteKey({ ...base, entry: "compileModule" })).not.toBe(svelteKey({ ...base, entry: "compile" }));
    expect(svelteKey(base)).toBe(svelteKey({ ...base, entry: "compile" }));
  });
});

describe("#2017 filling with several recipes", () => {
  it("B3. every asked recipe keeps its entries; a second fill compiles nothing; a recipe no longer asked for is removed", async () => {
    const { fillStore, svelteKey } = await helper();
    await fillStore({ root, store, recipes: ["screen", "page"] });
    const screenKey = svelteKey({ source: SOURCES["Card.svelte"], options: opts(abs("Card.svelte")) });
    const pageKey = svelteKey({ source: strip(SOURCES["Card.svelte"]), options: opts(abs("Card.svelte")) });
    expect(existsSync(join(store, `${screenKey}.js`))).toBe(true);
    expect(existsSync(join(store, `${pageKey}.js`))).toBe(true);
    // screen: 2 .svelte; page: 2 .svelte + 1 module
    expect(entries()).toHaveLength(5);
    const before = Object.fromEntries(entries().map((f) => [f, statSync(join(store, f)).mtimeMs]));
    const again = await fillStore({ root, store, recipes: ["screen", "page"] });
    expect(again.compiled).toEqual([]);
    expect(Object.fromEntries(entries().map((f) => [f, statSync(join(store, f)).mtimeMs]))).toEqual(before);
    await fillStore({ root, store, recipes: ["screen"] });
    expect(entries()).toHaveLength(2);
    expect(existsSync(join(store, `${pageKey}.js`))).toBe(false);
    expect(existsSync(join(store, `${screenKey}.js`))).toBe(true);
  });

  it("B4. a named entry is stored under exactly its listed options; a listed file that is missing is skipped, not fatal", async () => {
    const { fillStore, svelteKey } = await helper();
    const bare = { generate: "server", filename: "Plain.svelte" };
    const named = [
      { file: abs("Plain.svelte"), entry: "compile", options: bare },
      { file: abs("counter.svelte.js"), entry: "compileModule", options: { generate: "client", filename: "counter.svelte.js" } },
      { file: abs("Missing.svelte"), entry: "compile", options: { generate: "client", filename: "Missing.svelte" } },
    ];
    await expect(fillStore({ root, store, recipes: ["named"], named })).resolves.toBeDefined();
    expect(entries()).toHaveLength(2);
    const c = await realCompiler();
    expect(read(svelteKey({ source: SOURCES["Plain.svelte"], options: bare }))).toBe(c.compile(SOURCES["Plain.svelte"], bare).js.code);
    const modOpts = { generate: "client", filename: "counter.svelte.js" };
    expect(read(svelteKey({ source: SOURCES["counter.svelte.js"], options: modOpts, entry: "compileModule" }))).toBe(
      c.compileModule(SOURCES["counter.svelte.js"], modOpts).js.code,
    );
  });
});

describe("#2017 svelteCompile()", () => {
  it("B5. over a complete store, the compileModule property returns the stored code and the compiler module is never loaded", async () => {
    const first = await helper();
    await first.fillStore({ root, store, recipes: ["screen", "page"] });
    vi.resetModules();
    seen.loads = 0;
    const { svelteCompile } = await helper();
    const compile = await svelteCompile({ root, store, recipes: ["screen", "page"] });
    expect(typeof compile.compileModule).toBe("function");
    const name = "counter.svelte.js";
    expect(compile.compileModule(strip(SOURCES[name]), opts(abs(name))).js.code).toBe(await pageExpected(name));
    expect(seen.loads).toBe(0);
  });

  it("B6. with compiler: true the compiler loads once on creation; a stored source gives the stored bytes; an inline source gives a plain compile", async () => {
    const first = await helper();
    await first.fillStore({ root, store });
    vi.resetModules();
    seen.loads = 0;
    const { svelteCompile } = await helper();
    const compile = await svelteCompile({ root, store, compiler: true });
    expect(seen.loads).toBe(1);
    const stored = compile(SOURCES["Card.svelte"], opts(abs("Card.svelte")));
    const c = await realCompiler();
    expect(stored.js.code).toBe(c.compile(SOURCES["Card.svelte"], opts(abs("Card.svelte"))).js.code);
    const inline = "<p>inline {1 + 1}</p>\n";
    const o = { filename: "stub.svelte", generate: "client", dev: false };
    expect(compile(inline, o).js.code).toBe(c.compile(inline, o).js.code);
    expect(seen.loads).toBe(1);
  });

  it("B7. over a complete store a miss that is a file under the root throws and names the file, with and without compiler: true; over an incomplete store it returns the plain compile", async () => {
    const first = await helper();
    await first.fillStore({ root, store });
    vi.resetModules();
    const { svelteCompile } = await helper();
    const wrong = opts(abs("Plain.svelte"), { generate: "server" });
    for (const compiler of [false, true]) {
      const compile = await svelteCompile({ root, store, compiler });
      expect(() => compile(SOURCES["Plain.svelte"], wrong), `compiler ${compiler}, source text`).toThrow(/Plain\.svelte[^]*server|server[^]*Plain\.svelte/); // names file and options
      // a path under the root, with other text
      expect(() => compile("<p>other</p>", opts(abs("Plain.svelte"))), `compiler ${compiler}, path`).toThrow(/Plain\.svelte/);
    }
    // incomplete: a file was added after the fill
    lay({ "Late.svelte": "<p>late</p>\n" });
    vi.resetModules();
    const again = await helper();
    const compile = await again.svelteCompile({ root, store });
    const c = await realCompiler();
    expect(compile(SOURCES["Plain.svelte"], wrong).js.code).toBe(c.compile(SOURCES["Plain.svelte"], wrong).js.code);
  });

  it("B8. svelteStored returns the code for a hit and null for a miss, and never loads the compiler", async () => {
    const first = await helper();
    await first.fillStore({ root, store, recipes: ["screen", "page"] });
    vi.resetModules();
    seen.loads = 0;
    const { svelteStored } = await helper();
    const o = opts(abs("Plain.svelte"));
    expect(svelteStored({ source: SOURCES["Plain.svelte"], options: o, store })).toBe(await (async () => (await realCompiler()).compile(SOURCES["Plain.svelte"], o).js.code)());
    expect(svelteStored({ entry: "compile", source: "<p>never stored</p>", options: o, store })).toBeNull();
    const m = opts(abs("counter.svelte.js"));
    expect(svelteStored({ entry: "compileModule", source: strip(SOURCES["counter.svelte.js"]), options: m, store })).toBe(await pageExpected("counter.svelte.js"));
    expect(svelteStored({ entry: "compile", source: strip(SOURCES["counter.svelte.js"]), options: m, store })).toBeNull();
    expect(seen.loads).toBe(0);
  });

  it("B9. fixture sources compile to the same bytes with and without dev: false", async () => {
    const c = await realCompiler();
    for (const name of ["Card.svelte", "Plain.svelte"]) {
      const withOpt = c.compile(SOURCES[name], opts(abs(name))).js.code;
      const without = c.compile(SOURCES[name], { filename: abs(name), generate: "client" }).js.code;
      expect(without, name).toBe(withOpt);
    }
  });
});

describe("#2017 in the real run", () => {
  const files = (suffix, d = webSrc, out = []) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) files(suffix, join(d, e.name), out);
      else if (e.name.endsWith(suffix)) out.push(join(d, e.name));
    }
    return out;
  };

  it("B10. the injected store holds a screen and a page entry for every .svelte, a page entry for every .svelte.js, and every named entry", async () => {
    const injected = inject("orbitSvelteCompiled");
    expect(typeof injected).toBe("string");
    const { svelteKey, svelteStored } = await helper();
    const missing = [];
    const svelte = files(".svelte");
    expect(svelte.length).toBeGreaterThan(50);
    for (const f of svelte) {
      const src = readFileSync(f, "utf8");
      if (svelteStored({ source: src, options: opts(f), store: injected }) === null) missing.push(`screen ${f}`);
      if (svelteStored({ source: strip(src), options: opts(f), store: injected }) === null) missing.push(`page ${f}`);
    }
    const modules = files(".svelte.js");
    expect(modules.length).toBeGreaterThan(0);
    for (const f of modules) {
      if (svelteStored({ entry: "compileModule", source: strip(readFileSync(f, "utf8")), options: opts(f), store: injected }) === null) missing.push(`module ${f}`);
    }
    // the six named entries (A: options word for word as the tests pass them)
    const lib = (p) => join(webSrc, p);
    const named = [
      ["lib/AccountCard.svelte", "compile", { generate: "client", filename: "AccountCard.svelte" }],
      ["lib/flight/Leave.svelte", "compile", { generate: "client", filename: "Leave.svelte" }],
      ["lib/Chrome.svelte", "compile", { generate: "client", filename: "Chrome.svelte" }],
      ["lib/Chrome.svelte", "compile", { generate: "client", filename: "ChromeWithFlight.svelte" }],
      ["lib/sign-out.svelte.js", "compileModule", { generate: "client", filename: "sign-out.svelte.js" }],
      ["routes/about/Credit.svelte", "compile", { generate: "server", filename: "Credit.svelte" }],
    ];
    for (const [p, entry, options] of named) {
      if (svelteStored({ entry, source: readFileSync(lib(p), "utf8"), options, store: injected }) === null) missing.push(`named ${p} ${options.filename}`);
    }
    expect(missing).toEqual([]);
    expect(svelteKey({ source: "x", options: {} })).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("B11. through createPageLoader: a real page loads the compiler zero times; a host outside web/src loads it once and its real child still mounts", async () => {
    vi.resetModules();
    seen.loads = 0;
    const { createPageLoader } = await import(pathToFileURL(join(repo, "tests/support/svelte-page.mjs")).href);
    const loader = createPageLoader("store2017-real");
    try {
      const { target } = await loader.mount("lib/flight/RingCard.svelte", { word: true });
      expect(target.textContent).toContain("orbit");
      expect(seen.loads).toBe(0);
    } finally {
      loader.unmount();
      loader.teardown();
    }

    vi.resetModules();
    seen.loads = 0;
    const page2 = await import(pathToFileURL(join(repo, "tests/support/svelte-page.mjs")).href);
    mkdirSync(join(repo, "tmp"), { recursive: true });
    const hostDir = mkdtempSync(join(repo, "tmp", "store2017-host-"));
    const hostFile = join(hostDir, "Host.svelte");
    writeFileSync(hostFile, '<script>\n  import RingCard from "../../web/src/lib/flight/RingCard.svelte";\n</script>\n<section id="host"><RingCard word={true} /></section>\n');
    const loader2 = page2.createPageLoader("store2017-host");
    try {
      const { target } = await loader2.mount(hostFile, {});
      expect(target.querySelector("#host .ringword")?.textContent).toBe("orbit");
      expect(seen.loads).toBe(1);
    } finally {
      loader2.unmount();
      loader2.teardown();
      rmSync(hostDir, { recursive: true, force: true });
    }
  });

  it("B12. the single door: only the store, its two tests, archive-controller-1975 and pocket-tap-floor-lib load the compiler; the seven screens files pass dev: false", () => {
    const allowed = new Set([
      "tests/support/svelte-compiled.mjs",
      "tests/unit/svelte-compiled-store-2016.test.mjs",
      "tests/unit/svelte-compiled-store-2017.test.mjs",
      "tests/unit/archive-controller-1975.test.mjs",
      "tests/support/pocket-tap-floor-lib.mjs",
    ]);
    const hits = [];
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) { if (e.name !== "node_modules") walk(p); continue; }
        if (!/\.(mjs|js|ts|svelte)$/.test(e.name)) continue;
        const rel = p.slice(repo.length + 1);
        const text = readFileSync(p, "utf8");
        if ((text.includes("svelte/compiler") || text.includes("compiler/index.js")) && !allowed.has(rel)) hits.push(rel);
      }
    };
    walk(join(repo, "tests"));
    expect(hits.sort()).toEqual([]);
    for (const name of [
      "inbox-screens-landed-then-reread", "inbox-relay-address-copy", "inbox-terminal-outcomes-screen", "review-card-flagged-held-1823",
      "administration-failed-card-screens", "administration-mail-settings-screens", "administration-archive-storage-screens-1792",
    ]) {
      const text = readFileSync(join(repo, "tests/unit", `${name}.test.mjs`), "utf8");
      expect(text, name).toMatch(/dev:\s*false/);
    }
  });
});

describe("#2017 the #2016 tests", () => {
  it("B13. the #2016 test file is still in place for the run (it must pass unedited)", () => {
    expect(existsSync(join(repo, "tests/unit/svelte-compiled-store-2016.test.mjs"))).toBe(true);
  });
});
