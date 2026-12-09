import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

/*
 * #1957: the desk People card offers disable and enable on the same rows the
 * phone does, with the same guards and words. Written from the issue and from
 * the phone's own rule (pocket.svelte `personActs`, acts.svelte.js
 * `setDisabled`) before the desk has a control. Source-text tests in the style
 * of administration-own-address-1900.test.mjs; the browser test is
 * web/tests/rig/v19-administration-desk-disable-1957.spec.js.
 *
 * The phone's rule, as read:
 *   rows    every row but your own, and none at all while the session read has
 *           failed. NOT withheld from the primary administrator or from other
 *           administrators (the server refuses those, and the refusal is said);
 *           a disabled row offers "enable", any other "disable".
 *   words   "disable" / "enable"; names "Disable {name}" / "Enable {name}";
 *           armed "tap again to disable {name}"; the wake "{name} is disabled
 *           · they can’t sign in" (with undo) / "{name} can sign in again".
 *   arming  disable arms (first press arms, second fires); enable is one press.
 *   refusal the server's words on the People card, and as a failure wake.
 */
const dir = new URL("../../web/src/routes/administration/", import.meta.url);
const read = (name) => readFileSync(new URL(name, dir), "utf8").replace(/\s+/gu, " ");
const page = read("+page.svelte");
const pocket = read("pocket.svelte");
const acts = read("acts.svelte.js");

/** The desk markup from the row guard before the disable button to the button itself. */
const guardOfDisable = () => {
  const at = page.search(/Disable \$\{person\.displayName\}|aria-label=\{[^}]*Disable/u);
  expect(at, "the desk has a disable control").toBeGreaterThan(-1);
  /* The row guard's own condition: the {#if that opens on the session read,
     not the inner {#if that picks enable or disable. */
  const start = page.lastIndexOf("{#if !view.failed.session", at);
  return page.slice(start, page.indexOf("}", start) + 1);
};

describe("the phone's rule, held fixed (#1957)", () => {
  it("still offers disable and enable on the phone with the words listed above", () => {
    expect(pocket).toContain("`Enable ${person.displayName}`");
    expect(pocket).toContain("`Disable ${person.displayName}`");
    expect(pocket).toMatch(/label: "disable", name: `Disable \$\{person\.displayName\}`, arms: true/u);
    expect(acts).toContain("is disabled · they can’t sign in");
    expect(acts).toContain("can sign in again");
  });
});

describe("the desk control (#1957)", () => {
  it("calls the shared setDisabled for both directions, on the People card", () => {
    expect(page).toMatch(/import \{[^}]*\bsetDisabled\b[^}]*\} from "\.\/acts\.svelte\.js"/u);
    expect(page).toMatch(/setDisabled\([^)]*,\s*true\b/u);
    expect(page).toMatch(/setDisabled\([^)]*,\s*false\b/u);
    expect(page).toMatch(/setDisabled\([^)]*card:\s*peopleCard/u);
  });

  it("says the phone's words: 'disable' and 'enable', named per person", () => {
    expect(page).toContain("Disable ${person.displayName}");
    expect(page).toContain("Enable ${person.displayName}");
    expect(page).toMatch(/>\s*\{?[^<]*"?disable"?[^<]*<\/button>|>disable</u);
    expect(page).toMatch(/>\s*\{?[^<]*"?enable"?[^<]*<\/button>|>enable</u);
  });

  it("arms disable ('tap again to disable {name}') and fires enable on one press", () => {
    expect(page).toMatch(/tap again to disable/u);
    expect(page).not.toMatch(/tap again to enable/u);
  });

  it("offers it on every row but the viewer's, and not while the session read has failed", () => {
    const guard = guardOfDisable();
    expect(guard).toContain("view.failed.session");
    expect(guard).toMatch(/person\.id !== view\.user\?\.id/u);
  });

  it("does not hide it from the primary administrator, from administrators, or from disabled rows (the phone does not)", () => {
    const guard = guardOfDisable();
    expect(guard).not.toContain("isPrimaryAdministrator");
    expect(guard).not.toContain("isInstanceAdmin");
    expect(guard).not.toContain("disabledAt");
    // The disabled row's button is "enable", chosen by disabledAt.
    expect(page).toMatch(/person\.disabledAt[^;]{0,400}Enable \$\{person\.displayName\}|Enable \$\{person\.displayName\}[^;]{0,400}person\.disabledAt/u);
  });

  it("says what happened, with the phone's success words, and shows a refusal on the People card", () => {
    expect(page).toMatch(/setDisabled\([^)]*wake:/u);
    expect(page).toContain("{#if peopleCard.problem}");
  });

  it("the comment on setDisabled no longer says the desk has no such act", () => {
    expect(acts).not.toContain("the desk has none");
  });
});
