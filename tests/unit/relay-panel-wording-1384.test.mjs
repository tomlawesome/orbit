// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { RELAY_FIXTURE } from "../../web/src/lib/data/fixtures/relay.js";
import { createPageLoader, runtime } from "../support/svelte-page.mjs";
import { holds, nextTurn, until } from "../../scripts/test-wait.mjs";
import { SESSION_FIXTURE } from "../../web/src/lib/data/fixtures/workspace.js";
import { answerWith } from "../../web/src/lib/data/answer-with.js";

/*
 * #1384 rows 8 and 9 (ruling, note 72326), the desk's relay panel mounted for
 * real: a relay whose read failed shows "Orbit couldn't read your relay —
 * reload to try again" and never "unavailable" (assertion 9); a rotate that
 * gets no answer from either request shows ROTATE_UNKNOWN's new words, "rotate
 * not confirmed — Orbit didn't answer. reload to see your address" (assertion
 * 10, beside the #1848 W-R1 rotate tests in rotate-relay-reconciled-1810).
 */

const PANEL = "routes/settings/RelayPanel.svelte";
const loader = createPageLoader("relay-panel-wording-1384", { stub: (file) => /\/lib\/(Chrome|PageSky|pocket\/Sheet)\.svelte$/.test(file) });
beforeAll(() => loader.setup(PANEL));
afterAll(() => loader.teardown());
beforeEach(() => vi.resetModules());
afterEach(() => { loader.unmount(); vi.unstubAllGlobals(); });

const WORKSPACE = { workspace: { households: [], activeHouseholdId: null, fixtureToday: "2026-10-03" } };
const session = () => new Response(JSON.stringify(answerWith(SESSION_FIXTURE, { csrfToken: "t" })), { status: 200 });

/** @param {Record<string, unknown>} relay @param {{ admin?: boolean }} [opts] */
async function mountPanel(relay, opts = {}) {
  const props = { relay, shared: { rotated: null, sentExpires: null, checked: false, working: false }, failures: [], waiting: 0, admin: opts.admin ?? false, live: true, landing: null };
  const { flushSync } = await runtime();
  await loader.mount(PANEL, props);
  const settle = async () => { await nextTurn(); flushSync(); };
  await settle();
  return { settle };
}
const text = () => (document.body.textContent ?? "").replace(/\s+/gu, " ");
const alertText = () => document.querySelector("[role=alert]")?.textContent?.trim() ?? null;
const button = (/** @type {RegExp} */ name) => [...document.querySelectorAll("button")].find((b) => name.test((b.textContent ?? "").trim()));

describe("the relay panel when the relay could not be read (#1384 assertion 9)", () => {
  it("says Orbit couldn't read your relay, and never 'unavailable'", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      const href = String(url);
      if (href.includes("/api/auth/session")) return new Response("", { status: 503 });
      if (href.includes("/api/workspace")) return new Response(JSON.stringify(WORKSPACE), { status: 200 });
      if (href.includes("/api/imap-inbox")) return new Response(JSON.stringify({ receipts: [] }), { status: 200 });
      return new Response("{}", { status: 503 });
    }));
    const { readSettingsScreen } = await import("../../web/src/lib/data/workspace.js");
    const { relay } = await readSettingsScreen();
    expect(relay.status).toBe("relay not read");
    await mountPanel(relay);
    expect(text()).toContain("couldn't read your relay");
    expect(text()).not.toMatch(/unavailable/iu);
    expect(text()).not.toContain("could not reach");
  });
});

describe("a rotate that gets no answer (#1384 assertion 10)", () => {
  it("the panel shows ROTATE_UNKNOWN's new words when the rotate and the re-read both come back with nothing", async () => {
    let rotated = false;
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const href = String(url);
      if (href.includes("/api/auth/session")) return session();
      if (href.includes("/api/settings/mail-relay")) {
        if (init?.method === "PUT") { rotated = true; throw new TypeError("Failed to fetch"); }
        return new Response(JSON.stringify(rotated ? { relay: {} } : RELAY_FIXTURE), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }));
    const { readRelay } = await import("../../web/src/lib/data/workspace.js");
    const relay = await readRelay();
    const { settle } = await mountPanel(relay);
    button(/^rotate address$/u)?.click();
    await settle();
    button(/^tap again to rotate$/u)?.click();
    await until("the alert to show", holds(() => expect(alertText()).not.toBeNull()));
    expect(alertText()).toBe("rotate not confirmed — Orbit didn't answer. reload to see your address");
  });
});
