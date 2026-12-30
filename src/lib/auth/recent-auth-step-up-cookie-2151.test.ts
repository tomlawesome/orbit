import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthConfig } from "../env";
import { sealProof } from "./crypto";
import { STEP_UP_PROOF_AUDIENCE, requireRecentAuthentication, stepUpProofCookieName } from "./recent-auth";

/*
 * API-R5 (#2151): the step-up proof is carried in a host-bound cookie,
 * `__Host-orbit-step-up` on an HTTPS install and `orbit-step-up` on plain
 * HTTP. A proof under any other name is not read: the same answer as no proof,
 * and the proofs table is not reached.
 *
 * The real guard runs; the database and the settings are stood in for. The
 * account has no password, so the guard asks for the proof.
 */

const mocks = vi.hoisted(() => ({
  config: undefined as unknown as AuthConfig,
  spend: vi.fn(),
}));

vi.mock("@/lib/env", () => ({ getAuthConfig: () => mocks.config }));
vi.mock("@/db", () => ({
  getDb: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    update: () => ({ set: () => ({ where: () => ({ returning: mocks.spend }) }) }),
  }),
}));

const SECRET = "test-secret-that-is-at-least-thirty-two-characters";
const configFor = (secureCookies: boolean): AuthConfig => ({
  appUrl: new URL(secureCookies ? "https://orbit.example.org" : "http://127.0.0.1:3000"),
  sessionSecret: SECRET,
  sessionTtlSeconds: 3600,
  secureCookies,
  oidc: null,
});

const SESSION = { id: "s1", user: { id: "u1", email: "member@example.invalid" } };
const INTENT = "unlink_method";

/** A request carrying exactly these cookies, and the writes made to its jar. */
function eventWith(cookies: Record<string, string>) {
  return { cookies: { get: (name: string) => cookies[name], set: vi.fn() } };
}

async function validProof(config: AuthConfig): Promise<string> {
  return sealProof({ sessionId: SESSION.id, intent: INTENT, jti: randomUUID() }, STEP_UP_PROOF_AUDIENCE, 120, config);
}

beforeEach(() => {
  mocks.spend.mockReset().mockResolvedValue([{ id: "spent" }]);
});

describe("the step-up proof cookie is read under its host-bound name only (#2151 API-R5)", () => {
  it("on HTTPS: a valid proof under __Host-orbit-step-up is accepted", async () => {
    mocks.config = configFor(true);
    expect(stepUpProofCookieName(mocks.config)).toBe("__Host-orbit-step-up");
    const event = eventWith({ "__Host-orbit-step-up": await validProof(mocks.config) });

    await expect(requireRecentAuthentication(event, SESSION, {}, INTENT)).resolves.toMatchObject({ userId: "u1", method: "step_up" });
    expect(mocks.spend).toHaveBeenCalledTimes(1);
  });

  it("on HTTPS: a valid proof under the name the cookie had before it was host-bound is refused, and nothing is spent", async () => {
    mocks.config = configFor(true);
    const event = eventWith({ "__Secure-orbit-step-up": await validProof(mocks.config) });

    await expect(requireRecentAuthentication(event, SESSION, {}, INTENT)).rejects.toMatchObject({ code: "recent_authentication_required" });
    expect(mocks.spend).not.toHaveBeenCalled();
  });

  it("on plain HTTP: a valid proof under orbit-step-up is accepted", async () => {
    mocks.config = configFor(false);
    const event = eventWith({ "orbit-step-up": await validProof(mocks.config) });

    await expect(requireRecentAuthentication(event, SESSION, {}, INTENT)).resolves.toMatchObject({ userId: "u1", method: "step_up" });
  });
});
