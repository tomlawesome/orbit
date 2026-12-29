import { expect, test } from "@playwright/test";

import { APP } from "../fidelity/pocket-states.js";
import { onPhone, signedIn } from "./a11y-support.js";
import { administration, openPerson } from "./administration-support.js";
import { guardedRoute } from "./workspace-writes.js";

/**
 * #1990, the lows that need a browser, written before the fixes. Desktop and
 * phone both run it. No screenshots: the words, tones and addresses only.
 *
 *  1. a passkey-only administrator who fails the proof on an administration
 *     act never sees the word "password" (B/W-F3);
 *  2. the Inbox relay line says the relay's real state: tone and words
 *     (H/W-R2), read from `data-tone` on the state line;
 *  3. the archive card, after a retry that answers archive_export_conflict,
 *     shows the running job and not "queued" (W-F7);
 *  4. the archive page opened plainly after an abandoned step-up shows no
 *     "back" notice; opened with ?stepup=archive_export it does, and the
 *     address loses the parameter (W-S2).
 */
test.use({ serviceWorkers: "block" });

/* ── 1. a passkey-only administrator, a failed proof ─────────────────── */
test("a passkey-only administrator refused on 'give admin access' is never told about a password (B/W-F3)", async ({ page }) => {
  const ACT = "PUT /api/admin/users";
  const orbit = await administration(page, { hasPassword: false }, {
    provider: "administrator_set",
    before: (one) => one.refuse(ACT, { status: 403, code: "recent_authentication_required", message: "Sign in again to do that" }),
  });
  const card = await openPerson(page, "Emma Harlow");
  await card.getByRole("button", { name: /^Give admin access/ }).click();
  /* handed to the provider and straight back: the same form, with no password field */
  const give = page.getByRole("button", { name: "give admin access", exact: true });
  await expect(give).toBeVisible();
  await expect(page.getByLabel("Your password")).toHaveCount(0);
  await give.click();
  await expect.poll(() => orbit.wrote(ACT).length).toBe(1);
  await expect(page.getByText("Sign in again to do that").first()).toBeVisible();
  await expect(page.getByText(/that isn[’']t your current password/)).toHaveCount(0);
  await expect(page.getByRole("complementary", { name: "Emma Harlow" }).getByText(/password/iu)).toHaveCount(0);
});

/* ── 2. the Inbox relay line ─────────────────────────────────────────── */
const ADDRESS = "ada.k3x9@relay.example.test";
/** The state line the reader sees: the desk's or the phone's. @param {import("@playwright/test").Page} page */
const stateLine = (page) => page.locator(".closedline .state:visible, .pki-relay-line .pki-state:visible").first();

/** @param {import("@playwright/test").Page} page @param {{ down?: boolean, address?: string, listening?: string, ingest?: string }} relay */
async function openInbox(page, relay, shown = stateLine(page)) {
  await page.route("**/api/settings/mail-relay**", (route) => (relay.down
    ? route.fulfill({ status: 500, json: { error: { message: "down" } } })
    : route.fulfill({ json: { relay: { address: relay.address ?? ADDRESS, listening: relay.listening ?? "connected · listening", ingest: relay.ingest ?? "on", lastReceivedLabel: "2 hours ago" } } })));
  await page.goto(`${APP}/inbox`, { waitUntil: "load" });
  await expect(shown).toBeVisible();
}

test.describe("the Inbox relay line follows the relay's state (H/W-R2)", () => {
  /** @type {Array<[string, Parameters<typeof openInbox>[1], string, string]>} */
  const STATES = [
    ["connected", {}, "on", "listening"],
    ["paused", { ingest: "paused" }, "warm", "paused · not collecting"],
    ["unavailable", { down: true }, "quiet", "Orbit couldn't read your relay"],
  ];
  for (const [name, relay, tone, words] of STATES) {
    test(`${name}: tone ${tone}, words "${words}"`, async ({ page }) => {
      await openInbox(page, relay);
      const line = stateLine(page);
      await expect(line).toHaveAttribute("data-tone", tone);
      await expect(line).toContainText(words);
      await expect(line).not.toContainText("connected ·");
      await expect(line.locator(".live, .ok")).toHaveCount(tone === "on" ? 1 : 0);
    });
  }
});

/* ── 3 and 4. the archive card ───────────────────────────────────────── */
const HARLOW = "hh-harlow-1";
const AT = `/household/${HARLOW}`;
const FAILED = { id: "job-1", status: "failed", bytesDone: null, bytesTotal: null, createdAt: "2026-11-25T10:00:00Z", failureCode: "worker_failed", failureMessage: "the disk was full", canRetry: true };
const RUNNING = { id: "job-2", status: "processing", bytesDone: 5, bytesTotal: 10, createdAt: "2026-11-25T10:01:00Z", failureCode: null, failureMessage: null, canRetry: true };
const CHALLENGE_REFUSAL = { error: { code: "recent_authentication_required", message: "Confirm it is you before making this change" } };

/** @param {import("@playwright/test").Page} page @param {boolean} phone */
const archiveCard = (page, phone) => (phone ? page.locator('section[data-hh="archive"]') : page.locator(".c-archive"));

test("after a retry that answers archive_export_conflict the card shows the running job, not 'queued' (W-F7)", async ({ page }, testInfo) => {
  const phone = onPhone(testInfo);
  let conflicted = false;
  await page.route(`${APP}/api/households/${HARLOW}/portable-archives`, guardedRoute(async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ json: { export: conflicted ? RUNNING : FAILED, latest: null } });
  }));
  await page.route(`${APP}/api/households/${HARLOW}/portable-archives/job-1/retry`, guardedRoute(async (route) => {
    if (!route.request().postDataJSON().currentPassword) return route.fulfill({ status: 403, json: CHALLENGE_REFUSAL });
    conflicted = true;
    return route.fulfill({ status: 409, json: { error: { code: "archive_export_conflict", message: "That export has moved on" } } });
  }));
  await signedIn(AT, "any-dialect")(page);
  const card = archiveCard(page, phone);
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "try again" }).click();
  const challenge = phone ? page.getByRole("dialog", { name: /Confirm it.s you/ }) : card.locator(".challenge");
  await expect(challenge).toBeVisible();
  await challenge.getByLabel("your password").fill("my-account-password");
  await challenge.getByRole("button", { name: "confirm and carry on" }).click();
  await expect(challenge).toHaveCount(0);
  await expect(card.getByText(/writing the archive/)).toBeVisible();
  await expect(card.getByText(/queued/)).toHaveCount(0);
});

test.describe("the step-up's way back is named in the address (W-S2)", () => {
  test("opened plainly after an abandoned step-up: no 'back' notice", async ({ page }, testInfo) => {
    const phone = onPhone(testInfo);
    await page.route(`${APP}/api/auth/methods`, (route) => route.fulfill({ json: { local: { set: false, changedAt: null }, oidc: [] } }));
    /* the provider cannot be reached: the step-up was started and not finished */
    await page.route(`${APP}/api/auth/step-up/start`, (route) => route.fulfill({ status: 500, json: { error: { message: "provider down" } } }));
    await page.route(`${APP}/api/households/${HARLOW}/portable-archives`, guardedRoute(async (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: { export: null, latest: null } });
      return route.fulfill({ status: 403, json: CHALLENGE_REFUSAL });
    }));
    await signedIn(AT, "any-dialect")(page);
    const card = archiveCard(page, phone);
    await card.getByRole("button", { name: phone ? "export this system" : "write an archive →" }).click();
    await card.getByLabel("a passphrase for the file").fill("correct-horse-battery-staple");
    await card.getByLabel("the passphrase again").fill("correct-horse-battery-staple");
    const act = card.getByRole("button", { name: /write the archive/ }).first();
    await act.click();
    await act.click();
    await page.getByRole("button", { name: "confirm with your identity provider →" }).click();
    await expect(page.getByText("provider down")).toBeVisible();
    await page.goto(`${APP}${AT}`, { waitUntil: "load" });
    await expect(page.getByRole("heading", { level: 1, name: "Harlow Home" })).toBeVisible();
    await expect(archiveCard(page, phone)).toBeVisible();
    await expect(page.getByText(/back from signing in again/)).toHaveCount(0);
  });

  for (const intent of ["archive_export", "archive_import"]) {
    test(`opened with ?stepup=${intent}: the notice shows and the address loses the parameter`, async ({ page }, testInfo) => {
      const phone = onPhone(testInfo);
      await signedIn(AT, "any-dialect")(page);
      await page.goto(`${APP}${AT}?stepup=${intent}`, { waitUntil: "load" });
      await expect(archiveCard(page, phone)).toBeVisible();
      /* Both layouts are in the page; the reader sees one of them. */
      await expect(page.getByText(/back from signing in again/).filter({ visible: true }).first()).toBeVisible();
      await expect.poll(() => new URL(page.url()).searchParams.has("stepup")).toBe(false);
      expect(new URL(page.url()).pathname).toBe(AT);
    });
  }

  test("an unknown ?stepup= value shows no notice", async ({ page }, testInfo) => {
    const phone = onPhone(testInfo);
    await signedIn(AT, "any-dialect")(page);
    await page.goto(`${APP}${AT}?stepup=archive_other`, { waitUntil: "load" });
    await expect(archiveCard(page, phone)).toBeVisible();
    await expect(page.getByText(/back from signing in again/)).toHaveCount(0);
  });
});

/* ── 5. the empty Inbox: the slot and the phone's dish (R5) ───────────── */
/** An Inbox with nothing waiting and the relay as given. @param {import("@playwright/test").Page} page @param {{ down?: boolean, ingest?: string, address?: string, listening?: string }} relay */
async function openEmptyInbox(page, relay) {
  await page.route("**/api/imap-inbox", (route) => route.fulfill({ json: { receipts: [], filed: [] } }));
  /* With nothing waiting the relay stands open, so there is no one-line state to wait for. */
  await openInbox(page, relay, emptySlot(page));
}
/** The slot the reader sees: the desk's or the phone's. @param {import("@playwright/test").Page} page */
const emptySlot = (page) => page.locator(".g-review .slot:visible, .pki-empty-slot:visible").first();

test.describe("the empty Inbox's slot and the phone's dish follow the relay (R5)", () => {
  test("a connected relay: the dish is listening", async ({ page }) => {
    await openEmptyInbox(page, {});
    await expect(emptySlot(page)).toContainText("the dish is listening — nothing waiting");
  });

  for (const [name, relay] of /** @type {Array<[string, Parameters<typeof openEmptyInbox>[1]]>} */ ([
    ["paused", { ingest: "paused" }],
    ["unavailable", { down: true }],
  ])) {
    test(`${name}: the slot says only that nothing is waiting`, async ({ page }) => {
      await openEmptyInbox(page, relay);
      await expect(emptySlot(page)).toContainText("nothing waiting");
      await expect(emptySlot(page)).not.toContainText("listening");
    });
  }

  /* The phone's header dish: still = a steady warm dot, no rings; off = a hollow dim dot, no rings; loading stays `quiet`. */
  for (const [name, relay, look] of /** @type {Array<[string, Parameters<typeof openEmptyInbox>[1], "still" | "off"]>} */ ([
    ["paused", { ingest: "paused" }, "still"],
    ["unavailable", { down: true }, "off"],
  ])) {
    test(`${name}: the phone's dish looks ${look}`, async ({ page }, testInfo) => {
      test.skip(!onPhone(testInfo), "the phone's header dish");
      await openEmptyInbox(page, relay);
      const dish = page.locator(".pki-dish");
      await expect(dish).toHaveClass(new RegExp(`\\b${look}\\b`));
      await expect(dish).not.toHaveClass(/\bquiet\b/);
      /* no rings: each is hidden or not animated */
      for (const ring of await dish.locator("span").all()) {
        const shown = await ring.evaluate((el) => { const style = getComputedStyle(el); return style.display !== "none" && style.animationName !== "none"; });
        expect(shown, "a ring is still going out").toBe(false);
      }
      const dot = await dish.locator("i").evaluate((el) => { const style = getComputedStyle(el); return { background: style.backgroundColor, border: style.borderTopWidth }; });
      if (look === "off") {
        expect(dot.background, "a hollow dot").toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
        expect(dot.border).not.toBe("0px");
      } else {
        expect(dot.background, "a filled warm dot").not.toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
      }
    });
  }
});
