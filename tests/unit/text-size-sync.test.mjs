// @vitest-environment happy-dom
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holds, nextTurn, until } from "../../scripts/test-wait.mjs";
import { SESSION_FIXTURE } from "../../web/src/lib/data/fixtures/workspace.js";
import { answerWith } from "../../web/src/lib/data/answer-with.js";

/*
 * #1180 review: serialised saves with merged picks (M2), first-load sync that
 * keeps an existing reader's cached choice (M3), a stale session read (M3),
 * and a text size observer (M4).
 */
const WEB = resolve(import.meta.dirname, "../../web/src");
const url = (p) => pathToFileURL(resolve(WEB, p)).href;

describe("decideSync", () => {
  // chunk-inputs: web/src/lib/preferences-sync.js web/src/lib/data/workspace.js web/src/lib/pick.js
  // chunk-inputs: web/src/lib/text-size.js
  const load = () => import(/* @vite-ignore */ url("lib/preferences-sync.js"));
  const server = (themeId, textSize) => ({ themeId, textSize });

  it("keeps and sends up a cached non-default choice when the server holds the defaults", async () => {
    const { decideSync } = await load();
    const r = decideSync(server("afterdark", "comfortable"), { theme: "dawn", textSize: "large", synced: false });
    expect(r).toEqual({ theme: "dawn", textSize: "large", push: { theme: "dawn", textSize: "large" } });
  });

  it("lets a non-default server value win", async () => {
    const { decideSync } = await load();
    const r = decideSync(server("clouds", "large"), { theme: "dawn", textSize: "standard", synced: false });
    expect(r).toEqual({ theme: "clouds", textSize: "large", push: null });
  });

  it("lets the server win once this browser has synced", async () => {
    const { decideSync } = await load();
    const r = decideSync(server("afterdark", "comfortable"), { theme: "dawn", textSize: "large", synced: true });
    expect(r).toEqual({ theme: "afterdark", textSize: "comfortable", push: null });
  });

  it("ignores an unknown cached value and sends nothing for an empty cache", async () => {
    const { decideSync } = await load();
    expect(decideSync(server("afterdark", "comfortable"), { theme: "atlas", textSize: "huge", synced: false }).push).toBeNull();
    expect(decideSync(server("afterdark", "comfortable"), { theme: null, textSize: null, synced: false }).push).toBeNull();
  });
});

describe("savePreferences, quick picks", () => {
  let puts, release;
  let session;
  beforeEach(() => {
    session = answerWith(SESSION_FIXTURE, { csrfToken: "c", user: { themeId: "afterdark", textSize: "comfortable", emailNotifications: true, pushNotifications: true } });
    vi.resetModules();
    puts = [];
    release = null;
    vi.stubGlobal("fetch", vi.fn(async (u, init = {}) => {
      if (String(u) === "/api/auth/session") return new Response(JSON.stringify(session), { status: 200 });
      const body = JSON.parse(init.body);
      puts.push(body);
      if (puts.length === 1) await new Promise((r) => { release = r; });
      /* the server keeps what it was sent */
      session.user = { ...session.user, themeId: body.theme, textSize: body.textSize };
      return new Response("{}", { status: 200 });
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("runs one save at a time and the last PUT carries both picks", async () => {
    const { savePreferences } = await import(/* @vite-ignore */ url("lib/data/workspace.js"));
    const a = savePreferences({ theme: "dawn" });
    const b = savePreferences({ textSize: "large" });
    await until("puts to have length 1", holds(() => expect(puts).toHaveLength(1)));
    for (let turn = 0; turn < 10; turn += 1) await nextTurn();
    expect(puts).toHaveLength(1);
    release();
    await Promise.all([a, b]);
    expect(puts.length).toBeGreaterThanOrEqual(1);
    expect(puts.at(-1)).toMatchObject({ theme: "dawn", textSize: "large" });
  });

  it("#1604 W-S2: a theme pick sends no notification-channel fields, so a flip made meanwhile is not reverted", async () => {
    const { savePreferences } = await import(/* @vite-ignore */ url("lib/data/workspace.js"));
    const saved = savePreferences({ theme: "dawn" });
    await until("puts to have length 1", holds(() => expect(puts).toHaveLength(1)));
    release();
    await saved;
    expect(puts[0]).toMatchObject({ theme: "dawn" });
    expect(puts[0]).not.toHaveProperty("emailNotifications");
    expect(puts[0]).not.toHaveProperty("pushNotifications");
  });

  it("a failed save does not stop the next one", async () => {
    const { savePreferences } = await import(/* @vite-ignore */ url("lib/data/workspace.js"));
    fetch.mockImplementation(async (u, init = {}) => {
      if (String(u) === "/api/auth/session") return new Response(JSON.stringify(session), { status: 200 });
      puts.push(JSON.parse(init.body));
      return new Response("{}", { status: puts.length === 1 ? 500 : 200 });
    });
    await expect(savePreferences({ theme: "dawn" })).rejects.toBeTruthy();
    await savePreferences({ textSize: "large" });
    expect(puts).toHaveLength(2);
  });
});

describe("picks and stale session reads", () => {
  it("picksMade counts theme and size picks", async () => {
    vi.resetModules();
    // own-answer: a session with an empty user, which carries no choice to apply
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ csrfToken: "c", user: {} }), { status: 200 })));
    const pick = await import(/* @vite-ignore */ url("lib/pick.js"));
    const before = pick.picksMade();
    pick.chooseTheme("dawn");
    pick.chooseTextSize("large");
    expect(pick.picksMade()).toBe(before + 2);
    vi.unstubAllGlobals();
  });
});

describe("observeTextSize", () => {
  it("reports the applied value and later changes, and stops when disposed", async () => {
    const { observeTextSize, applyTextSize } = await import(/* @vite-ignore */ url("lib/text-size.js"));
    const seen = [];
    applyTextSize("large");
    const stop = observeTextSize((v) => seen.push(v));
    expect(seen).toEqual(["large"]);
    applyTextSize("standard");
    for (let turn = 0; turn < 5; turn += 1) await nextTurn();
    expect(seen).toEqual(["large", "standard"]);
    stop();
    applyTextSize("extra-large");
    for (let turn = 0; turn < 5; turn += 1) await nextTurn();
    expect(seen).toEqual(["large", "standard"]);
  });
});
