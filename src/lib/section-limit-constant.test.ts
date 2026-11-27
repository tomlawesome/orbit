import { describe, expect, it, vi } from "vitest";

/*
 * #1391: the per-household section limit is ONE constant,
 * `MAX_SECTIONS_PER_HOUSEHOLD` in domain.ts, and every engine schema reads it.
 * The way to show a schema reads the constant rather than a literal is to
 * change the constant: this file replaces it with 3 for the whole file and
 * checks each schema now draws its line at 3. A schema still holding a literal
 * 12 would accept a fourth section. (The limit's real value, 12, and the
 * behaviour at 12 and 13 are pinned in workspace.test.ts and preferences.test.ts.)
 */
vi.mock("@/lib/domain", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  MAX_SECTIONS_PER_HOUSEHOLD: 3,
}));

const { defaultSections } = await import("./domain");
const { sectionPreferenceSchema } = await import("./preferences");
const { householdWorkspaceSchema, storedHouseholdSchema, workspaceCommandSchema } = await import("./workspace");

const sectionsOf = (count: number) => Array.from({ length: count }, (_, index) => ({
  ...defaultSections[0],
  id: `section-${index}`,
  name: `Section ${index}`,
}));

const household = (sections: unknown[]) => ({
  id: "our-home",
  name: "Home",
  timezone: "Europe/London",
  currency: "GBP",
  memberCount: 1,
  canManage: true,
  onboardingComplete: true,
  sections,
  items: [],
});

describe("the engine's schemas read the one section-limit constant (#1391)", () => {
  it("the preferences schema draws its line at the constant", () => {
    expect(sectionPreferenceSchema.safeParse(sectionsOf(3)).success).toBe(true);
    expect(sectionPreferenceSchema.safeParse(sectionsOf(4)).success).toBe(false);
  });

  it("the household shape a write carries draws its line at the constant", () => {
    expect(householdWorkspaceSchema.safeParse(household(sectionsOf(3))).success).toBe(true);
    expect(householdWorkspaceSchema.safeParse(household(sectionsOf(4))).success).toBe(false);
  });

  it("the household a read returns draws its line at the constant", () => {
    expect(storedHouseholdSchema.safeParse(household(sectionsOf(3))).success).toBe(true);
    expect(storedHouseholdSchema.safeParse(household(sectionsOf(4))).success).toBe(false);
  });

  it("household.create draws its line at the constant", () => {
    const create = (sections: unknown[]) => workspaceCommandSchema.safeParse({ type: "household.create", household: household(sections) }).success;
    expect(create(sectionsOf(3))).toBe(true);
    expect(create(sectionsOf(4))).toBe(false);
  });

  it("household.setup draws its line at the constant", () => {
    const setup = (sections: unknown[]) => workspaceCommandSchema.safeParse({
      type: "household.setup", householdId: "our-home", name: "Home", timezone: "Europe/London", currency: "GBP", sections,
    }).success;
    expect(setup(sectionsOf(3))).toBe(true);
    expect(setup(sectionsOf(4))).toBe(false);
  });

  it("sections.replace draws its line at the constant", () => {
    const replace = (sections: unknown[]) => workspaceCommandSchema.safeParse({ type: "sections.replace", householdId: "our-home", sections }).success;
    expect(replace(sectionsOf(3))).toBe(true);
    expect(replace(sectionsOf(4))).toBe(false);
  });
});
