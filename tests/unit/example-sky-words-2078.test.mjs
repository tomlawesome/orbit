import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

/*
 * #2078: what Settings > Planets passes to its preview, and the words under
 * it. Source checks, in the shape of sky-preview-ink-tokens.test.mjs: the
 * preview's picture is drawn in a browser (web/tests/rig/v19-sky-names.spec.js
 * is the behavioural proof); the list itself is example-sky-2078.test.mjs.
 */

const web = (/** @type {string} */ path) => resolve(import.meta.dirname, "../../web", path);
const read = (/** @type {string} */ path) => readFileSync(web(path), "utf8");

describe("the preview reads no household (#2078)", () => {
  /* What it draws is proved by mounting it: sky-preview-example-2078.test.mjs. Here: the code, comments removed. */
  it("SkyPreview declares no household prop and builds its bodies from exampleHouseholdOf", () => {
    const source = read("src/lib/SkyPreview.svelte").replace(/\/\*[^]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
    expect(source).not.toMatch(/\bhousehold\b\s*[,}]/u);
    expect(source).not.toMatch(/let \{[^}]*\bhousehold\b/u);
    expect(source).toMatch(/dialBodiesOf\(exampleHouseholdOf\(today\)/u);
    expect(source, "the pocket dial's filter does not apply to the preview").not.toContain("pocketBodiesOf");
  });

  it.each(["src/routes/settings/+page.svelte", "src/routes/settings/pocket.svelte", "src/routes/settings/PlanetsGroup.svelte"])("%s passes no household to the Planets group or the preview", (file) => {
    const tags = [...read(file).matchAll(/<(PlanetsGroup|SkyPreview)\b[^>]*>/gu)].map((one) => one[0]);
    expect(tags.length).toBeGreaterThan(0);
    for (const tag of tags) expect(tag).not.toMatch(/\bhousehold\b/u);
    if (file.endsWith("PlanetsGroup.svelte")) expect(read(file)).not.toMatch(/let \{[^}]*\bhousehold\b/u);
  });
});

describe("the words under the preview (#2078)", () => {
  const group = read("src/routes/settings/PlanetsGroup.svelte");
  const preview = read("src/lib/SkyPreview.svelte");

  it("the sun is labelled Example home", () => {
    expect(preview + group).toContain("Example home");
  });

  it("the caption reads an example sky, not your items, on the desk and the phone alike", () => {
    expect(group.split("an example sky, not your items").length - 1).toBeGreaterThanOrEqual(1);
    expect(group).not.toContain("your sky, as these settings draw it");
    expect(preview).not.toContain("your sky, as these settings draw it");
  });

  it("the caption under my warning date adds the roof's own reminder", () => {
    expect(group).toContain("Roof replacement has its own reminder: 60 days");
  });

  it("the hint under the buttons is unchanged", async () => {
    const { warningHint } = await import("../../web/src/lib/data/sky-words.js");
    expect(warningHint(14)).toBe("Your first warning is 14 days before, so each planet sits 14 days nearer the sun, unless an item has its own reminders: then it sits by its largest own day.");
  });
});
