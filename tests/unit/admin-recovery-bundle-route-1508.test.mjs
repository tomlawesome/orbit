import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * #1508 (ruling note 72833, §3 and §5): GET /api/admin/recovery-bundle answers
 * `rotationCompletedAt` beside `exported` and `exportedAt`, and the route
 * passes the status through whole. The stand-ins are those of
 * admin-reads-fixture-mode.test.mjs, with fixture mode off and the status a
 * value the test gives.
 */
const mocks = vi.hoisted(() => ({
  requireInstanceAdministrator: vi.fn(),
  getRecoveryBundleStatus: vi.fn(),
  requireSession: vi.fn(),
  assertOutsideMaintenance: vi.fn(),
}));

vi.mock("orbit/server/authorization", () => ({ requireInstanceAdministrator: mocks.requireInstanceAdministrator }));
vi.mock("orbit/server/recovery-bundle-status", () => ({ getRecoveryBundleStatus: mocks.getRecoveryBundleStatus }));
vi.mock("orbit/server/maintenance", () => ({ assertOutsideMaintenance: mocks.assertOutsideMaintenance }));
vi.mock("orbit/lib/env", () => ({ getAuthConfig: () => ({}) }));
vi.mock("orbit/lib/auth/session", () => ({ requireSession: mocks.requireSession, assertCsrf: vi.fn() }));

const ROUTE = "../../web/src/routes/api/admin/recovery-bundle/+server.js";

beforeEach(() => {
  vi.resetModules();
  delete process.env.ORBIT_FIXTURES;
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.assertOutsideMaintenance.mockResolvedValue(undefined);
  mocks.requireSession.mockResolvedValue({ user: { id: "admin-1" } });
  mocks.requireInstanceAdministrator.mockResolvedValue(undefined);
});

async function answer() {
  // chunk-inputs: web/src/routes/api/admin/recovery-bundle/+server.js
  const { GET } = await import(/* @vite-ignore */ ROUTE);
  const response = await GET({ cookies: {}, request: new Request("http://localhost/api/admin/recovery-bundle") });
  return { response, body: await response.json() };
}

describe("GET /api/admin/recovery-bundle", () => {
  it("passes the status through with the latest completed rotation's time", async () => {
    const status = { exported: false, exportedAt: null, rotationCompletedAt: "2026-10-20T08:30:00.000Z" };
    mocks.getRecoveryBundleStatus.mockResolvedValue(status);
    const { response, body } = await answer();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body).toEqual({ recoveryBundle: status });
    expect(mocks.requireInstanceAdministrator).toHaveBeenCalledWith("admin-1");
  });

  it("passes through a null rotationCompletedAt, which is what 'never rotated' sends", async () => {
    const status = { exported: true, exportedAt: "2026-09-11T12:00:00.000Z", rotationCompletedAt: null };
    mocks.getRecoveryBundleStatus.mockResolvedValue(status);
    expect((await answer()).body.recoveryBundle).toEqual(status);
  });
});
