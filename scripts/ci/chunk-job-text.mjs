// What one chunk job in ci/chunks-jobs.yml says (ai/orbit#2128): its own entry
// with everything it takes from the same file (`extends`, YAML anchors,
// `!reference`, the file's `default` and `variables`). Read line by line, with
// no YAML library: the file is generated, and only its text is needed. `rules`
// and comments are left out: nothing in them runs. A key the job overrides is
// still read, which can only add to the answer.
//
// Used by chunks-inputs.mjs (the scripts a job runs) and chunks-jobs.mjs (the
// variables a job uses). Node built-ins only.

/** A YAML scalar without its quotes and trailing comment. */
export const bare = (v) => v.replace(/\s+#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");

const indentOf = (l) => /^ */.exec(l)[0].length;
const KEY = /^\s*(?:-\s+)?(?:"([^"]+)"|'([^']+)'|([^\s"'-].*?)):(?:\s|$)/;
const keyOf = (l) => {
  const m = KEY.exec(l);
  return m && (m[1] ?? m[2] ?? m[3]);
};
const listOf = (v) => v.replace(/^\[|\]$/g, "").split(",").map(bare).filter(Boolean);
const QUOTED = /"(?:\\.|[^"\\])*"|'[^']*'/g;
// a `#` inside quotes starts no comment
const uncomment = (l) => {
  if (/^\s*#/.test(l)) return "";
  const at = l.replace(QUOTED, (m) => "_".repeat(m.length)).search(/\s#(?:\s|$)/);
  return at < 0 ? l : l.slice(0, at);
};

/**
 * `job(name)` gives `{ lines, sets }` (its text, the variables it sets), or null
 * when the file has no such entry; `topVariables` are the file's own.
 */
export function readJobs(text) {
  const all = text.split("\n").map(uncomment);
  // line `at` and everything nested under it, as [first, past the last]
  function node(at) {
    const depth = indentOf(all[at]);
    const item = /^\s*-/.test(all[at]);
    let end = at + 1;
    while (end < all.length) {
      const l = all[end];
      if (l.trim() && indentOf(l) <= depth && (item || indentOf(l) < depth || !/^\s*-(\s|$)/.test(l))) break;
      end++;
    }
    return [at, end];
  }
  // the lines directly under line `at`, as indexes
  function children(at) {
    const [from, to] = node(at);
    const inside = [];
    for (let i = from + 1; i < to; i++) if (all[i].trim()) inside.push(i);
    const depth = Math.min(...inside.map((i) => indentOf(all[i])));
    return inside.filter((i) => indentOf(all[i]) === depth);
  }
  const topLevel = new Map();
  const anchors = new Map();
  all.forEach((l, i) => {
    if (/^[^\s-]/.test(l) && keyOf(l)) topLevel.set(keyOf(l), i);
    const a = /(?::|-)\s+&([\w.-]+)(?:\s|$)/.exec(l);
    if (a) anchors.set(a[1], i);
  });
  function referenced([name, ...path]) {
    let at = topLevel.get(name);
    for (const key of path) {
      if (at === undefined) return undefined;
      at = children(at).find((i) => keyOf(all[i]) === key);
    }
    return at;
  }
  const keysUnder = (at) => children(at).map((i) => keyOf(all[i]));

  function job(name) {
    if (!topLevel.has(name)) return null;
    const seen = new Set();
    const lines = [];
    const sets = new Set();
    const stack = [name, "default", "variables"].map((k) => topLevel.get(k));
    while (stack.length) {
      const at = stack.pop();
      if (at === undefined || seen.has(at)) continue;
      seen.add(at);
      // the variables of the file and of a job, not those of one of its services
      if (at === topLevel.get("variables")) keysUnder(at).forEach((k) => sets.add(k));
      else if (indentOf(all[at]) === 0) {
        for (const i of children(at)) if (keyOf(all[i]) === "variables") keysUnder(i).forEach((k) => sets.add(k));
      }
      const [from, to] = node(at);
      for (let i = from; i < to; i++) {
        const l = all[i];
        if (/^ {2}rules:/.test(l)) {
          i = node(i)[1] - 1;
          continue;
        }
        lines.push(l);
        for (const m of l.matchAll(/(?:^|[\s[,])\*([\w.-]+)/g)) stack.push(anchors.get(m[1]));
        for (const m of l.matchAll(/!reference\s*(\[[^\]]*\])/g)) stack.push(referenced(listOf(m[1])));
        const e = /^\s+extends:\s*(.*)$/.exec(l);
        if (!e) continue;
        const [a, b] = node(i);
        const parents = e[1] ? listOf(e[1]) : all.slice(a + 1, b).map((x) => bare(x.replace(/^\s*-\s*/, "")));
        stack.push(...parents.map((n) => topLevel.get(n)));
      }
    }
    return { lines, sets };
  }
  const top = topLevel.get("variables");
  return { job, topVariables: new Set(top === undefined ? [] : keysUnder(top)) };
}

/** Every `scripts/...` path the lines name, tracked or not. */
export const scriptsNamed = (lines) => [...new Set(lines.flatMap((l) => [...l.matchAll(/scripts\/[\w@./-]*\w/g)].map((m) => m[0])))].sort();

// GitLab and the shell give these to every job.
const GIVEN = /^(CI|CI_\w+|GITLAB_\w+|HOME|PATH|PWD|USER|TMPDIR|BASH_\w+|EUID|UID)$/;
// Set by something the lines cannot show, each with its reason.
const SET_ELSEWHERE = {
  VERSION_CODENAME: "sourced from /etc/os-release",
};

/**
 * The upper-case shell variables `lines` use that nothing sets. `sets` are the
 * ones the job sets. `parent` are the ones the parent pipeline sets for all its
 * jobs: when the job does not set one itself, it is reported even with a default
 * or an assignment (`X="${X:-y}"`), which would hide that it stopped arriving.
 * What looks like an assignment inside a quoted message sets nothing.
 */
export function unsetVariables(lines, sets, parent) {
  const text = lines.map(uncomment).join("\n");
  const code = text.split("\n").map((l) => l.replace(QUOTED, '""')).join("\n");
  const assigned = new Set([
    ...[...code.matchAll(/(?<![\w$-])([A-Z][A-Z0-9_]*)\+?=(?!=)/g)].map((m) => m[1]),
    ...[...code.matchAll(/\bfor\s+([A-Z][A-Z0-9_]*)\s+in\b/g)].map((m) => m[1]),
    ...[...code.matchAll(/\bread\s+((?:-\w+\s+)*[\w \t]+)/g)].flatMap((m) => m[1].split(/\s+/)),
  ]);
  const out = new Set();
  for (const m of text.matchAll(/(?<![\\$])\$(?:\{[#!]?(\w+)(:?-)?|(\w+))/g)) {
    const name = m[1] ?? m[3];
    if (!/^[A-Z][A-Z0-9_]*$/.test(name) || sets.has(name)) continue;
    const fine = m[2] || assigned.has(name) || GIVEN.test(name) || Object.hasOwn(SET_ELSEWHERE, name);
    if (parent.has(name) || !fine) out.add(name);
  }
  return [...out].sort();
}
