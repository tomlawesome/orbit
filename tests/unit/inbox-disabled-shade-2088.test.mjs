// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

/*
 * #2088: on the desktop Inbox a receipt held for a sender check draws
 * `<button class="yes" disabled>Add to orbit</button>`. It must look disabled,
 * as the phone's pill does (ReviewCard.svelte: opacity .55, cursor default).
 * inbox.css only shaded `[aria-disabled="true"]`, so a `disabled` button looked live.
 *
 * happy-dom does not apply external stylesheets, so the route CSS is parsed
 * here and each rule's selector is tried against real elements with
 * element.matches(): the test does not dictate the selector's text.
 */
const ROUTE = resolve(import.meta.dirname, "../../web/src/routes/inbox");
const css = readFileSync(resolve(ROUTE, "inbox.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const page = readFileSync(resolve(ROUTE, "+page.svelte"), "utf8");

/** Top-level `selector{declarations}` rules (the file has no at-rule blocks that matter here). */
function rules(source) {
  const out = [];
  let depth = 0;
  let start = 0;
  let head = "";
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") {
      if (depth === 0) { head = source.slice(start, i).trim(); start = i + 1; }
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        if (!head.startsWith("@")) out.push({ head, body: source.slice(start, i) });
        start = i + 1;
      }
    }
  }
  return out;
}

/** Split a selector list on top-level commas (not those inside :is(...)). */
function selectors(head) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < head.length; i++) {
    if (head[i] === "(" || head[i] === "[") depth++;
    else if (head[i] === ")" || head[i] === "]") depth--;
    else if (head[i] === "," && depth === 0) { parts.push(head.slice(from, i)); from = i + 1; }
  }
  parts.push(head.slice(from));
  return parts.map((s) => s.trim()).filter(Boolean);
}

const declared = (body, prop) => {
  const found = [...body.matchAll(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, "g"))];
  return found.length ? found[found.length - 1][1].trim() : undefined;
};

/** Declarations of `prop` from every rule whose selector matches `el`. */
function valuesFor(el, prop) {
  const values = [];
  for (const { head, body } of rules(css)) {
    const value = declared(body, prop);
    if (value === undefined) continue;
    const hit = selectors(head).some((sel) => {
      try { return el.matches(sel); } catch { return false; }
    });
    if (hit) values.push(value);
  }
  return values;
}

function draw(buttonAttrs) {
  document.body.innerHTML = `<div class="inbox-page"><div class="receipt"><div class="actions">
    <button class="yes" ${buttonAttrs}>Add to orbit</button>
    <button>Dismiss</button></div></div></div>`;
  return /** @type {HTMLButtonElement} */ (document.querySelector(".receipt .actions button.yes"));
}

describe("#2088: a disabled desktop Inbox button is shaded", () => {
  beforeEach(() => { document.body.innerHTML = ""; });

  it("the page draws the held receipt's add control as a disabled `yes` button", () => {
    expect(page).toMatch(/<button class="yes" disabled>\s*Add to orbit/u);
    expect(page).toMatch(/<button class="yes" disabled=\{locked\(receipt\)\}/u);
  });

  it("a disabled .yes button is shaded below full opacity", () => {
    const opacities = valuesFor(draw("disabled"), "opacity").map(Number);
    expect(opacities.length, "no rule shades a disabled action button").toBeGreaterThan(0);
    expect(Math.min(...opacities)).toBeLessThan(1);
  });

  it("a disabled .yes button has a default (not pointer) cursor, ending on default", () => {
    const cursors = valuesFor(draw("disabled"), "cursor");
    expect(cursors).toContain("default");
    expect(cursors[cursors.length - 1], "a later rule puts the pointer back").toBe("default");
  });

  it("any disabled action button is shaded, not only the primary one", () => {
    draw("disabled");
    const dismiss = /** @type {HTMLButtonElement} */ (document.querySelector(".receipt .actions button:not(.yes)"));
    dismiss.disabled = true;
    expect(valuesFor(dismiss, "opacity").some((v) => Number(v) < 1)).toBe(true);
    expect(valuesFor(dismiss, "cursor")).toContain("default");
  });

  it("control: an enabled button stays full strength with the pointer cursor", () => {
    const live = draw("");
    expect(valuesFor(live, "opacity").some((v) => Number(v) < 1)).toBe(false);
    expect(valuesFor(live, "cursor")).toContain("pointer");
  });
});
