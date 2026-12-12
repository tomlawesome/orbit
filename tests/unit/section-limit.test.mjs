import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as domain from "../../src/lib/domain.ts";
import { MAX_SECTIONS } from "../../web/src/lib/data/household.js";

/*
 * #1391 (the per-household section limit stays at 12, held in one shared
 * constant). The ruling: `MAX_SECTIONS_PER_HOUSEHOLD = 12` is exported from
 * src/lib/domain.ts; every engine schema and the portable-archive repository
 * read it; the web (which does not import the engine) keeps its own
 * `MAX_SECTIONS = 12`, and this file pins the two equal. Nothing visible
 * changes. Behaviour at 12 and 13 is pinned beside each schema
 * (src/lib/workspace.test.ts, src/lib/preferences.test.ts,
 * src/server/portable-archive-import.test.ts); whether those schemas read the
 * constant is src/lib/section-limit-constant.test.ts. What only source text can
 * show ("no second literal") is here, kept narrow.
 */

const root = path.resolve(import.meta.dirname, "../..");
const read = (file) => readFileSync(path.join(root, file), "utf8");

/** Every .ts/.js/.svelte file under a directory, as repo-relative paths. */
function filesUnder(dir) {
  const found = [];
  for (const name of readdirSync(path.join(root, dir))) {
    const relative = `${dir}/${name}`;
    if (statSync(path.join(root, relative)).isDirectory()) found.push(...filesUnder(relative));
    else if (/\.(ts|mts|js|mjs|svelte)$/u.test(name)) found.push(relative);
  }
  return found;
}

/** Code lines only: a comment line may still say "12" in words. */
const codeLines = (text) => text.split("\n").map((line, index) => ({ line, number: index + 1 }))
  .filter(({ line }) => !/^\s*(\/\/|\*|\/\*)/u.test(line));

describe("the one constant (#1391)", () => {
  it("is exported from src/lib/domain.ts and is twelve", () => {
    expect(domain.MAX_SECTIONS_PER_HOUSEHOLD).toBe(12);
  });

  it("is declared there as a plain export, with its reason beside it", () => {
    const source = read("src/lib/domain.ts");
    expect(source).toMatch(/^export const MAX_SECTIONS_PER_HOUSEHOLD = 12;$/mu);
    const at = source.indexOf("export const MAX_SECTIONS_PER_HOUSEHOLD");
    // The ruling's two-line comment: four shipped plus eight of the household's own,
    // the marks and the home key sized for it, raising it a sky-design change, #1391.
    const comment = source.slice(Math.max(0, at - 600), at);
    expect(comment).toMatch(/#1391/u);
    expect(comment).toMatch(/sky-design/u);
    expect(comment).toMatch(/home key/u);
  });

  it("sits in domain.ts after the shared section icons, which it is declared beside", () => {
    const source = read("src/lib/domain.ts");
    expect(source.indexOf("export const MAX_SECTIONS_PER_HOUSEHOLD")).toBeGreaterThan(source.indexOf("export const sectionIcons"));
  });

  it("is what the web editor's own copy equals (the web does not import the engine)", () => {
    expect(MAX_SECTIONS).toBe(domain.MAX_SECTIONS_PER_HOUSEHOLD);
    expect(read("web/src/lib/data/household.js")).toMatch(/^export const MAX_SECTIONS = 12;$/mu);
  });

  it("is named, with the issue, in the comment on the web copy", () => {
    const source = read("web/src/lib/data/household.js");
    const at = source.indexOf("export const MAX_SECTIONS = 12;");
    const comment = source.slice(Math.max(0, at - 500), at);
    expect(comment).toMatch(/MAX_SECTIONS_PER_HOUSEHOLD/u);
    expect(comment).toMatch(/#1391/u);
  });
});

describe("no second literal in the engine (#1391)", () => {
  it("no `.max(12)` is left under src/: every schema goes through the constant", () => {
    const hits = [];
    for (const file of filesUnder("src")) {
      for (const { line, number } of codeLines(read(file))) {
        if (/\.max\(\s*12\s*\)/u.test(line)) hits.push(`${file}:${number}: ${line.trim()}`);
      }
    }
    expect(hits, `still a literal 12:\n${hits.join("\n")}`).toEqual([]);
  });

  it.each(["src/lib/workspace.ts", "src/lib/preferences.ts", "src/server/portable-archive-repository.ts"])(
    "%s imports the constant from domain",
    (file) => {
      expect(read(file)).toMatch(/import\s*\{[^}]*\bMAX_SECTIONS_PER_HOUSEHOLD\b[^}]*\}\s*from\s*["'](?:\.\/domain|@\/lib\/domain|(?:\.\.\/)+lib\/domain)(?:\.ts)?["']/u);
    },
  );

  it("workspace.ts reads it in all five places the ruling lists", () => {
    const uses = codeLines(read("src/lib/workspace.ts")).filter(({ line }) => /\.max\(MAX_SECTIONS_PER_HOUSEHOLD\)/u.test(line));
    expect(uses).toHaveLength(5);
  });

  it("preferences.ts reads it in the section preference schema", () => {
    expect(read("src/lib/preferences.ts")).toMatch(/\.max\(MAX_SECTIONS_PER_HOUSEHOLD\)\.superRefine/u);
  });

  it("the portable-archive repository drops its local constant and keeps no 12 in code", () => {
    const source = read("src/server/portable-archive-repository.ts");
    expect(source).not.toMatch(/^(export )?const MAX_SECTIONS_PER_HOUSEHOLD\b/mu);
    const literal = codeLines(source).filter(({ line }) => /\b12\b/u.test(line) && /section/iu.test(line));
    expect(literal, literal.map(({ number, line }) => `${number}: ${line.trim()}`).join("\n")).toEqual([]);
  });

  it("the archive refusal message is built from the constant", () => {
    expect(read("src/server/portable-archive-repository.ts"))
      .toMatch(/more than \$\{MAX_SECTIONS_PER_HOUSEHOLD\} sections; remove or merge some first/u);
  });
});

describe("the web editors read the one web constant (#1391)", () => {
  const desk = () => read("web/src/routes/household/[id]/+page.svelte");
  const phone = () => read("web/src/routes/household/[id]/pocket.svelte");

  it("the desk editor counts \"n of {MAX_SECTIONS}\" and disables the add button at the limit", () => {
    expect(desk()).toMatch(/\{shown\.length\} of \{MAX_SECTIONS\}/u);
    expect(desk()).toMatch(/class="addsec" disabled=\{shown\.length >= MAX_SECTIONS\}/u);
    expect(desk()).toMatch(/if \(shown\.length >= MAX_SECTIONS\) return;/u);
  });

  it("the phone editor counts \"n of {MAX_SECTIONS}\" and disables the add button at the limit", () => {
    expect(phone()).toMatch(/\{shown\.length\} of \{MAX_SECTIONS\}/u);
    expect(phone()).toMatch(/disabled=\{shown\.length >= MAX_SECTIONS\} onclick=\{newSection\}/u);
    expect(phone()).toMatch(/if \(shown\.length >= MAX_SECTIONS\) return;/u);
  });

  it.each(["web/src/routes/household/[id]/+page.svelte", "web/src/routes/household/[id]/pocket.svelte"])(
    "%s keeps no literal 12 beside the section count or the add button",
    (file) => {
      const hits = codeLines(read(file)).filter(({ line }) => /\b12\b/u.test(line) && /(shown\.length|addsec|add a section|sections)/iu.test(line));
      expect(hits, hits.map(({ number, line }) => `${number}: ${line.trim()}`).join("\n")).toEqual([]);
    },
  );
});

describe("the reason is written down (#1391)", () => {
  const note = "docs/adr-notes/1391-twelve-sections.md";

  it("an adr-note records the decision, the reason and the date", () => {
    expect(existsSync(path.join(root, note)), `${note} is missing`).toBe(true);
    const text = read(note);
    expect(text).toMatch(/#1391/u);
    expect(text).toMatch(/\b12\b|twelve/iu);
    // The reason: the marks (eleven distinct) and the home key's one line are sized for it.
    expect(text).toMatch(/marks/iu);
    expect(text).toMatch(/home key/iu);
    // The alternative and what it would take, as the ruling records.
    expect(text).toMatch(/design round|sky-design/iu);
    // "with the date": an ISO date.
    expect(text).toMatch(/\b20\d{2}-\d{2}-\d{2}\b/u);
  });

  it("is a note, not a new ADR: no adr file is numbered for it", () => {
    const adrs = readdirSync(path.join(root, "docs/adr")).filter((name) => /1391|twelve-sections/iu.test(name));
    expect(adrs).toEqual([]);
  });
});
