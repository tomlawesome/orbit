// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { fixtureApi } from "../support/fixture-api.mjs";
import { createPageLoader, runtime } from "../support/svelte-page.mjs";
import { holds, nextTurn, until } from "../../scripts/test-wait.mjs";

/*
 * #1990 (H/W-R2): the phone's copy of the Inbox relay line follows the relay's
 * real state, as the desk's does (inbox-relay-address-copy.test.mjs): the tone
 * is read from `data-tone` ("on", "warm" or "quiet") on the state line, the
 * words from its text. `on` keeps the green `.ok` words with "connected · "
 * stripped; `warm` and `quiet` carry the shape's own status in no `.ok`
 * words; "last caught" shows in every tone. The relay is answered by the
 * fixtures API's mail-relay route; the page is mounted as /inbox draws it.
 */

const PAGE = "routes/inbox/+page.svelte";
const ADDRESS = "ada.k3x9@relay.example.test";

describe("the phone's inbox relay line (#1990 H/W-R2)", () => {
  const loader = createPageLoader("pocket-inbox-relay-1990", {
    stub: (file) => /\/lib\/(Chrome|pocket\/Sky)\.svelte$/.test(file),
    page: { url: "http://localhost/inbox" },
  });
  beforeAll(() => loader.setup(PAGE));
  afterAll(() => loader.teardown());
  afterEach(() => { loader.unmount(); vi.unstubAllGlobals(); });

  /** @param {{ down?: boolean, address?: string, listening?: string, ingest?: string }} relay */
  async function mountWith(relay) {
    const api = fixtureApi({
      "GET /api/settings/mail-relay": () => (relay.down
        ? new Response(JSON.stringify({ error: { message: "down" } }), { status: 500 })
        : { relay: { address: relay.address ?? ADDRESS, listening: relay.listening ?? "connected · listening", ingest: relay.ingest ?? "on" } }),
    });
    vi.stubGlobal("fetch", api.fetch);
    vi.stubGlobal("matchMedia", (/** @type {string} */ query) => ({
      matches: true, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    }));
    await loader.mount(PAGE);
    const { flushSync } = await runtime();
    await until("the phone's relay line to stand", holds(() => expect(document.querySelector(".pk-inbox .pki-relay-line")).not.toBeNull()));
    await nextTurn();
    flushSync();
  }
  const text = (/** @type {Element | null | undefined} */ el) => (el?.textContent ?? "").replace(/\s+/gu, " ").trim();
  const closedState = () => document.querySelector(".pk-inbox .pki-relay-line .pki-state");
  const drawerLine = () => document.querySelector(".pk-inbox .pki-relaycard [data-tone]");

  const STATES = /** @type {const} */ ([
    ["connected and listening", {}, "on", "listening"],
    ["paused", { ingest: "paused" }, "warm", "paused · not collecting"],
    ["no checked sending address", { listening: "no checked sending address" }, "warm", "no checked sending address"],
    ["no mailbox", { address: "no address yet", listening: "not listening" }, "quiet", "not listening"],
    ["could not be read", { down: true }, "quiet", "Orbit couldn't read your relay"],
  ]);

  it.each(STATES)("%s: the closed line has its tone and words, with last caught", async (_label, relay, tone, words) => {
    await mountWith(relay);
    const state = closedState();
    expect(state, "the closed line's state").not.toBeNull();
    expect(state?.getAttribute("data-tone")).toBe(tone);
    expect(text(state)).toContain(words);
    expect(text(state)).toContain("last caught");
    expect(text(state)).not.toContain("connected ·");
    expect(state?.querySelector(".ok") !== null, "the green words are the connected state's alone").toBe(tone === "on");
  });

  it.each(STATES)("%s: the drawer's line has the same tone and words", async (_label, relay, tone, words) => {
    await mountWith(relay);
    const line = drawerLine();
    expect(line, "the drawer's state line").not.toBeNull();
    expect(line?.getAttribute("data-tone")).toBe(tone);
    expect(text(line)).toContain(words);
    expect(text(line)).toContain("last caught");
    expect(line?.querySelector(".ok") !== null).toBe(tone === "on");
  });

  it("the connected line is as it was: green words 'listening' and a dot (control)", async () => {
    await mountWith({});
    const state = closedState();
    expect(text(state?.querySelector(".ok"))).toContain("listening");
    expect(state?.querySelector("i")).not.toBeNull();
  });
});
