import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * `GET /api/auth/sign-in-notice` (#1033, ADR-0027, #1881): a signed-in reader is
 * told that a refused sign-in marked their password. A pure read since #1881
 * (the mark is cleared only by a saved password). Scoped to the caller's own id, takes nothing from the
 * request, `null` is the ordinary answer, no-store, and fixtures never show a
 * refusal.
 */
const mocks = vi.hoisted(() => ({
  getAuthConfig: vi.fn(),
  requireSession: vi.fn(),
  assertOutsideMaintenance: vi.fn(),
  readDeniedSignInNotice: vi.fn(),
  assertKeyUsable: vi.fn(),
}));

vi.mock("orbit/lib/env", () => ({ getAuthConfig: mocks.getAuthConfig }));
vi.mock("orbit/lib/auth/session", async (importOriginal) => ({ ...(await importOriginal()), requireSession: mocks.requireSession }));
vi.mock("orbit/server/maintenance", () => ({ assertOutsideMaintenance: mocks.assertOutsideMaintenance }));
vi.mock("orbit/server/sign-in-approvals", () => ({ readDeniedSignInNotice: mocks.readDeniedSignInNotice }));
vi.mock("orbit/server/key-state", () => ({ assertKeyUsable: mocks.assertKeyUsable, noteRefusedSignIn: vi.fn() }));

const { GET } = await import("../../src/server/http/routes/auth/sign-in-notice.ts");
const { harness } = await import("../../web/src/lib/server/fixture-routes.js");
const { AuthError } = await import("orbit/lib/auth/errors");
const { MaintenanceActiveError } = await import("orbit/lib/errors");

const event = (search = "") => ({
  cookies: { get: vi.fn() },
  url: new URL(`https://orbit.example/api/auth/sign-in-notice${search}`),
  request: new Request(`https://orbit.example/api/auth/sign-in-notice${search}`),
});

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.getAuthConfig.mockReturnValue({});
  mocks.requireSession.mockResolvedValue({ user: { id: "u-1" } });
  mocks.readDeniedSignInNotice.mockResolvedValue(null);
});

describe("GET /api/auth/sign-in-notice", () => {
  it("answers null, no-store, when nothing was refused", async () => {
    const response = await GET(event());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ notice: null });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("answers the refusal's time as ISO 8601 for the caller's own id only", async () => {
    mocks.readDeniedSignInNotice.mockResolvedValue({ deniedAt: new Date("2026-10-01T10:20:30.000Z") });
    const response = await GET(event("?userId=someone-else"));
    expect(await response.json()).toEqual({ notice: { deniedAt: "2026-10-01T10:20:30.000Z" } });
    expect(mocks.readDeniedSignInNotice).toHaveBeenCalledTimes(1);
    expect(mocks.readDeniedSignInNotice).toHaveBeenCalledWith("u-1");
  });

  it("refuses a signed-out reader with 401 and reads nothing", async () => {
    mocks.requireSession.mockRejectedValue(new AuthError("session_required", "A valid session is required", 401));
    const response = await GET(event());
    expect(response.status).toBe(401);
    expect(mocks.readDeniedSignInNotice).not.toHaveBeenCalled();
  });

  it("answers 503 during maintenance without reading the mark", async () => {
    mocks.assertOutsideMaintenance.mockRejectedValue(new MaintenanceActiveError(null));
    const response = await GET(event());
    expect(response.status).toBe(503);
    expect(mocks.readDeniedSignInNotice).not.toHaveBeenCalled();
  });

  it("answers null under fixtures without reaching the engine", async () => {
    const response = await GET(event(), (seen) => harness({ id: "/api/auth/sign-in-notice", method: "GET" }, seen));
    expect(await response.json()).toEqual({ notice: null });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.readDeniedSignInNotice).not.toHaveBeenCalled();
  });
});
