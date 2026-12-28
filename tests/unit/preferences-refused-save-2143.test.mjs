// @vitest-environment happy-dom
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holds, until } from "../../scripts/test-wait.mjs";
import { SESSION_FIXTURE } from "../../web/src/lib/data/fixtures/workspace.js";
import { answerWith } from "../../web/src/lib/data/answer-with.js";

/*
 * #2131 P-1: a refused or failed save is over. The next save sends its own
 * change and, for everything else, what the server holds at that moment; saves
 * still run one at a time, in order; each caller hears only of its own save.
 * A stub server keeps what it accepts and refuses what the test says.
 */
const wakeSpy = vi.hoisted(() => ({ wake: vi.fn() }));
vi.mock("$lib/pocket/wake.js", () => wakeSpy);

const WEB = resolve(import.meta.dirname, "../../web/src");
const url = (p) => pathToFileURL(resolve(WEB, p)).href;

const FIELDS = {
  theme: "themeId",
  textSize: "textSize",
  labelDays: "labelDays",
  skyDriver: "skyDriver",
  planetSize: "planetSize",
  importanceOfferDismissed: "importanceOfferDismissed",
  recoveryBundleWarningDismissedAt: "recoveryBundleWarningDismissedAt",
};

describe("savePreferences, a refused save is over", () => {
  // chunk-inputs: web/src/lib/data/workspace.js web/src/lib/pick.js web/src/lib/theme.js web/src/lib/text-size.js
  // chunk-inputs: web/src/lib/pocket/wake.js web/src/lib/theme-swatches.js
  let puts, user, inflight, maxInflight, verdicts, gates, failSessionReads;
  const refuse = (status) => ({ status, body: { error: { message: "No.", code: "validation_failed" } } });

  beforeEach(() => {
    user = { themeId: "afterdark", textSize: "comfortable", emailNotifications: true, pushNotifications: true };
    puts = [];
    inflight = 0;
    maxInflight = 0;
    verdicts = []; // verdicts[n] is the answer to the nth PUT (0-based); default accepted
    gates = []; // gates[n] is a promise the nth PUT waits on before it answers
    failSessionReads = 0;
    wakeSpy.wake.mockReset();
    vi.resetModules();
    vi.stubGlobal("fetch", vi.fn(async (u, init = {}) => {
      if (String(u) === "/api/auth/session") {
        if (failSessionReads > 0) {
          failSessionReads -= 1;
          return new Response(JSON.stringify({ error: { message: "Down.", code: "unavailable" } }), { status: 500 });
        }
        return new Response(JSON.stringify(answerWith(SESSION_FIXTURE, { csrfToken: "c", user: { ...user } })), { status: 200 });
      }
      const body = JSON.parse(init.body);
      const n = puts.length;
      puts.push(body);
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      try {
        if (gates[n]) await gates[n].promise;
        const verdict = verdicts[n] ?? { status: 200, body: {} };
        if (verdict.status === 200) {
          for (const [key, field] of Object.entries(FIELDS)) {
            if (key in body) user[field] = body[key];
          }
        }
        return new Response(JSON.stringify(verdict.body), { status: verdict.status });
      } finally {
        inflight -= 1;
      }
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  const gate = (n) => {
    let open;
    const promise = new Promise((r) => { open = r; });
    gates[n] = { promise, open };
    return gates[n].open;
  };
  const load = () => import(/* @vite-ignore */ url("lib/data/workspace.js"));
  const settle = (p) => p.then(() => ({ ok: true }), (error) => ({ ok: false, error }));

  for (const status of [422, 500]) {
    it(`a ${status}-refused theme then a text size: the second body carries the server's theme`, async () => {
      const { savePreferences } = await load();
      verdicts[0] = refuse(status);
      await expect(savePreferences({ theme: "dawn" })).rejects.toBeTruthy();
      await savePreferences({ textSize: "large" });
      expect(puts).toHaveLength(2);
      expect(puts[1]).toMatchObject({ theme: "afterdark", textSize: "large" });
      expect(user).toMatchObject({ themeId: "afterdark", textSize: "large" });
    });

    it(`a ${status}-refused dismissal then a theme: the second body has no dismissal when the server holds none`, async () => {
      const { savePreferences } = await load();
      verdicts[0] = refuse(status);
      await expect(savePreferences({ recoveryBundleWarningDismissedAt: "2026-12-01T00:00:00.000Z" })).rejects.toBeTruthy();
      await savePreferences({ theme: "dawn" });
      expect(puts).toHaveLength(2);
      expect(puts[1]).toMatchObject({ theme: "dawn" });
      expect(puts[1]).not.toHaveProperty("recoveryBundleWarningDismissedAt");
      expect(user.recoveryBundleWarningDismissedAt).toBeUndefined();
    });
  }

  it("a dismissal the server holds still rides along after a refused theme", async () => {
    const { savePreferences } = await load();
    user.recoveryBundleWarningDismissedAt = "2026-11-01T00:00:00.000Z";
    verdicts[0] = refuse(422);
    await expect(savePreferences({ theme: "dawn" })).rejects.toBeTruthy();
    await savePreferences({ textSize: "large" });
    expect(puts.at(-1)).toMatchObject({ theme: "afterdark", textSize: "large", recoveryBundleWarningDismissedAt: "2026-11-01T00:00:00.000Z" });
  });

  it("a save that failed on the session read is over: the next one does not carry its theme", async () => {
    const { savePreferences } = await load();
    failSessionReads = 1;
    await expect(savePreferences({ theme: "dawn" })).rejects.toBeTruthy();
    await savePreferences({ textSize: "large" });
    expect(puts.at(-1)).toMatchObject({ theme: "afterdark", textSize: "large" });
    expect(user).toMatchObject({ themeId: "afterdark", textSize: "large" });
  });

  it("a refused dismissal whose first session read failed does not come back in a later theme save", async () => {
    const { savePreferences } = await load();
    failSessionReads = 1;
    await expect(savePreferences({ recoveryBundleWarningDismissedAt: "2026-12-01T00:00:00.000Z" })).rejects.toBeTruthy();
    await savePreferences({ theme: "dawn" });
    expect(puts.at(-1)).toMatchObject({ theme: "dawn" });
    expect(puts.at(-1)).not.toHaveProperty("recoveryBundleWarningDismissedAt");
  });

  it("two saves made without waiting, the first refused: the second is still sent, resolves, and lacks the refused value", async () => {
    const { savePreferences } = await load();
    const open = gate(0);
    verdicts[0] = refuse(422);
    const a = settle(savePreferences({ theme: "dawn" }));
    const b = settle(savePreferences({ textSize: "large" }));
    await until("the first put to be sent", holds(() => expect(puts).toHaveLength(1)));
    open();
    const [first, second] = await Promise.all([a, b]);
    expect(first.ok).toBe(false);
    expect(second.ok, `second save: ${second.error}`).toBe(true);
    expect(puts).toHaveLength(2);
    expect(puts[1]).toMatchObject({ theme: "afterdark", textSize: "large" });
    expect(user).toMatchObject({ themeId: "afterdark", textSize: "large" });
    expect(maxInflight).toBe(1);
  });

  for (const firstAccepted of [false, true]) {
    it(`two quick picks of the same setting, first ${firstAccepted ? "accepted" : "refused"}: the server ends with the second`, async () => {
      const { savePreferences } = await load();
      const open = gate(0);
      if (!firstAccepted) verdicts[0] = refuse(422);
      const a = settle(savePreferences({ theme: "dawn" }));
      const b = settle(savePreferences({ theme: "clouds" }));
      await until("the first put to be sent", holds(() => expect(puts).toHaveLength(1)));
      open();
      const [first, second] = await Promise.all([a, b]);
      expect(first.ok).toBe(firstAccepted);
      expect(second.ok).toBe(true);
      expect(puts.at(-1)).toMatchObject({ theme: "clouds" });
      expect(user.themeId).toBe("clouds");
      expect(maxInflight).toBe(1);
    });
  }

  it("two quick picks of different settings, both accepted: the server ends with both, one put at a time", async () => {
    const { savePreferences } = await load();
    const open = gate(0);
    const a = savePreferences({ theme: "dawn" });
    const b = savePreferences({ textSize: "large" });
    await until("the first put to be sent", holds(() => expect(puts).toHaveLength(1)));
    open();
    await Promise.all([a, b]);
    expect(user).toMatchObject({ themeId: "dawn", textSize: "large" });
    expect(puts.at(-1)).toMatchObject({ theme: "dawn", textSize: "large" });
    expect(maxInflight).toBe(1);
  });

  describe("through pick.js", () => {
    it("a refused theme pick says not saved, and the next text size pick does not send the refused theme", async () => {
      const pick = await import(/* @vite-ignore */ url("lib/pick.js"));
      verdicts[0] = refuse(422);
      await pick.chooseTheme("dawn");
      await until("the wake to say not saved", holds(() => {
        expect(wakeSpy.wake).toHaveBeenCalledWith(expect.stringMatching(/^not saved/u), expect.objectContaining({ failure: true }));
      }));
      await pick.chooseTextSize("large");
      expect(puts).toHaveLength(2);
      expect(puts[1]).toMatchObject({ theme: "afterdark", textSize: "large" });
      expect(user).toMatchObject({ themeId: "afterdark", textSize: "large" });
    });
  });

  /* #1990 R2b: a later hide, with an earlier dismissal stored, sends the later of "now" and the stored time plus 1 ms, so the
     server (which keeps a time only when it is later than the stored one) never ignores it, whatever the browser's clock says. */
  describe("a hide with a dismissal already stored (#1990 R2b)", () => {
    const STORED = "2026-12-10T10:00:00.000Z";
    afterEach(() => vi.useRealTimers());
    const clockAt = (iso) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(iso)); };

    it("a slow browser clock (now before the stored time): sends the stored time plus 1 ms", async () => {
      const { savePreferences } = await load();
      user.recoveryBundleWarningDismissedAt = STORED;
      clockAt("2026-12-01T10:00:00.000Z");
      await savePreferences({ recoveryBundleWarningDismissedAt: new Date().toISOString() });
      expect(puts.at(-1).recoveryBundleWarningDismissedAt).toBe("2026-12-10T10:00:00.001Z");
    });

    it("a clock at exactly the stored time: still the stored time plus 1 ms", async () => {
      const { savePreferences } = await load();
      user.recoveryBundleWarningDismissedAt = STORED;
      clockAt(STORED);
      await savePreferences({ recoveryBundleWarningDismissedAt: new Date().toISOString() });
      expect(puts.at(-1).recoveryBundleWarningDismissedAt).toBe("2026-12-10T10:00:00.001Z");
    });

    it("a clock after the stored time: sends now, as it was", async () => {
      const { savePreferences } = await load();
      user.recoveryBundleWarningDismissedAt = STORED;
      clockAt("2026-12-20T08:30:00.000Z");
      await savePreferences({ recoveryBundleWarningDismissedAt: new Date().toISOString() });
      expect(puts.at(-1).recoveryBundleWarningDismissedAt).toBe("2026-12-20T08:30:00.000Z");
    });

    it("nothing stored: sends the time given, even from a slow clock", async () => {
      const { savePreferences } = await load();
      clockAt("2026-12-01T10:00:00.000Z");
      await savePreferences({ recoveryBundleWarningDismissedAt: new Date().toISOString() });
      expect(puts.at(-1).recoveryBundleWarningDismissedAt).toBe("2026-12-01T10:00:00.000Z");
    });

    it("another preference saved leaves the stored dismissal unchanged, whatever the clock", async () => {
      const { savePreferences } = await load();
      user.recoveryBundleWarningDismissedAt = STORED;
      clockAt("2026-12-01T10:00:00.000Z");
      await savePreferences({ theme: "dawn" });
      expect(puts.at(-1)).toMatchObject({ theme: "dawn", recoveryBundleWarningDismissedAt: STORED });
      clockAt("2026-12-30T10:00:00.000Z");
      await savePreferences({ textSize: "large" });
      expect(puts.at(-1)).toMatchObject({ textSize: "large", recoveryBundleWarningDismissedAt: STORED });
    });
  });
});
