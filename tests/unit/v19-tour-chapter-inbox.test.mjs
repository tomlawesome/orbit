// @vitest-environment happy-dom
import { readFileSync } from "node:fs";

import { beforeEach, describe, expect, it } from "vitest";

import inbox, { SELECTORS } from "../../web/src/lib/tour/chapters/07-inbox.js";
import { createClock } from "../../web/src/lib/tour/clock.js";
import { createFilmContext, T } from "../../web/src/lib/tour/vocabulary.js";
import { box, namesIn, playOut, setReducedMotion, tokensOf, web } from "./v19-tour-test-kit.mjs";

/*
 * #866: chapter 7 is the door from home into the relay queue. Its selectors
 * span two real screens (home's own inbox orb, and the inbox route's one
 * column), so both are pinned here — the same check
 * v19-tour-chapter-arrive.test.mjs runs for chapter 1, extended the way
 * v19-tour-chapter-add.test.mjs extends it across `/home` and `/create`.
 *
 * Since #2086 the review and reading parts are sections of the one column
 * with their own classes (`g-review`, `g-reading`), so `tokensOf` below pins
 * those tokens against the route's markup, and the "played for real" section
 * runs the chapter against a fixture shaped like the route's column.
 */

/* The inbox orb lives on home's own screen. */
const HOME_SOURCE = readFileSync(web("src/routes/home/+page.svelte"), "utf8");

/* Everything else this chapter names lives on the inbox route. */
const INBOX_SOURCE = readFileSync(web("src/routes/inbox/+page.svelte"), "utf8");

const ALL_SOURCE = `${HOME_SOURCE}\n${INBOX_SOURCE}`;

/* The pocket dialect's own screens, per chapter 7's own SELECTORS.POCKET
   comments: the account orb lives on the pocket home, the hatch's "Inbox"
   row is drawn by Row.svelte inside Hatch.svelte, an open sheet's own panel
   is Sheet.svelte's, the three lanes are the pocket inbox route's own
   `.pki-lane`s, and the one real "add to orbit" control is
   ReviewCard.svelte's ArmButton. */
const POCKET_HOME_SOURCE = readFileSync(web("src/routes/home/pocket.svelte"), "utf8");
const POCKET_HATCH_SOURCE = readFileSync(web("src/lib/pocket/Hatch.svelte"), "utf8");
const POCKET_ROW_SOURCE = readFileSync(web("src/lib/pocket/Row.svelte"), "utf8");
const POCKET_SHEET_SOURCE = readFileSync(web("src/lib/pocket/Sheet.svelte"), "utf8");
const POCKET_INBOX_SOURCE = readFileSync(web("src/routes/inbox/pocket.svelte"), "utf8");
const POCKET_REVIEWCARD_SOURCE = readFileSync(web("src/lib/pocket/ReviewCard.svelte"), "utf8");

const ALL_POCKET_SOURCE = [
  POCKET_HOME_SOURCE,
  POCKET_HATCH_SOURCE,
  POCKET_ROW_SOURCE,
  POCKET_SHEET_SOURCE,
  POCKET_INBOX_SOURCE,
  POCKET_REVIEWCARD_SOURCE,
].join("\n");

function drawHome() {
  document.body.innerHTML = `
    <a class="orb inbox-orb" href="/inbox"></a>
    <button class="orb" aria-expanded="false" title="Menu"></button>`;
  box(document.querySelector(".inbox-orb"), { x: 1160, y: 18, w: 48, h: 48 });
}

/** Shaped exactly like inbox/+page.svelte's real markup (#2086): one `.column`
 *  holding the relay, the waiting sections (`.g-review`, `.g-reading`) and
 *  `.group.filed`, a real `.receipt .actions button.yes` inside the review
 *  section. `full` draws the waiting receipt; without it the sections exist
 *  but hold nothing, same as a household with an empty queue but something
 *  already filed. */
function drawInbox({ full = true } = {}) {
  document.body.innerHTML = `
    <div class="column">
      <section class="group relay"></section>
      <div class="waiting">
        <div class="group g-review">
          ${full ? '<div class="receipt"><div class="actions"><button class="yes">Add to orbit</button></div></div>' : ""}
        </div>
        <div class="group g-reading"></div>
      </div>
      <div class="group filed"></div>
    </div>`;
  box(document.querySelector(".group.g-review"), { x: 408, y: 164, w: 466, h: 292 });
  box(document.querySelector(".group.g-reading"), { x: 408, y: 470, w: 466, h: 152 });
  box(document.querySelector(".group.filed"), { x: 408, y: 640, w: 466, h: 194 });
  if (full) box(document.querySelector(".receipt .actions button.yes"), { x: 430, y: 381, w: 108, h: 48 });
}

/** A genuinely empty inbox: no waiting sections at all (a `.column` of just
 *  the relay and Filed) — the route's own state with nothing arrived. */
function drawEmptyInbox() {
  document.body.innerHTML = `<div class="column"><section class="group relay"></section></div>`;
}

beforeEach(() => {
  document.body.innerHTML = "";
  setReducedMotion(false);
  window.innerWidth = 1280;
  window.innerHeight = 800;
});

describe("the selectors chapter 7 names", () => {
  it("every desk plain class one of them depends on exists in the real markup", () => {
    const rendered = namesIn(ALL_SOURCE);
    for (const [beat, selector] of Object.entries(SELECTORS.DESK)) {
      for (const token of tokensOf(selector)) {
        expect(
          rendered.has(token),
          `chapter 7's desk "${beat}" names "${selector}", but no real screen renders a "${token}"`,
        ).toBe(true);
      }
    }
  });

  it("every pocket plain class one of them depends on exists in the pocket dialect's own markup", () => {
    const rendered = namesIn(ALL_POCKET_SOURCE);
    for (const [beat, selector] of Object.entries(SELECTORS.POCKET)) {
      for (const token of tokensOf(selector)) {
        expect(
          rendered.has(token),
          `chapter 7's pocket "${beat}" names "${selector}", but no pocket screen renders a "${token}"`,
        ).toBe(true);
      }
    }
  });

  it("names the inbox orb the way home's own markup renders it, distinct from the account orb", () => {
    expect(SELECTORS.DESK.orb).toBe(".inbox-orb");
    expect(HOME_SOURCE).toContain("inbox-orb");
    /* the account orb chapter 11 opens has no inbox-orb class */
    expect(HOME_SOURCE).toMatch(/<button class="orb"/u);
  });

  it("names the pocket account orb the way pocket home's own markup renders it", () => {
    expect(SELECTORS.POCKET.orb).toBe("#morb");
    expect(POCKET_HOME_SOURCE).toContain('id="morb"');
  });

  it("names the real \"add to orbit\" control by its actual class", () => {
    expect(SELECTORS.DESK.add).toBe(".receipt .actions button.yes");
    expect(INBOX_SOURCE).toContain('class="yes"');
  });

  it("names the pocket's real \"add to orbit\" control by its actual class", () => {
    expect(SELECTORS.POCKET.add).toBe(".pki-lane .rv-yes");
    expect(POCKET_REVIEWCARD_SOURCE).toContain("rv-yes");
  });

  it("has no #1046 tour hook to reach for: this branch's inbox renders no .lanes at all when the queue is empty", () => {
    expect(INBOX_SOURCE).not.toContain("lanes-tourhook");
  });

  it("draws the three parts in the column (#2086): review, then reading, then Filed", () => {
    const review = INBOX_SOURCE.indexOf("<h2>For your review");
    const reading = INBOX_SOURCE.indexOf("<h2>Still reading");
    const filed = INBOX_SOURCE.indexOf('class="group filed"');
    expect(review).toBeGreaterThan(-1);
    expect(reading).toBeGreaterThan(review);
    expect(filed).toBeGreaterThan(reading);
  });
});

describe("the chapter's shape", () => {
  it("is { id, name, play }", () => {
    expect(inbox.id).toBe("inbox");
    expect(inbox.name).toBe("Inbox");
    expect(typeof inbox.play).toBe("function");
  });
});

describe("the beats, in the mockup's order", () => {
  /** Records what the chapter asks the vocabulary to do, without touching a
   *  real document — lifted from v19-tour-chapter-add.test.mjs's own. */
  function recorder() {
    const log = [];
    const control = (sel) => ({ sel, els: [], ringEls: [], round: false, pad: 0, radius: 14, rings: [], lifted: false, saved: [] });
    return {
      log,
      ctx: {
        setScreen: async (route) => log.push(["setScreen", route]),
        veil: (on) => log.push(["veil", on]),
        ctl: (spec) => {
          log.push(["ctl", spec.sel]);
          return control(spec.sel);
        },
        goto: async (c, o) => log.push(["goto", c.sel, o?.willPress ?? true]),
        press: async (c) => log.push(["press", c.sel]),
        light: (...cs) => log.push(["light", cs.map((c) => c.sel)]),
        unlight: (...cs) => log.push(["unlight", cs.map((c) => c.sel)]),
        callout: async (text, anchor, side, o) => log.push(["callout", text, anchor.sel, side, o?.mark]),
        dropCallout: () => log.push(["dropCallout"]),
        mark: async (name) => log.push(["mark", name]),
        w: async (ms) => log.push(["w", ms]),
        T,
      },
    };
  }

  it("opens on /home, veiled only once the orb is approached", async () => {
    const { log, ctx } = recorder();
    await inbox.play(ctx);
    expect(log[0]).toEqual(["setScreen", "/home"]);
    expect(log[1]).toEqual(["veil", false]);
    const veilTrue = log.findIndex(([word, on]) => word === "veil" && on === true);
    const gotoOrb = log.findIndex(([word, sel]) => word === "goto" && sel === SELECTORS.DESK.orb);
    expect(veilTrue).toBeGreaterThan(-1);
    expect(veilTrue).toBeLessThan(gotoOrb);
  });

  it("says what the orb is for, presses it, and only then opens /inbox", async () => {
    const { log, ctx } = recorder();
    await inbox.play(ctx);
    const said = log.find(([word]) => word === "callout");
    expect(said).toEqual([
      "callout",
      "Mail lands here first — filed, waiting for review, or still being read.",
      SELECTORS.DESK.orb,
      "left",
      "inbox-orb",
    ]);
    const pressOrb = log.findIndex(([word, sel]) => word === "press" && sel === SELECTORS.DESK.orb);
    const setInbox = log.findIndex(([word, route]) => word === "setScreen" && route === "/inbox");
    expect(pressOrb).toBeGreaterThan(-1);
    expect(setInbox).toBeGreaterThan(pressOrb);
  });

  it("never lowers the veil again once it opens on the orb", async () => {
    const { log, ctx } = recorder();
    await inbox.play(ctx);
    const veilTrue = log.findIndex(([word, on]) => word === "veil" && on === true);
    const veilFalseAfter = log
      .slice(veilTrue + 1)
      .some(([word, on]) => word === "veil" && on === false);
    expect(veilFalseAfter).toBe(false);
  });

  it("reads out the three lanes, in the mockup's own order and sides, then marks inbox-lanes", async () => {
    const { log, ctx } = recorder();
    await inbox.play(ctx);
    const said = log.filter(([word]) => word === "callout").map(([, text, sel, side, mark]) => [text, sel, side, mark]);
    expect(said.slice(1, 4)).toEqual([
      ["Filed", SELECTORS.DESK.filed, "bottom", "inbox-lane-filed"],
      ["For your review", SELECTORS.DESK.review, "bottom", "inbox-lane-review"],
      ["Still reading", SELECTORS.DESK.reading, "top", "inbox-lane-reading"],
    ]);
    const lanesMark = log.findIndex(([word, name]) => word === "mark" && name === "inbox-lanes");
    const lastLaneCallout = log.findIndex(([word, text]) => word === "callout" && text === "Still reading");
    expect(lanesMark).toBeGreaterThan(lastLaneCallout);
  });

  it("visits nothing during the lane beats: only looks, never presses", async () => {
    const { log, ctx } = recorder();
    await inbox.play(ctx);
    const laneGotos = log.filter(([word, , willPress]) => word === "goto" && willPress === false);
    expect(laneGotos.map(([, sel]) => sel)).toEqual([SELECTORS.DESK.filed, SELECTORS.DESK.review, SELECTORS.DESK.reading]);
  });

  it("marks the whole three lanes as optional controls, so a household with nothing waiting still plays the beat", async () => {
    const { log, ctx } = recorder();
    await inbox.play(ctx);
    const ctlCalls = log.filter(([word]) => word === "ctl").map(([, sel]) => sel);
    expect(ctlCalls).toContain(SELECTORS.DESK.filed);
    expect(ctlCalls).toContain(SELECTORS.DESK.review);
    expect(ctlCalls).toContain(SELECTORS.DESK.reading);
    expect(ctlCalls).toContain(SELECTORS.DESK.add);
  });

  it("lights the review lane around the add button, then drops both together", async () => {
    const { log, ctx } = recorder();
    await inbox.play(ctx);
    const litReview = log.findIndex(([word, sels]) => word === "light" && sels?.includes?.(SELECTORS.DESK.review));
    const gotoAdd = log.findIndex(([word, sel]) => word === "goto" && sel === SELECTORS.DESK.add);
    const pressAdd = log.findIndex(([word, sel]) => word === "press" && sel === SELECTORS.DESK.add);
    const markAdd = log.findIndex(([word, name]) => word === "mark" && name === "inbox-add");
    const sayso = log.findIndex(([word, text]) => word === "callout" && text === "Nothing gets added without your review.");
    expect(litReview).toBeGreaterThan(-1);
    expect(litReview).toBeLessThan(gotoAdd);
    expect(pressAdd).toBeGreaterThan(gotoAdd);
    expect(markAdd).toBeGreaterThan(pressAdd);
    expect(sayso).toBeGreaterThan(markAdd);
    /* Scoped to after the add button is lit: the lane loop itself also
       unlights the review lane by the same selector string earlier on. */
    const unlitTogether = log
      .slice(litReview + 1)
      .filter(([word, sels]) => word === "unlight" && (sels?.includes?.(SELECTORS.DESK.add) || sels?.includes?.(SELECTORS.DESK.review)));
    expect(unlitTogether.length).toBe(2);
  });
});

describe("the chapter played for real", () => {
  it("runs to completion against real home and a full inbox without a missing control", async () => {
    let route = "/home";
    drawHome();
    const clock = createClock({ reducedMotion: () => false });
    const ctx = createFilmContext({
      clock,
      doc: document,
      routeOf: () => route,
      navigate: async (to) => {
        route = to;
        if (to === "/inbox") drawInbox({ full: true });
        else drawHome();
      },
      settle: async () => {},
    });
    clock.setPlaying(true);
    await playOut(clock, inbox.play(ctx));
    ctx.destroy();
    expect(route).toBe("/inbox");
  });

  it("plays the same beats, for the same length, whether the inbox is full, merely has lanes, or is genuinely empty", async () => {
    const lengthWith = async (drawIt) => {
      let route = "/home";
      drawHome();
      const clock = createClock({ reducedMotion: () => false });
      const ctx = createFilmContext({
        clock,
        doc: document,
        routeOf: () => route,
        navigate: async (to) => {
          route = to;
          if (to === "/inbox") drawIt();
          else drawHome();
        },
        settle: async () => {},
      });
      clock.setPlaying(true);
      await playOut(clock, inbox.play(ctx));
      const spent = clock.sched();
      ctx.destroy();
      return spent;
    };
    const full = await lengthWith(() => drawInbox({ full: true }));
    const emptyLanes = await lengthWith(() => drawInbox({ full: false }));
    const noLanesAtAll = await lengthWith(drawEmptyInbox);
    expect(emptyLanes).toBe(full);
    expect(noLanesAtAll).toBe(full);
  });

  it("leaves the inbox's own DOM exactly as it found it", async () => {
    let route = "/home";
    drawHome();
    let lanesBefore = null;
    const clock = createClock({ reducedMotion: () => false });
    const ctx = createFilmContext({
      clock,
      doc: document,
      routeOf: () => route,
      navigate: async (to) => {
        route = to;
        if (to === "/inbox") {
          drawInbox({ full: true });
          lanesBefore = document.querySelector(".column").outerHTML;
        } else {
          drawHome();
        }
      },
      settle: async () => {},
    });
    clock.setPlaying(true);
    await playOut(clock, inbox.play(ctx));
    ctx.destroy();
    expect(document.querySelector(".column").outerHTML).toBe(lanesBefore);
  });
});
