import { expect, test } from "@playwright/test";

import { APP, onPhone, settle } from "./a11y-support.js";

/** @typedef {import("@playwright/test").Page} Page */
/** @typedef {import("@playwright/test").Route} Route */

/*
 * #1991: THE RELAY'S ERROR LINES SAY WHAT ORBIT SAW.
 *
 * Written from the ruling (note 72611, section 4) alone. The words are pinned
 * without a browser in tests/unit; what only a browser shows is that the line
 * reaches the screen of the real Settings Mail card, on the desk (RelayPanel)
 * and on the phone (the pocket's settings), for a lost answer, an answer that
 * is not JSON, and an answer with words. Never "could not reach your relay":
 * Orbit never asked the relay.
 */
test.use({ baseURL: APP, serviceWorkers: "block" });

const ADDRESS = "orbit+k7q2@harlow.example";
const MIRA = "mira.harlow@mailbox.example";
const WORK = "mira.h@work.example";
const POST = "m.harlow@post.example";

const relay = {
  address: ADDRESS, listening: "connected · listening", lastReceivedLabel: "2 hours ago", ingest: "enabled",
  sender: { id: "row-seeded", address: MIRA, source: "account", verified: true, verificationPending: false, expiresAt: null, daysLeft: null },
  senders: [
    { id: "row-seeded", address: MIRA, source: "account", verified: true, verificationPending: false, expiresAt: null, daysLeft: null },
    { id: "row-mira.h", address: WORK, source: "manual", verified: false, verificationPending: false, expiresAt: null, daysLeft: 11 },
  ],
};

/** How the server answers the one write a test makes.
 *  @typedef {(route: Route) => Promise<void>} Answer */
/** @type {Answer} */
const lost = (route) => route.abort("connectionreset");
/** @param {number} status @param {string} body @returns {Answer} */
const page502 = (status, body = "<html><body>Bad gateway</body></html>") =>
  (route) => route.fulfill({ status, contentType: "text/html", body });
/** @param {number} status @param {string} message @returns {Answer} */
const worded = (status, message) =>
  (route) => route.fulfill({ status, json: { error: { code: "refused", message } } });

/**
 * Stands the relay up, answers every write with `answer`, and opens the Mail card.
 * @param {Page} page
 * @param {Answer} answer
 */
async function open(page, answer) {
  await page.route("**/api/settings/mail-relay**", (route) => {
    const request = route.request();
    if (request.method() === "GET" && new URL(request.url()).pathname === "/api/settings/mail-relay") {
      return route.fulfill({ json: { relay } });
    }
    return answer(route);
  });
  await page.goto(`${APP}/settings#mail`, { waitUntil: "load" });
  await settle(page);
}

/** @param {Page} page @param {import("@playwright/test").TestInfo} testInfo */
const mailCard = (page, testInfo) => page.locator(onPhone(testInfo) ? "#p-mail" : "#mail");

/** @param {Page} page @param {import("@playwright/test").TestInfo} testInfo @param {string} line */
async function expectLine(page, testInfo, line) {
  const card = mailCard(page, testInfo);
  await expect(card.getByText(line, { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/reach your relay/iu)).toHaveCount(0);
}

/** @param {Page} page @param {import("@playwright/test").TestInfo} testInfo */
async function addAddress(page, testInfo) {
  const card = mailCard(page, testInfo);
  await card.getByPlaceholder("another address you send from").fill(POST);
  await card.getByRole("button", { name: "add", exact: true }).click();
}

/** @param {Page} page @param {import("@playwright/test").TestInfo} testInfo */
async function pause(page, testInfo) {
  await mailCard(page, testInfo).getByRole("button", { name: "pause ingest", exact: true }).click();
}

/** @param {Page} page @param {import("@playwright/test").TestInfo} testInfo */
async function sendCheck(page, testInfo) {
  await mailCard(page, testInfo).getByRole("button", { name: "send check", exact: true }).first().click();
}

test.describe("add sender", () => {
  test("a rejected fetch says Orbit didn't answer", async ({ page }, testInfo) => {
    await open(page, lost);
    await addAddress(page, testInfo);
    await expectLine(page, testInfo, "not added — Orbit didn't answer. try again");
  });

  test("a 502 page says Orbit answered 502 but didn't say why", async ({ page }, testInfo) => {
    await open(page, page502(502));
    await addAddress(page, testInfo);
    await expectLine(page, testInfo, "not added — Orbit answered 502 but didn't say why. try again");
  });
});

test.describe("pause", () => {
  test("a rejected fetch says Orbit didn't answer", async ({ page }, testInfo) => {
    await open(page, lost);
    await pause(page, testInfo);
    await expectLine(page, testInfo, "not paused — Orbit didn't answer. try again");
  });

  test("a 503 with words shows those words", async ({ page }, testInfo) => {
    await open(page, worded(503, "the key gate is closed"));
    await pause(page, testInfo);
    await expectLine(page, testInfo, "not paused — the key gate is closed");
  });
});

test.describe("send check", () => {
  test("a rejected fetch says Orbit didn't answer", async ({ page }, testInfo) => {
    await open(page, lost);
    await sendCheck(page, testInfo);
    await expectLine(page, testInfo, "not sent — Orbit didn't answer. try again");
  });
});
