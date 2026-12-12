// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { fixtureApi } from "../support/fixture-api.mjs";
import { createPageLoader, runtime, settle } from "../support/svelte-page.mjs";
import { holds, nextTurn, until } from "../../scripts/test-wait.mjs";
import { readHome } from "../../web/src/lib/data/workspace.js";
import { INBOX_FIXTURE } from "../../web/src/lib/data/fixtures/inbox.js";

/*
 * #2087 (owner verdict 62a): the date on a home-list suggestion row reads
 * `key date <dd Mon>` for every schedule kind, a lapsed expiry included --
 * never "renews", "ends" or "ended". Pinned on both rows: the desk's
 * CorridorRow meta line and the phone's trail (pocket.svelte, trailSub).
 * The date format and "no date, no date word" are unchanged.
 *
 * The fixtures' own today is 2026-08-13 (WORKSPACE_FIXTURE_TODAY), so the
 * dates below are future or past against it with no clock read.
 */

vi.mock("$lib/tour/watch.js", () => ({ watchTour: () => () => {} }));
vi.mock("../../web/src/routes/home/home.behaviour.js", () => ({
  mountHome: () => () => {}, mountAccount: () => () => {}, mountEmptySky: () => () => {},
}));

const DESK_HOST = `${import.meta.dirname}/support/SuggestionDrawerHost.svelte`;
const PAGE = "routes/home/+page.svelte";

/** @param {string} id @param {string} title @param {Record<string, unknown>} proposal */
const receipt = (id, title, proposal) => ({
  ...INBOX_FIXTURE.receipts[0],
  id,
  proposal: { title, provider: "Acme", costMinor: 40000, currency: "GBP", ...proposal },
});

const INBOX = {
  receipts: [
    receipt("r-renew", "Home insurance", { dueDate: "2026-10-03", scheduleKind: "renewal", recurrenceMonths: 12 }),
    receipt("r-future", "Parking permit", { dueDate: "2026-11-20", scheduleKind: "expiry" }),
    receipt("r-past", "Season ticket", { dueDate: "2026-06-20", scheduleKind: "expiry" }),
    receipt("r-undated", "Loose paper", { dueDate: null, scheduleKind: "expiry" }),
  ],
};

const CASES = [
  { name: "a renewal", title: "Home insurance", words: "key date 03 Oct" },
  { name: "an expiry with a future date", title: "Parking permit", words: "key date 20 Nov" },
  { name: "an expiry with a past date", title: "Season ticket", words: "key date 20 Jun" },
];
const OLD_WORDS = /\b(renews|ends|ended)\b/u;
const api = () => fixtureApi({ "GET /api/imap-inbox": () => structuredClone(INBOX) });

describe("the desk's suggestion row says `key date` (#2087)", () => {
  const page = createPageLoader("suggestion-key-date-2087-desk");
  beforeEach(() => {
    vi.stubEnv("ORBIT_FIXTURES", "1");
    vi.stubGlobal("fetch", api().fetch);
  });
  afterEach(() => { page.unmount(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(() => page.teardown());

  async function mountDesk() {
    const first = await readHome();
    const { target } = await page.mount(DESK_HOST, { first });
    await settle();
    /** The meta line of the suggestion row with this title. @param {string} title */
    const meta = (title) => {
      const row = [...target.querySelectorAll("a.item.suggest, div.item.suggest")].find((one) => one.textContent?.includes(title));
      expect(row, `a suggestion row titled ${title}`).toBeDefined();
      return row?.querySelector(".body span")?.textContent ?? "";
    };
    return { target, meta };
  }

  for (const { name, title, words } of CASES) {
    it(`${name} reads "${words}"`, async () => {
      const { meta } = await mountDesk();
      expect(meta(title)).toBe(`Found in 1 forwarded document · ${words} · ~£400.00`);
    });
  }

  it("a suggestion with no date shows no date word", async () => {
    const { meta } = await mountDesk();
    expect(meta("Loose paper")).toBe("Found in 1 forwarded document · ~£400.00");
  });

  it("no suggestion row says renews, ends or ended", async () => {
    const { target } = await mountDesk();
    const rows = [...target.querySelectorAll("a.item.suggest, div.item.suggest")];
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(row.querySelector(".body span")?.textContent ?? "").not.toMatch(OLD_WORDS);
  });
});

describe("the phone's suggestion trail says `key date` (#2087)", () => {
  const loader = createPageLoader("suggestion-key-date-2087-pocket", {
    stub: (file) => /\/lib\/(Chrome|pocket\/Sky|pocket\/NorthStar|flight\/Leave|flight\/Dawn|sun\/Sun|NorthStarMark)\.svelte$/.test(file),
  });
  beforeAll(() => loader.setup(PAGE));
  afterAll(() => loader.teardown());
  afterEach(() => { loader.unmount(); vi.unstubAllGlobals(); });

  async function mountPhone() {
    vi.stubGlobal("fetch", api().fetch);
    /* the phone: everything but the desk's width query matches */
    vi.stubGlobal("matchMedia", (/** @type {string} */ query) => ({
      matches: !query.includes("840"), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    }));
    await loader.mount(PAGE, { data: { view: null, fixtures: true } }, { url: "http://localhost/home" });
    const { flushSync } = await runtime();
    await until("the signals to be drawn", holds(() => expect(document.querySelector(".pocket .pk-signals [data-row]")).not.toBeNull()));
    await nextTurn();
    flushSync();
    const rows = () => [...document.querySelectorAll(".pocket .pk-signals [data-row]")];
    /** The trail of the signals row with this title. @param {string} title */
    const trail = (title) => {
      const row = rows().find((one) => one.textContent?.includes(title));
      expect(row, `a signals row titled ${title}`).toBeDefined();
      return (row?.querySelector(".trail small")?.textContent ?? "").trim();
    };
    return { rows, trail };
  }

  for (const { name, title, words } of CASES) {
    it(`${name} reads "${words}"`, async () => {
      const { trail } = await mountPhone();
      expect(trail(title)).toBe(words);
    });
  }

  it("a suggestion with no date shows no date word", async () => {
    const { rows, trail } = await mountPhone();
    expect(trail("Loose paper")).toBe("");
    expect(rows().find((one) => one.textContent?.includes("Loose paper"))?.textContent).not.toContain("key date");
  });

  it("no suggestion row says renews, ends or ended", async () => {
    const { rows } = await mountPhone();
    expect(rows().length).toBeGreaterThanOrEqual(4);
    for (const row of rows()) expect(row.querySelector(".trail small")?.textContent ?? "").not.toMatch(OLD_WORDS);
  });
});
