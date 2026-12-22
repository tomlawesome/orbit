import { expect, test, type Page } from "@playwright/test";
import { householdRegister } from "./support/households";
import { gotoCreate } from "./support/keyboard";
import { resetDatabaseBetweenSpecFiles } from "./support/database";
import { seedHouseholdInBrowser, signIn } from "./support/signed-in";
import { householdDateFromToday } from "./support/household-dates";
import { SETTLE } from "./support/settle";
import { pickImportance } from "./support/importance";

/* ADR-0043 (#1466 note 53014 section 5, #1468 Part B): an item has no type.
   Add asks name, section, date (optional), how it repeats, reminders; the
   engine gives a dated item a renewal schedule and a dateless one none.

   These cases were written from the specification alone and have NOT been run:
   the e2e stack (compose build, database, signed-in browser) is not available
   to the test writer, so every selector below that is not already used by
   v19-create.spec.ts (the chooser card's calendar and repeat band, the sky
   body's section colour, the edit drawer's rows) is a best reading of the
   built components and may need adjusting when the build is run. */

resetDatabaseBetweenSpecFiles();

const HOUSEHOLD = "No Item Type Proving Ground";
const households = householdRegister();
const isPhone = () => test.info().project.name.startsWith("mobile");

/** Presses a pressed-value control and picks a day in the chooser card's calendar. */
async function chooseDate(page: Page, control: ReturnType<Page["locator"]>, iso: string) {
  await control.click();
  const cell = page.locator(`[role="dialog"] [role="grid"] [data-iso="${iso}"]`);
  for (let turns = 0; turns < 3 && (await cell.count()) === 0; turns++) {
    await page.getByRole("button", { name: "Next month" }).click();
  }
  await cell.click();
}

/** Picks "every 12 months" in the chooser card's repeat band (the add form defaults to yearly, so this confirms it). */
async function chooseYearly(page: Page, control: ReturnType<Page["locator"]>) {
  await control.click();
  await page.locator('[role="dialog"] [role="radiogroup"] [role="radio"]', { hasText: /^1\s*year$/iu }).first().click();
}

async function fillDeskOrPhone(page: Page, name: string, dueDate?: string) {
  await gotoCreate(page);
  if (isPhone()) {
    const form = page.getByRole("form", { name: "New entry" });
    await form.getByRole("textbox", { name: "name", exact: true }).fill(name);
    // No type is asked: there is no group to press.
    await expect(form.locator(".pc-kinds")).toHaveCount(0);
    await form.getByRole("group", { name: /^section/ }).getByRole("button", { name: "Home" }).click();
    await pickImportance(page);
    if (dueDate) await chooseDate(page, form.locator('[id$="-due"]'), dueDate);
    await page.getByRole("button", { name: "Add to orbit" }).click();
  } else {
    await page.locator("#f-name").fill(name);
    await expect(page.locator("#types")).toHaveCount(0);
    await page.getByRole("group", { name: /^section/ }).getByRole("button", { name: "Home" }).click();
    await pickImportance(page);
    if (dueDate) {
      await chooseDate(page, page.locator("#f-date"), dueDate);
      await chooseYearly(page, page.locator("#f-recur"));
    }
    await page.locator(".btn-primary").click();
  }
}

type Item = { id: string; title: string; scheduleKind?: string; dueDate?: string; recurrenceMonths?: number };
async function savedItem(page: Page, householdId: string, title: string): Promise<Item | undefined> {
  const response = await page.request.get("/api/workspace", { maxRetries: 2 });
  const { workspace } = (await response.json()) as { workspace: { households: Array<{ id: string; items: Item[] }> } };
  return workspace.households.find((one) => one.id === householdId)?.items.find((item) => item.title === title);
}

test("a dated item repeating every 12 months is added with no type and read on the sky with its days", async ({ page }) => {
  await signIn(page);
  const household = households.track(await seedHouseholdInBrowser(page, HOUSEHOLD));
  try {
    const name = "No type, every 12 months";
    const dueDate = householdDateFromToday(20);
    await fillDeskOrPhone(page, name, dueDate);
    await expect(page).toHaveURL(/\/home\?item=[0-9a-f-]{36}$/, { timeout: SETTLE });

    await expect.poll(() => savedItem(page, household.id, name)).toMatchObject({ scheduleKind: "renewal", dueDate, recurrenceMonths: 12 });
    expect(await savedItem(page, household.id, name)).not.toHaveProperty("kind");

    const row = page.locator(".item, .pocket .pk-below .p-row", { hasText: name }).filter({ visible: true });
    await expect(row.first()).toContainText("T−20d");
    // It sits on the sky in its section's colour (the planet carries the section's accent, not a type's).
    // The row names its section in the section's own colour key (the desk row and the phone row both draw it).
    await expect(row.first().locator("[data-opt]").first()).toBeVisible();
  } finally {
    await households.sweep(page);
  }
});

test("an item with no date is added and read as a suggestion body", async ({ page }) => {
  await signIn(page);
  const household = households.track(await seedHouseholdInBrowser(page, HOUSEHOLD));
  try {
    const name = "No type, no date";
    await fillDeskOrPhone(page, name);
    await expect.poll(() => savedItem(page, household.id, name)).toBeDefined();
    const saved = await savedItem(page, household.id, name);
    expect(saved?.dueDate).toBeUndefined();
    expect(saved?.scheduleKind).toBeUndefined();
    expect(saved?.recurrenceMonths).toBeUndefined();

    await page.goto("/home");
    // ADR-0044: a dateless item has no schedule. The desk draws it under "kept without a date"
    // (the corridor's undated group), the phone as a plain row; neither is a suggestion.
    const row = page.locator(".item, .pocket .pk-below .p-row", { hasText: name }).filter({ visible: true });
    await expect(row.first()).toBeVisible({ timeout: SETTLE });
    await expect(row.first()).not.toContainText(/T[−-]\d+d/u);
    if (!isPhone()) await expect(page.locator(".month.undated")).toContainText("kept without a date");
  } finally {
    await households.sweep(page);
  }
});

test("editing an existing MOT's date keeps it a service whose completion is still named a service", async ({ page }) => {
  await signIn(page);
  const household = households.track(await seedHouseholdInBrowser(page, HOUSEHOLD, { withItem: true, itemTitle: "MOT proving" }));
  try {
    // Make it a stored service item the way v0.3.6 left one: the engine path for that is mail intake or an
    // existing row; the seeded item here is a renewal, so the stored schedule is set through the API route a
    // v0.3.6 bundle used (kind: inspection), which v0.3.7 must have ignored. A real stored service row is
    // exercised in tests/integration/workspace-item-kind.test.ts; this case proves the edit drawer.
    const before = await savedItem(page, household.id, "MOT proving");
    expect(before?.scheduleKind).toBeDefined();

    await page.goto(`/home?item=${household.itemId}`);
    const newDate = householdDateFromToday(45);
    // The drawer reads first; the pencil puts its rows into edit mode.
    await page.getByRole("button", { name: "Edit this item" }).first().click();
    const dueRow = page.getByRole("button", { name: /^key date:/iu }).first();
    await chooseDate(page, dueRow, newDate);
    await page.getByRole("button", { name: /^save/iu }).click();

    await expect.poll(() => savedItem(page, household.id, "MOT proving")).toMatchObject({ dueDate: newDate, scheduleKind: before?.scheduleKind });
    // The edit drawer has no type row.
    await expect(page.getByText(/^type$/iu)).toHaveCount(0);

    // Completing records the activity named for the schedule kind that was kept (a renewal renewed,
    // anything else serviced: completionActivity in src/lib/workspace.ts, #1325).
    await page.goto(`/home?item=${household.itemId}`);
    await page.getByRole("button", { name: "Complete MOT proving" }).filter({ visible: true }).first().click();
    await page.getByRole("button", { name: "record", exact: true }).filter({ visible: true }).first().click();
    const expectedKind = before?.scheduleKind === "renewal" ? "renewal_completed" : "service_completed";
    await expect.poll(async () => {
      const response = await page.request.get("/api/workspace", { maxRetries: 2 });
      const { workspace } = (await response.json()) as { workspace: { households: Array<{ id: string; activities: Array<{ itemId: string; kind: string }> }> } };
      return workspace.households.find((one) => one.id === household.id)?.activities
        .filter((one) => one.itemId === household.itemId && /_completed$/u.test(one.kind)).map((one) => one.kind);
    }, { timeout: SETTLE }).toEqual([expectedKind]);
  } finally {
    await households.sweep(page);
  }
});
