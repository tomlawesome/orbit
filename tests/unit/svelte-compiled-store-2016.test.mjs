import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, chmodSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, inject, vi } from "vitest";

const TWO_HOURS_MS = 2 * 3_600_000;

/*
 * #2016 (compile the Svelte screens once per run): the compiled-screen store.
 *
 * A second global setup, tests/support/svelte-compiled-global-setup.mjs,
 * compiles every web/src *.svelte once, before the workers start, into a
 * content-addressed store (tmp/svelte-compiled/, one `<key>.js` per input) and
 * publishes it as `orbitSvelteCompiled`. tests/support/svelte-compiled.mjs holds
 * the key and fill functions and exports svelteCompile(). Written from the
 * decision note alone.
 *
 * Names this file fixes (the builder follows them):
 *   svelteVersion()                         -> the installed Svelte version string
 *   harnessOptions(file)                    -> { filename: file, generate: "client", dev: false }
 *   svelteKey({ source, options, version? })-> hex SHA-256 key; version defaults to svelteVersion();
 *                                              the filename is part of `options`
 *   fillStore({ root, store })              -> Promise<{ compiled: string[], skipped: string[] }>
 *                                              (absolute paths of the files it compiled / could not compile)
 *   svelteCompile({ root?, store? })        -> Promise<(source, options) => { js: { code } }>
 *                                              root defaults to web/src; store defaults to
 *                                              inject("orbitSvelteCompiled"); store: null means none
 */

const repo = resolve(import.meta.dirname, "../..");
const webSrc = join(repo, "web/src");
const compilerPath = join(repo, "web/node_modules/svelte/src/compiler/index.js");
const compilerHref = pathToFileURL(compilerPath).href;

/* Counts loads of Svelte's compiler module; the real module is what loads. */
const seen = vi.hoisted(() => ({ loads: 0 }));
vi.mock("../../web/node_modules/svelte/src/compiler/index.js", async () => {
  seen.loads += 1;
  return await vi.importActual("../../web/node_modules/svelte/src/compiler/index.js");
});

// chunk-inputs: tests/support/svelte-compiled.mjs
const helper = () => import(pathToFileURL(join(repo, "tests/support/svelte-compiled.mjs")).href);
const realCompile = async () => (await vi.importActual(compilerHref)).compile;

const SOURCES = {
  "Alpha.svelte": "<script>let n = $state(1);</script>\n<button onclick={() => n++}>{n}</button>\n",
  "nested/Beta.svelte": "<p class=\"b\">beta</p>\n<style>.b { color: red; }</style>\n",
  "Gamma.svelte": "<h1>gamma</h1>\n",
};

let dir;
let root;
let store;
const abs = (name) => join(root, name);

function lay(files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(abs(name), text);
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "svelte-store-2016-"));
  root = join(dir, "src");
  store = join(dir, "store");
  mkdirSync(root, { recursive: true });
  lay(SOURCES);
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

async function expectedCode(name, source = SOURCES[name]) {
  const { harnessOptions } = await helper();
  return (await realCompile())(source, harnessOptions(abs(name))).js.code;
}
const entries = () => (existsSync(store) ? readdirSync(store).sort() : []);

describe("#2016 filling the store", () => {
  it("1. an empty store gets one entry per .svelte file, byte for byte Svelte's own js.code", async () => {
    const { fillStore, svelteKey, harnessOptions } = await helper();
    await fillStore({ root, store });
    const want = Object.keys(SOURCES).map((name) => `${svelteKey({ source: SOURCES[name], options: harnessOptions(abs(name)) })}.js`).sort();
    expect(entries()).toEqual(want);
    for (const name of Object.keys(SOURCES)) {
      const key = svelteKey({ source: SOURCES[name], options: harnessOptions(abs(name)) });
      expect(readFileSync(join(store, `${key}.js`), "utf8")).toBe(await expectedCode(name));
    }
  });

  it("2. filling again with nothing changed compiles nothing and rewrites nothing", async () => {
    const { fillStore } = await helper();
    await fillStore({ root, store });
    const before = Object.fromEntries(entries().map((f) => { const s = statSync(join(store, f)); return [f, [s.ino, s.mtimeMs]]; }));
    const again = await fillStore({ root, store });
    expect(again.compiled).toEqual([]);
    expect(entries()).toEqual(Object.keys(before).sort());
    for (const f of entries()) {
      const s = statSync(join(store, f));
      expect([s.ino, s.mtimeMs]).toEqual(before[f]);
    }
  });

  it("3. after one file changes, filling compiles exactly that file and its old entry is gone", async () => {
    const { fillStore, svelteKey, harnessOptions } = await helper();
    await fillStore({ root, store });
    const oldKey = svelteKey({ source: SOURCES["Gamma.svelte"], options: harnessOptions(abs("Gamma.svelte")) });
    const edited = "<h1>gamma, edited</h1>\n";
    writeFileSync(abs("Gamma.svelte"), edited);
    const result = await fillStore({ root, store });
    expect(result.compiled).toEqual([abs("Gamma.svelte")]);
    expect(existsSync(join(store, `${oldKey}.js`))).toBe(false);
    const newKey = svelteKey({ source: edited, options: harnessOptions(abs("Gamma.svelte")) });
    expect(readFileSync(join(store, `${newKey}.js`), "utf8")).toBe(await expectedCode("Gamma.svelte", edited));
    expect(entries()).toHaveLength(Object.keys(SOURCES).length);
  });

  it("5. a file that does not compile does not fail the fill; the others are stored", async () => {
    const { fillStore } = await helper();
    const broken = "<div><span></div>\n<script>let = ;</script>\n";
    lay({ "Broken.svelte": broken });
    await expect((async () => (await realCompile())(broken, { filename: abs("Broken.svelte"), generate: "client", dev: false }))()).rejects.toThrow();
    const result = await fillStore({ root, store });
    expect(entries()).toHaveLength(Object.keys(SOURCES).length);
    expect(result.skipped).toEqual([abs("Broken.svelte")]);
  });

  it("11. another run's fresh in-flight temp file survives a fill; one over an hour old is removed", async () => {
    const { fillStore } = await helper();
    mkdirSync(store, { recursive: true });
    const other = process.pid + 1;
    const fresh = join(store, `aaaa.js.${other}.tmp`);
    const old = join(store, `bbbb.js.${other}.tmp`);
    writeFileSync(fresh, "in flight");
    writeFileSync(old, "abandoned");
    const longAgo = new Date(Date.now() - TWO_HOURS_MS);
    utimesSync(old, longAgo, longAgo);
    await fillStore({ root, store });
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(old)).toBe(false);
  });

  it("12. a failed write does not throw: the screen goes in skipped and no temp file of this run is left", async () => {
    const { fillStore } = await helper();
    await fillStore({ root, store });
    lay({ "Delta.svelte": "<h2>delta</h2>\n" });
    chmodSync(store, 0o555);
    try {
      const result = await fillStore({ root, store });
      expect(result.skipped).toEqual([abs("Delta.svelte")]);
      expect(result.compiled).toEqual([]);
      expect(entries().filter((f) => f.endsWith(".tmp"))).toEqual([]);
    } finally {
      chmodSync(store, 0o755);
    }
  });
});

describe("#2016 the key", () => {
  const base = { source: "<p>x</p>", options: { filename: "/a/X.svelte", generate: "client", dev: false } };

  it("4. changes when the source, an option value, the filename or the Svelte version changes alone; option order does not matter", async () => {
    const { svelteKey } = await helper();
    const key = svelteKey(base);
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
    expect(svelteKey({ ...base })).toBe(key);
    expect(svelteKey({ ...base, source: "<p>y</p>" })).not.toBe(key);
    expect(svelteKey({ ...base, options: { ...base.options, dev: true } })).not.toBe(key);
    expect(svelteKey({ ...base, options: { ...base.options, generate: "server" } })).not.toBe(key);
    expect(svelteKey({ ...base, options: { ...base.options, filename: "/a/Y.svelte" } })).not.toBe(key);
    expect(svelteKey({ ...base, version: "0.0.0-other" })).not.toBe(key);
    expect(svelteKey({ ...base, version: "0.0.0-other" })).not.toBe(svelteKey({ ...base, version: "0.0.1-other" }));
    const shuffled = { dev: false, generate: "client", filename: "/a/X.svelte" };
    expect(svelteKey({ ...base, options: shuffled })).toBe(key);
  });
});

describe("#2016 svelteCompile()", () => {
  it("6. over a complete store, returns the stored code and never loads Svelte's compiler module", async () => {
    const first = await helper();
    await first.fillStore({ root, store });
    vi.resetModules();
    seen.loads = 0;
    const { svelteCompile, harnessOptions } = await helper();
    const compile = await svelteCompile({ root, store });
    expect(typeof compile).toBe("function");
    for (const name of Object.keys(SOURCES)) {
      const out = compile(SOURCES[name], harnessOptions(abs(name)));
      expect(out.js.code).toBe(await expectedCode(name));
    }
    /* expectedCode uses vi.importActual, which bypasses the counting mock. */
    expect(seen.loads).toBe(0);
  });

  it("7. with no store, returns the same bytes as a plain compile (and does load the compiler)", async () => {
    vi.resetModules();
    seen.loads = 0;
    const { svelteCompile, harnessOptions } = await helper();
    const compile = await svelteCompile({ root, store: null });
    for (const name of Object.keys(SOURCES)) {
      expect(compile(SOURCES[name], harnessOptions(abs(name))).js.code).toBe(await expectedCode(name));
    }
    /* control for test 6: the counting mock does see a real load */
    expect(seen.loads).toBeGreaterThan(0);
  });

  it("8. with a store filled before an edit, returns the compile of the new contents, never the old entry", async () => {
    const first = await helper();
    await first.fillStore({ root, store });
    const edited = "<h1>gamma, edited after the fill</h1>\n";
    writeFileSync(abs("Gamma.svelte"), edited);
    vi.resetModules();
    const { svelteCompile, harnessOptions } = await helper();
    const compile = await svelteCompile({ root, store });
    const code = compile(edited, harnessOptions(abs("Gamma.svelte"))).js.code;
    expect(code).toBe(await expectedCode("Gamma.svelte", edited));
    expect(code).not.toBe(await expectedCode("Gamma.svelte"));
  });
});

describe("#2016 in the real run", () => {
  it("9. the injected store has an entry for every .svelte file under web/src", async () => {
    const injected = inject("orbitSvelteCompiled");
    expect(typeof injected).toBe("string");
    const { svelteKey, harnessOptions } = await helper();
    const files = [];
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(join(d, e.name));
        else if (e.name.endsWith(".svelte")) files.push(join(d, e.name));
      }
    };
    walk(webSrc);
    expect(files.length).toBeGreaterThan(50);
    const missing = files.filter((f) => !existsSync(join(injected, `${svelteKey({ source: readFileSync(f, "utf8"), options: harnessOptions(f) })}.js`)));
    expect(missing).toEqual([]);
  });

  it("10. neither mail-sender harness file loads the compiler directly; both take it from svelteCompile()", () => {
    for (const name of ["v19-mail-sender-check.test.mjs", "v19-mail-sender-rows-1650.test.mjs"]) {
      const text = readFileSync(join(repo, "tests/unit", name), "utf8");
      expect(text, name).not.toContain("compiler/index.js");
      expect(text, name).toContain("compile = await svelteCompile();");
    }
  });
});
