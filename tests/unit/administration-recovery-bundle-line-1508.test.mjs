// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { fixtureApi } from "../support/fixture-api.mjs";
import { holds, nextTurn, until } from "../../scripts/test-wait.mjs";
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
    const settle = async () => { await nextTurn(); flushSync(); };
    await until("the people section to show", holds(() => expect(document.querySelector(".page #people")).not.toBeNull()));
    await until("a pocket people row to show", holds(() => expect(document.querySelector(".ad-pocket [data-ad=people] .p-row")).not.toBeNull()));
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
  /** The words shown on an element: its text without what `.sr-only` hides from the eye. */
  const shown = (/** @type {Element | null} */ el) => {
    const copy = /** @type {Element | null} */ (el?.cloneNode(true) ?? null);
    for (const hidden of copy?.querySelectorAll(".sr-only") ?? []) hidden.remove();
    return text(copy);
  };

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
      expect($$("button", first).map(shown)).toEqual(["dismiss"]);
      /* the spoken name: the words shown, a space, then which warning (WCAG 2.5.3) */
      expect($$("button", first).map(text)).toEqual(["dismiss (recovery bundle warning)"]);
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
      expect(shown(deskDismiss())).toBe(ARMED_WORDS);
      expect(deskLine(), "still drawn after one tap").not.toBeNull();
      expect(saves(), "no preference call after one tap").toHaveLength(0);

      const before = Date.now();
      click(deskDismiss());
      await until("one preference save", holds(() => expect(saves()).toHaveLength(1)));
      const after = Date.now();
      const sent = saves()[0].body.recoveryBundleWarningDismissedAt;
      expect(typeof sent).toBe("string");
      expect(new Date(sent).toISOString()).toBe(sent);
      expect(Date.parse(sent)).toBeGreaterThanOrEqual(before - 1000);
      expect(Date.parse(sent)).toBeLessThanOrEqual(after + 1000);
      await until("the desk line to go", holds(() => expect(deskLine()).toBeNull()));
      expect(drawn(), "gone from both layouts, with no reload").toEqual({ desk: false, phone: false });
    });

    it("falls back to 'dismiss' when anything else is pressed first: Escape, and nothing is saved", async () => {
      const { settle, saves } = await mountAdmin();
      click(deskDismiss());
      await settle();
      expect(shown(deskDismiss())).toBe(ARMED_WORDS);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await settle();
      expect(shown(deskDismiss())).toBe("dismiss");
      click(deskDismiss());
      await settle();
      expect(shown(deskDismiss()), "the tap after the fall-back arms again, it does not fire").toBe(ARMED_WORDS);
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
      await until("one preference save", holds(() => expect(saves()).toHaveLength(1)));
      const after = Date.now();
      const sent = saves()[0].body.recoveryBundleWarningDismissedAt;
      expect(new Date(sent).toISOString()).toBe(sent);
      expect(Date.parse(sent)).toBeGreaterThanOrEqual(before - 1000);
      expect(Date.parse(sent)).toBeLessThanOrEqual(after + 1000);
      await until("the phone bundle line to go", holds(() => expect(phoneBundle()).toBeNull()));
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
 * tap-floor reads above do. Variable and function names are not pinned; what
 * is pinned is the behaviour, each side on its own:
 *   - armed (first press): a status line inside the warning line itself (desk)
 *     and inside the bundle branch of the phone's sheet says, in words, that
 *     pressing again dismisses the warning until the next key rotation; not
 *     armed, it says nothing (the words sit inside an {#if});
 *   - the desk button's accessible name holds the words shown on the button,
 *     in both states, and names the recovery bundle warning (WCAG 2.5.3);
 *   - dismissed, focus moves to the heading of the section that follows, on
 *     the desk and on the phone separately; on the phone the move waits until
 *     the sheet has closed.
 */
describe("the line's announcements and focus, read from the sources (#1508 second round)", () => {
  const read = (/** @type {string} */ name) =>
    readFileSync(resolve(import.meta.dirname, "../../web/src/routes/administration", name), "utf8");
  const desk = read("+page.svelte");
  const pocket = read("pocket.svelte");

  const ARMED_PHRASE = /dismiss until the next key rotation/iu;
  const saysTheArmedStep = (/** @type {string} */ text) => /\bagain\b/iu.test(text) && /until the next key rotation/iu.test(text);

  /** Every live region in some markup: role="status", aria-live, or an output element, with where it starts and its inner text. */
  const liveRegions = (/** @type {string} */ markup) => [
    ...[...markup.matchAll(/<(?!button\b)([a-z][\w-]*)\b[^>]*?(?:\brole=["']status["']|\baria-live=)[^>]*>([\s\S]*?)<\/\1>/g)]
      .map((m) => ({ at: m.index ?? 0, inner: m[2] })),
    ...[...markup.matchAll(/<output\b[^>]*>([\s\S]*?)<\/output>/g)].map((m) => ({ at: m.index ?? 0, inner: m[1] })),
  ];
  /** How many {#if blocks are still open at the end of some markup. */
  const openIfs = (/** @type {string} */ markup) => (markup.match(/\{#if\b/gu) ?? []).length - (markup.match(/\{\/if\}/gu) ?? []).length;
  /**
   * Whether a block holds a live region that says the armed step only while armed: the words sit inside an {#if}
   * in the region, or the region sits inside an {#if} that is itself inside the block (not the one the block opens with).
   * @param {string} block
   * @param {number} ownIfLength the length of an {#if ...} the block itself opens with, if any
   */
  const announcesTheArmedStepOnlyWhenArmed = (block, ownIfLength) =>
    liveRegions(block).some(({ at, inner }) => {
      const wordsInsideAnIf = [...inner.matchAll(/\{#if\b[^}]*\}([\s\S]*?)(?:\{:else|\{\/if\})/gu)].some((m) => saysTheArmedStep(m[1]));
      const regionInsideAnIf = openIfs(block.slice(ownIfLength, at)) > 0 && saysTheArmedStep(inner);
      return wordsInsideAnIf || regionInsideAnIf;
    });

  /** From a definition's start to the end of that function: the next line that closes at two spaces of indent. */
  const bodyAt = (/** @type {string} */ src, /** @type {number} */ start) => {
    const end = src.indexOf("\n  }", start);
    return src.slice(start, end === -1 ? start + 800 : end + 4);
  };
  const definitionAt = (/** @type {string} */ src, /** @type {string} */ name) => {
    const escaped = name.replace(/\$/gu, "\\$");
    return src.search(new RegExp(`(?:function\\s+${escaped}\\b|(?:const|let)\\s+${escaped}\\s*=)`, "u"));
  };
  /** The functions a snippet calls by bare name (not methods). */
  const calledIn = (/** @type {string} */ snippet) =>
    [...snippet.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\(/gu)].map((m) => m[1]).filter((name) => !["if", "for", "while", "switch", "function"].includes(name));
  /**
   * The code, from the snippet itself and through functions that `src` itself defines (up to `hops` calls deep),
   * that holds a `.focus(` call. Each entry is the text of one such snippet or function body.
   */
  const reachesFocus = (/** @type {string} */ src, /** @type {string} */ snippet, hops = 2) => {
    /** @type {string[]} */
    const found = [];
    const seen = new Set();
    const walk = (/** @type {string} */ text, /** @type {number} */ left) => {
      if (/\.focus\(/u.test(text)) found.push(text);
      if (left === 0) return;
      for (const name of calledIn(text)) {
        if (seen.has(name)) continue;
        seen.add(name);
        const at = definitionAt(src, name);
        if (at !== -1) walk(bodyAt(src, at), left - 1);
      }
    };
    walk(snippet, hops);
    return found;
  };
  /** What each `.focus(` call in some code is aimed at: the nearest getElementById / querySelector argument behind it. */
  const focusTargets = (/** @type {string} */ code) => {
    const lookups = (/** @type {string} */ text) =>
      [...text.matchAll(/(getElementById|querySelector)\(\s*(["'`])((?:(?!\2)[^\\])*)\2/gu)].map((m) => ({ kind: m[1], value: m[3] }));
    return [...code.matchAll(/(?:([A-Za-z_$][\w$]*)\s*\??|\)\s*\??)\.focus\(/gu)].map((m) => {
      const before = code.slice(0, m.index);
      if (m[1]) {
        const assigned = new RegExp(`\\b${m[1].replace(/\$/gu, "\\$")}\\s*=\\s*([^;]*);`, "u").exec(code);
        return assigned ? lookups(assigned[1]).at(-1) ?? null : null;
      }
      return lookups(before.slice(Math.max(before.lastIndexOf(";"), 0))).at(-1) ?? null;
    });
  };
  /** Whether some markup has a heading with this id and tabindex="-1" (attributes in any order). */
  const headingTakingFocus = (/** @type {string} */ markup, /** @type {string} */ id) =>
    [...markup.matchAll(/<h[1-6]\b[^>]*>/gu)].some((m) =>
      new RegExp(`\\bid=["']${id.replace(/[$()*+.?[\\\]^{|}]/gu, "\\$&")}["']`, "u").test(m[0]) && /\btabindex=["']-1["']/u.test(m[0]));
  /** The opening tag at the start of some markup: up to the first `>` outside braces and quotes. */
  const openingTag = (/** @type {string} */ markup) => {
    let depth = 0;
    /** @type {string | null} */
    let quote = null;
    for (let i = 0; i < markup.length; i += 1) {
      const c = markup[i];
      if (quote) { if (c === quote) quote = null; continue; }
      if (depth === 0 && (c === '"' || c === "'")) quote = c;
      else if (c === "{") depth += 1;
      else if (c === "}") depth -= 1;
      else if (c === ">" && depth === 0) return markup.slice(0, i + 1);
    }
    return markup;
  };
  /** An attribute's value in an opening tag: the text inside its braces, or inside its quotes. */
  const attribute = (/** @type {string} */ tag, /** @type {string} */ name) => {
    const at = tag.search(new RegExp(`\\s${name}\\s*=`, "u"));
    if (at === -1) return null;
    const start = tag.indexOf("=", at) + 1;
    const rest = tag.slice(start).trimStart();
    if (rest[0] === "{") {
      let depth = 0;
      for (let i = 0; i < rest.length; i += 1) {
        if (rest[i] === "{") depth += 1;
        else if (rest[i] === "}" && (depth -= 1) === 0) return rest.slice(1, i);
      }
      return rest.slice(1);
    }
    const quote = rest[0];
    return quote === '"' || quote === "'" ? rest.slice(1, rest.indexOf(quote, 1)) : null;
  };

  const ownIf = "{#if bundleLineShown(view)}";
  const lineStart = desk.indexOf(ownIf);
  const deskBlock = desk.slice(lineStart, desk.indexOf("{#if view.failed.rotation}", lineStart));
  const sheetStart = pocket.indexOf('reading?.id === "bundle"');
  const sheetBlock = pocket.slice(sheetStart, pocket.indexOf("</Sheet>", sheetStart));
  const deskButton = (() => {
    const tap = desk.indexOf("bundleArm.tap(");
    return desk.slice(desk.lastIndexOf("<button", tap), desk.indexOf("</button>", tap) + "</button>".length);
  })();
  const deskOpenTag = openingTag(deskButton);
  const deskInner = deskButton.slice(deskOpenTag.length, deskButton.lastIndexOf("</button>"));
  const phoneArmTag = openingTag(sheetBlock.slice(sheetBlock.indexOf("<ArmButton")));

  it("finds the line on the desk and the bundle branch of the phone's sheet", () => {
    expect(lineStart, "the desk's {#if bundleLineShown(view)} block").toBeGreaterThanOrEqual(0);
    expect(sheetStart, "the phone sheet's bundle branch").toBeGreaterThanOrEqual(0);
    expect(deskBlock, "the desk's line block runs to the dismiss button").toContain("bundleArm.tap(");
    expect(sheetBlock, "the phone's sheet bundle branch holds the dismiss button").toContain("<ArmButton");
    expect(deskButton).toContain("bundleArm.tap(");
  });

  it("names the desk's dismiss button with the words on it, in both states, and for the warning it dismisses", () => {
    const labels = attribute(deskOpenTag, "aria-label");
    expect(attribute(deskOpenTag, "aria-labelledby"), "a name taken from elsewhere cannot be checked against the words on the button").toBeNull();
    if (labels !== null) {
      /* an aria-label: every string in it (the whole value, or each literal in an expression) */
      const strings = /aria-label\s*=\s*\{/u.test(deskOpenTag)
        ? [...labels.matchAll(/(["'`])((?:(?!\1)[^\\])*)\1/gu)].map((m) => m[2])
        : [labels];
      expect(strings.length, `strings in the aria-label:\n${deskOpenTag}`).toBeGreaterThan(0);
      for (const one of strings) {
        expect(one, "the label holds the visible word").toMatch(/\bdismiss\b/iu);
        expect(one, "the label names the warning").toMatch(/recovery bundle/iu);
        /* a label for the armed state holds the armed words as shown, in that order */
        if (/key rotation/iu.test(one)) expect(one, "the armed label starts from the words shown").toMatch(ARMED_PHRASE);
      }
      expect(strings.some((one) => ARMED_PHRASE.test(one)), "a label for the armed state that holds the words shown").toBe(true);
    } else {
      /* no aria-label: the button's own text, visually hidden text included */
      const hidden = /<span\b[^>]*class=["'][^"']*(?:sr-only|visually-hidden)[^"']*["'][^>]*>[\s\S]*?<\/span>/gu;
      const visible = deskInner.replace(hidden, "");
      expect(visible, "the visible words, armed").toMatch(ARMED_PHRASE);
      expect(visible.replace(/dismiss until the next key rotation/giu, ""), "the visible word, not armed").toMatch(/\bdismiss\b/iu);
      expect(deskInner, "the button's text names the recovery bundle warning").toMatch(/recovery bundle/iu);
    }
  });

  it("announces the armed step on the desk: a status line in the line itself says press again, until the next key rotation, only while armed", () => {
    expect(announcesTheArmedStepOnlyWhenArmed(deskBlock, ownIf.length),
      "a role=status or aria-live element inside the desk's line, whose words (\"again\", \"until the next key rotation\") sit inside an {#if}").toBe(true);
  });

  it("announces the armed step on the phone: the sheet's arm button reports its arm, and a status line in the bundle branch says it only while armed", () => {
    expect(sheetBlock, "an arm-change handler on the dismiss button").toMatch(/\bonarm\s*=|bind:armed\b/u);
    expect(announcesTheArmedStepOnlyWhenArmed(sheetBlock, 0),
      "a role=status or aria-live element inside the sheet's bundle branch, whose words (\"again\", \"until the next key rotation\") sit inside an {#if}").toBe(true);
  });

  it("moves focus on the desk to a heading when the line is dismissed", () => {
    const click = attribute(deskOpenTag, "onclick");
    expect(click, "an onclick on the desk's dismiss button").not.toBeNull();
    const bodies = reachesFocus(desk, /** @type {string} */ (click));
    expect(bodies.length, "the click handler reaches a .focus() call").toBeGreaterThan(0);
    for (const body of bodies) {
      const targets = focusTargets(body);
      expect(targets.length).toBeGreaterThan(0);
      for (const target of targets) {
        expect(target, `what the .focus() call is aimed at, in:\n${body}`).not.toBeNull();
        const { kind, value } = /** @type {{ kind: string, value: string }} */ (target);
        const id = kind === "getElementById" ? value : /^#([\w-]+)$/u.exec(value)?.[1];
        if (id) {
          expect(headingTakingFocus(desk, id), `a heading with id="${id}" and tabindex="-1"`).toBe(true);
        } else {
          expect(value, "a selector that ends on a heading").toMatch(/(?:^|[\s>+~])h[1-6](?![\w-])[^\s>+~]*$/u);
          expect(body + value, "a heading taking focus needs tabindex=\"-1\"").toMatch(/setAttribute\(\s*["']tabindex["']|\.tabIndex\s*=|\[tabindex/u);
        }
      }
    }
  });

  it("moves focus on the phone to a heading when the line is dismissed, from code in pocket.svelte, after the sheet has closed", () => {
    const fire = attribute(phoneArmTag, "onfire");
    expect(fire, "an onfire on the sheet's ArmButton").not.toBeNull();
    const bodies = reachesFocus(pocket, /** @type {string} */ (fire), 3);
    expect(bodies.length, "the onfire handler reaches a .focus() call through functions defined in pocket.svelte").toBeGreaterThan(0);
    for (const body of bodies) {
      const targets = focusTargets(body);
      expect(targets.length).toBeGreaterThan(0);
      for (const target of targets) {
        expect(target, `what the .focus() call is aimed at, in:\n${body}`).not.toBeNull();
        const { kind, value } = /** @type {{ kind: string, value: string }} */ (target);
        const id = kind === "getElementById" ? value : /^#([\w-]+)$/u.exec(value)?.[1];
        expect(id, "the call is aimed at an element by id").toBeTruthy();
        expect(headingTakingFocus(pocket, /** @type {string} */ (id)), `a heading in pocket.svelte with id="${id}" and tabindex="-1"`).toBe(true);
      }
      /* the sheet closes with a history step: focus waits for it, never straight in the handler */
      const firstFocus = body.search(/\.focus\(/u);
      expect(body.slice(0, firstFocus), "the focus call comes after an awaited tick() or inside a timer").toMatch(
        /await\s+tick\(\)|\btick\(\)\s*\.then\(|\bsetTimeout\(|\brequestAnimationFrame\(/u,
      );
    }
  });
});
