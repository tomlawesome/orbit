import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

/*
 * #1900 findings W-S4 and W-S5; design call on #1869 (owner's note, 2026-11-18),
 * points 1 and 2: changing your own address takes a second press, sent with
 * confirmEmail. The arming and the form's sentences are mounted in
 * administration-people-2131.test.mjs; these are the acts' lines and words.
 */
const dir = new URL("../../web/src/routes/administration/", import.meta.url);
const read = (name) => readFileSync(new URL(name, dir), "utf8").replace(/\s+/gu, " ");
const acts = read("acts.svelte.js");
const workspace = readFileSync(new URL("../../web/src/lib/data/workspace.js", import.meta.url), "utf8").replace(/\s+/gu, " ");

describe("your own address is confirmed on the wire (#1869 point 1)", () => {
  it("sends confirmEmail on the second press", () => {
    expect(acts).toContain("confirmEmail");
    expect(workspace).toContain("confirmEmail");
  });
});

describe("the lines after saving (#1869 point 2)", () => {
  it("says, for another person, that setup links and approvals have stopped and no link was sent", () => {
    expect(acts).toMatch(/'s address is now \$\{[^}]+\}\. Their pending setup links and sign-in approvals have stopped working; no link was sent\./u);
  });

  it("says, for yourself, 'Your address is now {email}. Sign-in approvals now go there.'", () => {
    expect(acts).toMatch(/Your address is now \$\{[^}]+\}\. Sign-in approvals now go there\./u);
  });

  it("keeps the suffix for a failed notice to the old address", () => {
    expect(acts).toContain("but the notice to the old address did not go: ");
  });
});

describe("the refusal in its own words (#1869 point 3)", () => {
  it("maps address_confirmation_required to the note's wording", async () => {
    const { addressWords } = await import("../../web/src/routes/administration/words.js");
    expect(addressWords({ code: "address_confirmation_required" }))
      .toBe("press set again to confirm your own address — the address was not changed");
  });
});
