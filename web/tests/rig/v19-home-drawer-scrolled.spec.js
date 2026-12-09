import { expect, test } from "@playwright/test";

import { renderedFrames } from "../../../tests/e2e/support/frames";
import { settled } from "../../../tests/e2e/support/keyboard";
import { APP, RIG_EXPECT_MS, onPhone, signedIn } from "./a11y-support.js";

/** About 25-35 painted frames by design, and a loaded WebKit paints seconds apart. */
const SMOOTH_SCROLL_TEST_MS = 300_000;

/** One wheel attempt inside toPass: the row must be in view within it, else wheel again. */
const WHEEL_ATTEMPT_MS = 500;
/** The whole wheel-until-manifest-in-view loop (toPass). */
const WHEEL_TO_MANIFEST_MS = 10_000;
/** The per-test limit of this describe, longer than the rig's 60 s for its scrolled-drawer journeys; value unchanged by #2039, its own reason not recorded. */
const DRAWER_SCROLLED_TEST_MS = 120_000;

/** @typedef {import("@playwright/test").Page} Page */

/*
 * #1472 (north star: scrolled to the manifest, the first click scrolls to the
 * top instead of opening the drawer), moved to the rig (ADR-0039, #1610).
 *
 * On the desk's home, scroll down to the manifest and press the north star:
 * the quick-add drawer must open on that first press and the page must stay
 * where it was. It used to scroll back to the top and need a second press, the
 * owner saw it with a manifest row expanded (on the desk a row opens the
 * item's drawer: `/home?item=<id>`).
 *
 * Covered from a scrolled page: (a) no row expanded; (b) a row expanded.
 *
 * Desk only: the pocket's north star is a link to Add, not a drawer
 * (web/tests/fidelity/pocket-create-reach.spec.js), and the pocket scrolls its
 * own sheet.
 *
 * The fixture app's own Harlow Home is the page: eight rows in the manifest
 * (a page 2118px tall at 1600x1000), the soonest due, "Gutter clearing", first.
 * Nothing is seeded; no write is made.
 *
 * Reaching the star while scrolled: `.drawer-top` is a `position: fixed`
 * drawer (web/src/routes/home/home.css), so the star should stay on screen. Each
 * test
 * asserts the star is in the viewport BEFORE the press; if it is not, that
 * fails by name rather than letting Playwright's click scroll it into view,
 * which would hide the very thing under test.
 */
test.use({ baseURL: APP });
/* After a press the test waits for the end state: at least 10 frames, no
   finite animation running and the page's scroll still (#1693; it was 60
   frames). The home sky draws about 8 frames a second in
   Chromium and about 5 in Firefox and WebKit on the CI image's software
   renderer, and far fewer on a loaded runner, so 60 frames outlasted the test
   there (#1615, #1611, #1693). A test needs several passes, so the timeout
   stays raised. */
test.describe.configure({ timeout: DRAWER_SCROLLED_TEST_MS });

test.beforeEach(({}, testInfo) => {
  test.skip(onPhone(testInfo), "the north star's drawer is the desk's; the pocket's north star is a link to Add");
});

/** The first manifest row: the soonest due. */
const ITEM_ID = "i-gutter";
/** How far the window may move between the press and the end, in px. */
const TOLERANCE = 4;

/** The owner's gesture: the wheel over the sky until the manifest is in view.
 * @param {Page} page */
async function wheelToManifest(page) {
  const viewport = page.viewportSize();
  await page.mouse.move((viewport?.width ?? 1280) / 2, (viewport?.height ?? 800) / 2);
  const manifest = page.locator("#manifest-top");
  await expect(async () => {
    await page.mouse.wheel(0, 600);
    await expect(manifest).toBeInViewport({ timeout: WHEEL_ATTEMPT_MS });
  }).toPass({ timeout: WHEEL_TO_MANIFEST_MS });
}

/** The window's scroll position once it has stopped moving (20 frames the page
 *  drew in a row at the same place with no `scroll` or `scrollend` between),
 *  so a smooth scroll in flight is not mistaken for where the page is resting.
 * @param {Page} page */
async function restingScrollY(page) {
  const rest = await page.evaluate(
    () =>
      new Promise((resolve) => {
        /* End events, not a clock (#2039): every `scroll` or `scrollend` the
           browser fires, and every move seen at a frame, starts the count of
           still frames again, so the page is resting only after 20 drawn
           frames with no scroll event and no move since the last one. */
        let last = window.scrollY;
        let still = 0;
        let drawn = 0;
        const again = () => { still = 0; };
        document.addEventListener("scroll", again);
        document.addEventListener("scrollend", again);
        const look = () => {
          const now = window.scrollY;
          if (Math.abs(now - last) < 1) still += 1;
          else still = 0;
          last = now;
          drawn += 1;
          if (still >= 20) resolve(now);
          else if (drawn > 3_000) resolve(-1);
          else requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      }),
  );
  expect(rest, "the page never stopped scrolling").toBeGreaterThanOrEqual(0);
  return /** @type {number} */ (rest);
}

/** Home, live, with the page wheeled down to the manifest and resting there.
 * @param {Page} page */
async function homeScrolledToManifest(page) {
  await signedIn("/home", "rest")(page);
  await settled(page);
  await wheelToManifest(page);
  const scrolledTo = await restingScrollY(page);
  expect(scrolledTo, "the page did not scroll down to the manifest").toBeGreaterThan(200);
}

/** The wait for the end state after a press, then the measurement: the
 *  farthest the window was from where the watch began, at any frame since.
 * @param {Page} page @returns {Promise<number>} */
async function waitAndMeasure(page) {
  /* Wait for the end state, not a clock (#1447, #1693, #1705): the drawer's
     OWN transitions and animations (#createdrawer and its subtree, finite ones
     only) have all finished, and then at least 3 painted frames
     have passed with scrollY unchanged, and at least 10 frames in all (a smooth scroll is
     not a Web Animation, so it is checked directly). Only a "finished" play
     state counts as done: a paused transition is not finished. Other page
     animations do not hold the wait. Looking at the whole page (the attempt
     under #1693) made the 3 still frames count while the drawer was still
     moving; and animations seen with document.getAnimations() on this page
     that must not be waited for: the infinite ones (driftf, driftn, rotor,
     ping, breathe on the sky and the stars, and "northpulse", an infinite
     animation on the north star's <g> INSIDE the drawer, so the subtree query
     returns it: it is left out by iterations === Infinity, not by place), and
     the finite ones outside the drawer, the .scrim's opacity transition and
     the three 250 ms transform transitions on SVG circles of the sky. 60
     frames outlasted the test on a loaded WebKit runner. The claim is
     unchanged: the page did not move while the press settled. */
  await page.evaluate(
    () =>
      new Promise((done) => {
        const drawer = /** @type {HTMLElement} */ (document.querySelector("#createdrawer"));
        const finite = () =>
          drawer.getAnimations({ subtree: true }).filter((a) => a.effect?.getComputedTiming().iterations !== Infinity);
        let frames = 0;
        let still = 0;
        let lastY = window.scrollY;
        /* The drawer's own animations end by their `finished` promises. A
           smooth scroll set off as they end has no event before it starts
           (this is the one window with no end event: it asks that something
           does NOT start), so once they are done the page must also be seen
           still for 30 drawn frames, a count of frames, not of time. */
        const AFTER = 30;
        let ended = false;
        const count = () => {
          frames += 1;
          still = window.scrollY === lastY ? still + 1 : 0;
          lastY = window.scrollY;
          if (ended && frames >= 10 && still >= AFTER && finite().every((a) => a.playState === "finished")) done(undefined);
          else requestAnimationFrame(count);
        };
        const untilFinished = async () => {
          for (let pending = finite(); pending.some((a) => a.playState !== "finished"); pending = finite()) {
            await Promise.all(pending.map((a) => a.finished.catch(() => {})));
          }
          ended = true;
          still = 0;
        };
        requestAnimationFrame(count);
        untilFinished();
      }),
  );
  const farthest = await page.evaluate(() => {
    const watch = /** @type {any} */ (window);
    watch.__watching = false;
    return /** @type {number} */ (watch.__farthest);
  });
  return farthest;
}

/** The press: the star is on screen where the page rests, one click opens the
 *  drawer, and at no frame from before the press until the drawer's animations
 *  have ended, at least 10 frames have passed and the scroll is still, is the window anywhere but
 *  where it was.
 * @param {Page} page @param {number} restedAt @param {"click" | "Space" | "Enter"} [how]
 * @returns {Promise<number>} the farthest the window was from restedAt */
async function pressNorthStarMeasured(page, restedAt, how = "click") {
  const star = page.locator("#nstar");
  await expect(star, "the north star is not on screen while scrolled; it cannot be pressed from here").toBeInViewport();

  /* Watch the window's place on every frame the page draws from here on, so a
     scroll away and back is seen as well as one that stays away. */
  await page.evaluate((from) => {
    const watch = /** @type {any} */ (window);
    watch.__farthest = 0;
    watch.__watching = true;
    const look = () => {
      watch.__farthest = Math.max(watch.__farthest, Math.abs(window.scrollY - from));
      if (watch.__watching) requestAnimationFrame(look);
    };
    look();
  }, restedAt);

  if (how === "click") {
    await star.click();
  } else {
    /* the keyboard reader: focus the star (it is on screen, so focusing it
       does not move the page) and press the key */
    await star.focus();
    await expect(star).toBeFocused();
    await page.keyboard.press(how);
  }
  await expect(page.locator("#createdrawer"), "one press on the north star did not open the drawer").toHaveClass(/\bopen\b/);
  await expect(star).toHaveAttribute("aria-expanded", "true");

  return waitAndMeasure(page);
}

/** @param {Page} page @param {number} restedAt @param {"click" | "Space" | "Enter"} [how] */
async function pressNorthStarOnce(page, restedAt, how = "click") {
  const farthest = await pressNorthStarMeasured(page, restedAt, how);
  expect(farthest, `the page moved ${farthest}px from scrollY ${restedAt} when the north star was pressed`).toBeLessThanOrEqual(TOLERANCE);
  /* and the drawer is still the open one, not opened-then-closed */
  await expect(page.locator("#createdrawer")).toHaveClass(/\bopen\b/);
}

/* #1705: proof that the stay-put measurement can fail. A test-only hook: when
   #createdrawer's transition ends, on the next frame the page scrolls 300px
   up, smoothly -- a scroll set off as the drawer settles. The wait must not end
   before it, so the measurement must report the page moved.
   The drawer's own transition is only 0.4 s, which a page that stalls for a
   second jumps over whole (the transition is over before its first event
   returns), and which a wait that counts 10 frames outlasts on a fast page. So
   the hook makes the transition 30 s long, holds it paused for 20 drawn frames
   and then moves it to 0.1 s from its end. Whatever the speed of the page, a
   wait that ends before the transition has finished (a paused transition is
   not finished) ends before the scroll is set off. */
test("a smooth scroll set off as the drawer's transition ends is seen as the page moving", async ({ page }) => {
  /* about 25-35 painted frames from the press to the end of the wait, by
     design (the drawer is held for 20); a loaded WebKit paints seconds apart */
  // eslint-disable-next-line no-restricted-properties -- a limit the rig default cannot give: about 25-35 painted frames by design, and a loaded WebKit paints seconds apart
  test.setTimeout(SMOOTH_SCROLL_TEST_MS);
  await homeScrolledToManifest(page);
  const restedAt = await restingScrollY(page);
  await page.evaluate(() => {
    const drawer = /** @type {HTMLElement} */ (document.querySelector("#createdrawer"));
    drawer.style.transitionDuration = "30s";
    drawer.addEventListener("transitionrun", (event) => {
      if (event.target !== drawer) return;
      const held = drawer.getAnimations().filter((animation) => animation.constructor.name === "CSSTransition");
      for (const animation of held) animation.pause();
      let frames = 0;
      const release = () => {
        frames += 1;
        if (frames < 20) {
          requestAnimationFrame(release);
          return;
        }
        for (const animation of held) {
          animation.currentTime = Number(animation.effect?.getComputedTiming().endTime) - 100;
          animation.play();
        }
      };
      requestAnimationFrame(release);
    });
    drawer.addEventListener("transitionend", (event) => {
      if (event.target === drawer) requestAnimationFrame(() => window.scrollBy({ top: -300, behavior: "smooth" }));
    });
  });

  const farthest = await pressNorthStarMeasured(page, restedAt);

  expect(farthest, "a scroll set off as the drawer's transition ended was not seen by the stay-put wait").toBeGreaterThan(TOLERANCE);
});

test("scrolled to the manifest, one press on the north star opens the drawer and the page stays put", async ({ page }) => {
  await homeScrolledToManifest(page);
  const restedAt = await restingScrollY(page);

  await pressNorthStarOnce(page, restedAt);
});

test("scrolled to the manifest with a row expanded, one press on the north star opens the drawer and the page stays put", async ({ page }) => {
  await homeScrolledToManifest(page);

  /* expand a row in view: on the desk the row opens the item's drawer */
  const row = page.locator(`a.item[id="${ITEM_ID}"]`);
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator(`[id="${ITEM_ID}-view"]`)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/home\\?item=${ITEM_ID}$`));
  /* the page is still down at the manifest, not back at the top */
  const restedAt = await restingScrollY(page);
  expect(restedAt, "expanding the row left the manifest").toBeGreaterThan(200);

  await pressNorthStarOnce(page, restedAt);
});

/** Home with a row opened part-way down and the page then scrolled well past
 *  it, resting there with the row's drawer still open.
 * @param {Page} page */
async function homeWithRowOpenedThenScrolledOn(page) {
  await signedIn("/home", "rest")(page);
  await settled(page);

  /* wheel down until the first manifest row is in view, then open it */
  const row = page.locator(`a.item[id="${ITEM_ID}"]`);
  const viewport = page.viewportSize();
  await page.mouse.move((viewport?.width ?? 1280) / 2, (viewport?.height ?? 800) / 2);
  await expect(async () => {
    await page.mouse.wheel(0, 300);
    await expect(row).toBeInViewport({ timeout: WHEEL_ATTEMPT_MS });
  }).toPass({ timeout: RIG_EXPECT_MS });
  await restingScrollY(page);
  /* #1717: the farthest the page can scroll once the row is closed again. The
     open row's drawer makes the page 273px taller at 1600x1000, so a page
     resting below this when the star closes the row MUST move up by the
     difference: the page got shorter, and no product can keep that. */
  const closedFoot = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  await row.click();
  await expect(page.locator(`[id="${ITEM_ID}-view"]`)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/home\\?item=${ITEM_ID}$`));
  const openedAt = await restingScrollY(page);

  /* On down, well past where the row was opened, but no further than the
     closed page's foot (#1717: on a loaded runner a late wheel above leaves the
     row opened at 600, not 300, and two 400px wheels from there reached the
     open page's foot, 1393; closing the row then put the page at 1120). */
  const target = Math.min(openedAt + 800, closedFoot);
  const step = (target - openedAt) / 2;
  await page.mouse.move((viewport?.width ?? 1280) / 2, (viewport?.height ?? 800) / 2);
  await page.mouse.wheel(0, step);
  await page.mouse.wheel(0, step);
  /* Rest only once the page has taken BOTH wheels. A wheel's scroll can land
     late on a loaded machine, so resting alone can report the position between
     the two and the press then sees the page "move" on. */
  await expect.poll(
    () => page.evaluate(() => window.scrollY),
    { timeout: RIG_EXPECT_MS, message: "the page did not take both wheels" },
  ).toBeGreaterThanOrEqual(target - TOLERANCE);
  const restedAt = await restingScrollY(page);
  expect(restedAt - openedAt, "the page did not scroll on past where the row was opened (too short?)").toBeGreaterThan(200);
  expect(restedAt, "the page rests below the closed page's foot, so closing the row must move it").toBeLessThanOrEqual(closedFoot);
  await expect(page.locator(`[id="${ITEM_ID}-view"]`)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/home\\?item=${ITEM_ID}$`));

  return restedAt;
}

/* The owner's path. Opening a manifest row adds a browser history entry, and
   the star closes the row by going Back, which restores the scroll position the
   page had WHEN THE ROW WAS OPENED. So the fault shows when the reader scrolls
   further after opening the row; tests 1 and 2 press the star where the row was
   opened, so Back lands them in the same place and cannot see it. Here: wheel
   down until the first row is just in view, open it, wheel on down well past
   it, and only then press the star. */
test("a row opened part-way down, then scrolled further, one press on the north star opens the drawer and the page stays put", async ({ page }) => {
  const restedAt = await homeWithRowOpenedThenScrolledOn(page);
  await pressNorthStarOnce(page, restedAt);
});

/* Keyboard: Space and Enter on the focused star are presses on it, not "the
   reader scrolling" (Space scrolls a page, which must not be mistaken for the
   reader's own scroll and close the drawer just opened). Same setup as the test
   above. */
for (const key of /** @type {const} */ (["Space", "Enter"])) {
  test(`${key} on the focused north star, with a row opened part-way down and the page scrolled further, opens the drawer and it stays open, the page where it was`, async ({ page }) => {
    const restedAt = await homeWithRowOpenedThenScrolledOn(page);

    await pressNorthStarOnce(page, restedAt, key);
  });
}

/** Guards: the drawer still closes when the READER scrolls.
 * @param {Page} page @param {{ fakeClock?: boolean }} [options] */
async function homeWithQuickAddOpenNearTheTop(page, { fakeClock = false } = {}) {
  /* The page's clock, from here on, is the test's to move (time still passes at
     its own pace until the test moves it on). */
  if (fakeClock) await page.clock.install();
  await signedIn("/home", "rest")(page);
  await settled(page);
  await page.locator("#nstar").click();
  await expect(page.locator("#createdrawer")).toHaveClass(/\bopen\b/);
  /* let anything the opening does to the scroll finish */
  await restingScrollY(page);
}

test("with the quick-add drawer open, a wheel scroll of the page closes it", async ({ page }) => {
  await homeWithQuickAddOpenNearTheTop(page);
  const before = await page.evaluate(() => window.scrollY);

  const viewport = page.viewportSize();
  await page.mouse.move((viewport?.width ?? 1280) / 2, (viewport?.height ?? 800) - 100);
  await page.mouse.wheel(0, 300);

  await expect(page.locator("#createdrawer"), "the reader's wheel scroll did not close the drawer").not.toHaveClass(/\bopen\b/);
  expect(await page.evaluate(() => window.scrollY), "the wheel did not scroll the page").toBeGreaterThan(before);
});

test("with the quick-add drawer open, PageDown with focus on the page (not a control) closes it", async ({ page }) => {
  await homeWithQuickAddOpenNearTheTop(page);

  /* focus on the page itself, not on the star the click left it on */
  await page.evaluate(() => /** @type {HTMLElement | null} */ (document.activeElement)?.blur());
  await expect.poll(() => page.evaluate(() => document.activeElement === document.body)).toBe(true);
  await page.keyboard.press("PageDown");

  await expect(page.locator("#createdrawer"), "PageDown on the page did not close the drawer").not.toHaveClass(/\bopen\b/);
});

/** A reader's wheel input that does not itself scroll: a synthetic event
 *  reaches the page's listeners as input but moves nothing, so the test decides
 *  when the scroll lands.
 * @param {Page} page */
async function wheelInputWithoutScroll(page) {
  await page.evaluate(() => {
    document.documentElement.dispatchEvent(new WheelEvent("wheel", { deltaY: 300, bubbles: true, cancelable: true }));
  });
}

/** A scroll from script, instant: no input of the reader's behind it.
 * @param {Page} page */
async function scrollFromScript(page) {
  await page.evaluate(() => window.scrollBy({ top: 300, behavior: "instant" }));
}

/* However late the scroll lands after the reader's input, it is the reader's:
   WebKit on a loaded CI machine applied a wheel's scroll more than a second
   after the wheel. The page's clock is moved on 1.5 s, so the lateness is exact
   and costs no real time: a rule that let the input expire on a timer would
   fire here. */
test("with the quick-add drawer open, a scroll landing 1.5 s after the reader's wheel still closes it", async ({ page }) => {
  await homeWithQuickAddOpenNearTheTop(page, { fakeClock: true });
  const before = await page.evaluate(() => window.scrollY);

  await wheelInputWithoutScroll(page);
  await page.clock.runFor(1_500);
  await scrollFromScript(page);

  await expect(page.locator("#createdrawer"), "a scroll 1.5 s after the reader's wheel did not close the drawer").not.toHaveClass(/\bopen\b/);
  expect(await page.evaluate(() => window.scrollY), "the late scroll did not move the page").toBeGreaterThan(before);
});

/* Input made before a drawer opened is spent: it must not turn a later scroll
   the reader did not make (history putting a position back, a glide) into a
   close. */
test("a wheel before the quick-add drawer opened does not close it on a later scroll the reader did not make", async ({ page }) => {
  await signedIn("/home", "rest")(page);
  await settled(page);
  await restingScrollY(page);

  await wheelInputWithoutScroll(page);
  await page.locator("#nstar").click();
  await expect(page.locator("#createdrawer"), "one press on the north star did not open the drawer").toHaveClass(/\bopen\b/);
  const before = await page.evaluate(() => window.scrollY);

  /* The page's own scroll handling is the thing under test, and it listens for
     the window's `scroll` event. This listener is added after it, so by the
     time this one has run for the script's scroll, that handling has. */
  await page.evaluate(() => {
    const seen = /** @type {any} */ (window);
    seen.__scrollHandled = false;
    addEventListener("scroll", () => { seen.__scrollHandled = true; }, { passive: true });
  });
  await scrollFromScript(page);
  await expect.poll(() => page.evaluate(() => window.scrollY), { message: "the script's scroll did not move the page" }).toBeGreaterThan(before);
  await page.waitForFunction(() => /** @type {any} */ (window).__scrollHandled, undefined);
  await renderedFrames(page);

  await expect(page.locator("#createdrawer"), "a scroll the reader did not make closed the drawer, on the strength of a wheel from before it opened").toHaveClass(/\bopen\b/);
});
