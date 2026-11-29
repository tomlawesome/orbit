// #2016: a content-addressed store of compiled Svelte screens. Filled once per
// run by svelte-compiled-global-setup.mjs; read by svelteCompile(). The key is
// a hash of every input, so a stale entry can never be served.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { inject } from "vitest";

const repo = resolve(import.meta.dirname, "../..");
const defaultRoot = join(repo, "web/src");

let version;
export function svelteVersion() {
  version ??= JSON.parse(readFileSync(join(repo, "web/node_modules/svelte/package.json"), "utf8")).version;
  return version;
}

export function harnessOptions(file) {
  return { filename: file, generate: "client", dev: false };
}

const sortedJson = (value) =>
  JSON.stringify(value, (_k, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );

export function svelteKey({ source, options, version: v = svelteVersion() }) {
  return createHash("sha256").update(sortedJson([v, "compile", options, source])).digest("hex");
}

function svelteFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.name.endsWith(".svelte")) out.push(join(dir, e.name));
    }
  };
  walk(root);
  return out.sort();
}

// The fill loads the compiler with a plain require(), which the test runner's
// module graph (and any mock of the compiler path) never sees; a test file then
// counts only svelteCompile()'s own loads.
const loadCompilerNative = async () => createRequire(import.meta.url)("../../web/node_modules/svelte/src/compiler/index.js").compile;
const loadCompiler = async () => (await import("../../web/node_modules/svelte/src/compiler/index.js")).compile;

export async function fillStore({ root, store }) {
  mkdirSync(store, { recursive: true });
  const present = new Set(readdirSync(store));
  const wanted = new Set();
  const compiled = [];
  const skipped = [];
  let compile = null;
  for (const file of svelteFiles(root)) {
    const source = readFileSync(file, "utf8");
    const options = harnessOptions(file);
    const name = `${svelteKey({ source, options })}.js`;
    wanted.add(name);
    if (present.has(name)) continue;
    compile ??= await loadCompilerNative();
    let code;
    try {
      code = compile(source, options).js.code;
    } catch {
      skipped.push(file);
      wanted.delete(name);
      continue;
    }
    const tmp = join(store, `${name}.${process.pid}.tmp`);
    try {
      writeFileSync(tmp, code);
      renameSync(tmp, join(store, name));
    } catch {
      rmSync(tmp, { force: true });
      skipped.push(file);
      wanted.delete(name);
      continue;
    }
    compiled.push(file);
  }
  // Prune finished entries only. Another run's in-flight `.tmp` is left alone;
  // a `.tmp` goes only if it is this run's own or untouched for over an hour.
  const staleBefore = Date.now() - 3_600_000;
  for (const name of present) {
    if (name.endsWith(".tmp")) {
      let own = name.endsWith(`.${process.pid}.tmp`);
      if (!own) {
        try {
          own = statSync(join(store, name)).mtimeMs < staleBefore;
        } catch {
          own = false;
        }
      }
      if (own) rmSync(join(store, name), { force: true });
    } else if (name.endsWith(".js") && !wanted.has(name)) {
      rmSync(join(store, name), { force: true });
    }
  }
  return { compiled, skipped };
}

function injectedStore() {
  try {
    return inject("orbitSvelteCompiled") ?? null;
  } catch {
    return null;
  }
}

export async function svelteCompile({ root = defaultRoot, store = injectedStore() } = {}) {
  let real = null;
  const complete =
    store !== null &&
    svelteFiles(root).every((f) => existsSync(join(store, `${svelteKey({ source: readFileSync(f, "utf8"), options: harnessOptions(f) })}.js`)));
  if (!complete) real = await loadCompiler();
  return (source, options) => {
    if (store !== null) {
      const path = join(store, `${svelteKey({ source, options })}.js`);
      if (existsSync(path)) return { js: { code: readFileSync(path, "utf8") } };
    }
    if (real === null) throw new Error(`no stored compile for ${options?.filename} and the compiler is not loaded`);
    return real(source, options);
  };
}
