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
//     scripts/test-backend.sh for chunks holding a `node --test` guard;
//  5. every repository path written as a literal in vitest.config.ts
//     (reporters, setup files, serializers ...), with its import closure, for
//     every chunk. Literals under an `exclude` key are left out: they name
//     files the suite does NOT load;
//  6. declared inputs: a comment line in a code or shell file, `//` or `#` then
//     `chunk-inputs:` then repository patterns (SPEC 4.1), adds every tracked
//     file the patterns match, and the import closure of each matched code
//     file, to every chunk that reaches the declaring file. A pattern that
//     matches nothing is an error.
//
//  7. every word of a string literal (any length, any number of lines) is read
//     as in 2, with the part after `=` of a `--name=path` word; a template
//     with `${...}` takes the root or the file's directory for leading
//     substitutions, and every tracked file matching the text around a later
//     one (only when the text before holds a `/` and names a tracked directory);
//  8. `pnpm run X`, `pnpm X`, `npm run X`, `npm test` (one string, argv, or a
//     shell line): the package.json, the files the script and the scripts it
//     runs name, pre/post scripts, and a non-root package's whole directory.
//     A computed name, or a root script naming no tracked file, in a spawn or
//     exec call or a shell line, stops the run unless the file declares inputs;
//  9. a named test file, code file or shell script (also an extensionless one
//     with a #! line) is followed wherever it lives;
// 10. a chunk lists the scripts its own job in ci/chunks-jobs.yml names,
//     followed. The CI files themselves are not listed: the chunks tool hashes
//     each chunk's expanded job (agent-infra scripts/chunks/SPEC.md 5.1);
// 11. every chunk lists what `pnpm install` reads: each workspace package.json,
//     what its install-time scripts name, .npmrc, the pnpmfiles and patches;
// 12. every chunk with a file of Vitest's default project lists the CLI bundle's
//     sources, which that project's globalSetup builds on every run.
//
// The title of a test block (`it`, `test`, `describe`, `suite`, with or without
// a modifier) names nothing: 2 and 7 skip it.
//
// A path a test builds at run time from variables is not found by 2: declare
// it with a chunk-inputs line (`//` in code, `#` in a shell script) next to the
// code that builds it.
//
// An `import()` or `require()` of anything but a string literal, in a file a
// chunk reaches, stops the run (exit 2) naming the file and line, unless that
// file carries a chunk-inputs line saying what it loads.
//
// An import that resolves to no tracked file, no installed package and no
// framework virtual module stops the run (exit 2) naming the importer and the
// specifier: a dropped import would be a missing input, which is a stale pass.
//
// Runs on the git checkout holding the current directory.
// Exit 0 done or up to date, 1 out of date (--check), 2 error or bad usage.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, posix, resolve } from "node:path";
import ts from "typescript";

const USAGE = `usage: node scripts/ci/chunks-inputs.mjs [--check | --why <path> | --scan <path> | --help]

  (no option)    rewrite every chunk's inputs.paths in ci/chunks-manifest.yml
  --check        change nothing; exit 1 naming each chunk and path that is
                 missing from or extra in the manifest
  --why <path>   print each chunk that lists <path> and the chain of files
                 that led there
  --scan <path>  print what one file imports and names (debugging)

Exit 2 names the file and line of an import() or require() with a computed
argument or a package script that cannot be traced; declare it with a
"chunk-inputs:" comment line.

Runs on the git checkout that holds the current directory.`;

const args = process.argv.slice(2);
const MODES = { "--check": 0, "--why": 1, "--scan": 1, "--help": 0, "-h": 0 };
if (args.length && (!(args[0] in MODES) || args.length !== 1 + MODES[args[0]])) {
  console.error(`chunks-inputs: unknown or incomplete arguments: ${args.join(" ")}\n\n${USAGE}`);
  process.exit(2);
}
if (args[0] === "--help" || args[0] === "-h") {
  console.log(USAGE);
  process.exit(0);
}

let repo;
try {
  repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
} catch {
  console.error("chunks-inputs: the current directory is not in a git checkout");
  process.exit(2);
}
const SCRIPT_DIR = import.meta.dirname;
const MANIFEST = "ci/chunks-manifest.yml";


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
const readIf = (f) => (T.has(f) ? read(f) : "");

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

// --- the manifest: the subset of YAML this script and its generator write ---
function scalar(x) {
  x = x.trim();
  return x.startsWith('"') ? JSON.parse(x) : x.replace(/^'(.*)'$/, "$1");
}
function flowList(x) {
  const m = /^\[(.*)\]\s*(#.*)?$/.exec(x.trim());
  if (!m) return null;
  return m[1].trim() === "" ? [] : (m[1].match(/"(?:[^"\\]|\\.)*"|'[^']*'|[^,\s][^,]*/g) ?? []).map(scalar);
}
function parseManifest(text) {
  const lines = text.split("\n");
  const testFiles = [];
  const chunks = [];
  let section = null;
  let chunk = null;
  let sub = null;
  let inPaths = false;
  const listItem = (line, indent) => {
    const m = new RegExp(`^ {${indent}}- (.*?)\\s*$`).exec(line);
    return m ? scalar(m[1]) : null;
  };
  lines.forEach((line, i) => {
    let m;
    if (/^[A-Za-z_]+:/.test(line)) {
      section = line.split(":")[0];
      const flow = flowList(line.slice(line.indexOf(":") + 1));
      if (section === "test_files" && flow) testFiles.push(...flow);
      return;
    }
    if (/^\s*(#.*)?$/.test(line)) return;
    if (section === "test_files") {
      const v = listItem(line, 2);
      if (v != null) testFiles.push(v);
    } else if (section === "chunks") {
      if ((m = /^ {2}("(?:[^"\\]|\\.)*"|[^\s#"][^:]*):\s*$/.exec(line))) {
        chunk = { name: scalar(m[1]), tests: [], inputs: [], inputsStart: -1, inputsEnd: -1 };
        chunks.push(chunk);
        sub = null;
      } else if ((m = /^ {4}([a-z_]+):(.*)$/.exec(line))) {
        if (sub === "inputs") chunk.inputsEnd = i;
        sub = m[1];
        inPaths = false;
        if (sub === "inputs") chunk.inputsStart = i;
      } else if ((m = /^ {6}([a-z_]+):(.*)$/.exec(line))) {
        inPaths = m[1] === "paths";
        const flow = flowList(m[2]);
        if (inPaths && flow && sub === "tests") chunk.tests.push(...flow);
        if (inPaths && flow && sub === "inputs") chunk.inputs.push(...flow);
      } else if (inPaths) {
        const v = listItem(line, 8);
        if (v != null && sub === "tests") chunk.tests.push(v);
        if (v != null && sub === "inputs") chunk.inputs.push(v);
      }
    }
  });
  for (const c of chunks) {
    if (c.inputsStart < 0) throw new Error(`chunk ${c.name} has no inputs block`);
    if (c.inputsEnd < 0) c.inputsEnd = c.inputsStart + 1 + lines.slice(c.inputsStart + 1).findIndex((l) => !/^ {6}|^\s*$/.test(l));
  }
  return { lines, testFiles, chunks };
}

// --- aliases and setup files, from tsconfig.json and vitest.config.ts --------
// vitest.config.ts is read with the TypeScript parser: every `alias` object
// (and any object spread into one), each value reduced to the string literals
// in it joined as a path (`fileURLToPath(new URL("./src", ...))` -> src,
// `path.resolve(__dirname, "src/x")` -> src/x); and the strings of every
// `setupFiles` and `globalSetup`.
function vitestConfig() {
  const out = { aliases: [], setup: [], named: [] };
  if (!T.has("vitest.config.ts")) return out;
  const sf = ts.createSourceFile("vitest.config.ts", read("vitest.config.ts"), ts.ScriptTarget.Latest, true);
  const vars = new Map();
  const strings = (n) => {
    const acc = [];
    const walk = (x) => {
      if (ts.isStringLiteralLike(x)) acc.push(x.text);
      ts.forEachChild(x, walk);
    };
    walk(n);
    return acc;
  };
  const propName = (p) => (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) ? p.name.text : null);
  const aliasObjects = [];
  // every literal naming a tracked file, outside an `exclude` key
  const named = (n, excluded) => {
    if (ts.isPropertyAssignment(n) && propName(n) === "exclude") excluded = true;
    if (!excluded && ts.isStringLiteralLike(n)) {
      const p = norm(n.text);
      if (p && T.has(p) && !dirFiles.has(p)) out.named.push(p);
    }
    ts.forEachChild(n, (c) => named(c, excluded));
  };
  named(sf, false);
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isObjectLiteralExpression(n.initializer)) {
      vars.set(n.name.text, n.initializer);
    }
    if (ts.isPropertyAssignment(n)) {
      const k = propName(n);
      if (k === "alias" && ts.isObjectLiteralExpression(n.initializer)) aliasObjects.push(n.initializer);
      if (k === "setupFiles" || k === "globalSetup") out.setup.push(...strings(n.initializer).map((x) => posix.normalize(x)));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const seen = new Set();
  const take = (obj) => {
    if (seen.has(obj)) return;
    seen.add(obj);
    for (const p of obj.properties) {
      if (ts.isSpreadAssignment(p) && ts.isIdentifier(p.expression) && vars.has(p.expression.text)) take(vars.get(p.expression.text));
      else if (ts.isPropertyAssignment(p) && propName(p) != null) {
        const parts = strings(p.initializer);
        if (parts.length) out.aliases.push([propName(p), posix.normalize(posix.join(...parts))]);
      }
    }
  };
  aliasObjects.forEach(take);
  return out;
}
function tsconfigAliases() {
  const out = [];
  if (!T.has("tsconfig.json")) return out;
  const opts = ts.parseConfigFileTextToJson("tsconfig.json", read("tsconfig.json")).config?.compilerOptions ?? {};
  const base = opts.baseUrl ?? ".";
  for (const [k, v] of Object.entries(opts.paths ?? {})) {
    const to = v?.[0];
    if (typeof to !== "string") continue;
    if (k.endsWith("/*") && to.endsWith("/*")) out.push([k.slice(0, -1), posix.normalize(posix.join(base, to.slice(0, -1))) + "/"]);
    else if (!k.includes("*")) out.push([k, posix.normalize(posix.join(base, to))]);
  }
  return out;
}
const VITEST = vitestConfig();
// longest key first, so "@alias" is tried before "@"
const ALIASES = [...tsconfigAliases(), ...VITEST.aliases].sort((a, b) => b[0].length - a[0].length);

// --- resolving a name to tracked files ---------------------------------------
const EXTS = ["", ".ts", ".js", ".mjs", ".cjs", ".mts", ".svelte", ".json", ".d.mts", "/index.ts", "/index.js", "/index.mjs"];
const CODE = /\.(ts|mts|cts|js|mjs|cjs|svelte)$/;
const TEST = /\.(test|spec)\.(c|m)?[jt]sx?$/;
const DIR = "\0dir:";
const LIST = "\0list:"; // a file listed but not followed
const COMMON_BASENAMES = new Set(["package.json", "index.ts", "index.js", "README.md", ".gitignore", "tsconfig.json"]);

// What a tracked file is run or loaded as: "sh" (a .sh file, or a file with no
// extension whose first line is a shell #!), "code" (a code file, or one whose
// #! names node), or null. Rule 17.
const kinds = new Map();
function kindOf(f) {
  if (kinds.has(f)) return kinds.get(f);
  let k = null;
  if (T.has(f)) {
    if (f.endsWith(".sh")) k = "sh";
    else if (CODE.test(f)) k = "code";
    else if (!posix.basename(f).includes(".")) {
      const first = (readIf(f).slice(0, 300).split("\n", 1)[0] ?? "").trim();
      if (first.startsWith("#!")) k = /\bnode\b/.test(first) ? "code" : /\b(?:ba|da|z|k)?sh\b/.test(first) ? "sh" : null;
    }
  }
  kinds.set(f, k);
  return k;
}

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
// SvelteKit's generated modules: provided by the framework at build time,
// never files in the repository (an alias above wins over these).
const VIRTUAL = /^(\$app\/|\$env\/|\$service-worker$|virtual:)|(^|\/)\$types(\.js)?$/;
// Imports that name no repository file on purpose, each with its reason. Keep
// this short: every entry is a file the generator cannot see.
const RUNTIME_IMPORTS = {
  // web's svelte, resolved by Vite from the web package; the lockfile pins it
  "tests/unit/support/SuggestionDrawerHost.svelte svelte": "the svelte package of the web workspace",
  // copied next to the adapter's output and loads it from there; the web
  // build's inputs are listed for chunks that start the web server
  "scripts/web-server.mjs ./index.js": "web/build/index.js at run time",
};
const pkgName = (spec) => (spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);
// Dependencies declared in a tracked package.json on the way up from `from`.
function declared(name, from) {
  for (let d = posix.dirname(from); ; d = posix.dirname(d)) {
    const pj = d === "." ? "package.json" : `${d}/package.json`;
    if (T.has(pj)) {
      try {
        const j = JSON.parse(read(pj));
        for (const k of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
          if (j[k] && name in j[k]) return true;
        }
      } catch {
        // an unreadable package.json declares nothing
      }
    }
    if (d === ".") return false;
  }
}
// A package is known when a package.json on the way up declares it, or its
// folder is in a node_modules on the way up from the importing file or from
// this script (the toolchain it runs with).
function installed(spec, from) {
  const name = pkgName(spec);
  if (declared(name, from)) return true;
  for (let d of [resolve(repo, posix.dirname(from)), SCRIPT_DIR]) {
    for (;;) {
      if (existsSync(resolve(d, "node_modules", name))) return true;
      const up = dirname(d);
      if (up === d) break;
      d = up;
    }
  }
  return false;
}
const unresolved = new Map(); // "importer\0specifier" -> true
function resolveImport(spec, from) {
  const bare = spec.split("?")[0];
  const fileOnly = (r) => (r.length === 1 && T.has(r[0]) && !dirFiles.has(r[0]) ? r : []);
  let target;
  if (bare.startsWith(".") || bare.startsWith("/")) target = norm(posix.join(posix.dirname(from), bare));
  else {
    for (const [k, v] of ALIASES) {
      if (k.endsWith("/") ? bare.startsWith(k) : bare === k || bare.startsWith(k + "/")) {
        const rest = bare.slice(k.length);
        target = norm(v.endsWith("/") || rest === "" ? v + rest : posix.join(v, rest));
        break;
      }
    }
  }
  if (RUNTIME_IMPORTS[`${from} ${spec}`]) return [];
  const nm = target?.lastIndexOf("node_modules/") ?? -1;
  if (nm >= 0 && (nm === 0 || target[nm - 1] === "/")) {
    // a relative path into an installed package: the lockfile pins it
    const pkg = pkgName(target.slice(nm + "node_modules/".length));
    if (existsSync(resolve(repo, target)) || declared(pkg, `${target.slice(0, nm)}x`)) return [];
  } else if (target === undefined) {
    // a package: its files are pinned by the lockfile, not listed
    if (isBuiltin(bare) || VIRTUAL.test(bare) || installed(bare, from)) return [];
  } else {
    const r = fileOnly(resolveFile(target));
    if (r.length || VIRTUAL.test(bare)) return r;
  }
  unresolved.set(`${from}\0${spec}`, true);
  return [];
}

// A literal that names a tracked file, or a directory where `dirOk` says the
// text is plainly a path (it has a `/`, or a call builds it from the repo root).
const candCache = new Map();
function candidates(lit, fdir, bareDir = false) {
  const key = `${fdir}\0${bareDir}\0${lit}`;
  if (!candCache.has(key)) candCache.set(key, candidatesOf(lit, fdir, bareDir));
  return candCache.get(key);
}
function candidatesOf(lit, fdir, bareDir) {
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
    out.push(...(dirFiles.get(c) === r ? [DIR + c] : r));
  }
  if (!out.length && !l.includes("/") && l.includes(".") && !COMMON_BASENAMES.has(l)) {
    const m = byBase.get(l) ?? [];
    if (m.length > 0 && m.length <= 2) out.push(...m);
  }
  return out;
}

// --- rules 13 to 15: words of a literal, templates, package scripts ----------
// A literal is read as a list of words; each word is a piece list of strings and
// SUB (a `${...}` substitution). A space inside `${...}` does not split a word.
const SUB = Symbol("substitution");
const mergePieces = (ps) => {
  const out = [];
  for (const p of ps) {
    if (p === "") continue;
    if (typeof p === "string" && typeof out[out.length - 1] === "string") out[out.length - 1] += p;
    else out.push(p);
  }
  return out;
};
function wordsOf(tokens) {
  const words = [];
  let cur = [];
  for (const t of tokens) {
    if (t === SUB) {
      cur.push(SUB);
      continue;
    }
    for (const part of t.split(/(\s+)/)) {
      if (part === "") continue;
      if (/^\s+$/.test(part)) {
        if (cur.length) words.push(mergePieces(cur));
        cur = [];
      } else cur.push(part);
    }
  }
  if (cur.length) words.push(mergePieces(cur));
  return words.map(unquote);
}
// quotes and closing punctuation around a word are not part of it
function unquote(w) {
  const o = [...w];
  if (typeof o[0] === "string") o[0] = o[0].replace(/^["'`(]+/, "");
  const l = o.length - 1;
  if (typeof o[l] === "string") o[l] = o[l].replace(/["'`;,)]+$/, "");
  return mergePieces(o);
}
const textOf = (w) => (w.every((p) => typeof p === "string") ? w.join("") : null);
const tokensOf = (n) => (ts.isTemplateExpression(n) ? [n.head.text, ...n.templateSpans.flatMap((s) => [SUB, s.literal.text])] : [n.text]);

// What one plain word (no substitution) names.
function wordPaths(w, fdir) {
  if (!w || w.length > 500) return [];
  const forms = new Set([w]);
  const eq = w.indexOf("=");
  if (eq >= 0) forms.add(w.slice(eq + 1));
  for (const x of [...forms]) forms.add(x.replace(/^[(\[{]+/, "").replace(/[.,;:)\]}]+$/, ""));
  return [...forms].flatMap((x) => candidates(x, fdir));
}
// Rule 14, a substitution after text: every tracked file whose path starts with
// the text before the first substitution and ends with the text after the last.
function templated(rest, fdir) {
  const first = rest.indexOf(SUB);
  const stripped = rest.slice(0, first).join("").replace(/^(?:\.?\/+)+/, "");
  if (!stripped.includes("/")) return [];
  const suffix = rest.slice(rest.lastIndexOf(SUB) + 1).join("");
  const run = CODE.test(suffix) || suffix.endsWith(".sh"); // matches are followed only then
  const out = [];
  for (const p of new Set([norm(posix.join(fdir, stripped)), norm(stripped)])) {
    if (!p) continue;
    const dir = p.slice(0, p.lastIndexOf("/"));
    if (!dir || !dirFiles.has(dir)) continue;
    for (const f of dirFiles.get(dir)) if (f.startsWith(p) && f.endsWith(suffix) && f.length >= p.length + suffix.length) out.push(run ? f : LIST + f);
  }
  return out;
}
function wordTargets(word, fdir) {
  const variants = [word];
  if (typeof word[0] === "string" && word[0].includes("=")) variants.push(mergePieces([word[0].slice(word[0].indexOf("=") + 1), ...word.slice(1)]));
  const out = [];
  for (const v of variants) {
    let i = 0;
    while (i < v.length && v[i] === SUB) i++; // leading substitutions: the root or the file's directory
    const rest = v.slice(i);
    if (!rest.length) continue;
    out.push(...(rest.includes(SUB) ? templated(rest, fdir) : wordPaths(rest.join(""), fdir)));
  }
  return out;
}

// Rule 15: package scripts. A word list in, the scripts it runs out; `t` is the
// word's text, null when computed.
const OPT_VALUE = new Set(["--dir", "-C", "--filter", "-F", "--filter-prod", "--prefix", "--workspace", "--reporter", "--loglevel", "--registry", "--cwd", "--workspace-concurrency"]);
const DIR_OPT = new Set(["--dir", "-C", "--prefix", "--cwd"]);
const SEP = /^[;|&]+$/;
function findPkgRuns(words) {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const tool = words[i].t;
    if (tool !== "pnpm" && tool !== "npm") continue;
    let j = i + 1;
    let dir = null;
    const skipOptions = () => {
      while (j < words.length && words[j].t?.startsWith("-") && words[j].t !== "--") {
        const o = words[j].t;
        const nx = words[j + 1]?.t ?? "";
        const nn = words[j + 2]?.t ?? "";
        const eq = o.indexOf("=");
        if (eq >= 0) {
          if (DIR_OPT.has(o.slice(0, eq))) dir = o.slice(eq + 1);
          j++;
        } else if (OPT_VALUE.has(o) || (tool === "npm" && o === "-w") || (nx !== "" && !nx.startsWith("-") && /^(run|run-script)$/.test(nn))) {
          if (DIR_OPT.has(o)) dir = words[j + 1]?.t ?? null;
          j += 2;
        } else j++;
      }
    };
    skipOptions();
    if (j >= words.length || (words[j].t !== null && SEP.test(words[j].t))) continue;
    const verb = words[j].t;
    if (verb === null) out.push({ name: null, dir });
    else if (/^(run|run-script|rum|urn)$/.test(verb)) {
      j++;
      skipOptions();
      if (j < words.length && !(words[j].t !== null && SEP.test(words[j].t))) out.push({ name: words[j].t, dir });
    } else if (tool === "npm") {
      if (/^(test|t|tst)$/.test(verb)) out.push({ name: "test", dir });
      else if (/^(start|stop|restart)$/.test(verb)) out.push({ name: verb, dir });
    } else out.push({ name: verb, dir });
  }
  return out;
}
const pkgCache = new Map();
function scriptsOf(pj) {
  if (!pkgCache.has(pj)) {
    let s = {};
    try {
      const j = JSON.parse(read(pj));
      if (j.scripts && typeof j.scripts === "object") s = j.scripts;
    } catch {
      // an unreadable package.json has no scripts
    }
    pkgCache.set(pj, s);
  }
  return pkgCache.get(pj);
}
const packageFiles = tracked.filter((f) => f === "package.json" || f.endsWith("/package.json"));
const defines = (pj, name) => Object.hasOwn(scriptsOf(pj), name) && typeof scriptsOf(pj)[name] === "string";
// Every tracked package.json that defines the script; an explicit directory
// option narrows it to that package when it defines it.
function scriptDefs(name, dir) {
  const all = packageFiles.filter((pj) => defines(pj, name));
  if (dir != null) {
    const pj = norm(posix.join(dir, "package.json"));
    if (all.includes(pj)) return [pj];
  }
  return all;
}
// The files a package script and the scripts it runs name, `names` telling
// whether any of them names a tracked file at all.
function expandScript(pj, name, seen = new Set()) {
  const out = { data: [], names: false };
  const key = `${pj}\0${name}`;
  if (seen.has(key)) return out;
  seen.add(key);
  const dir = posix.dirname(pj);
  out.data.push(LIST + pj);
  if (dir !== ".") out.data.push(...(dirFiles.get(dir) ?? []).map((x) => LIST + x));
  for (const n of [`pre${name}`, name, `post${name}`]) {
    if (!defines(pj, n)) continue;
    const words = wordsOf([scriptsOf(pj)[n]]);
    for (const w of words) {
      const got = wordTargets(w, dir);
      if (got.length) out.names = true;
      out.data.push(...got);
    }
    for (const r of findPkgRuns(words.map((w) => ({ t: textOf(w) })))) {
      if (r.name === null) continue;
      const defs = defines(pj, r.name) ? [pj] : scriptDefs(r.name, r.dir);
      for (const d of defs) {
        const sub = expandScript(d, r.name, seen);
        out.data.push(...sub.data);
        out.names ||= sub.names;
      }
    }
  }
  return out;
}
// `strict`: the text runs a command (a spawn or exec call, a shell script line),
// where a computed name or a root script that names no file is an error.
function handleRuns(runs, c) {
  for (const r of runs) {
    if (r.name === null) {
      if (c.strict) c.problems.push(`${c.file}:${c.line}: the package script run here has a computed name; add a "chunk-inputs:" line naming what it runs`);
      continue;
    }
    for (const pj of scriptDefs(r.name, r.dir)) {
      const ex = expandScript(pj, r.name);
      c.data.push(...ex.data);
      if (c.strict && posix.dirname(pj) === "." && !ex.names) {
        c.problems.push(`${c.file}:${c.line}: package script "${r.name}" names no tracked file, so what it reads cannot be known; add a "chunk-inputs:" line naming it`);
      }
    }
  }
}
// Is this the first argument of a test block: `it("...")`, `it.skip("...")`,
// `describe.each(table)("...")`, `it.runIf(x)("...")`?
const BLOCK_FNS = new Set(["it", "test", "describe", "suite"]);
const BLOCK_MODS = new Set(["skip", "only", "todo", "concurrent", "sequential", "shuffle", "fails", "each", "for", "skipIf", "runIf"]);
function isTitle(n) {
  const call = n.parent;
  if (!call || !ts.isCallExpression(call) || call.arguments[0] !== n) return false;
  let e = call.expression;
  for (;;) {
    if (ts.isIdentifier(e)) return BLOCK_FNS.has(e.text);
    if (ts.isCallExpression(e)) e = e.expression;
    else if (ts.isTaggedTemplateExpression(e)) e = e.tag;
    else if (ts.isPropertyAccessExpression(e) && BLOCK_MODS.has(e.name.text)) e = e.expression;
    else return false;
  }
}
const CMD_FNS = new Set(["exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync", "fork", "execa", "execaSync", "execaCommand"]);
// Rules 13 to 15 over a code file's syntax tree: every string and template
// literal, of any length, over any number of lines.
function astScan(f, body, fdir) {
  const name = f.endsWith(".svelte") ? `${f}.ts` : /\.[a-z]+$/i.test(f) ? f : `${f}.js`;
  const sf = ts.createSourceFile(name, body, ts.ScriptTarget.Latest, true);
  const data = [];
  const problems = [];
  const titles = []; // [start, end) of each test title's text, its `${...}` parts left out
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const isCmd = (call) => {
    const e = call.expression;
    const nm = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : null;
    return nm !== null && CMD_FNS.has(nm);
  };
  const strictFor = (n) => {
    let p = n.parent;
    if (p && ts.isArrayLiteralExpression(p)) p = p.parent;
    return !!p && ts.isCallExpression(p) && isCmd(p);
  };
  const isStr = (n) => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);
  const visit = (n) => {
    if ((isStr(n) || ts.isTemplateExpression(n)) && isTitle(n)) {
      const parts = ts.isTemplateExpression(n) ? [n.head, ...n.templateSpans.map((s) => s.literal)] : [n];
      for (const p of parts) titles.push([p.getStart(sf), p.getEnd()]);
    } else if (isStr(n) || ts.isTemplateExpression(n)) {
      const words = wordsOf(tokensOf(n));
      for (const w of words) data.push(...wordTargets(w, fdir));
      handleRuns(findPkgRuns(words.map((w) => ({ t: textOf(w) }))), { file: f, line: lineOf(n), strict: strictFor(n), data, problems });
    }
    if (ts.isCallExpression(n) && n.arguments.length >= 2 && isStr(n.arguments[0]) && /(^|\/)(pnpm|npm)$/.test(n.arguments[0].text) && ts.isArrayLiteralExpression(n.arguments[1])) {
      const words = [{ t: n.arguments[0].text.split("/").pop() }];
      for (const el of n.arguments[1].elements) words.push({ t: isStr(el) ? el.text : ts.isTemplateExpression(el) ? textOf(mergePieces(tokensOf(el))) : null });
      handleRuns(findPkgRuns(words), { file: f, line: lineOf(n), strict: isCmd(n), data, problems });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { data, problems, titles };
}
// A shell script's lines (comments already blanked, line numbers kept).
function shellScan(f, src) {
  const data = [];
  const problems = [];
  src.split("\n").forEach((l, i) => {
    if (/^\s*#/.test(l) || !/\b(?:pnpm|npm)\b/.test(l)) return;
    const words = l
      .replace(/\s#\s.*$/, "")
      .replace(/[;|&]+/g, " ; ")
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => ({ t: /[$`]/.test(w) ? null : w.replace(/^["'(]+|["'),]+$/g, "") }));
    handleRuns(findPkgRuns(words), { file: f, line: i + 1, strict: true, data, problems });
  });
  return { data, problems };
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

// import() and require() calls whose argument is not a string literal: the
// loaded file cannot be known statically (rule 11).
const untraceable = new Map(); // file -> [{ line, start, end }]
function computedLoads(f, body) {
  if (!/\b(import|require)\s*\(/.test(body)) return [];
  const sf = ts.createSourceFile(f.endsWith(".svelte") ? `${f}.ts` : f, body, ts.ScriptTarget.Latest, true);
  const out = [];
  const visit = (n) => {
    if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require")) &&
      n.arguments.length > 0
    ) {
      const a = n.arguments[0];
      if (!ts.isStringLiteral(a) && !ts.isNoSubstitutionTemplateLiteral(a)) {
        out.push({ line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, start: a.getStart(sf), end: a.end });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

// Declared inputs (rule 10): `chunk-inputs:` comment lines in a code file.
const DECLARATION = /^\s*(?:\/\/|#)\s*chunk-inputs:(.*)$/;
const declaredCache = new Map();
function declarations(f) {
  if (declaredCache.has(f)) return declaredCache.get(f);
  const out = [];
  if (kindOf(f)) {
    read(f)
      .split("\n")
      .forEach((l) => {
        const m = DECLARATION.exec(l);
        if (m) for (const p of m[1].trim().split(/\s+/).filter(Boolean)) out.push(p);
      });
  }
  declaredCache.set(f, out);
  return out;
}
const declaredBy = new Map(); // a declared path -> the file declaring it
function declaredFiles(f) {
  const out = [];
  for (const p of declarations(f)) {
    for (const m of matching(p, tracked)) {
      out.push(m);
      if (!declaredBy.has(m)) declaredBy.set(m, f);
    }
  }
  return [...new Set(out)].sort();
}
const REACHED = new Set(); // every file some closure loaded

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
  const kind = kindOf(f);
  let extra = { data: [], problems: [] };
  if (kind === "sh") {
    src = src.replace(/^\s*#.*$/gm, "");
    extra = shellScan(f, raw);
  } else if (kind === "code") {
    let body = src;
    // a .svelte file's script blocks, everything else blanked so lines keep
    // their numbers
    if (f.endsWith(".svelte"))
      body = src.replace(/(<script[^>]*>)([\s\S]*?)(<\/script>)|[^\n]/g, (m, a, b, c) => (b === undefined ? " " : a.replace(/./g, " ") + b + c.replace(/./g, " ")));
    const computed = computedLoads(f, body);
    untraceable.set(f, computed);
    for (const imp of ts.preProcessFile(body, true, true).importedFiles) {
      // a literal inside a computed argument ("./p" + q) is not the specifier
      if (computed.some((c) => imp.pos >= c.start && imp.pos < c.end)) continue;
      code.push(...resolveImport(imp.fileName, f));
    }
    extra = astScan(f, body, fdir);
    for (const [a, b] of extra.titles) src = src.slice(0, a) + src.slice(a, b).replace(/[^\n]/g, " ") + src.slice(b);
    src = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/\s.*$/gm, "");
  } else {
    const r = { code, data, raw, problems: [] };
    scanned.set(f, r);
    return r;
  }
  data.push(...extra.data);
  for (const l of lits(src)) data.push(...candidates(l, fdir));
  for (const args of callArgs(src)) {
    const segs = lits(args);
    if (!segs.length) continue;
    const head = args.split(/["'`]/, 1)[0];
    const rootish = /root|repo|dirname|import\.meta|cwd|here|base/i.test(head);
    data.push(...candidates(segs.join("/"), fdir, rootish), ...candidates(segs.join("/"), "", rootish));
  }
  if (kind === "sh") {
    for (const m of src.matchAll(/[A-Za-z0-9_./${}-]+\.(?:sh|mjs|js|json|ya?ml|conf|env|sql|txt|cjs|ts)\b/g)) data.push(...candidates(m[0], fdir));
  }
  const r = { code, data, raw, problems: extra.problems };
  scanned.set(f, r);
  return r;
}

// Every file reached from `starts`, plus `.dirs`, the directories read whole.
// With `dataToo` false only imports are followed (what a setup file loads, not
// what it reads). `parent` records the first path to each file, for --why.
function closure(starts, { dataToo = true, parent = null } = {}) {
  const seen = new Set();
  seen.loaded = new Set(); // files imported or run, as against only read
  seen.dirs = new Set();
  const stack = [...starts];
  for (const s of starts) if (parent && !parent.has(s)) parent.set(s, null);
  while (stack.length) {
    const f = stack.pop();
    if (seen.loaded.has(f)) continue;
    seen.add(f);
    seen.loaded.add(f);
    REACHED.add(f);
    const { code, data } = scan(f);
    // declared inputs: listed, and a code file's import closure followed
    for (const d of declaredFiles(f)) {
      if (seen.loaded.has(d)) continue;
      if (parent && !parent.has(d)) parent.set(d, f);
      if (CODE.test(d)) stack.push(d);
      else seen.add(d);
    }
    for (const c of code) {
      if (!seen.loaded.has(c)) {
        if (parent && !parent.has(c)) parent.set(c, f);
        stack.push(c);
      }
    }
    // a directory a test names counts whole but is not followed; a single
    // script or module it names is run or loaded, so it is
    for (const c of dataToo ? data : []) {
      if (c.startsWith(LIST)) {
        const l = c.slice(LIST.length);
        if (parent && !parent.has(l)) parent.set(l, f);
        seen.add(l);
        continue;
      }
      if (c.startsWith(DIR)) {
        const d = c.slice(DIR.length);
        if (parent && !parent.has(d + "/")) parent.set(d + "/", f);
        seen.dirs.add(d);
        continue;
      }
      if (seen.loaded.has(c)) continue;
      if (parent && !parent.has(c)) parent.set(c, f);
      // rules 16 and 17: any named code or shell file, test files and files
      // outside scripts/, tests/, src/ and web/ included
      // vitest.config.ts is a shared input already (rules 3 and 5, without the
      // `exclude` literals, which name files the suite does not load); following
      // it from a script that names it would list them
      if (kindOf(c) && c !== "vitest.config.ts") stack.push(c);
      else seen.add(c);
    }
  }
  return seen;
}

// --- per chunk ----------------------------------------------------------------
const bare = (v) => v.replace(/\s+#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");

// Rule 18: the scripts a chunk's own job names, that is its entry in the jobs
// file with what it takes from the same file (`extends`, anchors, `!reference`,
// `default`, `variables`). A key the job overrides counts too: an extra input
// only costs a rerun.
const JOBS = "ci/chunks-jobs.yml";
const CI_FILES = new Set([".gitlab-ci.yml", JOBS, "scripts/ci/chunks-jobs.template.yml", "scripts/ci/chunks-jobs.mjs"]);
const jobLines = readIf(JOBS)
  .split("\n")
  .map((l) => (/^\s*#/.test(l) ? "" : l.replace(/\s#\s.*$/, "")));
const indentOf = (l) => /^ */.exec(l)[0].length;
const KEY = /^\s*(?:-\s+)?(?:"([^"]+)"|'([^']+)'|([^\s"'-].*?)):(?:\s|$)/;
const keyOf = (l) => {
  const m = KEY.exec(l);
  return m && (m[1] ?? m[2] ?? m[3]);
};
// line `at` and everything nested under it
function yamlNode(at) {
  const depth = indentOf(jobLines[at]);
  const item = /^\s*-/.test(jobLines[at]);
  let end = at + 1;
  while (end < jobLines.length) {
    const l = jobLines[end];
    if (l.trim() && indentOf(l) <= depth && (item || indentOf(l) < depth || !/^\s*-(\s|$)/.test(l))) break;
    end++;
  }
  return [at, end];
}
const topLevel = new Map();
const anchors = new Map();
jobLines.forEach((l, i) => {
  if (/^[^\s-]/.test(l) && keyOf(l)) topLevel.set(keyOf(l), i);
  const a = /(?::|-)\s+&([\w.-]+)(?:\s|$)/.exec(l);
  if (a) anchors.set(a[1], i);
});
const listOf = (v) => v.replace(/^\[|\]$/g, "").split(",").map(bare).filter(Boolean);
function referenced([name, ...path]) {
  let at = topLevel.get(name);
  for (const key of path) {
    if (at === undefined) return undefined;
    const [from, to] = yamlNode(at);
    const depth = Math.min(...jobLines.slice(from + 1, to).filter((l) => l.trim()).map(indentOf));
    const next = jobLines.slice(from + 1, to).findIndex((l) => l.trim() && indentOf(l) === depth && keyOf(l) === key);
    at = next < 0 ? undefined : from + 1 + next;
  }
  return at;
}
function jobScripts(chunk) {
  if (!topLevel.has(chunk)) return [];
  const seen = new Set();
  const names = new Set();
  const stack = [chunk, "default", "variables"].map((k) => topLevel.get(k));
  while (stack.length) {
    const at = stack.pop();
    if (at === undefined || seen.has(at)) continue;
    seen.add(at);
    const [from, to] = yamlNode(at);
    for (let i = from; i < to; i++) {
      const l = jobLines[i];
      for (const m of l.matchAll(/scripts\/[\w@./-]*\w/g)) names.add(m[0]);
      for (const m of l.matchAll(/(?:^|[\s[,])\*([\w.-]+)/g)) stack.push(anchors.get(m[1]));
      for (const m of l.matchAll(/!reference\s*(\[[^\]]*\])/g)) stack.push(referenced(listOf(m[1])));
      const e = /^\s+extends:\s*(.*)$/.exec(l);
      if (!e) continue;
      const [a, b] = yamlNode(i);
      const parents = e[1] ? listOf(e[1]) : jobLines.slice(a + 1, b).map((x) => bare(x.replace(/^\s*-\s*/, "")));
      stack.push(...parents.map((n) => topLevel.get(n)));
    }
  }
  return [...names].filter((f) => T.has(f) && !CI_FILES.has(f)).sort();
}

// Rule 19: what `pnpm install --frozen-lockfile` reads, as [file, the file that
// names it] pairs; the files its scripts name are followed.
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare"];
function yamlBlock(text, key) {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (at < 0) return [];
  const end = lines.findIndex((l, i) => i > at && /^[^\s#-]/.test(l));
  return lines.slice(at + 1, end < 0 ? undefined : end).filter((l) => l.trim() && !/^\s*#/.test(l));
}
function installInputs() {
  const ws = "pnpm-workspace.yaml";
  const wsText = readIf(ws);
  const globs = yamlBlock(wsText, "packages").map((l) => bare(l.replace(/^\s*-\s*/, "")));
  const pkgOf = (g) => posix.normalize(posix.join(g, "package.json"));
  const named = (gs) => new Set(gs.flatMap((g) => matching(pkgOf(g), tracked)));
  const dropped = named(globs.filter((g) => g.startsWith("!")).map((g) => g.slice(1)));
  const packages = [...named([".", ...globs.filter((g) => g && !g.startsWith("!"))])].filter((f) => !dropped.has(f));
  const out = packages.map((f) => [f, null]);
  for (const pj of packages) {
    for (const name of INSTALL_SCRIPTS) if (defines(pj, name)) out.push(...expandScript(pj, name).data.map((d) => [d, pj]));
  }
  for (const f of [".npmrc", ".pnpmfile.cjs", ".pnpmfile.mjs"]) out.push([f, null]);
  for (const l of yamlBlock(wsText, "patchedDependencies")) out.push([bare(l.replace(/^\s*(?:"[^"]*"|'[^']*'|[^:]+):\s*/, "")), ws]);
  let root = {};
  try {
    root = JSON.parse(readIf("package.json") || "{}");
  } catch {
    // an unreadable package.json names no patch
  }
  for (const p of Object.values(root.pnpm?.patchedDependencies ?? {})) if (typeof p === "string") out.push([p, "package.json"]);
  return out.filter(([d]) => d.startsWith(DIR) || T.has(d.startsWith(LIST) ? d.slice(LIST.length) : d));
}
const INSTALL = installInputs();

const CONFIG = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "web/package.json", "vitest.config.ts"].concat(
  tracked.filter((f) => /^tsconfig[^/]*\.json$/.test(f)),
);
const CONFIG_NAMED = [...new Set(VITEST.named)].sort();
const GUARDS = new Set([...readIf("scripts/test-backend.sh").matchAll(/node --test ([^\s;]+\.test\.mjs)/g)].map((m) => m[1]));
const WEB_SRC = (dirFiles.get("web/src") ?? []).filter((f) => !TEST.test(f));
const WEB_BUILD = tracked.filter((f) => f.startsWith("web/") && !TEST.test(f) && !f.startsWith("web/tests/"));

function chunkInputs(chunk, files, parent) {
  const integration = chunk.name.startsWith("test:integration:");
  const own = closure(files, { parent });
  const all = new Set(own);
  const dirs = new Set(own.dirs);
  const add = (c) => {
    c.forEach((x) => all.add(x));
    c.dirs?.forEach((d) => dirs.add(d));
  };
  for (const f of CONFIG) {
    if (!T.has(f)) continue;
    all.add(f);
    if (!parent.has(f)) parent.set(f, null);
  }
  for (const f of jobScripts(chunk.name)) {
    if (!parent.has(f)) parent.set(f, JOBS);
    if (kindOf(f)) add(closure([f], { parent }));
    else all.add(f);
  }
  add(closure(["vitest.config.ts"].filter((f) => T.has(f)), { dataToo: false, parent }));
  add(closure(CONFIG_NAMED, { dataToo: false, parent }));
  for (const f of CONFIG_NAMED) if (!parent.get(f)) parent.set(f, "vitest.config.ts");
  for (const [d, from] of INSTALL) {
    const f = d.startsWith(LIST) ? d.slice(LIST.length) : d.startsWith(DIR) ? `${d.slice(DIR.length)}/` : d;
    if (f !== from && !parent.has(f)) parent.set(f, from);
    if (d.startsWith(DIR)) dirs.add(d.slice(DIR.length));
    else if (!d.startsWith(LIST) && kindOf(d)) add(closure([d], { parent }));
    else all.add(f);
  }
  // the default project's globalSetup builds the bundle whether or not a test uses it
  const inDefault = !integration && files.some((f) => !GUARDS.has(f) && !/^tests\/(integration|benchmarks)\//.test(f) && !/["']node:test["']/.test(read(f)));
  if (inDefault || own.loaded.has("scripts/test-cli-bundle.mjs")) {
    add(closure(["scripts/bundle-orbit-cli.mjs", "src/cli/orbit.ts"].filter((f) => T.has(f)), { parent }));
  }
  if (own.loaded.has("tests/support/svelte-compiled.mjs")) add(closure(WEB_SRC, { parent }));
  if ([...own.loaded].some((f) => /web\/build\b|web-build-stamp/.test(scan(f).raw))) add(closure(WEB_BUILD.concat(["scripts/web-build-stamp.mjs"]), { parent }));
  if (integration && T.has("src/db/migrate.ts")) {
    add(closure(["src/db/migrate.ts"], { parent }));
    if (dirFiles.has("drizzle")) dirs.add("drizzle");
  }
  if (files.some((f) => GUARDS.has(f))) all.add("scripts/test-backend.sh");
  return listing(all, dirs);
}

// Files one by one, and `dir/` only for a directory a test reads whole (an
// inner directory is dropped when an outer one is listed).
function listing(files, dirs) {
  const top = [...dirs].filter((d) => ![...dirs].some((o) => o !== d && d.startsWith(o + "/")));
  const under = (f) => top.some((d) => f.startsWith(d + "/"));
  return [...new Set([...top.map((d) => d + "/"), ...[...files].filter((f) => T.has(f) && !under(f))])].sort();
}

function generate(text) {
  const { lines, testFiles, chunks } = parseManifest(text);
  const testSet = new Set(testFiles.flatMap((p) => matching(p, tracked)));
  const out = [];
  let at = 0;
  const result = [];
  for (const c of chunks) {
    const files = [...new Set(c.tests.flatMap((p) => matching(p, tracked)))].filter((f) => testSet.has(f)).sort();
    const parent = new Map();
    const inputs = chunkInputs(c, files, parent);
    result.push({ name: c.name, inputs, had: c.inputs, parent });
    out.push(...lines.slice(at, c.inputsStart), "    inputs:", "      paths:", ...inputs.map((p) => `        - ${JSON.stringify(p)}`));
    at = c.inputsEnd;
  }
  out.push(...lines.slice(at));
  return { text: out.join("\n"), chunks: result };
}

if (args[0] === "--scan") {
  const { code, data } = scan(args[1]);
  console.log(JSON.stringify({ code: [...new Set(code)], data: [...new Set(data.map((d) => d.replace(DIR, "(dir) ").replace(LIST, "(listed) ")))] }, null, 1));
  process.exit(0);
}

let current;
let result;
try {
  current = read(MANIFEST);
  result = generate(current);
} catch (e) {
  console.error(`chunks-inputs: ${MANIFEST}: ${e.message}`);
  process.exit(2);
}
if (unresolved.size) {
  for (const k of [...unresolved.keys()].sort()) {
    const [from, spec] = k.split("\0");
    console.error(`chunks-inputs: ${from}: cannot resolve import "${spec}" to a tracked file or an installed package`);
  }
  process.exit(2);
}

// rule 10: every declared pattern matches a tracked file
const problems = [];
let declaring = [];
try {
  declaring = execFileSync("git", ["-C", repo, "grep", "-l", "-E", "^[[:space:]]*(//|#)[[:space:]]*chunk-inputs:"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
} catch {
  // git grep exits 1 when nothing matches
}
for (const f of declaring.sort()) {
  for (const p of declarations(f)) if (matching(p, tracked).length === 0) problems.push(`${f}: chunk-inputs pattern ${p} matches no tracked file`);
}
// rule 11: no computed import() or require() in a reached file without a declaration
for (const f of [...REACHED].sort()) {
  if (declarations(f).length) continue;
  for (const c of untraceable.get(f) ?? []) {
    problems.push(`${f}:${c.line}: import() or require() of a computed specifier cannot be traced; add a "chunk-inputs:" comment line naming what it loads`);
  }
}
// rule 15: a package script that cannot be traced, in a file some chunk reaches
for (const f of [...REACHED].sort()) {
  if (declarations(f).length) continue;
  problems.push(...scan(f).problems);
}
if (problems.length) {
  for (const p of problems) console.error(`chunks-inputs: ${p}`);
  process.exit(2);
}

if (args[0] === "--why") {
  const want = args[1];
  let found = false;
  for (const c of result.chunks) {
    const entry = c.inputs.find((p) => p === want || (p.endsWith("/") && want.startsWith(p)));
    if (!entry) continue;
    found = true;
    const chain = [];
    for (let x = c.parent.has(want) ? want : entry; x != null && !chain.includes(x); x = c.parent.get(x)) chain.unshift(x);
    const decl = chain.filter((x, i) => i > 0 && declaredBy.get(x) === chain[i - 1]).map((x) => `${x} declared by ${declaredBy.get(x)}`);
    console.log(
      `${c.name}: ${chain.join(" -> ")}${entry !== want ? ` (listed as ${entry})` : ""}${chain.length === 1 && !c.parent.get(chain[0]) ? " (shared config or test file)" : ""}${decl.length ? ` (chunk-inputs: ${decl.join("; ")})` : ""}`,
    );
  }
  if (!found) {
    console.error(`chunks-inputs: no chunk lists ${want}`);
    process.exit(1);
  }
  process.exit(0);
}

if (args[0] === "--check") {
  let bad = false;
  for (const c of result.chunks) {
    const want = new Set(c.inputs);
    const had = new Set(c.had);
    for (const p of c.inputs) {
      if (had.has(p)) continue;
      bad = true;
      console.error(`${c.name}: missing input ${p}`);
    }
    for (const p of c.had) {
      if (want.has(p)) continue;
      bad = true;
      console.error(`${c.name}: extra input ${p}`);
    }
  }
  if (!bad && result.text !== current) {
    bad = true;
    console.error(`${MANIFEST}: inputs are not written in generated order or form`);
  }
  if (bad) console.error(`${MANIFEST} inputs are out of date: run node scripts/ci/chunks-inputs.mjs`);
  process.exit(bad ? 1 : 0);
}
if (result.text !== current) writeFileSync(resolve(repo, MANIFEST), result.text);
