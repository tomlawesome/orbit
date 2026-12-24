// @vitest-environment happy-dom
/*
 * The old sign-in provider at the foot of People (#2131): drawn only when
 * there is something to remove, removed by the primary administrator alone,
 * and afterwards one line for each person whose email was refused.
 */
import { describe, expect, it, vi } from "vitest";
import { NO_SENDING, PASSWORD, PROVIDER, PROVIDER_LINKS, SCENES } from "../support/administration-answers.mjs";
import { administrationScreen, LAYOUTS } from "../support/administration-screen.mjs";

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));
const screen = administrationScreen("provider");
const ASK = "Remove the links to id.harlow.example?";
const REMOVE = "POST /api/admin/provider-links/remove";

describe.each(LAYOUTS)("%s", (layout) => {
  const phone = layout === "phone";
  const open = async (scene, before) => {
    const s = await screen.open({ phone, scene, before });
    if (phone) await s.section("People");
    return s;
  };

  it.each([["no provider at all", []], ["a provider still switched on", [{ ...PROVIDER_LINKS().providers[0], configured: true }]]])(
    "is not drawn with %s", async (_name, providers) => {
      const s = await open({ providerLinks: PROVIDER_LINKS({ providers }) });
      s.row("Emma Harlow");
      expect(s.has("Old sign-in provider")).toBe(false);
      expect(s.buttons("remove links…")).toEqual([]);
    });

  it("says who is still linked, and asks before removing", async () => {
    const s = await open(SCENES.provider);
    expect(s.all("h3").map((h) => s.text(h))).toContain("Old sign-in provider");
    expect(s.has("id.harlow.example")).toBe(true);
    expect(s.has("Switched off, but 3 people are still linked to it")).toBe(true);
    await s.press("remove links…");
    const ask = s.confirm(ASK);
    expect(s.has("Remove 3 links to id.harlow.example?", ask)).toBe(true);
    expect(s.has("and Gran have no password, so each is emailed a setup link that works for 7 days.", ask)
      || s.has("and Rob have no password, so each is emailed a setup link that works for 7 days.", ask)).toBe(true);
    expect(s.has("You signed in through it today, so you’ll be signed out too.", ask)).toBe(true);
    await s.press("keep them", ask);
    expect(s.confirms(ASK)).toEqual([]);
    expect(s.orbit.sent).toEqual([]);
  });

  it("does not say you'll be signed out when you signed in another way", async () => {
    const s = await open({ ...SCENES.provider, viaProvider: false });
    await s.press("remove links…");
    expect(s.has("signed out too")).toBe(false);
  });

  it("removes them once, and says who was sent a link", async () => {
    const s = await open(SCENES.provider);
    await s.press("remove links…");
    await s.fill("Your password", PASSWORD);
    expect(await s.submitTwice("remove 3 links", REMOVE)).toEqual({ once: 1, after: 1 });
    expect(s.orbit.sent[0].body).toEqual({ issuer: PROVIDER, mailStranded: true, currentPassword: PASSWORD });
    expect(s.has("3 links to id.harlow.example removed at 10:42.")).toBe(true);
    expect(s.has("sent a setup link that works until 28 December.")).toBe(true);
    expect(s.confirms(ASK)).toEqual([]);
  });

  it("one line for each email that was refused, each with its own second try", async () => {
    const s = await open({ ...SCENES.provider, unmailed: ["u-gran", "u-rob"] });
    await s.press("remove links…");
    await s.fill("Your password", PASSWORD);
    await s.press("remove 3 links");
    expect(s.has("Gran wasn’t emailed")).toBe(true);
    expect(s.has("Rob wasn’t emailed")).toBe(true);
    expect(s.text().match(/The mail server refused the message/g)).toHaveLength(2);
    expect(s.buttons("send again")).toHaveLength(2);
  });

  it("“send again” sends that person's link, and says so", async () => {
    const s = await open({ ...SCENES.provider, unmailed: ["u-gran"] });
    await s.press("remove links…");
    await s.fill("Your password", PASSWORD);
    await s.press("remove 3 links");
    expect(s.has("Rob was sent a setup link that works until 28 December.")).toBe(true);
    await s.press("send again");
    if (s.fields("Your password").length) {
      await s.fill("Your password", PASSWORD);
      await s.press("send");
    }
    expect(s.orbit.wrote("POST /api/admin/users/u-gran/setup-link")).toHaveLength(1);
    expect(s.has("Gran was sent a setup link too.")).toBe(true);
    expect(s.has("Gran wasn’t emailed")).toBe(false);
  });

  it("only the primary administrator, with a password, is offered the removal", async () => {
    const over = { viewerIsPrimary: false, primary: { userId: "u-emma", displayName: "Emma Harlow" } };
    const s = await open({ ...SCENES.provider, providerLinks: PROVIDER_LINKS(over) });
    expect(s.has("Switched off, but 3 people are still linked to it")).toBe(true);
    expect(s.buttons("remove links…")).toEqual([]);
    expect(s.has("Only Emma, the primary admin, can remove these.")).toBe(true);
  });

  it("a primary administrator with no password is sent to set one first", async () => {
    const s = await open({ ...SCENES.provider, hasPassword: false, providerLinks: PROVIDER_LINKS({ viewerHasPassword: false }) });
    expect(s.has("Switched off, but 3 people are still linked to it")).toBe(true);
    expect(s.buttons("remove links…")).toEqual([]);
    expect(s.button("Set a password first, in Settings, Sign-in methods").getAttribute("href")).toMatch(/^\/settings\b/);
    expect(s.has("can remove these")).toBe(false);
  });

  it("is refused there, with the way to Mail, while nothing can be sent", async () => {
    const s = await open({ ...SCENES.provider, sending: NO_SENDING() }, (orbit) => orbit.refuse(REMOVE, {
      status: 409, code: "mail_not_ready", message: "Set up sending first",
    }));
    await s.press("remove links…");
    await s.fill("Your password", PASSWORD);
    await s.press("remove 3 links");
    expect(s.orbit.wrote(REMOVE), "the removal was sent, once").toHaveLength(1);
    expect(s.orbit.wrote(REMOVE)[0]).toMatchObject({ issuer: PROVIDER, currentPassword: PASSWORD });
    expect(s.has("removed at")).toBe(false);
    const says = s.all("p").filter((el) => s.has("Nothing was removed.", el));
    expect(says, "the refusal is told").toHaveLength(1);
    expect(s.has("Orbit can’t email them a way in until sending works", says[0])).toBe(true);
    await s.press("Set up mail first", says[0]);
    expect(s.all("h2").map((h) => s.text(h)), "the way leads to Mail").toContain("Mail");
    expect(s.orbit.wrote(REMOVE)).toHaveLength(1);
  });

  it("a wrong password is told and removes nothing", async () => {
    const s = await open(SCENES.provider, (orbit) => orbit.refuse(REMOVE, { status: 403, code: "recent_authentication_required", message: "Confirm your password" }));
    await s.press("remove links…");
    await s.fill("Your password", "not-the-password");
    await s.press("remove 3 links");
    expect(s.has("removed at")).toBe(false);
    expect(s.confirms(ASK)).toHaveLength(1);
    expect(s.told()).toContain("that isn't your current password");
  });
});
