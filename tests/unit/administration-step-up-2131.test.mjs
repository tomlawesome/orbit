// @vitest-environment happy-dom
/*
 * An administrator with no password proves who they are at their sign-in
 * provider and comes back to the form they left (#1604, #1633, #1869, #1901,
 * #1959, carried into the redesigned screen of #2131). The proof is good for
 * one send, is never mistaken for a password, and is spent once.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { NOW } from "../support/administration-answers.mjs";
import { administrationScreen, LAYOUTS } from "../support/administration-screen.mjs";

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));
const screen = administrationScreen("step-up");
const START = "POST /api/auth/step-up/start";
const DRAFT = "orbit-local-user-draft";
const REFUSED = { status: 409, code: "conflict", message: "That person is already gone" };

/** intent, its draft, the card's person, the form's submit, the request, its body */
const ERRANDS = [
  ["setup_link_issue", { resend: { personId: "u-emma", days: 3 } }, "Emma Harlow", "send the link", "POST /api/admin/users/u-emma/setup-link", { expiresInDays: 3 }],
  ["administrator_set", { admin: { personId: "u-emma" } }, "Emma Harlow", "give admin access", "PUT /api/admin/users", { userId: "u-emma", administrator: true }],
  ["email_address_set", { address: { personId: "u-emma", email: "emma.new@harlow.example" } }, "Emma Harlow", "change address", "PUT /api/admin/users/u-emma/email", { email: "emma.new@harlow.example" }],
  ["local_user_create", { local: { email: "newcomer@harlow.example", displayName: "Newcomer Harlow", expiresInDays: 5 } }, null, "send the invite", "POST /api/admin/users",
    { email: "newcomer@harlow.example", displayName: "Newcomer Harlow", expiresInDays: 5 }],
];

describe.each(LAYOUTS)("%s", (layout) => {
  const phone = layout === "phone";
  const back = (intent, draft, options = {}) => screen.open({ phone, scene: { hasPassword: false }, at: `?stepup=${intent}`, draft: { intent, ...draft }, ...options });

  it.each(ERRANDS)("%s: coming back opens the same form as it was left, asks no password, and sends it once", async (intent, draft, who, submit, key, body) => {
    const s = await back(intent, draft);
    if (who) s.card(who);
    expect(s.fields("Your password")).toEqual([]);
    expect(await s.submitTwice(submit, key)).toEqual({ once: 1, after: 1 });
    expect(s.orbit.wrote(key)[0]).toEqual(body);
    expect(sessionStorage.getItem(DRAFT)).toBeNull();
  });

  it.each(ERRANDS)("%s: a refused send never says it was a wrong password, and the next press asks the provider for a new proof before it sends", async (intent, draft, _who, submit, key) => {
    const s = await back(intent, draft, { before: (orbit) => orbit.refuse(key, REFUSED) });
    await s.press(submit);
    expect(s.orbit.wrote(key)).toHaveLength(1);
    expect(s.orbit.wrote(START), "the proof that came back is used, not asked for again").toEqual([]);
    expect(s.told()).not.toContain("that isn't your current password");
    expect(s.told()).toContain(REFUSED.message);
    await s.press(submit);
    expect(s.orbit.wrote(START), "the spent proof is not reused: the provider is asked again").toEqual([expect.objectContaining({ intent })]);
    expect(s.orbit.wrote(key), "nothing more is sent on a spent proof").toHaveLength(1);
  });

  it("with no proof in hand, an action goes to the provider and sends nothing itself", async () => {
    const s = await screen.open({ phone, scene: { hasPassword: false } });
    await s.press("Send a new setup link", await s.person("Emma Harlow"));
    if (s.buttons("send the link").length) await s.press("send the link");
    expect(s.orbit.wrote(START)).toEqual([expect.objectContaining({ intent: "setup_link_issue" })]);
    expect(s.orbit.wrote("POST /api/admin/users/u-emma/setup-link")).toEqual([]);
    expect(sessionStorage.getItem(DRAFT), "the provider could not be reached, so nothing is left behind").toBeNull();
  });

  describe("on the way to the provider (the challenge step as it runs)", () => {
    afterEach(() => { vi.restoreAllMocks(); });
    const handedOver = [];
    const leave = () => {
      handedOver.length = 0;
      vi.spyOn(window.location, "assign").mockImplementation((to) => { handedOver.push(String(to)); });
    };
    const kept = () => JSON.parse(sessionStorage.getItem(DRAFT) ?? "null");

    it("a setup link: the errand and the person are kept before leaving", async () => {
      leave();
      const s = await screen.open({ phone, scene: { hasPassword: false, handover: true } });
      await s.press("Send a new setup link", await s.person("Emma Harlow"));
      expect(s.orbit.wrote(START)).toEqual([expect.objectContaining({ intent: "setup_link_issue" })]);
      expect(handedOver, "it left for the provider").toHaveLength(1);
      expect(kept()).toEqual({ intent: "setup_link_issue", at: expect.any(Number), resend: { personId: "u-emma", days: expect.any(Number) } });
      expect(s.orbit.wrote("POST /api/admin/users/u-emma/setup-link")).toEqual([]);
    });

    it("an invite sent on a spent proof: the errand and the typed person are kept before leaving again", async () => {
      leave();
      const [intent, draft, , submit, key] = ERRANDS[3];
      const s = await back(intent, draft, { scene: { hasPassword: false, handover: true }, before: (orbit) => orbit.refuse(key, REFUSED) });
      await s.press(submit);
      expect(s.orbit.wrote(START)).toEqual([]);
      await s.fill("Their name", "Newcomer Harlow Jr");
      await s.press(submit);
      expect(s.orbit.wrote(START)).toEqual([expect.objectContaining({ intent })]);
      expect(handedOver, "it left for the provider").toHaveLength(1);
      expect(kept()).toEqual({ intent, at: expect.any(Number), local: { email: "newcomer@harlow.example", displayName: "Newcomer Harlow Jr", expiresInDays: 5 } });
      expect(s.orbit.wrote(key)).toHaveLength(1);
    });
  });

  it("a return for a different errand fills nothing in, and drops what was kept", async () => {
    const s = await screen.open({ phone, scene: { hasPassword: false }, at: "?stepup=setup_link_issue", draft: { intent: "local_user_create", local: { email: "someone@harlow.example", displayName: "Someone", expiresInDays: 7 } } });
    expect(s.root().innerHTML).not.toContain("someone@harlow.example");
    expect(s.fields("Their email").map((field) => field.value).filter(Boolean)).toEqual([]);
    expect(sessionStorage.getItem(DRAFT)).toBeNull();
  });

  it.each([[14, true], [16, false]])("%i minutes later the form is filled in: %s", async (minutes, filled) => {
    const s = await back("local_user_create", { ...ERRANDS[3][1], at: Date.parse(NOW) - minutes * 60_000 });
    expect(s.fields("Their email").some((field) => field.value === "newcomer@harlow.example")).toBe(filled);
    expect(sessionStorage.getItem(DRAFT)).toBeNull();
  });

  it("the errand is picked up once: reading the screen again does not open the form a second time", async () => {
    const s = await back("administrator_set", ERRANDS[1][1]);
    await s.press("cancel", s.card("Emma Harlow"));
    await s.press("Disable", s.card("Emma Harlow"));
    await s.press("disable Emma");
    expect(s.buttons("give admin access").filter((el) => el.closest("form"))).toEqual([]);
  });

  it("with a password, a refused send keeps the form and what was typed", async () => {
    const s = await screen.open({ phone, before: (orbit) => orbit.refuse(ERRANDS[0][4], REFUSED) });
    await s.press("Send a new setup link", await s.person("Emma Harlow"));
    await s.fill("Your password", "the-administrators-own");
    await s.press("send the link");
    expect(s.field("Your password").value).toBe("the-administrators-own");
  });
});
