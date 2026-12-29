import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getDb } from "@/db";
import { auditLog, credentialSetupTokens, instanceAuthority, localCredentials, sessions, users } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { verificationGate } from "@/lib/auth/verification-gate";
import {
  consumeSetupToken,
  createLocalUser,
  issueSetupToken,
  mintSetupToken,
  persistSetupToken,
} from "@/server/local-credentials";
import { ORIGIN } from "./support/auth";
import { useCheapPasswordHashing } from "./support/cheap-password-hashing";
import { cleanupIntegrationEnvironment, createIntegrationFixture } from "./support/fixtures";
import { callRoute, loadRoute } from "./support/request-event";

/**
 * THE READ-ONLY CHECK OF A LINK, against PostgreSQL (#2172 step 8, section A).
 *
 * `POST /api/auth/local/setup/view` answers `{live:true}` or `{live:false}` for
 * a setup, recovery or reset link, and changes nothing. Written from the
 * specification alone. The unit file beside it (tests/unit/
 * setup-link-view-route-2172.test.mjs) holds the answers with the store stood
 * in for; what only real rows show is here: the seven dead kinds are one
 * answer, nothing is written by asking, and a live link is still live after it
 * has been looked at twice.
 */

useCheapPasswordHashing();

const { POST: view } = await loadRoute("auth/local/setup/view");
const { POST: consumeSetup } = await loadRoute("auth/local/setup");

const OLD_PASSWORD = "a-password-set-earlier";
const NEW_PASSWORD = "a-freshly-chosen-password";
const SAME_ORIGIN = { "content-type": "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin" };

let adminId: string;
let cleanupFixture: () => Promise<void>;

beforeAll(async () => {
  const fixture = await createIntegrationFixture("setup-link-view");
  adminId = (await fixture.session("admin")).userId;
  cleanupFixture = () => fixture.cleanup();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await getDb().delete(instanceAuthority);
});

afterAll(async () => {
  await cleanupFixture();
  await cleanupIntegrationEnvironment();
});

async function member(options: { password?: boolean } = {}): Promise<{ id: string; email: string }> {
  const email = `view-${randomUUID().slice(0, 8)}@example.org`;
  const user = await createLocalUser({ email, displayName: "Link Viewer" }, { createdByUserId: adminId });
  if (options.password !== false) {
    await getDb().insert(localCredentials).values({ userId: user.id, passwordHash: await hashPassword(OLD_PASSWORD) });
  }
  return { id: user.id, email };
}

/** A reset link as the pipeline writes it: minted, then stored. */
async function resetLink(userId: string): Promise<string> {
  const minted = mintSetupToken("reset");
  await persistSetupToken(userId, minted, null);
  return minted.token;
}

/** What `/setup/<token>`'s load asks, as the browser's own page does: signed out, same origin. */
function ask(token: unknown): Promise<Response> {
  return callRoute(view, {
    url: `${ORIGIN}/api/auth/local/setup/view`,
    method: "POST",
    headers: SAME_ORIGIN,
    body: JSON.stringify({ token }),
  });
}

/** Everything a caller can see of an answer. */
async function seen(response: Response) {
  return {
    status: response.status,
    body: await response.text(),
    cacheControl: response.headers.get("cache-control"),
    contentType: response.headers.get("content-type"),
    cookie: response.headers.get("set-cookie"),
  };
}

const LIVE = { live: true };
const DEAD = { live: false };

describe("a live link is live, whatever it is for", () => {
  it("a setup link, a recovery link and a reset link are each {live:true}, uncached, and set no cookie", async () => {
    const fresh = await member({ password: false });
    const setup = (await issueSetupToken(fresh.id, "setup", { createdByUserId: adminId })).token;
    const forgetful = await member();
    const recovery = (await issueSetupToken(forgetful.id, "recovery", { createdByUserId: adminId })).token;
    const asked = await member();
    const reset = await resetLink(asked.id);

    for (const token of [setup, recovery, reset]) {
      const answer = await seen(await ask(token));
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toEqual(LIVE);
      expect(answer.cacheControl).toBe("no-store");
      expect(answer.contentType).toMatch(/^application\/json/u);
      expect(answer.cookie).toBeNull();
    }
  });

  it("an administrator's recovery link is live: only a reset link is refused an administrator", async () => {
    const administrator = await member();
    await getDb().update(users).set({ isInstanceAdmin: true }).where(eq(users.id, administrator.id));
    const recovery = (await issueSetupToken(administrator.id, "recovery", { createdByUserId: adminId })).token;

    expect(await (await ask(recovery)).json()).toEqual(LIVE);
  });
});

describe("the seven dead kinds are one answer", () => {
  async function theDeadAnswer() {
    return seen(await ask("a-token-nobody-was-ever-sent"));
  }

  it("an unknown link is {live:false}, 200, uncached, no cookie", async () => {
    const answer = await theDeadAnswer();
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual(DEAD);
    expect(answer.cacheControl).toBe("no-store");
    expect(answer.contentType).toMatch(/^application\/json/u);
    expect(answer.cookie).toBeNull();
  });

  const kinds: Array<[string, () => Promise<unknown>]> = [
    ["a link that was used", async () => {
      const who = await member();
      const token = (await issueSetupToken(who.id, "recovery", { createdByUserId: adminId })).token;
      await consumeSetupToken(token, await hashPassword(NEW_PASSWORD));
      return token;
    }],
    ["a link that has expired", async () => {
      const who = await member();
      const token = await resetLink(who.id);
      await getDb().update(credentialSetupTokens).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(credentialSetupTokens.userId, who.id));
      return token;
    }],
    ["a link replaced by a newer one", async () => {
      const who = await member();
      const token = (await issueSetupToken(who.id, "recovery", { createdByUserId: adminId })).token;
      await issueSetupToken(who.id, "recovery", { createdByUserId: adminId });
      return token;
    }],
    ["an empty token", async () => ""],
    ["a token that is not a string: a number", async () => 7],
    ["a token that is not a string: a list", async () => ["a-token"]],
    ["a token that is not a string: null", async () => null],
    ["a link whose account is disabled", async () => {
      const who = await member();
      const token = await resetLink(who.id);
      await getDb().update(users).set({ disabledAt: new Date() }).where(eq(users.id, who.id));
      return token;
    }],
    ["a reset link whose account has no password left", async () => {
      const who = await member();
      const token = await resetLink(who.id);
      await getDb().delete(localCredentials).where(eq(localCredentials.userId, who.id));
      return token;
    }],
    ["a reset link whose account is an administrator by now", async () => {
      const who = await member();
      const token = await resetLink(who.id);
      await getDb().update(users).set({ isInstanceAdmin: true }).where(eq(users.id, who.id));
      return token;
    }],
    ["a reset link whose account has become the primary administrator", async () => {
      const who = await member();
      const token = await resetLink(who.id);
      await getDb().insert(instanceAuthority).values({ primaryUserId: who.id });
      return token;
    }],
  ];

  it.each(kinds)("%s is the very answer an unknown link gets: status, body, headers, no cookie", async (_what, make) => {
    const token = await make();
    const unknown = await theDeadAnswer();
    const answer = await seen(await ask(token));
    expect(answer).toEqual(unknown);
    expect(JSON.parse(answer.body)).toEqual(DEAD);
  });
});

describe("asking changes nothing", () => {
  it.each([
    ["a live reset link", async () => resetLink((await member()).id)],
    ["a dead reset link", async () => {
      const who = await member();
      const token = await resetLink(who.id);
      await getDb().update(credentialSetupTokens).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(credentialSetupTokens.userId, who.id));
      return token;
    }],
    ["a token nobody was sent", async () => "a-token-nobody-was-ever-sent"],
  ])("%s: no row written or changed, no attempt counted, no session, no cookie, no audit row", async (_what, make) => {
    const token = (await make()) as string;
    const gate = vi.spyOn(verificationGate, "run");
    const everything = async () => ({
      tokens: await getDb().select().from(credentialSetupTokens),
      credentials: await getDb().select().from(localCredentials),
      sessions: await getDb().select().from(sessions),
      users: await getDb().select().from(users),
      audit: await getDb().select({ id: auditLog.id }).from(auditLog),
    });
    const before = await everything();

    const response = await ask(token);

    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(gate).not.toHaveBeenCalled();
    expect(await everything()).toEqual(before);
  });
});

describe("a live link still works after it has been looked at", () => {
  it("two views, then the new password is accepted and signs the owner in; the link is then dead, to a view as to a second use", async () => {
    const who = await member();
    const token = await resetLink(who.id);

    expect(await (await ask(token)).json()).toEqual(LIVE);
    expect(await (await ask(token)).json()).toEqual(LIVE);

    const used = await callRoute(consumeSetup, {
      url: `${ORIGIN}/api/auth/local/setup`,
      method: "POST",
      headers: SAME_ORIGIN,
      body: JSON.stringify({ token, password: NEW_PASSWORD }),
    });
    expect(used.status).toBe(200);
    expect(await used.json()).toEqual({ authenticated: true });

    expect(await (await ask(token)).json()).toEqual(DEAD);
    const again = await callRoute(consumeSetup, {
      url: `${ORIGIN}/api/auth/local/setup`,
      method: "POST",
      headers: SAME_ORIGIN,
      body: JSON.stringify({ token, password: "another-new-password-here" }),
    });
    expect(again.status).toBe(400);
  }, 60_000);

  it("a view is not a use: a link looked at three times is still unspent", async () => {
    const who = await member();
    const token = await resetLink(who.id);
    for (let looks = 0; looks < 3; looks += 1) expect(await (await ask(token)).json()).toEqual(LIVE);
    const [row] = await getDb().select().from(credentialSetupTokens).where(eq(credentialSetupTokens.userId, who.id));
    expect(row.consumedAt).toBeNull();
  });
});
