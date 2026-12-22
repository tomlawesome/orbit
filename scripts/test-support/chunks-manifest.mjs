import { readFileSync } from "node:fs";

// #2128: the chunk manifest (ci/chunks-manifest.yml) read as text, for the tests
// that held a property of `fast`, `fast_docker` or `integration` and now hold it
// of the chunk jobs. Reads only what those tests need: each chunk's kind (from
// its name and jobs file extends), `tests.paths` and `inputs.paths`.
const MANIFEST = new URL("../../ci/chunks-manifest.yml", import.meta.url);

const unquote = (value) => value.trim().replace(/^"(.*)"$/u, "$1");

/** Map of chunk name -> { tests: string[], inputs: string[] }, in file order. */
export function readChunks(text = readFileSync(MANIFEST, "utf8")) {
  const chunks = new Map();
  let inChunks = false;
  let chunk = null;
  let section = null;
  for (const line of text.split("\n")) {
    if (/^chunks:\s*$/u.test(line)) {
      inChunks = true;
      continue;
    }
    if (!inChunks || /^\s*(#.*)?$/u.test(line)) continue;
    if (/^\S/u.test(line)) break;
    const head = /^ {2}("?)([^"\s:][^"]*)\1:\s*$/u.exec(line);
    if (head) {
      chunk = { tests: [], inputs: [] };
      chunks.set(head[2], chunk);
      section = null;
      continue;
    }
    const key = /^ {4}(tests|inputs):\s*$/u.exec(line);
    if (key) {
      section = key[1];
      continue;
    }
    if (/^ {4}\S/u.test(line)) {
      section = null;
      continue;
    }
    const item = /^ {8}- (.+?)\s*(?:#.*)?$/u.exec(line);
    if (item && chunk && section) chunk[section].push(unquote(item[1]));
  }
  return chunks;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");

// The manifest's patterns (SPEC 4.1): a trailing `/` is a directory prefix, `*`
// stays inside a segment, `**` crosses them.
function patternRegExp(pattern) {
  if (pattern.endsWith("/")) return new RegExp(`^${esc(pattern)}.+$`, "u");
  const segments = pattern.split("/");
  let out = "";
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    if (segment === "**") {
      out += last ? ".*" : "(?:[^/]+/)*";
      return;
    }
    out += [...segment].map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : esc(c))).join("");
    if (!last) out += "/";
  });
  return new RegExp(`^${out}$`, "u");
}

/** Does any of the patterns select the path? */
export const patternsSelect = (patterns, path) => patterns.some((pattern) => patternRegExp(pattern).test(path));

/** The chunk names of a kind: "node" (not docker), "docker" or "integration". */
export function chunkNamesOfKind(kind, chunks = readChunks()) {
  return [...chunks.keys()].filter((name) => {
    if (kind === "integration") return name.startsWith("test:integration:");
    if (kind === "docker") return name === "test:node:docker";
    return name.startsWith("test:node:") && name !== "test:node:docker";
  });
}
