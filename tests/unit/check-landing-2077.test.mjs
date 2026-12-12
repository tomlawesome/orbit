// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { checkDoorLine } from "../../web/src/lib/flight/check-door.js";
import { createPageLoader } from "../support/svelte-page.mjs";

/*
 * #2077: the check link lands on its own screen. The words of each screen, from
 * the issue's table, word for word; where each way on goes; and what the
 * not-valid screen must never say.
 *
 * Names this file fixes for the build (the spec leaves them open):
 *  - the page is web/src/routes/settings/mail/checked/+page.svelte, given
 *    `data` from its +page.server.js load:
 *      { state: "checked" | "invalid", address: string | null, released: number, displayName: string }
 *    (the load itself is tested in tests/integration/mail-relay-verification.test.ts);
 *  - the ways on are plain links: "Mail settings" and "mail settings" go to
 *    /settings#mail, "Open inbox" to /inbox; "sign out" is a button or a link.
 *
 * The page is mounted in happy-dom through the shared loader (ADR-0039). The
 * desk and the phone draw the same markup (CSS picks the layout), so the words
 * are proven once.
 */

const page = createPageLoader("check-landing-2077", {
  page: { url: "http://localhost/settings/mail/checked" },
  stubs: { "lib/Grain.svelte": "export default function Grain() {}\n" },
});
afterEach(() => page.unmount());
afterAll(() => page.teardown());

const ADDRESS = "ned.harlow@example.test";
const squash = (/** @type {string | null | undefined} */ value) => (value ?? "").replace(/\s+/gu, " ").trim();

/** @param {object} data */
async function landing(data) {
  const { target } = await page.mount("routes/settings/mail/checked/+page.svelte", { data });
  const text = squash(target.textContent);
  /** @param {string} words */
  const way = (words) => [...target.querySelectorAll("a, button")].find((one) => squash(one.textContent) === words) ?? null;
  return {
    target,
    text,
    way,
    headings: [...target.querySelectorAll("h1")].map((one) => squash(one.textContent)),
  };
}

const checked = (/** @type {number} */ released) => ({ state: "checked", address: ADDRESS, released, displayName: "Ned Harlow" });
const invalid = { state: "invalid", address: null, released: 0, displayName: "Ned Harlow" };

describe("checked, nothing waiting", () => {
  it("says Checked, the address, and that mail from it now goes into Orbit", async () => {
    const screen = await landing(checked(0));
    expect(screen.headings).toEqual(["Checked"]);
    expect(screen.text).toContain(ADDRESS);
    expect(screen.text).toContain("Mail you send from this address now goes into your Orbit.");
    expect(screen.text).not.toContain("were waiting");
    expect(screen.text).not.toContain("was waiting");
  });

  it("shows the address on its own mono line", async () => {
    const screen = await landing(checked(0));
    const line = [...screen.target.querySelectorAll("*")].find((one) => one.children.length === 0 && squash(one.textContent) === ADDRESS);
    expect(line, "a line that is only the address").toBeTruthy();
  });

  it("offers the Mail settings pill, to Settings > Mail, and no inbox pill", async () => {
    const screen = await landing(checked(0));
    expect(screen.way("Mail settings")?.getAttribute("href")).toBe("/settings#mail");
    expect(screen.way("Open inbox")).toBeNull();
  });
});

describe("checked, messages were waiting", () => {
  it("n = 1 says the message that was waiting can be added now", async () => {
    const screen = await landing(checked(1));
    expect(screen.headings).toEqual(["Checked"]);
    expect(screen.text).toContain(ADDRESS);
    expect(screen.text).toContain("The message that was waiting on this check can be added now.");
    expect(screen.text).not.toContain("Mail you send from this address now goes into your Orbit.");
  });

  it.each([2, 3, 12])("n = %i says the n messages that were waiting can be added now", async (n) => {
    const screen = await landing(checked(n));
    expect(screen.text).toContain(`The ${n} messages that were waiting on this check can be added now.`);
    expect(screen.text).not.toContain("The message that was waiting");
  });

  it("offers the Open inbox pill to the inbox, and a quiet mail settings line to Settings > Mail", async () => {
    const screen = await landing(checked(2));
    expect(screen.way("Open inbox")?.getAttribute("href")).toBe("/inbox");
    expect(screen.way("mail settings")?.getAttribute("href")).toBe("/settings#mail");
    expect(screen.way("Mail settings"), "the pill is the inbox's, not Mail settings'").toBeNull();
  });
});

describe("a link that is not valid, for any reason", () => {
  it("says the link is no longer any good, and why it might be, without saying which", async () => {
    const screen = await landing(invalid);
    expect(screen.headings).toEqual(["This link is no longer any good"]);
    expect(screen.text).toContain("It has been used already, it has expired, or its address is off your list. Mail settings shows where each one stands.");
  });

  it("offers the Mail settings pill, who is signed in, and a way out for someone else", async () => {
    const screen = await landing(invalid);
    expect(screen.way("Mail settings")?.getAttribute("href")).toBe("/settings#mail");
    expect(screen.text).toContain("signed in as Ned Harlow");
    expect(screen.text).toContain("not Ned? sign out");
    expect(screen.way("sign out")).not.toBeNull();
  });

  it("never names an address, says Checked, or offers the inbox", async () => {
    const screen = await landing(invalid);
    expect(screen.text).not.toMatch(/@/u);
    expect(screen.text).not.toContain("Checked");
    expect(screen.way("Open inbox")).toBeNull();
  });

  it("shows this screen for a state it does not know, rather than an address", async () => {
    const screen = await landing({ state: "something-else", address: ADDRESS, released: 4, displayName: "Ned Harlow" });
    expect(screen.headings).toEqual(["This link is no longer any good"]);
    expect(screen.text).not.toContain(ADDRESS);
  });
});

describe("signed out: the door says what the link is for (#2077)", () => {
  const flight = resolve(import.meta.dirname, "../../web/src/lib/flight");
  const source = readdirSync(flight)
    .filter((name) => /\.(svelte|js)$/u.test(name))
    .map((name) => readFileSync(join(flight, name), "utf8"))
    .join("\n");

  it("has the one line, in the door's status region", () => {
    expect(source).toContain("Sign in to finish the check.");
  });

  it("shows it only for a returnTo that is the check link", () => {
    const line = "Sign in to finish the check.";
    expect(checkDoorLine("/api/settings/mail-relay/verify?token=abc", true, "")).toBe(line);
    expect(checkDoorLine("/api/settings/mail-relay/verify", true, "")).toBe(line);
    // No returnTo: the door's default.
    expect(checkDoorLine("/", true, "")).toBe("");
    expect(checkDoorLine("/settings#mail", true, "")).toBe("");
    // Look-alikes: a longer path, a parent path, the link only in the query.
    expect(checkDoorLine("/api/settings/mail-relay/verify-other?token=abc", true, "")).toBe("");
    expect(checkDoorLine("/api/settings/mail-relay/verifyx", true, "")).toBe("");
    expect(checkDoorLine("/api/settings/mail-relay", true, "")).toBe("");
    expect(checkDoorLine("/inbox?next=/api/settings/mail-relay/verify", true, "")).toBe("");
  });

  it("drops the line once a card is open or there is no gate", () => {
    expect(checkDoorLine("/api/settings/mail-relay/verify?token=abc", true, "local")).toBe("");
    expect(checkDoorLine("/api/settings/mail-relay/verify?token=abc", false, "")).toBe("");
  });
});
