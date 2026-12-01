import { z } from "zod";
import {
  ACTIVITY_NOTES_MAX,
  COST_MINOR_MAX,
  MAX_SECTIONS_PER_HOUSEHOLD,
  NOTES_MAX,
  PROVIDER_MAX,
  RECURRENCE_MAX,
  REFERENCE_MAX,
  REMINDER_DAYS_MAX,
  REMINDER_MAX,
  SUBTYPE_MAX,
  TITLE_MAX,
  defaultSections,
  itemStatuses,
  scheduleKinds,
  sectionAccents,
  sectionColours,
  sectionIcons,
  type HomeItem,
  type HouseholdSection,
  type ScheduleKind,
} from "@/lib/domain";
import { calendarDate, storedCalendarDate } from "@/lib/calendar-date";
import { AppError } from "@/lib/errors";
import type { ItemIntent, StoredItemFacts } from "@/lib/item-kind";
import { currencyCode, timeZoneName } from "@/lib/platform-lists";
import { completionRefusal, costMinorOf, itemRefusal, Refusal } from "@/lib/refusals";

export const WORKSPACE_VERSION = 1;

export const optionalText = (maximum: number) => z.string().trim().max(maximum).optional();
const activityKinds = [
  "created",
  "updated",
  "renewal_completed",
  "service_completed",
  "rescheduled",
  "snoozed",
  "cancelled",
  "restored",
  "archived",
  /* #1005: written by the worker's daily sweep, never by a member -- an
     expiry's fortnight ran out and the item became an ended thing. */
  "expired",
] as const;

/**
 * Why an encrypted field is not being shown (ADR-0024 decision 5).
 * `metadata_integrity_failed` is one damaged value; `metadata_locked` is the
 * instance missing its key-encryption key, which is reversible. Neither is
 * ever rendered as an empty value: the field is absent and the marker says so.
 */
export const metadataFieldStates = ["metadata_integrity_failed", "metadata_locked"] as const;
export const metadataFieldStateSchema = z.enum(metadataFieldStates);
export const itemMetadataStatusSchema = z.object({
  reference: metadataFieldStateSchema.optional(),
  notes: metadataFieldStateSchema.optional(),
  /* Tier 2 (#963). `title` is the one required field that can now be missing,
     which is why the item schema below tolerates an empty title only when this
     says why it is empty. */
  title: metadataFieldStateSchema.optional(),
  provider: metadataFieldStateSchema.optional(),
  costMinor: metadataFieldStateSchema.optional(),
});
export type ItemMetadataStatus = z.infer<typeof itemMetadataStatusSchema>;

/**
 * Validate on write, tolerate on read (#1333). A value the engine would
 * refuse today may still sit in a row it accepted yesterday -- the desk
 * household screen once stored the time zone "America/New York" -- and a schema
 * that reads stored rows must not start refusing them. So the date, currency
 * and time zone each have two forms: the strict one every write path parses
 * (commands, setup, update, archive import, reviewed intake), and the shape-only
 * one the read path parses. Everything else about a row is checked the same on
 * both sides.
 */
const writeRules = { date: calendarDate, currency: currencyCode, timezone: timeZoneName };
const readRules = {
  date: storedCalendarDate,
  currency: z.string().length(3),
  timezone: z.string().min(1).max(80),
};
type FieldRules = { date: z.ZodType<string>; currency: z.ZodType<string>; timezone: z.ZodType<string> };

/** #1463: how much an item matters; a planet's size under the "importance" setting. */
export const importances = ["low", "normal", "high"] as const;
export type Importance = (typeof importances)[number];

const itemShapeOf = (rules: FieldRules) => z.object({
  id: z.string().min(1).max(100),
  sectionId: z.string().min(1).max(100),
  /* Empty only for a damaged or locked title (ADR-0024 decision 5), which the
     superRefine below is what allows: a write still has to carry a real one,
     and the read path is the only producer of the empty case. */
  title: z.string().trim().max(TITLE_MAX),
  subtype: optionalText(SUBTYPE_MAX),
  provider: optionalText(PROVIDER_MAX),
  reference: optionalText(REFERENCE_MAX),
  costMinor: z.number().int().min(0).max(COST_MINOR_MAX).optional(),
  currency: rules.currency,
  dueDate: rules.date.optional(),
  scheduleKind: z.enum(scheduleKinds).optional(),
  recurrenceMonths: z.number().int().min(1).max(RECURRENCE_MAX).optional(),
  reminderDays: z.array(z.number().int().min(0).max(REMINDER_DAYS_MAX)).max(REMINDER_MAX).optional(),
  snoozedUntil: rules.date.optional(),
  notes: optionalText(NOTES_MAX),
  /** #1463: low, normal or high; null (read) is "not set". A write may leave it out, which leaves the stored value; a create must carry one (workspace-repository). */
  importance: z.enum(importances).nullable().optional(),
  /** Read-only; the write path ignores whatever a client sends here. */
  metadataStatus: itemMetadataStatusSchema.optional(),
  /** Read-only; count of the item's listable documents, added by the read path (#1091). */
  documentCount: z.number().int().min(0).optional(),
  status: z.enum(itemStatuses),
  version: z.number().int().positive().optional(),
  updatedAt: z.iso.datetime().optional(),
});

const workspaceItemShape = itemShapeOf(writeRules);

function refineItem(item: z.infer<typeof workspaceItemShape>, context: z.RefinementCtx) {
  if (!item.title && !item.metadataStatus?.title) {
    context.addIssue({ code: "custom", path: ["title"], message: "Give this a name" });
  }
  if (item.scheduleKind && !item.dueDate) {
    context.addIssue({ code: "custom", path: ["dueDate"], message: "Choose a date for the scheduled event" });
  }
  if (item.recurrenceMonths && !item.scheduleKind) {
    context.addIssue({ code: "custom", path: ["recurrenceMonths"], message: "Recurrence requires a schedule type" });
  }
  /* #1005: an expiry is the one-off kind. It ends on its day and does not come
     round, so a recurrence on one is a contradiction rather than a default to
     quietly drop -- the reviewer is told, exactly as an unscheduled one is. */
  if (item.recurrenceMonths && item.scheduleKind === "expiry") {
    context.addIssue({ code: "custom", path: ["recurrenceMonths"], message: "An expiry happens once and does not come round" });
  }
}

/** An item as a write carries it: its dates and currency are checked in full. */
export const workspaceItemSchema = workspaceItemShape.superRefine(refineItem);
/** An item as a stored row reads back: the same rules, but a stored currency is only a three-letter code and a stored date only a date's shape. */
export const storedItemSchema = itemShapeOf(readRules).superRefine(refineItem);

export function initialScheduleKind(item?: Pick<HomeItem, "scheduleKind">): ScheduleKind | "none" {
  return item ? item.scheduleKind ?? "none" : "renewal";
}

const activityShapeOf = (rules: FieldRules) => z.object({
  id: z.string().min(1).max(100),
  itemId: z.string().min(1).max(100),
  kind: z.enum(activityKinds),
  occurredAt: z.iso.datetime(),
  effectiveDate: rules.date.optional(),
  previousDate: rules.date.optional(),
  nextDate: rules.date.optional(),
  costMinor: z.number().int().min(0).max(COST_MINOR_MAX).optional(),
  notes: optionalText(ACTIVITY_NOTES_MAX),
});
export const itemActivitySchema = activityShapeOf(writeRules);
/** An activity as the audit trail reads back (see {@link writeRules}). */
export const storedActivitySchema = activityShapeOf(readRules);

export const workspaceSectionSchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().trim().min(1).max(30),
  icon: z.enum(sectionIcons),
  accent: z.enum(sectionAccents),
  /** #1466: the member's pick; null follows the mark. Absent on a write leaves it as it was. */
  colour: z.enum(sectionColours).nullable().optional(),
  visible: z.boolean(),
});

const householdShapeOf = (rules: FieldRules, item: typeof workspaceItemSchema, activity: typeof itemActivitySchema) => z.object({
  id: z.string().min(1).max(100),
  name: z.string().trim().min(1).max(60),
  timezone: rules.timezone,
  currency: rules.currency,
  memberCount: z.number().int().positive(),
  canManage: z.boolean().default(false),
  onboardingComplete: z.boolean().default(true),
  deletionRequestedAt: z.iso.datetime().optional(),
  deleteAfter: z.iso.datetime().optional(),
  /** Read-only (#1316): someone else is importing into this household, so it
   * is closed to this reader and carries nothing but its name and settings. */
  importInProgress: z.boolean().default(false),
  sections: z.array(workspaceSectionSchema).min(1).max(MAX_SECTIONS_PER_HOUSEHOLD),
  items: z.array(item).max(500),
  activities: z.array(activity).max(5_000).default([]),
  readNotificationIds: z.array(z.string().min(1).max(180)).max(2_000).default([]),
  dismissedNotificationIds: z.array(z.string().min(1).max(180)).max(2_000).default([]),
  /** Read-only (ADR-0034, #1325): the household's calendar date where it
   * lives, as the engine reckons it for its rules (household-date.ts), so a
   * client's calendar greys exactly the days the engine refuses. */
  today: rules.date.optional(),
});

/** A household as a write carries it (household.create). */
export const householdWorkspaceSchema = householdShapeOf(writeRules, workspaceItemSchema, itemActivitySchema);
/** A household as the workspace read returns it. One closed by an import
 * (#1316) is read with no sections at all; every other has at least one. */
export const storedHouseholdSchema = householdShapeOf(readRules, storedItemSchema, storedActivitySchema)
  .extend({ sections: z.array(workspaceSectionSchema).max(MAX_SECTIONS_PER_HOUSEHOLD) })
  .refine((household) => household.importInProgress || household.sections.length > 0, {
    path: ["sections"],
    message: "A household has at least one section",
  });

export const recoverableHouseholdSchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().trim().min(1).max(60),
  deleteAfter: z.iso.datetime(),
});

/** §11 (#453): the ENTIRE surface a non-member sees of a household — an id,
 * a name, and whether they have already asked to join. Deliberately its own
 * minimal shape, never the member household schema with empty arrays. */
export const visibleHouseholdSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  requested: z.boolean().default(false),
});

/** Mirrored by listVisibleHouseholds' SQL LIMIT (src/server/join-requests.ts,
 * #492): the schema cap is meaningless if the query it bounds can still
 * return more rows than it allows. */
export const VISIBLE_HOUSEHOLDS_LIMIT = 500;

export const workspaceSchema = z.object({
  version: z.literal(WORKSPACE_VERSION),
  /** The server decides whether the user may enter a household or must choose one. */
  householdLanding: z.enum(["active", "choose"]).default("active"),
  activeHouseholdId: z.string().min(1).nullable(),
  households: z.array(storedHouseholdSchema).max(500),
  recoverableHouseholds: z.array(recoverableHouseholdSchema).max(500).default([]),
  /** Populated only on the choose branch: the labelled sky (#453). */
  visibleHouseholds: z.array(visibleHouseholdSchema).max(VISIBLE_HOUSEHOLDS_LIMIT).default([]),
});

export type ItemActivity = z.infer<typeof itemActivitySchema>;
/** An activity as a client sends it where the engine names its kind (#1325). */
export type ItemActivityIntent = Omit<ItemActivity, "kind">;
export type HouseholdWorkspace = z.infer<typeof householdWorkspaceSchema>;
export type WorkspaceState = z.infer<typeof workspaceSchema>;

export type WorkspaceCommand =
  | { type: "household.create"; household: HouseholdWorkspace }
  | {
      type: "household.setup";
      householdId: string;
      name: string;
      timezone: string;
      currency: string;
      sections: HouseholdSection[];
    }
  | { type: "household.update"; householdId: string; name: string; timezone: string; currency: string }
  | { type: "household.activate"; householdId: string }
  | { type: "sections.replace"; householdId: string; sections: HouseholdSection[]; moveItemsTo?: string }
  | {
      type: "item.upsert";
      householdId: string;
      /** The retired compatibility kind an older cached page still sends; ignored except to word a refusal (#1738 A-F1). */
      kind?: string;
      item: ItemIntent;
      activity?: ItemActivityIntent;
      /** Staged documents to bind to the item in the same transaction (#1316). */
      documentIds?: string[];
      /** Engine-side callers only, never on the wire (the schema has no
       * such field): what a new item starts from when the engine has
       * already read it -- reviewed intake's relay reading. An edit's basis
       * is always the stored item. */
      basis?: StoredItemFacts;
    }
  | { type: "item.archive"; householdId: string; itemId: string; expectedVersion: number; activity: ItemActivityIntent }
  | {
      type: "item.complete";
      householdId: string;
      itemId: string;
      expectedVersion: number;
      completedDate: string;
      costMinor?: number;
      notes?: string;
      activity: ItemActivityIntent;
    }
  | { type: "item.reschedule"; householdId: string; itemId: string; expectedVersion: number; dueDate: string; activity: ItemActivityIntent }
  | { type: "item.snooze"; householdId: string; itemId: string; expectedVersion: number; snoozedUntil: string; activity: ItemActivityIntent }
  | { type: "item.status"; householdId: string; itemId: string; expectedVersion: number; status: "active" | "cancelled"; activity: ItemActivityIntent }
  | { type: "notification.read"; householdId: string; notificationId: string }
  | { type: "notification.dismiss"; householdId: string; notificationId: string }
  | { type: "notification.read-all"; householdId: string; notificationIds: string[] };

/**
 * WHAT A NEW SYSTEM IS ASKED FOR (§15, "first-run asks three things only").
 *
 * The arrival's create card knows three things — a name, a time zone and a
 * currency — and design/v19/first-run.html is explicit that the fourth is not
 * the form's business: "sections are no longer in the payload the form
 * composes; the command applies the default set itself, so there is ONE PLACE
 * that decides what a new household starts with". That place is
 * `defaultSections` (src/lib/domain.ts), reached here through `cloneSections()`
 * — so a browser that knows only the three answers can compose the whole
 * command, and the default set cannot drift between callers.
 *
 * The sheet names `household.setup` for this, on the premise that the install
 * leaves a household SHELL behind for the first admin to complete. This engine
 * leaves no shell: `provisionIdentity` creates a user and nothing else, so
 * there is no `householdId` to address and the road is the one the same sheet
 * gives the other create ("a second system from an empty sky uses
 * `household.create` down the same road"). One command, both cases.
 *
 * Everything the browser may not know is DEFAULTED rather than removed, so the
 * shipped dashboard's payload — the full household, composed by
 * `createHousehold()` below — still parses exactly as it always did.
 */
export const householdCreateSchema = householdWorkspaceSchema
  .extend({
    memberCount: z.number().int().positive().default(1),
    canManage: z.boolean().default(true),
    sections: z.array(workspaceSectionSchema).min(1).max(MAX_SECTIONS_PER_HOUSEHOLD).optional(),
    items: z.array(workspaceItemSchema).max(500).default([]),
  })
  .transform((household) => ({
    ...household,
    sections: household.sections
      ?? cloneSections().map((section) => ({ ...section, id: crypto.randomUUID() })),
  }));

/**
 * An item as a client sends it (ADR-0034, #1325): what the member typed and
 * chose. The schedule kind, subtype and
 * status follow from the date, the repeat and the stored item (item-kind.ts), so a client
 * never sends them; parseWorkspaceCommand refuses them. A repeat may be 0
 * ("once"); the engine keeps it only where a schedule comes round.
 */
export const itemIntentSchema = workspaceItemShape
  .omit({ scheduleKind: true, subtype: true, status: true, recurrenceMonths: true })
  .extend({
    /* 0 is the member clearing a repeat ("once"); the stored item's schema
       starts at 1, and the engine keeps a repeat only where a schedule comes
       round (item-kind.ts). */
    recurrenceMonths: z.number().int().min(0).max(RECURRENCE_MAX).optional(),
    scheduleKind: z.never().optional(),
    subtype: z.never().optional(),
    status: z.never().optional(),
    /* A type is not something an item carries (ADR-0044); the command's own
       `kind` is tolerated and ignored for one release. */
    kind: z.never().optional(),
  });

/** An item command's activity as a client sends it: the identity, the
 * moment and the details, never the kind, which the engine names from what
 * the command did (ADR-0034, #1325). */
const activityIntentSchema = itemActivitySchema.extend({ kind: z.never().optional() });

/** The staged documents an `item.upsert` binds (#1316), at most five. */
const itemDocumentIdsSchema = z.array(z.uuid()).max(5);

/** Runtime contract shared by the browser synchronizer and authenticated command API. */
export const workspaceCommandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("household.create"), household: householdCreateSchema }),
  z.object({
    type: z.literal("household.setup"),
    householdId: z.string().min(1).max(100),
    name: z.string().trim().min(1).max(60),
    timezone: timeZoneName,
    currency: currencyCode,
    sections: z.array(workspaceSectionSchema).min(1).max(MAX_SECTIONS_PER_HOUSEHOLD),
  }),
  z.object({
    type: z.literal("household.update"),
    householdId: z.string().min(1).max(100),
    name: z.string().trim().min(1).max(60),
    timezone: timeZoneName,
    currency: currencyCode,
  }),
  z.object({ type: z.literal("household.activate"), householdId: z.string().min(1).max(100) }),
  z.object({
    type: z.literal("sections.replace"),
    householdId: z.string().min(1).max(100),
    sections: z.array(workspaceSectionSchema).min(1).max(MAX_SECTIONS_PER_HOUSEHOLD),
    /* #1332: where the entries of every section this list drops go. Needed
       only when a dropped section still holds entries. */
    moveItemsTo: z.string().min(1).max(100).optional(),
  }),
  z.object({
    type: z.literal("item.upsert"),
    householdId: z.string().min(1).max(100),
    /** Accepted and ignored for one release (ADR-0044): an older cached bundle may still send it. */
    kind: z.string().max(64).optional(),
    item: itemIntentSchema,
    activity: activityIntentSchema.optional(),
    /* #1316: documents staged for this item (POST
       /api/households/:id/documents), bound in the same transaction that
       saves it, so an item and its documents are kept together or not at all. */
    documentIds: itemDocumentIdsSchema.optional(),
  }),
  z.object({
    type: z.literal("item.archive"),
    householdId: z.string().min(1).max(100),
    itemId: z.string().min(1).max(100),
    expectedVersion: z.number().int().positive(),
    activity: activityIntentSchema,
  }),
  z.object({
    type: z.literal("item.complete"),
    householdId: z.string().min(1).max(100),
    itemId: z.string().min(1).max(100),
    expectedVersion: z.number().int().positive(),
    completedDate: calendarDate,
    /* ADR-0034, #1324: the engine works the next date out from the item's
       period; parseWorkspaceCommand refuses one sent by a client. */
    nextDate: z.never().optional(),
    costMinor: z.number().int().min(0).max(COST_MINOR_MAX).optional(),
    notes: optionalText(ACTIVITY_NOTES_MAX),
    activity: activityIntentSchema.extend({ nextDate: z.never().optional() }),
  }),
  z.object({
    type: z.literal("item.reschedule"),
    householdId: z.string().min(1).max(100),
    itemId: z.string().min(1).max(100),
    expectedVersion: z.number().int().positive(),
    dueDate: calendarDate,
    activity: activityIntentSchema,
  }),
  z.object({
    type: z.literal("item.snooze"),
    householdId: z.string().min(1).max(100),
    itemId: z.string().min(1).max(100),
    expectedVersion: z.number().int().positive(),
    snoozedUntil: calendarDate,
    activity: activityIntentSchema,
  }),
  z.object({
    type: z.literal("item.status"),
    householdId: z.string().min(1).max(100),
    itemId: z.string().min(1).max(100),
    expectedVersion: z.number().int().positive(),
    status: z.enum(["active", "cancelled"]),
    activity: activityIntentSchema,
  }),
  z.object({
    type: z.literal("notification.read"),
    householdId: z.string().min(1).max(100),
    notificationId: z.string().min(1).max(180),
  }),
  z.object({
    type: z.literal("notification.dismiss"),
    householdId: z.string().min(1).max(100),
    notificationId: z.string().min(1).max(180),
  }),
  z.object({
    type: z.literal("notification.read-all"),
    householdId: z.string().min(1).max(100),
    notificationIds: z.array(z.string().min(1).max(180)).max(2_000),
  }),
]);

/**
 * Reads a command a client sent. A command carries intent, never derived
 * state (ADR-0034): a completion carries what happened -- the day, the cost,
 * the notes -- and never the next due date, which the engine works out from
 * the item's period (#1324); an item carries what the member typed and the
 * kind they chose, never its schedule kind, subtype or status (#1325).
 * Derived state sent anyway is refused rather than quietly dropped, so a
 * client that still computes it finds out.
 *
 * The member-facing rules run first, so a member reads why in their own words
 * (refusals.ts) rather than a schema message. A cost may come as typed
 * (`cost: "£1,250"`), which the engine reads into `costMinor`.
 */
export function parseWorkspaceCommand(input: unknown): WorkspaceCommand {
  if (isRecord(input) && typeof input.type === "string" && input.type.startsWith("item.")
    && isRecord(input.activity) && input.activity.kind !== undefined) {
    throw new AppError(
      "invalid_command",
      `An ${input.type} command does not send its activity's kind; Orbit records what the command did`,
      400,
    );
  }
  if (isRecord(input) && input.type === "item.complete") {
    const activity = isRecord(input.activity) ? input.activity : {};
    if (input.nextDate !== undefined || activity.nextDate !== undefined) {
      throw new AppError(
        "invalid_command",
        "A completion does not send the next due date; Orbit works it out from the item's period",
        400,
      );
    }
    const refused = completionRefusal(input);
    if (refused) throw new Refusal(refused);
    return workspaceCommandSchema.parse(withTypedCost(input, (costMinor) => ({
      activity: isRecord(input.activity) && input.activity.costMinor === undefined
        ? { ...input.activity, costMinor }
        : input.activity,
    })));
  }
  if (isRecord(input) && input.type === "item.upsert" && isRecord(input.item)) {
    const derived = (["scheduleKind", "subtype", "status", "kind"] as const).filter((key) => (input.item as Record<string, unknown>)[key] !== undefined);
    if (derived.length) {
      throw new AppError(
        "invalid_command",
        `An item does not send its ${derived.join(", ")}; Orbit works them out from the date and the repeat`,
        400,
      );
    }
    if (input.kind !== undefined && (typeof input.kind !== "string" || input.kind.length > 64)) {
      throw new AppError("invalid_command", "The compatibility kind is at most 64 characters", 400);
    }
    if (input.documentIds !== undefined && !itemDocumentIdsSchema.safeParse(input.documentIds).success) {
      throw new AppError("invalid_command", "An item binds at most five documents, each named by its uuid", 400);
    }
    const refused = itemRefusal(input.item);
    if (refused) throw new Refusal(refused);
    return workspaceCommandSchema.parse({ ...input, item: withTypedCost(input.item) });
  }
  return workspaceCommandSchema.parse(input);
}

/**
 * The command or item with its typed `cost` read into `costMinor`; a client
 * sends one or the other. `alongside` adds what else follows from the cost.
 */
function withTypedCost(
  record: Record<string, unknown>,
  alongside: (costMinor: number) => Record<string, unknown> = () => ({}),
): Record<string, unknown> {
  if (record.cost === undefined) return record;
  if (record.costMinor !== undefined) {
    throw new AppError("invalid_command", "Send the cost as typed or in minor units, not both", 400);
  }
  const { cost, ...rest } = record;
  if (typeof cost !== "string") throw new AppError("invalid_command", "A typed cost is text", 400);
  const costMinor = costMinorOf(cost);
  return costMinor === undefined ? rest : { ...rest, costMinor, ...alongside(costMinor) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function cloneSections(): HouseholdSection[] {
  return defaultSections.map((section) => ({ ...section }));
}

export function createHousehold(input: {
  id: string;
  name: string;
  timezone?: string;
  currency?: string;
}): HouseholdWorkspace {
  return householdWorkspaceSchema.parse({
    id: input.id,
    name: input.name,
    timezone: input.timezone ?? "Europe/London",
    currency: input.currency ?? "GBP",
    memberCount: 1,
    canManage: true,
    onboardingComplete: true,
    sections: cloneSections().map((section) => ({ ...section, id: crypto.randomUUID() })),
    items: [],
  });
}

/** Creates the clean browser-local workspace used before authentication. */
export function createEmptyWorkspace(sections = cloneSections()): WorkspaceState {
  return workspaceSchema.parse({
    version: WORKSPACE_VERSION,
    householdLanding: "choose",
    activeHouseholdId: "local-home",
    recoverableHouseholds: [],
    households: [{
      id: "local-home",
      name: "My home",
      timezone: "Europe/London",
      currency: "GBP",
      memberCount: 1,
      canManage: true,
      onboardingComplete: false,
      sections,
      items: [],
      activities: [],
    }],
  });
}

/** The completion's activity as the engine records it: its kind is the
 * schedule's (a renewal renewed, anything else serviced, #1325), and the
 * next date is the one the engine worked out, never the client's (#1324). */
export function completionActivity(
  activity: ItemActivityIntent,
  scheduleKind: ScheduleKind | undefined,
  nextDate: string | undefined,
): ItemActivity {
  const { nextDate: _sent, ...rest } = activity as ItemActivity;
  const kind = scheduleKind === "renewal" ? "renewal_completed" : "service_completed";
  return nextDate ? { ...rest, kind, nextDate } : { ...rest, kind };
}

/** A status change's activity as the engine records it: restored or cancelled (#1325). */
export function statusActivity(activity: ItemActivityIntent, status: "active" | "cancelled"): ItemActivity {
  return { ...activity, kind: status === "active" ? "restored" : "cancelled" };
}

/** The activity of an item command whose kind follows from the command alone (#1325). */
export function namedActivity(activity: ItemActivityIntent, kind: "created" | "updated" | "archived" | "rescheduled" | "snoozed"): ItemActivity {
  return { ...activity, kind };
}

export function activeHousehold(state: WorkspaceState): HouseholdWorkspace {
  return state.households.find((household) => household.id === state.activeHouseholdId) ?? state.households[0];
}
