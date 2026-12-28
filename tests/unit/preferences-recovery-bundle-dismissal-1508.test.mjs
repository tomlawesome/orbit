import { beforeEach, describe, expect, it, vi } from "vitest";

import { userPreferences } from "../../src/db/schema";
import { themePreferenceSchema, themePreferenceUpdateSchema } from "../../src/lib/preferences";
import { SESSION_FIXTURE } from "../../web/src/lib/data/fixtures/workspace.js";
import { answerWith } from "../../web/src/lib/data/answer-with.js";

/*
 * #1508 (ruling note 72833, §3 and §5): an administrator's dismissal of the
 * "No recovery bundle exported" line is stored per administrator, on the
 * server, in the user preferences the way importanceOfferDismissed is, as an
 * ISO timestamp `recoveryBundleWarningDismissedAt` (optional). It travels in
 * the PUT body, the response's `preference`, and savePreferences' whole body.
 * Same stand-ins as preferences-importance.test.mjs. The ruling names no
 * default and no way to clear it, so a left-out field is "not written" and
 * nothing here pins null.
 */
const mocks = vi.hoisted(() => ({
  getAuthConfig: vi.fn(),
  requireSession: vi.fn(),
  assertOutsideMaintenance: vi.fn(),
  assertKeyUsable: vi.fn(),
  getDb: vi.fn(),
}));

vi.mock("orbit/lib/env", () => ({ getAuthConfig: mocks.getAuthConfig }));
vi.mock("orbit/lib/auth/session", async (importOriginal) => ({ ...(await importOriginal()), requireSession: mocks.requireSession }));
vi.mock("orbit/server/maintenance", () => ({ assertOutsideMaintenance: mocks.assertOutsideMaintenance }));
vi.mock("orbit/server/key-state", () => ({ assertKeyUsable: mocks.assertKeyUsable, noteRefusedSignIn: vi.fn() }));
vi.mock("orbit/db", () => ({ getDb: mocks.getDb }));

const { PUT } = await import("../../src/server/http/routes/preferences.ts");
const { csrfTokenForSession } = await import("orbit/lib/auth/session");

const config = { appUrl: new URL("https://orbit.example"), sessionSecret: "s".repeat(48) };
const session = { id: "s-1", token: "tok-1", user: { id: "user-1" } };
const DISMISSED_AT = "2026-11-20T09:30:15.123Z";

/** A stand-in database that keeps the row the route writes and reads it back. */
function stubDatabase() {
  /** @type {Record<string, any> | null} */
  let stored = null;
  /** @type {Array<Record<string, any>>} */
  const writes = [];
  const base = { id: "x", themeId: "afterdark", textSize: "comfortable", emailNotifications: true, pushNotifications: true, labelDays: 30, skyDriver: "due", planetSize: "cost", importanceOfferDismissed: false };
  const db = {
    transaction: async (/** @type {(tx: any) => Promise<void>} */ run) => run(db),
    insert: () => ({
      values: (/** @type {Record<string, any>} */ values) => ({
        onConflictDoUpdate: async (/** @type {{ set: Record<string, any> }} */ { set }) => {
          writes.push(values);
          stored = stored === null ? { ...base, ...values } : { ...stored, ...set };
        },
      }),
    }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [stored ?? base] }) }) }),
  };
  mocks.getDb.mockReturnValue(db);
  return { writes };
}

function put(/** @type {unknown} */ body) {
  return PUT({
    cookies: {},
    route: { id: "/api/preferences" },
    request: new Request("https://orbit.example/api/preferences", {
      method: "PUT",
      headers: {
        origin: "https://orbit.example",
        "content-type": "application/json",
        "x-csrf-token": csrfTokenForSession(session, config),
      },
      body: JSON.stringify(body),
    }),
  });
}
const whole = (/** @type {Record<string, unknown>} */ extra) => ({
  theme: "afterdark", textSize: "comfortable", emailNotifications: true, pushNotifications: true, labelDays: 30, skyDriver: "due", ...extra,
});
/** A stored value as a Date or as an ISO string: either is the same instant. */
const iso = (/** @type {unknown} */ value) => (value === undefined || value === null ? value : new Date(/** @type {any} */ (value)).toISOString());

beforeEach(() => {
  vi.unstubAllEnvs();
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.getAuthConfig.mockReturnValue(config);
  mocks.requireSession.mockResolvedValue(session);
});

describe("PUT /api/preferences recoveryBundleWarningDismissedAt", () => {
  it("accepts an ISO timestamp, stores the server's time for it (#1990 W-S1), and answers that in the saved preference", async () => {
    const { writes } = stubDatabase();
    const before = Date.now();
    const response = await put(whole({ recoveryBundleWarningDismissedAt: DISMISSED_AT }));
    expect(response.status).toBe(200);
    const stored = Date.parse(iso(writes[0].recoveryBundleWarningDismissedAt));
    expect(stored).toBeGreaterThanOrEqual(before);
    expect(stored).toBeLessThanOrEqual(Date.now());
    expect(iso((await response.json()).preference.recoveryBundleWarningDismissedAt)).toBe(new Date(stored).toISOString());
  });

  it("leaves a stored dismissal alone when the body does not carry it: not written", async () => {
    const { writes } = stubDatabase();
    const response = await put(whole({}));
    expect(response.status).toBe(200);
    expect(writes[0]).not.toHaveProperty("recoveryBundleWarningDismissedAt");
  });

  it.each([["a word", "yesterday"], ["an empty string", ""], ["the number 1", 1], ["true", true], ["a date-less string", "12:00"]])(
    "rejects %s with a 422 validation_failed and writes nothing", async (_label, recoveryBundleWarningDismissedAt) => {
      const { writes } = stubDatabase();
      const response = await put(whole({ recoveryBundleWarningDismissedAt }));
      expect(response.status).toBe(422);
      const body = await response.json();
      expect(body.error.code).toBe("validation_failed");
      expect(body.error.issues.some((/** @type {any} */ i) => i.path?.includes("recoveryBundleWarningDismissedAt"))).toBe(true);
      expect(writes).toEqual([]);
    });
});

describe("the preference schemas and the table", () => {
  it("take an ISO string for recoveryBundleWarningDismissedAt, in both the whole and the update schema", () => {
    for (const schema of [themePreferenceSchema, themePreferenceUpdateSchema]) {
      const parsed = schema.safeParse({ theme: "afterdark", recoveryBundleWarningDismissedAt: DISMISSED_AT });
      expect(parsed.success).toBe(true);
      expect(iso(/** @type {any} */ (parsed).data.recoveryBundleWarningDismissedAt)).toBe(DISMISSED_AT);
    }
  });

  it("leave it out when the body has none: optional, with no default", () => {
    expect(themePreferenceSchema.parse({ theme: "afterdark" }).recoveryBundleWarningDismissedAt).toBeUndefined();
    expect(themePreferenceUpdateSchema.parse({ theme: "afterdark" }).recoveryBundleWarningDismissedAt).toBeUndefined();
  });

  it("refuse anything that is not a timestamp", () => {
    for (const bad of ["yesterday", "", 1, true, {}]) {
      for (const schema of [themePreferenceSchema, themePreferenceUpdateSchema]) {
        expect(schema.safeParse({ theme: "afterdark", recoveryBundleWarningDismissedAt: bad }).success, String(bad)).toBe(false);
      }
    }
  });

  it("have a user_preferences column for it that may be empty (a person who never dismissed has none)", () => {
    expect(userPreferences.recoveryBundleWarningDismissedAt).toBeDefined();
    expect(userPreferences.recoveryBundleWarningDismissedAt.notNull).toBe(false);
  });
});

describe("savePreferences carries it", () => {
  /** @type {Array<{ url: string, init: any }>} */
  let calls;
  const sessionAnswer = answerWith(SESSION_FIXTURE, { csrfToken: "csrf-fresh", user: { themeId: "dawn", textSize: "standard", emailNotifications: false, pushNotifications: true, labelDays: 120, skyDriver: "warning", planetSize: "importance", importanceOfferDismissed: true } });

  beforeEach(() => {
    vi.resetModules();
    calls = [];
    vi.stubGlobal("fetch", vi.fn(async (/** @type {string} */ url, init = {}) => {
      calls.push({ url: String(url), init });
      if (String(url) === "/api/auth/session") return new Response(JSON.stringify(sessionAnswer), { status: 200 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
  });
  const puts = () => calls.filter((c) => c.url === "/api/preferences");
  const bodyOf = () => JSON.parse(puts()[0].init.body);

  it("sends the picked timestamp with the whole body", async () => {
    sessionAnswer.user = { ...sessionAnswer.user };
    const { savePreferences } = await import("../../web/src/lib/data/workspace.js");
    await savePreferences({ recoveryBundleWarningDismissedAt: DISMISSED_AT });
    expect(bodyOf().recoveryBundleWarningDismissedAt).toBe(DISMISSED_AT);
    expect(bodyOf().theme).toBe("dawn");
    expect(bodyOf().importanceOfferDismissed).toBe(true);
  });

  it("keeps the stored dismissal when only the theme is picked", async () => {
    sessionAnswer.user = { ...sessionAnswer.user, recoveryBundleWarningDismissedAt: DISMISSED_AT };
    const { savePreferences } = await import("../../web/src/lib/data/workspace.js");
    await savePreferences({ theme: "clouds" });
    expect(bodyOf().recoveryBundleWarningDismissedAt).toBe(DISMISSED_AT);
  });

  it("sends none when the session carries none and none is picked: a body the optional field accepts", async () => {
    sessionAnswer.user = { ...sessionAnswer.user, recoveryBundleWarningDismissedAt: undefined };
    const { savePreferences } = await import("../../web/src/lib/data/workspace.js");
    await savePreferences({ theme: "clouds" });
    expect(bodyOf()).not.toHaveProperty("recoveryBundleWarningDismissedAt");
  });
});
