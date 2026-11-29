// #2016: a content-addressed store of compiled Svelte screens. Filled once per
// run by svelte-compiled-global-setup.mjs; read by svelteCompile() and
// svelteStored(). The key is a hash of every input, so a stale entry can never
// be served.
//
// #2017: the single door to Svelte's compiler. No other test file loads it
// (archive-controller-1975 aside, for its source map). The fill knows three
// recipes, the sets of compiles the suite makes:
//   screen  every *.svelte, as on disk, harnessOptions (the #2016 recipe);
//   page    every *.svelte and *.svelte.js with its JSDoc blocks removed
//           (stripJsdoc), harnessOptions: what svelte-page.mjs compiles;
//   named   NAMED below, word for word what three test files pass.
// A lookup never names a recipe: the key is what is handed to the compiler.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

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

/* JSDoc comments carry no behaviour, and the compiler prints one on an arrow's
   parameter with the parameter wrapped in brackets, which is not JavaScript:
   svelte-page.mjs drops them before compiling, and the page recipe with it. */
export const stripJsdoc = (/** @type {string} */ source) => source.replace(/\/\*\*(?:(?!\*\/)[^])*\*\//g, "");

/* The named recipe: compiles three test files make under a bare filename or for
   the server, whose output differs from the screen recipe's (the scoped-style
   class is a hash of the filename). `file` is relative to the root. */
const NAMED = [
  // home-swatch-saves-theme and sign-out-provider-session
  { file: "lib/AccountCard.svelte", entry: "compile", options: { generate: "client", filename: "AccountCard.svelte" } },
  // sign-out-provider-session
  { file: "lib/flight/Leave.svelte", entry: "compile", options: { generate: "client", filename: "Leave.svelte" } },
  // sign-out-provider-session
  { file: "lib/Chrome.svelte", entry: "compile", options: { generate: "client", filename: "Chrome.svelte" } },
  // sign-out-provider-session, the same Chrome over the compiled Leave (#1439)
  { file: "lib/Chrome.svelte", entry: "compile", options: { generate: "client", filename: "ChromeWithFlight.svelte" } },
  // sign-out-provider-session
  { file: "lib/sign-out.svelte.js", entry: "compileModule", options: { generate: "client", filename: "sign-out.svelte.js" } },
  // about-credits
  { file: "routes/about/Credit.svelte", entry: "compile", options: { generate: "server", filename: "Credit.svelte" } },
];

const sortedJson = (value) =>
  JSON.stringify(value, (_k, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );

export function svelteKey({ source, options, entry = "compile", version: v = svelteVersion() }) {
  return createHash("sha256").update(sortedJson([v, entry, options, source])).digest("hex");
}

function sourceFiles(root, suffixes) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (suffixes.some((s) => e.name.endsWith(s))) out.push(join(dir, e.name));
    }
  };
  walk(root);
  return out.sort();
}

/** Every compile the asked recipes make: { file, entry, source, options }, or { file, missing } for an absent named file. */
function recipeJobs({ root, recipes, named }) {
  const jobs = [];
  for (const recipe of recipes) {
    if (recipe === "screen") {
      for (const file of sourceFiles(root, [".svelte"])) jobs.push({ file, entry: "compile", source: readFileSync(file, "utf8"), options: harnessOptions(file) });
    } else if (recipe === "page") {
      for (const file of sourceFiles(root, [".svelte", ".svelte.js"])) {
        const entry = file.endsWith(".svelte") ? "compile" : "compileModule";
        jobs.push({ file, entry, source: stripJsdoc(readFileSync(file, "utf8")), options: harnessOptions(file) });
      }
    } else if (recipe === "named") {
      for (const n of named) {
        const file = resolve(root, n.file);
        if (!existsSync(file)) jobs.push({ file, missing: true });
        else jobs.push({ file, entry: n.entry ?? "compile", source: readFileSync(file, "utf8"), options: n.options });
      }
    } else {
      throw new Error(`unknown Svelte store recipe ${JSON.stringify(recipe)}`);
    }
  }
  return jobs;
}

// The fill loads the compiler with a plain require(), which the test runner's
// module graph (and any mock of the compiler path) never sees; a test file then
// counts only svelteCompile()'s own loads.
const loadCompilerNative = async () => createRequire(import.meta.url)("../../web/node_modules/svelte/src/compiler/index.js");
const loadCompiler = async () => await import("../../web/node_modules/svelte/src/compiler/index.js");

export async function fillStore({ root, store, recipes = ["screen"], named = NAMED }) {
  mkdirSync(store, { recursive: true });
  const present = new Set(readdirSync(store));
  const wanted = new Set();
  const tried = new Set();
  const compiled = [];
  const skipped = [];
  let compiler = null;
  for (const job of recipeJobs({ root, recipes, named })) {
    if (job.missing) {
      skipped.push(job.file);
      continue;
    }
    const name = `${svelteKey(job)}.js`;
    // Two recipes can ask for the same compile (a file with no JSDoc block).
    if (tried.has(name)) continue;
    tried.add(name);
    wanted.add(name);
    if (present.has(name)) continue;
    compiler ??= await loadCompilerNative();
    let code;
    try {
      code = compiler[job.entry](job.source, job.options).js.code;
    } catch {
      skipped.push(job.file);
      wanted.delete(name);
      continue;
    }
    const tmp = join(store, `${name}.${process.pid}.tmp`);
    try {
      writeFileSync(tmp, code);
      renameSync(tmp, join(store, name));
    } catch {
      rmSync(tmp, { force: true });
      skipped.push(job.file);
      wanted.delete(name);
      continue;
    }
    compiled.push(job.file);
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

/** The stored code for this compile, or null. Never loads the compiler. */
export function svelteStored({ entry = "compile", source, options, store = injectedStore() }) {
  if (store === null) return null;
  const path = join(store, `${svelteKey({ source, options, entry })}.js`);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/**
 * A compile function (with a `compileModule` property of the same shape) that
 * serves the store. The compiler loads on creation when the store is not
 * complete for `recipes`, or always with `compiler: true` (for sources written
 * at run time, which no fill can hold).
 */
export async function svelteCompile({ root = defaultRoot, store = injectedStore(), recipes = ["screen"], compiler = false, named = NAMED } = {}) {
  const complete =
    store !== null && recipeJobs({ root, recipes, named }).every((job) => job.missing || existsSync(join(store, `${svelteKey(job)}.js`)));
  const real = !complete || compiler ? await loadCompiler() : null;
  /* Over a complete store, a miss for a file under the root is a compile the
     fill should have made: an option or the source drifted. Refused, so the
     whole tree is not quietly compiled again in the test's time. */
  const fileOf = (source, options) => {
    const filename = options?.filename;
    if (typeof filename === "string" && isAbsolute(filename) && filename.startsWith(root + sep)) return filename;
    return sourceFiles(root, [".svelte", ".svelte.js"]).find((f) => readFileSync(f, "utf8") === source) ?? null;
  };
  const through = (entry) => (source, options) => {
    const code = svelteStored({ entry, source, options, store });
    if (code !== null) return { js: { code } };
    if (complete) {
      const file = fileOf(source, options);
      if (file !== null) {
        throw new Error(`no stored ${entry} of ${file} with options ${JSON.stringify(options)}: the store is complete, so the fill makes no such compile (an option or the source differs from its recipe)`);
      }
    }
    if (real === null) throw new Error(`no stored compile for ${options?.filename} and the compiler is not loaded`);
    return real[entry](source, options);
  };
  const compile = through("compile");
  compile.compileModule = through("compileModule");
  return compile;
}
