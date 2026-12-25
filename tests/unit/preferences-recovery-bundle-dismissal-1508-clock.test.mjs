import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * #1508, second round (review note 1508-review, item 1): the server decides
 * what time a dismissal carries. In PUT /api/preferences:
 *   - a time later than the server's clock is stored as the server's clock;
 *   - the stored time never moves backward: the later of the stored and the
 *     incoming time is kept;
 *   - a request that leaves the field out leaves the stored time as it is.
 * So a dismissal is never later than the moment the server received it.
 *
 * The clock is faked (Date only, so promises and timers behave). The stand-in
 * database keeps one row and applies the route's write the way Postgres
 * would, for the two ways a build may spell "the later of": a value computed
 * in JavaScript from a read of the stored row, or an SQL expression in the
 * conflict update (GREATEST, CASE). For the SQL spelling the stand-in takes
 * the later of the stored time and every date the expression carries, which
 * is what any "later of" expression yields. Like the real driver (postgres-js
 * under drizzle), the stand-in throws when a bare Date sits directly among
 * the expression's chunks; a Date given as sql.param(value, column), or an
 * ISO string, is taken. Same other stand-ins as
 * preferences-recovery-bundle-dismissal-1508.test.mjs.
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

const { PUT } = await import("../../web/src/routes/api/preferences/+server.js");
const { csrfTokenForSession } = await import("orbit/lib/auth/session");

const config = { appUrl: new URL("https://orbit.example"), sessionSecret: "s".repeat(48) };
const session = { id: "s-1", token: "tok-1", user: { id: "user-1" } };

const NOW = "2026-11-27T12:00:00.000Z";
const FUTURE = "2027-03-01T08:00:00.000Z";
const JUST_AHEAD = "2026-11-27T12:00:01.000Z";
const STORED = "2026-11-25T10:00:00.000Z";
const OLDER = "2026-11-20T09:30:15.123Z";
const NEWER = "2026-11-26T18:45:00.000Z";

const isDate = (/** @type {unknown} */ v) => Object.prototype.toString.call(v) === "[object Date]";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;

/**
 * Every date an SQL expression (drizzle's `sql` template) carries, however
 * deeply nested, read the way the real driver would take it. postgres-js under
 * drizzle refuses a bare JavaScript Date placed straight among an expression's
 * chunks: it throws at run time. So a Date there is an error here. A date
 * wrapped as a drizzle parameter (`sql.param(value, column)`, a Param with
 * `.value` and `.encoder`) goes through the encoder first, and what comes out
 * must not be a Date; an ISO string is taken as it is.
 */
function datesIn(/** @type {any} */ node, /** @type {Date[]} */ found = []) {
  if (isDate(node)) {
    throw new Error("the driver refuses a bare Date in an SQL expression: wrap it with sql.param(value, column) or send an ISO string");
  }
  if (typeof node === "string") {
    if (ISO.test(node)) found.push(new Date(node));
  } else if (Array.isArray(node)) {
    for (const one of node) datesIn(one, found);
  } else if (node && typeof node === "object") {
    if (node.queryChunks) {
      datesIn(node.queryChunks, found);
    } else if ("value" in node && "encoder" in node) {
      /* a drizzle Param: the driver is handed what its encoder makes of the value */
      const encoded = typeof node.encoder?.mapToDriverValue === "function" ? node.encoder.mapToDriverValue(node.value) : node.value;
      if (isDate(encoded)) {
        throw new Error("the driver refuses a bare Date in an SQL expression: this parameter's encoder leaves the Date as it is");
      }
      if (isDate(node.value)) found.push(node.value);
      else datesIn(encoded, found);
    }
  }
  return found;
}

/** What the conflict update leaves in the column, given what was stored. */
function applied(/** @type {any} */ value, /** @type {Date | null} */ current) {
  if (isDate(value)) return value;
  if (typeof value === "string") return new Date(value);
  const carried = datesIn(value);
  if (carried.length === 0) return value;
  return new Date(Math.max(...[...carried, ...(current ? [current] : [])].map((d) => d.getTime())));
}

/**
 * A stand-in database that keeps the row the route writes and reads it back.
 * @param {string | null} [seed] the dismissal already stored, if any
 */
function stubDatabase(seed = null) {
  /** @type {Record<string, any> | null} */
  let stored = null;
  const base = { id: "x", themeId: "afterdark", textSize: "comfortable", emailNotifications: true, pushNotifications: true, labelDays: 30, skyDriver: "due", planetSize: "cost", importanceOfferDismissed: false };
  if (seed !== null) stored = { ...base, recoveryBundleWarningDismissedAt: new Date(seed) };
  const rows = () => [stored ?? base];
  const db = {
    transaction: async (/** @type {(tx: any) => Promise<void>} */ run) => run(db),
    insert: () => ({
      values: (/** @type {Record<string, any>} */ values) => ({
        onConflictDoUpdate: async (/** @type {{ set: Record<string, any> }} */ { set }) => {
          if (stored === null) {
            stored = { ...base, ...values };
            return;
          }
          const next = { ...stored, ...set };
          if ("recoveryBundleWarningDismissedAt" in set) {
            next.recoveryBundleWarningDismissedAt = applied(set.recoveryBundleWarningDismissedAt, stored.recoveryBundleWarningDismissedAt ?? null);
          }
          stored = next;
        },
      }),
    }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    select: () => ({
      from: () => ({
        where: () => {
          /** @type {any} */
          const query = {
            limit: async () => rows(),
            for: () => query,
            then: (/** @type {any} */ resolve, /** @type {any} */ reject) => Promise.resolve(rows()).then(resolve, reject),
          };
          return query;
        },
      }),
    }),
  };
  mocks.getDb.mockReturnValue(db);
  return { storedAt: () => iso(stored?.recoveryBundleWarningDismissedAt) };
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
/** The saved preference the route answers with: what the next read of the row returns. */
const answered = async (/** @type {Response} */ response) => iso((await response.json()).preference.recoveryBundleWarningDismissedAt);

beforeEach(() => {
  vi.unstubAllEnvs();
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.getAuthConfig.mockReturnValue(config);
  mocks.requireSession.mockResolvedValue(session);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
});
afterEach(() => { vi.useRealTimers(); });

describe("PUT /api/preferences: the server's clock bounds a dismissal (#1508)", () => {
  it("stores the server's clock when the browser sends a time later than it, and a first save has none stored", async () => {
    const db = stubDatabase();
    const response = await put(whole({ recoveryBundleWarningDismissedAt: FUTURE }));
    expect(response.status).toBe(200);
    expect(db.storedAt()).toBe(NOW);
    expect(await answered(response)).toBe(NOW);
  });

  it("stores the server's clock when a time later than it arrives over an older stored one", async () => {
    const db = stubDatabase(STORED);
    const response = await put(whole({ recoveryBundleWarningDismissedAt: FUTURE }));
    expect(response.status).toBe(200);
    expect(db.storedAt()).toBe(NOW);
    expect(await answered(response)).toBe(NOW);
  });

  it("clamps a time only a second ahead of the clock too: there is no slack", async () => {
    const db = stubDatabase(STORED);
    const response = await put(whole({ recoveryBundleWarningDismissedAt: JUST_AHEAD }));
    expect(db.storedAt()).toBe(NOW);
    expect(await answered(response)).toBe(NOW);
  });

  it("stores a time equal to the server's clock as sent", async () => {
    const db = stubDatabase(STORED);
    const response = await put(whole({ recoveryBundleWarningDismissedAt: NOW }));
    expect(db.storedAt()).toBe(NOW);
    expect(await answered(response)).toBe(NOW);
  });

  it("leaves the stored time when the incoming one is earlier", async () => {
    const db = stubDatabase(STORED);
    const response = await put(whole({ recoveryBundleWarningDismissedAt: OLDER }));
    expect(response.status).toBe(200);
    expect(db.storedAt()).toBe(STORED);
    expect(await answered(response)).toBe(STORED);
  });

  it("leaves the stored time when the incoming one is the same instant", async () => {
    const db = stubDatabase(STORED);
    const response = await put(whole({ recoveryBundleWarningDismissedAt: STORED }));
    expect(db.storedAt()).toBe(STORED);
    expect(await answered(response)).toBe(STORED);
  });

  /* #1990 (W-S1): the server decides by comparison. A time later than the stored one, or any time with none stored, is a new
     dismissal and is stored as the server's time at the request, not the browser's; an equal or older time leaves the stored value. */
  it("stores the server's time, not the browser's, when the incoming time is later than the stored one", async () => {
    const db = stubDatabase(STORED);
    const response = await put(whole({ recoveryBundleWarningDismissedAt: NEWER }));
    expect(response.status).toBe(200);
    expect(db.storedAt()).toBe(NOW);
    expect(await answered(response)).toBe(NOW);
  });

  it("nothing stored, a body time five minutes in the past: stored at the server's time, at or after the request's start", async () => {
    const db = stubDatabase();
    const fiveMinutesBefore = new Date(Date.parse(NOW) - 5 * 60_000).toISOString();
    const response = await put(whole({ recoveryBundleWarningDismissedAt: fiveMinutesBefore }));
    expect(Date.parse(/** @type {string} */ (db.storedAt()))).toBeGreaterThanOrEqual(Date.parse(NOW));
    expect(db.storedAt()).toBe(NOW);
    expect(await answered(response)).toBe(NOW);
  });

  it("a theme change that echoes the stored time leaves the stored time where it was, with the clock later", async () => {
    const db = stubDatabase(STORED);
    const response = await put(whole({ theme: "dawn", recoveryBundleWarningDismissedAt: STORED }));
    expect(response.status).toBe(200);
    expect(db.storedAt()).toBe(STORED);
    expect(await answered(response)).toBe(STORED);
  });

  it("a body time older than the stored one leaves the stored time, whatever else changes", async () => {
    const db = stubDatabase(STORED);
    const response = await put(whole({ theme: "dawn", recoveryBundleWarningDismissedAt: OLDER }));
    expect(db.storedAt()).toBe(STORED);
    expect(await answered(response)).toBe(STORED);
  });

  it("two devices: the later dismissal is stored as the server's time, and an older one arriving after does not move it", async () => {
    const db = stubDatabase();
    const first = await put(whole({ recoveryBundleWarningDismissedAt: NEWER }));
    expect(await answered(first)).toBe(NOW);
    const second = await put(whole({ recoveryBundleWarningDismissedAt: OLDER }));
    expect(db.storedAt()).toBe(NOW);
    expect(await answered(second)).toBe(NOW);
  });

  it("never lets a later save with a wild clock outlast the moment the server received it", async () => {
    const db = stubDatabase();
    await put(whole({ recoveryBundleWarningDismissedAt: FUTURE }));
    /* a rotation completes a minute after that save: the dismissal must be before it */
    expect(Date.parse(/** @type {string} */ (db.storedAt()))).toBeLessThan(Date.parse(NOW) + 60_000);
    expect(Date.parse(/** @type {string} */ (db.storedAt()))).toBeLessThanOrEqual(Date.now());
  });

  it("saves a dismissal over a stored one without handing the database a bare Date", async () => {
    const db = stubDatabase(STORED);
    /* the stand-in throws if the conflict update carries a bare Date in an SQL expression, as the driver does */
    const response = await put(whole({ recoveryBundleWarningDismissedAt: NEWER }));
    expect(response.status, "the write the driver would refuse is a 500 here").toBe(200);
    expect(db.storedAt()).toBe(NOW);
  });

  it("leaves the stored time as it is when the request leaves the field out, and does not empty it", async () => {
    const db = stubDatabase(STORED);
    const response = await put(whole({ theme: "dawn" }));
    expect(response.status).toBe(200);
    expect(db.storedAt()).toBe(STORED);
    expect(await answered(response)).toBe(STORED);
  });

  it("leaves a first save with no field with no dismissal", async () => {
    const db = stubDatabase();
    const response = await put(whole({}));
    expect(response.status).toBe(200);
    expect(db.storedAt() ?? null).toBeNull();
    expect((await response.json()).preference.recoveryBundleWarningDismissedAt ?? null).toBeNull();
  });
});
