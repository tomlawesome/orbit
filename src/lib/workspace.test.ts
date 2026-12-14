import { describe, expect, it } from "vitest";
import { AppError } from "./errors";
import { activeHousehold, createEmptyWorkspace, createHousehold, householdWorkspaceSchema, initialScheduleKind, parseWorkspaceCommand, workspaceCommandSchema, workspaceItemSchema, workspaceSchema } from "./workspace";
import { COST_MINOR_MAX, NOTES_MAX, RECURRENCE_MAX, REMINDER_DAYS_MAX, REMINDER_MAX, TITLE_MAX, defaultSections } from "./domain";

const defaultSectionsForTest = () => defaultSections.map((section) => ({ ...section }));

describe("household workspace", () => {
  it("starts with no sample records and requires first-run setup", () => {
    const initial = createEmptyWorkspace();
    const household = activeHousehold(initial);

    expect(initial.householdLanding).toBe("choose");
    expect(household.items).toEqual([]);
    expect(household.activities).toEqual([]);
    expect(household.onboardingComplete).toBe(false);
  });

  it("refuses a next due date sent with a completion (#1324)", () => {
    const command = {
      type: "item.complete",
      householdId: "our-home",
      itemId: "car-insurance",
      expectedVersion: 1,
      completedDate: "2026-07-25",
      activity: { id: "a", itemId: "car-insurance", occurredAt: "2026-07-25T10:00:00.000Z" },
    };
    expect(parseWorkspaceCommand(command)).toMatchObject({ type: "item.complete", completedDate: "2026-07-25" });

    for (const sent of [
      { ...command, nextDate: "2027-07-25" },
      { ...command, activity: { ...command.activity, nextDate: "2027-07-25" } },
    ]) {
      expect(() => parseWorkspaceCommand(sent)).toThrow(AppError);
      try {
        parseWorkspaceCommand(sent);
      } catch (error) {
        expect(error).toMatchObject({ code: "invalid_command", status: 400 });
        expect((error as Error).message).toMatch(/does not send the next due date/);
      }
      // The schema on its own refuses it too, rather than quietly dropping it.
      expect(workspaceCommandSchema.safeParse(sent).success).toBe(false);
    }
  });

  describe("an item carries intent, and the engine refuses in the member's words (#1325)", () => {
    const upsert = (item: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
      type: "item.upsert",
      householdId: "our-home",
      item: { id: "mot", sectionId: "garage", title: "MOT", currency: "GBP", dueDate: "2026-11-02", recurrenceMonths: 12, ...item },
      ...extra,
    });
    const refusalOf = (input: unknown) => {
      try {
        parseWorkspaceCommand(input);
      } catch (error) {
        return error as AppError;
      }
      return null;
    };

    it("parses an item with no kind beside it", () => {
      const parsed = parseWorkspaceCommand(upsert()) as { kind?: unknown };
      expect(parsed).toMatchObject({ type: "item.upsert", item: { title: "MOT" } });
      expect(parsed.kind).toBeUndefined();
    });

    it("accepts an item with no kind, with or without a date or repeat (ADR-0043; no item_kind_missing)", () => {
      for (const item of [
        { dueDate: "2026-11-02", recurrenceMonths: undefined },
        { dueDate: "2026-11-02", recurrenceMonths: 12 },
        { dueDate: undefined, recurrenceMonths: undefined },
      ]) {
        expect(refusalOf(upsert(item))).toBeNull();
      }
      // A repeat with no date is still refused, for its own reason.
      expect(refusalOf(upsert({ dueDate: undefined, recurrenceMonths: 12 }))).toMatchObject({ status: 422, code: "repeat_needs_date" });
    });

    it("tolerates a kind sent by an older cached bundle, and refuses nothing for it", () => {
      for (const kind of ["inspection", "document", "suggestion", "service", "renewal"]) {
        expect(refusalOf(upsert({}, { kind }))).toBeNull();
      }
    });

    it("still refuses a kind sent on the item itself", () => {
      const sent = upsert({ kind: "inspection" });
      expect(refusalOf(sent)).toMatchObject({ code: "invalid_command", status: 400 });
      expect(workspaceCommandSchema.safeParse(sent).success).toBe(false);
    });

    it.each(["scheduleKind", "subtype", "status"])("refuses a client-sent %s, in the new words", (field) => {
      const sent = upsert({ [field]: field === "status" ? "active" : "service" });
      expect(refusalOf(sent)).toMatchObject({ code: "invalid_command", status: 400 });
      expect(refusalOf(sent)?.message).toMatch(/from the date and the repeat/);
      expect(refusalOf(sent)?.message).not.toMatch(/from the kind/);
      // The schema on its own refuses it too, rather than quietly dropping it.
      expect(workspaceCommandSchema.safeParse(sent).success).toBe(false);
    });

    it("refuses a missing name, section, bad cost, dateless repeat and too many reminders in the member's words", () => {
      expect(refusalOf(upsert({ title: " " }))).toMatchObject({ status: 422, code: "item_name_missing", message: "not yet — give it a name" });
      expect(refusalOf(upsert({ sectionId: null }))).toMatchObject({ code: "item_section_missing", message: "not yet — choose a section" });
      expect(refusalOf(upsert({ cost: "12,50" }))).toMatchObject({ code: "cost_format", message: "not yet — use a dot for pence, for example 12.50" });
      expect(refusalOf(upsert({ dueDate: undefined }))).toMatchObject({ code: "repeat_needs_date" });
      expect(refusalOf(upsert({ reminderDays: [1, 2, 3, 4, 5, 6, 7, 8, 9] }))).toMatchObject({ message: "not yet — at most 8 reminders" });
      expect(refusalOf(upsert({ reminderDays: [366] }))).toMatchObject({ message: "not yet — a reminder is at most 365 days before" });
    });

    it("reads a typed cost into minor units, and refuses one sent both ways", () => {
      expect(parseWorkspaceCommand(upsert({ cost: "£1,250.50" }))).toMatchObject({ item: { costMinor: 125050 } });
      expect((parseWorkspaceCommand(upsert({ cost: "" })) as { item: object }).item).not.toHaveProperty("costMinor");
      expect(refusalOf(upsert({ cost: "12", costMinor: 1200 }))).toMatchObject({ code: "invalid_command" });
    });

    it("reads a completion's typed cost, onto its activity too, and asks for its day", () => {
      const complete = {
        type: "item.complete", householdId: "our-home", itemId: "car-insurance", expectedVersion: 1, completedDate: "2026-07-25",
        activity: { id: "a", itemId: "car-insurance", occurredAt: "2026-07-25T10:00:00.000Z" },
      };
      expect(parseWorkspaceCommand({ ...complete, cost: "£610" })).toMatchObject({ costMinor: 61000, activity: { costMinor: 61000 } });
      expect(refusalOf({ ...complete, cost: "6,10" })).toMatchObject({ code: "cost_format" });
      expect(refusalOf({ ...complete, completedDate: "" })).toMatchObject({ code: "completed_date_missing", message: "not yet — choose the day it was done" });
    });
  });

  describe("activity kinds are the engine's (#1325)", () => {
    const status = (to: "active" | "cancelled", extra: Record<string, unknown> = {}) => ({
      type: "item.status", householdId: "our-home", itemId: "car-insurance", expectedVersion: 1, status: to,
      activity: { id: `status-${to}`, itemId: "car-insurance", occurredAt: "2026-07-25T10:00:00.000Z", ...extra },
    });

    it.each(["item.upsert", "item.archive", "item.reschedule", "item.snooze"])("refuses a kind sent on %s", (type) => {
      const activity = { id: "a", itemId: "car-insurance", kind: "updated", occurredAt: "2026-07-25T10:00:00.000Z" };
      const command = type === "item.upsert"
        ? { type, householdId: "our-home", item: { id: "car-insurance", sectionId: "home", title: "Car", currency: "GBP" }, activity }
        : { type, householdId: "our-home", itemId: "car-insurance", expectedVersion: 1, dueDate: "2026-09-01", snoozedUntil: "2026-08-01", activity };
      expect(() => parseWorkspaceCommand(command)).toThrow(/does not send its activity's kind/);
      expect(workspaceCommandSchema.safeParse(command).success).toBe(false);
    });

    describe("a client never decides the item's kind (#1346)", () => {
      const at = "2026-07-25T10:00:00.000Z";
      const renewal = (item: Record<string, unknown> = {}) => ({
        type: "item.upsert",
        householdId: "our-home",
        kind: "renewal",
        item: { id: "boiler", sectionId: "home", title: "Boiler", currency: "GBP", dueDate: "2026-11-02", recurrenceMonths: 12, ...item },
        activity: { id: `act-${String(item.version ?? 1)}`, itemId: "boiler", occurredAt: at },
      });
      /* The pure reducer is gone (#1347), so the command schema is the only
         door a client's item reaches the engine through: a kind on the item
         is refused there, or dropped before anything reads it. */
      const parsedKind = (input: unknown) => {
        try {
          return { refused: false, kind: (parseWorkspaceCommand(input) as { item: { kind?: unknown } }).item.kind };
        } catch {
          return { refused: true, kind: undefined }; // refused as invalid input, which is allowed
        }
      };

      it.each(["document", "suggestion", "inspection", "service", "nonsense", null])(
        "a create that sends kind %j on the item is refused or the kind is dropped",
        (sent) => {
          expect(parsedKind(renewal()).refused).toBe(false);
          expect(parsedKind(renewal({ kind: sent })).kind).toBeUndefined();
        },
      );

      it("an update that sends a disagreeing kind is refused or the kind is dropped", () => {
        expect(parsedKind(renewal({ version: 2, title: "Boiler plan" })).refused).toBe(false);
        expect(parsedKind(renewal({ version: 2, title: "Boiler plan", kind: "document" })).kind).toBeUndefined();
      });

      it("the command schema does not pass a client's kind through on the item", () => {
        const parsed = workspaceCommandSchema.safeParse(renewal({ kind: "document" }));
        if (!parsed.success) return;
        expect((parsed.data as { item: { kind?: unknown } }).item.kind).toBeUndefined();
      });
    });

    it("refuses a kind sent on a completion or a status change", () => {
      expect(() => parseWorkspaceCommand(status("cancelled", { kind: "cancelled" }))).toThrow(/does not send its activity's kind/);
      expect(() => parseWorkspaceCommand({
        type: "item.complete", householdId: "our-home", itemId: "car-insurance", expectedVersion: 1, completedDate: "2026-07-25",
        activity: { id: "a", itemId: "car-insurance", kind: "renewal_completed", occurredAt: "2026-07-25T10:00:00.000Z" },
      })).toThrow(/does not send its activity's kind/);
    });
  });

  it("requires a date when a renewal or service schedule is selected", () => {
    expect(workspaceItemSchema.safeParse({
      id: "boiler",
      sectionId: "home",
      title: "Boiler",
      currency: "GBP",
      status: "active",
      scheduleKind: "service",
    }).success).toBe(false);
  });

  it("preserves no-schedule state when editing an unscheduled item", () => {
    expect(initialScheduleKind()).toBe("renewal");
    expect(initialScheduleKind({ scheduleKind: "service" })).toBe("service");
    expect(initialScheduleKind({ scheduleKind: undefined })).toBe("none");

    const scheduleKind = initialScheduleKind({ scheduleKind: undefined });
    expect(workspaceItemSchema.safeParse({
      id: "unscheduled-item",
      sectionId: "home",
      title: "Unscheduled item",
      currency: "GBP",
      status: "active",
      scheduleKind: scheduleKind === "none" ? undefined : scheduleKind,
    }).success).toBe(true);
  });

  it("requires a positive expected version for item transitions", () => {
    const command = {
      type: "item.archive",
      householdId: "household",
      itemId: "item",
      activity: {
        id: "activity",
        itemId: "item",
        occurredAt: "2026-07-25T10:00:00.000Z",
      },
    };

    expect(workspaceCommandSchema.safeParse(command).success).toBe(false);
    expect(workspaceCommandSchema.safeParse({ ...command, expectedVersion: 0 }).success).toBe(false);
    expect(workspaceCommandSchema.safeParse({ ...command, expectedVersion: 1 }).success).toBe(true);
  });

  /*
   * THE ARRIVAL'S CREATE (#410, §15 — "first-run asks three things only").
   * The card knows a name, a time zone and a currency; the sections are the
   * server's, so there is one place that decides what a new system starts with.
   */
  describe("household.create from the arrival's three answers", () => {
    const threeAnswers = {
      type: "household.create",
      household: {
        id: "11111111-2222-3333-4444-555555555555",
        name: "Harlow Home",
        timezone: "Europe/London",
        currency: "GBP",
        onboardingComplete: true,
      },
    };

    it("applies the default sections when the payload carries none", () => {
      const parsed = workspaceCommandSchema.parse(threeAnswers);
      expect(parsed.type).toBe("household.create");
      if (parsed.type !== "household.create") throw new Error("unreachable");
      expect(parsed.household.sections.map((section) => section.name))
        .toEqual(["Home", "Vehicles", "Devices", "Services"]);
      /* each default gets its own identity, never the shared slug-as-id */
      expect(new Set(parsed.household.sections.map((section) => section.id)).size).toBe(4);
      expect(parsed.household.sections.map((section) => section.id))
        .not.toContain("home");
    });

    it("fills the rest of the household the browser cannot know", () => {
      const parsed = workspaceCommandSchema.parse(threeAnswers);
      if (parsed.type !== "household.create") throw new Error("unreachable");
      expect(parsed.household).toMatchObject({
        memberCount: 1,
        canManage: true,
        onboardingComplete: true,
        items: [],
      });
    });

    it("still takes the shipped dashboard's whole household unchanged", () => {
      const household = createHousehold({ id: "22222222-3333-4444-5555-666666666666", name: "The cottage" });
      const parsed = workspaceCommandSchema.parse({ type: "household.create", household });
      if (parsed.type !== "household.create") throw new Error("unreachable");
      expect(parsed.household.sections).toEqual(household.sections);
    });

    it("bounds the words it is given", () => {
      const tooLong = { ...threeAnswers.household, name: "x".repeat(61) };
      expect(workspaceCommandSchema.safeParse({ type: "household.create", household: tooLong }).success).toBe(false);
      const noName = { ...threeAnswers.household, name: "   " };
      expect(workspaceCommandSchema.safeParse({ type: "household.create", household: noName }).success).toBe(false);
      const badCurrency = { ...threeAnswers.household, currency: "POUNDS" };
      expect(workspaceCommandSchema.safeParse({ type: "household.create", household: badCurrency }).success).toBe(false);
      const emptySections = { ...threeAnswers.household, sections: [] };
      expect(workspaceCommandSchema.safeParse({ type: "household.create", household: emptySections }).success).toBe(false);
    });
  });

  describe("the engine validates what it stores (#1333)", () => {
    const base = { householdId: "our-home", itemId: "mot", expectedVersion: 1 };
    const activity = { id: "a-1", itemId: "mot", occurredAt: "2026-07-01T10:00:00.000Z" };
    const refused = (input: unknown) => {
      let failure: unknown = null;
      try {
        parseWorkspaceCommand(input);
      } catch (error) {
        failure = error;
      }
      return failure !== null;
    };
    const upsertWith = (item: Record<string, unknown>) => ({
      type: "item.upsert",
      householdId: "our-home",
      item: { id: "mot", sectionId: "garage", title: "MOT", currency: "GBP", dueDate: "2026-11-02", ...item },
    });
    const setupWith = (changes: Record<string, unknown>) => ({
      type: "household.update",
      householdId: "our-home",
      name: "Home",
      timezone: "Europe/London",
      currency: "GBP",
      ...changes,
    });

    it.each(["2026-02-31", "2026-13-45", "2027-02-29", "2026-04-31", "2026-00-10", "2026-01-00"])(
      "refuses %s as a due, snooze or completed date",
      (date) => {
        expect(refused({ type: "item.reschedule", ...base, dueDate: date, activity })).toBe(true);
        expect(refused({ type: "item.snooze", ...base, snoozedUntil: date, activity })).toBe(true);
        expect(refused({ type: "item.complete", ...base, completedDate: date, activity })).toBe(true);
        expect(refused(upsertWith({ dueDate: date }))).toBe(true);
        expect(refused(upsertWith({ snoozedUntil: date }))).toBe(true);
      },
    );

    it.each(["2028-02-29", "2026-12-31", "2000-02-29"])("accepts the real day %s", (date) => {
      expect(refused({ type: "item.reschedule", ...base, dueDate: date, activity })).toBe(false);
      expect(refused(upsertWith({ dueDate: date }))).toBe(false);
    });

    it.each(["1900-02-29", "2100-02-29"])("applies the century rule: %s is not a day", (date) => {
      expect(refused({ type: "item.reschedule", ...base, dueDate: date, activity })).toBe(true);
    });

    it.each(["ZZZ", "gbp", "GB", "£££", "GBPP", "XXX"])("refuses %s as a currency everywhere one is stored", (currency) => {
      expect(refused(upsertWith({ currency }))).toBe(true);
      expect(refused(setupWith({ currency }))).toBe(true);
      expect(refused({ ...setupWith({ currency }), type: "household.setup", sections: defaultSectionsForTest() })).toBe(true);
      expect(refused({ type: "household.create", household: { id: "h-1", name: "Home", timezone: "Europe/London", currency } })).toBe(true);
    });

    it.each(["GBP", "EUR", "USD", "JPY"])("accepts the currency %s", (currency) => {
      expect(refused(upsertWith({ currency }))).toBe(false);
      expect(refused(setupWith({ currency }))).toBe(false);
    });

    it.each(["Not/AZone", "America/New York", "Mars/Olympus", "Europe/London ", "GMT+1"])("refuses %s as a time zone", (timezone) => {
      expect(refused(setupWith({ timezone }))).toBe(true);
      expect(refused({ ...setupWith({ timezone }), type: "household.setup", sections: defaultSectionsForTest() })).toBe(true);
      expect(refused({ type: "household.create", household: { id: "h-1", name: "Home", timezone, currency: "GBP" } })).toBe(true);
    });

    it.each(["Europe/London", "America/New_York", "Asia/Kolkata", "Asia/Calcutta", "UTC"])(
      "accepts %s as a time zone, UTC and the zones the platform names under another spelling included",
      (timezone) => {
        expect(refused(setupWith({ timezone }))).toBe(false);
      },
    );

    it("reads what is already stored: a zone, currency or activity date the write path would refuse still parses (#1333)", () => {
      const stored = {
        version: 1,
        householdLanding: "active",
        activeHouseholdId: "our-home",
        households: [{
          id: "our-home", name: "Home", timezone: "America/New York", currency: "ZZZ", memberCount: 1,
          sections: defaultSectionsForTest().map((section) => ({ ...section, id: section.name })),
          items: [{ id: "mot", sectionId: "Home", title: "MOT", currency: "XXX", status: "active" }],
          activities: [{ id: "a-1", itemId: "mot", kind: "updated", occurredAt: "2026-07-01T10:00:00.000Z", effectiveDate: "2026-02-31" }],
        }],
      };
      const parsed = workspaceSchema.parse(stored);
      expect(parsed.households[0]).toMatchObject({ timezone: "America/New York", currency: "ZZZ" });
      expect(parsed.households[0].items[0].currency).toBe("XXX");
      expect(parsed.households[0].activities[0].effectiveDate).toBe("2026-02-31");
      // ...while the same values are refused as a write.
      expect(workspaceItemSchema.safeParse({ ...stored.households[0].items[0] }).success).toBe(false);
      expect(refused(setupWith({ timezone: "America/New York" }))).toBe(true);
    });

    it("builds the item bounds from the numbers domain.ts exports", () => {
      expect(refused(upsertWith({ title: "x".repeat(TITLE_MAX) }))).toBe(false);
      expect(refused(upsertWith({ title: "x".repeat(TITLE_MAX + 1) }))).toBe(true);
      expect(refused(upsertWith({ notes: "x".repeat(NOTES_MAX + 1) }))).toBe(true);
      expect(refused(upsertWith({ costMinor: COST_MINOR_MAX }))).toBe(false);
      expect(refused(upsertWith({ costMinor: COST_MINOR_MAX + 1 }))).toBe(true);
      expect(refused(upsertWith({ recurrenceMonths: RECURRENCE_MAX }))).toBe(false);
      expect(refused(upsertWith({ recurrenceMonths: RECURRENCE_MAX + 1 }))).toBe(true);
      // The intent schema reads 0 as "once": the member clearing a repeat.
      expect(refused(upsertWith({ recurrenceMonths: 0 }))).toBe(false);
      expect(refused(upsertWith({ reminderDays: Array.from({ length: REMINDER_MAX }, (_, day) => day) }))).toBe(false);
      expect(refused(upsertWith({ reminderDays: [REMINDER_DAYS_MAX] }))).toBe(false);
    });

    it("pins the numbers themselves, so a change to one is a decision", () => {
      expect([TITLE_MAX, NOTES_MAX, COST_MINOR_MAX, RECURRENCE_MAX, REMINDER_MAX, REMINDER_DAYS_MAX])
        .toEqual([100, 2_000, 100_000_000, 120, 8, 365]);
    });
  });
});

describe("the twelve-section limit (#1391)", () => {
  // Four shipped plus eight of the household's own. Behaviour at the line, at
  // every boundary the engine enforces it; that the line is one shared
  // constant is section-limit-constant.test.ts and tests/unit/section-limit.test.mjs.
  const sectionsOf = (count: number) => Array.from({ length: count }, (_, index) => ({
    id: `section-${index}`, name: `Section ${index}`, icon: "home", accent: "sage", visible: true,
  }));
  const accepted = (input: unknown) => {
    try {
      parseWorkspaceCommand(input);
      return true;
    } catch {
      return false;
    }
  };
  const householdWith = (count: number) => ({
    id: "our-home", name: "Home", timezone: "Europe/London", currency: "GBP", memberCount: 1, canManage: true,
    onboardingComplete: true, sections: sectionsOf(count), items: [],
  });

  it("household.create takes 12 sections and refuses 13", () => {
    expect(accepted({ type: "household.create", household: householdWith(12) })).toBe(true);
    expect(accepted({ type: "household.create", household: householdWith(13) })).toBe(false);
  });

  it("household.setup takes 12 sections and refuses 13", () => {
    const setup = (count: number) => ({ type: "household.setup", householdId: "our-home", name: "Home", timezone: "Europe/London", currency: "GBP", sections: sectionsOf(count) });
    expect(accepted(setup(12))).toBe(true);
    expect(accepted(setup(13))).toBe(false);
  });

  it("sections.replace takes 12 sections and refuses 13", () => {
    const replace = (count: number) => ({ type: "sections.replace", householdId: "our-home", sections: sectionsOf(count) });
    expect(accepted(replace(12))).toBe(true);
    expect(accepted(replace(13))).toBe(false);
  });

  it("a household as a write carries it takes 12 sections and refuses 13", () => {
    expect(householdWorkspaceSchema.safeParse(householdWith(12)).success).toBe(true);
    expect(householdWorkspaceSchema.safeParse(householdWith(13)).success).toBe(false);
  });

  it("the workspace a read returns takes a household of 12 sections and refuses 13", () => {
    const workspaceWith = (count: number) => ({ version: 1, householdLanding: "active", activeHouseholdId: "our-home", households: [householdWith(count)] });
    expect(workspaceSchema.safeParse(workspaceWith(12)).success).toBe(true);
    expect(workspaceSchema.safeParse(workspaceWith(13)).success).toBe(false);
  });
});
