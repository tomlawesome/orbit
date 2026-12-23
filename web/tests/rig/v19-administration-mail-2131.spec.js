/*
 * Mail on the administration screen, in a real browser (#2131, owner
 * decisions 46, 50 and 52). Every word and request is
 * tests/unit/administration-mail-2131.test.mjs.
 */
import { expect, test } from "@playwright/test";

import { administration, focusIsIn, open, SCENES } from "./administration-support.js";

test("setting up the mailbox and then sending through it, from nothing", async ({ page }) => {
  const orbit = await administration(page, SCENES.mailnew);
  await open(page, "Mail");
  await page.getByRole("button", { name: "set up the mailbox" }).click();
  await focusIsIn(page.locator("form").filter({ has: page.getByLabel("Its address") }));
  await page.getByRole("group", { name: "Mail provider" }).getByRole("button", { name: "Mailcow" }).click();
  await page.getByLabel("Its address").fill("orbit@harlow.example");
  await page.getByLabel("Its password").fill("a-made-up-mailbox-password");
  await page.getByLabel("Mail server").fill("mail.harlow.example");
  await page.getByRole("button", { name: "check and save" }).dblclick();
  await expect(page.getByText("Collecting from orbit@harlow.example.")).toBeVisible();
  expect(orbit.wrote("POST /api/admin/mailbox")).toHaveLength(1);

  await page.getByRole("button", { name: "set up sending" }).click();
  await expect(page.getByRole("group", { name: "Send through" }).getByRole("button", { name: "The mailbox’s account" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "check and save" }).dblclick();
  await expect(page.getByText("Sending as orbit@harlow.example.")).toBeVisible();
  expect(orbit.wrote("POST /api/admin/sending")).toHaveLength(1);
});

test("a test's result comes up beside its button, and the button keeps the keyboard", async ({ page }) => {
  const orbit = await administration(page);
  await open(page, "Mail");
  orbit.state.probes.relay = { result: "available", at: "2026-12-21T10:42:00.000Z" };
  const button = page.getByRole("button", { name: "test outgoing mail" });
  await button.press("Enter");
  const result = page.getByRole("status").filter({ hasText: "The test passed just now." });
  await expect(result).toBeVisible();
  await expect(button).toBeFocused();
  const [a, b] = [await button.boundingBox(), await result.boundingBox()];
  expect(Math.abs((a?.y ?? 0) - (b?.y ?? 0)), "within a few lines of the button").toBeLessThan(140);
});

test("changing every address asks, with the days to keep the old ones", async ({ page }) => {
  const orbit = await administration(page);
  await open(page, "Mail");
  await page.getByRole("button", { name: "More for the mailbox" }).click();
  await page.getByRole("button", { name: /^Change every system’s address/ }).dblclick();
  const ask = page.getByRole("alertdialog", { name: "Give every system a new address?" });
  await expect(ask).toBeVisible();
  await focusIsIn(ask);
  expect(orbit.sent).toEqual([]);
  await ask.getByLabel("Keep the old ones working for, in days").fill("0");
  await ask.getByRole("button", { name: "change every address" }).dblclick();
  await expect(ask).toBeHidden();
  expect(orbit.wrote("POST /api/admin/mailbox")).toEqual([{ action: "rotate_alias_key", expectedVersion: 3, graceDays: 0 }]);
});

test("the folds open and close by keyboard", async ({ page }) => {
  await administration(page);
  await open(page, "Mail");
  for (const fold of [page.getByRole("button", { name: "More for the mailbox" }), page.getByRole("button", { name: "Connection details" }).first(), page.getByRole("button", { name: "Connection details" }).last()]) {
    await expect(fold).toHaveAttribute("aria-expanded", "false");
    await fold.press("Enter");
    await expect(fold).toHaveAttribute("aria-expanded", "true");
    await expect(fold).toBeFocused();
    await fold.press("Enter");
    await expect(fold).toHaveAttribute("aria-expanded", "false");
  }
});
