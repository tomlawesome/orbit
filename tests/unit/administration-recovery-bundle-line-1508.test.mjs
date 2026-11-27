// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { fixtureApi } from "../support/fixture-api.mjs";
import { createPageLoader, runtime } from "../support/svelte-page.mjs";
import { SESSION_FIXTURE } from "../../web/src/lib/data/fixtures/workspace.js";
import { FLOOR, readPocketSources, tapFloorProblems, tokensOf } from "./pocket-tap-floor-lib.mjs";

/*
 * #1508 (ruling: note 72833): the "No recovery bundle exported" card is one
 * amber line at the top of the administration screen, dismissible by any
 * administrator until the next completed key rotation. Mounted in happy-dom
 * over the real +page.svelte, which draws the desk layout and the phone's
 * pocket.svelte together (CSS chooses), with the routes answering as the
 * ruling's §3 says they will:
 *
 *   GET /api/admin/recovery-bundle -> { recoveryBundle: { exported, exportedAt, rotationCompletedAt } }
 *   GET /api/auth/session          -> user.recoveryBundleWarningDismissedAt (ISO)
 *   PUT /api/preferences           -> the dismissal, in the body
 *
 * The line is drawn when
 *   !exported && !(dismissedAt && (rotationCompletedAt === null || dismissedAt > rotationCompletedAt))
 *
 * What is NOT here: the ruling's §6 case 9 (a browser test on each layout) is
 * the rig's work and is not written; case 8 names tests/unit/error-wording-1384.test.mjs,
 * which is not in this tree.
 */

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));

const PAGE = "routes/administration/+page.svelte";
const GUIDE = "https://github.com/tomlawesome/orbit/blob/main/docs/administrator-operations.md#exporting-a-recovery-bundle";
const HEADING = "No recovery bundle exported";
const ONE_LINE = "Without one, a lost encryption key takes every document and every encrypted detail with it, for good.";
const ARMED_WORDS = "dismiss until the next key rotation";

const ROTATED_AT = "2026-10-20T08:30:00.000Z";
const BEFORE_ROTATION = "2026-10-19T08:30:00.000Z";
const AFTER_ROTATION = "2026-10-21T08:30:00.000Z";

describe("the recovery-bundle line, desk and phone, mounted (#1508)", () => {
  const loader = createPageLoader("admin-bundle-line-1508", {
    stub: (file) => /\/lib\/Chrome\.svelte$/.test(file),
  });
  beforeAll(() => loader.setup(PAGE));
  afterAll(() => loader.teardown());
  afterEach(() => { loader.unmount(); vi.unstubAllGlobals(); });

  /**
   * @param {{
   *   status?: { exported: boolean, exportedAt: string | null, rotationCompletedAt: string | null },
   *   dismissedAt?: string,
   *   overrides?: Parameters<typeof fixtureApi>[0],
   * }} [options]
   */
  async function mountAdmin({ status = { exported: false, exportedAt: null, rotationCompletedAt: null }, dismissedAt, overrides = {} } = {}) {
    const api = fixtureApi({
      "GET /api/admin/recovery-bundle": () => ({ recoveryBundle: status }),
      "GET /api/auth/session": () => ({
        ...structuredClone(SESSION_FIXTURE),
        user: { ...SESSION_FIXTURE.user, ...(dismissedAt === undefined ? {} : { recoveryBundleWarningDismissedAt: dismissedAt }) },
      }),
      "PUT /api/preferences": () => ({ ok: true }),
      ...overrides,
    });
    vi.stubGlobal("fetch", api.fetch);
    vi.stubGlobal("matchMedia", (/** @type {string} */ query) => ({
      matches: true, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    }));
    await loader.mount(PAGE, { data: { fixtures: true } });
    const { flushSync } = await runtime();
    const settle = async () => { await new Promise((done) => setTimeout(done, 0)); flushSync(); };
    await vi.waitFor(() => expect(document.querySelector(".page #people")).not.toBeNull());
    await vi.waitFor(() => expect(document.querySelector(".ad-pocket [data-ad=people] .p-row")).not.toBeNull());
    await settle();
    await settle();
    const saves = () => api.calls.filter((call) => call.method === "PUT" && call.path === "/api/preferences");
    return { api, settle, saves };
  }

  const $ = (/** @type {string} */ selector, /** @type {ParentNode} */ scope = document) =>
    /** @type {HTMLElement | null} */ (scope.querySelector(selector));
  const $$ = (/** @type {string} */ selector, /** @type {ParentNode} */ scope = document) =>
    /** @type {HTMLElement[]} */ ([...scope.querySelectorAll(selector)]);
  const text = (/** @type {Element | null} */ el) => (el?.textContent ?? "").replace(/\s+/gu, " ").trim();

  /** The desk's line, if drawn. */
  const deskLine = () => $(".page .warncard");
  /** The desk's line, or a failure that says there is none. */
  const needDeskLine = () => {
    const line = deskLine();
    if (!line) throw new Error("the desk draws no .warncard");
    return line;
  };
  /** The desk grid's own cards, in order. */
  const deskGrid = () => [...($(".page .grid")?.children ?? [])];
  /** The phone's alert cards, in order. */
  const phoneAlerts = () => $$("[data-ad=alerts] > .ad-alert");
  /** The phone's bundle alert, if drawn. */
  const phoneBundle = () => phoneAlerts().find((one) => text($(".ad-alert-head", one)).includes(HEADING)) ?? null;
  /** Whether either layout draws the line: the desk by its heading, wherever the build puts it, the phone by its alert. */
  const drawn = () => ({ desk: $$(".page h2").some((one) => text(one) === HEADING), phone: phoneBundle() !== null });

  const click = (/** @type {HTMLElement | null} */ el) => { if (!el) throw new Error("no such control"); el.click(); };
  const deskDismiss = () => $$("button", needDeskLine()).find((one) => /^dismiss/u.test(text(one))) ?? null;
  /** The phone sheet for the bundle alert, opened. */
  async function openPhoneSheet(/** @type {() => Promise<void>} */ settle) {
    click($$("button", /** @type {HTMLElement} */ (phoneBundle())).find((one) => text(one) === "what to do") ?? null);
    await settle();
    const sheet = $$('[role="dialog"]').find((one) => text(one).includes(HEADING));
    expect(sheet, "the sheet titled for the bundle").toBeDefined();
    return /** @type {HTMLElement} */ (sheet);
  }
  /** The phone's ArmButton for the dismissal: its resting and armed words. */
  const phoneArm = (/** @type {HTMLElement} */ sheet) =>
    $$("button.arm", sheet).find((one) => text($(".rest", one)) === "dismiss") ?? null;

  describe("whether the line is drawn (§3, §6 cases 1 and 4)", () => {
    /** @type {Array<[string, { exported: boolean, exportedAt: string | null, rotationCompletedAt: string | null }, string | undefined, boolean]>} */
    const CASES = [
      ["exported, never rotated", { exported: true, exportedAt: "2026-09-11T12:00:00.000Z", rotationCompletedAt: null }, undefined, false],
      ["exported, with a dismissal that does not matter", { exported: true, exportedAt: "2026-10-22T12:00:00.000Z", rotationCompletedAt: ROTATED_AT }, AFTER_ROTATION, false],
      ["not exported, never dismissed, never rotated", { exported: false, exportedAt: null, rotationCompletedAt: null }, undefined, true],
      ["not exported, never dismissed, rotated", { exported: false, exportedAt: null, rotationCompletedAt: ROTATED_AT }, undefined, true],
      ["dismissed after the last rotation", { exported: false, exportedAt: null, rotationCompletedAt: ROTATED_AT }, AFTER_ROTATION, false],
      ["dismissed, and no rotation has ever completed", { exported: false, exportedAt: null, rotationCompletedAt: null }, BEFORE_ROTATION, false],
      ["dismissed before the last rotation", { exported: false, exportedAt: null, rotationCompletedAt: ROTATED_AT }, BEFORE_ROTATION, true],
      ["dismissed at the very instant of the last rotation (not after it)", { exported: false, exportedAt: null, rotationCompletedAt: ROTATED_AT }, ROTATED_AT, true],
    ];

    it.each(CASES)("%s", async (_label, status, dismissedAt, shown) => {
      await mountAdmin({ status, dismissedAt });
      expect(drawn(), "desk and phone agree, and say whether it is drawn").toEqual({ desk: shown, phone: shown });
      if (!shown) {
        expect(text($(".page"))).not.toContain(HEADING);
        expect(phoneAlerts().map((one) => text($(".ad-alert-head", one)))).not.toContain(HEADING);
      }
    });
  });

  describe("the desk line (§2, §6 case 2)", () => {
    it("is the first element of the grid, in classes card wide warncard, with the heading, the one sentence, the guide link and a dismiss button", async () => {
      await mountAdmin();
      expect(deskLine(), "a .warncard on the desk").not.toBeNull();
      const first = deskGrid()[0];
      expect(first, "the first child of .grid").toBe(deskLine());
      for (const name of ["card", "wide", "warncard"]) expect(first.classList.contains(name), name).toBe(true);
      expect(text($("h2", first))).toBe(HEADING);
      expect(text($(".warnhead h2", first))).toBe(HEADING);
      expect(text($("p", first))).toBe(ONE_LINE);
      const link = /** @type {HTMLAnchorElement} */ ($("a", first));
      expect(link.getAttribute("href")).toBe(GUIDE);
      expect(text(link)).toBe("how to export one →");
      /* opens the way the install-guide link beside it does: a new tab, no opener */
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toContain("noopener");
      expect($$("button", first).map(text)).toEqual(["dismiss"]);
    });

    it("keeps the danger line's markup: the triangle, the heading, then the acts on the heading line, link before button", async () => {
      await mountAdmin();
      const head = /** @type {HTMLElement} */ ($(".warncard .warnhead"));
      expect(head, ".warnhead inside .warncard").not.toBeNull();
      const kinds = [...head.children].map((child) => child.localName + (child.classList.contains("spacer") ? ".spacer" : ""));
      expect(kinds).toEqual(["svg", "h2", "span.spacer", "a", "button"]);
    });

    it("says nothing else: no code element in the line and no script name anywhere on the desk", async () => {
      await mountAdmin();
      expect($$("code", needDeskLine())).toHaveLength(0);
      expect(text($(".page"))).not.toContain("scripts/backup.sh");
      expect(text($(".page"))).not.toContain("scripts/export-recovery-bundle.sh");
    });

    it("has replaced the old card: nothing in the .rotation family says it, and none of its long wording is left", async () => {
      await mountAdmin();
      const old = $$(".page .card.rotation").filter((one) => text(one).includes(HEADING));
      expect(old).toHaveLength(0);
      const page = text($(".page"));
      expect(page).not.toContain("every stored address");
      expect(page).not.toContain("never both together");
      expect(page).not.toContain("can no longer recover the current one");
    });
  });

  describe("dismissing on the desk (§3, §6 case 3)", () => {
    it("takes two taps: the first only changes the words, the second saves the time and removes the line", async () => {
      const { settle, saves } = await mountAdmin();
      click(deskDismiss());
      await settle();
      expect(text(deskDismiss())).toBe(ARMED_WORDS);
      expect(deskLine(), "still drawn after one tap").not.toBeNull();
      expect(saves(), "no preference call after one tap").toHaveLength(0);

      const before = Date.now();
      click(deskDismiss());
      await vi.waitFor(() => expect(saves()).toHaveLength(1));
      const after = Date.now();
      const sent = saves()[0].body.recoveryBundleWarningDismissedAt;
      expect(typeof sent).toBe("string");
      expect(new Date(sent).toISOString()).toBe(sent);
      expect(Date.parse(sent)).toBeGreaterThanOrEqual(before - 1000);
      expect(Date.parse(sent)).toBeLessThanOrEqual(after + 1000);
      await vi.waitFor(() => expect(deskLine()).toBeNull());
      expect(drawn(), "gone from both layouts, with no reload").toEqual({ desk: false, phone: false });
    });

    it("falls back to 'dismiss' when anything else is pressed first: Escape, and nothing is saved", async () => {
      const { settle, saves } = await mountAdmin();
      click(deskDismiss());
      await settle();
      expect(text(deskDismiss())).toBe(ARMED_WORDS);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await settle();
      expect(text(deskDismiss())).toBe("dismiss");
      click(deskDismiss());
      await settle();
      expect(text(deskDismiss()), "the tap after the fall-back arms again, it does not fire").toBe(ARMED_WORDS);
      expect(saves()).toHaveLength(0);
      expect(deskLine()).not.toBeNull();
    });
  });

  describe("the phone's alert and its sheet (§4, §6 case 6)", () => {
    it("is the first alert, wears the warm class, and says the desk's one sentence", async () => {
      await mountAdmin();
      const first = phoneAlerts()[0];
      expect(first, "the first child of [data-ad=alerts]").toBe(phoneBundle());
      expect(first.classList.contains("warm")).toBe(true);
      expect(text($(".ad-alert-head", first))).toBe(HEADING);
      expect(text($(".ad-alert-say", first))).toBe(ONE_LINE);
    });

    it("stands ahead of rotation, locked and damaged, and only it is warm", async () => {
      await mountAdmin({
        overrides: {
          "GET /api/admin/documents/rotation": () => ({ rotation: { inProgress: true, startedAt: "2026-10-12T12:00:00.000Z", secondKeyLoaded: true } }),
          "GET /api/admin/documents/health": () => ({ health: { metadata: {
            locked: true, lockedItems: 3, lockedReceipts: 1, damagedValues: 2, damagedItems: 1, damagedReceipts: 1, damagedDocuments: 0 } } }),
        },
      });
      const alerts = phoneAlerts();
      expect(alerts.map((one) => text($(".ad-alert-head", one)))).toEqual([
        HEADING, "Key rotation in progress", "Encrypted details are locked", "Damaged encrypted details",
      ]);
      expect(alerts.map((one) => one.classList.contains("warm"))).toEqual([true, false, false, false]);
    });

    it("opens a sheet with the one line, the two commands, the custody sentence, the guide link and an arm button, in that order", async () => {
      const { settle } = await mountAdmin();
      const sheet = await openPhoneSheet(settle);
      const paragraphs = $$("p", sheet).map(text);
      const at = (/** @type {string} */ words) => paragraphs.findIndex((one) => one.includes(words));
      expect(at(ONE_LINE), "the one line").toBeGreaterThanOrEqual(0);
      expect(at("Making one takes two commands, run on the server:")).toBeGreaterThan(at(ONE_LINE));
      expect(at("Keep the bundle file and its passphrase apart.")).toBeGreaterThan(at("Making one takes two commands"));

      const commands = $$("code", sheet).map(text);
      expect(commands).toEqual(["bash scripts/backup.sh", "bash scripts/export-recovery-bundle.sh <backup.tar>"]);

      const link = $$("a", sheet).find((one) => text(one) === "Exporting a recovery bundle, in the administrator guide");
      expect(link, "the guide link").toBeDefined();
      expect(link?.getAttribute("href")).toBe(GUIDE);

      const arm = phoneArm(sheet);
      expect(arm, "the arm button reading dismiss").not.toBeNull();
      expect(text($(".set", /** @type {HTMLElement} */ (arm)))).toBe(ARMED_WORDS);

      /** @type {Element[]} */
      const inOrder = [
        /** @type {Element} */ ($$("p", sheet).find((one) => text(one).includes(ONE_LINE))),
        /** @type {Element} */ ($$("p", sheet).find((one) => text(one).includes("Making one takes two commands"))),
        /** @type {Element} */ ($$("code", sheet)[0]),
        /** @type {Element} */ ($$("code", sheet)[1]),
        /** @type {Element} */ ($$("p", sheet).find((one) => text(one).includes("Keep the bundle file and its passphrase apart."))),
        /** @type {Element} */ (link),
        /** @type {Element} */ (arm),
      ];
      for (let i = 1; i < inOrder.length; i += 1) {
        expect(inOrder[i - 1].compareDocumentPosition(inOrder[i]) & Node.DOCUMENT_POSITION_FOLLOWING, `element ${i} follows element ${i - 1}`).toBeTruthy();
      }
    });

    it("arms on the first tap, then saves the same preference and hides the alert on the second", async () => {
      const { settle, saves } = await mountAdmin();
      const sheet = await openPhoneSheet(settle);
      click(phoneArm(sheet));
      await settle();
      expect(/** @type {HTMLElement} */ (phoneArm(sheet)).classList.contains("armed")).toBe(true);
      expect(saves(), "no preference call after one tap").toHaveLength(0);
      expect(phoneBundle()).not.toBeNull();

      const before = Date.now();
      click(phoneArm(sheet));
      await vi.waitFor(() => expect(saves()).toHaveLength(1));
      const after = Date.now();
      const sent = saves()[0].body.recoveryBundleWarningDismissedAt;
      expect(new Date(sent).toISOString()).toBe(sent);
      expect(Date.parse(sent)).toBeGreaterThanOrEqual(before - 1000);
      expect(Date.parse(sent)).toBeLessThanOrEqual(after + 1000);
      await vi.waitFor(() => expect(phoneBundle()).toBeNull());
      expect(drawn(), "hidden on both layouts").toEqual({ desk: false, phone: false });
    });
  });

  describe("the grid's order (§6 case 7)", () => {
    const ROTATION = { "GET /api/admin/documents/rotation": () => ({ rotation: { inProgress: true, startedAt: "2026-10-12T12:00:00.000Z", secondKeyLoaded: true } }) };
    const rotationCard = (/** @type {Element | undefined} */ el) => text($("h2", /** @type {HTMLElement} */ (el))) === "Document key rotation in progress";

    it("keeps an open rotation's card second when the line is drawn", async () => {
      await mountAdmin({ overrides: ROTATION });
      expect(deskLine(), "a .warncard on the desk").not.toBeNull();
      const grid = deskGrid();
      expect(grid[0]).toBe(deskLine());
      expect(rotationCard(grid[1])).toBe(true);
    });

    it("keeps it first when the line is not", async () => {
      await mountAdmin({ overrides: ROTATION, status: { exported: true, exportedAt: "2026-10-21T12:00:00.000Z", rotationCompletedAt: null } });
      expect(rotationCard(deskGrid()[0])).toBe(true);
    });
  });
});

describe("the dismiss control keeps the phone's 44px floor (§4; ADR-0039 §6)", () => {
  /* The phone's dismiss is an ArmButton, whose pill is `.p-pill`; the static read
     of the pocket's CSS and markup (pocket-tap-floor-lib.mjs) is what says a
     tappable thing there cannot be under 44px. The geometry run is the proof. */
  const sources = readPocketSources();

  it("dismisses with the kit's ArmButton, in the sheet's bundle branch", () => {
    const pocket = /** @type {string} */ (sources.find((one) => one.path === "routes/administration/pocket.svelte")?.text);
    const branch = pocket.slice(pocket.indexOf('reading?.id === "bundle"'), pocket.indexOf("</Sheet>", pocket.indexOf('reading?.id === "bundle"')));
    expect(branch).toMatch(/<ArmButton\b[^>]*label="dismiss"/u);
    expect(branch.replace(/\s+/gu, " ")).toContain(`armedLabel="${ARMED_WORDS}"`);
  });

  it("has a pill whose rule gives it the floor, from the one token", () => {
    expect(tokensOf(sources).get("--p-hit")).toBe(`${FLOOR}px`);
    const kit = /** @type {string} */ (sources.find((one) => one.path === "lib/pocket/kit.css")?.text);
    expect(kit).toMatch(/\.p-pill\{[^}]*min-height:var\(--p-hit\)/u);
    expect(kit).toMatch(/\.p-pill\{[^}]*min-width:var\(--p-hit\)/u);
    const arm = /** @type {string} */ (sources.find((one) => one.path === "lib/pocket/ArmButton.svelte")?.text);
    expect(arm).toContain('class="p-pill arm');
  });

  it("leaves the whole pocket, the new sheet's controls included, with no tap-floor finding", () => {
    const problems = tapFloorProblems(sources);
    expect(problems, problems.join("\n")).toEqual([]);
  });
});

/*
 * #1508, second round (review note 1508-review, item 2): the line speaks to a
 * screen reader and keeps focus. Read from the sources as text, the way the
 * tap-floor reads above do, and kept loose: any wiring that puts the armed
 * step into a live region, names the desk's button for what it dismisses, and
 * moves focus to a following heading on dismissal passes. Variable and
 * function names are not pinned. The shape to expect for the announcement is
 * settings/pocket.svelte's: an arm-change handler (`onarm`) sets state, and a
 * `role="status"` line reads it out.
 */
describe("the line's announcements and focus, read from the sources (#1508 second round)", () => {
  const read = (/** @type {string} */ name) =>
    readFileSync(fileURLToPath(new URL(`../../web/src/routes/administration/${name}`, import.meta.url)), "utf8");
  const desk = read("+page.svelte");
  const pocket = read("pocket.svelte");

  /** The text of every live region in some markup: role="status", aria-live, or an output element. */
  const liveRegions = (/** @type {string} */ markup) => [
    ...[...markup.matchAll(/<(?!button\b)([a-z][\w-]*)\b[^>]*?(?:\brole=["']status["']|\baria-live=)[^>]*>([\s\S]*?)<\/\1>/g)].map((m) => m[2]),
    ...[...markup.matchAll(/<output\b[^>]*>([\s\S]*?)<\/output>/g)].map((m) => m[1]),
  ];
  /** A live region that reads out the arm: it holds an expression, or says the armed words. */
  const readsOutTheArm = (/** @type {string} */ inner) => /\{|dismiss|again|press|arm/iu.test(inner);
  /** From a definition's start to the end of that function: the next line that closes at two spaces of indent. */
  const bodyAt = (/** @type {string} */ src, /** @type {number} */ start) => {
    const end = src.indexOf("\n  }", start);
    return src.slice(start, end === -1 ? start + 800 : end + 4);
  };
  /** Whether a snippet calls `.focus(` itself or calls a function of the same file that does. */
  const focuses = (/** @type {string} */ src, /** @type {string} */ snippet) => {
    if (/\.focus\(/u.test(snippet)) return true;
    for (const [, name] of snippet.matchAll(/\b([A-Za-z_$][\w$]*)\(/gu)) {
      const escaped = name.replace(/\$/gu, "\\$");
      const at = src.search(new RegExp(`(?:function\\s+${escaped}\\b|(?:const|let)\\s+${escaped}\\s*=)`, "u"));
      if (at !== -1 && /\.focus\(/u.test(bodyAt(src, at))) return true;
    }
    return false;
  };

  const lineStart = desk.indexOf("{#if bundleLineShown(view)}");
  const deskBlock = desk.slice(lineStart, desk.indexOf("{#if view.failed.rotation}", lineStart));
  const sheetStart = pocket.indexOf('reading?.id === "bundle"');
  const sheetBlock = pocket.slice(sheetStart, pocket.indexOf("</Sheet>", sheetStart));
  const deskButton = (() => {
    const tap = desk.indexOf("bundleArm.tap(");
    return desk.slice(desk.lastIndexOf("<button", tap), desk.indexOf("</button>", tap) + "</button>".length);
  })();

  it("finds the line on the desk and the bundle branch of the phone's sheet", () => {
    expect(lineStart, "the desk's {#if bundleLineShown(view)} block").toBeGreaterThanOrEqual(0);
    expect(sheetStart, "the phone sheet's bundle branch").toBeGreaterThanOrEqual(0);
    expect(deskButton).toContain("bundleArm.tap(");
  });

  it("names the desk's dismiss button for the warning it dismisses, not only 'dismiss'", () => {
    const openTag = deskButton.slice(0, deskButton.search(/[^=]>/u) + 2);
    const inner = deskButton.slice(openTag.length);
    const labelled = /aria-label\s*=\s*(?:"[^"]*recovery bundle[^"]*"|\{[^}]*recovery bundle[^}]*\})/iu.test(openTag);
    const labelledBy = /aria-labelledby\s*=/u.test(openTag);
    const hiddenText = /recovery bundle/iu.test(inner);
    expect(labelled || labelledBy || hiddenText, `an accessible name that names the recovery-bundle warning:\n${deskButton}`).toBe(true);
  });

  it("announces the armed step on the desk: a live region in the line that reads out the arm", () => {
    const regions = [...liveRegions(deskBlock), ...liveRegions(desk).filter((one) => /bundle|dismiss/iu.test(one))];
    expect(regions.some(readsOutTheArm), "a role=status or aria-live element tied to the armed dismissal").toBe(true);
  });

  it("announces the armed step on the phone: the sheet's arm button reports its arm, and a live region reads it out", () => {
    expect(sheetBlock, "an arm-change handler on the dismiss button").toMatch(/\bonarm\s*=|bind:armed\b/u);
    const regions = [...liveRegions(sheetBlock), ...liveRegions(pocket).filter((one) => /bundle|dismiss/iu.test(one))];
    expect(regions.some(readsOutTheArm), "a role=status or aria-live element tied to the armed dismissal").toBe(true);
  });

  it("moves focus on the desk when the line is dismissed, and a heading after the line can take it", () => {
    const handler = bodyAt(desk, desk.search(/(?:const|let)\s+dismissBundleLine\b|function\s+dismissBundleLine\b/u));
    expect(focuses(desk, handler + deskButton), "the dismissal calls .focus() on something").toBe(true);
    expect(desk.slice(lineStart), "a heading after the line with tabindex=\"-1\"").toMatch(/<h[1-6]\b[^>]*\btabindex=["']-1["']/u);
  });

  it("moves focus on the phone when the line is dismissed, and a heading after the alerts can take it", () => {
    const arm = sheetBlock.slice(sheetBlock.indexOf("<ArmButton"), sheetBlock.indexOf("/>", sheetBlock.indexOf("<ArmButton")) + 2);
    expect(arm, "the sheet's ArmButton").toContain("<ArmButton");
    const sharedHandler = bodyAt(desk, desk.search(/(?:const|let)\s+dismissBundleLine\b|function\s+dismissBundleLine\b/u));
    expect(focuses(pocket, arm) || focuses(desk, sharedHandler), "the dismissal calls .focus() on something").toBe(true);
    expect(pocket.slice(pocket.indexOf('data-ad="alerts"')), "a heading after the alerts with tabindex=\"-1\"").toMatch(/<h[1-6]\b[^>]*\btabindex=["']-1["']/u);
  });
});
