#!/usr/bin/env node
// The `inputs.paths` of every chunk in ci/chunks-manifest.yml (#2128, CI chunks
// pilot). A chunk that passed on dev is skipped on preview and main when none
// of its inputs changed, so each list holds what that chunk's tests read, and
// nothing more:
//
//  1. the import closure of the chunk's test files: static and type-only
//     imports, `require`, and `import()` of a literal string, read with the
//     TypeScript compiler's own pre-processor; relative specifiers, the
//     tsconfig `paths` and the vitest.config.ts aliases resolve to tracked
//     files; packages are covered by the lockfile;
//  2. files a test reads or runs without importing them: a string literal or
//     the literal arguments of a path-building call (join, resolve, URL,
//     readFileSync, spawn ...) that names a tracked file or directory, and
//     the script names in a shell script. A named script or module is
//     followed in turn; a named directory counts whole but is not followed;
//  3. what the suite reads before any test: package.json, the lockfile, the
//     workspace file, tsconfig, vitest.config.ts and the import closure of
//     the default project's globalSetup and setupFiles;
//  4. what those setups build, only for chunks that use it: the CLI bundle
//     (scripts/test-cli-bundle.mjs) and the compiled web/src screens
//     (tests/support/svelte-compiled.mjs); the web build for chunks whose
//     tests name web/build; the migrations for integration chunks; and
//     scripts/test-backend.sh for chunks holding a `node --test` guard.
//
// A path a test builds at run time from variables is not found by 2: add it
// to the chunk by hand in KNOWN_RUNTIME_READS below, never to no_tests.
//
//   node scripts/ci/chunks-inputs.mjs           rewrite the inputs blocks
//   node scripts/ci/chunks-inputs.mjs --check   exit 1 if the file differs
//   node scripts/ci/chunks-inputs.mjs --why <chunk> <file>   how a file got in
//   node scripts/ci/chunks-inputs.mjs --scan <file>           what one file names
//
// Exit 0 done or unchanged, 1 out of date, 2 the manifest could not be read.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import ts from "typescript";

const repo = resolve(import.meta.dirname, "../..");
const MANIFEST = "ci/chunks-manifest.yml";

// Run-time-built paths the static scan cannot see, by chunk. Empty today:
// every one found so far is also named literally somewhere the scan reads.
const KNOWN_RUNTIME_READS = {};

const tracked = execFileSync("git", ["-C", repo, "ls-files", "-z"], { encoding: "utf8" })
  .split("\0")
  .filter(Boolean);
const T = new Set(tracked);
const dirFiles = new Map(); // every tracked directory -> the tracked files below it
const byBase = new Map();
for (const f of tracked) {
  const parts = f.split("/");
  for (let i = 1; i < parts.length; i++) {
    const d = parts.slice(0, i).join("/");
    if (!dirFiles.has(d)) dirFiles.set(d, []);
    dirFiles.get(d).push(f);
  }
  const b = parts[parts.length - 1];
  if (!byBase.has(b)) byBase.set(b, []);
  byBase.get(b).push(f);
}
const read = (f) => readFileSync(resolve(repo, f), "utf8");

// --- SPEC 4.1 patterns -------------------------------------------------------
function patternRegExp(p) {
  if (p.endsWith("/")) return new RegExp(`^${escape(p)}.+$`);
  const segs = p.split("/");
  let out = "";
  segs.forEach((s, i) => {
    const last = i === segs.length - 1;
    if (s === "**") {
      out += last ? ".*" : "(?:[^/]+/)*";
      return;
    }
    out += [...s].map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : escape(c))).join("");
    if (!last) out += "/";
  });
  return new RegExp(`^${out}$`);
}
function escape(s) {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}
const matching = (p, files) => {
  const r = patternRegExp(p);
  return files.filter((f) => r.test(f));
};

// --- the manifest, in the shape this script and its generator write ----------
function parseManifest(text) {
  const lines = text.split("\n");
  const testFiles = [];
  const chunks = [];
  let section = null;
  let chunk = null;
  let sub = null;
  lines.forEach((line, i) => {
    let m;
    if (/^[a-z_]+:/.test(line)) {
      section = line.split(":")[0];
      return;
    }
    if (section === "test_files" && (m = /^ {2}- (".*")$/.exec(line))) {
      testFiles.push(JSON.parse(m[1]));
    } else if (section === "chunks") {
      if ((m = /^ {2}(".*"):$/.exec(line))) {
        chunk = { name: JSON.parse(m[1]), tests: [], inputsStart: -1, inputsEnd: -1 };
        chunks.push(chunk);
        sub = null;
      } else if ((m = /^ {4}([a-z_]+):/.exec(line))) {
        if (sub === "inputs") chunk.inputsEnd = i;
        sub = m[1];
        if (sub === "inputs") chunk.inputsStart = i;
      } else if (sub === "tests" && (m = /^ {8}- (".*")$/.exec(line))) {
        chunk.tests.push(JSON.parse(m[1]));
      }
    }
  });
  for (const c of chunks) {
    if (c.inputsStart < 0 || c.inputsEnd < 0) throw new Error(`${c.name}: no inputs block followed by another key`);
  }
  return { lines, testFiles, chunks };
}

// --- aliases, from tsconfig.json and vitest.config.ts -------------------------
function aliases() {
  const out = [];
  const tsconfig = ts.parseConfigFileTextToJson("tsconfig.json", read("tsconfig.json")).config;
  for (const [k, v] of Object.entries(tsconfig?.compilerOptions?.paths ?? {})) {
    if (k.endsWith("/*") && v[0]?.endsWith("/*")) out.push([k.slice(0, -1), posix.normalize(v[0].slice(0, -1)) + "/"]);
  }
  const cfg = read("vitest.config.ts");
  const re = /(?:"([^"]+)"|([A-Za-z_$][\w$]*))\s*:\s*fileURLToPath\(\s*new URL\(\s*"\.\/([^"]*)"/g;
  for (const m of cfg.matchAll(re)) out.push([m[1] ?? m[2], posix.normalize(m[3])]);
  return out;
}
const ALIASES = aliases();
function vitestList(key) {
  const m = new RegExp(`${key}:\\s*\\[([^\\]]*)\\]`).exec(read("vitest.config.ts"));
  return m ? [...m[1].matchAll(/"\.\/([^"]+)"/g)].map((x) => posix.normalize(x[1])) : [];
}

// --- resolving a name to tracked files ---------------------------------------
const EXTS = ["", ".ts", ".js", ".mjs", ".cjs", ".mts", ".svelte", ".json", ".d.mts", "/index.ts", "/index.js", "/index.mjs"];
const CODE = /\.(ts|mts|cts|js|mjs|cjs|svelte)$/;
const TEST = /\.(test|spec)\.(c|m)?[jt]sx?$/;
const DIR = "\0dir:";
const COMMON_BASENAMES = new Set(["package.json", "index.ts", "index.js", "README.md", ".gitignore", "tsconfig.json"]);

function norm(p) {
  if (p == null) return null;
  const n = posix.normalize(p);
  return n.startsWith("..") || n.startsWith("/") ? null : n;
}
function resolveFile(cand) {
  if (cand == null) return [];
  for (const e of EXTS) if (T.has(cand + e)) return [cand + e];
  if (cand.endsWith(".js")) {
    for (const e of [".ts", ".mts"]) if (T.has(cand.slice(0, -3) + e)) return [cand.slice(0, -3) + e];
  }
  if (dirFiles.has(cand)) return dirFiles.get(cand);
  return [];
}
function resolveImport(spec, from) {
  spec = spec.split("?")[0];
  if (spec.startsWith(".")) return resolveFile(norm(posix.join(posix.dirname(from), spec)));
  for (const [k, v] of ALIASES) {
    if (k.endsWith("/") ? spec.startsWith(k) : spec === k || spec.startsWith(k + "/")) {
      const rest = spec.slice(k.length);
      return resolveFile(norm(v.endsWith("/") || rest === "" ? v + rest : posix.join(v, rest)));
    }
  }
  return []; // a package: pinned by the lockfile
}

// A literal that names a tracked file, or a directory where `dirOk` says the
// text is plainly a path (it has a `/`, or a call builds it from the repo root).
function candidates(lit, fdir, bareDir = false) {
  let l = lit.trim();
  if (!l || l.includes(" ") || l.length < 3) return [];
  l = l.replace(/^\$\{?[A-Za-z_]+\}?\//, "");
  if (l.startsWith("/") && !l.startsWith("//")) l = l.replace(/^\/+/, "");
  const trimmed = l.replace(/\/+$/, "");
  const last = trimmed.split("/").pop();
  const dirOk = (trimmed.includes("/") || bareDir) && ![".", "..", ""].includes(last);
  const out = [];
  for (const c of [norm(posix.join(fdir, l)), norm(l)]) {
    let r = resolveFile(c);
    if (r.length === 1 && r[0] !== c && dirFiles.has(c) && !dirOk) r = [];
    if (r.length > 1 && !dirOk) r = [];
    // a directory is read, not run: its files are marked so closure() keeps
    // them without following them
    out.push(...(dirFiles.get(c) === r ? r.map((f) => DIR + f) : r));
  }
  if (!out.length && !l.includes("/") && l.includes(".") && !COMMON_BASENAMES.has(l)) {
    const m = byBase.get(l) ?? [];
    if (m.length > 0 && m.length <= 2) out.push(...m);
  }
  return out;
}

const STR = /"((?:[^"\\\n]|\\.){1,200})"|'((?:[^'\\\n]|\\.){1,200})'|`([^`$\n]{1,200})`/g;
const lits = (s) => [...s.matchAll(STR)].map((m) => m[1] ?? m[2] ?? m[3]);
const CALL = /(?:\bjoin|\bresolve|\bURL|\bspawnSync|\bspawn|\bexecFileSync|\bexecFile|\breadFileSync|\breaddirSync|\bcpSync|\bexistsSync)\s*\(/g;

// The top-level text of each path-building call's arguments, nested calls'
// own text dropped, so `join(root, "a", "b")` reads as "a" "b".
function callArgs(src) {
  const out = [];
  for (const m of src.matchAll(CALL)) {
    const start = m.index + m[0].length;
    let depth = 1;
    let j = start;
    let quote = null;
    while (j < src.length && depth && j - start < 2000) {
      const ch = src[j];
      if (quote) {
        if (ch === "\\") j++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else if (ch === "(") depth++;
      else if (ch === ")") depth--;
      j++;
    }
    const body = src.slice(start, j - 1);
    let flat = "";
    let d = 0;
    let q = null;
    for (const ch of body) {
      if (q) {
        if (d === 0) flat += ch;
        if (ch === q) q = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        q = ch;
        if (d === 0) flat += ch;
      } else if (ch === "(") d++;
      else if (ch === ")") d--;
      else if (d === 0) flat += ch;
    }
    out.push(flat);
  }
  return out;
}

const scanned = new Map();
function scan(f) {
  if (scanned.has(f)) return scanned.get(f);
  let src;
  try {
    src = read(f);
  } catch {
    src = "";
  }
  const fdir = posix.dirname(f);
  const code = [];
  const data = [];
  const raw = src;
  if (f.endsWith(".sh")) {
    src = src.replace(/^\s*#.*$/gm, "");
  } else if (CODE.test(f)) {
    let body = src;
    if (f.endsWith(".svelte")) body = [...src.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");
    for (const imp of ts.preProcessFile(body, true, true).importedFiles) code.push(...resolveImport(imp.fileName, f));
    src = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/\s.*$/gm, "");
  } else {
    const r = { code, data, raw };
    scanned.set(f, r);
    return r;
  }
  for (const l of lits(src)) data.push(...candidates(l, fdir));
  for (const args of callArgs(src)) {
    const segs = lits(args);
    if (!segs.length) continue;
    const head = args.split(/["'`]/, 1)[0];
    const rootish = /root|repo|dirname|import\.meta|cwd|here|base/i.test(head);
    data.push(...candidates(segs.join("/"), fdir, rootish), ...candidates(segs.join("/"), "", rootish));
  }
  if (f.endsWith(".sh")) {
    for (const m of src.matchAll(/[A-Za-z0-9_./${}-]+\.(?:sh|mjs|js|json|ya?ml|conf|env|sql|txt|cjs|ts)\b/g)) data.push(...candidates(m[0], fdir));
  }
  const r = { code, data, raw };
  scanned.set(f, r);
  return r;
}

// Every file reached from `starts`. With `dataToo` false only imports are
// followed (what a setup file loads, not what it reads). `parent` records the
// first path to each file, for --why.
function closure(starts, { dataToo = true, parent = null } = {}) {
  const seen = new Set();
  seen.loaded = new Set(); // files imported or run, as against only read
  const stack = [...starts];
  for (const s of starts) parent?.set(s, parent.get(s) ?? null);
  while (stack.length) {
    const f = stack.pop();
    // skip only what was already loaded: a file first met as part of a
    // directory that was read is still followed once something runs it
    if (seen.loaded.has(f)) continue;
    seen.add(f);
    seen.loaded.add(f);
    const { code, data } = scan(f);
    const singles = dataToo ? data : [];
    for (const c of code) {
      if (!seen.loaded.has(c)) {
        if (parent && !parent.has(c)) parent.set(c, f);
        stack.push(c);
      }
    }
    // a directory a test names counts whole but is not followed; a single
    // script or module it names is run or loaded, so it is
    for (let c of singles) {
      const inDir = c.startsWith(DIR);
      if (inDir) c = c.slice(DIR.length);
      if (seen.loaded.has(c)) continue;
      if (parent && !parent.has(c)) parent.set(c, f);
      const follow = !inDir && (c.endsWith(".sh") || CODE.test(c)) && !TEST.test(c) && /^(scripts|tests|src|web)\//.test(c);
      if (follow) stack.push(c);
      else seen.add(c);
    }
  }
  return seen;
}

// --- per chunk ----------------------------------------------------------------
const CONFIG = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "web/package.json", "vitest.config.ts"].concat(
  tracked.filter((f) => /^tsconfig[^/]*\.json$/.test(f)),
);
const DEFAULT_SETUP = [...vitestList("globalSetup"), ...vitestList("setupFiles")];
const GUARDS = new Set([...read("scripts/test-backend.sh").matchAll(/node --test ([^\s;]+\.test\.mjs)/g)].map((m) => m[1]));
const WEB_SRC = (dirFiles.get("web/src") ?? []).filter((f) => !TEST.test(f));
const WEB_BUILD = tracked.filter((f) => f.startsWith("web/") && !TEST.test(f) && !f.startsWith("web/tests/"));

function chunkInputs(chunk, files, parent) {
  const integration = chunk.name.startsWith("test:integration:");
  const own = closure(files, { parent });
  const all = new Set([...CONFIG, ...own, ...closure(["vitest.config.ts"], { dataToo: false })]);
  const add = (xs) => xs.forEach((x) => all.add(x));
  if (!integration) add(closure(DEFAULT_SETUP, { dataToo: false }));
  if (own.loaded.has("scripts/test-cli-bundle.mjs")) add(closure(["scripts/bundle-orbit-cli.mjs", "src/cli/orbit.ts"]));
  if (own.loaded.has("tests/support/svelte-compiled.mjs")) add(closure(WEB_SRC));
  if ([...own.loaded].some((f) => /web\/build\b|web-build-stamp/.test(scan(f).raw))) add(closure(WEB_BUILD.concat(["scripts/web-build-stamp.mjs"])));
  if (integration) add(closure(["src/db/migrate.ts"]).union(new Set(dirFiles.get("drizzle"))));
  if (files.some((f) => GUARDS.has(f))) all.add("scripts/test-backend.sh");
  add(KNOWN_RUNTIME_READS[chunk.name] ?? []);
  return compress(all, new Set(files));
}

// dir/ wherever every tracked file below dir is in the set; the chunk's own
// test files count towards that but are not listed alone (tests.paths has them)
function compress(set, own) {
  const out = [];
  const done = new Set();
  const dirs = [...dirFiles.keys()].sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
  for (const d of dirs) {
    if ([...done].some((x) => d.startsWith(x + "/"))) continue;
    if (dirFiles.get(d).every((f) => set.has(f) || own.has(f)) && dirFiles.get(d).some((f) => set.has(f) && !own.has(f))) {
      out.push(d + "/");
      done.add(d);
    }
  }
  for (const f of set) {
    if (!T.has(f) || own.has(f) || [...done].some((x) => f.startsWith(x + "/"))) continue;
    out.push(f);
  }
  return out.sort();
}

function generate(text) {
  const { lines, testFiles, chunks } = parseManifest(text);
  const testSet = new Set(testFiles.flatMap((p) => matching(p, tracked)));
  const out = [];
  let at = 0;
  const parents = new Map();
  for (const c of chunks) {
    const files = [...new Set(c.tests.flatMap((p) => matching(p, tracked)))].filter((f) => testSet.has(f)).sort();
    const parent = new Map();
    parents.set(c.name, parent);
    const inputs = chunkInputs(c, files, parent);
    out.push(...lines.slice(at, c.inputsStart), "    inputs:", "      paths:", ...inputs.map((p) => `        - ${JSON.stringify(p)}`));
    at = c.inputsEnd;
  }
  out.push(...lines.slice(at));
  return { text: out.join("\n"), parents };
}

const args = process.argv.slice(2);
let current;
let result;
try {
  current = read(MANIFEST);
  result = generate(current);
} catch (e) {
  console.error(`chunks-inputs: ${e.message}`);
  process.exit(2);
}
if (args[0] === "--scan") {
  const { code, data } = scan(args[1]);
  console.log(JSON.stringify({ code: [...new Set(code)], data: [...new Set(data.map((d) => d.replace(DIR, "(dir) ")))] }, null, 1));
  process.exit(0);
}
if (args[0] === "--why") {
  const parent = result.parents.get(args[1]);
  if (!parent) {
    console.error(`no chunk ${args[1]}`);
    process.exit(2);
  }
  for (let x = args[2]; x != null; x = parent.get(x)) console.log(x);
  process.exit(0);
}
if (args[0] === "--check") {
  if (result.text === current) process.exit(0);
  console.error(`${MANIFEST} inputs are out of date: run node scripts/ci/chunks-inputs.mjs`);
  process.exit(1);
}
if (result.text !== current) writeFileSync(resolve(repo, MANIFEST), result.text);
