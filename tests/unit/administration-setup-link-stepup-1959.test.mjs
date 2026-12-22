// @vitest-environment happy-dom
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { fixtureApi, jsonResponse } from "../support/fixture-api.mjs";
import { createPageLoader, runtime, settle, web } from "../support/svelte-page.mjs";

/*
 * #1959: the setup-link band after a refusal, for an administrator with NO
 * password. The step-up proof pays for one POST to the setup-link route; once
 * that POST is refused, the page must not go on believing it holds a proof.
 * The shape is #1633's (administration-admin-access-stepup-1633.test.mjs):
 *   1. `issueSetupLink` takes a `refused` option, called on any refusal.
 *   2. With no password a refusal clears the proof and closes the band; with
 *      a password the band stays open with what was typed.
 *   3. With no password and no live proof a send starts a fresh step-up
 *      instead of sending a request that carries nothing.
 *   4. Nobody without a password is told "that isn't your current password".
 *
 * Mounted, as the 1633 test is: the rig's fixtures instance cannot stand an
 * OIDC-only administrator up from the page's own data.
 */

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));

const PAGE = "routes/administration/+page.svelte";
const ACTS = join(web, "src/routes/administration/acts.svelte.js");
const DRAFT_KEY = "orbit-local-user-draft";
const GONE_WORDS = "That person is no longer in Orbit";
const WRONG_PASSWORD = "that isn't your current password";

const ROSTER = {
  users: [
    { id: "u-fixture", displayName: "Ned Harlow", email: "ned@harlow.example", isInstanceAdmin: true, isPrimaryAdministrator: false, disabledAt: null },
    { id: "u-emma", displayName: "Emma Harlow", email: "emma@harlow.example", isInstanceAdmin: false, isPrimaryAdministrator: false, disabledAt: null },
  ],
  totalUsers: 2,
  truncated: false,
};

const SETUP_LINK = "POST /api/admin/users/*/setup-link";
const REFUSED = () => jsonResponse({ error: { code: "user_not_found", message: GONE_WORDS } }, 404);

describe("issueSetupLink's refused option (#1959)", () => {
  const loader = createPageLoader("setup-link-refused-1959", {
    stub: (file) => /\/lib\/Chrome\.svelte$/.test(file),
  });
  beforeAll(() => loader.setup(PAGE));
  afterAll(() => loader.teardown());
  afterEach(() => vi.unstubAllGlobals());

  /** @param {boolean} refuse */
  async function issue(refuse) {
    const api = fixtureApi({
      [SETUP_LINK]: () => (refuse ? REFUSED() : { sentTo: "emma@harlow.example", expiresAt: "2026-12-01T09:00:00.000Z", sendError: null }),
    });
    vi.stubGlobal("fetch", api.fetch);
    // chunk-inputs: web/src/routes/administration/acts.svelte.js
    const { issueSetupLink } = await import(/* @vite-ignore */ pathToFileURL(await loader.build(ACTS)).href);
    const card = { busy: false, problem: null };
    const refused = vi.fn();
    const landed = vi.fn();
    await issueSetupLink("u-emma", 7, "", { card, actorHasPassword: false, landed, refused });
    return { refused, landed, card };
  }

  it("calls refused when the server refuses, and not landed", async () => {
    const { refused, landed } = await issue(true);
    expect(refused, "refused was called once").toHaveBeenCalledTimes(1);
    expect(landed).not.toHaveBeenCalled();
  });

  it("does not call refused when the link goes", async () => {
    const { refused, landed } = await issue(false);
    expect(landed).toHaveBeenCalledTimes(1);
    expect(refused).not.toHaveBeenCalled();
  });
});

describe("the setup-link band after a refused step-up send (#1959)", () => {
  const loader = createPageLoader("setup-link-stepup-1959", {
    stub: (file) => /\/lib\/Chrome\.svelte$/.test(file),
  });
  beforeAll(() => loader.setup(PAGE));
  afterAll(() => loader.teardown());
  afterEach(() => { loader.unmount(); vi.unstubAllGlobals(); sessionStorage.clear(); history.replaceState(null, "", "/"); });

  /**
   * @param {{ phone: boolean, hasPassword: boolean, intent?: string, draft?: Record<string, unknown>, overrides?: Record<string, any> }} options
   */
  async function mountAdmin({ phone, hasPassword, intent, draft, overrides = {} }) {
    if (intent) sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ intent, at: Date.now(), ...draft }));
    const api = fixtureApi({
      "GET /api/auth/methods": () => ({ local: { set: hasPassword, changedAt: null }, oidc: [] }),
      "GET /api/admin/users": () => structuredClone(ROSTER),
      [SETUP_LINK]: REFUSED,
      /* A fresh step-up would leave the page for the provider; refused here, so the page stays to be looked at. */
      "POST /api/auth/step-up/start": () => jsonResponse({ error: { code: "provider_unavailable", message: "the provider is not reachable in this test" } }, 503),
      ...overrides,
    });
    vi.stubGlobal("fetch", api.fetch);
    vi.stubGlobal("matchMedia", (/** @type {string} */ query) => ({
      matches: phone, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    }));
    const url = intent ? `/administration?stepup=${intent}` : "/administration";
    history.replaceState(null, "", url);
    await loader.mount(PAGE, { data: { fixtures: false } }, { url: `http://localhost${url}` });
    const { flushSync } = await runtime();
    const turn = async () => { for (let i = 0; i < 10; i += 1) { await settle(2); flushSync(); } };
    await turn();
    return { api, turn };
  }

  const returnedForEmma = { resend: { personId: "u-emma", days: 7 } };

  /** The band (desk) or the sheet (phone) for the new setup link, when it is open. @param {boolean} phone */
  function openBand(phone) {
    if (phone) {
      const sheet = [...document.querySelectorAll('[role="dialog"]')].find((el) => el.textContent?.includes("A fresh link goes to"));
      return sheet?.closest(".p-sheet-layer.open") ? /** @type {HTMLElement} */ (sheet) : null;
    }
    return /** @type {HTMLElement | null} */ ([...document.querySelectorAll("form.resend")].find((el) => el.textContent?.includes("link valid for")) ?? null);
  }

  /** @param {HTMLElement} band */
  const sendOf = (band) => /** @type {HTMLButtonElement | null} */ (
    [...(band.closest(".p-sheet-layer") ?? band).querySelectorAll("button")].find((el) => el.textContent?.trim() === "send it") ?? null);

  /** @typedef {{ calls: { method: string, path: string, body: any }[] }} Api */
  const sends = (/** @type {Api} */ api) => api.calls.filter((call) => call.method === "POST" && /\/setup-link$/u.test(call.path));
  const stepUps = (/** @type {Api} */ api) => api.calls.filter((call) => call.method === "POST" && call.path === "/api/auth/step-up/start");

  for (const phone of [false, true]) {
    const dialect = phone ? "phone" : "desk";

    it(`${dialect}: with no password, a refused send closes the band and clears the proof`, async () => {
      const { api, turn } = await mountAdmin({ phone, hasPassword: false, intent: "setup_link_issue", draft: returnedForEmma });
      const band = openBand(phone);
      expect(band, "the band for Emma is open on the return").not.toBeNull();
      expect(band?.querySelector('input[type="password"]') ?? null, "no password is asked of an OIDC-only administrator").toBeNull();
      sendOf(/** @type {HTMLElement} */ (band))?.click();
      await turn();
      expect(sends(api), "the proven press sent its request").toHaveLength(1);
      expect(sends(api)[0].body, "the proven request carries no password").not.toHaveProperty("currentPassword");

      expect(openBand(phone), "the refusal closes the band").toBeNull();
      expect(document.body.textContent, "nobody without a password is told it was the wrong password").not.toContain(WRONG_PASSWORD);
      /* The phone says the refusal in the wake, which the root layout draws; the desk keeps it on the card. */
      if (!phone) expect(document.body.textContent, "the refusal's own words stay on the card").toContain(GONE_WORDS);

      /* The proof is spent: opening the band again asks the provider afresh, it does not reopen on the old proof. */
      const before = stepUps(api).length;
      const opener = phone
        ? [...document.querySelectorAll("button")].find((el) => /setup link/iu.test(el.textContent ?? "") || /setup link/iu.test(el.getAttribute("aria-label") ?? ""))
        : document.querySelector('button[aria-label="send a new setup link to Emma Harlow"]');
      if (opener) {
        /** @type {HTMLElement} */ (opener).click();
        await turn();
        expect(stepUps(api).length, "opening it again starts a fresh step-up").toBeGreaterThan(before);
        expect(sends(api), "and sends no second request").toHaveLength(1);
      }
    });

    it(`${dialect}: with no password, a recent-authentication refusal never says it was the wrong password`, async () => {
      const { api, turn } = await mountAdmin({
        phone, hasPassword: false, intent: "setup_link_issue", draft: returnedForEmma,
        overrides: { [SETUP_LINK]: () => jsonResponse({ error: { code: "recent_authentication_required", message: "Confirm it is you before making this change" } }, 403) },
      });
      const band = openBand(phone);
      expect(band, "the band for Emma is open on the return").not.toBeNull();
      sendOf(/** @type {HTMLElement} */ (band))?.click();
      await turn();
      expect(sends(api)).toHaveLength(1);
      expect(document.body.textContent, "no password was ever asked for, so none can be wrong").not.toContain(WRONG_PASSWORD);
    });

    it(`${dialect}: with a password, a refused send keeps the band open with what was typed`, async () => {
      const { api, turn } = await mountAdmin({ phone, hasPassword: true, intent: "setup_link_issue", draft: returnedForEmma });
      const band = openBand(phone);
      expect(band, "the band for Emma is open").not.toBeNull();
      const field = /** @type {HTMLInputElement} */ (band?.querySelector('input[type="password"]'));
      expect(field, "the password field is there").not.toBeNull();
      field.value = "the-administrators-own";
      field.dispatchEvent(new Event("input", { bubbles: true }));
      await turn();
      sendOf(/** @type {HTMLElement} */ (band))?.click();
      await turn();
      expect(sends(api)).toHaveLength(1);
      const still = openBand(phone);
      expect(still, "the band stays open").not.toBeNull();
      expect(/** @type {HTMLInputElement} */ (still?.querySelector('input[type="password"]')).value, "what was typed is kept").toBe("the-administrators-own");
    });
  }

  it("desk: with no password and no live proof, a press on the Retry starts a step-up instead of sending", async () => {
    /* The Retry under a failed create-and-send is the one send the page can
       reach with no proof in hand: the create spent it. */
    const { api, turn } = await mountAdmin({
      phone: false, hasPassword: false, intent: "local_user_create",
      draft: { local: { email: "newcomer@harlow.example", displayName: "New Comer", expiresInDays: 7 } },
      overrides: {
        "POST /api/admin/users": () => ({ user: { id: "u-new" }, sentTo: "newcomer@harlow.example", expiresAt: "2026-12-01T09:00:00.000Z", sendError: "smtp_unavailable" }),
      },
    });
    const create = /** @type {HTMLFormElement | null} */ (document.querySelector("form.localuser:not(.resend)"));
    create?.requestSubmit();
    await turn();
    const retry = /** @type {HTMLButtonElement | null} */ (document.querySelector("button.retry"));
    expect(retry, "the create went out and its send failed, so Retry is offered").not.toBeNull();
    const before = stepUps(api).length;
    retry?.click();
    await turn();
    expect(sends(api), "no setup-link request goes out without a proof").toHaveLength(0);
    expect(stepUps(api).length, "the press starts a step-up").toBeGreaterThan(before);
  });
});
