import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * #1508, second round (review note 1508-review, item 4): the fidelity rig's
 * stubs of GET /api/admin/recovery-bundle answer the shape the route now has,
 * with `rotationCompletedAt`, and the docs screenshot script looks for the
 * recovery-bundle line, not the card it replaced. Read as text: those two
 * files are Playwright scripts, which this fast suite does not run.
 *
 * `.card.wide.rotation` is still the right selector for the cards that really
 * carry it (an open key rotation, locked details), and the script keeps
 * those. What it must not do is find the recovery-bundle one by that class.
 */
const read = (/** @type {string} */ name) =>
  readFileSync(fileURLToPath(new URL(`../../web/tests/fidelity/${name}`, import.meta.url)), "utf8");
const capture = read("capture-docs-screenshots.mjs");
const states = read("pocket-states.js");

/** Every statement of a script that mentions `needle`, from the previous semicolon to its own. */
const statementsWith = (/** @type {string} */ source, /** @type {RegExp} */ needle) =>
  [...source.matchAll(/[^;]*;/gu)].map((m) => m[0]).filter((one) => needle.test(one));

describe("the docs screenshot script no longer looks for the recovery-bundle card by the old class", () => {
  const bundleStatements = statementsWith(capture, /No recovery bundle exported/u);

  it("still photographs the recovery-bundle line, by its heading", () => {
    expect(bundleStatements.length).toBeGreaterThan(0);
  });

  it("does not find it by .card.wide.rotation", () => {
    for (const statement of bundleStatements) expect(statement).not.toContain(".card.wide.rotation");
  });

  it("finds it by a selector that includes warncard, the class the line carries", () => {
    expect(bundleStatements.length).toBeGreaterThan(0);
    for (const statement of bundleStatements) expect(statement).toMatch(/\.warncard\b/u);
  });
});

describe("the recovery-bundle stubs carry the shape the route answers", () => {
  const stubsIn = (/** @type {string} */ source) => statementsWith(source, /api\/admin\/recovery-bundle/u);

  it.each([
    ["web/tests/fidelity/capture-docs-screenshots.mjs", capture],
    ["web/tests/fidelity/pocket-states.js", states],
  ])("%s answers rotationCompletedAt", (_file, source) => {
    const stubs = stubsIn(source);
    expect(stubs.length, "a stub of /api/admin/recovery-bundle").toBeGreaterThan(0);
    for (const stub of stubs) {
      /* the answer's own key, not a comment that mentions the name */
      const code = stub.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/\/\/[^\n]*/gu, "");
      expect(code, "the stub answers the key, as a property of the recovery-bundle status").toMatch(/\brotationCompletedAt\s*:/u);
    }
  });
});
