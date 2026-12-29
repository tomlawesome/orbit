import { expect, test } from "@playwright/test";

import { APP, onPhone } from "./a11y-support.js";
import { AVAILABILITY_FIXTURES, HEALTH_FIXTURES, SIGNED_OUT_FIXTURE } from "../../src/lib/data/fixtures/sign-in.js";

/** @typedef {import("@playwright/test").Page} Page */
/** @typedef {import("@playwright/test").Locator} Locator */

/*
 * THE FORGOTTEN PASSWORD (#2172 step 8, section C and B3), on the desk and on
 * the phone (rig-desktop, rig-phone), in a real browser.
 *
 * The walk: the door, ask, sent, back. A dead link sends the reader to ask.
 * A 100-character address does not push the card off the screen. The words and
 * the states are held letter for letter by the mounted-component tests
 * (tests/unit/sign-in-forgot-*-2172.test.mjs, setup-link-page-2172.test.mjs);
 * this file holds what only a browser can: the card is drawn and fits, focus
 * is where a screen reader needs it and the ring is left open, and the dead
 * link's `send me a new one` really lands on the Ask card.
 *
 * The fixture app has no database, so the page's server load cannot be
 * answered here; the dead link is reached by the client router with its
 * `__data.json` stated, as the fidelity gate reaches /approve/<token>.
 */
test.use({ baseURL: APP });

const ADDRESS = "ann.example@example.org";
const LONG_ADDRESS = `${"a".repeat(88)}@example.org`;
const TOKEN = "a-setup-token-for-the-rig-2172";
const FORGOT = "forgot your password?";

/** The local door, with the mailed reset switched on. */
const LOCAL_WITH_RESET = {
  ...AVAILABILITY_FIXTURES.local,
  methods: { ...AVAILABILITY_FIXTURES.local.methods, passwordReset: true },
};

/**
 * @param {import("@playwright/test").Route} route
 * @param {number} status
 * @param {unknown} body
 */
const answer = (route, status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

/** @param {Page} page */
async function doorAnswers(page) {
  await page.route("**/api/health", (route) => answer(route, 200, HEALTH_FIXTURES.ready));
  await page.route("**/api/auth/availability", (route) => answer(route, 200, LOCAL_WITH_RESET));
  await page.route("**/api/auth/session", (route) => answer(route, 401, SIGNED_OUT_FIXTURE));
}

/**
 * SvelteKit's `__data.json` payload is devalue: a flat array whose first
 * entry maps each key to the index of its value (plain objects of strings and booleans).
 * @param {unknown} root
 */
function devalue(root) {
  /** @type {unknown[]} */
  const out = [];
  /** @param {unknown} value */
  const put = (value) => {
    const at = out.length;
    out.push(null);
    if (value && typeof value === "object") {
      /** @type {Record<string, number>} */
      const refs = {};
      for (const [key, inner] of Object.entries(value)) refs[key] = inner === null ? -1 : put(inner);
      out[at] = refs;
    } else out[at] = value;
    return at;
  };
  put(root);
  return out;
}

/** @param {Page} page */
async function reachSignInCard(page) {
  await doorAnswers(page);
  await page.goto("/login", { waitUntil: "load" });
  await expect(page.getByRole("heading", { name: "Sign in to Orbit" })).toBeVisible();
}

/**
 * The box of `locator` lies inside the viewport's width.
 * @param {Page} page
 * @param {Locator} locator
 * @param {string} what
 */
async function expectWithinWidth(page, locator, what) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  const width = page.viewportSize()?.width ?? 0;
  if (!box) throw new Error(`${what} has no box`);
  expect(box.x, `${what} starts left of the screen`).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, `${what} runs off the right of the screen`).toBeLessThanOrEqual(width + 0.5);
}

/** @param {Page} page @param {string} what */
async function expectNoSidewaysScroll(page, what) {
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(sideways, `${what} scrolls sideways`).toBeLessThanOrEqual(0);
}

test("the walk: door, ask, sent, back to sign in, with the address kept and focus on each new card's heading", async ({ page }) => {
  await reachSignInCard(page);
  /** @type {unknown} */
  let sentBody = null;
  await page.route("**/api/auth/local/reset", (route) => {
    sentBody = route.request().postDataJSON();
    return route.fulfill({ status: 202 });
  });

  await page.getByRole("textbox", { name: "Email address" }).fill(ADDRESS);
  await page.getByRole("button", { name: FORGOT }).click();

  /* Ask: its words, its one field holding the address, focus on the heading and the ring left open. */
  const ask = page.getByRole("heading", { name: "Forgot your password?" });
  await expect(ask).toBeVisible();
  await expect(ask).toBeFocused();
  await expect(page.getByText("Type your email and we’ll send you a link to choose a new one.")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Email address" })).toHaveValue(ADDRESS);
  expect(await page.evaluate(() => document.body.classList.contains("typing")), "the ring closed on Ask").toBe(false);
  const frame = await ask.evaluate((node) => {
    const style = getComputedStyle(node);
    return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth };
  });
  expect(frame.outlineStyle === "none" || parseFloat(frame.outlineWidth) === 0, "the heading shows a focus frame").toBe(true);
  await expectNoSidewaysScroll(page, "the Ask card");

  /* Tab goes on from the heading, to the card's field. */
  await page.keyboard.press("Tab");
  await expect(page.getByRole("textbox", { name: "Email address" })).toBeFocused();

  await page.getByRole("button", { name: "Send me a link" }).click();
  await expect.poll(() => sentBody).toEqual({ email: ADDRESS });

  /* Sent: the one sentence, in a status region, and focus on its heading. */
  const sent = page.getByRole("heading", { name: "Check your email" });
  await expect(sent).toBeVisible();
  await expect(sent).toBeFocused();
  await expect(page.locator("#formlayer").getByRole("status")).toHaveText(`If we can reset the password for ${ADDRESS} by email, a link is on its way. Open it soon, it doesn’t last long.`);
  await expect(page.getByText("Nothing yet? Have a look in spam first.")).toBeVisible();
  await expect(page.getByText(/still nothing\?\s*ask your administrator/u)).toBeVisible();
  expect(await page.evaluate(() => document.body.classList.contains("typing")), "the ring closed on Sent").toBe(false);
  await expectNoSidewaysScroll(page, "the Sent card");

  /* Back: the sign-in card, the address kept, the password empty. */
  await page.getByRole("button", { name: "back to sign in" }).click();
  const back = page.getByRole("heading", { name: "Sign in to Orbit" });
  await expect(back).toBeVisible();
  await expect(back).toBeFocused();
  await expect(page.getByRole("textbox", { name: "Email address" })).toHaveValue(ADDRESS);
  await expect(page.getByLabel("Password", { exact: true })).toHaveValue("");
  await expect(page.getByRole("button", { name: FORGOT })).toBeVisible();
  expect(new URL(page.url()).search, "the address is in the page address").not.toContain("ann");
});

test("a failed send keeps the Ask card, the address and the one line", async ({ page }) => {
  await reachSignInCard(page);
  await page.route("**/api/auth/local/reset", (route) => answer(route, 503, { error: { code: "sign_in_unavailable", message: "x" } }));
  await page.getByRole("textbox", { name: "Email address" }).fill(ADDRESS);
  await page.getByRole("button", { name: FORGOT }).click();
  await page.getByRole("button", { name: "Send me a link" }).click();
  await expect(page.getByText("That didn’t work. Try again.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Forgot your password?" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Email address" })).toHaveValue(ADDRESS);
});

test("a 100-character address does not overflow the Ask card or the Sent card", async ({ page }) => {
  expect(LONG_ADDRESS.length).toBe(100);
  await reachSignInCard(page);
  await page.route("**/api/auth/local/reset", (route) => route.fulfill({ status: 202 }));
  await page.getByRole("textbox", { name: "Email address" }).fill(LONG_ADDRESS);
  await page.getByRole("button", { name: FORGOT }).click();
  await expect(page.getByRole("heading", { name: "Forgot your password?" })).toBeVisible();
  await expectNoSidewaysScroll(page, "the Ask card with a 100-character address");
  await expectWithinWidth(page, page.getByRole("textbox", { name: "Email address" }), "the email field");

  await page.getByRole("button", { name: "Send me a link" }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  const note = page.locator("#formlayer").getByRole("status");
  await expect(note).toContainText(LONG_ADDRESS);
  await expectNoSidewaysScroll(page, "the Sent card with a 100-character address");
  await expectWithinWidth(page, note, "the sent note");
  const bold = note.locator("b, strong");
  await expectWithinWidth(page, bold, "the address");
  /* The address wraps inside the note rather than past it. */
  const [noteBox, boldBox] = [await note.boundingBox(), await bold.boundingBox()];
  expect(boldBox && noteBox && boldBox.x + boldBox.width <= noteBox.x + noteBox.width + 0.5, "the address runs past its note").toBe(true);
  await expectWithinWidth(page, page.getByRole("button", { name: "back to sign in" }), "back to sign in");
});

test("a dead link: send me a new one lands on the Ask card, and the page address is the plain door's", async ({ page }) => {
  await doorAnswers(page);
  await page.route(`**/setup/${TOKEN}/__data.json*`, (route) => answer(route, 200, {
    type: "data",
    nodes: [
      { type: "data", data: [{ fixtures: 1, isAdmin: 2 }, true, false], uses: {} },
      { type: "data", uses: {}, data: devalue({ token: TOKEN, live: false, canReset: true }) },
    ],
  }));
  await page.goto("/login", { waitUntil: "load" });
  await page.waitForFunction(() => document.body.classList.contains("lit"));
  await page.evaluate((href) => {
    const link = Object.assign(document.createElement("a"), { href, textContent: "go" });
    document.body.append(link);
    link.click();
    link.remove();
  }, `/setup/${TOKEN}`);
  await page.waitForURL(`**/setup/${TOKEN}`);

  await expect(page.getByRole("heading", { name: "This link doesn’t work any more" })).toBeVisible();
  await expect(page.getByRole("textbox")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Continue" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "sign in" })).toHaveAttribute("href", "/login");
  await expectNoSidewaysScroll(page, "the dead card");

  await page.getByRole("link", { name: "send me a new one" }).click();
  await expect(page.getByRole("heading", { name: "Forgot your password?" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send me a link" })).toBeVisible();
  await expect(page).toHaveURL(/\/login$/u);
});

test("the address bar way in: /login?password=forgot opens the Ask card and cleans the address, keeping returnTo", async ({ page }) => {
  await doorAnswers(page);
  await page.goto("/login?password=forgot&returnTo=%2Fhome", { waitUntil: "load" });
  await expect(page.getByRole("heading", { name: "Forgot your password?" })).toBeVisible();
  const search = new URL(page.url()).searchParams;
  expect(search.has("password")).toBe(false);
  expect(search.get("returnTo")).toBe("/home");
});

test("the phone's floors: the new lines are 44px to press and no word on the cards is under 12px", async ({ page }, testInfo) => {
  test.skip(!onPhone(testInfo), "the 44px and 12px floors are the pocket's (§1.6, §1.7); the desk keeps its own sizes");
  await reachSignInCard(page);
  await page.route("**/api/auth/local/reset", (route) => route.fulfill({ status: 202 }));

  /** @param {Page} where @param {string} name */
  const expectTall = async (where, name) => {
    const box = await where.getByRole("button", { name }).boundingBox();
    expect(box?.height ?? 0, `${name} is under 44px tall`).toBeGreaterThanOrEqual(44);
  };
  const smallest = () => page.evaluate(() => {
    let least = Infinity;
    for (const node of document.querySelectorAll(".ringcard *")) {
      if (![...node.childNodes].some((child) => child.nodeType === 3 && (child.textContent ?? "").trim())) continue;
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") continue;
      least = Math.min(least, parseFloat(style.fontSize));
    }
    return least;
  });

  await expectTall(page, FORGOT);
  await page.getByRole("textbox", { name: "Email address" }).fill(ADDRESS);
  await page.getByRole("button", { name: FORGOT }).click();
  await expectTall(page, "Send me a link");
  await expectTall(page, "back to sign in");
  expect(await smallest(), "text under 12px on the Ask card").toBeGreaterThanOrEqual(12);
  await page.getByRole("button", { name: "Send me a link" }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await expectTall(page, "back to sign in");
  expect(await smallest(), "text under 12px on the Sent card").toBeGreaterThanOrEqual(12);
});

test("a dead link, send me a new one, Back, Forward: Back is the dead card, Forward is the Ask or sign-in card, never the dead card under /login", async ({ page }) => {
  await doorAnswers(page);
  await page.route(`**/setup/${TOKEN}/__data.json*`, (route) => answer(route, 200, {
    type: "data",
    nodes: [
      { type: "data", data: [{ fixtures: 1, isAdmin: 2 }, true, false], uses: {} },
      { type: "data", uses: {}, data: devalue({ token: TOKEN, live: false, canReset: true }) },
    ],
  }));
  await page.goto("/login", { waitUntil: "load" });
  await page.waitForFunction(() => document.body.classList.contains("lit"));
  await page.evaluate((href) => {
    const link = Object.assign(document.createElement("a"), { href, textContent: "go" });
    document.body.append(link);
    link.click();
    link.remove();
  }, `/setup/${TOKEN}`);
  await page.waitForURL(`**/setup/${TOKEN}`);
  const dead = page.getByRole("heading", { name: "This link doesn’t work any more" });
  await expect(dead).toBeVisible();

  await page.getByRole("link", { name: "send me a new one" }).click();
  await expect(page.getByRole("heading", { name: "Forgot your password?" })).toBeVisible();
  await expect(page).toHaveURL(/\/login$/u);

  await page.goBack();
  await page.waitForURL(`**/setup/${TOKEN}`);
  await expect(dead).toBeVisible();
  await expect(page.getByRole("heading", { name: "Forgot your password?" })).toHaveCount(0);

  await page.goForward();
  await page.waitForURL("**/login");
  await expect(page.getByRole("heading", { name: /^(Forgot your password\?|Sign in to Orbit)$/u })).toBeVisible();
  await expect(dead).toHaveCount(0);
  await expect(page.getByRole("link", { name: "send me a new one" })).toHaveCount(0);
});
