import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

/*
 * #1869 decision note: an administrator can set or change an address, behind
 * its own step-up intent, with a PUT to /api/admin/users/{id}/email. Source-
 * text tests; what the screen offers and says is
 * administration-people-2131.test.mjs, and the trip to the provider and back
 * administration-step-up-2131.test.mjs.
 */
const dir = new URL("../../web/src/routes/administration/", import.meta.url);
const read = (name) => readFileSync(new URL(name, dir), "utf8").replace(/\s+/gu, " ");
const acts = read("acts.svelte.js");
const workspace = readFileSync(new URL("../../web/src/lib/data/workspace.js", import.meta.url), "utf8").replace(/\s+/gu, " ");

describe("the new step-up intent (#1869)", () => {
  it("is appended to stepUpIntents, separate from setup_link_issue", async () => {
    const { stepUpIntents } = await import("orbit/lib/auth/recent-auth");
    // Fails if the intent is missing: a proof for one act must not pay for another.
    expect(stepUpIntents).toContain("email_address_set");
    expect(stepUpIntents).toContain("setup_link_issue");
    /* The first import of the server module is slow on a loaded host. */
  }, 120_000);
});

describe("the address change on the wire (#1869)", () => {
  it("puts the address to /api/admin/users/<id>/email with PUT, with the password when the actor has one", () => {
    // The request itself lives in the shared data layer the acts call.
    expect(workspace).toMatch(/\/api\/admin\/users\/\$\{[^}]+\}\/email/u);
    expect(workspace).toMatch(/method:\s*"PUT"/u);
    expect(acts).toMatch(/currentPassword/u);
  });

});

/* Review note 6: a wrong password on an address change says the address was
   not changed, never "nothing was created". */
describe("a refused address change in its own words (#1869)", () => {
  it("does not say 'nothing was created' for a wrong password", async () => {
    const { addressWords } = await import("../../web/src/routes/administration/words.js");
    const said = addressWords({ code: "recent_authentication_required" });
    expect(said).not.toMatch(/nothing was created/u);
    expect(said).toMatch(/address was not changed/u);
  });
});
