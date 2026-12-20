import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/*
 * #968 (slice 1 of #966) made the "no recovery bundle exported" card;
 * #1508 (ruling: note 72833) turns it into one amber line at the top of the
 * screen, in the danger line's shape and the warm tokens, dismissible by any
 * administrator until the next completed key rotation. Proved the way
 * v19-metadata-status.test.mjs proves its own cards: against the files that
 * ship. The mounted behaviour (what is drawn, the two taps, the phone's
 * sheet) is in administration-recovery-bundle-line-1508.test.mjs.
 *
 * What the ruling's §6 took out of this file, and why:
 *   - case 1's `{#if view.recoveryBundle && !view.recoveryBundle.exported}`
 *     string: §3 "The line is drawn when !exported && !(dismissedAt && ...)",
 *     so that guard changes. "Exported: nothing rendered" is now mounted.
 *   - case 1's `class="card wide rotation"`: §2 "a new class pair
 *     .warncard/.warnhead ... Full width (card wide)".
 *   - case 1's `not.toContain("<button")` and `not.toContain("dismiss")`: §1
 *     "dismissible by any administrator" and §2 "a link ... and a button
 *     dismiss".
 *   - case 2 (what is lost, `every stored address`, the two commands on the
 *     card, "Exporting a recovery bundle" named on the card): §2 "the line
 *     keeps one sentence", "Everything else the card says today moves behind
 *     [the link]", and §1 "#968's done-when 'wording matches the guide word
 *     for word'" is superseded.
 *   - case 3's card half (the reappearance sentence on the card): §2 moves it
 *     behind the link, §3 "The arming words are where the reappearance rule
 *     now lives". Its guide half is kept below.
 *   - case 4's card half (the custody phrase on the card): §2 moves it behind
 *     the link; the phone's sheet keeps "Keep the bundle file and its
 *     passphrase apart." (§4). Its guide half is kept below.
 * Kept: the heading words, the guide-section-exists case (case 5), and
 * the guide halves of cases 3 and 4 (§2 "The guide keeps the full text").
 */

const ADMINISTRATION = readFileSync(
  new URL("../../web/src/routes/administration/+page.svelte", import.meta.url),
  "utf8",
);
const POCKET = readFileSync(new URL("../../web/src/routes/administration/pocket.svelte", import.meta.url), "utf8");
const ADMIN_CSS = readFileSync(new URL("../../web/src/routes/administration/administration.css", import.meta.url), "utf8");
const HOUSEHOLD_CSS = readFileSync(new URL("../../web/src/routes/household/[id]/household.css", import.meta.url), "utf8");
const ADMIN_GUIDE = readFileSync(new URL("../../docs/administrator-operations.md", import.meta.url), "utf8");

const flat = (/** @type {string} */ text) => text.replace(/\s+/g, " ");
const ONE_LINE = "Without one, a lost encryption key takes every document and every encrypted detail with it, for good.";
const GUIDE_ANCHOR = "administrator-operations.md#exporting-a-recovery-bundle";

describe("the administration screen's recovery-bundle line (#1508)", () => {
  it("is the .warncard/.warnhead pair on the desk and a warm alert on the phone", () => {
    expect(ADMINISTRATION).toContain("warncard");
    expect(ADMINISTRATION).toContain("warnhead");
    expect(flat(ADMINISTRATION)).toContain("No recovery bundle exported");
    expect(POCKET).toMatch(/\bwarm\b/u);
    expect(POCKET).toMatch(/\.ad-alert\.warm\b/u);
  });

  it("says one sentence, the same on both layouts, and links the guide section", () => {
    expect(flat(ADMINISTRATION)).toContain(ONE_LINE);
    expect(flat(POCKET)).toContain(ONE_LINE);
    expect(ADMINISTRATION).toContain(GUIDE_ANCHOR);
    expect(POCKET).toContain(GUIDE_ANCHOR);
  });

  it("no longer carries the old card's long wording or its commands on the desk", () => {
    const desk = flat(ADMINISTRATION);
    expect(desk).not.toContain("bash scripts/backup.sh");
    expect(desk).not.toContain("export-recovery-bundle.sh");
    expect(desk).not.toContain("every stored address");
    expect(desk).not.toContain("never both together");
    expect(desk).not.toContain("can no longer recover the current one");
    const phone = flat(POCKET);
    expect(phone).not.toContain("every stored address");
    expect(phone).not.toContain("This reappears after every encryption-key rotation");
  });

  it("keeps the two commands and the custody sentence behind the phone's sheet (§4)", () => {
    const phone = flat(POCKET);
    expect(phone).toContain("bash scripts/backup.sh");
    expect(phone).toContain("bash scripts/export-recovery-bundle.sh");
    expect(phone).toContain("Making one takes two commands, run on the server:");
    expect(phone).toContain("Keep the bundle file and its passphrase apart.");
    expect(phone).toContain("Exporting a recovery bundle, in the administrator guide");
  });

  it("links the anchor the guide's own heading makes", () => {
    const heading = /^## (Exporting a recovery bundle)$/mu.exec(ADMIN_GUIDE);
    expect(heading).not.toBeNull();
    expect(/** @type {RegExpExecArray} */ (heading)[1].toLowerCase().replace(/\s+/g, "-")).toBe("exporting-a-recovery-bundle");
  });
});

/*
 * §2: ".warncard/.warnhead in administration.css, with every --overdue /
 * --overdue-text of the danger line's rules replaced by --warm / --warm-text",
 * "copied from household.css:379-406 with the token swap". Read as the same
 * rules, selector for selector and declaration for declaration.
 */

/** One entry per selector of a stylesheet's flat rules, comments dropped, with the rule's declarations. */
function rulesOf(/** @type {string} */ css) {
  const rules = [];
  for (const [, selector, body] of css.replace(/\/\*[^]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const declarations = body.split(";").map((one) => one.trim().replace(/\s+/g, " ")).filter(Boolean).sort();
    for (const one of selector.split(",")) rules.push({ selector: one.trim().replace(/\s+/g, " "), declarations });
  }
  return rules;
}
/** A selector without the page scope that differs between the two stylesheets. */
const unscoped = (/** @type {string} */ selector) => selector.replace(/\.(household|mission)-page /g, "");
const swap = (/** @type {string} */ text) => text.replaceAll("--overdue-text", "--warm-text").replaceAll("--overdue", "--warm");

describe("the warm line's styles are the danger line's, with the warm tokens (#1508 §2)", () => {
  const dangerLines = HOUSEHOLD_CSS.split("\n").slice(378, 406).join("\n"); /* household.css lines 379-406 */
  // The danger card also styles bold text and its two mono lines (.said, .problem). The amber line draws
  // none of those (one sentence, a link and a button), so it carries no rule for them; the case below holds that.
  const NOT_DRAWN = /\bp b\b|\.said\b|\.problem\b/u;
  const danger = rulesOf(dangerLines).filter((rule) => /danger(card|head)/.test(rule.selector) && !NOT_DRAWN.test(rule.selector));
  const warn = rulesOf(ADMIN_CSS);

  it("starts from the danger line's rules (the fixture that the ruling's lines still hold them)", () => {
    expect(danger.length).toBeGreaterThanOrEqual(10);
    expect(danger.some((rule) => rule.declarations.some((one) => one.includes("--overdue")))).toBe(true);
  });

  it("draws no bold text and neither mono line, so it needs no rule for them", () => {
    const from = ADMINISTRATION.indexOf('class="card wide warncard"');
    expect(from).toBeGreaterThan(-1);
    const block = ADMINISTRATION.slice(from, ADMINISTRATION.indexOf("{/if}", from));
    expect(block).not.toMatch(/<b[\s>]|class="[^"]*\b(said|problem)\b/u);
  });

  it.each(danger.map((rule) => [rule.selector, rule]))("has a counterpart for %s", (_selector, rule) => {
    const wanted = unscoped(rule.selector).replaceAll("dangercard", "warncard").replaceAll("dangerhead", "warnhead");
    const found = warn.find((candidate) => unscoped(candidate.selector) === wanted);
    expect(found, `administration.css has a rule for ${wanted}`).toBeDefined();
    expect(/** @type {NonNullable<typeof found>} */ (found).declarations).toEqual(rule.declarations.map(swap).sort());
  });

  it("draws the line's rules in no red", () => {
    const own = warn.filter((rule) => /warn(card|head)/.test(rule.selector));
    expect(own.length).toBeGreaterThanOrEqual(10);
    for (const rule of own) expect(rule.declarations.join(";"), rule.selector).not.toMatch(/overdue/);
  });
});

describe("the administrator guide keeps the full text (#968 case 5, and the guide halves of its cases 3 and 4)", () => {
  it("explains what makes a bundle stale after a rotation", () => {
    expect(flat(ADMIN_GUIDE)).toContain("a bundle wrapped under the previous key can no longer recover the current one");
  });

  it("explains the two-part custody", () => {
    const phrase =
      "the bundle file on storage separate from this instance, and its passphrase in a password manager or on paper — never both together";
    const guideCustody = flat(
      ADMIN_GUIDE.slice(ADMIN_GUIDE.indexOf("## Exporting a recovery bundle"), ADMIN_GUIDE.indexOf("## Restoring the document key-encryption key")),
    );
    expect(guideCustody).toContain(phrase);
  });

  it("adds a guide section the installer's completion instruction can actually point at", () => {
    expect(ADMIN_GUIDE).toContain("## Exporting a recovery bundle");
    expect(ADMIN_GUIDE).toContain("bash scripts/backup.sh");
    expect(ADMIN_GUIDE).toContain("bash scripts/export-recovery-bundle.sh");
  });
});
