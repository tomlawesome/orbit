/*
 * Systems, Documents and This Orbit, in a real browser (#2131, owner
 * decisions 19 and 52). Every word and request is in
 * tests/unit/administration-systems-2131.test.mjs and
 * administration-documents-orbit-2131.test.mjs.
 */
import { expect, test } from "@playwright/test";

import { administration, open, PASSWORD, SCENES } from "./administration-support.js";

const LIFECYCLE = "POST /api/households/hh-allotment/lifecycle";

test("a deleted system comes back with one press", async ({ page }) => {
  const orbit = await administration(page, SCENES.systems);
  await open(page, "Systems");
  await expect(page.getByText("Deleted. Gone for good on 2 January")).toBeVisible();
  await page.getByRole("button", { name: /^restore/ }).dblclick();
  await expect(page.getByText("Deleted. Gone for good on 2 January")).toBeHidden();
  expect(orbit.wrote(LIFECYCLE)).toEqual([{ action: "restore" }]);
});

test("a deleted system is only gone for good once its name is typed", async ({ page }) => {
  const orbit = await administration(page, SCENES.systems);
  await open(page, "Systems");
  await page.getByRole("button", { name: /^delete now…/ }).dblclick();
  await expect(page.getByText("Delete The Allotment now?")).toBeVisible();
  const name = page.getByLabel("Type The Allotment to confirm");
  await name.fill("Allotment");
  await name.press("Enter");
  expect(orbit.sent).toEqual([]);
  await name.fill("The Allotment");
  await page.getByRole("button", { name: "delete for good" }).dblclick();
  await expect(page.getByText("Deleted. Gone for good on 2 January")).toBeHidden();
  expect(orbit.wrote(LIFECYCLE)).toEqual([{ action: "hard_delete", confirmation: "The Allotment" }]);
  await expect.poll(() => page.evaluate(() => document.activeElement !== document.body), "the keyboard still has a place").toBe(true);
});

test("a new system is made for the owner picked", async ({ page }) => {
  const orbit = await administration(page);
  await open(page, "Systems");
  await page.getByRole("button", { name: "new system" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Shed");
  const owner = page.getByRole("button", { name: /^Owner/ });
  const chooser = page.getByRole("dialog", { name: /^Choose /i });
  await owner.press("Enter");
  await expect(chooser).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(chooser).toBeHidden();
  await expect(owner, "Esc closes the chooser, not the form").toBeFocused();
  await owner.press("Enter");
  await chooser.getByRole("radio", { name: /^Sue Harlow/ }).click();
  await expect(chooser).toBeHidden();
  await expect(owner).toBeFocused();
  await expect(owner).toContainText("Sue Harlow");
  await page.getByLabel("Your password").fill(PASSWORD);
  await page.getByRole("button", { name: "create it" }).dblclick();
  await expect(page.getByRole("button", { name: "new system" })).toBeVisible();
  expect(orbit.wrote("POST /api/admin/systems")).toEqual([{ name: "Shed", ownerId: "u-sue", currentPassword: PASSWORD }]);
});

test("a document that couldn't be read is tried again", async ({ page }) => {
  const orbit = await administration(page, SCENES.trouble);
  await open(page, "Documents");
  await page.getByRole("button", { name: "Retry reading text, job 4c1e", exact: true }).dblclick();
  await expect(page.getByRole("button", { name: "Retry reading text, job 4c1e", exact: true })).toBeHidden();
  expect(orbit.sent).toHaveLength(1);
});

test("a limit is changed in place, and the keyboard goes back to it", async ({ page }) => {
  await administration(page);
  await open(page, "Documents");
  const change = page.getByRole("button", { name: "change largest document" });
  await change.press("Enter");
  await page.getByLabel("Largest document, in MB").fill("80");
  await page.keyboard.press("Enter");
  await expect(page.getByText("80 MB")).toBeVisible();
  await expect(change).toBeFocused();
});

test("the public contact is set in place", async ({ page }) => {
  const orbit = await administration(page);
  await open(page, "This Orbit");
  await page.getByRole("button", { name: "set public contact" }).click();
  await page.getByLabel("Address").fill("help@harlow.example");
  await page.getByRole("button", { name: "save" }).dblclick();
  await expect(page.getByText("help@harlow.example")).toBeVisible();
  expect(orbit.wrote("POST /api/admin/contact")).toEqual([{ action: "set", expectedVersion: 1, address: "help@harlow.example" }]);
});
